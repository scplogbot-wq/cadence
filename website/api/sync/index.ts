import { createSyncHandler, StoredAccount, StoredSession, SyncStorage } from "./_core";

declare const process: { env: Record<string, string | undefined> };

export const config = { runtime: "edge" };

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
    return typeof raw === "string" ? (JSON.parse(raw) as StoredAccount) : null;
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
    const current = Array.isArray(res) && res[1] ? (JSON.parse(res[1]) as StoredAccount) : null;
    return { ok: false, current };
  }

  async deleteAccount(usernameNorm: string): Promise<void> {
    await this.cmd(["DEL", `cadence:acc:${usernameNorm}`]);
  }

  async getSession(tokenHash: string): Promise<StoredSession | null> {
    const raw = await this.cmd(["GET", `cadence:sess:${tokenHash}`]);
    return typeof raw === "string" ? (JSON.parse(raw) as StoredSession) : null;
  }

  async putSession(tokenHash: string, session: StoredSession, ttlSec: number): Promise<void> {
    await this.cmd(["SET", `cadence:sess:${tokenHash}`, JSON.stringify(session), "EX", ttlSec]);
  }

  async deleteSession(tokenHash: string): Promise<void> {
    await this.cmd(["DEL", `cadence:sess:${tokenHash}`]);
  }
}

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
      { status: 200, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } },
    );
  }

  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || "";
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || "";
  if (!url || !token) {
    return new Response(
      JSON.stringify({ error: "Sync storage env vars (KV_REST_API_URL / KV_REST_API_TOKEN) not configured" }),
      { status: 503, headers: { "Content-Type": "application/json" } },
    );
  }
  const syncHandler = createSyncHandler({
    storage: new UpstashRestStorage(url, token),
    pepper: process.env.SYNC_PEPPER || "cadence-vercel-pepper-v1",
  });
  return syncHandler(effectiveReq);
}
