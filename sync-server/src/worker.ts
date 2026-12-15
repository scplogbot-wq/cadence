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
