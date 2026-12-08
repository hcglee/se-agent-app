import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { zipSync } from "fflate";
import { PluginManager } from "../src/main/plugins/plugin-manager.js";
import { PluginBridge } from "../src/main/plugins/plugin-bridge.js";
import { ConversationStore } from "../src/main/conversation-store.js";
import { DemoModelServer } from "../src/main/demo-model.js";
import { SettingsStore } from "../src/main/settings.js";
import { AgentRuntime } from "../src/main/agent-runtime.js";
import type { AgentStreamEvent } from "../src/shared/types.js";

test("plugin install, permissions, activation, bridge and disable lifecycle", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "se-agent-plugins-"));
  const manager = new PluginManager(dataDir);
  const conversations = new ConversationStore(dataDir);
  await conversations.init();
  const runtime = {
    send: async (conversationId: string | undefined, content: string) => {
      const conversation = conversationId
        ? await conversations.get(conversationId)
        : await conversations.create();
      return { conversation, runId: "plugin-test-run", content };
    },
  } as unknown as AgentRuntime;
  const bridge = new PluginBridge(manager, conversations, runtime);

  t.after(async () => rm(dataDir, { recursive: true, force: true }));

  const installed = await manager.install({
    sourcePath: resolve("examples/hello-plugin"),
    enable: false,
  });
  assert.equal(installed.manifest.id, "example.hello");
  assert.equal(installed.enabled, false);
  assert.deepEqual((await manager.getAgentContribution()).tools, []);

  const enabled = await manager.setEnabled("example.hello", true);
  assert.equal(enabled.status, "loaded");
  assert.deepEqual(enabled.registeredTools, ["plugin_hello"]);
  const contribution = await manager.getAgentContribution();
  assert.equal(contribution.tools.length, 1);
  assert.match(contribution.promptSections[0], /plugin_hello/);

  const viewHtml = await manager.getViewHtml("example.hello::hello-panel");
  assert.match(viewHtml, /window\.sePlugin/);
  assert.match(viewHtml, /example\.hello::hello-panel/);
  assert.match((await manager.resolveView("example.hello::hello-panel")).csp, /default-src 'none'/);

  // Enabled backend modules must be activated again after an app restart.
  const restarted = new PluginManager(dataDir);
  await restarted.init();
  assert.equal(restarted.get("example.hello")?.status, "loaded");
  assert.deepEqual(
    (await restarted.getAgentContribution()).tools.map((tool) => tool.name),
    ["plugin_hello"],
  );
  const denied = await bridge.handle("example.hello::hello-panel", {
    id: "p1",
    method: "conversations.list",
  });
  assert.equal(denied.ok, true);
  const sent = await bridge.handle("example.hello::hello-panel", {
    id: "p2",
    method: "agent.send",
    params: { content: "hello from plugin" },
  });
  assert.equal(sent.ok, true, JSON.stringify(sent));

  const upgraded = await restarted.install({ sourcePath: resolve("examples/hello-plugin") });
  assert.equal(upgraded.enabled, true, "upgrade should preserve enabled state");
  assert.equal(upgraded.status, "loaded");

  const disabled = await restarted.setEnabled("example.hello", false);
  assert.equal(disabled.enabled, false);
  assert.deepEqual((await restarted.getAgentContribution()).tools, []);
  await assert.rejects(() => restarted.getViewHtml("example.hello::hello-panel"), /未启用|不存在/);

  await restarted.uninstall("example.hello");
  assert.equal(restarted.list().length, 0);
});

test("enabled plugin tool is available to a real se-agent run", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "se-agent-plugin-runtime-"));
  const demo = new DemoModelServer();
  const baseURL = await demo.start();
  const settings = new SettingsStore(dataDir);
  settings.setDemoBaseURL(baseURL);
  await settings.save({ mode: "demo", baseURL, model: "se-agent-demo" });
  const conversations = new ConversationStore(dataDir);
  await conversations.init();
  const events: AgentStreamEvent[] = [];
  const manager = new PluginManager(dataDir);
  const runtime = new AgentRuntime(dataDir, settings, conversations, (event) => events.push(event), demo, manager);
  t.after(async () => {
    await runtime.dispose();
    await demo.stop();
    await rm(dataDir, { recursive: true, force: true });
  });

  await manager.install({ sourcePath: resolve("examples/hello-plugin"), enable: true });
  const sent = await runtime.send(undefined, "请调用 plugin_hello 工具问候 Ada。");
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (events.some((event) => event.runId === sent.runId && event.type === "run_completed")) break;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 40));
  }
  const terminal = events.findLast((event) => event.runId === sent.runId && event.type.startsWith("run_"));
  assert.equal(terminal?.type, "run_completed", JSON.stringify(events.slice(-6)));
  const detail = await conversations.get(sent.conversation.id);
  const message = detail!.messages.at(-1)!;
  assert.equal(message.tools[0]?.name, "plugin_hello");
  assert.equal(message.tools[0]?.state, "success");
  assert.match(message.tools[0]?.content ?? "", /来自 Hello 第三方插件/);
  assert.match(message.content, /plugin_hello/);
});

test("ZIP path traversal and invalid manifests are rejected", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "se-agent-plugin-zip-"));
  const manager = new PluginManager(dataDir);
  t.after(async () => rm(dataDir, { recursive: true, force: true }));

  const malicious = zipSync({ "../escape.txt": new Uint8Array([1]) });
  await assert.rejects(
    () => manager.install({ zipBase64: Buffer.from(malicious).toString("base64") }),
    /不安全路径|路径越界/,
  );

  const badManifest = zipSync({
    "package.json": new TextEncoder().encode(JSON.stringify({
      version: "1.0.0",
      seAgent: { apiVersion: 1, name: "Bad", permissions: [] },
    })),
  });
  await assert.rejects(
    () => manager.install({ zipBase64: Buffer.from(badManifest).toString("base64") }),
    /id|清单/,
  );
});
