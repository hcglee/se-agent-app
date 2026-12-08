import { readFileSync } from "node:fs";
import { join } from "node:path";
import { discoverServers, type CustomServerConfig, type ServerDefinition } from "./lsp-servers.js";
import { LspSession, relativePath } from "./lsp-client.js";
import type {
  LspDiagnosticView,
  LspHoverView,
  LspLocationView,
  LspServerStatus,
  LspSymbolView,
} from "./lsp-types.js";
import type { WorkspaceService } from "./fs-service.js";

/**
 * LSP 管理器：
 * - 工作区打开时按配置发现服务器；首次访问某语言时懒启动（避免一次性拉起所有进程）
 * - Agent 读/写文件后同步 didOpen/didChange/didSave，服务器诊断实时推送
 * - 工作区关闭/应用退出时统一 shutdown
 */

interface LspManagerEvents {
  onStatus?: (status: LspServerStatus) => void;
  onDiagnostics?: (event: { serverId: string; diagnostics: LspDiagnosticView[] }) => void;
}

export class LspManager {
  private sessions = new Map<string, LspSession>();
  private definitions: ServerDefinition[] = [];
  private root: string | null = null;
  private readonly customConfigPath: string;
  private readonly events: LspManagerEvents;
  private readonly workspace: WorkspaceService;
  /** key: serverId + 规范化相对路径；空诊断也保留空数组（表示该文件无问题） */
  private lastDiagnostics = new Map<string, LspDiagnosticView[]>();

  constructor(dataDir: string, workspace: WorkspaceService, events: LspManagerEvents = {}) {
    this.customConfigPath = join(dataDir, "lsp-servers.json");
    this.workspace = workspace;
    this.events = events;
    this.reloadDefinitions();
  }

  private reloadDefinitions(): void {
    this.definitions = discoverServers(this.readCustomConfig());
  }

  private readCustomConfig(): CustomServerConfig[] {
    try {
      const parsed = JSON.parse(readFileSync(this.customConfigPath, "utf8")) as
        | { servers?: CustomServerConfig[] }
        | CustomServerConfig[];
      const list = Array.isArray(parsed) ? parsed : parsed.servers;
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  /** 工作区切换：停掉旧服务器，按新 root 懒启动 */
  async setRoot(root: string | null): Promise<void> {
    if (root === this.root) return;
    await this.shutdownAll();
    this.root = root;
    this.lastDiagnostics.clear();
    this.reloadDefinitions();
  }

  private ensureRoot(): string {
    if (!this.root) throw new Error("尚未打开工作区；LSP 需要工作区根目录。");
    return this.root;
  }

  private sessionForPath(path: string): LspSession {
    const definition = this.definitions.find((server) => server.extensions.some((ext) => path.toLowerCase().endsWith(ext)));
    if (!definition) {
      throw new Error(`没有能处理 ${path} 的语言服务器（可在 lsp-servers.json 中配置）。`);
    }
    let session = this.sessions.get(definition.id);
    if (!session) {
      session = new LspSession(definition, {
        status: (status) => this.events.onStatus?.(status),
        diagnostics: (serverId, path, diagnostics) => {
          const relative = this.root ? relativePath(this.root, path) : path;
          this.lastDiagnostics.set(`${serverId}:${relative}`, diagnostics);
          this.events.onDiagnostics?.({ serverId, diagnostics });
        },
      });
      this.sessions.set(definition.id, session);
    }
    return session;
  }

  /** 懒启动并返回会话 */
  private async readySession(path: string): Promise<LspSession> {
    const root = this.ensureRoot();
    const session = this.sessionForPath(path);
    await session.start(root);
    if (session.status().state !== "ready") {
      throw new Error(`语言服务器 ${session.serverDef.label} 未就绪：${session.status().error ?? "启动失败"}`);
    }
    return session;
  }

  /** 读取文件后调用：打开/同步文档（失败不阻断 Agent 主流程） */
  async touchDocument(absPath: string, content: string): Promise<void> {
    if (!this.root) return;
    try {
      const session = this.sessionForPath(absPath);
      await session.start(this.root);
      if (session.status().state === "ready") await session.syncDocument(absPath, content);
    } catch {
      // 服务器不可用时保持 LSP-lite/文本工具可用
    }
  }

  /** 写入/编辑后调用：同步内容并通知保存，触发诊断重算 */
  async didChangeFile(absPath: string, content: string): Promise<void> {
    if (!this.root) return;
    try {
      const session = await this.readySession(absPath);
      await session.syncDocument(absPath, content);
      await session.didSave(absPath, content);
    } catch {
      // 诊断是增强能力，不阻断写入
    }
  }

  private abs(path: string): string {
    const root = this.ensureRoot();
    // 工具层传入相对路径；用 workspace 的监禁解析保证不越界
    return requireAbsolute(root, path);
  }

  async definition(path: string, line: number, character: number): Promise<LspLocationView[]> {
    const abs = this.abs(path);
    const session = await this.readySession(abs);
    const content = await this.workspace.readRaw(path).catch(() => null);
    if (content !== null) await session.syncDocument(abs, content);
    return session.gotoDefinition(abs, line, character);
  }

  async references(path: string, line: number, character: number, includeDeclaration = true): Promise<LspLocationView[]> {
    const abs = this.abs(path);
    const session = await this.readySession(abs);
    const content = await this.workspace.readRaw(path).catch(() => null);
    if (content !== null) await session.syncDocument(abs, content);
    return session.findReferences(abs, line, character, includeDeclaration);
  }

  async hover(path: string, line: number, character: number): Promise<LspHoverView | null> {
    const abs = this.abs(path);
    const session = await this.readySession(abs);
    const content = await this.workspace.readRaw(path).catch(() => null);
    if (content !== null) await session.syncDocument(abs, content);
    return session.hover(abs, line, character);
  }

  async documentSymbols(path: string): Promise<LspSymbolView[]> {
    const abs = this.abs(path);
    const session = await this.readySession(abs);
    const content = await this.workspace.readRaw(path).catch(() => null);
    if (content !== null) await session.syncDocument(abs, content);
    return session.documentSymbols(abs);
  }

  async workspaceSymbols(query: string, languageHint?: string): Promise<LspSymbolView[]> {
    this.ensureRoot();
    const candidates = [...this.sessions.values()].filter(
      (session) => !languageHint || session.handlesPath(`x.${languageHint.replace(/^\./, "")}`),
    );
    // 未启动过的语言：按扩展名选一个服务器启动
    if (!candidates.length && languageHint) {
      const fakePath = `query.${languageHint.replace(/^\./, "")}`;
      const definition = this.definitions.find((server) => server.extensions.some((ext) => fakePath.endsWith(ext)));
      if (definition) {
        const session = await this.readySession(fakePath);
        candidates.push(session);
      }
    }
    const results = await Promise.allSettled(candidates.map((session) => session.workspaceSymbols(query)));
    return results.flatMap((result) => (result.status === "fulfilled" ? result.value : [])).slice(0, 200);
  }

  statuses(): LspServerStatus[] {
    const known = this.definitions.map((definition) => {
      const existing = this.sessions.get(definition.id);
      if (existing) return existing.status();
      return {
        id: definition.id,
        label: definition.label,
        state: definition.bundled ? ("stopped" as const) : ("stopped" as const),
        languages: definition.languages,
        command: `${definition.command} ${definition.args.join(" ")}`.trim(),
        openDocuments: 0,
        diagnosticFiles: 0,
      };
    });
    // 自定义/已退出会话不重复
    for (const session of this.sessions.values()) {
      if (!known.some((status) => status.id === session.id)) known.push(session.status());
    }
    return known;
  }

  /** 仅返回当前可用（已探测到/内置）的服务器，供 UI 展示 */
  availableStatuses(): LspServerStatus[] {
    return this.statuses();
  }

  diagnostics(path?: string): LspDiagnosticView[] {
    if (path) {
      const normalized = path.replace(/\\/g, "/");
      const relative = this.root ? relativePath(this.root, this.absOrRaw(path)).replace(/^\.\//, "") : normalized;
      return [...this.lastDiagnostics.entries()]
        .filter(([key]) => key.endsWith(`:${relative}`) || key.endsWith(`:${normalized}`))
        .flatMap(([, items]) => items);
    }
    return [...this.lastDiagnostics.values()].flat().slice(0, 500);
  }

  private absOrRaw(path: string): string {
    if (this.root && (path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path))) return path;
    return join(this.root ?? "", path);
  }

  async restart(serverId: string): Promise<void> {
    const session = this.sessions.get(serverId);
    if (session) await session.shutdown();
    this.sessions.delete(serverId);
    this.reloadDefinitions();
  }

  async shutdownAll(): Promise<void> {
    await Promise.all([...this.sessions.values()].map((session) => session.shutdown().catch(() => undefined)));
    this.sessions.clear();
  }
}

function requireAbsolute(root: string, path: string): string {
  if (path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path)) return path;
  return join(root, path);
}
