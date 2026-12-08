import { contextBridge, ipcRenderer } from "electron";
import type {
  AgentStreamEvent,
  AppInfo,
  ConnectionTestResult,
  ConversationDetail,
  ConversationSummary,
  DesktopApi,
  PublicSettings,
  SaveSettingsInput,
  SaveSettingsResult,
  SendMessageInput,
  SendMessageResult,
} from "../shared/types.js";

const api: DesktopApi = {
  getSettings: () => ipcRenderer.invoke("settings:get"),
  saveSettings: (input: SaveSettingsInput): Promise<SaveSettingsResult> =>
    ipcRenderer.invoke("settings:save", input),
  testConnection: (input?: SaveSettingsInput): Promise<ConnectionTestResult> =>
    ipcRenderer.invoke("settings:test", input),
  listConversations: (): Promise<ConversationSummary[]> => ipcRenderer.invoke("conversations:list"),
  getConversation: (id: string): Promise<ConversationDetail | null> =>
    ipcRenderer.invoke("conversations:get", id),
  createConversation: (): Promise<ConversationDetail> =>
    ipcRenderer.invoke("conversations:create"),
  deleteConversation: (id: string): Promise<void> =>
    ipcRenderer.invoke("conversations:delete", id),
  sendMessage: (input: SendMessageInput): Promise<SendMessageResult> =>
    ipcRenderer.invoke("agent:send", input),
  stopRun: (conversationId: string): Promise<void> =>
    ipcRenderer.invoke("agent:stop", conversationId),
  onAgentEvent: (listener: (event: AgentStreamEvent) => void): (() => void) => {
    const channel = (_event: Electron.IpcRendererEvent, payload: AgentStreamEvent): void =>
      listener(payload);
    ipcRenderer.on("agent:event", channel);
    return () => ipcRenderer.removeListener("agent:event", channel);
  },
  getAppInfo: (): Promise<AppInfo> => ipcRenderer.invoke("app:info"),
  listPlugins: () => ipcRenderer.invoke("plugins:list"),
  installPlugin: (input) => ipcRenderer.invoke("plugins:install", input),
  setPluginEnabled: (id, enabled) => ipcRenderer.invoke("plugins:set-enabled", { id, enabled }),
  uninstallPlugin: (id) => ipcRenderer.invoke("plugins:uninstall", id),
  selectPluginSource: (kind = "zip") => ipcRenderer.invoke("plugins:select-source", kind),
  pluginBridge: (request, viewId) => ipcRenderer.invoke("plugins:bridge", { request, viewId }),
  getPluginViewUrl: (viewId) => `se-plugin://view/${encodeURIComponent(viewId)}`,
  getWorkspace: () => ipcRenderer.invoke("workspace:get"),
  setWorkspace: (path?: string) => ipcRenderer.invoke("workspace:set", path),
  closeWorkspace: () => ipcRenderer.invoke("workspace:close"),
  listWorkspaceDir: (dir?: string) => ipcRenderer.invoke("workspace:list-dir", dir),
  restoreWorkspaceFile: (path: string, editId: string) =>
    ipcRenderer.invoke("workspace:restore-file", { path, editId }),
  respondApproval: (conversationId: string, callId: string, approved: boolean, feedback?: string) =>
    ipcRenderer.invoke("approval:respond", { conversationId, callId, approved, feedback }),
  listMcpServers: () => ipcRenderer.invoke("mcp:list"),
  listLspServers: () => ipcRenderer.invoke("lsp:list"),
  restartLspServer: (id: string) => ipcRenderer.invoke("lsp:restart", id),
  getLspDiagnostics: (path?: string) => ipcRenderer.invoke("lsp:diagnostics", path),
  openDataDir: (): Promise<void> => ipcRenderer.invoke("app:open-data"),
  openExternal: (url: string): Promise<void> => ipcRenderer.invoke("app:open-external", url),
  minimizeWindow: () => ipcRenderer.send("window:minimize"),
  maximizeWindow: () => ipcRenderer.send("window:maximize"),
  closeWindow: () => ipcRenderer.send("window:close"),
};

contextBridge.exposeInMainWorld("desktop", api);

export type { PublicSettings, AppInfo, ConversationSummary };
