import { memo, useEffect, useRef, useState } from "react";
import { AlertCircle, CheckCircle2, Info, X } from "lucide-react";
import { usePresence } from "../hooks/usePresence";

export type ToastTone = "info" | "success" | "error";

export interface ToastItem {
  id: number;
  message: string;
  tone: ToastTone;
  durationMs: number;
}

interface ToastHostProps {
  toast: ToastItem | null;
  onDismiss: () => void;
}

/**
 * Emil Kowalski Sonner-style top-edge toast:
 * - Symmetric enter/exit via usePresence (220ms exit, 260ms enter)
 * - Pauses auto-dismiss countdown while hovered or when document is hidden (Bug #127)
 */
export const ToastHost = memo(function ToastHost({ toast, onDismiss }: ToastHostProps) {
  const [rendered, setRendered] = useState<ToastItem | null>(toast);
  useEffect(() => {
    if (toast) setRendered(toast);
  }, [toast]);

  const { mounted, state } = usePresence(Boolean(toast), 220);
  const pausedRef = useRef(false);
  const remainingRef = useRef(0);
  const startedAtRef = useRef(0);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!toast) return;
    remainingRef.current = toast.durationMs;
    pausedRef.current = false;

    const clearTimer = () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
    const schedule = () => {
      clearTimer();
      if (pausedRef.current || document.hidden) return;
      startedAtRef.current = performance.now();
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        onDismiss();
      }, Math.max(120, remainingRef.current));
    };
    const pause = () => {
      if (timerRef.current !== null) {
        const elapsed = performance.now() - startedAtRef.current;
        remainingRef.current = Math.max(400, remainingRef.current - elapsed);
        clearTimer();
      }
    };
    const onVis = () => {
      if (document.hidden) pause();
      else schedule();
    };
    schedule();
    document.addEventListener("visibilitychange", onVis);
    return () => {
      clearTimer();
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [toast, onDismiss]);

  if (!mounted || !rendered) return null;

  const isError = rendered.tone === "error";
  const isSuccess = rendered.tone === "success";
  const Icon = isError ? AlertCircle : isSuccess ? CheckCircle2 : Info;

  return (
    <div
      className={`toast-pill toast-pill--${rendered.tone}`}
      data-state={state}
      role={isError ? "alert" : "status"}
      aria-live={isError ? "assertive" : "polite"}
      onMouseEnter={() => {
        pausedRef.current = true;
        if (timerRef.current !== null) {
          const elapsed = performance.now() - startedAtRef.current;
          remainingRef.current = Math.max(600, remainingRef.current - elapsed);
          window.clearTimeout(timerRef.current);
          timerRef.current = null;
        }
      }}
      onMouseLeave={() => {
        pausedRef.current = false;
        if (toast && !document.hidden && timerRef.current === null) {
          startedAtRef.current = performance.now();
          timerRef.current = window.setTimeout(() => {
            timerRef.current = null;
            onDismiss();
          }, Math.max(300, remainingRef.current));
        }
      }}
    >
      <Icon size={15} strokeWidth={2.2} className="toast-pill__icon" aria-hidden="true" />
      <span className="toast-pill__body">{rendered.message}</span>
      <button
        type="button"
        className="toast-pill__dismiss"
        onClick={onDismiss}
        aria-label="Dismiss notification"
      >
        <X size={13} strokeWidth={2.2} aria-hidden="true" />
      </button>
    </div>
  );
});
