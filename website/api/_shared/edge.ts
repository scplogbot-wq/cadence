// Shared Edge & Node Web-Standards host plumbing for Cadence APIs.
// Centralizes origin allowlisting, security headers, Vercel __route unwrapping,
// streaming body caps, local+distributed rate limiting, and handler memoization.

export const DEFAULT_ALLOWED_ORIGINS = [
  "https://cadence-self-omega.vercel.app",
  "http://tauri.localhost",
  "https://tauri.localhost",
  "tauri://localhost",
];

const te = new TextEncoder();
const td = new TextDecoder();

export function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, "").toLowerCase();
}

export function parseAllowedOrigins(
  raw: string | undefined,
  defaults: readonly string[] = DEFAULT_ALLOWED_ORIGINS,
): string[] {
  const extra = (raw || "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return extra.length > 0 ? [...defaults, ...extra] : [...defaults];
}

export function buildAllowedOriginSet(
  origins?: readonly string[],
  defaults: readonly string[] = DEFAULT_ALLOWED_ORIGINS,
): Set<string> {
  const list = origins && origins.length > 0 ? origins : defaults;
  return new Set(list.map(normalizeOrigin));
}

export type TrustedProxyMode = "cloudflare" | "vercel" | "generic" | "none";

export function extractClientIp(req: Request, trustedProxy: TrustedProxyMode = "generic"): string {
  if (trustedProxy === "none") return "local";
  if (trustedProxy === "cloudflare") {
    const cfIp = req.headers.get("cf-connecting-ip")?.trim();
    if (cfIp) return cfIp;
  }
  if (trustedProxy === "vercel") {
    const vercelIp = req.headers.get("x-vercel-forwarded-for")?.split(",")[0]?.trim();
    if (vercelIp) return vercelIp;
    const realIp = req.headers.get("x-real-ip")?.trim();
    if (realIp) return realIp;
  }
  if (trustedProxy === "generic") {
    const cfIp = req.headers.get("cf-connecting-ip")?.trim();
    if (cfIp) return cfIp;
    const vercelIp = req.headers.get("x-vercel-forwarded-for")?.split(",")[0]?.trim();
    if (vercelIp) return vercelIp;
    const realIp = req.headers.get("x-real-ip")?.trim();
    if (realIp) return realIp;
    const xff = req.headers.get("x-forwarded-for");
    if (xff) {
      const parts = xff
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (parts.length > 0) return parts[parts.length - 1];
    }
  }
  return "local";
}

export function unwrapVercelRoute(
  req: Request,
  apiPrefix: string,
): { req: Request; url: URL; cleanPath: string } {
  const prefix = apiPrefix.replace(/\/+$/, "");
  const incomingUrl = new URL(req.url);
  const routeParam = incomingUrl.searchParams.get("__route");
  let effectiveReq = req;
  if (routeParam) {
    incomingUrl.searchParams.delete("__route");
    incomingUrl.pathname = `${prefix}/${routeParam.replace(/^\/+/, "")}`;
    effectiveReq = new Request(incomingUrl.toString(), req);
  }
  const rawPath = incomingUrl.pathname.replace(/\/+$/, "") || "/";
  const cleanPath = rawPath.startsWith(prefix) ? rawPath.slice(prefix.length) || "/" : rawPath;
  return { req: effectiveReq, url: incomingUrl, cleanPath };
}

export interface SecurityHeadersOptions {
  reqOrigin: string | null;
  allowedOriginsSet: Set<string>;
  allowCors?: boolean;
  methods: string;
  allowHeaders: string;
  exposeHeaders?: string;
  defaultHeaders?: Record<string, string>;
  extra?: Record<string, string>;
}

export function buildBaseSecurityHeaders(opts: SecurityHeadersOptions): Headers {
  const {
    reqOrigin,
    allowedOriginsSet,
    allowCors = true,
    methods,
    allowHeaders,
    exposeHeaders,
    defaultHeaders,
    extra,
  } = opts;

  const h = new Headers({
    ...(defaultHeaders ?? {}),
    "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
    Vary: "Origin",
  });

  if (allowCors && reqOrigin && allowedOriginsSet.has(normalizeOrigin(reqOrigin))) {
    h.set("Access-Control-Allow-Origin", reqOrigin.trim());
    h.set("Access-Control-Allow-Methods", methods);
    h.set("Access-Control-Allow-Headers", allowHeaders);
    if (exposeHeaders) h.set("Access-Control-Expose-Headers", exposeHeaders);
  }

  if (extra) {
    for (const [k, v] of Object.entries(extra)) h.set(k, v);
  }
  return h;
}

export function safeJsonParse<T>(raw: unknown): T | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export async function sha256Bytes(input: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", input as BufferSource));
}

export async function sha256HexBytes(bytes: Uint8Array): Promise<string> {
  const digest = await sha256Bytes(bytes);
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function sha256Hex(input: string): Promise<string> {
  return sha256HexBytes(te.encode(input));
}

export const digestHex = sha256Hex;

export async function readBodyBytesWithLimit(
  req: Request,
  maxBytes: number,
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; status: 413 }> {
  const cl = Number(req.headers.get("content-length") || "0");
  if (Number.isFinite(cl) && cl > maxBytes) {
    return { ok: false, status: 413 };
  }
  if (req.body && typeof req.body.getReader === "function") {
    const reader = req.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          void reader.cancel().catch(() => {});
          return { ok: false, status: 413 };
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const buf = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      buf.set(c, offset);
      offset += c.byteLength;
    }
    return { ok: true, bytes: buf };
  }
  const buf = new Uint8Array(await req.arrayBuffer());
  if (buf.byteLength > maxBytes) {
    return { ok: false, status: 413 };
  }
  return { ok: true, bytes: buf };
}

export async function readTextWithLimit(
  req: Request,
  maxBytes: number,
  tooLargeError = "Request body exceeds size cap.",
): Promise<{ ok: true; text: string } | { ok: false; status: 413; error: string }> {
  const res = await readBodyBytesWithLimit(req, maxBytes);
  if (!res.ok) return { ok: false, status: 413, error: tooLargeError };
  return { ok: true, text: td.decode(res.bytes) };
}

export interface ReadJsonOptions {
  allowEmpty?: boolean;
  tooLargeError?: string;
  invalidObjectError?: string;
  malformedError?: string;
}

export async function readJsonObjectWithLimit(
  req: Request,
  maxBytes: number,
  opts: ReadJsonOptions = {},
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; status: 400 | 413; error: string }> {
  const {
    allowEmpty = false,
    tooLargeError = "Request body exceeds size limit.",
    invalidObjectError = "Invalid JSON object",
    malformedError = "Malformed JSON body",
  } = opts;
  const res = await readBodyBytesWithLimit(req, maxBytes);
  if (!res.ok) return { ok: false, status: 413, error: tooLargeError };
  if (allowEmpty && res.bytes.byteLength === 0) {
    return { ok: true, data: {} };
  }
  try {
    const parsed = JSON.parse(td.decode(res.bytes));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, status: 400, error: invalidObjectError };
    }
    return { ok: true, data: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, status: 400, error: malformedError };
  }
}

export interface RateLimitBackend {
  incrementRateLimit?(key: string, windowSec: number): Promise<number>;
  getRateLimitCount?(key: string): Promise<number>;
  clearRateLimit?(key: string): Promise<void>;
}

export interface RateLimiter {
  checkRate(key: string, limit: number, windowSec?: number): Promise<boolean>;
  increment(key: string, windowSec: number): Promise<number>;
  getCount(key: string): Promise<number>;
  clear(key: string): Promise<void>;
}

export function createRateLimiter(opts: {
  storage?: RateLimitBackend | null;
  disabled?: boolean;
  now?: () => number;
}): RateLimiter {
  const { storage = null, disabled = false, now = () => Date.now() } = opts;
  const localBuckets = new Map<string, { count: number; resetAt: number }>();

  const localIncrement = (key: string, windowSec: number): number => {
    const ts = now();
    if (localBuckets.size > 4096) {
      for (const [k, v] of localBuckets) {
        if (v.resetAt <= ts) localBuckets.delete(k);
      }
    }
    const cur = localBuckets.get(key);
    if (!cur || cur.resetAt <= ts) {
      localBuckets.set(key, { count: 1, resetAt: ts + windowSec * 1000 });
      return 1;
    }
    cur.count += 1;
    return cur.count;
  };

  const localCount = (key: string): number => {
    const cur = localBuckets.get(key);
    if (!cur || cur.resetAt <= now()) {
      localBuckets.delete(key);
      return 0;
    }
    return cur.count;
  };

  const increment = async (key: string, windowSec: number): Promise<number> => {
    if (disabled) return 0;
    try {
      return storage?.incrementRateLimit
        ? await storage.incrementRateLimit(key, windowSec)
        : localIncrement(key, windowSec);
    } catch {
      return localIncrement(key, windowSec);
    }
  };

  const checkRate = async (key: string, limit: number, windowSec = 60): Promise<boolean> => {
    if (disabled) return true;
    const count = await increment(key, windowSec);
    return count <= limit;
  };

  const getCount = async (key: string): Promise<number> => {
    if (disabled) return 0;
    try {
      return storage?.getRateLimitCount ? await storage.getRateLimitCount(key) : localCount(key);
    } catch {
      return localCount(key);
    }
  };

  const clear = async (key: string): Promise<void> => {
    localBuckets.delete(key);
    if (storage?.clearRateLimit) {
      try {
        await storage.clearRateLimit(key);
      } catch {
        // Ignore non-critical cleanup failure
      }
    }
  };

  return { checkRate, increment, getCount, clear };
}

export function createMemoizedEdgeHandler<TArgs extends unknown[]>(
  keyFn: (...args: TArgs) => Promise<string> | string,
  factory: (...args: TArgs) => (req: Request) => Promise<Response>,
  refFn?: (...args: TArgs) => unknown,
): (...args: TArgs) => Promise<(req: Request) => Promise<Response>> {
  let cachedKey = "";
  let cachedRef: unknown = undefined;
  let cachedHandler: ((req: Request) => Promise<Response>) | null = null;

  return async (...args: TArgs) => {
    const key = await keyFn(...args);
    const ref = refFn ? refFn(...args) : undefined;
    if (!cachedHandler || cachedKey !== key || (refFn && cachedRef !== ref)) {
      cachedKey = key;
      cachedRef = ref;
      cachedHandler = factory(...args);
    }
    return cachedHandler;
  };
}
