/**
 * payment-window.mjs manages BlushHub's isolated built-in checkout BrowserWindow
 * for payment orders returning a hosted cashier URL or safe HTML form, enforcing
 * gateway + approved payment-provider host policies across every navigation and redirect.
 */
import { validateSafePaymentUrl } from "./recharge.mjs";

const DEFAULT_WINDOW_WIDTH = 520;
const DEFAULT_WINDOW_HEIGHT = 680;
const MIN_WINDOW_WIDTH = 420;
const MIN_WINDOW_HEIGHT = 540;
const DEFAULT_TITLE = "BlushHub 扫码支付";
// Balance checkout and card checkout have separate controllers. Never reuse partitions.
let partitionSeq = 0;

export function buildFormLoadRequest(target) {
  const params = new URLSearchParams();
  for (const field of target.fields ?? []) {
    params.append(field.name, field.value);
  }
  if (target.method === "GET") {
    const parsed = new URL(target.url);
    for (const [key, value] of params.entries()) {
      parsed.searchParams.append(key, value);
    }
    return { url: parsed.href, options: undefined };
  }
  return {
    url: target.url,
    options: {
      postData: [{ type: "rawData", bytes: Buffer.from(params.toString(), "utf8") }],
      extraHeaders: "Content-Type: application/x-www-form-urlencoded\n",
    },
  };
}

export function createPaymentWindowController({
  createBrowserWindow,
  getParentWindow,
  getPaymentTarget,
  isSafeNavigationUrl = validateSafePaymentUrl,
}) {
  let activeWindow = null;
  let activeOrderId = null;

  function isAlive(win) {
    return Boolean(win && (typeof win.isDestroyed !== "function" || !win.isDestroyed()));
  }

  function closeWindow(orderId = null) {
    if (!activeWindow) return { ok: true, closed: false };
    const normalizedId = orderId == null ? null : String(orderId).trim();
    if (normalizedId && activeOrderId && activeOrderId !== normalizedId) {
      return { ok: true, closed: false };
    }
    const targetWindow = activeWindow;
    activeWindow = null;
    activeOrderId = null;
    if (isAlive(targetWindow)) {
      try {
        if (targetWindow.destroy) targetWindow.destroy();
        else targetWindow.close();
      } catch {
        // Ignore teardown races.
      }
    }
    return { ok: true, closed: true };
  }

  async function open(orderId) {
    const target = getPaymentTarget?.(orderId);
    if (!target) {
      return { ok: false, error: "未找到该订单对应的可用支付入口。" };
    }
    if (isAlive(activeWindow) && activeOrderId === target.orderId) {
      activeWindow.show?.();
      activeWindow.focus?.();
      return { ok: true, reused: true };
    }
    if (activeWindow) closeWindow();

    partitionSeq += 1;
    const allowLoopbackHttp = Boolean(target.allowLoopbackHttp);
    const gatewayOrigin = target.gatewayOrigin ?? null;
    const allowUrl = (candidate) =>
      Boolean(isSafeNavigationUrl(candidate, { allowLoopbackHttp, gatewayOrigin }));

    if (!allowUrl(target.url)) {
      return { ok: false, error: "支付收银台域名不在受信任支付渠道白名单内，已拦截打开。" };
    }

    const parent = getParentWindow?.();
    const win = createBrowserWindow({
      parent: isAlive(parent) ? parent : undefined,
      width: DEFAULT_WINDOW_WIDTH,
      height: DEFAULT_WINDOW_HEIGHT,
      minWidth: MIN_WINDOW_WIDTH,
      minHeight: MIN_WINDOW_HEIGHT,
      title: DEFAULT_TITLE,
      autoHideMenuBar: true,
      show: true,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        allowRunningInsecureContent: false,
        partition: `blushhub-checkout-${partitionSeq}`,
      },
    });
    activeWindow = win;
    activeOrderId = target.orderId;
    win.setMenuBarVisibility?.(false);

    const webContents = win.webContents;
    const paymentSession = webContents?.session ?? null;
    paymentSession?.setPermissionRequestHandler?.((_wc, _perm, callback) => callback(false));

    webContents?.setWindowOpenHandler?.(({ url }) => {
      if (allowUrl(url) && isAlive(win)) {
        void win.loadURL(url).catch(() => {});
      }
      return { action: "deny" };
    });
    webContents?.on?.("will-navigate", (event, url) => {
      if (!allowUrl(url)) event.preventDefault();
    });
    webContents?.on?.("will-redirect", (event, url) => {
      if (!allowUrl(url)) event.preventDefault();
    });

    win.on?.("closed", () => {
      if (activeWindow === win) {
        activeWindow = null;
        activeOrderId = null;
      }
      try {
        void paymentSession?.clearStorageData?.()?.catch?.(() => {});
      } catch {
        // Ignore ephemeral partition cleanup errors.
      }
    });

    try {
      if (target.kind === "form") {
        const request = buildFormLoadRequest(target);
        await win.loadURL(request.url, request.options);
      } else {
        await win.loadURL(target.url);
      }
      return { ok: true, reused: false };
    } catch {
      if (!isAlive(win)) return { ok: true, closed: true };
      closeWindow(target.orderId);
      return { ok: false, error: "无法加载桌面端支付小窗，请尝试在系统浏览器打开。" };
    }
  }

  return {
    open,
    close: closeWindow,
    getActiveOrderId: () => (isAlive(activeWindow) ? activeOrderId : null),
  };
}
