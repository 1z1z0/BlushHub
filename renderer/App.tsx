import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button } from "@radix-ui/themes";
import {
  CreditCard,
  Minus,
  Moon,
  Settings as SettingsIcon,
  Square,
  Sun,
  Terminal,
  X,
} from "lucide-react";
import { BlushTheme, Brand, IconAction } from "./ui/Blush";
import type { RechargePanelTab } from "./ui/RechargePanel";
import { AuthStage } from "./components/AuthStage";
import { BillingView } from "./components/BillingView";
import { SettingsView } from "./components/SettingsView";
import { ToastRegion, type ToastItem } from "./components/ToastRegion";
import {
  ToolsView,
  type InstallDrawerState,
  type ToolsDraftMap,
} from "./components/ToolsView";
import {
  TOOL_SPECS,
  formatUsdBalance,
  modelMatchesClient,
  type ActiveView,
  type AuthStatus,
  type CatalogData,
  type ClientId,
  type PublicSettings,
  type SettingsMeta,
  type ThemePreference,
  type ToastInput,
  type ToolSelection,
  type ToolsInspectionResult,
} from "./types/blushHub";
import s from "./App.module.css";

const INITIAL_DRAFTS: ToolsDraftMap = {
  codex: { groupId: null, modelId: "" },
  claude: { groupId: null, modelId: "", opusModelId: "", haikuModelId: "", useAntigravityRoute: false },
  antigravity: { groupId: null, modelId: "" },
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
  current: ToolsDraftMap,
  settings: PublicSettings | null,
  catalog: CatalogData | null,
  inspection: ToolsInspectionResult | null,
  preserveClaudeRoute: boolean,
): ToolsDraftMap {
  const saved = settings?.toolSelections;
  const next: ToolsDraftMap = {
    codex: { ...current.codex },
    claude: {
      ...current.claude,
      useAntigravityRoute:
        !preserveClaudeRoute && typeof settings?.claudeUseAntigravityRoute === "boolean"
          ? settings.claudeUseAntigravityRoute
          : current.claude.useAntigravityRoute,
    },
    antigravity: { ...current.antigravity },
  };

  for (const spec of TOOL_SPECS) {
    const clientId = spec.id;
    const savedTool = saved?.[clientId];
    const draft = next[clientId];
    const inspectedModel = inspection?.tools?.[clientId]?.config?.activeModel || "";
    const compatibleGroups = (catalog?.groups ?? []).filter((g) =>
      g.models.some((m) => modelMatchesClient(m, clientId)),
    );
    if (!compatibleGroups.length) continue;

    const preferredGroupIds = [draft.groupId, savedTool?.groupId, catalog?.activeGroupId].filter(
      (id): id is number => typeof id === "number" && id > 0,
    );
    const chosenGroup =
      preferredGroupIds.map((gid) => compatibleGroups.find((g) => g.id === gid)).find(Boolean) ??
      compatibleGroups[0];
    draft.groupId = chosenGroup.id;

    const compatibleModels = chosenGroup.models.filter((m) => modelMatchesClient(m, clientId));
    const preferredModels = [draft.modelId, savedTool?.modelId, inspectedModel].filter(Boolean);
    const chosenModel =
      preferredModels.map((mid) => compatibleModels.find((m) => m.id === mid)).find(Boolean) ??
      compatibleModels[0];
    draft.modelId = chosenModel?.id ?? "";

    if (clientId === "claude") {
      const opusCandidate = draft.opusModelId || savedTool?.opusModelId || "";
      const haikuCandidate = draft.haikuModelId || savedTool?.haikuModelId || "";
      next.claude.opusModelId = compatibleModels.some((m) => m.id === opusCandidate) ? opusCandidate : "";
      next.claude.haikuModelId = compatibleModels.some((m) => m.id === haikuCandidate) ? haikuCandidate : "";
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
  const claudeRouteTouchedRef = useRef(false);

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
  const [refreshingTools, setRefreshingTools] = useState(false);

  const [installingTarget, setInstallingTarget] = useState<ClientId | null>(null);
  const [installDrawer, setInstallDrawer] = useState<InstallDrawerState>(INITIAL_INSTALL_DRAWER);
  const [drafts, setDrafts] = useState<ToolsDraftMap>(INITIAL_DRAFTS);

  const [systemDark, setSystemDark] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia("(prefers-color-scheme: dark)").matches : true,
  );

  // Toast state with pause-on-hover/focus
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
    ({ heading, message, tone = "info", duration = 4_200 }: ToastInput) => {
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

  // Listen to OS color-scheme changes
  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (event: MediaQueryListEvent) => setSystemDark(event.matches);
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, []);

  const themePref: ThemePreference = settings?.theme ?? "dark";
  const resolvedDark = themePref === "dark" || (themePref === "system" && systemDark);

  // Mirror resolved theme synchronously before paint alongside BlushTheme's ThemeSync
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

  // Ref mirrors latest settings/inspection for catalog sync without stale closures
  const settingsRef = useRef<PublicSettings | null>(settings);
  settingsRef.current = settings;

  const refreshToolsOnly = useCallback(async () => {
    const res = await window.blushHub.inspectTools();
    if (res?.ok) {
      setInspection(res);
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
        if (nextInspection) setInspection(nextInspection);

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
            claudeRouteTouchedRef.current,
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

  // Sync drafts if settings arrive after catalog without overwriting unsaved user toggles
  useEffect(() => {
    if (!catalog) return;
    setDrafts((prev) =>
      mergeDraftsFromCatalog(prev, settings, catalog, inspection, claudeRouteTouchedRef.current),
    );
  }, [catalog, inspection, settings]);

  // Bootstrap IPC & subscriptions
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
        claudeRouteTouchedRef.current = false;
      }
    });

    const unsubProgress = window.blushHub.onInstallProgress((progress) => {
      if (!progress) return;
      const specTitle = TOOL_SPECS.find((item) => item.id === progress.target)?.title || progress.target;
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
    ]).then(([settingsEnv, authStatus, winState]) => {
      if (disposed) return;
      setSettings(settingsEnv.settings);
      setSettingsMeta(settingsEnv.meta);
      setAuth(authStatus);
      setMaximized(Boolean(winState?.maximized));
      signedInRef.current = authStatus.state === "signed-in";
      if (authStatus.state === "signed-in") {
        void refreshCatalogAndTools(false);
      }
    });

    return () => {
      disposed = true;
      unsubWindow();
      unsubSettings();
      unsubAuth();
      unsubProgress();
    };
  }, [refreshCatalogAndTools]);

  const handleUpdateDraft = useCallback(
    (clientId: ClientId, patch: Partial<ToolSelection> & { useAntigravityRoute?: boolean }) => {
      if (clientId === "claude" && typeof patch.useAntigravityRoute === "boolean") {
        claudeRouteTouchedRef.current = true;
      }
      setDrafts((prev) => ({
        ...prev,
        [clientId]: { ...prev[clientId], ...patch },
      }));
    },
    [],
  );

  const handleTriggerInstall = useCallback(
    async (target: ClientId, title: string) => {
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
        if (res?.inspection?.ok) setInspection(res.inspection);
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
                  : "桌面客户端安装状态已自动更新，现在可直接一键导入配置并启动客户端。",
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
    async (target: ClientId, title: string) => {
      if (installingTarget) return;
      setInstallingTarget(target);
      try {
        const res = await window.blushHub.installLocalToolFile(target);
        if (res?.inspection?.ok) setInspection(res.inspection);
        if (res?.canceled) return;
        if (res?.ok) {
          showToast({
            heading: res.openedAppInstaller ? "已打开 Windows 应用安装器" : `${title} 安装完成`,
            message: res.openedAppInstaller
              ? "在弹出的安装窗口点击「安装」即可完成离线部署。"
              : "离线安装包已部署完成，现在可直接一键导入配置。",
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
                    onGotoRecharge={(tab) => openRechargeTab(tab)}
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
