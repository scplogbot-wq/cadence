import { useEffect, useId, useMemo, useRef, useState } from "react";
import { CornerDownLeft, Search, X } from "lucide-react";
import { useDialogFocus } from "../hooks/useDialogFocus";

export interface PaletteAction { id: string; label: string; category: string; hint?: string; run: () => void; }
interface CommandPaletteProps { open: boolean; onClose: () => void; actions: PaletteAction[]; }

export function CommandPalette({ open, onClose, actions }: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const pointerMovedRef = useRef(false);
  const listId = useId();

  useEffect(() => {
    if (!open) return;
    pointerMovedRef.current = false;
    setQuery(""); setSelected(0);
  }, [open]);

  useDialogFocus(open, dialogRef, inputRef);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return actions.slice(0, 24);
    const terms = q.split(/\s+/);
    return actions.filter((a) => {
      const hay = `${a.label} ${a.category} ${a.hint ?? ""}`.toLowerCase();
      return terms.every((t) => hay.includes(t));
    }).slice(0, 28);
  }, [actions, query]);

  useEffect(() => setSelected(0), [query]);
  useEffect(() => {
    setSelected((prev) => Math.min(prev, Math.max(0, filtered.length - 1)));
  }, [filtered.length]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onClose(); }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, onClose]);

  const safeSelected = Math.min(selected, Math.max(0, filtered.length - 1));
  useEffect(() => {
    if (open) (listRef.current?.children[safeSelected] as HTMLElement | undefined)?.scrollIntoView({ block: "nearest" });
  }, [open, safeSelected, filtered.length]);

  if (!open) return null;
  const execute = (a?: PaletteAction) => { if (a) { onClose(); a.run(); } };

  return (
    <div role="dialog" aria-modal="true" aria-label="Command Palette" className="modal-backdrop modal-backdrop--top modal-backdrop--instant" onClick={onClose}>
      <div ref={dialogRef} className="glass-panel glass-panel--solid modal-dialog palette-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="palette-header">
          <Search size={16} className="palette-header__icon" aria-hidden="true" />
          <input ref={inputRef} type="text" className="palette-input" value={query} onChange={(e) => setQuery(e.target.value)}
            role="combobox" aria-expanded={true} aria-autocomplete="list" aria-controls={listId}
            aria-activedescendant={filtered[safeSelected] ? `${listId}-opt-${safeSelected}` : undefined}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") { pointerMovedRef.current = false; e.preventDefault(); if (filtered.length) setSelected((i) => Math.min(filtered.length - 1, i + 1)); }
              else if (e.key === "ArrowUp") { pointerMovedRef.current = false; e.preventDefault(); setSelected((i) => Math.max(0, i - 1)); }
              else if (e.key === "Enter") { e.preventDefault(); execute(filtered[safeSelected]); }
              else if (e.key === "Escape") { e.preventDefault(); onClose(); }
            }}
            placeholder="Jump to theme, shader, sleep timer, tempo, or view..." aria-label="Command palette search" />
          <span className="mono-num palette-shortcut">Ctrl+P</span>
          <button type="button" className="icon-circle icon-circle--xs" onClick={onClose} aria-label="Close command palette"><X size={14} aria-hidden="true" /></button>
        </div>
        <div ref={listRef} id={listId} role="listbox" aria-label="Commands" className="palette-list" onPointerMove={() => { pointerMovedRef.current = true; }}>
          {filtered.length === 0 ? (
            <div className="palette-empty">No matching commands for &ldquo;{query}&rdquo;</div>
          ) : filtered.map((item, idx) => {
            const active = idx === safeSelected;
            return (
              <button key={item.id} id={`${listId}-opt-${idx}`} type="button" role="option" aria-selected={active}
                className={`palette-item ${active ? "palette-item--active" : ""}`}
                onMouseEnter={() => { if (pointerMovedRef.current) setSelected(idx); }} onClick={() => execute(item)}>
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
          })}
        </div>
      </div>
    </div>
  );
}
