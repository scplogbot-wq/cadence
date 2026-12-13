import {
  buildMarketplaceSecurityHeaders,
  createMarketplaceHandler,
  DEFAULT_MARKETPLACE_ALLOWED_ORIGINS,
  MarketplaceStorage,
  StoredMarketplaceMeta,
} from "./_core";

declare const process: { env: Record<string, string | undefined> };

export const config = { runtime: "edge" };

const INDEX_KEY = "cadence:mkt:index";
const UPSTASH_TIMEOUT_MS = 8000;
const metaKey = (id: string) => `cadence:mkt:meta:${id}`;
const pkgKey = (id: string) => `cadence:mkt:pkg:${id}`;
const dlKey = (id: string) => `cadence:mkt:downloads:${id}`;
const te = new TextEncoder();

function safeJsonParse<T>(raw: unknown): T | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

async function digestHex(input: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", te.encode(input)));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function parseAllowedOrigins(raw: string | undefined): string[] {
  const extra = (raw || "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return extra.length > 0
    ? [...DEFAULT_MARKETPLACE_ALLOWED_ORIGINS, ...extra]
    : DEFAULT_MARKETPLACE_ALLOWED_ORIGINS;
}

class UpstashMarketplaceStorage implements MarketplaceStorage {
  private baseUrl: string;
  private token: string;

  constructor(baseUrl: string, token: string) {
    const normalized = baseUrl.trim().replace(/\/+$/, "");
    if (!normalized.startsWith("https://")) {
      throw new Error("Marketplace KV URL must use HTTPS");
    }
    this.baseUrl = normalized;
    this.token = token;
  }

  private async cmd(args: Array<string | number>): Promise<unknown> {
    const res = await fetch(this.baseUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(UPSTASH_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`Marketplace KV HTTP ${res.status}`);
    const body = (await res.json()) as { result?: unknown; error?: string };
    if (body.error) throw new Error(body.error);
    return body.result ?? null;
  }

  async listIds(): Promise<string[]> {
    const raw = await this.cmd(["GET", INDEX_KEY]);
    const parsed = safeJsonParse<unknown>(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === "string" && v.length > 0);
  }

  async getMeta(id: string): Promise<StoredMarketplaceMeta | null> {
    const raw = await this.cmd(["GET", metaKey(id)]);
    return safeJsonParse<StoredMarketplaceMeta>(raw);
  }

  async getMetas(ids: string[]): Promise<Array<StoredMarketplaceMeta | null>> {
    if (ids.length === 0) return [];
    const res = await this.cmd(["MGET", ...ids.map(metaKey)]);
    if (!Array.isArray(res)) return ids.map(() => null);
    return res.map((raw) => safeJsonParse<StoredMarketplaceMeta>(raw));
  }

  async getDownloads(ids: string[]): Promise<number[]> {
    if (ids.length === 0) return [];
    const res = await this.cmd(["MGET", ...ids.map(dlKey)]);
    if (!Array.isArray(res)) return ids.map(() => 0);
    return res.map((raw) => {
      const n = Number(raw);
      return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
    });
  }

  async getPackageBase64(id: string): Promise<string | null> {
    const raw = await this.cmd(["GET", pkgKey(id)]);
    return typeof raw === "string" && raw.length > 0 ? raw : null;
  }

  async incrementDownloads(id: string): Promise<number> {
    const res = await this.cmd(["INCR", dlKey(id)]);
    const n = Number(res);
    return Number.isFinite(n) ? n : 0;
  }

  async claimDownloadMetric(pluginId: string, ipHash: string, windowSec: number): Promise<boolean> {
    const res = await this.cmd([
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
    const script = `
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
    await this.cmd([
      "EVAL",
      script,
      3,
      metaKey(id),
      pkgKey(id),
      INDEX_KEY,
      JSON.stringify(meta),
      packageBase64,
      id,
    ]);
  }

  async deletePlugin(id: string): Promise<boolean> {
    const script = `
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
    const res = await this.cmd(["EVAL", script, 4, metaKey(id), pkgKey(id), dlKey(id), INDEX_KEY, id]);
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
    await this.cmd(["SET", INDEX_KEY, JSON.stringify(ordered)]);
  }

  async incrementRateLimit(key: string, windowSec: number): Promise<number> {
    const script = `
      local c = redis.call('INCR', KEYS[1])
      if c == 1 then
        redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))
      end
      return c
    `;
    const res = await this.cmd(["EVAL", script, 1, `cadence:mkt:rl:${key}`, String(windowSec)]);
    const n = Number(res);
    return Number.isFinite(n) ? n : 1;
  }

  async getRateLimitCount(key: string): Promise<number> {
    const raw = await this.cmd(["GET", `cadence:mkt:rl:${key}`]);
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  }

  async clearRateLimit(key: string): Promise<void> {
    await this.cmd(["DEL", `cadence:mkt:rl:${key}`]);
  }
}

let cachedKey = "";
let cachedHandler: ((req: Request) => Promise<Response>) | null = null;

export default async function handler(req: Request): Promise<Response> {
  const incomingUrl = new URL(req.url);
  const routeParam = incomingUrl.searchParams.get("__route");
  let effectiveReq = req;
  if (routeParam) {
    incomingUrl.searchParams.delete("__route");
    incomingUrl.pathname = `/api/marketplace/${routeParam.replace(/^\/+/, "")}`;
    effectiveReq = new Request(incomingUrl.toString(), req);
  }

  const allowedOrigins = parseAllowedOrigins(process.env.ALLOWED_ORIGINS);
  const allowedSet = new Set(allowedOrigins.map((o) => o.trim().replace(/\/+$/, "").toLowerCase()));
  const reqOrigin = req.headers.get("origin");
  const cleanPath = incomingUrl.pathname.replace(/^\/api\/marketplace/, "").replace(/\/+$/, "") || "/";
  const isAdminRoute = cleanPath === "/v1/admin" || cleanPath.startsWith("/v1/admin/");

  const url = (process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || "").trim();
  const token = (process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || "").trim();
  const adminToken = (process.env.MARKETPLACE_ADMIN_TOKEN || "").trim();
  const publicOrigin = (process.env.PUBLIC_ORIGIN || "https://cadence-self-omega.vercel.app").trim();

  if (!url.startsWith("https://") || !token) {
    return new Response(
      JSON.stringify({
        error: "Cadence Plugin Marketplace database is temporarily unavailable.",
        code: "STORAGE_NOT_CONFIGURED",
        storageConfigured: false,
      }),
      {
        status: 503,
        headers: buildMarketplaceSecurityHeaders(reqOrigin, allowedSet, !isAdminRoute, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        }),
      },
    );
  }

  const cacheKey = await digestHex(`${url}|${token}|${adminToken}|${publicOrigin}|${allowedOrigins.join(",")}`);
  if (!cachedHandler || cachedKey !== cacheKey) {
    cachedKey = cacheKey;
    cachedHandler = createMarketplaceHandler({
      storage: new UpstashMarketplaceStorage(url, token),
      adminToken,
      publicOrigin,
      allowedOrigins,
    });
  }
  return cachedHandler(effectiveReq);
}
