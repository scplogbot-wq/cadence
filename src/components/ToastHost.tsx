import { memo, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { AlertCircle, CheckCircle2, Info, X } from "lucide-react";
import { usePresence } from "../hooks/usePresence";
import { subscribeVisibility } from "../utils/visibility";

export type ToastTone = "info" | "success" | "error";
export interface ToastItem { id: number; message: string; tone: ToastTone; durationMs: number; }

const ERR_HINTS = ["no playable stream", "failed", "timed out", "error", "interrupted", "expired", "unavailable"];
const OK_HINTS = ["saved", "created", "synced", "copied", "added", "updated", "restored"];
let currentToast: ToastItem | null = null, toastSeq = 0;
const listeners = new Set<() => void>(), emit = () => { for (const l of listeners) l(); };
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

export function showToast(message: string, toneOverride?: ToastTone): void {
  const low = message.toLowerCase();
  const tone: ToastTone = toneOverride ?? (ERR_HINTS.some((k) => low.includes(k)) ? "error" : OK_HINTS.some((k) => low.includes(k)) ? "success" : "info");
  currentToast = { id: ++toastSeq, message, tone, durationMs: tone === "error" ? 5600 : 3400 };
  emit();
}
export function dismissToast(): void { if (currentToast !== null) { currentToast = null; emit(); } }

export const ToastHost = memo(function ToastHost() {
  const toast = useSyncExternalStore(subscribe, () => currentToast, () => currentToast);
  const [rendered, setRendered] = useState<ToastItem | null>(toast);
  useEffect(() => { if (toast) setRendered(toast); }, [toast]);
  const { mounted, state } = usePresence(Boolean(toast), 220);
  const paused = useRef(false), rem = useRef(0), started = useRef(0), timer = useRef<number | null>(null);

  useEffect(() => {
    if (!toast) return;
    rem.current = toast.durationMs; paused.current = false;
    const clr = () => { if (timer.current !== null) { window.clearTimeout(timer.current); timer.current = null; } };
    const sched = () => { clr(); if (paused.current || document.hidden) return; started.current = performance.now(); timer.current = window.setTimeout(() => { timer.current = null; dismissToast(); }, Math.max(120, rem.current)); };
    const pause = () => { if (timer.current !== null) { rem.current = Math.max(400, rem.current - (performance.now() - started.current)); clr(); } };
    sched(); const unsub = subscribeVisibility((h) => (h ? pause() : sched()));
    return () => { clr(); unsub(); };
  }, [toast]);

  if (!mounted || !rendered) return null;
  const isError = rendered.tone === "error", Icon = isError ? AlertCircle : rendered.tone === "success" ? CheckCircle2 : Info;
  return (
    <div className={`toast-pill toast-pill--${rendered.tone}`} data-state={state} role={isError ? "alert" : "status"} aria-live={isError ? "assertive" : "polite"}
      onMouseEnter={() => { paused.current = true; if (timer.current !== null) { rem.current = Math.max(600, rem.current - (performance.now() - started.current)); window.clearTimeout(timer.current); timer.current = null; } }}
      onMouseLeave={() => { paused.current = false; if (toast && !document.hidden && timer.current === null) { started.current = performance.now(); timer.current = window.setTimeout(() => { timer.current = null; dismissToast(); }, Math.max(300, rem.current)); } }}>
      <Icon size={15} strokeWidth={2.2} className="toast-pill__icon" aria-hidden="true" />
      <span className="toast-pill__body">{rendered.message}</span>
      <button type="button" className="toast-pill__dismiss" onClick={dismissToast} aria-label="Dismiss notification"><X size={13} strokeWidth={2.2} aria-hidden="true" /></button>
    </div>
  );
});
