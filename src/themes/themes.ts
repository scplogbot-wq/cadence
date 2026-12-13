import {
  AppearanceConfig,
  CustomThemePreset,
  DEFAULT_APPEARANCE,
  DEFAULT_PERSISTED_STATE,
  normalizePerformanceMode,
  ShaderConfig,
} from "../api/bridge";

export type RgbTriple = [number, number, number];

export interface ThemeWorld {
  id: string;
  name: string;
  tagline: string;
  polarity: "dark" | "light";
  defaultShader: string;
  custom?: boolean;
  swatches: [string, string, string];
  shaderColors: [RgbTriple, RgbTriple, RgbTriple, RgbTriple];
  tokens: {
    bg: string;
    bgElevated: string;
    surface: string;
    surfaceRaised: string;
    surfaceInteractive: string;
    surfaceActive: string;
    ink: string;
    inkMuted: string;
    accent: string;
    accentSoft: string;
    accentInk: string;
    specular: string;
    borderSoft: string;
    shadowSm: string;
    shadowLg: string;
    selectionBg: string;
    selectionInk: string;
  };
}

export function hexToRgb255(hex: string): [number, number, number] {
  const clean = hex.trim().replace("#", "");
  const full =
    clean.length === 3
      ? clean
          .split("")
          .map((c) => c + c)
          .join("")
      : clean.padEnd(6, "0").slice(0, 6);
  const n = parseInt(full, 16);
  if (Number.isNaN(n)) return [20, 20, 22];
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function hexToRgb01(hex: string): RgbTriple {
  const [r, g, b] = hexToRgb255(hex);
  return [r / 255, g / 255, b / 255];
}

function rgbToHex(r: number, g: number, b: number): string {
  const clamp = (v: number) =>
    Math.max(0, Math.min(255, Math.round(v)))
      .toString(16)
      .padStart(2, "0");
  return `#${clamp(r)}${clamp(g)}${clamp(b)}`;
}

function relativeLuminance(r: number, g: number, b: number): number {
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrastRatio(rgbA: [number, number, number], rgbB: [number, number, number]): number {
  const l1 = relativeLuminance(...rgbA);
  const l2 = relativeLuminance(...rgbB);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

export function measureHexContrast(hexA: string, hexB: string): number {
  return contrastRatio(hexToRgb255(hexA), hexToRgb255(hexB));
}

function clampAccentForPolarity(
  accentRgb: [number, number, number],
  bgRgb: [number, number, number],
  polarity: "dark" | "light",
): [number, number, number] {
  let [r, g, b] = accentRgb;
  for (let i = 0; i < 10; i++) {
    if (contrastRatio([r, g, b], bgRgb) >= 4.5) break;
    if (polarity === "dark") {
      r = Math.min(255, Math.round(r + (255 - r) * 0.2));
      g = Math.min(255, Math.round(g + (255 - g) * 0.2));
      b = Math.min(255, Math.round(b + (255 - b) * 0.2));
    } else {
      r = Math.max(0, Math.round(r * 0.82));
      g = Math.max(0, Math.round(g * 0.82));
      b = Math.max(0, Math.round(b * 0.82));
    }
  }
  return [r, g, b];
}

function parseRgbaChannels(color: string): [number, number, number, number] | null {
  const m = color.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i);
  if (!m) return null;
  return [
    parseFloat(m[1]),
    parseFloat(m[2]),
    parseFloat(m[3]),
    m[4] !== undefined ? parseFloat(m[4]) : 1,
  ];
}

function mixRgb(a: [number, number, number], b: [number, number, number], t: number): [number, number, number] {
  return [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t),
  ];
}

export const CURATED_ACCENT_CHIPS = [
  { name: "Copper Ember", hex: "#e87a3e" },
  { name: "Glacier Cyan", hex: "#2bb3c0" },
  { name: "Sky Glass", hex: "#38bdf8" },
  { name: "Cobalt Blue", hex: "#2563eb" },
  { name: "Emerald Jade", hex: "#2dd4a8" },
  { name: "Honey Brass", hex: "#e5a93b" },
  { name: "Coral Flame", hex: "#f26b4e" },
  { name: "Rose Copper", hex: "#e6736c" },
  { name: "Crimson Ink", hex: "#c93b4b" },
  { name: "Mercury Silver", hex: "#e4e4e7" },
] as const;

export const THEME_WORLDS: ThemeWorld[] = [
  {
    id: "interstellar-horizon",
    name: "Interstellar Horizon",
    tagline: "Gargantua accretion gold, deep void slate & relativistic photon cyan",
    polarity: "dark",
    defaultShader: "event-horizon",
    swatches: ["#05070e", "#f5a642", "#5cc8ff"],
    shaderColors: [
      hexToRgb01("#04060c"),
      hexToRgb01("#111b30"),
      hexToRgb01("#f5a642"),
      hexToRgb01("#6ad4ff"),
    ],
    tokens: {
      bg: "#05070e",
      bgElevated: "#0c111f",
      surface: "rgba(11, 16, 28, 0.66)",
      surfaceRaised: "rgba(18, 26, 44, 0.80)",
      surfaceInteractive: "rgba(26, 38, 62, 0.86)",
      surfaceActive: "rgba(245, 166, 66, 0.18)",
      ink: "#f4f6fc",
      inkMuted: "#9aa8c4",
      accent: "#f5a642",
      accentSoft: "rgba(245, 166, 66, 0.16)",
      accentInk: "#170e03",
      specular: "rgba(255, 228, 186, 0.18)",
      borderSoft: "rgba(186, 214, 255, 0.11)",
      shadowSm: "0 8px 24px rgba(0, 3, 12, 0.42)",
      shadowLg: "0 22px 58px rgba(0, 3, 12, 0.64)",
      selectionBg: "rgba(245, 166, 66, 0.30)",
      selectionInk: "#fffaf2",
    },
  },
  {
    id: "obsidian-ember",
    name: "Obsidian Ember",
    tagline: "Warm charcoal, burnt amber & liquid copper glow",
    polarity: "dark",
    defaultShader: "liquid-glass",
    swatches: ["#0c0b0a", "#e87a3e", "#f3d7b6"],
    shaderColors: [
      hexToRgb01("#0c0a09"),
      hexToRgb01("#2a160c"),
      hexToRgb01("#e87a3e"),
      hexToRgb01("#f3b075"),
    ],
    tokens: {
      bg: "#0c0b0a",
      bgElevated: "#151311",
      surface: "rgba(24, 20, 17, 0.68)",
      surfaceRaised: "rgba(35, 29, 24, 0.80)",
      surfaceInteractive: "rgba(48, 39, 32, 0.86)",
      surfaceActive: "rgba(232, 122, 62, 0.18)",
      ink: "#f6efe7",
      inkMuted: "#bcaea0",
      accent: "#e87a3e",
      accentSoft: "rgba(232, 122, 62, 0.16)",
      accentInk: "#160d07",
      specular: "rgba(255, 234, 214, 0.16)",
      borderSoft: "rgba(255, 224, 194, 0.11)",
      shadowSm: "0 8px 24px rgba(0, 0, 0, 0.34)",
      shadowLg: "0 20px 54px rgba(0, 0, 0, 0.55)",
      selectionBg: "rgba(232, 122, 62, 0.32)",
      selectionInk: "#fff8f0",
    },
  },
  {
    id: "cobalt-studio",
    name: "Cobalt Glass",
    tagline: "Nocturnal sapphire slate, refracted sky & crystalline ice",
    polarity: "dark",
    defaultShader: "liquid-glass",
    swatches: ["#08101c", "#38bdf8", "#bae6fd"],
    shaderColors: [
      hexToRgb01("#070f1b"),
      hexToRgb01("#122642"),
      hexToRgb01("#38bdf8"),
      hexToRgb01("#bae6fd"),
    ],
    tokens: {
      bg: "#08101c",
      bgElevated: "#101c2f",
      surface: "rgba(14, 26, 44, 0.66)",
      surfaceRaised: "rgba(21, 38, 63, 0.78)",
      surfaceInteractive: "rgba(31, 54, 86, 0.86)",
      surfaceActive: "rgba(56, 189, 248, 0.18)",
      ink: "#eff7ff",
      inkMuted: "#9db8d4",
      accent: "#38bdf8",
      accentSoft: "rgba(56, 189, 248, 0.16)",
      accentInk: "#041624",
      specular: "rgba(214, 240, 255, 0.18)",
      borderSoft: "rgba(186, 230, 253, 0.12)",
      shadowSm: "0 8px 24px rgba(2, 8, 20, 0.38)",
      shadowLg: "0 22px 56px rgba(2, 8, 20, 0.58)",
      selectionBg: "rgba(56, 189, 248, 0.30)",
      selectionInk: "#f5fbff",
    },
  },
  {
    id: "glacier-glass",
    name: "Glacier Glass",
    tagline: "Apple-inspired translucent ice, ocean slate & optical mist",
    polarity: "light",
    defaultShader: "liquid-glass",
    swatches: ["#ecf4f8", "#0e7490", "#0b2230"],
    shaderColors: [
      hexToRgb01("#eaf3f7"),
      hexToRgb01("#d0e6f0"),
      hexToRgb01("#0e7490"),
      hexToRgb01("#5ec4d9"),
    ],
    tokens: {
      bg: "#ecf4f8",
      bgElevated: "#ffffff",
      surface: "rgba(248, 253, 255, 0.68)",
      surfaceRaised: "rgba(255, 255, 255, 0.84)",
      surfaceInteractive: "rgba(225, 239, 246, 0.90)",
      surfaceActive: "rgba(14, 116, 144, 0.13)",
      ink: "#0b2230",
      inkMuted: "#476576",
      accent: "#0e7490",
      accentSoft: "rgba(14, 116, 144, 0.13)",
      accentInk: "#f4fcff",
      specular: "rgba(255, 255, 255, 0.92)",
      borderSoft: "rgba(11, 34, 48, 0.09)",
      shadowSm: "0 8px 22px rgba(11, 40, 58, 0.09)",
      shadowLg: "0 22px 52px rgba(11, 40, 58, 0.15)",
      selectionBg: "rgba(14, 116, 144, 0.20)",
      selectionInk: "#0b2230",
    },
  },
  {
    id: "alabaster-studio",
    name: "Alabaster Studio",
    tagline: "Warm porcelain, espresso ink & vermilion",
    polarity: "light",
    defaultShader: "fluted-glass",
    swatches: ["#f6f3ee", "#c84b28", "#1b1815"],
    shaderColors: [
      hexToRgb01("#f6f2eb"),
      hexToRgb01("#eadfd3"),
      hexToRgb01("#c84b28"),
      hexToRgb01("#e89a6a"),
    ],
    tokens: {
      bg: "#f6f3ee",
      bgElevated: "#ffffff",
      surface: "rgba(255, 253, 249, 0.72)",
      surfaceRaised: "rgba(255, 255, 255, 0.88)",
      surfaceInteractive: "rgba(240, 234, 225, 0.92)",
      surfaceActive: "rgba(200, 75, 40, 0.12)",
      ink: "#1b1815",
      inkMuted: "#61574e",
      accent: "#c84b28",
      accentSoft: "rgba(200, 75, 40, 0.12)",
      accentInk: "#fffaf7",
      specular: "rgba(255, 255, 255, 0.88)",
      borderSoft: "rgba(38, 28, 20, 0.09)",
      shadowSm: "0 6px 20px rgba(42, 30, 18, 0.08)",
      shadowLg: "0 22px 52px rgba(42, 30, 18, 0.14)",
      selectionBg: "rgba(200, 75, 40, 0.22)",
      selectionInk: "#1b1815",
    },
  },
  {
    id: "kyoto-moss",
    name: "Kyoto Moss",
    tagline: "Forest slate, celadon jade & warm mist",
    polarity: "dark",
    defaultShader: "painterly-horizon",
    swatches: ["#0b120e", "#4db88a", "#d9ede1"],
    shaderColors: [
      hexToRgb01("#09110d"),
      hexToRgb01("#163024"),
      hexToRgb01("#4db88a"),
      hexToRgb01("#a8e0c2"),
    ],
    tokens: {
      bg: "#0b120e",
      bgElevated: "#121d17",
      surface: "rgba(16, 28, 22, 0.70)",
      surfaceRaised: "rgba(24, 41, 32, 0.82)",
      surfaceInteractive: "rgba(34, 57, 45, 0.88)",
      surfaceActive: "rgba(77, 184, 138, 0.18)",
      ink: "#e6f2eb",
      inkMuted: "#98b8a6",
      accent: "#4db88a",
      accentSoft: "rgba(77, 184, 138, 0.16)",
      accentInk: "#051910",
      specular: "rgba(206, 245, 224, 0.15)",
      borderSoft: "rgba(180, 232, 205, 0.11)",
      shadowSm: "0 6px 20px rgba(2, 10, 6, 0.36)",
      shadowLg: "0 20px 54px rgba(2, 10, 6, 0.56)",
      selectionBg: "rgba(77, 184, 138, 0.30)",
      selectionInk: "#f4fbf7",
    },
  },
  {
    id: "matcha-ceramic",
    name: "Matcha Ceramic",
    tagline: "Celadon porcelain glaze, sumi charcoal & botanical jade",
    polarity: "light",
    defaultShader: "silk-folds",
    swatches: ["#eff4ef", "#1f7a53", "#18261e"],
    shaderColors: [
      hexToRgb01("#eef4ee"),
      hexToRgb01("#d6e6d8"),
      hexToRgb01("#1f7a53"),
      hexToRgb01("#79be98"),
    ],
    tokens: {
      bg: "#eff4ef",
      bgElevated: "#fbfdfb",
      surface: "rgba(250, 253, 250, 0.72)",
      surfaceRaised: "rgba(255, 255, 255, 0.88)",
      surfaceInteractive: "rgba(227, 238, 229, 0.92)",
      surfaceActive: "rgba(31, 122, 83, 0.13)",
      ink: "#18261e",
      inkMuted: "#51695b",
      accent: "#1f7a53",
      accentSoft: "rgba(31, 122, 83, 0.12)",
      accentInk: "#f5fcf7",
      specular: "rgba(255, 255, 255, 0.90)",
      borderSoft: "rgba(24, 38, 30, 0.08)",
      shadowSm: "0 6px 20px rgba(20, 42, 28, 0.08)",
      shadowLg: "0 22px 50px rgba(20, 42, 28, 0.14)",
      selectionBg: "rgba(31, 122, 83, 0.20)",
      selectionInk: "#18261e",
    },
  },
  {
    id: "aegean-caustics",
    name: "Aegean Caustics",
    tagline: "Abyssal navy, sunlit teal & seafoam light",
    polarity: "dark",
    defaultShader: "water-caustics",
    swatches: ["#07111a", "#2bb3c0", "#d4f2f4"],
    shaderColors: [
      hexToRgb01("#061019"),
      hexToRgb01("#0e3244"),
      hexToRgb01("#2bb3c0"),
      hexToRgb01("#8ce4ea"),
    ],
    tokens: {
      bg: "#07111a",
      bgElevated: "#0e1d2b",
      surface: "rgba(12, 27, 40, 0.70)",
      surfaceRaised: "rgba(19, 40, 58, 0.82)",
      surfaceInteractive: "rgba(27, 56, 80, 0.88)",
      surfaceActive: "rgba(43, 179, 192, 0.18)",
      ink: "#e7f5f8",
      inkMuted: "#92b8c4",
      accent: "#2bb3c0",
      accentSoft: "rgba(43, 179, 192, 0.17)",
      accentInk: "#031619",
      specular: "rgba(190, 244, 250, 0.16)",
      borderSoft: "rgba(170, 234, 242, 0.11)",
      shadowSm: "0 6px 22px rgba(2, 9, 16, 0.40)",
      shadowLg: "0 22px 56px rgba(2, 9, 16, 0.60)",
      selectionBg: "rgba(43, 179, 192, 0.30)",
      selectionInk: "#f0fcfe",
    },
  },
  {
    id: "nordic-frost",
    name: "Nordic Frost",
    tagline: "Glacier snow, cobalt ink & prism blue",
    polarity: "light",
    defaultShader: "prism-dispersion",
    swatches: ["#eef3f7", "#2563eb", "#0f2238"],
    shaderColors: [
      hexToRgb01("#edf3f8"),
      hexToRgb01("#d7e4f2"),
      hexToRgb01("#2563eb"),
      hexToRgb01("#68a4f7"),
    ],
    tokens: {
      bg: "#eef3f7",
      bgElevated: "#ffffff",
      surface: "rgba(250, 252, 255, 0.74)",
      surfaceRaised: "rgba(255, 255, 255, 0.90)",
      surfaceInteractive: "rgba(229, 237, 246, 0.92)",
      surfaceActive: "rgba(37, 99, 235, 0.12)",
      ink: "#0f2238",
      inkMuted: "#4a617a",
      accent: "#2563eb",
      accentSoft: "rgba(37, 99, 235, 0.12)",
      accentInk: "#f8fbff",
      specular: "rgba(255, 255, 255, 0.92)",
      borderSoft: "rgba(15, 34, 56, 0.08)",
      shadowSm: "0 6px 20px rgba(15, 34, 56, 0.08)",
      shadowLg: "0 22px 50px rgba(15, 34, 56, 0.14)",
      selectionBg: "rgba(37, 99, 235, 0.20)",
      selectionInk: "#0f2238",
    },
  },
  {
    id: "amber-espresso",
    name: "Amber Espresso",
    tagline: "Roasted mahogany dark, honey brass & bokeh warmth",
    polarity: "dark",
    defaultShader: "velvet-bokeh",
    swatches: ["#140d09", "#e5a93b", "#f8e3b4"],
    shaderColors: [
      hexToRgb01("#130c08"),
      hexToRgb01("#311d11"),
      hexToRgb01("#e5a93b"),
      hexToRgb01("#f6d999"),
    ],
    tokens: {
      bg: "#140d09",
      bgElevated: "#20150f",
      surface: "rgba(30, 20, 14, 0.70)",
      surfaceRaised: "rgba(44, 29, 20, 0.82)",
      surfaceInteractive: "rgba(59, 40, 28, 0.88)",
      surfaceActive: "rgba(229, 169, 59, 0.18)",
      ink: "#faf1e4",
      inkMuted: "#c8b29b",
      accent: "#e5a93b",
      accentSoft: "rgba(229, 169, 59, 0.17)",
      accentInk: "#1a1104",
      specular: "rgba(255, 232, 188, 0.15)",
      borderSoft: "rgba(246, 217, 153, 0.11)",
      shadowSm: "0 6px 22px rgba(8, 3, 1, 0.42)",
      shadowLg: "0 22px 56px rgba(8, 3, 1, 0.62)",
      selectionBg: "rgba(229, 169, 59, 0.30)",
      selectionInk: "#fff9ef",
    },
  },
  {
    id: "rosewood-copper",
    name: "Rosewood Copper",
    tagline: "Deep burgundy cedar, brushed rose copper & warm ivory",
    polarity: "dark",
    defaultShader: "velvet-bokeh",
    swatches: ["#160c0e", "#e6736c", "#f6ccc4"],
    shaderColors: [
      hexToRgb01("#160b0d"),
      hexToRgb01("#3b1920"),
      hexToRgb01("#e6736c"),
      hexToRgb01("#f6c5ba"),
    ],
    tokens: {
      bg: "#160c0e",
      bgElevated: "#231317",
      surface: "rgba(33, 18, 22, 0.70)",
      surfaceRaised: "rgba(48, 26, 32, 0.82)",
      surfaceInteractive: "rgba(64, 36, 44, 0.88)",
      surfaceActive: "rgba(230, 115, 108, 0.19)",
      ink: "#fbf0f1",
      inkMuted: "#cba9ae",
      accent: "#e6736c",
      accentSoft: "rgba(230, 115, 108, 0.18)",
      accentInk: "#1c0909",
      specular: "rgba(255, 220, 218, 0.15)",
      borderSoft: "rgba(246, 197, 186, 0.11)",
      shadowSm: "0 6px 22px rgba(10, 2, 4, 0.42)",
      shadowLg: "0 22px 56px rgba(10, 2, 4, 0.62)",
      selectionBg: "rgba(230, 115, 108, 0.30)",
      selectionInk: "#fff6f6",
    },
  },
  {
    id: "sahara-dune",
    name: "Sahara Dune",
    tagline: "Ochre parchment, umber ink & terracotta",
    polarity: "light",
    defaultShader: "grain-gradient",
    swatches: ["#f4eadb", "#b84a1e", "#2a1d12"],
    shaderColors: [
      hexToRgb01("#f3e9d8"),
      hexToRgb01("#e3cfb2"),
      hexToRgb01("#b84a1e"),
      hexToRgb01("#de8c49"),
    ],
    tokens: {
      bg: "#f4eadb",
      bgElevated: "#fcf7ef",
      surface: "rgba(252, 246, 236, 0.74)",
      surfaceRaised: "rgba(255, 251, 244, 0.90)",
      surfaceInteractive: "rgba(235, 221, 200, 0.92)",
      surfaceActive: "rgba(184, 74, 30, 0.13)",
      ink: "#2a1d12",
      inkMuted: "#6c5643",
      accent: "#b84a1e",
      accentSoft: "rgba(184, 74, 30, 0.13)",
      accentInk: "#fffaf4",
      specular: "rgba(255, 252, 246, 0.88)",
      borderSoft: "rgba(42, 29, 18, 0.09)",
      shadowSm: "0 6px 20px rgba(54, 34, 14, 0.09)",
      shadowLg: "0 22px 52px rgba(54, 34, 14, 0.15)",
      selectionBg: "rgba(184, 74, 30, 0.22)",
      selectionInk: "#2a1d12",
    },
  },
  {
    id: "titanium-mist",
    name: "Titanium Mist",
    tagline: "Brushed silver aluminum, graphite ink & crisp studio edge",
    polarity: "light",
    defaultShader: "fluted-glass",
    swatches: ["#eceef1", "#334155", "#11161d"],
    shaderColors: [
      hexToRgb01("#eceef1"),
      hexToRgb01("#d4d9e0"),
      hexToRgb01("#334155"),
      hexToRgb01("#8896a8"),
    ],
    tokens: {
      bg: "#eceef1",
      bgElevated: "#ffffff",
      surface: "rgba(250, 251, 253, 0.72)",
      surfaceRaised: "rgba(255, 255, 255, 0.90)",
      surfaceInteractive: "rgba(229, 233, 239, 0.92)",
      surfaceActive: "rgba(51, 65, 85, 0.13)",
      ink: "#11161d",
      inkMuted: "#55606e",
      accent: "#334155",
      accentSoft: "rgba(51, 65, 85, 0.12)",
      accentInk: "#f8fafc",
      specular: "rgba(255, 255, 255, 0.92)",
      borderSoft: "rgba(17, 22, 29, 0.09)",
      shadowSm: "0 6px 20px rgba(17, 22, 29, 0.08)",
      shadowLg: "0 22px 50px rgba(17, 22, 29, 0.14)",
      selectionBg: "rgba(51, 65, 85, 0.20)",
      selectionInk: "#11161d",
    },
  },
  {
    id: "midnight-vinyl",
    name: "Midnight Vinyl",
    tagline: "Deep slate navy, warm brass & ivory sleeve",
    polarity: "dark",
    defaultShader: "orb-sphere",
    swatches: ["#0a0d16", "#d9a441", "#f4eedc"],
    shaderColors: [
      hexToRgb01("#090c16"),
      hexToRgb01("#1a223b"),
      hexToRgb01("#d9a441"),
      hexToRgb01("#f1cf7a"),
    ],
    tokens: {
      bg: "#0a0d16",
      bgElevated: "#121727",
      surface: "rgba(17, 22, 37, 0.70)",
      surfaceRaised: "rgba(26, 33, 54, 0.82)",
      surfaceInteractive: "rgba(37, 46, 74, 0.88)",
      surfaceActive: "rgba(217, 164, 65, 0.18)",
      ink: "#f3efe4",
      inkMuted: "#a8aebf",
      accent: "#d9a441",
      accentSoft: "rgba(217, 164, 65, 0.17)",
      accentInk: "#171104",
      specular: "rgba(248, 236, 200, 0.15)",
      borderSoft: "rgba(232, 218, 178, 0.10)",
      shadowSm: "0 6px 20px rgba(2, 4, 12, 0.40)",
      shadowLg: "0 22px 56px rgba(2, 4, 12, 0.62)",
      selectionBg: "rgba(217, 164, 65, 0.30)",
      selectionInk: "#fcf8ee",
    },
  },
  {
    id: "boreal-aurora",
    name: "Boreal Aurora",
    tagline: "Arctic night, aurora emerald & ice cyan",
    polarity: "dark",
    defaultShader: "aurora-curtains",
    swatches: ["#070d12", "#2dd4a8", "#38bdf8"],
    shaderColors: [
      hexToRgb01("#060c12"),
      hexToRgb01("#112936"),
      hexToRgb01("#2dd4a8"),
      hexToRgb01("#38bdf8"),
    ],
    tokens: {
      bg: "#070d12",
      bgElevated: "#0e1922",
      surface: "rgba(12, 23, 31, 0.70)",
      surfaceRaised: "rgba(19, 35, 47, 0.82)",
      surfaceInteractive: "rgba(28, 50, 66, 0.88)",
      surfaceActive: "rgba(45, 212, 168, 0.17)",
      ink: "#e9f6f5",
      inkMuted: "#93b8b9",
      accent: "#2dd4a8",
      accentSoft: "rgba(45, 212, 168, 0.16)",
      accentInk: "#041c15",
      specular: "rgba(202, 250, 240, 0.15)",
      borderSoft: "rgba(182, 244, 232, 0.11)",
      shadowSm: "0 6px 22px rgba(2, 7, 12, 0.42)",
      shadowLg: "0 22px 56px rgba(2, 7, 12, 0.62)",
      selectionBg: "rgba(45, 212, 168, 0.28)",
      selectionInk: "#f2fbf9",
    },
  },
  {
    id: "sakura-paper",
    name: "Sakura Paper",
    tagline: "Blush washi, sumi ink & persimmon",
    polarity: "light",
    defaultShader: "silk-folds",
    swatches: ["#faf2f0", "#c93b4b", "#26181a"],
    shaderColors: [
      hexToRgb01("#faf1ef"),
      hexToRgb01("#f0d8d4"),
      hexToRgb01("#c93b4b"),
      hexToRgb01("#eb8c84"),
    ],
    tokens: {
      bg: "#faf2f0",
      bgElevated: "#ffffff",
      surface: "rgba(255, 250, 249, 0.74)",
      surfaceRaised: "rgba(255, 255, 255, 0.90)",
      surfaceInteractive: "rgba(244, 229, 226, 0.92)",
      surfaceActive: "rgba(201, 59, 75, 0.12)",
      ink: "#26181a",
      inkMuted: "#6e5155",
      accent: "#c93b4b",
      accentSoft: "rgba(201, 59, 75, 0.12)",
      accentInk: "#fff9f9",
      specular: "rgba(255, 255, 255, 0.90)",
      borderSoft: "rgba(38, 24, 26, 0.08)",
      shadowSm: "0 6px 20px rgba(56, 22, 26, 0.08)",
      shadowLg: "0 22px 52px rgba(56, 22, 26, 0.14)",
      selectionBg: "rgba(201, 59, 75, 0.20)",
      selectionInk: "#26181a",
    },
  },
  {
    id: "monolith-ink",
    name: "Monolith Ink",
    tagline: "Graphite studio, mercury silver & pure contrast",
    polarity: "dark",
    defaultShader: "ridgeline-waves",
    swatches: ["#0e0e10", "#e4e4e7", "#71717a"],
    shaderColors: [
      hexToRgb01("#0d0d0f"),
      hexToRgb01("#232328"),
      hexToRgb01("#d4d4d8"),
      hexToRgb01("#f4f4f5"),
    ],
    tokens: {
      bg: "#0e0e10",
      bgElevated: "#18181b",
      surface: "rgba(24, 24, 28, 0.72)",
      surfaceRaised: "rgba(36, 36, 42, 0.84)",
      surfaceInteractive: "rgba(50, 50, 58, 0.90)",
      surfaceActive: "rgba(244, 244, 245, 0.14)",
      ink: "#f4f4f5",
      inkMuted: "#a1a1aa",
      accent: "#e4e4e7",
      accentSoft: "rgba(244, 244, 245, 0.14)",
      accentInk: "#09090b",
      specular: "rgba(255, 255, 255, 0.15)",
      borderSoft: "rgba(255, 255, 255, 0.10)",
      shadowSm: "0 6px 20px rgba(0, 0, 0, 0.38)",
      shadowLg: "0 22px 56px rgba(0, 0, 0, 0.62)",
      selectionBg: "rgba(244, 244, 245, 0.26)",
      selectionInk: "#ffffff",
    },
  },
  {
    id: "terracotta-sunset",
    name: "Terracotta Sunset",
    tagline: "Deep clay, sunlit coral & golden hour",
    polarity: "dark",
    defaultShader: "film-light-leak",
    swatches: ["#1a0e0c", "#f26b4e", "#f4b95a"],
    shaderColors: [
      hexToRgb01("#180d0b"),
      hexToRgb01("#421c16"),
      hexToRgb01("#f26b4e"),
      hexToRgb01("#f4b95a"),
    ],
    tokens: {
      bg: "#1a0e0c",
      bgElevated: "#261512",
      surface: "rgba(36, 20, 17, 0.70)",
      surfaceRaised: "rgba(51, 29, 24, 0.82)",
      surfaceInteractive: "rgba(68, 39, 32, 0.88)",
      surfaceActive: "rgba(242, 107, 78, 0.19)",
      ink: "#fdf1ec",
      inkMuted: "#cfaca0",
      accent: "#f26b4e",
      accentSoft: "rgba(242, 107, 78, 0.18)",
      accentInk: "#1d0905",
      specular: "rgba(255, 222, 204, 0.16)",
      borderSoft: "rgba(255, 210, 190, 0.11)",
      shadowSm: "0 6px 20px rgba(10, 2, 1, 0.40)",
      shadowLg: "0 22px 56px rgba(10, 2, 1, 0.62)",
      selectionBg: "rgba(242, 107, 78, 0.32)",
      selectionInk: "#fff6f2",
    },
  },
  {
    id: "chameleon",
    name: "Chameleon (Album-Art)",
    tagline: "Adaptive colors extracted live from playing artwork",
    polarity: "dark",
    defaultShader: "gradient-mesh",
    swatches: ["#101216", "#e87a3e", "#8cd4c5"],
    shaderColors: [
      hexToRgb01("#101216"),
      hexToRgb01("#232933"),
      hexToRgb01("#e87a3e"),
      hexToRgb01("#8cd4c5"),
    ],
    tokens: {
      bg: "#101216",
      bgElevated: "#181c22",
      surface: "rgba(22, 26, 33, 0.70)",
      surfaceRaised: "rgba(32, 37, 46, 0.82)",
      surfaceInteractive: "rgba(44, 51, 64, 0.88)",
      surfaceActive: "rgba(232, 122, 62, 0.18)",
      ink: "#f3f5f8",
      inkMuted: "#a8b2c2",
      accent: "#e87a3e",
      accentSoft: "rgba(232, 122, 62, 0.17)",
      accentInk: "#140b06",
      specular: "rgba(255, 255, 255, 0.15)",
      borderSoft: "rgba(255, 255, 255, 0.10)",
      shadowSm: "0 6px 20px rgba(0, 0, 0, 0.40)",
      shadowLg: "0 22px 56px rgba(0, 0, 0, 0.60)",
      selectionBg: "rgba(232, 122, 62, 0.30)",
      selectionInk: "#ffffff",
    },
  },
];

/**
 * Generate a complete WCAG-checked ThemeWorld from user-selected colors.
 */
export function buildCustomTheme(preset: CustomThemePreset): ThemeWorld {
  const polarity: "dark" | "light" = preset.polarity === "light" ? "light" : "dark";
  const rawBase = hexToRgb255(preset.base || (polarity === "light" ? "#eef3f7" : "#0e1014"));
  const bgRgb: [number, number, number] =
    polarity === "dark"
      ? [
          Math.min(34, Math.round(rawBase[0] * 0.45 + 6)),
          Math.min(34, Math.round(rawBase[1] * 0.45 + 6)),
          Math.min(38, Math.round(rawBase[2] * 0.45 + 7)),
        ]
      : [
          Math.max(226, Math.round(234 + (rawBase[0] - 128) * 0.16)),
          Math.max(226, Math.round(234 + (rawBase[1] - 128) * 0.16)),
          Math.max(228, Math.round(236 + (rawBase[2] - 128) * 0.16)),
        ];

  const [ar, ag, ab] = clampAccentForPolarity(
    hexToRgb255(preset.accent || "#38bdf8"),
    bgRgb,
    polarity,
  );
  const accentHex = rgbToHex(ar, ag, ab);
  const accentLum = relativeLuminance(ar, ag, ab);
  const accentInkHex = accentLum > 0.42 ? "#101216" : "#f8fafc";

  const secRgb = hexToRgb255(preset.secondary || accentHex);
  const bgHex = rgbToHex(...bgRgb);

  if (polarity === "light") {
    const elevated = rgbToHex(255, 255, 255);
    const surf = mixRgb(bgRgb, [255, 255, 255], 0.72);
    const inter = mixRgb(bgRgb, [ar, ag, ab], 0.08);
    const shaderMid = mixRgb(bgRgb, secRgb, 0.22);
    return {
      id: preset.id,
      name: preset.name || "Custom Light",
      tagline: `Custom light · ${accentHex.toUpperCase()}`,
      polarity: "light",
      defaultShader: preset.defaultShader || "liquid-glass",
      custom: true,
      swatches: [bgHex, accentHex, rgbToHex(...secRgb)],
      shaderColors: [
        [bgRgb[0] / 255, bgRgb[1] / 255, bgRgb[2] / 255],
        [shaderMid[0] / 255, shaderMid[1] / 255, shaderMid[2] / 255],
        [ar / 255, ag / 255, ab / 255],
        [secRgb[0] / 255, secRgb[1] / 255, secRgb[2] / 255],
      ],
      tokens: {
        bg: bgHex,
        bgElevated: elevated,
        surface: `rgba(${surf[0]}, ${surf[1]}, ${surf[2]}, 0.72)`,
        surfaceRaised: "rgba(255, 255, 255, 0.88)",
        surfaceInteractive: `rgba(${inter[0]}, ${inter[1]}, ${inter[2]}, 0.92)`,
        surfaceActive: `rgba(${ar}, ${ag}, ${ab}, 0.14)`,
        ink: "#131b24",
        inkMuted: "#4e5e6e",
        accent: accentHex,
        accentSoft: `rgba(${ar}, ${ag}, ${ab}, 0.13)`,
        accentInk: accentInkHex,
        specular: "rgba(255, 255, 255, 0.92)",
        borderSoft: "rgba(19, 27, 36, 0.09)",
        shadowSm: "0 8px 22px rgba(15, 28, 42, 0.09)",
        shadowLg: "0 22px 52px rgba(15, 28, 42, 0.15)",
        selectionBg: `rgba(${ar}, ${ag}, ${ab}, 0.22)`,
        selectionInk: "#131b24",
      },
    };
  }

  const elev = [
    Math.min(255, bgRgb[0] + 10),
    Math.min(255, bgRgb[1] + 10),
    Math.min(255, bgRgb[2] + 12),
  ] as [number, number, number];
  const surf = mixRgb(bgRgb, [ar, ag, ab], 0.08);
  const raised = [
    Math.min(255, surf[0] + 10),
    Math.min(255, surf[1] + 10),
    Math.min(255, surf[2] + 12),
  ];
  const inter = [
    Math.min(255, surf[0] + 22),
    Math.min(255, surf[1] + 22),
    Math.min(255, surf[2] + 26),
  ];
  const shaderMid = mixRgb(bgRgb, [ar, ag, ab], 0.25);

  return {
    id: preset.id,
    name: preset.name || "Custom Dark",
    tagline: `Custom dark · ${accentHex.toUpperCase()}`,
    polarity: "dark",
    defaultShader: preset.defaultShader || "liquid-glass",
    custom: true,
    swatches: [bgHex, accentHex, rgbToHex(...secRgb)],
    shaderColors: [
      [bgRgb[0] / 255, bgRgb[1] / 255, bgRgb[2] / 255],
      [shaderMid[0] / 255, shaderMid[1] / 255, shaderMid[2] / 255],
      [ar / 255, ag / 255, ab / 255],
      [secRgb[0] / 255, secRgb[1] / 255, secRgb[2] / 255],
    ],
    tokens: {
      bg: bgHex,
      bgElevated: rgbToHex(...elev),
      surface: `rgba(${surf[0]}, ${surf[1]}, ${surf[2]}, 0.68)`,
      surfaceRaised: `rgba(${raised[0]}, ${raised[1]}, ${raised[2]}, 0.80)`,
      surfaceInteractive: `rgba(${inter[0]}, ${inter[1]}, ${inter[2]}, 0.88)`,
      surfaceActive: `rgba(${ar}, ${ag}, ${ab}, 0.18)`,
      ink: "#f3f6fa",
      inkMuted: "#a8b4c4",
      accent: accentHex,
      accentSoft: `rgba(${ar}, ${ag}, ${ab}, 0.17)`,
      accentInk: accentInkHex,
      specular: "rgba(255, 255, 255, 0.16)",
      borderSoft: "rgba(255, 255, 255, 0.11)",
      shadowSm: "0 8px 24px rgba(0, 0, 0, 0.38)",
      shadowLg: "0 22px 56px rgba(0, 0, 0, 0.60)",
      selectionBg: `rgba(${ar}, ${ag}, ${ab}, 0.30)`,
      selectionInk: "#ffffff",
    },
  };
}

export function applyAccentOverride(theme: ThemeWorld, customAccentHex: string): ThemeWorld {
  const clean = customAccentHex.trim();
  if (!/^#[0-9a-fA-F]{6}$/.test(clean)) return theme;
  const bgRgb = hexToRgb255(theme.tokens.bg);
  const [ar, ag, ab] = clampAccentForPolarity(hexToRgb255(clean), bgRgb, theme.polarity);
  const accentHex = rgbToHex(ar, ag, ab);
  const accentInk = relativeLuminance(ar, ag, ab) > 0.42 ? "#101216" : "#f8fafc";
  return {
    ...theme,
    shaderColors: [
      theme.shaderColors[0],
      theme.shaderColors[1],
      [ar / 255, ag / 255, ab / 255],
      theme.shaderColors[3],
    ],
    tokens: {
      ...theme.tokens,
      accent: accentHex,
      accentSoft: `rgba(${ar}, ${ag}, ${ab}, ${theme.polarity === "light" ? 0.13 : 0.17})`,
      surfaceActive: `rgba(${ar}, ${ag}, ${ab}, ${theme.polarity === "light" ? 0.14 : 0.19})`,
      accentInk,
      selectionBg: `rgba(${ar}, ${ag}, ${ab}, ${theme.polarity === "light" ? 0.22 : 0.30})`,
    },
  };
}

let pluginThemesCache: CustomThemePreset[] = [];

export function setPluginThemes(presets: CustomThemePreset[]): void {
  pluginThemesCache = presets;
}

export function getAllThemes(customThemes: CustomThemePreset[] = []): ThemeWorld[] {
  return [
    ...THEME_WORLDS,
    ...pluginThemesCache.map((p) => ({ ...buildCustomTheme(p), custom: false, tagline: "Official Plugin Theme" })),
    ...customThemes.map(buildCustomTheme),
  ];
}

export function getThemeById(id: string, customThemes: CustomThemePreset[] = []): ThemeWorld {
  const foundCustom = customThemes.find((c) => c.id === id);
  if (foundCustom) return buildCustomTheme(foundCustom);
  const foundPlugin = pluginThemesCache.find((p) => p.id === id);
  if (foundPlugin) return { ...buildCustomTheme(foundPlugin), custom: false, tagline: "Official Plugin Theme" };
  return THEME_WORLDS.find((t) => t.id === id) ?? THEME_WORLDS[0];
}

const lastCssVars = new Map<string, string>();
const lastDataset = new Map<string, string>();

function setRootDataset(root: HTMLElement, key: string, value: string): void {
  if (lastDataset.get(key) === value) return;
  lastDataset.set(key, value);
  root.dataset[key] = value;
}

function setRootVar(root: HTMLElement, prop: string, value: string): void {
  if (lastCssVars.get(prop) === value) return;
  lastCssVars.set(prop, value);
  root.style.setProperty(prop, value);
}

export function applyThemeCssVars(
  theme: ThemeWorld,
  appearance: AppearanceConfig = DEFAULT_APPEARANCE,
  frostPx = 22,
): void {
  const root = document.documentElement;
  setRootDataset(root, "theme", theme.id);
  setRootDataset(root, "polarity", theme.polarity);
  setRootDataset(root, "material", appearance.material);
  setRootDataset(root, "density", appearance.density);
  setRootDataset(root, "perf", normalizePerformanceMode(appearance.performanceMode));
  setRootDataset(root, "beatMotion", appearance.beatMotion || "off");

  const t = theme.tokens;
  const isLight = theme.polarity === "light";
  const clarity = Math.max(0.25, Math.min(1, appearance.glassClarity));
  const sheen = Math.max(0, Math.min(1, appearance.specularSheen));

  // Scale surface opacity from clarity + material physics while preserving WCAG text legibility
  const matDelta =
    appearance.material === "solid"
      ? 0.34
      : appearance.material === "smoked"
        ? 0.16
        : appearance.material === "frosted"
          ? 0.10
          : appearance.material === "crystal"
            ? -0.20
            : -0.06; // liquid-glass default: visibly translucent refracting glass

  const clarityOffset = (clarity - 0.54) * 0.44;
  const adjustAlpha = (raw: string, floor: number, ceil: number): string => {
    const ch = parseRgbaChannels(raw);
    if (!ch) return raw;
    const nextA =
      appearance.material === "solid"
        ? 0.98
        : Math.max(floor, Math.min(ceil, ch[3] + clarityOffset + matDelta));
    return `rgba(${Math.round(ch[0])}, ${Math.round(ch[1])}, ${Math.round(ch[2])}, ${nextA.toFixed(3)})`;
  };

  // Enforce Edge WebView2 safe DirectComposition backdrop-filter ceiling (<= 26px; 0px in Solid)
  const noBlur = appearance.material === "solid";
  const safeFrost = noBlur ? 0 : Math.max(6, Math.min(26, Math.round(frostPx)));
  const sat =
    appearance.material === "crystal"
      ? "210%"
      : appearance.material === "liquid-glass"
        ? isLight
          ? "185%"
          : "198%"
        : appearance.material === "smoked"
          ? "150%"
          : "175%";
  const bright =
    appearance.material === "liquid-glass"
      ? isLight
        ? "1.03"
        : "1.05"
      : appearance.material === "crystal"
        ? isLight
          ? "1.04"
          : "1.08"
        : "1.0";

  // Specular optical glass rims & catchlight scaled by sheen slider (refined Apple glass optics)
  const rimTopA = (isLight ? 0.78 : 0.15) * (0.35 + sheen * 0.65);
  const rimBotA = (isLight ? 0.18 : 0.045) * (0.35 + sheen * 0.65);
  const rimSideA = (isLight ? 0.24 : 0.05) * (0.35 + sheen * 0.65);
  const edgeA = (isLight ? 0.095 : 0.085) * (0.4 + sheen * 0.6);
  const sheenA = (isLight ? 0.26 : 0.048) * sheen;
  const sheenB = (isLight ? 0.10 : 0.018) * sheen;
  const catchA = (isLight ? 0.24 : 0.065) * sheen;

  const radii =
    appearance.cornerScale === "soft"
      ? { shell: "20px", panel: "16px", card: "12px", row: "10px" }
      : appearance.cornerScale === "pill"
        ? { shell: "34px", panel: "30px", card: "22px", row: "18px" }
        : { shell: "28px", panel: "24px", card: "18px", row: "14px" };

  const densityVars =
    appearance.density === "compact"
      ? { rowPy: "5px", panelPad: "16px", artSize: "36px" }
      : { rowPy: "8px", panelPad: "22px", artSize: "44px" };

  setRootVar(root, "--bg", t.bg);
  setRootVar(root, "--bg-0", t.bg);
  setRootVar(root, "--bg-elevated", t.bgElevated);
  setRootVar(root, "--bg-1", t.bgElevated);
  setRootVar(root, "--surface", adjustAlpha(t.surface, isLight ? 0.52 : 0.44, 0.94));
  setRootVar(root, "--surface-raised", adjustAlpha(t.surfaceRaised, isLight ? 0.64 : 0.56, 0.96));
  setRootVar(
    root,
    "--surface-interactive",
    adjustAlpha(t.surfaceInteractive, isLight ? 0.72 : 0.64, 0.97),
  );
  setRootVar(root, "--surface-active", t.surfaceActive);
  setRootVar(root, "--ink", t.ink);
  setRootVar(root, "--ink-muted", t.inkMuted);
  setRootVar(root, "--accent", t.accent);
  setRootVar(root, "--accent-soft", t.accentSoft);
  setRootVar(root, "--accent-ink", t.accentInk);
  setRootVar(root, "--specular", t.specular);
  setRootVar(root, "--border-soft", t.borderSoft);
  setRootVar(root, "--shadow-sm", t.shadowSm);
  setRootVar(root, "--shadow-lg", t.shadowLg);
  setRootVar(root, "--selection-bg", t.selectionBg);
  setRootVar(root, "--selection-ink", t.selectionInk);

  // Polarity-calibrated semantic status tokens (>= 4.5:1 contrast across dark & light worlds)
  setRootVar(root, "--ok", isLight ? "#1b8048" : "#4ec982");
  setRootVar(root, "--ok-soft", isLight ? "rgba(27, 128, 72, 0.13)" : "rgba(78, 201, 130, 0.15)");
  setRootVar(root, "--ok-ink", isLight ? "#146337" : "#72e0a0");
  setRootVar(root, "--warn", isLight ? "#a6620a" : "#e8a43e");
  setRootVar(root, "--warn-soft", isLight ? "rgba(166, 98, 10, 0.14)" : "rgba(232, 164, 62, 0.16)");
  setRootVar(root, "--warn-ink", isLight ? "#844c06" : "#f6c46d");
  setRootVar(root, "--danger", isLight ? "#b82c2c" : "#e25555");
  setRootVar(root, "--danger-soft", isLight ? "rgba(184, 44, 44, 0.13)" : "rgba(226, 85, 85, 0.16)");
  setRootVar(root, "--danger-ink", isLight ? "#991f1f" : "#ff7b74");

  setRootVar(root, "--frost", `${safeFrost}px`);
  setRootVar(root, "--glass-sat", sat);
  setRootVar(root, "--glass-bright", bright);
  setRootVar(
    root,
    "--glass-rim-top",
    `rgba(255, 255, 255, ${Math.min(0.88, rimTopA).toFixed(3)})`,
  );
  setRootVar(
    root,
    "--glass-rim-bottom",
    isLight
      ? `rgba(18, 28, 42, ${Math.min(0.14, rimBotA * 0.4).toFixed(3)})`
      : `rgba(255, 255, 255, ${Math.min(0.10, rimBotA).toFixed(3)})`,
  );
  setRootVar(
    root,
    "--glass-rim-side",
    `rgba(255, 255, 255, ${Math.min(0.35, rimSideA).toFixed(3)})`,
  );
  setRootVar(
    root,
    "--glass-edge",
    isLight
      ? `rgba(20, 32, 48, ${Math.min(0.12, edgeA).toFixed(3)})`
      : `rgba(255, 255, 255, ${Math.min(0.12, edgeA).toFixed(3)})`,
  );
  setRootVar(root, "--glass-sheen-a", `rgba(255, 255, 255, ${sheenA.toFixed(3)})`);
  setRootVar(root, "--glass-sheen-b", `rgba(255, 255, 255, ${sheenB.toFixed(3)})`);
  setRootVar(root, "--glass-catchlight", `rgba(255, 255, 255, ${catchA.toFixed(3)})`);

  setRootVar(root, "--r-shell", radii.shell);
  setRootVar(root, "--r-panel", radii.panel);
  setRootVar(root, "--r-card", radii.card);
  setRootVar(root, "--r-row", radii.row);
  setRootVar(root, "--row-py", densityVars.rowPy);
  setRootVar(root, "--panel-pad", densityVars.panelPad);
  setRootVar(root, "--art-size", densityVars.artSize);
}

const BOOT_CACHE_KEY = "cadence.cache.boot.v1";

export interface BootThemeSnapshot {
  themeId: string;
  shader: ShaderConfig;
  appearance: AppearanceConfig;
}

export function readBootSnapshot(): BootThemeSnapshot | null {
  try {
    const raw = window.localStorage.getItem(BOOT_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<BootThemeSnapshot>;
    if (!parsed || typeof parsed.themeId !== "string") return null;
    const appearance = { ...DEFAULT_APPEARANCE, ...(parsed.appearance ?? {}) };
    appearance.performanceMode = normalizePerformanceMode(appearance.performanceMode);
    return {
      themeId: parsed.themeId,
      shader: { ...DEFAULT_PERSISTED_STATE.shader, ...(parsed.shader ?? {}) },
      appearance,
    };
  } catch {
    return null;
  }
}

export function saveBootSnapshot(
  themeId: string,
  shader: ShaderConfig,
  appearance: AppearanceConfig,
): void {
  try {
    window.localStorage.setItem(
      BOOT_CACHE_KEY,
      JSON.stringify({ themeId, shader, appearance }),
    );
  } catch {
    // Ignore storage quota or restricted-context errors
  }
}

export function applyCachedBootTheme(): void {
  const snap = readBootSnapshot();
  if (!snap) return;
  const base = getThemeById(snap.themeId, snap.appearance.customThemes);
  const theme = snap.appearance.customAccent
    ? applyAccentOverride(base, snap.appearance.customAccent)
    : base;
  applyThemeCssVars(theme, snap.appearance, snap.shader.frost);
}

const MAX_CHAMELEON_CACHE = 4;
const chameleonCache = new Map<string, ThemeWorld>();
let scratchCanvas: HTMLCanvasElement | null = null;

export function clearChameleonCache(): void {
  chameleonCache.clear();
  scratchCanvas = null;
}

/**
 * Extract a contrast-safe adaptive Chameleon ThemeWorld from cover artwork.
 */
export async function extractAlbumTheme(
  artworkUrl: string,
  fallback: ThemeWorld,
): Promise<ThemeWorld> {
  if (!artworkUrl) return fallback;
  const cached = chameleonCache.get(artworkUrl);
  if (cached) {
    chameleonCache.delete(artworkUrl);
    chameleonCache.set(artworkUrl, cached);
    return cached;
  }
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.crossOrigin = "anonymous";
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("artwork load failed"));
      el.src = artworkUrl;
    });

    const size = 48;
    const canvas = scratchCanvas ?? (scratchCanvas = document.createElement("canvas"));
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) {
      canvas.width = 0;
      canvas.height = 0;
      img.src = "";
      return fallback;
    }

    ctx.drawImage(img, 0, 0, size, size);
    const data = ctx.getImageData(0, 0, size, size).data;
    // Immediately release decoded bitmap & 2D backing store memory
    canvas.width = 0;
    canvas.height = 0;
    img.src = "";

    type Bucket = { r: number; g: number; b: number; count: number; score: number };
    const buckets = new Map<string, Bucket>();

    for (let i = 0; i < data.length; i += 4) {
      const a = data[i + 3];
      if (a < 180) continue;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      const sat = max === 0 ? 0 : (max - min) / max;
      const key = `${r >> 5}-${g >> 5}-${b >> 5}`;
      const existing = buckets.get(key);
      const weight = 1 + sat * 2.5;
      if (existing) {
        existing.r += r;
        existing.g += g;
        existing.b += b;
        existing.count += 1;
        existing.score += weight;
      } else {
        buckets.set(key, { r, g, b, count: 1, score: weight });
      }
    }

    const palette = Array.from(buckets.values())
      .map((bk) => ({
        rgb: [
          Math.round(bk.r / bk.count),
          Math.round(bk.g / bk.count),
          Math.round(bk.b / bk.count),
        ] as [number, number, number],
        score: bk.score,
      }))
      .sort((a, b) => b.score - a.score);

    if (palette.length === 0) return fallback;

    const accentEntry =
      palette.find((p) => {
        const [r, g, b] = p.rgb;
        const max = Math.max(r, g, b);
        const min = Math.min(r, g, b);
        const lum = relativeLuminance(r, g, b);
        return max - min > 35 && lum > 0.14 && lum < 0.78;
      }) ?? palette[0];

    const secondaryEntry =
      palette.find((p) => {
        const d = Math.hypot(
          p.rgb[0] - accentEntry.rgb[0],
          p.rgb[1] - accentEntry.rgb[1],
          p.rgb[2] - accentEntry.rgb[2],
        );
        return d > 70;
      }) ?? accentEntry;

    const baseSrc = palette[palette.length - 1].rgb;
    const bgRgb: [number, number, number] = [
      Math.min(28, Math.round(baseSrc[0] * 0.22 + 8)),
      Math.min(28, Math.round(baseSrc[1] * 0.22 + 8)),
      Math.min(32, Math.round(baseSrc[2] * 0.22 + 10)),
    ];

    const [ar, ag, ab] = clampAccentForPolarity(accentEntry.rgb, bgRgb, "dark");
    const accentHex = rgbToHex(ar, ag, ab);
    const accentLum = relativeLuminance(ar, ag, ab);
    const accentInkHex = accentLum > 0.42 ? "#101216" : "#f8fafc";

    const bgHex = rgbToHex(...bgRgb);
    const bgElevatedHex = rgbToHex(bgRgb[0] + 10, bgRgb[1] + 10, bgRgb[2] + 12);

    const derived: ThemeWorld = {
      id: "chameleon",
      name: "Chameleon (Album-Art)",
      tagline: "Live perceptual palette from active cover art",
      polarity: "dark",
      defaultShader: fallback.defaultShader,
      swatches: [bgHex, accentHex, rgbToHex(...secondaryEntry.rgb)],
      shaderColors: [
        [bgRgb[0] / 255, bgRgb[1] / 255, bgRgb[2] / 255],
        [
          Math.min(1, (bgRgb[0] + ar * 0.28) / 255),
          Math.min(1, (bgRgb[1] + ag * 0.28) / 255),
          Math.min(1, (bgRgb[2] + ab * 0.28) / 255),
        ],
        [ar / 255, ag / 255, ab / 255],
        [
          secondaryEntry.rgb[0] / 255,
          secondaryEntry.rgb[1] / 255,
          secondaryEntry.rgb[2] / 255,
        ],
      ],
      tokens: {
        bg: bgHex,
        bgElevated: bgElevatedHex,
        surface: `rgba(${bgRgb[0] + 12}, ${bgRgb[1] + 12}, ${bgRgb[2] + 16}, 0.70)`,
        surfaceRaised: `rgba(${bgRgb[0] + 22}, ${bgRgb[1] + 22}, ${bgRgb[2] + 28}, 0.82)`,
        surfaceInteractive: `rgba(${bgRgb[0] + 34}, ${bgRgb[1] + 34}, ${bgRgb[2] + 42}, 0.88)`,
        surfaceActive: `rgba(${ar}, ${ag}, ${ab}, 0.19)`,
        ink: "#f4f6f9",
        inkMuted: "#b6becb",
        accent: accentHex,
        accentSoft: `rgba(${ar}, ${ag}, ${ab}, 0.18)`,
        accentInk: accentInkHex,
        specular: "rgba(255, 255, 255, 0.15)",
        borderSoft: "rgba(255, 255, 255, 0.10)",
        shadowSm: "0 6px 20px rgba(0, 0, 0, 0.42)",
        shadowLg: "0 22px 56px rgba(0, 0, 0, 0.62)",
        selectionBg: `rgba(${ar}, ${ag}, ${ab}, 0.30)`,
        selectionInk: "#ffffff",
      },
    };
    if (chameleonCache.size >= MAX_CHAMELEON_CACHE) {
      const oldest = chameleonCache.keys().next().value;
      if (oldest) chameleonCache.delete(oldest);
    }
    chameleonCache.set(artworkUrl, derived);
    return derived;
  } catch {
    return fallback;
  }
}
