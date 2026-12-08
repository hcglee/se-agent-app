import {
  ContextHandoffEvent,
  ExternalInputRequiredEvent,
  MemoryCompactedEvent,
  MemoryWarningEvent,
  PersistenceWarningEvent,
  ReasoningDeltaEvent,
  RunCancelledEvent,
  RunCompletedEvent,
  RunFailedEvent,
  SECustomEvent,
  TextDeltaEvent,
  ToolCallCompletedEvent,
  ToolCallStartedEvent,
  ToolResultDeltaEvent,
  type AgentRunResult,
  type SEEvent,
} from "se-agent";
import type { AgentStreamEvent, FileDiff } from "../shared/types.js";

/**
 * The ONLY place where framework event classes are interpreted.
 *
 * se-agent stays behind the backend boundary. Electron IPC, browser SSE and
 * React receive only plain business DTOs from src/shared/types.ts; they never
 * import se-agent or inspect framework event instances.
 */
export class AgentEventAdapter {
  constructor(
    private readonly conversationId: string,
    private readonly runId: string,
  ) {}

  fromFrameworkEvent(event: SEEvent): AgentStreamEvent | null {
    if (event instanceof TextDeltaEvent) {
      return this.dto("text_delta", { delta: event.delta });
    }
    if (event instanceof ReasoningDeltaEvent) {
      return this.dto("reasoning_delta", { delta: event.delta });
    }
    if (event instanceof ToolCallStartedEvent) {
      return this.dto("tool_started", {
        callId: event.call.id,
        name: event.call.name,
        arguments: event.call.arguments,
      });
    }
    if (event instanceof ToolCallCompletedEvent) {
      return this.dto("tool_completed", {
        callId: event.result.callId,
        name: event.result.name,
        state: event.result.state,
        content: event.result.content,
        ...toolDataFields(event.result.data),
      });
    }
    if (event instanceof ToolResultDeltaEvent) {
      return this.dto("tool_output_delta", {
        callId: event.callId,
        delta: event.delta,
      });
    }
    if (event instanceof RunCompletedEvent) {
      return this.dto("run_completed", {
        output: event.output,
        steps: event.steps,
      });
    }
    if (event instanceof RunFailedEvent) {
      return this.dto("run_failed", {
        message: event.error.message,
        ...(event.error.status !== undefined ? { status: event.error.status } : {}),
        ...(event.error.retryable !== undefined ? { retryable: event.error.retryable } : {}),
      });
    }
    if (event instanceof RunCancelledEvent) {
      return this.dto("run_cancelled", {
        ...(event.reason ? { reason: event.reason } : {}),
      });
    }
    if (event instanceof MemoryCompactedEvent) {
      const strategy = event.summarized ? "已摘要归档" : "已截断移除";
      return this.dto("runtime_notice", {
        kind: "memory-compacted",
        message: `较早对话已压缩（${strategy} ${event.removed} 条，保留 ${event.after} 条）。`,
      });
    }
    // 请求层上下文交接（长任务中段）：先交接再开工的可见时刻
    if (event instanceof ContextHandoffEvent) {
      return this.dto("runtime_notice", {
        kind: "context-handoff",
        message: event.summarized
          ? `上下文已接近极限（触发规模约 ${event.tokens} tokens），旧上下文 ${event.removed} 条已交接为结构化摘要、保留最近 ${event.after} 条——先交接，再开工。`
          : `上下文已接近极限，旧上下文已截断让出 ${event.removed} 条（保留最近 ${event.after} 条），继续任务。`,
      });
    }
    if (event instanceof MemoryWarningEvent) {
      return this.dto("runtime_notice", {
        kind: "memory-write-failed",
        message: `记忆落账失败，本次回答可能不会写入长期记忆：${event.error}`,
      });
    }
    if (event instanceof PersistenceWarningEvent) {
      return this.dto("runtime_notice", {
        kind: "persistence-failed",
        message: `运行记录落盘失败，重启后可能无法恢复本次上下文：${event.error}`,
      });
    }
    if (event instanceof ExternalInputRequiredEvent) {
      return this.approvalDto(event.id, event.payload);
    }
    if (event instanceof SECustomEvent && event.name === "todo_updated") {
      const items = Array.isArray(event.payload)
        ? event.payload
            .filter(isTodoItem)
            .map((item) => ({ content: item.content, done: Boolean(item.done) }))
        : [];
      return this.dto("todos_updated", { items });
    }
    // Step/LLM/heartbeat/custom events are intentionally not forwarded in v1.
    return null;
  }

  /** 挂起审批载荷 → 审批 DTO（payload 由工作区工具构造） */
  private approvalDto(callId: string, payload: unknown): AgentStreamEvent {
    const proposal = (typeof payload === "object" && payload !== null ? payload : {}) as {
      kind?: string;
      path?: string;
      command?: string;
      diffs?: FileDiff[];
    };
    const kind = proposal.kind ?? "action";
    const titleMap: Record<string, string> = {
      write: "写入文件",
      edit: "修改文件",
      command: "执行命令",
      git_commit: "Git 提交",
    };
    const title = titleMap[kind] ?? "执行操作";
    const target = proposal.command ?? proposal.path ?? "";
    const summary =
      kind === "command"
        ? `在工作区执行：${proposal.command ?? ""}`
        : kind === "git_commit"
          ? `提交变更：${proposal.command ?? ""}`
          : `${title}：${proposal.path ?? ""}`;
    return this.dto("approval_required", {
      callId,
      tool: kind,
      title,
      summary,
      ...(proposal.diffs?.length ? { diffs: proposal.diffs } : {}),
      ...(proposal.command ? { command: proposal.command } : {}),
    });
  }

  /** Used only if the terminal framework event was not observed. */
  fromRunResult(result: AgentRunResult): AgentStreamEvent | null {
    if (result.status === "completed") {
      return this.dto("run_completed", {
        output: result.output ?? "",
        steps: result.steps,
      });
    }
    if (result.status === "failed" || result.status === "max_steps") {
      return this.dto("run_failed", {
        message: result.error?.message ?? `运行结束：${result.status}`,
      });
    }
    if (result.status === "cancelled") {
      return this.dto("run_cancelled", {
        ...(result.error?.message ? { reason: result.error.message } : {}),
      });
    }
    if (result.status === "paused") {
      return this.dto("run_failed", {
        message: "运行已暂停；当前桌面版本尚未提供恢复操作。",
      });
    }
    return null;
  }

  private dto<T extends AgentStreamEvent["type"]>(
    type: T,
    payload: Omit<Extract<AgentStreamEvent, { type: T }>, "type" | "conversationId" | "runId">,
  ): AgentStreamEvent {
    return {
      type,
      conversationId: this.conversationId,
      runId: this.runId,
      ...payload,
    } as AgentStreamEvent;
  }
}

const EVENT_FIELDS: Record<AgentStreamEvent["type"], readonly string[]> = {
  run_started: ["type", "conversationId", "runId", "at"],
  text_delta: ["type", "conversationId", "runId", "delta"],
  reasoning_delta: ["type", "conversationId", "runId", "delta"],
  tool_started: ["type", "conversationId", "runId", "callId", "name", "arguments"],
  tool_completed: ["type", "conversationId", "runId", "callId", "name", "state", "content", "diffs", "editId", "command", "exitCode"],
  tool_output_delta: ["type", "conversationId", "runId", "callId", "delta"],
  run_completed: ["type", "conversationId", "runId", "output", "steps"],
  run_failed: ["type", "conversationId", "runId", "message", "status", "retryable"],
  run_cancelled: ["type", "conversationId", "runId", "reason"],
  runtime_notice: ["type", "conversationId", "runId", "kind", "message"],
  approval_required: ["type", "conversationId", "runId", "callId", "tool", "title", "summary", "diffs", "command"],
  todos_updated: ["type", "conversationId", "runId", "items"],
  lsp_status: ["type", "id", "label", "state", "languages", "command", "error", "openDocuments", "diagnosticFiles"],
  lsp_diagnostics: ["type", "serverId", "diagnostics", "at"],
};

function toolDataFields(data: unknown): Partial<{ diffs: FileDiff[]; editId: string; command: string; exitCode: number }> {
  if (typeof data !== "object" || data === null) return {};
  const source = data as Record<string, unknown>;
  const fields: Partial<{ diffs: FileDiff[]; editId: string; command: string; exitCode: number }> = {};
  if (Array.isArray(source.diffs)) fields.diffs = source.diffs as FileDiff[];
  if (typeof source.editId === "string") fields.editId = source.editId;
  if (typeof source.command === "string") fields.command = source.command;
  if (typeof source.exitCode === "number") fields.exitCode = source.exitCode;
  return fields;
}

function isTodoItem(value: unknown): value is { content: string; done?: unknown } {
  return typeof value === "object" && value !== null && typeof (value as { content?: unknown }).content === "string";
}

/** Runtime guard against accidentally forwarding a framework event or Error. */
export function assertBusinessEvent(event: AgentStreamEvent): void {
  if (Object.getPrototypeOf(event) !== Object.prototype) {
    throw new Error("Agent transport event must be a plain object");
  }
  const allowed = new Set(EVENT_FIELDS[event.type]);
  for (const key of Object.keys(event)) {
    if (!allowed.has(key)) throw new Error(`Framework field leaked into business event: ${key}`);
  }
  // Only own transport keys are inspected; message/tool text may naturally
  // contain words such as "sessionId" and must not be rejected.
  JSON.stringify(event);
}
