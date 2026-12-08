import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import type { WorkspaceService } from "./fs-service.js";
import { execCapture } from "./fs-service.js";

/**
 * 命令执行与 git 服务。
 *
 * 安全模型（对标 Claude Code / Trae 的命令审批）：
 * - 所有命令执行前经 ctx.suspend 挂起等待用户批准（工具层负责，本服务只管执行）
 * - 静态黑名单拦截明显破坏性命令（rm -rf 根目录、sudo、磁盘/关机类）
 * - 超时（默认 120s，上限 600s）+ 输出上限 + 工作区内 cwd
 */

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
const OUTPUT_CAP = 160 * 1024;

const BLOCKED_PATTERNS: RegExp[] = [
  /\brm\s+(-[a-z-]*\s+)*-?[rf]{2,}[a-z-]*\s+(\/|~|\$HOME)(\s|$)/i, // rm -rf / 或 ~
  /\brm\s+-[a-z]*r[a-z]*f?\s+\/(\s|$)/,
  /(^|\s)sudo(\s|$)/,
  /mkfs(\.|\s|$)/,
  /dd\s+if=/,
  /:\(\)\{.*\};:/, // fork bomb
  /(^|\s)(shutdown|reboot|poweroff|halt)(\s|$)/,
  /\bchmod\s+-R?\s*777\s+\//,
  /curl[^|]*\|\s*(sudo\s+)?(ba)?sh/i,
  /wget[^|]*\|\s*(sudo\s+)?(ba)?sh/i,
];

export interface CommandResult {
  command: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  truncated: boolean;
}

/** 流式命令句柄：next() 逐块取增量（null = 结束），done 取最终结果 */
export interface CommandStream {
  done: Promise<CommandResult>;
  next(): Promise<string | null>;
}

export function isCommandBlocked(command: string): string | null {
  for (const pattern of BLOCKED_PATTERNS) {
    if (pattern.test(command)) return `命令命中禁止规则（破坏性操作保护）：${command}`;
  }
  return null;
}

export function startCommand(
  workspace: WorkspaceService,
  command: string,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): CommandStream {
  const root = workspace.requireRoot();
  const cappedTimeout = Math.min(Math.max(timeoutMs, 1_000), MAX_TIMEOUT_MS);
  const shell = process.platform === "win32" ? "cmd.exe" : "/bin/bash";
  const started = Date.now();
  const queue: string[] = [];
  let finished = false;
  let truncated = false;
  let output = "";
  let notify: (() => void) | null = null;
  const wake = () => notify?.();
  const append = (chunk: string) => {
    if (output.length >= OUTPUT_CAP) {
      truncated = true;
      return;
    }
    const delta = chunk.length > OUTPUT_CAP - output.length ? chunk.slice(0, OUTPUT_CAP - output.length) : chunk;
    output += delta;
    if (delta) queue.push(delta);
    wake();
    if (output.length >= OUTPUT_CAP) truncated = true;
  };

  const done = new Promise<CommandResult>((resolvePromise) => {
    let stdoutAll = "";
    let stderrAll = "";
    const child = spawn(command, {
      cwd: root,
      shell,
      timeout: cappedTimeout,
      killSignal: "SIGKILL",
      env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0", GIT_PAGER: "cat", PAGER: "cat" },
    });
    child.stdout?.on("data", (chunk) => {
      stdoutAll += String(chunk);
      append(String(chunk));
    });
    child.stderr?.on("data", (chunk) => {
      stderrAll += String(chunk);
      append(String(chunk));
    });
    const finish = (code: number | null, error?: string) => {
      finished = true;
      wake();
      resolvePromise({
        command,
        exitCode: code ?? -1,
        stdout: stdoutAll,
        stderr: error ?? "",
        durationMs: Date.now() - started,
        truncated,
      });
    };
    child.on("close", (code) => finish(code));
    child.on("error", (error) => finish(-1, String(error)));
  });

  return {
    done,
    async next(): Promise<string | null> {
      for (;;) {
        if (queue.length) return queue.shift() ?? null;
        if (finished) return null;
        await new Promise<void>((resolveWait) => {
          notify = resolveWait;
        });
        notify = null;
      }
    },
  };
}

export async function runCommand(
  workspace: WorkspaceService,
  command: string,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  onDelta?: (delta: string) => void,
): Promise<CommandResult> {
  const stream = startCommand(workspace, command, timeoutMs);
  const drain = (async () => {
    for (;;) {
      const chunk = await stream.next();
      if (chunk === null) break;
      onDelta?.(chunk);
    }
  })();
  const result = await stream.done;
  await drain;
  return result;
}

// ---------- git（只读 + 受审批的提交） ----------

export async function gitStatus(workspace: WorkspaceService): Promise<string> {
  const result = await execCapture("git", ["status", "--porcelain", "-b"], workspace.requireRoot(), 15_000);
  if (result.code !== 0) throw new Error(`git status 失败：${result.stderr.slice(0, 400) || `退出码 ${result.code}`}`);
  return result.stdout.trim() || "工作区干净，没有未提交变更。";
}

export async function gitDiff(workspace: WorkspaceService, staged = false): Promise<string> {
  const args = ["diff", "--stat", ...(staged ? ["--staged"] : []), "--", "."];
  const result = await execCapture("git", args, workspace.requireRoot(), 15_000);
  if (result.code !== 0) throw new Error(`git diff 失败：${result.stderr.slice(0, 400)}`);
  return result.stdout.trim() || "没有差异。";
}

export async function gitLog(workspace: WorkspaceService, count = 10): Promise<string> {
  const result = await execCapture("git", ["log", "-n", String(count), "--oneline"], workspace.requireRoot(), 15_000);
  if (result.code !== 0) throw new Error(`git log 失败：${result.stderr.slice(0, 400)}`);
  return result.stdout.trim() || "还没有提交记录。";
}

export async function gitCommit(workspace: WorkspaceService, message: string, addAll: boolean): Promise<string> {
  const root = workspace.requireRoot();
  if (!existsSync(`${root}/.git`)) throw new Error("当前工作区不是 git 仓库");
  if (addAll) {
    const add = await execCapture("git", ["add", "-A"], root, 30_000);
    if (add.code !== 0) throw new Error(`git add 失败：${add.stderr.slice(0, 400)}`);
  }
  const commit = await execCapture("git", ["commit", "-m", message], root, 30_000);
  if (commit.code !== 0) throw new Error(`git commit 失败：${(commit.stderr || commit.stdout).slice(0, 400)}`);
  const hash = await execCapture("git", ["rev-parse", "--short", "HEAD"], root, 10_000);
  return `已提交 ${hash.stdout.trim()}: ${message}`;
}
