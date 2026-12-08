import type { DesktopApi } from "@shared/types";
import type { PluginBridgeRequest, PluginBridgeResponse } from "@shared/plugin-types";

declare global {
  interface Window {
    __SE_PLUGIN_VIEW_ID__?: string;
    sePlugin?: {
      request(request: PluginBridgeRequest): Promise<PluginBridgeResponse>;
    };
  }
}

declare global {
  interface Window {
    desktop?: DesktopApi;
  }
}

export {};
