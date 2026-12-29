const MAX_CSS_CHARS = 256 * 1024;
const MAX_DATA_URI_CHARS = 48 * 1024;
const SAFE_REL_PATH_RE = /^[a-zA-Z0-9._/-]{1,220}$/;
const SAFE_DATA_IMAGE_RE = /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i;
const SAFE_CSS_VAR_NAME_RE = /^--[a-zA-Z0-9_-]{1,64}$/;

export interface CssSanitizeOptions { pluginId?: string; proxyBase?: string; }

export function sanitizeRelativePluginAssetPath(raw: string): string | null {
  const clean = raw.trim().replace(/^\/+/, "").replace(/\\/g, "/");
  if (!clean || clean.includes("..") || clean.includes(":") || clean.includes("\0") || !SAFE_REL_PATH_RE.test(clean)) return null;
  const segs = clean.split("/").filter(Boolean);
  return segs.length && !segs.some((s) => s === "." || s === ".." || s.endsWith(".") || s.endsWith(" ")) ? segs.join("/") : null;
}

export function resolvePluginAssetUrl(proxyBase: string, pluginId: string, relPath: string, route: "plugin-app" | "plugin-preview" = "plugin-app"): string | null {
  const cleanProxy = proxyBase.trim().replace(/\/+$/, "");
  if (!/^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]+$/i.test(cleanProxy)) return null;
  const cleanRel = sanitizeRelativePluginAssetPath(relPath);
  if (!cleanRel || !/^[a-z0-9][a-z0-9._-]{2,63}$/.test(pluginId)) return null;
  return `${cleanProxy}/${route}/${encodeURIComponent(pluginId)}/${cleanRel.split("/").map(encodeURIComponent).join("/")}`;
}

function decodeCssEscapes(input: string): string {
  return input.replace(/\\(?:\r\n|[\r\n\f])/g, "").replace(/\\(?:([0-9a-fA-F]{1,6})(?:\r\n|[ \t\r\n\f])?|([^\r\n\f]))/g, (m, hex?: string, ch?: string) => {
    if (hex !== undefined) {
      const cp = parseInt(hex, 16);
      if (!Number.isFinite(cp) || cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return "\uFFFD";
      return cp === 0x5c ? "\\\\" : cp === 0x0a || cp === 0x0d || cp === 0x0c ? " " : String.fromCodePoint(cp);
    }
    return ch !== undefined && ch !== "\\" ? ch : m;
  });
}

export function sanitizeCssCustomPropertyValue(val: string): string | null {
  const t = String(val ?? "").trim();
  if (!t || t.length > 512) return null;
  const dec = decodeCssEscapes(t).replace(/\/\*[\s\S]*?\*\//g, "");
  const danger = /[{};<>]|@import|expression\s*\(|javascript:|vbscript:|behavior\s*:|-moz-binding|url\s*\(|(?:-webkit-)?image-set\s*\(|\bimage\s*\(|cross-fade\s*\(/i;
  return danger.test(t) || danger.test(dec) ? null : t;
}

const tokenMapCache = new WeakMap<Record<string, string>, Record<string, string>>();
export function sanitizeCssTokenMap(tokens: Record<string, string> | undefined | null): Record<string, string> {
  if (!tokens || typeof tokens !== "object") return {};
  const hit = tokenMapCache.get(tokens); if (hit) return hit;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(tokens)) if (SAFE_CSS_VAR_NAME_RE.test(k)) { const s = sanitizeCssCustomPropertyValue(v); if (s) out[k] = s; }
  tokenMapCache.set(tokens, out);
  return out;
}

const skipCssSpace = (s: string, p: number): number => {
  while (p < s.length) {
    const c = s.charCodeAt(p);
    if (c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11 || (c > 127 && /\s/.test(s[p]))) p++;
    else break;
  }
  return p;
};

function rewriteCssUrls(css: string, rewrite: (inner: string) => string): string {
  const lower = css.toLowerCase(), n = css.length, parts: string[] = [];
  let copied = 0, from = 0;
  while (from < n) {
    const idx = lower.indexOf("url", from); if (idx < 0) break;
    const lp = skipCssSpace(css, idx + 3);
    if (lp >= n || css.charCodeAt(lp) !== 40) { from = idx + 3; continue; }
    const qPos0 = skipCssSpace(css, lp + 1), q = qPos0 < n ? css[qPos0] : "", quoted = q === "'" || q === '"';
    const start = quoted ? qPos0 + 1 : qPos0;
    let end = -1, closeEnd = -1;
    if (!quoted) { const cp = css.indexOf(")", start); if (cp >= 0) { end = cp; closeEnd = cp + 1; } }
    else {
      for (let p = start; p < n; ) {
        const qp = css.indexOf(q, p); if (qp < 0) break;
        const ws = skipCssSpace(css, qp + 1);
        if (ws < n && css.charCodeAt(ws) === 41) { end = qp; closeEnd = ws + 1; break; }
        p = qp + 1;
      }
    }
    if (end < 0) { parts.push(css.slice(copied, idx), "none"); copied = from = n; break; }
    parts.push(css.slice(copied, idx), rewrite(css.slice(start, end)));
    copied = from = closeEnd;
  }
  if (copied < n) parts.push(css.slice(copied));
  return parts.length ? parts.join("") : css;
}

function rewriteImageSetFunctions(css: string, rewrite: (full: string, args: string) => string): string {
  const re = /((?:-webkit-)?image-set|\bimage|cross-fade)\s*\(/gi, n = css.length, parts: string[] = [];
  let copied = 0, from = 0;
  while (from < n) {
    re.lastIndex = from; const m = re.exec(css); if (!m) break;
    const open = m.index + m[0].length - 1;
    let p = open + 1; while (p < n && css.charCodeAt(p) !== 40 && css.charCodeAt(p) !== 41) p++;
    if (p < n && css.charCodeAt(p) === 41) { parts.push(css.slice(copied, m.index), rewrite(css.slice(m.index, p + 1), css.slice(open + 1, p))); copied = from = p + 1; }
    else from = open + 1;
  }
  if (copied < n) parts.push(css.slice(copied));
  return parts.length ? parts.join("") : css;
}

const cssSanitizeCache = new Map<string, string>();
export function sanitizePluginCss(rawCss: string, opts: CssSanitizeOptions = {}): string {
  if (typeof rawCss !== "string" || !rawCss) return "";
  const key = `${opts.pluginId ?? ""}\u0000${opts.proxyBase ?? ""}\u0000${rawCss}`;
  const hit = cssSanitizeCache.get(key);
  if (hit !== undefined) { cssSanitizeCache.delete(key); cssSanitizeCache.set(key, hit); return hit; }
  const out = computePluginCss(rawCss, opts);
  if (cssSanitizeCache.size >= 16) { const o = cssSanitizeCache.keys().next().value; if (o !== undefined) cssSanitizeCache.delete(o); }
  cssSanitizeCache.set(key, out);
  return out;
}

function computePluginCss(rawCss: string, opts: CssSanitizeOptions): string {
  if (!rawCss.trim()) return "";
  let css = decodeCssEscapes(rawCss.slice(0, MAX_CSS_CHARS).replace(/\0/g, "").replace(/<\s*\/?\s*style[^>]*>/gi, "").replace(/\/\*[\s\S]*?\*\//g, ""));
  css = css.replace(/\0/g, "").replace(/<\s*\/?\s*style[^>]*>/gi, "").replace(/\/\*[\s\S]*?\*\//g, "");
  css = css.replace(/@(?:import|charset|namespace)\b[^;{}]*(?:;|(?=[{}])|$)/gi, "")
    .replace(/expression\s*\([^)]*\)/gi, "none")
    .replace(/behavior\s*:[^;{}]+/gi, "")
    .replace(/-moz-binding\s*:[^;{}]+/gi, "")
    .replace(/(?:javascript|vbscript)\s*:/gi, "blocked:");

  const cleanProxy = (opts.proxyBase || "").trim().replace(/\/+$/, "");
  const safeLocalPrefix = opts.pluginId && cleanProxy ? `${cleanProxy}/plugin-app/${encodeURIComponent(opts.pluginId)}/` : "";

  css = rewriteCssUrls(css, (rawInner) => {
    const inner = String(rawInner || "").trim(); if (!inner) return "none";
    const pa = inner.match(/^plugin-asset:\/\/(.+)$/i);
    if (pa && opts.pluginId && opts.proxyBase) { const r = resolvePluginAssetUrl(opts.proxyBase, opts.pluginId, pa[1], "plugin-app"); return r ? `url("${r}")` : "none"; }
    if (inner.length <= MAX_DATA_URI_CHARS && SAFE_DATA_IMAGE_RE.test(inner)) return `url("${inner.replace(/\s+/g, "")}")`;
    if (opts.pluginId && safeLocalPrefix && inner.startsWith(safeLocalPrefix)) {
      try {
        const rel = sanitizeRelativePluginAssetPath(decodeURIComponent(inner.slice(safeLocalPrefix.length)));
        const r = rel ? resolvePluginAssetUrl(cleanProxy, opts.pluginId, rel, "plugin-app") : null;
        if (r) return `url("${r}")`;
      } catch { /* ignore */ }
    }
    return "none";
  });

  const isAllowedRef = (raw: string) => { const t = raw.trim(); return Boolean(t) && ((Boolean(safeLocalPrefix) && t.startsWith(safeLocalPrefix)) || (t.length <= MAX_DATA_URI_CHARS && SAFE_DATA_IMAGE_RE.test(t))); };
  for (let pass = 0; pass < 4; pass++) {
    const next = rewriteImageSetFunctions(css, (full, args) => {
      const strs = [...args.matchAll(/(['"])([\s\S]*?)\1/g)];
      return !strs.length || strs.some((m) => !isAllowedRef(m[2])) || /\bnone\b|(?:https?:|\/\/|file:|ftp:)/i.test(args) ? "none" : full;
    });
    if (next === css) break;
    css = next;
  }
  return css.replace(/(['"])\s*((?:https?:|\/\/|file:|ftp:|data:)[^'"]*)\1/gi, (full, _q, inner: string) => (isAllowedRef(inner) ? full : '""')).trim();
}

export const PROTECTED_HOST_SAFETY_CSS = `.window-controls { display: flex !important; visibility: visible !important; pointer-events: auto !important; opacity: 1 !important; z-index: 60 !important; }
.cadence-safemode-pill { display: inline-flex !important; visibility: visible !important; pointer-events: auto !important; opacity: 1 !important; z-index: 60 !important; }`;
