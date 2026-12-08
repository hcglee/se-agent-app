import { useEffect, useRef, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  Check,
  ChevronDown,
  CircleAlert,
  Copy,
  FilePlus2,
  FileText,
  LoaderCircle,
  ListChecks,
  RotateCcw,
  Search,
  ShieldCheck,
  SquarePen,
  Terminal,
  TriangleAlert,
  Wrench,
  X,
} from "lucide-react";
import type {
  DiffLine,
  FileDiff,
  MessageSegment,
  MessageView,
  PendingApproval,
  TodoItemView,
  ToolCallView,
} from "@shared/types";
import { api } from "../api";
import { BrandMark } from "./BrandMark";

interface MessageListProps {
  messages: MessageView[];
  running: boolean;
  /** 当前会话待办清单（编码任务计划） */
  todos: TodoItemView[];
  /** 等待用户审批的危险操作 */
  pending: PendingApproval[];
  onRespondApproval: (callId: string, approved: boolean, feedback?: string) => Promise<void>;
}

export function MessageList({ messages, running, todos, pending, onRespondApproval }: MessageListProps) {
  const bottomRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const shouldStick = useRef(true);

  useEffect(() => {
    if (shouldStick.current) bottomRef.current?.scrollIntoView({ block: "end" });
  }, [messages, pending, todos]);

  const handleScroll = (): void => {
    const element = scrollRef.current;
    if (!element) return;
    shouldStick.current = element.scrollHeight - element.scrollTop - element.clientHeight < 120;
  };

  return (
    <div className="message-scroll" ref={scrollRef} onScroll={handleScroll}>
      <div className="message-list">
        {todos.length ? <TodoStrip todos={todos} /> : null}
        {messages.map((message) => (
          <MessageBubble key={message.id} message={message} running={running} />
        ))}
        {pending.map((approval) => (
          <ApprovalCard key={approval.callId} approval={approval} onRespond={onRespondApproval} />
        ))}
        <div ref={bottomRef} />
      </div>
    </div>
  );
}

function TodoStrip({ todos }: { todos: TodoItemView[] }) {
  const done = todos.filter((item) => item.done).length;
  return (
    <div className="todo-strip">
      <div className="todo-strip-head">
        <ListChecks size={13} />
        <span>任务计划</span>
        <span className="todo-progress">{done}/{todos.length}</span>
      </div>
      <ol>
        {todos.map((item, index) => (
          <li key={`${index}-${item.content}`} className={item.done ? "done" : ""}>
            <span className="todo-check">{item.done ? "✓" : ""}</span>
            {item.content}
          </li>
        ))}
      </ol>
    </div>
  );
}

/**
 * 消息时间线：叙述文本段与工具组按事件序交错（TRAE 风格的过程输出）。
 * 运行中完整展开；完成后过程折叠为「任务耗时」行、结论单独突出。
 */
function MessageBubble({ message, running }: { message: MessageView; running: boolean }) {
  if (message.role === "user") {
    return (
      <article className="message user-message">
        <div className="user-bubble">{message.content}</div>
      </article>
    );
  }

  const streaming = running && message.status === "streaming";
  const settled = message.status === "complete";
  const segments = ensureSegments(message);
  const hasTools = segments.some((segment) => segment.kind === "tools");
  const lastText = lastTextSegment(segments);
  // 完成后：除结论外的过程（叙述 + 工具组）折叠进「任务耗时」行
  const foldProcess = settled && hasTools;
  const processSegments = foldProcess && lastText ? segments.slice(0, -1) : segments;
  const conclusion = foldProcess && lastText ? lastText.text : "";
  const toolCalls = segments.reduce((sum, segment) => (segment.kind === "tools" ? sum + segment.items.length : sum), 0);

  const waiting = streaming && !message.content && !message.tools.length && !message.reasoning;
  const thinkingTail = streaming && !message.content && message.reasoning ? reasoningTail(message.reasoning) : "";
  const lastSegment = segments[segments.length - 1];
  const planningNext =
    streaming && !thinkingTail && lastSegment?.kind === "tools" && lastSegment.items.every((item) => item.state !== "running");

  return (
    <article className="message assistant-message">
      <div className="assistant-avatar"><BrandMark size={27} /></div>
      <div className="assistant-body">
        <div className="assistant-name">SE Agent</div>
        {message.reasoning ? <ReasoningBlock content={message.reasoning} /> : null}
        {foldProcess ? (
          <details className="process-fold">
            <summary>
              <ChevronDown size={13} />
              <span>{message.durationMs ? `任务耗时 ${formatDuration(message.durationMs)}` : "过程详情"}</span>
              <span className="process-fold-meta">
                {message.steps ? `${message.steps} 步 · ` : ""}
                {toolCalls} 次工具调用
              </span>
            </summary>
            <Timeline segments={processSegments} streaming={false} />
          </details>
        ) : (
          <Timeline segments={segments} streaming={streaming} />
        )}
        {conclusion ? (
          <div className="markdown-body conclusion-body">
            <ReactMarkdown remarkPlugins={[remarkGfm]}>{conclusion}</ReactMarkdown>
          </div>
        ) : null}
        {waiting ? (
          <div className="thinking-indicator"><LoaderCircle size={15} className="spin" /> 正在思考…</div>
        ) : null}
        {!waiting && thinkingTail ? (
          <div className="stream-status">
            <LoaderCircle size={13} className="spin" />
            <span>正在思考 {thinkingTail}</span>
          </div>
        ) : null}
        {planningNext ? (
          <div className="stream-status">
            <LoaderCircle size={13} className="spin" />
            <span>正在规划下一步</span>
          </div>
        ) : null}
        {message.status === "failed" ? (
          <div className="message-error">
            <CircleAlert size={16} />
            <div>
              <strong>本次运行失败</strong>
              <p>{message.error ?? "未知错误"}</p>
            </div>
          </div>
        ) : null}
        {message.notices?.length ? (
          <div className="message-notices">
            {message.notices.map((notice, index) => (
              <div key={`${index}-${notice}`} className="message-notice">
                <TriangleAlert size={13} />
                <span>{notice}</span>
              </div>
            ))}
          </div>
        ) : null}
        {message.status === "cancelled" ? <div className="cancelled-note">已停止生成</div> : null}
        {message.status === "complete" && message.content ? <MessageActions content={message.content} /> : null}
      </div>
    </article>
  );
}

/** 旧数据兼容：无 segments 的历史消息按 tools/content 合成时间线。 */
export function ensureSegments(message: MessageView): MessageSegment[] {
  if (message.segments?.length) return message.segments;
  const segments: MessageSegment[] = [];
  if (message.tools.length) segments.push({ kind: "tools", items: message.tools });
  if (message.content) segments.push({ kind: "text", text: message.content });
  return segments;
}

function lastTextSegment(segments: MessageSegment[]): { kind: "text"; text: string } | null {
  const last = segments[segments.length - 1];
  return last && last.kind === "text" ? { kind: "text", text: last.text } : null;
}

function Timeline({ segments, streaming }: { segments: MessageSegment[]; streaming: boolean }) {
  const visible = segments.filter((segment) => segment.kind !== "text" || segment.text.trim());
  if (!visible.length) return null;
  return (
    <div className="activity-timeline">
      {visible.map((segment, index) =>
        segment.kind === "text" ? (
          <div key={index} className="markdown-body narration-body">
            <ReactMarkdown remarkPlugins={[remarkGfm]}>{segment.text}</ReactMarkdown>
            {streaming && index === visible.length - 1 ? <span className="stream-caret" /> : null}
          </div>
        ) : (
          <ToolGroup key={index} items={segment.items} />
        ),
      )}
    </div>
  );
}

function ReasoningBlock({ content }: { content: string }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="reasoning-block" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>
        <ChevronDown size={13} className={open ? "rotate" : ""} />
        思考过程
      </summary>
      <pre>{content}</pre>
    </details>
  );
}

// ---------- 工具活动组：汇总行 + 可展开的紧凑工具行 ----------

const CATEGORY_ORDER = ["search", "read", "write", "edit", "command", "other"] as const;
type ToolCategory = (typeof CATEGORY_ORDER)[number];

const CATEGORY_SUMMARY: Record<ToolCategory, (count: number) => string> = {
  search: (count) => `已搜索 ${count} 次`,
  read: (count) => `已读取 ${count} 个文件`,
  write: (count) => `已创建 ${count} 个文件`,
  edit: (count) => `已编辑 ${count} 个文件`,
  command: (count) => `执行 ${count} 条命令`,
  other: (count) => `执行 ${count} 项操作`,
};

function toolCategory(name: string): ToolCategory {
  if (["glob", "grep", "search_symbol", "find_refs", "memory_search"].includes(name)) return "search";
  if (["read_file", "list_dir", "file_symbols"].includes(name)) return "read";
  if (["write_file", "write"].includes(name)) return "write";
  if (["edit_file", "edit"].includes(name)) return "edit";
  if (["run_command", "command"].includes(name)) return "command";
  return "other";
}

function groupSummary(items: ToolCallView[]): string {
  const counts = new Map<ToolCategory, number>();
  for (const tool of items) {
    const category = toolCategory(tool.name);
    counts.set(category, (counts.get(category) ?? 0) + 1);
  }
  const parts = CATEGORY_ORDER
    .map((category) => ({ category, count: counts.get(category) ?? 0 }))
    .filter((entry) => entry.count > 0)
    .map((entry) => CATEGORY_SUMMARY[entry.category](entry.count));
  return parts.join("，") || "执行完毕";
}

function ToolGroup({ items }: { items: ToolCallView[] }) {
  const anyRunning = items.some((tool) => tool.state === "running");
  const hasFailed = items.some((tool) => tool.state === "error" || tool.state === "denied");
  // 组内出现执行中的调用时自动展开；结束后保持用户可控
  const [open, setOpen] = useState(anyRunning);
  useEffect(() => {
    if (anyRunning) setOpen(true);
  }, [anyRunning]);

  return (
    <div className={`tool-group${open ? " open" : ""}${hasFailed ? " has-error" : ""}`}>
      <button className="tool-group-summary" onClick={() => setOpen((value) => !value)} aria-expanded={open}>
        {anyRunning ? <LoaderCircle size={13} className="spin" /> : hasFailed ? <CircleAlert size={13} /> : null}
        <span className="tool-group-label">{groupSummary(items)}</span>
        <ChevronDown size={13} className={open ? "rotate" : ""} />
      </button>
      {open ? (
        <div className="tool-group-items">
          {items.map((tool) => <CompactToolRow key={tool.id} tool={tool} />)}
        </div>
      ) : null}
    </div>
  );
}

function toolIcon(tool: ToolCallView, running: boolean, failed: boolean): ReactNode {
  if (running) return <LoaderCircle size={13} className="spin" />;
  if (failed) return <CircleAlert size={13} />;
  switch (toolCategory(tool.name)) {
    case "search": return <Search size={13} />;
    case "read": return <FileText size={13} />;
    case "write": return <FilePlus2 size={13} />;
    case "edit": return <SquarePen size={13} />;
    case "command": return <Terminal size={13} />;
    default: return <Wrench size={13} />;
  }
}

function rowLabel(tool: ToolCallView): string {
  const running = tool.state === "running";
  const failed = tool.state === "error" || tool.state === "denied";
  switch (toolCategory(tool.name)) {
    case "command": return running ? "正在执行命令" : failed ? "命令执行失败" : "命令已执行";
    case "read": return running ? "正在读取" : failed ? "读取失败" : "已读取";
    case "write": return running ? "正在创建文件" : failed ? "创建失败" : "已创建";
    case "edit": return running ? "正在编辑文件" : failed ? "编辑失败" : "已编辑";
    case "search": return running ? "正在搜索" : failed ? "搜索失败" : "已搜索";
    default: {
      const base = formatToolName(tool.name);
      return running ? `正在${base}` : base;
    }
  }
}

function CompactToolRow({ tool }: { tool: ToolCallView }) {
  const isCommandTool = Boolean(tool.command) || tool.name === "run_command";
  const defaultOpen = (isCommandTool && tool.state === "running") || false;
  const [open, setOpen] = useState(defaultOpen);
  const [reverting, setReverting] = useState(false);
  const [revertNote, setRevertNote] = useState("");
  const running = tool.state === "running";
  const failed = tool.state === "error" || tool.state === "denied";
  const canRevert = Boolean(tool.state === "success" && tool.editId && tool.diffs?.length);
  const additions = tool.diffs?.reduce((sum, diff) => sum + diff.additions, 0) ?? 0;

  const revert = async (): Promise<void> => {
    if (!tool.editId || !tool.diffs?.length) return;
    setReverting(true);
    try {
      const result = await api.restoreWorkspaceFile(tool.diffs[0].path, tool.editId);
      setRevertNote(result.ok ? "已还原到修改前" : result.message);
    } catch (reason) {
      setRevertNote(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setReverting(false);
    }
  };

  return (
    <div className={`compact-tool ${tool.state} ${open ? "open" : ""}`}>
      <button className="compact-tool-head" onClick={() => setOpen((value) => !value)} aria-expanded={open}>
        <span className="compact-tool-icon">{toolIcon(tool, running, failed)}</span>
        <span className="compact-tool-label">{rowLabel(tool)}</span>
        <span className="compact-tool-target">{toolTarget(tool)}</span>
        {tool.state === "success" && additions ? <em className="compact-add">+{additions}</em> : null}
        <ChevronDown size={12} className={open ? "rotate" : ""} />
      </button>
      {open ? (
        <div className="compact-tool-body">
          {tool.command ? <div className="command-echo"><Terminal size={12} /><code>{tool.command}</code></div> : null}
          {tool.diffs?.length
            ? tool.diffs.map((diff) => <DiffCard key={diff.path} diff={diff} />)
            : tool.arguments && tool.name !== "run_command"
              ? <div><span>参数</span><code>{prettyJson(tool.arguments)}</code></div>
              : null}
          {tool.content && !isCommandTool ? <div><span>结果</span><pre>{tool.content}</pre></div> : null}
          {isCommandTool && tool.content ? <div className="terminal-block"><pre>{tool.content}</pre></div> : null}
          {tool.exitCode !== undefined ? (
            <div className={`exit-code ${tool.exitCode === 0 ? "ok" : "bad"}`}>
              退出码 {tool.exitCode}
            </div>
          ) : null}
          <div className="tool-row-actions">
            {canRevert ? (
              <button className="revert-button" onClick={() => void revert()} disabled={reverting}>
                <RotateCcw size={12} />
                {reverting ? "还原中…" : "放弃本次修改"}
              </button>
            ) : null}
            {revertNote ? <span className="revert-note">{revertNote}</span> : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** Diff 卡片：统一 diff 行渲染（add/del/ctx），含统计与截断标记 */
export function DiffCard({ diff }: { diff: FileDiff }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="diff-card">
      <button className="diff-head" onClick={() => setOpen((value) => !value)}>
        <ChevronDown size={13} className={open ? "rotate" : ""} />
        <span className="diff-path">{diff.path}</span>
        {diff.created ? <span className="diff-badge">新建</span> : null}
        <span className="diff-stat">
          <em className="add">+{diff.additions}</em>
          <em className="del">-{diff.deletions}</em>
        </span>
        {diff.truncated ? <span className="diff-badge warn">已截断</span> : null}
      </button>
      {open ? (
        <div className="diff-body">
          {diff.lines.map((line, index) => <DiffRow key={index} line={line} />)}
        </div>
      ) : null}
    </div>
  );
}

function DiffRow({ line }: { line: DiffLine }) {
  const sign = line.type === "add" ? "+" : line.type === "del" ? "-" : " ";
  return (
    <div className={`diff-line ${line.type}`}>
      <span className="diff-sign">{sign}</span>
      <span className="diff-text">{line.text || " "}</span>
    </div>
  );
}

/** 危险操作审批卡：写入/编辑/命令/git 提交挂起等待用户决策 */
function ApprovalCard({
  approval,
  onRespond,
}: {
  approval: PendingApproval;
  onRespond: (callId: string, approved: boolean, feedback?: string) => Promise<void>;
}) {
  const [feedback, setFeedback] = useState("");
  const [busy, setBusy] = useState(false);
  const respond = async (approved: boolean): Promise<void> => {
    setBusy(true);
    try {
      await onRespond(approval.callId, approved, approved ? undefined : feedback.trim() || undefined);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="approval-card">
      <div className="approval-head">
        <ShieldCheck size={16} />
        <strong>{approval.title}</strong>
        <span className="approval-tool">{formatToolName(approval.tool)}</span>
      </div>
      <p className="approval-summary">{approval.summary}</p>
      {approval.diffs?.length
        ? approval.diffs.map((diff) => <DiffCard key={diff.path} diff={diff} />)
        : null}
      {approval.command ? <div className="terminal-block compact"><pre>{approval.command}</pre></div> : null}
      <div className="approval-actions">
        <input
          className="approval-feedback"
          value={feedback}
          onChange={(event) => setFeedback(event.target.value)}
          placeholder="拒绝时可选：给 Agent 的反馈（如何调整）"
          aria-label="拒绝反馈"
        />
        <button className="approval-deny" onClick={() => void respond(false)} disabled={busy}>
          <X size={14} />
          拒绝
        </button>
        <button className="approval-approve" onClick={() => void respond(true)} disabled={busy}>
          <Check size={14} />
          批准执行
        </button>
      </div>
    </div>
  );
}

function MessageActions({ content }: { content: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      // Clipboard access can be unavailable in a restricted X11 session.
    }
  };
  return (
    <div className="message-actions">
      <button onClick={copy} title="复制回答">
        {copied ? <Check size={13} /> : <Copy size={13} />}
        {copied ? "已复制" : "复制"}
      </button>
      <span><Terminal size={12} /> se-agent</span>
    </div>
  );
}

// ---------- 展示辅助 ----------

function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return minutes ? `${minutes}m ${seconds}s` : `${seconds}s`;
}

/** 运行中状态行的思考摘要：取推理尾部，压成单行 */
function reasoningTail(text: string): string {
  const compact = text.replaceAll(/\s+/g, " ").trim();
  if (!compact) return "";
  return compact.length > 96 ? `…${compact.slice(-96)}` : compact;
}

/** 工具行的目标摘要：文件路径 / 命令行 */
function toolTarget(tool: ToolCallView): string {
  if (tool.command) return tool.command;
  if (tool.diffs?.length) return tool.diffs.map((diff) => diff.path).join(", ");
  try {
    const args = JSON.parse(tool.arguments) as { path?: string; pattern?: string; query?: string };
    return args.path ?? args.pattern ?? args.query ?? "";
  } catch {
    return "";
  }
}

function formatToolName(name: string): string {
  const labels: Record<string, string> = {
    get_current_time: "获取本机时间",
    list_dir: "列出目录",
    read_file: "读取文件",
    glob: "文件匹配",
    grep: "搜索文本",
    write_file: "写入文件",
    edit_file: "编辑文件",
    run_command: "执行命令",
    git_status: "Git 状态",
    git_diff: "Git 差异",
    git_log: "提交历史",
    git_commit: "Git 提交",
    file_symbols: "文件符号",
    search_symbol: "符号搜索",
    find_refs: "引用查找",
    todo_write: "更新待办",
    todo_reset: "清空待办",
    save_memory: "保存记忆",
    memory_search: "检索记忆",
    write: "写入文件",
    edit: "编辑文件",
    command: "执行命令",
  };
  return labels[name] ?? name.replaceAll("_", " ");
}

function prettyJson(value: string): string {
  try {
    return JSON.stringify(JSON.parse(value), null, 2);
  } catch {
    return value || "{}";
  }
}
