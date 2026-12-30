import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSettingsStore } from "../desktop/settings.mjs";
import { classifyClientProcesses, createClientProcessManager } from "../desktop/client-process.mjs";

function proc(ProcessId, ExecutablePath, CommandLine = "", ParentProcessId = 0) {
  return { ProcessId, ExecutablePath, CommandLine, ParentProcessId, Name: ExecutablePath.split("/").at(-1) };
}

test("autoRestartClients defaults on, rejects non-booleans, persists and resets", async t => {
  const dir = await mkdtemp(join(tmpdir(), "bh-settings-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "settings.json");
  const store = createSettingsStore(path);
  assert.equal((await store.load()).autoRestartClients, true);
  assert.equal((await store.update({ autoRestartClients: "false" })).ok, false);
  assert.equal((await store.update({ autoRestartClients: false })).settings.autoRestartClients, false);
  const copy = createSettingsStore(path);
  await copy.load();
  assert.equal(copy.getPublic().autoRestartClients, false);
  assert.equal((await copy.reset()).settings.autoRestartClients, true);
});

const root = "C:/Program Files/WindowsApps/OpenAI.Codex_123/app";
const desktop = proc(10, root + "/Codex.exe");
const server = proc(11, root + "/resources/codex.exe", '"codex.exe" app-server --listen stdio://');
const claude = proc(20, "C:/Users/me/AnthropicClaude/app-1/claude.exe");
const agy = proc(30, "D:/Programs/Antigravity/Antigravity.exe");
const external = [
  proc(50, "C:/Users/me/.npm-global/codex.exe", "codex app-server", 99),
  proc(51, "C:/Program Files/Orca/Codex.exe", "codex app-server", 99),
  proc(52, "C:/Cursor/codex.exe", "codex", 10),
  proc(53, root + "/resources/codex.exe", "codex exec"),
  proc(54, "C:/Programs/Codex-old/codex.exe", "codex app-server"),
  proc(55, "C:/VS Code/codex", "codex app-server", 51),
  proc(56, "C:/apps/ChatGPT.exe"),
  proc(57, "C:/Program Files/Orca/codex.exe", "codex app-server-proxy", 10),
  { ...proc(58, "C:/Program Files/Orca/codex.exe", "codex"), HasAppAsar: true },
];
const classify = (clientId, rows, options) => classifyClientProcesses(rows, { clientId, selfPid: 100, ...options });

test("Codex distinguishes desktop, its children and orphaned servers from IDE and global CLI processes", () => {
  const rows = [
    desktop, server, ...external,
    { ...proc(12, root + "/ChatGPT.exe"), HasAppAsar: true },
    proc(13, "D:/other/codex", "codex app-server", 12),
    proc(14, "D:/Apps/Codex/resources/codex.exe", "codex app-server"),
    proc(15, "D:/Apps/CodexOther/codex.exe", "codex app-server"),
    proc(100, root + "/Codex.exe"),
  ];
  const status = classify("codex", rows, { installInfo: { executablePath: "D:\\Apps\\Codex\\Codex.exe" } });
  assert.deepEqual(status.desktopPids, [10, 12]);
  assert.deepEqual(status.appServerPids, [11, 13, 14]);
  assert.equal(classify("codex", external).running, false);
  assert.equal(classify("codex", [server]).desktopRunning, false);
  assert.equal(classify("codex", [server]).appServerRunning, true);
});

test("desktop paths, self exclusion and unsupported Claude Code", () => {
  const rows = [claude, agy, proc(21, "C:/WindowsApps/Claude_123/app/Claude.exe"),
    proc(22, "C:/cli/claude.exe"), proc(23, "C:/node.exe"), proc(100, agy.ExecutablePath)];
  assert.deepEqual(classify("claude-desktop", rows).pids, [20, 21]);
  assert.deepEqual(classify("antigravity", rows).pids, [30]);
  assert.equal(classify("claude-code", rows).supported, false);
  assert.equal(classify("claude-code", rows).running, false);
});

function fixture(initial, options = {}) {
  let rows = initial;
  const events = [];
  const manager = createClientProcessManager({
    platform: "win32", selfPid: 100,
    async runPs(script, env) {
      if (script.includes("Get-CimInstance")) return rows;
      assert.match(script, /CloseMainWindow/);
      assert.match(script, /Stop-Process/);
      const ids = JSON.parse(env.BH_FORCE_PIDS);
      events.push(["stop", JSON.parse(env.BH_DESKTOP_PIDS), ids]);
      if (!options.stuck) rows = rows.filter(row => !ids.includes(row.ProcessId));
      return options.stuck ? ids : [];
    },
    async launchTool(id) { events.push(["launch", id]); return { ok: true }; },
    ...options,
  });
  return { manager, events };
}

test("stop limits both graceful and force phases to classified PIDs and verifies exit", async () => {
  const { manager, events } = fixture([desktop, server, ...external]);
  const result = await manager.stopClient("codex");
  assert.equal(result.ok, true);
  assert.equal(result.stoppedAppServerCount, 1);
  assert.deepEqual(events, [["stop", [10], [10, 11]]]);
  assert.equal((await manager.stopClient("codex")).wasRunning, false);
  assert.equal(events.length, 1);
  assert.equal((await fixture([agy], { stuck: true }).manager.stopClient("antigravity")).ok, false);
});

test("restart skips idle clients on request, allows manual launch and cleans lingering servers", async () => {
  const { manager, events } = fixture([server, ...external]);
  const result = await manager.restartClient("codex", { onlyIfRunning: true });
  assert.equal(result.restarted, true);
  assert.equal((await manager.restartClient("codex", { onlyIfRunning: true })).skippedReason, "not_running");
  assert.equal((await manager.restartClient("codex")).ok, true);
  assert.deepEqual(events, [["stop", [], [11]], ["launch", "codex"], ["launch", "codex"]]);
});

test("unsupported targets never invoke PowerShell or launch", async () => {
  for (const [platform, id] of [["darwin", "codex"], ["win32", "claude-code"]]) {
    const { manager, events } = fixture([], { platform, runPs: () => events.push("unexpected") });
    assert.equal((await manager.inspectClient(id)).supported, false);
    assert.equal((await manager.restartClient(id)).supported, false);
    assert.deepEqual(events, []);
  }
});
