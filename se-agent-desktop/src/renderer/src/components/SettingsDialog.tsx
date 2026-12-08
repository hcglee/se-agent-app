import { useEffect, useState } from "react";
import {
  Check,
  CircleAlert,
  Eye,
  EyeOff,
  FolderOpen,
  LoaderCircle,
  ShieldCheck,
  X,
} from "lucide-react";
import type {
  AppInfo,
  ConnectionTestResult,
  PublicSettings,
  SaveSettingsInput,
} from "@shared/types";
import { api, isElectron } from "../api";

interface SettingsDialogProps {
  open: boolean;
  settings?: PublicSettings;
  appInfo?: AppInfo;
  onClose: () => void;
  onSaved: (settings: PublicSettings) => void;
  onOpenData: () => void;
}

export function SettingsDialog({
  open,
  settings,
  appInfo,
  onClose,
  onSaved,
  onOpenData,
}: SettingsDialogProps) {
  const [mode, setMode] = useState<"demo" | "openai">("demo");
  const [baseURL, setBaseURL] = useState("");
  const [model, setModel] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState("");
  const [warning, setWarning] = useState("");
  const [testResult, setTestResult] = useState<ConnectionTestResult>();

  useEffect(() => {
    if (!open || !settings) return;
    setMode(settings.mode);
    setBaseURL(settings.baseURL);
    setModel(settings.model);
    setApiKey("");
    setError("");
    setWarning("");
    setTestResult(undefined);
    // Only initialize when the dialog opens; saving must not erase its warning.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const handleKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [open, onClose]);

  if (!open) return null;

  const changeMode = (next: "demo" | "openai"): void => {
    if (next === "openai" && mode === "demo") {
      if (!baseURL || baseURL.includes("127.0.0.1")) {
        setBaseURL("https://api.openai.com/v1");
      }
      if (!model || model === "se-agent-demo") setModel("gpt-4o-mini");
    }
    setMode(next);
    setTestResult(undefined);
  };

  const currentInput = (): SaveSettingsInput => ({
    mode,
    baseURL,
    model: mode === "demo" ? "se-agent-demo" : model,
    ...(apiKey ? { apiKey } : {}),
  });

  const save = async (): Promise<void> => {
    setSaving(true);
    setError("");
    try {
      const result = await api.saveSettings(currentInput());
      onSaved(result.settings);
      setWarning(result.warning ?? "");
      setApiKey("");
      if (!result.warning) onClose();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setSaving(false);
    }
  };

  const test = async (): Promise<void> => {
    setTesting(true);
    setTestResult(undefined);
    try {
      setTestResult(await api.testConnection(currentInput()));
    } catch (reason) {
      setTestResult({ ok: false, message: String(reason) });
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <section className="settings-dialog" role="dialog" aria-modal="true" aria-labelledby="settings-title">
        <header className="dialog-header">
          <div>
            <h2 id="settings-title">模型与连接</h2>
            <p>选择内置演示，或接入任意 OpenAI 兼容的 Chat Completions 服务。</p>
          </div>
          <button className="icon-button" onClick={onClose} aria-label="关闭设置"><X size={18} /></button>
        </header>

        <div className="settings-body">
          <div className="mode-switch" role="tablist" aria-label="模型模式">
            <button className={mode === "demo" ? "active" : ""} onClick={() => changeMode("demo")}>
              本地演示
            </button>
            <button className={mode === "openai" ? "active" : ""} onClick={() => changeMode("openai")}>
              OpenAI 兼容服务
            </button>
          </div>

          {mode === "demo" ? (
            <div className="demo-notice">
              <ShieldCheck size={20} />
              <div>
                <strong>无需 API Key，也不会产生模型费用</strong>
                <p>本地 SSE 模型仅用于验证 se-agent 的流式事件、工具调用和会话记忆。它只回答预置演示逻辑，不是通用大模型。</p>
              </div>
            </div>
          ) : (
            <div className="form-grid">
              <label className="field">
                <span>接口地址 Base URL</span>
                <input
                  value={baseURL}
                  onChange={(event) => setBaseURL(event.target.value)}
                  placeholder="https://api.deepseek.com/v1"
                  spellCheck={false}
                />
                <small>填写到版本段，程序会追加 /chat/completions。</small>
              </label>
              <label className="field">
                <span>模型名称</span>
                <input
                  value={model}
                  onChange={(event) => setModel(event.target.value)}
                  placeholder="deepseek-chat"
                  spellCheck={false}
                />
              </label>
              <label className="field">
                <span>API Key</span>
                <div className="secret-input">
                  <input
                    type={showKey ? "text" : "password"}
                    value={apiKey}
                    onChange={(event) => setApiKey(event.target.value)}
                    placeholder={settings?.hasApiKey ? "已保存密钥；留空保持不变" : "sk-…"}
                    autoComplete="off"
                    spellCheck={false}
                  />
                  <button type="button" onClick={() => setShowKey((value) => !value)} aria-label="显示或隐藏密钥">
                    {showKey ? <EyeOff size={16} /> : <Eye size={16} />}
                  </button>
                </div>
                <small>
                  {settings?.apiKeyStorage === "encrypted" && "密钥已通过操作系统安全存储加密保存。"}
                  {settings?.apiKeyStorage === "session" && "当前密钥仅保留在本次应用运行内存中。"}
                  {settings?.apiKeyStorage === "environment" && "检测到 SE_API_KEY 环境变量；输入新密钥可覆盖。"}
                  {settings?.apiKeyStorage === "none" && "密钥将优先使用系统安全存储；无密钥环时仅本次运行保留。"}
                </small>
              </label>
            </div>
          )}

          {testResult ? (
            <div className={`test-result ${testResult.ok ? "success" : "error"}`}>
              {testResult.ok ? <Check size={16} /> : <CircleAlert size={16} />}
              <span>{testResult.message}</span>
              {testResult.latencyMs ? <small>{testResult.latencyMs} ms</small> : null}
            </div>
          ) : null}
          {warning ? <div className="test-result warning"><CircleAlert size={16} /><span>{warning}</span></div> : null}
          {error ? <div className="test-result error"><CircleAlert size={16} /><span>{error}</span></div> : null}

          {isElectron ? (
            <button className="data-directory" onClick={onOpenData}>
              <FolderOpen size={16} />
              <span>打开本地数据目录</span>
              <code>{appInfo?.dataDir ?? "…"}</code>
            </button>
          ) : (
            <div className="web-data-note">
              浏览器预览使用独立的临时会话数据；原生桌面版的数据保存在系统用户目录。
            </div>
          )}
        </div>

        <footer className="dialog-footer">
          <div className="framework-version">
            <span className="status-dot" />
            se-agent {appInfo?.seAgentVersion ?? "0.1.0"} · {appInfo?.platform}
          </div>
          <div className="dialog-actions">
            <button className="secondary-button" onClick={test} disabled={testing || saving}>
              {testing ? <LoaderCircle size={15} className="spin" /> : null}
              测试连接
            </button>
            <button className="primary-button" onClick={save} disabled={saving || testing}>
              {saving ? <LoaderCircle size={15} className="spin" /> : null}
              保存设置
            </button>
          </div>
        </footer>
      </section>
    </div>
  );
}
