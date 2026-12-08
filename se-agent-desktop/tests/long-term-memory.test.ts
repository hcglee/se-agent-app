import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ChatMessage, Model } from "se-agent";
import { hashEmbedding } from "se-agent";
import { AgentRuntime } from "../src/main/agent-runtime.js";
import { ConversationStore } from "../src/main/conversation-store.js";
import { DemoModelServer } from "../src/main/demo-model.js";
import { FileVectorStore, LongTermMemoryMiddleware, parseFacts } from "../src/main/long-term-memory.js";
import { SettingsStore } from "../src/main/settings.js";
import { StructuredFactCompressor } from "../src/main/structured-compressor.js";
import type { AgentStreamEvent } from "../src/shared/types.js";

function fakeModel(reply: string | Error): Model {
  return {
    name: "fake-model",
    async complete() {
      if (reply instanceof Error) throw reply;
      return {
        message: { role: "assistant", content: reply },
        finishReason: "stop" as const,
      };
    },
    // eslint-disable-next-line require-yield
    async *stream() {
      throw new Error("stream not used in tests");
    },
  } as unknown as Model;
}

const ctxStub = { logger: { warn() {}, info() {}, debug() {}, error() {} } } as never;

test("FileVectorStore persists facts across instances and tolerates corruption", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ltm-store-"));
  try {
    const path = join(dir, "memory.json");
    const store = new FileVectorStore(path);
    const added = await store.add({ id: "a", text: "项目代号是 Orion", vector: hashEmbedding("项目代号是 Orion") });
    assert.equal(added, true);
    const duplicate = await store.add({ id: "b", text: "项目代号 是 Orion", vector: hashEmbedding("项目代号 是 Orion") });
    assert.equal(duplicate, false, "near-identical fact should be rejected as duplicate");
    assert.equal(store.size(), 1);

    const reopened = new FileVectorStore(path);
    await reopened.load();
    assert.equal(reopened.size(), 1);
    const hits = await reopened.query(hashEmbedding("Orion 的负责人是谁"), 3);
    assert.equal(hits[0]?.text, "项目代号是 Orion");

    await writeFile(path, "{broken json", "utf8");
    const corrupt = new FileVectorStore(path);
    await corrupt.load();
    assert.equal(corrupt.size(), 0, "corrupt file degrades to an empty store");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("LongTermMemoryMiddleware injects relevant facts and extracts new ones", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ltm-mw-"));
  try {
    const storePath = join(dir, "memory.json");
    const middleware = new LongTermMemoryMiddleware({
      storePath,
      model: fakeModel('[{"content": "用户的项目代号是 Orion，负责人张三", "tags": ["项目"]}]'),
    });

    await middleware.remember("用户的项目代号是 Orion，数据库使用 PostgreSQL", ["项目"]);
    const block = await middleware.injectionBlock("Orion 项目目前用什么数据库？");
    assert.match(block, /长期记忆/);
    assert.match(block, /PostgreSQL/);

    const unrelated = await middleware.injectionBlock("帮我写一首诗");
    assert.equal(unrelated, "");

    const messages: ChatMessage[] = [
      { role: "user", content: "我负责的项目代号是 Orion，负责人是张三，数据库用 PostgreSQL。" },
      { role: "assistant", content: "收到，我已经了解项目背景。" },
    ];
    const facts = await middleware.extractFacts(messages);
    assert.equal(facts.length, 1);
    assert.match(facts[0]!.content, /Orion/);
    await middleware.remember(facts[0]!.content, facts[0]!.tags);
    assert.equal((JSON.parse(await readFile(storePath, "utf8")) as { items: unknown[] }).items.length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("parseFacts tolerates fenced JSON and junk output", () => {
  assert.deepEqual(parseFacts('```json\n[{"content": "A", "tags": ["t"]}]```'), [{ content: "A", tags: ["t"] }]);
  assert.deepEqual(parseFacts("模型闲聊，没有 JSON"), []);
  assert.deepEqual(parseFacts('[{"content": ""}, {"nope": 1}, {"content": "B"}]'), [{ content: "B", tags: [] }]);
});

test("StructuredFactCompressor summarizes in sections, keeps tool pairs, degrades on failure", async () => {
  const history: ChatMessage[] = [
    { role: "user", content: "项目代号是 Orion" },
    { role: "assistant", content: null, toolCalls: [{ id: "c1", name: "get_current_time", arguments: "{}" }] },
    { role: "tool", content: "2026-12-08 10:00", toolCallId: "c1" },
    { role: "assistant", content: "现在是 2026-12-08 10:00。" },
    { role: "user", content: "负责人是张三" },
    { role: "assistant", content: "记下了。" },
  ];
  // keepRecent=2: cut = index 4 (a user turn) → oldPart 0..3 (contains the c1
  // tool pair, summarized atomically), kept = 4..5.
  const compressor = new StructuredFactCompressor(fakeModel("【用户身份与偏好】无\n【项目与事实】项目代号 Orion"), 2);
  const outcome = await compressor.compress(history, ctxStub);
  assert.equal(outcome.summarized, true);
  assert.equal(outcome.messages.length, 3, "summary turn + kept user + kept assistant");
  assert.match(outcome.messages[0]!.content as string, /早前对话摘要/);
  assert.equal(outcome.messages.some((m) => m.role === "tool"), false, "no stray tool result left behind");

  // keepRecent=4: cut = 2 lands on a tool message → shifts to 1 so the pair
  // (assistant toolCalls + tool result) stays intact inside the kept region.
  const wide = new StructuredFactCompressor(fakeModel("【用户身份与偏好】无"), 4);
  const pairKept = await wide.compress(history, ctxStub);
  const keptTool = pairKept.messages.find((m) => m.role === "tool");
  assert.ok(keptTool, "tool result inside kept region stays");
  assert.equal(
    pairKept.messages.some((m) => m.role === "assistant" && m.toolCalls?.[0]?.id === "c1"),
    true,
    "assistant that issued the call stays with its tool result",
  );

  const failing = new StructuredFactCompressor(fakeModel(new Error("model down")), 2);
  const fallback = await failing.compress(history, ctxStub);
  assert.notEqual(fallback.summarized, true);
  assert.equal(fallback.messages.length, 2, "degrades to plain truncation of the kept region");
});

test("runtime end to end: demo run stores explicit memory, new session retrieves it", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "ltm-runtime-"));
  const demo = new DemoModelServer();
  const baseURL = await demo.start();
  const events: AgentStreamEvent[] = [];
  const settings = new SettingsStore(dataDir);
  settings.setDemoBaseURL(baseURL);
  await settings.save({ mode: "demo", baseURL, model: "se-agent-demo" });
  const conversations = new ConversationStore(dataDir);
  await conversations.init();
  const runtime = new AgentRuntime(dataDir, settings, conversations, (event) => events.push(event), demo);

  t.after(async () => {
    await runtime.dispose();
    await demo.stop();
    await rm(dataDir, { recursive: true, force: true });
  });

  const waitForTerminal = async (conversationId: string, runId: string): Promise<AgentStreamEvent> => {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const terminal = events.findLast(
        (event) => event.conversationId === conversationId && event.runId === runId &&
          (event.type === "run_completed" || event.type === "run_failed" || event.type === "run_cancelled"),
      );
      if (terminal) return terminal;
      await delay(40);
    }
    throw new Error(`Timed out. Events: ${JSON.stringify(events.slice(-6))}`);
  };

  const first = await runtime.send(undefined, "请记住：项目代号是 Orion，数据库使用 PostgreSQL。");
  const firstTerminal = await waitForTerminal(first.conversation.id, first.runId);
  assert.equal(firstTerminal.type, "run_completed", JSON.stringify(firstTerminal));
  assert.ok(events.some((event) => event.runId === first.runId && event.type === "tool_started" && event.name === "save_memory"), "demo model should call save_memory");

  const second = await runtime.send(undefined, "我之前说过什么关于数据库的事？");
  const secondTerminal = await waitForTerminal(second.conversation.id, second.runId);
  assert.equal(secondTerminal.type, "run_completed", JSON.stringify(secondTerminal));
  assert.ok(events.some((event) => event.runId === second.runId && event.type === "tool_started" && event.name === "memory_search"), "memory_search should be callable in a new session");
});

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
