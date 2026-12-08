import { textContentOf, type ChatMessage, type CompressionOutcome, type MemoryCompressor, type Model, type RunContext } from "se-agent";

/**
 * 结构化事实压缩器（应用层自研，实现框架 MemoryCompressor 端口）：
 *
 * 相比框架内置 SummarizeCompressor 的"一段摘要"，本实现把被压缩的旧对话整理成
 * 分区摘要（用户身份与偏好 / 项目与事实 / 已做决定 / 未决事项），并把工具调用与
 * 其结果视为原子块——tool 消息永远跟随发起它的 assistant(toolCalls) 进入摘要或
 * 保留区，不会拆散。摘要失败降级为直接截断，不阻断 run（与内置实现同契约）。
 *
 * 通过 MemoryMiddleware 的 compression.compressor 接入。
 */

const FACT_SYSTEM =
  "你是对话历史压缩器。把下面的对话整理为分区摘要，供后续对话作为背景。必须用以下四个小节，" +
  "每节用一行标题 + 若干条要点；没有内容的节写「无」：\n" +
  "【用户身份与偏好】姓名、称呼、语言、明确偏好\n" +
  "【项目与事实】项目名、技术栈、团队、数据等客观事实（数字、编号、名称原样保留）\n" +
  "【已做决定】用户确认的方案与结论\n" +
  "【未决事项】进行中、待确认、被搁置的问题\n" +
  "只输出摘要正文，不要前言或解释，总量控制在 600 字以内。";

export class StructuredFactCompressor implements MemoryCompressor {
  constructor(
    private readonly model: Model,
    private readonly keepRecent = 8,
  ) {}

  async compress(messages: ChatMessage[], ctx: RunContext): Promise<CompressionOutcome> {
    const cut = cutIndex(messages, this.keepRecent);
    if (cut <= 0) return { messages }; // 保留区已达全部历史：返回原数组 = no-op
    const oldPart = messages.slice(0, cut);
    try {
      const summary = await this.summarize(oldPart);
      return {
        messages: [
          { role: "user" as const, content: `[早前对话摘要]\n${summary}` },
          ...messages.slice(cut),
        ],
        summarized: true,
      };
    } catch (error) {
      // 摘要是优化不是正确性：失败降级为直接截断，不阻断本次 run
      ctx.logger.warn("长期记忆摘要压缩失败，降级为截断", { error: String(error) });
      return { messages: messages.slice(cut) };
    }
  }

  private async summarize(oldPart: ChatMessage[]): Promise<string> {
    const transcript = renderTranscript(oldPart);
    const response = await this.model.complete({
      messages: [
        { role: "system", content: FACT_SYSTEM },
        { role: "user", content: transcript },
      ],
      temperature: 0.2,
    });
    return textContentOf(response.message.content);
  }
}

/**
 * 切割点：保留最近 keepRecent 条；切割点落在 tool 消息上时左移，
 * 把它与其 assistant(toolCalls) 一起留在保留区（配对不拆散）。
 */
function cutIndex(messages: ChatMessage[], keepRecent: number): number {
  let cut = messages.length - keepRecent;
  while (cut > 0 && messages[cut].role === "tool") cut--;
  return cut;
}

/** 渲染旧历史为模型可读的对话文本；tool 消息标注其归属（handoff-compressor 复用） */
export function renderTranscript(messages: ChatMessage[]): string {
  const lines: string[] = [];
  let lastToolCallId: string | undefined;
  for (const message of messages) {
    if (message.role === "assistant") {
      const calls = message.toolCalls?.map((call) => `${call.name}(${call.arguments})`).join("; ");
      lastToolCallId = message.toolCalls?.at(-1)?.id;
      lines.push(calls ? `assistant: [发起工具调用] ${calls}` : `assistant: ${textContentOf(message.content)}`);
      continue;
    }
    if (message.role === "tool") {
      const owner = message.toolCallId && message.toolCallId === lastToolCallId ? "" : `（对应调用 ${message.toolCallId ?? "?"}）`;
      lines.push(`tool${owner}: ${textContentOf(message.content)}`);
      continue;
    }
    lines.push(`${message.role}: ${textContentOf(message.content)}`);
  }
  return lines.join("\n").slice(-8000);
}
