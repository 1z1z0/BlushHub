import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@radix-ui/themes";
import { ExternalLink } from "lucide-react";
import {
  RechargePanel,
  type ActiveSubscription,
  type QuotaWindow,
  type RechargeCatalogSnapshot,
  type RechargeOrderStatus,
  type RechargeOrderSummary,
  type RechargePanelTab,
  type RechargePaymentMethod,
  type RechargePlanItem,
  type RedeemHistoryEntry,
} from "../ui/RechargePanel";
import {
  formatDateTime,
  type RechargeCheckoutInfoRaw,
  type RechargeOrderRaw,
  type RechargePlanRaw,
  type RedeemRecordRaw,
  type ToastInput,
  type UserProfile,
} from "../types/blushHub";
import s from "../App.module.css";

const ORDER_POLL_INTERVAL_MS = 3_000;
const MAX_ORDER_POLL_TICKS = 120;
const HISTORY_PAGE_SIZE = 10;

function normalizeOrderStatus(raw: string | null | undefined): RechargeOrderStatus {
  switch ((raw || "").trim().toUpperCase()) {
    case "COMPLETED":
    case "SUCCESS":
      return "completed";
    case "PAID":
    case "RECHARGING":
      return "paid";
    case "CANCELLED":
    case "CANCELED":
    case "REFUNDED":
      return "cancelled";
    case "EXPIRED":
      return "expired";
    case "FAILED":
      return "failed";
    default:
      return "pending";
  }
}

function statusRank(status: RechargeOrderStatus): number {
  switch (status) {
    case "pending":
      return 1;
    case "paid":
      return 2;
    case "completed":
    case "cancelled":
    case "expired":
    case "failed":
      return 3;
  }
}

function mergeOrderMonotonic(
  previous: RechargeOrderSummary | undefined,
  incoming: RechargeOrderSummary,
): RechargeOrderSummary {
  if (!previous || previous.id !== incoming.id) return incoming;
  const keepPreviousStatus = statusRank(previous.status) > statusRank(incoming.status);
  return {
    ...incoming,
    status: keepPreviousStatus ? previous.status : incoming.status,
    qrCode: incoming.qrCode ?? previous.qrCode,
    hasPaymentWindow: incoming.hasPaymentWindow || previous.hasPaymentWindow,
    expiresAt: incoming.expiresAt ?? previous.expiresAt,
    paymentLabel: incoming.paymentLabel ?? previous.paymentLabel,
  };
}

function normalizeDecimalRate(value: number | null | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return value > 1 ? value / 100 : value;
}

function formatPlanPeriod(plan: RechargePlanRaw): string | undefined {
  if (!plan.validityDays || plan.validityDays <= 0) return undefined;
  switch (plan.validityUnit) {
    case "years":
      return `${plan.validityDays} 年`;
    case "months":
      return `${plan.validityDays} 个月`;
    case "weeks":
      return `${plan.validityDays} 周`;
    default:
      return `${plan.validityDays} 天`;
  }
}

function projectCatalog(info: RechargeCheckoutInfoRaw, enabled: boolean): RechargeCatalogSnapshot {
  const baseCurrency = (info.baseCurrency || "CNY").toUpperCase();
  const defaultFeeRate = normalizeDecimalRate(info.rechargeFeeRate);
  const methods: RechargePaymentMethod[] = info.methods.map((item) => {
    const rawRate = item.feeRate ?? info.methodFees?.[item.type] ?? info.rechargeFeeRate ?? 0;
    return {
      id: item.type,
      name: item.name,
      currency: item.currency ?? baseCurrency,
      feeRate: normalizeDecimalRate(rawRate),
      feeFixed: item.feeFixed > 0 ? item.feeFixed : 0,
      minAmount: item.minAmount ?? undefined,
      maxAmount: item.maxAmount ?? undefined,
      webOnly: !item.desktopSupported,
    };
  });

  const plans: RechargePlanItem[] = info.plans.map((plan) => {
    const currency =
      plan.currency ??
      (plan.price === null && plan.priceUsd !== null && plan.priceCny === null ? "USD" : baseCurrency);
    const price = plan.price ?? (currency === "USD" ? plan.priceUsd : plan.priceCny) ?? plan.priceUsd ?? plan.priceCny ?? 0;
    return {
      id: String(plan.id),
      name: plan.name,
      price,
      currency,
      periodLabel: formatPlanPeriod(plan),
      description: plan.description ?? undefined,
    };
  });

  return {
    enabled,
    baseCurrency,
    balanceDisabled: info.balanceDisabled,
    minAmount: info.minAmount ?? undefined,
    maxAmount: info.maxAmount ?? undefined,
    exchangeRates: Object.keys(info.exchangeRates || {}).length > 0 ? info.exchangeRates : undefined,
    balanceRechargeMultiplier: info.balanceRechargeMultiplier ?? undefined,
    defaultFeeRate,
    methods,
    plans,
  };
}

function projectOrder(raw: RechargeOrderRaw, methodLabels: ReadonlyMap<string, string>): RechargeOrderSummary {
  const orderType = raw.orderType === "subscription" ? "subscription" : "balance";
  const amount = typeof raw.amount === "number" && Number.isFinite(raw.amount) ? raw.amount : 0;
  const title =
    orderType === "subscription"
      ? raw.planName || (raw.planId ? `订阅套餐 #${raw.planId}` : "订阅套餐")
      : `余额充值 $${amount.toFixed(2)}`;
  const paymentType = raw.paymentType || "unknown";
  return {
    id: raw.orderId,
    outTradeNo: raw.outTradeNo || raw.orderId,
    orderType,
    title,
    amount,
    payAmount: typeof raw.payAmount === "number" ? raw.payAmount : undefined,
    currency: raw.currency || "CNY",
    paymentType,
    paymentLabel: methodLabels.get(paymentType) ?? undefined,
    status: normalizeOrderStatus(raw.status),
    createdAt: raw.createdAt ?? undefined,
    expiresAt: raw.expiresAt ?? undefined,
    hasPaymentWindow: Boolean(raw.hasPaymentWindow || raw.hasExternalPayment),
    payUrl: raw.payUrl ?? undefined,
    qrCode: raw.qrCode ?? undefined,
  };
}

function projectRedeemRecord(item: RedeemRecordRaw, index: number): RedeemHistoryEntry {
  const isSub = item.type === "subscription";
  const amountLabel =
    typeof item.value === "number"
      ? isSub
        ? `${item.value} ${item.validityUnit === "months" ? "个月" : "天"}`
        : `${item.value >= 0 ? "+" : ""}$${item.value.toFixed(2)}`
      : item.name || "已核销";
  const detailParts = [
    item.groupName ? `分组：${item.groupName}` : "",
    item.code ? `兑换码 ${item.code}` : "",
    item.usedAt ? formatDateTime(item.usedAt) : "",
  ].filter(Boolean);
  return {
    id: String(item.id ?? `redeem-${index}`),
    title: item.name || (isSub ? "订阅兑换码" : "余额兑换码"),
    detail: detailParts.join(" · ") || undefined,
    amountLabel,
    statusLabel: item.status === "used" || !item.status ? "已到账" : item.status,
  };
}

interface BillingViewProps {
  hidden?: boolean;
  user: UserProfile | null;
  accountKey: string;
  initialTab: RechargePanelTab;
  tabTriggerKey: number;
  onShowToast: (toast: ToastInput) => void;
}

export function BillingView({
  hidden = false,
  user,
  accountKey,
  initialTab,
  tabTriggerKey,
  onShowToast,
}: BillingViewProps) {
  const [catalogRaw, setCatalogRaw] = useState<RechargeCheckoutInfoRaw | null>(null);
  const [supported, setSupported] = useState(true);
  const [catalogLoading, setCatalogLoading] = useState(true);
  const [catalogError, setCatalogError] = useState<string | undefined>(undefined);
  const [refreshing, setRefreshing] = useState(false);

  const [pendingOrderRaw, setPendingOrderRaw] = useState<RechargeOrderRaw | undefined>(undefined);
  const [pendingOrder, setPendingOrder] = useState<RechargeOrderSummary | undefined>(undefined);
  const [orderNotice, setOrderNotice] = useState<{ tone: "info" | "ok" | "danger"; text: string } | undefined>(
    undefined,
  );
  const [creatingOrder, setCreatingOrder] = useState(false);
  const [verifyingOrder, setVerifyingOrder] = useState(false);
  const [cancellingOrderId, setCancellingOrderId] = useState<string | undefined>(undefined);

  const [redeeming, setRedeeming] = useState(false);
  const [redeemNotice, setRedeemNotice] = useState<{ tone: "ok" | "danger"; text: string } | undefined>(undefined);
  const [redeemHistory, setRedeemHistory] = useState<RedeemHistoryEntry[]>([]);
  const [redeemHistoryLoading, setRedeemHistoryLoading] = useState(false);

  const [ordersRaw, setOrdersRaw] = useState<RechargeOrderRaw[]>([]);
  const [ordersPage, setOrdersPage] = useState(1);
  const [ordersTotalPages, setOrdersTotalPages] = useState(1);
  const [ordersLoading, setOrdersLoading] = useState(false);

  const ownerRef = useRef(accountKey);
  const idempotencyRef = useRef<{ signature: string; key: string } | null>(null);
  const pollTimerRef = useRef<number | undefined>(undefined);
  const pollTicksRef = useRef(0);
  const ordersPageRef = useRef(ordersPage);
  ordersPageRef.current = ordersPage;

  const methodLabels = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of catalogRaw?.methods ?? []) map.set(m.type, m.name);
    return map;
  }, [catalogRaw]);

  const methodLabelsRef = useRef(methodLabels);
  methodLabelsRef.current = methodLabels;

  const orders = useMemo(
    () => ordersRaw.map((item) => projectOrder(item, methodLabels)),
    [ordersRaw, methodLabels],
  );

  // Enrich pendingOrder's friendly payment label once catalog methods arrive without re-fetching.
  useEffect(() => {
    if (!pendingOrderRaw) return;
    const projected = projectOrder(pendingOrderRaw, methodLabels);
    setPendingOrder((prev) => mergeOrderMonotonic(prev, projected));
  }, [methodLabels, pendingOrderRaw]);

  const catalog = useMemo<RechargeCatalogSnapshot | undefined>(() => {
    if (!catalogRaw) {
      return supported ? undefined : { enabled: false, methods: [], plans: [] };
    }
    return projectCatalog(catalogRaw, supported);
  }, [catalogRaw, supported]);

  const subscriptions = useMemo<ActiveSubscription[] | undefined>(() => {
    if (!user) return undefined;
    if (user.activeSubscriptions === null) return undefined;
    return user.activeSubscriptions.map((plan) => {
      const quotas: QuotaWindow[] = [];
      if (typeof plan.dailyLimitUsd === "number" && plan.dailyLimitUsd > 0) {
        quotas.push({ label: "日额度", used: plan.dailyUsageUsd ?? 0, limit: plan.dailyLimitUsd });
      }
      if (typeof plan.weeklyLimitUsd === "number" && plan.weeklyLimitUsd > 0) {
        quotas.push({ label: "周额度", used: plan.weeklyUsageUsd ?? 0, limit: plan.weeklyLimitUsd });
      }
      if (typeof plan.monthlyLimitUsd === "number" && plan.monthlyLimitUsd > 0) {
        quotas.push({ label: "月额度", used: plan.monthlyUsageUsd ?? 0, limit: plan.monthlyLimitUsd });
      }
      return {
        name: plan.planName || `套餐 #${plan.planId}`,
        expires: plan.expiresAt || undefined,
        ...(quotas.length ? { quotas } : {}),
      };
    });
  }, [user]);

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current !== undefined) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = undefined;
    }
    pollTicksRef.current = 0;
  }, []);

  const loadCatalog = useCallback(async () => {
    const currentOwner = ownerRef.current;
    setCatalogLoading(true);
    setCatalogError(undefined);
    try {
      const res = await window.blushHub.getRechargeInfo();
      if (ownerRef.current !== currentOwner) return;
      if (!res?.ok) {
        setCatalogError(res?.error || "无法加载充值配置，请稍后重试。");
        return;
      }
      setSupported(Boolean(res.supported));
      setCatalogRaw(res.info ?? null);
    } finally {
      if (ownerRef.current === currentOwner) setCatalogLoading(false);
    }
  }, []);

  const loadOrders = useCallback(async (page: number) => {
    const currentOwner = ownerRef.current;
    setOrdersLoading(true);
    try {
      const res = await window.blushHub.listRechargeOrders({ page, pageSize: HISTORY_PAGE_SIZE });
      if (ownerRef.current !== currentOwner) return;
      if (res?.ok) {
        const items = res.items ?? [];
        setOrdersRaw(items);
        setOrdersPage(res.page ?? page);
        const total = res.total ?? items.length;
        const pageSize = res.pageSize && res.pageSize > 0 ? res.pageSize : HISTORY_PAGE_SIZE;
        setOrdersTotalPages(Math.max(1, Math.ceil(total / pageSize)));
      }
    } finally {
      if (ownerRef.current === currentOwner) setOrdersLoading(false);
    }
  }, []);

  const loadRedeemHistory = useCallback(async () => {
    const currentOwner = ownerRef.current;
    setRedeemHistoryLoading(true);
    try {
      const res = await window.blushHub.listRedeemHistory({ page: 1, pageSize: HISTORY_PAGE_SIZE });
      if (ownerRef.current !== currentOwner) return;
      if (res?.ok) {
        setRedeemHistory((res.items ?? []).map(projectRedeemRecord));
      }
    } finally {
      if (ownerRef.current === currentOwner) setRedeemHistoryLoading(false);
    }
  }, []);

  // Reset and load strictly on mount or account switch.
  useEffect(() => {
    ownerRef.current = accountKey;
    stopPolling();
    idempotencyRef.current = null;
    setPendingOrderRaw(undefined);
    setPendingOrder(undefined);
    setOrderNotice(undefined);
    setRedeemNotice(undefined);
    setCatalogRaw(null);
    setSupported(true);
    setOrdersRaw([]);
    setRedeemHistory([]);
    void Promise.all([loadCatalog(), loadOrders(1), loadRedeemHistory()]);
    return stopPolling;
  }, [accountKey, loadCatalog, loadOrders, loadRedeemHistory, stopPolling]);

  const applyUpdatedOrder = useCallback(
    (incomingRaw: RechargeOrderRaw, showCompletionToast = false) => {
      const incoming = projectOrder(incomingRaw, methodLabelsRef.current);
      setPendingOrderRaw(incomingRaw);
      setPendingOrder((prev) => mergeOrderMonotonic(prev, incoming));
      setOrdersRaw((prev) =>
        prev.map((row) => (row.orderId === incomingRaw.orderId ? { ...row, ...incomingRaw } : row)),
      );

      if (incoming.status === "completed") {
        stopPolling();
        setOrderNotice({ tone: "ok", text: "支付已确认，账户余额与订阅已自动更新。" });
        void window.blushHub.refreshProfile();
        void loadOrders(1);
        if (showCompletionToast) {
          onShowToast({ heading: "充值到账", message: `${incoming.title} 已完成入账。`, tone: "success" });
        }
      } else if (incoming.status === "cancelled" || incoming.status === "expired" || incoming.status === "failed") {
        stopPolling();
        void loadOrders(ordersPageRef.current);
      }
    },
    [loadOrders, onShowToast, stopPolling],
  );

  // Bounded 3-second polling while active pendingOrder is pending or paid
  useEffect(() => {
    stopPolling();
    if (!pendingOrder || (pendingOrder.status !== "pending" && pendingOrder.status !== "paid")) {
      return;
    }
    const targetOrderId = pendingOrder.id;
    const currentOwner = ownerRef.current;

    pollTimerRef.current = window.setInterval(() => {
      if (ownerRef.current !== currentOwner) {
        stopPolling();
        return;
      }
      pollTicksRef.current += 1;
      if (pollTicksRef.current > MAX_ORDER_POLL_TICKS) {
        stopPolling();
        setOrderNotice({
          tone: "info",
          text: "自动查询已暂停，如已完成付款请点击「我已支付，立即核验」。",
        });
        return;
      }
      void window.blushHub.getRechargeOrder(targetOrderId).then((res) => {
        if (ownerRef.current !== currentOwner || !res?.ok || !res.order) return;
        applyUpdatedOrder(res.order, true);
      });
    }, ORDER_POLL_INTERVAL_MS);

    return stopPolling;
  }, [applyUpdatedOrder, pendingOrder?.id, pendingOrder?.status, stopPolling]);

  function nextIdempotencyKey(signature: string): string {
    if (idempotencyRef.current?.signature === signature) {
      return idempotencyRef.current.key;
    }
    const key = `blushhub-${crypto.randomUUID()}`;
    idempotencyRef.current = { signature, key };
    return key;
  }

  const catalogBaseCurrencyRef = useRef("CNY");
  catalogBaseCurrencyRef.current = catalog?.baseCurrency || "CNY";
  const ordersRawRef = useRef(ordersRaw);
  ordersRawRef.current = ordersRaw;

  const handleRefreshAll = useCallback(async () => {
    setRefreshing(true);
    try {
      await Promise.all([
        window.blushHub.refreshProfile(),
        loadCatalog(),
        loadOrders(ordersPageRef.current),
        loadRedeemHistory(),
      ]);
      onShowToast({ message: "已刷新账户余额与充值信息。", duration: 2400 });
    } finally {
      setRefreshing(false);
    }
  }, [loadCatalog, loadOrders, loadRedeemHistory, onShowToast]);

  const handleCreateOrder = useCallback(
    async (payload: {
      orderType: "balance" | "subscription";
      paymentType: string;
      amount?: number;
      planId?: string;
    }) => {
      const currentOwner = ownerRef.current;
      const signature = JSON.stringify(payload);
      const idempotencyKey = nextIdempotencyKey(signature);
      setCreatingOrder(true);
      setOrderNotice(undefined);
      try {
        const res = await window.blushHub.createRechargeOrder({
          orderType: payload.orderType,
          paymentType: payload.paymentType,
          ...(payload.orderType === "subscription"
            ? { planId: Number(payload.planId) }
            : { amount: payload.amount, currency: catalogBaseCurrencyRef.current }),
          idempotencyKey,
        });
        if (ownerRef.current !== currentOwner) return;
        if (!res?.ok || !res.order) {
          setOrderNotice({ tone: "danger", text: res?.error || "下单未完成，请检查金额或稍后重试。" });
          return;
        }
        idempotencyRef.current = null;
        const created = projectOrder(res.order, methodLabelsRef.current);
        setPendingOrderRaw(res.order);
        setPendingOrder(created);
        setOrderNotice({ tone: "info", text: "订单已创建，每 3 秒自动同步入账状态。" });
        void loadOrders(1);
        if (created.status === "pending" && !created.qrCode && created.hasPaymentWindow) {
          void window.blushHub.openPaymentWindow(created.id);
        }
      } finally {
        if (ownerRef.current === currentOwner) setCreatingOrder(false);
      }
    },
    [loadOrders],
  );

  const handleCreateBalanceOrder = useCallback(
    ({ amount, paymentType }: { amount: number; paymentType: string }) => {
      void handleCreateOrder({ orderType: "balance", amount, paymentType });
    },
    [handleCreateOrder],
  );

  const handleCreatePlanOrder = useCallback(
    ({ planId, paymentType }: { planId: string; paymentType: string }) => {
      void handleCreateOrder({ orderType: "subscription", planId, paymentType });
    },
    [handleCreateOrder],
  );

  const handleVerifyOrder = useCallback(
    async (order: RechargeOrderSummary) => {
      const currentOwner = ownerRef.current;
      setVerifyingOrder(true);
      try {
        const res = order.outTradeNo
          ? await window.blushHub.verifyRechargeOrder(order.outTradeNo)
          : await window.blushHub.getRechargeOrder(order.id);
        if (ownerRef.current !== currentOwner) return;
        if (!res?.ok || !res.order) {
          setOrderNotice({ tone: "danger", text: res?.error || "暂时无法确认订单状态，请稍后重试。" });
          return;
        }
        applyUpdatedOrder(res.order, true);
        if (normalizeOrderStatus(res.order.status) === "pending") {
          setOrderNotice({ tone: "info", text: "暂未收到支付完成回调，如刚完成付款请稍等几秒再试。" });
        }
      } finally {
        if (ownerRef.current === currentOwner) setVerifyingOrder(false);
      }
    },
    [applyUpdatedOrder],
  );

  const handleVerifyOrderSync = useCallback(
    (order: RechargeOrderSummary) => {
      void handleVerifyOrder(order);
    },
    [handleVerifyOrder],
  );

  const handleCancelOrder = useCallback(
    async (order: RechargeOrderSummary) => {
      const currentOwner = ownerRef.current;
      setCancellingOrderId(order.id);
      try {
        const res = await window.blushHub.cancelRechargeOrder(order.id);
        if (ownerRef.current !== currentOwner) return;
        if (!res?.ok) {
          setOrderNotice({ tone: "danger", text: res?.error || "取消订单失败。" });
          return;
        }
        if (res.alreadyPaid) {
          setOrderNotice({ tone: "ok", text: res.message || "该订单已完成支付，正在同步入账状态。" });
          void handleVerifyOrder(order);
          return;
        }
        stopPolling();
        setPendingOrderRaw((prev) => (prev && prev.orderId === order.id ? { ...prev, status: "CANCELLED" } : prev));
        setPendingOrder((prev) => (prev && prev.id === order.id ? { ...prev, status: "cancelled" } : prev));
        setOrderNotice({ tone: "info", text: res.message || "订单已取消。" });
        void loadOrders(ordersPageRef.current);
      } finally {
        if (ownerRef.current === currentOwner) setCancellingOrderId(undefined);
      }
    },
    [handleVerifyOrder, loadOrders, stopPolling],
  );

  const handleCancelOrderSync = useCallback(
    (order: RechargeOrderSummary) => {
      void handleCancelOrder(order);
    },
    [handleCancelOrder],
  );

  const handleOpenPaymentWindow = useCallback(
    async (order: RechargeOrderSummary) => {
      const res = await window.blushHub.openPaymentWindow(order.id);
      if (!res?.ok) {
        const ext = await window.blushHub.openExternalPayment(order.id);
        if (!ext?.ok) {
          onShowToast({ message: res?.error || ext?.error || "无法打开支付窗口。", tone: "error" });
        }
      }
    },
    [onShowToast],
  );

  const handleOpenPaymentWindowSync = useCallback(
    (order: RechargeOrderSummary) => {
      void handleOpenPaymentWindow(order);
    },
    [handleOpenPaymentWindow],
  );

  const handleSelectOrder = useCallback((order: RechargeOrderSummary) => {
    const matchedRaw = ordersRawRef.current.find((item) => item.orderId === order.id);
    setPendingOrderRaw(matchedRaw);
    setPendingOrder(order);
    setOrderNotice({ tone: "info", text: "已选中待支付订单，可继续扫码或核验状态。" });
  }, []);

  const handleRedeem = useCallback(
    async (code: string) => {
      const currentOwner = ownerRef.current;
      setRedeeming(true);
      setRedeemNotice(undefined);
      try {
        const res = await window.blushHub.redeemCode(code);
        if (ownerRef.current !== currentOwner) return;
        if (!res?.ok) {
          setRedeemNotice({ tone: "danger", text: res?.error || "兑换失败，请检查兑换码。" });
          return;
        }
        const receipt = res.receipt;
        const valueDesc =
          receipt && typeof receipt.value === "number"
            ? receipt.type === "subscription"
              ? `（+${receipt.value} 天订阅）`
              : `（+$${receipt.value}）`
            : "";
        setRedeemNotice({
          tone: "ok",
          text: `${res.message || "兑换成功"}${valueDesc}，账户余额与订阅状态已实时更新。`,
        });
        onShowToast({ heading: "兑换成功", message: `额度已同步至当前账号${valueDesc}。`, tone: "success" });
        void loadRedeemHistory();
      } finally {
        if (ownerRef.current === currentOwner) setRedeeming(false);
      }
    },
    [loadRedeemHistory, onShowToast],
  );

  const handleRedeemSync = useCallback(
    (code: string) => {
      void handleRedeem(code);
    },
    [handleRedeem],
  );

  const handleRefreshSync = useCallback(() => {
    void handleRefreshAll();
  }, [handleRefreshAll]);

  const handleOrdersPageChange = useCallback(
    (page: number) => {
      void loadOrders(page);
    },
    [loadOrders],
  );

  return (
    <section className={s.pageRail} hidden={hidden} aria-label="余额与充值">
      <div className={s.pageHeader}>
        <div>
          <h1 className={s.pageTitle}>余额与充值</h1>
          <p className={s.pageSubtitle}>在桌面端直接完成扫码充值、订阅套餐购买或兑换码核销。</p>
        </div>
        <div className={s.rowControls}>
          <Button
            type="button"
            variant="ghost"
            color="gray"
            onClick={() => void window.blushHub.openWebConsole("/purchase")}
          >
            <ExternalLink size={14} />
            网页充值中心
          </Button>
        </div>
      </div>

      {!supported && !catalogLoading && (
        <div className={s.banner}>
          <div className={s.rowCopy}>
            <span className={s.rowTitle}>当前站点暂未开启桌面端直连收银台</span>
            <span className={s.rowDesc}>你仍可使用下方「兑换码」核销额度，或前往网页控制台完成在线支付。</span>
          </div>
          <Button
            type="button"
            variant="soft"
            color="gray"
            onClick={() => void window.blushHub.openWebConsole("/purchase")}
          >
            打开网页充值台
          </Button>
        </div>
      )}

      <RechargePanel
        key={`${accountKey}-${tabTriggerKey}`}
        initialTab={initialTab}
        balance={user?.balance}
        frozen={user?.frozenBalance}
        subscriptions={subscriptions}
        refreshing={refreshing}
        onRefresh={handleRefreshSync}
        catalog={catalog}
        catalogLoading={catalogLoading}
        catalogError={catalogError}
        pendingOrder={pendingOrder}
        orderNotice={orderNotice}
        creatingOrder={creatingOrder}
        verifyingOrder={verifyingOrder}
        cancellingOrderId={cancellingOrderId}
        onCreateBalanceOrder={handleCreateBalanceOrder}
        onCreatePlanOrder={handleCreatePlanOrder}
        onOpenPaymentWindow={handleOpenPaymentWindowSync}
        onVerifyOrder={handleVerifyOrderSync}
        onCancelOrder={handleCancelOrderSync}
        onOrderExpired={handleVerifyOrderSync}
        onSelectOrder={handleSelectOrder}
        redeeming={redeeming}
        redeemNotice={redeemNotice}
        onRedeem={handleRedeemSync}
        redeemHistory={redeemHistory}
        redeemHistoryLoading={redeemHistoryLoading}
        orders={orders}
        ordersPage={ordersPage}
        ordersTotalPages={ordersTotalPages}
        ordersLoading={ordersLoading}
        onOrdersPageChange={handleOrdersPageChange}
      />
    </section>
  );
}
