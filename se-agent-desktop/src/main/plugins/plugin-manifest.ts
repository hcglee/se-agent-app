import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  PLUGIN_API_VERSION,
  type PluginManifest,
  type PluginPermission,
} from "../../shared/plugin-types.js";

const ID_PATTERN = /^[a-z0-9][a-z0-9._-]{1,80}$/;
const SAFE_ENTRY = /^[a-zA-Z0-9._/-]+\.(?:js|mjs|cjs|html)$/;
const PERMISSIONS = new Set<PluginPermission>([
  "agent:tools",
  "agent:middleware",
  "agent:prompt",
  "conversations:read",
  "conversations:send",
]);

export async function readAndValidateManifest(directory: string): Promise<PluginManifest> {
  const file = join(directory, "package.json");
  const raw = JSON.parse(await readFile(file, "utf8")) as {
    name?: unknown;
    version?: unknown;
    description?: unknown;
    author?: unknown;
    main?: unknown;
    seAgent?: unknown;
  };
  const declared = raw.seAgent as Partial<PluginManifest> | undefined;
  if (!declared || typeof declared !== "object") {
    throw new Error("package.json 缺少 seAgent 插件清单");
  }
  const description = typeof declared.description === "string"
    ? declared.description
    : typeof raw.description === "string" ? raw.description : undefined;
  const npmAuthor = raw.author as string | { name?: unknown } | undefined;
  const author = typeof declared.author === "string"
    ? declared.author
    : typeof npmAuthor === "string"
      ? npmAuthor
      : npmAuthor && typeof npmAuthor === "object" && typeof npmAuthor.name === "string"
        ? npmAuthor.name
        : undefined;
  const id = declared.id ?? raw.name;
  if (typeof id !== "string" || !ID_PATTERN.test(id)) {
    throw new Error("插件 id 需为 2-81 位小写字母、数字、点、下划线或连字符");
  }
  if (declared.apiVersion !== PLUGIN_API_VERSION) {
    throw new Error(`不支持的插件 API 版本：${String(declared.apiVersion)}，当前为 ${PLUGIN_API_VERSION}`);
  }
  if (typeof raw.version !== "string" || !/^\d+\.\d+\.\d+/.test(raw.version)) {
    throw new Error("插件 version 需为语义化版本，例如 1.0.0");
  }
  if (typeof declared.name !== "string" || !declared.name.trim()) {
    throw new Error("seAgent.name 不能为空");
  }
  if (declared.main !== undefined && (typeof declared.main !== "string" || !SAFE_ENTRY.test(declared.main))) {
    throw new Error("seAgent.main 必须是包内 .js/.mjs/.cjs 文件");
  }
  if (!Array.isArray(declared.permissions)) throw new Error("seAgent.permissions 必须是数组");
  for (const permission of declared.permissions) {
    if (!PERMISSIONS.has(permission)) throw new Error(`未知插件权限：${String(permission)}`);
  }
  const views = declared.contributes?.views;
  if (views !== undefined) {
    if (!Array.isArray(views) || views.length > 12) throw new Error("views 必须是最多 12 项的数组");
    const ids = new Set<string>();
    for (const view of views) {
      if (!view || typeof view.id !== "string" || !/^[a-zA-Z0-9._-]{1,64}$/.test(view.id)) {
        throw new Error("视图 id 无效");
      }
      if (ids.has(view.id)) throw new Error(`视图 id 重复：${view.id}`);
      ids.add(view.id);
      if (typeof view.title !== "string" || !view.title.trim()) throw new Error("视图 title 不能为空");
      if (!SAFE_ENTRY.test(view.entry) || !view.entry.endsWith(".html")) {
        throw new Error(`视图 ${view.id} 的 entry 必须是包内 .html 文件`);
      }
    }
  }
  return {
    apiVersion: PLUGIN_API_VERSION,
    id,
    name: declared.name,
    version: raw.version,
    ...(description ? { description } : {}),
    ...(author ? { author } : {}),
    ...(declared.main ? { main: declared.main } : {}),
    permissions: [...new Set(declared.permissions)],
    ...(views?.length ? { contributes: { views } } : {}),
  };
}

export async function resolvePluginFile(directory: string, entry: string): Promise<string> {
  const root = await realpath(directory);
  const file = await realpath(resolve(root, entry));
  if (file !== root && !file.startsWith(`${root}${sep}`)) {
    throw new Error("插件入口不能越出插件目录");
  }
  return file;
}

export function assertSafePluginId(id: string): void {
  if (!ID_PATTERN.test(id)) throw new Error("无效插件 id");
}

export function isPathInside(parent: string, child: string): boolean {
  const path = relative(resolve(parent), resolve(child));
  return path === "" || (!path.startsWith("..") && !isAbsolute(path));
}
