// Database-backed Official Plugin Marketplace API core (Web Standards Request/Response).
// Runs identically on Vercel Edge Functions and Node 22+ unit tests.

export interface MarketplaceManifest {
  schemaVersion: number;
  id: string;
  name: string;
  version: string;
  author: string;
  tagline?: string | null;
  description: string;
  minAppVersion: string;
  official: boolean;
  category: string;
  license: string;
  homepage: string;
  entry?: string | null;
  sha256?: string | null;
  previewImage?: string | null;
  iconImage?: string | null;
  screenshots?: string[];
  permissions: string[];
  allowedHosts: string[];
  contributions: Record<string, unknown>;
  settingsSchema: unknown[];
}

export interface StoredMarketplaceMeta {
  manifest: MarketplaceManifest;
  sha256: string;
  packageSize: number;
  publishedAt: string;
  updatedAt: string;
  featured: boolean;
  tags: string[];
}

export interface MarketplaceStorage {
  listIds(): Promise<string[]>;
  getMeta(id: string): Promise<StoredMarketplaceMeta | null>;
  getMetas(ids: string[]): Promise<Array<StoredMarketplaceMeta | null>>;
  getDownloads(ids: string[]): Promise<number[]>;
  getPackageBase64(id: string): Promise<string | null>;
  incrementDownloads(id: string): Promise<number>;
  putPlugin(id: string, meta: StoredMarketplaceMeta, packageBase64: string): Promise<void>;
  deletePlugin(id: string): Promise<boolean>;
  setIndexOrder(ids: string[]): Promise<void>;
  incrementRateLimit?(key: string, windowSec: number): Promise<number>;
  getRateLimitCount?(key: string): Promise<number>;
  clearRateLimit?(key: string): Promise<void>;
  claimDownloadMetric?(pluginId: string, ipHash: string, windowSec: number): Promise<boolean>;
}

export interface MarketplaceHandlerOptions {
  storage: MarketplaceStorage;
  adminToken: string;
  publicOrigin?: string;
  allowedOrigins?: string[];
  rateLimitDisabled?: boolean;
}

const MAX_PACKAGE_BYTES = 8 * 1024 * 1024; // 8 MiB per .cadence-plugin zip
const MAX_PUBLISH_BODY_BYTES = 12 * 1024 * 1024;
const MAX_REORDER_BODY_BYTES = 64 * 1024;
const MIN_ADMIN_TOKEN_LEN = 32;
const ADMIN_LOCKOUT_MAX_FAILURES = 5;
const ADMIN_LOCKOUT_WINDOW_SEC = 15 * 60;
const DOWNLOAD_DEDUPE_WINDOW_SEC = 10 * 60;
const DEFAULT_PUBLIC_ORIGIN = "https://cadence-self-omega.vercel.app";
const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{2,63}$/;
const TAG_RE = /^[a-z0-9._ -]{1,32}$/i;
const SAFE_ENTRY_RE = /^[a-zA-Z0-9._/-]{1,128}\.m?js$/;

export const DEFAULT_MARKETPLACE_ALLOWED_ORIGINS = [
  "https://cadence-self-omega.vercel.app",
  "http://tauri.localhost",
  "https://tauri.localhost",
  "tauri://localhost",
];

const VALID_PERMISSIONS = new Set([
  "themes",
  "shaders",
  "eq-presets",
  "audio-dsp",
  "provider:search",
  "provider:stream",
  "provider:lyrics",
  "commands",
  "network",
  "network:local",
  "local-folders",
  "storage",
  "ui:app",
  "ui:customize",
  "ui:widget",
  "ui:embed-video",
  "audio:control",
  "audio:reactive",
]);

const te = new TextEncoder();

function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, "").toLowerCase();
}

function extractClientIp(req: Request): string {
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
  return "local";
}

export function buildMarketplaceSecurityHeaders(
  reqOrigin: string | null,
  allowedOriginsSet: Set<string>,
  allowCors: boolean,
  extra?: Record<string, string>,
): Headers {
  const h = new Headers({
    "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
    Vary: "Origin",
  });
  if (allowCors && reqOrigin && allowedOriginsSet.has(normalizeOrigin(reqOrigin))) {
    h.set("Access-Control-Allow-Origin", reqOrigin.trim());
    h.set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
    h.set("Access-Control-Allow-Headers", "Content-Type, If-None-Match");
    h.set("Access-Control-Expose-Headers", "ETag, X-Plugin-Sha256, Content-Disposition");
  }
  if (extra) {
    for (const [k, v] of Object.entries(extra)) h.set(k, v);
  }
  return h;
}

async function sha256Bytes(input: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", input as BufferSource));
}

async function sha256HexBytes(bytes: Uint8Array): Promise<string> {
  const digest = await sha256Bytes(bytes);
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256HexStr(str: string): Promise<string> {
  return sha256HexBytes(te.encode(str));
}

async function timingSafeEqualSecret(supplied: string, expected: string): Promise<boolean> {
  if (!supplied || !expected) return false;
  const [ha, hb] = await Promise.all([sha256Bytes(te.encode(supplied)), sha256Bytes(te.encode(expected))]);
  let diff = 0;
  for (let i = 0; i < ha.length; i++) diff |= ha[i] ^ hb[i];
  return diff === 0;
}

function decodeBase64(raw: string): Uint8Array | null {
  try {
    const clean = raw.replace(/\s+/g, "");
    const bin = atob(clean);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function safeDecodeSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

async function readTextWithLimit(
  req: Request,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; status: number; error: string }> {
  const cl = Number(req.headers.get("content-length") || "0");
  if (Number.isFinite(cl) && cl > maxBytes) {
    return { ok: false, status: 413, error: "Request body exceeds size cap." };
  }
  let buf: Uint8Array;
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
          return { ok: false, status: 413, error: "Request body exceeds size cap." };
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    buf = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      buf.set(c, offset);
      offset += c.byteLength;
    }
  } else {
    buf = new Uint8Array(await req.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      return { ok: false, status: 413, error: "Request body exceeds size cap." };
    }
  }
  return { ok: true, text: new TextDecoder().decode(buf) };
}

export function isValidPluginId(id: string): boolean {
  return PLUGIN_ID_RE.test(id) && !id.includes("..");
}

function validateHomepageUrl(raw: string): boolean {
  if (!raw) return true;
  if (raw.length > 256) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function validateEntryPath(raw: string): boolean {
  if (!SAFE_ENTRY_RE.test(raw)) return false;
  if (raw.startsWith("/") || raw.includes("..") || raw.includes("\\")) return false;
  return true;
}

function validateRelativeImagePath(raw: string): boolean {
  if (!/^[a-zA-Z0-9._/-]{1,128}\.(?:webp|png|jpe?g|svg|avif)$/i.test(raw)) return false;
  if (raw.startsWith("/") || raw.includes("..") || raw.includes("\\")) return false;
  return true;
}

function validatePublishManifest(
  raw: unknown,
): { ok: true; manifest: MarketplaceManifest } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "Manifest must be a JSON object." };
  }
  const m = raw as Partial<MarketplaceManifest>;
  if (m.schemaVersion !== 1) {
    return { ok: false, error: "Manifest schemaVersion must be 1." };
  }
  const id = typeof m.id === "string" ? m.id.trim() : "";
  if (!isValidPluginId(id)) {
    return { ok: false, error: "Invalid plugin ID (must be 3-64 lowercase alphanumerics/dots/dashes)." };
  }
  const name = typeof m.name === "string" ? m.name.trim() : "";
  if (!name || name.length > 80) {
    return { ok: false, error: "Manifest name must be 1-80 characters." };
  }
  const version = typeof m.version === "string" ? m.version.trim() : "";
  if (!version || version.length > 32) {
    return { ok: false, error: "Manifest version must be 1-32 characters." };
  }
  const author = typeof m.author === "string" && m.author.trim() ? m.author.trim() : "Cadence Official";
  if (author.length > 80) {
    return { ok: false, error: "Manifest author must be <= 80 characters." };
  }
  const description = typeof m.description === "string" ? m.description.trim() : "";
  if (description.length > 500) {
    return { ok: false, error: "Manifest description must be <= 500 characters." };
  }
  const category = typeof m.category === "string" && m.category.trim() ? m.category.trim() : "apps";
  if (category.length > 40) {
    return { ok: false, error: "Manifest category must be <= 40 characters." };
  }
  const license = typeof m.license === "string" && m.license.trim() ? m.license.trim() : "MIT";
  if (license.length > 40) {
    return { ok: false, error: "Manifest license must be <= 40 characters." };
  }
  const homepage = typeof m.homepage === "string" ? m.homepage.trim() : "";
  if (!validateHomepageUrl(homepage)) {
    return { ok: false, error: "Manifest homepage must be empty or a valid https:// URL." };
  }
  const entry = typeof m.entry === "string" && m.entry.trim() ? m.entry.trim() : null;
  if (entry !== null && !validateEntryPath(entry)) {
    return { ok: false, error: "Manifest entry must be a safe relative .js/.mjs path." };
  }
  const permissions = Array.isArray(m.permissions) ? m.permissions.map(String) : [];
  if (permissions.length > 20) {
    return { ok: false, error: "Too many permissions declared." };
  }
  for (const perm of permissions) {
    if (!VALID_PERMISSIONS.has(perm)) {
      return { ok: false, error: `Unknown plugin permission: '${perm}'` };
    }
  }
  const allowedHosts = Array.isArray(m.allowedHosts) ? m.allowedHosts.map(String) : [];
  if (allowedHosts.length > 32) {
    return { ok: false, error: "Too many allowedHosts declared." };
  }
  for (const host of allowedHosts) {
    const h = host.trim().toLowerCase();
    if (!h || h.length > 253 || h.includes("/") || h.includes(" ") || h === "*") {
      return { ok: false, error: `Invalid allowedHost: '${host}'` };
    }
  }
  const contributions =
    m.contributions && typeof m.contributions === "object" && !Array.isArray(m.contributions)
      ? (m.contributions as Record<string, unknown>)
      : {};
  if (JSON.stringify(contributions).length > 65536) {
    return { ok: false, error: "Manifest contributions payload exceeds 64 KiB cap." };
  }
  const settingsSchema = Array.isArray(m.settingsSchema) ? m.settingsSchema : [];
  if (JSON.stringify(settingsSchema).length > 32768) {
    return { ok: false, error: "Manifest settingsSchema payload exceeds 32 KiB cap." };
  }

  const tagline = typeof m.tagline === "string" && m.tagline.trim() ? m.tagline.trim() : null;
  if (tagline !== null && tagline.length > 160) {
    return { ok: false, error: "Manifest tagline must be <= 160 characters." };
  }
  const previewImage = typeof m.previewImage === "string" && m.previewImage.trim() ? m.previewImage.trim() : null;
  if (previewImage !== null && !validateRelativeImagePath(previewImage)) {
    return { ok: false, error: "Manifest previewImage must be a safe relative image path." };
  }
  const iconImage = typeof m.iconImage === "string" && m.iconImage.trim() ? m.iconImage.trim() : null;
  if (iconImage !== null && !validateRelativeImagePath(iconImage)) {
    return { ok: false, error: "Manifest iconImage must be a safe relative image path." };
  }
  const screenshots = Array.isArray(m.screenshots)
    ? m.screenshots.map(String).map((s) => s.trim()).filter(Boolean).slice(0, 8)
    : [];
  for (const s of screenshots) {
    if (!validateRelativeImagePath(s)) {
      return { ok: false, error: `Invalid screenshot path: '${s}'` };
    }
  }

  return {
    ok: true,
    manifest: {
      schemaVersion: 1,
      id,
      name,
      version,
      author,
      tagline,
      description,
      minAppVersion:
        typeof m.minAppVersion === "string" && m.minAppVersion.trim() && m.minAppVersion.trim().length <= 32
          ? m.minAppVersion.trim()
          : "1.3.0",
      official: true,
      category,
      license,
      homepage,
      entry,
      sha256: null,
      previewImage,
      iconImage,
      screenshots,
      permissions,
      allowedHosts,
      contributions,
      settingsSchema,
    },
  };
}

export function createMarketplaceHandler(opts: MarketplaceHandlerOptions) {
  const { storage, adminToken, rateLimitDisabled = false } = opts;
  const trimmedAdmin = adminToken.trim();
  const allowedOriginsSet = new Set(
    (opts.allowedOrigins && opts.allowedOrigins.length > 0
      ? opts.allowedOrigins
      : DEFAULT_MARKETPLACE_ALLOWED_ORIGINS
    ).map(normalizeOrigin),
  );
  const pinnedOrigin = (opts.publicOrigin || DEFAULT_PUBLIC_ORIGIN).replace(/\/+$/, "");

  const localBuckets = new Map<string, { count: number; resetAt: number }>();
  const localDownloadClaims = new Map<string, number>();

  const localIncrement = (key: string, windowSec: number): number => {
    const now = Date.now();
    if (localBuckets.size > 4096) {
      for (const [k, v] of localBuckets) {
        if (v.resetAt <= now) localBuckets.delete(k);
      }
    }
    const cur = localBuckets.get(key);
    if (!cur || cur.resetAt <= now) {
      localBuckets.set(key, { count: 1, resetAt: now + windowSec * 1000 });
      return 1;
    }
    cur.count += 1;
    return cur.count;
  };

  const localCount = (key: string): number => {
    const cur = localBuckets.get(key);
    if (!cur || cur.resetAt <= Date.now()) {
      localBuckets.delete(key);
      return 0;
    }
    return cur.count;
  };

  const checkRate = async (key: string, limit: number, windowSec = 60): Promise<boolean> => {
    if (rateLimitDisabled) return true;
    try {
      const count = storage.incrementRateLimit
        ? await storage.incrementRateLimit(key, windowSec)
        : localIncrement(key, windowSec);
      return count <= limit;
    } catch {
      return localIncrement(key, windowSec) <= limit;
    }
  };

  const claimDownload = async (pluginId: string, ip: string): Promise<boolean> => {
    const ipHash = (await sha256HexStr(ip)).slice(0, 24);
    if (storage.claimDownloadMetric) {
      try {
        return await storage.claimDownloadMetric(pluginId, ipHash, DOWNLOAD_DEDUPE_WINDOW_SEC);
      } catch {
        // Fall through to local dedupe
      }
    }
    const now = Date.now();
    if (localDownloadClaims.size > 4096) {
      for (const [k, exp] of localDownloadClaims) {
        if (exp <= now) localDownloadClaims.delete(k);
      }
    }
    const claimKey = `${pluginId}:${ipHash}`;
    const exp = localDownloadClaims.get(claimKey);
    if (exp && exp > now) return false;
    localDownloadClaims.set(claimKey, now + DOWNLOAD_DEDUPE_WINDOW_SEC * 1000);
    return true;
  };

  const isAdminLocked = async (ip: string): Promise<boolean> => {
    if (rateLimitDisabled) return false;
    const key = `admin-lock:${ip}`;
    try {
      const count = storage.getRateLimitCount ? await storage.getRateLimitCount(key) : localCount(key);
      return count >= ADMIN_LOCKOUT_MAX_FAILURES;
    } catch {
      return localCount(key) >= ADMIN_LOCKOUT_MAX_FAILURES;
    }
  };

  const recordAdminFailure = async (ip: string): Promise<void> => {
    if (rateLimitDisabled) return;
    const key = `admin-lock:${ip}`;
    try {
      if (storage.incrementRateLimit) {
        await storage.incrementRateLimit(key, ADMIN_LOCKOUT_WINDOW_SEC);
      } else {
        localIncrement(key, ADMIN_LOCKOUT_WINDOW_SEC);
      }
    } catch {
      localIncrement(key, ADMIN_LOCKOUT_WINDOW_SEC);
    }
  };

  const clearAdminFailures = async (ip: string): Promise<void> => {
    const key = `admin-lock:${ip}`;
    localBuckets.delete(key);
    if (storage.clearRateLimit) {
      try {
        await storage.clearRateLimit(key);
      } catch {
        // Non-critical cleanup
      }
    }
  };

  return async function handleMarketplace(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const cleanPath = url.pathname.replace(/^\/api\/marketplace/, "").replace(/\/+$/, "") || "/";
    const isAdminRoute = cleanPath === "/v1/admin" || cleanPath.startsWith("/v1/admin/");
    const allowCors = !isAdminRoute;
    const reqOrigin = req.headers.get("origin");
    const ip = extractClientIp(req);

    const headersFor = (extra?: Record<string, string>) =>
      buildMarketplaceSecurityHeaders(reqOrigin, allowedOriginsSet, allowCors, extra);

    const jsonRes = (
      body: unknown,
      status = 200,
      cacheControl = "no-store",
      extra?: Record<string, string>,
    ): Response =>
      new Response(JSON.stringify(body), {
        status,
        headers: headersFor({
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": cacheControl,
          ...extra,
        }),
      });

    if (req.method === "OPTIONS") {
      if (!allowCors) {
        return jsonRes({ error: "CORS is disabled on admin endpoints." }, 403);
      }
      if (reqOrigin && !allowedOriginsSet.has(normalizeOrigin(reqOrigin))) {
        return jsonRes({ error: "Origin not allowed." }, 403);
      }
      return new Response(null, { status: 204, headers: headersFor() });
    }

    const verifyAdmin = async (): Promise<Response | null> => {
      if (!(await checkRate(`admin:${ip}`, 20, 60))) {
        return jsonRes({ error: "Too many admin requests; try again shortly." }, 429, "no-store", {
          "Retry-After": "60",
        });
      }
      if (await isAdminLocked(ip)) {
        return jsonRes(
          { error: "Admin access temporarily locked due to repeated failed attempts.", code: "ADMIN_LOCKED" },
          429,
          "no-store",
          { "Retry-After": String(ADMIN_LOCKOUT_WINDOW_SEC) },
        );
      }
      if (trimmedAdmin.length < MIN_ADMIN_TOKEN_LEN) {
        return jsonRes(
          { error: "Marketplace admin publishing is not configured.", code: "ADMIN_NOT_CONFIGURED" },
          503,
        );
      }
      const header = req.headers.get("authorization") || "";
      const match = header.match(/^Bearer\s+(.+)$/i);
      const supplied = match ? match[1].trim() : "";
      const ok = supplied ? await timingSafeEqualSecret(supplied, trimmedAdmin) : false;
      if (!ok) {
        await recordAdminFailure(ip);
        return jsonRes({ error: "Unauthorized marketplace admin token.", code: "UNAUTHORIZED" }, 401);
      }
      await clearAdminFailures(ip);
      return null;
    };

    try {
      // GET /v1/health
      if (req.method === "GET" && (cleanPath === "/v1/health" || cleanPath === "/health")) {
        if (!(await checkRate(`health:${ip}`, 60, 60))) {
          return jsonRes({ error: "Rate limit exceeded." }, 429, "no-store", { "Retry-After": "60" });
        }
        const ids = await storage.listIds();
        return jsonRes({
          ok: true,
          version: 1,
          storageConfigured: true,
          pluginCount: ids.length,
        });
      }

      // GET /v1/catalog
      if (req.method === "GET" && (cleanPath === "/v1/catalog" || cleanPath === "/catalog")) {
        if (!(await checkRate(`catalog:${ip}`, 60, 60))) {
          return jsonRes({ error: "Catalog rate limit exceeded." }, 429, "no-store", { "Retry-After": "60" });
        }
        const ids = await storage.listIds();
        if (ids.length === 0) {
          return jsonRes(
            {
              schemaVersion: 1,
              updatedAt: new Date().toISOString(),
              plugins: [],
            },
            200,
            "public, max-age=30, stale-while-revalidate=120",
          );
        }
        const [metas, downloads] = await Promise.all([storage.getMetas(ids), storage.getDownloads(ids)]);
        let latestUpdated = "";
        const plugins: Array<Record<string, unknown>> = [];
        for (let i = 0; i < ids.length; i++) {
          const meta = metas[i];
          if (!meta) continue;
          if (meta.updatedAt > latestUpdated) latestUpdated = meta.updatedAt;
          plugins.push({
            manifest: {
              ...meta.manifest,
              official: true,
              sha256: meta.sha256,
            },
            downloadUrl: `${pinnedOrigin}/api/marketplace/v1/packages/${encodeURIComponent(meta.manifest.id)}`,
            sha256: meta.sha256,
            packageSize: meta.packageSize,
            downloads: downloads[i] || 0,
            publishedAt: meta.publishedAt,
            updatedAt: meta.updatedAt,
            featured: Boolean(meta.featured),
            tags: Array.isArray(meta.tags) ? meta.tags : [],
          });
        }
        return jsonRes(
          {
            schemaVersion: 1,
            updatedAt: latestUpdated || new Date().toISOString(),
            plugins,
          },
          200,
          "public, max-age=60, stale-while-revalidate=300",
        );
      }

      // GET|HEAD /v1/packages/:pluginId
      if ((req.method === "GET" || req.method === "HEAD") && cleanPath.startsWith("/v1/packages/")) {
        if (!(await checkRate(`pkg:${ip}`, 30, 60))) {
          return jsonRes({ error: "Package download rate limit exceeded." }, 429, "no-store", { "Retry-After": "60" });
        }
        const decoded = safeDecodeSegment(cleanPath.slice("/v1/packages/".length));
        if (decoded === null) {
          return jsonRes({ error: "Malformed plugin ID encoding." }, 400);
        }
        const pluginId = decoded.replace(/\.cadence-plugin$/i, "").trim();
        if (!isValidPluginId(pluginId)) {
          return jsonRes({ error: "Invalid plugin ID." }, 400);
        }
        const meta = await storage.getMeta(pluginId);
        if (!meta) {
          return jsonRes({ error: `Official plugin '${pluginId}' not found.` }, 404);
        }
        const etag = `"${meta.sha256}"`;
        const inm = req.headers.get("if-none-match");
        if (inm && inm.replace(/^W\//, "").trim() === etag) {
          return new Response(null, {
            status: 304,
            headers: headersFor({
              ETag: etag,
              "X-Plugin-Sha256": meta.sha256,
              "Cache-Control": "public, max-age=300",
            }),
          });
        }
        if (req.method === "HEAD") {
          return new Response(null, {
            status: 200,
            headers: headersFor({
              "Content-Type": "application/zip",
              "Content-Length": String(meta.packageSize),
              "Content-Disposition": `attachment; filename="${pluginId}.cadence-plugin"`,
              ETag: etag,
              "X-Plugin-Sha256": meta.sha256,
              "Cache-Control": "public, max-age=300",
            }),
          });
        }
        const b64 = await storage.getPackageBase64(pluginId);
        if (!b64) {
          return jsonRes({ error: `Package binary missing for '${pluginId}'.` }, 404);
        }
        const bytes = decodeBase64(b64);
        if (!bytes) {
          return jsonRes({ error: "Corrupted package payload in storage." }, 500);
        }
        try {
          if (await claimDownload(pluginId, ip)) {
            await storage.incrementDownloads(pluginId);
          }
        } catch {
          // Never fail a package download on a metric counter hiccup
        }
        return new Response(bytes as BodyInit, {
          status: 200,
          headers: headersFor({
            "Content-Type": "application/zip",
            "Content-Length": String(bytes.byteLength),
            "Content-Disposition": `attachment; filename="${pluginId}.cadence-plugin"`,
            ETag: etag,
            "X-Plugin-Sha256": meta.sha256,
            "Cache-Control": "public, max-age=300",
          }),
        });
      }

      // POST /v1/admin/publish
      if (req.method === "POST" && cleanPath === "/v1/admin/publish") {
        const authErr = await verifyAdmin();
        if (authErr) return authErr;

        const bodyRead = await readTextWithLimit(req, MAX_PUBLISH_BODY_BYTES);
        if (!bodyRead.ok) {
          return jsonRes({ error: bodyRead.error }, bodyRead.status);
        }
        let body: {
          manifest?: unknown;
          packageBase64?: unknown;
          featured?: unknown;
          tags?: unknown;
        };
        try {
          const parsed = JSON.parse(bodyRead.text);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return jsonRes({ error: "Invalid JSON object body." }, 400);
          }
          body = parsed as typeof body;
        } catch {
          return jsonRes({ error: "Invalid JSON body." }, 400);
        }

        const checked = validatePublishManifest(body.manifest);
        if (!checked.ok) {
          return jsonRes({ error: checked.error }, 400);
        }
        if (typeof body.packageBase64 !== "string" || !body.packageBase64.trim()) {
          return jsonRes({ error: "Missing packageBase64 (.cadence-plugin zip bytes)." }, 400);
        }
        const pkgBytes = decodeBase64(body.packageBase64);
        if (!pkgBytes || pkgBytes.byteLength < 22 || pkgBytes.byteLength > MAX_PACKAGE_BYTES) {
          return jsonRes({ error: "Invalid or oversized .cadence-plugin archive (max 8 MiB)." }, 400);
        }
        if (pkgBytes[0] !== 0x50 || pkgBytes[1] !== 0x4b || pkgBytes[2] !== 0x03 || pkgBytes[3] !== 0x04) {
          return jsonRes({ error: "Package payload must be a valid ZIP archive." }, 400);
        }

        const sanitizedTags: string[] = [];
        if (Array.isArray(body.tags)) {
          for (const t of body.tags.slice(0, 12)) {
            const s = String(t).trim();
            if (TAG_RE.test(s)) sanitizedTags.push(s);
          }
        }

        const sha256 = await sha256HexBytes(pkgBytes);
        const nowIso = new Date().toISOString();
        const existing = await storage.getMeta(checked.manifest.id);
        const manifest: MarketplaceManifest = {
          ...checked.manifest,
          official: true,
          sha256,
        };
        const meta: StoredMarketplaceMeta = {
          manifest,
          sha256,
          packageSize: pkgBytes.byteLength,
          publishedAt: existing?.publishedAt || nowIso,
          updatedAt: nowIso,
          featured: Boolean(body.featured),
          tags: sanitizedTags,
        };
        const cleanB64 = body.packageBase64.replace(/\s+/g, "");
        await storage.putPlugin(manifest.id, meta, cleanB64);

        return jsonRes({
          ok: true,
          id: manifest.id,
          version: manifest.version,
          sha256,
          packageSize: meta.packageSize,
          downloadUrl: `${pinnedOrigin}/api/marketplace/v1/packages/${encodeURIComponent(manifest.id)}`,
          updatedAt: nowIso,
        });
      }

      // POST /v1/admin/reorder
      if (req.method === "POST" && cleanPath === "/v1/admin/reorder") {
        const authErr = await verifyAdmin();
        if (authErr) return authErr;

        const bodyRead = await readTextWithLimit(req, MAX_REORDER_BODY_BYTES);
        if (!bodyRead.ok) {
          return jsonRes({ error: bodyRead.error }, bodyRead.status);
        }
        let body: { ids?: unknown };
        try {
          const parsed = JSON.parse(bodyRead.text);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return jsonRes({ error: "Invalid JSON object body." }, 400);
          }
          body = parsed as { ids?: unknown };
        } catch {
          return jsonRes({ error: "Invalid JSON body." }, 400);
        }
        if (!Array.isArray(body.ids) || body.ids.length > 500) {
          return jsonRes({ error: "Expected { ids: string[] } (max 500 entries)." }, 400);
        }
        const validIds = body.ids.map(String).filter(isValidPluginId);
        await storage.setIndexOrder(validIds);
        return jsonRes({ ok: true, ids: validIds });
      }

      // DELETE /v1/admin/plugins/:pluginId
      if (req.method === "DELETE" && cleanPath.startsWith("/v1/admin/plugins/")) {
        const authErr = await verifyAdmin();
        if (authErr) return authErr;
        const decoded = safeDecodeSegment(cleanPath.slice("/v1/admin/plugins/".length));
        if (decoded === null) {
          return jsonRes({ error: "Malformed plugin ID encoding." }, 400);
        }
        const pluginId = decoded.trim();
        if (!isValidPluginId(pluginId)) {
          return jsonRes({ error: "Invalid plugin ID." }, 400);
        }
        const existed = await storage.deletePlugin(pluginId);
        if (!existed) {
          return jsonRes({ error: `Plugin '${pluginId}' not found.` }, 404);
        }
        return jsonRes({ ok: true, deleted: pluginId });
      }

      return jsonRes({ error: "Marketplace endpoint not found." }, 404);
    } catch {
      return jsonRes({ error: "Marketplace internal error." }, 500);
    }
  };
}
