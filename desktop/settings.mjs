/**
 * settings.mjs persists BlushHub user preferences (theme, npm mirror, custom
 * auth origin, custom API key override, and last-selected group/model per tool)
 * with strict input validation and atomic file writes.
 */
import { readTextIfExists, writeAtomicFile } from "./app-file.mjs";
import { DEFAULT_AUTH_ORIGIN, validateAuthOrigin } from "./auth.mjs";

const VALID_THEMES = new Set(["dark", "light", "system"]);
const VALID_REGISTRIES = new Set([
  "https://registry.npmmirror.com",
  "https://registry.npmjs.org",
]);

export const defaultSettings = Object.freeze({
  theme: "dark",
  npmRegistry: "https://registry.npmmirror.com",
  authBaseUrlOverride: "",
  installerManifestUrl: "",
  customApiKey: "",
  claudeUseAntigravityRoute: false,
  toolSelections: Object.freeze({
    codex: Object.freeze({ groupId: null, modelId: "" }),
    claude: Object.freeze({ groupId: null, modelId: "", haikuModelId: "", opusModelId: "" }),
    antigravity: Object.freeze({ groupId: null, modelId: "" }),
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
      codex: { ...defaultSettings.toolSelections.codex },
      claude: { ...defaultSettings.toolSelections.claude },
      antigravity: { ...defaultSettings.toolSelections.antigravity },
    },
  };
}

function sanitizeModelText(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  return trimmed.length <= 160 && !/[\x00-\x1f\x7f]/.test(trimmed) ? trimmed : "";
}

export function validateSettingsPatch(patch, current = cloneDefaults()) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    return { ok: false, error: "设置参数格式无效。" };
  }
  const next = {
    ...current,
    toolSelections: {
      codex: { ...current.toolSelections.codex },
      claude: { ...current.toolSelections.claude },
      antigravity: { ...current.toolSelections.antigravity },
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
    for (const toolId of ["codex", "claude", "antigravity"]) {
      const incoming = patch.toolSelections[toolId];
      if (!incoming || typeof incoming !== "object") continue;
      if (Object.hasOwn(incoming, "groupId")) {
        const gid = incoming.groupId;
        next.toolSelections[toolId].groupId =
          gid === null ? null : Number.isSafeInteger(gid) && gid > 0 ? gid : next.toolSelections[toolId].groupId;
      }
      if (Object.hasOwn(incoming, "modelId")) {
        next.toolSelections[toolId].modelId = sanitizeModelText(incoming.modelId);
      }
      if (toolId === "claude") {
        if (Object.hasOwn(incoming, "haikuModelId")) {
          next.toolSelections.claude.haikuModelId = sanitizeModelText(incoming.haikuModelId);
        }
        if (Object.hasOwn(incoming, "opusModelId")) {
          next.toolSelections.claude.opusModelId = sanitizeModelText(incoming.opusModelId);
        }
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
    const copy = structuredClone(current);
    return copy;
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
