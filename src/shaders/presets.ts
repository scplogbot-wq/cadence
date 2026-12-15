export type PerformanceMode = "eco" | "balanced" | "ultra";

export interface ShaderPreset {
  id: string;
  name: string;
  description: string;
  category: "glass" | "organic" | "optical" | "audio";
  fillScale?: number;
  loadSource: () => Promise<string>;
}

const LOADERS: Record<string, () => Promise<{ default: string }>> = {
  "album-mesh": () => import("./glsl/album-mesh.frag?raw"),
  "liquid-glass": () => import("./glsl/liquid-glass.frag?raw"),
  "silk-folds": () => import("./glsl/silk-folds.frag?raw"),
  "velvet-bokeh": () => import("./glsl/velvet-bokeh.frag?raw"),
  "fluted-glass": () => import("./glsl/fluted-glass.frag?raw"),
  "water-caustics": () => import("./glsl/water-caustics.frag?raw"),
  "aurora-curtains": () => import("./glsl/aurora-curtains.frag?raw"),
  "prism-dispersion": () => import("./glsl/prism-dispersion.frag?raw"),
  "gradient-mesh": () => import("./glsl/gradient-mesh.frag?raw"),
  "grain-gradient": () => import("./glsl/grain-gradient.frag?raw"),
  "orb-sphere": () => import("./glsl/orb-sphere.frag?raw"),
  "painterly-horizon": () => import("./glsl/painterly-horizon.frag?raw"),
  "ridgeline-waves": () => import("./glsl/ridgeline-waves.frag?raw"),
  "film-light-leak": () => import("./glsl/film-light-leak.frag?raw"),
  "cymatics-halo": () => import("./glsl/cymatics-halo.frag?raw"),
  "event-horizon": () => import("./glsl/event-horizon.frag?raw"),
};

type PresetRow = [string, string, string, ShaderPreset["category"], number?];
const ROWS: PresetRow[] = [
  ["album-mesh", "Living Album Mesh", "Swirling diffused cover-art color pools reacting softly to bass & mood", "organic", 0.44],
  ["liquid-glass", "Liquid Glass", "Refractive meniscus droplets with dual-edge optical specular catchlight", "glass"],
  ["silk-folds", "Silk Folds", "Domain-warped liquid satin folds breathing on bass swells", "organic", 0.72],
  ["velvet-bokeh", "Velvet Bokeh", "Depth-layered studio glass bokeh orbs pulsing to live FFT slices", "glass"],
  ["fluted-glass", "Fluted Glass", "Reeded architectural glass refracting moving color columns", "glass"],
  ["water-caustics", "Water Caustics", "Dual-layer refractive caustic lattice pulsing on beats", "optical"],
  ["aurora-curtains", "Aurora Curtains", "S-curve northern light curtains shimmering to treble detail", "organic"],
  ["prism-dispersion", "Prism Dispersion", "Spectral chromatic dispersion bands refracting across the deck", "optical"],
  ["gradient-mesh", "Gradient Mesh", "Organic 5-node fluid color mesh with filmic anti-band dithering", "organic", 0.56],
  ["grain-gradient", "Grain Gradient", "Luminous slow-breathing studio washes with 35mm analog grain", "organic", 0.66],
  ["orb-sphere", "Resonant Orb", "Raymarched translucent SDF sphere with audio-modulated Fresnel rim", "optical", 0.78],
  ["painterly-horizon", "Painterly Horizon", "Layered atmospheric ridges shifting luminance with track energy", "organic"],
  ["ridgeline-waves", "Harmonic Ridgelines", "Stacked studio spectrum ridgelines driven live by 64 FFT bins", "audio"],
  ["film-light-leak", "Film Light Leak", "Warm optical lens flares and soft bokeh discs drifting smoothly", "optical"],
  ["cymatics-halo", "Cymatics Halo", "Chladni radial standing-wave interference tuned to harmonics", "audio"],
  ["event-horizon", "Event Horizon", "Interstellar gravitational lensing accretion disc & relativistic photon ring", "optical"],
];

export const SHADER_PRESETS: ShaderPreset[] = ROWS.map(([id, name, description, category, fillScale]) => {
  const p: ShaderPreset = { id, name, description, category, loadSource: () => LOADERS[id]().then((m) => m.default) };
  if (fillScale !== undefined) p.fillScale = fillScale;
  return p;
});

let cachedAllPresets: ShaderPreset[] = SHADER_PRESETS;
let cachedPresetById = new Map<string, ShaderPreset>(SHADER_PRESETS.map((p) => [p.id, p]));
export function setPluginShaderPresets(presets: ShaderPreset[]): void {
  cachedAllPresets = presets.length ? [...SHADER_PRESETS, ...presets] : SHADER_PRESETS;
  cachedPresetById = new Map(cachedAllPresets.map((p) => [p.id, p]));
}
export function getAllShaderPresets(): ShaderPreset[] { return cachedAllPresets; }
export function getShaderPresetById(id: string): ShaderPreset | undefined { return cachedPresetById.get(id); }
