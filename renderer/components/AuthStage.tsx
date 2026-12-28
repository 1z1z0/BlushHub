import { useEffect, useState } from "react";
import { Button, Spinner, TextField } from "@radix-ui/themes";
import { ChevronRight, Globe, LogIn, RefreshCw, X } from "lucide-react";
import { Brand } from "../ui/Blush";
import type { AuthStatus, PublicSettings, SettingsMeta, ToastInput } from "../types/blushHub";
import s from "../App.module.css";

interface AuthStageProps {
  auth: AuthStatus;
  clearing: boolean;
  onClearAll: () => void;
  settings: PublicSettings | null;
  settingsMeta: SettingsMeta | null;
  onShowToast: (toast: ToastInput) => void;
}

export function AuthStage({ auth, settings, settingsMeta, onShowToast, clearing, onClearAll }: AuthStageProps) {
  const [originDraft, setOriginDraft] = useState(settings?.authBaseUrlOverride ?? "");
  const [savingOrigin, setSavingOrigin] = useState(false);

  useEffect(() => {
    setOriginDraft(settings?.authBaseUrlOverride ?? "");
  }, [settings?.authBaseUrlOverride]);

  const effectiveOrigin = settingsMeta?.effectiveAuthOrigin || auth.origin || "https://blushapi.com";
  const isChecking = auth.state === "checking";
  const isWaiting = auth.state === "waiting-browser";
  const isExchanging = auth.state === "exchanging";
  const isBusy = isChecking || isWaiting || isExchanging;
  const isWebWindow = auth.loginMode === "web-window";

  let stateTitle = "使用 BlushAPI 账号登录";
  let stateDesc = "支持一键拉取所有已授权模型分组、自动配置本地编程工具并同步账户余额。";

  if (isChecking) {
    stateTitle = "正在验证本机安全会话…";
    stateDesc = "正在与 BlushAPI 核对登录状态与账户额度。";
  } else if (isWaiting) {
    stateTitle = isWebWindow ? "请在弹出的登录窗口中登录…" : "等待浏览器完成授权…";
    stateDesc = isWebWindow
      ? "支持邮箱密码、LinuxDo、Google、微信等方式登录，登录成功后窗口将自动关闭并同步账号数据。"
      : "已在系统默认浏览器打开 BlushAPI 授权页面，确认授权后将自动返回客户端。";
  } else if (isExchanging) {
    stateTitle = "正在建立安全会话并同步余额…";
    stateDesc = "已获取授权凭证，正在拉取账户信息。";
  }

  async function handleSaveOrigin() {
    setSavingOrigin(true);
    try {
      const trimmed = originDraft.trim();
      const res = await window.blushHub.updateSettings({ authBaseUrlOverride: trimmed });
      if (!res?.ok) {
        onShowToast({
          heading: "站点地址无效",
          message: res?.error || "请输入合法的 HTTPS 地址。",
          tone: "error",
        });
        return;
      }
      onShowToast({
        message: trimmed
          ? `已切换至 ${res.meta?.effectiveAuthOrigin || trimmed}`
          : "已恢复默认站点 https://blushapi.com",
        tone: "success",
      });
    } finally {
      setSavingOrigin(false);
    }
  }

  async function handleReopenAuthorize() {
    const res = await window.blushHub.reopenAuthorizePage();
    if (!res?.ok) {
      onShowToast({
        message: res?.error || "无法重新打开授权窗口。",
        tone: "error",
      });
    }
  }

  return (
    <section className={s.authWrap} aria-label="登录 BlushAPI">
      <div className={s.authPanel}>
        <div className={s.authHeader}>
          <Brand size={40} />
          <h1 className={s.authTitle}>连接 BlushAPI 启动台</h1>
          <p className={s.authDesc}>
            一键下载并安装 Codex、Claude（Claude Code）与 Antigravity（反重力）官方桌面客户端，免去繁琐配置切换，直接导入中转站模型并在客户端内随时充值额度。
          </p>
        </div>

        {auth.message && (
          <div className={s.banner} data-tone={auth.notice ? undefined : "danger"} role={auth.notice ? "status" : "alert"}>
            <span>{auth.message}</span>
          </div>
        )}

        <div className={s.group}>
          <div className={s.groupRow}>
            <div className={s.rowCopy}>
              <div className={s.rowTitleLine}>
                {isBusy && <Spinner size="1" />}
                <span className={s.rowTitle}>{stateTitle}</span>
              </div>
              <span className={s.rowDesc}>{stateDesc}</span>
            </div>
          </div>

          <div className={s.groupRow}>
            <div className={s.rowControls}>
              <Button
                id="signInBtn"
                type="button"
                disabled={isBusy}
                onClick={() => void window.blushHub.signIn()}
              >
                <LogIn size={14} />
                一键登录 BlushAPI
              </Button>

              {!isBusy && (
                <Button
                  type="button"
                  variant="soft"
                  color="gray"
                  onClick={() => void window.blushHub.signInPkce()}
                >
                  <Globe size={14} />
                  外部浏览器授权
                </Button>
              )}

              {isWaiting && (isWebWindow || auth.canReopenBrowser) && (
                <Button
                  type="button"
                  variant="soft"
                  color="gray"
                  onClick={() => void handleReopenAuthorize()}
                >
                  唤起登录窗口
                </Button>
              )}

              {!isBusy && auth.canRetrySaved && (
                <Button
                  type="button"
                  variant="soft"
                  color="gray"
                  onClick={() => void window.blushHub.retrySession()}
                >
                  <RefreshCw size={14} />
                  重试恢复会话
                </Button>
              )}

              {isWaiting && (
                <Button
                  type="button"
                  variant="ghost"
                  color="gray"
                  onClick={() => void window.blushHub.cancelSignIn()}
                >
                  <X size={14} />
                  取消等待
                </Button>
              )}
            </div>
          </div>
        </div>

        <details className={s.authOriginBox}>
          <summary className={s.detailsSummary}>
            <ChevronRight size={14} />
            <span>自定义中转站地址（当前：{effectiveOrigin}）</span>
          </summary>
          <div className={s.authOriginRow}>
            <TextField.Root
              className={s.inputGrow}
              type="url"
              placeholder="https://blushapi.com"
              aria-label="自定义中转站地址"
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
              应用地址
            </Button>
          </div>
        </details>
        <Button type="button" variant="ghost" color="gray" disabled={clearing} onClick={onClearAll}>
          {clearing ? "正在清空…" : "清空所有接入配置，切回官方登录"}
        </Button>
      </div>
    </section>
  );
}
