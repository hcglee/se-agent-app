# SE Agent Desktop — 第一个演示版

Electron + React + TypeScript 桌面工作台，Agent 部分直接运行 `se-agent`，不是前端模拟聊天。

## 已实现

- Windows / Linux 共用代码与 Electron 打包配置。
- 左侧任务列表、搜索、按时间分组、新建/切换/删除。
- 居中欢迎页、示例任务、流式 Markdown 回答。
- 思考增量折叠、工具调用参数/结果、失败与取消状态。
- 按 `sessionId` 隔离的多会话运行；切走会话不会中断任务。
- `run.abort()` 停止生成；同一会话下一轮等待上一轮记忆收尾。
- `BufferMemory` + `JsonFileStore` 跨轮与重启后模型上下文恢复。
- 独立的 UI 转录存储：标题、消息状态和工具卡片。
- 模型设置：本地演示 / OpenAI 兼容端点、连接测试、密钥安全存储。
- 自定义标题栏、窗口控制、键盘快捷键和基础安全配置。
- 插件 API v1：从本地目录/ZIP 安装第三方扩展，启用/禁用/卸载；插件可注册 Agent 工具、中间件、系统提示片段和独立工作区视图。

尚未实现：文件附件、任意 shell、浏览器控制、HITL 审批 UI、技能/MCP 管理、插件市场与 npm 依赖自动安装、自动更新。界面没有为这些功能放置不可用的假入口。

## 开发运行

当前联调布局（验证基线为 `se-agent@5229177a121e954cf0dd8d3bdd79925cbc1dad38`）：

```text
/workspace/
├── se-agent/           # 框架源码
└── se-agent-desktop/   # 本工程
```

首次源码联调：

```bash
cd ../se-agent
npm install
npm run build

cd ../se-agent-desktop
npm install
npm run dev
```

如果使用独立副本，请先将 `package.json` 中的 `se-agent` 改为可访问的 Git 地址或已发布版本。当前 `file:../se-agent` 只适用于上述同级目录布局。

无显示环境的 Linux：

```bash
xvfb-run -a npm run dev
```

浏览器交互预览（复用同一个真实 `AgentRuntime`，使用 HTTP/SSE，不是静态 Mock）：

```bash
npm run preview:web
# 打开 http://127.0.0.1:4173
```

可用 `PORT` 和 `SE_DESKTOP_DATA_DIR` 环境变量覆盖端口与预览数据目录。浏览器模式不提供窗口控制、打开本机目录等桌面专属能力；默认只监听 `127.0.0.1`，不要在没有访问控制的情况下暴露到公网。

## 模型配置

默认使用内置的本地演示模型。它在 `127.0.0.1` 的随机端口启动 OpenAI 兼容 SSE 服务，经过真实的 `createModel`、SSE 解析、ReAct 循环和工具执行，但只提供预置演示回答，不是通用大模型。

可在“模型与连接”中切换到任意 Chat Completions 服务，例如：

```text
Base URL: https://api.deepseek.com/v1
Model:    deepseek-chat
API Key:  你的密钥
```

也可通过环境变量提供初始配置：

```bash
export SE_BASE_URL="https://api.deepseek.com/v1"
export SE_API_KEY="sk-..."
export SE_MODEL="deepseek-chat"
```

设置保存后，下一条消息使用新配置。API Key 不通过 IPC 返回渲染进程。Electron `safeStorage` 可用时加密保存；Linux 无可用密钥环时仅保留在当前进程内，并显示提示。

## 验证

```bash
npm run typecheck
npm test
npm run build
```

集成测试会真实启动本地 SSE 模型和 `se-agent`，覆盖工具调用、跨轮记忆、运行时重启恢复、取消、转录持久化，以及插件安装/重启加载/桥接/卸载和真实插件工具调用。

UI 冒烟测试（需要显示环境，无显示时用 `xvfb-run -a npm run test:ui`）会实际启动 Electron，点击示例任务、等待工具完成、打开设置并截图到 `artifacts/`。

## 打包

```bash
# 当前 Linux 平台的免安装目录
npm run pack:dir

# Linux AppImage + deb（x64）
npm run dist:linux

# Windows NSIS 安装包（在 Windows x64 或相应 CI 上执行）
npm run dist:win
```

产物位于 `dist/`。Windows NSIS 安装包建议使用 `windows-latest` GitHub Actions（见 `.github/workflows/build-windows.yml`）或 Windows 本机打包。第一版尚未做代码签名，Windows SmartScreen 可能提示发布者未知。

本次交付的验证范围：Linux x64 类型检查、6 项自动化测试、真实 Agent 插件工具调用、浏览器与 Electron 插件闭环、Electron 开发版和 `linux-unpacked` 打包版 UI 冒烟测试通过；AppImage 与 deb 已构建。Windows x64 可生成 `win-unpacked` 产物，但当前 Linux 环境缺少 Wine，未生成 NSIS 安装程序，也未完成 Windows 实机运行验证。

## 数据位置

- Linux：`~/.config/se-agent-desktop/`
- Windows：`%APPDATA%/se-agent-desktop/`

其中：

- `conversations/`：UI 转录与标题。
- `agent-store/`：se-agent 的模型消息与运行记录。
- `settings.json`：非敏感模型配置和加密后的密钥。
- `plugins/`：已安装插件及其 `data/` 数据目录。
- `plugin-settings.json`：插件启用状态与安装来源。

可在设置中点击“打开本地数据目录”。删除任务会同时删除对应 UI 转录和框架会话文件。

## 架构边界

- `src/main/agent-runtime.ts`：Agent 装配、运行控制与业务转录更新。
- `src/main/agent-event-adapter.ts`：唯一理解框架事件类的传输适配层，输出业务 DTO。
- `src/main/conversation-store.ts`：UI 会话投影。
- `src/main/settings.ts`：模型配置与密钥存储。
- `src/main/plugins/plugin-manager.ts`：清单校验、ZIP/目录安装、模块生命周期、Agent 贡献收集和视图文档。
- `src/main/plugins/plugin-bridge.ts`：界面插件白名单桥与权限复核。
- `src/main/index.ts`：插件 IPC 与 `se-plugin://` 独立视图来源。
- `src/preload/`：最小白名单 IPC API；不向插件 frame 暴露。
- `src/renderer/`：React 界面，不直接接触 Node、API Key 或框架类。
- `src/renderer/src/plugins/PluginView.tsx`：无同源权限的插件 iframe 与消息桥。
- `src/shared/types.ts`、`src/shared/plugin-types.ts`：可跨 IPC/SSE 序列化的业务 DTO、事件协议和插件 API。

前端和 preload 不导入 `se-agent`，不处理框架原始事件名或类实例。`tests/business-boundary.test.ts` 会自动检查这条边界；真实 Agent 集成测试也会校验每个发送给前端的事件都是白名单内的普通对象。

## 插件开发

插件入口为侧栏“插件”，可安装本地目录或 ZIP；浏览器预览可直接上传 ZIP 或安装 Hello 示例。启用后，后端工具/中间件/提示词在下一次 Agent 任务生效，视图从插件卡片打开。

清单、权限、后端 `activate(ctx)`、`apply(ctx)`、界面桥和安全边界见 [PLUGIN_DEVELOPMENT.md](./PLUGIN_DEVELOPMENT.md)。当前 API v1 不兼容 DSH/Cordis 或 VS Code 插件包，也不提供 npm 依赖自动安装和细粒度 UI 插槽。

框架接入问题见 [FRAMEWORK_FEEDBACK.md](./FRAMEWORK_FEEDBACK.md)。
