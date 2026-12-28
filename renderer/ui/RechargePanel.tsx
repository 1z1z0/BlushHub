import { useEffect, useMemo, useRef, useState } from 'react'
import { Button, SegmentedControl, TextField } from '@radix-ui/themes'
import { Check, Clock3, ExternalLink, QrCode as QrIcon, RefreshCw, Ticket } from 'lucide-react'
import { defaultBalanceUnit, formatBalance, type BalanceUnit } from '../types/blushHub'
import { encodeQrSvg } from './qrCode'
import s from './Settings.module.css'
import r from './RechargePanel.module.css'

// @project-doc docs/interfaces/blush_ui.md#desktop_account
// RechargePanel.tsx implements the Style A flat single-column billing,
// recharge, subscription, redeem-code and order-verification surface inside
// Settings. It renders purely from host-supplied snapshots and callbacks so
// both the signed-in Electron window and offline Storybook/gallery fixtures
// share identical layout, validation, local SVG QR rendering and accessibility.
//
// Pending order countdowns tick locally once per second and fire an explicit
// expiry callback once per order when the deadline elapses, letting the host
// close any isolated payment window and run server-side verification without
// ever duplicating order creation automatically.

/** QuotaWindow represents one bounded subscription usage period. */
export type QuotaWindow = {
  label: string // Period label such as 日额度, 周额度, 月额度
  used: number // Consumed credit quota in this period
  limit: number // Maximum credit quota in this period
}

/** ActiveSubscription describes one active plan shown in the asset summary. */
export type ActiveSubscription = {
  name: string // Plan display name
  expires?: string // ISO expiry timestamp when present
  quotas?: readonly QuotaWindow[] // Optional daily/weekly/monthly usage windows
}

/** RechargePaymentMethod describes one checkout channel advertised by BlushAPI. */
export type RechargePaymentMethod = {
  id: string // Wire payment_type value
  name: string // Localized display name
  currency?: string // Settlement currency code such as CNY or USDT
  feeRate?: number // Decimal channel fee rate (e.g. 0.015 for 1.5%)
  feeFixed?: number // Fixed fee in settlement currency
  minAmount?: number // Minimum payment amount allowed by this channel
  maxAmount?: number // Maximum payment amount allowed by this channel
  webOnly?: boolean // True for Stripe/Airwallex/Infini channels settled in web checkout
}

/** RechargePlanItem describes one purchasable subscription plan. */
export type RechargePlanItem = {
  id: string // Stable plan identifier sent as plan_id
  name: string // Plan display title
  price: number // Listed price in plan currency
  currency?: string // Pricing ISO currency code (defaults to catalog baseCurrency)
  periodLabel?: string // Billing cadence description such as 30 天 / 月
  description?: string // Concise quota or entitlement summary
}

/** RechargeOrderStatus names the displayable lifecycle states of one payment order. */
export type RechargeOrderStatus = 'pending' | 'paid' | 'completed' | 'cancelled' | 'expired' | 'failed'

/** RechargeOrderSummary captures one checkout order for verification or history display. */
export type RechargeOrderSummary = {
  id: string // Numeric or string order ID for GET/cancel
  outTradeNo?: string // Merchant trade number for POST /orders/verify (nullable when server omits it)
  orderType: 'balance' | 'subscription' // Order category
  title: string // Concise Chinese summary such as 余额充值 🍥20.00
  amount: number // Credited account balance (balance orders) or listed plan price (subscriptions)
  payAmount?: number // Payable amount in settlement currency
  currency?: string // Settlement currency (CNY, USDT, USD)
  paymentType: string // Channel identifier
  paymentLabel?: string // Friendly channel label
  status: RechargeOrderStatus // Normalized monotonic status
  statusLabel?: string // Optional localized status override from host
  createdAt?: string // ISO creation timestamp
  expiresAt?: string // ISO payment deadline timestamp
  hasPaymentWindow?: boolean // True when main process holds an isolated payment window target
  webOnly?: boolean // True when provider requires web SDK checkout (e.g. Stripe/Airwallex client_secret)
  payUrl?: string // Optional isolated payment window URL (gallery previews)
  payHtml?: string // Optional Alipay form HTML handled by main process only
  qrCode?: string // Optional payment URI rendered locally as pure SVG or validated data:image URI
}

/** RedeemHistoryEntry describes one confirmed redeem-code or adjustment record. */
export type RedeemHistoryEntry = {
  id: string // Stable row identifier
  title: string // Description of redeemed balance or plan
  detail?: string // Masked code or timestamp
  amountLabel: string // Formatted value such as +🍥10.00 or Pro 月卡
  statusLabel: string // Confirmed status badge text
}

/** RechargeCatalogSnapshot holds server-confirmed checkout configuration. */
export type RechargeCatalogSnapshot = {
  enabled: boolean // Master desktop recharge capability flag
  baseCurrency?: string // Pricing ISO currency for balance principal and global limits (e.g. CNY or USD)
  balanceDisabled?: boolean // True when balance top-up is disabled by site policy
  presetAmounts?: readonly number[] // Suggested baseCurrency top-up amounts
  minAmount?: number // Optional positive global baseCurrency minimum (undefined/<=0 means unbounded)
  maxAmount?: number // Optional positive global baseCurrency maximum (undefined/<=0 means unbounded)
  exchangeRates?: Readonly<Record<string, number>> // Foreign ISO currency units expressed in baseCurrency
  exchangeRate?: number // Legacy USD-to-CNY rate fallback when exchangeRates is omitted
  balanceRechargeMultiplier?: number // Credited account balance per 1 unit of baseCurrency (default 1)
  subscriptionUsdToCnyRate?: number // Legacy CNY-per-USD rate for unlabeled subscription plans
  subscriptionExchangeRate?: number // Legacy USD-to-CNY rate alias for subscriptions
  defaultFeeRate?: number // Fallback decimal fee rate when method omits its own rate (e.g. 0.015 for 1.5%)
  methods: readonly RechargePaymentMethod[] // Available checkout channels
  plans: readonly RechargePlanItem[] // Purchasable subscription plans
}

/** RechargePanelTab identifies the four single-column Style A sections. */
export type RechargePanelTab = 'recharge' | 'plans' | 'redeem' | 'orders'

/** RechargePanelProps wires host state and asynchronous actions into Style A. */
export type RechargePanelProps = {
  unit?: BalanceUnit
  balance?: number // Verified available account balance; undefined means unavailable
  frozen?: number // Optional frozen account balance
  subscriptions?: readonly ActiveSubscription[] // Undefined=unavailable, []=none
  refreshing?: boolean // True while refreshing account session and checkout info
  onRefresh?: () => void // Refresh session balance, subscriptions and recharge catalog
  catalog?: RechargeCatalogSnapshot // Loaded checkout config; undefined while loading or unavailable
  catalogLoading?: boolean // True during initial /recharge/info fetch
  catalogError?: string // Recoverable catalog diagnostic
  pendingOrder?: RechargeOrderSummary // Active pending checkout order awaiting payment/verification
  orderNotice?: { tone: 'info' | 'ok' | 'danger', text: string } // Inline checkout or verification notice
  creatingOrder?: boolean // True while creating a recharge or subscription order
  verifyingOrder?: boolean // True while verifying an order against BlushAPI
  cancellingOrderId?: string // Order ID currently being cancelled
  onCreateBalanceOrder?: (input: { amount: number, paymentType: string }) => void // Submit balance top-up
  onCreatePlanOrder?: (input: { planId: string, paymentType: string }) => void // Submit subscription order
  onOpenPaymentWindow?: (order: RechargeOrderSummary) => void // Launch isolated payment window
  onOpenWebCheckout?: () => void // Fallback to web purchase center when desktop checkout target is unavailable
  onVerifyOrder?: (order: RechargeOrderSummary) => void // Verify payment status with BlushAPI
  onCancelOrder?: (order: RechargeOrderSummary) => void // Cancel a pending order
  onOrderExpired?: (order: RechargeOrderSummary) => void // Triggered once when countdown reaches zero
  onSelectOrder?: (order: RechargeOrderSummary) => void // Focus an existing pending order for payment
  redeeming?: boolean // True while submitting a redeem code
  redeemNotice?: { tone: 'ok' | 'danger', text: string } // Redeem submission result
  onRedeem?: (code: string) => void // Submit one redeem code
  redeemHistory?: readonly RedeemHistoryEntry[] // Recent confirmed redeem entries
  redeemHistoryLoading?: boolean // True while loading redeem history
  orders?: readonly RechargeOrderSummary[] // Paginated order history rows
  ordersPage?: number // 1-based current page
  ordersTotalPages?: number // Total available pages
  ordersLoading?: boolean // True while loading order history
  onOrdersPageChange?: (page: number) => void // Load another order history page
  initialTab?: RechargePanelTab // Optional starting tab for previews and tests
}

// Preserve sub-cent precision for balances while formatting payable currency cleanly.
const defaultUsdPresets = [10, 20, 50, 100]
const defaultCnyPresets = [10, 50, 100, 200]
const zeroDecimalCurrencies = new Set(['JPY', 'KRW', 'VND', 'CLP', 'ISK', 'HUF'])
const threeDecimalCurrencies = new Set(['BHD', 'JOD', 'KWD', 'OMR', 'TND'])

const fallbackPaymentLabels: Readonly<Record<string, string>> = {
  alipay: '支付宝',
  alipay_direct: '支付宝',
  wxpay: '微信支付',
  wechat: '微信支付',
  wechat_direct: '微信支付',
  epusdt: 'USDT (EPUSDT)',
  usdt: 'USDT',
  stripe: 'Stripe',
}

const statusMeta: Record<RechargeOrderStatus, { label: string, tone: 'ok' | 'warn' | 'danger' | 'muted' }> = {
  pending: { label: '待支付', tone: 'warn' },
  paid: { label: '已支付，确认中', tone: 'warn' },
  completed: { label: '已完成', tone: 'ok' },
  cancelled: { label: '已取消', tone: 'muted' },
  expired: { label: '已过期', tone: 'muted' },
  failed: { label: '失败', tone: 'danger' },
}

/** currencyDecimals returns ISO fractional digits used for fee and settlement rounding. */
function currencyDecimals(currency?: string): number {
  const code = (currency ?? 'CNY').trim().toUpperCase() || 'CNY'
  if (zeroDecimalCurrencies.has(code)) return 0
  if (threeDecimalCurrencies.has(code)) return 3
  return 2
}

/** minorScale returns the integer minor-unit multiplier for one currency code. */
function minorScale(currency?: string): number {
  return 10 ** currencyDecimals(currency)
}

/** positiveLimit returns value only when it is a finite positive number. */
function positiveLimit(value?: number): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

/** friendlyPaymentLabel maps raw wire channel identifiers to concise Chinese labels. */
function friendlyPaymentLabel(paymentType: string, paymentLabel?: string): string {
  const candidate = paymentLabel?.trim()
  if (candidate && candidate.toLowerCase() !== paymentType.trim().toLowerCase()) return candidate
  const normalized = (candidate || paymentType).trim().toLowerCase()
  return fallbackPaymentLabels[normalized] ?? candidate ?? paymentType
}

/** formatPayable formats one settlement or pricing currency amount cleanly. */
function formatPayable(amount: number, currency?: string): string {
  const code = (currency ?? 'CNY').trim().toUpperCase() || 'CNY'
  const digits = currencyDecimals(code)
  const scale = 10 ** digits
  const rounded = Math.round(amount * scale) / scale
  if (code === 'CNY' || code === 'RMB') return `¥${rounded.toFixed(digits)}`
  if (code === 'USD') return `$${rounded.toFixed(digits)}`
  return `${rounded.toFixed(digits)} ${code}`
}

/** formatPresetChip formats a suggested top-up amount chip in the active base currency. */
function formatPresetChip(amount: number, baseCurrency: string): string {
  const code = baseCurrency.trim().toUpperCase()
  if (code === 'CNY' || code === 'RMB') return `¥${amount}`
  if (code === 'USD') return `$${amount}`
  return `${amount} ${code}`
}

/** formatCountdown converts remaining milliseconds into MM:SS text. */
function formatCountdown(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(remainingMs / 1000))
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

/** lookupRateInBase resolves how many baseCurrency units equal 1 unit of currency.
 * Mirrors BlushAPI currency.go ConvertCurrencyAmount while keeping legacy
 * USD-fixture exchangeRate fallbacks compatible when exchangeRates is omitted. */
function lookupRateInBase(
  currency: string,
  baseCurrency: string,
  exchangeRates?: Readonly<Record<string, number>>,
  legacyCnyPerUsd?: number,
): number | undefined {
  const ccy = currency.trim().toUpperCase()
  const base = baseCurrency.trim().toUpperCase()
  if (ccy === base || (ccy === 'RMB' && base === 'CNY') || (ccy === 'CNY' && base === 'RMB')) return 1
  if (exchangeRates) {
    for (const [key, val] of Object.entries(exchangeRates)) {
      const upper = key.trim().toUpperCase()
      const matches = upper === ccy || (ccy === 'CNY' && upper === 'RMB') || (ccy === 'RMB' && upper === 'CNY')
      if (matches && typeof val === 'number' && Number.isFinite(val) && val > 0) return val
    }
    return undefined
  }
  if (base === 'USD') {
    if ((ccy === 'CNY' || ccy === 'RMB') && legacyCnyPerUsd && legacyCnyPerUsd > 0) return 1 / legacyCnyPerUsd
    if (ccy === 'USDT') return 1
  }
  if ((base === 'CNY' || base === 'RMB') && (ccy === 'USD' || ccy === 'USDT') && legacyCnyPerUsd && legacyCnyPerUsd > 0) {
    return legacyCnyPerUsd
  }
  return undefined
}

type PayablePreview = {
  currency: string
  unknownRate: boolean
  base?: number
  feeRate: number
  fee?: number
  total?: number
  creditedBalance?: number
}

/** computePayablePreview mirrors BlushAPI checkout_draft.go, currency.go and fee.go.
 * Avoids redundant currency multiplication when pricingCurrency === methodCurrency
 * and applies minor-unit ceiling rounding to percentage channel fees. */
function computePayablePreview(input: {
  principal: number
  pricingCurrency: string
  baseCurrency: string
  method: RechargePaymentMethod | undefined
  exchangeRates?: Readonly<Record<string, number>>
  legacyCnyPerUsd?: number
  fallbackFeeRate: number
  balanceMultiplier?: number
}): PayablePreview {
  const pricingCurrency = input.pricingCurrency.trim().toUpperCase()
  const baseCurrency = input.baseCurrency.trim().toUpperCase()
  const methodCurrency = (input.method?.currency ?? baseCurrency).trim().toUpperCase()
  const feeRate = input.method?.feeRate ?? input.fallbackFeeRate
  const creditedBalance = input.balanceMultiplier !== undefined
    ? Math.round(input.principal * input.balanceMultiplier * 100) / 100
    : undefined

  let settlementBase: number | undefined
  if (pricingCurrency === methodCurrency ||
    (pricingCurrency === 'CNY' && methodCurrency === 'RMB') ||
    (pricingCurrency === 'RMB' && methodCurrency === 'CNY')) {
    settlementBase = input.principal
  } else {
    const fromUnit = lookupRateInBase(pricingCurrency, baseCurrency, input.exchangeRates, input.legacyCnyPerUsd)
    const toUnit = lookupRateInBase(methodCurrency, baseCurrency, input.exchangeRates, input.legacyCnyPerUsd)
    if (fromUnit && toUnit) {
      settlementBase = (input.principal * fromUnit) / toUnit
    }
  }
  if (settlementBase === undefined) {
    return { currency: methodCurrency, unknownRate: true, feeRate, creditedBalance }
  }
  const scale = minorScale(methodCurrency)
  const baseMinor = Math.round(settlementBase * scale)
  const fixedMinor = Math.round((input.method?.feeFixed ?? 0) * scale)
  const feeRatePercent = feeRate * 100
  const rateMinor = feeRatePercent > 0 ? Math.ceil((baseMinor * feeRatePercent - 1e-9) / 100) : 0
  const feeMinor = fixedMinor + rateMinor
  return {
    currency: methodCurrency,
    unknownRate: false,
    base: baseMinor / scale,
    feeRate,
    fee: feeMinor / scale,
    total: (baseMinor + feeMinor) / scale,
    creditedBalance,
  }
}

/** PendingOrderCard renders countdown, local SVG QR code and verification actions.
 * Fires onExpired at most once per order identifier when expiresAt elapses so
 * repeated re-renders never trigger duplicate verification calls. */
function PendingOrderCard({
  order,
  verifying,
  cancelling,
  onOpenWindow,
  onOpenWebCheckout,
  onVerify,
  onCancel,
  onExpired,
}: {
  order: RechargeOrderSummary // Active pending checkout order
  verifying?: boolean // Verify request in flight
  cancelling?: boolean // Cancel request in flight
  onOpenWindow?: (order: RechargeOrderSummary) => void // Launch isolated payment window
  onOpenWebCheckout?: () => void // Fallback to web purchase center
  onVerify?: (order: RechargeOrderSummary) => void // Verify order status
  onCancel?: (order: RechargeOrderSummary) => void // Cancel order
  onExpired?: (order: RechargeOrderSummary) => void // Called once on deadline expiry
}) {
  const [showQr, setShowQr] = useState(true)
  const [now, setNow] = useState(() => Date.now())
  const expiredNotified = useRef<string | undefined>(undefined)
  const deadline = order.expiresAt ? Date.parse(order.expiresAt) : Number.NaN
  const hasDeadline = Number.isFinite(deadline)
  const remainingMs = hasDeadline ? Math.max(0, deadline - now) : undefined
  const isDataImageQr = !!order.qrCode && /^data:image\/(?:png|jpeg|webp|gif|svg\+xml);base64,/i.test(order.qrCode)
  const qrSvg = useMemo(() => order.qrCode && !isDataImageQr ? encodeQrSvg(order.qrCode) : null, [isDataImageQr, order.qrCode])

  useEffect(() => {
    setShowQr(true)
  }, [order.id])

  useEffect(() => {
    if (order.status !== 'pending') {
      setShowQr(false)
    }
  }, [order.status])

  useEffect(() => {
    if (!hasDeadline || order.status !== 'pending') return
    if (Date.now() >= deadline) {
      if (expiredNotified.current !== order.id) {
        expiredNotified.current = order.id
        onExpired?.(order)
      }
      return
    }
    const timer = window.setInterval(() => {
      const current = Date.now()
      setNow(current)
      if (current >= deadline && expiredNotified.current !== order.id) {
        expiredNotified.current = order.id
        onExpired?.(order)
      }
    }, 1000)
    return () => window.clearInterval(timer)
  }, [deadline, hasDeadline, onExpired, order])

  const meta = statusMeta[order.status]
  const channelName = friendlyPaymentLabel(order.paymentType, order.paymentLabel)
  const canOpenWindow = !!(order.hasPaymentWindow || order.payUrl || order.payHtml) && !!onOpenWindow
  const canShowQr = !!(qrSvg || isDataImageQr)
  const payable = order.payAmount !== undefined
    ? formatPayable(order.payAmount, order.currency)
    : '待确认'
  const qrModuleScale = qrSvg
    ? (qrSvg.viewSize <= 49 ? 4 : qrSvg.viewSize <= 85 ? 3 : 2)
    : 2
  const qrDisplayPx = qrSvg ? qrSvg.viewSize * qrModuleScale : 192
  const displayOrderNo = order.outTradeNo || order.id

  return <div className={s.group} data-pending-order={displayOrderNo}>
    <div className={r.stackRow}>
      <div className={r.inlineRow}>
        <div>
          <strong>{order.title}</strong>
          <small>订单号 {displayOrderNo} · {channelName} · 实付 {payable}</small>
        </div>
        <span className={r.badge} data-tone={meta.tone}>
          <Clock3 size={12}/>
          {order.status === 'pending' && remainingMs !== undefined
            ? `待支付 · 剩余 ${formatCountdown(remainingMs)}`
            : (order.statusLabel ?? meta.label)}
        </span>
      </div>
      <div className={r.inlineRow}>
        <small>关闭支付窗口将自动复查原单，超时自动核验，不会自动重复下单。</small>
        <div className={r.actions}>
          {canOpenWindow && order.status === 'pending' && <Button size="1" onClick={() => onOpenWindow(order)}>
            <ExternalLink size={13}/>打开独立支付窗
          </Button>}
          {!canOpenWindow && !canShowQr && order.status === 'pending' && onOpenWebCheckout && (
            <Button size="1" onClick={onOpenWebCheckout}>
              <ExternalLink size={13}/>前往网页支付
            </Button>
          )}
          {canShowQr && order.status === 'pending' && <Button size="1" variant="soft" color="gray"
            onClick={() => setShowQr(open => !open)}>
            <QrIcon size={13}/>{showQr ? '收起二维码' : '查看二维码'}
          </Button>}
          {onVerify && <Button size="1" variant="soft" color="gray" disabled={verifying}
            onClick={() => onVerify(order)}>
            {verifying ? '核验中…' : '核验到账'}
          </Button>}
          {onCancel && order.status === 'pending' && <Button size="1" variant="ghost" color="red"
            disabled={cancelling || verifying} onClick={() => onCancel(order)}>
            {cancelling ? '取消中…' : '取消订单'}
          </Button>}
        </div>
      </div>
      {showQr && order.status === 'pending' && (qrSvg || isDataImageQr) && <div className={r.qrWrap}>
        <div className={r.qrBox}>
          {qrSvg ? (
            <svg
              width={qrDisplayPx}
              height={qrDisplayPx}
              viewBox={`0 0 ${qrSvg.viewSize} ${qrSvg.viewSize}`}
              role="img"
              aria-label="支付二维码"
              shapeRendering="crispEdges"
            >
              <rect x="0" y="0" width={qrSvg.viewSize} height={qrSvg.viewSize} fill="#ffffff"/>
              <path d={qrSvg.path} fill="#191b21"/>
            </svg>
          ) : (
            <img src={order.qrCode} alt="支付二维码"/>
          )}
        </div>
        <div className={r.qrInfo}>
          <strong>使用 {channelName} 扫码支付</strong>
          <small>实付 {payable} · 订单号 {displayOrderNo}</small>
          <small>二维码由本机按整数像素比例直接生成，不访问外部图片服务。扫码完成后请点击「核验到账」或等待自动同步。</small>
        </div>
      </div>}
    </div>
  </div>
}

/** RechargePanel renders Style A (flat segmented single-column flow) for Settings.
 * Handles disabled checkout capabilities, web-only channel filtering, live
 * payable calculation, local SVG QR codes, redeem submission and order history
 * without directly accessing IPC or network modules. */
export function RechargePanel({
  unit = defaultBalanceUnit,
  balance,
  frozen,
  subscriptions,
  refreshing = false,
  onRefresh,
  catalog,
  catalogLoading = false,
  catalogError,
  pendingOrder,
  orderNotice,
  creatingOrder = false,
  verifyingOrder = false,
  cancellingOrderId,
  onCreateBalanceOrder,
  onCreatePlanOrder,
  onOpenPaymentWindow,
  onOpenWebCheckout,
  onVerifyOrder,
  onCancelOrder,
  onOrderExpired,
  onSelectOrder,
  redeeming = false,
  redeemNotice,
  onRedeem,
  redeemHistory,
  redeemHistoryLoading = false,
  orders,
  ordersPage = 1,
  ordersTotalPages = 1,
  ordersLoading = false,
  onOrdersPageChange,
  initialTab = 'recharge',
}: RechargePanelProps) {
  const [tab, setTab] = useState<RechargePanelTab>(initialTab)
  const [customAmount, setCustomAmount] = useState('')
  const [selectedPreset, setSelectedPreset] = useState<number | undefined>(() =>
    catalog?.presetAmounts?.[1] ?? catalog?.presetAmounts?.[0])
  const [selectedMethodId, setSelectedMethodId] = useState<string>('')
  const [selectedPlanId, setSelectedPlanId] = useState<string>('')
  const [redeemCode, setRedeemCode] = useState('')

  const baseCurrency = (catalog?.baseCurrency ?? 'CNY').trim().toUpperCase() || 'CNY'
  const effectiveMultiplier = positiveLimit(catalog?.balanceRechargeMultiplier) ?? 1
  const directMethods = useMemo(
    () => (catalog?.methods ?? []).filter(method => !method.webOnly),
    [catalog?.methods],
  )
  const webOnlyMethods = useMemo(
    () => (catalog?.methods ?? []).filter(method => method.webOnly),
    [catalog?.methods],
  )
  const activeMethod = directMethods.find(method => method.id === selectedMethodId) ?? directMethods[0]
  const methodCurrency = (activeMethod?.currency ?? baseCurrency).trim().toUpperCase()
  const sameCurrencyMethod = methodCurrency === baseCurrency ||
    (methodCurrency === 'CNY' && baseCurrency === 'RMB') ||
    (methodCurrency === 'RMB' && baseCurrency === 'CNY')
  const plans = catalog?.plans ?? []
  const activePlan = plans.find(plan => plan.id === selectedPlanId) ?? plans[0]

  const globalMin = positiveLimit(catalog?.minAmount)
  const globalMax = positiveLimit(catalog?.maxAmount)
  const methodMin = positiveLimit(activeMethod?.minAmount)
  const methodMax = positiveLimit(activeMethod?.maxAmount)
  const effectiveBaseMin = sameCurrencyMethod
    ? (globalMin && methodMin ? Math.max(globalMin, methodMin) : (globalMin ?? methodMin))
    : globalMin
  const effectiveBaseMax = sameCurrencyMethod
    ? (globalMax && methodMax ? Math.min(globalMax, methodMax) : (globalMax ?? methodMax))
    : globalMax
  const minFloor = 1 / minorScale(baseCurrency)

  const defaultPresets = baseCurrency === 'CNY' || baseCurrency === 'RMB' ? defaultCnyPresets : defaultUsdPresets
  const presets = (catalog?.presetAmounts?.length ? catalog.presetAmounts : defaultPresets)
    .filter(value => (effectiveBaseMin === undefined || value >= effectiveBaseMin) &&
      (effectiveBaseMax === undefined || value <= effectiveBaseMax))
  const currentPreset = selectedPreset !== undefined && presets.includes(selectedPreset)
    ? selectedPreset
    : (presets[1] ?? presets[0])

  const parsedCustom = customAmount.trim() ? Number(customAmount.trim()) : undefined
  const activeAmount = customAmount.trim()
    ? (parsedCustom !== undefined && Number.isFinite(parsedCustom) ? parsedCustom : Number.NaN)
    : (currentPreset ?? effectiveBaseMin ?? minFloor)
  const baseRangeOk = Number.isFinite(activeAmount) && activeAmount >= minFloor &&
    (effectiveBaseMin === undefined || activeAmount >= effectiveBaseMin) &&
    (effectiveBaseMax === undefined || activeAmount <= effectiveBaseMax)

  const balancePreview = baseRangeOk
    ? computePayablePreview({
      principal: activeAmount,
      pricingCurrency: baseCurrency,
      baseCurrency,
      method: activeMethod,
      exchangeRates: catalog?.exchangeRates,
      legacyCnyPerUsd: catalog?.exchangeRate,
      fallbackFeeRate: catalog?.defaultFeeRate ?? 0,
      balanceMultiplier: effectiveMultiplier,
    })
    : undefined
  const creditedBalanceOk = balancePreview?.creditedBalance !== undefined && balancePreview.creditedBalance >= 0.01
  const methodPayRangeOk = !balancePreview || balancePreview.unknownRate || balancePreview.total === undefined ||
    ((methodMin === undefined || balancePreview.total >= methodMin) &&
      (methodMax === undefined || balancePreview.total <= methodMax))
  const validAmount = baseRangeOk && creditedBalanceOk && methodPayRangeOk

  const planPricingCurrency = activePlan
    ? (activePlan.currency ?? (positiveLimit(catalog?.subscriptionUsdToCnyRate) ? 'USD' : baseCurrency)).toUpperCase()
    : baseCurrency
  const planLegacyRate = positiveLimit(catalog?.subscriptionUsdToCnyRate) ??
    positiveLimit(catalog?.subscriptionExchangeRate) ??
    catalog?.exchangeRate
  const planPreview = activePlan
    ? computePayablePreview({
      principal: activePlan.price,
      pricingCurrency: planPricingCurrency,
      baseCurrency,
      method: activeMethod,
      exchangeRates: catalog?.exchangeRates,
      legacyCnyPerUsd: planLegacyRate,
      fallbackFeeRate: catalog?.defaultFeeRate ?? 0,
    })
    : undefined

  const limitHint = effectiveBaseMin !== undefined && effectiveBaseMax !== undefined
    ? `单笔 ${formatPayable(effectiveBaseMin, baseCurrency)} 至 ${formatPayable(effectiveBaseMax, baseCurrency)}。`
    : effectiveBaseMin !== undefined
      ? `最低 ${formatPayable(effectiveBaseMin, baseCurrency)}。`
      : effectiveBaseMax !== undefined
        ? `最高 ${formatPayable(effectiveBaseMax, baseCurrency)}。`
        : effectiveMultiplier !== 1
          ? `按 ${baseCurrency} 计价，每 ${formatPayable(1, baseCurrency)} 约到账 ${formatBalance(effectiveMultiplier, unit)}。`
          : `请输入大于 0 的 ${baseCurrency} 充值金额。`

  const invalidAmountHint = !baseRangeOk
    ? (effectiveBaseMin !== undefined && effectiveBaseMax !== undefined
      ? `金额需在 ${formatPayable(effectiveBaseMin, baseCurrency)} 至 ${formatPayable(effectiveBaseMax, baseCurrency)} 之间。`
      : effectiveBaseMin !== undefined
        ? `金额不能低于 ${formatPayable(effectiveBaseMin, baseCurrency)}。`
        : effectiveBaseMax !== undefined
          ? `金额不能高于 ${formatPayable(effectiveBaseMax, baseCurrency)}。`
          : `请输入大于 0 的有效 ${baseCurrency} 金额。`)
    : !creditedBalanceOk
      ? `预计到账余额需不少于 ${formatBalance(0.01, unit)}，请适当提高金额。`
      : `当前支付渠道单笔实付需在 ${methodMin !== undefined ? formatPayable(methodMin, methodCurrency) : '最小限额'}${methodMax !== undefined ? ` 至 ${formatPayable(methodMax, methodCurrency)}` : ' 以上'}范围内。`

  const rechargeAvailable = !!catalog?.enabled && directMethods.length > 0
  const balanceOrderAvailable = rechargeAvailable && !catalog?.balanceDisabled && !!onCreateBalanceOrder
  const planOrderAvailable = rechargeAvailable && plans.length > 0 && !!onCreatePlanOrder

  /** submitRedeem trims and forwards one redeem code while ignoring empty strings. */
  function submitRedeem() {
    const trimmed = redeemCode.trim()
    if (!trimmed || redeeming || !onRedeem) return
    onRedeem(trimmed)
  }

  return <div className={r.panel}>
    <div className={r.headerRow}>
      <p>查看 BlushAPI 账户余额与订阅额度，完成充值、兑换或核验订单。</p>
      {onRefresh && <Button size="1" variant="soft" color="gray" disabled={refreshing} onClick={onRefresh}>
        <RefreshCw size={13}/>{refreshing ? '刷新中…' : '刷新'}
      </Button>}
    </div>

    {/* Top compact asset and active subscription summary */}
    <div className={s.group}>
      <div>
        <div className={r.summaryGrid}>
          <div>
            <span className={r.metricLabel}>可用余额 · {unit.name}</span>
            <span className={r.balanceValue}>{balance === undefined ? '暂不可用' : formatBalance(balance, unit, true)}</span>
          </div>
          {frozen !== undefined && <div>
            <span className={r.metricLabel}>冻结余额</span>
            <span className={r.frozenValue}>{formatBalance(frozen, unit, true)}</span>
          </div>}
        </div>
        {subscriptions && subscriptions.length > 0 && <span className={r.badge} data-tone="ok">
          {subscriptions.length} 项活动订阅
        </span>}
      </div>
      <div>
        <div className={r.subSummary}>
          {subscriptions === undefined ? <small>订阅信息暂不可用</small> :
            !subscriptions.length ? <small>暂无活动订阅</small> :
            subscriptions.map((plan, index) => <div key={plan.name + ':' + index} className={r.subItem}>
              <div className={r.subHead}>
                <span className={r.subTitle}>
                  {plan.name}
                  <span className={r.badge} data-tone="ok">生效中</span>
                </span>
                {plan.expires && <small>{plan.expires.slice(0, 10)} 到期</small>}
              </div>
              {plan.quotas && plan.quotas.length > 0 && <div className={r.quotaGrid}>
                {plan.quotas.filter(q => q.limit > 0).map(quota => {
                  const pct = Math.min(100, Math.max(0, (quota.used / quota.limit) * 100))
                  return <div key={quota.label} className={r.quotaItem}>
                    <div className={r.quotaMeta}>
                      <span>{quota.label}</span>
                      <strong>{formatBalance(quota.used, unit)} / {formatBalance(quota.limit, unit)}</strong>
                    </div>
                    <div className={r.bar} aria-hidden="true">
                      <i data-high={pct >= 85} style={{ width: pct + '%' }}/>
                    </div>
                  </div>
                })}
              </div>}
            </div>)}
        </div>
      </div>
    </div>

    {/* Segmented single-column section switcher */}
    <div className={r.tabsBar}>
      <SegmentedControl.Root aria-label="余额与订阅功能" radius="full" value={tab}
        onValueChange={value => {
          if (value === 'recharge' || value === 'plans' || value === 'redeem' || value === 'orders') setTab(value)
        }}>
        <SegmentedControl.Item value="recharge">余额充值</SegmentedControl.Item>
        <SegmentedControl.Item value="plans">套餐订阅</SegmentedControl.Item>
        <SegmentedControl.Item value="redeem">兑换码</SegmentedControl.Item>
        <SegmentedControl.Item value="orders">订单记录</SegmentedControl.Item>
      </SegmentedControl.Root>
    </div>

    {catalogError && <div className={r.notice} data-tone="danger" role="alert">
      <span>{catalogError}</span>
      {onRefresh && <Button size="1" variant="soft" color="gray" onClick={onRefresh}>重试</Button>}
    </div>}

    {orderNotice && tab !== 'redeem' && <div className={r.notice} data-tone={orderNotice.tone}
      role={orderNotice.tone === 'danger' ? 'alert' : 'status'}>
      <span>{orderNotice.text}</span>
    </div>}

    {/* Tab 1: Balance recharge */}
    {tab === 'recharge' && <>
      {catalogLoading && !catalog ? (
        <div className={r.notice} data-tone="info" role="status">正在加载充值配置…</div>
      ) : !catalog?.enabled ? (
        <div className={r.notice} data-tone="info">
          当前站点暂未开放桌面端在线充值，仍可使用「兑换码」充值或查看余额与订阅。
        </div>
      ) : catalog.balanceDisabled ? (
        <div className={r.notice} data-tone="info">
          当前站点已关闭余额充值，可切换到「套餐订阅」或「兑换码」。
        </div>
      ) : !directMethods.length ? (
        <div className={r.notice} data-tone="info">
          当前暂无支持桌面端直付的支付方式{webOnlyMethods.length ? `（${webOnlyMethods.map(m => m.name).join('、')} 需在网页端结算）` : ''}。
        </div>
      ) : <div className={s.group}>
        <div>
          <span>充值金额（{baseCurrency}）<small>{limitHint}</small></span>
          <div className={r.chipRow}>
            {presets.map(amount => <button key={amount} type="button" className={r.chip}
              aria-pressed={!customAmount.trim() && activeAmount === amount}
              onClick={() => { setCustomAmount(''); setSelectedPreset(amount) }}>
              {formatPresetChip(amount, baseCurrency)}
            </button>)}
            <TextField.Root size="1" className={r.customAmount} aria-label="自定义充值金额"
              placeholder={`自定义 ${baseCurrency}`} value={customAmount}
              onChange={event => setCustomAmount(event.target.value)}/>
          </div>
        </div>
        <div>
          <span>支付方式<small>
            在独立隔离窗口打开，不共享登录态。
            {webOnlyMethods.length > 0 && ` ${webOnlyMethods.map(m => friendlyPaymentLabel(m.id, m.name)).join('、')} 需网页端结算。`}
          </small></span>
          <div className={r.chipRow}>
            {directMethods.map(method => <button key={method.id} type="button" className={r.chip}
              aria-pressed={activeMethod?.id === method.id}
              onClick={() => setSelectedMethodId(method.id)}>
              {friendlyPaymentLabel(method.id, method.name)}
            </button>)}
            {webOnlyMethods.map(method => <button key={method.id} type="button" className={r.chip} disabled
              title="需前往 BlushAPI 网页端结算">
              {friendlyPaymentLabel(method.id, method.name)}（仅网页端）
            </button>)}
          </div>
        </div>
        <div>
          <span>
            {validAmount && balancePreview
              ? (balancePreview.unknownRate || balancePreview.total === undefined
                ? `实付金额（${balancePreview.currency}）以创建订单为准`
                : `实付预览 · ${formatPayable(balancePreview.total, balancePreview.currency)}`)
              : '请输入有效充值金额'}
            <small>
              {validAmount && balancePreview
                ? `预计到账余额 ${formatBalance(balancePreview.creditedBalance ?? activeAmount, unit)}${baseCurrency !== 'USD' || effectiveMultiplier !== 1 ? `（充 ${formatPayable(activeAmount, baseCurrency)}）` : ''}${!balancePreview.unknownRate && balancePreview.fee !== undefined ? (balancePreview.fee > 0 ? ` · 手续费 ${Number((balancePreview.feeRate * 100).toFixed(2))}%（${formatPayable(balancePreview.fee, balancePreview.currency)}）` : ' · 无手续费') : ''}`
                : invalidAmountHint}
            </small>
          </span>
          <Button disabled={!balanceOrderAvailable || !validAmount || !activeMethod || creatingOrder}
            onClick={() => {
              if (activeMethod && validAmount) onCreateBalanceOrder?.({ amount: activeAmount, paymentType: activeMethod.id })
            }}>
            {creatingOrder ? '创建中…' : '创建充值订单'}
          </Button>
        </div>
      </div>}
    </>}

    {/* Tab 2: Subscription plans */}
    {tab === 'plans' && <>
      {catalogLoading && !catalog ? (
        <div className={r.notice} data-tone="info" role="status">正在加载订阅套餐…</div>
      ) : !catalog?.enabled ? (
        <div className={r.notice} data-tone="info">
          当前站点暂未开放桌面端订阅下单，可使用「兑换码」激活订阅。
        </div>
      ) : !plans.length ? (
        <div className={r.notice} data-tone="info">当前暂无可购买的订阅套餐。</div>
      ) : <div className={s.group}>
        {plans.map(plan => {
          const selected = activePlan?.id === plan.id
          const planCurrency = plan.currency ?? (positiveLimit(catalog?.subscriptionUsdToCnyRate) ? 'USD' : baseCurrency)
          return <div key={plan.id} className={selected ? r.planSelected : undefined}>
            <button type="button" className={r.planRow} aria-pressed={selected}
              onClick={() => setSelectedPlanId(plan.id)}>
              <span className={r.planMeta}>
                <strong>{plan.name}</strong>
                {plan.description && <small>{plan.description}</small>}
              </span>
              <span className={r.planPrice}>
                {formatPayable(plan.price, planCurrency)}
                {plan.periodLabel && <small>/ {plan.periodLabel}</small>}
              </span>
            </button>
          </div>
        })}
        {directMethods.length > 0 && <div>
          <span>支付方式</span>
          <div className={r.chipRow}>
            {directMethods.map(method => <button key={method.id} type="button" className={r.chip}
              aria-pressed={activeMethod?.id === method.id}
              onClick={() => setSelectedMethodId(method.id)}>
              {friendlyPaymentLabel(method.id, method.name)}
            </button>)}
          </div>
        </div>}
        <div>
          <span>
            {activePlan && planPreview
              ? (planPreview.unknownRate || planPreview.total === undefined
                ? `${activePlan.name} · 实付（${planPreview.currency}）以创建订单为准`
                : `${activePlan.name} · 实付 ${formatPayable(planPreview.total, planPreview.currency)}`)
              : '请选择套餐'}
            <small>
              {directMethods.length
                ? '下单后经服务端核验到账即自动刷新订阅状态。'
                : '当前暂无可用桌面直付渠道，请在网页端完成结算。'}
            </small>
          </span>
          <Button disabled={!planOrderAvailable || !activePlan || !activeMethod || creatingOrder}
            onClick={() => {
              if (activePlan && activeMethod) onCreatePlanOrder?.({ planId: activePlan.id, paymentType: activeMethod.id })
            }}>
            {creatingOrder ? '创建中…' : '创建订阅订单'}
          </Button>
        </div>
      </div>}
    </>}

    {/* Active pending order verification strip (visible on recharge & plans tabs) */}
    {pendingOrder && (tab === 'recharge' || tab === 'plans') && <>
      <h3 className={r.sectionTitle}>
        待支付订单
        <small>返回支付页不代表已到账，余额以服务端核验为准</small>
      </h3>
      <PendingOrderCard
        order={pendingOrder}
        verifying={verifyingOrder}
        cancelling={cancellingOrderId === pendingOrder.id}
        onOpenWindow={onOpenPaymentWindow}
        onOpenWebCheckout={onOpenWebCheckout}
        onVerify={onVerifyOrder}
        onCancel={onCancelOrder}
        onExpired={onOrderExpired}
      />
    </>}

    {/* Tab 3: Redeem code */}
    {tab === 'redeem' && <>
      <div className={s.group}>
        <div className={r.stackRow}>
          <div>
            <strong>使用兑换码</strong>
            <small>支持余额充值码与订阅激活码，兑换成功后立即刷新账户余额与订阅。</small>
          </div>
          <form className={r.redeemForm} onSubmit={event => { event.preventDefault(); submitRedeem() }}>
            <TextField.Root className={r.redeemField} aria-label="兑换码" placeholder="输入余额或订阅兑换码"
              value={redeemCode} onChange={event => setRedeemCode(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Enter' && event.nativeEvent.isComposing) event.preventDefault()
              }}>
              <TextField.Slot><Ticket size={14}/></TextField.Slot>
            </TextField.Root>
            <Button type="submit" disabled={!redeemCode.trim() || redeeming || !onRedeem}>
              {redeeming ? '兑换中…' : '立即兑换'}
            </Button>
          </form>
          {redeemNotice && <div className={r.notice} data-tone={redeemNotice.tone}
            role={redeemNotice.tone === 'danger' ? 'alert' : 'status'}>
            <span>{redeemNotice.tone === 'ok' && <Check size={14} style={{ verticalAlign: '-2px', marginRight: 6 }}/>}{redeemNotice.text}</span>
          </div>}
        </div>
      </div>
      <h3 className={r.sectionTitle}>最近兑换记录<small>仅显示服务端确认记录</small></h3>
      <div className={s.group}>
        {redeemHistoryLoading ? <div><span>正在加载兑换记录…</span></div> :
          !redeemHistory?.length ? <div><span>暂无兑换记录</span></div> :
          redeemHistory.map(entry => <div key={entry.id}>
            <span className={r.orderMeta}>
              <strong>{entry.title}</strong>
              {entry.detail && <small>{entry.detail}</small>}
            </span>
            <span className={r.orderRight}>
              <strong>{entry.amountLabel}</strong>
              <span className={r.badge} data-tone="ok">{entry.statusLabel}</span>
            </span>
          </div>)}
      </div>
    </>}

    {/* Tab 4: Order history */}
    {tab === 'orders' && <>
      <div className={s.group}>
        {ordersLoading ? <div><span>正在加载订单记录…</span></div> :
          !orders?.length ? <div><span>暂无订单记录</span></div> :
          orders.map(order => {
            const meta = statusMeta[order.status]
            const rowChannel = friendlyPaymentLabel(order.paymentType, order.paymentLabel)
            const payable = order.payAmount !== undefined
              ? formatPayable(order.payAmount, order.currency)
              : '待确认'
            const cancelling = cancellingOrderId === order.id
            return <div key={order.id} data-order-row={order.outTradeNo}>
              <span className={r.orderMeta}>
                <strong>{order.title} · {rowChannel}</strong>
                <small>{order.outTradeNo}{order.createdAt ? ` · ${order.createdAt.replace('T', ' ').slice(0, 16)}` : ''}</small>
              </span>
              <span className={r.orderRight}>
                <span>{payable}</span>
                <span className={r.badge} data-tone={meta.tone}>{order.statusLabel ?? meta.label}</span>
                {order.status === 'pending' && onSelectOrder && (order.hasPaymentWindow || order.payUrl || order.payHtml || order.qrCode) && (
                  <Button size="1" variant="soft" color="gray" onClick={() => {
                    onSelectOrder(order)
                    setTab(order.orderType === 'subscription' ? 'plans' : 'recharge')
                  }}>继续支付</Button>
                )}
                {(order.status === 'pending' || order.status === 'paid') && onVerifyOrder && (
                  <Button size="1" variant="soft" color="gray" disabled={verifyingOrder}
                    onClick={() => onVerifyOrder(order)}>核验</Button>
                )}
                {order.status === 'pending' && onCancelOrder && (
                  <Button size="1" variant="ghost" color="red" disabled={cancelling}
                    onClick={() => onCancelOrder(order)}>{cancelling ? '取消中…' : '取消'}</Button>
                )}
              </span>
            </div>
          })}
      </div>
      {ordersTotalPages > 1 && onOrdersPageChange && <div className={r.pager}>
        <span>第 {ordersPage} / {ordersTotalPages} 页</span>
        <div className={r.actions}>
          <Button size="1" variant="soft" color="gray" disabled={ordersPage <= 1 || ordersLoading}
            onClick={() => onOrdersPageChange(ordersPage - 1)}>上一页</Button>
          <Button size="1" variant="soft" color="gray" disabled={ordersPage >= ordersTotalPages || ordersLoading}
            onClick={() => onOrdersPageChange(ordersPage + 1)}>下一页</Button>
        </div>
      </div>}
    </>}
  </div>
}
