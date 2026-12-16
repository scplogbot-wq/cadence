import {
  AppearanceConfig, CustomThemePreset, DEFAULT_APPEARANCE, DEFAULT_PERSISTED_STATE,
  normalizePerformanceMode, ShaderConfig,
} from "../api/bridge";

export type RgbTriple = [number, number, number];

export interface ThemeWorld {
  id: string; name: string; tagline: string; polarity: "dark" | "light"; defaultShader: string;
  custom?: boolean; swatches: [string, string, string];
  shaderColors: [RgbTriple, RgbTriple, RgbTriple, RgbTriple];
  tokens: {
    bg: string; bgElevated: string; surface: string; surfaceRaised: string;
    surfaceInteractive: string; surfaceActive: string; ink: string; inkMuted: string;
    accent: string; accentSoft: string; accentInk: string; specular: string;
    borderSoft: string; shadowSm: string; shadowLg: string; selectionBg: string; selectionInk: string;
  };
}

const STRICT_HEX_RE = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i;

export function hexToRgb255(hex: string): [number, number, number] {
  const m = STRICT_HEX_RE.exec(hex.trim());
  if (!m) return [20, 20, 22];
  const c = m[1];
  const full = c.length === 3 ? c[0] + c[0] + c[1] + c[1] + c[2] + c[2] : c;
  const n = parseInt(full, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
const hexToRgb01 = (hex: string): RgbTriple => { const [r, g, b] = hexToRgb255(hex); return [r / 255, g / 255, b / 255]; };
const rgbToHex = (r: number, g: number, b: number) =>
  `#${[r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("")}`;
const relativeLuminance = (r: number, g: number, b: number) => {
  const lin = (c: number) => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
};
const contrastRatio = (a: RgbTriple, b: RgbTriple) => {
  const l1 = relativeLuminance(...a), l2 = relativeLuminance(...b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
};
export const measureHexContrast = (hexA: string, hexB: string) => contrastRatio(hexToRgb255(hexA), hexToRgb255(hexB));

function clampAccentForPolarity(accentRgb: RgbTriple, bgRgb: RgbTriple, polarity: "dark" | "light"): RgbTriple {
  let [r, g, b] = accentRgb;
  for (let i = 0; i < 24 && contrastRatio([r, g, b], bgRgb) < 4.5; i++) {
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
  return m ? [parseFloat(m[1]), parseFloat(m[2]), parseFloat(m[3]), m[4] !== undefined ? parseFloat(m[4]) : 1] : null;
}

function compositeOver(fg: string, bg: RgbTriple): RgbTriple {
  const ch = parseRgbaChannels(fg);
  if (!ch) return bg;
  const a = ch[3];
  return [
    Math.round(ch[0] * a + bg[0] * (1 - a)),
    Math.round(ch[1] * a + bg[1] * (1 - a)),
    Math.round(ch[2] * a + bg[2] * (1 - a)),
  ];
}

const mixRgb = (a: RgbTriple, b: RgbTriple, t: number): RgbTriple =>
  [Math.round(a[0] + (b[0] - a[0]) * t), Math.round(a[1] + (b[1] - a[1]) * t), Math.round(a[2] + (b[2] - a[2]) * t)];

const pickAccentInk = (rgb: RgbTriple) =>
  contrastRatio(rgb, [16, 18, 22]) >= contrastRatio(rgb, [255, 255, 255]) ? "#101216" : "#ffffff";

export const CURATED_ACCENT_CHIPS = [
  { name: "Copper Ember", hex: "#e87a3e" }, { name: "Glacier Cyan", hex: "#2bb3c0" },
  { name: "Sky Glass", hex: "#38bdf8" }, { name: "Cobalt Blue", hex: "#2563eb" },
  { name: "Emerald Jade", hex: "#2dd4a8" }, { name: "Honey Brass", hex: "#e5a93b" },
  { name: "Coral Flame", hex: "#f26b4e" }, { name: "Rose Copper", hex: "#e6736c" },
  { name: "Crimson Ink", hex: "#c93b4b" }, { name: "Mercury Silver", hex: "#e4e4e7" },
] as const;

type ThemeRow = [string, string, string, "d" | "l", string, [string, string, string], [string, string, string, string], string[]];
const RAW_THEMES: ThemeRow[] = [
  ["interstellar-horizon","Interstellar Horizon","Gargantua accretion gold, deep void slate & relativistic photon cyan","d","event-horizon",["#05070e","#f5a642","#5cc8ff"],["#04060c","#111b30","#f5a642","#6ad4ff"],["#05070e","#0c111f","rgba(11, 16, 28, 0.66)","rgba(18, 26, 44, 0.80)","rgba(26, 38, 62, 0.86)","rgba(245, 166, 66, 0.18)","#f4f6fc","#9aa8c4","#f5a642","rgba(245, 166, 66, 0.16)","#170e03","rgba(255, 228, 186, 0.18)","rgba(186, 214, 255, 0.11)","0 8px 24px rgba(0, 3, 12, 0.42)","0 22px 58px rgba(0, 3, 12, 0.64)","rgba(245, 166, 66, 0.30)","#fffaf2"]],
  ["obsidian-ember","Obsidian Ember","Warm charcoal, burnt amber & liquid copper glow","d","liquid-glass",["#0c0b0a","#e87a3e","#f3d7b6"],["#0c0a09","#2a160c","#e87a3e","#f3b075"],["#0c0b0a","#151311","rgba(24, 20, 17, 0.68)","rgba(35, 29, 24, 0.80)","rgba(48, 39, 32, 0.86)","rgba(232, 122, 62, 0.18)","#f6efe7","#bcaea0","#e87a3e","rgba(232, 122, 62, 0.16)","#160d07","rgba(255, 234, 214, 0.16)","rgba(255, 224, 194, 0.11)","0 8px 24px rgba(0, 0, 0, 0.34)","0 20px 54px rgba(0, 0, 0, 0.55)","rgba(232, 122, 62, 0.32)","#fff8f0"]],
  ["cobalt-studio","Cobalt Glass","Nocturnal sapphire slate, refracted sky & crystalline ice","d","liquid-glass",["#08101c","#38bdf8","#bae6fd"],["#070f1b","#122642","#38bdf8","#bae6fd"],["#08101c","#101c2f","rgba(14, 26, 44, 0.66)","rgba(21, 38, 63, 0.78)","rgba(31, 54, 86, 0.86)","rgba(56, 189, 248, 0.18)","#eff7ff","#9db8d4","#38bdf8","rgba(56, 189, 248, 0.16)","#041624","rgba(214, 240, 255, 0.18)","rgba(186, 230, 253, 0.12)","0 8px 24px rgba(2, 8, 20, 0.38)","0 22px 56px rgba(2, 8, 20, 0.58)","rgba(56, 189, 248, 0.30)","#f5fbff"]],
  ["glacier-glass","Glacier Glass","Apple-inspired translucent ice, ocean slate & optical mist","l","liquid-glass",["#ecf4f8","#0e7490","#0b2230"],["#eaf3f7","#d0e6f0","#0e7490","#5ec4d9"],["#ecf4f8","#ffffff","rgba(248, 253, 255, 0.68)","rgba(255, 255, 255, 0.84)","rgba(225, 239, 246, 0.90)","rgba(14, 116, 144, 0.13)","#0b2230","#476576","#0e7490","rgba(14, 116, 144, 0.13)","#f4fcff","rgba(255, 255, 255, 0.92)","rgba(11, 34, 48, 0.09)","0 8px 22px rgba(11, 40, 58, 0.09)","0 22px 52px rgba(11, 40, 58, 0.15)","rgba(14, 116, 144, 0.20)","#0b2230"]],
  ["alabaster-studio","Alabaster Studio","Warm porcelain, espresso ink & vermilion","l","fluted-glass",["#f6f3ee","#c84b28","#1b1815"],["#f6f2eb","#eadfd3","#c84b28","#e89a6a"],["#f6f3ee","#ffffff","rgba(255, 253, 249, 0.72)","rgba(255, 255, 255, 0.88)","rgba(240, 234, 225, 0.92)","rgba(200, 75, 40, 0.12)","#1b1815","#61574e","#c84b28","rgba(200, 75, 40, 0.12)","#fffaf7","rgba(255, 255, 255, 0.88)","rgba(38, 28, 20, 0.09)","0 6px 20px rgba(42, 30, 18, 0.08)","0 22px 52px rgba(42, 30, 18, 0.14)","rgba(200, 75, 40, 0.22)","#1b1815"]],
  ["kyoto-moss","Kyoto Moss","Forest slate, celadon jade & warm mist","d","painterly-horizon",["#0b120e","#4db88a","#d9ede1"],["#09110d","#163024","#4db88a","#a8e0c2"],["#0b120e","#121d17","rgba(16, 28, 22, 0.70)","rgba(24, 41, 32, 0.82)","rgba(34, 57, 45, 0.88)","rgba(77, 184, 138, 0.18)","#e6f2eb","#98b8a6","#4db88a","rgba(77, 184, 138, 0.16)","#051910","rgba(206, 245, 224, 0.15)","rgba(180, 232, 205, 0.11)","0 6px 20px rgba(2, 10, 6, 0.36)","0 20px 54px rgba(2, 10, 6, 0.56)","rgba(77, 184, 138, 0.30)","#f4fbf7"]],
  ["matcha-ceramic","Matcha Ceramic","Celadon porcelain glaze, sumi charcoal & botanical jade","l","silk-folds",["#eff4ef","#1f7a53","#18261e"],["#eef4ee","#d6e6d8","#1f7a53","#79be98"],["#eff4ef","#fbfdfb","rgba(250, 253, 250, 0.72)","rgba(255, 255, 255, 0.88)","rgba(227, 238, 229, 0.92)","rgba(31, 122, 83, 0.13)","#18261e","#51695b","#1f7a53","rgba(31, 122, 83, 0.12)","#f5fcf7","rgba(255, 255, 255, 0.90)","rgba(24, 38, 30, 0.08)","0 6px 20px rgba(20, 42, 28, 0.08)","0 22px 50px rgba(20, 42, 28, 0.14)","rgba(31, 122, 83, 0.20)","#18261e"]],
  ["aegean-caustics","Aegean Caustics","Abyssal navy, sunlit teal & seafoam light","d","water-caustics",["#07111a","#2bb3c0","#d4f2f4"],["#061019","#0e3244","#2bb3c0","#8ce4ea"],["#07111a","#0e1d2b","rgba(12, 27, 40, 0.70)","rgba(19, 40, 58, 0.82)","rgba(27, 56, 80, 0.88)","rgba(43, 179, 192, 0.18)","#e7f5f8","#92b8c4","#2bb3c0","rgba(43, 179, 192, 0.17)","#031619","rgba(190, 244, 250, 0.16)","rgba(170, 234, 242, 0.11)","0 6px 22px rgba(2, 9, 16, 0.40)","0 22px 56px rgba(2, 9, 16, 0.60)","rgba(43, 179, 192, 0.30)","#f0fcfe"]],
  ["nordic-frost","Nordic Frost","Glacier snow, cobalt ink & prism blue","l","prism-dispersion",["#eef3f7","#2563eb","#0f2238"],["#edf3f8","#d7e4f2","#2563eb","#68a4f7"],["#eef3f7","#ffffff","rgba(250, 252, 255, 0.74)","rgba(255, 255, 255, 0.90)","rgba(229, 237, 246, 0.92)","rgba(37, 99, 235, 0.12)","#0f2238","#4a617a","#2563eb","rgba(37, 99, 235, 0.12)","#f8fbff","rgba(255, 255, 255, 0.92)","rgba(15, 34, 56, 0.08)","0 6px 20px rgba(15, 34, 56, 0.08)","0 22px 50px rgba(15, 34, 56, 0.14)","rgba(37, 99, 235, 0.20)","#0f2238"]],
  ["amber-espresso","Amber Espresso","Roasted mahogany dark, honey brass & bokeh warmth","d","velvet-bokeh",["#140d09","#e5a93b","#f8e3b4"],["#130c08","#311d11","#e5a93b","#f6d999"],["#140d09","#20150f","rgba(30, 20, 14, 0.70)","rgba(44, 29, 20, 0.82)","rgba(59, 40, 28, 0.88)","rgba(229, 169, 59, 0.18)","#faf1e4","#c8b29b","#e5a93b","rgba(229, 169, 59, 0.17)","#1a1104","rgba(255, 232, 188, 0.15)","rgba(246, 217, 153, 0.11)","0 6px 22px rgba(8, 3, 1, 0.42)","0 22px 56px rgba(8, 3, 1, 0.62)","rgba(229, 169, 59, 0.30)","#fff9ef"]],
  ["rosewood-copper","Rosewood Copper","Deep burgundy cedar, brushed rose copper & warm ivory","d","velvet-bokeh",["#160c0e","#e6736c","#f6ccc4"],["#160b0d","#3b1920","#e6736c","#f6c5ba"],["#160c0e","#231317","rgba(33, 18, 22, 0.70)","rgba(48, 26, 32, 0.82)","rgba(64, 36, 44, 0.88)","rgba(230, 115, 108, 0.19)","#fbf0f1","#cba9ae","#e6736c","rgba(230, 115, 108, 0.18)","#1c0909","rgba(255, 220, 218, 0.15)","rgba(246, 197, 186, 0.11)","0 6px 22px rgba(10, 2, 4, 0.42)","0 22px 56px rgba(10, 2, 4, 0.62)","rgba(230, 115, 108, 0.30)","#fff6f6"]],
  ["sahara-dune","Sahara Dune","Ochre parchment, umber ink & terracotta","l","grain-gradient",["#f4eadb","#b84a1e","#2a1d12"],["#f3e9d8","#e3cfb2","#b84a1e","#de8c49"],["#f4eadb","#fcf7ef","rgba(252, 246, 236, 0.74)","rgba(255, 251, 244, 0.90)","rgba(235, 221, 200, 0.92)","rgba(184, 74, 30, 0.13)","#2a1d12","#6c5643","#b84a1e","rgba(184, 74, 30, 0.13)","#fffaf4","rgba(255, 252, 246, 0.88)","rgba(42, 29, 18, 0.09)","0 6px 20px rgba(54, 34, 14, 0.09)","0 22px 52px rgba(54, 34, 14, 0.15)","rgba(184, 74, 30, 0.22)","#2a1d12"]],
  ["titanium-mist","Titanium Mist","Brushed silver aluminum, graphite ink & crisp studio edge","l","fluted-glass",["#eceef1","#334155","#11161d"],["#eceef1","#d4d9e0","#334155","#8896a8"],["#eceef1","#ffffff","rgba(250, 251, 253, 0.72)","rgba(255, 255, 255, 0.90)","rgba(229, 233, 239, 0.92)","rgba(51, 65, 85, 0.13)","#11161d","#55606e","#334155","rgba(51, 65, 85, 0.12)","#f8fafc","rgba(255, 255, 255, 0.92)","rgba(17, 22, 29, 0.09)","0 6px 20px rgba(17, 22, 29, 0.08)","0 22px 50px rgba(17, 22, 29, 0.14)","rgba(51, 65, 85, 0.20)","#11161d"]],
  ["midnight-vinyl","Midnight Vinyl","Deep slate navy, warm brass & ivory sleeve","d","orb-sphere",["#0a0d16","#d9a441","#f4eedc"],["#090c16","#1a223b","#d9a441","#f1cf7a"],["#0a0d16","#121727","rgba(17, 22, 37, 0.70)","rgba(26, 33, 54, 0.82)","rgba(37, 46, 74, 0.88)","rgba(217, 164, 65, 0.18)","#f3efe4","#a8aebf","#d9a441","rgba(217, 164, 65, 0.17)","#171104","rgba(248, 236, 200, 0.15)","rgba(232, 218, 178, 0.10)","0 6px 20px rgba(2, 4, 12, 0.40)","0 22px 56px rgba(2, 4, 12, 0.62)","rgba(217, 164, 65, 0.30)","#fcf8ee"]],
  ["boreal-aurora","Boreal Aurora","Arctic night, aurora emerald & ice cyan","d","aurora-curtains",["#070d12","#2dd4a8","#38bdf8"],["#060c12","#112936","#2dd4a8","#38bdf8"],["#070d12","#0e1922","rgba(12, 23, 31, 0.70)","rgba(19, 35, 47, 0.82)","rgba(28, 50, 66, 0.88)","rgba(45, 212, 168, 0.17)","#e9f6f5","#93b8b9","#2dd4a8","rgba(45, 212, 168, 0.16)","#041c15","rgba(202, 250, 240, 0.15)","rgba(182, 244, 232, 0.11)","0 6px 22px rgba(2, 7, 12, 0.42)","0 22px 56px rgba(2, 7, 12, 0.62)","rgba(45, 212, 168, 0.28)","#f2fbf9"]],
  ["sakura-paper","Sakura Paper","Blush washi, sumi ink & persimmon","l","silk-folds",["#faf2f0","#c93b4b","#26181a"],["#faf1ef","#f0d8d4","#c93b4b","#eb8c84"],["#faf2f0","#ffffff","rgba(255, 250, 249, 0.74)","rgba(255, 255, 255, 0.90)","rgba(244, 229, 226, 0.92)","rgba(201, 59, 75, 0.12)","#26181a","#6e5155","#c93b4b","rgba(201, 59, 75, 0.12)","#fff9f9","rgba(255, 255, 255, 0.90)","rgba(38, 24, 26, 0.08)","0 6px 20px rgba(56, 22, 26, 0.08)","0 22px 52px rgba(56, 22, 26, 0.14)","rgba(201, 59, 75, 0.20)","#26181a"]],
  ["monolith-ink","Monolith Ink","Graphite studio, mercury silver & pure contrast","d","ridgeline-waves",["#0e0e10","#e4e4e7","#71717a"],["#0d0d0f","#232328","#d4d4d8","#f4f4f5"],["#0e0e10","#18181b","rgba(24, 24, 28, 0.72)","rgba(36, 36, 42, 0.84)","rgba(50, 50, 58, 0.90)","rgba(244, 244, 245, 0.14)","#f4f4f5","#a1a1aa","#e4e4e7","rgba(244, 244, 245, 0.14)","#09090b","rgba(255, 255, 255, 0.15)","rgba(255, 255, 255, 0.10)","0 6px 20px rgba(0, 0, 0, 0.38)","0 22px 56px rgba(0, 0, 0, 0.62)","rgba(244, 244, 245, 0.26)","#ffffff"]],
  ["terracotta-sunset","Terracotta Sunset","Deep clay, sunlit coral & golden hour","d","film-light-leak",["#1a0e0c","#f26b4e","#f4b95a"],["#180d0b","#421c16","#f26b4e","#f4b95a"],["#1a0e0c","#261512","rgba(36, 20, 17, 0.70)","rgba(51, 29, 24, 0.82)","rgba(68, 39, 32, 0.88)","rgba(242, 107, 78, 0.19)","#fdf1ec","#cfaca0","#f26b4e","rgba(242, 107, 78, 0.18)","#1d0905","rgba(255, 222, 204, 0.16)","rgba(255, 210, 190, 0.11)","0 6px 20px rgba(10, 2, 1, 0.40)","0 22px 56px rgba(10, 2, 1, 0.62)","rgba(242, 107, 78, 0.32)","#fff6f2"]],
  ["chameleon","Chameleon (Album-Art)","Adaptive colors extracted live from playing artwork","d","gradient-mesh",["#101216","#e87a3e","#8cd4c5"],["#101216","#232933","#e87a3e","#8cd4c5"],["#101216","#181c22","rgba(22, 26, 33, 0.70)","rgba(32, 37, 46, 0.82)","rgba(44, 51, 64, 0.88)","rgba(232, 122, 62, 0.18)","#f3f5f8","#a8b2c2","#e87a3e","rgba(232, 122, 62, 0.17)","#140b06","rgba(255, 255, 255, 0.15)","rgba(255, 255, 255, 0.10)","0 6px 20px rgba(0, 0, 0, 0.40)","0 22px 56px rgba(0, 0, 0, 0.60)","rgba(232, 122, 62, 0.30)","#ffffff"]],
];

export const THEME_WORLDS: ThemeWorld[] = RAW_THEMES.map(([id, name, tagline, pol, defaultShader, swatches, sc, t]) => ({
  id, name, tagline, polarity: pol === "l" ? "light" : "dark", defaultShader, swatches,
  shaderColors: [hexToRgb01(sc[0]), hexToRgb01(sc[1]), hexToRgb01(sc[2]), hexToRgb01(sc[3])],
  tokens: {
    bg: t[0], bgElevated: t[1], surface: t[2], surfaceRaised: t[3], surfaceInteractive: t[4],
    surfaceActive: t[5], ink: t[6], inkMuted: t[7], accent: t[8], accentSoft: t[9], accentInk: t[10],
    specular: t[11], borderSoft: t[12], shadowSm: t[13], shadowLg: t[14], selectionBg: t[15], selectionInk: t[16],
  },
}));
const THEME_BY_ID = new Map<string, ThemeWorld>(THEME_WORLDS.map((t) => [t.id, t]));

export function buildCustomTheme(preset: CustomThemePreset): ThemeWorld {
  const polarity: "dark" | "light" = preset.polarity === "light" ? "light" : "dark";
  const rawBase = hexToRgb255(preset.base || (polarity === "light" ? "#eef3f7" : "#0e1014"));
  const bgRgb: RgbTriple = polarity === "dark"
    ? [Math.min(34, Math.round(rawBase[0] * 0.45 + 6)), Math.min(34, Math.round(rawBase[1] * 0.45 + 6)), Math.min(38, Math.round(rawBase[2] * 0.45 + 7))]
    : [Math.max(226, Math.round(234 + (rawBase[0] - 128) * 0.16)), Math.max(226, Math.round(234 + (rawBase[1] - 128) * 0.16)), Math.max(228, Math.round(236 + (rawBase[2] - 128) * 0.16))];
  const [ar, ag, ab] = clampAccentForPolarity(hexToRgb255(preset.accent || "#38bdf8"), bgRgb, polarity);
  const accentHex = rgbToHex(ar, ag, ab);
  const accentInk = pickAccentInk([ar, ag, ab]);
  const secRgb = hexToRgb255(preset.secondary || accentHex);
  const bgHex = rgbToHex(...bgRgb);
  const isLight = polarity === "light";
  const surf = isLight ? mixRgb(bgRgb, [255, 255, 255], 0.72) : mixRgb(bgRgb, [ar, ag, ab], 0.08);
  const shaderMid = isLight ? mixRgb(bgRgb, secRgb, 0.22) : mixRgb(bgRgb, [ar, ag, ab], 0.25);
  const inter = isLight ? mixRgb(bgRgb, [ar, ag, ab], 0.08) : [Math.min(255, surf[0] + 22), Math.min(255, surf[1] + 22), Math.min(255, surf[2] + 26)];

  return {
    id: preset.id, name: preset.name || (isLight ? "Custom Light" : "Custom Dark"),
    tagline: `Custom ${polarity} · ${accentHex.toUpperCase()}`, polarity,
    defaultShader: preset.defaultShader || "liquid-glass", custom: true,
    swatches: [bgHex, accentHex, rgbToHex(...secRgb)],
    shaderColors: [
      [bgRgb[0] / 255, bgRgb[1] / 255, bgRgb[2] / 255], [shaderMid[0] / 255, shaderMid[1] / 255, shaderMid[2] / 255],
      [ar / 255, ag / 255, ab / 255], [secRgb[0] / 255, secRgb[1] / 255, secRgb[2] / 255],
    ],
    tokens: isLight ? {
      bg: bgHex, bgElevated: "#ffffff", surface: `rgba(${surf[0]}, ${surf[1]}, ${surf[2]}, 0.72)`,
      surfaceRaised: "rgba(255, 255, 255, 0.88)", surfaceInteractive: `rgba(${inter[0]}, ${inter[1]}, ${inter[2]}, 0.92)`,
      surfaceActive: `rgba(${ar}, ${ag}, ${ab}, 0.14)`, ink: "#131b24", inkMuted: "#4e5e6e",
      accent: accentHex, accentSoft: `rgba(${ar}, ${ag}, ${ab}, 0.13)`, accentInk,
      specular: "rgba(255, 255, 255, 0.92)", borderSoft: "rgba(19, 27, 36, 0.09)",
      shadowSm: "0 8px 22px rgba(15, 28, 42, 0.09)", shadowLg: "0 22px 52px rgba(15, 28, 42, 0.15)",
      selectionBg: `rgba(${ar}, ${ag}, ${ab}, 0.22)`, selectionInk: "#131b24",
    } : {
      bg: bgHex, bgElevated: rgbToHex(Math.min(255, bgRgb[0] + 10), Math.min(255, bgRgb[1] + 10), Math.min(255, bgRgb[2] + 12)),
      surface: `rgba(${surf[0]}, ${surf[1]}, ${surf[2]}, 0.68)`,
      surfaceRaised: `rgba(${Math.min(255, surf[0] + 10)}, ${Math.min(255, surf[1] + 10)}, ${Math.min(255, surf[2] + 12)}, 0.80)`,
      surfaceInteractive: `rgba(${inter[0]}, ${inter[1]}, ${inter[2]}, 0.88)`,
      surfaceActive: `rgba(${ar}, ${ag}, ${ab}, 0.18)`, ink: "#f3f6fa", inkMuted: "#a8b4c4",
      accent: accentHex, accentSoft: `rgba(${ar}, ${ag}, ${ab}, 0.17)`, accentInk,
      specular: "rgba(255, 255, 255, 0.16)", borderSoft: "rgba(255, 255, 255, 0.11)",
      shadowSm: "0 8px 24px rgba(0, 0, 0, 0.38)", shadowLg: "0 22px 56px rgba(0, 0, 0, 0.60)",
      selectionBg: `rgba(${ar}, ${ag}, ${ab}, 0.30)`, selectionInk: "#ffffff",
    },
  };
}

export function applyAccentOverride(theme: ThemeWorld, customAccentHex: string): ThemeWorld {
  const clean = customAccentHex.trim();
  if (!/^#[0-9a-fA-F]{6}$/.test(clean)) return theme;
  const [ar, ag, ab] = clampAccentForPolarity(hexToRgb255(clean), hexToRgb255(theme.tokens.bg), theme.polarity);
  const accent = rgbToHex(ar, ag, ab);
  const light = theme.polarity === "light";
  return {
    ...theme,
    shaderColors: [theme.shaderColors[0], theme.shaderColors[1], [ar / 255, ag / 255, ab / 255], theme.shaderColors[3]],
    tokens: {
      ...theme.tokens, accent,
      accentSoft: `rgba(${ar}, ${ag}, ${ab}, ${light ? 0.13 : 0.17})`,
      surfaceActive: `rgba(${ar}, ${ag}, ${ab}, ${light ? 0.14 : 0.19})`,
      accentInk: pickAccentInk([ar, ag, ab]),
      selectionBg: `rgba(${ar}, ${ag}, ${ab}, ${light ? 0.22 : 0.30})`,
    },
  };
}

let pluginThemesBuilt: ThemeWorld[] = [];
const pluginThemeMap = new Map<string, ThemeWorld>();
export function setPluginThemes(presets: CustomThemePreset[]): void {
  pluginThemeMap.clear();
  pluginThemesBuilt = presets.map((p) => {
    const built: ThemeWorld = { ...buildCustomTheme(p), custom: false, tagline: "Official Plugin Theme" };
    pluginThemeMap.set(built.id, built);
    return built;
  });
}

export function getAllThemes(customThemes: CustomThemePreset[] = []): ThemeWorld[] {
  return [...THEME_WORLDS, ...pluginThemesBuilt, ...customThemes.map(buildCustomTheme)];
}

export function getThemeById(id: string, customThemes?: CustomThemePreset[]): ThemeWorld {
  if (customThemes?.length) {
    for (let i = 0; i < customThemes.length; i++) if (customThemes[i].id === id) return buildCustomTheme(customThemes[i]);
  }
  return pluginThemeMap.get(id) ?? THEME_BY_ID.get(id) ?? THEME_WORLDS[0];
}

const lastCssVars = new Map<string, string>();
const lastDataset = new Map<string, string>();
export function invalidateThemeVarCache(props?: Iterable<string>): void {
  if (!props) {
    lastCssVars.clear();
    lastDataset.clear();
    return;
  }
  for (const prop of props) {
    lastCssVars.delete(prop);
  }
}
const setRootDataset = (root: HTMLElement, key: string, val: string) => {
  if (lastDataset.get(key) !== val) { lastDataset.set(key, val); root.dataset[key] = val; }
};
const setRootVar = (root: HTMLElement, prop: string, val: string) => {
  if (lastCssVars.get(prop) !== val) { lastCssVars.set(prop, val); root.style.setProperty(prop, val); }
};

export function applyThemeCssVars(theme: ThemeWorld, appearance: AppearanceConfig = DEFAULT_APPEARANCE, frostPx = 22): void {
  const root = document.documentElement;
  setRootDataset(root, "theme", theme.id);
  setRootDataset(root, "polarity", theme.polarity);
  setRootDataset(root, "material", appearance.material);
  setRootDataset(root, "density", appearance.density);
  setRootDataset(root, "perf", normalizePerformanceMode(appearance.performanceMode));
  setRootDataset(root, "beatMotion", appearance.beatMotion || "off");

  const t = theme.tokens, isLight = theme.polarity === "light", mat = appearance.material;
  const colorScheme = isLight ? "light" : "dark";
  if (lastDataset.get("__colorScheme") !== colorScheme) {
    lastDataset.set("__colorScheme", colorScheme);
    root.style.colorScheme = colorScheme;
  }
  const clarity = Math.max(0.25, Math.min(1, appearance.glassClarity));
  const sheen = Math.max(0, Math.min(1, appearance.specularSheen));
  const matDelta = mat === "solid" ? 0.34 : mat === "smoked" ? 0.16 : mat === "frosted" ? 0.10 : mat === "crystal" ? -0.20 : -0.06;
  const clarityOffset = (clarity - 0.54) * 0.44;
  const adjustAlpha = (raw: string, floor: number, ceil: number) => {
    const ch = parseRgbaChannels(raw);
    if (!ch) return raw;
    const a = mat === "solid" ? 0.98 : Math.max(floor, Math.min(ceil, ch[3] + clarityOffset + matDelta));
    return `rgba(${Math.round(ch[0])}, ${Math.round(ch[1])}, ${Math.round(ch[2])}, ${a.toFixed(3)})`;
  };
  const safeFrost = mat === "solid" ? 0 : Math.max(6, Math.min(24, Math.round(frostPx)));
  const sat = mat === "crystal" ? "210%" : mat === "liquid-glass" ? (isLight ? "185%" : "198%") : mat === "smoked" ? "150%" : "175%";
  const bright = mat === "liquid-glass" ? (isLight ? "1.03" : "1.05") : mat === "crystal" ? (isLight ? "1.04" : "1.08") : "1.0";
  const rimScale = 0.35 + sheen * 0.65;
  const radii = appearance.cornerScale === "soft" ? ["20px", "16px", "12px", "10px"]
    : appearance.cornerScale === "pill" ? ["34px", "30px", "22px", "18px"] : ["28px", "24px", "18px", "14px"];
  const density = appearance.density === "compact" ? ["5px", "16px", "36px"] : ["8px", "22px", "44px"];

  const surfaceVal = adjustAlpha(t.surface, isLight ? 0.52 : 0.44, 0.94);
  const raisedVal = adjustAlpha(t.surfaceRaised, isLight ? 0.64 : 0.56, 0.96);
  const interVal = adjustAlpha(t.surfaceInteractive, isLight ? 0.72 : 0.64, 0.97);
  const bgRgb = hexToRgb255(t.bg);
  const surfRgb = compositeOver(surfaceVal, bgRgb);
  const raisedRgb = compositeOver(raisedVal, surfRgb);
  const softOnSurf = compositeOver(t.accentSoft, surfRgb);
  const softOnRaised = compositeOver(t.accentSoft, raisedRgb);
  const accentRgb = hexToRgb255(t.accent);
  let fgRgb = clampAccentForPolarity(accentRgb, softOnSurf, theme.polarity);
  fgRgb = clampAccentForPolarity(fgRgb, softOnRaised, theme.polarity);
  fgRgb = clampAccentForPolarity(fgRgb, surfRgb, theme.polarity);
  fgRgb = clampAccentForPolarity(fgRgb, raisedRgb, theme.polarity);
  const accentFg = rgbToHex(...fgRgb);

  const vars: [string, string][] = [
    ["--bg", t.bg], ["--bg-0", t.bg], ["--bg-elevated", t.bgElevated], ["--bg-1", t.bgElevated],
    ["--surface", surfaceVal],
    ["--surface-raised", raisedVal],
    ["--surface-interactive", interVal],
    ["--surface-active", t.surfaceActive], ["--ink", t.ink], ["--ink-muted", t.inkMuted],
    ["--accent", t.accent], ["--accent-soft", t.accentSoft], ["--accent-ink", t.accentInk], ["--accent-fg", accentFg],
    ["--specular", t.specular], ["--border-soft", t.borderSoft], ["--shadow-sm", t.shadowSm],
    ["--shadow-lg", t.shadowLg], ["--selection-bg", t.selectionBg], ["--selection-ink", t.selectionInk],
    ["--ok", isLight ? "#1b8048" : "#4ec982"], ["--ok-soft", isLight ? "rgba(27, 128, 72, 0.13)" : "rgba(78, 201, 130, 0.15)"],
    ["--ok-ink", isLight ? "#146337" : "#72e0a0"], ["--warn", isLight ? "#a6620a" : "#e8a43e"],
    ["--warn-soft", isLight ? "rgba(166, 98, 10, 0.14)" : "rgba(232, 164, 62, 0.16)"], ["--warn-ink", isLight ? "#844c06" : "#f6c46d"],
    ["--danger", isLight ? "#b82c2c" : "#e25555"], ["--danger-hover", isLight ? "#9e2222" : "#c83737"], ["--danger-soft", isLight ? "rgba(184, 44, 44, 0.13)" : "rgba(226, 85, 85, 0.16)"],
    ["--danger-ink", isLight ? "#991f1f" : "#ff7b74"],
    ["--frost", `${safeFrost}px`], ["--glass-sat", sat], ["--glass-bright", bright],
    ["--glass-rim-top", `rgba(255, 255, 255, ${Math.min(0.88, (isLight ? 0.78 : 0.15) * rimScale).toFixed(3)})`],
    ["--glass-rim-bottom", isLight ? `rgba(18, 28, 42, ${Math.min(0.14, 0.18 * rimScale * 0.4).toFixed(3)})` : `rgba(255, 255, 255, ${Math.min(0.10, 0.045 * rimScale).toFixed(3)})`],
    ["--glass-rim-side", `rgba(255, 255, 255, ${Math.min(0.35, (isLight ? 0.24 : 0.05) * rimScale).toFixed(3)})`],
    ["--glass-edge", `rgba(${isLight ? "20, 32, 48" : "255, 255, 255"}, ${Math.min(0.12, (isLight ? 0.095 : 0.085) * (0.4 + sheen * 0.6)).toFixed(3)})`],
    ["--glass-sheen-a", `rgba(255, 255, 255, ${((isLight ? 0.26 : 0.048) * sheen).toFixed(3)})`],
    ["--glass-sheen-b", `rgba(255, 255, 255, ${((isLight ? 0.10 : 0.018) * sheen).toFixed(3)})`],
    ["--glass-catchlight", `rgba(255, 255, 255, ${((isLight ? 0.24 : 0.065) * sheen).toFixed(3)})`],
    ["--r-shell", radii[0]], ["--r-panel", radii[1]], ["--r-card", radii[2]], ["--r-row", radii[3]],
    ["--row-py", density[0]], ["--panel-pad", density[1]], ["--art-size", density[2]],
  ];
  for (let i = 0; i < vars.length; i++) setRootVar(root, vars[i][0], vars[i][1]);
}

const BOOT_CACHE_KEY = "cadence.cache.boot.v1";
export interface BootThemeSnapshot { themeId: string; shader: ShaderConfig; appearance: AppearanceConfig; }

export function readBootSnapshot(): BootThemeSnapshot | null {
  try {
    const raw = window.localStorage.getItem(BOOT_CACHE_KEY);
    if (!raw) return null;
    const p = JSON.parse(raw) as Partial<BootThemeSnapshot>;
    if (!p || typeof p.themeId !== "string") return null;
    const appearance = { ...DEFAULT_APPEARANCE, ...(p.appearance ?? {}) };
    appearance.performanceMode = normalizePerformanceMode(appearance.performanceMode);
    return { themeId: p.themeId, shader: { ...DEFAULT_PERSISTED_STATE.shader, ...(p.shader ?? {}) }, appearance };
  } catch { return null; }
}

export function saveBootSnapshot(themeId: string, shader: ShaderConfig, appearance: AppearanceConfig): void {
  try { window.localStorage.setItem(BOOT_CACHE_KEY, JSON.stringify({ themeId, shader, appearance })); } catch { /* ignore */ }
}

export function applyCachedBootTheme(): void {
  const snap = readBootSnapshot();
  if (!snap) return;
  const base = getThemeById(snap.themeId, snap.appearance.customThemes);
  applyThemeCssVars(snap.appearance.customAccent ? applyAccentOverride(base, snap.appearance.customAccent) : base, snap.appearance, snap.shader.frost);
}

const MAX_CHAMELEON_CACHE = 4;
const chameleonCache = new Map<string, ThemeWorld>();
let scratchCanvas: HTMLCanvasElement | null = null;
export function clearChameleonCache(): void { chameleonCache.clear(); scratchCanvas = null; }

export function loadCorsImageWithTimeout(url: string, timeoutMs = 10000): Promise<HTMLImageElement> {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    let settled = false;
    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      el.onload = null;
      el.onerror = null;
      el.src = "";
      reject(new Error("artwork load timed out"));
    }, timeoutMs);
    el.crossOrigin = "anonymous";
    el.onload = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve(el);
    };
    el.onerror = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      reject(new Error("artwork load failed"));
    };
    el.src = url;
  });
}

export async function extractAlbumTheme(
  artworkUrl: string,
  fallback: ThemeWorld,
  preloadedImg?: HTMLImageElement | null,
): Promise<ThemeWorld> {
  if (!artworkUrl) return fallback;
  const cached = chameleonCache.get(artworkUrl);
  if (cached) { chameleonCache.delete(artworkUrl); chameleonCache.set(artworkUrl, cached); return cached; }
  let ownedImg: HTMLImageElement | null = null;
  const canvas = scratchCanvas ?? (scratchCanvas = document.createElement("canvas"));
  try {
    const img = preloadedImg ?? (ownedImg = await loadCorsImageWithTimeout(artworkUrl, 10000));
    const size = 48;
    canvas.width = canvas.height = size;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return fallback;
    ctx.drawImage(img, 0, 0, size, size);
    const data = ctx.getImageData(0, 0, size, size).data;

    const buckets = new Map<number, { r: number; g: number; b: number; n: number; s: number }>();
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] < 180) continue;
      const r = data[i], g = data[i + 1], b = data[i + 2];
      const max = Math.max(r, g, b), min = Math.min(r, g, b);
      const key = ((r >> 5) << 6) | ((g >> 5) << 3) | (b >> 5);
      const w = 1 + (max === 0 ? 0 : (max - min) / max) * 2.5;
      const bk = buckets.get(key);
      if (bk) { bk.r += r; bk.g += g; bk.b += b; bk.n++; bk.s += w; }
      else buckets.set(key, { r, g, b, n: 1, s: w });
    }
    const palette = Array.from(buckets.values())
      .map((bk) => ({ rgb: [Math.round(bk.r / bk.n), Math.round(bk.g / bk.n), Math.round(bk.b / bk.n)] as RgbTriple, s: bk.s }))
      .sort((a, b) => b.s - a.s);
    if (!palette.length) return fallback;

    const accentEntry = palette.find(({ rgb: [r, g, b] }) => {
      const lum = relativeLuminance(r, g, b);
      return Math.max(r, g, b) - Math.min(r, g, b) > 35 && lum > 0.14 && lum < 0.78;
    }) ?? palette[0];
    const secondaryEntry = palette.find((p) => Math.hypot(p.rgb[0] - accentEntry.rgb[0], p.rgb[1] - accentEntry.rgb[1], p.rgb[2] - accentEntry.rgb[2]) > 70) ?? accentEntry;
    // Pick the highest-weight dark bucket (or darkened dominant color) instead of lowest-weight noise pixel.
    const darkBucket = palette.find(({ rgb: [r, g, b] }) => relativeLuminance(r, g, b) < 0.22);
    const base = darkBucket ? darkBucket.rgb : palette[0].rgb;
    const bgRgb: RgbTriple = [Math.min(28, Math.round(base[0] * 0.22 + 8)), Math.min(28, Math.round(base[1] * 0.22 + 8)), Math.min(32, Math.round(base[2] * 0.22 + 10))];
    const [ar, ag, ab] = clampAccentForPolarity(accentEntry.rgb, bgRgb, "dark");
    const accentHex = rgbToHex(ar, ag, ab), bgHex = rgbToHex(...bgRgb);
    const derived: ThemeWorld = {
      id: "chameleon", name: "Chameleon (Album-Art)", tagline: "Live perceptual palette from active cover art",
      polarity: "dark", defaultShader: fallback.defaultShader,
      swatches: [bgHex, accentHex, rgbToHex(...secondaryEntry.rgb)],
      shaderColors: [
        [bgRgb[0] / 255, bgRgb[1] / 255, bgRgb[2] / 255],
        [Math.min(1, (bgRgb[0] + ar * 0.28) / 255), Math.min(1, (bgRgb[1] + ag * 0.28) / 255), Math.min(1, (bgRgb[2] + ab * 0.28) / 255)],
        [ar / 255, ag / 255, ab / 255],
        [secondaryEntry.rgb[0] / 255, secondaryEntry.rgb[1] / 255, secondaryEntry.rgb[2] / 255],
      ],
      tokens: {
        bg: bgHex, bgElevated: rgbToHex(bgRgb[0] + 10, bgRgb[1] + 10, bgRgb[2] + 12),
        surface: `rgba(${bgRgb[0] + 12}, ${bgRgb[1] + 12}, ${bgRgb[2] + 16}, 0.70)`,
        surfaceRaised: `rgba(${bgRgb[0] + 22}, ${bgRgb[1] + 22}, ${bgRgb[2] + 28}, 0.82)`,
        surfaceInteractive: `rgba(${bgRgb[0] + 34}, ${bgRgb[1] + 34}, ${bgRgb[2] + 42}, 0.88)`,
        surfaceActive: `rgba(${ar}, ${ag}, ${ab}, 0.19)`, ink: "#f4f6f9", inkMuted: "#b6becb",
        accent: accentHex, accentSoft: `rgba(${ar}, ${ag}, ${ab}, 0.18)`,
        accentInk: pickAccentInk([ar, ag, ab]),
        specular: "rgba(255, 255, 255, 0.15)", borderSoft: "rgba(255, 255, 255, 0.10)",
        shadowSm: "0 6px 20px rgba(0, 0, 0, 0.42)", shadowLg: "0 22px 56px rgba(0, 0, 0, 0.62)",
        selectionBg: `rgba(${ar}, ${ag}, ${ab}, 0.30)`, selectionInk: "#ffffff",
      },
    };
    if (chameleonCache.size >= MAX_CHAMELEON_CACHE) {
      const oldest = chameleonCache.keys().next().value;
      if (oldest) chameleonCache.delete(oldest);
    }
    chameleonCache.set(artworkUrl, derived);
    return derived;
  } catch { return fallback; }
  finally {
    canvas.width = canvas.height = 0;
    if (ownedImg) ownedImg.src = "";
  }
}
