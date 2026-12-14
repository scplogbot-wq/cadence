#!/usr/bin/env node
// Packages all official plugins under marketplace-plugins/ into SHA-256-verified
// .cadence-plugin ZIP archives and optionally publishes them to Cadence's
// database-backed Official Marketplace API.
//
// Usage:
//   node scripts/publish-marketplace.mjs --verify-only
//   node scripts/publish-marketplace.mjs --out dist-plugins
//   MARKETPLACE_ADMIN_TOKEN=... node scripts/publish-marketplace.mjs --publish
//   MARKETPLACE_ADMIN_TOKEN=... node scripts/publish-marketplace.mjs --publish --only cadence.chess

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const PLUGINS_ROOT = path.join(REPO_ROOT, "marketplace-plugins");
const DEFAULT_API_BASE = "https://cadence-self-omega.vercel.app/api/marketplace";

// Display order in the Official Marketplace catalog
const OFFICIAL_ORDER = [
  "cadence.ui-studio",
  "cadence.hifi-console-skin",
  "cadence.vinyl-clicker",
  "cadence.flappy-bird",
  "cadence.chess",
  "cadence.youtube-player",
  "cadence.shader-atelier",
  "cadence.audiophile-eq-pack",
  "cadence.local-library",
  "cadence.subsonic-navidrome",
];

const FEATURED_IDS = new Set([
  "cadence.ui-studio",
  "cadence.hifi-console-skin",
  "cadence.vinyl-clicker",
  "cadence.flappy-bird",
  "cadence.chess",
]);

// --- Pure-JS CRC32 + ZIP Builder (Store + Deflate, compatible with plugins.rs extract_zip_package) ---
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function buildZip(entries) {
  // entries: Array<{ name: string, data: Buffer }>
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name.replace(/\\/g, "/"), "utf8");
    const raw = entry.data;
    const deflated = zlib.deflateRawSync(raw, { level: 9 });
    const useDeflate = deflated.length < raw.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : raw;
    const crc = crc32(raw);

    // Local file header (30 bytes + name)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4); // version needed
    lfh.writeUInt16LE(0, 6);  // flags
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(0, 10); // mod time
    lfh.writeUInt16LE(0, 12); // mod date
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(raw.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    localParts.push(lfh, nameBuf, payload);

    // Central directory header (46 bytes + name)
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4); // version made by
    cd.writeUInt16LE(20, 6); // version needed
    cd.writeUInt16LE(0, 8);  // flags
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(payload.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30); // extra len
    cd.writeUInt16LE(0, 32); // comment len
    cd.writeUInt16LE(0, 34); // disk start
    cd.writeUInt16LE(0, 36); // internal attrs
    cd.writeUInt32LE(0, 38); // external attrs
    cd.writeUInt32LE(offset, 42);

    cdParts.push(cd, nameBuf);
    offset += lfh.length + nameBuf.length + payload.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function collectFiles(dir, prefix = "") {
  const out = [];
  for (const name of fs.readdirSync(dir).sort()) {
    if (name.startsWith(".")) continue;
    const full = path.join(dir, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    const st = fs.statSync(full);
    if (st.isDirectory()) out.push(...collectFiles(full, rel));
    else if (st.isFile()) out.push({ name: rel, data: fs.readFileSync(full) });
  }
  return out;
}

function packPluginDir(dirPath) {
  const manifestPath = path.join(dirPath, "cadence-plugin.json");
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Missing cadence-plugin.json in ${dirPath}`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (manifest.schemaVersion !== 1 || !manifest.id || !manifest.name || !manifest.version) {
    throw new Error(`Invalid manifest fields in ${manifestPath}`);
  }
  if (manifest.entry) {
    const entryFull = path.join(dirPath, manifest.entry);
    if (!fs.existsSync(entryFull)) {
      throw new Error(`Manifest entry '${manifest.entry}' missing in ${dirPath}`);
    }
  }
  for (const app of manifest.contributions?.apps || []) {
    if (!app.entryHtml) throw new Error(`App '${app.id}' missing entryHtml in ${manifestPath}`);
    const htmlFull = path.join(dirPath, app.entryHtml);
    if (!fs.existsSync(htmlFull)) {
      throw new Error(`App entryHtml '${app.entryHtml}' missing in ${dirPath}`);
    }
  }
  for (const widget of manifest.contributions?.widgets || []) {
    if (!widget.entryHtml) throw new Error(`Widget '${widget.id}' missing entryHtml in ${manifestPath}`);
    const htmlFull = path.join(dirPath, widget.entryHtml);
    if (!fs.existsSync(htmlFull)) {
      throw new Error(`Widget entryHtml '${widget.entryHtml}' missing in ${dirPath}`);
    }
  }
  for (const skin of manifest.contributions?.uiSkins || []) {
    if (skin.cssFile) {
      const cssFull = path.join(dirPath, skin.cssFile);
      if (!fs.existsSync(cssFull)) {
        throw new Error(`Skin cssFile '${skin.cssFile}' missing in ${dirPath}`);
      }
    }
  }
  if (manifest.previewImage) {
    const prevFull = path.join(dirPath, manifest.previewImage);
    if (!fs.existsSync(prevFull)) {
      throw new Error(`Manifest previewImage '${manifest.previewImage}' missing in ${dirPath}`);
    }
  }

  const files = collectFiles(dirPath);
  const zipBuf = buildZip(files);
  const sha256 = crypto.createHash("sha256").update(zipBuf).digest("hex");
  return { manifest, dirPath, zipBuf, sha256, fileCount: files.length };
}

function parseArgs(argv) {
  const opts = {
    verifyOnly: false,
    publish: false,
    bundleDesktop: false,
    outDir: null,
    only: null,
    apiBase: (process.env.CADENCE_MARKETPLACE_API || DEFAULT_API_BASE).replace(/\/+$/, ""),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--verify-only") opts.verifyOnly = true;
    else if (a === "--publish") opts.publish = true;
    else if (a === "--bundle-desktop") opts.bundleDesktop = true;
    else if (a === "--out") opts.outDir = argv[++i];
    else if (a === "--only") opts.only = argv[++i];
    else if (a === "--url") opts.apiBase = argv[++i].replace(/\/+$/, "");
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const discovered = fs
    .readdirSync(PLUGINS_ROOT, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);

  const ordered = [
    ...OFFICIAL_ORDER.filter((id) => discovered.includes(id)),
    ...discovered.filter((id) => !OFFICIAL_ORDER.includes(id)).sort(),
  ].filter((id) => !opts.only || id === opts.only);

  if (ordered.length === 0) {
    throw new Error("No plugin directories matched.");
  }

  const packed = ordered.map((id) => packPluginDir(path.join(PLUGINS_ROOT, id)));
  let totalZipBytes = 0;
  for (const p of packed) {
    totalZipBytes += p.zipBuf.length;
    console.log(
      `[pack] ${p.manifest.id.padEnd(28)} v${p.manifest.version.padEnd(7)} ${String(p.zipBuf.length).padStart(6)} B  (${p.fileCount} files)  sha256=${p.sha256.slice(0, 12)}…`,
    );
    if (opts.outDir) {
      fs.mkdirSync(opts.outDir, { recursive: true });
      fs.writeFileSync(path.join(opts.outDir, `${p.manifest.id}.cadence-plugin`), p.zipBuf);
    }
  }
  console.log(`[pack] verified ${packed.length} official plugins (${(totalZipBytes / 1024).toFixed(1)} KiB total zipped).`);

  if (opts.bundleDesktop) {
    const bundleDir = path.join(REPO_ROOT, "player", "src-tauri", "bundled-plugins");
    const previewsRoot = path.join(bundleDir, "previews");
    fs.mkdirSync(bundleDir, { recursive: true });
    fs.rmSync(previewsRoot, { recursive: true, force: true });
    for (const ent of fs.readdirSync(bundleDir)) {
      if (ent.endsWith(".cadence-plugin")) fs.rmSync(path.join(bundleDir, ent), { force: true });
    }
    const nowIso = new Date().toISOString();
    const catalogPlugins = [];
    for (const p of packed) {
      fs.writeFileSync(path.join(bundleDir, `${p.manifest.id}.cadence-plugin`), p.zipBuf);
      const previewAssets = new Set();
      if (p.manifest.previewImage) previewAssets.add(p.manifest.previewImage);
      if (p.manifest.iconImage) previewAssets.add(p.manifest.iconImage);
      for (const s of p.manifest.screenshots || []) previewAssets.add(s);
      for (const skin of p.manifest.contributions?.uiSkins || []) {
        if (skin.previewImage) previewAssets.add(skin.previewImage);
      }
      for (const rel of previewAssets) {
        const src = path.join(p.dirPath, rel);
        if (fs.existsSync(src) && fs.statSync(src).isFile()) {
          const dst = path.join(previewsRoot, p.manifest.id, rel);
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          fs.copyFileSync(src, dst);
        }
      }
      catalogPlugins.push({
        manifest: {
          ...p.manifest,
          official: true,
          sha256: p.sha256,
        },
        downloadUrl: `${opts.apiBase}/v1/packages/${encodeURIComponent(p.manifest.id)}`,
        sha256: p.sha256,
        packageSize: p.zipBuf.length,
        downloads: 0,
        publishedAt: nowIso,
        updatedAt: nowIso,
        featured: FEATURED_IDS.has(p.manifest.id),
        tags: [p.manifest.category, ...(p.manifest.contributions?.apps?.length ? ["interactive"] : [])],
      });
    }
    fs.writeFileSync(
      path.join(bundleDir, "catalog.json"),
      JSON.stringify({ schemaVersion: 1, updatedAt: nowIso, plugins: catalogPlugins }, null, 2),
      "utf8",
    );
    console.log(`[bundle] wrote ${packed.length} bundled packages + catalog.json + previews -> ${bundleDir}`);
  }

  if (opts.verifyOnly || !opts.publish) return;

  const token = (process.env.MARKETPLACE_ADMIN_TOKEN || "").trim();
  if (!token) {
    throw new Error("MARKETPLACE_ADMIN_TOKEN environment variable is required for --publish.");
  }

  for (const p of packed) {
    const res = await fetch(`${opts.apiBase}/v1/admin/publish`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        manifest: p.manifest,
        packageBase64: p.zipBuf.toString("base64"),
        featured: FEATURED_IDS.has(p.manifest.id),
        tags: [p.manifest.category, ...(p.manifest.contributions?.apps?.length ? ["interactive"] : [])],
      }),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Publish failed for ${p.manifest.id}: HTTP ${res.status} — ${text}`);
    }
    const json = JSON.parse(text);
    if (json.sha256 !== p.sha256) {
      throw new Error(`Server SHA-256 mismatch for ${p.manifest.id}: ${json.sha256} != ${p.sha256}`);
    }
    console.log(`[publish] OK ${json.id} v${json.version} -> ${json.downloadUrl}`);
  }

  // Enforce canonical catalog display order when publishing all
  if (!opts.only) {
    const reorderRes = await fetch(`${opts.apiBase}/v1/admin/reorder`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ ids: ordered }),
    });
    if (!reorderRes.ok) {
      throw new Error(`Catalog reorder failed: HTTP ${reorderRes.status}`);
    }
    console.log(`[publish] catalog order updated (${ordered.length} plugins).`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
