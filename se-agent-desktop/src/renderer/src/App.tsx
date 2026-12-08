import { useCallback, useEffect, useRef, useState } from "react";
import { CircleAlert, X } from "lucide-react";
import type {
  AgentStreamEvent,
  AppInfo,
  ConversationDetail,
  ConversationSummary,
  McpServerStatus,
  LspDiagnostic,
  LspServerStatus,
  MessageView,
  PendingApproval,
  PublicSettings,
  ToolCallView,
  WorkspaceInfo,
} from "@shared/types";
import { TitleBar } from "./components/TitleBar";
import { Sidebar } from "./components/Sidebar";
import { EmptyState, ExampleSuggestions } from "./components/EmptyState";
import { MessageList, ensureSegments } from "./components/MessageList";
import { Composer } from "./components/Composer";
import { SettingsDialog } from "./components/SettingsDialog";
import { PluginsDialog } from "./components/PluginsDialog";
import { PluginView } from "./plugins/PluginView";
import { pluginViewRef, type PluginRecord } from "@shared/plugin-types";
import { api, isElectron } from "./api";

/**
 * 实时事件到达时在渲染端镜像主进程的过程时间线：叙述文本与工具组按
 * 事件序交错进 message.segments，结构与持久化数据一致，刷新/重开不失真。
 */
function liveMessage(base: MessageView): MessageView {
  return {
    ...base,
    tools: base.tools.map((tool) => ({ ...tool })),
    segments: ensureSegments(base).map((segment) =>
      segment.kind === "text"
        ? { ...segment }
        : { kind: "tools", items: segment.items.map((tool) => ({ ...tool })) },
    ),
  };
}

function appendTextDelta(message: MessageView, delta: string): void {
  message.content += delta;
  const segments = message.segments ?? (message.segments = []);
  const last = segments[segments.length - 1];
  if (last?.kind === "text") last.text += delta;
  else segments.push({ kind: "text", text: delta });
}

function upsertToolCall(message: MessageView, tool: ToolCallView): void {
  const existing = message.tools.find((item) => item.id === tool.id);
  if (existing) Object.assign(existing, tool);
  else message.tools.push({ ...tool });
  const segments = message.segments ?? (message.segments = []);
  for (const segment of segments) {
    if (segment.kind !== "tools") continue;
    const index = segment.items.findIndex((item) => item.id === tool.id);
    if (index >= 0) {
      segment.items[index] = { ...segment.items[index], ...tool };
      return;
    }
  }
  const last = segments[segments.length - 1];
  if (last?.kind === "tools") last.items.push({ ...tool });
  else segments.push({ kind: "tools", items: [{ ...tool }] });
}

function patchToolCall(message: MessageView, callId: string, patch: Partial<ToolCallView>): void {
  const tool = message.tools.find((item) => item.id === callId);
  if (tool) Object.assign(tool, patch);
  const segments = message.segments ?? (message.segments = []);
  for (const segment of segments) {
    if (segment.kind !== "tools") continue;
    const index = segment.items.findIndex((item) => item.id === callId);
    if (index >= 0) segment.items[index] = { ...segment.items[index], ...patch };
  }
}

export default function App() {
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [active, setActive] = useState<ConversationDetail | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [runningByConversation, setRunningByConversation] = useState<Record<string, boolean>>({});
  const [settings, setSettings] = useState<PublicSettings>();
  const [appInfo, setAppInfo] = useState<AppInfo>();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [pluginsOpen, setPluginsOpen] = useState(false);
  const [activePluginView, setActivePluginView] = useState<{ plugin: PluginRecord; viewId: string }>();
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [workspace, setWorkspace] = useState<WorkspaceInfo | null>(null);
  const [mcpServers, setMcpServers] = useState<McpServerStatus[]>([]);
  const [lspServers, setLspServers] = useState<LspServerStatus[]>([]);
  const [diagnostics, setDiagnostics] = useState<Record<string, LspDiagnostic[]>>({});
  const [pendingByConversation, setPendingByConversation] = useState<Record<string, PendingApproval[]>>({});
  const activeIdRef = useRef<string | undefined>(undefined);
  const pendingByConversationRef = useRef<Record<string, PendingApproval[]>>({});
  pendingByConversationRef.current = pendingByConversation;
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const activeId = active?.id;
  activeIdRef.current = activeId;
  const running = Boolean(activeId && runningByConversation[activeId]);
  const draftKey = activeId ?? "new";
  const draft = drafts[draftKey] ?? "";
  const pendingApprovals = activeId ? (pendingByConversation[activeId] ?? []) : [];

  const refreshConversations = useCallback(async () => {
    const items = await api.listConversations();
    setConversations(items);
    return items;
  }, []);

  const openConversation = useCallback(async (id: string) => {
    const detail = await api.getConversation(id);
    if (detail) setActive(detail);
    else setError("无法读取该任务，它可能已被删除。");
    requestAnimationFrame(() => inputRef.current?.focus());
  }, []);

  const newConversation = useCallback(() => {
    setActive(null);
    setError("");
    requestAnimationFrame(() => inputRef.current?.focus());
  }, []);

  const reloadActive = useCallback(async (id: string) => {
    const detail = await api.getConversation(id);
    if (detail && activeIdRef.current === id) setActive(detail);
    await refreshConversations();
  }, [refreshConversations]);

  useEffect(() => {
    void (async () => {
      try {
        const [items, publicSettings, info, currentWorkspace, servers, languageServers] = await Promise.all([
          api.listConversations(),
          api.getSettings(),
          api.getAppInfo(),
          api.getWorkspace(),
          api.listMcpServers(),
          api.listLspServers(),
        ]);
        setConversations(items);
        setSettings(publicSettings);
        setAppInfo(info);
        setWorkspace(currentWorkspace);
        setMcpServers(servers);
        setLspServers(languageServers);
        if (items[0]) await openConversation(items[0].id);
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : String(reason));
      } finally {
        setLoading(false);
      }
    })();
  }, [openConversation]);

  useEffect(() => {
    const unsubscribe = api.onAgentEvent((event: AgentStreamEvent) => {
      // LSP 状态/诊断是全局事件（无会话归属），单独处理后返回
      if (event.type === "lsp_status") {
        setLspServers((current) => {
          const exists = current.some((server) => server.id === event.id);
          const next = exists
            ? current.map((server) => (server.id === event.id ? { ...server, ...event } : server))
            : [...current, event];
          return next;
        });
        return;
      }
      if (event.type === "lsp_diagnostics") {
        setDiagnostics((current) => {
          const next = { ...current };
          for (const diagnostic of event.diagnostics) {
            const key = diagnostic.path;
            const list = next[key] ?? [];
            const without = list.filter(
              (item) => !(item.line === diagnostic.line && item.message === diagnostic.message && item.source === diagnostic.source),
            );
            next[key] = [...without, diagnostic];
          }
          return next;
        });
        return;
      }
      const id = event.conversationId;
      if (event.type === "run_started") {
        setRunningByConversation((current) => ({ ...current, [id]: true }));
        void reloadActive(id);
        return;
      }
      if (event.type === "run_completed" || event.type === "run_failed" || event.type === "run_cancelled") {
        setRunningByConversation((current) => ({ ...current, [id]: false }));
        void reloadActive(id);
        return;
      }
      // 审批与待办跨会话处理：即使用户切走了会话，也要记录待批操作
      if (event.type === "todos_updated") {
        if (activeIdRef.current === event.conversationId) {
          setActive((current) => (current && current.id === event.conversationId ? { ...current, todos: event.items } : current));
        }
        return;
      }
      if (event.type === "approval_required") {
        const approval: PendingApproval = {
          conversationId: event.conversationId,
          runId: event.runId,
          callId: event.callId,
          tool: event.tool,
          title: event.title,
          summary: event.summary,
          diffs: event.diffs,
          command: event.command,
        };
        setPendingByConversation((current) => ({
          ...current,
          [event.conversationId]: [...(current[event.conversationId] ?? []).filter((item) => item.callId !== event.callId), approval],
        }));
        return;
      }
      if (
        event.type === "tool_completed" &&
        (pendingByConversationRef.current[event.conversationId]?.length)
      ) {
        // 该调用已决策：清理遗留审批卡
        setPendingByConversation((current) => {
          const list = current[event.conversationId];
          if (!list?.length) return current;
          return { ...current, [event.conversationId]: list.filter((item) => item.callId !== event.callId) };
        });
      }
      // Deltas are persisted in the main process on a short debounce. Reloading
      // every token would cause IPC churn, so update the visible message locally.
      if (activeIdRef.current !== id) return;
      setActive((current) => {
        if (!current || current.id !== id) return current;
        const messages = [...current.messages];
        const index = messages.findLastIndex((message) => message.role === "assistant");
        if (index < 0) return current;
        const message = liveMessage(messages[index]);
        if (event.type === "text_delta") appendTextDelta(message, event.delta);
        if (event.type === "reasoning_delta") message.reasoning = (message.reasoning ?? "") + event.delta;
        if (event.type === "tool_started") {
          upsertToolCall(message, {
            id: event.callId,
            name: event.name,
            arguments: event.arguments,
            state: "running",
          });
        }
        if (event.type === "tool_completed") {
          const patch: Partial<ToolCallView> = { state: event.state, content: event.content };
          if (event.diffs) patch.diffs = event.diffs;
          if (event.editId) patch.editId = event.editId;
          if (event.command) patch.command = event.command;
          if (event.exitCode !== undefined) patch.exitCode = event.exitCode;
          patchToolCall(message, event.callId, patch);
        }
        if (event.type === "tool_output_delta") {
          // 命令输出等流式增量：本地累积到对应工具行（主进程会在完成时落库）
          const tool = message.tools.find((item) => item.id === event.callId);
          patchToolCall(message, event.callId, { content: (tool?.content ?? "") + event.delta });
        }
        if (event.type === "runtime_notice") {
          message.notices = [...(message.notices ?? []), event.message];
        }
        messages[index] = message;
        return { ...current, messages };
      });
    });
    return unsubscribe;
  }, [reloadActive]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "n") {
        event.preventDefault();
        newConversation();
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        document.querySelector<HTMLInputElement>(".search-field input")?.focus();
      }
      if ((event.ctrlKey || event.metaKey) && event.key === ",") {
        event.preventDefault();
        setSettingsOpen(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [newConversation]);

  const send = useCallback(async (preset?: string) => {
    const content = (preset ?? drafts[draftKey] ?? "").trim();
    if (!content || sending) return;
    setSending(true);
    setError("");
    try {
      const result = await api.sendMessage({
        ...(activeId ? { conversationId: activeId } : {}),
        content,
      });
      setActive(result.conversation);
      setDrafts((current) => ({ ...current, [draftKey]: "" }));
      setRunningByConversation((current) => ({ ...current, [result.conversation.id]: true }));
      await refreshConversations();
      requestAnimationFrame(() => inputRef.current?.focus());
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setSending(false);
    }
  }, [activeId, draftKey, drafts, refreshConversations, sending]);

  const stop = async (): Promise<void> => {
    if (!activeId) return;
    await api.stopRun(activeId);
  };

  /** 审批响应：转发给 runtime，并立即撤下对应卡片（运行态由事件驱动更新） */
  const respondApproval = useCallback(async (callId: string, approved: boolean, feedback?: string): Promise<void> => {
    const conversationId = activeIdRef.current;
    if (!conversationId) return;
    setPendingByConversation((current) => ({
      ...current,
      [conversationId]: (current[conversationId] ?? []).filter((item) => item.callId !== callId),
    }));
    try {
      await api.respondApproval(conversationId, callId, approved, feedback);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  }, []);

  /** 从文件树点击文件：把 @path 插入当前草稿并聚焦输入框 */
  const insertMention = useCallback((path: string): void => {
    setDrafts((current) => {
      const draft = current[draftKey] ?? "";
      const separator = draft && !draft.endsWith(" ") && !draft.endsWith("\n") ? " " : "";
      return { ...current, [draftKey]: `${draft}${separator}@${path} ` };
    });
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [draftKey]);

  const remove = async (conversation: ConversationSummary): Promise<void> => {
    const confirmed = window.confirm(`删除“${conversation.title}”？此操作会同时删除本机对话记录与 Agent 上下文，且无法恢复。`);
    if (!confirmed) return;
    try {
      await api.deleteConversation(conversation.id);
      if (activeIdRef.current === conversation.id) setActive(null);
      await refreshConversations();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  };

  return (
    <div className="app-shell">
      <TitleBar sidebarOpen={sidebarOpen} onToggleSidebar={() => setSidebarOpen((value) => !value)} />
      <div className="app-body">
        <Sidebar
          conversations={conversations}
          activeId={activeId}
          settings={settings}
          appInfo={appInfo}
          open={sidebarOpen}
          workspace={workspace}
          mcpServers={mcpServers}
          lspServers={lspServers}
          diagnostics={diagnostics}
          onMention={insertMention}
          onWorkspaceChange={setWorkspace}
          onNew={newConversation}
          onSelect={(id) => void openConversation(id)}
          onDelete={(conversation) => void remove(conversation)}
          onSettings={() => setSettingsOpen(true)}
          onPlugins={() => setPluginsOpen(true)}
          onOpenData={() => void api.openDataDir()}
        />
        <main className="workspace">
          {error ? (
            <div className="global-error">
              <CircleAlert size={16} />
              <span>{error}</span>
              <button onClick={() => setError("")} aria-label="关闭错误提示"><X size={14} /></button>
            </div>
          ) : null}
          {loading ? (
            <div className="loading-state"><span className="loading-dot" /> 正在恢复本地工作区…</div>
          ) : activePluginView ? (
            <PluginView
              plugin={activePluginView.plugin}
              viewId={activePluginView.viewId}
              onBack={() => setActivePluginView(undefined)}
              onOpenConversation={(id) => {
                setActivePluginView(undefined);
                void openConversation(id);
              }}
              onAgentSent={(id) => void openConversation(id)}
            />
          ) : (
            <>
              {active?.messages.length ? (
                <>
                  <div className="conversation-header">
                    <div>
                      <h1>{active.title}</h1>
                      <span>{running ? "Agent 正在执行" : "本地会话"}</span>
                    </div>
                    <span className="framework-badge">se-agent</span>
                  </div>
                  <MessageList
                    messages={active.messages}
                    running={running}
                    todos={active.todos}
                    pending={pendingApprovals}
                    onRespondApproval={respondApproval}
                  />
                  <Composer
                    value={draft}
                    onChange={(value) => setDrafts((current) => ({ ...current, [draftKey]: value }))}
                    onSend={() => void send()}
                    onStop={() => void stop()}
                    running={running}
                    disabled={sending}
                    settings={settings}
                    workspace={workspace}
                    inputRef={inputRef}
                  />
                </>
              ) : (
                <div className="welcome-layout">
                  <div className="welcome-primary">
                    <EmptyState />
                    <Composer
                      value={draft}
                      onChange={(value) => setDrafts((current) => ({ ...current, [draftKey]: value }))}
                      onSend={() => void send()}
                      onStop={() => void stop()}
                      running={running}
                      disabled={sending}
                      settings={settings}
                      workspace={workspace}
                      centered
                      inputRef={inputRef}
                    />
                  </div>
                  <ExampleSuggestions onPick={(prompt) => void send(prompt)} />
                </div>
              )}
            </>
          )}
        </main>
      </div>
      <PluginsDialog
        open={pluginsOpen}
        onClose={() => setPluginsOpen(false)}
        onOpenView={(plugin, viewId) => {
          setPluginsOpen(false);
          setActivePluginView({ plugin, viewId: pluginViewRef(plugin.manifest.id, viewId) });
        }}
      />
      <SettingsDialog
        open={settingsOpen}
        settings={settings}
        appInfo={appInfo}
        onClose={() => setSettingsOpen(false)}
        onSaved={(next) => {
          setSettings(next);
          setError("");
        }}
        onOpenData={() => void api.openDataDir()}
      />
    </div>
  );
}
