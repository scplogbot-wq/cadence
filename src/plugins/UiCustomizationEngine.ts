import { PROTECTED_HOST_SAFETY_CSS, resolvePluginAssetUrl, sanitizeCssTokenMap, sanitizePluginCss } from "./cssSanitizer";
import { invalidateThemeVarCache } from "../themes/themes";
import type { PluginUiSkinContribution, UiFontFileSpec, UiLayoutOverrides, UiSurfaceOverrides, UiTypographyOverrides, UserUiCustomizationState } from "./types";

export interface ActiveSkinEntry { pluginId: string; skin: PluginUiSkinContribution; cssText: string; }
export interface UiEngineApplyInput { safeMode: boolean; activeSkins: ActiveSkinEntry[]; userOverrides: UserUiCustomizationState; proxyBase: string; onRestoreTheme?: () => void; }

const STYLE_ID = "cadence-plugin-ui-overrides";
const SAFE_FONT_RE = /^[a-zA-Z0-9\s,"'._-]{1,120}$/;
const SAFE_BLENDS = new Set(["normal", "multiply", "screen", "overlay", "soft-light", "luminosity"]);
const appliedDataset = new Map<string, string>(), appliedRootVars = new Map<string, string>();
const clamp = (n: number, lo: number, hi: number) => Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : lo;

function clearManagedRootState(onRestoreTheme?: () => void): void {
  if (appliedDataset.size || appliedRootVars.size) {
    const root = document.documentElement;
    for (const k of appliedDataset.keys()) delete root.dataset[k];
    appliedDataset.clear();
    const removed = Array.from(appliedRootVars.keys());
    for (const v of removed) root.style.removeProperty(v);
    appliedRootVars.clear();
    if (removed.length) { invalidateThemeVarCache(removed); onRestoreTheme?.(); }
  }
  document.getElementById(STYLE_ID)?.remove();
}

function buildFontFaces(fonts: UiFontFileSpec[], pluginId: string, proxyBase: string): string {
  const out: string[] = [];
  for (const f of fonts) {
    if (!f?.family || !f?.src || !SAFE_FONT_RE.test(f.family)) continue;
    const url = resolvePluginAssetUrl(proxyBase, pluginId, f.src, "plugin-app"); if (!url) continue;
    const ext = f.src.split(".").pop()?.toLowerCase(), fmt = ext === "ttf" ? "truetype" : ext === "otf" ? "opentype" : "woff2";
    const weight = f.weight && /^[0-9\s]{1,16}$/.test(f.weight) ? f.weight : "400 800";
    out.push(`@font-face { font-family: "${f.family.replace(/["']/g, "").trim()}"; font-style: ${f.style === "italic" ? "italic" : "normal"}; font-weight: ${weight}; font-display: swap; src: url("${url}") format("${fmt}"); }`);
  }
  return out.join("\n");
}

export function applyUiCustomizations({ safeMode, activeSkins, userOverrides, proxyBase, onRestoreTheme }: UiEngineApplyInput): void {
  if (typeof document === "undefined") return;
  const hasUser = Boolean(Object.keys(userOverrides.layout || {}).length || Object.keys(userOverrides.typography || {}).length || Object.keys(userOverrides.surface || {}).length || Object.keys(userOverrides.tokens || {}).length || (userOverrides.customCss || "").trim());
  if (safeMode || (!activeSkins.length && !hasUser)) { clearManagedRootState(onRestoreTheme); return; }

  const root = document.documentElement;
  const layout: UiLayoutOverrides = {}, type: UiTypographyOverrides = {}, surface: UiSurfaceOverrides = {}, tokens: Record<string, string> = {};
  const cssParts: string[] = [];
  let wallpaper = "";

  for (const { pluginId, skin, cssText } of activeSkins) {
    if (skin.layout) Object.assign(layout, skin.layout);
    if (skin.typography) {
      Object.assign(type, skin.typography);
      if (skin.typography.fontFiles?.length && proxyBase) { const ff = buildFontFaces(skin.typography.fontFiles, pluginId, proxyBase); if (ff) cssParts.push(ff); }
    }
    if (skin.surface) {
      Object.assign(surface, skin.surface);
      if (skin.surface.wallpaper && proxyBase) { const u = resolvePluginAssetUrl(proxyBase, pluginId, skin.surface.wallpaper, "plugin-app"); if (u) wallpaper = u; }
    }
    if (skin.tokens) Object.assign(tokens, sanitizeCssTokenMap(skin.tokens));
    const raw = [cssText, skin.customCss || ""].filter(Boolean).join("\n");
    if (raw.trim()) { const s = sanitizePluginCss(raw, { pluginId, proxyBase }); if (s) cssParts.push(`/* skin: ${pluginId}/${skin.id} */\n${s}`); }
  }

  if (userOverrides.layout) Object.assign(layout, userOverrides.layout);
  if (userOverrides.typography) Object.assign(type, userOverrides.typography);
  if (userOverrides.surface) {
    Object.assign(surface, userOverrides.surface);
    if (userOverrides.surface.wallpaperDataUrl && /^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(userOverrides.surface.wallpaperDataUrl)) wallpaper = userOverrides.surface.wallpaperDataUrl;
    else if (userOverrides.surface.wallpaper && proxyBase) {
      const i = userOverrides.surface.wallpaper.indexOf(":");
      if (i > 0) { const u = resolvePluginAssetUrl(proxyBase, userOverrides.surface.wallpaper.slice(0, i), userOverrides.surface.wallpaper.slice(i + 1), "plugin-app"); if (u) wallpaper = u; }
    }
  }
  if (userOverrides.tokens) Object.assign(tokens, sanitizeCssTokenMap(userOverrides.tokens));
  if (userOverrides.customCss?.trim()) { const s = sanitizePluginCss(userOverrides.customCss, { proxyBase }); if (s) cssParts.push(`/* user free customization */\n${s}`); }

  const nextDs = new Map<string, string>([["uiSkinActive", "true"]]);
  if (layout.sidebarPosition) nextDs.set("sidebarPos", layout.sidebarPosition);
  if (layout.sidebarMode) nextDs.set("sidebarMode", layout.sidebarMode);
  if (layout.dockStyle) nextDs.set("dockStyle", layout.dockStyle);
  if (layout.dockPosition) nextDs.set("dockPos", layout.dockPosition);
  if (layout.titlebarStyle) nextDs.set("titlebarStyle", layout.titlebarStyle);

  const nextVars = new Map<string, string>();
  if (typeof layout.sidebarWidthPx === "number") nextVars.set("--sidebar-width", `${Math.round(clamp(layout.sidebarWidthPx, 64, 340))}px`);
  if (typeof layout.contentMaxWidthPx === "number") nextVars.set("--content-max-width", `${Math.round(clamp(layout.contentMaxWidthPx, 720, 2400))}px`);
  if (typeof layout.cardRadiusPx === "number") {
    const r = Math.round(clamp(layout.cardRadiusPx, 0, 36));
    nextVars.set("--r-card-override", `${r}px`); nextVars.set("--r-card", `${r}px`); nextVars.set("--r-panel", `${Math.min(36, r + 4)}px`); nextVars.set("--r-row", `${Math.max(2, r - 4)}px`);
  }
  if (typeof type.fontScale === "number") nextVars.set("--font-scale", clamp(type.fontScale, 0.85, 1.2).toFixed(3));
  if (type.uiFont && SAFE_FONT_RE.test(type.uiFont)) nextVars.set("--ui-font-override", type.uiFont);
  if (type.monoFont && SAFE_FONT_RE.test(type.monoFont)) nextVars.set("--mono-font-override", type.monoFont);
  if (type.displayTracking && /^-?0?\.\d{1,3}em$/.test(type.displayTracking.trim())) nextVars.set("--track-display-override", type.displayTracking.trim());
  if (wallpaper) {
    nextVars.set("--cadence-wallpaper-url", `url("${wallpaper}")`);
    nextVars.set("--cadence-wallpaper-opacity", clamp(surface.wallpaperOpacity ?? 0.34, 0, 1).toFixed(2));
    nextVars.set("--cadence-wallpaper-blur", `${Math.round(clamp(surface.wallpaperBlurPx ?? 0, 0, 40))}px`);
    nextVars.set("--cadence-wallpaper-blend", surface.wallpaperBlend && SAFE_BLENDS.has(surface.wallpaperBlend) ? surface.wallpaperBlend : "normal");
  }
  for (const [k, v] of Object.entries(tokens)) nextVars.set(k, v);

  for (const k of Array.from(appliedDataset.keys())) if (!nextDs.has(k)) { delete root.dataset[k]; appliedDataset.delete(k); }
  for (const [k, v] of nextDs) if (appliedDataset.get(k) !== v) { root.dataset[k] = v; appliedDataset.set(k, v); }

  const removed: string[] = [];
  for (const k of Array.from(appliedRootVars.keys())) if (!nextVars.has(k)) { root.style.removeProperty(k); appliedRootVars.delete(k); removed.push(k); }
  if (removed.length) { invalidateThemeVarCache(removed); onRestoreTheme?.(); }
  for (const [k, v] of nextVars) if (appliedRootVars.get(k) !== v || root.style.getPropertyValue(k) !== v) { root.style.setProperty(k, v); appliedRootVars.set(k, v); }

  const finalCss = [...cssParts, PROTECTED_HOST_SAFETY_CSS].join("\n\n");
  let el = document.getElementById(STYLE_ID) as HTMLStyleElement | null;
  if (!el) { el = document.createElement("style"); el.id = STYLE_ID; document.head.appendChild(el); }
  if (el.textContent !== finalCss) el.textContent = finalCss;
}
