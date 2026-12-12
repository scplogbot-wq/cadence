export type PerformanceMode = "eco" | "balanced" | "ultra";

export interface ShaderPreset {
  id: string;
  name: string;
  description: string;
  category: "glass" | "organic" | "optical" | "audio";
  /** Relative pixel fill-rate scale (soft ambient shaders look identical at lower fill-rate). */
  fillScale?: number;
  loadSource: () => Promise<string>;
}

// All GLSL sources load lazily on demand so unused shaders never consume V8 or GPU memory
export const SHADER_PRESETS: ShaderPreset[] = [
  {
    id: "album-mesh",
    name: "Living Album Mesh",
    description: "Swirling diffused cover-art color pools reacting softly to bass & mood",
    category: "organic",
    fillScale: 0.44,
    loadSource: () => import("./glsl/album-mesh.frag?raw").then((m) => m.default),
  },
  {
    id: "liquid-glass",
    name: "Liquid Glass",
    description: "Refractive meniscus droplets with dual-edge optical specular catchlight",
    category: "glass",
    loadSource: () => import("./glsl/liquid-glass.frag?raw").then((m) => m.default),
  },
  {
    id: "silk-folds",
    name: "Silk Folds",
    description: "Domain-warped liquid satin folds breathing on bass swells",
    category: "organic",
    fillScale: 0.72,
    loadSource: () => import("./glsl/silk-folds.frag?raw").then((m) => m.default),
  },
  {
    id: "velvet-bokeh",
    name: "Velvet Bokeh",
    description: "Depth-layered studio glass bokeh orbs pulsing to live FFT slices",
    category: "glass",
    loadSource: () => import("./glsl/velvet-bokeh.frag?raw").then((m) => m.default),
  },
  {
    id: "fluted-glass",
    name: "Fluted Glass",
    description: "Reeded architectural glass refracting moving color columns",
    category: "glass",
    loadSource: () => import("./glsl/fluted-glass.frag?raw").then((m) => m.default),
  },
  {
    id: "water-caustics",
    name: "Water Caustics",
    description: "Dual-layer refractive caustic lattice pulsing on beats",
    category: "optical",
    loadSource: () => import("./glsl/water-caustics.frag?raw").then((m) => m.default),
  },
  {
    id: "aurora-curtains",
    name: "Aurora Curtains",
    description: "S-curve northern light curtains shimmering to treble detail",
    category: "organic",
    loadSource: () => import("./glsl/aurora-curtains.frag?raw").then((m) => m.default),
  },
  {
    id: "prism-dispersion",
    name: "Prism Dispersion",
    description: "Spectral chromatic dispersion bands refracting across the deck",
    category: "optical",
    loadSource: () => import("./glsl/prism-dispersion.frag?raw").then((m) => m.default),
  },
  {
    id: "gradient-mesh",
    name: "Gradient Mesh",
    description: "Organic 5-node fluid color mesh with filmic anti-band dithering",
    category: "organic",
    fillScale: 0.56,
    loadSource: () => import("./glsl/gradient-mesh.frag?raw").then((m) => m.default),
  },
  {
    id: "grain-gradient",
    name: "Grain Gradient",
    description: "Luminous slow-breathing studio washes with 35mm analog grain",
    category: "organic",
    fillScale: 0.66,
    loadSource: () => import("./glsl/grain-gradient.frag?raw").then((m) => m.default),
  },
  {
    id: "orb-sphere",
    name: "Resonant Orb",
    description: "Raymarched translucent SDF sphere with audio-modulated Fresnel rim",
    category: "optical",
    loadSource: () => import("./glsl/orb-sphere.frag?raw").then((m) => m.default),
  },
  {
    id: "painterly-horizon",
    name: "Painterly Horizon",
    description: "Layered atmospheric ridges shifting luminance with track energy",
    category: "organic",
    loadSource: () => import("./glsl/painterly-horizon.frag?raw").then((m) => m.default),
  },
  {
    id: "ridgeline-waves",
    name: "Harmonic Ridgelines",
    description: "Stacked studio spectrum ridgelines driven live by 64 FFT bins",
    category: "audio",
    loadSource: () => import("./glsl/ridgeline-waves.frag?raw").then((m) => m.default),
  },
  {
    id: "film-light-leak",
    name: "Film Light Leak",
    description: "Warm optical lens flares and soft bokeh discs drifting smoothly",
    category: "optical",
    loadSource: () => import("./glsl/film-light-leak.frag?raw").then((m) => m.default),
  },
  {
    id: "cymatics-halo",
    name: "Cymatics Halo",
    description: "Chladni radial standing-wave interference tuned to harmonics",
    category: "audio",
    loadSource: () => import("./glsl/cymatics-halo.frag?raw").then((m) => m.default),
  },
  {
    id: "event-horizon",
    name: "Event Horizon",
    description: "Interstellar gravitational lensing accretion disc & relativistic photon ring",
    category: "optical",
    loadSource: () => import("./glsl/event-horizon.frag?raw").then((m) => m.default),
  },
];

let pluginShaderPresets: ShaderPreset[] = [];

export function setPluginShaderPresets(presets: ShaderPreset[]): void {
  pluginShaderPresets = presets;
}

export function getAllShaderPresets(): ShaderPreset[] {
  return [...SHADER_PRESETS, ...pluginShaderPresets];
}
