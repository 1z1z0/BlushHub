/**
 * settings.mjs persists BlushHub user preferences (theme, npm mirror, custom
 * auth origin, account/origin-scoped custom API key override protected via
 * safeStorage when available, and last-selected group/model slots across all
 * 4 harnesses) with serialized atomic disk writes (persisting BEFORE publishing
 * to memory).
 */
import { readTextIfExists, writeAtomicFile } from "./app-file.mjs";
import { DEFAULT_AUTH_ORIGIN, validateAuthOrigin } from "./auth.mjs";
import { validateMirrorDownloadUrl } from "./tool-installer.mjs";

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
  customApiKeyScope: null,
  claudeUseAntigravityRoute: false,
  autoRestartClients: true,
  autoDownloadUpdates: true,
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
    customApiKeyScope: null,
    claudeUseAntigravityRoute: false,
    autoRestartClients: defaultSettings.autoRestartClients,
    autoDownloadUpdates: defaultSettings.autoDownloadUpdates,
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

function sanitizeCustomKeyScope(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rawOrigin = typeof raw.origin === "string" ? raw.origin.trim() : "";
  const rawAccount = typeof raw.accountId === "string" ? raw.accountId.trim() : "";
  if (!rawOrigin) return null;
  try {
    const validOrigin = validateAuthOrigin(rawOrigin);
    return {
      origin: validOrigin,
      accountId: rawAccount.slice(0, 128),
    };
  } catch {
    return null;
  }
}

export function validateSettingsPatch(patch, current = cloneDefaults()) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    return { ok: false, error: "设置参数格式无效。" };
  }
  const base = cloneDefaults();
  const next = {
    ...base,
    ...current,
    customApiKeyScope: current.customApiKeyScope ? { ...current.customApiKeyScope } : null,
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
  if (Object.hasOwn(patch, "autoRestartClients")) {
    if (typeof patch.autoRestartClients !== "boolean") {
      return { ok: false, error: "自动重启设置必须为布尔值。" };
    }
    next.autoRestartClients = patch.autoRestartClients;
  }
  if (Object.hasOwn(patch, "autoDownloadUpdates")) {
    if (typeof patch.autoDownloadUpdates !== "boolean") {
      return { ok: false, error: "自动更新设置必须为布尔值。" };
    }
    next.autoDownloadUpdates = patch.autoDownloadUpdates;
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
      const validated = validateMirrorDownloadUrl(trimmed);
      if (!validated) {
        return { ok: false, error: "镜像清单地址必须为公网 HTTPS URL（不支持内网或回环地址）。" };
      }
      next.installerManifestUrl = validated;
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
    if (!trimmed) {
      next.customApiKeyScope = null;
    }
  }
  if (Object.hasOwn(patch, "customApiKeyScope")) {
    next.customApiKeyScope = next.customApiKey ? sanitizeCustomKeyScope(patch.customApiKeyScope) : null;
  }

  if (Object.hasOwn(patch, "toolSelections") && patch.toolSelections && typeof patch.toolSelections === "object") {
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

export function matchesCustomKeyScope(storedScope, activeScope) {
  if (!storedScope || !activeScope) return false;
  if (!storedScope.origin || !activeScope.origin) return false;
  if (storedScope.origin !== activeScope.origin) return false;
  // Require verified, non-empty account IDs on BOTH sides so unidentified sessions can never share a stored key.
  if (typeof storedScope.accountId !== "string" || !storedScope.accountId.trim()) return false;
  if (typeof activeScope.accountId !== "string" || !activeScope.accountId.trim()) return false;
  return storedScope.accountId.trim() === activeScope.accountId.trim();
}

export function createSettingsStore(filePath, { safeStorage = null } = {}) {
  let current = cloneDefaults();
  let unreadableCiphertext = "";
  let unreadableScope = null;
  const listeners = new Set();
  let queue = Promise.resolve();

  function enqueue(fn) {
    const run = queue.then(fn, fn);
    queue = run.catch(() => {});
    return run;
  }

  async function canEncrypt() {
    if (!safeStorage) return false;
    try {
      if (typeof safeStorage.isAsyncEncryptionAvailable === "function") {
        return Boolean(await safeStorage.isAsyncEncryptionAvailable());
      }
      if (typeof safeStorage.isEncryptionAvailable === "function") {
        return Boolean(safeStorage.isEncryptionAvailable());
      }
    } catch {
      return false;
    }
    return false;
  }

  async function encryptSecret(plain) {
    if (!plain) return "";
    if (!(await canEncrypt())) return null;
    const buf =
      typeof safeStorage.encryptStringAsync === "function"
        ? await safeStorage.encryptStringAsync(plain)
        : safeStorage.encryptString(plain);
    return Buffer.from(buf).toString("base64");
  }

  async function decryptSecret(encoded) {
    if (!encoded || typeof encoded !== "string") return "";
    if (!(await canEncrypt())) return "";
    try {
      const buf = Buffer.from(encoded, "base64");
      if (typeof safeStorage.decryptStringAsync === "function") {
        const res = await safeStorage.decryptStringAsync(buf);
        return typeof res?.result === "string" ? res.result : "";
      }
      return safeStorage.decryptString(buf);
    } catch {
      return "";
    }
  }

  async function serializeForDisk(candidate, preservedCiphertext = "", preservedScope = null) {
    const diskObj = structuredClone(candidate);
    if (diskObj.customApiKey && safeStorage) {
      const encrypted = await encryptSecret(diskObj.customApiKey);
      if (encrypted === null) {
        throw new Error("系统安全加密存储当前不可用，无法安全保存自定义 API Key。");
      }
      diskObj.customApiKeyEncrypted = encrypted;
      diskObj.customApiKey = "";
    } else if (!diskObj.customApiKey && preservedCiphertext) {
      // Preserve undecryptable ciphertext across unrelated setting edits (e.g., theme change) until user explicitly clears/replaces it.
      diskObj.customApiKeyEncrypted = preservedCiphertext;
      diskObj.customApiKey = "";
      if (preservedScope) diskObj.customApiKeyScope = preservedScope;
    } else {
      delete diskObj.customApiKeyEncrypted;
    }
    return JSON.stringify(diskObj, null, 2);
  }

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

  function buildPublic(activeScope = null) {
    const snap = snapshot();
    const rawKey = snap.customApiKey;
    const hasLockedCiphertext = Boolean(!rawKey && unreadableCiphertext);
    const lockedMatchesCurrent = hasLockedCiphertext && matchesCustomKeyScope(unreadableScope, activeScope);
    const scopeMatches = activeScope
      ? Boolean(rawKey && matchesCustomKeyScope(snap.customApiKeyScope, activeScope))
      : Boolean(rawKey);
    const effectiveMasked = rawKey
      ? `${rawKey.slice(0, Math.min(6, rawKey.length))}••••${rawKey.slice(-4)}`
      : "";
    return {
      ...snap,
      hasCustomApiKey: scopeMatches,
      hasStoredCustomApiKey: Boolean(rawKey || hasLockedCiphertext),
      customApiKeyStorageError: lockedMatchesCurrent,
      customApiKeyScopeMismatch: Boolean(rawKey && activeScope && !scopeMatches),
      customApiKeyMasked: scopeMatches ? effectiveMasked : "",
      customApiKey: "",
    };
  }

  return {
    async load() {
      return enqueue(async () => {
        unreadableCiphertext = "";
        unreadableScope = null;
        try {
          const text = await readTextIfExists(filePath, 65_536);
          if (text) {
            const parsed = JSON.parse(text);
            let decryptedKey = "";
            if (typeof parsed.customApiKeyEncrypted === "string" && parsed.customApiKeyEncrypted) {
              decryptedKey = await decryptSecret(parsed.customApiKeyEncrypted);
              if (!decryptedKey) {
                unreadableCiphertext = parsed.customApiKeyEncrypted;
                unreadableScope = sanitizeCustomKeyScope(parsed.customApiKeyScope);
              }
            } else if (typeof parsed.customApiKey === "string" && parsed.customApiKey.trim()) {
              decryptedKey = parsed.customApiKey.trim();
            }
            const checked = validateSettingsPatch(
              { ...parsed, customApiKey: decryptedKey },
              cloneDefaults(),
            );
            if (checked.ok) {
              current = checked.value;
              if (unreadableScope && !current.customApiKeyScope) {
                current.customApiKeyScope = unreadableScope;
              }
              // Opportunistically migrate legacy plaintext customApiKey to safeStorage encryption.
              if (safeStorage && parsed.customApiKey && !parsed.customApiKeyEncrypted && decryptedKey) {
                try {
                  const migrated = await serializeForDisk(current);
                  await writeAtomicFile(filePath, migrated);
                } catch {
                  // Ignore migration failure on load; in-memory key remains valid.
                }
              }
            }
          }
        } catch {
          current = cloneDefaults();
        }
        return snapshot();
      });
    },

    get: snapshot,

    /**
     * getScopedCustomApiKey returns the stored custom API key ONLY when its
     * bound `(origin, accountId)` matches the active session. Throws if the
     * active session has a locked unreadable custom key so import never silently
     * falls back to provisioning a separate key without user action.
     */
    getScopedCustomApiKey(activeScope) {
      if (!current.customApiKey && unreadableCiphertext && matchesCustomKeyScope(unreadableScope, activeScope)) {
        throw new Error("本机安全存储暂时无法解密该账号已绑定的自定义 API Key，请在「连接与设置」中重新保存或清除后再导入。");
      }
      if (!current.customApiKey) return "";
      if (!matchesCustomKeyScope(current.customApiKeyScope, activeScope)) return "";
      return current.customApiKey;
    },

    /** getPublic masks any customApiKey before crossing the IPC boundary to the renderer. */
    getPublic(activeScope = null) {
      return buildPublic(activeScope);
    },

    async update(patch, { activeScope = null } = {}) {
      return enqueue(async () => {
        const effectivePatch = { ...(patch && typeof patch === "object" ? patch : {}) };
        const touchingCustomKey = Object.hasOwn(effectivePatch, "customApiKey");
        if (touchingCustomKey && typeof effectivePatch.customApiKey === "string" && effectivePatch.customApiKey.trim()) {
          if (!Object.hasOwn(effectivePatch, "customApiKeyScope") && activeScope) {
            if (!activeScope.accountId || !String(activeScope.accountId).trim()) {
              return { ok: false, error: "当前登录会话缺少有效账号标识，无法安全绑定自定义 API Key。" };
            }
            effectivePatch.customApiKeyScope = activeScope;
          }
        }
        const checked = validateSettingsPatch(effectivePatch, current);
        if (!checked.ok) return { ok: false, error: checked.error };
        const candidate = checked.value;
        const nextPreservedCiphertext = touchingCustomKey ? "" : unreadableCiphertext;
        const nextPreservedScope = touchingCustomKey ? null : unreadableScope;
        try {
          const payload = await serializeForDisk(candidate, nextPreservedCiphertext, nextPreservedScope);
          await writeAtomicFile(filePath, payload);
        } catch (err) {
          return {
            ok: false,
            error: err instanceof Error ? err.message : "保存设置失败，请检查磁盘权限后重试。",
          };
        }
        current = candidate;
        unreadableCiphertext = nextPreservedCiphertext;
        unreadableScope = nextPreservedScope;
        emit();
        return { ok: true, settings: buildPublic(activeScope) };
      });
    },

    async reset({ activeScope = null } = {}) {
      return enqueue(async () => {
        const candidate = cloneDefaults();
        try {
          const payload = await serializeForDisk(candidate, "", null);
          await writeAtomicFile(filePath, payload);
        } catch (err) {
          return {
            ok: false,
            error: err instanceof Error ? err.message : "重置设置失败，请检查磁盘权限后重试。",
          };
        }
        current = candidate;
        unreadableCiphertext = "";
        unreadableScope = null;
        emit();
        return { ok: true, settings: buildPublic(activeScope) };
      });
    },

    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}
