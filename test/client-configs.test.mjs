import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createBackupSnapshot, fileExists, restoreLatestBackup } from "../desktop/app-file.mjs";
import {
  buildClaudeDesktopModelsResponse,
  buildClaudeDesktopProxyRoutes,
  createClaudeDesktopProxy,
  isClaudeSafeModelId,
  resolveClaudeDesktopUpstreamModel,
} from "../desktop/claude-desktop-proxy.mjs";
import {
  BLUSHHUB_CLAUDE_DESKTOP_PROFILE_ID,
  CODEX_IMAGEGEN_MCP_FILENAME,
  CODEX_MODEL_CATALOG_FILENAME,
  buildAntigravityGatewayConfigJson,
  buildClaudeSettingsJson,
  buildCodexConfigToml,
  buildCodexModelCatalogJson,
  clearAntigravityGatewayConfigJson,
  createClientConfigManager,
  hasCodexChatGptLogin,
  resolveClaudeDesktopEffectiveMode,
} from "../desktop/client-configs.mjs";
import { findBestOpenAIImageGroup } from "../desktop/codex-imagegen-mcp.mjs";
import { createServer } from "node:http";
import { spawn } from "node:child_process";

// ============================================================================
// 1. Codex: [model_providers.custom], dynamic requires_openai_auth, catalog
// ============================================================================

test("buildCodexConfigToml writes [model_providers.custom], cleans legacy tables, supports all slots, and preserves user tables", () => {
  const existing = [
    'model_provider = "blushapi"',
    'model = "gpt-4o"',
    'personality = "pragmatic"',
    "",
    "[model_providers.blushapi]",
    'base_url = "https://old.example/v1"',
    "",
    "[agents]",
    'default_subagent_model = "old-subagent"',
    "max_threads = 4",
    "",
    "[features]",
    "shell_snapshot = true",
    "",
    "[mcp_servers.filesystem]",
    'command = "npx"',
    "",
    '[projects."C:/work/demo"]',
    'trust_level = "trusted"',
    "",
  ].join("\n");

  const next = buildCodexConfigToml({
    existingToml: existing,
    origin: "https://blushapi.com",
    apiKey: "sk-codex-inline-bearer",
    modelId: "gpt-5.4",
    reviewModelId: "gpt-5.4-mini",
    reasoningEffort: "high",
    planModeReasoningEffort: "xhigh",
    subagentModelId: "gpt-5.4-codex",
    hasChatGptLogin: true,
    groupHeader: { name: "X-Blush-Group-Id", value: "24" },
  });

  assert.match(next, /model_provider = "custom"/);
  assert.match(next, /model = "gpt-5\.4"/);
  assert.match(next, /review_model = "gpt-5\.4-mini"/);
  assert.match(next, /model_reasoning_effort = "high"/);
  assert.match(next, /plan_mode_reasoning_effort = "xhigh"/);
  assert.match(next, new RegExp(`model_catalog_json = "${CODEX_MODEL_CATALOG_FILENAME}"`));
  assert.match(next, /personality = "pragmatic"/);
  assert.match(next, /\[model_providers\.custom\]/);
  assert.match(next, /base_url = "https:\/\/blushapi\.com\/v1"/);
  assert.match(next, /wire_api = "responses"/);
  assert.match(next, /experimental_bearer_token = "sk-codex-inline-bearer"/);
  assert.match(next, /requires_openai_auth = true/);
  assert.match(next, /http_headers = \{ "X-Blush-Group-Id" = "24" \}/);
  assert.match(next, /\[agents\]\ndefault_subagent_model = "gpt-5\.4-codex"\nmax_threads = 4/);
  assert.match(next, /\[features\]/);
  assert.match(next, /\[mcp_servers\.filesystem\]/);
  assert.match(next, /\[projects\."C:\/work\/demo"\]/);
  assert.ok(!next.includes("[model_providers.blushapi]"));
  assert.ok(!next.includes("https://old.example/v1"));

  // Without ChatGPT login on disk, requires_openai_auth must be false and deprecated disable_response_storage omitted
  const noLoginToml = buildCodexConfigToml({
    existingToml:
      'disable_response_storage = true\ndeveloper_instructions = "Follow repo style."\n' +
      existing +
      '\n[shell_environment_policy.set]\nCUSTOM_VAR = "keep"\n',
    origin: "https://blushapi.com",
    apiKey: "sk-codex-inline-bearer",
    imageApiKey: "sk-codex-image-dedicated",
    defaultImageModel: "gpt-image-2.6-sunburst",
    imagegenMcpScriptPath: "C:/Users/demo/.codex/blushhub-imagegen-mcp.mjs",
    mcpNodeCommand: "C:/Program Files/nodejs/node.exe",
    codexHomeDir: "C:/Users/demo/.codex",
    modelId: "gpt-5.4",
    hasChatGptLogin: false,
  });
  assert.match(noLoginToml, /requires_openai_auth = false/);
  assert.ok(!noLoginToml.includes("disable_response_storage"));
  assert.ok(!noLoginToml.includes("default_subagent_model"));
  assert.match(noLoginToml, /max_threads = 4/);
  assert.match(noLoginToml, /developer_instructions = "Follow repo style\.\\n\\n<blushhub-codex-capabilities>/);
  assert.match(noLoginToml, /\[shell_environment_policy\.set\]/);
  assert.match(noLoginToml, /OPENAI_API_KEY = "sk-codex-image-dedicated"/);
  assert.match(noLoginToml, /CUSTOM_VAR = "keep"/);
  assert.match(noLoginToml, /\[mcp_servers\.image_gen\]/);
  assert.ok(!noLoginToml.includes('default_tools_approval_mode = "approve"'));
  assert.ok(!noLoginToml.includes('type = "stdio"'));
});

test("findBestOpenAIImageGroup and generated blushhub-imagegen-mcp.mjs execute generate & edit end-to-end", async () => {
  const picked = findBestOpenAIImageGroup([
    { id: 8, name: "ChatGPT", displayBrand: "OpenAI", models: [{ id: "gpt-6-astra" }] },
    { id: 46, name: "Google Image", displayBrand: "Google", models: [{ id: "nano-banana-3" }] },
    {
      id: 25,
      name: "ChatGPT-Image",
      displayBrand: "OpenAI",
      models: [{ id: "gpt-image-2.5-flare" }, { id: "gpt-image-2.6-sunburst" }],
    },
  ]);
  assert.ok(picked);
  assert.equal(picked.groupId, 25);
  assert.equal(picked.defaultImageModel, "gpt-image-2.6-sunburst");

  const sandbox = await mkdtemp(join(tmpdir(), "blushhub-codex-mcp-test-"));
  const homeDir = join(sandbox, "home");
  const codexDir = join(homeDir, ".codex");
  await mkdir(codexDir, { recursive: true });

  const samplePngB64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const refImgPath = join(sandbox, "ref.png");
  await writeFile(refImgPath, Buffer.from(samplePngB64, "base64"));

  const seenRequests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const buf = Buffer.concat(chunks);
      seenRequests.push({
        url: req.url,
        contentType: req.headers["content-type"] || "",
        auth: req.headers.authorization || "",
        groupHeader: req.headers["x-blush-group-id"] || "",
        rawBody: buf.toString("latin1"),
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ created: 1, data: [{ b64_json: samplePngB64, revised_prompt: "ok" }] }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;

  try {
    const manager = createClientConfigManager({
      homeDir,
      backupRoot: join(sandbox, "backups"),
    });
    const imported = await manager.importConfig("codex", {
      origin: `http://127.0.0.1:${port}`,
      apiKey: "sk-chat",
      imageApiKey: "sk-image",
      imageGroupHeader: { name: "X-Blush-Group-Id", value: "25" },
      defaultImageModel: "gpt-image-2.6-sunburst",
      groupId: 8,
      groupName: "ChatGPT",
      modelId: "gpt-6-astra",
    });
    assert.equal(imported.ok, true);
    assert.equal(await fileExists(manager.paths.codex.imagegenMcpScript), true);

    let child = null;
    try {
      // Spawn the actual generated MCP server and run initialize -> tools/list -> generate -> edit
      child = spawn(process.execPath, [manager.paths.codex.imagegenMcpScript], {
        env: {
          ...process.env,
          OPENAI_API_KEY: "sk-image",
          OPENAI_BASE_URL: `http://127.0.0.1:${port}/v1`,
          BLUSHHUB_IMAGE_MODEL: "gpt-image-2.6-sunburst",
          BLUSHHUB_GROUP_HEADER_NAME: "X-Blush-Group-Id",
          BLUSHHUB_GROUP_HEADER_VALUE: "25",
          CODEX_HOME: codexDir,
        },
        stdio: ["pipe", "pipe", "pipe"],
      });

      const responses = new Map();
      let stdoutBuf = "";
      child.stdout.on("data", (chunk) => {
        stdoutBuf += chunk.toString("utf8");
        let nl;
        while ((nl = stdoutBuf.indexOf("\n")) !== -1) {
          const line = stdoutBuf.slice(0, nl).trim();
          stdoutBuf = stdoutBuf.slice(nl + 1);
          if (line) {
            const msg = JSON.parse(line);
            if (msg.id !== undefined) responses.set(msg.id, msg);
          }
        }
      });

      const rpc = async (id, method, params = {}) => {
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
        for (let i = 0; i < 100; i++) {
          if (responses.has(id)) return responses.get(id);
          await new Promise((r) => setTimeout(r, 20));
        }
        throw new Error(`RPC timeout for ${method}`);
      };

      const initRes = await rpc(1, "initialize", { protocolVersion: "2024-11-05" });
      assert.equal(initRes.result.serverInfo.name, "image_gen");

      const listRes = await rpc(2, "tools/list");
      assert.equal(listRes.result.tools[0].name, "imagegen");
      assert.equal(listRes.result.tools[0].annotations.readOnlyHint, false);
      assert.equal(listRes.result.tools[0].annotations.openWorldHint, true);

      const genRes = await rpc(3, "tools/call", {
        name: "imagegen",
        arguments: { prompt: "4K sci-fi game poster", transparent_background: true, model: "gpt-image-2" },
      });
      assert.equal(genRes.result.isError, false);
      const genPayload = JSON.parse(genRes.result.content[0].text);
      assert.equal(genPayload.ok, true);
      assert.equal(genPayload.model_used, "gpt-image-2.6-sunburst");
      assert.equal(await fileExists(genPayload.path), true);
      assert.ok(genPayload.image_url.startsWith("data:image/png;base64,"));

      const editRes = await rpc(4, "tools/call", {
        name: "imagegen",
        arguments: { prompt: "Add neon title", referenced_image_paths: [refImgPath] },
      });
      assert.equal(editRes.result.isError, false);
      const editPayload = JSON.parse(editRes.result.content[0].text);
      assert.equal(await fileExists(editPayload.path), true);

      // Non-image text disguised as .png MUST be rejected by magic-byte check!
      const fakePngPath = join(sandbox, "secret.png");
      await writeFile(fakePngPath, "OPENAI_API_KEY=sk-secret-not-a-png", "utf8");
      const badEditRes = await rpc(5, "tools/call", {
        name: "imagegen",
        arguments: { prompt: "Edit", referenced_image_paths: [fakePngPath] },
      });
      assert.equal(badEditRes.result.isError, true);
      assert.match(badEditRes.result.content[0].text, /magic bytes|image/i);
    } finally {
      child?.kill();
    }

    assert.equal(seenRequests.length, 2);
    assert.equal(seenRequests[0].url, "/v1/images/generations");
    assert.equal(seenRequests[0].auth, "Bearer sk-image");
    assert.equal(seenRequests[0].groupHeader, "25");
    assert.equal(JSON.parse(seenRequests[0].rawBody).model, "gpt-image-2.6-sunburst");
    assert.equal(JSON.parse(seenRequests[0].rawBody).background, "transparent");

    assert.equal(seenRequests[1].url, "/v1/images/edits");
    assert.match(seenRequests[1].contentType, /^multipart\/form-data;/);
    assert.match(seenRequests[1].rawBody, /gpt-image-2\.6-sunburst/);
  } finally {
    server.closeAllConnections();
    server.close();
    await rm(sandbox, { recursive: true, force: true });
  }
});

test("buildCodexModelCatalogJson mirrors local models_cache.json and fills parser-safe defaults for custom models", () => {
  const modelsCache = JSON.stringify({
    models: [
      {
        slug: "gpt-5.4",
        display_name: "GPT-5.4",
        description: "Cached GPT-5.4",
        shell_type: "unified_exec",
        apply_patch_tool_type: "freeform",
        context_window: 400000,
        visibility: "hide",
        base_instructions: "Cached instructions",
        supports_reasoning_summaries: true,
        supports_parallel_tool_calls: true,
        supported_reasoning_levels: [{ effort: "high", description: "High" }],
        default_reasoning_level: "high",
      },
    ],
  });

  const raw = buildCodexModelCatalogJson({
    models: ["gpt-5.4", { id: "deepseek-v4", displayName: "DeepSeek V4" }, "gpt-5.4"],
    existingModelsCacheRaw: modelsCache,
    defaultReasoningLevel: "high",
  });

  const doc = JSON.parse(raw);
  assert.equal(doc.models.length, 2);

  // Mirrored entry keeps cached context_window/base_instructions and forces visibility="list"
  const gpt = doc.models[0];
  assert.equal(gpt.slug, "gpt-5.4");
  assert.equal(gpt.visibility, "list");
  assert.equal(gpt.context_window, 400000);
  assert.equal(gpt.base_instructions, "Cached instructions");

  // Unknown model uses parser-safe unified_exec + freeform + supported_reasoning_levels template
  const custom = doc.models[1];
  assert.equal(custom.slug, "deepseek-v4");
  assert.equal(custom.display_name, "DeepSeek V4");
  assert.equal(custom.shell_type, "unified_exec");
  assert.equal(custom.apply_patch_tool_type, "freeform");
  assert.equal(custom.supports_reasoning_summaries, true);
  assert.equal(custom.supports_parallel_tool_calls, true);
  assert.equal(custom.default_reasoning_level, "high");
  assert.deepEqual(
    custom.supported_reasoning_levels.map((l) => l.effort),
    ["low", "medium", "high", "xhigh"],
  );
  assert.equal(hasCodexChatGptLogin('{"tokens":{"access_token":"abc"}}'), true);
  assert.equal(hasCodexChatGptLogin('{"OPENAI_API_KEY":"sk-only"}'), false);
});

// ============================================================================
// 2. Claude Code: full slots + conflict/residue cleanup + preserve user fields
// ============================================================================

test("buildClaudeSettingsJson writes all slots, preserves hooks/plugins/permissions/statusLine, and cleans stale env vars", () => {
  const existing = JSON.stringify({
    permissions: { allow: ["Read(*)"] },
    hooks: { PreToolUse: [{ matcher: "Bash" }] },
    enabledPlugins: { "superpowers@local": true },
    statusLine: { type: "command", command: "echo ok" },
    mcpServers: { docs: { command: "npx" } },
    env: {
      ANTHROPIC_API_KEY: "sk-conflict-old",
      ANTHROPIC_CUSTOM_HEADERS: "X-Old-Header: stale",
      ANTHROPIC_DEFAULT_FABLE_MODEL: "claude-fable-old",
      ANTHROPIC_DEFAULT_FABLE_MODEL_NAME: "Old Fable",
      ANTHROPIC_DEFAULT_FABLE_MODEL_DESCRIPTION: "Old Desc",
      CLAUDE_CODE_SUBAGENT_MODEL: "old-subagent",
      MY_CUSTOM_FLAG: "1",
    },
  });

  // Case A: Full slots configured (including custom display names)
  const fullJson = buildClaudeSettingsJson({
    existingJson: existing,
    origin: "https://blushapi.com",
    apiKey: "sk-dedicated-key",
    modelId: "claude-sonnet-4-6",
    sonnetModelId: "claude-sonnet-4-6",
    opusModelId: "claude-opus-4-6",
    fableModelId: "claude-fable-5-1",
    haikuModelId: "claude-haiku-4-5-20251001",
    sonnetModelName: "My Custom Sonnet",
    opusModelName: "My Custom Opus",
    fableModelName: "My Custom Fable",
    haikuModelName: "My Custom Haiku",
    subagentModelId: "claude-haiku-4-5-20251001",
    groupHeader: null,
    useAntigravityRoute: true,
  });

  const full = JSON.parse(fullJson);
  assert.equal(full.model, "claude-sonnet-4-6");
  assert.deepEqual(full.permissions, { allow: ["Read(*)"] });
  assert.deepEqual(full.hooks, { PreToolUse: [{ matcher: "Bash" }] });
  assert.deepEqual(full.enabledPlugins, { "superpowers@local": true });
  assert.deepEqual(full.statusLine, { type: "command", command: "echo ok" });
  assert.deepEqual(full.mcpServers, { docs: { command: "npx" } });
  assert.equal(full.env.MY_CUSTOM_FLAG, "1");
  assert.equal(full.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(full.env.ANTHROPIC_CUSTOM_HEADERS, undefined);
  assert.equal(full.env.ANTHROPIC_BASE_URL, "https://blushapi.com/antigravity");
  assert.equal(full.env.ANTHROPIC_AUTH_TOKEN, "sk-dedicated-key");
  assert.equal(full.env.ANTHROPIC_MODEL, "claude-sonnet-4-6");
  assert.equal(full.env.ANTHROPIC_DEFAULT_SONNET_MODEL, "claude-sonnet-4-6");
  assert.equal(full.env.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME, "My Custom Sonnet");
  assert.equal(full.env.ANTHROPIC_DEFAULT_OPUS_MODEL, "claude-opus-4-6");
  assert.equal(full.env.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME, "My Custom Opus");
  assert.equal(full.env.ANTHROPIC_DEFAULT_FABLE_MODEL, "claude-fable-5-1");
  assert.equal(full.env.ANTHROPIC_DEFAULT_FABLE_MODEL_NAME, "My Custom Fable");
  assert.equal(full.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, "claude-haiku-4-5-20251001");
  assert.equal(full.env.ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME, "My Custom Haiku");
  assert.equal(full.env.ANTHROPIC_SMALL_FAST_MODEL, "claude-haiku-4-5-20251001");
  assert.equal(full.env.CLAUDE_CODE_SUBAGENT_MODEL, "claude-haiku-4-5-20251001");

  // Case B: Fable & Subagent omitted, custom names omitted -> default names & residual keys stripped
  const strippedJson = buildClaudeSettingsJson({
    existingJson: fullJson,
    origin: "https://blushapi.com",
    apiKey: "sk-dedicated-key",
    modelId: "claude-sonnet-4-6",
    fableModelId: "",
    subagentModelId: "",
    useAntigravityRoute: false,
  });
  const stripped = JSON.parse(strippedJson);
  assert.equal(stripped.env.ANTHROPIC_BASE_URL, "https://blushapi.com");
  assert.equal(stripped.env.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME, "BlushAPI · claude-sonnet-4-6");
  assert.equal(stripped.env.ANTHROPIC_DEFAULT_FABLE_MODEL, undefined);
  assert.equal(stripped.env.ANTHROPIC_DEFAULT_FABLE_MODEL_NAME, undefined);
  assert.equal(stripped.env.ANTHROPIC_DEFAULT_FABLE_MODEL_DESCRIPTION, undefined);
  assert.equal(stripped.env.CLAUDE_CODE_SUBAGENT_MODEL, undefined);
});

// ============================================================================
// 3. Claude Desktop: Direct vs Proxy auto-adaptation + live SSE proxy test
// ============================================================================

test("Claude Desktop model validation, route mapping, and live loopback proxy (models + SSE messages)", async () => {
  assert.equal(isClaudeSafeModelId("claude-sonnet-4-6"), true);
  assert.equal(isClaudeSafeModelId("anthropic/claude-opus-4-6"), true);
  assert.equal(isClaudeSafeModelId("claude-fable-5"), true);
  assert.equal(isClaudeSafeModelId("claude-sonnet-4-6[1m]"), false);
  assert.equal(isClaudeSafeModelId("deepseek-flash"), false);
  assert.equal(isClaudeSafeModelId("claude-sonnet-"), false);

  const autoDirect = resolveClaudeDesktopEffectiveMode({
    mode: "auto",
    sonnetModelId: "claude-sonnet-4-6",
    opusModelId: "claude-opus-4-6",
  });
  assert.equal(autoDirect.ok, true);
  assert.equal(autoDirect.effectiveMode, "direct");

  const autoProxy = resolveClaudeDesktopEffectiveMode({
    mode: "auto",
    sonnetModelId: "deepseek-flash",
    opusModelId: "claude-opus-4-6",
  });
  assert.equal(autoProxy.ok, true);
  assert.equal(autoProxy.effectiveMode, "proxy");

  const forcedDirectBad = resolveClaudeDesktopEffectiveMode({
    mode: "direct",
    sonnetModelId: "deepseek-flash",
  });
  assert.equal(forcedDirectBad.ok, false);

  const routes = buildClaudeDesktopProxyRoutes({
    sonnetModelId: "deepseek-flash",
    opusModelId: "gpt-5.4",
    fableModelId: "qwen3-max",
    haikuModelId: "deepseek-chat",
    groupName: "DeepSeek Group",
  });
  assert.deepEqual(
    routes.map((r) => [r.routeId, r.upstreamModel, r.labelOverride]),
    [
      ["claude-sonnet-5", "deepseek-flash", "deepseek-flash"],
      ["claude-opus-5", "gpt-5.4", "gpt-5.4"],
      ["claude-fable-5", "qwen3-max", "qwen3-max"],
      ["claude-haiku-5-5", "deepseek-chat", "deepseek-chat"],
    ],
  );

  // Dated Claude Haiku subagent call falls back to haiku route
  const subagentResolved = resolveClaudeDesktopUpstreamModel("claude-haiku-4-5-20251001", routes);
  assert.equal(subagentResolved.ok, true);
  assert.equal(subagentResolved.upstreamModel, "deepseek-chat");

  const modelsList = buildClaudeDesktopModelsResponse(routes);
  assert.equal(modelsList.data.length, 4);
  assert.equal(modelsList.data[0].supports1m, true);
  assert.match(modelsList.data[0].description, /deepseek-flash/);

  // Live loopback HTTP proxy test with SSE stream passthrough
  const sandbox = await mkdtemp(join(tmpdir(), "blushhub-cd-proxy-test-"));
  let capturedUpstream = null;
  const proxy = createClaudeDesktopProxy({
    stateFilePath: join(sandbox, "proxy.json"),
    fetcher: async (url, init) => {
      capturedUpstream = {
        url: String(url),
        headers: init.headers,
        body: JSON.parse(init.body),
      };
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('event: message_start\ndata: {"type":"message_start"}\n\n'));
          controller.enqueue(encoder.encode('event: content_block_delta\ndata: {"delta":{"text":"hello"}}\n\n'));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "Content-Type": "text/event-stream; charset=utf-8" },
      });
    },
  });

  try {
    const started = await proxy.configureAndStart({
      origin: "https://blushapi.com",
      apiKey: "sk-upstream-blush",
      groupHeader: { name: "X-Blush-Group-Id", value: "42" },
      groupName: "DeepSeek Group",
      routes,
      preferredPort: 0,
    });
    assert.equal(started.ok, true);
    assert.match(started.listenUrl, /^http:\/\/127\.0\.0\.1:\d+\/claude-desktop$/);

    // 1. Unauthorized request rejected with 401
    const unauthRes = await fetch(`${started.listenUrl}/v1/models`);
    assert.equal(unauthRes.status, 401);

    // 2. Authorized GET /claude-desktop/v1/models
    const modelsRes = await fetch(`${started.listenUrl}/v1/models`, {
      headers: { Authorization: `Bearer ${started.gatewayToken}` },
    });
    assert.equal(modelsRes.status, 200);
    const modelsBody = await modelsRes.json();
    assert.equal(modelsBody.data[0].id, "claude-sonnet-5");
    assert.equal(modelsBody.data[0].supports1m, true);

    // 3. Authorized POST /claude-desktop/v1/messages rewrites model & streams SSE
    const msgRes = await fetch(`${started.listenUrl}/v1/messages`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${started.gatewayToken}`,
        "Content-Type": "application/json",
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: "claude-sonnet-5[1m]",
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    assert.equal(msgRes.status, 200);
    const sseText = await msgRes.text();
    assert.match(sseText, /event: message_start/);
    assert.match(sseText, /"text":"hello"/);

    assert.equal(capturedUpstream.url, "https://blushapi.com/v1/messages");
    assert.equal(capturedUpstream.body.model, "deepseek-flash");
    assert.equal(capturedUpstream.headers.Authorization, "Bearer sk-upstream-blush");
    assert.equal(capturedUpstream.headers["X-Blush-Group-Id"], "42");
  } finally {
    await proxy.close();
    await rm(sandbox, { recursive: true, force: true });
  }
});

// ============================================================================
// 4. Antigravity: Native Enterprise Gateway (genai vs openai + Gemini 4 variants)
// ============================================================================

test("buildAntigravityGatewayConfigJson writes native Enterprise Gateway, supports genai/openai, Gemini 4 effort variants, and clean restore", () => {
  const existing = JSON.stringify({
    plugins: { "chrome-devtools": { enabled: true } },
    sidecars: { local: { port: 9000 } },
    userSettings: { telemetry: false },
  });

  // 1. genai protocol with Gemini 4 Neon & Argon
  const genaiRaw = buildAntigravityGatewayConfigJson({
    existingJson: existing,
    origin: "https://blushapi.com/v1beta/",
    apiKey: "sk-agy-genai",
    wireProtocol: "genai",
    modelId: "gemini-4-neon",
    selectedModels: ["gemini-4-neon", "gemini-4-argon", "gemini-2.5-pro"],
    groupHeader: { name: "X-Blush-Group-Id", value: "36" },
    generateEffortVariants: true,
  });

  const genai = JSON.parse(genaiRaw);
  assert.deepEqual(genai.plugins, { "chrome-devtools": { enabled: true } });
  assert.deepEqual(genai.sidecars, { local: { port: 9000 } });
  assert.deepEqual(genai.userSettings, { telemetry: false });
  assert.deepEqual(genai.gateway, {
    enabled: true,
    url: "https://blushapi.com",
    apiKey: "sk-agy-genai",
    wireProtocol: "genai",
    customHeaders: {
      "X-Blush-Group-Id": "36",
      "x-goog-api-key": "sk-agy-genai",
    },
  });
  assert.equal(genai.models.defaultModelId, "gemini-4-neon-medium");
  const genaiIds = genai.models.list.map((m) => m.modelId);
  assert.deepEqual(genaiIds, [
    "gemini-4-neon-low",
    "gemini-4-neon-medium",
    "gemini-4-neon-high",
    "gemini-4-neon-xhigh",
    "gemini-4-argon-low",
    "gemini-4-argon-medium",
    "gemini-4-argon-high",
    "gemini-2.5-pro",
  ]);
  assert.equal(genai.models.list[0].supportsImages, true);
  assert.equal(genai.models.list[0].maxTokens, 1_048_576);
  assert.equal(genai.models.list[0].maxOutputTokens, 65_536);

  // 2. openai protocol omits x-goog-api-key and omits supportsImages
  const openaiRaw = buildAntigravityGatewayConfigJson({
    existingJson: genaiRaw,
    origin: "https://blushapi.com/v1",
    apiKey: "sk-agy-openai",
    wireProtocol: "openai",
    modelId: "deepseek-v4",
    selectedModels: ["deepseek-v4", "gemini-4-neon"],
    generateEffortVariants: true,
  });
  const openai = JSON.parse(openaiRaw);
  assert.equal(openai.gateway.wireProtocol, "openai");
  assert.equal(openai.gateway.url, "https://blushapi.com");
  assert.equal(openai.gateway.customHeaders, undefined);
  assert.equal(openai.models.defaultModelId, "deepseek-v4");
  const openaiIds = openai.models.list.map((m) => m.modelId);
  // In openai protocol, gemini-4-neon only gets low/medium/high (no xhigh)
  assert.deepEqual(openaiIds, [
    "deepseek-v4",
    "gemini-4-neon-low",
    "gemini-4-neon-medium",
    "gemini-4-neon-high",
  ]);
  for (const item of openai.models.list) {
    assert.equal(Object.hasOwn(item, "supportsImages"), false);
  }

  // 3. Clear back to official Google Login preserves user fields
  const cleared = JSON.parse(clearAntigravityGatewayConfigJson(openaiRaw));
  assert.equal(cleared.gateway, undefined);
  assert.equal(cleared.models, undefined);
  assert.deepEqual(cleared.plugins, { "chrome-devtools": { enabled: true } });
  assert.deepEqual(cleared.sidecars, { local: { port: 9000 } });
  assert.deepEqual(cleared.userSettings, { telemetry: false });
});

// ============================================================================
// 5. End-to-End createClientConfigManager across all 4 Harnesses + Restore
// ============================================================================

test("createClientConfigManager imports, inspects, and restores all 4 harnesses atomically", async () => {
  const sandbox = await mkdtemp(join(tmpdir(), "blushhub-4harness-test-"));
  const homeDir = join(sandbox, "home");
  const localAppData = join(sandbox, "localappdata");
  const backupRoot = join(sandbox, "backups");

  const proxy = createClaudeDesktopProxy({
    stateFilePath: join(sandbox, "cd-proxy.json"),
  });

  try {
    // Seed Codex auth.json & config.toml (verifying auth.json is NEVER touched)
    await mkdir(join(homeDir, ".codex"), { recursive: true });
    const originalCodexToml = '# user original codex\nmodel = "o3"\n';
    const originalDesktopAuth = '{"auth_mode":"chatgpt","tokens":{"access_token":"chatgpt-desktop-oauth"}}\n';
    await writeFile(join(homeDir, ".codex", "config.toml"), originalCodexToml, "utf8");
    await writeFile(join(homeDir, ".codex", "auth.json"), originalDesktopAuth, "utf8");

    // Seed Antigravity existing config.json
    await mkdir(join(homeDir, ".gemini", "config"), { recursive: true });
    await writeFile(
      join(homeDir, ".gemini", "config", "config.json"),
      JSON.stringify({ plugins: { myPlugin: true }, userSettings: { theme: "dark" } }, null, 2),
      "utf8",
    );

    const manager = createClientConfigManager({
      homeDir,
      env: { LOCALAPPDATA: localAppData },
      platform: "win32",
      backupRoot,
      claudeDesktopProxy: proxy,
    });

    // --- 1. Codex ---
    const codexImport = await manager.importConfig("codex", {
      origin: "https://blushapi.com",
      apiKey: "sk-codex-123456",
      groupId: 24,
      groupName: "Codex Team",
      modelId: "gpt-5.4",
      reviewModelId: "gpt-5.4-mini",
      reasoningEffort: "high",
      catalogModels: ["gpt-5.4", "gpt-5.4-mini"],
    });
    assert.equal(codexImport.ok, true);
    assert.equal(codexImport.status.configured, true);
    assert.equal(codexImport.status.activeModel, "gpt-5.4");
    assert.equal(codexImport.status.catalogModelCount, 2);
    assert.equal(codexImport.status.hasChatGptLogin, true);
    assert.equal(await readFile(manager.paths.codex.authJson, "utf8"), originalDesktopAuth);
    assert.equal(await fileExists(manager.paths.codex.modelCatalogJson), true);
    assert.equal(await fileExists(manager.paths.codex.imagegenMcpScript), true);

    await manager.restoreConfig("codex", "https://blushapi.com");
    assert.equal(await readFile(manager.paths.codex.configToml, "utf8"), originalCodexToml);
    assert.equal(await fileExists(manager.paths.codex.modelCatalogJson), false);
    assert.equal(await fileExists(manager.paths.codex.imagegenMcpScript), false);
    assert.equal(await readFile(manager.paths.codex.authJson, "utf8"), originalDesktopAuth);

    // --- 2. Claude Code ---
    const ccImport = await manager.importConfig("claude-code", {
      origin: "https://blushapi.com",
      apiKey: "sk-claude-123456",
      groupId: 10,
      groupName: "Claude Official",
      modelId: "claude-sonnet-4-6",
      fableModelId: "claude-fable-5-1",
      subagentModelId: "claude-haiku-4-5-20251001",
    });
    assert.equal(ccImport.ok, true);
    assert.equal(ccImport.status.configured, true);
    assert.equal(ccImport.status.fableModel, "claude-fable-5-1");
    assert.equal(ccImport.status.subagentModel, "claude-haiku-4-5-20251001");
    const claudeJson = JSON.parse(await readFile(manager.paths.claudeCode.claudeJson, "utf8"));
    assert.equal(claudeJson.hasCompletedOnboarding, true);

    await manager.restoreConfig("claude-code", "https://blushapi.com");
    assert.equal(await fileExists(manager.paths.claudeCode.settingsJson), false);

    // --- 3. Claude Desktop (Direct -> Proxy -> Official Restore) ---
    await mkdir(join(localAppData, "Claude"), { recursive: true });
    await writeFile(
      join(localAppData, "Claude", "claude_desktop_config.json"),
      JSON.stringify({ deploymentMode: "1p", mcpServers: { keep: { command: "node" } } }),
      "utf8",
    );

    const cdDirect = await manager.importConfig("claude-desktop", {
      origin: "https://blushapi.com",
      apiKey: "sk-cd-direct",
      groupId: 10,
      groupName: "Claude Direct",
      sonnetModelId: "claude-sonnet-4-6",
      opusModelId: "claude-opus-4-6",
      claudeDesktopMode: "auto",
    });
    assert.equal(cdDirect.ok, true);
    assert.equal(cdDirect.effectiveMode, "direct");
    assert.equal(cdDirect.status.configured, true);
    assert.equal(cdDirect.status.mode, "direct");

    const normalCfg = JSON.parse(await readFile(manager.paths.claudeDesktop.normalConfigJson, "utf8"));
    assert.equal(normalCfg.deploymentMode, "3p");
    assert.deepEqual(normalCfg.mcpServers, { keep: { command: "node" } });

    const metaCfg = JSON.parse(await readFile(manager.paths.claudeDesktop.metaJson, "utf8"));
    assert.equal(metaCfg.appliedId, BLUSHHUB_CLAUDE_DESKTOP_PROFILE_ID);

    // Switch to non-Claude model with custom labelOverride -> automatically switches to proxy mode
    const cdProxy = await manager.importConfig("claude-desktop", {
      origin: "https://blushapi.com",
      apiKey: "sk-cd-proxy",
      groupId: 50,
      groupName: "DeepSeek",
      sonnetModelId: "deepseek-flash",
      sonnetLabel: "DeepSeek V4.1 Flash",
      haikuModelId: "deepseek-chat",
      claudeDesktopMode: "auto",
    });
    assert.equal(cdProxy.ok, true);
    assert.equal(cdProxy.effectiveMode, "proxy");
    assert.equal(cdProxy.status.mode, "proxy");
    assert.equal(proxy.getPublicStatus().running, true);

    const proxyProfile = JSON.parse(await readFile(manager.paths.claudeDesktop.profileJson, "utf8"));
    assert.equal(proxyProfile.modelDiscoveryEnabled, true);
    assert.equal(proxyProfile.inferenceModels[0].name, "claude-sonnet-5");
    assert.equal(proxyProfile.inferenceModels[0].labelOverride, "DeepSeek V4.1 Flash");

    // Restore / switch back to official 1p even after multiple imports!
    const cdRestore = await manager.restoreConfig("claude-desktop", "https://blushapi.com");
    assert.equal(cdRestore.ok, true);
    assert.equal(cdRestore.status.configured, false);
    assert.equal(proxy.getPublicStatus().running, false);
    const restoredNormal = JSON.parse(await readFile(manager.paths.claudeDesktop.normalConfigJson, "utf8"));
    assert.equal(restoredNormal.deploymentMode, "1p");
    const restoredMeta = JSON.parse(await readFile(manager.paths.claudeDesktop.metaJson, "utf8"));
    assert.equal(restoredMeta.appliedId, undefined);
    const restoredProfile = JSON.parse(await readFile(manager.paths.claudeDesktop.profileJson, "utf8"));
    assert.equal(restoredProfile.inferenceGatewayApiKey, undefined);

    // --- 4. Antigravity ---
    const agyImport = await manager.importConfig("antigravity", {
      origin: "https://blushapi.com",
      apiKey: "sk-agy-123456",
      groupId: 36,
      groupName: "Gemini Pro",
      wireProtocol: "genai",
      modelId: "gemini-4-neon",
      selectedModels: ["gemini-4-neon", "gemini-2.5-pro"],
    });
    assert.equal(agyImport.ok, true);
    assert.equal(agyImport.status.configured, true);
    assert.equal(agyImport.status.wireProtocol, "genai");
    assert.equal(agyImport.status.activeModel, "gemini-4-neon-medium");

    const agyRestore = await manager.restoreConfig("antigravity", "https://blushapi.com");
    assert.equal(agyRestore.ok, true);
    assert.equal(agyRestore.status.configured, false);
    const restoredAgyDoc = JSON.parse(await readFile(manager.paths.antigravity.configJson, "utf8"));
    assert.equal(restoredAgyDoc.gateway, undefined);
    assert.equal(restoredAgyDoc.models, undefined);
    assert.deepEqual(restoredAgyDoc.plugins, { myPlugin: true });
    assert.deepEqual(restoredAgyDoc.userSettings, { theme: "dark" });
  } finally {
    await proxy.close();
    await rm(sandbox, { recursive: true, force: true });
  }
});

test("official reset clears all four integrations after repeated imports and keeps unrelated edits, login and backups", async (t) => {
  const homeDir = await mkdtemp(join(tmpdir(), "blushhub-official-"));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  const backupRoot = join(homeDir, "backups");
  let forgotten = 0;
  const manager = createClientConfigManager({
    homeDir, env: {}, backupRoot,
    claudeDesktopProxy: {
      forgetConfiguration: async () => { forgotten++; return { ok: true }; },
      stop: async () => ({ ok: true }),
    },
  });
  const { codex, claudeCode, claudeDesktop, antigravity } = manager.paths;
  const login = '{"tokens":{"access_token":"keep-login"}}';
  await mkdir(codex.dir);
  await writeFile(codex.authJson, login);
  await writeFile(codex.configToml, [
    'developer_instructions = "keep my instructions"',
    '[agents]', 'max_threads = 7',
    '[shell_environment_policy.set]', 'KEEP = "yes"',
    '[mcp_servers.other]', 'command = "node"',
  ].join("\n"));
  const settings = { hooks: { Stop: [] }, env: { KEEP: "yes" }, permissions: { allow: [] } };
  await mkdir(claudeCode.dir);
  await writeFile(claudeCode.settingsJson, JSON.stringify(settings));
  const options = {
    origin: "https://example.com", apiKey: "sk-remove", modelId: "claude-sonnet-4",
    subagentModelId: "subagent", fableModelId: "fable", reasoningEffort: "high",
    groupHeader: { name: "X-Group", value: "group" },
  };
  for (const id of ["codex", "codex", "claude-code", "claude-code", "claude-desktop", "antigravity"]) {
    const res = await manager.importConfig(id, id === "claude-desktop" ? {
      ...options, groupHeader: null, fableModelId: "", claudeDesktopMode: "direct",
    } : options);
    assert.ok(res.ok, res.error);
  }
  const latest = join(backupRoot, "codex", "latest.json");
  const previousBackup = await readFile(latest, "utf8");
  const before = await readFile(codex.configToml, "utf8") + '\n[projects.demo]\ntrust_level = "trusted"\n';
  await writeFile(codex.configToml, before);
  const result = await manager.switchToOfficial("all");
  assert.equal(result.ok, true);
  assert.equal(forgotten, 1);
  assert.equal(await readFile(latest, "utf8"), previousBackup);
  const snapshot = JSON.parse(await readFile(join(result.safetySnapshotDir, "manifest.json"), "utf8"));
  const entry = snapshot.entries.find((item) => item.targetPath === codex.configToml);
  assert.equal(await readFile(join(result.safetySnapshotDir, entry.backupFile), "utf8"), before);
  const after = await readFile(codex.configToml, "utf8");
  assert.doesNotMatch(after, /blushhub|sk-remove|model_provider|image_gen|OPENAI_|subagent|reasoning_effort|model\s*=/i);
  for (const keep of ["keep my instructions", "projects.demo", "mcp_servers.other", "max_threads = 7", "KEEP"]) {
    assert.ok(after.includes(keep), keep);
  }
  assert.equal(await readFile(codex.authJson, "utf8"), login);
  assert.equal(await fileExists(codex.modelCatalogJson), false);
  assert.equal(await fileExists(codex.imagegenMcpScript), false);
  assert.deepEqual(JSON.parse(await readFile(claudeCode.settingsJson, "utf8")), settings);
  assert.equal(JSON.parse(await readFile(claudeDesktop.normalConfigJson, "utf8")).deploymentMode, "1p");
  assert.doesNotMatch(await readFile(claudeDesktop.profileJson, "utf8"), /sk-remove/);
  assert.deepEqual(JSON.parse(await readFile(antigravity.configJson, "utf8")), {});
  assert.equal((await manager.switchToOfficial("all")).safetySnapshotDir, undefined);
});

test("official reset works without backups, skips absent clients and validates the entire batch before writing", async (t) => {
  const homeDir = await mkdtemp(join(tmpdir(), "blushhub-no-backup-"));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  const manager = createClientConfigManager({ homeDir, env: {}, backupRoot: join(homeDir, "backups") });
  const { codex, claudeCode, claudeDesktop } = manager.paths;
  await manager.switchToOfficial("all");
  assert.equal(await fileExists(claudeDesktop.normalDir), false);
  assert.equal(await fileExists(codex.dir), false);
  await mkdir(codex.dir);
  await mkdir(claudeCode.dir);
  const old = 'model_provider = "custom"\n[model_providers.custom]\nname = "BlushAPI"\n[mcp_servers.image_gen]\ncommand = "my-script"\n';
  await writeFile(codex.configToml, old);
  await writeFile(claudeCode.settingsJson, "{bad");
  await assert.rejects(manager.switchToOfficial("all"), /JSON/);
  assert.equal(await readFile(codex.configToml, "utf8"), old);
  assert.equal((await manager.switchToOfficial("codex")).ok, true);
  assert.equal(await readFile(codex.configToml, "utf8"), '[mcp_servers.image_gen]\ncommand = "my-script"\n');
  assert.equal(await readFile(claudeCode.settingsJson, "utf8"), "{bad");
  assert.equal((await manager.switchToOfficial("unknown")).ok, false);
});

test("Round 1 adversarial regressions: TOML comments, large/BOM/corrupt JSON protection, CODEX_HOME, surgical switch-to-official, image fallback, and SSE proxy error propagation", async () => {
  // 1. TOML header with inline comment after managed section & inline comment on developer_instructions
  const trickyToml = [
    'developer_instructions = "Keep my rules." # user note',
    "[model_providers.custom]",
    'base_url = "https://old.example/v1"',
    "[projects.demo] # important project comment",
    'trust_level = "trusted"',
    "",
  ].join("\n");
  const rebuiltToml = buildCodexConfigToml({
    existingToml: trickyToml,
    origin: "https://blushapi.com",
    apiKey: "sk-new-key",
    imageApiKey: "sk-img-key",
    imagegenMcpScriptPath: "C:/Users/demo/.codex/blushhub-imagegen-mcp.mjs",
    modelId: "gpt-5.4",
  });
  assert.match(rebuiltToml, /\[projects\.demo\] # important project comment/);
  assert.match(rebuiltToml, /trust_level = "trusted"/);
  const devMatches = rebuiltToml.match(/^developer_instructions\s*=/gm) || [];
  assert.equal(devMatches.length, 1, "must not produce duplicate developer_instructions keys");

  // 2. findBestOpenAIImageGroup falls back to first offered model when preferred models are absent
  const miniOnly = findBestOpenAIImageGroup([
    { id: 77, name: "ChatGPT-Image", displayBrand: "OpenAI", models: [{ id: "gpt-image-1-mini" }] },
  ]);
  assert.equal(miniOnly?.defaultImageModel, "gpt-image-1-mini");

  const sandbox = await mkdtemp(join(tmpdir(), "blushhub-r1-regressions-"));
  try {
    // 3. Large (>512 KiB) .claude.json and UTF-8 BOM settings.json MUST NOT be wiped!
    const customClaudeDir = join(sandbox, "custom-claude");
    const customCodexDir = join(sandbox, "custom-codex");
    await mkdir(customClaudeDir, { recursive: true });
    await mkdir(customCodexDir, { recursive: true });
    const hugeClaudeJsonPath = join(customClaudeDir, ".claude.json");
    const bigProjects = { projects: { "/work/app": { history: "x".repeat(600 * 1024) } } };
    await writeFile(hugeClaudeJsonPath, JSON.stringify(bigProjects), "utf8");
    const bomSettingsPath = join(customClaudeDir, "settings.json");
    await writeFile(bomSettingsPath, `\uFEFF${JSON.stringify({ permissions: { allow: ["Bash(*)"] } })}`, "utf8");

    const mgr = createClientConfigManager({
      homeDir: sandbox,
      env: { ...process.env, CODEX_HOME: customCodexDir, CLAUDE_CONFIG_DIR: customClaudeDir },
      backupRoot: join(sandbox, "backups"),
    });
    const ccRes = await mgr.importConfig("claude-code", {
      origin: "https://blushapi.com",
      apiKey: "sk-cc-key",
      groupId: 1,
      modelId: "claude-sonnet-4-6",
    });
    assert.equal(ccRes.ok, true);
    const mergedClaudeJson = JSON.parse(await readFile(hugeClaudeJsonPath, "utf8"));
    assert.equal(mergedClaudeJson.hasCompletedOnboarding, true);
    assert.equal(mergedClaudeJson.projects["/work/app"].history.length, 600 * 1024);
    const mergedSettings = JSON.parse(await readFile(bomSettingsPath, "utf8"));
    assert.deepEqual(mergedSettings.permissions, { allow: ["Bash(*)"] });

    // Corrupt JSON must abort import without overwriting file!
    await writeFile(bomSettingsPath, "{corrupt json", "utf8");
    const badRes = await mgr.importConfig("claude-code", {
      origin: "https://blushapi.com",
      apiKey: "sk-cc-key",
      groupId: 1,
      modelId: "claude-sonnet-4-6",
    });
    assert.equal(badRes.ok, false);
    assert.equal(await readFile(bomSettingsPath, "utf8"), "{corrupt json");

    // 4. Antigravity switch-to-official preserves post-import plugins even if prior config was another gateway
    const agyConfigPath = mgr.paths.antigravity.configJson;
    await mkdir(mgr.paths.antigravity.configDir, { recursive: true });
    await writeFile(
      agyConfigPath,
      JSON.stringify({ gateway: { enabled: true, url: "https://other-gateway.example", apiKey: "sk-other" } }),
      "utf8",
    );
    const agyImport = await mgr.importConfig("antigravity", {
      origin: "https://blushapi.com",
      apiKey: "sk-agy",
      groupId: 2,
      modelId: "gemini-2.5-pro",
    });
    assert.equal(agyImport.ok, true);
    // Simulate user adding a plugin AFTER import
    const afterImportDoc = JSON.parse(await readFile(agyConfigPath, "utf8"));
    afterImportDoc.plugins = { "my-new-plugin": true };
    await writeFile(agyConfigPath, JSON.stringify(afterImportDoc), "utf8");

    const agyOfficial = await mgr.restoreConfig("antigravity", "https://blushapi.com");
    assert.equal(agyOfficial.ok, true);
    const finalAgy = JSON.parse(await readFile(agyConfigPath, "utf8"));
    assert.equal(finalAgy.gateway, undefined, "must strip gateway even when prior config was another gateway");
    assert.deepEqual(finalAgy.plugins, { "my-new-plugin": true }, "must preserve post-import plugins");

    // 5. Claude Desktop proxy forgetConfiguration clears credentials & SSE stream error emits error event
    const proxy = createClaudeDesktopProxy({
      stateFilePath: join(sandbox, "proxy-r1.json"),
      fetcher: async () => {
        const enc = new TextEncoder();
        const failingStream = new ReadableStream({
          start(ctrl) {
            ctrl.enqueue(enc.encode('event: message_start\ndata: {"type":"message_start"}\n\n'));
          },
          pull(ctrl) {
            ctrl.error(new Error("upstream reset mid-stream"));
          },
        });
        return new Response(failingStream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream; charset=utf-8" },
        });
      },
    });
    const started = await proxy.configureAndStart({
      origin: "https://blushapi.com",
      apiKey: "sk-up",
      routes: buildClaudeDesktopProxyRoutes({ sonnetModelId: "deepseek-flash" }),
      preferredPort: 0,
    });
    assert.equal(started.ok, true);

    let sseOutput = "";
    let sseErrored = false;
    try {
      const r = await fetch(`${started.listenUrl}/v1/messages`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${started.gatewayToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ model: "claude-sonnet-5", stream: true, messages: [] }),
      });
      sseOutput = await r.text();
    } catch {
      sseErrored = true;
    }
    assert.equal(sseErrored || sseOutput.includes("event: error"), true, "mid-stream error must abort or emit SSE error");

    const forgot = await proxy.forgetConfiguration();
    assert.equal(forgot.ok, true);
    assert.equal(proxy.getPublicStatus().configured, false);
    assert.equal(await fileExists(join(sandbox, "proxy-r1.json")), false);

    // 6. Round 2 regressions: quoted/multiline TOML keys, enableImageGen:false, & beforeSha256 corruption rejection
    const quotedToml = [
      '"model" = "old-quoted"',
      'review_model = """',
      "multiline-old",
      '"""',
      '[model_providers."custom"]',
      'base_url = "https://old.example/v1"',
      "",
      "[[rules]]",
      'matcher = "a"',
      "",
      "[[rules]]",
      'matcher = "b"',
    ].join("\n");
    const rebuilt = buildCodexConfigToml({
      existingToml: quotedToml,
      origin: "https://blushapi.com",
      apiKey: "sk-text-only",
      enableImageGen: false,
      imagegenMcpScriptPath: "/tmp/ignored.mjs",
      modelId: "gpt-5.4",
    });
    assert.equal(rebuilt.includes("old-quoted"), false);
    assert.equal(rebuilt.includes("multiline-old"), false);
    assert.equal(rebuilt.includes("[mcp_servers.image_gen]"), false);
    assert.equal(rebuilt.includes("OPENAI_API_KEY"), false);
    assert.equal((rebuilt.match(/\[\[rules\]\]/g) || []).length, 2);

    const corruptTarget = join(sandbox, "corrupt-test.json");
    const corruptBackupRoot = join(sandbox, "corrupt-backups");
    await writeFile(corruptTarget, '{"original":true}\n', "utf8");
    const snap = await createBackupSnapshot(corruptBackupRoot, "codex", [corruptTarget]);
    await writeFile(join(snap.snapshotDir, "file-0.bak"), '{"tampered":true}\n', "utf8");
    await assert.rejects(
      () => restoreLatestBackup(corruptBackupRoot, "codex", { allowedTargetPaths: [corruptTarget] }),
      /SHA-256/,
    );
    assert.equal(await readFile(corruptTarget, "utf8"), '{"original":true}\n');
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});
