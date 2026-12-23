/**
 * tool-installer.mjs detects local installations of the three official GUI
 * desktop clients:
 *   1. OpenAI Codex Desktop App (`OpenAI.Codex` MSIX Store app / Win32 `.exe`)
 *   2. Anthropic Claude Desktop App (`Claude` MSIX / Win32 `.exe`, with built-in Claude Code GUI)
 *   3. Google Antigravity Desktop App (`Antigravity.exe`)
 *
 * It downloads official Windows desktop `.exe` installers directly inside
 * BlushHub with live byte/percentage progress and SHA-256 verification (or
 * triggers Microsoft Store installation for `OpenAI.Codex`), and launches the
 * GUI desktop applications directly without opening terminal CLI windows.
 */
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileExists } from "./app-file.mjs";

const PROBE_TIMEOUT_MS = 10_000;
const INSTALL_TIMEOUT_MS = 15 * 60_000;

export const OFFICIAL_DOWNLOAD_URLS = Object.freeze({
  codex: "https://openai.com/codex/",
  claude: "https://claude.ai/download",
  antigravity: "https://antigravity.google/download",
});

const FALLBACK_DIRECT_INSTALLER_URLS = Object.freeze({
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

function isTrustedInstallerUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return ALLOWED_INSTALLER_HOSTS.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
  } catch {
    return false;
  }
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

function runCommandCapture(command, args, { timeoutMs = PROBE_TIMEOUT_MS, env = process.env } = {}) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    let child;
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

    const timer = setTimeout(() => {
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
 * `Claude`) and PE file version info for Win32 desktop executables in one
 * single fast PowerShell invocation.
 */
async function probeWindowsDesktopApps(exePathsToVersionCheck = []) {
  const script = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$result = @{ appx = @{}; exeVersions = @{} }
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
  if (!res.ok || !res.stdout) return { appx: {}, exeVersions: {} };
  try {
    return JSON.parse(res.stdout);
  } catch {
    return { appx: {}, exeVersions: {} };
  }
}

export async function detectRuntimeAndTools({ homeDir = homedir(), env = process.env } = {}) {
  const isWin = process.platform === "win32";
  const localAppData = env.LOCALAPPDATA || join(homeDir, "AppData", "Local");
  const programFiles = env.ProgramFiles || "C:\\Program Files";

  const nodePath = await locateOnPath(isWin ? "node.exe" : "node");

  if (!isWin) {
    const codexMac = await resolveFirstExistingPath(["/Applications/Codex.app", "/Applications/ChatGPT.app"]);
    const claudeMac = await resolveFirstExistingPath(["/Applications/Claude.app"]);
    const agyMac = await resolveFirstExistingPath(["/Applications/Antigravity.app", "/usr/bin/antigravity"]);
    return {
      runtime: { platform: process.platform, nodeInstalled: Boolean(nodePath), nodePath: nodePath ?? null },
      tools: {
        codex: { installed: Boolean(codexMac), version: null, executablePath: codexMac, aumid: null },
        claude: { installed: Boolean(claudeMac), version: null, executablePath: claudeMac, aumid: null },
        antigravity: { installed: Boolean(agyMac), ideInstalled: Boolean(agyMac), version: null, executablePath: agyMac },
      },
    };
  }

  const [codexWin32Exe, claudeWin32Exe, antigravityExe, agyDesktopShortcut] = await Promise.all([
    resolveFirstExistingPath([
      join(localAppData, "Programs", "OpenAI", "Codex", "Codex.exe"),
      join(localAppData, "Programs", "Codex", "Codex.exe"),
      join(localAppData, "Programs", "ChatGPT", "ChatGPT.exe"),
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
    fileExists(join(homeDir, "Desktop", "Antigravity.lnk")),
  ]);

  const winMeta = await probeWindowsDesktopApps([codexWin32Exe, claudeWin32Exe, antigravityExe]);
  const codexAppx = winMeta.appx?.["OpenAI.Codex"] ?? null;
  const claudeAppx = winMeta.appx?.["Claude"] ?? null;

  return {
    runtime: {
      platform: process.platform,
      nodeInstalled: Boolean(nodePath),
      nodePath: nodePath ?? null,
    },
    tools: {
      codex: {
        installed: Boolean(codexAppx?.aumid || codexWin32Exe),
        installKind: codexAppx?.aumid ? "msix" : codexWin32Exe ? "win32" : null,
        version: codexAppx?.version || (codexWin32Exe && winMeta.exeVersions?.[codexWin32Exe]) || null,
        executablePath: codexWin32Exe ?? null,
        aumid: codexAppx?.aumid || null,
      },
      claude: {
        installed: Boolean(claudeAppx?.aumid || claudeWin32Exe),
        installKind: claudeAppx?.aumid ? "msix" : claudeWin32Exe ? "win32" : null,
        version: claudeAppx?.version || (claudeWin32Exe && winMeta.exeVersions?.[claudeWin32Exe]) || null,
        executablePath: claudeWin32Exe ?? null,
        aumid: claudeAppx?.aumid || null,
      },
      antigravity: {
        installed: Boolean(antigravityExe || agyDesktopShortcut),
        ideInstalled: Boolean(antigravityExe || agyDesktopShortcut),
        version: (antigravityExe && winMeta.exeVersions?.[antigravityExe]) || null,
        executablePath: antigravityExe ?? null,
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
async function resolveWingetInstallerMetadata(wingetPath, packageId) {
  if (!wingetPath) return null;
  const res = await runCommandCapture(
    wingetPath,
    ["show", "--id", packageId, "-e", "--accept-source-agreements"],
    { timeoutMs: 20_000 },
  );
  if (!res.ok || !res.stdout) return null;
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
 * createToolInstaller downloads and launches official GUI desktop client
 * installers (`codex`, `claude`, `antigravity`) with live byte/percentage
 * progress and launches installed GUI desktop clients directly.
 */
export function createToolInstaller({ openExternal, onProgress = () => {} }) {
  let activeTask = null;

  function emit(target, phase, line, extra = {}) {
    onProgress({ target, phase, line, timestamp: Date.now(), ...extra });
  }

  async function downloadFileWithProgress(target, url, destFile, { expectedSha256 = null, signal }) {
    const res = await fetch(url, {
      redirect: "follow",
      signal,
    });
    if (!res.ok || !res.body) {
      throw new Error(`下载安装包失败（HTTP ${res.status}）`);
    }
    if (!isTrustedInstallerUrl(res.url || url)) {
      void res.body.cancel().catch(() => {});
      throw new Error("安装包重定向目标域名不在官方可信白名单内。");
    }

    const totalBytes = Number(res.headers.get("content-length")) || 0;
    const hash = createHash("sha256");
    const writer = createWriteStream(destFile);
    const reader = res.body.getReader();

    let downloadedBytes = 0;
    let lastEmitAt = 0;
    const startedAt = Date.now();

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value?.byteLength) continue;
        const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        hash.update(buf);
        downloadedBytes += buf.byteLength;
        if (!writer.write(buf)) {
          await new Promise((r) => writer.once("drain", r));
        }

        const now = Date.now();
        if (now - lastEmitAt >= 220) {
          lastEmitAt = now;
          const elapsedSec = Math.max(0.2, (now - startedAt) / 1000);
          const speedMBps = downloadedBytes / (1024 * 1024) / elapsedSec;
          const percent = totalBytes > 0 ? Math.min(99, Math.round((downloadedBytes / totalBytes) * 100)) : null;
          const dlMB = (downloadedBytes / (1024 * 1024)).toFixed(1);
          const totMB = totalBytes > 0 ? `${(totalBytes / (1024 * 1024)).toFixed(1)} MB` : "未知大小";
          emit(target, "downloading", `正在下载官方桌面客户端安装包：${dlMB} MB / ${totMB} (${speedMBps.toFixed(1)} MB/s)`, {
            percent,
            downloadedBytes,
            totalBytes,
            speedMBps: Number(speedMBps.toFixed(2)),
          });
        }
      }
      await new Promise((resolveEnd, rejectEnd) => {
        writer.end((err) => (err ? rejectEnd(err) : resolveEnd()));
      });
    } catch (error) {
      writer.destroy();
      await rm(destFile, { force: true }).catch(() => {});
      throw error;
    }

    const actualSha256 = hash.digest("hex");
    if (expectedSha256 && actualSha256.toLowerCase() !== expectedSha256.toLowerCase()) {
      await rm(destFile, { force: true }).catch(() => {});
      throw new Error("安装包 SHA-256 完整性校验未通过，已自动清理临时文件。");
    }

    emit(target, "verifying", `安装包下载完成${expectedSha256 ? "（SHA-256 官方签名摘要校验通过）" : ""}，正在启动安装程序…`, {
      percent: 100,
      downloadedBytes,
      totalBytes: totalBytes || downloadedBytes,
    });
  }

  function runInstallerProcess(target, exePath, args = []) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };

      let child;
      try {
        child = spawn(exePath, args, {
          windowsHide: false,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        finish({ ok: false, error: err instanceof Error ? err.message : "无法启动安装向导。" });
        return;
      }

      if (activeTask) {
        const prevAbort = activeTask.cancel;
        activeTask.cancel = () => {
          prevAbort?.();
          try { child.kill(); } catch {}
        };
      }

      const timer = setTimeout(() => {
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
        if (code === 0) finish({ ok: true });
        else finish({ ok: false, code, error: `安装程序退出（代码 ${code}）` });
      });
    });
  }

  async function install(target) {
    if (activeTask) {
      return { ok: false, error: `当前正在下载或安装 ${activeTask.target}，请等待完成后再试。` };
    }
    const controller = new AbortController();
    activeTask = { target, cancel: () => controller.abort() };

    try {
      if (process.platform !== "win32") {
        await openExternal(OFFICIAL_DOWNLOAD_URLS[target] || OFFICIAL_DOWNLOAD_URLS.codex);
        return { ok: true, openedBrowser: true };
      }

      const wingetPath =
        (await resolveFirstExistingPath([
          join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "Microsoft", "WindowsApps", "winget.exe"),
        ])) ?? (await locateOnPath("winget.exe"));

      // 1. OpenAI Codex Desktop App (Official Microsoft Store Desktop App 9PLM9XGG6VKS)
      if (target === "codex") {
        emit("codex", "resolving", "正在通过系统商店通道准备 OpenAI Codex 桌面客户端…", { percent: 10 });
        if (wingetPath) {
          const storeInstall = await runInstallerProcess("codex", wingetPath, [
            "install",
            "--id",
            "9PLM9XGG6VKS",
            "-s",
            "msstore",
            "--accept-package-agreements",
            "--accept-source-agreements",
          ]);
          if (storeInstall.ok) {
            emit("codex", "completed", "OpenAI Codex 桌面客户端安装完成！", { percent: 100 });
            return { ok: true };
          }
        }
        // Native Windows Store protocol popup directly to OpenAI Codex Desktop App install page
        await openExternal("ms-windows-store://pdp/?ProductId=9PLM9XGG6VKS");
        emit(
          "codex",
          "completed",
          "已唤起 Windows 应用商店「OpenAI Codex 桌面版」专属安装窗口，点击「获取 / 安装」即可一键完成桌面端部署。",
          { percent: 100 },
        );
        return { ok: true, openedStore: true };
      }

      // 2. Claude Desktop App (`Anthropic.Claude`) & 3. Google Antigravity Desktop App (`Google.Antigravity`)
      if (target === "claude" || target === "antigravity") {
        const wingetId = target === "claude" ? "Anthropic.Claude" : "Google.Antigravity";
        const label = target === "claude" ? "Claude 桌面客户端" : "Google Antigravity 桌面客户端";

        emit(target, "resolving", `正在解析 ${label} 最新官方安装包直链…`, { percent: 4 });
        const meta = await resolveWingetInstallerMetadata(wingetPath, wingetId);
        const downloadUrl = meta?.url || FALLBACK_DIRECT_INSTALLER_URLS[target] || "";

        if (downloadUrl && isTrustedInstallerUrl(downloadUrl)) {
          const dlDir = join(tmpdir(), "blushhub-installers");
          await mkdir(dlDir, { recursive: true });
          const installerFile = join(dlDir, `${target}-desktop-setup-${Date.now()}.exe`);
          try {
            await downloadFileWithProgress(target, downloadUrl, installerFile, {
              expectedSha256: meta?.sha256 ?? null,
              signal: controller.signal,
            });
            // Antigravity uses Nullsoft NSIS (`/S` silent per-user install); Claude Desktop `.exe` installs cleanly automatically.
            const installerArgs = target === "antigravity" ? ["/S"] : [];
            const runRes = await runInstallerProcess(target, installerFile, installerArgs);
            if (!runRes.ok && target === "antigravity") {
              // Retry interactive installer if silent switch was declined
              const interactiveRes = await runInstallerProcess(target, installerFile, []);
              if (!interactiveRes.ok) return interactiveRes;
            } else if (!runRes.ok) {
              return runRes;
            }
            emit(target, "completed", `${label}${meta?.version ? ` (v${meta.version})` : ""} 安装完成！`, { percent: 100 });
            return { ok: true };
          } finally {
            await rm(installerFile, { force: true }).catch(() => {});
          }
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

  async function launchTool(target) {
    const detected = await detectRuntimeAndTools();
    const isWin = process.platform === "win32";
    const info = detected.tools[target];

    if (!info?.installed) {
      return { ok: false, error: "尚未检测到该桌面客户端，请先点击「一键下载安装」。" };
    }

    if (isWin && info.aumid) {
      const child = spawn("explorer.exe", [`shell:AppsFolder\\${info.aumid}`], {
        detached: true,
        stdio: "ignore",
      });
      child.unref();
      return { ok: true };
    }

    if (info.executablePath) {
      const child = spawn(info.executablePath, [], {
        detached: true,
        stdio: "ignore",
      });
      child.unref();
      return { ok: true };
    }

    if (target === "antigravity" && isWin) {
      const shortcut = join(homedir(), "Desktop", "Antigravity.lnk");
      if (await fileExists(shortcut)) {
        const child = spawn("cmd.exe", ["/c", "start", "", shortcut], { detached: true, stdio: "ignore" });
        child.unref();
        return { ok: true };
      }
    }

    return { ok: false, error: "未能定位桌面客户端启动入口，请尝试重新安装或从开始菜单打开。" };
  }

  return {
    install,
    launchTool,
    cancelActiveInstall() {
      if (!activeTask) return { ok: false };
      activeTask.cancel();
      return { ok: true };
    },
    isInstalling: () => Boolean(activeTask),
  };
}
