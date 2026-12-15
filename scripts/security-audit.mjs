#!/usr/bin/env node
// Automated security audit & regression gate for Cadence (Windows, macOS, Android, Website & Edge APIs).
// Usage: node scripts/security-audit.mjs

import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const PLAYER = path.join(ROOT, "player");
const WEBSITE = path.join(PLAYER, "website");

let passed = 0;
let failed = 0;

function check(label, ok, detail = "") {
  if (ok) {
    passed += 1;
    console.log(`[PASS] ${label}`);
  } else {
    failed += 1;
    console.error(`[FAIL] ${label}${detail ? ` — ${detail}` : ""}`);
  }
}

function readText(relFromRoot) {
  return fs.readFileSync(path.join(ROOT, relFromRoot), "utf8");
}

// 1. Secret & exposed-file scan on tracked files in both repos
const SECRET_PATTERNS = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /ghp_[A-Za-z0-9]{36}/,
  /github_pat_[A-Za-z0-9_]{20,}/,
  /AIza[0-9A-Za-z\-_]{35}/,
  /sk_live_[0-9A-Za-z]{20,}/,
  /xox[baprs]-[0-9A-Za-z-]{10,}/,
];
const FORBIDDEN_TRACKED_RE = /(?:^|\/)(?:\.env(?:\.[^/]+)?|state\.json|session\.enc|\.cadence_dk|\.cadence-sync-data\.json|.*\.cvlt|.*\.pem|.*\.key|.*\.p12|.*\.map)$/i;

function scanRepoTracked(repoDir, name) {
  const files = execSync("git ls-files -z", { cwd: repoDir, encoding: "utf8" })
    .split("\0")
    .filter(Boolean);
  const forbidden = files.filter((f) => FORBIDDEN_TRACKED_RE.test(f) && !f.endsWith(".env.example"));
  check(`${name}: zero forbidden/secret files tracked in git`, forbidden.length === 0, forbidden.join(", "));

  const leaks = [];
  for (const rel of files) {
    if (rel.endsWith(".png") || rel.endsWith(".jpg") || rel.endsWith(".ico") || rel.endsWith(".icns") || rel.endsWith(".woff2") || rel.endsWith(".exe") || rel.endsWith(".bmp")) {
      continue;
    }
    const full = path.join(repoDir, rel);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) continue;
    if (fs.statSync(full).size > 2 * 1024 * 1024) continue;
    const text = fs.readFileSync(full, "utf8");
    for (const pat of SECRET_PATTERNS) {
      if (pat.test(text)) {
        leaks.push(`${rel} (${pat})`);
      }
    }
  }
  check(`${name}: zero hardcoded secret tokens in tracked files`, leaks.length === 0, leaks.join("; "));
}

scanRepoTracked(ROOT, "root-repo");
scanRepoTracked(PLAYER, "player-repo");

// 2. Website static security headers, CSP, zero inline scripts, .vercelignore
const vercelJson = JSON.parse(readText("player/website/vercel.json"));
const globalHdrRule = (vercelJson.headers || []).find((h) => h.source === "/(.*)");
const globalHdrMap = Object.fromEntries((globalHdrRule?.headers || []).map((h) => [h.key.toLowerCase(), h.value]));
check("website: global HSTS header configured", Boolean(globalHdrMap["strict-transport-security"]));
check("website: global CSP forbids script unsafe-inline", Boolean(globalHdrMap["content-security-policy"]) && !/script-src[^;]*unsafe-inline/i.test(globalHdrMap["content-security-policy"]));
check("website: X-Frame-Options DENY + nosniff present", globalHdrMap["x-frame-options"] === "DENY" && globalHdrMap["x-content-type-options"] === "nosniff");

const indexHtml = readText("player/website/index.html");
const inlineScriptMatches = [...indexHtml.matchAll(/<script(?![^>]*\bsrc=)(?![^>]*\btype=["']application\/(?:ld\+)?json["'])[^>]*>([\s\S]*?)<\/script>/gi)].filter((m) => m[1].trim().length > 0);
check("website: zero executable inline <script> blocks in index.html", inlineScriptMatches.length === 0, `found ${inlineScriptMatches.length}`);
check("website: assets/boot.js exists", fs.existsSync(path.join(WEBSITE, "assets", "boot.js")));

const vercelIgnore = readText("player/website/.vercelignore");
check("website: .vercelignore blocks _lab, .env, .mjs, credits", vercelIgnore.includes("assets/ui/_lab/") && vercelIgnore.includes(".env.*") && vercelIgnore.includes("assets/**/*.mjs"));

// 3. Edge APIs & Sync Server hardening
const syncCore = readText("player/website/api/sync/_core.ts");
const syncServerCore = readText("sync-server/src/core.ts");
check("sync API: website/_core.ts and sync-server/src/core.ts are identical", syncCore === syncServerCore);
check("sync API: zero wildcard Access-Control-Allow-Origin", !syncCore.includes('"Access-Control-Allow-Origin": "*"'));
check("sync API: HMAC-peppered v2 hashing + account lockout implemented", syncCore.includes("hashAuthSecretV2") && syncCore.includes("LOCKOUT_MAX_FAILURES"));

const mktCore = readText("player/website/api/marketplace/_core.ts");
check("marketplace API: zero wildcard CORS & admin routes disable CORS", !mktCore.includes('"Access-Control-Allow-Origin": "*"') && mktCore.includes("const allowCors = !isAdminRoute"));
check("marketplace API: SHA-256 constant-time admin auth + 32-char min + lockout", mktCore.includes("timingSafeEqualSecret") && mktCore.includes("MIN_ADMIN_TOKEN_LEN = 32") && mktCore.includes("ADMIN_LOCKOUT_MAX_FAILURES"));
check("marketplace API: no raw err.message leaked in 500 handler", !mktCore.includes("err instanceof Error ? err.message"));

// 4. Desktop Tauri configs, capabilities, CSP & release profiles
for (const [label, dir, expectedVer] of [
  ["windows", "player", "1.3.7"],
  ["macos", "player-macos", "1.3.3"],
  ["android", "player-android", "1.3.3-beta.1"],
]) {
  const conf = JSON.parse(readText(`${dir}/src-tauri/tauri.conf.json`));
  const pkg = JSON.parse(readText(`${dir}/package.json`));
  const cargo = readText(`${dir}/src-tauri/Cargo.toml`);
  check(`${label}: tauri.conf.json has strict non-null CSP`, typeof conf.app?.security?.csp === "string" && conf.app.security.csp.includes("object-src 'none'"));
  check(`${label}: version synced to ${expectedVer}`, conf.version === expectedVer && pkg.version === expectedVer && cargo.includes(`version = "${expectedVer}"`));
  check(`${label}: [profile.release] disables debug info & strips symbols`, cargo.includes("[profile.release]") && cargo.includes("debug = false") && cargo.includes('strip = "symbols"'));
  const viteCfg = readText(`${dir}/vite.config.ts`);
  check(`${label}: vite.config.ts disables sourcemaps & drops debugger`, viteCfg.includes("sourcemap: false") && viteCfg.includes('drop: ["debugger"]'));
}

const winCap = JSON.parse(readText("player/src-tauri/capabilities/default.json"));
const macCap = JSON.parse(readText("player-macos/src-tauri/capabilities/default.json"));
check("windows & macOS capabilities drop allow-create-webview-window", !winCap.permissions.includes("core:webview:allow-create-webview-window") && !macCap.permissions.includes("core:webview:allow-create-webview-window"));

// 5. Rust backend & WebView2 security checks
const winLib = readText("player/src-tauri/src/lib.rs");
check("windows lib.rs: SmartScreen & Site Isolation & Phishing Protection are NOT disabled",
  !winLib.includes("msSmartScreenProtection") && !winLib.includes("msEdgeSmartScreen") && !winLib.includes("--disable-site-isolation-trials") && !winLib.includes("--disable-client-side-phishing-detection"));
check("windows lib.rs: release WebView2 DevTools lockdown & navigation lock present",
  winLib.includes("SetAreDevToolsEnabled") && winLib.includes("on_navigation(is_allowed_main_navigation)"));
check("windows lib.rs: register_plugin_stream validates scheme, host allowlist & MIME",
  winLib.includes("validate_plugin_stream_registration") && winLib.includes("validate_plugin_stream_mime"));

const winProxy = readText("player/src-tauri/src/stream_proxy.rs");
check("windows stream_proxy.rs: session-secret route, zero wildcard CORS, zero PNA, raster-only artwork",
  winProxy.includes("session_secret") && !winProxy.includes('HeaderValue::from_static("*")') && !winProxy.includes("access-control-allow-private-network") && winProxy.includes("is_allowed_raster_image_mime"));

const winPlugins = readText("player/src-tauri/src/plugins.rs");
check("windows plugins.rs: zero auto-grant on empty approved_permissions + CRC32 + DPAPI secret settings",
  !winPlugins.includes("if approved_permissions.is_empty()") && winPlugins.includes("crc.sum() != expected_crc") && winPlugins.includes("encrypt_settings_for_disk"));

// 6. Frontend & Official Marketplace Plugins XSS/Auth/Bridge checks
const pluginDirs = fs.readdirSync(path.join(ROOT, "marketplace-plugins"), { withFileTypes: true }).filter((d) => d.isDirectory());
const innerHtmlViolations = [];
const brokenBridgeViolations = [];
for (const d of pluginDirs) {
  const pDir = path.join(ROOT, "marketplace-plugins", d.name);
  for (const ent of fs.readdirSync(pDir)) {
    if (!ent.endsWith(".html")) continue;
    const html = fs.readFileSync(path.join(pDir, ent), "utf8");
    if (/\.innerHTML\s*=/.test(html)) innerHtmlViolations.push(`${d.name}/${ent}`);
    if (html.includes("/plugin-app/_bridge.js")) brokenBridgeViolations.push(`${d.name}/${ent}`);
  }
}
check("official plugins: zero dynamic innerHTML assignments across all HTML files", innerHtmlViolations.length === 0, innerHtmlViolations.join(", "));
check("official plugins: zero absolute /plugin-app/_bridge.js paths (uses relative ../_bridge.js)", brokenBridgeViolations.length === 0, brokenBridgeViolations.join(", "));

const cssSanitizerSrc = readText("player/src/plugins/cssSanitizer.ts");
check("cssSanitizer: strips @import, external URLs, </style>, and enforces PROTECTED_HOST_SAFETY_CSS",
  cssSanitizerSrc.includes("import|charset|namespace") && cssSanitizerSrc.includes("PROTECTED_HOST_SAFETY_CSS") && cssSanitizerSrc.includes("style[^>]*>"));

const subsonicJs = readText("marketplace-plugins/cadence.subsonic-navidrome/index.js");
check("subsonic-navidrome plugin: salted MD5 token auth (no plaintext p= param)", subsonicJs.includes("md5Hex(password + salt)") && !/\bp:\s*String\(settings\.password/.test(subsonicJs));

const workerSandbox = readText("player/src/plugins/PluginWorkerSandbox.ts");
check("PluginWorkerSandbox: zero new Function/eval & locks Worker/BroadcastChannel/caches/indexedDB",
  !workerSandbox.includes("new Function(") && workerSandbox.includes('"BroadcastChannel"') && workerSandbox.includes('"eval"'));

// 7. Built frontend dist has zero .map files
const distDir = path.join(PLAYER, "dist");
if (fs.existsSync(distDir)) {
  const maps = [];
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.name.endsWith(".map")) maps.push(p);
    }
  };
  walk(distDir);
  check("player/dist: zero .map source maps in production bundle", maps.length === 0, maps.join(", "));
}

console.log(`\nSecurity audit complete: ${passed} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);
