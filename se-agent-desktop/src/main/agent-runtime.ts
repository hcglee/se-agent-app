import { join } from "node:path";
import { z } from "zod";
import {
  CompactionMiddleware,
  createModel,
  JsonFileStore,
  MemoryMiddleware,
  SEAgent,
  createTool,
  silentLogger,
  type AgentRun,
} from "se-agent";
import type {
  AgentStreamEvent,
  ConversationDetail,
  ConversationSummary,
  MessageSegment,
  SendMessageResult,
  ToolCallView,
} from "../shared/types.js";
import { AgentEventAdapter, assertBusinessEvent } from "./agent-event-adapter.js";
import { ConversationStore, newMessage } from "./conversation-store.js";
import { DemoModelServer } from "./demo-model.js";
import { structuredHandoffSummarizer } from "./handoff-compressor.js";
import { LongTermMemoryMiddleware } from "./long-term-memory.js";
import { StructuredFactCompressor } from "./structured-compressor.js";
import type { SettingsStore } from "./settings.js";
import type { PluginManager } from "./plugins/plugin-manager.js";
import { McpRegistry } from "./workspace/mcp.js";
import { LspManager } from "./workspace/lsp-manager.js";
import { SymbolIndex } from "./workspace/symbol-index.js";
import { WorkspaceTodoMiddleware } from "./workspace/todo.js";
import { WorkspaceService } from "./workspace/fs-service.js";
import { createWorkspaceTools } from "./workspace/tools.js";
import type { TodoItemView } from "../shared/types.js";

const SYSTEM_PROMPT = `你是 SE Agent 桌面助手，基于 se-agent 框架运行。
回答使用与用户相同的语言，简洁、准确，适合在桌面工作区阅读。
需要当前日期或时间时调用 get_current_time，不要猜测。
用户明确要求"记住/记一下"某件事时，调用 save_memory 写入跨会话长期记忆；询问"之前说过/记过什么"时，调用 memory_search 检索。
不要声称自己能操作尚未接入的功能（例如读写任意文件、控制浏览器或执行 shell）。
如果用户要求这些尚未开放的能力，直接说明当前版本支持范围。`;

interface ActiveRun {
  run: AgentRun;
  assistantMessageId: string;
  done: Promise<void>;
  resolveDone: () => void;
  /** True once a terminal event is emitted; cleanup/memory append may still be running. */
  settled: boolean;
  /** 运行开始时刻，结束时写入 message.durationMs。 */
  startedAt: number;
}

/**
 * 过程时间线构建：叙述文本与工具调用按事件到达顺序交错成段，
 * 与持久化的 message.segments 一一对应（运行中与完成后保持同一结构）。
 */
function appendTextSegment(segments: MessageSegment[], delta: string): void {
  if (!delta) return;
  const last = segments[segments.length - 1];
  if (last?.kind === "text") last.text += delta;
  else segments.push({ kind: "text", text: delta });
}

function upsertToolSegment(segments: MessageSegment[], tool: ToolCallView): void {
  for (const segment of segments) {
    if (segment.kind !== "tools") continue;
    const index = segment.items.findIndex((item) => item.id === tool.id);
    if (index >= 0) {
      segment.items[index] = { ...segment.items[index], ...tool };
      return;
    }
  }
  const last = segments[segments.length - 1];
  if (last?.kind === "tools") last.items.push(tool);
  else segments.push({ kind: "tools", items: [tool] });
}

function patchToolSegment(segments: MessageSegment[], callId: string, patch: Partial<ToolCallView>): void {
  for (const segment of segments) {
    if (segment.kind !== "tools") continue;
    const index = segment.items.findIndex((item) => item.id === callId);
    if (index >= 0) segment.items[index] = { ...segment.items[index], ...patch };
  }
}

/** 兜底：delta 缺失时用最终输出补出结论段（正常路径最后一轮 deltas 已写入尾段）。 */
function ensureFinalTextSegment(segments: MessageSegment[], output: string): void {
  if (!output) return;
  const last = segments[segments.length - 1];
  if (last?.kind === "text") {
    if (!last.text.trim()) last.text = output;
    return;
  }
  segments.push({ kind: "text", text: output });
}

function toolContent(segments: MessageSegment[], callId: string): string | undefined {
  for (const segment of segments) {
    if (segment.kind !== "tools") continue;
    const tool = segment.items.find((item) => item.id === callId);
    if (tool) return tool.content;
  }
  return undefined;
}

export class AgentRuntime {
  private readonly frameworkStore: JsonFileStore;
  private readonly active = new Map<string, ActiveRun>();
  /** 编码工作区（打开后挂载文件/命令/git/符号工具） */
  readonly workspace = new WorkspaceService();
  private readonly symbols: SymbolIndex;
  readonly lsp: LspManager;
  private readonly todos: WorkspaceTodoMiddleware;
  readonly mcp: McpRegistry;
  private mcpTools: Awaited<ReturnType<McpRegistry["loadAll"]>> = [];
  private readonly mcpReady: Promise<void>;

  constructor(
    private readonly dataDir: string,
    private readonly settings: SettingsStore,
    private readonly conversations: ConversationStore,
    private readonly emit: (event: AgentStreamEvent) => void,
    private readonly demo: DemoModelServer,
    private readonly plugins?: PluginManager,
  ) {
    this.frameworkStore = new JsonFileStore(join(dataDir, "agent-store"));
    this.symbols = new SymbolIndex(this.workspace);
    this.lsp = new LspManager(dataDir, this.workspace, {
      onStatus: (status) => this.publish({ type: "lsp_status", ...status }),
      onDiagnostics: ({ serverId, diagnostics }) =>
        this.publish({
          type: "lsp_diagnostics",
          serverId,
          diagnostics,
          at: new Date().toISOString(),
        }),
    });
    this.todos = new WorkspaceTodoMiddleware(join(dataDir, "workspace-todos.json"));
    this.mcp = new McpRegistry(dataDir);
    this.mcpReady = this.mcp.loadAll().then((tools) => {
      this.mcpTools = tools;
    });
  }

  todosFor(conversationId: string): TodoItemView[] {
    return this.todos.snapshotFor(conversationId);
  }

  /** 会话详情（合并实时待办清单；待办不在会话落盘文件里，而在 workspace-todos.json） */
  async conversationDetail(id: string): Promise<ConversationDetail | null> {
    const detail = await this.conversations.get(id);
    return detail ? { ...detail, todos: this.todosFor(id) } : null;
  }

  listConversations(): Promise<ConversationSummary[]> {
    return this.conversations.list();
  }

  async send(requestedConversationId: string | undefined, content: string): Promise<SendMessageResult> {
    const input = content.trim();
    if (!input) throw new Error("消息不能为空");
    if (input.length > 32_000) throw new Error("单条消息不能超过 32000 个字符");

    let conversation = requestedConversationId
      ? await this.conversations.get(requestedConversationId)
      : await this.conversations.create();
    if (!conversation) throw new Error("会话不存在或已被删除");
    const previous = this.active.get(conversation.id);
    if (previous && !previous.settled) {
      throw new Error("当前会话正在生成，请先停止或等待完成");
    }
    // A terminal event may reach the UI before memory append/finally finishes.
    // Serialize the next turn behind that cleanup so history cannot be reordered.
    if (previous) await previous.done;

    const userMessage = newMessage("user", input);
    const assistantMessage = newMessage("assistant", "");
    const isFirst = conversation.messages.length === 0;
    await this.conversations.update(
      conversation.id,
      (current) => {
        if (isFirst) current.title = titleFromContent(input);
        current.messages.push(userMessage, assistantMessage);
      },
      { immediate: true },
    );

    const config = await this.settings.resolve();
    const demoMode = config.mode === "demo";
    const baseURL = demoMode ? this.demo.baseURL : config.baseURL;
    const model = createModel({
      baseURL,
      model: config.model,
      // Reasoning models (GLM/Qwen thinking modes) routinely stream for minutes;
      // the 120s framework default aborts mid-response and fails the run.
      timeoutMs: 300_000,
      // Never forward a saved provider key to the local demo server.
      ...(!demoMode && config.apiKey ? { apiKey: config.apiKey } : {}),
    });
    await this.mcpReady;
    // Memory is an explicit middleware since se-agent a68c7b3. Compression uses
    // the app-level StructuredFactCompressor (framework MemoryCompressor port):
    // sectioned fact summary instead of one-paragraph digest, tool pairs kept
    // atomic; failures degrade to truncate with a typed memory_compacted event.
    const workspace = this.workspace.current;
    const memory = new MemoryMiddleware({
      store: this.frameworkStore,
      compression: { maxMessages: 40, keepRecent: 8, compressor: new StructuredFactCompressor(model, 8) },
    });
    // Cross-session long-term memory, bucketed per workspace when one is open
    // (project conventions live with the project; global facts use "global").
    const memoryBucket = workspace ? `ws-${pathHash(workspace.path)}` : "global";
    const longTerm = new LongTermMemoryMiddleware({
      storePath: join(this.dataDir, `long-term-memory-${memoryBucket}.json`),
      ...(demoMode ? {} : { model }),
    });
    const pluginContribution = await this.plugins?.getAgentContribution();
    const pluginPrompt = pluginContribution?.promptSections.join("\n\n") ?? "";
    const agent = new SEAgent({
      name: "desktop-assistant",
      systemPrompt: `${SYSTEM_PROMPT}${workspaceSection(workspace)}${pluginPrompt ? `\n\n# 已启用插件提供的附加指令\n${pluginPrompt}` : ""}`,
      model,
      tools: [
        currentTimeTool,
        ...createWorkspaceTools({ workspace: this.workspace, symbols: this.symbols, lsp: this.lsp }),
        // todos/longTerm/mcp 的工具经 middleware/tools 挂载自动注册，勿在此重复
        ...this.mcpTools,
        ...(pluginContribution?.tools ?? []),
      ],
      middleware: [
        memory,
        longTerm,
        this.todos,
        ...(pluginContribution?.middleware ?? []),
        // 上下文压缩（先交接再开工）排在最内层：压缩注入历史后的完整请求视图。
        // 阈值可经 SE_CONTEXT_COMPACT_TOKENS 覆盖（评测/演示用小阈值观察交接时刻）。
        new CompactionMiddleware({
          maxInputTokens: Number(process.env.SE_CONTEXT_COMPACT_TOKENS) || 48_000,
          summarize: structuredHandoffSummarizer(model),
        }),
      ],
      store: this.frameworkStore,
      // Queue same-conversation runs instead of racing two writers on one
      // session history (framework-feedback item 4).
      serializeSameSession: true,
      // Spill buffered events to the app data dir instead of the shared tmpdir.
      eventSpillDir: join(this.dataDir, "event-spill"),
      // Real coding tasks need read→edit→test→fix loops; 12 strands genuine
      // multi-file work (eval finding: 22 tool calls used on a 4-file change).
      maxSteps: 32,
      logger: silentLogger,
    });

    const conversationId = conversation.id;
    // @file mentions are expanded for the model but the transcript keeps the
    // original text so the UI stays faithful to what the user typed.
    const agentInput = await this.expandMentions(input);
    const run = agent.run(agentInput, { sessionId: conversationId });
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const active: ActiveRun = {
      run,
      assistantMessageId: assistantMessage.id,
      done,
      resolveDone,
      settled: false,
      startedAt: Date.now(),
    };
    this.active.set(conversationId, active);

    // Let the send IPC response reach the renderer before streaming events begin.
    setTimeout(() => {
      this.publish({
        type: "run_started",
        conversationId,
        runId: run.runId,
        at: new Date().toISOString(),
      });
      void this.consume(conversationId, active).finally(() => {
        this.active.delete(conversationId);
        resolveDone();
      });
    }, 0);

    conversation = (await this.conversations.get(conversationId))!;
    return { conversation: { ...conversation, todos: this.todosFor(conversationId) }, runId: run.runId };
  }

  async stop(conversationId: string): Promise<void> {
    this.active.get(conversationId)?.run.abort("用户停止生成");
  }

  /** 审批响应：run.resume(callId, decision) 恢复挂起中的工具 */
  async respondApproval(conversationId: string, callId: string, approved: boolean, feedback?: string): Promise<void> {
    const active = this.active.get(conversationId);
    if (!active) throw new Error("没有正在等待审批的运行");
    await active.run.resume(callId, { approved, ...(feedback ? { feedback } : {}) });
  }

  // ---------- 工作区 ----------

  getWorkspace() {
    return this.workspace.current;
  }

  openWorkspace(path: string) {
    const info = this.workspace.open(path);
    this.symbols.reset();
    void this.lsp.setRoot(info.path);
    return info;
  }

  closeWorkspace() {
    const previous = this.workspace.close();
    this.symbols.reset();
    void this.lsp.setRoot(null);
    return previous;
  }

  listWorkspaceDir(dir?: string) {
    return this.workspace.listDir(dir ?? ".");
  }

  async readWorkspaceFile(path: string, offset?: number, limit?: number) {
    const result = await this.workspace.readFile(path, offset, limit);
    // 通知 LSP 打开/同步文档（诊断在后台计算，不阻塞读取返回）
    const raw = await this.workspace.readRaw(path).catch(() => null);
    if (raw !== null && this.workspace.current) {
      void this.lsp.touchDocument(join(this.workspace.current.path, path), raw);
    }
    return result;
  }

  async restoreWorkspaceFile(path: string, editId: string) {
    const result = await this.workspace.restore(editId);
    if (result.ok && this.workspace.current) {
      const raw = await this.workspace.readRaw(path).catch(() => null);
      if (raw !== null) await this.lsp.didChangeFile(join(this.workspace.current.path, path), raw);
    }
    return result;
  }

  /** @file 引用展开：为模型附加文件摘录，会话记录保留原文 */
  private async expandMentions(text: string): Promise<string> {
    if (!this.workspace.current) return text;
    const tokens = [...text.matchAll(/@([\w][\w./-]*)/g)].map((match) => match[1]!);
    const unique = [...new Set(tokens)].slice(0, 8);
    if (!unique.length) return text;
    const blocks: string[] = [];
    for (const token of unique) {
      const content = await this.workspace.readRaw(token).catch(() => null);
      if (content === null) continue;
      const excerpt = content.length > 8192 ? `${content.slice(0, 8192)}\n[已截断]` : content;
      blocks.push(`--- @${token} ---\n${excerpt}`);
    }
    if (!blocks.length) return text;
    return `${text}\n\n[用户引用的文件]\n${blocks.join("\n\n")}`;
  }

  async stopAndWait(conversationId: string): Promise<void> {
    const active = this.active.get(conversationId);
    if (!active) return;
    active.run.abort("用户停止生成");
    await active.done;
  }

  async deleteConversation(conversationId: string): Promise<void> {
    await this.stopAndWait(conversationId);
    await this.conversations.delete(conversationId);
    await this.frameworkStore.delete(conversationId).catch(() => undefined);
  }

  async dispose(): Promise<void> {
    const runs = [...this.active.values()];
    for (const active of runs) active.run.abort("应用退出");
    await Promise.all(runs.map((active) => active.done));
    await this.conversations.flush();
    await this.lsp.shutdownAll();
    await this.mcp.closeAll();
  }

  private markSettled(active: ActiveRun): void {
    active.settled = true;
  }

  private publish(event: AgentStreamEvent): void {
    assertBusinessEvent(event);
    this.emit(event);
  }

  private async consume(conversationId: string, active: ActiveRun): Promise<void> {
    const { run, assistantMessageId } = active;
    const adapter = new AgentEventAdapter(conversationId, run.runId);
    let accumulated = "";
    let reasoning = "";
    /** 过程时间线（叙述 ↔ 工具组交错），随事件推进并整体写入 message.segments。 */
    const segments: MessageSegment[] = [];
    /** Dedupes memory/persistence warnings across the event stream and run result. */
    const noticeKeys = new Set<string>();

    const publishNotice = async (event: Extract<AgentStreamEvent, { type: "runtime_notice" }>): Promise<void> => {
      const key = `${event.kind}:${event.message}`;
      if (noticeKeys.has(key)) return;
      noticeKeys.add(key);
      await patchMessage((message) => {
        message.notices = [...(message.notices ?? []), event.message];
      }, true);
      this.publish(event);
    };

    const patchMessage = async (
      mutate: (message: ConversationDetail["messages"][number]) => void,
      immediate = false,
    ): Promise<void> => {
      await this.conversations.update(
        conversationId,
        (conversation) => {
          const message = conversation.messages.find((item) => item.id === assistantMessageId);
          if (message) mutate(message);
        },
        { immediate },
      );
    };

    try {
      for await (const frameworkEvent of run) {
        const event = adapter.fromFrameworkEvent(frameworkEvent);
        if (!event) continue;
        if (event.type === "text_delta") {
          accumulated += event.delta;
          appendTextSegment(segments, event.delta);
          await patchMessage((message) => {
            message.content = accumulated;
            message.segments = segments;
          });
          this.publish(event);
        } else if (event.type === "reasoning_delta") {
          reasoning += event.delta;
          await patchMessage((message) => {
            message.reasoning = reasoning;
          });
          this.publish(event);
        } else if (event.type === "tool_started") {
          upsertToolSegment(segments, {
            id: event.callId,
            name: event.name,
            arguments: event.arguments,
            state: "running",
          });
          await patchMessage((message) => {
            const existing = message.tools.find((tool) => tool.id === event.callId);
            if (existing) {
              existing.state = "running";
            } else {
              message.tools.push({
                id: event.callId,
                name: event.name,
                arguments: event.arguments,
                state: "running",
              });
            }
            message.segments = segments;
          }, true);
          this.publish(event);
        } else if (event.type === "tool_completed") {
          const toolPatch: Partial<ToolCallView> = {
            state: event.state,
            content: event.content,
          };
          if (event.diffs) toolPatch.diffs = event.diffs;
          if (event.editId) toolPatch.editId = event.editId;
          if (event.command) toolPatch.command = event.command;
          if (event.exitCode !== undefined) toolPatch.exitCode = event.exitCode;
          patchToolSegment(segments, event.callId, toolPatch);
          await patchMessage((message) => {
            const tool = message.tools.find((item) => item.id === event.callId);
            if (tool) {
              tool.state = event.state;
              tool.content = event.content;
              if (event.diffs) tool.diffs = event.diffs;
              if (event.editId) tool.editId = event.editId;
              if (event.command) tool.command = event.command;
              if (event.exitCode !== undefined) tool.exitCode = event.exitCode;
            }
            message.segments = segments;
          }, true);
          this.publish(event);
        } else if (event.type === "tool_output_delta" || event.type === "approval_required" || event.type === "todos_updated") {
          // 命令流式增量 / 审批请求 / 待办更新：纯透传事件，UI 直接消费
          if (event.type === "tool_output_delta") {
            patchToolSegment(segments, event.callId, {
              content: (toolContent(segments, event.callId) ?? "") + event.delta,
            });
            await patchMessage((message) => {
              const tool = message.tools.find((item) => item.id === event.callId);
              if (tool) tool.content = (tool.content ?? "") + event.delta;
              message.segments = segments;
            });
          }
          this.publish(event);
        } else if (event.type === "runtime_notice") {
          await publishNotice(event);
        } else if (event.type === "run_completed") {
          accumulated = event.output || accumulated;
          ensureFinalTextSegment(segments, accumulated);
          await patchMessage((message) => {
            message.content = accumulated;
            message.status = "complete";
            message.steps = event.steps;
            message.durationMs = Date.now() - active.startedAt;
            message.segments = segments;
          }, true);
          this.markSettled(active);
          this.publish({ ...event, output: accumulated });
        } else if (event.type === "run_failed") {
          await patchMessage((message) => {
            message.status = "failed";
            message.error = event.message;
          }, true);
          this.markSettled(active);
          this.publish(event);
        } else if (event.type === "run_cancelled") {
          await patchMessage((message) => {
            message.status = "cancelled";
          }, true);
          this.markSettled(active);
          this.publish(event);
        }
      }

      const result = await run;
      // Non-fatal warnings surface both as typed events (already forwarded) and
      // on the run result; dedupe keeps one notice per failure per run.
      for (const warning of result.warnings ?? []) {
        await publishNotice({
          type: "runtime_notice",
          conversationId,
          runId: run.runId,
          kind: warning.kind === "memory" ? "memory-write-failed" : "persistence-failed",
          message: warning.message,
        });
      }
      // The result is authoritative for middleware completion and covers a
      // terminal event that was not observed by the event iterator.
      if (result.status === "completed") {
        const terminalAlreadyPublished = active.settled;
        if (!terminalAlreadyPublished) {
          accumulated = result.output || accumulated;
          ensureFinalTextSegment(segments, accumulated);
        }
        await patchMessage((message) => {
          if (message.status === "streaming") {
            message.content = result.output || accumulated;
            message.status = "complete";
            message.steps = result.steps;
            message.durationMs = Date.now() - active.startedAt;
            message.segments = segments;
          }
        }, true);
        this.markSettled(active);
        if (!terminalAlreadyPublished) {
          this.publish({
            type: "run_completed",
            conversationId,
            runId: run.runId,
            output: result.output || accumulated,
            steps: result.steps,
          });
        }
      } else if (!active.settled) {
        const terminal = adapter.fromRunResult(result);
        if (terminal?.type === "run_failed") {
          await patchMessage((message) => {
            if (message.status === "streaming") {
              message.status = "failed";
              message.error = terminal.message;
            }
          }, true);
          this.markSettled(active);
          this.publish(terminal);
        } else if (terminal?.type === "run_cancelled") {
          await patchMessage((message) => {
            if (message.status === "streaming") message.status = "cancelled";
          }, true);
          this.markSettled(active);
          this.publish(terminal);
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await patchMessage((assistant) => {
        assistant.status = "failed";
        assistant.error = message;
      }, true);
      this.markSettled(active);
      this.publish({ type: "run_failed", conversationId, runId: run.runId, message });
    } finally {
      await this.conversations.flush(conversationId).catch(() => undefined);
    }
  }
}

const currentTimeTool = createTool({
  name: "get_current_time",
  description: "获取用户本机当前日期、时间和时区。涉及时钟、今天日期或当前时间时调用。",
  schema: z.object({
    timezone: z.string().optional().describe("时区；local 表示用户本机时间"),
  }),
  async execute() {
    const now = new Date();
    return {
      content: `${now.toLocaleDateString("zh-CN")} ${now.toLocaleTimeString("zh-CN", { hour12: false })}（本机时区 ${Intl.DateTimeFormat().resolvedOptions().timeZone}）`,
      data: { iso: now.toISOString() },
    };
  },
});

export function titleFromContent(content: string): string {
  const firstLine = content
    .replace(/^[#>\s]+/, "")
    .split("\n")
    .map((line) => line.trim())
    .find(Boolean);
  const title = firstLine ?? "新任务";
  return title.length > 34 ? `${title.slice(0, 34)}…` : title;
}

function workspaceSection(workspace: { path: string; name: string; stack: string[]; git: boolean } | null): string {
  if (!workspace) return "";
  return `\n\n# 当前工作区
- 名称：${workspace.name}
- 路径：${workspace.path}
- 技术栈：${workspace.stack.join(", ") || "未知"}
- Git 仓库：${workspace.git ? "是" : "否"}
编码规则：
- 文件操作必须通过工具（list_dir/read_file/glob/grep），路径相对工作区根
- 语义导航优先使用 LSP 工具：file_symbols（文件符号）、goto_definition（定义）、find_references（引用，比 grep 精准）、hover_info（类型/文档）、search_symbol（工作区符号）；服务器不可用时再用 grep/file_symbols 兜底
- 修改前先 read_file 确认内容与准确行列，再用 edit_file 精确替换（old_string 逐字符一致）；新建/重写用 write_file
- 每次写入/编辑后调用 get_diagnostics（可指定文件）检查类型/语法错误，发现 error 先修复再继续；必要时再跑测试/构建命令
- 多步任务先用 todo_write 拆解登记，每完成一项立即置 done=true
- 写文件、执行命令、git 提交都会向用户发起审批，等待批准或拒绝的反馈
- run_command 在工作区根执行；改完代码主动跑验证命令并解读输出`;
}

function pathHash(value: string): string {
  let hash = 5381;
  for (let index = 0; index < value.length; index++) {
    hash = (hash * 33) ^ value.charCodeAt(index);
  }
  return (hash >>> 0).toString(36);
}
