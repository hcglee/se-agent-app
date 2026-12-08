import { useCallback, useEffect, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  FileCode,
  FileText,
  Plug,
  X,
} from "lucide-react";
import type { FileNode, LspDiagnostic, LspServerStatus, McpServerStatus, WorkspaceInfo } from "@shared/types";
import { api, isElectron } from "../api";

interface WorkspacePanelProps {
  workspace: WorkspaceInfo | null;
  mcpServers: McpServerStatus[];
  lspServers: LspServerStatus[];
  diagnostics: Record<string, LspDiagnostic[]>;
  /** 点击文件后把 @path 插入输入框 */
  onMention: (path: string) => void;
  onWorkspaceChange: (workspace: WorkspaceInfo | null) => void;
}

/**
 * 侧栏工作区面板：打开/关闭文件夹、懒加载文件树、LSP 语言服务器与诊断、MCP 状态。
 * 文件树仅按需展开目录（listWorkspaceDir），点击文件插入 @引用。
 */
export function WorkspacePanel({ workspace, mcpServers, lspServers, diagnostics, onMention, onWorkspaceChange }: WorkspacePanelProps) {
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [children, setChildren] = useState<Record<string, FileNode[]>>({});
  const [loadingDir, setLoadingDir] = useState<string | null>(null);
  const [treeError, setTreeError] = useState("");

  const loadDir = useCallback(async (dir: string): Promise<FileNode[]> => {
    setLoadingDir(dir);
    try {
      const nodes = await api.listWorkspaceDir(dir);
      setChildren((current) => ({ ...current, [dir]: nodes }));
      return nodes;
    } catch (reason) {
      setTreeError(reason instanceof Error ? reason.message : String(reason));
      return [];
    } finally {
      setLoadingDir(null);
    }
  }, []);

  useEffect(() => {
    setExpanded(new Set());
    setChildren({});
    setTreeError("");
  }, [workspace?.path]);

  // 打开工作区后自动加载根目录
  useEffect(() => {
    if (workspace) void loadDir(".");
  }, [workspace, loadDir]);

  const toggleDir = async (node: FileNode): Promise<void> => {
    const next = new Set(expanded);
    if (next.has(node.path)) next.delete(node.path);
    else {
      next.add(node.path);
      if (!children[node.path]) await loadDir(node.path);
    }
    setExpanded(next);
  };

  const openFolder = async (): Promise<void> => {
    setTreeError("");
    try {
      let path: string | undefined;
      if (isElectron) {
        path = undefined; // 主进程弹系统目录选择框
      } else {
        const input = window.prompt("输入工作区文件夹的绝对路径：");
        if (input === null) return;
        path = input.trim() || undefined;
      }
      const next = await api.setWorkspace(path);
      onWorkspaceChange(next);
    } catch (reason) {
      setTreeError(reason instanceof Error ? reason.message : String(reason));
    }
  };

  const closeFolder = async (): Promise<void> => {
    try {
      const previous = await api.closeWorkspace();
      onWorkspaceChange(previous);
    } catch (reason) {
      setTreeError(reason instanceof Error ? reason.message : String(reason));
    }
  };

  const allDiagnostics = Object.values(diagnostics).flat();
  const errorDiagnostics = allDiagnostics.filter((item) => item.severity === "error");

  return (
    <div className="workspace-panel">
      <div className="workspace-panel-head">
        <FolderOpen size={14} />
        <span>工作区</span>
        {workspace ? (
          <button
            className="icon-button tiny"
            onClick={() => void closeFolder()}
            title="关闭工作区"
            aria-label="关闭工作区"
          >
            <X size={13} />
          </button>
        ) : null}
      </div>

      {!workspace ? (
        <button className="workspace-open-button" onClick={() => void openFolder()}>
          <Folder size={15} />
          <span>打开文件夹</span>
        </button>
      ) : (
        <>
          <div className="workspace-current" title={workspace.path}>
            <span className="workspace-name-label">{workspace.name}</span>
            <span className="workspace-meta">
              {workspace.git ? "git · " : ""}
              {workspace.stack.length ? workspace.stack.join(" / ") : "文件夹"}
            </span>
          </div>
          <div className="workspace-tree">
            <TreeLevel
              dirKey="."
              nodes={children["."]}
              depth={0}
              expanded={expanded}
              childrenMap={children}
              loadingDir={loadingDir}
              onToggleDir={(node) => void toggleDir(node)}
              onFile={onMention}
              onLoadDir={(dir) => void loadDir(dir)}
            />
            {loadingDir === "." && !children["."] ? <div className="tree-note">读取中…</div> : null}
            {treeError ? <div className="tree-note error">{treeError}</div> : null}
            {children["."]?.length === 0 ? <div className="tree-note">空文件夹</div> : null}
          </div>
        </>
      )}

      <div className="lsp-section">
        <div className="workspace-panel-head">
          <FileCode size={14} />
          <span>语言服务 (LSP)</span>
          <span className="lsp-summary">
            {lspServers.filter((server) => server.state === "ready").length}/{lspServers.length}
          </span>
        </div>
        {lspServers.length === 0 ? (
          <div className="tree-note">未发现可用语言服务器</div>
        ) : (
          lspServers.slice(0, 6).map((server) => (
            <div className="mcp-server" key={server.id} title={server.error ?? server.command}>
              <span className={`mcp-dot ${server.state === "ready" ? "ok" : server.state === "error" ? "bad" : "idle"}`} />
              <span className="mcp-name">{server.label}</span>
              <span className="mcp-count">{server.state === "ready" ? `${server.openDocuments} 文档` : lspStateLabel(server.state)}</span>
            </div>
          ))
        )}
        {errorDiagnostics.length ? (
          <div className="diagnostic-list">
            {errorDiagnostics.slice(0, 5).map((diagnostic, index) => (
              <button
                key={`${diagnostic.path}-${diagnostic.line}-${index}`}
                className="diagnostic-row error"
                title={`${diagnostic.path}:${diagnostic.line}:${diagnostic.character}`}
                onClick={() => onMention(diagnostic.path)}
              >
                <span className="diag-loc">{diagnostic.path}:{diagnostic.line}</span>
                <span className="diag-msg">{diagnostic.message}</span>
              </button>
            ))}
            {errorDiagnostics.length > 5 ? <div className="tree-note">还有 {errorDiagnostics.length - 5} 条错误…</div> : null}
          </div>
        ) : null}
      </div>

      <div className="mcp-section">
        <div className="workspace-panel-head">
          <Plug size={14} />
          <span>MCP 服务器</span>
        </div>
        {mcpServers.length === 0 ? (
          <div className="tree-note">未配置（dataDir/mcp-servers.json）</div>
        ) : (
          mcpServers.map((server) => (
            <div className="mcp-server" key={server.name} title={server.error ?? `${server.tools.length} 个工具`}>
              <span className={`mcp-dot ${server.ok ? "ok" : "bad"}`} />
              <span className="mcp-name">{server.name}</span>
              <span className="mcp-count">{server.tools.length}</span>
            </div>
          ))
        )}
      </div>
    </div>
  );
}

interface TreeLevelProps {
  dirKey: string;
  nodes?: FileNode[];
  depth: number;
  expanded: Set<string>;
  childrenMap: Record<string, FileNode[]>;
  loadingDir: string | null;
  onToggleDir: (node: FileNode) => void;
  onFile: (path: string) => void;
  onLoadDir: (dir: string) => void;
}

function TreeLevel(props: TreeLevelProps): React.ReactElement | null {
  const { dirKey, nodes, depth, expanded, childrenMap, loadingDir, onToggleDir, onFile, onLoadDir } = props;
  const list = nodes ?? childrenMap[dirKey];
  if (!list) return null;
  const sorted = [...list].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return (
    <>
      {sorted.map((node) =>
        node.kind === "dir" ? (
          <div key={node.path}>
            <button
              className="tree-row"
              style={{ paddingLeft: `${8 + depth * 14}px` }}
              onClick={() => onToggleDir(node)}
              title={node.path}
            >
              {expanded.has(node.path) ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              {expanded.has(node.path) ? <FolderOpen size={14} /> : <Folder size={14} />}
              <span className="tree-name">{node.name}</span>
            </button>
            {expanded.has(node.path) ? (
              <>
                <TreeLevel
                  dirKey={node.path}
                  depth={depth + 1}
                  expanded={expanded}
                  childrenMap={childrenMap}
                  loadingDir={loadingDir}
                  onToggleDir={onToggleDir}
                  onFile={onFile}
                  onLoadDir={onLoadDir}
                />
                {loadingDir === node.path && !childrenMap[node.path] ? (
                  <div className="tree-note" style={{ paddingLeft: `${8 + (depth + 1) * 14}px` }}>读取中…</div>
                ) : null}
                {childrenMap[node.path]?.length === 0 ? (
                  <div className="tree-note" style={{ paddingLeft: `${8 + (depth + 1) * 14}px` }}>空</div>
                ) : null}
              </>
            ) : null}
          </div>
        ) : (
          <button
            key={node.path}
            className="tree-row file"
            style={{ paddingLeft: `${8 + depth * 14 + 16}px` }}
            onClick={() => onFile(node.path)}
            title={`引用 @${node.path}`}
          >
            {isCodeFile(node.name) ? <FileCode size={14} /> : <FileText size={14} />}
            <span className="tree-name">{node.name}</span>
          </button>
        ),
      )}
    </>
  );
}

function isCodeFile(name: string): boolean {
  return /\.(ts|tsx|js|jsx|py|go|rs|java|kt|cs|c|cpp|h|hpp|md|json|ya?ml|toml|sh|css|html|vue|svelte)$/i.test(name);
}

function lspStateLabel(state: LspServerStatus["state"]): string {
  switch (state) {
    case "starting":
      return "启动中";
    case "ready":
      return "就绪";
    case "error":
      return "异常";
    case "unavailable":
      return "未安装";
    default:
      return "待启动";
  }
}
