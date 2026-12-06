import { useEffect, useRef } from "react";
import { RotateCcw, Sliders } from "lucide-react";
import { EqConfig } from "../api/bridge";
import { EQ_FREQUENCIES, EQ_PRESETS } from "../audio/AudioEngine";

interface EqualizerViewProps {
  eq: EqConfig;
  onChangeEq: (next: EqConfig) => void;
}

function formatFreq(hz: number): string {
  return hz >= 1000 ? `${hz / 1000}k` : `${hz}`;
}

export function EqualizerView({ eq, onChangeEq }: EqualizerViewProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = canvas.clientWidth || 720;
    const h = canvas.clientHeight || 130;
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const style = getComputedStyle(document.documentElement);
    const accent = style.getPropertyValue("--accent").trim() || "#e87a3e";
    const muted = style.getPropertyValue("--ink-muted").trim() || "#999";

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

    const pts = eq.bands.map((db, i) => {
      const x = 28 + (i / (eq.bands.length - 1)) * (w - 56);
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
  }, [eq]);

  const updateBand = (index: number, db: number) => {
    const rounded = Math.round(Math.max(-12, Math.min(12, db)) * 2) / 2;
    const nextBands = eq.bands.map((v, i) => (i === index ? rounded : v));
    onChangeEq({ ...eq, preset: "Custom", bands: nextBands });
  };

  const applyPreset = (name: string) => {
    const values = EQ_PRESETS[name];
    if (!values) return;
    onChangeEq({ ...eq, enabled: true, preset: name, bands: [...values] });
  };

  const handleFaderPointer = (
    index: number,
    el: HTMLDivElement,
    clientY: number,
  ) => {
    const rect = el.getBoundingClientRect();
    const norm = 1 - Math.min(1, Math.max(0, (clientY - rect.top) / rect.height));
    const db = (norm - 0.5) * 24;
    updateBand(index, db);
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

        <div style={{ display: "flex", gap: 8 }}>
          <button
            type="button"
            className={`pill-btn ${eq.enabled ? "pill-btn--accent" : ""}`}
            onClick={() => onChangeEq({ ...eq, enabled: !eq.enabled })}
          >
            <Sliders size={14} />
            <span>{eq.enabled ? "EQ Active" : "EQ Bypassed"}</span>
          </button>

          <button
            type="button"
            className="pill-btn"
            onClick={() => applyPreset("Flat")}
          >
            <RotateCcw size={14} />
            <span>Reset Flat</span>
          </button>
        </div>
      </div>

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
                    e.currentTarget.setPointerCapture(e.pointerId);
                    handleFaderPointer(i, e.currentTarget, e.clientY);
                  }}
                  onPointerMove={(e) => {
                    if (e.buttons === 0) return;
                    handleFaderPointer(i, e.currentTarget, e.clientY);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "ArrowUp") {
                      e.preventDefault();
                      updateBand(i, val + 0.5);
                    } else if (e.key === "ArrowDown") {
                      e.preventDefault();
                      updateBand(i, val - 0.5);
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
    </div>
  );
}
