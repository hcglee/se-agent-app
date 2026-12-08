import { createServer, type ServerResponse } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { AgentRuntime } from "../main/agent-runtime.js";
import { ConversationStore } from "../main/conversation-store.js";
import { DemoModelServer } from "../main/demo-model.js";
import { SettingsStore } from "../main/settings.js";
import { PluginManager } from "../main/plugins/plugin-manager.js";
import { PluginBridge } from "../main/plugins/plugin-bridge.js";
import type { AgentStreamEvent, PluginBridgeRequest, SaveSettingsInput } from "../shared/types.js";

const root = process.cwd();
const rendererDir = resolve(root, "out/renderer");
const dataDir = process.env.SE_DESKTOP_DATA_DIR || join(tmpdir(), "se-agent-web-preview");
const port = Number(process.env.PORT ?? 4173);
const host = process.env.HOST ?? "127.0.0.1";

const settings = new SettingsStore(dataDir);
const conversations = new ConversationStore(dataDir);
await conversations.init();
const demo = new DemoModelServer();
settings.setDemoBaseURL(await demo.start());

const eventClients = new Set<ServerResponse>();
const plugins = new PluginManager(dataDir);
await plugins.init();
const runtime = new AgentRuntime(dataDir, settings, conversations, broadcast, demo, plugins);
const pluginBridge = new PluginBridge(plugins, conversations, runtime);

const mimeTypes: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".zip": "application/zip",
};

const server = createServer(async (request, response) => {
  try {
    const method = request.method ?? "GET";
    const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
    if (url.pathname.startsWith("/api/")) {
      await handleApi(method, url, request, response);
      return;
    }
    if (method !== "GET" && method !== "HEAD") {
      response.writeHead(405).end();
      return;
    }
    await serveStatic(url.pathname, method === "HEAD", response);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!response.headersSent) {
      response.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
      response.end(JSON.stringify({ error: message }));
    } else {
      response.end();
    }
  }
});

await new Promise<void>((resolveListen, reject) => {
  server.once("error", reject);
  server.listen(port, host, () => resolveListen());
});
console.log(`WEB_PREVIEW_READY http://${host}:${port}`);
console.log(`Preview data: ${dataDir}`);

async function handleApi(
  method: string,
  url: URL,
  request: import("node:http").IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const path = url.pathname;

  if (path === "/api/events" && method === "GET") {
    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    response.write(": connected\n\n");
    eventClients.add(response);
    const heartbeat = setInterval(() => response.write(": heartbeat\n\n"), 20_000);
    request.on("close", () => {
      clearInterval(heartbeat);
      eventClients.delete(response);
    });
    return;
  }

  if (path === "/api/settings" && method === "GET") {
    json(response, await settings.publicSettings());
    return;
  }
  if (path === "/api/settings" && method === "PUT") {
    const input = await readJson<SaveSettingsInput>(request);
    json(response, await settings.save(input));
    return;
  }
  if (path === "/api/settings/test" && method === "POST") {
    const input = await readJson<SaveSettingsInput>(request);
    if ((input.mode ?? (await settings.resolve()).mode) === "demo") await demo.start();
    json(response, await settings.testConnection(input));
    return;
  }
  if (path === "/api/conversations" && method === "GET") {
    json(response, await conversations.list());
    return;
  }
  if (path === "/api/conversations" && method === "POST") {
    json(response, await conversations.create());
    return;
  }

  // ---------- 编码工作区 / 审批 / MCP ----------
  if (path === "/api/workspace" && method === "GET") {
    json(response, runtime.getWorkspace());
    return;
  }
  if (path === "/api/workspace" && method === "POST") {
    const input = await readJson<{ path?: string }>(request);
    if (input.path && input.path.trim()) {
      json(response, runtime.openWorkspace(input.path.trim()));
    } else {
      // 浏览器预览没有系统目录选择框：必须显式给 path
      response.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
      response.end(JSON.stringify({ error: "浏览器预览需在 body 中显式提供 path" }));
    }
    return;
  }
  if (path === "/api/workspace/close" && method === "POST") {
    json(response, runtime.closeWorkspace());
    return;
  }
  if (path === "/api/workspace/dir" && method === "GET") {
    json(response, runtime.listWorkspaceDir(url.searchParams.get("dir") ?? undefined));
    return;
  }
  if (path === "/api/workspace/restore" && method === "POST") {
    const input = await readJson<{ path: string; editId: string }>(request);
    json(response, await runtime.restoreWorkspaceFile(input.path, input.editId));
    return;
  }
  if (path === "/api/approval" && method === "POST") {
    const input = await readJson<{ conversationId: string; callId: string; approved: boolean; feedback?: string }>(request);
    assertId(input.conversationId);
    await runtime.respondApproval(input.conversationId, input.callId, input.approved, input.feedback);
    noContent(response);
    return;
  }
  if (path === "/api/mcp/servers" && method === "GET") {
    json(response, runtime.mcp.list());
    return;
  }
  if (path === "/api/lsp/servers" && method === "GET") {
    json(response, runtime.lsp.statuses());
    return;
  }
  if (path === "/api/lsp/restart" && method === "POST") {
    const input = await readJson<{ id: string }>(request);
    await runtime.lsp.restart(input.id);
    noContent(response);
    return;
  }
  if (path === "/api/lsp/diagnostics" && method === "GET") {
    json(response, runtime.lsp.diagnostics(url.searchParams.get("path") ?? undefined));
    return;
  }
  if (path === "/api/agent/send" && method === "POST") {
    const input = await readJson<{ conversationId?: string; content: string }>(request);
    if (input.conversationId) assertId(input.conversationId);
    if (typeof input.content !== "string") throw new Error("消息格式无效");
    if ((await settings.resolve()).mode === "demo") await demo.start();
    json(response, await runtime.send(input.conversationId, input.content));
    return;
  }
  if (path === "/api/agent/stop" && method === "POST") {
    const input = await readJson<{ conversationId: string }>(request);
    assertId(input.conversationId);
    await runtime.stop(input.conversationId);
    noContent(response);
    return;
  }
  if (path === "/api/plugins" && method === "GET") {
    json(response, plugins.list());
    return;
  }
  if (path === "/api/plugins/install" && method === "POST") {
    const input = await readJson<import("../shared/plugin-types.js").PluginInstallInput>(request);
    json(response, await plugins.install(input));
    return;
  }
  if (path === "/api/plugins/set-enabled" && method === "POST") {
    const input = await readJson<{ id: string; enabled: boolean }>(request);
    json(response, await plugins.setEnabled(input.id, input.enabled));
    return;
  }
  if (path === "/api/plugins/bridge" && method === "POST") {
    const input = await readJson<{ request: PluginBridgeRequest; viewId: string }>(request);
    json(response, await pluginBridge.handle(input.viewId, input.request));
    return;
  }
  const pluginViewMatch = path.match(/^\/api\/plugins\/view\/([^/]+)$/);
  if (pluginViewMatch && method === "GET") {
    const viewRef = decodeURIComponent(pluginViewMatch[1]);
    const view = await plugins.resolveView(viewRef);
    const html = await plugins.getViewHtml(view.ref);
    response.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": view.csp,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    response.end(html);
    return;
  }
  const pluginDeleteMatch = path.match(/^\/api\/plugins\/([^/]+)$/);
  if (pluginDeleteMatch && method === "DELETE") {
    await plugins.uninstall(decodeURIComponent(pluginDeleteMatch[1]));
    noContent(response);
    return;
  }

  if (path === "/api/app-info" && method === "GET") {
    const pkg = await readPackageJson(join(root, "package.json"));
    const agentPkg = await readPackageJson(join(root, "node_modules/se-agent/package.json"));
    json(response, {
      version: pkg.version ?? "0.1.0",
      platform: "browser",
      dataDir,
      seAgentVersion: agentPkg.version ?? "0.1.0",
    });
    return;
  }

  const conversationMatch = path.match(/^\/api\/conversations\/([^/]+)$/);
  if (conversationMatch) {
    const id = decodeURIComponent(conversationMatch[1]);
    assertId(id);
    if (method === "GET") {
      json(response, await runtime.conversationDetail(id));
      return;
    }
    if (method === "DELETE") {
      await runtime.deleteConversation(id);
      noContent(response);
      return;
    }
  }

  response.writeHead(404, { "Content-Type": "application/json" });
  response.end(JSON.stringify({ error: "API 不存在" }));
}

function broadcast(event: AgentStreamEvent): void {
  const frame = `data: ${JSON.stringify(event)}\n\n`;
  for (const client of eventClients) {
    if (!client.destroyed) client.write(frame);
  }
}

async function serveStatic(pathname: string, headOnly: boolean, response: ServerResponse): Promise<void> {
  const decoded = decodeURIComponent(pathname);
  const requested = resolve(rendererDir, `.${decoded}`);
  const insideRoot = requested === rendererDir || requested.startsWith(`${rendererDir}${sep}`);
  let file = insideRoot ? requested : join(rendererDir, "index.html");
  let fileExists = true;
  try {
    const info = await stat(file);
    if (info.isDirectory()) file = join(file, "index.html");
  } catch {
    if (extname(file) && file !== join(rendererDir, "index.html")) {
      fileExists = false;
    } else {
      file = join(rendererDir, "index.html");
    }
  }
  if (!fileExists) {
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("Not found");
    return;
  }
  const body = await readFile(file);
  response.writeHead(200, {
    "Content-Type": mimeTypes[extname(file)] ?? "application/octet-stream",
    "Cache-Control": file.endsWith("index.html") ? "no-cache" : "public, max-age=3600",
  });
  response.end(headOnly ? undefined : body);
}

async function readJson<T>(request: import("node:http").IncomingMessage): Promise<T> {
  let body = "";
  for await (const chunk of request) {
    body += chunk;
    if (body.length > 35_000_000) throw new Error("请求体过大");
  }
  if (!body) return {} as T;
  return JSON.parse(body) as T;
}

function json(response: ServerResponse, value: unknown): void {
  response.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(value));
}

function noContent(response: ServerResponse): void {
  response.writeHead(204).end();
}

function assertId(id: unknown): asserts id is string {
  if (typeof id !== "string" || id.length > 128) throw new Error("无效的会话 ID");
}

async function readPackageJson(file: string): Promise<{ version?: string }> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as { version?: string };
  } catch {
    return {};
  }
}

let shuttingDown = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void (async () => {
      await runtime.dispose();
      await plugins.dispose();
      await demo.stop();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      process.exit(0);
    })();
  });
}
