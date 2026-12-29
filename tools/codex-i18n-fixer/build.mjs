import { execFileSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { build } from "vite";
import postject from "postject";

if (process.platform !== "win32") throw new Error("请在 Windows 上使用 Node.js 22 或 24 打包。");
const dir = "dist/codex-i18n-fixer";
const output = join(dir, "Codex中文修复工具.exe");
const main = join(dir, "cli.cjs");
const blob = join(dir, "sea.blob");
const config = join(dir, "sea.json");
await mkdir(dir, { recursive: true });
await build({ configFile: false, build: {
  outDir: dir, emptyOutDir: false, target: "node22", minify: false,
  lib: { entry: "tools/codex-i18n-fixer/cli.mjs", formats: ["cjs"], fileName: () => "cli.cjs" },
  rollupOptions: { external: /^node:/ },
} });
await writeFile(config, JSON.stringify({ main, output: blob, disableExperimentalSEAWarning: true }));
execFileSync(process.execPath, ["--experimental-sea-config", config], { stdio: "inherit" });

// Remove the copied runtime's Authenticode certificate before changing its PE resources.
const runtime = await readFile(process.execPath);
const pe = runtime.readUInt32LE(0x3c);
const optional = pe + 24;
if (runtime.readUInt32LE(pe) !== 0x4550 || runtime.readUInt16LE(optional) !== 0x20b) {
  throw new Error("需要 64 位 Windows Node.js。");
}
const security = optional + 112 + 4 * 8;
const offset = runtime.readUInt32LE(security);
const size = runtime.readUInt32LE(security + 4);
if (size && offset + size !== runtime.length) throw new Error("无法识别 Node.js 文件签名位置。");
runtime.fill(0, security, security + 8);
await writeFile(output, size ? runtime.subarray(0, offset) : runtime);
await postject.inject(output, "NODE_SEA_BLOB", await readFile(blob), {
  sentinelFuse: "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2",
});
execFileSync(output, ["--help"], { stdio: "inherit" });
for (const file of [main, config, blob]) await rm(file);
console.log(output);
