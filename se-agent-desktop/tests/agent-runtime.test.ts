import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AgentEventAdapter, assertBusinessEvent } from "../src/main/agent-event-adapter.js";
import { AgentRuntime, titleFromContent } from "../src/main/agent-runtime.js";
import { ConversationStore } from "../src/main/conversation-store.js";
import { DemoModelServer } from "../src/main/demo-model.js";
import { SettingsStore } from "../src/main/settings.js";
import { MemoryCompactedEvent, RunFailedEvent } from "se-agent";
import type { AgentStreamEvent } from "../src/shared/types.js";

test("se-agent desktop real runtime: tools, memory, cancellation and persistence", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "se-agent-desktop-test-"));
  const demo = new DemoModelServer();
  const baseURL = await demo.start();
  const events: AgentStreamEvent[] = [];
  let runtime: AgentRuntime;
  let conversations!: ConversationStore;

  const makeRuntime = async (): Promise<AgentRuntime> => {
    const settings = new SettingsStore(dataDir);
    settings.setDemoBaseURL(baseURL);
    await settings.save({ mode: "demo", baseURL, model: "se-agent-demo" });
    conversations = new ConversationStore(dataDir);
    await conversations.init();
    runtime = new AgentRuntime(dataDir, settings, conversations, (event) => {
      assertBusinessEvent(event);
      assert.equal(Object.getPrototypeOf(event), Object.prototype);
      assert.equal("sessionId" in event, false);
      assert.equal("agentName" in event, false);
      events.push(event);
    }, demo);
    return runtime;
  };

  const waitForTerminal = async (conversationId: string, runId: string): Promise<AgentStreamEvent> => {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const terminal = events.findLast(
        (event) =>
          event.conversationId === conversationId &&
          event.runId === runId &&
          (event.type === "run_completed" ||
            event.type === "run_failed" ||
            event.type === "run_cancelled"),
      );
      if (terminal) return terminal;
      await delay(40);
    }
    throw new Error(`Timed out waiting for run terminal event. Recent events: ${JSON.stringify(events.slice(-8))}`);
  };

  t.after(async () => {
    await runtime?.dispose();
    await demo.stop();
    await rm(dataDir, { recursive: true, force: true });
  });

  runtime = await makeRuntime();

  const first = await runtime.send(undefined, "现在几点？请调用工具。");
  const firstTerminal = await waitForTerminal(first.conversation.id, first.runId);
  assert.equal(firstTerminal.type, "run_completed", JSON.stringify(firstTerminal));
  assert.ok(events.some((event) => event.runId === first.runId && event.type === "text_delta"));
  assert.ok(events.some((event) => event.runId === first.runId && event.type === "tool_started"));
  assert.ok(events.some((event) => event.runId === first.runId && event.type === "tool_completed"));
  assert.equal(
    events.filter((event) => event.runId === first.runId && event.type === "run_completed").length,
    1,
    "terminal DTO should be emitted exactly once",
  );

  let detail = await conversations.get(first.conversation.id);
  assert.ok(detail);
  assert.equal(detail.messages.length, 2);
  const firstAnswer = detail.messages[1];
  assert.equal(firstAnswer.status, "complete");
  assert.equal(firstAnswer.tools.length, 1);
  assert.equal(firstAnswer.tools[0].name, "get_current_time");
  assert.equal(firstAnswer.tools[0].state, "success");
  assert.match(firstAnswer.content, /当前本地时间|本机时区/);
  assert.equal(detail.title, "现在几点？请调用工具。");

  const memoryPrompt = "记住：我正在开发一个跨平台 Agent 桌面软件。";
  const second = await runtime.send(first.conversation.id, memoryPrompt);
  const secondTerminal = await waitForTerminal(second.conversation.id, second.runId);
  assert.equal(secondTerminal.type, "run_completed", JSON.stringify(secondTerminal));

  const third = await runtime.send(first.conversation.id, "我刚才在做什么？");
  const thirdTerminal = await waitForTerminal(third.conversation.id, third.runId);
  assert.equal(thirdTerminal.type, "run_completed", JSON.stringify(thirdTerminal));
  detail = await conversations.get(first.conversation.id);
  const memoryAnswer = detail!.messages.at(-1)!;
  assert.match(memoryAnswer.content, /跨平台 Agent 桌面软件/, "BufferMemory should inject previous user turns");

  // A fresh runtime simulates an app restart: transcript and model history both
  // come from disk, while the UI store remains independent from framework runs.
  await runtime.dispose();
  runtime = await makeRuntime();
  const fourth = await runtime.send(first.conversation.id, "刚才的项目是什么？");
  const fourthTerminal = await waitForTerminal(fourth.conversation.id, fourth.runId);
  assert.equal(fourthTerminal.type, "run_completed", JSON.stringify(fourthTerminal));
  detail = await conversations.get(first.conversation.id);
  assert.ok(detail);
  assert.equal(detail.messages.length, 8);
  assert.match(
    detail.messages.at(-1)!.content,
    /我刚才在做什么/,
    "previous turn should be injected after runtime restart",
  );

  const cancelled = await runtime.send(undefined, "请写一段较长的介绍。");
  await runtime.stop(cancelled.conversation.id);
  const cancelledTerminal = await waitForTerminal(cancelled.conversation.id, cancelled.runId);
  assert.equal(cancelledTerminal.type, "run_cancelled");

  const list = await conversations.list();
  assert.equal(list.length, 2);
  assert.equal(titleFromContent("第一行\n第二行"), "第一行");
});

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("adapter maps typed framework warnings to plain runtime notices", () => {
  const base = { ts: Date.now(), runId: "r1", agentName: "desktop-assistant", sessionId: "s1" };
  const adapter = new AgentEventAdapter("conv-1", "r1");
  const baseDto = { conversationId: "conv-1", runId: "r1" };

  const compacted = adapter.fromFrameworkEvent(
    new MemoryCompactedEvent(base, { type: "memory_compacted", before: 40, after: 8, removed: 32, summarized: false }),
  );
  assert.deepEqual(compacted, {
    ...baseDto,
    type: "runtime_notice",
    kind: "memory-compacted",
    message: "较早对话已压缩（已截断移除 32 条，保留 8 条）。",
  });

  const failed = adapter.fromFrameworkEvent(
    new RunFailedEvent(base, {
      type: "run_failed",
      error: { name: "ProtocolError", message: "Invalid API key", status: 401, retryable: false, body: "{}" },
    }),
  );
  assert.deepEqual(failed, {
    ...baseDto,
    type: "run_failed",
    message: "Invalid API key",
    status: 401,
    retryable: false,
  });

  for (const event of [compacted!, failed!]) assertBusinessEvent(event);
});
