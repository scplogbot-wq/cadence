// Zero-knowledge encrypted account sync API core (Web Standards Request/Response).
// Runs identically on Cloudflare Workers, Vercel Functions, and Node 22+.

export interface KdfParams {
  alg: "argon2id";
  m: number;
  t: number;
  p: number;
}

export interface EncryptedVaultBlob {
  nonceB64: string;
  ciphertextB64: string;
  contentHash: string;
}

export interface StoredAccount {
  accountId: string;
  username: string;
  kdfSaltB64: string;
  kdfParams: KdfParams;
  serverSaltB64: string;
  authHashB64: string;
  authHashVer?: 1 | 2;
  sessionGeneration: number;
  revision: number;
  updatedAt: string;
  vault: EncryptedVaultBlob;
}

export interface StoredSession {
  accountId: string;
  username: string;
  generation: number;
  expiresAt: number;
}

export interface SyncStorage {
  getAccount(usernameNorm: string): Promise<StoredAccount | null>;
  createAccountIfAbsent(usernameNorm: string, record: StoredAccount): Promise<boolean>;
  updateAccount(
    usernameNorm: string,
    expectedRevision: number,
    next: StoredAccount,
  ): Promise<{ ok: true } | { ok: false; current: StoredAccount | null }>;
  deleteAccount(usernameNorm: string): Promise<void>;
  getSession(tokenHash: string): Promise<StoredSession | null>;
  putSession(tokenHash: string, session: StoredSession, ttlSec: number): Promise<void>;
  deleteSession(tokenHash: string): Promise<void>;
  incrementRateLimit?(key: string, windowSec: number): Promise<number>;
  getRateLimitCount?(key: string): Promise<number>;
  clearRateLimit?(key: string): Promise<void>;
}

export interface SyncHandlerOptions {
  storage: SyncStorage;
  pepper?: string;
  rateLimitDisabled?: boolean;
  allowedOrigins?: string[];
  requireStrongPepper?: boolean;
}

const DEFAULT_KDF: KdfParams = { alg: "argon2id", m: 49152, t: 3, p: 1 };
const PBKDF2_ITERS = 100_000; // Cloudflare Workers WebCrypto maximum
const SESSION_TTL_SEC = 30 * 24 * 60 * 60;
const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MiB hard cap
const USERNAME_RE = /^[a-z0-9_.-]{3,32}$/;
const LOCKOUT_MAX_FAILURES = 8;
const LOCKOUT_WINDOW_SEC = 15 * 60;

export const DEFAULT_SYNC_ALLOWED_ORIGINS = [
  "https://cadence-self-omega.vercel.app",
  "http://tauri.localhost",
  "https://tauri.localhost",
  "tauri://localhost",
];

const te = new TextEncoder();
const td = new TextDecoder();
const B64_CHARS_RE = /^[A-Za-z0-9+/_-]+={0,2}$/;
const hmacKeyCache = new Map<string, Promise<CryptoKey>>();

function getCachedHmacKey(material: string): Promise<CryptoKey> {
  const existing = hmacKeyCache.get(material);
  if (existing) return existing;
  if (hmacKeyCache.size >= 16) hmacKeyCache.clear();
  const pending = crypto.subtle
    .importKey("raw", te.encode(material), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
    .catch((err) => {
      hmacKeyCache.delete(material);
      throw err;
    });
  hmacKeyCache.set(material, pending);
  return pending;
}

function toB64Url(bytes: Uint8Array): string {
  const CHUNK = 4096;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += CHUNK) {
    parts.push(String.fromCharCode(...bytes.subarray(i, Math.min(i + CHUNK, bytes.length))));
  }
  return btoa(parts.join("")).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function decodedB64Length(raw: string): number | null {
  const s = raw.trim();
  if (!s || !B64_CHARS_RE.test(s)) return null;
  let pad = 0;
  if (s.endsWith("==")) pad = 2;
  else if (s.endsWith("=")) pad = 1;
  if (pad > 0 && s.length % 4 !== 0) return null;
  const dataLen = s.length - pad;
  if (dataLen % 4 === 1) return null;
  return Math.floor((dataLen * 3) / 4);
}

function fromB64(raw: string): Uint8Array | null {
  try {
    const norm = raw.trim().replace(/-/g, "+").replace(/_/g, "/");
    const pad = norm.length % 4 === 0 ? "" : "=".repeat(4 - (norm.length % 4));
    const bin = atob(norm + pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function randomBytes(len: number): Uint8Array {
  const buf = new Uint8Array(len);
  crypto.getRandomValues(buf);
  return buf;
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function sha256Hex(input: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", te.encode(input)));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function hashAuthSecretV1(secretBytes: Uint8Array, salt: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", secretBytes as BufferSource, "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: salt as BufferSource, iterations: PBKDF2_ITERS },
    key,
    256,
  );
  return new Uint8Array(bits);
}

async function hashAuthSecretV2(pepper: string, secretBytes: Uint8Array, salt: Uint8Array): Promise<Uint8Array> {
  const hmacKey = await getCachedHmacKey(`cadence:auth:v2:${pepper}`);
  const peppered = new Uint8Array(await crypto.subtle.sign("HMAC", hmacKey, secretBytes as BufferSource));
  return hashAuthSecretV1(peppered, salt);
}

async function verifyAccountAuthSecret(
  account: StoredAccount,
  pepper: string,
  authSecret: Uint8Array,
): Promise<{ valid: boolean; needsUpgrade: boolean }> {
  const serverSalt = fromB64(account.serverSaltB64);
  const expected = fromB64(account.authHashB64);
  if (!serverSalt || !expected) return { valid: false, needsUpgrade: false };
  if (account.authHashVer === 2) {
    const actual = await hashAuthSecretV2(pepper, authSecret, serverSalt);
    return { valid: timingSafeEqual(actual, expected), needsUpgrade: false };
  }
  const actualV1 = await hashAuthSecretV1(authSecret, serverSalt);
  const ok = timingSafeEqual(actualV1, expected);
  return { valid: ok, needsUpgrade: ok };
}

async function syntheticSaltFor(pepper: string, usernameNorm: string): Promise<string> {
  const key = await getCachedHmacKey(pepper || "cadence-sync-pepper-v1");
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, te.encode(`salt:${usernameNorm}`)));
  return toB64Url(sig.slice(0, 16));
}

function normalizeUsername(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const norm = raw.trim().toLowerCase();
  return USERNAME_RE.test(norm) ? norm : null;
}

function validateKdfParams(raw: unknown): KdfParams | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  if (o.alg !== "argon2id") return null;
  const m = Number(o.m);
  const t = Number(o.t);
  const p = Number(o.p);
  if (!Number.isInteger(m) || m < 16384 || m > 262144) return null;
  if (!Number.isInteger(t) || t < 1 || t > 10) return null;
  if (!Number.isInteger(p) || p < 1 || p > 4) return null;
  return { alg: "argon2id", m, t, p };
}

function validateVaultBlob(raw: unknown): EncryptedVaultBlob | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.nonceB64 !== "string" || typeof o.ciphertextB64 !== "string" || typeof o.contentHash !== "string") {
    return null;
  }
  const nonceLen = decodedB64Length(o.nonceB64);
  if (nonceLen !== 12) return null;
  const ctLen = decodedB64Length(o.ciphertextB64);
  if (ctLen === null || ctLen < 16 || ctLen > MAX_BODY_BYTES) return null;
  const hash = o.contentHash.trim();
  if (hash.length < 16 || hash.length > 128) return null;
  return { nonceB64: o.nonceB64.trim(), ciphertextB64: o.ciphertextB64.trim(), contentHash: hash };
}

function extractClientIp(req: Request): string {
  const cfIp = req.headers.get("cf-connecting-ip")?.trim();
  if (cfIp) return cfIp;
  const vercelIp = req.headers.get("x-vercel-forwarded-for")?.split(",")[0]?.trim();
  if (vercelIp) return vercelIp;
  const realIp = req.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;
  const xff = req.headers.get("x-forwarded-for");
  if (xff) {
    const parts = xff
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length > 0) return parts[parts.length - 1];
  }
  return "local";
}

function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, "").toLowerCase();
}

export function buildSyncSecurityHeaders(
  reqOrigin: string | null,
  allowedOriginsSet: Set<string>,
  extra?: Record<string, string>,
): Headers {
  const h = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
    Vary: "Origin",
  });
  if (reqOrigin) {
    const norm = normalizeOrigin(reqOrigin);
    if (allowedOriginsSet.has(norm)) {
      h.set("Access-Control-Allow-Origin", reqOrigin.trim());
      h.set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
      h.set("Access-Control-Allow-Headers", "Authorization, Content-Type, If-None-Match");
      h.set("Access-Control-Expose-Headers", "ETag");
    }
  }
  if (extra) {
    for (const [k, v] of Object.entries(extra)) h.set(k, v);
  }
  return h;
}

export class MemorySyncStorage implements SyncStorage {
  private accounts = new Map<string, StoredAccount>();
  private sessions = new Map<string, StoredSession>();
  private rateBuckets = new Map<string, { count: number; resetAt: number }>();

  async getAccount(usernameNorm: string): Promise<StoredAccount | null> {
    const rec = this.accounts.get(usernameNorm);
    return rec ? structuredClone(rec) : null;
  }

  async createAccountIfAbsent(usernameNorm: string, record: StoredAccount): Promise<boolean> {
    if (this.accounts.has(usernameNorm)) return false;
    this.accounts.set(usernameNorm, structuredClone(record));
    return true;
  }

  async updateAccount(
    usernameNorm: string,
    expectedRevision: number,
    next: StoredAccount,
  ): Promise<{ ok: true } | { ok: false; current: StoredAccount | null }> {
    const existing = this.accounts.get(usernameNorm) ?? null;
    if (!existing || existing.revision !== expectedRevision) {
      return { ok: false, current: existing ? structuredClone(existing) : null };
    }
    this.accounts.set(usernameNorm, structuredClone(next));
    return { ok: true };
  }

  async deleteAccount(usernameNorm: string): Promise<void> {
    this.accounts.delete(usernameNorm);
  }

  async getSession(tokenHash: string): Promise<StoredSession | null> {
    const s = this.sessions.get(tokenHash);
    if (!s) return null;
    if (Date.now() > s.expiresAt) {
      this.sessions.delete(tokenHash);
      return null;
    }
    return structuredClone(s);
  }

  async putSession(tokenHash: string, session: StoredSession): Promise<void> {
    this.sessions.set(tokenHash, structuredClone(session));
  }

  async deleteSession(tokenHash: string): Promise<void> {
    this.sessions.delete(tokenHash);
  }

  async incrementRateLimit(key: string, windowSec: number): Promise<number> {
    const now = Date.now();
    if (this.rateBuckets.size > 4096) {
      for (const [k, v] of this.rateBuckets) {
        if (v.resetAt <= now) this.rateBuckets.delete(k);
      }
    }
    const cur = this.rateBuckets.get(key);
    if (!cur || cur.resetAt <= now) {
      this.rateBuckets.set(key, { count: 1, resetAt: now + windowSec * 1000 });
      return 1;
    }
    cur.count += 1;
    return cur.count;
  }

  async getRateLimitCount(key: string): Promise<number> {
    const cur = this.rateBuckets.get(key);
    if (!cur || cur.resetAt <= Date.now()) {
      this.rateBuckets.delete(key);
      return 0;
    }
    return cur.count;
  }

  async clearRateLimit(key: string): Promise<void> {
    this.rateBuckets.delete(key);
  }

  exportSnapshot(): { accounts: Record<string, StoredAccount>; sessions: Record<string, StoredSession> } {
    return {
      accounts: Object.fromEntries(this.accounts.entries()),
      sessions: Object.fromEntries(this.sessions.entries()),
    };
  }

  importSnapshot(snap: { accounts?: Record<string, StoredAccount>; sessions?: Record<string, StoredSession> }): void {
    this.accounts.clear();
    this.sessions.clear();
    if (snap.accounts) {
      for (const [k, v] of Object.entries(snap.accounts)) this.accounts.set(k, v);
    }
    if (snap.sessions) {
      const now = Date.now();
      for (const [k, v] of Object.entries(snap.sessions)) {
        if (v.expiresAt > now) this.sessions.set(k, v);
      }
    }
  }
}

export function createSyncHandler(opts: SyncHandlerOptions): (req: Request) => Promise<Response> {
  const {
    storage,
    pepper = "cadence-sync-pepper-v1",
    rateLimitDisabled = false,
    requireStrongPepper = false,
  } = opts;
  const allowedOriginsSet = new Set(
    (opts.allowedOrigins && opts.allowedOrigins.length > 0 ? opts.allowedOrigins : DEFAULT_SYNC_ALLOWED_ORIGINS).map(
      normalizeOrigin,
    ),
  );
  const localBuckets = new Map<string, { count: number; resetAt: number }>();

  const localIncrement = (key: string, windowSec: number): number => {
    const now = Date.now();
    if (localBuckets.size > 4096) {
      for (const [k, v] of localBuckets) {
        if (v.resetAt <= now) localBuckets.delete(k);
      }
    }
    const cur = localBuckets.get(key);
    if (!cur || cur.resetAt <= now) {
      localBuckets.set(key, { count: 1, resetAt: now + windowSec * 1000 });
      return 1;
    }
    cur.count += 1;
    return cur.count;
  };

  const localCount = (key: string): number => {
    const cur = localBuckets.get(key);
    if (!cur || cur.resetAt <= Date.now()) {
      localBuckets.delete(key);
      return 0;
    }
    return cur.count;
  };

  const checkRate = async (key: string, limit: number, windowSec = 60): Promise<boolean> => {
    if (rateLimitDisabled) return true;
    try {
      const count = storage.incrementRateLimit
        ? await storage.incrementRateLimit(key, windowSec)
        : localIncrement(key, windowSec);
      return count <= limit;
    } catch {
      return localIncrement(key, windowSec) <= limit;
    }
  };

  const isAccountLocked = async (username: string): Promise<boolean> => {
    if (rateLimitDisabled) return false;
    const key = `lock:login:${username}`;
    try {
      const count = storage.getRateLimitCount ? await storage.getRateLimitCount(key) : localCount(key);
      return count >= LOCKOUT_MAX_FAILURES;
    } catch {
      return localCount(key) >= LOCKOUT_MAX_FAILURES;
    }
  };

  const recordLoginFailure = async (username: string): Promise<void> => {
    if (rateLimitDisabled) return;
    const key = `lock:login:${username}`;
    try {
      if (storage.incrementRateLimit) {
        await storage.incrementRateLimit(key, LOCKOUT_WINDOW_SEC);
      } else {
        localIncrement(key, LOCKOUT_WINDOW_SEC);
      }
    } catch {
      localIncrement(key, LOCKOUT_WINDOW_SEC);
    }
  };

  const clearLoginFailures = async (username: string): Promise<void> => {
    const key = `lock:login:${username}`;
    localBuckets.delete(key);
    if (storage.clearRateLimit) {
      try {
        await storage.clearRateLimit(key);
      } catch {
        // Ignore non-critical cleanup failure
      }
    }
  };

  const mintSession = async (account: StoredAccount): Promise<{ sessionToken: string; expiresAt: string }> => {
    const sessionToken = toB64Url(randomBytes(32));
    const tokenHash = await sha256Hex(sessionToken);
    const expiresAtMs = Date.now() + SESSION_TTL_SEC * 1000;
    await storage.putSession(
      tokenHash,
      {
        accountId: account.accountId,
        username: account.username,
        generation: account.sessionGeneration,
        expiresAt: expiresAtMs,
      },
      SESSION_TTL_SEC,
    );
    return { sessionToken, expiresAt: new Date(expiresAtMs).toISOString() };
  };

  return async (req: Request): Promise<Response> => {
    const reqOrigin = req.headers.get("origin");
    const headersFor = (extra?: Record<string, string>) =>
      buildSyncSecurityHeaders(reqOrigin, allowedOriginsSet, extra);
    const jsonResp = (status: number, body: unknown, extraHeaders?: Record<string, string>): Response =>
      new Response(JSON.stringify(body), { status, headers: headersFor(extraHeaders) });

    if (req.method === "OPTIONS") {
      if (reqOrigin && !allowedOriginsSet.has(normalizeOrigin(reqOrigin))) {
        return jsonResp(403, { error: "Origin not allowed" });
      }
      return new Response(null, { status: 204, headers: headersFor() });
    }

    const readJsonBody = async (): Promise<
      { ok: true; data: Record<string, unknown> } | { ok: false; resp: Response }
    > => {
      const cl = Number(req.headers.get("content-length") || "0");
      if (Number.isFinite(cl) && cl > MAX_BODY_BYTES) {
        return { ok: false, resp: jsonResp(413, { error: "Vault payload exceeds 2 MiB limit" }) };
      }
      let buf: Uint8Array;
      if (req.body && typeof req.body.getReader === "function") {
        const reader = req.body.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            total += value.byteLength;
            if (total > MAX_BODY_BYTES) {
              void reader.cancel().catch(() => {});
              return { ok: false, resp: jsonResp(413, { error: "Vault payload exceeds 2 MiB limit" }) };
            }
            chunks.push(value);
          }
        } finally {
          reader.releaseLock();
        }
        buf = new Uint8Array(total);
        let offset = 0;
        for (const c of chunks) {
          buf.set(c, offset);
          offset += c.byteLength;
        }
      } else {
        buf = new Uint8Array(await req.arrayBuffer());
        if (buf.byteLength > MAX_BODY_BYTES) {
          return { ok: false, resp: jsonResp(413, { error: "Vault payload exceeds 2 MiB limit" }) };
        }
      }
      try {
        const parsed = JSON.parse(td.decode(buf));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return { ok: false, resp: jsonResp(400, { error: "Invalid JSON object" }) };
        }
        return { ok: true, data: parsed as Record<string, unknown> };
      } catch {
        return { ok: false, resp: jsonResp(400, { error: "Malformed JSON body" }) };
      }
    };

    const authenticate = async (): Promise<
      { ok: true; account: StoredAccount; tokenHash: string } | { ok: false; resp: Response }
    > => {
      const auth = req.headers.get("authorization") || "";
      const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
      if (!token || token.length < 32 || token.length > 256) {
        return { ok: false, resp: jsonResp(401, { error: "Missing or invalid session token" }) };
      }
      const tokenHash = await sha256Hex(token);
      const session = await storage.getSession(tokenHash);
      if (!session || Date.now() > session.expiresAt) {
        if (session) await storage.deleteSession(tokenHash);
        return { ok: false, resp: jsonResp(401, { error: "Session expired" }) };
      }
      const account = await storage.getAccount(session.username);
      if (!account || account.accountId !== session.accountId || account.sessionGeneration !== session.generation) {
        await storage.deleteSession(tokenHash);
        return { ok: false, resp: jsonResp(401, { error: "Session invalidated" }) };
      }
      return { ok: true, account, tokenHash };
    };

    try {
      const url = new URL(req.url);
      const rawPath = url.pathname.replace(/\/+$/, "") || "/";
      const path = rawPath.startsWith("/api/sync") ? rawPath.slice("/api/sync".length) || "/" : rawPath;
      const ip = extractClientIp(req);

      if (req.method === "GET" && (path === "/v1/health" || path === "/health")) {
        return jsonResp(200, {
          ok: true,
          version: 1,
          zeroKnowledge: true,
          storageConfigured: true,
          pepperConfigured: !requireStrongPepper || pepper.trim().length >= 32,
        });
      }

      if (requireStrongPepper && pepper.trim().length < 32) {
        return jsonResp(503, {
          error: "Cadence Cloud Sync is temporarily unavailable (configuration pending).",
          code: "PEPPER_NOT_CONFIGURED",
        });
      }

      if (req.method === "POST" && path === "/v1/auth/params") {
        if (!(await checkRate(`params:${ip}`, 40, 60))) {
          return jsonResp(429, { error: "Too many requests; wait a moment" }, { "Retry-After": "60" });
        }
        const parsed = await readJsonBody();
        if (!parsed.ok) return parsed.resp;
        const username = normalizeUsername(parsed.data.username);
        if (!username) {
          return jsonResp(400, { error: "Username must be 3–32 characters (letters, numbers, . _ -)" });
        }
        const acc = await storage.getAccount(username);
        if (acc) {
          return jsonResp(200, { kdfSaltB64: acc.kdfSaltB64, kdfParams: acc.kdfParams });
        }
        const fakeSalt = await syntheticSaltFor(pepper, username);
        return jsonResp(200, { kdfSaltB64: fakeSalt, kdfParams: DEFAULT_KDF });
      }

      if (req.method === "POST" && path === "/v1/auth/register") {
        if (!(await checkRate(`reg:${ip}`, 15, 60))) {
          return jsonResp(429, { error: "Too many account requests; try again shortly" }, { "Retry-After": "60" });
        }
        const parsed = await readJsonBody();
        if (!parsed.ok) return parsed.resp;
        const username = normalizeUsername(parsed.data.username);
        if (!username) {
          return jsonResp(400, { error: "Username must be 3–32 characters (letters, numbers, . _ -)" });
        }
        const kdfParams = validateKdfParams(parsed.data.kdfParams);
        const kdfSalt = typeof parsed.data.kdfSaltB64 === "string" ? fromB64(parsed.data.kdfSaltB64) : null;
        const authSecret = typeof parsed.data.authSecretB64 === "string" ? fromB64(parsed.data.authSecretB64) : null;
        const initialVault = validateVaultBlob(parsed.data.initialVault);
        if (!kdfParams || !kdfSalt || kdfSalt.length !== 16 || !authSecret || authSecret.length !== 32 || !initialVault) {
          return jsonResp(400, { error: "Invalid encrypted registration envelope" });
        }

        const serverSalt = randomBytes(16);
        const authHash = await hashAuthSecretV2(pepper, authSecret, serverSalt);
        const nowIso = new Date().toISOString();
        const record: StoredAccount = {
          accountId: toB64Url(randomBytes(16)),
          username,
          kdfSaltB64: toB64Url(kdfSalt),
          kdfParams,
          serverSaltB64: toB64Url(serverSalt),
          authHashB64: toB64Url(authHash),
          authHashVer: 2,
          sessionGeneration: 1,
          revision: 1,
          updatedAt: nowIso,
          vault: initialVault,
        };
        const created = await storage.createAccountIfAbsent(username, record);
        if (!created) {
          return jsonResp(409, { error: "That username is already taken" });
        }
        const { sessionToken, expiresAt } = await mintSession(record);
        return jsonResp(
          201,
          {
            accountId: record.accountId,
            username: record.username,
            sessionToken,
            expiresAt,
            revision: record.revision,
            updatedAt: record.updatedAt,
          },
          { ETag: `"${record.revision}"` },
        );
      }

      if (req.method === "POST" && path === "/v1/auth/login") {
        if (!(await checkRate(`login-ip:${ip}`, 30, 60))) {
          return jsonResp(429, { error: "Too many sign-in attempts; wait a minute" }, { "Retry-After": "60" });
        }
        const parsed = await readJsonBody();
        if (!parsed.ok) return parsed.resp;
        const username = normalizeUsername(parsed.data.username);
        if (!(await checkRate(`login:${ip}:${username ?? ""}`, 20, 60))) {
          return jsonResp(429, { error: "Too many sign-in attempts; wait a minute" }, { "Retry-After": "60" });
        }
        if (username && (await isAccountLocked(username))) {
          return jsonResp(
            429,
            { error: "Account temporarily locked due to repeated failed sign-ins. Try again in 15 minutes." },
            { "Retry-After": String(LOCKOUT_WINDOW_SEC) },
          );
        }
        const authSecret = typeof parsed.data.authSecretB64 === "string" ? fromB64(parsed.data.authSecretB64) : null;
        if (!username || !authSecret || authSecret.length !== 32) {
          return jsonResp(401, { error: "Invalid username or password" });
        }
        const account = await storage.getAccount(username);
        if (!account) {
          await hashAuthSecretV2(pepper, authSecret, randomBytes(16));
          return jsonResp(401, { error: "Invalid username or password" });
        }
        const checked = await verifyAccountAuthSecret(account, pepper, authSecret);
        if (!checked.valid) {
          await recordLoginFailure(username);
          return jsonResp(401, { error: "Invalid username or password" });
        }
        await clearLoginFailures(username);
        if (checked.needsUpgrade) {
          // Transparently migrate legacy v1 verifier to HMAC-peppered v2 without incrementing vault revision
          const nextSalt = randomBytes(16);
          const nextHash = await hashAuthSecretV2(pepper, authSecret, nextSalt);
          try {
            await storage.updateAccount(account.username, account.revision, {
              ...account,
              serverSaltB64: toB64Url(nextSalt),
              authHashB64: toB64Url(nextHash),
              authHashVer: 2,
            });
          } catch {
            // Non-fatal: will retry on next sign-in
          }
        }
        const { sessionToken, expiresAt } = await mintSession(account);
        return jsonResp(
          200,
          {
            accountId: account.accountId,
            username: account.username,
            sessionToken,
            expiresAt,
            revision: account.revision,
            updatedAt: account.updatedAt,
            kdfSaltB64: account.kdfSaltB64,
            kdfParams: account.kdfParams,
            vault: account.vault,
          },
          { ETag: `"${account.revision}"` },
        );
      }

      if (req.method === "POST" && path === "/v1/auth/logout") {
        if (!(await checkRate(`logout:${ip}`, 30, 60))) {
          return jsonResp(429, { error: "Too many logout requests; try again shortly" }, { "Retry-After": "60" });
        }
        const auth = await authenticate();
        if (!auth.ok) return auth.resp;
        await storage.deleteSession(auth.tokenHash);
        return jsonResp(200, { ok: true });
      }

      if (req.method === "GET" && path === "/v1/vault") {
        if (!(await checkRate(`vault:${ip}`, 120, 60))) {
          return jsonResp(429, { error: "Sync rate limit reached" }, { "Retry-After": "60" });
        }
        const auth = await authenticate();
        if (!auth.ok) return auth.resp;
        const etag = `"${auth.account.revision}"`;
        const inm = (req.headers.get("if-none-match") || "").trim().replace(/^W\//i, "");
        if (inm === etag || inm === String(auth.account.revision)) {
          return new Response(null, { status: 304, headers: headersFor({ ETag: etag }) });
        }
        return jsonResp(
          200,
          {
            revision: auth.account.revision,
            updatedAt: auth.account.updatedAt,
            vault: auth.account.vault,
          },
          { ETag: etag },
        );
      }

      if (req.method === "PUT" && path === "/v1/vault") {
        if (!(await checkRate(`vault:${ip}`, 120, 60))) {
          return jsonResp(429, { error: "Sync rate limit reached" }, { "Retry-After": "60" });
        }
        const auth = await authenticate();
        if (!auth.ok) return auth.resp;
        const parsed = await readJsonBody();
        if (!parsed.ok) return parsed.resp;
        const baseRevision = Number(parsed.data.baseRevision);
        const vault = validateVaultBlob(parsed.data.vault);
        if (!Number.isInteger(baseRevision) || baseRevision < 0 || !vault) {
          return jsonResp(400, { error: "Invalid vault update envelope" });
        }

        const nextRev = baseRevision + 1;
        const nowIso = new Date().toISOString();
        const updated: StoredAccount = {
          ...auth.account,
          revision: nextRev,
          updatedAt: nowIso,
          vault,
        };
        const res = await storage.updateAccount(auth.account.username, baseRevision, updated);
        if (!res.ok) {
          if (!res.current) return jsonResp(404, { error: "Account not found" });
          return jsonResp(
            409,
            {
              error: "Revision conflict",
              revision: res.current.revision,
              updatedAt: res.current.updatedAt,
              vault: res.current.vault,
            },
            { ETag: `"${res.current.revision}"` },
          );
        }
        return jsonResp(200, { revision: nextRev, updatedAt: nowIso }, { ETag: `"${nextRev}"` });
      }

      if (req.method === "POST" && path === "/v1/auth/password") {
        if (!(await checkRate(`pw:${ip}`, 10, 60))) {
          return jsonResp(
            429,
            { error: "Too many password changes; try again later" },
            { "Retry-After": "60" },
          );
        }
        const auth = await authenticate();
        if (!auth.ok) return auth.resp;
        const parsed = await readJsonBody();
        if (!parsed.ok) return parsed.resp;
        const oldAuth = typeof parsed.data.oldAuthSecretB64 === "string" ? fromB64(parsed.data.oldAuthSecretB64) : null;
        const newAuth = typeof parsed.data.newAuthSecretB64 === "string" ? fromB64(parsed.data.newAuthSecretB64) : null;
        const newSalt = typeof parsed.data.newKdfSaltB64 === "string" ? fromB64(parsed.data.newKdfSaltB64) : null;
        const newKdf = validateKdfParams(parsed.data.newKdfParams);
        const vault = validateVaultBlob(parsed.data.vault);
        const baseRevision = Number(parsed.data.baseRevision);
        if (
          !oldAuth ||
          oldAuth.length !== 32 ||
          !newAuth ||
          newAuth.length !== 32 ||
          !newSalt ||
          newSalt.length !== 16 ||
          !newKdf ||
          !vault ||
          !Number.isInteger(baseRevision) ||
          baseRevision < 0
        ) {
          return jsonResp(400, { error: "Invalid password rotation request" });
        }
        const checkedOld = await verifyAccountAuthSecret(auth.account, pepper, oldAuth);
        if (!checkedOld.valid) {
          return jsonResp(401, { error: "Current password is incorrect" });
        }
        const nextServerSalt = randomBytes(16);
        const nextHash = await hashAuthSecretV2(pepper, newAuth, nextServerSalt);
        const nextRev = baseRevision + 1;
        const nowIso = new Date().toISOString();
        const updated: StoredAccount = {
          ...auth.account,
          kdfSaltB64: toB64Url(newSalt),
          kdfParams: newKdf,
          serverSaltB64: toB64Url(nextServerSalt),
          authHashB64: toB64Url(nextHash),
          authHashVer: 2,
          sessionGeneration: auth.account.sessionGeneration + 1,
          revision: nextRev,
          updatedAt: nowIso,
          vault,
        };
        const res = await storage.updateAccount(auth.account.username, baseRevision, updated);
        if (!res.ok) {
          return jsonResp(409, {
            error: "Sync latest changes before changing password",
            revision: res.current?.revision ?? 0,
            updatedAt: res.current?.updatedAt ?? nowIso,
            vault: res.current?.vault ?? null,
          });
        }
        await storage.deleteSession(auth.tokenHash);
        const { sessionToken, expiresAt } = await mintSession(updated);
        return jsonResp(200, { sessionToken, expiresAt, revision: nextRev, updatedAt: nowIso });
      }

      if (req.method === "DELETE" && path === "/v1/account") {
        if (!(await checkRate(`del-ip:${ip}`, 5, 600))) {
          return jsonResp(
            429,
            { error: "Too many account deletion attempts; please try again later" },
            { "Retry-After": "600" },
          );
        }
        const auth = await authenticate();
        if (!auth.ok) return auth.resp;
        if (!(await checkRate(`del:${auth.account.username}`, 5, 600))) {
          return jsonResp(
            429,
            { error: "Too many account deletion attempts; please try again later" },
            { "Retry-After": "600" },
          );
        }
        const parsed = await readJsonBody();
        if (!parsed.ok) return parsed.resp;
        const authSecret = typeof parsed.data.authSecretB64 === "string" ? fromB64(parsed.data.authSecretB64) : null;
        if (!authSecret || authSecret.length !== 32) {
          return jsonResp(401, { error: "Password verification required" });
        }
        const checked = await verifyAccountAuthSecret(auth.account, pepper, authSecret);
        if (!checked.valid) {
          return jsonResp(401, { error: "Incorrect password" });
        }
        await storage.deleteSession(auth.tokenHash);
        await storage.deleteAccount(auth.account.username);
        return jsonResp(200, { ok: true });
      }

      return jsonResp(404, { error: "Unknown sync endpoint" });
    } catch {
      return jsonResp(500, { error: "Internal sync service error" });
    }
  };
}
