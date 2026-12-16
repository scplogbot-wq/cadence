import { memo, useMemo, useRef, useState } from "react";
import { Activity, Check, Droplets, Gauge, Layers, Moon, Pause, Play, Plus, RotateCcw, Sun, Trash2, Wand2, Waves } from "lucide-react";
import { AppearanceConfig, BeatMotion, CornerScale, CustomThemePreset, MaterialStyle, PerformanceMode, ShaderConfig, UiDensity } from "../api/bridge";
import { CadenceSegmentedTabs, CadenceSelect, CadenceSlider } from "../components/CadenceControls";
import { useConfirmAction } from "../hooks/useConfirmAction";
import { getAllShaderPresets } from "../shaders/presets";
import { buildCustomTheme, CURATED_ACCENT_CHIPS, getAllThemes, measureHexContrast } from "../themes/themes";

interface ThemesShadersViewProps {
  activeThemeId: string; shader: ShaderConfig; appearance: AppearanceConfig; pluginRevision?: number;
  onSelectTheme: (themeId: string) => void; onChangeShader: (next: ShaderConfig) => void;
  onChangeAppearance: (next: AppearanceConfig) => void;
  onSaveCustomTheme: (preset: CustomThemePreset) => void; onDeleteCustomTheme: (id: string) => void;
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
const SHADER_CATS: Record<string, { label: string; icon: typeof Droplets }> = {
  glass: { label: "Glass", icon: Droplets }, organic: { label: "Organic", icon: Waves },
  optical: { label: "Optical", icon: Sun }, audio: { label: "FFT Audio", icon: Activity },
};

function SegGroup<T extends string>({ value, options, ariaLabel, onChange }: {
  value: T; options: ReadonlyArray<{ id: T; label: string; detail?: string }>; ariaLabel: string; onChange: (v: T) => void;
}) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const onKey = (e: React.KeyboardEvent, idx: number) => {
    let next = -1;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") next = (idx + 1) % options.length;
    else if (e.key === "ArrowLeft" || e.key === "ArrowUp") next = (idx - 1 + options.length) % options.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = options.length - 1;
    if (next >= 0) {
      e.preventDefault();
      onChange(options[next].id);
      refs.current[next]?.focus();
    }
  };
  return (
    <div className="pill-tabs" role="radiogroup" aria-label={ariaLabel}>
      {options.map((o, idx) => {
        const checked = value === o.id;
        return (
          <button key={o.id} ref={(el) => { refs.current[idx] = el; }} type="button" role="radio"
            aria-checked={checked} tabIndex={checked ? 0 : -1} title={o.detail}
            className={`pill-tab ${checked ? "pill-tab--active" : ""}`}
            onClick={() => onChange(o.id)} onKeyDown={(e) => onKey(e, idx)}>{o.label}</button>
        );
      })}
    </div>
  );
}

const STRICT_COLOR_HEX_RE = /^#[0-9a-f]{6}$/i;
const safeColorInput = (raw: string, fallback: string) => (STRICT_COLOR_HEX_RE.test(raw) ? raw : fallback);

export const ThemesShadersView = memo(function ThemesShadersView({
  activeThemeId, shader, appearance, pluginRevision = 0, onSelectTheme, onChangeShader, onChangeAppearance, onSaveCustomTheme, onDeleteCustomTheme,
}: ThemesShadersViewProps) {
  const [themeFilter, setThemeFilter] = useState<"all" | "dark" | "light" | "custom">("all");
  const [shaderFilter, setShaderFilter] = useState<"all" | "glass" | "organic" | "optical" | "audio">("all");
  const [builderOpen, setBuilderOpen] = useState(false);
  const { armedKey: armedDeleteId, confirm: confirmDeleteTheme } = useConfirmAction();
  const [draft, setDraft] = useState({ name: "", polarity: "dark" as "dark" | "light", base: "#0c1420", accent: "#38bdf8", secondary: "#7dd3fc", shader: "liquid-glass" });

  const allThemes = useMemo(() => getAllThemes(appearance.customThemes), [appearance.customThemes, pluginRevision]);
  const effFilter = themeFilter === "custom" && !appearance.customThemes.length ? "all" : themeFilter;
  const filteredThemes = useMemo(() =>
    effFilter === "all" ? allThemes : effFilter === "custom" ? allThemes.filter((t) => t.custom) : allThemes.filter((t) => t.polarity === effFilter),
  [allThemes, effFilter]);

  const allShaders = useMemo(() => getAllShaderPresets(), [pluginRevision]);
  const filteredShaders = useMemo(() => (shaderFilter === "all" ? allShaders : allShaders.filter((s) => s.category === shaderFilter)), [shaderFilter, allShaders]);
  const shaderOpts = useMemo(() => allShaders.map((s) => ({ value: s.id, label: s.name })), [allShaders]);
  const draftContrast = useMemo(() => {
    const preview = buildCustomTheme({
      id: "draft-preview", name: "Draft", polarity: draft.polarity,
      accent: draft.accent, base: draft.base, secondary: draft.secondary, defaultShader: draft.shader,
    });
    return measureHexContrast(draft.accent, preview.tokens.bg);
  }, [draft.accent, draft.base, draft.polarity, draft.secondary, draft.shader]);

  const saveDraft = () => {
    const uid = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID().slice(0, 8) : Math.random().toString(36).slice(2, 10);
    onSaveCustomTheme({
      id: `custom-${Date.now()}-${uid}`, name: draft.name.trim() || `Custom ${appearance.customThemes.length + 1}`,
      polarity: draft.polarity, accent: draft.accent, base: draft.base, secondary: draft.secondary, defaultShader: draft.shader,
    });
    setDraft((d) => ({ ...d, name: "" })); setBuilderOpen(false); setThemeFilter("all");
  };

  return (
    <div className="view-stack">
      <div className="view-header">
        <div className="view-header__copy">
          <h1 className="view-title">Themes &amp; Shaders</h1>
          <p className="view-subtitle">Theme worlds, glass optics, and audio-reactive backdrops</p>
        </div>
        <div className="view-header__actions">
          <button type="button" className="pill-btn pill-btn--sm" onClick={() => setBuilderOpen((v) => !v)}>
            <Wand2 size={13} /><span>{builderOpen ? "Close Studio" : "Custom Theme"}</span>
          </button>
          <button type="button" className={`pill-btn pill-btn--sm ${shader.paused ? "" : "pill-btn--accent"}`}
            onClick={() => onChangeShader({ ...shader, paused: !shader.paused })}>
            {shader.paused ? <Play size={13} /> : <Pause size={13} />}<span>{shader.paused ? "Motion Paused" : "Backdrop Live"}</span>
          </button>
        </div>
      </div>

      <section className="view-section">
        <div className="glass-raised panel-card panel-card--optics">
          <div className="optics-header">
            <div className="optics-title"><Droplets size={15} className="accent-icon" aria-hidden="true" /><span>Glass Surface</span></div>
            <div className="optics-perf-group">
              <span className="optics-label"><Gauge size={13} aria-hidden="true" /><span>Render Efficiency</span></span>
              <SegGroup value={appearance.performanceMode} options={PERF_MODES} ariaLabel="Render efficiency mode"
                onChange={(performanceMode) => onChangeAppearance({ ...appearance, performanceMode })} />
            </div>
          </div>

          <div className="material-grid">
            {MATERIALS.map((mat) => {
              const active = appearance.material === mat.id;
              return (
                <button key={mat.id} type="button" aria-pressed={active} className={`theme-card theme-card--compact ${active ? "theme-card--active" : ""}`}
                  onClick={() => onChangeAppearance({ ...appearance, material: mat.id })}>
                  <div className="theme-card__head">
                    <span className="theme-card__name theme-card__name--sm">{mat.name}</span>
                    {active && <Check size={14} className="accent-icon" aria-hidden="true" />}
                  </div>
                  <div className="theme-card__tagline">{mat.hint}</div>
                </button>
              );
            })}
          </div>

          <div className="studio-grid">
            {[
              { label: "Glass Frost Blur", aria: "Glass frost blur radius", valText: appearance.material === "solid" ? "Off" : `${Math.min(24, shader.frost)}px`, min: 6, max: 24, step: 2, def: 18, disabled: appearance.material === "solid", val: Math.min(24, shader.frost), fmt: (v: number) => `${v}px`, onChange: (frost: number) => onChangeShader({ ...shader, frost }) },
              { label: "Glass Tint Density", aria: "Glass tint density", valText: `${Math.round(appearance.glassClarity * 100)}%`, min: 25, max: 100, step: 3, def: 54, disabled: appearance.material === "solid", val: Math.round(appearance.glassClarity * 100), fmt: (v: number) => `${v}%`, onChange: (n: number) => onChangeAppearance({ ...appearance, glassClarity: Number((n / 100).toFixed(2)) }) },
              { label: "Specular Rim Sheen", aria: "Specular rim sheen", valText: `${Math.round(appearance.specularSheen * 100)}%`, min: 0, max: 100, step: 5, def: 90, disabled: false, val: Math.round(appearance.specularSheen * 100), fmt: (v: number) => `${v}%`, onChange: (n: number) => onChangeAppearance({ ...appearance, specularSheen: Number((n / 100).toFixed(2)) }) },
            ].map((s) => (
              <div key={s.label} className="slider-field">
                <div className="slider-field__head"><span>{s.label}</span><span className="mono-num slider-field__val">{s.valText}</span></div>
                <CadenceSlider ariaLabel={s.aria} min={s.min} max={s.max} step={s.step} defaultValue={s.def} disabled={s.disabled} value={s.val} formatValue={s.fmt} onChange={s.onChange} />
              </div>
            ))}
          </div>

          <div className="studio-grid studio-grid--two">
            <div className="slider-field">
              <div className="slider-field__head"><span>Audio Reactivity</span><span className="mono-num slider-field__val">{Math.round(shader.reactivity * 100)}%</span></div>
              <CadenceSlider ariaLabel="Shader audio reactivity" min={0} max={150} step={5} defaultValue={85} value={Math.round(shader.reactivity * 100)}
                formatValue={(v) => `${v}%`} onChange={(n) => onChangeShader({ ...shader, reactivity: Number((n / 100).toFixed(2)) })} />
            </div>
            <div className="slider-field">
              <div className="slider-field__head"><span>Shader Flow Speed</span><span className="mono-num slider-field__val">{shader.speed.toFixed(1)}×</span></div>
              <CadenceSlider ariaLabel="Shader flow speed" min={0.2} max={2.2} step={0.1} defaultValue={1.0} value={shader.speed}
                formatValue={(v) => `${v.toFixed(1)}×`} onChange={(speed) => onChangeShader({ ...shader, speed })} />
            </div>
          </div>

          <div className="optics-controls-bar">
            <div className="optics-segmented-group">
              <div className="optics-control-item">
                <Layers size={13} className="muted-icon" aria-hidden="true" /><span className="optics-label">Corners</span>
                <SegGroup value={appearance.cornerScale} ariaLabel="Corner curvature"
                  options={[{ id: "soft", label: "Soft" }, { id: "apple", label: "Apple" }, { id: "pill", label: "Ultra Pill" }] as Array<{ id: CornerScale; label: string }>}
                  onChange={(cornerScale) => onChangeAppearance({ ...appearance, cornerScale })} />
              </div>
              <div className="optics-control-item">
                <span className="optics-label">Density</span>
                <SegGroup value={appearance.density} ariaLabel="Interface density"
                  options={[{ id: "comfortable", label: "Comfortable" }, { id: "compact", label: "Compact" }] as Array<{ id: UiDensity; label: string }>}
                  onChange={(density) => onChangeAppearance({ ...appearance, density })} />
              </div>
              <div className="optics-control-item">
                <Activity size={13} className="accent-icon" aria-hidden="true" /><span className="optics-label">Beat Motion</span>
                <SegGroup value={appearance.beatMotion} ariaLabel="UI Beat Motion"
                  options={[{ id: "off", label: "Off" }, { id: "subtle", label: "Subtle" }, { id: "pulse", label: "Pulse" }, { id: "bounce", label: "Bounce" }] as Array<{ id: BeatMotion; label: string }>}
                  onChange={(beatMotion) => onChangeAppearance({ ...appearance, beatMotion })} />
              </div>
            </div>

            <div className="color-chip-row">
              <span className="optics-label">Accent Tint</span>
              {CURATED_ACCENT_CHIPS.slice(0, 7).map((c) => {
                const isSelected = appearance.customAccent.toLowerCase() === c.hex.toLowerCase();
                return (
                  <button key={c.hex} type="button" title={c.name} aria-label={`Set accent tint to ${c.name}`}
                    aria-pressed={isSelected}
                    className={`color-chip ${isSelected ? "color-chip--active" : ""}`}
                    style={{ background: c.hex }} onClick={() => onChangeAppearance({ ...appearance, customAccent: c.hex })} />
                );
              })}
              <label className="color-well" title="Pick custom accent color">
                <input type="color" aria-label="Custom accent color" value={safeColorInput(appearance.customAccent, "#38bdf8")}
                  onChange={(e) => onChangeAppearance({ ...appearance, customAccent: e.target.value })} />
                <span>Custom</span>
              </label>
              {appearance.customAccent && (
                <button type="button" className="pill-btn pill-btn--ghost pill-btn--sm" onClick={() => onChangeAppearance({ ...appearance, customAccent: "" })}>
                  <RotateCcw size={12} /><span>Reset</span>
                </button>
              )}
            </div>
          </div>
        </div>
      </section>

      {builderOpen && (
        <section className="view-section">
          <div className="glass-raised panel-card panel-card--stack">
            <div className="optics-header">
              <div>
                <div className="panel-card__title">Custom Theme Builder</div>
                <div className="panel-card__hint">Create a theme preset with automatic WCAG AA contrast clamping</div>
              </div>
              <span className="provider-pill mono-num">Contrast {draftContrast.toFixed(1)}:1 {draftContrast >= 4.5 ? "· AA" : "· Clamped"}</span>
            </div>
            <div className="builder-controls-row">
              <input type="text" className="cadence-input cadence-input--grow" aria-label="Custom theme name" placeholder="Theme name (e.g., Tokyo Midnight)"
                value={draft.name} onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))} />
              <div className="pill-tabs" role="radiogroup" aria-label="Custom theme polarity">
                {(["dark", "light"] as const).map((pol) => (
                  <button key={pol} type="button" role="radio" aria-checked={draft.polarity === pol}
                    className={`pill-tab ${draft.polarity === pol ? "pill-tab--active" : ""}`}
                    onClick={() => setDraft((d) => (d.polarity === pol ? d : { ...d, polarity: pol, base: pol === "dark" ? "#0c1420" : "#edf4f8" }))}>
                    <span className="inline-icon-label">{pol === "dark" ? <Moon size={12} aria-hidden="true" /> : <Sun size={12} aria-hidden="true" />} {pol === "dark" ? "Dark" : "Light"}</span>
                  </button>
                ))}
              </div>
              {(["base", "accent", "secondary"] as const).map((k) => (
                <label key={k} className="color-well">
                  <input type="color" value={safeColorInput(draft[k], k === "base" ? "#0c1420" : "#38bdf8")} onChange={(e) => setDraft((d) => ({ ...d, [k]: e.target.value }))} />
                  <span>{k === "base" ? "Ground" : k === "accent" ? "Accent" : "Glow"}</span>
                </label>
              ))}
              <CadenceSelect ariaLabel="Default shader for custom theme" variant="field" value={draft.shader} options={shaderOpts}
                onChange={(shaderId) => setDraft((d) => ({ ...d, shader: shaderId }))} />
              <button type="button" className="pill-btn pill-btn--accent" onClick={saveDraft}><Plus size={14} /><span>Save &amp; Apply</span></button>
            </div>
          </div>
        </section>
      )}

      <section className="view-section">
        <div className="section-heading">
          <span>Theme Worlds ({filteredThemes.length})</span>
          <CadenceSegmentedTabs
            size="sm"
            value={effFilter}
            options={[
              { value: "all" as const, label: `All (${allThemes.length})` },
              { value: "dark" as const, label: "Dark" },
              { value: "light" as const, label: "Light" },
              ...(appearance.customThemes.length ? [{ value: "custom" as const, label: `Custom (${appearance.customThemes.length})` }] : []),
            ]}
            onChange={setThemeFilter}
            ariaLabel="Filter themes"
          />
        </div>
        <div className="swatch-grid">
          {filteredThemes.map((theme) => {
            const active = theme.id === activeThemeId;
            const armed = armedDeleteId === theme.id;
            return (
              <div key={theme.id} className="theme-card-wrap">
                <button type="button" aria-pressed={active} aria-label={`Select theme ${theme.name}`}
                  className={`theme-card ${active ? "theme-card--active" : ""}`}
                  onClick={() => onSelectTheme(theme.id)}>
                  <div className="theme-card__top" style={theme.custom ? { paddingRight: armed ? 78 : 28 } : undefined}>
                    <div className="swatch-dots">{theme.swatches.map((hex, i) => <span key={i} className="swatch-dot" style={{ background: hex }} />)}</div>
                    <div className="theme-card__badges">
                      {active && <span className="theme-card__check" aria-hidden="true"><Check size={12} strokeWidth={2.8} /></span>}
                    </div>
                  </div>
                  <div className="theme-card__name">{theme.name}</div>
                  <div className="theme-card__tagline">{theme.tagline}</div>
                </button>
                {theme.custom && (
                  armed ? (
                    <button type="button" className="pill-btn pill-btn--sm pill-btn--danger theme-card-wrap__del"
                      aria-label={`Confirm deleting custom theme ${theme.name}`}
                      onClick={() => confirmDeleteTheme(theme.id, () => onDeleteCustomTheme(theme.id))}>
                      <span>Confirm?</span>
                    </button>
                  ) : (
                    <button type="button" className="icon-circle icon-circle--xs theme-card-wrap__del"
                      aria-label={`Delete custom theme ${theme.name}`} title="Delete custom theme"
                      onClick={() => confirmDeleteTheme(theme.id, () => onDeleteCustomTheme(theme.id))}>
                      <Trash2 size={12} aria-hidden="true" />
                    </button>
                  )
                )}
              </div>
            );
          })}
        </div>
      </section>

      <section className="view-section">
        <div className="section-heading">
          <span>Backdrops ({filteredShaders.length})</span>
          <CadenceSegmentedTabs
            size="sm"
            value={shaderFilter}
            options={[
              { value: "all" as const, label: `All (${allShaders.length})` },
              { value: "glass" as const, label: "Liquid Glass" },
              { value: "organic" as const, label: "Organic" },
              { value: "optical" as const, label: "Optical" },
              { value: "audio" as const, label: "FFT Audio" },
            ]}
            onChange={setShaderFilter}
            ariaLabel="Filter shaders"
          />
        </div>
        <div className="swatch-grid">
          {filteredShaders.map((preset) => {
            const active = preset.id === shader.id;
            const cat = SHADER_CATS[preset.category] ?? { label: "Shader", icon: Layers };
            const CatIcon = cat.icon;
            return (
              <button key={preset.id} type="button" aria-pressed={active} className={`theme-card ${active ? "theme-card--active" : ""}`}
                onClick={() => onChangeShader({ ...shader, id: preset.id, paused: false })}>
                <div className="theme-card__head theme-card__head--shader">
                  <span className={`provider-pill ${active ? "provider-pill--solid" : ""}`}><CatIcon size={11} aria-hidden="true" /><span>{cat.label}</span></span>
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
