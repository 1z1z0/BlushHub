/**
 * preload.cjs exposes BlushHub's narrow, fixed IPC whitelist (`window.blushHub`)
 * to the sandboxed renderer process.
 */
const { contextBridge, ipcRenderer } = require("electron");

function subscribe(channel, handler) {
  const listener = (_event, payload) => handler(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld("blushHub", {
  // Window controls
  windowMinimize: () => ipcRenderer.invoke("blushhub:window-minimize"),
  windowToggleMaximize: () => ipcRenderer.invoke("blushhub:window-toggle-maximize"),
  windowClose: () => ipcRenderer.invoke("blushhub:window-close"),
  getWindowState: () => ipcRenderer.invoke("blushhub:get-window-state"),
  onWindowState: (handler) => subscribe("blushhub:window-state", handler),

  // Auth & account profile
  getAuthStatus: () => ipcRenderer.invoke("blushhub:auth-status"),
  getBalanceUnit: () => ipcRenderer.invoke("blushhub:balance-unit"),
  signIn: () => ipcRenderer.invoke("blushhub:sign-in"),
  signInPkce: () => ipcRenderer.invoke("blushhub:sign-in-pkce"),
  reopenAuthorizePage: () => ipcRenderer.invoke("blushhub:reopen-authorize"),
  cancelSignIn: () => ipcRenderer.invoke("blushhub:cancel-sign-in"),
  retrySession: () => ipcRenderer.invoke("blushhub:retry-session"),
  refreshProfile: () => ipcRenderer.invoke("blushhub:refresh-profile"),
  signOut: () => ipcRenderer.invoke("blushhub:sign-out"),
  openWebConsole: (subpath) => ipcRenderer.invoke("blushhub:open-web-console", subpath),
  onAuthStatus: (handler) => subscribe("blushhub:auth-status", handler),

  // Catalog (groups & protocol-filtered models)
  getCatalog: () => ipcRenderer.invoke("blushhub:get-catalog"),

  // Tool detection, one-click download/install, config import/restore & launch
  inspectTools: () => ipcRenderer.invoke("blushhub:inspect-tools"),
  inspectClientProcesses: () => ipcRenderer.invoke("blushhub:inspect-client-processes"),
  diagnoseCodexI18n: () => ipcRenderer.invoke("blushhub:codex-i18n-diagnose"),
  applyCodexI18nFix: () => ipcRenderer.invoke("blushhub:codex-i18n-fix"),
  restoreCodexI18nBackup: () => ipcRenderer.invoke("blushhub:codex-i18n-restore"),
  moveCodexToSystemDrive: () => ipcRenderer.invoke("blushhub:codex-i18n-move-to-system-drive"),
  openWindowsSettings: (page) => ipcRenderer.invoke("blushhub:open-windows-settings", page),
  installTool: (target) => ipcRenderer.invoke("blushhub:install-tool", target),
  installLocalToolFile: (target) => ipcRenderer.invoke("blushhub:install-local-file", target),
  cancelInstall: () => ipcRenderer.invoke("blushhub:cancel-install"),
  importToolConfig: (payload) => ipcRenderer.invoke("blushhub:import-tool-config", payload),
  restoreToolConfig: (clientId) => ipcRenderer.invoke("blushhub:restore-tool-config", clientId),
  switchToOfficial: (target) => ipcRenderer.invoke("blushhub:switch-to-official", target),
  launchTool: (target) => ipcRenderer.invoke("blushhub:launch-tool", target),
  restartTool: (target) => ipcRenderer.invoke("blushhub:restart-tool", target),
  openOfficialDocs: (target) => ipcRenderer.invoke("blushhub:open-official-docs", target),
  onInstallProgress: (handler) => subscribe("blushhub:install-progress", handler),

  // Claude Desktop built-in local routing proxy control
  getClaudeDesktopProxyStatus: () => ipcRenderer.invoke("blushhub:claude-desktop-proxy-status"),
  toggleClaudeDesktopProxy: (action) => ipcRenderer.invoke("blushhub:claude-desktop-proxy-toggle", action),
  onClaudeDesktopProxyChange: (handler) => subscribe("blushhub:claude-desktop-proxy-change", handler),

  // GPT account top-up helpers (official session pre-check & built-in upstream checkout/activation)
  openChatGptSessionPage: () => ipcRenderer.invoke("blushhub:open-chatgpt-session"),
  inspectChatGptSession: (payload) => ipcRenderer.invoke("blushhub:inspect-chatgpt-session", payload),
  writeClipboardText: (text) => ipcRenderer.invoke("blushhub:write-clipboard-text", text),
  gptTopup: (payload) => ipcRenderer.invoke("blushhub:gpt-topup", payload),

  // Built-in balance recharge, QR / isolated payment window & redeem codes
  getRechargeInfo: () => ipcRenderer.invoke("blushhub:recharge-info"),
  createRechargeOrder: (payload) => ipcRenderer.invoke("blushhub:recharge-create-order", payload),
  getRechargeOrder: (orderId) => ipcRenderer.invoke("blushhub:recharge-get-order", orderId),
  verifyRechargeOrder: (outTradeNo) => ipcRenderer.invoke("blushhub:recharge-verify-order", outTradeNo),
  cancelRechargeOrder: (orderId) => ipcRenderer.invoke("blushhub:recharge-cancel-order", orderId),
  listRechargeOrders: (params) => ipcRenderer.invoke("blushhub:recharge-list-orders", params),
  openPaymentWindow: (orderId) => ipcRenderer.invoke("blushhub:recharge-open-window", orderId),
  openExternalPayment: (orderId) => ipcRenderer.invoke("blushhub:recharge-open-external", orderId),
  redeemCode: (code) => ipcRenderer.invoke("blushhub:recharge-redeem", code),
  listRedeemHistory: (params) => ipcRenderer.invoke("blushhub:recharge-redeem-history", params),

  // App settings
  getSettings: () => ipcRenderer.invoke("blushhub:get-settings"),
  updateSettings: (patch) => ipcRenderer.invoke("blushhub:update-settings", patch),
  resetSettings: () => ipcRenderer.invoke("blushhub:reset-settings"),
  onSettingsChange: (handler) => subscribe("blushhub:settings-change", handler),

  // In-app GitHub Release one-click updater
  getUpdateStatus: () => ipcRenderer.invoke("blushhub:update-status"),
  checkForUpdates: () => ipcRenderer.invoke("blushhub:update-check"),
  downloadAndInstallUpdate: (payload) => ipcRenderer.invoke("blushhub:update-install", payload),
  restartToApplyUpdate: (payload) => ipcRenderer.invoke("blushhub:update-restart-apply", payload),
  cancelUpdateDownload: () => ipcRenderer.invoke("blushhub:update-cancel"),
  openUpdateReleasePage: () => ipcRenderer.invoke("blushhub:update-open-release"),
  onUpdateStatus: (handler) => subscribe("blushhub:update-status", handler),
});
