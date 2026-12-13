import {
  buildSyncSecurityHeaders,
  createSyncHandler,
  DEFAULT_SYNC_ALLOWED_ORIGINS,
  StoredAccount,
  StoredSession,
  SyncStorage,
} from "./_core";

declare const process: { env: Record<string, string | undefined> };

export const config = { runtime: "edge" };

const UPSTASH_TIMEOUT_MS = 8000;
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
  return extra.length > 0 ? [...DEFAULT_SYNC_ALLOWED_ORIGINS, ...extra] : DEFAULT_SYNC_ALLOWED_ORIGINS;
}

class UpstashRestStorage implements SyncStorage {
  private baseUrl: string;
  private token: string;

  constructor(baseUrl: string, token: string) {
    const normalized = baseUrl.trim().replace(/\/+$/, "");
    if (!normalized.startsWith("https://")) {
      throw new Error("Sync KV URL must use HTTPS");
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

  async incrementRateLimit(key: string, windowSec: number): Promise<number> {
    const script = `
      local c = redis.call('INCR', KEYS[1])
      if c == 1 then
        redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))
      end
      return c
    `;
    const res = await this.cmd(["EVAL", script, 1, `cadence:sync:rl:${key}`, String(windowSec)]);
    const n = Number(res);
    return Number.isFinite(n) ? n : 1;
  }

  async getRateLimitCount(key: string): Promise<number> {
    const raw = await this.cmd(["GET", `cadence:sync:rl:${key}`]);
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  }

  async clearRateLimit(key: string): Promise<void> {
    await this.cmd(["DEL", `cadence:sync:rl:${key}`]);
  }
}

let cachedEdgeKey = "";
let cachedEdgeHandler: ((req: Request) => Promise<Response>) | null = null;

export default async function handler(req: Request): Promise<Response> {
  const incomingUrl = new URL(req.url);
  const routeParam = incomingUrl.searchParams.get("__route");
  let effectiveReq = req;
  if (routeParam) {
    incomingUrl.searchParams.delete("__route");
    incomingUrl.pathname = `/api/sync/${routeParam.replace(/^\/+/, "")}`;
    effectiveReq = new Request(incomingUrl.toString(), req);
  }

  const allowedOrigins = parseAllowedOrigins(process.env.ALLOWED_ORIGINS);
  const allowedSet = new Set(allowedOrigins.map((o) => o.trim().replace(/\/+$/, "").toLowerCase()));
  const reqOrigin = req.headers.get("origin");

  const url = (process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || "").trim();
  const token = (process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || "").trim();
  const envPepper = (process.env.SYNC_PEPPER || "").trim();
  const storageReady = Boolean(url.startsWith("https://") && token);
  const pepperReady = envPepper.length >= 32;

  const cleanPath = incomingUrl.pathname.replace(/^\/api\/sync/, "").replace(/\/+$/, "") || "/";
  if (req.method === "GET" && (cleanPath === "/v1/health" || cleanPath === "/health")) {
    return new Response(
      JSON.stringify({
        ok: true,
        version: 1,
        zeroKnowledge: true,
        storageConfigured: storageReady,
        pepperConfigured: pepperReady,
      }),
      {
        status: 200,
        headers: buildSyncSecurityHeaders(reqOrigin, allowedSet),
      },
    );
  }

  if (!storageReady) {
    return new Response(
      JSON.stringify({
        error: "Cadence Cloud Sync is temporarily unavailable (storage setup pending).",
        code: "STORAGE_NOT_CONFIGURED",
      }),
      {
        status: 503,
        headers: buildSyncSecurityHeaders(reqOrigin, allowedSet),
      },
    );
  }

  if (!pepperReady) {
    return new Response(
      JSON.stringify({
        error: "Cadence Cloud Sync is temporarily unavailable (security configuration pending).",
        code: "PEPPER_NOT_CONFIGURED",
      }),
      {
        status: 503,
        headers: buildSyncSecurityHeaders(reqOrigin, allowedSet),
      },
    );
  }

  const cacheKey = await digestHex(`${url}|${token}|${envPepper}|${allowedOrigins.join(",")}`);
  if (!cachedEdgeHandler || cachedEdgeKey !== cacheKey) {
    cachedEdgeKey = cacheKey;
    cachedEdgeHandler = createSyncHandler({
      storage: new UpstashRestStorage(url, token),
      pepper: envPepper,
      allowedOrigins,
      requireStrongPepper: true,
    });
  }
  return cachedEdgeHandler(effectiveReq);
}
