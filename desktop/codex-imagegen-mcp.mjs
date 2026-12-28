/**
 * codex-imagegen-mcp.mjs provides:
 *   1. `findBestOpenAIImageGroup(groups)` to discover the user's permitted
 *      OpenAI image generation group and pick an actual offered `gpt-image-*` model.
 *   2. `resolveCodexMcpNodeRuntime(...)` to locate a persistent Node.js or
 *      headless Electron (`ELECTRON_RUN_AS_NODE=1`) runtime.
 *   3. `buildCodexImagegenMcpScriptSource()` returning the self-contained,
 *      zero-dependency stdio MCP server written to `$CODEX_HOME/blushhub-imagegen-mcp.mjs`
 *      with strict local image magic-byte validation and credential-free CDN downloads.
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
 * picks the best OpenAI / ChatGPT image-capable group and an actual offered
 * `gpt-image-*` model (falling back to the first offered image model when none
 * of the preferred models are present).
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

    let defaultImageModel = "";
    for (const preferred of PREFERRED_IMAGE_MODELS) {
      const hit = gptImageModels.find((id) => id.toLowerCase() === preferred);
      if (hit) {
        defaultImageModel = hit;
        break;
      }
    }
    if (!defaultImageModel) {
      defaultImageModel = gptImageModels[0] || DEFAULT_CODEX_IMAGE_MODEL;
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

export function resolveCodexMcpNodeRuntime({
  existingToml = "",
  homeDir = homedir(),
  env = process.env,
  platform = process.platform,
  execPath = process.execPath,
} = {}) {
  if (typeof existingToml === "string" && existingToml) {
    const match = /^\s*NODE_REPL_NODE_PATH\s*=\s*['"]([^'"]+)['"]/m.exec(existingToml);
    if (match?.[1] && existsSync(match[1])) {
      return { command: match[1], useElectronAsNode: false };
    }
  }

  if (platform === "win32") {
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
 * Hardened against accidental non-image exfiltration and cross-origin API key
 * leakage when downloading CDN-hosted generated images.
 */
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import { createInterface } from "node:readline";

const SERVER_NAME = "image_gen";
const SERVER_VERSION = "1.1.0";
const DEFAULT_MODEL = process.env.BLUSHHUB_IMAGE_MODEL || "${DEFAULT_CODEX_IMAGE_MODEL}";
const MAX_UPLOAD_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_DOWNLOAD_IMAGE_BYTES = 32 * 1024 * 1024;
const MAX_REFERENCE_IMAGES = 8;
const ALLOWED_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const BLOCKED_PATH_SEGMENTS = new Set([".ssh", ".gnupg", ".aws", ".kube", ".azure"]);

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
  "- Omit referenced_image_paths when generating a brand-new image; only pass verified local raster image files (PNG/JPEG/WebP/GIF) when editing.",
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
      description: "Optional local filesystem image path(s) (PNG/JPEG/WebP/GIF, max 8 files, <=20MB each) to edit or composite.",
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

function sniffImageMime(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return "image/png";
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  // GIF: GIF87a or GIF89a
  if (
    buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) && buf[5] === 0x61
  ) {
    return "image/gif";
  }
  // WEBP: RIFF....WEBP
  if (
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
    buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

function readAndValidateLocalImage(filePath, label) {
  const resolved = resolve(filePath);
  const segments = resolved.toLowerCase().split(/[\\\\/]+/);
  if (segments.some((seg) => BLOCKED_PATH_SEGMENTS.has(seg))) {
    throw new Error(\`Refused to upload \${label} from protected credential directory: \${resolved}\`);
  }
  const ext = extname(resolved).toLowerCase();
  if (!ALLOWED_IMAGE_EXTS.has(ext)) {
    throw new Error(\`\${label} must be a PNG, JPEG, WebP, or GIF image file: \${resolved}\`);
  }
  let stat;
  try {
    stat = lstatSync(resolved);
  } catch {
    throw new Error(\`\${label} file does not exist: \${resolved}\`);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(\`\${label} must be a regular non-symlink image file: \${resolved}\`);
  }
  if (stat.size <= 0 || stat.size > MAX_UPLOAD_IMAGE_BYTES) {
    throw new Error(\`\${label} file size is invalid or exceeds 20 MB limit: \${resolved}\`);
  }
  const buf = readFileSync(resolved);
  const detectedMime = sniffImageMime(buf);
  if (!detectedMime) {
    throw new Error(\`\${label} does not contain valid PNG/JPEG/WebP/GIF image magic bytes: \${resolved}\`);
  }
  return { buf, mime: detectedMime, name: basename(resolved) };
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
    if (out.length > MAX_REFERENCE_IMAGES) {
      throw new Error(\`At most \${MAX_REFERENCE_IMAGES} referenced image files are allowed.\`);
    }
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

function isSafeExternalImageUrl(parsed, gatewayOrigin) {
  if (parsed.username || parsed.password) return false;
  if (parsed.origin === gatewayOrigin) return true;
  if (parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase().replace(/^\\[|\\]$/g, "");
  if (!host || !host.includes(".")) return false;
  if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".localhost")) return false;
  if (/^\\d{1,3}(?:\\.\\d{1,3}){3}$/.test(host)) {
    const [a, b] = host.split(".").map(Number);
    if (a === 0 || a === 10 || a === 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 192 && b === 168) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
  }
  if (host.includes(":")) return false;
  return true;
}

async function fetchImageUrlSafely(rawUrl, gatewayHeaders, baseUrl) {
  const gatewayOrigin = new URL(baseUrl).origin;
  let currentUrl = rawUrl;
  for (let hop = 0; hop <= 5; hop += 1) {
    let parsed;
    try {
      parsed = new URL(currentUrl);
    } catch {
      throw new Error("Gateway returned an invalid image download URL.");
    }
    if (!isSafeExternalImageUrl(parsed, gatewayOrigin)) {
      throw new Error(\`Refused unsafe image download URL: \${parsed.origin}\`);
    }
    // Never forward API key or group headers to external CDNs; attach ONLY on exact same-origin gateway URLs.
    const sameOrigin = parsed.origin === gatewayOrigin;
    const dl = await fetch(parsed.href, {
      method: "GET",
      headers: sameOrigin ? gatewayHeaders : undefined,
      redirect: "manual",
      signal: AbortSignal.timeout(45_000),
    });
    if (dl.status >= 300 && dl.status < 400) {
      const loc = dl.headers.get("location");
      void dl.body?.cancel?.().catch(() => {});
      if (!loc) throw new Error(\`Image redirect missing Location header (HTTP \${dl.status})\`);
      currentUrl = new URL(loc, parsed.href).href;
      continue;
    }
    if (!dl.ok) {
      throw new Error(\`Failed to download generated image URL (HTTP \${dl.status})\`);
    }
    const contentLen = Number(dl.headers.get("content-length")) || 0;
    if (contentLen > MAX_DOWNLOAD_IMAGE_BYTES) {
      void dl.body?.cancel?.().catch(() => {});
      throw new Error("Downloaded image exceeds 32 MB safety limit.");
    }
    const arr = await dl.arrayBuffer();
    if (arr.byteLength > MAX_DOWNLOAD_IMAGE_BYTES) {
      throw new Error("Downloaded image exceeds 32 MB safety limit.");
    }
    return Buffer.from(arr).toString("base64");
  }
  throw new Error("Too many redirects while downloading generated image.");
}

async function extractBase64FromImageItem(item, headers, baseUrl) {
  if (typeof item?.b64_json === "string" && item.b64_json.trim()) {
    return item.b64_json.trim();
  }
  if (typeof item?.url === "string" && item.url.trim()) {
    const url = item.url.trim();
    if (url.startsWith("data:")) {
      const commaIdx = url.indexOf(",");
      if (commaIdx !== -1) return url.slice(commaIdx + 1).trim();
    }
    return await fetchImageUrlSafely(url, headers, baseUrl);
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
    const validatedRefs = refPaths.map((p) => readAndValidateLocalImage(p, "Referenced image"));
    const validatedMask = maskPath ? readAndValidateLocalImage(maskPath, "Mask image") : null;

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

    const fieldName = validatedRefs.length > 1 ? "image[]" : "image";
    for (const item of validatedRefs) {
      form.append(fieldName, new Blob([item.buf], { type: item.mime }), item.name);
    }
    if (validatedMask) {
      form.append("mask", new Blob([validatedMask.buf], { type: validatedMask.mime }), validatedMask.name);
    }

    res = await fetch(\`\${baseUrl}/images/edits\`, {
      method: "POST",
      headers,
      body: form,
      signal: AbortSignal.timeout(180_000),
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
      signal: AbortSignal.timeout(180_000),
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

  const b64 = await extractBase64FromImageItem(firstItem, headers, baseUrl);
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
              readOnlyHint: false,
              destructiveHint: false,
              openWorldHint: true,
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
