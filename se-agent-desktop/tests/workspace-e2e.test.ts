import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assertBusinessEvent } from "../src/main/agent-event-adapter.js";
import { AgentRuntime } from "../src/main/agent-runtime.js";
import { ConversationStore } from "../src/main/conversation-store.js";
import { DemoModelServer } from "../src/main/demo-model.js";
import { SettingsStore } from "../src/main/settings.js";
import type { AgentStreamEvent } from "../src/shared/types.js";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 编码能力端到端：demo 模型触发真实 se-agent run，
 * 验证工作区工具（list_dir）、写入审批挂起/恢复、todo 事件与快照恢复。
 */
test("coding e2e: workspace tools, approval suspend/resume, todos", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "ws-e2e-data-"));
  const projectDir = await mkdtemp(join(tmpdir(), "ws-e2e-proj-"));
  const demo = new DemoModelServer();
  const baseURL = await demo.start();
  const events: AgentStreamEvent[] = [];
  let runtime: AgentRuntime;

  t.after(async () => {
    await runtime?.dispose();
    await demo.stop();
    await rm(dataDir, { recursive: true, force: true });
    await rm(projectDir, { recursive: true, force: true });
  });

  const settings = new SettingsStore(dataDir);
  settings.setDemoBaseURL(baseURL);
  await settings.save({ mode: "demo", baseURL, model: "se-agent-demo" });
  const conversations = new ConversationStore(dataDir);
  await conversations.init();
  runtime = new AgentRuntime(dataDir, settings, conversations, (event) => {
    assertBusinessEvent(event);
    events.push(event);
  }, demo);

  const workspace = runtime.openWorkspace(projectDir);
  assert.equal(workspace.path, projectDir);

  const waitFor = async (
    conversationId: string,
    runId: string,
    predicate: (event: AgentStreamEvent) => boolean,
    what: string,
  ): Promise<AgentStreamEvent> => {
    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline) {
      const hit = events.findLast(
        (event) => event.conversationId === conversationId && event.runId === runId && predicate(event),
      );
      if (hit) return hit;
      await delay(40);
    }
    throw new Error(`Timed out waiting for ${what}. Recent: ${JSON.stringify(events.slice(-8))}`);
  };

  // 1) 只读工具直接执行：list_dir
  const first = await runtime.send(undefined, "列出目录");
  await waitFor(first.conversation.id, first.runId, (event) => event.type === "run_completed", "run_completed #1");
  assert.ok(
    events.some((event) => event.type === "tool_completed" && event.name === "list_dir" && event.state === "success"),
    "list_dir should succeed",
  );

  // 2) 写入触发审批：挂起 → 批准 → 文件落盘，事件带 diff + 撤销 id
  const second = await runtime.send(first.conversation.id, "新建文件 demo-note.txt");
  const approval = await waitFor(
    second.conversation.id,
    second.runId,
    (event) => event.type === "approval_required",
    "approval_required",
  );
  if (approval.type !== "approval_required") throw new Error("unreachable");
  assert.equal(approval.tool, "write");
  assert.ok(approval.diffs?.length, "approval carries diff preview");
  await runtime.respondApproval(second.conversation.id, approval.callId, true);
  await waitFor(second.conversation.id, second.runId, (event) => event.type === "run_completed", "run_completed #2");

  const notePath = join(projectDir, "demo-note.txt");
  const note = await readFile(notePath, "utf8");
  assert.match(note, /SE Agent/);

  const completed = events.findLast(
    (event) => event.type === "tool_completed" && event.name === "write_file" && event.state === "success",
  );
  assert.ok(completed && completed.type === "tool_completed");
  assert.ok(completed.diffs?.length);
  assert.equal(typeof completed.editId, "string");

  // 放弃修改（新建文件 → 还原即删除）
  const restore = await runtime.restoreWorkspaceFile("demo-note.txt", completed.editId!);
  assert.equal(restore.ok, true);
  assert.equal(await readFile(notePath, "utf8").then(() => true, () => false), false);

  // 3) 拒绝路径：拒绝写入 → denied tool 消息，文件不落盘
  const third = await runtime.send(first.conversation.id, "新建文件 denied.txt");
  const denyApproval = await waitFor(
    third.conversation.id,
    third.runId,
    (event) => event.type === "approval_required",
    "approval_required #2",
  );
  if (denyApproval.type !== "approval_required") throw new Error("unreachable");
  await runtime.respondApproval(third.conversation.id, denyApproval.callId, false, "换个文件名");
  await waitFor(third.conversation.id, third.runId, (event) => event.type === "run_completed", "run_completed #3");
  // 工具内部拒绝：state 仍为 success，但 content 是语义化拒绝文案（data.denied=true 供 UI 区分）
  const deniedCompleted = events.findLast(
    (event) => event.type === "tool_completed" && event.name === "write_file" && event.state === "success" && /用户拒绝/.test(event.content),
  );
  assert.ok(deniedCompleted, "denied write should feed a semantic rejection back to the model");
  const deniedExists = await readFile(join(projectDir, "denied.txt"), "utf8").then(() => true, () => false);
  assert.equal(deniedExists, false);

  // 4) todo 事件与会话快照
  const fourth = await runtime.send(first.conversation.id, "做个计划");
  await waitFor(fourth.conversation.id, fourth.runId, (event) => event.type === "todos_updated", "todos_updated");
  await waitFor(fourth.conversation.id, fourth.runId, (event) => event.type === "run_completed", "run_completed #4");
  assert.equal(runtime.todosFor(first.conversation.id).length, 1, "todo persisted for session");
  const detail = await runtime.conversationDetail(first.conversation.id);
  assert.equal(detail?.todos.length, 1, "conversationDetail merges todos");
  assert.ok(detail?.messages.every((message) => typeof message.id === "string"));
});
