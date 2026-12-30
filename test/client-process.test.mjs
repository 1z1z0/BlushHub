import test from "node:test";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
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

test("a recycled desktop PID cannot claim an older external server", () => {
  const older = { ...external[0], ParentProcessId: 10, Created: "20260101000000000000" };
  const newer = { ...desktop, Created: "20260102000000000000" };
  assert.deepEqual(classify("codex", [older, newer]).pids, [10]);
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
      const stuck = options.stuck === true || ids.includes(options.stuck);
      if (!stuck) rows = rows.filter(row => !ids.includes(row.ProcessId));
      return stuck ? ids : [];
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

test("auto restart stops all active desktops before writing, then relaunches only those stopped", async () => {
  const { manager, events } = fixture([desktop, server, claude, ...external]);
  const result = await manager.runWithAutoRestart("all", () => {
    events.push("write");
    return { ok: true, marker: 1 };
  });
  assert.equal(result.marker, 1);
  assert.equal(result.restartResult.restarted, true);
  assert.deepEqual(events, [["stop", [10], [10, 11]], ["stop", [20], [20]], "write",
    ["launch", "codex"], ["launch", "claude-desktop"]]);
});

test("disabled, unsupported and idle clients mutate without stopping or launching", async () => {
  for (const [id, reason] of [["codex", "disabled"], ["claude-code", "unsupported"], ["antigravity", "not_running"]]) {
    const { manager, events } = fixture([desktop]);
    const result = await manager.runWithAutoRestart(id, () => ({ ok: true }), { enabled: id !== "codex" });
    assert.equal(result.ok, true);
    assert.equal(result.restartResult.skippedReason, reason);
    assert.deepEqual(events, []);
  }
});

test("write failure reopens the stopped client and keeps the original failure", async () => {
  const { manager, events } = fixture([desktop]);
  const result = await manager.runWithAutoRestart("codex", () => { throw new Error("write failed"); });
  assert.equal(result.ok, false);
  assert.equal(result.error, "write failed");
  assert.equal(result.restartResult.restarted, true);
  assert.deepEqual(events.at(-1), ["launch", "codex"]);
});

test("stop failure prevents mutation, launch failure preserves a successful write", async () => {
  const { manager } = fixture([desktop], { stuck: true });
  const failed = await manager.runWithAutoRestart("codex", () => ({ ok: true }));
  assert.equal(failed.ok, false);
  assert.equal(failed.restartResult.ok, false);
  const second = fixture([desktop], { launchTool: async () => ({ ok: false, error: "launch failed" }) });
  const written = await second.manager.runWithAutoRestart("codex", () => ({ ok: true }));
  assert.equal(written.ok, true);
  assert.equal(written.restartResult.error, "launch failed");
});

test("Codex repair waits for the LevelDB lock after exit and reopens even on BUSY", async () => {
  const { manager, events } = fixture([desktop], { waitMs: async () => events.push("wait") });
  let locked = true;
  const result = await manager.runWithAutoRestart("codex", () => {
    events.push("fix");
    return { ok: false, code: "BUSY" };
  }, { lockReleased: async () => { const ready = !locked; locked = false; return ready; } });
  assert.equal(result.code, "BUSY");
  assert.deepEqual(events, [["stop", [10], [10]], "wait", "fix", ["launch", "codex"]]);
});

test("batch stop failure recovers only clients successfully stopped and skips the write", async () => {
  const { manager, events } = fixture([desktop, claude], { stuck: 20 });
  const result = await manager.runWithAutoRestart("all", () => events.push("unexpected"));
  assert.equal(result.ok, false);
  assert.deepEqual(events, [["stop", [10], [10]], ["stop", [20], [20]], ["launch", "codex"]]);
});

test("IPC exposes trusted restart and serializes all Codex repairs with config changes", async () => {
  const source = await readFile(new URL("../desktop/main.mjs", import.meta.url), "utf8");
  const preload = await readFile(new URL("../desktop/preload.cjs", import.meta.url), "utf8");
  assert.match(preload, /restartTool: .*invoke\("blushhub:restart-tool", target\)/);
  assert.match(source, /handleTrusted\("blushhub:restart-tool"[^]*?isManagedDesktopClient\(clientId\)[^]*?withIpcClientLock\(clientId,/);
  assert.match(source, /withIpcClientLock\("codex", .*runWithAutoRestart\("codex"/);
  assert.equal(source.match(/handleTrusted\("blushhub:codex-i18n-.*runCodexMaintenance/g)?.length, 3);
  const section = source.slice(source.indexOf('"blushhub:import-tool-config"'), source.indexOf('"blushhub:restore-tool-config"'));
  assert.match(section, /if \(!cred.ok\)[^]*?withConfigRestart\(clientId,[^]*?auth.getSessionGeneration\(\)[^]*?configManager.importConfig/);
});

test("Windows graceful close only forces survivors and ignores recycled PIDs", { skip: process.platform !== "win32" }, async () => {
  const rows = [desktop, server, { ...desktop, ProcessId: 12 }].map(p => ({ ...p, Created: "20260101000000000000" }));
  let queried = false;
  let actions;
  const manager = createClientProcessManager({
    platform: "win32", selfPid: 100,
    async runPs(script, env) {
      if (!env) {
        if (queried) return [];
        queried = true;
        return rows;
      }
      // Exercise Windows PowerShell's JSON semantics against fake process objects only.
      const mocked = script.replaceAll("Get-Process", "Get-TestWindow").replaceAll("Stop-Process", "Stop-TestWindow");
      assert.doesNotMatch(mocked, /(?:Get|Stop)-Process/i);
      const source = `
        $ErrorActionPreference = 'Stop'
        $ProgressPreference = 'SilentlyContinue'
        function Get-TestWindow($Id) {
          $created = [datetime]'2026-01-01T00:00:00Z'
          if ($Id -eq 12) { $created = $created.AddSeconds(1) }
          $item = [pscustomobject]@{ Id=$Id; Handle=1; StartTime=$created; HasExited=$false; MainWindowHandle=1 }
          $item | Add-Member ScriptMethod CloseMainWindow {
            [Console]::WriteLine("close " + $this.Id)
            $this.HasExited = $true
          }
          $item | Add-Member ScriptMethod WaitForExit { $this.HasExited }
          $item
        }
        function Stop-TestWindow($InputObject, [switch]$Force) {
          [Console]::WriteLine("force " + $InputObject.Id)
          $InputObject.HasExited = $true
        }
      ` + mocked;
      const output = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand",
        Buffer.from(source, "utf16le").toString("base64")], { windowsHide: true, env: { ...process.env, ...env }, encoding: "utf8" });
      actions = output.trim().split(/\r?\n/);
      return JSON.parse(actions.pop());
    },
  });
  const result = await manager.stopClient("codex", { timeoutMs: 0 });
  assert.deepEqual(actions, ["close 10", "force 11"]);
  assert.equal(result.ok, true);
});
