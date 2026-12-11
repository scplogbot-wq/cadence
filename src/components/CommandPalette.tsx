import { useEffect, useMemo, useRef, useState } from "react";
import { Command, CornerDownLeft, Search, X } from "lucide-react";
import { IS_ANDROID } from "../utils/platform";

export interface PaletteAction {
  id: string;
  label: string;
  category: string;
  hint?: string;
  run: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  actions: PaletteAction[];
}

export function CommandPalette({ open, onClose, actions }: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setSelected(0);
    const id = window.setTimeout(() => inputRef.current?.focus(), 10);
    return () => window.clearTimeout(id);
  }, [open]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return actions.slice(0, 24);
    const terms = q.split(/\s+/);
    return actions
      .filter((a) => {
        const hay = `${a.label} ${a.category} ${a.hint ?? ""}`.toLowerCase();
        return terms.every((t) => hay.includes(t));
      })
      .slice(0, 28);
  }, [actions, query]);

  useEffect(() => {
    setSelected(0);
  }, [query]);

  useEffect(() => {
    if (!open || !listRef.current) return;
    const item = listRef.current.children[selected] as HTMLElement | undefined;
    item?.scrollIntoView({ block: "nearest" });
  }, [open, selected, filtered.length]);

  if (!open) return null;

  const execute = (action: PaletteAction | undefined) => {
    if (!action) return;
    onClose();
    action.run();
  };

  return (
    <div
      role="dialog"
      aria-label="Command Palette"
      onClick={onClose}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 35,
        background: "var(--scrim)",
        display: "flex",
        alignItems: "flex-start",
        justifyContent: "center",
        paddingTop: "calc(max(16px, 8dvh) + var(--safe-top))",
        paddingInline: 16,
      }}
    >
      <div
        className="glass-panel glass-panel--solid"
        onClick={(e) => e.stopPropagation()}
        style={{
          width: "min(600px, 94vw)",
          maxHeight: "72vh",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 10,
            padding: "14px 16px",
            borderBottom: "1px solid var(--border-soft)",
          }}
        >
          <Search size={16} style={{ color: "var(--accent)", flexShrink: 0 }} />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                if (filtered.length > 0) {
                  setSelected((i) => Math.min(filtered.length - 1, i + 1));
                }
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setSelected((i) => Math.max(0, i - 1));
              } else if (e.key === "Enter") {
                e.preventDefault();
                execute(filtered[selected]);
              } else if (e.key === "Escape") {
                e.preventDefault();
                onClose();
              }
            }}
            placeholder="Jump to theme, shader, sleep timer, tempo, or view..."
            aria-label="Command palette search"
            style={{
              flex: 1,
              background: "transparent",
              border: 0,
              outline: "none",
              color: "var(--ink)",
              fontSize: 14,
              fontWeight: 600,
            }}
          />
          {!IS_ANDROID && (
            <span
              className="mono-num"
              style={{
                fontSize: 11,
                color: "var(--ink-muted)",
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
              }}
            >
              <Command size={11} /> Ctrl+P
            </span>
          )}
          <button
            type="button"
            className="icon-circle"
            onClick={onClose}
            aria-label="Close command palette"
            style={{ width: 28, height: 28 }}
          >
            <X size={14} />
          </button>
        </div>

        <div ref={listRef} style={{ overflowY: "auto", padding: 8, display: "flex", flexDirection: "column", gap: 3 }}>
          {filtered.length === 0 ? (
            <div style={{ padding: 22, textAlign: "center", color: "var(--ink-muted)", fontSize: 13 }}>
              No matching commands for &ldquo;{query}&rdquo;
            </div>
          ) : (
            filtered.map((item, idx) => {
              const active = idx === selected;
              return (
                <button
                  key={item.id}
                  type="button"
                  onMouseEnter={() => setSelected(idx)}
                  onClick={() => execute(item)}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 12,
                    width: "100%",
                    border: 0,
                    borderRadius: "var(--r-row)",
                    padding: "9px 12px",
                    textAlign: "left",
                    cursor: "pointer",
                    background: active ? "var(--surface-active)" : "transparent",
                    color: "var(--ink)",
                  }}
                >
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: 13.5, fontWeight: 600 }}>{item.label}</div>
                    {item.hint && (
                      <div style={{ fontSize: 11.5, color: "var(--ink-muted)" }}>{item.hint}</div>
                    )}
                  </div>
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
                    <span className="provider-pill">{item.category}</span>
                    {active && <CornerDownLeft size={13} style={{ color: "var(--accent)" }} />}
                  </div>
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
