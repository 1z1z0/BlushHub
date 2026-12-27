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
  type InstallDrawerState,
} from "./components/ToolsView";
import {
  TOOL_SPECS,
  formatUsdBalance,
  modelMatchesClient,
  type ActiveView,
  type AppUpdateStatus,
  type AuthStatus,
  type CatalogData,
  type ClaudeDesktopProxyStatus,
  type ClientId,
  type InstallerTarget,
  type PublicSettings,
  type SettingsMeta,
  type ThemePreference,
  type ToastInput,
  type ToolSelectionsMap,
  type ToolsInspectionResult,
} from "./types/blushHub";
import s from "./App.module.css";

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

      next.codex.modelId = pick(next.codex.modelId, savedCodex?.modelId, inspected?.activeModel) || (models[0]?.id ?? "");
      next.codex.reviewModelId = pick(next.codex.reviewModelId, savedCodex?.reviewModelId);
      next.codex.subagentModelId = pick(next.codex.subagentModelId, savedCodex?.subagentModelId);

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

      next["claude-code"].modelId =
        pick(next["claude-code"].modelId, savedCC?.modelId, inspected?.activeModel) || (models[0]?.id ?? "");
      next["claude-code"].sonnetModelId = pick(next["claude-code"].sonnetModelId, savedCC?.sonnetModelId);
      next["claude-code"].opusModelId = pick(next["claude-code"].opusModelId, savedCC?.opusModelId);
      next["claude-code"].fableModelId = pick(next["claude-code"].fableModelId, savedCC?.fableModelId);
      next["claude-code"].haikuModelId = pick(next["claude-code"].haikuModelId, savedCC?.haikuModelId);
      next["claude-code"].subagentModelId = pick(next["claude-code"].subagentModelId, savedCC?.subagentModelId);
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

      next["claude-desktop"].sonnetModelId =
        pick(next["claude-desktop"].sonnetModelId, savedCD?.sonnetModelId) || (models[0]?.id ?? "");
      next["claude-desktop"].opusModelId = pick(next["claude-desktop"].opusModelId, savedCD?.opusModelId);
      next["claude-desktop"].fableModelId = pick(next["claude-desktop"].fableModelId, savedCD?.fableModelId);
      next["claude-desktop"].haikuModelId = pick(next["claude-desktop"].haikuModelId, savedCD?.haikuModelId);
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
  const [claudeDesktopProxy, setClaudeDesktopProxy] = useState<ClaudeDesktopProxyStatus | null>(null);
  const [refreshingTools, setRefreshingTools] = useState(false);

  const [installingTarget, setInstallingTarget] = useState<InstallerTarget | null>(null);
  const [installDrawer, setInstallDrawer] = useState<InstallDrawerState>(INITIAL_INSTALL_DRAWER);
  const [drafts, setDrafts] = useState<ToolSelectionsMap>(INITIAL_DRAFTS);
  const [updateStatus, setUpdateStatus] = useState<AppUpdateStatus | null>(null);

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
    ({ heading, message, tone = "info", duration = 4_500 }: ToastInput) => {
      const id = ++toastIdRef.current;
      setToasts((prev) => [...prev.slice(-3), { id, heading, message, tone }]);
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
    const res = await window.blushHub.inspectTools();
    if (res?.ok) {
      setInspection(res);
      if (res.claudeDesktopProxy) setClaudeDesktopProxy(res.claudeDesktopProxy);
    }
  }, []);

  const refreshCatalogAndTools = useCallback(
    async (showFeedback = false) => {
      setRefreshingTools(true);
      try {
        const [inspected, catalogRes] = await Promise.all([
          window.blushHub.inspectTools(),
          window.blushHub.getCatalog(),
        ]);
        const nextInspection = inspected?.ok ? inspected : null;
        if (nextInspection) {
          setInspection(nextInspection);
          if (nextInspection.claudeDesktopProxy) {
            setClaudeDesktopProxy(nextInspection.claudeDesktopProxy);
          }
        }

        let nextCatalog: CatalogData | null = null;
        if (catalogRes?.ok && catalogRes.catalog) {
          nextCatalog = catalogRes.catalog;
          setCatalog(nextCatalog);
          setCatalogError("");
        } else {
          setCatalogError(catalogRes?.error || "无法加载模型目录。");
        }

        setDrafts((prev) =>
          mergeDraftsFromCatalog(
            prev,
            settingsRef.current,
            nextCatalog,
            nextInspection,
            touchedFieldsRef.current,
          ),
        );
        if (showFeedback) {
          showToast({ message: "本机工具状态与模型目录已刷新。", duration: 2_400 });
        }
      } finally {
        setRefreshingTools(false);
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
      signedInRef.current = nextStatus.state === "signed-in";
      setAuth(nextStatus);

      if (nextStatus.state === "signed-in") {
        if (!wasSignedIn) {
          void refreshCatalogAndTools(false);
        }
      } else {
        setCatalog(null);
        setCatalogError("");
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
            message: res.openedStore
              ? "在弹出的 Microsoft Store 窗口点击「获取 / 安装」即可一键完成桌面端部署。"
              : res.openedAppInstaller
                ? "在弹出的 Windows 安装窗口点击「安装」即可完成离线部署。"
                : res.openedBrowser
                  ? "完成安装包引导后点击「刷新检测与模型目录」即可。"
                  : "桌面客户端安装完成并已自动创建桌面快捷方式，现在可直接一键导入配置并启动客户端。",
            tone: "success",
          });
        } else {
          showToast({
            heading: `${title} 下载或安装未完成`,
            message: res?.error || "请查看进度面板说明后重试。",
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
            message: res.openedAppInstaller
              ? "在弹出的安装窗口点击「安装」即可完成离线部署。"
              : "离线安装包已部署完成并已自动创建桌面快捷方式，现在可直接一键导入配置。",
            tone: "success",
          });
        } else {
          showToast({
            heading: "离线安装包部署未完成",
            message: res?.error || "请检查安装包文件是否完整。",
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
    setInstallDrawer((prev) => ({
      ...prev,
      lines: [...prev.lines.slice(-119), "正在取消当前下载与安装任务…"],
    }));
    await window.blushHub.cancelInstall();
    showToast({ message: "已发送终止安装指令。" });
  }, [showToast]);

  const handleToggleClaudeDesktopProxy = useCallback(
    async (action: "start" | "stop") => {
      const res = await window.blushHub.toggleClaudeDesktopProxy(action);
      if (res?.status) setClaudeDesktopProxy(res.status);
      if (!res?.ok) {
        showToast({
          heading: action === "start" ? "启动本地路由失败" : "停止本地路由失败",
          message: res?.error || "请先为 Claude 桌面端导入本地路由配置。",
          tone: "error",
        });
        return;
      }
      await refreshToolsOnly();
      showToast({
        message: action === "start" ? "Claude 桌面端本地路由代理已启动。" : "Claude 桌面端本地路由代理已停止。",
        tone: "success",
      });
    },
    [refreshToolsOnly, showToast],
  );

  const handleOneClickUpdate = useCallback(
    async (options?: { interactive?: boolean }) => {
      if (updateStatus?.phase === "checking" || updateStatus?.phase === "downloading" || updateStatus?.phase === "installing") {
        return;
      }

      // If we haven't checked yet (or no update cached), check GitHub first and immediately download if newer!
      if (!updateStatus?.hasUpdate) {
        const checked = await window.blushHub.checkForUpdates();
        if (checked?.status) setUpdateStatus(checked.status);
        if (!checked?.ok) {
          showToast({
            heading: "检查 GitHub 更新未完成",
            message: checked?.error || "请检查网络连接或开启系统代理后重试。",
            tone: "error",
          });
          return;
        }
        if (!checked.hasUpdate) {
          showToast({
            heading: "当前已是最新版本",
            message: `本机版本 v${checked.status?.currentVersion || settingsMeta?.version || "0.2.0"} 已与 GitHub 最新版同步。`,
            tone: "success",
          });
          return;
        }
      }

      showToast({
        heading: "正在从 GitHub 拉取新版本",
        message: "下载完成后将自动覆盖安装并重启 BlushHub。",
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
    [settingsMeta?.version, showToast, updateStatus?.hasUpdate, updateStatus?.phase],
  );

  const handleCancelUpdate = useCallback(async () => {
    await window.blushHub.cancelUpdateDownload();
    showToast({ message: "已取消本次更新下载。" });
  }, [showToast]);

  const openRechargeTab = useCallback((tab: RechargePanelTab) => {
    setBillingMounted(true);
    if (rechargeInitialTabRef.current !== tab) {
      rechargeInitialTabRef.current = tab;
      setRechargeInitialTab(tab);
      setRechargeTabTrigger((n) => n + 1);
    }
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
              data-highlight={updateStatus?.hasUpdate ? "true" : "false"}
              disabled={
                updateStatus?.phase === "checking" ||
                updateStatus?.phase === "downloading" ||
                updateStatus?.phase === "installing"
              }
              title="点击自动从 GitHub 检查并拉取最新版本"
              onClick={() => void handleOneClickUpdate({ interactive: false })}
            >
              {updateStatus?.phase === "checking" ? (
                <>
                  <RefreshCw size={12} />
                  <span>检查中…</span>
                </>
              ) : updateStatus?.phase === "downloading" ? (
                <>
                  <ArrowDownToLine size={12} />
                  <span>
                    更新中{typeof updateStatus.percent === "number" ? ` ${updateStatus.percent}%` : "…"}
                  </span>
                </>
              ) : updateStatus?.phase === "installing" ? (
                <>
                  <RefreshCw size={12} />
                  <span>正在重启升级…</span>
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
                    <span className={s.accountBalance}>{formatUsdBalance(auth.user?.balance)}</span>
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
                settings={settings}
                settingsMeta={settingsMeta}
                onShowToast={showToast}
              />
            ) : (
              <>
                {activeView === "tools" && (
                  <ToolsView
                    user={auth.user ?? null}
                    catalog={catalog}
                    catalogError={catalogError}
                    inspection={inspection}
                    claudeDesktopProxy={claudeDesktopProxy}
                    refreshing={refreshingTools}
                    installingTarget={installingTarget}
                    installDrawer={installDrawer}
                    drafts={drafts}
                    onUpdateDraft={handleUpdateDraft}
                    onRefreshAll={() => void refreshCatalogAndTools(true)}
                    onRefreshToolsOnly={refreshToolsOnly}
                    onTriggerInstall={(target, title) => void handleTriggerInstall(target, title)}
                    onInstallLocalFile={(target, title) => void handleInstallLocalFile(target, title)}
                    onCancelInstall={() => void handleCancelInstall()}
                    onHideInstallDrawer={() =>
                      setInstallDrawer((prev) => (installingTarget ? prev : { ...prev, visible: false }))
                    }
                    onToggleClaudeDesktopProxy={(action) => void handleToggleClaudeDesktopProxy(action)}
                    onGotoRecharge={(tab) => openRechargeTab(tab)}
                    onShowToast={showToast}
                  />
                )}
                {activeView === "gpt-topup" && (
                  <GptTopupView
                    onShowToast={showToast}
                  />
                )}
                {billingMounted && (
                  <BillingView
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
