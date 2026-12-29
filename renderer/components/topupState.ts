import type { TopupOrder, TopupPreview, TopupProduct, TopupSms, TopupStatus } from "../types/blushHub.js";

export const pollInterval = 3000;
type ProductKind = Pick<TopupProduct, "product_kind" | "upstream_provider">;

export function isSms(item?: ProductKind) {
  const kind = item?.product_kind?.trim().toLowerCase();
  if (kind === "sms" || kind === "topup") return kind === "sms";
  return item?.upstream_provider?.trim().toLowerCase() === "fivesim";
}

export function isSmsOrder(order: TopupOrder, products: TopupProduct[]) {
  // The order snapshot takes precedence over a catalog that may have changed since purchase.
  if (order.product_kind?.trim() || order.upstream_provider?.trim()) return isSms(order);
  return isSms(products.find(p => p.id === order.product_id));
}

export const isSmsPreview = (preview?: TopupPreview) => !!preview?.sms || isSms(preview);

const VENDOR_BRAND_RE =
  /(?:https?:\/\/)?(?:[a-z0-9-]+\.)*(?:zovocard\.com|5sim\.net)(?:\/[^\s,;}"'）)]*)?|\b(?:zovocard|5sim|fivesim)\b/gi;

export function sanitizePublicTopupText(text?: string | null): string {
  if (typeof text !== "string" || !text) return "";
  return text
    .replace(VENDOR_BRAND_RE, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/（\s+/g, "（")
    .replace(/\s+）/g, "）")
    .replace(/\(\s+/g, "(")
    .replace(/\s+\)/g, ")")
    .replace(/（\s*）|\(\s*\)/g, "")
    .replace(/[ \t]+([：:，,。.;；])/g, "$1")
    .split("\n")
    .map(line => line.trim())
    .join("\n")
    .trim();
}

const CONFIRMED_PRECHECK_ERRORS = new Set([
  "TOPUP_PAUSED",
  "PAYMENT_GATEWAY_ERROR",
  "NO_AVAILABLE_INSTANCE",
  "TOPUP_STOCK_UNAVAILABLE",
]);

export function isUnconfirmedPurchase({ status, code }: { status?: number; code: string }) {
  if (CONFIRMED_PRECHECK_ERRORS.has(code)) return false;
  return !status || status >= 500 || code === "PAYMENT_CREATE_UNCONFIRMED";
}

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
