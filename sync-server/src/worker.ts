import { createSyncHandler, StoredAccount, StoredSession, SyncStorage } from "./core.ts";

interface KvNamespaceLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface Env {
  CADENCE_SYNC: KvNamespaceLike;
  SYNC_PEPPER?: string;
}

class KvSyncStorage implements SyncStorage {
  private kv: KvNamespaceLike;
  constructor(kv: KvNamespaceLike) {
    this.kv = kv;
  }

  async getAccount(usernameNorm: string): Promise<StoredAccount | null> {
    const raw = await this.kv.get(`acc:${usernameNorm}`);
    return raw ? (JSON.parse(raw) as StoredAccount) : null;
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
    const raw = await this.kv.get(`sess:${tokenHash}`);
    return raw ? (JSON.parse(raw) as StoredSession) : null;
  }

  async putSession(tokenHash: string, session: StoredSession, ttlSec: number): Promise<void> {
    await this.kv.put(`sess:${tokenHash}`, JSON.stringify(session), { expirationTtl: ttlSec });
  }

  async deleteSession(tokenHash: string): Promise<void> {
    await this.kv.delete(`sess:${tokenHash}`);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const handler = createSyncHandler({
      storage: new KvSyncStorage(env.CADENCE_SYNC),
      pepper: env.SYNC_PEPPER || "cadence-cf-pepper-v1",
    });
    return handler(request);
  },
};
