import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { request } from "node:https";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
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
$handle = $null
if ($env:BH_LOCK) {
  try { $handle = [IO.File]::Open($env:BH_LOCK,'Open','Read','None') } catch {}
}
try {
  [Console]::WriteLine(([int]($apps.Count -gt 0)).ToString() + [int]($null -ne $handle))
  [void][Console]::ReadLine()
} finally { if ($handle) { $handle.Dispose() } }
`;

async function withGuard(dir, close, action, checkProcess = true) {
  if (process.platform !== "win32") fail("PLATFORM", "目前仅支持 Windows。");
  const lock = dir && join(dir, "LOCK");
  const found = lock && await exists(lock);
  if (found && !(await lstat(lock)).isFile()) fail("LOCK", "LOCK 文件异常。");
  const child = spawn(join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", guardScript], {
      windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
      env: { ...process.env, BH_LOCK: found ? lock : "", BH_CLOSE: close ? "yes" : "no", BH_CHECK_PROC: checkProcess ? "yes" : "no" },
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
    if (!/^[01]{2}$/.test(line)) fail("GUARD", "无法检测进程或锁，请检查 Windows PowerShell。");
    const ensure = () => {
      if (child.exitCode != null || child.signalCode) fail("GUARD", "数据库锁已丢失。");
    };
    return await action({ running: line[0] === "1", locked: !!found && line[1] !== "1", ensure });
  } finally {
    clearTimeout(timer);
    child.stdin.end("\n");
    await finished;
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
  const result = { exists: false, readable: false, backup: null };
  const probe = network();
  try {
    const dir = result.dir = await findCodexLevelDB(options);
    const liveDir = options.dir ? await findCodexLevelDB({ env: options.env }) : dir;
    const checkProcess = !options.dir || (!!liveDir && !!dir && dir.toLowerCase() === liveDir.toLowerCase());
    result.exists = !!dir && await exists(dir);
    if (dir) result.backup = await latest(dir);
    await withGuard(dir, false, async ({ running, locked }) => Object.assign(result, { running, locked }), checkProcess);
    if (!result.exists) fail("NOT_FOUND", "未找到 Codex 数据目录，请先启动一次桌面客户端。");
    const { entries } = await readDatabase(dir);
    result.readable = true;
    result.cache = cacheStatus(entries);
    result.ok = true;
  } catch (e) { Object.assign(result, failure(e)); }
  return { ...result, network: await probe };
}

async function change(options, restore) {
  let backup;
  try {
    const dir = await findCodexLevelDB(options);
    if (!dir || !await exists(dir)) fail("NOT_FOUND", "未找到 Codex 数据目录。");
    const liveDir = options.dir ? await findCodexLevelDB({ env: options.env }) : dir;
    const checkProcess = !options.dir || (!!liveDir && dir.toLowerCase() === liveDir.toLowerCase());
    const files = await listDatabase(dir);
    if (!files.includes("LOCK")) fail("LOCK", "找不到 LOCK 文件，无法安全取得数据库锁。");
    return await withGuard(dir, options.closeRunning === true, async ({ running, locked, ensure }) => {
      if (running || locked) fail("BUSY", "Codex 仍在运行或数据库被占用，请从托盘完全退出 Codex 后重试。");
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
      const { keys, index } = await targetKeys(db.entries, !!options.dir);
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
        return { ok: true, dir, unchanged: true, cache, backup: await latest(dir) };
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
        return { ok: true, dir, backup, cache };
      } catch (e) {
        ensure();
        await writeAtomicFile(db.log, original);
        throw e;
      }
    }, checkProcess);
  } catch (e) { return { ...failure(e), backup }; }
}

export const applyCodexI18nFix = (options = {}) => change(options, false);
export const restoreCodexI18nBackup = (options = {}) => change(options, true);
