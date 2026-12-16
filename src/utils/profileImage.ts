/**
 * Client-side Canvas image crop, compression & validation helper for signed-in profile avatars and banners.
 * Zero external dependencies — encodes bounded WebP (with JPEG fallback) safe for E2E encrypted sync vaults.
 */

export const PROFILE_AVATAR_MAX_BYTES = 64 * 1024;
export const PROFILE_BANNER_MAX_BYTES = 120 * 1024;
export const PROFILE_IMAGE_DATA_URL_MAX_CHARS = 165_000;
const PROFILE_IMAGE_HTTPS_MAX_CHARS = 512;
const MAX_SOURCE_FILE_BYTES = 25 * 1024 * 1024;
const MAX_SOURCE_DIMENSION = 16_384;

const ALLOWED_INPUT_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/avif",
]);
const ALLOWED_INPUT_EXT_RE = /\.(?:png|jpe?g|webp|gif|avif)$/i;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const SAFE_PROFILE_DATA_URI_RE = /^data:image\/(?:webp|jpeg|png);base64,[A-Za-z0-9+/]+={0,2}$/i;

const utf8Encoder = new TextEncoder();

export interface ProfileImageCompressOptions {
  maxWidth: number;
  maxHeight: number;
  maxBytes: number;
  square?: boolean;
}

function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

/**
 * Accepts `""`, valid credential-free `https://` URLs (<= 512 chars), or raster
 * `data:image/(webp|jpeg|png);base64,...` strings within `<= 165_000` chars.
 * Strictly rejects SVG, HTML, javascript:, http:, blob:, and malformed data URIs.
 */
export function isSafeProfileImageUrl(url: string): boolean {
  if (typeof url !== "string") return false;
  const trimmed = url.trim();
  if (!trimmed) return true;
  if (CONTROL_CHARS_RE.test(trimmed)) return false;

  if (/^data:/i.test(trimmed)) {
    if (trimmed.length > PROFILE_IMAGE_DATA_URL_MAX_CHARS) return false;
    if (!SAFE_PROFILE_DATA_URI_RE.test(trimmed)) return false;
    const commaIdx = trimmed.indexOf(",");
    const b64 = commaIdx >= 0 ? trimmed.slice(commaIdx + 1) : "";
    if (!b64 || b64.length % 4 === 1) return false;
    return true;
  }

  if (trimmed.length > PROFILE_IMAGE_HTTPS_MAX_CHARS) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    return Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

interface DecodedImage {
  source: CanvasImageSource;
  width: number;
  height: number;
  cleanup: () => void;
}

async function decodeImageFile(file: File): Promise<DecodedImage> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file);
      const width = bitmap.width;
      const height = bitmap.height;
      if (width >= 1 && height >= 1 && width <= MAX_SOURCE_DIMENSION && height <= MAX_SOURCE_DIMENSION) {
        return { source: bitmap, width, height, cleanup: () => bitmap.close() };
      }
      bitmap.close();
      throw new Error("Image dimensions are invalid or too large.");
    } catch (err) {
      if (err instanceof Error && err.message.includes("dimensions")) throw err;
      // Fall back to HTMLImageElement decoding when createImageBitmap lacks codec support.
    }
  }

  if (typeof Image === "undefined" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
    throw new Error("Image decoding is not supported in this environment.");
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.decoding = "async";
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Could not read this image. Please pick a valid PNG, JPEG, WebP, GIF, or AVIF file."));
      el.src = objectUrl;
    });
    const width = img.naturalWidth || img.width;
    const height = img.naturalHeight || img.height;
    if (width < 1 || height < 1 || width > MAX_SOURCE_DIMENSION || height > MAX_SOURCE_DIMENSION) {
      throw new Error("Image dimensions are invalid or too large.");
    }
    return {
      source: img,
      width,
      height,
      cleanup: () => {
        URL.revokeObjectURL(objectUrl);
      },
    };
  } catch (err) {
    URL.revokeObjectURL(objectUrl);
    throw err;
  }
}

function encodeCanvasCandidate(
  source: CanvasImageSource,
  sx: number,
  sy: number,
  sw: number,
  sh: number,
  width: number,
  height: number,
  quality: number,
  canvas: HTMLCanvasElement,
  ctx: CanvasRenderingContext2D,
): string | null {
  canvas.width = width;
  canvas.height = height;
  ctx.clearRect(0, 0, width, height);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(source, sx, sy, sw, sh, 0, 0, width, height);

  let bestUrl: string | null = null;
  let bestBytes = Infinity;

  const webp = canvas.toDataURL("image/webp", quality);
  if (webp.startsWith("data:image/webp;base64,")) {
    const bytes = utf8ByteLength(webp);
    bestUrl = webp;
    bestBytes = bytes;
  }

  // JPEG fallback (used when WebP is unsupported or when JPEG compresses smaller on busy photography).
  ctx.save();
  ctx.globalCompositeOperation = "destination-over";
  ctx.fillStyle = "#0b0d12";
  ctx.fillRect(0, 0, width, height);
  ctx.restore();

  const jpeg = canvas.toDataURL("image/jpeg", quality);
  if (jpeg.startsWith("data:image/jpeg;base64,")) {
    const jpegBytes = utf8ByteLength(jpeg);
    if (!bestUrl || jpegBytes < bestBytes) {
      bestUrl = jpeg;
    }
  }

  return bestUrl;
}

/**
 * Validates, decodes, center-crops (or aspect-fits), and adaptively compresses an image File
 * into a safe `data:image/(webp|jpeg);base64,...` string whose UTF-8 byte length is `<= opts.maxBytes`.
 */
export async function compressProfileImage(
  file: File,
  opts: ProfileImageCompressOptions,
): Promise<string> {
  if (!file || typeof file.size !== "number" || file.size <= 0) {
    throw new Error("Please select a non-empty image file.");
  }
  if (file.size > MAX_SOURCE_FILE_BYTES) {
    throw new Error("Image file is too large (max 25 MB). Choose a smaller photo.");
  }

  const mime = (file.type || "").trim().toLowerCase();
  const mimeOk = mime ? ALLOWED_INPUT_MIMES.has(mime) : ALLOWED_INPUT_EXT_RE.test(file.name || "");
  if (!mimeOk) {
    throw new Error("Unsupported image format. Please choose a PNG, JPEG, WebP, GIF, or AVIF image.");
  }

  if (typeof document === "undefined") {
    throw new Error("Image compression requires a browser canvas environment.");
  }

  const maxWidth = Math.max(16, Math.round(Number.isFinite(opts.maxWidth) ? opts.maxWidth : 256));
  const maxHeight = Math.max(16, Math.round(Number.isFinite(opts.maxHeight) ? opts.maxHeight : 256));
  const maxBytes = Math.max(1024, Math.round(Number.isFinite(opts.maxBytes) ? opts.maxBytes : PROFILE_AVATAR_MAX_BYTES));

  const decoded = await decodeImageFile(file);
  try {
    let sx = 0;
    let sy = 0;
    let sw = decoded.width;
    let sh = decoded.height;
    let baseW: number;
    let baseH: number;

    if (opts.square) {
      const cropSide = Math.min(decoded.width, decoded.height);
      sx = Math.floor((decoded.width - cropSide) / 2);
      sy = Math.floor((decoded.height - cropSide) / 2);
      sw = cropSide;
      sh = cropSide;
      const targetSide = Math.max(16, Math.min(maxWidth, maxHeight, cropSide));
      baseW = targetSide;
      baseH = targetSide;
    } else {
      const fitScale = Math.min(1, maxWidth / decoded.width, maxHeight / decoded.height);
      baseW = Math.max(16, Math.round(decoded.width * fitScale));
      baseH = Math.max(16, Math.round(decoded.height * fitScale));
    }

    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("Could not initialize 2D image encoder.");
    }

    const scales = [1.0, 0.82, 0.66, 0.52, 0.4, 0.3];
    const qualities = [0.86, 0.74, 0.62, 0.5, 0.38, 0.28];

    for (const scale of scales) {
      const w = Math.max(24, Math.round(baseW * scale));
      const h = opts.square ? w : Math.max(24, Math.round(baseH * scale));

      for (const quality of qualities) {
        const candidate = encodeCanvasCandidate(decoded.source, sx, sy, sw, sh, w, h, quality, canvas, ctx);
        if (candidate && utf8ByteLength(candidate) <= maxBytes && isSafeProfileImageUrl(candidate)) {
          return candidate;
        }
      }
    }

    const kbLimit = Math.max(1, Math.round(maxBytes / 1024));
    throw new Error(`Could not compress this image under ${kbLimit} KB. Try a simpler or smaller photo.`);
  } finally {
    decoded.cleanup();
  }
}
