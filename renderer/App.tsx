import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button } from "@radix-ui/themes";
import {
  ArrowDownToLine,
  CreditCard,
  Minus,
  Moon,
  RefreshCw,
  Settings as SettingsIcon,
  Sparkles,
  Square,
  Sun,
  Terminal,
  X,
} from "lucide-react";
import { BlushTheme, Brand, IconAction } from "./ui/Blush";
import type { RechargePanelTab } from "./ui/RechargePanel";
import { AuthStage } from "./components/AuthStage";
import { BillingView } from "./components/BillingView";
import { GptTopupView } from "./components/GptTopupView";
import { SettingsView } from "./components/SettingsView";
import { ToastRegion, type ToastItem } from "./components/ToastRegion";
import {
  ToolsView,
  type ClientBusyAction,
  type InstallDrawerState,
} from "./components/ToolsView";
import {
  TOOL_SPECS,
  formatDateTime,
  defaultBalanceUnit,
  formatBalance,
  modelMatchesClient,
  restartFeedback,
  operationError,
  type ActiveView,
  type AppUpdateStatus,
  type AuthStatus,
  type ClientRestartResult,
  type BasicActionResult,
  type CatalogData,
  type ClaudeDesktopProxyStatus,
  type ClientId,
  type ImportToolConfigPayload,
  type InstallerTarget,
  type PublicSettings,
  type SettingsMeta,
  type ThemePreference,
  type ToastInput,
  type ToolSelectionsMap,
  type ToolsInspectionResult,
} from "./types/blushHub";
import s from "./App.module.css";

function deploymentFeedback(result?: ClientRestartResult) {
  return result?.attempted || result?.ok === false ? restartFeedback(result) : "";
}

const INITIAL_DRAFTS: ToolSelectionsMap = {
  codex: {
    groupId: null,
    modelId: "",
    reviewModelId: "",
    reasoningEffort: "medium",
    planModeReasoningEffort: "",
    subagentModelId: "",
    catalogModels: [],
  },
  "claude-code": {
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
  },
  "claude-desktop": {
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
  },
  antigravity: {
    groupId: null,
    wireProtocol: "genai",
    modelId: "",
    selectedModels: [],
    generateEffortVariants: true,
  },
};

const INITIAL_INSTALL_DRAWER: InstallDrawerState = {
  visible: false,
  target: null,
  title: "客户端下载与安装进度",
  phase: null,
  percent: null,
  lines: [],
};

function mergeDraftsFromCatalog(
  current: ToolSelectionsMap,
  settings: PublicSettings | null,
  catalog: CatalogData | null,
  inspection: ToolsInspectionResult | null,
  touchedFields: Set<string>,
): ToolSelectionsMap {
  const saved = settings?.toolSelections;
  const next: ToolSelectionsMap = {
    codex: { ...current.codex, catalogModels: [...current.codex.catalogModels] },
    "claude-code": { ...current["claude-code"] },
    "claude-desktop": { ...current["claude-desktop"] },
    antigravity: { ...current.antigravity, selectedModels: [...current.antigravity.selectedModels] },
  };

  if (!touchedFields.has("claude-code.useAntigravityRoute")) {
    const savedRoute = saved?.["claude-code"]?.useAntigravityRoute ?? settings?.claudeUseAntigravityRoute;
    if (typeof savedRoute === "boolean") {
      next["claude-code"].useAntigravityRoute = savedRoute;
    }
  }

  if (!touchedFields.has("claude-desktop.mode") && saved?.["claude-desktop"]?.mode) {
    next["claude-desktop"].mode = saved["claude-desktop"].mode;
  }

  if (!touchedFields.has("antigravity.wireProtocol")) {
    const savedProto =
      saved?.antigravity?.wireProtocol ??
      inspection?.tools?.antigravity?.config?.wireProtocol ??
      next.antigravity.wireProtocol;
    if (savedProto === "genai" || savedProto === "openai") {
      next.antigravity.wireProtocol = savedProto;
    }
  }

  if (
    !touchedFields.has("antigravity.generateEffortVariants") &&
    typeof saved?.antigravity?.generateEffortVariants === "boolean"
  ) {
    next.antigravity.generateEffortVariants = saved.antigravity.generateEffortVariants;
  }

  // 1. Codex
  {
    const groups = (catalog?.groups ?? []).filter((g) => g.models.some((m) => modelMatchesClient(m, "codex")));
    if (groups.length > 0) {
      const savedCodex = saved?.codex;
      const inspected = inspection?.tools?.codex?.config;
      const preferredGids = [next.codex.groupId, savedCodex?.groupId, catalog?.activeGroupId].filter(
        (id): id is number => typeof id === "number" && id > 0,
      );
      const group = preferredGids.map((gid) => groups.find((g) => g.id === gid)).find(Boolean) ?? groups[0];
      next.codex.groupId = group.id;

      const models = group.models.filter((m) => modelMatchesClient(m, "codex"));
      const validIds = new Set(models.map((m) => m.id));
      const pick = (...cands: Array<string | null | undefined>) =>
        cands.find((c) => typeof c === "string" && c.length > 0 && validIds.has(c)) ?? "";
      const pickOptionalSlot = (fieldKey: string, currentVal: string, savedVal?: string | null) => {
        if (touchedFields.has(fieldKey)) {
          return currentVal && validIds.has(currentVal) ? currentVal : "";
        }
        return pick(currentVal, savedVal);
      };

      next.codex.modelId = pick(next.codex.modelId, savedCodex?.modelId, inspected?.activeModel) || (models[0]?.id ?? "");
      next.codex.reviewModelId = pickOptionalSlot("codex.reviewModelId", next.codex.reviewModelId, savedCodex?.reviewModelId);
      next.codex.subagentModelId = pickOptionalSlot("codex.subagentModelId", next.codex.subagentModelId, savedCodex?.subagentModelId);

      if (!touchedFields.has("codex.reasoningEffort")) {
        const eff = savedCodex?.reasoningEffort || inspected?.reasoningEffort || "medium";
        if (eff === "" || eff === "low" || eff === "medium" || eff === "high" || eff === "xhigh") {
          next.codex.reasoningEffort = eff;
        }
      }
      if (!touchedFields.has("codex.planModeReasoningEffort")) {
        const planEff = savedCodex?.planModeReasoningEffort || inspected?.planModeReasoningEffort || "";
        if (planEff === "" || planEff === "low" || planEff === "medium" || planEff === "high" || planEff === "xhigh") {
          next.codex.planModeReasoningEffort = planEff;
        }
      }

      const rawCatalog = next.codex.catalogModels.length > 0 ? next.codex.catalogModels : (savedCodex?.catalogModels ?? []);
      const filteredCatalog = rawCatalog.filter((id) => validIds.has(id));
      next.codex.catalogModels =
        filteredCatalog.length > 0
          ? [...new Set([next.codex.modelId, ...filteredCatalog].filter(Boolean))]
          : models.slice(0, 6).map((m) => m.id);
    }
  }

  // 2. Claude Code
  {
    const groups = (catalog?.groups ?? []).filter((g) => g.models.some((m) => modelMatchesClient(m, "claude-code")));
    if (groups.length > 0) {
      const savedCC = saved?.["claude-code"];
      const inspected = inspection?.tools?.["claude-code"]?.config;
      const preferredGids = [next["claude-code"].groupId, savedCC?.groupId, catalog?.activeGroupId].filter(
        (id): id is number => typeof id === "number" && id > 0,
      );
      const group = preferredGids.map((gid) => groups.find((g) => g.id === gid)).find(Boolean) ?? groups[0];
      next["claude-code"].groupId = group.id;

      const models = group.models.filter((m) => modelMatchesClient(m, "claude-code"));
      const validIds = new Set(models.map((m) => m.id));
      const pick = (...cands: Array<string | null | undefined>) =>
        cands.find((c) => typeof c === "string" && c.length > 0 && validIds.has(c)) ?? "";
      const pickOptionalSlot = (fieldKey: string, currentVal: string, savedVal?: string | null) => {
        if (touchedFields.has(fieldKey)) {
          return currentVal && validIds.has(currentVal) ? currentVal : "";
        }
        return pick(currentVal, savedVal);
      };

      next["claude-code"].modelId =
        pick(next["claude-code"].modelId, savedCC?.modelId, inspected?.activeModel) || (models[0]?.id ?? "");
      next["claude-code"].sonnetModelId = pickOptionalSlot("claude-code.sonnetModelId", next["claude-code"].sonnetModelId, savedCC?.sonnetModelId);
      next["claude-code"].opusModelId = pickOptionalSlot("claude-code.opusModelId", next["claude-code"].opusModelId, savedCC?.opusModelId);
      next["claude-code"].fableModelId = pickOptionalSlot("claude-code.fableModelId", next["claude-code"].fableModelId, savedCC?.fableModelId);
      next["claude-code"].haikuModelId = pickOptionalSlot("claude-code.haikuModelId", next["claude-code"].haikuModelId, savedCC?.haikuModelId);
      next["claude-code"].subagentModelId = pickOptionalSlot("claude-code.subagentModelId", next["claude-code"].subagentModelId, savedCC?.subagentModelId);
      if (!touchedFields.has("claude-code.sonnetModelName") && savedCC?.sonnetModelName) {
        next["claude-code"].sonnetModelName = savedCC.sonnetModelName;
      }
      if (!touchedFields.has("claude-code.opusModelName") && savedCC?.opusModelName) {
        next["claude-code"].opusModelName = savedCC.opusModelName;
      }
      if (!touchedFields.has("claude-code.fableModelName") && savedCC?.fableModelName) {
        next["claude-code"].fableModelName = savedCC.fableModelName;
      }
      if (!touchedFields.has("claude-code.haikuModelName") && savedCC?.haikuModelName) {
        next["claude-code"].haikuModelName = savedCC.haikuModelName;
      }
    }
  }

  // 3. Claude Desktop
  {
    const groups = (catalog?.groups ?? []).filter((g) => g.models.some((m) => modelMatchesClient(m, "claude-desktop")));
    if (groups.length > 0) {
      const savedCD = saved?.["claude-desktop"];
      const preferredGids = [next["claude-desktop"].groupId, savedCD?.groupId, catalog?.activeGroupId].filter(
        (id): id is number => typeof id === "number" && id > 0,
      );
      const group = preferredGids.map((gid) => groups.find((g) => g.id === gid)).find(Boolean) ?? groups[0];
      next["claude-desktop"].groupId = group.id;

      const models = group.models.filter((m) => modelMatchesClient(m, "claude-desktop"));
      const validIds = new Set(models.map((m) => m.id));
      const pick = (...cands: Array<string | null | undefined>) =>
        cands.find((c) => typeof c === "string" && c.length > 0 && validIds.has(c)) ?? "";
      const pickOptionalSlot = (fieldKey: string, currentVal: string, savedVal?: string | null) => {
        if (touchedFields.has(fieldKey)) {
          return currentVal && validIds.has(currentVal) ? currentVal : "";
        }
        return pick(currentVal, savedVal);
      };

      next["claude-desktop"].sonnetModelId =
        pick(next["claude-desktop"].sonnetModelId, savedCD?.sonnetModelId) || (models[0]?.id ?? "");
      next["claude-desktop"].opusModelId = pickOptionalSlot("claude-desktop.opusModelId", next["claude-desktop"].opusModelId, savedCD?.opusModelId);
      next["claude-desktop"].fableModelId = pickOptionalSlot("claude-desktop.fableModelId", next["claude-desktop"].fableModelId, savedCD?.fableModelId);
      next["claude-desktop"].haikuModelId = pickOptionalSlot("claude-desktop.haikuModelId", next["claude-desktop"].haikuModelId, savedCD?.haikuModelId);
      if (!touchedFields.has("claude-desktop.sonnetLabel") && savedCD?.sonnetLabel) {
        next["claude-desktop"].sonnetLabel = savedCD.sonnetLabel;
      }
      if (!touchedFields.has("claude-desktop.opusLabel") && savedCD?.opusLabel) {
        next["claude-desktop"].opusLabel = savedCD.opusLabel;
      }
      if (!touchedFields.has("claude-desktop.fableLabel") && savedCD?.fableLabel) {
        next["claude-desktop"].fableLabel = savedCD.fableLabel;
      }
      if (!touchedFields.has("claude-desktop.haikuLabel") && savedCD?.haikuLabel) {
        next["claude-desktop"].haikuLabel = savedCD.haikuLabel;
      }
    }
  }

  // 4. Antigravity
  {
    const wireProtocol = next.antigravity.wireProtocol;
    const groups = (catalog?.groups ?? []).filter((g) =>
      g.models.some((m) => modelMatchesClient(m, "antigravity", { wireProtocol })),
    );
    if (groups.length > 0) {
      const savedAgy = saved?.antigravity;
      const inspected = inspection?.tools?.antigravity?.config;
      const preferredGids = [next.antigravity.groupId, savedAgy?.groupId, catalog?.activeGroupId].filter(
        (id): id is number => typeof id === "number" && id > 0,
      );
      const group = preferredGids.map((gid) => groups.find((g) => g.id === gid)).find(Boolean) ?? groups[0];
      next.antigravity.groupId = group.id;

      const models = group.models.filter((m) => modelMatchesClient(m, "antigravity", { wireProtocol }));
      const validIds = new Set(models.map((m) => m.id));
      const pick = (...cands: Array<string | null | undefined>) =>
        cands.find((c) => typeof c === "string" && c.length > 0 && validIds.has(c)) ?? "";

      next.antigravity.modelId =
        pick(next.antigravity.modelId, savedAgy?.modelId, inspected?.activeModel) || (models[0]?.id ?? "");

      const rawSelected =
        next.antigravity.selectedModels.length > 0
          ? next.antigravity.selectedModels
          : (savedAgy?.selectedModels ?? []);
      const filteredSelected = rawSelected.filter((id) => validIds.has(id));
      next.antigravity.selectedModels =
        filteredSelected.length > 0
          ? [...new Set([next.antigravity.modelId, ...filteredSelected].filter(Boolean))]
          : models.slice(0, 6).map((m) => m.id);
    }
  }

  return next;
}

export function App() {
  const [activeView, setActiveView] = useState<ActiveView>("tools");
  const [billingMounted, setBillingMounted] = useState(false);
  const [rechargeInitialTab, setRechargeInitialTab] = useState<RechargePanelTab>("recharge");
  const [rechargeTabTrigger, setRechargeTabTrigger] = useState(0);
  const rechargeInitialTabRef = useRef<RechargePanelTab>("recharge");
  const touchedFieldsRef = useRef<Set<string>>(new Set());

  const [maximized, setMaximized] = useState(false);
  const [auth, setAuth] = useState<AuthStatus>({
    state: "checking",
    origin: "https://blushapi.com",
    user: null,
  });
  const [settings, setSettings] = useState<PublicSettings | null>(null);
  const [settingsMeta, setSettingsMeta] = useState<SettingsMeta | null>(null);

  const [catalog, setCatalog] = useState<CatalogData | null>(null);
  const [catalogError, setCatalogError] = useState("");
  const [inspection, setInspection] = useState<ToolsInspectionResult | null>(null);
  const [inspectionError, setInspectionError] = useState("");
  const [claudeDesktopProxy, setClaudeDesktopProxy] = useState<ClaudeDesktopProxyStatus | null>(null);
  const [refreshingTools, setRefreshingTools] = useState(false);
  const [busyClients, setBusyClients] = useState<Partial<Record<ClientId, ClientBusyAction>>>({});

  const [installingTarget, setInstallingTarget] = useState<InstallerTarget | null>(null);
  const [installDrawer, setInstallDrawer] = useState<InstallDrawerState>(INITIAL_INSTALL_DRAWER);
  const [drafts, setDrafts] = useState<ToolSelectionsMap>(INITIAL_DRAFTS);
  const [updateStatus, setUpdateStatus] = useState<AppUpdateStatus | null>(null);
  const [dismissedReadyVersion, setDismissedReadyVersion] = useState<string | null>(null);
  const notifiedReadyVersionRef = useRef<string | null>(null);
  const authGenRef = useRef(0);
  const lastAccountIdentityRef = useRef("");

  const [systemDark, setSystemDark] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia("(prefers-color-scheme: dark)").matches : true,
  );

  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastIdRef = useRef(0);
  const toastPausedRef = useRef(false);
  const toastTimersRef = useRef<Map<number, number>>(new Map());

  const dismissToast = useCallback((id: number) => {
    const timer = toastTimersRef.current.get(id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      toastTimersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const showToast = useCallback(
    ({ heading, message, tone = "info", duration = 4_500, action }: ToastInput) => {
      const id = ++toastIdRef.current;
      setToasts((prev) => [...prev.slice(-3), { id, heading, message, tone, action }]);
      const schedule = (ms: number) => {
        const timer = window.setTimeout(() => {
          if (toastPausedRef.current) {
            schedule(1_200);
            return;
          }
          dismissToast(id);
        }, ms);
        toastTimersRef.current.set(id, timer);
      };
      schedule(duration);
    },
    [dismissToast],
  );

  useEffect(() => {
    return () => {
      for (const timer of toastTimersRef.current.values()) window.clearTimeout(timer);
      toastTimersRef.current.clear();
    };
  }, []);

  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (event: MediaQueryListEvent) => setSystemDark(event.matches);
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, []);

  const themePref: ThemePreference = settings?.theme ?? "dark";
  const resolvedDark = themePref === "dark" || (themePref === "system" && systemDark);

  useLayoutEffect(() => {
    document.documentElement.classList.toggle("dark", resolvedDark);
    document.documentElement.dataset.theme = resolvedDark ? "dark" : "light";
    const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
    if (meta) {
      meta.content = themePref === "system" ? "light dark" : resolvedDark ? "dark" : "light";
    }
  }, [resolvedDark, themePref]);

  const handleChangeTheme = useCallback(
    async (nextTheme: ThemePreference) => {
      setSettings((prev) => (prev ? { ...prev, theme: nextTheme } : prev));
      const res = await window.blushHub.updateSettings({ theme: nextTheme });
      if (!res?.ok) {
        showToast({ message: res?.error || "无法保存主题设置。", tone: "error" });
      }
    },
    [showToast],
  );

  const handleQuickToggleTheme = useCallback(() => {
    void handleChangeTheme(resolvedDark ? "light" : "dark");
  }, [handleChangeTheme, resolvedDark]);

  const settingsRef = useRef<PublicSettings | null>(settings);
  settingsRef.current = settings;

  const refreshToolsOnly = useCallback(async () => {
    const gen = authGenRef.current;
    const res = await window.blushHub.inspectTools();
    if (authGenRef.current !== gen) return;
    if (res?.ok) {
      setInspection(res);
      setInspectionError("");
      if (res.claudeDesktopProxy) setClaudeDesktopProxy(res.claudeDesktopProxy);
    } else {
      setInspectionError(typeof res?.error === "string" && res.error ? res.error : "本机客户端检测失败，请重试。");
    }
  }, []);

  const refreshCatalogAndTools = useCallback(
    async (showFeedback = false) => {
      const gen = authGenRef.current;
      setRefreshingTools(true);
      try {
        const [inspected, catalogRes] = await Promise.all([
          window.blushHub.inspectTools(),
          window.blushHub.getCatalog(),
        ]);
        if (authGenRef.current !== gen) return;

        const nextInspection = inspected?.ok ? inspected : null;
        if (nextInspection) {
          setInspection(nextInspection);
          setInspectionError("");
          if (nextInspection.claudeDesktopProxy) {
            setClaudeDesktopProxy(nextInspection.claudeDesktopProxy);
          }
        } else {
          setInspectionError(
            typeof inspected?.error === "string" && inspected.error ? inspected.error : "本机客户端检测失败。",
          );
        }

        let nextCatalog: CatalogData | null = null;
        let catalogOk = false;
        if (catalogRes?.ok && catalogRes.catalog) {
          catalogOk = true;
          nextCatalog = catalogRes.catalog;
          setCatalog(nextCatalog);
          setCatalogError("");
        } else {
          const safeErr =
            typeof catalogRes?.error === "string" && catalogRes.error.trim()
              ? catalogRes.error.trim()
              : "无法加载模型目录。";
          setCatalogError(safeErr);
        }

        if (nextCatalog || nextInspection) {
          setDrafts((prev) =>
            mergeDraftsFromCatalog(
              prev,
              settingsRef.current,
              nextCatalog,
              nextInspection,
              touchedFieldsRef.current,
            ),
          );
        }
        if (showFeedback) {
          if (nextInspection && catalogOk) {
            showToast({ message: "本机工具状态与模型目录已刷新。", duration: 2_400 });
          } else {
            showToast({
              heading: "刷新部分失败",
              message: !catalogOk
                ? typeof catalogRes?.error === "string" && catalogRes.error
                  ? catalogRes.error
                  : "模型目录拉取失败，请检查网络连接。"
                : "本机客户端检测未完成，请稍后重试。",
              tone: "error",
            });
          }
        }
      } finally {
        if (authGenRef.current === gen) {
          setRefreshingTools(false);
        }
      }
    },
    [showToast],
  );

  useEffect(() => {
    if (!catalog) return;
    setDrafts((prev) =>
      mergeDraftsFromCatalog(prev, settings, catalog, inspection, touchedFieldsRef.current),
    );
  }, [catalog, inspection, settings]);

  const signedInRef = useRef(false);

  useEffect(() => {
    let disposed = false;

    const unsubWindow = window.blushHub.onWindowState(({ maximized: isMax }) => {
      setMaximized(Boolean(isMax));
    });

    const unsubSettings = window.blushHub.onSettingsChange(({ settings: nextSettings, meta }) => {
      setSettings(nextSettings);
      setSettingsMeta(meta);
    });

    const unsubProxy = window.blushHub.onClaudeDesktopProxyChange((status) => {
      setClaudeDesktopProxy(status);
    });

    const unsubUpdater = window.blushHub.onUpdateStatus((status) => {
      setUpdateStatus(status);
    });

    const unsubAuth = window.blushHub.onAuthStatus((nextStatus) => {
      const wasSignedIn = signedInRef.current;
      const nextIdentity =
        nextStatus.state === "signed-in"
          ? `${nextStatus.origin || ""}:${nextStatus.accountId || nextStatus.user?.id || ""}`
          : "";
      const accountSwitched = nextIdentity !== lastAccountIdentityRef.current;
      signedInRef.current = nextStatus.state === "signed-in";
      setAuth(nextStatus);

      if (nextStatus.state === "signed-in") {
        if (!wasSignedIn || accountSwitched) {
          authGenRef.current += 1;
          lastAccountIdentityRef.current = nextIdentity;
          if (accountSwitched) {
            setCatalog(null);
            setCatalogError("");
            setDrafts(INITIAL_DRAFTS);
            touchedFieldsRef.current.clear();
          }
          void refreshCatalogAndTools(false);
        }
      } else {
        authGenRef.current += 1;
        lastAccountIdentityRef.current = "";
        setCatalog(null);
        setCatalogError("");
        setInspectionError("");
        setDrafts(INITIAL_DRAFTS);
        setBusyClients({});
        setBillingMounted(false);
        setActiveView("tools");
        touchedFieldsRef.current.clear();
      }
    });

    const unsubProgress = window.blushHub.onInstallProgress((progress) => {
      if (!progress) return;
      const specTitle =
        TOOL_SPECS.find((item) => item.installTarget === progress.target)?.title || progress.target;
      setInstallDrawer((prev) => {
        const nextLines = [...prev.lines];
        if (progress.line) {
          const prevLine = nextLines.at(-1) || "";
          if (
            progress.phase === "downloading" &&
            prevLine.startsWith("正在从") &&
            prevLine.includes("下载安装包：")
          ) {
            nextLines[nextLines.length - 1] = progress.line;
          } else {
            nextLines.push(progress.line);
            if (nextLines.length > 120) nextLines.shift();
          }
        }
        return {
          visible: true,
          target: progress.target,
          title: `客户端下载与安装 · ${specTitle}`,
          phase: progress.phase ?? prev.phase,
          percent:
            typeof progress.percent === "number" && Number.isFinite(progress.percent)
              ? progress.percent
              : progress.phase === "resolving" || progress.phase === "installing"
                ? null
                : prev.percent,
          lines: nextLines,
        };
      });
    });

    void Promise.all([
      window.blushHub.getSettings(),
      window.blushHub.getAuthStatus(),
      window.blushHub.getWindowState(),
      window.blushHub.getClaudeDesktopProxyStatus(),
      window.blushHub.getUpdateStatus(),
    ]).then(([settingsEnv, authStatus, winState, proxyStatus, initialUpdate]) => {
      if (disposed) return;
      setSettings(settingsEnv.settings);
      setSettingsMeta(settingsEnv.meta);
      setAuth(authStatus);
      setMaximized(Boolean(winState?.maximized));
      setClaudeDesktopProxy(proxyStatus);
      setUpdateStatus(initialUpdate);
      signedInRef.current = authStatus.state === "signed-in";
      if (authStatus.state === "signed-in") {
        lastAccountIdentityRef.current = `${authStatus.origin || ""}:${authStatus.accountId || authStatus.user?.id || ""}`;
        void refreshCatalogAndTools(false);
      }
    });

    return () => {
      disposed = true;
      unsubWindow();
      unsubSettings();
      unsubProxy();
      unsubUpdater();
      unsubAuth();
      unsubProgress();
    };
  }, [refreshCatalogAndTools]);

  const handleUpdateDraft = useCallback(
    <K extends ClientId>(clientId: K, patch: Partial<ToolSelectionsMap[K]>) => {
      for (const key of Object.keys(patch)) {
        touchedFieldsRef.current.add(`${clientId}.${key}`);
      }
      setDrafts((prev) => ({
        ...prev,
        [clientId]: { ...prev[clientId], ...patch },
      }));
    },
    [],
  );

  const handleTriggerInstall = useCallback(
    async (target: InstallerTarget, title: string) => {
      if (installingTarget) {
        showToast({ message: "当前已有客户端下载任务正在进行，请稍候。", tone: "error" });
        return;
      }
      setInstallingTarget(target);
      setInstallDrawer({
        visible: true,
        target,
        title: `正在准备下载 · ${title}`,
        phase: "resolving",
        percent: null,
        lines: [`准备下载并安装 ${title}，正在解析可用镜像与下载地址…`],
      });

      let finishedOk = false;
      try {
        const res = await window.blushHub.installTool(target);
        finishedOk = Boolean(res?.ok);
        if (res?.canceled) {
          setInstallDrawer(prev => ({ ...prev, visible: false }));
          return;
        }
        if (res?.inspection?.ok) {
          setInspection(res.inspection);
          if (res.inspection.claudeDesktopProxy) setClaudeDesktopProxy(res.inspection.claudeDesktopProxy);
        }
        if (res?.ok) {
          showToast({
            heading: res.openedStore
              ? "已打开系统商店安装页"
              : res.openedAppInstaller
                ? "已打开 Windows 应用安装器"
                : res.openedBrowser
                  ? "已打开官方下载页"
                  : `${title} 安装完成`,
            message: (res.openedStore
              ? "在弹出的 Microsoft Store 窗口点击「获取 / 安装」即可一键完成桌面端部署。"
              : res.openedAppInstaller
                ? "在弹出的 Windows 安装窗口点击「安装」即可完成离线部署。"
                : res.openedBrowser
                  ? "完成安装包引导后点击「刷新检测与模型目录」即可。"
                  : "桌面客户端安装完成并已自动创建桌面快捷方式。") + deploymentFeedback(res.restartResult),
            tone: res.restartResult?.ok === false ? "info" : "success",
          });
        } else {
          showToast({
            heading: `${title} 下载或安装未完成`,
            message: operationError(res?.error || "请查看进度面板说明后重试。", res?.restartResult),
            tone: "error",
          });
        }
      } finally {
        setInstallingTarget(null);
        setInstallDrawer((prev) =>
          prev.target === target
            ? {
                ...prev,
                phase: finishedOk ? "done" : "error",
                percent: finishedOk ? 100 : prev.percent,
              }
            : prev,
        );
      }
    },
    [installingTarget, showToast],
  );

  const handleInstallLocalFile = useCallback(
    async (target: InstallerTarget, title: string) => {
      if (installingTarget) return;
      setInstallingTarget(target);
      try {
        const res = await window.blushHub.installLocalToolFile(target);
        if (res?.inspection?.ok) {
          setInspection(res.inspection);
          if (res.inspection.claudeDesktopProxy) setClaudeDesktopProxy(res.inspection.claudeDesktopProxy);
        }
        if (res?.canceled) return;
        if (res?.ok) {
          showToast({
            heading: res.openedAppInstaller ? "已打开 Windows 应用安装器" : `${title} 安装完成`,
            message: (res.openedAppInstaller
              ? "在弹出的安装窗口点击「安装」即可完成离线部署。"
              : "离线安装包已部署完成并已自动创建桌面快捷方式。") + deploymentFeedback(res.restartResult),
            tone: res.restartResult?.ok === false ? "info" : "success",
          });
        } else {
          showToast({
            heading: "离线安装包部署未完成",
            message: operationError(res?.error || "请检查安装包文件是否完整。", res?.restartResult),
            tone: "error",
          });
        }
      } finally {
        setInstallingTarget(null);
      }
    },
    [installingTarget, showToast],
  );

  const handleCancelInstall = useCallback(async () => {
    const res = await window.blushHub.cancelInstall();
    if (!res?.ok) {
      showToast({ message: res?.error || "当前没有正在进行的安装任务。" });
      return;
    }
    setInstallDrawer((prev) => ({
      ...prev,
      lines: [...prev.lines.slice(-119), "正在取消当前下载与安装任务…"],
    }));
    showToast({ message: "已发送终止安装指令。" });
  }, [showToast]);

  const handleRestartTool = useCallback(
    async (clientId: ClientId, restart: boolean) => {
      const gen = authGenRef.current;
      const action = restart ? "重启" : "打开";
      setBusyClients(prev => ({ ...prev, [clientId]: restart ? "restarting" : "opening" }));
      try {
        const result: BasicActionResult & Partial<ClientRestartResult> & { inspection?: ToolsInspectionResult } = restart && clientId !== "claude-code"
          ? await window.blushHub.restartTool(clientId)
          : await window.blushHub.launchTool(clientId);
        if (authGenRef.current !== gen) return;
        if (result.inspection?.ok) setInspection(result.inspection);
        if (result.canceled) return;
        if (!result.ok) {
          showToast({ heading: action + "客户端失败", message: result.error || "请重试。", tone: "error" });
          return;
        }
        const message = restart && !result.wasDesktopRunning
          ? result.stoppedAppServerCount ? "已清理 Codex 桌面端残留的 app-server。" : "桌面客户端已退出。"
          : `已${action}桌面客户端。`;
        showToast({ message, tone: "success" });
        if (!result.inspection?.ok) void refreshToolsOnly().catch(() => {});
      } catch {
        showToast({ message: `${action}客户端失败，请重试。`, tone: "error" });
      } finally {
        setBusyClients(prev => {
          const next = { ...prev };
          delete next[clientId];
          return next;
        });
      }
    },
    [refreshToolsOnly, showToast],
  );

  const handleImportClient = useCallback(
    async (payload: ImportToolConfigPayload, title: string) => {
      const clientId = payload.clientId;
      const gen = authGenRef.current;
      setBusyClients((prev) => ({ ...prev, [clientId]: "importing" }));
      try {
        const res = await window.blushHub.importToolConfig(payload);
        if (authGenRef.current !== gen || res?.canceled) return;
        if (!res?.ok) {
          showToast({
            heading: "配置导入未完成",
            message: operationError(res?.error || "请检查网络或分组权限。", res?.restartResult, clientId),
            tone: "error",
          });
          return;
        }
        await refreshToolsOnly();
        const keyHint =
          res.keyMode === "dedicated_key"
            ? `已签发/复用专属持久密钥（${res.keyName}）`
            : res.keyMode === "custom_key"
              ? "已使用自定义持久 API Key"
              : "已自动适配桌面复合密钥与分组头路由";
        const extraHint = (res.restartHint || "") + restartFeedback(res.restartResult, clientId);
        const prefWarn = res.preferencesWarning ? `（${res.preferencesWarning}）` : "";
        showToast({
          heading: `${title} 配置导入成功`,
          message: `${keyHint}。${extraHint}${prefWarn}`,
          tone: res.restartResult?.ok === false ? "info" : "success",
          duration: 5_500,
        });
      } finally {
        setBusyClients((prev) => {
          const next = { ...prev };
          delete next[clientId];
          return next;
        });
      }
    },
    [refreshToolsOnly, showToast],
  );

  const handleRestoreClient = useCallback(
    async (target: ClientId | "all", mode: "backup" | "official") => {
      const gen = authGenRef.current;
      const official = mode === "official";
      const affected = TOOL_SPECS.filter((spec) => target === "all" || spec.id === target);
      const title = target === "all" ? "所有客户端" : affected[0].title;
      setBusyClients((prev) => {
        const next = { ...prev };
        for (const { id } of affected) next[id] = official ? "clearing" : "restoring";
        return next;
      });
      try {
        const res = official || target === "all"
          ? await window.blushHub.switchToOfficial(target)
          : await window.blushHub.restoreToolConfig(target);
        if (authGenRef.current !== gen || res?.canceled) return;
        if (!res?.ok) {
          showToast({
            heading: official ? "切回官方配置失败" : "还原失败",
            message: operationError(res?.error || "无法恢复配置。", res?.restartResult, target),
            tone: "error",
          });
          return;
        }
        if (signedInRef.current) await refreshToolsOnly();
        const proxyWarning = res.proxyCredentialsCleared === false;
        showToast({
          heading: official ? `${title}已切回官方配置` : `已还原 ${title} 配置`,
          message: (proxyWarning ? "Claude 桌面端本地代理凭据未完全清除，请重试。" : "") +
            restartFeedback(res.restartResult, target) +
            (official ? "请按提示登录官方账号。" : `已恢复至 ${formatDateTime(res.restoredFrom)} 的备份快照。`),
          tone: proxyWarning || res.restartResult?.ok === false ? "info" : "success",
        });
      } finally {
        setBusyClients((prev) => {
          const next = { ...prev };
          for (const { id } of affected) delete next[id];
          return next;
        });
      }
    },
    [refreshToolsOnly, showToast],
  );

  const handleToggleClaudeDesktopProxy = useCallback(
    async (action: "start" | "stop") => {
      const res = await window.blushHub.toggleClaudeDesktopProxy(action);
      if (res?.status) setClaudeDesktopProxy(res.status);
      if (res?.canceled) return;
      if (!res?.ok) {
        showToast({
          heading: action === "start" ? "启动本地路由失败" : "停止本地路由失败",
          message: operationError(res?.error || "请先为 Claude 桌面端导入本地路由配置。", res?.restartResult, "claude-desktop"),
          tone: "error",
        });
        return;
      }
      await refreshToolsOnly();
      showToast({
        message: (action === "start" ? "Claude 桌面端本地路由代理已启动。" : "Claude 桌面端本地路由代理已停止。") +
          restartFeedback(res.restartResult, "claude-desktop"),
        tone: res.restartResult?.ok === false ? "info" : "success",
      });
    },
    [refreshToolsOnly, showToast],
  );

  const handleRestartToApplyUpdate = useCallback(async () => {
    if (updateStatus?.phase === "installing") return;
    const res = await window.blushHub.restartToApplyUpdate({ interactive: false });
    if (res?.status) setUpdateStatus(res.status);
    if (!res?.ok && !res?.canceled) {
      showToast({
        heading: "重启更新未完成",
        message: res?.error || "请稍后重试或点击前往 GitHub 发行页手动下载。",
        tone: "error",
      });
    }
  }, [showToast, updateStatus?.phase]);

  useEffect(() => {
    if (updateStatus?.phase !== "ready" || !updateStatus.latestVersion) return;
    const readyVersion = updateStatus.latestVersion;
    if (notifiedReadyVersionRef.current === readyVersion) return;
    notifiedReadyVersionRef.current = readyVersion;
    setDismissedReadyVersion((prev) => (prev === readyVersion ? prev : null));
    showToast({
      heading: `BlushHub v${readyVersion} 已准备就绪`,
      message:
        updateStatus.updateMode === "asar"
          ? "增量更新包已在后台下载并校验完成，点击按钮即可自动重启升级。"
          : "新版本已在后台下载并校验完成，点击按钮即可自动重启升级。",
      tone: "success",
      duration: 14_000,
      action: {
        label: "立即重启更新",
        onClick: () => {
          void handleRestartToApplyUpdate();
        },
      },
    });
  }, [handleRestartToApplyUpdate, showToast, updateStatus?.latestVersion, updateStatus?.phase, updateStatus?.updateMode]);

  const handleOneClickUpdate = useCallback(
    async (options?: { interactive?: boolean }) => {
      if (updateStatus?.phase === "checking" || updateStatus?.phase === "downloading" || updateStatus?.phase === "installing") {
        return;
      }

      if (!options?.interactive && updateStatus?.phase === "ready") {
        await handleRestartToApplyUpdate();
        return;
      }

      // If we haven't checked yet (or no update cached), check mirrors + GitHub first and immediately download if newer!
      let resolvedSource = updateStatus?.source;
      let resolvedMode = updateStatus?.updateMode;
      if (!updateStatus?.hasUpdate) {
        const checked = await window.blushHub.checkForUpdates();
        if (checked?.status) {
          setUpdateStatus(checked.status);
          resolvedSource = checked.status.source;
          resolvedMode = checked.status.updateMode;
        }
        if (!checked?.ok) {
          showToast({
            heading: "检查更新未完成",
            message: checked?.error || "请检查网络连接或开启系统代理后重试。",
            tone: "error",
          });
          return;
        }
        if (!checked.hasUpdate) {
          showToast({
            heading: "当前已是最新版本",
            message: `本机版本 v${checked.status?.currentVersion || settingsMeta?.version || "0.2.7"} 已与官方最新版同步。`,
            tone: "success",
          });
          return;
        }
      }

      const isMirrorSource = resolvedSource === "mirror";
      const isAsarUpdate = !options?.interactive && resolvedMode === "asar";
      showToast({
        heading: isAsarUpdate
          ? isMirrorSource
            ? "正在从国内镜像增量热更"
            : "正在增量拉取核心更新包"
          : isMirrorSource
            ? "正在从国内镜像拉取新版本"
            : "正在从 GitHub 拉取新版本",
        message: isAsarUpdate
          ? "仅下载核心代码包，校验通过后自动替换并重启 BlushHub。"
          : "下载完成后将自动覆盖安装并重启 BlushHub。",
      });
      const dl = await window.blushHub.downloadAndInstallUpdate({
        interactive: Boolean(options?.interactive),
      });
      if (dl?.status) setUpdateStatus(dl.status);
      if (!dl?.ok && !dl?.canceled) {
        showToast({
          heading: "拉取更新未完成",
          message: dl?.error || "请稍后重试或点击前往 GitHub 发行页手动下载。",
          tone: "error",
        });
      }
    },
    [handleRestartToApplyUpdate, settingsMeta?.version, showToast, updateStatus?.hasUpdate, updateStatus?.phase, updateStatus?.source, updateStatus?.updateMode],
  );

  const handleCancelUpdate = useCallback(async () => {
    const res = await window.blushHub.cancelUpdateDownload();
    if (res?.ok) {
      showToast({ message: "已取消本次更新下载。" });
    }
  }, [showToast]);

  const openRechargeTab = useCallback((tab: RechargePanelTab) => {
    setBillingMounted(true);
    rechargeInitialTabRef.current = tab;
    setRechargeInitialTab(tab);
    setRechargeTabTrigger((n) => n + 1);
    setActiveView("recharge");
  }, []);

  const originHost = useMemo(() => {
    const raw = auth.origin || settingsMeta?.effectiveAuthOrigin || "https://blushapi.com";
    try {
      return new URL(raw).host;
    } catch {
      return "blushapi.com";
    }
  }, [auth.origin, settingsMeta?.effectiveAuthOrigin]);

  const signedIn = auth.state === "signed-in";
  const [unit, setUnit] = useState(defaultBalanceUnit);
  useEffect(() => {
    let active = true;
    setUnit(defaultBalanceUnit);
    if (signedIn) {
      void window.blushHub.getBalanceUnit().then(next => {
        if (active && next) setUnit(next);
      }).catch(() => {});
    }
    return () => { active = false; };
  }, [signedIn, auth.origin, auth.sessionGeneration]);
  const displayName =
    auth.user?.username ||
    auth.user?.email ||
    (auth.accountId ? `用户 #${auth.accountId}` : "已登录账号");
  const accountKey = `${auth.origin || "default"}:${auth.accountId || auth.user?.id || "anon"}`;

  return (
    <BlushTheme dark={resolvedDark}>
      <div className={s.appShell}>
        {/* Frameless 46px BlushNext Titlebar */}
        <header className={s.titlebar}>
          <div className={s.titleBrand}>
            <Brand size={20} />
            <strong>BlushHub</strong>
            <span className={s.titleOrigin}>{originHost}</span>
          </div>
          <div className={s.titleDrag} />
          <div className={s.titleControls}>
            <button
              type="button"
              className={s.titleUpdateBtn}
              data-highlight={updateStatus?.hasUpdate || updateStatus?.phase === "ready" ? "true" : "false"}
              disabled={
                updateStatus?.phase === "checking" ||
                updateStatus?.phase === "installing"
              }
              title={
                updateStatus?.phase === "downloading"
                  ? "点击取消当前更新下载"
                  : updateStatus?.phase === "ready"
                    ? "新版本已下载校验完成，点击立即重启更新"
                    : "点击自动从国内镜像或 GitHub 检查并拉取最新版本"
              }
              onClick={() => {
                if (updateStatus?.phase === "downloading") {
                  void handleCancelUpdate();
                } else if (updateStatus?.phase === "ready") {
                  void handleRestartToApplyUpdate();
                } else {
                  void handleOneClickUpdate({ interactive: false });
                }
              }}
            >
              {updateStatus?.phase === "checking" ? (
                <>
                  <RefreshCw size={12} />
                  <span>检查中…</span>
                </>
              ) : updateStatus?.phase === "downloading" ? (
                <>
                  <X size={12} />
                  <span>
                    取消更新{typeof updateStatus.percent === "number" ? ` (${updateStatus.percent}%)` : "…"}
                  </span>
                </>
              ) : updateStatus?.phase === "installing" ? (
                <>
                  <RefreshCw size={12} />
                  <span>正在重启升级…</span>
                </>
              ) : updateStatus?.phase === "ready" && updateStatus.latestVersion ? (
                <>
                  <RefreshCw size={12} />
                  <span>重启更新 v{updateStatus.latestVersion}</span>
                </>
              ) : updateStatus?.hasUpdate && updateStatus.latestVersion ? (
                <>
                  <ArrowDownToLine size={12} />
                  <span>更新 v{updateStatus.latestVersion}</span>
                </>
              ) : (
                <>
                  <RefreshCw size={12} />
                  <span>检查更新</span>
                </>
              )}
            </button>
            <IconAction
              label={resolvedDark ? "切换到浅色主题" : "切换到深色主题"}
              onClick={handleQuickToggleTheme}
            >
              {resolvedDark ? <Sun size={15} /> : <Moon size={15} />}
            </IconAction>
            <IconAction label="最小化窗口" onClick={() => void window.blushHub.windowMinimize()}>
              <Minus size={14} />
            </IconAction>
            <IconAction
              label={maximized ? "还原窗口" : "最大化窗口"}
              onClick={() => void window.blushHub.windowToggleMaximize()}
            >
              <Square size={12} />
            </IconAction>
            <IconAction
              className={s.winCloseBtn}
              label="关闭窗口"
              onClick={() => void window.blushHub.windowClose()}
            >
              <X size={15} />
            </IconAction>
          </div>
        </header>

        {updateStatus?.phase === "ready" &&
          updateStatus.latestVersion &&
          dismissedReadyVersion !== updateStatus.latestVersion && (
            <div className={s.updateReadyBanner} role="status" aria-live="polite">
              <div className={s.updateReadyCopy}>
                <span className={s.statusDot} data-tone="ok" />
                <span className={s.updateReadyTitle}>
                  BlushHub v{updateStatus.latestVersion} 已准备就绪
                  {updateStatus.updateMode === "asar" ? "（增量热更）" : ""}
                </span>
                <span className={s.updateReadyDesc}>
                  已在后台完成下载与 SHA-256 校验，重启后自动生效。
                </span>
              </div>
              <div className={s.updateReadyActions}>
                <Button
                  type="button"
                  size="1"
                  onClick={() => void handleRestartToApplyUpdate()}
                >
                  <RefreshCw size={13} />
                  立即重启更新
                </Button>
                <Button
                  type="button"
                  size="1"
                  variant="ghost"
                  color="gray"
                  onClick={() => setDismissedReadyVersion(updateStatus.latestVersion)}
                >
                  稍后
                </Button>
              </div>
            </div>
          )}

        {/* Main Workspace Body */}
        <div className={s.workspace} data-maximized={maximized ? "true" : "false"}>
          {signedIn && (
            <aside className={s.sidebar} aria-label="主导航">
              <nav className={s.navList}>
                <button
                  type="button"
                  className={s.navItem}
                  aria-current={activeView === "tools" ? "page" : undefined}
                  onClick={() => setActiveView("tools")}
                >
                  <Terminal size={15} />
                  <span>客户端接入</span>
                </button>
                <button
                  type="button"
                  className={s.navItem}
                  aria-current={activeView === "gpt-topup" ? "page" : undefined}
                  onClick={() => setActiveView("gpt-topup")}
                >
                  <Sparkles size={15} />
                  <span>GPT 账号代充</span>
                </button>
                <button
                  type="button"
                  className={s.navItem}
                  aria-current={activeView === "recharge" ? "page" : undefined}
                  onClick={() => {
                    setBillingMounted(true);
                    setActiveView("recharge");
                  }}
                >
                  <CreditCard size={15} />
                  <span>余额与充值</span>
                </button>
                <button
                  type="button"
                  className={s.navItem}
                  aria-current={activeView === "settings" ? "page" : undefined}
                  onClick={() => setActiveView("settings")}
                >
                  <SettingsIcon size={15} />
                  <span>连接与设置</span>
                </button>
              </nav>

              <div className={s.sidebarFooter}>
                <div className={s.accountCard}>
                  <div className={s.accountMeta}>
                    <span className={s.accountName} title={displayName}>
                      {displayName}
                    </span>
                    <span className={s.accountBalance} title={unit.name}>{formatBalance(auth.user?.balance, unit)}</span>
                  </div>
                  <Button
                    type="button"
                    variant="soft"
                    color="gray"
                    onClick={() => openRechargeTab("recharge")}
                  >
                    充值
                  </Button>
                </div>
              </div>
            </aside>
          )}

          <main className={s.canvas}>
            {!signedIn ? (
              <AuthStage
                auth={auth}
                clearing={Object.values(busyClients).includes("clearing")}
                onClearAll={() => void handleRestoreClient("all", "official")}
                settings={settings}
                settingsMeta={settingsMeta}
                onShowToast={showToast}
              />
            ) : (
              <>
                {activeView === "tools" && (
                  <ToolsView
                    unit={unit}
                    user={auth.user ?? null}
                    catalog={catalog}
                    catalogError={catalogError}
                    inspection={inspection}
                    inspectionError={inspectionError}
                    claudeDesktopProxy={claudeDesktopProxy}
                    refreshing={refreshingTools}
                    installingTarget={installingTarget}
                    installDrawer={installDrawer}
                    drafts={drafts}
                    busyClients={busyClients}
                    autoRestartClients={settings?.autoRestartClients ?? true}
                    onRestartTool={handleRestartTool}
                    onToolsChanged={refreshToolsOnly}
                    onUpdateDraft={handleUpdateDraft}
                    onImportClient={handleImportClient}
                    onRestoreClient={handleRestoreClient}
                    onRefreshAll={() => void refreshCatalogAndTools(true)}
                    onTriggerInstall={(target, title) => void handleTriggerInstall(target, title)}
                    onInstallLocalFile={(target, title) => void handleInstallLocalFile(target, title)}
                    onCancelInstall={() => void handleCancelInstall()}
                    onHideInstallDrawer={() =>
                      setInstallDrawer((prev) => (installingTarget ? prev : { ...prev, visible: false }))
                    }
                    onToggleClaudeDesktopProxy={handleToggleClaudeDesktopProxy}
                    onGotoRecharge={(tab) => openRechargeTab(tab)}
                  />
                )}
                {activeView === "gpt-topup" && (
                  <GptTopupView
                    key={`${accountKey}:${auth.sessionGeneration}`}
                    auth={auth}
                    onShowToast={showToast}
                  />
                )}
                {billingMounted && (
                  <BillingView
                    unit={unit}
                    key={accountKey}
                    hidden={activeView !== "recharge"}
                    user={auth.user ?? null}
                    accountKey={accountKey}
                    initialTab={rechargeInitialTab}
                    tabTriggerKey={rechargeTabTrigger}
                    onShowToast={showToast}
                  />
                )}
                {activeView === "settings" && (
                  <SettingsView
                    auth={auth}
                    settings={settings}
                    settingsMeta={settingsMeta}
                    updateStatus={updateStatus}
                    onOneClickUpdate={(opts) => void handleOneClickUpdate(opts)}
                    onRestartToApplyUpdate={() => void handleRestartToApplyUpdate()}
                    onCancelUpdate={() => void handleCancelUpdate()}
                    onChangeTheme={(theme) => void handleChangeTheme(theme)}
                    onShowToast={showToast}
                  />
                )}
              </>
            )}
          </main>
        </div>

        <ToastRegion
          toasts={toasts}
          onDismiss={dismissToast}
          onPauseChange={(paused) => {
            toastPausedRef.current = paused;
          }}
        />
      </div>
    </BlushTheme>
  );
}
