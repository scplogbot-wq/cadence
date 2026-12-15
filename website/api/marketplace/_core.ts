// Database-backed Official Plugin Marketplace API core (Web Standards Request/Response).
// Runs identically on Vercel Edge Functions and Node 22+ unit tests.

import {
  buildAllowedOriginSet,
  buildBaseSecurityHeaders,
  createRateLimiter,
  DEFAULT_ALLOWED_ORIGINS,
  extractClientIp,
  normalizeOrigin,
  readTextWithLimit,
  safeJsonParse,
  sha256Bytes,
  sha256Hex,
  sha256HexBytes,
} from "../_shared/edge.ts";
import { UpstashClient, type UpstashClientOptions } from "../_shared/upstash.ts";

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
  storage?: MarketplaceStorage | null;
  storageConfigured?: boolean;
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

export const DEFAULT_MARKETPLACE_ALLOWED_ORIGINS = [...DEFAULT_ALLOWED_ORIGINS];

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

export function buildMarketplaceSecurityHeaders(
  reqOrigin: string | null,
  allowedOriginsSet: Set<string>,
  allowCors: boolean,
  extra?: Record<string, string>,
): Headers {
  return buildBaseSecurityHeaders({
    reqOrigin,
    allowedOriginsSet,
    allowCors,
    methods: "GET, HEAD, OPTIONS",
    allowHeaders: "Content-Type, If-None-Match",
    exposeHeaders: "ETag, X-Plugin-Sha256, Content-Disposition",
    extra,
  });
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

const MKT_INDEX_KEY = "cadence:mkt:index";
const mktMetaKey = (id: string) => `cadence:mkt:meta:${id}`;
const mktPkgKey = (id: string) => `cadence:mkt:pkg:${id}`;
const mktDlKey = (id: string) => `cadence:mkt:downloads:${id}`;

const MKT_PUT_PLUGIN_SCRIPT = `
  redis.call('SET', KEYS[1], ARGV[1])
  redis.call('SET', KEYS[2], ARGV[2])
  local raw = redis.call('GET', KEYS[3])
  local list = {}
  if raw then
    local ok, decoded = pcall(cjson.decode, raw)
    if ok and type(decoded) == 'table' then
      list = decoded
    end
  end
  local found = false
  for _, v in ipairs(list) do
    if v == ARGV[3] then
      found = true
      break
    end
  end
  if not found then
    table.insert(list, ARGV[3])
    redis.call('SET', KEYS[3], cjson.encode(list))
  end
  return 1
`;

const MKT_DELETE_PLUGIN_SCRIPT = `
  local raw = redis.call('GET', KEYS[4])
  local list = {}
  local inIndex = false
  if raw then
    local ok, decoded = pcall(cjson.decode, raw)
    if ok and type(decoded) == 'table' then
      for _, v in ipairs(decoded) do
        if v == ARGV[1] then
          inIndex = true
        else
          table.insert(list, v)
        end
      end
    end
  end
  local existed = inIndex or (redis.call('EXISTS', KEYS[1]) == 1)
  if not existed then return 0 end
  redis.call('DEL', KEYS[1], KEYS[2], KEYS[3])
  redis.call('SET', KEYS[4], cjson.encode(list))
  return 1
`;

export class MemoryMarketplaceStorage implements MarketplaceStorage {
  private ids: string[] = [];
  private metas = new Map<string, StoredMarketplaceMeta>();
  private pkgs = new Map<string, string>();
  private downloads = new Map<string, number>();

  async listIds(): Promise<string[]> {
    return [...this.ids];
  }

  async getMeta(id: string): Promise<StoredMarketplaceMeta | null> {
    const rec = this.metas.get(id);
    return rec ? structuredClone(rec) : null;
  }

  async getMetas(ids: string[]): Promise<Array<StoredMarketplaceMeta | null>> {
    return ids.map((id) => {
      const rec = this.metas.get(id);
      return rec ? structuredClone(rec) : null;
    });
  }

  async getDownloads(ids: string[]): Promise<number[]> {
    return ids.map((id) => this.downloads.get(id) ?? 0);
  }

  async getPackageBase64(id: string): Promise<string | null> {
    return this.pkgs.get(id) ?? null;
  }

  async incrementDownloads(id: string): Promise<number> {
    const next = (this.downloads.get(id) ?? 0) + 1;
    this.downloads.set(id, next);
    return next;
  }

  async putPlugin(id: string, meta: StoredMarketplaceMeta, packageBase64: string): Promise<void> {
    this.metas.set(id, structuredClone(meta));
    this.pkgs.set(id, packageBase64);
    if (!this.ids.includes(id)) this.ids.push(id);
  }

  async deletePlugin(id: string): Promise<boolean> {
    const existed = this.metas.has(id);
    this.metas.delete(id);
    this.pkgs.delete(id);
    this.downloads.delete(id);
    this.ids = this.ids.filter((x) => x !== id);
    return existed;
  }

  async setIndexOrder(ids: string[]): Promise<void> {
    const existing = new Set(this.ids);
    const out: string[] = [];
    for (const id of ids) if (existing.has(id) && !out.includes(id)) out.push(id);
    for (const id of this.ids) if (!out.includes(id)) out.push(id);
    this.ids = out;
  }
}

export class UpstashMarketplaceStorage implements MarketplaceStorage {
  private readonly client: UpstashClient;

  constructor(baseUrl: string, token: string, opts: UpstashClientOptions = {}) {
    this.client = new UpstashClient(baseUrl, token, { label: "Marketplace", ...opts });
  }

  async listIds(): Promise<string[]> {
    const raw = await this.client.cmd(["GET", MKT_INDEX_KEY]);
    const parsed = safeJsonParse<unknown>(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === "string" && v.length > 0);
  }

  async getMeta(id: string): Promise<StoredMarketplaceMeta | null> {
    const raw = await this.client.cmd(["GET", mktMetaKey(id)]);
    return safeJsonParse<StoredMarketplaceMeta>(raw);
  }

  async getMetas(ids: string[]): Promise<Array<StoredMarketplaceMeta | null>> {
    if (ids.length === 0) return [];
    const res = await this.client.cmd(["MGET", ...ids.map(mktMetaKey)]);
    if (!Array.isArray(res)) return ids.map(() => null);
    return res.map((raw) => safeJsonParse<StoredMarketplaceMeta>(raw));
  }

  async getDownloads(ids: string[]): Promise<number[]> {
    if (ids.length === 0) return [];
    const res = await this.client.cmd(["MGET", ...ids.map(mktDlKey)]);
    if (!Array.isArray(res)) return ids.map(() => 0);
    return res.map((raw) => {
      const n = Number(raw);
      return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
    });
  }

  async getPackageBase64(id: string): Promise<string | null> {
    const raw = await this.client.cmd(["GET", mktPkgKey(id)]);
    return typeof raw === "string" && raw.length > 0 ? raw : null;
  }

  async incrementDownloads(id: string): Promise<number> {
    const res = await this.client.cmd(["INCR", mktDlKey(id)]);
    const n = Number(res);
    return Number.isFinite(n) ? n : 0;
  }

  async claimDownloadMetric(pluginId: string, ipHash: string, windowSec: number): Promise<boolean> {
    const res = await this.client.cmd([
      "SET",
      `cadence:mkt:dlseen:${pluginId}:${ipHash}`,
      "1",
      "NX",
      "EX",
      windowSec,
    ]);
    return res === "OK";
  }

  async putPlugin(id: string, meta: StoredMarketplaceMeta, packageBase64: string): Promise<void> {
    await this.client.evalScript(
      MKT_PUT_PLUGIN_SCRIPT,
      [mktMetaKey(id), mktPkgKey(id), MKT_INDEX_KEY],
      [JSON.stringify(meta), packageBase64, id],
    );
  }

  async deletePlugin(id: string): Promise<boolean> {
    const res = await this.client.evalScript(
      MKT_DELETE_PLUGIN_SCRIPT,
      [mktMetaKey(id), mktPkgKey(id), mktDlKey(id), MKT_INDEX_KEY],
      [id],
    );
    return Number(res) === 1;
  }

  async setIndexOrder(ids: string[]): Promise<void> {
    const current = new Set(await this.listIds());
    const ordered: string[] = [];
    const seen = new Set<string>();
    for (const id of ids) {
      if (current.has(id) && !seen.has(id)) {
        ordered.push(id);
        seen.add(id);
      }
    }
    for (const id of current) {
      if (!seen.has(id)) ordered.push(id);
    }
    await this.client.cmd(["SET", MKT_INDEX_KEY, JSON.stringify(ordered)]);
  }

  async incrementRateLimit(key: string, windowSec: number): Promise<number> {
    return this.client.incrementRateLimit(`cadence:mkt:rl:${key}`, windowSec);
  }

  async getRateLimitCount(key: string): Promise<number> {
    return this.client.getRateLimitCount(`cadence:mkt:rl:${key}`);
  }

  async clearRateLimit(key: string): Promise<void> {
    await this.client.clearRateLimit(`cadence:mkt:rl:${key}`);
  }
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
  const { storage = null, adminToken, rateLimitDisabled = false } = opts;
  const isStorageConfigured = (opts.storageConfigured ?? true) && Boolean(storage);
  const trimmedAdmin = adminToken.trim();
  const allowedOriginsSet = buildAllowedOriginSet(opts.allowedOrigins, DEFAULT_MARKETPLACE_ALLOWED_ORIGINS);
  const pinnedOrigin = (opts.publicOrigin || DEFAULT_PUBLIC_ORIGIN).replace(/\/+$/, "");

  const rateLimiter = createRateLimiter({ storage, disabled: rateLimitDisabled });
  const localDownloadClaims = new Map<string, number>();

  const checkRate = (key: string, limit: number, windowSec = 60): Promise<boolean> =>
    rateLimiter.checkRate(key, limit, windowSec);

  const claimDownload = async (pluginId: string, ip: string): Promise<boolean> => {
    const ipHash = (await sha256Hex(ip)).slice(0, 24);
    if (storage?.claimDownloadMetric) {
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

  const isAdminLocked = async (ip: string): Promise<boolean> =>
    (await rateLimiter.getCount(`admin-lock:${ip}`)) >= ADMIN_LOCKOUT_MAX_FAILURES;

  const recordAdminFailure = async (ip: string): Promise<void> => {
    await rateLimiter.increment(`admin-lock:${ip}`, ADMIN_LOCKOUT_WINDOW_SEC);
  };

  const clearAdminFailures = async (ip: string): Promise<void> => {
    await rateLimiter.clear(`admin-lock:${ip}`);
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
      if (!isStorageConfigured || !storage) {
        return jsonRes(
          {
            error: "Cadence Plugin Marketplace database is temporarily unavailable.",
            code: "STORAGE_NOT_CONFIGURED",
            storageConfigured: false,
          },
          503,
        );
      }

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
