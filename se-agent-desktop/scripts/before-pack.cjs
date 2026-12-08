// 打包 Windows 目标前，临时注入 @vscode/ripgrep-win32-x64 平台二进制。
// Linux 本机 npm 无法安装 win32 平台包（os 字段限制），从 npm registry
// 下载 tarball 放进 node_modules，随 electron-builder 一起打进 asar。
const { execSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

module.exports = async function beforePack(context) {
  if (context.electronPlatformName !== "win32") return;

  const root = context.packager.projectDir;
  const dest = path.join(root, "node_modules", "@vscode", "ripgrep-win32-x64");
  if (fs.existsSync(path.join(dest, "bin", "rg.exe"))) return;

  const version = require(path.join(root, "node_modules/@vscode/ripgrep/package.json")).version;
  const url = `https://registry.npmjs.org/@vscode/ripgrep-win32-x64/-/ripgrep-win32-x64-${version}.tgz`;
  const tmp = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "rgwin-"));
  execSync(`curl -fsSL "${url}" -o "${tmp}/p.tgz" && tar -xzf "${tmp}/p.tgz" -C "${tmp}"`);
  fs.cpSync(path.join(tmp, "package"), dest, { recursive: true });
  if (!fs.existsSync(path.join(dest, "bin", "rg.exe"))) {
    throw new Error(`injected ripgrep-win32-x64 missing bin/rg.exe (url=${url})`);
  }
  console.log(`[beforePack] injected @vscode/ripgrep-win32-x64@${version}`);
};
