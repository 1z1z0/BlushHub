import type { TopupSms, TopupStatus } from "../types/blushHub.js";

export const pollInterval = 3000;
export const isSms = (item?: { upstream_provider?: string }) => item?.upstream_provider?.trim().toLowerCase() === "fivesim";
export const displayOrderStatus = (order: { status: string; card_status?: string }) =>
  order.status.startsWith("REFUND") ? order.status : order.card_status || order.status;

export function progress(status?: TopupStatus, sms?: TopupSms) {
  const stage = status?.upstream_order_stage || status?.stage;
  return {
    stage,
    captcha: status?.status === "PROCESSING" && stage === "native_captcha",
    retry: status?.status === "ISSUED" && status.can_retry,
    poll: sms
      ? sms.card_status === "RECONCILING" || ["WAITING_STOCK", "ACQUIRING", "PENDING_SMS", "RECEIVED", "RECONCILING"].includes(sms.session?.status ?? "")
      : ["REDEEMING", "PROCESSING", "RECONCILING"].includes(status?.status ?? ""),
  };
}

const labels = new Map(Object.entries({
  PENDING: "待付款", PAID: "已付款", ISSUING: "发卡中", COMPLETED: "已完成", FAILED: "失败",
  EXPIRED: "已过期", CANCELLED: "已取消", CANCELED: "已取消", REFUNDED: "已退款", REFUNDING: "退款中",
  REFUND_PENDING: "退款待确认", REFUND_LOCKED: "退款锁定", ISSUED: "待使用", REDEEMING: "核销中",
  PROCESSING: "处理中", REDEEMED: "已核销", RECONCILING: "对账中，请勿重复提交", EXHAUSTED: "次数已用尽",
  VOIDED: "已作废", WAITING_STOCK: "等待号码", ACQUIRING: "取号中", PENDING_SMS: "等待短信",
  RECEIVED: "已收到短信", FINISHED: "接码已结束", TIMEOUT: "超时", BANNED: "号码不可用",
  accepted: "已受理", funding: "准备付款", paying: "付款中", completed: "已完成", native_captcha: "等待验证",
}));

export const statusLabel = (value: string) => labels.get(value) ?? value;
