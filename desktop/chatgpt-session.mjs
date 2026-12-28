/**
 * chatgpt-session.mjs validates and inspects a ChatGPT web session payload
 * copied from `https://chatgpt.com/api/auth/session` entirely locally in memory.
 *
 * It extracts the account email, display name, earliest effective session
 * expiry (checking BOTH outer `expires` and JWT `exp`), and active subscription
 * tier (`free` | `plus` | `pro` | `team` | `enterprise` | `unknown`).
 */

const MAX_SESSION_TEXT_LENGTH = 131_072;
const OPENAI_AUTH_CLAIM = "https://api.openai.com/auth";
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export const CHATGPT_SESSION_URL = "https://chatgpt.com/api/auth/session";

export function isValidEmailAddress(raw) {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  return trimmed.length >= 5 && trimmed.length <= 254 && EMAIL_RE.test(trimmed);
}

function decodeJwtPayload(token) {
  if (typeof token !== "string") return null;
  const parts = token.trim().split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const jsonText = Buffer.from(parts[1], "base64url").toString("utf8");
    const parsed = JSON.parse(jsonText);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function normalizePlanType(rawPlan) {
  if (typeof rawPlan !== "string" || !rawPlan.trim()) return "unknown";
  const lower = rawPlan.trim().toLowerCase();
  if (lower.includes("pro")) return "pro";
  if (lower.includes("team") || lower.includes("business")) return "team";
  if (lower.includes("enterprise") || lower.includes("edu")) return "enterprise";
  if (lower.includes("plus")) return "plus";
  if (lower === "free" || lower.includes("free")) return "free";
  return "unknown";
}

function maskTokenPreview(token) {
  const clean = String(token || "").trim();
  if (clean.length <= 16) return "eyJ••••";
  return `${clean.slice(0, 8)}••••${clean.slice(-6)}`;
}

/**
 * parseChatGptSessionJson parses raw text from `chatgpt.com/api/auth/session`
 * (even if surrounded by accidental whitespace) and returns structured pre-check
 * metadata without mutating or persisting the token.
 */
export function parseChatGptSessionJson(rawInput, { nowMs = Date.now() } = {}) {
  if (typeof rawInput !== "string" || !rawInput.trim()) {
    return {
      ok: false,
      code: "EMPTY",
      error: "未检测到会话内容，请先在已登录 ChatGPT 的浏览器打开会话页并全选复制。",
    };
  }

  if (rawInput.length > MAX_SESSION_TEXT_LENGTH) {
    return {
      ok: false,
      code: "TOO_LARGE",
      error: "粘贴内容体积异常，请确认复制的是 chatgpt.com/api/auth/session 页面 JSON。",
    };
  }

  let trimmed = rawInput.trim();
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    trimmed = trimmed.slice(firstBrace, lastBrace + 1);
  }

  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {
      ok: false,
      code: "INVALID_JSON",
      error: "未能解析为有效的 JSON，请在 chatgpt.com/api/auth/session 页面按 Ctrl+A 全选后复制。",
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      code: "INVALID_SHAPE",
      error: "会话 JSON 结构无效。",
    };
  }

  const accessToken =
    typeof parsed.accessToken === "string"
      ? parsed.accessToken.trim()
      : typeof parsed.access_token === "string"
        ? parsed.access_token.trim()
        : "";

  if (!accessToken || accessToken.length < 24) {
    return {
      ok: false,
      code: "NOT_LOGGED_IN",
      error: "会话中不包含有效的 accessToken（当前浏览器可能未登录 ChatGPT），请先登录 chatgpt.com 后刷新会话页重试。",
    };
  }

  const jwtClaims = decodeJwtPayload(accessToken);
  const authClaim =
    jwtClaims && typeof jwtClaims[OPENAI_AUTH_CLAIM] === "object" && jwtClaims[OPENAI_AUTH_CLAIM]
      ? jwtClaims[OPENAI_AUTH_CLAIM]
      : {};
  const profileClaim =
    jwtClaims && typeof jwtClaims["https://api.openai.com/profile"] === "object" && jwtClaims["https://api.openai.com/profile"]
      ? jwtClaims["https://api.openai.com/profile"]
      : {};

  const userObj = parsed.user && typeof parsed.user === "object" ? parsed.user : {};
  const accountObj = parsed.account && typeof parsed.account === "object" ? parsed.account : {};

  const email =
    (typeof userObj.email === "string" && userObj.email.trim()) ||
    (typeof profileClaim.email === "string" && profileClaim.email.trim()) ||
    (typeof parsed.email === "string" && parsed.email.trim()) ||
    "";

  const name =
    (typeof userObj.name === "string" && userObj.name.trim()) ||
    (typeof userObj.username === "string" && userObj.username.trim()) ||
    "";

  const userId =
    (typeof userObj.id === "string" && userObj.id.trim()) ||
    (typeof authClaim.chatgpt_user_id === "string" && authClaim.chatgpt_user_id.trim()) ||
    (typeof authClaim.user_id === "string" && authClaim.user_id.trim()) ||
    "";

  const rawPlan =
    accountObj.planType ||
    accountObj.plan_type ||
    authClaim.chatgpt_plan_type ||
    userObj.planType ||
    "";
  const planType = normalizePlanType(rawPlan);

  const activeUntil =
    (typeof authClaim.chatgpt_subscription_active_until === "string" &&
      authClaim.chatgpt_subscription_active_until.trim()) ||
    (typeof accountObj.subscriptionActiveUntil === "string" && accountObj.subscriptionActiveUntil.trim()) ||
    null;

  // Enforce the EARLIEST expiry across both outer `expires` and JWT `exp` claims so a future outer field cannot mask an expired token.
  const outerExpiresMs = typeof parsed.expires === "string" && parsed.expires.trim() ? Date.parse(parsed.expires.trim()) : NaN;
  const jwtExpMs = typeof jwtClaims?.exp === "number" && Number.isFinite(jwtClaims.exp) && jwtClaims.exp > 0
    ? jwtClaims.exp * 1000
    : NaN;

  let expiresMs = NaN;
  if (Number.isFinite(outerExpiresMs) && Number.isFinite(jwtExpMs)) {
    expiresMs = Math.min(outerExpiresMs, jwtExpMs);
  } else if (Number.isFinite(outerExpiresMs)) {
    expiresMs = outerExpiresMs;
  } else if (Number.isFinite(jwtExpMs)) {
    expiresMs = jwtExpMs;
  }
  const expiresAt = Number.isFinite(expiresMs) ? new Date(expiresMs).toISOString() : null;

  if (Number.isFinite(expiresMs) && expiresMs <= nowMs) {
    return {
      ok: false,
      code: "SESSION_EXPIRED",
      email: email || null,
      error: "该 ChatGPT 会话凭证已过期，请回到浏览器刷新 chatgpt.com/api/auth/session 后重新复制。",
    };
  }

  let activeSubNotExpired = true;
  if (activeUntil) {
    const untilMs = Date.parse(activeUntil);
    if (Number.isFinite(untilMs) && untilMs <= nowMs) {
      activeSubNotExpired = false;
    }
  }

  const hasActivePlus = planType === "plus" && activeSubNotExpired;
  const hasActivePro = planType === "pro" && activeSubNotExpired;
  const subscriptionExpired = (planType === "plus" || planType === "pro") && !activeSubNotExpired;

  return {
    ok: true,
    session: {
      email: email || null,
      name: name || null,
      userId: userId || null,
      planType,
      activeUntil,
      expiresAt,
      hasActivePlus,
      hasActivePro,
      subscriptionExpired,
      tokenPreview: maskTokenPreview(accessToken),
      eligibleForPlus: !hasActivePlus && !hasActivePro,
      eligibleForPro: !hasActivePro,
      normalizedJson: JSON.stringify(parsed),
    },
  };
}
