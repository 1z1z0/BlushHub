import { useEffect, useRef, useState } from "react";
import { Button, SegmentedControl, Switch, TextField } from "@radix-ui/themes";
import { ArrowDownToLine, ExternalLink, FolderOpen, KeyRound, LogOut, RefreshCw, Trash2, X } from "lucide-react";
import type {
  AppUpdateStatus,
  AuthStatus,
  PublicSettings,
  SettingsMeta,
  ThemePreference,
  ToastInput,
} from "../types/blushHub";
import s from "../App.module.css";

interface SettingsViewProps {
  auth: AuthStatus;
  settings: PublicSettings | null;
  settingsMeta: SettingsMeta | null;
  updateStatus: AppUpdateStatus | null;
  onOneClickUpdate: (options?: { interactive?: boolean }) => void;
  onRestartToApplyUpdate: () => void;
  onCancelUpdate: () => void;
  onChangeTheme: (theme: ThemePreference) => void;
  onShowToast: (toast: ToastInput) => void;
}

export function SettingsView({
  auth,
  settings,
  settingsMeta,
  updateStatus,
  onOneClickUpdate,
  onRestartToApplyUpdate,
  onCancelUpdate,
  onChangeTheme,
  onShowToast,
}: SettingsViewProps) {
  const [customKeyDraft, setCustomKeyDraft] = useState("");
  const [originDraft, setOriginDraft] = useState(settings?.authBaseUrlOverride ?? "");
  const [manifestDraft, setManifestDraft] = useState(settings?.installerManifestUrl ?? "");
  const [savingKey, setSavingKey] = useState(false);
  const [savingOrigin, setSavingOrigin] = useState(false);
  const [savingManifest, setSavingManifest] = useState(false);
  const [savingRestart, setSavingRestart] = useState(false);
  const [savingAutoUpdate, setSavingAutoUpdate] = useState(false);

  async function handleAutoDownloadUpdates(autoDownloadUpdates: boolean) {
    setSavingAutoUpdate(true);
    try {
      const res = await window.blushHub.updateSettings({ autoDownloadUpdates });
      onShowToast(res.ok
        ? {
            message: autoDownloadUpdates
              ? "已开启自动更新：发现新版时将在后台静默下载，完成后提醒重启。"
              : "已关闭后台自动下载更新，你仍可随时手动检查更新。",
          }
        : { message: res.error || "自动更新设置保存失败。", tone: "error" });
    } finally {
      setSavingAutoUpdate(false);
    }
  }

  async function handleAutoRestart(autoRestartClients: boolean) {
    setSavingRestart(true);
    try {
      const res = await window.blushHub.updateSettings({ autoRestartClients });
      onShowToast(res.ok
        ? { message: autoRestartClients ? "已开启桌面客户端自动重启。" : "已关闭自动重启，配置变更后请手动重启客户端。" }
        : { message: res.error || "自动重启设置保存失败。", tone: "error" });
    } finally {
      setSavingRestart(false);
    }
  }
  const [signOutArmed, setSignOutArmed] = useState(false);
  const armTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    setOriginDraft(settings?.authBaseUrlOverride ?? "");
  }, [settings?.authBaseUrlOverride]);

  useEffect(() => {
    setManifestDraft(settings?.installerManifestUrl ?? "");
  }, [settings?.installerManifestUrl]);

  useEffect(() => {
    return () => {
      if (armTimerRef.current !== undefined) window.clearTimeout(armTimerRef.current);
    };
  }, []);

  const activeSignedOrigin = auth.state === "signed-in" && auth.origin ? auth.origin : null;
  const effectiveOrigin = settingsMeta?.effectiveAuthOrigin || "https://blushapi.com";
  const themeValue: ThemePreference = settings?.theme ?? "dark";

  async function handleSaveCustomKey() {
    const raw = customKeyDraft.trim();
    if (!raw) {
      onShowToast({ message: "请输入要保存的 sk-... 密钥，或点击「清除」恢复自动签发。", tone: "error" });
      return;
    }
    setSavingKey(true);
    try {
      const res = await window.blushHub.updateSettings({ customApiKey: raw });
      if (!res?.ok) {
        onShowToast({ heading: "保存失败", message: res?.error || "密钥格式无效。", tone: "error" });
        return;
      }
      setCustomKeyDraft("");
      onShowToast({
        heading: "自定义密钥已保存",
        message: "后续一键导入将优先写入该持久密钥。",
        tone: "success",
      });
    } finally {
      setSavingKey(false);
    }
  }

  async function handleClearCustomKey() {
    setSavingKey(true);
    try {
      const res = await window.blushHub.updateSettings({ customApiKey: "" });
      if (!res?.ok) {
        onShowToast({ heading: "清除失败", message: res?.error || "无法清除自定义密钥，请重试。", tone: "error" });
        return;
      }
      setCustomKeyDraft("");
      onShowToast({ message: "已清除自定义密钥，恢复自动签发模式。" });
    } finally {
      setSavingKey(false);
    }
  }

  async function handleSaveOrigin() {
    setSavingOrigin(true);
    try {
      const res = await window.blushHub.updateSettings({ authBaseUrlOverride: originDraft.trim() });
      if (!res?.ok) {
        onShowToast({ heading: "站点地址无效", message: res?.error || "请输入合法的 HTTPS 站点。", tone: "error" });
        return;
      }
      onShowToast({
        message:
          auth.state === "signed-in"
            ? "新站点地址已保存，退出当前账号重新登录后生效。"
            : "站点地址已更新。",
        tone: "success",
      });
    } finally {
      setSavingOrigin(false);
    }
  }

  async function handleSaveManifest() {
    setSavingManifest(true);
    try {
      const raw = manifestDraft.trim();
      const res = await window.blushHub.updateSettings({ installerManifestUrl: raw });
      if (!res?.ok) {
        onShowToast({
          heading: "镜像清单地址无效",
          message: res?.error || "请输入合法的 HTTPS 清单地址。",
          tone: "error",
        });
        return;
      }
      onShowToast({
        message: raw ? "自定义国内镜像清单地址已生效。" : "已恢复默认（自动读取中转站 /installers.json）。",
        tone: "success",
      });
    } finally {
      setSavingManifest(false);
    }
  }

  async function handleSignOutClick() {
    if (!signOutArmed) {
      setSignOutArmed(true);
      if (armTimerRef.current !== undefined) window.clearTimeout(armTimerRef.current);
      armTimerRef.current = window.setTimeout(() => setSignOutArmed(false), 4_000);
      return;
    }
    if (armTimerRef.current !== undefined) window.clearTimeout(armTimerRef.current);
    setSignOutArmed(false);
    await window.blushHub.signOut();
  }

  return (
    <section className={s.pageRail} aria-label="连接与设置">
      <div className={s.pageHeader}>
        <div>
          <h1 className={s.pageTitle}>连接与设置</h1>
          <p className={s.pageSubtitle}>管理界面主题、自定义持久密钥、中转站网关地址及账号会话。</p>
        </div>
      </div>

      {/* Appearance */}
      <div className={s.sectionBlock}>
        <h2 className={s.sectionHeading}>软件版本与自动更新</h2>
        <div className={s.group}>
          <div className={s.groupRow}>
            <div className={s.rowCopy}>
              <div className={s.rowTitleLine}>
                <span className={s.rowTitle}>
                  当前版本 v{updateStatus?.currentVersion || settingsMeta?.version || "0.2.0"}
                </span>
                {updateStatus?.phase === "ready" && updateStatus.latestVersion && (
                  <span className={s.statusChip}>
                    <span className={s.statusDot} data-tone="ok" />
                    <span>
                      v{updateStatus.latestVersion} 已就绪 · 待重启
                      {updateStatus.updateMode === "asar" ? "（增量包）" : ""}
                    </span>
                  </span>
                )}
                {updateStatus?.phase !== "ready" && updateStatus?.hasUpdate && updateStatus.latestVersion && (
                  <span className={s.statusChip}>
                    <span className={s.statusDot} data-tone="ok" />
                    <span>
                      发现新版 v{updateStatus.latestVersion}
                      {updateStatus.updateMode === "asar" ? " · 增量包" : ""}
                    </span>
                  </span>
                )}
                {updateStatus?.phase === "up-to-date" && (
                  <span className={s.statusChip}>
                    <span className={s.statusDot} data-tone="ok" />
                    <span>已是最新</span>
                  </span>
                )}
              </div>
              <span className={s.rowDesc}>
                {updateStatus?.error
                  ? updateStatus.error
                  : updateStatus?.message ||
                    "优先从国内官方镜像（自动回退 GitHub）检查并拉取增量核心包或完整安装包，校验 SHA-256 后自动升级并重启。"}
              </span>
            </div>
            <div className={s.rowControls}>
              {updateStatus?.phase === "downloading" ? (
                <Button
                  type="button"
                  variant="soft"
                  color="red"
                  onClick={onCancelUpdate}
                >
                  <X size={14} />
                  取消下载
                </Button>
              ) : (
                <>
                  {updateStatus?.phase === "ready" && updateStatus.latestVersion ? (
                    <Button
                      type="button"
                      onClick={onRestartToApplyUpdate}
                    >
                      <RefreshCw size={14} />
                      立即重启并更新至 v{updateStatus.latestVersion}
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      disabled={updateStatus?.phase === "checking" || updateStatus?.phase === "installing"}
                      onClick={() => onOneClickUpdate({ interactive: false })}
                    >
                      {updateStatus?.phase === "checking" ? (
                        <RefreshCw size={14} />
                      ) : (
                        <ArrowDownToLine size={14} />
                      )}
                      {updateStatus?.hasUpdate && updateStatus.latestVersion
                        ? `一键更新至 v${updateStatus.latestVersion}`
                        : "检查并拉取最新版本"}
                    </Button>
                  )}
                  {updateStatus?.hasUpdate && (
                    <Button
                      type="button"
                      variant="soft"
                      color="gray"
                      disabled={updateStatus?.phase === "installing"}
                      onClick={() => onOneClickUpdate({ interactive: true })}
                    >
                      <FolderOpen size={14} />
                      打开安装向导更新
                    </Button>
                  )}
                </>
              )}
              <Button
                type="button"
                variant="ghost"
                color="gray"
                onClick={() => void window.blushHub.openUpdateReleasePage()}
              >
                <ExternalLink size={14} />
                GitHub 发行页
              </Button>
            </div>
          </div>

          {(updateStatus?.phase === "downloading" || updateStatus?.phase === "installing") && (
            <div className={`${s.groupRow} ${s.groupRowStack}`}>
              <progress
                className={s.downloadProgress}
                max={100}
                value={typeof updateStatus.percent === "number" ? updateStatus.percent : undefined}
              />
            </div>
          )}

          <div className={s.groupRow}>
            <div className={s.rowCopy}>
              <span className={s.rowTitle} id="autoUpdateLabel">自动检查并后台下载更新</span>
              <span className={s.rowDesc}>启动及运行期间自动检查新版本并在后台静默下载校验，准备就绪后提醒你点击按钮一键重启升级。</span>
            </div>
            <Switch
              aria-labelledby="autoUpdateLabel"
              checked={settings?.autoDownloadUpdates ?? true}
              disabled={!settings || savingAutoUpdate}
              onCheckedChange={(value) => void handleAutoDownloadUpdates(value)}
            />
          </div>

          {updateStatus?.releaseNotes && updateStatus.hasUpdate && (
            <div className={`${s.groupRow} ${s.groupRowStack}`}>
              <span className={s.fieldLabel}>v{updateStatus.latestVersion} 更新说明：</span>
              <pre className={s.logPre}>{updateStatus.releaseNotes}</pre>
            </div>
          )}
        </div>
      </div>

      {/* Appearance */}
      <div className={s.sectionBlock}>
        <h2 className={s.sectionHeading}>界面外观</h2>
        <div className={s.group}>
          <div className={s.groupRow}>
            <div className={s.rowCopy}>
              <span className={s.rowTitle}>界面主题</span>
              <span className={s.rowDesc}>采用 BlushNext 双主题体系，支持浅色、深色与跟随系统无闪烁切换。</span>
            </div>
            <SegmentedControl.Root
              aria-label="界面主题"
              radius="full"
              value={themeValue}
              onValueChange={(value) => {
                if (value === "dark" || value === "light" || value === "system") {
                  onChangeTheme(value);
                }
              }}
            >
              <SegmentedControl.Item value="dark">深色</SegmentedControl.Item>
              <SegmentedControl.Item value="light">浅色</SegmentedControl.Item>
              <SegmentedControl.Item value="system">跟随系统</SegmentedControl.Item>
            </SegmentedControl.Root>
          </div>
        </div>
      </div>

      {/* Key & Gateway */}
      <div className={s.sectionBlock}>
        <h2 className={s.sectionHeading}>导入密钥与网关站点</h2>
        <div className={s.group}>
          <div className={s.groupRow}>
            <div className={s.rowCopy}>
              <span className={s.rowTitle} id="autoRestartLabel">配置变更后自动重启运行中的桌面客户端</span>
              <span className={s.rowDesc}>适用于 Windows 上的配置导入、还原、切回官方和 Claude 本地路由切换。不会关闭终端。Codex 中文修复与迁移会单独处理重启。</span>
            </div>
            <Switch
              aria-labelledby="autoRestartLabel"
              checked={settings?.autoRestartClients ?? true}
              disabled={!settings || savingRestart}
              onCheckedChange={(value) => void handleAutoRestart(value)}
            />
          </div>
          <div className={s.groupRow}>
            <div className={s.rowCopy}>
              <span className={s.rowTitle}>自定义持久 API Key（可选）</span>
              <span className={s.rowDesc}>
                {settings?.customApiKeyStorageError
                  ? "当前系统加密存储暂不可用，无法解密已保存的自定义密钥（原有密文已保留，可重新保存或清除）。"
                  : settings?.hasCustomApiKey
                    ? `当前账号已绑定加密自定义密钥：${settings.customApiKeyMasked}（仅限当前站点与当前账号使用）。`
                    : settings?.customApiKeyScopeMismatch
                      ? "已检测到其他站点或账号保存的自定义密钥，为防止跨站/跨号泄露已对当前账号自动禁用；如需在当前账号使用请重新保存或清除。"
                      : "默认留空即可：导入时会自动签发或复用该分组专属的永久密钥（未升级后端时自动回退至桌面复合密钥）。"}
              </span>
            </div>
            <div className={s.rowControls}>
              <TextField.Root
                className={s.inputFixed}
                type="password"
                placeholder="sk-..."
                autoComplete="off"
                aria-label="自定义持久 API Key"
                value={customKeyDraft}
                onChange={(event) => setCustomKeyDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.nativeEvent.isComposing && !savingKey) {
                    event.preventDefault();
                    void handleSaveCustomKey();
                  }
                }}
              />
              <Button type="button" disabled={savingKey} onClick={() => void handleSaveCustomKey()}>
                <KeyRound size={14} />
                保存密钥
              </Button>
              {(settings?.hasCustomApiKey || settings?.hasStoredCustomApiKey) && (
                <Button
                  type="button"
                  variant="ghost"
                  color="gray"
                  disabled={savingKey}
                  onClick={() => void handleClearCustomKey()}
                >
                  <Trash2 size={14} />
                  清除
                </Button>
              )}
            </div>
          </div>

          <div className={s.groupRow}>
            <div className={s.rowCopy}>
              <span className={s.rowTitle}>中转站服务地址</span>
              <span className={s.rowDesc}>
                当前生效地址：{activeSignedOrigin || effectiveOrigin}
                {activeSignedOrigin && activeSignedOrigin !== effectiveOrigin
                  ? `（已保存待生效地址：${effectiveOrigin}，退出重登录后切换）`
                  : ""}
                {settingsMeta?.authOriginSource === "env" ? "（由环境变量锁定）" : ""}
              </span>
            </div>
            <div className={s.rowControls}>
              <TextField.Root
                className={s.inputFixed}
                type="url"
                placeholder="https://blushapi.com"
                aria-label="中转站服务地址"
                value={originDraft}
                onChange={(event) => setOriginDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.nativeEvent.isComposing && !savingOrigin) {
                    event.preventDefault();
                    void handleSaveOrigin();
                  }
                }}
              />
              <Button
                type="button"
                variant="soft"
                color="gray"
                disabled={savingOrigin}
                onClick={() => void handleSaveOrigin()}
              >
                更新地址
              </Button>
            </div>
          </div>

          <div className={s.groupRow}>
            <div className={s.rowCopy}>
              <span className={s.rowTitle}>客户端安装包国内镜像清单（可选）</span>
              <span className={s.rowDesc}>
                {settings?.installerManifestUrl
                  ? `当前自定义镜像清单：${settings.installerManifestUrl}（校验官方 SHA-256，不可用时自动回退官方源）`
                  : `默认自动读取 ${effectiveOrigin}/installers.json（国内 OSS / COS 满速免代理下载并校验官方 SHA-256，不可用时自动回退官方源）`}
              </span>
            </div>
            <div className={s.rowControls}>
              <TextField.Root
                className={s.inputFixed}
                type="url"
                placeholder="https://blushapi.com/installers.json"
                aria-label="客户端安装包国内镜像清单"
                value={manifestDraft}
                onChange={(event) => setManifestDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.nativeEvent.isComposing && !savingManifest) {
                    event.preventDefault();
                    void handleSaveManifest();
                  }
                }}
              />
              <Button
                type="button"
                variant="soft"
                color="gray"
                disabled={savingManifest}
                onClick={() => void handleSaveManifest()}
              >
                保存镜像源
              </Button>
            </div>
          </div>
        </div>
      </div>

      {/* Console & Account Security */}
      <div className={s.sectionBlock}>
        <h2 className={s.sectionHeading}>控制台与账号安全</h2>
        <div className={s.group}>
          <div className={s.groupRow}>
            <div className={s.rowCopy}>
              <span className={s.rowTitle}>BlushAPI 网页控制台</span>
              <span className={s.rowDesc}>在浏览器中查看详细令牌调用日志、API Key 列表与模型广场。</span>
            </div>
            <div className={s.rowControls}>
              <Button
                type="button"
                variant="soft"
                color="gray"
                onClick={() => void window.blushHub.openWebConsole("/keys")}
              >
                <ExternalLink size={14} />
                管理 API Keys
              </Button>
              <Button
                type="button"
                variant="soft"
                color="gray"
                onClick={() => void window.blushHub.openWebConsole("/usage")}
              >
                <ExternalLink size={14} />
                查看用量明细
              </Button>
            </div>
          </div>

          <div className={s.groupRow}>
            <div className={s.rowCopy}>
              <span className={s.rowTitle}>退出当前账号</span>
              <span className={s.rowDesc}>
                仅清除 BlushHub 本机登录会话，不会吊销已导入到 Codex / Claude / Antigravity 的持久密钥。
              </span>
            </div>
            <div className={s.rowControls}>
              <Button
                type="button"
                variant={signOutArmed ? "solid" : "soft"}
                color={signOutArmed ? "red" : "gray"}
                onClick={() => void handleSignOutClick()}
              >
                <LogOut size={14} />
                {signOutArmed ? "再次点击确认退出" : "退出登录"}
              </Button>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
