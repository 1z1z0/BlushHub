import { useEffect, useRef, useState } from "react";
import { Button, Select, Spinner, Switch } from "@radix-ui/themes";
import {
  ChevronRight,
  Download,
  ExternalLink,
  FolderOpen,
  Play,
  RefreshCw,
  RotateCcw,
  Sparkles,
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
  formatUsdBalance,
  modelMatchesClient,
  type CatalogData,
  type ClientId,
  type InstallProgressEvent,
  type ToastInput,
  type ToolSelection,
  type ToolsInspectionResult,
  type UserProfile,
} from "../types/blushHub";
import s from "../App.module.css";

const BRAND_ICONS: Record<"openai" | "anthropic" | "google", string> = {
  openai: openaiIcon,
  anthropic: anthropicIcon,
  google: googleIcon,
};

const DEFAULT_TIER_SENTINEL = "__default__";

export interface ToolsDraftMap {
  codex: ToolSelection;
  claude: ToolSelection & { useAntigravityRoute: boolean };
  antigravity: ToolSelection;
}

export interface InstallDrawerState {
  visible: boolean;
  target: ClientId | null;
  title: string;
  phase: InstallProgressEvent["phase"] | null;
  percent: number | null;
  lines: string[];
}

interface ToolsViewProps {
  user: UserProfile | null;
  catalog: CatalogData | null;
  catalogError: string;
  inspection: ToolsInspectionResult | null;
  refreshing: boolean;
  installingTarget: ClientId | null;
  installDrawer: InstallDrawerState;
  drafts: ToolsDraftMap;
  onUpdateDraft: (clientId: ClientId, patch: Partial<ToolSelection> & { useAntigravityRoute?: boolean }) => void;
  onRefreshAll: () => void;
  onRefreshToolsOnly: () => Promise<void>;
  onTriggerInstall: (target: ClientId, title: string) => void;
  onInstallLocalFile: (target: ClientId, title: string) => void;
  onCancelInstall: () => void;
  onHideInstallDrawer: () => void;
  onGotoRecharge: (tab: "recharge" | "redeem") => void;
  onShowToast: (toast: ToastInput) => void;
}

export function ToolsView({
  user,
  catalog,
  catalogError,
  inspection,
  refreshing,
  installingTarget,
  installDrawer,
  drafts,
  onUpdateDraft,
  onRefreshAll,
  onRefreshToolsOnly,
  onTriggerInstall,
  onInstallLocalFile,
  onCancelInstall,
  onHideInstallDrawer,
  onGotoRecharge,
  onShowToast,
}: ToolsViewProps) {
  const [importingId, setImportingId] = useState<ClientId | null>(null);
  const [restoringId, setRestoringId] = useState<ClientId | null>(null);
  const logPreRef = useRef<HTMLPreElement>(null);

  useEffect(() => {
    const el = logPreRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [installDrawer.lines]);

  const subsCount = Array.isArray(user?.activeSubscriptions) ? user.activeSubscriptions.length : 0;
  let catalogSummary = "正在同步可用模型分组…";
  if (catalog?.groups?.length) {
    const totalModels = new Set(catalog.groups.flatMap((g) => g.models.map((m) => m.id))).size;
    catalogSummary = `已同步 ${catalog.groups.length} 个可用模型分组 · 共 ${totalModels} 款模型可供一键导入`;
  } else if (catalogError) {
    catalogSummary = catalogError;
  }

  async function handleLaunch(clientId: ClientId) {
    const res = await window.blushHub.launchTool(clientId);
    if (!res?.ok) {
      onShowToast({ message: res?.error || "打开客户端失败。", tone: "error" });
    }
  }

  async function handleRestore(clientId: ClientId, title: string) {
    setRestoringId(clientId);
    try {
      const res = await window.blushHub.restoreToolConfig(clientId);
      if (!res?.ok) {
        onShowToast({
          heading: "还原失败",
          message: res?.error || "无法恢复备份文件。",
          tone: "error",
        });
        return;
      }
      await onRefreshToolsOnly();
      onShowToast({
        heading: `已还原 ${title} 配置`,
        message: `已恢复至 ${formatDateTime(res.restoredFrom)} 的备份快照。`,
        tone: "success",
      });
    } finally {
      setRestoringId(null);
    }
  }

  async function handleImport(clientId: ClientId, title: string, activeGroupId: number | null, modelId: string) {
    if (!activeGroupId || !modelId) return;
    setImportingId(clientId);
    try {
      const claudeDraft = drafts.claude;
      const res = await window.blushHub.importToolConfig({
        clientId,
        groupId: activeGroupId,
        modelId,
        ...(clientId === "claude"
          ? {
              opusModelId: claudeDraft.opusModelId || "",
              haikuModelId: claudeDraft.haikuModelId || "",
              useAntigravityRoute: claudeDraft.useAntigravityRoute,
            }
          : {}),
      });
      if (!res?.ok) {
        onShowToast({
          heading: "配置导入未完成",
          message: res?.error || "请检查网络或分组权限。",
          tone: "error",
        });
        return;
      }
      await onRefreshToolsOnly();
      const keyHint =
        res.keyMode === "dedicated_key"
          ? `已签发/复用专属持久密钥（${res.keyName}）`
          : res.keyMode === "custom_key"
            ? "已使用自定义持久 API Key"
            : "已自动适配桌面复合密钥与分组头路由";
      onShowToast({
        heading: `${title} 配置导入成功`,
        message: `${keyHint}，重启或新建终端即可直接使用 ${modelId}。`,
        tone: "success",
      });
    } finally {
      setImportingId(null);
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
          <h1 className={s.pageTitle}>桌面客户端下载与一键接入</h1>
          <p className={s.pageSubtitle}>
            自动识别本机图形化桌面客户端安装状态，支持一键下载安装包、匹配兼容协议分组并生成无损配置备份。
          </p>
        </div>
        <div className={s.rowControls}>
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
              <strong className={`${s.rowTitle} ${s.tabular}`}>{formatUsdBalance(user?.balance)}</strong>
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

      {/* Client Cards: Codex, Claude, Antigravity */}
      {TOOL_SPECS.map((spec) => {
        const clientId = spec.id;
        const toolData = inspection?.tools?.[clientId];
        const cfg = toolData?.config;
        const draft = drafts[clientId];

        const compatibleGroups = (catalog?.groups ?? []).filter((group) =>
          group.models.some((model) => modelMatchesClient(model, clientId)),
        );
        const activeGroup =
          compatibleGroups.find((group) => group.id === draft.groupId) ?? compatibleGroups[0] ?? null;
        const seenModelIds = new Set<string>();
        const compatibleModels = activeGroup
          ? activeGroup.models.filter((model) => {
              if (!modelMatchesClient(model, clientId) || seenModelIds.has(model.id)) return false;
              seenModelIds.add(model.id);
              return true;
            })
          : [];
        const activeModelId = compatibleModels.some((m) => m.id === draft.modelId)
          ? draft.modelId
          : (compatibleModels[0]?.id ?? "");

        const isInstallingThis = installingTarget === clientId;
        const hasBundledOffline = Boolean(toolData?.bundled?.available);
        const installBtnLabel = isInstallingThis
          ? "下载安装中…"
          : toolData?.installed
            ? hasBundledOffline
              ? "离线重装 / 更新"
              : "重装 / 更新客户端"
            : hasBundledOffline
              ? "一键离线安装（已内置）"
              : "一键下载客户端";

        const installTone = !toolData ? undefined : toolData.installed ? "ok" : "warn";
        const installLabel = !toolData
          ? "正在检测…"
          : toolData.installed
            ? `桌面版已安装${toolData.version ? ` v${toolData.version}` : ""}`
            : "未检测到桌面客户端";

        const configSummary = cfg?.configured
          ? `已接入 BlushAPI${cfg.activeModel ? ` · ${cfg.activeModel}` : ""}`
          : "尚未导入配置";

        const backupNote = cfg?.backupAt ? `最近备份 ${formatDateTime(cfg.backupAt)}` : "";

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
                    onClick={() => onTriggerInstall(clientId, spec.title)}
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
                  onClick={() => onInstallLocalFile(clientId, spec.title)}
                >
                  <FolderOpen size={14} />
                  本地包安装
                </Button>
                <Button
                  type="button"
                  variant="soft"
                  color="gray"
                  disabled={!toolData?.installed}
                  onClick={() => void handleLaunch(clientId)}
                >
                  <Play size={14} />
                  打开客户端
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  color="gray"
                  onClick={() => void window.blushHub.openOfficialDocs(clientId)}
                >
                  <ExternalLink size={14} />
                  官方页面
                </Button>
              </div>
            </div>

            {/* Inline Download & Install Progress inside the active client card */}
            {installDrawer.visible && installDrawer.target === clientId && (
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

            {/* Group & Model Selection Row */}
            <div className={`${s.groupRow} ${s.groupRowStack}`}>
              {!compatibleGroups.length ? (
                <span className={s.rowDesc}>
                  {catalog
                    ? "当前账号下暂无支持该客户端协议的模型分组，请前往控制台检查分组权限或点击右上角刷新。"
                    : "正在加载兼容分组与模型列表…"}
                </span>
              ) : (
                <div className={s.selectGrid}>
                  <div className={s.fieldCol}>
                    <span className={s.fieldLabel}>选择中转站分组</span>
                    <Select.Root
                      value={activeGroup ? String(activeGroup.id) : undefined}
                      onValueChange={(value) => {
                        const nextGroupId = Number(value);
                        const nextGroup = compatibleGroups.find((g) => g.id === nextGroupId);
                        const nextModels = nextGroup
                          ? nextGroup.models.filter((m) => modelMatchesClient(m, clientId))
                          : [];
                        onUpdateDraft(clientId, {
                          groupId: nextGroupId,
                          modelId: nextModels[0]?.id ?? "",
                          ...(clientId === "claude" ? { opusModelId: "", haikuModelId: "" } : {}),
                        });
                      }}
                    >
                      <Select.Trigger
                        className={s.selectTriggerFull}
                        aria-label={`${spec.title} 模型分组`}
                      />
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
                    <span className={s.fieldLabel}>选择默认主模型</span>
                    <Select.Root
                      value={activeModelId || undefined}
                      onValueChange={(value) => onUpdateDraft(clientId, { modelId: value })}
                    >
                      <Select.Trigger
                        className={s.selectTriggerFull}
                        aria-label={`${spec.title} 默认模型`}
                      />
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
              )}
            </div>

            {/* Claude Advanced Options */}
            {clientId === "claude" && compatibleModels.length > 0 && (
              <details className={s.detailsBox}>
                <summary className={s.detailsSummary}>
                  <ChevronRight size={14} />
                  <span>高级选项：Opus / Haiku 分层模型与 /antigravity 专属路由</span>
                </summary>
                <div className={s.detailsBody}>
                  <div className={s.selectGrid}>
                    <div className={s.fieldCol}>
                      <span className={s.fieldLabel}>Opus 档位模型 (ANTHROPIC_DEFAULT_OPUS_MODEL)</span>
                      <Select.Root
                        value={drafts.claude.opusModelId || DEFAULT_TIER_SENTINEL}
                        onValueChange={(value) =>
                          onUpdateDraft("claude", {
                            opusModelId: value === DEFAULT_TIER_SENTINEL ? "" : value,
                          })
                        }
                      >
                        <Select.Trigger className={s.selectTriggerFull} aria-label="Opus 档位模型" />
                        <Select.Content position="popper">
                          <Select.Item value={DEFAULT_TIER_SENTINEL}>跟随默认主模型</Select.Item>
                          {compatibleModels.map((m) => (
                            <Select.Item key={m.id} value={m.id}>
                              {m.id}
                            </Select.Item>
                          ))}
                        </Select.Content>
                      </Select.Root>
                    </div>

                    <div className={s.fieldCol}>
                      <span className={s.fieldLabel}>Haiku 档位模型 (ANTHROPIC_DEFAULT_HAIKU_MODEL)</span>
                      <Select.Root
                        value={drafts.claude.haikuModelId || DEFAULT_TIER_SENTINEL}
                        onValueChange={(value) =>
                          onUpdateDraft("claude", {
                            haikuModelId: value === DEFAULT_TIER_SENTINEL ? "" : value,
                          })
                        }
                      >
                        <Select.Trigger className={s.selectTriggerFull} aria-label="Haiku 档位模型" />
                        <Select.Content position="popper">
                          <Select.Item value={DEFAULT_TIER_SENTINEL}>跟随默认主模型</Select.Item>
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
                      checked={drafts.claude.useAntigravityRoute}
                      onCheckedChange={(checked) =>
                        onUpdateDraft("claude", { useAntigravityRoute: checked })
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
              </div>

              <div className={s.rowControls}>
                {cfg?.hasBackup && (
                  <Button
                    type="button"
                    variant="soft"
                    color="gray"
                    disabled={restoringId === clientId}
                    onClick={() => void handleRestore(clientId, spec.title)}
                  >
                    <RotateCcw size={14} />
                    {restoringId === clientId ? "正在还原…" : "还原备份"}
                  </Button>
                )}

                <Button
                  type="button"
                  disabled={!activeGroup || !activeModelId || importingId === clientId}
                  onClick={() => void handleImport(clientId, spec.title, activeGroup?.id ?? null, activeModelId)}
                >
                  <Sparkles size={14} />
                  {importingId === clientId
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
