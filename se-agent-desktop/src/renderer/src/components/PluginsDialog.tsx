import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUpRight,
  Blocks,
  Check,
  ChevronDown,
  CircleAlert,
  FileArchive,
  FolderOpen,
  LoaderCircle,
  PackageOpen,
  Power,
  Puzzle,
  Search,
  ShieldCheck,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import type { PluginPermission, PluginRecord } from "@shared/plugin-types";
import { api, isElectron } from "../api";

interface PluginsDialogProps {
  open: boolean;
  onClose: () => void;
  onOpenView: (plugin: PluginRecord, viewId: string) => void;
}

const PERMISSIONS: Record<PluginPermission, { label: string; description: string }> = {
  "agent:tools": { label: "Agent 工具", description: "向 Agent 注册可调用的工具。" },
  "agent:middleware": { label: "运行中间件", description: "观察或调整 Agent 的运行过程。" },
  "agent:prompt": { label: "系统提示", description: "向 Agent 追加插件提供的系统指令。" },
  "conversations:read": { label: "读取会话", description: "通过宿主桥读取任务标题和会话列表。" },
  "conversations:send": { label: "发起任务", description: "通过宿主桥创建新的 Agent 任务。" },
};

export function PluginsDialog({ open, onClose, onOpenView }: PluginsDialogProps) {
  const [plugins, setPlugins] = useState<PluginRecord[]>([]);
  const [selectedId, setSelectedId] = useState<string>();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "enabled">("all");
  const [loading, setLoading] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [busyId, setBusyId] = useState<string>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);
  const installMenuRef = useRef<HTMLDetailsElement>(null);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const refresh = async (preferredId?: string) => {
    setLoading(true);
    try {
      const next = await api.listPlugins();
      setPlugins(next);
      setSelectedId((current) => {
        const target = preferredId ?? current;
        return next.some((plugin) => plugin.manifest.id === target) ? target : next[0]?.manifest.id;
      });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open) void refresh();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  useEffect(() => {
    if (!open) return;
    const closeMenu = (event: MouseEvent) => {
      if (installMenuRef.current?.open && !installMenuRef.current.contains(event.target as Node)) {
        installMenuRef.current.open = false;
      }
    };
    document.addEventListener("mousedown", closeMenu);
    return () => document.removeEventListener("mousedown", closeMenu);
  }, [open]);

  useEffect(() => () => clearTimeout(noticeTimer.current), []);

  const runInstall = async (action: () => Promise<void>) => {
    if (installMenuRef.current) installMenuRef.current.open = false;
    await action();
  };

  const showNotice = (message: string) => {
    setNotice(message);
    clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(""), 4200);
  };

  const filtered = useMemo(() => {
    const keyword = query.trim().toLocaleLowerCase();
    return plugins.filter((plugin) => {
      if (filter === "enabled" && !plugin.enabled) return false;
      if (!keyword) return true;
      return [plugin.manifest.name, plugin.manifest.id, plugin.manifest.description, plugin.manifest.author]
        .filter(Boolean)
        .some((value) => value!.toLocaleLowerCase().includes(keyword));
    });
  }, [plugins, query, filter]);

  if (!open) return null;

  const selected = plugins.find((plugin) => plugin.manifest.id === selectedId);
  const enabledCount = plugins.filter((plugin) => plugin.enabled).length;
  const hasBackendContribution = Boolean(
    selected?.manifest.main && selected.manifest.permissions.some((permission) => permission.startsWith("agent:")),
  );

  const install = async (sourcePath?: string) => {
    setInstalling(true);
    setError("");
    try {
      const plugin = await api.installPlugin({ ...(sourcePath ? { sourcePath } : {}), enable: false });
      await refresh(plugin.manifest.id);
      showNotice(`已安装 ${plugin.manifest.name}。启用后即可使用。`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setInstalling(false);
    }
  };

  const installExample = async () => {
    setInstalling(true);
    setError("");
    try {
      const response = await fetch("hello-plugin.zip");
      if (!response.ok) throw new Error("示例插件包不存在");
      const bytes = new Uint8Array(await response.arrayBuffer());
      let binary = "";
      for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      }
      const plugin = await api.installPlugin({
        zipBase64: btoa(binary),
        fileName: "hello-plugin.zip",
        enable: false,
      });
      await refresh(plugin.manifest.id);
      showNotice("已安装 Hello 扩展示例，启用后可注册工具并打开面板。");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setInstalling(false);
    }
  };

  const uploadZip = async (file: File) => {
    if (file.size > 25 * 1024 * 1024) {
      setError("插件 ZIP 不能超过 25 MiB");
      return;
    }
    setInstalling(true);
    setError("");
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      let binary = "";
      for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      }
      const plugin = await api.installPlugin({
        zipBase64: btoa(binary),
        fileName: file.name,
        enable: false,
      });
      await refresh(plugin.manifest.id);
      showNotice(`已安装 ${plugin.manifest.name}，请确认权限后启用。`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setInstalling(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const toggle = async (plugin: PluginRecord) => {
    setBusyId(plugin.manifest.id);
    setNotice("");
    setError("");
    try {
      await api.setPluginEnabled(plugin.manifest.id, !plugin.enabled);
      await refresh(plugin.manifest.id);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      await refresh(plugin.manifest.id);
    } finally {
      setBusyId(undefined);
    }
  };

  const remove = async (plugin: PluginRecord) => {
    if (!window.confirm(`卸载 ${plugin.manifest.name}？插件目录和其中的本地数据将被删除。`)) return;
    setBusyId(plugin.manifest.id);
    setError("");
    try {
      await api.uninstallPlugin(plugin.manifest.id);
      await refresh();
      showNotice(`已卸载 ${plugin.manifest.name}`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusyId(undefined);
    }
  };

  const selectSource = async (kind: "directory" | "zip") => {
    const result = await api.selectPluginSource(kind);
    if (result?.sourcePath) await install(result.sourcePath);
  };

  return (
    <div className="plugin-manager-backdrop">
      <section className="plugin-manager" role="dialog" aria-modal="true" aria-labelledby="plugins-title">
        <header className="plugin-manager-header">
          <div className="plugin-manager-heading">
            <Puzzle size={18} />
            <h2 id="plugins-title">插件</h2>
            <span className="plugin-manager-count">{plugins.length}</span>
          </div>
          <div className="plugin-manager-header-actions">
            <details className="plugin-install-menu" ref={installMenuRef}>
              <summary className="plugin-install-primary">
                {installing ? <LoaderCircle size={15} className="spin" /> : <Upload size={15} />}
                从本地安装 <ChevronDown size={13} />
              </summary>
              <div className="plugin-install-popover">
                {isElectron ? (
                  <>
                    <button onClick={() => void runInstall(() => selectSource("directory"))} disabled={installing}>
                      <FolderOpen size={15} /><span>选择插件目录<small>包含 package.json 和 seAgent 清单</small></span>
                    </button>
                    <button onClick={() => void runInstall(() => selectSource("zip"))} disabled={installing}>
                      <FileArchive size={15} /><span>选择 ZIP 文件<small>从本地压缩包安装</small></span>
                    </button>
                  </>
                ) : null}
                <button onClick={() => void runInstall(async () => fileRef.current?.click())} disabled={installing}>
                  <Upload size={15} /><span>上传插件 ZIP<small>最大 25 MiB</small></span>
                </button>
                {!isElectron ? (
                  <button onClick={() => void runInstall(installExample)} disabled={installing}>
                    <PackageOpen size={15} /><span>安装 Hello 示例<small>工具体验与沙箱界面</small></span>
                  </button>
                ) : null}
              </div>
            </details>
            <button className="plugin-close-button" onClick={onClose} aria-label="关闭插件管理"><X size={18} /></button>
          </div>
        </header>

        <input
          ref={fileRef}
          type="file"
          accept=".zip,application/zip"
          hidden
          onChange={(event) => event.target.files?.[0] && void uploadZip(event.target.files[0])}
        />

        <div className="plugin-manager-body">
          <aside className="plugin-manager-sidebar">
            <label className="plugin-search-box">
              <Search size={15} />
              <input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="搜索已安装插件"
                aria-label="搜索已安装插件"
              />
              {query ? (
                <button onClick={() => setQuery("")} aria-label="清空搜索"><X size={12} /></button>
              ) : null}
            </label>
            <div className="plugin-filter-tabs">
              <button className={filter === "all" ? "active" : ""} onClick={() => setFilter("all")}>
                全部 <span>{plugins.length}</span>
              </button>
              <button className={filter === "enabled" ? "active" : ""} onClick={() => setFilter("enabled")}>
                已启用 <span>{enabledCount}</span>
              </button>
            </div>
            <div className="plugin-list-caption">已安装</div>
            <div className="plugin-list">
              {loading && plugins.length === 0 ? (
                <div className="plugin-sidebar-empty"><LoaderCircle size={17} className="spin" /> 正在读取插件</div>
              ) : null}
              {!loading && filtered.length === 0 ? (
                <div className="plugin-sidebar-empty">
                  {query || filter === "enabled" ? "没有匹配的插件" : "尚未安装插件"}
                </div>
              ) : null}
              {filtered.map((plugin) => (
                <button
                  key={plugin.manifest.id}
                  className={`plugin-list-item ${selectedId === plugin.manifest.id ? "selected" : ""}`}
                  onClick={() => setSelectedId(plugin.manifest.id)}
                >
                  <span className={`plugin-list-icon ${plugin.status}`}><Puzzle size={17} /></span>
                  <span className="plugin-list-copy">
                    <strong>{plugin.manifest.name}</strong>
                    <small>{plugin.manifest.description || plugin.manifest.id}</small>
                  </span>
                  <span className={`plugin-list-state ${plugin.status}`} title={statusText(plugin.status)} />
                </button>
              ))}
            </div>
            <div className="plugin-sidebar-foot">
              <ShieldCheck size={13} />
              <span>仅安装来自可信来源的插件</span>
            </div>
          </aside>

          <section className="plugin-detail-pane">
            {error ? (
              <div className="plugin-manager-error" role="alert">
                <CircleAlert size={16} /><span>{error}</span>
                <button onClick={() => setError("")} aria-label="关闭错误提示"><X size={13} /></button>
              </div>
            ) : null}

            {selected ? (
              <div className="plugin-detail-scroll" key={selected.manifest.id}>
                <header className="plugin-detail-hero">
                  <span className={`plugin-detail-icon ${selected.status}`}><Puzzle size={28} /></span>
                  <div className="plugin-detail-title">
                    <div className="plugin-detail-name-line">
                      <h3>{selected.manifest.name}</h3>
                      <span className={`plugin-status-badge ${selected.status}`}>{statusText(selected.status)}</span>
                    </div>
                    <div className="plugin-detail-meta">
                      <span>v{selected.manifest.version}</span>
                      <span>{selected.manifest.author || selected.manifest.id}</span>
                    </div>
                    <p>{selected.manifest.description || "这个插件没有提供说明。"}</p>
                  </div>
                  <div className="plugin-detail-actions">
                    {selected.manifest.contributes?.views?.[0] && selected.enabled ? (
                      <button
                        className="plugin-open-primary"
                        onClick={() => onOpenView(selected, selected.manifest.contributes!.views![0].id)}
                      >
                        <ArrowUpRight size={15} /> 打开面板
                      </button>
                    ) : null}
                    <button
                      className={selected.enabled ? "plugin-disable-button" : "plugin-enable-button"}
                      disabled={busyId === selected.manifest.id}
                      onClick={() => void toggle(selected)}
                    >
                      {busyId === selected.manifest.id ? <LoaderCircle size={14} className="spin" /> : <Power size={14} />}
                      {selected.enabled ? "禁用" : "启用"}
                    </button>
                    <button
                      className="plugin-uninstall-icon"
                      disabled={busyId === selected.manifest.id}
                      onClick={() => void remove(selected)}
                      aria-label={`卸载 ${selected.manifest.name}`}
                      title="卸载插件"
                    >
                      <Trash2 size={15} />
                    </button>
                  </div>
                </header>

                {selected.error ? (
                  <div className="plugin-load-error-banner">
                    <CircleAlert size={16} />
                    <div><strong>插件加载失败</strong><pre>{selected.error}</pre></div>
                  </div>
                ) : null}

                <div className="plugin-detail-grid">
                  <div className="plugin-detail-main-column">
                    <section className="plugin-detail-section">
                      <h4>扩展能力</h4>
                      <div className="plugin-capability-list">
                        <div className="plugin-capability-row">
                          <span className="plugin-capability-label">界面视图</span>
                          <div className="plugin-capability-value">
                            {selected.manifest.contributes?.views?.length ? (
                              selected.manifest.contributes.views.map((view) => (
                                <button
                                  key={view.id}
                                  className="plugin-view-link"
                                  disabled={!selected.enabled}
                                  onClick={() => onOpenView(selected, view.id)}
                                >
                                  {view.title}<ArrowUpRight size={12} />
                                </button>
                              ))
                            ) : <span className="plugin-muted">无</span>}
                          </div>
                        </div>
                        <div className="plugin-capability-row">
                          <span className="plugin-capability-label">Agent 工具</span>
                          <div className="plugin-capability-value">
                            {selected.registeredTools.length ? selected.registeredTools.map((tool) => (
                              <code key={tool}>{tool}</code>
                            )) : <span className="plugin-muted">无</span>}
                          </div>
                        </div>
                        <div className="plugin-capability-row">
                          <span className="plugin-capability-label">运行时扩展</span>
                          <div className="plugin-capability-value plugin-runtime-flags">
                            {selected.manifest.permissions.includes("agent:middleware") ? <span>中间件</span> : null}
                            {selected.manifest.permissions.includes("agent:prompt") ? <span>系统提示</span> : null}
                            {!selected.manifest.permissions.includes("agent:middleware") &&
                              !selected.manifest.permissions.includes("agent:prompt") ? <span className="plugin-muted">无</span> : null}
                          </div>
                        </div>
                      </div>
                      {hasBackendContribution ? (
                        <p className="plugin-effective-note"><Check size={13} /> 后端扩展将在下一次创建任务时生效。</p>
                      ) : null}
                    </section>

                    <section className="plugin-detail-section plugin-security-section">
                      <h4>安全与数据</h4>
                      <div className="plugin-security-note">
                        <ShieldCheck size={17} />
                        <p>
                          后端插件是受信任的本地 Node 代码，与主进程拥有相同的文件、网络和 Agent 访问能力。
                          权限清单仅用于说明用途，不能隔离恶意代码。界面插件运行在无同源权限的沙箱中。
                        </p>
                      </div>
                    </section>
                  </div>

                  <aside className="plugin-detail-meta-column">
                    <section className="plugin-detail-section">
                      <h4>插件信息</h4>
                      <dl className="plugin-info-list">
                        <div><dt>插件 ID</dt><dd title={selected.manifest.id}>{selected.manifest.id}</dd></div>
                        <div><dt>版本</dt><dd>{selected.manifest.version}</dd></div>
                        <div><dt>来源</dt><dd>{sourceText(selected.source)}</dd></div>
                        <div><dt>API</dt><dd>v{selected.manifest.apiVersion}</dd></div>
                      </dl>
                    </section>
                    <section className="plugin-detail-section">
                      <h4>权限 <span>{selected.manifest.permissions.length}</span></h4>
                      {selected.manifest.permissions.length ? (
                        <ul className="plugin-permission-list">
                          {selected.manifest.permissions.map((permission) => (
                            <li key={permission} title={PERMISSIONS[permission]?.description}>
                              <Check size={12} />
                              <span>{PERMISSIONS[permission]?.label ?? permission}</span>
                            </li>
                          ))}
                        </ul>
                      ) : <p className="plugin-muted">无特殊权限</p>}
                    </section>
                  </aside>
                </div>
              </div>
            ) : (
              <div className="plugin-welcome-empty">
                <span className="plugin-empty-illustration"><Blocks size={34} /></span>
                <h3>{plugins.length ? "选择一个插件查看详情" : "从第一个插件开始"}</h3>
                <p>安装第三方工具、Agent 扩展或独立工作区界面。</p>
                {!plugins.length ? (
                  <div className="plugin-empty-actions">
                    <button className="plugin-open-primary" onClick={() => fileRef.current?.click()} disabled={installing}>
                      <Upload size={15} /> 上传插件 ZIP
                    </button>
                    {!isElectron ? (
                      <button className="plugin-disable-button" onClick={() => void installExample()} disabled={installing}>
                        <PackageOpen size={15} /> 安装 Hello 示例
                      </button>
                    ) : (
                      <button className="plugin-disable-button" onClick={() => void selectSource("directory")} disabled={installing}>
                        <FolderOpen size={15} /> 选择插件目录
                      </button>
                    )}
                  </div>
                ) : null}
              </div>
            )}
          </section>
        </div>

        <footer className="plugin-manager-footer">
          <span>插件 API v1</span>
          <span>本地安装 · 暂无插件市场</span>
          <button onClick={onClose}>完成</button>
        </footer>

        {notice ? <div className="plugin-toast" role="status"><Check size={15} />{notice}</div> : null}
      </section>
    </div>
  );
}

function statusText(status: PluginRecord["status"]): string {
  if (status === "loaded") return "已启用";
  if (status === "disabled") return "已禁用";
  if (status === "error") return "加载失败";
  return "未加载";
}

function sourceText(source: PluginRecord["source"]): string {
  if (source === "local") return "本地目录";
  if (source === "zip") return "ZIP 安装";
  return "开发模式";
}
