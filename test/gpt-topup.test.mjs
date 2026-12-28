import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createGptTopupController,
  DEFAULT_GPT_TOPUP_CONFIG,
  maskCdkCode,
  normalizeRemoteTopupConfig,
  validateSafeTopupUrl,
} from "../desktop/gpt-topup.mjs";

function buildFakeJwt(payloadObj) {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(payloadObj)).toString("base64url");
  return `${header}.${payload}.fakesignature123456`;
}

test("createGptTopupController opens isolated windows, masks CDKs without storing tokens, supports hot-swap config, and verifies upgrade", async () => {
  assert.equal(validateSafeTopupUrl("https://upgpts.com/recharge/"), "https://upgpts.com/recharge/");
  assert.equal(validateSafeTopupUrl("http://upgpts.com/recharge/"), null);
  assert.equal(validateSafeTopupUrl("https://192.168.1.5/recharge"), null);
  assert.equal(maskCdkCode("ABCD1234EFGH5678"), "ABCD••••5678");

  const customCfg = normalizeRemoteTopupConfig({
    providerName: "Blush 自营直充",
    buyUrl: "https://shop.blushapi.com/gpt",
    redeemUrl: "https://redeem.blushapi.com/",
    plans: [
      {
        id: "plus_ph",
        title: "ChatGPT Plus 菲区特惠",
        priceLabel: "¥118",
        targetTier: "plus",
        features: ["新号特惠"],
      },
    ],
  });
  assert.ok(customCfg);
  assert.equal(customCfg.plans[0].buyUrl, "https://shop.blushapi.com/gpt");

  const dir = await mkdtemp(join(tmpdir(), "blushhub-gpt-topup-test-"));
  const ordersFile = join(dir, "gpt-topup-orders.json");
  let loadedUrls = [];

  try {
    const fakeWin = {
      isDestroyed: () => false,
      setMenuBarVisibility() {},
      show() {},
      focus() {},
      close() {},
      on() {},
      webContents: {
        session: { setPermissionRequestHandler() {} },
        setWindowOpenHandler() {},
        on() {},
      },
      async loadURL(url) {
        loadedUrls.push(url);
      },
    };

    const ctrl = createGptTopupController({
      ordersFilePath: ordersFile,
      createBrowserWindow: () => fakeWin,
      getParentWindow: () => null,
      openExternal: async (url) => {
        loadedUrls.push(`ext:${url}`);
      },
      fetcher: async () => new Response("not found", { status: 404 }),
    });

    const initial = await ctrl.getState({ refresh: true });
    assert.equal(initial.ok, true);
    assert.equal(initial.config.buyUrl, DEFAULT_GPT_TOPUP_CONFIG.buyUrl);

    const buyRes = await ctrl.openBuy({ planId: "plus_1m" });
    assert.equal(buyRes.ok, true);
    assert.equal(loadedUrls.at(-1), "https://www.qfcc99.com/shop/jackma");

    const freeSession = JSON.stringify({
      user: { email: "buyer@example.com" },
      expires: "2099-01-01T00:00:00.000Z",
      accessToken: buildFakeJwt({
        "https://api.openai.com/auth": { chatgpt_plan_type: "free" },
      }),
    });

    const redeemRes = await ctrl.startRedeem({
      planId: "plus_1m",
      cdk: "CDK998877665544",
      rawSessionJson: freeSession,
    });
    assert.equal(redeemRes.ok, true);
    assert.equal(loadedUrls.at(-1), "https://upgpts.com/recharge/");
    assert.equal(redeemRes.orders.length, 1);
    assert.equal(redeemRes.orders[0].cdkMasked, "CDK9••••5544");

    // Security invariant: raw CDK and raw accessToken MUST NEVER be persisted to disk!
    const persistedRaw = await readFile(ordersFile, "utf8");
    assert.equal(persistedRaw.includes("CDK998877665544"), false);
    assert.equal(persistedRaw.includes("fakesignature123456"), false);

    // Still Free -> verify_session reports notYetActive
    const notYet = await ctrl.updateOrder({
      orderId: redeemRes.order.id,
      action: "verify_session",
      clipboardText: freeSession,
    });
    assert.equal(notYet.ok, false);
    assert.equal(notYet.notYetActive, true);

    // Upgraded to Plus -> verify_session flips status to completed!
    const upgradedSession = JSON.stringify({
      user: { email: "buyer@example.com" },
      expires: "2099-01-01T00:00:00.000Z",
      accessToken: buildFakeJwt({
        "https://api.openai.com/auth": { chatgpt_plan_type: "plus" },
      }),
    });
    const verified = await ctrl.updateOrder({
      orderId: redeemRes.order.id,
      action: "verify_session",
      clipboardText: upgradedSession,
    });
    assert.equal(verified.ok, true);
    assert.equal(verified.verifiedPlan, "plus");
    assert.equal(verified.order.status, "completed");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("createGptTopupController isolates accounts, safely masks short CDKs, rejects stale revisions/unknown plans, and requires active entitlement on verify", async () => {
  // Short 8-char CDK must never leak all 8 characters!
  assert.equal(maskCdkCode("12345678"), "12••••");
  assert.equal(maskCdkCode("ABCD"), "••••");

  // Untrusted third-party host in remote config must be rejected (falling back to trusted defaults)
  const untrusted = normalizeRemoteTopupConfig(
    {
      buyUrl: "https://evil.example.org/phish",
      redeemUrl: "https://evil.example.org/steal-session",
      plans: [{ id: "p1", title: "Test", priceLabel: "¥1", buyUrl: "https://evil.example.org/p1", redeemUrl: "https://evil.example.org/r1" }],
    },
    { gatewayOrigin: "https://blushapi.com" },
  );
  assert.ok(untrusted);
  assert.equal(untrusted.plans[0].buyUrl, DEFAULT_GPT_TOPUP_CONFIG.buyUrl);
  assert.equal(untrusted.plans[0].redeemUrl, DEFAULT_GPT_TOPUP_CONFIG.redeemUrl);

  const dir = await mkdtemp(join(tmpdir(), "blushhub-gpt-isolation-test-"));
  const ordersFile = join(dir, "gpt-topup-orders.json");
  let activeOwner = "https://blushapi.com\0userA";

  try {
    const fakeWin = {
      isDestroyed: () => false,
      setMenuBarVisibility() {},
      show() {},
      focus() {},
      close() {},
      on() {},
      webContents: {
        session: { setPermissionRequestHandler() {}, clearStorageData: async () => {} },
        setWindowOpenHandler() {},
        on() {},
      },
      async loadURL() {},
    };

    const ctrl = createGptTopupController({
      ordersFilePath: ordersFile,
      createBrowserWindow: () => fakeWin,
      getParentWindow: () => null,
      openExternal: async () => {},
      fetcher: async () => new Response("not found", { status: 404 }),
      getOwnerKey: () => activeOwner,
    });

    // Reject unknown planId instead of silently opening plans[0]
    const badPlan = await ctrl.openBuy({ planId: "removed_plan_id" });
    assert.equal(badPlan.ok, false);
    assert.equal(badPlan.staleConfig, true);

    // Reject stale configRevision
    const staleRev = await ctrl.openBuy({ planId: "plus_1m", configRevision: 999 });
    assert.equal(staleRev.ok, false);
    assert.equal(staleRev.staleConfig, true);

    const freeSession = JSON.stringify({
      user: { email: "alice@example.com" },
      expires: "2099-01-01T00:00:00.000Z",
      accessToken: buildFakeJwt({ "https://api.openai.com/auth": { chatgpt_plan_type: "free" } }),
    });
    const orderA = await ctrl.startRedeem({ planId: "plus_1m", cdk: "SHORTCDK", rawSessionJson: freeSession });
    assert.equal(orderA.ok, true);
    assert.equal(orderA.order.cdkMasked, "SH••••");

    // Expired Plus snapshot MUST NOT verify order as completed!
    const expiredPlusSession = JSON.stringify({
      user: { email: "alice@example.com" },
      expires: "2099-01-01T00:00:00.000Z",
      accessToken: buildFakeJwt({
        "https://api.openai.com/auth": {
          chatgpt_plan_type: "plus",
          chatgpt_subscription_active_until: "2020-01-01T00:00:00.000Z",
        },
      }),
    });
    const verifyExpired = await ctrl.updateOrder({
      orderId: orderA.order.id,
      action: "verify_session",
      clipboardText: expiredPlusSession,
    });
    assert.equal(verifyExpired.ok, false);
    assert.equal(verifyExpired.notYetActive, true);

    // Account B MUST NOT see or delete Account A's orders!
    activeOwner = "https://blushapi.com\0userB";
    const stateB = await ctrl.getState();
    assert.equal(stateB.orders.length, 0);
    const delByB = await ctrl.updateOrder({ orderId: orderA.order.id, action: "delete" });
    assert.equal(delByB.ok, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("createGptTopupController preserves legacy flat-array orders safely without assigning them to first login", async () => {
  const dir = await mkdtemp(join(tmpdir(), "blushhub-gpt-legacy-"));
  const ordersFile = join(dir, "gpt-topup-orders.json");
  try {
    await writeFile(
      ordersFile,
      JSON.stringify([{ id: "legacy-1", planId: "plus_1m", planTitle: "Plus", priceLabel: "¥1", targetTier: "plus", email: "old@example.com", cdkMasked: "****", status: "completed", createdAt: "2026-01-01T00:00:00Z", completedAt: "2026-01-01T00:05:00Z" }]),
      "utf8",
    );
    const ctrl = createGptTopupController({
      ordersFilePath: ordersFile,
      openExternal: async () => {},
      fetcher: async () => ({ ok: false }),
      getOwnerKey: () => "https://blushapi.com\0userNew",
    });
    const st = await ctrl.getState();
    assert.equal(st.orders.length, 0, "legacy records must NOT leak to unrelated login");
    await ctrl.startRedeem({
      planId: "plus_1m",
      cdk: "NEWCDK1234567890",
      external: true,
      configRevision: st.configRevision,
    });
    const rawDisk = JSON.parse(await readFile(ordersFile, "utf8"));
    assert.equal(Array.isArray(rawDisk.legacyUnclaimed), true);
    assert.equal(rawDisk.legacyUnclaimed.length, 1);
    assert.equal(rawDisk.legacyUnclaimed[0].id, "legacy-1");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
