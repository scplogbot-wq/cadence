import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Volume2, X } from "lucide-react";
import type { ChordInstrument, ChordVoicing } from "../api/bridge";
import {
  getChordNoteNames,
  getPianoChordKeys,
  getUkuleleVoicing,
  parseChordSymbol,
  previewChordAudio,
  resolveGuitarVoicing,
} from "../chords/theory";

interface ChordDiagramPopoverProps {
  symbol: string;
  anchorRect: DOMRect;
  instrument: ChordInstrument;
  preferFlats: boolean;
  chartVoicings?: Record<string, ChordVoicing[]>;
  useChartVoicing: boolean;
  onChangeInstrument: (next: ChordInstrument) => void;
  onClose: () => void;
}

const INSTRUMENTS: Array<{ id: ChordInstrument; label: string }> = [
  { id: "guitar", label: "Guitar" },
  { id: "piano", label: "Piano" },
  { id: "ukulele", label: "Ukulele" },
];

const GuitarDiagramSvg = memo(function GuitarDiagramSvg({ voicing }: { voicing: ChordVoicing }) {
  const frets = voicing.frets;
  const fingers = voicing.fingers;
  const positive = frets.filter((f) => f > 0);
  const maxFret = positive.length ? Math.max(...positive) : 3;
  const minFret = positive.length ? Math.min(...positive) : 1;
  const baseFret = voicing.baseFret > 1 ? voicing.baseFret : maxFret > 4 ? minFret : 1;

  const left = 24;
  const top = 22;
  const sx = 20;
  const sy = 20;
  const w = left + 5 * sx + 18;
  const h = top + 4 * sy + 20;
  const stringLabels = ["E", "A", "D", "G", "B", "e"];

  return (
    <svg
      width={w}
      height={h}
      viewBox={`0 0 ${w} ${h}`}
      role="img"
      aria-label="Guitar chord fingering diagram"
      className="chord-svg"
    >
      {baseFret > 1 ? (
        <text
          x={6}
          y={top + sy * 0.72}
          fontSize={10.5}
          fontWeight={700}
          fill="var(--ink-muted)"
          fontFamily="var(--font-mono)"
        >
          {baseFret}fr
        </text>
      ) : (
        <line
          x1={left - 1}
          y1={top}
          x2={left + 5 * sx + 1}
          y2={top}
          stroke="var(--ink)"
          strokeWidth={3}
          strokeLinecap="round"
        />
      )}

      {[0, 1, 2, 3, 4].map((row) => (
        <line
          key={row}
          x1={left}
          y1={top + row * sy}
          x2={left + 5 * sx}
          y2={top + row * sy}
          stroke="var(--ink-muted)"
          strokeOpacity={0.35}
          strokeWidth={1}
        />
      ))}

      {frets.map((_, s) => (
        <line
          key={`str-${s}`}
          x1={left + s * sx}
          y1={top}
          x2={left + s * sx}
          y2={top + 4 * sy}
          stroke="var(--ink-muted)"
          strokeOpacity={0.48}
          strokeWidth={s < 3 ? 1.25 : 0.95}
        />
      ))}

      {/* Verified barre spans when supplied by chart applicature */}
      {voicing.barres.map((b, bi) => {
        const rel = b.fret - baseFret + 1;
        if (rel < 1 || rel > 4) return null;
        const x1 = left + b.fromString * sx;
        const x2 = left + b.toString * sx;
        const cy = top + (rel - 0.5) * sy;
        return (
          <rect
            key={`barre-${bi}`}
            x={x1 - 6}
            y={cy - 6}
            width={Math.max(12, x2 - x1 + 12)}
            height={12}
            rx={6}
            fill="var(--accent)"
            fillOpacity={0.85}
          />
        );
      })}

      {frets.map((fret, s) => {
        const x = left + s * sx;
        const rel = fret - baseFret + 1;
        const finger = fingers[s] ?? 0;
        return (
          <g key={`dot-${s}`}>
            {fret < 0 && (
              <text
                x={x}
                y={top - 7}
                textAnchor="middle"
                fontSize={11}
                fontWeight={700}
                fill="var(--ink-muted)"
              >
                ×
              </text>
            )}
            {fret === 0 && (
              <circle
                cx={x}
                cy={top - 10}
                r={3.8}
                fill="none"
                stroke="var(--ink-muted)"
                strokeWidth={1.4}
              />
            )}
            {fret > 0 && rel >= 1 && rel <= 4 && (
              <>
                <circle cx={x} cy={top + (rel - 0.5) * sy} r={6.4} fill="var(--accent)" />
                {finger > 0 && (
                  <text
                    x={x}
                    y={top + (rel - 0.5) * sy + 3.2}
                    textAnchor="middle"
                    fontSize={8.5}
                    fontWeight={800}
                    fill="var(--accent-ink)"
                    fontFamily="var(--font-mono)"
                  >
                    {finger}
                  </text>
                )}
              </>
            )}
            <text
              x={x}
              y={top + 4 * sy + 14}
              textAnchor="middle"
              fontSize={9.5}
              fontWeight={600}
              fill="var(--ink-muted)"
              fontFamily="var(--font-mono)"
            >
              {stringLabels[s]}
            </text>
          </g>
        );
      })}
    </svg>
  );
});

const UkuleleDiagramSvg = memo(function UkuleleDiagramSvg({ symbol }: { symbol: string }) {
  const frets = getUkuleleVoicing(symbol);
  const positive = frets.filter((f) => f > 0);
  const maxFret = positive.length ? Math.max(...positive) : 3;
  const minFret = positive.length ? Math.min(...positive) : 1;
  const baseFret = maxFret > 4 ? minFret : 1;

  const left = 26;
  const top = 22;
  const sx = 24;
  const sy = 20;
  const w = left + 3 * sx + 22;
  const h = top + 4 * sy + 20;
  const stringLabels = ["G", "C", "E", "A"];

  return (
    <svg
      width={w}
      height={h}
      viewBox={`0 0 ${w} ${h}`}
      role="img"
      aria-label="Ukulele chord fingering diagram"
      className="chord-svg"
    >
      {baseFret > 1 ? (
        <text
          x={5}
          y={top + sy * 0.72}
          fontSize={10.5}
          fontWeight={700}
          fill="var(--ink-muted)"
          fontFamily="var(--font-mono)"
        >
          {baseFret}fr
        </text>
      ) : (
        <line
          x1={left - 1}
          y1={top}
          x2={left + 3 * sx + 1}
          y2={top}
          stroke="var(--ink)"
          strokeWidth={3}
          strokeLinecap="round"
        />
      )}

      {[0, 1, 2, 3, 4].map((row) => (
        <line
          key={row}
          x1={left}
          y1={top + row * sy}
          x2={left + 3 * sx}
          y2={top + row * sy}
          stroke="var(--ink-muted)"
          strokeOpacity={0.35}
          strokeWidth={1}
        />
      ))}

      {frets.map((fret, s) => {
        const x = left + s * sx;
        const rel = fret - baseFret + 1;
        return (
          <g key={s}>
            <line
              x1={x}
              y1={top}
              x2={x}
              y2={top + 4 * sy}
              stroke="var(--ink-muted)"
              strokeOpacity={0.5}
              strokeWidth={1.1}
            />
            {fret === 0 && (
              <circle
                cx={x}
                cy={top - 10}
                r={3.8}
                fill="none"
                stroke="var(--ink-muted)"
                strokeWidth={1.4}
              />
            )}
            {fret > 0 && rel >= 1 && rel <= 4 && (
              <circle cx={x} cy={top + (rel - 0.5) * sy} r={6.4} fill="var(--accent)" />
            )}
            <text
              x={x}
              y={top + 4 * sy + 14}
              textAnchor="middle"
              fontSize={9.5}
              fontWeight={600}
              fill="var(--ink-muted)"
              fontFamily="var(--font-mono)"
            >
              {stringLabels[s]}
            </text>
          </g>
        );
      })}
    </svg>
  );
});

const PianoDiagramSvg = memo(function PianoDiagramSvg({ symbol }: { symbol: string }) {
  const activePcs = new Set(getPianoChordKeys(symbol));
  const parsed = parseChordSymbol(symbol);
  const rootPc = parsed?.rootPc;
  const whitePcs = [0, 2, 4, 5, 7, 9, 11];
  const blackSpecs = [
    { pc: 1, x: 17 },
    { pc: 3, x: 41 },
    { pc: 6, x: 89 },
    { pc: 8, x: 113 },
    { pc: 10, x: 137 },
  ];

  return (
    <svg
      width={170}
      height={84}
      viewBox="0 0 170 84"
      role="img"
      aria-label="Piano chord keyboard diagram"
      className="chord-svg"
    >
      {whitePcs.map((pc, i) => {
        const active = activePcs.has(pc);
        const isRoot = pc === rootPc;
        return (
          <g key={`w-${pc}`}>
            <rect
              x={1 + i * 24}
              y={2}
              width={22}
              height={78}
              rx={4}
              fill={active ? "var(--accent)" : "var(--surface-interactive)"}
              fillOpacity={active ? (isRoot ? 1 : 0.72) : 0.92}
              stroke="var(--border-soft)"
              strokeWidth={1}
            />
            {isRoot && (
              <circle cx={12 + i * 24} cy={67} r={3.5} fill="var(--accent-ink)" />
            )}
          </g>
        );
      })}
      {blackSpecs.map((b) => {
        const active = activePcs.has(b.pc);
        const isRoot = b.pc === rootPc;
        return (
          <g key={`b-${b.pc}`}>
            <rect
              x={b.x}
              y={2}
              width={14}
              height={48}
              rx={3}
              fill={active ? "var(--accent)" : "var(--bg)"}
              stroke="var(--border-soft)"
              strokeWidth={1}
            />
            {isRoot && <circle cx={b.x + 7} cy={38} r={2.8} fill="var(--accent-ink)" />}
          </g>
        );
      })}
    </svg>
  );
});

export const ChordDiagramPopover = memo(function ChordDiagramPopover({
  symbol,
  anchorRect,
  instrument,
  preferFlats,
  chartVoicings,
  useChartVoicing,
  onChangeInstrument,
  onClose,
}: ChordDiagramPopoverProps) {
  const popRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({
    left: anchorRect.left,
    top: anchorRect.bottom + 8,
  });

  useLayoutEffect(() => {
    const el = popRef.current;
    const popW = el?.offsetWidth || 236;
    const popH = el?.offsetHeight || 228;
    const pad = 12;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let left = anchorRect.left + anchorRect.width * 0.5 - popW * 0.5;
    left = Math.max(pad, Math.min(vw - popW - pad, left));

    let top = anchorRect.bottom + 8;
    if (top + popH > vh - pad && anchorRect.top - popH - 8 >= pad) {
      top = anchorRect.top - popH - 8;
    } else {
      top = Math.max(pad, Math.min(vh - popH - pad, top));
    }
    setPos({ left, top });
  }, [anchorRect, symbol, instrument]);

  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      if (popRef.current && !popRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    const onResize = () => onClose();
    const onScroll = (e: Event) => {
      if (popRef.current && popRef.current.contains(e.target as Node)) return;
      onClose();
    };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [onClose]);

  const notes = getChordNoteNames(symbol, preferFlats);
  const guitarVoicing = resolveGuitarVoicing(symbol, chartVoicings, useChartVoicing);
  const isNoChord = /^N\.?C\.?$/i.test(symbol.trim());

  const content = (
    <div
      ref={popRef}
      role="dialog"
      aria-label={`${symbol} chord diagram`}
      className="chord-popover"
      style={{ left: `${pos.left}px`, top: `${pos.top}px` }}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="chord-popover__head">
        <div>
          <div className="chord-popover__title">{symbol}</div>
          <div className="chord-popover__notes mono-num">
            {isNoChord ? "No chord (tacet)" : notes.join(" · ")}
          </div>
        </div>
        <div className="chord-popover__head-actions">
          {!isNoChord && (
            <button
              type="button"
              className="chord-popover__icon-btn"
              onClick={() => previewChordAudio(symbol, instrument)}
              aria-label={`Play ${symbol} chord sound`}
              title="Hear chord"
            >
              <Volume2 size={14} />
            </button>
          )}
          <button
            type="button"
            className="chord-popover__icon-btn"
            onClick={onClose}
            aria-label="Close chord diagram"
          >
            <X size={14} />
          </button>
        </div>
      </div>

      {!isNoChord && (
        <>
          <div className="chord-popover__diagram">
            {instrument === "guitar" && <GuitarDiagramSvg voicing={guitarVoicing} />}
            {instrument === "piano" && <PianoDiagramSvg symbol={symbol} />}
            {instrument === "ukulele" && <UkuleleDiagramSvg symbol={symbol} />}
          </div>

          <div className="chord-popover__inst-row" role="radiogroup" aria-label="Diagram instrument">
            {INSTRUMENTS.map((item) => (
              <button
                key={item.id}
                type="button"
                role="radio"
                aria-checked={instrument === item.id}
                className={`chord-popover__inst-btn ${
                  instrument === item.id ? "chord-popover__inst-btn--active" : ""
                }`}
                onClick={() => onChangeInstrument(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );

  return typeof document !== "undefined" ? createPortal(content, document.body) : null;
});
