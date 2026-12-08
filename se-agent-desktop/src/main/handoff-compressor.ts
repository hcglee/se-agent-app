import { textContentOf, type ChatMessage, type Model, type RunContext } from "se-agent";
import { renderTranscript } from "./structured-compressor.js";

/**
 * 结构化交接摘要生成器（接框架 CompactionMiddleware 的 summarize 端口）：
 *
 * 长任务上下文接近极限时，被让出的旧轮次不做成一段泛摘要，而是整理成六段式
 * 「交接文档」——接手的模型带着完整工作状态继续开工（先交接，再开工）：
 * 任务意图 / 已完成与产物 / 进行中 / 关键决策与约束 / 踩坑与教训 / 下一步行动。
 *
 * 经 AgentRuntime 的 CompactionMiddleware({ summarize }) 注入；失败由框架侧降级为
 * 直接裁剪（不阻断 run）。
 */

const HANDOFF_SYSTEM =
  "你是编码任务的上下文交接器。对话即将超出上下文窗口，请把下面的旧对话整理成交接摘要，" +
  "让接手的模型带着完整工作状态继续开工。必须用以下六个小节，每节一行标题 + 若干条要点，" +
  "没有内容的节写「无」：\n" +
  "【任务意图】用户要做什么、验收标准与约束\n" +
  "【已完成与产物】已完成的工作、改动过的文件路径与关键位置\n" +
  "【进行中】当前正在做的步骤与最后状态\n" +
  "【关键决策与约束】已确认的方案、技术约定、不要改动的部分\n" +
  "【踩坑与教训】已发现的错误、失败尝试与注意事项\n" +
  "【下一步行动】接手后按序要做的事\n" +
  "只输出摘要正文，不要前言或解释；文件路径、函数名、数字、命令原样保留，总量控制在 800 字以内。";

export function structuredHandoffSummarizer(model: Model) {
  return async (dropped: ChatMessage[], _ctx: RunContext): Promise<string> => {
    const response = await model.complete({
      messages: [
        { role: "system", content: HANDOFF_SYSTEM },
        { role: "user", content: renderTranscript(dropped) },
      ],
      temperature: 0.2,
    });
    return textContentOf(response.message.content);
  };
}
