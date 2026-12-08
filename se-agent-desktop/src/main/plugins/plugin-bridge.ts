import type { PluginBridgeRequest, PluginBridgeResponse } from "../../shared/plugin-types.js";
import type { ConversationStore } from "../conversation-store.js";
import type { AgentRuntime } from "../agent-runtime.js";
import type { PluginManager } from "./plugin-manager.js";

export class PluginBridge {
  constructor(
    private readonly plugins: PluginManager,
    private readonly conversations: ConversationStore,
    private readonly runtime: AgentRuntime,
  ) {}

  async handle(viewId: string, request: PluginBridgeRequest): Promise<PluginBridgeResponse> {
    const base = { id: request.id };
    try {
      const plugin = await this.findViewPlugin(viewId);
      const canRead = plugin.manifest.permissions.includes("conversations:read");
      const canSend = plugin.manifest.permissions.includes("conversations:send");

      switch (request.method) {
        case "ping":
          return { ...base, ok: true, result: { pluginId: plugin.manifest.id, apiVersion: 1 } };
        case "conversations.list":
          if (!canRead) throw new Error("缺少 conversations:read 权限");
          return { ...base, ok: true, result: await this.conversations.list() };
        case "conversations.open": {
          if (!canRead) throw new Error("缺少 conversations:read 权限");
          const params = request.params as { conversationId?: string };
          if (!params?.conversationId || typeof params.conversationId !== "string") {
            throw new Error("conversationId 无效");
          }
          const conversation = await this.conversations.get(params.conversationId);
          return { ...base, ok: true, result: conversation };
        }
        case "agent.send": {
          if (!canSend) throw new Error("缺少 conversations:send 权限");
          const params = request.params as { conversationId?: string; content?: string };
          if (typeof params?.content !== "string") throw new Error("content 不能为空");
          const result = await this.runtime.send(params.conversationId, params.content);
          // Do not return the full transcript to a plugin that only has send
          // permission. Reading conversation content requires :read.
          return {
            ...base,
            ok: true,
            result: { runId: result.runId, conversationId: result.conversation.id },
          };
        }
        default:
          throw new Error(`不支持的插件桥方法：${String(request.method)}`);
      }
    } catch (error) {
      return {
        ...base,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private async findViewPlugin(ref: string) {
    const view = await this.plugins.resolveView(ref);
    return view.plugin;
  }
}
