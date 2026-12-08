/**
 * LSP 子系统对外 DTO（主进程 → 渲染层 / Agent 工具）。
 * 行号对外统一为 1-based；LSP 协议内部为 0-based，转换在 client 边界完成。
 */

export type LspLanguageId =
  | "typescript"
  | "typescriptreact"
  | "javascript"
  | "javascriptreact"
  | "python"
  | "go"
  | "rust"
  | "java"
  | "kotlin"
  | "csharp"
  | "c"
  | "cpp"
  | "css"
  | "html"
  | "json"
  | "markdown";

export interface LspServerStatus {
  /** 服务器种类：typescript / python / go … */
  id: string;
  label: string;
  /** stopped | starting | ready | error | unavailable（本机未安装） */
  state: "stopped" | "starting" | "ready" | "error" | "unavailable";
  /** 负责的语言 */
  languages: string[];
  /** 实际启动命令（便于诊断） */
  command?: string;
  error?: string;
  /** 已打开并同步的文档数 */
  openDocuments: number;
  /** 最近一次发布诊断的文件数 */
  diagnosticFiles: number;
}

export interface LspLocationView {
  path: string;
  line: number;
  character: number;
  endLine?: number;
  endCharacter?: number;
  /** 目标行预览文本 */
  preview?: string;
}

export interface LspSymbolView {
  name: string;
  kind: string;
  path: string;
  line: number;
  character: number;
  /** 容器名（类/模块），若服务器提供 */
  container?: string;
  detail?: string;
}

export interface LspHoverView {
  path: string;
  line: number;
  character: number;
  /** 纯文本化的 hover 内容（markdown 去除标记后截断） */
  contents: string;
}

export interface LspDiagnosticView {
  path: string;
  /** 1-based */
  line: number;
  character: number;
  severity: "error" | "warning" | "info" | "hint";
  message: string;
  source?: string;
  code?: string;
}

export interface LspDiagnosticsSummary {
  path: string;
  errorCount: number;
  warningCount: number;
  diagnostics: LspDiagnosticView[];
}

export interface LspDefinitionResult {
  locations: LspLocationView[];
}

export interface LspReferenceResult {
  references: LspLocationView[];
}
