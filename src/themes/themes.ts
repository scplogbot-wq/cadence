export type RgbTriple = [number, number, number];

export interface ThemeWorld {
  id: string;
  name: string;
  tagline: string;
  polarity: "dark" | "light";
  defaultShader: string;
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

function hexToRgb01(hex: string): RgbTriple {
  const clean = hex.replace("#", "");
  const full =
    clean.length === 3
      ? clean
          .split("")
          .map((c) => c + c)
          .join("")
      : clean;
  const n = parseInt(full, 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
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

export const THEME_WORLDS: ThemeWorld[] = [
  {
    id: "obsidian-ember",
    name: "Obsidian Ember",
    tagline: "Warm charcoal, burnt amber & copper glow",
    polarity: "dark",
    defaultShader: "silk-folds",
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
      surface: "rgba(24, 20, 17, 0.72)",
      surfaceRaised: "rgba(35, 29, 24, 0.84)",
      surfaceInteractive: "rgba(48, 39, 32, 0.90)",
      surfaceActive: "rgba(232, 122, 62, 0.18)",
      ink: "#f6efe7",
      inkMuted: "#bcaea0",
      accent: "#e87a3e",
      accentSoft: "rgba(232, 122, 62, 0.16)",
      accentInk: "#160d07",
      specular: "rgba(255, 234, 214, 0.12)",
      borderSoft: "rgba(255, 224, 194, 0.09)",
      shadowSm: "0 6px 20px rgba(0, 0, 0, 0.34)",
      shadowLg: "0 20px 54px rgba(0, 0, 0, 0.55)",
      selectionBg: "rgba(232, 122, 62, 0.32)",
      selectionInk: "#fff8f0",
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
      surface: "rgba(255, 253, 249, 0.76)",
      surfaceRaised: "rgba(255, 255, 255, 0.90)",
      surfaceInteractive: "rgba(240, 234, 225, 0.94)",
      surfaceActive: "rgba(200, 75, 40, 0.12)",
      ink: "#1b1815",
      inkMuted: "#61574e",
      accent: "#c84b28",
      accentSoft: "rgba(200, 75, 40, 0.12)",
      accentInk: "#fffaf7",
      specular: "rgba(255, 255, 255, 0.85)",
      borderSoft: "rgba(38, 28, 20, 0.08)",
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
      surface: "rgba(16, 28, 22, 0.74)",
      surfaceRaised: "rgba(24, 41, 32, 0.86)",
      surfaceInteractive: "rgba(34, 57, 45, 0.92)",
      surfaceActive: "rgba(77, 184, 138, 0.18)",
      ink: "#e6f2eb",
      inkMuted: "#98b8a6",
      accent: "#4db88a",
      accentSoft: "rgba(77, 184, 138, 0.16)",
      accentInk: "#051910",
      specular: "rgba(206, 245, 224, 0.12)",
      borderSoft: "rgba(180, 232, 205, 0.10)",
      shadowSm: "0 6px 20px rgba(2, 10, 6, 0.36)",
      shadowLg: "0 20px 54px rgba(2, 10, 6, 0.56)",
      selectionBg: "rgba(77, 184, 138, 0.30)",
      selectionInk: "#f4fbf7",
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
      surface: "rgba(12, 27, 40, 0.74)",
      surfaceRaised: "rgba(19, 40, 58, 0.86)",
      surfaceInteractive: "rgba(27, 56, 80, 0.92)",
      surfaceActive: "rgba(43, 179, 192, 0.18)",
      ink: "#e7f5f8",
      inkMuted: "#92b8c4",
      accent: "#2bb3c0",
      accentSoft: "rgba(43, 179, 192, 0.17)",
      accentInk: "#031619",
      specular: "rgba(190, 244, 250, 0.13)",
      borderSoft: "rgba(170, 234, 242, 0.10)",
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
      surface: "rgba(250, 252, 255, 0.78)",
      surfaceRaised: "rgba(255, 255, 255, 0.92)",
      surfaceInteractive: "rgba(229, 237, 246, 0.94)",
      surfaceActive: "rgba(37, 99, 235, 0.12)",
      ink: "#0f2238",
      inkMuted: "#4a617a",
      accent: "#2563eb",
      accentSoft: "rgba(37, 99, 235, 0.12)",
      accentInk: "#f8fbff",
      specular: "rgba(255, 255, 255, 0.90)",
      borderSoft: "rgba(15, 34, 56, 0.08)",
      shadowSm: "0 6px 20px rgba(15, 34, 56, 0.08)",
      shadowLg: "0 22px 50px rgba(15, 34, 56, 0.14)",
      selectionBg: "rgba(37, 99, 235, 0.20)",
      selectionInk: "#0f2238",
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
      surface: "rgba(252, 246, 236, 0.78)",
      surfaceRaised: "rgba(255, 251, 244, 0.92)",
      surfaceInteractive: "rgba(235, 221, 200, 0.94)",
      surfaceActive: "rgba(184, 74, 30, 0.13)",
      ink: "#2a1d12",
      inkMuted: "#6c5643",
      accent: "#b84a1e",
      accentSoft: "rgba(184, 74, 30, 0.13)",
      accentInk: "#fffaf4",
      specular: "rgba(255, 252, 246, 0.84)",
      borderSoft: "rgba(42, 29, 18, 0.09)",
      shadowSm: "0 6px 20px rgba(54, 34, 14, 0.09)",
      shadowLg: "0 22px 52px rgba(54, 34, 14, 0.15)",
      selectionBg: "rgba(184, 74, 30, 0.22)",
      selectionInk: "#2a1d12",
    },
  },
  {
    id: "midnight-vinyl",
    name: "Midnight Vinyl",
    tagline: "Deep indigo, warm brass & ivory sleeve",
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
      surface: "rgba(17, 22, 37, 0.74)",
      surfaceRaised: "rgba(26, 33, 54, 0.86)",
      surfaceInteractive: "rgba(37, 46, 74, 0.92)",
      surfaceActive: "rgba(217, 164, 65, 0.18)",
      ink: "#f3efe4",
      inkMuted: "#a8aebf",
      accent: "#d9a441",
      accentSoft: "rgba(217, 164, 65, 0.17)",
      accentInk: "#171104",
      specular: "rgba(248, 236, 200, 0.12)",
      borderSoft: "rgba(232, 218, 178, 0.09)",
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
      surface: "rgba(12, 23, 31, 0.74)",
      surfaceRaised: "rgba(19, 35, 47, 0.86)",
      surfaceInteractive: "rgba(28, 50, 66, 0.92)",
      surfaceActive: "rgba(45, 212, 168, 0.17)",
      ink: "#e9f6f5",
      inkMuted: "#93b8b9",
      accent: "#2dd4a8",
      accentSoft: "rgba(45, 212, 168, 0.16)",
      accentInk: "#041c15",
      specular: "rgba(202, 250, 240, 0.12)",
      borderSoft: "rgba(182, 244, 232, 0.10)",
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
      surface: "rgba(255, 250, 249, 0.78)",
      surfaceRaised: "rgba(255, 255, 255, 0.92)",
      surfaceInteractive: "rgba(244, 229, 226, 0.94)",
      surfaceActive: "rgba(201, 59, 75, 0.12)",
      ink: "#26181a",
      inkMuted: "#6e5155",
      accent: "#c93b4b",
      accentSoft: "rgba(201, 59, 75, 0.12)",
      accentInk: "#fff9f9",
      specular: "rgba(255, 255, 255, 0.88)",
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
      surface: "rgba(24, 24, 28, 0.76)",
      surfaceRaised: "rgba(36, 36, 42, 0.88)",
      surfaceInteractive: "rgba(50, 50, 58, 0.94)",
      surfaceActive: "rgba(244, 244, 245, 0.14)",
      ink: "#f4f4f5",
      inkMuted: "#a1a1aa",
      accent: "#e4e4e7",
      accentSoft: "rgba(244, 244, 245, 0.14)",
      accentInk: "#09090b",
      specular: "rgba(255, 255, 255, 0.12)",
      borderSoft: "rgba(255, 255, 255, 0.09)",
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
      surface: "rgba(36, 20, 17, 0.74)",
      surfaceRaised: "rgba(51, 29, 24, 0.86)",
      surfaceInteractive: "rgba(68, 39, 32, 0.92)",
      surfaceActive: "rgba(242, 107, 78, 0.19)",
      ink: "#fdf1ec",
      inkMuted: "#cfaca0",
      accent: "#f26b4e",
      accentSoft: "rgba(242, 107, 78, 0.18)",
      accentInk: "#1d0905",
      specular: "rgba(255, 222, 204, 0.13)",
      borderSoft: "rgba(255, 210, 190, 0.10)",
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
      surface: "rgba(22, 26, 33, 0.74)",
      surfaceRaised: "rgba(32, 37, 46, 0.86)",
      surfaceInteractive: "rgba(44, 51, 64, 0.92)",
      surfaceActive: "rgba(232, 122, 62, 0.18)",
      ink: "#f3f5f8",
      inkMuted: "#a8b2c2",
      accent: "#e87a3e",
      accentSoft: "rgba(232, 122, 62, 0.17)",
      accentInk: "#140b06",
      specular: "rgba(255, 255, 255, 0.12)",
      borderSoft: "rgba(255, 255, 255, 0.09)",
      shadowSm: "0 6px 20px rgba(0, 0, 0, 0.40)",
      shadowLg: "0 22px 56px rgba(0, 0, 0, 0.60)",
      selectionBg: "rgba(232, 122, 62, 0.30)",
      selectionInk: "#ffffff",
    },
  },
];

export function getThemeById(id: string): ThemeWorld {
  return THEME_WORLDS.find((t) => t.id === id) ?? THEME_WORLDS[0];
}

export function applyThemeCssVars(theme: ThemeWorld): void {
  const root = document.documentElement;
  root.dataset.theme = theme.id;
  root.dataset.polarity = theme.polarity;
  const t = theme.tokens;
  root.style.setProperty("--bg", t.bg);
  root.style.setProperty("--bg-elevated", t.bgElevated);
  root.style.setProperty("--surface", t.surface);
  root.style.setProperty("--surface-raised", t.surfaceRaised);
  root.style.setProperty("--surface-interactive", t.surfaceInteractive);
  root.style.setProperty("--surface-active", t.surfaceActive);
  root.style.setProperty("--ink", t.ink);
  root.style.setProperty("--ink-muted", t.inkMuted);
  root.style.setProperty("--accent", t.accent);
  root.style.setProperty("--accent-soft", t.accentSoft);
  root.style.setProperty("--accent-ink", t.accentInk);
  root.style.setProperty("--specular", t.specular);
  root.style.setProperty("--border-soft", t.borderSoft);
  root.style.setProperty("--shadow-sm", t.shadowSm);
  root.style.setProperty("--shadow-lg", t.shadowLg);
  root.style.setProperty("--selection-bg", t.selectionBg);
  root.style.setProperty("--selection-ink", t.selectionInk);
}

/**
 * Extract a contrast-safe adaptive Chameleon ThemeWorld from cover artwork.
 * Requires a CORS-safe URL (proxied through the local Rust `/artwork` endpoint).
 */
export async function extractAlbumTheme(
  artworkUrl: string,
  fallback: ThemeWorld,
): Promise<ThemeWorld> {
  if (!artworkUrl) return fallback;
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.crossOrigin = "anonymous";
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("artwork load failed"));
      el.src = artworkUrl;
    });

    const size = 48;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return fallback;

    ctx.drawImage(img, 0, 0, size, size);
    const data = ctx.getImageData(0, 0, size, size).data;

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

    // Pick accent with highest saturation and healthy luminance
    const accentEntry =
      palette.find((p) => {
        const [r, g, b] = p.rgb;
        const max = Math.max(r, g, b);
        const min = Math.min(r, g, b);
        const lum = relativeLuminance(r, g, b);
        return max - min > 35 && lum > 0.14 && lum < 0.78;
      }) ?? palette[0];

    // Pick contrasting secondary color distant in RGB space
    const secondaryEntry =
      palette.find((p) => {
        const d = Math.hypot(
          p.rgb[0] - accentEntry.rgb[0],
          p.rgb[1] - accentEntry.rgb[1],
          p.rgb[2] - accentEntry.rgb[2],
        );
        return d > 70;
      }) ?? accentEntry;

    // Build deep grounded base from dominant dark hue so readability stays effortless
    const baseSrc = palette[palette.length - 1].rgb;
    const bgRgb: [number, number, number] = [
      Math.min(28, Math.round(baseSrc[0] * 0.22 + 8)),
      Math.min(28, Math.round(baseSrc[1] * 0.22 + 8)),
      Math.min(32, Math.round(baseSrc[2] * 0.22 + 10)),
    ];

    let [ar, ag, ab] = accentEntry.rgb;
    // Clamp accent brightness up until contrast >= 4.5 against bgRgb
    for (let step = 0; step < 8; step++) {
      if (contrastRatio([ar, ag, ab], bgRgb) >= 4.6) break;
      ar = Math.min(255, Math.round(ar + (255 - ar) * 0.2));
      ag = Math.min(255, Math.round(ag + (255 - ag) * 0.2));
      ab = Math.min(255, Math.round(ab + (255 - ab) * 0.2));
    }

    const accentHex = rgbToHex(ar, ag, ab);
    const accentLum = relativeLuminance(ar, ag, ab);
    const accentInkHex = accentLum > 0.42 ? "#101216" : "#f8fafc";

    const bgHex = rgbToHex(...bgRgb);
    const bgElevatedHex = rgbToHex(bgRgb[0] + 10, bgRgb[1] + 10, bgRgb[2] + 12);

    return {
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
        surface: `rgba(${bgRgb[0] + 12}, ${bgRgb[1] + 12}, ${bgRgb[2] + 16}, 0.74)`,
        surfaceRaised: `rgba(${bgRgb[0] + 22}, ${bgRgb[1] + 22}, ${bgRgb[2] + 28}, 0.86)`,
        surfaceInteractive: `rgba(${bgRgb[0] + 34}, ${bgRgb[1] + 34}, ${bgRgb[2] + 42}, 0.92)`,
        surfaceActive: `rgba(${ar}, ${ag}, ${ab}, 0.19)`,
        ink: "#f4f6f9",
        inkMuted: "#b6becb",
        accent: accentHex,
        accentSoft: `rgba(${ar}, ${ag}, ${ab}, 0.18)`,
        accentInk: accentInkHex,
        specular: "rgba(255, 255, 255, 0.12)",
        borderSoft: "rgba(255, 255, 255, 0.09)",
        shadowSm: "0 6px 20px rgba(0, 0, 0, 0.42)",
        shadowLg: "0 22px 56px rgba(0, 0, 0, 0.62)",
        selectionBg: `rgba(${ar}, ${ag}, ${ab}, 0.30)`,
        selectionInk: "#ffffff",
      },
    };
  } catch {
    return fallback;
  }
}
