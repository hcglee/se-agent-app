# SE Agent 插件开发 API v1

本版参考 DeepSeek Harness 的 `apply(ctx)`、服务贡献与卸载清理思想，以及 VS Code 的清单贡献点、按需启用和隔离 Webview 形式。当前是桌面应用自己的稳定边界，不直接兼容 DSH/Cordis 或 VS Code 插件。

## 信任与安全边界

- **后端插件是用户明确安装并信任的本地 Node 代码**，与 Electron 主进程拥有相近的文件、网络和 Agent 权限。`permissions` 是用途声明和 API 检查，不是恶意代码沙箱。
- **界面插件运行在独立来源、`sandbox="allow-scripts"` 的 iframe 中**，没有同源访问、Node、Electron IPC、弹窗、表单或顶层导航权限。宿主通过独立文档响应下发严格 CSP，不继承主界面的脚本策略。
- 界面只能通过 `window.sePlugin.request()` 调用宿主白名单方法；后端按视图所属插件再次检查权限。
- 不加载远程脚本或远程界面资源。当前入口必须是插件包内自包含 HTML。
- 暂不支持自动安装 npm 依赖。后端插件请使用 JS、宿主提供的 se-agent 类型/工具结构，或自行打包依赖。

## 包结构

```text
my-plugin/
├── package.json
├── index.js          # 可选，后端入口
└── ui/
    └── panel.html    # 可选，界面入口
```

`package.json`：

```json
{
  "name": "my-agent-plugin",
  "version": "1.0.0",
  "description": "我的扩展",
  "main": "index.js",
  "seAgent": {
    "apiVersion": 1,
    "id": "example.my",
    "name": "我的扩展",
    "main": "index.js",
    "permissions": ["agent:tools", "agent:prompt"],
    "contributes": {
      "views": [
        { "id": "panel", "title": "我的面板", "entry": "ui/panel.html" }
      ]
    }
  }
}
```

- `id`：2–81 位小写字母、数字、`.`、`_`、`-`。
- `version`：语义化版本。
- `main`：可选；不提供时只贡献界面。
- `permissions`：见下表。
- `views`：最多 12 个，`entry` 必须是包内 `.html`。

| 权限 | 能力 |
|---|---|
| `agent:tools` | 注册 se-agent Tool |
| `agent:middleware` | 注册 AgentMiddleware |
| `agent:prompt` | 向系统提示追加文本 |
| `conversations:read` | 界面桥读取会话列表/详情 |
| `conversations:send` | 界面桥发起 Agent 任务 |

## 后端入口

可以导出 `activate(api)`、`apply(api)`，以及可选的 `deactivate()`：

```js
export function activate(ctx) {
  ctx.registerTool({
    name: "my_tool",
    description: "工具说明，供模型决定何时调用",
    parameters: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
    },
    async execute(args) {
      return { content: `插件处理：${args.text}` };
    },
  });

  ctx.appendSystemPrompt("当用户要求使用我的能力时，调用 my_tool。");

  ctx.registerMiddleware({
    name: "my-middleware",
    async onRun(scope, next) {
      // 可在 next() 前记录/修改运行上下文；不要绕过宿主权限。
      await next();
    },
  });
}

export function deactivate() {
  // 清理网络连接、定时器等资源。
}
```

API：

- `manifest`：已校验的插件清单。
- `dataDir`：插件专属数据目录。
- `registerTool(tool)`
- `registerMiddleware(middleware)`
- `appendSystemPrompt(text)`
- `log(message, detail?)`

工具与中间件会在**下一次创建 Agent 运行**时生效。禁用后，新运行不再加载；正在执行的 run 不会被强制改写。宿主会尝试把 JSON Schema 转为校验器，转换不支持的 Schema 会降级为参数透传；工具重名、非法名称和内置工具冲突会在启用时被拒绝。

## 界面桥

插件 HTML 中可直接使用注入的 `window.sePlugin`：

```html
<script>
  const response = await window.sePlugin.request({
    id: "req-1",
    method: "conversations.list"
  });
  if (response.ok) console.log(response.result);
</script>
```

方法：

- `ping`
- `conversations.list`（需要 `conversations:read`）
- `conversations.open`，参数 `{ conversationId }`（需要 read；父界面会切换会话）
- `agent.send`，参数 `{ conversationId?, content }`（需要 send）

返回：`{ id, ok, result?, error? }`。`agent.send` 只返回 `{ runId, conversationId }`；完整会话内容需要 `conversations:read`。`conversations.open` 成功后宿主切到对应会话；`agent.send` 成功后宿主也会打开该任务，但不会自动关闭插件视图。

## 安装与调试

桌面端：侧栏“插件” → 选择本地目录或 ZIP。安装后确认权限并启用。重复安装同一 ID 视为升级，默认保留 `data/` 和原启用状态；卸载会删除插件目录及本地数据。

浏览器预览：侧栏“插件” → 上传 ZIP，或点击“安装 Hello 示例”。

示例位于 `examples/hello-plugin`，可直接压缩其目录内容为 ZIP。修改后端代码后，在插件管理中禁用再启用即可重新加载模块；界面 HTML 在重新打开视图时读取。

## 尚未提供

- npm 包名/版本依赖自动安装与插件市场。
- 独立插件进程、操作系统级沙箱、权限运行时逐项询问。
- 消息/输入框/侧栏等细粒度 UI 插槽；v1 只提供完整主工作区视图。
- 插件设置页、自动更新、签名与来源证明。
- DSH/Cordis 和 VS Code 插件的直接兼容层。
