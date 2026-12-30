import { X } from "lucide-react";
import type { ToastAction } from "../types/blushHub";
import s from "../App.module.css";

export interface ToastItem {
  id: number;
  heading?: string;
  message: string;
  tone: "info" | "success" | "error";
  action?: ToastAction;
}

export function ToastRegion({
  toasts,
  onDismiss,
  onPauseChange,
}: {
  toasts: readonly ToastItem[];
  onDismiss: (id: number) => void;
  onPauseChange: (paused: boolean) => void;
}) {
  return (
    <div
      className={s.toastRegion}
      role="region"
      aria-label="状态通知"
      aria-live="polite"
      onMouseEnter={() => onPauseChange(true)}
      onMouseLeave={() => onPauseChange(false)}
      onFocusCapture={() => onPauseChange(true)}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          onPauseChange(false);
        }
      }}
    >
      {toasts.map((toast) => (
        <div
          key={toast.id}
          className={s.toastCard}
          data-tone={toast.tone}
          role={toast.tone === "error" ? "alert" : "status"}
        >
          <div className={s.toastBody}>
            {toast.heading && <div className={s.toastHeading}>{toast.heading}</div>}
            <div className={s.toastMessage}>{toast.message}</div>
            {toast.action && (
              <div className={s.toastActions}>
                <button
                  type="button"
                  className={s.toastActionBtn}
                  onClick={() => {
                    const run = toast.action?.onClick;
                    onDismiss(toast.id);
                    run?.();
                  }}
                >
                  {toast.action.label}
                </button>
              </div>
            )}
          </div>
          <button
            type="button"
            className={s.toastClose}
            aria-label="关闭通知"
            onClick={() => onDismiss(toast.id)}
          >
            <X size={14} />
          </button>
        </div>
      ))}
    </div>
  );
}
