import {
  PROTECTED_HOST_SAFETY_CSS,
  resolvePluginAssetUrl,
  sanitizeCssTokenMap,
  sanitizePluginCss,
} from "./cssSanitizer";
import { invalidateThemeVarCache } from "../themes/themes";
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

const appliedDataset = new Map<string, string>();
const appliedRootVars = new Map<string, string>();

function removeStyleNode(): void {
  const existing = document.getElementById(STYLE_NODE_ID);
  if (existing) existing.remove();
}

function clearManagedRootState(onRestoreTheme?: () => void): void {
  if (appliedDataset.size === 0 && appliedRootVars.size === 0) {
    removeStyleNode();
    return;
  }
  const root = document.documentElement;
  for (const k of appliedDataset.keys()) delete root.dataset[k];
  appliedDataset.clear();
  const removedVars = Array.from(appliedRootVars.keys());
  for (const v of removedVars) root.style.removeProperty(v);
  appliedRootVars.clear();
  if (removedVars.length > 0) {
    invalidateThemeVarCache(removedVars);
    onRestoreTheme?.();
  }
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
  onRestoreTheme?: () => void;
}

export function applyUiCustomizations({
  safeMode,
  activeSkins,
  userOverrides,
  proxyBase,
  onRestoreTheme,
}: UiEngineApplyInput): void {
  if (typeof document === "undefined") return;

  const hasUserOverrides =
    Object.keys(userOverrides.layout || {}).length > 0 ||
    Object.keys(userOverrides.typography || {}).length > 0 ||
    Object.keys(userOverrides.surface || {}).length > 0 ||
    Object.keys(userOverrides.tokens || {}).length > 0 ||
    Boolean((userOverrides.customCss || "").trim());

  if (safeMode || (activeSkins.length === 0 && !hasUserOverrides)) {
    clearManagedRootState(onRestoreTheme);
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

  // Compute desired root dataset & CSS custom properties, then apply minimal DOM diffs.
  const nextDataset = new Map<string, string>();
  nextDataset.set("uiSkinActive", "true");
  if (mergedLayout.sidebarPosition) nextDataset.set("sidebarPos", mergedLayout.sidebarPosition);
  if (mergedLayout.sidebarMode) nextDataset.set("sidebarMode", mergedLayout.sidebarMode);
  if (mergedLayout.dockStyle) nextDataset.set("dockStyle", mergedLayout.dockStyle);
  if (mergedLayout.dockPosition) nextDataset.set("dockPos", mergedLayout.dockPosition);
  if (mergedLayout.titlebarStyle) nextDataset.set("titlebarStyle", mergedLayout.titlebarStyle);

  const nextVars = new Map<string, string>();
  if (typeof mergedLayout.sidebarWidthPx === "number") {
    nextVars.set("--sidebar-width", `${Math.round(clamp(mergedLayout.sidebarWidthPx, 64, 340))}px`);
  }
  if (typeof mergedLayout.contentMaxWidthPx === "number") {
    nextVars.set("--content-max-width", `${Math.round(clamp(mergedLayout.contentMaxWidthPx, 720, 2400))}px`);
  }
  if (typeof mergedLayout.cardRadiusPx === "number") {
    const r = Math.round(clamp(mergedLayout.cardRadiusPx, 0, 36));
    nextVars.set("--r-card-override", `${r}px`);
    nextVars.set("--r-card", `${r}px`);
    nextVars.set("--r-panel", `${Math.min(36, r + 4)}px`);
    nextVars.set("--r-row", `${Math.max(2, r - 4)}px`);
  }

  if (typeof mergedType.fontScale === "number") {
    nextVars.set("--font-scale", clamp(mergedType.fontScale, 0.85, 1.2).toFixed(3));
  }
  if (mergedType.uiFont && SAFE_FONT_FAMILY_RE.test(mergedType.uiFont)) {
    nextVars.set("--ui-font-override", mergedType.uiFont);
  }
  if (mergedType.monoFont && SAFE_FONT_FAMILY_RE.test(mergedType.monoFont)) {
    nextVars.set("--mono-font-override", mergedType.monoFont);
  }
  if (mergedType.displayTracking && /^-?0?\.\d{1,3}em$/.test(mergedType.displayTracking.trim())) {
    nextVars.set("--track-display-override", mergedType.displayTracking.trim());
  }

  if (wallpaperResolved) {
    nextVars.set("--cadence-wallpaper-url", `url("${wallpaperResolved}")`);
    nextVars.set("--cadence-wallpaper-opacity", clamp(mergedSurface.wallpaperOpacity ?? 0.34, 0, 1).toFixed(2));
    nextVars.set("--cadence-wallpaper-blur", `${Math.round(clamp(mergedSurface.wallpaperBlurPx ?? 0, 0, 40))}px`);
    const blend = mergedSurface.wallpaperBlend && SAFE_BLEND_MODES.has(mergedSurface.wallpaperBlend)
      ? mergedSurface.wallpaperBlend
      : "normal";
    nextVars.set("--cadence-wallpaper-blend", blend);
  }

  for (const [k, v] of Object.entries(mergedTokens)) {
    nextVars.set(k, v);
  }

  for (const k of Array.from(appliedDataset.keys())) {
    if (!nextDataset.has(k)) {
      delete root.dataset[k];
      appliedDataset.delete(k);
    }
  }
  for (const [k, v] of nextDataset) {
    if (appliedDataset.get(k) !== v) {
      root.dataset[k] = v;
      appliedDataset.set(k, v);
    }
  }

  const removedVars: string[] = [];
  for (const k of Array.from(appliedRootVars.keys())) {
    if (!nextVars.has(k)) {
      root.style.removeProperty(k);
      appliedRootVars.delete(k);
      removedVars.push(k);
    }
  }
  if (removedVars.length > 0) {
    invalidateThemeVarCache(removedVars);
    onRestoreTheme?.();
  }
  for (const [k, v] of nextVars) {
    if (appliedRootVars.get(k) !== v || root.style.getPropertyValue(k) !== v) {
      root.style.setProperty(k, v);
      appliedRootVars.set(k, v);
    }
  }

  const finalCss = [...cssParts, PROTECTED_HOST_SAFETY_CSS].join("\n\n");
  let styleEl = document.getElementById(STYLE_NODE_ID) as HTMLStyleElement | null;
  if (!styleEl) {
    styleEl = document.createElement("style");
    styleEl.id = STYLE_NODE_ID;
    document.head.appendChild(styleEl);
  }
  if (styleEl.textContent !== finalCss) styleEl.textContent = finalCss;
}
