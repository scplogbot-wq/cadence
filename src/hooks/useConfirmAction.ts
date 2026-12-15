import { useCallback, useEffect, useRef, useState } from "react";

/** Two-step inline confirmation keyed by arbitrary id (auto-resets after timeoutMs). */
export function useConfirmAction(timeoutMs = 3000) {
  const [armedKey, setArmedKey] = useState<string | null>(null);
  const timerRef = useRef<number | null>(null);

  const clear = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setArmedKey(null);
  }, []);

  useEffect(() => clear, [clear]);

  const confirm = useCallback((key: string, action: () => void) => {
    if (armedKey === key) {
      clear();
      action();
      return;
    }
    clear();
    setArmedKey(key);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setArmedKey(null);
    }, timeoutMs);
  }, [armedKey, clear, timeoutMs]);

  return { armedKey, confirm, clear };
}
