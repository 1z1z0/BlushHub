/**
 * client-configs.mjs builds, writes, inspects, backs up, and restores local
 * configuration files for all 4 AI coding harnesses (1:1 aligned with cc-switch):
 *   1. OpenAI Codex (`$CODEX_HOME/config.toml` + `blushhub-model-catalog.json` + MCP bridge)
 *   2. Claude Code (`$CLAUDE_CONFIG_DIR/settings.json` + `.claude.json`)
 *   3. Claude Desktop (`Claude` + `Claude-3p` + `configLibrary` + local proxy)
 *   4. Google Antigravity (`~/.gemini/config/config.json` native Enterprise Gateway)
 *
 * Guarantees:
 * - Strict input validation: never treats oversized/symlink/malformed files as empty.
 * - Comment-preserving & multiline-aware TOML section editing with duplicate-key validation.
 * - Per-client serialization lock & rollback on partial multi-file write failure.
 * - Safe restore / switch-to-official that preserves post-import user edits and
 *   saves a pre-restore safety snapshot before overwriting modified files.
 */
import { existsSync, readdirSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  createBackupSnapshot,
  createSafetySnapshot,
  fileExists,
  finalizeBackupSnapshot,
  loadLatestBackupManifest,
  readExistingTextStrict,
  readTextIfExists,
  restoreLatestBackup,
  sha256Hex,
  stripUtf8Bom,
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

export function normalizeGatewayRoot(baseUrl) {
  return String(baseUrl || "").trim().replace(/\/+$/, "").replace(/\/v1(?:beta)?$/, "");
}

function matchesGatewayOrigin(candidateUrl, expectedOrigin) {
  if (typeof candidateUrl !== "string" || !candidateUrl.trim()) return false;
  try {
    const parsedCandidate = new URL(candidateUrl.trim());
    const parsedExpected = new URL(normalizeGatewayRoot(expectedOrigin));
    return parsedCandidate.origin.toLowerCase() === parsedExpected.origin.toLowerCase();
  } catch {
    return false;
  }
}

export function normalizeClientId(clientId) {
  if (clientId === "claude") return "claude-code";
  return clientId;
}

export const CLIENT_NAMES = Object.freeze({
  codex: "Codex",
  "claude-code": "Claude Code",
  "claude-desktop": "Claude 桌面端",
  antigravity: "Antigravity",
});

// Reserve every affected client synchronously so a batch reset cannot race
// an import (including credentials still being fetched in the main process).
export function createClientLock() {
  const pending = new Map();
  return (target, fn) => {
    const keys = target === "all" ? Object.keys(CLIENT_NAMES) : [normalizeClientId(target)];
    const next = Promise.all(keys.map((key) => pending.get(key))).then(fn);
    const tail = next.catch(() => {});
    for (const key of keys) pending.set(key, tail);
    return next;
  };
}

function parseJsonObjectOrEmpty(raw) {
  if (!raw) return {};
  try {
    const cleaned = stripUtf8Bom(String(raw)).trim();
    if (!cleaned) return {};
    const parsed = JSON.parse(cleaned);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function parseJsonObjectStrict(raw, label = "配置文件") {
  if (raw === null || raw === undefined) return {};
  const cleaned = stripUtf8Bom(String(raw)).trim();
  if (!cleaned) return {};
  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    throw new Error(
      `${label} JSON 语法损坏，为避免覆盖原有数据已中止导入（${err instanceof Error ? err.message : "JSON 解析失败"}）。请先修复或备份该文件后重试。`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label} 顶层结构不是 JSON 对象，为避免破坏原有数据已中止导入。`);
  }
  return parsed;
}

function cleanSingleLine(value) {
  if (typeof value !== "string") return "";
  return value.replace(/[\r\n\0]/g, "").trim();
}

// ============================================================================
// Comment-preserving, multiline-aware TOML helpers for Codex `config.toml`
// ============================================================================

/**
 * stripTomlInlineComment removes any `# ...` comment outside single/double
 * quoted TOML strings and returns the trimmed code portion.
 */
function stripTomlInlineComment(line) {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === "#") {
      return line.slice(0, i).trim();
    }
  }
  return line.trim();
}

function unquoteTomlSegment(seg) {
  const s = seg.trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1);
  }
  return s;
}

function splitTomlKeySegments(rawKey) {
  const segments = [];
  let cur = "";
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < rawKey.length; i += 1) {
    const ch = rawKey[i];
    if (inDouble) {
      cur += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      cur += ch;
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      cur += ch;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      cur += ch;
      continue;
    }
    if (ch === ".") {
      segments.push(unquoteTomlSegment(cur));
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim() || segments.length > 0) {
    segments.push(unquoteTomlSegment(cur));
  }
  return segments.filter((seg) => seg.length > 0);
}

/**
 * parseTomlAssignment parses `key = value` supporting bare, quoted (`"model"`),
 * and dotted keys outside quotes.
 */
function parseTomlAssignment(code) {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  let eqIdx = -1;
  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === "=") {
      eqIdx = i;
      break;
    }
  }
  if (eqIdx <= 0) return null;
  const rawKey = code.slice(0, eqIdx).trim();
  const rhs = code.slice(eqIdx + 1).trim();
  const segments = splitTomlKeySegments(rawKey);
  if (segments.length === 0) return null;
  return {
    segments,
    firstKey: segments[0],
    fullKey: segments.join("\0"),
    displayKey: segments.join("."),
    rhs,
  };
}

/**
 * parseTomlHeaderLine recognizes `[table]` and `[[array_table]]` headers even
 * when followed by inline comments (e.g. `[projects.demo] # note`) or containing
 * quoted keys (e.g. `[model_providers."custom"]`).
 */
function parseTomlHeaderLine(line) {
  const code = stripTomlInlineComment(line);
  if (!code.startsWith("[")) return null;
  if (code.startsWith("[[")) {
    if (!code.endsWith("]]") || code.length < 5) return null;
    const inner = code.slice(2, -2).trim();
    const segs = splitTomlKeySegments(inner);
    return segs.length ? `[[${segs.join(".").toLowerCase()}]]` : null;
  }
  if (!code.endsWith("]") || code.length < 3) return null;
  const inner = code.slice(1, -1).trim();
  const segs = splitTomlKeySegments(inner);
  return segs.length ? `[${segs.join(".").toLowerCase()}]` : null;
}

/**
 * updateMultilineQuoteState scans a single line outside comments to track
 * whether we are inside a `"""` or `'''` multiline string block.
 */
function advanceTomlMultilineState(line, currentDelimiter) {
  let delim = currentDelimiter;
  let i = 0;
  while (i < line.length) {
    if (delim) {
      if (delim === '"""' && line[i] === "\\") {
        i += 2;
        continue;
      }
      if (line.startsWith(delim, i)) {
        delim = null;
        i += 3;
        continue;
      }
      i += 1;
      continue;
    }
    const ch = line[i];
    if (ch === "#") break;
    if (line.startsWith('"""', i)) {
      delim = '"""';
      i += 3;
      continue;
    }
    if (line.startsWith("'''", i)) {
      delim = "'''";
      i += 3;
      continue;
    }
    if (ch === '"') {
      i += 1;
      while (i < line.length) {
        if (line[i] === "\\") {
          i += 2;
          continue;
        }
        if (line[i] === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "'") {
      i += 1;
      while (i < line.length && line[i] !== "'") i += 1;
      i += 1;
      continue;
    }
    i += 1;
  }
  return delim;
}

function validateGeneratedTomlNoDuplicateKeys(tomlText) {
  const lines = tomlText.split(/\r?\n/);
  const keysBySection = new Map();
  let currentSection = "__root__";
  let multiDelim = null;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    if (multiDelim) {
      multiDelim = advanceTomlMultilineState(line, multiDelim);
      continue;
    }
    const headerNorm = parseTomlHeaderLine(line);
    if (headerNorm) {
      currentSection = headerNorm.startsWith("[[") ? `${headerNorm}#${idx}` : headerNorm;
      if (!keysBySection.has(currentSection)) keysBySection.set(currentSection, new Set());
      continue;
    }
    const code = stripTomlInlineComment(line);
    if (code) {
      const assign = parseTomlAssignment(code);
      if (assign) {
        let set = keysBySection.get(currentSection);
        if (!set) {
          set = new Set();
          keysBySection.set(currentSection, set);
        }
        if (set.has(assign.fullKey)) {
          throw new Error(`生成的 Codex config.toml 存在重复键「${assign.displayKey}」（节：${currentSection}），已中止写入。`);
        }
        set.add(assign.fullKey);
      }
    }
    multiDelim = advanceTomlMultilineState(line, null);
  }
}

// ============================================================================
// 1. OpenAI Codex (`config.toml` + `blushhub-model-catalog.json`)
// ============================================================================

export function hasCodexChatGptLogin(authRaw) {
  const auth = parseJsonObjectOrEmpty(authRaw);
  const tokens = auth.tokens && typeof auth.tokens === "object" ? auth.tokens : null;
  if (!tokens) return false;
  const hasAccess = typeof tokens.access_token === "string" && tokens.access_token.trim().length > 0;
  const hasRefresh = typeof tokens.refresh_token === "string" && tokens.refresh_token.trim().length > 0;
  return hasAccess || hasRefresh;
}

function splitCodexConfig(existingToml, { official = false } = {}) {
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
  let hasUnparsedDeveloperInstructions = false;
  let hasConnectionSettings = false;

  const cleanedToml = stripUtf8Bom(typeof existingToml === "string" ? existingToml : "");
  const managedImageMcp = !official || cleanedToml.includes(CODEX_IMAGEGEN_MCP_FILENAME);
  if (cleanedToml.trim()) {
    const lines = cleanedToml.split(/\r?\n/);
    let currentHeaderRaw = null;
    let currentHeaderNorm = null;
    let currentLines = [];
    let multiDelim = null;
    let skippingManagedMultiline = false;

    const flushSection = () => {
      if (!currentHeaderNorm) return;
      const isManagedProvider = /^\[model_providers\.(custom|blushapi|tokenrouter)(?:\.|\])/.test(currentHeaderNorm);
      const isManagedImageMcp =
        currentHeaderNorm === "[mcp_servers.image_gen]" || currentHeaderNorm === "[mcp_servers.image_gen.env]";
      if (isManagedProvider || (isManagedImageMcp && managedImageMcp)) {
        hasConnectionSettings = true;
        return;
      }

      if (currentHeaderNorm === "[agents]") {
        const kept = currentLines.filter((l) => !/^\s*default_subagent_model\s*=/.test(l));
        while (kept.length && !kept.at(-1).trim()) kept.pop();
        existingAgentsLines = kept;
        return;
      }

      if (
        currentHeaderNorm === "[shell_environment_policy.set]" &&
        (!official || currentLines.some((line) => /^\s*BLUSHHUB_IMAGE_MODEL\s*=/.test(line)))
      ) {
        hasConnectionSettings = true;
        const kept = currentLines.filter(
          (l) => !/^\s*(?:OPENAI_API_KEY|OPENAI_BASE_URL|BLUSHHUB_IMAGE_MODEL)\s*=/i.test(l),
        );
        while (kept.length && !kept.at(-1).trim()) kept.pop();
        existingShellEnvSetLines = kept;
        return;
      }

      while (currentLines.length && !currentLines.at(-1).trim()) currentLines.pop();
      preservedTables.push([currentHeaderRaw, ...currentLines].join("\n"));
    };

    for (const line of lines) {
      if (multiDelim) {
        if (!skippingManagedMultiline) {
          if (currentHeaderNorm === null) preservedTopLines.push(line);
          else currentLines.push(line);
        }
        multiDelim = advanceTomlMultilineState(line, multiDelim);
        if (!multiDelim) skippingManagedMultiline = false;
        continue;
      }

      const headerNorm = parseTomlHeaderLine(line);
      if (headerNorm) {
        flushSection();
        currentHeaderRaw = line.trim();
        currentHeaderNorm = headerNorm;
        currentLines = [];
        continue;
      }

      const trimmed = line.trim();
      const codeOnly = stripTomlInlineComment(line);

      if (currentHeaderNorm === null) {
        const assign = codeOnly ? parseTomlAssignment(codeOnly) : null;
        if (assign && assign.segments.length === 1 && managedTopKeys.has(assign.firstKey)) {
          if (assign.firstKey === "model_provider" || assign.firstKey === "model_catalog_json") {
            hasConnectionSettings = true;
          }
          multiDelim = advanceTomlMultilineState(line, null);
          skippingManagedMultiline = Boolean(multiDelim);
          continue;
        }
        if (assign && assign.segments.length === 1 && assign.firstKey === "developer_instructions") {
          const rhs = assign.rhs;
          if (rhs.startsWith('"""') || rhs.startsWith("'''")) {
            hasUnparsedDeveloperInstructions = true;
            preservedTopLines.push(line);
            multiDelim = advanceTomlMultilineState(line, null);
            continue;
          }
          if (rhs.startsWith('"') && rhs.endsWith('"')) {
            try {
              existingDeveloperInstructions = JSON.parse(rhs);
              continue;
            } catch {
              hasUnparsedDeveloperInstructions = true;
              preservedTopLines.push(line);
              continue;
            }
          }
          if (rhs.startsWith("'") && rhs.endsWith("'") && rhs.length >= 2) {
            existingDeveloperInstructions = rhs.slice(1, -1);
            continue;
          }
          hasUnparsedDeveloperInstructions = true;
          preservedTopLines.push(line);
          continue;
        }
        if (trimmed.startsWith("# BlushHub managed")) hasConnectionSettings = true;
        if (trimmed.startsWith("# BlushHub")) continue;
        if (trimmed || preservedTopLines.length > 0) preservedTopLines.push(line);
        multiDelim = advanceTomlMultilineState(line, null);
      } else {
        currentLines.push(line);
        multiDelim = advanceTomlMultilineState(line, null);
      }
    }
    if (multiDelim) throw new Error("Codex config.toml 存在未结束的多行字符串，已中止操作。");
    flushSection();
    while (preservedTopLines.length && !preservedTopLines.at(-1).trim()) {
      preservedTopLines.pop();
    }
  }

  return {
    preservedTopLines, preservedTables, existingAgentsLines, existingShellEnvSetLines,
    existingDeveloperInstructions, hasUnparsedDeveloperInstructions, hasConnectionSettings,
  };
}

function cleanDeveloperInstructions(value) {
  return value.replace(/<blushhub-codex-capabilities>[\s\S]*?<\/blushhub-codex-capabilities>/g, "").trim();
}

function clearCodexConfigToml(existingToml) {
  const {
    preservedTopLines, preservedTables, existingAgentsLines, existingShellEnvSetLines,
    existingDeveloperInstructions, hasConnectionSettings,
  } = splitCodexConfig(existingToml, { official: true });
  if (!hasConnectionSettings && !existingDeveloperInstructions.includes("<blushhub-codex-capabilities>")) return existingToml;
  const instructions = cleanDeveloperInstructions(existingDeveloperInstructions);
  if (instructions) preservedTopLines.unshift(`developer_instructions = ${JSON.stringify(instructions)}`);
  const sections = [preservedTopLines.join("\n")];
  if (existingAgentsLines?.length) sections.push(["[agents]", ...existingAgentsLines].join("\n"));
  if (existingShellEnvSetLines?.length) sections.push(["[shell_environment_policy.set]", ...existingShellEnvSetLines].join("\n"));
  const output = [...sections, ...preservedTables].filter(Boolean).join("\n\n") + "\n";
  validateGeneratedTomlNoDuplicateKeys(output);
  return output;
}

export function buildCodexConfigToml({
  existingToml = "",
  origin,
  apiKey = "",
  enableImageGen = true,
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
  const effectiveImageKey = enableImageGen === false ? "" : cleanSingleLine(imageApiKey) || cleanSingleLine(apiKey);
  const effectiveImageHeader = enableImageGen === false ? null : imageGroupHeader || groupHeader || null;
  const cleanImageModel = cleanSingleLine(defaultImageModel) || DEFAULT_CODEX_IMAGE_MODEL;

  const {
    preservedTopLines, preservedTables, existingAgentsLines, existingShellEnvSetLines,
    existingDeveloperInstructions, hasUnparsedDeveloperInstructions,
  } = splitCodexConfig(existingToml);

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
  const cleanedUserDevInstr = cleanDeveloperInstructions(existingDeveloperInstructions);
  if (imagegenMcpScriptPath && effectiveImageKey && !hasUnparsedDeveloperInstructions) {
    const mergedDevInstr = cleanedUserDevInstr
      ? `${cleanedUserDevInstr}\n\n${BLUSHHUB_CODEX_CAPABILITIES_BLOCK}`
      : BLUSHHUB_CODEX_CAPABILITIES_BLOCK;
    topLines.push(`developer_instructions = ${q(mergedDevInstr)}`);
  } else if (cleanedUserDevInstr && !hasUnparsedDeveloperInstructions) {
    topLines.push(`developer_instructions = ${q(cleanedUserDevInstr)}`);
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
  const output = sections.join("\n\n") + "\n";
  validateGeneratedTomlNoDuplicateKeys(output);
  return output;
}

function defaultCodexSupportedReasoningLevels() {
  return CODEX_REASONING_EFFORTS.map((effort) => ({
    effort,
    description: CODEX_REASONING_DESCRIPTIONS[effort],
  }));
}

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
// 2. Claude Code (`settings.json` + `.claude.json`)
// ============================================================================

function clearClaudeSettingsJson(raw) {
  const doc = parseJsonObjectStrict(raw, "Claude Code settings.json");
  const env = doc.env;
  if (!env || typeof env !== "object" || Array.isArray(env)) return raw;
  const managed = Object.keys(env).filter((key) =>
    /^(?:ANTHROPIC_(?:BASE_URL|AUTH_TOKEN|API_KEY|CUSTOM_HEADERS|MODEL|SMALL_FAST_MODEL|DEFAULT_(?:SONNET|OPUS|HAIKU|FABLE)_MODEL(?:_NAME|_DESCRIPTION)?)|CLAUDE_CODE_SUBAGENT_MODEL)$/.test(key),
  );
  if (!managed.length) return raw;
  for (const key of managed) delete env[key];
  if (!Object.keys(env).length) delete doc.env;
  delete doc.model;
  return JSON.stringify(doc, null, 2) + "\n";
}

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
  const doc = parseJsonObjectStrict(existingJson || null, "Claude Code settings.json");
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

  return {
    ok: true,
    effectiveMode: allSafeClaude && !needsGroupHeader ? "direct" : "proxy",
    allSafeClaude,
  };
}

export function buildClaudeDesktopConfigPatchJson(
  existingJson = "",
  deploymentMode = "3p",
  { clearLegacyEnterprise = false, strict = false } = {},
) {
  const doc = strict
    ? parseJsonObjectStrict(existingJson || null, "claude_desktop_config.json")
    : parseJsonObjectOrEmpty(existingJson);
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

export function buildClaudeDesktopMetaJson(existingJson = "", { applied = true, strict = false } = {}) {
  const doc = strict
    ? parseJsonObjectStrict(existingJson || null, "Claude Desktop _meta.json")
    : parseJsonObjectOrEmpty(existingJson);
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
  strict = false,
}) {
  const doc = strict
    ? parseJsonObjectStrict(existingJson || null, "Claude Desktop Profile JSON")
    : parseJsonObjectOrEmpty(existingJson);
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

export function clearClaudeDesktopProfileSecretsJson(existingJson = "", { strict = false } = {}) {
  const doc = strict
    ? parseJsonObjectStrict(existingJson || null, "Claude Desktop Profile JSON")
    : parseJsonObjectOrEmpty(existingJson);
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

export function buildAntigravityGatewayConfigJson({
  existingJson = "",
  origin,
  apiKey,
  wireProtocol = "genai",
  modelId,
  selectedModels = [],
  groupHeader = null,
  generateEffortVariants = true,
  strict = false,
}) {
  const doc = strict
    ? parseJsonObjectStrict(existingJson || null, "Antigravity config.json")
    : parseJsonObjectOrEmpty(existingJson);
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

export function clearAntigravityGatewayConfigJson(existingJson = "", { strict = false } = {}) {
  const doc = strict
    ? parseJsonObjectStrict(existingJson || null, "Antigravity config.json")
    : parseJsonObjectOrEmpty(existingJson);
  const next = { ...doc };
  delete next.gateway;
  delete next.models;
  return JSON.stringify(next, null, 2) + "\n";
}

// ============================================================================
// Client Paths & Manager
// ============================================================================

export function getClientPaths(homeDir = homedir(), env = process.env, platform = process.platform) {
  const customCodexHome = typeof env?.CODEX_HOME === "string" && env.CODEX_HOME.trim()
    ? resolve(env.CODEX_HOME.trim())
    : null;
  const codexDir = customCodexHome || join(homeDir, ".codex");

  const customClaudeDir = typeof env?.CLAUDE_CONFIG_DIR === "string" && env.CLAUDE_CONFIG_DIR.trim()
    ? resolve(env.CLAUDE_CONFIG_DIR.trim())
    : null;
  const claudeDir = customClaudeDir || join(homeDir, ".claude");
  const claudeJson = customClaudeDir ? join(customClaudeDir, ".claude.json") : join(homeDir, ".claude.json");

  const claudeCode = {
    dir: claudeDir,
    settingsJson: join(claudeDir, "settings.json"),
    claudeJson,
  };
  return {
    codex: {
      dir: codexDir,
      configToml: join(codexDir, "config.toml"),
      authJson: join(codexDir, "auth.json"),
      modelsCacheJson: join(codexDir, "models_cache.json"),
      modelCatalogJson: join(codexDir, CODEX_MODEL_CATALOG_FILENAME),
      imagegenMcpScript: join(codexDir, CODEX_IMAGEGEN_MCP_FILENAME),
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

function extractActiveCodexProviderBaseUrl(tomlText) {
  if (!tomlText) return "";
  const lines = stripUtf8Bom(tomlText).split(/\r?\n/);
  let activeProvider = "";
  let currentSection = null;
  let multiDelim = null;
  const providerUrls = new Map();

  for (const line of lines) {
    if (multiDelim) {
      multiDelim = advanceTomlMultilineState(line, multiDelim);
      continue;
    }
    const header = parseTomlHeaderLine(line);
    if (header) {
      currentSection = header;
      continue;
    }
    const code = stripTomlInlineComment(line);
    if (currentSection === null) {
      const m = /^model_provider\s*=\s*"([^"]+)"/.exec(code);
      if (m) activeProvider = m[1].trim().toLowerCase();
    } else if (currentSection.startsWith("[model_providers.") && currentSection.endsWith("]")) {
      const provName = currentSection.slice("[model_providers.".length, -1).trim();
      const u = /^base_url\s*=\s*"([^"]+)"/.exec(code);
      if (u) providerUrls.set(provName, u[1]);
    }
    multiDelim = advanceTomlMultilineState(line, null);
  }
  return providerUrls.get(activeProvider || "custom") || "";
}

async function hasPostImportModifications(manifest) {
  if (!manifest || !Array.isArray(manifest.entries) || manifest.entries.length === 0) return true;
  for (const entry of manifest.entries) {
    if (!entry?.targetPath) continue;
    // Legacy v1 or incomplete v2 backups without afterSha256 fail closed -> take safety snapshot!
    if (!entry.afterSha256) return true;
    try {
      const bytes = await readFile(entry.targetPath);
      if (sha256Hex(bytes) !== entry.afterSha256) return true;
    } catch {
      return true;
    }
  }
  return false;
}

async function writeFilesWithRollback(fileOps, { afterWrite = null, snapshotDir = null } = {}) {
  const snapshots = [];
  for (const op of fileOps) {
    let hadBefore = false;
    let beforeBytes = null;
    try {
      beforeBytes = await readFile(op.path);
      hadBefore = true;
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
    snapshots.push({ ...op, hadBefore, beforeBytes });
  }

  const written = [];
  try {
    for (const op of snapshots) {
      if (op.remove) await rm(op.path, { force: true });
      else await writeAtomicFile(op.path, op.content, { mode: op.mode ?? 0o600 });
      written.push(op);
    }
    if (typeof afterWrite === "function") {
      await afterWrite();
    }
  } catch (writeErr) {
    let rollbackOk = true;
    for (const op of written.reverse()) {
      try {
        if (op.hadBefore && op.beforeBytes !== null) {
          await writeAtomicFile(op.path, op.beforeBytes, { mode: op.mode ?? 0o600 });
        } else {
          await rm(op.path, { force: true });
        }
      } catch {
        rollbackOk = false;
      }
    }
    if (rollbackOk && snapshotDir) {
      await rm(snapshotDir, { recursive: true, force: true }).catch(() => {});
    }
    throw writeErr;
  }
}

export function createClientConfigManager({
  homeDir = homedir(),
  env = process.env,
  platform = process.platform,
  backupRoot,
  claudeDesktopProxy = null,
} = {}) {
  const paths = getClientPaths(homeDir, env, platform);
  const withClientLock = createClientLock();

  async function safeReadForInspect(filePath) {
    try {
      return await readTextIfExists(filePath);
    } catch {
      return null;
    }
  }

  async function inspectToolConfig(rawClientId, expectedOrigin = "https://blushapi.com") {
    const clientId = normalizeClientId(rawClientId);
    const backup = backupRoot
      ? (await loadLatestBackupManifest(backupRoot, clientId)) ??
        (clientId === "claude-code" ? await loadLatestBackupManifest(backupRoot, "claude") : null)
      : null;

    if (clientId === "codex") {
      const toml = await safeReadForInspect(paths.codex.configToml);
      const authRaw = await safeReadForInspect(paths.codex.authJson);
      const auth = parseJsonObjectOrEmpty(authRaw);
      const activeBaseUrl = extractActiveCodexProviderBaseUrl(toml);
      const hasInlineBearer = Boolean(toml && /experimental_bearer_token\s*=\s*"[^"]+"/i.test(toml));
      const hasAuthFileKey = typeof auth.OPENAI_API_KEY === "string" && auth.OPENAI_API_KEY.length > 0;
      const configured = matchesGatewayOrigin(activeBaseUrl, expectedOrigin) && (hasInlineBearer || hasAuthFileKey);
      const modelMatch = toml ? /^\s*model\s*=\s*"([^"]+)"/m.exec(toml) : null;
      const reviewMatch = toml ? /^\s*review_model\s*=\s*"([^"]+)"/m.exec(toml) : null;
      const effortMatch = toml ? /^\s*model_reasoning_effort\s*=\s*"([^"]+)"/m.exec(toml) : null;
      const planEffortMatch = toml ? /^\s*plan_mode_reasoning_effort\s*=\s*"([^"]+)"/m.exec(toml) : null;
      const subagentMatch = toml ? /^\s*default_subagent_model\s*=\s*"([^"]+)"/m.exec(toml) : null;
      const catalogExists = await fileExists(paths.codex.modelCatalogJson);
      let catalogModelCount = 0;
      if (catalogExists) {
        const catDoc = parseJsonObjectOrEmpty(await safeReadForInspect(paths.codex.modelCatalogJson));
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
      const raw = await safeReadForInspect(paths.claudeCode.settingsJson);
      const doc = parseJsonObjectOrEmpty(raw);
      const envObj = doc.env && typeof doc.env === "object" ? doc.env : {};
      const baseUrl = typeof envObj.ANTHROPIC_BASE_URL === "string" ? envObj.ANTHROPIC_BASE_URL : "";
      const configured =
        matchesGatewayOrigin(baseUrl, expectedOrigin) &&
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
        usingAntigravityRoute: baseUrl.toLowerCase().replace(/\/+$/, "").endsWith("/antigravity"),
        configPath: paths.claudeCode.settingsJson,
        hasBackup: Boolean(backup),
        backupAt: backup?.createdAt ?? null,
      };
    }

    if (clientId === "claude-desktop") {
      const cdPaths = resolveClaudeDesktopPaths({ homeDir, env, platform });
      const normalDoc = parseJsonObjectOrEmpty(await safeReadForInspect(cdPaths.normalConfigJson));
      const threepDoc = parseJsonObjectOrEmpty(await safeReadForInspect(cdPaths.threepConfigJson));
      const metaDoc = parseJsonObjectOrEmpty(await safeReadForInspect(cdPaths.metaJson));
      const profileDoc = parseJsonObjectOrEmpty(await safeReadForInspect(cdPaths.profileJson));

      const appliedOurs = metaDoc.appliedId === BLUSHHUB_CLAUDE_DESKTOP_PROFILE_ID;
      const baseUrl = typeof profileDoc.inferenceGatewayBaseUrl === "string" ? profileDoc.inferenceGatewayBaseUrl : "";
      const isProxyUrl = /^http:\/\/127\.0\.0\.1:\d+\/claude-desktop$/i.test(baseUrl);
      const isDirectBlush = matchesGatewayOrigin(baseUrl, expectedOrigin);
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
      const raw = await safeReadForInspect(paths.antigravity.configJson);
      const doc = parseJsonObjectOrEmpty(raw);
      const gw = doc.gateway && typeof doc.gateway === "object" ? doc.gateway : null;
      const models = doc.models && typeof doc.models === "object" ? doc.models : null;
      const gwUrl = typeof gw?.url === "string" ? gw.url : "";
      const configured =
        Boolean(gw?.enabled === true) &&
        matchesGatewayOrigin(gwUrl, expectedOrigin) &&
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
    return withClientLock(clientId, async () => {
      const {
        origin,
        apiKey,
        groupId,
        groupName = "",
        modelId = "",
        reviewModelId = "",
        reasoningEffort = "",
        planModeReasoningEffort = "",
        subagentModelId = "",
        catalogModels = [],
        enableImageGen = true,
        imageApiKey = "",
        imageGroupHeader = null,
        defaultImageModel = DEFAULT_CODEX_IMAGE_MODEL,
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
        wireProtocol = "genai",
        selectedModels = [],
        generateEffortVariants = true,
        groupHeader = null,
      } = options || {};

      if (!origin || !apiKey) {
        return { ok: false, error: "导入参数不完整（缺少站点地址或密钥）。" };
      }

      try {
        if (clientId === "codex") {
          if (!cleanSingleLine(modelId)) {
            return { ok: false, error: "请选择 Codex 默认主模型。" };
          }

          // Phase 1: Strictly read and validate all inputs BEFORE creating backup or writing anything.
          const [tomlRead, authRead, modelsCacheRaw] = await Promise.all([
            readExistingTextStrict(paths.codex.configToml, { label: "Codex config.toml" }),
            safeReadForInspect(paths.codex.authJson),
            safeReadForInspect(paths.codex.modelsCacheJson),
          ]);

          const loginOnDisk = hasCodexChatGptLogin(authRead);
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
            existingToml: tomlRead.text ?? "",
            homeDir,
            env,
            platform,
          });

          const imageGenEnabled = enableImageGen !== false;
          const nextToml = buildCodexConfigToml({
            existingToml: tomlRead.text ?? "",
            origin,
            apiKey,
            enableImageGen: imageGenEnabled,
            imageApiKey: imageGenEnabled ? imageApiKey || apiKey : "",
            imageGroupHeader: imageGenEnabled ? imageGroupHeader || groupHeader : null,
            defaultImageModel,
            imagegenMcpScriptPath: imageGenEnabled ? paths.codex.imagegenMcpScript : "",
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

          const targetFiles = imageGenEnabled
            ? [paths.codex.configToml, paths.codex.modelCatalogJson, paths.codex.imagegenMcpScript]
            : [paths.codex.configToml, paths.codex.modelCatalogJson];
          const manifest = backupRoot
            ? await createBackupSnapshot(
                backupRoot,
                "codex",
                targetFiles,
                { modelId, groupId, groupName },
                { publishLatest: false },
              )
            : null;

          const fileOps = [
            ...(imageGenEnabled
              ? [{ path: paths.codex.imagegenMcpScript, content: buildCodexImagegenMcpScriptSource() }]
              : []),
            { path: paths.codex.modelCatalogJson, content: nextCatalog },
            { path: paths.codex.configToml, content: nextToml },
          ];
          await writeFilesWithRollback(fileOps, {
            snapshotDir: manifest?.snapshotDir ?? null,
            afterWrite: manifest ? () => finalizeBackupSnapshot(backupRoot, "codex", manifest) : null,
          });

          return {
            ok: true,
            filesWritten: targetFiles,
            requiresRestart: true,
            restartHint: imageGenEnabled
              ? "已启用 Codex 原生生图/修图与完整模型目录，请重启 Codex 桌面端以生效。"
              : "已写入 Codex 对话模型与完整模型目录，请重启 Codex 桌面端以生效。",
            status: await inspectToolConfig("codex", origin),
          };
        }

        if (clientId === "claude-code") {
          if (!cleanSingleLine(modelId)) {
            return { ok: false, error: "请选择 Claude Code 默认主模型。" };
          }

          // Phase 1: Strictly read & validate BOTH files BEFORE creating backup or touching disk!
          const [settingsRead, claudeJsonRead] = await Promise.all([
            readExistingTextStrict(paths.claudeCode.settingsJson, { label: "Claude Code settings.json" }),
            readExistingTextStrict(paths.claudeCode.claudeJson, { label: ".claude.json" }),
          ]);

          const nextSettings = buildClaudeSettingsJson({
            existingJson: settingsRead.text ?? "",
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

          const existingClaudeObj = parseJsonObjectStrict(claudeJsonRead.text, ".claude.json");
          const nextClaudeJson = JSON.stringify({ ...existingClaudeObj, hasCompletedOnboarding: true }, null, 2) + "\n";

          const targetFiles = [paths.claudeCode.settingsJson, paths.claudeCode.claudeJson];
          const manifest = backupRoot
            ? await createBackupSnapshot(
                backupRoot,
                "claude-code",
                targetFiles,
                { modelId, groupId, groupName },
                { publishLatest: false },
              )
            : null;

          await writeFilesWithRollback(
            [
              { path: paths.claudeCode.settingsJson, content: nextSettings },
              { path: paths.claudeCode.claudeJson, content: nextClaudeJson },
            ],
            {
              snapshotDir: manifest?.snapshotDir ?? null,
              afterWrite: manifest ? () => finalizeBackupSnapshot(backupRoot, "claude-code", manifest) : null,
            },
          );

          return {
            ok: true,
            filesWritten: targetFiles,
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
          // Phase 1: Strictly read & validate all 4 target JSON files BEFORE mutating proxy or disk.
          const [normalRead, threepRead, profileRead, metaRead] = await Promise.all([
            readExistingTextStrict(cdPaths.normalConfigJson, { label: "Claude claude_desktop_config.json" }),
            readExistingTextStrict(cdPaths.threepConfigJson, { label: "Claude-3p claude_desktop_config.json" }),
            readExistingTextStrict(cdPaths.profileJson, { label: "Claude Desktop BlushHub profile" }),
            readExistingTextStrict(cdPaths.metaJson, { label: "Claude Desktop _meta.json" }),
          ]);

          // Pre-validate JSON structure of all 4 files before touching proxy state.
          const nextNormal = buildClaudeDesktopConfigPatchJson(normalRead.text ?? "", "3p", { strict: true });
          const nextThreep = buildClaudeDesktopConfigPatchJson(threepRead.text ?? "", "3p", { strict: true });
          const nextMeta = buildClaudeDesktopMetaJson(metaRead.text ?? "", { applied: true, strict: true });
          parseJsonObjectStrict(profileRead.text, "Claude Desktop BlushHub profile");

          const targetFiles = [cdPaths.normalConfigJson, cdPaths.threepConfigJson, cdPaths.profileJson, cdPaths.metaJson];
          const manifest = backupRoot
            ? await createBackupSnapshot(
                backupRoot,
                "claude-desktop",
                targetFiles,
                {
                  mode: modeDecision.effectiveMode,
                  groupId,
                  groupName,
                },
                { publishLatest: false },
              )
            : null;

          const proxySnapshot = claudeDesktopProxy?.snapshotInternal?.() ?? null;
          let profileBaseUrl = normalizeGatewayRoot(origin);
          let profileApiKey = apiKey;
          let proxyRoutes = [];

          if (modeDecision.effectiveMode === "proxy") {
            if (!claudeDesktopProxy) {
              if (manifest?.snapshotDir) await rm(manifest.snapshotDir, { recursive: true, force: true }).catch(() => {});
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
            let started;
            try {
              started = await claudeDesktopProxy.configureAndStart({
                origin,
                apiKey,
                groupHeader,
                groupName,
                routes: proxyRoutes,
              });
            } catch (proxyErr) {
              if (proxySnapshot) await claudeDesktopProxy.restoreInternal?.(proxySnapshot);
              if (manifest?.snapshotDir) await rm(manifest.snapshotDir, { recursive: true, force: true }).catch(() => {});
              return {
                ok: false,
                error: proxyErr instanceof Error ? proxyErr.message : "无法启动本地路由代理服务。",
              };
            }
            if (!started?.ok) {
              if (proxySnapshot) await claudeDesktopProxy.restoreInternal?.(proxySnapshot);
              if (manifest?.snapshotDir) await rm(manifest.snapshotDir, { recursive: true, force: true }).catch(() => {});
              return { ok: false, error: started?.error || "无法启动本地路由代理服务。" };
            }
            profileBaseUrl = started.listenUrl;
            profileApiKey = started.gatewayToken;
          }

          const nextProfile = buildClaudeDesktopProfileJson({
            existingJson: profileRead.text ?? "",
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
            strict: true,
          });

          try {
            await writeFilesWithRollback(
              [
                { path: cdPaths.normalConfigJson, content: nextNormal, mode: 0o600 },
                { path: cdPaths.threepConfigJson, content: nextThreep, mode: 0o600 },
                { path: cdPaths.profileJson, content: nextProfile, mode: 0o600 },
                { path: cdPaths.metaJson, content: nextMeta, mode: 0o600 },
              ],
              {
                snapshotDir: manifest?.snapshotDir ?? null,
                afterWrite: manifest ? () => finalizeBackupSnapshot(backupRoot, "claude-desktop", manifest) : null,
              },
            );
          } catch (writeErr) {
            if (proxySnapshot) await claudeDesktopProxy?.restoreInternal?.(proxySnapshot);
            throw writeErr;
          }

          // Only stop proxy in direct mode AFTER all 4 config files & backup finalization succeeded!
          if (modeDecision.effectiveMode === "direct" && claudeDesktopProxy) {
            await claudeDesktopProxy.stop({ disablePersistence: true }).catch(() => {});
          }

          return {
            ok: true,
            effectiveMode: modeDecision.effectiveMode,
            filesWritten: targetFiles,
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

          const configRead = await readExistingTextStrict(paths.antigravity.configJson, {
            label: "Antigravity config.json",
          });
          const nextConfig = buildAntigravityGatewayConfigJson({
            existingJson: configRead.text ?? "",
            origin,
            apiKey,
            wireProtocol,
            modelId,
            selectedModels: modelsInput,
            groupHeader,
            generateEffortVariants,
            strict: true,
          });

          const manifest = backupRoot
            ? await createBackupSnapshot(
                backupRoot,
                "antigravity",
                [paths.antigravity.configJson],
                {
                  modelId,
                  wireProtocol,
                  groupId,
                  groupName,
                },
                { publishLatest: false },
              )
            : null;

          await writeFilesWithRollback(
            [{ path: paths.antigravity.configJson, content: nextConfig, mode: 0o600 }],
            {
              snapshotDir: manifest?.snapshotDir ?? null,
              afterWrite: manifest ? () => finalizeBackupSnapshot(backupRoot, "antigravity", manifest) : null,
            },
          );

          return {
            ok: true,
            filesWritten: [paths.antigravity.configJson],
            requiresRestart: true,
            restartHint: "已写入 Antigravity 原生 Enterprise Gateway 配置，请重启 Antigravity 桌面端使其生效。",
            status: await inspectToolConfig("antigravity", origin),
          };
        }

        return { ok: false, error: "不支持的目标客户端类型。" };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : "写入客户端配置文件失败，已中止操作。",
        };
      }
    });
  }

  async function switchToOfficial(rawClientId, expectedOrigin = "https://blushapi.com") {
    const target = normalizeClientId(rawClientId);
    if (target !== "all" && (typeof target !== "string" || !Object.hasOwn(CLIENT_NAMES, target))) {
      return { ok: false, error: "不支持的目标客户端类型。" };
    }
    return withClientLock(target, async () => {
      const includes = (clientId) => target === "all" || target === clientId;
      const ops = [];
      // Plan the whole batch first. Missing clients stay untouched, and a
      // malformed file prevents changes to any of the other clients.
      async function edit(path, transform) {
        const { text, exists } = await readExistingTextStrict(path);
        if (!exists) return;
        const content = transform(text);
        if (content !== text) ops.push({ path, content });
      }
      if (includes("codex")) {
        await edit(paths.codex.configToml, clearCodexConfigToml);
        for (const path of [paths.codex.modelCatalogJson, paths.codex.imagegenMcpScript]) {
          if ((await readExistingTextStrict(path)).exists) ops.push({ path, remove: true });
        }
      }
      if (includes("claude-code")) {
        await edit(paths.claudeCode.settingsJson, clearClaudeSettingsJson);
      }
      if (includes("claude-desktop")) {
        const cd = resolveClaudeDesktopPaths({ homeDir, env, platform });
        for (const path of [cd.normalConfigJson, cd.threepConfigJson]) {
          await edit(path, (raw) => {
            const doc = parseJsonObjectStrict(raw, "claude_desktop_config.json");
            if (doc.deploymentMode !== "3p" && !doc.enterpriseConfig) return raw;
            return buildClaudeDesktopConfigPatchJson(raw, "1p", { clearLegacyEnterprise: true, strict: true });
          });
        }
        await edit(cd.metaJson, (raw) => {
          const meta = parseJsonObjectStrict(raw, "Claude Desktop _meta.json");
          if (meta.entries != null && !Array.isArray(meta.entries)) {
            throw new Error("Claude Desktop _meta.json 的 entries 不是数组，已中止切换。");
          }
          if (meta.appliedId !== BLUSHHUB_CLAUDE_DESKTOP_PROFILE_ID &&
              !meta.entries?.some((entry) => entry?.id === BLUSHHUB_CLAUDE_DESKTOP_PROFILE_ID)) return raw;
          return buildClaudeDesktopMetaJson(raw, { applied: false, strict: true });
        });
        await edit(cd.profileJson, (raw) => clearClaudeDesktopProfileSecretsJson(raw, { strict: true }));
      }
      if (includes("antigravity")) {
        await edit(paths.antigravity.configJson, (raw) => {
          const doc = parseJsonObjectStrict(raw, "Antigravity config.json");
          if (!("gateway" in doc || "models" in doc)) return raw;
          return clearAntigravityGatewayConfigJson(raw, { strict: true });
        });
      }

      const safety = await createSafetySnapshot(backupRoot, target, ops.map((op) => op.path), {
        action: "switch-to-official",
      });
      if (backupRoot && ops.length && safety?.entries.length !== ops.length) {
        throw new Error("无法完整备份当前配置，已中止切换。");
      }
      await writeFilesWithRollback(ops);
      let proxyCredentialsCleared;
      if (includes("claude-desktop") && claudeDesktopProxy) {
        const result = await claudeDesktopProxy.forgetConfiguration().catch(() => ({ ok: false }));
        proxyCredentialsCleared = Boolean(result?.ok);
      }
      return {
        ok: true,
        switchedToOfficial: true,
        restoredFrom: new Date().toISOString(),
        proxyCredentialsCleared,
        safetySnapshotDir: safety?.snapshotDir,
        status: target === "all" ? undefined : await inspectToolConfig(target, expectedOrigin),
      };
    });
  }

  async function restoreConfig(rawClientId, expectedOrigin = "https://blushapi.com") {
    const clientId = normalizeClientId(rawClientId);
    if (clientId === "claude-desktop" || clientId === "antigravity") {
      return switchToOfficial(clientId, expectedOrigin);
    }
    return withClientLock(clientId, async () => {
      // Codex & Claude Code: restore latest backup snapshot with strict target path validation and safety copy if user edited post-import.
      const backupKey =
        clientId === "claude-code" && backupRoot && !(await loadLatestBackupManifest(backupRoot, "claude-code"))
          ? "claude"
          : clientId;
      const latestManifest = backupRoot ? await loadLatestBackupManifest(backupRoot, backupKey) : null;
      const allowedTargetPaths =
        clientId === "codex"
          ? [paths.codex.configToml, paths.codex.modelCatalogJson, paths.codex.imagegenMcpScript]
          : [paths.claudeCode.settingsJson, paths.claudeCode.claudeJson];

      let safetySnapshotDir = null;
      if (latestManifest && (await hasPostImportModifications(latestManifest))) {
        const safety = await createSafetySnapshot(backupRoot, clientId, allowedTargetPaths, {
          reason: "post-import-edits-detected",
        });
        safetySnapshotDir = safety?.snapshotDir ?? null;
      }

      const manifest = await restoreLatestBackup(backupRoot, backupKey, { allowedTargetPaths });
      return {
        ok: true,
        restoredFrom: manifest.createdAt,
        ...(safetySnapshotDir ? { safetySnapshotDir } : {}),
        status: await inspectToolConfig(clientId, expectedOrigin),
      };
    });
  }

  return {
    paths,
    inspectToolConfig,
    importConfig,
    switchToOfficial,
    restoreConfig,
  };
}
