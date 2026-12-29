import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { registerEdgeTsHooks } from "./register-edge-ts.mjs";

registerEdgeTsHooks();
const {
  createMarketplaceHandler,
  MemoryMarketplaceStorage,
  UpstashMarketplaceStorage,
} = await import("../website/api/marketplace/_core.ts");

function makeFakeZipBytes(): Uint8Array {
  const buf = new Uint8Array(32);
  buf[0] = 0x50;
  buf[1] = 0x4b;
  buf[2] = 0x03;
  buf[3] = 0x04;
  return buf;
}

const TEST_ADMIN_TOKEN = "super-secret-admin-token-0123456789abcdef";

test("marketplace API full publish -> catalog -> download -> reorder -> delete lifecycle", async () => {
  const storage = new MemoryMarketplaceStorage();
  const handler = createMarketplaceHandler({
    storage,
    adminToken: TEST_ADMIN_TOKEN,
    publicOrigin: "https://cadence.test",
  });

  const health0 = await (await handler(new Request("https://cadence.test/api/marketplace/v1/health"))).json();
  assert.equal(health0.ok, true);
  assert.equal(health0.pluginCount, 0);

  const zipBytes = makeFakeZipBytes();
  const zipB64 = Buffer.from(zipBytes).toString("base64");
  const expectedSha = createHash("sha256").update(zipBytes).digest("hex");

  const unauthRes = await handler(
    new Request("https://cadence.test/api/marketplace/v1/admin/publish", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer wrong" },
      body: JSON.stringify({
        manifest: {
          schemaVersion: 1,
          id: "cadence.chess",
          name: "Chess",
          version: "1.0.0",
          permissions: ["ui:app", "storage"],
        },
        packageBase64: zipB64,
      }),
    }),
  );
  assert.equal(unauthRes.status, 401);

  const pubRes = await handler(
    new Request("https://cadence.test/api/marketplace/v1/admin/publish", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${TEST_ADMIN_TOKEN}`,
      },
      body: JSON.stringify({
        manifest: {
          schemaVersion: 1,
          id: "cadence.chess",
          name: "Chess",
          version: "1.0.0",
          category: "apps",
          permissions: ["ui:app", "storage"],
          contributions: {
            apps: [{ id: "chess", title: "Chess", icon: "crown", entryHtml: "app.html" }],
          },
        },
        packageBase64: zipB64,
        featured: true,
        tags: ["game", "chess"],
      }),
    }),
  );
  assert.equal(pubRes.status, 200);
  const pubJson = await pubRes.json();
  assert.equal(pubJson.sha256, expectedSha);
  assert.equal(pubJson.downloadUrl, "https://cadence.test/api/marketplace/v1/packages/cadence.chess");

  const catRes = await handler(new Request("https://cadence.test/api/marketplace/v1/catalog"));
  assert.equal(catRes.status, 200);
  assert.equal(catRes.headers.get("cache-control"), "no-store, max-age=0");
  assert.equal(catRes.headers.get("cdn-cache-control"), "no-store");
  assert.equal(catRes.headers.get("vercel-cdn-cache-control"), "no-store");
  const catJson = await catRes.json();
  assert.equal(catJson.plugins.length, 1);
  assert.equal(catJson.plugins[0].manifest.id, "cadence.chess");
  assert.equal(catJson.plugins[0].manifest.sha256, expectedSha);
  assert.equal(catJson.plugins[0].downloads, 0);

  const dlRes = await handler(new Request("https://cadence.test/api/marketplace/v1/packages/cadence.chess"));
  assert.equal(dlRes.status, 200);
  assert.equal(dlRes.headers.get("x-plugin-sha256"), expectedSha);
  assert.equal(dlRes.headers.get("x-plugin-downloads"), "1");
  assert.equal(dlRes.headers.get("cache-control"), "no-store, max-age=0");
  assert.equal(dlRes.headers.get("cdn-cache-control"), "no-store");
  const gotBytes = new Uint8Array(await dlRes.arrayBuffer());
  assert.deepEqual(gotBytes, zipBytes);

  // Every successful package GET counts, including repeat downloads from the same IP.
  const dlRes2 = await handler(new Request("https://cadence.test/api/marketplace/v1/packages/cadence.chess"));
  assert.equal(dlRes2.status, 200);
  assert.equal(dlRes2.headers.get("x-plugin-downloads"), "2");
  const headRes = await handler(new Request("https://cadence.test/api/marketplace/v1/packages/cadence.chess", { method: "HEAD" }));
  assert.equal(headRes.status, 200);

  const notModRes = await handler(
    new Request("https://cadence.test/api/marketplace/v1/packages/cadence.chess", {
      headers: { "If-None-Match": `"${expectedSha}"` },
    }),
  );
  assert.equal(notModRes.status, 304);

  const catAfter = await (await handler(new Request("https://cadence.test/api/marketplace/v1/catalog"))).json();
  assert.equal(catAfter.plugins[0].downloads, 2);

  const delRes = await handler(
    new Request("https://cadence.test/api/marketplace/v1/admin/plugins/cadence.chess", {
      method: "DELETE",
      headers: { Authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
    }),
  );
  assert.equal(delRes.status, 200);
  const healthEnd = await (await handler(new Request("https://cadence.test/api/marketplace/v1/health"))).json();
  assert.equal(healthEnd.pluginCount, 0);
});

test("marketplace API security: short admin token 503, admin CORS disabled, admin lockout, bad URI 400, reorder cap 413", async () => {
  const storage = new MemoryMarketplaceStorage();
  const weakHandler = createMarketplaceHandler({ storage, adminToken: "too-short" });
  const weakRes = await weakHandler(
    new Request("https://cadence.test/api/marketplace/v1/admin/reorder", {
      method: "POST",
      headers: { Authorization: "Bearer too-short", "Content-Type": "application/json" },
      body: JSON.stringify({ ids: [] }),
    }),
  );
  assert.equal(weakRes.status, 503);

  const handler = createMarketplaceHandler({
    storage,
    adminToken: TEST_ADMIN_TOKEN,
    publicOrigin: "https://cadence.test",
  });

  // Admin CORS preflight rejected even from trusted origin
  const adminOpt = await handler(
    new Request("https://cadence.test/api/marketplace/v1/admin/publish", {
      method: "OPTIONS",
      headers: { Origin: "https://cadence-self-omega.vercel.app" },
    }),
  );
  assert.equal(adminOpt.status, 403);
  assert.equal(adminOpt.headers.get("access-control-allow-origin"), null);

  // Public CORS rejects unknown origin, allows trusted origin
  const badPub = await handler(
    new Request("https://cadence.test/api/marketplace/v1/catalog", {
      headers: { Origin: "https://evil.example" },
    }),
  );
  assert.equal(badPub.headers.get("access-control-allow-origin"), null);
  assert.equal(badPub.headers.get("x-content-type-options"), "nosniff");

  const goodPub = await handler(
    new Request("https://cadence.test/api/marketplace/v1/catalog", {
      headers: { Origin: "https://cadence-self-omega.vercel.app" },
    }),
  );
  assert.equal(goodPub.headers.get("access-control-allow-origin"), "https://cadence-self-omega.vercel.app");

  // Malformed percent encoding returns 400 instead of 500
  const badUri = await handler(new Request("https://cadence.test/api/marketplace/v1/packages/%E0%A4%A"));
  assert.equal(badUri.status, 400);

  // Oversized reorder body returns 413
  const bigReorder = await handler(
    new Request("https://cadence.test/api/marketplace/v1/admin/reorder", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TEST_ADMIN_TOKEN}`,
        "Content-Type": "application/json",
        "CF-Connecting-IP": "198.51.100.5",
      },
      body: JSON.stringify({ ids: ["a".repeat(70_000)] }),
    }),
  );
  assert.equal(bigReorder.status, 413);

  // 5 failed admin auth attempts trigger 429 lockout
  for (let i = 0; i < 5; i++) {
    const r = await handler(
      new Request("https://cadence.test/api/marketplace/v1/admin/reorder", {
        method: "POST",
        headers: {
          Authorization: "Bearer wrong-token-value",
          "Content-Type": "application/json",
          "CF-Connecting-IP": "198.51.100.88",
        },
        body: JSON.stringify({ ids: [] }),
      }),
    );
    assert.equal(r.status, 401);
  }
  const locked = await handler(
    new Request("https://cadence.test/api/marketplace/v1/admin/reorder", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TEST_ADMIN_TOKEN}`,
        "Content-Type": "application/json",
        "CF-Connecting-IP": "198.51.100.88",
      },
      body: JSON.stringify({ ids: [] }),
    }),
  );
  assert.equal(locked.status, 429);
  assert.ok(locked.headers.get("retry-after"));
});

test("marketplace API accepts ui:customize, ui:widget, tagline, and previewImage", async () => {
  const storage = new MemoryMarketplaceStorage();
  const handler = createMarketplaceHandler({
    storage,
    adminToken: TEST_ADMIN_TOKEN,
    publicOrigin: "https://cadence.test",
    rateLimitDisabled: true,
  });
  const zipB64 = Buffer.from(makeFakeZipBytes()).toString("base64");
  const pubRes = await handler(
    new Request("https://cadence.test/api/marketplace/v1/admin/publish", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${TEST_ADMIN_TOKEN}`,
      },
      body: JSON.stringify({
        manifest: {
          schemaVersion: 1,
          id: "cadence.hifi-console-skin",
          name: "Hi-Fi Studio Console",
          version: "1.0.0",
          tagline: "Machined aluminum skin + VU meter widget",
          previewImage: "assets/preview.webp",
          category: "ui",
          permissions: ["ui:customize", "ui:widget", "audio:reactive", "themes"],
          contributions: {
            uiSkins: [{ id: "hifi-console", name: "Hi-Fi Studio Console", cssFile: "skin.css" }],
            widgets: [{ id: "analog-vu-meter", title: "Analog VU Meter", slot: "transport", entryHtml: "widget-vu.html", widthPx: 152, heightPx: 38 }],
          },
        },
        packageBase64: zipB64,
        featured: true,
      }),
    }),
  );
  assert.equal(pubRes.status, 200);
  const cat = await (await handler(new Request("https://cadence.test/api/marketplace/v1/catalog"))).json();
  assert.equal(cat.plugins.length, 1);
  assert.equal(cat.plugins[0].manifest.previewImage, "assets/preview.webp");
  assert.equal(cat.plugins[0].manifest.tagline, "Machined aluminum skin + VU meter widget");
});

test("marketplace UpstashMarketplaceStorage adapter and unconfigured storage 503 gate", async () => {
  const unconfigured = createMarketplaceHandler({
    storage: null,
    storageConfigured: false,
    adminToken: TEST_ADMIN_TOKEN,
  });
  const res503 = await unconfigured(new Request("https://cadence.test/api/marketplace/v1/catalog"));
  assert.equal(res503.status, 503);
  assert.equal((await res503.json()).code, "STORAGE_NOT_CONFIGURED");

  const redis = new Map<string, string>();
  const fakeFetch = async (_input: string, init?: RequestInit) => {
    const args = JSON.parse(String(init?.body || "[]")) as Array<string | number>;
    const op = String(args[0] || "").toUpperCase();
    const ok = (result: unknown) =>
      new Response(JSON.stringify({ result }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    if (op === "GET") return ok(redis.get(String(args[1])) ?? null);
    if (op === "MGET") return ok(args.slice(1).map((k) => redis.get(String(k)) ?? null));
    if (op === "SET") {
      const k = String(args[1]);
      const v = String(args[2]);
      const flags = args.slice(3).map((x) => String(x).toUpperCase());
      if (flags.includes("NX") && redis.has(k)) return ok(null);
      redis.set(k, v);
      return ok("OK");
    }
    if (op === "INCR") {
      const k = String(args[1]);
      const next = Number(redis.get(k) || "0") + 1;
      redis.set(k, String(next));
      return ok(next);
    }
    if (op === "DEL") {
      let n = 0;
      for (const k of args.slice(1)) if (redis.delete(String(k))) n += 1;
      return ok(n);
    }
    if (op === "EVAL") {
      const script = String(args[1] || "");
      const numKeys = Number(args[2]);
      const keys = args.slice(3, 3 + numKeys).map(String);
      const argv = args.slice(3 + numKeys).map(String);
      if (script.includes("table.insert(list, ARGV[3])")) {
        redis.set(keys[0], argv[0]);
        redis.set(keys[1], argv[1]);
        const list: string[] = redis.has(keys[2]) ? JSON.parse(redis.get(keys[2])!) : [];
        if (!list.includes(argv[2])) {
          list.push(argv[2]);
          redis.set(keys[2], JSON.stringify(list));
        }
        return ok(1);
      }
      if (script.includes("redis.call('EXISTS', KEYS[1])")) {
        const list: string[] = redis.has(keys[3]) ? JSON.parse(redis.get(keys[3])!) : [];
        const existed = list.includes(argv[0]) || redis.has(keys[0]);
        if (!existed) return ok(0);
        redis.delete(keys[0]);
        redis.delete(keys[1]);
        redis.delete(keys[2]);
        redis.set(keys[3], JSON.stringify(list.filter((x) => x !== argv[0])));
        return ok(1);
      }
      if (script.includes("redis.call('INCR'")) {
        const next = Number(redis.get(keys[0]) || "0") + 1;
        redis.set(keys[0], String(next));
        return ok(next);
      }
    }
    throw new Error(`Unhandled fake Upstash marketplace op: ${op}`);
  };

  const storage = new UpstashMarketplaceStorage("https://fake.upstash.io", "tok", { fetchImpl: fakeFetch });
  const handler = createMarketplaceHandler({
    storage,
    adminToken: TEST_ADMIN_TOKEN,
    publicOrigin: "https://cadence.test",
  });
  const zipB64 = Buffer.from(makeFakeZipBytes()).toString("base64");
  const pub = await handler(
    new Request("https://cadence.test/api/marketplace/v1/admin/publish", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
      body: JSON.stringify({
        manifest: { schemaVersion: 1, id: "cadence.upstash-test", name: "Upstash Test", version: "1.0.0", permissions: [] },
        packageBase64: zipB64,
      }),
    }),
  );
  assert.equal(pub.status, 200);
  const cat = await (await handler(new Request("https://cadence.test/api/marketplace/v1/catalog"))).json();
  assert.equal(cat.plugins.length, 1);
  assert.equal(cat.plugins[0].manifest.id, "cadence.upstash-test");
  const del = await handler(
    new Request("https://cadence.test/api/marketplace/v1/admin/plugins/cadence.upstash-test", {
      method: "DELETE",
      headers: { Authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
    }),
  );
  assert.equal(del.status, 200);
  assert.deepEqual(await storage.listIds(), []);
});
