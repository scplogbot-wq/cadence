import { useEffect, useMemo, useRef, useState } from "react";
import { Command, CornerDownLeft, Search, X } from "lucide-react";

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
      aria-modal="true"
      aria-label="Command Palette"
      className="modal-backdrop modal-backdrop--top"
      onClick={onClose}
    >
      <div
        className="glass-panel glass-panel--solid modal-dialog palette-dialog"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="palette-header">
          <Search size={16} className="palette-header__icon" aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            className="palette-input"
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
          />
          <span className="mono-num palette-shortcut">
            <Command size={11} aria-hidden="true" /> Ctrl+P
          </span>
          <button
            type="button"
            className="icon-circle icon-circle--xs"
            onClick={onClose}
            aria-label="Close command palette"
          >
            <X size={14} />
          </button>
        </div>

        <div ref={listRef} className="palette-list">
          {filtered.length === 0 ? (
            <div className="palette-empty">
              No matching commands for &ldquo;{query}&rdquo;
            </div>
          ) : (
            filtered.map((item, idx) => {
              const active = idx === selected;
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`palette-item ${active ? "palette-item--active" : ""}`}
                  onMouseEnter={() => setSelected(idx)}
                  onClick={() => execute(item)}
                >
                  <div className="palette-item__copy">
                    <div className="palette-item__label">{item.label}</div>
                    {item.hint && <div className="palette-item__hint">{item.hint}</div>}
                  </div>
                  <div className="palette-item__meta">
                    <span className="provider-pill">{item.category}</span>
                    {active && <CornerDownLeft size={13} className="palette-item__enter" aria-hidden="true" />}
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
