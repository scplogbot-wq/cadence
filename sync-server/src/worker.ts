import {
  buildSyncSecurityHeaders,
  createSyncHandler,
  DEFAULT_SYNC_ALLOWED_ORIGINS,
  StoredAccount,
  StoredSession,
  SyncStorage,
} from "./core.ts";

interface KvNamespaceLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface Env {
  CADENCE_SYNC: KvNamespaceLike;
  SYNC_PEPPER?: string;
  ALLOWED_ORIGINS?: string;
}

const te = new TextEncoder();

function safeJsonParse<T>(raw: string | null): T | null {
  if (!raw) return null;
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

class KvSyncStorage implements SyncStorage {
  private kv: KvNamespaceLike;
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

let cachedWorkerKey = "";
let cachedWorkerHandler: ((req: Request) => Promise<Response>) | null = null;
let cachedKvRef: KvNamespaceLike | null = null;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const allowedOrigins = parseAllowedOrigins(env.ALLOWED_ORIGINS);
    const allowedSet = new Set(allowedOrigins.map((o) => o.trim().replace(/\/+$/, "").toLowerCase()));
    const reqOrigin = request.headers.get("origin");
    const pepper = (env.SYNC_PEPPER || "").trim();

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    if (request.method === "GET" && (path === "/v1/health" || path === "/health")) {
      return new Response(
        JSON.stringify({
          ok: true,
          version: 1,
          zeroKnowledge: true,
          storageConfigured: Boolean(env.CADENCE_SYNC),
          pepperConfigured: pepper.length >= 32,
        }),
        { status: 200, headers: buildSyncSecurityHeaders(reqOrigin, allowedSet) },
      );
    }

    if (pepper.length < 32) {
      return new Response(
        JSON.stringify({
          error: "Cadence Cloud Sync is temporarily unavailable (security configuration pending).",
          code: "PEPPER_NOT_CONFIGURED",
        }),
        { status: 503, headers: buildSyncSecurityHeaders(reqOrigin, allowedSet) },
      );
    }

    const workerKey = await digestHex(`${pepper}|${allowedOrigins.join(",")}`);
    if (!cachedWorkerHandler || cachedKvRef !== env.CADENCE_SYNC || cachedWorkerKey !== workerKey) {
      cachedKvRef = env.CADENCE_SYNC;
      cachedWorkerKey = workerKey;
      cachedWorkerHandler = createSyncHandler({
        storage: new KvSyncStorage(env.CADENCE_SYNC),
        pepper,
        allowedOrigins,
        requireStrongPepper: true,
      });
    }
    return cachedWorkerHandler(request);
  },
};
