import { stat } from "node:fs/promises";
import { execFile } from "node:child_process";
import { win32 } from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

export const DESKTOP_MANAGED_CLIENTS = new Set(["codex", "claude-desktop", "antigravity"]);
export const isManagedDesktopClient = (id) => DESKTOP_MANAGED_CLIENTS.has(id);

const CLIENT_LABELS = { codex: "Codex", "claude-desktop": "Claude 桌面端", antigravity: "Antigravity" };

async function canLaunchDesktop(info) {
  if (/^[\w.-]+![\w.-]+$/.test(info?.aumid)) return true;
  if (!info?.executablePath || !win32.isAbsolute(info.executablePath)) return false;
  return stat(info.executablePath).then(file => file.isFile(), () => false);
}

function pathKey(value) {
  return value && win32.isAbsolute(value) ? win32.normalize(value).toLowerCase() : "";
}

function detected(proc, info) {
  const path = pathKey(proc.ExecutablePath);
  return !!path && path === pathKey(info?.executablePath);
}

const serverArg = /(?:^|\s)"?app-server"?(?:\s|$)/i;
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

export function isCodexDesktopAppServerProcess(proc, desktopPids, knownServers) {
  if (!/^codex(?:\.exe)?$/i.test(proc.Name) || !serverArg.test(proc.CommandLine)) return false;
  // IDEs can launch the very same executable. Only a verified parent or a previously seen child is proof.
  if (proc.Created && knownServers?.get?.(proc.ProcessId) === proc.Created) return true;
  const parentCreated = desktopPids.get?.(proc.ParentProcessId);
  return desktopPids.has(proc.ParentProcessId) && !(parentCreated > proc.Created);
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

export function classifyClientProcesses(processes, { clientId, installInfo, knownServers, selfPid = process.pid }) {
  const supported = isManagedDesktopClient(clientId);
  const rows = supported ? processes.filter(({ ProcessId: id }) => Number.isSafeInteger(id) && id > 0 && id !== selfPid) : [];
  const desktops = rows.filter(p => classifiers[clientId](p, installInfo));
  const desktopPids = desktops.map(p => p.ProcessId);
  const parents = new Map(desktops.map(p => [p.ProcessId, p.Created]));
  const appServerPids = clientId === "codex"
    ? rows.filter(p => isCodexDesktopAppServerProcess(p, parents, knownServers)).map(p => p.ProcessId)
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
function Get-VisibleDesktopIds {
  foreach ($p in $targets) {
    if ($desktop -notcontains $p.Id -or $p.HasExited) { continue }
    $p.Refresh()
    if (!$p.HasExited -and $p.MainWindowHandle -ne 0) { $p.Id }
  }
}
if ($env:BH_RETRY -ne '1') {
  foreach ($p in $targets) {
    if ($desktop -contains $p.Id -and $p.MainWindowHandle -ne 0) { try { $null = $p.CloseMainWindow() } catch {} }
  }
  $timer = [Diagnostics.Stopwatch]::StartNew()
  while ($timer.ElapsedMilliseconds -lt [int]$env:BH_GRACE_MS -and @(Get-VisibleDesktopIds).Count) {
    Start-Sleep -Milliseconds 100
  }
}
# Do not tear down renderers or workers behind a save dialog.
$open = @(Get-VisibleDesktopIds)
$approved = $env:BH_FORCE_VISIBLE -eq '1'
if (!$open.Count -or $approved) {
  foreach ($p in $targets) {
    if ($p.HasExited) { continue }
    $p.Refresh()
    if (!$approved -and $desktop -contains $p.Id -and $p.MainWindowHandle -ne 0) {
      $open = @($p.Id)
      break
    }
    Stop-Process -InputObject $p -Force -ErrorAction SilentlyContinue
  }
}
$exited = @(foreach ($p in $targets) {
  if ($p.HasExited -or ((!$open.Count -or $approved) -and $p.WaitForExit(250))) { $p.Id }
})
if ($approved) { $open = @() }
ConvertTo-Json -InputObject @{stillOpenPids=$open; exitedPids=$exited} -Compress
`;

async function runPowerShell(script, env) {
  const source = "$ErrorActionPreference='Stop'\n[Console]::OutputEncoding=[Text.Encoding]::UTF8\n" + script;
  const shell = win32.join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
  const { stdout } = await promisify(execFile)(shell, [
    "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(source, "utf16le").toString("base64"),
  ], { windowsHide: true, timeout: 15000, env: { ...process.env, ...env } });
  const rows = JSON.parse(stdout);
  if (script !== STOP && !Array.isArray(rows)) throw new Error("无效的进程列表。");
  return rows;
}

export function createClientProcessManager({
  platform = process.platform, selfPid = process.pid, runPs = runPowerShell,
  detectTools = async () => ({}), launchTool, confirmForce, waitMs = delay,
} = {}) {
  const supported = id => platform === "win32" && isManagedDesktopClient(id);
  const unsupported = () => classifyClientProcesses([], { clientId: null });
  const knownServers = new Map();
  function installInfo(id, detected) {
    const tools = detected?.tools ?? detected;
    return tools?.[id] ?? (id === "claude-desktop" ? tools?.claude : null);
  }

  function classify(rows, id, detected) {
    if (!supported(id)) return unsupported();
    const status = classifyClientProcesses(rows, { clientId: id, installInfo: installInfo(id, detected), selfPid, knownServers });
    if (id === "codex") {
      knownServers.clear();
      for (const row of rows) {
        if (row.Created && status.appServerPids.includes(row.ProcessId)) knownServers.set(row.ProcessId, row.Created);
      }
    }
    return status;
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

  function prepare(id, rows, detected) {
    const before = classify(rows, id, detected);
    const created = Object.fromEntries(rows.filter(p => before.pids.includes(p.ProcessId)).map(p => [p.ProcessId, p.Created]));
    return { id, before, created, detected };
  }

  function initialResult(id, before) {
    return {
      clientId: id, ok: true, supported: supported(id), wasRunning: before.running,
      wasDesktopRunning: before.desktopRunning, wasAppServerRunning: before.appServerRunning,
      desktopExited: false, stoppedDesktopPids: [], stoppedAppServerPids: [], stoppedAppServerCount: 0,
    };
  }

  async function stopPrepared({ id, before, created, detected }, { timeoutMs = 5000, forceVisibleWindows = false, retry = false }) {
    const result = initialResult(id, before);
    if (!before.running) return result;
    const recordExits = exited => {
      result.stoppedDesktopPids = before.desktopPids.filter(pid => exited.includes(pid));
      result.stoppedAppServerPids = before.appServerPids.filter(pid => exited.includes(pid));
      result.stoppedAppServerCount = result.stoppedAppServerPids.length;
      result.desktopExited = before.desktopRunning && result.stoppedDesktopPids.length === before.desktopCount;
    };
    try {
      const report = await runPs(STOP, {
        BH_DESKTOP_PIDS: JSON.stringify(before.desktopPids), BH_FORCE_PIDS: JSON.stringify(before.pids),
        BH_CREATED: JSON.stringify(created), BH_GRACE_MS: String(Math.max(0, Math.min(timeoutMs, 10000))),
        BH_FORCE_VISIBLE: forceVisibleWindows ? "1" : "0", BH_RETRY: retry ? "1" : "0",
      });
      recordExits(report.exitedPids ?? []);
      if (report.stillOpenPids?.length) {
        return { ...result, ok: false, code: "WINDOW_OPEN", requiresForceConfirm: true, stillOpenPids: report.stillOpenPids,
          error: CLIENT_LABELS[id] + " 仍有窗口未自动关闭（可能存在未保存的内容），请先保存后再试，或确认强制关闭。" };
      }
    } catch {
      // The script may have stopped only some processes before failing. Verify before deciding whether to reopen.
    }
    for (let attempt = 0; attempt <= 3; attempt++) {
      if (attempt) await waitMs(250);
      try {
        const rows = await runPs(QUERY);
        const after = classify(rows, id, detected);
        const exited = before.pids.filter(pid => !rows.some(p => p.ProcessId === pid && p.Created === created[pid]));
        recordExits(exited);
        if (after.desktopRunning) result.desktopExited = false;
        if (!after.running && exited.length === before.pids.length) return result;
      } catch { /* retry short-lived CIM failures */ }
    }
    return { ...result, ok: false, error: "未能确认客户端已退出，已中止操作。" };
  }

  async function stopClient(id, options = {}) {
    if (!supported(id)) return initialResult(id, unsupported());
    try {
      const [rows, detected] = await Promise.all([runPs(QUERY), options.detectedTools ?? detectTools()]);
      return await stopPrepared(prepare(id, rows, detected), options);
    } catch {
      return { ...initialResult(id, unsupported()), ok: false, error: "无法检测或关闭客户端，请检查进程权限。" };
    }
  }

  async function launchClient(id, { skipIfRunning = false } = {}) {
    try {
      if (skipIfRunning && (await inspectClient(id)).desktopRunning) return { ok: true };
      const launch = await launchTool(id);
      if (!launch.ok || !supported(id)) return launch;
      const detected = await detectTools();
      const deadline = Date.now() + 3000;
      for (let attempt = 0; attempt <= 10; attempt++) {
        if ((await inspectClient(id, detected)).desktopRunning) return launch;
        if (Date.now() >= deadline || attempt === 10) break;
        await waitMs(300);
      }
      return { ok: false, error: "已发送启动请求，但未检测到客户端运行。" };
    } catch {
      return { ok: false, error: "重新打开客户端失败。" };
    }
  }

  async function restartClient(id, options = {}) {
    if (!supported(id)) return { ...initialResult(id, unsupported()), ok: false, attempted: false, restarted: false,
      skippedReason: "unsupported", error: "不支持重启此客户端。" };
    const result = await runWithAutoRestart(id, () => ({ ok: true }), options);
    const outcome = result.restartResult;
    if (outcome.ok && !outcome.wasRunning && !options.onlyIfRunning) {
      const launch = await launchClient(id);
      return { ...outcome, ...launch, attempted: true, restarted: launch.ok, skippedReason: undefined };
    }
    return { ...outcome, canceled: result.canceled, code: result.code, requiresForceConfirm: result.requiresForceConfirm,
      stillOpenPids: result.stillOpenPids };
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

  async function runWithAutoRestart(target, mutate, options = {}) {
    const ids = target === "all" ? [...DESKTOP_MANAGED_CLIENTS] : [target];
    const outcome = {
      ok: true, supported: supported(ids[0]), attempted: false, wasRunning: false, wasDesktopRunning: false,
      wasAppServerRunning: false, restarted: false, stoppedAppServerCount: 0, failedClients: [],
    };
    if (!outcome.supported || options.enabled === false) {
      outcome.skippedReason = outcome.supported ? "disabled" : "unsupported";
      return { ...await mutate(), restartResult: outcome };
    }

    let plans;
    try {
      const [rows, detected] = await Promise.all([runPs(QUERY), options.detectedTools ?? detectTools()]);
      plans = ids.map(id => prepare(id, rows, detected));
    } catch {
      const error = "无法检测客户端进程，已中止操作。";
      return { ok: false, error, restartResult: { ...outcome, ok: false, error } };
    }
    outcome.wasDesktopRunning = plans.some(p => p.before.desktopRunning);
    outcome.wasAppServerRunning = plans.some(p => p.before.appServerRunning);
    outcome.wasRunning = outcome.wasDesktopRunning || outcome.wasAppServerRunning;

    // Validate the entire batch before closing even the first window.
    for (const { id, before, detected } of plans) {
      const info = installInfo(id, detected);
      if (before.desktopRunning && !(await canLaunchDesktop(info))) {
        outcome.failedClients.push({ clientId: id, error: "找不到有效的启动入口，已保留运行中的客户端。" });
      }
    }
    if (outcome.failedClients.length) {
      const error = outcome.failedClients[0].error;
      return { ok: false, error, restartResult: { ...outcome, ok: false, error } };
    }

    outcome.attempted = outcome.wasRunning;
    const stops = await Promise.all(plans.map(plan => stopPrepared(plan, options)));
    let result;
    try {
      const blocked = stops.filter(stop => stop.requiresForceConfirm);
      if (blocked.length && confirmForce && stops.every(s => s.ok || s.requiresForceConfirm)) {
        if (await confirmForce(blocked.map(s => s.clientId))) {
          // Reuse only the original process identities. Never force a newly opened application.
          await Promise.all(stops.map(async (stop, i) => {
            if (stop.requiresForceConfirm) {
              stops[i] = await stopPrepared(plans[i], { ...options, forceVisibleWindows: true, retry: true });
            }
          }));
        } else {
          result = { ok: false, canceled: true };
        }
      }
      const failed = stops.find(stop => !stop.ok);
      if (!result && failed) {
        result = { ok: false, code: failed.code, error: failed.error, requiresForceConfirm: failed.requiresForceConfirm,
          stillOpenPids: failed.stillOpenPids };
      }
      if (!result) {
        if (options.lockReleased) {
          for (let attempt = 0; !await options.lockReleased(); attempt++) {
            if (attempt >= 5) throw new Error("Codex 数据库仍被占用，请稍后重试。");
            await waitMs(250);
          }
        }
        result = await mutate();
      }
    } catch (error) {
      result = { ok: false, error: error instanceof Error ? error.message : String(error) };
    } finally {
      outcome.clientResults = await Promise.all(stops.map(async stop => {
        if (!stop.desktopExited) return { ...stop, restarted: false };
        const launch = await launchClient(stop.clientId, { skipIfRunning: options.deployment });
        return { ...stop, restarted: launch.ok, ok: stop.ok && launch.ok,
          error: launch.ok ? stop.error : launch.error || "重新打开客户端失败。" };
      }));
      outcome.stoppedAppServerCount = stops.reduce((sum, stop) => sum + stop.stoppedAppServerCount, 0);
      outcome.failedClients = outcome.clientResults.filter(r => !r.ok).map(({ clientId, error }) => ({ clientId, error }));
      outcome.ok = !outcome.failedClients.length;
      outcome.error = outcome.failedClients[0]?.error;
      outcome.restarted = outcome.ok && outcome.clientResults.some(r => r.restarted);
      if (outcome.ok && !outcome.wasDesktopRunning) outcome.skippedReason = "not_running";
    }
    return { ...result, restartResult: outcome };
  }

  const pending = new Set();
  function track(operation) {
    return (...args) => {
      const task = operation(...args);
      pending.add(task);
      return task.finally(() => pending.delete(task));
    };
  }

  async function waitForIdle(timeoutMs = 5000) {
    let timer;
    try {
      return await Promise.race([
        Promise.allSettled([...pending]).then(() => true),
        new Promise(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    inspectAll, inspectClient, stopClient, launchClient, codexLockReleased, waitForIdle, busy: () => pending.size > 0,
    restartClient: track(restartClient), runWithAutoRestart: track(runWithAutoRestart),
  };
}
