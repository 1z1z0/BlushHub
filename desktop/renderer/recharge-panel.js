/**
 * recharge-panel.js drives BlushHub's built-in balance recharge, QR / isolated
 * checkout window payment, subscription purchase, redeem-code activation, and
 * order/redeem history tables.
 */
import { bindSegmentedControl } from "./dialog-controls.js";
import { el, formatDateTime, formatUsdBalance, isImeComposing } from "./dom.js";
import { createQrSvgElement } from "./qr-svg.js";

const PRESET_AMOUNTS = ["10", "20", "50", "100", "200"];
const POLL_INTERVAL_MS = 3_000;

function formatOrderStatus(status) {
  switch (String(status || "").toUpperCase()) {
    case "COMPLETED":
    case "PAID":
    case "SUCCESS":
      return { text: "已完成", dotClass: "is-ok" };
    case "PENDING":
      return { text: "待支付", dotClass: "is-warn" };
    case "CANCELLED":
    case "CANCELED":
      return { text: "已取消", dotClass: "" };
    case "EXPIRED":
      return { text: "已过期", dotClass: "" };
    case "FAILED":
      return { text: "支付失败", dotClass: "is-err" };
    default:
      return { text: status || "处理中", dotClass: "" };
  }
}

function formatCurrencyValue(amount, currency = "CNY") {
  if (typeof amount !== "number" || !Number.isFinite(amount)) return "—";
  const upper = String(currency || "CNY").toUpperCase();
  const prefix = upper === "USD" ? "$" : upper === "CNY" ? "¥" : `${upper} `;
  return `${prefix}${amount.toFixed(2)}`;
}

export function createRechargePanel({ root, api, showToast, getAuthUser }) {
  let activeTab = "online";
  let checkoutInfo = null;
  let rechargeSupported = true;
  let infoLoading = false;
  let orderType = "balance";
  let selectedPreset = "50";
  let customAmount = "50";
  let selectedMethodType = "";
  let selectedPlanId = null;
  let activeOrder = null;
  let pollTimer = null;
  let pollGeneration = 0;

  // Build static structural DOM once (zero innerHTML, zero inline styles).
  const balanceValueNode = el("strong", { className: "row-title tabular-nums", text: "$0.00" });
  const subInfoNode = el("span", { className: "row-desc", text: "充值或核销兑换码后自动刷新账户可用额度。" });

  const tabSegmented = el(
    "div",
    { className: "segmented", role: "tablist", "aria-label": "充值方式切换" },
    el("button", { className: "seg-btn is-active", type: "button", role: "tab", dataset: { segValue: "online" }, text: "在线充值" }),
    el("button", { className: "seg-btn", type: "button", role: "tab", dataset: { segValue: "redeem" }, text: "兑换码" }),
    el("button", { className: "seg-btn", type: "button", role: "tab", dataset: { segValue: "history" }, text: "订单与记录" }),
  );

  const onlineContainer = el("div", "stack-lg");
  const redeemContainer = el("div", { className: "stack-lg", hidden: true });
  const historyContainer = el("div", { className: "stack-lg", hidden: true });

  // Online sub-elements
  const unsupportedBanner = el(
    "div",
    { className: "banner", hidden: true },
    el(
      "div",
      "row-copy",
      el("span", { className: "row-title", text: "当前站点暂未开启桌面端直连收银台" }),
      el("span", { className: "banner-sub", text: "你仍可使用「兑换码」核销额度，或前往网页控制台完成在线支付。" }),
    ),
    el("button", {
      className: "btn-secondary btn-sm",
      type: "button",
      text: "打开网页充值台",
      onClick: () => void api.openWebConsole("/purchase"),
    }),
  );

  const orderFormBox = el("div", "group-box");
  const activeOrderBox = el("div", { className: "group-box group-box-tint", hidden: true });
  onlineContainer.append(unsupportedBanner, orderFormBox, activeOrderBox);

  // Redeem sub-elements
  const redeemInput = el("input", {
    className: "input-text input-w-md",
    type: "text",
    placeholder: "输入卡密或兑换码",
    maxLength: 128,
  });
  const redeemSubmitBtn = el("button", {
    className: "btn-primary",
    type: "button",
    text: "立即兑换",
  });
  const redeemReceiptBanner = el("div", { className: "banner banner-accent", hidden: true });

  redeemInput.addEventListener("keydown", (event) => {
    if (!isImeComposing(event) && event.key === "Enter") {
      event.preventDefault();
      redeemSubmitBtn.click();
    }
  });

  redeemSubmitBtn.addEventListener("click", async () => {
    const code = redeemInput.value.trim();
    if (!code) {
      showToast({ message: "请先输入兑换码。", tone: "error" });
      redeemInput.focus();
      return;
    }
    redeemSubmitBtn.disabled = true;
    redeemSubmitBtn.textContent = "正在核销…";
    try {
      const res = await api.redeemCode(code);
      if (!res?.ok) {
        showToast({ heading: "兑换未成功", message: res?.error || "请检查兑换码是否正确。", tone: "error" });
        return;
      }
      redeemInput.value = "";
      const receipt = res.receipt;
      const valueDesc =
        receipt && typeof receipt.value === "number"
          ? `（面值 ${receipt.type === "subscription" ? `${receipt.value} 天` : `$${receipt.value}`}）`
          : "";
      redeemReceiptBanner.replaceChildren(
        el(
          "div",
          "row-copy",
          el("span", { className: "row-title", text: `兑换成功 ${valueDesc}` }),
          el("span", {
            className: "banner-sub",
            text: receipt?.groupName ? `关联分组：${receipt.groupName}` : "账户额度与订阅状态已实时更新。",
          }),
        ),
      );
      redeemReceiptBanner.hidden = false;
      showToast({ heading: "兑换成功", message: res.message || "额度已同步至当前账号。", tone: "success" });
    } finally {
      redeemSubmitBtn.disabled = false;
      redeemSubmitBtn.textContent = "立即兑换";
    }
  });

  redeemContainer.append(
    el(
      "div",
      "group-box",
      el(
        "div",
        "group-row",
        el(
          "div",
          "row-copy",
          el("span", { className: "row-title", text: "使用兑换码充值" }),
          el("span", { className: "row-desc", text: "支持 BlushAPI 余额充值码与套餐订阅码，核销后立即到账。" }),
        ),
        el("div", "row-controls", redeemInput, redeemSubmitBtn),
      ),
    ),
    redeemReceiptBanner,
  );

  // History sub-elements
  const ordersTableHolder = el("div", "table-wrap");
  const redeemsTableHolder = el("div", "table-wrap");
  const refreshHistoryBtn = el("button", {
    className: "btn-secondary btn-sm",
    type: "button",
    text: "刷新记录",
    onClick: () => void loadHistory(),
  });

  historyContainer.append(
    el(
      "div",
      "section-block",
      el(
        "div",
        "section-heading-bar",
        el("h2", { className: "section-label", text: "最近在线充值订单" }),
        refreshHistoryBtn,
      ),
      ordersTableHolder,
    ),
    el(
      "div",
      "section-block",
      el("h2", { className: "section-label", text: "最近兑换核销记录" }),
      redeemsTableHolder,
    ),
  );

  // Mount top-level structure into #viewRecharge
  root.replaceChildren(
    el(
      "div",
      "page-header",
      el(
        "div",
        "page-header-titles",
        el("h1", { className: "page-title", text: "余额与充值" }),
        el("p", { className: "page-subtitle", text: "在桌面端直接完成扫码充值、订阅续费或兑换码核销。" }),
      ),
      tabSegmented,
    ),
    el(
      "div",
      "group-box",
      el(
        "div",
        "group-row",
        el(
          "div",
          "row-copy",
          el("div", "row-title-line", el("span", { className: "row-title", text: "当前账户余额" }), balanceValueNode),
          subInfoNode,
        ),
        el(
          "div",
          "row-controls",
          el("button", {
            className: "btn-secondary btn-sm",
            type: "button",
            text: "刷新余额",
            onClick: async () => {
              await api.refreshProfile();
              showToast({ message: "已刷新账户余额。", duration: 2400 });
            },
          }),
          el("button", {
            className: "btn-ghost btn-sm",
            type: "button",
            text: "网页充值中心",
            onClick: () => void api.openWebConsole("/purchase"),
          }),
        ),
      ),
    ),
    onlineContainer,
    redeemContainer,
    historyContainer,
  );

  const setSegmentedTab = bindSegmentedControl(tabSegmented, (nextTab) => {
    switchTab(nextTab);
  });

  function switchTab(nextTab) {
    activeTab = ["online", "redeem", "history"].includes(nextTab) ? nextTab : "online";
    setSegmentedTab(activeTab);
    onlineContainer.hidden = activeTab !== "online";
    redeemContainer.hidden = activeTab !== "redeem";
    historyContainer.hidden = activeTab !== "history";
    if (activeTab === "online" && !checkoutInfo && !infoLoading) {
      void loadCheckoutInfo();
    } else if (activeTab === "history") {
      void loadHistory();
    } else if (activeTab === "redeem") {
      redeemInput.focus();
    }
  }

  function stopOrderPolling() {
    pollGeneration += 1;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function startOrderPolling(orderId) {
    stopOrderPolling();
    if (!orderId) return;
    const myGen = pollGeneration;
    pollTimer = setInterval(async () => {
      if (myGen !== pollGeneration || !activeOrder || activeOrder.orderId !== orderId) return;
      const res = await api.getRechargeOrder(orderId);
      if (myGen !== pollGeneration || !res?.ok || !res.order) return;
      activeOrder = {
        ...activeOrder,
        ...res.order,
        qrCode: res.order.qrCode ?? activeOrder.qrCode,
        hasPaymentWindow: res.order.hasPaymentWindow ?? activeOrder.hasPaymentWindow,
        hasExternalPayment: res.order.hasExternalPayment ?? activeOrder.hasExternalPayment,
      };
      renderActiveOrder();
      if (activeOrder.status !== "PENDING") {
        stopOrderPolling();
        if (activeOrder.status === "COMPLETED") {
          await api.refreshProfile();
          showToast({ heading: "充值已到账", message: "账户额度已自动刷新。", tone: "success" });
        }
      }
    }, POLL_INTERVAL_MS);
  }

  function computeEffectiveMethods() {
    if (!checkoutInfo?.methods?.length) return [];
    return checkoutInfo.methods.filter((m) => m.enabled && m.desktopSupported);
  }

  function renderOrderForm() {
    orderFormBox.replaceChildren();
    if (infoLoading) {
      orderFormBox.append(
        el("div", "group-row", el("span", { className: "row-desc", text: "正在加载收银台配置与支付通道…" })),
      );
      return;
    }

    const desktopMethods = computeEffectiveMethods();
    if (!rechargeSupported || !checkoutInfo || desktopMethods.length === 0) {
      unsupportedBanner.hidden = false;
      orderFormBox.hidden = true;
      return;
    }
    unsupportedBanner.hidden = true;
    orderFormBox.hidden = false;

    const hasPlans = Array.isArray(checkoutInfo.plans) && checkoutInfo.plans.length > 0;
    const canRechargeBalance = !checkoutInfo.balanceDisabled;
    if (!canRechargeBalance && hasPlans) orderType = "subscription";
    if (!hasPlans && canRechargeBalance) orderType = "balance";

    if (!desktopMethods.some((m) => m.type === selectedMethodType)) {
      selectedMethodType = desktopMethods[0].type;
    }
    if (hasPlans && !checkoutInfo.plans.some((p) => p.id === selectedPlanId)) {
      selectedPlanId = checkoutInfo.plans[0].id;
    }

    // 1. Optional Order Type Row (Balance vs Subscription)
    if (canRechargeBalance && hasPlans) {
      const typeSeg = el(
        "div",
        "segmented",
        el("button", {
          className: `seg-btn${orderType === "balance" ? " is-active" : ""}`,
          type: "button",
          text: "按量余额充值",
          onClick: () => {
            orderType = "balance";
            renderOrderForm();
          },
        }),
        el("button", {
          className: `seg-btn${orderType === "subscription" ? " is-active" : ""}`,
          type: "button",
          text: "购买订阅套餐",
          onClick: () => {
            orderType = "subscription";
            renderOrderForm();
          },
        }),
      );
      orderFormBox.append(
        el(
          "div",
          "group-row",
          el(
            "div",
            "row-copy",
            el("span", { className: "row-title", text: "充值类型" }),
            el("span", { className: "row-desc", text: "可充值通用美元额度，或直接开通指定分组套餐。" }),
          ),
          typeSeg,
        ),
      );
    }

    // 2. Amount or Plan Row
    const currency = checkoutInfo.baseCurrency || "CNY";
    const selectedMethod = desktopMethods.find((m) => m.type === selectedMethodType) || desktopMethods[0];
    const minAmt = selectedMethod?.minAmount ?? checkoutInfo.minAmount;
    const maxAmt = selectedMethod?.maxAmount ?? checkoutInfo.maxAmount;

    if (orderType === "balance") {
      const presetSeg = el(
        "div",
        "segmented",
        ...PRESET_AMOUNTS.map((amt) =>
          el("button", {
            className: `seg-btn tabular-nums${selectedPreset === amt ? " is-active" : ""}`,
            type: "button",
            text: amt,
            onClick: () => {
              selectedPreset = amt;
              customAmount = amt;
              renderOrderForm();
            },
          }),
        ),
        el("button", {
          className: `seg-btn${selectedPreset === "custom" ? " is-active" : ""}`,
          type: "button",
          text: "自定义",
          onClick: () => {
            selectedPreset = "custom";
            renderOrderForm();
          },
        }),
      );

      const amountInput = el("input", {
        className: "input-text input-w-sm tabular-nums",
        type: "number",
        min: minAmt ?? 1,
        max: maxAmt ?? undefined,
        step: "0.01",
        value: customAmount,
        placeholder: currency,
        onInput: (e) => {
          customAmount = e.target.value;
          selectedPreset = PRESET_AMOUNTS.includes(customAmount.trim()) ? customAmount.trim() : "custom";
        },
      });

      const rangeParts = [`币种：${currency}`];
      if (minAmt !== null && minAmt !== undefined) rangeParts.push(`最低 ${minAmt}`);
      if (maxAmt !== null && maxAmt !== undefined) rangeParts.push(`单笔上限 ${maxAmt}`);

      orderFormBox.append(
        el(
          "div",
          "group-row",
          el(
            "div",
            "row-copy",
            el("span", { className: "row-title", text: "充值金额" }),
            el("span", { className: "row-desc tabular-nums", text: rangeParts.join(" · ") }),
          ),
          el("div", "row-controls", presetSeg, amountInput),
        ),
      );
    } else if (hasPlans) {
      const currentPlan = checkoutInfo.plans.find((p) => p.id === selectedPlanId) || checkoutInfo.plans[0];
      const planSelect = el(
        "select",
        {
          className: "select-input",
          onChange: (e) => {
            selectedPlanId = Number(e.target.value);
            renderOrderForm();
          },
        },
        ...checkoutInfo.plans.map((plan) => {
          const priceLabel =
            plan.priceCny !== null
              ? `¥${plan.priceCny}`
              : plan.price !== null
                ? formatCurrencyValue(plan.price, plan.currency || currency)
                : "";
          const option = el("option", {
            value: String(plan.id),
            text: `${plan.name}${priceLabel ? ` (${priceLabel})` : ""}`,
          });
          if (plan.id === selectedPlanId) option.selected = true;
          return option;
        }),
      );
      orderFormBox.append(
        el(
          "div",
          "group-row",
          el(
            "div",
            "row-copy",
            el("span", { className: "row-title", text: "选择订阅套餐" }),
            el("span", {
              className: "row-desc",
              text: currentPlan?.description || (currentPlan?.validityDays ? `有效期 ${currentPlan.validityDays} 天` : "开通后立即激活对应分组权益。"),
            }),
          ),
          planSelect,
        ),
      );
    }

    // 3. Payment Method Row
    const methodControl =
      desktopMethods.length <= 4
        ? el(
            "div",
            "segmented",
            ...desktopMethods.map((m) =>
              el("button", {
                className: `seg-btn${m.type === selectedMethodType ? " is-active" : ""}`,
                type: "button",
                text: m.name,
                onClick: () => {
                  selectedMethodType = m.type;
                  renderOrderForm();
                },
              }),
            ),
          )
        : el(
            "select",
            {
              className: "select-input",
              onChange: (e) => {
                selectedMethodType = e.target.value;
                renderOrderForm();
              },
            },
            ...desktopMethods.map((m) => {
              const opt = el("option", { value: m.type, text: m.name });
              if (m.type === selectedMethodType) opt.selected = true;
              return opt;
            }),
          );

    const feeRate = selectedMethod?.feeRate ?? checkoutInfo.methodFees?.[selectedMethodType] ?? checkoutInfo.rechargeFeeRate ?? 0;
    const feeDesc = feeRate > 0 ? `通道手续费率 ${(feeRate * 100).toFixed(2)}%` : "支持直接扫码或隔离收银台窗口付款。";

    orderFormBox.append(
      el(
        "div",
        "group-row",
        el(
          "div",
          "row-copy",
          el("span", { className: "row-title", text: "支付通道" }),
          el("span", { className: "row-desc tabular-nums", text: feeDesc }),
        ),
        methodControl,
      ),
    );

    // 4. Submit Action Row (Single primary CTA in this block)
    const createBtn = el("button", {
      className: "btn-primary",
      type: "button",
      text: "立即创建支付订单",
      onClick: async () => {
        createBtn.disabled = true;
        createBtn.textContent = "正在创建订单…";
        try {
          const payload =
            orderType === "subscription"
              ? { orderType: "subscription", planId: selectedPlanId, paymentType: selectedMethodType }
              : { orderType: "balance", amount: customAmount.trim(), currency, paymentType: selectedMethodType };
          const res = await api.createRechargeOrder(payload);
          if (!res?.ok || !res.order) {
            showToast({ heading: "下单未完成", message: res?.error || "请检查金额或稍后重试。", tone: "error" });
            return;
          }
          activeOrder = res.order;
          renderActiveOrder();
          if (activeOrder.status === "PENDING") {
            startOrderPolling(activeOrder.orderId);
            if (!activeOrder.qrCode && activeOrder.hasPaymentWindow) {
              void api.openPaymentWindow(activeOrder.orderId);
            }
          }
        } finally {
          createBtn.disabled = false;
          createBtn.textContent = "立即创建支付订单";
        }
      },
    });

    orderFormBox.append(
      el(
        "div",
        "group-row",
        el(
          "div",
          "row-copy",
          el("span", {
            className: "row-desc",
            text: checkoutInfo.helpText || "订单创建后将每 3 秒自动同步支付结果，支付成功即刻刷新余额。",
          }),
        ),
        createBtn,
      ),
    );
  }

  function renderActiveOrder() {
    if (!activeOrder) {
      activeOrderBox.hidden = true;
      activeOrderBox.replaceChildren();
      return;
    }
    activeOrderBox.hidden = false;
    const st = formatOrderStatus(activeOrder.status);
    const isPending = activeOrder.status === "PENDING";
    activeOrderBox.className = isPending ? "group-box group-box-tint" : "group-box";

    const payableLabel = formatCurrencyValue(
      activeOrder.payAmount ?? activeOrder.amount,
      activeOrder.currency,
    );

    const headerActions = el("div", "row-controls");
    if (isPending && activeOrder.outTradeNo) {
      const verifyBtn = el("button", {
        className: "btn-secondary btn-sm",
        type: "button",
        text: "我已支付，立即核验",
        onClick: async () => {
          verifyBtn.disabled = true;
          verifyBtn.textContent = "正在核验…";
          try {
            const res = await api.verifyRechargeOrder(activeOrder.outTradeNo);
            if (!res?.ok) {
              showToast({ message: res?.error || "暂未收到支付完成回执，请稍候再试。", tone: "error" });
              return;
            }
            if (res.order) {
              activeOrder = { ...activeOrder, ...res.order, qrCode: res.order.qrCode ?? activeOrder.qrCode };
              renderActiveOrder();
              if (activeOrder.status === "COMPLETED") {
                stopOrderPolling();
                showToast({ heading: "支付核验通过", message: "账户额度已同步更新。", tone: "success" });
              } else {
                showToast({ message: `当前订单状态：${formatOrderStatus(activeOrder.status).text}` });
              }
            }
          } finally {
            verifyBtn.disabled = false;
            verifyBtn.textContent = "我已支付，立即核验";
          }
        },
      });
      headerActions.append(verifyBtn);
    }

    if (isPending) {
      const cancelBtn = el("button", {
        className: "btn-ghost btn-sm",
        type: "button",
        text: "取消订单",
        onClick: async () => {
          cancelBtn.disabled = true;
          const res = await api.cancelRechargeOrder(activeOrder.orderId);
          stopOrderPolling();
          if (res?.ok) {
            activeOrder = { ...activeOrder, status: res.alreadyPaid ? "COMPLETED" : "CANCELLED" };
            renderActiveOrder();
            showToast({ message: res.message || "订单已取消。" });
          } else {
            cancelBtn.disabled = false;
            showToast({ message: res?.error || "取消订单失败。", tone: "error" });
          }
        },
      });
      headerActions.append(cancelBtn);
    } else {
      headerActions.append(
        el("button", {
          className: "btn-ghost btn-sm",
          type: "button",
          text: "关闭卡片",
          onClick: () => {
            stopOrderPolling();
            activeOrder = null;
            renderActiveOrder();
          },
        }),
      );
    }

    const rows = [
      el(
        "div",
        "group-row",
        el(
          "div",
          "row-copy",
          el(
            "div",
            "row-title-line",
            el("span", "status-indicator", el("span", `status-dot ${st.dotClass}`), el("span", { text: st.text })),
            el("span", { className: "row-title tabular-nums", text: `应付 ${payableLabel}` }),
          ),
          el("span", {
            className: "row-desc tabular-nums",
            text: `单号：${activeOrder.outTradeNo || activeOrder.orderId}${activeOrder.expiresAt ? ` · 截止 ${formatDateTime(activeOrder.expiresAt)}` : ""}`,
          }),
        ),
        headerActions,
      ),
    ];

    if (isPending) {
      let qrNode = null;
      if (typeof activeOrder.qrCode === "string" && activeOrder.qrCode) {
        if (/^data:image\//i.test(activeOrder.qrCode)) {
          qrNode = el("div", "qr-frame", el("img", { className: "recharge-qr-img", src: activeOrder.qrCode, alt: "支付二维码" }));
        } else {
          const svg = createQrSvgElement(activeOrder.qrCode, 168);
          if (svg) qrNode = el("div", "qr-frame", svg);
        }
      }

      const payButtons = el("div", "row-controls");
      if (activeOrder.hasPaymentWindow) {
        payButtons.append(
          el("button", {
            className: "btn-secondary",
            type: "button",
            text: "打开安全收银台窗口",
            onClick: async () => {
              const res = await api.openPaymentWindow(activeOrder.orderId);
              if (!res?.ok) showToast({ message: res?.error || "无法打开收银台窗口。", tone: "error" });
            },
          }),
        );
      }
      if (activeOrder.hasExternalPayment) {
        payButtons.append(
          el("button", {
            className: "btn-ghost",
            type: "button",
            text: "在系统浏览器中支付",
            onClick: async () => {
              const res = await api.openExternalPayment(activeOrder.orderId);
              if (!res?.ok) showToast({ message: res?.error || "无法打开外部支付链接。", tone: "error" });
            },
          }),
        );
      }

      rows.push(
        el(
          "div",
          "group-row",
          el(
            "div",
            "checkout-panel",
            qrNode,
            el(
              "div",
              "checkout-meta",
              el("span", {
                className: "row-title",
                text: qrNode ? "请使用对应支付 App 扫码付款" : "请在弹出的收银台窗口或浏览器中完成支付",
              }),
              el("span", {
                className: "row-desc",
                text: "付款完成后无需手动输入凭证，客户端会自动轮询并在入账后更新余额；若未及时刷新可点击右上角「我已支付，立即核验」。",
              }),
              payButtons,
            ),
          ),
        ),
      );
    }

    activeOrderBox.replaceChildren(...rows);
  }

  async function loadCheckoutInfo() {
    infoLoading = true;
    renderOrderForm();
    try {
      const res = await api.getRechargeInfo();
      if (!res?.ok) {
        rechargeSupported = false;
        checkoutInfo = null;
      } else {
        rechargeSupported = Boolean(res.supported);
        checkoutInfo = res.info ?? null;
      }
    } finally {
      infoLoading = false;
      renderOrderForm();
    }
  }

  async function loadHistory() {
    refreshHistoryBtn.disabled = true;
    try {
      const [ordersRes, redeemsRes] = await Promise.all([
        api.listRechargeOrders({ page: 1, pageSize: 10 }),
        api.listRedeemHistory({ page: 1, pageSize: 10 }),
      ]);

      // Render Orders Table
      const orders = ordersRes?.ok && Array.isArray(ordersRes.items) ? ordersRes.items : [];
      if (!orders.length) {
        ordersTableHolder.replaceChildren(
          el(
            "div",
            "empty-state",
            el("span", { className: "empty-title", text: "暂无充值订单记录" }),
            el("span", { className: "empty-desc", text: "在「在线充值」页签发起的余额与订阅订单将显示在这里。" }),
          ),
        );
      } else {
        ordersTableHolder.replaceChildren(
          el(
            "table",
            "data-table",
            el(
              "thead",
              null,
              el(
                "tr",
                null,
                el("th", { text: "交易单号" }),
                el("th", { text: "类型 / 金额" }),
                el("th", { text: "状态" }),
                el("th", { text: "创建时间" }),
                el("th", { text: "操作" }),
              ),
            ),
            el(
              "tbody",
              null,
              ...orders.map((item) => {
                const st = formatOrderStatus(item.status);
                return el(
                  "tr",
                  null,
                  el("td", { text: item.outTradeNo || item.orderId }),
                  el("td", {
                    text: `${item.orderType === "subscription" ? item.planName || "订阅套餐" : "余额充值"} · ${formatCurrencyValue(item.payAmount ?? item.amount, item.currency)}`,
                  }),
                  el(
                    "td",
                    null,
                    el("span", "status-indicator", el("span", `status-dot ${st.dotClass}`), el("span", { text: st.text })),
                  ),
                  el("td", { text: formatDateTime(item.createdAt) }),
                  el(
                    "td",
                    null,
                    item.status === "PENDING"
                      ? el("button", {
                          className: "btn-secondary btn-sm",
                          type: "button",
                          text: "查看 / 核验",
                          onClick: () => {
                            activeOrder = item;
                            switchTab("online");
                            renderActiveOrder();
                            startOrderPolling(item.orderId);
                          },
                        })
                      : el("span", { className: "section-meta", text: "—" }),
                  ),
                );
              }),
            ),
          ),
        );
      }

      // Render Redeem Records Table
      const redeems = redeemsRes?.ok && Array.isArray(redeemsRes.items) ? redeemsRes.items : [];
      if (!redeems.length) {
        redeemsTableHolder.replaceChildren(
          el(
            "div",
            "empty-state",
            el("span", { className: "empty-title", text: "暂无兑换核销记录" }),
            el("span", { className: "empty-desc", text: "核销成功的余额充值码与套餐激活码将显示在这里。" }),
          ),
        );
      } else {
        redeemsTableHolder.replaceChildren(
          el(
            "table",
            "data-table",
            el(
              "thead",
              null,
              el(
                "tr",
                null,
                el("th", { text: "兑换码 / 名称" }),
                el("th", { text: "类型" }),
                el("th", { text: "面值 / 权益" }),
                el("th", { text: "核销时间" }),
              ),
            ),
            el(
              "tbody",
              null,
              ...redeems.map((rec) =>
                el(
                  "tr",
                  null,
                  el("td", { text: rec.name || rec.code || "兑换卡密" }),
                  el("td", { text: rec.type === "subscription" ? "订阅套餐" : "账户余额" }),
                  el("td", {
                    text:
                      rec.type === "subscription"
                        ? `${rec.groupName || "套餐"}${rec.validityDays ? ` · ${rec.validityDays} 天` : ""}`
                        : typeof rec.value === "number"
                          ? `$${rec.value}`
                          : "—",
                  }),
                  el("td", { text: formatDateTime(rec.usedAt) }),
                ),
              ),
            ),
          ),
        );
      }
    } finally {
      refreshHistoryBtn.disabled = false;
    }
  }

  function updateUser(user) {
    balanceValueNode.textContent = formatUsdBalance(user?.balance ?? 0);
    const activeSubs = Array.isArray(user?.activeSubscriptions) ? user.activeSubscriptions : [];
    const parts = [];
    if (typeof user?.frozenBalance === "number" && user.frozenBalance > 0) {
      parts.push(`冻结中 ${formatUsdBalance(user.frozenBalance)}`);
    }
    if (activeSubs.length > 0) {
      const names = activeSubs.map((s) => s.planName || `套餐 #${s.planId}`).slice(0, 2).join("、");
      parts.push(`生效订阅 ${activeSubs.length} 项（${names}）`);
    }
    subInfoNode.textContent = parts.length > 0 ? parts.join(" · ") : "充值或核销兑换码后自动刷新账户可用额度。";
  }

  return {
    activate(subTab = "online") {
      updateUser(getAuthUser?.());
      switchTab(subTab);
    },
    updateUser,
    teardown() {
      stopOrderPolling();
      activeOrder = null;
      checkoutInfo = null;
      renderActiveOrder();
    },
  };
}
