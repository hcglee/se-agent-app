import { mkdir, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { createTool, type AgentMiddleware, type LLMMiddleware, type RunMiddleware, type Tool } from "se-agent";
import { z } from "zod";
import type { TodoItemView } from "../../shared/types.js";

/**
 * 会话待办中间件（框架 TodoMiddleware 的持久化 + 事件化变体）：
 * - todo_write / todo_reset 工具，模型维护编码任务计划
 * - 每次 LLM 调用把清单渲染进 system（模型每步可见）
 * - 变更时 emit("todo_updated", items) → 业务 DTO → UI 待办条
 * - 清单按会话持久化到 dataDir（框架内置实现为进程内存，重启即失）
 */

const TODO_SYSTEM_HEADER = "[待办清单（编码任务计划，用 todo_write 维护）]";

interface TodoStoreShape {
  [sessionId: string]: TodoItemView[];
}

export class WorkspaceTodoMiddleware implements AgentMiddleware {
  readonly name = "workspace-todo";
  readonly tools: Tool[];
  readonly onLLMCall: LLMMiddleware;
  readonly onRun?: RunMiddleware;

  private store: TodoStoreShape = {};
  private readonly storePath: string;

  constructor(storePath: string) {
    const middleware = this;
    this.storePath = storePath;
    // 同步加载：构造器后立刻可 snapshotFor（异步 load 会在首个工具调用前
    // 把内存态覆盖为空，造成"重启恢复"竞态）。文件很小，一次 readFileSync 可接受。
    try {
      const parsed = JSON.parse(readFileSync(storePath, "utf8")) as TodoStoreShape;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        this.store = Object.fromEntries(
          Object.entries(parsed).filter(([, items]) => Array.isArray(items)),
        );
      }
    } catch {
      this.store = {}; // 首次使用：文件不存在即空库
    }
    this.tools = [
      createTool({
        name: "todo_write",
        description: "登记或更新编码任务计划清单。多步任务先拆成 2-5 个待办，每完成一项立即置 done=true。",
        schema: z.object({
          content: z.string().min(1).describe("待办内容（同一内容视为同一项，更新其状态）"),
          done: z.boolean().optional().describe("是否已完成（默认 false）"),
        }),
        async execute(args, ctx) {
          const content = args?.content;
          if (!content) return "todo_write 需要 content 参数";
          const sessionId = ctx.run.sessionId;
          const items = middleware.listFor(sessionId);
          const existing = items.find((item) => item.content === content);
          if (existing) existing.done = args.done ?? existing.done;
          else items.push({ content, done: args.done ?? false });
          middleware.changed(sessionId, items);
          ctx.run.emit("todo_updated", items);
          const updated = items.find((item) => item.content === content);
          return `待办已更新：[${updated?.done ? "x" : " "}] ${content}（共 ${items.length} 项）`;
        },
      }),
      createTool({
        name: "todo_reset",
        description: "清空当前会话的待办清单（重新规划时使用）。",
        schema: z.object({}),
        async execute(_args, ctx) {
          const sessionId = ctx.run.sessionId;
          middleware.listFor(sessionId).length = 0;
          middleware.changed(sessionId, []);
          ctx.run.emit("todo_updated", []);
          return "待办清单已清空";
        },
      }),
    ];

    this.onLLMCall = async (scope, next) => {
      const items = middleware.listFor(scope.run.sessionId);
      const block = items.length
        ? `\n\n${TODO_SYSTEM_HEADER}\n${items.map((item, index) => `${index + 1}. [${item.done ? "x" : " "}] ${item.content}`).join("\n")}`
        : "\n\n[待办清单] 当前为空。多步编码任务先用 todo_write 拆解登记，每完成一项立即置 done=true。";
      const messages = [...scope.request.messages];
      const systemIndex = messages.findIndex((message) => message.role === "system");
      if (systemIndex >= 0) {
        const system = messages[systemIndex];
        messages[systemIndex] = {
          ...system,
          content: `${typeof system.content === "string" ? system.content : ""}${block}`,
        };
        scope.request = { ...scope.request, messages };
      }
      await next();
    };

    this.onRun = async (scope, next) => {
      await next();
      const sessionId = scope.run.sessionId;
      const items = middleware.listFor(sessionId);
      middleware.changed(sessionId, items);
      scope.run.emit("todo_updated", items);
    };
  }

  listFor(sessionId: string): TodoItemView[] {
    if (!this.store[sessionId]) this.store[sessionId] = [];
    return this.store[sessionId];
  }

  /** 供运行时在会话打开时回填待办（重启恢复） */
  snapshotFor(sessionId: string): TodoItemView[] {
    return [...this.listFor(sessionId)];
  }

  private changed(sessionId: string, items: TodoItemView[]): void {
    this.store[sessionId] = items;
    void this.persist();
  }

  private async persist(): Promise<void> {
    await mkdir(dirname(this.storePath), { recursive: true });
    await writeFile(this.storePath, JSON.stringify(this.store), "utf8").catch(() => undefined);
  }
}
