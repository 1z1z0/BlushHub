import { currencyMaxFractionDigits, isDesktopSupportedPaymentType } from "./recharge.mjs";

// Keep decimal inputs as positive fractions through both sides of the FX pivot.
// Round once to settlement units, then round the percentage fee upwards.
function decimal(value) {
  if (!Number.isFinite(value) || value <= 0) return [0n, 1n];
  const [mantissa, exponent = "0"] = String(value).split("e");
  const [whole, fraction = ""] = mantissa.split(".");
  const scale = fraction.length - Number(exponent);
  const digits = BigInt(whole + fraction);
  return scale < 0 ? [digits * 10n ** BigInt(-scale), 1n] : [digits, 10n ** BigInt(scale)];
}

function rounded(n, d) {
  return (n + d / 2n) / d;
}

export function paymentOptions(catalog, product, price = product.price) {
  const base = catalog.base_currency || "CNY";
  const from = product.currency || base;
  const rates = new Map(Object.entries(catalog.exchange_rates ?? {}).map(([key, rate]) =>
    [key.trim().toUpperCase(), Number(rate)]));
  rates.set(base, 1);
  const [p, q] = decimal(price);
  return Object.entries(catalog.methods ?? {}).map(([type, method]) => {
    const currency = method.currency || base;
    const scale = 10n ** BigInt(currencyMaxFractionDigits(currency));
    const [a, b] = decimal(from === currency ? 1 : rates.get(from));
    const [c, d] = decimal(from === currency ? 1 : rates.get(currency));
    const principal = c ? rounded(p * a * d * scale, q * b * c) : 0n;
    const [fixed, divisor] = decimal(method.fee_fixed);
    const [percent, denominator] = decimal(method.fee_rate);
    const fee = rounded(fixed * scale, divisor) + (principal * percent + denominator * 100n - 1n) / (denominator * 100n);
    const total = Number(principal + fee) / Number(scale);
    const daily = Number.isFinite(method.daily_remaining) ? method.daily_remaining : method.daily_limit;
    const available = method.available !== false && principal > 0n && Number.isFinite(total) &&
      (!method.single_min || total >= method.single_min) && (!method.single_max || total <= method.single_max) &&
      (!method.daily_limit || total <= daily);
    const displayName = typeof method.display_name === "string" ? method.display_name.trim() : "";
    return {
      type, currency, available, total,
      ...(displayName ? { displayName } : {}),
      rate: c ? Number(rounded(a * d * 100000000n, b * c)) / 1e8 : 0,
      fee: Number(fee) / Number(scale),
      webOnly: Boolean(method.billing_info_required) || !isDesktopSupportedPaymentType(type),
    };
  });
}
