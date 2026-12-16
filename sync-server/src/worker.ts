import {
  createMemoizedEdgeHandler,
  digestHex,
  parseAllowedOrigins,
  safeJsonParse,
} from "../../website/api/_shared/edge.ts";
import {
  createSyncHandler,
  DEFAULT_SYNC_ALLOWED_ORIGINS,
  type StoredAccount,
  type StoredSession,
  type SyncStorage,
} from "../../website/api/sync/_core.ts";

export interface KvNamespaceLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface Env {
  CADENCE_SYNC?: KvNamespaceLike;
  SYNC_PEPPER?: string;
  ALLOWED_ORIGINS?: string;
}

/**
 * Cloudflare KV adapter for SyncStorage.
 *
 * Note: Cloudflare KV is eventually consistent and does not provide atomic
 * compare-and-swap primitives, so `createAccountIfAbsent` and `updateAccount`
 * perform best-effort read-then-write checks. Production Vercel deployments
 * use `UpstashSyncStorage` (Redis `SET NX` + Lua CAS) for strict atomicity.
 */
export class KvSyncStorage implements SyncStorage {
  private readonly kv: KvNamespaceLike;

  constructor(kv: KvNamespaceLike) {
    this.kv = kv;
  }

  async getAccount(usernameNorm: string): Promise<StoredAccount | null> {
    return safeJsonParse<StoredAccount>(await this.kv.get(`acc:${usernameNorm}`));
  }

  async createAccountIfAbsent(usernameNorm: string, record: StoredAccount): Promise<boolean> {
    const existing = await this.kv.get(`acc:${usernameNorm}`);
    if (existing !== null) return false;
    await this.kv.put(`acc:${usernameNorm}`, JSON.stringify(record));
    return true;
  }

  async updateAccount(
    usernameNorm: string,
    expectedRevision: number,
    next: StoredAccount,
  ): Promise<{ ok: true } | { ok: false; current: StoredAccount | null }> {
    const cur = await this.getAccount(usernameNorm);
    if (!cur || cur.revision !== expectedRevision) {
      return { ok: false, current: cur };
    }
    await this.kv.put(`acc:${usernameNorm}`, JSON.stringify(next));
    return { ok: true };
  }

  async deleteAccount(usernameNorm: string): Promise<void> {
    await this.kv.delete(`acc:${usernameNorm}`);
  }

  async getSession(tokenHash: string): Promise<StoredSession | null> {
    return safeJsonParse<StoredSession>(await this.kv.get(`sess:${tokenHash}`));
  }

  async putSession(tokenHash: string, session: StoredSession, ttlSec: number): Promise<void> {
    await this.kv.put(`sess:${tokenHash}`, JSON.stringify(session), { expirationTtl: ttlSec });
  }

  async deleteSession(tokenHash: string): Promise<void> {
    await this.kv.delete(`sess:${tokenHash}`);
  }

  async incrementRateLimit(key: string, windowSec: number): Promise<number> {
    const kvKey = `rl:${key}`;
    const now = Date.now();
    const raw = safeJsonParse<{ count: number; resetAt: number }>(await this.kv.get(kvKey));
    const next = !raw || now >= raw.resetAt
      ? { count: 1, resetAt: now + windowSec * 1000 }
      : { count: raw.count + 1, resetAt: raw.resetAt };
    const ttl = Math.max(60, Math.ceil((next.resetAt - now) / 1000));
    await this.kv.put(kvKey, JSON.stringify(next), { expirationTtl: ttl });
    return next.count;
  }

  async getRateLimitCount(key: string): Promise<number> {
    const raw = safeJsonParse<{ count: number; resetAt: number }>(await this.kv.get(`rl:${key}`));
    if (!raw || Date.now() >= raw.resetAt) return 0;
    return raw.count;
  }

  async clearRateLimit(key: string): Promise<void> {
    await this.kv.delete(`rl:${key}`);
  }
}

const getWorkerHandler = createMemoizedEdgeHandler(
  (_kv: KvNamespaceLike | undefined, pepper: string, allowedOrigins: string[]) =>
    digestHex(`${Boolean(_kv)}|${pepper}|${allowedOrigins.join(",")}`),
  (kv: KvNamespaceLike | undefined, pepper: string, allowedOrigins: string[]) =>
    createSyncHandler({
      storage: kv ? new KvSyncStorage(kv) : null,
      storageConfigured: Boolean(kv),
      pepper,
      allowedOrigins,
      requireStrongPepper: true,
      trustedProxy: "cloudflare",
    }),
  (kv) => kv,
);

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const allowedOrigins = parseAllowedOrigins(env.ALLOWED_ORIGINS, DEFAULT_SYNC_ALLOWED_ORIGINS);
    const pepper = (env.SYNC_PEPPER || "").trim();
    const handler = await getWorkerHandler(env.CADENCE_SYNC, pepper, allowedOrigins);
    return handler(request);
  },
};
