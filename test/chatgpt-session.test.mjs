import assert from "node:assert/strict";
import test from "node:test";
import { isValidEmailAddress, parseChatGptSessionJson } from "../desktop/chatgpt-session.mjs";

function buildFakeJwt(payloadObj) {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(payloadObj)).toString("base64url");
  return `${header}.${payload}.fakesignature123456`;
}

test("parseChatGptSessionJson decodes Free account JWT claims, detects active Plus conflict, and rejects expired or empty sessions", () => {
  const nowMs = Date.parse("2026-12-25T14:00:00Z");

  // 1. Empty `{}` when browser is signed out of ChatGPT
  const signedOut = parseChatGptSessionJson("{}", { nowMs });
  assert.equal(signedOut.ok, false);
  assert.equal(signedOut.code, "NOT_LOGGED_IN");

  // 2. Valid Free ChatGPT session -> eligible for both Plus & Pro
  const freeJwt = buildFakeJwt({
    "https://api.openai.com/auth": {
      chatgpt_plan_type: "free",
      chatgpt_user_id: "user-abc123",
    },
  });
  const freeRes = parseChatGptSessionJson(
    JSON.stringify({
      user: { id: "user-abc123", name: "Alice", email: "alice@example.com" },
      expires: "2027-01-10T00:00:00.000Z",
      accessToken: freeJwt,
    }),
    { nowMs },
  );
  assert.equal(freeRes.ok, true);
  assert.equal(freeRes.session.email, "alice@example.com");
  assert.equal(freeRes.session.planType, "free");
  assert.equal(freeRes.session.eligibleForPlus, true);
  assert.equal(freeRes.session.eligibleForPro, true);

  // 3. Active Plus ChatGPT session -> blocks duplicate Plus top-up, still allows Pro upgrade
  const plusJwt = buildFakeJwt({
    "https://api.openai.com/auth": {
      chatgpt_plan_type: "plus",
      chatgpt_subscription_active_until: "2027-01-20T00:00:00.000Z",
    },
  });
  const plusRes = parseChatGptSessionJson(
    JSON.stringify({
      user: { email: "bob@example.com" },
      expires: "2027-01-10T00:00:00.000Z",
      accessToken: plusJwt,
    }),
    { nowMs },
  );
  assert.equal(plusRes.ok, true);
  assert.equal(plusRes.session.planType, "plus");
  assert.equal(plusRes.session.eligibleForPlus, false);
  assert.equal(plusRes.session.eligibleForPro, true);

  // 4. Expired session -> rejected cleanly
  const expiredRes = parseChatGptSessionJson(
    JSON.stringify({
      user: { email: "old@example.com" },
      expires: "2026-12-01T00:00:00.000Z",
      accessToken: freeJwt,
    }),
    { nowMs },
  );
  assert.equal(expiredRes.ok, false);
  assert.equal(expiredRes.code, "SESSION_EXPIRED");

  assert.equal(isValidEmailAddress("team-user@openai.com"), true);
  assert.equal(isValidEmailAddress("not-an-email"), false);
});

test("parseChatGptSessionJson enforces earliest expiry across outer expires and JWT exp, and flags expired subscriptions", () => {
  const nowMs = Date.parse("2026-12-25T14:00:00Z");

  // Outer expires is in 2027, but JWT exp is already expired -> MUST reject!
  const expiredJwt = buildFakeJwt({
    exp: Math.floor(Date.parse("2026-12-01T00:00:00Z") / 1000),
    "https://api.openai.com/auth": { chatgpt_plan_type: "free" },
  });
  const res = parseChatGptSessionJson(
    JSON.stringify({
      user: { email: "expired-jwt@example.com" },
      expires: "2027-12-31T00:00:00.000Z",
      accessToken: expiredJwt,
    }),
    { nowMs },
  );
  assert.equal(res.ok, false);
  assert.equal(res.code, "SESSION_EXPIRED");

  // Valid session whose Plus subscription already expired -> eligibleForPlus=true, hasActivePlus=false!
  const expiredPlusJwt = buildFakeJwt({
    exp: Math.floor(Date.parse("2027-01-10T00:00:00Z") / 1000),
    "https://api.openai.com/auth": {
      chatgpt_plan_type: "plus",
      chatgpt_subscription_active_until: "2026-12-01T00:00:00.000Z",
    },
  });
  const expiredPlus = parseChatGptSessionJson(
    JSON.stringify({
      user: { email: "lapsed@example.com" },
      expires: "2027-01-10T00:00:00.000Z",
      accessToken: expiredPlusJwt,
    }),
    { nowMs },
  );
  assert.equal(expiredPlus.ok, true);
  assert.equal(expiredPlus.session.hasActivePlus, false);
  assert.equal(expiredPlus.session.subscriptionExpired, true);
  assert.equal(expiredPlus.session.eligibleForPlus, true);
});
