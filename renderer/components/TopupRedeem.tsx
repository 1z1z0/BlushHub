import { useEffect, useRef, useState } from "react";
import { Button, TextField } from "@radix-ui/themes";
import {
  formatDateTime, type SmsOperation, type TopupCall, type TopupPreflight, type TopupPreview,
  type TopupSms, type TopupStatus,
} from "../types/blushHub";
import { isSmsPreview, pollInterval, progress, sanitizePublicTopupText, statusLabel } from "./topupState";
import s from "../App.module.css";

export interface RedeemTarget { number?: string; code?: string; sms?: boolean }
interface Props {
  target: RedeemTarget;
  origin: string;
  call: TopupCall;
  web: () => void;
  copy: (value: string) => void;
  clearTarget: () => void;
  settled: () => void;
}

type SmsAction = (operation: SmsOperation, reason?: "no_sms" | "banned") => void;

function SmsPanel({ state, run, copy, busy }: { state: TopupSms; run: SmsAction; copy: Props["copy"]; busy: boolean }) {
  const { session } = state;
  return (
    <div className={s.slotGroup}>
      <div className={s.modelChipHeader}>
        <strong className={s.rowTitle}>短信接码 · {sanitizePublicTopupText(state.product_name) || state.service}</strong>
        <span className={s.statusChip}>{statusLabel(state.card_status)}</span>
      </div>
      <div className={s.rowDesc}>
        剩余 {state.attempts_remaining} / {state.max_attempts} 次取号机会，收到首条短信即核销。
        {session && <> {statusLabel(session.status)} {session.country}</>}
        {session?.wait_deadline_at && state.can_cancel_wait && <> · 等待至 {formatDateTime(session.wait_deadline_at)}</>}
        {session?.expires_at && <> · 截止 {formatDateTime(session.expires_at)}</>}
      </div>
      {session?.phone && <div className={s.rowControls}>
        <strong>{session.phone}</strong>
        <Button size="1" variant="soft" onClick={() => copy(session.phone!)}>复制号码</Button>
      </div>}
      {session?.sms_messages?.map((item, index) => <div key={index} className={s.topupNotice}>
        <strong>{item.sender} {item.code}</strong>　{item.text}　
        {item.code && <Button size="1" variant="soft" onClick={() => copy(item.code!)}>复制验证码</Button>}
      </div>)}
      {session?.status === "PENDING_SMS" && session.swap_available_at && !state.can_swap && state.attempts_remaining > 0 &&
        <span className={s.rowDesc}>可换号时间 {formatDateTime(session.swap_available_at)}</span>}
      <div className={s.rowControls}>
        {state.can_start && <Button disabled={busy} onClick={() => run("start")}>开始取号</Button>}
        {state.can_cancel_wait && <Button disabled={busy} onClick={() => run("cancel-wait")}>取消等待</Button>}
        {state.can_swap && <Button disabled={busy} onClick={() => run("swap", "no_sms")}>未收到短信，换号</Button>}
        {state.can_ban && state.attempts_remaining > 0 && <Button disabled={busy} onClick={() => run("swap", "banned")}>号码被封，换号</Button>}
        {state.can_cancel && <Button disabled={busy} variant="soft" onClick={() => run("cancel", "no_sms")}>取消取号</Button>}
        {state.can_finish && <Button disabled={busy} onClick={() => run("finish")}>结束接码</Button>}
        <Button variant="soft" disabled={busy} onClick={() => run("status")}>刷新短信</Button>
      </div>
    </div>
  );
}

export function TopupRedeem({ target, origin, call, web, copy, clearTarget, settled }: Props) {
  const [code, setCode] = useState(target.code || "");
  const [number, setNumber] = useState(target.number);
  const [preview, setPreview] = useState<TopupPreview>();
  const [raw, setRaw] = useState("");
  const [manual, setManual] = useState(false);
  const [identity, setIdentity] = useState("");
  const [check, setCheck] = useState<TopupPreflight>();
  const [consent, setConsent] = useState(false);
  const [status, setStatus] = useState<TopupStatus>();
  const [sms, setSms] = useState<TopupSms>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [expired, setExpired] = useState(false);
  const sequence = useRef(0);
  const panel = useRef<HTMLElement>(null);
  const { stage, captcha, retry, poll } = progress(status, sms);
  const recovery = check?.subscription_recovery_required;
  const approval = check?.approval;
  const approved = !!approval && !expired && check?.status !== "pending" && (recovery ? consent : check.eligible);
  const smsMode = !!sms || isSmsPreview(preview) || (!!number && target.sms);

  function clearSession() {
    setRaw("");
    setIdentity("");
    setCheck(undefined);
    setConsent(false);
    setManual(false);
  }
  function reset(value = "") {
    sequence.current++;
    setBusy(false);
    setError("");
    setPreview(undefined);
    setCode(value);
    setStatus(undefined);
    setSms(undefined);
    setNumber(undefined);
    clearSession();
    clearTarget();
  }
  async function run(task: (id: number) => Promise<void>) {
    const id = ++sequence.current;
    setBusy(true);
    setError("");
    try {
      await task(id);
    } catch {
      if (id === sequence.current) setError("操作结果未知，请查询状态后再继续。");
    } finally {
      if (id === sequence.current) setBusy(false);
    }
  }
  function receive(result: TopupStatus) {
    clearSession();
    setStatus(result);
    if (result.status === "REDEEMED") settled();
  }
  async function refresh(id: number, automatic = false) {
    const res = number ? await call({ action: "redemption-status", number, automatic })
      : await call({ action: "status", code, automatic });
    if (id !== sequence.current) return;
    if (res.ok) receive(res.data);
    else setError(res.error);
  }
  async function smsRequest(id: number, operation: SmsOperation, reason?: "no_sms" | "banned", automatic = false) {
    const res = await call({ action: "sms", operation, reason, automatic, ...(number ? { number } : { code }) });
    if (id !== sequence.current) return;
    if (!res.ok) {
      setError(res.error + " 请先刷新接码状态。");
      return;
    }
    setSms(res.data);
    if (sms?.card_status !== "REDEEMED" && res.data.card_status === "REDEEMED") settled();
  }
  async function lookup(id: number) {
    clearSession();
    setStatus(undefined);
    setPreview(undefined);
    const res = await call({ action: "preview", code });
    if (id !== sequence.current) return;
    if (!res.ok) return setError(res.error);
    const p = res.data;
    setPreview(p);
    if (isSmsPreview(p)) {
      if (p.sms) setSms(p.sms);
      else await smsRequest(id, "status");
    } else if (p.card_status !== "ISSUED") {
      await refresh(id);
    } else if (!p.ready) {
      setError("该卡暂未就绪，请稍后重新预览。");
    }
  }

  // The parent remounts this panel for each new order/card. Ignore late callbacks on teardown.
  useEffect(() => {
    const initial = window.setTimeout(() => {
      if (!number && !code) return;
      panel.current?.scrollIntoView({ block: "start" });
      if (number) void run(id => target.sms ? smsRequest(id, "status") : refresh(id));
      else {
        clearTarget();
        void run(lookup);
      }
    }, 0);
    return () => { sequence.current++; window.clearTimeout(initial); };
  }, []);

  useEffect(() => {
    if (!poll || busy || error) return;
    const timer = window.setTimeout(() => {
      void run(id => sms ? smsRequest(id, "status", undefined, true) : refresh(id, true));
    }, pollInterval);
    return () => window.clearTimeout(timer);
  }, [poll, busy, error, status, sms]);

  useEffect(() => {
    setExpired(false);
    if (!approval) return;
    const timer = window.setTimeout(() => setExpired(true), Math.max(0, Date.parse(approval.expires_at) - Date.now()));
    return () => window.clearTimeout(timer);
  }, [approval]);

  async function inspect(id: number, fromClipboard: boolean) {
    const result = await window.blushHub.inspectChatGptSession(fromClipboard ? { fromClipboard } : { rawText: raw });
    if (id !== sequence.current) return;
    clearSession();
    if (result.ok && result.session) {
      setRaw(result.session.raw);
      setIdentity(result.session.email || "已识别会话 JSON");
    } else setError(result.error || "请复制完整的会话 JSON。");
  }
  async function preflight(id: number) {
    setCheck(undefined);
    setConsent(false);
    const res = await call({ action: "preflight", code, session_json: raw });
    if (id !== sequence.current) return;
    if (res.ok) setCheck(res.data);
    else setError(res.error);
  }
  async function submit(id: number) {
    if (!approval || !approved) return;
    setCheck(undefined);
    setConsent(false);
    if (recovery) {
      const res = await call({ action: "recover-subscription", code, session_json: raw, approval });
      if (id !== sequence.current) return;
      if (!res.ok) return setError(res.error + " 请重新预检确认恢复结果。");
      setCheck(res.data.status === "cleared" ? res.data : { status: "pending", eligible: false, warnings: res.data.warnings });
      return;
    }
    clearSession();
    const res = await call({ action: "redeem", code, session_json: raw, approval });
    if (id !== sequence.current) return;
    if (res.ok) receive(res.data);
    else if (!res.status || res.status >= 500 || [409, 429].includes(res.status)) {
      // A lost reply may follow a successful claim. Poll only, never resubmit.
      setStatus({ status: "RECONCILING", can_retry: false });
    } else setError(res.error);
  }

  return (
    <section id="topup-redeem" className={s.sectionBlock} ref={panel}>
      <div className={s.modelChipHeader}>
        <h2 className={s.sectionHeading}>{number || target.number ? "订单进度与接码" : "卡密核销与接码"}</h2>
        <Button size="1" variant="ghost" onClick={() => reset()}>清空并换卡</Button>
      </div>
      <div className={s.group}>
        <div className={s.groupRow}>
          {number ? <span className={s.rowDesc}>订单 {number}</span> :
            <TextField.Root className={s.inputGrow} type="password" autoComplete="off" spellCheck={false}
              aria-label="代充卡或接码卡卡密" placeholder="输入代充卡或接码卡卡密" value={code}
              disabled={busy || poll} onChange={e => reset(e.target.value)} />}
          {!number && !sms && !status &&
            <Button disabled={busy || !code.trim()} onClick={() => run(lookup)}>预览卡密</Button>}
          {!sms && (number || status || preview) && <Button variant="soft" disabled={busy} onClick={() => run(id =>
            smsMode ? smsRequest(id, "status") : refresh(id))}>查询进度</Button>}
        </div>
        {preview && !status && !sms && <div className={s.groupRow}>
          <strong className={s.rowTitle}>{sanitizePublicTopupText(preview.product_name)} · {preview.upstream_plan} · {preview.payment_country}</strong>
          <span className={s.statusChip}>{statusLabel(preview.card_status)}</span>
        </div>}
        {sms && <SmsPanel state={sms} run={(op, reason) => run(id => smsRequest(id, op, reason))} busy={busy} copy={copy} />}
        {preview?.ready && preview.card_status === "ISSUED" && !smsMode && !status && <>
          <div className={s.groupRow + " " + s.groupRowStack}>
            <strong className={s.rowTitle}>识别待充 ChatGPT 账号</strong>
            <span className={s.rowDesc}>在已登录 ChatGPT 的浏览器打开会话页，全选并复制完整 JSON。请勿分享会话凭证。</span>
            <div className={s.rowControls}>
              <Button variant="soft" onClick={async () => {
                if (!(await window.blushHub.openChatGptSessionPage()).ok) setError("请在浏览器打开 chatgpt.com/api/auth/session。");
              }}>打开 ChatGPT 会话页</Button>
              <Button disabled={busy} variant="soft" onClick={() => run(id => inspect(id, true))}>从剪贴板一键识别</Button>
              <Button disabled={busy} variant="soft" onClick={() => { clearSession(); setManual(true); }}>手动粘贴 JSON</Button>
              {raw && <Button disabled={busy} variant="ghost" onClick={clearSession}>清除会话</Button>}
            </div>
            {manual && <>
              <textarea className={s.sessionTextarea} value={raw} autoComplete="off" spellCheck={false} disabled={busy}
                aria-label="ChatGPT Session JSON" placeholder="粘贴包含 sessionToken 的完整 JSON" onChange={e => setRaw(e.target.value)} />
              <Button variant="soft" disabled={busy || !raw} onClick={() => run(id => inspect(id, false))}>本地识别</Button>
            </>}
            {identity && <>
              <span className={s.rowTitle}>{identity}</span>
              <div className={s.topupNotice}>预检、恢复订阅和核销会将完整会话凭证发送至 {origin} 并由代充服务处理。请确认信任该站点。客户端仅在内存中使用凭证。</div>
              <Button disabled={busy} onClick={() => run(preflight)}>{check ? "重新预检" : "提交会话并预检资格"}</Button>
            </>}
          </div>
          {check && <div className={s.groupRow + " " + s.groupRowStack}>
            <strong className={s.rowTitle}>{check.masked_email || identity} · {check.current_plan || "当前套餐"} → {check.target_plan || preview.upstream_plan}</strong>
            {check.warnings?.map((w, i) => <div className={s.topupNotice} key={i}>{w.message || w.code} {w.missing?.join("、")}</div>)}
            {check.status === "pending" ? <div className={s.banner}>订阅恢复处理中，请稍后重新预检。</div> :
              recovery ? <label className={s.switchRow}><input type="checkbox" checked={consent} disabled={busy} onChange={e => setConsent(e.target.checked)} />
                原订阅处于宽限期，我同意先处理原订阅并重新核对资格。</label>
                : !check.eligible || !approval ? <div className={s.banner}>{check.reason_message || check.reason_code || "暂未取得核销回执，请重新预检。"}</div> : null}
            {approval && <span className={s.rowDesc}>{expired ? "回执已过期，请重新预检。" : "回执有效至 " + formatDateTime(approval.expires_at)}</span>}
            <Button disabled={!approved || busy} onClick={() => run(submit)}>{recovery ? "确认恢复订阅" : "确认账号并提交核销"}</Button>
          </div>}
        </>}
        {status && <div className={s.groupRow + " " + s.groupRowStack} aria-live="polite">
          <strong className={s.rowTitle}>{sanitizePublicTopupText(status.product_name)} · {statusLabel(status.status)} {stage && " · " + statusLabel(stage)}</strong>
          {status.target_account_masked && <span className={s.rowDesc}>{status.target_account_masked}</span>}
          {status.upstream_renewal_status && <span className={s.rowDesc}>续费状态 {status.upstream_renewal_status}</span>}
          {captcha && <div className={s.banner}>
            需要 Stripe 3DS 验证。请在网页版通过订单或卡密继续验证。{formatDateTime(status.captcha_expires_at)}
            <Button onClick={web}>前往网页版验证</Button>
          </div>}
          {retry && <>
            <span className={s.rowDesc}>{sanitizePublicTopupText(status.last_error_message) || status.last_error_code}</span>
            {number ? <span className={s.rowDesc}>卡密仍可使用，请在订单中提取并填入核销区。</span>
              : <Button disabled={busy} onClick={() => run(lookup)}>重新预览并预检</Button>}
          </>}
        </div>}
      </div>
      {poll && !error && <span className={s.rowDesc}>每 3 秒自动查询进度</span>}
      {error && <div className={s.banner} data-tone="danger" role="alert">{error}</div>}
    </section>
  );
}
