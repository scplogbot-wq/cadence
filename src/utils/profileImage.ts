export const PROFILE_AVATAR_MAX_BYTES = 64 * 1024;
export const PROFILE_BANNER_MAX_BYTES = 120 * 1024;
export const PROFILE_IMAGE_DATA_URL_MAX_CHARS = 165_000;
const HTTPS_MAX = 512, MAX_FILE_BYTES = 25 * 1024 * 1024, MAX_DIM = 16_384;
const ALLOWED_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif", "image/avif"]);
const ALLOWED_EXT_RE = /\.(?:png|jpe?g|webp|gif|avif)$/i;
const CTRL_RE = /[\u0000-\u001f\u007f]/;
const SAFE_DATA_RE = /^data:image\/(?:webp|jpeg|png);base64,[A-Za-z0-9+/]+={0,2}$/i;
const enc = new TextEncoder(), byteLen = (s: string) => enc.encode(s).byteLength;

export interface ProfileImageCompressOptions { maxWidth: number; maxHeight: number; maxBytes: number; square?: boolean; }

export function isSafeProfileImageUrl(url: string): boolean {
  if (typeof url !== "string") return false;
  const t = url.trim();
  if (!t) return true;
  if (CTRL_RE.test(t)) return false;
  if (/^data:/i.test(t)) {
    if (t.length > PROFILE_IMAGE_DATA_URL_MAX_CHARS || !SAFE_DATA_RE.test(t)) return false;
    const b64 = t.slice(t.indexOf(",") + 1);
    return Boolean(b64) && b64.length % 4 !== 1;
  }
  if (t.length > HTTPS_MAX) return false;
  try { const p = new URL(t); return p.protocol === "https:" && !p.username && !p.password && Boolean(p.hostname); } catch { return false; }
}

async function decodeImageFile(file: File): Promise<{ source: CanvasImageSource; width: number; height: number; cleanup: () => void }> {
  if (typeof createImageBitmap === "function") {
    try {
      const bm = await createImageBitmap(file);
      if (bm.width >= 1 && bm.height >= 1 && bm.width <= MAX_DIM && bm.height <= MAX_DIM) return { source: bm, width: bm.width, height: bm.height, cleanup: () => bm.close() };
      bm.close(); throw new Error("Image dimensions are invalid or too large.");
    } catch (e) { if (e instanceof Error && e.message.includes("dimensions")) throw e; }
  }
  if (typeof Image === "undefined" || typeof URL?.createObjectURL !== "function") throw new Error("Image decoding is not supported in this environment.");
  const objUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((res, rej) => {
      const el = new Image(); el.decoding = "async"; el.onload = () => res(el);
      el.onerror = () => rej(new Error("Could not read this image. Please pick a valid PNG, JPEG, WebP, GIF, or AVIF file."));
      el.src = objUrl;
    });
    const w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
    if (w < 1 || h < 1 || w > MAX_DIM || h > MAX_DIM) throw new Error("Image dimensions are invalid or too large.");
    return { source: img, width: w, height: h, cleanup: () => URL.revokeObjectURL(objUrl) };
  } catch (e) { URL.revokeObjectURL(objUrl); throw e; }
}

function encodeCandidate(src: CanvasImageSource, sx: number, sy: number, sw: number, sh: number, w: number, h: number, q: number, cv: HTMLCanvasElement, ctx: CanvasRenderingContext2D): string | null {
  cv.width = w; cv.height = h; ctx.clearRect(0, 0, w, h); ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = "high";
  ctx.drawImage(src, sx, sy, sw, sh, 0, 0, w, h);
  let best: string | null = null, bestB = Infinity;
  const webp = cv.toDataURL("image/webp", q);
  if (webp.startsWith("data:image/webp;base64,")) { best = webp; bestB = byteLen(webp); }
  ctx.save(); ctx.globalCompositeOperation = "destination-over"; ctx.fillStyle = "#0b0d12"; ctx.fillRect(0, 0, w, h); ctx.restore();
  const jpeg = cv.toDataURL("image/jpeg", q);
  if (jpeg.startsWith("data:image/jpeg;base64,") && (!best || byteLen(jpeg) < bestB)) best = jpeg;
  return best;
}

export async function compressProfileImage(file: File, opts: ProfileImageCompressOptions): Promise<string> {
  if (!file || typeof file.size !== "number" || file.size <= 0) throw new Error("Please select a non-empty image file.");
  if (file.size > MAX_FILE_BYTES) throw new Error("Image file is too large (max 25 MB). Choose a smaller photo.");
  const mime = (file.type || "").trim().toLowerCase();
  if (!(mime ? ALLOWED_MIMES.has(mime) : ALLOWED_EXT_RE.test(file.name || ""))) throw new Error("Unsupported image format. Please choose a PNG, JPEG, WebP, GIF, or AVIF image.");
  if (typeof document === "undefined") throw new Error("Image compression requires a browser canvas environment.");
  const maxW = Math.max(16, Math.round(Number.isFinite(opts.maxWidth) ? opts.maxWidth : 256));
  const maxH = Math.max(16, Math.round(Number.isFinite(opts.maxHeight) ? opts.maxHeight : 256));
  const maxB = Math.max(1024, Math.round(Number.isFinite(opts.maxBytes) ? opts.maxBytes : PROFILE_AVATAR_MAX_BYTES));
  const dec = await decodeImageFile(file);
  try {
    let sx = 0, sy = 0, sw = dec.width, sh = dec.height, baseW: number, baseH: number;
    if (opts.square) {
      const side = Math.min(dec.width, dec.height);
      sx = Math.floor((dec.width - side) / 2); sy = Math.floor((dec.height - side) / 2); sw = sh = side;
      baseW = baseH = Math.max(16, Math.min(maxW, maxH, side));
    } else {
      const sc = Math.min(1, maxW / dec.width, maxH / dec.height);
      baseW = Math.max(16, Math.round(dec.width * sc)); baseH = Math.max(16, Math.round(dec.height * sc));
    }
    const cv = document.createElement("canvas"), ctx = cv.getContext("2d");
    if (!ctx) throw new Error("Could not initialize 2D image encoder.");
    for (const sc of [1.0, 0.82, 0.66, 0.52, 0.4, 0.3]) {
      const w = Math.max(24, Math.round(baseW * sc)), h = opts.square ? w : Math.max(24, Math.round(baseH * sc));
      for (const q of [0.86, 0.74, 0.62, 0.5, 0.38, 0.28]) {
        const cand = encodeCandidate(dec.source, sx, sy, sw, sh, w, h, q, cv, ctx);
        if (cand && byteLen(cand) <= maxB && isSafeProfileImageUrl(cand)) return cand;
      }
    }
    throw new Error(`Could not compress this image under ${Math.max(1, Math.round(maxB / 1024))} KB. Try a simpler or smaller photo.`);
  } finally { dec.cleanup(); }
}
