/**
 * catalog.mjs loads BlushAPI desktop groups and models, filters eligible
 * groups/models per coding client protocol (`openai_responses`,
 * `anthropic_messages`, `gemini_generate_content`), and resolves dedicated
 * single-group client API keys (`POST /api/v1/desktop/client-keys`) with
 * seamless fallback to the shared desktop Composite Key + `X-Blush-Group-Id`.
 */
import { normalizeCapabilities } from "./auth.mjs";

const REQUEST_TIMEOUT_MS = 12_000;

export const CLIENT_PROTOCOL_REQUIREMENTS = Object.freeze({
  codex: Object.freeze(["openai_responses", "openai_chat_completions"]),
  claude: Object.freeze(["anthropic_messages"]),
  antigravity: Object.freeze(["gemini_generate_content"]),
});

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

function normalizeModelItem(item) {
  if (typeof item === "string") {
    const id = item.trim();
    return id && !id.includes("*") ? { id, displayName: id, protocols: [] } : null;
  }
  if (!item || typeof item !== "object") return null;
  const id = typeof item.id === "string" ? item.id.trim() : "";
  if (!id || id.includes("*")) return null;
  const protocols = normalizeProtocolList(item);
  const displayName =
    (typeof item.display_name === "string" && item.display_name.trim()) ||
    (typeof item.attributes?.display_name === "string" && item.attributes.display_name.trim()) ||
    id;
  return { id, displayName, protocols };
}

/**
 * modelMatchesClient reports whether `model` supports at least one protocol
 * required by `clientId` (`codex`, `claude`, or `antigravity`). When a legacy
 * gateway omits protocol lists altogether, heuristic model-family matching keeps
 * selection usable.
 */
export function modelMatchesClient(model, clientId) {
  const required = CLIENT_PROTOCOL_REQUIREMENTS[clientId];
  if (!required || !model?.id) return false;
  if (Array.isArray(model.protocols) && model.protocols.length > 0) {
    return required.some((proto) => model.protocols.includes(proto));
  }
  const lower = model.id.toLowerCase();
  if (clientId === "claude") return lower.includes("claude") || lower.includes("sonnet") || lower.includes("opus") || lower.includes("haiku");
  if (clientId === "antigravity") return lower.includes("gemini");
  return !lower.startsWith("gpt-image") && !lower.startsWith("nano-banana") && !lower.startsWith("sora") && !lower.startsWith("veo");
}

/**
 * loadFullCatalog fetches the authenticated user's permitted groups from
 * `/api/v1/desktop/catalog`, enriches group model lists from public
 * `/api/v1/marketplace/models`, and probes `/api/v1/desktop/catalog?group_id=<id>`
 * for any exclusive/private groups not present in the public marketplace.
 */
export async function loadFullCatalog(gateway, fetcher = globalThis.fetch) {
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

  const [primaryCatalog, marketplace] = await Promise.all([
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
    activeModels = (Array.isArray(data.models) ? data.models : []).map(normalizeModelItem).filter(Boolean);
    if (data.capabilities) capabilities = normalizeCapabilities(data.capabilities);
  } else if (primaryCatalog.res.status === 409 && Array.isArray(marketplace?.data)) {
    // Stale bound group: try previewing each marketplace group to discover permitted groups.
    for (const candidate of marketplace.data) {
      if (!Number.isSafeInteger(candidate?.id) || candidate.id <= 0) continue;
      const probe = await requestDesktop(`/api/v1/desktop/catalog?group_id=${candidate.id}`);
      if (probe.res.ok && probe.body?.code === 0 && Array.isArray(probe.body.data?.groups)) {
        rawGroups = probe.body.data.groups;
        activeGroupId = candidate.id;
        activeModels = (Array.isArray(probe.body.data.models) ? probe.body.data.models : [])
          .map(normalizeModelItem)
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
      error: primaryCatalog.body?.message || "无法加载当前账号的可用模型分组，请检查账号权限或重试。",
    };
  }

  const marketplaceByGroupId = new Map();
  if (Array.isArray(marketplace?.data)) {
    for (const g of marketplace.data) {
      if (!Number.isSafeInteger(g?.id) || g.id <= 0) continue;
      const models = (Array.isArray(g.models) ? g.models : []).map(normalizeModelItem).filter(Boolean);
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
      // Exclusive group absent from public marketplace: preview directly via ?group_id=.
      const preview = await requestDesktop(`/api/v1/desktop/catalog?group_id=${g.id}`).catch(() => null);
      if (preview?.res?.ok && preview.body?.code === 0 && Array.isArray(preview.body.data?.models)) {
        models = preview.body.data.models.map(normalizeModelItem).filter(Boolean);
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

/**
 * resolveClientCredential obtains an API key for importing into an external
 * coding client (`codex`, `claude`, or `antigravity`).
 *
 * Priority:
 * 1. Explicit `customApiKey` configured by the user in Settings.
 * 2. `POST /api/v1/desktop/client-keys` (provisions/reuses a permanent single-group key).
 * 3. Graceful fallback on HTTP 404 (pre-upgrade server): uses the active 30-day
 *    desktop Composite Key plus `X-Blush-Group-Id` header (and switches default
 *    bound group when configuring `antigravity` `agy` CLI).
 */
export async function resolveClientCredential(
  gateway,
  { client, groupId, customApiKey = "" },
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

  const origin = gateway.origin;
  const authHeaders = {
    Authorization: `Bearer ${gateway.apiKey}`,
    "Content-Type": "application/json",
  };

  let clientKeyRes;
  let clientKeyBody = null;
  try {
    clientKeyRes = await fetcher(new URL("/api/v1/desktop/client-keys", origin), {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ client, group_id: groupId }),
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

  // Fallback for gateways that have not yet deployed POST /api/v1/desktop/client-keys.
  if (clientKeyRes.status === 404) {
    const headerName = gateway.capabilities?.groupHeader || "X-Blush-Group-Id";
    if (client === "antigravity") {
      // agy CLI customModelsConfig does not attach custom HTTP headers; switch
      // the desktop key's default bound group so unprefixed Gemini requests hit groupId.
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
    error: clientKeyBody?.message || `无法签发客户端密钥（HTTP ${clientKeyRes.status}）。`,
  };
}
