import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { WorkspaceService } from "../src/main/workspace/fs-service.js";
import { LspManager } from "../src/main/workspace/lsp-manager.js";
import { discoverServers, languageIdForPath } from "../src/main/workspace/lsp-servers.js";
import { relativePath, symbolKindName, toLspPosition } from "../src/main/workspace/lsp-client.js";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("LSP registry: bundled TypeScript server + language mapping + custom config", () => {
  const servers = discoverServers([]);
  const ts = servers.find((server) => server.id === "typescript");
  assert.ok(ts, "typescript-language-server should be bundled");
  assert.equal(ts?.bundled, true);
  assert.equal(languageIdForPath("src/a.tsx"), "typescriptreact");
  assert.equal(languageIdForPath("main.go"), "go");
  assert.equal(languageIdForPath("README.md"), "markdown");
  assert.equal(languageIdForPath("binary.bin"), null);

  const custom = discoverServers([
    { id: "mylang", command: "my-lang-server", languages: ["python"], args: ["--stdio"] },
  ]);
  assert.ok(custom.some((server) => server.id === "mylang" && server.command === "my-lang-server"));
});

test("LSP coordinates and formatting helpers", () => {
  assert.deepEqual(toLspPosition(1, 1), { line: 0, character: 0 });
  assert.deepEqual(toLspPosition(10, 5), { line: 9, character: 4 });
  assert.equal(relativePath("/repo", "/repo/src/a.ts"), "src/a.ts");
  assert.equal(symbolKindName(12), "Function");
});

test("TypeScript LSP end-to-end: symbols/definition/references/hover/diagnostics", { timeout: 90_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "lsp-test-"));
  const workspace = new WorkspaceService();
  workspace.open(root);
  const diagnosticsSeen: string[] = [];
  const lsp = new LspManager(join(root, "lsp-data"), workspace, {
    onDiagnostics: ({ diagnostics }) => {
      for (const diagnostic of diagnostics) diagnosticsSeen.push(`${diagnostic.path}:${diagnostic.line}:${diagnostic.message}`);
    },
  });

  t.after(async () => {
    await lsp.shutdownAll();
    await workspace.close();
    await rm(root, { recursive: true, force: true });
  });

  await writeFile(join(root, "package.json"), JSON.stringify({ name: "lsp-test", version: "1.0.0" }), "utf8");
  await writeFile(
    join(root, "math.ts"),
    "export function add(a: number, b: number): number {\n  return a + b;\n}\n\nexport const VERSION = 1;\n",
    "utf8",
  );
  await writeFile(
    join(root, "main.ts"),
    "import { add } from \"./math.js\";\n\nconst total: number = add(1, 2);\nconsole.log(total);\n",
    "utf8",
  );

  await lsp.setRoot(root);

  // 文档符号（语义级，含常量）
  const symbols = await lsp.documentSymbols("math.ts");
  assert.ok(symbols.some((symbol) => symbol.name === "add" && symbol.kind === "Function"));
  assert.ok(symbols.some((symbol) => symbol.name === "VERSION" && symbol.kind === "Constant"));

  // 定义：main.ts 第 3 行 add 调用 → math.ts
  const definitions = await lsp.definition("main.ts", 3, 23);
  assert.ok(definitions.some((location) => location.path === "math.ts" && location.line === 1));

  // 引用：add 的定义/导入/调用共 3 处
  const references = await lsp.references("math.ts", 1, 17);
  assert.ok(references.some((ref) => ref.path === "main.ts" && ref.line === 1));
  assert.ok(references.some((ref) => ref.path === "main.ts" && ref.line === 3));
  assert.ok(references.length >= 3);

  // hover：函数签名
  const hover = await lsp.hover("main.ts", 3, 23);
  assert.match(hover?.contents ?? "", /add\(a: number, b: number\): number/);

  // 工作区符号
  const workspaceSymbols = await lsp.workspaceSymbols("add", "ts");
  assert.ok(workspaceSymbols.some((symbol) => symbol.name === "add" && symbol.path === "math.ts"));

  // 诊断：写入类型错误，等待 publishDiagnostics
  await writeFile(join(root, "broken.ts"), "const n: number = \"oops\";\n", "utf8");
  await lsp.didChangeFile(join(root, "broken.ts"), "const n: number = \"oops\";\n");

  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (lsp.diagnostics("broken.ts").some((diagnostic) => diagnostic.severity === "error")) break;
    await delay(200);
  }
  const diagnostics = lsp.diagnostics("broken.ts");
  assert.ok(diagnostics.length > 0, "broken.ts should produce diagnostics");
  assert.ok(diagnostics.some((diagnostic) => /not assignable|string/i.test(diagnostic.message)));
  assert.ok(diagnosticsSeen.some((entry) => entry.startsWith("broken.ts:1:")));

  // 修复后错误清除（空诊断通知覆盖）
  await writeFile(join(root, "broken.ts"), "const n: number = 1;\n", "utf8");
  await lsp.didChangeFile(join(root, "broken.ts"), "const n: number = 1;\n");
  const clearDeadline = Date.now() + 15_000;
  while (Date.now() < clearDeadline && lsp.diagnostics("broken.ts").length > 0) await delay(200);
  assert.equal(lsp.diagnostics("broken.ts").length, 0, "fixed file should clear diagnostics");

  const statuses = lsp.statuses();
  const tsStatus = statuses.find((status) => status.id === "typescript");
  assert.equal(tsStatus?.state, "ready");
});
