import { useMemo, useState } from "react";
import { Button, SegmentedControl, TextField } from "@radix-ui/themes";
import {
  CheckCircle2,
  ClipboardPaste,
  ExternalLink,
  KeyRound,
  Mail,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import openaiIconUrl from "../ui/brand-icons/openai.svg";
import {
  formatDateTime,
  formatUsdBalance,
  type ChatGptSessionInspection,
  type ToastInput,
  type UserProfile,
} from "../types/blushHub";
import type { RechargePanelTab } from "../ui/RechargePanel";
import s from "../App.module.css";

type GptPlanId = "plus_1m" | "pro_1m" | "team_1m";
type PaymentMode = "qrcode" | "balance" | "cdk";

interface GptPlanSpec {
  id: GptPlanId;
  title: string;
  officialTag: string;
  priceDisplay: string;
  unitDisplay: string;
  badgeText: string;
  credentialMode: "session" | "email";
  features: readonly string[];
}

const GPT_PLANS: readonly GptPlanSpec[] = [
  {
    id: "plus_1m",
    title: "ChatGPT Plus 直充",
    officialTag: "官方 $20/月档",
    priceDisplay: "Plus 月卡",
    unitDisplay: "原号免密直充 · 30 天",
    badgeText: "热门首选",
    credentialMode: "session",
    features: [
      "免账号密码，完整保留原号聊天记录与自定义指令",
      "解锁 GPT-5 / o3 高阶推理模型及 Codex 桌面端配额",
      "要求待充账号当前为 Free 未订阅状态（不可叠加续期）",
    ],
  },
  {
    id: "pro_1m",
    title: "ChatGPT Pro 直充",
    officialTag: "官方 $200/月档",
    priceDisplay: "Pro 月卡",
    unitDisplay: "旗舰重度算力 · 30 天",
    badgeText: "无限推理",
    credentialMode: "session",
    features: [
      "解锁 Pro 专属最高推理强度、Deep Research 与高并发上限",
      "Codex 桌面与云端编程智能体超大额度支持",
      "原号免密直充，临时会话凭证履约后立即销毁",
    ],
  },
  {
    id: "team_1m",
    title: "ChatGPT Team 席位",
    officialTag: "官方工作区直邀",
    priceDisplay: "Team 月卡",
    unitDisplay: "仅需邮箱 · 免 Session",
    badgeText: "零绑卡风控",
    credentialMode: "email",
    features: [
      "仅需填写 ChatGPT 注册邮箱，自动发送官方入团邀请函",
      "个人主账号零支付绑卡风控，随时可在左上角切换空间",
      "独立工作区对话隔离，默认不参与官方模型训练",
    ],
  },
];

const PLAN_TYPE_LABELS: Record<ChatGptSessionInspection["planType"], string> = {
  free: "Free（免费版）",
  plus: "Plus（订阅生效中）",
  pro: "Pro（订阅生效中）",
  team: "Team（团队版）",
  enterprise: "Enterprise（企业版）",
  unknown: "已登录账号",
};

const EMAIL_CHECK_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

interface GptTopupViewProps {
  user: UserProfile | null;
  onGotoRecharge: (tab: RechargePanelTab) => void;
  onShowToast: (toast: ToastInput) => void;
}

export function GptTopupView({ user, onGotoRecharge, onShowToast }: GptTopupViewProps) {
  const [selectedPlanId, setSelectedPlanId] = useState<GptPlanId>("plus_1m");
  const [paymentMode, setPaymentMode] = useState<PaymentMode>("qrcode");

  const [sessionInfo, setSessionInfo] = useState<ChatGptSessionInspection | null>(null);
  const [sessionError, setSessionError] = useState("");
  const [showManualEditor, setShowManualEditor] = useState(false);
  const [manualSessionText, setManualSessionText] = useState("");
  const [inspectingSession, setInspectingSession] = useState(false);

  const [teamEmail, setTeamEmail] = useState(user?.email ?? "");
  const [cdkCode, setCdkCode] = useState("");
  const [submitNotice, setSubmitNotice] = useState("");

  const activePlan = useMemo(
    () => GPT_PLANS.find((item) => item.id === selectedPlanId) ?? GPT_PLANS[0],
    [selectedPlanId],
  );

  const eligibility = useMemo(() => {
    if (activePlan.credentialMode === "email") {
      const cleanEmail = teamEmail.trim();
      if (!cleanEmail) {
        return { ready: false, warning: "", summary: "请输入接收官方 Team 邀请邮件的 ChatGPT 账号邮箱。" };
      }
      if (!EMAIL_CHECK_RE.test(cleanEmail)) {
        return { ready: false, warning: "邮箱格式不正确，请核对后重新输入。", summary: "" };
      }
      return {
        ready: true,
        warning: "",
        summary: `将向 ${cleanEmail} 发送官方 ChatGPT Team 工作区邀请邮件。`,
      };
    }

    if (!sessionInfo) {
      return {
        ready: false,
        warning: sessionError,
        summary: "尚未识别待充 ChatGPT 账号，请先打开官方会话页并点击「从剪贴板一键识别」。",
      };
    }

    if (selectedPlanId === "plus_1m" && !sessionInfo.eligibleForPlus) {
      return {
        ready: false,
        warning: `检测到该账号（${sessionInfo.email || "当前账号"}）正处于 ${PLAN_TYPE_LABELS[sessionInfo.planType]} 有效期内，OpenAI 官方不支持未到期叠加续费 Plus，请等订阅到期后再充或改选 Team / Pro。`,
        summary: "",
      };
    }

    if (selectedPlanId === "pro_1m" && !sessionInfo.eligibleForPro) {
      return {
        ready: false,
        warning: `检测到该账号（${sessionInfo.email || "当前账号"}）已是活跃 Pro 订阅状态，无需重复充值。`,
        summary: "",
      };
    }

    return {
      ready: true,
      warning: "",
      summary: `已通过充值资格预检：${sessionInfo.email || sessionInfo.userId || "已识别账号"}（当前状态：${PLAN_TYPE_LABELS[sessionInfo.planType]}）`,
    };
  }, [activePlan.credentialMode, selectedPlanId, sessionError, sessionInfo, teamEmail]);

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
    setInspectingSession(true);
    setSubmitNotice("");
    try {
      const res = await window.blushHub.inspectChatGptSession({ fromClipboard: true });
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
        heading: "ChatGPT 账号识别成功",
        message: `已识别账号 ${res.session.email || res.session.userId || ""}（${PLAN_TYPE_LABELS[res.session.planType]}）。`,
        tone: "success",
      });
    } finally {
      setInspectingSession(false);
    }
  }

  async function handleParseManualText() {
    setInspectingSession(true);
    setSubmitNotice("");
    try {
      const res = await window.blushHub.inspectChatGptSession({ rawText: manualSessionText });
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
        message: `已识别账号 ${res.session.email || res.session.userId || ""}。`,
        tone: "success",
      });
    } finally {
      setInspectingSession(false);
    }
  }

  function handleClearSession() {
    setSessionInfo(null);
    setSessionError("");
    setManualSessionText("");
    setSubmitNotice("");
  }

  function handleSubmitOrder() {
    if (!eligibility.ready) {
      onShowToast({
        heading: "请先完成待充账号核验",
        message: eligibility.warning || eligibility.summary || "请先校验待充 ChatGPT 账号。",
        tone: "error",
      });
      return;
    }
    if (paymentMode === "cdk" && !cdkCode.trim()) {
      onShowToast({
        heading: "请输入代充卡密",
        message: "选择卡密核销模式时，请填写有效的代充专属 CDK 兑换码。",
        tone: "error",
      });
      return;
    }

    const targetAccount =
      activePlan.credentialMode === "email"
        ? teamEmail.trim()
        : sessionInfo?.email || sessionInfo?.userId || "当前已识别账号";

    const msg = `账号预检已通过（${targetAccount} · ${activePlan.title}）。上游自动履约接口配置上线后即可在此直接拉起自动代充。`;
    setSubmitNotice(msg);
    onShowToast({
      heading: "代充履约通道准备接入中",
      message: msg,
    });
  }

  return (
    <section className={s.pageRail} aria-label="GPT 账号代充">
      {/* Page Header */}
      <div className={s.pageHeader}>
        <div>
          <h1 className={s.pageTitle}>GPT 账号代充</h1>
          <p className={s.pageSubtitle}>
            免账号密码自助升级 ChatGPT 官方订阅，内置账号资格预检防误充，临时会话凭证履约后自动销毁。
          </p>
        </div>
        <div className={s.rowControls}>
          <span className={s.statusChip}>
            <span className={s.statusDot} data-tone="ok" />
            <span>账户余额 {formatUsdBalance(user?.balance)}</span>
          </span>
          <Button type="button" variant="soft" color="gray" onClick={() => onGotoRecharge("recharge")}>
            充值账户余额
          </Button>
        </div>
      </div>

      {/* Section 1: Plan Tier Selection */}
      <div className={s.sectionBlock}>
        <h2 className={s.sectionHeading}>1. 选择代充方案</h2>
        <div className={s.planGrid} role="radiogroup" aria-label="GPT 代充套餐">
          {GPT_PLANS.map((plan) => {
            const selected = plan.id === selectedPlanId;
            return (
              <button
                key={plan.id}
                type="button"
                role="radio"
                aria-checked={selected}
                className={s.planCard}
                data-selected={selected ? "true" : "false"}
                onClick={() => {
                  setSelectedPlanId(plan.id);
                  setSubmitNotice("");
                }}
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
                  <span className={s.planPriceMain}>{plan.priceDisplay}</span>
                  <span className={s.planPriceSub}>{plan.officialTag}</span>
                </div>

                <span className={s.rowDesc}>{plan.unitDisplay}</span>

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

      {/* Section 2: Target ChatGPT Account Verification */}
      <div className={s.sectionBlock}>
        <h2 className={s.sectionHeading}>
          {activePlan.credentialMode === "email"
            ? "2. 填写接收邀请的 ChatGPT 邮箱"
            : "2. 识别待充 ChatGPT 账号（免密码预检）"}
        </h2>

        {activePlan.credentialMode === "email" ? (
          <div className={s.group}>
            <div className={s.groupRow}>
              <div className={s.rowCopy}>
                <div className={s.rowTitleLine}>
                  <Mail size={15} />
                  <span className={s.rowTitle}>ChatGPT 账号注册邮箱</span>
                </div>
                <span className={s.rowDesc}>
                  无需提供密码或 Session JSON，系统将直接向该邮箱发送官方 ChatGPT Team 工作区加入邀请。
                </span>
              </div>
              <div className={s.rowControls}>
                <TextField.Root
                  className={s.inputFixed}
                  type="email"
                  placeholder="name@example.com"
                  aria-label="ChatGPT 账号注册邮箱"
                  value={teamEmail}
                  onChange={(event) => {
                    setTeamEmail(event.target.value);
                    setSubmitNotice("");
                  }}
                />
              </div>
            </div>
            <div className={s.groupRow}>
              <span className={s.rowDesc}>
                {eligibility.warning || eligibility.summary}
              </span>
            </div>
          </div>
        ) : (
          <div className={s.group}>
            {/* Step 1 & Step 2 Action Row */}
            <div className={s.groupRow}>
              <div className={s.rowCopy}>
                <div className={s.rowTitleLine}>
                  <span className={s.stepBadge}>1</span>
                  <span className={s.rowTitle}>获取官方临时会话并一键识别</span>
                </div>
                <span className={s.rowDesc}>
                  点击右侧打开 <code className={s.codeBadge}>chatgpt.com/api/auth/session</code>，全选复制（Ctrl+A → Ctrl+C）后点「从剪贴板一键识别」。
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
                  {showManualEditor ? "收起手动粘贴" : "手动粘贴 JSON"}
                </Button>
              </div>
            </div>

            {/* Optional Manual Textarea */}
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
                  onChange={(event) => setManualSessionText(event.target.value)}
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

            {/* Account Pre-check Status Row */}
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
                      <span>{eligibility.ready ? "可正常代充" : "存在订阅冲突"}</span>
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
                    账号：<strong>{sessionInfo.email || sessionInfo.userId || "已授权用户"}</strong>
                    {sessionInfo.name ? `（${sessionInfo.name}）` : ""}
                    {" · "}当前状态：<strong>{PLAN_TYPE_LABELS[sessionInfo.planType]}</strong>
                    {sessionInfo.expiresAt ? ` · 凭证有效至 ${formatDateTime(sessionInfo.expiresAt)}` : ""}
                    {" · "}令牌摘要：<code className={s.codeBadge}>{sessionInfo.tokenPreview}</code>
                  </span>
                ) : (
                  <span className={s.rowDesc}>
                    {sessionError || "所有预检均在本机内存完成，在您点击提交订单前不会向服务器发送任何会话数据。"}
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
                    variant="ghost"
                    color="gray"
                    onClick={handleClearSession}
                  >
                    <Trash2 size={14} />
                    清除凭证
                  </Button>
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Section 3: Payment Mode & Submit */}
      <div className={s.sectionBlock}>
        <h2 className={s.sectionHeading}>3. 结算方式与提交代充</h2>
        <div className={s.group}>
          <div className={s.groupRow}>
            <div className={s.rowCopy}>
              <span className={s.rowTitle}>选择支付或核销方式</span>
              <span className={s.rowDesc}>
                支持微信 / 支付宝扫码直付、使用当前 BlushAPI 账户余额抵扣，或输入代充专属卡密（CDK）直接核销。
              </span>
            </div>
            <SegmentedControl.Root
              aria-label="代充结算方式"
              radius="full"
              value={paymentMode}
              onValueChange={(val) => {
                if (val === "qrcode" || val === "balance" || val === "cdk") {
                  setPaymentMode(val);
                  setSubmitNotice("");
                }
              }}
            >
              <SegmentedControl.Item value="qrcode">扫码支付</SegmentedControl.Item>
              <SegmentedControl.Item value="balance">余额抵扣</SegmentedControl.Item>
              <SegmentedControl.Item value="cdk">卡密核销</SegmentedControl.Item>
            </SegmentedControl.Root>
          </div>

          {paymentMode === "cdk" && (
            <div className={s.groupRow}>
              <div className={s.rowCopy}>
                <div className={s.rowTitleLine}>
                  <KeyRound size={15} />
                  <span className={s.rowTitle}>代充专属卡密（CDK）</span>
                </div>
                <span className={s.rowDesc}>输入购买或获赠的 GPT 代充卡密，核销成功后将自动提交升级任务。</span>
              </div>
              <div className={s.rowControls}>
                <TextField.Root
                  className={s.inputFixed}
                  placeholder="BLUSH-GPT-XXXX-XXXX"
                  aria-label="代充专属卡密"
                  value={cdkCode}
                  onChange={(event) => {
                    setCdkCode(event.target.value);
                    setSubmitNotice("");
                  }}
                />
              </div>
            </div>
          )}

          <div className={s.groupRow}>
            <div className={s.rowCopy}>
              <div className={s.rowTitleLine}>
                <ShieldCheck size={15} />
                <span className={s.rowTitle}>已选：{activePlan.title}</span>
                <span className={s.statusChip}>{activePlan.officialTag}</span>
              </div>
              <span className={s.rowDesc}>
                {eligibility.ready
                  ? eligibility.summary
                  : "完成上方第 2 步待充账号校验后即可发起自动代充。"}
              </span>
            </div>
            <div className={s.rowControls}>
              <Button type="button" onClick={handleSubmitOrder}>
                <Sparkles size={14} />
                {paymentMode === "cdk" ? "核销卡密并开始代充" : "立即发起代充"}
              </Button>
            </div>
          </div>

          {/* Safety & FAQ Details */}
          <details className={s.detailsBox}>
            <summary className={s.detailsSummary}>
              <CheckCircle2 size={13} />
              <span>安全机制与代充须知（点击展开）</span>
            </summary>
            <div className={s.detailsBody}>
              <span className={s.hintNote}>
                1. <strong>全程免密码</strong>：个人号直充仅使用 <code className={s.codeBadge}>api/auth/session</code> 短期会话拉起官方结算页，平台不接触、不存储您的账号密码；充值完成后您随时可在 ChatGPT 设置中退出其他设备会话使临时凭证立即失效。
              </span>
              <span className={s.hintNote}>
                2. <strong>订阅期不可叠加</strong>：OpenAI 官方限制已处于 Plus 订阅期内的账号无法叠加购买第二个月 Plus，请确认当前套餐已到期恢复为 Free 后再提交。
              </span>
              <span className={s.hintNote}>
                3. <strong>失败自动退回</strong>：若因官方收银台风控或账号状态异常导致未能完成升级，订单金额或卡密额度将原路退回，不会扣费。
              </span>
            </div>
          </details>
        </div>
      </div>

      {submitNotice && (
        <div className={s.banner} role="status">
          <span>{submitNotice}</span>
        </div>
      )}
    </section>
  );
}
