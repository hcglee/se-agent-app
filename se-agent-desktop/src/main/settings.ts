import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type {
  ConnectionTestResult,
  PublicSettings,
  SaveSettingsInput,
  SaveSettingsResult,
} from "../shared/types.js";

interface StoredSettings {
  version: 1;
  mode: "demo" | "openai";
  baseURL: string;
  model: string;
  encryptedApiKey?: string;
}

export interface ResolvedModelConfig {
  mode: "demo" | "openai";
  baseURL: string;
  model: string;
  apiKey?: string;
  keySource: "encrypted" | "session" | "environment" | "none";
}

/** Implemented by Electron safeStorage; omitted in headless tests. */
export interface SecretStorage {
  isEncryptionAvailable(): boolean;
  encryptString(value: string): Buffer;
  decryptString(value: Buffer): string;
  getSelectedStorageBackend?(): string;
}

const DEMO_MODEL = "se-agent-demo";
const DEFAULT_OPENAI_URL = "https://api.openai.com/v1";

/**
 * API keys never cross the preload bridge. Persistent encryption uses Electron
 * safeStorage; when no OS keyring is available we keep a newly entered key only
 * in memory and tell the user instead of silently writing plaintext to disk.
 */
export class SettingsStore {
  private readonly file: string;
  private stored?: StoredSettings;
  private sessionApiKey?: string;
  private loaded = false;
  private demoBaseURL?: string;

  constructor(
    private readonly dataDir: string,
    private readonly secrets?: SecretStorage,
  ) {
    this.file = join(dataDir, "settings.json");
  }

  setDemoBaseURL(baseURL: string): void {
    this.demoBaseURL = baseURL.replace(/\/+$/, "");
  }

  async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const raw = await readFile(this.file, "utf8");
      const parsed = JSON.parse(raw) as StoredSettings;
      if (parsed.version === 1) this.stored = parsed;
    } catch {
      // Missing/corrupt settings fall back to explicit demo defaults.
    }
    if (!this.stored && process.env.SE_BASE_URL && process.env.SE_MODEL) {
      this.stored = {
        version: 1,
        mode: "openai",
        baseURL: process.env.SE_BASE_URL,
        model: process.env.SE_MODEL,
      };
    }
  }

  async publicSettings(): Promise<PublicSettings> {
    const resolved = await this.resolve();
    return {
      mode: resolved.mode,
      baseURL: resolved.baseURL,
      model: resolved.model,
      hasApiKey: Boolean(resolved.apiKey),
      apiKeyStorage: resolved.keySource,
    };
  }

  async resolve(): Promise<ResolvedModelConfig> {
    await this.load();
    const mode = this.stored?.mode ?? "demo";
    const baseURL =
      mode === "demo"
        ? (this.demoBaseURL ?? this.stored?.baseURL ?? DEFAULT_OPENAI_URL)
        : (this.stored?.baseURL ?? DEFAULT_OPENAI_URL);
    const model = this.stored?.model ?? (mode === "demo" ? DEMO_MODEL : "gpt-4o-mini");

    if (this.sessionApiKey) {
      return { mode, baseURL, model, apiKey: this.sessionApiKey, keySource: "session" };
    }
    if (this.stored?.encryptedApiKey && this.canEncrypt()) {
      try {
        const apiKey = this.secrets!.decryptString(
          Buffer.from(this.stored.encryptedApiKey, "base64"),
        );
        return { mode, baseURL, model, apiKey, keySource: "encrypted" };
      } catch {
        // A keyring change or unavailable wallet must not prevent app startup.
      }
    }
    if (!this.stored?.encryptedApiKey && process.env.SE_API_KEY) {
      return { mode, baseURL, model, apiKey: process.env.SE_API_KEY, keySource: "environment" };
    }
    return { mode, baseURL, model, keySource: "none" };
  }

  async save(input: SaveSettingsInput): Promise<SaveSettingsResult> {
    await this.load();
    const current = await this.resolve();
    const mode = input.mode ?? current.mode;
    const baseURL = (
      mode === "demo"
        ? (this.demoBaseURL ?? current.baseURL)
        : (input.baseURL ?? current.baseURL)
    )
      .trim()
      .replace(/\/+$/, "");
    const model = (mode === "demo" ? DEMO_MODEL : input.model ?? current.model).trim();

    if (!/^https?:\/\//i.test(baseURL)) {
      throw new Error("服务地址必须是 http:// 或 https:// 开头的 URL");
    }
    if (!model) throw new Error("模型名称不能为空");

    let warning: string | undefined;
    const next: StoredSettings = {
      version: 1,
      mode,
      baseURL,
      model,
      ...(this.stored?.encryptedApiKey
        ? { encryptedApiKey: this.stored.encryptedApiKey }
        : {}),
    };

    if (input.clearApiKey) {
      delete next.encryptedApiKey;
      this.sessionApiKey = undefined;
    } else if (input.apiKey?.trim()) {
      const apiKey = input.apiKey.trim();
      if (this.canEncrypt()) {
        next.encryptedApiKey = this.secrets!.encryptString(apiKey).toString("base64");
        this.sessionApiKey = undefined;
      } else {
        this.sessionApiKey = apiKey;
        delete next.encryptedApiKey;
        warning =
          "当前 Linux 会话没有可用的系统密钥环，密钥仅保留在本次运行中，不会明文写入磁盘。";
      }
    }

    this.stored = next;
    await mkdir(dirname(this.file), { recursive: true });
    await writeFile(this.file, JSON.stringify(next, null, 2), { mode: 0o600 });
    return { settings: await this.publicSettings(), ...(warning ? { warning } : {}) };
  }

  async testConnection(input?: SaveSettingsInput): Promise<ConnectionTestResult> {
    const resolved = await this.resolve();
    const mode = input?.mode ?? resolved.mode;
    const baseURL = (
      mode === "demo"
        ? (this.demoBaseURL ?? resolved.baseURL)
        : (input?.baseURL ?? resolved.baseURL)
    )
      .trim()
      .replace(/\/+$/, "");
    const model = (mode === "demo" ? DEMO_MODEL : input?.model ?? resolved.model).trim();
    const apiKey = mode === "demo" ? undefined : input?.apiKey?.trim() || resolved.apiKey;
    const started = Date.now();

    try {
      const response = await fetch(`${baseURL}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify({
          model,
          messages: [{ role: "user", content: "Reply with OK." }],
          stream: false,
          max_tokens: 8,
        }),
        signal: AbortSignal.timeout(20_000),
      });
      if (!response.ok) {
        const detail = (await response.text()).slice(0, 300);
        return {
          ok: false,
          message: `连接失败（HTTP ${response.status}）${detail ? `：${detail}` : ""}`,
        };
      }
      const payload = (await response.json()) as {
        choices?: Array<{ message?: { content?: unknown } }>;
      };
      if (!payload.choices?.length) {
        return { ok: false, message: "服务已响应，但返回中没有 choices，可能不是 Chat Completions 接口。" };
      }
      return {
        ok: true,
        message: mode === "demo" ? "本地演示模型连接正常。" : "模型连接正常，可以开始对话。",
        latencyMs: Date.now() - started,
      };
    } catch (error) {
      return {
        ok: false,
        message: `无法连接：${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  private canEncrypt(): boolean {
    if (!this.secrets?.isEncryptionAvailable()) return false;
    if (process.platform === "linux") {
      const backend = this.secrets.getSelectedStorageBackend?.();
      if (backend === "basic_text") return false;
    }
    return true;
  }
}
