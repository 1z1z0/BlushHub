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
  isValidCurrencyAmount,
  parseSafePaymentForm,
  validateSafePaymentUrl,
} from "../desktop/recharge.mjs";
import { createSettingsStore } from "../desktop/settings.mjs";

const PROJECT_ROOT = fileURLToPath(new URL("..", import.meta.url));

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
