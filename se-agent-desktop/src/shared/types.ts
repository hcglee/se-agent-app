import type { PluginBridgeRequest, PluginBridgeResponse, PluginInstallInput, PluginRecord } from "./plugin-types";

export type { PluginBridgeRequest, PluginBridgeResponse, PluginInstallInput, PluginRecord };

export type ProviderMode = "demo" | "openai";

export interface PublicSettings {
  mode: ProviderMode;
  baseURL: string;
  model: string;
  hasApiKey: boolean;
  apiKeyStorage: "encrypted" | "session" | "environment" | "none";
}

export interface SaveSettingsInput {
  mode?: ProviderMode;
  baseURL?: string;
  model?: string;
  /** Only sent when the user enters a new key; never returned to renderer. */
  apiKey?: string;
  clearApiKey?: boolean;
}

export interface SaveSettingsResult {
  settings: PublicSettings;
  warning?: string;
}

export interface ConnectionTestResult {
  ok: boolean;
  message: string;
  latencyMs?: number;
}

export interface ToolCallView {
  id: string;
  name: string;
  arguments: string;
  state: "running" | "success" | "error" | "denied" | "cancelled";
  content?: string;
}

/** 消息展示段：叙述文本与工具调用按事件时间交错，构成过程时间线。 */
export type MessageSegment =
  | { kind: "text"; text: string }
  | { kind: "tools"; items: ToolCallView[] };

export interface MessageView {
  id: string;
  role: "user" | "assistant";
  content: string;
  reasoning?: string;
  tools: ToolCallView[];
  status: "complete" | "streaming" | "failed" | "cancelled";
  error?: string;
  steps?: number;
  /** 过程时间线（叙述 ↔ 工具组交错）；旧数据缺省时由渲染层按 tools/content 合成。 */
  segments?: MessageSegment[];
  /** 本次运行耗时（毫秒），结束时写入；完成后用于「任务耗时」折叠行。 */
  durationMs?: number;
  /** 非致命运行提示（记忆压缩/落账失败/落盘失败），展示在消息末尾。 */
  notices?: string[];
  createdAt: string;
}

export interface ConversationSummary {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

// ---------- 编码能力（工作区 / diff / 待办 / 审批） ----------

export interface WorkspaceInfo {
  path: string;
  name: string;
  /** 探测到的技术栈标签，如 node / python / go */
  stack: string[];
  /** 是否为 git 仓库 */
  git: boolean;
}

export interface FileNode {
  name: string;
  /** 相对工作区根的 posix 路径；目录以 "/" 结尾 */
  path: string;
  kind: "dir" | "file";
}

export interface DiffLine {
  type: "add" | "del" | "ctx";
  text: string;
  oldLine?: number;
  newLine?: number;
}

export interface FileDiff {
  path: string;
  created?: boolean;
  additions: number;
  deletions: number;
  /** 统一 diff 行（含 3 行上下文），超大 diff 截断并标记 truncated */
  lines: DiffLine[];
  truncated?: boolean;
}

export interface TodoItemView {
  content: string;
  done: boolean;
}

export interface ToolCallView {
  id: string;
  name: string;
  arguments: string;
  state: "running" | "success" | "error" | "denied" | "cancelled";
  content?: string;
  /** 文件修改类工具：审批/完成后随事件携带的统一 diff */
  diffs?: FileDiff[];
  /** 已应用修改的快照 id，用于“放弃本次修改”还原 */
  editId?: string;
  /** 命令类工具：执行的命令行 */
  command?: string;
  exitCode?: number;
}

export interface PendingApproval {
  conversationId: string;
  runId: string;
  callId: string;
  tool: string;
  title: string;
  summary: string;
  diffs?: FileDiff[];
  command?: string;
}

// ---------- LSP（语言服务器 / 诊断） ----------

export interface LspServerStatus {
  id: string;
  label: string;
  state: "stopped" | "starting" | "ready" | "error" | "unavailable";
  languages: string[];
  command?: string;
  error?: string;
  openDocuments: number;
  diagnosticFiles: number;
}

export interface LspDiagnostic {
  path: string;
  line: number;
  character: number;
  severity: "error" | "warning" | "info" | "hint";
  message: string;
  source?: string;
  code?: string;
}

export interface ConversationDetail extends ConversationSummary {
  messages: MessageView[];
  /** 会话待办（编码任务计划），随 todos_updated 事件实时更新 */
  todos: TodoItemView[];
}

export interface SendMessageInput {
  conversationId?: string;
  content: string;
}

export interface SendMessageResult {
  conversation: ConversationDetail;
  runId: string;
}

export type AgentStreamEvent =
  | { type: "run_started"; conversationId: string; runId: string; at: string }
  | { type: "text_delta"; conversationId: string; runId: string; delta: string }
  | { type: "reasoning_delta"; conversationId: string; runId: string; delta: string }
  | {
      type: "tool_started";
      conversationId: string;
      runId: string;
      callId: string;
      name: string;
      arguments: string;
    }
  | {
      type: "tool_completed";
      conversationId: string;
      runId: string;
      callId: string;
      name: string;
      state: ToolCallView["state"];
      content: string;
      /** 文件修改类工具：随结果携带的 diff 与撤销快照 */
      diffs?: FileDiff[];
      editId?: string;
      command?: string;
      exitCode?: number;
    }
  | {
      type: "run_completed";
      conversationId: string;
      runId: string;
      output: string;
      steps: number;
    }
  | {
      type: "run_failed";
      conversationId: string;
      runId: string;
      message: string;
      /** 供应商 HTTP 状态码（存在时用于分类提示）。 */
      status?: number;
      /** 按状态码判断是否值得重试（429/5xx）。 */
      retryable?: boolean;
    }
  | {
      type: "run_cancelled";
      conversationId: string;
      runId: string;
      reason?: string;
    }
  | {
      type: "runtime_notice";
      conversationId: string;
      runId: string;
      kind: "memory-compacted" | "memory-write-failed" | "persistence-failed" | "context-handoff";
      message: string;
    }
  | {
      /** 工具执行中的流式输出增量（如命令输出） */
      type: "tool_output_delta";
      conversationId: string;
      runId: string;
      callId: string;
      delta: string;
    }
  | {
      /** 危险操作等待用户审批（写入/命令/git 提交）；由 run.resume(callId, decision) 恢复 */
      type: "approval_required";
      conversationId: string;
      runId: string;
      callId: string;
      tool: string;
      title: string;
      summary: string;
      diffs?: FileDiff[];
      command?: string;
    }
  | {
      /** 待办清单（编码任务计划）更新 */
      type: "todos_updated";
      conversationId: string;
      runId: string;
      items: TodoItemView[];
    }
  | ({
      /** 语言服务器状态变化（启动/就绪/错误/退出）；全局事件，无会话归属 */
      type: "lsp_status";
      conversationId?: undefined;
      runId?: undefined;
    } & LspServerStatus)
  | {
      /** 服务器推送的诊断（按文件全量）；全局事件，无会话归属 */
      type: "lsp_diagnostics";
      conversationId?: undefined;
      runId?: undefined;
      serverId: string;
      diagnostics: LspDiagnostic[];
      at: string;
    };

export interface AppInfo {
  version: string;
  platform: string;
  dataDir: string;
  seAgentVersion: string;
}

export interface DesktopApi {
  getSettings(): Promise<PublicSettings>;
  saveSettings(input: SaveSettingsInput): Promise<SaveSettingsResult>;
  testConnection(input?: SaveSettingsInput): Promise<ConnectionTestResult>;
  listConversations(): Promise<ConversationSummary[]>;
  getConversation(id: string): Promise<ConversationDetail | null>;
  createConversation(): Promise<ConversationDetail>;
  deleteConversation(id: string): Promise<void>;
  sendMessage(input: SendMessageInput): Promise<SendMessageResult>;
  stopRun(conversationId: string): Promise<void>;
  onAgentEvent(listener: (event: AgentStreamEvent) => void): () => void;
  getAppInfo(): Promise<AppInfo>;
  listPlugins(): Promise<PluginRecord[]>;
  installPlugin(input: PluginInstallInput): Promise<PluginRecord>;
  setPluginEnabled(id: string, enabled: boolean): Promise<PluginRecord>;
  uninstallPlugin(id: string): Promise<void>;
  selectPluginSource(kind?: "zip" | "directory"): Promise<PluginInstallInput | null>;
  getWorkspace(): Promise<WorkspaceInfo | null>;
  setWorkspace(path?: string): Promise<WorkspaceInfo | null>;
  closeWorkspace(): Promise<WorkspaceInfo | null>;
  listWorkspaceDir(dir?: string): Promise<FileNode[]>;
  restoreWorkspaceFile(path: string, editId: string): Promise<{ ok: boolean; message: string }>;
  respondApproval(conversationId: string, callId: string, approved: boolean, feedback?: string): Promise<void>;
  listMcpServers(): Promise<McpServerStatus[]>;
  listLspServers(): Promise<LspServerStatus[]>;
  restartLspServer(id: string): Promise<void>;
  getLspDiagnostics(path?: string): Promise<LspDiagnostic[]>;
  pluginBridge(request: PluginBridgeRequest, viewId: string): Promise<PluginBridgeResponse>;
  getPluginViewUrl(viewId: string): string;
  openDataDir(): Promise<void>;
  openExternal(url: string): Promise<void>;
  minimizeWindow(): void;
  maximizeWindow(): void;
  closeWindow(): void;
}

export interface McpServerStatus {
  name: string;
  type: "stdio" | "http";
  ok: boolean;
  tools: string[];
  error?: string;
}
