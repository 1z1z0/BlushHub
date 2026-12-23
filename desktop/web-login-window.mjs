/**
 * web-login-window.mjs opens an isolated, zero-preload BrowserWindow pointed at
 * the BlushAPI web login page (`/login`) and observes `localStorage.auth_token`
 * on the configured BlushAPI origin once the user finishes signing in.
 *
 * This allows BlushHub to sign in reliably with Email/Password, OAuth (Google,
 * LinuxDo, WeChat, GitHub, DingTalk), or Passkey even when a gateway's
 * `/api/v1/desktop/token` endpoint is unavailable or hitting DB constraints.
 */

const WEB_AUTH_PARTITION = "persist:blushhub-web-auth";
const POLL_INTERVAL_MS = 650;

export function createWebLoginWindowController({ createBrowserWindow, getParentWindow, sessionFromPartition }) {
  let activeWindow = null;
  let activeCancel = null;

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

  function openAndWaitForTokens({ origin, signal }) {
    close();
    const targetOrigin = new URL(origin).origin;
    const loginUrl = new URL("/login", targetOrigin).href;

    return new Promise((resolve, reject) => {
      let settled = false;
      let pollTimer = null;
      let reading = false;

      const finish = (err, tokens) => {
        if (settled) return;
        settled = true;
        if (pollTimer) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
        signal?.removeEventListener("abort", onAbort);
        activeCancel = null;
        if (activeWindow && !activeWindow.isDestroyed()) {
          activeWindow.destroy();
        }
        activeWindow = null;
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
          partition: WEB_AUTH_PARTITION,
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
          if (parsed.protocol === "https:" || (parsed.protocol === "http:" && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost"))) {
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
          if (snap && typeof snap.accessToken === "string" && snap.accessToken.trim().length > 16) {
            finish(null, {
              accessToken: snap.accessToken.trim(),
              refreshToken: typeof snap.refreshToken === "string" ? snap.refreshToken.trim() : "",
              expiresAtMs: Number.isFinite(snap.expiresAtMs) && snap.expiresAtMs > Date.now()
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
