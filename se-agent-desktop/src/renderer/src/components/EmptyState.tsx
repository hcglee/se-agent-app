import { Clock3, MessageSquareText, Sparkles } from "lucide-react";
import { BrandMark } from "./BrandMark";

export const EXAMPLE_PROMPTS = [
  {
    icon: Clock3,
    label: "查看当前时间",
    prompt: "现在几点？调用工具告诉我本机时间。",
  },
  {
    icon: Sparkles,
    label: "了解框架能力",
    prompt: "用三句话介绍 se-agent 的事件流和工具调用。",
  },
  {
    icon: MessageSquareText,
    label: "验证会话记忆",
    prompt: "记住：我正在开发一个跨平台 Agent 桌面软件。下一条消息会测试你能否读取上下文。",
  },
];

export function EmptyState() {
  return (
    <div className="empty-state">
      <div className="empty-heading">
        <div className="empty-title-row">
          <div className="empty-symbol"><BrandMark size={38} /></div>
          <h1>从一个任务开始</h1>
        </div>
        <p>se-agent 驱动的本地桌面工作区</p>
      </div>
    </div>
  );
}

export function ExampleSuggestions({ onPick }: { onPick: (prompt: string) => void }) {
  return (
    <div className="welcome-suggestions">
      <div className="prompt-suggestions">
        {EXAMPLE_PROMPTS.map(({ icon: Icon, label, prompt }) => (
          <button key={label} onClick={() => onPick(prompt)}>
            <Icon size={15} />
            <span>{label}</span>
          </button>
        ))}
      </div>
      <div className="empty-capabilities">
        <span>流式输出</span>
        <i />
        <span>工具调用</span>
        <i />
        <span>会话记忆</span>
        <i />
        <span>本地存储</span>
      </div>
    </div>
  );
}
