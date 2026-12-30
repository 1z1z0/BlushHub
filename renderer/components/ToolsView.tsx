import { useEffect, useRef, useState } from "react";
import { Button, SegmentedControl, Select, Spinner, Switch, TextField } from "@radix-ui/themes";
import {
  Check,
  ChevronRight,
  Download,
  ExternalLink,
  FolderOpen,
  Play,
  Power,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Square,
  Ticket,
  Wallet,
  X,
} from "lucide-react";
import anthropicIcon from "../ui/brand-icons/anthropic.svg";
import googleIcon from "../ui/brand-icons/google.svg";
import openaiIcon from "../ui/brand-icons/openai.svg";
import {
  TOOL_SPECS,
  formatDateTime,
  formatRate,
  formatBalance,
  type BalanceUnit,
  isClaudeSafeModelId,
  modelMatchesClient,
  restartFeedback,
  operationError,
  type AntigravityWireProtocol,
  type CatalogData,
  type CatalogGroup,
  type CatalogModel,
  type ClaudeDesktopMode,
  type ClaudeDesktopProxyStatus,
  type ClientId,
  type ClientProcessStatus,
  type CodexI18nResult,
  type CodexReasoningEffort,
  type ImportToolConfigPayload,
  type InstallProgressEvent,
  type InstallerTarget,
  type ToolSelectionsMap,
  type ToolsInspectionResult,
  type UserProfile,
} from "../types/blushHub";
import s from "../App.module.css";

const BRAND_ICONS: Record<"openai" | "anthropic" | "google", string> = {
  openai: openaiIcon,
  anthropic: anthropicIcon,
  google: googleIcon,
};

const EMPTY_SENTINEL = "__none__";

function CodexI18nPanel({ busy, setBusy, active, installed, onChanged }: {
  busy: boolean;
  installed: boolean;
  setBusy: (value: boolean) => void;
  active?: boolean;
  onChanged: () => Promise<void>;
}) {
  const [report, setReport] = useState<CodexI18nResult>();
  const [message, setMessage] = useState("");
  const [confirm, setConfirm] = useState(false);
  const { network, cache, backup, running, locked, storage } = report ?? {};
  const checked = useRef(false);
  useEffect(() => {
    if (!installed) checked.current = false;
    if (!installed || busy || checked.current) return;
    checked.current = true;
    void run("check");
  }, [installed, busy]);

  async function run(action: "check" | "fix" | "restore" | "move" | "initialize") {
    setConfirm(false);
    setBusy(true);
    setMessage("");
    try {
      let moved = false;
      if (action === "initialize") {
        const launch = await window.blushHub.launchTool("codex");
        if (!launch.ok) {
          setMessage(launch.error || "无法打开 Codex。");
          return;
        }
        void onChanged().catch(() => {});
      } else if (action !== "check") {
        const result = action === "fix"
          ? await window.blushHub.applyCodexI18nFix()
          : action === "move"
            ? await window.blushHub.moveCodexToSystemDrive()
            : await window.blushHub.restoreCodexI18nBackup();
        if (result.canceled) return;
        moved = action === "move" && result.ok;
        const sysDrive = result.storage?.systemDrive || storage?.systemDrive || "C:";
        const detail = !result.ok ? result.error || "操作未完成，请重试。" : (action === "restore" ? "已还原本地存储。" :
          action === "move"
            ? (result.unchanged
              ? `Codex 已位于系统盘（${sysDrive}），无需迁移。`
              : `已将 Codex 迁移至系统盘（${sysDrive}）。`)
            : (result.unchanged ? "缓存已启用。" : "已备份并写入缓存。") +
              "必要时请在 Settings → General → Language 中选择简体中文。");
        setMessage(result.ok ? detail + restartFeedback(result.restartResult) : operationError(detail, result.restartResult));
        void onChanged().catch(() => {});
      }
      const next = await window.blushHub.diagnoseCodexI18n();
      setReport(next);
      if ((moved || action === "initialize") && next.readable && !next.storage?.crossDrive) {
        setMessage(previous => previous + "本地数据已就绪，可以直接点击「一键修复中文」。");
      }
    } catch {
      setMessage("无法完成操作，请重新检测或重启 BlushHub。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={s.groupRow}>
      <div className={s.rowCopy} aria-live="polite">
        <span className={s.rowTitle}>中文界面修复（DNS 污染绕过）</span>
        <span className={s.rowDesc}>自动备份并更新本地语言开关。联网刷新可能覆盖修复。</span>
        {report && (
          <div className={s.rowTitleLine}>
            <span className={s.statusChip} title={report.dir ?? undefined}>
              <span className={s.statusDot} data-tone={report.readable && !storage?.crossDrive ? "ok" : "warn"} />
              {report.readable ? "数据可读" : report.exists ? "数据不可读" : "未找到目录"}
            </span>
            {storage?.crossDrive && (
              <span
                className={s.statusChip}
                title={storage.localCacheRealPath ?? storage.packageVolume ?? undefined}
              >
                <span className={s.statusDot} data-tone="warn" />
                非系统盘 · {storage.isWpSystem ? `${storage.actualDrive || "非系统盘"}\\WpSystem` : (storage.actualDrive || "跨盘")}
              </span>
            )}
            {network && <span className={s.statusChip} title={network.addresses?.join(", ")}>
              <span className={s.statusDot} data-tone={network.reachable && !network.suspicious ? "ok" : "warn"} />
              ab.chatgpt.com {network.suspicious ? "解析异常" : !network.dns ? "DNS 失败" : network.reachable ? `HTTPS 可达 · ${network.httpStatus}` : "HTTPS 不可达"}
            </span>}
            {cache && <span className={s.statusChip}>
              enable_i18n {cache.total ? `${cache.enabled}/${cache.total} 已启用` : "暂无缓存"}
            </span>}
            <span className={s.statusChip} title={backup?.path}>
              {backup ? "备份 " + formatDateTime(new Date(backup.at).toISOString()) : "暂无备份"}
            </span>
          </div>
        )}
        {(active || running || locked) && <span className={s.hintNote}>请先保存工作。操作时会安全关闭运行中的 Codex，等待数据锁释放，完成后自动重新打开。</span>}
        {!storage?.crossDrive && storage?.defaultVolumeIsSystem === false && report?.code === "NOT_FOUND" && (
          <span className={s.hintNote}>
            提示：当前 Windows「新应用默认保存位置」为 {storage.defaultVolume || "非系统盘"}。通过 BlushHub 安装 Codex 时会自动部署到系统盘（{storage.systemDrive || "C:"}）；若从微软商店安装，请先改回系统盘以免触发跨盘 EXDEV 导致无法缓存。
          </span>
        )}
        {message && <span className={s.hintNote}>{message}</span>}
        {report?.code === "NOT_FOUND" && installed
          ? <span className={s.hintNote}>首次使用需要打开 Codex 完成登录，返回后即可检测本地数据。</span>
          : report?.error && report.error !== message && <span className={s.hintNote}>{report.error}</span>}
        {confirm && <span className={s.hintNote}>将覆盖此备份之后的全部本地存储更改，确认还原？</span>}
      </div>
      <div className={s.rowControls}>
        {confirm ? <>
          <Button variant="soft" color="gray" onClick={() => setConfirm(false)}>取消</Button>
          <Button color="red" disabled={busy} onClick={() => void run("restore")}>确认还原</Button>
        </> : <>
          <Button variant="soft" color="gray" disabled={busy} onClick={() => void run("check")}>
            {busy ? <Spinner size="1" /> : <RefreshCw size={14} />}检测
          </Button>
          {installed && report?.code === "NOT_FOUND" && (
            <Button disabled={busy} onClick={() => void run("initialize")}>
              <Play size={14} />打开 Codex 初始化
            </Button>
          )}
          {storage?.crossDrive && storage.canMovePackage && (
            <Button disabled={busy} onClick={() => void run("move")}>
              迁移到 {storage.systemDrive || "C:"} 盘
            </Button>
          )}
          {storage?.crossDrive && (
            <Button
              variant="soft"
              color="gray"
              disabled={busy}
              onClick={() => void window.blushHub.openWindowsSettings("savelocations")}
            >
              打开存储设置
            </Button>
          )}
          <Button disabled={busy || !!storage?.crossDrive || (report?.ok === false && !running && !locked)} onClick={() => void run("fix")}>一键修复中文</Button>
          <Button variant="soft" color="gray" disabled={busy || !backup} onClick={() => setConfirm(true)}>
            <RotateCcw size={14} />还原备份
          </Button>
        </>}
      </div>
    </div>
  );
}

export interface InstallDrawerState {
  visible: boolean;
  target: InstallerTarget | null;
  title: string;
  phase: InstallProgressEvent["phase"] | null;
  percent: number | null;
  lines: string[];
}

export type ClientBusyAction = "importing" | "restoring" | "clearing" | "opening" | "restarting";

interface ToolsViewProps {
  unit: BalanceUnit;
  user: UserProfile | null;
  catalog: CatalogData | null;
  catalogError: string;
  inspection: ToolsInspectionResult | null;
  inspectionError: string;
  claudeDesktopProxy: ClaudeDesktopProxyStatus | null;
  refreshing: boolean;
  installingTarget: InstallerTarget | null;
  installDrawer: InstallDrawerState;
  drafts: ToolSelectionsMap;
  busyClients: Partial<Record<ClientId, ClientBusyAction>>;
  onUpdateDraft: <K extends ClientId>(clientId: K, patch: Partial<ToolSelectionsMap[K]>) => void;
  onImportClient: (payload: ImportToolConfigPayload, title: string) => Promise<void>;
  onRestoreClient: (target: ClientId | "all", mode: "backup" | "official") => Promise<void>;
  onRefreshAll: () => void;
  onTriggerInstall: (target: InstallerTarget, title: string) => void;
  onInstallLocalFile: (target: InstallerTarget, title: string) => void;
  onCancelInstall: () => void;
  onHideInstallDrawer: () => void;
  onToggleClaudeDesktopProxy: (action: "start" | "stop") => Promise<void>;
  onGotoRecharge: (tab: "recharge" | "redeem") => void;
  autoRestartClients: boolean;
  onRestartTool: (clientId: ClientId, restart: boolean) => Promise<void>;
  onToolsChanged: () => Promise<void>;
}

function dedupeCompatibleModels(
  group: CatalogGroup | null,
  clientId: ClientId,
  wireProtocol?: AntigravityWireProtocol,
): CatalogModel[] {
  if (!group) return [];
  const seen = new Set<string>();
  return group.models.filter((model) => {
    if (!modelMatchesClient(model, clientId, { wireProtocol }) || seen.has(model.id)) return false;
    seen.add(model.id);
    return true;
  });
}

function toggleModelInList(current: string[], modelId: string, lockedId: string): string[] {
  if (modelId === lockedId) return current;
  const set = new Set(current);
  if (set.has(modelId)) {
    set.delete(modelId);
  } else {
    set.add(modelId);
  }
  if (lockedId) set.add(lockedId);
  return [...set];
}

export function ToolsView({
  unit,
  user,
  catalog,
  catalogError,
  inspection,
  inspectionError,
  claudeDesktopProxy,
  refreshing,
  installingTarget,
  installDrawer,
  drafts,
  busyClients,
  onUpdateDraft,
  onImportClient,
  onRestoreClient,
  onRefreshAll,
  onTriggerInstall,
  onInstallLocalFile,
  onCancelInstall,
  onHideInstallDrawer,
  onToggleClaudeDesktopProxy,
  onGotoRecharge,
  autoRestartClients,
  onRestartTool,
  onToolsChanged,
}: ToolsViewProps) {
  const [togglingProxy, setTogglingProxy] = useState(false);
  const [codexBusy, setCodexBusy] = useState(false);
  const [processes, setProcesses] = useState<Record<ClientId, ClientProcessStatus>>();
  useEffect(() => {
    setProcesses(undefined);
    if (inspection?.runtime?.platform !== "win32") return;
    let disposed = false;
    let pending = false;
    async function refreshProcesses() {
      if (document.hidden || pending) return;
      pending = true;
      try {
        const next = await window.blushHub.inspectClientProcesses();
        if (!disposed) setProcesses(next);
      } catch {
        // Keep the last successful inspection and retry on the next tick.
      } finally {
        pending = false;
      }
    }
    const timer = window.setInterval(refreshProcesses, 5000);
    document.addEventListener("visibilitychange", refreshProcesses);
    window.addEventListener("focus", refreshProcesses);
    return () => {
      disposed = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshProcesses);
      window.removeEventListener("focus", refreshProcesses);
    };
  }, [inspection]);
  const logPreRef = useRef<HTMLPreElement>(null);

  useEffect(() => {
    const el = logPreRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [installDrawer.lines]);

  const subsCount = Array.isArray(user?.activeSubscriptions) ? user.activeSubscriptions.length : 0;
  const safeCatalogError = typeof catalogError === "string" ? catalogError : "";
  let catalogSummary = refreshing ? "正在同步可用模型分组…" : "暂未获取到模型分组";
  if (catalog?.groups?.length) {
    const totalModels = new Set(catalog.groups.flatMap((g) => g.models.map((m) => m.id))).size;
    catalogSummary = safeCatalogError
      ? `上次刷新失败（${safeCatalogError}），当前显示缓存的 ${catalog.groups.length} 个分组 · ${totalModels} 款模型`
      : `已同步 ${catalog.groups.length} 个可用模型分组 · 共 ${totalModels} 款模型可供一键导入`;
  } else if (safeCatalogError) {
    catalogSummary = safeCatalogError;
  }

  async function handleProxyToggle(action: "start" | "stop") {
    setTogglingProxy(true);
    try {
      await onToggleClaudeDesktopProxy(action);
    } finally {
      setTogglingProxy(false);
    }
  }

  const showProgressBar =
    Boolean(installingTarget) ||
    installDrawer.percent !== null ||
    installDrawer.phase === "resolving" ||
    installDrawer.phase === "downloading" ||
    installDrawer.phase === "verifying" ||
    installDrawer.phase === "installing";

  return (
    <section className={s.pageRail} aria-label="客户端接入">
      <div className={s.pageHeader}>
        <div>
          <h1 className={s.pageTitle}>桌面客户端下载与 4 Harness 一键接入</h1>
          <p className={s.pageSubtitle}>
            独立、无损配置 Codex、Claude Code、Claude 桌面端（直连 / 内置本地路由）与 Antigravity 原生网关，安装完成后自动创建桌面快捷方式。
          </p>
        </div>
        <div className={s.rowControls}>
          <Button
            type="button"
            variant="soft"
            color="gray"
            disabled={codexBusy || togglingProxy || Object.keys(busyClients).length > 0}
            onClick={() => void onRestoreClient("all", "official")}
          >
            <RotateCcw size={14} />
            清空所有接入配置，切回官方
          </Button>
          <Button type="button" variant="soft" color="gray" disabled={refreshing} onClick={onRefreshAll}>
            <RefreshCw size={14} />
            {refreshing ? "正在刷新…" : "刷新检测与模型目录"}
          </Button>
        </div>
      </div>

      {/* Quota & Catalog Summary */}
      <div className={s.group}>
        <div className={s.groupRow}>
          <div className={s.rowCopy}>
            <div className={s.rowTitleLine}>
              <span className={s.rowTitle}>当前可用额度</span>
              <strong className={`${s.rowTitle} ${s.tabular}`} title={unit.name}>{formatBalance(user?.balance, unit)}</strong>
              {subsCount > 0 && <span className={`${s.rowDesc} ${s.tabular}`}>· 生效订阅 {subsCount} 项</span>}
            </div>
            <span className={s.rowDesc}>{catalogSummary}</span>
          </div>
          <div className={s.rowControls}>
            <Button type="button" variant="soft" color="gray" onClick={() => onGotoRecharge("recharge")}>
              <Wallet size={14} />
              立即充值
            </Button>
            <Button type="button" variant="ghost" color="gray" onClick={() => onGotoRecharge("redeem")}>
              <Ticket size={14} />
              兑换码
            </Button>
          </div>
        </div>
      </div>

      {/* 4 Independent Harness Cards */}
      {TOOL_SPECS.map((spec) => {
        const clientId = spec.id;
        const installTarget = spec.installTarget;
        const toolData = inspection?.tools?.[clientId];
        const status = processes?.[clientId] ?? toolData?.processStatus;
        const lingering = status?.appServerRunning && !status.desktopRunning;
        const busy = Boolean(busyClients[clientId]) || (clientId === "codex" && codexBusy) ||
          (clientId === "claude-desktop" && togglingProxy);
        const launching = busyClients[clientId] === "opening" || busyClients[clientId] === "restarting";
        const cfg = toolData?.config;

        const agyProtocol: AntigravityWireProtocol =
          clientId === "antigravity" ? drafts.antigravity.wireProtocol : "genai";

        const compatibleGroups = (catalog?.groups ?? []).filter((group) =>
          group.models.some((model) => modelMatchesClient(model, clientId, { wireProtocol: agyProtocol })),
        );

        const activeGroupId = drafts[clientId].groupId;
        const activeGroup =
          compatibleGroups.find((group) => group.id === activeGroupId) ?? compatibleGroups[0] ?? null;
        const compatibleModels = dedupeCompatibleModels(activeGroup, clientId, agyProtocol);

        const isInstallingThis = installingTarget === installTarget;
        // Show install drawer once on the primary card matching the target (claude-code for claude)
        const showDrawerHere =
          installDrawer.visible &&
          installDrawer.target === installTarget &&
          (installTarget !== "claude" || clientId === "claude-code");

        const hasBundledOffline = Boolean(toolData?.bundled?.available);
        const installBtnLabel = isInstallingThis
          ? "下载安装中…"
          : toolData?.installed
            ? hasBundledOffline
              ? "离线重装 / 更新"
              : "重装 / 更新"
            : hasBundledOffline
              ? "离线安装"
              : "一键下载";

        const installTone = !toolData ? (inspectionError ? "warn" : undefined) : toolData.installed ? "ok" : "warn";
        const installLabel = !toolData
          ? inspectionError
            ? "检测失败，请点击刷新重试"
            : "正在检测…"
          : toolData.installed
            ? `桌面版已安装${toolData.version ? ` v${toolData.version}` : ""}`
            : "未检测到桌面客户端";

        const configSummary = (() => {
          if (!cfg?.configured) return "尚未导入配置";
          if (clientId === "claude-desktop") {
            const modeTag = cfg.mode === "proxy" ? "本地路由" : "直连 3p";
            return `已接入（${modeTag}${cfg.modelCount ? ` · ${cfg.modelCount} 模型` : ""}）`;
          }
          if (clientId === "antigravity") {
            const protoTag = cfg.wireProtocol === "openai" ? "OpenAI 协议" : "Gemini 原生";
            return `已接入（${protoTag}${cfg.activeModel ? ` · ${cfg.activeModel}` : ""}）`;
          }
          if (clientId === "codex") {
            return `已接入${cfg.activeModel ? ` · ${cfg.activeModel}` : ""}${cfg.catalogModelCount ? ` (${cfg.catalogModelCount} 目录模型)` : ""}`;
          }
          return `已接入 BlushAPI${cfg.activeModel ? ` · ${cfg.activeModel}` : ""}`;
        })();

        const backupNote = cfg?.backupAt ? `最近备份 ${formatDateTime(cfg.backupAt)}` : "";
        const canRestore = (clientId === "codex" || clientId === "claude-code") && cfg?.hasBackup;

        // Compute primary model & import payload per harness
        const codexDraft = drafts.codex;
        const claudeCodeDraft = drafts["claude-code"];
        const claudeDesktopDraft = drafts["claude-desktop"];
        const agyDraft = drafts.antigravity;

        const codexActiveModel = compatibleModels.some((m) => m.id === codexDraft.modelId)
          ? codexDraft.modelId
          : (compatibleModels[0]?.id ?? "");
        const codexCatalogSet = new Set(
          (codexDraft.catalogModels.length > 0 ? codexDraft.catalogModels : [codexActiveModel])
            .filter((id) => compatibleModels.some((m) => m.id === id)),
        );
        if (codexActiveModel) codexCatalogSet.add(codexActiveModel);

        const ccActiveModel = compatibleModels.some((m) => m.id === claudeCodeDraft.modelId)
          ? claudeCodeDraft.modelId
          : (compatibleModels[0]?.id ?? "");

        const cdActiveSonnet = compatibleModels.some((m) => m.id === claudeDesktopDraft.sonnetModelId)
          ? claudeDesktopDraft.sonnetModelId
          : (compatibleModels[0]?.id ?? "");
        const cdSelectedModels = [
          cdActiveSonnet,
          claudeDesktopDraft.opusModelId,
          claudeDesktopDraft.fableModelId,
          claudeDesktopDraft.haikuModelId,
        ].filter(Boolean);
        const cdAllClaudeSafe = cdSelectedModels.length > 0 && cdSelectedModels.every((id) => isClaudeSafeModelId(id));
        const cdWillUseProxy =
          claudeDesktopDraft.mode === "proxy" || (claudeDesktopDraft.mode === "auto" && !cdAllClaudeSafe);
        const effectiveProxyStatus = claudeDesktopProxy ?? cfg?.proxy ?? null;

        const agyActiveModel = compatibleModels.some((m) => m.id === agyDraft.modelId)
          ? agyDraft.modelId
          : (compatibleModels[0]?.id ?? "");
        const agySelectedSet = new Set(
          (agyDraft.selectedModels.length > 0 ? agyDraft.selectedModels : [agyActiveModel])
            .filter((id) => compatibleModels.some((m) => m.id === id)),
        );
        if (agyActiveModel) agySelectedSet.add(agyActiveModel);

        const canSubmit = Boolean(
          activeGroup &&
            compatibleModels.length > 0 &&
            ((clientId === "codex" && codexActiveModel) ||
              (clientId === "claude-code" && ccActiveModel) ||
              (clientId === "claude-desktop" && cdActiveSonnet) ||
              (clientId === "antigravity" && agyActiveModel)),
        );

        function buildPayload(): ImportToolConfigPayload | null {
          if (!activeGroup) return null;
          if (clientId === "codex") {
            return {
              clientId: "codex",
              groupId: activeGroup.id,
              modelId: codexActiveModel,
              reviewModelId: codexDraft.reviewModelId || "",
              reasoningEffort: codexDraft.reasoningEffort,
              planModeReasoningEffort: codexDraft.planModeReasoningEffort,
              subagentModelId: codexDraft.subagentModelId || "",
              catalogModels: [...codexCatalogSet],
            };
          }
          if (clientId === "claude-code") {
            return {
              clientId: "claude-code",
              groupId: activeGroup.id,
              modelId: ccActiveModel,
              sonnetModelId: claudeCodeDraft.sonnetModelId || "",
              opusModelId: claudeCodeDraft.opusModelId || "",
              fableModelId: claudeCodeDraft.fableModelId || "",
              haikuModelId: claudeCodeDraft.haikuModelId || "",
              sonnetModelName: claudeCodeDraft.sonnetModelName || "",
              opusModelName: claudeCodeDraft.opusModelName || "",
              fableModelName: claudeCodeDraft.fableModelName || "",
              haikuModelName: claudeCodeDraft.haikuModelName || "",
              subagentModelId: claudeCodeDraft.subagentModelId || "",
              useAntigravityRoute: claudeCodeDraft.useAntigravityRoute,
            };
          }
          if (clientId === "claude-desktop") {
            return {
              clientId: "claude-desktop",
              groupId: activeGroup.id,
              modelId: cdActiveSonnet,
              sonnetModelId: cdActiveSonnet,
              opusModelId: claudeDesktopDraft.opusModelId || "",
              fableModelId: claudeDesktopDraft.fableModelId || "",
              haikuModelId: claudeDesktopDraft.haikuModelId || "",
              sonnetLabel: claudeDesktopDraft.sonnetLabel || "",
              opusLabel: claudeDesktopDraft.opusLabel || "",
              fableLabel: claudeDesktopDraft.fableLabel || "",
              haikuLabel: claudeDesktopDraft.haikuLabel || "",
              claudeDesktopMode: claudeDesktopDraft.mode,
            };
          }
          return {
            clientId: "antigravity",
            groupId: activeGroup.id,
            modelId: agyActiveModel,
            wireProtocol: agyDraft.wireProtocol,
            selectedModels: [...agySelectedSet],
            generateEffortVariants: agyDraft.generateEffortVariants,
          };
        }

        return (
          <div key={clientId} className={s.group}>
            {/* Header row */}
            <div className={s.groupRow}>
              <div className={s.rowCopy}>
                <div className={s.rowTitleLine}>
                  <img
                    className={s.brandIcon}
                    src={BRAND_ICONS[spec.brand]}
                    data-brand={spec.brand}
                    alt=""
                    width={16}
                    height={16}
                  />
                  <span className={s.rowTitle}>{spec.title}</span>
                  <span className={s.statusChip}>
                    <span className={s.statusDot} data-tone={installTone} />
                    <span>{installLabel}</span>
                  </span>
                  {(status?.supported || status?.error) && (
                    <span className={s.statusChip} title={status.error}>
                      <span className={s.statusDot} data-tone={status.error || lingering ? "warn" : status.running ? "ok" : undefined} />
                      {status.error ? "状态未知" : lingering ? "app-server 后台残留" : status.running ? "运行中" : "未运行"}
                    </span>
                  )}
                  {hasBundledOffline && (
                    <span className={s.statusChip}>
                      <span className={s.statusDot} data-tone="ok" />
                      <span>内置离线包{toolData?.bundled?.version ? ` v${toolData.bundled.version}` : ""}</span>
                    </span>
                  )}
                  <span className={s.statusChip}>
                    <span className={s.statusDot} data-tone={cfg?.configured ? "ok" : undefined} />
                    <span>{configSummary}</span>
                  </span>
                  {clientId === "codex" && cfg?.hasChatGptLogin && (
                    <span className={s.statusChip}>
                      <span className={s.statusDot} data-tone="ok" />
                      <span>保留官方 ChatGPT 登录</span>
                    </span>
                  )}
                </div>
                <span className={s.rowDesc}>{spec.description}</span>
              </div>

              <div className={s.rowControls}>
                {isInstallingThis ? (
                  <Button type="button" variant="soft" color="red" onClick={onCancelInstall}>
                    <X size={14} />
                    取消下载
                  </Button>
                ) : (
                  <Button
                    type="button"
                    variant="soft"
                    color="gray"
                    disabled={Boolean(installingTarget)}
                    onClick={() => onTriggerInstall(installTarget, spec.title)}
                  >
                    <Download size={14} />
                    {installBtnLabel}
                  </Button>
                )}
                <Button
                  type="button"
                  variant="ghost"
                  color="gray"
                  disabled={Boolean(installingTarget)}
                  title="选择本机已下载的 .exe 或 .msix 离线安装包直接安装"
                  onClick={() => onInstallLocalFile(installTarget, spec.title)}
                >
                  <FolderOpen size={14} />
                  本地包
                </Button>
                <Button
                  type="button"
                  variant="soft"
                  color="gray"
                  disabled={busy || isInstallingThis || (!toolData?.installed && !status?.running)}
                  onClick={() => void onRestartTool(clientId, Boolean(status?.running))}
                >
                  {launching ? <Spinner size="1" /> : status?.running ? <RefreshCw size={14} /> : <Play size={14} />}
                  {launching ? (busyClients[clientId] === "restarting" ? "处理中…" : "打开中…") : lingering ? "清理后台" : status?.running ? "重启" : "打开"}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  color="gray"
                  onClick={() => void window.blushHub.openOfficialDocs(installTarget)}
                >
                  <ExternalLink size={14} />
                  官网
                </Button>
              </div>
            </div>

            {clientId === "codex" && (
              <CodexI18nPanel
                busy={busy || isInstallingThis}
                setBusy={setCodexBusy}
                installed={Boolean(toolData?.installed && inspection?.runtime?.platform === "win32")}
                active={status?.desktopRunning}
                onChanged={onToolsChanged}
              />
            )}

            {/* Inline Download & Install Progress */}
            {showDrawerHere && (
              <div className={s.inlineInstallBox} aria-label={`${spec.title} 下载与安装进度`}>
                <div className={s.logHeader}>
                  <span className={s.logHeaderTitle}>
                    {isInstallingThis && <Spinner size="1" />}
                    <span>{installDrawer.title}</span>
                  </span>
                  <div className={s.rowControls}>
                    <span className={`${s.rowDesc} ${s.tabular}`}>
                      {installDrawer.percent !== null
                        ? `${Math.round(installDrawer.percent)}%`
                        : isInstallingThis
                          ? "处理中…"
                          : installDrawer.phase === "done"
                            ? "已完成"
                            : "已结束"}
                    </span>
                    {isInstallingThis ? (
                      <Button type="button" variant="ghost" color="red" onClick={onCancelInstall}>
                        <X size={14} />
                        取消下载
                      </Button>
                    ) : (
                      <Button type="button" variant="ghost" color="gray" onClick={onHideInstallDrawer}>
                        收起
                      </Button>
                    )}
                  </div>
                </div>

                {showProgressBar && (
                  <div className={s.progressWrap}>
                    <progress
                      className={s.downloadProgress}
                      max={100}
                      aria-label={installDrawer.title}
                      {...(installDrawer.percent !== null
                        ? { value: Math.max(0, Math.min(100, installDrawer.percent)) }
                        : {})}
                    />
                  </div>
                )}

                {installDrawer.lines.length > 0 && (
                  <pre className={s.logPre} ref={logPreRef}>
                    {installDrawer.lines.join("\n")}
                  </pre>
                )}
              </div>
            )}

            {/* Claude Desktop Proxy Status & Mode Bar */}
            {clientId === "claude-desktop" && (
              <div className={`${s.groupRow} ${s.groupRowStack}`}>
                <div className={s.proxyControlBar}>
                  <div className={s.rowCopy}>
                    <div className={s.rowTitleLine}>
                      <span className={s.rowTitle}>网关模式与本地路由状态</span>
                      <span className={s.statusChip}>
                        <span
                          className={s.statusDot}
                          data-tone={
                            effectiveProxyStatus?.running
                              ? "ok"
                              : cfg?.mode === "direct"
                                ? "ok"
                                : effectiveProxyStatus?.configured
                                  ? "warn"
                                  : undefined
                          }
                        />
                        <span>
                          {effectiveProxyStatus?.running
                            ? `本地路由运行中 · ${effectiveProxyStatus.listenUrl}`
                            : cfg?.mode === "direct"
                              ? "直连模式（免常驻后台）"
                              : effectiveProxyStatus?.configured
                                ? "本地路由已停止"
                                : cdWillUseProxy
                                  ? "导入后将自动启用本地路由"
                                  : "导入后将采用直连模式"}
                        </span>
                      </span>
                    </div>
                    <span className={s.hintNote}>
                      {cdWillUseProxy
                        ? "当前模型槽位包含非 claude-* 模型或选择了本地路由，将通过 127.0.0.1 代理自动映射并透传 SSE 流。"
                        : "所有已选模型均为合法 claude-* 名称，直连模式无需 BlushHub 常驻后台。"}
                    </span>
                  </div>

                  <div className={s.rowControls}>
                    <SegmentedControl.Root
                      size="1"
                      radius="full"
                      value={claudeDesktopDraft.mode}
                      onValueChange={(value) => {
                        if (value === "auto" || value === "direct" || value === "proxy") {
                          onUpdateDraft("claude-desktop", { mode: value as ClaudeDesktopMode });
                        }
                      }}
                    >
                      <SegmentedControl.Item value="auto">自动适配</SegmentedControl.Item>
                      <SegmentedControl.Item value="direct">直连</SegmentedControl.Item>
                      <SegmentedControl.Item value="proxy">本地路由</SegmentedControl.Item>
                    </SegmentedControl.Root>

                    {effectiveProxyStatus?.configured && (
                      <Button
                        type="button"
                        variant="soft"
                        color={effectiveProxyStatus.running ? "red" : "green"}
                        disabled={togglingProxy || Boolean(busyClients[clientId])}
                        onClick={() =>
                          void handleProxyToggle(effectiveProxyStatus.running ? "stop" : "start")
                        }
                      >
                        {effectiveProxyStatus.running ? <Square size={13} /> : <Power size={13} />}
                        {effectiveProxyStatus.running ? "停止本地路由" : "启动本地路由"}
                      </Button>
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* Antigravity Wire Protocol Switcher */}
            {clientId === "antigravity" && (
              <div className={s.groupRow}>
                <div className={s.rowCopy}>
                  <span className={s.rowTitle}>原生网关通信协议（wireProtocol）</span>
                  <span className={s.rowDesc}>
                    {agyDraft.wireProtocol === "genai"
                      ? "Gemini 原生协议（genai）：自动注入 x-goog-api-key 请求头并开启模型图片理解（supportsImages）。"
                      : "OpenAI 兼容协议（openai）：适配 GPT / Claude / DeepSeek / Qwen 等所有 OpenAI 兼容分组。"}
                  </span>
                </div>
                <SegmentedControl.Root
                  size="1"
                  radius="full"
                  value={agyDraft.wireProtocol}
                  onValueChange={(value) => {
                    if (value !== "genai" && value !== "openai") return;
                    const nextGroups = (catalog?.groups ?? []).filter((g) =>
                      g.models.some((m) => modelMatchesClient(m, "antigravity", { wireProtocol: value })),
                    );
                    const nextGroup = nextGroups[0] ?? null;
                    const nextModels = dedupeCompatibleModels(nextGroup, "antigravity", value);
                    onUpdateDraft("antigravity", {
                      wireProtocol: value,
                      groupId: nextGroup?.id ?? null,
                      modelId: nextModels[0]?.id ?? "",
                      selectedModels: nextModels.slice(0, 6).map((m) => m.id),
                    });
                  }}
                >
                  <SegmentedControl.Item value="genai">Gemini 原生 (genai)</SegmentedControl.Item>
                  <SegmentedControl.Item value="openai">OpenAI 兼容 (openai)</SegmentedControl.Item>
                </SegmentedControl.Root>
              </div>
            )}

            {/* Main Group & Primary Model Selectors */}
            <div className={`${s.groupRow} ${s.groupRowStack}`}>
              {!compatibleGroups.length ? (
                <span className={s.rowDesc}>
                  {catalog
                    ? "当前账号下暂无支持该客户端当前协议的模型分组，请切换协议或刷新模型目录。"
                    : "正在加载兼容分组与模型列表…"}
                </span>
              ) : (
                <>
                  <div className={s.selectGrid}>
                    <div className={s.fieldCol}>
                      <span className={s.fieldLabel}>选择中转站分组</span>
                      <Select.Root
                        value={activeGroup ? String(activeGroup.id) : undefined}
                        onValueChange={(value) => {
                          const nextGroupId = Number(value);
                          const nextGroup = compatibleGroups.find((g) => g.id === nextGroupId) ?? null;
                          const nextModels = dedupeCompatibleModels(nextGroup, clientId, agyProtocol);
                          const firstId = nextModels[0]?.id ?? "";
                          if (clientId === "codex") {
                            onUpdateDraft("codex", {
                              groupId: nextGroupId,
                              modelId: firstId,
                              reviewModelId: "",
                              subagentModelId: "",
                              catalogModels: nextModels.slice(0, 6).map((m) => m.id),
                            });
                          } else if (clientId === "claude-code") {
                            onUpdateDraft("claude-code", {
                              groupId: nextGroupId,
                              modelId: firstId,
                              sonnetModelId: "",
                              opusModelId: "",
                              fableModelId: "",
                              haikuModelId: "",
                              subagentModelId: "",
                            });
                          } else if (clientId === "claude-desktop") {
                            onUpdateDraft("claude-desktop", {
                              groupId: nextGroupId,
                              sonnetModelId: firstId,
                              opusModelId: "",
                              fableModelId: "",
                              haikuModelId: "",
                            });
                          } else {
                            onUpdateDraft("antigravity", {
                              groupId: nextGroupId,
                              modelId: firstId,
                              selectedModels: nextModels.slice(0, 6).map((m) => m.id),
                            });
                          }
                        }}
                      >
                        <Select.Trigger className={s.selectTriggerFull} aria-label={`${spec.title} 模型分组`} />
                        <Select.Content position="popper">
                          {compatibleGroups.map((group) => {
                            const rateText = formatRate(group.rate);
                            return (
                              <Select.Item key={group.id} value={String(group.id)}>
                                {group.name}
                                {rateText ? ` (${rateText})` : ""}
                              </Select.Item>
                            );
                          })}
                        </Select.Content>
                      </Select.Root>
                    </div>

                    <div className={s.fieldCol}>
                      <span className={s.fieldLabel}>
                        {clientId === "claude-desktop"
                          ? "Sonnet 主档位模型 (claude-sonnet-5)"
                          : "选择默认主模型"}
                      </span>
                      <Select.Root
                        value={
                          (clientId === "codex"
                            ? codexActiveModel
                            : clientId === "claude-code"
                              ? ccActiveModel
                              : clientId === "claude-desktop"
                                ? cdActiveSonnet
                                : agyActiveModel) || undefined
                        }
                        onValueChange={(value) => {
                          if (clientId === "codex") {
                            onUpdateDraft("codex", {
                              modelId: value,
                              catalogModels: [...new Set([value, ...codexCatalogSet])],
                            });
                          } else if (clientId === "claude-code") {
                            onUpdateDraft("claude-code", { modelId: value });
                          } else if (clientId === "claude-desktop") {
                            onUpdateDraft("claude-desktop", { sonnetModelId: value });
                          } else {
                            onUpdateDraft("antigravity", {
                              modelId: value,
                              selectedModels: [...new Set([value, ...agySelectedSet])],
                            });
                          }
                        }}
                      >
                        <Select.Trigger className={s.selectTriggerFull} aria-label={`${spec.title} 默认模型`} />
                        <Select.Content position="popper">
                          {compatibleModels.map((model) => (
                            <Select.Item key={model.id} value={model.id}>
                              {model.displayName !== model.id ? `${model.displayName} (${model.id})` : model.id}
                            </Select.Item>
                          ))}
                        </Select.Content>
                      </Select.Root>
                    </div>
                  </div>

                  {/* Codex Multi-Model Catalog Picker */}
                  {clientId === "codex" && compatibleModels.length > 0 && (
                    <div className={s.fieldCol}>
                      <div className={s.modelChipHeader}>
                        <span className={s.fieldLabel}>
                          发布到 Codex 模型目录的模型（{codexCatalogSet.size} / {compatibleModels.length}）
                        </span>
                        <div className={s.rowControls}>
                          <Button
                            type="button"
                            size="1"
                            variant="ghost"
                            color="gray"
                            onClick={() =>
                              onUpdateDraft("codex", { catalogModels: compatibleModels.map((m) => m.id) })
                            }
                          >
                            全选当前分组
                          </Button>
                          <Button
                            type="button"
                            size="1"
                            variant="ghost"
                            color="gray"
                            onClick={() =>
                              onUpdateDraft("codex", { catalogModels: codexActiveModel ? [codexActiveModel] : [] })
                            }
                          >
                            仅主模型
                          </Button>
                        </div>
                      </div>
                      <div className={s.modelChipGrid}>
                        {compatibleModels.map((m) => {
                          const selected = codexCatalogSet.has(m.id);
                          const locked = m.id === codexActiveModel;
                          return (
                            <button
                              key={m.id}
                              type="button"
                              className={s.modelChip}
                              data-selected={selected ? "true" : "false"}
                              data-locked={locked ? "true" : "false"}
                              onClick={() =>
                                onUpdateDraft("codex", {
                                  catalogModels: toggleModelInList([...codexCatalogSet], m.id, codexActiveModel),
                                })
                              }
                            >
                              {selected && <Check size={12} />}
                              <span>{m.id}</span>
                            </button>
                          );
                        })}
                      </div>
                      <span className={s.hintNote}>
                        勾选的模型会写入 blushhub-model-catalog.json 并显示在 Codex 桌面端模型下拉框中。
                      </span>
                    </div>
                  )}

                  {/* Claude Desktop Role Slots (Sonnet label + Opus / Fable / Haiku & labelOverride) */}
                  {clientId === "claude-desktop" && compatibleModels.length > 0 && (
                    <div className={s.selectGrid}>
                      <div className={s.slotGroup}>
                        <span className={s.fieldLabel}>Sonnet 显示名称 (labelOverride，可选)</span>
                        <TextField.Root
                          placeholder={`默认：${cdActiveSonnet || "模型 ID"}`}
                          aria-label="Claude Desktop Sonnet 显示名称"
                          value={claudeDesktopDraft.sonnetLabel}
                          onChange={(e) => onUpdateDraft("claude-desktop", { sonnetLabel: e.target.value })}
                        />
                      </div>

                      <div className={s.slotGroup}>
                        <span className={s.fieldLabel}>Opus 档位 (claude-opus-5)</span>
                        <Select.Root
                          value={claudeDesktopDraft.opusModelId || EMPTY_SENTINEL}
                          onValueChange={(v) =>
                            onUpdateDraft("claude-desktop", { opusModelId: v === EMPTY_SENTINEL ? "" : v })
                          }
                        >
                          <Select.Trigger className={s.selectTriggerFull} aria-label="Claude Desktop Opus 档位" />
                          <Select.Content position="popper">
                            <Select.Item value={EMPTY_SENTINEL}>不单独发布此档位</Select.Item>
                            {compatibleModels.map((m) => (
                              <Select.Item key={m.id} value={m.id}>
                                {m.id}
                              </Select.Item>
                            ))}
                          </Select.Content>
                        </Select.Root>
                        {claudeDesktopDraft.opusModelId && (
                          <TextField.Root
                            placeholder={`显示名称，默认：${claudeDesktopDraft.opusModelId}`}
                            aria-label="Claude Desktop Opus 显示名称"
                            value={claudeDesktopDraft.opusLabel}
                            onChange={(e) => onUpdateDraft("claude-desktop", { opusLabel: e.target.value })}
                          />
                        )}
                      </div>

                      <div className={s.slotGroup}>
                        <span className={s.fieldLabel}>Fable 档位 (claude-fable-5，可选)</span>
                        <Select.Root
                          value={claudeDesktopDraft.fableModelId || EMPTY_SENTINEL}
                          onValueChange={(v) =>
                            onUpdateDraft("claude-desktop", { fableModelId: v === EMPTY_SENTINEL ? "" : v })
                          }
                        >
                          <Select.Trigger className={s.selectTriggerFull} aria-label="Claude Desktop Fable 档位" />
                          <Select.Content position="popper">
                            <Select.Item value={EMPTY_SENTINEL}>不发布 Fable 档</Select.Item>
                            {compatibleModels.map((m) => (
                              <Select.Item key={m.id} value={m.id}>
                                {m.id}
                              </Select.Item>
                            ))}
                          </Select.Content>
                        </Select.Root>
                        {claudeDesktopDraft.fableModelId && (
                          <TextField.Root
                            placeholder={`显示名称，默认：${claudeDesktopDraft.fableModelId}`}
                            aria-label="Claude Desktop Fable 显示名称"
                            value={claudeDesktopDraft.fableLabel}
                            onChange={(e) => onUpdateDraft("claude-desktop", { fableLabel: e.target.value })}
                          />
                        )}
                      </div>

                      <div className={s.slotGroup}>
                        <span className={s.fieldLabel}>Haiku / 轻量档 (claude-haiku-5-5)</span>
                        <Select.Root
                          value={claudeDesktopDraft.haikuModelId || EMPTY_SENTINEL}
                          onValueChange={(v) =>
                            onUpdateDraft("claude-desktop", { haikuModelId: v === EMPTY_SENTINEL ? "" : v })
                          }
                        >
                          <Select.Trigger className={s.selectTriggerFull} aria-label="Claude Desktop Haiku 档位" />
                          <Select.Content position="popper">
                            <Select.Item value={EMPTY_SENTINEL}>不单独发布此档位</Select.Item>
                            {compatibleModels.map((m) => (
                              <Select.Item key={m.id} value={m.id}>
                                {m.id}
                              </Select.Item>
                            ))}
                          </Select.Content>
                        </Select.Root>
                        {claudeDesktopDraft.haikuModelId && (
                          <TextField.Root
                            placeholder={`显示名称，默认：${claudeDesktopDraft.haikuModelId}`}
                            aria-label="Claude Desktop Haiku 显示名称"
                            value={claudeDesktopDraft.haikuLabel}
                            onChange={(e) => onUpdateDraft("claude-desktop", { haikuLabel: e.target.value })}
                          />
                        )}
                      </div>
                    </div>
                  )}

                  {/* Antigravity Multi-Model Selector */}
                  {clientId === "antigravity" && compatibleModels.length > 0 && (
                    <div className={s.fieldCol}>
                      <div className={s.modelChipHeader}>
                        <span className={s.fieldLabel}>
                          发布到 Antigravity 原生模型选择器的模型（{agySelectedSet.size} / {compatibleModels.length}）
                        </span>
                        <div className={s.rowControls}>
                          <Button
                            type="button"
                            size="1"
                            variant="ghost"
                            color="gray"
                            onClick={() =>
                              onUpdateDraft("antigravity", { selectedModels: compatibleModels.map((m) => m.id) })
                            }
                          >
                            全选当前分组
                          </Button>
                          <Button
                            type="button"
                            size="1"
                            variant="ghost"
                            color="gray"
                            onClick={() =>
                              onUpdateDraft("antigravity", { selectedModels: agyActiveModel ? [agyActiveModel] : [] })
                            }
                          >
                            仅默认模型
                          </Button>
                        </div>
                      </div>
                      <div className={s.modelChipGrid}>
                        {compatibleModels.map((m) => {
                          const selected = agySelectedSet.has(m.id);
                          const locked = m.id === agyActiveModel;
                          return (
                            <button
                              key={m.id}
                              type="button"
                              className={s.modelChip}
                              data-selected={selected ? "true" : "false"}
                              data-locked={locked ? "true" : "false"}
                              onClick={() =>
                                onUpdateDraft("antigravity", {
                                  selectedModels: toggleModelInList([...agySelectedSet], m.id, agyActiveModel),
                                })
                              }
                            >
                              {selected && <Check size={12} />}
                              <span>{m.id}</span>
                            </button>
                          );
                        })}
                      </div>
                      <label className={s.switchRow}>
                        <Switch
                          checked={agyDraft.generateEffortVariants}
                          onCheckedChange={(checked) =>
                            onUpdateDraft("antigravity", { generateEffortVariants: checked })
                          }
                        />
                        <span>
                          为 Gemini 4 系列（argon / carbon / hydrogen / neon）自动生成直连思考档位变体（-low / -medium / -high / -xhigh）
                        </span>
                      </label>
                    </div>
                  )}
                </>
              )}
            </div>

            {/* Codex Advanced Slots */}
            {clientId === "codex" && compatibleModels.length > 0 && (
              <details className={s.detailsBox}>
                <summary className={s.detailsSummary}>
                  <ChevronRight size={14} />
                  <span>高级选项：代码审查模型、推理强度档位与子 Agent 模型</span>
                </summary>
                <div className={s.detailsBody}>
                  <div className={s.selectGrid}>
                    <div className={s.fieldCol}>
                      <span className={s.fieldLabel}>代码审查模型 (review_model)</span>
                      <Select.Root
                        value={codexDraft.reviewModelId || EMPTY_SENTINEL}
                        onValueChange={(v) =>
                          onUpdateDraft("codex", { reviewModelId: v === EMPTY_SENTINEL ? "" : v })
                        }
                      >
                        <Select.Trigger className={s.selectTriggerFull} aria-label="Codex 代码审查模型" />
                        <Select.Content position="popper">
                          <Select.Item value={EMPTY_SENTINEL}>跟随默认主模型</Select.Item>
                          {compatibleModels.map((m) => (
                            <Select.Item key={m.id} value={m.id}>
                              {m.id}
                            </Select.Item>
                          ))}
                        </Select.Content>
                      </Select.Root>
                    </div>

                    <div className={s.fieldCol}>
                      <span className={s.fieldLabel}>默认推理档位 (model_reasoning_effort)</span>
                      <Select.Root
                        value={codexDraft.reasoningEffort || "medium"}
                        onValueChange={(v) =>
                          onUpdateDraft("codex", { reasoningEffort: v as CodexReasoningEffort })
                        }
                      >
                        <Select.Trigger className={s.selectTriggerFull} aria-label="Codex 推理档位" />
                        <Select.Content position="popper">
                          <Select.Item value="low">low（快速轻量）</Select.Item>
                          <Select.Item value="medium">medium（均衡推荐）</Select.Item>
                          <Select.Item value="high">high（深度推理）</Select.Item>
                          <Select.Item value="xhigh">xhigh（超深度推理）</Select.Item>
                        </Select.Content>
                      </Select.Root>
                    </div>

                    <div className={s.fieldCol}>
                      <span className={s.fieldLabel}>Plan 模式推理档位 (plan_mode_reasoning_effort，可选)</span>
                      <Select.Root
                        value={codexDraft.planModeReasoningEffort || EMPTY_SENTINEL}
                        onValueChange={(v) =>
                          onUpdateDraft("codex", {
                            planModeReasoningEffort: (v === EMPTY_SENTINEL ? "" : v) as CodexReasoningEffort,
                          })
                        }
                      >
                        <Select.Trigger className={s.selectTriggerFull} aria-label="Codex Plan 模式推理档位" />
                        <Select.Content position="popper">
                          <Select.Item value={EMPTY_SENTINEL}>不单独指定</Select.Item>
                          <Select.Item value="low">low</Select.Item>
                          <Select.Item value="medium">medium</Select.Item>
                          <Select.Item value="high">high</Select.Item>
                          <Select.Item value="xhigh">xhigh</Select.Item>
                        </Select.Content>
                      </Select.Root>
                    </div>

                    <div className={s.fieldCol}>
                      <span className={s.fieldLabel}>子 Agent 模型 ([agents] default_subagent_model，可选)</span>
                      <Select.Root
                        value={codexDraft.subagentModelId || EMPTY_SENTINEL}
                        onValueChange={(v) =>
                          onUpdateDraft("codex", { subagentModelId: v === EMPTY_SENTINEL ? "" : v })
                        }
                      >
                        <Select.Trigger className={s.selectTriggerFull} aria-label="Codex 子 Agent 模型" />
                        <Select.Content position="popper">
                          <Select.Item value={EMPTY_SENTINEL}>不单独指定</Select.Item>
                          {compatibleModels.map((m) => (
                            <Select.Item key={m.id} value={m.id}>
                              {m.id}
                            </Select.Item>
                          ))}
                        </Select.Content>
                      </Select.Root>
                    </div>
                  </div>
                </div>
              </details>
            )}

            {/* Claude Code Advanced Model Slots */}
            {clientId === "claude-code" && compatibleModels.length > 0 && (
              <details className={s.detailsBox}>
                <summary className={s.detailsSummary}>
                  <ChevronRight size={14} />
                  <span>高级模型槽位：Sonnet / Opus / Fable / Haiku / Subagent 与 /antigravity 路由</span>
                </summary>
                <div className={s.detailsBody}>
                  <div className={s.selectGrid}>
                    <div className={s.slotGroup}>
                      <span className={s.fieldLabel}>Sonnet 档位 (ANTHROPIC_DEFAULT_SONNET_MODEL)</span>
                      <Select.Root
                        value={claudeCodeDraft.sonnetModelId || EMPTY_SENTINEL}
                        onValueChange={(v) =>
                          onUpdateDraft("claude-code", { sonnetModelId: v === EMPTY_SENTINEL ? "" : v })
                        }
                      >
                        <Select.Trigger className={s.selectTriggerFull} aria-label="Claude Code Sonnet 档位" />
                        <Select.Content position="popper">
                          <Select.Item value={EMPTY_SENTINEL}>跟随默认主模型</Select.Item>
                          {compatibleModels.map((m) => (
                            <Select.Item key={m.id} value={m.id}>
                              {m.id}
                            </Select.Item>
                          ))}
                        </Select.Content>
                      </Select.Root>
                      <TextField.Root
                        placeholder={`显示名称，默认：BlushAPI · ${claudeCodeDraft.sonnetModelId || ccActiveModel}`}
                        aria-label="Sonnet 档位显示名称"
                        value={claudeCodeDraft.sonnetModelName}
                        onChange={(e) => onUpdateDraft("claude-code", { sonnetModelName: e.target.value })}
                      />
                    </div>

                    <div className={s.slotGroup}>
                      <span className={s.fieldLabel}>Opus 档位 (ANTHROPIC_DEFAULT_OPUS_MODEL)</span>
                      <Select.Root
                        value={claudeCodeDraft.opusModelId || EMPTY_SENTINEL}
                        onValueChange={(v) =>
                          onUpdateDraft("claude-code", { opusModelId: v === EMPTY_SENTINEL ? "" : v })
                        }
                      >
                        <Select.Trigger className={s.selectTriggerFull} aria-label="Claude Code Opus 档位" />
                        <Select.Content position="popper">
                          <Select.Item value={EMPTY_SENTINEL}>跟随默认主模型</Select.Item>
                          {compatibleModels.map((m) => (
                            <Select.Item key={m.id} value={m.id}>
                              {m.id}
                            </Select.Item>
                          ))}
                        </Select.Content>
                      </Select.Root>
                      <TextField.Root
                        placeholder={`显示名称，默认：BlushAPI · ${claudeCodeDraft.opusModelId || ccActiveModel}`}
                        aria-label="Opus 档位显示名称"
                        value={claudeCodeDraft.opusModelName}
                        onChange={(e) => onUpdateDraft("claude-code", { opusModelName: e.target.value })}
                      />
                    </div>

                    <div className={s.slotGroup}>
                      <span className={s.fieldLabel}>Fable 档位 (ANTHROPIC_DEFAULT_FABLE_MODEL，可选)</span>
                      <Select.Root
                        value={claudeCodeDraft.fableModelId || EMPTY_SENTINEL}
                        onValueChange={(v) =>
                          onUpdateDraft("claude-code", { fableModelId: v === EMPTY_SENTINEL ? "" : v })
                        }
                      >
                        <Select.Trigger className={s.selectTriggerFull} aria-label="Claude Code Fable 档位" />
                        <Select.Content position="popper">
                          <Select.Item value={EMPTY_SENTINEL}>不配置（自动清理残留）</Select.Item>
                          {compatibleModels.map((m) => (
                            <Select.Item key={m.id} value={m.id}>
                              {m.id}
                            </Select.Item>
                          ))}
                        </Select.Content>
                      </Select.Root>
                      {claudeCodeDraft.fableModelId && (
                        <TextField.Root
                          placeholder={`显示名称，默认：BlushAPI · ${claudeCodeDraft.fableModelId}`}
                          aria-label="Fable 档位显示名称"
                          value={claudeCodeDraft.fableModelName}
                          onChange={(e) => onUpdateDraft("claude-code", { fableModelName: e.target.value })}
                        />
                      )}
                    </div>

                    <div className={s.slotGroup}>
                      <span className={s.fieldLabel}>Haiku / 轻量档 (HAIKU + SMALL_FAST)</span>
                      <Select.Root
                        value={claudeCodeDraft.haikuModelId || EMPTY_SENTINEL}
                        onValueChange={(v) =>
                          onUpdateDraft("claude-code", { haikuModelId: v === EMPTY_SENTINEL ? "" : v })
                        }
                      >
                        <Select.Trigger className={s.selectTriggerFull} aria-label="Claude Code Haiku 档位" />
                        <Select.Content position="popper">
                          <Select.Item value={EMPTY_SENTINEL}>跟随默认主模型</Select.Item>
                          {compatibleModels.map((m) => (
                            <Select.Item key={m.id} value={m.id}>
                              {m.id}
                            </Select.Item>
                          ))}
                        </Select.Content>
                      </Select.Root>
                      <TextField.Root
                        placeholder={`显示名称，默认：BlushAPI · ${claudeCodeDraft.haikuModelId || ccActiveModel}`}
                        aria-label="Haiku 档位显示名称"
                        value={claudeCodeDraft.haikuModelName}
                        onChange={(e) => onUpdateDraft("claude-code", { haikuModelName: e.target.value })}
                      />
                    </div>

                    <div className={s.slotGroup}>
                      <span className={s.fieldLabel}>子 Agent 模型 (CLAUDE_CODE_SUBAGENT_MODEL，可选)</span>
                      <Select.Root
                        value={claudeCodeDraft.subagentModelId || EMPTY_SENTINEL}
                        onValueChange={(v) =>
                          onUpdateDraft("claude-code", { subagentModelId: v === EMPTY_SENTINEL ? "" : v })
                        }
                      >
                        <Select.Trigger className={s.selectTriggerFull} aria-label="Claude Code 子 Agent 模型" />
                        <Select.Content position="popper">
                          <Select.Item value={EMPTY_SENTINEL}>不配置（自动清理残留）</Select.Item>
                          {compatibleModels.map((m) => (
                            <Select.Item key={m.id} value={m.id}>
                              {m.id}
                            </Select.Item>
                          ))}
                        </Select.Content>
                      </Select.Root>
                    </div>
                  </div>

                  <label className={s.switchRow}>
                    <Switch
                      checked={claudeCodeDraft.useAntigravityRoute}
                      onCheckedChange={(checked) =>
                        onUpdateDraft("claude-code", { useAntigravityRoute: checked })
                      }
                    />
                    <span>使用 /antigravity 路由前缀（仅在选择反重力 Claude 专属渠道时开启）</span>
                  </label>
                </div>
              </details>
            )}

            {/* Footer Action Row */}
            <div className={s.groupRow}>
              <div className={s.rowCopy}>
                <div className={s.rowTitleLine}>
                  <code className={s.codeBadge}>{spec.configLabel}</code>
                  {backupNote && <span className={`${s.rowDesc} ${s.tabular}`}>· {backupNote}</span>}
                </div>
                <span className={s.rowDesc}>
                  {clientId === "claude-code" ? "配置变更后请新开终端使用 Claude Code。"
                    : autoRestartClients && inspection?.runtime?.platform === "win32"
                      ? clientId === "codex"
                        ? "请先保存工作。变更配置时将自动重启运行中的 Codex 桌面端及其 app-server。"
                        : "请先保存工作。变更配置时将自动重启运行中的桌面客户端。"
                      : "变更配置后请手动重启运行中的桌面客户端。"}
                </span>
              </div>

              <div className={s.rowControls}>
                {canRestore && (
                  <Button
                    type="button"
                    variant="soft"
                    color="gray"
                    disabled={busy}
                    onClick={() => void onRestoreClient(clientId, "backup")}
                  >
                    <RotateCcw size={14} />
                    {busyClients[clientId] === "restoring" ? "正在还原…" : "还原备份"}
                  </Button>
                )}

                <Button
                  type="button"
                  variant="soft"
                  color="gray"
                  disabled={busy}
                  onClick={() => void onRestoreClient(clientId, "official")}
                >
                  {busyClients[clientId] === "clearing" ? "正在清空…" : "切回官方配置"}
                </Button>
                <Button
                  type="button"
                  disabled={!canSubmit || busy}
                  onClick={() => {
                    const payload = buildPayload();
                    if (payload) void onImportClient(payload, spec.title);
                  }}
                >
                  <Sparkles size={14} />
                  {busyClients[clientId] === "importing"
                    ? "正在写入配置…"
                    : cfg?.configured
                      ? "更新导入配置"
                      : "一键导入配置"}
                </Button>
              </div>
            </div>
          </div>
        );
      })}
    </section>
  );
}
