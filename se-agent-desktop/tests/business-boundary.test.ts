import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { assertBusinessEvent } from "../src/main/agent-event-adapter.js";
import type { AgentStreamEvent } from "../src/shared/types.js";

test("renderer and preload never depend on se-agent framework events", async () => {
  const root = process.cwd();
  const files = [
    ...(await sourceFiles(join(root, "src/renderer"))),
    ...(await sourceFiles(join(root, "src/preload"))),
    ...(await sourceFiles(join(root, "src/shared"))),
  ];
  assert.ok(files.length > 10);

  for (const file of files) {
    const source = await readFile(file, "utf8");
    assert.doesNotMatch(source, /from\s+["']se-agent["']/, `${file} imports se-agent`);
    assert.doesNotMatch(
      source,
      /instanceof\s+(TextDeltaEvent|ReasoningDeltaEvent|ToolCallStartedEvent|ToolCallCompletedEvent|RunCompletedEvent|RunFailedEvent|RunCancelledEvent|SEEvent)/,
      `${file} interprets a framework event class`,
    );
    assert.doesNotMatch(source, /llm_text_delta|llm_reasoning_delta/, `${file} handles raw framework event names`);
  }
});

test("business DTO guard rejects leaked framework fields and non-plain objects", () => {
  const valid: AgentStreamEvent = {
    type: "text_delta",
    conversationId: "c1",
    runId: "r1",
    delta: "sessionId is just text in an answer",
  };
  assert.doesNotThrow(() => assertBusinessEvent(valid));

  const leaked = { ...valid, sessionId: "c1" } as AgentStreamEvent;
  assert.throws(() => assertBusinessEvent(leaked), /Framework field leaked/);

  const classInstance = new (class {
    type = "text_delta";
    conversationId = "c1";
    runId = "r1";
    delta = "hello";
  })() as AgentStreamEvent;
  assert.throws(() => assertBusinessEvent(classInstance), /plain object/);
});

async function sourceFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = await Promise.all(
    entries.map(async (entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return sourceFiles(path);
      return /\.(ts|tsx)$/.test(entry.name) ? [path] : [];
    }),
  );
  return files.flat();
}
