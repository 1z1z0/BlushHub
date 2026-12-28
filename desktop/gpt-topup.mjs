/**
 * gpt-topup.mjs manages BlushHub's built-in ChatGPT Plus / Pro top-up workflow:
 *   1. Loads upstream channel metadata (remotely hot-swappable via
 *      `<origin>/gpt-topup.json` constrained to approved top-up/gateway hosts,
 *      with pinned config revisions to prevent silent plan/URL drift).
 *   2. Opens ephemeral, zero-preload, sandboxed BrowserWindows for purchasing
 *      CDKs and submitting activations (cleared on logout so sessions never
 *      leak across accounts).
 *   3. Persists account/origin-partitioned local top-up order history that
 *      safely masks short and long CDKs and NEVER writes raw `accessToken` or
 *      Session JSON to disk.
 */
import { randomUUID } from "node:crypto";
import { readTextIfExists, writeAtomicFile } from "./app-file.mjs";
import { parseChatGptSessionJson } from "./chatgpt-session.mjs";
import { validateMirrorDownloadUrl } from "./tool-installer.mjs";

const CONFIG_FETCH_TIMEOUT_MS = 4_500;
const MAX_ORDERS_HISTORY = 40;
const APPROVED_TOPUP_HOST_SUFFIXES = [
  "upgpts.com",
  "qfcc99.com",
  "blushapi.com",
];
const APPROVED_CHECKOUT_NAV_SUFFIXES = [
  ...APPROVED_TOPUP_HOST_SUFFIXES,
  "alipay.com",
  "alipaydev.com",
  "alipayobjects.com",
  "weixin.qq.com",
  "wx.qq.com",
  "tenpay.com",
  "stripe.com",
  "paypal.com",
  "unionpay.com",
];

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

function matchesSuffix(hostname, suffix) {
  const h = String(hostname || "").toLowerCase();
  const s = String(suffix || "").toLowerCase();
  return h === s || h.endsWith(`.${s}`);
}

export function validateSafeTopupUrl(rawUrl, { gatewayOrigin = null, allowPaymentProviders = false } = {}) {
  const validated = validateMirrorDownloadUrl(rawUrl);
  if (!validated) return null;
  try {
    const parsed = new URL(validated);
    const suffixes = allowPaymentProviders ? APPROVED_CHECKOUT_NAV_SUFFIXES : APPROVED_TOPUP_HOST_SUFFIXES;
    if (suffixes.some((suffix) => matchesSuffix(parsed.hostname, suffix))) {
      return validated;
    }
    if (gatewayOrigin) {
      const gwHost = new URL(gatewayOrigin).hostname;
      if (gwHost && matchesSuffix(parsed.hostname, gwHost)) {
        return validated;
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function maskCdkCode(rawCode) {
  const clean = String(rawCode || "").trim();
  if (!clean) return "";
  if (clean.length <= 4) return "••••";
  if (clean.length <= 8) return `${clean.slice(0, 2)}••••`;
  if (clean.length <= 12) return `${clean.slice(0, 2)}••••${clean.slice(-2)}`;
  return `${clean.slice(0, 4)}••••${clean.slice(-4)}`;
}

function sanitizeText(val, maxLen = 160) {
  if (typeof val !== "string") return "";
  const trimmed = val.trim();
  return trimmed && trimmed.length <= maxLen && !/[\x00-\x1f\x7f]/.test(trimmed) ? trimmed : "";
}

export function normalizeRemoteTopupConfig(raw, { gatewayOrigin = null } = {}) {
  if (!raw || typeof raw !== "object") return null;
  const src = raw.data && typeof raw.data === "object" ? raw.data : raw;
  const topBuyUrl = validateSafeTopupUrl(src.buyUrl, { gatewayOrigin }) || DEFAULT_GPT_TOPUP_CONFIG.buyUrl;
  const topRedeemUrl = validateSafeTopupUrl(src.redeemUrl, { gatewayOrigin }) || DEFAULT_GPT_TOPUP_CONFIG.redeemUrl;
  const topSupportUrl = validateSafeTopupUrl(src.supportUrl, { gatewayOrigin }) || DEFAULT_GPT_TOPUP_CONFIG.supportUrl;

  if (!Array.isArray(src.plans) || src.plans.length === 0) return null;
  const plans = [];
  for (const item of src.plans.slice(0, 12)) {
    if (!item || typeof item !== "object") continue;
    const id = sanitizeText(item.id, 64);
    const title = sanitizeText(item.title, 80);
    const priceLabel = sanitizeText(item.priceLabel, 32);
    if (!id || !title || !priceLabel) continue;
    const buyUrl = validateSafeTopupUrl(item.buyUrl, { gatewayOrigin }) || topBuyUrl;
    const redeemUrl = validateSafeTopupUrl(item.redeemUrl, { gatewayOrigin }) || topRedeemUrl;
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
  getOwnerKey = () => "default",
  sessionFromPartition = null,
}) {
  let cachedConfig = DEFAULT_GPT_TOPUP_CONFIG;
  let cachedConfigOrigin = "";
  let configRevision = 1;
  let configFetchSeq = 0;
  let ordersByOwner = new Map();
  let legacyUnclaimedOrders = [];
  let loadedFromDisk = false;
  let diskLoadError = null;
  let diskQueue = Promise.resolve();
  let activeWindow = null;
  let activeWindowKind = null;
  let activePartition = null;
  let partitionSeq = 0;
  let sessionGeneration = 0;

  function serializeDisk(fn) {
    const run = diskQueue.then(fn, fn);
    diskQueue = run.catch(() => {});
    return run;
  }

  function currentOwnerKey() {
    const raw = getOwnerKey?.();
    return typeof raw === "string" && raw.trim() ? raw.trim() : "default";
  }

  function syncConfigOrigin() {
    const origin = getGatewayOrigin?.() || "https://blushapi.com";
    if (cachedConfigOrigin && cachedConfigOrigin !== origin) {
      cachedConfig = DEFAULT_GPT_TOPUP_CONFIG;
      configRevision += 1;
      configFetchSeq += 1;
    }
    cachedConfigOrigin = origin;
    return origin;
  }

  function getOwnerOrders(ownerKey = currentOwnerKey()) {
    return ordersByOwner.get(ownerKey) ?? [];
  }

  function isAlive(win) {
    return Boolean(win && (typeof win.isDestroyed !== "function" || !win.isDestroyed()));
  }

  function sanitizeLoadedOrders(list) {
    if (!Array.isArray(list)) return [];
    return list
      .filter((item) => item && typeof item === "object" && typeof item.id === "string" && typeof item.planTitle === "string")
      .slice(0, MAX_ORDERS_HISTORY);
  }

  async function ensureOrdersLoaded() {
    if (loadedFromDisk) return;
    await serializeDisk(async () => {
      if (loadedFromDisk) return;
      loadedFromDisk = true;
      if (!ordersFilePath) return;
      try {
        const raw = await readTextIfExists(ordersFilePath, 2 * 1024 * 1024);
        if (!raw) return;
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.version === 2 && parsed.owners) {
          for (const [owner, list] of Object.entries(parsed.owners)) {
            const clean = sanitizeLoadedOrders(list);
            if (clean.length > 0) ordersByOwner.set(owner, clean);
          }
          if (Array.isArray(parsed.legacyUnclaimed)) {
            legacyUnclaimedOrders = sanitizeLoadedOrders(parsed.legacyUnclaimed);
          }
        } else if (Array.isArray(parsed)) {
          // Preserve legacy flat-array history in an isolated unclaimed archive so upgrades NEVER drop historical orders
          // and NEVER expose them to an unrelated account automatically.
          const clean = sanitizeLoadedOrders(parsed);
          if (clean.length > 0) {
            if (currentOwnerKey() === "default") {
              ordersByOwner.set("default", clean);
            } else {
              legacyUnclaimedOrders = clean;
            }
          }
        } else {
          diskLoadError = new Error("历史代充记录文件格式无法识别，已拒绝覆盖以保护原数据。");
        }
      } catch (err) {
        diskLoadError = err instanceof Error ? err : new Error("无法读取历史代充记录文件，已拒绝覆盖以保护原数据。");
      }
    });
  }

  async function persistOrders() {
    if (!ordersFilePath) return;
    if (diskLoadError) {
      throw new Error(`历史代充记录文件当前不可读，已中止写入以防覆盖原数据：${diskLoadError.message}`);
    }
    await serializeDisk(async () => {
      const ownersObj = {};
      for (const [owner, list] of ordersByOwner.entries()) {
        if (list.length > 0) {
          ownersObj[owner] = list.slice(0, MAX_ORDERS_HISTORY);
        }
      }
      const payload = {
        version: 2,
        owners: ownersObj,
        ...(legacyUnclaimedOrders.length > 0 ? { legacyUnclaimed: legacyUnclaimedOrders } : {}),
      };
      await writeAtomicFile(ordersFilePath, JSON.stringify(payload, null, 2));
    });
  }

  async function refreshConfig() {
    const origin = syncConfigOrigin();
    const mySeq = ++configFetchSeq;
    let remoteUrl = null;
    try {
      remoteUrl = validateMirrorDownloadUrl(new URL("/gpt-topup.json", origin).href);
    } catch {
      remoteUrl = null;
    }

    if (remoteUrl) {
      try {
        const res = await fetcher(remoteUrl, {
          method: "GET",
          redirect: "error",
          headers: { Accept: "application/json", "Cache-Control": "no-cache" },
          signal: AbortSignal.timeout(CONFIG_FETCH_TIMEOUT_MS),
        });
        if (mySeq !== configFetchSeq || cachedConfigOrigin !== origin) return cachedConfig;
        if (res.ok) {
          const json = await res.json();
          if (mySeq !== configFetchSeq || cachedConfigOrigin !== origin) return cachedConfig;
          const normalized = normalizeRemoteTopupConfig(json, { gatewayOrigin: origin });
          if (normalized) {
            const changed = JSON.stringify(normalized) !== JSON.stringify(cachedConfig);
            cachedConfig = normalized;
            if (changed) configRevision += 1;
            return cachedConfig;
          }
        }
      } catch {
        // Remote override optional; seamlessly keep verified built-in upstream config for this origin.
      }
    }
    return cachedConfig;
  }

  function closeWindow({ clearStorage = false, onlyWindow = null } = {}) {
    if (onlyWindow && activeWindow !== onlyWindow) return;
    const prevPartition = activePartition;
    if (isAlive(activeWindow)) {
      try {
        activeWindow.close();
      } catch {}
    }
    activeWindow = null;
    activeWindowKind = null;
    activePartition = null;
    if (clearStorage && prevPartition) {
      try {
        void sessionFromPartition?.(prevPartition)?.clearStorageData?.().catch?.(() => {});
      } catch {}
    }
  }

  async function openIsolatedTopupWindow({ url, title, kind, expectedGen }) {
    const origin = syncConfigOrigin();
    const safeUrl = validateSafeTopupUrl(url, { gatewayOrigin: origin });
    if (!safeUrl) {
      return { ok: false, error: "上游目标页面链接未通过受信任域名与 HTTPS 安全校验。" };
    }

    if (isAlive(activeWindow) && activeWindowKind === kind) {
      const reusedWin = activeWindow;
      try {
        await reusedWin.loadURL(safeUrl);
        if (expectedGen !== undefined && expectedGen !== sessionGeneration) {
          closeWindow({ clearStorage: true, onlyWindow: reusedWin });
          return { ok: false, error: "登录状态已切换，操作已中止。" };
        }
        reusedWin.show?.();
        reusedWin.focus?.();
        return { ok: true, reused: true, url: safeUrl };
      } catch {
        closeWindow({ clearStorage: true, onlyWindow: reusedWin });
        if (expectedGen !== undefined && expectedGen !== sessionGeneration) {
          return { ok: false, error: "登录状态已切换，操作已中止。" };
        }
      }
    } else if (activeWindow) {
      closeWindow({ clearStorage: true });
    }

    const partition = `blushhub-gpt-topup-${++partitionSeq}`;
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
        partition,
      },
    });
    activeWindow = win;
    activeWindowKind = kind;
    activePartition = partition;
    win.setMenuBarVisibility?.(false);

    const wc = win.webContents;
    const winSession = wc?.session ?? null;
    winSession?.setPermissionRequestHandler?.((_webContents, _permission, callback) => callback(false));

    const allowNav = (candidate) =>
      Boolean(validateSafeTopupUrl(candidate, { gatewayOrigin: origin, allowPaymentProviders: kind === "buy" }));

    wc?.setWindowOpenHandler?.(({ url: popupUrl }) => {
      if (allowNav(popupUrl) && isAlive(win)) {
        void win.loadURL(popupUrl).catch(() => {});
      }
      return { action: "deny" };
    });
    wc?.on?.("will-navigate", (event, navUrl) => {
      if (!allowNav(navUrl)) event.preventDefault();
    });
    wc?.on?.("will-redirect", (event, navUrl) => {
      if (!allowNav(navUrl)) event.preventDefault();
    });

    win.on?.("closed", () => {
      if (activeWindow === win) {
        activeWindow = null;
        activeWindowKind = null;
        activePartition = null;
      }
      try {
        void winSession?.clearStorageData?.()?.catch?.(() => {});
      } catch {}
    });

    try {
      await win.loadURL(safeUrl);
      if (expectedGen !== undefined && expectedGen !== sessionGeneration) {
        closeWindow({ clearStorage: true, onlyWindow: win });
        return { ok: false, error: "登录状态已切换，操作已中止。" };
      }
      return { ok: true, url: safeUrl };
    } catch {
      closeWindow({ clearStorage: true, onlyWindow: win });
      return { ok: false, error: "无法加载内置窗口，请点击右侧「浏览器打开」重试。" };
    }
  }

  function resolvePlanStrict(planId) {
    if (typeof planId !== "string" || !planId.trim()) return null;
    return cachedConfig.plans.find((p) => p.id === planId.trim()) ?? null;
  }

  function checkRevision(expectedRevision) {
    if (
      typeof expectedRevision === "number" &&
      Number.isSafeInteger(expectedRevision) &&
      expectedRevision > 0 &&
      expectedRevision !== configRevision
    ) {
      return {
        ok: false,
        staleConfig: true,
        config: cachedConfig,
        configRevision,
        error: "代充套餐与渠道配置刚刚已更新，请重新确认价格与目标页面后再继续。",
      };
    }
    return null;
  }

  return {
    close: () => {
      sessionGeneration += 1;
      closeWindow({ clearStorage: true });
    },
    onSessionChanged: () => {
      sessionGeneration += 1;
      syncConfigOrigin();
      closeWindow({ clearStorage: true });
    },

    async getState({ refresh = false } = {}) {
      syncConfigOrigin();
      await ensureOrdersLoaded();
      if (refresh) {
        await refreshConfig();
      }
      return {
        ok: true,
        config: cachedConfig,
        configRevision,
        orders: [...getOwnerOrders()],
        ...(diskLoadError ? { warning: diskLoadError.message } : {}),
      };
    },

    async openBuy({ planId, external = false, configRevision: expectedRev } = {}) {
      const origin = syncConfigOrigin();
      const expectedGen = sessionGeneration;
      const stale = checkRevision(expectedRev);
      if (stale) return stale;
      const plan = resolvePlanStrict(planId);
      if (!plan) {
        return {
          ok: false,
          staleConfig: true,
          config: cachedConfig,
          configRevision,
          error: "所选代充套餐不存在或已下架，请刷新后重新选择。",
        };
      }
      const targetUrl = validateSafeTopupUrl(plan.buyUrl || cachedConfig.buyUrl, { gatewayOrigin: origin });
      if (!targetUrl) return { ok: false, error: "未配置通过安全校验的购卡页面地址。" };

      if (external) {
        await openExternal(targetUrl);
        return { ok: true, openedExternal: true, url: targetUrl };
      }
      return await openIsolatedTopupWindow({
        url: targetUrl,
        title: `购买代充卡密 · ${plan.title}（${new URL(targetUrl).host}）`,
        kind: "buy",
        expectedGen,
      });
    },

    async startRedeem({
      planId,
      cdk = "",
      rawSessionJson = "",
      external = false,
      recordOrder = true,
      configRevision: expectedRev,
    } = {}) {
      const origin = syncConfigOrigin();
      const capturedOwner = currentOwnerKey();
      const expectedGen = sessionGeneration;
      await ensureOrdersLoaded();
      if (expectedGen !== sessionGeneration || currentOwnerKey() !== capturedOwner) {
        return { ok: false, error: "登录状态已变化，操作已取消。" };
      }
      const stale = checkRevision(expectedRev);
      if (stale) return stale;
      const plan = resolvePlanStrict(planId);
      if (!plan) {
        return {
          ok: false,
          staleConfig: true,
          config: cachedConfig,
          configRevision,
          error: "所选代充套餐不存在或已下架，请刷新后重新选择。",
        };
      }
      const targetUrl = validateSafeTopupUrl(plan.redeemUrl || cachedConfig.redeemUrl, { gatewayOrigin: origin });
      if (!targetUrl) return { ok: false, error: "未配置通过安全校验的自助激活台地址。" };

      let verifiedEmail = null;
      let verifiedUserId = null;
      if (rawSessionJson) {
        const check = parseChatGptSessionJson(rawSessionJson);
        if (!check.ok) {
          return { ok: false, error: check.error || "待充账号 Session 凭证校验未通过。" };
        }
        if (plan.targetTier === "plus" && !check.session.eligibleForPlus) {
          return {
            ok: false,
            error: `账号 ${check.session.email || ""} 当前仍处于 Plus/Pro 订阅有效期内，无法叠加充值 Plus。`,
          };
        }
        if (plan.targetTier === "pro" && !check.session.eligibleForPro) {
          return {
            ok: false,
            error: `账号 ${check.session.email || ""} 当前已是 Pro 订阅状态，无需重复充值。`,
          };
        }
        verifiedEmail = check.session.email || null;
        verifiedUserId = check.session.userId || null;
      }

      if (external) {
        await openExternal(targetUrl);
      } else {
        const winRes = await openIsolatedTopupWindow({
          url: targetUrl,
          title: `自助卡密充值激活台 · ${plan.title}（${new URL(targetUrl).host}）`,
          kind: "redeem",
          expectedGen,
        });
        if (!winRes.ok) return winRes;
      }

      // Guard against account switch during async window/external open so order is NEVER attributed to the new account!
      if (expectedGen !== sessionGeneration || currentOwnerKey() !== capturedOwner) {
        return { ok: false, error: "登录状态已变化，未保存原账号代充记录。" };
      }

      const ownerOrders = [...getOwnerOrders(capturedOwner)];
      const cleanCdk = sanitizeText(cdk, 128);
      let createdOrder = null;

      if (recordOrder && (cleanCdk || verifiedEmail || verifiedUserId)) {
        createdOrder = {
          id: `gpt-${Date.now()}-${randomUUID().slice(0, 6)}`,
          planId: plan.id,
          planTitle: plan.title,
          priceLabel: plan.priceLabel,
          targetTier: plan.targetTier,
          email: verifiedEmail,
          userId: verifiedUserId,
          cdkMasked: cleanCdk ? maskCdkCode(cleanCdk) : "自助核销",
          status: "activating",
          createdAt: new Date().toISOString(),
          completedAt: null,
        };
        const updatedList = [createdOrder, ...ownerOrders].slice(0, MAX_ORDERS_HISTORY);
        ordersByOwner.set(capturedOwner, updatedList);
        await persistOrders();
        return {
          ok: true,
          ...(external ? { openedExternal: true } : {}),
          url: targetUrl,
          order: createdOrder,
          orders: [...updatedList],
        };
      }

      return {
        ok: true,
        ...(external ? { openedExternal: true } : {}),
        url: targetUrl,
        order: null,
        orders: [...ownerOrders],
      };
    },

    async updateOrder({ orderId, action, clipboardText = "" } = {}) {
      await ensureOrdersLoaded();
      const ownerKey = currentOwnerKey();
      const ownerOrders = [...getOwnerOrders(ownerKey)];
      const idx = ownerOrders.findIndex((o) => o.id === orderId);
      if (idx < 0) return { ok: false, error: "未找到当前账号下的该代充记录。" };

      if (action === "delete") {
        ownerOrders.splice(idx, 1);
        ordersByOwner.set(ownerKey, ownerOrders);
        await persistOrders();
        return { ok: true, orders: [...ownerOrders] };
      }

      if (action === "complete") {
        ownerOrders[idx] = {
          ...ownerOrders[idx],
          status: "manual_completed",
          completedAt: new Date().toISOString(),
        };
        ordersByOwner.set(ownerKey, ownerOrders);
        await persistOrders();
        return { ok: true, order: ownerOrders[idx], orders: [...ownerOrders] };
      }

      if (action === "verify_session") {
        const parsed = parseChatGptSessionJson(clipboardText);
        if (!parsed.ok || !parsed.session) {
          return {
            ok: false,
            error: parsed.error || "请先刷新浏览器 chatgpt.com/api/auth/session 并全选复制后再点核验。",
          };
        }
        const order = ownerOrders[idx];
        // Unbound CDK-only records lack a pre-checked account identity and cannot be automatically verified as official fulfillment.
        if (!order.email && !order.userId) {
          return {
            ok: false,
            error: "该记录未绑定预检账号，无法自动核验官方到账归属；确认已开通后请点击「标记完成」。",
          };
        }
        // Strict identity verification: every bound identifier (email and/or userId) MUST be present and match.
        if (order.email) {
          if (!parsed.session.email) {
            return {
              ok: false,
              error: `当前会话缺少邮箱信息，无法核验是否属于订单账号（${order.email}）。`,
            };
          }
          if (order.email.toLowerCase() !== parsed.session.email.toLowerCase()) {
            return {
              ok: false,
              error: `剪贴板中的账号（${parsed.session.email}）与该订单账号（${order.email}）不一致。`,
            };
          }
        }
        if (order.userId) {
          if (!parsed.session.userId) {
            return {
              ok: false,
              error: "当前会话缺少 ChatGPT 用户 ID，无法核验是否属于该订单账号。",
            };
          }
          if (order.userId !== parsed.session.userId) {
            return {
              ok: false,
              error: "剪贴板中的 ChatGPT 账号 ID 与该订单预检账号不一致。",
            };
          }
        }

        // Strict active-entitlement check: an expired Plus/Pro snapshot MUST NOT mark an order completed.
        const upgraded =
          order.targetTier === "pro"
            ? Boolean(parsed.session.hasActivePro)
            : Boolean(parsed.session.hasActivePlus || parsed.session.hasActivePro);

        if (!upgraded) {
          const reasonHint = parsed.session.subscriptionExpired
            ? `检测到历史 ${parsed.session.planType.toUpperCase()} 订阅已过期（${parsed.session.activeUntil}），尚未检测到新的生效订阅。`
            : `当前检测账号仍为 ${parsed.session.planType.toUpperCase()} 状态（官方账单同步通常需 1~3 分钟，请稍后在浏览器刷新 api/auth/session 再试）。`;
          return {
            ok: false,
            notYetActive: true,
            detectedPlan: parsed.session.planType,
            error: reasonHint,
          };
        }

        ownerOrders[idx] = {
          ...order,
          email: order.email || parsed.session.email || null,
          userId: order.userId || parsed.session.userId || null,
          status: "completed",
          completedAt: new Date().toISOString(),
        };
        ordersByOwner.set(ownerKey, ownerOrders);
        await persistOrders();
        return {
          ok: true,
          verifiedPlan: parsed.session.planType,
          order: ownerOrders[idx],
          orders: [...ownerOrders],
        };
      }

      return { ok: false, error: "不支持的订单操作。" };
    },
  };
}
