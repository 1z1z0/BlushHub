import { parseArgs } from "node:util";
import { createInterface } from "node:readline/promises";
import {
  applyCodexI18nFix,
  diagnoseCodexI18n,
  moveCodexToSystemDrive,
  restoreCodexI18nBackup,
} from "../../desktop/codex-i18n-fix.mjs";

const usage = "用法：Codex中文修复工具.exe [--check | --fix | --restore | --move-to-c] [--dir <leveldb 路径>] [--close-codex] [--json]";
const actions = {
  check: diagnoseCodexI18n,
  fix: applyCodexI18nFix,
  restore: restoreCodexI18nBackup,
  "move-to-c": moveCodexToSystemDrive,
};
const args = process.argv.slice(2);

function print(action, result) {
  const { dir, network, cache, backup, running, locked, storage, error } = result;
  if (dir) console.log("数据目录：" + dir);
  if (storage?.crossDrive) {
    console.log("存储异常：检测到商店版 Codex 位于非系统盘（" +
      (storage.localCacheRealPath || storage.packageVolume || storage.actualDrive || "非系统盘") + "）");
  }
  if (network) {
    console.log("ab.chatgpt.com：" + (network.suspicious ? "解析地址异常" :
      !network.dns ? "DNS 解析失败" : network.reachable ? "HTTPS 可达" : "HTTPS 不可达，可能存在 DNS 污染或网络限制"));
    if (network.addresses?.length) console.log("解析地址：" + network.addresses.join(", ") +
      (network.httpStatus ? "（根路径 HTTP " + network.httpStatus + "，不代表初始化成功）" : ""));
    console.log("桌面端：" + (running ? "运行中" : "未检测到运行") + (locked ? "，数据库被占用" : ""));
  }
  if (cache) console.log("enable_i18n：" + (cache.total ? cache.enabled + "/" + cache.total + " 条缓存已启用" : "暂无评估缓存"));
  if (backup) console.log("备份：" + new Date(backup.at).toLocaleString() + "  " + backup.path);
  else if (network) console.log("未找到备份");
  if (error) console.log("操作失败：" + error);
  else if (action === "move-to-c") {
    const sys = storage?.systemDrive || "C:";
    console.log(result.unchanged
      ? `Codex 已位于系统盘（${sys}），无需迁移。`
      : `已将 Codex 迁移至系统盘（${sys}）。请启动一次 Codex（确认登录）后彻底退出，再执行检测和修复。`);
  }
  else if (action === "fix") console.log((result.unchanged ? "无需重复修复。" : "已备份并写入缓存。") +
    "请重新启动 Codex，在 Settings → General → Language 选择简体中文。");
  else if (action === "restore") console.log("已还原整个本地存储目录。请重新启动 Codex。");
}

async function menu() {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log("Codex 桌面版 · 中文界面修复（DNS 污染绕过）\n仅修改本地缓存，联网刷新可能覆盖。请先保存工作并完全退出 Codex。");
    for (;;) {
      const choice = await rl.question("\n1 检测   2 一键修复中文（自动备份）   3 还原备份   4 迁移 Codex 到系统盘   0 退出\n请选择：");
      if (choice === "0") break;
      const action = ({ 1: "check", 2: "fix", 3: "restore", 4: "move-to-c" })[choice.trim()];
      if (!Object.hasOwn(actions, action)) continue;
      if (action === "restore" && (await rl.question("将覆盖备份之后的全部本地存储更改，确认请输入 Y：")).trim().toLowerCase() !== "y") continue;
      let result = await actions[action]();
      if (result.code === "BUSY" && (await rl.question("尝试正常关闭 Codex 桌面端并重试？请输入 Y 确认：")).trim().toLowerCase() === "y") {
        result = await actions[action]({ closeRunning: true });
      }
      print(action, result);
    }
  } finally { rl.close(); }
}

async function main() {
  if (!args.length) return menu();
  const flag = { type: "boolean" };
  const { values } = parseArgs({ args, options: {
    check: flag, fix: flag, restore: flag, "move-to-c": flag, json: flag, help: flag, "close-codex": flag, dir: { type: "string" },
  } });
  if (values.help) return console.log(usage);
  const selected = Object.keys(actions).filter(key => values[key]);
  if (selected.length > 1 || values.dir?.trim() === "") throw new Error(usage);
  const action = selected[0] || "check";
  const result = await actions[action]({ dir: values.dir, closeRunning: values["close-codex"] });
  if (values.json) console.log(JSON.stringify(result));
  else print(action, result);
  if (!result.ok) process.exitCode = 1;
}

main().catch(error => {
  console.log(args.includes("--json") ? JSON.stringify({ ok: false, error: error.message }) : error.message);
  process.exitCode = 2;
});
