import { app, BrowserWindow, dialog, ipcMain, protocol, shell, safeStorage } from "electron";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { AgentRuntime } from "./agent-runtime.js";
import { ConversationStore } from "./conversation-store.js";
import { DemoModelServer } from "./demo-model.js";
import { SettingsStore } from "./settings.js";
import type { AgentStreamEvent, SaveSettingsInput } from "../shared/types.js";
import { PluginManager } from "./plugins/plugin-manager.js";
import { PluginBridge } from "./plugins/plugin-bridge.js";

let mainWindow: BrowserWindow | null = null;
let runtime: AgentRuntime | null = null;
let demo: DemoModelServer | null = null;
let plugins: PluginManager | null = null;
let pluginBridge: PluginBridge | null = null;

// Plugin views are served from a separate, privileged origin. They still run
// in a sandboxed iframe without allow-same-origin, so this origin cannot read
// the renderer's storage or Electron APIs.
protocol.registerSchemesAsPrivileged([
  {
    scheme: "se-plugin",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: false,
      corsEnabled: false,
    },
  },
]);

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.setName("SE Agent");
  app.setAppUserModelId("io.github.seagent.desktop");

  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  void app.whenReady().then(async () => {
    const dataDir = process.env.SE_DESKTOP_DATA_DIR || app.getPath("userData");
    if (process.env.SE_DESKTOP_DATA_DIR) app.setPath("userData", dataDir);
    const settings = new SettingsStore(dataDir, safeStorage);
    const conversations = new ConversationStore(dataDir);
    await conversations.init();
    demo = new DemoModelServer();
    settings.setDemoBaseURL(await demo.start());

    plugins = new PluginManager(dataDir);
    await plugins.init();
    runtime = new AgentRuntime(dataDir, settings, conversations, broadcastAgentEvent, demo, plugins);
    pluginBridge = new PluginBridge(plugins, conversations, runtime);
    registerPluginProtocol();
    registerIpc(settings, conversations);

    // UI 冒烟：创建窗口前打开工作区，让 UI 初始化时直接载入文件树
    if (process.env.SE_SMOKE_PROJECT) {
      try {
        runtime!.openWorkspace(process.env.SE_SMOKE_PROJECT);
      } catch (error) {
        console.error("SMOKE openWorkspace failed:", error);
      }
    }

    createWindow();

    // UI 冒烟驱动（仅显式设置 SE_SMOKE=1 时启用，正常打包/运行不加载）
    if (process.env.SE_SMOKE) {
      void import("./smoke.js").then(({ runSmoke }) => runSmoke(runtime!));
    }

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1380,
    height: 900,
    minWidth: 960,
    minHeight: 640,
    show: false,
    frame: false,
    backgroundColor: "#f6f6f3",
    title: "SE Agent",
    webPreferences: {
      preload: join(__dirname, "../preload/index.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.once("ready-to-show", () => mainWindow?.show());
  mainWindow.on("closed", () => {
    mainWindow = null;
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void openExternal(url);
    return { action: "deny" };
  });
  mainWindow.webContents.on("will-navigate", (event, url) => {
    const current = mainWindow?.webContents.getURL();
    if (url !== current) {
      event.preventDefault();
      void openExternal(url);
    }
  });

  if (process.env.ELECTRON_RENDERER_URL) {
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void mainWindow.loadFile(join(__dirname, "../renderer/index.html"));
  }
}

function broadcastAgentEvent(event: AgentStreamEvent): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send("agent:event", event);
  }
}

function registerIpc(settings: SettingsStore, conversations: ConversationStore): void {
  ipcMain.handle("settings:get", () => settings.publicSettings());
  ipcMain.handle("settings:save", (_event, input: SaveSettingsInput) => settings.save(input));
  ipcMain.handle("settings:test", async (_event, input?: SaveSettingsInput) => {
    if ((input?.mode ?? (await settings.resolve()).mode) === "demo") await demo!.start();
    return settings.testConnection(input);
  });

  ipcMain.handle("conversations:list", () => conversations.list());
  ipcMain.handle("conversations:get", (_event, id: string) => {
    assertId(id);
    return runtime!.conversationDetail(id);
  });
  ipcMain.handle("conversations:create", () => conversations.create());
  ipcMain.handle("conversations:delete", async (_event, id: string) => {
    assertId(id);
    await runtime!.deleteConversation(id);
  });

  ipcMain.handle("agent:send", async (_event, input: { conversationId?: string; content: string }) => {
    if (input.conversationId) assertId(input.conversationId);
    if (typeof input.content !== "string") throw new Error("消息格式无效");
    if ((await settings.resolve()).mode === "demo") await demo!.start();
    return runtime!.send(input.conversationId, input.content);
  });
  ipcMain.handle("agent:stop", (_event, conversationId: string) => {
    assertId(conversationId);
    return runtime!.stop(conversationId);
  });

  ipcMain.handle("app:info", async () => {
    let seAgentVersion = "0.1.0";
    try {
      const packageFile = join(app.getAppPath(), "node_modules/se-agent/package.json");
      const pkg = JSON.parse(await readFile(packageFile, "utf8")) as { version?: string };
      if (pkg.version) seAgentVersion = pkg.version;
    } catch {
      // Version display is non-critical; keep the fallback.
    }
    return {
      version: app.getVersion(),
      platform: process.platform,
      dataDir: app.getPath("userData"),
      seAgentVersion,
    };
  });
  ipcMain.handle("plugins:list", () => plugins!.list());
  ipcMain.handle("plugins:install", (_event, input) => plugins!.install(input));
  ipcMain.handle("plugins:set-enabled", (_event, input: { id: string; enabled: boolean }) =>
    plugins!.setEnabled(input.id, input.enabled));
  ipcMain.handle("plugins:uninstall", (_event, id: string) => plugins!.uninstall(id));
  ipcMain.handle("plugins:select-source", async (_event, kind: "zip" | "directory") => {
    if (!mainWindow) return null;
    const result = await dialog.showOpenDialog(mainWindow, {
      title: kind === "directory" ? "选择插件目录" : "选择插件 ZIP 包",
      properties: [kind === "directory" ? "openDirectory" : "openFile"],
      ...(kind === "zip" ? { filters: [{ name: "插件包", extensions: ["zip"] }] } : {}),
    });
    if (result.canceled || !result.filePaths[0]) return null;
    return { sourcePath: result.filePaths[0], enable: false };
  });
  ipcMain.handle("plugins:bridge", (_event, input: { request: import("../shared/plugin-types.js").PluginBridgeRequest; viewId: string }) =>
    pluginBridge!.handle(input.viewId, input.request));

  ipcMain.handle("app:open-data", () => shell.openPath(app.getPath("userData")));
  ipcMain.handle("app:open-external", (_event, url: string) => openExternal(url));

  // ---------- 编码工作区 / 审批 / MCP ----------
  ipcMain.handle("workspace:get", () => runtime!.getWorkspace());
  ipcMain.handle("workspace:set", (_event, path?: string) => {
    if (typeof path === "string" && path.trim()) return runtime!.openWorkspace(path.trim());
    // 无参调用：弹出系统目录选择框（取消则保持现状）
    return pickWorkspaceDirectory();
  });
  ipcMain.handle("workspace:close", () => runtime!.closeWorkspace());
  ipcMain.handle("workspace:list-dir", (_event, dir?: string) => runtime!.listWorkspaceDir(dir));
  ipcMain.handle("workspace:restore-file", (_event, input: { path: string; editId: string }) => {
    if (typeof input?.path !== "string" || typeof input?.editId !== "string") {
      throw new Error("参数无效");
    }
    return runtime!.restoreWorkspaceFile(input.path, input.editId);
  });
  ipcMain.handle("approval:respond", (_event, input: { conversationId: string; callId: string; approved: boolean; feedback?: string }) => {
    assertId(input?.conversationId);
    if (typeof input?.callId !== "string" || typeof input?.approved !== "boolean") {
      throw new Error("参数无效");
    }
    return runtime!.respondApproval(input.conversationId, input.callId, input.approved, input.feedback);
  });
  ipcMain.handle("mcp:list", () => runtime!.mcp.list());
  ipcMain.handle("lsp:list", () => runtime!.lsp.statuses());
  ipcMain.handle("lsp:restart", (_event, id: string) => {
    if (typeof id !== "string" || id.length > 64) throw new Error("参数无效");
    return runtime!.lsp.restart(id);
  });
  ipcMain.handle("lsp:diagnostics", (_event, path?: string) => runtime!.lsp.diagnostics(path));

  ipcMain.on("window:minimize", (event) => BrowserWindow.fromWebContents(event.sender)?.minimize());
  ipcMain.on("window:maximize", (event) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window) return;
    if (window.isMaximized()) window.unmaximize();
    else window.maximize();
  });
  ipcMain.on("window:close", (event) => BrowserWindow.fromWebContents(event.sender)?.close());
}

function registerPluginProtocol(): void {
  protocol.handle("se-plugin", async (request) => {
    try {
      const url = new URL(request.url);
      if (url.hostname !== "view") return new Response("Not found", { status: 404 });
      const viewId = decodeURIComponent(url.pathname.slice(1));
      const view = await plugins!.resolveView(viewId);
      const html = await plugins!.getViewHtml(viewId);
      return new Response(html, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": view.csp,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        },
      });
    } catch (error) {
      return new Response(error instanceof Error ? error.message : String(error), {
        status: 404,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    }
  });
}

function assertId(id: unknown): asserts id is string {
  if (typeof id !== "string" || id.length > 128) throw new Error("无效的会话 ID");
}

/** 弹出系统目录选择框选择工作区；取消时返回当前工作区（不变） */
async function pickWorkspaceDirectory(): Promise<unknown> {
  if (!mainWindow) return runtime!.getWorkspace();
  const result = await dialog.showOpenDialog(mainWindow, {
    title: "选择工作区文件夹",
    properties: ["openDirectory"],
  });
  if (result.canceled || !result.filePaths[0]) return runtime!.getWorkspace();
  return runtime!.openWorkspace(result.filePaths[0]);
}

async function openExternal(url: string): Promise<void> {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") await shell.openExternal(url);
  } catch {
    // Ignore invalid URLs from renderer navigation attempts.
  }
}

let shuttingDown = false;
app.on("before-quit", (event) => {
  if (shuttingDown) return;
  shuttingDown = true;
  event.preventDefault();
  void (async () => {
    await runtime?.dispose();
    await plugins?.dispose();
    await demo?.stop();
    app.exit(0);
  })();
});

process.on("unhandledRejection", (reason) => {
  console.error("Unhandled main-process rejection:", reason);
  if (mainWindow && !mainWindow.isDestroyed()) {
    void dialog.showErrorBox("SE Agent", reason instanceof Error ? reason.message : String(reason));
  }
});
