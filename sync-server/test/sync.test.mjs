import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerEdgeTsHooks } from "../../scripts/register-edge-ts.mjs";

registerEdgeTsHooks();
const {
  createSyncHandler,
  MemorySyncStorage,
  UpstashSyncStorage,
} = await import("../../website/api/sync/_core.ts");
const { default: worker, KvSyncStorage } = await import("../src/worker.ts");
const { createFileBackedStorage, startSyncDevServer } = await import("../dev-server.mjs");

const b64u = (buf) => buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");

function makeVault(text) {
  return {
    nonceB64: b64u(crypto.randomBytes(12)),
    ciphertextB64: b64u(Buffer.concat([Buffer.from(text, "utf8"), crypto.randomBytes(16)])),
    contentHash: crypto.createHash("sha256").update(text).digest("hex"),
  };
}

test("zero-knowledge sync lifecycle: register, anti-enumeration, login, 304 ETag, 409 CAS, password rotate, delete", async () => {
  const srv = await startSyncDevServer({ port: 0, rateLimitDisabled: true });
  try {
    const base = srv.url;

    const health = await fetch(`${base}/v1/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.zeroKnowledge, true);

    // Anti-enumeration: unknown user still returns deterministic 200 salt
    const p1 = await fetch(`${base}/v1/auth/params`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "ghost_user" }),
    }).then((r) => r.json());
    const p2 = await fetch(`${base}/v1/auth/params`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "ghost_user" }),
    }).then((r) => r.json());
    assert.equal(p1.kdfSaltB64, p2.kdfSaltB64);

    // Register
    const salt = b64u(crypto.randomBytes(16));
    const authSecret = b64u(crypto.randomBytes(32));
    const v1 = makeVault("encrypted-v1");
    const regRes = await fetch(`${base}/v1/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: "Julio.Music",
        kdfSaltB64: salt,
        kdfParams: { alg: "argon2id", m: 32768, t: 3, p: 1 },
        authSecretB64: authSecret,
        initialVault: v1,
      }),
    });
    assert.equal(regRes.status, 201);
    const reg = await regRes.json();
    assert.equal(reg.username, "julio.music");
    assert.equal(reg.revision, 1);
    assert.ok(reg.sessionToken);

    // Duplicate registration rejected (case-insensitive)
    const dupRes = await fetch(`${base}/v1/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: "JULIO.MUSIC",
        kdfSaltB64: salt,
        kdfParams: { alg: "argon2id", m: 32768, t: 3, p: 1 },
        authSecretB64: authSecret,
        initialVault: v1,
      }),
    });
    assert.equal(dupRes.status, 409);

    // Wrong password rejected
    const badLogin = await fetch(`${base}/v1/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: "julio.music",
        authSecretB64: b64u(crypto.randomBytes(32)),
      }),
    });
    assert.equal(badLogin.status, 401);

    // Second client login succeeds and gets encrypted vault
    const loginRes = await fetch(`${base}/v1/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "julio.music", authSecretB64: authSecret }),
    });
    assert.equal(loginRes.status, 200);
    const login = await loginRes.json();
    assert.equal(login.vault.contentHash, v1.contentHash);
    const tokenA = reg.sessionToken;
    const tokenB = login.sessionToken;

    // GET /v1/vault with If-None-Match returns 304
    const notMod = await fetch(`${base}/v1/vault`, {
      headers: { Authorization: `Bearer ${tokenB}`, "If-None-Match": '"1"' },
    });
    assert.equal(notMod.status, 304);

    // Client A pushes rev 1 -> 2
    const v2 = makeVault("encrypted-v2-desktop");
    const putA = await fetch(`${base}/v1/vault`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${tokenA}`, "Content-Type": "application/json" },
      body: JSON.stringify({ baseRevision: 1, vault: v2 }),
    });
    assert.equal(putA.status, 200);
    assert.equal((await putA.json()).revision, 2);

    // Client B tries stale baseRevision 1 -> 409 with latest vault v2
    const v2b = makeVault("encrypted-v2-android-conflict");
    const putB = await fetch(`${base}/v1/vault`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${tokenB}`, "Content-Type": "application/json" },
      body: JSON.stringify({ baseRevision: 1, vault: v2b }),
    });
    assert.equal(putB.status, 409);
    const conflict = await putB.json();
    assert.equal(conflict.revision, 2);
    assert.equal(conflict.vault.contentHash, v2.contentHash);

    // Client B merges and pushes baseRevision 2 -> 3
    const v3 = makeVault("encrypted-v3-merged");
    const putB2 = await fetch(`${base}/v1/vault`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${tokenB}`, "Content-Type": "application/json" },
      body: JSON.stringify({ baseRevision: 2, vault: v3 }),
    });
    assert.equal(putB2.status, 200);
    assert.equal((await putB2.json()).revision, 3);

    // Rotate password -> invalidates old session tokenA
    const newSalt = b64u(crypto.randomBytes(16));
    const newAuthSecret = b64u(crypto.randomBytes(32));
    const v4 = makeVault("encrypted-v4-rekeyed");
    const pwRes = await fetch(`${base}/v1/auth/password`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenB}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        oldAuthSecretB64: authSecret,
        newAuthSecretB64: newAuthSecret,
        newKdfSaltB64: newSalt,
        newKdfParams: { alg: "argon2id", m: 32768, t: 3, p: 1 },
        baseRevision: 3,
        vault: v4,
      }),
    });
    assert.equal(pwRes.status, 200);
    const rotated = await pwRes.json();
    assert.equal(rotated.revision, 4);

    // Client A's old session is invalidated immediately
    const staleA = await fetch(`${base}/v1/vault`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    assert.equal(staleA.status, 401);

    // Delete account with new auth secret
    const delRes = await fetch(`${base}/v1/account`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${rotated.sessionToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ authSecretB64: newAuthSecret }),
    });
    assert.equal(delRes.status, 200);

    // Deleted session is gone
    const gone = await fetch(`${base}/v1/vault`, {
      headers: { Authorization: `Bearer ${rotated.sessionToken}` },
    });
    assert.equal(gone.status, 401);
  } finally {
    await srv.close();
  }
});

test("rate limiting, chunked body cap, and delete rate limit hold cleanly", async () => {
  const handle = createSyncHandler({ storage: new MemorySyncStorage(), pepper: "test-pep" });
  const big = "A".repeat(2 * 1024 * 1024 + 512);
  const res = await handle(
    new Request("https://sync.example/v1/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "oversized", blob: big }),
    }),
  );
  assert.equal(res.status, 413);

  // Chunked stream without Content-Length must also cap at 2 MiB with 413
  const chunk = new Uint8Array(512 * 1024).fill(65);
  const stream = new ReadableStream({
    start(controller) {
      for (let i = 0; i < 5; i++) controller.enqueue(chunk);
      controller.close();
    },
  });
  const streamedRes = await handle(
    new Request("https://sync.example/v1/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: stream,
      duplex: "half",
    }),
  );
  assert.equal(streamedRes.status, 413);

  // DELETE /v1/account enforces rate limit after 5 attempts per IP
  let lastStatus = 0;
  for (let i = 0; i < 6; i++) {
    const delRes = await handle(
      new Request("https://sync.example/v1/account", {
        method: "DELETE",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "198.51.100.42",
        },
        body: JSON.stringify({ authSecretB64: "invalid" }),
      }),
    );
    lastStatus = delRes.status;
  }
  assert.equal(lastStatus, 429);
});

test("security controls: strict CORS, security headers, account lockout, strong pepper gate, and v1->v2 hash migration", async () => {
  const storage = new MemorySyncStorage();
  const pepper = "0123456789abcdef0123456789abcdef-strong-pepper";
  const handle = createSyncHandler({ storage, pepper, requireStrongPepper: true });

  // Disallowed origin gets no ACAO and 403 on preflight
  const badOpt = await handle(
    new Request("https://sync.example/v1/health", {
      method: "OPTIONS",
      headers: { Origin: "https://evil.example" },
    }),
  );
  assert.equal(badOpt.status, 403);
  assert.equal(badOpt.headers.get("access-control-allow-origin"), null);

  // Allowed origin gets exact ACAO + security headers
  const goodRes = await handle(
    new Request("https://sync.example/v1/health", {
      headers: { Origin: "https://cadence-self-omega.vercel.app" },
    }),
  );
  assert.equal(goodRes.status, 200);
  assert.equal(goodRes.headers.get("access-control-allow-origin"), "https://cadence-self-omega.vercel.app");
  assert.equal(goodRes.headers.get("x-content-type-options"), "nosniff");
  assert.equal(goodRes.headers.get("x-frame-options"), "DENY");
  assert.ok((goodRes.headers.get("strict-transport-security") || "").includes("max-age="));

  // Weak pepper fails closed on auth routes
  const weakHandle = createSyncHandler({ storage: new MemorySyncStorage(), pepper: "short", requireStrongPepper: true });
  const weakRes = await weakHandle(
    new Request("https://sync.example/v1/auth/params", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "alice" }),
    }),
  );
  assert.equal(weakRes.status, 503);

  // Register account (stores authHashVer = 2)
  const salt = b64u(crypto.randomBytes(16));
  const authSecret = b64u(crypto.randomBytes(32));
  const regRes = await handle(
    new Request("https://sync.example/v1/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.10" },
      body: JSON.stringify({
        username: "sec_user",
        kdfSaltB64: salt,
        kdfParams: { alg: "argon2id", m: 49152, t: 3, p: 1 },
        authSecretB64: authSecret,
        initialVault: makeVault("sec-v1"),
      }),
    }),
  );
  assert.equal(regRes.status, 201);
  const storedAfterReg = await storage.getAccount("sec_user");
  assert.equal(storedAfterReg?.authHashVer, 2);

  // 8 failed sign-ins trigger account-level lockout across distinct IPs
  for (let i = 0; i < 8; i++) {
    const r = await handle(
      new Request("https://sync.example/v1/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": `198.51.100.${20 + i}` },
        body: JSON.stringify({ username: "sec_user", authSecretB64: b64u(crypto.randomBytes(32)) }),
      }),
    );
    assert.equal(r.status, 401);
  }
  const lockedRes = await handle(
    new Request("https://sync.example/v1/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.99" },
      body: JSON.stringify({ username: "sec_user", authSecretB64: authSecret }),
    }),
  );
  assert.equal(lockedRes.status, 429);
  assert.ok(lockedRes.headers.get("retry-after"));

  // Legacy v1 account record transparently upgrades to v2 on successful login
  const legacySecretBuf = crypto.randomBytes(32);
  const legacySalt = crypto.randomBytes(16);
  const legacyHash = crypto.pbkdf2Sync(legacySecretBuf, legacySalt, 100_000, 32, "sha256");
  await storage.createAccountIfAbsent("legacy_user", {
    accountId: "acc-legacy-1",
    username: "legacy_user",
    kdfSaltB64: salt,
    kdfParams: { alg: "argon2id", m: 32768, t: 3, p: 1 },
    serverSaltB64: b64u(legacySalt),
    authHashB64: b64u(legacyHash),
    sessionGeneration: 1,
    revision: 1,
    updatedAt: new Date().toISOString(),
    vault: makeVault("legacy-v1"),
  });
  const legLogin = await handle(
    new Request("https://sync.example/v1/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.77" },
      body: JSON.stringify({ username: "legacy_user", authSecretB64: b64u(legacySecretBuf) }),
    }),
  );
  assert.equal(legLogin.status, 200);
  const upgraded = await storage.getAccount("legacy_user");
  assert.equal(upgraded?.authHashVer, 2);
});

// ---------------------------------------------------------------------------
// Shared SyncStorage Contract Suite (Memory, FileBacked, Cloudflare KV, Upstash)
// ---------------------------------------------------------------------------

function makeFakeKvNamespace() {
  const map = new Map();
  return {
    async get(key) {
      return map.has(key) ? map.get(key) : null;
    },
    async put(key, value) {
      map.set(key, value);
    },
    async delete(key) {
      map.delete(key);
    },
  };
}

function makeFakeUpstashFetch() {
  const store = new Map();
  const resJson = (result) =>
    new Response(JSON.stringify({ result }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });

  return async (_input, init) => {
    const args = JSON.parse(String(init?.body || "[]"));
    const op = String(args[0] || "").toUpperCase();
    if (op === "GET") {
      const k = String(args[1]);
      return resJson(store.has(k) ? store.get(k) : null);
    }
    if (op === "SET") {
      const k = String(args[1]);
      const v = String(args[2]);
      const flags = args.slice(3).map((x) => String(x).toUpperCase());
      if (flags.includes("NX") && store.has(k)) {
        return resJson(null);
      }
      store.set(k, v);
      return resJson("OK");
    }
    if (op === "DEL") {
      let n = 0;
      for (const k of args.slice(1)) {
        if (store.delete(String(k))) n += 1;
      }
      return resJson(n);
    }
    if (op === "EVAL") {
      const script = String(args[1] || "");
      const numKeys = Number(args[2]);
      const keys = args.slice(3, 3 + numKeys).map(String);
      const argv = args.slice(3 + numKeys).map(String);
      if (script.includes("decoded.revision")) {
        const curRaw = store.get(keys[0]);
        if (!curRaw) return resJson([0, ""]);
        const decoded = JSON.parse(curRaw);
        if (Number(decoded.revision) !== Number(argv[0])) {
          return resJson([0, curRaw]);
        }
        store.set(keys[0], argv[1]);
        return resJson([1, ""]);
      }
      if (script.includes("redis.call('INCR'")) {
        const next = Number(store.get(keys[0]) || "0") + 1;
        store.set(keys[0], String(next));
        return resJson(next);
      }
      throw new Error(`Unhandled fake Upstash EVAL script: ${script.slice(0, 60)}`);
    }
    throw new Error(`Unhandled fake Upstash op: ${op}`);
  };
}

async function runSyncStorageContract(name, factory) {
  const { storage, cleanup } = await factory();
  try {
    const acc = {
      accountId: `acc-${name}`,
      username: "contract_user",
      kdfSaltB64: b64u(crypto.randomBytes(16)),
      kdfParams: { alg: "argon2id", m: 32768, t: 3, p: 1 },
      serverSaltB64: b64u(crypto.randomBytes(16)),
      authHashB64: b64u(crypto.randomBytes(32)),
      authHashVer: 2,
      sessionGeneration: 1,
      revision: 1,
      updatedAt: new Date().toISOString(),
      vault: makeVault("contract-v1"),
    };

    assert.equal(await storage.getAccount("contract_user"), null);
    assert.equal(await storage.createAccountIfAbsent("contract_user", acc), true);
    assert.equal(await storage.createAccountIfAbsent("contract_user", acc), false);

    const loaded = await storage.getAccount("contract_user");
    assert.equal(loaded?.revision, 1);
    assert.equal(loaded?.vault.contentHash, acc.vault.contentHash);

    // CAS conflict rejects stale revision and returns current record
    const stale = await storage.updateAccount("contract_user", 99, { ...acc, revision: 100 });
    assert.equal(stale.ok, false);
    assert.equal(stale.current?.revision, 1);

    // CAS update succeeds on matching revision
    const nextAcc = { ...acc, revision: 2, vault: makeVault("contract-v2") };
    const updated = await storage.updateAccount("contract_user", 1, nextAcc);
    assert.equal(updated.ok, true);
    assert.equal((await storage.getAccount("contract_user"))?.revision, 2);

    // Session CRUD
    const sess = {
      accountId: acc.accountId,
      username: acc.username,
      generation: 1,
      expiresAt: Date.now() + 60_000,
    };
    await storage.putSession("tok-hash-1", sess, 60);
    assert.equal((await storage.getSession("tok-hash-1"))?.accountId, acc.accountId);
    await storage.deleteSession("tok-hash-1");
    assert.equal(await storage.getSession("tok-hash-1"), null);

    // Optional distributed rate-limit methods when implemented
    if (storage.incrementRateLimit && storage.getRateLimitCount && storage.clearRateLimit) {
      assert.equal(await storage.incrementRateLimit("k1", 60), 1);
      assert.equal(await storage.incrementRateLimit("k1", 60), 2);
      assert.equal(await storage.getRateLimitCount("k1"), 2);
      await storage.clearRateLimit("k1");
      assert.equal(await storage.getRateLimitCount("k1"), 0);
    }

    // Account deletion
    await storage.deleteAccount("contract_user");
    assert.equal(await storage.getAccount("contract_user"), null);
  } finally {
    if (cleanup) await cleanup();
  }
}

test("SyncStorage contract holds across Memory, FileBacked, Cloudflare KV, and Upstash adapters", async () => {
  await runSyncStorageContract("memory", async () => ({ storage: new MemorySyncStorage() }));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-sync-contract-"));
  const dataFile = path.join(tmpDir, "sync.json");
  await runSyncStorageContract("file", async () => ({
    storage: createFileBackedStorage(dataFile),
  }));

  // Verify FileBacked persistence survives reload from disk
  const file1 = createFileBackedStorage(dataFile);
  const persistedAcc = {
    accountId: "acc-persist",
    username: "persist_user",
    kdfSaltB64: b64u(crypto.randomBytes(16)),
    kdfParams: { alg: "argon2id", m: 32768, t: 3, p: 1 },
    serverSaltB64: b64u(crypto.randomBytes(16)),
    authHashB64: b64u(crypto.randomBytes(32)),
    authHashVer: 2,
    sessionGeneration: 1,
    revision: 1,
    updatedAt: new Date().toISOString(),
    vault: makeVault("persist-v1"),
  };
  assert.equal(await file1.createAccountIfAbsent("persist_user", persistedAcc), true);
  const file2 = createFileBackedStorage(dataFile);
  assert.equal((await file2.getAccount("persist_user"))?.accountId, "acc-persist");
  fs.rmSync(tmpDir, { recursive: true, force: true });

  await runSyncStorageContract("kv", async () => ({
    storage: new KvSyncStorage(makeFakeKvNamespace()),
  }));

  await runSyncStorageContract("upstash", async () => ({
    storage: new UpstashSyncStorage("https://fake.upstash.io", "secret-token", {
      fetchImpl: makeFakeUpstashFetch(),
    }),
  }));
});

test("Cloudflare Worker entrypoint delegates /v1/health and 503 readiness gates to canonical Sync Core", async () => {
  const strongPepper = "0123456789abcdef0123456789abcdef-worker-pepper";

  // Missing storage binding -> health reports storageConfigured: false, auth returns 503 STORAGE_NOT_CONFIGURED
  const hNoStore = await worker.fetch(new Request("https://sync.example/v1/health"), {
    SYNC_PEPPER: strongPepper,
  });
  assert.equal(hNoStore.status, 200);
  const hNoStoreJson = await hNoStore.json();
  assert.equal(hNoStoreJson.storageConfigured, false);
  assert.equal(hNoStoreJson.pepperConfigured, true);

  const authNoStore = await worker.fetch(
    new Request("https://sync.example/v1/auth/params", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "alice" }),
    }),
    { SYNC_PEPPER: strongPepper },
  );
  assert.equal(authNoStore.status, 503);
  assert.equal((await authNoStore.json()).code, "STORAGE_NOT_CONFIGURED");

  // Present KV binding + weak pepper -> health reports pepperConfigured: false, auth returns 503 PEPPER_NOT_CONFIGURED
  const kv = makeFakeKvNamespace();
  const hWeak = await worker.fetch(new Request("https://sync.example/v1/health"), {
    CADENCE_SYNC: kv,
    SYNC_PEPPER: "too-short",
  });
  assert.equal(hWeak.status, 200);
  const hWeakJson = await hWeak.json();
  assert.equal(hWeakJson.storageConfigured, true);
  assert.equal(hWeakJson.pepperConfigured, false);

  const authWeak = await worker.fetch(
    new Request("https://sync.example/v1/auth/params", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "alice" }),
    }),
    { CADENCE_SYNC: kv, SYNC_PEPPER: "too-short" },
  );
  assert.equal(authWeak.status, 503);
  assert.equal((await authWeak.json()).code, "PEPPER_NOT_CONFIGURED");

  // Full worker env serves normal /v1/auth/params
  const okParams = await worker.fetch(
    new Request("https://sync.example/v1/auth/params", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "alice" }),
    }),
    { CADENCE_SYNC: kv, SYNC_PEPPER: strongPepper },
  );
  assert.equal(okParams.status, 200);
  assert.ok((await okParams.json()).kdfSaltB64);
});
