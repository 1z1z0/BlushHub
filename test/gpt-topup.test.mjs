import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createGptTopupController } from "../desktop/gpt-topup.mjs";
import { paymentOptions } from "../desktop/topup-quote.mjs";
import {
  displayOrderStatus, progress, pollInterval, isSms, isSmsOrder, isSmsPreview, isUnconfirmedPurchase, sanitizePublicTopupText, statusLabel,
} from "../renderer/components/topupState.ts";

const product = { id: 1, currency: "USD", price: 10, enabled: true };
const catalog = {
  enabled: true, allow_purchase: true, products: [product], base_currency: "CNY",
  methods: { alipay: { fee_fixed: 0.255, fee_rate: 1.25 }, stripe: { currency: "USD" } },
  exchange_rates: { USD: 7.2 }, announcement_i18n: { zh: "公告" },
};
const order = {
  out_trade_no: "tp_01", status: "PENDING", pay_amount: 73.16, currency: "CNY",
  pay_url: "https://pay.alipay.com/cashier", qr_code: "weixin://pay/qr",
};
const purchase = { product_id: 1, payment_type: "alipay", expected_pay_amount: 73.16, expected_currency: "CNY" };
const code = "card-private";
const session_json = JSON.stringify({ sessionToken: "secret-session", accessToken: "secret-access" });
const approval = { signature: "example", expires_at: "2099-01-01T00:00:00Z" };
const token = "A".repeat(26);
const configPath = "/public/config";
const ok = data => Response.json({ code: 0, data });
const config = (csrf = token, cookie = "__Host-topup-csrf=" + csrf, shop = catalog) => {
  const res = ok({ catalog: shop, csrf });
  res.headers.append("Set-Cookie", "unrelated=ignore; Path=/");
  res.headers.append("Set-Cookie", cookie + "; Secure; HttpOnly; Path=/");
  return res;
};

function harness(handler, options = {}) {
  const gateway = { origin: "https://shop.example", accountId: "1", sessionGeneration: 7,
    credentialKind: "web_jwt", apiKey: "login-token", user: { email: "owner@example.com" } };
  const calls = [];
  const opened = [];
  const controller = createGptTopupController({
    getGateway: () => gateway, openExternal: async url => opened.push(url),
    fetcher: async (url, init) => {
      const path = new URL(url).pathname.slice("/api/v1/topup".length);
      calls.push({ url, path, ...init, body: init.body && JSON.parse(init.body) });
      return (await handler?.(path, calls.at(-1))) ?? (path === configPath ? config() : ok({}));
    },
    ...options,
  });
  return { gateway, controller, calls, opened,
    call: (action, input = {}) => controller.invoke({ action, generation: gateway.sessionGeneration, ...input }) };
}

test("web JWT checkout binds coupon, settlement quote, CSRF pair and owner credentials to the right paths", async () => {
  const { call, calls, opened } = harness(path => {
    if (path.endsWith("/validate")) return ok({ valid: true, code: "SAVE", final_price: 8.33, currency: "USD" });
    if (path.endsWith("/reveal")) return ok({ code });
    if (path === "/orders/tp_01/cancel") return ok(null);
    if (path === "/orders") return ok(calls.at(-1).method === "GET" ? [order] : order);
    if (path.startsWith("/orders/")) return ok(order);
  });
  const result = await call("catalog");
  assert.equal(result.data.products[0].quotes[0].total, 73.16);
  assert.equal(result.data.announcement_i18n.zh, "公告");
  assert.ok(!JSON.stringify(result).includes(token));
  const coupon = await call("coupon", { code: "save", product_id: 1 });
  assert.equal(coupon.data.quotes[0].total, 60.99);
  assert.deepEqual(calls[1].body, { product_id: 1, code: "SAVE", email: "owner@example.com" });
  assert.equal((await call("create", { ...purchase, coupon_code: "SAVE" })).code, "PAYMENT_QUOTE_CHANGED");
  assert.equal((await call("create", { ...purchase, payment_type: "stripe", expected_pay_amount: 10, expected_currency: "USD" })).code, "WEB_ONLY");
  assert.equal(calls.length, 2);
  const payload = { ...purchase, coupon_code: "SAVE", expected_pay_amount: 60.99 };
  const res = await call("create", payload);
  assert.ok(res.data.hasPaymentWindow);
  assert.equal(res.data.qr_code, order.qr_code);
  assert.deepEqual(calls[2].body, { ...payload, locale: "zh", is_mobile: false });
  const number = order.out_trade_no;
  assert.equal((await call("orders")).data[0].out_trade_no, number);
  assert.equal((await call("order", { number })).data.status, "PENDING");
  assert.equal((await call("reveal", { number })).data.code, code);
  assert.ok((await call("cancel", { number })).ok);
  assert.ok((await call("web")).ok);
  assert.deepEqual(opened, ["https://shop.example/topup"]);
  assert.deepEqual(calls.map(c => c.path), [configPath, "/public/coupons/validate", "/orders", "/orders",
    "/orders/tp_01", "/orders/tp_01/reveal", "/orders/tp_01/cancel"]);
  for (const { headers, method, path, redirect, cache, credentials } of calls) {
    assert.equal(headers.Authorization, path.startsWith("/orders") ? "Bearer login-token" : undefined);
    assert.equal(headers.Cookie, method === "POST" ? "__Host-topup-csrf=" + token : undefined);
    assert.equal(headers["X-Topup-CSRF"], method === "POST" ? token : undefined);
    assert.equal(redirect, "error");
    assert.equal(cache, "no-store");
    assert.equal(credentials, "omit");
  }
});

test("settlement rounds after the FX pivot, rounds fees up, respects daily and single limits", () => {
  const [jpy, kwd, unknown, capped, same] = paymentOptions({
    base_currency: "CNY", exchange_rates: { usd: 7, JPY: 0.05, KWD: 20 },
    methods: { a: { currency: "JPY", fee_rate: 0.01 }, b: { currency: "KWD", fee_fixed: 0.0005 },
      c: { currency: "EUR" }, d: { daily_limit: 100, daily_remaining: 7 }, e: { currency: "USD", single_max: 1 } },
  }, product, 1.005);
  assert.equal(jpy.total, 142);
  assert.equal(kwd.total, 0.353);
  assert.equal(unknown.available, false);
  assert.equal(capped.available, false);
  assert.equal(same.total, 1.01);
  assert.equal(same.available, false);
});

test("403 clears the cookie without replaying purchase or auto-refreshing from a poll", async () => {
  let n = 0;
  const { call, calls } = harness(path => {
    if (path === configPath) return config(String(++n).repeat(26));
    if (path === "/orders") return new Response(null, { status: 403 });
  });
  assert.equal((await call("create", purchase)).status, 403);
  assert.equal((await call("status", { code, automatic: true })).status, 403);
  assert.deepEqual(calls.map(c => c.path), [configPath, "/orders"]);
  await call("preview", { code });
  assert.equal(calls.at(-1).headers.Cookie, "__Host-topup-csrf=" + "2".repeat(26));
  assert.equal(calls.filter(c => c.path === "/orders").length, 1);
});

test("missing, mismatched or dev CSRF on HTTPS fails closed", async () => {
  for (const value of ["x=y", "__Host-topup-csrf=wrong", "topup-csrf=" + token]) {
    const { call, calls } = harness(() => config(token, value));
    assert.equal((await call("preview", { code })).code, "INVALID_CSRF");
    assert.equal(calls.length, 1);
  }
});

test("loopback wire test uses actual Node Set-Cookie handling and no default cookies", async t => {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push({ path: req.url, headers: req.headers });
    if (req.method === "GET") res.setHeader("Set-Cookie", ["other=secret", "topup-csrf=" + token + "; Path=/; HttpOnly"]);
    res.end(JSON.stringify({ code: 0, data: req.method === "GET" ? { catalog, csrf: token } : { ready: true } }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const { gateway, call } = harness(null, { fetcher: globalThis.fetch });
  gateway.origin = "http://127.0.0.1:" + server.address().port;
  assert.ok((await call("preview", { code })).data.ready);
  assert.equal(requests[1].path, "/api/v1/topup/public/redemption/preview");
  assert.equal(requests[1].headers.cookie, "topup-csrf=" + token);
  assert.equal(requests[1].headers["x-topup-csrf"], token);
});

test("coalesced config cannot leak delayed credentials or requests across generations, owners or origins", async () => {
  const { promise, resolve } = Promise.withResolvers();
  const { call, calls, gateway, controller } = harness((path) => path === configPath && calls.length === 1 ? promise : undefined);
  const pending = [call("catalog"), call("preview", { code })];
  assert.equal(calls.length, 1);
  gateway.sessionGeneration++;
  await call("status", { code });
  resolve(config("Z".repeat(26)));
  for (const result of await Promise.all(pending)) assert.equal(result.code, "SESSION_CHANGED");
  assert.ok(calls[0].signal.aborted);
  assert.equal((await call("status", { code, generation: 7 })).code, "SESSION_CHANGED");
  gateway.accountId = "2";
  await call("preview", { code });
  gateway.origin = "https://second.example";
  await call("preview", { code });
  controller.onSessionChanged();
  await call("preview", { code });
  assert.equal(calls.filter(c => c.path === configPath).length, 5);
  assert.equal(new URL(calls.at(-1).url).origin, gateway.origin);
  assert.equal(calls.some(c => c.headers.Cookie?.includes("ZZZ")), false);
});

test("owner 401 revalidates once, a generic 409 need not be a price change and errors never reflect secrets", async () => {
  let count = 0;
  const { call, calls } = harness((path, req) => {
    if (path === "/orders") return Response.json({ message: session_json, reason: code }, { status: req.body ? 409 : 401 });
  }, { revalidateAuth: () => count++ });
  const failed = await call("orders");
  assert.equal(failed.status, 401);
  assert.equal(count, 1);
  assert.doesNotMatch(JSON.stringify(failed), /secret|card-private/);
  const conflict = await call("create", purchase);
  assert.equal(conflict.status, 409);
  assert.equal(conflict.code, "API_ERROR");
  assert.doesNotMatch(JSON.stringify(conflict), /secret|card-private|报价/);
  assert.equal(calls.length, 3);
  assert.equal((await call("order", { number: "../public/config" })).ok, false);
});

test("desktop API key never reaches public endpoints and cannot use JWT orders", async () => {
  const { gateway, call, calls } = harness(path => path.endsWith("validate") ? ok({ valid: false }) : undefined);
  gateway.credentialKind = "desktop_api_key";
  for (const action of ["orders", "order", "create", "reveal", "cancel", "redemption-status", "pay"]) {
    const result = await call(action, { ...purchase, number: order.out_trade_no });
    assert.equal(result.code, "WEB_LOGIN_REQUIRED");
    assert.match(result.error, /网页登录/);
  }
  assert.equal(calls.length, 0);
  assert.ok((await call("catalog")).ok);
  assert.ok((await call("coupon", { code: "SAVE", product_id: 1 })).ok);
  assert.ok((await call("preview", { code })).ok);
  assert.ok((await call("sms", { code, operation: "status" })).ok);
  assert.doesNotMatch(JSON.stringify(calls), /login-token/);
});

test("preview, preflight, recovery, approval, 3DS polling and retry use distinct payloads", async () => {
  const next = { ...approval, signature: "after-recovery" };
  const { call, calls } = harness(path => {
    if (path.endsWith("/preview")) return ok({ ready: true });
    if (path.endsWith("/preflight")) return ok({ subscription_recovery_required: true, approval, warnings: [{ message: "check" }] });
    if (path.endsWith("/recover-subscription")) return ok({ status: "cleared", eligible: true, approval: next });
    if (path.endsWith("/redeem")) return ok({ status: "PROCESSING", upstream_order_stage: "native_captcha" });
    if (path.endsWith("/status")) return ok({ status: "REDEEMED" });
    if (path.endsWith("/redemption-status")) return ok({ status: "ISSUED", can_retry: true });
  });
  assert.equal((await call("preflight", { code, session_json: "eyJx" })).ok, false);
  assert.equal(calls.length, 0);
  assert.ok((await call("preview", { code })).data.ready);
  const pre = await call("preflight", { code, session_json });
  assert.equal(pre.data.warnings[0].message, "check");
  assert.ok(pre.data.subscription_recovery_required);
  const recovered = await call("recover-subscription", { code, session_json, approval: pre.data.approval });
  assert.ok(recovered.data.eligible);
  const result = await call("redeem", { code, session_json, approval: recovered.data.approval });
  assert.equal(pollInterval, 3000);
  assert.ok(progress(result.data).captcha);
  assert.ok(progress(result.data).poll);
  assert.equal(progress((await call("status", { code, automatic: true })).data).poll, false);
  assert.ok(progress((await call("redemption-status", { number: order.out_trade_no })).data).retry);
  assert.deepEqual(calls.slice(1).map(c => c.body), [
    { code }, { code, session_json }, { code, session_json, approval }, { code, session_json, approval: next }, { code }, {},
  ]);
  assert.equal(calls.at(-1).path, "/orders/tp_01/redemption-status");
  assert.equal(calls.at(-1).headers.Authorization, "Bearer login-token");
  assert.equal((await call("redeem", { code, session_json, approval: { ...approval, expires_at: "2000-01-01" } })).code, "APPROVAL_EXPIRED");
  assert.equal(calls.length, 7);
});

test("SMS snapshots prefer product_kind, then legacy provider, then catalog. Embedded SMS previews never require GPT", () => {
  const products = [{ id: 1, product_kind: "sms" }, { id: 2, product_kind: "topup" }];
  for (const fields of [
    { product_kind: "sms" }, { product_kind: " SMS ", upstream_provider: null },
    { upstream_provider: " FiveSIM " }, { product_kind: " ", upstream_provider: "fivesim" },
  ]) {
    assert.ok(isSms(fields));
    assert.ok(isSmsOrder({ ...fields, product_id: 2 }, products));
    assert.ok(isSmsPreview(fields));
  }
  assert.ok(isSmsOrder({ product_id: 1, upstream_provider: null }, products));
  assert.ok(isSmsOrder({ product_id: 1, upstream_provider: " " }, products));
  assert.ok(!isSmsOrder({ product_id: 1, upstream_provider: "zovocard" }, products));
  assert.ok(!isSmsOrder({ product_id: 1, product_kind: " TOPUP ", upstream_provider: "fivesim" }, products));
  assert.ok(!isSmsOrder({ product_id: 3 }, products));
  assert.ok(isSmsPreview({ sms: { card_status: "ISSUED" } }));
  assert.ok(!isSmsPreview({ product_kind: "topup" }));
});

test("5 CNY SMS checkout sends only the signed-in checkout fields and keeps the public kind on receipts and previews", async () => {
  const sms = { ...product, code: "codex-sms", price: 5, currency: "CNY", product_kind: "sms", upstream_provider: null, sms_max_attempts: 5 };
  const shop = { ...catalog, products: [sms], methods: { alipay: { currency: "CNY" } } };
  const receipt = { ...order, product_id: 1, pay_amount: 5, product_kind: "sms" };
  const { calls, call } = harness((path, req) => {
    if (path === configPath) return config(token, undefined, shop);
    if (path === "/orders") return ok(req.method === "POST" ? receipt : [receipt]);
    if (path === "/public/redemption/preview") return ok({ product_kind: "sms", card_status: "ISSUED" });
  });
  const products = (await call("catalog")).data.products;
  assert.ok(isSms(products[0]));
  assert.equal(products[0].quotes[0].total, 5);
  const input = { ...purchase, expected_pay_amount: 5 };
  const created = await call("create", { ...input, product_kind: "sms", email: "ignored", session_json });
  assert.ok(isSmsOrder(created.data, []));
  const req = calls[1];
  assert.equal(req.url, "https://shop.example/api/v1/topup/orders");
  assert.equal(req.method, "POST");
  assert.deepEqual(req.body, { ...input, locale: "zh", is_mobile: false });
  assert.equal(req.headers.Authorization, "Bearer login-token");
  assert.equal(req.headers["Content-Type"], "application/json");
  assert.equal(req.headers.Cookie, "__Host-topup-csrf=" + token);
  assert.equal(req.headers["X-Topup-CSRF"], token);
  assert.ok(isSmsOrder((await call("orders")).data[0], []));
  assert.ok(isSmsPreview((await call("preview", { code })).data));
});

test("checkout maps only explicitly permitted reason/code values, including coupon conflicts", async () => {
  for (const [status, fields, expected, message] of [
    [409, { reason: "PAYMENT_QUOTE_CHANGED" }, "PAYMENT_QUOTE_CHANGED", /报价/],
    [400, { code: "INVALID_PAYMENT_QUOTE" }, "INVALID_PAYMENT_QUOTE", /金额/],
    [400, { reason: "COUPON_EXPIRED" }, "COUPON_EXPIRED", /过期/],
    [409, { reason: "COUPON_EXHAUSTED" }, "COUPON_EXHAUSTED", /用尽/],
    [429, { reason: "RATE_LIMITED", code: 429 }, "RATE_LIMITED", /频繁/],
    [400, { reason: "COUPON_secret", code: "constructor" }, "API_ERROR", /校验/],
    [503, { reason: "TOPUP_PAUSED" }, "TOPUP_PAUSED", /暂停购卡/],
    [503, { reason: "PAYMENT_GATEWAY_ERROR" }, "PAYMENT_GATEWAY_ERROR", /支付通道暂时不可用/],
    [503, { reason: "NO_AVAILABLE_INSTANCE" }, "NO_AVAILABLE_INSTANCE", /支付通道繁忙/],
    [503, { reason: "TOPUP_STOCK_UNAVAILABLE" }, "TOPUP_STOCK_UNAVAILABLE", /库存或通道暂时不可用/],
  ]) {
    const { call } = harness(path => path === "/orders" ?
      Response.json({ ...fields, message: session_json, metadata: { code } }, { status }) : undefined);
    const result = await call("create", purchase);
    assert.equal(result.status, status);
    assert.equal(result.code, expected);
    assert.match(result.error, message);
    assert.ok(!isUnconfirmedPurchase(result));
    assert.doesNotMatch(JSON.stringify(result), /secret|card-private/);
  }
  const { call } = harness(path => path.endsWith("/validate") ?
    ok({ valid: false, reason_code: "COUPON_EMAIL_LIMIT_REACHED", message: session_json }) : undefined);
  const invalid = await call("coupon", { code: "SAVE", product_id: 1 });
  assert.match(invalid.error, /邮箱/);
  assert.doesNotMatch(JSON.stringify(invalid), /secret/);
});

test("ambiguous checkout responses stay unconfirmed, sanitized and never replay the POST", async () => {
  for (const [status, respond] of [
    [503, () => Response.json({ code: 503, reason: "HTTP_503", message: session_json }, { status: 503 })],
    [502, () => new Response(session_json, { status: 502 })],
    [500, () => Response.json({ reason: "PAYMENT_QUOTE_CHANGED", message: code }, { status: 500 })],
    [503, () => Response.json({ reason: "PAYMENT_CREATE_FAILED" }, { status: 503 })],
    [409, () => Response.json({ reason: "PAYMENT_CREATE_UNCONFIRMED" }, { status: 409 })],
    [0, () => new Response("unexpected " + session_json)],
    [0, () => ok(null)],
    [0, () => ok({ out_trade_no: "tp_01", message: session_json })],
    [undefined, () => { throw new Error(session_json); }],
  ]) {
    const { call, calls } = harness((path, req) => {
      if (path === "/orders") return req.method === "POST" ? respond() : ok([order]);
    });
    const result = await call("create", purchase);
    assert.equal(result.ok, false);
    assert.equal(result.status, status);
    assert.ok(isUnconfirmedPurchase(result));
    assert.doesNotMatch(JSON.stringify(result), /secret|card-private|HTTP_503|login-token/);
    assert.equal((await call("orders")).data[0].out_trade_no, order.out_trade_no);
    assert.deepEqual(calls.map(req => req.method), ["GET", "POST", "GET"]);
  }
});

test("SMS routes are bound to a card or owned order and never require a GPT session", async () => {
  const { call, calls } = harness();
  assert.ok(isSms({ upstream_provider: "fivesim" }));
  assert.ok(progress(null, { session: { status: "PENDING_SMS" } }).poll);
  assert.equal(progress(null, { session: { status: "FINISHED" }, card_status: "ISSUED" }).poll, false);
  for (const operation of ["start", "status", "cancel-wait", "swap", "cancel", "finish"]) {
    const reason = operation === "swap" || operation === "cancel" ? { reason: "no_sms" } : {};
    assert.ok((await call("sms", { operation, code, ...reason })).ok);
    assert.equal(calls.at(-1).path, "/public/sms/" + operation);
    assert.deepEqual(calls.at(-1).body, { code, ...reason });
    assert.ok((await call("sms", { operation, number: "tp_01", ...reason })).ok);
    assert.equal(calls.at(-1).path, "/orders/tp_01/sms/" + operation);
    assert.deepEqual(calls.at(-1).body, reason);
  }
});

test("refund order status takes precedence over card_status and payment display_name is preserved", async () => {
  assert.equal(statusLabel(displayOrderStatus({ status: "REFUNDED", card_status: "VOIDED" })), "已退款");
  assert.equal(statusLabel(displayOrderStatus({ status: "REFUNDING", card_status: "REFUND_LOCKED" })), "退款中");
  assert.equal(statusLabel(displayOrderStatus({ status: "REFUND_PENDING", card_status: "REFUND_LOCKED" })), "退款待确认");
  assert.equal(statusLabel(displayOrderStatus({ status: "COMPLETED", card_status: "ISSUED" })), "待使用");
  assert.equal(statusLabel(displayOrderStatus({ status: "PENDING" })), "待付款");

  const [ldc, plain] = paymentOptions({
    base_currency: "CNY",
    exchange_rates: {},
    methods: {
      ldc: { currency: "CNY", display_name: "LDC Pay" },
      alipay: { currency: "CNY", display_name: "   " },
    },
  }, { id: 1, currency: "CNY", price: 10, enabled: true });
  assert.equal(ldc.displayName, "LDC Pay");
  assert.equal(plain.displayName, undefined);

  const viewSource = await readFile(new URL("../renderer/components/GptTopupView.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(viewSource, /statusLabel\(order\.card_status\s*\|\|\s*order\.status\)/);
  assert.ok((viewSource.match(/statusLabel\(displayOrderStatus\(/g) ?? []).length >= 2);
});

test("sanitizePublicTopupText strips upstream vendor names cleanly from server-provided notice/product copy", async () => {
  assert.equal(
    sanitizePublicTopupText("3. Codex 接码（5sim Smart Buy）：一次性短信验证码服务"),
    "3. Codex 接码（Smart Buy）：一次性短信验证码服务",
  );
  assert.equal(
    sanitizePublicTopupText("3. Codex SMS Verification (5sim Smart Buy): One-time SMS verification."),
    "3. Codex SMS Verification (Smart Buy): One-time SMS verification.",
  );
  assert.equal(sanitizePublicTopupText("Codex 接码（5sim）"), "Codex 接码");
  assert.equal(sanitizePublicTopupText("ZovoCard https://5sim.net/api 接码"), "接码");
  assert.equal(sanitizePublicTopupText("第一行\n第二行 (fivesim)"), "第一行\n第二行");
  for (const path of ["renderer/components/GptTopupView.tsx", "renderer/components/TopupRedeem.tsx"]) {
    const source = await readFile(new URL("../" + path, import.meta.url), "utf8");
    assert.doesNotMatch(source, /5sim|zovocard/i);
  }
});

test("only pending approved cashiers open, isolated window closes on logout, no disk/log sinks", async () => {
  let destroyed = false;
  let options;
  let data = order;
  const { controller, call, opened } = harness(path => path.startsWith("/orders") ? ok(data) : undefined, {
    createBrowserWindow: opts => {
      options = opts;
      return { loadURL: async url => opened.push(url), destroy: () => { destroyed = true; } };
    },
  });
  const number = order.out_trade_no;
  await call("order", { number });
  assert.ok((await call("pay", { number })).ok);
  assert.ok(options.webPreferences.sandbox);
  assert.ok(!options.webPreferences.partition.startsWith("persist:"));
  assert.deepEqual(opened, [order.pay_url]);
  controller.onSessionChanged();
  assert.ok(destroyed);
  assert.equal((await call("pay", { number })).ok, false);
  data = { ...order, pay_url: "https://pay.easypay-gateway.cn/submit.php?pid=1&type=alipay", qr_code: null };
  const easypay = await call("order", { number });
  assert.equal(easypay.data.hasPaymentWindow, true);
  data = { ...order, pay_url: "http://untrusted.example/", qr_code: "data:text/html,unsafe" };
  const blocked = await call("order", { number });
  assert.equal(blocked.data.hasPaymentWindow, false);
  assert.equal(blocked.data.qr_code, null);
  data = { ...order, client_secret: "stripe-secret" };
  const stripe = await call("order", { number });
  assert.equal(stripe.data.webOnly, true);
  assert.doesNotMatch(JSON.stringify(stripe), /stripe-secret/);
  for (const path of ["desktop/gpt-topup.mjs", "desktop/chatgpt-session.mjs", "desktop/topup-quote.mjs",
    "renderer/components/GptTopupView.tsx", "renderer/components/TopupRedeem.tsx"]) {
    const source = await readFile(new URL("../" + path, import.meta.url), "utf8");
    assert.doesNotMatch(source, /node:fs|app-file|writeFile|console\.|localStorage|sessionStorage|indexedDB|updateSettings/);
  }
});
