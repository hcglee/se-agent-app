import { useMemo, useState } from "react";
import {
  Clock3,
  FolderOpen,
  MessageSquarePlus,
  Puzzle,
  Search,
  Settings,
  Trash2,
  X,
} from "lucide-react";
import type { AppInfo, ConversationSummary, LspDiagnostic, LspServerStatus, McpServerStatus, PublicSettings, WorkspaceInfo } from "@shared/types";
import { BrandMark } from "./BrandMark";
import { WorkspacePanel } from "./WorkspacePanel";
import { isElectron } from "../api";

interface SidebarProps {
  conversations: ConversationSummary[];
  activeId?: string;
  settings?: PublicSettings;
  appInfo?: AppInfo;
  open: boolean;
  workspace: WorkspaceInfo | null;
  mcpServers: McpServerStatus[];
  lspServers: LspServerStatus[];
  diagnostics: Record<string, LspDiagnostic[]>;
  onMention: (path: string) => void;
  onWorkspaceChange: (workspace: WorkspaceInfo | null) => void;
  onNew: () => void;
  onSelect: (id: string) => void;
  onDelete: (conversation: ConversationSummary) => void;
  onSettings: () => void;
  onPlugins: () => void;
  onOpenData: () => void;
}

export function Sidebar({
  conversations,
  activeId,
  settings,
  appInfo,
  open,
  workspace,
  mcpServers,
  lspServers,
  diagnostics,
  onMention,
  onWorkspaceChange,
  onNew,
  onSelect,
  onDelete,
  onSettings,
  onPlugins,
  onOpenData,
}: SidebarProps) {
  const [query, setQuery] = useState("");
  const filtered = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    if (!normalized) return conversations;
    return conversations.filter((conversation) =>
      conversation.title.toLowerCase().includes(normalized),
    );
  }, [conversations, query]);

  const groups = useMemo(() => groupByDate(filtered), [filtered]);

  return (
    <aside className={`sidebar ${open ? "is-open" : "is-closed"}`}>
      <div className="sidebar-brand">
        <BrandMark size={27} />
        <div className="brand-copy">
          <strong>SE Agent</strong>
          <span>桌面工作台</span>
        </div>
        <span className="version-tag">v{appInfo?.version ?? "0.1"}</span>
      </div>

      <button className="new-task-button" onClick={onNew} title="新建任务 (Ctrl+N)">
        <MessageSquarePlus size={17} />
        <span>新建任务</span>
        <kbd>Ctrl N</kbd>
      </button>

      <div className="search-field">
        <Search size={15} />
        <input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="搜索任务"
          aria-label="搜索任务"
        />
        {query ? (
          <button className="icon-button tiny" onClick={() => setQuery("")} aria-label="清空搜索">
            <X size={13} />
          </button>
        ) : (
          <kbd>Ctrl K</kbd>
        )}
      </div>

      <div className="conversation-scroll">
        {filtered.length === 0 ? (
          <div className="sidebar-empty">
            {query ? "没有匹配的任务" : "还没有任务，从右侧开始吧。"}
          </div>
        ) : (
          groups.map(([label, items]) => (
            <section className="conversation-group" key={label}>
              <div className="group-label">{label}</div>
              {items.map((conversation) => (
                <div
                  className={`conversation-item ${conversation.id === activeId ? "active" : ""}`}
                  key={conversation.id}
                >
                  <button
                    className="conversation-select"
                    onClick={() => onSelect(conversation.id)}
                    title={conversation.title}
                  >
                    <span className="conversation-title">{conversation.title}</span>
                  </button>
                  <button
                    className="conversation-delete"
                    onClick={() => onDelete(conversation)}
                    aria-label={`删除 ${conversation.title}`}
                    title="删除任务"
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              ))}
            </section>
          ))
        )}
      </div>

      <div className="sidebar-footer">
        <WorkspacePanel
          workspace={workspace}
          mcpServers={mcpServers}
          lspServers={lspServers}
          diagnostics={diagnostics}
          onMention={onMention}
          onWorkspaceChange={onWorkspaceChange}
        />
        {isElectron ? (
          <button className="data-folder-button" onClick={onOpenData} title="打开本地数据目录">
            <FolderOpen size={15} />
            <span>本地数据</span>
          </button>
        ) : null}
        <button className="data-folder-button" onClick={onPlugins}>
          <Puzzle size={15} />
          <span>插件</span>
        </button>
        <button className="settings-button" onClick={onSettings}>
          <span className="settings-avatar">
            <Settings size={16} />
          </span>
          <span className="settings-copy">
            <strong>模型与连接</strong>
            <small>{settings?.mode === "demo" ? "本地演示模型" : settings?.model ?? "尚未配置"}</small>
          </span>
          <span className={`connection-dot ${settings ? "ready" : ""}`} />
        </button>
        <div className="runtime-note">
          <Clock3 size={12} />
          <span>历史仅保存在这台设备</span>
        </div>
      </div>
    </aside>
  );
}

function groupByDate(items: ConversationSummary[]): ReadonlyArray<readonly [string, ConversationSummary[]]> {
  const today: ConversationSummary[] = [];
  const earlier: ConversationSummary[] = [];
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  for (const item of items) {
    if (new Date(item.updatedAt).getTime() >= todayStart.getTime()) today.push(item);
    else earlier.push(item);
  }
  return [
    ...(today.length ? ([["今天", today]] as const) : []),
    ...(earlier.length ? ([["更早", earlier]] as const) : []),
  ];
}
