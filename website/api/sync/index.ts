import { createSyncHandler, StoredAccount, StoredSession, SyncStorage } from "./_core";

declare const process: { env: Record<string, string | undefined> };

export const config = { runtime: "edge" };

function safeJsonParse<T>(raw: unknown): T | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

class UpstashRestStorage implements SyncStorage {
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
    if (!res.ok) throw new Error(`Sync KV HTTP ${res.status}`);
    const body = (await res.json()) as { result?: unknown; error?: string };
    if (body.error) throw new Error(body.error);
    return body.result ?? null;
  }

  async getAccount(usernameNorm: string): Promise<StoredAccount | null> {
    const raw = await this.cmd(["GET", `cadence:acc:${usernameNorm}`]);
    return safeJsonParse<StoredAccount>(raw);
  }

  async createAccountIfAbsent(usernameNorm: string, record: StoredAccount): Promise<boolean> {
    const res = await this.cmd(["SET", `cadence:acc:${usernameNorm}`, JSON.stringify(record), "NX"]);
    return res === "OK";
  }

  async updateAccount(
    usernameNorm: string,
    expectedRevision: number,
    next: StoredAccount,
  ): Promise<{ ok: true } | { ok: false; current: StoredAccount | null }> {
    const script = `
      local cur = redis.call('GET', KEYS[1])
      if not cur then return {0, ''} end
      local ok, decoded = pcall(cjson.decode, cur)
      if not ok or tonumber(decoded.revision) ~= tonumber(ARGV[1]) then
        return {0, cur}
      end
      redis.call('SET', KEYS[1], ARGV[2])
      return {1, ''}
    `;
    const res = (await this.cmd([
      "EVAL",
      script,
      1,
      `cadence:acc:${usernameNorm}`,
      String(expectedRevision),
      JSON.stringify(next),
    ])) as [number, string];
    if (Array.isArray(res) && Number(res[0]) === 1) return { ok: true };
    const current = Array.isArray(res) ? safeJsonParse<StoredAccount>(res[1]) : null;
    return { ok: false, current };
  }

  async deleteAccount(usernameNorm: string): Promise<void> {
    await this.cmd(["DEL", `cadence:acc:${usernameNorm}`]);
  }

  async getSession(tokenHash: string): Promise<StoredSession | null> {
    const raw = await this.cmd(["GET", `cadence:sess:${tokenHash}`]);
    return safeJsonParse<StoredSession>(raw);
  }

  async putSession(tokenHash: string, session: StoredSession, ttlSec: number): Promise<void> {
    await this.cmd(["SET", `cadence:sess:${tokenHash}`, JSON.stringify(session), "EX", ttlSec]);
  }

  async deleteSession(tokenHash: string): Promise<void> {
    await this.cmd(["DEL", `cadence:sess:${tokenHash}`]);
  }
}

let cachedEdgeKey = "";
let cachedEdgeHandler: ((req: Request) => Promise<Response>) | null = null;
let warnedDefaultPepper = false;

export default async function handler(req: Request): Promise<Response> {
  const incomingUrl = new URL(req.url);
  const routeParam = incomingUrl.searchParams.get("__route");
  let effectiveReq = req;
  if (routeParam) {
    incomingUrl.searchParams.delete("__route");
    incomingUrl.pathname = `/api/sync/${routeParam.replace(/^\/+/, "")}`;
    effectiveReq = new Request(incomingUrl.toString(), req);
  }

  // Allow /v1/health even before KV env vars are configured so deployments self-check cleanly
  const cleanPath = incomingUrl.pathname.replace(/^\/api\/sync/, "").replace(/\/+$/, "") || "/";
  if (req.method === "GET" && (cleanPath === "/v1/health" || cleanPath === "/health")) {
    const configured = Boolean(
      (process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL) &&
        (process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN),
    );
    return new Response(
      JSON.stringify({ ok: true, version: 1, zeroKnowledge: true, storageConfigured: configured }),
      {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          "Access-Control-Allow-Origin": "*",
        },
      },
    );
  }

  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || "";
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || "";
  if (!url || !token) {
    return new Response(
      JSON.stringify({
        error: "Cadence Cloud Sync is temporarily unavailable (storage setup pending).",
        code: "STORAGE_NOT_CONFIGURED",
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
  const envPepper = (process.env.SYNC_PEPPER || "").trim();
  if (!envPepper && !warnedDefaultPepper) {
    warnedDefaultPepper = true;
    console.warn("[cadence-sync] SYNC_PEPPER is unset; set a random 32-byte secret in Vercel project env vars.");
  }
  const pepper = envPepper || "cadence-vercel-pepper-v1";
  const cacheKey = `${url}|${token}|${pepper}`;
  if (!cachedEdgeHandler || cachedEdgeKey !== cacheKey) {
    cachedEdgeKey = cacheKey;
    cachedEdgeHandler = createSyncHandler({
      storage: new UpstashRestStorage(url, token),
      pepper,
    });
  }
  return cachedEdgeHandler(effectiveReq);
}
