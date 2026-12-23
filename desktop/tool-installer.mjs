/**
 * tool-installer.mjs detects local installations of Node.js, OpenAI Codex CLI,
 * Anthropic Claude Code, and Google Antigravity (Desktop IDE + `agy` CLI),
 * executes fixed-allowlist one-click installations with live progress output,
 * manages Windows user environment variables safely, and launches configured
 * tools in a fresh terminal or desktop window.
 *
 * Security invariant: no renderer-supplied command string is ever executed.
 * All child processes use `spawn` with fixed executable paths and argument arrays.
 */
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileExists } from "./app-file.mjs";

const PROBE_TIMEOUT_MS = 8_000;
const INSTALL_TIMEOUT_MS = 10 * 60_000;

export const OFFICIAL_DOWNLOAD_URLS = Object.freeze({
  nodejs: "https://nodejs.org/zh-cn/download",
  codex: "https://github.com/openai/codex",
  claude: "https://docs.anthropic.com/zh-CN/docs/claude-code/overview",
  antigravity: "https://antigravity.google/download",
});

function buildAugmentedPath(env = process.env, home = homedir()) {
  const extras = process.platform === "win32"
    ? [
        join(env.APPDATA || join(home, "AppData", "Roaming"), "npm"),
        join(home, ".local", "bin"),
        join(env.ProgramFiles || "C:\\Program Files", "nodejs"),
        "D:\\Program Files\\nodejs",
        join(env.LOCALAPPDATA || join(home, "AppData", "Local"), "Programs", "Antigravity", "bin"),
        join(env.LOCALAPPDATA || join(home, "AppData", "Local"), "Programs", "Antigravity"),
      ]
    : [
        join(home, ".local", "bin"),
        join(home, ".npm-global", "bin"),
        "/usr/local/bin",
        "/opt/homebrew/bin",
      ];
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

function runCommandCapture(command, args, { timeoutMs = PROBE_TIMEOUT_MS, env = process.env, windowsShell = false } = {}) {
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
        shell: windowsShell,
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
      if (stdout.length < 16_384) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk) => {
      if (stderr.length < 16_384) stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => finish({ ok: false, code: -1, stdout, stderr: err.message }));
    child.on("close", (code) => finish({ ok: code === 0, code: code ?? -1, stdout: stdout.trim(), stderr: stderr.trim() }));
  });
}

function extractVersionText(raw) {
  if (!raw) return null;
  const firstLine = raw.split(/\r?\n/).find((line) => line.trim())?.trim() ?? "";
  const semver = /v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(firstLine);
  return semver ? semver[1] : firstLine.slice(0, 48) || null;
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

export async function detectRuntimeAndTools({ homeDir = homedir(), env = process.env } = {}) {
  const isWin = process.platform === "win32";
  const appData = env.APPDATA || join(homeDir, "AppData", "Roaming");
  const localAppData = env.LOCALAPPDATA || join(homeDir, "AppData", "Local");

  const [nodePath, npmPath] = await Promise.all([
    locateOnPath(isWin ? "node.exe" : "node"),
    locateOnPath(isWin ? "npm.cmd" : "npm"),
  ]);

  const [nodeVerRes, npmVerRes] = await Promise.all([
    nodePath ? runCommandCapture(nodePath, ["-v"]) : Promise.resolve({ ok: false, stdout: "" }),
    npmPath ? runCommandCapture(npmPath, ["-v"], { windowsShell: isWin }) : Promise.resolve({ ok: false, stdout: "" }),
  ]);

  // 1. Codex CLI
  const codexCandidate =
    (await resolveFirstExistingPath(
      isWin
        ? [join(appData, "npm", "codex.cmd"), join(homeDir, ".local", "bin", "codex.exe")]
        : [join(homeDir, ".npm-global", "bin", "codex"), "/usr/local/bin/codex", "/opt/homebrew/bin/codex"],
    )) ?? (await locateOnPath(isWin ? "codex.cmd" : "codex")) ?? (await locateOnPath("codex"));
  const codexVerRes = codexCandidate
    ? await runCommandCapture(codexCandidate, ["--version"], { windowsShell: isWin && codexCandidate.endsWith(".cmd") })
    : { ok: false, stdout: "" };

  // 2. Claude Code CLI
  const claudeCandidate =
    (await resolveFirstExistingPath(
      isWin
        ? [
            join(homeDir, ".local", "bin", "claude.exe"),
            join(appData, "npm", "claude.cmd"),
            join(localAppData, "Programs", "claude", "claude.exe"),
          ]
        : [join(homeDir, ".local", "bin", "claude"), "/usr/local/bin/claude", "/opt/homebrew/bin/claude"],
    )) ?? (await locateOnPath(isWin ? "claude.cmd" : "claude")) ?? (await locateOnPath("claude"));
  const claudeVerRes = claudeCandidate
    ? await runCommandCapture(claudeCandidate, ["--version"], { windowsShell: isWin && claudeCandidate.endsWith(".cmd") })
    : { ok: false, stdout: "" };

  // 3. Antigravity (Desktop IDE + agy CLI)
  const agyCliCandidate =
    (await resolveFirstExistingPath(
      isWin
        ? [
            join(localAppData, "Programs", "Antigravity", "bin", "agy.cmd"),
            join(localAppData, "Programs", "Antigravity", "bin", "agy.exe"),
            join(appData, "npm", "agy.cmd"),
          ]
        : ["/usr/local/bin/agy", "/opt/homebrew/bin/agy", join(homeDir, ".local", "bin", "agy")],
    )) ?? (await locateOnPath(isWin ? "agy.cmd" : "agy")) ?? (await locateOnPath("agy"));

  const antigravityIdeCandidate = await resolveFirstExistingPath(
    isWin
      ? [
          join(localAppData, "Programs", "Antigravity", "Antigravity.exe"),
          join(env.ProgramFiles || "C:\\Program Files", "Antigravity", "Antigravity.exe"),
          agyCliCandidate ? join(dirname(dirname(agyCliCandidate)), "Antigravity.exe") : null,
        ]
      : [
          "/Applications/Antigravity.app",
          "/usr/bin/antigravity",
        ],
  );
  const desktopShortcutExists = isWin
    ? await fileExists(join(homeDir, "Desktop", "Antigravity.lnk"))
    : false;

  const agyVerRes = agyCliCandidate
    ? await runCommandCapture(agyCliCandidate, ["--version"], { windowsShell: isWin && agyCliCandidate.endsWith(".cmd") })
    : { ok: false, stdout: "" };

  return {
    runtime: {
      platform: process.platform,
      nodeInstalled: Boolean(nodePath && nodeVerRes.ok),
      nodeVersion: extractVersionText(nodeVerRes.stdout),
      nodePath: nodePath ?? null,
      npmInstalled: Boolean(npmPath && npmVerRes.ok),
      npmVersion: extractVersionText(npmVerRes.stdout),
      npmPath: npmPath ?? null,
    },
    tools: {
      codex: {
        installed: Boolean(codexCandidate && (codexVerRes.ok || codexVerRes.stdout)),
        version: extractVersionText(codexVerRes.stdout || codexVerRes.stderr),
        executablePath: codexCandidate ?? null,
      },
      claude: {
        installed: Boolean(claudeCandidate && (claudeVerRes.ok || claudeVerRes.stdout)),
        version: extractVersionText(claudeVerRes.stdout || claudeVerRes.stderr),
        executablePath: claudeCandidate ?? null,
      },
      antigravity: {
        installed: Boolean(antigravityIdeCandidate || agyCliCandidate || desktopShortcutExists),
        ideInstalled: Boolean(antigravityIdeCandidate || desktopShortcutExists),
        cliInstalled: Boolean(agyCliCandidate),
        version: extractVersionText(agyVerRes.stdout || agyVerRes.stderr),
        executablePath: antigravityIdeCandidate ?? agyCliCandidate ?? null,
        cliPath: agyCliCandidate ?? null,
      },
    },
  };
}

/**
 * getWindowsUserEnv / setWindowsUserEnv read and update user-level environment
 * variables on Windows via PowerShell `[Environment]` with the value passed via
 * child-process environment (never interpolated into a command string).
 */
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
 * createToolInstaller runs allowlisted one-click package installations (`codex`,
 * `claude`, `nodejs`, `antigravity`) one at a time and streams log lines to `onProgress`.
 */
export function createToolInstaller({ openExternal, onProgress = () => {} }) {
  let activeInstall = null;

  function emit(target, phase, line) {
    onProgress({ target, phase, line, timestamp: Date.now() });
  }

  function spawnStreaming(target, command, args, { windowsShell = false } = {}) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };

      emit(target, "running", `> ${command} ${args.join(" ")}`);
      let child;
      try {
        child = spawn(command, args, {
          env: { ...process.env, PATH: buildAugmentedPath(process.env) },
          shell: windowsShell,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (error) {
        finish({ ok: false, error: error instanceof Error ? error.message : "无法启动安装进程。" });
        return;
      }

      activeInstall = { target, cancel: () => { try { child.kill(); } catch {} } };

      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        finish({ ok: false, error: "安装等待超时，请检查网络或镜像源设置。" });
      }, INSTALL_TIMEOUT_MS);
      timer.unref?.();

      const forwardLines = (chunk) => {
        const text = chunk.toString("utf8");
        for (const rawLine of text.split(/\r?\n/)) {
          const clean = rawLine.trim();
          if (clean) emit(target, "running", clean.slice(0, 400));
        }
      };
      child.stdout?.on("data", forwardLines);
      child.stderr?.on("data", forwardLines);
      child.on("error", (err) => finish({ ok: false, error: err.message }));
      child.on("close", (code) => {
        if (code === 0) finish({ ok: true });
        else finish({ ok: false, code, error: `安装命令退出码 ${code}` });
      });
    });
  }

  async function install(target, { npmRegistry = "https://registry.npmmirror.com" } = {}) {
    if (activeInstall) {
      return { ok: false, error: `正在安装 ${activeInstall.target}，请等待当前安装完成。` };
    }
    const isWin = process.platform === "win32";

    try {
      if (target === "nodejs") {
        if (isWin) {
          const wingetPath = await locateOnPath("winget.exe");
          if (wingetPath) {
            const res = await spawnStreaming("nodejs", wingetPath, [
              "install",
              "--id",
              "OpenJS.NodeJS.LTS",
              "-e",
              "--accept-package-agreements",
              "--accept-source-agreements",
            ]);
            if (res.ok) {
              emit("nodejs", "completed", "Node.js LTS 安装完成。");
              return { ok: true };
            }
          }
        }
        await openExternal(OFFICIAL_DOWNLOAD_URLS.nodejs);
        emit("nodejs", "completed", "已在浏览器打开 Node.js 官方安装包下载页。");
        return { ok: true, openedBrowser: true };
      }

      if (target === "codex" || target === "claude") {
        const detected = await detectRuntimeAndTools();
        if (!detected.runtime.npmInstalled || !detected.runtime.npmPath) {
          return {
            ok: false,
            code: "NODE_MISSING",
            error: "本机尚未检测到 Node.js / npm，请先点击「一键安装 Node.js 环境」。",
          };
        }
        const pkg = target === "codex" ? "@openai/codex@latest" : "@anthropic-ai/claude-code@latest";
        const res = await spawnStreaming(
          target,
          detected.runtime.npmPath,
          ["install", "-g", pkg, `--registry=${npmRegistry}`, "--no-fund", "--no-audit"],
          { windowsShell: isWin },
        );
        if (res.ok) {
          emit(target, "completed", `${target === "codex" ? "Codex CLI" : "Claude Code"} 安装成功。`);
          return { ok: true };
        }
        emit(target, "failed", res.error || "安装未完成。");
        return res;
      }

      if (target === "antigravity") {
        if (isWin) {
          const wingetPath = await locateOnPath("winget.exe");
          if (wingetPath) {
            const probe = await runCommandCapture(wingetPath, ["show", "--id", "Google.Antigravity", "-e"], {
              timeoutMs: 12_000,
            });
            if (probe.ok) {
              const res = await spawnStreaming("antigravity", wingetPath, [
                "install",
                "--id",
                "Google.Antigravity",
                "-e",
                "--accept-package-agreements",
                "--accept-source-agreements",
              ]);
              if (res.ok) {
                emit("antigravity", "completed", "Google Antigravity 桌面端安装完成。");
                return { ok: true };
              }
            }
          }
        }
        await openExternal(OFFICIAL_DOWNLOAD_URLS.antigravity);
        emit("antigravity", "completed", "已在系统浏览器打开 Antigravity 官方安装包下载页，安装完成后点「刷新检测」即可一键注入插件与 CLI 配置。");
        return { ok: true, openedBrowser: true };
      }

      return { ok: false, error: "不支持的安装目标。" };
    } finally {
      activeInstall = null;
    }
  }

  async function launchTool(target, { cwd = homedir() } = {}) {
    const detected = await detectRuntimeAndTools();
    const isWin = process.platform === "win32";

    if (target === "codex" || target === "claude") {
      const cliCmd = target === "codex" ? "codex" : "claude";
      if (!detected.tools[target]?.installed) {
        return { ok: false, error: `尚未检测到 ${cliCmd}，请先一键安装。` };
      }
      if (isWin) {
        const wtPath = await locateOnPath("wt.exe");
        if (wtPath) {
          const child = spawn(wtPath, ["-d", cwd, "powershell.exe", "-NoExit", "-Command", cliCmd], {
            detached: true,
            stdio: "ignore",
            env: { ...process.env, PATH: buildAugmentedPath(process.env) },
          });
          child.unref();
          return { ok: true };
        }
        const child = spawn("cmd.exe", ["/c", "start", `BlushHub - ${cliCmd}`, "powershell.exe", "-NoExit", "-Command", cliCmd], {
          cwd,
          detached: true,
          stdio: "ignore",
          env: { ...process.env, PATH: buildAugmentedPath(process.env) },
        });
        child.unref();
        return { ok: true };
      }
      return { ok: false, error: `请在终端中直接输入 ${cliCmd} 启动。` };
    }

    if (target === "antigravity") {
      const info = detected.tools.antigravity;
      if (info.executablePath && info.executablePath.toLowerCase().endsWith(".exe")) {
        const child = spawn(info.executablePath, [], { detached: true, stdio: "ignore" });
        child.unref();
        return { ok: true };
      }
      const shortcut = join(homedir(), "Desktop", "Antigravity.lnk");
      if (isWin && (await fileExists(shortcut))) {
        const child = spawn("cmd.exe", ["/c", "start", "", shortcut], { detached: true, stdio: "ignore" });
        child.unref();
        return { ok: true };
      }
      if (info.cliPath && isWin) {
        const child = spawn("cmd.exe", ["/c", "start", "BlushHub - agy", "powershell.exe", "-NoExit", "-Command", "agy"], {
          cwd,
          detached: true,
          stdio: "ignore",
          env: { ...process.env, PATH: buildAugmentedPath(process.env) },
        });
        child.unref();
        return { ok: true };
      }
      await openExternal(OFFICIAL_DOWNLOAD_URLS.antigravity);
      return { ok: true, openedBrowser: true };
    }

    return { ok: false, error: "未知的启动目标。" };
  }

  return {
    install,
    launchTool,
    cancelActiveInstall() {
      if (!activeInstall) return { ok: false };
      activeInstall.cancel();
      return { ok: true };
    },
    isInstalling: () => Boolean(activeInstall),
  };
}
