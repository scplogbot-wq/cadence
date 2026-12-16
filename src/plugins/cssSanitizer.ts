/**
 * Pure, security-hardened CSS sanitizer for Cadence UI Skins and User Free Customization.
 * Allows full creative UI freedom (layout, typography, animations, glass optics, local plugin assets)
 * while strictly preventing external URL exfiltration, CSS script vectors, and style-tag breakouts.
 */

const MAX_CSS_CHARS = 256 * 1024;
const MAX_DATA_URI_CHARS = 48 * 1024;

const SAFE_REL_PATH_RE = /^[a-zA-Z0-9._/-]{1,220}$/;
const SAFE_DATA_IMAGE_RE = /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i;
const SAFE_CSS_VAR_NAME_RE = /^--[a-zA-Z0-9_-]{1,64}$/;

export interface CssSanitizeOptions {
  pluginId?: string;
  proxyBase?: string;
}

export function sanitizeRelativePluginAssetPath(raw: string): string | null {
  const clean = raw.trim().replace(/^\/+/, "").replace(/\\/g, "/");
  if (!clean || clean.includes("..") || clean.includes(":") || clean.includes("\0") || !SAFE_REL_PATH_RE.test(clean)) {
    return null;
  }
  const segs = clean.split("/").filter(Boolean);
  if (!segs.length || segs.some((s) => s === "." || s === ".." || s.endsWith(".") || s.endsWith(" "))) {
    return null;
  }
  return segs.join("/");
}

export function resolvePluginAssetUrl(
  proxyBase: string,
  pluginId: string,
  relPath: string,
  route: "plugin-app" | "plugin-preview" = "plugin-app",
): string | null {
  const cleanProxy = proxyBase.trim().replace(/\/+$/, "");
  if (!/^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]+$/i.test(cleanProxy)) return null;
  const cleanRel = sanitizeRelativePluginAssetPath(relPath);
  if (!cleanRel || !/^[a-z0-9][a-z0-9._-]{2,63}$/.test(pluginId)) return null;
  const encodedPath = cleanRel.split("/").map(encodeURIComponent).join("/");
  return `${cleanProxy}/${route}/${encodeURIComponent(pluginId)}/${encodedPath}`;
}

/**
 * Decodes CSS backslash hex escapes (`\\[0-9a-fA-F]{1,6}\\s?`) and escaped ASCII letters/at-signs
 * (`u\\r\\l`, `@\\import`) in a single CSS-spec-aligned pass before sanitization filters run.
 */
function decodeCssEscapes(input: string): string {
  return input.replace(
    /\\(?:([0-9a-fA-F]{1,6})(?:\r\n|[ \t\r\n\f])?|([^\r\n\f]))/g,
    (match, hex?: string, ch?: string) => {
      if (hex !== undefined) {
        const cp = parseInt(hex, 16);
        if (!Number.isFinite(cp) || cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
          return "\uFFFD";
        }
        if (cp === 0x5c) return "\\\\";
        if (cp === 0x0a || cp === 0x0d || cp === 0x0c) return " ";
        return String.fromCodePoint(cp);
      }
      if (ch !== undefined && /[a-zA-Z@]/.test(ch)) {
        return ch;
      }
      return match;
    },
  );
}

export function sanitizeCssCustomPropertyValue(val: string): string | null {
  const trimmed = String(val ?? "").trim();
  if (!trimmed || trimmed.length > 512) return null;
  const decoded = decodeCssEscapes(trimmed).replace(/\/\*[\s\S]*?\*\//g, "");
  const dangerRe = /[{};<>]|@import|expression\s*\(|javascript:|vbscript:|behavior\s*:|-moz-binding|url\s*\(/i;
  if (dangerRe.test(trimmed) || dangerRe.test(decoded)) return null;
  return trimmed;
}

export function sanitizeCssTokenMap(tokens: Record<string, string> | undefined | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!tokens || typeof tokens !== "object") return out;
  for (const [k, v] of Object.entries(tokens)) {
    if (!SAFE_CSS_VAR_NAME_RE.test(k)) continue;
    const safe = sanitizeCssCustomPropertyValue(v);
    if (safe) out[k] = safe;
  }
  return out;
}

export function sanitizePluginCss(rawCss: string, opts: CssSanitizeOptions = {}): string {
  if (typeof rawCss !== "string" || !rawCss.trim()) return "";
  let css = rawCss.slice(0, MAX_CSS_CHARS);

  // Strip null bytes & style-tag escape attempts
  css = css.replace(/\0/g, "").replace(/<\s*\/?\s*style[^>]*>/gi, "");

  // Strip CSS comments first so obfuscated `@imp/**/ort` or `expr/**/ession(` cannot sneak past
  css = css.replace(/\/\*[\s\S]*?\*\//g, "");

  // Decode CSS hex/letter backslash escapes BEFORE security filters so `@\69mport` or `u\72l(...)` cannot slip past
  css = decodeCssEscapes(css);

  // Re-strip any null bytes, style tags, or comments revealed by escape decoding
  css = css.replace(/\0/g, "").replace(/<\s*\/?\s*style[^>]*>/gi, "").replace(/\/\*[\s\S]*?\*\//g, "");

  // Strip dangerous at-rules (@import, @charset, @namespace)
  css = css.replace(/@(?:import|charset|namespace)\b[^;{}]*(?:;|(?=[{}])|$)/gi, "");

  // Strip legacy script-execution CSS vectors
  css = css.replace(/expression\s*\([^)]*\)/gi, "none");
  css = css.replace(/behavior\s*:[^;{}]+/gi, "");
  css = css.replace(/-moz-binding\s*:[^;{}]+/gi, "");
  css = css.replace(/(?:javascript|vbscript)\s*:/gi, "blocked:");

  // Rewrite or strip every url(...) reference
  css = css.replace(/url\s*\(\s*(['"]?)([\s\S]*?)\1\s*\)/gi, (_full, _q, rawInner: string) => {
    const inner = String(rawInner || "").trim();
    if (!inner) return "none";

    // Allow verified local plugin-asset://<relpath> rewritten to loopback proxy
    const paMatch = inner.match(/^plugin-asset:\/\/(.+)$/i);
    if (paMatch && opts.pluginId && opts.proxyBase) {
      const resolved = resolvePluginAssetUrl(opts.proxyBase, opts.pluginId, paMatch[1], "plugin-app");
      if (resolved) return `url("${resolved}")`;
      return "none";
    }

    // Allow bounded raster data:image/* URIs (reject SVG/HTML data URIs)
    if (inner.length <= MAX_DATA_URI_CHARS && SAFE_DATA_IMAGE_RE.test(inner)) {
      return `url("${inner.replace(/\s+/g, "")}")`;
    }

    // Allow local proxy URLs strictly scoped to this plugin's own loopback directory
    if (opts.pluginId && opts.proxyBase) {
      const cleanProxy = opts.proxyBase.trim().replace(/\/+$/, "");
      const prefix = `${cleanProxy}/plugin-app/${encodeURIComponent(opts.pluginId)}/`;
      if (inner.startsWith(prefix)) {
        const rest = inner.slice(prefix.length);
        let decodedRest = "";
        try {
          decodedRest = decodeURIComponent(rest);
        } catch {
          return "none";
        }
        const safeRel = sanitizeRelativePluginAssetPath(decodedRest);
        if (safeRel) {
          const rebuilt = resolvePluginAssetUrl(cleanProxy, opts.pluginId, safeRel, "plugin-app");
          if (rebuilt) return `url("${rebuilt}")`;
        }
      }
    }

    // Strip all external http(s)://, //, file://, or arbitrary URLs
    return "none";
  });

  // Also neutralize image-set() with external URLs by dropping any unrewritten http(s):// strings
  // while preserving loopback plugin-app URLs scoped strictly to this plugin's verified proxyBase.
  const safeLocalPrefix = opts.pluginId && opts.proxyBase
    ? `${opts.proxyBase.trim().replace(/\/+$/, "")}/plugin-app/${encodeURIComponent(opts.pluginId)}/`
    : "";
  css = css.replace(/(['"])\s*((?:https?:|\/\/)[^'"]*)\1/gi, (full, _q, inner: string) => {
    if (safeLocalPrefix && inner.startsWith(safeLocalPrefix)) return full;
    return '""';
  });

  return css.trim();
}

/**
 * Protected host CSS appended last so user/plugin custom CSS can never lock users out
 * of window controls or the Safe Mode escape hatch.
 */
export const PROTECTED_HOST_SAFETY_CSS = `
.window-controls { display: flex !important; visibility: visible !important; pointer-events: auto !important; opacity: 1 !important; z-index: 60 !important; }
.cadence-safemode-pill { display: inline-flex !important; visibility: visible !important; pointer-events: auto !important; opacity: 1 !important; z-index: 60 !important; }
`.trim();
