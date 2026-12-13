// Database-backed Official Plugin Marketplace API core (Web Standards Request/Response).
// Runs identically on Vercel Edge Functions and Node 22+ unit tests.

export interface MarketplaceManifest {
  schemaVersion: number;
  id: string;
  name: string;
  version: string;
  author: string;
  description: string;
  minAppVersion: string;
  official: boolean;
  category: string;
  license: string;
  homepage: string;
  entry?: string | null;
  sha256?: string | null;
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
}

export interface MarketplaceHandlerOptions {
  storage: MarketplaceStorage;
  adminToken: string;
  publicOrigin?: string;
}

const MAX_PACKAGE_BYTES = 5 * 1024 * 1024; // 5 MiB per .cadence-plugin zip
const MAX_PUBLISH_BODY_BYTES = 8 * 1024 * 1024;
const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{2,63}$/;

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
  "ui:embed-video",
  "audio:control",
  "audio:reactive",
]);

const te = new TextEncoder();

function corsHeaders(extra?: Record<string, string>): HeadersInit {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, HEAD, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, If-None-Match",
    "Access-Control-Expose-Headers": "ETag, X-Plugin-Sha256, Content-Disposition",
    ...extra,
  };
}

function jsonRes(body: unknown, status = 200, cacheControl = "no-store"): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: corsHeaders({
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": cacheControl,
    }),
  });
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const ab = te.encode(a);
  const bb = te.encode(b);
  if (ab.length === 0 || ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) diff |= ab[i] ^ bb[i];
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

async function sha256HexBytes(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function isValidPluginId(id: string): boolean {
  return PLUGIN_ID_RE.test(id) && !id.includes("..");
}

function validatePublishManifest(raw: unknown): { ok: true; manifest: MarketplaceManifest } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object") {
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
  const permissions = Array.isArray(m.permissions) ? m.permissions.map(String) : [];
  for (const perm of permissions) {
    if (!VALID_PERMISSIONS.has(perm)) {
      return { ok: false, error: `Unknown plugin permission: '${perm}'` };
    }
  }
  const allowedHosts = Array.isArray(m.allowedHosts) ? m.allowedHosts.map(String) : [];
  for (const host of allowedHosts) {
    const h = host.trim().toLowerCase();
    if (!h || h.includes("/") || h.includes(" ") || h === "*") {
      return { ok: false, error: `Invalid allowedHost: '${host}'` };
    }
  }

  return {
    ok: true,
    manifest: {
      schemaVersion: 1,
      id,
      name,
      version,
      author: typeof m.author === "string" && m.author.trim() ? m.author.trim() : "Cadence Official",
      description: typeof m.description === "string" ? m.description.trim() : "",
      minAppVersion: typeof m.minAppVersion === "string" && m.minAppVersion.trim() ? m.minAppVersion.trim() : "1.3.0",
      official: true,
      category: typeof m.category === "string" && m.category.trim() ? m.category.trim() : "apps",
      license: typeof m.license === "string" && m.license.trim() ? m.license.trim() : "MIT",
      homepage: typeof m.homepage === "string" ? m.homepage.trim() : "",
      entry: typeof m.entry === "string" && m.entry.trim() ? m.entry.trim() : null,
      sha256: null,
      permissions,
      allowedHosts,
      contributions:
        m.contributions && typeof m.contributions === "object"
          ? (m.contributions as Record<string, unknown>)
          : {},
      settingsSchema: Array.isArray(m.settingsSchema) ? m.settingsSchema : [],
    },
  };
}

function checkAdminAuth(req: Request, adminToken: string): Response | null {
  if (!adminToken.trim()) {
    return jsonRes({ error: "Marketplace admin publishing is not configured.", code: "ADMIN_NOT_CONFIGURED" }, 503);
  }
  const header = req.headers.get("authorization") || "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match || !timingSafeEqualStr(match[1].trim(), adminToken.trim())) {
    return jsonRes({ error: "Unauthorized marketplace admin token.", code: "UNAUTHORIZED" }, 401);
  }
  return null;
}

export function createMarketplaceHandler(opts: MarketplaceHandlerOptions) {
  const { storage, adminToken } = opts;

  return async function handleMarketplace(req: Request): Promise<Response> {
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    const url = new URL(req.url);
    const cleanPath = url.pathname.replace(/^\/api\/marketplace/, "").replace(/\/+$/, "") || "/";
    const origin = (opts.publicOrigin || url.origin).replace(/\/+$/, "");

    try {
      // GET /v1/health
      if (req.method === "GET" && (cleanPath === "/v1/health" || cleanPath === "/health")) {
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
        const [metas, downloads] = await Promise.all([
          storage.getMetas(ids),
          storage.getDownloads(ids),
        ]);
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
            downloadUrl: `${origin}/api/marketplace/v1/packages/${encodeURIComponent(meta.manifest.id)}`,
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
        const rawSeg = decodeURIComponent(cleanPath.slice("/v1/packages/".length));
        const pluginId = rawSeg.replace(/\.cadence-plugin$/i, "").trim();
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
            headers: corsHeaders({
              ETag: etag,
              "X-Plugin-Sha256": meta.sha256,
              "Cache-Control": "public, max-age=300",
            }),
          });
        }
        if (req.method === "HEAD") {
          return new Response(null, {
            status: 200,
            headers: corsHeaders({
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
        // Best-effort download counter increment
        try {
          await storage.incrementDownloads(pluginId);
        } catch {
          // Never fail a package download on a metric counter hiccup
        }
        return new Response(bytes as BodyInit, {
          status: 200,
          headers: corsHeaders({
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
        const authErr = checkAdminAuth(req, adminToken);
        if (authErr) return authErr;

        const rawText = await req.text();
        if (rawText.length > MAX_PUBLISH_BODY_BYTES) {
          return jsonRes({ error: "Publish payload exceeds size cap." }, 413);
        }
        let body: {
          manifest?: unknown;
          packageBase64?: unknown;
          featured?: unknown;
          tags?: unknown;
        };
        try {
          body = JSON.parse(rawText);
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
          return jsonRes({ error: "Invalid or oversized .cadence-plugin archive (max 5 MiB)." }, 400);
        }
        if (
          pkgBytes[0] !== 0x50 ||
          pkgBytes[1] !== 0x4b ||
          pkgBytes[2] !== 0x03 ||
          pkgBytes[3] !== 0x04
        ) {
          return jsonRes({ error: "Package payload must be a valid ZIP archive." }, 400);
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
          tags: Array.isArray(body.tags) ? body.tags.map(String).slice(0, 12) : [],
        };
        const cleanB64 = body.packageBase64.replace(/\s+/g, "");
        await storage.putPlugin(manifest.id, meta, cleanB64);

        return jsonRes({
          ok: true,
          id: manifest.id,
          version: manifest.version,
          sha256,
          packageSize: meta.packageSize,
          downloadUrl: `${origin}/api/marketplace/v1/packages/${encodeURIComponent(manifest.id)}`,
          updatedAt: nowIso,
        });
      }

      // POST /v1/admin/reorder
      if (req.method === "POST" && cleanPath === "/v1/admin/reorder") {
        const authErr = checkAdminAuth(req, adminToken);
        if (authErr) return authErr;
        let body: { ids?: unknown };
        try {
          body = await req.json();
        } catch {
          return jsonRes({ error: "Invalid JSON body." }, 400);
        }
        if (!Array.isArray(body.ids)) {
          return jsonRes({ error: "Expected { ids: string[] }." }, 400);
        }
        const validIds = body.ids.map(String).filter(isValidPluginId);
        await storage.setIndexOrder(validIds);
        return jsonRes({ ok: true, ids: validIds });
      }

      // DELETE /v1/admin/plugins/:pluginId
      if (req.method === "DELETE" && cleanPath.startsWith("/v1/admin/plugins/")) {
        const authErr = checkAdminAuth(req, adminToken);
        if (authErr) return authErr;
        const pluginId = decodeURIComponent(cleanPath.slice("/v1/admin/plugins/".length)).trim();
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
    } catch (err) {
      return jsonRes(
        {
          error: err instanceof Error ? err.message : "Marketplace internal error",
        },
        500,
      );
    }
  };
}
