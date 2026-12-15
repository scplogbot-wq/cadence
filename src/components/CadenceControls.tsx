import { memo, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown } from "lucide-react";

function snapToStep(raw: number, min: number, max: number, step: number): number {
  const clamped = Math.min(max, Math.max(min, Number.isFinite(raw) ? raw : min));
  if (!Number.isFinite(step) || step <= 0) return clamped;
  const bounded = Math.min(max, Math.max(min, Math.round((clamped - min) / step) * step + min));
  const dot = String(step).indexOf(".");
  const prec = dot === -1 ? 0 : String(step).length - dot - 1;
  return prec > 0 ? Number(bounded.toFixed(prec)) : Math.round(bounded);
}

export interface CadenceSliderProps {
  value: number; min: number; max: number; step?: number; defaultValue?: number;
  disabled?: boolean; ariaLabel: string; onChange: (next: number) => void; formatValue?: (val: number) => string;
}

export const CadenceSlider = memo(function CadenceSlider({
  value, min, max, step = 1, defaultValue, disabled = false, ariaLabel, onChange, formatValue,
}: CadenceSliderProps) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef(false);
  const [dragging, setDragging] = useState(false);
  const range = Math.max(1e-6, max - min);
  const clamped = Math.min(max, Math.max(min, value));
  const pct = (clamped - min) / range;

  const commit = useCallback((clientX: number) => {
    const r = trackRef.current?.getBoundingClientRect();
    if (!r || r.width <= 0) return;
    const next = snapToStep(min + Math.min(1, Math.max(0, (clientX - r.left) / r.width)) * range, min, max, step);
    if (next !== value) onChange(next);
  }, [max, min, onChange, range, step, value]);

  const endDrag = (pointerId: number) => {
    if (!draggingRef.current) return;
    draggingRef.current = false; setDragging(false);
    if (trackRef.current?.hasPointerCapture(pointerId)) trackRef.current.releasePointerCapture(pointerId);
  };

  return (
    <div
      ref={trackRef} role="slider" tabIndex={disabled ? -1 : 0} aria-label={ariaLabel}
      aria-valuemin={min} aria-valuemax={max} aria-valuenow={clamped}
      aria-valuetext={formatValue?.(clamped)} aria-disabled={disabled || undefined}
      className={`cadence-slider ${dragging ? "cadence-slider--dragging" : ""} ${disabled ? "cadence-slider--disabled" : ""}`}
      title={defaultValue !== undefined ? "Drag to adjust · Double-click to reset" : undefined}
      onDoubleClick={() => !disabled && defaultValue !== undefined && onChange(snapToStep(defaultValue, min, max, step))}
      onPointerDown={(e) => {
        if (disabled || !trackRef.current) return;
        draggingRef.current = true; setDragging(true);
        trackRef.current.setPointerCapture(e.pointerId); commit(e.clientX);
      }}
      onPointerMove={(e) => { if (draggingRef.current && !disabled) commit(e.clientX); }}
      onPointerUp={(e) => endDrag(e.pointerId)}
      onPointerCancel={(e) => endDrag(e.pointerId)}
      onKeyDown={(e) => {
        if (disabled) return;
        const delta = e.key === "ArrowRight" || e.key === "ArrowUp" ? value + step
          : e.key === "ArrowLeft" || e.key === "ArrowDown" ? value - step
          : e.key === "PageUp" ? value + step * 5 : e.key === "PageDown" ? value - step * 5
          : e.key === "Home" ? min : e.key === "End" ? max : null;
        if (delta !== null) { e.preventDefault(); e.stopPropagation(); onChange(snapToStep(delta, min, max, step)); }
      }}
    >
      <div className="cadence-slider__rail">
        <div className="cadence-slider__fill" style={{ transform: `scaleX(${pct.toFixed(4)})` }} />
      </div>
      <div className="cadence-slider__thumb" style={{ left: `${(pct * 100).toFixed(2)}%` }} />
    </div>
  );
});

export interface CadenceSelectOption<T extends string = string> { value: T; label: string; hint?: string; }
export interface CadenceSelectProps<T extends string = string> {
  value: T; options: ReadonlyArray<CadenceSelectOption<T>>; onChange: (next: T) => void;
  ariaLabel: string; variant?: "inline" | "field"; align?: "left" | "right"; className?: string;
}

export function CadenceSelect<T extends string = string>({
  value, options, onChange, ariaLabel, variant = "field", align = "left", className = "",
}: CadenceSelectProps<T>) {
  const [open, setOpen] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);
  const [pos, setPos] = useState<{ left: number; top: number; minWidth: number; upward: boolean } | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const listboxId = useId();
  const selectedIndex = Math.max(0, options.findIndex((o) => o.value === value));
  const current = options[selectedIndex] ?? options[0];

  const computePos = useCallback(() => {
    const r = triggerRef.current?.getBoundingClientRect();
    if (!r) return;
    const minWidth = Math.max(r.width, variant === "inline" ? 176 : 196);
    const hasHints = options.some((o) => Boolean(o.hint));
    const estH = Math.min(280, options.length * (hasHints ? 50 : 36) + 16);
    const upward = window.innerHeight - r.bottom - 12 < estH && r.top > estH + 12;
    const left = Math.max(10, Math.min(window.innerWidth - minWidth - 10, align === "right" ? r.right - minWidth : r.left));
    setPos({ left, top: upward ? Math.max(10, r.top - estH - 6) : r.bottom + 6, minWidth, upward });
  }, [align, options, variant]);

  useLayoutEffect(() => { if (open) { setActiveIdx(selectedIndex); computePos(); } }, [open, selectedIndex, computePos]);

  useEffect(() => {
    if (!open) return;
    (menuRef.current?.children[activeIdx] as HTMLElement | undefined)?.scrollIntoView({ block: "nearest" });
  }, [open, activeIdx]);

  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!triggerRef.current?.contains(t) && !menuRef.current?.contains(t)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setOpen(false); triggerRef.current?.focus(); }
      else if (e.key === "Tab") { setOpen(false); }
      else if (options.length === 0) return;
      else if (e.key === "ArrowDown") { e.preventDefault(); e.stopPropagation(); setActiveIdx((i) => (i + 1) % options.length); }
      else if (e.key === "ArrowUp") { e.preventDefault(); e.stopPropagation(); setActiveIdx((i) => (i - 1 + options.length) % options.length); }
      else if (e.key === "Home") { e.preventDefault(); e.stopPropagation(); setActiveIdx(0); }
      else if (e.key === "End") { e.preventDefault(); e.stopPropagation(); setActiveIdx(options.length - 1); }
      else if (e.key === "Enter" || e.key === " ") {
        e.preventDefault(); e.stopPropagation();
        const picked = options[activeIdx];
        if (picked) { onChange(picked.value); setOpen(false); triggerRef.current?.focus(); }
      }
    };
    const onViewport = (e: Event) => {
      if (!(menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target))) setOpen(false);
    };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", onViewport);
    window.addEventListener("scroll", onViewport, true);
    window.addEventListener("cadence-close-popovers", close);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", onViewport);
      window.removeEventListener("scroll", onViewport, true);
      window.removeEventListener("cadence-close-popovers", close);
    };
  }, [open, options, activeIdx, onChange]);

  return (
    <>
      <button ref={triggerRef} type="button" role="combobox" aria-label={ariaLabel} aria-expanded={open}
        aria-haspopup="listbox" aria-controls={open ? listboxId : undefined}
        aria-activedescendant={open && options[activeIdx] ? `${listboxId}-opt-${activeIdx}` : undefined}
        className={`cadence-select cadence-select--${variant} ${open ? "cadence-select--open" : ""} ${className}`.trim()}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(e) => {
          if (!open && (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === " ")) {
            e.preventDefault(); e.stopPropagation(); setOpen(true);
          }
        }}>
        <span className="cadence-select__label">{current?.label ?? ""}</span>
        <ChevronDown size={13} className="cadence-select__chevron" aria-hidden="true" />
      </button>
      {open && pos && createPortal(
        <div ref={menuRef} id={listboxId} role="listbox" aria-label={ariaLabel}
          className={`cadence-select-menu ${pos.upward ? "cadence-select-menu--up" : ""}`}
          style={{ left: pos.left, top: pos.top, minWidth: pos.minWidth, transformOrigin: `${pos.upward ? "bottom" : "top"} ${align}` }}>
          {options.map((opt, idx) => {
            const selected = opt.value === value;
            return (
              <button key={opt.value} id={`${listboxId}-opt-${idx}`} type="button" role="option" aria-selected={selected}
                className={`cadence-select-option ${selected ? "cadence-select-option--selected" : ""} ${idx === activeIdx ? "cadence-select-option--focused" : ""}`}
                onMouseEnter={() => setActiveIdx(idx)}
                onClick={() => { onChange(opt.value); setOpen(false); triggerRef.current?.focus(); }}>
                <span className="cadence-select-option__copy">
                  <span className="cadence-select-option__label">{opt.label}</span>
                  {opt.hint && <span className="cadence-select-option__hint">{opt.hint}</span>}
                </span>
                {selected && <Check size={13} className="cadence-select-option__check" aria-hidden="true" />}
              </button>
            );
          })}
        </div>,
        document.body,
      )}
    </>
  );
}

export interface CadenceSwitchProps { checked: boolean; onChange: (next: boolean) => void; ariaLabel: string; size?: "sm" | "md"; disabled?: boolean; }
export const CadenceSwitch = memo(function CadenceSwitch({ checked, onChange, ariaLabel, size = "sm", disabled = false }: CadenceSwitchProps) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={ariaLabel} disabled={disabled}
      className={`cadence-switch ${size === "sm" ? "cadence-switch--sm" : ""} ${checked ? "cadence-switch--on" : ""}`}
      onClick={() => onChange(!checked)}>
      <span className="cadence-switch__thumb" />
    </button>
  );
});
