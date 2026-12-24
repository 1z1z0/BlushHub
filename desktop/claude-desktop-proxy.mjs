/**
 * claude-desktop-proxy.mjs implements BlushHub's built-in lightweight local
 * HTTP routing proxy for Claude Desktop (`3p` Enterprise Gateway mode).
 *
 * When a user maps any Claude Desktop tier (Sonnet / Opus / Fable / Haiku) to
 * a non-`claude-*` upstream model (e.g. `deepseek-flash`, `gpt-*`, `glm-*`) or
 * requires a BlushAPI group-routing header, Claude Desktop's direct mode cannot
 * accept raw third-party model IDs. This loopback-only (`127.0.0.1`) server
 * exposes:
 *   - `GET  /claude-desktop/v1/models`    (model discovery with 1M & descriptions)
 *   - `POST /claude-desktop/v1/messages`  (token auth, model rewrite, full SSE streaming)
 *   - `POST /claude-desktop/v1/messages/count_tokens`
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { readTextIfExists, writeAtomicFile } from "./app-file.mjs";

export const CLAUDE_DESKTOP_PROXY_PREFIX = "/claude-desktop";
export const DEFAULT_CLAUDE_DESKTOP_PROXY_PORT = 15721;
export const DEFAULT_MODEL_CREATED_AT = "2024-01-01T00:00:00Z";
export const ONE_M_CONTEXT_MARKER = "[1m]";

export const CLAUDE_DESKTOP_ROLE_ROUTE_IDS = Object.freeze({
  sonnet: "claude-sonnet-5",
  opus: "claude-opus-5",
  fable: "claude-fable-5",
  haiku: "claude-haiku-5-5",
});

const LEGACY_OPUS_ROUTE_ID = "claude-opus-4-8";
const LEGACY_HAIKU_ROUTE_ID = "claude-haiku-4-5";
const MAX_REQUEST_BODY_BYTES = 32 * 1024 * 1024;
const MAX_DESCRIPTION_CHARS = 100;

const POINT_RELEASE_RULES = Object.freeze([
  ["claude-opus-5", "opus-5", "5", "claude-opus-5-5"],
  ["claude-sonnet-5", "sonnet-5", "5", "claude-sonnet-5-5"],
  ["claude-fable-5", "fable-5", "2", "claude-fable-5-2"],
  ["claude-fable-5", "fable-5", "1", "claude-fable-5-1"],
]);

const HOP_BY_HOP_RESPONSE_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-encoding",
  "content-length",
]);

function normalizeGatewayRoot(baseUrl) {
  return String(baseUrl || "").trim().replace(/\/+$/, "").replace(/\/v1(?:beta)?$/, "");
}

export function stripOneMSuffix(model) {
  const trimmed = String(model || "").trim();
  if (trimmed.toLowerCase().endsWith(ONE_M_CONTEXT_MARKER)) {
    return trimmed.slice(0, trimmed.length - ONE_M_CONTEXT_MARKER.length).trimEnd();
  }
  return trimmed;
}

/**
 * isClaudeSafeModelId mirrors cc-switch's fail-all validator for Claude Desktop:
 * only `claude-(sonnet|opus|haiku|fable)-<non-empty>` or
 * `anthropic/claude-(sonnet|opus|haiku|fable)-<non-empty>` without `[1m]`.
 */
export function isClaudeSafeModelId(model) {
  const normalized = String(model || "").trim().toLowerCase();
  if (!normalized || normalized.includes(ONE_M_CONTEXT_MARKER)) return false;

  let tail = null;
  if (normalized.startsWith("anthropic/claude-")) {
    tail = normalized.slice("anthropic/claude-".length);
  } else if (normalized.startsWith("claude-")) {
    tail = normalized.slice("claude-".length);
  }
  if (!tail) return false;

  return ["sonnet-", "opus-", "haiku-", "fable-"].some(
    (prefix) => tail.startsWith(prefix) && tail.length > prefix.length,
  );
}

export function claudeRoleKeyword(model) {
  const lower = String(model || "").toLowerCase();
  if (lower.includes("opus")) return "opus";
  if (lower.includes("haiku")) return "haiku";
  if (lower.includes("fable")) return "fable";
  if (lower.includes("sonnet")) return "sonnet";
  return null;
}

export function claudeRoleRank(model) {
  switch (claudeRoleKeyword(model)) {
    case "sonnet":
      return 0;
    case "opus":
      return 1;
    case "fable":
      return 2;
    case "haiku":
      return 3;
    default:
      return 4;
  }
}

export function resolvePointReleaseRouteId(familyRouteId, upstreamModel) {
  const id = stripOneMSuffix(upstreamModel).toLowerCase();
  for (const [alias, stem, minor, clientId] of POINT_RELEASE_RULES) {
    if (alias !== familyRouteId) continue;
    for (const sep of [".", "-"]) {
      const needle = `${stem}${sep}${minor}`;
      const idx = id.indexOf(needle);
      if (idx !== -1) {
        const nextChar = id[idx + needle.length] || "";
        if (!/^[0-9.]$/.test(nextChar)) {
          return clientId;
        }
      }
    }
  }
  return null;
}

export function formatDiscoveredModelDescription(groupName, upstreamModel, supports1m = true) {
  const prefix = groupName ? `BlushAPI (${groupName})` : "BlushAPI";
  const suffix = supports1m ? " · 1M" : "";
  return `${prefix} · ${upstreamModel}${suffix}`.slice(0, MAX_DESCRIPTION_CHARS);
}

/**
 * buildClaudeDesktopProxyRoutes converts user-configured role model slots into
 * Claude Desktop safe route IDs (`claude-sonnet-5`, `claude-opus-5`,
 * `claude-fable-5`, `claude-haiku-5-5`) ordered as Sonnet -> Opus -> Fable -> Haiku.
 */
export function buildClaudeDesktopProxyRoutes({
  sonnetModelId = "",
  opusModelId = "",
  fableModelId = "",
  haikuModelId = "",
  sonnetLabel = "",
  opusLabel = "",
  fableLabel = "",
  haikuLabel = "",
  groupName = "",
} = {}) {
  const rawSlots = [
    {
      role: "sonnet",
      baseRouteId: CLAUDE_DESKTOP_ROLE_ROUTE_IDS.sonnet,
      upstreamModel: String(sonnetModelId || "").trim(),
      customLabel: String(sonnetLabel || "").trim(),
    },
    {
      role: "opus",
      baseRouteId: CLAUDE_DESKTOP_ROLE_ROUTE_IDS.opus,
      upstreamModel: String(opusModelId || "").trim(),
      customLabel: String(opusLabel || "").trim(),
    },
    {
      role: "fable",
      baseRouteId: CLAUDE_DESKTOP_ROLE_ROUTE_IDS.fable,
      upstreamModel: String(fableModelId || "").trim(),
      customLabel: String(fableLabel || "").trim(),
    },
    {
      role: "haiku",
      baseRouteId: CLAUDE_DESKTOP_ROLE_ROUTE_IDS.haiku,
      upstreamModel: String(haikuModelId || "").trim(),
      customLabel: String(haikuLabel || "").trim(),
    },
  ].filter((slot) => slot.upstreamModel.length > 0);

  const usedRouteIds = new Set();
  const routes = [];
  for (const slot of rawSlots) {
    const pointRelease = resolvePointReleaseRouteId(slot.baseRouteId, slot.upstreamModel);
    const candidateId = pointRelease && !usedRouteIds.has(pointRelease) ? pointRelease : slot.baseRouteId;
    if (usedRouteIds.has(candidateId)) continue;
    usedRouteIds.add(candidateId);
    const cleanUpstream = stripOneMSuffix(slot.upstreamModel);
    routes.push({
      routeId: candidateId,
      role: slot.role,
      upstreamModel: cleanUpstream,
      labelOverride: slot.customLabel || cleanUpstream,
      supports1m: true,
      description: formatDiscoveredModelDescription(groupName, cleanUpstream, true),
    });
  }

  routes.sort((a, b) => claudeRoleRank(a.routeId) - claudeRoleRank(b.routeId) || a.routeId.localeCompare(b.routeId));
  return routes;
}

export function buildClaudeDesktopModelsResponse(routes = []) {
  const data = routes.map((route) => ({
    type: "model",
    id: route.routeId,
    created_at: DEFAULT_MODEL_CREATED_AT,
    ...(route.supports1m !== false ? { supports1m: true } : {}),
    description:
      typeof route.description === "string" && route.description.trim()
        ? route.description.trim().slice(0, MAX_DESCRIPTION_CHARS)
        : formatDiscoveredModelDescription("", route.upstreamModel, route.supports1m !== false),
  }));
  return {
    data,
    has_more: false,
    first_id: data[0]?.id ?? null,
    last_id: data.at(-1)?.id ?? null,
  };
}

/**
 * resolveClaudeDesktopUpstreamModel maps an incoming Claude Desktop `model`
 * identifier to the configured upstream model ID using exact route lookup,
 * legacy opus/haiku alias compatibility, and role-keyword fallback.
 */
export function resolveClaudeDesktopUpstreamModel(requestedRaw, routes = []) {
  const trimmed = String(requestedRaw || "").trim();
  if (!trimmed) {
    return { ok: false, error: "Claude Desktop request is missing the model field" };
  }
  const requested = stripOneMSuffix(trimmed);
  if (!Array.isArray(routes) || routes.length === 0) {
    return { ok: false, error: `Claude Desktop model route is not configured: ${trimmed}` };
  }

  // 1. Exact route ID match
  const exact = routes.find((r) => r.routeId === requested);
  if (exact) return { ok: true, upstreamModel: exact.upstreamModel, route: exact };

  // 2. Legacy / point-release alias compatibility
  const aliasMatch = routes.find((r) => {
    if ((r.routeId === "claude-opus-5" || r.routeId === "claude-opus-5-5") && (requested === "claude-opus-5" || requested === LEGACY_OPUS_ROUTE_ID)) {
      return true;
    }
    if ((r.routeId === "claude-sonnet-5" || r.routeId === "claude-sonnet-5-5") && requested === "claude-sonnet-5") {
      return true;
    }
    if ((r.routeId === "claude-fable-5" || r.routeId === "claude-fable-5-1" || r.routeId === "claude-fable-5-2") && requested === "claude-fable-5") {
      return true;
    }
    if (r.routeId === "claude-haiku-5-5" && requested === LEGACY_HAIKU_ROUTE_ID) {
      return true;
    }
    return false;
  });
  if (aliasMatch) return { ok: true, upstreamModel: aliasMatch.upstreamModel, route: aliasMatch };

  // 3. Role keyword fallback for Claude-safe dated model IDs (e.g. claude-haiku-4-5-20251001)
  if (isClaudeSafeModelId(requested)) {
    const role = claudeRoleKeyword(requested);
    if (role) {
      const byRole =
        routes.find((r) => (r.role || claudeRoleKeyword(r.routeId)) === role) ??
        (role === "fable" ? routes.find((r) => (r.role || claudeRoleKeyword(r.routeId)) === "opus") : null);
      if (byRole) return { ok: true, upstreamModel: byRole.upstreamModel, route: byRole };
    }
  }

  return { ok: false, error: `Claude Desktop model route is not configured: ${trimmed}` };
}

export function verifyGatewayRequestToken(headers, expectedToken) {
  if (!expectedToken || typeof expectedToken !== "string") return false;
  const candidates = [];
  const auth = typeof headers?.authorization === "string" ? headers.authorization.trim() : "";
  if (auth.toLowerCase().startsWith("bearer ")) {
    candidates.push(auth.slice(7).trim());
  }
  const xApiKey = typeof headers?.["x-api-key"] === "string" ? headers["x-api-key"].trim() : "";
  if (xApiKey) candidates.push(xApiKey);

  const expectedBuf = Buffer.from(expectedToken, "utf8");
  for (const token of candidates) {
    if (!token) continue;
    const actualBuf = Buffer.from(token, "utf8");
    if (actualBuf.length === expectedBuf.length && timingSafeEqual(actualBuf, expectedBuf)) {
      return true;
    }
  }
  return false;
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function readRequestBody(req, maxBytes = MAX_REQUEST_BODY_BYTES) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        rejectBody(Object.assign(new Error("Request body too large"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolveBody(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      rejectBody(err);
    });
  });
}

function generateGatewayToken() {
  return `blush-cd-${randomBytes(16).toString("hex")}`;
}

/**
 * createClaudeDesktopProxy manages a loopback-only HTTP routing proxy for
 * Claude Desktop with persisted port, gateway token, and route configuration.
 */
export function createClaudeDesktopProxy({
  stateFilePath = null,
  fetcher = globalThis.fetch,
  onStateChange = () => {},
} = {}) {
  let state = {
    port: DEFAULT_CLAUDE_DESKTOP_PROXY_PORT,
    gatewayToken: "",
    enabled: false,
    upstreamOrigin: "",
    upstreamApiKey: "",
    groupHeader: null,
    groupName: "",
    routes: [],
  };
  let server = null;
  let boundPort = null;
  let lastError = null;
  const activeSockets = new Set();

  function getListenUrl(port = boundPort ?? state.port) {
    return port ? `http://127.0.0.1:${port}${CLAUDE_DESKTOP_PROXY_PREFIX}` : null;
  }

  function getPublicStatus() {
    const running = Boolean(server && server.listening && boundPort);
    return {
      running,
      enabled: Boolean(state.enabled),
      configured: Boolean(state.upstreamOrigin && state.upstreamApiKey && state.routes.length > 0),
      port: running ? boundPort : state.port,
      listenUrl: getListenUrl(running ? boundPort : state.port),
      upstreamOrigin: state.upstreamOrigin || null,
      groupName: state.groupName || null,
      routes: state.routes.map((r) => ({
        routeId: r.routeId,
        role: r.role,
        upstreamModel: r.upstreamModel,
        labelOverride: r.labelOverride,
        supports1m: r.supports1m !== false,
      })),
      lastError,
    };
  }

  function emitChange() {
    try {
      onStateChange(getPublicStatus());
    } catch {
      // Ignore listener errors.
    }
  }

  async function saveState() {
    if (!stateFilePath) return;
    await writeAtomicFile(stateFilePath, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  }

  async function load() {
    if (!stateFilePath) return getPublicStatus();
    try {
      const raw = await readTextIfExists(stateFilePath);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") {
          state = {
            port:
              Number.isSafeInteger(parsed.port) && parsed.port > 0 && parsed.port <= 65535
                ? parsed.port
                : DEFAULT_CLAUDE_DESKTOP_PROXY_PORT,
            gatewayToken: typeof parsed.gatewayToken === "string" ? parsed.gatewayToken.trim() : "",
            enabled: Boolean(parsed.enabled),
            upstreamOrigin: typeof parsed.upstreamOrigin === "string" ? normalizeGatewayRoot(parsed.upstreamOrigin) : "",
            upstreamApiKey: typeof parsed.upstreamApiKey === "string" ? parsed.upstreamApiKey.trim() : "",
            groupHeader:
              parsed.groupHeader &&
              typeof parsed.groupHeader.name === "string" &&
              typeof parsed.groupHeader.value === "string"
                ? { name: parsed.groupHeader.name, value: parsed.groupHeader.value }
                : null,
            groupName: typeof parsed.groupName === "string" ? parsed.groupName : "",
            routes: Array.isArray(parsed.routes) ? parsed.routes : [],
          };
        }
      }
    } catch {
      // Keep defaults on corrupted state file.
    }
    return getPublicStatus();
  }

  async function handleMessagesRequest(req, res, upstreamPath) {
    if (!state.upstreamOrigin || !state.upstreamApiKey) {
      sendJson(res, 503, {
        type: "error",
        error: { type: "api_error", message: "BlushHub Claude Desktop proxy upstream is not configured." },
      });
      return;
    }

    let rawBody;
    try {
      rawBody = await readRequestBody(req);
    } catch (err) {
      sendJson(res, err?.statusCode || 400, {
        type: "error",
        error: { type: "invalid_request_error", message: err instanceof Error ? err.message : "Invalid request body" },
      });
      return;
    }

    let parsedBody;
    try {
      parsedBody = JSON.parse(rawBody);
    } catch {
      sendJson(res, 400, {
        type: "error",
        error: { type: "invalid_request_error", message: "Request body must be valid JSON." },
      });
      return;
    }

    if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
      sendJson(res, 400, {
        type: "error",
        error: { type: "invalid_request_error", message: "Request body must be a JSON object." },
      });
      return;
    }

    const mapped = resolveClaudeDesktopUpstreamModel(parsedBody.model, state.routes);
    if (!mapped.ok) {
      sendJson(res, 400, {
        type: "error",
        error: { type: "invalid_request_error", message: mapped.error },
      });
      return;
    }

    parsedBody.model = mapped.upstreamModel;

    const upstreamUrl = `${normalizeGatewayRoot(state.upstreamOrigin)}${upstreamPath}`;
    const upstreamHeaders = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${state.upstreamApiKey}`,
      "x-api-key": state.upstreamApiKey,
      "anthropic-version":
        typeof req.headers["anthropic-version"] === "string" && req.headers["anthropic-version"].trim()
          ? req.headers["anthropic-version"].trim()
          : "2023-06-01",
    };
    if (typeof req.headers["anthropic-beta"] === "string" && req.headers["anthropic-beta"].trim()) {
      upstreamHeaders["anthropic-beta"] = req.headers["anthropic-beta"].trim();
    }
    if (typeof req.headers.accept === "string" && req.headers.accept.trim()) {
      upstreamHeaders.Accept = req.headers.accept.trim();
    }
    if (state.groupHeader?.name && state.groupHeader?.value) {
      upstreamHeaders[state.groupHeader.name] = state.groupHeader.value;
    }

    const abortCtrl = new AbortController();
    const onClientClose = () => abortCtrl.abort();
    res.on("close", onClientClose);

    try {
      const upstreamRes = await fetcher(upstreamUrl, {
        method: "POST",
        headers: upstreamHeaders,
        body: JSON.stringify(parsedBody),
        redirect: "error",
        signal: abortCtrl.signal,
      });

      const outHeaders = {};
      upstreamRes.headers.forEach((value, key) => {
        if (!HOP_BY_HOP_RESPONSE_HEADERS.has(key.toLowerCase())) {
          outHeaders[key] = value;
        }
      });
      if (!outHeaders["cache-control"] && !outHeaders["Cache-Control"]) {
        outHeaders["Cache-Control"] = "no-cache";
      }
      if (parsedBody.stream === true || String(outHeaders["content-type"] || "").includes("text/event-stream")) {
        outHeaders["X-Accel-Buffering"] = "no";
      }

      res.writeHead(upstreamRes.status, outHeaders);
      res.flushHeaders?.();

      if (!upstreamRes.body) {
        res.end();
        return;
      }

      const reader = upstreamRes.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value?.byteLength) continue;
          if (res.destroyed || res.writableEnded) break;
          const ok = res.write(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
          if (!ok) {
            await new Promise((r) => res.once("drain", r));
          }
        }
      } finally {
        reader.releaseLock?.();
      }
      if (!res.writableEnded) res.end();
    } catch (err) {
      if (abortCtrl.signal.aborted || res.destroyed || res.writableEnded) return;
      const msg = err instanceof Error ? err.message : "Upstream request failed";
      if (!res.headersSent) {
        sendJson(res, 502, {
          type: "error",
          error: { type: "api_error", message: `BlushAPI upstream error: ${msg}` },
        });
      } else {
        res.end();
      }
    } finally {
      res.off("close", onClientClose);
    }
  }

  async function handleRequest(req, res) {
    const parsedUrl = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = parsedUrl.pathname.replace(/\/+$/, "") || "/";

    if (
      pathname !== `${CLAUDE_DESKTOP_PROXY_PREFIX}/v1/models` &&
      pathname !== `${CLAUDE_DESKTOP_PROXY_PREFIX}/v1/messages` &&
      pathname !== `${CLAUDE_DESKTOP_PROXY_PREFIX}/v1/messages/count_tokens`
    ) {
      sendJson(res, 404, {
        type: "error",
        error: { type: "not_found_error", message: `Unknown Claude Desktop proxy path: ${pathname}` },
      });
      return;
    }

    if (!verifyGatewayRequestToken(req.headers, state.gatewayToken)) {
      sendJson(res, 401, {
        type: "error",
        error: { type: "authentication_error", message: "Invalid Claude Desktop gateway token." },
      });
      return;
    }

    if (req.method === "GET" && pathname === `${CLAUDE_DESKTOP_PROXY_PREFIX}/v1/models`) {
      sendJson(res, 200, buildClaudeDesktopModelsResponse(state.routes));
      return;
    }

    if (req.method === "POST" && pathname === `${CLAUDE_DESKTOP_PROXY_PREFIX}/v1/messages`) {
      await handleMessagesRequest(req, res, "/v1/messages");
      return;
    }

    if (req.method === "POST" && pathname === `${CLAUDE_DESKTOP_PROXY_PREFIX}/v1/messages/count_tokens`) {
      await handleMessagesRequest(req, res, "/v1/messages/count_tokens");
      return;
    }

    sendJson(res, 405, {
      type: "error",
      error: { type: "invalid_request_error", message: `Method ${req.method} not allowed.` },
    });
  }

  function bindServer(port) {
    return new Promise((resolveBind, rejectBind) => {
      const srv = createServer((req, res) => {
        void handleRequest(req, res);
      });
      srv.on("connection", (socket) => {
        activeSockets.add(socket);
        socket.on("close", () => activeSockets.delete(socket));
      });
      srv.once("error", (err) => {
        rejectBind(err);
      });
      srv.listen(port, "127.0.0.1", () => {
        const addr = srv.address();
        const actualPort = typeof addr === "object" && addr ? addr.port : port;
        resolveBind({ srv, actualPort });
      });
    });
  }

  async function start({ allowPortFallback = true } = {}) {
    if (!state.upstreamOrigin || !state.upstreamApiKey || !state.routes.length) {
      lastError = "尚未配置 Claude Desktop 本地路由映射，请先导入配置。";
      emitChange();
      return { ok: false, error: lastError, status: getPublicStatus() };
    }

    if (!state.gatewayToken) {
      state.gatewayToken = generateGatewayToken();
    }

    if (server && server.listening && boundPort) {
      state.enabled = true;
      lastError = null;
      await saveState();
      emitChange();
      return {
        ok: true,
        port: boundPort,
        listenUrl: getListenUrl(boundPort),
        gatewayToken: state.gatewayToken,
        status: getPublicStatus(),
      };
    }

    const desiredPort =
      Number.isSafeInteger(state.port) && state.port >= 0 && state.port <= 65535
        ? state.port
        : DEFAULT_CLAUDE_DESKTOP_PROXY_PORT;

    try {
      let bound;
      try {
        bound = await bindServer(desiredPort);
      } catch (err) {
        if (err && err.code === "EADDRINUSE" && allowPortFallback && desiredPort !== 0) {
          bound = await bindServer(0);
        } else {
          throw err;
        }
      }
      server = bound.srv;
      boundPort = bound.actualPort;
      state.port = bound.actualPort;
      state.enabled = true;
      lastError = null;
      await saveState();
      emitChange();
      return {
        ok: true,
        port: boundPort,
        listenUrl: getListenUrl(boundPort),
        gatewayToken: state.gatewayToken,
        status: getPublicStatus(),
      };
    } catch (err) {
      lastError = err instanceof Error ? err.message : "无法启动本地路由服务。";
      emitChange();
      return { ok: false, error: lastError, status: getPublicStatus() };
    }
  }

  async function stop({ disablePersistence = false } = {}) {
    if (disablePersistence) {
      state.enabled = false;
    }
    const srv = server;
    server = null;
    boundPort = null;
    if (srv) {
      for (const sock of activeSockets) {
        try {
          sock.destroy();
        } catch {}
      }
      activeSockets.clear();
      await new Promise((resolveClose) => srv.close(() => resolveClose()));
    }
    lastError = null;
    await saveState();
    emitChange();
    return { ok: true, status: getPublicStatus() };
  }

  async function configureAndStart({
    origin,
    apiKey,
    groupHeader = null,
    groupName = "",
    routes = [],
    preferredPort,
  }) {
    if (!state.gatewayToken) {
      state.gatewayToken = generateGatewayToken();
    }
    if (Number.isSafeInteger(preferredPort) && preferredPort >= 0 && preferredPort <= 65535) {
      if (server && boundPort !== null && preferredPort !== 0 && preferredPort !== boundPort) {
        await stop({ disablePersistence: false });
      }
      state.port = preferredPort;
    }
    state.upstreamOrigin = normalizeGatewayRoot(origin);
    state.upstreamApiKey = String(apiKey || "").trim();
    state.groupHeader = groupHeader?.name && groupHeader?.value
      ? { name: String(groupHeader.name), value: String(groupHeader.value) }
      : null;
    state.groupName = String(groupName || "");
    state.routes = Array.isArray(routes) ? routes : [];
    state.enabled = true;
    await saveState();
    return await start({ allowPortFallback: true });
  }

  async function restoreAutoStart() {
    await load();
    if (state.enabled && state.upstreamOrigin && state.upstreamApiKey && state.routes.length > 0) {
      return await start({ allowPortFallback: false });
    }
    return { ok: true, status: getPublicStatus() };
  }

  return {
    load,
    start,
    stop,
    close: () => stop({ disablePersistence: false }),
    configureAndStart,
    restoreAutoStart,
    getPublicStatus,
    getGatewayToken: () => {
      if (!state.gatewayToken) state.gatewayToken = generateGatewayToken();
      return state.gatewayToken;
    },
  };
}
