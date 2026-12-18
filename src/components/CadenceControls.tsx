import { memo, ReactNode, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown } from "lucide-react";
import { usePresence } from "../hooks/usePresence";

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
  const pointerIdRef = useRef<number | null>(null);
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
    if (!draggingRef.current || pointerIdRef.current !== pointerId) return;
    draggingRef.current = false;
    pointerIdRef.current = null;
    setDragging(false);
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
        if (disabled || !trackRef.current || pointerIdRef.current !== null) return;
        draggingRef.current = true;
        pointerIdRef.current = e.pointerId;
        setDragging(true);
        trackRef.current.setPointerCapture(e.pointerId); commit(e.clientX);
      }}
      onPointerMove={(e) => { if (draggingRef.current && pointerIdRef.current === e.pointerId && !disabled) commit(e.clientX); }}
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
  const pointerMovedRef = useRef(false);
  const listboxId = useId();
  const { mounted, state: presenceState } = usePresence(open, 160);
  const selectedIndex = Math.max(0, options.findIndex((o) => o.value === value));
  const current = options[selectedIndex] ?? options[0];

  useEffect(() => {
    if (options.length === 0) setActiveIdx(0);
    else setActiveIdx((prev) => Math.max(0, Math.min(prev, options.length - 1)));
  }, [options.length]);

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

  useLayoutEffect(() => {
    if (open) {
      pointerMovedRef.current = false;
      setActiveIdx(selectedIndex);
      computePos();
    }
  }, [open, selectedIndex, computePos]);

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
      else if (e.key === "ArrowDown") { pointerMovedRef.current = false; e.preventDefault(); e.stopPropagation(); setActiveIdx((i) => (i + 1) % options.length); }
      else if (e.key === "ArrowUp") { pointerMovedRef.current = false; e.preventDefault(); e.stopPropagation(); setActiveIdx((i) => (i - 1 + options.length) % options.length); }
      else if (e.key === "Home") { pointerMovedRef.current = false; e.preventDefault(); e.stopPropagation(); setActiveIdx(0); }
      else if (e.key === "End") { pointerMovedRef.current = false; e.preventDefault(); e.stopPropagation(); setActiveIdx(options.length - 1); }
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
      {mounted && pos && createPortal(
        <div ref={menuRef} id={listboxId} role="listbox" aria-label={ariaLabel}
          data-state={presenceState}
          onPointerMove={() => { pointerMovedRef.current = true; }}
          className={`cadence-select-menu ${pos.upward ? "cadence-select-menu--up" : ""}`}
          style={{ left: pos.left, top: pos.top, minWidth: pos.minWidth, transformOrigin: `${pos.upward ? "bottom" : "top"} ${align}` }}>
          {options.map((opt, idx) => {
            const selected = opt.value === value;
            return (
              <button key={opt.value} id={`${listboxId}-opt-${idx}`} type="button" role="option" aria-selected={selected}
                className={`cadence-select-option ${selected ? "cadence-select-option--selected" : ""} ${idx === activeIdx ? "cadence-select-option--focused" : ""}`}
                onMouseEnter={() => { if (pointerMovedRef.current) setActiveIdx(idx); }}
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

export interface SegmentedTabOption<T extends string = string> {
  value: T;
  label: string;
  badge?: number | string;
  icon?: ReactNode;
}

export interface CadenceSegmentedTabsProps<T extends string = string> {
  value: T;
  options: ReadonlyArray<SegmentedTabOption<T>>;
  onChange: (next: T) => void;
  ariaLabel: string;
  size?: "sm" | "md";
  className?: string;
}

export function CadenceSegmentedTabs<T extends string = string>({
  value,
  options,
  onChange,
  ariaLabel,
  size = "md",
  className = "",
}: CadenceSegmentedTabsProps<T>) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [pill, setPill] = useState<{ left: number; width: number; ready: boolean; animated: boolean }>({
    left: 0,
    width: 0,
    ready: false,
    animated: false,
  });
  const activeIndex = Math.max(0, options.findIndex((o) => o.value === value));
  const layoutKey = options.map((o) => `${o.value}:${o.label}:${o.badge ?? ""}`).join("|");

  const measure = useCallback(() => {
    const el = tabRefs.current[activeIndex];
    const list = listRef.current;
    if (!el || !list) return;
    setPill((prev) => ({
      left: el.offsetLeft,
      width: el.offsetWidth,
      ready: true,
      animated: prev.ready,
    }));
  }, [activeIndex]);

  useLayoutEffect(() => {
    measure();
  }, [measure, layoutKey]);

  useEffect(() => {
    const list = listRef.current;
    const activeBtn = tabRefs.current[activeIndex];
    if (!list || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(list);
    if (activeBtn) ro.observe(activeBtn);
    return () => ro.disconnect();
  }, [measure, activeIndex]);

  const handleKeyDown = (e: React.KeyboardEvent, idx: number) => {
    if (options.length === 0) return;
    let nextIdx = -1;
    if (e.key === "ArrowRight") nextIdx = (idx + 1) % options.length;
    else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + options.length) % options.length;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = options.length - 1;
    if (nextIdx >= 0) {
      e.preventDefault();
      e.stopPropagation();
      onChange(options[nextIdx].value);
      tabRefs.current[nextIdx]?.focus();
    }
  };

  return (
    <div
      ref={listRef}
      role="tablist"
      aria-label={ariaLabel}
      className={`cadence-seg cadence-seg--${size} ${className}`.trim()}
    >
      <span
        className={`cadence-seg__pill ${pill.ready ? "cadence-seg__pill--ready" : ""} ${pill.animated ? "cadence-seg__pill--animated" : ""}`.trim()}
        aria-hidden="true"
        style={{
          width: pill.width,
          transform: `translate3d(${pill.left}px, 0, 0)`,
        }}
      />
      {options.map((opt, idx) => {
        const selected = opt.value === value;
        return (
          <button
            key={opt.value}
            ref={(el) => { tabRefs.current[idx] = el; }}
            type="button"
            role="tab"
            aria-selected={selected}
            tabIndex={selected ? 0 : -1}
            className={`cadence-seg__tab ${selected ? "cadence-seg__tab--active" : ""}`}
            onClick={() => onChange(opt.value)}
            onKeyDown={(e) => handleKeyDown(e, idx)}
          >
            {opt.icon}
            <span>{opt.label}</span>
            {opt.badge !== undefined && opt.badge !== 0 && (
              <span className="cadence-seg__badge">{opt.badge}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}

export interface CadenceDisclosureProps {
  open: boolean;
  onToggle: (next: boolean) => void;
  title: ReactNode;
  subtitle?: ReactNode;
  className?: string;
  children: ReactNode;
}

export const CadenceDisclosure = memo(function CadenceDisclosure({
  open,
  onToggle,
  title,
  subtitle,
  className = "",
  children,
}: CadenceDisclosureProps) {
  const panelId = useId();
  return (
    <div className={`cadence-disclosure ${open ? "cadence-disclosure--open" : ""} ${className}`.trim()}>
      <button
        type="button"
        className="cadence-disclosure__trigger"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => onToggle(!open)}
      >
        <span className="cadence-disclosure__copy">
          <span className="cadence-disclosure__title">{title}</span>
          {subtitle && <span className="cadence-disclosure__sub">{subtitle}</span>}
        </span>
        <ChevronDown size={15} className="cadence-disclosure__chevron" aria-hidden="true" />
      </button>
      <div id={panelId} className="cadence-disclosure__body" aria-hidden={!open} inert={!open}>
        <div className="cadence-disclosure__inner">{children}</div>
      </div>
    </div>
  );
});
