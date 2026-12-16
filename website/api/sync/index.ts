import {
  createMemoizedEdgeHandler,
  digestHex,
  parseAllowedOrigins,
  unwrapVercelRoute,
} from "../_shared/edge";
import { readUpstashEnv } from "../_shared/upstash";
import {
  createSyncHandler,
  DEFAULT_SYNC_ALLOWED_ORIGINS,
  UpstashSyncStorage,
} from "./_core";

declare const process: { env: Record<string, string | undefined> };

export const config = { runtime: "edge" };

const getSyncHandler = createMemoizedEdgeHandler(
  (url: string, token: string, configured: boolean, pepper: string, allowedOrigins: string[]) =>
    digestHex(`${url}|${token}|${configured}|${pepper}|${allowedOrigins.join(",")}`),
  (url: string, token: string, configured: boolean, pepper: string, allowedOrigins: string[]) =>
    createSyncHandler({
      storage: configured ? new UpstashSyncStorage(url, token) : null,
      storageConfigured: configured,
      pepper,
      allowedOrigins,
      requireStrongPepper: true,
      trustedProxy: "vercel",
    }),
);

export default async function handler(req: Request): Promise<Response> {
  const { req: effectiveReq } = unwrapVercelRoute(req, "/api/sync");
  const allowedOrigins = parseAllowedOrigins(process.env.ALLOWED_ORIGINS, DEFAULT_SYNC_ALLOWED_ORIGINS);
  const { url, token, configured } = readUpstashEnv(process.env);
  const envPepper = (process.env.SYNC_PEPPER || "").trim();

  const syncHandler = await getSyncHandler(url, token, configured, envPepper, allowedOrigins);
  return syncHandler(effectiveReq);
}
