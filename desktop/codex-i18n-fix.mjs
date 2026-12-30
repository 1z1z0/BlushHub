import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { lstat, mkdir, readFile, readdir, readlink, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { request } from "node:https";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { readExistingTextStrict, sha256Hex, writeAtomicFile } from "./app-file.mjs";
import { appendBatch, listDatabase, PREFIX, readDatabase } from "./codex-leveldb.mjs";

const CACHE = "statsig.cached.evaluations.";
const INDEX = "statsig.last_modified_time.evaluations";
// Public JS client identifier in Codex 26.1218 webview.asar (mxYL).
const SDK = "client-sYWqzCYMRkUg4DqqiZcR5DGTNl2iD7zNJY0HoeDLzxR";
// The locale provider calls WSBH.O -> client.getLayer, not getDynamicConfig.
const LAYER = "72216192";
const RULE = "blushhub_zh_cn";
const HOST = "ab.chatgpt.com";

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function failure(e) {
  return { ok: false, code: e.code || "INVALID_DATA", error: e.message };
}

async function exists(path) {
  try { await lstat(path); return true; }
  catch (e) { if (e.code !== "ENOENT") throw e; return false; }
}

function stripExtendedPathPrefix(path) {
  if (typeof path !== "string") return "";
  return path.replace(/^(?:\\\\\?\\|\\\?\?\\)/, "");
}

function extractDrive(path) {
  const cleaned = stripExtendedPathPrefix(path).trim();
  const match = /^([a-zA-Z]:)(?:[\\/]|$)/.exec(cleaned);
  return match ? match[1].toUpperCase() : null;
}

function hasWpSystemSegment(path) {
  return /[\\/]WpSystem(?:[\\/]|$)/i.test(stripExtendedPathPrefix(path));
}

function isUnderPackagesDir(targetDir, localAppData) {
  if (!targetDir || !localAppData) return false;
  const prefix = resolve(join(localAppData, "Packages")).toLowerCase() + "\\";
  const normalized = resolve(targetDir).toLowerCase();
  return normalized.startsWith(prefix);
}

export function formatCrossDriveError(storage) {
  const sys = storage?.systemDrive || "C:";
  const driveText = storage?.isWpSystem
    ? `${storage.actualDrive || "非系统盘"}\\WpSystem`
    : (storage?.actualDrive || storage?.packageVolume || "非系统盘");
  if (storage?.canMovePackage) {
    return `检测到商店版 Codex 安装在非系统盘（${driveText}），会触发 EXDEV 跨盘错误导致 Local Storage 无法落盘、所有离线中文缓存修复失效。请先点击「迁移 Codex 到 ${sys} 盘」（或在 Windows 设置中将 Codex 移回 ${sys} 盘），重启一次 Codex 后再重试。`;
  }
  return `检测到商店版 Codex 的数据目录指向非系统盘（${driveText}），会触发 EXDEV 跨盘错误导致 Local Storage 无法落盘、离线中文缓存修复失效。请先在 Windows「设置 → 系统 → 存储 → 保存新内容的地方」将「新的应用将保存到」改回 ${sys} 盘，卸载并重装 Codex，启动一次后再重试。`;
}

export async function inspectCodexStorage({
  dir = null,
  env = process.env,
  customDir = false,
  appxStorage = null,
  lstatFn = lstat,
  readlinkFn = readlink,
  realpathFn = realpath,
} = {}) {
  const systemDrive = extractDrive(appxStorage?.systemVolume)
    || extractDrive(env?.SystemDrive)
    || extractDrive(env?.LOCALAPPDATA)
    || "C:";
  const localAppDataDrive = extractDrive(env?.LOCALAPPDATA) || systemDrive;
  const base = {
    crossDrive: false,
    reason: null,
    systemDrive,
    actualDrive: null,
    localCachePath: null,
    localCacheRealPath: null,
    isWpSystem: false,
    packageFullName: appxStorage?.packageFullName || null,
    packageFamilyName: appxStorage?.packageFamilyName || null,
    packageVolume: appxStorage?.packageVolume || null,
    packageOnSystemVolume: typeof appxStorage?.packageOnSystemVolume === "boolean"
      ? appxStorage.packageOnSystemVolume : null,
    defaultVolume: appxStorage?.defaultVolume || null,
    defaultVolumeIsSystem: typeof appxStorage?.defaultVolumeIsSystem === "boolean"
      ? appxStorage.defaultVolumeIsSystem : null,
    canMovePackage: false,
  };
  if (customDir) return base;

  const usingNonPackageDir = Boolean(dir && !isUnderPackagesDir(dir, env?.LOCALAPPDATA));
  const checkCandidate = async (candidate) => {
    try {
      const st = await lstatFn(candidate);
      const isLink = st.isSymbolicLink();
      let target = null;
      if (isLink) {
        try { target = stripExtendedPathPrefix(await readlinkFn(candidate)); } catch {}
      }
      if (!target) {
        try { target = stripExtendedPathPrefix(await realpathFn(candidate)); } catch {}
      }
      return { exists: true, isLink, target: target || stripExtendedPathPrefix(candidate) };
    } catch {
      return null;
    }
  };

  let localCachePath = null;
  let localCacheRealPath = null;
  let isWpSystem = false;
  let localCacheCrossDrive = false;

  if (env?.LOCALAPPDATA && (!usingNonPackageDir || appxStorage?.packageFullName)) {
    const packages = join(env.LOCALAPPDATA, "Packages");
    let names = [];
    try {
      names = (await readdir(packages)).filter(n => /^OpenAI\.Codex_/i.test(n)).sort();
    } catch {}
    if (appxStorage?.packageFamilyName) {
      const fam = appxStorage.packageFamilyName.toLowerCase();
      names.sort((a, b) => Number(b.toLowerCase() === fam) - Number(a.toLowerCase() === fam) || a.localeCompare(b));
    }
    for (const name of names) {
      const pkgDir = join(packages, name);
      const cacheCandidate = join(pkgDir, "LocalCache");
      const cacheInfo = await checkCandidate(cacheCandidate);
      const info = cacheInfo || (await checkCandidate(pkgDir));
      if (!info) continue;
      localCachePath = cacheInfo ? cacheCandidate : pkgDir;
      localCacheRealPath = info.target;
      const realDrive = extractDrive(info.target);
      const wp = hasWpSystemSegment(info.target);
      const diffDrive = Boolean(info.isLink && realDrive && localAppDataDrive && realDrive !== localAppDataDrive);
      if (wp || diffDrive) {
        isWpSystem = wp;
        localCacheCrossDrive = true;
        break;
      }
    }
  }

  if (!localCacheCrossDrive && dir) {
    const dirInfo = await checkCandidate(dir);
    if (dirInfo?.target && hasWpSystemSegment(dirInfo.target)) {
      localCachePath ||= dir;
      localCacheRealPath = dirInfo.target;
      isWpSystem = true;
      localCacheCrossDrive = true;
    }
  }

  const packageOnNonSystemVolume = base.packageOnSystemVolume === false;
  const realDrive = extractDrive(localCacheRealPath);
  const packageVolumeDrive = extractDrive(base.packageVolume);
  const crossDrive = Boolean(localCacheCrossDrive || packageOnNonSystemVolume);
  const actualDrive = (localCacheCrossDrive ? realDrive : null)
    || (packageOnNonSystemVolume ? packageVolumeDrive : null)
    || realDrive
    || packageVolumeDrive
    || null;
  const reason = localCacheCrossDrive
    ? (isWpSystem ? "wp_system_junction" : "cross_drive_junction")
    : packageOnNonSystemVolume ? "non_system_volume" : null;
  const canMovePackage = Boolean(base.packageFullName && packageOnNonSystemVolume);

  return {
    ...base,
    crossDrive,
    reason,
    actualDrive,
    localCachePath,
    localCacheRealPath,
    isWpSystem,
    canMovePackage,
  };
}

export async function findCodexLevelDB({ dir, env = process.env } = {}) {
  if (dir) return resolve(dir);
  const roots = [];
  if (env.LOCALAPPDATA) {
    const packages = join(env.LOCALAPPDATA, "Packages");
    if (await exists(packages)) {
      for (const name of (await readdir(packages)).sort()) {
        if (/^OpenAI\.Codex_/i.test(name)) roots.push(join(packages, name, "LocalCache", "Roaming", "Codex"));
      }
    }
  }
  for (const base of [env.APPDATA, env.LOCALAPPDATA]) if (base) roots.push(join(base, "Codex"));
  for (const root of roots) {
    for (const sub of ["web/Codex/Default", "", "Default"]) {
      const db = join(root, sub, "Local Storage", "leveldb");
      if (await exists(join(db, "CURRENT"))) return db;
    }
  }
  return null;
}

async function network() {
  let timer, req;
  const status = { dns: false, reachable: false, suspicious: false };
  const probe = async () => {
    const ips = await lookup(HOST, { all: true });
    if (expired) return;
    status.dns = ips.length > 0;
    status.addresses = ips.map(({ address }) => address);
    status.suspicious = ips.some(({ address }) =>
      /^(?:(?:0|10|127)\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.|::1?$|f[cd][\da-f]{2}:|fe80:)/i.test(address));
    await new Promise((done, reject) => {
      req = request({ hostname: HOST, method: "HEAD", path: "/", agent: false }, res => {
        status.reachable = true;
        status.httpStatus = res.statusCode;
        res.resume();
        done();
      });
      req.on("error", reject);
      req.end();
    });
  };
  let expired = false;
  // Do not start an HTTP request after a slow DNS lookup has timed out.
  const timeout = new Promise(resolve => {
    timer = setTimeout(() => { expired = true; resolve(); }, 2500);
  });
  try { await Promise.race([probe(), timeout]); }
  catch (e) { status.reason = e.code || "NETWORK"; }
  finally { clearTimeout(timer); req?.destroy(); }
  return { ...status, ...(expired && { reason: "TIMEOUT" }) };
}

// A persistent Windows handle excludes both Chromium and other fixer instances
// throughout snapshot, write and verification. The path never enters PS source.
const guardScript = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
function Get-CodexDesktop {
  Get-Process -Name Codex,ChatGPT -ErrorAction SilentlyContinue | Where-Object {
    $_.Path -and ($_.ProcessName -eq 'Codex' -or $_.Path -match '\\OpenAI\.Codex_[^\\]+\\app\\ChatGPT\.exe$') -and
      (Test-Path -LiteralPath (Join-Path (Split-Path -Parent $_.Path) 'resources\app.asar'))
  }
}
$apps = if ($env:BH_CHECK_PROC -ne 'no') { @(Get-CodexDesktop) } else { @() }
if ($env:BH_CLOSE -eq 'yes' -and $apps.Count) {
  foreach ($p in $apps) { if ($p.MainWindowHandle -ne 0) { [void]$p.CloseMainWindow() } }
  for ($i=0; $i -lt 25 -and $apps.Count; $i++) {
    Start-Sleep -Milliseconds 200
    $apps = if ($env:BH_CHECK_PROC -ne 'no') { @(Get-CodexDesktop) } else { @() }
  }
}
$storageJson = ''
if ($env:BH_INSPECT_APPX -eq 'yes') {
  $storage = @{
    packageFullName = $null
    packageFamilyName = $null
    packageVolume = $null
    packageOnSystemVolume = $null
    defaultVolume = $null
    defaultVolumeIsSystem = $null
    systemVolume = $null
  }
  try {
    $vols = @(Get-AppxVolume -ErrorAction SilentlyContinue)
    $sysVol = $vols | Where-Object { $_.IsSystemVolume -and -not $_.IsOffline } | Select-Object -First 1
    if ($sysVol) { $storage.systemVolume = [string]$sysVol.PackageStorePath }
    $defVol = Get-AppxDefaultVolume -ErrorAction SilentlyContinue
    if ($defVol) {
      $storage.defaultVolume = [string]$defVol.PackageStorePath
      $storage.defaultVolumeIsSystem = [bool]$defVol.IsSystemVolume
    }
    $pkg = Get-AppxPackage -Name 'OpenAI.Codex' -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($pkg) {
      $storage.packageFullName = [string]$pkg.PackageFullName
      $storage.packageFamilyName = [string]$pkg.PackageFamilyName
      foreach ($v in $vols) {
        if ($v.IsOffline) { continue }
        $found = Get-AppxPackage -Name 'OpenAI.Codex' -Volume $v -ErrorAction SilentlyContinue | Where-Object { $_.PackageFullName -eq $pkg.PackageFullName } | Select-Object -First 1
        if ($found) {
          $storage.packageVolume = [string]$v.PackageStorePath
          $storage.packageOnSystemVolume = [bool]$v.IsSystemVolume
          break
        }
      }
    }
  } catch {}
  $storageJson = ([string][char]9) + ($storage | ConvertTo-Json -Compress -Depth 3)
}
$handle = $null
if ($env:BH_LOCK) {
  try { $handle = [IO.File]::Open($env:BH_LOCK,'Open','Read','None') } catch {}
}
try {
  [Console]::WriteLine(([int]($apps.Count -gt 0)).ToString() + [int]($null -ne $handle) + $storageJson)
  [void][Console]::ReadLine()
} finally { if ($handle) { $handle.Dispose() } }
`;

async function withGuard(dir, close, action, checkProcess = true, inspectAppx = false) {
  if (process.platform !== "win32") fail("PLATFORM", "目前仅支持 Windows。");
  const lock = dir && join(dir, "LOCK");
  const found = lock && await exists(lock);
  if (found && !(await lstat(lock)).isFile()) fail("LOCK", "LOCK 文件异常。");
  const child = spawn(join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", guardScript], {
      windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
      env: {
        ...process.env,
        BH_LOCK: found ? lock : "",
        BH_CLOSE: close ? "yes" : "no",
        BH_CHECK_PROC: checkProcess ? "yes" : "no",
        BH_INSPECT_APPX: inspectAppx ? "yes" : "no",
      },
    });
  child.stdin.on("error", () => {});
  const finished = new Promise(done => child.once("close", done));
  const timer = setTimeout(() => child.kill(), 12000);
  try {
    const line = await new Promise((done, reject) => {
      child.once("error", reject);
      createInterface({ input: child.stdout }).once("line", done);
      finished.then(() => done(""));
    });
    clearTimeout(timer);
    const tab = line.indexOf("\t");
    const flags = tab === -1 ? line : line.slice(0, tab);
    if (!/^[01]{2}$/.test(flags)) fail("GUARD", "无法检测进程或锁，请检查 Windows PowerShell。");
    let appxStorage = null;
    if (tab !== -1) {
      try { appxStorage = JSON.parse(line.slice(tab + 1)); } catch {}
    }
    const ensure = () => {
      if (child.exitCode != null || child.signalCode) fail("GUARD", "数据库锁已丢失。");
    };
    // A missing LOCK (including disappearance between enumeration and open) cannot grant write access.
    return await action({ running: flags[0] === "1", locked: !!dir && (!found || flags[1] !== "1"), appxStorage, ensure });
  } finally {
    clearTimeout(timer);
    child.stdin.end("\n");
    await finished;
  }
}

const movePackageScript = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$sysVol = Get-AppxVolume | Where-Object { $_.IsSystemVolume -and -not $_.IsOffline } | Select-Object -First 1
if (-not $sysVol) { throw '未找到可用的 Windows 系统盘应用卷。' }
$pkg = Get-AppxPackage -Name 'OpenAI.Codex' | Select-Object -First 1
if (-not $pkg) { throw '未检测到已安装的商店版 OpenAI.Codex。' }
Move-AppxPackage -Package $pkg.PackageFullName -Volume $sysVol
`;

function runPowerShellCapture(script, { timeoutMs = 120000, env = process.env } = {}) {
  return new Promise((done, reject) => {
    const psExe = join(process.env.SystemRoot || "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe");
    const child = spawn(psExe, ["-NoProfile", "-NonInteractive", "-Command", script], {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    const timer = setTimeout(() => {
      child.kill();
      reject(Object.assign(new Error("执行超时。"), { code: "TIMEOUT" }));
    }, timeoutMs);
    child.once("error", err => { clearTimeout(timer); reject(err); });
    child.once("close", code => {
      clearTimeout(timer);
      done({ code: code ?? 1, stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

async function runElevatedMoveScript() {
  const encoded = Buffer.from(movePackageScript, "utf16le").toString("base64");
  const launcher = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$proc = Start-Process -FilePath $ps -ArgumentList @('-NoProfile','-NonInteractive','-EncodedCommand',$env:BH_MOVE_ENC) -Verb RunAs -WindowStyle Hidden -Wait -PassThru
[Console]::WriteLine($proc.ExitCode)
`;
  const res = await runPowerShellCapture(launcher, {
    timeoutMs: 180000,
    env: { ...process.env, BH_MOVE_ENC: encoded },
  });
  if (res.code !== 0) {
    const text = `${res.stderr} ${res.stdout}`;
    if (/cancel|取消|1223/i.test(text)) fail("ELEVATION_CANCELED", "已取消管理员授权，也可以在 Windows「设置 → 应用 → 安装的应用」中手动将 Codex 移回系统盘。");
    fail("MOVE_FAILED", `无法以管理员权限启动迁移：${res.stderr || res.stdout || "未知错误"}`);
  }
  const exitCode = Number(res.stdout.split(/\r?\n/).at(-1));
  if (!Number.isFinite(exitCode) || exitCode !== 0) {
    fail("MOVE_FAILED", "管理员权限迁移未成功完成，请在 Windows「设置 → 系统 → 存储 → 保存新内容的地方」改回系统盘后卸载重装 Codex。");
  }
}

// Statsig JS calls its 31-based unsigned string hash _DJB2.
export function statsigHash(text) {
  let value = 0;
  for (let i = 0; i < text.length; i++) value = (31 * value + text.charCodeAt(i)) >>> 0;
  return String(value);
}

function object(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("CACHE", "Statsig 缓存格式异常，未覆盖。");
  return value;
}
function parse(text) {
  try { return object(JSON.parse(text)); }
  catch { fail("CACHE", "Statsig 缓存无法解析，未覆盖。"); }
}

function evaluation(raw, stableID = null) {
  // A synthetic response has no server cursor or full user snapshot. Keep those
  // unset/zero so the SDK requests a full refresh when connectivity returns.
  const wrapper = raw == null ? { source: "Cache", stableID, fullUserHash: null } : parse(raw);
  const data = raw == null ? {
    response_format: "init-v2", feature_gates: {}, dynamic_configs: {}, layer_configs: {},
    values: {}, param_stores: {}, exposures: {}, hash_used: "none", time: 0,
  } : parse(wrapper.data);
  const layers = object(data.layer_configs ??= {});
  const hashed = statsigHash(LAYER);
  const key = Object.hasOwn(layers, LAYER) || !Object.hasOwn(layers, hashed) ? LAYER : hashed;
  const v2 = data.response_format === "init-v2";
  const entry = object(layers[key] ??= v2 ? { r: RULE, s: [], ep: ["enable_i18n", "locale_source"], pr: {} }
    : { name: key, rule_id: RULE, secondary_exposures: [] });
  const value = object((v2 ? data.values?.[entry.v] : entry.value) ?? {});
  return { wrapper, data, entry, value, v2 };
}

export function mergeEvaluation(raw, now, stableID) {
  const { wrapper, data, entry, value, v2 } = evaluation(raw, stableID);
  const updated = { locale_source: "IDE", ...value, enable_i18n: true };
  if (v2) {
    // Multiple configs may share the same values reference.
    const values = data.values ??= {};
    if (Array.isArray(values)) entry.v = values.push(updated) - 1;
    else {
      let id = 0;
      while (Object.hasOwn(object(values), id)) id++;
      values[id] = updated;
      entry.v = String(id);
    }
  } else entry.value = updated;
  data.has_updates = true;
  data.time ??= 0;
  return JSON.stringify({ ...wrapper, receivedAt: now, data: JSON.stringify(data) });
}

function stableId(entries) {
  const raw = entries.get("statsig.stable_id." + statsigHash("k:" + SDK));
  if (raw) {
    try { const id = JSON.parse(raw); if (typeof id === "string") return id; } catch {}
  }
  return null;
}

function cacheKeys(entries) {
  return [...entries.keys()].filter(key => /^statsig\.cached\.evaluations\.\d+$/.test(key));
}

function state(raw, id) {
  if (raw == null) return "missing";
  const { data, wrapper, value } = evaluation(raw);
  if (!wrapper.source) fail("CACHE", "Statsig 缓存缺少来源字段，未覆盖。");
  if (wrapper.stableID != null && wrapper.stableID !== id) return "stale";
  return data.has_updates === true && value.enable_i18n === true ? "enabled" : "disabled";
}

function cacheStatus(entries) {
  const id = stableId(entries);
  const keys = cacheKeys(entries);
  const enabled = keys.filter(key => state(entries.get(key), id) === "enabled");
  return { keys, enabled: enabled.length, total: keys.length };
}

function derivedKey(uid, ids) {
  const custom = Object.keys(ids).sort((a, b) => a.localeCompare(b)).map(k => k + "-" + ids[k]).join(",");
  return CACHE + statsigHash("uid:" + uid + "|cids:" + custom + "|k:" + SDK);
}

async function targetKeys(entries, customDir) {
  const keys = new Set(cacheKeys(entries));
  const index = parse(entries.get(INDEX) ?? "{}");
  const id = stableId(entries);
  if (id) {
    const ids = { stableID: id, source_surface_stable_id: id };
    keys.add(derivedKey("", ids));
    keys.add(derivedKey("ua-" + id, ids));
    // Only the default desktop profile may consult its own local account IDs.
    // Never send or return credentials, claims or identifiers.
    if (!customDir) {
      const home = process.env.CODEX_HOME || join(homedir(), ".codex");
      const auth = await readExistingTextStrict(join(home, "auth.json"));
      if (auth.exists) {
        try {
          const tokens = JSON.parse(auth.text).tokens;
          const claims = JSON.parse(Buffer.from(tokens.access_token.split(".")[1], "base64url"));
          const info = claims["https://api.openai.com/auth"];
          const uid = info.chatgpt_user_id || info.user_id;
          const account = tokens.account_id || info.chatgpt_account_id;
          if (uid && account) {
            keys.add(derivedKey(uid, { ...ids, account_id: account }));
            keys.add(derivedKey(uid, { ...ids, account_id: account, workspace_id: account }));
          }
        } catch { /* API key or no locally available account metadata */ }
      }
    }
  }
  if (!keys.size) fail("NO_KEY", "没有可识别的 Statsig 缓存或稳定 ID，请先打开 Codex 并登录一次。");
  for (const key of keys) {
    if (!entries.has(key) && Object.hasOwn(index, key)) {
      fail("OVERFLOW", "评估可能存储在 IndexedDB，无法安全合并，请勿覆盖。");
    }
  }
  return { keys, index };
}

const backupRoot = dir => dir + ".blushhub-i18n";

async function latest(dir) {
  const root = backupRoot(dir);
  if (!await exists(root)) return null;
  if (!(await lstat(root)).isDirectory()) fail("BACKUP", "备份目录异常。");
  const name = (await readdir(root)).filter(n => /^\d{13}-[a-f0-9-]{36}$/.test(n)).sort().at(-1);
  return name ? { path: join(root, name), at: Number(name.slice(0, 13)) } : null;
}

async function fingerprint(dir) {
  const hashes = {};
  for (const file of await listDatabase(dir)) {
    hashes[file] = sha256Hex(file === "LOCK" ? "" : await readFile(join(dir, file)));
  }
  return JSON.stringify(hashes);
}

async function snapshot(dir, previous = false) {
  const root = backupRoot(dir);
  await mkdir(root, { recursive: true });
  if (!(await lstat(root)).isDirectory()) fail("BACKUP", "备份目录异常。");
  const at = Date.now();
  const name = at + "-" + randomUUID();
  const pending = join(root, ".pending-" + name);
  const path = join(root, (previous ? "before-restore-" : "") + name);
  await mkdir(pending);
  for (const file of await listDatabase(dir)) {
    await writeFile(join(pending, file), file === "LOCK" ? "" : await readFile(join(dir, file)),
      { flag: "wx", flush: true });
  }
  const digest = await fingerprint(pending);
  if (digest !== await fingerprint(dir)) fail("BACKUP", "备份校验失败。");
  await writeFile(path + ".json", digest, { flag: "wx", flush: true });
  await rename(pending, path);
  return { path, at };
}

async function restoreFiles(dir, source, ensure) {
  const names = await listDatabase(source);
  for (const file of names.filter(f => f !== "LOCK" && f !== "CURRENT").concat("CURRENT")) {
    const bytes = await readFile(join(source, file));
    ensure();
    await writeAtomicFile(join(dir, file), bytes);
  }
  for (const file of await listDatabase(dir)) {
    if (!names.includes(file) && file !== "LOCK") {
      ensure();
      await unlink(join(dir, file));
    }
  }
  if (await fingerprint(dir) !== await fingerprint(source)) fail("VERIFY", "还原校验失败。");
}

export async function diagnoseCodexI18n(options = {}) {
  const result = { exists: false, readable: false, backup: null, storage: null };
  const probe = network();
  try {
    const customDir = !!options.dir;
    let dir = null;
    let findError = null;
    try {
      dir = result.dir = await findCodexLevelDB(options);
    } catch (e) {
      findError = e;
    }
    const liveDir = customDir ? await findCodexLevelDB({ env: options.env }).catch(() => null) : dir;
    const checkProcess = !customDir || (!!liveDir && !!dir && dir.toLowerCase() === liveDir.toLowerCase());
    result.exists = !!dir && await exists(dir).catch(() => false);
    if (dir) result.backup = await latest(dir).catch(() => null);
    let appxStorage = null;
    await withGuard(dir, false, async ({ running, locked, appxStorage: appx }) => {
      Object.assign(result, { running, locked });
      appxStorage = appx ?? null;
    }, checkProcess, !customDir);
    const storage = result.storage = await inspectCodexStorage({
      dir,
      env: options.env,
      customDir,
      appxStorage,
    });
    if (storage.crossDrive) {
      if (result.exists) {
        try {
          const { entries } = await readDatabase(dir);
          result.readable = true;
          result.cache = cacheStatus(entries);
        } catch { /* crossDrive is the primary root cause */ }
      }
      fail("CROSS_DRIVE", formatCrossDriveError(storage));
    }
    if (findError) throw findError;
    if (!result.exists) fail("NOT_FOUND", "未找到 Codex 数据目录，请先启动一次桌面客户端。");
    const { entries } = await readDatabase(dir);
    result.readable = true;
    result.cache = cacheStatus(entries);
    result.ok = true;
  } catch (e) { Object.assign(result, failure(e)); }
  return { ...result, network: await probe };
}

async function change(options, restore) {
  const deadline = Date.now() + Math.min(3500, Math.max(0, Number(options.retryBusyMs) || 0));
  for (;;) {
    const result = await changeOnce(options, restore);
    const remaining = deadline - Date.now();
    // Both errors are raised before any snapshot or write. Never replay a partial mutation.
    if (remaining <= 0 || !["LOCK", "BUSY"].includes(result.code)) return result;
    await delay(Math.min(250, remaining));
  }
}

async function changeOnce(options, restore) {
  let backup;
  let storage = null;
  try {
    const customDir = !!options.dir;
    let dir = null;
    let findError = null;
    try {
      dir = await findCodexLevelDB(options);
    } catch (e) {
      findError = e;
    }
    if (!restore && !customDir && (!dir || !await exists(dir).catch(() => false))) {
      let appxStorage = null;
      await withGuard(null, false, async ({ appxStorage: appx }) => {
        appxStorage = appx ?? null;
      }, false, true);
      storage = await inspectCodexStorage({ dir, env: options.env, customDir: false, appxStorage });
      if (storage.crossDrive) fail("CROSS_DRIVE", formatCrossDriveError(storage));
    }
    if (findError) throw findError;
    if (!dir || !await exists(dir)) fail("NOT_FOUND", "未找到 Codex 数据目录。");
    const liveDir = customDir ? await findCodexLevelDB({ env: options.env }).catch(() => null) : dir;
    const checkProcess = !customDir || (!!liveDir && dir.toLowerCase() === liveDir.toLowerCase());
    const files = await listDatabase(dir);
    if (!files.includes("LOCK")) fail("LOCK", "找不到 LOCK 文件，无法安全取得数据库锁。");
    return await withGuard(dir, options.closeRunning === true, async ({ running, locked, appxStorage, ensure }) => {
      if (!restore && !customDir) {
        storage = await inspectCodexStorage({ dir, env: options.env, customDir: false, appxStorage });
        if (storage.crossDrive) fail("CROSS_DRIVE", formatCrossDriveError(storage));
      }
      if (running || locked) fail("BUSY", "Codex 仍在运行或数据库被占用，请从托盘完全退出 Codex 后重试。");
      ensure();
      if (restore) {
        backup = await latest(dir);
        if (!backup) fail("NO_BACKUP", "未找到可用备份。");
        const digest = await readExistingTextStrict(backup.path + ".json");
        if (digest.text !== await fingerprint(backup.path)) fail("BACKUP", "备份已损坏，取消还原。");
        await readDatabase(backup.path);
        const previous = await snapshot(dir, true);
        try { await restoreFiles(dir, backup.path, ensure); }
        catch (e) { await restoreFiles(dir, previous.path, ensure); throw e; }
        return { ok: true, dir, backup, previous };
      }
      const db = await readDatabase(dir);
      const { keys, index } = await targetKeys(db.entries, customDir);
      const now = Date.now();
      const writes = new Map();
      const id = stableId(db.entries);
      for (const key of keys) {
        const raw = db.entries.get(key);
        const status = state(raw, id);
        if (status === "enabled" || status === "stale") continue;
        writes.set(key, mergeEvaluation(raw, now, id));
        index[key] = now;
      }
      if (!writes.size) {
        const cache = cacheStatus(db.entries);
        if (!cache.enabled) fail("NO_KEY", "没有匹配当前设备的 Statsig 评估。");
        return { ok: true, dir, unchanged: true, cache, backup: await latest(dir), storage };
      }
      writes.set(INDEX, JSON.stringify(index));
      const puts = [...writes].map(([key, text]) => [Buffer.from(PREFIX + key),
        /[^\x00-\xff]/.test(text) ? Buffer.concat([Buffer.from([0]), Buffer.from(text, "utf16le")])
          : Buffer.from("\x01" + text, "latin1")]);
      const original = await readFile(db.log);
      const updated = appendBatch(original, db.sequence + 1n, puts);
      backup = await snapshot(dir);
      ensure();
      await writeAtomicFile(db.log, updated);
      try {
        const { entries } = await readDatabase(dir);
        for (const [key, text] of writes) if (entries.get(key) !== text) fail("VERIFY", "缓存回读校验失败。");
        const cache = cacheStatus(entries);
        if (!cache.enabled) fail("VERIFY", "中文开关未生效。");
        return { ok: true, dir, backup, cache, storage };
      } catch (e) {
        ensure();
        await writeAtomicFile(db.log, original);
        throw e;
      }
    }, checkProcess, !restore && !customDir);
  } catch (e) { return { ...failure(e), backup, storage }; }
}

export async function moveCodexToSystemDrive(options = {}) {
  let storage = null;
  try {
    if (process.platform !== "win32") fail("PLATFORM", "目前仅支持 Windows。");
    const inspect = async (closeRunning) => {
      let running = false;
      let appxStorage = null;
      await withGuard(null, closeRunning, async (state) => {
        running = state.running;
        appxStorage = state.appxStorage ?? null;
      }, true, true);
      const dir = await findCodexLevelDB({ env: options.env }).catch(() => null);
      const next = await inspectCodexStorage({ dir, env: options.env, customDir: false, appxStorage });
      return { running, storage: next };
    };
    const before = await inspect(options.closeRunning === true);
    storage = before.storage;
    if (before.running) fail("BUSY", "Codex 仍在运行，请先从托盘完全退出 Codex 后再迁移到系统盘。");
    if (!storage.crossDrive) return { ok: true, unchanged: true, storage };
    if (!storage.packageFullName) {
      fail("NOT_INSTALLED", "未检测到商店版 OpenAI.Codex 安装包，请在 Windows 设置中检查应用位置。");
    }
    if (!storage.canMovePackage) {
      fail("REINSTALL_REQUIRED", formatCrossDriveError(storage));
    }

    if (typeof options.execMove === "function") {
      await options.execMove(storage);
    } else {
      const direct = await runPowerShellCapture(movePackageScript, { timeoutMs: 120000 });
      if (direct.code !== 0) {
        const detail = `${direct.stderr} ${direct.stdout}`;
        if (/0x80070005|access is denied|unauthorizedaccess|拒绝访问/i.test(detail) && options.allowElevation !== false) {
          await runElevatedMoveScript();
        } else {
          fail("MOVE_FAILED", `迁移 Codex 到系统盘失败：${direct.stderr || direct.stdout || "未知错误"}。也可以在 Windows「设置 → 应用 → 安装的应用」中手动将 Codex 移回系统盘。`);
        }
      }
    }

    const after = await inspect(false);
    storage = after.storage;
    if (storage.crossDrive) {
      fail("STILL_CROSS_DRIVE", `迁移后仍检测到非系统盘存储路径（${storage.localCacheRealPath || storage.packageVolume}）。请先在 Windows「设置 → 系统 → 存储 → 保存新内容的地方」将「新的应用将保存到」改回 ${storage.systemDrive || "C:"} 盘，再卸载并重装 Codex。`);
    }
    return { ok: true, moved: true, storage };
  } catch (e) { return { ...failure(e), storage }; }
}

export const applyCodexI18nFix = (options = {}) => change(options, false);
export const restoreCodexI18nBackup = (options = {}) => change(options, true);
