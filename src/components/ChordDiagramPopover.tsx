import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Volume2, X } from "lucide-react";
import type { ChordBarre, ChordInstrument, ChordVoicing } from "../api/bridge";
import {
  getChordNoteNames, getPianoChordKeys, getUkuleleVoicing,
  parseChordSymbol, previewChordAudio, resolveGuitarVoicing,
} from "../chords/theory";

interface ChordDiagramPopoverProps {
  symbol: string; anchorRect: DOMRect; instrument: ChordInstrument; preferFlats: boolean;
  chartVoicings?: Record<string, ChordVoicing[]>; useChartVoicing: boolean;
  onChangeInstrument: (next: ChordInstrument) => void; onClose: () => void;
}

const INSTRUMENTS: Array<{ id: ChordInstrument; label: string }> = [
  { id: "guitar", label: "Guitar" }, { id: "piano", label: "Piano" }, { id: "ukulele", label: "Ukulele" },
];

const FretboardDiagramSvg = memo(function FretboardDiagramSvg({
  frets, fingers = [], barres = [], baseFretOverride = 0, labels, left, sx, padR, ariaLabel,
}: {
  frets: number[]; fingers?: number[]; barres?: ChordBarre[]; baseFretOverride?: number;
  labels: string[]; left: number; sx: number; padR: number; ariaLabel: string;
}) {
  const pos = frets.filter((f) => f > 0);
  const maxF = pos.length ? Math.max(...pos) : 3, minF = pos.length ? Math.min(...pos) : 1;
  const baseFret = baseFretOverride > 1 ? Math.min(baseFretOverride, minF) : maxF > 4 ? minF : 1;
  const spanFrets = pos.length ? maxF - baseFret + 1 : 4;
  const fretCount = Math.max(4, Math.min(6, spanFrets));
  const top = 22, sy = 20, span = (frets.length - 1) * sx, w = left + span + padR, h = top + fretCount * sy + 20;

  return (
    <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} role="img" aria-label={ariaLabel} className="chord-svg">
      {baseFret > 1 ? (
        <text x={5} y={top + sy * 0.72} fontSize={10.5} fontWeight={700} fill="var(--ink-muted)" fontFamily="var(--font-mono)">{baseFret}fr</text>
      ) : (
        <line x1={left - 1} y1={top} x2={left + span + 1} y2={top} stroke="var(--ink)" strokeWidth={3} strokeLinecap="round" />
      )}
      {Array.from({ length: fretCount + 1 }, (_, r) => (
        <line key={r} x1={left} y1={top + r * sy} x2={left + span} y2={top + r * sy} stroke="var(--ink-muted)" strokeOpacity={0.35} strokeWidth={1} />
      ))}
      {frets.map((_, s) => (
        <line key={`s-${s}`} x1={left + s * sx} y1={top} x2={left + s * sx} y2={top + fretCount * sy}
          stroke="var(--ink-muted)" strokeOpacity={0.48} strokeWidth={frets.length === 6 ? (s < 3 ? 1.25 : 0.95) : 1.1} />
      ))}
      {barres.map((b, bi) => {
        const rel = b.fret - baseFret + 1;
        if (rel < 1 || rel > fretCount) return null;
        const x1 = left + b.fromString * sx, x2 = left + b.toString * sx, cy = top + (rel - 0.5) * sy;
        const lo = Math.min(x1, x2);
        return <rect key={`b-${bi}`} x={lo - 6} y={cy - 6} width={Math.max(12, Math.abs(x2 - x1) + 12)} height={12} rx={6} fill="var(--accent)" fillOpacity={0.85} />;
      })}
      {frets.map((fret, s) => {
        const x = left + s * sx, rel = fret - baseFret + 1, finger = fingers[s] ?? 0;
        return (
          <g key={`d-${s}`}>
            {fret < 0 && <text x={x} y={top - 7} textAnchor="middle" fontSize={11} fontWeight={700} fill="var(--ink-muted)">×</text>}
            {fret === 0 && <circle cx={x} cy={top - 10} r={3.8} fill="none" stroke="var(--ink-muted)" strokeWidth={1.4} />}
            {fret > 0 && rel >= 1 && rel <= fretCount && (
              <>
                <circle cx={x} cy={top + (rel - 0.5) * sy} r={6.4} fill="var(--accent)" />
                {finger > 0 && <text x={x} y={top + (rel - 0.5) * sy + 3.2} textAnchor="middle" fontSize={8.5} fontWeight={800} fill="var(--accent-ink)" fontFamily="var(--font-mono)">{finger}</text>}
              </>
            )}
            <text x={x} y={top + fretCount * sy + 14} textAnchor="middle" fontSize={9.5} fontWeight={600} fill="var(--ink-muted)" fontFamily="var(--font-mono)">{labels[s]}</text>
          </g>
        );
      })}
    </svg>
  );
});

const PianoDiagramSvg = memo(function PianoDiagramSvg({ symbol }: { symbol: string }) {
  const active = new Set(getPianoChordKeys(symbol));
  const rootPc = parseChordSymbol(symbol)?.rootPc;
  const whites = [0, 2, 4, 5, 7, 9, 11];
  const blacks = [{ pc: 1, x: 17 }, { pc: 3, x: 41 }, { pc: 6, x: 89 }, { pc: 8, x: 113 }, { pc: 10, x: 137 }];
  return (
    <svg width={170} height={84} viewBox="0 0 170 84" role="img" aria-label="Piano chord keyboard diagram" className="chord-svg">
      {whites.map((pc, i) => (
        <g key={`w-${pc}`}>
          <rect x={1 + i * 24} y={2} width={22} height={78} rx={4}
            className={active.has(pc) ? undefined : "piano-key--white"}
            fill={active.has(pc) ? "var(--accent)" : undefined}
            fillOpacity={active.has(pc) ? (pc === rootPc ? 1 : 0.72) : 0.96} stroke="var(--border-soft)" strokeWidth={1} />
          {pc === rootPc && <circle cx={12 + i * 24} cy={67} r={3.5} fill="var(--accent-ink)" />}
        </g>
      ))}
      {blacks.map(({ pc, x }) => (
        <g key={`b-${pc}`}>
          <rect x={x} y={2} width={14} height={48} rx={3}
            className={active.has(pc) ? undefined : "piano-key--black"}
            fill={active.has(pc) ? "var(--accent)" : undefined} stroke="var(--border-soft)" strokeWidth={1} />
          {pc === rootPc && <circle cx={x + 7} cy={38} r={2.8} fill="var(--accent-ink)" />}
        </g>
      ))}
    </svg>
  );
});

export const ChordDiagramPopover = memo(function ChordDiagramPopover({
  symbol, anchorRect, instrument, preferFlats, chartVoicings, useChartVoicing, onChangeInstrument, onClose,
}: ChordDiagramPopoverProps) {
  const popRef = useRef<HTMLDivElement | null>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);
  const [pos, setPos] = useState({ left: anchorRect.left, top: anchorRect.bottom + 8, placedAbove: false, originX: 118 });

  useEffect(() => {
    prevFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const raf = window.requestAnimationFrame(() => {
      popRef.current?.querySelector<HTMLElement>("button:not([disabled])")?.focus({ preventScroll: true });
    });
    return () => {
      window.cancelAnimationFrame(raf);
      prevFocusRef.current?.focus({ preventScroll: true });
    };
  }, []);

  useLayoutEffect(() => {
    const popW = popRef.current?.offsetWidth || 236, popH = popRef.current?.offsetHeight || 228, pad = 12;
    const anchorCenterX = anchorRect.left + anchorRect.width * 0.5;
    const left = Math.max(pad, Math.min(window.innerWidth - popW - pad, anchorCenterX - popW * 0.5));
    const placedAbove = anchorRect.bottom + 8 + popH > window.innerHeight - pad && anchorRect.top - popH - 8 >= pad;
    const top = placedAbove
      ? anchorRect.top - popH - 8
      : Math.max(pad, Math.min(window.innerHeight - popH - pad, anchorRect.bottom + 8));
    const originX = Math.max(16, Math.min(popW - 16, Math.round(anchorCenterX - left)));
    setPos({ left, top, placedAbove, originX });
  }, [anchorRect, symbol, instrument]);

  useEffect(() => {
    const onDown = (e: PointerEvent) => { if (popRef.current && !popRef.current.contains(e.target as Node)) onClose(); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onClose(); } };
    const onUserScroll = (e: Event) => { if (!popRef.current?.contains(e.target as Node)) onClose(); };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", onClose);
    window.addEventListener("wheel", onUserScroll, { capture: true, passive: true });
    window.addEventListener("touchmove", onUserScroll, { capture: true, passive: true });
    window.addEventListener("scroll", onUserScroll, { capture: true, passive: true });
    window.addEventListener("cadence-close-popovers", onClose);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", onClose);
      window.removeEventListener("wheel", onUserScroll, true);
      window.removeEventListener("touchmove", onUserScroll, true);
      window.removeEventListener("scroll", onUserScroll, true);
      window.removeEventListener("cadence-close-popovers", onClose);
    };
  }, [onClose]);

  const notes = getChordNoteNames(symbol, preferFlats);
  const guitar = resolveGuitarVoicing(symbol, chartVoicings, useChartVoicing);
  const isNC = /^N\.?C\.?$/i.test(symbol.trim());

  const content = (
    <div ref={popRef} role="dialog" aria-label={`${symbol} chord diagram`} className="chord-popover"
      style={{ left: `${pos.left}px`, top: `${pos.top}px`, transformOrigin: `${pos.originX}px ${pos.placedAbove ? "100%" : "0%"}` }}
      onPointerDown={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()}>
      <div className="chord-popover__head">
        <div>
          <div className="chord-popover__title">{symbol}</div>
          <div className="chord-popover__notes mono-num">{isNC ? "No chord (tacet)" : notes.join(" · ")}</div>
        </div>
        <div className="chord-popover__head-actions">
          {!isNC && (
            <button type="button" className="chord-popover__icon-btn" onClick={() => previewChordAudio(symbol, instrument)}
              aria-label={`Play ${symbol} chord sound`} title="Hear chord"><Volume2 size={14} /></button>
          )}
          <button type="button" className="chord-popover__icon-btn" onClick={onClose} aria-label="Close chord diagram"><X size={14} /></button>
        </div>
      </div>
      {!isNC && (
        <>
          <div className="chord-popover__diagram">
            {instrument === "guitar" && (
              <FretboardDiagramSvg frets={guitar.frets} fingers={guitar.fingers} barres={guitar.barres}
                baseFretOverride={guitar.baseFret} labels={["E", "A", "D", "G", "B", "e"]} left={24} sx={20} padR={18}
                ariaLabel="Guitar chord fingering diagram" />
            )}
            {instrument === "piano" && <PianoDiagramSvg symbol={symbol} />}
            {instrument === "ukulele" && (
              <FretboardDiagramSvg frets={getUkuleleVoicing(symbol)} labels={["G", "C", "E", "A"]} left={26} sx={24} padR={22}
                ariaLabel="Ukulele chord fingering diagram" />
            )}
          </div>
          <div className="chord-popover__inst-row" role="radiogroup" aria-label="Diagram instrument">
            {INSTRUMENTS.map((it) => (
              <button key={it.id} type="button" role="radio" aria-checked={instrument === it.id}
                className={`chord-popover__inst-btn ${instrument === it.id ? "chord-popover__inst-btn--active" : ""}`}
                onClick={() => onChangeInstrument(it.id)}>{it.label}</button>
            ))}
          </div>
        </>
      )}
    </div>
  );
  return typeof document !== "undefined" ? createPortal(content, document.body) : null;
});
