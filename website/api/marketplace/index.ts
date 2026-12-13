import {
  createMarketplaceHandler,
  MarketplaceStorage,
  StoredMarketplaceMeta,
} from "./_core";

declare const process: { env: Record<string, string | undefined> };

export const config = { runtime: "edge" };

const INDEX_KEY = "cadence:mkt:index";
const metaKey = (id: string) => `cadence:mkt:meta:${id}`;
const pkgKey = (id: string) => `cadence:mkt:pkg:${id}`;
const dlKey = (id: string) => `cadence:mkt:downloads:${id}`;

function safeJsonParse<T>(raw: unknown): T | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

class UpstashMarketplaceStorage implements MarketplaceStorage {
  private baseUrl: string;
  private token: string;

  constructor(baseUrl: string, token: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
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

  async putPlugin(id: string, meta: StoredMarketplaceMeta, packageBase64: string): Promise<void> {
    await Promise.all([
      this.cmd(["SET", metaKey(id), JSON.stringify(meta)]),
      this.cmd(["SET", pkgKey(id), packageBase64]),
    ]);
    const currentIds = await this.listIds();
    if (!currentIds.includes(id)) {
      currentIds.push(id);
      await this.cmd(["SET", INDEX_KEY, JSON.stringify(currentIds)]);
    }
  }

  async deletePlugin(id: string): Promise<boolean> {
    const currentIds = await this.listIds();
    const existed = currentIds.includes(id) || (await this.getMeta(id)) !== null;
    if (!existed) return false;
    const nextIds = currentIds.filter((x) => x !== id);
    await Promise.all([
      this.cmd(["DEL", metaKey(id), pkgKey(id), dlKey(id)]),
      this.cmd(["SET", INDEX_KEY, JSON.stringify(nextIds)]),
    ]);
    return true;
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

  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || "";
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || "";
  const adminToken = (process.env.MARKETPLACE_ADMIN_TOKEN || "").trim();

  if (!url || !token) {
    return new Response(
      JSON.stringify({
        error: "Cadence Plugin Marketplace database is temporarily unavailable.",
        code: "STORAGE_NOT_CONFIGURED",
        storageConfigured: false,
      }),
      {
        status: 503,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          "Access-Control-Allow-Origin": "*",
        },
      },
    );
  }

  const cacheKey = `${url}|${token}|${adminToken.length}`;
  if (!cachedHandler || cachedKey !== cacheKey) {
    cachedKey = cacheKey;
    cachedHandler = createMarketplaceHandler({
      storage: new UpstashMarketplaceStorage(url, token),
      adminToken,
    });
  }
  return cachedHandler(effectiveReq);
}
