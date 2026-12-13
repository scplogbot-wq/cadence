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
  Sun,
  Trash2,
  Wand2,
  Waves,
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
import { CadenceSelect, CadenceSlider } from "../components/CadenceControls";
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
  { id: "liquid-glass", name: "Liquid Glass", hint: "Refractive rims and catchlight" },
  { id: "frosted", name: "Frosted Studio", hint: "Balanced studio acrylic blur" },
  { id: "crystal", name: "Crystal Clear", hint: "High clarity and bright edge" },
  { id: "smoked", name: "Smoked Glass", hint: "Deep tint for higher contrast" },
  { id: "solid", name: "Solid Crisp", hint: "No blur, lowest GPU load" },
];

const PERF_MODES: Array<{ id: PerformanceMode; label: string; detail: string }> = [
  { id: "eco", label: "Eco", detail: "30 fps · low GPU & RAM" },
  { id: "balanced", label: "Balanced", detail: "Adaptive 36–60 fps" },
  { id: "ultra", label: "Ultra", detail: "60 fps · native crispness" },
];

const SHADER_CATEGORY_META: Record<
  string,
  { label: string; icon: typeof Droplets }
> = {
  glass: { label: "Glass", icon: Droplets },
  organic: { label: "Organic", icon: Waves },
  optical: { label: "Optical", icon: Sun },
  audio: { label: "FFT Audio", icon: Activity },
};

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

  const shaderSelectOptions = useMemo(
    () => SHADER_PRESETS.map((s) => ({ value: s.id, label: s.name })),
    [],
  );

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
    <div className="view-stack">
      <div className="view-header">
        <div className="view-header__copy">
          <h1 className="view-title">Themes &amp; Shaders</h1>
          <p className="view-subtitle">
            Theme worlds, glass optics, and audio-reactive backdrops
          </p>
        </div>

        <div className="view-header__actions">
          <button
            type="button"
            className="pill-btn pill-btn--sm"
            onClick={() => setBuilderOpen((v) => !v)}
          >
            <Wand2 size={13} />
            <span>{builderOpen ? "Close Studio" : "Custom Theme"}</span>
          </button>
          <button
            type="button"
            className={`pill-btn pill-btn--sm ${shader.paused ? "" : "pill-btn--accent"}`}
            onClick={() => onChangeShader({ ...shader, paused: !shader.paused })}
          >
            {shader.paused ? <Play size={13} /> : <Pause size={13} />}
            <span>{shader.paused ? "Motion Paused" : "Backdrop Live"}</span>
          </button>
        </div>
      </div>

      {/* Material Surface & Optical Controls */}
      <section className="view-section">
        <div className="glass-raised panel-card panel-card--optics">
          <div className="optics-header">
            <div className="optics-title">
              <Droplets size={15} className="accent-icon" aria-hidden="true" />
              <span>Glass Surface</span>
            </div>

            <div className="optics-perf-group">
              <span className="optics-label">
                <Gauge size={13} aria-hidden="true" />
                <span>Render Efficiency</span>
              </span>
              <div className="pill-tabs" role="radiogroup" aria-label="Render efficiency mode">
                {PERF_MODES.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    role="radio"
                    aria-checked={appearance.performanceMode === m.id}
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
                  className={`theme-card theme-card--compact ${active ? "theme-card--active" : ""}`}
                  onClick={() => onChangeAppearance({ ...appearance, material: mat.id })}
                >
                  <div className="theme-card__head">
                    <span className="theme-card__name theme-card__name--sm">{mat.name}</span>
                    {active && <Check size={14} className="accent-icon" aria-hidden="true" />}
                  </div>
                  <div className="theme-card__tagline">{mat.hint}</div>
                </button>
              );
            })}
          </div>

          {/* Pointer-Captured Apple-Style Optical Sliders */}
          <div className="studio-grid">
            <div className="slider-field">
              <div className="slider-field__head">
                <span>Glass Frost Blur</span>
                <span className="mono-num slider-field__val">
                  {appearance.material === "solid" ? "Off" : `${Math.min(26, shader.frost)}px`}
                </span>
              </div>
              <CadenceSlider
                ariaLabel="Glass frost blur radius"
                min={6}
                max={26}
                step={2}
                defaultValue={18}
                disabled={appearance.material === "solid"}
                value={Math.min(26, shader.frost)}
                formatValue={(v) => `${v}px`}
                onChange={(next) => onChangeShader({ ...shader, frost: next })}
              />
            </div>

            <div className="slider-field">
              <div className="slider-field__head">
                <span>Glass Tint Density</span>
                <span className="mono-num slider-field__val">
                  {Math.round(appearance.glassClarity * 100)}%
                </span>
              </div>
              <CadenceSlider
                ariaLabel="Glass tint density"
                min={25}
                max={100}
                step={3}
                defaultValue={54}
                disabled={appearance.material === "solid"}
                value={Math.round(appearance.glassClarity * 100)}
                formatValue={(v) => `${v}%`}
                onChange={(next) =>
                  onChangeAppearance({ ...appearance, glassClarity: Number((next / 100).toFixed(2)) })
                }
              />
            </div>

            <div className="slider-field">
              <div className="slider-field__head">
                <span>Specular Rim Sheen</span>
                <span className="mono-num slider-field__val">
                  {Math.round(appearance.specularSheen * 100)}%
                </span>
              </div>
              <CadenceSlider
                ariaLabel="Specular rim sheen"
                min={0}
                max={100}
                step={5}
                defaultValue={90}
                value={Math.round(appearance.specularSheen * 100)}
                formatValue={(v) => `${v}%`}
                onChange={(next) =>
                  onChangeAppearance({ ...appearance, specularSheen: Number((next / 100).toFixed(2)) })
                }
              />
            </div>
          </div>

          <div className="studio-grid studio-grid--two">
            <div className="slider-field">
              <div className="slider-field__head">
                <span>Audio Reactivity</span>
                <span className="mono-num slider-field__val">
                  {Math.round(shader.reactivity * 100)}%
                </span>
              </div>
              <CadenceSlider
                ariaLabel="Shader audio reactivity"
                min={0}
                max={150}
                step={5}
                defaultValue={85}
                value={Math.round(shader.reactivity * 100)}
                formatValue={(v) => `${v}%`}
                onChange={(next) =>
                  onChangeShader({ ...shader, reactivity: Number((next / 100).toFixed(2)) })
                }
              />
            </div>

            <div className="slider-field">
              <div className="slider-field__head">
                <span>Shader Flow Speed</span>
                <span className="mono-num slider-field__val">{shader.speed.toFixed(1)}×</span>
              </div>
              <CadenceSlider
                ariaLabel="Shader flow speed"
                min={0.2}
                max={2.2}
                step={0.1}
                defaultValue={1.0}
                value={shader.speed}
                formatValue={(v) => `${v.toFixed(1)}×`}
                onChange={(next) => onChangeShader({ ...shader, speed: next })}
              />
            </div>
          </div>

          {/* Geometry, Density, Beat Motion & Accent Override */}
          <div className="optics-controls-bar">
            <div className="optics-segmented-group">
              <div className="optics-control-item">
                <Layers size={13} className="muted-icon" aria-hidden="true" />
                <span className="optics-label">Corners</span>
                <div className="pill-tabs" role="radiogroup" aria-label="Corner curvature">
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
                      role="radio"
                      aria-checked={appearance.cornerScale === c.id}
                      className={`pill-tab ${appearance.cornerScale === c.id ? "pill-tab--active" : ""}`}
                      onClick={() => onChangeAppearance({ ...appearance, cornerScale: c.id })}
                    >
                      {c.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="optics-control-item">
                <span className="optics-label">Density</span>
                <div className="pill-tabs" role="radiogroup" aria-label="Interface density">
                  {(
                    [
                      { id: "comfortable", label: "Comfortable" },
                      { id: "compact", label: "Compact" },
                    ] as Array<{ id: UiDensity; label: string }>
                  ).map((d) => (
                    <button
                      key={d.id}
                      type="button"
                      role="radio"
                      aria-checked={appearance.density === d.id}
                      className={`pill-tab ${appearance.density === d.id ? "pill-tab--active" : ""}`}
                      onClick={() => onChangeAppearance({ ...appearance, density: d.id })}
                    >
                      {d.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="optics-control-item">
                <Activity size={13} className="accent-icon" aria-hidden="true" />
                <span className="optics-label">Beat Motion</span>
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
                      role="radio"
                      aria-checked={appearance.beatMotion === b.id}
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
              <span className="optics-label">Accent Tint</span>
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
              <label className="color-well" title="Pick custom accent color">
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
                  className="pill-btn pill-btn--ghost pill-btn--sm"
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
        <section className="view-section">
          <div className="glass-raised panel-card panel-card--stack">
            <div className="optics-header">
              <div>
                <div className="panel-card__title">Custom Theme Builder</div>
                <div className="panel-card__hint">
                  Create a theme preset with automatic WCAG AA contrast clamping
                </div>
              </div>
              <span className="provider-pill mono-num">
                Contrast {draftContrast.toFixed(1)}:1 {draftContrast >= 4.5 ? "· AA" : "· Clamped"}
              </span>
            </div>

            <div className="builder-controls-row">
              <input
                type="text"
                className="cadence-input cadence-input--grow"
                placeholder="Theme name (e.g., Tokyo Midnight)"
                value={draftName}
                onChange={(e) => setDraftName(e.target.value)}
              />

              <div className="pill-tabs" role="radiogroup" aria-label="Custom theme polarity">
                <button
                  type="button"
                  role="radio"
                  aria-checked={draftPolarity === "dark"}
                  className={`pill-tab ${draftPolarity === "dark" ? "pill-tab--active" : ""}`}
                  onClick={() => {
                    setDraftPolarity("dark");
                    setDraftBase("#0c1420");
                  }}
                >
                  <span className="inline-icon-label">
                    <Moon size={12} aria-hidden="true" /> Dark
                  </span>
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={draftPolarity === "light"}
                  className={`pill-tab ${draftPolarity === "light" ? "pill-tab--active" : ""}`}
                  onClick={() => {
                    setDraftPolarity("light");
                    setDraftBase("#edf4f8");
                  }}
                >
                  <span className="inline-icon-label">
                    <Sun size={12} aria-hidden="true" /> Light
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

              <CadenceSelect
                ariaLabel="Default shader for custom theme"
                variant="field"
                value={draftShader}
                options={shaderSelectOptions}
                onChange={setDraftShader}
              />

              <button
                type="button"
                className="pill-btn pill-btn--accent"
                onClick={handleSaveDraft}
              >
                <Plus size={14} />
                <span>Save &amp; Apply</span>
              </button>
            </div>
          </div>
        </section>
      )}

      {/* Theme Worlds Gallery */}
      <section className="view-section">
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
                role="tab"
                aria-selected={effectiveThemeFilter === tab.id}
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
                <div className="theme-card__top">
                  <div className="swatch-dots">
                    {theme.swatches.map((hex, i) => (
                      <span
                        key={i}
                        className="swatch-dot"
                        style={{ background: hex }}
                      />
                    ))}
                  </div>
                  <div className="theme-card__badges">
                    {theme.custom && (
                      <button
                        type="button"
                        className="icon-circle icon-circle--xs"
                        aria-label={`Delete custom theme ${theme.name}`}
                        title="Delete custom theme"
                        onClick={(e) => {
                          e.stopPropagation();
                          onDeleteCustomTheme(theme.id);
                        }}
                      >
                        <Trash2 size={12} />
                      </button>
                    )}
                    {active && (
                      <span className="theme-card__check" aria-hidden="true">
                        <Check size={12} strokeWidth={2.8} />
                      </span>
                    )}
                  </div>
                </div>

                <div className="theme-card__name">{theme.name}</div>
                <div className="theme-card__tagline">{theme.tagline}</div>
              </div>
            );
          })}
        </div>
      </section>

      {/* GPU Shaders Gallery */}
      <section className="view-section">
        <div className="section-heading">
          <span>Backdrops ({filteredShaders.length})</span>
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
                role="tab"
                aria-selected={shaderFilter === tab.id}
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
            const cat = SHADER_CATEGORY_META[preset.category] ?? {
              label: "Shader",
              icon: Layers,
            };
            const CatIcon = cat.icon;
            return (
              <button
                key={preset.id}
                type="button"
                className={`theme-card ${active ? "theme-card--active" : ""}`}
                onClick={() => onChangeShader({ ...shader, id: preset.id, paused: false })}
              >
                <div className="theme-card__head theme-card__head--shader">
                  <span className={`provider-pill ${active ? "provider-pill--solid" : ""}`}>
                    <CatIcon size={11} aria-hidden="true" />
                    <span>{cat.label}</span>
                  </span>
                  {active && <Check size={14} className="accent-icon" aria-hidden="true" />}
                </div>
                <div className="theme-card__name">{preset.name}</div>
                <div className="theme-card__tagline">{preset.description}</div>
              </button>
            );
          })}
        </div>
      </section>
    </div>
  );
});
