import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createSyncHandler, MemorySyncStorage } from "../src/core.ts";
import { startSyncDevServer } from "../dev-server.mjs";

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
