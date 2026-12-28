/**
 * recharge.mjs implements BlushHub's main-process client for BlushAPI's
 * `/api/v1/desktop/recharge/*` and `/api/v1/payment/*` endpoints (checkout
 * metadata, balance & subscription order creation with Idempotency-Key,
 * sparse-safe status polling/verification, cancellation, and redeem-code).
 */
import { randomUUID } from "node:crypto";

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_PAYMENT_URL_LENGTH = 8_192;
const MAX_PAYMENT_FORM_HTML_LENGTH = 32_768;
const MAX_PAYMENT_FORM_FIELDS = 64;
const MAX_PAYMENT_FORM_FIELD_VALUE_LENGTH = 4_096;
const MAX_QR_DATA_URL_BYTES = 128 * 1024;
const MAX_QR_DATA_URL_LENGTH = Math.ceil((MAX_QR_DATA_URL_BYTES * 4) / 3) + 64;
const MAX_STORED_PAYMENT_TARGETS = 64;
const ALLOWED_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const VALID_ORDER_TYPES = new Set(["balance", "subscription"]);
const PAYABLE_ORDER_STATUSES = new Set(["PENDING"]);
const VALID_PAYMENT_TYPE_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const VALID_ORDER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const DESKTOP_WEB_ONLY_PAYMENT_TYPE_RE = /^(?:stripe|airwallex|infini)(?:$|[_-])/i;
const ZERO_DECIMAL_CURRENCIES = new Set([
  "BIF", "CLP", "DJF", "GNF", "JPY", "KMF", "KRW", "MGA",
  "PYG", "RWF", "VND", "VUV", "XAF", "XOF", "XPF", "ISK", "UGX",
]);
const THREE_DECIMAL_CURRENCIES = new Set(["BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND"]);
const KNOWN_PAYMENT_HOST_SUFFIXES = [
  "alipay.com",
  "alipaydev.com",
  "alipayobjects.com",
  "weixin.qq.com",
  "wx.qq.com",
  "tenpay.com",
  "stripe.com",
  "airwallex.com",
  "paypal.com",
  "unionpay.com",
  "95516.com",
];

const BUSINESS_REASON_MESSAGES = {
  REDEEM_CODE_NOT_FOUND: "兑换码不存在，请检查后重试。",
  REDEEM_CODE_USED: "该兑换码已被使用。",
  REDEEM_CODE_MAX_USED: "该兑换码已达到最大使用次数。",
  REDEEM_CODE_ALREADY_USED: "你已经使用过该兑换码。",
  REDEEM_CODE_LOCKED: "该兑换码正在处理中，请稍后再试。",
  REDEEM_CODE_DISABLED: "该兑换码已停用。",
  REDEEM_CODE_EXPIRED: "该兑换码已过期。",
  REDEEM_RATE_LIMITED: "兑换尝试过于频繁，请稍后再试。",
  REDEEM_PAYMENT_REQUIRED: "该兑换码需要完成有效支付后才能使用。",
  BILLING_INFO_REQUIRED: "该支付方式需要填写账单资料，请前往网页端完成支付。",
  PAYMENT_CREATE_UNCONFIRMED: "订单可能已创建但未收到支付平台确认，正在查询最新状态，请勿重复下单。",
  INVALID_AMOUNT: "充值金额格式或小数位数不符合当前币种要求。",
  INVALID_STATUS: "当前订单状态已变化，无法执行该操作，正在刷新状态。",
  PAYMENT_STATUS_UNAVAILABLE: "暂时无法确认订单状态，请稍后重试。",
  ORDER_NOT_FOUND: "未找到该订单。",
  NOT_FOUND: "未找到对应记录，请刷新后重试。",
  FORBIDDEN: "无权操作该订单。",
  PAYMENT_DISABLED: "当前站点未开启在线支付。",
  INSUFFICIENT_BALANCE: "账户余额不足。",
};

function optionalText(value, maxLength = 256) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= maxLength && !/[\x00-\x1f\x7f]/.test(trimmed) ? trimmed : null;
}

function optionalNumber(value, { allowNegative = false } = {}) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return allowNegative || value >= 0 ? value : null;
}

function optionalPositiveMax(value) {
  const num = optionalNumber(value);
  return num !== null && num > 0 ? num : null;
}

function optionalIsoDate(value) {
  const text = optionalText(value, 64);
  return text && Number.isFinite(Date.parse(text)) ? text : null;
}

function isLoopbackOrigin(origin) {
  if (!origin) return false;
  try {
    const parsed = new URL(origin);
    return parsed.protocol === "http:" && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost");
  } catch {
    return false;
  }
}

function isPrivateOrReservedHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || !host.includes(".")) return true;
  if (host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".localhost")) return true;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
    const [a, b] = host.split(".").map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
  }
  if (host.includes(":")) return true;
  return false;
}

function matchesDomainSuffix(hostname, suffix) {
  const h = hostname.toLowerCase();
  const s = suffix.toLowerCase();
  return h === s || h.endsWith(`.${s}`);
}

export function currencyMaxFractionDigits(currency = "CNY") {
  const upper = String(currency || "CNY").trim().toUpperCase();
  if (ZERO_DECIMAL_CURRENCIES.has(upper)) return 0;
  if (THREE_DECIMAL_CURRENCIES.has(upper)) return 3;
  return 2;
}

export function isValidCurrencyAmount(amount, currency = "CNY") {
  const raw = typeof amount === "string"
    ? amount.trim()
    : typeof amount === "number" && Number.isFinite(amount)
      ? String(amount)
      : "";
  if (!raw || /[eE]/.test(raw)) return false;
  const digits = currencyMaxFractionDigits(currency);
  const pattern = digits === 0 ? /^\d+$/ : new RegExp(`^\\d+(?:\\.\\d{1,${digits}})?$`);
  if (!pattern.test(raw)) return false;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0;
}

export function isDesktopSupportedPaymentType(type) {
  return typeof type === "string" && type.length > 0 && !DESKTOP_WEB_ONLY_PAYMENT_TYPE_RE.test(type);
}

export function validateSafePaymentUrl(
  rawUrl,
  { allowLoopbackHttp = false, gatewayOrigin = null, restrictToTrustedHosts = false } = {},
) {
  const trimmed = optionalText(rawUrl, MAX_PAYMENT_URL_LENGTH);
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) return null;
    const isLoopbackHost = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]";
    if (parsed.protocol === "http:") {
      return allowLoopbackHttp && isLoopbackHost ? parsed.href : null;
    }
    if (parsed.protocol !== "https:") return null;
    if (isLoopbackHost) return allowLoopbackHttp ? parsed.href : null;
    if (parsed.port && parsed.port !== "443") return null;
    if (isPrivateOrReservedHost(parsed.hostname)) return null;
    if (restrictToTrustedHosts && gatewayOrigin) {
      const gatewayHost = new URL(gatewayOrigin).hostname;
      const trustedByGateway = matchesDomainSuffix(parsed.hostname, gatewayHost);
      const trustedByProvider = KNOWN_PAYMENT_HOST_SUFFIXES.some((suffix) => matchesDomainSuffix(parsed.hostname, suffix));
      if (!trustedByGateway && !trustedByProvider) return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

function decodeHtmlEntities(text) {
  return text
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&");
}

function readHtmlAttr(tag, attrName) {
  const pattern = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + "`" + `]+))`, "i");
  const match = pattern.exec(tag);
  if (!match) return null;
  return decodeHtmlEntities(match[1] ?? match[2] ?? match[3] ?? "");
}

export function parseSafePaymentForm(rawHtml, { allowLoopbackHttp = false, gatewayOrigin = null } = {}) {
  if (typeof rawHtml !== "string") return null;
  const trimmed = rawHtml.trim();
  if (!trimmed || trimmed.length > MAX_PAYMENT_FORM_HTML_LENGTH) return null;
  const formMatch = /<form\b[^>]*>/i.exec(trimmed);
  if (!formMatch) return null;
  const rawAction = readHtmlAttr(formMatch[0], "action");
  const safeUrl = validateSafePaymentUrl(rawAction, { allowLoopbackHttp, gatewayOrigin });
  if (!safeUrl) return null;
  const rawMethod = (readHtmlAttr(formMatch[0], "method") ?? "POST").trim().toUpperCase();
  const method = rawMethod === "GET" ? "GET" : "POST";
  const fields = [];
  const inputRe = /<input\b[^>]*>/gi;
  let match;
  while ((match = inputRe.exec(trimmed)) !== null) {
    if (fields.length >= MAX_PAYMENT_FORM_FIELDS) break;
    const tag = match[0];
    const type = (readHtmlAttr(tag, "type") ?? "hidden").trim().toLowerCase();
    if (type === "submit" || type === "button" || type === "reset" || type === "image") continue;
    const name = readHtmlAttr(tag, "name");
    if (!name || name.length > 128 || /[\x00-\x1f\x7f]/.test(name)) continue;
    const value = readHtmlAttr(tag, "value") ?? "";
    if (value.length > MAX_PAYMENT_FORM_FIELD_VALUE_LENGTH || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) continue;
    fields.push({ name, value });
  }
  return { kind: "form", url: safeUrl, method, fields };
}

function firstOwnValue(data, keys) {
  for (const key of keys) {
    if (Object.hasOwn(data, key) && data[key] !== undefined && data[key] !== null && data[key] !== "") {
      return { found: true, value: data[key] };
    }
  }
  for (const key of keys) {
    if (Object.hasOwn(data, key)) return { found: true, value: data[key] };
  }
  return { found: false, value: undefined };
}

export function validateSafeQrCode(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return null;
  if (/^data:/i.test(trimmed)) {
    if (trimmed.length > MAX_QR_DATA_URL_LENGTH) return null;
    const match = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=]+)$/i.exec(trimmed);
    if (!match) return null;
    const mime = match[1].toLowerCase() === "image/jpg" ? "image/jpeg" : match[1].toLowerCase();
    if (!ALLOWED_IMAGE_MIMES.has(mime)) return null;
    return Buffer.byteLength(match[2], "base64") <= MAX_QR_DATA_URL_BYTES
      ? `data:${mime};base64,${match[2]}`
      : null;
  }
  // Enforce UTF-8 byte length <= 2048 so QR encoder never overflows on multi-byte Unicode text.
  return Buffer.byteLength(trimmed, "utf8") <= 2048 ? trimmed : null;
}

function normalizePaymentMethod(item, fallbackKey = null) {
  if (typeof item === "string") {
    const type = optionalText(item, 64);
    return type
      ? {
          type,
          name: type,
          enabled: true,
          desktopSupported: isDesktopSupportedPaymentType(type),
          feeRate: null,
          feeFixed: 0,
          minAmount: null,
          maxAmount: null,
          currency: null,
        }
      : null;
  }
  if (!item || typeof item !== "object") return null;
  const type = optionalText(item.payment_type ?? item.paymentType ?? item.type ?? item.id ?? item.code ?? fallbackKey, 64);
  if (!type) return null;
  return {
    type,
    name: optionalText(item.display_name ?? item.displayName ?? item.name ?? item.label ?? item.title, 64) ?? type,
    enabled: item.enabled !== false && item.disabled !== true,
    desktopSupported: isDesktopSupportedPaymentType(type),
    feeRate: optionalNumber(item.fee_rate ?? item.feeRate),
    feeFixed: optionalNumber(item.fee_fixed ?? item.feeFixed) ?? 0,
    minAmount: optionalPositiveMax(item.single_min ?? item.singleMin ?? item.min_amount ?? item.minAmount),
    maxAmount: optionalPositiveMax(item.single_max ?? item.singleMax ?? item.max_amount ?? item.maxAmount),
    currency: optionalText(item.currency, 16),
  };
}

function normalizePlan(item) {
  if (!item || typeof item !== "object") return null;
  const id = Number.isSafeInteger(item.id) && item.id > 0 ? item.id : null;
  const name = optionalText(item.name ?? item.plan_name ?? item.title, 128);
  if (!id || !name) return null;
  return {
    id,
    name,
    description: optionalText(item.description ?? item.desc, 512),
    price: optionalNumber(item.price ?? item.amount),
    priceUsd: optionalNumber(item.price_usd ?? item.priceUsd),
    priceCny: optionalNumber(item.price_cny ?? item.priceCny),
    currency: optionalText(item.currency, 16),
    validityDays: optionalNumber(item.validity_days ?? item.validityDays ?? item.duration_days ?? item.durationDays),
    validityUnit: optionalText(item.validity_unit ?? item.validityUnit, 32) ?? "days",
  };
}

function normalizeCheckoutInfo(data, { allowLoopbackHttp = false, gatewayOrigin = null } = {}) {
  if (!data || typeof data !== "object") return null;
  let methods = [];
  if (Array.isArray(data.methods)) {
    methods = data.methods.map((item) => normalizePaymentMethod(item)).filter((m) => m && m.enabled).slice(0, 24);
  } else if (data.methods && typeof data.methods === "object") {
    methods = Object.entries(data.methods)
      .map(([key, item]) => normalizePaymentMethod(item, key))
      .filter((m) => m && m.enabled)
      .slice(0, 24);
  }
  const plans = Array.isArray(data.plans) ? data.plans.map(normalizePlan).filter(Boolean).slice(0, 48) : [];
  const methodFees = {};
  if (data.method_fees && typeof data.method_fees === "object" && !Array.isArray(data.method_fees)) {
    for (const [key, val] of Object.entries(data.method_fees)) {
      const k = optionalText(key, 64);
      const rate = optionalNumber(val);
      if (k && rate !== null) methodFees[k] = rate;
    }
  }
  const exchangeRates = {};
  if (data.exchange_rates && typeof data.exchange_rates === "object" && !Array.isArray(data.exchange_rates)) {
    for (const [key, val] of Object.entries(data.exchange_rates)) {
      const k = optionalText(key, 16);
      const rate = optionalNumber(val);
      if (k && rate !== null && rate > 0) exchangeRates[k] = rate;
    }
  }
  return {
    methods,
    plans,
    minAmount: optionalNumber(data.min_amount ?? data.global_min),
    maxAmount: optionalPositiveMax(data.max_amount ?? data.global_max),
    baseCurrency: optionalText(data.base_currency, 16) ?? "CNY",
    exchangeRates,
    balanceDisabled: Boolean(data.balance_disabled),
    balanceRechargeMultiplier: optionalNumber(
      data.balance_recharge_multiplier ?? data.user_balance_recharge_multiplier ?? data.default_balance_recharge_multiplier,
    ),
    rechargeFeeRate: optionalNumber(data.recharge_fee_rate) ?? 0,
    methodFees,
    helpText: optionalText(data.help_text, 1024),
    helpImageUrl: validateSafePaymentUrl(data.help_image_url, {
      allowLoopbackHttp,
      gatewayOrigin,
      restrictToTrustedHosts: true,
    }),
  };
}

function normalizeOrder(data, { allowLoopbackHttp = false, gatewayOrigin = null, isStatusPoll = false } = {}) {
  if (!data || typeof data !== "object") return null;
  const rawId = data.order_id ?? data.id;
  const orderId = Number.isSafeInteger(rawId) && rawId > 0 ? String(rawId) : optionalText(String(rawId ?? ""), 64);
  const outTradeNoField = firstOwnValue(data, ["out_trade_no", "outTradeNo"]);
  const outTradeNo = outTradeNoField.found ? optionalText(outTradeNoField.value, 128) : null;
  if (!orderId && !outTradeNo) return null;

  const clientSecretField = firstOwnValue(data, ["client_secret", "clientSecret"]);
  const jsapiField = firstOwnValue(data, ["jsapi", "jsapi_payload", "jsapiPayload"]);
  const hasWebOnlyPayload = Boolean(clientSecretField.value || jsapiField.value);
  const payUrlField = firstOwnValue(data, [
    "pay_url", "payUrl", "payment_url", "paymentUrl", "checkout_url", "checkoutUrl",
    ...(hasWebOnlyPayload ? [] : ["invoice_url", "invoiceUrl"]),
  ]);
  const formHtmlField = firstOwnValue(data, ["form_html", "formHtml", "pay_form", "payForm", "html_form", "htmlForm"]);
  const qrCodeField = firstOwnValue(data, ["qr_code", "qrCode", "qrcode", "code_url", "codeUrl", "qr_url", "qrUrl"]);

  const hasPayTargetInput = payUrlField.found || formHtmlField.found || clientSecretField.found || jsapiField.found;
  let payTarget = null;
  if (payUrlField.found && typeof payUrlField.value === "string") {
    const validatedUrl = validateSafePaymentUrl(payUrlField.value, { allowLoopbackHttp, gatewayOrigin });
    if (validatedUrl) {
      payTarget = { kind: "url", url: validatedUrl };
    } else if (/<form\b/i.test(payUrlField.value)) {
      payTarget = parseSafePaymentForm(payUrlField.value, { allowLoopbackHttp, gatewayOrigin });
    }
  }
  if (!payTarget && formHtmlField.found && typeof formHtmlField.value === "string") {
    payTarget = parseSafePaymentForm(formHtmlField.value, { allowLoopbackHttp, gatewayOrigin });
  }
  const webOnly = !payTarget && hasWebOnlyPayload;
  const payUrl = payTarget?.kind === "url" ? payTarget.url : null;
  const qrCode = qrCodeField.found ? validateSafeQrCode(qrCodeField.value) : null;

  const orderTypeField = firstOwnValue(data, ["order_type", "orderType"]);
  const planIdField = firstOwnValue(data, ["plan_id", "planId"]);
  const planNameField = firstOwnValue(data, ["plan_name", "planName"]);
  const amountField = firstOwnValue(data, ["amount"]);
  const payAmountField = firstOwnValue(data, ["pay_amount", "payAmount"]);
  const feeAmountField = firstOwnValue(data, ["fee_amount", "feeAmount"]);
  const currencyField = firstOwnValue(data, ["currency"]);
  const statusField = firstOwnValue(data, ["status"]);
  const resultTypeField = firstOwnValue(data, ["result_type", "resultType"]);
  const paymentTypeField = firstOwnValue(data, ["payment_type", "paymentType"]);
  const expiresAtField = firstOwnValue(data, ["expires_at", "expiresAt"]);
  const createdAtField = firstOwnValue(data, ["created_at", "createdAt"]);
  const paidAtField = firstOwnValue(data, ["paid_at", "paidAt"]);

  const normalized = {
    orderId: orderId ?? outTradeNo,
    status: (optionalText(statusField.value, 32) ?? "PENDING").toUpperCase(),
  };

  // For full order responses populate defaults; for sparse status polls only populate fields actually returned.
  if (!isStatusPoll || outTradeNoField.found) {
    normalized.outTradeNo = outTradeNo;
  }
  if (!isStatusPoll || orderTypeField.found) {
    normalized.orderType = optionalText(orderTypeField.value, 32) ?? (isStatusPoll ? undefined : "balance");
  }
  if (!isStatusPoll || planIdField.found) {
    normalized.planId = Number.isSafeInteger(planIdField.value) ? planIdField.value : null;
  }
  if (!isStatusPoll || planNameField.found) {
    normalized.planName = optionalText(planNameField.value, 128);
  }
  if (!isStatusPoll || amountField.found) {
    normalized.amount = optionalNumber(amountField.value);
  }
  if (!isStatusPoll || payAmountField.found) {
    normalized.payAmount = optionalNumber(payAmountField.value);
  }
  if (!isStatusPoll || feeAmountField.found) {
    normalized.feeAmount = optionalNumber(feeAmountField.value);
  }
  if (!isStatusPoll || currencyField.found) {
    normalized.currency = optionalText(currencyField.value, 16) ?? (isStatusPoll ? undefined : "CNY");
  }
  if (!isStatusPoll || resultTypeField.found) {
    normalized.resultType = optionalText(resultTypeField.value, 32);
  }
  if (!isStatusPoll || paymentTypeField.found) {
    normalized.paymentType = optionalText(paymentTypeField.value, 64);
  }
  if (!isStatusPoll || expiresAtField.found) {
    normalized.expiresAt = optionalIsoDate(expiresAtField.value);
  }
  if (!isStatusPoll || createdAtField.found) {
    normalized.createdAt = optionalIsoDate(createdAtField.value);
  }
  if (!isStatusPoll || paidAtField.found) {
    normalized.paidAt = optionalIsoDate(paidAtField.value);
  }

  if (!isStatusPoll || hasPayTargetInput) {
    normalized.payUrl = payUrl;
    normalized.hasExternalPayment = Boolean(payUrl);
    normalized.hasPaymentWindow = Boolean(payTarget);
    normalized.webOnly = webOnly;
    if (payTarget) normalized._payTarget = payTarget;
  }
  if (!isStatusPoll || qrCodeField.found) {
    normalized.qrCode = qrCode;
  }
  return normalized;
}

function mergeOrderSnapshot(previous, incoming) {
  if (!previous) return incoming;
  const merged = { ...previous };
  for (const [key, val] of Object.entries(incoming)) {
    if (val !== undefined) {
      merged[key] = val;
    }
  }
  return merged;
}

function stripInternalOrderFields(order) {
  if (!order || !Object.hasOwn(order, "_payTarget")) return order;
  const { _payTarget: _ignored, ...publicOrder } = order;
  return publicOrder;
}

function normalizeRedeemRecord(data) {
  if (!data || typeof data !== "object") return null;
  return {
    id: Number.isSafeInteger(data.id) ? data.id : optionalText(String(data.id ?? ""), 64),
    code: optionalText(data.code, 128),
    type: optionalText(data.type, 32),
    value: optionalNumber(data.value, { allowNegative: true }),
    status: optionalText(data.status, 32),
    name: optionalText(data.name, 128),
    notes: optionalText(data.notes, 256),
    groupName: optionalText(data.group_name ?? data.groupName ?? data.group?.name, 128),
    validityDays: optionalNumber(data.validity_days ?? data.validityDays),
    validityUnit: optionalText(data.validity_unit ?? data.validityUnit, 32),
    usedAt: optionalIsoDate(data.used_at ?? data.usedAt ?? data.created_at),
  };
}

function extractPaginatedList(data, itemNormalizer) {
  const rawItems = Array.isArray(data)
    ? data
    : Array.isArray(data?.items)
      ? data.items
      : Array.isArray(data?.orders)
        ? data.orders
        : Array.isArray(data?.list)
          ? data.list
          : Array.isArray(data?.records)
            ? data.records
            : [];
  const items = rawItems.map(itemNormalizer).filter(Boolean);
  return {
    items,
    total: optionalNumber(data?.total) ?? items.length,
    page: optionalNumber(data?.page) ?? 1,
    pageSize: optionalNumber(data?.page_size ?? data?.pageSize) ?? items.length,
  };
}

export async function getBalanceUnit(origin, fetcher = globalThis.fetch) {
  try {
    const response = await fetcher(new URL("/api/v1/settings/public", origin), {
      credentials: "omit", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return null;
    const json = await response.json();
    if (json?.code !== 0) return null;
    const symbol = optionalText(json.data?.balance_unit_symbol, 32);
    const name = optionalText(json.data?.balance_unit_name, 64);
    return symbol ? { symbol, name: name || "代币" } : null;
  } catch {
    return null;
  }
}

export function createRechargeClient({ getGateway, revalidateAuth, fetcher = globalThis.fetch }) {
  const orderPaymentTargets = new Map();
  const orderSnapshots = new Map();
  const tradeNoToOrderId = new Map();
  let lastSessionKey = null;
  let sessionGeneration = 0;

  function resolveSession() {
    const gateway = getGateway?.();
    if (!gateway?.apiKey || !gateway?.baseUrl) {
      if (lastSessionKey !== null) {
        orderPaymentTargets.clear();
        orderSnapshots.clear();
        tradeNoToOrderId.clear();
        lastSessionKey = null;
        sessionGeneration += 1;
      }
      return null;
    }
    const origin = gateway.origin ?? new URL(gateway.baseUrl).origin;
    // Key by stable session ownership (origin + accountId/sessionGeneration) so web_jwt access-token rotation does NOT wipe active order targets!
    const stableOwner =
      gateway.sessionGeneration !== undefined
        ? `gen:${gateway.sessionGeneration}`
        : gateway.accountId
          ? `acct:${gateway.accountId}`
          : `key:${gateway.apiKey}`;
    const nextSessionKey = `${origin}\0${stableOwner}`;
    if (lastSessionKey !== nextSessionKey) {
      orderPaymentTargets.clear();
      orderSnapshots.clear();
      tradeNoToOrderId.clear();
      lastSessionKey = nextSessionKey;
      sessionGeneration += 1;
    }
    return {
      origin,
      credentialKind: gateway.credentialKind || "desktop_api_key",
      apiKey: gateway.apiKey,
      sessionKey: nextSessionKey,
      generation: sessionGeneration,
      capabilities: gateway.capabilities ?? null,
      allowLoopbackHttp: isLoopbackOrigin(origin),
    };
  }

  function isSameSession(expected) {
    const current = resolveSession();
    return Boolean(
      current &&
        current.sessionKey === expected.sessionKey &&
        current.origin === expected.origin &&
        current.generation === expected.generation,
    );
  }

  function isOrderExpired(expiresAt) {
    return Boolean(expiresAt && Date.parse(expiresAt) <= Date.now());
  }

  function rememberOrderSnapshot(session, order) {
    if (!order?.orderId || !isSameSession(session)) return order;
    const prev = orderSnapshots.get(order.orderId);
    const merged = mergeOrderSnapshot(prev, order);
    if (orderSnapshots.size >= MAX_STORED_PAYMENT_TARGETS && !orderSnapshots.has(order.orderId)) {
      const oldestKey = orderSnapshots.keys().next().value;
      if (oldestKey !== undefined) orderSnapshots.delete(oldestKey);
    }
    orderSnapshots.set(order.orderId, stripInternalOrderFields(merged));
    if (typeof merged.outTradeNo === "string" && merged.outTradeNo.trim()) {
      tradeNoToOrderId.set(merged.outTradeNo.trim(), merged.orderId);
    }
    return merged;
  }

  function syncOrderPaymentTarget(session, order) {
    if (!order?.orderId || !isSameSession(session)) return;
    if (!PAYABLE_ORDER_STATUSES.has(order.status) || isOrderExpired(order.expiresAt)) {
      orderPaymentTargets.delete(order.orderId);
      return;
    }
    const target = order._payTarget;
    if (!target) {
      if (order.hasPaymentWindow === false) {
        orderPaymentTargets.delete(order.orderId);
      }
      return;
    }
    if (orderPaymentTargets.size >= MAX_STORED_PAYMENT_TARGETS && !orderPaymentTargets.has(order.orderId)) {
      const oldestKey = orderPaymentTargets.keys().next().value;
      if (oldestKey !== undefined) orderPaymentTargets.delete(oldestKey);
    }
    orderPaymentTargets.set(order.orderId, {
      sessionKey: session.sessionKey,
      origin: session.origin,
      allowLoopbackHttp: session.allowLoopbackHttp,
      kind: target.kind,
      url: target.url,
      ...(target.kind === "form" ? { method: target.method, fields: target.fields } : {}),
      expiresAt: order.expiresAt ?? null,
    });
  }

  function resolveEndpointPath(session, path, method) {
    if (session.credentialKind === "web_jwt") {
      if (path === "info") return "/api/v1/payment/checkout-info";
      if (path === "orders" && method === "GET") return "/api/v1/payment/orders/my";
      if (path === "orders" && method === "POST") return "/api/v1/payment/orders";
      if (path === "orders/verify") return "/api/v1/payment/orders/verify";
      if (path.startsWith("orders/")) return `/api/v1/payment/${path}`;
      if (path === "redeem") return "/api/v1/redeem";
      if (path === "redeem/history") return "/api/v1/redeem/history";
    }
    return `/api/v1/desktop/recharge/${path}`;
  }

  async function requestJson(path, { method = "GET", body, query, extraHeaders, isInfoProbe = false, allowWhenRechargeDisabled = false } = {}) {
    const session = resolveSession();
    if (!session) return { ok: false, code: "NOT_SIGNED_IN", error: "请先登录 BlushHub。" };
    if (
      !isInfoProbe &&
      !allowWhenRechargeDisabled &&
      session.credentialKind !== "web_jwt" &&
      session.capabilities?.desktopRecharge === false
    ) {
      return { ok: false, status: 404, code: "NOT_SUPPORTED", error: "当前站点暂未开通桌面端内置充值。" };
    }
    const url = new URL(resolveEndpointPath(session, path, method), session.origin);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
      }
    }
    const headers = { Authorization: `Bearer ${session.apiKey}`, ...extraHeaders };
    const init = {
      method,
      headers,
      cache: "no-store",
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    let response;
    try {
      response = await fetcher(url, init);
    } catch {
      return { ok: false, code: "NETWORK_ERROR", error: "无法连接到充值服务，请检查网络后重试。" };
    }
    if (!isSameSession(session)) {
      void response.body?.cancel?.().catch(() => {});
      return { ok: false, code: "SESSION_CHANGED", error: "登录状态已变化，请重试。" };
    }
    if (response.status === 401) {
      void Promise.resolve().then(() => revalidateAuth?.()).catch(() => {});
      return { ok: false, status: 401, code: "UNAUTHORIZED", error: "登录凭证已失效，请重新登录。" };
    }
    const parsed = await response.json().catch(() => null);
    if (!isSameSession(session)) {
      return { ok: false, code: "SESSION_CHANGED", error: "登录状态已变化，请重试。" };
    }
    const reason = optionalText(parsed?.reason ?? parsed?.error?.reason ?? parsed?.error?.code, 64);
    if (response.status === 404 && isInfoProbe) {
      return { ok: false, status: 404, code: "NOT_SUPPORTED", error: "当前站点暂未开通桌面端内置充值。" };
    }
    if (!response.ok || parsed?.code !== 0) {
      const mapped = reason === "NOT_FOUND" && path.startsWith("orders")
        ? BUSINESS_REASON_MESSAGES.ORDER_NOT_FOUND
        : reason && Object.hasOwn(BUSINESS_REASON_MESSAGES, reason)
          ? BUSINESS_REASON_MESSAGES[reason]
          : null;
      const serverMsg = optionalText(parsed?.message ?? parsed?.error?.message, 256);
      const rawMetadata = parsed?.metadata ?? parsed?.error?.metadata;
      const metadata = rawMetadata && typeof rawMetadata === "object" && !Array.isArray(rawMetadata) ? rawMetadata : null;
      return {
        ok: false,
        status: response.status,
        code: reason || "API_ERROR",
        reason,
        ...(metadata ? { metadata } : {}),
        error: mapped || serverMsg || `请求失败（HTTP ${response.status}），请稍后重试。`,
      };
    }
    return { ok: true, session, data: parsed.data, message: optionalText(parsed.message, 256) };
  }

  return {
    clear() {
      orderPaymentTargets.clear();
      orderSnapshots.clear();
      tradeNoToOrderId.clear();
      lastSessionKey = null;
      sessionGeneration += 1;
    },

    getOrderPaymentTarget(orderId) {
      const session = resolveSession();
      const normalizedId = optionalText(String(orderId ?? ""), 64);
      if (!session || !normalizedId) return null;
      const entry = orderPaymentTargets.get(normalizedId);
      if (!entry || entry.sessionKey !== session.sessionKey || entry.origin !== session.origin) return null;
      if (isOrderExpired(entry.expiresAt)) {
        orderPaymentTargets.delete(normalizedId);
        return null;
      }
      const validated = validateSafePaymentUrl(entry.url, {
        allowLoopbackHttp: entry.allowLoopbackHttp,
        gatewayOrigin: entry.origin,
      });
      if (!validated) return null;
      return {
        orderId: normalizedId,
        kind: entry.kind,
        url: validated,
        ...(entry.kind === "form" ? { method: entry.method, fields: entry.fields } : {}),
        allowLoopbackHttp: entry.allowLoopbackHttp,
        gatewayOrigin: entry.origin,
        expiresAt: entry.expiresAt,
      };
    },

    getOrderPaymentUrl(orderId) {
      const target = this.getOrderPaymentTarget(orderId);
      return target && target.kind === "url" ? target.url : null;
    },

    async getInfo() {
      const session = resolveSession();
      if (!session) return { ok: false, code: "NOT_SIGNED_IN", error: "请先登录 BlushHub。" };
      if (session.capabilities?.desktopRecharge === false) {
        return { ok: true, supported: false, info: null };
      }
      const res = await requestJson("info", { isInfoProbe: true });
      if (!res.ok) {
        if (res.code === "NOT_SUPPORTED") return { ok: true, supported: false, info: null };
        return res;
      }
      const info = normalizeCheckoutInfo(res.data, {
        allowLoopbackHttp: res.session.allowLoopbackHttp,
        gatewayOrigin: res.session.origin,
      });
      if (!info) return { ok: false, code: "INVALID_RESPONSE", error: "充值配置数据格式无效。" };
      return { ok: true, supported: true, info };
    },

    async createOrder(payload = {}) {
      if (!payload || typeof payload !== "object") return { ok: false, error: "充值参数无效。" };
      const paymentType = optionalText(payload.paymentType ?? payload.payment_type, 64);
      if (!paymentType || !VALID_PAYMENT_TYPE_RE.test(paymentType)) {
        return { ok: false, error: "请选择有效的支付方式。" };
      }
      if (!isDesktopSupportedPaymentType(paymentType)) {
        return { ok: false, code: "PAYMENT_METHOD_WEB_ONLY", error: "该支付方式需在网页端完成付款，请前往网站充值。" };
      }
      const orderType = optionalText(payload.orderType ?? payload.order_type, 32) ?? "balance";
      if (!VALID_ORDER_TYPES.has(orderType)) {
        return { ok: false, error: "不支持的充值类型。" };
      }
      const body = { payment_type: paymentType, order_type: orderType };
      if (orderType === "subscription") {
        const planId = Number(payload.planId ?? payload.plan_id);
        if (!Number.isSafeInteger(planId) || planId <= 0) return { ok: false, error: "请选择有效的订阅套餐。" };
        body.plan_id = planId;
      } else {
        const rawAmount = payload.amount;
        const amount = Number(rawAmount);
        const currency = optionalText(payload.currency, 16) ?? "CNY";
        if (!Number.isFinite(amount) || amount <= 0) return { ok: false, error: "请输入大于 0 的充值金额。" };
        if (!isValidCurrencyAmount(rawAmount, currency)) {
          return { ok: false, code: "INVALID_AMOUNT", error: BUSINESS_REASON_MESSAGES.INVALID_AMOUNT };
        }
        body.amount = amount;
      }
      const idempotencyKey = optionalText(payload.idempotencyKey, 64) ?? `blushhub-${randomUUID()}`;
      const res = await requestJson("orders", {
        method: "POST",
        body,
        extraHeaders: { "Idempotency-Key": idempotencyKey },
      });
      if (!res.ok) return res;
      const order = normalizeOrder(res.data, {
        allowLoopbackHttp: res.session.allowLoopbackHttp,
        gatewayOrigin: res.session.origin,
        isStatusPoll: false,
      });
      if (!order) return { ok: false, code: "INVALID_RESPONSE", error: "站点返回的订单数据不完整。" };
      syncOrderPaymentTarget(res.session, order);
      const merged = rememberOrderSnapshot(res.session, order);
      return { ok: true, order: stripInternalOrderFields(merged) };
    },

    async listOrders(params = {}) {
      const page = Number.isSafeInteger(params?.page) && params.page > 0 ? params.page : 1;
      const pageSize = Number.isSafeInteger(params?.pageSize) && params.pageSize > 0 && params.pageSize <= 50 ? params.pageSize : 10;
      const res = await requestJson("orders", { query: { page, page_size: pageSize } });
      if (!res.ok) return res;
      // Treat list items as sparse so summary rows lacking pay_url/amount/tradeNo NEVER erase active checkout targets or rich snapshots!
      const list = extractPaginatedList(res.data, (item) =>
        normalizeOrder(item, {
          allowLoopbackHttp: res.session.allowLoopbackHttp,
          gatewayOrigin: res.session.origin,
          isStatusPoll: true,
        }),
      );
      const mergedItems = list.items.map((order) => {
        const merged = rememberOrderSnapshot(res.session, order);
        syncOrderPaymentTarget(res.session, merged);
        return stripInternalOrderFields(merged);
      });
      return { ok: true, ...list, items: mergedItems };
    },

    async getOrder(orderId) {
      const normalizedId = optionalText(String(orderId ?? ""), 64);
      if (!normalizedId || !VALID_ORDER_ID_RE.test(normalizedId)) return { ok: false, error: "订单编号无效。" };
      const res = await requestJson(`orders/${encodeURIComponent(normalizedId)}`);
      if (!res.ok) return res;
      const order = normalizeOrder(res.data, {
        allowLoopbackHttp: res.session.allowLoopbackHttp,
        gatewayOrigin: res.session.origin,
        isStatusPoll: true,
      });
      if (!order) return { ok: false, code: "INVALID_RESPONSE", error: "站点返回的订单状态不完整。" };
      // Preserve canonical requested orderId when server omits order_id.
      if (!res.data?.order_id && !res.data?.id) order.orderId = normalizedId;
      const merged = rememberOrderSnapshot(res.session, order);
      syncOrderPaymentTarget(res.session, merged);
      return { ok: true, order: stripInternalOrderFields(merged) };
    },

    async verifyOrder(outTradeNo) {
      const tradeNo = optionalText(outTradeNo, 128);
      if (!tradeNo) return { ok: false, error: "缺少交易单号。" };
      const res = await requestJson("orders/verify", { method: "POST", body: { out_trade_no: tradeNo } });
      if (!res.ok) return res;
      const order = normalizeOrder(res.data, {
        allowLoopbackHttp: res.session.allowLoopbackHttp,
        gatewayOrigin: res.session.origin,
        isStatusPoll: true,
      });
      if (!order) return { ok: false, code: "INVALID_RESPONSE", error: "站点返回的核验结果不完整。" };
      // Map tradeNo-only verify responses back to canonical orderId so active card & payment window close properly!
      if (!res.data?.order_id && !res.data?.id) {
        const mappedId = tradeNoToOrderId.get(tradeNo);
        if (mappedId) order.orderId = mappedId;
      }
      const merged = rememberOrderSnapshot(res.session, order);
      syncOrderPaymentTarget(res.session, merged);
      return { ok: true, order: stripInternalOrderFields(merged) };
    },

    async cancelOrder(orderId) {
      const normalizedId = optionalText(String(orderId ?? ""), 64);
      if (!normalizedId || !VALID_ORDER_ID_RE.test(normalizedId)) return { ok: false, error: "订单编号无效。" };
      const res = await requestJson(`orders/${encodeURIComponent(normalizedId)}/cancel`, { method: "POST" });
      if (!res.ok) return res;
      orderPaymentTargets.delete(normalizedId);
      const rawMessage = optionalText(res.data?.message, 256) ?? res.message;
      if (rawMessage === "already_paid") {
        return { ok: true, alreadyPaid: true, message: "该订单已完成支付，正在为您同步入账状态。" };
      }
      return { ok: true, alreadyPaid: false, message: rawMessage ?? "订单已取消。" };
    },

    async redeemCode(code) {
      const trimmed = optionalText(code, 128);
      if (!trimmed) return { ok: false, error: "请输入兑换码。" };
      const res = await requestJson("redeem", {
        method: "POST",
        body: { code: trimmed },
        allowWhenRechargeDisabled: true,
      });
      if (!res.ok) return res;
      return { ok: true, receipt: normalizeRedeemRecord(res.data), message: res.message ?? "兑换成功。" };
    },

    async listRedeemHistory(params = {}) {
      const page = Number.isSafeInteger(params?.page) && params.page > 0 ? params.page : 1;
      const pageSize = Number.isSafeInteger(params?.pageSize) && params.pageSize > 0 && params.pageSize <= 50 ? params.pageSize : 10;
      const res = await requestJson("redeem/history", {
        query: { page, page_size: pageSize },
        allowWhenRechargeDisabled: true,
      });
      if (!res.ok) return res;
      return { ok: true, ...extractPaginatedList(res.data, normalizeRedeemRecord) };
    },
  };
}
