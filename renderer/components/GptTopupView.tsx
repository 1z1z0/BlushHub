import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, TextField } from "@radix-ui/themes";
import { ArrowUpRight, CreditCard, RefreshCw, Smartphone, Sparkles } from "lucide-react";
import {
  formatDateTime, type AuthStatus, type ToastInput, type TopupCall, type TopupCatalog,
  type TopupCoupon, type TopupOrder, type TopupProduct, type TopupRequest,
} from "../types/blushHub";
import { encodeQrSvg } from "../ui/qrCode";
import { TopupRedeem, type RedeemTarget } from "./TopupRedeem";
import { displayOrderStatus, isSms, isSmsOrder, isUnconfirmedPurchase, sanitizePublicTopupText, statusLabel } from "./topupState";
import s from "../App.module.css";

function jumpTo(id: string) {
  document.getElementById(id)?.scrollIntoView({ block: "start" });
}

function localized<T extends string | unknown[]>(values?: Record<string, T>): T | undefined {
  if (!values) return;
  return [values["zh-Hans"], values["zh-CN"], values.zh, values.en, values["en-US"], ...Object.values(values)].find(value =>
    typeof value === "string" ? value.trim() : Array.isArray(value) && value.length);
}

function localizedText(values?: Record<string, string>): string | undefined {
  const value = localized(values);
  return value ? sanitizePublicTopupText(value) : undefined;
}

function localizedList(values?: Record<string, string[]>): string[] | undefined {
  const value = localized(values);
  return value?.map(item => sanitizePublicTopupText(item)).filter(Boolean);
}

function localizedFaq(values?: Record<string, { q: string; a: string }[]>): { q: string; a: string }[] | undefined {
  const value = localized(values);
  return value?.map(({ q, a }) => ({ q: sanitizePublicTopupText(q), a: sanitizePublicTopupText(a) }));
}

const methods: Record<string, string> = { alipay: "支付宝", wxpay: "微信支付", wechat: "微信支付", stripe: "Stripe" };
const money = (value: number, currency: string) => `${value} ${currency}`;
const name = (product: TopupProduct) => localizedText(product.name_i18n) || product.code;

function PaymentQr({ value }: { value?: string }) {
  const image = value?.startsWith("data:image/");
  const qr = useMemo(() => value && !image ? encodeQrSvg(value) : null, [value, image]);
  if (image) return <img className={s.topupQr} src={value} alt="扫码支付" />;
  if (!qr) return value ? <small>无法显示付款码，请前往网页版。</small> : null;
  return (
    <svg className={s.topupQr} viewBox={`0 0 ${qr.viewSize} ${qr.viewSize}`} role="img" aria-label="扫码支付" shapeRendering="crispEdges">
      <rect width="100%" height="100%" fill="white" />
      <path d={qr.path} fill="black" />
    </svg>
  );
}

interface Actions {
  call: TopupCall;
  web: () => void;
  copy: (text: string) => void;
}

function Checkout({ catalog, canBuy, call, web, created, reload, refreshOrders }: Pick<Actions, "call" | "web"> & {
  catalog: TopupCatalog; canBuy: boolean; created: (order: TopupOrder) => void; reload: () => void;
  refreshOrders: () => void;
}) {
  const [id, select] = useState(catalog.products.find(p => p.enabled)?.id);
  const [method, setMethod] = useState("");
  const [code, setCode] = useState("");
  const [coupon, apply] = useState<TopupCoupon>();
  const [accepted, accept] = useState(false);
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState<{ message: string; unconfirmed?: boolean }>();
  const product = catalog.products.find(p => p.id === id);
  const options = coupon?.quotes ?? product?.quotes ?? [];
  const quote = options.find(q => q.available && q.type === method)
    ?? options.find(q => q.available && !q.webOnly) ?? options.find(q => q.available);
  const sms = isSms(product);
  const notice = localizedText(catalog.notice_i18n);
  const paused = !catalog.enabled || !catalog.allow_purchase;
  const blocked = busy || (!!code.trim() && !coupon) || (sms && !accepted);

  function clearCoupon(value = "") {
    setCode(value);
    apply(undefined);
    setIssue(undefined);
  }
  async function validate() {
    if (!product || busy) return;
    setBusy(true);
    const res = await call({ action: "coupon", product_id: product.id, code });
    if (res.ok && res.data.valid) {
      apply(res.data);
      setCode(res.data.code);
      setIssue(undefined);
    } else {
      setIssue({ message: res.ok ? "优惠码不可用，请检查有效期、适用商品和使用次数。" : res.error });
    }
    setBusy(false);
  }
  async function buy() {
    if (!product || !quote || blocked) return;
    setBusy(true);
    setIssue(undefined);
    const res = await call({
      action: "create", product_id: product.id, payment_type: quote.type,
      expected_pay_amount: quote.total, expected_currency: quote.currency, coupon_code: coupon?.code,
    });
    if (res.ok) {
      created(res.data);
      clearCoupon();
      accept(false);
    } else {
      const unconfirmed = isUnconfirmedPurchase(res);
      if (unconfirmed) {
        accept(false);
        refreshOrders();
      } else if (res.code === "PAYMENT_QUOTE_CHANGED" || res.code === "INVALID_PAYMENT_QUOTE") {
        apply(undefined);
        reload();
      } else if (res.code.startsWith("COUPON_")) {
        apply(undefined);
      }
      setIssue({ message: res.error, unconfirmed });
    }
    setBusy(false);
  }

  return (
    <section className={s.sectionBlock}>
      <h2 className={s.sectionHeading}>1. 选择商品与支付方式</h2>
      {paused && <div className={s.banner}>当前暂停购卡。已有卡密仍可在下方查询。</div>}
      <div className={s.planGrid}>
        {catalog.products.map(p => (
          <button key={p.id} type="button" className={s.planCard} data-selected={id === p.id}
            disabled={paused || !p.enabled || busy} aria-pressed={id === p.id}
            onClick={() => {
              select(p.id);
              setMethod("");
              clearCoupon();
              accept(false);
              requestAnimationFrame(() => jumpTo("topup-checkout"));
            }}>
            <span className={s.planCardTop}>
              <span className={s.planCardBrand}>{isSms(p) ? <Smartphone size={16} /> : <Sparkles size={16} />}{name(p)}</span>
              <span className={s.statusChip}>{paused || !p.enabled ? "停售" : isSms(p) ? "短信接码" : p.upstream_plan}</span>
            </span>
            <span className={s.rowDesc}>{localizedText(p.description_i18n)}</span>
            <span className={s.planFeatureList}>
              {localizedList(p.features_i18n)?.map((f, i) => <span className={s.planFeatureItem} key={i}><span className={s.planFeatureDot} />{f}</span>)}
            </span>
            <span className={s.planPriceLine}>
              <strong className={s.planPriceMain}>{money(p.price, p.currency)}</strong>
              {p.original_price && p.original_price > p.price ? <del className={s.planPriceSub}>{p.original_price}</del> : null}
            </span>
          </button>
        ))}
      </div>
      <div id="topup-checkout" className={s.sectionBlock}>
        {notice && <div className={s.topupNotice}><strong>购买须知</strong>　{notice}</div>}
        {product && !paused && <div className={s.group}>
          <div className={s.groupRow}>
            <span className={s.rowTitle}>{name(product)}</span>
            <div className={s.rowControls}>
              <TextField.Root aria-label="优惠码" placeholder="优惠码（选填）" maxLength={32} autoComplete="off"
                value={code} disabled={busy} onChange={e => clearCoupon(e.target.value)} />
              {coupon ? <Button variant="soft" disabled={busy} onClick={() => clearCoupon()}>移除优惠</Button>
                : <Button variant="soft" disabled={!code.trim() || busy} onClick={validate}>验证优惠码</Button>}
            </div>
          </div>
          <div className={s.groupRow + " " + s.groupRowStack}>
            <div className={s.rowControls}>
              {options.map(q => <Button key={q.type} variant={quote === q ? "solid" : "soft"} disabled={!q.available || busy}
                onClick={() => setMethod(q.type)}>{q.displayName || methods[q.type] || q.type} · {q.currency}{q.webOnly ? "（网页）" : ""}{!q.available && "（不可用）"}</Button>)}
            </div>
            {coupon && <span className={s.rowDesc}>优惠 {money(coupon.discount_amount, coupon.currency)}，折后 {money(coupon.final_price, coupon.currency)}</span>}
            {quote ? <div className={s.modelChipHeader}>
              <span className={s.rowDesc}>{product.currency !== quote.currency && `1 ${product.currency} = ${quote.rate} ${quote.currency} · `}
                手续费 {money(quote.fee, quote.currency)}</span>
              <strong className={s.rowTitle}>应付 {money(quote.total, quote.currency)}</strong>
            </div> : <span className={s.rowDesc}>暂无可用支付方式，请检查限额或稍后刷新。</span>}
            {sms && <label className={s.switchRow}><input type="checkbox" checked={accepted} disabled={busy} onChange={e => accept(e.target.checked)} />
              我已了解接码卡不可退款，最多取号 {product.sms_max_attempts || 5} 次，收到首条短信即核销。</label>}
            {issue && <div role="alert" className={s.banner} data-tone="danger">
              <span>{issue.message}{issue.unconfirmed && " 下单结果未确认，已请求刷新「我的订单」。请先核对订单，避免重复付款。"}</span>
              {issue.unconfirmed && <div className={s.rowControls}>
                <Button size="1" variant="soft" onClick={() => { refreshOrders(); jumpTo("topup-orders"); }}>
                  <RefreshCw size={13} />立即刷新订单
                </Button>
                <Button size="1" variant="outline" onClick={web}>前往网页版下单 <ArrowUpRight size={13} /></Button>
              </div>}
            </div>}
            {canBuy && quote && (quote.webOnly
              ? <Button variant="soft" onClick={web}>该方式需在网页版下单支付 <ArrowUpRight size={15} /></Button>
              : <Button disabled={blocked} onClick={buy}>
                  <CreditCard size={16} />确认下单 · {money(quote.total, quote.currency)}
                </Button>)}
          </div>
        </div>}
      </div>
    </section>
  );
}

function Orders({ call, copy, web, created, useCard, revision, products }: Actions & {
  created?: TopupOrder; useCard: (target: RedeemTarget) => void; revision: number; products: TopupProduct[];
}) {
  const [list, setList] = useState<TopupOrder[]>([]);
  const [order, setOrder] = useState<TopupOrder>();
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [listError, setListError] = useState("");
  const [refreshing, setRefreshing] = useState(true);
  const seq = useRef(0);
  const listSeq = useRef(0);
  const panel = useRef<HTMLElement>(null);
  const refresh = useCallback(async () => {
    const id = ++listSeq.current;
    setRefreshing(true);
    const res = await call({ action: "orders" });
    if (id !== listSeq.current) return;
    setRefreshing(false);
    if (res.ok) {
      setList(res.data);
      setOrder(old => {
        if (!old || old.status !== "COMPLETED") return old;
        const latest = res.data.find(item => item.out_trade_no === old.out_trade_no);
        return latest && (latest.status === "COMPLETED" || latest.status.startsWith("REFUND")) ? latest : old;
      });
    }
    setListError(res.ok ? "" : res.error);
  }, [call]);

  useEffect(() => {
    setCode("");
    void refresh();
  }, [refresh, created, revision]);
  useEffect(() => {
    if (!created) return;
    seq.current++;
    setOrder(created);
    setCode("");
    setError("");
    setBusy(false);
    panel.current?.scrollIntoView({ block: "start" });
  }, [created]);

  const provider = (o: TopupOrder) => isSmsOrder(o, products);
  const title = (o: TopupOrder) => sanitizePublicTopupText(o.product_name) || localizedText(products.find(p => p.id === o.product_id)?.name_i18n) || "商品 #" + o.product_id;
  const receive = useCallback((o: TopupOrder) => {
    setOrder(o);
    setList(prev => [o, ...prev.filter(item => item.out_trade_no !== o.out_trade_no)]);
    if (o.card_status !== "ISSUED") setCode("");
  }, []);

  useEffect(() => {
    if (!order || busy || error) return;
    if (!["PENDING", "PROCESSING", "ISSUING", "PAID"].includes(order.status) &&
        !(order.status === "COMPLETED" && !order.card_status)) return;
    const id = seq.current;
    const timer = window.setTimeout(async () => {
      const res = await call({ action: "order", number: order.out_trade_no });
      if (id !== seq.current) return;
      if (res.ok) receive(res.data);
      else setError(res.error);
    }, 3000);
    return () => window.clearTimeout(timer);
  }, [order, busy, error, call, receive]);

  async function act(action: "order" | "pay" | "cancel" | "reveal", number: string) {
    const id = ++seq.current;
    setBusy(true);
    setError("");
    setCode("");
    if (action === "order") panel.current?.scrollIntoView({ block: "start" });
    if (action === "reveal") {
      const res = await call({ action, number });
      if (id !== seq.current) return;
      if (res.ok) setCode(res.data.code);
      else setError(res.error);
    } else if (action === "pay") {
      const res = await call({ action, number });
      if (id !== seq.current) return;
      if (!res.ok) setError(res.error);
    } else {
      if (action === "cancel") {
        const res = await call({ action, number });
        if (id !== seq.current) return;
        if (!res.ok) {
          setError(res.error);
          setBusy(false);
          return;
        }
        setOrder(undefined);
        void refresh();
      }
      const res = await call({ action: "order", number });
      if (id !== seq.current) return;
      if (res.ok) receive(res.data);
      else setError(res.error);
    }
    setBusy(false);
  }

  return (
    <section id="topup-orders" className={s.sectionBlock} ref={panel}>
      <div className={s.modelChipHeader}>
        <h2 className={s.sectionHeading}>2. 我的订单</h2>
        <Button variant="ghost" size="1" disabled={refreshing} onClick={refresh}><RefreshCw size={13} />{refreshing ? "正在查单…" : "刷新列表"}</Button>
      </div>
      {listError && <div className={s.banner} role="alert">{listError}</div>}
      {error && <div className={s.banner} role="alert">{error} 请手动刷新订单。</div>}
      {order && <div className={s.slotGroup}>
        <div className={s.modelChipHeader}>
          <strong className={s.rowTitle}>{title(order)} · {money(order.pay_amount, order.currency)} · {statusLabel(displayOrderStatus(order))}</strong>
          <Button size="1" variant="soft" disabled={busy} onClick={() => act("order", order.out_trade_no)}>刷新订单</Button>
        </div>
        <span className={s.rowDesc}>{order.out_trade_no}</span>
        {order.status === "PENDING" && <>
          <PaymentQr value={order.qr_code} />
          <span className={s.rowDesc}>{order.qr_code && "请扫码支付 · "}付款截止 {formatDateTime(order.expires_at)}</span>
          <div className={s.rowControls}>
            {order.hasPaymentWindow && <Button disabled={busy} onClick={() => act("pay", order.out_trade_no)}>打开收银台</Button>}
            {(order.webOnly || (!order.qr_code && !order.hasPaymentWindow)) &&
              <Button variant="soft" onClick={web}>请前往网页版查看支付选项</Button>}
            <Button variant="soft" color="gray" disabled={busy} onClick={() => act("cancel", order.out_trade_no)}>取消未付订单</Button>
          </div>
        </>}
        {order.status === "COMPLETED" && order.card_status && <div className={s.rowControls}>
          {order.card_status === "ISSUED" && (!code
            ? <Button disabled={busy} onClick={() => act("reveal", order.out_trade_no)}>提取卡密</Button>
            : <>
                <code className={s.codeBadge}>{code}</code>
                <Button onClick={() => { useCard({ code }); setCode(""); }}>填入{provider(order) ? "接码" : "核销"}区</Button>
                <Button variant="soft" onClick={() => copy(code)}>复制卡密</Button>
                <Button variant="soft" onClick={() => setCode("")}>隐藏</Button>
              </>)}
          <Button variant="soft" disabled={busy} onClick={() => {
            setCode("");
            useCard({ number: order.out_trade_no, sms: provider(order) });
          }}>{provider(order) ? "进入接码" : "查看核销进度"}</Button>
        </div>}
      </div>}
      <div className={s.topupOrders}>
        {list.map(o => <div className={s.groupRow} key={o.out_trade_no}>
          <div className={s.rowCopy}>
            <strong className={s.rowTitle}>{provider(o) ? "接码卡" : "代充卡"} · {title(o)}</strong>
            <span className={s.rowDesc}>{formatDateTime(o.created_at)} · {o.out_trade_no}</span>
          </div>
          <span className={s.rowDesc}>{money(o.pay_amount, o.currency)}</span>
          <span className={s.statusChip}>{statusLabel(displayOrderStatus(o))}</span>
          <Button variant="soft" size="1" disabled={busy} onClick={() => act("order", o.out_trade_no)}>
            {o.status === "PENDING" ? "继续支付" : "查看订单"}
          </Button>
        </div>)}
        {!refreshing && !list.length && !listError && <div className={s.groupRow}><span className={s.rowDesc}>暂无订单</span></div>}
      </div>
    </section>
  );
}

export function GptTopupView({ auth, onShowToast }: { auth: AuthStatus; onShowToast: (toast: ToastInput) => void }) {
  const [catalog, setCatalog] = useState<TopupCatalog>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [created, setCreated] = useState<TopupOrder>();
  const [revision, setRevision] = useState(0);
  const refreshOrders = () => setRevision(v => v + 1);
  const [target, setTarget] = useState<RedeemTarget>({});
  const [key, setKey] = useState(0);
  const canBuy = auth.credentialKind === "web_jwt";
  const generation = auth.sessionGeneration ?? -1;
  const call: TopupCall = useCallback(async <T extends TopupRequest,>(input: T) => {
    try {
      return await window.blushHub.gptTopup<T>({ ...input, generation });
    } catch {
      return { ok: false as const, code: "IPC_ERROR", error: "无法连接客户端，请重新打开代充页。" };
    }
  }, [generation]);
  const load = useCallback(async () => {
    setLoading(true);
    const res = await call({ action: "catalog" });
    setCatalog(res.ok ? res.data : undefined);
    setError(res.ok ? "" : res.error);
    setLoading(false);
  }, [call]);
  useEffect(() => { void load(); }, [load]);

  async function web() {
    const res = await call({ action: "web" });
    if (!res.ok) onShowToast({ tone: "error", message: res.error });
  }
  async function copy(text: string) {
    const res = await window.blushHub.writeClipboardText(text);
    onShowToast({ message: res.ok ? "已复制到剪贴板，请注意保管。" : "复制失败。", tone: res.ok ? "success" : "error" });
  }
  const announcement = localizedText(catalog?.announcement_i18n);
  const faq = localizedFaq(catalog?.faq_i18n);
  return (
    <section className={s.pageRail} aria-label="GPT 账号代充">
      <header className={s.pageHeader}>
        <div>
          <h1 className={s.pageTitle}>GPT 账号代充</h1>
          <p className={s.pageSubtitle}>BlushAPI · {auth.origin}</p>
        </div>
        <div className={s.rowControls}>
          {canBuy && <Button variant="soft" onClick={() => jumpTo("topup-orders")}>我的订单</Button>}
          <Button variant="soft" onClick={() => jumpTo("topup-redeem")}>已有卡密</Button>
          <Button variant="soft" disabled={loading} onClick={load}><RefreshCw size={14} />刷新商品</Button>
          <Button variant="outline" onClick={web}>网页版代充 <ArrowUpRight size={14} /></Button>
        </div>
      </header>
      {!canBuy && <div className={s.banner}>当前为 API Key 登录，可验证优惠码、使用卡密和接码。购卡与查单请退出后使用内置网页登录，或前往网页版。</div>}
      {announcement && <div className={s.topupNotice}><strong>公告</strong>　{announcement}</div>}
      {loading ? <div className={s.rowDesc}>正在加载商品…</div> : error
        ? <div className={s.banner} role="alert">{error}</div>
        : catalog && <Checkout catalog={catalog} canBuy={canBuy} call={call} web={web} created={setCreated} refreshOrders={refreshOrders}
            reload={() => { onShowToast({ message: "报价已变化，请重新核对商品、优惠与应付金额。" }); void load(); }} />}
      {canBuy && <Orders call={call} copy={copy} web={web} created={created} revision={revision}
        products={catalog?.products ?? []} useCard={next => { setTarget(next); setKey(k => k + 1); }} />}
      <TopupRedeem key={key} call={call} copy={copy} web={web} origin={auth.origin ?? ""}
        target={target} clearTarget={() => setTarget({})} settled={refreshOrders} />
      {!!faq?.length && <section className={s.sectionBlock}>
        <h2 className={s.sectionHeading}>常见问题</h2>
        {faq.map(({ q, a }, i) => <details key={i} className={s.topupNotice}><summary>{q}</summary>{a}</details>)}
      </section>}
    </section>
  );
}
