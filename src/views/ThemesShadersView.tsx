import { memo, useMemo, useState } from "react";
import {
  Activity,
  Check,
  Droplets,
  Gauge,
  Layers,
  Moon,
  Pause,
  Play,
  Plus,
  RotateCcw,
  Sparkles,
  Sun,
  Trash2,
  Wand2,
} from "lucide-react";
import {
  AppearanceConfig,
  BeatMotion,
  CornerScale,
  CustomThemePreset,
  MaterialStyle,
  PerformanceMode,
  ShaderConfig,
  UiDensity,
} from "../api/bridge";
import { getAllShaderPresets, SHADER_PRESETS } from "../shaders/presets";
import {
  CURATED_ACCENT_CHIPS,
  getAllThemes,
  measureHexContrast,
} from "../themes/themes";

interface ThemesShadersViewProps {
  activeThemeId: string;
  shader: ShaderConfig;
  appearance: AppearanceConfig;
  onSelectTheme: (themeId: string) => void;
  onChangeShader: (next: ShaderConfig) => void;
  onChangeAppearance: (next: AppearanceConfig) => void;
  onSaveCustomTheme: (preset: CustomThemePreset) => void;
  onDeleteCustomTheme: (id: string) => void;
}

const MATERIALS: Array<{ id: MaterialStyle; name: string; hint: string }> = [
  { id: "liquid-glass", name: "Liquid Glass", hint: "Refractive rims + pointer catchlight" },
  { id: "frosted", name: "Frosted Studio", hint: "Soft acrylic blur & balanced opacity" },
  { id: "crystal", name: "Crystal Clear", hint: "High translucency + bright glass edge" },
  { id: "smoked", name: "Smoked Glass", hint: "Deep studio tint for crisp contrast" },
  { id: "solid", name: "Solid Crisp", hint: "Zero blur — maximum GPU efficiency" },
];

const PERF_MODES: Array<{ id: PerformanceMode; label: string; detail: string }> = [
  { id: "eco", label: "Eco", detail: "30 fps · low GPU & RAM" },
  { id: "balanced", label: "Balanced", detail: "Adaptive 36–60 fps" },
  { id: "ultra", label: "Ultra", detail: "60 fps · native crispness" },
];

export const ThemesShadersView = memo(function ThemesShadersView({
  activeThemeId,
  shader,
  appearance,
  onSelectTheme,
  onChangeShader,
  onChangeAppearance,
  onSaveCustomTheme,
  onDeleteCustomTheme,
}: ThemesShadersViewProps) {
  const [themeFilter, setThemeFilter] = useState<"all" | "dark" | "light" | "custom">("all");
  const [shaderFilter, setShaderFilter] = useState<"all" | "glass" | "organic" | "optical" | "audio">("all");
  const [builderOpen, setBuilderOpen] = useState(false);

  // Custom Theme Studio builder state
  const [draftName, setDraftName] = useState("");
  const [draftPolarity, setDraftPolarity] = useState<"dark" | "light">("dark");
  const [draftBase, setDraftBase] = useState("#0c1420");
  const [draftAccent, setDraftAccent] = useState("#38bdf8");
  const [draftSecondary, setDraftSecondary] = useState("#7dd3fc");
  const [draftShader, setDraftShader] = useState("liquid-glass");

  const allThemes = useMemo(
    () => getAllThemes(appearance.customThemes),
    [appearance.customThemes],
  );

  const effectiveThemeFilter =
    themeFilter === "custom" && appearance.customThemes.length === 0 ? "all" : themeFilter;

  const filteredThemes = useMemo(() => {
    if (effectiveThemeFilter === "all") return allThemes;
    if (effectiveThemeFilter === "custom") return allThemes.filter((t) => t.custom);
    return allThemes.filter((t) => t.polarity === effectiveThemeFilter);
  }, [allThemes, effectiveThemeFilter]);

  const allShaders = getAllShaderPresets();
  const filteredShaders = useMemo(() => {
    if (shaderFilter === "all") return allShaders;
    return allShaders.filter((s) => s.category === shaderFilter);
  }, [shaderFilter, allShaders]);

  const draftContrast = useMemo(
    () => measureHexContrast(draftAccent, draftPolarity === "light" ? "#eef3f7" : draftBase),
    [draftAccent, draftBase, draftPolarity],
  );

  const handleSaveDraft = () => {
    const cleanName = draftName.trim() || `Custom ${appearance.customThemes.length + 1}`;
    const uid =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID().slice(0, 8)
        : Math.random().toString(36).slice(2, 10);
    const preset: CustomThemePreset = {
      id: `custom-${Date.now()}-${uid}`,
      name: cleanName,
      polarity: draftPolarity,
      accent: draftAccent,
      base: draftBase,
      secondary: draftSecondary,
      defaultShader: draftShader,
    };
    onSaveCustomTheme(preset);
    setDraftName("");
    setBuilderOpen(false);
    setThemeFilter("all");
  };

  return (
    <div>
      <div className="view-header">
        <div>
          <h1 className="view-title">Appearance, Liquid Glass & Shaders</h1>
          <p className="view-subtitle">
            {allThemes.length} theme worlds, custom theme studio, Apple Liquid Glass optics, and {allShaders.length} GPU shaders
          </p>
        </div>

        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button
            type="button"
            className="pill-btn"
            onClick={() => setBuilderOpen((v) => !v)}
          >
            <Wand2 size={14} />
            <span>{builderOpen ? "Close Studio" : "Create Custom Theme"}</span>
          </button>
          <button
            type="button"
            className={`pill-btn ${shader.paused ? "" : "pill-btn--accent"}`}
            onClick={() => onChangeShader({ ...shader, paused: !shader.paused })}
          >
            {shader.paused ? <Play size={14} /> : <Pause size={14} />}
            <span>{shader.paused ? "Motion Paused" : "Shader Running"}</span>
          </button>
        </div>
      </div>

      {/* Material Surface Selector & Efficiency Mode */}
      <section style={{ marginBottom: 22 }}>
        <div
          className="glass-raised"
          style={{
            padding: 18,
            display: "flex",
            flexDirection: "column",
            gap: 18,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 12 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 700, fontSize: 14 }}>
              <Droplets size={16} style={{ color: "var(--accent)" }} />
              <span>Glass Material Surface</span>
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--ink-muted)", fontWeight: 600 }}>
                <Gauge size={13} />
                Render Efficiency
              </span>
              <div className="pill-tabs" role="radiogroup" aria-label="Render efficiency mode">
                {PERF_MODES.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    title={m.detail}
                    className={`pill-tab ${appearance.performanceMode === m.id ? "pill-tab--active" : ""}`}
                    onClick={() => onChangeAppearance({ ...appearance, performanceMode: m.id })}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="material-grid">
            {MATERIALS.map((mat) => {
              const active = appearance.material === mat.id;
              return (
                <button
                  key={mat.id}
                  type="button"
                  className={`theme-card ${active ? "theme-card--active" : ""}`}
                  style={{ padding: "11px 13px" }}
                  onClick={() => onChangeAppearance({ ...appearance, material: mat.id })}
                >
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 4 }}>
                    <span style={{ fontWeight: 700, fontSize: 13 }}>{mat.name}</span>
                    {active && <Check size={14} style={{ color: "var(--accent)" }} />}
                  </div>
                  <div style={{ fontSize: 11.5, color: "var(--ink-muted)" }}>{mat.hint}</div>
                </button>
              );
            })}
          </div>

          {/* Live Optical Glass & Shader Sliders */}
          <div className="studio-grid">
            <label style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12.5, fontWeight: 600 }}>
                <span>Glass Frost Blur</span>
                <span className="mono-num">
                  {appearance.material === "solid" ? "Off" : `${Math.min(26, shader.frost)}px`}
                </span>
              </div>
              <input
                type="range"
                min={6}
                max={26}
                step={2}
                disabled={appearance.material === "solid"}
                value={Math.min(26, shader.frost)}
                onChange={(e) => onChangeShader({ ...shader, frost: parseInt(e.target.value, 10) })}
                style={{ accentColor: "var(--accent)", cursor: "pointer" }}
              />
            </label>

            <label style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12.5, fontWeight: 600 }}>
                <span>Glass Tint Density</span>
                <span className="mono-num">{Math.round(appearance.glassClarity * 100)}%</span>
              </div>
              <input
                type="range"
                min={0.25}
                max={1.0}
                step={0.03}
                disabled={appearance.material === "solid"}
                value={appearance.glassClarity}
                onChange={(e) =>
                  onChangeAppearance({ ...appearance, glassClarity: parseFloat(e.target.value) })
                }
                style={{ accentColor: "var(--accent)", cursor: "pointer" }}
              />
            </label>

            <label style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12.5, fontWeight: 600 }}>
                <span>Liquid Specular Sheen</span>
                <span className="mono-num">{Math.round(appearance.specularSheen * 100)}%</span>
              </div>
              <input
                type="range"
                min={0}
                max={1.0}
                step={0.05}
                value={appearance.specularSheen}
                onChange={(e) =>
                  onChangeAppearance({ ...appearance, specularSheen: parseFloat(e.target.value) })
                }
                style={{ accentColor: "var(--accent)", cursor: "pointer" }}
              />
            </label>
          </div>

          <div className="studio-grid studio-grid--two">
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
          </div>

          {/* Geometry, Density & Accent Override Row */}
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 14 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 14, flexWrap: "wrap" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <Layers size={14} style={{ color: "var(--ink-muted)" }} />
                <span style={{ fontSize: 12, fontWeight: 600, color: "var(--ink-muted)" }}>Corners</span>
                <div className="pill-tabs">
                  {(
                    [
                      { id: "soft", label: "Soft" },
                      { id: "apple", label: "Apple" },
                      { id: "pill", label: "Ultra Pill" },
                    ] as Array<{ id: CornerScale; label: string }>
                  ).map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      className={`pill-tab ${appearance.cornerScale === c.id ? "pill-tab--active" : ""}`}
                      onClick={() => onChangeAppearance({ ...appearance, cornerScale: c.id })}
                    >
                      {c.label}
                    </button>
                  ))}
                </div>
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span style={{ fontSize: 12, fontWeight: 600, color: "var(--ink-muted)" }}>Density</span>
                <div className="pill-tabs">
                  {(
                    [
                      { id: "comfortable", label: "Comfortable" },
                      { id: "compact", label: "Compact" },
                    ] as Array<{ id: UiDensity; label: string }>
                  ).map((d) => (
                    <button
                      key={d.id}
                      type="button"
                      className={`pill-tab ${appearance.density === d.id ? "pill-tab--active" : ""}`}
                      onClick={() => onChangeAppearance({ ...appearance, density: d.id })}
                    >
                      {d.label}
                    </button>
                  ))}
                </div>
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <Activity size={14} style={{ color: "var(--accent)" }} />
                <span style={{ fontSize: 12, fontWeight: 600, color: "var(--ink-muted)" }}>UI Beat Motion</span>
                <div className="pill-tabs" role="radiogroup" aria-label="UI Beat Motion">
                  {(
                    [
                      { id: "off", label: "Off" },
                      { id: "subtle", label: "Subtle" },
                      { id: "pulse", label: "Pulse" },
                      { id: "bounce", label: "Bounce" },
                    ] as Array<{ id: BeatMotion; label: string }>
                  ).map((b) => (
                    <button
                      key={b.id}
                      type="button"
                      className={`pill-tab ${appearance.beatMotion === b.id ? "pill-tab--active" : ""}`}
                      onClick={() => onChangeAppearance({ ...appearance, beatMotion: b.id })}
                    >
                      {b.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div className="color-chip-row">
              <span style={{ fontSize: 12, fontWeight: 600, color: "var(--ink-muted)" }}>Accent Tint</span>
              {CURATED_ACCENT_CHIPS.slice(0, 7).map((chip) => (
                <button
                  key={chip.hex}
                  type="button"
                  title={chip.name}
                  aria-label={`Set accent tint to ${chip.name}`}
                  className={`color-chip ${appearance.customAccent.toLowerCase() === chip.hex.toLowerCase() ? "color-chip--active" : ""}`}
                  style={{ background: chip.hex }}
                  onClick={() => onChangeAppearance({ ...appearance, customAccent: chip.hex })}
                />
              ))}
              <label className="color-well" title="Pick any custom accent color">
                <input
                  type="color"
                  aria-label="Custom accent color"
                  value={appearance.customAccent || "#38bdf8"}
                  onChange={(e) => onChangeAppearance({ ...appearance, customAccent: e.target.value })}
                />
                <span>Custom</span>
              </label>
              {appearance.customAccent && (
                <button
                  type="button"
                  className="pill-btn pill-btn--ghost"
                  style={{ minHeight: 28, padding: "4px 10px", fontSize: 12 }}
                  onClick={() => onChangeAppearance({ ...appearance, customAccent: "" })}
                >
                  <RotateCcw size={12} />
                  <span>Reset</span>
                </button>
              )}
            </div>
          </div>
        </div>
      </section>

      {/* Expandable Custom Theme Studio Builder */}
      {builderOpen && (
        <section style={{ marginBottom: 24 }}>
          <div className="glass-raised" style={{ padding: 18, display: "flex", flexDirection: "column", gap: 14 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 10 }}>
              <div>
                <div style={{ fontWeight: 700, fontSize: 15 }}>Custom Theme Builder</div>
                <div style={{ fontSize: 12, color: "var(--ink-muted)" }}>
                  Craft and save your own theme preset with automatic WCAG contrast clamping
                </div>
              </div>
              <span className="provider-pill">
                Contrast {draftContrast.toFixed(1)}:1 {draftContrast >= 4.5 ? "· WCAG AA" : "· Auto-clamped on save"}
              </span>
            </div>

            <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10 }}>
              <input
                type="text"
                className="pill-input"
                placeholder="Theme name (e.g., Tokyo Midnight)"
                value={draftName}
                onChange={(e) => setDraftName(e.target.value)}
                style={{ flex: "1 1 200px" }}
              />

              <div className="pill-tabs">
                <button
                  type="button"
                  className={`pill-tab ${draftPolarity === "dark" ? "pill-tab--active" : ""}`}
                  onClick={() => {
                    setDraftPolarity("dark");
                    setDraftBase("#0c1420");
                  }}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                    <Moon size={12} /> Dark
                  </span>
                </button>
                <button
                  type="button"
                  className={`pill-tab ${draftPolarity === "light" ? "pill-tab--active" : ""}`}
                  onClick={() => {
                    setDraftPolarity("light");
                    setDraftBase("#edf4f8");
                  }}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                    <Sun size={12} /> Light
                  </span>
                </button>
              </div>

              <label className="color-well">
                <input
                  type="color"
                  value={draftBase}
                  onChange={(e) => setDraftBase(e.target.value)}
                />
                <span>Ground</span>
              </label>

              <label className="color-well">
                <input
                  type="color"
                  value={draftAccent}
                  onChange={(e) => setDraftAccent(e.target.value)}
                />
                <span>Accent</span>
              </label>

              <label className="color-well">
                <input
                  type="color"
                  value={draftSecondary}
                  onChange={(e) => setDraftSecondary(e.target.value)}
                />
                <span>Glow</span>
              </label>

              <select
                aria-label="Default shader for custom theme"
                className="pill-input"
                value={draftShader}
                onChange={(e) => setDraftShader(e.target.value)}
                style={{ minWidth: 165, cursor: "pointer" }}
              >
                {SHADER_PRESETS.map((s) => (
                  <option
                    key={s.id}
                    value={s.id}
                    style={{ background: "var(--bg-elevated)", color: "var(--ink)" }}
                  >
                    {s.name}
                  </option>
                ))}
              </select>

              <button
                type="button"
                className="pill-btn pill-btn--accent"
                onClick={handleSaveDraft}
              >
                <Plus size={14} />
                <span>Save & Apply</span>
              </button>
            </div>
          </div>
        </section>
      )}

      {/* Theme Worlds Gallery */}
      <section style={{ marginBottom: 26 }}>
        <div className="section-heading">
          <span>Theme Worlds ({filteredThemes.length})</span>
          <div className="pill-tabs" role="tablist" aria-label="Filter themes">
            {(
              [
                { id: "all", label: `All (${allThemes.length})` },
                { id: "dark", label: "Dark" },
                { id: "light", label: "Light" },
                ...(appearance.customThemes.length > 0
                  ? [{ id: "custom" as const, label: `Custom (${appearance.customThemes.length})` }]
                  : []),
              ] as Array<{ id: "all" | "dark" | "light" | "custom"; label: string }>
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                className={`pill-tab ${effectiveThemeFilter === tab.id ? "pill-tab--active" : ""}`}
                onClick={() => setThemeFilter(tab.id)}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        <div className="swatch-grid">
          {filteredThemes.map((theme) => {
            const active = theme.id === activeThemeId;
            return (
              <div
                key={theme.id}
                role="button"
                tabIndex={0}
                className={`theme-card ${active ? "theme-card--active" : ""}`}
                onClick={() => onSelectTheme(theme.id)}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget) return;
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    e.stopPropagation();
                    onSelectTheme(theme.id);
                  }
                }}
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
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    {theme.custom && (
                      <button
                        type="button"
                        className="icon-circle"
                        aria-label={`Delete custom theme ${theme.name}`}
                        title="Delete custom theme"
                        style={{ width: 24, height: 24 }}
                        onClick={(e) => {
                          e.stopPropagation();
                          onDeleteCustomTheme(theme.id);
                        }}
                      >
                        <Trash2 size={12} />
                      </button>
                    )}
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
                </div>

                <div style={{ fontWeight: 700, fontSize: 14 }}>{theme.name}</div>
                <div style={{ fontSize: 12, color: "var(--ink-muted)", marginTop: 3 }}>
                  {theme.tagline}
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* GPU Shaders Gallery */}
      <section>
        <div className="section-heading">
          <span>GPU Shaders ({filteredShaders.length})</span>
          <div className="pill-tabs" role="tablist" aria-label="Filter shaders">
            {(
              [
                { id: "all", label: `All (${SHADER_PRESETS.length})` },
                { id: "glass", label: "Liquid Glass" },
                { id: "organic", label: "Organic" },
                { id: "optical", label: "Optical" },
                { id: "audio", label: "FFT Audio" },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                className={`pill-tab ${shaderFilter === tab.id ? "pill-tab--active" : ""}`}
                onClick={() => setShaderFilter(tab.id)}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        <div className="swatch-grid">
          {filteredShaders.map((preset) => {
            const active = preset.id === shader.id;
            return (
              <button
                key={preset.id}
                type="button"
                className={`theme-card ${active ? "theme-card--active" : ""}`}
                onClick={() => onChangeShader({ ...shader, id: preset.id, paused: false })}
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
});
