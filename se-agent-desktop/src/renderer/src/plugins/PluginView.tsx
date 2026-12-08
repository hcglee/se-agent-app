import { useEffect, useRef, useState } from "react";
import { ArrowLeft, LoaderCircle } from "lucide-react";
import { parsePluginViewRef, type PluginBridgeRequest, PluginBridgeResponse, PluginRecord } from "@shared/plugin-types";
import { api } from "../api";

interface PluginViewProps {
  plugin: PluginRecord;
  viewId: string;
  onBack: () => void;
  onOpenConversation: (id: string) => void;
  onAgentSent: (id: string) => void;
}

export function PluginView({ plugin, viewId, onBack, onOpenConversation, onAgentSent }: PluginViewProps) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [loaded, setLoaded] = useState(false);
  const viewUrl = api.getPluginViewUrl(viewId);
  const viewLabel = parsePluginViewRef(viewId).viewId;

  useEffect(() => {
    setLoaded(false);
  }, [viewId]);

  useEffect(() => {
    const onMessage = async (event: MessageEvent) => {
      const data = event.data as {
        type?: string;
        viewId?: string;
        request?: PluginBridgeRequest;
      };
      if (!data || data.type !== "plugin.bridge.request" || data.viewId !== viewId || !data.request) return;
      // Only the sandboxed plugin frame for this view may make requests.
      if (event.source !== frameRef.current?.contentWindow) return;
      let response: PluginBridgeResponse;
      try {
        response = await api.pluginBridge(data.request, viewId);
      } catch (reason) {
        response = {
          id: data.request.id,
          ok: false,
          error: reason instanceof Error ? reason.message : String(reason),
        };
      }
      frameRef.current?.contentWindow?.postMessage(
        { type: "plugin.bridge.response", id: data.request.id, response },
        "*",
      );
      if (data.request.method === "conversations.open" && response.ok) {
        const params = data.request.params as { conversationId?: string };
        if (params.conversationId) onOpenConversation(params.conversationId);
      }
      if (data.request.method === "agent.send" && response.ok) {
        const result = response.result as { conversationId?: string } | undefined;
        if (result?.conversationId) onAgentSent(result.conversationId);
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [viewId, onOpenConversation, onAgentSent]);

  return (
    <div className="plugin-workspace">
      <header className="plugin-view-header">
        <button className="back-button" onClick={onBack}><ArrowLeft size={15} /> 返回对话</button>
        <div>
          <strong>{plugin.manifest.name}</strong>
          <span>插件视图 · {viewLabel}</span>
        </div>
        <span className="plugin-version">v{plugin.manifest.version}</span>
      </header>
      {!loaded ? <div className="plugin-loading"><LoaderCircle className="spin" size={18} /> 正在加载插件页面…</div> : null}
      <iframe
        ref={frameRef}
        className="plugin-frame"
        title={`${plugin.manifest.name} ${viewId}`}
        sandbox="allow-scripts"
        src={viewUrl}
        onLoad={() => setLoaded(true)}
      />
    </div>
  );
}
