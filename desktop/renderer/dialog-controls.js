/**
 * dialog-controls.js provides shared interactive UI primitives for confirmation
 * guards, clipboard copy feedback, keyboard-accessible segmented tabs, and
 * toast notifications.
 */
import { closeIconPath, el, isImeComposing, makeSvgIcon } from "./dom.js";

/**
 * createArmedButton binds a two-step confirmation guard for destructive actions
 * (such as account sign-out or settings reset) so one click arms the control
 * and a second click within `timeout` executes `onConfirm`.
 */
export function createArmedButton(
  button,
  {
    idleLabel,
    armedLabel,
    timeout = 3500,
    idleClass = "btn-secondary",
    armedClass = "btn-danger",
    onConfirm,
  },
) {
  if (!button) return { disarm() {}, isArmed: () => false };
  let armed = false;
  let timer;
  const resolveLabel = (label) => (typeof label === "function" ? label() : label);

  function disarm() {
    clearTimeout(timer);
    if (!armed) return;
    armed = false;
    button.classList.remove("is-armed");
    if (armedClass) button.classList.remove(armedClass);
    if (idleClass) button.classList.add(idleClass);
    const label = resolveLabel(idleLabel);
    if (label !== undefined) button.textContent = label;
  }

  button.addEventListener("click", (event) => {
    event.stopPropagation();
    if (!armed) {
      armed = true;
      button.classList.add("is-armed");
      if (idleClass) button.classList.remove(idleClass);
      if (armedClass) button.classList.add(armedClass);
      const label = resolveLabel(armedLabel);
      if (label !== undefined) button.textContent = label;
      clearTimeout(timer);
      timer = setTimeout(disarm, timeout);
      return;
    }
    disarm();
    onConfirm?.(event);
  });

  return { disarm, isArmed: () => armed };
}

/**
 * createToastController binds transient status notifications to `container`
 * with pointer-hover pause and clean manual dismissal.
 */
export function createToastController(container) {
  return function showToast({ heading, message, tone = "info", actionLabel, onAction, duration = 4500 }) {
    if (!container || !message) return () => {};
    let dismissed = false;
    let remaining = duration;
    let startedAt = Date.now();
    let timer;

    const dismiss = (callback) => {
      if (dismissed) return;
      dismissed = true;
      clearTimeout(timer);
      toast.classList.add("is-leaving");
      const cleanup = () => toast.remove();
      toast.addEventListener("transitionend", cleanup, { once: true });
      setTimeout(cleanup, 200);
      if (typeof callback === "function") callback();
    };

    const scheduleTimer = () => {
      clearTimeout(timer);
      startedAt = Date.now();
      timer = setTimeout(() => dismiss(), remaining);
    };

    const toast = el(
      "div",
      {
        className: `toast${tone ? ` toast-${tone}` : ""}`,
        role: "status",
        onPointerenter: () => {
          if (dismissed) return;
          clearTimeout(timer);
          remaining = Math.max(500, remaining - (Date.now() - startedAt));
        },
        onPointerleave: () => {
          if (!dismissed) scheduleTimer();
        },
      },
      el(
        "div",
        "toast-body",
        heading && el("strong", { className: "toast-heading", text: heading }),
        el("span", { className: "toast-message", text: message }),
      ),
      actionLabel &&
        typeof onAction === "function" &&
        el("button", {
          className: "btn-ghost toast-action",
          type: "button",
          text: actionLabel,
          onClick: () => dismiss(onAction),
        }),
      el(
        "button",
        {
          className: "toast-close",
          type: "button",
          "aria-label": "关闭通知",
          onClick: () => dismiss(),
        },
        makeSvgIcon(closeIconPath, 12),
      ),
    );

    container.append(toast);
    scheduleTimer();
    return () => dismiss();
  };
}

export async function writeClipboardText(text) {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Fallback below.
    }
  }
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.className = "sr-only-copy";
  textarea.setAttribute("readonly", "");
  document.body.appendChild(textarea);
  textarea.select();
  let copied = false;
  try {
    copied = Boolean(document.execCommand?.("copy"));
  } finally {
    textarea.remove();
  }
  if (!copied) throw new Error("Clipboard copy failed");
}

/**
 * bindSegmentedTabs wires click and IME-safe Left/Right arrow navigation for
 * segmented controls (`[role="tablist"]` with `[data-seg-value]` buttons).
 */
export function bindSegmentedControl(root, onSelect) {
  if (!root) return () => {};
  const buttons = [...root.querySelectorAll("[data-seg-value]")];

  function setActive(value, { focus = false, notify = false } = {}) {
    for (const btn of buttons) {
      const active = btn.dataset.segValue === String(value);
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", String(active));
      if (btn.getAttribute("role") === "tab") {
        btn.setAttribute("aria-selected", String(active));
        btn.tabIndex = active ? 0 : -1;
      }
      if (active && focus) btn.focus();
    }
    if (notify) onSelect?.(value);
  }

  for (const [idx, btn] of buttons.entries()) {
    btn.addEventListener("click", () => setActive(btn.dataset.segValue, { notify: true }));
    btn.addEventListener("keydown", (event) => {
      if (isImeComposing(event)) return;
      const next =
        event.key === "ArrowRight"
          ? (idx + 1) % buttons.length
          : event.key === "ArrowLeft"
            ? (idx - 1 + buttons.length) % buttons.length
            : -1;
      if (next === -1) return;
      event.preventDefault();
      setActive(buttons[next].dataset.segValue, { focus: true, notify: true });
    });
  }

  return setActive;
}
