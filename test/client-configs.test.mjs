import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileExists } from "../desktop/app-file.mjs";
import {
  buildAntigravityCliSettingsJson,
  buildClaudeSettingsJson,
  buildCodexConfigToml,
  createClientConfigManager,
} from "../desktop/client-configs.mjs";

test("buildCodexConfigToml updates BlushAPI routing while preserving user MCP & project sections", () => {
  const existing = [
    'model_provider = "old"',
    'model = "gpt-4o"',
    "personality = \"pragmatic\"",
    "",
    "[model_providers.blushapi]",
    'base_url = "https://old.example/v1"',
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
    groupHeader: { name: "X-Blush-Group-Id", value: "24" },
  });

  assert.match(next, /model_provider = "blushapi"/);
  assert.match(next, /model = "gpt-5\.4"/);
  assert.match(next, /personality = "pragmatic"/);
  assert.match(next, /base_url = "https:\/\/blushapi\.com\/v1"/);
  assert.match(next, /experimental_bearer_token = "sk-codex-inline-bearer"/);
  assert.match(next, /http_headers = \{ "X-Blush-Group-Id" = "24" \}/);
  assert.match(next, /\[mcp_servers\.filesystem\]/);
  assert.match(next, /\[projects\."C:\/work\/demo"\]/);
  assert.ok(!next.includes("https://old.example/v1"));
});

test("buildClaudeSettingsJson merges BlushAPI env vars without clobbering permissions or hooks", () => {
  const existing = JSON.stringify({
    permissions: { allow: ["Read(*)"] },
    hooks: { PreToolUse: [] },
    env: {
      ANTHROPIC_API_KEY: "sk-conflict-old",
      ANTHROPIC_CUSTOM_HEADERS: "X-Blush-Group-Id: 10",
      MY_CUSTOM_FLAG: "1",
    },
  });

  const dedicatedJson = buildClaudeSettingsJson({
    existingJson: existing,
    origin: "https://blushapi.com",
    apiKey: "sk-dedicated-key",
    modelId: "claude-sonnet-4-6",
    opusModelId: "claude-opus-4-6",
    haikuModelId: "claude-haiku-4-5-20251001",
    groupHeader: null,
    useAntigravityRoute: true,
  });

  const parsed = JSON.parse(dedicatedJson);
  assert.equal(parsed.model, "claude-sonnet-4-6");
  assert.deepEqual(parsed.permissions, { allow: ["Read(*)"] });
  assert.equal(parsed.env.MY_CUSTOM_FLAG, "1");
  assert.equal(parsed.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(parsed.env.ANTHROPIC_CUSTOM_HEADERS, undefined);
  assert.equal(parsed.env.ANTHROPIC_BASE_URL, "https://blushapi.com/antigravity");
  assert.equal(parsed.env.ANTHROPIC_AUTH_TOKEN, "sk-dedicated-key");
  assert.equal(parsed.env.ANTHROPIC_MODEL, "claude-sonnet-4-6");
  assert.equal(parsed.env.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME, "BlushAPI · claude-sonnet-4-6");
  assert.equal(parsed.env.ANTHROPIC_DEFAULT_OPUS_MODEL, "claude-opus-4-6");
  assert.equal(parsed.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, "claude-haiku-4-5-20251001");
});

test("buildAntigravityCliSettingsJson writes official customModelsConfig and retains unrelated custom models", () => {
  const existing = JSON.stringify({
    vimMode: true,
    customModelsConfig: {
      customModels: [
        { modelName: "openai-compatible://http://localhost:11434/v1/models/qwen", label: "Local Qwen" },
        { modelName: "gemini-api://https://blushapi.com/v1beta/models/old-gemini", label: "Old Blush" },
      ],
    },
  });

  const next = buildAntigravityCliSettingsJson({
    existingJson: existing,
    origin: "https://blushapi.com",
    modelId: "gemini-2.5-pro",
    groupModels: ["gemini-2.5-pro", "gemini-2.5-flash"],
  });

  const doc = JSON.parse(next);
  assert.equal(doc.vimMode, true);
  assert.equal(doc.modelProvider, "gemini");
  assert.equal(doc.model, "gemini-api://https://blushapi.com/v1beta/models/gemini-2.5-pro");
  assert.equal(doc.customModelsConfig.customModels.length, 3);
  assert.equal(doc.customModelsConfig.customModels[2].label, "Local Qwen");
});

test("createClientConfigManager imports, inspects, executes Antigravity MCP server, and restores exact backups", async () => {
  const sandbox = await mkdtemp(join(tmpdir(), "blushhub-cfg-test-"));
  const homeDir = join(sandbox, "home");
  const backupRoot = join(sandbox, "backups");
  const envMap = new Map([["GEMINI_API_KEY", "old-gemini-key"]]);

  try {
    // Seed pre-existing Codex config.toml & auth.json (verifying auth.json desktop session is untouched)
    await mkdir(join(homeDir, ".codex"), { recursive: true });
    const originalCodexToml = "# user original codex\nmodel = \"o3\"\n";
    const originalDesktopAuth = '{"tokens":{"access_token":"chatgpt-desktop-oauth"}}\n';
    await writeFile(join(homeDir, ".codex", "config.toml"), originalCodexToml, "utf8");
    await writeFile(join(homeDir, ".codex", "auth.json"), originalDesktopAuth, "utf8");

    const manager = createClientConfigManager({
      homeDir,
      backupRoot,
      setUserEnv: async (k, v) => {
        if (v) envMap.set(k, v);
        else envMap.delete(k);
      },
      getUserEnv: async (k) => envMap.get(k) ?? null,
    });

    // 1. Codex import & restore
    const codexImport = await manager.importConfig("codex", {
      origin: "https://blushapi.com",
      apiKey: "sk-codex-123456",
      groupId: 24,
      groupName: "Codex Team",
      modelId: "gpt-5.4",
    });
    assert.equal(codexImport.ok, true);
    assert.equal(codexImport.status.configured, true);
    assert.equal(codexImport.status.activeModel, "gpt-5.4");
    assert.equal(codexImport.status.hasBackup, true);
    assert.equal(await readFile(manager.paths.codex.authJson, "utf8"), originalDesktopAuth);

    const codexRestore = await manager.restoreConfig("codex", "https://blushapi.com");
    assert.equal(codexRestore.ok, true);
    assert.equal(await readFile(manager.paths.codex.configToml, "utf8"), originalCodexToml);
    assert.equal(await readFile(manager.paths.codex.authJson, "utf8"), originalDesktopAuth);

    // 2. Claude import & restore
    const claudeImport = await manager.importConfig("claude", {
      origin: "https://blushapi.com",
      apiKey: "sk-claude-123456",
      groupId: 10,
      groupName: "Claude Official",
      modelId: "claude-sonnet-4-6",
      groupHeader: { name: "X-Blush-Group-Id", value: "10" },
    });
    assert.equal(claudeImport.ok, true);
    assert.equal(claudeImport.status.configured, true);
    assert.equal(claudeImport.status.activeModel, "claude-sonnet-4-6");
    const claudeJson = JSON.parse(await readFile(manager.paths.claude.claudeJson, "utf8"));
    assert.equal(claudeJson.hasCompletedOnboarding, true);

    await manager.restoreConfig("claude", "https://blushapi.com");
    assert.equal(await fileExists(manager.paths.claude.settingsJson), false);

    // 3. Antigravity import, live stdio MCP JSON-RPC handshake, & full cleanup restore
    const agyImport = await manager.importConfig("antigravity", {
      origin: "https://blushapi.com",
      apiKey: "sk-agy-123456",
      groupId: 36,
      groupName: "Gemini Pro",
      modelId: "gemini-2.5-pro",
      groupModels: ["gemini-2.5-pro", "gemini-2.5-flash"],
      nodeExecutable: process.execPath,
    });
    assert.equal(agyImport.ok, true);
    assert.equal(agyImport.status.configured, true);
    assert.equal(agyImport.status.pluginInstalled, true);
    assert.equal(envMap.get("GEMINI_API_KEY"), "sk-agy-123456");

    // Verify generated zero-dep MCP server responds to JSON-RPC initialize & tools/list
    const mcpReply = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [manager.paths.antigravity.mcpServerMjs], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      const lines = [];
      let buf = "";
      child.stdout.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const parts = buf.split("\n");
        buf = parts.pop() ?? "";
        for (const line of parts) {
          if (line.trim()) lines.push(JSON.parse(line));
        }
        if (lines.length >= 2) {
          child.kill();
          resolve(lines);
        }
      });
      child.on("error", reject);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
    });

    assert.equal(mcpReply[0].result.serverInfo.name, "blushapi-bridge");
    assert.deepEqual(
      mcpReply[1].result.tools.map((t) => t.name),
      ["blushapi_list_models", "blushapi_chat"],
    );

    // Restore Antigravity: removes newly created plugin folder and restores previous GEMINI_API_KEY
    const agyRestore = await manager.restoreConfig("antigravity", "https://blushapi.com");
    assert.equal(agyRestore.ok, true);
    assert.equal(await fileExists(manager.paths.antigravity.pluginDir), false);
    assert.equal(envMap.get("GEMINI_API_KEY"), "old-gemini-key");
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});
