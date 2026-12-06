import { Check, Pause, Play, Sparkles } from "lucide-react";
import { ShaderConfig } from "../api/bridge";
import { SHADER_PRESETS } from "../shaders/ShaderEngine";
import { THEME_WORLDS } from "../themes/themes";

interface ThemesShadersViewProps {
  activeThemeId: string;
  shader: ShaderConfig;
  onSelectTheme: (themeId: string) => void;
  onChangeShader: (next: ShaderConfig) => void;
}

export function ThemesShadersView({
  activeThemeId,
  shader,
  onSelectTheme,
  onChangeShader,
}: ThemesShadersViewProps) {
  return (
    <div>
      <div className="view-header">
        <div>
          <h1 className="view-title">Themes & Audio Shaders</h1>
          <p className="view-subtitle">
            12 art-directed theme worlds and 12 live GLSL ES 3.00 shaders driven by your audio spectrum
          </p>
        </div>

        <button
          type="button"
          className={`pill-btn ${shader.paused ? "" : "pill-btn--accent"}`}
          onClick={() => onChangeShader({ ...shader, paused: !shader.paused })}
        >
          {shader.paused ? <Play size={14} /> : <Pause size={14} />}
          <span>{shader.paused ? "Motion Paused" : "Shader Running"}</span>
        </button>
      </div>

      {/* Live Shader Controls */}
      <div
        className="glass-raised"
        style={{
          padding: 16,
          marginBottom: 22,
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))",
          gap: 18,
        }}
      >
        <label style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12.5, fontWeight: 600 }}>
            <span>Audio Reactivity</span>
            <span className="mono-num">{Math.round(shader.reactivity * 100)}%</span>
          </div>
          <input
            type="range"
            min={0}
            max={1.5}
            step={0.05}
            value={shader.reactivity}
            onChange={(e) => onChangeShader({ ...shader, reactivity: parseFloat(e.target.value) })}
            style={{ accentColor: "var(--accent)", cursor: "pointer" }}
          />
        </label>

        <label style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12.5, fontWeight: 600 }}>
            <span>Shader Flow Speed</span>
            <span className="mono-num">{shader.speed.toFixed(1)}x</span>
          </div>
          <input
            type="range"
            min={0.2}
            max={2.2}
            step={0.1}
            value={shader.speed}
            onChange={(e) => onChangeShader({ ...shader, speed: parseFloat(e.target.value) })}
            style={{ accentColor: "var(--accent)", cursor: "pointer" }}
          />
        </label>

        <label style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12.5, fontWeight: 600 }}>
            <span>Surface Frost Blur</span>
            <span className="mono-num">{shader.frost}px</span>
          </div>
          <input
            type="range"
            min={8}
            max={28}
            step={2}
            value={Math.min(28, shader.frost)}
            onChange={(e) => onChangeShader({ ...shader, frost: parseInt(e.target.value, 10) })}
            style={{ accentColor: "var(--accent)", cursor: "pointer" }}
          />
        </label>
      </div>

      <section style={{ marginBottom: 26 }}>
        <div className="section-heading">
          <span>Theme Worlds (12)</span>
        </div>

        <div className="swatch-grid">
          {THEME_WORLDS.map((theme) => {
            const active = theme.id === activeThemeId;
            return (
              <button
                key={theme.id}
                type="button"
                className={`theme-card ${active ? "theme-card--active" : ""}`}
                onClick={() => onSelectTheme(theme.id)}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <div className="swatch-dots">
                    {theme.swatches.map((hex, i) => (
                      <span
                        key={i}
                        className="swatch-dot"
                        style={{ background: hex }}
                      />
                    ))}
                  </div>
                  {active && (
                    <span
                      style={{
                        width: 22,
                        height: 22,
                        borderRadius: "9999px",
                        background: "var(--accent)",
                        color: "var(--accent-ink)",
                        display: "inline-flex",
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      <Check size={13} strokeWidth={2.8} />
                    </span>
                  )}
                </div>

                <div style={{ fontWeight: 700, fontSize: 14 }}>{theme.name}</div>
                <div style={{ fontSize: 12, color: "var(--ink-muted)", marginTop: 3 }}>
                  {theme.tagline}
                </div>
              </button>
            );
          })}
        </div>
      </section>

      <section>
        <div className="section-heading">
          <span>GPU Shaders (12)</span>
        </div>

        <div className="swatch-grid">
          {SHADER_PRESETS.map((preset) => {
            const active = preset.id === shader.id;
            return (
              <button
                key={preset.id}
                type="button"
                className={`theme-card ${active ? "theme-card--active" : ""}`}
                onClick={() => onChangeShader({ ...shader, id: preset.id })}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    marginBottom: 8,
                  }}
                >
                  <span
                    className="provider-pill"
                    style={
                      active
                        ? { background: "var(--accent)", color: "var(--accent-ink)" }
                        : undefined
                    }
                  >
                    <Sparkles size={11} />
                    <span>GLSL</span>
                  </span>
                  {active && <Check size={15} style={{ color: "var(--accent)" }} />}
                </div>
                <div style={{ fontWeight: 700, fontSize: 14 }}>{preset.name}</div>
                <div style={{ fontSize: 12, color: "var(--ink-muted)", marginTop: 3 }}>
                  {preset.description}
                </div>
              </button>
            );
          })}
        </div>
      </section>
    </div>
  );
}
