import {
  createMemoizedEdgeHandler,
  digestHex,
  parseAllowedOrigins,
  unwrapVercelRoute,
} from "../_shared/edge.ts";
import { readUpstashEnv } from "../_shared/upstash.ts";
import {
  createChessHandler,
  DEFAULT_CHESS_ALLOWED_ORIGINS,
  UpstashChessStore,
} from "./_core.ts";

declare const process: { env: Record<string, string | undefined> };

export const config = { runtime: "edge" };

const getChessHandler = createMemoizedEdgeHandler(
  (url: string, token: string, configured: boolean, allowedOrigins: string[]) =>
    digestHex(`${url}|${token}|${configured}|${allowedOrigins.join(",")}`),
  (url: string, token: string, configured: boolean, allowedOrigins: string[]) =>
    createChessHandler({
      store: configured ? new UpstashChessStore(url, token) : null,
      storageConfigured: configured,
      allowedOrigins,
    }),
);

export default async function handler(req: Request): Promise<Response> {
  const { req: effectiveReq } = unwrapVercelRoute(req, "/api/chess");
  const allowedOrigins = parseAllowedOrigins(process.env.ALLOWED_ORIGINS, DEFAULT_CHESS_ALLOWED_ORIGINS);
  const { url, token, configured } = readUpstashEnv(process.env);

  const chessHandler = await getChessHandler(url, token, configured, allowedOrigins);
  return chessHandler(effectiveReq);
}
