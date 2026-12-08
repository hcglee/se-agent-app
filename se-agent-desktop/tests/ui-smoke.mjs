import { _electron as electron } from "@playwright/test";
import { mkdtemp, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const dataDir = await mkdtemp(join(tmpdir(), "se-agent-ui-"));
const screenshotDir = resolve("artifacts");
await mkdir(screenshotDir, { recursive: true });

const appEntry = resolve(".");
const packagedExecutable = process.env.SE_PACKAGED_EXECUTABLE;
const electronApp = await electron.launch({
  ...(packagedExecutable ? { executablePath: resolve(packagedExecutable) } : {}),
  args: [
    ...(packagedExecutable ? [] : [appEntry]),
    "--no-sandbox",
    "--disable-dev-shm-usage",
  ],
  env: {
    ...process.env,
    SE_DESKTOP_DATA_DIR: dataDir,
    ELECTRON_DISABLE_SECURITY_WARNINGS: "1",
  },
});

try {
  const page = await electronApp.firstWindow();
  await page.setViewportSize({ width: 1440, height: 940 });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });

  await page.waitForSelector("text=从一个任务开始", { timeout: 20_000 });
  await page.waitForTimeout(650);
  await page.screenshot({ path: join(screenshotDir, "01-welcome.png"), fullPage: true, animations: "disabled" });

  await page.getByRole("button", { name: "查看当前时间" }).click();
  await page.waitForSelector(".tool-row.success", { timeout: 20_000 });
  await page.waitForFunction(() => {
    const actions = document.querySelector(".message-actions");
    return Boolean(actions?.textContent?.includes("复制"));
  }, { timeout: 20_000 });
  await page.waitForTimeout(500);
  await page.screenshot({ path: join(screenshotDir, "02-tool-conversation.png"), fullPage: true, animations: "disabled" });

  await page.getByRole("button", { name: /模型与连接/ }).click();
  await page.waitForSelector("#settings-title");
  await page.waitForTimeout(450);
  await page.screenshot({ path: join(screenshotDir, "03-settings.png"), fullPage: true, animations: "disabled" });
  await page.getByRole("button", { name: "关闭设置" }).click();

  await page.getByRole("button", { name: /^插件$/ }).click();
  await page.getByRole("heading", { name: "从第一个插件开始" }).waitFor();
  await page.screenshot({ path: join(screenshotDir, "04-plugins-empty.png"), fullPage: true, animations: "disabled" });
  await page.locator(".plugin-manager input[type=file]").setInputFiles(resolve("examples/public/hello-plugin.zip"));
  await page.getByText(/已安装 Hello 扩展示例/).waitFor({ timeout: 15_000 });
  await page.getByRole("button", { name: "启用", exact: true }).click();
  await page.getByText("已启用", { exact: true }).first().waitFor();
  await page.screenshot({ path: join(screenshotDir, "05-plugin-manager.png"), fullPage: true, animations: "disabled" });
  await page.getByRole("textbox", { name: "搜索已安装插件" }).fill("不存在的插件");
  await page.getByText("没有匹配的插件", { exact: true }).waitFor();
  await page.getByRole("textbox", { name: "搜索已安装插件" }).fill("Hello");
  await page.locator(".plugin-list-item").filter({ hasText: "Hello 扩展示例" }).click();
  await page.getByRole("button", { name: "打开面板", exact: true }).click();
  await page.waitForFunction(() => Boolean(document.querySelector("iframe.plugin-frame")));
  await page.waitForTimeout(500);
  const pluginFrame = page.frames().find((frame) => frame.url().startsWith("se-plugin://"));
  if (!pluginFrame) throw new Error(`Plugin frame did not use se-plugin://: ${page.frames().map((frame) => frame.url()).join(", ")}`);
  await pluginFrame.locator("#refresh").click();
  await pluginFrame.locator("#output").filter({ hasText: "宿主返回" }).waitFor({ timeout: 10_000 });
  await page.screenshot({ path: join(screenshotDir, "06-plugin-view.png"), fullPage: true, animations: "disabled" });
  await page.getByRole("button", { name: /返回对话/ }).click();

  await page.getByRole("button", { name: "新建任务" }).click();
  await page.waitForSelector("text=从一个任务开始");

  if (errors.length) throw new Error(`Renderer errors:\n${errors.join("\n")}`);
  console.log("UI_SMOKE_OK", screenshotDir);
} finally {
  await electronApp.close();
}
