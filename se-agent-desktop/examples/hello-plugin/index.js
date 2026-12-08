export function activate(ctx) {
  ctx.registerTool({
    name: "plugin_hello",
    description: "示例插件工具：向指定名称的用户问好，并说明消息来自第三方插件。",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "要问候的名字" },
      },
      required: ["name"],
    },
    async execute(args) {
      return {
        content: `你好，${args.name}！这是来自 Hello 第三方插件的工具结果。`,
        data: { plugin: "example.hello" },
      };
    },
  });

  ctx.appendSystemPrompt(
    "当用户明确询问 Hello 插件或要求使用插件工具时，调用 plugin_hello，并在回答末尾标注 [Hello Plugin]。",
  );

  ctx.log("Hello plugin activated");
}

export function deactivate() {
  console.info("[example.hello] deactivated");
}
