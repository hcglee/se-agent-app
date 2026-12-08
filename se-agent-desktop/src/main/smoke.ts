/**
 * UI 冒烟驱动（仅 SE_SMOKE=1 时由 main/index.ts 加载）：
 * 在真实 Electron 环境里驱动编码能力链路（工作区/文件树/@提及/工具卡/审批/diff/待办），
 * 逐步 capturePage 截图到 <dataDir>/shots/，退出码 0 表示全部断言通过。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrowserWindow } from "electron";
import { AgentRuntime } from "./agent-runtime.js";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function runSmoke(runtime: AgentRuntime): Promise<void> {
  const shotDir = join(tmpdir(), `smoke-shots-${Date.now()}`);
  mkdirSync(shotDir, { recursive: true });
  const win = await waitForWindow();
  const shots: string[] = [];
  let step = 0;

  const shot = async (name: string): Promise<void> => {
    step += 1;
    const label = `${String(step).padStart(2, "0")}-${name}`;
    await sleep(500);
    const image = await win.webContents.capturePage();
    writeFileSync(join(shotDir, `${label}.png`), image.toPNG());
    shots.push(label);
    console.log(`SHOT ${label}`);
  };

  const waitFor = async (expr: string, description: string, timeoutMs = 20_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const ok = await win.webContents.executeJavaScript(expr, true).catch(() => false);
      if (ok) return;
      if (Date.now() > deadline) {
        const diag = await win.webContents.executeJavaScript(
          `JSON.stringify({
            tools: document.querySelectorAll(".tool-row").length,
            msgs: document.querySelectorAll(".message").length,
            approval: document.body.innerHTML.includes("approval-card"),
            lastTool: [...document.querySelectorAll(".tool-row")].map(r=>r.textContent.slice(0,40)).join(" | "),
            error: document.querySelector(".message-error")?.textContent?.slice(0,200) ?? "",
            lastAssistant: [...document.querySelectorAll(".markdown-body")].pop()?.textContent?.slice(0,120) ?? "",
            globalError: document.querySelector(".global-error")?.textContent?.slice(0,120) ?? ""
          })`,
          true,
        ).catch((error) => `diag failed: ${String(error)}`);
        console.log(`DEBUG ${description}:`, diag);
        throw new Error(`timeout: ${description}`);
      }
      await sleep(150);
    }
  };

  try {
    await sleep(700);
    await shot("welcome");

    // 工作区已在窗口创建前打开：等待文件树渲染
    await waitFor(`document.querySelectorAll(".tree-row").length > 0`, "工作区文件树渲染");
    await shot("workspace-tree");

    // 展开 src 目录后点击 index.ts → @提及插入输入框
    await win.webContents.executeJavaScript(
      `(() => { const dir=[...document.querySelectorAll(".tree-row:not(.file)")].find(r=>r.textContent.includes("src")); dir?.click(); return Boolean(dir); })()`,
      true,
    );
    await waitFor(`[...document.querySelectorAll(".tree-row.file")].some(r=>r.textContent.includes("index.ts"))`, "src 展开");
    await win.webContents.executeJavaScript(
      `(() => { const rows=[...document.querySelectorAll(".tree-row.file")]; const target=rows.find(r=>r.textContent.includes("index.ts")); target?.click(); return Boolean(target); })()`,
      true,
    );
    await waitFor(`document.querySelector(".composer textarea")?.value.includes("@src/index.ts")`, "@提及插入");
    await shot("mention-inserted");

    // 列出目录（只读工具卡片）
    const conversations = await runtime.listConversations();
    const conversationId = conversations[0]?.id;
    await runtime.send(conversationId, "列出目录");
    await waitFor(
      `[...document.querySelectorAll(".tool-row")].some(r => r.textContent.includes("列出目录"))`,
      "list_dir 工具卡片",
    );
    await shot("list-dir-card");

    // 新建文件 → 审批卡（含 diff 预览）
    await runtime.send(conversationId, "新建文件 demo-note.txt");
    await waitFor(`Boolean(document.querySelector(".approval-card"))`, "审批卡片");
    await shot("approval-card");

    // 批准 → 工具行完成 → 展开查看 diff 卡片与放弃按钮
    await win.webContents.executeJavaScript(
      `(() => { const btn=document.querySelector(".approval-approve"); btn?.click(); return Boolean(btn); })()`,
      true,
    );
    await waitFor(
      `[...document.querySelectorAll(".tool-row")].some(r => r.textContent.includes("写入文件") && r.textContent.includes("已完成"))`,
      "写入完成",
    );
    await shot("write-completed");
    await win.webContents.executeJavaScript(
      `(() => { const rows=[...document.querySelectorAll(".tool-row")]; const target=rows.find(r=>r.textContent.includes("写入文件") && r.textContent.includes("已完成")); target?.querySelector(".tool-summary")?.click(); return Boolean(target); })()`,
      true,
    );
    await waitFor(`Boolean(document.querySelector(".diff-card"))`, "已批准的 diff 卡片");
    await shot("diff-expanded");
    // 展开 diff 行本体（add/del 配色）
    await win.webContents.executeJavaScript(
      `(() => { const head=document.querySelector(".diff-card .diff-head"); head?.click(); return Boolean(head); })()`,
      true,
    );
    await waitFor(`document.querySelectorAll(".diff-line").length > 0`, "diff 行渲染");
    await shot("diff-lines");

    // 做个计划 → 待办条（滚到顶部展示）
    await runtime.send(conversationId, "做个计划");
    await waitFor(`Boolean(document.querySelector(".todo-strip"))`, "待办条");
    await win.webContents.executeJavaScript(
      `(() => { const el=document.querySelector(".message-scroll"); if (el) el.scrollTop = 0; return true; })()`,
      true,
    );
    await sleep(400);
    await shot("todo-strip");

    console.log("SMOKE_OK", JSON.stringify({ shots, shotDir }));
  } catch (error) {
    console.error("SMOKE_FAIL", error);
    process.exitCode = 1;
  }
}

async function waitForWindow(): Promise<BrowserWindow> {
  for (let i = 0; i < 60; i++) {
    const win = BrowserWindow.getAllWindows()[0];
    if (win && !win.isDestroyed() && !win.webContents.isLoading()) return win;
    await sleep(200);
  }
  throw new Error("主窗口未就绪");
}
