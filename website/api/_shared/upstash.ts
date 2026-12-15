// Shared Upstash Redis REST client for Vercel Edge handlers and adapter tests.

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface UpstashClientOptions {
  label?: string;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
}

export interface UpstashEnvConfig {
  url: string;
  token: string;
  configured: boolean;
}

const DEFAULT_UPSTASH_TIMEOUT_MS = 8_000;

const RATE_LIMIT_INCR_SCRIPT = `
  local c = redis.call('INCR', KEYS[1])
  if c == 1 then
    redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))
  end
  return c
`;

export function readUpstashEnv(env: Record<string, string | undefined>): UpstashEnvConfig {
  const url = (env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL || "").trim();
  const token = (env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN || "").trim();
  return {
    url,
    token,
    configured: Boolean(url.startsWith("https://") && token),
  };
}

export class UpstashClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly label: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: FetchLike;

  constructor(baseUrl: string, token: string, opts: UpstashClientOptions = {}) {
    const label = opts.label || "Upstash";
    const normalized = baseUrl.trim().replace(/\/+$/, "");
    if (!normalized.startsWith("https://")) {
      throw new Error(`${label} KV URL must use HTTPS`);
    }
    this.baseUrl = normalized;
    this.token = token;
    this.label = label;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_UPSTASH_TIMEOUT_MS;
    this.fetchImpl = opts.fetchImpl ?? ((input, init) => fetch(input, init));
  }

  async cmd(args: Array<string | number>): Promise<unknown> {
    const res = await this.fetchImpl(this.baseUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`${this.label} KV HTTP ${res.status}`);
    const body = (await res.json()) as { result?: unknown; error?: string };
    if (body.error) throw new Error(body.error);
    return body.result ?? null;
  }

  async evalScript(
    script: string,
    keys: string[],
    args: Array<string | number> = [],
  ): Promise<unknown> {
    return this.cmd(["EVAL", script, keys.length, ...keys, ...args]);
  }

  async incrementRateLimit(fullKey: string, windowSec: number): Promise<number> {
    const res = await this.evalScript(RATE_LIMIT_INCR_SCRIPT, [fullKey], [String(windowSec)]);
    const n = Number(res);
    return Number.isFinite(n) ? n : 1;
  }

  async getRateLimitCount(fullKey: string): Promise<number> {
    const raw = await this.cmd(["GET", fullKey]);
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  }

  async clearRateLimit(fullKey: string): Promise<void> {
    await this.cmd(["DEL", fullKey]);
  }
}
