/**
 * oauth-loopback.mjs provides constant-time OAuth state comparison, hardened
 * loopback HTML response helpers, and a single-claim local HTTP callback server
 * for BlushAPI browser PKCE login.
 */
import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

const LOOPBACK_SERVER_OPTIONS = Object.freeze({
  requestTimeout: 10_000,
  headersTimeout: 10_000,
  connectionsCheckingInterval: 1_000,
  keepAliveTimeout: 1_000,
  maxHeaderSize: 8192,
});

const privateHeaders = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "Connection": "close",
};

const htmlHeaders = {
  ...privateHeaders,
  "Content-Type": "text/html; charset=utf-8",
  "Content-Security-Policy": "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
};

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function matchesOAuthState(expected, received) {
  if (!expected || !received) return false;
  const lhs = Buffer.from(expected, "utf8");
  const rhs = Buffer.from(received, "utf8");
  return lhs.length === rhs.length && timingSafeEqual(lhs, rhs);
}

export function sendOAuthCallbackResponse(response, status, html) {
  response.writeHead(status, html === undefined ? privateHeaders : htmlHeaders);
  response.end(html);
}

export function sendOAuthCallbackHtml(response, status, title, message) {
  const safeTitle = escapeHtml(title);
  const safeMessage = escapeHtml(message);
  sendOAuthCallbackResponse(
    response,
    status,
    `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${safeTitle}</title><body style="font-family:system-ui,sans-serif;max-width:460px;margin:48px auto;padding:0 20px;line-height:1.6"><h1>${safeTitle}</h1><p>${safeMessage}</p></body></html>`,
  );
}

export async function startOAuthLoopbackServer({
  host = "127.0.0.1",
  callbackPath = "/callback",
  maxConnections = 24,
  getExpectedState,
  timeoutMs = 300_000,
  signal,
  onCallback,
  createCancelError = () => new Error("已取消本次登录。"),
  createTimeoutError = () => new Error("浏览器登录已超时，请重新登录。"),
  createListenError = () => new Error("无法开启本机授权回调，请重试。"),
  createServerError = () => new Error("本机授权回调已中断。"),
} = {}) {
  if (signal?.aborted) throw createCancelError();

  const controller = new AbortController();
  const server = createServer(LOOPBACK_SERVER_OPTIONS);
  server.maxConnections = maxConnections;
  server.maxRequestsPerSocket = 1;

  let redirectUri = "";
  let expectedHost = "";
  let claimed = false;
  let settled = false;
  let closing = false;
  let timer;
  let resolveDone;
  let rejectDone;
  const done = new Promise((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });
  void done.catch(() => {});

  function clearTimer() {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  }

  function settle(error, value) {
    if (settled) return;
    settled = true;
    clearTimer();
    signal?.removeEventListener("abort", handleAbort);
    if (error) {
      controller.abort();
      rejectDone(error);
    } else {
      resolveDone(value);
    }
    server.close();
  }

  function handleAbort() {
    if (settled) return;
    settle(createCancelError());
    server.closeAllConnections();
  }

  function close() {
    if (!settled) settle(createCancelError());
    if (closing) return;
    closing = true;
    server.close();
    server.closeAllConnections();
  }

  server.on("request", (request, response) => {
    if (!redirectUri || request.method !== "GET" || request.headers.host !== expectedHost) {
      sendOAuthCallbackHtml(response, 400, "无效的登录回调", "请返回 BlushHub 后重试。");
      return;
    }
    let reqUrl;
    try {
      reqUrl = new URL(request.url || "/", `http://${expectedHost}`);
    } catch {
      sendOAuthCallbackHtml(response, 400, "无效的登录回调", "请返回 BlushHub 后重试。");
      return;
    }
    if (reqUrl.pathname !== callbackPath) {
      sendOAuthCallbackHtml(response, 400, "无效的登录回调", "请返回 BlushHub 后重试。");
      return;
    }
    if (claimed || settled) {
      sendOAuthCallbackHtml(response, 409, "登录回调已处理", "请返回 BlushHub 查看结果。");
      return;
    }
    const expectedState = typeof getExpectedState === "function" ? getExpectedState() : getExpectedState;
    const states = reqUrl.searchParams.getAll("state");
    if (states.length !== 1 || !matchesOAuthState(expectedState, states[0])) {
      sendOAuthCallbackHtml(response, 400, "无效的登录回调", "请返回 BlushHub 后重试。");
      return;
    }
    onCallback({
      params: reqUrl.searchParams,
      redirectUri,
      response,
      signal: controller.signal,
      claim: () => {
        claimed = true;
      },
      isSettled: () => settled,
      settle,
    });
  });

  try {
    await new Promise((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen({ host, port: 0 }, () => {
        server.removeListener("error", rejectListen);
        resolveListen();
      });
    });
  } catch (error) {
    close();
    throw createListenError(error);
  }

  server.on("error", () => settle(createServerError()));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  expectedHost = `${host}:${port}`;
  redirectUri = `http://${expectedHost}${callbackPath}`;

  signal?.addEventListener("abort", handleAbort, { once: true });
  if (signal?.aborted) handleAbort();

  if (!settled && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => {
      settle(createTimeoutError());
      server.closeAllConnections();
    }, timeoutMs);
    timer.unref?.();
  }

  return { redirectUri, done, close };
}
