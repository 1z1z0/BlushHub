/**
 * claude-desktop-proxy.mjs implements BlushHub's built-in lightweight local
 * HTTP routing proxy for Claude Desktop (`3p` Enterprise Gateway mode).
 *
 * Exposes loopback-only (`127.0.0.1`):
 *   - `GET  /claude-desktop/v1/models`
 *   - `POST /claude-desktop/v1/messages`  (token auth, model rewrite, full SSE streaming)
 *   - `POST /claude-desktop/v1/messages/count_tokens`
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { rm } from "node:fs/promises";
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
const DEFAULT_UPSTREAM_IDLE_TIMEOUT_MS = 120_000;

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

export function resolveClaudeDesktopUpstreamModel(requestedRaw, routes = []) {
  const trimmed = String(requestedRaw || "").trim();
  if (!trimmed) {
    return { ok: false, error: "Claude Desktop request is missing the model field" };
  }
  const requested = stripOneMSuffix(trimmed);
  if (!Array.isArray(routes) || routes.length === 0) {
    return { ok: false, error: `Claude Desktop model route is not configured: ${trimmed}` };
  }

  const exact = routes.find((r) => r.routeId === requested);
  if (exact) return { ok: true, upstreamModel: exact.upstreamModel, route: exact };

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
  if (res.destroyed || res.writableEnded) return;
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
        req.pause();
        rejectBody(Object.assign(new Error("Request body too large"), { statusCode: 413 }));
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

function waitForDrainOrClose(res, signal = null) {
  return new Promise((resolveDrain, rejectDrain) => {
    if (res.destroyed || res.writableEnded || signal?.aborted) {
      resolveDrain(false);
      return;
    }
    const cleanup = () => {
      res.off("drain", onDrain);
      res.off("close", onClose);
      res.off("error", onError);
      signal?.removeEventListener("abort", onAbort);
    };
    const onDrain = () => {
      cleanup();
      resolveDrain(true);
    };
    const onClose = () => {
      cleanup();
      resolveDrain(false);
    };
    const onAbort = () => {
      cleanup();
      resolveDrain(false);
    };
    const onError = (err) => {
      cleanup();
      rejectDrain(err);
    };
    res.once("drain", onDrain);
    res.once("close", onClose);
    res.once("error", onError);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function generateGatewayToken() {
  return `blush-cd-${randomBytes(16).toString("hex")}`;
}

function createEmptyState(port = DEFAULT_CLAUDE_DESKTOP_PROXY_PORT) {
  return {
    port,
    gatewayToken: "",
    enabled: false,
    upstreamOrigin: "",
    upstreamApiKey: "",
    groupHeader: null,
    groupName: "",
    routes: [],
  };
}

export function createClaudeDesktopProxy({
  stateFilePath = null,
  fetcher = globalThis.fetch,
  onStateChange = () => {},
  upstreamIdleTimeoutMs = DEFAULT_UPSTREAM_IDLE_TIMEOUT_MS,
} = {}) {
  let state = createEmptyState();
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
    let timedOut = false;
    let idleTimer = null;
    const resetIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      if (upstreamIdleTimeoutMs > 0) {
        idleTimer = setTimeout(() => {
          timedOut = true;
          abortCtrl.abort();
        }, upstreamIdleTimeoutMs);
        idleTimer.unref?.();
      }
    };
    const clearIdleTimer = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };

    const onClientClose = () => {
      if (!res.writableEnded) abortCtrl.abort();
    };
    res.on("close", onClientClose);

    let isSse = parsedBody.stream === true;
    try {
      resetIdleTimer();
      const upstreamRes = await fetcher(upstreamUrl, {
        method: "POST",
        headers: upstreamHeaders,
        body: JSON.stringify(parsedBody),
        redirect: "error",
        signal: abortCtrl.signal,
      });
      resetIdleTimer();

      const outHeaders = {};
      upstreamRes.headers.forEach((value, key) => {
        if (!HOP_BY_HOP_RESPONSE_HEADERS.has(key.toLowerCase())) {
          outHeaders[key] = value;
        }
      });
      if (!outHeaders["cache-control"] && !outHeaders["Cache-Control"]) {
        outHeaders["Cache-Control"] = "no-cache";
      }
      if (isSse || String(outHeaders["content-type"] || outHeaders["Content-Type"] || "").includes("text/event-stream")) {
        isSse = true;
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
          resetIdleTimer();
          const { done, value } = await reader.read();
          if (done) break;
          if (!value?.byteLength) continue;
          if (res.destroyed || res.writableEnded) {
            await reader.cancel().catch(() => {});
            break;
          }
          const ok = res.write(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
          if (!ok) {
            const canContinue = await waitForDrainOrClose(res, abortCtrl.signal);
            if (!canContinue) {
              await reader.cancel().catch(() => {});
              if (timedOut) throw new Error("BlushAPI upstream stream timed out.");
              break;
            }
          }
        }
      } catch (readErr) {
        await reader.cancel().catch(() => {});
        throw readErr;
      } finally {
        clearIdleTimer();
        reader.releaseLock?.();
      }
      if (!res.destroyed && !res.writableEnded) res.end();
    } catch (err) {
      clearIdleTimer();
      if (res.destroyed || res.writableEnded) return;
      if (abortCtrl.signal.aborted && !timedOut) return;
      const msg = timedOut
        ? "BlushAPI upstream stream timed out."
        : err instanceof Error
          ? err.message
          : "Upstream request failed";
      if (!res.headersSent) {
        sendJson(res, timedOut ? 504 : 502, {
          type: "error",
          error: { type: "api_error", message: `BlushAPI upstream error: ${msg}` },
        });
      } else {
        // Never pretend an aborted upstream stream completed cleanly (HTTP 200 normal EOF):
        // emit an Anthropic SSE error event if SSE, then abort the downstream socket.
        if (isSse) {
          try {
            const errEvent = `event: error\ndata: ${JSON.stringify({
              type: "error",
              error: { type: "api_error", message: `BlushAPI upstream stream interrupted: ${msg}` },
            })}\n\n`;
            res.write(errEvent);
          } catch {}
        }
        res.destroy(err instanceof Error ? err : new Error(msg));
      }
    } finally {
      clearIdleTimer();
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
        void handleRequest(req, res).catch((err) => {
          if (!res.destroyed && !res.writableEnded) {
            if (!res.headersSent) {
              sendJson(res, 500, {
                type: "error",
                error: { type: "api_error", message: err instanceof Error ? err.message : "Internal proxy error." },
              });
            } else {
              res.destroy(err instanceof Error ? err : undefined);
            }
          }
        });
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

  async function stop({ disablePersistence = false, clearCredentials = false } = {}) {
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
    if (clearCredentials) {
      const nextEmpty = createEmptyState(state.port);
      let diskCleared = true;
      let clearError = null;
      if (stateFilePath) {
        try {
          await rm(stateFilePath, { force: false });
        } catch (rmErr) {
          if (rmErr && rmErr.code !== "ENOENT") {
            // File locked (e.g. EBUSY): try overwriting with scrubbed disabled state before reporting failure.
            try {
              state = nextEmpty;
              await saveState();
            } catch (writeErr) {
              diskCleared = false;
              clearError = writeErr instanceof Error ? writeErr.message : String(writeErr);
            }
          }
        }
      }
      state = nextEmpty;
      lastError = clearError;
      emitChange();
      if (!diskCleared) {
        return {
          ok: false,
          cleared: false,
          error: `无法清理代理凭据文件：${clearError || "磁盘写入失败"}`,
          status: getPublicStatus(),
        };
      }
      return { ok: true, cleared: true, status: getPublicStatus() };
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
    rotateToken = false,
  }) {
    const prevState = structuredClone(state);
    try {
      if (!state.gatewayToken || rotateToken) {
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
      const started = await start({ allowPortFallback: true });
      if (!started.ok) {
        state = prevState;
        await saveState().catch(() => {});
        emitChange();
      }
      return started;
    } catch (err) {
      state = prevState;
      emitChange();
      return {
        ok: false,
        error: err instanceof Error ? err.message : "保存本地路由代理配置失败。",
        status: getPublicStatus(),
      };
    }
  }

  async function restoreAutoStart() {
    await load();
    if (state.enabled && state.upstreamOrigin && state.upstreamApiKey && state.routes.length > 0) {
      return await start({ allowPortFallback: false });
    }
    return { ok: true, status: getPublicStatus() };
  }

  function snapshotInternal() {
    return {
      wasRunning: Boolean(server && server.listening && boundPort),
      state: structuredClone(state),
    };
  }

  async function restoreInternal(snap) {
    if (!snap) return;
    await stop({ disablePersistence: false }).catch(() => {});
    state = structuredClone(snap.state);
    if (!state.upstreamOrigin && !state.upstreamApiKey && stateFilePath) {
      await rm(stateFilePath, { force: true }).catch(() => {});
    } else {
      await saveState().catch(() => {});
    }
    if (snap.wasRunning && state.upstreamOrigin && state.upstreamApiKey && state.routes.length > 0) {
      await start({ allowPortFallback: true }).catch(() => {});
    } else {
      emitChange();
    }
  }

  return {
    load,
    start,
    stop,
    forgetConfiguration: () => stop({ disablePersistence: true, clearCredentials: true }),
    close: () => stop({ disablePersistence: false }),
    configureAndStart,
    restoreAutoStart,
    snapshotInternal,
    restoreInternal,
    getPublicStatus,
    getGatewayToken: () => {
      if (!state.gatewayToken) state.gatewayToken = generateGatewayToken();
      return state.gatewayToken;
    },
  };
}
