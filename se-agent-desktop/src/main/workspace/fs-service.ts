import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { mkdir, readFile, readdir, rm, stat, writeFile as fsWrite } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import fastGlob from "fast-glob";
import { rgPath } from "@vscode/ripgrep";
import type { FileDiff, FileNode, WorkspaceInfo } from "../../shared/types.js";
import { buildFileDiff } from "./diff.js";
import { isBinaryPath, isIgnoredDir, isIgnoredFile, resolveWithin, toPosix, toRelative } from "./paths.js";

/**
 * 工作区文件服务：所有文件工具的执行层。
 * - 路径全部经 resolveWithin 封禁在工作区根内（含符号链接逃逸检查）
 * - 每次被批准的写入/编辑都留存撤销快照（用户可在 UI“放弃本次修改”）
 * - glob 用 fast-glob；grep 用 @vscode/ripgrep 自带的 rg 二进制（跨平台、无需用户安装）
 * - 自研部分仅限：工作区监禁、撤销快照、行号读取与技术栈探测（应用特有策略）
 */

const READ_MAX_BYTES = 512 * 1024;
const GREP_MAX_RESULTS = 60;
const SNAPSHOT_CAP = 50;
const GLOB_RESULT_CAP = 200;

/** fast-glob 忽略目录（与 paths.ts 的策略一致，glob 专用） */
const GLOB_IGNORE = [
  "**/node_modules/**",
  "**/.git/**",
  "**/dist/**",
  "**/build/**",
  "**/out/**",
  "**/.next/**",
  "**/.nuxt/**",
  "**/.venv/**",
  "**/venv/**",
  "**/__pycache__/**",
  "**/coverage/**",
  "**/.cache/**",
  "**/target/**",
];

export interface EditSnapshot {
  id: string;
  path: string;
  /** null = 新建文件，撤销即删除 */
  previous: string | null;
}

export class WorkspaceService {
  private root: string | null = null;
  private info: WorkspaceInfo | null = null;
  private snapshots = new Map<string, EditSnapshot>();

  get current(): WorkspaceInfo | null {
    return this.info;
  }

  requireRoot(): string {
    if (!this.root) throw new Error("尚未打开工作区；请先在侧栏打开一个文件夹。");
    return this.root;
  }

  open(path: string): WorkspaceInfo {
    const abs = resolve(path);
    if (!existsSync(abs)) throw new Error(`目录不存在：${path}`);
    if (!statSync(abs).isDirectory()) throw new Error(`不是目录：${path}`);
    this.root = abs;
    this.snapshots.clear();
    this.info = {
      path: abs,
      name: abs.split(/[\\/]/).filter(Boolean).at(-1) ?? abs,
      stack: detectStack(abs),
      git: existsSync(join(abs, ".git")),
    };
    return this.info;
  }

  close(): WorkspaceInfo | null {
    const previous = this.info;
    this.root = null;
    this.info = null;
    this.snapshots.clear();
    return previous;
  }

  // ---------- 目录与文件读取 ----------

  async listDir(dirRel = "."): Promise<FileNode[]> {
    const root = this.requireRoot();
    const dirAbs = await resolveWithin(root, dirRel === "" ? "." : dirRel);
    const entries = await readdir(dirAbs, { withFileTypes: true });
    const nodes: FileNode[] = [];
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (isIgnoredDir(entry.name)) continue;
        nodes.push({ name: entry.name, path: `${toPosix(toRelative(root, join(dirAbs, entry.name)))}/`, kind: "dir" });
      } else if (entry.isFile()) {
        if (isIgnoredFile(entry.name)) continue;
        nodes.push({ name: entry.name, path: toPosix(toRelative(root, join(dirAbs, entry.name))), kind: "file" });
      }
    }
    nodes.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "dir" ? -1 : 1));
    return nodes;
  }

  async readFile(
    relPath: string,
    offsetLine?: number,
    limitLines?: number,
  ): Promise<{ content: string; truncated: boolean; totalLines: number }> {
    const root = this.requireRoot();
    const abs = await resolveWithin(root, relPath);
    if (isBinaryPath(relPath)) throw new Error(`二进制文件不支持文本读取：${relPath}`);
    const info = await stat(abs);
    if (info.size > READ_MAX_BYTES) {
      const buffer = await readFile(abs);
      return sliceLines(buffer.subarray(0, READ_MAX_BYTES).toString("utf8").split("\n"), offsetLine, limitLines, true);
    }
    return sliceLines((await readFile(abs, "utf8")).split("\n"), offsetLine, limitLines, false);
  }

  /** 原始文本读取（无行号前缀）：diff 预览与工具内部使用 */
  async readRaw(relPath: string): Promise<string | null> {
    const root = this.requireRoot();
    const abs = await resolveWithin(root, relPath);
    if (isBinaryPath(relPath)) return null;
    return readFile(abs, "utf8");
  }

  // ---------- 写入（含撤销快照） ----------

  /** 写入整文件。previous 为 null 表示新建。返回 diff 与撤销快照 id。 */
  async write(relPath: string, content: string): Promise<{ diff: FileDiff; editId: string }> {
    const root = this.requireRoot();
    const abs = await resolveWithin(root, relPath);
    const previous = existsSync(abs) ? await readFile(abs, "utf8") : null;
    await mkdir(dirname(abs), { recursive: true });
    await fsWrite(abs, content, "utf8");
    const editId = this.recordSnapshot(relPath, previous);
    return { diff: buildFileDiff(relPath, previous, content), editId };
  }

  /** 精确串替换编辑。replace_all=false 且命中多处时拒绝（要求更多上下文）。 */
  async edit(
    relPath: string,
    oldString: string,
    newString: string,
    replaceAll = false,
  ): Promise<{ diff: FileDiff; editId: string; occurrences: number }> {
    const root = this.requireRoot();
    const abs = await resolveWithin(root, relPath);
    if (!existsSync(abs)) throw new Error(`文件不存在：${relPath}`);
    if (oldString === newString) throw new Error("old_string 与 new_string 相同，无需修改");
    const current = await readFile(abs, "utf8");
    const occurrences = current.split(oldString).length - 1;
    if (occurrences === 0) throw new Error(`old_string 在 ${relPath} 中未找到；请先 read_file 获取准确内容再编辑`);
    if (occurrences > 1 && !replaceAll) {
      throw new Error(`old_string 命中 ${occurrences} 处；请扩充上下文使其唯一，或明确传 replace_all=true`);
    }
    const next = replaceAll ? current.split(oldString).join(newString) : current.replace(oldString, newString);
    await fsWrite(abs, next, "utf8");
    const editId = this.recordSnapshot(relPath, current);
    return { diff: buildFileDiff(relPath, current, next), editId, occurrences: replaceAll ? occurrences : 1 };
  }

  /** 撤销一次已批准的写入/编辑（UI“放弃”按钮） */
  async restore(editId: string): Promise<{ ok: boolean; message: string }> {
    const snapshot = this.snapshots.get(editId);
    if (!snapshot) return { ok: false, message: "快照不存在或已过期（超过保留数量）" };
    const root = this.requireRoot();
    const abs = await resolveWithin(root, snapshot.path);
    if (snapshot.previous === null) {
      await rm(abs, { force: true });
      this.snapshots.delete(editId);
      return { ok: true, message: `已删除新建文件 ${snapshot.path}` };
    }
    await fsWrite(abs, snapshot.previous, "utf8");
    this.snapshots.delete(editId);
    return { ok: true, message: `已还原 ${snapshot.path} 到修改前内容` };
  }

  private recordSnapshot(relPath: string, previous: string | null): string {
    const id = `edit-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    this.snapshots.set(id, { id, path: relPath, previous });
    if (this.snapshots.size > SNAPSHOT_CAP) {
      const oldest = this.snapshots.keys().next().value;
      if (oldest !== undefined) this.snapshots.delete(oldest);
    }
    return id;
  }

  // ---------- glob / grep ----------

  async glob(pattern: string, baseRel = "."): Promise<string[]> {
    const root = this.requireRoot();
    const baseAbs = await resolveWithin(root, baseRel);
    const matches = await fastGlob(pattern, {
      cwd: baseAbs,
      dot: false,
      onlyFiles: true,
      unique: true,
      followSymbolicLinks: false,
      ignore: GLOB_IGNORE,
      deep: 20,
      suppressErrors: true,
    });
    return matches
      .map((match) => toPosix(toRelative(root, join(baseAbs, match))))
      .sort()
      .slice(0, GLOB_RESULT_CAP);
  }

  /** grep：内置 ripgrep（正则、忽略 .gitignore、速度快），返回 "path:line: text" 列表 */
  async grep(pattern: string, globFilter?: string): Promise<{ matches: string[]; usedRipgrep: boolean }> {
    const root = this.requireRoot();
    const args = [
      "-n",
      "--no-heading",
      "--smart-case",
      "--max-count",
      "5",
      "--max-columns",
      "300",
      "-m",
      String(GREP_MAX_RESULTS),
      "-e",
      pattern,
    ];
    if (globFilter) args.push("-g", globFilter);
    const result = await execCapture(ripgrepPath(), [...args, "."], root, 20_000);
    if (result.code === 0 || result.code === 1) {
      return {
        matches: result.stdout.split("\n").filter(Boolean).slice(0, GREP_MAX_RESULTS),
        usedRipgrep: true,
      };
    }
    throw new Error(`搜索失败（正则非法或 rg 不可用）：${(result.stderr || result.stdout).slice(0, 400)}`);
  }

  snapshotCount(): number {
    return this.snapshots.size;
  }
}

// ---------- 内部工具 ----------

function sliceLines(
  lines: string[],
  offsetLine: number | undefined,
  limitLines: number | undefined,
  truncatedBySize: boolean,
) {
  const start = Math.max(0, (offsetLine ?? 1) - 1);
  const limit = Math.min(limitLines ?? 800, 2000);
  const slice = lines.slice(start, start + limit);
  return {
    content: slice.map((line, index) => `${start + index + 1}| ${line}`).join("\n"),
    truncated: truncatedBySize || start + slice.length < lines.length,
    totalLines: lines.length,
  };
}

let cachedRgPath: string | null = null;
function ripgrepPath(): string {
  if (cachedRgPath) return cachedRgPath;
  // electron-builder 会把 rg 二进制 unpack 到 app.asar.unpacked；运行时修正路径
  cachedRgPath = rgPath.replace("app.asar", "app.asar.unpacked");
  return cachedRgPath;
}

export function execCapture(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise) => {
    const child = spawn(command, args, { cwd, timeout: timeoutMs, killSignal: "SIGKILL" });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk) => {
      if (stdout.length < 512 * 1024) stdout += String(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      if (stderr.length < 256 * 1024) stderr += String(chunk);
    });
    child.on("close", (code) => resolvePromise({ code: code ?? -1, stdout, stderr }));
    child.on("error", (error) => resolvePromise({ code: -1, stdout, stderr: String(error) }));
  });
}

function detectStack(root: string): string[] {
  const stack: string[] = [];
  if (existsSync(join(root, "package.json"))) stack.push("node");
  if (existsSync(join(root, "tsconfig.json"))) stack.push("typescript");
  if (existsSync(join(root, "pyproject.toml")) || existsSync(join(root, "requirements.txt"))) stack.push("python");
  if (existsSync(join(root, "go.mod"))) stack.push("go");
  if (existsSync(join(root, "Cargo.toml"))) stack.push("rust");
  if (existsSync(join(root, "pom.xml")) || existsSync(join(root, "build.gradle"))) stack.push("java");
  return stack;
}
