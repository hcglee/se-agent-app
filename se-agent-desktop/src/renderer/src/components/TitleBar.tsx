import { Minus, PanelLeft, Square, X } from "lucide-react";
import { isElectron } from "../api";

interface TitleBarProps {
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
}

export function TitleBar({ sidebarOpen, onToggleSidebar }: TitleBarProps) {
  return (
    <header className="titlebar">
      <div className="titlebar-left">
        <button
          className={`titlebar-icon ${sidebarOpen ? "is-active" : ""}`}
          onClick={onToggleSidebar}
          aria-label={sidebarOpen ? "收起侧栏" : "展开侧栏"}
          title="切换侧栏"
        >
          <PanelLeft size={16} />
        </button>
        <span className="titlebar-separator" />
        <span className="workspace-name">个人工作区</span>
      </div>
      <div className="window-title">SE Agent</div>
      {isElectron ? (
        <div className="window-controls">
          <button
            className="window-control"
            onClick={() => window.desktop?.minimizeWindow()}
            aria-label="最小化"
          >
            <Minus size={16} />
          </button>
          <button
            className="window-control"
            onClick={() => window.desktop?.maximizeWindow()}
            aria-label="最大化或还原"
          >
            <Square size={13} />
          </button>
          <button
            className="window-control close"
            onClick={() => window.desktop?.closeWindow()}
            aria-label="关闭"
          >
            <X size={17} />
          </button>
        </div>
      ) : (
        <span className="web-preview-label">浏览器交互预览</span>
      )}
    </header>
  );
}
