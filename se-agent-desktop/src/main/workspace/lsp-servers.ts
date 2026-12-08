import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, join } from "node:path";

/**
 * 语言服务器注册表：
 * - TypeScript/JavaScript 由应用自带 typescript-language-server + typescript，开箱即用
 * - 其他语言优先使用用户在 <dataDir>/lsp-servers.json 的配置，其次探测本机已安装的
 *   主流服务器（pyright/gopls/rust-analyzer/jdtls/...），不重复造语言分析器
 */

export interface ServerDefinition {
  id: string;
  label: string;
  languages: string[];
  extensions: string[];
  command: string;
  args: string[];
  env?: Record<string, string>;
  /** 初始化选项（传给 initialize.initializationOptions） */
  initializationOptions?: unknown;
  /** 工作区设置（workspace/didChangeConfiguration） */
  settings?: unknown;
  /** 内置服务器（随应用打包） */
  bundled?: boolean;
}

export interface CustomServerConfig {
  id: string;
  label?: string;
  languages: string[];
  extensions?: string[];
  command: string;
  args?: string[];
  env?: Record<string, string>;
  initializationOptions?: unknown;
}

const require = createRequire(import.meta.url);

function resolveCli(pkg: string, fallbackRelative: string): string | null {
  try {
    return require.resolve(`${pkg}/${fallbackRelative}`);
  } catch {
    try {
      return require.resolve(pkg);
    } catch {
      return null;
    }
  }
}

/** 内置 TypeScript 服务器：用当前 Node/Electron 以子进程方式运行其 ESM CLI */
export function createTypeScriptDefinition(): ServerDefinition | null {
  const cli = resolveCli("typescript-language-server", "lib/cli.mjs");
  if (!cli) return null;
  const tsPath = (() => {
    try {
      return require.resolve("typescript/lib/tsserverlibrary.js");
    } catch {
      return undefined;
    }
  })();
  return {
    id: "typescript",
    label: "TypeScript Language Server",
    languages: ["typescript", "typescriptreact", "javascript", "javascriptreact"],
    extensions: [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"],
    command: process.execPath,
    args: [cli, "--stdio"],
    env: {
      // 让服务器使用应用自带的 typescript，而不是项目里可能缺失的版本
      ...(tsPath ? { TSSERVER_PATH: tsPath } : {}),
      ELECTRON_RUN_AS_NODE: "1",
    },
    initializationOptions: {
      ...(tsPath ? { tsserver: { path: tsPath } } : {}),
      preferences: { includeCompletionsForModuleExports: true },
    },
    bundled: true,
  };
}

interface ExternalSpec {
  id: string;
  label: string;
  languages: string[];
  extensions: string[];
  binaries: string[];
  args: string[];
}

const EXTERNAL_SERVERS: ExternalSpec[] = [
  {
    id: "python",
    label: "Pyright",
    languages: ["python"],
    extensions: [".py", ".pyi"],
    binaries: ["pyright-langserver", "basedpyright-langserver", "pylsp"],
    args: ["--stdio"],
  },
  {
    id: "go",
    label: "gopls",
    languages: ["go"],
    extensions: [".go"],
    binaries: ["gopls"],
    args: ["serve"],
  },
  {
    id: "rust",
    label: "rust-analyzer",
    languages: ["rust"],
    extensions: [".rs"],
    binaries: ["rust-analyzer"],
    args: [],
  },
  {
    id: "java",
    label: "Eclipse JDT LS",
    languages: ["java"],
    extensions: [".java"],
    binaries: ["jdtls"],
    args: [],
  },
  {
    id: "kotlin",
    label: "Kotlin Language Server",
    languages: ["kotlin"],
    extensions: [".kt", ".kts"],
    binaries: ["kotlin-language-server"],
    args: [],
  },
  {
    id: "csharp",
    label: "OmniSharp",
    languages: ["csharp"],
    extensions: [".cs"],
    binaries: ["omnisharp", "OmniSharp"],
    args: ["-lsp"],
  },
  {
    id: "cpp",
    label: "clangd",
    languages: ["c", "cpp"],
    extensions: [".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".hh"],
    binaries: ["clangd"],
    args: ["--background-index"],
  },
  {
    id: "json",
    label: "vscode-json-language-server",
    languages: ["json"],
    extensions: [".json", ".jsonc"],
    binaries: ["vscode-json-language-server"],
    args: ["--stdio"],
  },
  {
    id: "css",
    label: "vscode-css-language-server",
    languages: ["css", "scss", "less"],
    extensions: [".css", ".scss", ".less"],
    binaries: ["vscode-css-language-server"],
    args: ["--stdio"],
  },
  {
    id: "html",
    label: "vscode-html-language-server",
    languages: ["html"],
    extensions: [".html", ".htm"],
    binaries: ["vscode-html-language-server"],
    args: ["--stdio"],
  },
];

function findOnPath(binaries: string[]): string | null {
  const pathValue = process.env.PATH ?? "";
  const exts = process.platform === "win32" ? [".cmd", ".exe", ".bat", ""] : [""];
  for (const binary of binaries) {
    for (const dir of pathValue.split(delimiter)) {
      if (!dir) continue;
      for (const ext of exts) {
        const candidate = join(dir, binary + ext);
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  return null;
}

/** 合并内置 + 自动探测 + 用户自定义配置（自定义优先） */
export function discoverServers(custom: CustomServerConfig[] = []): ServerDefinition[] {
  const servers: ServerDefinition[] = [];
  const ts = createTypeScriptDefinition();
  if (ts) servers.push(ts);

  for (const spec of EXTERNAL_SERVERS) {
    const command = findOnPath(spec.binaries);
    if (!command) continue;
    servers.push({
      id: spec.id,
      label: spec.label,
      languages: spec.languages,
      extensions: spec.extensions,
      command,
      args: spec.args,
    });
  }

  for (const entry of custom) {
    if (!entry?.id || !entry.command || !Array.isArray(entry.languages)) continue;
    const extensions = entry.extensions ?? languagesToExtensions(entry.languages);
    const existing = servers.findIndex((server) => server.id === entry.id);
    const definition: ServerDefinition = {
      id: entry.id,
      label: entry.label ?? entry.id,
      languages: entry.languages,
      extensions,
      command: entry.command,
      args: entry.args ?? [],
      ...(entry.env ? { env: entry.env } : {}),
      ...(entry.initializationOptions ? { initializationOptions: entry.initializationOptions } : {}),
    };
    if (existing >= 0) servers[existing] = definition;
    else servers.push(definition);
  }

  return servers;
}

const LANGUAGE_EXTENSIONS: Record<string, string[]> = {
  typescript: [".ts", ".mts", ".cts"],
  typescriptreact: [".tsx"],
  javascript: [".js", ".mjs", ".cjs"],
  javascriptreact: [".jsx"],
  python: [".py", ".pyi"],
  go: [".go"],
  rust: [".rs"],
  java: [".java"],
  kotlin: [".kt", ".kts"],
  csharp: [".cs"],
  c: [".c", ".h"],
  cpp: [".cpp", ".cc", ".cxx", ".hpp", ".hh"],
  json: [".json", ".jsonc"],
  css: [".css", ".scss", ".less"],
  html: [".html", ".htm"],
  markdown: [".md"],
};

export function languageIdForPath(path: string): string | null {
  const lower = path.toLowerCase();
  for (const [language, extensions] of Object.entries(LANGUAGE_EXTENSIONS)) {
    if (extensions.some((ext) => lower.endsWith(ext))) {
      // .h 默认按 C++ 交给 clangd；纯 C 项目由服务器自行处理
      return language;
    }
  }
  return null;
}

function languagesToExtensions(languages: string[]): string[] {
  return [...new Set(languages.flatMap((language) => LANGUAGE_EXTENSIONS[language] ?? []))];
}

export function extensionsForLanguages(languages: string[]): string[] {
  return languagesToExtensions(languages);
}
