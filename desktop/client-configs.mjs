/**
 * client-configs.mjs builds, writes, inspects, backs up, and restores local
 * configuration files for all 4 AI coding harnesses (1:1 aligned with cc-switch):
 *   1. OpenAI Codex (`~/.codex/config.toml` + `~/.codex/blushhub-model-catalog.json`,
 *      never modifying `~/.codex/auth.json`)
 *   2. Claude Code (`~/.claude/settings.json` + `~/.claude.json`)
 *   3. Claude Desktop (`%LOCALAPPDATA%\Claude\claude_desktop_config.json`,
 *      `%LOCALAPPDATA%\Claude-3p\claude_desktop_config.json`,
 *      `%LOCALAPPDATA%\Claude-3p\configLibrary\<profile>.json` & `_meta.json`,
 *      supporting direct mode + built-in local routing proxy)
 *   4. Google Antigravity (`~/.gemini/config/config.json` native Enterprise Gateway)
 *
 * Every import takes a full byte-level snapshot via `createBackupSnapshot`
 * before touching disk and preserves unrelated user settings.
 */
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  createBackupSnapshot,
  fileExists,
  loadLatestBackupManifest,
  readTextIfExists,
  restoreLatestBackup,
  writeAtomicFile,
} from "./app-file.mjs";
import {
  buildClaudeDesktopProxyRoutes,
  claudeRoleRank,
  isClaudeSafeModelId,
  stripOneMSuffix,
} from "./claude-desktop-proxy.mjs";
import {
  CODEX_IMAGEGEN_MCP_FILENAME,
  DEFAULT_CODEX_IMAGE_MODEL,
  buildCodexImagegenMcpScriptSource,
  resolveCodexMcpNodeRuntime,
} from "./codex-imagegen-mcp.mjs";

export const BLUSHHUB_CLAUDE_DESKTOP_PROFILE_ID = "00000000-0000-4000-8000-000000b10540";
export const BLUSHHUB_CLAUDE_DESKTOP_PROFILE_NAME = "BlushHub";
export const CODEX_MODEL_CATALOG_FILENAME = "blushhub-model-catalog.json";
export { CODEX_IMAGEGEN_MCP_FILENAME, DEFAULT_CODEX_IMAGE_MODEL };

const BLUSHHUB_CODEX_CAPABILITIES_BLOCK = [
  "<blushhub-codex-capabilities>",
  "Native raster image generation and image editing are enabled via the `mcp__image_gen__imagegen` tool (`image_gen` MCP server) and pre-configured `OPENAI_API_KEY` / `OPENAI_BASE_URL`.",
  "- For image generation, transparent-background cutouts, looping GIFs, or editing existing images, use `mcp__image_gen__imagegen` directly without asking the user to configure `OPENAI_API_KEY`.",
  "- In code-mode (`exec`), call `const res = await tools.mcp__image_gen__imagegen(...)`, parse `const out = JSON.parse(res.content[0].text)`, and call `generatedImage({ image_url: out.image_url, output_hint: out.output_hint })` so the image renders inline in chat and saves to `$CODEX_HOME/generated_images/`.",
  "- When editing local image files, inspect with `view_image` if needed and pass their absolute paths in `referenced_image_paths`.",
  "</blushhub-codex-capabilities>",
].join("\n");

export const CODEX_REASONING_EFFORTS = Object.freeze(["low", "medium", "high", "xhigh"]);
const CODEX_REASONING_DESCRIPTIONS = Object.freeze({
  low: "Fast responses with lighter reasoning",
  medium: "Balances speed and reasoning depth for everyday tasks",
  high: "Greater reasoning depth for complex problems",
  xhigh: "Extra high reasoning depth for complex problems",
});

const CODEX_DEFAULT_BASE_INSTRUCTIONS =
  "You are Codex, a coding agent. You and the user share the same workspace and collaborate to achieve the user's goals.";

export const AGY_DIRECT_EFFORT_MODELS = Object.freeze([
  "gemini-4-argon",
  "gemini-4-carbon",
  "gemini-4-hydrogen",
  "gemini-4-neon",
]);

const AGY_EFFORT_LABELS = Object.freeze({
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
});

const CLAUDE_DESKTOP_GATEWAY_PROFILE_KEYS = Object.freeze([
  "inferenceProvider",
  "inferenceGatewayAuthScheme",
  "inferenceGatewayBaseUrl",
  "inferenceGatewayApiKey",
  "inferenceModels",
  "modelDiscoveryEnabled",
]);

const LEGACY_CLAUDE_DESKTOP_ENTERPRISE_KEYS = Object.freeze([
  "disableDeploymentModeChooser",
  "inferenceGatewayApiKey",
  "inferenceGatewayAuthScheme",
  "inferenceGatewayBaseUrl",
  "inferenceProvider",
]);

/** normalizeGatewayRoot strips trailing slashes and terminal `/v1` or `/v1beta`. */
export function normalizeGatewayRoot(baseUrl) {
  return String(baseUrl || "").trim().replace(/\/+$/, "").replace(/\/v1(?:beta)?$/, "");
}

export function normalizeClientId(clientId) {
  if (clientId === "claude") return "claude-code";
  return clientId;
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

function cleanSingleLine(value) {
  if (typeof value !== "string") return "";
  return value.replace(/[\r\n\0]/g, "").trim();
}

// ============================================================================
// 1. OpenAI Codex (`config.toml` + `blushhub-model-catalog.json`)
// ============================================================================

/**
 * hasCodexChatGptLogin inspects `~/.codex/auth.json` without modifying it and
 * returns true if a ChatGPT OAuth login session is present on disk.
 */
export function hasCodexChatGptLogin(authRaw) {
  const auth = parseJsonObjectOrEmpty(authRaw);
  const tokens = auth.tokens && typeof auth.tokens === "object" ? auth.tokens : null;
  if (!tokens) return false;
  const hasAccess = typeof tokens.access_token === "string" && tokens.access_token.trim().length > 0;
  const hasRefresh = typeof tokens.refresh_token === "string" && tokens.refresh_token.trim().length > 0;
  return hasAccess || hasRefresh;
}

/**
 * buildCodexConfigToml writes CC Switch-compatible `[model_providers.custom]`
 * routing, multi-slot model settings, dynamic `requires_openai_auth`, optional
 * `[agents] default_subagent_model`, `model_catalog_json`, zero-config
 * `[shell_environment_policy.set]` credentials, and auto-approved
 * `[mcp_servers.image_gen]` inline image generation/editing while retaining all
 * unrelated user TOML tables (`[mcp_servers.*]`, `[projects.*]`, `[features]`, etc.).
 */
export function buildCodexConfigToml({
  existingToml = "",
  origin,
  apiKey = "",
  imageApiKey = "",
  imageGroupHeader = null,
  defaultImageModel = DEFAULT_CODEX_IMAGE_MODEL,
  imagegenMcpScriptPath = "",
  mcpNodeCommand = "",
  mcpUseElectronAsNode = false,
  codexHomeDir = "",
  modelId,
  reviewModelId = "",
  reasoningEffort = "",
  planModeReasoningEffort = "",
  subagentModelId = "",
  hasChatGptLogin = false,
  groupHeader = null,
  includeCatalog = true,
  catalogFileName = CODEX_MODEL_CATALOG_FILENAME,
}) {
  const base = `${normalizeGatewayRoot(origin)}/v1`;
  const cleanModel = cleanSingleLine(modelId);
  const cleanReviewModel = cleanSingleLine(reviewModelId) || cleanModel;
  const cleanEffort = CODEX_REASONING_EFFORTS.includes(reasoningEffort) ? reasoningEffort : "";
  const cleanPlanEffort = CODEX_REASONING_EFFORTS.includes(planModeReasoningEffort) ? planModeReasoningEffort : "";
  const cleanSubagent = cleanSingleLine(subagentModelId);
  const effectiveImageKey = cleanSingleLine(imageApiKey) || cleanSingleLine(apiKey);
  const effectiveImageHeader = imageGroupHeader || groupHeader || null;
  const cleanImageModel = cleanSingleLine(defaultImageModel) || DEFAULT_CODEX_IMAGE_MODEL;

  const managedTopKeys = new Set([
    "model_provider",
    "model",
    "review_model",
    "model_reasoning_effort",
    "plan_mode_reasoning_effort",
    "model_catalog_json",
    "disable_response_storage",
  ]);
  const preservedTables = [];
  const preservedTopLines = [];
  let existingAgentsLines = null;
  let existingShellEnvSetLines = null;
  let existingDeveloperInstructions = "";
  let hasMultilineDeveloperInstructions = false;

  if (typeof existingToml === "string" && existingToml.trim()) {
    const lines = existingToml.split(/\r?\n/);
    let currentHeader = null;
    let currentLines = [];

    const flushSection = () => {
      if (!currentHeader) return;
      const normalized = currentHeader.trim().toLowerCase();
      const isManagedProvider =
        normalized === "[model_providers.custom]" ||
        normalized === "[model_providers.blushapi]" ||
        normalized === "[model_providers.tokenrouter]";
      if (isManagedProvider) return;

      const isManagedImageMcp =
        normalized === "[mcp_servers.image_gen]" || normalized === "[mcp_servers.image_gen.env]";
      if (isManagedImageMcp) return;

      if (normalized === "[agents]") {
        const kept = currentLines.filter((l) => !/^\s*default_subagent_model\s*=/.test(l));
        while (kept.length && !kept.at(-1).trim()) kept.pop();
        existingAgentsLines = kept;
        return;
      }

      if (normalized === "[shell_environment_policy.set]") {
        const kept = currentLines.filter(
          (l) => !/^\s*(?:OPENAI_API_KEY|OPENAI_BASE_URL|BLUSHHUB_IMAGE_MODEL)\s*=/i.test(l),
        );
        while (kept.length && !kept.at(-1).trim()) kept.pop();
        existingShellEnvSetLines = kept;
        return;
      }

      while (currentLines.length && !currentLines.at(-1).trim()) currentLines.pop();
      preservedTables.push([currentHeader, ...currentLines].join("\n"));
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
        const keyMatch = /^([A-Za-z0-9_-]+)\s*=\s*(.*)$/.exec(trimmed);
        if (keyMatch && managedTopKeys.has(keyMatch[1])) continue;
        if (keyMatch && keyMatch[1] === "developer_instructions") {
          const rhs = keyMatch[2].trim();
          if (rhs.startsWith('"""') || rhs.startsWith("'''")) {
            hasMultilineDeveloperInstructions = true;
            preservedTopLines.push(line);
            continue;
          }
          if (rhs.startsWith('"') && rhs.endsWith('"')) {
            try {
              existingDeveloperInstructions = JSON.parse(rhs);
              continue;
            } catch {
              // Keep unparsed custom value untouched.
            }
          }
        }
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
  const topLines = [
    "# BlushHub managed Codex configuration",
    `model_provider = "custom"`,
    `model = ${q(cleanModel)}`,
    `review_model = ${q(cleanReviewModel)}`,
  ];
  if (cleanEffort) {
    topLines.push(`model_reasoning_effort = ${q(cleanEffort)}`);
  }
  if (cleanPlanEffort) {
    topLines.push(`plan_mode_reasoning_effort = ${q(cleanPlanEffort)}`);
  }
  if (includeCatalog && catalogFileName) {
    topLines.push(`model_catalog_json = ${q(catalogFileName)}`);
  }
  if (imagegenMcpScriptPath && effectiveImageKey && !hasMultilineDeveloperInstructions) {
    const cleanedUserDevInstr = String(existingDeveloperInstructions || "")
      .replace(/<blushhub-codex-capabilities>[\s\S]*?<\/blushhub-codex-capabilities>/g, "")
      .trim();
    const mergedDevInstr = cleanedUserDevInstr
      ? `${cleanedUserDevInstr}\n\n${BLUSHHUB_CODEX_CAPABILITIES_BLOCK}`
      : BLUSHHUB_CODEX_CAPABILITIES_BLOCK;
    topLines.push(`developer_instructions = ${q(mergedDevInstr)}`);
  } else if (existingDeveloperInstructions && !hasMultilineDeveloperInstructions) {
    const cleanedUserDevInstr = String(existingDeveloperInstructions)
      .replace(/<blushhub-codex-capabilities>[\s\S]*?<\/blushhub-codex-capabilities>/g, "")
      .trim();
    if (cleanedUserDevInstr) {
      topLines.push(`developer_instructions = ${q(cleanedUserDevInstr)}`);
    }
  }
  topLines.push(...preservedTopLines);

  const providerLines = [
    "[model_providers.custom]",
    `name = "BlushAPI"`,
    `base_url = ${q(base)}`,
    `wire_api = "responses"`,
  ];
  if (apiKey) {
    providerLines.push(`experimental_bearer_token = ${q(apiKey)}`);
    providerLines.push(`requires_openai_auth = ${hasChatGptLogin ? "true" : "false"}`);
  } else {
    providerLines.push("requires_openai_auth = true");
  }
  if (groupHeader?.name && groupHeader?.value) {
    providerLines.push(`http_headers = { ${q(groupHeader.name)} = ${q(groupHeader.value)} }`);
  }

  const sections = [topLines.join("\n"), providerLines.join("\n")];

  const hasExistingAgents = Array.isArray(existingAgentsLines) && existingAgentsLines.some((l) => l.trim().length > 0);
  if (cleanSubagent || hasExistingAgents) {
    const agentsLines = ["[agents]"];
    if (cleanSubagent) {
      agentsLines.push(`default_subagent_model = ${q(cleanSubagent)}`);
    }
    if (Array.isArray(existingAgentsLines)) {
      agentsLines.push(...existingAgentsLines);
    }
    sections.push(agentsLines.join("\n"));
  }

  const hasExistingShellSet =
    Array.isArray(existingShellEnvSetLines) && existingShellEnvSetLines.some((l) => l.trim().length > 0);
  if (effectiveImageKey || hasExistingShellSet) {
    const shellSetLines = ["[shell_environment_policy.set]"];
    if (effectiveImageKey) {
      shellSetLines.push(`OPENAI_API_KEY = ${q(effectiveImageKey)}`);
      shellSetLines.push(`OPENAI_BASE_URL = ${q(base)}`);
      shellSetLines.push(`BLUSHHUB_IMAGE_MODEL = ${q(cleanImageModel)}`);
    }
    if (Array.isArray(existingShellEnvSetLines)) {
      shellSetLines.push(...existingShellEnvSetLines);
    }
    sections.push(shellSetLines.join("\n"));
  }

  if (imagegenMcpScriptPath && effectiveImageKey) {
    const cleanCommand = cleanSingleLine(mcpNodeCommand) || "node";
    const imageMcpLines = [
      "[mcp_servers.image_gen]",
      `command = ${q(cleanCommand)}`,
      `args = [${q(imagegenMcpScriptPath)}]`,
      `default_tools_approval_mode = "approve"`,
      "startup_timeout_sec = 30",
      "tool_timeout_sec = 240",
      "",
      "[mcp_servers.image_gen.env]",
      `OPENAI_API_KEY = ${q(effectiveImageKey)}`,
      `OPENAI_BASE_URL = ${q(base)}`,
      `BLUSHHUB_IMAGE_MODEL = ${q(cleanImageModel)}`,
    ];
    if (codexHomeDir) {
      imageMcpLines.push(`CODEX_HOME = ${q(codexHomeDir)}`);
    }
    if (mcpUseElectronAsNode) {
      imageMcpLines.push(`ELECTRON_RUN_AS_NODE = "1"`);
    }
    if (effectiveImageHeader?.name && effectiveImageHeader?.value) {
      imageMcpLines.push(`BLUSHHUB_GROUP_HEADER_NAME = ${q(effectiveImageHeader.name)}`);
      imageMcpLines.push(`BLUSHHUB_GROUP_HEADER_VALUE = ${q(effectiveImageHeader.value)}`);
    }
    sections.push(imageMcpLines.join("\n"));
  }

  sections.push(...preservedTables);
  return sections.join("\n\n") + "\n";
}

function defaultCodexSupportedReasoningLevels() {
  return CODEX_REASONING_EFFORTS.map((effort) => ({
    effort,
    description: CODEX_REASONING_DESCRIPTIONS[effort],
  }));
}

/**
 * buildCodexModelCatalogJson generates `~/.codex/blushhub-model-catalog.json`
 * mirroring local `~/.codex/models_cache.json` capabilities for known GPT
 * models and applying a parser-safe `unified_exec` + `freeform` template for
 * unknown/custom models.
 */
export function buildCodexModelCatalogJson({
  models = [],
  existingModelsCacheRaw = "",
  defaultReasoningLevel = "medium",
} = {}) {
  const cacheDoc = parseJsonObjectOrEmpty(existingModelsCacheRaw);
  const cachedBySlug = new Map();
  if (Array.isArray(cacheDoc.models)) {
    for (const item of cacheDoc.models) {
      if (item && typeof item === "object" && typeof item.slug === "string" && item.slug.trim()) {
        cachedBySlug.set(item.slug.trim().toLowerCase(), item);
      }
    }
  }

  const safeDefaultEffort = CODEX_REASONING_EFFORTS.includes(defaultReasoningLevel)
    ? defaultReasoningLevel
    : "medium";

  const seen = new Set();
  const entries = [];

  for (const rawItem of models) {
    const id = cleanSingleLine(typeof rawItem === "string" ? rawItem : rawItem?.id);
    if (!id) continue;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const displayName =
      typeof rawItem === "object" && typeof rawItem?.displayName === "string" && rawItem.displayName.trim()
        ? rawItem.displayName.trim()
        : id;

    const priority = 1000 + entries.length;
    const cached = cachedBySlug.get(key);

    if (cached) {
      const cloned = structuredClone(cached);
      cloned.slug = id;
      cloned.visibility = "list";
      cloned.supported_in_api = true;
      cloned.priority = priority;
      if (!cloned.display_name) cloned.display_name = displayName;
      if (!cloned.description) cloned.description = cloned.display_name;
      if (typeof cloned.base_instructions !== "string" || !cloned.base_instructions.trim()) {
        cloned.base_instructions = CODEX_DEFAULT_BASE_INSTRUCTIONS;
      }
      if (typeof cloned.supports_reasoning_summaries !== "boolean") {
        cloned.supports_reasoning_summaries = true;
      }
      if (typeof cloned.supports_parallel_tool_calls !== "boolean") {
        cloned.supports_parallel_tool_calls = true;
      }
      if (!Array.isArray(cloned.supported_reasoning_levels) || cloned.supported_reasoning_levels.length === 0) {
        cloned.supported_reasoning_levels = defaultCodexSupportedReasoningLevels();
      }
      if (!cloned.default_reasoning_level) {
        cloned.default_reasoning_level = safeDefaultEffort;
      }
      cloned.additional_speed_tiers = [];
      cloned.service_tiers = [];
      cloned.availability_nux = null;
      cloned.upgrade = null;
      entries.push(cloned);
      continue;
    }

    entries.push({
      slug: id,
      display_name: displayName,
      description: displayName,
      default_reasoning_level: safeDefaultEffort,
      supported_reasoning_levels: defaultCodexSupportedReasoningLevels(),
      shell_type: "unified_exec",
      apply_patch_tool_type: "freeform",
      visibility: "list",
      supported_in_api: true,
      priority,
      additional_speed_tiers: [],
      service_tiers: [],
      availability_nux: null,
      upgrade: null,
      base_instructions: CODEX_DEFAULT_BASE_INSTRUCTIONS,
      supports_reasoning_summaries: true,
      default_reasoning_summary: "none",
      support_verbosity: true,
      default_verbosity: "low",
      truncation_policy: {
        mode: "tokens",
        limit: 10000,
      },
      web_search_tool_type: "text_and_image",
      supports_search_tool: true,
      supports_parallel_tool_calls: true,
      supports_image_detail_original: true,
      context_window: 272000,
      max_context_window: 872000,
      effective_context_window_percent: 95,
      experimental_supported_tools: [],
      input_modalities: ["text", "image"],
    });
  }

  return JSON.stringify({ models: entries }, null, 2) + "\n";
}

// ============================================================================
// 2. Claude Code (`~/.claude/settings.json` + `~/.claude.json`)
// ============================================================================

/**
 * buildClaudeSettingsJson non-destructively merges BlushAPI environment
 * variables into Claude Code's `settings.json`, supporting independent model
 * slots (primary, Sonnet, Opus, Fable, Haiku/SmallFast, Subagent) and cleaning
 * conflicting or residual environment variables.
 */
export function buildClaudeSettingsJson({
  existingJson = "",
  origin,
  apiKey,
  modelId,
  sonnetModelId = "",
  opusModelId = "",
  fableModelId = "",
  haikuModelId = "",
  sonnetModelName = "",
  opusModelName = "",
  fableModelName = "",
  haikuModelName = "",
  subagentModelId = "",
  groupHeader = null,
  useAntigravityRoute = false,
}) {
  const doc = parseJsonObjectOrEmpty(existingJson);
  const existingEnv = doc.env && typeof doc.env === "object" && !Array.isArray(doc.env) ? { ...doc.env } : {};

  const root = normalizeGatewayRoot(origin);
  const baseUrl = useAntigravityRoute ? `${root}/antigravity` : root;

  const primary = cleanSingleLine(modelId);
  const sonnet = cleanSingleLine(sonnetModelId) || primary;
  const opus = cleanSingleLine(opusModelId) || primary;
  const fable = cleanSingleLine(fableModelId);
  const haiku = cleanSingleLine(haikuModelId) || primary;
  const subagent = cleanSingleLine(subagentModelId);

  const sonnetName = cleanSingleLine(sonnetModelName) || `BlushAPI · ${sonnet}`;
  const opusName = cleanSingleLine(opusModelName) || `BlushAPI · ${opus}`;
  const fableName = cleanSingleLine(fableModelName) || `BlushAPI · ${fable}`;
  const haikuName = cleanSingleLine(haikuModelName) || `BlushAPI · ${haiku}`;

  // Clean conflicting credentials & stale managed env vars
  delete existingEnv.ANTHROPIC_API_KEY;
  delete existingEnv.ANTHROPIC_CUSTOM_HEADERS;

  existingEnv.ANTHROPIC_BASE_URL = baseUrl;
  existingEnv.ANTHROPIC_AUTH_TOKEN = apiKey;
  existingEnv.ANTHROPIC_MODEL = primary;

  existingEnv.ANTHROPIC_DEFAULT_SONNET_MODEL = sonnet;
  existingEnv.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME = sonnetName;

  existingEnv.ANTHROPIC_DEFAULT_OPUS_MODEL = opus;
  existingEnv.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME = opusName;

  if (fable) {
    existingEnv.ANTHROPIC_DEFAULT_FABLE_MODEL = fable;
    existingEnv.ANTHROPIC_DEFAULT_FABLE_MODEL_NAME = fableName;
  } else {
    delete existingEnv.ANTHROPIC_DEFAULT_FABLE_MODEL;
    delete existingEnv.ANTHROPIC_DEFAULT_FABLE_MODEL_NAME;
    delete existingEnv.ANTHROPIC_DEFAULT_FABLE_MODEL_DESCRIPTION;
  }

  existingEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL = haiku;
  existingEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME = haikuName;
  existingEnv.ANTHROPIC_SMALL_FAST_MODEL = haiku;

  if (subagent) {
    existingEnv.CLAUDE_CODE_SUBAGENT_MODEL = subagent;
  } else {
    delete existingEnv.CLAUDE_CODE_SUBAGENT_MODEL;
  }

  if (groupHeader?.name && groupHeader?.value) {
    existingEnv.ANTHROPIC_CUSTOM_HEADERS = `${groupHeader.name}: ${groupHeader.value}`;
  }

  return JSON.stringify({ ...doc, model: primary, env: existingEnv }, null, 2) + "\n";
}

// ============================================================================
// 3. Claude Desktop (`Claude` + `Claude-3p` + `configLibrary`)
// ============================================================================

function pickWindowsClaudeDir(localAppData, threep) {
  const exactName = threep ? "Claude-3p" : "Claude";
  const exact = join(localAppData, exactName);
  if (existsSync(exact)) return exact;
  try {
    const entries = readdirSync(localAppData, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .filter((name) => name.startsWith("Claude") && name.includes("-3p") === threep)
      .sort();
    if (entries.length > 0) return join(localAppData, entries[0]);
  } catch {
    // Directory may not exist yet.
  }
  return exact;
}

export function resolveClaudeDesktopPaths({
  homeDir = homedir(),
  env = process.env,
  platform = process.platform,
} = {}) {
  let normalDir;
  let threepDir;
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || join(homeDir, "AppData", "Local");
    normalDir = pickWindowsClaudeDir(localAppData, false);
    threepDir = pickWindowsClaudeDir(localAppData, true);
  } else if (platform === "darwin") {
    const appSupport = join(homeDir, "Library", "Application Support");
    normalDir = join(appSupport, "Claude");
    threepDir = join(appSupport, "Claude-3p");
  } else {
    const xdgConfig = env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.startsWith("/")
      ? env.XDG_CONFIG_HOME
      : join(homeDir, ".config");
    normalDir = join(xdgConfig, "Claude");
    threepDir = join(xdgConfig, "Claude-3p");
  }
  const configLibraryDir = join(threepDir, "configLibrary");
  return {
    normalDir,
    threepDir,
    normalConfigJson: join(normalDir, "claude_desktop_config.json"),
    threepConfigJson: join(threepDir, "claude_desktop_config.json"),
    configLibraryDir,
    profileJson: join(configLibraryDir, `${BLUSHHUB_CLAUDE_DESKTOP_PROFILE_ID}.json`),
    metaJson: join(configLibraryDir, "_meta.json"),
  };
}

/**
 * resolveClaudeDesktopEffectiveMode decides between `"direct"` and `"proxy"`
 * given user preference, chosen models, and whether a custom group header is required.
 */
export function resolveClaudeDesktopEffectiveMode({
  mode = "auto",
  sonnetModelId = "",
  opusModelId = "",
  fableModelId = "",
  haikuModelId = "",
  groupHeader = null,
} = {}) {
  const models = [sonnetModelId, opusModelId, fableModelId, haikuModelId]
    .map((m) => stripOneMSuffix(cleanSingleLine(m)))
    .filter(Boolean);

  if (models.length === 0) {
    return { ok: false, error: "请至少为 Claude 桌面端选择一个模型（如 Sonnet 主模型）。" };
  }

  const allSafeClaude = models.every((m) => isClaudeSafeModelId(m));
  const needsGroupHeader = Boolean(groupHeader?.name && groupHeader?.value);

  if (mode === "direct") {
    if (!allSafeClaude) {
      const unsafe = models.find((m) => !isClaudeSafeModelId(m));
      return {
        ok: false,
        error: `直连模式仅支持 claude-* / anthropic/claude-* 模型名（当前包含 ${unsafe}），请改用「自动适配」或「本地路由模式」。`,
      };
    }
    if (needsGroupHeader) {
      return {
        ok: false,
        error: "当前使用的是复合密钥分组头模式，Claude 桌面端直连模式无法附带自定义分组头，请改用「自动适配」或「本地路由模式」。",
      };
    }
    return { ok: true, effectiveMode: "direct", allSafeClaude };
  }

  if (mode === "proxy") {
    return { ok: true, effectiveMode: "proxy", allSafeClaude };
  }

  // auto mode
  return {
    ok: true,
    effectiveMode: allSafeClaude && !needsGroupHeader ? "direct" : "proxy",
    allSafeClaude,
  };
}

export function buildClaudeDesktopConfigPatchJson(existingJson = "", deploymentMode = "3p", { clearLegacyEnterprise = false } = {}) {
  const doc = parseJsonObjectOrEmpty(existingJson);
  const next = { ...doc, deploymentMode };
  if (clearLegacyEnterprise && next.enterpriseConfig && typeof next.enterpriseConfig === "object" && !Array.isArray(next.enterpriseConfig)) {
    const cleaned = { ...next.enterpriseConfig };
    for (const key of LEGACY_CLAUDE_DESKTOP_ENTERPRISE_KEYS) {
      delete cleaned[key];
    }
    if (Object.keys(cleaned).length === 0) {
      delete next.enterpriseConfig;
    } else {
      next.enterpriseConfig = cleaned;
    }
  }
  return JSON.stringify(next, null, 2) + "\n";
}

export function buildClaudeDesktopMetaJson(existingJson = "", { applied = true } = {}) {
  const doc = parseJsonObjectOrEmpty(existingJson);
  const prevEntries = Array.isArray(doc.entries) ? doc.entries : [];
  const entries = prevEntries.map((item) => (item && typeof item === "object" ? { ...item } : item));
  const isOurs = (item) => item && typeof item === "object" && item.id === BLUSHHUB_CLAUDE_DESKTOP_PROFILE_ID;

  if (applied) {
    const idx = entries.findIndex(isOurs);
    if (idx >= 0) {
      entries[idx] = { ...entries[idx], id: BLUSHHUB_CLAUDE_DESKTOP_PROFILE_ID, name: BLUSHHUB_CLAUDE_DESKTOP_PROFILE_NAME };
    } else {
      entries.push({ id: BLUSHHUB_CLAUDE_DESKTOP_PROFILE_ID, name: BLUSHHUB_CLAUDE_DESKTOP_PROFILE_NAME });
    }
    return JSON.stringify({ ...doc, entries, appliedId: BLUSHHUB_CLAUDE_DESKTOP_PROFILE_ID }, null, 2) + "\n";
  }

  const remaining = entries.filter((item) => !isOurs(item));
  const next = { ...doc, entries: remaining };
  if (next.appliedId === BLUSHHUB_CLAUDE_DESKTOP_PROFILE_ID) {
    const fallbackId = remaining.find((item) => item && typeof item === "object" && typeof item.id === "string")?.id;
    if (fallbackId) {
      next.appliedId = fallbackId;
    } else {
      delete next.appliedId;
    }
  }
  return JSON.stringify(next, null, 2) + "\n";
}

export function buildClaudeDesktopProfileJson({
  existingJson = "",
  baseUrl,
  apiKey,
  effectiveMode = "direct",
  directModels = [],
  proxyRoutes = [],
}) {
  const doc = parseJsonObjectOrEmpty(existingJson);
  const next = { ...doc };
  for (const key of CLAUDE_DESKTOP_GATEWAY_PROFILE_KEYS) {
    delete next[key];
  }

  if (!Array.isArray(next.coworkEgressAllowedHosts)) {
    next.coworkEgressAllowedHosts = ["*"];
  }
  if (next.disableDeploymentModeChooser === undefined) {
    next.disableDeploymentModeChooser = true;
  }

  next.inferenceProvider = "gateway";
  next.inferenceGatewayAuthScheme = "bearer";
  next.inferenceGatewayBaseUrl = String(baseUrl || "").trim().replace(/\/+$/, "");
  next.inferenceGatewayApiKey = apiKey;

  if (effectiveMode === "proxy") {
    next.modelDiscoveryEnabled = true;
    next.inferenceModels = proxyRoutes.map((route) => ({
      name: route.routeId,
      labelOverride: route.labelOverride || route.upstreamModel,
      supports1m: route.supports1m !== false,
      prefer1m: true,
    }));
  } else {
    const seen = new Set();
    const specs = [];
    for (const raw of directModels) {
      const rawId = typeof raw === "string" ? raw : raw?.id;
      const customLabel = typeof raw === "object" ? cleanSingleLine(raw?.label) : "";
      const clean = stripOneMSuffix(cleanSingleLine(rawId));
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      specs.push({
        name: clean,
        labelOverride: customLabel || `BlushAPI · ${clean}`,
        supports1m: true,
        prefer1m: true,
      });
    }
    specs.sort((a, b) => claudeRoleRank(a.name) - claudeRoleRank(b.name) || a.name.localeCompare(b.name));
    next.inferenceModels = specs;
  }

  return JSON.stringify(next, null, 2) + "\n";
}

export function clearClaudeDesktopProfileSecretsJson(existingJson = "") {
  const doc = parseJsonObjectOrEmpty(existingJson);
  const next = { ...doc };
  for (const key of CLAUDE_DESKTOP_GATEWAY_PROFILE_KEYS) {
    delete next[key];
  }
  return JSON.stringify(next, null, 2) + "\n";
}

// ============================================================================
// 4. Google Antigravity (`~/.gemini/config/config.json` Native Enterprise Gateway)
// ============================================================================

export function getAgyDirectEffortLevels(modelId, wireProtocol = "genai") {
  const normalized = cleanSingleLine(modelId);
  if (!AGY_DIRECT_EFFORT_MODELS.includes(normalized)) return [];
  if (wireProtocol !== "openai" && (normalized === "gemini-4-hydrogen" || normalized === "gemini-4-neon")) {
    return ["low", "medium", "high", "xhigh"];
  }
  return ["low", "medium", "high"];
}

function splitAgyEffortLabel(name) {
  if (typeof name !== "string" || !name.endsWith(")")) return [name, ""];
  const openIdx = name.lastIndexOf(" (");
  if (openIdx <= 0) return [name, ""];
  const inner = name.slice(openIdx + 2, -1).toLowerCase();
  const known = Object.values(AGY_EFFORT_LABELS).some((lbl) => lbl.toLowerCase() === inner);
  return known ? [name.slice(0, openIdx), name.slice(openIdx)] : [name, ""];
}

function defaultAgyTokenLimits(modelId) {
  const lower = String(modelId || "").toLowerCase();
  if (lower === "gemini-4-hydrogen" || lower === "gemini-4-neon") {
    return { maxTokens: 1_048_576, maxOutputTokens: 65_536 };
  }
  if (lower === "gemini-4-argon" || lower === "gemini-4-carbon") {
    return { maxTokens: 1_048_576, maxOutputTokens: 32_768 };
  }
  if (lower.includes("gemini")) {
    return { maxTokens: 1_048_576, maxOutputTokens: 65_536 };
  }
  return { maxTokens: 200_000, maxOutputTokens: 32_768 };
}

function isGoogleGeminiOfficialEndpoint(protocol, url) {
  if (protocol !== "genai") return false;
  try {
    return new URL(url).hostname.toLowerCase() === "generativelanguage.googleapis.com";
  } catch {
    return false;
  }
}

/**
 * buildAntigravityGatewayConfigJson writes CC Switch's 1:1 native Enterprise
 * Gateway (`gateway` + `models`) into `~/.gemini/config/config.json`, preserving
 * `plugins`, `sidecars`, `userSettings`, and all unrelated fields.
 */
export function buildAntigravityGatewayConfigJson({
  existingJson = "",
  origin,
  apiKey,
  wireProtocol = "genai",
  modelId,
  selectedModels = [],
  groupHeader = null,
  generateEffortVariants = true,
}) {
  const doc = parseJsonObjectOrEmpty(existingJson);
  const protocol = wireProtocol === "openai" ? "openai" : "genai";
  const url = normalizeGatewayRoot(origin);
  const cleanKey = cleanSingleLine(apiKey);
  const cleanDefault = cleanSingleLine(modelId);

  const customHeaders = {};
  if (groupHeader?.name && groupHeader?.value) {
    customHeaders[cleanSingleLine(groupHeader.name)] = cleanSingleLine(groupHeader.value);
  }
  if (protocol === "genai") {
    const hasGoogKey = Object.keys(customHeaders).some((k) => k.toLowerCase() === "x-goog-api-key");
    if (!hasGoogKey) {
      customHeaders["x-goog-api-key"] = cleanKey;
    }
  }

  const gateway = {
    enabled: true,
    url,
    apiKey: isGoogleGeminiOfficialEndpoint(protocol, url) ? "" : cleanKey,
    wireProtocol: protocol,
    ...(Object.keys(customHeaders).length > 0 ? { customHeaders } : {}),
  };

  // Deduplicate selected models while ensuring default model is included
  const rawModelEntries = [];
  const seenIds = new Set();
  const pushModel = (item) => {
    const id = cleanSingleLine(typeof item === "string" ? item : item?.id);
    if (!id || seenIds.has(id)) return;
    seenIds.add(id);
    const displayName =
      typeof item === "object" && typeof item?.displayName === "string" && item.displayName.trim()
        ? item.displayName.trim()
        : "";
    rawModelEntries.push({ id, displayName });
  };

  for (const m of selectedModels) pushModel(m);
  if (cleanDefault) pushModel(cleanDefault);

  const effectiveDefaultBase = seenIds.has(cleanDefault)
    ? cleanDefault
    : (rawModelEntries[0]?.id ?? "");

  let defaultModelId = effectiveDefaultBase;
  const list = [];

  for (const item of rawModelEntries) {
    const { maxTokens, maxOutputTokens } = defaultAgyTokenLimits(item.id);
    const effortLevels = generateEffortVariants ? getAgyDirectEffortLevels(item.id, protocol) : [];

    if (effortLevels.length > 0) {
      const defaultEffort = effortLevels.includes("medium")
        ? "medium"
        : effortLevels.includes("high")
          ? "high"
          : effortLevels[0];
      if (item.id === effectiveDefaultBase) {
        defaultModelId = `${item.id}-${defaultEffort}`;
      }
      for (const level of effortLevels) {
        const variantId = `${item.id}-${level}`;
        if (seenIds.has(variantId)) continue;
        const entry = {
          modelId: variantId,
          ...(item.displayName && item.displayName !== item.id
            ? { displayName: `${splitAgyEffortLabel(item.displayName)[0]} (${AGY_EFFORT_LABELS[level]})` }
            : {}),
          maxTokens,
          maxOutputTokens,
          supportsThinking: true,
          ...(protocol === "genai" ? { supportsImages: true } : {}),
        };
        list.push(entry);
      }
      continue;
    }

    const entry = {
      modelId: item.id,
      displayName: item.displayName || item.id,
      maxTokens,
      maxOutputTokens,
      supportsThinking: true,
      ...(protocol === "genai" ? { supportsImages: true } : {}),
    };
    list.push(entry);
  }

  const next = {
    ...doc,
    gateway,
    ...(list.length > 0 ? { models: { defaultModelId, list } } : {}),
  };
  if (list.length === 0) {
    delete next.models;
  }

  return JSON.stringify(next, null, 2) + "\n";
}

/**
 * clearAntigravityGatewayConfigJson removes top-level `gateway` and `models`
 * from `~/.gemini/config/config.json` to restore official Google Login while
 * preserving `plugins`, `sidecars`, `userSettings`, and all other fields.
 */
export function clearAntigravityGatewayConfigJson(existingJson = "") {
  const doc = parseJsonObjectOrEmpty(existingJson);
  const next = { ...doc };
  delete next.gateway;
  delete next.models;
  return JSON.stringify(next, null, 2) + "\n";
}

// ============================================================================
// Client Paths & Manager
// ============================================================================

export function getClientPaths(homeDir = homedir(), env = process.env, platform = process.platform) {
  const claudeCode = {
    dir: join(homeDir, ".claude"),
    settingsJson: join(homeDir, ".claude", "settings.json"),
    claudeJson: join(homeDir, ".claude.json"),
  };
  return {
    codex: {
      dir: join(homeDir, ".codex"),
      configToml: join(homeDir, ".codex", "config.toml"),
      authJson: join(homeDir, ".codex", "auth.json"),
      modelsCacheJson: join(homeDir, ".codex", "models_cache.json"),
      modelCatalogJson: join(homeDir, ".codex", CODEX_MODEL_CATALOG_FILENAME),
      imagegenMcpScript: join(homeDir, ".codex", CODEX_IMAGEGEN_MCP_FILENAME),
    },
    claude: claudeCode,
    claudeCode,
    claudeDesktop: resolveClaudeDesktopPaths({ homeDir, env, platform }),
    antigravity: {
      configDir: join(homeDir, ".gemini", "config"),
      configJson: join(homeDir, ".gemini", "config", "config.json"),
    },
  };
}

/**
 * createClientConfigManager handles inspection, atomic import with backup, and
 * one-click restore/switch-back for Codex, Claude Code, Claude Desktop, and Antigravity.
 */
export function createClientConfigManager({
  homeDir = homedir(),
  env = process.env,
  platform = process.platform,
  backupRoot,
  claudeDesktopProxy = null,
} = {}) {
  const paths = getClientPaths(homeDir, env, platform);

  async function inspectToolConfig(rawClientId, expectedOrigin = "https://blushapi.com") {
    const clientId = normalizeClientId(rawClientId);
    const root = normalizeGatewayRoot(expectedOrigin).toLowerCase();
    const backup = backupRoot
      ? (await loadLatestBackupManifest(backupRoot, clientId)) ??
        (clientId === "claude-code" ? await loadLatestBackupManifest(backupRoot, "claude") : null)
      : null;

    if (clientId === "codex") {
      const toml = await readTextIfExists(paths.codex.configToml);
      const authRaw = await readTextIfExists(paths.codex.authJson);
      const auth = parseJsonObjectOrEmpty(authRaw);
      const hasInlineBearer = Boolean(toml && /experimental_bearer_token\s*=\s*"[^"]+"/i.test(toml));
      const hasAuthFileKey = typeof auth.OPENAI_API_KEY === "string" && auth.OPENAI_API_KEY.length > 0;
      const configured = Boolean(toml && toml.toLowerCase().includes(root)) && (hasInlineBearer || hasAuthFileKey);
      const modelMatch = toml ? /^\s*model\s*=\s*"([^"]+)"/m.exec(toml) : null;
      const reviewMatch = toml ? /^\s*review_model\s*=\s*"([^"]+)"/m.exec(toml) : null;
      const effortMatch = toml ? /^\s*model_reasoning_effort\s*=\s*"([^"]+)"/m.exec(toml) : null;
      const planEffortMatch = toml ? /^\s*plan_mode_reasoning_effort\s*=\s*"([^"]+)"/m.exec(toml) : null;
      const subagentMatch = toml ? /^\s*default_subagent_model\s*=\s*"([^"]+)"/m.exec(toml) : null;
      const catalogExists = await fileExists(paths.codex.modelCatalogJson);
      let catalogModelCount = 0;
      if (catalogExists) {
        const catDoc = parseJsonObjectOrEmpty(await readTextIfExists(paths.codex.modelCatalogJson));
        if (Array.isArray(catDoc.models)) catalogModelCount = catDoc.models.length;
      }
      return {
        configured,
        activeModel: modelMatch?.[1] ?? null,
        reviewModel: reviewMatch?.[1] ?? null,
        reasoningEffort: effortMatch?.[1] ?? null,
        planModeReasoningEffort: planEffortMatch?.[1] ?? null,
        subagentModel: subagentMatch?.[1] ?? null,
        catalogModelCount,
        hasChatGptLogin: hasCodexChatGptLogin(authRaw),
        configPath: paths.codex.configToml,
        catalogPath: paths.codex.modelCatalogJson,
        hasBackup: Boolean(backup),
        backupAt: backup?.createdAt ?? null,
      };
    }

    if (clientId === "claude-code") {
      const raw = await readTextIfExists(paths.claudeCode.settingsJson);
      const doc = parseJsonObjectOrEmpty(raw);
      const envObj = doc.env && typeof doc.env === "object" ? doc.env : {};
      const baseUrl = typeof envObj.ANTHROPIC_BASE_URL === "string" ? envObj.ANTHROPIC_BASE_URL.toLowerCase() : "";
      const configured =
        baseUrl.startsWith(root) &&
        typeof envObj.ANTHROPIC_AUTH_TOKEN === "string" &&
        envObj.ANTHROPIC_AUTH_TOKEN.length > 0;
      return {
        configured,
        activeModel: typeof envObj.ANTHROPIC_MODEL === "string" ? envObj.ANTHROPIC_MODEL : null,
        sonnetModel: typeof envObj.ANTHROPIC_DEFAULT_SONNET_MODEL === "string" ? envObj.ANTHROPIC_DEFAULT_SONNET_MODEL : null,
        opusModel: typeof envObj.ANTHROPIC_DEFAULT_OPUS_MODEL === "string" ? envObj.ANTHROPIC_DEFAULT_OPUS_MODEL : null,
        fableModel: typeof envObj.ANTHROPIC_DEFAULT_FABLE_MODEL === "string" ? envObj.ANTHROPIC_DEFAULT_FABLE_MODEL : null,
        haikuModel: typeof envObj.ANTHROPIC_DEFAULT_HAIKU_MODEL === "string" ? envObj.ANTHROPIC_DEFAULT_HAIKU_MODEL : null,
        sonnetModelName:
          typeof envObj.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME === "string" ? envObj.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME : null,
        opusModelName:
          typeof envObj.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME === "string" ? envObj.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME : null,
        fableModelName:
          typeof envObj.ANTHROPIC_DEFAULT_FABLE_MODEL_NAME === "string" ? envObj.ANTHROPIC_DEFAULT_FABLE_MODEL_NAME : null,
        haikuModelName:
          typeof envObj.ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME === "string" ? envObj.ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME : null,
        subagentModel: typeof envObj.CLAUDE_CODE_SUBAGENT_MODEL === "string" ? envObj.CLAUDE_CODE_SUBAGENT_MODEL : null,
        usingAntigravityRoute: baseUrl.endsWith("/antigravity"),
        configPath: paths.claudeCode.settingsJson,
        hasBackup: Boolean(backup),
        backupAt: backup?.createdAt ?? null,
      };
    }

    if (clientId === "claude-desktop") {
      const cdPaths = resolveClaudeDesktopPaths({ homeDir, env, platform });
      const normalDoc = parseJsonObjectOrEmpty(await readTextIfExists(cdPaths.normalConfigJson));
      const threepDoc = parseJsonObjectOrEmpty(await readTextIfExists(cdPaths.threepConfigJson));
      const metaDoc = parseJsonObjectOrEmpty(await readTextIfExists(cdPaths.metaJson));
      const profileDoc = parseJsonObjectOrEmpty(await readTextIfExists(cdPaths.profileJson));

      const appliedOurs = metaDoc.appliedId === BLUSHHUB_CLAUDE_DESKTOP_PROFILE_ID;
      const baseUrl = typeof profileDoc.inferenceGatewayBaseUrl === "string" ? profileDoc.inferenceGatewayBaseUrl : "";
      const isProxyUrl = /^http:\/\/127\.0\.0\.1:\d+\/claude-desktop$/i.test(baseUrl);
      const isDirectBlush = baseUrl.toLowerCase().startsWith(root);
      const deployment3p = normalDoc.deploymentMode === "3p" && threepDoc.deploymentMode === "3p";
      const configured =
        deployment3p &&
        appliedOurs &&
        profileDoc.inferenceProvider === "gateway" &&
        typeof profileDoc.inferenceGatewayApiKey === "string" &&
        profileDoc.inferenceGatewayApiKey.length > 0 &&
        (isProxyUrl || isDirectBlush);

      const modelsList = Array.isArray(profileDoc.inferenceModels) ? profileDoc.inferenceModels : [];
      const firstModel = modelsList[0];
      const activeModel =
        typeof firstModel === "string"
          ? firstModel
          : typeof firstModel?.labelOverride === "string"
            ? firstModel.labelOverride
            : typeof firstModel?.name === "string"
              ? firstModel.name
              : null;

      const proxyStatus = claudeDesktopProxy?.getPublicStatus?.() ?? null;
      return {
        configured,
        activeModel,
        mode: configured ? (isProxyUrl ? "proxy" : "direct") : null,
        deploymentMode: normalDoc.deploymentMode || null,
        gatewayBaseUrl: baseUrl || null,
        modelCount: modelsList.length,
        proxy: proxyStatus,
        configPath: cdPaths.profileJson,
        hasBackup: Boolean(backup),
        backupAt: backup?.createdAt ?? null,
      };
    }

    if (clientId === "antigravity") {
      const raw = await readTextIfExists(paths.antigravity.configJson);
      const doc = parseJsonObjectOrEmpty(raw);
      const gw = doc.gateway && typeof doc.gateway === "object" ? doc.gateway : null;
      const models = doc.models && typeof doc.models === "object" ? doc.models : null;
      const gwUrl = typeof gw?.url === "string" ? gw.url.toLowerCase() : "";
      const configured =
        Boolean(gw?.enabled === true) &&
        gwUrl.startsWith(root) &&
        (Boolean(gw?.apiKey) || Boolean(gw?.customHeaders?.["x-goog-api-key"]));
      const activeModel =
        typeof models?.defaultModelId === "string"
          ? models.defaultModelId
          : typeof models?.defaultModel === "string"
            ? models.defaultModel
            : null;
      const modelCount = Array.isArray(models?.list) ? models.list.length : 0;
      return {
        configured,
        activeModel,
        wireProtocol: typeof gw?.wireProtocol === "string" ? gw.wireProtocol : null,
        modelCount,
        configPath: paths.antigravity.configJson,
        hasBackup: Boolean(backup),
        backupAt: backup?.createdAt ?? null,
      };
    }

    return { configured: false, activeModel: null, configPath: "", hasBackup: false, backupAt: null };
  }

  async function importConfig(rawClientId, options) {
    const clientId = normalizeClientId(rawClientId);
    const {
      origin,
      apiKey,
      groupId,
      groupName = "",
      modelId = "",
      // Codex fields
      reviewModelId = "",
      reasoningEffort = "",
      planModeReasoningEffort = "",
      subagentModelId = "",
      catalogModels = [],
      imageApiKey = "",
      imageGroupHeader = null,
      defaultImageModel = DEFAULT_CODEX_IMAGE_MODEL,
      // Claude Code & Desktop slots
      sonnetModelId = "",
      opusModelId = "",
      fableModelId = "",
      haikuModelId = "",
      sonnetModelName = "",
      opusModelName = "",
      fableModelName = "",
      haikuModelName = "",
      sonnetLabel = "",
      opusLabel = "",
      fableLabel = "",
      haikuLabel = "",
      useAntigravityRoute = false,
      claudeDesktopMode = "auto",
      // Antigravity fields
      wireProtocol = "genai",
      selectedModels = [],
      generateEffortVariants = true,
      // Common
      groupHeader = null,
    } = options || {};

    if (!origin || !apiKey) {
      return { ok: false, error: "导入参数不完整（缺少站点地址或密钥）。" };
    }

    if (clientId === "codex") {
      if (!cleanSingleLine(modelId)) {
        return { ok: false, error: "请选择 Codex 默认主模型。" };
      }
      if (backupRoot) {
        await createBackupSnapshot(
          backupRoot,
          "codex",
          [paths.codex.configToml, paths.codex.modelCatalogJson, paths.codex.imagegenMcpScript],
          { modelId, groupId, groupName },
        );
      }

      const [existingToml, authRaw, modelsCacheRaw] = await Promise.all([
        readTextIfExists(paths.codex.configToml),
        readTextIfExists(paths.codex.authJson),
        readTextIfExists(paths.codex.modelsCacheJson, 4 * 1024 * 1024),
      ]);

      const loginOnDisk = hasCodexChatGptLogin(authRaw);
      const catalogList = [
        modelId,
        ...(Array.isArray(catalogModels) ? catalogModels : []),
        ...(reviewModelId ? [reviewModelId] : []),
        ...(subagentModelId ? [subagentModelId] : []),
      ];

      const nextCatalog = buildCodexModelCatalogJson({
        models: catalogList,
        existingModelsCacheRaw: modelsCacheRaw ?? "",
        defaultReasoningLevel: reasoningEffort || "medium",
      });

      const mcpRuntime = resolveCodexMcpNodeRuntime({
        existingToml: existingToml ?? "",
        homeDir,
        env,
        platform,
      });

      const nextToml = buildCodexConfigToml({
        existingToml: existingToml ?? "",
        origin,
        apiKey,
        imageApiKey: imageApiKey || apiKey,
        imageGroupHeader: imageGroupHeader || groupHeader,
        defaultImageModel,
        imagegenMcpScriptPath: paths.codex.imagegenMcpScript,
        mcpNodeCommand: mcpRuntime.command,
        mcpUseElectronAsNode: mcpRuntime.useElectronAsNode,
        codexHomeDir: paths.codex.dir,
        modelId,
        reviewModelId,
        reasoningEffort,
        planModeReasoningEffort,
        subagentModelId,
        hasChatGptLogin: loginOnDisk,
        groupHeader,
        includeCatalog: true,
        catalogFileName: CODEX_MODEL_CATALOG_FILENAME,
      });

      await writeAtomicFile(paths.codex.imagegenMcpScript, buildCodexImagegenMcpScriptSource());
      await writeAtomicFile(paths.codex.modelCatalogJson, nextCatalog);
      await writeAtomicFile(paths.codex.configToml, nextToml);
      return {
        ok: true,
        filesWritten: [paths.codex.configToml, paths.codex.modelCatalogJson, paths.codex.imagegenMcpScript],
        requiresRestart: true,
        restartHint: "已启用 Codex 原生生图/修图与完整模型目录，请重启 Codex 桌面端以生效。",
        status: await inspectToolConfig("codex", origin),
      };
    }

    if (clientId === "claude-code") {
      if (!cleanSingleLine(modelId)) {
        return { ok: false, error: "请选择 Claude Code 默认主模型。" };
      }
      if (backupRoot) {
        await createBackupSnapshot(
          backupRoot,
          "claude-code",
          [paths.claudeCode.settingsJson, paths.claudeCode.claudeJson],
          { modelId, groupId, groupName },
        );
      }
      const existingSettings = (await readTextIfExists(paths.claudeCode.settingsJson)) ?? "";
      const nextSettings = buildClaudeSettingsJson({
        existingJson: existingSettings,
        origin,
        apiKey,
        modelId,
        sonnetModelId,
        opusModelId,
        fableModelId,
        haikuModelId,
        sonnetModelName,
        opusModelName,
        fableModelName,
        haikuModelName,
        subagentModelId,
        groupHeader,
        useAntigravityRoute,
      });

      const existingClaudeJson = parseJsonObjectOrEmpty(await readTextIfExists(paths.claudeCode.claudeJson));
      const nextClaudeJson = JSON.stringify({ ...existingClaudeJson, hasCompletedOnboarding: true }, null, 2) + "\n";

      await writeAtomicFile(paths.claudeCode.settingsJson, nextSettings);
      await writeAtomicFile(paths.claudeCode.claudeJson, nextClaudeJson);
      return {
        ok: true,
        filesWritten: [paths.claudeCode.settingsJson, paths.claudeCode.claudeJson],
        status: await inspectToolConfig("claude-code", origin),
      };
    }

    if (clientId === "claude-desktop") {
      const effectiveSonnet = cleanSingleLine(sonnetModelId) || cleanSingleLine(modelId);
      const effectiveOpus = cleanSingleLine(opusModelId);
      const effectiveFable = cleanSingleLine(fableModelId);
      const effectiveHaiku = cleanSingleLine(haikuModelId);

      const modeDecision = resolveClaudeDesktopEffectiveMode({
        mode: claudeDesktopMode,
        sonnetModelId: effectiveSonnet,
        opusModelId: effectiveOpus,
        fableModelId: effectiveFable,
        haikuModelId: effectiveHaiku,
        groupHeader,
      });
      if (!modeDecision.ok) {
        return { ok: false, error: modeDecision.error };
      }

      const cdPaths = resolveClaudeDesktopPaths({ homeDir, env, platform });
      if (backupRoot) {
        await createBackupSnapshot(
          backupRoot,
          "claude-desktop",
          [cdPaths.normalConfigJson, cdPaths.threepConfigJson, cdPaths.profileJson, cdPaths.metaJson],
          { mode: modeDecision.effectiveMode, groupId, groupName },
        );
      }

      const [existingNormal, existingThreep, existingProfile, existingMeta] = await Promise.all([
        readTextIfExists(cdPaths.normalConfigJson),
        readTextIfExists(cdPaths.threepConfigJson),
        readTextIfExists(cdPaths.profileJson),
        readTextIfExists(cdPaths.metaJson),
      ]);

      let profileBaseUrl = normalizeGatewayRoot(origin);
      let profileApiKey = apiKey;
      let proxyRoutes = [];

      if (modeDecision.effectiveMode === "proxy") {
        if (!claudeDesktopProxy) {
          return { ok: false, error: "内置 Claude 桌面端本地路由代理服务不可用。" };
        }
        proxyRoutes = buildClaudeDesktopProxyRoutes({
          sonnetModelId: effectiveSonnet,
          opusModelId: effectiveOpus,
          fableModelId: effectiveFable,
          haikuModelId: effectiveHaiku,
          sonnetLabel,
          opusLabel,
          fableLabel,
          haikuLabel,
          groupName,
        });
        const started = await claudeDesktopProxy.configureAndStart({
          origin,
          apiKey,
          groupHeader,
          groupName,
          routes: proxyRoutes,
        });
        if (!started.ok) {
          return { ok: false, error: started.error || "无法启动本地路由代理服务。" };
        }
        profileBaseUrl = started.listenUrl;
        profileApiKey = started.gatewayToken;
      } else if (claudeDesktopProxy) {
        // Direct mode does not need the local proxy running in background.
        await claudeDesktopProxy.stop({ disablePersistence: true }).catch(() => {});
      }

      const nextNormal = buildClaudeDesktopConfigPatchJson(existingNormal ?? "", "3p");
      const nextThreep = buildClaudeDesktopConfigPatchJson(existingThreep ?? "", "3p");
      const nextProfile = buildClaudeDesktopProfileJson({
        existingJson: existingProfile ?? "",
        baseUrl: profileBaseUrl,
        apiKey: profileApiKey,
        effectiveMode: modeDecision.effectiveMode,
        directModels: [
          { id: effectiveSonnet, label: sonnetLabel },
          { id: effectiveOpus, label: opusLabel },
          { id: effectiveFable, label: fableLabel },
          { id: effectiveHaiku, label: haikuLabel },
        ],
        proxyRoutes,
      });
      const nextMeta = buildClaudeDesktopMetaJson(existingMeta ?? "", { applied: true });

      await writeAtomicFile(cdPaths.normalConfigJson, nextNormal);
      await writeAtomicFile(cdPaths.threepConfigJson, nextThreep);
      await writeAtomicFile(cdPaths.profileJson, nextProfile, { mode: 0o600 });
      await writeAtomicFile(cdPaths.metaJson, nextMeta);

      return {
        ok: true,
        effectiveMode: modeDecision.effectiveMode,
        filesWritten: [cdPaths.normalConfigJson, cdPaths.threepConfigJson, cdPaths.profileJson, cdPaths.metaJson],
        requiresRestart: true,
        restartHint:
          modeDecision.effectiveMode === "proxy"
            ? `已启用本地路由代理（${profileBaseUrl}），请重启 Claude 桌面端使 3p 配置生效。`
            : "已写入 Claude 桌面端直连 3p 网关配置，请重启 Claude 桌面端使其生效。",
        status: await inspectToolConfig("claude-desktop", origin),
      };
    }

    if (clientId === "antigravity") {
      const modelsInput = Array.isArray(selectedModels) && selectedModels.length > 0
        ? selectedModels
        : modelId
          ? [modelId]
          : [];
      if (modelsInput.length === 0) {
        return { ok: false, error: "请至少为 Antigravity 选择一个模型。" };
      }

      if (backupRoot) {
        await createBackupSnapshot(
          backupRoot,
          "antigravity",
          [paths.antigravity.configJson],
          { modelId, wireProtocol, groupId, groupName },
        );
      }

      const existingConfig = (await readTextIfExists(paths.antigravity.configJson)) ?? "";
      const nextConfig = buildAntigravityGatewayConfigJson({
        existingJson: existingConfig,
        origin,
        apiKey,
        wireProtocol,
        modelId,
        selectedModels: modelsInput,
        groupHeader,
        generateEffortVariants,
      });

      await writeAtomicFile(paths.antigravity.configJson, nextConfig, { mode: 0o600 });
      return {
        ok: true,
        filesWritten: [paths.antigravity.configJson],
        requiresRestart: true,
        restartHint: "已写入 Antigravity 原生 Enterprise Gateway 配置，请重启 Antigravity 桌面端使其生效。",
        status: await inspectToolConfig("antigravity", origin),
      };
    }

    return { ok: false, error: "不支持的目标客户端类型。" };
  }

  async function restoreConfig(rawClientId, expectedOrigin = "https://blushapi.com") {
    const clientId = normalizeClientId(rawClientId);

    if (clientId === "claude-desktop") {
      if (claudeDesktopProxy) {
        await claudeDesktopProxy.stop({ disablePersistence: true }).catch(() => {});
      }
      const cdPaths = resolveClaudeDesktopPaths({ homeDir, env, platform });
      let restoredFrom = null;

      if (backupRoot && (await loadLatestBackupManifest(backupRoot, "claude-desktop"))) {
        const manifest = await restoreLatestBackup(backupRoot, "claude-desktop");
        restoredFrom = manifest.createdAt;
      }

      // Ensure official 1p state if no backup existed or backup was from a prior 3p import.
      const afterStatus = await inspectToolConfig("claude-desktop", expectedOrigin);
      if (afterStatus.configured || !restoredFrom) {
        const [existingNormal, existingThreep, existingProfile, existingMeta] = await Promise.all([
          readTextIfExists(cdPaths.normalConfigJson),
          readTextIfExists(cdPaths.threepConfigJson),
          readTextIfExists(cdPaths.profileJson),
          readTextIfExists(cdPaths.metaJson),
        ]);
        await writeAtomicFile(cdPaths.normalConfigJson, buildClaudeDesktopConfigPatchJson(existingNormal ?? "", "1p"));
        await writeAtomicFile(
          cdPaths.threepConfigJson,
          buildClaudeDesktopConfigPatchJson(existingThreep ?? "", "1p", { clearLegacyEnterprise: true }),
        );
        await writeAtomicFile(cdPaths.metaJson, buildClaudeDesktopMetaJson(existingMeta ?? "", { applied: false }));
        if (existingProfile !== null) {
          await writeAtomicFile(cdPaths.profileJson, clearClaudeDesktopProfileSecretsJson(existingProfile), { mode: 0o600 });
        }
      }

      return {
        ok: true,
        restoredFrom: restoredFrom ?? new Date().toISOString(),
        switchedToOfficial: true,
        status: await inspectToolConfig("claude-desktop", expectedOrigin),
      };
    }

    if (clientId === "antigravity") {
      let restoredFrom = null;
      if (backupRoot && (await loadLatestBackupManifest(backupRoot, "antigravity"))) {
        const manifest = await restoreLatestBackup(backupRoot, "antigravity");
        restoredFrom = manifest.createdAt;
      }

      // If no backup existed or restored config still had BlushHub gateway enabled, strip gateway & models cleanly.
      const afterStatus = await inspectToolConfig("antigravity", expectedOrigin);
      if (afterStatus.configured || !restoredFrom) {
        const existingConfig = await readTextIfExists(paths.antigravity.configJson);
        if (existingConfig !== null) {
          await writeAtomicFile(paths.antigravity.configJson, clearAntigravityGatewayConfigJson(existingConfig), {
            mode: 0o600,
          });
        }
      }

      return {
        ok: true,
        restoredFrom: restoredFrom ?? new Date().toISOString(),
        switchedToOfficial: true,
        status: await inspectToolConfig("antigravity", expectedOrigin),
      };
    }

    // Codex & Claude Code: restore exact latest backup snapshot
    const backupKey =
      clientId === "claude-code" && backupRoot && !(await loadLatestBackupManifest(backupRoot, "claude-code"))
        ? "claude"
        : clientId;
    const manifest = await restoreLatestBackup(backupRoot, backupKey);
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
