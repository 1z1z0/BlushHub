/**
 * web-login-window.mjs opens an isolated, zero-preload BrowserWindow pointed at
 * the BlushAPI web login page (`/login`) and observes `localStorage.auth_token`
 * on the configured BlushAPI origin once the user finishes signing in.
 */

const WEB_AUTH_PARTITION = "persist:blushhub-web-auth";
const POLL_INTERVAL_MS = 650;
const DEFAULT_LOGIN_TIMEOUT_MS = 300_000;

export function createWebLoginWindowController({ createBrowserWindow, getParentWindow, sessionFromPartition }) {
  let activeWindow = null;
  let activeCancel = null;
  let ephemeralSeq = 0;

  function close() {
    if (activeCancel) {
      const fn = activeCancel;
      activeCancel = null;
      fn();
    }
    if (activeWindow && !activeWindow.isDestroyed()) {
      activeWindow.destroy();
    }
    activeWindow = null;
  }

  async function clearWebSession() {
    close();
    try {
      const partSession = sessionFromPartition?.(WEB_AUTH_PARTITION);
      if (partSession) {
        await partSession.clearStorageData();
      }
    } catch {
      // Ignore partition cleanup errors.
    }
  }

  function openAndWaitForTokens({
    origin,
    signal,
    timeoutMs = DEFAULT_LOGIN_TIMEOUT_MS,
    ephemeral = false,
    rejectTokens = null,
  }) {
    close();
    const targetOrigin = new URL(origin).origin;
    const loginUrl = new URL("/login", targetOrigin).href;
    const partition = ephemeral ? `blushhub-web-auth-ephemeral-${++ephemeralSeq}` : WEB_AUTH_PARTITION;

    return new Promise((resolve, reject) => {
      let settled = false;
      let pollTimer = null;
      let deadlineTimer = null;
      let reading = false;
      let clearedStaleToken = false;

      const finish = (err, tokens) => {
        if (settled) return;
        settled = true;
        if (pollTimer) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
        if (deadlineTimer) {
          clearTimeout(deadlineTimer);
          deadlineTimer = null;
        }
        signal?.removeEventListener("abort", onAbort);
        activeCancel = null;
        const closingWin = activeWindow;
        activeWindow = null;
        if (closingWin && !closingWin.isDestroyed()) {
          closingWin.destroy();
        }
        if (ephemeral) {
          try {
            void sessionFromPartition?.(partition)?.clearStorageData?.().catch?.(() => {});
          } catch {}
        }
        if (err) reject(err);
        else resolve(tokens);
      };

      const onAbort = () => finish(Object.assign(new Error("已取消本次登录。"), { code: "AUTH_CANCELED" }));
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      activeCancel = onAbort;

      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        deadlineTimer = setTimeout(() => {
          finish(Object.assign(new Error("登录窗口等待超时，请重新点击登录。"), { code: "AUTH_TIMEOUT" }));
        }, timeoutMs);
        deadlineTimer.unref?.();
      }

      const parent = getParentWindow?.();
      const win = createBrowserWindow({
        title: "登录 BlushAPI",
        width: 500,
        height: 680,
        minWidth: 400,
        minHeight: 520,
        parent: parent && !parent.isDestroyed() ? parent : undefined,
        modal: false,
        autoHideMenuBar: true,
        backgroundColor: "#070708",
        webPreferences: {
          partition,
          nodeIntegration: false,
          contextIsolation: true,
          sandbox: true,
        },
      });
      activeWindow = win;
      win.setMenuBarVisibility?.(false);

      // Keep OAuth popups (e.g. Google / LinuxDo / WeChat login redirects) inside the login window
      win.webContents.setWindowOpenHandler(({ url }) => {
        try {
          const parsed = new URL(url);
          if (
            parsed.protocol === "https:" ||
            (parsed.protocol === "http:" && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost"))
          ) {
            void win.loadURL(parsed.href).catch(() => {});
          }
        } catch {}
        return { action: "deny" };
      });

      const probeTokens = async () => {
        if (settled || reading || win.isDestroyed()) return;
        let currentUrl = "";
        try {
          currentUrl = win.webContents.getURL();
          if (!currentUrl || new URL(currentUrl).origin !== targetOrigin) return;
        } catch {
          return;
        }

        reading = true;
        try {
          const snap = await win.webContents.executeJavaScript(
            `(() => ({
              accessToken: localStorage.getItem("auth_token") || "",
              refreshToken: localStorage.getItem("refresh_token") || "",
              expiresAtMs: Number(localStorage.getItem("token_expires_at") || 0)
            }))()`,
            true,
          );
          const candidateToken = typeof snap?.accessToken === "string" ? snap.accessToken.trim() : "";
          if (candidateToken.length > 16) {
            // Skip a known-expired token once by clearing stale web localStorage and reloading /login
            if (rejectTokens && rejectTokens.has(candidateToken)) {
              if (!clearedStaleToken) {
                clearedStaleToken = true;
                await win.webContents
                  .executeJavaScript(
                    `(() => { localStorage.removeItem("auth_token"); localStorage.removeItem("refresh_token"); localStorage.removeItem("token_expires_at"); })()`,
                    true,
                  )
                  .catch(() => {});
                void win.loadURL(loginUrl).catch(() => {});
              }
              return;
            }
            finish(null, {
              accessToken: candidateToken,
              refreshToken: typeof snap.refreshToken === "string" ? snap.refreshToken.trim() : "",
              expiresAtMs:
                Number.isFinite(snap.expiresAtMs) && snap.expiresAtMs > Date.now()
                  ? snap.expiresAtMs
                  : Date.now() + 24 * 3600_000,
            });
          }
        } catch {
          // Page may still be navigating; retry on next poll.
        } finally {
          reading = false;
        }
      };

      win.webContents.on("did-finish-load", () => void probeTokens());
      win.webContents.on("did-navigate-in-page", () => void probeTokens());
      pollTimer = setInterval(() => void probeTokens(), POLL_INTERVAL_MS);

      win.on("closed", () => {
        if (!settled) {
          finish(Object.assign(new Error("已关闭登录窗口，可随时重新点击登录。"), { code: "AUTH_CANCELED" }));
        }
      });

      void win.loadURL(loginUrl).catch(() => {
        finish(Object.assign(new Error("无法加载 BlushAPI 登录页面，请检查网络连接。"), { code: "AUTH_NETWORK" }));
      });
    });
  }

  return {
    openAndWaitForTokens,
    focus() {
      if (activeWindow && !activeWindow.isDestroyed()) {
        if (activeWindow.isMinimized()) activeWindow.restore();
        activeWindow.focus();
        return true;
      }
      return false;
    },
    close,
    clearWebSession,
  };
}
