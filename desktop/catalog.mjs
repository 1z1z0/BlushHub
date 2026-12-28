/**
 * catalog.mjs loads BlushAPI groups and models for both `web_jwt` sessions
 * (`/api/v1/groups/available` + `/api/v1/keys`) and `desktop_api_key` sessions
 * (`/api/v1/desktop/catalog` + `/api/v1/desktop/client-keys`), filters eligible
 * groups/models per coding client protocol, and provisions or reuses dedicated
 * permanent single-group `sk-...` API keys.
 */
import { randomUUID } from "node:crypto";
import { normalizeCapabilities } from "./auth.mjs";

const REQUEST_TIMEOUT_MS = 12_000;

export const CLIENT_PROTOCOL_REQUIREMENTS = Object.freeze({
  codex: Object.freeze(["openai_responses"]),
  claude: Object.freeze(["anthropic_messages"]),
  "claude-code": Object.freeze(["anthropic_messages"]),
  "claude-desktop": Object.freeze(["anthropic_messages"]),
  antigravity: Object.freeze(["gemini_generate_content"]),
  "antigravity:openai": Object.freeze(["openai_chat_completions"]),
});

const CLIENT_KEY_PREFIXES = Object.freeze({
  codex: "BlushHub · Codex",
  "codex-image": "BlushHub · Codex Image",
  claude: "BlushHub · Claude Code",
  "claude-code": "BlushHub · Claude Code",
  "claude-desktop": "BlushHub · Claude Desktop",
  antigravity: "BlushHub · Antigravity",
});

export function extractSafeErrorMessage(body, fallback) {
  const candidates = [
    body?.message,
    body?.error?.message,
    body?.detail?.message,
    body?.detail,
    body?.error,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string") {
      const cleaned = candidate.replace(/[\x00-\x1f\x7f]/g, " ").trim();
      if (cleaned) return cleaned.slice(0, 280);
    }
  }
  return fallback;
}

function normalizeProtocolList(item) {
  const seen = new Set();
  const addAll = (arr) => {
    if (!Array.isArray(arr)) return;
    for (const entry of arr) {
      if (typeof entry === "string" && entry.trim()) seen.add(entry.trim().toLowerCase());
    }
  };
  addAll(item?.protocols);
  addAll(item?.native_protocols);
  if (item?.protocol_attributes && typeof item.protocol_attributes === "object") {
    addAll(Object.keys(item.protocol_attributes));
  }
  return [...seen];
}

function normalizeModelItem(item, fallbackProtocols = []) {
  if (typeof item === "string") {
    const id = item.trim();
    return id && !id.includes("*") ? { id, displayName: id, protocols: [...fallbackProtocols] } : null;
  }
  if (!item || typeof item !== "object") return null;
  const id = typeof item.id === "string" ? item.id.trim() : "";
  if (!id || id.includes("*")) return null;
  const parsedProtos = normalizeProtocolList(item);
  const protocols = parsedProtos.length > 0 ? parsedProtos : [...fallbackProtocols];
  const displayName =
    (typeof item.display_name === "string" && item.display_name.trim()) ||
    (typeof item.attributes?.display_name === "string" && item.attributes.display_name.trim()) ||
    id;
  return { id, displayName, protocols };
}

export function modelMatchesClient(model, clientId, options = {}) {
  const wireProtocol = options?.wireProtocol === "openai" ? "openai" : "genai";
  const lookupKey = clientId === "antigravity" && wireProtocol === "openai" ? "antigravity:openai" : clientId;
  const required = CLIENT_PROTOCOL_REQUIREMENTS[lookupKey];
  if (!required || !model?.id) return false;
  if (Array.isArray(model.protocols) && model.protocols.length > 0) {
    return required.some((proto) => model.protocols.includes(proto));
  }
  const lower = model.id.toLowerCase();
  if (clientId === "claude" || clientId === "claude-code") {
    return (
      lower.includes("claude") ||
      lower.includes("sonnet") ||
      lower.includes("opus") ||
      lower.includes("haiku") ||
      lower.includes("fable")
    );
  }
  if (clientId === "claude-desktop") {
    return (
      !lower.startsWith("gpt-image") &&
      !lower.startsWith("nano-banana") &&
      !lower.startsWith("sora") &&
      !lower.startsWith("veo")
    );
  }
  if (clientId === "antigravity" && wireProtocol !== "openai") {
    return lower.includes("gemini");
  }
  return !lower.startsWith("gpt-image") && !lower.startsWith("nano-banana") && !lower.startsWith("sora") && !lower.startsWith("veo");
}

async function loadWebJwtCatalog(gateway, fetcher) {
  const origin = gateway.origin;
  const authHeaders = { Authorization: `Bearer ${gateway.apiKey}` };
  const getJson = async (path, timeout = REQUEST_TIMEOUT_MS) => {
    const res = await fetcher(new URL(path, origin), {
      headers: authHeaders,
      cache: "no-store",
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.timeout(timeout),
    });
    const body = await res.json().catch(() => null);
    return { res, body };
  };

  let availRes;
  let ratesRes;
  let marketplace;
  try {
    [availRes, ratesRes, marketplace] = await Promise.all([
      getJson("/api/v1/groups/available?scope=personal"),
      getJson("/api/v1/groups/rates?scope=personal", 6_000).catch(() => null),
      fetcher(new URL("/api/v1/marketplace/models?include_capacity=false", origin), {
        cache: "no-store",
        redirect: "error",
        credentials: "omit",
        signal: AbortSignal.timeout(5_000),
      })
        .then(async (r) => (r.ok ? await r.json().catch(() => null) : null))
        .catch(() => null),
    ]);
  } catch {
    return { ok: false, code: "NETWORK_ERROR", error: "连接 BlushAPI 拉取模型目录失败，请检查网络后重试。" };
  }

  if (availRes.res.status === 401) {
    return { ok: false, code: "UNAUTHORIZED", error: "登录会话已过期，请重新登录。" };
  }
  if (!availRes.res.ok || availRes.body?.code !== 0 || !Array.isArray(availRes.body.data)) {
    return {
      ok: false,
      code: "CATALOG_ERROR",
      error: extractSafeErrorMessage(availRes.body, "无法加载当前账号可用的模型分组。"),
    };
  }

  const userRates = ratesRes?.res?.ok && ratesRes.body?.code === 0 && ratesRes.body.data && typeof ratesRes.body.data === "object"
    ? ratesRes.body.data
    : {};

  const marketplaceByGroupId = new Map();
  if (Array.isArray(marketplace?.data)) {
    for (const g of marketplace.data) {
      if (!Number.isSafeInteger(g?.id) || g.id <= 0) continue;
      marketplaceByGroupId.set(g.id, {
        displayBrand: typeof g.display_brand === "string" ? g.display_brand : "",
        description: typeof g.description === "string" ? g.description : "",
        models: (Array.isArray(g.models) ? g.models : []).map((m) => normalizeModelItem(m)).filter(Boolean),
      });
    }
  }

  const groups = [];
  for (const g of availRes.body.data) {
    if (!Number.isSafeInteger(g?.id) || g.id <= 0) continue;
    const name = (typeof g.display_name === "string" && g.display_name.trim()) || (typeof g.name === "string" ? g.name.trim() : "");
    if (!name) continue;
    const market = marketplaceByGroupId.get(g.id);
    const groupAllowedProtos = Array.isArray(g.allowed_protocols)
      ? g.allowed_protocols.filter((p) => typeof p === "string").map((p) => p.toLowerCase())
      : [];
    const modelProtosMap = g.model_protocols && typeof g.model_protocols === "object" ? g.model_protocols : {};

    let models = [];
    if (market?.models?.length) {
      models = market.models.map((item) => {
        const authProtos = Array.isArray(modelProtosMap[item.id])
          ? modelProtosMap[item.id].map((p) => String(p).toLowerCase())
          : groupAllowedProtos;
        if (!authProtos.length) return item;
        const allowedSet = new Set(authProtos);
        const intersected = item.protocols.length
          ? item.protocols.filter((p) => allowedSet.has(String(p).toLowerCase()))
          : authProtos;
        return { ...item, protocols: intersected.length ? intersected : authProtos };
      });
    } else if (Array.isArray(g.models) && g.models.length > 0) {
      models = g.models
        .map((m) => {
          const id = typeof m === "string" ? m.trim() : m?.id;
          const perModelProtos = id && Array.isArray(modelProtosMap[id])
            ? modelProtosMap[id].map((p) => String(p).toLowerCase())
            : groupAllowedProtos;
          return normalizeModelItem(m, perModelProtos);
        })
        .filter(Boolean);
    }

    const customRate = userRates[g.id] ?? userRates[String(g.id)];
    const rate = typeof customRate === "number" && Number.isFinite(customRate)
      ? customRate
      : typeof g.rate_multiplier === "number" && Number.isFinite(g.rate_multiplier)
        ? g.rate_multiplier
        : null;

    groups.push({
      id: g.id,
      name,
      rate,
      displayBrand: g.display_brand || market?.displayBrand || "",
      description: g.description || market?.description || "",
      models,
    });
  }

  if (!groups.length) {
    return { ok: false, code: "CATALOG_ERROR", error: "当前账号暂无任何可用的模型分组权限。" };
  }

  return {
    ok: true,
    catalog: {
      activeGroupId: groups[0].id,
      groups,
      capabilities: gateway.capabilities ?? normalizeCapabilities(null),
    },
  };
}

export async function loadFullCatalog(gateway, fetcher = globalThis.fetch) {
  if (gateway?.credentialKind === "web_jwt") {
    return loadWebJwtCatalog(gateway, fetcher);
  }

  const authHeaders = { Authorization: `Bearer ${gateway.apiKey}` };
  const origin = gateway.origin;

  const requestDesktop = async (path) => {
    const res = await fetcher(new URL(path, origin), {
      headers: authHeaders,
      cache: "no-store",
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const body = await res.json().catch(() => null);
    return { res, body };
  };

  let primaryCatalog;
  let marketplace;
  try {
    [primaryCatalog, marketplace] = await Promise.all([
      requestDesktop("/api/v1/desktop/catalog"),
      fetcher(new URL("/api/v1/marketplace/models?include_capacity=false", origin), {
        cache: "no-store",
        redirect: "error",
        credentials: "omit",
        signal: AbortSignal.timeout(5_000),
      })
        .then(async (r) => (r.ok ? await r.json().catch(() => null) : null))
        .catch(() => null),
    ]);
  } catch {
    return { ok: false, code: "NETWORK_ERROR", error: "连接 BlushAPI 拉取模型目录失败，请检查网络后重试。" };
  }

  if (primaryCatalog.res.status === 401) {
    return { ok: false, code: "UNAUTHORIZED", error: "登录凭证已失效，请重新登录。" };
  }

  let activeGroupId = null;
  let rawGroups = [];
  let activeModels = [];
  let capabilities = gateway.capabilities ?? normalizeCapabilities(null);

  if (primaryCatalog.res.ok && primaryCatalog.body?.code === 0 && primaryCatalog.body.data) {
    const data = primaryCatalog.body.data;
    activeGroupId = Number.isSafeInteger(data.active_group_id) ? data.active_group_id : null;
    rawGroups = Array.isArray(data.groups) ? data.groups : [];
    activeModels = (Array.isArray(data.models) ? data.models : []).map((m) => normalizeModelItem(m)).filter(Boolean);
    if (data.capabilities) capabilities = normalizeCapabilities(data.capabilities);
  } else if (primaryCatalog.res.status === 409 && Array.isArray(marketplace?.data)) {
    for (const candidate of marketplace.data) {
      if (!Number.isSafeInteger(candidate?.id) || candidate.id <= 0) continue;
      const probe = await requestDesktop(`/api/v1/desktop/catalog?group_id=${candidate.id}`).catch(() => null);
      if (probe?.res?.ok && probe.body?.code === 0 && Array.isArray(probe.body.data?.groups)) {
        rawGroups = probe.body.data.groups;
        activeGroupId = candidate.id;
        activeModels = (Array.isArray(probe.body.data.models) ? probe.body.data.models : [])
          .map((m) => normalizeModelItem(m))
          .filter(Boolean);
        if (probe.body.data.capabilities) capabilities = normalizeCapabilities(probe.body.data.capabilities);
        break;
      }
    }
  }

  if (!rawGroups.length) {
    return {
      ok: false,
      code: "CATALOG_ERROR",
      error: extractSafeErrorMessage(
        primaryCatalog.body,
        "无法加载当前账号的可用模型分组，请检查账号权限或重试。",
      ),
    };
  }

  const marketplaceByGroupId = new Map();
  if (Array.isArray(marketplace?.data)) {
    for (const g of marketplace.data) {
      if (!Number.isSafeInteger(g?.id) || g.id <= 0) continue;
      const models = (Array.isArray(g.models) ? g.models : []).map((m) => normalizeModelItem(m)).filter(Boolean);
      marketplaceByGroupId.set(g.id, {
        displayBrand: typeof g.display_brand === "string" ? g.display_brand : "",
        description: typeof g.description === "string" ? g.description : "",
        models,
      });
    }
  }

  const groups = [];
  for (const g of rawGroups) {
    if (!Number.isSafeInteger(g?.id) || g.id <= 0 || typeof g.name !== "string" || !g.name.trim()) continue;
    const market = marketplaceByGroupId.get(g.id);
    let models = [];
    if (g.id === activeGroupId && activeModels.length > 0) {
      models = activeModels;
    } else if (market?.models?.length) {
      models = market.models;
    } else {
      const preview = await requestDesktop(`/api/v1/desktop/catalog?group_id=${g.id}`).catch(() => null);
      if (preview?.res?.ok && preview.body?.code === 0 && Array.isArray(preview.body.data?.models)) {
        models = preview.body.data.models.map((m) => normalizeModelItem(m)).filter(Boolean);
      }
    }
    groups.push({
      id: g.id,
      name: g.name.trim(),
      rate: typeof g.rate_multiplier === "number" && Number.isFinite(g.rate_multiplier) ? g.rate_multiplier : null,
      displayBrand: market?.displayBrand ?? "",
      description: market?.description ?? "",
      models,
    });
  }

  return {
    ok: true,
    catalog: {
      activeGroupId: activeGroupId ?? groups[0]?.id ?? null,
      groups,
      capabilities,
    },
  };
}

function buildWebClientKeyName(client, groupName) {
  const prefix = CLIENT_KEY_PREFIXES[client] || `BlushHub · ${client}`;
  const cleanGroup = typeof groupName === "string" ? groupName.trim() : "";
  const full = cleanGroup ? `${prefix} (${cleanGroup})` : prefix;
  return full.length <= 80 ? full : `${full.slice(0, 79)}…`;
}

async function resolveWebJwtClientKey(gateway, { client, groupId, groupName = "" }, fetcher) {
  const origin = gateway.origin;
  const authHeaders = {
    Authorization: `Bearer ${gateway.apiKey}`,
    "Content-Type": "application/json",
  };
  const prefix = CLIENT_KEY_PREFIXES[client] || `BlushHub · ${client}`;
  const desiredName = buildWebClientKeyName(client, groupName);

  // 1. Check existing BlushHub-managed active single-group keys on this group for idempotent reuse.
  // Never silently hijack an unrelated personal key created for another application.
  try {
    const listUrl = new URL(`/api/v1/keys?page=1&page_size=50&scope=personal&group_id=${groupId}`, origin);
    const listRes = await fetcher(listUrl, {
      headers: { Authorization: `Bearer ${gateway.apiKey}` },
      cache: "no-store",
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (listRes.status === 401) {
      return { ok: false, code: "UNAUTHORIZED", error: "登录会话已过期，请重新登录。" };
    }
    const listBody = await listRes.json().catch(() => null);
    const rawItems = Array.isArray(listBody?.data?.items)
      ? listBody.data.items
      : Array.isArray(listBody?.data?.list)
        ? listBody.data.list
        : Array.isArray(listBody?.data)
          ? listBody.data
          : [];

    for (const item of rawItems) {
      const usablePlainKey =
        item &&
        !item.is_composite &&
        !item.managed_by &&
        item.group_id === groupId &&
        item.status === "active" &&
        (!item.expires_at || Date.parse(item.expires_at) > Date.now()) &&
        typeof item.key === "string" &&
        item.key.startsWith("sk-") &&
        !item.key.includes("•") &&
        !item.key.includes("*");
      if (!usablePlainKey) continue;
      if (typeof item.name === "string" && (item.name === prefix || item.name.startsWith(`${prefix} (`))) {
        return {
          ok: true,
          mode: "dedicated_key",
          apiKey: item.key,
          keyName: item.name,
          reused: true,
          groupHeader: null,
        };
      }
    }
  } catch {
    // Proceed to key creation attempt below.
  }

  // 2. Create a fresh permanent ordinary single-group API key (`is_composite: false`).
  let createRes;
  let createBody = null;
  try {
    createRes = await fetcher(new URL("/api/v1/keys", origin), {
      method: "POST",
      headers: {
        ...authHeaders,
        "Idempotency-Key": `blushhub-${client}-${groupId}-${randomUUID().slice(0, 12)}`,
      },
      body: JSON.stringify({
        name: desiredName,
        scope: "personal",
        group_id: groupId,
        is_composite: false,
      }),
      cache: "no-store",
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    createBody = await createRes.json().catch(() => null);
  } catch {
    return { ok: false, error: "创建客户端专属 API Key 时网络连接失败，请重试。" };
  }

  if (createRes.ok && createBody?.code === 0 && typeof createBody.data?.key === "string") {
    return {
      ok: true,
      mode: "dedicated_key",
      apiKey: createBody.data.key,
      keyName: createBody.data.name || desiredName,
      reused: false,
      groupHeader: null,
    };
  }

  if (createRes.status === 401) {
    return { ok: false, code: "UNAUTHORIZED", error: "登录会话已过期，请重新登录。" };
  }

  return {
    ok: false,
    code: createRes.status === 403 ? "FORBIDDEN" : "KEY_CREATE_FAILED",
    error: extractSafeErrorMessage(
      createBody,
      `无法在该分组创建专属 API Key（HTTP ${createRes.status}），若密钥数量已达上限可在网页控制台清理旧密钥或在设置中手动绑定。`,
    ),
  };
}

export async function resolveClientCredential(
  gateway,
  { client, groupId, groupName = "", customApiKey = "" },
  fetcher = globalThis.fetch,
) {
  const trimmedCustom = typeof customApiKey === "string" ? customApiKey.trim() : "";
  if (trimmedCustom) {
    return {
      ok: true,
      mode: "custom_key",
      apiKey: trimmedCustom,
      keyName: "自定义 API Key",
      groupHeader: null,
    };
  }

  if (gateway?.credentialKind === "web_jwt") {
    return resolveWebJwtClientKey(gateway, { client, groupId, groupName }, fetcher);
  }

  const origin = gateway.origin;
  const authHeaders = {
    Authorization: `Bearer ${gateway.apiKey}`,
    "Content-Type": "application/json",
  };

  const backendClient =
    client === "claude-code" || client === "claude-desktop"
      ? "claude"
      : client === "codex-image"
        ? "codex"
        : client;

  let clientKeyRes;
  let clientKeyBody = null;
  try {
    clientKeyRes = await fetcher(new URL("/api/v1/desktop/client-keys", origin), {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ client: backendClient, group_id: groupId }),
      cache: "no-store",
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    clientKeyBody = await clientKeyRes.json().catch(() => null);
  } catch {
    return { ok: false, error: "连接 BlushAPI 签发客户端密钥失败，请检查网络。" };
  }

  if (clientKeyRes.ok && clientKeyBody?.code === 0 && typeof clientKeyBody.data?.api_key === "string") {
    return {
      ok: true,
      mode: "dedicated_key",
      apiKey: clientKeyBody.data.api_key,
      keyName: clientKeyBody.data.name || `BlushHub · ${client}`,
      reused: Boolean(clientKeyBody.data.reused),
      groupHeader: null,
    };
  }

  if (clientKeyRes.status === 401) {
    return { ok: false, code: "UNAUTHORIZED", error: "桌面登录已过期，请重新登录。" };
  }
  if (clientKeyRes.status === 403) {
    return { ok: false, code: "FORBIDDEN", error: "当前账号无权使用所选的模型分组。" };
  }

  if (clientKeyRes.status === 404) {
    const headerName = gateway.capabilities?.groupHeader || "X-Blush-Group-Id";
    if (client === "antigravity") {
      const switchRes = await fetcher(new URL("/api/v1/desktop/group", origin), {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ group_id: groupId }),
        cache: "no-store",
        redirect: "error",
        credentials: "omit",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      }).catch(() => null);
      if (!switchRes || switchRes.status !== 204) {
        return { ok: false, error: "无法将桌面密钥切换到所选 Gemini 分组，请确认分组权限。" };
      }
    }
    return {
      ok: true,
      mode: "desktop_composite_fallback",
      apiKey: gateway.apiKey,
      keyName: "BlushAgent Desktop (共享复合密钥)",
      reused: true,
      groupHeader: { name: headerName, value: String(groupId) },
    };
  }

  return {
    ok: false,
    error: extractSafeErrorMessage(clientKeyBody, `无法签发客户端密钥（HTTP ${clientKeyRes.status}）。`),
  };
}
