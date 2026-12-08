/**
 * SE Agent 编码能力评测驱动（headless）：
 * 用真实模型驱动桌面端同一套 AgentRuntime + 工作区工具 + 审批流，
 * 对 se-agent 源码执行评测任务，转写完整事件流为可读报告。
 *
 * 用法：SE_API_KEY=... SE_MODEL=... SE_BASE_URL=... tsx scripts/eval-driver.ts <taskFile> <outPrefix>
 * 密钥仅经环境变量注入，评测数据目录落在 /tmp。
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertBusinessEvent } from "../src/main/agent-event-adapter.js";
import { AgentRuntime } from "../src/main/agent-runtime.js";
import { ConversationStore } from "../src/main/conversation-store.js";
import { DemoModelServer } from "../src/main/demo-model.js";
import { SettingsStore } from "../src/main/settings.js";
import type { AgentStreamEvent, FileDiff, ToolCallView } from "../src/shared/types.js";

const [, , taskFile, outPrefix = "eval"] = process.argv;
if (!taskFile) throw new Error("用法: eval-driver.ts <taskFile> <outPrefix>");
const task = readFileSync(taskFile, "utf8");

const WS_ROOT = process.env.SE_EVAL_WS ?? "/workspace/.eval-ws";
const OUT_DIR = "/tmp/eval-out";
mkdirSync(OUT_DIR, { recursive: true });

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function main(): Promise<void> {
  const dataDir = mkdtempSync(join(tmpdir(), `eval-data-${outPrefix}-`));
  const settings = new SettingsStore(dataDir);
  await settings.save({
    mode: "openai",
    baseURL: process.env.SE_BASE_URL ?? "https://api.siliconflow.cn/v1",
    model: process.env.SE_MODEL ?? "zai-org/GLM-5.3-Flash",
    apiKey: process.env.SE_API_KEY,
  });

  const conversations = new ConversationStore(dataDir);
  await conversations.init();
  const events: AgentStreamEvent[] = [];
  const runtime = new AgentRuntime(dataDir, settings, conversations, (event) => {
    assertBusinessEvent(event);
    events.push(event);
  }, new DemoModelServer());

  const info = runtime.openWorkspace(WS_ROOT);
  console.log(`[driver] workspace: ${info.path} stack=${info.stack.join(",")} git=${info.git}`);
  console.log(`[driver] model: ${process.env.SE_MODEL}`);

  // 评测模式自动批准（延迟一点模拟人工），并记录审批事件
  const approved = new Set<string>();
  const poller = setInterval(() => {
    for (const event of events) {
      if (event.type === "approval_required" && !approved.has(event.callId)) {
        approved.add(event.callId);
        setTimeout(() => {
          void runtime.respondApproval(event.conversationId, event.callId, true).catch((reason) => {
            console.log(`[driver] approve failed: ${String(reason)}`);
          });
        }, 400);
      }
    }
  }, 150);

  const started = Date.now();
  const result = await runtime.send(undefined, task);
  console.log(`[driver] conversation: ${result.conversation.id} runId: ${result.runId}`);

  const deadline = Date.now() + 8 * 60_000;
  let terminal: AgentStreamEvent | undefined;
  while (Date.now() < deadline) {
    terminal = [...events].reverse().find(
      (event) => event.conversationId === result.conversation.id &&
        (event.type === "run_completed" || event.type === "run_failed" || event.type === "run_cancelled"),
    );
    if (terminal) break;
    await sleep(300);
  }
  clearInterval(poller);
  const elapsedSec = ((Date.now() - started) / 1000).toFixed(1);

  // ---------- 转写 ----------
  const detail = await runtime.conversationDetail(result.conversation.id);
  const lines: string[] = [];
  lines.push(`# 评测任务 ${outPrefix}`);
  lines.push(`\n## 任务\n\n${task}`);
  lines.push(`\n## 元信息\n`);
  lines.push(`- 模型: ${process.env.SE_MODEL}`);
  lines.push(`- 终态: ${terminal?.type ?? "TIMEOUT(8min)"}${terminal?.type === "run_failed" ? ` — ${(terminal as { message?: string }).message ?? ""}` : ""}`);
  lines.push(`- 耗时: ${elapsedSec}s`);
  const toolEvents = events.filter((event) => event.type === "tool_started");
  lines.push(`- 工具调用数: ${toolEvents.length}`);
  lines.push(`- 审批数: ${approved.size}（全部自动批准）`);
  const lspCount = events.filter((event) => event.type === "lsp_status" || event.type === "lsp_diagnostics").length;
  lines.push(`- LSP 事件数: ${lspCount}`);
  if (detail?.todos.length) {
    lines.push(`\n## 待办\n`);
    for (const todo of detail.todos) lines.push(`- [${todo.done ? "x" : " "}] ${todo.content}`);
  }

  lines.push(`\n## 工具调用轨迹\n`);
  const startedCalls = new Map<string, ToolCallView>();
  const completedCalls = new Map<string, ToolCallView>();
  for (const event of events) {
    if (event.type === "tool_started") {
      startedCalls.set(event.callId, { id: event.callId, name: event.name, arguments: event.arguments, state: "running" });
    }
    if (event.type === "tool_completed") {
      completedCalls.set(event.callId, {
        id: event.callId, name: event.name, arguments: "", state: event.state, content: event.content,
        diffs: event.diffs, editId: event.editId, command: event.command, exitCode: event.exitCode,
      });
    }
  }
  for (const [callId, call] of startedCalls) {
    const done = completedCalls.get(callId);
    let argsPreview = call.arguments.replace(/\s+/g, " ").slice(0, 150);
    lines.push(`### ${call.name}（${done?.state ?? "running"}）`);
    if (argsPreview) lines.push(`- 参数: ${argsPreview}`);
    if (done?.command) lines.push(`- 命令: ${done.command}`);
    if (done?.exitCode !== undefined) lines.push(`- 退出码: ${done.exitCode}`);
    const diffs: FileDiff[] = done?.diffs ?? [];
    for (const diff of diffs) lines.push(`- diff: ${diff.path} +${diff.additions} -${diff.deletions}${diff.created ? "（新建）" : ""}`);
    if (done?.content) {
      const content = done.content.length > 700 ? `${done.content.slice(0, 700)}\n…[截断，共 ${done.content.length} 字符]` : done.content;
      lines.push(`\n\`\`\`\n${content}\n\`\`\``);
    }
    lines.push("");
  }

  lines.push(`\n## 助手最终回复\n`);
  const lastAssistant = detail?.messages.filter((message) => message.role === "assistant").at(-1);
  lines.push(lastAssistant?.content?.trim() || "（无文本回复）");

  if (lastAssistant?.reasoning) {
    lines.push(`\n## 思考过程（摘要，前 800 字）\n`);
    lines.push(`\`\`\`\n${lastAssistant.reasoning.slice(0, 800)}\n\`\`\``);
  }

  const report = lines.join("\n");
  writeFileSync(join(OUT_DIR, `${outPrefix}.md`), report, "utf8");
  writeFileSync(join(OUT_DIR, `${outPrefix}-events.json`), JSON.stringify(events, null, 1), "utf8");
  console.log(`[driver] 终态=${terminal?.type ?? "TIMEOUT"} 耗时=${elapsedSec}s 工具调用=${toolEvents.length} 审批=${approved.size} LSP事件=${lspCount}`);
  console.log(`[driver] 报告: ${join(OUT_DIR, `${outPrefix}.md`)}`);
  await runtime.dispose();
  process.exit(0);
}

main().catch((error) => {
  console.error("driver failed:", error);
  process.exit(1);
});
