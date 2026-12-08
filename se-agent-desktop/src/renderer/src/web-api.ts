import type {
  AgentStreamEvent,
  AppInfo,
  ConversationDetail,
  ConversationSummary,
  DesktopApi,
  PublicSettings,
  SaveSettingsInput,
  SaveSettingsResult,
  SendMessageInput,
  SendMessageResult,
  ConnectionTestResult,
  PluginRecord,
  PluginBridgeResponse,
  FileNode,
  LspDiagnostic,
  LspServerStatus,
  McpServerStatus,
  WorkspaceInfo,
} from "@shared/types";

/** Same-origin HTTP/SSE adapter used only by the browser preview. */
export function createWebApi(): DesktopApi {
  return {
    getSettings: () => request<PublicSettings>("/api/settings"),
    saveSettings: (input) =>
      request<SaveSettingsResult>("/api/settings", { method: "PUT", body: input }),
    testConnection: (input) =>
      request<ConnectionTestResult>("/api/settings/test", { method: "POST", body: input ?? {} }),
    listConversations: () => request<ConversationSummary[]>("/api/conversations"),
    getConversation: (id) =>
      request<ConversationDetail | null>(`/api/conversations/${encodeURIComponent(id)}`),
    createConversation: () => request<ConversationDetail>("/api/conversations", { method: "POST" }),
    deleteConversation: (id) =>
      request<void>(`/api/conversations/${encodeURIComponent(id)}`, { method: "DELETE" }),
    sendMessage: (input: SendMessageInput) =>
      request<SendMessageResult>("/api/agent/send", { method: "POST", body: input }),
    stopRun: (conversationId) =>
      request<void>("/api/agent/stop", {
        method: "POST",
        body: { conversationId },
      }),
    onAgentEvent: (listener) => {
      const source = new EventSource("/api/events");
      const onMessage = (message: MessageEvent<string>): void => {
        try {
          listener(JSON.parse(message.data) as AgentStreamEvent);
        } catch {
          // Ignore malformed keepalive frames from an older preview server.
        }
      };
      source.addEventListener("message", onMessage);
      return () => {
        source.removeEventListener("message", onMessage);
        source.close();
      };
    },
    getAppInfo: () => request<AppInfo>("/api/app-info"),
    listPlugins: () => request<PluginRecord[]>("/api/plugins"),
    installPlugin: (input) => request<PluginRecord>("/api/plugins/install", { method: "POST", body: input }),
    setPluginEnabled: (id, enabled) =>
      request<PluginRecord>("/api/plugins/set-enabled", { method: "POST", body: { id, enabled } }),
    uninstallPlugin: (id) =>
      request<void>(`/api/plugins/${encodeURIComponent(id)}`, { method: "DELETE" }),
    selectPluginSource: async () => null,
    pluginBridge: (bridgeRequest, viewId) =>
      request<PluginBridgeResponse>("/api/plugins/bridge", { method: "POST", body: { request: bridgeRequest, viewId } }),
    getPluginViewUrl: (viewId) => `/api/plugins/view/${encodeURIComponent(viewId)}`,
    getWorkspace: () => request<WorkspaceInfo | null>("/api/workspace"),
    setWorkspace: (path?: string) =>
      request<WorkspaceInfo | null>("/api/workspace", { method: "POST", body: { path } }),
    closeWorkspace: () => request<WorkspaceInfo | null>("/api/workspace/close", { method: "POST" }),
    listWorkspaceDir: (dir?: string) =>
      request<FileNode[]>(`/api/workspace/dir${dir ? `?dir=${encodeURIComponent(dir)}` : ""}`),
    restoreWorkspaceFile: (path: string, editId: string) =>
      request<{ ok: boolean; message: string }>("/api/workspace/restore", {
        method: "POST",
        body: { path, editId },
      }),
    respondApproval: (conversationId, callId, approved, feedback) =>
      request<void>("/api/approval", {
        method: "POST",
        body: { conversationId, callId, approved, feedback },
      }),
    listMcpServers: () => request<McpServerStatus[]>("/api/mcp/servers"),
    listLspServers: () => request<LspServerStatus[]>("/api/lsp/servers"),
    restartLspServer: (id: string) =>
      request<void>("/api/lsp/restart", { method: "POST", body: { id } }),
    getLspDiagnostics: (path?: string) =>
      request<LspDiagnostic[]>(`/api/lsp/diagnostics${path ? `?path=${encodeURIComponent(path)}` : ""}`),
    openDataDir: async () => {
      // The browser cannot open a host filesystem folder.
    },
    openExternal: async (url) => {
      const parsed = new URL(url);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        window.open(parsed.href, "_blank", "noopener,noreferrer");
      }
    },
    minimizeWindow: () => undefined,
    maximizeWindow: () => undefined,
    closeWindow: () => undefined,
  };
}

async function request<T>(
  path: string,
  options: { method?: string; body?: unknown } = {},
): Promise<T> {
  const response = await fetch(path, {
    method: options.method ?? "GET",
    ...(options.body !== undefined
      ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(options.body) }
      : {}),
  });
  if (!response.ok) {
    const payload = (await response.json().catch(() => null)) as { error?: string } | null;
    throw new Error(payload?.error ?? `请求失败（HTTP ${response.status}）`);
  }
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}
