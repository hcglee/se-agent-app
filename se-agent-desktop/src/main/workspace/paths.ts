import { realpath } from "node:fs/promises";
import { isAbsolute, join, posix, relative, resolve, sep } from "node:path";

/**
 * 工作区路径封禁与忽略规则。
 *
 * 所有文件工具的入口必须经过 resolveWithin：相对/绝对路径统一解析后确认
 * 仍位于 workspace root 之内（realpath 校验防符号链接逃逸），越界一律拒绝。
 */

/** 始终排除的目录名（v1 固定清单；后续按需读 .gitignore） */
const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "out",
  "build",
  ".next",
  ".nuxt",
  ".venv",
  "venv",
  "__pycache__",
  "coverage",
  ".cache",
  "target",
]);

const IGNORED_FILES = new Set([".DS_Store", "Thumbs.db"]);
const BINARY_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp",
  ".zip", ".gz", ".tar", ".bz2", ".7z", ".rar",
  ".woff", ".woff2", ".ttf", ".otf", ".eot",
  ".pdf", ".mp3", ".mp4", ".mov", ".avi", ".wav",
  ".exe", ".dll", ".so", ".dylib", ".bin", ".wasm",
  ".sqlite", ".db", ".class", ".jar", ".pyc", ".o", ".a",
]);

export function isIgnoredDir(name: string): boolean {
  return IGNORED_DIRS.has(name) || (name.startsWith(".") && name !== "." && isHiddenButCommon(name));
}

function isHiddenButCommon(name: string): boolean {
  // 保留常见配置目录/文件（.github、.vscode、.gitignore 等），排除其余隐藏目录
  const keep = new Set([".github", ".vscode", ".husky", ".idea"]);
  return !keep.has(name);
}

export function isIgnoredFile(name: string): boolean {
  return IGNORED_FILES.has(name);
}

export function isBinaryPath(path: string): boolean {
  return BINARY_EXTENSIONS.has(posix.extname(path).toLowerCase());
}

/**
 * 把用户提供的路径解析为工作区内绝对路径。
 * @throws 越界、绝对路径不属于工作区、工作区自身不存在时抛错
 */
export async function resolveWithin(root: string, userPath: string): Promise<string> {
  const abs = isAbsolute(userPath) ? resolve(userPath) : resolve(root, userPath);
  const rel = relative(root, abs);
  // rel === "" 表示目标就是工作区根本身（如 listDir(".")），合法
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`路径越出工作区：${userPath}`);
  }
  if (rel.split(sep).some((segment) => segment === "..")) {
    throw new Error(`路径越出工作区：${userPath}`);
  }
  // 符号链接逃逸检查：真实路径必须仍在 root 真实路径之下
  let existing = abs;
  for (let i = 0; i < 16; i++) {
    try {
      const real = await realpath(existing);
      const realRoot = await realpath(root);
      const realRel = relative(realRoot, real);
      if (realRel.startsWith("..") && realRel !== "") {
        throw new Error(`路径经符号链接越出工作区：${userPath}`);
      }
      return abs;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        const parent = resolve(existing, "..");
        if (parent === existing) throw new Error(`路径越出工作区：${userPath}`);
        existing = parent;
        continue;
      }
      throw error;
    }
  }
  throw new Error(`路径解析失败：${userPath}`);
}

export function toRelative(root: string, abs: string): string {
  const rel = relative(root, abs).split(sep).join("/");
  return rel || ".";
}

export function joinRelative(root: string, relPath: string): string {
  return join(root, relPath);
}

export function toPosix(p: string): string {
  return p.split(sep).join("/");
}
