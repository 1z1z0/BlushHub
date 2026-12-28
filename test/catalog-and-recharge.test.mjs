import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { fileExists } from "../desktop/app-file.mjs";
import { loadFullCatalog, modelMatchesClient, resolveClientCredential } from "../desktop/catalog.mjs";
import {
  createRechargeClient,
  getBalanceUnit,
  isValidCurrencyAmount,
  parseSafePaymentForm,
  validateSafePaymentUrl,
} from "../desktop/recharge.mjs";
import { createSettingsStore } from "../desktop/settings.mjs";

const PROJECT_ROOT = fileURLToPath(new URL("..", import.meta.url));

test("account credits use the site's public unit independently of payment currency", async () => {
  const { formatBalance } = await import("../renderer/types/blushHub.ts");
  const unit = await getBalanceUnit("https://demo.example", async (url, options) => {
    assert.equal(url.href, "https://demo.example/api/v1/settings/public");
    assert.equal(options.credentials, "omit");
    assert.equal(options.redirect, "error");
    return Response.json({ code: 0, data: { balance_unit_symbol: "✦", balance_unit_name: "积分", other: true } });
  });
  assert.deepEqual(unit, { symbol: "✦", name: "积分" });
  assert.equal(formatBalance(23, unit), "✦\u206023.00");
  assert.equal(formatBalance(0.000012), "🍥\u20600.000012");
  assert.equal(formatBalance(-1.5), "-🍥\u20601.50");
  assert.equal(await getBalanceUnit("https://demo.example", async () => new Response(null, { status: 503 })), null);
});

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("loadFullCatalog merges permitted groups, marketplace models, and exclusive group fallback", async () => {
  const gateway = {
    origin: "https://blushapi.com",
    apiKey: "sk-desktop-composite",
    capabilities: null,
  };

  const calls = [];
  const fakeFetch = async (url) => {
    const u = new URL(String(url));
    calls.push(u.pathname + u.search);
    if (u.pathname === "/api/v1/desktop/catalog" && !u.search) {
      return jsonResponse(200, {
        code: 0,
        data: {
          active_group_id: 24,
          groups: [
            { id: 24, name: "OpenAI Responses", rate_multiplier: 0.08 },
            { id: 10, name: "Claude Code VIP", rate_multiplier: 0.25 },
            { id: 99, name: "Private Gemini", rate_multiplier: 0.1 },
          ],
          models: [{ id: "gpt-5.4", protocols: ["openai_responses"] }],
          capabilities: {
            stateless_group_routing: true,
            group_header: "X-Blush-Group-Id",
            desktop_recharge: true,
            client_keys: true,
          },
        },
      });
    }
    if (u.pathname === "/api/v1/marketplace/models") {
      return jsonResponse(200, {
        code: 0,
        data: [
          {
            id: 10,
            name: "Claude Code VIP",
            models: [{ id: "claude-sonnet-4-6", protocols: ["anthropic_messages"] }],
          },
        ],
      });
    }
    if (u.pathname === "/api/v1/desktop/catalog" && u.search === "?group_id=99") {
      return jsonResponse(200, {
        code: 0,
        data: {
          active_group_id: 99,
          groups: [],
          models: [{ id: "gemini-2.5-pro", protocols: ["gemini_generate_content"] }],
        },
      });
    }
    return jsonResponse(404, { code: 404 });
  };

  const res = await loadFullCatalog(gateway, fakeFetch);
  assert.equal(res.ok, true);
  assert.equal(res.catalog.groups.length, 3);
  assert.equal(res.catalog.capabilities.clientKeys, true);

  const [codexGrp, claudeGrp, geminiGrp] = res.catalog.groups;
  assert.equal(modelMatchesClient(codexGrp.models[0], "codex"), true);
  assert.equal(modelMatchesClient(codexGrp.models[0], "claude-code"), false);
  assert.equal(modelMatchesClient(codexGrp.models[0], "claude-desktop"), false);
  assert.equal(modelMatchesClient(claudeGrp.models[0], "claude-code"), true);
  assert.equal(modelMatchesClient(claudeGrp.models[0], "claude-desktop"), true);
  assert.equal(modelMatchesClient(geminiGrp.models[0], "antigravity", { wireProtocol: "genai" }), true);
  assert.equal(modelMatchesClient(geminiGrp.models[0], "antigravity", { wireProtocol: "openai" }), false);
  assert.equal(
    modelMatchesClient({ id: "deepseek-flash", protocols: ["anthropic_messages"] }, "claude-desktop"),
    true,
  );
  assert.equal(
    modelMatchesClient({ id: "deepseek-v4", protocols: ["openai_chat_completions"] }, "antigravity", {
      wireProtocol: "openai",
    }),
    true,
  );
});

test("resolveClientCredential prefers custom key, uses /desktop/client-keys, and falls back on 404", async () => {
  const gateway = {
    origin: "https://blushapi.com",
    apiKey: "sk-desktop-30d",
    capabilities: { groupHeader: "X-Blush-Group-Id" },
  };

  // 1. Custom key priority
  const customRes = await resolveClientCredential(
    gateway,
    { client: "codex", groupId: 24, customApiKey: "sk-user-permanent-key" },
    async () => {
      throw new Error("should not fetch when custom key is set");
    },
  );
  assert.equal(customRes.ok, true);
  assert.equal(customRes.mode, "custom_key");
  assert.equal(customRes.apiKey, "sk-user-permanent-key");

  // 2. Dedicated single-group key issued by upgraded BlushAPI backend
  let clientKeyPostCount = 0;
  const dedicatedRes = await resolveClientCredential(
    gateway,
    { client: "claude", groupId: 10 },
    async (url) => {
      clientKeyPostCount += 1;
      assert.equal(new URL(String(url)).pathname, "/api/v1/desktop/client-keys");
      return jsonResponse(200, {
        code: 0,
        data: { api_key: "sk-issued-permanent", name: "BlushHub · Claude Code (Claude #10)", reused: false },
      });
    },
  );
  assert.equal(clientKeyPostCount, 1);
  assert.equal(dedicatedRes.ok, true);
  assert.equal(dedicatedRes.mode, "dedicated_key");
  assert.equal(dedicatedRes.apiKey, "sk-issued-permanent");
  assert.equal(dedicatedRes.groupHeader, null);

  // 3. 404 fallback on pre-upgrade BlushAPI server
  const switchedGroups = [];
  const fallbackRes = await resolveClientCredential(
    gateway,
    { client: "antigravity", groupId: 36 },
    async (url) => {
      const u = new URL(String(url));
      if (u.pathname === "/api/v1/desktop/client-keys") return jsonResponse(404, { message: "not found" });
      if (u.pathname === "/api/v1/desktop/group") {
        switchedGroups.push(36);
        return new Response(null, { status: 204 });
      }
      return jsonResponse(500, {});
    },
  );
  assert.equal(fallbackRes.ok, true);
  assert.equal(fallbackRes.mode, "desktop_composite_fallback");
  assert.equal(fallbackRes.apiKey, "sk-desktop-30d");
  assert.deepEqual(fallbackRes.groupHeader, { name: "X-Blush-Group-Id", value: "36" });
  assert.deepEqual(switchedGroups, [36]);
});

test("createSettingsStore masks customApiKey across getPublic while preserving raw key internally", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blushhub-settings-test-"));
  try {
    const store = createSettingsStore(join(dir, "settings.json"));
    await store.load();
    const updated = await store.update({
      theme: "light",
      customApiKey: "sk-super-secret-value-9876",
      toolSelections: {
        claude: { groupId: 10, modelId: "claude-sonnet-4-6", opusModelId: "claude-opus-4-6" },
        "claude-desktop": { groupId: 50, mode: "proxy", sonnetModelId: "deepseek-flash" },
        antigravity: { groupId: 36, wireProtocol: "openai", modelId: "deepseek-v4", selectedModels: ["deepseek-v4"] },
      },
    });
    assert.equal(updated.ok, true);
    assert.equal(updated.settings.hasCustomApiKey, true);
    assert.equal(updated.settings.customApiKey, "");
    assert.equal(updated.settings.customApiKeyMasked, "sk-sup••••9876");
    assert.equal(store.get().customApiKey, "sk-super-secret-value-9876");
    assert.equal(updated.settings.toolSelections["claude-code"].modelId, "claude-sonnet-4-6");
    assert.equal(updated.settings.toolSelections["claude-desktop"].mode, "proxy");
    assert.equal(updated.settings.toolSelections.antigravity.wireProtocol, "openai");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("recharge client validates SSRF-safe payment URLs, creates idempotent orders, and redeems codes", async () => {
  assert.equal(isValidCurrencyAmount("50.25", "CNY"), true);
  assert.equal(isValidCurrencyAmount("50.259", "CNY"), false);
  assert.equal(isValidCurrencyAmount("100", "JPY"), true);
  assert.equal(isValidCurrencyAmount("100.5", "JPY"), false);

  assert.equal(
    validateSafePaymentUrl("https://openapi.alipay.com/gateway.do?charset=utf-8", { gatewayOrigin: "https://blushapi.com" }),
    "https://openapi.alipay.com/gateway.do?charset=utf-8",
  );
  assert.equal(validateSafePaymentUrl("https://192.168.1.1/pay"), null);
  assert.equal(validateSafePaymentUrl("http://openapi.alipay.com/gateway.do"), null);

  const form = parseSafePaymentForm(
    '<form action="https://openapi.alipay.com/gateway.do" method="post"><input type="hidden" name="biz_content" value="{&quot;a&quot;:1}"></form>',
  );
  assert.equal(form?.kind, "form");
  assert.equal(form?.fields[0]?.value, '{"a":1}');

  let seenIdempotencyKey = "";
  const client = createRechargeClient({
    getGateway: () => ({
      origin: "https://blushapi.com",
      baseUrl: "https://blushapi.com/v1",
      apiKey: "sk-desktop-token",
      capabilities: { desktopRecharge: true },
    }),
    fetcher: async (url, init) => {
      const u = new URL(String(url));
      if (u.pathname === "/api/v1/desktop/recharge/orders" && init.method === "POST") {
        seenIdempotencyKey = init.headers["Idempotency-Key"] || "";
        return jsonResponse(200, {
          code: 0,
          data: {
            order_id: 1001,
            out_trade_no: "TR20261223001",
            amount: 50,
            pay_amount: 50,
            currency: "CNY",
            status: "PENDING",
            qr_code: "weixin://wxpay/bizpayurl?pr=test123",
            pay_url: "https://pay.blushapi.com/checkout/1001",
          },
        });
      }
      if (u.pathname === "/api/v1/desktop/recharge/redeem" && init.method === "POST") {
        return jsonResponse(200, {
          code: 0,
          message: "兑换成功",
          data: { id: 7, type: "balance", value: 25, status: "used" },
        });
      }
      return jsonResponse(404, {});
    },
  });

  const orderRes = await client.createOrder({ orderType: "balance", amount: "50", paymentType: "wxpay" });
  assert.equal(orderRes.ok, true);
  assert.match(seenIdempotencyKey, /^blushhub-/);
  assert.equal(orderRes.order.qrCode, "weixin://wxpay/bizpayurl?pr=test123");
  assert.equal(orderRes.order.hasPaymentWindow, true);
  assert.equal(client.getOrderPaymentUrl("1001"), "https://pay.blushapi.com/checkout/1001");

  const redeemRes = await client.redeemCode("BLUSH-GIFT-2026");
  assert.equal(redeemRes.ok, true);
  assert.equal(redeemRes.receipt.value, 25);
});

test("web_jwt session loads /groups/available catalog, provisions /api/v1/keys single-group key, and routes recharge to /api/v1/payment/*", async () => {
  const webGateway = {
    origin: "https://blushapi.com",
    baseUrl: "https://blushapi.com/v1",
    credentialKind: "web_jwt",
    apiKey: "eyJhbGciOiJIUzI1NiJ9.webjwt",
    capabilities: { desktopRecharge: true },
  };

  const catRes = await loadFullCatalog(webGateway, async (url) => {
    const u = new URL(String(url));
    if (u.pathname === "/api/v1/groups/available") {
      return jsonResponse(200, {
        code: 0,
        data: [
          {
            id: 24,
            name: "Codex Team",
            rate_multiplier: 0.1,
            allowed_protocols: ["openai_responses"],
            models: ["gpt-5.4"],
          },
        ],
      });
    }
    if (u.pathname === "/api/v1/groups/rates") {
      return jsonResponse(200, { code: 0, data: { "24": 0.07 } });
    }
    return jsonResponse(200, { code: 0, data: [] });
  });
  assert.equal(catRes.ok, true);
  assert.equal(catRes.catalog.groups[0].rate, 0.07);
  assert.equal(modelMatchesClient(catRes.catalog.groups[0].models[0], "codex"), true);

  let createdPayload = null;
  const keyRes = await resolveClientCredential(
    webGateway,
    { client: "codex", groupId: 24, groupName: "Codex Team" },
    async (url, init) => {
      const u = new URL(String(url));
      if (u.pathname === "/api/v1/keys" && (!init?.method || init.method === "GET")) {
        return jsonResponse(200, { code: 0, data: { items: [] } });
      }
      if (u.pathname === "/api/v1/keys" && init?.method === "POST") {
        createdPayload = JSON.parse(init.body);
        return jsonResponse(200, {
          code: 0,
          data: { id: 88, name: createdPayload.name, key: "sk-web-permanent-123" },
        });
      }
      return jsonResponse(404, {});
    },
  );
  assert.equal(keyRes.ok, true);
  assert.equal(keyRes.mode, "dedicated_key");
  assert.equal(keyRes.apiKey, "sk-web-permanent-123");
  assert.equal(createdPayload.is_composite, false);
  assert.equal(createdPayload.group_id, 24);

  let paymentInfoCalled = false;
  const webRecharge = createRechargeClient({
    getGateway: () => webGateway,
    fetcher: async (url) => {
      if (new URL(String(url)).pathname === "/api/v1/payment/checkout-info") {
        paymentInfoCalled = true;
        return jsonResponse(200, {
          code: 0,
          data: { base_currency: "CNY", methods: [{ type: "alipay", name: "支付宝" }], plans: [] },
        });
      }
      return jsonResponse(404, {});
    },
  });
  const infoRes = await webRecharge.getInfo();
  assert.equal(infoRes.ok, true);
  assert.equal(paymentInfoCalled, true);
});

test("IPC channel parity, BlushNext UI assets, and strict CSP/security compliance", async () => {
  const preloadSrc = await readFile(join(PROJECT_ROOT, "desktop", "preload.cjs"), "utf8");
  const mainSrc = await readFile(join(PROJECT_ROOT, "desktop", "main.mjs"), "utf8");

  const invokedChannels = [...preloadSrc.matchAll(/ipcRenderer\.invoke\("([^"]+)"/g)].map((m) => m[1]);
  const handledChannels = new Set([...mainSrc.matchAll(/handleTrusted\("([^"]+)"/g)].map((m) => m[1]));
  assert.ok(invokedChannels.length >= 20);
  for (const ch of invokedChannels) {
    assert.equal(handledChannels.has(ch), true, `Missing main-process handler for IPC channel: ${ch}`);
  }

  const requiredRendererFiles = [
    "index.html",
    "main.tsx",
    "App.tsx",
    "App.module.css",
    "types/blushHub.ts",
    "components/AuthStage.tsx",
    "components/ToolsView.tsx",
    "components/GptTopupView.tsx",
    "components/TopupRedeem.tsx",
    "components/topupState.ts",
    "components/BillingView.tsx",
    "components/SettingsView.tsx",
    "components/ToastRegion.tsx",
    "ui/Blush.tsx",
    "ui/theme.css",
    "ui/RechargePanel.tsx",
    "ui/RechargePanel.module.css",
    "ui/Settings.module.css",
    "ui/qrCode.ts",
    "ui/fonts/GoogleSansFlex.ttf",
    "ui/fonts/OFL.txt",
    "ui/brand-icons/openai.svg",
    "ui/brand-icons/anthropic.svg",
    "ui/brand-icons/google.svg",
  ];

  for (const relPath of requiredRendererFiles) {
    const fullPath = join(PROJECT_ROOT, "renderer", relPath);
    assert.equal(await fileExists(fullPath), true, `Missing renderer asset: ${relPath}`);
    if (relPath.endsWith(".ttf")) continue;
    const content = await readFile(fullPath, "utf8");
    if (relPath.endsWith(".ts") || relPath.endsWith(".tsx") || relPath.endsWith(".html")) {
      assert.equal(/\.innerHTML\s*=/.test(content), false, `Forbidden innerHTML assignment in ${relPath}`);
      assert.equal(/dangerouslySetInnerHTML/.test(content), false, `Forbidden dangerouslySetInnerHTML in ${relPath}`);
    }
    if (relPath.endsWith(".html")) {
      assert.equal(/\sstyle="/i.test(content), false, `Forbidden inline style attribute in ${relPath}`);
      assert.equal(content.includes("Content-Security-Policy"), true, "Missing CSP meta tag in index.html");
    }
    if (relPath.endsWith(".css")) {
      assert.equal(/transition\s*:\s*all\b/i.test(content), false, `Forbidden transition: all in ${relPath}`);
    }
  }
});

test("Round 1 adversarial regressions: catalog object errors, Codex responses requirement, scoped encrypted settings, sparse recharge polls, and auth refresh/logout races", async () => {
  const { createDesktopAuth } = await import("../desktop/auth.mjs");

  // 1. Codex requires openai_responses (rejects chat-completions-only models)
  assert.equal(
    modelMatchesClient({ id: "chat-only-model", protocols: ["openai_chat_completions"] }, "codex"),
    false,
  );
  assert.equal(
    modelMatchesClient({ id: "gpt-5.4", protocols: ["openai_responses"] }, "codex"),
    true,
  );

  // 2. Structured object error from gateway is normalized to plain string (never crashes React JSX)
  const objErrRes = await loadFullCatalog(
    { origin: "https://blushapi.com", apiKey: "sk-x", credentialKind: "web_jwt" },
    async () => jsonResponse(403, { code: 403, message: { nested: "oops" }, detail: { message: "分组已停用" } }),
  );
  assert.equal(objErrRes.ok, false);
  assert.equal(typeof objErrRes.error, "string");
  assert.equal(objErrRes.error, "分组已停用");

  // 3. resolveWebJwtClientKey does NOT silently hijack unrelated personal keys on HTTP 503
  const hijackRes = await resolveClientCredential(
    { origin: "https://blushapi.com", apiKey: "jwt-tok", credentialKind: "web_jwt" },
    { client: "codex", groupId: 24, groupName: "Codex" },
    async (url, init) => {
      const u = new URL(String(url));
      if (u.pathname === "/api/v1/keys" && (!init?.method || init.method === "GET")) {
        return jsonResponse(200, {
          code: 0,
          data: {
            items: [
              { id: 1, name: "My Personal App Key", group_id: 24, status: "active", key: "sk-personal-unrelated-123" },
            ],
          },
        });
      }
      return jsonResponse(503, { code: 503, message: "service busy" });
    },
  );
  assert.equal(hijackRes.ok, false);

  // 4. Scoped & safeStorage-encrypted customApiKey prevents cross-gateway/cross-account leakage
  const dir = await mkdtemp(join(tmpdir(), "blushhub-scoped-settings-"));
  try {
    const mockSafeStorage = {
      isEncryptionAvailable: () => true,
      encryptString: (s) => Buffer.from(`ENC:${s}`, "utf8"),
      decryptString: (b) => b.toString("utf8").replace(/^ENC:/, ""),
    };
    const settingsFile = join(dir, "settings.json");
    const store = createSettingsStore(settingsFile, { safeStorage: mockSafeStorage });
    await store.load();
    await store.update(
      { customApiKey: "sk-site-a-secret-key-9999" },
      { activeScope: { origin: "https://site-a.example", accountId: "101" } },
    );
    const rawDisk = await readFile(settingsFile, "utf8");
    assert.equal(rawDisk.includes("sk-site-a-secret-key-9999"), false, "custom key must not be plaintext on disk");
    assert.equal(
      store.getScopedCustomApiKey({ origin: "https://site-a.example", accountId: "101" }),
      "sk-site-a-secret-key-9999",
    );
    assert.equal(
      store.getScopedCustomApiKey({ origin: "https://site-b.example", accountId: "101" }),
      "",
      "different gateway origin must not inherit site A key",
    );
    assert.equal(
      store.getScopedCustomApiKey({ origin: "https://site-a.example", accountId: "202" }),
      "",
      "different account must not inherit account A key",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  // 5. Recharge rejects unsafe/SSRF pay_url, allows third-party HTTPS EasyPay cashiers, and preserves metadata on sparse status polls
  const rc = createRechargeClient({
    getGateway: () => ({
      origin: "https://blushapi.com",
      baseUrl: "https://blushapi.com/v1",
      apiKey: "sk-tok",
      capabilities: { desktopRecharge: true },
    }),
    fetcher: async (url, init) => {
      const u = new URL(String(url));
      if (u.pathname.endsWith("/orders") && init?.method === "POST") {
        return jsonResponse(200, {
          code: 0,
          data: {
            order_id: 500,
            order_type: "subscription",
            plan_id: 9,
            plan_name: "Pro 月卡",
            amount: 99,
            pay_amount: 99,
            currency: "CNY",
            status: "PENDING",
            pay_url: "http://evil-cleartext-host.example/phish",
          },
        });
      }
      if (u.pathname.endsWith("/orders/500")) {
        return jsonResponse(200, { code: 0, data: { order_id: 500, status: "PAID" } });
      }
      return jsonResponse(404, {});
    },
  });
  const created = await rc.createOrder({ orderType: "subscription", planId: 9, paymentType: "alipay" });
  assert.equal(created.ok, true);
  assert.equal(created.order.payUrl, null, "unsafe cleartext http pay_url must be blocked");
  assert.equal(
    validateSafePaymentUrl("https://evil-untrusted-host.example/phish", {
      gatewayOrigin: "https://blushapi.com",
      restrictToTrustedHosts: true,
    }),
    null,
    "strict trusted-host mode must block unrelated third-party hosts",
  );
  assert.equal(created.order.outTradeNo, null, "missing outTradeNo must remain null");
  const polled = await rc.getOrder("500");
  assert.equal(polled.ok, true);
  assert.equal(polled.order.status, "PAID");
  assert.equal(polled.order.orderType, "subscription", "sparse poll must not clobber orderType to balance");
  assert.equal(polled.order.amount, 99, "sparse poll must not clobber amount to null/0");

  // 6. Auth refresh: transient 503 preserves saved login, and signOut during in-flight refresh never resurrects session
  let storedRecord = {
    origin: "https://blushapi.com",
    credentialKind: "web_jwt",
    apiKey: "jwt-old-access-token",
    refreshToken: "rt-1",
    modelId: "default",
    expiresAt: "2099-01-01T00:00:00.000Z",
    accountId: "42",
  };
  const fakeStore = {
    async load() { return storedRecord; },
    async save(r) { storedRecord = r; },
    async clear() { storedRecord = null; },
  };
  let meCall = 0;
  let releaseSecondMe;
  const secondMeGate = new Promise((r) => { releaseSecondMe = r; });

  const auth503 = createDesktopAuth({
    origin: "https://blushapi.com",
    store: fakeStore,
    openExternal: async () => {},
    fetcher: async (url) => {
      const p = new URL(String(url)).pathname;
      if (p === "/api/v1/auth/me") return jsonResponse(401, { code: 401 });
      if (p === "/api/v1/auth/refresh") return jsonResponse(503, { code: 503 });
      return jsonResponse(404, {});
    },
  });
  const restored503 = await auth503.restore();
  assert.equal(restored503.state, "signed-out");
  assert.equal(restored503.canRetrySaved, true);
  assert.ok(storedRecord, "transient 503 on refresh must NOT delete saved credentials");
  auth503.close();

  const authRace = createDesktopAuth({
    origin: "https://blushapi.com",
    store: fakeStore,
    openExternal: async () => {},
    fetcher: async (url, init) => {
      const p = new URL(String(url)).pathname;
      if (p === "/api/v1/auth/me") {
        meCall += 1;
        if (meCall === 1) {
          return jsonResponse(200, { code: 0, data: { id: 42, username: "alice", balance: 10 } });
        }
        if (meCall === 2) {
          return jsonResponse(401, { code: 401 });
        }
        await secondMeGate;
        if (init?.signal?.aborted) throw new Error("aborted");
        return jsonResponse(200, { code: 0, data: { id: 42, username: "alice", balance: 20 } });
      }
      if (p === "/api/v1/auth/refresh") {
        return jsonResponse(200, { code: 0, data: { access_token: "jwt-rotated-access", refresh_token: "rt-2" } });
      }
      if (p === "/api/v1/auth/logout") {
        return jsonResponse(200, { code: 0, data: {} });
      }
      return jsonResponse(404, {});
    },
  });
  await authRace.restore();
  const refreshPromise = authRace.refreshProfile();
  await new Promise((r) => setTimeout(r, 20));
  const signOutPromise = authRace.signOut();
  releaseSecondMe();
  await Promise.all([refreshPromise, signOutPromise]);
  assert.equal(storedRecord, null, "delayed refresh after signOut must NOT recreate saved session");
  authRace.close();
});

test("Round 2 regressions: revoked refresh no-deadlock, empty accountId key isolation, sparse listOrders & __proto__ reason", async () => {
  const { createDesktopAuth } = await import("../desktop/auth.mjs");
  // 1. Revoked session on refreshProfile (me 401 -> refresh 401) must settle cleanly without self-deadlock
  let saved = {
    credentialKind: "web_jwt",
    origin: "https://blushapi.com",
    apiKey: "jwt-1",
    refreshToken: "rt-1",
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  };
  let meCalls = 0;
  const authRevoked = createDesktopAuth({
    origin: "https://blushapi.com",
    store: {
      load: async () => saved,
      save: async (rec) => { saved = rec; },
      clear: async () => { saved = null; },
    },
    openExternal: async () => {},
    fetcher: async (url) => {
      const p = new URL(String(url)).pathname;
      if (p === "/api/v1/auth/me") {
        meCalls += 1;
        if (meCalls === 1) return jsonResponse(200, { code: 0, data: { id: 7, username: "bob", balance: 5 } });
        return jsonResponse(401, { code: 401 });
      }
      if (p === "/api/v1/auth/refresh") return jsonResponse(401, { code: 401, message: "revoked" });
      return jsonResponse(404, {});
    },
  });
  const restoredRevoked = await authRevoked.restore();
  assert.equal(restoredRevoked.state, "signed-in");
  const revokedStatus = await authRevoked.refreshProfile();
  assert.equal(revokedStatus.state, "signed-out");
  assert.equal(saved, null);
  authRevoked.close();

  // 2. Empty accountId cannot share or save custom keys, and safeStorage outage preserves ciphertext
  const dir = await mkdtemp(join(tmpdir(), "blushhub-r2-settings-"));
  try {
    const file = join(dir, "settings.json");
    let available = true;
    const fakeSafe = {
      isEncryptionAvailable: () => available,
      encryptString: (s) => Buffer.from(`ENC:${s}`, "utf8"),
      decryptString: (b) => b.toString("utf8").replace(/^ENC:/, ""),
    };
    const store1 = createSettingsStore(file, { safeStorage: fakeSafe });
    await store1.load();
    const rejectEmpty = await store1.update(
      { customApiKey: "sk-empty-test" },
      { activeScope: { origin: "https://blushapi.com", accountId: "" } },
    );
    assert.equal(rejectEmpty.ok, false);

    const okSave = await store1.update(
      { customApiKey: "sk-valid-key" },
      { activeScope: { origin: "https://blushapi.com", accountId: "u1" } },
    );
    assert.equal(okSave.ok, true);
    assert.equal(store1.getScopedCustomApiKey({ origin: "https://blushapi.com", accountId: "" }), "");

    // Temporarily unavailable safeStorage preserves ciphertext across unrelated theme updates
    available = false;
    const store2 = createSettingsStore(file, { safeStorage: fakeSafe });
    await store2.load();
    assert.equal(store2.getPublic({ origin: "https://blushapi.com", accountId: "u1" }).customApiKeyStorageError, true);
    await store2.update({ theme: "light" });
    available = true;
    const store3 = createSettingsStore(file, { safeStorage: fakeSafe });
    await store3.load();
    assert.equal(store3.getScopedCustomApiKey({ origin: "https://blushapi.com", accountId: "u1" }), "sk-valid-key");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  // 3. Recharge: sparse listOrders preserves active payment target & __proto__ reason stays safe string
  const recharge = createRechargeClient({
    getGateway: () => ({
      origin: "https://blushapi.com",
      baseUrl: "https://blushapi.com/v1",
      apiKey: "jwt-1",
      credentialKind: "web_jwt",
      accountId: "42",
      sessionGeneration: 1,
    }),
    fetcher: async (url, init) => {
      const p = new URL(String(url)).pathname;
      if (p === "/api/v1/payment/orders" && init?.method === "POST") {
        return jsonResponse(200, {
          code: 0,
          data: {
            order_id: 500,
            out_trade_no: "TX500",
            order_type: "subscription",
            plan_name: "Pro",
            amount: 50,
            pay_amount: 50,
            status: "PENDING",
            pay_url: "https://blushapi.com/pay/500",
          },
        });
      }
      if (p === "/api/v1/payment/orders/my") {
        return jsonResponse(200, {
          code: 0,
          data: { orders: [{ order_id: 500, status: "PENDING" }], total: 1, page: 1, page_size: 10 },
        });
      }
      if (p === "/api/v1/payment/orders/500") {
        return jsonResponse(200, { code: 0, data: { order_id: 500, status: "PENDING" } });
      }
      if (p === "/api/v1/payment/orders/verify") {
        return jsonResponse(200, { code: 0, data: { out_trade_no: "TX500", status: "COMPLETED" } });
      }
      if (p === "/api/v1/payment/orders/bad") {
        return jsonResponse(400, { code: 400, reason: "__proto__", message: "bad" });
      }
      return jsonResponse(404, {});
    },
  });
  const created = await recharge.createOrder({ orderType: "subscription", planId: 1, paymentType: "alipay" });
  assert.equal(created.ok, true);
  await recharge.listOrders({ page: 1, pageSize: 10 });
  assert.equal(recharge.getOrderPaymentUrl("500"), "https://blushapi.com/pay/500", "sparse listOrders must not erase active payment target");
  const polled = await recharge.getOrder("500");
  assert.equal(polled.order.orderType, "subscription");
  assert.equal(polled.order.amount, 50);
  const verified = await recharge.verifyOrder("TX500");
  assert.equal(verified.ok, true);
  assert.equal(verified.order.orderId, "500", "tradeNo-only verify must map back to canonical orderId");
  const protoErr = await recharge.getOrder("bad");
  assert.equal(typeof protoErr.error, "string");
});

test("EasyPay third-party HTTPS cashier URLs open in isolated payment window, survive ERR_ABORTED redirects, and flag webOnly client_secret orders", async () => {
  const { createPaymentWindowController } = await import("../desktop/payment-window.mjs");
  const easypayUrl = "https://pay.easypay-cashier.cn/submit.php?pid=1001&type=alipay&out_trade_no=tr_20261228test";

  let orderPayload = {
    order_id: 901,
    out_trade_no: "tr_20261228test",
    order_type: "balance",
    amount: 500,
    pay_amount: 50,
    currency: "CNY",
    payment_type: "alipay",
    status: "PENDING",
    pay_url: easypayUrl,
    expires_at: new Date(Date.now() + 1800_000).toISOString(),
  };

  const client = createRechargeClient({
    getGateway: () => ({
      origin: "https://blushapi.com",
      baseUrl: "https://blushapi.com/v1",
      credentialKind: "web_jwt",
      apiKey: "jwt-easypay",
      accountId: "42",
      sessionGeneration: 1,
    }),
    fetcher: async (url, init) => {
      const p = new URL(String(url)).pathname;
      if (p === "/api/v1/payment/orders" && init?.method === "POST") {
        return jsonResponse(200, { code: 0, data: orderPayload });
      }
      return jsonResponse(404, {});
    },
  });

  // 1. Third-party EasyPay HTTPS pay_url is accepted and produces a valid payment window target
  const res = await client.createOrder({ orderType: "balance", amount: 50, paymentType: "alipay" });
  assert.equal(res.ok, true);
  assert.equal(res.order.payUrl, easypayUrl);
  assert.equal(res.order.hasPaymentWindow, true);
  assert.equal(res.order.hasExternalPayment, true);
  assert.equal(client.getOrderPaymentUrl("901"), easypayUrl);

  // 2. Payment window opens EasyPay URL, survives ERR_ABORTED form/JS redirects, and guards unsafe navigations
  const listeners = new Map();
  let destroyed = false;
  let windowOpenHandler = null;
  let loadedUrl = null;
  const controller = createPaymentWindowController({
    createBrowserWindow: () => ({
      isDestroyed: () => destroyed,
      destroy: () => { destroyed = true; },
      setMenuBarVisibility: () => {},
      setTitle: () => {},
      on: () => {},
      webContents: {
        session: { setPermissionRequestHandler: () => {}, clearStorageData: async () => {} },
        setWindowOpenHandler: (fn) => { windowOpenHandler = fn; },
        on: (event, fn) => { listeners.set(event, fn); },
      },
      loadURL: async (url) => {
        loadedUrl = url;
        const err = new Error("ERR_ABORTED (-3) loading");
        err.code = "ERR_ABORTED";
        err.errno = -3;
        throw err;
      },
    }),
    getParentWindow: () => null,
    getPaymentTarget: (orderId) => client.getOrderPaymentTarget(orderId),
  });

  const openRes = await controller.open("901");
  assert.equal(openRes.ok, true, "ERR_ABORTED from EasyPay submit.php redirect must not fail or close checkout window");
  assert.equal(loadedUrl, easypayUrl);
  assert.equal(destroyed, false);
  assert.equal(controller.getActiveOrderId(), "901");

  // Navigation guard allows public HTTPS upstream redirects & blocks unsafe/private URLs
  const navHandler = listeners.get("will-navigate");
  const redirectHandler = listeners.get("will-redirect");
  assert.equal(typeof navHandler, "function");
  assert.equal(typeof redirectHandler, "function");

  let prevented = false;
  redirectHandler({ preventDefault: () => { prevented = true; } }, "https://upstream.alipay-gateway.cn/pay/123");
  assert.equal(prevented, false, "public HTTPS cashier redirect must be allowed");

  prevented = false;
  navHandler({ preventDefault: () => { prevented = true; } }, "alipays://platformapi/startapp?saId=10000007");
  assert.equal(prevented, true, "custom app URI schemes must be blocked inside desktop checkout window");

  prevented = false;
  navHandler({ preventDefault: () => { prevented = true; } }, "https://192.168.1.10/admin");
  assert.equal(prevented, true, "private LAN IPs must remain blocked");

  prevented = false;
  navHandler({ preventDefault: () => { prevented = true; } }, "http://pay.easypay-cashier.cn/downgrade");
  assert.equal(prevented, true, "cleartext HTTP downgrade must remain blocked");

  assert.deepEqual(windowOpenHandler({ url: "https://127.0.0.1/ssrf" }), { action: "deny" });

  // 3. client_secret orders are marked webOnly without leaking the secret
  orderPayload = {
    order_id: 902,
    out_trade_no: "tr_20261228stripe",
    order_type: "balance",
    amount: 500,
    pay_amount: 50,
    currency: "CNY",
    payment_type: "alipay",
    status: "PENDING",
    client_secret: "pi_secret_do_not_expose",
    expires_at: new Date(Date.now() + 1800_000).toISOString(),
  };
  const webOnlyRes = await client.createOrder({ orderType: "balance", amount: 50, paymentType: "alipay" });
  assert.equal(webOnlyRes.ok, true);
  assert.equal(webOnlyRes.order.webOnly, true);
  assert.equal(webOnlyRes.order.hasPaymentWindow, false);
  assert.doesNotMatch(JSON.stringify(webOnlyRes), /pi_secret_do_not_expose/);

  // 4. SSRF / credentialed / non-443 payment URLs remain strictly rejected
  assert.equal(validateSafePaymentUrl("https://user:pass@pay.easypay-cashier.cn/submit.php", { gatewayOrigin: "https://blushapi.com" }), null);
  assert.equal(validateSafePaymentUrl("https://pay.easypay-cashier.cn:8443/submit.php", { gatewayOrigin: "https://blushapi.com" }), null);
  assert.equal(validateSafePaymentUrl("https://10.0.0.5/submit.php", { gatewayOrigin: "https://blushapi.com" }), null);
  assert.equal(validateSafePaymentUrl("https://service.local/submit.php", { gatewayOrigin: "https://blushapi.com" }), null);
});
