import { execFile } from "node:child_process";
import { win32 } from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

export const DESKTOP_MANAGED_CLIENTS = new Set(["codex", "claude-desktop", "antigravity"]);
export const isManagedDesktopClient = (id) => DESKTOP_MANAGED_CLIENTS.has(id);

function pathKey(value) {
  return value && win32.isAbsolute(value) ? win32.normalize(value).toLowerCase() : "";
}

function detected(proc, info) {
  const path = pathKey(proc.ExecutablePath);
  return !!path && path === pathKey(info?.executablePath);
}

const serverArg = /(?:^|\s)"?app-server"?(?:\s|$)/i;
const codexRoot = /\\(?:windowsapps\\openai\.codex_[^\\]+|programs\\(?:openai\\)?codex)\\/;
export function isCodexDesktopProcess(proc, info) {
  const path = pathKey(proc.ExecutablePath);
  if (/^chatgpt\.exe$/i.test(proc.Name)) {
    return detected(proc, info) || (!!proc.HasAppAsar && /\\openai\.codex_[^\\]+\\app\\chatgpt\.exe$/.test(path));
  }
  // The CLI has the same filename on Windows. Never infer ownership from case alone.
  if (!/^codex\.exe$/i.test(proc.Name) || serverArg.test(proc.CommandLine)) return false;
  return detected(proc, info) || (!!proc.HasAppAsar && /\\codex\\codex\.exe$/.test(path)) ||
    /\\(?:windowsapps\\openai\.codex_[^\\]+\\app|programs\\(?:openai\\)?codex)\\codex\.exe$/.test(path);
}

export function isCodexDesktopAppServerProcess(proc, desktopPids, info) {
  if (!/^codex(?:\.exe)?$/i.test(proc.Name) || !serverArg.test(proc.CommandLine)) return false;
  // A parent PID may have been reused by a desktop started AFTER this server.
  const parentCreated = desktopPids.get?.(proc.ParentProcessId);
  if (desktopPids.has(proc.ParentProcessId) && !(parentCreated > proc.Created)) return true;
  const path = pathKey(proc.ExecutablePath);
  const exe = pathKey(info?.executablePath);
  const root = exe && win32.dirname(exe);
  return codexRoot.test(path) || (!!root && root !== win32.parse(root).root && path.startsWith(root + "\\"));
}

export function isClaudeDesktopProcess(proc, info) {
  return /^claude\.exe$/i.test(proc.Name) && (detected(proc, info) ||
    /\\(?:anthropicclaude|programs\\claude|windowsapps\\claude_[^\\]+)\\(?:app[^\\]*\\)?claude\.exe$/.test(pathKey(proc.ExecutablePath)));
}

export function isAntigravityDesktopProcess(proc, info) {
  return /^antigravity\.exe$/i.test(proc.Name) &&
    (detected(proc, info) || /\\antigravity\\antigravity\.exe$/.test(pathKey(proc.ExecutablePath)));
}

const classifiers = {
  codex: isCodexDesktopProcess,
  "claude-desktop": isClaudeDesktopProcess,
  antigravity: isAntigravityDesktopProcess,
};

export function classifyClientProcesses(processes, { clientId, installInfo, selfPid = process.pid }) {
  const supported = isManagedDesktopClient(clientId);
  const rows = supported ? processes.filter(({ ProcessId: id }) => Number.isSafeInteger(id) && id > 0 && id !== selfPid) : [];
  const desktops = rows.filter(p => classifiers[clientId](p, installInfo));
  const desktopPids = desktops.map(p => p.ProcessId);
  const parents = new Map(desktops.map(p => [p.ProcessId, p.Created]));
  const appServerPids = clientId === "codex"
    ? rows.filter(p => isCodexDesktopAppServerProcess(p, parents, installInfo)).map(p => p.ProcessId)
    : [];
  const pids = [...desktopPids, ...appServerPids];
  return {
    supported, running: pids.length > 0, desktopRunning: desktopPids.length > 0, appServerRunning: appServerPids.length > 0,
    desktopCount: desktopPids.length, appServerCount: appServerPids.length, desktopPids, appServerPids, pids,
  };
}

const QUERY = String.raw`
$session = (Get-Process -Id $PID).SessionId
$filter = "SessionId=$session AND (Name='Codex.exe' OR Name='codex' OR Name='ChatGPT.exe' OR Name='claude.exe' OR Name='Antigravity.exe')"
$rows = @(Get-CimInstance Win32_Process -Filter $filter | ForEach-Object {
  $path = $_.ExecutablePath
  $asar = $path -and $_.Name -in 'Codex.exe','ChatGPT.exe' -and (Test-Path -LiteralPath (Join-Path (Split-Path -LiteralPath $path) 'resources\app.asar') -ErrorAction SilentlyContinue)
  [pscustomobject]@{
    ProcessId=$_.ProcessId; ParentProcessId=$_.ParentProcessId; Name=$_.Name
    ExecutablePath=$path; CommandLine=$_.CommandLine; HasAppAsar=$asar
    Created=$_.CreationDate.ToUniversalTime().ToString('yyyyMMddHHmmssffffff')
  }
})
ConvertTo-Json -InputObject $rows -Compress
`;

// Keep process handles through both phases. A recycled PID must never be enough to stop a process.
const STOP = String.raw`
# Windows PowerShell 5.1 returns a single array object. Wrapping it in @() nests the PIDs.
$desktop = $env:BH_DESKTOP_PIDS | ConvertFrom-Json
$created = $env:BH_CREATED | ConvertFrom-Json
$targets = @(foreach ($id in ($env:BH_FORCE_PIDS | ConvertFrom-Json)) {
  $p = Get-Process -Id $id -ErrorAction SilentlyContinue
  if (!$p) { continue }
  try {
    $null = $p.Handle
    if ($p.StartTime.ToUniversalTime().ToString('yyyyMMddHHmmssffffff') -eq $created."$id") { $p }
  } catch { continue }
})
foreach ($p in $targets) {
  if ($desktop -contains $p.Id -and $p.MainWindowHandle -ne 0) { try { $null = $p.CloseMainWindow() } catch {} }
}
$timer = [Diagnostics.Stopwatch]::StartNew()
while ($timer.ElapsedMilliseconds -lt [int]$env:BH_GRACE_MS -and @($targets | Where-Object { !$_.HasExited }).Count) {
  Start-Sleep -Milliseconds 100
}
foreach ($p in $targets) {
  if (!$p.HasExited) { Stop-Process -InputObject $p -Force -ErrorAction SilentlyContinue }
}
$left = @(foreach ($p in $targets) { if (!$p.WaitForExit(1000)) { $p.Id } })
ConvertTo-Json -InputObject $left -Compress
`;

async function runPowerShell(script, env) {
  const source = "$ErrorActionPreference='Stop'\n[Console]::OutputEncoding=[Text.Encoding]::UTF8\n" + script;
  const shell = win32.join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
  const { stdout } = await promisify(execFile)(shell, [
    "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(source, "utf16le").toString("base64"),
  ], { windowsHide: true, timeout: 15000, env: { ...process.env, ...env } });
  const rows = JSON.parse(stdout);
  if (!Array.isArray(rows)) throw new Error("无效的进程列表。");
  return rows;
}

export function createClientProcessManager({
  platform = process.platform, selfPid = process.pid, runPs = runPowerShell,
  detectTools = async () => ({}), launchTool, waitMs = delay,
} = {}) {
  const supported = id => platform === "win32" && isManagedDesktopClient(id);
  const unsupported = () => classifyClientProcesses([], { clientId: null });
  function classify(rows, id, detected) {
    if (!supported(id)) return unsupported();
    const tools = detected?.tools ?? detected;
    const installInfo = tools?.[id] ?? (id === "claude-desktop" ? tools?.claude : null);
    return classifyClientProcesses(rows, { clientId: id, installInfo, selfPid });
  }

  async function inspectAll(detectedTools) {
    const ids = [...DESKTOP_MANAGED_CLIENTS];
    try {
      const [rows, detected] = platform === "win32" ? await Promise.all([runPs(QUERY), detectedTools ?? detectTools()]) : [[], null];
      return Object.fromEntries(ids.map(id => [id, classify(rows, id, detected)]));
    } catch {
      return Object.fromEntries(ids.map(id => [id, { ...unsupported(), error: "无法检测客户端进程。" }]));
    }
  }

  async function inspectClient(id, detectedTools) {
    return supported(id) ? (await inspectAll(detectedTools))[id] : unsupported();
  }

  async function stopClient(id, { detectedTools, timeoutMs = 3000 } = {}, snapshot) {
    const result = {
      ok: true, supported: supported(id), wasRunning: false,
      stoppedDesktopPids: [], stoppedAppServerPids: [], stoppedAppServerCount: 0,
    };
    if (!result.supported) return result;
    try {
      const [rows, detected] = await (snapshot ?? Promise.all([runPs(QUERY), detectedTools ?? detectTools()]));
      const before = classify(rows, id, detected);
      if (!before.running) return result;
      result.wasRunning = true;
      const created = Object.fromEntries(rows.filter(p => before.pids.includes(p.ProcessId)).map(p => [p.ProcessId, p.Created]));
      const remaining = await runPs(STOP, {
        BH_DESKTOP_PIDS: JSON.stringify(before.desktopPids), BH_FORCE_PIDS: JSON.stringify(before.pids),
        BH_CREATED: JSON.stringify(created), BH_GRACE_MS: String(Math.max(0, Math.min(timeoutMs, 10000))),
      });
      const after = await runPs(QUERY);
      // Children identified by parent alone can lose that association after graceful exit.
      if (remaining.length || classify(after, id, detected).running ||
          after.some(p => Object.hasOwn(created, p.ProcessId) && created[p.ProcessId] === p.Created)) {
        return { ...result, ok: false, error: "客户端仍在运行，请从托盘退出后重试。" };
      }
      return { ...result, stoppedDesktopPids: before.desktopPids, stoppedAppServerPids: before.appServerPids,
        stoppedAppServerCount: before.appServerCount };
    } catch {
      return { ...result, ok: false, error: "无法检测或关闭客户端，请检查进程权限。" };
    }
  }

  async function relaunch(id, outcome) {
    try {
      const launch = await launchTool(id);
      return { ...outcome, attempted: true, ok: launch.ok, restarted: launch.ok, error: launch.error };
    } catch {
      return { ...outcome, attempted: true, ok: false, error: "重新打开客户端失败。" };
    }
  }

  async function restartClient(id, options = {}) {
    const { ok, supported, wasRunning, stoppedAppServerCount, error } = await stopClient(id, options);
    const result = { ok, supported, wasRunning, stoppedAppServerCount, error, attempted: wasRunning, restarted: false };
    if (!supported) return { ...result, ok: false, skippedReason: "unsupported", error: "不支持重启此客户端。" };
    if (!ok) return result;
    if (!wasRunning && options.onlyIfRunning) return { ...result, skippedReason: "not_running" };
    return relaunch(id, result);
  }

  async function codexLockReleased(dir) {
    if (!dir) return true;
    const locked = await runPs(`
      try {
        $handle = [IO.File]::Open($env:BH_LOCK, 'Open', 'Read', 'None')
        $handle.Dispose()
        '[]'
      } catch [IO.FileNotFoundException] { '[]' }
        catch [IO.IOException] { '[1]' }
    `, { BH_LOCK: win32.join(dir, "LOCK") });
    return !locked.length;
  }

  async function runWithAutoRestart(target, mutate, { enabled = true, lockReleased } = {}) {
    const ids = target === "all" ? [...DESKTOP_MANAGED_CLIENTS] : [target];
    const outcome = {
      ok: true, supported: supported(ids[0]), attempted: false, wasRunning: false,
      restarted: false, stoppedAppServerCount: 0,
    };
    if (!outcome.supported || !enabled) {
      outcome.skippedReason = outcome.supported ? "disabled" : "unsupported";
      return { ...await mutate(), restartResult: outcome };
    }

    // Take one snapshot for the entire batch. Never open a client started after this point.
    const snapshot = Promise.all([runPs(QUERY), detectTools()]);
    const stops = await Promise.all(ids.map(id => stopClient(id, {}, snapshot)));
    const stopped = ids.filter((_, index) => stops[index].ok && stops[index].wasRunning);
    const failed = stops.find(stop => !stop.ok);
    outcome.wasRunning = stops.some(stop => stop.wasRunning);
    outcome.attempted = outcome.wasRunning;
    outcome.stoppedAppServerCount = stops.reduce((sum, stop) => sum + stop.stoppedAppServerCount, 0);
    let result;
    try {
      if (failed) {
        outcome.ok = false;
        outcome.error = failed.error;
        result = { ok: false, error: failed.error };
      } else {
        // The fixer acquires its own exclusive guard again during the actual write.
        if (lockReleased) {
          for (let attempt = 0; !await lockReleased(); attempt++) {
            if (attempt >= 5) throw new Error("Codex 数据库仍被占用，请稍后重试。");
            await waitMs(250);
          }
        }
        result = await mutate();
      }
    } catch (error) {
      result = { ok: false, error: error instanceof Error ? error.message : String(error) };
    } finally {
      const launches = await Promise.all(stopped.map(id => relaunch(id, outcome)));
      const launchFailure = launches.find(launch => !launch.ok);
      if (launchFailure) {
        outcome.ok = false;
        outcome.error = launchFailure.error || "重新打开客户端失败。";
      }
      outcome.restarted = outcome.ok && stopped.length > 0;
      if (outcome.ok && !outcome.wasRunning) outcome.skippedReason = "not_running";
    }
    return { ...result, restartResult: outcome };
  }

  return { inspectAll, inspectClient, stopClient, restartClient, runWithAutoRestart, codexLockReleased };
}
