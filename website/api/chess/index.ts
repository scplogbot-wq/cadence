import {
  buildChessSecurityHeaders,
  createChessHandler,
  DEFAULT_CHESS_ALLOWED_ORIGINS,
  UpstashChessStore,
} from "./_core";

declare const process: { env: Record<string, string | undefined> };

export const config = { runtime: "edge" };

const te = new TextEncoder();

async function digestHex(input: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", te.encode(input)));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function parseAllowedOrigins(raw: string | undefined): string[] {
  const extra = (raw || "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return extra.length > 0
    ? [...DEFAULT_CHESS_ALLOWED_ORIGINS, ...extra]
    : DEFAULT_CHESS_ALLOWED_ORIGINS;
}

let cachedKey = "";
let cachedHandler: ((req: Request) => Promise<Response>) | null = null;

export default async function handler(req: Request): Promise<Response> {
  const incomingUrl = new URL(req.url);
  const routeParam = incomingUrl.searchParams.get("__route");
  let effectiveReq = req;
  if (routeParam) {
    incomingUrl.searchParams.delete("__route");
    incomingUrl.pathname = `/api/chess/${routeParam.replace(/^\/+/, "")}`;
    effectiveReq = new Request(incomingUrl.toString(), req);
  }

  const allowedOrigins = parseAllowedOrigins(process.env.ALLOWED_ORIGINS);
  const allowedSet = new Set(allowedOrigins.map((o) => o.trim().replace(/\/+$/, "").toLowerCase()));
  const reqOrigin = req.headers.get("origin");

  const url = (process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || "").trim();
  const token = (process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || "").trim();
  const cleanPath = incomingUrl.pathname.replace(/^\/api\/chess/, "").replace(/\/+$/, "") || "/";

  if (!url.startsWith("https://") || !token) {
    if (req.method === "GET" && (cleanPath === "/v1/health" || cleanPath === "/health")) {
      return new Response(
        JSON.stringify({
          ok: true,
          version: 1,
          redisConfigured: false,
          onlinePlayers: 0,
          activeRooms: 0,
          queues: { "1+0": 0, "3+2": 0, "5+0": 0, "10+0": 0 },
        }),
        {
          status: 200,
          headers: buildChessSecurityHeaders(reqOrigin, allowedSet),
        },
      );
    }
    return new Response(
      JSON.stringify({
        error: "Cadence Live Chess backend is temporarily unavailable.",
        code: "STORAGE_NOT_CONFIGURED",
        redisConfigured: false,
      }),
      {
        status: 503,
        headers: buildChessSecurityHeaders(reqOrigin, allowedSet),
      },
    );
  }

  const cacheKey = await digestHex(`${url}|${token}|${allowedOrigins.join(",")}`);
  if (!cachedHandler || cachedKey !== cacheKey) {
    cachedKey = cacheKey;
    cachedHandler = createChessHandler({
      store: new UpstashChessStore(url, token),
      allowedOrigins,
    });
  }
  return cachedHandler(effectiveReq);
}
