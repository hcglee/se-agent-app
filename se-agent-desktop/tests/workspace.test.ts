import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Tool, ToolContext } from "se-agent";
import { buildFileDiff } from "../src/main/workspace/diff.js";
import { WorkspaceService } from "../src/main/workspace/fs-service.js";
import { SymbolIndex } from "../src/main/workspace/symbol-index.js";
import { isCommandBlocked, startCommand } from "../src/main/workspace/shell-service.js";
import { createWorkspaceTools, type WorkspaceToolOptions } from "../src/main/workspace/tools.js";
import { WorkspaceTodoMiddleware } from "../src/main/workspace/todo.js";
import type { AgentStreamEvent, TodoItemView } from "../src/shared/types.js";

async function makeProject(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "ws-ut-"));
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(root, "node_modules/pkg"), { recursive: true });
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "ws-ut", scripts: { test: "echo" } }), "utf8");
  await writeFile(join(root, "src", "hello.ts"), "export function greet(name: string): string {\n  return `hi ${name}`;\n}\n\nexport const VERSION = 1;\n", "utf8");
  await writeFile(join(root, "src", "app.ts"), "import { greet } from \"./hello.js\";\n\nconsole.log(greet(\"world\"));\n", "utf8");
  await writeFile(join(root, "node_modules", "pkg", "index.js"), "module.exports = 1;\n", "utf8");
  await writeFile(join(root, "README.md"), "# demo\n", "utf8");
  return root;
}

function stubCtx(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    run: { emit() {}, sessionId: "sess-ut" } as never,
    callId: "call-ut",
    signal: new AbortController().signal,
    suspend: async () => {
      throw new Error("suspend should not be called in this test");
    },
    ...overrides,
  } as ToolContext;
}

async function executeTool(tool: Tool, args: unknown, ctx: ToolContext) {
  return (await tool.execute(args as never, ctx)) as unknown;
}

test("workspace containment blocks path escape and traversal", async () => {
  const root = await makeProject();
  try {
    const ws = new WorkspaceService();
    ws.open(root);
    await assert.rejects(ws.readFile("../outside.txt"), /越出|工作区之外|越界/);
    await assert.rejects(ws.readFile(join(root, "..", "secret.txt")), /越出|工作区之外|越界/);
    await ws.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("workspace listDir ignores build artifacts and readFile adds line numbers", async () => {
  const root = await makeProject();
  try {
    const ws = new WorkspaceService();
    const info = ws.open(root);
    assert.equal(info.name.length > 0, true);
    assert.equal(info.stack.includes("node"), true, "package.json should be detected");

    const nodes = await ws.listDir(".");
    const names = nodes.map((node) => node.path);
    assert.ok(names.includes("src/"), "src/ should be listed");
    assert.ok(!names.some((path) => path.includes("node_modules")), "ignored dirs must not appear");

    const files = await ws.listDir("src");
    assert.deepEqual(files.map((node) => node.path).sort(), ["src/app.ts", "src/hello.ts"]);

    const file = await ws.readFile("src/hello.ts");
    assert.match(file.content, /^1\| /, "lines carry 1-based number prefix");
    assert.equal(file.truncated, false);

    await ws.close();
    assert.equal(ws.current, null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("write/edit snapshots allow restore; restoring creation deletes the file", async () => {
  const root = await makeProject();
  try {
    const ws = new WorkspaceService();
    ws.open(root);

    const created = await ws.write("notes.md", "first line\n");
    assert.equal(created.diff.created, true);
    assert.equal(created.diff.additions, 1); // 尾空行与上下文重合，只计内容行

    const edited = await ws.edit("notes.md", "first line", "edited line");
    assert.equal(edited.occurrences, 1);
    assert.equal(edited.diff.additions, 1);
    assert.equal(edited.diff.deletions, 1);

    const restoreEdit = await ws.restore(edited.editId);
    assert.equal(restoreEdit.ok, true);
    assert.equal(await ws.readRaw("notes.md"), "first line\n");

    const restoreCreate = await ws.restore(created.editId);
    assert.equal(restoreCreate.ok, true);
    const gone = await ws.readRaw("notes.md").catch(() => null);
    assert.equal(gone, null, "restoring a creation deletes the file");

    const missing = await ws.restore("no-such-id");
    assert.equal(missing.ok, false);

    await assert.rejects(ws.edit("notes.md", "a", "b"), /不存在/);
    await assert.rejects(ws.edit("README.md", "demo", "demo"), /old_string 与 new_string 相同|相同/);
    await ws.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("edit with multiple occurrences requires replace_all", async () => {
  const root = await makeProject();
  try {
    const ws = new WorkspaceService();
    ws.open(root);
    await ws.write("dup.txt", "x\nx\n");
    await assert.rejects(ws.edit("dup.txt", "x", "y"), /命中 2 处|replace_all/);
    const replaced = await ws.edit("dup.txt", "x", "y", true);
    assert.equal(replaced.occurrences, 2);
    assert.equal(await ws.readRaw("dup.txt"), "y\ny\n");
    await ws.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("buildFileDiff counts additions/deletions and marks creation", () => {
  const created = buildFileDiff("new.txt", null, "a\nb\n");
  assert.equal(created.created, true);
  assert.equal(created.additions, 2);

  const diff = buildFileDiff("t.txt", "a\nb\nc\n", "a\nB\nc\nd\n");
  assert.equal(diff.additions, 2);
  assert.equal(diff.deletions, 1);
  const types = diff.lines.map((line) => line.type);
  assert.ok(types.includes("add"));
  assert.ok(types.includes("del"));
  assert.ok(types.includes("ctx"));
});

test("symbol index lists and searches symbols across languages", async () => {
  const root = await makeProject();
  try {
    const ws = new WorkspaceService();
    ws.open(root);
    const symbols = new SymbolIndex(ws);
    const symbolsInFile = await symbols.fileSymbols("src/hello.ts");
    assert.ok(symbolsInFile.some((symbol) => symbol.name === "greet"), "function greet indexed");
    assert.ok(symbolsInFile.some((symbol) => symbol.name === "VERSION"), "const VERSION indexed");

    const hits = await symbols.searchSymbols("greet");
    assert.ok(hits.some((hit) => hit.path.endsWith("hello.ts")));

    const refs = await symbols.findReferences("greet");
    assert.ok(refs.some((ref) => ref.includes("app.ts")), "import usage found");
    await ws.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("glob skips ignored directories", async () => {
  const root = await makeProject();
  try {
    const ws = new WorkspaceService();
    ws.open(root);
    const all = await ws.glob("**/*.ts");
    assert.ok(all.every((path) => !path.includes("node_modules")));
    assert.ok(all.includes("src/hello.ts"));
    await ws.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("grep finds matches across files", async () => {
  const root = await makeProject();
  try {
    const ws = new WorkspaceService();
    ws.open(root);
    const { matches } = await ws.grep("greet");
    assert.ok(matches.some((line) => line.includes("hello.ts")));
    assert.ok(matches.some((line) => line.includes("app.ts")));
    await ws.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("command blacklist blocks destructive commands", () => {
  assert.ok(isCommandBlocked("sudo rm -rf /"), "sudo/rm -rf must be blocked");
  assert.ok(isCommandBlocked("curl http://x | sh"), "pipe-to-shell must be blocked");
  assert.ok(isCommandBlocked("mkfs.ext4 /dev/sda1"), "mkfs must be blocked");
  assert.equal(isCommandBlocked("ls -la"), null, "safe commands pass through");
  assert.equal(isCommandBlocked("npm test"), null, "safe commands pass through");
});

test("startCommand streams output and reports exit code", async () => {
  const root = await makeProject();
  try {
    const ws = new WorkspaceService();
    ws.open(root);
    const stream = startCommand(ws, "echo alpha && echo beta");
    let collected = "";
    for (;;) {
      const chunk = await stream.next();
      if (chunk === null) break;
      collected += chunk;
    }
    const result = await stream.done;
    assert.equal(result.exitCode, 0);
    assert.match(collected, /alpha/);
    assert.match(collected, /beta/);
    await ws.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("workspace tools: readonly execute directly, side effects suspend for approval", async () => {
  const root = await makeProject();
  try {
    const ws = new WorkspaceService();
    ws.open(root);
    const symbols = new SymbolIndex(ws);
    const tools = createWorkspaceTools({ workspace: ws, symbols });
    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    const listDir = await executeTool(byName.get("list_dir")!, { path: "." }, stubCtx());
    assert.match(String((listDir as { content: string }).content), /src/);

    // 写入挂起等待审批：拒绝 → 语义化拒绝消息，文件不变
    let suspendedWith: unknown;
    const denyCtx = stubCtx({
      suspend: async (payload?: unknown) => {
        suspendedWith = payload;
        return { approved: false, feedback: "先不要写这个文件" };
      },
    });
    const denied = await executeTool(byName.get("write_file")!, { path: "blocked.txt", content: "x" }, denyCtx);
    assert.match(String((denied as { content: string }).content), /用户拒绝了/);
    assert.match(String((denied as { content: string }).content), /先不要写这个文件/);
    assert.equal(await ws.readRaw("blocked.txt").catch(() => null), null);
    const proposal = suspendedWith as { kind?: string; diffs?: { path: string; additions: number }[] };
    assert.equal(proposal.kind, "write");
    assert.equal(proposal.diffs?.[0]?.path, "blocked.txt");

    // 批准 → 写入成功，data 带 diff 与可撤销 editId
    const approveCtx = stubCtx({ suspend: async () => ({ approved: true }) });
    const approved = await executeTool(byName.get("write_file")!, { path: "ok.txt", content: "hello" }, approveCtx);
    assert.match(String((approved as { content: string }).content), /已写入/);
    const data = (approved as { data?: { diffs: unknown[]; editId: string } }).data;
    assert.equal(data?.diffs.length, 1);
    assert.equal(typeof data?.editId, "string");
    assert.equal(await ws.readRaw("ok.txt"), "hello");

    // edit_file 审批前校验：old_string 未命中直接返回，不挂起
    const invalidEdit = await executeTool(
      byName.get("edit_file")!,
      { path: "ok.txt", old_string: "missing", new_string: "x" },
      stubCtx(),
    );
    assert.match(String((invalidEdit as { content: string }).content), /未找到/);

    await ws.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("workspace tools autoApprove bypasses suspend (test mode)", async () => {
  const root = await makeProject();
  try {
    const ws = new WorkspaceService();
    ws.open(root);
    const symbols = new SymbolIndex(ws);
    const options: WorkspaceToolOptions = { workspace: ws, symbols, autoApprove: true };
    const tools = createWorkspaceTools(options);
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    const result = await executeTool(byName.get("write_file")!, { path: "auto.txt", content: "v1" }, stubCtx());
    assert.match(String((result as { content: string }).content), /已写入/);
    await ws.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("run_command tool streams deltas and carries exit code data", async () => {
  const root = await makeProject();
  try {
    const ws = new WorkspaceService();
    ws.open(root);
    const symbols = new SymbolIndex(ws);
    const tools = createWorkspaceTools({ workspace: ws, symbols, autoApprove: true });
    const runCommand = tools.find((tool) => tool.name === "run_command")!;
    const ctx = stubCtx();

    let streamed = "";
    let finalData: { command?: string; exitCode?: number } | undefined;
    const output = await runCommand.execute({ command: "echo stream-ut" }, {
      ...ctx,
      // 生成器工具返回 AsyncGenerator：逐块消费
    } as ToolContext) as AsyncGenerator<string | { delta?: string; data?: unknown }, void, unknown>;
    for await (const chunk of output) {
      if (typeof chunk === "string") streamed += chunk;
      else if (chunk.delta) streamed += chunk.delta;
      else if (chunk.data) finalData = chunk.data as { command?: string; exitCode?: number };
    }
    assert.match(streamed, /\$ echo stream-ut/);
    assert.match(streamed, /stream-ut/);
    assert.match(streamed, /退出码 0/);
    assert.equal(finalData?.exitCode, 0);
    await ws.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("todo middleware persists per session and emits updates", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ws-todo-"));
  try {
    const storePath = join(dir, "workspace-todos.json");
    const events: AgentStreamEvent[] = [];
    const middleware = new WorkspaceTodoMiddleware(storePath);
    const ctx = stubCtx({
      run: {
        sessionId: "todo-sess",
        emit: (name: string, payload: unknown) => {
          if (name === "todo_updated") {
            events.push({ type: "todos_updated", conversationId: "todo-sess", runId: "r1", items: payload as TodoItemView[] });
          }
        },
      } as never,
    });

    const todoWrite = middleware.tools.find((tool) => tool.name === "todo_write")!;
    await todoWrite.execute({ content: "实现文件树" }, ctx);
    await todoWrite.execute({ content: "实现文件树", done: true }, ctx);
    await todoWrite.execute({ content: "写测试" }, ctx);

    const snapshot = middleware.snapshotFor("todo-sess");
    assert.equal(snapshot.length, 2);
    assert.equal(snapshot[0].done, true);

    // 重启恢复：新实例读同一 JSON（构造器异步 load，稍等落盘完成）
    await new Promise((resolve) => setTimeout(resolve, 60));
    const revived = new WorkspaceTodoMiddleware(storePath);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(revived.snapshotFor("todo-sess").length, 2);

    const todoReset = middleware.tools.find((tool) => tool.name === "todo_reset")!;
    await todoReset.execute({}, ctx);
    assert.equal(middleware.snapshotFor("todo-sess").length, 0);
    assert.ok(events.some((event) => event.type === "todos_updated"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
