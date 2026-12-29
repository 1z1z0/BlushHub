import { DEFAULT_AUTH_ORIGIN, validateAuthOrigin } from "./auth.mjs";
import { parseChatGptSessionJson } from "./chatgpt-session.mjs";
import { createPaymentWindowController } from "./payment-window.mjs";
import { validateSafePaymentUrl, validateSafeQrCode } from "./recharge.mjs";
import { paymentOptions } from "./topup-quote.mjs";

class TopupError extends Error {
  constructor(message, code = "INVALID_REQUEST", status = 0) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const apiErrors = {
  400: "请求未通过校验，请检查输入或重新预检。",
  401: "登录状态已过期，请刷新登录后重试。",
  403: "请求验证已失效，请重新操作。",
  404: "未找到卡密或订单，请核对后重试。",
  409: "状态已发生变化，请刷新后确认。",
  429: "请求过于频繁，请稍后重试。",
};

// Only these exact public codes may cross IPC. Never use remote messages or metadata.
const businessMessages = new Map(Object.entries({
  PAYMENT_QUOTE_CHANGED: "报价已变动，请刷新商品并重新确认金额。",
  INVALID_PAYMENT_QUOTE: "支付金额或币种无效，请刷新商品并重新确认。",
  PAYMENT_CREATE_UNCONFIRMED: "支付请求尚未确认，请先核对订单。",
  PAYMENT_CREATE_FAILED: "发起支付失败，订单未收款，请稍后重试。",
  TOPUP_PAUSED: "当前暂停购卡，请稍后再试。",
  PAYMENT_GATEWAY_ERROR: "当前支付通道暂时不可用，请稍后重试或切换支付方式。",
  NO_AVAILABLE_INSTANCE: "当前支付通道繁忙，请稍后重试。",
  TOPUP_STOCK_UNAVAILABLE: "当前商品库存或通道暂时不可用，请稍后再试。",
  UPSTREAM_UNAVAILABLE: "服务暂时不可用，请稍后再试。",
  RATE_LIMITED: apiErrors[429],
  COUPON_NOT_FOUND: "未找到优惠码，请检查输入。",
  COUPON_INVALID: "优惠码无效，请更换或移除。",
  COUPON_DISABLED: "优惠码已停用，请更换或移除。",
  COUPON_NOT_STARTED: "优惠码尚未生效，请核对使用时间。",
  COUPON_EXPIRED: "优惠码已过期，请更换或移除。",
  COUPON_PRODUCT_MISMATCH: "优惠码不适用于当前商品。",
  COUPON_MIN_AMOUNT_NOT_MET: "未达到优惠码的最低消费金额。",
  COUPON_EXHAUSTED: "优惠码的使用次数已用尽。",
  COUPON_EMAIL_LIMIT_REACHED: "此邮箱已达到优惠码使用次数上限。",
  COUPON_CURRENCY_MISMATCH: "优惠码与商品币种不匹配。",
  COUPON_DISCOUNT_EXCEEDS_PRICE: "优惠金额须低于商品价格，请更换优惠码。",
}));

function changed() {
  return new TopupError("账号或站点已切换，请重试。", "SESSION_CHANGED");
}

function quoteChanged() {
  return new TopupError(businessMessages.get("PAYMENT_QUOTE_CHANGED"), "PAYMENT_QUOTE_CHANGED", 409);
}

function csrfCookie(response, csrf, origin) {
  const name = origin.startsWith("http:") ? "topup-csrf" : "__Host-topup-csrf";
  const cookies = response.headers.getSetCookie?.() ?? [response.headers.get("set-cookie") || ""];
  if (typeof csrf === "string" && /^[A-Za-z0-9_-]{24,256}$/.test(csrf)) {
    const pair = name + "=" + csrf;
    if (cookies.some(line => line.split(";", 1)[0].trim() === pair)) return { pair, csrf };
  }
  throw new TopupError("无法验证站点的安全 Cookie，请刷新商品。", "INVALID_CSRF");
}

function orderPath(number) {
  if (typeof number !== "string" || !/^tpm?_[a-zA-Z0-9_-]{1,64}$/.test(number)) {
    throw new TopupError("订单编号无效。");
  }
  return "/orders/" + number;
}

function card(code) {
  if (typeof code !== "string" || !code.trim() || code.length > 256 || /[{}\r\n]/.test(code) || /^eyJ.*\..*\./.test(code.trim())) {
    throw new TopupError("请填写代充卡密，切勿在此输入会话凭证。");
  }
  return { code: code.trim() };
}

function redemptionBody(input) {
  const result = parseChatGptSessionJson(input.session_json);
  if (!result.ok) throw new TopupError(result.error, result.code);
  const body = { ...card(input.code), session_json: result.session.raw };
  if (input.action !== "preflight") {
    const { signature, expires_at } = input.approval ?? {};
    if (typeof signature !== "string" || !signature || typeof expires_at !== "string" || !(Date.parse(expires_at) > Date.now())) {
      throw new TopupError("预检回执已失效，请重新预检。", "APPROVAL_EXPIRED");
    }
    body.approval = { signature, expires_at };
  }
  return body;
}

function paymentUrl(url, options) {
  const safe = validateSafePaymentUrl(url, options);
  if (safe && new URL(safe).protocol === "http:" && new URL(safe).origin !== options.gatewayOrigin) return null;
  return safe;
}

export function createGptTopupController({
  getGateway, revalidateAuth, createBrowserWindow, getParentWindow, openExternal,
  // Node fetch exposes Set-Cookie and has no persistent Chromium cookie store.
  fetcher = globalThis.fetch,
}) {
  let current;
  const checkout = createPaymentWindowController({
    createBrowserWindow, getParentWindow, isSafeNavigationUrl: paymentUrl,
    getPaymentTarget(number) {
      const target = current?.targets.get(number);
      return target && !(Date.parse(target.expires) <= Date.now()) ? target : null;
    },
  });

  function clear() {
    if (current) {
      current.abort.abort();
      current.cookie = current.catalog = current.coupon = null;
      current.targets.clear();
      current = undefined;
    }
    checkout.close();
  }

  function context() {
    const gateway = getGateway();
    if (!gateway) {
      clear();
      throw changed();
    }
    const origin = validateAuthOrigin(gateway.origin ?? DEFAULT_AUTH_ORIGIN);
    const key = JSON.stringify([origin, gateway.sessionGeneration, gateway.accountId ?? gateway.user?.id, gateway.credentialKind]);
    if (current?.key !== key) {
      clear();
      current = { key, origin, abort: new AbortController(), targets: new Map() };
    }
    return current;
  }

  function check(ctx) {
    if (ctx !== current || ctx !== context()) throw changed();
  }

  function owner(ctx) {
    check(ctx);
    const gateway = getGateway();
    if (gateway.credentialKind !== "web_jwt" || !gateway.apiKey) {
      throw new TopupError("购卡和查单请使用客户端内置网页登录，或打开网页版代充。", "WEB_LOGIN_REQUIRED");
    }
    return gateway.apiKey;
  }

  async function request(ctx, path, body, automatic = false) {
    check(ctx);
    const authorized = path.startsWith("/orders");
    if (authorized) owner(ctx);
    const headers = { Accept: "application/json" };
    if (body !== undefined) {
      if (!ctx.cookie) {
        if (automatic) throw new TopupError(apiErrors[403], "INVALID_CSRF", 403);
        await config(ctx);
      }
      check(ctx);
      if (!ctx.cookie) throw new TopupError(apiErrors[403], "INVALID_CSRF", 403);
      headers.Cookie = ctx.cookie.pair;
      headers["X-Topup-CSRF"] = ctx.cookie.csrf;
      headers["Content-Type"] = "application/json";
    }
    if (authorized) headers.Authorization = "Bearer " + owner(ctx);
    const response = await fetcher(ctx.origin + "/api/v1/topup" + path, {
      method: body === undefined ? "GET" : "POST", headers, body: JSON.stringify(body),
      cache: "no-store", credentials: "omit", redirect: "error",
      signal: AbortSignal.any([ctx.abort.signal, AbortSignal.timeout(30000)]),
    });
    check(ctx);
    const status = response.status;
    // Refresh CSRF on the next manual action only. Never replay a purchase.
    if (status === 403 && headers.Cookie === ctx.cookie?.pair) ctx.cookie = null;
    if (status === 401 && authorized) void Promise.resolve(revalidateAuth?.()).catch(() => {});
    const json = await response.json().catch(() => null);
    check(ctx);
    if (!response.ok || json?.code !== 0) {
      const code = [json?.reason, json?.code].find(value => businessMessages.has(value));
      if (code) throw new TopupError(businessMessages.get(code), code, status);
      // A proxy can return HTML or an incomplete envelope with HTTP 200 after a successful POST.
      if (response.ok && path === "/orders" && body) {
        throw new TopupError("未收到有效的下单回执。", "INVALID_RESPONSE");
      }
      const message = apiErrors[status] ?? "代充服务暂时不可用，请稍后再试。";
      throw new TopupError(message, "API_ERROR", status);
    }
    if (path === "/public/config") ctx.cookie = csrfCookie(response, json.data?.csrf, ctx.origin);
    if (path.endsWith("/cancel") && json.data == null) return null;
    if (!json.data || typeof json.data !== "object") {
      if (path === "/orders" && !body && json.data == null) return [];
      throw new TopupError("代充服务返回的数据不完整，请刷新状态。", "INVALID_RESPONSE");
    }
    return json.data;
  }

  function config(ctx) {
    ctx.pending ??= request(ctx, "/public/config").then(({ catalog }) => {
      check(ctx);
      const products = (catalog.products ?? []).map(product => ({
        ...product, currency: product.currency || catalog.base_currency, quotes: paymentOptions(catalog, product),
      }));
      ctx.catalog = { ...catalog, products };
      ctx.coupon = null;
      return ctx.catalog;
    }).finally(() => { ctx.pending = null; });
    return ctx.pending;
  }

  function receipt(ctx, data) {
    check(ctx);
    const { pay_url, client_secret, jsapi, qr_code, ...order } = data;
    const id = order.out_trade_no;
    if (typeof order.status !== "string" || !order.status) {
      throw new TopupError("订单状态缺失，请刷新订单。", "INVALID_RESPONSE");
    }
    orderPath(id);
    const options = { gatewayOrigin: ctx.origin, allowLoopbackHttp: ctx.origin.startsWith("http:") };
    const url = paymentUrl(pay_url, options);
    const payable = order.status === "PENDING" && !(Date.parse(order.expires_at) <= Date.now());
    order.webOnly = Boolean(client_secret || jsapi);
    order.hasPaymentWindow = payable && !order.webOnly && Boolean(url);
    order.qr_code = payable && !order.webOnly ? validateSafeQrCode(qr_code) : null;
    if (order.hasPaymentWindow) {
      ctx.targets.set(id, { ...options, kind: "url", url, orderId: id, expires: order.expires_at });
    } else {
      ctx.targets.delete(id);
      checkout.close(id);
    }
    return order;
  }

  async function purchase(ctx, input) {
    owner(ctx);
    if (ctx.buying) throw new TopupError("正在创建订单，请稍候。");
    ctx.buying = true;
    try {
      if (!ctx.cookie) await config(ctx);
      check(ctx);
      const product = ctx.catalog.products.find(p => p.id === input.product_id);
      if (!ctx.catalog.enabled || !ctx.catalog.allow_purchase || !product?.enabled) throw quoteChanged();
      const coupon = input.coupon_code ? ctx.coupon : null;
      if (input.coupon_code && (coupon?.code !== input.coupon_code || coupon.product_id !== product.id)) throw quoteChanged();
      const quote = (coupon ?? product).quotes.find(q => q.type === input.payment_type);
      if (!quote?.available || quote.currency !== input.expected_currency || quote.total !== input.expected_pay_amount) throw quoteChanged();
      if (quote.webOnly) throw new TopupError("该支付方式请前往网页版代充完成。", "WEB_ONLY");
      const data = await request(ctx, "/orders", {
        product_id: product.id, payment_type: quote.type, expected_currency: quote.currency,
        expected_pay_amount: quote.total, locale: "zh", is_mobile: false, coupon_code: coupon?.code,
      });
      return receipt(ctx, data);
    } finally {
      ctx.buying = false;
    }
  }

  async function execute(ctx, input) {
    const { action, number, code, automatic } = input;
    switch (action) {
      case "web":
        await openExternal(ctx.origin + "/topup");
        return null;
      case "catalog":
        return config(ctx);
      case "coupon": {
        if (typeof code !== "string" || !/^[A-Za-z0-9_-]{2,32}$/.test(code.trim())) throw new TopupError("优惠码格式不正确。");
        const result = await request(ctx, "/public/coupons/validate", {
          code: code.trim().toUpperCase(), product_id: input.product_id, email: getGateway().user?.email || undefined,
        });
        check(ctx);
        const product = ctx.catalog.products.find(p => p.id === input.product_id);
        if (!product) throw quoteChanged();
        ctx.coupon = null;
        if (!result.valid) {
          const reason = result.reason_code;
          if (businessMessages.has(reason) && reason.startsWith("COUPON_")) {
            throw new TopupError(businessMessages.get(reason), reason, 400);
          }
          return { valid: false };
        }
        if (!(result.final_price > 0) || result.currency !== product.currency) throw quoteChanged();
        ctx.coupon = { ...result, product_id: product.id, quotes: paymentOptions(ctx.catalog, product, result.final_price) };
        return ctx.coupon;
      }
      case "create":
        return purchase(ctx, input);
      case "orders": {
        const list = await request(ctx, "/orders");
        if (!Array.isArray(list)) throw new TopupError("订单列表格式异常。", "INVALID_RESPONSE");
        return list.filter(item => typeof item?.out_trade_no === "string" && typeof item.status === "string");
      }
      case "order":
        return receipt(ctx, await request(ctx, orderPath(number)));
      case "pay": {
        owner(ctx);
        orderPath(number);
        const result = await checkout.open(number);
        if (!result.ok) throw new TopupError("收银台不可用，请刷新订单或前往网页版。");
        return null;
      }
      case "cancel":
        await request(ctx, orderPath(number) + "/cancel", {});
        check(ctx);
        checkout.close(number);
        ctx.targets.delete(number);
        return null;
      case "reveal":
        return request(ctx, orderPath(number) + "/reveal", {});
      case "redemption-status":
        return request(ctx, orderPath(number) + "/redemption-status", {}, automatic);
      case "preview":
      case "status":
        return request(ctx, "/public/redemption/" + action, card(code), automatic);
      case "preflight":
      case "recover-subscription":
      case "redeem":
        return request(ctx, "/public/redemption/" + action, redemptionBody(input));
      case "sms": {
        const { operation, reason } = input;
        if (!["start", "status", "cancel-wait", "swap", "cancel", "finish"].includes(operation)) {
          throw new TopupError("不支持的接码操作。");
        }
        const root = number ? orderPath(number) : "/public";
        const body = number ? {} : card(code);
        if (operation === "swap" || operation === "cancel") {
          if (!["no_sms", "banned"].includes(reason)) throw new TopupError("请选择换号或取消原因。");
          body.reason = reason;
        }
        return request(ctx, root + "/sms/" + operation, body, automatic);
      }
      default:
        throw new TopupError("不支持的代充操作。");
    }
  }

  return {
    close: clear,
    onSessionChanged: clear,
    async invoke(input) {
      let ctx;
      try {
        ctx = context();
        if (input?.generation !== getGateway().sessionGeneration) throw changed();
        const data = await execute(ctx, input);
        check(ctx);
        return { ok: true, data };
      } catch (error) {
        if (ctx && current !== ctx) error = changed();
        if (error instanceof TopupError) return { ok: false, error: error.message, code: error.code, status: error.status };
        return { ok: false, code: "NETWORK_ERROR", error: "连接代充服务失败，请检查网络并查询最新状态。" };
      }
    },
  };
}
