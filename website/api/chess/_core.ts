// 1v1 Live Multiplayer Chess API Core (Web Standards Request/Response).
// Runs identically on Vercel Edge Functions (with Upstash Redis REST) and Node 22+ tests.

import {
  applyMove,
  hasMatingMaterial,
  INITIAL_FEN,
  oppositeColor,
  parseFen,
  positionHash,
  type Color,
  type PromoPiece,
} from "./_chessEngine";

export type TimeControlId = "1+0" | "3+2" | "5+0" | "10+0";

export const TIME_CONTROLS: Readonly<Record<TimeControlId, { initialMs: number; incMs: number; label: string }>> = {
  "1+0": { initialMs: 60_000, incMs: 0, label: "1+0 Bullet" },
  "3+2": { initialMs: 180_000, incMs: 2_000, label: "3+2 Blitz" },
  "5+0": { initialMs: 300_000, incMs: 0, label: "5+0 Blitz" },
  "10+0": { initialMs: 600_000, incMs: 0, label: "10+0 Rapid" },
};

export const TIME_CONTROL_IDS: ReadonlyArray<TimeControlId> = ["1+0", "3+2", "5+0", "10+0"];

export const QUICK_CHAT_MESSAGES = [
  "Good luck!",
  "Nice move!",
  "Good game!",
  "Thanks!",
  "Rematch?",
] as const;

export type QuickChatMessage = (typeof QUICK_CHAT_MESSAGES)[number];

export const DEFAULT_CHESS_ALLOWED_ORIGINS = [
  "https://cadence-self-omega.vercel.app",
  "http://tauri.localhost",
  "https://tauri.localhost",
  "tauri://localhost",
];

const ROOM_CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const ROOM_CODE_RE = /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{6}$/;
const TICKET_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const MAX_BODY_BYTES = 16 * 1024;
const ROOM_TTL_SEC = 2 * 60 * 60; // 2 hours
const TICKET_TTL_SEC = 120; // 2 minutes
const HEARTBEAT_TTL_SEC = 120;
const DEFAULT_POLL_TIMEOUT_MS = 18_000;
const DEFAULT_POLL_INTERVAL_MS = 250;
const UPSTASH_TIMEOUT_MS = 8_000;
const MAX_CHAT_HISTORY = 20;

const te = new TextEncoder();
const INITIAL_POS_KEY = positionHash(parseFen(INITIAL_FEN));

export interface SeatRecord {
  name: string;
  tokenHash: string;
  lastSeenMs: number;
}

export interface MoveHistoryItem {
  uci: string;
  san: string;
  from: string;
  to: string;
  promo?: PromoPiece;
  by: Color;
  atMs: number;
  fenAfter: string;
  whiteMs: number;
  blackMs: number;
}

export interface QuickChatEntry {
  id: number;
  by: Color;
  text: QuickChatMessage;
  atMs: number;
}

export interface RematchClaimSeat {
  roomCode: string;
  color: Color;
  seatToken: string;
}

export interface InternalRematchClaim {
  roomCode: string;
  byColor: {
    w: RematchClaimSeat;
    b: RematchClaimSeat;
  };
}

export type EndReason =
  | "checkmate"
  | "stalemate"
  | "threefold"
  | "fifty_move"
  | "insufficient_material"
  | "timeout"
  | "resign"
  | "agreement";

export interface ChessRoomRecord {
  code: string;
  tc: TimeControlId;
  initialMs: number;
  incMs: number;
  mode: "quick" | "private";
  status: "waiting" | "active" | "finished";
  createdAtMs: number;
  startedAtMs: number | null;
  turnStartedAtMs: number | null;
  rev: number;
  fen: string;
  turn: Color;
  whiteMs: number;
  blackMs: number;
  white: SeatRecord | null;
  black: SeatRecord | null;
  moves: MoveHistoryItem[];
  positionCounts: Record<string, number>;
  winner: Color | "draw" | null;
  endReason: EndReason | null;
  drawOfferBy: Color | null;
  takebackOfferBy: Color | null;
  rematchOfferBy: Color | null;
  rematchRoomCode: string | null;
  rematchClaim?: InternalRematchClaim | null;
  chats: QuickChatEntry[];
  lastMoveAtMs: number | null;
}

export interface PublicSeatView {
  name: string;
  lastSeenMs: number;
  online: boolean;
}

export interface PublicRoomState {
  code: string;
  tc: TimeControlId;
  initialMs: number;
  incMs: number;
  mode: "quick" | "private";
  status: "waiting" | "active" | "finished";
  rev: number;
  fen: string;
  turn: Color;
  serverNowMs: number;
  startedAtMs: number | null;
  turnStartedAtMs: number | null;
  whiteMs: number;
  blackMs: number;
  white: PublicSeatView | null;
  black: PublicSeatView | null;
  moves: MoveHistoryItem[];
  lastMove: MoveHistoryItem | null;
  winner: Color | "draw" | null;
  endReason: EndReason | null;
  drawOfferBy: Color | null;
  takebackOfferBy: Color | null;
  rematchOfferBy: Color | null;
  rematchRoomCode: string | null;
  rematch?: RematchClaimSeat | null;
  chats: QuickChatEntry[];
}

export interface MatchTicketRecord {
  ticketId: string;
  tokenHash: string;
  tc: TimeControlId;
  name: string;
  createdAtMs: number;
  status: "waiting" | "matched" | "cancelled";
  matchedRoomCode?: string;
  matchedColor?: Color;
  matchedSeatToken?: string;
}

export interface EnqueueParams {
  tc: TimeControlId;
  ticketId: string;
  ticketTokenHash: string;
  name: string;
  nowMs: number;
  candidateRoomCode: string;
  myColor: Color;
  mySeatToken: string;
  mySeatHash: string;
  otherColor: Color;
  otherSeatToken: string;
  otherSeatHash: string;
  roomTemplate: ChessRoomRecord;
}

export type EnqueueResult =
  | { matched: false; ticketId: string; queueCount: number }
  | { matched: true; room: ChessRoomRecord; color: Color; seatToken: string };

export interface ChessStats {
  activeRooms: number;
  onlinePlayers: number;
  queues: Record<TimeControlId, number>;
}

export interface ChessStore {
  readonly isPersistent: boolean;
  enqueueOrMatch(params: EnqueueParams): Promise<EnqueueResult>;
  getTicket(ticketId: string): Promise<MatchTicketRecord | null>;
  cancelTicket(ticketId: string): Promise<boolean>;
  getQueueCount(tc: TimeControlId): Promise<number>;
  createRoom(room: ChessRoomRecord): Promise<boolean>;
  getRoom(code: string): Promise<ChessRoomRecord | null>;
  compareAndSwapRoom(
    code: string,
    expectedRev: number,
    nextRoom: ChessRoomRecord,
  ): Promise<{ ok: true } | { ok: false; current: ChessRoomRecord | null }>;
  touchHeartbeat(code: string, color: Color, nowMs: number): Promise<void>;
  getHeartbeats(code: string): Promise<{ w: number; b: number }>;
  getStats(nowMs: number): Promise<ChessStats>;
  incrementRateLimit?(key: string, windowSec: number): Promise<number>;
}

export interface ChessHandlerOptions {
  store: ChessStore;
  allowedOrigins?: string[];
  rateLimitDisabled?: boolean;
  pollTimeoutMs?: number;
  pollIntervalMs?: number;
  now?: () => number;
}

function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, "").toLowerCase();
}

function extractClientIp(req: Request): string {
  const cfIp = req.headers.get("cf-connecting-ip")?.trim();
  if (cfIp) return cfIp;
  const vercelIp = req.headers.get("x-vercel-forwarded-for")?.split(",")[0]?.trim();
  if (vercelIp) return vercelIp;
  const realIp = req.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;
  const xff = req.headers.get("x-forwarded-for");
  if (xff) {
    const parts = xff
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length > 0) return parts[parts.length - 1];
  }
  return "local";
}

export function buildChessSecurityHeaders(
  reqOrigin: string | null,
  allowedOriginsSet: Set<string>,
  extra?: Record<string, string>,
): Headers {
  const h = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
    Vary: "Origin",
  });
  if (reqOrigin && allowedOriginsSet.has(normalizeOrigin(reqOrigin))) {
    h.set("Access-Control-Allow-Origin", reqOrigin.trim());
    h.set("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    h.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
  }
  if (extra) {
    for (const [k, v] of Object.entries(extra)) h.set(k, v);
  }
  return h;
}

function randomBytes(len: number): Uint8Array {
  const buf = new Uint8Array(len);
  crypto.getRandomValues(buf);
  return buf;
}

function toB64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function generateToken(byteLen = 32): string {
  return toB64Url(randomBytes(byteLen));
}

export function generateRoomCode(): string {
  const bytes = randomBytes(6);
  let code = "";
  for (let i = 0; i < 6; i++) {
    code += ROOM_CODE_ALPHABET[bytes[i] & 31];
  }
  return code;
}

async function sha256Hex(input: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", te.encode(input)));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function verifyBearerHash(token: string, expectedHash: string): Promise<boolean> {
  if (!token || !expectedHash || expectedHash.length !== 64) return false;
  const actual = await sha256Hex(token);
  let diff = 0;
  for (let i = 0; i < 64; i++) {
    diff |= actual.charCodeAt(i) ^ expectedHash.charCodeAt(i);
  }
  return diff === 0;
}

function extractBearer(req: Request): string {
  const h = req.headers.get("authorization") || "";
  const m = h.match(/^Bearer\s+(.+)$/i);
  const tok = m ? m[1].trim() : "";
  if (!tok || tok.length < 16 || tok.length > 256) return "";
  return tok;
}

export function sanitizePlayerName(raw: unknown): { ok: true; name: string } | { ok: false; error: string } {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return { ok: true, name: "Guest" };
  }
  if (typeof raw !== "string") {
    return { ok: false, error: "Display name must be a string." };
  }
  const cleaned = raw
    .replace(/[\u0000-\u001F\u007F<>]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 20);
  if (cleaned.length < 2) {
    return { ok: false, error: "Display name must be between 2 and 20 characters." };
  }
  return { ok: true, name: cleaned };
}

function parseTimeControl(raw: unknown): TimeControlId | null {
  if (typeof raw !== "string") return null;
  const norm = raw.trim() as TimeControlId;
  return Object.prototype.hasOwnProperty.call(TIME_CONTROLS, norm) ? norm : null;
}

function normalizeRoomRecord(raw: ChessRoomRecord): ChessRoomRecord {
  // Redis Lua cjson encodes empty tables as {} instead of []; normalize defensively.
  return {
    ...raw,
    moves: Array.isArray(raw.moves) ? raw.moves : [],
    chats: Array.isArray(raw.chats) ? raw.chats : [],
    positionCounts:
      raw.positionCounts && typeof raw.positionCounts === "object" && !Array.isArray(raw.positionCounts)
        ? raw.positionCounts
        : { [INITIAL_POS_KEY]: 1 },
  };
}

function safeJsonParse<T>(raw: unknown): T | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function createBaseRoom(
  code: string,
  tc: TimeControlId,
  mode: "quick" | "private",
  nowMs: number,
  status: "waiting" | "active",
  white: SeatRecord | null,
  black: SeatRecord | null,
): ChessRoomRecord {
  const cfg = TIME_CONTROLS[tc];
  return {
    code,
    tc,
    initialMs: cfg.initialMs,
    incMs: cfg.incMs,
    mode,
    status,
    createdAtMs: nowMs,
    startedAtMs: status === "active" ? nowMs : null,
    turnStartedAtMs: status === "active" ? nowMs : null,
    rev: 1,
    fen: INITIAL_FEN,
    turn: "w",
    whiteMs: cfg.initialMs,
    blackMs: cfg.initialMs,
    white,
    black,
    moves: [],
    positionCounts: { [INITIAL_POS_KEY]: 1 },
    winner: null,
    endReason: null,
    drawOfferBy: null,
    takebackOfferBy: null,
    rematchOfferBy: null,
    rematchRoomCode: null,
    rematchClaim: null,
    chats: [],
    lastMoveAtMs: null,
  };
}

// ---------------------------------------------------------------------------
// In-Memory ChessStore (Unit Tests & Local Dev)
// ---------------------------------------------------------------------------

export class MemoryChessStore implements ChessStore {
  readonly isPersistent = false;
  private queues: Record<TimeControlId, string[]> = {
    "1+0": [],
    "3+2": [],
    "5+0": [],
    "10+0": [],
  };
  private tickets = new Map<string, MatchTicketRecord>();
  private rooms = new Map<string, ChessRoomRecord>();
  private heartbeats = new Map<string, { w: number; b: number }>();
  private rateBuckets = new Map<string, { count: number; resetAt: number }>();

  private pruneTickets(nowMs: number): void {
    const cutoff = nowMs - TICKET_TTL_SEC * 1000;
    for (const [id, t] of this.tickets) {
      if (t.createdAtMs < cutoff) this.tickets.delete(id);
    }
    for (const tc of TIME_CONTROL_IDS) {
      this.queues[tc] = this.queues[tc].filter((id) => {
        const t = this.tickets.get(id);
        return Boolean(t && t.status === "waiting");
      });
    }
  }

  async enqueueOrMatch(params: EnqueueParams): Promise<EnqueueResult> {
    this.pruneTickets(params.nowMs);
    const q = this.queues[params.tc];

    while (q.length > 0) {
      const otherId = q.shift()!;
      const other = this.tickets.get(otherId);
      if (!other || other.status !== "waiting" || other.ticketId === params.ticketId) continue;

      const mySeat: SeatRecord = {
        name: params.name,
        tokenHash: params.mySeatHash,
        lastSeenMs: params.nowMs,
      };
      const otherSeat: SeatRecord = {
        name: other.name,
        tokenHash: params.otherSeatHash,
        lastSeenMs: params.nowMs,
      };
      const room: ChessRoomRecord = structuredClone(params.roomTemplate);
      room.code = params.candidateRoomCode;
      room.white = params.myColor === "w" ? mySeat : otherSeat;
      room.black = params.myColor === "b" ? mySeat : otherSeat;
      room.status = "active";
      room.startedAtMs = params.nowMs;
      room.turnStartedAtMs = params.nowMs;

      this.rooms.set(room.code, structuredClone(room));
      this.heartbeats.set(room.code, { w: params.nowMs, b: params.nowMs });

      other.status = "matched";
      other.matchedRoomCode = room.code;
      other.matchedColor = params.otherColor;
      other.matchedSeatToken = params.otherSeatToken;

      return {
        matched: true,
        room: structuredClone(room),
        color: params.myColor,
        seatToken: params.mySeatToken,
      };
    }

    const ticket: MatchTicketRecord = {
      ticketId: params.ticketId,
      tokenHash: params.ticketTokenHash,
      tc: params.tc,
      name: params.name,
      createdAtMs: params.nowMs,
      status: "waiting",
    };
    this.tickets.set(params.ticketId, ticket);
    q.push(params.ticketId);
    return { matched: false, ticketId: params.ticketId, queueCount: q.length };
  }

  async getTicket(ticketId: string): Promise<MatchTicketRecord | null> {
    const t = this.tickets.get(ticketId);
    return t ? structuredClone(t) : null;
  }

  async cancelTicket(ticketId: string): Promise<boolean> {
    const t = this.tickets.get(ticketId);
    if (!t || t.status !== "waiting") return false;
    t.status = "cancelled";
    this.queues[t.tc] = this.queues[t.tc].filter((id) => id !== ticketId);
    return true;
  }

  async getQueueCount(tc: TimeControlId): Promise<number> {
    return this.queues[tc].filter((id) => this.tickets.get(id)?.status === "waiting").length;
  }

  async createRoom(room: ChessRoomRecord): Promise<boolean> {
    if (this.rooms.has(room.code)) return false;
    this.rooms.set(room.code, structuredClone(room));
    this.heartbeats.set(room.code, {
      w: room.white ? room.createdAtMs : 0,
      b: room.black ? room.createdAtMs : 0,
    });
    return true;
  }

  async getRoom(code: string): Promise<ChessRoomRecord | null> {
    const r = this.rooms.get(code);
    return r ? structuredClone(r) : null;
  }

  async compareAndSwapRoom(
    code: string,
    expectedRev: number,
    nextRoom: ChessRoomRecord,
  ): Promise<{ ok: true } | { ok: false; current: ChessRoomRecord | null }> {
    const cur = this.rooms.get(code) ?? null;
    if (!cur || cur.rev !== expectedRev) {
      return { ok: false, current: cur ? structuredClone(cur) : null };
    }
    this.rooms.set(code, structuredClone(nextRoom));
    return { ok: true };
  }

  async touchHeartbeat(code: string, color: Color, nowMs: number): Promise<void> {
    const cur = this.heartbeats.get(code) ?? { w: 0, b: 0 };
    cur[color] = nowMs;
    this.heartbeats.set(code, cur);
  }

  async getHeartbeats(code: string): Promise<{ w: number; b: number }> {
    const cur = this.heartbeats.get(code);
    return cur ? { ...cur } : { w: 0, b: 0 };
  }

  async getStats(nowMs: number): Promise<ChessStats> {
    this.pruneTickets(nowMs);
    const queues: Record<TimeControlId, number> = {
      "1+0": this.queues["1+0"].length,
      "3+2": this.queues["3+2"].length,
      "5+0": this.queues["5+0"].length,
      "10+0": this.queues["10+0"].length,
    };
    let activeRooms = 0;
    let seatedPlayers = 0;
    for (const r of this.rooms.values()) {
      if (r.status === "active") {
        activeRooms += 1;
        seatedPlayers += (r.white ? 1 : 0) + (r.black ? 1 : 0);
      } else if (r.status === "waiting") {
        seatedPlayers += (r.white ? 1 : 0) + (r.black ? 1 : 0);
      }
    }
    const queuedTotal = queues["1+0"] + queues["3+2"] + queues["5+0"] + queues["10+0"];
    return { activeRooms, onlinePlayers: seatedPlayers + queuedTotal, queues };
  }

  async incrementRateLimit(key: string, windowSec: number): Promise<number> {
    const now = Date.now();
    if (this.rateBuckets.size > 4096) {
      for (const [k, v] of this.rateBuckets) {
        if (v.resetAt <= now) this.rateBuckets.delete(k);
      }
    }
    const cur = this.rateBuckets.get(key);
    if (!cur || cur.resetAt <= now) {
      this.rateBuckets.set(key, { count: 1, resetAt: now + windowSec * 1000 });
      return 1;
    }
    cur.count += 1;
    return cur.count;
  }
}

// ---------------------------------------------------------------------------
// Upstash Redis REST ChessStore (Production Vercel Edge)
// ---------------------------------------------------------------------------

const QUEUE_KEY = (tc: TimeControlId) => `cadence:chess:q:${tc}`;
const TICKET_PREFIX = "cadence:chess:ticket:";
const TICKET_KEY = (id: string) => `${TICKET_PREFIX}${id}`;
const ROOM_KEY = (code: string) => `cadence:chess:room:${code}`;
const HB_KEY = (code: string, color: Color) => `cadence:chess:hb:${code}:${color}`;
const ACTIVE_ROOMS_ZSET = "cadence:chess:rooms";

export class UpstashChessStore implements ChessStore {
  readonly isPersistent = true;
  private baseUrl: string;
  private token: string;

  constructor(baseUrl: string, token: string) {
    const normalized = baseUrl.trim().replace(/\/+$/, "");
    if (!normalized.startsWith("https://")) {
      throw new Error("Chess KV URL must use HTTPS");
    }
    this.baseUrl = normalized;
    this.token = token;
  }

  private async cmd(args: Array<string | number>): Promise<unknown> {
    const res = await fetch(this.baseUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(UPSTASH_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`Chess KV HTTP ${res.status}`);
    const body = (await res.json()) as { result?: unknown; error?: string };
    if (body.error) throw new Error(body.error);
    return body.result ?? null;
  }

  async enqueueOrMatch(params: EnqueueParams): Promise<EnqueueResult> {
    const waitingTicket: MatchTicketRecord = {
      ticketId: params.ticketId,
      tokenHash: params.ticketTokenHash,
      tc: params.tc,
      name: params.name,
      createdAtMs: params.nowMs,
      status: "waiting",
    };

    const script = `
      local qKey = KEYS[1]
      local myTicketKey = KEYS[2]
      local newRoomKey = KEYS[3]
      local roomsZset = KEYS[4]

      local myTicketId = ARGV[1]
      local myTicketJson = ARGV[2]
      local myName = ARGV[3]
      local myColor = ARGV[4]
      local mySeatHash = ARGV[5]
      local otherColor = ARGV[6]
      local otherSeatToken = ARGV[7]
      local otherSeatHash = ARGV[8]
      local roomTemplateJson = ARGV[9]
      local roomCode = ARGV[10]
      local nowMs = tonumber(ARGV[11])
      local ticketPrefix = ARGV[12]
      local ticketTtl = tonumber(ARGV[13])
      local roomTtl = tonumber(ARGV[14])

      local maxScan = 32
      for _ = 1, maxScan do
        local candId = redis.call('LPOP', qKey)
        if not candId then break end
        if candId ~= myTicketId then
          local candKey = ticketPrefix .. candId
          local candRaw = redis.call('GET', candKey)
          if candRaw then
            local ok, cand = pcall(cjson.decode, candRaw)
            if ok and type(cand) == 'table' and cand.status == 'waiting' then
              local room = cjson.decode(roomTemplateJson)
              local mySeat = { name = myName, tokenHash = mySeatHash, lastSeenMs = nowMs }
              local otherSeat = { name = cand.name, tokenHash = otherSeatHash, lastSeenMs = nowMs }
              if myColor == 'w' then
                room.white = mySeat
                room.black = otherSeat
              else
                room.white = otherSeat
                room.black = mySeat
              end
              room.status = 'active'
              room.startedAtMs = nowMs
              room.turnStartedAtMs = nowMs
              local encodedRoom = cjson.encode(room)
              redis.call('SET', newRoomKey, encodedRoom, 'EX', roomTtl)
              redis.call('ZADD', roomsZset, nowMs, roomCode)
              redis.call('EXPIRE', roomsZset, roomTtl)

              cand.status = 'matched'
              cand.matchedRoomCode = roomCode
              cand.matchedColor = otherColor
              cand.matchedSeatToken = otherSeatToken
              redis.call('SET', candKey, cjson.encode(cand), 'EX', ticketTtl)
              return {'MATCHED', encodedRoom}
            end
          end
        end
      end

      redis.call('SET', myTicketKey, myTicketJson, 'EX', ticketTtl)
      redis.call('RPUSH', qKey, myTicketId)
      redis.call('EXPIRE', qKey, ticketTtl)
      local qlen = redis.call('LLEN', qKey)
      return {'WAITING', tostring(qlen)}
    `;

    const res = (await this.cmd([
      "EVAL",
      script,
      4,
      QUEUE_KEY(params.tc),
      TICKET_KEY(params.ticketId),
      ROOM_KEY(params.candidateRoomCode),
      ACTIVE_ROOMS_ZSET,
      params.ticketId,
      JSON.stringify(waitingTicket),
      params.name,
      params.myColor,
      params.mySeatHash,
      params.otherColor,
      params.otherSeatToken,
      params.otherSeatHash,
      JSON.stringify(params.roomTemplate),
      params.candidateRoomCode,
      String(params.nowMs),
      TICKET_PREFIX,
      String(TICKET_TTL_SEC),
      String(ROOM_TTL_SEC),
    ])) as [string, string];

    if (Array.isArray(res) && res[0] === "MATCHED") {
      const parsed = safeJsonParse<ChessRoomRecord>(res[1]);
      if (!parsed) throw new Error("Failed to decode matched room");
      const room = normalizeRoomRecord(parsed);
      return {
        matched: true,
        room,
        color: params.myColor,
        seatToken: params.mySeatToken,
      };
    }

    const qCount = Array.isArray(res) ? Math.max(1, Number(res[1]) || 1) : 1;
    return { matched: false, ticketId: params.ticketId, queueCount: qCount };
  }

  async getTicket(ticketId: string): Promise<MatchTicketRecord | null> {
    const raw = await this.cmd(["GET", TICKET_KEY(ticketId)]);
    return safeJsonParse<MatchTicketRecord>(raw);
  }

  async cancelTicket(ticketId: string): Promise<boolean> {
    const script = `
      local raw = redis.call('GET', KEYS[1])
      if not raw then return 0 end
      local ok, t = pcall(cjson.decode, raw)
      if not ok or type(t) ~= 'table' or t.status ~= 'waiting' then return 0 end
      t.status = 'cancelled'
      redis.call('SET', KEYS[1], cjson.encode(t), 'EX', 30)
      redis.call('LREM', 'cadence:chess:q:' .. t.tc, 0, t.ticketId)
      return 1
    `;
    const res = await this.cmd(["EVAL", script, 1, TICKET_KEY(ticketId)]);
    return Number(res) === 1;
  }

  async getQueueCount(tc: TimeControlId): Promise<number> {
    const res = await this.cmd(["LLEN", QUEUE_KEY(tc)]);
    const n = Number(res);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  }

  async createRoom(room: ChessRoomRecord): Promise<boolean> {
    const res = await this.cmd(["SET", ROOM_KEY(room.code), JSON.stringify(room), "NX", "EX", ROOM_TTL_SEC]);
    if (res !== "OK") return false;
    await this.cmd(["ZADD", ACTIVE_ROOMS_ZSET, room.createdAtMs, room.code]);
    await this.cmd(["EXPIRE", ACTIVE_ROOMS_ZSET, ROOM_TTL_SEC]);
    return true;
  }

  async getRoom(code: string): Promise<ChessRoomRecord | null> {
    const raw = await this.cmd(["GET", ROOM_KEY(code)]);
    const parsed = safeJsonParse<ChessRoomRecord>(raw);
    return parsed ? normalizeRoomRecord(parsed) : null;
  }

  async compareAndSwapRoom(
    code: string,
    expectedRev: number,
    nextRoom: ChessRoomRecord,
  ): Promise<{ ok: true } | { ok: false; current: ChessRoomRecord | null }> {
    const script = `
      local cur = redis.call('GET', KEYS[1])
      if not cur then return {0, ''} end
      local ok, decoded = pcall(cjson.decode, cur)
      if not ok or tonumber(decoded.rev) ~= tonumber(ARGV[1]) then
        return {0, cur}
      end
      redis.call('SET', KEYS[1], ARGV[2], 'EX', tonumber(ARGV[3]))
      if ARGV[4] == 'finished' then
        redis.call('ZREM', KEYS[2], ARGV[5])
      else
        redis.call('ZADD', KEYS[2], tonumber(ARGV[6]), ARGV[5])
        redis.call('EXPIRE', KEYS[2], tonumber(ARGV[3]))
      end
      return {1, ''}
    `;
    const res = (await this.cmd([
      "EVAL",
      script,
      2,
      ROOM_KEY(code),
      ACTIVE_ROOMS_ZSET,
      String(expectedRev),
      JSON.stringify(nextRoom),
      String(ROOM_TTL_SEC),
      nextRoom.status,
      code,
      String(nextRoom.lastMoveAtMs || nextRoom.startedAtMs || nextRoom.createdAtMs),
    ])) as [number, string];

    if (Array.isArray(res) && Number(res[0]) === 1) return { ok: true };
    const parsed = Array.isArray(res) ? safeJsonParse<ChessRoomRecord>(res[1]) : null;
    return { ok: false, current: parsed ? normalizeRoomRecord(parsed) : null };
  }

  async touchHeartbeat(code: string, color: Color, nowMs: number): Promise<void> {
    await this.cmd(["SET", HB_KEY(code, color), String(nowMs), "EX", HEARTBEAT_TTL_SEC]);
  }

  async getHeartbeats(code: string): Promise<{ w: number; b: number }> {
    const res = await this.cmd(["MGET", HB_KEY(code, "w"), HB_KEY(code, "b")]);
    if (!Array.isArray(res)) return { w: 0, b: 0 };
    const w = Number(res[0]);
    const b = Number(res[1]);
    return {
      w: Number.isFinite(w) && w > 0 ? w : 0,
      b: Number.isFinite(b) && b > 0 ? b : 0,
    };
  }

  async getStats(nowMs: number): Promise<ChessStats> {
    const cutoff = nowMs - ROOM_TTL_SEC * 1000;
    await this.cmd(["ZREMRANGEBYSCORE", ACTIVE_ROOMS_ZSET, "-inf", cutoff]).catch(() => {});
    const [activeRaw, q1, q3, q5, q10] = await Promise.all([
      this.cmd(["ZCARD", ACTIVE_ROOMS_ZSET]),
      this.getQueueCount("1+0"),
      this.getQueueCount("3+2"),
      this.getQueueCount("5+0"),
      this.getQueueCount("10+0"),
    ]);
    const activeRooms = Number.isFinite(Number(activeRaw)) ? Math.max(0, Math.floor(Number(activeRaw))) : 0;
    const queues: Record<TimeControlId, number> = { "1+0": q1, "3+2": q3, "5+0": q5, "10+0": q10 };
    const queuedTotal = q1 + q3 + q5 + q10;
    return {
      activeRooms,
      onlinePlayers: activeRooms * 2 + queuedTotal,
      queues,
    };
  }

  async incrementRateLimit(key: string, windowSec: number): Promise<number> {
    const script = `
      local c = redis.call('INCR', KEYS[1])
      if c == 1 then
        redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))
      end
      return c
    `;
    const res = await this.cmd(["EVAL", script, 1, `cadence:chess:rl:${key}`, String(windowSec)]);
    const n = Number(res);
    return Number.isFinite(n) ? n : 1;
  }
}

// ---------------------------------------------------------------------------
// HTTP Handler Core
// ---------------------------------------------------------------------------

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function rebuildPositionCounts(moves: ReadonlyArray<MoveHistoryItem>): Record<string, number> {
  const counts: Record<string, number> = { [INITIAL_POS_KEY]: 1 };
  for (const m of moves) {
    const key = positionHash(parseFen(m.fenAfter));
    counts[key] = (counts[key] || 0) + 1;
  }
  return counts;
}

export function createChessHandler(opts: ChessHandlerOptions): (req: Request) => Promise<Response> {
  const {
    store,
    rateLimitDisabled = false,
    pollTimeoutMs = DEFAULT_POLL_TIMEOUT_MS,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    now = () => Date.now(),
  } = opts;

  const allowedOriginsSet = new Set(
    (opts.allowedOrigins && opts.allowedOrigins.length > 0
      ? opts.allowedOrigins
      : DEFAULT_CHESS_ALLOWED_ORIGINS
    ).map(normalizeOrigin),
  );

  const localBuckets = new Map<string, { count: number; resetAt: number }>();

  const localIncrement = (key: string, windowSec: number): number => {
    const ts = now();
    if (localBuckets.size > 4096) {
      for (const [k, v] of localBuckets) {
        if (v.resetAt <= ts) localBuckets.delete(k);
      }
    }
    const cur = localBuckets.get(key);
    if (!cur || cur.resetAt <= ts) {
      localBuckets.set(key, { count: 1, resetAt: ts + windowSec * 1000 });
      return 1;
    }
    cur.count += 1;
    return cur.count;
  };

  const checkRate = async (key: string, limit: number, windowSec = 60): Promise<boolean> => {
    if (rateLimitDisabled) return true;
    try {
      const count = store.incrementRateLimit
        ? await store.incrementRateLimit(key, windowSec)
        : localIncrement(key, windowSec);
      return count <= limit;
    } catch {
      return localIncrement(key, windowSec) <= limit;
    }
  };

  const toPublicState = async (room: ChessRoomRecord, viewerColor: Color | null): Promise<PublicRoomState> => {
    const ts = now();
    const hb = await store.getHeartbeats(room.code).catch(() => ({ w: 0, b: 0 }));
    const whiteSeen = Math.max(room.white?.lastSeenMs || 0, hb.w);
    const blackSeen = Math.max(room.black?.lastSeenMs || 0, hb.b);

    let whiteMs = room.whiteMs;
    let blackMs = room.blackMs;
    if (room.status === "active" && room.turnStartedAtMs !== null) {
      const elapsed = Math.max(0, ts - room.turnStartedAtMs);
      if (room.turn === "w") whiteMs = Math.max(0, whiteMs - elapsed);
      else blackMs = Math.max(0, blackMs - elapsed);
    }

    const myRematch =
      viewerColor && room.rematchClaim ? room.rematchClaim.byColor[viewerColor] ?? null : null;

    return {
      code: room.code,
      tc: room.tc,
      initialMs: room.initialMs,
      incMs: room.incMs,
      mode: room.mode,
      status: room.status,
      rev: room.rev,
      fen: room.fen,
      turn: room.turn,
      serverNowMs: ts,
      startedAtMs: room.startedAtMs,
      turnStartedAtMs: room.turnStartedAtMs,
      whiteMs,
      blackMs,
      white: room.white
        ? {
            name: room.white.name,
            lastSeenMs: whiteSeen,
            online: ts - whiteSeen < 35_000,
          }
        : null,
      black: room.black
        ? {
            name: room.black.name,
            lastSeenMs: blackSeen,
            online: ts - blackSeen < 35_000,
          }
        : null,
      moves: room.moves,
      lastMove: room.moves.length > 0 ? room.moves[room.moves.length - 1] : null,
      winner: room.winner,
      endReason: room.endReason,
      drawOfferBy: room.drawOfferBy,
      takebackOfferBy: room.takebackOfferBy,
      rematchOfferBy: room.rematchOfferBy,
      rematchRoomCode: room.rematchRoomCode,
      rematch: myRematch,
      chats: room.chats,
    };
  };

  const maybeFinalizeTimeout = async (room: ChessRoomRecord): Promise<ChessRoomRecord> => {
    if (room.status !== "active" || room.turnStartedAtMs === null) return room;
    const ts = now();
    const elapsed = Math.max(0, ts - room.turnStartedAtMs);
    const activeRemaining = (room.turn === "w" ? room.whiteMs : room.blackMs) - elapsed;
    if (activeRemaining > 0) return room;

    const winnerCandidate = oppositeColor(room.turn);
    const boardState = parseFen(room.fen);
    const winner: Color | "draw" = hasMatingMaterial(boardState.board, winnerCandidate) ? winnerCandidate : "draw";

    const timedOut: ChessRoomRecord = {
      ...room,
      status: "finished",
      whiteMs: room.turn === "w" ? 0 : room.whiteMs,
      blackMs: room.turn === "b" ? 0 : room.blackMs,
      winner,
      endReason: "timeout",
      drawOfferBy: null,
      takebackOfferBy: null,
      rev: room.rev + 1,
    };

    const cas = await store.compareAndSwapRoom(room.code, room.rev, timedOut);
    if (cas.ok) return timedOut;
    return cas.current ?? timedOut;
  };

  const authenticateSeat = async (
    room: ChessRoomRecord,
    token: string,
  ): Promise<Color | null> => {
    if (!token) return null;
    if (room.white && (await verifyBearerHash(token, room.white.tokenHash))) return "w";
    if (room.black && (await verifyBearerHash(token, room.black.tokenHash))) return "b";
    return null;
  };

  const allocateUniqueRoom = async (
    tc: TimeControlId,
    mode: "quick" | "private",
    status: "waiting" | "active",
    white: SeatRecord | null,
    black: SeatRecord | null,
  ): Promise<ChessRoomRecord | null> => {
    for (let attempt = 0; attempt < 6; attempt++) {
      const code = generateRoomCode();
      const room = createBaseRoom(code, tc, mode, now(), status, white, black);
      if (await store.createRoom(room)) return room;
    }
    return null;
  };

  return async function handleChess(req: Request): Promise<Response> {
    const reqOrigin = req.headers.get("origin");
    const headersFor = (extra?: Record<string, string>) =>
      buildChessSecurityHeaders(reqOrigin, allowedOriginsSet, extra);

    const jsonRes = (body: unknown, status = 200, extra?: Record<string, string>): Response =>
      new Response(JSON.stringify(body), { status, headers: headersFor(extra) });

    if (req.method === "OPTIONS") {
      if (reqOrigin && !allowedOriginsSet.has(normalizeOrigin(reqOrigin))) {
        return jsonRes({ error: "Origin not allowed." }, 403);
      }
      return new Response(null, { status: 204, headers: headersFor() });
    }

    const readJsonBody = async (): Promise<
      { ok: true; data: Record<string, unknown> } | { ok: false; resp: Response }
    > => {
      const cl = Number(req.headers.get("content-length") || "0");
      if (Number.isFinite(cl) && cl > MAX_BODY_BYTES) {
        return { ok: false, resp: jsonRes({ error: "Request body exceeds size limit." }, 413) };
      }
      let buf: Uint8Array;
      if (req.body && typeof req.body.getReader === "function") {
        const reader = req.body.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            total += value.byteLength;
            if (total > MAX_BODY_BYTES) {
              void reader.cancel().catch(() => {});
              return { ok: false, resp: jsonRes({ error: "Request body exceeds size limit." }, 413) };
            }
            chunks.push(value);
          }
        } finally {
          reader.releaseLock();
        }
        buf = new Uint8Array(total);
        let offset = 0;
        for (const c of chunks) {
          buf.set(c, offset);
          offset += c.byteLength;
        }
      } else {
        buf = new Uint8Array(await req.arrayBuffer());
        if (buf.byteLength > MAX_BODY_BYTES) {
          return { ok: false, resp: jsonRes({ error: "Request body exceeds size limit." }, 413) };
        }
      }
      if (buf.byteLength === 0) return { ok: true, data: {} };
      try {
        const parsed = JSON.parse(new TextDecoder().decode(buf));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return { ok: false, resp: jsonRes({ error: "Invalid JSON object body." }, 400) };
        }
        return { ok: true, data: parsed as Record<string, unknown> };
      } catch {
        return { ok: false, resp: jsonRes({ error: "Malformed JSON body." }, 400) };
      }
    };

    try {
      const url = new URL(req.url);
      const cleanPath = url.pathname.replace(/^\/api\/chess/, "").replace(/\/+$/, "") || "/";
      const ip = extractClientIp(req);

      // GET /v1/health
      if (req.method === "GET" && (cleanPath === "/v1/health" || cleanPath === "/health")) {
        if (!(await checkRate(`health:${ip}`, 90, 60))) {
          return jsonRes({ error: "Rate limit exceeded." }, 429, { "Retry-After": "60" });
        }
        const stats = await store.getStats(now());
        return jsonRes({
          ok: true,
          version: 1,
          redisConfigured: store.isPersistent,
          onlinePlayers: stats.onlinePlayers,
          activeRooms: stats.activeRooms,
          queues: stats.queues,
        });
      }

      // POST /v1/matchmaking/join
      if (req.method === "POST" && cleanPath === "/v1/matchmaking/join") {
        if (!(await checkRate(`mm-join:${ip}`, 30, 60))) {
          return jsonRes({ error: "Too many matchmaking requests." }, 429, { "Retry-After": "60" });
        }
        const parsed = await readJsonBody();
        if (!parsed.ok) return parsed.resp;
        const tc = parseTimeControl(parsed.data.tc);
        if (!tc) {
          return jsonRes({ error: "Invalid time control (use 1+0, 3+2, 5+0, or 10+0)." }, 400);
        }
        const nameRes = sanitizePlayerName(parsed.data.name);
        if (!nameRes.ok) return jsonRes({ error: nameRes.error }, 400);

        const ts = now();
        const ticketId = generateToken(16);
        const ticketToken = generateToken(32);
        const ticketTokenHash = await sha256Hex(ticketToken);

        const myColor: Color = (randomBytes(1)[0] & 1) === 0 ? "w" : "b";
        const otherColor = oppositeColor(myColor);
        const mySeatToken = generateToken(32);
        const otherSeatToken = generateToken(32);
        const [mySeatHash, otherSeatHash] = await Promise.all([
          sha256Hex(mySeatToken),
          sha256Hex(otherSeatToken),
        ]);
        const candidateRoomCode = generateRoomCode();
        const roomTemplate = createBaseRoom(candidateRoomCode, tc, "quick", ts, "active", null, null);

        const result = await store.enqueueOrMatch({
          tc,
          ticketId,
          ticketTokenHash,
          name: nameRes.name,
          nowMs: ts,
          candidateRoomCode,
          myColor,
          mySeatToken,
          mySeatHash,
          otherColor,
          otherSeatToken,
          otherSeatHash,
          roomTemplate,
        });

        if (result.matched) {
          return jsonRes({
            status: "matched",
            roomCode: result.room.code,
            color: result.color,
            seatToken: result.seatToken,
            state: await toPublicState(result.room, result.color),
          });
        }

        return jsonRes({
          status: "waiting",
          tc,
          ticketId: result.ticketId,
          ticketToken,
          queueCount: result.queueCount,
        });
      }

      // GET /v1/matchmaking/poll?ticketId=...
      if (req.method === "GET" && cleanPath === "/v1/matchmaking/poll") {
        if (!(await checkRate(`mm-poll:${ip}`, 120, 60))) {
          return jsonRes({ error: "Too many matchmaking polls." }, 429, { "Retry-After": "15" });
        }
        const ticketId = (url.searchParams.get("ticketId") || "").trim();
        if (!TICKET_ID_RE.test(ticketId)) {
          return jsonRes({ error: "Missing or invalid ticketId." }, 400);
        }
        const token = extractBearer(req);
        if (!token) return jsonRes({ error: "Missing ticket authorization token." }, 401);

        const initialTicket = await store.getTicket(ticketId);
        if (!initialTicket) return jsonRes({ error: "Matchmaking ticket expired or not found." }, 404);
        if (!(await verifyBearerHash(token, initialTicket.tokenHash))) {
          return jsonRes({ error: "Unauthorized ticket token." }, 401);
        }

        const waitRaw = url.searchParams.get("waitMs");
        const waitParam = waitRaw !== null && waitRaw !== "" ? Number(waitRaw) : Number.NaN;
        const maxWait = Number.isFinite(waitParam)
          ? Math.max(0, Math.min(pollTimeoutMs, Math.floor(waitParam)))
          : pollTimeoutMs;
        const deadline = Date.now() + maxWait;

        let ticket: MatchTicketRecord | null = initialTicket;
        while (true) {
          if (!ticket || ticket.status === "cancelled") {
            return jsonRes({ status: "cancelled" }, 410);
          }
          if (ticket.status === "matched" && ticket.matchedRoomCode && ticket.matchedColor && ticket.matchedSeatToken) {
            const room = await store.getRoom(ticket.matchedRoomCode);
            if (!room) return jsonRes({ error: "Matched room no longer exists." }, 410);
            return jsonRes({
              status: "matched",
              roomCode: room.code,
              color: ticket.matchedColor,
              seatToken: ticket.matchedSeatToken,
              state: await toPublicState(room, ticket.matchedColor),
            });
          }
          if (Date.now() >= deadline) {
            const queueCount = await store.getQueueCount(ticket.tc);
            return jsonRes({
              status: "waiting",
              tc: ticket.tc,
              ticketId: ticket.ticketId,
              queueCount,
            });
          }
          await sleep(Math.min(pollIntervalMs, Math.max(10, deadline - Date.now())));
          ticket = await store.getTicket(ticketId);
        }
      }

      // DELETE /v1/matchmaking/leave
      if (req.method === "DELETE" && cleanPath === "/v1/matchmaking/leave") {
        if (!(await checkRate(`mm-leave:${ip}`, 60, 60))) {
          return jsonRes({ error: "Rate limit exceeded." }, 429, { "Retry-After": "30" });
        }
        let ticketId = (url.searchParams.get("ticketId") || "").trim();
        if (!ticketId) {
          const parsed = await readJsonBody();
          if (parsed.ok && typeof parsed.data.ticketId === "string") {
            ticketId = parsed.data.ticketId.trim();
          }
        }
        if (!TICKET_ID_RE.test(ticketId)) {
          return jsonRes({ error: "Missing or invalid ticketId." }, 400);
        }
        const token = extractBearer(req);
        if (!token) return jsonRes({ error: "Missing ticket authorization token." }, 401);

        const ticket = await store.getTicket(ticketId);
        if (!ticket) return jsonRes({ ok: true, status: "expired" });
        if (!(await verifyBearerHash(token, ticket.tokenHash))) {
          return jsonRes({ error: "Unauthorized ticket token." }, 401);
        }
        const cancelled = await store.cancelTicket(ticketId);
        return jsonRes({ ok: true, cancelled });
      }

      // POST /v1/rooms (Create private 1v1 room)
      if (req.method === "POST" && cleanPath === "/v1/rooms") {
        if (!(await checkRate(`room-create:${ip}`, 25, 60))) {
          return jsonRes({ error: "Too many room creations; wait a moment." }, 429, { "Retry-After": "60" });
        }
        const parsed = await readJsonBody();
        if (!parsed.ok) return parsed.resp;
        const tc = parseTimeControl(parsed.data.tc);
        if (!tc) {
          return jsonRes({ error: "Invalid time control (use 1+0, 3+2, 5+0, or 10+0)." }, 400);
        }
        const nameRes = sanitizePlayerName(parsed.data.name);
        if (!nameRes.ok) return jsonRes({ error: nameRes.error }, 400);

        const prefRaw = String(parsed.data.preferredColor || "random").trim().toLowerCase();
        if (prefRaw !== "w" && prefRaw !== "b" && prefRaw !== "random") {
          return jsonRes({ error: "preferredColor must be 'w', 'b', or 'random'." }, 400);
        }
        const hostColor: Color =
          prefRaw === "w" || prefRaw === "b" ? prefRaw : (randomBytes(1)[0] & 1) === 0 ? "w" : "b";

        const seatToken = generateToken(32);
        const seatHash = await sha256Hex(seatToken);
        const hostSeat: SeatRecord = { name: nameRes.name, tokenHash: seatHash, lastSeenMs: now() };
        const room = await allocateUniqueRoom(
          tc,
          "private",
          "waiting",
          hostColor === "w" ? hostSeat : null,
          hostColor === "b" ? hostSeat : null,
        );
        if (!room) return jsonRes({ error: "Unable to allocate room code." }, 503);

        return jsonRes(
          {
            roomCode: room.code,
            color: hostColor,
            seatToken,
            state: await toPublicState(room, hostColor),
          },
          201,
        );
      }

      // Room-scoped routes: /v1/rooms/:code/(join|poll|move|action)
      const roomMatch = cleanPath.match(/^\/v1\/rooms\/([A-Za-z0-9]+)\/(join|poll|move|action)$/);
      if (roomMatch) {
        const code = roomMatch[1].toUpperCase();
        const sub = roomMatch[2];
        if (!ROOM_CODE_RE.test(code)) {
          return jsonRes({ error: "Invalid room code format." }, 400);
        }

        // POST /v1/rooms/:code/join
        if (sub === "join" && req.method === "POST") {
          if (!(await checkRate(`room-join:${ip}`, 30, 60))) {
            return jsonRes({ error: "Too many join attempts." }, 429, { "Retry-After": "60" });
          }
          const parsed = await readJsonBody();
          if (!parsed.ok) return parsed.resp;
          const nameRes = sanitizePlayerName(parsed.data.name);
          if (!nameRes.ok) return jsonRes({ error: nameRes.error }, 400);

          const seatToken = generateToken(32);
          const seatHash = await sha256Hex(seatToken);

          for (let attempt = 0; attempt < 3; attempt++) {
            const room = await store.getRoom(code);
            if (!room) return jsonRes({ error: "Room not found or expired." }, 404);
            if (room.status !== "waiting") {
              return jsonRes({ error: "Room is already full or finished." }, 409);
            }
            const openColor: Color | null = !room.white ? "w" : !room.black ? "b" : null;
            if (!openColor) return jsonRes({ error: "Room is already full." }, 409);

            const ts = now();
            const joinSeat: SeatRecord = { name: nameRes.name, tokenHash: seatHash, lastSeenMs: ts };
            const nextRoom: ChessRoomRecord = {
              ...room,
              white: openColor === "w" ? joinSeat : room.white,
              black: openColor === "b" ? joinSeat : room.black,
              status: "active",
              startedAtMs: ts,
              turnStartedAtMs: ts,
              rev: room.rev + 1,
            };
            const cas = await store.compareAndSwapRoom(code, room.rev, nextRoom);
            if (cas.ok) {
              await store.touchHeartbeat(code, openColor, ts).catch(() => {});
              return jsonRes({
                roomCode: nextRoom.code,
                color: openColor,
                seatToken,
                state: await toPublicState(nextRoom, openColor),
              });
            }
          }
          return jsonRes({ error: "Room was joined by another player." }, 409);
        }

        // All remaining room routes require a valid seat token
        const token = extractBearer(req);
        if (!token) return jsonRes({ error: "Missing seat authorization token." }, 401);

        const initialRoom = await store.getRoom(code);
        if (!initialRoom) return jsonRes({ error: "Room not found or expired." }, 404);

        const myColor = await authenticateSeat(initialRoom, token);
        if (!myColor) return jsonRes({ error: "Invalid seat token for this room." }, 403);

        // GET /v1/rooms/:code/poll?sinceRev=N
        if (sub === "poll" && req.method === "GET") {
          if (!(await checkRate(`room-poll:${ip}`, 180, 60))) {
            return jsonRes({ error: "Too many poll requests." }, 429, { "Retry-After": "10" });
          }
          const sinceParam = url.searchParams.get("sinceRev");
          const sinceRaw = sinceParam !== null && sinceParam !== "" ? Number(sinceParam) : -1;
          const sinceRev = Number.isFinite(sinceRaw) ? Math.floor(sinceRaw) : -1;
          const waitRaw = url.searchParams.get("waitMs");
          const waitParam = waitRaw !== null && waitRaw !== "" ? Number(waitRaw) : Number.NaN;
          const maxWait = Number.isFinite(waitParam)
            ? Math.max(0, Math.min(pollTimeoutMs, Math.floor(waitParam)))
            : pollTimeoutMs;

          await store.touchHeartbeat(code, myColor, now()).catch(() => {});
          const deadline = Date.now() + maxWait;
          let room: ChessRoomRecord | null = initialRoom;
          let lastHbTouch = Date.now();

          while (true) {
            if (!room) return jsonRes({ error: "Room expired." }, 404);
            room = await maybeFinalizeTimeout(room);

            if (room.rev > sinceRev || Date.now() >= deadline) {
              return jsonRes({
                changed: room.rev > sinceRev,
                state: await toPublicState(room, myColor),
              });
            }

            if (Date.now() - lastHbTouch >= 8_000) {
              lastHbTouch = Date.now();
              await store.touchHeartbeat(code, myColor, now()).catch(() => {});
            }

            await sleep(Math.min(pollIntervalMs, Math.max(10, deadline - Date.now())));
            room = await store.getRoom(code);
          }
        }

        // POST /v1/rooms/:code/move
        if (sub === "move" && req.method === "POST") {
          if (!(await checkRate(`room-move:${ip}`, 180, 60))) {
            return jsonRes({ error: "Move rate limit exceeded." }, 429, { "Retry-After": "10" });
          }
          const parsed = await readJsonBody();
          if (!parsed.ok) return parsed.resp;

          const from = typeof parsed.data.from === "string" ? parsed.data.from.trim().toLowerCase() : "";
          const to = typeof parsed.data.to === "string" ? parsed.data.to.trim().toLowerCase() : "";
          const promo = parsed.data.promo !== undefined ? String(parsed.data.promo) : undefined;
          const clientRev = Number(parsed.data.clientRev);
          if (!Number.isInteger(clientRev) || clientRev < 0) {
            return jsonRes({ error: "Missing or invalid clientRev." }, 400);
          }

          let room = await maybeFinalizeTimeout(initialRoom);
          if (room.status !== "active") {
            return jsonRes(
              {
                error: room.status === "waiting" ? "Waiting for opponent to join." : "Game is already finished.",
                state: await toPublicState(room, myColor),
              },
              409,
            );
          }
          if (room.rev !== clientRev) {
            return jsonRes(
              {
                error: "State revision conflict.",
                code: "REV_CONFLICT",
                state: await toPublicState(room, myColor),
              },
              409,
            );
          }
          if (room.turn !== myColor) {
            return jsonRes(
              { error: "It is not your turn.", state: await toPublicState(room, myColor) },
              409,
            );
          }

          const boardState = parseFen(room.fen);
          const applied = applyMove(boardState, from, to, promo, room.positionCounts);
          if (!applied.ok) {
            return jsonRes({ error: applied.error, state: await toPublicState(room, myColor) }, 400);
          }

          const ts = now();
          const elapsed = room.turnStartedAtMs !== null ? Math.max(0, ts - room.turnStartedAtMs) : 0;
          let nextWhiteMs = room.whiteMs;
          let nextBlackMs = room.blackMs;

          if (myColor === "w") {
            nextWhiteMs = Math.max(0, nextWhiteMs - elapsed);
            if (nextWhiteMs === 0) {
              const timedOut = await maybeFinalizeTimeout(room);
              return jsonRes(
                { error: "Clock expired before move was committed.", state: await toPublicState(timedOut, myColor) },
                409,
              );
            }
            if (!applied.outcome) nextWhiteMs += room.incMs;
          } else {
            nextBlackMs = Math.max(0, nextBlackMs - elapsed);
            if (nextBlackMs === 0) {
              const timedOut = await maybeFinalizeTimeout(room);
              return jsonRes(
                { error: "Clock expired before move was committed.", state: await toPublicState(timedOut, myColor) },
                409,
              );
            }
            if (!applied.outcome) nextBlackMs += room.incMs;
          }

          const moveEntry: MoveHistoryItem = {
            uci: applied.uci,
            san: applied.san,
            from: applied.from,
            to: applied.to,
            ...(applied.promo ? { promo: applied.promo } : {}),
            by: myColor,
            atMs: ts,
            fenAfter: applied.fen,
            whiteMs: nextWhiteMs,
            blackMs: nextBlackMs,
          };

          const nextCounts = { ...room.positionCounts };
          nextCounts[applied.positionKey] = (nextCounts[applied.positionKey] || 0) + 1;

          const nextRoom: ChessRoomRecord = {
            ...room,
            rev: room.rev + 1,
            fen: applied.fen,
            turn: applied.state.turn,
            whiteMs: nextWhiteMs,
            blackMs: nextBlackMs,
            turnStartedAtMs: applied.outcome ? null : ts,
            lastMoveAtMs: ts,
            moves: [...room.moves, moveEntry],
            positionCounts: nextCounts,
            status: applied.outcome ? "finished" : "active",
            winner: applied.outcome ? applied.outcome.winner : null,
            endReason: applied.outcome ? applied.outcome.reason : null,
            drawOfferBy: null,
            takebackOfferBy: null,
          };

          const cas = await store.compareAndSwapRoom(code, room.rev, nextRoom);
          if (!cas.ok) {
            return jsonRes(
              {
                error: "Concurrent move conflict.",
                code: "REV_CONFLICT",
                state: cas.current ? await toPublicState(cas.current, myColor) : null,
              },
              409,
            );
          }

          await store.touchHeartbeat(code, myColor, ts).catch(() => {});
          return jsonRes({
            ok: true,
            move: moveEntry,
            state: await toPublicState(nextRoom, myColor),
          });
        }

        // POST /v1/rooms/:code/action
        if (sub === "action" && req.method === "POST") {
          if (!(await checkRate(`room-action:${ip}`, 90, 60))) {
            return jsonRes({ error: "Action rate limit exceeded." }, 429, { "Retry-After": "15" });
          }
          const parsed = await readJsonBody();
          if (!parsed.ok) return parsed.resp;
          const actionType = typeof parsed.data.type === "string" ? parsed.data.type.trim() : "";

          const oppColor = oppositeColor(myColor);
          let room = await maybeFinalizeTimeout(initialRoom);
          const ts = now();

          const commitOrConflict = async (nextRoom: ChessRoomRecord): Promise<Response | null> => {
            const cas = await store.compareAndSwapRoom(code, room.rev, nextRoom);
            if (!cas.ok) {
              return jsonRes(
                {
                  error: "State changed concurrently; retry.",
                  code: "REV_CONFLICT",
                  state: cas.current ? await toPublicState(cas.current, myColor) : null,
                },
                409,
              );
            }
            room = nextRoom;
            await store.touchHeartbeat(code, myColor, ts).catch(() => {});
            return null;
          };

          if (actionType === "resign") {
            if (room.status !== "active") {
              return jsonRes({ error: "Can only resign an active game." }, 409);
            }
            const elapsed = room.turnStartedAtMs !== null ? Math.max(0, ts - room.turnStartedAtMs) : 0;
            const errResp = await commitOrConflict({
              ...room,
              status: "finished",
              whiteMs: room.turn === "w" ? Math.max(0, room.whiteMs - elapsed) : room.whiteMs,
              blackMs: room.turn === "b" ? Math.max(0, room.blackMs - elapsed) : room.blackMs,
              turnStartedAtMs: null,
              winner: oppColor,
              endReason: "resign",
              drawOfferBy: null,
              takebackOfferBy: null,
              rev: room.rev + 1,
            });
            if (errResp) return errResp;
            return jsonRes({ ok: true, state: await toPublicState(room, myColor) });
          }

          if (actionType === "offer_draw") {
            if (room.status !== "active") {
              return jsonRes({ error: "Can only offer draw in an active game." }, 409);
            }
            if (room.drawOfferBy === oppColor) {
              // Mutual draw offer -> accept immediately
              const elapsed = room.turnStartedAtMs !== null ? Math.max(0, ts - room.turnStartedAtMs) : 0;
              const errResp = await commitOrConflict({
                ...room,
                status: "finished",
                whiteMs: room.turn === "w" ? Math.max(0, room.whiteMs - elapsed) : room.whiteMs,
                blackMs: room.turn === "b" ? Math.max(0, room.blackMs - elapsed) : room.blackMs,
                turnStartedAtMs: null,
                winner: "draw",
                endReason: "agreement",
                drawOfferBy: null,
                takebackOfferBy: null,
                rev: room.rev + 1,
              });
              if (errResp) return errResp;
              return jsonRes({ ok: true, state: await toPublicState(room, myColor) });
            }
            const errResp = await commitOrConflict({
              ...room,
              drawOfferBy: myColor,
              rev: room.rev + 1,
            });
            if (errResp) return errResp;
            return jsonRes({ ok: true, state: await toPublicState(room, myColor) });
          }

          if (actionType === "accept_draw") {
            if (room.status !== "active" || room.drawOfferBy !== oppColor) {
              return jsonRes({ error: "No pending draw offer from opponent." }, 409);
            }
            const elapsed = room.turnStartedAtMs !== null ? Math.max(0, ts - room.turnStartedAtMs) : 0;
            const errResp = await commitOrConflict({
              ...room,
              status: "finished",
              whiteMs: room.turn === "w" ? Math.max(0, room.whiteMs - elapsed) : room.whiteMs,
              blackMs: room.turn === "b" ? Math.max(0, room.blackMs - elapsed) : room.blackMs,
              turnStartedAtMs: null,
              winner: "draw",
              endReason: "agreement",
              drawOfferBy: null,
              takebackOfferBy: null,
              rev: room.rev + 1,
            });
            if (errResp) return errResp;
            return jsonRes({ ok: true, state: await toPublicState(room, myColor) });
          }

          if (actionType === "decline_draw") {
            if (room.drawOfferBy !== oppColor && room.drawOfferBy !== myColor) {
              return jsonRes({ ok: true, state: await toPublicState(room, myColor) });
            }
            const errResp = await commitOrConflict({
              ...room,
              drawOfferBy: null,
              rev: room.rev + 1,
            });
            if (errResp) return errResp;
            return jsonRes({ ok: true, state: await toPublicState(room, myColor) });
          }

          if (actionType === "request_takeback") {
            if (room.status !== "active" || room.moves.length === 0) {
              return jsonRes({ error: "No moves available to take back." }, 409);
            }
            const errResp = await commitOrConflict({
              ...room,
              takebackOfferBy: myColor,
              rev: room.rev + 1,
            });
            if (errResp) return errResp;
            return jsonRes({ ok: true, state: await toPublicState(room, myColor) });
          }

          if (actionType === "accept_takeback") {
            if (room.status !== "active" || room.takebackOfferBy !== oppColor || room.moves.length === 0) {
              return jsonRes({ error: "No pending takeback request from opponent." }, 409);
            }
            const lastMove = room.moves[room.moves.length - 1];
            const popCount = lastMove.by === oppColor ? 1 : room.moves.length >= 2 ? 2 : 1;
            const remainingMoves = room.moves.slice(0, room.moves.length - popCount);
            const prev = remainingMoves.length > 0 ? remainingMoves[remainingMoves.length - 1] : null;
            const nextFen = prev ? prev.fenAfter : INITIAL_FEN;
            const nextState = parseFen(nextFen);

            const errResp = await commitOrConflict({
              ...room,
              fen: nextFen,
              turn: nextState.turn,
              moves: remainingMoves,
              positionCounts: rebuildPositionCounts(remainingMoves),
              whiteMs: prev ? prev.whiteMs : room.initialMs,
              blackMs: prev ? prev.blackMs : room.initialMs,
              turnStartedAtMs: ts,
              lastMoveAtMs: prev ? prev.atMs : null,
              drawOfferBy: null,
              takebackOfferBy: null,
              rev: room.rev + 1,
            });
            if (errResp) return errResp;
            return jsonRes({ ok: true, state: await toPublicState(room, myColor) });
          }

          if (actionType === "decline_takeback") {
            if (!room.takebackOfferBy) {
              return jsonRes({ ok: true, state: await toPublicState(room, myColor) });
            }
            const errResp = await commitOrConflict({
              ...room,
              takebackOfferBy: null,
              rev: room.rev + 1,
            });
            if (errResp) return errResp;
            return jsonRes({ ok: true, state: await toPublicState(room, myColor) });
          }

          if (actionType === "offer_rematch" || actionType === "accept_rematch") {
            if (room.status !== "finished" || !room.white || !room.black) {
              return jsonRes({ error: "Rematch is only available after a finished game." }, 409);
            }
            if (room.rematchRoomCode && room.rematchClaim) {
              return jsonRes({
                ok: true,
                state: await toPublicState(room, myColor),
                rematch: room.rematchClaim.byColor[myColor],
              });
            }

            const shouldCreate =
              actionType === "accept_rematch"
                ? room.rematchOfferBy === oppColor
                : room.rematchOfferBy === oppColor;

            if (actionType === "accept_rematch" && room.rematchOfferBy !== oppColor) {
              return jsonRes({ error: "No pending rematch offer from opponent." }, 409);
            }

            if (!shouldCreate) {
              const errResp = await commitOrConflict({
                ...room,
                rematchOfferBy: myColor,
                rev: room.rev + 1,
              });
              if (errResp) return errResp;
              return jsonRes({ ok: true, state: await toPublicState(room, myColor) });
            }

            // Swap colors into a fresh active room!
            const newWhiteToken = generateToken(32);
            const newBlackToken = generateToken(32);
            const [newWhiteHash, newBlackHash] = await Promise.all([
              sha256Hex(newWhiteToken),
              sha256Hex(newBlackToken),
            ]);
            // Old black becomes new white; old white becomes new black
            const newWhiteSeat: SeatRecord = {
              name: room.black.name,
              tokenHash: newWhiteHash,
              lastSeenMs: ts,
            };
            const newBlackSeat: SeatRecord = {
              name: room.white.name,
              tokenHash: newBlackHash,
              lastSeenMs: ts,
            };
            const newRoom = await allocateUniqueRoom(room.tc, room.mode, "active", newWhiteSeat, newBlackSeat);
            if (!newRoom) return jsonRes({ error: "Failed to allocate rematch room." }, 503);

            const rematchClaim: InternalRematchClaim = {
              roomCode: newRoom.code,
              byColor: {
                w: { roomCode: newRoom.code, color: "b", seatToken: newBlackToken },
                b: { roomCode: newRoom.code, color: "w", seatToken: newWhiteToken },
              },
            };

            const errResp = await commitOrConflict({
              ...room,
              rematchOfferBy: null,
              rematchRoomCode: newRoom.code,
              rematchClaim,
              rev: room.rev + 1,
            });
            if (errResp) return errResp;

            const myClaim = rematchClaim.byColor[myColor];
            return jsonRes({
              ok: true,
              state: await toPublicState(room, myColor),
              rematch: myClaim,
              newRoomState: await toPublicState(newRoom, myClaim.color),
            });
          }

          if (actionType === "quick_chat") {
            if (!(await checkRate(`room-chat:${code}:${myColor}`, 12, 60))) {
              return jsonRes({ error: "Quick chat rate limit exceeded." }, 429, { "Retry-After": "10" });
            }
            const msg = typeof parsed.data.message === "string" ? parsed.data.message.trim() : "";
            if (!(QUICK_CHAT_MESSAGES as ReadonlyArray<string>).includes(msg)) {
              return jsonRes({ error: "Quick chat message must be one of the preset phrases." }, 400);
            }
            const nextId = room.chats.length > 0 ? room.chats[room.chats.length - 1].id + 1 : 1;
            const entry: QuickChatEntry = {
              id: nextId,
              by: myColor,
              text: msg as QuickChatMessage,
              atMs: ts,
            };
            const nextChats = [...room.chats, entry].slice(-MAX_CHAT_HISTORY);
            const errResp = await commitOrConflict({
              ...room,
              chats: nextChats,
              rev: room.rev + 1,
            });
            if (errResp) return errResp;
            return jsonRes({ ok: true, chat: entry, state: await toPublicState(room, myColor) });
          }

          return jsonRes({ error: "Unsupported room action type." }, 400);
        }
      }

      return jsonRes({ error: "Chess endpoint not found." }, 404);
    } catch {
      return jsonRes({ error: "Chess service internal error." }, 500);
    }
  };
}
