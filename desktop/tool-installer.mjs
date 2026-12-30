/**
 * tool-installer.mjs detects local installations of the three official GUI
 * desktop clients:
 *   1. OpenAI Codex Desktop App (`OpenAI.Codex` MSIX Store app / Win32 `.exe`)
 *   2. Anthropic Claude Desktop App (`Claude` MSIX / Win32 `.exe`, with built-in Claude Code GUI)
 *   3. Google Antigravity Desktop App (`Antigravity.exe`)
 *
 * It implements a 3-tier domestic-friendly installation pipeline:
 *   Tier 1 (Zero-Network Offline Bundle): Local `installers/` directory beside
 *     `BlushHub.exe` or inside `resources/installers/` (`.exe` / `.msix`).
 *   Tier 2 (Domestic High-Speed Mirror): Remote `installers.json` manifest from
 *     domestic OSS / COS / BlushAPI static mirror with mandatory official
 *     SHA-256 verification before execution.
 *   Tier 3 (Official Upstream Fallback): Official HTTPS direct download via
 *     Electron `net.fetch` (inheriting Windows System Proxy / PAC) or Microsoft
 *     Store channel for `OpenAI.Codex`.
 */
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, readdir, readFile, rm, stat } from "node:fs/promises";
import { isIP } from "node:net";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, extname, join, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { fileExists } from "./app-file.mjs";

const PROBE_TIMEOUT_MS = 10_000;
const MANIFEST_TIMEOUT_MS = 6_500;
const HEAD_PROBE_TIMEOUT_MS = 5_000;
const DOWNLOAD_IDLE_TIMEOUT_MS = 30_000;
const PARALLEL_MIN_BYTES = 8 * 1024 * 1024;
const DEFAULT_PARALLEL_CHUNKS = 6;
const INSTALL_TIMEOUT_MS = 15 * 60_000;
const SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/;

export const PUBLIC_CDN_MANIFEST_URLS = Object.freeze([
  "https://fastly.jsdelivr.net/gh/1z1z0/BlushHub@main/installers/installers.json",
  "https://testingcf.jsdelivr.net/gh/1z1z0/BlushHub@main/installers/installers.json",
  "https://quantil.jsdelivr.net/gh/1z1z0/BlushHub@main/installers/installers.json",
]);

export const OFFICIAL_DOWNLOAD_URLS = Object.freeze({
  codex: "https://openai.com/codex/",
  claude: "https://claude.ai/download",
  antigravity: "https://antigravity.google/download",
});

const FALLBACK_DIRECT_INSTALLER_URLS = Object.freeze({
  codex: "https://persistent.oaistatic.com/codex-app-prod/ChatGPT-x64.msix",
  codexArm64: "https://persistent.oaistatic.com/codex-app-prod/ChatGPT-arm64.msix",
  claude: "https://claude.ai/api/desktop/win32/x64/exe/latest/redirect",
});

const ALLOWED_INSTALLER_HOSTS = [
  "storage.googleapis.com",
  "dl.google.com",
  "antigravity.google",
  "downloads.claude.ai",
  "claude.ai",
  "storage.anthropic.com",
  "persistent.oaistatic.com",
  "cdn.oaistatic.com",
];

const CLIENT_LABELS = Object.freeze({
  codex: "OpenAI Codex 桌面客户端",
  claude: "Claude 桌面客户端",
  antigravity: "Google Antigravity 桌面客户端",
});

export const DESKTOP_SHORTCUT_NAMES = Object.freeze({
  codex: "Codex.lnk",
  claude: "Claude.lnk",
  antigravity: "Antigravity.lnk",
});

export function normalizeInstallerTarget(target) {
  if (target === "claude-code" || target === "claude-desktop") return "claude";
  return target;
}

const SHORTCUT_NAME_RE = /^[A-Za-z0-9 _.-]{1,64}\.lnk$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const APPS_FOLDER_ARG_RE = /^shell:AppsFolder\\[A-Za-z0-9._!-]+$/;

const CREATE_SHORTCUT_PS_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$desktopDir = $env:__BLUSHHUB_LNK_DIR
if (-not $desktopDir) { $desktopDir = [Environment]::GetFolderPath('Desktop') }
if (-not $desktopDir) { throw 'Desktop directory could not be resolved' }
if (-not (Test-Path -LiteralPath $desktopDir)) { New-Item -ItemType Directory -Path $desktopDir -Force | Out-Null }
$lnkPath = Join-Path $desktopDir $env:__BLUSHHUB_LNK_NAME
$wsh = New-Object -ComObject WScript.Shell
$sc = $wsh.CreateShortcut($lnkPath)
$sc.TargetPath = $env:__BLUSHHUB_LNK_TARGET
if ($env:__BLUSHHUB_LNK_ARGS) { $sc.Arguments = $env:__BLUSHHUB_LNK_ARGS }
if ($env:__BLUSHHUB_LNK_WORKDIR) { $sc.WorkingDirectory = $env:__BLUSHHUB_LNK_WORKDIR }
if ($env:__BLUSHHUB_LNK_DESC) { $sc.Description = $env:__BLUSHHUB_LNK_DESC }
if ($env:__BLUSHHUB_LNK_ICON) { $sc.IconLocation = $env:__BLUSHHUB_LNK_ICON }
$sc.Save()
Write-Output $lnkPath
`;

const BUNDLED_FILE_PATTERNS = Object.freeze({
  codex: /^(?:openai\.codex|codex|chatgpt).*\.(?:msixbundle|msix|appxbundle|appx|exe)$/i,
  claude: /^claude.*\.(?:exe|msixbundle|msix)$/i,
  antigravity: /^antigravity.*\.exe$/i,
});

export function isTrustedInstallerUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname || "/";
    if (host === "storage.googleapis.com") {
      return pathname.startsWith("/antigravity-public/");
    }
    if (host === "persistent.oaistatic.com" || host === "cdn.oaistatic.com") {
      return pathname.startsWith("/codex-app-prod/");
    }
    if (host === "downloads.claude.ai") {
      return pathname.startsWith("/releases/win32/");
    }
    if (host === "claude.ai") {
      return pathname.startsWith("/api/desktop/win32/");
    }
    return ALLOWED_INSTALLER_HOSTS.some(
      (suffix) =>
        suffix !== "storage.googleapis.com" &&
        suffix !== "persistent.oaistatic.com" &&
        suffix !== "cdn.oaistatic.com" &&
        suffix !== "downloads.claude.ai" &&
        suffix !== "claude.ai" &&
        (host === suffix || host.endsWith(`.${suffix}`)),
    );
  } catch {
    return false;
  }
}

function isPrivateOrLoopbackHost(hostname) {
  const clean = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    !clean ||
    clean === "localhost" ||
    clean.endsWith(".localhost") ||
    clean.endsWith(".local") ||
    clean.endsWith(".internal")
  ) {
    return true;
  }
  const ipKind = isIP(clean);
  if (ipKind === 4) {
    const parts = clean.split(".").map(Number);
    const [a, b] = parts;
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    ) {
      return true;
    }
    return false;
  }
  if (ipKind === 6) {
    if (
      clean === "::" ||
      clean === "::1" ||
      clean.startsWith("fc") ||
      clean.startsWith("fd") ||
      clean.startsWith("fe8") ||
      clean.startsWith("fe9") ||
      clean.startsWith("fea") ||
      clean.startsWith("feb")
    ) {
      return true;
    }
    if (clean.startsWith("::ffff:")) {
      return isPrivateOrLoopbackHost(clean.slice(7));
    }
  }
  return false;
}

/**
 * validateMirrorDownloadUrl ensures a mirror or manifest URL uses HTTPS without
 * embedded credentials and never targets loopback, link-local, or RFC1918 LAN
 * addresses (SSRF protection).
 */
export function validateMirrorDownloadUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    if (isPrivateOrLoopbackHost(parsed.hostname)) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

export function inferInstallerType(filePathOrUrl, explicitType = "") {
  const normalizedExplicit = typeof explicitType === "string" ? explicitType.trim().toLowerCase() : "";
  if (["msix", "msixbundle", "appx", "appxbundle"].includes(normalizedExplicit)) return "msix";
  if (normalizedExplicit === "nsis") return "nsis";
  if (normalizedExplicit === "exe") return "exe";

  let pathname = String(filePathOrUrl || "");
  try {
    if (/^https?:\/\//i.test(pathname)) pathname = new URL(pathname).pathname;
  } catch {}
  const ext = extname(pathname).toLowerCase();
  if ([".msix", ".msixbundle", ".appx", ".appxbundle"].includes(ext)) return "msix";
  return "exe";
}

export function getDefaultBundledInstallerDirs(env = process.env) {
  const candidates = [
    env.BLUSHHUB_INSTALLERS_DIR ? resolve(env.BLUSHHUB_INSTALLERS_DIR) : null,
    env.PORTABLE_EXECUTABLE_DIR ? join(env.PORTABLE_EXECUTABLE_DIR, "installers") : null,
    process.execPath ? join(dirname(process.execPath), "installers") : null,
    process.resourcesPath ? join(process.resourcesPath, "installers") : null,
    fileURLToPath(new URL("../installers", import.meta.url)),
  ].filter(Boolean);

  const unique = [];
  const seen = new Set();
  for (const dir of candidates) {
    const key = process.platform === "win32" ? dir.toLowerCase() : dir;
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(dir);
    }
  }
  return unique;
}

async function readLocalManifestFile(dir) {
  for (const name of ["installers.json", "manifest.json"]) {
    const full = join(dir, name);
    if (await fileExists(full)) {
      try {
        const raw = await readFile(full, "utf8");
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") return parsed;
      } catch {
        // Ignore malformed optional local manifest and fall back to filename scan.
      }
    }
  }
  return null;
}

/**
 * findBundledInstaller inspects candidate local `installers/` folders for an
 * offline installer matching `target` (`codex` | `claude` | `antigravity`).
 */
export async function findBundledInstaller(target, searchDirs = getDefaultBundledInstallerDirs()) {
  const pattern = BUNDLED_FILE_PATTERNS[target];
  if (!pattern) return null;

  for (const baseDir of searchDirs) {
    if (!baseDir || !(await fileExists(baseDir))) continue;

    // 1. Check local installers.json / manifest.json inside baseDir
    const manifest = await readLocalManifestFile(baseDir);
    const pkgContainer = manifest?.packages && typeof manifest.packages === "object" ? manifest.packages : manifest;
    const entry = pkgContainer?.[target];
    if (entry && typeof entry === "object") {
      const relFile = typeof entry.file === "string" ? entry.file.trim() : typeof entry.fileName === "string" ? entry.fileName.trim() : "";
      if (relFile && !relFile.includes("..")) {
        const candidatePath = resolve(baseDir, relFile);
        if (candidatePath.startsWith(resolve(baseDir)) && (await fileExists(candidatePath))) {
          const depPaths = [];
          if (Array.isArray(entry.dependencies)) {
            for (const dep of entry.dependencies) {
              if (typeof dep === "string" && !dep.includes("..")) {
                const depFull = resolve(baseDir, dep);
                if (depFull.startsWith(resolve(baseDir)) && (await fileExists(depFull))) {
                  depPaths.push(depFull);
                }
              }
            }
          }
          return {
            filePath: candidatePath,
            fileName: basename(candidatePath),
            version: typeof entry.version === "string" && entry.version.trim() ? entry.version.trim() : null,
            sha256: typeof entry.sha256 === "string" && SHA256_HEX_RE.test(entry.sha256.trim())
              ? entry.sha256.trim().toLowerCase()
              : null,
            installerType: inferInstallerType(candidatePath, entry.installerType),
            dependencies: depPaths,
          };
        }
      }
    }

    // 2. Scan `<baseDir>/<target>/` and `<baseDir>/` for drop-in installer packages
    for (const scanDir of [join(baseDir, target), baseDir]) {
      try {
        const items = await readdir(scanDir, { withFileTypes: true });
        const matches = [];
        for (const item of items) {
          if (!item.isFile() || !pattern.test(item.name)) continue;
          const full = join(scanDir, item.name);
          const info = await stat(full);
          if (info.size > 0) {
            matches.push({ full, name: item.name, mtimeMs: info.mtimeMs });
          }
        }
        if (matches.length > 0) {
          matches.sort((a, b) => b.mtimeMs - a.mtimeMs);
          const chosen = matches[0];
          const depDir = join(scanDir, "dependencies");
          const depPaths = [];
          if (await fileExists(depDir)) {
            try {
              const depItems = await readdir(depDir, { withFileTypes: true });
              for (const d of depItems) {
                if (d.isFile() && /\.(?:msix|msixbundle|appx|appxbundle)$/i.test(d.name)) {
                  depPaths.push(join(depDir, d.name));
                }
              }
            } catch {}
          }
          return {
            filePath: chosen.full,
            fileName: chosen.name,
            version: null,
            sha256: null,
            installerType: inferInstallerType(chosen.full),
            dependencies: depPaths,
          };
        }
      } catch {
        // Directory does not exist or unreadable; continue scanning.
      }
    }
  }
  return null;
}

function parseManifestTargetEntry(data, target, manifestSourceLabel) {
  const container =
    data?.data?.packages && typeof data.data.packages === "object"
      ? data.data.packages
      : data?.packages && typeof data.packages === "object"
        ? data.packages
        : data;
  const entry = container?.[target];
  if (!entry || typeof entry !== "object") return null;

  const safeUrl = validateMirrorDownloadUrl(entry.url);
  if (!safeUrl) return null;

  const rawSha = typeof entry.sha256 === "string" ? entry.sha256.trim() : "";
  const hasValidSha = SHA256_HEX_RE.test(rawSha);

  // Security invariant: any non-official mirror host MUST carry a 64-hex SHA-256 digest.
  if (!hasValidSha && !isTrustedInstallerUrl(safeUrl)) {
    return null;
  }

  return {
    url: safeUrl,
    sha256: hasValidSha ? rawSha.toLowerCase() : null,
    version: typeof entry.version === "string" && entry.version.trim() ? entry.version.trim() : null,
    installerType: inferInstallerType(safeUrl, entry.installerType),
    manifestUrl: manifestSourceLabel,
  };
}

export async function readBuiltinManifestEntry(target) {
  try {
    const builtinPath = fileURLToPath(new URL("./default-installers.json", import.meta.url));
    const raw = await readFile(builtinPath, "utf8");
    const parsed = JSON.parse(raw);
    return parseManifestTargetEntry(parsed, target, "builtin://default-installers.json");
  } catch {
    return null;
  }
}

/**
 * resolveRemoteManifestEntry queries configured domestic mirror `installers.json`
 * URLs and returns a validated package descriptor with mandatory official SHA-256.
 */
export async function resolveRemoteManifestEntry(
  target,
  { manifestUrls = [], fetcher = globalThis.fetch, signal } = {},
) {
  for (const rawManifestUrl of manifestUrls) {
    const safeManifestUrl = validateMirrorDownloadUrl(rawManifestUrl);
    if (!safeManifestUrl) continue;

    const timeoutCtrl = new AbortController();
    const timer = setTimeout(() => timeoutCtrl.abort(), MANIFEST_TIMEOUT_MS);
    timer.unref?.();
    const onParentAbort = () => timeoutCtrl.abort();
    signal?.addEventListener("abort", onParentAbort, { once: true });

    try {
      const res = await fetcher(safeManifestUrl, {
        method: "GET",
        headers: { Accept: "application/json", "Cache-Control": "no-cache" },
        signal: timeoutCtrl.signal,
      });
      if (!res.ok) continue;
      const contentType = (res.headers?.get?.("content-type") || "").toLowerCase();
      if (contentType.includes("text/html")) continue;
      const data = await res.json();
      const parsedEntry = parseManifestTargetEntry(data, target, safeManifestUrl);
      if (parsedEntry) return parsedEntry;
    } catch {
      if (signal?.aborted) throw new Error("已取消下载。");
      // Otherwise proceed to next candidate manifest URL or Tier-3 fallback.
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onParentAbort);
    }
  }
  return null;
}

export async function verifyFileSha256(filePath, expectedSha256) {
  if (!expectedSha256) return { ok: true, actualSha256: null };
  if (!SHA256_HEX_RE.test(expectedSha256)) {
    return { ok: false, actualSha256: null, error: "期望的 SHA-256 摘要格式无效。" };
  }
  const hash = createHash("sha256");
  await new Promise((resolveStream, rejectStream) => {
    const rs = createReadStream(filePath);
    rs.on("data", (chunk) => hash.update(chunk));
    rs.on("error", rejectStream);
    rs.on("end", resolveStream);
  });
  const actualSha256 = hash.digest("hex").toLowerCase();
  if (actualSha256 !== expectedSha256.toLowerCase()) {
    return {
      ok: false,
      actualSha256,
      error: "安装包 SHA-256 完整性校验未通过，已拦截执行。",
    };
  }
  return { ok: true, actualSha256 };
}

function buildAugmentedPath(env = process.env, home = homedir()) {
  const extras = process.platform === "win32"
    ? [
        join(env.LOCALAPPDATA || join(home, "AppData", "Local"), "Microsoft", "WindowsApps"),
        join(env.ProgramFiles || "C:\\Program Files", "nodejs"),
        "D:\\Program Files\\nodejs",
        join(env.LOCALAPPDATA || join(home, "AppData", "Local"), "Programs", "Antigravity"),
      ]
    : ["/usr/local/bin", "/opt/homebrew/bin"];
  const existing = (env.PATH || env.Path || "").split(delimiter).filter(Boolean);
  const seen = new Set(existing.map((p) => (process.platform === "win32" ? p.toLowerCase() : p)));
  for (const candidate of extras) {
    const key = process.platform === "win32" ? candidate.toLowerCase() : candidate;
    if (!seen.has(key)) {
      existing.push(candidate);
      seen.add(key);
    }
  }
  return existing.join(delimiter);
}

function runCommandCapture(command, args, { timeoutMs = PROBE_TIMEOUT_MS, env = process.env, signal = null } = {}) {
  return new Promise((resolveCmd) => {
    if (signal?.aborted) {
      resolveCmd({ ok: false, code: -1, stdout: "", stderr: "aborted", aborted: true });
      return;
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timer = null;
    let child = null;
    const onAbort = () => {
      try { child?.kill(); } catch {}
      finish({ ok: false, code: -1, stdout, stderr: "aborted", aborted: true });
    };
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolveCmd(result);
    };

    try {
      child = spawn(command, args, {
        env: { ...env, PATH: buildAugmentedPath(env) },
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      finish({ ok: false, code: -1, stdout: "", stderr: error instanceof Error ? error.message : "" });
      return;
    }

    signal?.addEventListener("abort", onAbort, { once: true });

    timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish({ ok: false, code: -1, stdout, stderr: "probe_timeout" });
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (chunk) => {
      if (stdout.length < 32_768) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk) => {
      if (stderr.length < 32_768) stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => finish({ ok: false, code: -1, stdout, stderr: err.message }));
    child.on("close", (code) => finish({ ok: code === 0, code: code ?? -1, stdout: stdout.trim(), stderr: stderr.trim() }));
  });
}

function spawnDetachedVerified(command, args = [], options = {}) {
  return new Promise((resolveSpawn, rejectSpawn) => {
    let settled = false;
    let child;
    try {
      child = spawn(command, args, {
        detached: true,
        stdio: "ignore",
        ...options,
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
      } catch {}
      resolveSpawn(child);
    });
  });
}

async function resolveFirstExistingPath(candidates) {
  for (const candidate of candidates) {
    if (candidate && (await fileExists(candidate))) return candidate;
  }
  return null;
}

async function locateOnPath(binaryName) {
  const cmd = process.platform === "win32" ? "where.exe" : "which";
  const res = await runCommandCapture(cmd, [binaryName]);
  if (!res.ok || !res.stdout) return null;
  return res.stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean) ?? null;
}

/**
 * probeWindowsDesktopApps inspects Appx/MSIX desktop packages (`OpenAI.Codex`,
 * `Claude`), PE file version info for Win32 desktop executables, and current
 * Windows Home GeoId in one fast PowerShell invocation.
 */
async function probeWindowsDesktopApps(exePathsToVersionCheck = []) {
  const script = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$result = @{ appx = @{}; exeVersions = @{}; geoId = 0 }
try { $result.geoId = [int](Get-WinHomeLocation).GeoId } catch {}
foreach ($pkg in (Get-AppxPackage | Where-Object { $_.Name -in @('OpenAI.Codex', 'Claude') })) {
  $appId = $null
  try {
    $mf = Get-AppxPackageManifest -Package $pkg.PackageFullName
    $apps = @($mf.Package.Applications.Application)
    if ($apps.Count -gt 0) { $appId = $apps[0].Id }
  } catch {}
  $result.appx[$pkg.Name] = @{
    version = [string]$pkg.Version
    family  = [string]$pkg.PackageFamilyName
    appId   = [string]$appId
    aumid   = if ($appId) { "$($pkg.PackageFamilyName)!$appId" } else { "" }
  }
}
$pathsJson = $env:__BLUSHHUB_EXE_PATHS
if ($pathsJson) {
  foreach ($p in ($pathsJson | ConvertFrom-Json)) {
    if ($p -and (Test-Path -LiteralPath $p)) {
      $vi = (Get-Item -LiteralPath $p).VersionInfo
      $ver = if ($vi.ProductVersion) { $vi.ProductVersion.Trim() } elseif ($vi.FileVersion) { $vi.FileVersion.Trim() } else { "" }
      $result.exeVersions[$p] = $ver
    }
  }
}
$result | ConvertTo-Json -Compress -Depth 4
`;
  const res = await runCommandCapture(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    {
      env: { ...process.env, __BLUSHHUB_EXE_PATHS: JSON.stringify(exePathsToVersionCheck.filter(Boolean)) },
      timeoutMs: 10_000,
    },
  );
  if (!res.ok || !res.stdout) return { appx: {}, exeVersions: {}, geoId: 0 };
  try {
    return JSON.parse(res.stdout);
  } catch {
    return { appx: {}, exeVersions: {}, geoId: 0 };
  }
}

export async function detectRuntimeAndTools({
  homeDir = homedir(),
  env = process.env,
  installerDirs = getDefaultBundledInstallerDirs(env),
} = {}) {
  const isWin = process.platform === "win32";
  const localAppData = env.LOCALAPPDATA || join(homeDir, "AppData", "Local");
  const programFiles = env.ProgramFiles || "C:\\Program Files";

  const [nodePath, bundledCodex, bundledClaude, bundledAgy] = await Promise.all([
    locateOnPath(isWin ? "node.exe" : "node"),
    findBundledInstaller("codex", installerDirs),
    findBundledInstaller("claude", installerDirs),
    findBundledInstaller("antigravity", installerDirs),
  ]);

  const toBundledSummary = (b) =>
    b
      ? {
          available: true,
          fileName: b.fileName,
          version: b.version,
          installerType: b.installerType,
        }
      : { available: false, fileName: null, version: null, installerType: null };

  if (!isWin) {
    const codexMac = await resolveFirstExistingPath(["/Applications/Codex.app"]);
    const claudeMac = await resolveFirstExistingPath(["/Applications/Claude.app"]);
    const agyMac = await resolveFirstExistingPath(["/Applications/Antigravity.app", "/usr/bin/antigravity"]);
    return {
      runtime: { platform: process.platform, nodeInstalled: Boolean(nodePath), nodePath: nodePath ?? null },
      tools: {
        codex: { installed: Boolean(codexMac), version: null, executablePath: codexMac, aumid: null, bundled: toBundledSummary(bundledCodex) },
        claude: { installed: Boolean(claudeMac), version: null, executablePath: claudeMac, aumid: null, bundled: toBundledSummary(bundledClaude) },
        antigravity: { installed: Boolean(agyMac), ideInstalled: Boolean(agyMac), version: null, executablePath: agyMac, bundled: toBundledSummary(bundledAgy) },
      },
    };
  }

  const [codexWin32Exe, claudeWin32Exe, antigravityExe] = await Promise.all([
    resolveFirstExistingPath([
      join(localAppData, "Programs", "OpenAI", "Codex", "Codex.exe"),
      join(localAppData, "Programs", "Codex", "Codex.exe"),
    ]),
    resolveFirstExistingPath([
      join(localAppData, "AnthropicClaude", "claude.exe"),
      join(localAppData, "Programs", "Claude", "Claude.exe"),
      join(localAppData, "Programs", "AnthropicClaude", "claude.exe"),
    ]),
    resolveFirstExistingPath([
      join(localAppData, "Programs", "Antigravity", "Antigravity.exe"),
      join(localAppData, "Programs", "antigravity", "Antigravity.exe"),
      join(programFiles, "Antigravity", "Antigravity.exe"),
    ]),
  ]);

  const winMeta = await probeWindowsDesktopApps([codexWin32Exe, claudeWin32Exe, antigravityExe]);
  const codexAppx = winMeta.appx?.["OpenAI.Codex"] ?? null;
  const claudeAppx = winMeta.appx?.["Claude"] ?? null;

  return {
    runtime: {
      platform: process.platform,
      nodeInstalled: Boolean(nodePath),
      nodePath: nodePath ?? null,
      geoId: Number(winMeta.geoId) || 0,
    },
    tools: {
      codex: {
        installed: Boolean(codexAppx?.aumid || codexWin32Exe),
        installKind: codexAppx?.aumid ? "msix" : codexWin32Exe ? "win32" : null,
        version: codexAppx?.version || (codexWin32Exe && winMeta.exeVersions?.[codexWin32Exe]) || null,
        executablePath: codexWin32Exe ?? null,
        aumid: codexAppx?.aumid || null,
        bundled: toBundledSummary(bundledCodex),
      },
      claude: {
        installed: Boolean(claudeAppx?.aumid || claudeWin32Exe),
        installKind: claudeAppx?.aumid ? "msix" : claudeWin32Exe ? "win32" : null,
        version: claudeAppx?.version || (claudeWin32Exe && winMeta.exeVersions?.[claudeWin32Exe]) || null,
        executablePath: claudeWin32Exe ?? null,
        aumid: claudeAppx?.aumid || null,
        bundled: toBundledSummary(bundledClaude),
      },
      antigravity: {
        installed: Boolean(antigravityExe),
        ideInstalled: Boolean(antigravityExe),
        version: (antigravityExe && winMeta.exeVersions?.[antigravityExe]) || null,
        executablePath: antigravityExe ?? null,
        bundled: toBundledSummary(bundledAgy),
      },
    },
  };
}

export async function getUserEnvVar(name) {
  if (!/^[A-Z0-9_]{1,64}$/.test(name)) return null;
  if (process.platform !== "win32") return process.env[name] ?? null;
  const res = await runCommandCapture("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    `[Environment]::GetEnvironmentVariable('${name}', 'User')`,
  ]);
  return res.ok && res.stdout ? res.stdout : null;
}

export async function setUserEnvVar(name, value) {
  if (!/^[A-Z0-9_]{1,64}$/.test(name)) throw new Error("Invalid environment variable name");
  const normalized = typeof value === "string" ? value : "";
  process.env[name] = normalized;
  if (process.platform !== "win32") return;
  await runCommandCapture(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `[Environment]::SetEnvironmentVariable('${name}', $env:__BLUSHHUB_ENV_VAL, 'User')`,
    ],
    {
      env: { ...process.env, __BLUSHHUB_ENV_VAL: normalized },
      timeoutMs: 10_000,
    },
  );
}

/**
 * resolveWingetInstallerMetadata queries `winget show --id <packageId> -e` to
 * extract the official HTTPS `.exe` installer URL and SHA-256 hash.
 */
export async function resolveWingetInstallerMetadata(wingetPath, packageId, { signal = null } = {}) {
  if (!wingetPath || signal?.aborted) return null;
  const res = await runCommandCapture(
    wingetPath,
    ["show", "--id", packageId, "-e", "--accept-source-agreements"],
    { timeoutMs: 20_000, signal },
  );
  if (signal?.aborted || !res.ok || !res.stdout) return null;
  const urlMatch = /(?:Installer Url|安装程序 URL)\s*[:：]\s*(https:\/\/\S+)/i.exec(res.stdout);
  const shaMatch = /(?:Installer SHA256|安装程序 SHA256)\s*[:：]\s*([0-9a-fA-F]{64})/i.exec(res.stdout);
  const verMatch = /(?:Version|版本)\s*[:：]\s*([^\r\n]+)/i.exec(res.stdout);
  const url = urlMatch?.[1]?.trim() || "";
  if (!url || !isTrustedInstallerUrl(url)) return null;
  return {
    url,
    sha256: shaMatch?.[1]?.toLowerCase() ?? null,
    version: verMatch?.[1]?.trim() ?? null,
  };
}

/**
 * buildDesktopShortcutSpec derives the Windows `.lnk` target, arguments, and
 * metadata for a given installed desktop client without interpolating strings
 * into any shell command.
 */
export function buildDesktopShortcutSpec(
  rawTarget,
  detectedTool = null,
  { homeDir = homedir(), env = process.env } = {},
) {
  const target = normalizeInstallerTarget(rawTarget);
  const fileName = DESKTOP_SHORTCUT_NAMES[target];
  if (!fileName) return null;

  const localAppData = env.LOCALAPPDATA || join(homeDir, "AppData", "Local");
  const description = CLIENT_LABELS[target] || target;
  const detectedExe = typeof detectedTool?.executablePath === "string" ? detectedTool.executablePath.trim() : "";
  const detectedAumid = typeof detectedTool?.aumid === "string" ? detectedTool.aumid.trim() : "";

  if (target === "codex") {
    if (detectedAumid) {
      return {
        target,
        fileName,
        targetPath: "explorer.exe",
        arguments: `shell:AppsFolder\\${detectedAumid}`,
        workingDirectory: "",
        description,
        iconLocation: "",
      };
    }
    if (detectedExe) {
      return {
        target,
        fileName,
        targetPath: detectedExe,
        arguments: "",
        workingDirectory: dirname(detectedExe),
        description,
        iconLocation: `${detectedExe},0`,
      };
    }
    return null;
  }

  if (target === "claude") {
    if (detectedExe) {
      return {
        target,
        fileName,
        targetPath: detectedExe,
        arguments: "",
        workingDirectory: dirname(detectedExe),
        description,
        iconLocation: `${detectedExe},0`,
      };
    }
    if (detectedAumid) {
      return {
        target,
        fileName,
        targetPath: "explorer.exe",
        arguments: `shell:AppsFolder\\${detectedAumid}`,
        workingDirectory: "",
        description,
        iconLocation: "",
      };
    }
    const defaultExe = join(localAppData, "AnthropicClaude", "claude.exe");
    return {
      target,
      fileName,
      targetPath: defaultExe,
      arguments: "",
      workingDirectory: dirname(defaultExe),
      description,
      iconLocation: `${defaultExe},0`,
    };
  }

  if (target === "antigravity") {
    const exePath = detectedExe || join(localAppData, "Programs", "Antigravity", "Antigravity.exe");
    return {
      target,
      fileName,
      targetPath: exePath,
      arguments: "",
      workingDirectory: dirname(exePath),
      description,
      iconLocation: `${exePath},0`,
    };
  }

  return null;
}

/**
 * validateShortcutSpec rejects control characters, path traversal in shortcut
 * names, and malformed `shell:AppsFolder` arguments before passing values via
 * environment variables to PowerShell `WScript.Shell`.
 */
export function validateShortcutSpec(spec) {
  if (!spec || typeof spec !== "object") {
    return { ok: false, error: "桌面快捷方式参数为空。" };
  }
  if (typeof spec.fileName !== "string" || !SHORTCUT_NAME_RE.test(spec.fileName) || spec.fileName.includes("..")) {
    return { ok: false, error: "桌面快捷方式文件名无效。" };
  }
  if (typeof spec.targetPath !== "string" || !spec.targetPath.trim() || spec.targetPath.length > 512 || CONTROL_CHAR_RE.test(spec.targetPath)) {
    return { ok: false, error: "桌面快捷方式目标路径无效。" };
  }
  const fields = ["arguments", "workingDirectory", "description", "iconLocation"];
  for (const field of fields) {
    const val = spec[field];
    if (val === undefined || val === null || val === "") continue;
    if (typeof val !== "string" || val.length > 512 || CONTROL_CHAR_RE.test(val)) {
      return { ok: false, error: `桌面快捷方式参数 ${field} 包含非法字符。` };
    }
  }
  if (spec.targetPath.toLowerCase() === "explorer.exe" && !APPS_FOLDER_ARG_RE.test(spec.arguments || "")) {
    return { ok: false, error: "MSIX 桌面快捷方式的 AppsFolder 参数格式无效。" };
  }
  return { ok: true };
}

/**
 * buildDesktopShortcutEnv packs a validated shortcut spec into safe
 * `__BLUSHHUB_LNK_*` environment variables for PowerShell execution.
 */
export function buildDesktopShortcutEnv(spec, desktopDir = "") {
  const checked = validateShortcutSpec(spec);
  if (!checked.ok) {
    throw new Error(checked.error);
  }
  if (desktopDir && (typeof desktopDir !== "string" || CONTROL_CHAR_RE.test(desktopDir))) {
    throw new Error("桌面目录路径包含非法字符。");
  }
  return {
    __BLUSHHUB_LNK_DIR: desktopDir || "",
    __BLUSHHUB_LNK_NAME: spec.fileName,
    __BLUSHHUB_LNK_TARGET: spec.targetPath,
    __BLUSHHUB_LNK_ARGS: spec.arguments || "",
    __BLUSHHUB_LNK_WORKDIR: spec.workingDirectory || "",
    __BLUSHHUB_LNK_DESC: spec.description || "",
    __BLUSHHUB_LNK_ICON: spec.iconLocation || "",
  };
}

/**
 * createDesktopShortcut creates or updates the Windows Desktop `.lnk` shortcut
 * for `target` using environment-variable parameter passing to `WScript.Shell`.
 */
export async function createDesktopShortcut(
  rawTarget,
  {
    homeDir = homedir(),
    env = process.env,
    desktopDir = "",
    detectedTool = null,
    runCommand = runCommandCapture,
    platform = process.platform,
  } = {},
) {
  if (platform !== "win32") {
    return { ok: true, skipped: true };
  }
  const target = normalizeInstallerTarget(rawTarget);
  const toolInfo =
    detectedTool ??
    (await detectRuntimeAndTools({ homeDir, env }).then((r) => r.tools?.[target] ?? null).catch(() => null));

  const spec = buildDesktopShortcutSpec(target, toolInfo, { homeDir, env });
  if (!spec) {
    return { ok: false, error: "未能定位已安装客户端路径，暂未创建桌面快捷方式。" };
  }

  let envVars;
  try {
    envVars = buildDesktopShortcutEnv(spec, desktopDir);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "桌面快捷方式参数校验失败。" };
  }

  const res = await runCommand(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", CREATE_SHORTCUT_PS_SCRIPT],
    {
      env: { ...env, ...envVars },
      timeoutMs: 10_000,
    },
  );
  if (!res.ok) {
    return { ok: false, error: res.stderr || "创建桌面快捷方式失败。" };
  }
  return {
    ok: true,
    shortcutPath: res.stdout || join(desktopDir || join(homeDir, "Desktop"), spec.fileName),
    targetPath: spec.targetPath,
    arguments: spec.arguments,
  };
}

export function buildMsixDeployPowerShellScript() {
  return `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$pkgPath = $env:__BLUSHHUB_MSIX_PATH
if (-not (Test-Path -LiteralPath $pkgPath)) { throw "MSIX package not found: $pkgPath" }
$escapedPkgPath = [Management.Automation.WildcardPattern]::Escape($pkgPath)
$depsRaw = $env:__BLUSHHUB_MSIX_DEPS
$deps = @()
if ($depsRaw) {
  $parsedDeps = $depsRaw | ConvertFrom-Json
  foreach ($depItem in $parsedDeps) {
    if ($depItem -and (Test-Path -LiteralPath ([string]$depItem))) {
      $deps += [Management.Automation.WildcardPattern]::Escape([string]$depItem)
    }
  }
}
$targetVolume = $null
if ($env:__BLUSHHUB_FORCE_SYSTEM_VOLUME -eq '1') {
  try {
    $vols = @(Get-AppxVolume -ErrorAction SilentlyContinue)
    $sysVol = $vols | Where-Object { $_.IsSystemVolume -and -not $_.IsOffline } | Select-Object -First 1
    $defVol = Get-AppxDefaultVolume -ErrorAction SilentlyContinue
    if ($sysVol) {
      foreach ($v in $vols) {
        if ($v.IsSystemVolume -or $v.IsOffline) { continue }
        $existing = Get-AppxPackage -Name 'OpenAI.Codex' -Volume $v -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($existing) {
          Write-Output "检测到已安装的 Codex 位于非系统盘（$($v.PackageStorePath)），正在先迁移回系统盘（$($sysVol.PackageStorePath)）…"
          try {
            Move-AppxPackage -Package $existing.PackageFullName -Volume $sysVol
          } catch {
            Write-Output "预迁移旧版 Codex 失败，将继续尝试向系统盘部署：$($_.Exception.Message)"
          }
          break
        }
      }
      if ($null -eq $defVol -or -not $defVol.IsSystemVolume) {
        $targetVolume = $sysVol
        $defPath = if ($defVol) { $defVol.PackageStorePath } else { '非系统盘' }
        Write-Output "检测到 Windows 默认应用保存位置在非系统盘（$defPath），将强制把 Codex 部署到系统盘（$($sysVol.PackageStorePath)）以避免跨盘 EXDEV 与 Local Storage 无法落盘问题…"
      }
    }
  } catch {}
}
$addParams = @{
  Path = $escapedPkgPath
}
if ($deps.Count -gt 0) {
  $addParams.DependencyPath = $deps
}
if ($null -ne $targetVolume) {
  $addParams.Volume = $targetVolume
}
Add-AppxPackage @addParams
Write-Output "MSIX 桌面包部署完成。"
`;
}

/**
 * createToolInstaller coordinates 3-tier desktop client installation (local
 * bundled offline packages -> domestic mirror `installers.json` -> official
 * upstream via Electron `net.fetch` with system-proxy support) plus manual
 * local package installation and GUI application launch.
 */
export function createToolInstaller({
  openExternal,
  onProgress = () => {},
  fetcher = globalThis.fetch,
  getMirrorConfig = () => ({ origin: "https://blushapi.com", manifestUrl: "" }),
  installerDirs,
  enablePublicCdnManifest = false,
  enableBuiltinManifest = false,
  parallelChunks = DEFAULT_PARALLEL_CHUNKS,
  parallelMinBytes = PARALLEL_MIN_BYTES,
} = {}) {
  let activeTask = null;

  function emit(target, phase, line, extra = {}) {
    onProgress({ target, phase, line, timestamp: Date.now(), ...extra });
  }

  async function tryCreateDesktopShortcut(target) {
    if (process.platform !== "win32") return;
    try {
      const res = await createDesktopShortcut(target);
      if (res.ok && !res.skipped) {
        emit(target, "installing", `已自动创建/更新桌面快捷方式：${res.shortcutPath}`, { percent: 100 });
      } else if (!res.ok) {
        emit(target, "installing", `桌面快捷方式未创建（不影响客户端使用）：${res.error}`, { percent: 100 });
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : "未知错误";
      emit(target, "installing", `桌面快捷方式未创建（不影响客户端使用）：${reason}`, { percent: 100 });
    }
  }

  async function downloadFileWithProgress(
    target,
    url,
    destFile,
    { expectedSha256 = null, allowMirrorWithSha256 = false, sourceLabel = "官方源", signal } = {},
  ) {
    if (allowMirrorWithSha256) {
      if (!validateMirrorDownloadUrl(url)) {
        throw new Error("镜像下载链接不满足 HTTPS 安全规范。");
      }
      if ((!expectedSha256 || !SHA256_HEX_RE.test(expectedSha256)) && !isTrustedInstallerUrl(url)) {
        throw new Error("镜像清单缺少有效的官方 SHA-256 校验值，已拒绝下载。");
      }
    } else if (!isTrustedInstallerUrl(url)) {
      throw new Error("安装包直链不在官方可信域名白名单内。");
    }

    function validateFinalDownloadUrl(candidateUrl) {
      if (allowMirrorWithSha256) {
        if (!validateMirrorDownloadUrl(candidateUrl)) {
          throw new Error("镜像重定向目标地址不满足 HTTPS 安全规范。");
        }
        if ((!expectedSha256 || !SHA256_HEX_RE.test(expectedSha256)) && !isTrustedInstallerUrl(candidateUrl)) {
          throw new Error("镜像重定向目标不在官方白名单内且缺少 SHA-256 校验值。");
        }
      } else if (!isTrustedInstallerUrl(candidateUrl)) {
        throw new Error("安装包重定向目标域名不在官方可信白名单内。");
      }
    }

    // Attempt multi-connection Range download for large packages when server advertises Accept-Ranges: bytes
    let completedParallel = false;
    let finalDownloadedBytes = 0;
    let finalTotalBytes = 0;

    if (parallelChunks > 1) {
      let headTimer = null;
      const headCtrl = new AbortController();
      const onAbortHead = () => headCtrl.abort();
      signal?.addEventListener("abort", onAbortHead, { once: true });
      try {
        headTimer = setTimeout(() => headCtrl.abort(), HEAD_PROBE_TIMEOUT_MS);
        headTimer.unref?.();
        const headRes = await fetcher(url, {
          method: "HEAD",
          redirect: "follow",
          signal: headCtrl.signal,
        });
        const headType = (headRes?.headers?.get?.("content-type") || "").toLowerCase();
        const acceptRanges = (headRes?.headers?.get?.("accept-ranges") || "").toLowerCase();
        const headLength = Number(headRes?.headers?.get?.("content-length")) || 0;
        const headEtag = (headRes?.headers?.get?.("etag") || "").trim();
        const hasStrongEtag = Boolean(headEtag && !headEtag.startsWith("W/") && !headEtag.startsWith("w/"));
        const headLastMod = (headRes?.headers?.get?.("last-modified") || "").trim();
        const validator = hasStrongEtag ? headEtag : headLastMod || "";
        // Parallel Range requires either an expected SHA-256 digest OR a strong ETag so chunks cannot be stitched across different versions.
        const canParallelizeSafely = Boolean(expectedSha256 || hasStrongEtag);
        if (
          headRes?.ok &&
          !headType.includes("text/html") &&
          acceptRanges.includes("bytes") &&
          headLength >= parallelMinBytes &&
          canParallelizeSafely
        ) {
          const resolvedUrl = headRes.url || url;
          validateFinalDownloadUrl(resolvedUrl);

          const chunkCount = Math.min(parallelChunks, Math.max(2, Math.floor(headLength / (2 * 1024 * 1024))));
          const chunkSize = Math.ceil(headLength / chunkCount);
          const fh = await open(destFile, "w");
          await fh.truncate(headLength);

          let downloadedBytes = 0;
          let lastEmitAt = 0;
          const startedAt = Date.now();
          const parallelCtrl = new AbortController();
          const onParentAbortParallel = () => parallelCtrl.abort();
          signal?.addEventListener("abort", onParentAbortParallel, { once: true });

          const writeFullChunk = async (buf, filePos) => {
            let offset = 0;
            while (offset < buf.byteLength) {
              const { bytesWritten } = await fh.write(buf, offset, buf.byteLength - offset, filePos + offset);
              if (bytesWritten <= 0) throw new Error("Short disk write during parallel download");
              offset += bytesWritten;
            }
          };

          const workers = Array.from({ length: chunkCount }, async (_, idx) => {
            const start = idx * chunkSize;
            const end = Math.min(headLength - 1, (idx + 1) * chunkSize - 1);
            if (start > end) return;
            let pos = start;

            for (let attempt = 0; attempt < 3 && pos <= end; attempt += 1) {
              if (parallelCtrl.signal.aborted) throw new Error("已取消下载。");
              const chunkCtrl = new AbortController();
              const onAbortChunk = () => chunkCtrl.abort();
              parallelCtrl.signal.addEventListener("abort", onAbortChunk, { once: true });
              let chunkIdleTimer = null;
              const resetChunkIdle = () => {
                if (chunkIdleTimer) clearTimeout(chunkIdleTimer);
                chunkIdleTimer = setTimeout(() => chunkCtrl.abort(), DOWNLOAD_IDLE_TIMEOUT_MS);
                chunkIdleTimer.unref?.();
              };
              const clearChunkIdle = () => {
                if (chunkIdleTimer) {
                  clearTimeout(chunkIdleTimer);
                  chunkIdleTimer = null;
                }
              };
              try {
                resetChunkIdle();
                const reqHeaders = { Range: `bytes=${pos}-${end}` };
                if (validator) reqHeaders["If-Range"] = validator;
                const partRes = await fetcher(resolvedUrl, {
                  method: "GET",
                  headers: reqHeaders,
                  redirect: "follow",
                  signal: chunkCtrl.signal,
                });
                resetChunkIdle();
                if (partRes.status !== 206 || !partRes.body) {
                  void partRes.body?.cancel?.().catch(() => {});
                  throw new Error(`HTTP ${partRes.status} does not honor Range`);
                }
                validateFinalDownloadUrl(partRes.url || resolvedUrl);

                // Strictly verify Content-Range bounds & total length plus validator consistency.
                const cr = (partRes.headers?.get?.("content-range") || "").trim();
                const crMatch = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(cr);
                if (
                  !crMatch ||
                  Number(crMatch[1]) !== pos ||
                  Number(crMatch[2]) < pos ||
                  Number(crMatch[2]) > end ||
                  Number(crMatch[3]) !== headLength
                ) {
                  void partRes.body?.cancel?.().catch(() => {});
                  throw new Error(`Invalid Content-Range header: ${cr || "(missing)"}`);
                }
                const partEtag = (partRes.headers?.get?.("etag") || "").trim();
                if (hasStrongEtag && partEtag !== headEtag) {
                  void partRes.body?.cancel?.().catch(() => {});
                  throw new Error("Remote package ETag missing or changed during parallel download");
                }
                const expectedPartEnd = Number(crMatch[2]);

                const partReader = partRes.body.getReader();
                try {
                  while (true) {
                    resetChunkIdle();
                    const { done, value } = await partReader.read();
                    if (done) break;
                    if (!value?.byteLength) continue;
                    const writeLen = Math.min(value.byteLength, expectedPartEnd - pos + 1);
                    if (writeLen <= 0) break;
                    const sliceBuf = Buffer.from(value.buffer, value.byteOffset, writeLen);
                    await writeFullChunk(sliceBuf, pos);
                    pos += writeLen;
                    downloadedBytes += writeLen;

                    const now = Date.now();
                    if (now - lastEmitAt >= 220) {
                      lastEmitAt = now;
                      const elapsedSec = Math.max(0.2, (now - startedAt) / 1000);
                      const speedMBps = downloadedBytes / (1024 * 1024) / elapsedSec;
                      const percent = Math.min(99, Math.round((downloadedBytes / headLength) * 100));
                      const dlMB = (downloadedBytes / (1024 * 1024)).toFixed(1);
                      const totMB = `${(headLength / (1024 * 1024)).toFixed(1)} MB`;
                      emit(
                        target,
                        "downloading",
                        `正在从${sourceLabel}多线程加速下载（${chunkCount} 通道）：${dlMB} MB / ${totMB} (${speedMBps.toFixed(1)} MB/s)`,
                        {
                          percent,
                          downloadedBytes,
                          totalBytes: headLength,
                          speedMBps: Number(speedMBps.toFixed(2)),
                        },
                      );
                    }
                  }
                } finally {
                  partReader.releaseLock?.();
                }
                if (pos <= expectedPartEnd) throw new Error("Incomplete Range chunk");
                if (pos <= end) {
                  // Server returned a valid sub-range; loop to fetch remaining bytes.
                  attempt = -1;
                }
              } catch (chunkErr) {
                if (parallelCtrl.signal.aborted || attempt === 2) throw chunkErr;
                await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
              } finally {
                clearChunkIdle();
                parallelCtrl.signal.removeEventListener("abort", onAbortChunk);
              }
            }
            if (pos <= end) throw new Error("Failed to complete Range segment");
          });

          try {
            await Promise.all(workers);
            const finalStat = await stat(destFile);
            if (finalStat.size !== headLength || downloadedBytes !== headLength) {
              throw new Error(`Parallel download length mismatch: expected ${headLength}, got ${finalStat.size}`);
            }
            completedParallel = true;
            finalDownloadedBytes = downloadedBytes;
            finalTotalBytes = headLength;
          } catch (workerErr) {
            // Abort all sibling workers and wait for them to settle BEFORE closing file handle & falling back!
            parallelCtrl.abort();
            await Promise.allSettled(workers);
            throw workerErr;
          } finally {
            signal?.removeEventListener("abort", onParentAbortParallel);
            await fh.close().catch(() => {});
          }
        }
      } catch (parallelErr) {
        await rm(destFile, { force: true }).catch(() => {});
        if (signal?.aborted) throw parallelErr;
        // Fall back seamlessly to single-stream GET below if Range probing or 206 streaming was unsupported
      } finally {
        if (headTimer) clearTimeout(headTimer);
        signal?.removeEventListener("abort", onAbortHead);
      }
    }

    if (completedParallel) {
      if (expectedSha256) {
        const shaCheck = await verifyFileSha256(destFile, expectedSha256);
        if (!shaCheck.ok) {
          await rm(destFile, { force: true }).catch(() => {});
          throw new Error("安装包 SHA-256 完整性校验未通过，已自动清理临时文件。");
        }
      }
      if (signal?.aborted) {
        await rm(destFile, { force: true }).catch(() => {});
        throw new Error("已取消下载。");
      }
      emit(
        target,
        "verifying",
        `安装包下载完成${expectedSha256 ? "（官方 SHA-256 完整性校验通过）" : ""}，正在启动安装程序…`,
        {
          percent: 100,
          downloadedBytes: finalDownloadedBytes,
          totalBytes: finalTotalBytes,
        },
      );
      return;
    }

    const singleCtrl = new AbortController();
    const onParentAbortSingle = () => singleCtrl.abort();
    signal?.addEventListener("abort", onParentAbortSingle, { once: true });
    let timedOutSingle = false;
    let singleIdleTimer = null;
    const resetSingleIdle = () => {
      if (singleIdleTimer) clearTimeout(singleIdleTimer);
      singleIdleTimer = setTimeout(() => {
        timedOutSingle = true;
        singleCtrl.abort();
      }, DOWNLOAD_IDLE_TIMEOUT_MS);
      singleIdleTimer.unref?.();
    };
    const clearSingleIdle = () => {
      if (singleIdleTimer) {
        clearTimeout(singleIdleTimer);
        singleIdleTimer = null;
      }
    };

    try {
      resetSingleIdle();
      const res = await fetcher(url, {
        redirect: "follow",
        signal: singleCtrl.signal,
      });
      resetSingleIdle();
      if (!res.ok || !res.body) {
        throw new Error(`下载安装包失败（HTTP ${res.status}）`);
      }
      const respType = (res.headers?.get?.("content-type") || "").toLowerCase();
      if (respType.includes("text/html")) {
        void res.body.cancel?.().catch(() => {});
        throw new Error("下载节点返回了网页 HTML 而非二进制安装包。");
      }

      const finalUrl = res.url || url;
      try {
        validateFinalDownloadUrl(finalUrl);
      } catch (urlErr) {
        void res.body.cancel?.().catch(() => {});
        throw urlErr;
      }

      const totalBytes = Number(res.headers.get("content-length")) || 0;
      const hash = createHash("sha256");
      let downloadedBytes = 0;
      let lastEmitAt = 0;
      const startedAt = Date.now();

      const inspector = new Transform({
        transform(chunk, _encoding, callback) {
          resetSingleIdle();
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          hash.update(buf);
          downloadedBytes += buf.byteLength;

          const now = Date.now();
          if (now - lastEmitAt >= 220) {
            lastEmitAt = now;
            const elapsedSec = Math.max(0.2, (now - startedAt) / 1000);
            const speedMBps = downloadedBytes / (1024 * 1024) / elapsedSec;
            const percent = totalBytes > 0 ? Math.min(99, Math.round((downloadedBytes / totalBytes) * 100)) : null;
            const dlMB = (downloadedBytes / (1024 * 1024)).toFixed(1);
            const totMB = totalBytes > 0 ? `${(totalBytes / (1024 * 1024)).toFixed(1)} MB` : "未知大小";
            emit(target, "downloading", `正在从${sourceLabel}下载安装包：${dlMB} MB / ${totMB} (${speedMBps.toFixed(1)} MB/s)`, {
              percent,
              downloadedBytes,
              totalBytes,
              speedMBps: Number(speedMBps.toFixed(2)),
            });
          }
          callback(null, buf);
        },
      });

      const writer = createWriteStream(destFile, { flags: "wx" });
      try {
        await pipeline(Readable.fromWeb(res.body), inspector, writer, { signal: singleCtrl.signal });
      } catch (streamErr) {
        try {
          await res.body.cancel?.();
        } catch {}
        await rm(destFile, { force: true }).catch(() => {});
        if (timedOutSingle) {
          throw new Error("安装包下载长时间无响应（已超时），请检查网络或代理后重试。");
        }
        throw streamErr;
      }

      if (signal?.aborted) {
        await rm(destFile, { force: true }).catch(() => {});
        throw new Error("已取消下载。");
      }

      if (totalBytes > 0 && downloadedBytes !== totalBytes) {
        await rm(destFile, { force: true }).catch(() => {});
        throw new Error("安装包下载不完整，已自动清理临时文件，请重试。");
      }

      const actualSha256 = hash.digest("hex").toLowerCase();
      if (expectedSha256 && actualSha256 !== expectedSha256.toLowerCase()) {
        await rm(destFile, { force: true }).catch(() => {});
        throw new Error("安装包 SHA-256 完整性校验未通过，已自动清理临时文件。");
      }

      emit(
        target,
        "verifying",
        `安装包下载完成${expectedSha256 ? "（官方 SHA-256 完整性校验通过）" : ""}，正在启动安装程序…`,
        {
          percent: 100,
          downloadedBytes,
          totalBytes: totalBytes || downloadedBytes,
        },
      );
    } finally {
      clearSingleIdle();
      signal?.removeEventListener("abort", onParentAbortSingle);
    }
  }

  function runInstallerProcess(target, exePath, args = [], extraEnv = {}, { signal } = {}) {
    return new Promise((resolveProc) => {
      if (signal?.aborted) {
        resolveProc({ ok: false, canceled: true, error: "已取消安装。" });
        return;
      }
      let settled = false;
      let timer = null;
      let child = null;

      const onAbort = () => {
        try { child?.kill(); } catch {}
        finish({ ok: false, canceled: true, error: "已取消安装。" });
      };

      const finish = (result) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolveProc(result);
      };

      try {
        child = spawn(exePath, args, {
          env: { ...process.env, ...extraEnv },
          windowsHide: exePath.toLowerCase().endsWith("powershell.exe"),
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        finish({ ok: false, error: err instanceof Error ? err.message : "无法启动安装向导。" });
        return;
      }

      signal?.addEventListener("abort", onAbort, { once: true });

      if (activeTask) {
        const prevAbort = activeTask.cancel;
        activeTask.cancel = () => {
          prevAbort?.();
          try { child.kill(); } catch {}
        };
      }

      timer = setTimeout(() => {
        try { child.kill(); } catch {}
        finish({ ok: false, error: "安装程序等待超时。" });
      }, INSTALL_TIMEOUT_MS);
      timer.unref?.();

      const forward = (chunk) => {
        for (const line of chunk.toString("utf8").split(/\r?\n/)) {
          const clean = line.trim();
          if (clean) emit(target, "installing", clean.slice(0, 320));
        }
      };
      child.stdout?.on("data", forward);
      child.stderr?.on("data", forward);
      child.on("error", (err) => finish({ ok: false, error: err.message }));
      child.on("close", (code) => {
        if (signal?.aborted) finish({ ok: false, canceled: true, error: "已取消安装。" });
        else if (code === 0) finish({ ok: true });
        else finish({ ok: false, code, error: `安装程序退出（代码 ${code}）` });
      });
    });
  }

  async function executeLocalPackage(
    target,
    packagePath,
    { installerType = inferInstallerType(packagePath), expectedSha256 = null, dependencies = [], version = null, skipVerify = false, signal, beforeDeploy } = {},
  ) {
    if (signal?.aborted) {
      return { ok: false, canceled: true, error: "已取消安装。" };
    }
    if (!skipVerify && expectedSha256) {
      emit(target, "verifying", `正在校验 ${basename(packagePath)} 的官方 SHA-256 签名摘要…`, { percent: 95 });
      const check = await verifyFileSha256(packagePath, expectedSha256);
      if (!check.ok) {
        return { ok: false, error: check.error };
      }
    }
    const deploy = () => deployVerifiedPackage(target, packagePath, { installerType, dependencies, version, signal });
    return beforeDeploy ? beforeDeploy(deploy) : deploy();
  }

  async function deployVerifiedPackage(target, packagePath, { installerType, dependencies, version, signal }) {
    const label = CLIENT_LABELS[target] || target;
    if (signal?.aborted) {
      return { ok: false, canceled: true, error: "已取消安装。" };
    }

    if (installerType === "msix") {
      emit(target, "installing", `正在通过 Windows 系统部署引擎静默安装 ${basename(packagePath)}…`, { percent: 98 });
      // Add-AppxPackage accepts `-Path` (NOT `-LiteralPath`), so escape wildcard chars via WildcardPattern::Escape.
      const psScript = buildMsixDeployPowerShellScript();
      const appxRes = await runInstallerProcess(
        target,
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", psScript],
        {
          __BLUSHHUB_MSIX_PATH: packagePath,
          __BLUSHHUB_MSIX_DEPS: JSON.stringify(dependencies),
          __BLUSHHUB_FORCE_SYSTEM_VOLUME: target === "codex" ? "1" : "0",
        },
        { signal },
      );
      if (signal?.aborted || appxRes.canceled) {
        return { ok: false, canceled: true, error: "已取消安装。" };
      }
      if (appxRes.ok) {
        await tryCreateDesktopShortcut(target);
        emit(target, "completed", `${label}${version ? ` (v${version})` : ""} 安装完成！`, { percent: 100 });
        return { ok: true };
      }
      // Fallback to native Windows App Installer GUI; await spawn verification and RETAIN packageFile so Explorer can read it!
      try {
        await spawnDetachedVerified("explorer.exe", [packagePath]);
      } catch (spawnErr) {
        return {
          ok: false,
          error: `无法启动 Windows 应用安装器：${spawnErr instanceof Error ? spawnErr.message : String(spawnErr)}`,
        };
      }
      emit(
        target,
        "completed",
        target === "codex"
          ? `已唤起 Windows 原生应用安装器打开 ${basename(packagePath)}，点击「安装」即可完成部署。提示：如 Windows「设置 → 系统 → 存储 → 保存新内容的地方」曾将新应用改到 D 盘，请先改回 C 盘以避免 Codex 跨盘 EXDEV 与中文缓存失效。`
          : `已唤起 Windows 原生应用安装器打开 ${basename(packagePath)}，点击「安装」即可完成部署。`,
        { percent: 100 },
      );
      return { ok: true, openedAppInstaller: true, retainPackageFile: true };
    }

    // Win32 / NSIS `.exe` installer
    emit(target, "installing", `正在运行 ${label} 安装程序…`, { percent: 98 });
    const silentFirst = target === "antigravity" || installerType === "nsis";
    const firstRes = await runInstallerProcess(target, packagePath, silentFirst ? ["/S"] : [], {}, { signal });
    if (signal?.aborted || firstRes.canceled) {
      return { ok: false, canceled: true, error: "已取消安装。" };
    }
    if (!firstRes.ok && silentFirst) {
      const interactiveRes = await runInstallerProcess(target, packagePath, [], {}, { signal });
      if (signal?.aborted || interactiveRes.canceled) {
        return { ok: false, canceled: true, error: "已取消安装。" };
      }
      if (!interactiveRes.ok) return interactiveRes;
    } else if (!firstRes.ok) {
      return firstRes;
    }

    await tryCreateDesktopShortcut(target);
    emit(target, "completed", `${label}${version ? ` (v${version})` : ""} 安装完成！`, { percent: 100 });
    return { ok: true };
  }

  function buildCandidateManifestUrls() {
    const cfg = getMirrorConfig?.() || {};
    const urls = [];
    if (cfg.manifestUrl) urls.push(cfg.manifestUrl);
    if (process.env.BLUSH_INSTALLER_MANIFEST_URL) urls.push(process.env.BLUSH_INSTALLER_MANIFEST_URL);
    if (cfg.origin) {
      try {
        urls.push(new URL("/installers.json", cfg.origin).href);
      } catch {}
    }
    if (enablePublicCdnManifest) {
      urls.push(...PUBLIC_CDN_MANIFEST_URLS);
    }
    return [...new Set(urls.filter(Boolean))];
  }

  async function installFromLocalFile(rawTarget, filePath, { beforeDeploy } = {}) {
    const target = normalizeInstallerTarget(rawTarget);
    if (activeTask) {
      return { ok: false, error: `当前正在下载或安装 ${activeTask.target}，请等待完成后再试。` };
    }
    if (!filePath || !(await fileExists(filePath))) {
      return { ok: false, error: "所选本地安装包不存在。" };
    }
    const ext = extname(filePath).toLowerCase();
    if (![".exe", ".msix", ".msixbundle", ".appx", ".appxbundle"].includes(ext)) {
      return { ok: false, error: "仅支持 .exe、.msix 或 .msixbundle 格式的桌面客户端安装包。" };
    }

    const controller = new AbortController();
    activeTask = { target, cancel: () => controller.abort() };
    try {
      emit(target, "installing", `已选择本地离线安装包：${basename(filePath)}`, { percent: 50 });
      const res = await executeLocalPackage(target, filePath, {
        beforeDeploy,
        installerType: inferInstallerType(filePath),
        signal: controller.signal,
      });
      if (res?.canceled || controller.signal.aborted) {
        emit(target, "canceled", "已取消本次离线安装。");
        return { ok: false, canceled: true, error: "已取消安装。" };
      }
      if (!res?.ok) {
        emit(target, "failed", res?.error || "本地安装包执行失败。");
      }
      return res;
    } catch (error) {
      if (controller.signal.aborted) {
        emit(target, "canceled", "已取消本次离线安装。");
        return { ok: false, canceled: true, error: "已取消安装。" };
      }
      const msg = error instanceof Error ? error.message : "本地安装包执行失败。";
      emit(target, "failed", msg);
      return { ok: false, error: msg };
    } finally {
      activeTask = null;
    }
  }

  async function install(rawTarget, { beforeDeploy } = {}) {
    const target = normalizeInstallerTarget(rawTarget);
    if (activeTask) {
      return { ok: false, error: `当前正在下载或安装 ${activeTask.target}，请等待完成后再试。` };
    }
    const controller = new AbortController();
    activeTask = { target, cancel: () => controller.abort() };
    const label = CLIENT_LABELS[target] || target;

    try {
      if (process.platform !== "win32") {
        await openExternal(OFFICIAL_DOWNLOAD_URLS[target] || OFFICIAL_DOWNLOAD_URLS.codex);
        return { ok: true, openedBrowser: true };
      }

      // =========================================================================
      // TIER 1: Built-in Local Offline Bundle (`installers/` directory — 0 VPN!)
      // =========================================================================
      const bundled = await findBundledInstaller(target, installerDirs ?? getDefaultBundledInstallerDirs());
      if (bundled) {
        emit(
          target,
          "verifying",
          `检测到内置离线安装包 ${bundled.fileName}（免网络 / 免代理直装）…`,
          { percent: 60 },
        );
        const execRes = await executeLocalPackage(target, bundled.filePath, {
          beforeDeploy,
          installerType: bundled.installerType,
          expectedSha256: bundled.sha256,
          dependencies: bundled.dependencies,
          version: bundled.version,
          signal: controller.signal,
        });
        if (execRes?.canceled || controller.signal.aborted) {
          emit(target, "canceled", "已取消本次客户端安装。");
          return { ok: false, canceled: true, error: "已取消安装。" };
        }
        return execRes;
      }

      // =========================================================================
      // TIER 2: Domestic Mirror Manifest (`installers.json` — Station / CDN / Built-in)
      // =========================================================================
      const manifestUrls = buildCandidateManifestUrls();
      let mirrorEntry = null;
      if (manifestUrls.length > 0) {
        emit(target, "resolving", `正在获取 ${label} 免代理直连清单…`, { percent: 3 });
        mirrorEntry = await resolveRemoteManifestEntry(target, {
          manifestUrls,
          fetcher,
          signal: controller.signal,
        });
      }
      if (!mirrorEntry && enableBuiltinManifest) {
        mirrorEntry = await readBuiltinManifestEntry(target);
      }
      if (mirrorEntry) {
        const dlDir = join(tmpdir(), "blushhub-installers");
        await mkdir(dlDir, { recursive: true });
        const ext = mirrorEntry.installerType === "msix" ? ".msix" : ".exe";
        const mirrorDest = join(dlDir, `${target}-mirror-${Date.now()}${ext}`);
        let retainMirrorFile = false;
        try {
          await downloadFileWithProgress(target, mirrorEntry.url, mirrorDest, {
            expectedSha256: mirrorEntry.sha256,
            allowMirrorWithSha256: true,
            sourceLabel: "免代理直连源",
            signal: controller.signal,
          });
          const execRes = await executeLocalPackage(target, mirrorDest, {
            beforeDeploy,
            installerType: mirrorEntry.installerType,
            version: mirrorEntry.version,
            skipVerify: true, // Already verified SHA-256 during download
            signal: controller.signal,
          });
          if (execRes?.retainPackageFile) retainMirrorFile = true;
          if (execRes?.canceled || controller.signal.aborted) {
            emit(target, "canceled", "已取消本次客户端安装。");
            return { ok: false, canceled: true, error: "已取消安装。" };
          }
          return execRes;
        } catch (mirrorErr) {
          if (controller.signal.aborted) throw mirrorErr;
          const reason = mirrorErr instanceof Error ? mirrorErr.message : "连接失败";
          emit(
            target,
            "resolving",
            `直连清单下载未完成（${reason}），正在自动回退至官方直连通道…`,
            { percent: 6 },
          );
        } finally {
          if (!retainMirrorFile) {
            await rm(mirrorDest, { force: true }).catch(() => {});
          }
        }
      }

      // =========================================================================
      // TIER 3: Official Upstream Fallback (Electron `net.fetch` w/ System Proxy)
      // =========================================================================
      const wingetPath =
        (await resolveFirstExistingPath([
          join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "Microsoft", "WindowsApps", "winget.exe"),
        ])) ?? (await locateOnPath("winget.exe"));

      // 3A. OpenAI Codex Desktop App (Official direct MSIX first -> bypasses China Microsoft Store GeoId block!)
      if (target === "codex") {
        const directMsixUrl =
          process.arch === "arm64"
            ? FALLBACK_DIRECT_INSTALLER_URLS.codexArm64
            : FALLBACK_DIRECT_INSTALLER_URLS.codex;
        if (directMsixUrl && isTrustedInstallerUrl(directMsixUrl)) {
          emit(
            "codex",
            "resolving",
            "正在连接 OpenAI 官方 CDN 免商店直连下载 Codex 桌面版 MSIX 安装包…",
            { percent: 8 },
          );
          const dlDir = join(tmpdir(), "blushhub-installers");
          await mkdir(dlDir, { recursive: true });
          const msixDest = join(dlDir, `codex-desktop-${Date.now()}.msix`);
          let retainMsixFile = false;
          try {
            let remoteVersion = null;
            try {
              const headRes = await fetcher(directMsixUrl, {
                method: "HEAD",
                signal: AbortSignal.any([controller.signal, AbortSignal.timeout(HEAD_PROBE_TIMEOUT_MS)]),
              });
              remoteVersion = headRes.headers?.get?.("x-ms-meta-package_version") || null;
            } catch {}
            await downloadFileWithProgress("codex", directMsixUrl, msixDest, {
              expectedSha256: null,
              allowMirrorWithSha256: false,
              sourceLabel: "OpenAI 官方 CDN",
              signal: controller.signal,
            });
            const execRes = await executeLocalPackage("codex", msixDest, {
              beforeDeploy,
              installerType: "msix",
              version: remoteVersion,
              skipVerify: true,
              signal: controller.signal,
            });
            if (execRes?.retainPackageFile) retainMsixFile = true;
            if (execRes?.canceled || controller.signal.aborted) {
              emit("codex", "canceled", "已取消本次客户端安装。");
              return { ok: false, canceled: true, error: "已取消安装。" };
            }
            return execRes;
          } catch (directErr) {
            if (controller.signal.aborted) throw directErr;
            const reason = directErr instanceof Error ? directErr.message : "连接异常";
            emit(
              "codex",
              "resolving",
              `官方 MSIX 直链下载失败（${reason}），正在尝试微软官方商店备用通道…`,
              { percent: 12 },
            );
          } finally {
            if (!retainMsixFile) {
              await rm(msixDest, { force: true }).catch(() => {});
            }
          }
        }

        emit("codex", "resolving", "正在通过微软官方商店准备 OpenAI Codex 桌面客户端…", { percent: 14 });
        if (wingetPath) {
          const deploy = () => runInstallerProcess(
            "codex",
            wingetPath,
            [
              "install",
              "--id",
              "9PLM9XGG6VKS",
              "-s",
              "msstore",
              "--accept-package-agreements",
              "--accept-source-agreements",
            ],
            {},
            { signal: controller.signal },
          );
          const storeInstall = await (beforeDeploy ? beforeDeploy(deploy) : deploy());
          if (controller.signal.aborted || storeInstall.canceled) {
            return { ok: false, canceled: true, error: "已取消安装。" };
          }
          if (storeInstall.ok) {
            await tryCreateDesktopShortcut("codex");
            emit("codex", "completed", "OpenAI Codex 桌面客户端安装完成！", { percent: 100 });
            return storeInstall;
          }
          if (storeInstall.restartResult && !storeInstall.restartResult.ok) return storeInstall;
        }
        const detected = await detectRuntimeAndTools();
        if (detected.runtime?.geoId === 45) {
          emit(
            "codex",
            "installing",
            "提示：微软商店下载本身国内直连免代理；若商店页提示「当前地区不可用」，在 Windows 设置 → 时间和语言 → 语言和区域 → 将「国家或地区」切换为「美国」即可免代理一键获取。",
          );
        }
        await openExternal("ms-windows-store://pdp/?ProductId=9PLM9XGG6VKS");
        emit(
          "codex",
          "completed",
          "已唤起 Windows 应用商店「OpenAI Codex 桌面版」专属安装窗口，点击「获取 / 安装」即可完成部署。",
          { percent: 100 },
        );
        return { ok: true, openedStore: true };
      }

      // 3B. Claude Desktop App (`Anthropic.Claude`) & Google Antigravity Desktop App (`Google.Antigravity`)
      if (target === "claude" || target === "antigravity") {
        const wingetId = target === "claude" ? "Anthropic.Claude" : "Google.Antigravity";
        emit(target, "resolving", `正在解析 ${label} 最新官方安装包直链（自动继承系统代理设置）…`, { percent: 8 });
        const meta = await resolveWingetInstallerMetadata(wingetPath, wingetId, { signal: controller.signal });
        if (controller.signal.aborted) {
          emit(target, "canceled", "已取消本次客户端下载。");
          return { ok: false, canceled: true, error: "已取消下载。" };
        }
        const downloadUrl = meta?.url || FALLBACK_DIRECT_INSTALLER_URLS[target] || "";

        if (downloadUrl && isTrustedInstallerUrl(downloadUrl)) {
          const dlDir = join(tmpdir(), "blushhub-installers");
          await mkdir(dlDir, { recursive: true });
          const installerFile = join(dlDir, `${target}-desktop-setup-${Date.now()}.exe`);
          try {
            await downloadFileWithProgress(target, downloadUrl, installerFile, {
              expectedSha256: meta?.sha256 ?? null,
              allowMirrorWithSha256: false,
              sourceLabel: "官方源",
              signal: controller.signal,
            });
            const execRes = await executeLocalPackage(target, installerFile, {
              beforeDeploy,
              installerType: target === "antigravity" ? "nsis" : "exe",
              version: meta?.version ?? null,
              skipVerify: true,
              signal: controller.signal,
            });
            if (execRes?.canceled || controller.signal.aborted) {
              emit(target, "canceled", "已取消本次客户端安装。");
              return { ok: false, canceled: true, error: "已取消安装。" };
            }
            return execRes;
          } finally {
            await rm(installerFile, { force: true }).catch(() => {});
          }
        }

        if (controller.signal.aborted) {
          emit(target, "canceled", "已取消本次客户端下载。");
          return { ok: false, canceled: true, error: "已取消下载。" };
        }
        await openExternal(OFFICIAL_DOWNLOAD_URLS[target]);
        emit(target, "completed", `已打开 ${label} 官方安装包下载页。`, { percent: 100 });
        return { ok: true, openedBrowser: true };
      }

      return { ok: false, error: "不支持的桌面客户端类型。" };
    } catch (error) {
      if (controller.signal.aborted) {
        emit(target, "canceled", "已取消本次客户端下载。");
        return { ok: false, error: "已取消下载。" };
      }
      const msg = error instanceof Error ? error.message : "下载或安装桌面客户端失败。";
      emit(target, "failed", msg);
      return { ok: false, error: msg };
    } finally {
      activeTask = null;
    }
  }

  async function launchTool(rawTarget) {
    const target = normalizeInstallerTarget(rawTarget);
    const detected = await detectRuntimeAndTools({ installerDirs: installerDirs ?? getDefaultBundledInstallerDirs() });
    const isWin = process.platform === "win32";
    const info = detected.tools[target];

    if (!info?.installed) {
      return { ok: false, error: "尚未检测到该桌面客户端，请先点击「一键下载客户端」。" };
    }

    if (isWin && info.aumid) {
      try {
        await spawnDetachedVerified("explorer.exe", [`shell:AppsFolder\\${info.aumid}`]);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: `无法启动桌面客户端：${err instanceof Error ? err.message : String(err)}` };
      }
    }

    if (info.executablePath) {
      try {
        await spawnDetachedVerified(info.executablePath, []);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: `无法启动桌面客户端（可执行文件可能已被移除或拦截）：${err instanceof Error ? err.message : String(err)}` };
      }
    }

    return { ok: false, error: "未能定位桌面客户端启动入口，请尝试重新安装或从开始菜单打开。" };
  }

  return {
    install,
    installFromLocalFile,
    launchTool,
    cancelActiveInstall() {
      if (!activeTask) return { ok: false };
      activeTask.cancel();
      return { ok: true };
    },
    isInstalling: () => Boolean(activeTask),
  };
}
