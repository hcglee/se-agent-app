import { readFile, stat } from "node:fs/promises";
import { extname } from "node:path";
import type { WorkspaceService } from "./fs-service.js";
import { isBinaryPath } from "./paths.js";

/**
 * 符号索引（LSP-lite）：零依赖的代码符号提取与检索。
 *
 * 设计对位：Claude Code / Trae 依赖语言服务获得精确符号；桌面端 v1 内置
 * 跨语言符号提取（正则模式表，覆盖 ts/tsx/js/pyx/go/rs 等高频语言）+
 * mtime 缓存 + ripgrep 引用检索。接口按 SymbolProvider 抽象，后续可无缝
 * 换成真实 LSP 客户端（typescript-language-server / pyright 等）而不动工具层。
 */

export interface CodeSymbol {
  name: string;
  kind: "function" | "class" | "method" | "interface" | "type" | "struct" | "const" | "field" | "section";
  line: number;
}

export interface SymbolProvider {
  fileSymbols(absPath: string): Promise<CodeSymbol[]>;
  searchSymbols(query: string, limit?: number): Promise<Array<CodeSymbol & { path: string }>>;
  findReferences(name: string, limit?: number): Promise<string[]>;
}

interface LangRule {
  exts: Set<string>;
  patterns: RegExp[];
}

const LANG_RULES: LangRule[] = [
  {
    exts: new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]),
    patterns: [
      /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+(\w+)/,
      /^\s*(?:export\s+)?(?:abstract\s+)?class\s+(\w+)/,
      /^\s*(?:export\s+)?interface\s+(\w+)/,
      /^\s*(?:export\s+)?type\s+(\w+)\s*[=<]/,
      /^\s*(?:export\s+)?(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s*)?\(/,
      /^\s*(?:export\s+)?(?:const|let|var)\s+(\w+)\s*=\s*\w+/,
      /^\s{2,}(?:public|private|protected|static|readonly|async|\s)*(\w+)\s*\([^)]*\)\s*\{/,
    ],
  },
  {
    exts: new Set([".py"]),
    patterns: [
      /^\s*(?:async\s+)?def\s+(\w+)/,
      /^\s*class\s+(\w+)/,
    ],
  },
  {
    exts: new Set([".go"]),
    patterns: [
      /^\s*func\s+(?:\([^)]*\)\s*)?(\w+)/,
      /^\s*type\s+(\w+)\s+(?:struct|interface)/,
      /^\s*var\s+(\w+)/,
    ],
  },
  {
    exts: new Set([".rs"]),
    patterns: [
      /^\s*(?:pub\s+)?(?:async\s+)?fn\s+(\w+)/,
      /^\s*(?:pub\s+)?(?:struct|enum|trait)\s+(\w+)/,
      /^\s*impl(?:<[^>]*>)?\s+(\w+)/,
    ],
  },
  {
    exts: new Set([".java", ".kt", ".cs"]),
    patterns: [
      /^\s*(?:public|private|protected)?\s*(?:static\s+)?(?:final\s+)?class\s+(\w+)/,
      /^\s*(?:public|private|protected)\s+\w+[\w<>\[\],\s]*\s+(\w+)\s*\([^)]*\)/,
      /^\s*(?:public|private|protected)\s+(?:static\s+)?final?\s*\w+\s+(\w+)\s*[=;]/,
    ],
  },
  {
    exts: new Set([".c", ".h", ".cc", ".cpp", ".hpp"]),
    patterns: [
      /^\s*(?:[\w:*]+\s+)+\*?(\w+)\s*\([^;]*\)\s*\{?/,
      /^\s*(?:class|struct)\s+(\w+)/,
    ],
  },
  {
    exts: new Set([".md"]),
    patterns: [/^\s*#{1,6}\s+(.+)/],
  },
];

function classify(kindHint: number, ext: string): CodeSymbol["kind"] {
  if (ext === ".md") return "section";
  const tsLike = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"];
  if (tsLike.includes(ext)) {
    return (["function", "class", "interface", "type", "const", "const", "method"] as const)[kindHint] ?? "function";
  }
  if (ext === ".py") return kindHint === 0 ? "function" : "class";
  if (ext === ".go") return kindHint === 0 ? "function" : kindHint === 1 ? "struct" : "const";
  if (ext === ".rs") return kindHint === 1 ? "struct" : kindHint === 2 ? "class" : "function";
  if (ext === ".md") return "section";
  return kindHint === 0 ? "class" : "function";
}

interface CacheEntry {
  mtimeMs: number;
  symbols: CodeSymbol[];
}

const FILE_CAP = 4000;
const MAX_FILE_BYTES = 512 * 1024;

export class SymbolIndex implements SymbolProvider {
  private cache = new Map<string, CacheEntry>();
  private scanned = false;

  constructor(private readonly workspace: WorkspaceService) {}

  reset(): void {
    this.cache.clear();
    this.scanned = false;
  }

  async fileSymbols(relPath: string): Promise<CodeSymbol[]> {
    const root = this.workspace.requireRoot();
    const abs = root + (relPath.startsWith("/") ? relPath : `/${relPath}`);
    const info = await stat(abs).catch(() => null);
    if (!info) throw new Error(`文件不存在：${relPath}`);
    const cached = this.cache.get(relPath);
    if (cached && cached.mtimeMs === info.mtimeMs) return cached.symbols;
    const symbols = await extractSymbols(abs, relPath);
    if (this.cache.size >= FILE_CAP) this.cache.clear();
    this.cache.set(relPath, { mtimeMs: info.mtimeMs, symbols });
    return symbols;
  }

  async searchSymbols(query: string, limit = 30): Promise<Array<CodeSymbol & { path: string }>> {
    const root = this.workspace.requireRoot();
    await this.ensureScanned(root);
    const needle = query.toLowerCase();
    const hits: Array<CodeSymbol & { path: string }> = [];
    for (const [path, entry] of this.cache) {
      for (const symbol of entry.symbols) {
        if (symbol.name.toLowerCase().includes(needle)) {
          hits.push({ ...symbol, path });
          if (hits.length >= limit) return hits;
        }
      }
    }
    return hits;
  }

  /** 引用检索：词边界 grep（复用文件服务的 ripgrep/回退扫描） */
  async findReferences(name: string, limit = 40): Promise<string[]> {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const { matches } = await this.workspace.grep(`\\b${escaped}\\b`);
    return matches.slice(0, limit);
  }

  private async ensureScanned(root: string): Promise<void> {
    if (this.scanned) return;
    this.scanned = true;
    const extensions = ["ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "go", "rs"];
    const codeFiles: string[] = [];
    for (const ext of extensions) {
      codeFiles.push(...(await this.workspace.glob(`**/*.${ext}`)));
    }
    for (const rel of codeFiles) {
      const abs = `${root}/${rel}`;
      const info = await stat(abs).catch(() => null);
      if (!info || info.size > MAX_FILE_BYTES) continue;
      this.cache.set(rel, { mtimeMs: info.mtimeMs, symbols: await extractSymbols(abs, rel) });
    }
  }
}

async function extractSymbols(absPath: string, relPath: string): Promise<CodeSymbol[]> {
  const ext = extname(relPath).toLowerCase();
  const rule = LANG_RULES.find((candidate) => candidate.exts.has(ext));
  if (!rule || isBinaryPath(relPath)) return [];
  const text = await readFile(absPath, "utf8").catch(() => "");
  if (text.includes("\0")) return [];
  const symbols: CodeSymbol[] = [];
  for (const [index, line] of text.split("\n").entries()) {
    for (const [patternIndex, pattern] of rule.patterns.entries()) {
      const match = line.match(pattern);
      if (match?.[1]) {
        symbols.push({ name: match[1].slice(0, 120), kind: classify(patternIndex, ext), line: index + 1 });
        break;
      }
    }
  }
  return symbols;
}
