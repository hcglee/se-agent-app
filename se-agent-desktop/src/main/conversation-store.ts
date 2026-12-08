import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type {
  ConversationDetail,
  ConversationSummary,
  MessageView,
} from "../shared/types.js";

/**
 * UI-facing transcript storage. se-agent's JsonFileStore owns model messages
 * and run snapshots; this store owns titles, display status and tool cards.
 * Both are keyed by the same conversation/session id.
 */
export class ConversationStore {
  private readonly dir: string;
  private readonly conversations = new Map<string, ConversationDetail>();
  private readonly saveQueues = new Map<string, Promise<void>>();
  private readonly flushTimers = new Map<string, NodeJS.Timeout>();
  private initialized?: Promise<void>;

  constructor(dataDir: string) {
    this.dir = join(dataDir, "conversations");
  }

  async init(): Promise<void> {
    if (this.initialized) return this.initialized;
    this.initialized = this.loadAll();
    return this.initialized;
  }

  async list(): Promise<ConversationSummary[]> {
    await this.init();
    return [...this.conversations.values()]
      .map(toSummary)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async get(id: string): Promise<ConversationDetail | null> {
    await this.init();
    const conversation = this.conversations.get(id);
    return conversation ? structuredClone(conversation) : null;
  }

  async create(): Promise<ConversationDetail> {
    await this.init();
    const now = new Date().toISOString();
    const conversation: ConversationDetail = {
      id: randomUUID(),
      title: "新任务",
      createdAt: now,
      updatedAt: now,
      messages: [],
      todos: [],
    };
    this.conversations.set(conversation.id, conversation);
    await this.persistNow(conversation.id);
    return structuredClone(conversation);
  }

  async delete(id: string): Promise<void> {
    await this.init();
    const timer = this.flushTimers.get(id);
    if (timer) clearTimeout(timer);
    this.flushTimers.delete(id);
    await this.saveQueues.get(id);
    this.conversations.delete(id);
    await rm(this.fileOf(id), { force: true });
  }

  async update(
    id: string,
    mutate: (conversation: ConversationDetail) => void,
    options: { immediate?: boolean } = {},
  ): Promise<void> {
    await this.init();
    const conversation = this.conversations.get(id);
    if (!conversation) throw new Error(`会话不存在：${id}`);
    mutate(conversation);
    conversation.updatedAt = new Date().toISOString();

    if (options.immediate) {
      await this.persistNow(id);
      return;
    }
    if (!this.flushTimers.has(id)) {
      const timer = setTimeout(() => {
        this.flushTimers.delete(id);
        void this.persistNow(id);
      }, 250);
      timer.unref();
      this.flushTimers.set(id, timer);
    }
  }

  async flush(id?: string): Promise<void> {
    if (id) {
      const timer = this.flushTimers.get(id);
      if (timer) clearTimeout(timer);
      this.flushTimers.delete(id);
      await this.persistNow(id);
      return;
    }
    for (const conversationId of [...this.conversations.keys()]) await this.flush(conversationId);
  }

  private async loadAll(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    let files: string[];
    try {
      files = await readdir(this.dir);
    } catch {
      return;
    }
    for (const file of files.filter((name) => name.endsWith(".json"))) {
      try {
        const raw = await readFile(join(this.dir, file), "utf8");
        const conversation = JSON.parse(raw) as ConversationDetail;
        if (conversation.id && Array.isArray(conversation.messages)) {
          // 旧版本落盘文件没有 todos 字段，读入时归一化。
          if (!Array.isArray(conversation.todos)) conversation.todos = [];
          this.conversations.set(conversation.id, conversation);
        }
      } catch {
        // Keep one damaged transcript from blocking the rest of the workspace.
      }
    }
  }

  private fileOf(id: string): string {
    return join(this.dir, `${encodeURIComponent(id)}.json`);
  }

  private persistNow(id: string): Promise<void> {
    const previous = this.saveQueues.get(id) ?? Promise.resolve();
    const task = previous.then(async () => {
      const conversation = this.conversations.get(id);
      if (!conversation) return;
      const file = this.fileOf(id);
      const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
      await writeFile(temporary, JSON.stringify(conversation, null, 2), "utf8");
      await rename(temporary, file);
    });
    this.saveQueues.set(
      id,
      task.then(
        () => undefined,
        () => undefined,
      ),
    );
    return task;
  }
}

export function toSummary(conversation: ConversationDetail): ConversationSummary {
  return {
    id: conversation.id,
    title: conversation.title,
    createdAt: conversation.createdAt,
    updatedAt: conversation.updatedAt,
  };
}

export function newMessage(
  role: MessageView["role"],
  content: string,
): MessageView {
  return {
    id: randomUUID(),
    role,
    content,
    tools: [],
    status: role === "user" ? "complete" : "streaming",
    createdAt: new Date().toISOString(),
  };
}
