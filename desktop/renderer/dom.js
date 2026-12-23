/**
 * dom.js provides safe DOM element construction, lookup, SVG icon builders, and
 * lightweight formatting helpers shared across BlushHub's sandboxed renderer views.
 * Never uses innerHTML or unsafe HTML sinks.
 */

const SVG_NS = "http://www.w3.org/2000/svg";
const rateFormatter = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 4 });
const usdFormatter = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 4,
});

const DIRECT_PROPS = new Set([
  "className", "id", "type", "title", "value", "disabled", "hidden", "checked",
  "open", "tabIndex", "htmlFor", "placeholder", "maxLength", "rows", "name",
  "href", "target", "rel", "src", "width", "height", "alt", "decoding",
  "readOnly", "required", "min", "max", "step",
]);

export function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function el(tag, props, ...children) {
  const node = document.createElement(tag);
  if (typeof props === "string") {
    if (props) node.className = props;
  } else if (props) {
    for (const [key, val] of Object.entries(props)) {
      if (val === undefined || val === null || val === false) continue;
      if (key === "text") {
        node.textContent = String(val);
      } else if (key === "dataset") {
        for (const [dk, dv] of Object.entries(val)) {
          if (dv !== undefined && dv !== null) node.dataset[dk] = String(dv);
        }
      } else if (key === "style") {
        Object.assign(node.style, val);
      } else if (key.startsWith("on") && typeof val === "function") {
        node.addEventListener(key.slice(2).toLowerCase(), val);
      } else if (DIRECT_PROPS.has(key)) {
        node[key] = val;
      } else {
        node.setAttribute(key, val === true ? "" : String(val));
      }
    }
  }
  for (const child of children.flat()) {
    if (child !== undefined && child !== null && child !== false) node.append(child);
  }
  return node;
}

export function svgEl(tag, attrs, ...children) {
  const node = document.createElementNS(SVG_NS, tag);
  if (attrs) {
    for (const [key, val] of Object.entries(attrs)) {
      if (val === undefined || val === null || val === false) continue;
      if (key === "text") node.textContent = String(val);
      else if (key.startsWith("on") && typeof val === "function") {
        node.addEventListener(key.slice(2).toLowerCase(), val);
      } else {
        node.setAttribute(key, String(val));
      }
    }
  }
  for (const child of children.flat()) {
    if (child !== undefined && child !== null && child !== false) node.append(child);
  }
  return node;
}

export function byId(id) {
  return document.getElementById(id);
}

export function formatRate(rate) {
  return typeof rate === "number" && Number.isFinite(rate) ? `${rateFormatter.format(rate)}×` : "";
}

export function formatUsdBalance(amount) {
  if (typeof amount !== "number" || !Number.isFinite(amount)) return "$0.00";
  return `$${usdFormatter.format(amount)}`;
}

export function formatDateTime(iso) {
  if (!iso) return "—";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "—";
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(new Date(ts));
}

export function isImeComposing(event) {
  return Boolean(event?.isComposing || event?.keyCode === 229);
}

export const closeIconPath = "M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6";
export const checkIconPath = "M3.5 8.5 6.5 11.5 12.5 4.5";

export function makeSvgIcon(pathD, size = 14, { strokeWidth = 1.5, strokeLinejoin = "round" } = {}) {
  return svgEl(
    "svg",
    {
      class: "icon",
      viewBox: "0 0 16 16",
      width: size,
      height: size,
      fill: "none",
      stroke: "currentColor",
      "stroke-width": strokeWidth,
      "stroke-linecap": "round",
      "stroke-linejoin": strokeLinejoin || undefined,
      "aria-hidden": "true",
    },
    svgEl("path", { d: pathD }),
  );
}
