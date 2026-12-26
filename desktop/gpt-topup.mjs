/**
 * gpt-topup.mjs manages BlushHub's built-in ChatGPT Plus / Pro top-up workflow:
 *   1. Loads upstream channel metadata (remotely hot-swappable via
 *      `<origin>/gpt-topup.json`, falling back to the verified domestic-direct
 *      24h automated CDK + Session channel `upgpts.com`).
 *   2. Opens isolated, zero-preload, sandboxed BrowserWindows for purchasing
 *      CDKs (WeChat Pay / Alipay) and submitting automated CDK + Session
 *      activations without exposing Electron privileges.
 *   3. Persists a sanitized local top-up order history (`gpt-topup-orders.json`)
 *      that masks CDKs and NEVER writes raw `accessToken` or Session JSON to disk.
 */
import { randomUUID } from "node:crypto";
import { readTextIfExists, writeAtomicFile } from "./app-file.mjs";
import { parseChatGptSessionJson } from "./chatgpt-session.mjs";
import { validateMirrorDownloadUrl } from "./tool-installer.mjs";

const CONFIG_FETCH_TIMEOUT_MS = 4_500;
const MAX_ORDERS_HISTORY = 40;
const TOPUP_WINDOW_PARTITION = "persist:blushhub-gpt-topup";

export const DEFAULT_GPT_TOPUP_CONFIG = Object.freeze({
  schemaVersion: 1,
  providerName: "UpGPTs 24h 免密自动直充",
  buyUrl: "https://www.qfcc99.com/shop/jackma",
  redeemUrl: "https://upgpts.com/recharge/",
  supportUrl: "https://upgpts.com/consult/",
  notice: "支持微信支付与支付宝自动发卡；先在下方完成待充账号免密预检，购卡后填入卡密即可一键唤起自动充值台开通（全程约 1~3 分钟）。",
  plans: Object.freeze([
    Object.freeze({
      id: "plus_1m",
      title: "ChatGPT Plus 直充",
      officialTag: "官方 $20/月标准档",
      priceLabel: "¥165",
      unitLabel: "/ 月 · 全地区通用直充",
      badgeText: "主推爆款",
      targetTier: "plus",
      buyUrl: "https://www.qfcc99.com/shop/jackma",
      redeemUrl: "https://upgpts.com/recharge/",
      features: Object.freeze([
        "美区官方标准渠道免密直充，不限新老 Free 账号，保留全部历史对话",
        "解锁 GPT-5 / o3 高阶推理模型及 Codex 桌面端完整配额",
        "支持微信 / 支付宝扫码自动发卡，24 小时全自动 1~3 分钟到账",
      ]),
    }),
    Object.freeze({
      id: "pro_100_1m",
      title: "ChatGPT Pro 100",
      officialTag: "官方 $100 档 · 5x 配额",
      priceLabel: "¥790",
      unitLabel: "/ 月 · 高频研发算力",
      badgeText: "5 倍额度",
      targetTier: "pro",
      buyUrl: "https://upgpts.com/services/chatgpt/pro",
      redeemUrl: "https://upgpts.com/recharge/",
      features: Object.freeze([
        "约为 Plus 套餐 5 倍的高阶模型与 Codex 编程智能体调用配额",
        "支持 Free 账号或已到期账号原号免密升级",
        "自动核销开通，临时 Session 凭证用完即焚",
      ]),
    }),
    Object.freeze({
      id: "pro_200_1m",
      title: "ChatGPT Pro 200",
      officialTag: "官方 $200/月满血档",
      priceLabel: "¥1490",
      unitLabel: "/ 月 · 旗舰无限推理",
      badgeText: "10 倍满血",
      targetTier: "pro",
      buyUrl: "https://upgpts.com/services/chatgpt/pro",
      redeemUrl: "https://upgpts.com/recharge/",
      features: Object.freeze([
        "解锁 Pro 最高推理强度、Deep Research 与 Codex 超高并发配额",
        "面向重度全栈开发与高算力科研场景的满血个人订阅",
        "原号免密直充，支持随时在本页核验官方到账状态",
      ]),
    }),
  ]),
});

export function validateSafeTopupUrl(rawUrl) {
  return validateMirrorDownloadUrl(rawUrl);
}

export function maskCdkCode(rawCode) {
  const clean = String(rawCode || "").trim();
  if (!clean) return "";
  if (clean.length <= 6) return `${clean.slice(0, 2)}••••`;
  return `${clean.slice(0, 4)}••••${clean.slice(-4)}`;
}

function sanitizeText(val, maxLen = 160) {
  if (typeof val !== "string") return "";
  const trimmed = val.trim();
  return trimmed && trimmed.length <= maxLen && !/[\x00-\x1f\x7f]/.test(trimmed) ? trimmed : "";
}

export function normalizeRemoteTopupConfig(raw) {
  if (!raw || typeof raw !== "object") return null;
  const src = raw.data && typeof raw.data === "object" ? raw.data : raw;
  const topBuyUrl = validateSafeTopupUrl(src.buyUrl) || DEFAULT_GPT_TOPUP_CONFIG.buyUrl;
  const topRedeemUrl = validateSafeTopupUrl(src.redeemUrl) || DEFAULT_GPT_TOPUP_CONFIG.redeemUrl;
  const topSupportUrl = validateSafeTopupUrl(src.supportUrl) || DEFAULT_GPT_TOPUP_CONFIG.supportUrl;

  if (!Array.isArray(src.plans) || src.plans.length === 0) return null;
  const plans = [];
  for (const item of src.plans.slice(0, 12)) {
    if (!item || typeof item !== "object") continue;
    const id = sanitizeText(item.id, 64);
    const title = sanitizeText(item.title, 80);
    const priceLabel = sanitizeText(item.priceLabel, 32);
    if (!id || !title || !priceLabel) continue;
    const buyUrl = validateSafeTopupUrl(item.buyUrl) || topBuyUrl;
    const redeemUrl = validateSafeTopupUrl(item.redeemUrl) || topRedeemUrl;
    const targetTier = item.targetTier === "pro" ? "pro" : "plus";
    const features = Array.isArray(item.features)
      ? item.features.map((f) => sanitizeText(f, 160)).filter(Boolean).slice(0, 6)
      : [];
    plans.push({
      id,
      title,
      officialTag: sanitizeText(item.officialTag, 64) || "",
      priceLabel,
      unitLabel: sanitizeText(item.unitLabel, 64) || "/ 月",
      badgeText: sanitizeText(item.badgeText, 32) || "自动直充",
      targetTier,
      buyUrl,
      redeemUrl,
      features,
    });
  }
  if (plans.length === 0) return null;

  return {
    schemaVersion: 1,
    providerName: sanitizeText(src.providerName, 80) || DEFAULT_GPT_TOPUP_CONFIG.providerName,
    buyUrl: topBuyUrl,
    redeemUrl: topRedeemUrl,
    supportUrl: topSupportUrl,
    notice: sanitizeText(src.notice, 320) || DEFAULT_GPT_TOPUP_CONFIG.notice,
    plans,
  };
}

export function createGptTopupController({
  ordersFilePath,
  createBrowserWindow,
  getParentWindow,
  openExternal,
  fetcher = globalThis.fetch,
  getGatewayOrigin = () => "https://blushapi.com",
}) {
  let cachedConfig = DEFAULT_GPT_TOPUP_CONFIG;
  let orders = [];
  let loadedFromDisk = false;
  let activeWindow = null;
  let activeWindowKind = null;

  function isAlive(win) {
    return Boolean(win && (typeof win.isDestroyed !== "function" || !win.isDestroyed()));
  }

  async function ensureOrdersLoaded() {
    if (loadedFromDisk) return;
    loadedFromDisk = true;
    if (!ordersFilePath) return;
    try {
      const raw = await readTextIfExists(ordersFilePath, 131_072);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        orders = parsed
          .filter((item) => item && typeof item === "object" && typeof item.id === "string")
          .slice(0, MAX_ORDERS_HISTORY);
      }
    } catch {
      orders = [];
    }
  }

  async function persistOrders() {
    if (!ordersFilePath) return;
    await writeAtomicFile(ordersFilePath, JSON.stringify(orders.slice(0, MAX_ORDERS_HISTORY), null, 2));
  }

  async function refreshConfig() {
    const origin = getGatewayOrigin?.() || "https://blushapi.com";
    let remoteUrl = null;
    try {
      remoteUrl = validateSafeTopupUrl(new URL("/gpt-topup.json", origin).href);
    } catch {
      remoteUrl = null;
    }

    if (remoteUrl) {
      try {
        const res = await fetcher(remoteUrl, {
          method: "GET",
          headers: { Accept: "application/json", "Cache-Control": "no-cache" },
          signal: AbortSignal.timeout(CONFIG_FETCH_TIMEOUT_MS),
        });
        if (res.ok) {
          const json = await res.json();
          const normalized = normalizeRemoteTopupConfig(json);
          if (normalized) {
            cachedConfig = normalized;
            return cachedConfig;
          }
        }
      } catch {
        // Remote override optional; seamlessly keep verified built-in upstream config.
      }
    }
    return cachedConfig;
  }

  function closeWindow() {
    if (isAlive(activeWindow)) {
      try {
        activeWindow.close();
      } catch {}
    }
    activeWindow = null;
    activeWindowKind = null;
  }

  async function openIsolatedTopupWindow({ url, title, kind }) {
    const safeUrl = validateSafeTopupUrl(url);
    if (!safeUrl) {
      return { ok: false, error: "上游目标页面链接未通过 HTTPS 安全校验。" };
    }

    if (isAlive(activeWindow) && activeWindowKind === kind) {
      try {
        await activeWindow.loadURL(safeUrl);
        activeWindow.show?.();
        activeWindow.focus?.();
        return { ok: true, reused: true };
      } catch {
        closeWindow();
      }
    } else if (activeWindow) {
      closeWindow();
    }

    const parent = getParentWindow?.();
    const win = createBrowserWindow({
      parent: isAlive(parent) ? parent : undefined,
      width: 980,
      height: 740,
      minWidth: 520,
      minHeight: 560,
      title,
      autoHideMenuBar: true,
      backgroundColor: "#111113",
      show: true,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        allowRunningInsecureContent: false,
        partition: TOPUP_WINDOW_PARTITION,
      },
    });
    activeWindow = win;
    activeWindowKind = kind;
    win.setMenuBarVisibility?.(false);

    const wc = win.webContents;
    wc?.session?.setPermissionRequestHandler?.((_webContents, _permission, callback) => callback(false));

    // Allow normal HTTPS payment gateway navigations (Alipay / WeChat QR cashier) while blocking non-HTTPS / LAN SSRF
    wc?.setWindowOpenHandler?.(({ url: popupUrl }) => {
      if (validateSafeTopupUrl(popupUrl) && isAlive(win)) {
        void win.loadURL(popupUrl).catch(() => {});
      }
      return { action: "deny" };
    });
    wc?.on?.("will-navigate", (event, navUrl) => {
      if (!validateSafeTopupUrl(navUrl)) event.preventDefault();
    });
    wc?.on?.("will-redirect", (event, navUrl) => {
      if (!validateSafeTopupUrl(navUrl)) event.preventDefault();
    });

    win.on?.("closed", () => {
      if (activeWindow === win) {
        activeWindow = null;
        activeWindowKind = null;
      }
    });

    try {
      await win.loadURL(safeUrl);
      return { ok: true, url: safeUrl };
    } catch {
      closeWindow();
      return { ok: false, error: "无法加载内置窗口，请点击右侧「浏览器打开」重试。" };
    }
  }

  function resolvePlan(planId) {
    return cachedConfig.plans.find((p) => p.id === planId) ?? cachedConfig.plans[0];
  }

  return {
    close: closeWindow,

    async getState({ refresh = false } = {}) {
      await ensureOrdersLoaded();
      if (refresh) {
        await refreshConfig();
      } else {
        void refreshConfig();
      }
      return {
        ok: true,
        config: cachedConfig,
        orders: [...orders],
      };
    },

    async openBuy({ planId, external = false } = {}) {
      const plan = resolvePlan(planId);
      const targetUrl = validateSafeTopupUrl(plan?.buyUrl || cachedConfig.buyUrl);
      if (!targetUrl) return { ok: false, error: "未配置有效的购卡页面地址。" };

      if (external) {
        await openExternal(targetUrl);
        return { ok: true, openedExternal: true, url: targetUrl };
      }
      return await openIsolatedTopupWindow({
        url: targetUrl,
        title: `购买代充卡密 · ${plan?.title || "ChatGPT 代充"}（支持微信 / 支付宝自动发卡）`,
        kind: "buy",
      });
    },

    async startRedeem({ planId, cdk = "", rawSessionJson = "", external = false, recordOrder = true } = {}) {
      await ensureOrdersLoaded();
      const plan = resolvePlan(planId);
      const targetUrl = validateSafeTopupUrl(plan?.redeemUrl || cachedConfig.redeemUrl);
      if (!targetUrl) return { ok: false, error: "未配置有效的自助激活台地址。" };

      let verifiedEmail = null;
      if (rawSessionJson) {
        const check = parseChatGptSessionJson(rawSessionJson);
        if (!check.ok) {
          return { ok: false, error: check.error || "待充账号 Session 凭证校验未通过。" };
        }
        if (plan?.targetTier === "plus" && !check.session.eligibleForPlus) {
          return {
            ok: false,
            error: `账号 ${check.session.email || ""} 当前仍处于 Plus/Pro 订阅有效期内，无法叠加充值 Plus。`,
          };
        }
        if (plan?.targetTier === "pro" && !check.session.eligibleForPro) {
          return {
            ok: false,
            error: `账号 ${check.session.email || ""} 当前已是 Pro 订阅状态，无需重复充值。`,
          };
        }
        verifiedEmail = check.session.email || check.session.userId || null;
      }

      const cleanCdk = sanitizeText(cdk, 128);
      let createdOrder = null;

      if (recordOrder && (cleanCdk || verifiedEmail)) {
        createdOrder = {
          id: `gpt-${Date.now()}-${randomUUID().slice(0, 6)}`,
          planId: plan.id,
          planTitle: plan.title,
          priceLabel: plan.priceLabel,
          targetTier: plan.targetTier,
          email: verifiedEmail,
          cdkMasked: cleanCdk ? maskCdkCode(cleanCdk) : "自助核销",
          status: "activating",
          createdAt: new Date().toISOString(),
          completedAt: null,
        };
        orders = [createdOrder, ...orders].slice(0, MAX_ORDERS_HISTORY);
        await persistOrders();
      }

      if (external) {
        await openExternal(targetUrl);
        return { ok: true, openedExternal: true, order: createdOrder, orders: [...orders] };
      }

      const winRes = await openIsolatedTopupWindow({
        url: targetUrl,
        title: `自助卡密充值激活台 · ${plan?.title || "ChatGPT 代充"}（粘贴卡密与已识别 Session 即可自动开通）`,
        kind: "redeem",
      });
      if (!winRes.ok) return winRes;
      return { ok: true, order: createdOrder, orders: [...orders] };
    },

    async updateOrder({ orderId, action, clipboardText = "" } = {}) {
      await ensureOrdersLoaded();
      const idx = orders.findIndex((o) => o.id === orderId);
      if (idx < 0) return { ok: false, error: "未找到该代充记录。" };

      if (action === "delete") {
        orders.splice(idx, 1);
        await persistOrders();
        return { ok: true, orders: [...orders] };
      }

      if (action === "complete") {
        orders[idx] = {
          ...orders[idx],
          status: "completed",
          completedAt: new Date().toISOString(),
        };
        await persistOrders();
        return { ok: true, order: orders[idx], orders: [...orders] };
      }

      if (action === "verify_session") {
        const parsed = parseChatGptSessionJson(clipboardText);
        if (!parsed.ok || !parsed.session) {
          return {
            ok: false,
            error: parsed.error || "请先刷新浏览器 chatgpt.com/api/auth/session 并全选复制后再点核验。",
          };
        }
        const order = orders[idx];
        if (order.email && parsed.session.email && order.email.toLowerCase() !== parsed.session.email.toLowerCase()) {
          return {
            ok: false,
            error: `剪贴板中的账号（${parsed.session.email}）与该订单账号（${order.email}）不一致。`,
          };
        }
        const actualPlan = parsed.session.planType;
        const upgraded =
          order.targetTier === "pro"
            ? actualPlan === "pro"
            : actualPlan === "plus" || actualPlan === "pro";

        if (!upgraded) {
          return {
            ok: false,
            notYetActive: true,
            detectedPlan: actualPlan,
            error: `当前检测账号仍为 ${actualPlan.toUpperCase()} 状态（官方账单同步通常需 1~3 分钟，请稍后在浏览器刷新 api/auth/session 再试）。`,
          };
        }

        orders[idx] = {
          ...order,
          email: order.email || parsed.session.email || null,
          status: "completed",
          completedAt: new Date().toISOString(),
        };
        await persistOrders();
        return {
          ok: true,
          verifiedPlan: actualPlan,
          order: orders[idx],
          orders: [...orders],
        };
      }

      return { ok: false, error: "不支持的订单操作。" };
    },
  };
}
