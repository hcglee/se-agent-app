import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createMcpTools, type McpToolsBundle, type Tool } from "se-agent";

/**
 * MCP 接入（对标 Claude Code 的外部工具扩展）：
 * - 配置文件 `<dataDir>/mcp-servers.json`：[{ "name": "...", "type": "stdio", "command": "...", "args": [...] }]
 *   或 { "type": "http", "url": "..." }（stdio/http 均支持）
 * - 启动时逐个连接，工具以 `<name>_` 前缀挂进 Agent；单个服务器失败不影响其余
 * - 状态经 listMcpServers 暴露给设置界面
 */

export interface McpServerConfig {
  name: string;
  type?: "stdio" | "http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

export interface McpServerStatus {
  name: string;
  type: "stdio" | "http";
  ok: boolean;
  tools: string[];
  error?: string;
}

export class McpRegistry {
  private bundles = new Map<string, McpToolsBundle>();
  private statuses = new Map<string, McpServerStatus>();

  constructor(private readonly dataDir: string) {}

  configPath(): string {
    return join(this.dataDir, "mcp-servers.json");
  }

  readConfig(): McpServerConfig[] {
    const path = this.configPath();
    if (!existsSync(path)) return [];
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
      return Array.isArray(parsed) ? parsed.filter(isServerConfig) : [];
    } catch {
      return [];
    }
  }

  /** 连接全部配置的服务器并返回可挂载的工具（单服务器失败只记录状态） */
  async loadAll(): Promise<Tool[]> {
    const tools: Tool[] = [];
    for (const config of this.readConfig()) {
      const name = config.name;
      try {
        const bundle = await createMcpTools(
          config.type === "http"
            ? { type: "http", url: config.url ?? "", prefix: `${name}_`, ...(config.headers ? { headers: config.headers } : {}) }
            : {
                type: "stdio",
                command: config.command ?? "",
                prefix: `${name}_`,
                ...(config.args ? { args: config.args } : {}),
                ...(config.env ? { env: config.env } : {}),
              },
        );
        this.bundles.set(name, bundle);
        const status: McpServerStatus = {
          name,
          type: config.type === "http" ? "http" : "stdio",
          ok: true,
          tools: bundle.tools.map((tool) => tool.name),
        };
        this.statuses.set(name, status);
        tools.push(...bundle.tools);
      } catch (error) {
        this.statuses.set(name, {
          name,
          type: config.type === "http" ? "http" : "stdio",
          ok: false,
          tools: [],
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return tools;
  }

  list(): McpServerStatus[] {
    const configured = this.readConfig().map((config) => config.name);
    return configured.map(
      (name) => this.statuses.get(name) ?? { name, type: this.readConfig().find((c) => c.name === name)?.type === "http" ? "http" : "stdio", ok: false, tools: [], error: "尚未连接" },
    );
  }

  async closeAll(): Promise<void> {
    for (const bundle of this.bundles.values()) {
      await bundle.close().catch(() => undefined);
    }
    this.bundles.clear();
    this.statuses.clear();
  }
}

function isServerConfig(value: unknown): value is McpServerConfig {
  if (typeof value !== "object" || value === null) return false;
  const item = value as Record<string, unknown>;
  return typeof item.name === "string" && (typeof item.command === "string" || typeof item.url === "string");
}
