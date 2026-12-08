import { z } from "zod";
import { join } from "node:path";
import { createTool, type Tool, type ToolContext } from "se-agent";
import { buildFileDiff } from "./diff.js";
import type { WorkspaceService } from "./fs-service.js";
import { gitCommit, gitDiff, gitLog, gitStatus, isCommandBlocked, startCommand } from "./shell-service.js";
import type { SymbolIndex } from "./symbol-index.js";
import type { LspManager } from "./lsp-manager.js";

/**
 * 编码工具集：list_dir / read_file / glob / grep / write_file / edit_file /
 * run_command / git_* / file_symbols / search_symbol / find_refs。
 *
 * 审批模型（对标 Claude Code 权限档位，落地 se-agent 挂起协议）：
 * - 只读工具直接执行；副作用工具（write_file/edit_file/run_command/git_commit）
 *   先构造提案（写/编辑附 diff 预览、命令附命令行），经 ctx.suspend 挂起等待用户
 *   决策——事件流发出 external_input_required，桌面端转成审批卡片，用户操作后
 *   run.resume(callId, decision) 恢复。拒绝时以语义化文本喂回模型。
 * - run_command 为生成器工具：进程输出经 tool_result_delta 逐块流式进 UI。
 */

export interface WorkspaceToolOptions {
  workspace: WorkspaceService;
  symbols: SymbolIndex;
  /** 完整 LSP（定义/引用/悬停/诊断）；不可用时自动回落符号索引 */
  lsp?: LspManager;
  /** 进程内自动审批（自动化测试用），跳过挂起直接放行 */
  autoApprove?: boolean;
}

interface ToolData {
  diffs?: import("../../shared/types.js").FileDiff[];
  editId?: string;
  denied?: boolean;
  command?: string;
  exitCode?: number;
}

interface ApprovalDecision {
  approved: boolean;
  feedback?: string;
}

export function createWorkspaceTools(options: WorkspaceToolOptions): Tool[] {
  const { workspace, symbols, lsp } = options;
  const decide = async (ctx: ToolContext, proposal: Record<string, unknown>): Promise<ApprovalDecision> =>
    options.autoApprove ? { approved: true } : ((await ctx.suspend(proposal)) as ApprovalDecision);
  const denyMessage = (what: string, decision: ApprovalDecision): { content: string; data: ToolData } => ({
    content: `用户拒绝了${what}。${decision.feedback ? `反馈：${decision.feedback}` : "请勿重复相同修改，可与用户沟通方案。"}`,
    data: { denied: true },
  });
  const fail = (error: unknown): { content: string } => ({
    content: error instanceof Error ? error.message : String(error),
  });

  return [
    createTool({
      name: "list_dir",
      description: "列出工作区中某个目录的内容（忽略 node_modules 等构建产物）。path 传 \".\" 或留空表示根目录。",
      schema: z.object({ path: z.string().optional().describe("相对工作区根的目录路径") }),
      async execute({ path }) {
        try {
          const nodes = await workspace.listDir(path ?? ".");
          const rendered = nodes.map((node) => `${node.kind === "dir" ? "[目录] " : ""}${node.path}`).join("\n");
          return { content: rendered || "（空目录或全部被忽略规则过滤）" };
        } catch (error) {
          return fail(error);
        }
      },
    }),
    createTool({
      name: "read_file",
      description: "读取工作区文件文本内容（带行号前缀）。大文件用 offset/limit 分段；二进制文件不支持。",
      schema: z.object({
        path: z.string().describe("相对工作区根的文件路径"),
        offset: z.number().optional().describe("起始行号（从 1 开始）"),
        limit: z.number().optional().describe("读取行数（默认 800）"),
      }),
      async execute({ path, offset, limit }) {
        try {
          const result = await workspace.readFile(path, offset, limit);
          const note = result.truncated ? `\n[已截断：共 ${result.totalLines} 行，可用 offset/limit 继续读取]` : "";
          return { content: result.content + note };
        } catch (error) {
          return fail(error);
        }
      },
    }),
    createTool({
      name: "glob",
      description: "按 glob 模式（如 \"src/**/*.ts\"）列出工作区匹配文件。",
      schema: z.object({
        pattern: z.string().describe("glob 模式"),
        base: z.string().optional().describe("起始目录"),
      }),
      async execute({ pattern, base }) {
        try {
          const files = await workspace.glob(pattern, base ?? ".");
          return { content: files.join("\n") || "没有匹配文件" };
        } catch (error) {
          return fail(error);
        }
      },
    }),
    createTool({
      name: "grep",
      description: "在工作区按正则搜索文本（优先 ripgrep）。返回 path:line: 内容 列表。",
      schema: z.object({
        pattern: z.string().describe("正则表达式"),
        glob: z.string().optional().describe("文件过滤，如 \"*.ts\""),
      }),
      async execute({ pattern, glob }) {
        try {
          const { matches } = await workspace.grep(pattern, glob);
          return { content: matches.join("\n") || "没有匹配" };
        } catch (error) {
          return fail(error);
        }
      },
    }),
    createTool({
      name: "write_file",
      description: "写入/覆盖工作区整个文件（需用户审批，卡片展示 diff，批准后可撤销）。适合新建文件或整文件重写。",
      parallel: false,
      schema: z.object({
        path: z.string().describe("相对工作区根的文件路径"),
        content: z.string().describe("完整文件内容"),
      }),
      async execute({ path, content }, ctx) {
        const current = await workspace.readRaw(path).catch(() => null);
        const preview = buildFileDiff(path, current, content);
        const decision = await decide(ctx, { kind: "write", path, diffs: [preview] });
        if (!decision.approved) return denyMessage(`写入 ${path}`, decision);
        try {
          const result = await workspace.write(path, content);
          if (lsp && workspace.current) void lsp.didChangeFile(join(workspace.current.path, path), content);
          return {
            content: `已写入 ${path}（${result.diff.created ? "新建" : `+${result.diff.additions} -${result.diff.deletions}`}）。建议随后调用 get_diagnostics 检查类型/语法错误。`,
            data: { diffs: [result.diff], editId: result.editId },
          };
        } catch (error) {
          return fail(error);
        }
      },
    }),
    createTool({
      name: "edit_file",
      description: "对工作区文件做精确串替换（需用户审批，卡片展示 diff）。old_string 必须与文件内容逐字符一致；多处命中时扩充上下文或 replace_all=true。",
      parallel: false,
      schema: z.object({
        path: z.string().describe("相对工作区根的文件路径"),
        old_string: z.string().describe("要替换的精确文本"),
        new_string: z.string().describe("替换后的文本"),
        replace_all: z.boolean().optional().describe("多处命中时全部替换（默认 false）"),
      }),
      async execute({ path, old_string: oldString, new_string: newString, replace_all: replaceAll }, ctx) {
        const current = await workspace.readRaw(path).catch(() => null);
        if (current === null) return { content: `文件不存在或为二进制：${path}` };
        if (oldString === newString) return { content: "old_string 与 new_string 相同，无需修改" };
        const occurrences = current.split(oldString).length - 1;
        if (occurrences === 0) return { content: `old_string 在 ${path} 中未找到；请先 read_file 获取准确内容再编辑` };
        if (occurrences > 1 && !replaceAll) {
          return { content: `old_string 命中 ${occurrences} 处；请扩充上下文使其唯一，或明确传 replace_all=true` };
        }
        const next = replaceAll ? current.split(oldString).join(newString) : current.replace(oldString, newString);
        const preview = buildFileDiff(path, current, next);
        const decision = await decide(ctx, { kind: "edit", path, diffs: [preview] });
        if (!decision.approved) return denyMessage(`对 ${path} 的修改`, decision);
        try {
          const result = await workspace.edit(path, oldString, newString, replaceAll ?? false);
          if (lsp && workspace.current) void lsp.didChangeFile(join(workspace.current.path, path), next);
          return {
            content: `已修改 ${path}（+${result.diff.additions} -${result.diff.deletions}，${result.occurrences} 处）。建议随后调用 get_diagnostics 检查类型/语法错误。`,
            data: { diffs: [result.diff], editId: result.editId },
          };
        } catch (error) {
          return fail(error);
        }
      },
    }),
    createTool({
      name: "run_command",
      description: "在工作区根目录执行 shell 命令（需用户审批，输出实时流式展示）。默认超时 120 秒；禁止 sudo、rm -rf / 等破坏性命令。",
      parallel: false,
      schema: z.object({
        command: z.string().describe("要执行的命令"),
        timeout_ms: z.number().optional().describe("超时毫秒（默认 120000，上限 600000）"),
      }),
      async *execute({ command, timeout_ms: timeoutMs }, ctx) {
        const blocked = isCommandBlocked(command);
        if (blocked) {
          yield blocked;
          return;
        }
        const decision = await decide(ctx, { kind: "command", command });
        if (!decision.approved) {
          yield denyMessage(`执行 ${command}`, decision).content;
          return;
        }
        const stream = startCommand(workspace, command, timeoutMs);
        yield { delta: `$ ${command}\n` };
        for (;;) {
          const chunk = await stream.next();
          if (chunk === null) break;
          yield { delta: chunk };
        }
        const result = await stream.done;
        yield { data: { command, exitCode: result.exitCode } satisfies ToolData };
        yield {
          delta: result.truncated
            ? `\n[输出过长已截断] [退出码 ${result.exitCode}]`
            : `\n[退出码 ${result.exitCode}，${Math.round(result.durationMs / 100) / 10}s]`,
        };
      },
    }),
    createTool({
      name: "git_status",
      description: "查看工作区 git 状态（分支 + 变更列表，只读）。",
      schema: z.object({}),
      async execute() {
        try {
          return { content: await gitStatus(workspace) };
        } catch (error) {
          return fail(error);
        }
      },
    }),
    createTool({
      name: "git_diff",
      description: "查看 git 变更统计（--stat，只读）。",
      schema: z.object({ staged: z.boolean().optional().describe("查看已暂存变更（默认未暂存）") }),
      async execute({ staged }) {
        try {
          return { content: (await gitDiff(workspace, staged ?? false)) || "没有差异。" };
        } catch (error) {
          return fail(error);
        }
      },
    }),
    createTool({
      name: "git_log",
      description: "查看最近提交记录（只读）。",
      schema: z.object({ count: z.number().optional().describe("条数（默认 10）") }),
      async execute({ count }) {
        try {
          return { content: await gitLog(workspace, count ?? 10) };
        } catch (error) {
          return fail(error);
        }
      },
    }),
    createTool({
      name: "git_commit",
      description: "提交当前变更（需用户审批）。建议先 git_status/git_diff 确认内容。",
      parallel: false,
      schema: z.object({
        message: z.string().describe("提交说明"),
        add_all: z.boolean().optional().describe("是否先 git add -A（默认 true）"),
      }),
      async execute({ message, add_all: addAll }, ctx) {
        if (!message) return { content: "git_commit 需要 message 参数" };
        const decision = await decide(ctx, { kind: "git_commit", command: `git commit -m ${JSON.stringify(message)}` });
        if (!decision.approved) return denyMessage("提交", decision);
        try {
          return { content: await gitCommit(workspace, message, addAll ?? true) };
        } catch (error) {
          return fail(error);
        }
      },
    }),
    createTool({
      name: "file_symbols",
      description: "列出代码文件的符号（函数/类/接口/变量，含行号与容器）。优先使用语言服务器（LSP）的语义结果，失败时回退正则索引。",
      schema: z.object({ path: z.string().describe("相对工作区根的文件路径") }),
      async execute({ path }) {
        try {
          if (lsp) {
            try {
              const list = await lsp.documentSymbols(path);
              if (list.length) {
                return {
                  content: list
                    .map((symbol) => `${symbol.kind} ${symbol.container ? `${symbol.container}.` : ""}${symbol.name} (L${symbol.line})`)
                    .join("\n"),
                };
              }
            } catch {
              // 服务器不可用：回落轻量索引
            }
          }
          const list = await symbols.fileSymbols(path);
          return { content: list.map((symbol) => `${symbol.kind} ${symbol.name} (L${symbol.line})`).join("\n") || "未发现符号" };
        } catch (error) {
          return fail(error);
        }
      },
    }),
    createTool({
      name: "search_symbol",
      description: "在整个工作区按名称搜索符号（LSP workspace/symbol 优先；否则正则索引）。",
      schema: z.object({
        query: z.string().describe("符号名（支持模糊匹配）"),
        limit: z.number().optional().describe("上限（默认 40）"),
      }),
      async execute({ query, limit }) {
        try {
          if (lsp) {
            try {
              const hits = (await lsp.workspaceSymbols(query)).slice(0, limit ?? 40);
              if (hits.length) {
                return {
                  content: hits.map((hit) => `${hit.kind} ${hit.name} — ${hit.path}:${hit.line}`).join("\n"),
                };
              }
            } catch {
              // fallback
            }
          }
          const hits = await symbols.searchSymbols(query, limit ?? 30);
          return { content: hits.map((hit) => `${hit.kind} ${hit.name} — ${hit.path}:L${hit.line}`).join("\n") || "没有匹配符号" };
        } catch (error) {
          return fail(error);
        }
      },
    }),
    createTool({
      name: "goto_definition",
      description: "跳转到标识符定义（LSP textDocument/definition，语义级，跨文件/跨项目）。需给出标识符所在文件与位置。",
      schema: z.object({
        path: z.string().describe("相对工作区根的文件路径"),
        line: z.number().describe("所在行（1-based）"),
        character: z.number().optional().describe("所在列（1-based，默认 1）"),
      }),
      async execute({ path, line, character }) {
        if (!lsp) return { content: "LSP 未启用" };
        try {
          const locations = await lsp.definition(path, line, character ?? 1);
          return {
            content: locations.length
              ? locations.map((loc) => `${loc.path}:${loc.line}:${loc.character}`).join("\n")
              : "未找到定义（可能是内置类型或服务器尚未完成索引）",
            data: { locations },
          };
        } catch (error) {
          return fail(error);
        }
      },
    }),
    createTool({
      name: "find_references",
      description: "查找标识符的全部引用（LSP textDocument/references，语义级）。比 grep 更准确，不会命中同名无关符号。",
      schema: z.object({
        path: z.string().describe("标识符所在文件（相对工作区根）"),
        line: z.number().describe("所在行（1-based）"),
        character: z.number().optional().describe("所在列（1-based，默认 1）"),
        include_declaration: z.boolean().optional().describe("是否包含声明本身（默认 true）"),
      }),
      async execute({ path, line, character, include_declaration: includeDeclaration }) {
        if (!lsp) return { content: "LSP 未启用" };
        try {
          const refs = await lsp.references(path, line, character ?? 1, includeDeclaration ?? true);
          return {
            content: refs.length
              ? refs.map((ref) => `${ref.path}:${ref.line}:${ref.character}`).join("\n")
              : "未找到引用",
            data: { locations: refs },
          };
        } catch (error) {
          return fail(error);
        }
      },
    }),
    createTool({
      name: "hover_info",
      description: "查看某位置符号的类型签名、文档与定义说明（LSP textDocument/hover）。用于理解不熟悉的 API。",
      schema: z.object({
        path: z.string(),
        line: z.number(),
        character: z.number().optional(),
      }),
      async execute({ path, line, character }) {
        if (!lsp) return { content: "LSP 未启用" };
        try {
          const hover = await lsp.hover(path, line, character ?? 1);
          return { content: hover?.contents || "该位置没有可用的悬停信息" };
        } catch (error) {
          return fail(error);
        }
      },
    }),
    createTool({
      name: "get_diagnostics",
      description: "获取语言服务器报告的编译/类型/语法诊断（错误与警告）。修改代码后调用，用于自测与修复；可指定文件。",
      schema: z.object({
        path: z.string().optional().describe("只看某个文件；省略则返回最近一次全部诊断"),
        severity: z.enum(["error", "warning", "all"]).optional().describe("过滤级别，默认 all"),
      }),
      async execute({ path, severity }) {
        if (!lsp) return { content: "LSP 未启用" };
        try {
          let diagnostics = lsp.diagnostics(path);
          if (severity === "error") diagnostics = diagnostics.filter((item) => item.severity === "error");
          if (severity === "warning") diagnostics = diagnostics.filter((item) => item.severity === "warning");
          if (!diagnostics.length) {
            return { content: path ? `${path} 当前没有已报告的诊断（若刚打开，请稍候服务器完成分析）` : "当前没有已报告的诊断" };
          }
          const errors = diagnostics.filter((item) => item.severity === "error").length;
          const warnings = diagnostics.filter((item) => item.severity === "warning").length;
          const rendered = diagnostics
            .slice(0, 120)
            .map((item) => `${item.path}:${item.line}:${item.character} [${item.severity}] ${item.message}${item.source ? ` (${item.source})` : ""}`)
            .join("\n");
          return { content: `共 ${errors} 个错误、${warnings} 个警告：\n${rendered}` };
        } catch (error) {
          return fail(error);
        }
      },
    }),
  ];
}
