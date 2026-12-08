export const PLUGIN_API_VERSION = 1;

/** Globally unique view reference; "::" cannot occur in either component. */
export function pluginViewRef(pluginId: string, viewId: string): string {
  return `${pluginId}::${viewId}`;
}

export function parsePluginViewRef(ref: string): { pluginId?: string; viewId: string } {
  const separator = ref.indexOf("::");
  if (separator < 1) return { viewId: ref };
  return { pluginId: ref.slice(0, separator), viewId: ref.slice(separator + 2) };
}

export type PluginPermission = "agent:tools" | "agent:middleware" | "agent:prompt" | "conversations:read" | "conversations:send";

export interface PluginManifest {
  apiVersion: 1;
  id: string;
  name: string;
  version: string;
  description?: string;
  author?: string;
  main?: string;
  permissions: PluginPermission[];
  contributes?: {
    views?: PluginViewContribution[];
  };
}

export interface PluginViewContribution {
  id: string;
  title: string;
  icon?: string;
  entry: string;
}

export interface PluginRecord {
  manifest: PluginManifest;
  enabled: boolean;
  source: "local" | "zip" | "development";
  directory: string;
  status: "loaded" | "disabled" | "error" | "not_loaded";
  error?: string;
  registeredTools: string[];
  registeredViews: string[];
}

export interface PluginInstallInput {
  /** Absolute local directory/ZIP path in Electron. */
  sourcePath?: string;
  /** Browser preview upload: base64-encoded ZIP, max 25 MiB. */
  zipBase64?: string;
  fileName?: string;
  enable?: boolean;
  /** Reinstall/upgrade: keep the plugin's data directory (default true). */
  preserveData?: boolean;
}

export interface PluginInstallResult {
  plugin: PluginRecord;
  requiresReload?: boolean;
}

export interface PluginBridgeRequest {
  id: string;
  method: "ping" | "conversations.list" | "conversations.open" | "agent.send";
  params?: unknown;
}

export interface PluginBridgeResponse {
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}

export interface PluginBridgeEvent {
  type: "host.event";
  event: unknown;
}
