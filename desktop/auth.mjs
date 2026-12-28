/**
 * auth.mjs manages BlushHub's BlushAPI authentication with dual-mode support:
 * 1. Built-in Web Session Login (`credentialKind: "web_jwt"`): signs in inside
 *    an isolated BrowserWindow (`/login`), supports automatic single-flight
 *    token refresh via `/api/v1/auth/refresh`, and distinguishes definitive
 *    revocation (401/403) from transient 5xx/network outages.
 * 2. Browser PKCE Authorization (`credentialKind: "desktop_api_key"`): standard
 *    `/cli/authorize` loopback flow with automatic fallback to Built-in Web
 *    Login if `/api/v1/desktop/token` returns a 5xx server error.
 *
 * All credential store mutations are serialized and fenced by `sessionGeneration`
 * so an in-flight profile refresh can never resurrect credentials after sign-out.
 */
import { createHash, randomBytes } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { writeAtomicFile } from "./app-file.mjs";
import {
  sendOAuthCallbackHtml,
  sendOAuthCallbackResponse,
  startOAuthLoopbackServer,
} from "./oauth-loopback.mjs";

export const DEFAULT_AUTH_ORIGIN = "https://blushapi.com";
export const DESKTOP_CLIENT_ID = "blushagent-desktop";
export const DESKTOP_GROUP_FORBIDDEN_MESSAGE = "This account cannot authorize the configured desktop group";

const BROWSER_TIMEOUT_MS = 300_000;
const REQUEST_TIMEOUT_MS = 12_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const WEB_SESSION_DEFAULT_TTL_MS = 30 * 24 * 3600_000;

export class DesktopAuthError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "DesktopAuthError";
    this.code = code;
  }
}

export function validateAuthOrigin(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new DesktopAuthError("AUTH_ORIGIN", "站点地址格式无效。");
  }
  const local = url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost");
  if (
    (!local && url.protocol !== "https:") ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new DesktopAuthError("AUTH_ORIGIN", "仅支持纯域名 HTTPS 站点（如 https://blushapi.com）或本机回环调试地址。");
  }
  return url.origin;
}

export function normalizeCapabilities(raw) {
  const caps = raw && typeof raw === "object" ? raw : {};
  const rawHeader = typeof caps.group_header === "string" ? caps.group_header.trim() : "";
  const groupHeader = /^x-blush-[a-z0-9-]+$/i.test(rawHeader) ? rawHeader : "X-Blush-Group-Id";
  return {
    statelessGroupRouting: caps.stateless_group_routing !== false,
    groupHeader,
    openaiResponses: caps.openai_responses !== false,
    desktopRecharge: caps.desktop_recharge !== false,
    clientKeys: caps.client_keys === true,
  };
}

export function normalizeUserProfile(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = Number.isSafeInteger(raw.id) && raw.id > 0 ? raw.id : null;
  const balance = typeof raw.balance === "number" && Number.isFinite(raw.balance) ? raw.balance : 0;
  if (!id) return null;
  const frozenBalance = typeof raw.frozen_balance === "number" && Number.isFinite(raw.frozen_balance)
    ? raw.frozen_balance
    : 0;
  const rawSubs = Array.isArray(raw.active_subscriptions)
    ? raw.active_subscriptions
    : Array.isArray(raw.subscriptions)
      ? raw.subscriptions
      : null;
  let activeSubscriptions = null;
  if (Array.isArray(rawSubs)) {
    activeSubscriptions = rawSubs
      .filter((item) => item && typeof item === "object" && (item.status === undefined || item.status === "active"))
      .map((item) => ({
        id: Number.isSafeInteger(item.id) ? item.id : 0,
        planId: Number.isSafeInteger(item.plan_id) ? item.plan_id : 0,
        planName: typeof item.plan_name === "string" && item.plan_name.trim()
          ? item.plan_name.trim()
          : typeof item.group?.name === "string"
            ? item.group.name
            : "",
        groupIds: Array.isArray(item.group_ids) ? item.group_ids.filter((g) => Number.isSafeInteger(g) && g > 0) : [],
        dailyUsageUsd: typeof item.daily_usage_usd === "number" ? item.daily_usage_usd : 0,
        weeklyUsageUsd: typeof item.weekly_usage_usd === "number" ? item.weekly_usage_usd : 0,
        monthlyUsageUsd: typeof item.monthly_usage_usd === "number" ? item.monthly_usage_usd : 0,
        dailyLimitUsd: typeof item.daily_limit_usd === "number" ? item.daily_limit_usd : null,
        weeklyLimitUsd: typeof item.weekly_limit_usd === "number" ? item.weekly_limit_usd : null,
        monthlyLimitUsd: typeof item.monthly_limit_usd === "number" ? item.monthly_limit_usd : null,
        expiresAt: typeof item.expires_at === "string" ? item.expires_at : "",
      }));
  }
  return {
    id,
    username: typeof raw.username === "string" ? raw.username.trim() : "",
    email: typeof raw.email === "string" ? raw.email.trim() : "",
    avatarUrl: typeof raw.avatar_url === "string" && raw.avatar_url.trim() ? raw.avatar_url.trim() : null,
    balance,
    frozenBalance,
    role: typeof raw.role === "string" ? raw.role : "user",
    status: typeof raw.status === "string" ? raw.status : "active",
    activeSubscriptions,
  };
}

function recordFrom(origin, apiKey, payload, extra = {}) {
  const credentialKind = extra.credentialKind === "web_jwt" ? "web_jwt" : "desktop_api_key";
  const modelId = typeof payload?.model_id === "string" && payload.model_id.trim() ? payload.model_id.trim() : "default";
  const expiresAt = payload?.expires_at;
  const userId = payload?.user_id ?? payload?.user?.id;
  if (
    typeof apiKey !== "string" ||
    apiKey.length === 0 ||
    apiKey.length > 4096 ||
    /[^\x21-\x7e]/.test(apiKey) ||
    typeof expiresAt !== "string" ||
    !Number.isFinite(Date.parse(expiresAt))
  ) {
    throw new DesktopAuthError("AUTH_RESPONSE", "站点返回的登录信息不完整，请重试。");
  }
  if (Date.parse(expiresAt) <= Date.now()) {
    throw new DesktopAuthError("AUTH_EXPIRED", "登录凭证已过期，请重新登录。");
  }
  const rawAccountId =
    Number.isSafeInteger(userId) && userId > 0
      ? String(userId)
      : typeof userId === "string" && /^[A-Za-z0-9._:@-]{1,128}$/.test(userId.trim())
        ? userId.trim()
        : typeof payload?.user?.email === "string" && payload.user.email.trim()
          ? `email:${payload.user.email.trim().toLowerCase()}`
          : undefined;
  const accountId = rawAccountId;
  return {
    origin,
    credentialKind,
    apiKey,
    ...(extra.refreshToken ? { refreshToken: extra.refreshToken } : {}),
    modelId,
    expiresAt,
    ...(accountId ? { accountId } : {}),
    user: normalizeUserProfile(payload?.user),
    capabilities: normalizeCapabilities(payload?.capabilities),
    groupSwitchRequired: Boolean(payload?.group_switch_required),
  };
}

export function createEncryptedSessionStore(filePath, safeStorage) {
  const canEncrypt = async () => {
    if (typeof safeStorage?.isAsyncEncryptionAvailable === "function") {
      return await safeStorage.isAsyncEncryptionAvailable();
    }
    if (typeof safeStorage?.isEncryptionAvailable === "function") {
      return Boolean(safeStorage.isEncryptionAvailable());
    }
    return false;
  };

  return {
    async load() {
      let encrypted;
      try {
        encrypted = await readFile(filePath);
      } catch (error) {
        if (error && error.code === "ENOENT") return null;
        throw error;
      }
      if (encrypted.length === 0 || encrypted.length > 32_768 || !(await canEncrypt())) {
        throw new DesktopAuthError("AUTH_STORAGE", "无法读取本机加密凭证，请重新登录。");
      }
      if (typeof safeStorage.decryptStringAsync === "function") {
        const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(encrypted);
        const record = JSON.parse(result);
        if (shouldReEncrypt) await this.save(record);
        return record;
      }
      return JSON.parse(safeStorage.decryptString(encrypted));
    },

    async save(record) {
      if (!(await canEncrypt())) {
        throw new DesktopAuthError("AUTH_STORAGE", "当前无法使用系统安全加密存储，请检查系统环境。");
      }
      const serialized = JSON.stringify({
        origin: record.origin,
        credentialKind: record.credentialKind || "desktop_api_key",
        apiKey: record.apiKey,
        ...(record.refreshToken ? { refreshToken: record.refreshToken } : {}),
        modelId: record.modelId,
        expiresAt: record.expiresAt,
        ...(record.accountId ? { accountId: record.accountId } : {}),
      });
      const encrypted = typeof safeStorage.encryptStringAsync === "function"
        ? await safeStorage.encryptStringAsync(serialized)
        : safeStorage.encryptString(serialized);
      await writeAtomicFile(filePath, encrypted);
    },

    async clear() {
      await rm(filePath, { force: true });
    },
  };
}

export function createDesktopAuth({
  origin: initialOrigin = DEFAULT_AUTH_ORIGIN,
  store,
  openExternal,
  webLoginWindow = null,
  fetcher = globalThis.fetch,
  notify = () => {},
  onDiagnosticLog = () => {},
  timeoutMs = BROWSER_TIMEOUT_MS,
}) {
  let origin = initialOrigin;
  let status = { state: "checking", origin: origin ?? null, revision: 0 };
  let session;
  let sessionGeneration = 0;
  let expiryTimer;
  let operation;
  let pendingAuthorizeUrl = null;
  let closed = false;

  // Serialize all encrypted-session-store mutations so a delayed refresh save can never resurrect a cleared session.
  let storeQueue = Promise.resolve();
  function serializeStore(fn) {
    const run = storeQueue.then(fn, fn);
    storeQueue = run.catch(() => {});
    return run;
  }

  // Single-flight refresh state so concurrent refreshes share one request and signOut can abort/drain it.
  let activeRefresh = null;
  let pendingLocalClear = Promise.resolve();

  const canceled = () => new DesktopAuthError("AUTH_CANCELED", "已取消本次登录。");

  function keyFingerprintOf(apiKey) {
    return createHash("sha256").update(apiKey).digest("hex").slice(0, 16);
  }

  function publish(state, details = {}) {
    status = { state, origin: origin ?? null, ...details, revision: status.revision + 1 };
    if (!closed) notify(status);
    return status;
  }

  function publishSession(record, { bumpGeneration = true, reason = "sign-in" } = {}) {
    if (bumpGeneration) sessionGeneration += 1;
    session = record;
    pendingAuthorizeUrl = null;
    scheduleExpiry(record);
    return publish("signed-in", {
      origin: record.origin,
      credentialKind: record.credentialKind || "desktop_api_key",
      modelId: record.modelId,
      accountId: record.accountId ?? null,
      keyFingerprint: keyFingerprintOf(record.apiKey),
      expiresAt: record.expiresAt,
      user: record.user ?? null,
      capabilities: record.capabilities,
      groupSwitchRequired: Boolean(record.groupSwitchRequired),
      sessionGeneration,
      transitionReason: reason,
    });
  }

  function scheduleExpiry(record) {
    clearTimeout(expiryTimer);
    const delay = Math.max(1000, Math.min(MAX_TIMER_DELAY_MS, Date.parse(record.expiresAt) - Date.now()));
    expiryTimer = setTimeout(() => {
      if (session !== record || closed) return;
      if (Date.parse(record.expiresAt) <= Date.now()) {
        if (record.credentialKind === "web_jwt" && record.refreshToken) {
          void refreshProfile();
        } else {
          void endSession({ revokeServer: false, message: "登录凭证已过期，请重新登录。" });
        }
      } else {
        scheduleExpiry(record);
      }
    }, delay);
    expiryTimer.unref?.();
  }

  function forgetSession() {
    sessionGeneration += 1;
    session = undefined;
    pendingAuthorizeUrl = null;
    clearTimeout(expiryTimer);
  }

  async function abortAndDrainRefresh(excludeController = null) {
    const currentRefresh = activeRefresh;
    if (!currentRefresh) return;
    if (excludeController && currentRefresh.controller === excludeController) {
      activeRefresh = null;
      return;
    }
    currentRefresh.controller.abort();
    await currentRefresh.promise.catch(() => {});
  }

  async function run(action) {
    if (closed || operation) return status;
    const controller = new AbortController();
    operation = controller;
    try {
      return await action(controller.signal);
    } finally {
      operation = undefined;
    }
  }

  async function requestApi(fullPath, options = {}) {
    const { signal, targetOrigin = origin, ...init } = options;
    if (!targetOrigin) throw new DesktopAuthError("AUTH_ORIGIN", "站点地址无效。");
    const deadline = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const requestSignal = signal ? AbortSignal.any([deadline, signal]) : deadline;
    try {
      return await fetcher(new URL(fullPath, targetOrigin), {
        ...init,
        cache: "no-store",
        redirect: "error",
        credentials: "omit",
        signal: requestSignal,
      });
    } catch {
      if (signal?.aborted) throw canceled();
      throw new DesktopAuthError("AUTH_NETWORK", "无法连接到 BlushAPI 服务，请检查网络后重试。");
    }
  }

  async function requestDesktop(subpath, options = {}) {
    return requestApi(`/api/v1/desktop/${subpath}`, options);
  }

  async function responseData(response) {
    const body = await response.json().catch(() => null);
    if (body?.code !== 0 || !body.data || typeof body.data !== "object") {
      throw new DesktopAuthError("AUTH_RESPONSE", "站点返回的响应格式不完整，请重试。");
    }
    return body.data;
  }

  async function tryRotateWebJwt(refreshToken, targetOrigin, signal) {
    if (!refreshToken) return { status: "none" };
    let res;
    try {
      res = await requestApi("/api/v1/auth/refresh", {
        targetOrigin,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refresh_token: refreshToken }),
        signal,
      });
    } catch (err) {
      if (err instanceof DesktopAuthError && err.code === "AUTH_CANCELED") throw err;
      return { status: "transient" };
    }
    if (res.status === 401 || res.status === 403) {
      return { status: "revoked" };
    }
    if (!res.ok) {
      return { status: "transient" };
    }
    let data;
    try {
      data = await responseData(res);
    } catch {
      return { status: "transient" };
    }
    if (!data || typeof data.access_token !== "string" || !data.access_token.trim()) {
      return { status: "transient" };
    }
    return {
      status: "rotated",
      accessToken: data.access_token.trim(),
      refreshToken:
        typeof data.refresh_token === "string" && data.refresh_token.trim()
          ? data.refresh_token.trim()
          : refreshToken,
    };
  }

  async function validateWebJwtSession(savedRecord, signal, { onRotated = null } = {}) {
    const pinnedOrigin = savedRecord.origin || origin;
    let accessToken = savedRecord.apiKey;
    let refreshToken = savedRecord.refreshToken || "";
    let rotated = false;

    let meRes = await requestApi("/api/v1/auth/me", {
      targetOrigin: pinnedOrigin,
      headers: { Authorization: `Bearer ${accessToken}` },
      signal,
    });

    if (meRes.status === 401 && refreshToken) {
      const rotation = await tryRotateWebJwt(refreshToken, pinnedOrigin, signal);
      if (rotation.status === "transient") {
        throw new DesktopAuthError("AUTH_UNAVAILABLE", "刷新登录会话时服务暂时不可用，请稍后重试。");
      }
      if (rotation.status === "rotated") {
        accessToken = rotation.accessToken;
        refreshToken = rotation.refreshToken;
        rotated = true;
        // Persist rotated tokens IMMEDIATELY before second /me so a transient 503 on /me never loses a spent refresh token.
        if (typeof onRotated === "function") {
          await onRotated({
            ...savedRecord,
            origin: pinnedOrigin,
            apiKey: accessToken,
            refreshToken,
            expiresAt: new Date(Date.now() + WEB_SESSION_DEFAULT_TTL_MS).toISOString(),
          });
        }
        meRes = await requestApi("/api/v1/auth/me", {
          targetOrigin: pinnedOrigin,
          headers: { Authorization: `Bearer ${accessToken}` },
          signal,
        });
      }
    }

    if (meRes.status === 401 || meRes.status === 403) {
      throw new DesktopAuthError("AUTH_EXPIRED", "登录会话已失效，请重新登录。");
    }
    if (!meRes.ok) {
      throw new DesktopAuthError("AUTH_UNAVAILABLE", "暂时无法同步账号信息，请稍后重试。");
    }

    const userRaw = await responseData(meRes);
    const expiresAt = refreshToken
      ? new Date(Date.now() + WEB_SESSION_DEFAULT_TTL_MS).toISOString()
      : savedRecord.expiresAt || new Date(Date.now() + 24 * 3600_000).toISOString();

    const record = recordFrom(
      pinnedOrigin,
      accessToken,
      {
        model_id: "default",
        expires_at: expiresAt,
        user_id: userRaw.id,
        user: userRaw,
        capabilities: {
          stateless_group_routing: true,
          group_header: "X-Blush-Group-Id",
          openai_responses: true,
          desktop_recharge: true,
          client_keys: true,
        },
      },
      { credentialKind: "web_jwt", refreshToken },
    );
    return { record, rotated };
  }

  async function validate(record, signal, options = {}) {
    if (record.credentialKind === "web_jwt") {
      return validateWebJwtSession(record, signal, options);
    }
    const pinnedOrigin = record.origin || origin;
    const response = await requestDesktop("session", {
      targetOrigin: pinnedOrigin,
      headers: { Authorization: `Bearer ${record.apiKey}` },
      signal,
    });
    if (response.status === 401 || response.status === 403) {
      throw new DesktopAuthError("AUTH_EXPIRED", "登录凭证已失效，请重新登录。");
    }
    if (!response.ok) {
      throw new DesktopAuthError("AUTH_UNAVAILABLE", "暂时无法验证登录状态，请稍后重试。");
    }
    const details = await responseData(response);
    return {
      record: recordFrom(pinnedOrigin, record.apiKey, {
        ...details,
        user_id: details.user_id ?? record.accountId,
      }),
      rotated: false,
    };
  }

  async function saveGuarded(record, expectedGeneration, signal) {
    return serializeStore(async () => {
      if (closed || signal?.aborted) return false;
      if (expectedGeneration !== null && sessionGeneration !== expectedGeneration) return false;
      await store.save(record);
      return true;
    });
  }

  async function endServerSession(record, signal) {
    if (record.credentialKind === "web_jwt") {
      if (record.refreshToken) {
        await requestApi("/api/v1/auth/logout", {
          targetOrigin: record.origin || origin,
          method: "POST",
          headers: {
            Authorization: `Bearer ${record.apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ refresh_token: record.refreshToken }),
          signal,
        }).catch(() => {});
      }
      await webLoginWindow?.clearWebSession?.().catch(() => {});
      return;
    }
    const response = await requestDesktop("session", {
      targetOrigin: record.origin || origin,
      method: "DELETE",
      headers: { Authorization: `Bearer ${record.apiKey}` },
      signal,
    });
    if (response.status !== 204 && response.status !== 401) {
      throw new DesktopAuthError("AUTH_REVOKE", "已清理本地登录态。");
    }
    if (response.body) void response.body.cancel().catch(() => {});
  }

  async function clearStored(message) {
    return serializeStore(async () => {
      try {
        await store.clear();
        return message;
      } catch {
        return "无法清理本机加密凭证，请检查应用数据目录。";
      }
    });
  }

  function publicMessage(error, fallback) {
    return error instanceof DesktopAuthError ? error.message : fallback;
  }

  function restore() {
    if (session) return Promise.resolve(status);
    return run(async (signal) => {
      publish("checking");
      let saved;
      try {
        saved = await serializeStore(() => store.load());
      } catch {
        return publish("signed-out", { message: await clearStored("无法读取本机加密凭证，请重新登录。") });
      }
      if (!saved) return publish("signed-out");
      if (saved.origin !== origin) {
        return publish("signed-out", { message: await clearStored("服务站点已切换，请重新登录。") });
      }
      try {
        recordFrom(
          origin,
          saved.apiKey,
          { model_id: saved.modelId || "default", expires_at: saved.expiresAt },
          { credentialKind: saved.credentialKind, refreshToken: saved.refreshToken },
        );
        const { record, rotated } = await validate(saved, signal, {
          onRotated: async (staged) => {
            await saveGuarded(staged, null, signal).catch(() => {});
          },
        });
        if (signal.aborted || closed) return status;
        if (rotated) {
          await saveGuarded(record, null, signal).catch(() => {});
        }
        return publishSession(record, { bumpGeneration: true, reason: "restore" });
      } catch (error) {
        if (signal.aborted || closed) return status;
        const message = publicMessage(error, "暂时无法验证登录状态，请重试。");
        if (error instanceof DesktopAuthError && ["AUTH_NETWORK", "AUTH_RESPONSE", "AUTH_UNAVAILABLE"].includes(error.code)) {
          return publish("signed-out", { message, canRetrySaved: true });
        }
        if (saved.credentialKind === "web_jwt") {
          await webLoginWindow?.clearWebSession?.().catch(() => {});
        }
        return publish("signed-out", { message: await clearStored(message) });
      }
    });
  }

  async function performWebWindowLogin(signal) {
    if (!webLoginWindow) {
      throw new DesktopAuthError("AUTH_UNAVAILABLE", "当前环境不支持内置登录窗口。");
    }
    const rejectedTokens = new Set();

    for (let attempt = 0; attempt < 2; attempt += 1) {
      publish("waiting-browser", { loginMode: "web-window" });
      let tokens;
      try {
        tokens = await webLoginWindow.openAndWaitForTokens({
          origin,
          signal,
          timeoutMs,
          ephemeral: attempt > 0,
          rejectTokens: rejectedTokens.size > 0 ? rejectedTokens : null,
        });
      } catch (err) {
        if (err && err.code === "AUTH_CANCELED") throw canceled();
        if (err && err.code === "AUTH_TIMEOUT") throw new DesktopAuthError("AUTH_TIMEOUT", err.message);
        if (err && err.code === "AUTH_NETWORK") throw new DesktopAuthError("AUTH_NETWORK", err.message);
        throw new DesktopAuthError("AUTH_CANCELED", err instanceof Error ? err.message : "登录窗口已关闭。");
      }

      publish("exchanging");
      const expiresAt = tokens.refreshToken
        ? new Date(Date.now() + WEB_SESSION_DEFAULT_TTL_MS).toISOString()
        : new Date(tokens.expiresAtMs || Date.now() + 24 * 3600_000).toISOString();

      try {
        const { record: validated } = await validateWebJwtSession(
          {
            origin,
            credentialKind: "web_jwt",
            apiKey: tokens.accessToken,
            refreshToken: tokens.refreshToken,
            expiresAt,
          },
          signal,
        );
        if (signal.aborted) throw canceled();
        await saveGuarded(validated, null, signal);
        return validated;
      } catch (err) {
        if (err instanceof DesktopAuthError && err.code === "AUTH_EXPIRED" && attempt === 0) {
          // Stale localStorage token in persistent web partition — clear it and immediately let user sign in cleanly.
          rejectedTokens.add(tokens.accessToken);
          await webLoginWindow.clearWebSession?.().catch(() => {});
          continue;
        }
        throw err;
      }
    }
    throw new DesktopAuthError("AUTH_EXPIRED", "登录会话已失效，请重新登录。");
  }

  function signInWeb() {
    if (session) return Promise.resolve(status);
    if (status.state === "waiting-browser" && webLoginWindow?.focus?.()) {
      return Promise.resolve(status);
    }
    return run(async (signal) => {
      try {
        const record = await performWebWindowLogin(signal);
        if (closed) return status;
        return publishSession(record, { bumpGeneration: true, reason: "sign-in" });
      } catch (error) {
        if (closed) return status;
        return publish("signed-out", {
          message: publicMessage(error, "登录未完成，请重试。"),
          notice: error instanceof DesktopAuthError && error.code === "AUTH_CANCELED",
        });
      }
    });
  }

  function signInPkce() {
    if (session) return Promise.resolve(status);
    return run(async (signal) => {
      let callback;
      let shouldFallbackToWebWindow = false;
      publish("waiting-browser", { loginMode: "pkce" });
      try {
        const configuration = await requestDesktop("config", { signal });
        if (configuration.status === 404) {
          if (webLoginWindow) {
            const record = await performWebWindowLogin(signal);
            return closed ? status : publishSession(record, { bumpGeneration: true, reason: "sign-in" });
          }
          throw new DesktopAuthError("AUTH_NOT_ENABLED", "该站点尚未开通桌面授权。");
        }
        const configData = configuration.ok ? await responseData(configuration) : null;
        if (!configData || configData.client_id !== DESKTOP_CLIENT_ID) {
          throw new DesktopAuthError("AUTH_UNAVAILABLE", "登录服务暂不可用，请稍后重试。");
        }

        const state = randomBytes(32).toString("base64url");
        const verifier = randomBytes(32).toString("base64url");

        callback = await startOAuthLoopbackServer({
          getExpectedState: () => state,
          timeoutMs,
          signal,
          createCancelError: canceled,
          createTimeoutError: () => new DesktopAuthError("AUTH_TIMEOUT", "浏览器授权等待超时，请重新登录。"),
          createListenError: () => new DesktopAuthError("AUTH_CALLBACK", "无法开启本机授权回调端口，请重试。"),
          createServerError: () => new DesktopAuthError("AUTH_CALLBACK", "本机授权回调已中断。"),
          onCallback: ({ params, redirectUri, response, signal: exchangeSignal, claim, isSettled, settle }) => {
            const codes = params.getAll("code");
            const errors = params.getAll("error");
            const denial = errors.length === 1 && errors[0] === "access_denied" && codes.length === 0;
            const approved = errors.length === 0 && codes.length === 1 && /^[A-Za-z0-9_-]{1,256}$/.test(codes[0]);
            if (!denial && !approved) {
              sendOAuthCallbackHtml(response, 400, "无效的登录回调", "请返回 BlushHub 后重试。");
              return;
            }
            claim();
            if (denial) {
              sendOAuthCallbackHtml(response, 200, "已取消授权", "你可以关闭此页面并返回 BlushHub。");
              settle(new DesktopAuthError("AUTH_DENIED", "你在浏览器中拒绝了授权，可随时重新登录。"));
              return;
            }
            publish("exchanging");
            void (async () => {
              const tokenRes = await requestDesktop("token", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  grant_type: "authorization_code",
                  client_id: DESKTOP_CLIENT_ID,
                  code: codes[0],
                  code_verifier: verifier,
                  redirect_uri: redirectUri,
                }),
                signal: exchangeSignal,
              });
              if (!tokenRes.ok) {
                const errBody = await tokenRes.json().catch(() => null);
                onDiagnosticLog(`PKCE token exchange failed: HTTP ${tokenRes.status}`);
                if (tokenRes.status === 403 && errBody?.message === DESKTOP_GROUP_FORBIDDEN_MESSAGE) {
                  throw new DesktopAuthError("AUTH_GROUP_NOT_ALLOWED", "当前账号暂无可用的模型分组权限，请联系管理员。");
                }
                if (tokenRes.status >= 500 && webLoginWindow) {
                  shouldFallbackToWebWindow = true;
                }
                const serverDetail = typeof errBody?.message === "string" && errBody.message.trim()
                  ? errBody.message.trim().slice(0, 160)
                  : `HTTP ${tokenRes.status}`;
                throw new DesktopAuthError("AUTH_EXCHANGE", `授权码兑换未完成（${serverDetail}）。`);
              }
              const payload = await responseData(tokenRes);
              const record = recordFrom(origin, payload.api_key, payload, { credentialKind: "desktop_api_key" });
              if (exchangeSignal.aborted) throw canceled();
              await saveGuarded(record, null, exchangeSignal);
              if (exchangeSignal.aborted) {
                await clearStored("");
                throw canceled();
              }
              return record;
            })().then(
              (record) => {
                if (isSettled()) return;
                sendOAuthCallbackResponse(response, 204);
                settle(undefined, record);
              },
              (err) => {
                if (isSettled()) return;
                if (shouldFallbackToWebWindow) {
                  sendOAuthCallbackHtml(
                    response,
                    400,
                    "已切换至客户端内置登录",
                    "服务端桌面令牌接口返回异常，请切回 BlushHub 窗口完成登录。",
                  );
                } else {
                  sendOAuthCallbackHtml(
                    response,
                    400,
                    "登录授权未完成",
                    publicMessage(err, "请返回 BlushHub 重试登录。"),
                  );
                }
                settle(err);
              },
            );
          },
        });

        const authorization = new URL("/cli/authorize", origin);
        authorization.search = new URLSearchParams({
          client_id: DESKTOP_CLIENT_ID,
          response_type: "code",
          redirect_uri: callback.redirectUri,
          state,
          code_challenge: createHash("sha256").update(verifier).digest("base64url"),
          code_challenge_method: "S256",
        }).toString();

        pendingAuthorizeUrl = authorization.href;
        publish("waiting-browser", { canReopenBrowser: true, loginMode: "pkce" });
        if (signal.aborted) throw canceled();
        await Promise.resolve().then(() => openExternal(authorization.href)).catch(() => {
          throw new DesktopAuthError("AUTH_BROWSER", "无法打开系统默认浏览器，请检查浏览器设置。");
        });
        const record = await callback.done;
        if (closed) return status;
        return publishSession(record, { bumpGeneration: true, reason: "sign-in" });
      } catch (error) {
        callback?.close();
        callback = undefined;
        pendingAuthorizeUrl = null;
        if (closed) return status;
        if (shouldFallbackToWebWindow && webLoginWindow && !signal.aborted) {
          try {
            const fallbackRecord = await performWebWindowLogin(signal);
            return closed ? status : publishSession(fallbackRecord, { bumpGeneration: true, reason: "sign-in" });
          } catch (fallbackErr) {
            return publish("signed-out", {
              message: publicMessage(fallbackErr, "登录未完成，请重试。"),
              notice: fallbackErr instanceof DesktopAuthError && fallbackErr.code === "AUTH_CANCELED",
            });
          }
        }
        return publish("signed-out", {
          message: publicMessage(error, "登录未完成，请重试。"),
          notice: error instanceof DesktopAuthError && (error.code === "AUTH_CANCELED" || error.code === "AUTH_DENIED"),
        });
      } finally {
        callback?.close();
      }
    });
  }

  function signIn() {
    if (webLoginWindow) return signInWeb();
    return signInPkce();
  }

  async function reopenAuthorizePage() {
    if (status.state !== "waiting-browser") return { ok: false };
    if (webLoginWindow?.focus?.()) return { ok: true };
    if (!pendingAuthorizeUrl) return { ok: false };
    try {
      await openExternal(pendingAuthorizeUrl);
      return { ok: true };
    } catch {
      return { ok: false, error: "无法重新打开浏览器授权页。" };
    }
  }

  async function endSession({ revokeServer, message, excludeRefreshController = null }) {
    return run(async (signal) => {
      const current = session;
      forgetSession();
      await abortAndDrainRefresh(excludeRefreshController);
      publish("checking");
      // Immediately clear local credentials & web partition in parallel with bounded remote revocation so quitting during slow network never leaves credentials on disk.
      const localCleanup = (async () => {
        if (current?.credentialKind === "web_jwt") {
          await webLoginWindow?.clearWebSession?.().catch(() => {});
        }
        return await clearStored(message);
      })();
      pendingLocalClear = localCleanup.then(() => {}, () => {});

      const remoteCleanup =
        revokeServer && current
          ? Promise.race([
              endServerSession(current, signal).catch(() => {}),
              new Promise((r) => {
                const t = setTimeout(r, 3_500);
                t.unref?.();
              }),
            ])
          : Promise.resolve();

      const [resultMessage] = await Promise.all([localCleanup, remoteCleanup]);
      return publish("signed-out", { message: resultMessage, notice: revokeServer });
    });
  }

  async function refreshProfile() {
    const previous = session;
    if (!previous || closed) {
      return { ...status, ok: false, syncError: "当前未登录。" };
    }
    const expectedGeneration = sessionGeneration;
    if (activeRefresh && activeRefresh.generation === expectedGeneration) {
      return activeRefresh.promise;
    }

    const controller = new AbortController();
    const promise = (async () => {
      let stagedSession = previous;
      try {
        const { record: refreshed, rotated } = await validate(previous, controller.signal, {
          onRotated: async (staged) => {
            if (closed || controller.signal.aborted || sessionGeneration !== expectedGeneration) return;
            stagedSession = staged;
            if (session === previous || session === stagedSession) {
              session = staged;
            }
            await saveGuarded(staged, expectedGeneration, controller.signal).catch(() => {});
          },
        });
        if (
          closed ||
          controller.signal.aborted ||
          sessionGeneration !== expectedGeneration ||
          (session !== previous && session !== stagedSession)
        ) {
          return { ...status, ok: false, stale: true };
        }
        // Reject silent account/subject switch during routine profile refresh!
        const prevSub = previous.accountId || (previous.user?.id ? String(previous.user.id) : null);
        const nextSub = refreshed.accountId || (refreshed.user?.id ? String(refreshed.user.id) : null);
        if (prevSub && nextSub && prevSub !== nextSub) {
          if (activeRefresh?.controller === controller) activeRefresh = null;
          const nextStatus = await endSession({
            revokeServer: false,
            message: "检测到服务端登录账号发生变化，已自动退出当前会话，请重新登录。",
            excludeRefreshController: controller,
          });
          return { ...nextStatus, ok: false, syncError: "账号身份已变更，请重新登录。" };
        }
        if (rotated) {
          await saveGuarded(refreshed, expectedGeneration, controller.signal).catch(() => {});
          if (closed || sessionGeneration !== expectedGeneration) {
            return { ...status, ok: false, stale: true };
          }
        }
        const nextStatus = publishSession(refreshed, { bumpGeneration: false, reason: "refresh" });
        return { ...nextStatus, ok: true };
      } catch (error) {
        if (
          closed ||
          controller.signal.aborted ||
          sessionGeneration !== expectedGeneration ||
          (session !== previous && session !== stagedSession)
        ) {
          return { ...status, ok: false, stale: true };
        }
        if (error instanceof DesktopAuthError && error.code === "AUTH_EXPIRED") {
          // Detach THIS refresh before invoking endSession so endSession never deadlocks waiting on itself!
          if (activeRefresh?.controller === controller) activeRefresh = null;
          const nextStatus = await endSession({
            revokeServer: false,
            message: error.message,
            excludeRefreshController: controller,
          });
          return { ...nextStatus, ok: false, syncError: error.message };
        }
        const syncError = publicMessage(error, "暂时无法同步账号信息，请稍后重试。");
        return { ...status, ok: false, syncError };
      } finally {
        if (activeRefresh?.controller === controller) {
          activeRefresh = null;
        }
      }
    })();

    activeRefresh = { generation: expectedGeneration, controller, promise };
    return promise;
  }

  return {
    getStatus: () => status,
    getOrigin: () => origin ?? null,
    getSessionGeneration: () => sessionGeneration,
    setOrigin(nextOrigin) {
      if (closed || session || operation) return false;
      sessionGeneration += 1;
      origin = nextOrigin || DEFAULT_AUTH_ORIGIN;
      if (status.state === "signed-out") {
        publish("signed-out", {
          ...(status.message ? { message: status.message } : {}),
          ...(status.notice ? { notice: status.notice } : {}),
        });
      }
      return true;
    },
    getGateway() {
      if (!session || Date.parse(session.expiresAt) <= Date.now()) return undefined;
      return {
        origin: session.origin,
        baseUrl: new URL("/v1", session.origin).href,
        credentialKind: session.credentialKind || "desktop_api_key",
        apiKey: session.apiKey,
        modelId: session.modelId,
        accountId: session.accountId ?? (session.user?.id ? String(session.user.id) : null),
        sessionGeneration,
        capabilities: session.capabilities,
        user: session.user,
      };
    },
    restore,
    refreshProfile,
    revalidate: refreshProfile,
    signIn,
    signInWeb,
    signInPkce,
    reopenAuthorizePage,
    cancelSignIn() {
      if (status.state === "waiting-browser") {
        webLoginWindow?.close?.();
        operation?.abort();
      }
      return status;
    },
    signOut: () => endSession({ revokeServer: true, message: "已退出当前客户端账号。" }),
    drainLocalCleanup: () => pendingLocalClear,
    close() {
      closed = true;
      sessionGeneration += 1;
      clearTimeout(expiryTimer);
      activeRefresh?.controller.abort();
      webLoginWindow?.close?.();
      operation?.abort();
    },
  };
}
