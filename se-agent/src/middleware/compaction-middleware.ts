/**
 * 循环内压缩中间件（薄内核参考实现）：请求视图级上下文压缩——只在 onLLMCall 前段改写
 * scope.request.messages，state.messages 与持久化不受影响（LangGraph trim/summarize 同语义：
 * 模型"看见"的窗口被压缩，真实历史完整保留）。
 *
 * 「先交接再开工」：长任务 agentic 循环里消息栈单调增长，接近上下文极限时把旧轮次
 * 交接为摘要（summarize 由应用注入——桌面端为六段式交接：任务意图/已完成与产物/进行中/
 * 关键决策/踩坑/下一步），带摘要开工新阶段；未配 summarize 时直接裁剪让出。三个机制
 * 按序生效，都保证 tool_call/tool_result 配对不拆散（Chat Completions 服务端强校验）：
 * 1. **轮边界交接**：只在 user/assistant 消息处切割（tool 消息前绝不切割）——tool 消息
 *    必然与发起它的 assistant(toolCalls) 同轮，在其 assistant 处整轮同弃不拆配对。
 *    纯 ReAct 循环（中途无 user 轮）也能在 assistant 轮边界交接，任务意图随旧轮次
 *    进入交接摘要（【任务意图】节）；未配 summarize（纯裁剪模式）时保守退回只在
 *    user 边界切割，任务输入绝不进入让出段。保底窗（keepRecent 条）外的旧轮次被
 *    交接为 "[历史摘要]"消息或直接让出；保底窗起点仍超预算时从最老的轮边界起逐轮
 *    前移直到进预算（切割点最终必落在允许的边界上）。
 * 2. **锚定续窗**（跨调用防抖）：交接锚（boundary + 指纹）记住让出段终点，后续调用按
 *    "头 + 摘要 + 锚后增量"派生视图——新轮次追加进视图、摘要不重算；锚位漂移（外层
 *    中间件改写前缀）时按指纹扫描重定位，失效即回退全量重判。视图再超限才二次交接
 *    （旧摘要 + 中间轮次折叠为新摘要，递归交接）——生成频率 ≈ 每增长 (max − 交接后规模)
 *    tokens 一次，而非每步一次。
 * 3. **老工具结果收缩**：以上之后仍超预算时，把保底窗外的老 tool 消息内容替换为占位符
 *    ——消息全保留、只缩内容，配对天然安全。整个非 system 段都在保底窗内且无法裁剪
 *    时放弃压缩（宁可超限不冒险）。
 *
 * 触发：max(估算 token, 上次真实 usage.promptTokens) ≥ maxInputTokens——有实测（服务商
 * 回传 usage）用实测，无实测用启发式估算；交接后实测计数清零，等待下一次实测。
 *
 * 事件：每次实际交接发 ContextHandoffEvent（before/after/removed/summarized/tokens），
 * 应用据此向用户提示"上下文已接近极限，先交接再开工"，消除窗口压缩的不可见性。
 *
 * 与记忆中间件组合：记忆历史在请求层注入，本中间件应排在数组更靠内（更晚执行），
 * 压缩"注入历史后的完整请求视图"——每条请求都重新注入再重新压缩，语义自洽。
 */
import { textContentOf } from "../core/types/content.js";
import type { ChatMessage } from "../core/types/llm.js";
import type { AgentMiddleware, LLMCallScope, LLMMiddleware, RunMiddleware } from "../core/types/middleware.js";
import type { RunContext } from "../core/types/run.js";

/** 老工具结果收缩占位符前缀（幂等：已收缩的消息不再重复收缩） */
export const SHRUNK_MARK = "[工具结果已压缩";

export interface CompactionOptions {
  /** 触发阈值（token，估算与上次实测取大者，默认 24000；0 = 关闭） */
  maxInputTokens?: number;
  /** 尾部保留的最近消息数（轮边界交接的保底窗 + 老工具结果收缩的保护窗，默认 12） */
  keepRecent?: number;
  /**
   * 交接摘要生成器：接收被让出的轮次历史与 run 上下文，返回摘要文本（应用可注入
   * 结构化交接 prompt；不传则直接裁剪让出）。抛错降级为直接裁剪，不阻断 run。
   */
  summarize?: (dropped: ChatMessage[], ctx: RunContext) => Promise<string> | string;
  /** 自定义 token 估算（默认启发式：CJK ≈0.6 token/字、其余 ≈0.25 token/字符 + 每条消息开销） */
  estimateTokens?: (messages: ChatMessage[]) => number;
}

/** 默认 token 估算：按字符类别启发式（不精确，只为阈值触发；精确预算用自定义 estimateTokens） */
export function estimateTokensOf(messages: ChatMessage[]): number {
  let cjk = 0;
  let other = 0;
  const count = (s: string): void => {
    for (const ch of s) {
      if (ch >= "\u3000" && ch <= "\uffef") cjk++;
      else other++;
    }
  };
  for (const m of messages) {
    count(textContentOf(m.content));
    if (m.toolCalls) for (const c of m.toolCalls) count(c.arguments + c.name);
  }
  return Math.ceil(cjk * 0.6 + other * 0.25 + messages.length * 4);
}

/** 交接锚：跨调用记住让出段终点与摘要——新轮次追加进视图、摘要不重算（防每步重复生成） */
interface HandoffAnchor {
  /** full 坐标系中保底窗起点（user 轮边界；锚后消息全部保留在视图里） */
  boundary: number;
  /** full[boundary] 指纹：外层中间件改写前缀导致索引漂移时扫描重定位，找不到即锚失效回退全量 */
  fingerprint: string;
  /** 交接摘要消息（[历史摘要]…；纯裁剪时缺省） */
  handoffMsg?: ChatMessage;
  /** 本次交接是否生成了摘要（事件字段） */
  summarized: boolean;
}

interface RunState {
  /** 上次真实 promptTokens（usage 反馈比估算可靠；交接后清零等待下一次实测） */
  lastPromptTokens: number;
  anchor?: HandoffAnchor;
}

export class CompactionMiddleware implements AgentMiddleware {
  readonly name = "compaction";
  /** 运行中 run 的锚定状态（runId → 锚 + 实测计数）；run 收场即清理 */
  private readonly runs = new Map<string, RunState>();
  private readonly max: number;
  private readonly keep: number;
  private readonly estimate: (messages: ChatMessage[]) => number;

  constructor(private readonly options: CompactionOptions = {}) {
    this.max = options.maxInputTokens ?? 24000;
    this.keep = Math.max(2, options.keepRecent ?? 12);
    this.estimate = options.estimateTokens ?? estimateTokensOf;
  }

  onRun: RunMiddleware = async (scope, next) => {
    this.runs.set(scope.run.runId, { lastPromptTokens: 0 });
    try {
      await next();
    } finally {
      this.runs.delete(scope.run.runId);
    }
  };

  onLLMCall: LLMMiddleware = async (scope, next) => {
    const state = this.runs.get(scope.run.runId);
    if (state && this.max > 0) await this.applyCompaction(scope, state);
    await next();
    // 真实反馈：响应 usage 记录本次请求的实际规模，供下一次触发判定（估算的对照面）
    const promptTokens = scope.response?.usage?.promptTokens;
    if (state && promptTokens) state.lastPromptTokens = promptTokens;
  };

  /** 压缩主流程：锚重定位 → 首次/二次交接 → 老工具结果收缩 */
  private async applyCompaction(scope: LLMCallScope, state: RunState): Promise<void> {
    const full = scope.request.messages;
    if (state.anchor) {
      const located = resolveAnchor(full, state.anchor);
      if (located < 0) state.anchor = undefined; // 锚失效：回退全量重判
      else state.anchor.boundary = located;
    }
    let work = full;
    if (!state.anchor) {
      if (this.over(full, state)) work = await this.handoffFrom(full, scope.run, state);
    } else {
      // 锚定续窗：压缩视图派生自锚（而非全量历史），低于阈值也必须应用——
      // 否则每步又把全量历史发给模型，交接形同虚设
      work = deriveView(full, state.anchor);
      if (this.over(work, state)) work = await this.rehandoff(work, full, scope.run, state);
    }
    // 机制 3：仍超预算 → 收缩保底窗外的老工具结果（消息全保留、只缩内容）
    let shrunk = false;
    if (this.over(work, state)) {
      const shrinkFrom = Math.max(0, work.length - this.keep);
      work = work.map((m, i) => {
        if (
          i < shrinkFrom &&
          m.role === "tool" &&
          typeof m.content === "string" &&
          m.content.length > 0 &&
          !m.content.startsWith(SHRUNK_MARK)
        ) {
          shrunk = true;
          return { ...m, content: `${SHRUNK_MARK}（原 ${m.content.length} 字符）` };
        }
        return m;
      });
    }
    if (work !== full || shrunk) scope.request = { ...scope.request, messages: work };
  }

  /** 是否触发：实测与估算取大者达到阈值 */
  private over(messages: ChatMessage[], state: RunState): boolean {
    if (state.lastPromptTokens >= this.max) return true;
    return this.estimate(messages) >= this.max;
  }

  /** 首次交接：保底窗外的旧轮次让出（摘要或裁剪），建锚并发事件 */
  private async handoffFrom(full: ChatMessage[], ctx: RunContext, state: RunState): Promise<ChatMessage[]> {
    const { sysEnd, head } = systemHead(full);
    const boundary = this.dropBoundary(full, sysEnd, head);
    const dropped = full.slice(sysEnd, boundary);
    if (!dropped.length) return full; // 无 user 边界可让：放弃轮交接（老工具收缩兜底）
    const { text, summarized } = await this.summarizeDropped(dropped, ctx);
    const handoffMsg = text ? userMessage(`[历史摘要] ${text}`) : undefined;
    state.anchor = {
      boundary,
      fingerprint: fingerprintOf(full[boundary]),
      ...(handoffMsg ? { handoffMsg } : {}),
      summarized,
    };
    const view = [...head, ...(handoffMsg ? [handoffMsg] : []), ...full.slice(boundary)];
    state.lastPromptTokens = 0; // 实测属于交接前视图；清零等待实测交接后视图
    ctx.emit({
      type: "context_handoff",
      before: full.length,
      after: view.length,
      removed: dropped.length,
      summarized,
      tokens: this.estimate(full),
    });
    return view;
  }

  /**
   * 二次交接：视图再超限——旧摘要 + 中间轮次折叠为新摘要（递归交接），锚前移并发事件。
   * 只在折叠进新内容（新轮次）时执行，防止连续调用重复生成。
   */
  private async rehandoff(view: ChatMessage[], full: ChatMessage[], ctx: RunContext, state: RunState): Promise<ChatMessage[]> {
    const anchor = state.anchor!;
    const oldHandoffLen = anchor.handoffMsg ? 1 : 0;
    const { sysEnd: viewSysEnd, head } = systemHead(view);
    const newBoundary = this.dropBoundary(view, viewSysEnd, head);
    if (newBoundary <= viewSysEnd + oldHandoffLen) return view; // 无新轮次可折叠：跳过（防抖）
    const dropped = view.slice(viewSysEnd, newBoundary);
    const { text, summarized } = await this.summarizeDropped(dropped, ctx);
    const handoffMsg = text ? userMessage(`[历史摘要] ${text}`) : undefined;
    const nextView = [...head, ...(handoffMsg ? [handoffMsg] : []), ...view.slice(newBoundary)];
    // view 坐标 → full 坐标：view[viewSysEnd + oldHandoffLen + k] === full[anchor.boundary + k]
    const fullBoundary = anchor.boundary + (newBoundary - viewSysEnd - oldHandoffLen);
    state.anchor = {
      boundary: fullBoundary,
      fingerprint: fingerprintOf(full[fullBoundary]),
      ...(handoffMsg ? { handoffMsg } : {}),
      summarized,
    };
    state.lastPromptTokens = 0;
    ctx.emit({
      type: "context_handoff",
      before: view.length,
      after: nextView.length,
      removed: dropped.length - oldHandoffLen,
      summarized,
      tokens: this.estimate(view),
    });
    return nextView;
  }

  /**
   * 交接切割点：保底窗起点回退到 ≤ 窗口的最后一个允许边界（summarize 配置时允许
   * user/assistant 边界——纯 ReAct 循环也能交接；纯裁剪模式只允许 user 边界，任务
   * 输入绝不进入让出段）；起点视图仍超预算则逐轮前移（放弃更近的轮次）直到进预算。
   * 切割点最终必落在允许边界上——落不进时回退最后一个允许边界，宁可多让不拆配对。
   */
  private dropBoundary(messages: ChatMessage[], sysEnd: number, head: ChatMessage[]): number {
    // tool 消息前绝不切割（其 assistant(toolCalls) 必须同段）；纯裁剪模式只在 user 处切割
    const allowed = this.options.summarize ? (role: string) => role !== "tool" : (role: string) => role === "user";
    const boundaries: number[] = [];
    for (let i = sysEnd; i < messages.length; i++) {
      if (allowed(messages[i].role)) boundaries.push(i);
    }
    if (!boundaries.length) return sysEnd;
    let boundary = Math.max(sysEnd, messages.length - this.keep);
    // 回退到 ≤ 窗口起点的最后一个允许边界（boundaries 升序，取最大满足项）
    const candidates = boundaries.filter((idx) => idx <= boundary);
    if (candidates.length) boundary = candidates[candidates.length - 1];
    const fits = (from: number): boolean => this.estimate([...head, ...messages.slice(from)]) <= this.max;
    if (!fits(boundary)) {
      for (const idx of boundaries) {
        if (idx <= boundary) continue;
        boundary = idx;
        if (fits(idx)) break;
      }
    }
    if (!allowed(messages[boundary]?.role ?? "")) {
      boundary = boundaries[boundaries.length - 1];
    }
    return boundary;
  }

  /** 交接摘要生成（应用注入；抛错降级为直接裁剪，不阻断 run） */
  private async summarizeDropped(dropped: ChatMessage[], ctx: RunContext): Promise<{ text: string; summarized: boolean }> {
    if (!this.options.summarize) return { text: "", summarized: false };
    try {
      const text = (await this.options.summarize(dropped, ctx)).trim();
      return { text, summarized: Boolean(text) };
    } catch (e) {
      ctx.logger.warn("上下文交接摘要生成失败，降级为直接裁剪", { error: String(e) });
      return { text: "", summarized: false };
    }
  }
}

// ---------- 派生与锚定辅助 ----------

/** 头部 system 块（连续 system 消息）整体保留，返回 { sysEnd, head } */
function systemHead(messages: ChatMessage[]): { sysEnd: number; head: ChatMessage[] } {
  let sysEnd = 0;
  while (sysEnd < messages.length && messages[sysEnd].role === "system") sysEnd++;
  return { sysEnd, head: messages.slice(0, sysEnd) };
}

/** 已有锚的视图派生：头 + 交接摘要 + 锚后全部消息（新轮次随 full 增长自动进入视图） */
function deriveView(full: ChatMessage[], anchor: HandoffAnchor): ChatMessage[] {
  const { head } = systemHead(full);
  return [...head, ...(anchor.handoffMsg ? [anchor.handoffMsg] : []), ...full.slice(anchor.boundary)];
}

/** 锚重定位：精确位指纹命中直接用；漂移时扫描首个命中；无命中返回 -1（锚失效） */
function resolveAnchor(full: ChatMessage[], anchor: HandoffAnchor): number {
  if (anchor.boundary < full.length && fingerprintOf(full[anchor.boundary]) === anchor.fingerprint) {
    return anchor.boundary;
  }
  for (let i = 0; i < full.length; i++) {
    if (fingerprintOf(full[i]) === anchor.fingerprint) return i;
  }
  return -1;
}

/** 消息指纹：角色 + 配对 id + 文本长度与首尾片段 + toolCalls id（足够区分相邻消息） */
function fingerprintOf(message: ChatMessage): string {
  const text = textContentOf(message.content);
  const calls = message.toolCalls?.map((c) => c.id).join(",") ?? "";
  return `${message.role}:${message.toolCallId ?? ""}:${text.length}:${text.slice(0, 64)}:${text.slice(-64)}:${calls}`;
}

function userMessage(content: string): ChatMessage {
  return { role: "user", content };
}
