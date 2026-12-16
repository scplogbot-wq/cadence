import { useEffect, useRef, useState } from "react";

export type PresenceState = "open" | "closing";

export interface PresenceResult {
  mounted: boolean;
  state: PresenceState;
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

/**
 * Interruptible enter/exit presence hook for modals, popovers, and drawers.
 * Keeps the element mounted with `state === "closing"` during the CSS exit window,
 * unmounts immediately under `prefers-reduced-motion: reduce`, cancels pending exit
 * timers cleanly on rapid re-open, and cleans up on unmount.
 */
export function usePresence(open: boolean, exitMs = 160): PresenceResult {
  const [mounted, setMounted] = useState(open);
  const timerRef = useRef<number | null>(null);

  const reduced = !open && (exitMs <= 0 || prefersReducedMotion());

  useEffect(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }

    if (open) {
      setMounted(true);
      return;
    }

    if (!mounted) return;

    if (exitMs <= 0 || prefersReducedMotion()) {
      setMounted(false);
      return;
    }

    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setMounted(false);
    }, exitMs);

    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [open, exitMs, mounted]);

  const effectiveMounted = open || (mounted && !reduced);
  return {
    mounted: effectiveMounted,
    state: open ? "open" : "closing",
  };
}
