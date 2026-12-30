/**
 * main.mjs is BlushHub's Electron main-process entry point.
 *
 * It serves the sandboxed renderer over the privileged `blushhub://app`
 * custom protocol, validates IPC sender identity on every channel, coordinates
 * BlushAPI authentication, loads model catalogs, runs allowlisted tool
 * installations, writes & restores CLI/IDE configs with session-generation
 * fencing, and manages built-in balance recharge, GPT top-up, and self-updates.
 */
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, net, protocol, safeStorage, session, shell } from "electron";
import { applyCodexI18nFix, diagnoseCodexI18n, findCodexLevelDB, moveCodexToSystemDrive, restoreCodexI18nBackup } from "./codex-i18n-fix.mjs";
import { createClientProcessManager, isManagedDesktopClient } from "./client-process.mjs";
import { appendFileSync, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createDesktopAuth, createEncryptedSessionStore } from "./auth.mjs";
import { createAppUpdater, DEFAULT_UPDATE_MIRROR_ORIGIN } from "./app-updater.mjs";
import { CHATGPT_SESSION_URL, parseChatGptSessionJson } from "./chatgpt-session.mjs";
import { loadFullCatalog, modelMatchesClient, resolveClientCredential } from "./catalog.mjs";
import { createClaudeDesktopProxy } from "./claude-desktop-proxy.mjs";
import { CLIENT_NAMES, createClientConfigManager, createClientLock, normalizeClientId } from "./client-configs.mjs";
import { DEFAULT_CODEX_IMAGE_MODEL, findBestOpenAIImageGroup } from "./codex-imagegen-mcp.mjs";
import { createGptTopupController } from "./gpt-topup.mjs";
import { createPaymentWindowController } from "./payment-window.mjs";
import { createRechargeClient, getBalanceUnit } from "./recharge.mjs";
import { createSettingsStore, resolveEffectiveAuthOrigin } from "./settings.mjs";
import { createWebLoginWindowController } from "./web-login-window.mjs";
import {
  createToolInstaller,
  detectRuntimeAndTools,
  normalizeInstallerTarget,
  OFFICIAL_DOWNLOAD_URLS,
} from "./tool-installer.mjs";

const VALID_CLIENT_IDS = new Set([...Object.keys(CLIENT_NAMES), "claude"]);
const VALID_INSTALL_TARGETS = new Set(["codex", "claude", "claude-code", "claude-desktop", "antigravity"]);

const APP_PAGE = "blushhub://app/index.html";
const ALLOWED_CONSOLE_PATHS = new Set(["/", "/keys", "/usage", "/redeem", "/purchase", "/models"]);
const RENDERER_DIST_DIR = resolve(fileURLToPath(new URL("./renderer-dist", import.meta.url)));

function resolveRendererAsset(pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname || "/");
  } catch {
    return null;
  }
  const normalized = decoded === "/" ? "/index.html" : decoded;
  if (!normalized.startsWith("/") || normalized.includes("\0") || normalized.includes("\\")) {
    return null;
  }
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0 || segments.some((seg) => seg === "." || seg === ".." || seg.startsWith("."))) {
    return null;
  }
  const target = resolve(RENDERER_DIST_DIR, ...segments);
  const rel = relative(RENDERER_DIST_DIR, target);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    return null;
  }
  try {
    return statSync(target).isFile() ? pathToFileURL(target) : null;
  } catch {
    return null;
  }
}

protocol.registerSchemesAsPrivileged([
  { scheme: "blushhub", privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
]);

app.setName("BlushHub");

function openMainWindow() {
  Menu.setApplicationMenu(null);
  const isSmokeTest = process.env.BLUSHHUB_SMOKE_TEST === "1";
  const packagedIcon = process.resourcesPath ? join(process.resourcesPath, "icon.ico") : "";
  const devIcon = fileURLToPath(new URL("../build/icon.ico", import.meta.url));
  const windowIcon = packagedIcon && existsSync(packagedIcon)
    ? packagedIcon
    : existsSync(devIcon)
      ? devIcon
      : undefined;
  const win = new BrowserWindow({
    title: "BlushHub",
    width: 1080,
    height: 740,
    minWidth: 780,
    minHeight: 560,
    show: !isSmokeTest,
    frame: false,
    resizable: true,
    backgroundColor: "#111113",
    autoHideMenuBar: true,
    ...(windowIcon ? { icon: windowIcon } : {}),
    webPreferences: {
      preload: fileURLToPath(new URL("./preload.cjs", import.meta.url)),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });
  win.setMenuBarVisibility(false);
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event) => event.preventDefault());
  win.webContents.on("will-attach-webview", (event) => event.preventDefault());
  win.webContents.session.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  win.webContents.session.setPermissionCheckHandler(() => false);
  if (isSmokeTest) {
    const smokeOutFile = process.env.BLUSHHUB_SMOKE_OUT || "";
    const writeSmokeResult = (text) => {
      if (smokeOutFile) {
        try { writeFileSync(smokeOutFile, text, "utf8"); } catch {}
      }
    };
    const smokeErrors = [];
    win.webContents.on("console-message", (_event, level, message) => {
      if (level >= 3) smokeErrors.push(message);
    });
    win.webContents.on("did-finish-load", async () => {
      try {
        await new Promise((r) => setTimeout(r, 400));
        const probe = await win.webContents.executeJavaScript(
          '(() => { const root = document.querySelector(".radix-themes"); const stage = document.getElementById("signInBtn") || document.querySelector(\'[aria-label="主导航"]\'); return { ok: Boolean(root && stage && typeof window.blushHub?.getSettings === "function"), signedIn: Boolean(document.querySelector(\'[aria-label="主导航"]\')), hasSignInBtn: Boolean(document.getElementById("signInBtn")), title: document.title, bg: getComputedStyle(document.body).backgroundColor }; })()',
        );
        if (!probe?.ok || smokeErrors.length > 0) {
          const msg = `SMOKE_FAILED: probe=${JSON.stringify(probe)} errors=${smokeErrors.join(" | ")}`;
          writeSmokeResult(msg);
          process.stderr.write(`${msg}\n`);
          app.exit(1);
          return;
        }
        writeSmokeResult(`SMOKE_OK ${JSON.stringify(probe)}`);
        process.stdout.write("SMOKE_OK\n");
        app.exit(0);
      } catch (err) {
        writeSmokeResult(`SMOKE_EXCEPTION: ${err}`);
        process.stderr.write(`SMOKE_EXCEPTION: ${err}\n`);
        app.exit(1);
      }
    });
  }
  void win.loadURL(APP_PAGE).catch(() => {
    process.stderr.write("无法加载 BlushHub 桌面界面。\n");
    app.exit(1);
  });
  return win;
}

async function startBlushHub() {
  protocol.handle("blushhub", (request) => {
    const url = new URL(request.url);
    const asset = url.hostname === "app" && request.method === "GET" ? resolveRendererAsset(url.pathname) : null;
    return asset ? net.fetch(asset.href) : new Response(null, { status: 404 });
  });

  const userData = app.getPath("userData");
  const settingsStore = createSettingsStore(join(userData, "settings.json"), { safeStorage });
  await settingsStore.load();

  function settingsMeta(current = settingsStore.get()) {
    return {
      ...resolveEffectiveAuthOrigin(current),
      version: app.getVersion(),
    };
  }

  const window = openMainWindow();
  let closing = false;
  let cachedCatalog = null;
  let cachedCatalogGen = -1;

  const claudeDesktopProxy = createClaudeDesktopProxy({
    stateFilePath: join(userData, "claude-desktop-proxy.json"),
    fetcher: (url, init) => net.fetch(url, init),
    onStateChange(proxyStatus) {
      if (!closing && !window.isDestroyed()) {
        window.webContents.send("blushhub:claude-desktop-proxy-change", proxyStatus);
      }
    },
  });
  const withIpcClientLock = createClientLock();
  if (process.env.BLUSHHUB_SMOKE_TEST !== "1") {
    void withIpcClientLock("claude-desktop", () => claudeDesktopProxy.restoreAutoStart()).catch(() => {});
  }

  const configManager = createClientConfigManager({
    backupRoot: join(userData, "config-backups"),
    claudeDesktopProxy,
  });

  const installer = createToolInstaller({
    openExternal: (url) => shell.openExternal(url),
    fetcher: (url, init) => net.fetch(url, init),
    enablePublicCdnManifest: true,
    enableBuiltinManifest: true,
    getMirrorConfig: () => ({
      origin: auth.getGateway()?.origin ?? settingsMeta().effectiveAuthOrigin,
      manifestUrl: settingsStore.get().installerManifestUrl || process.env.BLUSH_INSTALLER_MANIFEST_URL || "",
    }),
    onProgress(progress) {
      if (!closing && !window.isDestroyed()) {
        window.webContents.send("blushhub:install-progress", progress);
      }
    },
  });

  let recharge;
  let paymentWindow;
  let gptTopup;

  const webLoginWindow = createWebLoginWindowController({
    createBrowserWindow: (opts) => new BrowserWindow(opts),
    getParentWindow: () => window,
    sessionFromPartition: (part) => session.fromPartition(part),
  });

  function getActiveKeyScope() {
    const gw = auth?.getGateway?.();
    if (!gw) return null;
    return {
      origin: gw.origin,
      accountId: gw.accountId || (gw.user?.id ? String(gw.user.id) : ""),
    };
  }

  function emitSettingsUpdate() {
    if (!closing && !window.isDestroyed()) {
      window.webContents.send("blushhub:settings-change", {
        settings: settingsStore.getPublic(getActiveKeyScope()),
        meta: settingsMeta(),
      });
    }
  }

  const auth = createDesktopAuth({
    origin: settingsMeta().effectiveAuthOrigin,
    store: createEncryptedSessionStore(join(userData, "desktop-session.bin"), safeStorage),
    openExternal: (url) => shell.openExternal(url),
    webLoginWindow,
    onDiagnosticLog: (line) => logFatalStartup(line),
    notify(status) {
      if (status.state !== "signed-in") {
        cachedCatalog = null;
        cachedCatalogGen = -1;
        recharge?.clear();
        paymentWindow?.close();
      }
      if (status.state !== "signed-in" || status.transitionReason !== "refresh") {
        gptTopup?.onSessionChanged();
      }
      if (!closing && !window.isDestroyed()) {
        window.webContents.send("blushhub:auth-status", status);
        emitSettingsUpdate();
        if (status.state === "signed-in" && status.transitionReason === "sign-in") {
          if (window.isMinimized()) window.restore();
          window.focus();
        }
      }
    },
  });

  recharge = createRechargeClient({
    getGateway: () => auth.getGateway(),
    revalidateAuth: () => auth.revalidate(),
  });

  paymentWindow = createPaymentWindowController({
    createBrowserWindow: (opts) => new BrowserWindow(opts),
    getParentWindow: () => window,
    getPaymentTarget: (orderId) => recharge.getOrderPaymentTarget(orderId),
  });

  gptTopup = createGptTopupController({
    getGateway: () => auth.getGateway(),
    revalidateAuth: () => auth.revalidate(),
    createBrowserWindow: (opts) => new BrowserWindow(opts),
    getParentWindow: () => window,
    openExternal: (url) => shell.openExternal(url),
  });

  const appUpdater = createAppUpdater({
    currentVersion: app.getVersion(),
    fetcher: (url, init) => net.fetch(url, init),
    getGatewayOrigin: () => process.env.BLUSHHUB_UPDATE_MIRROR_ORIGIN || DEFAULT_UPDATE_MIRROR_ORIGIN,
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath || "",
    electronVersion: process.versions?.electron || "",
    appExecPath: process.execPath,
    portableExecutableFile: process.env.PORTABLE_EXECUTABLE_FILE || "",
    installerDirectory: join(userData, "updates"),
    beforeApply: async () => {
      if (clients.busy()) await clients.waitForIdle(5000);
    },
    openInstaller: (path) => shell.openPath(path),
    openExternal: (url) => shell.openExternal(url),
    onAppQuit: () => app.quit(),
    onStatusChange(status) {
      if (!closing && !window.isDestroyed()) {
        window.webContents.send("blushhub:update-status", status);
      }
    },
  });

  settingsStore.onChange(() => {
    emitSettingsUpdate();
  });

  function isTrusted(event) {
    return (
      !closing &&
      !window.isDestroyed() &&
      event.sender === window.webContents &&
      event.senderFrame === window.webContents.mainFrame &&
      event.senderFrame?.url === APP_PAGE
    );
  }

  function handleTrusted(channel, handler) {
    ipcMain.handle(channel, async (event, payload) => {
      if (!isTrusted(event)) return { ok: false, error: "请求来源无效。" };
      try {
        return await handler(payload);
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : "操作失败，请重试。" };
      }
    });
  }

  function syncOriginIfSignedOut() {
    const nextOrigin = settingsMeta().effectiveAuthOrigin;
    if (nextOrigin !== auth.getOrigin()) {
      return !auth.setOrigin(nextOrigin);
    }
    return false;
  }

  // Window IPC
  window.on("maximize", () => {
    if (!closing && !window.isDestroyed()) window.webContents.send("blushhub:window-state", { maximized: true });
  });
  window.on("unmaximize", () => {
    if (!closing && !window.isDestroyed()) window.webContents.send("blushhub:window-state", { maximized: false });
  });
  handleTrusted("blushhub:window-minimize", () => { window.minimize(); return { ok: true }; });
  handleTrusted("blushhub:window-toggle-maximize", () => {
    if (window.isMaximized()) window.unmaximize();
    else window.maximize();
    return { maximized: window.isMaximized() };
  });
  handleTrusted("blushhub:window-close", () => { window.close(); return { ok: true }; });
  handleTrusted("blushhub:get-window-state", () => ({ maximized: window.isMaximized() }));

  // Auth IPC
  handleTrusted("blushhub:auth-status", () => auth.getStatus());
  handleTrusted("blushhub:balance-unit", async () => {
    const gateway = auth.getGateway();
    if (!gateway) return null;
    const unit = await getBalanceUnit(gateway.origin);
    return gateway.sessionGeneration === auth.getSessionGeneration() ? unit : null;
  });
  handleTrusted("blushhub:sign-in", () => {
    syncOriginIfSignedOut();
    return auth.signIn();
  });
  handleTrusted("blushhub:sign-in-pkce", () => {
    syncOriginIfSignedOut();
    return auth.signInPkce();
  });
  handleTrusted("blushhub:reopen-authorize", () => auth.reopenAuthorizePage());
  handleTrusted("blushhub:cancel-sign-in", () => auth.cancelSignIn());
  handleTrusted("blushhub:retry-session", () => {
    syncOriginIfSignedOut();
    return auth.restore();
  });
  handleTrusted("blushhub:refresh-profile", () => auth.refreshProfile());
  handleTrusted("blushhub:sign-out", async () => {
    const res = await auth.signOut();
    syncOriginIfSignedOut();
    return res;
  });
  handleTrusted("blushhub:open-web-console", async (subpath) => {
    const safeSubpath = typeof subpath === "string" && ALLOWED_CONSOLE_PATHS.has(subpath) ? subpath : "/";
    const origin = auth.getGateway()?.origin ?? settingsMeta().effectiveAuthOrigin;
    await shell.openExternal(new URL(safeSubpath, origin).href);
    return { ok: true };
  });

  // Catalog IPC (fenced by sessionGeneration)
  handleTrusted("blushhub:get-catalog", async () => {
    const gateway = auth.getGateway();
    if (!gateway) return { ok: false, code: "NOT_SIGNED_IN", error: "请先登录 BlushHub。" };
    const expectedGen = gateway.sessionGeneration;
    const loaded = await loadFullCatalog(gateway);
    if (auth.getSessionGeneration() !== expectedGen) {
      return { ok: false, code: "SESSION_CHANGED", error: "登录状态已变化，请重试。" };
    }
    if (!loaded.ok) {
      if (loaded.code === "UNAUTHORIZED") void auth.revalidate();
      return loaded;
    }
    cachedCatalog = loaded.catalog;
    cachedCatalogGen = expectedGen;
    return loaded;
  });

  // Tool inspection, installation, config import/restore & launch IPC
  let lastDetectedTools;
  async function detectTools() {
    const detected = await detectRuntimeAndTools();
    lastDetectedTools = detected;
    return detected;
  }

  async function confirmForce(ids) {
    if (closing || window.isDestroyed()) return false;
    const names = ids.map(id => CLIENT_NAMES[id]).join("、");
    const { response } = await dialog.showMessageBox(window, {
      type: "warning",
      title: "确认强制关闭",
      message: `${names} 窗口未能自动关闭，可能存在未保存内容`,
      detail: "强制关闭可能丢失未保存的更改。选择取消可保留窗口，保存后再试。",
      buttons: ["取消（先保留工作）", "强制关闭并继续"],
      defaultId: 0,
      cancelId: 0,
    });
    return response === 1 && !closing;
  }

  const clients = createClientProcessManager({ detectTools, launchTool: installer.launchTool, confirmForce });
  function withConfigRestart(target, mutate) {
    if (closing) return { ok: false, canceled: true };
    return clients.runWithAutoRestart(target, mutate, { enabled: settingsStore.get().autoRestartClients });
  }

  function runCodexMaintenance(action) {
    return withIpcClientLock("codex", () => {
      if (closing) return { ok: false, canceled: true };
      return clients.runWithAutoRestart("codex", () => action({ retryBusyMs: 3500 }), {
        lockReleased: action === moveCodexToSystemDrive
          ? async () => clients.codexLockReleased(await findCodexLevelDB()) : undefined,
      });
    });
  }

  async function inspectClientProcesses(detected) {
    const statuses = await clients.inspectAll(detected);
    statuses["claude-code"] = await clients.inspectClient("claude-code");
    return Object.fromEntries(Object.entries(statuses).map(([id, status]) => {
      const { supported, running, desktopRunning, appServerRunning, desktopCount, appServerCount, error } = status;
      return [id, { supported, running, desktopRunning, appServerRunning, desktopCount, appServerCount, error }];
    }));
  }

  async function inspectAllTools() {
    const expectedOrigin = auth.getGateway()?.origin ?? settingsMeta().effectiveAuthOrigin;
    const [detected, codexCfg, claudeCodeCfg, claudeDesktopCfg, agyCfg] = await Promise.all([
      detectTools(),
      configManager.inspectToolConfig("codex", expectedOrigin),
      configManager.inspectToolConfig("claude-code", expectedOrigin),
      configManager.inspectToolConfig("claude-desktop", expectedOrigin),
      configManager.inspectToolConfig("antigravity", expectedOrigin),
    ]);
    const status = await inspectClientProcesses(detected);
    return {
      ok: true,
      runtime: detected.runtime,
      tools: {
        codex: { ...detected.tools.codex, config: codexCfg, processStatus: status.codex },
        "claude-code": { ...detected.tools.claude, config: claudeCodeCfg, processStatus: status["claude-code"] },
        "claude-desktop": { ...detected.tools.claude, config: claudeDesktopCfg, processStatus: status["claude-desktop"] },
        antigravity: { ...detected.tools.antigravity, config: agyCfg, processStatus: status.antigravity },
      },
      claudeDesktopProxy: claudeDesktopProxy.getPublicStatus(),
    };
  }

  handleTrusted("blushhub:inspect-tools", inspectAllTools);
  handleTrusted("blushhub:inspect-client-processes", () => inspectClientProcesses(lastDetectedTools));
  handleTrusted("blushhub:restart-tool", (clientId) => {
    if (!isManagedDesktopClient(clientId)) return { ok: false, error: "不支持的重启目标。" };
    return withIpcClientLock(clientId, async () => {
      if (closing) return { ok: false, canceled: true };
      const result = await clients.restartClient(clientId, { onlyIfRunning: true });
      return { ...result, inspection: await inspectAllTools().catch(() => undefined) };
    });
  });
  handleTrusted("blushhub:codex-i18n-diagnose", () => diagnoseCodexI18n());
  handleTrusted("blushhub:codex-i18n-fix", () => runCodexMaintenance(applyCodexI18nFix));
  handleTrusted("blushhub:codex-i18n-restore", () => runCodexMaintenance(restoreCodexI18nBackup));
  handleTrusted("blushhub:codex-i18n-move-to-system-drive", () => runCodexMaintenance(moveCodexToSystemDrive));
  handleTrusted("blushhub:open-windows-settings", async (page) => {
    if (process.platform !== "win32") return { ok: false, error: "仅支持 Windows 系统设置。" };
    const uri = page === "savelocations"
      ? "ms-settings:savelocations"
      : page === "appsfeatures"
        ? "ms-settings:appsfeatures"
        : null;
    if (!uri) return { ok: false, error: "不支持的系统设置页面。" };
    try {
      await shell.openExternal(uri);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  handleTrusted("blushhub:claude-desktop-proxy-status", () => claudeDesktopProxy.getPublicStatus());

  handleTrusted("blushhub:claude-desktop-proxy-toggle", (action) =>
    withIpcClientLock("claude-desktop", async () => {
      if (action !== "start" && action !== "stop") return { ok: false, error: "不支持的本地路由操作。" };
      const res = await withConfigRestart("claude-desktop", () => action === "start"
        ? claudeDesktopProxy.start({ allowPortFallback: false })
        : claudeDesktopProxy.stop({ disablePersistence: true }));
      return { ok: res.ok, canceled: res.canceled, error: res.error, restartResult: res.restartResult, status: claudeDesktopProxy.getPublicStatus() };
    }),
  );

  function installDesktop(target, filePath) {
    const id = target === "claude" ? "claude-desktop" : target;
    return withIpcClientLock(id, async () => {
      if (closing) return { ok: false, canceled: true };
      const beforeDeploy = deploy => closing ? { ok: false, canceled: true }
        : clients.runWithAutoRestart(id, deploy, { deployment: true });
      const result = filePath
        ? await installer.installFromLocalFile(target, filePath, { beforeDeploy })
        : await installer.install(target, { beforeDeploy });
      return { ...result, inspection: await inspectAllTools().catch(() => undefined) };
    });
  }

  handleTrusted("blushhub:install-tool", async (rawTarget) => {
    if (!VALID_INSTALL_TARGETS.has(rawTarget)) {
      return { ok: false, error: "不支持的客户端安装目标。" };
    }
    const target = normalizeInstallerTarget(rawTarget);
    return installDesktop(target);
  });

  handleTrusted("blushhub:install-local-file", async (rawTarget) => {
    if (!VALID_INSTALL_TARGETS.has(rawTarget)) {
      return { ok: false, error: "不支持的客户端安装目标。" };
    }
    const target = normalizeInstallerTarget(rawTarget);
    const picked = await dialog.showOpenDialog(window, {
      title: "选择桌面客户端离线安装包 (.exe / .msix)",
      properties: ["openFile"],
      filters: [
        { name: "Windows 桌面安装包", extensions: ["exe", "msix", "msixbundle", "appx", "appxbundle"] },
      ],
    });
    if (picked.canceled || !picked.filePaths?.[0]) {
      return { ok: false, canceled: true };
    }
    return installDesktop(target, picked.filePaths[0]);
  });

  handleTrusted("blushhub:cancel-install", () => installer.cancelActiveInstall());

  handleTrusted("blushhub:import-tool-config", async (payload) => {
    const rawClientId = payload?.clientId;
    if (!VALID_CLIENT_IDS.has(rawClientId)) {
      return { ok: false, error: "不支持的客户端类型。" };
    }
    const clientId = normalizeClientId(rawClientId);

    return withIpcClientLock(clientId, async () => {
      const gateway = auth.getGateway();
      if (!gateway) return { ok: false, error: "请先登录 BlushAPI 账号后再一键导入。" };
      const expectedGen = gateway.sessionGeneration;
      const activeScope = getActiveKeyScope();

      const groupId = Number(payload?.groupId);
      const wireProtocol = payload?.wireProtocol === "openai" ? "openai" : "genai";
      const primaryModelId =
        typeof payload?.modelId === "string" && payload.modelId.trim()
          ? payload.modelId.trim()
          : typeof payload?.sonnetModelId === "string"
            ? payload.sonnetModelId.trim()
            : "";

      if (!Number.isSafeInteger(groupId) || groupId <= 0 || !primaryModelId) {
        return { ok: false, error: "请先选择要导入的分组和模型。" };
      }

      if (!cachedCatalog || cachedCatalogGen !== expectedGen) {
        const loaded = await loadFullCatalog(gateway);
        if (auth.getSessionGeneration() !== expectedGen) {
          return { ok: false, code: "SESSION_CHANGED", error: "登录状态已变化，导入已取消。" };
        }
        if (loaded.ok) {
          cachedCatalog = loaded.catalog;
          cachedCatalogGen = expectedGen;
        }
      }
      const group = cachedCatalog?.groups?.find((g) => g.id === groupId);
      if (!group) {
        return { ok: false, error: "所选分组不存在或当前账号无权访问，请刷新模型目录。" };
      }

      const compatibleModelMap = new Map(
        group.models
          .filter((m) => modelMatchesClient(m, clientId, { wireProtocol }))
          .map((m) => [m.id, m]),
      );
      if (!compatibleModelMap.has(primaryModelId)) {
        return { ok: false, error: "所选主模型不支持当前客户端的通信协议，请重新选择。" };
      }

      const filterCompatible = (id) => {
        const clean = typeof id === "string" ? id.trim() : "";
        return clean && compatibleModelMap.has(clean) ? clean : "";
      };
      const filterCompatibleList = (arr) =>
        Array.isArray(arr)
          ? arr
              .map((item) => (typeof item === "string" ? item.trim() : ""))
              .filter((id) => id && compatibleModelMap.has(id))
              .map((id) => compatibleModelMap.get(id))
          : [];

      const scopedCustomKey = settingsStore.getScopedCustomApiKey(activeScope);
      const cred = await resolveClientCredential(gateway, {
        client: clientId,
        groupId,
        groupName: group.name,
        customApiKey: scopedCustomKey,
      });
      if (auth.getSessionGeneration() !== expectedGen) {
        return { ok: false, code: "SESSION_CHANGED", error: "登录状态已变化，已中止写入旧账号密钥。" };
      }
      if (!cred.ok) {
        if (cred.code === "UNAUTHORIZED") void auth.revalidate();
        return cred;
      }

      const sonnetModelId = filterCompatible(payload?.sonnetModelId);
      const opusModelId = filterCompatible(payload?.opusModelId);
      const fableModelId = filterCompatible(payload?.fableModelId);
      const haikuModelId = filterCompatible(payload?.haikuModelId);
      const cleanLabel = (v) => (typeof v === "string" ? v.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 160) : "");
      const sonnetModelName = cleanLabel(payload?.sonnetModelName);
      const opusModelName = cleanLabel(payload?.opusModelName);
      const fableModelName = cleanLabel(payload?.fableModelName);
      const haikuModelName = cleanLabel(payload?.haikuModelName);
      const sonnetLabel = cleanLabel(payload?.sonnetLabel);
      const opusLabel = cleanLabel(payload?.opusLabel);
      const fableLabel = cleanLabel(payload?.fableLabel);
      const haikuLabel = cleanLabel(payload?.haikuLabel);
      const subagentModelId = filterCompatible(payload?.subagentModelId);
      const reviewModelId = filterCompatible(payload?.reviewModelId);
      const reasoningEffort = typeof payload?.reasoningEffort === "string" ? payload.reasoningEffort.trim() : "";
      const planModeReasoningEffort =
        typeof payload?.planModeReasoningEffort === "string" ? payload.planModeReasoningEffort.trim() : "";
      const claudeDesktopMode =
        payload?.claudeDesktopMode === "direct" || payload?.claudeDesktopMode === "proxy"
          ? payload.claudeDesktopMode
          : "auto";
      const generateEffortVariants = payload?.generateEffortVariants !== false;

      const catalogModelItems = filterCompatibleList(payload?.catalogModels);
      const selectedModelItems = filterCompatibleList(payload?.selectedModels);

      let codexImageApiKey = "";
      let codexImageGroupHeader = null;
      let codexDefaultImageModel = DEFAULT_CODEX_IMAGE_MODEL;
      let codexImageWarning = "";

      if (clientId === "codex") {
        const imageGroup = findBestOpenAIImageGroup(cachedCatalog?.groups);
        if (imageGroup) {
          codexDefaultImageModel = imageGroup.defaultImageModel || DEFAULT_CODEX_IMAGE_MODEL;
          if (imageGroup.groupId === groupId || scopedCustomKey) {
            codexImageApiKey = cred.apiKey;
            codexImageGroupHeader = cred.groupHeader;
          } else {
            const imgCred = await resolveClientCredential(gateway, {
              client: "codex-image",
              groupId: imageGroup.groupId,
              groupName: imageGroup.groupName,
            }).catch(() => null);
            if (auth.getSessionGeneration() !== expectedGen) {
              return { ok: false, code: "SESSION_CHANGED", error: "登录状态已变化，已中止写入配置。" };
            }
            if (imgCred?.ok && imgCred.apiKey) {
              codexImageApiKey = imgCred.apiKey;
              codexImageGroupHeader = imgCred.groupHeader;
            } else {
              // Do NOT silently fall back to incompatible text-group key for a separate image group.
              codexImageWarning = "（生图分组密钥签发未成功，已仅导入对话模型配置）";
            }
          }
        }
      }

      if (auth.getSessionGeneration() !== expectedGen) {
        return { ok: false, code: "SESSION_CHANGED", error: "登录状态已变化，已中止写入配置。" };
      }

      const config = {
        origin: gateway.origin,
        apiKey: cred.apiKey,
        enableImageGen: clientId === "codex" ? Boolean(codexImageApiKey) : false,
        imageApiKey: codexImageApiKey,
        imageGroupHeader: codexImageGroupHeader,
        defaultImageModel: codexDefaultImageModel,
        groupId,
        groupName: group.name,
        modelId: primaryModelId,
        reviewModelId,
        reasoningEffort,
        planModeReasoningEffort,
        subagentModelId,
        catalogModels: catalogModelItems.length > 0 ? catalogModelItems : [compatibleModelMap.get(primaryModelId)],
        sonnetModelId: sonnetModelId || primaryModelId,
        opusModelId,
        fableModelId,
        haikuModelId,
        sonnetModelName,
        opusModelName,
        fableModelName,
        haikuModelName,
        sonnetLabel,
        opusLabel,
        fableLabel,
        haikuLabel,
        useAntigravityRoute: clientId === "claude-code" && Boolean(payload?.useAntigravityRoute),
        claudeDesktopMode,
        wireProtocol,
        selectedModels: selectedModelItems.length > 0 ? selectedModelItems : [compatibleModelMap.get(primaryModelId)],
        generateEffortVariants,
        groupHeader: cred.groupHeader,
      };
      const imported = await withConfigRestart(clientId, () => {
        if (auth.getSessionGeneration() !== expectedGen) {
          return { ok: false, code: "SESSION_CHANGED", error: "登录状态已变化，已中止写入配置。" };
        }
        return configManager.importConfig(clientId, config);
      });
      if (!imported.ok) return imported;

      // Persist user's group & model slot preferences without turning a preference-save failure into an import failure.
      let prefRes = { ok: true };
      if (clientId === "codex") {
        prefRes = await settingsStore.update(
          {
            toolSelections: {
              codex: {
                groupId,
                modelId: primaryModelId,
                reviewModelId,
                reasoningEffort,
                planModeReasoningEffort,
                subagentModelId,
                catalogModels: catalogModelItems.map((m) => m.id),
              },
            },
          },
          { activeScope },
        );
      } else if (clientId === "claude-code") {
        prefRes = await settingsStore.update(
          {
            claudeUseAntigravityRoute: Boolean(payload?.useAntigravityRoute),
            toolSelections: {
              "claude-code": {
                groupId,
                modelId: primaryModelId,
                sonnetModelId,
                opusModelId,
                fableModelId,
                haikuModelId,
                sonnetModelName,
                opusModelName,
                fableModelName,
                haikuModelName,
                subagentModelId,
                useAntigravityRoute: Boolean(payload?.useAntigravityRoute),
              },
            },
          },
          { activeScope },
        );
      } else if (clientId === "claude-desktop") {
        prefRes = await settingsStore.update(
          {
            toolSelections: {
              "claude-desktop": {
                groupId,
                mode: claudeDesktopMode,
                sonnetModelId: sonnetModelId || primaryModelId,
                opusModelId,
                fableModelId,
                haikuModelId,
                sonnetLabel,
                opusLabel,
                fableLabel,
                haikuLabel,
              },
            },
          },
          { activeScope },
        );
      } else if (clientId === "antigravity") {
        prefRes = await settingsStore.update(
          {
            toolSelections: {
              antigravity: {
                groupId,
                wireProtocol,
                modelId: primaryModelId,
                selectedModels: selectedModelItems.map((m) => m.id),
                generateEffortVariants,
              },
            },
          },
          { activeScope },
        );
      }

      return {
        ok: true,
        keyMode: cred.mode,
        keyName: cred.keyName,
        effectiveMode: imported.effectiveMode,
        restartResult: imported.restartResult,
        requiresRestart: Boolean(imported.requiresRestart && !imported.restartResult.restarted &&
          imported.restartResult.skippedReason !== "not_running"),
        restartHint: (imported.restartHint || "").replace(/，请重启[^。]*。$/, "。") + codexImageWarning,
        ...(prefRes && !prefRes.ok ? { preferencesWarning: prefRes.error || "本地偏好记忆保存失败，不影响本次导入。" } : {}),
        filesWritten: imported.filesWritten,
        configStatus: imported.status,
      };
    });
  });

  handleTrusted("blushhub:restore-tool-config", async (rawClientId) => {
    if (!VALID_CLIENT_IDS.has(rawClientId)) {
      return { ok: false, error: "不支持的客户端类型。" };
    }
    const clientId = normalizeClientId(rawClientId);
    return withIpcClientLock(clientId, async () => {
      const expectedOrigin = auth.getGateway()?.origin ?? settingsMeta().effectiveAuthOrigin;
      return withConfigRestart(clientId, () => configManager.restoreConfig(clientId, expectedOrigin));
    });
  });

  handleTrusted("blushhub:switch-to-official", async (target) => {
    if (target !== "all" && (typeof target !== "string" || !Object.hasOwn(CLIENT_NAMES, target))) {
      return { ok: false, error: "不支持的客户端类型。" };
    }
    const names = target === "all" ? Object.values(CLIENT_NAMES).join("、") : CLIENT_NAMES[target];
    const desktopHint = settingsStore.get().autoRestartClients && process.platform === "win32"
      ? "请先保存工作。运行中的桌面客户端将自动退出，并在切换后重新打开。"
      : "请先退出相关桌面客户端，完成后重新打开。";
    const hint = (target === "claude-code" ? "" : desktopHint) +
      (target === "claude-code" || target === "all" ? "Claude Code 请在切换后新开终端。" : "");
    const { response } = await dialog.showMessageBox(window, {
      type: "warning",
      title: "切回官方配置",
      message: target === "all" ? "清空所有客户端的接入配置？" : `将 ${names} 切回官方配置？`,
      detail: `将先备份，再清除 ${names} 的中转地址、接口密钥和模型覆盖设置，包括手动填写的接入项。保留官方登录、项目、无关插件及原有备份。\n\n${hint}请按提示登录官方账号。`,
      buttons: ["取消", "清空并切回官方"],
      defaultId: 0,
      cancelId: 0,
    });
    if (response !== 1 || closing) return { ok: false, canceled: true };
    return withIpcClientLock(target, () => withConfigRestart(target, () =>
      configManager.switchToOfficial(target, auth.getGateway()?.origin ?? settingsMeta().effectiveAuthOrigin),
    ));
  });

  handleTrusted("blushhub:launch-tool", async (rawTarget) => {
    if (!VALID_INSTALL_TARGETS.has(rawTarget)) {
      return { ok: false, error: "不支持的启动目标。" };
    }
    const target = normalizeInstallerTarget(rawTarget);
    const id = target === "claude" ? "claude-desktop" : target;
    return withIpcClientLock(id, () => clients.launchClient(id));
  });

  handleTrusted("blushhub:open-official-docs", async (rawTarget) => {
    const target = normalizeInstallerTarget(rawTarget);
    const url = OFFICIAL_DOWNLOAD_URLS[target];
    if (!url) return { ok: false, error: "未知的链接目标。" };
    await shell.openExternal(url);
    return { ok: true };
  });

  // Local inspection does not submit credentials. Only explicit top-up actions can do that.
  handleTrusted("blushhub:open-chatgpt-session", async () => {
    await shell.openExternal(CHATGPT_SESSION_URL);
    return { ok: true };
  });

  handleTrusted("blushhub:inspect-chatgpt-session", async (payload) => {
    const fromClipboard = Boolean(payload?.fromClipboard);
    const rawText = fromClipboard
      ? clipboard.readText()
      : typeof payload?.rawText === "string"
        ? payload.rawText
        : "";
    return parseChatGptSessionJson(rawText);
  });

  handleTrusted("blushhub:write-clipboard-text", (text) => {
    if (typeof text !== "string" || text.length > 131_072) {
      return { ok: false, error: "复制内容格式或长度无效。" };
    }
    clipboard.writeText(text);
    return { ok: true };
  });

  handleTrusted("blushhub:gpt-topup", (payload) => gptTopup.invoke(payload));

  // Recharge & Redeem IPC
  handleTrusted("blushhub:recharge-info", () => recharge.getInfo());
  handleTrusted("blushhub:recharge-create-order", (payload) => recharge.createOrder(payload));
  handleTrusted("blushhub:recharge-get-order", async (orderId) => {
    const res = await recharge.getOrder(orderId);
    if (res.ok && res.order?.status === "COMPLETED") {
      paymentWindow.close(res.order.orderId);
      const profileSync = await auth.refreshProfile();
      return { ...res, profileSynced: Boolean(profileSync?.ok) };
    }
    return res;
  });
  handleTrusted("blushhub:recharge-verify-order", async (outTradeNo) => {
    const res = await recharge.verifyOrder(outTradeNo);
    if (res.ok && res.order?.status === "COMPLETED") {
      paymentWindow.close(res.order.orderId);
      const profileSync = await auth.refreshProfile();
      return { ...res, profileSynced: Boolean(profileSync?.ok) };
    }
    return res;
  });
  handleTrusted("blushhub:recharge-cancel-order", async (orderId) => {
    paymentWindow.close(orderId);
    const res = await recharge.cancelOrder(orderId);
    if (res.ok && res.alreadyPaid) {
      const profileSync = await auth.refreshProfile();
      return { ...res, profileSynced: Boolean(profileSync?.ok) };
    }
    return res;
  });
  handleTrusted("blushhub:recharge-list-orders", (params) => recharge.listOrders(params));
  handleTrusted("blushhub:recharge-open-window", (orderId) => paymentWindow.open(orderId));
  handleTrusted("blushhub:recharge-open-external", async (orderId) => {
    const url = recharge.getOrderPaymentUrl(orderId);
    if (!url) return { ok: false, error: "该订单没有通过安全校验的外部支付链接。" };
    await shell.openExternal(url);
    return { ok: true };
  });
  handleTrusted("blushhub:recharge-redeem", async (code) => {
    const res = await recharge.redeemCode(code);
    if (res.ok) {
      const profileSync = await auth.refreshProfile();
      return { ...res, profileSynced: Boolean(profileSync?.ok) };
    }
    return res;
  });
  handleTrusted("blushhub:recharge-redeem-history", (params) => recharge.listRedeemHistory(params));

  // Settings IPC
  handleTrusted("blushhub:get-settings", () => ({
    settings: settingsStore.getPublic(getActiveKeyScope()),
    meta: settingsMeta(),
  }));
  handleTrusted("blushhub:update-settings", async (patch) => {
    const activeScope = getActiveKeyScope();
    const res = await settingsStore.update(patch, { activeScope });
    if (!res.ok) return res;
    const requiresReauth = syncOriginIfSignedOut();
    if (
      patch &&
      typeof patch === "object" &&
      patch.autoDownloadUpdates === true &&
      !closing &&
      process.platform === "win32" &&
      app.isPackaged &&
      appUpdater.getStatus().phase === "available"
    ) {
      void appUpdater.downloadUpdate({ background: true }).catch(() => {});
    }
    return { ...res, meta: settingsMeta(), ...(requiresReauth ? { requiresReauth: true } : {}) };
  });
  handleTrusted("blushhub:reset-settings", async () => {
    const res = await settingsStore.reset({ activeScope: getActiveKeyScope() });
    if (!res.ok) return res;
    const requiresReauth = syncOriginIfSignedOut();
    return { ...res, meta: settingsMeta(), ...(requiresReauth ? { requiresReauth: true } : {}) };
  });

  // In-app GitHub Release one-click self-updater IPC
  handleTrusted("blushhub:update-status", () => appUpdater.getStatus());
  handleTrusted("blushhub:update-check", () => appUpdater.checkForUpdates());
  handleTrusted("blushhub:update-install", (payload) =>
    appUpdater.downloadAndInstall({ interactive: Boolean(payload?.interactive) }),
  );
  handleTrusted("blushhub:update-restart-apply", (payload) =>
    appUpdater.applyStagedUpdate({ interactive: Boolean(payload?.interactive) }),
  );
  handleTrusted("blushhub:update-cancel", () => appUpdater.cancelDownload());
  handleTrusted("blushhub:update-open-release", () => appUpdater.openReleasePage());

  const AUTO_UPDATE_INTERVAL_MS = 4 * 60 * 60 * 1000;
  let autoUpdateStartupTimer = null;
  let autoUpdateIntervalTimer = null;
  let autoUpdateInFlight = false;

  async function runAutoUpdateCycle() {
    if (closing || autoUpdateInFlight) return;
    autoUpdateInFlight = true;
    try {
      const checked = await appUpdater.checkForUpdates({ background: true });
      if (closing || !checked?.ok || !checked.hasUpdate) return;
      if (settingsStore.get().autoDownloadUpdates === false) return;
      if (process.platform !== "win32" || !app.isPackaged) return;
      if (appUpdater.getStatus().phase !== "available") return;
      await appUpdater.downloadUpdate({ background: true });
    } catch {
      // Background auto-update failures never crash or interrupt the app.
    } finally {
      autoUpdateInFlight = false;
    }
  }

  app.on("second-instance", () => {
    if (closing || window.isDestroyed()) return;
    if (window.isMinimized()) window.restore();
    window.focus();
  });

  let draining = false;
  let drained = false;
  app.on("before-quit", (event) => {
    closing = true;
    if (!drained && (draining || clients.busy())) {
      event.preventDefault();
      if (!draining) {
        draining = true;
        void clients.waitForIdle(5000).finally(() => {
          drained = true;
          app.quit();
        });
      }
      return;
    }
    if (autoUpdateStartupTimer) {
      clearTimeout(autoUpdateStartupTimer);
      autoUpdateStartupTimer = null;
    }
    if (autoUpdateIntervalTimer) {
      clearInterval(autoUpdateIntervalTimer);
      autoUpdateIntervalTimer = null;
    }
    paymentWindow.close();
    gptTopup.close();
    webLoginWindow.close();
    installer.cancelActiveInstall();
    auth.close();
    void auth.drainLocalCleanup?.();
    void claudeDesktopProxy.close().catch(() => {});
  });

  app.on("window-all-closed", () => {
    app.quit();
  });

  if (process.env.BLUSHHUB_SMOKE_TEST !== "1") {
    void auth.restore();
    autoUpdateStartupTimer = setTimeout(() => {
      autoUpdateStartupTimer = null;
      if (!closing) void runAutoUpdateCycle();
    }, 3_500);
    autoUpdateStartupTimer.unref?.();
    autoUpdateIntervalTimer = setInterval(() => {
      if (!closing) void runAutoUpdateCycle();
    }, AUTO_UPDATE_INTERVAL_MS);
    autoUpdateIntervalTimer.unref?.();
  }
}

function logFatalStartup(message) {
  try {
    const logDir = app.getPath("userData");
    mkdirSync(logDir, { recursive: true });
    appendFileSync(join(logDir, "blushhub-startup.log"), `[${new Date().toISOString()}] ${message}\n`, "utf8");
  } catch {
    // Ignore logging errors before userData is available.
  }
}

process.on("uncaughtException", (err) => {
  logFatalStartup(`uncaughtException: ${err?.stack || err}`);
});

process.on("unhandledRejection", (reason) => {
  logFatalStartup(`unhandledRejection: ${reason instanceof Error ? reason.stack : String(reason)}`);
});

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.whenReady().then(startBlushHub).catch((err) => {
    const msg = err instanceof Error ? err.stack || err.message : String(err);
    logFatalStartup(`startBlushHub failed: ${msg}`);
    process.stderr.write(`BlushHub 启动失败: ${msg}\n`);
    try {
      dialog.showErrorBox("BlushHub 启动失败", `${err instanceof Error ? err.message : String(err)}\n\n详细日志已写入应用数据目录 blushhub-startup.log`);
    } catch {}
    app.exit(1);
  });
}
