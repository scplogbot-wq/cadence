import { memo, useEffect, useRef } from "react";
import { AlertTriangle, AudioLines, Gauge, KeyRound, Puzzle, Radio, RefreshCw, RotateCcw, ShieldCheck, Sliders, Volume2 } from "lucide-react";
import { DSP_LIMITS, EqConfig } from "../api/bridge";
import { computePreampGainDb, DspMode, EQ_FREQUENCIES, EQ_PRESETS } from "../audio/AudioEngine";
import { CadenceSlider, CadenceSwitch } from "../components/CadenceControls";
import { PLUGINS_ENABLED } from "../plugins/types";

export interface PluginEqPreset { name: string; bands: number[]; preampDb?: number; pluginName?: string; }

interface EqualizerViewProps {
  eq: EqConfig; themeKey?: string; dspMode?: DspMode; dspNote?: string; activeTrackTitle?: string;
  extraPresets?: PluginEqPreset[]; onChangeEq: (next: EqConfig) => void;
  onFindAlternateSource?: () => void; onOpenAccounts?: () => void; onOpenPlugins?: () => void;
}

const fmtFreq = (hz: number) => (hz >= 1000 ? `${hz / 1000}k` : `${hz}`);

export const EqualizerView = memo(function EqualizerView({
  eq, themeKey = "", dspMode = "web-audio", dspNote = "", activeTrackTitle = "",
  extraPresets = [], onChangeEq, onFindAlternateSource, onOpenAccounts, onOpenPlugins,
}: EqualizerViewProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const draggingBandRef = useRef<number | null>(null);
  const faderPointerIdRef = useRef<number | null>(null);
  const drawRef = useRef<() => void>(() => {});
  const themeRef = useRef({ key: "", accent: "#e87a3e", muted: "#999" });
  const pendingDragRef = useRef<{ index: number; db: number } | null>(null);
  const dragRafRef = useRef<number | null>(null);
  const eqRef = useRef(eq); eqRef.current = eq;
  const onChangeRef = useRef(onChangeEq); onChangeRef.current = onChangeEq;

  useEffect(() => {
    const s = getComputedStyle(document.documentElement);
    themeRef.current = { key: themeKey, accent: s.getPropertyValue("--accent").trim() || "#e87a3e", muted: s.getPropertyValue("--ink-muted").trim() || "#999" };
  }, [themeKey]);

  useEffect(() => () => {
    if (dragRafRef.current !== null) cancelAnimationFrame(dragRafRef.current);
    if (canvasRef.current) { canvasRef.current.width = 0; canvasRef.current.height = 0; }
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const draw = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = canvas.clientWidth || 720, h = canvas.clientHeight || 132;
      canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      if (themeRef.current.key !== themeKey) {
        const s = getComputedStyle(document.documentElement);
        themeRef.current = { key: themeKey, accent: s.getPropertyValue("--accent").trim() || "#e87a3e", muted: s.getPropertyValue("--ink-muted").trim() || "#999" };
      }
      const { accent, muted } = themeRef.current;
      ctx.strokeStyle = muted; ctx.lineWidth = 1;
      for (const db of [-6, 0, 6]) {
        const y = h / 2 - (db / 12) * (h * 0.38);
        ctx.globalAlpha = db === 0 ? 0.28 : 0.11;
        ctx.setLineDash(db === 0 ? [4, 6] : [2, 6]);
        ctx.beginPath(); ctx.moveTo(20, y); ctx.lineTo(w - 20, y); ctx.stroke();
      }
      ctx.setLineDash([]); ctx.globalAlpha = 1;
      const pts = EQ_FREQUENCIES.map((_, i) => {
        const clampedDb = Math.max(-12, Math.min(12, Number.isFinite(eq.bands[i]) ? eq.bands[i] : 0));
        return {
          x: 28 + (i / (EQ_FREQUENCIES.length - 1)) * (w - 56),
          y: h / 2 - ((eq.enabled ? clampedDb : 0) / 12) * (h * 0.38),
        };
      });
      ctx.beginPath(); ctx.moveTo(pts[0].x, pts[0].y);
      for (let i = 0; i < pts.length - 1; i++) ctx.quadraticCurveTo(pts[i].x, pts[i].y, (pts[i].x + pts[i + 1].x) / 2, (pts[i].y + pts[i + 1].y) / 2);
      ctx.lineTo(pts[pts.length - 1].x, pts[pts.length - 1].y);
      ctx.strokeStyle = accent; ctx.lineWidth = 2.75; ctx.lineCap = "round"; ctx.stroke();
      const grad = ctx.createLinearGradient(0, 0, 0, h);
      grad.addColorStop(0, accent); grad.addColorStop(1, "transparent");
      ctx.lineTo(pts[pts.length - 1].x, h); ctx.lineTo(pts[0].x, h); ctx.closePath();
      ctx.fillStyle = grad; ctx.globalAlpha = eq.enabled ? 0.16 : 0.05; ctx.fill(); ctx.globalAlpha = 1;
      ctx.fillStyle = accent;
      for (const pt of pts) { ctx.beginPath(); ctx.arc(pt.x, pt.y, 3.75, 0, Math.PI * 2); ctx.fill(); }
    };
    drawRef.current = draw;
    draw();
  }, [eq, themeKey]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => drawRef.current());
    ro.observe(canvas);
    return () => ro.disconnect();
  }, []);

  const cancelPendingDrag = () => {
    if (dragRafRef.current !== null) {
      cancelAnimationFrame(dragRafRef.current);
      dragRafRef.current = null;
    }
    pendingDragRef.current = null;
  };

  const updateBand = (index: number, db: number) => {
    if (!Number.isFinite(db)) return;
    const cur = eqRef.current, rounded = Math.round(Math.max(-12, Math.min(12, db)) * 2) / 2;
    if ((cur.bands[index] ?? 0) === rounded && cur.enabled && cur.preset === "Custom") return;
    onChangeRef.current({ ...cur, enabled: true, preset: "Custom", bands: EQ_FREQUENCIES.map((_, i) => (i === index ? rounded : cur.bands[i] ?? 0)) });
  };

  const applyPreset = (name: string, customBands?: number[], customPreampDb?: number) => {
    cancelPendingDrag();
    const cur = eqRef.current;
    const vals = customBands ?? EQ_PRESETS[name];
    if (vals) {
      onChangeRef.current({
        ...cur,
        enabled: true,
        preset: name,
        bands: EQ_FREQUENCIES.map((_, i) => Math.max(-12, Math.min(12, Number.isFinite(vals[i]) ? vals[i] : 0))),
        preampDb: typeof customPreampDb === "number" && Number.isFinite(customPreampDb) ? customPreampDb : 0,
      });
    }
  };

  const onFader = (index: number, el: HTMLDivElement, clientY: number, immediate = false) => {
    const r = el.getBoundingClientRect();
    if (r.height <= 0) return;
    const db = (1 - Math.min(1, Math.max(0, (clientY - r.top) / r.height)) - 0.5) * 24;
    if (immediate) { pendingDragRef.current = null; updateBand(index, db); return; }
    pendingDragRef.current = { index, db };
    if (dragRafRef.current === null) {
      dragRafRef.current = requestAnimationFrame(() => {
        dragRafRef.current = null;
        const p = pendingDragRef.current; pendingDragRef.current = null;
        if (p) updateBand(p.index, p.db);
      });
    }
  };

  const preampDb = eq.preampDb ?? 0, autoHeadroom = eq.autoHeadroom !== false;
  const effPreamp = computePreampGainDb(eq.enabled, eq.bands, preampDb, autoHeadroom);
  const isEmbed = dspMode === "embed-unavailable", isErr = dspMode === "error";

  return (
    <div className="view-stack">
      <div className="view-header">
        <div className="view-header__copy">
          <h1 className="view-title">Equalizer</h1>
          <p className="view-subtitle">10-band parametric EQ, headroom, and stereo stage</p>
        </div>
        <div className="view-header__actions">
          <button type="button" className={`pill-btn pill-btn--sm ${eq.enabled && !isEmbed && !isErr ? "pill-btn--accent" : ""}`}
            onClick={() => { cancelPendingDrag(); onChangeEq({ ...eqRef.current, enabled: !eqRef.current.enabled }); }}>
            <Sliders size={13} /><span>{isEmbed ? (eq.enabled ? "Embed · EQ Armed" : "Embed · EQ Off") : isErr ? "DSP Inactive" : eq.enabled ? "EQ Active" : "EQ Off"}</span>
          </button>
          <button type="button" className="pill-btn pill-btn--sm"
            onClick={() => { cancelPendingDrag(); onChangeEq({ ...eqRef.current, enabled: true, preset: "Flat", bands: [...EQ_PRESETS.Flat], preampDb: 0 }); }}>
            <RotateCcw size={13} /><span>Reset Flat</span>
          </button>
        </div>
      </div>

      {(isEmbed || isErr) && (
        <div className="status-banner status-banner--warn status-banner--stack" role="status">
          <div className="status-banner__row">
            <AlertTriangle size={16} className="status-banner__icon" aria-hidden="true" />
            <div className="status-banner__copy">
              <div className="status-banner__title">
                {isEmbed ? `YouTube Embed active${activeTrackTitle ? ` for "${activeTrackTitle}"` : ""} — Web Audio EQ cannot modify cross-origin embeds` : "Web Audio DSP could not attach to this stream"}
              </div>
              <div className="status-banner__detail">
                {dspNote || "Switch to a direct audio source or configure a YouTube/Invidious session in Sources."}
              </div>
            </div>
          </div>
          {isEmbed && (
            <div className="status-banner__actions">
              {onFindAlternateSource && <button type="button" className="pill-btn pill-btn--accent pill-btn--sm" onClick={onFindAlternateSource}><RefreshCw size={12} /><span>Try Direct Source</span></button>}
              {onOpenAccounts && <button type="button" className="pill-btn pill-btn--sm" onClick={onOpenAccounts}><KeyRound size={12} /><span>Link YouTube / Invidious</span></button>}
              {PLUGINS_ENABLED && onOpenPlugins && <button type="button" className="pill-btn pill-btn--sm" onClick={onOpenPlugins}><Puzzle size={12} /><span>Local Library</span></button>}
            </div>
          )}
        </div>
      )}

      <div className="preset-pills-row">
        {Object.keys(EQ_PRESETS).map((name) => (
          <button key={name} type="button" className={`pill-btn pill-btn--sm ${eq.preset === name ? "pill-btn--accent" : ""}`} onClick={() => applyPreset(name)}>{name}</button>
        ))}
        {PLUGINS_ENABLED && extraPresets.map((p) => (
          <button key={`plugin:${p.pluginName ?? ""}:${p.name}`} type="button" className={`pill-btn pill-btn--sm ${eq.preset === p.name ? "pill-btn--accent" : ""}`}
            title={p.pluginName ? `Provided by ${p.pluginName}` : undefined} onClick={() => applyPreset(p.name, p.bands, p.preampDb)}>
            <Puzzle size={12} /><span>{p.name}</span>
          </button>
        ))}
      </div>

      <div className="eq-deck">
        <canvas ref={canvasRef} className="eq-curve-canvas" aria-label="Frequency response curve" />
        <div className="eq-sliders-grid">
          {EQ_FREQUENCIES.map((hz, i) => {
            const rawVal = eq.bands[i] ?? 0;
            const val = Math.max(-12, Math.min(12, Number.isFinite(rawVal) ? rawVal : 0));
            const pct = ((val + 12) / 24) * 100;
            const release = (e: React.PointerEvent<HTMLDivElement>) => {
              if (draggingBandRef.current === i && faderPointerIdRef.current === e.pointerId) {
                draggingBandRef.current = null;
                faderPointerIdRef.current = null;
                const pending = pendingDragRef.current;
                cancelPendingDrag();
                if (pending && pending.index === i) updateBand(pending.index, pending.db);
              }
              if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
            };
            return (
              <div key={hz} className="eq-band-col">
                <span className="mono-num eq-band-val">{val > 0 ? `+${val.toFixed(1)}` : val.toFixed(1)}</span>
                <div className="eq-fader-track" role="slider" tabIndex={0} aria-orientation="vertical" aria-label={`${fmtFreq(hz)} Hz band`}
                  aria-valuemin={-12} aria-valuemax={12} aria-valuenow={val} aria-valuetext={`${val > 0 ? `+${val.toFixed(1)}` : val.toFixed(1)} dB`} title="Drag to adjust · Double-click to reset to 0 dB"
                  onDoubleClick={() => updateBand(i, 0)}
                  onPointerDown={(e) => {
                    if (faderPointerIdRef.current !== null) return;
                    faderPointerIdRef.current = e.pointerId;
                    draggingBandRef.current = i;
                    e.currentTarget.setPointerCapture(e.pointerId);
                    onFader(i, e.currentTarget, e.clientY, true);
                  }}
                  onPointerMove={(e) => { if (draggingBandRef.current === i && faderPointerIdRef.current === e.pointerId) onFader(i, e.currentTarget, e.clientY); }}
                  onPointerUp={release} onPointerCancel={release}
                  onKeyDown={(e) => {
                    const next = e.key === "ArrowUp" || e.key === "ArrowRight" ? val + 0.5 : e.key === "ArrowDown" || e.key === "ArrowLeft" ? val - 0.5
                      : e.key === "Home" ? -12 : e.key === "End" ? 12 : e.key === "0" ? 0 : null;
                    if (next !== null) { e.preventDefault(); e.stopPropagation(); updateBand(i, next); }
                  }}>
                  <span className="eq-fader-zero" aria-hidden="true" />
                  <div className="eq-fader-fill" style={{ bottom: val >= 0 ? "50%" : `${pct}%`, height: `${Math.abs(pct - 50)}%` }} />
                  <div className="eq-fader-thumb" style={{ bottom: `${pct}%` }} />
                </div>
                <span className="mono-num eq-band-hz">{fmtFreq(hz)}</span>
              </div>
            );
          })}
        </div>
      </div>

      <div className="glass-raised dsp-rack">
        <div className="dsp-module">
          <div className="dsp-module__head">
            <span className="dsp-module__title"><Volume2 size={14} aria-hidden="true" /><span>Preamp &amp; Headroom</span></span>
            <span className="mono-num dsp-module__val">
              {preampDb > 0 ? `+${preampDb.toFixed(1)}` : preampDb.toFixed(1)} dB
              {autoHeadroom && Math.abs(effPreamp - preampDb) > 0.05 ? ` (${effPreamp.toFixed(1)} eff)` : ""}
            </span>
          </div>
          <CadenceSlider ariaLabel="Preamp gain in decibels" min={DSP_LIMITS.preampMin} max={DSP_LIMITS.preampMax} step={0.5} defaultValue={0} value={preampDb}
            formatValue={(v) => `${v > 0 ? "+" : ""}${v.toFixed(1)} dB`} onChange={(v) => onChangeEq({ ...eq, preampDb: v })} />
          <div className="dsp-toggle-row">
            <span className="dsp-module__hint">Auto headroom compensation before peak limiter</span>
            <CadenceSwitch size="sm" checked={autoHeadroom} onChange={(v) => onChangeEq({ ...eq, autoHeadroom: v })} ariaLabel="Auto headroom compensation" />
          </div>
        </div>

        <div className="dsp-module">
          <div className="dsp-module__head">
            <span className="dsp-module__title"><AudioLines size={14} aria-hidden="true" /><span>Spatial Stereo Width</span></span>
            <span className="mono-num dsp-module__val">{Math.round((eq.spatialWidth ?? 0) * 100)}%</span>
          </div>
          <CadenceSlider ariaLabel="Spatial stereo width" min={0} max={100} step={5} defaultValue={0}
            value={Math.round((eq.spatialWidth ?? 0) * 100)} formatValue={(v) => `${v}%`}
            onChange={(v) => onChangeEq({ ...eq, spatialWidth: v / 100 })} />
          <span className="dsp-module__hint">Zero-phase Mid/Side stage widener (mono-sum safe)</span>
        </div>

        <div className="dsp-module">
          <div className="dsp-module__head">
            <span className="dsp-module__title"><Gauge size={14} aria-hidden="true" /><span>Tempo &amp; Tape Pitch</span></span>
            <span className="mono-num dsp-module__val">{(eq.playbackRate ?? 1).toFixed(2)}×</span>
          </div>
          <div className="dsp-pills-row">
            {[0.8, 0.9, 1.0, 1.15, 1.25].map((rate) => (
              <button key={rate} type="button" className={`pill-btn pill-btn--sm ${Math.abs((eq.playbackRate ?? 1) - rate) < 0.01 ? "pill-btn--accent" : ""}`}
                onClick={() => onChangeEq({ ...eq, playbackRate: rate })}>{rate === 0.8 ? "0.8× Slowed" : rate === 1 ? "1.0× Studio" : `${rate}×`}</button>
            ))}
          </div>
          <div className="dsp-toggle-row">
            <span className="dsp-module__hint">Preserve vocal pitch (off for analog tape feel)</span>
            <CadenceSwitch size="sm" checked={eq.preservesPitch ?? true} onChange={(v) => onChangeEq({ ...eq, preservesPitch: v })} ariaLabel="Preserve vocal pitch" />
          </div>
        </div>

        <div className="dsp-module">
          <div className="dsp-module__head">
            <span className="dsp-module__title"><Radio size={14} aria-hidden="true" /><span>Track Crossfade</span></span>
            <span className="mono-num dsp-module__val">{(eq.crossfadeSec ?? 0) === 0 ? "Off" : `${eq.crossfadeSec}s`}</span>
          </div>
          <div className="dsp-pills-row">
            {[0, 2, 4, 6, 8, 12].map((sec) => (
              <button key={sec} type="button" className={`pill-btn pill-btn--sm ${(eq.crossfadeSec ?? 0) === sec ? "pill-btn--accent" : ""}`}
                onClick={() => onChangeEq({ ...eq, crossfadeSec: sec })}>{sec === 0 ? "Off" : `${sec}s`}</button>
            ))}
          </div>
          <div className="dsp-toggle-row">
            <span className="dsp-module__hint dsp-module__hint--icon"><ShieldCheck size={13} aria-hidden="true" /><span>Mastering peak limiter</span></span>
            <CadenceSwitch size="sm" checked={eq.limiter !== false} onChange={(v) => onChangeEq({ ...eq, limiter: v })} ariaLabel="Mastering peak limiter" />
          </div>
        </div>
      </div>
    </div>
  );
});
