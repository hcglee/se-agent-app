/**
 * CompactionMiddleware「先交接再开工」验证脚本（离线，fake 模型与摘要器）：
 *   npx tsx scripts/verify-context-compaction.ts
 * 覆盖：阈值下不触发 / 首次交接与配对完整 / 锚定续窗不重复生成 / 二次递归交接 /
 * 摘要失败降级裁剪 / 真实 usage 触发。断言失败即非零退出。
 */
import assert from "node:assert/strict";
import type { ChatMessage, LLMRequest, LLMResponse, Model, TokenUsage } from "../src/core/types/llm.js";
import type { LLMCallScope, RunContext } from "../src/core/types/middleware.js";
import { silentLogger } from "../src/observability/logger.js";
import { CompactionMiddleware, estimateTokensOf, SHRUNK_MARK } from "../src/middleware/compaction-middleware.js";
import type { SEEvent } from "../src/core/types/events.js";

// ---------- 测试基建 ----------

const silentModel: Model = {
  name: "fake",
  async complete(request: LLMRequest) {
    return { message: { role: "assistant", content: "ok" }, finishReason: "stop" } satisfies LLMResponse;
  },
  // eslint-disable-next-line require-yield
  async *stream() {}, // 中间件不调用 stream；满足接口即可
};

function fakeCtx(events: SEEvent[]): RunContext {
  return {
    runId: "run-1",
    sessionId: "s1",
    agentName: "t",
    step: 0,
    depth: 0,
    signal: new AbortController().signal,
    logger: silentLogger,
    emit: (event) => events.push(event as SEEvent),
  };
}

const SYSTEM: ChatMessage = { role: "system", content: "sys" };

function userRound(i: number, chars = 40): ChatMessage[] {
  return [
    { role: "user", content: `u${i}: ${"x".repeat(chars)}` },
    { role: "assistant", content: `a${i}`, toolCalls: [{ id: `c${i}`, name: "tool", arguments: "{}" }] },
    { role: "tool", content: `t${i}: ${"y".repeat(chars)}`, toolCallId: `c${i}` },
  ];
}

/** tool 配对完整性：视图内每个 tool 消息的 assistant 调用同在视图内；每个 assistant 调用的结果同在视图内 */
function assertPairIntegrity(messages: ChatMessage[], label: string): void {
  const callIds = new Set<string>();
  const resultIds = new Set<string>();
  for (const m of messages) {
    for (const c of m.toolCalls ?? []) callIds.add(c.id);
    if (m.role === "tool" && m.toolCallId) resultIds.add(m.toolCallId);
  }
  for (const id of resultIds) assert(callIds.has(id), `${label}: tool 消息 ${id} 的发起调用不在视图内`);
  for (const id of callIds) assert(resultIds.has(id), `${label}: 调用 ${id} 缺少 tool 结果`);
}

interface Harness {
  run(requestMessages: ChatMessage[], usage?: TokenUsage): Promise<ChatMessage[]>;
  events: SEEvent[];
  generatorCalls: ChatMessage[][];
}

function harness(options: ConstructorParameters<typeof CompactionMiddleware>[0]): Harness {
  const middleware = new CompactionMiddleware(options);
  const events: SEEvent[] = [];
  const generatorCalls: ChatMessage[][] = [];
  const ctx = fakeCtx(events);
  // 用 gate 保持 onRun 存活（真实 Runner 中 onRun 包裹整个 run，锚定状态跨多次 LLM 调用）
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  void middleware.onRun({ run: ctx, input: "t", warnings: [] }, async () => {
    await gate;
  });
  return {
    events,
    generatorCalls,
    async run(requestMessages, usage) {
      const scope: LLMCallScope = { run: ctx, request: { messages: requestMessages } as LLMRequest };
      await middleware.onLLMCall(scope, async () => {
        scope.response = { message: { role: "assistant", content: "ok" }, finishReason: "stop", ...(usage ? { usage } : {}) };
      });
      return scope.request.messages;
    },
  };
}

// ---------- 场景 ----------

async function main(): Promise<void> {
  // A：阈值之下不触发
  {
    const h = harness({ maxInputTokens: 100_000, summarize: async () => "s" });
    const msgs = [SYSTEM, ...userRound(1)];
    const out = await h.run(msgs);
    assert(out === msgs, "A: 阈值之下不应改写请求");
    assert.equal(h.generatorCalls.length, 0, "A: 未超阈值不应调用摘要器");
    assert.equal(h.events.length, 0, "A: 不应发事件");
    console.log("✅ A 阈值之下不触发");
  }

  // B：首次交接——超阈值 → 摘要注入、锚建立、配对完整、摘要器只调一次
  {
    const h = harness({
      maxInputTokens: 400,
      keepRecent: 6,
      estimateTokens: (msgs) => estimateTokensOf(msgs),
      summarize: async (dropped) => {
        h.generatorCalls.push(dropped);
        return `交接摘要（覆盖 ${dropped.length} 条）`;
      },
    });
    const full = [SYSTEM, ...userRound(1, 400), ...userRound(2, 400), ...userRound(3, 40), { role: "user", content: "最新指令" }];
    const view = await h.run(full);
    assert.notEqual(view, full, "B: 超阈值应改写请求");
    assert(String(view[1].content).startsWith("[历史摘要]"), `B: 第 2 条应为交接摘要，实得 ${String(view[1].content).slice(0, 30)}`);
    assert(view.length < full.length, "B: 交接后视图应变短");
    assertPairIntegrity(view, "B");
    assert.equal(h.generatorCalls.length, 1, "B: 摘要器应恰好调用一次");
    const event = h.events.at(-1) as { type: string; summarized: boolean; removed: number; tokens: number };
    assert.equal(event.type, "context_handoff");
    assert.equal(event.summarized, true);
    assert(event.removed > 0 && event.tokens >= 400, "B: 事件字段应记录让出条数与触发规模");
    console.log("✅ B 首次交接（摘要注入 + 配对完整 + 事件）");
  }

  // C：锚定续窗——同 run 追加新轮次，摘要不重算，新轮次进入视图
  {
    const h = harness({
      maxInputTokens: 400,
      keepRecent: 6,
      summarize: async (dropped) => {
        h.generatorCalls.push(dropped);
        return `交接摘要（覆盖 ${dropped.length} 条）`;
      },
    });
    const full1 = [SYSTEM, ...userRound(1, 400), ...userRound(2, 400), ...userRound(3, 40), { role: "user", content: "最新指令" }];
    await h.run(full1);
    const callsAfterFirst = h.generatorCalls.length;
    const full2 = [...full1, { role: "assistant", content: "已完成" }, { role: "user", content: "继续" }];
    const view2 = await h.run(full2);
    assert.equal(h.generatorCalls.length, callsAfterFirst, "C: 未再超限不应重算摘要");
    assert(String(view2[1].content).startsWith("[历史摘要]"), "C: 锚定视图应保留交接摘要");
    assert(view2.at(-1)?.content === "继续", "C: 新轮次应进入视图");
    assertPairIntegrity(view2, "C");
    console.log("✅ C 锚定续窗（摘要不重算 + 新轮次追加）");
  }

  // D：二次交接——视图再超限 → 旧摘要+新轮次折叠为新摘要，摘要器第二次调用
  {
    const h = harness({
      maxInputTokens: 400,
      keepRecent: 6,
      summarize: async (dropped) => {
        h.generatorCalls.push(dropped);
        return `递归摘要 #${h.generatorCalls.length}（输入 ${dropped.length} 条，首条: ${String(dropped[0].content).slice(0, 12)}）`;
      },
    });
    const full1 = [SYSTEM, ...userRound(1, 300), ...userRound(2, 300), ...userRound(3, 300), { role: "user", content: "最新指令" }];
    await h.run(full1);
    assert.equal(h.generatorCalls.length, 1, "D: 首次交接应调用一次");
    // 在同锚前缀下大幅增长（锚位指纹对齐 full1 的 round1 起点），触发二次交接
    const grown = [SYSTEM, ...userRound(1, 300), ...userRound(2, 300), ...userRound(3, 300),
      ...userRound(4, 300), ...userRound(5, 300), ...userRound(6, 40), { role: "user", content: "最新指令2" }];
    const view2 = await h.run(grown);
    assert.equal(h.generatorCalls.length, 2, `D: 再超限应二次交接，实得 ${h.generatorCalls.length}`);
    const summaryText = String(view2[1].content);
    assert(summaryText.includes("递归摘要 #2"), `D: 二次交接应替换为新摘要，实得 ${summaryText.slice(0, 40)}`);
    const secondCallInput = h.generatorCalls[1];
    assert(secondCallInput[0].content.startsWith("[历史摘要]"), "D: 二次交接输入应包含旧摘要（递归交接）");
    assert(secondCallInput.length > 1, "D: 二次交接输入应包含中间轮次");
    assertPairIntegrity(view2, "D");
    assert(view2.length < grown.length, "D: 二次交接后视图应收敛");
    console.log("✅ D 二次递归交接（旧摘要折叠 + 锚前移）");
  }

  // E：摘要器抛错 → 降级为直接裁剪，不阻断
  {
    const h = harness({
      maxInputTokens: 400,
      keepRecent: 6,
      summarize: async () => {
        throw new Error("summarizer down");
      },
    });
    const full = [SYSTEM, ...userRound(1, 400), ...userRound(2, 400), ...userRound(3, 40), { role: "user", content: "最新指令" }];
    const view = await h.run(full);
    assert(!view.some((m) => String(m.content).startsWith("[历史摘要]")), "E: 失败不应注入摘要");
    assert(view.length < full.length, "E: 仍应裁剪让出");
    assertPairIntegrity(view, "E");
    const event = h.events.at(-1) as { type: string; summarized: boolean };
    assert.equal(event.summarized, false, "E: 事件应标记 summarized=false");
    console.log("✅ E 摘要失败降级裁剪");
  }

  // F：真实 usage 触发——估算低于阈值但上次实测超限 → 触发交接
  {
    const h = harness({ maxInputTokens: 1000, keepRecent: 6, summarize: async () => "实测触发摘要" });
    const small = [SYSTEM, ...userRound(1, 30), ...userRound(2, 30), ...userRound(3, 30), { role: "user", content: "继续" }];
    await h.run(small, { promptTokens: 5000, completionTokens: 10, totalTokens: 5010 }); // 记录实测超限
    const view = await h.run([...small, { role: "assistant", content: "ok" }]); // 估算仍低于阈值，实测沿用 → 触发
    assert(String(view[1].content).startsWith("[历史摘要]"), "F: 实测超限应触发交接");
    const after = h.events.length;
    await h.run(view); // 交接后实测已清零（本次 usage 未超）→ 不再触发
    assert.equal(h.events.length, after, "F: 交接后实测清零不应连续触发");
    console.log("✅ F 真实 usage 触发 + 交接后清零");
  }

  // G：保底窗自身超限 → 切割点回退到最后一个 user 边界（宁可多让不拆配对）
  {
    const h = harness({ maxInputTokens: 300, keepRecent: 4, summarize: async () => "s" });
    const full = [SYSTEM, ...userRound(1, 400), ...userRound(2, 400), ...userRound(3, 800), { role: "user", content: "最新" }];
    const view = await h.run(full);
    assert.equal(view[view.length - 1].content, "最新", "G: 最新 user 指令必须保留");
    assertPairIntegrity(view, "G");
    console.log("✅ G 保底窗超限回退（切割点必落 user 边界）");
  }

  // H：老工具结果收缩——ReAct 循环无中途 user 边界可裁 → 保底窗外老 tool 内容替换为占位符
  {
    const h = harness({ maxInputTokens: 250, keepRecent: 3 });
    const full = [
      SYSTEM,
      { role: "user", content: "任务输入" },
      { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "tool", arguments: "{}" }] },
      { role: "tool", content: `t1: ${"y".repeat(800)}`, toolCallId: "c1" },
      { role: "assistant", content: "", toolCalls: [{ id: "c2", name: "tool", arguments: "{}" }] },
      { role: "tool", content: `t2: ${"y".repeat(800)}`, toolCallId: "c2" },
      { role: "assistant", content: "", toolCalls: [{ id: "c3", name: "tool", arguments: "{}" }] },
      { role: "tool", content: "t3: ok", toolCallId: "c3" },
    ];
    const view = await h.run(full);
    assert.equal(view.length, full.length, "H: 收缩路径消息数不变（只缩内容）");
    const shrunk = view.filter((m) => m.role === "tool" && String(m.content).startsWith(SHRUNK_MARK));
    assert(shrunk.length >= 1, "H: 保底窗外老 tool 内容应被收缩");
    assertPairIntegrity(view, "H");
    assert(view.some((m) => m.role === "user" && m.content === "任务输入"), "H: 任务输入必须保留");
    console.log("✅ H 老工具结果收缩（ReAct 无 user 边界路径）");
  }

  // I：ReAct 循环交接生命周期——中途无 user 轮也能在 assistant 轮边界交接（任务意图入摘要）、
  // 锚定续窗不重算、增长后再交接（递归折叠）
  {
    const h = harness({ maxInputTokens: 400, keepRecent: 4, summarize: async (dropped) => {
      h.generatorCalls.push(dropped);
      return `交接 #${h.generatorCalls.length}`;
    } });
    const reactRound = (i: number, n = 400): ChatMessage[] => [
      { role: "assistant", content: "", toolCalls: [{ id: `rc${i}`, name: "tool", arguments: "{}" }] },
      { role: "tool", content: `t${i}: ${"y".repeat(n)}`, toolCallId: `rc${i}` },
    ];
    const full1 = [SYSTEM, { role: "user", content: "任务输入" }, ...reactRound(1), ...reactRound(2), ...reactRound(3, 800)];
    const view1 = await h.run(full1);
    assert.equal(h.generatorCalls.length, 1, "I: 首次交接应触发");
    assert.equal(h.generatorCalls[0][0].content, "任务输入", "I: 让出段应从任务输入开始（意图进入交接摘要）");
    assert(view1.length < full1.length, "I: 交接后视图收敛");
    assertPairIntegrity(view1, "I");
    // 锚定续窗：追加小轮次仍在阈值下，不重算
    const full2 = [SYSTEM, { role: "user", content: "任务输入" }, ...reactRound(1), ...reactRound(2), ...reactRound(3, 800), ...reactRound(4, 30)];
    const view2 = await h.run(full2);
    assert.equal(h.generatorCalls.length, 1, "I: 锚定续窗不应重算");
    assertPairIntegrity(view2, "I");
    // 再超限 → 二次交接（旧摘要折叠）
    const full3 = [SYSTEM, { role: "user", content: "任务输入" }, ...reactRound(1), ...reactRound(2), ...reactRound(3, 800), ...reactRound(4, 30), ...reactRound(5), ...reactRound(6)];
    const view3 = await h.run(full3);
    assert.equal(h.generatorCalls.length, 2, "I: 再超限应二次交接");
    assert(String(view3[1].content).startsWith("[历史摘要] 交接 #2"), `I: 二次交接应替换摘要，实得 ${String(view3[1].content).slice(0, 30)}`);
    assert(h.generatorCalls[1][0].content.startsWith("[历史摘要]"), "I: 二次交接输入应包含旧摘要");
    assertPairIntegrity(view3, "I");
    assert(view3.length < view2.length, "I: 二次交接后应收敛");
    console.log("✅ I ReAct 交接生命周期（assistant 边界 + 意图入摘要 + 递归交接）");
  }

  console.log("\n全部场景通过。");
}

main().catch((error) => {
  console.error("验证失败:", error);
  process.exit(1);
});
