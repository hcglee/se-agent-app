import { ArrowUp, LoaderCircle, Paperclip, Square } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { FileNode, PublicSettings, WorkspaceInfo } from "@shared/types";
import { api } from "../api";

interface ComposerProps {
  value: string;
  onChange: (value: string) => void;
  onSend: () => void;
  onStop: () => void;
  running: boolean;
  disabled?: boolean;
  settings?: PublicSettings;
  centered?: boolean;
  inputRef?: React.RefObject<HTMLTextAreaElement | null>;
  /** 打开的工作区：存在时启用 @文件提及下拉 */
  workspace?: WorkspaceInfo | null;
}

interface MentionState {
  /** 正在编辑的 @token 起始位置（含 @） */
  start: number;
  token: string;
  candidates: FileNode[];
}

/** 解析光标前的 @token（@路径，可含 ./- 与多级目录） */
function activeMention(value: string, caret: number): { start: number; token: string } | null {
  const before = value.slice(0, caret);
  const match = /(^|[\s（(【"'`])@([\w][\w./-]*)$/.exec(before);
  if (!match) return null;
  const at = before.length - match[2].length - 1;
  return { start: at, token: match[2] };
}

export function Composer({
  value,
  onChange,
  onSend,
  onStop,
  running,
  disabled,
  settings,
  centered,
  inputRef,
  workspace,
}: ComposerProps) {
  const localRef = useRef<HTMLTextAreaElement>(null);
  const textareaRef = inputRef ?? localRef;
  const [mention, setMention] = useState<MentionState | null>(null);
  const [highlight, setHighlight] = useState(0);
  const [busyMention, setBusyMention] = useState(false);

  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = "auto";
    textarea.style.height = `${Math.min(textarea.scrollHeight, 200)}px`;
  }, [value, textareaRef]);

  const refreshMention = async (text: string, caret: number): Promise<void> => {
    if (!workspace) {
      setMention(null);
      return;
    }
    const parsed = activeMention(text, caret);
    if (!parsed) {
      setMention(null);
      return;
    }
    const slash = parsed.token.lastIndexOf("/");
    const dir = slash >= 0 ? parsed.token.slice(0, slash) : ".";
    const prefix = (slash >= 0 ? parsed.token.slice(slash + 1) : parsed.token).toLowerCase();
    setBusyMention(true);
    try {
      const nodes = await api.listWorkspaceDir(dir);
      const candidates = nodes
        .filter((node) => node.name.toLowerCase().startsWith(prefix))
        .slice(0, 8);
      setMention(candidates.length ? { ...parsed, candidates } : null);
      setHighlight(0);
    } catch {
      setMention(null);
    } finally {
      setBusyMention(false);
    }
  };

  const applyMention = (node: FileNode): void => {
    if (!mention) return;
    const textarea = textareaRef.current;
    const caret = textarea?.selectionStart ?? value.length;
    const suffix = node.kind === "dir" ? "/" : " ";
    const next = `${value.slice(0, mention.start)}@${node.path}${suffix}${value.slice(caret)}`;
    onChange(next);
    setMention(null);
    requestAnimationFrame(() => {
      const position = mention.start + 1 + node.path.length + suffix.length;
      textareaRef.current?.setSelectionRange(position, position);
      textareaRef.current?.focus();
      if (node.kind === "dir") void refreshMention(next, position);
    });
  };

  const handleChange = (next: string): void => {
    onChange(next);
    const textarea = textareaRef.current;
    const caret = textarea?.selectionStart ?? next.length;
    void refreshMention(next, caret);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (mention) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const delta = event.key === "ArrowDown" ? 1 : -1;
        setHighlight((current) => (current + delta + mention.candidates.length) % mention.candidates.length);
        return;
      }
      if (event.key === "Tab" || (event.key === "Enter" && !event.nativeEvent.isComposing)) {
        event.preventDefault();
        applyMention(mention.candidates[highlight]);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setMention(null);
        return;
      }
    }
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (!running && value.trim()) onSend();
    }
  };

  return (
    <div className={`composer-wrap ${centered ? "centered" : "docked"}`}>
      <div className="composer">
        {mention ? (
          <div className="mention-popover">
            {busyMention ? <div className="mention-note">读取目录…</div> : null}
            {mention.candidates.map((node, index) => (
              <button
                key={node.path}
                className={`mention-item ${index === highlight ? "active" : ""}`}
                onMouseEnter={() => setHighlight(index)}
                onClick={() => applyMention(node)}
              >
                <span className={`mention-kind ${node.kind}`}>{node.kind === "dir" ? "目录" : "文件"}</span>
                <span className="mention-path">{node.path}</span>
              </button>
            ))}
            <div className="mention-note">↑↓ 选择 · Tab 补全 · Esc 关闭</div>
          </div>
        ) : null}
        <textarea
          ref={textareaRef}
          rows={1}
          value={value}
          onChange={(event) => handleChange(event.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={running ? "Agent 正在执行…" : "描述你的任务，Enter 发送，Shift + Enter 换行，@ 引用文件"}
          aria-label="消息输入"
          disabled={disabled}
        />
        <div className="composer-toolbar">
          <div className="composer-tools-left">
            <button
              className="composer-icon"
              title="附件将在后续版本开放"
              aria-label="附件暂未开放"
              disabled
            >
              <Paperclip size={17} />
            </button>
            <span className="composer-hint">
              {workspace ? `工作区 ${workspace.name} · @ 引用文件` : "本地会话 · 可中断"}
            </span>
          </div>
          <div className="composer-tools-right">
            <span className="model-chip" title="在模型设置中切换">
              <span className={`model-dot ${settings?.mode ?? "demo"}`} />
              {settings?.mode === "demo" ? "演示模型" : settings?.model ?? "读取配置"}
            </span>
            {running ? (
              <button className="send-button stop" onClick={onStop} title="停止生成" aria-label="停止生成">
                <Square size={13} fill="currentColor" />
              </button>
            ) : (
              <button
                className="send-button"
                onClick={onSend}
                disabled={!value.trim() || disabled}
                title="发送消息"
                aria-label="发送消息"
              >
                {disabled ? <LoaderCircle size={17} className="spin" /> : <ArrowUp size={19} />}
              </button>
            )}
          </div>
        </div>
      </div>
      <div className="composer-disclaimer">
        Agent 可能会犯错。重要操作与生成内容请确认后再使用。
      </div>
    </div>
  );
}
