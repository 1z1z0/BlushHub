/**
 * settings.mjs persists BlushHub user preferences (theme, npm mirror, custom
 * auth origin, custom API key override, and last-selected group/model slots
 * across all 4 harnesses) with strict input validation and atomic file writes.
 */
import { readTextIfExists, writeAtomicFile } from "./app-file.mjs";
import { DEFAULT_AUTH_ORIGIN, validateAuthOrigin } from "./auth.mjs";

const VALID_THEMES = new Set(["dark", "light", "system"]);
const VALID_REGISTRIES = new Set([
  "https://registry.npmmirror.com",
  "https://registry.npmjs.org",
]);
const VALID_CODEX_EFFORTS = new Set(["", "low", "medium", "high", "xhigh"]);
const VALID_CLAUDE_DESKTOP_MODES = new Set(["auto", "direct", "proxy"]);
const VALID_AGY_PROTOCOLS = new Set(["genai", "openai"]);

export const defaultSettings = Object.freeze({
  theme: "dark",
  npmRegistry: "https://registry.npmmirror.com",
  authBaseUrlOverride: "",
  installerManifestUrl: "",
  customApiKey: "",
  claudeUseAntigravityRoute: false,
  toolSelections: Object.freeze({
    codex: Object.freeze({
      groupId: null,
      modelId: "",
      reviewModelId: "",
      reasoningEffort: "medium",
      planModeReasoningEffort: "",
      subagentModelId: "",
      catalogModels: Object.freeze([]),
    }),
    "claude-code": Object.freeze({
      groupId: null,
      modelId: "",
      sonnetModelId: "",
      opusModelId: "",
      fableModelId: "",
      haikuModelId: "",
      sonnetModelName: "",
      opusModelName: "",
      fableModelName: "",
      haikuModelName: "",
      subagentModelId: "",
      useAntigravityRoute: false,
    }),
    "claude-desktop": Object.freeze({
      groupId: null,
      mode: "auto",
      sonnetModelId: "",
      opusModelId: "",
      fableModelId: "",
      haikuModelId: "",
      sonnetLabel: "",
      opusLabel: "",
      fableLabel: "",
      haikuLabel: "",
    }),
    antigravity: Object.freeze({
      groupId: null,
      wireProtocol: "genai",
      modelId: "",
      selectedModels: Object.freeze([]),
      generateEffortVariants: true,
    }),
  }),
});

function cloneDefaults() {
  return {
    theme: defaultSettings.theme,
    npmRegistry: defaultSettings.npmRegistry,
    authBaseUrlOverride: "",
    installerManifestUrl: "",
    customApiKey: "",
    claudeUseAntigravityRoute: false,
    toolSelections: {
      codex: { ...defaultSettings.toolSelections.codex, catalogModels: [] },
      "claude-code": { ...defaultSettings.toolSelections["claude-code"] },
      "claude-desktop": { ...defaultSettings.toolSelections["claude-desktop"] },
      antigravity: { ...defaultSettings.toolSelections.antigravity, selectedModels: [] },
    },
  };
}

function sanitizeModelText(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  return trimmed.length <= 160 && !/[\x00-\x1f\x7f]/.test(trimmed) ? trimmed : "";
}

function sanitizeModelList(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const item of value) {
    const clean = sanitizeModelText(item);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 100) break;
  }
  return out;
}

function sanitizeGroupId(gid, fallback) {
  if (gid === null) return null;
  return Number.isSafeInteger(gid) && gid > 0 ? gid : fallback;
}

export function validateSettingsPatch(patch, current = cloneDefaults()) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    return { ok: false, error: "设置参数格式无效。" };
  }
  const base = cloneDefaults();
  const next = {
    ...base,
    ...current,
    toolSelections: {
      codex: {
        ...base.toolSelections.codex,
        ...(current.toolSelections?.codex ?? {}),
        catalogModels: [...(current.toolSelections?.codex?.catalogModels ?? [])],
      },
      "claude-code": {
        ...base.toolSelections["claude-code"],
        ...(current.toolSelections?.["claude-code"] ?? current.toolSelections?.claude ?? {}),
      },
      "claude-desktop": {
        ...base.toolSelections["claude-desktop"],
        ...(current.toolSelections?.["claude-desktop"] ?? {}),
      },
      antigravity: {
        ...base.toolSelections.antigravity,
        ...(current.toolSelections?.antigravity ?? {}),
        selectedModels: [...(current.toolSelections?.antigravity?.selectedModels ?? [])],
      },
    },
  };

  if (Object.hasOwn(patch, "theme")) {
    if (!VALID_THEMES.has(patch.theme)) return { ok: false, error: "主题模式无效。" };
    next.theme = patch.theme;
  }
  if (Object.hasOwn(patch, "npmRegistry")) {
    if (!VALID_REGISTRIES.has(patch.npmRegistry)) return { ok: false, error: "NPM 镜像源无效。" };
    next.npmRegistry = patch.npmRegistry;
  }
  if (Object.hasOwn(patch, "claudeUseAntigravityRoute")) {
    if (typeof patch.claudeUseAntigravityRoute !== "boolean") {
      return { ok: false, error: "路由开关参数无效。" };
    }
    next.claudeUseAntigravityRoute = patch.claudeUseAntigravityRoute;
    next.toolSelections["claude-code"].useAntigravityRoute = patch.claudeUseAntigravityRoute;
  }
  if (Object.hasOwn(patch, "authBaseUrlOverride")) {
    if (typeof patch.authBaseUrlOverride !== "string") {
      return { ok: false, error: "站点地址须为字符串。" };
    }
    const trimmed = patch.authBaseUrlOverride.trim();
    if (!trimmed) {
      next.authBaseUrlOverride = "";
    } else {
      try {
        next.authBaseUrlOverride = validateAuthOrigin(trimmed);
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : "站点地址无效。" };
      }
    }
  }
  if (Object.hasOwn(patch, "installerManifestUrl")) {
    if (typeof patch.installerManifestUrl !== "string") {
      return { ok: false, error: "镜像清单地址须为字符串。" };
    }
    const trimmed = patch.installerManifestUrl.trim();
    if (!trimmed) {
      next.installerManifestUrl = "";
    } else {
      try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
          return { ok: false, error: "镜像清单地址必须为 HTTPS URL。" };
        }
        next.installerManifestUrl = parsed.href;
      } catch {
        return { ok: false, error: "镜像清单地址格式无效，请输入完整 HTTPS 地址。" };
      }
    }
  }
  if (Object.hasOwn(patch, "customApiKey")) {
    if (typeof patch.customApiKey !== "string") {
      return { ok: false, error: "自定义 API Key 格式无效。" };
    }
    const trimmed = patch.customApiKey.trim();
    if (trimmed && (trimmed.length < 12 || trimmed.length > 256 || /[^\x21-\x7e]/.test(trimmed))) {
      return { ok: false, error: "自定义 API Key 长度或字符无效。" };
    }
    next.customApiKey = trimmed;
  }

  if (Object.hasOwn(patch, "toolSelections") && patch.toolSelections && typeof patch.toolSelections === "object") {
    // 1. Codex
    const codexIn = patch.toolSelections.codex;
    if (codexIn && typeof codexIn === "object") {
      if (Object.hasOwn(codexIn, "groupId")) {
        next.toolSelections.codex.groupId = sanitizeGroupId(codexIn.groupId, next.toolSelections.codex.groupId);
      }
      if (Object.hasOwn(codexIn, "modelId")) next.toolSelections.codex.modelId = sanitizeModelText(codexIn.modelId);
      if (Object.hasOwn(codexIn, "reviewModelId")) next.toolSelections.codex.reviewModelId = sanitizeModelText(codexIn.reviewModelId);
      if (Object.hasOwn(codexIn, "subagentModelId")) next.toolSelections.codex.subagentModelId = sanitizeModelText(codexIn.subagentModelId);
      if (Object.hasOwn(codexIn, "reasoningEffort") && VALID_CODEX_EFFORTS.has(codexIn.reasoningEffort)) {
        next.toolSelections.codex.reasoningEffort = codexIn.reasoningEffort;
      }
      if (Object.hasOwn(codexIn, "planModeReasoningEffort") && VALID_CODEX_EFFORTS.has(codexIn.planModeReasoningEffort)) {
        next.toolSelections.codex.planModeReasoningEffort = codexIn.planModeReasoningEffort;
      }
      if (Object.hasOwn(codexIn, "catalogModels")) {
        next.toolSelections.codex.catalogModels = sanitizeModelList(codexIn.catalogModels);
      }
    }

    // 2. Claude Code (also migrates legacy `toolSelections.claude`)
    const claudeCodeIn = patch.toolSelections["claude-code"] ?? patch.toolSelections.claude;
    if (claudeCodeIn && typeof claudeCodeIn === "object") {
      const target = next.toolSelections["claude-code"];
      if (Object.hasOwn(claudeCodeIn, "groupId")) target.groupId = sanitizeGroupId(claudeCodeIn.groupId, target.groupId);
      if (Object.hasOwn(claudeCodeIn, "modelId")) target.modelId = sanitizeModelText(claudeCodeIn.modelId);
      if (Object.hasOwn(claudeCodeIn, "sonnetModelId")) target.sonnetModelId = sanitizeModelText(claudeCodeIn.sonnetModelId);
      if (Object.hasOwn(claudeCodeIn, "opusModelId")) target.opusModelId = sanitizeModelText(claudeCodeIn.opusModelId);
      if (Object.hasOwn(claudeCodeIn, "fableModelId")) target.fableModelId = sanitizeModelText(claudeCodeIn.fableModelId);
      if (Object.hasOwn(claudeCodeIn, "haikuModelId")) target.haikuModelId = sanitizeModelText(claudeCodeIn.haikuModelId);
      if (Object.hasOwn(claudeCodeIn, "sonnetModelName")) target.sonnetModelName = sanitizeModelText(claudeCodeIn.sonnetModelName);
      if (Object.hasOwn(claudeCodeIn, "opusModelName")) target.opusModelName = sanitizeModelText(claudeCodeIn.opusModelName);
      if (Object.hasOwn(claudeCodeIn, "fableModelName")) target.fableModelName = sanitizeModelText(claudeCodeIn.fableModelName);
      if (Object.hasOwn(claudeCodeIn, "haikuModelName")) target.haikuModelName = sanitizeModelText(claudeCodeIn.haikuModelName);
      if (Object.hasOwn(claudeCodeIn, "subagentModelId")) target.subagentModelId = sanitizeModelText(claudeCodeIn.subagentModelId);
      if (Object.hasOwn(claudeCodeIn, "useAntigravityRoute") && typeof claudeCodeIn.useAntigravityRoute === "boolean") {
        target.useAntigravityRoute = claudeCodeIn.useAntigravityRoute;
        next.claudeUseAntigravityRoute = claudeCodeIn.useAntigravityRoute;
      }
    }

    // 3. Claude Desktop
    const claudeDesktopIn = patch.toolSelections["claude-desktop"];
    if (claudeDesktopIn && typeof claudeDesktopIn === "object") {
      const target = next.toolSelections["claude-desktop"];
      if (Object.hasOwn(claudeDesktopIn, "groupId")) target.groupId = sanitizeGroupId(claudeDesktopIn.groupId, target.groupId);
      if (Object.hasOwn(claudeDesktopIn, "mode") && VALID_CLAUDE_DESKTOP_MODES.has(claudeDesktopIn.mode)) {
        target.mode = claudeDesktopIn.mode;
      }
      if (Object.hasOwn(claudeDesktopIn, "sonnetModelId")) target.sonnetModelId = sanitizeModelText(claudeDesktopIn.sonnetModelId);
      if (Object.hasOwn(claudeDesktopIn, "opusModelId")) target.opusModelId = sanitizeModelText(claudeDesktopIn.opusModelId);
      if (Object.hasOwn(claudeDesktopIn, "fableModelId")) target.fableModelId = sanitizeModelText(claudeDesktopIn.fableModelId);
      if (Object.hasOwn(claudeDesktopIn, "haikuModelId")) target.haikuModelId = sanitizeModelText(claudeDesktopIn.haikuModelId);
      if (Object.hasOwn(claudeDesktopIn, "sonnetLabel")) target.sonnetLabel = sanitizeModelText(claudeDesktopIn.sonnetLabel);
      if (Object.hasOwn(claudeDesktopIn, "opusLabel")) target.opusLabel = sanitizeModelText(claudeDesktopIn.opusLabel);
      if (Object.hasOwn(claudeDesktopIn, "fableLabel")) target.fableLabel = sanitizeModelText(claudeDesktopIn.fableLabel);
      if (Object.hasOwn(claudeDesktopIn, "haikuLabel")) target.haikuLabel = sanitizeModelText(claudeDesktopIn.haikuLabel);
    }

    // 4. Antigravity
    const agyIn = patch.toolSelections.antigravity;
    if (agyIn && typeof agyIn === "object") {
      const target = next.toolSelections.antigravity;
      if (Object.hasOwn(agyIn, "groupId")) target.groupId = sanitizeGroupId(agyIn.groupId, target.groupId);
      if (Object.hasOwn(agyIn, "wireProtocol") && VALID_AGY_PROTOCOLS.has(agyIn.wireProtocol)) {
        target.wireProtocol = agyIn.wireProtocol;
      }
      if (Object.hasOwn(agyIn, "modelId")) target.modelId = sanitizeModelText(agyIn.modelId);
      if (Object.hasOwn(agyIn, "selectedModels")) target.selectedModels = sanitizeModelList(agyIn.selectedModels);
      if (Object.hasOwn(agyIn, "generateEffortVariants") && typeof agyIn.generateEffortVariants === "boolean") {
        target.generateEffortVariants = agyIn.generateEffortVariants;
      }
    }
  }

  return { ok: true, value: next };
}

export function resolveEffectiveAuthOrigin(settings, env = process.env) {
  if (env.BLUSH_AUTH_BASE_URL !== undefined) {
    try {
      return {
        effectiveAuthOrigin: validateAuthOrigin(env.BLUSH_AUTH_BASE_URL.trim()),
        authOriginSource: "env",
      };
    } catch {
      return { effectiveAuthOrigin: DEFAULT_AUTH_ORIGIN, authOriginSource: "default" };
    }
  }
  if (settings?.authBaseUrlOverride) {
    try {
      return {
        effectiveAuthOrigin: validateAuthOrigin(settings.authBaseUrlOverride),
        authOriginSource: "setting",
      };
    } catch {
      // Fall back to default origin if corrupted.
    }
  }
  return { effectiveAuthOrigin: DEFAULT_AUTH_ORIGIN, authOriginSource: "default" };
}

export function createSettingsStore(filePath) {
  let current = cloneDefaults();
  const listeners = new Set();

  function snapshot() {
    return structuredClone(current);
  }

  function emit() {
    const data = snapshot();
    for (const fn of listeners) {
      try {
        fn(data);
      } catch {
        // Ignore listener failure.
      }
    }
  }

  return {
    async load() {
      try {
        const text = await readTextIfExists(filePath, 65_536);
        if (text) {
          const parsed = JSON.parse(text);
          const checked = validateSettingsPatch(parsed, cloneDefaults());
          if (checked.ok) current = checked.value;
        }
      } catch {
        current = cloneDefaults();
      }
      return snapshot();
    },

    get: snapshot,

    /** getPublic masks any customApiKey before crossing the IPC boundary to the renderer. */
    getPublic() {
      const snap = snapshot();
      const rawKey = snap.customApiKey;
      return {
        ...snap,
        hasCustomApiKey: Boolean(rawKey),
        customApiKeyMasked: rawKey
          ? `${rawKey.slice(0, Math.min(6, rawKey.length))}••••${rawKey.slice(-4)}`
          : "",
        customApiKey: "",
      };
    },

    async update(patch) {
      const checked = validateSettingsPatch(patch, current);
      if (!checked.ok) return { ok: false, error: checked.error };
      current = checked.value;
      await writeAtomicFile(filePath, JSON.stringify(current, null, 2));
      emit();
      return { ok: true, settings: this.getPublic() };
    },

    async reset() {
      current = cloneDefaults();
      await writeAtomicFile(filePath, JSON.stringify(current, null, 2));
      emit();
      return { ok: true, settings: this.getPublic() };
    },

    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}
