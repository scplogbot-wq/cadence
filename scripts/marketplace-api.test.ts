import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  createMarketplaceHandler,
  type MarketplaceStorage,
  type StoredMarketplaceMeta,
} from "../player/website/api/marketplace/_core.ts";

class MemoryMarketplaceStorage implements MarketplaceStorage {
  ids: string[] = [];
  metas = new Map<string, StoredMarketplaceMeta>();
  pkgs = new Map<string, string>();
  downloads = new Map<string, number>();

  async listIds() {
    return [...this.ids];
  }
  async getMeta(id: string) {
    return this.metas.get(id) ?? null;
  }
  async getMetas(ids: string[]) {
    return ids.map((id) => this.metas.get(id) ?? null);
  }
  async getDownloads(ids: string[]) {
    return ids.map((id) => this.downloads.get(id) ?? 0);
  }
  async getPackageBase64(id: string) {
    return this.pkgs.get(id) ?? null;
  }
  async incrementDownloads(id: string) {
    const next = (this.downloads.get(id) ?? 0) + 1;
    this.downloads.set(id, next);
    return next;
  }
  async putPlugin(id: string, meta: StoredMarketplaceMeta, packageBase64: string) {
    this.metas.set(id, meta);
    this.pkgs.set(id, packageBase64);
    if (!this.ids.includes(id)) this.ids.push(id);
  }
  async deletePlugin(id: string) {
    const existed = this.metas.has(id);
    this.metas.delete(id);
    this.pkgs.delete(id);
    this.downloads.delete(id);
    this.ids = this.ids.filter((x) => x !== id);
    return existed;
  }
  async setIndexOrder(ids: string[]) {
    const existing = new Set(this.ids);
    const out: string[] = [];
    for (const id of ids) if (existing.has(id) && !out.includes(id)) out.push(id);
    for (const id of this.ids) if (!out.includes(id)) out.push(id);
    this.ids = out;
  }
}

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
  const catJson = await catRes.json();
  assert.equal(catJson.plugins.length, 1);
  assert.equal(catJson.plugins[0].manifest.id, "cadence.chess");
  assert.equal(catJson.plugins[0].manifest.sha256, expectedSha);
  assert.equal(catJson.plugins[0].downloads, 0);

  const dlRes = await handler(new Request("https://cadence.test/api/marketplace/v1/packages/cadence.chess"));
  assert.equal(dlRes.status, 200);
  assert.equal(dlRes.headers.get("x-plugin-sha256"), expectedSha);
  const gotBytes = new Uint8Array(await dlRes.arrayBuffer());
  assert.deepEqual(gotBytes, zipBytes);

  // Repeat download from same IP within window does not inflate counter
  const dlRes2 = await handler(new Request("https://cadence.test/api/marketplace/v1/packages/cadence.chess"));
  assert.equal(dlRes2.status, 200);

  const notModRes = await handler(
    new Request("https://cadence.test/api/marketplace/v1/packages/cadence.chess", {
      headers: { "If-None-Match": `"${expectedSha}"` },
    }),
  );
  assert.equal(notModRes.status, 304);

  const catAfter = await (await handler(new Request("https://cadence.test/api/marketplace/v1/catalog"))).json();
  assert.equal(catAfter.plugins[0].downloads, 1);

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
