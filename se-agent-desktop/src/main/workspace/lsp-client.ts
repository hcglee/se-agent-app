import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { pathToFileURL, fileURLToPath } from "node:url";
import {
  createMessageConnection,
  StreamMessageReader,
  StreamMessageWriter,
  type MessageConnection,
} from "vscode-jsonrpc/node";
import {
  DefinitionRequest,
  DidChangeTextDocumentNotification,
  DidCloseTextDocumentNotification,
  DidOpenTextDocumentNotification,
  DidSaveTextDocumentNotification,
  DocumentSymbolRequest,
  HoverRequest,
  InitializedNotification,
  InitializeRequest,
  PublishDiagnosticsNotification,
  ReferencesRequest,
  ShutdownRequest,
  ExitNotification,
  WorkspaceSymbolRequest,
  type Diagnostic,
  type Location,
  type LocationLink,
  type DocumentSymbol,
  type SymbolInformation,
} from "vscode-languageserver-protocol";
import type {
  LspDiagnosticView,
  LspHoverView,
  LspLocationView,
  LspServerStatus,
  LspSymbolView,
} from "./lsp-types.js";
import { languageIdForPath, type ServerDefinition } from "./lsp-servers.js";

/**
 * 单个语言服务器的完整 LSP 会话：
 * - JSON-RPC over stdio（vscode-jsonrpc，VS Code 同款协议库）
 * - initialize → initialized → didOpen/didChange/didSave/didClose 生命周期
 * - textDocument/definition、references、hover、documentSymbol、workspaceSymbol
 * - textDocument/publishDiagnostics 通知 → 按文件聚合
 *
 * 坐标转换：协议 0-based → 对外 1-based（行/字符均 +1）。
 */

interface OpenDocument {
  uri: string;
  path: string;
  version: number;
  content: string;
}

export type DiagnosticsListener = (serverId: string, path: string, diagnostics: LspDiagnosticView[]) => void;
export type StatusListener = (status: LspServerStatus) => void;

const REQUEST_TIMEOUT_MS = 15_000;

export class LspSession {
  readonly serverDef: ServerDefinition;
  private connection: MessageConnection | null = null;
  private child: ChildProcessWithoutNullStreams | null = null;
  private state: LspServerStatus["state"] = "stopped";
  private errorMessage?: string;
  private readonly documents = new Map<string, OpenDocument>();
  private readonly diagnostics = new Map<string, LspDiagnosticView[]>();
  private startPromise: Promise<void> | null = null;
  private root = "";
  private onDiagnostics: DiagnosticsListener;
  private onStatus: StatusListener;
  private stderrTail = "";

  constructor(serverDef: ServerDefinition, callbacks: { diagnostics: DiagnosticsListener; status: StatusListener }) {
    this.serverDef = serverDef;
    this.onDiagnostics = callbacks.diagnostics;
    this.onStatus = callbacks.status;
  }

  get id(): string {
    return this.serverDef.id;
  }

  handlesPath(path: string): boolean {
    const lower = path.toLowerCase();
    return this.serverDef.extensions.some((ext) => lower.endsWith(ext));
  }

  status(): LspServerStatus {
    return {
      id: this.id,
      label: this.serverDef.label,
      state: this.state,
      languages: this.serverDef.languages,
      command: `${this.serverDef.command} ${this.serverDef.args.join(" ")}`.trim(),
      ...(this.errorMessage ? { error: this.errorMessage } : {}),
      openDocuments: this.documents.size,
      diagnosticFiles: this.diagnostics.size,
    };
  }

  private setState(state: LspServerStatus["state"], error?: string): void {
    this.state = state;
    this.errorMessage = error;
    this.onStatus(this.status());
  }

  async start(root: string): Promise<void> {
    this.root = root;
    if (this.state === "ready") return;
    if (this.startPromise) return this.startPromise;
    this.setState("starting");
    this.startPromise = this.doStart().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private async doStart(): Promise<void> {
    try {
      const child = spawn(this.serverDef.command, this.serverDef.args, {
        cwd: this.root,
        env: { ...process.env, ...this.serverDef.env },
        stdio: ["pipe", "pipe", "pipe"],
      });
      this.child = child;
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        this.stderrTail = (this.stderrTail + chunk).slice(-4000);
      });
      child.on("exit", (code, signal) => {
        if (this.state !== "stopped") {
          this.setState("error", `语言服务器退出（code=${code ?? "?"} signal=${signal ?? "?"}）${this.stderrTail.slice(-300)}`);
        }
        this.connection?.dispose();
        this.connection = null;
        this.documents.clear();
      });
      child.on("error", (error) => {
        this.setState("error", `无法启动：${error.message}`);
      });

      const connection = createMessageConnection(
        new StreamMessageReader(child.stdout),
        new StreamMessageWriter(child.stdin),
      );
      this.connection = connection;

      connection.onNotification(PublishDiagnosticsNotification.type, (params) => {
        const absPath = uriToPath(params.uri);
        if (!absPath) return;
        const path = relativePath(this.root, absPath);
        const views = params.diagnostics.map((diagnostic) => toDiagnosticView(path, diagnostic));
        if (views.length) this.diagnostics.set(path, views);
        else this.diagnostics.delete(path);
        this.onDiagnostics(this.id, path, views);
        this.onStatus(this.status());
      });
      connection.onRequest("workspace/configuration" as never, () => {
        // 部分服务器会请求配置；返回与请求项等长的 null，使用 initializationOptions 默认值
        return [];
      });
      connection.onError(([error]) => {
        this.errorMessage = error.message;
      });
      connection.listen();

      const rootUri = pathToFileURL(this.root).toString();
      const initResult = await this.request<{ capabilities?: unknown }>(
        InitializeRequest.type,
        {
          processId: process.pid,
          clientInfo: { name: "se-agent-desktop", version: "0.1.0" },
          rootUri,
          rootPath: this.root,
          workspaceFolders: [{ uri: rootUri, name: this.root.split(/[\\/]/).at(-1) ?? this.root }],
          capabilities: {
            workspace: {
              workspaceFolders: true,
              configuration: true,
              symbol: { dynamicRegistration: false },
            },
            textDocument: {
              synchronization: { didSave: true, dynamicRegistration: false },
              publishDiagnostics: { relatedInformation: false, versionSupport: false },
              definition: { linkSupport: true },
              references: {},
              hover: { contentFormat: ["markdown", "plaintext"] },
              documentSymbol: { hierarchicalDocumentSymbolSupport: true },
            },
          },
          ...(this.serverDef.initializationOptions
            ? { initializationOptions: this.serverDef.initializationOptions }
            : {}),
        },
        30_000,
      );
      if (initResult.capabilities === undefined) throw new Error("initialize 返回缺少 capabilities");
      await connection.sendNotification(InitializedNotification.type, {});
      this.setState("ready");
    } catch (error) {
      this.setState("error", error instanceof Error ? error.message : String(error));
      this.child?.kill();
      this.child = null;
      this.connection?.dispose();
      this.connection = null;
      throw error;
    }
  }

  /** 确保文档已打开且内容最新（Agent 读取/编辑后调用） */
  async syncDocument(path: string, content: string): Promise<void> {
    if (!this.connection || this.state !== "ready") return;
    const abs = path;
    const uri = pathToFileURL(abs).toString();
    const existing = this.documents.get(uri);
    const languageId = languageIdForPath(path) ?? "plaintext";
    if (!existing) {
      const document: OpenDocument = { uri, path: abs, version: 1, content };
      this.documents.set(uri, document);
      await this.connection.sendNotification(DidOpenTextDocumentNotification.type, {
        textDocument: { uri, languageId, version: document.version, text: content },
      });
      this.onStatus(this.status());
      return;
    }
    if (existing.content === content) return;
    existing.version += 1;
    existing.content = content;
    await this.connection.sendNotification(DidChangeTextDocumentNotification.type, {
      textDocument: { uri, version: existing.version },
      contentChanges: [{ text: content }],
    });
  }

  async didSave(path: string, content?: string): Promise<void> {
    if (!this.connection || this.state !== "ready") return;
    const uri = pathToFileURL(path).toString();
    if (content !== undefined) await this.syncDocument(path, content);
    const document = this.documents.get(uri);
    await this.connection.sendNotification(DidSaveTextDocumentNotification.type, {
      textDocument: { uri },
      ...(document ? { text: document.content } : {}),
    });
  }

  async closeDocument(path: string): Promise<void> {
    if (!this.connection) return;
    const uri = pathToFileURL(path).toString();
    if (!this.documents.has(uri)) return;
    this.documents.delete(uri);
    await this.connection.sendNotification(DidCloseTextDocumentNotification.type, { textDocument: { uri } });
  }

  private async request<R>(type: unknown, params: unknown, timeout = REQUEST_TIMEOUT_MS): Promise<R> {
    if (!this.connection) throw new Error("语言服务器未连接");
    const requestType = type as { method: string; numberOfParams?: number };
    let timer: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`LSP 请求超时：${requestType.method}`)), timeout);
    });
    try {
      return (await Promise.race([
        this.connection.sendRequest(requestType as never, params as never),
        timeoutPromise,
      ])) as R;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async ensureReady(): Promise<void> {
    if (this.state === "ready" && this.connection) return;
    if (this.state === "starting" && this.startPromise) {
      await this.startPromise;
      return;
    }
    await this.start(this.root);
  }

  async gotoDefinition(path: string, line: number, character: number): Promise<LspLocationView[]> {
    await this.ensureReady();
    const result = await this.request<Location | Location[] | LocationLink[] | null>(DefinitionRequest.type, {
      textDocument: { uri: pathToFileURL(path).toString() },
      position: toLspPosition(line, character),
    });
    return normalizeLocations(result, this.root);
  }

  async findReferences(path: string, line: number, character: number, includeDeclaration = true): Promise<LspLocationView[]> {
    await this.ensureReady();
    const result = await this.request<Location[] | null>(ReferencesRequest.type, {
      textDocument: { uri: pathToFileURL(path).toString() },
      position: toLspPosition(line, character),
      context: { includeDeclaration },
    });
    return normalizeLocations(result, this.root);
  }

  async hover(path: string, line: number, character: number): Promise<LspHoverView | null> {
    await this.ensureReady();
    const result = await this.request<{ contents?: unknown } | null>(HoverRequest.type, {
      textDocument: { uri: pathToFileURL(path).toString() },
      position: toLspPosition(line, character),
    });
    const contents = hoverToText(result?.contents);
    if (!contents) return null;
    return { path: relativePath(this.root, path), line, character, contents: contents.slice(0, 4000) };
  }

  async documentSymbols(path: string): Promise<LspSymbolView[]> {
    await this.ensureReady();
    const uri = pathToFileURL(path).toString();
    const result = await this.request<DocumentSymbol[] | SymbolInformation[] | null>(DocumentSymbolRequest.type, {
      textDocument: { uri },
    });
    return normalizeSymbols(result, this.root, path);
  }

  async workspaceSymbols(query: string): Promise<LspSymbolView[]> {
    await this.ensureReady();
    const result = await this.request<SymbolInformation[] | null>(WorkspaceSymbolRequest.type, { query });
    return (result ?? []).slice(0, 200).map((symbol) => ({
      name: symbol.name,
      kind: symbolKindName(symbol.kind),
      path: relativePath(this.root, uriToPath(symbol.location.uri) ?? ""),
      line: symbol.location.range.start.line + 1,
      character: symbol.location.range.start.character + 1,
      ...(symbol.containerName ? { container: symbol.containerName } : {}),
    }));
  }

  diagnosticsFor(path?: string): LspDiagnosticView[] {
    if (path) return this.diagnostics.get(path) ?? [];
    return [...this.diagnostics.values()].flat();
  }

  async shutdown(): Promise<void> {
    if (this.connection && this.state === "ready") {
      try {
        await this.request(ShutdownRequest.type, undefined, 3000);
        await this.connection.sendNotification(ExitNotification.type);
      } catch {
        // 超时/已退出：直接 kill
      }
    }
    this.setState("stopped");
    this.connection?.dispose();
    this.connection = null;
    this.child?.kill();
    this.child = null;
    this.documents.clear();
  }
}

// ---------- 坐标/结果转换 ----------

export function toLspPosition(line1: number, character1: number): { line: number; character: number } {
  return { line: Math.max(0, line1 - 1), character: Math.max(0, character1 - 1) };
}

function normalizeLocations(result: Location | Location[] | LocationLink[] | null, root: string): LspLocationView[] {
  if (!result) return [];
  const list = Array.isArray(result) ? result : [result];
  const views: LspLocationView[] = [];
  for (const item of list) {
    if ("targetUri" in item) {
      const target = item as LocationLink;
      const abs = uriToPath(target.targetUri);
      if (!abs) continue;
      views.push({
        path: relativePath(root, abs),
        line: target.targetSelectionRange.start.line + 1,
        character: target.targetSelectionRange.start.character + 1,
        endLine: target.targetSelectionRange.end.line + 1,
        endCharacter: target.targetSelectionRange.end.character + 1,
      });
    } else {
      const location = item as Location;
      const abs = uriToPath(location.uri);
      if (!abs) continue;
      views.push({
        path: relativePath(root, abs),
        line: location.range.start.line + 1,
        character: location.range.start.character + 1,
        endLine: location.range.end.line + 1,
        endCharacter: location.range.end.character + 1,
      });
    }
  }
  return views.slice(0, 200);
}

function normalizeSymbols(
  result: DocumentSymbol[] | SymbolInformation[] | null,
  root: string,
  path: string,
): LspSymbolView[] {
  if (!result) return [];
  const views: LspSymbolView[] = [];
  const visitDocumentSymbol = (symbol: DocumentSymbol, container?: string): void => {
    views.push({
      name: symbol.name,
      kind: symbolKindName(symbol.kind),
      path: relativePath(root, path),
      line: symbol.selectionRange.start.line + 1,
      character: symbol.selectionRange.start.character + 1,
      ...(container ? { container } : {}),
      ...(symbol.detail ? { detail: symbol.detail } : {}),
    });
    for (const child of symbol.children ?? []) visitDocumentSymbol(child, symbol.name);
  };
  for (const symbol of result) {
    if ("location" in symbol) {
      const info = symbol as SymbolInformation;
      views.push({
        name: info.name,
        kind: symbolKindName(info.kind),
        path: relativePath(root, uriToPath(info.location.uri) ?? path),
        line: info.location.range.start.line + 1,
        character: info.location.range.start.character + 1,
        ...(info.containerName ? { container: info.containerName } : {}),
      });
    } else {
      visitDocumentSymbol(symbol as DocumentSymbol);
    }
  }
  return views.slice(0, 400);
}

function toDiagnosticView(path: string, diagnostic: Diagnostic): LspDiagnosticView {
  const severityMap = {
    1: "error",
    2: "warning",
    3: "info",
    4: "hint",
  } as const;
  return {
    path,
    line: diagnostic.range.start.line + 1,
    character: diagnostic.range.start.character + 1,
    severity: severityMap[diagnostic.severity ?? 1],
    message: String(diagnostic.message ?? ""),
    ...(diagnostic.source ? { source: diagnostic.source } : {}),
    ...(diagnostic.code !== undefined ? { code: String(diagnostic.code) } : {}),
  };
}

function hoverToText(contents: unknown): string {
  if (!contents) return "";
  if (typeof contents === "string") return stripMarkdown(contents);
  if (Array.isArray(contents)) return contents.map((item) => hoverToText(item)).filter(Boolean).join("\n\n");
  if (typeof contents === "object") {
    const marked = contents as { value?: string; language?: string };
    if (typeof marked.value === "string") return stripMarkdown(marked.value);
    if (typeof marked.language === "string") return "";
  }
  return "";
}

function stripMarkdown(text: string): string {
  return text
    .replace(/```[\w-]*\n?/g, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*_#>]/g, "")
    .trim();
}

const SYMBOL_KINDS = [
  "File", "Module", "Namespace", "Package", "Class", "Method", "Property", "Field", "Constructor",
  "Enum", "Interface", "Function", "Variable", "Constant", "String", "Number", "Boolean", "Array",
  "Object", "Key", "Null", "EnumMember", "Struct", "Event", "Operator", "TypeParameter",
];

export function symbolKindName(kind: number): string {
  return SYMBOL_KINDS[kind - 1] ?? "Symbol";
}

export function uriToPath(uri: string): string | null {
  if (!uri.startsWith("file:")) return null;
  try {
    return fileURLToPath(uri);
  } catch {
    return null;
  }
}

export function relativePath(root: string, absPath: string): string {
  if (!absPath) return "";
  if (!root) return absPath;
  const normalizedRoot = root.replace(/\\/g, "/").replace(/\/$/, "");
  const normalized = absPath.replace(/\\/g, "/");
  if (normalized.toLowerCase().startsWith(normalizedRoot.toLowerCase() + "/")) {
    return normalized.slice(normalizedRoot.length + 1);
  }
  return absPath;
}
