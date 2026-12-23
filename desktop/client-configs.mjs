/**
 * client-configs.mjs builds, writes, inspects, backs up, and restores local
 * configuration files for OpenAI Codex CLI, Anthropic Claude Code, and Google
 * Antigravity (`agy` CLI + Antigravity Desktop BlushAPI MCP plugin).
 *
 * Every import takes a full byte-level snapshot via `createBackupSnapshot`
 * before touching disk and preserves unrelated user settings (such as MCP
 * servers, permissions, hooks, and project trust entries).
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { rm } from "node:fs/promises";
import {
  createBackupSnapshot,
  fileExists,
  loadLatestBackupManifest,
  readTextIfExists,
  restoreLatestBackup,
  writeAtomicFile,
} from "./app-file.mjs";

const BLUSH_LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" role="img" aria-label="BlushAPI">
  <rect width="512" height="512" fill="#B8265F"/>
  <path d="M151 144V368" fill="none" stroke="#FFF1F6" stroke-width="64" stroke-linecap="round"/>
  <circle cx="273" cy="280" r="88" fill="none" stroke="#FFF1F6" stroke-width="64"/>
</svg>
`;

/** normalizeGatewayRoot strips trailing slashes and terminal `/v1` or `/v1beta`. */
export function normalizeGatewayRoot(baseUrl) {
  return String(baseUrl || "").trim().replace(/\/+$/, "").replace(/\/v1(?:beta)?$/, "");
}

function toPosixPath(p) {
  return String(p).replace(/\\/g, "/");
}

function parseJsonObjectOrEmpty(raw) {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * mergeCodexToml updates top-level BlushAPI routing keys and the
 * `[model_providers.blushapi]` table while retaining unrelated TOML tables
 * (such as `[mcp_servers.*]` or `[projects.*]`) from an existing `config.toml`.
 */
export function buildCodexConfigToml({
  existingToml = "",
  origin,
  apiKey = "",
  modelId,
  groupHeader = null,
}) {
  const base = `${normalizeGatewayRoot(origin)}/v1`;
  const managedTopKeys = new Set([
    "model_provider",
    "model",
    "review_model",
    "disable_response_storage",
  ]);
  const preservedTables = [];
  const preservedTopLines = [];

  if (typeof existingToml === "string" && existingToml.trim()) {
    const lines = existingToml.split(/\r?\n/);
    let currentHeader = null;
    let currentLines = [];
    const flushSection = () => {
      if (!currentHeader) return;
      const normalized = currentHeader.trim().toLowerCase();
      const isManagedProvider =
        normalized === "[model_providers.blushapi]" ||
        normalized === "[model_providers.tokenrouter]";
      if (!isManagedProvider) {
        while (currentLines.length && !currentLines.at(-1).trim()) currentLines.pop();
        preservedTables.push([currentHeader, ...currentLines].join("\n"));
      }
    };

    for (const line of lines) {
      const trimmed = line.trim();
      if (/^\[.+\]$/.test(trimmed)) {
        flushSection();
        currentHeader = trimmed;
        currentLines = [];
        continue;
      }
      if (currentHeader === null) {
        const keyMatch = /^([A-Za-z0-9_-]+)\s*=/.exec(trimmed);
        if (keyMatch && managedTopKeys.has(keyMatch[1])) continue;
        if (trimmed.startsWith("# BlushHub")) continue;
        if (trimmed || preservedTopLines.length > 0) preservedTopLines.push(line);
      } else {
        currentLines.push(line);
      }
    }
    flushSection();
    while (preservedTopLines.length && !preservedTopLines.at(-1).trim()) {
      preservedTopLines.pop();
    }
  }

  const q = (v) => JSON.stringify(String(v));
  const topBlock = [
    "# BlushHub managed Codex Desktop configuration",
    `model_provider = "blushapi"`,
    `model = ${q(modelId)}`,
    `review_model = ${q(modelId)}`,
    "disable_response_storage = true",
    ...preservedTopLines,
  ].join("\n");

  const providerLines = [
    "[model_providers.blushapi]",
    `name = "BlushAPI"`,
    `base_url = ${q(base)}`,
    `wire_api = "responses"`,
  ];
  if (apiKey) {
    // Use experimental_bearer_token directly on the provider block so Codex Desktop's
    // GUI ChatGPT account session in auth.json stays completely intact!
    providerLines.push(`experimental_bearer_token = ${q(apiKey)}`);
  } else {
    providerLines.push("requires_openai_auth = true");
  }
  if (groupHeader?.name && groupHeader?.value) {
    providerLines.push(`http_headers = { ${q(groupHeader.name)} = ${q(groupHeader.value)} }`);
  }

  return [topBlock, providerLines.join("\n"), ...preservedTables].join("\n\n") + "\n";
}

/**
 * buildClaudeSettingsJson non-destructively merges BlushAPI environment variables
 * into Claude Code's `settings.json`, preserving user permissions, hooks, and MCP servers.
 */
export function buildClaudeSettingsJson({
  existingJson = "",
  origin,
  apiKey,
  modelId,
  opusModelId = "",
  haikuModelId = "",
  groupHeader = null,
  useAntigravityRoute = false,
}) {
  const doc = parseJsonObjectOrEmpty(existingJson);
  const existingEnv = doc.env && typeof doc.env === "object" && !Array.isArray(doc.env) ? { ...doc.env } : {};

  const root = normalizeGatewayRoot(origin);
  const baseUrl = useAntigravityRoute ? `${root}/antigravity` : root;
  delete existingEnv.ANTHROPIC_API_KEY;

  existingEnv.ANTHROPIC_BASE_URL = baseUrl;
  existingEnv.ANTHROPIC_AUTH_TOKEN = apiKey;
  existingEnv.ANTHROPIC_MODEL = modelId;
  existingEnv.ANTHROPIC_DEFAULT_SONNET_MODEL = modelId;
  existingEnv.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME = `BlushAPI · ${modelId}`;
  existingEnv.ANTHROPIC_DEFAULT_OPUS_MODEL = opusModelId || modelId;
  existingEnv.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME = `BlushAPI · ${opusModelId || modelId}`;
  existingEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL = haikuModelId || modelId;
  existingEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME = `BlushAPI · ${haikuModelId || modelId}`;

  if (groupHeader?.name && groupHeader?.value) {
    existingEnv.ANTHROPIC_CUSTOM_HEADERS = `${groupHeader.name}: ${groupHeader.value}`;
  } else if (
    typeof existingEnv.ANTHROPIC_CUSTOM_HEADERS === "string" &&
    /^x-blush-group-id\s*:/i.test(existingEnv.ANTHROPIC_CUSTOM_HEADERS.trim())
  ) {
    delete existingEnv.ANTHROPIC_CUSTOM_HEADERS;
  }

  return JSON.stringify({ ...doc, model: modelId, env: existingEnv }, null, 2) + "\n";
}

/**
 * buildAntigravityCliSettingsJson merges BlushAPI's Gemini-compatible custom
 * models into `~/.gemini/antigravity-cli/settings.json` per the official schema.
 */
export function buildAntigravityCliSettingsJson({
  existingJson = "",
  origin,
  modelId,
  groupModels = [],
}) {
  const doc = parseJsonObjectOrEmpty(existingJson);
  const root = normalizeGatewayRoot(origin);
  const geminiBase = `${root}/v1beta`;
  const modelIds = [...new Set([modelId, ...groupModels].filter((m) => typeof m === "string" && m.trim()))];

  const existingCustomObj =
    doc.customModelsConfig && typeof doc.customModelsConfig === "object" && !Array.isArray(doc.customModelsConfig)
      ? { ...doc.customModelsConfig }
      : {};
  const prevEntries = Array.isArray(existingCustomObj.customModels) ? existingCustomObj.customModels : [];
  const retainedEntries = prevEntries.filter(
    (entry) =>
      entry &&
      typeof entry === "object" &&
      typeof entry.modelName === "string" &&
      !entry.modelName.startsWith(`gemini-api://${root}/`),
  );

  const blushEntries = modelIds.map((id) => ({
    modelName: `gemini-api://${geminiBase}/models/${id}`,
    label: `BlushAPI · ${id}`,
  }));

  const selectedEntryUri = `gemini-api://${geminiBase}/models/${modelId}`;

  return (
    JSON.stringify(
      {
        $schema: "https://antigravity.google/schemas/v1/settings.json",
        ...doc,
        modelProvider: "gemini",
        model: selectedEntryUri,
        customModelsConfig: {
          ...existingCustomObj,
          customModels: [...blushEntries, ...retainedEntries],
        },
      },
      null,
      2,
    ) + "\n"
  );
}

/**
 * buildAntigravityMcpServerSource returns the standalone zero-dependency Node.js
 * stdio MCP server script placed in `~/.gemini/config/plugins/blushapi/mcp/server.mjs`
 * so Antigravity Desktop IDE can list and query BlushAPI relay models directly.
 */
export function buildAntigravityMcpServerSource() {
  return `#!/usr/bin/env node
/**
 * BlushAPI Bridge MCP Server for Google Antigravity Desktop IDE.
 * Auto-generated by BlushHub — zero third-party runtime dependencies.
 */
const ORIGIN = (process.env.BLUSH_ORIGIN || "https://blushapi.com").replace(/\\/+$/, "");
const API_KEY = process.env.BLUSH_API_KEY || "";
const DEFAULT_MODEL = process.env.BLUSH_DEFAULT_MODEL || "";
const DEFAULT_GROUP_ID = process.env.BLUSH_DEFAULT_GROUP_ID || "";
const GROUP_HEADER = process.env.BLUSH_GROUP_HEADER || "";

const TOOLS = [
  {
    name: "blushapi_list_models",
    description: "List available BlushAPI relay groups and AI models.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "blushapi_chat",
    description: "Send a coding, review, or reasoning prompt to a BlushAPI relay model (GPT, Claude, Gemini, DeepSeek).",
    inputSchema: {
      type: "object",
      required: ["prompt"],
      properties: {
        prompt: { type: "string", description: "User prompt to send to the BlushAPI model." },
        system: { type: "string", description: "Optional system instruction." },
        model: { type: "string", description: "Optional model ID override (defaults to imported model)." },
        group_id: { type: "integer", description: "Optional BlushAPI group ID override." },
      },
    },
  },
];

async function handleToolCall(name, args = {}) {
  if (name === "blushapi_list_models") {
    const res = await fetch(ORIGIN + "/api/v1/marketplace/models?include_capacity=false", {
      redirect: "error",
      signal: AbortSignal.timeout(12000),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok || !Array.isArray(body?.data)) {
      return { content: [{ type: "text", text: "无法读取 BlushAPI 模型目录（HTTP " + res.status + "）" }], isError: true };
    }
    const lines = body.data.map((g) => {
      const models = Array.isArray(g.models) ? g.models.map((m) => m.id).join(", ") : "";
      return "- [" + g.id + "] " + g.name + " (" + (g.rate_multiplier ?? 1) + "x): " + models;
    });
    return {
      content: [{
        type: "text",
        text: "默认模型: " + (DEFAULT_MODEL || "未指定") + " (分组 " + (DEFAULT_GROUP_ID || "默认") + ")\\n\\n" + lines.join("\\n"),
      }],
    };
  }

  if (name === "blushapi_chat") {
    if (!API_KEY) {
      return { content: [{ type: "text", text: "缺少 BLUSH_API_KEY，请在 BlushHub 重新执行一键导入。" }], isError: true };
    }
    const model = (typeof args.model === "string" && args.model.trim()) || DEFAULT_MODEL;
    const prompt = typeof args.prompt === "string" ? args.prompt : "";
    if (!model || !prompt.trim()) {
      return { content: [{ type: "text", text: "缺少有效的 model 或 prompt 参数。" }], isError: true };
    }
    const headers = {
      Authorization: "Bearer " + API_KEY,
      "Content-Type": "application/json",
    };
    const targetGroup = args.group_id || DEFAULT_GROUP_ID;
    if (GROUP_HEADER && targetGroup) {
      headers[GROUP_HEADER] = String(targetGroup);
    }
    const messages = [];
    if (typeof args.system === "string" && args.system.trim()) {
      messages.push({ role: "system", content: args.system.trim() });
    }
    messages.push({ role: "user", content: prompt });

    const isClaude = model.toLowerCase().includes("claude");
    if (isClaude) {
      const claudeHeaders = {
        "x-api-key": API_KEY,
        "anthropic-version": "2023-06-01",
        "Content-Type": "application/json",
      };
      if (GROUP_HEADER && targetGroup) claudeHeaders[GROUP_HEADER] = String(targetGroup);
      const res = await fetch(ORIGIN + "/v1/messages", {
        method: "POST",
        headers: claudeHeaders,
        redirect: "error",
        body: JSON.stringify({
          model,
          max_tokens: 8192,
          ...(typeof args.system === "string" && args.system.trim() ? { system: args.system.trim() } : {}),
          messages: [{ role: "user", content: prompt }],
        }),
        signal: AbortSignal.timeout(120000),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        return { content: [{ type: "text", text: "BlushAPI 请求失败: " + (data?.error?.message || res.status) }], isError: true };
      }
      const text = Array.isArray(data?.content)
        ? data.content.filter((b) => b?.type === "text").map((b) => b.text).join("\\n")
        : "";
      return { content: [{ type: "text", text: text || "(空响应)" }] };
    }

    const res = await fetch(ORIGIN + "/v1/chat/completions", {
      method: "POST",
      headers,
      redirect: "error",
      body: JSON.stringify({ model, messages, stream: false }),
      signal: AbortSignal.timeout(120000),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      return { content: [{ type: "text", text: "BlushAPI 请求失败: " + (data?.error?.message || res.status) }], isError: true };
    }
    const reply = data?.choices?.[0]?.message?.content || "(空响应)";
    return { content: [{ type: "text", text: reply }] };
  }

  return { content: [{ type: "text", text: "未知工具: " + name }], isError: true };
}

let useContentLength = false;
function sendMessage(msg) {
  const json = JSON.stringify(msg);
  if (useContentLength) {
    const byteLen = Buffer.byteLength(json, "utf8");
    process.stdout.write("Content-Length: " + byteLen + "\\r\\n\\r\\n" + json);
  } else {
    process.stdout.write(json + "\\n");
  }
}

async function dispatch(req) {
  if (!req || typeof req !== "object") return;
  const { id, method, params } = req;
  if (id === undefined || id === null) return;
  try {
    if (method === "initialize") {
      sendMessage({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params?.protocolVersion || "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "blushapi-bridge", version: "1.0.0" },
        },
      });
      return;
    }
    if (method === "ping") {
      sendMessage({ jsonrpc: "2.0", id, result: {} });
      return;
    }
    if (method === "tools/list") {
      sendMessage({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
      return;
    }
    if (method === "tools/call") {
      const result = await handleToolCall(params?.name, params?.arguments);
      sendMessage({ jsonrpc: "2.0", id, result });
      return;
    }
    sendMessage({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
  } catch (err) {
    sendMessage({
      jsonrpc: "2.0",
      id,
      error: { code: -32603, message: err instanceof Error ? err.message : "Internal error" },
    });
  }
}

let buffer = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  while (buffer.length > 0) {
    const head = buffer.subarray(0, Math.min(64, buffer.length)).toString("utf8");
    if (/^Content-Length:/i.test(head)) {
      useContentLength = true;
      const sepIdx = buffer.indexOf("\\r\\n\\r\\n");
      if (sepIdx === -1) return;
      const headerStr = buffer.subarray(0, sepIdx).toString("utf8");
      const m = /Content-Length:\\s*(\\d+)/i.exec(headerStr);
      if (!m) { buffer = Buffer.alloc(0); return; }
      const bodyLen = Number(m[1]);
      const totalLen = sepIdx + 4 + bodyLen;
      if (buffer.length < totalLen) return;
      const rawJson = buffer.subarray(sepIdx + 4, totalLen).toString("utf8");
      buffer = buffer.subarray(totalLen);
      try { void dispatch(JSON.parse(rawJson)); } catch {}
    } else {
      const nlIdx = buffer.indexOf(0x0a);
      if (nlIdx === -1) return;
      const line = buffer.subarray(0, nlIdx).toString("utf8").trim();
      buffer = buffer.subarray(nlIdx + 1);
      if (line) {
        try { void dispatch(JSON.parse(line)); } catch {}
      }
    }
  }
});
`;
}

export function getClientPaths(homeDir = homedir()) {
  return {
    codex: {
      dir: join(homeDir, ".codex"),
      configToml: join(homeDir, ".codex", "config.toml"),
      authJson: join(homeDir, ".codex", "auth.json"),
    },
    claude: {
      dir: join(homeDir, ".claude"),
      settingsJson: join(homeDir, ".claude", "settings.json"),
      claudeJson: join(homeDir, ".claude.json"),
    },
    antigravity: {
      cliSettingsJson: join(homeDir, ".gemini", "antigravity-cli", "settings.json"),
      pluginDir: join(homeDir, ".gemini", "config", "plugins", "blushapi"),
      pluginJson: join(homeDir, ".gemini", "config", "plugins", "blushapi", "plugin.json"),
      mcpConfigJson: join(homeDir, ".gemini", "config", "plugins", "blushapi", "mcp_config.json"),
      mcpServerMjs: join(homeDir, ".gemini", "config", "plugins", "blushapi", "mcp", "server.mjs"),
      skillMd: join(homeDir, ".gemini", "config", "plugins", "blushapi", "skills", "blushapi-models", "SKILL.md"),
      logoSvg: join(homeDir, ".gemini", "config", "plugins", "blushapi", "assets", "logo.svg"),
    },
  };
}

/**
 * createClientConfigManager handles inspection, atomic import with backup, and
 * one-click restore for Codex, Claude Code, and Antigravity.
 */
export function createClientConfigManager({
  homeDir = homedir(),
  backupRoot,
  setUserEnv = async () => {},
  getUserEnv = async () => null,
}) {
  const paths = getClientPaths(homeDir);

  async function inspectToolConfig(clientId, expectedOrigin = "https://blushapi.com") {
    const root = normalizeGatewayRoot(expectedOrigin).toLowerCase();
    const backup = backupRoot ? await loadLatestBackupManifest(backupRoot, clientId) : null;

    if (clientId === "codex") {
      const toml = await readTextIfExists(paths.codex.configToml);
      const authRaw = await readTextIfExists(paths.codex.authJson);
      const auth = parseJsonObjectOrEmpty(authRaw);
      const hasInlineBearer = Boolean(toml && /experimental_bearer_token\s*=\s*"[^"]+"/i.test(toml));
      const hasAuthFileKey = typeof auth.OPENAI_API_KEY === "string" && auth.OPENAI_API_KEY.length > 0;
      const configured =
        Boolean(toml && toml.toLowerCase().includes(root)) &&
        (hasInlineBearer || hasAuthFileKey);
      const modelMatch = toml ? /^\s*model\s*=\s*"([^"]+)"/m.exec(toml) : null;
      return {
        configured,
        activeModel: modelMatch?.[1] ?? null,
        configPath: paths.codex.configToml,
        hasBackup: Boolean(backup),
        backupAt: backup?.createdAt ?? null,
      };
    }

    if (clientId === "claude") {
      const raw = await readTextIfExists(paths.claude.settingsJson);
      const doc = parseJsonObjectOrEmpty(raw);
      const env = doc.env && typeof doc.env === "object" ? doc.env : {};
      const baseUrl = typeof env.ANTHROPIC_BASE_URL === "string" ? env.ANTHROPIC_BASE_URL.toLowerCase() : "";
      const configured =
        baseUrl.startsWith(root) &&
        typeof env.ANTHROPIC_AUTH_TOKEN === "string" &&
        env.ANTHROPIC_AUTH_TOKEN.length > 0;
      return {
        configured,
        activeModel: typeof env.ANTHROPIC_MODEL === "string" ? env.ANTHROPIC_MODEL : null,
        usingAntigravityRoute: baseUrl.endsWith("/antigravity"),
        configPath: paths.claude.settingsJson,
        hasBackup: Boolean(backup),
        backupAt: backup?.createdAt ?? null,
      };
    }

    if (clientId === "antigravity") {
      const cliRaw = await readTextIfExists(paths.antigravity.cliSettingsJson);
      const pluginExists = await fileExists(paths.antigravity.pluginJson);
      const cliConfigured = Boolean(cliRaw && cliRaw.toLowerCase().includes(root));
      const cliDoc = parseJsonObjectOrEmpty(cliRaw);
      let activeModel = null;
      if (typeof cliDoc.model === "string") {
        const parts = cliDoc.model.split("/models/");
        activeModel = parts.length > 1 ? parts[1] : cliDoc.model;
      }
      return {
        configured: cliConfigured || pluginExists,
        cliConfigured,
        pluginInstalled: pluginExists,
        activeModel,
        configPath: paths.antigravity.pluginDir,
        cliConfigPath: paths.antigravity.cliSettingsJson,
        hasBackup: Boolean(backup),
        backupAt: backup?.createdAt ?? null,
      };
    }

    return { configured: false, activeModel: null, configPath: "", hasBackup: false, backupAt: null };
  }

  async function importConfig(clientId, options) {
    const {
      origin,
      apiKey,
      groupId,
      groupName = "",
      modelId,
      opusModelId = "",
      haikuModelId = "",
      groupModels = [],
      groupHeader = null,
      useAntigravityRoute = false,
      nodeExecutable = "",
      electronNodeExecutable = "",
    } = options;

    if (!origin || !apiKey || !modelId) {
      return { ok: false, error: "导入参数不完整（缺少站点地址、密钥或目标模型）。" };
    }

    if (clientId === "codex") {
      await createBackupSnapshot(backupRoot, "codex", [paths.codex.configToml], {
        modelId,
        groupId,
        groupName,
      });
      const existingToml = (await readTextIfExists(paths.codex.configToml)) ?? "";
      const nextToml = buildCodexConfigToml({ existingToml, origin, apiKey, modelId, groupHeader });

      await writeAtomicFile(paths.codex.configToml, nextToml);
      return {
        ok: true,
        filesWritten: [paths.codex.configToml],
        status: await inspectToolConfig("codex", origin),
      };
    }

    if (clientId === "claude") {
      await createBackupSnapshot(backupRoot, "claude", [paths.claude.settingsJson, paths.claude.claudeJson], {
        modelId,
        groupId,
        groupName,
      });
      const existingSettings = (await readTextIfExists(paths.claude.settingsJson)) ?? "";
      const nextSettings = buildClaudeSettingsJson({
        existingJson: existingSettings,
        origin,
        apiKey,
        modelId,
        opusModelId,
        haikuModelId,
        groupHeader,
        useAntigravityRoute,
      });

      const existingClaudeJson = parseJsonObjectOrEmpty(await readTextIfExists(paths.claude.claudeJson));
      const nextClaudeJson = JSON.stringify({ ...existingClaudeJson, hasCompletedOnboarding: true }, null, 2) + "\n";

      await writeAtomicFile(paths.claude.settingsJson, nextSettings);
      await writeAtomicFile(paths.claude.claudeJson, nextClaudeJson);
      return {
        ok: true,
        filesWritten: [paths.claude.settingsJson, paths.claude.claudeJson],
        status: await inspectToolConfig("claude", origin),
      };
    }

    if (clientId === "antigravity") {
      const previousGeminiKey = await getUserEnv("GEMINI_API_KEY").catch(() => null);
      const pluginExistedBefore = await fileExists(paths.antigravity.pluginJson);
      await createBackupSnapshot(
        backupRoot,
        "antigravity",
        [
          paths.antigravity.cliSettingsJson,
          paths.antigravity.pluginJson,
          paths.antigravity.mcpConfigJson,
          paths.antigravity.mcpServerMjs,
          paths.antigravity.skillMd,
          paths.antigravity.logoSvg,
        ],
        {
          modelId,
          groupId,
          groupName,
          pluginExistedBefore,
          hadGeminiApiKey: typeof previousGeminiKey === "string" && previousGeminiKey.length > 0,
          previousGeminiKey: typeof previousGeminiKey === "string" ? previousGeminiKey : null,
        },
      );

      // 1. Write official Antigravity CLI (`agy`) customModelsConfig.
      const existingCli = (await readTextIfExists(paths.antigravity.cliSettingsJson)) ?? "";
      const nextCli = buildAntigravityCliSettingsJson({
        existingJson: existingCli,
        origin,
        modelId,
        groupModels,
      });
      await writeAtomicFile(paths.antigravity.cliSettingsJson, nextCli);
      await setUserEnv("GEMINI_API_KEY", apiKey).catch(() => {});

      // 2. Write official Antigravity Desktop IDE BlushAPI Plugin + stdio MCP Server.
      const pluginManifest = {
        name: "blushapi",
        displayName: "BlushAPI 中转模型网关",
        version: "1.0.0",
        description: `由 BlushHub 一键接入：在 Antigravity 桌面版中调用 BlushAPI 模型（当前默认：${groupName || "分组"} / ${modelId}）。`,
        logo: "assets/logo.svg",
        homepage: normalizeGatewayRoot(origin),
        suggestedPrompts: [
          "列出我当前 BlushAPI 账号下所有可用的模型分组",
          `使用 BlushAPI 的 ${modelId} 模型帮我审查当前代码改动`,
        ],
      };

      const useSystemNode = Boolean(nodeExecutable && nodeExecutable !== "node");
      const mcpCommand = useSystemNode
        ? toPosixPath(nodeExecutable)
        : electronNodeExecutable
          ? toPosixPath(electronNodeExecutable)
          : "node";

      const mcpConfig = {
        mcpServers: {
          models: {
            command: mcpCommand,
            args: [toPosixPath(paths.antigravity.mcpServerMjs)],
            env: {
              ...(!useSystemNode && electronNodeExecutable ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
              BLUSH_ORIGIN: normalizeGatewayRoot(origin),
              BLUSH_API_KEY: apiKey,
              BLUSH_DEFAULT_GROUP_ID: groupId ? String(groupId) : "",
              BLUSH_DEFAULT_MODEL: modelId,
              BLUSH_GROUP_HEADER: groupHeader?.name || "",
            },
          },
        },
      };

      const skillContent = `---
name: blushapi-models
description: 通过 BlushAPI 中转网关调用外部大模型（GPT、Claude、Gemini、DeepSeek）。当用户希望使用中转站模型回答、交叉审查代码或查询可用中转模型列表时激活。
---

# BlushAPI 中转模型调用指南

当前默认配置的 BlushAPI 模型为 \`${modelId}\`（分组：\`${groupName || groupId || "默认"}\`）。

1. 调用 \`blushapi_models\` MCP 服务中的 \`blushapi_list_models\` 可实时查看所有分组、倍率与模型 ID。
2. 调用 \`blushapi_chat\` 并传入 \`prompt\`（可选覆盖 \`model\`、\`group_id\`、\`system\`）即可获取对应中转站模型的完整回复。
`;

      await writeAtomicFile(paths.antigravity.pluginJson, JSON.stringify(pluginManifest, null, 2) + "\n");
      await writeAtomicFile(paths.antigravity.mcpConfigJson, JSON.stringify(mcpConfig, null, 2) + "\n");
      await writeAtomicFile(paths.antigravity.mcpServerMjs, buildAntigravityMcpServerSource());
      await writeAtomicFile(paths.antigravity.skillMd, skillContent);
      await writeAtomicFile(paths.antigravity.logoSvg, BLUSH_LOGO_SVG);

      return {
        ok: true,
        filesWritten: [
          paths.antigravity.cliSettingsJson,
          paths.antigravity.pluginJson,
          paths.antigravity.mcpConfigJson,
        ],
        status: await inspectToolConfig("antigravity", origin),
      };
    }

    return { ok: false, error: "不支持的目标客户端类型。" };
  }

  async function restoreConfig(clientId, expectedOrigin = "https://blushapi.com") {
    const manifest = await restoreLatestBackup(backupRoot, clientId);
    if (clientId === "antigravity") {
      if (manifest.extraMeta && manifest.extraMeta.pluginExistedBefore === false) {
        await rm(paths.antigravity.pluginDir, { recursive: true, force: true }).catch(() => {});
      }
      if (manifest.extraMeta && Object.hasOwn(manifest.extraMeta, "previousGeminiKey")) {
        await setUserEnv("GEMINI_API_KEY", manifest.extraMeta.previousGeminiKey ?? "").catch(() => {});
      }
    }
    return {
      ok: true,
      restoredFrom: manifest.createdAt,
      status: await inspectToolConfig(clientId, expectedOrigin),
    };
  }

  return {
    paths,
    inspectToolConfig,
    importConfig,
    restoreConfig,
  };
}
