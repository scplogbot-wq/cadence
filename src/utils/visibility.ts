type VisListener = (hidden: boolean) => void;

const listeners = new Set<VisListener>();
let attached = false;

const onVisChange = () => {
  const hidden = typeof document !== "undefined" ? document.hidden : false;
  for (const fn of listeners) fn(hidden);
};

export function subscribeVisibility(fn: VisListener): () => void {
  listeners.add(fn);
  if (!attached && typeof document !== "undefined") {
    attached = true;
    document.addEventListener("visibilitychange", onVisChange);
  }
  return () => {
    listeners.delete(fn);
    if (listeners.size === 0 && attached && typeof document !== "undefined") {
      attached = false;
      document.removeEventListener("visibilitychange", onVisChange);
    }
  };
}
