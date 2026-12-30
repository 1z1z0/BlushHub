/**
 * app-updater.mjs checks BlushHub updates with China-direct mirror priority
 * (`<origin>/blushhub-update.json`, `<origin>/downloads/blushhub.json`, and
 * public jsDelivr mirrors) in parallel with GitHub Releases, merges same-version
 * download sources so domestic mirrors are always tried first, supports
 * lightweight `app.asar` incremental hot-updates (with strict Electron major
 * compatibility, ASAR header validation, mandatory SHA-256 verification, and
 * atomic rollback-capable Windows swapper), and seamlessly falls back to full
 * NSIS `BlushHub-Setup-*.exe` self-upgrade & restart.
 */
import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { constants as fsConstants, createReadStream, createWriteStream } from "node:fs";
import { access, mkdir, open, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { validateMirrorDownloadUrl } from "./tool-installer.mjs";

export const DEFAULT_GITHUB_REPO = "1z1z0/BlushHub";
export const DEFAULT_UPDATE_MIRROR_ORIGIN = "https://blushapi.com";
export const PUBLIC_UPDATE_CDN_BASES = Object.freeze([
  "https://fastly.jsdelivr.net/gh",
  "https://testingcf.jsdelivr.net/gh",
]);
const CHECK_TIMEOUT_MS = 10_000;
const MIRROR_CHECK_TIMEOUT_MS = 5_000;
const DEFAULT_GITHUB_GRACE_MS = 1_500;
const DEFAULT_MIRROR_GRACE_MS = 2_500;
const DEFAULT_DOWNLOAD_IDLE_TIMEOUT_MS = 30_000;
const MAX_UPDATE_BYTES = 512 * 1024 * 1024;
const MAX_ASAR_BYTES = 100 * 1024 * 1024;
const MAX_ASAR_HEADER_BYTES = 2 * 1024 * 1024;
const SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/;
const ASAR_ASSET_RE = /^BlushHub-App-.*-e(\d+)\.asar$/i;

class SecurityIntegrityError extends Error {
  constructor(message) {
    super(message);
    this.name = "SecurityIntegrityError";
  }
}

export function parseSemverParts(rawVersion) {
  const cleaned = String(rawVersion || "")
    .trim()
    .replace(/^[vV]/, "");
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(cleaned);
  if (!match) return null;
  return {
    normalized: `${Number(match[1])}.${Number(match[2])}.${Number(match[3])}${match[4] ? `-${match[4]}` : ""}`,
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] || "",
  };
}

export function parseElectronMajor(rawVersion) {
  if (typeof rawVersion === "number") {
    return Number.isSafeInteger(rawVersion) && rawVersion > 0 ? rawVersion : null;
  }
  const cleaned = String(rawVersion || "")
    .trim()
    .replace(/^[vVeE]/, "");
  const match = /^(\d+)(?:\.\d+(?:\.\d+)?)?/.exec(cleaned);
  if (!match) return null;
  const major = Number(match[1]);
  return Number.isSafeInteger(major) && major > 0 ? major : null;
}

function comparePrerelease(a, b) {
  if (!a && !b) return 0;
  if (!a) return 1;
  if (!b) return -1;
  const partsA = a.split(".");
  const partsB = b.split(".");
  const len = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < len; i += 1) {
    const segA = partsA[i];
    const segB = partsB[i];
    if (segA === undefined) return -1;
    if (segB === undefined) return 1;
    if (segA === segB) continue;
    const numA = /^\d+$/.test(segA);
    const numB = /^\d+$/.test(segB);
    if (numA && numB) {
      const diff = Number(segA) - Number(segB);
      if (diff !== 0) return diff > 0 ? 1 : -1;
    } else if (numA !== numB) {
      return numA ? -1 : 1;
    } else {
      return segA > segB ? 1 : -1;
    }
  }
  return 0;
}

/**
 * compareSemver returns:
 *   1 if `a > b`
 *   0 if `a == b`
 *  -1 if `a < b`
 */
export function compareSemver(a, b) {
  const pa = parseSemverParts(a);
  const pb = parseSemverParts(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;

  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;

  return comparePrerelease(pa.prerelease, pb.prerelease);
}

function extractSha256Digest(rawDigest) {
  if (typeof rawDigest !== "string") return null;
  const trimmed = rawDigest.trim();
  if (SHA256_HEX_RE.test(trimmed)) return trimmed.toLowerCase();
  const prefixed = /^sha256:([0-9a-fA-F]{64})$/i.exec(trimmed);
  return prefixed ? prefixed[1].toLowerCase() : null;
}

function isGithubDownloadUrl(rawUrl) {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return (
      host === "github.com" ||
      host.endsWith(".github.com") ||
      host === "githubusercontent.com" ||
      host.endsWith(".githubusercontent.com")
    );
  } catch {
    return false;
  }
}

function dedupeUrls(urls) {
  const seen = new Set();
  const out = [];
  for (const url of urls) {
    if (!url || seen.has(url)) continue;
    seen.add(url);
    out.push(url);
  }
  return out;
}

function resolveManifestDownloadUrl(rawUrl, { manifestUrl = "", sameOrigin = false } = {}) {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (sameOrigin && manifestUrl && trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    try {
      const base = new URL(manifestUrl);
      const resolved = new URL(trimmed, base);
      if (resolved.origin !== base.origin) return null;
      return validateMirrorDownloadUrl(resolved.href);
    } catch {
      return null;
    }
  }
  return validateMirrorDownloadUrl(trimmed);
}

function formatSizeMb(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  return `约 ${(bytes / 1048576).toFixed(1)} MB`;
}

function createLinkedTimeoutSignal(parentSignal, timeoutMs) {
  const ctrl = new AbortController();
  let timer = null;
  const onParentAbort = () => ctrl.abort(parentSignal?.reason);

  if (parentSignal) {
    if (parentSignal.aborted) {
      ctrl.abort(parentSignal.reason);
      return { signal: ctrl.signal, cleanup: () => {} };
    }
    parentSignal.addEventListener("abort", onParentAbort, { once: true });
  }

  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      const err = new Error("Operation timed out");
      err.name = "TimeoutError";
      ctrl.abort(err);
    }, timeoutMs);
    timer.unref?.();
  }

  return {
    signal: ctrl.signal,
    cleanup() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (parentSignal) {
        parentSignal.removeEventListener("abort", onParentAbort);
      }
    },
  };
}

function waitWithGrace(promise, graceMs) {
  if (graceMs <= 0) return Promise.resolve({ settled: false });
  return new Promise((resolveWait) => {
    let finished = false;
    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      resolveWait({ settled: false });
    }, graceMs);
    timer.unref?.();

    promise.then(
      (value) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        resolveWait({ settled: true, value });
      },
      () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        resolveWait({ settled: true, value: null });
      },
    );
  });
}

// Keep staged installers and incremental ASAR packages outside %TEMP% on Windows. Only expire files we generated.
async function prepareInstallerDirectory(dir, keepPath = "") {
  await mkdir(dir, { recursive: true });
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const match = /^(\d{13})-[a-f0-9]{8}-[\w.-]+\.(?:exe|asar)$/i.exec(entry.name);
    if (entry.isFile() && match && Number(match[1]) < cutoff) {
      const fullPath = join(dir, entry.name);
      if (keepPath && fullPath === keepPath) continue;
      await rm(fullPath, { force: true }).catch(() => {});
    }
  }
}

async function recheckInstaller(path, bytes, sha256) {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    size += chunk.length;
    if (size > bytes) break;
    hash.update(chunk);
  }
  if (size !== bytes || hash.digest("hex") !== sha256.toLowerCase()) {
    throw new SecurityIntegrityError("安装包在下载后发生变化，文件大小或 SHA-256 校验失败，已中止安装。");
  }
}

function defaultQuitAndInstall(exePath, args) {
  return new Promise((resolveSpawn, rejectSpawn) => {
    let settled = false;
    let child;
    try {
      child = spawn(exePath, args, {
        detached: true,
        stdio: "ignore",
      });
    } catch (err) {
      rejectSpawn(err);
      return;
    }
    const onError = (err) => {
      if (settled) return;
      settled = true;
      rejectSpawn(err);
    };
    child.on("error", onError);
    child.once("spawn", () => {
      if (settled) return;
      settled = true;
      try {
        child.unref();
      } catch {
        // Ignore unref errors on already-detached handles.
      }
      resolveSpawn();
    });
  });
}

const WINDOWS_ASAR_SWAP_SCRIPT = [
  "param(",
  "  [Parameter(Mandatory = $true)][int]$ParentPid,",
  "  [Parameter(Mandatory = $true)][string]$StagedAsar,",
  "  [Parameter(Mandatory = $true)][string]$TargetAsar,",
  "  [Parameter(Mandatory = $true)][string]$AppExe",
  ")",
  "$ErrorActionPreference = 'Stop'",
  "$scriptPath = $MyInvocation.MyCommand.Path",
  "$backupAsar = \"$TargetAsar.bak\"",
  "$tempTarget = \"$TargetAsar.new\"",
  "try {",
  "  for ($i = 0; $i -lt 160; $i++) {",
  "    $proc = Get-Process -Id $ParentPid -ErrorAction SilentlyContinue",
  "    if (-not $proc) { break }",
  "    Start-Sleep -Milliseconds 150",
  "  }",
  "  Start-Sleep -Milliseconds 250",
  "  if (-not (Test-Path -LiteralPath $StagedAsar)) { exit 1 }",
  "  $swapped = $false",
  "  for ($attempt = 0; $attempt -lt 40; $attempt++) {",
  "    try {",
  "      Copy-Item -LiteralPath $StagedAsar -Destination $tempTarget -Force",
  "      if (Test-Path -LiteralPath $backupAsar) {",
  "        Remove-Item -LiteralPath $backupAsar -Force -ErrorAction SilentlyContinue",
  "      }",
  "      if (Test-Path -LiteralPath $TargetAsar) {",
  "        Move-Item -LiteralPath $TargetAsar -Destination $backupAsar -Force",
  "      }",
  "      try {",
  "        Move-Item -LiteralPath $tempTarget -Destination $TargetAsar -Force",
  "      } catch {",
  "        if ((Test-Path -LiteralPath $backupAsar) -and -not (Test-Path -LiteralPath $TargetAsar)) {",
  "          Move-Item -LiteralPath $backupAsar -Destination $TargetAsar -Force -ErrorAction SilentlyContinue",
  "        }",
  "        throw",
  "      }",
  "      $swapped = $true",
  "      break",
  "    } catch {",
  "      if (Test-Path -LiteralPath $tempTarget) {",
  "        Remove-Item -LiteralPath $tempTarget -Force -ErrorAction SilentlyContinue",
  "      }",
  "      Start-Sleep -Milliseconds 250",
  "    }",
  "  }",
  "  if ($swapped) {",
  "    Remove-Item -LiteralPath $backupAsar -Force -ErrorAction SilentlyContinue",
  "    Remove-Item -LiteralPath $StagedAsar -Force -ErrorAction SilentlyContinue",
  "  }",
  "} finally {",
  "  if ($AppExe -and (Test-Path -LiteralPath $AppExe)) {",
  "    Start-Process -FilePath $AppExe -ArgumentList '--updated' -ErrorAction SilentlyContinue",
  "  }",
  "  if ($scriptPath -and (Test-Path -LiteralPath $scriptPath)) {",
  "    Remove-Item -LiteralPath $scriptPath -Force -ErrorAction SilentlyContinue",
  "  }",
  "}",
  "",
].join("\r\n");

async function defaultApplyAsarUpdate({ stagedAsarPath, targetAsarPath, appExecPath, parentPid = process.pid }) {
  const scriptDir = join(tmpdir(), "blushhub-self-update");
  await mkdir(scriptDir, { recursive: true });
  const scriptPath = join(scriptDir, `apply-asar-${Date.now()}-${randomBytes(4).toString("hex")}.ps1`);
  await writeFile(scriptPath, WINDOWS_ASAR_SWAP_SCRIPT, { encoding: "ascii", mode: 0o600 });

  const args = [
    "-NoProfile",
    "-NonInteractive",
    "-WindowStyle",
    "Hidden",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    scriptPath,
    "-ParentPid",
    String(parentPid),
    "-StagedAsar",
    stagedAsarPath,
    "-TargetAsar",
    targetAsarPath,
    "-AppExe",
    appExecPath,
  ];

  try {
    await new Promise((resolveSpawn, rejectSpawn) => {
      let settled = false;
      let child;
      try {
        child = spawn("powershell.exe", args, {
          detached: true,
          stdio: "ignore",
          windowsHide: true,
        });
      } catch (err) {
        rejectSpawn(err);
        return;
      }
      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        rejectSpawn(err);
      });
      child.once("spawn", () => {
        if (settled) return;
        settled = true;
        try {
          child.unref();
        } catch {
          // Ignore unref errors on already-detached handles.
        }
        resolveSpawn();
      });
    });
  } catch (err) {
    await rm(scriptPath, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * verifyAsarHeader verifies the Chromium Pickle header and embedded JSON index
 * of a downloaded `.asar` archive so a corrupted file or non-ASAR response can
 * never overwrite `resources/app.asar`.
 */
export async function verifyAsarHeader(filePath) {
  let fh = null;
  try {
    const fileInfo = await stat(filePath);
    if (!fileInfo.isFile() || fileInfo.size < 20 || fileInfo.size > MAX_ASAR_BYTES) {
      return { ok: false, error: "增量更新包文件大小异常。" };
    }
    fh = await open(filePath, "r");
    const prefix = Buffer.alloc(16);
    const prefixRead = await fh.read(prefix, 0, 16, 0);
    if (prefixRead.bytesRead < 16) {
      return { ok: false, error: "增量更新包头部不完整。" };
    }

    const sizePicklePayload = prefix.readUInt32LE(0);
    const headerSize = prefix.readUInt32LE(4);
    const headerPicklePayload = prefix.readUInt32LE(8);
    const jsonSize = prefix.readUInt32LE(12);

    if (
      sizePicklePayload !== 4 ||
      headerSize < 8 ||
      headerSize > MAX_ASAR_HEADER_BYTES ||
      headerPicklePayload < 4 ||
      headerPicklePayload > headerSize ||
      jsonSize < 2 ||
      jsonSize > headerPicklePayload - 4 ||
      16 + jsonSize > fileInfo.size
    ) {
      return { ok: false, error: "增量更新包不是合法的 Electron ASAR 归档格式。" };
    }

    const jsonBuf = Buffer.alloc(jsonSize);
    const jsonRead = await fh.read(jsonBuf, 0, jsonSize, 16);
    if (jsonRead.bytesRead !== jsonSize) {
      return { ok: false, error: "无法读取增量更新包目录索引。" };
    }

    const header = JSON.parse(jsonBuf.toString("utf8"));
    const files = header && typeof header === "object" ? header.files : null;
    if (!files || typeof files !== "object" || !files["package.json"] || !files.desktop) {
      return { ok: false, error: "增量更新包缺少 BlushHub 必需核心目录（package.json / desktop）。" };
    }
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? `增量更新包结构校验失败：${err.message}` : "增量更新包结构校验失败。",
    };
  } finally {
    await fh?.close().catch(() => {});
  }
}

export function selectBestWindowsAsset(assets = []) {
  if (!Array.isArray(assets)) return null;
  const valid = assets
    .filter(
      (item) =>
        item &&
        typeof item.name === "string" &&
        typeof item.browser_download_url === "string" &&
        item.name.toLowerCase().endsWith(".exe") &&
        !item.name.toLowerCase().includes("__uninstaller") &&
        validateMirrorDownloadUrl(item.browser_download_url),
    )
    .map((item) => ({
      name: item.name,
      downloadUrl: item.browser_download_url,
      downloadUrls: [item.browser_download_url],
      sizeBytes: Number.isSafeInteger(Number(item.size)) && Number(item.size) > 0 ? Number(item.size) : 0,
      sha256: extractSha256Digest(item.digest || item.sha256),
      installerKind: /setup/i.test(item.name) ? "nsis" : "portable",
    }));
  if (valid.length === 0) return null;

  // Prefer verified assets (with valid SHA-256 digest), and among those prefer NSIS Setup.
  const verified = valid.filter((a) => Boolean(a.sha256));
  const pool = verified.length > 0 ? verified : valid;
  const setupExe = pool.find((a) => a.installerKind === "nsis");
  return setupExe ?? pool.find((a) => /portable/i.test(a.name)) ?? pool[0];
}

export function selectBestAsarAsset(assets = [], currentElectronMajor = null) {
  if (!Array.isArray(assets)) return null;
  const valid = assets
    .map((item) => {
      if (!item || typeof item.name !== "string" || typeof item.browser_download_url !== "string") return null;
      const match = ASAR_ASSET_RE.exec(item.name.trim());
      if (!match) return null;
      const electronMajor = parseElectronMajor(match[1]);
      const downloadUrl = validateMirrorDownloadUrl(item.browser_download_url);
      const sha256 = extractSha256Digest(item.digest || item.sha256);
      if (!electronMajor || !downloadUrl || !sha256) return null;
      return {
        name: item.name.trim(),
        downloadUrl,
        downloadUrls: [downloadUrl],
        sizeBytes: Number.isSafeInteger(Number(item.size)) && Number(item.size) > 0 ? Number(item.size) : 0,
        sha256,
        electronMajor,
        minElectronVersion: null,
        installerKind: "asar",
      };
    })
    .filter(Boolean);

  if (valid.length === 0) return null;
  if (currentElectronMajor) {
    const exact = valid.find((a) => a.electronMajor === currentElectronMajor);
    if (exact) return exact;
  }
  return valid[0];
}

function mergeSameVersionAsset(mirrorAsset, ghAsset) {
  if (!mirrorAsset && !ghAsset) return null;
  if (!mirrorAsset) return ghAsset;
  if (!ghAsset) return mirrorAsset;

  if (mirrorAsset.sha256 && ghAsset.sha256) {
    if (mirrorAsset.sha256.toLowerCase() !== ghAsset.sha256.toLowerCase()) {
      // Never mix download URLs when SHA-256 digests disagree; trust canonical GitHub Release.
      return ghAsset;
    }
    const mergedUrls = dedupeUrls([
      ...(Array.isArray(mirrorAsset.downloadUrls) ? mirrorAsset.downloadUrls : [mirrorAsset.downloadUrl]),
      ...(Array.isArray(ghAsset.downloadUrls) ? ghAsset.downloadUrls : [ghAsset.downloadUrl]),
    ]);
    return {
      ...mirrorAsset,
      downloadUrl: mergedUrls[0] || mirrorAsset.downloadUrl,
      downloadUrls: mergedUrls,
      sizeBytes: mirrorAsset.sizeBytes || ghAsset.sizeBytes || 0,
    };
  }

  return mirrorAsset.sha256 ? mirrorAsset : ghAsset;
}

function mergeCandidates(mirrorCandidate, ghCandidate) {
  if (!mirrorCandidate && !ghCandidate) return null;
  if (!mirrorCandidate) return ghCandidate;
  if (!ghCandidate) return mirrorCandidate;

  const cmp = compareSemver(mirrorCandidate.version, ghCandidate.version);
  if (cmp > 0) return mirrorCandidate;
  if (cmp < 0) return ghCandidate;

  const mergedExe = mergeSameVersionAsset(mirrorCandidate.asset, ghCandidate.asset);
  const mergedAsar =
    mirrorCandidate.asarAsset &&
    ghCandidate.asarAsset &&
    mirrorCandidate.asarAsset.electronMajor === ghCandidate.asarAsset.electronMajor
      ? mergeSameVersionAsset(mirrorCandidate.asarAsset, ghCandidate.asarAsset)
      : mirrorCandidate.asarAsset || ghCandidate.asarAsset || null;

  const primaryUrl = mergedAsar?.downloadUrl || mergedExe?.downloadUrl || "";
  const source = primaryUrl && !isGithubDownloadUrl(primaryUrl) ? "mirror" : "github";

  return {
    source,
    version: ghCandidate.version,
    releaseUrl: ghCandidate.releaseUrl || mirrorCandidate.releaseUrl,
    releaseNotes: mirrorCandidate.releaseNotes || ghCandidate.releaseNotes || "",
    publishedAt: ghCandidate.publishedAt || mirrorCandidate.publishedAt || null,
    asset: mergedExe,
    asarAsset: mergedAsar,
  };
}

export function createAppUpdater({
  currentVersion,
  githubRepo = process.env.BLUSHHUB_GITHUB_REPO || DEFAULT_GITHUB_REPO,
  getGatewayOrigin = () => DEFAULT_UPDATE_MIRROR_ORIGIN,
  fetcher = globalThis.fetch,
  openExternal,
  quitAndInstall = defaultQuitAndInstall,
  openInstaller,
  installerDirectory,
  applyAsarUpdate = defaultApplyAsarUpdate,
  onAppQuit = () => {},
  onStatusChange = () => {},
  downloadIdleTimeoutMs = DEFAULT_DOWNLOAD_IDLE_TIMEOUT_MS,
  githubGraceMs = DEFAULT_GITHUB_GRACE_MS,
  mirrorGraceMs = DEFAULT_MIRROR_GRACE_MS,
  isPackaged = false,
  resourcesPath = "",
  electronVersion = process.versions?.electron || "",
  appExecPath = process.execPath,
  portableExecutableFile = process.env.PORTABLE_EXECUTABLE_FILE || "",
}) {
  const runningElectronMajor = parseElectronMajor(electronVersion);

  let state = {
    phase: "idle", // idle | checking | available | up-to-date | downloading | ready | installing | error
    source: null, // "github" | "mirror" | null
    updateMode: null, // "asar" | "nsis" | "portable" | null
    currentVersion: parseSemverParts(currentVersion)?.normalized || String(currentVersion || "0.1.0"),
    latestVersion: null,
    hasUpdate: false,
    releaseUrl: `https://github.com/${githubRepo}/releases`,
    releaseNotes: "",
    publishedAt: null,
    assetName: null,
    assetSizeBytes: 0,
    percent: null,
    downloadedBytes: 0,
    speedMBps: 0,
    message: "",
    error: null,
  };

  let activeDownloadCtrl = null;
  let latestCandidate = null;
  let stagedUpdate = null;

  async function clearStagedUpdate({ removeFile = true } = {}) {
    const prev = stagedUpdate;
    stagedUpdate = null;
    if (removeFile && prev?.filePath) {
      await rm(prev.filePath, { force: true }).catch(() => {});
    }
  }

  function updateState(patch) {
    state = { ...state, ...patch };
    onStatusChange({ ...state });
    return { ...state };
  }

  async function fetchGithubLatestRelease(parentSignal) {
    const headers = {
      Accept: "application/vnd.github+json",
      "User-Agent": `BlushHub-Updater/${state.currentVersion}`,
      "Cache-Control": "no-cache",
    };

    const { signal, cleanup } = createLinkedTimeoutSignal(parentSignal, CHECK_TIMEOUT_MS);
    try {
      const latestApiUrl = `https://api.github.com/repos/${githubRepo}/releases/latest`;
      const res = await fetcher(latestApiUrl, {
        method: "GET",
        headers,
        signal,
      });

      if (res.status === 404) {
        const listRes = await fetcher(`https://api.github.com/repos/${githubRepo}/releases?per_page=5`, {
          method: "GET",
          headers,
          signal,
        });
        if (listRes.status === 404) {
          return {
            ok: false,
            code: "REPO_PRIVATE_OR_NO_RELEASE",
            error: `无法匿名访问 GitHub 仓库 (${githubRepo}) 的 Release（仓库当前可能为 Private 私有状态，设为 Public 公开后即可一键自动拉取更新）。`,
          };
        }
        if (!listRes.ok) {
          return { ok: false, error: `GitHub Releases 接口返回 HTTP ${listRes.status}。` };
        }
        const list = await listRes.json();
        const first = Array.isArray(list) ? list.find((r) => r && !r.draft) : null;
        if (!first) {
          return { ok: false, code: "NO_RELEASE", error: "GitHub 仓库暂无已发布的 Release 版本。" };
        }
        return { ok: true, release: first };
      }

      if (!res.ok) {
        return { ok: false, error: `查询 GitHub 最新版本失败（HTTP ${res.status}）。` };
      }
      const release = await res.json();
      return { ok: true, release };
    } finally {
      cleanup();
    }
  }

  async function fetchGithubCandidate(parentSignal) {
    try {
      const gh = await fetchGithubLatestRelease(parentSignal);
      if (gh.ok && gh.release) {
        const parsedVer = parseSemverParts(gh.release.tag_name || gh.release.name);
        if (!parsedVer) {
          return { candidate: null, error: "GitHub Release 版本号格式无法解析。" };
        }
        const asset = selectBestWindowsAsset(gh.release.assets);
        const asarAsset = selectBestAsarAsset(gh.release.assets, runningElectronMajor);
        return {
          candidate: {
            source: "github",
            version: parsedVer.normalized,
            releaseUrl:
              validateMirrorDownloadUrl(gh.release.html_url) || `https://github.com/${githubRepo}/releases`,
            releaseNotes: typeof gh.release.body === "string" ? gh.release.body.trim().slice(0, 1200) : "",
            publishedAt: typeof gh.release.published_at === "string" ? gh.release.published_at : null,
            asset,
            asarAsset,
          },
          error: null,
        };
      }
      return { candidate: null, error: gh.error || "无法连接 GitHub Releases。" };
    } catch (err) {
      if (parentSignal?.aborted) {
        return { candidate: null, error: null };
      }
      return {
        candidate: null,
        error:
          err instanceof Error && err.name === "TimeoutError"
            ? "连接 GitHub 超时，已切换国内镜像源检查。"
            : "无法直连 GitHub API（可开启系统代理或使用国内镜像）。",
      };
    }
  }

  function parseManifestCandidate(json, { source = "mirror", manifestUrl = "", sameOrigin = false } = {}) {
    if (!json || typeof json !== "object" || Array.isArray(json)) return null;
    const ver = parseSemverParts(json.version || json.tag_name)?.normalized;
    if (!ver) return null;

    const urlOpts = { manifestUrl, sameOrigin };
    const setupUrls = dedupeUrls(
      [
        json.setup_mirror_url,
        json.setupMirrorUrl,
        json.downloadUrl,
        json.url,
        json.setup_url,
        json.setupUrl,
      ].map((raw) => resolveManifestDownloadUrl(raw, urlOpts)),
    );
    const setupSha = extractSha256Digest(json.sha256 || json.setup_sha256 || json.setupSha256);
    const rawSize = Number(json.sizeBytes ?? json.setup_size_bytes ?? json.setupSizeBytes);
    const sizeBytes = Number.isSafeInteger(rawSize) && rawSize > 0 ? rawSize : 0;
    const rawFileName = typeof json.fileName === "string" ? json.fileName : "";
    const fileName =
      rawFileName.endsWith(".exe") && !/[\\/:"*?<>|]/.test(rawFileName)
        ? rawFileName
        : `BlushHub-Setup-${ver}.exe`;

    const asset =
      setupUrls.length > 0 && setupSha
        ? {
            name: fileName,
            downloadUrl: setupUrls[0],
            downloadUrls: setupUrls,
            sizeBytes,
            sha256: setupSha,
            installerKind: json.installerKind === "portable" ? "portable" : "nsis",
          }
        : null;

    const asarUrls = dedupeUrls(
      [
        json.asar_mirror_url,
        json.asarMirrorUrl,
        json.asar_url,
        json.asarUrl,
      ].map((raw) => resolveManifestDownloadUrl(raw, urlOpts)),
    );
    const asarSha = extractSha256Digest(json.asar_sha256 || json.asarSha256);
    const asarElectronMajor =
      parseElectronMajor(json.asar_electron_major ?? json.asarElectronMajor) ||
      parseElectronMajor(json.asar_electron_version ?? json.asarElectronVersion);
    const rawAsarMinElectron = json.asar_min_electron_version ?? json.asarMinElectronVersion ?? "";
    const asarMinElectronVersion = parseSemverParts(rawAsarMinElectron)?.normalized || null;
    const rawAsarSize = Number(json.asar_size_bytes ?? json.asarSizeBytes);
    const asarSizeBytes = Number.isSafeInteger(rawAsarSize) && rawAsarSize > 0 ? rawAsarSize : 0;
    const rawAsarFileName = typeof (json.asar_file_name || json.asarFileName) === "string"
      ? (json.asar_file_name || json.asarFileName).trim()
      : "";
    const asarFileName =
      rawAsarFileName.endsWith(".asar") && !/[\\/:"*?<>|]/.test(rawAsarFileName)
        ? rawAsarFileName
        : asarElectronMajor
          ? `BlushHub-App-${ver}-e${asarElectronMajor}.asar`
          : `BlushHub-App-${ver}.asar`;

    const asarAsset =
      asarUrls.length > 0 && asarSha && asarElectronMajor
        ? {
            name: asarFileName,
            downloadUrl: asarUrls[0],
            downloadUrls: asarUrls,
            sizeBytes: asarSizeBytes,
            sha256: asarSha,
            electronMajor: asarElectronMajor,
            minElectronVersion: asarMinElectronVersion,
            installerKind: "asar",
          }
        : null;

    if (!asset && !asarAsset) return null;

    const fallbackReleaseUrl = `https://github.com/${githubRepo}/releases/tag/v${ver}`;
    const primaryUrl = asarAsset?.downloadUrl || asset?.downloadUrl || "";
    const effectiveSource = primaryUrl && !isGithubDownloadUrl(primaryUrl) ? source : "github";

    return {
      source: effectiveSource,
      version: ver,
      releaseUrl: validateMirrorDownloadUrl(json.releaseUrl) || fallbackReleaseUrl,
      releaseNotes: typeof json.notes === "string" ? json.notes.slice(0, 1200) : "",
      publishedAt:
        typeof json.publishedAt === "string"
          ? json.publishedAt
          : typeof json.updated_at === "string"
            ? json.updated_at
            : null,
      asset,
      asarAsset,
    };
  }

  async function fetchManifestUrl(rawUrl, { source = "mirror", sameOrigin = false, parentSignal = null } = {}) {
    if (parentSignal?.aborted) return null;
    let url;
    try {
      url = validateMirrorDownloadUrl(rawUrl);
    } catch {
      return null;
    }
    if (!url) return null;

    const { signal, cleanup } = createLinkedTimeoutSignal(parentSignal, MIRROR_CHECK_TIMEOUT_MS);
    try {
      const res = await fetcher(url, {
        method: "GET",
        redirect: sameOrigin ? "error" : "follow",
        headers: { Accept: "application/json", "Cache-Control": "no-cache" },
        signal,
      });
      if (!res.ok) return null;
      if (sameOrigin && res.url && new URL(res.url).origin !== new URL(url).origin) return null;
      const contentType = (res.headers.get("content-type") || "").toLowerCase();
      if (contentType.includes("text/html")) return null;
      const json = await res.json();
      return parseManifestCandidate(json, { source, manifestUrl: url, sameOrigin });
    } catch {
      return null;
    } finally {
      cleanup();
    }
  }

  async function fetchMirrorUpdateManifest(parentSignal) {
    const candidates = [];
    const origin = getGatewayOrigin?.() || "";
    if (origin) {
      try {
        candidates.push({ url: new URL("/blushhub-update.json", origin).href, source: "mirror", sameOrigin: true });
        candidates.push({ url: new URL("/downloads/blushhub.json", origin).href, source: "mirror", sameOrigin: true });
      } catch {
        // Ignore invalid origin and continue to public CDN fallback.
      }
    }
    for (const cdnBase of PUBLIC_UPDATE_CDN_BASES) {
      candidates.push({
        url: `${cdnBase}/${githubRepo}@main/installers/blushhub-web.json`,
        source: "mirror",
        sameOrigin: false,
      });
    }
    for (const entry of candidates) {
      if (parentSignal?.aborted) return null;
      const parsed = await fetchManifestUrl(entry.url, {
        source: entry.source,
        sameOrigin: entry.sameOrigin,
        parentSignal,
      });
      if (parsed) return parsed;
    }
    return null;
  }

  async function checkAsarEligibility(candidate, { interactive = false } = {}) {
    if (interactive) return { eligible: false, reason: "interactive" };
    if (process.platform !== "win32") return { eligible: false, reason: "platform" };
    if (!isPackaged || !resourcesPath || portableExecutableFile || !appExecPath) {
      return { eligible: false, reason: "not-installed-package" };
    }
    const asarAsset = candidate?.asarAsset;
    if (!asarAsset?.downloadUrl || !asarAsset.sha256 || !SHA256_HEX_RE.test(asarAsset.sha256)) {
      return { eligible: false, reason: "no-verified-asar" };
    }
    if (!runningElectronMajor || !asarAsset.electronMajor || runningElectronMajor !== asarAsset.electronMajor) {
      return { eligible: false, reason: "electron-major-mismatch" };
    }
    if (asarAsset.minElectronVersion && compareSemver(electronVersion, asarAsset.minElectronVersion) < 0) {
      return { eligible: false, reason: "electron-version-too-old" };
    }

    const targetAsarPath = join(resourcesPath, "app.asar");
    try {
      const st = await stat(targetAsarPath);
      if (!st.isFile()) return { eligible: false, reason: "missing-asar" };
      await access(resourcesPath, fsConstants.W_OK);
      await access(targetAsarPath, fsConstants.W_OK);
    } catch {
      return { eligible: false, reason: "not-writable" };
    }

    return { eligible: true, targetAsarPath, asarAsset };
  }

  async function checkForUpdates({ background = false } = {}) {
    if (state.phase === "checking" || state.phase === "downloading" || state.phase === "installing") {
      return { ok: true, status: { ...state } };
    }

    const previousSnapshot = { ...state };
    if (!background) {
      updateState({
        phase: "checking",
        error: null,
        message: "正在检查最新版本（优先国内镜像）…",
      });
    }

    const mirrorCtrl = new AbortController();
    const ghCtrl = new AbortController();

    const mirrorTask = fetchMirrorUpdateManifest(mirrorCtrl.signal);
    const ghTask = fetchGithubCandidate(ghCtrl.signal);

    let mirrorCandidate = null;
    let ghResult = { candidate: null, error: null };

    const first = await Promise.race([
      mirrorTask.then((value) => ({ which: "mirror", value })),
      ghTask.then((value) => ({ which: "gh", value })),
    ]);

    if (first.which === "mirror") {
      mirrorCandidate = first.value;
      if (mirrorCandidate) {
        const ghWait = await waitWithGrace(ghTask, githubGraceMs);
        if (ghWait.settled && ghWait.value) {
          ghResult = ghWait.value;
        } else {
          ghCtrl.abort();
        }
      } else {
        ghResult = await ghTask;
      }
    } else {
      ghResult = first.value;
      if (ghResult.candidate) {
        const mirrorWait = await waitWithGrace(mirrorTask, mirrorGraceMs);
        if (mirrorWait.settled) {
          mirrorCandidate = mirrorWait.value;
        } else {
          mirrorCtrl.abort();
        }
      } else {
        mirrorCandidate = await mirrorTask;
      }
    }

    const candidate = mergeCandidates(mirrorCandidate, ghResult.candidate);

    if (!candidate) {
      if (background || previousSnapshot.phase === "ready") {
        if (previousSnapshot.phase === "ready" && stagedUpdate) {
          const restored = updateState(previousSnapshot);
          return { ok: false, background, error: ghResult.error || "检查更新失败，请检查网络连接后重试。", status: restored };
        }
        return { ok: false, background: true, error: ghResult.error || "检查更新失败，请检查网络连接后重试。", status: { ...state } };
      }
      const next = updateState({
        phase: "error",
        hasUpdate: false,
        updateMode: null,
        error: ghResult.error || "检查更新失败，请检查网络连接后重试。",
        message: "",
      });
      return { ok: false, error: next.error, status: next };
    }

    latestCandidate = candidate;
    const asarCheck = await checkAsarEligibility(candidate, { interactive: false });
    const preferredAsset = asarCheck.eligible ? candidate.asarAsset : candidate.asset;
    const preferredMode = asarCheck.eligible ? "asar" : (candidate.asset?.installerKind ?? null);

    const cmp = compareSemver(candidate.version, state.currentVersion);
    if (cmp <= 0) {
      await clearStagedUpdate();
      const next = updateState({
        phase: "up-to-date",
        source: candidate.source || null,
        updateMode: null,
        latestVersion: candidate.version,
        hasUpdate: false,
        releaseUrl: candidate.releaseUrl,
        releaseNotes: candidate.releaseNotes,
        publishedAt: candidate.publishedAt,
        assetName: preferredAsset?.name ?? null,
        assetSizeBytes: preferredAsset?.sizeBytes ?? 0,
        error: null,
        message: `当前已是最新版本（v${state.currentVersion}）。`,
      });
      return { ok: true, hasUpdate: false, status: next };
    }

    if (stagedUpdate) {
      const stagedCmp = compareSemver(candidate.version, stagedUpdate.version);
      if (stagedCmp <= 0) {
        const next = updateState({
          phase: "ready",
          source: stagedUpdate.source || candidate.source || "github",
          updateMode: stagedUpdate.updateMode,
          latestVersion: stagedUpdate.version,
          hasUpdate: true,
          releaseUrl: candidate.releaseUrl,
          releaseNotes: candidate.releaseNotes,
          publishedAt: candidate.publishedAt,
          assetName: stagedUpdate.assetName,
          assetSizeBytes: stagedUpdate.downloadedBytes,
          percent: 100,
          downloadedBytes: stagedUpdate.downloadedBytes,
          speedMBps: 0,
          error: null,
          message: `v${stagedUpdate.version} ${stagedUpdate.updateMode === "asar" ? "增量更新" : "新版本"}已下载并校验完成，点击「立即重启更新」即可升级。`,
        });
        return { ok: true, hasUpdate: true, ready: true, status: next };
      }
      await clearStagedUpdate();
    }

    const sizeHint = formatSizeMb(preferredAsset?.sizeBytes || 0);
    const hasVerifiedAsset = Boolean(preferredAsset?.sha256);
    const availableMessage = asarCheck.eligible
      ? `发现新版本 v${candidate.version}（增量热更${sizeHint ? ` · ${sizeHint}` : ""}），点击即可秒级下载校验并重启升级。`
      : hasVerifiedAsset
        ? `发现新版本 v${candidate.version}${sizeHint ? `（${sizeHint}）` : ""}，点击即可自动下载校验并安装更新。`
        : `发现新版本 v${candidate.version}（缺少 SHA-256 摘要，请前往 GitHub 发行页核验后手动下载）。`;

    const next = updateState({
      phase: "available",
      source: candidate.source || "github",
      updateMode: preferredMode,
      latestVersion: candidate.version,
      hasUpdate: true,
      releaseUrl: candidate.releaseUrl,
      releaseNotes: candidate.releaseNotes,
      publishedAt: candidate.publishedAt,
      assetName: preferredAsset?.name ?? null,
      assetSizeBytes: preferredAsset?.sizeBytes ?? 0,
      error: null,
      message: availableMessage,
    });
    return { ok: true, hasUpdate: true, status: next };
  }

  async function downloadVerifiedAsset({
    asset,
    version,
    maxBytes,
    updateMode,
    userCtrl,
  }) {
    if (!asset?.sha256 || !SHA256_HEX_RE.test(asset.sha256)) {
      throw new SecurityIntegrityError(
        "该更新包缺少有效的 SHA-256 完整性校验摘要，为保证安全已拒绝自动安装，请前往 GitHub 发行页手动下载。",
      );
    }

    const useInstallerDirectory = Boolean(installerDirectory);
    const dlDir = useInstallerDirectory ? installerDirectory : join(tmpdir(), "blushhub-self-update");
    if (useInstallerDirectory) await prepareInstallerDirectory(dlDir, stagedUpdate?.filePath || "");
    else await mkdir(dlDir, { recursive: true });
    const safeName = asset.name.replace(/[^A-Za-z0-9._-]/g, "_");
    const candidateUrls =
      Array.isArray(asset.downloadUrls) && asset.downloadUrls.length > 0
        ? asset.downloadUrls
        : [asset.downloadUrl];

    let lastTransportErr = null;
    let lastTimedOut = false;

    for (let idx = 0; idx < candidateUrls.length; idx += 1) {
      if (userCtrl.signal.aborted) {
        throw new Error("已取消更新下载。");
      }

      const candidateUrl = candidateUrls[idx];
      const attemptSource = isGithubDownloadUrl(candidateUrl) ? "github" : "mirror";
      const sourceLabel = attemptSource === "mirror" ? "BlushAPI 国内镜像" : "GitHub";
      const modeLabel = updateMode === "asar" ? "增量更新包" : "更新包";

      updateState({
        phase: "downloading",
        source: attemptSource,
        updateMode,
        assetName: asset.name,
        assetSizeBytes: asset.sizeBytes || 0,
        percent: 0,
        downloadedBytes: 0,
        speedMBps: 0,
        error: null,
        message:
          idx === 0
            ? `正在从 ${sourceLabel}下载${modeLabel} ${asset.name}…`
            : `主源不可用，正在自动切换 ${sourceLabel}下载${modeLabel} ${asset.name}…`,
      });

      const attemptCtrl = new AbortController();
      let attemptTimedOut = false;
      let idleTimer = null;
      const onUserAbort = () => attemptCtrl.abort(userCtrl.signal.reason);
      userCtrl.signal.addEventListener("abort", onUserAbort, { once: true });

      const resetIdleTimer = () => {
        if (idleTimer) clearTimeout(idleTimer);
        if (downloadIdleTimeoutMs > 0) {
          idleTimer = setTimeout(() => {
            attemptTimedOut = true;
            attemptCtrl.abort();
          }, downloadIdleTimeoutMs);
          idleTimer.unref?.();
        }
      };
      const clearIdleTimer = () => {
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
      };

      const destFile = join(dlDir, `${Date.now()}-${randomBytes(4).toString("hex")}-${safeName}`);
      try {
        resetIdleTimer();
        const res = await fetcher(candidateUrl, {
          method: "GET",
          redirect: "follow",
          headers: { "User-Agent": `BlushHub-Updater/${state.currentVersion}` },
          signal: attemptCtrl.signal,
        });
        resetIdleTimer();

        if (!res.ok || !res.body) {
          void res.body?.cancel?.().catch(() => {});
          lastTransportErr = new Error(`下载更新包失败（HTTP ${res.status}）。`);
          lastTimedOut = false;
          continue;
        }

        if (!validateMirrorDownloadUrl(res.url || candidateUrl)) {
          void res.body.cancel?.().catch(() => {});
          throw new SecurityIntegrityError("更新包重定向地址未通过 HTTPS 安全校验。");
        }

        const headerContentLength = Number(res.headers.get("content-length")) || 0;
        const totalBytes = headerContentLength || asset.sizeBytes || 0;
        if (totalBytes > maxBytes) {
          void res.body.cancel?.().catch(() => {});
          throw new SecurityIntegrityError("更新包体积超过安全上限，已中止下载。");
        }
        if (asset.sizeBytes > 0 && headerContentLength > 0 && headerContentLength !== asset.sizeBytes) {
          void res.body.cancel?.().catch(() => {});
          throw new SecurityIntegrityError("更新包文件大小与发布清单不一致，已中止下载。");
        }

        const maxAllowedBytes = totalBytes > 0 ? totalBytes : maxBytes;
        const hash = createHash("sha256");
        let downloadedBytes = 0;
        let lastEmit = 0;
        const startedAt = Date.now();

        const inspector = new Transform({
          transform(chunk, _encoding, callback) {
            resetIdleTimer();
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            downloadedBytes += buf.byteLength;
            if (downloadedBytes > maxAllowedBytes) {
              callback(new SecurityIntegrityError("更新安装包实际字节数超出声明大小，已中止下载。"));
              return;
            }
            hash.update(buf);
            const now = Date.now();
            if (now - lastEmit >= 200) {
              lastEmit = now;
              const elapsed = Math.max(0.2, (now - startedAt) / 1000);
              const speedMBps = downloadedBytes / (1024 * 1024) / elapsed;
              const percent = totalBytes > 0 ? Math.min(99, Math.round((downloadedBytes / totalBytes) * 100)) : null;
              updateState({
                phase: "downloading",
                source: attemptSource,
                updateMode,
                percent,
                downloadedBytes,
                assetSizeBytes: totalBytes || asset.sizeBytes,
                speedMBps: Number(speedMBps.toFixed(2)),
                message: `正在${updateMode === "asar" ? "增量" : ""}下载 v${version}：${(downloadedBytes / 1048576).toFixed(1)} MB${totalBytes > 0 ? ` / ${(totalBytes / 1048576).toFixed(1)} MB` : ""} (${speedMBps.toFixed(1)} MB/s)`,
              });
            }
            callback(null, buf);
          },
        });

        const writer = createWriteStream(destFile, { flags: "wx", mode: 0o600 });
        try {
          const nodeReadable = Readable.fromWeb(res.body);
          await pipeline(nodeReadable, inspector, writer, { signal: attemptCtrl.signal });
        } catch (streamErr) {
          try {
            await res.body.cancel?.();
          } catch {}
          await rm(destFile, { force: true }).catch(() => {});
          throw streamErr;
        } finally {
          clearIdleTimer();
        }

        if (userCtrl.signal.aborted) {
          await rm(destFile, { force: true }).catch(() => {});
          throw new Error("已取消更新下载。");
        }

        if (headerContentLength > 0 && downloadedBytes !== headerContentLength) {
          await rm(destFile, { force: true }).catch(() => {});
          lastTransportErr = new Error("更新包下载不完整，已自动清理临时文件，请重试。");
          lastTimedOut = false;
          continue;
        }
        if (asset.sizeBytes > 0 && downloadedBytes !== asset.sizeBytes) {
          await rm(destFile, { force: true }).catch(() => {});
          throw new SecurityIntegrityError("更新安装包体积与官方发布记录不一致，已自动拦截并清理临时文件。");
        }

        const actualSha256 = hash.digest("hex").toLowerCase();
        if (actualSha256 !== asset.sha256.toLowerCase()) {
          await rm(destFile, { force: true }).catch(() => {});
          throw new SecurityIntegrityError("更新安装包 SHA-256 校验未通过，已自动拦截并清理临时文件。");
        }

        if (userCtrl.signal.aborted) {
          await rm(destFile, { force: true }).catch(() => {});
          throw new Error("已取消更新下载。");
        }

        return {
          filePath: destFile,
          downloadedBytes,
          source: attemptSource,
        };
      } catch (err) {
        clearIdleTimer();
        await rm(destFile, { force: true }).catch(() => {});
        if (userCtrl.signal.aborted) {
          throw new Error("已取消更新下载。");
        }
        if (err instanceof SecurityIntegrityError) {
          throw err;
        }
        lastTimedOut = attemptTimedOut;
        lastTransportErr = attemptTimedOut
          ? Object.assign(new Error("更新包下载长时间无响应（已超时），请检查网络或代理后重试。"), {
              timedOut: true,
            })
          : err;
      } finally {
        clearIdleTimer();
        userCtrl.signal.removeEventListener("abort", onUserAbort);
      }
    }

    if (lastTimedOut) {
      throw Object.assign(new Error("更新包下载长时间无响应（已超时），请检查网络或代理后重试。"), {
        timedOut: true,
      });
    }
    throw lastTransportErr || new Error("下载更新包失败。");
  }

  async function launchInstaller({ filePath, downloadedBytes }, sha256, args, signal) {
    // Retry once for short-lived scanner locks. Windows can then open the
    // interactive installer without silent flags or forced elevation.
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        signal.throwIfAborted();
        try {
          await quitAndInstall(filePath, args);
          return;
        } catch (err) {
          if (!["EACCES", "EPERM", "EBUSY"].includes(err?.code)) throw err;
          if (attempt === 0) {
            await delay(800, undefined, { signal });
          } else {
            if (!openInstaller) throw err;
            updateState({ message: "Windows 未允许直接启动，正在通过系统打开安装程序，请按提示操作…" });
          }
          await recheckInstaller(filePath, downloadedBytes, sha256);
        }
      }
      signal.throwIfAborted();
      const failure = await openInstaller(filePath);
      if (failure) throw new Error(failure);
    } catch (err) {
      await rm(filePath, { force: true }).catch(() => {});
      if (err instanceof SecurityIntegrityError) throw err;
      throw new Error(`无法启动更新安装程序，请检查 Windows 权限或前往 GitHub 发行页手动安装。${err?.message || ""}`);
    }
  }

  async function applyVerifiedPayload(payload, { interactive = false, signal } = {}) {
    if (payload.updateMode === "asar") {
      updateState({
        phase: "installing",
        source: payload.source,
        updateMode: "asar",
        assetName: payload.assetName,
        assetSizeBytes: payload.downloadedBytes,
        percent: 100,
        downloadedBytes: payload.downloadedBytes,
        speedMBps: 0,
        error: null,
        message: `v${payload.version} 增量包校验完成，正在替换核心文件并重启 BlushHub…`,
      });

      await Promise.resolve(
        applyAsarUpdate({
          stagedAsarPath: payload.filePath,
          targetAsarPath: payload.targetAsarPath,
          appExecPath,
          parentPid: process.pid,
        }),
      );

      setTimeout(() => {
        onAppQuit();
      }, 250);

      return { ok: true, installing: true, updateMode: "asar", status: { ...state } };
    }

    updateState({
      phase: "installing",
      source: payload.source,
      updateMode: payload.installerKind,
      assetName: payload.assetName,
      assetSizeBytes: payload.downloadedBytes,
      percent: 100,
      downloadedBytes: payload.downloadedBytes,
      speedMBps: 0,
      error: null,
      message: `v${payload.version} 下载校验完成，正在启动自动覆盖升级…`,
    });

    const installerArgs =
      payload.installerKind === "nsis" && !interactive
        ? ["/S", "--updated", "--force-run"]
        : [];

    await launchInstaller(
      { filePath: payload.filePath, downloadedBytes: payload.downloadedBytes },
      payload.sha256,
      installerArgs,
      signal,
    );

    setTimeout(() => {
      onAppQuit();
    }, 250);

    return { ok: true, installing: true, updateMode: payload.installerKind, status: { ...state } };
  }

  async function downloadUpdate({ background = false } = {}) {
    if (activeDownloadCtrl || state.phase === "downloading" || state.phase === "installing") {
      return { ok: false, error: "更新正在下载或安装中，请稍候。" };
    }

    if (!latestCandidate) {
      const checked = await checkForUpdates({ background });
      if (!checked.ok) return checked;
    }

    if (activeDownloadCtrl || state.phase === "downloading" || state.phase === "installing") {
      return { ok: false, error: "更新正在下载或安装中，请稍候。" };
    }

    if (!latestCandidate || compareSemver(latestCandidate.version, state.currentVersion) <= 0) {
      return { ok: true, upToDate: true, status: { ...state } };
    }

    if (stagedUpdate && compareSemver(stagedUpdate.version, latestCandidate.version) >= 0) {
      const next = updateState({
        phase: "ready",
        source: stagedUpdate.source,
        updateMode: stagedUpdate.updateMode,
        latestVersion: stagedUpdate.version,
        hasUpdate: true,
        assetName: stagedUpdate.assetName,
        assetSizeBytes: stagedUpdate.downloadedBytes,
        percent: 100,
        downloadedBytes: stagedUpdate.downloadedBytes,
        speedMBps: 0,
        error: null,
        message: `v${stagedUpdate.version} ${stagedUpdate.updateMode === "asar" ? "增量更新" : "新版本"}已下载并校验完成，点击「立即重启更新」即可升级。`,
      });
      return { ok: true, ready: true, updateMode: stagedUpdate.updateMode, status: next };
    }

    const asarCheck = await checkAsarEligibility(latestCandidate, { interactive: false });
    if (activeDownloadCtrl || state.phase === "installing") {
      return { ok: false, error: "更新正在下载或安装中，请稍候。" };
    }
    const hasExeAsset = Boolean(latestCandidate.asset?.downloadUrl);

    if ((!asarCheck.eligible && !hasExeAsset) || process.platform !== "win32") {
      if (background) {
        return { ok: false, background: true, status: { ...state } };
      }
      if (openExternal && latestCandidate.releaseUrl) {
        await openExternal(latestCandidate.releaseUrl);
        return { ok: true, openedBrowser: true, status: { ...state } };
      }
      return { ok: false, error: "该版本未附带 Windows 安装程序，请前往 GitHub Release 下载。" };
    }

    if (!asarCheck.eligible && (!latestCandidate.asset?.sha256 || !SHA256_HEX_RE.test(latestCandidate.asset.sha256))) {
      const msg = "该更新包缺少有效的 SHA-256 完整性校验摘要，为保证安全已拒绝自动安装，请前往 GitHub 发行页手动下载。";
      const next = updateState({ phase: "error", percent: null, error: msg, message: "" });
      return { ok: false, error: msg, status: next };
    }

    const previousAvailableMessage = state.message;
    const previousMode = state.updateMode;
    const ctrl = new AbortController();
    activeDownloadCtrl = ctrl;

    try {
      let staged = null;

      if (asarCheck.eligible) {
        let asarFilePath = "";
        try {
          const downloaded = await downloadVerifiedAsset({
            asset: asarCheck.asarAsset,
            version: latestCandidate.version,
            maxBytes: MAX_ASAR_BYTES,
            updateMode: "asar",
            userCtrl: ctrl,
          });
          asarFilePath = downloaded.filePath;

          const headerCheck = await verifyAsarHeader(asarFilePath);
          if (!headerCheck.ok) {
            await rm(asarFilePath, { force: true }).catch(() => {});
            asarFilePath = "";
            throw new SecurityIntegrityError(headerCheck.error || "增量更新包格式无效。");
          }

          if (ctrl.signal.aborted) {
            await rm(asarFilePath, { force: true }).catch(() => {});
            throw new Error("已取消更新下载。");
          }

          staged = {
            version: latestCandidate.version,
            updateMode: "asar",
            installerKind: "asar",
            filePath: asarFilePath,
            downloadedBytes: downloaded.downloadedBytes,
            sha256: asarCheck.asarAsset.sha256.toLowerCase(),
            source: downloaded.source,
            targetAsarPath: asarCheck.targetAsarPath,
            assetName: asarCheck.asarAsset.name,
          };
        } catch (asarErr) {
          if (asarFilePath) {
            await rm(asarFilePath, { force: true }).catch(() => {});
          }
          if (ctrl.signal.aborted || asarErr instanceof SecurityIntegrityError || !hasExeAsset) {
            throw asarErr;
          }
          updateState({
            phase: "downloading",
            updateMode: latestCandidate.asset.installerKind,
            percent: 0,
            downloadedBytes: 0,
            speedMBps: 0,
            error: null,
            message: "增量更新暂不可用，正在自动切换完整安装包下载…",
          });
        }
      }

      if (!staged) {
        const asset = latestCandidate.asset;
        const downloaded = await downloadVerifiedAsset({
          asset,
          version: latestCandidate.version,
          maxBytes: MAX_UPDATE_BYTES,
          updateMode: asset.installerKind,
          userCtrl: ctrl,
        });
        staged = {
          version: latestCandidate.version,
          updateMode: asset.installerKind,
          installerKind: asset.installerKind,
          filePath: downloaded.filePath,
          downloadedBytes: downloaded.downloadedBytes,
          sha256: asset.sha256.toLowerCase(),
          source: downloaded.source,
          targetAsarPath: null,
          assetName: asset.name,
        };
      }

      const prevPath = stagedUpdate?.filePath;
      stagedUpdate = staged;
      if (prevPath && prevPath !== staged.filePath) {
        await rm(prevPath, { force: true }).catch(() => {});
      }

      const next = updateState({
        phase: "ready",
        source: staged.source,
        updateMode: staged.updateMode,
        latestVersion: staged.version,
        hasUpdate: true,
        assetName: staged.assetName,
        assetSizeBytes: staged.downloadedBytes,
        percent: 100,
        downloadedBytes: staged.downloadedBytes,
        speedMBps: 0,
        error: null,
        message: `v${staged.version} ${staged.updateMode === "asar" ? "增量更新" : "新版本"}已下载并校验完成，点击「立即重启更新」即可升级。`,
      });
      return { ok: true, ready: true, updateMode: staged.updateMode, status: next };
    } catch (err) {
      if (ctrl.signal.aborted) {
        const next = updateState({
          phase: latestCandidate ? "available" : "idle",
          percent: null,
          error: null,
          message: "已取消本次更新下载。",
        });
        return { ok: false, canceled: true, error: "已取消更新下载。", status: next };
      }
      if (background && !(err instanceof SecurityIntegrityError)) {
        const next = updateState({
          phase: latestCandidate ? "available" : "idle",
          updateMode: previousMode,
          percent: null,
          downloadedBytes: 0,
          speedMBps: 0,
          error: null,
          message: previousAvailableMessage || (latestCandidate ? `发现新版本 v${latestCandidate.version}，点击即可下载更新。` : ""),
        });
        const msg = err instanceof Error ? err.message : "后台下载更新失败。";
        return { ok: false, background: true, error: msg, status: next };
      }
      if (err && typeof err === "object" && "timedOut" in err && err.timedOut) {
        const msg = "更新包下载长时间无响应（已超时），请检查网络或代理后重试。";
        const next = updateState({ phase: "error", percent: null, error: msg, message: "" });
        return { ok: false, error: msg, status: next };
      }
      const msg = err instanceof Error ? err.message : "下载更新包失败。";
      const next = updateState({ phase: "error", percent: null, error: msg, message: "" });
      return { ok: false, error: msg, status: next };
    } finally {
      if (activeDownloadCtrl === ctrl) {
        activeDownloadCtrl = null;
      }
    }
  }

  async function applyStagedUpdate({ interactive = false } = {}) {
    if (activeDownloadCtrl || state.phase === "downloading" || state.phase === "installing") {
      return { ok: false, error: "更新正在下载或安装中，请稍候。" };
    }
    if (!stagedUpdate || (interactive && stagedUpdate.updateMode === "asar")) {
      return downloadAndInstall({ interactive });
    }

    const staged = stagedUpdate;
    const ctrl = new AbortController();
    activeDownloadCtrl = ctrl;

    try {
      try {
        await recheckInstaller(staged.filePath, staged.downloadedBytes, staged.sha256);
        if (staged.updateMode === "asar") {
          const headerCheck = await verifyAsarHeader(staged.filePath);
          if (!headerCheck.ok) {
            throw new SecurityIntegrityError(headerCheck.error || "增量更新包格式校验未通过，已中止安装。");
          }
        }
      } catch (verifyErr) {
        if (verifyErr?.code === "ENOENT") {
          stagedUpdate = null;
          activeDownloadCtrl = null;
          return downloadAndInstall({ interactive });
        }
        await clearStagedUpdate({ removeFile: true });
        throw verifyErr;
      }

      if (staged.updateMode === "asar") {
        try {
          const applied = await applyVerifiedPayload(staged, { interactive: false, signal: ctrl.signal });
          stagedUpdate = null;
          return applied;
        } catch (applyErr) {
          await clearStagedUpdate({ removeFile: true });
          const hasExeAsset = Boolean(latestCandidate?.asset?.downloadUrl);
          if (ctrl.signal.aborted || applyErr instanceof SecurityIntegrityError || !hasExeAsset) {
            throw applyErr;
          }
          activeDownloadCtrl = null;
          return downloadAndInstall({ interactive });
        }
      }

      const applied = await applyVerifiedPayload(staged, { interactive, signal: ctrl.signal });
      stagedUpdate = null;
      return applied;
    } catch (err) {
      if (ctrl.signal.aborted) {
        const next = updateState({
          phase: stagedUpdate ? "ready" : latestCandidate ? "available" : "idle",
          percent: stagedUpdate ? 100 : null,
          error: null,
          message: "已取消本次更新。",
        });
        return { ok: false, canceled: true, error: "已取消本次更新。", status: next };
      }
      const msg = err instanceof Error ? err.message : "启动更新程序失败。";
      const next = updateState({
        phase: "error",
        percent: null,
        error: msg,
        message: "",
      });
      return { ok: false, error: msg, status: next };
    } finally {
      if (activeDownloadCtrl === ctrl) {
        activeDownloadCtrl = null;
      }
    }
  }

  async function downloadAndInstall({ interactive = false } = {}) {
    if (activeDownloadCtrl || state.phase === "downloading" || state.phase === "installing") {
      return { ok: false, error: "更新正在下载或安装中，请稍候。" };
    }

    if (!latestCandidate) {
      const checked = await checkForUpdates();
      if (!checked.ok) return checked;
    }

    if (activeDownloadCtrl || state.phase === "downloading" || state.phase === "installing") {
      return { ok: false, error: "更新正在下载或安装中，请稍候。" };
    }

    if (!latestCandidate || compareSemver(latestCandidate.version, state.currentVersion) <= 0) {
      return { ok: true, upToDate: true, status: { ...state } };
    }

    if (!interactive && stagedUpdate && compareSemver(stagedUpdate.version, latestCandidate.version) >= 0) {
      return applyStagedUpdate({ interactive: false });
    }

    const asarCheck = await checkAsarEligibility(latestCandidate, { interactive });
    if (activeDownloadCtrl || state.phase === "installing") {
      return { ok: false, error: "更新正在下载或安装中，请稍候。" };
    }
    const hasExeAsset = Boolean(latestCandidate.asset?.downloadUrl);

    if ((!asarCheck.eligible && !hasExeAsset) || process.platform !== "win32") {
      if (openExternal && latestCandidate.releaseUrl) {
        await openExternal(latestCandidate.releaseUrl);
        return { ok: true, openedBrowser: true, status: { ...state } };
      }
      return { ok: false, error: "该版本未附带 Windows 安装程序，请前往 GitHub Release 下载。" };
    }

    if (!asarCheck.eligible && (!latestCandidate.asset?.sha256 || !SHA256_HEX_RE.test(latestCandidate.asset.sha256))) {
      const msg = "该更新包缺少有效的 SHA-256 完整性校验摘要，为保证安全已拒绝自动安装，请前往 GitHub 发行页手动下载。";
      const next = updateState({ phase: "error", percent: null, error: msg, message: "" });
      return { ok: false, error: msg, status: next };
    }

    // Reserve the download before starting any network or disk writes.
    const ctrl = new AbortController();
    activeDownloadCtrl = ctrl;

    try {
      // 1. Prefer lightweight app.asar hot-update when eligible, falling back to full NSIS on transport/apply failure.
      if (asarCheck.eligible) {
        let asarFilePath = "";
        try {
          const downloaded = await downloadVerifiedAsset({
            asset: asarCheck.asarAsset,
            version: latestCandidate.version,
            maxBytes: MAX_ASAR_BYTES,
            updateMode: "asar",
            userCtrl: ctrl,
          });
          asarFilePath = downloaded.filePath;

          const headerCheck = await verifyAsarHeader(asarFilePath);
          if (!headerCheck.ok) {
            await rm(asarFilePath, { force: true }).catch(() => {});
            asarFilePath = "";
            throw new Error(headerCheck.error || "增量更新包格式无效。");
          }

          if (ctrl.signal.aborted) {
            await rm(asarFilePath, { force: true }).catch(() => {});
            throw new Error("已取消更新下载。");
          }

          await clearStagedUpdate({ removeFile: true });
          return await applyVerifiedPayload(
            {
              version: latestCandidate.version,
              updateMode: "asar",
              installerKind: "asar",
              filePath: asarFilePath,
              downloadedBytes: downloaded.downloadedBytes,
              sha256: asarCheck.asarAsset.sha256.toLowerCase(),
              source: downloaded.source,
              targetAsarPath: asarCheck.targetAsarPath,
              assetName: asarCheck.asarAsset.name,
            },
            { interactive: false, signal: ctrl.signal },
          );
        } catch (asarErr) {
          if (asarFilePath) {
            await rm(asarFilePath, { force: true }).catch(() => {});
          }
          if (ctrl.signal.aborted || asarErr instanceof SecurityIntegrityError || !hasExeAsset) {
            throw asarErr;
          }
          // Seamlessly fall back to full NSIS installer when incremental package is unavailable or cannot be applied.
          updateState({
            phase: "downloading",
            updateMode: latestCandidate.asset.installerKind,
            percent: 0,
            downloadedBytes: 0,
            speedMBps: 0,
            error: null,
            message: "增量更新暂不可用，正在自动切换完整安装包升级…",
          });
        }
      }

      // 2. Full Windows installer (NSIS / Portable)
      const asset = latestCandidate.asset;
      const downloaded = await downloadVerifiedAsset({
        asset,
        version: latestCandidate.version,
        maxBytes: MAX_UPDATE_BYTES,
        updateMode: asset.installerKind,
        userCtrl: ctrl,
      });

      await clearStagedUpdate({ removeFile: true });
      return await applyVerifiedPayload(
        {
          version: latestCandidate.version,
          updateMode: asset.installerKind,
          installerKind: asset.installerKind,
          filePath: downloaded.filePath,
          downloadedBytes: downloaded.downloadedBytes,
          sha256: asset.sha256.toLowerCase(),
          source: downloaded.source,
          targetAsarPath: null,
          assetName: asset.name,
        },
        { interactive, signal: ctrl.signal },
      );
    } catch (err) {
      if (err && typeof err === "object" && "timedOut" in err && err.timedOut) {
        const msg = "更新包下载长时间无响应（已超时），请检查网络或代理后重试。";
        const next = updateState({ phase: "error", percent: null, error: msg, message: "" });
        return { ok: false, error: msg, status: next };
      }
      if (ctrl.signal.aborted) {
        const next = updateState({
          phase: latestCandidate ? "available" : "idle",
          percent: null,
          error: null,
          message: "已取消本次更新下载。",
        });
        return { ok: false, canceled: true, error: "已取消更新下载。", status: next };
      }
      const msg = err instanceof Error ? err.message : "下载或启动更新程序失败。";
      const next = updateState({
        phase: "error",
        percent: null,
        error: msg,
        message: "",
      });
      return { ok: false, error: msg, status: next };
    } finally {
      if (activeDownloadCtrl === ctrl) {
        activeDownloadCtrl = null;
      }
    }
  }

  function cancelDownload() {
    if (!activeDownloadCtrl) return { ok: false };
    activeDownloadCtrl.abort();
    return { ok: true };
  }

  async function openReleasePage() {
    const url = state.releaseUrl || `https://github.com/${githubRepo}/releases`;
    if (openExternal && validateMirrorDownloadUrl(url)) {
      await openExternal(url);
      return { ok: true };
    }
    return { ok: false, error: "无法打开 GitHub Release 页面。" };
  }

  return {
    getStatus: () => ({ ...state }),
    checkForUpdates,
    downloadUpdate,
    applyStagedUpdate,
    restartToApplyUpdate: applyStagedUpdate,
    downloadAndInstall,
    cancelDownload,
    openReleasePage,
  };
}
