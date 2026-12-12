import { memo, useEffect, useRef } from "react";
import {
  AlertTriangle,
  Gauge,
  KeyRound,
  Puzzle,
  Radio,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sliders,
  Sparkles,
  Volume2,
} from "lucide-react";
import { EqConfig } from "../api/bridge";
import {
  computePreampGainDb,
  DspMode,
  EQ_FREQUENCIES,
  EQ_PRESETS,
} from "../audio/AudioEngine";

export interface PluginEqPreset {
  name: string;
  bands: number[];
  preampDb?: number;
  pluginName?: string;
}

interface EqualizerViewProps {
  eq: EqConfig;
  themeKey?: string;
  dspMode?: DspMode;
  dspNote?: string;
  activeTrackTitle?: string;
  extraPresets?: PluginEqPreset[];
  onChangeEq: (next: EqConfig) => void;
  onFindAlternateSource?: () => void;
  onOpenAccounts?: () => void;
  onOpenPlugins?: () => void;
}

function formatFreq(hz: number): string {
  return hz >= 1000 ? `${hz / 1000}k` : `${hz}`;
}

export const EqualizerView = memo(function EqualizerView({
  eq,
  themeKey = "",
  dspMode = "web-audio",
  dspNote = "",
  activeTrackTitle = "",
  extraPresets = [],
  onChangeEq,
  onFindAlternateSource,
  onOpenAccounts,
  onOpenPlugins,
}: EqualizerViewProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const draggingBandRef = useRef<number | null>(null);
  const themeColorsRef = useRef<{ key: string; accent: string; muted: string }>({
    key: "",
    accent: "#e87a3e",
    muted: "#999",
  });
  const pendingDragRef = useRef<{ index: number; db: number } | null>(null);
  const dragRafRef = useRef<number | null>(null);
  const eqRef = useRef(eq);
  eqRef.current = eq;
  const onChangeEqRef = useRef(onChangeEq);
  onChangeEqRef.current = onChangeEq;

  useEffect(() => {
    const style = getComputedStyle(document.documentElement);
    themeColorsRef.current = {
      key: themeKey,
      accent: style.getPropertyValue("--accent").trim() || "#e87a3e",
      muted: style.getPropertyValue("--ink-muted").trim() || "#999",
    };
  }, [themeKey]);

  useEffect(() => {
    return () => {
      if (dragRafRef.current !== null) {
        cancelAnimationFrame(dragRafRef.current);
        dragRafRef.current = null;
      }
      const c = canvasRef.current;
      if (c) {
        c.width = 0;
        c.height = 0;
      }
    };
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const drawCurve = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = canvas.clientWidth || 720;
      const h = canvas.clientHeight || 130;
      canvas.width = w * dpr;
      canvas.height = h * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      if (themeColorsRef.current.key !== themeKey) {
        const style = getComputedStyle(document.documentElement);
        themeColorsRef.current = {
          key: themeKey,
          accent: style.getPropertyValue("--accent").trim() || "#e87a3e",
          muted: style.getPropertyValue("--ink-muted").trim() || "#999",
        };
      }
      const { accent, muted } = themeColorsRef.current;

      // Subtle 0 dB center reference line
      ctx.strokeStyle = muted;
      ctx.globalAlpha = 0.28;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 6]);
      ctx.beginPath();
      ctx.moveTo(20, h / 2);
      ctx.lineTo(w - 20, h / 2);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.globalAlpha = 1;

      const bands = EQ_FREQUENCIES.map((_, i) => eq.bands[i] ?? 0);
      const pts = bands.map((db, i) => {
        const x = 28 + (i / (bands.length - 1)) * (w - 56);
        const effectiveDb = eq.enabled ? db : 0;
        const y = h / 2 - (effectiveDb / 12) * (h * 0.38);
        return { x, y };
      });

      // Smooth spline path
      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      for (let i = 0; i < pts.length - 1; i++) {
        const midX = (pts[i].x + pts[i + 1].x) / 2;
        const midY = (pts[i].y + pts[i + 1].y) / 2;
        ctx.quadraticCurveTo(pts[i].x, pts[i].y, midX, midY);
      }
      ctx.lineTo(pts[pts.length - 1].x, pts[pts.length - 1].y);
      ctx.strokeStyle = accent;
      ctx.lineWidth = 3;
      ctx.lineCap = "round";
      ctx.stroke();

      // Soft glow under curve
      ctx.lineTo(pts[pts.length - 1].x, h);
      ctx.lineTo(pts[0].x, h);
      ctx.closePath();
      ctx.fillStyle = accent;
      ctx.globalAlpha = eq.enabled ? 0.14 : 0.05;
      ctx.fill();
      ctx.globalAlpha = 1;

      for (const pt of pts) {
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, 4, 0, Math.PI * 2);
        ctx.fillStyle = accent;
        ctx.fill();
      }
    };

    drawCurve();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(drawCurve) : null;
    ro?.observe(canvas);
    return () => {
      ro?.disconnect();
    };
  }, [eq, themeKey]);

  const updateBand = (index: number, db: number) => {
    if (!Number.isFinite(db)) return;
    const cur = eqRef.current;
    const rounded = Math.round(Math.max(-12, Math.min(12, db)) * 2) / 2;
    if ((cur.bands[index] ?? 0) === rounded && cur.enabled && cur.preset === "Custom") return;
    const nextBands = EQ_FREQUENCIES.map((_, i) => (i === index ? rounded : cur.bands[i] ?? 0));
    onChangeEqRef.current({ ...cur, enabled: true, preset: "Custom", bands: nextBands });
  };

  const applyPreset = (name: string, customBands?: number[], customPreampDb?: number) => {
    const values = customBands ?? EQ_PRESETS[name];
    if (!values) return;
    onChangeEq({
      ...eq,
      enabled: true,
      preset: name,
      bands: EQ_FREQUENCIES.map((_, i) => values[i] ?? 0),
      preampDb: typeof customPreampDb === "number" ? customPreampDb : (eq.preampDb ?? 0),
    });
  };

  const preampDb = eq.preampDb ?? 0;
  const autoHeadroom = eq.autoHeadroom !== false;
  const effectivePreamp = computePreampGainDb(eq.enabled, eq.bands, preampDb, autoHeadroom);
  const isEmbedMode = dspMode === "embed-unavailable";
  const isDspError = dspMode === "error";

  const handleFaderPointer = (
    index: number,
    el: HTMLDivElement,
    clientY: number,
    immediate = false,
  ) => {
    const rect = el.getBoundingClientRect();
    if (rect.height <= 0) return;
    const norm = 1 - Math.min(1, Math.max(0, (clientY - rect.top) / rect.height));
    const db = (norm - 0.5) * 24;
    if (immediate) {
      pendingDragRef.current = null;
      updateBand(index, db);
      return;
    }
    pendingDragRef.current = { index, db };
    if (dragRafRef.current === null) {
      dragRafRef.current = requestAnimationFrame(() => {
        dragRafRef.current = null;
        const pending = pendingDragRef.current;
        pendingDragRef.current = null;
        if (pending) updateBand(pending.index, pending.db);
      });
    }
  };

  return (
    <div>
      <div className="view-header">
        <div>
          <h1 className="view-title">10-Band Parametric Equalizer</h1>
          <p className="view-subtitle">
            Real-time Web Audio biquad shaping with studio presets and zero-click gain transitions
          </p>
        </div>

        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <button
            type="button"
            className={`pill-btn ${eq.enabled && !isEmbedMode && !isDspError ? "pill-btn--accent" : ""}`}
            onClick={() => onChangeEq({ ...eq, enabled: !eq.enabled })}
          >
            <Sliders size={14} />
            <span>
              {isEmbedMode
                ? "Embed Mode · No Web EQ"
                : isDspError
                  ? "DSP Inactive"
                  : eq.enabled
                    ? "EQ Active"
                    : "EQ Off"}
            </span>
          </button>

          <button
            type="button"
            className="pill-btn"
            onClick={() =>
              onChangeEq({
                ...eq,
                enabled: true,
                preset: "Flat",
                bands: [...EQ_PRESETS.Flat],
                preampDb: 0,
              })
            }
          >
            <RotateCcw size={14} />
            <span>Reset Flat</span>
          </button>
        </div>
      </div>

      {(isEmbedMode || isDspError) && (
        <div
          className="glass-raised"
          role="status"
          style={{
            marginBottom: 16,
            padding: "14px 16px",
            borderColor: "color-mix(in srgb, #f59e0b 45%, var(--border-soft))",
            display: "flex",
            flexDirection: "column",
            gap: 10,
          }}
        >
          <div style={{ display: "flex", alignItems: "flex-start", gap: 10 }}>
            <AlertTriangle size={17} style={{ color: "#f59e0b", flexShrink: 0, marginTop: 2 }} />
            <div style={{ fontSize: 12.5, lineHeight: 1.45 }}>
              <div style={{ fontWeight: 700, color: "var(--ink)" }}>
                {isEmbedMode
                  ? `YouTube Embed active${activeTrackTitle ? ` for "${activeTrackTitle}"` : ""} — Web Audio EQ cannot modify cross-origin YouTube iframes`
                  : "Web Audio DSP could not attach to this stream"}
              </div>
              <div style={{ color: "var(--ink-muted)", marginTop: 2 }}>
                {dspNote ||
                  "Switch to a direct audio source, configure a YouTube/Invidious direct stream in Accounts, or play a local file via the Official Local Music Library plugin to engage full 10-band EQ."}
              </div>
            </div>
          </div>
          {isEmbedMode && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
              {onFindAlternateSource && (
                <button type="button" className="pill-btn pill-btn--accent" onClick={onFindAlternateSource}>
                  <RefreshCw size={13} />
                  <span>Try Alternate Direct Source</span>
                </button>
              )}
              {onOpenAccounts && (
                <button type="button" className="pill-btn" onClick={onOpenAccounts}>
                  <KeyRound size={13} />
                  <span>Link YouTube / Invidious</span>
                </button>
              )}
              {onOpenPlugins && (
                <button type="button" className="pill-btn" onClick={onOpenPlugins}>
                  <Puzzle size={13} />
                  <span>Local Library Plugin</span>
                </button>
              )}
            </div>
          )}
        </div>
      )}

      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 18 }}>
        {Object.keys(EQ_PRESETS).map((name) => (
          <button
            key={name}
            type="button"
            className={`pill-btn ${eq.preset === name ? "pill-btn--accent" : ""}`}
            onClick={() => applyPreset(name)}
          >
            {name}
          </button>
        ))}
        {extraPresets.map((p) => (
          <button
            key={`plugin:${p.pluginName ?? ""}:${p.name}`}
            type="button"
            className={`pill-btn ${eq.preset === p.name ? "pill-btn--accent" : ""}`}
            title={p.pluginName ? `Provided by ${p.pluginName}` : undefined}
            onClick={() => applyPreset(p.name, p.bands, p.preampDb)}
          >
            <Puzzle size={12} />
            <span>{p.name}</span>
          </button>
        ))}
      </div>

      <div className="eq-deck">
        <canvas ref={canvasRef} className="eq-curve-canvas" aria-label="Frequency response curve" />

        <div className="eq-sliders-grid">
          {EQ_FREQUENCIES.map((hz, i) => {
            const val = eq.bands[i] ?? 0;
            const pct = ((val + 12) / 24) * 100;
            return (
              <div key={hz} className="eq-band-col">
                <span className="mono-num" style={{ fontSize: 11.5, color: "var(--ink)" }}>
                  {val > 0 ? `+${val.toFixed(1)}` : val.toFixed(1)}
                </span>

                <div
                  className="eq-fader-track"
                  role="slider"
                  tabIndex={0}
                  aria-label={`${formatFreq(hz)} Hz band`}
                  aria-valuemin={-12}
                  aria-valuemax={12}
                  aria-valuenow={val}
                  onPointerDown={(e) => {
                    draggingBandRef.current = i;
                    e.currentTarget.setPointerCapture(e.pointerId);
                    handleFaderPointer(i, e.currentTarget, e.clientY, true);
                  }}
                  onDoubleClick={() => updateBand(i, 0)}
                  title="Drag to adjust · Double-click to reset to 0 dB"
                  onPointerMove={(e) => {
                    if (draggingBandRef.current !== i) return;
                    handleFaderPointer(i, e.currentTarget, e.clientY);
                  }}
                  onPointerUp={(e) => {
                    if (draggingBandRef.current === i) draggingBandRef.current = null;
                    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                      e.currentTarget.releasePointerCapture(e.pointerId);
                    }
                  }}
                  onPointerCancel={(e) => {
                    if (draggingBandRef.current === i) draggingBandRef.current = null;
                    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                      e.currentTarget.releasePointerCapture(e.pointerId);
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "ArrowUp" || e.key === "ArrowRight") {
                      e.preventDefault();
                      e.stopPropagation();
                      updateBand(i, val + 0.5);
                    } else if (e.key === "ArrowDown" || e.key === "ArrowLeft") {
                      e.preventDefault();
                      e.stopPropagation();
                      updateBand(i, val - 0.5);
                    } else if (e.key === "Home") {
                      e.preventDefault();
                      e.stopPropagation();
                      updateBand(i, -12);
                    } else if (e.key === "End") {
                      e.preventDefault();
                      e.stopPropagation();
                      updateBand(i, 12);
                    } else if (e.key === "0") {
                      e.preventDefault();
                      e.stopPropagation();
                      updateBand(i, 0);
                    }
                  }}
                >
                  <div
                    className="eq-fader-fill"
                    style={{
                      bottom: val >= 0 ? "50%" : `${pct}%`,
                      height: `${Math.abs(pct - 50)}%`,
                    }}
                  />
                  <div className="eq-fader-thumb" style={{ bottom: `${pct}%` }} />
                </div>

                <span className="mono-num" style={{ fontSize: 11, color: "var(--ink-muted)" }}>
                  {formatFreq(hz)}
                </span>
              </div>
            );
          })}
        </div>
      </div>

      {/* Audiophile DSP Rack */}
      <div
        className="glass-raised"
        style={{
          marginTop: 18,
          padding: 18,
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(230px, 1fr))",
          gap: 16,
        }}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 13, fontWeight: 700 }}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <Volume2 size={14} /> Preamp & Headroom
            </span>
            <span className="mono-num" style={{ color: "var(--accent)", fontSize: 12 }}>
              {preampDb > 0 ? `+${preampDb.toFixed(1)}` : preampDb.toFixed(1)} dB
              {autoHeadroom && Math.abs(effectivePreamp - preampDb) > 0.05
                ? ` (${effectivePreamp.toFixed(1)} eff)`
                : ""}
            </span>
          </div>
          <input
            type="range"
            min={-12}
            max={6}
            step={0.5}
            aria-label="Preamp gain in decibels"
            value={preampDb}
            onDoubleClick={() => onChangeEq({ ...eq, preampDb: 0 })}
            onChange={(e) => onChangeEq({ ...eq, preampDb: Number(e.target.value) })}
            style={{ width: "100%", accentColor: "var(--accent)" }}
          />
          <label style={{ display: "inline-flex", alignItems: "center", gap: 7, fontSize: 12, color: "var(--ink-muted)", cursor: "pointer" }}>
            <input
              type="checkbox"
              checked={autoHeadroom}
              onChange={(e) => onChangeEq({ ...eq, autoHeadroom: e.target.checked })}
              style={{ accentColor: "var(--accent)" }}
            />
            Auto headroom compensation (keeps EQ boosts punchy before limiter)
          </label>
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 13, fontWeight: 700 }}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <Sparkles size={14} /> Spatial Stereo Width
            </span>
            <span className="mono-num" style={{ color: "var(--accent)", fontSize: 12 }}>
              {Math.round((eq.spatialWidth ?? 0) * 100)}%
            </span>
          </div>
          <input
            type="range"
            min={0}
            max={100}
            step={5}
            aria-label="Spatial stereo width"
            value={Math.round((eq.spatialWidth ?? 0) * 100)}
            onChange={(e) => onChangeEq({ ...eq, spatialWidth: Number(e.target.value) / 100 })}
            style={{ width: "100%", accentColor: "var(--accent)" }}
          />
          <span style={{ fontSize: 11.5, color: "var(--ink-muted)" }}>
            Zero-phase Mid/Side stereo stage widener (100% mono-sum safe)
          </span>
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 13, fontWeight: 700 }}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <Gauge size={14} /> Tempo & Tape Pitch
            </span>
            <span className="mono-num" style={{ color: "var(--accent)", fontSize: 12 }}>
              {(eq.playbackRate ?? 1).toFixed(2)}×
            </span>
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            {[0.8, 0.9, 1.0, 1.15, 1.25].map((rate) => (
              <button
                key={rate}
                type="button"
                className={`pill-btn ${Math.abs((eq.playbackRate ?? 1) - rate) < 0.01 ? "pill-btn--accent" : ""}`}
                style={{ minHeight: 28, padding: "4px 10px", fontSize: 11.5 }}
                onClick={() => onChangeEq({ ...eq, playbackRate: rate })}
              >
                {rate === 0.8 ? "0.8× Slowed" : rate === 1 ? "1.0× Studio" : `${rate}×`}
              </button>
            ))}
          </div>
          <label style={{ display: "inline-flex", alignItems: "center", gap: 7, fontSize: 12, color: "var(--ink-muted)", cursor: "pointer" }}>
            <input
              type="checkbox"
              checked={eq.preservesPitch ?? true}
              onChange={(e) => onChangeEq({ ...eq, preservesPitch: e.target.checked })}
              style={{ accentColor: "var(--accent)" }}
            />
            Preserve vocal pitch (uncheck for analog tape / vinyl vibe)
          </label>
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 13, fontWeight: 700 }}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <Radio size={14} /> Track Crossfade
            </span>
            <span className="mono-num" style={{ color: "var(--accent)", fontSize: 12 }}>
              {(eq.crossfadeSec ?? 0) === 0 ? "Off" : `${eq.crossfadeSec}s`}
            </span>
          </div>
          <div style={{ display: "flex", gap: 6 }}>
            {[0, 2, 4, 6].map((sec) => (
              <button
                key={sec}
                type="button"
                className={`pill-btn ${(eq.crossfadeSec ?? 0) === sec ? "pill-btn--accent" : ""}`}
                style={{ minHeight: 28, padding: "4px 11px", fontSize: 11.5 }}
                onClick={() => onChangeEq({ ...eq, crossfadeSec: sec })}
              >
                {sec === 0 ? "Off" : `${sec}s`}
              </button>
            ))}
          </div>
          <button
            type="button"
            className={`pill-btn ${eq.limiter !== false ? "pill-btn--accent" : ""}`}
            style={{ minHeight: 30, padding: "5px 12px", fontSize: 12, alignSelf: "flex-start" }}
            onClick={() => onChangeEq({ ...eq, limiter: !(eq.limiter !== false) })}
          >
            <ShieldCheck size={13} />
            <span>{eq.limiter !== false ? "Mastering Peak Limiter: On" : "Mastering Peak Limiter: Off"}</span>
          </button>
        </div>
      </div>
    </div>
  );
});
