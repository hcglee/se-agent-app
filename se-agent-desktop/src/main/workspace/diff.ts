import { structuredPatch } from "diff";
import type { DiffLine, FileDiff } from "../../shared/types.js";

/**
 * 统一 diff 适配层：行级 LCS / hunk 计算交给开源 `diff`（jsdiff），
 * 本文件只负责把 structuredPatch 转成桌面端 DTO（带行号、hunk 间隔与规模护栏）。
 * 应用特有部分仅为 DTO 形状与 UI 截断策略。
 */

const MAX_DIFF_LINES = 400;
const DEFAULT_CONTEXT = 3;

interface HunkLike {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: string[];
}

export function buildFileDiff(path: string, oldText: string | null, newText: string): FileDiff {
  const created = oldText === null;
  const patch = structuredPatch(
    "",
    "",
    oldText ?? "",
    newText,
    "",
    "",
    { context: DEFAULT_CONTEXT },
  ) as { hunks: HunkLike[] };

  const lines: DiffLine[] = [];
  let additions = 0;
  let deletions = 0;

  patch.hunks.forEach((hunk, hunkIndex) => {
    if (hunkIndex > 0 && lines.length) {
      lines.push({ type: "ctx", text: "⋯" });
    }
    let oldLine = hunk.oldStart;
    let newLine = hunk.newStart;
    for (const raw of hunk.lines) {
      const marker = raw[0] ?? " ";
      const text = raw.slice(1);
      // jsdiff 用 "\" 前缀标注「文件末尾无换行」，不属于代码行
      if (marker === "\\") continue;
      if (marker === "+") {
        additions++;
        lines.push({ type: "add", text, newLine: newLine++ });
      } else if (marker === "-") {
        deletions++;
        lines.push({ type: "del", text, oldLine: oldLine++ });
      } else {
        lines.push({ type: "ctx", text, oldLine: oldLine++, newLine: newLine++ });
      }
    }
  });

  const truncated = lines.length > MAX_DIFF_LINES;
  const visible = truncated ? lines.slice(0, MAX_DIFF_LINES) : lines;
  if (truncated) visible.push({ type: "ctx", text: "… diff 过长，已截断" });

  return {
    path,
    ...(created ? { created } : {}),
    additions,
    deletions,
    lines: visible,
    ...(truncated ? { truncated } : {}),
  };
}

/** 文本级 diff 摘要（喂给模型/日志） */
export function diffSummary(diff: FileDiff): string {
  const head = diff.created ? "新建文件" : `+${diff.additions} -${diff.deletions}`;
  return `${diff.path}（${head}${diff.truncated ? "，diff 已截断" : ""}）`;
}
