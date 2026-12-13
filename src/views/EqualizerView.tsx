import { memo, useEffect, useRef } from "react";
import {
  AlertTriangle,
  AudioLines,
  Gauge,
  KeyRound,
  Puzzle,
  Radio,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sliders,
  Volume2,
} from "lucide-react";
import { EqConfig } from "../api/bridge";
import {
  computePreampGainDb,
  DspMode,
  EQ_FREQUENCIES,
  EQ_PRESETS,
} from "../audio/AudioEngine";
import { CadenceSlider, CadenceSwitch } from "../components/CadenceControls";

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
      const h = canvas.clientHeight || 132;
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

      // Subtle ±6 dB and 0 dB reference gridlines
      ctx.strokeStyle = muted;
      ctx.lineWidth = 1;
      for (const dbRef of [-6, 0, 6]) {
        const yRef = h / 2 - (dbRef / 12) * (h * 0.38);
        ctx.globalAlpha = dbRef === 0 ? 0.28 : 0.11;
        ctx.setLineDash(dbRef === 0 ? [4, 6] : [2, 6]);
        ctx.beginPath();
        ctx.moveTo(20, yRef);
        ctx.lineTo(w - 20, yRef);
        ctx.stroke();
      }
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
      ctx.lineWidth = 2.75;
      ctx.lineCap = "round";
      ctx.stroke();

      // Soft vertical gradient fill under curve
      const grad = ctx.createLinearGradient(0, 0, 0, h);
      grad.addColorStop(0, accent);
      grad.addColorStop(1, "transparent");
      ctx.lineTo(pts[pts.length - 1].x, h);
      ctx.lineTo(pts[0].x, h);
      ctx.closePath();
      ctx.fillStyle = grad;
      ctx.globalAlpha = eq.enabled ? 0.16 : 0.05;
      ctx.fill();
      ctx.globalAlpha = 1;

      for (const pt of pts) {
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, 3.75, 0, Math.PI * 2);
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
    <div className="view-stack">
      <div className="view-header">
        <div className="view-header__copy">
          <h1 className="view-title">Equalizer</h1>
          <p className="view-subtitle">
            10-band parametric EQ, headroom, and stereo stage
          </p>
        </div>

        <div className="view-header__actions">
          <button
            type="button"
            className={`pill-btn pill-btn--sm ${eq.enabled && !isEmbedMode && !isDspError ? "pill-btn--accent" : ""}`}
            onClick={() => onChangeEq({ ...eq, enabled: !eq.enabled })}
          >
            <Sliders size={13} />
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
            className="pill-btn pill-btn--sm"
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
            <RotateCcw size={13} />
            <span>Reset Flat</span>
          </button>
        </div>
      </div>

      {(isEmbedMode || isDspError) && (
        <div className="status-banner status-banner--warn status-banner--stack" role="status">
          <div className="status-banner__row">
            <AlertTriangle size={16} className="status-banner__icon" aria-hidden="true" />
            <div className="status-banner__copy">
              <div className="status-banner__title">
                {isEmbedMode
                  ? `YouTube Embed active${activeTrackTitle ? ` for "${activeTrackTitle}"` : ""} — Web Audio EQ cannot modify cross-origin embeds`
                  : "Web Audio DSP could not attach to this stream"}
              </div>
              <div className="status-banner__detail">
                {dspNote ||
                  "Switch to a direct audio source, configure a YouTube/Invidious session in Sources, or play local audio via the Local Library plugin."}
              </div>
            </div>
          </div>
          {isEmbedMode && (
            <div className="status-banner__actions">
              {onFindAlternateSource && (
                <button type="button" className="pill-btn pill-btn--accent pill-btn--sm" onClick={onFindAlternateSource}>
                  <RefreshCw size={12} />
                  <span>Try Direct Source</span>
                </button>
              )}
              {onOpenAccounts && (
                <button type="button" className="pill-btn pill-btn--sm" onClick={onOpenAccounts}>
                  <KeyRound size={12} />
                  <span>Link YouTube / Invidious</span>
                </button>
              )}
              {onOpenPlugins && (
                <button type="button" className="pill-btn pill-btn--sm" onClick={onOpenPlugins}>
                  <Puzzle size={12} />
                  <span>Local Library</span>
                </button>
              )}
            </div>
          )}
        </div>
      )}

      <div className="preset-pills-row">
        {Object.keys(EQ_PRESETS).map((name) => (
          <button
            key={name}
            type="button"
            className={`pill-btn pill-btn--sm ${eq.preset === name ? "pill-btn--accent" : ""}`}
            onClick={() => applyPreset(name)}
          >
            {name}
          </button>
        ))}
        {extraPresets.map((p) => (
          <button
            key={`plugin:${p.pluginName ?? ""}:${p.name}`}
            type="button"
            className={`pill-btn pill-btn--sm ${eq.preset === p.name ? "pill-btn--accent" : ""}`}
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
                <span className="mono-num eq-band-val">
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
                  <span className="eq-fader-zero" aria-hidden="true" />
                  <div
                    className="eq-fader-fill"
                    style={{
                      bottom: val >= 0 ? "50%" : `${pct}%`,
                      height: `${Math.abs(pct - 50)}%`,
                    }}
                  />
                  <div className="eq-fader-thumb" style={{ bottom: `${pct}%` }} />
                </div>

                <span className="mono-num eq-band-hz">{formatFreq(hz)}</span>
              </div>
            );
          })}
        </div>
      </div>

      {/* Audiophile DSP Rack */}
      <div className="glass-raised dsp-rack">
        <div className="dsp-module">
          <div className="dsp-module__head">
            <span className="dsp-module__title">
              <Volume2 size={14} aria-hidden="true" />
              <span>Preamp &amp; Headroom</span>
            </span>
            <span className="mono-num dsp-module__val">
              {preampDb > 0 ? `+${preampDb.toFixed(1)}` : preampDb.toFixed(1)} dB
              {autoHeadroom && Math.abs(effectivePreamp - preampDb) > 0.05
                ? ` (${effectivePreamp.toFixed(1)} eff)`
                : ""}
            </span>
          </div>
          <CadenceSlider
            ariaLabel="Preamp gain in decibels"
            min={-12}
            max={6}
            step={0.5}
            defaultValue={0}
            value={preampDb}
            formatValue={(v) => `${v > 0 ? "+" : ""}${v.toFixed(1)} dB`}
            onChange={(next) => onChangeEq({ ...eq, preampDb: next })}
          />
          <div className="dsp-toggle-row">
            <span className="dsp-module__hint">
              Auto headroom compensation before peak limiter
            </span>
            <CadenceSwitch
              size="sm"
              checked={autoHeadroom}
              onChange={(next) => onChangeEq({ ...eq, autoHeadroom: next })}
              ariaLabel="Auto headroom compensation"
            />
          </div>
        </div>

        <div className="dsp-module">
          <div className="dsp-module__head">
            <span className="dsp-module__title">
              <AudioLines size={14} aria-hidden="true" />
              <span>Spatial Stereo Width</span>
            </span>
            <span className="mono-num dsp-module__val">
              {Math.round((eq.spatialWidth ?? 0) * 100)}%
            </span>
          </div>
          <CadenceSlider
            ariaLabel="Spatial stereo width"
            min={0}
            max={100}
            step={5}
            defaultValue={0}
            value={Math.round((eq.spatialWidth ?? 0) * 100)}
            formatValue={(v) => `${v}%`}
            onChange={(next) => onChangeEq({ ...eq, spatialWidth: next / 100 })}
          />
          <span className="dsp-module__hint">
            Zero-phase Mid/Side stage widener (mono-sum safe)
          </span>
        </div>

        <div className="dsp-module">
          <div className="dsp-module__head">
            <span className="dsp-module__title">
              <Gauge size={14} aria-hidden="true" />
              <span>Tempo &amp; Tape Pitch</span>
            </span>
            <span className="mono-num dsp-module__val">
              {(eq.playbackRate ?? 1).toFixed(2)}×
            </span>
          </div>
          <div className="dsp-pills-row">
            {[0.8, 0.9, 1.0, 1.15, 1.25].map((rate) => (
              <button
                key={rate}
                type="button"
                className={`pill-btn pill-btn--sm ${Math.abs((eq.playbackRate ?? 1) - rate) < 0.01 ? "pill-btn--accent" : ""}`}
                onClick={() => onChangeEq({ ...eq, playbackRate: rate })}
              >
                {rate === 0.8 ? "0.8× Slowed" : rate === 1 ? "1.0× Studio" : `${rate}×`}
              </button>
            ))}
          </div>
          <div className="dsp-toggle-row">
            <span className="dsp-module__hint">
              Preserve vocal pitch (off for analog tape feel)
            </span>
            <CadenceSwitch
              size="sm"
              checked={eq.preservesPitch ?? true}
              onChange={(next) => onChangeEq({ ...eq, preservesPitch: next })}
              ariaLabel="Preserve vocal pitch"
            />
          </div>
        </div>

        <div className="dsp-module">
          <div className="dsp-module__head">
            <span className="dsp-module__title">
              <Radio size={14} aria-hidden="true" />
              <span>Track Crossfade</span>
            </span>
            <span className="mono-num dsp-module__val">
              {(eq.crossfadeSec ?? 0) === 0 ? "Off" : `${eq.crossfadeSec}s`}
            </span>
          </div>
          <div className="dsp-pills-row">
            {[0, 2, 4, 6].map((sec) => (
              <button
                key={sec}
                type="button"
                className={`pill-btn pill-btn--sm ${(eq.crossfadeSec ?? 0) === sec ? "pill-btn--accent" : ""}`}
                onClick={() => onChangeEq({ ...eq, crossfadeSec: sec })}
              >
                {sec === 0 ? "Off" : `${sec}s`}
              </button>
            ))}
          </div>
          <div className="dsp-toggle-row">
            <span className="dsp-module__hint dsp-module__hint--icon">
              <ShieldCheck size={13} aria-hidden="true" />
              <span>Mastering peak limiter</span>
            </span>
            <CadenceSwitch
              size="sm"
              checked={eq.limiter !== false}
              onChange={(next) => onChangeEq({ ...eq, limiter: next })}
              ariaLabel="Mastering peak limiter"
            />
          </div>
        </div>
      </div>
    </div>
  );
});
