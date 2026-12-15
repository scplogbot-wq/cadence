import {
  PROTECTED_HOST_SAFETY_CSS,
  resolvePluginAssetUrl,
  sanitizeCssTokenMap,
  sanitizePluginCss,
} from "./cssSanitizer";
import type {
  PluginUiSkinContribution,
  UiFontFileSpec,
  UiLayoutOverrides,
  UiSurfaceOverrides,
  UiTypographyOverrides,
  UserUiCustomizationState,
} from "./types";

export interface ActiveSkinEntry {
  pluginId: string;
  skin: PluginUiSkinContribution;
  cssText: string;
}

const STYLE_NODE_ID = "cadence-plugin-ui-overrides";
const SAFE_FONT_FAMILY_RE = /^[a-zA-Z0-9\s,"'._-]{1,120}$/;
const SAFE_BLEND_MODES = new Set(["normal", "multiply", "screen", "overlay", "soft-light", "luminosity"]);

const LAYOUT_DATASET_KEYS = [
  "sidebarPos",
  "sidebarMode",
  "dockStyle",
  "dockPos",
  "titlebarStyle",
  "uiSkinActive",
] as const;

const MANAGED_ROOT_VARS = [
  "--sidebar-width",
  "--content-max-width",
  "--font-scale",
  "--ui-font-override",
  "--mono-font-override",
  "--track-display-override",
  "--r-card-override",
  "--r-card",
  "--r-panel",
  "--r-row",
  "--cadence-wallpaper-url",
  "--cadence-wallpaper-opacity",
  "--cadence-wallpaper-blur",
  "--cadence-wallpaper-blend",
] as const;

let appliedCustomTokenKeys: string[] = [];

function removeStyleNode(): void {
  const existing = document.getElementById(STYLE_NODE_ID);
  if (existing) existing.remove();
}

function clearManagedRootState(): void {
  const root = document.documentElement;
  for (const k of LAYOUT_DATASET_KEYS) delete root.dataset[k];
  for (const v of MANAGED_ROOT_VARS) root.style.removeProperty(v);
  for (const v of appliedCustomTokenKeys) root.style.removeProperty(v);
  appliedCustomTokenKeys = [];
  removeStyleNode();
}

function buildFontFaces(fonts: UiFontFileSpec[], pluginId: string, proxyBase: string): string {
  const blocks: string[] = [];
  for (const f of fonts) {
    if (!f?.family || !f?.src || !SAFE_FONT_FAMILY_RE.test(f.family)) continue;
    const url = resolvePluginAssetUrl(proxyBase, pluginId, f.src, "plugin-app");
    if (!url) continue;
    const ext = f.src.split(".").pop()?.toLowerCase() || "woff2";
    const fmt = ext === "woff2" ? "woff2" : ext === "ttf" ? "truetype" : ext === "otf" ? "opentype" : "woff2";
    const weight = f.weight && /^[0-9\s]{1,16}$/.test(f.weight) ? f.weight : "400 800";
    const style = f.style === "italic" ? "italic" : "normal";
    const fam = f.family.replace(/["']/g, "").trim();
    blocks.push(
      `@font-face { font-family: "${fam}"; font-style: ${style}; font-weight: ${weight}; font-display: swap; src: url("${url}") format("${fmt}"); }`,
    );
  }
  return blocks.join("\n");
}

function clamp(n: number, min: number, max: number): number {
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : min;
}

export interface UiEngineApplyInput {
  safeMode: boolean;
  activeSkins: ActiveSkinEntry[];
  userOverrides: UserUiCustomizationState;
  proxyBase: string;
}

export function applyUiCustomizations({
  safeMode,
  activeSkins,
  userOverrides,
  proxyBase,
}: UiEngineApplyInput): void {
  if (typeof document === "undefined") return;

  const hasUserOverrides =
    Object.keys(userOverrides.layout || {}).length > 0 ||
    Object.keys(userOverrides.typography || {}).length > 0 ||
    Object.keys(userOverrides.surface || {}).length > 0 ||
    Object.keys(userOverrides.tokens || {}).length > 0 ||
    Boolean((userOverrides.customCss || "").trim());

  if (safeMode || (activeSkins.length === 0 && !hasUserOverrides)) {
    clearManagedRootState();
    return;
  }

  const root = document.documentElement;
  const mergedLayout: UiLayoutOverrides = {};
  const mergedType: UiTypographyOverrides = {};
  const mergedSurface: UiSurfaceOverrides = {};
  const mergedTokens: Record<string, string> = {};
  const cssParts: string[] = [];
  let wallpaperResolved = "";

  // Layer active plugin skins in order
  for (const { pluginId, skin, cssText } of activeSkins) {
    if (skin.layout) Object.assign(mergedLayout, skin.layout);
    if (skin.typography) {
      Object.assign(mergedType, skin.typography);
      if (Array.isArray(skin.typography.fontFiles) && skin.typography.fontFiles.length && proxyBase) {
        const ff = buildFontFaces(skin.typography.fontFiles, pluginId, proxyBase);
        if (ff) cssParts.push(ff);
      }
    }
    if (skin.surface) {
      Object.assign(mergedSurface, skin.surface);
      if (skin.surface.wallpaper && proxyBase) {
        const wpUrl = resolvePluginAssetUrl(proxyBase, pluginId, skin.surface.wallpaper, "plugin-app");
        if (wpUrl) wallpaperResolved = wpUrl;
      }
    }
    if (skin.tokens) Object.assign(mergedTokens, sanitizeCssTokenMap(skin.tokens));
    const combinedRaw = [cssText, skin.customCss || ""].filter(Boolean).join("\n");
    if (combinedRaw.trim()) {
      const safe = sanitizePluginCss(combinedRaw, { pluginId, proxyBase });
      if (safe) cssParts.push(`/* skin: ${pluginId}/${skin.id} */\n${safe}`);
    }
  }

  // Layer user's live free overrides on top (highest precedence)
  if (userOverrides.layout) Object.assign(mergedLayout, userOverrides.layout);
  if (userOverrides.typography) Object.assign(mergedType, userOverrides.typography);
  if (userOverrides.surface) {
    Object.assign(mergedSurface, userOverrides.surface);
    if (userOverrides.surface.wallpaperDataUrl && /^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(userOverrides.surface.wallpaperDataUrl)) {
      wallpaperResolved = userOverrides.surface.wallpaperDataUrl;
    } else if (userOverrides.surface.wallpaper && proxyBase) {
      // Format: "<pluginId>:<relPath>" when selecting a bundled wallpaper from UI Studio
      const colonIdx = userOverrides.surface.wallpaper.indexOf(":");
      if (colonIdx > 0) {
        const wpPluginId = userOverrides.surface.wallpaper.slice(0, colonIdx);
        const wpRel = userOverrides.surface.wallpaper.slice(colonIdx + 1);
        const wpUrl = resolvePluginAssetUrl(proxyBase, wpPluginId, wpRel, "plugin-app");
        if (wpUrl) wallpaperResolved = wpUrl;
      }
    }
  }
  if (userOverrides.tokens) Object.assign(mergedTokens, sanitizeCssTokenMap(userOverrides.tokens));
  if (userOverrides.customCss && userOverrides.customCss.trim()) {
    const safeUserCss = sanitizePluginCss(userOverrides.customCss, { proxyBase });
    if (safeUserCss) cssParts.push(`/* user free customization */\n${safeUserCss}`);
  }

  // Reset previously applied custom tokens before applying fresh merged set
  for (const prev of appliedCustomTokenKeys) root.style.removeProperty(prev);
  for (const k of LAYOUT_DATASET_KEYS) delete root.dataset[k];
  for (const v of MANAGED_ROOT_VARS) root.style.removeProperty(v);

  root.dataset.uiSkinActive = "true";
  if (mergedLayout.sidebarPosition) root.dataset.sidebarPos = mergedLayout.sidebarPosition;
  if (mergedLayout.sidebarMode) root.dataset.sidebarMode = mergedLayout.sidebarMode;
  if (mergedLayout.dockStyle) root.dataset.dockStyle = mergedLayout.dockStyle;
  if (mergedLayout.dockPosition) root.dataset.dockPos = mergedLayout.dockPosition;
  if (mergedLayout.titlebarStyle) root.dataset.titlebarStyle = mergedLayout.titlebarStyle;

  if (typeof mergedLayout.sidebarWidthPx === "number") {
    root.style.setProperty("--sidebar-width", `${Math.round(clamp(mergedLayout.sidebarWidthPx, 64, 340))}px`);
  }
  if (typeof mergedLayout.contentMaxWidthPx === "number") {
    root.style.setProperty("--content-max-width", `${Math.round(clamp(mergedLayout.contentMaxWidthPx, 720, 2400))}px`);
  }
  if (typeof mergedLayout.cardRadiusPx === "number") {
    const r = Math.round(clamp(mergedLayout.cardRadiusPx, 0, 36));
    root.style.setProperty("--r-card-override", `${r}px`);
    root.style.setProperty("--r-card", `${r}px`);
    root.style.setProperty("--r-panel", `${Math.min(36, r + 4)}px`);
    root.style.setProperty("--r-row", `${Math.max(2, r - 4)}px`);
  }

  if (typeof mergedType.fontScale === "number") {
    root.style.setProperty("--font-scale", clamp(mergedType.fontScale, 0.85, 1.2).toFixed(3));
  }
  if (mergedType.uiFont && SAFE_FONT_FAMILY_RE.test(mergedType.uiFont)) {
    root.style.setProperty("--ui-font-override", mergedType.uiFont);
  }
  if (mergedType.monoFont && SAFE_FONT_FAMILY_RE.test(mergedType.monoFont)) {
    root.style.setProperty("--mono-font-override", mergedType.monoFont);
  }
  if (mergedType.displayTracking && /^-?0?\.\d{1,3}em$/.test(mergedType.displayTracking.trim())) {
    root.style.setProperty("--track-display-override", mergedType.displayTracking.trim());
  }

  if (wallpaperResolved) {
    root.style.setProperty("--cadence-wallpaper-url", `url("${wallpaperResolved}")`);
    root.style.setProperty("--cadence-wallpaper-opacity", clamp(mergedSurface.wallpaperOpacity ?? 0.34, 0, 1).toFixed(2));
    root.style.setProperty("--cadence-wallpaper-blur", `${Math.round(clamp(mergedSurface.wallpaperBlurPx ?? 0, 0, 40))}px`);
    const blend = mergedSurface.wallpaperBlend && SAFE_BLEND_MODES.has(mergedSurface.wallpaperBlend)
      ? mergedSurface.wallpaperBlend
      : "normal";
    root.style.setProperty("--cadence-wallpaper-blend", blend);
  }

  const nextTokenKeys: string[] = [];
  for (const [k, v] of Object.entries(mergedTokens)) {
    root.style.setProperty(k, v);
    nextTokenKeys.push(k);
  }
  appliedCustomTokenKeys = nextTokenKeys;

  const finalCss = [...cssParts, PROTECTED_HOST_SAFETY_CSS].join("\n\n");
  let styleEl = document.getElementById(STYLE_NODE_ID) as HTMLStyleElement | null;
  if (!styleEl) {
    styleEl = document.createElement("style");
    styleEl.id = STYLE_NODE_ID;
    document.head.appendChild(styleEl);
  }
  if (styleEl.textContent !== finalCss) styleEl.textContent = finalCss;
}
