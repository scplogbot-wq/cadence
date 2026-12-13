import { memo, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown } from "lucide-react";

function precisionFromStep(step: number): number {
  const s = String(step);
  const dot = s.indexOf(".");
  return dot === -1 ? 0 : s.length - dot - 1;
}

function snapToStep(raw: number, min: number, max: number, step: number): number {
  const clamped = Math.min(max, Math.max(min, raw));
  const snapped = Math.round((clamped - min) / step) * step + min;
  const bounded = Math.min(max, Math.max(min, snapped));
  const prec = precisionFromStep(step);
  return prec > 0 ? Number(bounded.toFixed(prec)) : Math.round(bounded);
}

export interface CadenceSliderProps {
  value: number;
  min: number;
  max: number;
  step?: number;
  defaultValue?: number;
  disabled?: boolean;
  ariaLabel: string;
  onChange: (next: number) => void;
  formatValue?: (val: number) => string;
}

export const CadenceSlider = memo(function CadenceSlider({
  value,
  min,
  max,
  step = 1,
  defaultValue,
  disabled = false,
  ariaLabel,
  onChange,
  formatValue,
}: CadenceSliderProps) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef(false);
  const [dragging, setDragging] = useState(false);

  const range = Math.max(1e-6, max - min);
  const clamped = Math.min(max, Math.max(min, value));
  const pct = (clamped - min) / range;

  const commitFromClientX = useCallback(
    (clientX: number) => {
      const el = trackRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return;
      const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
      const next = snapToStep(min + ratio * range, min, max, step);
      if (next !== value) onChange(next);
    },
    [max, min, onChange, range, step, value],
  );

  return (
    <div
      ref={trackRef}
      role="slider"
      tabIndex={disabled ? -1 : 0}
      aria-label={ariaLabel}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={clamped}
      aria-valuetext={formatValue ? formatValue(clamped) : undefined}
      aria-disabled={disabled || undefined}
      className={`cadence-slider ${dragging ? "cadence-slider--dragging" : ""} ${disabled ? "cadence-slider--disabled" : ""}`}
      title={defaultValue !== undefined ? "Drag to adjust · Double-click to reset" : undefined}
      onDoubleClick={() => {
        if (!disabled && defaultValue !== undefined) {
          onChange(snapToStep(defaultValue, min, max, step));
        }
      }}
      onPointerDown={(e) => {
        if (disabled || !trackRef.current) return;
        draggingRef.current = true;
        setDragging(true);
        trackRef.current.setPointerCapture(e.pointerId);
        commitFromClientX(e.clientX);
      }}
      onPointerMove={(e) => {
        if (!draggingRef.current || disabled) return;
        commitFromClientX(e.clientX);
      }}
      onPointerUp={(e) => {
        if (!draggingRef.current) return;
        draggingRef.current = false;
        setDragging(false);
        if (trackRef.current?.hasPointerCapture(e.pointerId)) {
          trackRef.current.releasePointerCapture(e.pointerId);
        }
      }}
      onPointerCancel={(e) => {
        draggingRef.current = false;
        setDragging(false);
        if (trackRef.current?.hasPointerCapture(e.pointerId)) {
          trackRef.current.releasePointerCapture(e.pointerId);
        }
      }}
      onKeyDown={(e) => {
        if (disabled) return;
        let next: number | null = null;
        if (e.key === "ArrowRight" || e.key === "ArrowUp") next = value + step;
        else if (e.key === "ArrowLeft" || e.key === "ArrowDown") next = value - step;
        else if (e.key === "PageUp") next = value + step * 5;
        else if (e.key === "PageDown") next = value - step * 5;
        else if (e.key === "Home") next = min;
        else if (e.key === "End") next = max;
        if (next !== null) {
          e.preventDefault();
          e.stopPropagation();
          onChange(snapToStep(next, min, max, step));
        }
      }}
    >
      <div className="cadence-slider__rail">
        <div
          className="cadence-slider__fill"
          style={{ transform: `scaleX(${pct.toFixed(4)})` }}
        />
      </div>
      <div
        className="cadence-slider__thumb"
        style={{ left: `${(pct * 100).toFixed(2)}%` }}
      />
    </div>
  );
});

export interface CadenceSelectOption<T extends string = string> {
  value: T;
  label: string;
  hint?: string;
}

export interface CadenceSelectProps<T extends string = string> {
  value: T;
  options: ReadonlyArray<CadenceSelectOption<T>>;
  onChange: (next: T) => void;
  ariaLabel: string;
  variant?: "inline" | "field";
  align?: "left" | "right";
  className?: string;
}

export function CadenceSelect<T extends string = string>({
  value,
  options,
  onChange,
  ariaLabel,
  variant = "field",
  align = "left",
  className = "",
}: CadenceSelectProps<T>) {
  const [open, setOpen] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);
  const [menuPos, setMenuPos] = useState<{
    left: number;
    top: number;
    minWidth: number;
    upward: boolean;
  } | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const listboxId = useId();

  const selectedIndex = Math.max(
    0,
    options.findIndex((o) => o.value === value),
  );
  const current = options[selectedIndex] ?? options[0];

  const computePosition = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const minWidth = Math.max(rect.width, variant === "inline" ? 176 : 196);
    const estHeight = Math.min(280, options.length * 36 + 16);
    const spaceBelow = window.innerHeight - rect.bottom - 12;
    const upward = spaceBelow < estHeight && rect.top > estHeight + 12;
    let left = align === "right" ? rect.right - minWidth : rect.left;
    left = Math.max(10, Math.min(window.innerWidth - minWidth - 10, left));
    const top = upward ? Math.max(10, rect.top - estHeight - 6) : rect.bottom + 6;
    setMenuPos({ left, top, minWidth, upward });
  }, [align, options.length, variant]);

  useLayoutEffect(() => {
    if (!open) return;
    setActiveIdx(selectedIndex);
    computePosition();
  }, [open, selectedIndex, computePosition]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        setActiveIdx((i) => (i + 1) % options.length);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setActiveIdx((i) => (i - 1 + options.length) % options.length);
      } else if (e.key === "Home") {
        e.preventDefault();
        setActiveIdx(0);
      } else if (e.key === "End") {
        e.preventDefault();
        setActiveIdx(options.length - 1);
      } else if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        const picked = options[activeIdx];
        if (picked) {
          onChange(picked.value);
          setOpen(false);
          triggerRef.current?.focus();
        }
      }
    };
    const onViewportChange = (e: Event) => {
      if (menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target)) {
        return;
      }
      setOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onViewportChange);
    window.addEventListener("scroll", onViewportChange, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onViewportChange);
      window.removeEventListener("scroll", onViewportChange, true);
    };
  }, [open, options, activeIdx, onChange]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-controls={open ? listboxId : undefined}
        className={`cadence-select cadence-select--${variant} ${open ? "cadence-select--open" : ""} ${className}`.trim()}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(e) => {
          if (!open && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
            e.preventDefault();
            setOpen(true);
          }
        }}
      >
        <span className="cadence-select__label">{current?.label ?? ""}</span>
        <ChevronDown size={13} className="cadence-select__chevron" aria-hidden="true" />
      </button>

      {open &&
        menuPos &&
        createPortal(
          <div
            ref={menuRef}
            id={listboxId}
            role="listbox"
            aria-label={ariaLabel}
            className={`cadence-select-menu ${menuPos.upward ? "cadence-select-menu--up" : ""}`}
            style={{
              left: menuPos.left,
              top: menuPos.top,
              minWidth: menuPos.minWidth,
            }}
          >
            {options.map((opt, idx) => {
              const selected = opt.value === value;
              const focused = idx === activeIdx;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className={`cadence-select-option ${selected ? "cadence-select-option--selected" : ""} ${focused ? "cadence-select-option--focused" : ""}`}
                  onMouseEnter={() => setActiveIdx(idx)}
                  onClick={() => {
                    onChange(opt.value);
                    setOpen(false);
                    triggerRef.current?.focus();
                  }}
                >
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

export interface CadenceSwitchProps {
  checked: boolean;
  onChange: (next: boolean) => void;
  ariaLabel: string;
  size?: "sm" | "md";
  disabled?: boolean;
}

export const CadenceSwitch = memo(function CadenceSwitch({
  checked,
  onChange,
  ariaLabel,
  size = "sm",
  disabled = false,
}: CadenceSwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      className={`cadence-switch ${size === "sm" ? "cadence-switch--sm" : ""} ${checked ? "cadence-switch--on" : ""}`}
      onClick={() => onChange(!checked)}
    >
      <span className="cadence-switch__thumb" />
    </button>
  );
});
