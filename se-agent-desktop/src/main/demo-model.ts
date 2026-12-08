import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { textContentOf, type ChatMessage } from "se-agent";

/**
 * A deterministic OpenAI-compatible model used only when no provider is set.
 * It exercises the real se-agent SSE parser and ReAct loop, including a tool
 * round trip and conversation history. It does not generate arbitrary answers.
 */
export class DemoModelServer {
  private server?: Server;
  private port?: number;

  async start(): Promise<string> {
    if (this.port) return this.baseURL;
    this.server = createServer((request, response) => {
      if (request.method === "POST" && request.url === "/v1/chat/completions") {
        let body = "";
        request.setEncoding("utf8");
        request.on("data", (chunk) => {
          body += chunk;
        });
        request.on("end", () => {
          try {
            this.handleCompletion(body, response);
          } catch (error) {
            response.writeHead(400, { "Content-Type": "application/json" });
            response.end(JSON.stringify({ error: { message: String(error) } }));
          }
        });
        return;
      }
      if (request.method === "GET" && request.url === "/health") {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ ok: true }));
        return;
      }
      response.writeHead(404);
      response.end();
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(0, "127.0.0.1", () => resolve());
    });
    this.port = (this.server.address() as AddressInfo).port;
    return this.baseURL;
  }

  get baseURL(): string {
    if (!this.port) throw new Error("Demo model has not started");
    return `http://127.0.0.1:${this.port}/v1`;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = undefined;
    this.port = undefined;
  }

  private handleCompletion(body: string, response: import("node:http").ServerResponse): void {
    const request = JSON.parse(body) as {
      stream?: boolean;
      messages: ChatMessage[];
      tools?: unknown[];
    };
    const lastMessage = request.messages.at(-1);
    const now = new Date();
    const time = now.toLocaleTimeString("zh-CN", { hour12: false });
    const date = now.toLocaleDateString("zh-CN");

    let reply: string;
    let toolCall: { id: string; name: string; arguments: string } | undefined;

    if (lastMessage?.role === "tool" && lastMessage.name === "get_current_time") {
      reply = `当前本地时间是 ${lastMessage.content || `${date} ${time}`}。这是演示工具返回的真实系统时间。`;
    } else if (lastMessage?.role === "tool" && (lastMessage.name === "write_file" || lastMessage.name === "edit_file")) {
      reply = `${lastMessage.name === "write_file" ? "文件已写入" : "修改已应用"}。展开上方工具卡片可以查看 diff，并可用「放弃本次修改」还原到修改前。`;
    } else if (lastMessage?.role === "tool" && lastMessage.name === "run_command") {
      reply = `命令已执行完成。输出在上面实时流式显示，包含最终退出码。`;
    } else if (lastMessage?.role === "tool" && lastMessage.name === "list_dir") {
      reply = `以上是当前工作区的目录内容。你可以说「读 @某个文件」查看文件，或说「新建文件 demo.txt」体验写入审批。`;
    } else if (lastMessage?.role === "tool" && lastMessage.name === "read_file") {
      reply = `以上是文件内容（带行号前缀）。需要修改时可以说「把 … 改成 …」或「新建文件 …」。`;
    } else if (lastMessage?.role === "tool" && lastMessage.name === "todo_write") {
      reply = `待办已登记，任务计划条显示在对话顶部。执行中每完成一步，我会同步更新状态。`;
    } else if (lastMessage?.role === "tool" && lastMessage.name === "save_memory") {
      reply = `好的，我已经把这条信息写入跨会话长期记忆：${lastMessage.content}。重启应用或开新会话后依然可以查到。`;
    } else if (lastMessage?.role === "tool" && lastMessage.name === "memory_search") {
      reply = lastMessage.content
        ? `这是从长期记忆中检索到的内容：${lastMessage.content}`
        : "长期记忆里还没有相关内容。你可以用“请记住：…”先存一条。";
    } else if (lastMessage?.role === "tool" && lastMessage.name === "plugin_hello") {
      reply = `插件工具已经返回结果：${lastMessage.content}。我已在本次任务中调用 plugin_hello。 [Hello Plugin]`;
    } else {
      const input = request.messages.filter((message) => message.role === "user").at(-1);
      const text = textContentOf(input?.content ?? "");
      const hasTool = (name: string) => request.tools?.some((tool) => {
        const toolName = (tool as { function?: { name?: string } }).function?.name
          ?? (tool as { name?: string }).name;
        return toolName === name;
      });
      if (/较长|长文|写一段/.test(text)) {
        reply =
          "这是一段用于验证停止生成的长文本。".repeat(120) +
          "\n\n" +
          "当用户点击停止按钮时，桌面端会调用 run.abort()，se-agent 应取消正在进行的流式请求，并保留已经生成的部分内容。";
      } else if (/新建|创建/.test(text) && /文件/.test(text) && hasTool("write_file")) {
        // 写入触发器：需要审批 → 桌面端弹出 diff 审批卡
        const path = /(?:@|(?:文件)?\s*)([\w][\w./\\-]*\.[\w]+)/.exec(text)?.[1] ?? "demo-note.txt";
        toolCall = {
          id: `call_demo_${Date.now()}`,
          name: "write_file",
          arguments: JSON.stringify({
            path,
            content: `# ${path}\n\n由 SE Agent 演示模式创建于 ${date} ${time}。\n用于验证「写入审批 → diff 卡片 → 放弃修改」链路。\n`,
          }),
        };
        reply = "";
      } else if (/@([\w][\w./-]*)\s*(?:这个文件)?$/.test(text.trim()) && hasTool("read_file")) {
        // @文件 单独发送时触发读取（跟随文本时走 mention 展开）
        const path = /@([\w][\w./-]*)\s*(?:这个文件)?$/.exec(text.trim())?.[1] ?? "";
        if (path) {
          toolCall = {
            id: `call_demo_${Date.now()}`,
            name: "read_file",
            arguments: JSON.stringify({ path }),
          };
          reply = "";
        } else {
          reply = `请提供要读取的文件路径，例如「读 @README.md」。`;
        }
      } else if (/列出目录|目录结构|项目结构|看看目录|列一下文件/.test(text) && hasTool("list_dir")) {
        toolCall = {
          id: `call_demo_${Date.now()}`,
          name: "list_dir",
          arguments: JSON.stringify({ path: "." }),
        };
        reply = "";
      } else if (/运行命令|执行命令|跑一下/.test(text) && hasTool("run_command")) {
        const command = /(?:运行命令|执行命令|跑一下)[:：]?\s*(.+)/.exec(text)?.[1]?.trim() || "ls";
        toolCall = {
          id: `call_demo_${Date.now()}`,
          name: "run_command",
          arguments: JSON.stringify({ command }),
        };
        reply = "";
      } else if (/做个计划|拆解|列个待办|任务计划/.test(text) && hasTool("todo_write")) {
        toolCall = {
          id: `call_demo_${Date.now()}`,
          name: "todo_write",
          arguments: JSON.stringify({ content: "拆解当前任务为可验证的小步骤", done: false }),
        };
        reply = "";
      } else if (/记住|记一下/.test(text) && hasTool("save_memory")) {
        const fact = text.replace(/^.*?(?:请)?(?:记住|记一下)[:：]?/, "").trim() || text.trim();
        toolCall = {
          id: `call_demo_${Date.now()}`,
          name: "save_memory",
          arguments: JSON.stringify({ content: fact.slice(0, 200), tags: ["用户告知"] }),
        };
        reply = "";
      } else if (/记过|说过什么|长期记忆/.test(text) && hasTool("memory_search")) {
        toolCall = {
          id: `call_demo_${Date.now()}`,
          name: "memory_search",
          arguments: JSON.stringify({ query: text.slice(0, 120) }),
        };
        reply = "";
      } else if (/plugin_hello|Hello 插件|插件工具/.test(text) && hasTool("plugin_hello")) {
        toolCall = {
          id: `call_plugin_${Date.now()}`,
          name: "plugin_hello",
          arguments: JSON.stringify({ name: "Ada" }),
        };
        reply = "";
      } else if (/时间|几点|日期|今天/.test(text)) {
        toolCall = {
          id: `call_demo_${Date.now()}`,
          name: "get_current_time",
          arguments: JSON.stringify({ timezone: "local" }),
        };
        reply = "";
      } else if (/你好|hi|hello/i.test(text)) {
        reply =
          "你好，我是运行在 se-agent 上的桌面助手。当前使用本地演示模型，可以验证流式输出、工具调用和会话记忆；在左下角模型设置中接入真实的 OpenAI 兼容服务后，就能处理你的实际任务。";
      } else if (/se-agent|框架|事件流|工具调用/.test(text)) {
        reply =
          "**se-agent** 是 TypeScript Agent 框架：\n\n" +
          "1. `agent.run()` 同时提供最终结果与事件流，界面可订阅正文、思考、工具和终态事件。\n" +
          "2. 工具通过 zod 声明参数，由 ReAct 循环决定是否调用，并支持权限、审批与流式结果。\n" +
          "3. `BufferMemory` 按 `sessionId` 隔离历史，`JsonFileStore` 负责持久化与挂起恢复。\n\n" +
          "当前桌面端直接运行该框架，并通过 IPC 把类型化事件送到 React 界面。";
      } else if (/记忆|记得|名字|刚才|上一/.test(text)) {
        const users = request.messages.filter((message) => message.role === "user");
        // BufferMemory injects earlier turns immediately before the current
        // input. The first user message after the summary/system boundary is
        // the earliest persisted turn; use the penultimate user message here.
        const previous = users.length > 1 ? textContentOf(users.at(-2)?.content ?? "") : "";
        reply = previous
          ? `我能读到本次会话的历史。上一条用户消息是：“${previous.slice(0, 160)}”。当前问题是：“${text}”。`
          : `当前问题是：“${text}”。再发送一条与刚才内容相关的消息，就可以验证跨轮记忆。`;
      } else {
        reply = `已收到：“${text}”。\n\n当前是**本地演示模式**，所以我不会编造通用答案。你可以问我“现在几点”来验证工具调用，或在模型设置中接入真实模型。se-agent 的流式事件、会话记忆和持久化均已接入。`;
      }
    }

    if (!request.stream) {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          id: "chatcmpl-demo",
          object: "chat.completion",
          choices: [
            {
              index: 0,
              message: toolCall
                ? {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: toolCall.id,
                        type: "function",
                        function: { name: toolCall.name, arguments: toolCall.arguments },
                      },
                    ],
                  }
                : { role: "assistant", content: reply },
              finish_reason: toolCall ? "tool_calls" : "stop",
            },
          ],
          usage: { prompt_tokens: 64, completion_tokens: 32, total_tokens: 96 },
        }),
      );
      return;
    }

    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    });
    const send = (value: unknown): void => {
      response.write(`data: ${JSON.stringify(value)}\n\n`);
    };
    const chunk = (delta: Record<string, unknown>, finishReason: string | null = null): void => {
      send({
        id: "chatcmpl-demo",
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      });
    };

    if (toolCall) {
      chunk({
        role: "assistant",
        content: null,
        tool_calls: [
          {
            index: 0,
            id: toolCall.id,
            type: "function",
            function: { name: toolCall.name, arguments: "" },
          },
        ],
      });
      chunk({
        tool_calls: [
          { index: 0, function: { arguments: toolCall.arguments } },
        ],
      });
      chunk({}, "tool_calls");
    } else {
      chunk({ role: "assistant", content: "" });
      const tokens = reply.match(/[\s\S]{1,5}/g) ?? [];
      let index = 0;
      const timer = setInterval(() => {
        // The real provider aborts its fetch; stop writing once the socket is gone.
        if (response.destroyed) {
          clearInterval(timer);
          return;
        }
        const token = tokens[index++];
        if (token !== undefined) chunk({ content: token });
        if (index >= tokens.length) {
          clearInterval(timer);
          chunk({}, "stop");
          send({
            choices: [],
            usage: { prompt_tokens: 64, completion_tokens: 32, total_tokens: 96 },
          });
          response.write("data: [DONE]\n\n");
          response.end();
        }
      }, 18);
      response.on("close", () => clearInterval(timer));
      return;
    }

    send({ choices: [], usage: { prompt_tokens: 64, completion_tokens: 16, total_tokens: 80 } });
    response.write("data: [DONE]\n\n");
    response.end();
  }
}
