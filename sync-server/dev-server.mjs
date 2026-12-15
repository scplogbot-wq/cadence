import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { registerEdgeTsHooks } from "../scripts/register-edge-ts.mjs";

registerEdgeTsHooks();
const { createSyncHandler, MemorySyncStorage } = await import("../website/api/sync/_core.ts");

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

export function createFileBackedStorage(filePath) {
  const mem = new MemorySyncStorage();
  if (filePath && fs.existsSync(filePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      mem.importSnapshot(parsed);
    } catch {
      // Start fresh on unreadable state file
    }
  }
  let flushSeq = 0;
  const flush = () => {
    if (!filePath) return;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${++flushSeq}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(mem.exportSnapshot()), { encoding: "utf8", mode: 0o600 });
    try {
      fs.renameSync(tmp, filePath);
    } catch {
      fs.copyFileSync(tmp, filePath);
      try {
        fs.unlinkSync(tmp);
      } catch {
        // Ignore cleanup race
      }
    }
  };
  return {
    getAccount: (u) => mem.getAccount(u),
    createAccountIfAbsent: async (u, r) => {
      const ok = await mem.createAccountIfAbsent(u, r);
      if (ok) flush();
      return ok;
    },
    updateAccount: async (u, rev, next) => {
      const res = await mem.updateAccount(u, rev, next);
      if (res.ok) flush();
      return res;
    },
    deleteAccount: async (u) => {
      await mem.deleteAccount(u);
      flush();
    },
    getSession: (h) => mem.getSession(h),
    putSession: async (h, s, ttl) => {
      await mem.putSession(h, s, ttl);
      flush();
    },
    deleteSession: async (h) => {
      await mem.deleteSession(h);
      flush();
    },
    incrementRateLimit: (k, w) => mem.incrementRateLimit(k, w),
    getRateLimitCount: (k) => mem.getRateLimitCount(k),
    clearRateLimit: (k) => mem.clearRateLimit(k),
  };
}

export async function startSyncDevServer({
  port = 8787,
  host = "127.0.0.1",
  dataFile = null,
  pepper = "cadence-local-dev-pepper-0123456789",
  rateLimitDisabled = false,
} = {}) {
  const isLoopback = LOOPBACK_HOSTS.has(String(host).trim().toLowerCase());
  const effectiveDisableRateLimit = Boolean(rateLimitDisabled) && isLoopback;
  const storage = dataFile ? createFileBackedStorage(dataFile) : new MemorySyncStorage();
  const handle = createSyncHandler({
    storage,
    pepper,
    rateLimitDisabled: effectiveDisableRateLimit,
  });
  let actualPort = port;

  const server = http.createServer(async (req, res) => {
    try {
      const method = req.method || "GET";
      const hasBody = method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
      const chunks = [];
      let total = 0;
      if (hasBody) {
        for await (const chunk of req) {
          total += chunk.length;
          if (total > 2 * 1024 * 1024 + 65536) {
            res.writeHead(413, {
              "Content-Type": "application/json",
              "X-Content-Type-Options": "nosniff",
            });
            res.end(JSON.stringify({ error: "Payload too large" }));
            req.destroy();
            return;
          }
          chunks.push(chunk);
        }
      }
      const url = `http://${host}:${actualPort}${req.url || "/"}`;
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === "string") headers.set(k, v);
        else if (Array.isArray(v)) headers.set(k, v.join(", "));
      }
      const body = hasBody ? Buffer.concat(chunks) : undefined;
      const webReq = new Request(url, { method, headers, body });
      const webRes = await handle(webReq);
      res.writeHead(webRes.status, Object.fromEntries(webRes.headers.entries()));
      const outBuf = Buffer.from(await webRes.arrayBuffer());
      res.end(outBuf);
    } catch {
      res.writeHead(500, {
        "Content-Type": "application/json",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(JSON.stringify({ error: "Internal server error" }));
    }
  });

  await new Promise((resolve) => server.listen(port, host, resolve));
  const addr = server.address();
  actualPort = typeof addr === "object" && addr ? addr.port : port;
  return {
    server,
    url: `http://${host}:${actualPort}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, "/")}` || process.argv[1]?.endsWith("dev-server.mjs")) {
  const port = process.env.PORT !== undefined ? Number(process.env.PORT) : 8787;
  const host = process.env.HOST || "127.0.0.1";
  const dataFile =
    process.env.SYNC_MEMORY_ONLY === "1"
      ? null
      : process.env.SYNC_DATA_FILE || path.resolve(process.cwd(), ".cadence-sync-data.json");
  const rateLimitDisabled = process.env.SYNC_DISABLE_RATE_LIMIT === "1" && LOOPBACK_HOSTS.has(host.toLowerCase());
  startSyncDevServer({ port, host, dataFile, rateLimitDisabled }).then(({ url }) => {
    console.log(`Cadence zero-knowledge sync server listening on ${url} (data: ${dataFile ?? "memory"})`);
  });
}
