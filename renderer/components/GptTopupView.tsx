import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, TextField } from "@radix-ui/themes";
import {
  CheckCircle2,
  ClipboardCopy,
  ClipboardPaste,
  ExternalLink,
  KeyRound,
  RefreshCw,
  ShoppingBag,
  Sparkles,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import openaiIconUrl from "../ui/brand-icons/openai.svg";
import {
  formatDateTime,
  type ChatGptSessionInspection,
  type GptTopupConfig,
  type GptTopupOrderRecord,
  type ToastInput,
} from "../types/blushHub";
import s from "../App.module.css";

const FALLBACK_CONFIG: GptTopupConfig = {
  schemaVersion: 1,
  providerName: "UpGPTs 24h 免密自动直充",
  buyUrl: "https://www.qfcc99.com/shop/jackma",
  redeemUrl: "https://upgpts.com/recharge/",
  supportUrl: "https://upgpts.com/consult/",
  notice:
    "支持微信支付与支付宝自动发卡；先在下方完成待充账号免密预检，购卡后填入卡密即可一键唤起自动充值台开通（全程约 1~3 分钟）。",
  plans: [
    {
      id: "plus_1m",
      title: "ChatGPT Plus 直充",
      officialTag: "官方 $20/月标准档",
      priceLabel: "¥165",
      unitLabel: "/ 月 · 全地区通用直充",
      badgeText: "主推爆款",
      targetTier: "plus",
      buyUrl: "https://www.qfcc99.com/shop/jackma",
      redeemUrl: "https://upgpts.com/recharge/",
      features: [
        "美区官方标准渠道免密直充，不限新老 Free 账号，保留全部历史对话",
        "解锁 GPT-5 / o3 高阶推理模型及 Codex 桌面端完整配额",
        "支持微信 / 支付宝扫码自动发卡，24 小时全自动 1~3 分钟到账",
      ],
    },
    {
      id: "pro_100_1m",
      title: "ChatGPT Pro 100",
      officialTag: "官方 $100 档 · 5x 配额",
      priceLabel: "¥790",
      unitLabel: "/ 月 · 高频研发算力",
      badgeText: "5 倍额度",
      targetTier: "pro",
      buyUrl: "https://upgpts.com/services/chatgpt/pro",
      redeemUrl: "https://upgpts.com/recharge/",
      features: [
        "约为 Plus 套餐 5 倍的高阶模型与 Codex 编程智能体调用配额",
        "支持 Free 账号或已到期账号原号免密升级",
        "自动核销开通，临时 Session 凭证用完即焚",
      ],
    },
    {
      id: "pro_200_1m",
      title: "ChatGPT Pro 200",
      officialTag: "官方 $200/月满血档",
      priceLabel: "¥1490",
      unitLabel: "/ 月 · 旗舰无限推理",
      badgeText: "10 倍满血",
      targetTier: "pro",
      buyUrl: "https://upgpts.com/services/chatgpt/pro",
      redeemUrl: "https://upgpts.com/recharge/",
      features: [
        "解锁 Pro 最高推理强度、Deep Research 与 Codex 超高并发配额",
        "面向重度全栈开发与高算力科研场景的满血个人订阅",
        "原号免密直充，支持随时在本页核验官方到账状态",
      ],
    },
  ],
};

const PLAN_TYPE_LABELS: Record<ChatGptSessionInspection["planType"], string> = {
  free: "Free（免费版）",
  plus: "Plus（订阅生效中）",
  pro: "Pro（订阅生效中）",
  team: "Team（团队版）",
  enterprise: "Enterprise（企业版）",
  unknown: "已登录账号",
};

interface GptTopupViewProps {
  accountKey: string;
  onShowToast: (toast: ToastInput) => void;
}

function safeHostOf(rawUrl: string): string {
  try {
    return new URL(rawUrl).host;
  } catch {
    return "";
  }
}

export function GptTopupView({ accountKey, onShowToast }: GptTopupViewProps) {
  const [config, setConfig] = useState<GptTopupConfig>(FALLBACK_CONFIG);
  const [configRevision, setConfigRevision] = useState<number>(1);
  const [orders, setOrders] = useState<GptTopupOrderRecord[]>([]);
  const [selectedPlanId, setSelectedPlanId] = useState<string>("plus_1m");
  const [loadingConfig, setLoadingConfig] = useState(false);

  const [sessionInfo, setSessionInfo] = useState<ChatGptSessionInspection | null>(null);
  const [sessionError, setSessionError] = useState("");
  const [showManualEditor, setShowManualEditor] = useState(false);
  const [manualSessionText, setManualSessionText] = useState("");
  const [inspectingSession, setInspectingSession] = useState(false);

  const [cdkCode, setCdkCode] = useState("");
  const [openingBuy, setOpeningBuy] = useState(false);
  const [startingRedeem, setStartingRedeem] = useState(false);
  const [verifyingOrderId, setVerifyingOrderId] = useState<string | null>(null);
  const ownerRef = useRef(accountKey);
  ownerRef.current = accountKey;

  const loadTopupState = useCallback(
    async (refresh = false, showToastFeedback = false) => {
      const currentOwner = ownerRef.current;
      if (refresh) setLoadingConfig(true);
      try {
        const res = await window.blushHub.getGptTopupState({ refresh });
        if (ownerRef.current !== currentOwner) return;
        if (res?.ok) {
          if (res.config) {
            setConfig(res.config);
            setSelectedPlanId((prev) =>
              res.config!.plans.some((p) => p.id === prev) ? prev : (res.config!.plans[0]?.id ?? "plus_1m"),
            );
          }
          if (typeof res.configRevision === "number") {
            setConfigRevision(res.configRevision);
          }
          if (Array.isArray(res.orders)) {
            setOrders(res.orders);
          }
          if (showToastFeedback) {
            onShowToast({ message: "代充套餐与通道配置已同步。", duration: 2_200 });
          }
        }
      } finally {
        if (refresh && ownerRef.current === currentOwner) setLoadingConfig(false);
      }
    },
    [onShowToast],
  );

  // Reset sensitive inputs & reload partitioned orders whenever the logged-in BlushHub account changes.
  useEffect(() => {
    setSessionInfo(null);
    setSessionError("");
    setManualSessionText("");
    setCdkCode("");
    setOrders([]);
    void loadTopupState(true, false);
  }, [accountKey, loadTopupState]);

  const activePlan = useMemo(
    () => config.plans.find((item) => item.id === selectedPlanId) ?? config.plans[0] ?? FALLBACK_CONFIG.plans[0],
    [config.plans, selectedPlanId],
  );

  const eligibility = useMemo(() => {
    if (!sessionInfo) {
      return {
        ready: false,
        warning: sessionError,
        summary: "请先完成待充账号免密预检，系统将自动核查账号是否处于可充值的未订阅状态。",
      };
    }

    if (activePlan.targetTier === "plus" && !sessionInfo.eligibleForPlus) {
      return {
        ready: false,
        warning: `检测到账号（${sessionInfo.email || "当前账号"}）正处于 ${PLAN_TYPE_LABELS[sessionInfo.planType]} 有效期内，OpenAI 官方不支持未到期叠加购买 Plus，请等当前订阅过期后再购卡，或改选升级 Pro。`,
        summary: "",
      };
    }

    if (activePlan.targetTier === "pro" && !sessionInfo.eligibleForPro) {
      return {
        ready: false,
        warning: `检测到账号（${sessionInfo.email || "当前账号"}）已是活跃 Pro 订阅状态，无需重复充值。`,
        summary: "",
      };
    }

    return {
      ready: true,
      warning: "",
      summary: `已就绪：${sessionInfo.email || sessionInfo.userId || "已识别账号"}（当前 ${PLAN_TYPE_LABELS[sessionInfo.planType]}，可安全充值 ${activePlan.title}）`,
    };
  }, [activePlan.targetTier, activePlan.title, sessionError, sessionInfo]);

  async function handleOpenSessionPage() {
    const res = await window.blushHub.openChatGptSessionPage();
    if (!res?.ok) {
      onShowToast({ message: res?.error || "无法打开浏览器。", tone: "error" });
      return;
    }
    onShowToast({
      heading: "已在浏览器打开 ChatGPT 会话页",
      message: "请在页面按 Ctrl+A 全选并 Ctrl+C 复制，随后回到此处点击「从剪贴板一键识别」。",
    });
  }

  async function handleReadFromClipboard() {
    const currentOwner = ownerRef.current;
    setInspectingSession(true);
    try {
      const res = await window.blushHub.inspectChatGptSession({ fromClipboard: true });
      if (ownerRef.current !== currentOwner) return;
      if (!res?.ok || !res.session) {
        setSessionInfo(null);
        setSessionError(res?.error || "未能从剪贴板识别有效的 ChatGPT 会话 JSON。");
        onShowToast({
          heading: "账号识别未通过",
          message: res?.error || "请确认已在浏览器登录 ChatGPT 并复制 api/auth/session 的全部内容。",
          tone: "error",
        });
        return;
      }
      setSessionInfo(res.session);
      setSessionError("");
      setManualSessionText(res.session.normalizedJson);
      onShowToast({
        heading: "ChatGPT 账号预检通过",
        message: `已识别 ${res.session.email || res.session.userId || ""}（${PLAN_TYPE_LABELS[res.session.planType]}）。`,
        tone: "success",
      });
    } finally {
      if (ownerRef.current === currentOwner) setInspectingSession(false);
    }
  }

  async function handleParseManualText() {
    const currentOwner = ownerRef.current;
    setInspectingSession(true);
    try {
      const res = await window.blushHub.inspectChatGptSession({ rawText: manualSessionText });
      if (ownerRef.current !== currentOwner) return;
      if (!res?.ok || !res.session) {
        setSessionInfo(null);
        setSessionError(res?.error || "粘贴的 Session JSON 格式无效。");
        onShowToast({
          heading: "Session 校验未通过",
          message: res?.error || "请粘贴完整的 api/auth/session JSON 内容。",
          tone: "error",
        });
        return;
      }
      setSessionInfo(res.session);
      setSessionError("");
      setShowManualEditor(false);
      onShowToast({
        heading: "Session 校验通过",
        message: `已识别 ${res.session.email || res.session.userId || ""}。`,
        tone: "success",
      });
    } finally {
      if (ownerRef.current === currentOwner) setInspectingSession(false);
    }
  }

  async function handleCopyText(text: string, label: string) {
    if (!text.trim()) {
      onShowToast({ message: `当前没有可复制的${label}。`, tone: "error" });
      return;
    }
    const res = await window.blushHub.writeClipboardText(text);
    if (!res?.ok) {
      onShowToast({ message: res?.error || "写入剪贴板失败。", tone: "error" });
      return;
    }
    onShowToast({ message: `已复制${label}到剪贴板，可直接在激活窗口按 Ctrl+V 粘贴。`, tone: "success", duration: 2_600 });
  }

  async function handlePasteCdkFromClipboard() {
    const res = await window.blushHub.readClipboardText();
    const raw = (res?.text || "").trim();
    if (!raw) {
      onShowToast({ message: "剪贴板为空，请先复制购买到的代充卡密。", tone: "error" });
      return;
    }
    if (raw.startsWith("{") && raw.includes("accessToken")) {
      onShowToast({
        heading: "剪贴板中是 Session JSON",
        message: "请将购买到的卡密兑换码（如 16 位字母数字码）粘贴到卡密输入框。",
        tone: "error",
      });
      return;
    }
    setCdkCode(raw.slice(0, 128));
    onShowToast({ message: "已从剪贴板填入卡密。", duration: 2_000 });
  }

  async function handleOpenBuyWindow(external = false) {
    if (sessionInfo && !eligibility.ready) {
      onShowToast({
        heading: "当前待充账号存在订阅冲突",
        message: eligibility.warning || "请先更换为已到期的 Free 账号后再购卡，避免卡密无法核销。",
        tone: "error",
      });
      return;
    }
    setOpeningBuy(true);
    try {
      const res = await window.blushHub.openGptTopupBuy({
        planId: activePlan.id,
        external,
        configRevision,
      });
      if (res?.staleConfig && res.config) {
        setConfig(res.config);
        if (typeof res.configRevision === "number") setConfigRevision(res.configRevision);
        setSelectedPlanId((prev) =>
          res.config!.plans.some((p) => p.id === prev) ? prev : (res.config!.plans[0]?.id ?? "plus_1m"),
        );
        onShowToast({
          heading: "代充套餐配置已更新",
          message: res.error || "价格或渠道链接已同步最新配置，请确认后再次点击购买。",
          tone: "info",
        });
        return;
      }
      if (!res?.ok) {
        onShowToast({ heading: "无法打开购卡页", message: res?.error || "请稍后重试。", tone: "error" });
        return;
      }
      const host = safeHostOf(res.url || activePlan.buyUrl);
      onShowToast({
        heading: external ? "已在浏览器打开购卡页" : "已打开内置微信 / 支付宝购卡窗口",
        message: `目标站点：${host || "代充渠道"}。付款后复制自动发放的卡密（CDK），回到本页第 3 步填入即可。`,
      });
    } finally {
      setOpeningBuy(false);
    }
  }

  async function handleStartActivation(external = false) {
    const cleanCdk = cdkCode.trim();
    if (cleanCdk && cleanCdk.startsWith("{") && cleanCdk.includes("accessToken")) {
      onShowToast({
        heading: "卡密输入框不能填入 Session JSON",
        message: "请在此处填入购买到的卡密兑换码（CDK），而非 ChatGPT 会话 JSON。",
        tone: "error",
      });
      return;
    }
    if (!cleanCdk && !sessionInfo) {
      onShowToast({
        heading: "请先识别待充账号或填入卡密",
        message: "建议先完成第 2 步账号预检并填入购买到的卡密，以便自动复制凭证并记录订单。",
        tone: "error",
      });
      return;
    }
    if (sessionInfo && !eligibility.ready) {
      onShowToast({
        heading: "账号订阅冲突拦截",
        message: eligibility.warning,
        tone: "error",
      });
      return;
    }

    setStartingRedeem(true);
    try {
      // Only auto-copy CDK (never auto-copy raw ChatGPT Session JSON / accessToken into OS clipboard without explicit user click).
      if (cleanCdk) {
        const copyRes = await window.blushHub.writeClipboardText(cleanCdk);
        if (!copyRes?.ok) {
          onShowToast({ message: copyRes?.error || "自动复制卡密失败，可手动复制后粘贴。", tone: "info" });
        }
      }

      const res = await window.blushHub.startGptTopupRedeem({
        planId: activePlan.id,
        cdk: cleanCdk,
        rawSessionJson: sessionInfo?.normalizedJson || "",
        external,
        recordOrder: Boolean(cleanCdk || sessionInfo),
        configRevision,
      });

      if (res?.staleConfig && res.config) {
        setConfig(res.config);
        if (typeof res.configRevision === "number") setConfigRevision(res.configRevision);
        setSelectedPlanId((prev) =>
          res.config!.plans.some((p) => p.id === prev) ? prev : (res.config!.plans[0]?.id ?? "plus_1m"),
        );
        onShowToast({
          heading: "代充套餐配置已更新",
          message: res.error || "渠道配置刚刚更新，请确认目标站点与套餐后再重新启动。",
          tone: "info",
        });
        return;
      }

      if (!res?.ok) {
        onShowToast({ heading: "启动充值激活台未完成", message: res?.error || "请重试。", tone: "error" });
        return;
      }
      if (Array.isArray(res.orders)) setOrders(res.orders);

      const redeemHost = safeHostOf(res.url || activePlan.redeemUrl);
      onShowToast({
        heading: external ? "已在浏览器打开自动充值激活台" : "已唤起内置自动充值激活台",
        message: cleanCdk
          ? `已连接第三方激活台（${redeemHost}），并帮您复制卡密。请确认站点后按需手动点击下方「复制 Session 凭证」完成激活。`
          : `已连接第三方激活台（${redeemHost}）。请确认目标站点后按需手动复制卡密与 Session 凭证完成升级。`,
        tone: "success",
        duration: 6_500,
      });
    } finally {
      setStartingRedeem(false);
    }
  }

  async function handleVerifyOrder(orderId: string) {
    setVerifyingOrderId(orderId);
    try {
      const res = await window.blushHub.updateGptTopupOrder({
        orderId,
        action: "verify_session",
      });
      if (Array.isArray(res?.orders)) setOrders(res.orders);
      if (!res?.ok) {
        onShowToast({
          heading: res?.notYetActive ? "官方订阅状态同步中" : "无法从剪贴板核验",
          message:
            res?.error ||
            "请先在浏览器刷新 chatgpt.com/api/auth/session 并全选复制后，再点击核验到账。",
          tone: res?.notYetActive ? "info" : "error",
        });
        return;
      }
      // Wipe temporary session from renderer memory only if it matches the verified order's account.
      const matchedOrder = orders.find((o) => o.id === orderId);
      if (
        !matchedOrder?.email ||
        !sessionInfo?.email ||
        matchedOrder.email.toLowerCase() === sessionInfo.email.toLowerCase()
      ) {
        setSessionInfo(null);
        setManualSessionText("");
        setCdkCode("");
      }
      onShowToast({
        heading: `已核验到账（${(res.verifiedPlan || "PLUS").toUpperCase()} 生效中）`,
        message: "恭喜！您的 ChatGPT 官方订阅已激活生效，本机内存中的临时会话凭证已自动清除。",
        tone: "success",
      });
    } finally {
      setVerifyingOrderId(null);
    }
  }

  async function handleOrderAction(orderId: string, action: "complete" | "delete") {
    const res = await window.blushHub.updateGptTopupOrder({ orderId, action });
    if (res?.ok && Array.isArray(res.orders)) {
      setOrders(res.orders);
      if (action === "complete") {
        onShowToast({ message: "已手动标记该记录完成（未通过官方 Session 自动核验）。", tone: "success" });
      }
    } else if (!res?.ok) {
      onShowToast({ message: res?.error || "更新代充记录失败。", tone: "error" });
    }
  }

  return (
    <section className={s.pageRail} aria-label="GPT 账号代充">
      {/* Page Header */}
      <div className={s.pageHeader}>
        <div>
          <h1 className={s.pageTitle}>GPT 账号代充</h1>
          <p className={s.pageSubtitle}>
            24 小时免账号密码自助升级 ChatGPT Plus / Pro，支持微信与支付宝自动发卡、本地防误充预检及内置一键核销。
          </p>
        </div>
        <div className={s.rowControls}>
          <span className={s.statusChip}>
            <span className={s.statusDot} data-tone="ok" />
            <span>{config.providerName}</span>
          </span>
          <Button
            type="button"
            variant="soft"
            color="gray"
            disabled={loadingConfig}
            onClick={() => void loadTopupState(true, true)}
          >
            <RefreshCw size={14} />
            刷新通道
          </Button>
        </div>
      </div>

      {/* Section 1: Plan Tier Selection */}
      <div className={s.sectionBlock}>
        <h2 className={s.sectionHeading}>1. 选择代充套餐</h2>
        <div className={s.planGrid} role="radiogroup" aria-label="GPT 代充套餐">
          {config.plans.map((plan) => {
            const selected = plan.id === activePlan.id;
            return (
              <button
                key={plan.id}
                type="button"
                role="radio"
                aria-checked={selected}
                className={s.planCard}
                data-selected={selected ? "true" : "false"}
                onClick={() => setSelectedPlanId(plan.id)}
              >
                <div className={s.planCardTop}>
                  <span className={s.planCardBrand}>
                    <img
                      className={s.brandIcon}
                      data-brand="openai"
                      src={openaiIconUrl}
                      alt=""
                      aria-hidden="true"
                    />
                    <span>{plan.title}</span>
                  </span>
                  <span className={s.statusChip}>{plan.badgeText}</span>
                </div>

                <div className={s.planPriceLine}>
                  <span className={s.planPriceMain}>{plan.priceLabel}</span>
                  <span className={s.planPriceSub}>{plan.unitLabel}</span>
                </div>

                {plan.officialTag && <span className={s.rowDesc}>{plan.officialTag}</span>}

                <ul className={s.planFeatureList}>
                  {plan.features.map((feat) => (
                    <li key={feat} className={s.planFeatureItem}>
                      <span className={s.planFeatureDot} aria-hidden="true" />
                      <span>{feat}</span>
                    </li>
                  ))}
                </ul>
              </button>
            );
          })}
        </div>
      </div>

      {/* Section 2: Target ChatGPT Account Pre-check */}
      <div className={s.sectionBlock}>
        <h2 className={s.sectionHeading}>2. 待充 ChatGPT 账号免密预检（推荐购卡前先核验）</h2>
        <div className={s.group}>
          <div className={s.groupRow}>
            <div className={s.rowCopy}>
              <div className={s.rowTitleLine}>
                <span className={s.stepBadge}>1</span>
                <span className={s.rowTitle}>打开官方会话页并一键识别账号状态</span>
              </div>
              <span className={s.rowDesc}>
                点击打开 <code className={s.codeBadge}>chatgpt.com/api/auth/session</code>，全选复制（Ctrl+A → Ctrl+C）后点「从剪贴板一键识别」。
              </span>
            </div>
            <div className={s.rowControls}>
              <Button
                type="button"
                variant="soft"
                color="gray"
                onClick={() => void handleOpenSessionPage()}
              >
                <ExternalLink size={14} />
                打开 ChatGPT 会话页
              </Button>
              <Button
                type="button"
                disabled={inspectingSession}
                onClick={() => void handleReadFromClipboard()}
              >
                {inspectingSession ? <RefreshCw size={14} /> : <ClipboardPaste size={14} />}
                从剪贴板一键识别
              </Button>
              <Button
                type="button"
                variant="ghost"
                color="gray"
                onClick={() => setShowManualEditor((v) => !v)}
              >
                {showManualEditor ? "收起手动输入" : "手动粘贴 JSON"}
              </Button>
            </div>
          </div>

          {showManualEditor && (
            <div className={`${s.groupRow} ${s.groupRowStack}`}>
              <label className={s.fieldLabel} htmlFor="manualChatGptSessionInput">
                粘贴 https://chatgpt.com/api/auth/session 页面完整 JSON 内容：
              </label>
              <textarea
                id="manualChatGptSessionInput"
                className={s.sessionTextarea}
                placeholder='{"user":{"id":"user-...","email":"you@example.com"},"expires":"...","accessToken":"eyJ..."}'
                value={manualSessionText}
                onChange={(event) => {
                  setManualSessionText(event.target.value);
                  setSessionInfo(null);
                }}
              />
              <div className={s.rowControls}>
                <Button
                  type="button"
                  variant="soft"
                  disabled={inspectingSession || !manualSessionText.trim()}
                  onClick={() => void handleParseManualText()}
                >
                  校验粘贴内容
                </Button>
                {manualSessionText && (
                  <Button
                    type="button"
                    variant="ghost"
                    color="gray"
                    onClick={() => setManualSessionText("")}
                  >
                    清空输入框
                  </Button>
                )}
              </div>
            </div>
          )}

          <div className={s.groupRow}>
            <div className={s.rowCopy}>
              <div className={s.rowTitleLine}>
                <span className={s.stepBadge}>2</span>
                <span className={s.rowTitle}>本地资格预检结果</span>
                {sessionInfo ? (
                  <span className={s.statusChip}>
                    <span
                      className={s.statusDot}
                      data-tone={eligibility.ready ? "ok" : "warn"}
                    />
                    <span>{eligibility.ready ? "符合充值条件" : "订阅未到期拦截"}</span>
                  </span>
                ) : (
                  <span className={s.statusChip}>
                    <span className={s.statusDot} />
                    <span>待识别</span>
                  </span>
                )}
              </div>

              {sessionInfo ? (
                <span className={s.rowDesc}>
                  待充账号：<strong>{sessionInfo.email || sessionInfo.userId || "已授权用户"}</strong>
                  {sessionInfo.name ? `（${sessionInfo.name}）` : ""}
                  {" · "}当前状态：<strong>{PLAN_TYPE_LABELS[sessionInfo.planType]}</strong>
                  {sessionInfo.expiresAt ? ` · 会话有效至 ${formatDateTime(sessionInfo.expiresAt)}` : ""}
                  {" · "}令牌摘要：<code className={s.codeBadge}>{sessionInfo.tokenPreview}</code>
                </span>
              ) : (
                <span className={s.rowDesc}>
                  {sessionError || "本机内存级解析，提前拦截已开通 Plus 未到期等冲突情况，避免买完卡密无法核销。"}
                </span>
              )}

              {eligibility.warning && sessionInfo && (
                <span className={s.rowDesc}>
                  <TriangleAlert size={13} /> {eligibility.warning}
                </span>
              )}
            </div>

            {sessionInfo && (
              <div className={s.rowControls}>
                <Button
                  type="button"
                  variant="soft"
                  color="gray"
                  onClick={() => void handleCopyText(sessionInfo.normalizedJson, "Session JSON 凭证")}
                >
                  <ClipboardCopy size={14} />
                  复制 Session 凭证
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  color="gray"
                  onClick={() => {
                    setSessionInfo(null);
                    setSessionError("");
                    setManualSessionText("");
                  }}
                >
                  <Trash2 size={14} />
                  清除
                </Button>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Section 3: Live Purchase & Automated Activation */}
      <div className={s.sectionBlock}>
        <h2 className={s.sectionHeading}>3. 微信 / 支付宝购卡与一键自动充值开通</h2>
        <div className={s.group}>
          {/* Row A: Buy CDK */}
          <div className={s.groupRow}>
            <div className={s.rowCopy}>
              <div className={s.rowTitleLine}>
                <span className={s.stepBadge}>A</span>
                <span className={s.rowTitle}>
                  购买「{activePlan.title}」代充卡密（{activePlan.priceLabel}）
                </span>
              </div>
              <span className={s.rowDesc}>
                还没有卡密？点击右侧直接在客户端内置收银窗使用微信支付或支付宝购卡，付款后即刻自动发码。
              </span>
            </div>
            <div className={s.rowControls}>
              <Button
                type="button"
                variant="soft"
                disabled={openingBuy}
                onClick={() => void handleOpenBuyWindow(false)}
              >
                <ShoppingBag size={14} />
                内置窗口购卡（微信 / 支付宝）
              </Button>
              <Button
                type="button"
                variant="ghost"
                color="gray"
                disabled={openingBuy}
                onClick={() => void handleOpenBuyWindow(true)}
              >
                <ExternalLink size={14} />
                浏览器购卡
              </Button>
            </div>
          </div>

          {/* Row B: Enter CDK & Launch Built-in Auto-Activation Window */}
          <div className={s.groupRow}>
            <div className={s.rowCopy}>
              <div className={s.rowTitleLine}>
                <span className={s.stepBadge}>B</span>
                <span className={s.rowTitle}>填入卡密并唤起 24h 自动充值激活台</span>
              </div>
              <span className={s.rowDesc}>
                填入购买到的卡密后点击「开始自动充值开通」，系统将自动帮您复制卡密并弹出内置激活台，粘贴卡密与已识别的 Session 即可在 1~3 分钟内自动升级到账。
              </span>
            </div>
            <div className={s.rowControls}>
              <TextField.Root
                className={s.inputFixed}
                placeholder="输入或粘贴代充卡密（CDK）"
                aria-label="代充卡密"
                value={cdkCode}
                onChange={(event) => setCdkCode(event.target.value)}
              />
              <Button
                type="button"
                variant="ghost"
                color="gray"
                onClick={() => void handlePasteCdkFromClipboard()}
              >
                <KeyRound size={14} />
                粘贴卡密
              </Button>
              <Button
                type="button"
                disabled={startingRedeem}
                onClick={() => void handleStartActivation(false)}
              >
                <Sparkles size={14} />
                开始自动充值开通
              </Button>
            </div>
          </div>

          {/* Helper Quick-Copy Toolbar for Smooth Paste Inside Built-in Activation Window */}
          <div className={s.groupRow}>
            <div className={s.rowCopy}>
              <span className={s.rowDesc}>
                激活窗口快捷粘贴助手（目标第三方服务商：<strong>{safeHostOf(activePlan.redeemUrl) || config.providerName}</strong>）：仅在您主动点击下方按钮时才会将临时 Session 写入剪贴板，请确认服务商域名无误后再粘贴。
              </span>
            </div>
            <div className={s.rowControls}>
              <Button
                type="button"
                variant="soft"
                color="gray"
                disabled={!cdkCode.trim()}
                onClick={() => void handleCopyText(cdkCode.trim(), "代充卡密")}
              >
                <ClipboardCopy size={13} />
                ① 复制卡密
              </Button>
              <Button
                type="button"
                variant="soft"
                color="gray"
                disabled={!sessionInfo?.normalizedJson}
                onClick={() => void handleCopyText(sessionInfo?.normalizedJson || "", "Session JSON 凭证")}
              >
                <ClipboardCopy size={13} />
                ② 复制 Session 凭证
              </Button>
              <Button
                type="button"
                variant="ghost"
                color="gray"
                disabled={startingRedeem}
                onClick={() => void handleStartActivation(true)}
              >
                <ExternalLink size={13} />
                浏览器打开激活台
              </Button>
            </div>
          </div>

          {/* Safety & FAQ Details */}
          <details className={s.detailsBox}>
            <summary className={s.detailsSummary}>
              <CheckCircle2 size={13} />
              <span>安全机制与售后质保说明（点击展开）</span>
            </summary>
            <div className={s.detailsBody}>
              <span className={s.hintNote}>{config.notice}</span>
              <span className={s.hintNote}>
                1. <strong>零密码接触 & 凭证即焚</strong>：本机历史记录仅保存脱敏卡密摘要与邮箱，绝不将您的 <code className={s.codeBadge}>accessToken</code> 写入磁盘；核验到账后内存中的临时凭证也会自动清空。
              </span>
              <span className={s.hintNote}>
                2. <strong>到账核验方式</strong>：激活台提示开通成功后，回到浏览器刷新 <code className={s.codeBadge}>chatgpt.com/api/auth/session</code> 全选复制，点击下方记录栏的「核验官方到账」即可确认 Plus / Pro 已正式生效。
              </span>
            </div>
          </details>
        </div>
      </div>

      {/* Section 4: Local Top-Up Order Records & Official Upgrade Verification */}
      {orders.length > 0 && (
        <div className={s.sectionBlock}>
          <h2 className={s.sectionHeading}>最近代充记录与到账核验</h2>
          <div className={s.group}>
            {orders.map((order) => {
              const isVerifiedCompleted = order.status === "completed";
              const isManualCompleted = order.status === "manual_completed";
              const isDone = isVerifiedCompleted || isManualCompleted;
              const isVerifying = verifyingOrderId === order.id;
              return (
                <div key={order.id} className={s.groupRow}>
                  <div className={s.rowCopy}>
                    <div className={s.rowTitleLine}>
                      <span className={s.rowTitle}>{order.planTitle}</span>
                      <span className={s.statusChip}>
                        <span
                          className={s.statusDot}
                          data-tone={isDone ? "ok" : "warn"}
                        />
                        <span>
                          {isVerifiedCompleted
                            ? "已核验到账生效"
                            : isManualCompleted
                              ? "已手动标记完成"
                              : "充值激活中"}
                        </span>
                      </span>
                      <span className={s.codeBadge}>{order.cdkMasked}</span>
                    </div>
                    <span className={s.rowDesc}>
                      {order.email ? `账号：${order.email} · ` : ""}
                      金额：{order.priceLabel} · 创建于 {formatDateTime(order.createdAt)}
                      {order.completedAt ? ` · 完成于 ${formatDateTime(order.completedAt)}` : ""}
                    </span>
                  </div>
                  <div className={s.rowControls}>
                    {!isDone && (
                      <>
                        <Button
                          type="button"
                          variant="soft"
                          disabled={isVerifying}
                          onClick={() => void handleVerifyOrder(order.id)}
                        >
                          <RefreshCw size={13} />
                          核验官方到账
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          color="gray"
                          onClick={() => void handleOrderAction(order.id, "complete")}
                        >
                          标记完成
                        </Button>
                      </>
                    )}
                    <Button
                      type="button"
                      variant="ghost"
                      color="gray"
                      aria-label="删除此代充记录"
                      onClick={() => void handleOrderAction(order.id, "delete")}
                    >
                      <Trash2 size={13} />
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}
