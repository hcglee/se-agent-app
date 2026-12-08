import type { AgentMiddleware, Tool } from "se-agent";
import type { PluginManifest } from "../../shared/plugin-types.js";

export interface PluginAgentContribution {
  tools: Tool[];
  middleware: AgentMiddleware[];
  promptSections: string[];
}

export interface PluginHostApi {
  readonly manifest: PluginManifest;
  readonly dataDir: string;
  registerTool(tool: Tool): void;
  registerMiddleware(middleware: AgentMiddleware): void;
  appendSystemPrompt(section: string): void;
  log(message: string, detail?: unknown): void;
}

export interface PluginModule {
  activate?: (api: PluginHostApi) => void | Promise<void>;
  deactivate?: () => void | Promise<void>;
  /** DSH-style alias: apply and activate are both accepted. */
  apply?: (api: PluginHostApi) => void | Promise<void>;
}

export interface LoadedBackendPlugin {
  id: string;
  module: PluginModule;
  contribution: PluginAgentContribution;
  deactivate?: () => void | Promise<void>;
}
