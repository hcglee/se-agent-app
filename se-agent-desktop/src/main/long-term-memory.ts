import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import {
  cosineSimilarity,
  createTool,
  hashEmbedding,
  textContentOf,
  type AgentMiddleware,
  type ChatMessage,
  type LLMMiddleware,
  type LLMRequest,
  type Model,
  type RunMiddleware,
  type Tool,
  type VectorItem,
  type VectorSearchHit,
} from "se-agent";

/**
 * 跨会话长期记忆（应用层自研，接框架端口实现）：
 *
 * - FileVectorStore：VectorStore 端口的 JSON 持久化实现（向量存 dataDir，重启可恢复）；
 *   向量化默认用框架 hashEmbedding（确定性、零外部服务），后续可无缝换成 embedding 服务。
 * - LongTermMemoryMiddleware：AgentMiddleware 实现（教程 09 章配方）：
 *     · onLLMCall——按当前用户输入检索 top-k 事实，注入 system（"[长期记忆]" 区块）；
 *     · onRun——run 成功后用模型从本轮新消息中抽取持久事实（JSON），去重入库；
 *       任何失败都经 scope.warnings 以非致命告警透出，不阻断 run；
 *     · tools——save_memory（用户说"记住 X"时模型显式写入）/ memory_search（按需检索）。
 *
 * 评分口径：cosine 相似度 ≥ 0.9 视为重复事实（跳过入库）；注入阈值由 minScore 控制。
 */

export interface LongTermMemoryOptions {
  /** 事实库 JSON 文件路径（目录不存在会自动创建） */
  storePath: string;
  /** 摘要/抽取模型；不传则关闭 run 后自动抽取（显式 save_memory 仍可用） */
  model?: Model;
  /** 向量化函数（写入与检索必须同一函数） */
  embed?: (text: string) => number[];
  /** 注入条数上限（默认 3） */
  topK?: number;
  /** 注入最低相关度（默认 0.08） */
  minScore?: number;
  /** 注入区块字符上限（默认 1200） */
  maxChars?: number;
  /** 事实库容量上限（默认 500；超出淘汰最早写入的低频条目） */
  capacity?: number;
}

const DEFAULT_TOP_K = 3;
const DEFAULT_MIN_SCORE = 0.08;
const DEFAULT_MAX_CHARS = 1200;
const DEFAULT_CAPACITY = 500;
/** 与既有事实相似度达到该值的候选视为重复 */
const DUPLICATE_SCORE = 0.9;

// ---------- FileVectorStore：VectorStore 端口的持久化实现 ----------

interface StoredSnapshot {
  version: 1;
  items: VectorItem[];
}

export class FileVectorStore {
  private items: VectorItem[] = [];
  private loaded = false;

  constructor(
    private readonly filePath: string,
    private readonly capacity = DEFAULT_CAPACITY,
  ) {}

  async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch {
      return; // 首次使用：文件不存在即空库
    }
    try {
      const parsed = JSON.parse(raw) as StoredSnapshot;
      if (parsed?.version === 1 && Array.isArray(parsed.items)) {
        this.items = parsed.items.filter(
          (item) => typeof item?.id === "string" && typeof item?.text === "string" && Array.isArray(item?.vector),
        );
      }
    } catch {
      // 文件损坏：从空库开始，下次写入覆盖
      this.items = [];
    }
  }

  size(): number {
    return this.items.length;
  }

  all(): readonly VectorItem[] {
    return this.items;
  }

  async add(item: VectorItem): Promise<boolean> {
    await this.load();
    const duplicate = this.items.some((existing) => cosineSimilarity(item.vector, existing.vector) >= DUPLICATE_SCORE);
    if (duplicate) return false;
    this.items.push(item);
    if (this.items.length > this.capacity) this.items.shift();
    await this.persist();
    return true;
  }

  async query(vector: number[], k: number): Promise<VectorSearchHit[]> {
    await this.load();
    return this.items
      .map((item) => ({ ...item, score: cosineSimilarity(vector, item.vector) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, Math.max(0, k));
  }

  private async persist(): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    const snapshot: StoredSnapshot = { version: 1, items: this.items };
    const tmp = `${this.filePath}.tmp`;
    await writeFile(tmp, JSON.stringify(snapshot), "utf8");
    await rename(tmp, this.filePath);
  }
}

// ---------- 长期记忆中间件 ----------

const EXTRACT_SYSTEM =
  "你负责从对话中提取值得跨会话长期记住的事实。只提取：用户的身份/偏好、项目与团队事实、" +
  '明确做出的决定、明确要求的记住事项。输出 JSON 数组，元素形如 {"content": "一句中文事实", "tags": ["标签"]}；' +
  "没有值得记住的内容时输出 []。只输出 JSON，不要解释。";

export class LongTermMemoryMiddleware implements AgentMiddleware {
  readonly name = "long-term-memory";
  readonly tools: Tool[];
  readonly onLLMCall?: LLMMiddleware;
  readonly onRun?: RunMiddleware;

  private readonly store: FileVectorStore;
  private readonly model?: Model;
  private readonly embed: (text: string) => number[];
  private readonly topK: number;
  private readonly minScore: number;
  private readonly maxChars: number;

  constructor(options: LongTermMemoryOptions) {
    this.store = new FileVectorStore(options.storePath, options.capacity ?? DEFAULT_CAPACITY);
    this.model = options.model;
    this.embed = options.embed ?? ((text) => hashEmbedding(text));
    this.topK = options.topK ?? DEFAULT_TOP_K;
    this.minScore = options.minScore ?? DEFAULT_MIN_SCORE;
    this.maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
    this.tools = [this.createSaveTool(), this.createSearchTool()];

    this.onLLMCall = async (scope, next) => {
      if (!scope.run.resumed && scope.run.input) {
        const block = await this.injectionBlock(scope.run.input);
        if (block) scope.request = appendToSystemPrompt(scope.request, block);
      }
      await next();
    };

    this.onRun = async (scope, next) => {
      await next();
      const result = scope.result;
      const fresh = scope.messages ?? [];
      if (!this.model || result?.status !== "completed" || fresh.length === 0) return;
      try {
        const facts = await this.extractFacts(fresh);
        for (const fact of facts) await this.remember(fact.content, fact.tags);
      } catch (error) {
        scope.warnings.push({
          kind: "memory",
          message: "长期记忆抽取失败，本轮对话不会写入跨会话记忆。",
          error: String(error),
        });
      }
    };
  }

  /** 按查询文本检索事实（返回裁剪到 maxChars 的注入区块；无命中返回空串） */
  async injectionBlock(query: string): Promise<string> {
    const hits = (await this.store.query(this.embed(query), this.topK)).filter((hit) => hit.score >= this.minScore);
    if (!hits.length) return "";
    const lines: string[] = [];
    let chars = 0;
    for (const [index, hit] of hits.entries()) {
      const line = `${index + 1}. ${hit.text}（相关度 ${hit.score.toFixed(2)}）`;
      if (chars + line.length > this.maxChars) break;
      lines.push(line);
      chars += line.length;
    }
    return lines.length
      ? `\n\n[长期记忆（用户此前明确告知或确认的跨会话事实，仅供回答参考）]\n${lines.join("\n")}`
      : "";
  }

  /** 显式写入一条事实；重复（相似度 ≥ 0.9）返回 false */
  async remember(text: string, tags: string[] = []): Promise<boolean> {
    const trimmed = text.trim();
    if (!trimmed) return false;
    return this.store.add({
      id: `mem-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      text: trimmed,
      vector: this.embed(trimmed),
      meta: tags.length ? { tags } : undefined,
    });
  }

  /** 从本次 run 的新增消息中抽取持久事实 */
  async extractFacts(messages: ChatMessage[]): Promise<Array<{ content: string; tags: string[] }>> {
    if (!this.model) return [];
    const transcript = messages
      .filter((message) => message.role === "user" || message.role === "assistant")
      .map((message) => `${message.role}: ${textContentOf(message.content).slice(0, 3000)}`)
      .join("\n")
      .slice(-6000);
    if (!transcript.trim()) return [];
    const response = await this.model.complete({
      messages: [
        { role: "system", content: EXTRACT_SYSTEM },
        { role: "user", content: transcript },
      ],
      temperature: 0.1,
    });
    return parseFacts(textContentOf(response.message.content));
  }

  private createSaveTool(): Tool {
    const middleware = this;
    return createTool({
      name: "save_memory",
      description: "把用户明确要求长期记住的事实写入跨会话记忆（重启后仍可用）。用户说「记住…/记一下…」时调用。",
      schema: z.object({
        content: z.string().min(1).describe("要记住的事实，一句完整中文陈述"),
        tags: z.array(z.string()).optional().describe("可选标签，如 项目、偏好"),
      }),
      async execute({ content, tags }) {
        const stored = await middleware.remember(content, tags ?? []);
        return {
          content: stored ? `已记住：${content}` : "记忆库中已有内容相近的记录，未重复保存。",
          data: { stored },
        };
      },
    });
  }

  private createSearchTool(): Tool {
    const middleware = this;
    return createTool({
      name: "memory_search",
      description: "检索跨会话长期记忆。当用户问「我之前说过/记过什么」或需要历史事实时调用。",
      schema: z.object({
        query: z.string().min(1).describe("检索关键词或自然语言问题"),
      }),
      async execute({ query }) {
        const block = await middleware.injectionBlock(query);
        return {
          content: block ? block.replace(/^\n\n\[长期记忆[^\]]*\]\n/, "") : "长期记忆中没有相关内容。",
        };
      },
    });
  }
}

// ---------- 请求改写与事实解析 ----------

/** 把追加文本挂到 system 提示词末尾（与框架 injectAfterSystem 同语义，应用层自有副本） */
function appendToSystemPrompt(request: LLMRequest, text: string): LLMRequest {
  const messages = [...request.messages];
  const systemIndex = messages.findIndex((message) => message.role === "system");
  if (systemIndex >= 0) {
    const system = messages[systemIndex];
    messages[systemIndex] = { ...system, content: `${textContentOf(system.content)}${text}` };
  } else {
    messages.unshift({ role: "system", content: text.trim() });
  }
  return { ...request, messages };
}

export function parseFacts(raw: string): Array<{ content: string; tags: string[] }> {
  const jsonText = raw.replace(/^```(?:json)?\s*|\s*```$/g, "").trim();
  const start = jsonText.indexOf("[");
  const end = jsonText.lastIndexOf("]");
  if (start < 0 || end <= start) return [];
  try {
    const parsed: unknown = JSON.parse(jsonText.slice(start, end + 1));
    if (!Array.isArray(parsed)) return [];
    const facts: Array<{ content: string; tags: string[] }> = [];
    for (const item of parsed) {
      if (typeof item !== "object" || item === null) continue;
      const content = String((item as { content?: unknown }).content ?? "").trim();
      if (!content) continue;
      const tags = Array.isArray((item as { tags?: unknown }).tags)
        ? (item as { tags: unknown[] }).tags.map(String).slice(0, 4)
        : [];
      facts.push({ content, tags });
    }
    return facts.slice(0, 8);
  } catch {
    return [];
  }
}
