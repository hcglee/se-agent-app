# SE Agent

可扩展的通用 AI Agent：核心框架 + Electron 桌面应用。

基于 ReAct 模式的自主任务执行循环（规划 → 工具调用 → 观察 → 反思），支持 20+ 内置工具、MCP / A2A 协议接入、多模型适配，以及针对长任务的上下文自动压缩机制。

## 仓库结构

```
se-agent-app/
├── se-agent/          # 核心框架：Agent 运行时、工具体系、中间件、事件流
└── se-agent-desktop/  # 桌面端：多会话管理、过程可视化、审批交互
```

桌面端通过 `file:../se-agent` 依赖核心框架，两个目录需保持同级。

## 核心特性

- **Agent 运行时**：ReAct 执行循环、可插拔工具体系（文件读写、ripgrep 检索、命令执行、Git、符号搜索、待办、记忆等）、流式事件总线
- **危险操作审批**：写文件 / 编辑 / 命令 / Git 提交等操作挂起等待用户确认，产出结构化 diff 供决策，可一键还原
- **上下文自动压缩**：阈值触发、锚点续窗、结构化交接摘要注入新窗口，支撑超长任务持续执行
- **桌面端体验**：多会话持久化、执行过程「叙述 ↔ 工具组」交错时间线、完成后耗时折叠与结论突出、待办清单、工作区 Git 状态感知
- **协议与模型**：MCP、A2A 协议接入；OpenAI 兼容 API 多模型适配（含离线 Demo 模式）

## 快速开始

环境要求：Node.js ≥ 20

```bash
# 1. 构建核心框架
cd se-agent
npm install
npm run build

# 2. 启动桌面应用（开发模式）
cd ../se-agent-desktop
npm install
npm run dev
```

首次启动进入设置选择模型与 API Key，或使用离线 Demo 模式直接体验完整交互。

## 打包分发

```bash
cd se-agent-desktop
npm run dist:win     # Windows NSIS 安装包（x64）
npm run dist:linux   # Linux AppImage / deb
npm run pack:dir     # 免安装目录
```

## 开发

```bash
npm run typecheck    # 双 tsconfig 类型检查
npm run build        # 类型检查 + 构建
npm run test         # 单元测试
npm run test:ui      # UI 冒烟测试
```

## License

MIT
