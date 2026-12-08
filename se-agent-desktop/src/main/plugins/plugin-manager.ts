import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { unzipSync } from "fflate";
import { fromJSONSchema } from "zod";
import type { AgentMiddleware, Tool, ToolContext, ToolOutput, ToolStreamChunk } from "se-agent";
import type {
  PluginInstallInput,
  PluginManifest,
  PluginRecord,
} from "../../shared/plugin-types.js";
import {
  assertSafePluginId,
  isPathInside,
  readAndValidateManifest,
  resolvePluginFile,
} from "./plugin-manifest.js";
import {
  parsePluginViewRef,
  pluginViewRef,
  type PluginViewContribution,
} from "../../shared/plugin-types.js";
import type { LoadedBackendPlugin, PluginAgentContribution, PluginHostApi, PluginModule } from "./plugin-types.js";

interface PluginState {
  enabled: boolean;
  source: "local" | "zip" | "development";
  error?: string;
}

interface PluginSettings {
  version: 1;
  plugins: Record<string, PluginState>;
}

export class PluginManager {
  private installSequence = 0;
  private readonly dir: string;
  private readonly settingsFile: string;
  private settings: PluginSettings = { version: 1, plugins: {} };
  private loaded = new Map<string, LoadedBackendPlugin>();
  private manifests = new Map<string, PluginManifest>();
  private initialized?: Promise<void>;

  constructor(dataDir: string) {
    this.dir = join(dataDir, "plugins");
    this.settingsFile = join(dataDir, "plugin-settings.json");
  }

  async init(): Promise<void> {
    if (this.initialized) return this.initialized;
    this.initialized = this.initialize();
    return this.initialized;
  }

  private async initialize(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    try {
      this.settings = JSON.parse(await readFile(this.settingsFile, "utf8")) as PluginSettings;
      if (this.settings.version !== 1 || !this.settings.plugins) throw new Error("bad settings");
    } catch {
      this.settings = { version: 1, plugins: {} };
    }
    const entries = await readdir(this.dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const directory = join(this.dir, entry.name);
      try {
        const manifest = await readAndValidateManifest(directory);
        this.manifests.set(manifest.id, manifest);
        if (!this.settings.plugins[manifest.id]) {
          this.settings.plugins[manifest.id] = { enabled: false, source: "zip" };
        }
      } catch (error) {
        const id = entry.name;
        this.settings.plugins[id] = {
          ...this.settings.plugins[id],
          enabled: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }
    await this.saveSettings();

    // Modules are loaded lazily here, after every manifest has been scanned.
    for (const [id, state] of Object.entries(this.settings.plugins)) {
      if (!state.enabled || this.loaded.has(id) || !this.manifests.has(id)) continue;
      try {
        await this.activate(id);
      } catch {
        // activate() records the error and disables the plugin; continue startup.
      }
    }
  }

  list(): PluginRecord[] {
    return [...this.manifests.values()]
      .map((manifest) => {
        const state = this.settings.plugins[manifest.id];
        const loaded = this.loaded.get(manifest.id);
        return {
          manifest,
          enabled: Boolean(state?.enabled),
          source: state?.source ?? "zip",
          directory: join(this.dir, manifest.id),
          status: state?.error
            ? "error" as const
            : loaded || (state?.enabled && !manifest.main)
              ? "loaded" as const
              : state?.enabled
                ? "error" as const
                : "disabled" as const,
          ...(state?.error ? { error: state.error } : {}),
          registeredTools: loaded?.contribution.tools.map((tool) => tool.name) ?? [],
          registeredViews: manifest.contributes?.views?.map((view) => view.id) ?? [],
        };
      })
      .sort((a, b) => a.manifest.name.localeCompare(b.manifest.name));
  }

  async install(input: PluginInstallInput): Promise<PluginRecord> {
    await this.init();
    let source = input.sourcePath ? resolve(input.sourcePath) : "";
    const uploadedZip = input.zipBase64 ? Buffer.from(input.zipBase64, "base64") : undefined;
    if (uploadedZip && uploadedZip.length > 25 * 1024 * 1024) throw new Error("插件 ZIP 不能超过 25 MiB");
    if (!source && !uploadedZip) throw new Error("缺少插件来源");
    const info = uploadedZip ? { isDirectory: () => false } : await stat(source);
    let staging = join(this.dir, `.install-${process.pid}-${++this.installSequence}-${randomUUID()}`);
    await mkdir(staging, { recursive: true });
    try {
      if (info.isDirectory()) {
        await copyDirectory(source, staging);
      } else if (uploadedZip || source.toLowerCase().endsWith(".zip")) {
        const archive = uploadedZip ?? await readFile(source);
        let declaredBytes = 0;
        const zip = unzipSync(new Uint8Array(archive), {
          filter: (file) => {
            if (file.name.length >= 500) return false;
            declaredBytes += file.originalSize;
            if (declaredBytes > 100 * 1024 * 1024) throw new Error("ZIP 解压后不能超过 100 MiB");
            return true;
          },
        });
        let fileCount = 0;
        for (const [name, data] of Object.entries(zip)) {
          if (data.length > 5 * 1024 * 1024) throw new Error(`插件文件过大：${name}`);
          const normalizedName = name.replaceAll("\\", "/");
          if (normalizedName.includes("\0") || normalizedName.startsWith("/") || normalizedName.split("/").includes("..")) {
            throw new Error(`ZIP 包含不安全路径：${name}`);
          }
          if (normalizedName.includes("__MACOSX") || normalizedName.split("/").some((part) => part.startsWith("."))) continue;
          if (++fileCount > 2000) throw new Error("ZIP 文件数量超过 2000");
          const target = resolve(staging, normalizedName);
          if (!isPathInside(staging, target)) {
            throw new Error(`ZIP 路径越界：${name} -> ${target}（暂存目录 ${staging}）`);
          }
          if (name.endsWith("/")) {
            await mkdir(target, { recursive: true });
          } else {
            await mkdir(join(target, ".."), { recursive: true });
            await writeFile(target, data);
          }
        }
        // Allow a single top-level folder produced by common ZIP tools.
        const entries = await readdir(staging, { withFileTypes: true });
        if (entries.length === 1 && entries[0].isDirectory()) {
          const nested = join(staging, entries[0].name);
          try {
            await readFile(join(nested, "package.json"));
            const flattened = `${staging}-flat`;
            await rename(nested, flattened);
            await rm(staging, { recursive: true, force: true });
            staging = flattened;
          } catch {
            // package.json is at the ZIP root; keep the current layout.
          }
        }
      } else {
        throw new Error("请选择插件目录或 .zip 包");
      }

      const manifest = await readAndValidateManifest(staging);
      const destination = join(this.dir, manifest.id);
      const previous = this.settings.plugins[manifest.id];
      const wasEnabled = Boolean(previous?.enabled);
      const preserveData = previous !== undefined && input.preserveData !== false;
      const nextEnabled = input.enable ?? (previous ? wasEnabled : false);
      if (destination !== staging) {
        await this.unload(manifest.id);
        const backup = `${destination}.backup-${randomUUID()}`;
        let movedPrevious = false;
        try {
          if (await pathExists(destination)) {
            await rename(destination, backup);
            movedPrevious = true;
          }
          if (movedPrevious && preserveData) {
            await rename(join(backup, "data"), join(staging, "data")).catch(() => undefined);
          }
          await rename(staging, destination);
          await rm(backup, { recursive: true, force: true });
        } catch (error) {
          if (movedPrevious) await rename(backup, destination).catch(() => undefined);
          throw error;
        }
      }
      this.manifests.set(manifest.id, manifest);
      this.settings.plugins[manifest.id] = {
        enabled: nextEnabled,
        source: input.sourcePath && info.isDirectory() ? "local" : "zip",
      };
      await this.saveSettings();
      if (nextEnabled) await this.activate(manifest.id);
      return this.get(manifest.id)!;
    } catch (error) {
      await rm(staging, { recursive: true, force: true });
      throw error;
    }
  }

  async setEnabled(id: string, enabled: boolean): Promise<PluginRecord> {
    await this.init();
    assertSafePluginId(id);
    if (!this.manifests.has(id)) throw new Error("插件未安装或清单无效");
    if (!enabled) {
      await this.unload(id);
      this.settings.plugins[id] = { ...this.settings.plugins[id], enabled: false };
    } else {
      await this.activate(id);
      this.settings.plugins[id] = { ...this.settings.plugins[id], enabled: true };
    }
    delete this.settings.plugins[id].error;
    await this.saveSettings();
    return this.get(id)!;
  }

  async uninstall(id: string): Promise<void> {
    await this.init();
    assertSafePluginId(id);
    await this.unload(id);
    await rm(join(this.dir, id), { recursive: true, force: true });
    this.manifests.delete(id);
    delete this.settings.plugins[id];
    await this.saveSettings();
  }

  get(id: string): PluginRecord | undefined {
    return this.list().find((plugin) => plugin.manifest.id === id);
  }

  async getAgentContribution(): Promise<PluginAgentContribution> {
    await this.init();
    const tools: Tool[] = [];
    const middleware: AgentMiddleware[] = [];
    const promptSections: string[] = [];
    for (const loaded of this.loaded.values()) {
      tools.push(...loaded.contribution.tools);
      middleware.push(...loaded.contribution.middleware);
      promptSections.push(...loaded.contribution.promptSections);
    }
    return { tools, middleware, promptSections };
  }

  async resolveView(ref: string): Promise<{
    file: string;
    plugin: PluginRecord;
    view: PluginViewContribution;
    ref: string;
    csp: string;
  }> {
    await this.init();
    const parsed = parsePluginViewRef(ref);
    for (const plugin of this.list()) {
      if (parsed.pluginId && plugin.manifest.id !== parsed.pluginId) continue;
      const view = plugin.manifest.contributes?.views?.find((item) => item.id === parsed.viewId);
      if (!view || !plugin.enabled) continue;
      const file = await resolvePluginFile(plugin.directory, view.entry);
      const source = await readFile(file, "utf8");
      if (/<script[^>]+src=/i.test(source) || /https?:\/\//i.test(source)) {
        throw new Error("界面插件入口不能引用远程脚本或远程资源");
      }
      return {
        file,
        plugin,
        view,
        ref: pluginViewRef(plugin.manifest.id, view.id),
        csp: "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; font-src data:",
      };
    }
    throw new Error("插件视图不存在或未启用");
  }

  async getViewHtml(ref: string): Promise<string> {
    const view = await this.resolveView(ref);
    const source = await readFile(view.file, "utf8");
    const bridgeScript = `<script>(() => {
      const pending = new Map();
      window.addEventListener('message', (event) => {
        if (event.source !== window.parent) return;
        const data = event.data;
        if (!data || data.type !== 'plugin.bridge.response') return;
        const waiter = pending.get(data.id);
        if (!waiter) return;
        pending.delete(data.id);
        waiter(data.response);
      });
      window.sePlugin = {
        request(request) {
          return new Promise((resolve) => {
            pending.set(request.id, resolve);
            parent.postMessage({ type: 'plugin.bridge.request', viewId: ${JSON.stringify(view.ref)}, request }, '*');
          });
        }
      };
      parent.postMessage({ type: 'plugin.ready', viewId: ${JSON.stringify(view.ref)} }, '*');
    })();</script>`;
    return source.replace(/<\/head>/i, `${bridgeScript}</head>`);
  }

  private async activate(id: string): Promise<void> {
    const manifest = this.manifests.get(id);
    if (!manifest) throw new Error("插件清单无效");
    if (!manifest.main) {
      this.settings.plugins[id] = { ...this.settings.plugins[id], enabled: true };
      return;
    }
    const contribution: PluginAgentContribution = { tools: [], middleware: [], promptSections: [] };
    const api: PluginHostApi = {
      manifest,
      dataDir: join(this.dir, id, "data"),
      registerTool: (tool) => {
        if (!manifest.permissions.includes("agent:tools")) throw new Error("缺少 agent:tools 权限");
        contribution.tools.push(wrapPluginTool(tool));
      },
      registerMiddleware: (middleware) => {
        if (!manifest.permissions.includes("agent:middleware")) {
          throw new Error("缺少 agent:middleware 权限");
        }
        contribution.middleware.push(middleware);
      },
      appendSystemPrompt: (section) => {
        if (!manifest.permissions.includes("agent:prompt")) throw new Error("缺少 agent:prompt 权限");
        if (typeof section !== "string" || section.length > 12_000) throw new Error("提示片段过长");
        contribution.promptSections.push(section);
      },
      log: (message, detail) => console.info(`[plugin:${id}] ${message}`, detail ?? ""),
    };
    await mkdir(api.dataDir, { recursive: true });
    try {
      const entry = await resolvePluginFile(join(this.dir, id), manifest.main);
      const module = (await import(`${pathToFileURL(entry).href}?v=${randomUUID()}`)) as PluginModule;
      const activate = module.activate ?? module.apply;
      await activate?.(api);
      const toolNames = new Set<string>();
      for (const tool of contribution.tools) {
        if (!tool || typeof tool.name !== "string" || !/^[a-zA-Z0-9_.-]{1,80}$/.test(tool.name)) {
          throw new Error("注册的工具名称无效");
        }
        if (toolNames.has(tool.name)) throw new Error(`插件内工具重名：${tool.name}`);
        if (["get_current_time", "task_status", "task_wait"].includes(tool.name)) {
          throw new Error(`工具名与宿主内置工具冲突：${tool.name}`);
        }
        for (const other of this.loaded.values()) {
          if (other.contribution.tools.some((item) => item.name === tool.name)) {
            throw new Error(`工具名与已启用插件冲突：${tool.name}`);
          }
        }
        toolNames.add(tool.name);
      }
      this.loaded.set(id, { id, module, contribution, deactivate: module.deactivate });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.settings.plugins[id] = { ...this.settings.plugins[id], enabled: false, error: message };
      await this.saveSettings();
      throw new Error(`插件 ${id} 加载失败：${message}`);
    }
  }

  private async unload(id: string): Promise<void> {
    const loaded = this.loaded.get(id);
    if (!loaded) return;
    try {
      await loaded.deactivate?.();
    } finally {
      this.loaded.delete(id);
    }
  }

  async dispose(): Promise<void> {
    for (const id of [...this.loaded.keys()]) {
      try {
        await this.unload(id);
      } catch (error) {
        console.error(`[plugin:${id}] deactivate failed:`, error);
      }
    }
  }

  private async saveSettings(): Promise<void> {
    const temporary = `${this.settingsFile}.tmp`;
    await writeFile(temporary, JSON.stringify(this.settings, null, 2), { mode: 0o600 });
    await rename(temporary, this.settingsFile);
  }
}

function wrapPluginTool(tool: Tool): Tool {
  let validate: ((args: unknown) => unknown) | undefined;
  try {
    const schema = fromJSONSchema(tool.parameters as Parameters<typeof fromJSONSchema>[0]);
    validate = (args) => schema.parse(args);
  } catch {
    // Some provider-specific JSON Schema features cannot be converted. Keep
    // the original schema for the model and pass arguments through unchanged.
  }
  return {
    ...tool,
    // 非 async 直通：插件工具可能是流式（返回 AsyncGenerator），await/async 包装
    // 会把生成器裹进 Promise，破坏 Tool 接口的联合返回类型。
    execute(rawArgs: Record<string, unknown>, context: ToolContext) {
      const args = validate ? validate(rawArgs) as Record<string, unknown> : rawArgs;
      return tool.execute(args, context) as Promise<ToolOutput> | AsyncGenerator<ToolStreamChunk, void, unknown>;
    },
  };
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function copyDirectory(source: string, destination: string): Promise<void> {
  const entries = await readdir(source, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name.startsWith(".git")) continue;
    const from = join(source, entry.name);
    const to = join(destination, entry.name);
    if (entry.isDirectory()) {
      await mkdir(to, { recursive: true });
      await copyDirectory(from, to);
    } else if (entry.isFile()) {
      await mkdir(join(to, ".."), { recursive: true });
      await writeFile(to, await readFile(from));
    }
  }
}
