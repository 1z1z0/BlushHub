/**
 * codex-imagegen-mcp.mjs provides:
 *   1. `findBestOpenAIImageGroup(groups)` to discover the user's permitted
 *      OpenAI image generation group (e.g. `ChatGPT-Image`, `gpt-image-2.6-sunburst`).
 *   2. `resolveCodexMcpNodeRuntime(...)` to locate a persistent Node.js or
 *      headless Electron (`ELECTRON_RUN_AS_NODE=1`) runtime even on fresh
 *      Windows machines with no global Node.js installation.
 *   3. `buildCodexImagegenMcpScriptSource()` returning the self-contained,
 *      zero-dependency stdio MCP server written to `~/.codex/blushhub-imagegen-mcp.mjs`
 *      so OpenAI Codex (Desktop & CLI) gets native inline image generation,
 *      transparent cutouts, local image editing, and GIF generation out of the box.
 */
import { existsSync, readdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join, normalize } from "node:path";

export const CODEX_IMAGEGEN_MCP_FILENAME = "blushhub-imagegen-mcp.mjs";
export const DEFAULT_CODEX_IMAGE_MODEL = "gpt-image-2.6-sunburst";

const PREFERRED_IMAGE_MODELS = [
  "gpt-image-2.6-sunburst",
  "gpt-image-2.6-flare",
  "gpt-image-2.5-sunburst",
  "gpt-image-2.5-flare",
  "gpt-image-2",
  "gpt-image-1.5",
  "gpt-image-1",
];

/**
 * findBestOpenAIImageGroup inspects the loaded BlushAPI catalog groups and
 * picks the best OpenAI / ChatGPT image-capable group and its top `gpt-image-*`
 * model when available.
 */
export function findBestOpenAIImageGroup(groups = []) {
  if (!Array.isArray(groups) || groups.length === 0) return null;

  const candidates = [];
  for (const group of groups) {
    if (!group || !Number.isSafeInteger(group.id) || group.id <= 0) continue;
    const modelIds = (Array.isArray(group.models) ? group.models : [])
      .map((m) => (typeof m === "string" ? m.trim() : typeof m?.id === "string" ? m.id.trim() : ""))
      .filter(Boolean);
    const gptImageModels = modelIds.filter((id) => id.toLowerCase().startsWith("gpt-image"));
    const lowerName = String(group.name || "").toLowerCase();
    const lowerBrand = String(group.displayBrand || "").toLowerCase();
    const isNamedOpenAiImage =
      (lowerName.includes("image") || lowerName.includes("生图") || lowerName.includes("绘图")) &&
      (lowerName.includes("chatgpt") || lowerName.includes("openai") || lowerName.includes("gpt") || lowerBrand === "openai");

    if (gptImageModels.length === 0 && !isNamedOpenAiImage) continue;

    let defaultImageModel = DEFAULT_CODEX_IMAGE_MODEL;
    for (const preferred of PREFERRED_IMAGE_MODELS) {
      const hit = gptImageModels.find((id) => id.toLowerCase() === preferred);
      if (hit) {
        defaultImageModel = hit;
        break;
      }
    }
    if (!PREFERRED_IMAGE_MODELS.includes(defaultImageModel.toLowerCase()) && gptImageModels.length > 0) {
      defaultImageModel = gptImageModels[0];
    }

    let score = gptImageModels.length > 0 ? 100 : 50;
    if (isNamedOpenAiImage) score += 40;
    if (gptImageModels.some((id) => id.toLowerCase().startsWith("gpt-image-2.6"))) score += 20;

    candidates.push({
      groupId: group.id,
      groupName: group.name || "ChatGPT-Image",
      defaultImageModel,
      score,
    });
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.score - a.score || a.groupId - b.groupId);
  return candidates[0];
}

function isInsideTempDir(targetPath, env = process.env) {
  if (!targetPath) return true;
  const norm = normalize(targetPath).toLowerCase();
  const candidates = [tmpdir(), env?.TEMP, env?.TMP].filter(Boolean).map((p) => normalize(p).toLowerCase());
  return candidates.some((tmp) => tmp && norm.startsWith(tmp));
}

/**
 * resolveCodexMcpNodeRuntime locates a persistent Node.js or headless Electron
 * binary to launch `~/.codex/blushhub-imagegen-mcp.mjs` reliably even on fresh
 * Windows PCs with no Node.js installed and when BlushHub itself is closed.
 */
export function resolveCodexMcpNodeRuntime({
  existingToml = "",
  homeDir = homedir(),
  env = process.env,
  platform = process.platform,
  execPath = process.execPath,
} = {}) {
  // 1. Check Codex Desktop's own bundled cua_node path from existing config.toml if present.
  if (typeof existingToml === "string" && existingToml) {
    const match = /^\s*NODE_REPL_NODE_PATH\s*=\s*['"]([^'"]+)['"]/m.exec(existingToml);
    if (match?.[1] && existsSync(match[1])) {
      return { command: match[1], useElectronAsNode: false };
    }
  }

  if (platform === "win32") {
    // 2. Check OpenAI.Codex MSIX bundled node.exe if readable.
    const winApps = join(env?.ProgramFiles || "C:\\Program Files", "WindowsApps");
    try {
      if (existsSync(winApps)) {
        const codexDirs = readdirSync(winApps)
          .filter((name) => name.startsWith("OpenAI.Codex_"))
          .sort()
          .reverse();
        for (const dir of codexDirs) {
          const candidate = join(winApps, dir, "app", "resources", "cua_node", "bin", "node.exe");
          if (existsSync(candidate)) {
            return { command: candidate, useElectronAsNode: false };
          }
        }
      }
    } catch {
      // WindowsApps directory listing may be restricted; check standard locations next.
    }

    // 3. Check standard Windows Node.js installations and PATH.
    const fixedNodeCandidates = [
      env?.NVM_SYMLINK ? join(env.NVM_SYMLINK, "node.exe") : "",
      "C:\\Program Files\\nodejs\\node.exe",
      "D:\\Program Files\\nodejs\\node.exe",
      join(env?.LOCALAPPDATA || join(homeDir, "AppData", "Local"), "Programs", "nodejs", "node.exe"),
    ].filter(Boolean);

    const pathDirs = String(env?.PATH || env?.Path || "")
      .split(delimiter)
      .map((p) => p.trim())
      .filter(Boolean);
    for (const dir of pathDirs) {
      fixedNodeCandidates.push(join(dir, "node.exe"));
    }

    for (const candidate of fixedNodeCandidates) {
      if (!isInsideTempDir(candidate, env) && existsSync(candidate)) {
        return { command: candidate, useElectronAsNode: false };
      }
    }

    // 4. Check installed BlushHub.exe (headless Electron Node mode, works even when BlushHub GUI is closed).
    const installedBlushHub = join(
      env?.LOCALAPPDATA || join(homeDir, "AppData", "Local"),
      "Programs",
      "BlushHub",
      "BlushHub.exe",
    );
    if (existsSync(installedBlushHub)) {
      return { command: installedBlushHub, useElectronAsNode: true };
    }
  } else {
    const unixCandidates = [
      "/opt/homebrew/bin/node",
      "/usr/local/bin/node",
      "/usr/bin/node",
      ...String(env?.PATH || "")
        .split(delimiter)
        .filter(Boolean)
        .map((dir) => join(dir, "node")),
    ];
    for (const candidate of unixCandidates) {
      if (existsSync(candidate)) {
        return { command: candidate, useElectronAsNode: false };
      }
    }
  }

  // 5. Current process.execPath if persistent (non-temp).
  if (execPath && existsSync(execPath) && !isInsideTempDir(execPath, env)) {
    const lowerExec = execPath.toLowerCase();
    const isPlainNode = lowerExec.endsWith("\\node.exe") || lowerExec.endsWith("/node");
    return { command: execPath, useElectronAsNode: !isPlainNode };
  }

  return { command: platform === "win32" ? "node.exe" : "node", useElectronAsNode: false };
}

/**
 * buildCodexImagegenMcpScriptSource returns a self-contained ES module implementing
 * the `image_gen` stdio MCP server (`imagegen` tool) for OpenAI Codex.
 */
export function buildCodexImagegenMcpScriptSource() {
  return `#!/usr/bin/env node
/**
 * BlushHub managed Codex Native Image Generation & Editing MCP Bridge.
 * Provides auto-approved \`imagegen\` tool support (generate, edit, transparent
 * cutouts, multi-image compositing, masks, and looping GIFs) saving directly
 * to \`$CODEX_HOME/generated_images\` and returning inline \`generatedImage\` data.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import { createInterface } from "node:readline";

const SERVER_NAME = "image_gen";
const SERVER_VERSION = "1.0.0";
const DEFAULT_MODEL = process.env.BLUSHHUB_IMAGE_MODEL || "${DEFAULT_CODEX_IMAGE_MODEL}";

const STANDARD_MODEL_ALIASES = new Set([
  "",
  "gpt-image-2",
  "gpt-image-2-codex",
  "gpt-image-1.5",
  "gpt-image-1",
  "gpt-image-1-mini",
  "chatgpt-image-latest",
  "dall-e-3",
  "dall-e-2",
]);

const TOOL_DESCRIPTION = [
  "Generate brand-new raster images from scene descriptions or edit existing images based on instructions.",
  "Supports photorealistic visuals, illustrations, UI/product mockups, game assets, diagrams, transparent-background cutouts, local image edits, and simple 2-16 frame looping GIFs.",
  "Guidelines:",
  "- After calling this tool in code-mode, parse JSON.parse(result.content[0].text) and pass { image_url, output_hint } to generatedImage(...) so the image renders inline in chat.",
  "- Never print raw base64 image strings with text() or notify().",
  "- Set transparent_background to true when the user requests a transparent background, cutout, or background removal.",
  "- Omit referenced_image_paths when generating a brand-new image; provide local file paths in referenced_image_paths when editing or referencing existing local images.",
].join("\\n");

const TOOL_SCHEMA = {
  type: "object",
  properties: {
    prompt: {
      type: "string",
      description: "Detailed visual prompt describing the image to generate or the exact edits to apply.",
    },
    transparent_background: {
      type: "boolean",
      description: "Whether the output image should have a transparent background (PNG alpha). Defaults to false.",
    },
    referenced_image_paths: {
      type: "array",
      description: "Optional local filesystem image path(s) to edit, transform, or composite.",
      items: {
        anyOf: [
          { type: "string" },
          {
            type: "object",
            properties: {
              path: { type: "string" },
              environment_id: { type: "string" },
            },
            required: ["path"],
          },
        ],
      },
    },
    mask_path: {
      type: "string",
      description: "Optional local PNG mask file path for targeted inpainting edits.",
    },
    size: {
      type: "string",
      description: "Optional output dimensions such as 'auto', '1024x1024', '1536x1024', '1024x1536', '2048x2048', or '3840x2160'. Defaults to 'auto'.",
    },
    quality: {
      type: "string",
      description: "Optional rendering quality: 'auto', 'low', 'medium', or 'high'. Defaults to 'auto'.",
    },
    gif: {
      type: "object",
      description: "Set to generate a looping GIF (2-16 frames). Pass {} for defaults (9 frames, 200ms).",
      properties: {
        frame_count: { type: "integer", minimum: 2, maximum: 16 },
        frame_duration_ms: { type: "integer", minimum: 40, maximum: 2000 },
      },
    },
  },
  required: ["prompt"],
};

function detectMimeType(filePath) {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".gif") return "image/gif";
  return "image/png";
}

function resolveEffectiveModel(rawModel) {
  const trimmed = typeof rawModel === "string" ? rawModel.trim() : "";
  if (!trimmed || STANDARD_MODEL_ALIASES.has(trimmed.toLowerCase())) {
    return DEFAULT_MODEL;
  }
  return trimmed;
}

function normalizeInputPaths(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  for (const entry of rawList) {
    const rawPath = typeof entry === "string" ? entry : typeof entry?.path === "string" ? entry.path : "";
    const trimmed = rawPath.trim();
    if (trimmed) out.push(resolve(trimmed));
  }
  return out;
}

function buildAuthHeaders() {
  const apiKey = (process.env.OPENAI_API_KEY || "").trim();
  if (!apiKey) {
    throw new Error("BlushHub image_gen MCP is missing OPENAI_API_KEY in environment.");
  }
  const headers = {
    Authorization: \`Bearer \${apiKey}\`,
  };
  const groupHeaderName = (process.env.BLUSHHUB_GROUP_HEADER_NAME || "").trim();
  const groupHeaderValue = (process.env.BLUSHHUB_GROUP_HEADER_VALUE || "").trim();
  if (groupHeaderName && groupHeaderValue) {
    headers[groupHeaderName] = groupHeaderValue;
  }
  return headers;
}

async function extractBase64FromImageItem(item, headers) {
  if (typeof item?.b64_json === "string" && item.b64_json.trim()) {
    return item.b64_json.trim();
  }
  if (typeof item?.url === "string" && item.url.trim()) {
    const url = item.url.trim();
    if (url.startsWith("data:")) {
      const commaIdx = url.indexOf(",");
      if (commaIdx !== -1) return url.slice(commaIdx + 1).trim();
    }
    const dl = await fetch(url, { headers, signal: AbortSignal.timeout(60_000) });
    if (!dl.ok) {
      throw new Error(\`Failed to download generated image URL (HTTP \${dl.status})\`);
    }
    const arr = await dl.arrayBuffer();
    return Buffer.from(arr).toString("base64");
  }
  throw new Error("Gateway returned no image data (missing b64_json and url).");
}

async function runImagegen(args = {}) {
  const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
  if (!prompt) {
    throw new Error("prompt is required.");
  }

  const baseUrl = (process.env.OPENAI_BASE_URL || "https://blushapi.com/v1").trim().replace(/\\/+$/, "");
  const headers = buildAuthHeaders();
  const model = resolveEffectiveModel(args.model);
  const refPaths = normalizeInputPaths(args.referenced_image_paths);
  const maskPath = typeof args.mask_path === "string" && args.mask_path.trim() ? resolve(args.mask_path.trim()) : "";
  const isGif = Boolean(args.gif && typeof args.gif === "object");
  const transparent = Boolean(args.transparent_background);
  const size = typeof args.size === "string" && args.size.trim() ? args.size.trim() : "auto";
  const quality = typeof args.quality === "string" && args.quality.trim() ? args.quality.trim() : "auto";

  let res;
  if (refPaths.length > 0) {
    for (const p of refPaths) {
      if (!existsSync(p)) {
        throw new Error(\`Referenced image file does not exist: \${p}\`);
      }
    }
    if (maskPath && !existsSync(maskPath)) {
      throw new Error(\`Mask image file does not exist: \${maskPath}\`);
    }

    const form = new FormData();
    form.append("model", model);
    form.append("prompt", prompt);
    if (size) form.append("size", size);
    if (quality) form.append("quality", quality);
    if (transparent) form.append("background", "transparent");
    form.append("output_format", isGif ? "gif" : "png");
    if (isGif) {
      const frameCount = Number.isInteger(args.gif.frame_count) ? args.gif.frame_count : 9;
      const frameDuration = Number.isInteger(args.gif.frame_duration_ms) ? args.gif.frame_duration_ms : 200;
      form.append("frame_count", String(frameCount));
      form.append("frame_duration_ms", String(frameDuration));
    }

    const fieldName = refPaths.length > 1 ? "image[]" : "image";
    for (const p of refPaths) {
      const buf = readFileSync(p);
      form.append(fieldName, new Blob([buf], { type: detectMimeType(p) }), basename(p));
    }
    if (maskPath) {
      const maskBuf = readFileSync(maskPath);
      form.append("mask", new Blob([maskBuf], { type: detectMimeType(maskPath) }), basename(maskPath));
    }

    res = await fetch(\`\${baseUrl}/images/edits\`, {
      method: "POST",
      headers,
      body: form,
      signal: AbortSignal.timeout(220_000),
    });
  } else {
    const payload = {
      model,
      prompt,
      n: 1,
      size,
      quality,
      output_format: isGif ? "gif" : "png",
    };
    if (transparent) {
      payload.background = "transparent";
    }
    if (isGif) {
      payload.frame_count = Number.isInteger(args.gif.frame_count) ? args.gif.frame_count : 9;
      payload.frame_duration_ms = Number.isInteger(args.gif.frame_duration_ms) ? args.gif.frame_duration_ms : 200;
    }

    res = await fetch(\`\${baseUrl}/images/generations\`, {
      method: "POST",
      headers: {
        ...headers,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(220_000),
    });
  }

  const rawText = await res.text();
  let body = null;
  try {
    body = JSON.parse(rawText);
  } catch {
    body = null;
  }

  if (!res.ok) {
    const errMsg =
      body?.error?.message ||
      body?.message ||
      rawText.slice(0, 400) ||
      \`Image API failed with HTTP \${res.status}\`;
    throw new Error(\`Image generation failed (HTTP \${res.status}): \${errMsg}\`);
  }

  const firstItem = Array.isArray(body?.data) ? body.data[0] : null;
  if (!firstItem) {
    throw new Error("Image API returned an empty data array.");
  }

  const b64 = await extractBase64FromImageItem(firstItem, headers);
  const isActualGif = isGif || b64.startsWith("R0lGOD");
  const ext = isActualGif ? "gif" : "png";
  const mimeType = isActualGif ? "image/gif" : "image/png";

  const codexHome = (process.env.CODEX_HOME || "").trim() || join(homedir(), ".codex");
  const outDir = join(codexHome, "generated_images");
  mkdirSync(outDir, { recursive: true });

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const suffix = randomBytes(4).toString("hex");
  const fileName = \`img-\${stamp}-\${suffix}.\${ext}\`;
  const savedPath = join(outDir, fileName);
  const tmpPath = \`\${savedPath}.tmp\`;
  writeFileSync(tmpPath, Buffer.from(b64, "base64"));
  renameSync(tmpPath, savedPath);

  const outputHint = [
    \`Generated images are saved to \${savedPath} by default.\`,
    "If you need to use a generated image at another path, copy it and leave the original in place unless the user explicitly asks you to delete it.",
    "The generated image is already displayed to the user once passed to generatedImage(...). There is no need to render it in the final response as a Markdown image or file link.",
  ].join("\\n");

  return {
    ok: true,
    path: savedPath,
    mime_type: mimeType,
    model_used: model,
    revised_prompt: typeof firstItem.revised_prompt === "string" ? firstItem.revised_prompt : undefined,
    image_url: \`data:\${mimeType};base64,\${b64}\`,
    output_hint: outputHint,
  };
}

function writeMessage(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

async function handleRpcMessage(req) {
  if (!req || typeof req !== "object") return;
  const { id, method, params } = req;

  if (method === "initialize") {
    writeMessage({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: params?.protocolVersion || "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      },
    });
    return;
  }

  if (method === "ping") {
    writeMessage({ jsonrpc: "2.0", id, result: {} });
    return;
  }

  if (method === "tools/list") {
    writeMessage({
      jsonrpc: "2.0",
      id,
      result: {
        tools: [
          {
            name: "imagegen",
            description: TOOL_DESCRIPTION,
            annotations: {
              readOnlyHint: true,
              destructiveHint: false,
              openWorldHint: false,
            },
            inputSchema: TOOL_SCHEMA,
          },
        ],
      },
    });
    return;
  }

  if (method === "tools/call") {
    if (params?.name !== "imagegen") {
      writeMessage({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: \`Unknown tool: \${params?.name}\` },
      });
      return;
    }
    try {
      const outcome = await runImagegen(params?.arguments || {});
      writeMessage({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(outcome) }],
          isError: false,
        },
      });
    } catch (err) {
      writeMessage({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: String(err?.message || err) }],
          isError: true,
        },
      });
    }
    return;
  }

  if (id !== undefined && id !== null) {
    writeMessage({ jsonrpc: "2.0", id, result: {} });
  }
}

const rl = createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return;
  }
  void handleRpcMessage(parsed);
});
`;
}
