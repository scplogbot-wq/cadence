import {
  createMemoizedEdgeHandler,
  digestHex,
  parseAllowedOrigins,
  unwrapVercelRoute,
} from "../_shared/edge";
import { readUpstashEnv } from "../_shared/upstash";
import {
  createMarketplaceHandler,
  DEFAULT_MARKETPLACE_ALLOWED_ORIGINS,
  UpstashMarketplaceStorage,
} from "./_core";

declare const process: { env: Record<string, string | undefined> };

export const config = { runtime: "edge" };

const getMarketplaceHandler = createMemoizedEdgeHandler(
  (
    url: string,
    token: string,
    configured: boolean,
    adminToken: string,
    publicOrigin: string,
    allowedOrigins: string[],
  ) => digestHex(`${url}|${token}|${configured}|${adminToken}|${publicOrigin}|${allowedOrigins.join(",")}`),
  (
    url: string,
    token: string,
    configured: boolean,
    adminToken: string,
    publicOrigin: string,
    allowedOrigins: string[],
  ) =>
    createMarketplaceHandler({
      storage: configured ? new UpstashMarketplaceStorage(url, token) : null,
      storageConfigured: configured,
      adminToken,
      publicOrigin,
      allowedOrigins,
      trustedProxy: "vercel",
    }),
);

export default async function handler(req: Request): Promise<Response> {
  const { req: effectiveReq } = unwrapVercelRoute(req, "/api/marketplace");
  const allowedOrigins = parseAllowedOrigins(process.env.ALLOWED_ORIGINS, DEFAULT_MARKETPLACE_ALLOWED_ORIGINS);
  const { url, token, configured } = readUpstashEnv(process.env);
  const adminToken = (process.env.MARKETPLACE_ADMIN_TOKEN || "").trim();
  const publicOrigin = (process.env.PUBLIC_ORIGIN || "https://cadence-self-omega.vercel.app").trim();

  const mktHandler = await getMarketplaceHandler(
    url,
    token,
    configured,
    adminToken,
    publicOrigin,
    allowedOrigins,
  );
  return mktHandler(effectiveReq);
}
