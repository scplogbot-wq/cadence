// Pure TypeScript FIDE Chess Rules Engine (zero external dependencies).
// Runs identically on Vercel Edge Functions and Node 22+.

export type Color = "w" | "b";
export type PieceType = "p" | "n" | "b" | "r" | "q" | "k";
export type PromoPiece = "q" | "r" | "b" | "n";

export interface Piece {
  c: Color;
  t: PieceType;
}

export interface CastlingRights {
  K: boolean;
  Q: boolean;
  k: boolean;
  q: boolean;
}

export interface BoardState {
  board: Array<Piece | null>; // 64 squares, 0 = a8 .. 63 = h1
  turn: Color;
  castling: CastlingRights;
  ep: number; // -1 or target square 0..63
  halfmove: number;
  fullmove: number;
}

export interface MoveSpec {
  from: number;
  to: number;
  promo?: PromoPiece;
  flag?: "ep" | "castleK" | "castleQ" | "double" | "promo";
}

export type TerminalReason =
  | "checkmate"
  | "stalemate"
  | "threefold"
  | "fifty_move"
  | "insufficient_material";

export interface GameOutcome {
  status: "finished";
  winner: Color | "draw";
  reason: TerminalReason;
}

export interface AppliedMoveResult {
  ok: true;
  state: BoardState;
  fen: string;
  positionKey: string;
  uci: string;
  san: string;
  from: string;
  to: string;
  promo?: PromoPiece;
  captured: PieceType | null;
  inCheck: boolean;
  outcome: GameOutcome | null;
}

export const INITIAL_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

const FILES = "abcdefgh";
const RANKS = "87654321";
const PROMO_SET = new Set<string>(["q", "r", "b", "n"]);
const KNIGHT_OFFSETS: ReadonlyArray<readonly [number, number]> = [
  [-2, -1],
  [-2, 1],
  [-1, -2],
  [-1, 2],
  [1, -2],
  [1, 2],
  [2, -1],
  [2, 1],
];
const KING_OFFSETS: ReadonlyArray<readonly [number, number]> = [
  [-1, -1],
  [-1, 0],
  [-1, 1],
  [0, -1],
  [0, 1],
  [1, -1],
  [1, 0],
  [1, 1],
];
const BISHOP_DIRS: ReadonlyArray<readonly [number, number]> = [
  [-1, -1],
  [-1, 1],
  [1, -1],
  [1, 1],
];
const ROOK_DIRS: ReadonlyArray<readonly [number, number]> = [
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1],
];

export function oppositeColor(c: Color): Color {
  return c === "w" ? "b" : "w";
}

export function sqToIndex(sq: string): number {
  if (typeof sq !== "string" || sq.length !== 2) return -1;
  const f = FILES.indexOf(sq[0].toLowerCase());
  const r = RANKS.indexOf(sq[1]);
  if (f < 0 || r < 0) return -1;
  return r * 8 + f;
}

export function indexToSq(idx: number): string {
  if (!Number.isInteger(idx) || idx < 0 || idx > 63) return "";
  return FILES[idx & 7] + RANKS[idx >> 3];
}

export function cloneState(state: BoardState): BoardState {
  return {
    board: state.board.map((p) => (p ? { c: p.c, t: p.t } : null)),
    turn: state.turn,
    castling: { ...state.castling },
    ep: state.ep,
    halfmove: state.halfmove,
    fullmove: state.fullmove,
  };
}

export function parseFen(fen: string): BoardState {
  if (typeof fen !== "string") throw new Error("Invalid FEN");
  const parts = fen.trim().split(/\s+/);
  if (parts.length < 4 || parts.length > 6) throw new Error("Invalid FEN field count");

  const rows = parts[0].split("/");
  if (rows.length !== 8) throw new Error("Invalid FEN ranks");

  const board: Array<Piece | null> = new Array(64).fill(null);
  let whiteKings = 0;
  let blackKings = 0;

  for (let r = 0; r < 8; r++) {
    let c = 0;
    for (const ch of rows[r]) {
      if (ch >= "1" && ch <= "8") {
        c += ch.charCodeAt(0) - 48;
      } else {
        const lower = ch.toLowerCase();
        if (lower !== "p" && lower !== "n" && lower !== "b" && lower !== "r" && lower !== "q" && lower !== "k") {
          throw new Error("Invalid FEN piece");
        }
        if (c >= 8) throw new Error("FEN rank overflow");
        const color: Color = ch === lower ? "b" : "w";
        const type = lower as PieceType;
        if (type === "k") {
          if (color === "w") whiteKings += 1;
          else blackKings += 1;
        }
        board[r * 8 + c] = { c: color, t: type };
        c += 1;
      }
    }
    if (c !== 8) throw new Error("FEN rank length mismatch");
  }
  if (whiteKings !== 1 || blackKings !== 1) throw new Error("FEN must have exactly one king per side");

  const turn = parts[1];
  if (turn !== "w" && turn !== "b") throw new Error("Invalid FEN turn");

  const castleStr = parts[2];
  const castling: CastlingRights = { K: false, Q: false, k: false, q: false };
  if (castleStr !== "-") {
    for (const ch of castleStr) {
      if (ch === "K") castling.K = true;
      else if (ch === "Q") castling.Q = true;
      else if (ch === "k") castling.k = true;
      else if (ch === "q") castling.q = true;
      else throw new Error("Invalid FEN castling right");
    }
  }

  let ep = -1;
  if (parts[3] !== "-") {
    ep = sqToIndex(parts[3]);
    if (ep < 0) throw new Error("Invalid FEN en passant square");
  }

  const halfmove = parts.length >= 5 ? Number.parseInt(parts[4], 10) : 0;
  const fullmove = parts.length >= 6 ? Number.parseInt(parts[5], 10) : 1;
  if (!Number.isInteger(halfmove) || halfmove < 0 || !Number.isInteger(fullmove) || fullmove < 1) {
    throw new Error("Invalid FEN move counters");
  }

  return { board, turn, castling, ep, halfmove, fullmove };
}

function serializePlacement(board: ReadonlyArray<Piece | null>): string {
  const ranks: string[] = [];
  for (let r = 0; r < 8; r++) {
    let row = "";
    let empty = 0;
    for (let c = 0; c < 8; c++) {
      const p = board[r * 8 + c];
      if (!p) {
        empty += 1;
      } else {
        if (empty > 0) {
          row += String(empty);
          empty = 0;
        }
        row += p.c === "w" ? p.t.toUpperCase() : p.t;
      }
    }
    if (empty > 0) row += String(empty);
    ranks.push(row);
  }
  return ranks.join("/");
}

function serializeCastling(c: CastlingRights): string {
  const s = (c.K ? "K" : "") + (c.Q ? "Q" : "") + (c.k ? "k" : "") + (c.q ? "q" : "");
  return s || "-";
}

export function serializeFen(state: BoardState): string {
  const placement = serializePlacement(state.board);
  const castling = serializeCastling(state.castling);
  const epStr = state.ep >= 0 ? indexToSq(state.ep) : "-";
  return `${placement} ${state.turn} ${castling} ${epStr} ${state.halfmove} ${state.fullmove}`;
}

export function findKing(board: ReadonlyArray<Piece | null>, color: Color): number {
  for (let i = 0; i < 64; i++) {
    const p = board[i];
    if (p && p.c === color && p.t === "k") return i;
  }
  return -1;
}

export function isSquareAttacked(board: ReadonlyArray<Piece | null>, sq: number, byColor: Color): boolean {
  const r = sq >> 3;
  const c = sq & 7;

  // Pawn attacks
  const pawnRow = byColor === "w" ? r + 1 : r - 1;
  if (pawnRow >= 0 && pawnRow < 8) {
    if (c > 0) {
      const p = board[pawnRow * 8 + (c - 1)];
      if (p && p.c === byColor && p.t === "p") return true;
    }
    if (c < 7) {
      const p = board[pawnRow * 8 + (c + 1)];
      if (p && p.c === byColor && p.t === "p") return true;
    }
  }

  // Knight attacks
  for (const [dr, dc] of KNIGHT_OFFSETS) {
    const nr = r + dr;
    const nc = c + dc;
    if (nr >= 0 && nr < 8 && nc >= 0 && nc < 8) {
      const p = board[nr * 8 + nc];
      if (p && p.c === byColor && p.t === "n") return true;
    }
  }

  // King attacks
  for (const [dr, dc] of KING_OFFSETS) {
    const nr = r + dr;
    const nc = c + dc;
    if (nr >= 0 && nr < 8 && nc >= 0 && nc < 8) {
      const p = board[nr * 8 + nc];
      if (p && p.c === byColor && p.t === "k") return true;
    }
  }

  // Bishop / Queen diagonals
  for (const [dr, dc] of BISHOP_DIRS) {
    let nr = r + dr;
    let nc = c + dc;
    while (nr >= 0 && nr < 8 && nc >= 0 && nc < 8) {
      const p = board[nr * 8 + nc];
      if (p) {
        if (p.c === byColor && (p.t === "b" || p.t === "q")) return true;
        break;
      }
      nr += dr;
      nc += dc;
    }
  }

  // Rook / Queen orthogonals
  for (const [dr, dc] of ROOK_DIRS) {
    let nr = r + dr;
    let nc = c + dc;
    while (nr >= 0 && nr < 8 && nc >= 0 && nc < 8) {
      const p = board[nr * 8 + nc];
      if (p) {
        if (p.c === byColor && (p.t === "r" || p.t === "q")) return true;
        break;
      }
      nr += dr;
      nc += dc;
    }
  }

  return false;
}

export function isInCheck(state: BoardState, color: Color = state.turn): boolean {
  const kSq = findKing(state.board, color);
  if (kSq < 0) return false;
  return isSquareAttacked(state.board, kSq, oppositeColor(color));
}

function applyUncheckedBoard(board: ReadonlyArray<Piece | null>, move: MoveSpec, mover: Color): Array<Piece | null> {
  const next = board.slice();
  const piece = next[move.from];
  if (!piece) return next;

  next[move.from] = null;
  if (move.flag === "ep") {
    const capRow = mover === "w" ? (move.to >> 3) + 1 : (move.to >> 3) - 1;
    next[capRow * 8 + (move.to & 7)] = null;
  } else if (move.flag === "castleK") {
    const row = mover === "w" ? 7 : 0;
    next[row * 8 + 5] = next[row * 8 + 7];
    next[row * 8 + 7] = null;
  } else if (move.flag === "castleQ") {
    const row = mover === "w" ? 7 : 0;
    next[row * 8 + 3] = next[row * 8 + 0];
    next[row * 8 + 0] = null;
  }

  next[move.to] = move.promo ? { c: piece.c, t: move.promo } : piece;
  return next;
}

function generatePseudoMoves(state: BoardState): MoveSpec[] {
  const moves: MoveSpec[] = [];
  const us = state.turn;
  const them = oppositeColor(us);
  const board = state.board;

  for (let i = 0; i < 64; i++) {
    const p = board[i];
    if (!p || p.c !== us) continue;
    const r = i >> 3;
    const c = i & 7;

    if (p.t === "p") {
      const dir = us === "w" ? -1 : 1;
      const startRow = us === "w" ? 6 : 1;
      const promoRow = us === "w" ? 0 : 7;
      const nr = r + dir;

      if (nr >= 0 && nr < 8) {
        const fwd = nr * 8 + c;
        if (!board[fwd]) {
          if (nr === promoRow) {
            for (const promo of ["q", "r", "b", "n"] as const) {
              moves.push({ from: i, to: fwd, promo, flag: "promo" });
            }
          } else {
            moves.push({ from: i, to: fwd });
            if (r === startRow) {
              const fwd2 = (r + dir * 2) * 8 + c;
              if (!board[fwd2]) {
                moves.push({ from: i, to: fwd2, flag: "double" });
              }
            }
          }
        }
        for (const dc of [-1, 1]) {
          const nc = c + dc;
          if (nc < 0 || nc > 7) continue;
          const capSq = nr * 8 + nc;
          const target = board[capSq];
          if (target && target.c === them) {
            if (nr === promoRow) {
              for (const promo of ["q", "r", "b", "n"] as const) {
                moves.push({ from: i, to: capSq, promo, flag: "promo" });
              }
            } else {
              moves.push({ from: i, to: capSq });
            }
          } else if (capSq === state.ep) {
            moves.push({ from: i, to: capSq, flag: "ep" });
          }
        }
      }
    } else if (p.t === "n") {
      for (const [dr, dc] of KNIGHT_OFFSETS) {
        const nr = r + dr;
        const nc = c + dc;
        if (nr < 0 || nr > 7 || nc < 0 || nc > 7) continue;
        const target = board[nr * 8 + nc];
        if (!target || target.c === them) moves.push({ from: i, to: nr * 8 + nc });
      }
    } else if (p.t === "b" || p.t === "r" || p.t === "q") {
      const dirs = p.t === "b" ? BISHOP_DIRS : p.t === "r" ? ROOK_DIRS : [...BISHOP_DIRS, ...ROOK_DIRS];
      for (const [dr, dc] of dirs) {
        let nr = r + dr;
        let nc = c + dc;
        while (nr >= 0 && nr < 8 && nc >= 0 && nc < 8) {
          const sq = nr * 8 + nc;
          const target = board[sq];
          if (!target) {
            moves.push({ from: i, to: sq });
          } else {
            if (target.c === them) moves.push({ from: i, to: sq });
            break;
          }
          nr += dr;
          nc += dc;
        }
      }
    } else if (p.t === "k") {
      for (const [dr, dc] of KING_OFFSETS) {
        const nr = r + dr;
        const nc = c + dc;
        if (nr < 0 || nr > 7 || nc < 0 || nc > 7) continue;
        const target = board[nr * 8 + nc];
        if (!target || target.c === them) moves.push({ from: i, to: nr * 8 + nc });
      }

      // Castling
      const homeRow = us === "w" ? 7 : 0;
      const kingHome = homeRow * 8 + 4;
      if (i === kingHome && !isSquareAttacked(board, kingHome, them)) {
        const canK = us === "w" ? state.castling.K : state.castling.k;
        const canQ = us === "w" ? state.castling.Q : state.castling.q;
        const rookK = board[homeRow * 8 + 7];
        const rookQ = board[homeRow * 8 + 0];

        if (
          canK &&
          rookK &&
          rookK.c === us &&
          rookK.t === "r" &&
          !board[homeRow * 8 + 5] &&
          !board[homeRow * 8 + 6] &&
          !isSquareAttacked(board, homeRow * 8 + 5, them) &&
          !isSquareAttacked(board, homeRow * 8 + 6, them)
        ) {
          moves.push({ from: kingHome, to: homeRow * 8 + 6, flag: "castleK" });
        }
        if (
          canQ &&
          rookQ &&
          rookQ.c === us &&
          rookQ.t === "r" &&
          !board[homeRow * 8 + 3] &&
          !board[homeRow * 8 + 2] &&
          !board[homeRow * 8 + 1] &&
          !isSquareAttacked(board, homeRow * 8 + 3, them) &&
          !isSquareAttacked(board, homeRow * 8 + 2, them)
        ) {
          moves.push({ from: kingHome, to: homeRow * 8 + 2, flag: "castleQ" });
        }
      }
    }
  }

  return moves;
}

export function generateLegalMoves(state: BoardState): MoveSpec[] {
  const pseudo = generatePseudoMoves(state);
  const us = state.turn;
  const them = oppositeColor(us);
  const legal: MoveSpec[] = [];

  for (const m of pseudo) {
    const nextBoard = applyUncheckedBoard(state.board, m, us);
    const kSq = findKing(nextBoard, us);
    if (kSq >= 0 && !isSquareAttacked(nextBoard, kSq, them)) {
      legal.push(m);
    }
  }
  return legal;
}

// FIDE-accurate position key for threefold repetition (only includes en passant
// target square if a legal en passant capture actually exists).
export function positionHash(state: BoardState): string {
  let epStr = "-";
  if (state.ep >= 0) {
    const legal = generateLegalMoves(state);
    if (legal.some((m) => m.flag === "ep")) {
      epStr = indexToSq(state.ep);
    }
  }
  return `${serializePlacement(state.board)} ${state.turn} ${serializeCastling(state.castling)} ${epStr}`;
}

export function hasMatingMaterial(board: ReadonlyArray<Piece | null>, color: Color): boolean {
  let knights = 0;
  let bishops = 0;
  for (let i = 0; i < 64; i++) {
    const p = board[i];
    if (!p || p.c !== color || p.t === "k") continue;
    if (p.t === "p" || p.t === "q" || p.t === "r") return true;
    if (p.t === "n") knights += 1;
    if (p.t === "b") bishops += 1;
  }
  return knights + bishops >= 2;
}

export function isInsufficientMaterial(board: ReadonlyArray<Piece | null>): boolean {
  const minors: Array<{ c: Color; t: "b" | "n"; colorParity: number }> = [];
  for (let i = 0; i < 64; i++) {
    const p = board[i];
    if (!p || p.t === "k") continue;
    if (p.t === "p" || p.t === "q" || p.t === "r") return false;
    minors.push({ c: p.c, t: p.t, colorParity: ((i >> 3) + (i & 7)) & 1 });
  }
  // K vs K, K+B vs K, K+N vs K
  if (minors.length <= 1) return true;
  // All remaining minor pieces are bishops on the same square color (e.g. K+B vs K+B same color)
  if (minors.every((m) => m.t === "b")) {
    const firstColor = minors[0].colorParity;
    if (minors.every((m) => m.colorParity === firstColor)) return true;
  }
  return false;
}

function buildSan(
  prevState: BoardState,
  move: MoveSpec,
  allLegal: ReadonlyArray<MoveSpec>,
  isCapture: boolean,
  nextInCheck: boolean,
  nextHasLegalMoves: boolean,
): string {
  const piece = prevState.board[move.from];
  if (!piece) return "";

  let san = "";
  if (move.flag === "castleK") {
    san = "O-O";
  } else if (move.flag === "castleQ") {
    san = "O-O-O";
  } else {
    if (piece.t === "p") {
      if (isCapture) san += FILES[move.from & 7] + "x";
      san += indexToSq(move.to);
      if (move.promo) san += "=" + move.promo.toUpperCase();
    } else {
      san += piece.t.toUpperCase();
      // Disambiguation among other legal moves of the same piece type to the same square
      const others = allLegal.filter(
        (m) =>
          m.to === move.to &&
          m.from !== move.from &&
          prevState.board[m.from]?.t === piece.t &&
          prevState.board[m.from]?.c === piece.c,
      );
      if (others.length > 0) {
        const sameFile = others.some((m) => (m.from & 7) === (move.from & 7));
        const sameRank = others.some((m) => (m.from >> 3) === (move.from >> 3));
        if (!sameFile) san += FILES[move.from & 7];
        else if (!sameRank) san += RANKS[move.from >> 3];
        else san += indexToSq(move.from);
      }
      if (isCapture) san += "x";
      san += indexToSq(move.to);
    }
  }

  if (nextInCheck) {
    san += nextHasLegalMoves ? "+" : "#";
  }
  return san;
}

export function applyMove(
  state: BoardState,
  fromSq: string,
  toSq: string,
  promoRaw?: string,
  positionCounts?: Readonly<Record<string, number>>,
): AppliedMoveResult | { ok: false; error: string } {
  const from = sqToIndex(fromSq);
  const to = sqToIndex(toSq);
  if (from < 0 || to < 0) return { ok: false, error: "Invalid board coordinates." };

  const piece = state.board[from];
  if (!piece || piece.c !== state.turn) {
    return { ok: false, error: "No movable piece for active side on source square." };
  }

  let requestedPromo: PromoPiece | undefined;
  if (promoRaw !== undefined && promoRaw !== null && promoRaw !== "") {
    const norm = String(promoRaw).trim().toLowerCase();
    if (!PROMO_SET.has(norm)) {
      return { ok: false, error: "Invalid promotion piece (must be q, r, b, or n)." };
    }
    requestedPromo = norm as PromoPiece;
  }

  const legalMoves = generateLegalMoves(state);
  const matching = legalMoves.filter((m) => m.from === from && m.to === to);
  if (matching.length === 0) {
    return { ok: false, error: "Illegal chess move." };
  }

  let chosen: MoveSpec | undefined;
  if (matching.some((m) => m.promo)) {
    const pChoice: PromoPiece = requestedPromo || "q";
    chosen = matching.find((m) => m.promo === pChoice);
  } else {
    chosen = matching[0];
  }
  if (!chosen) return { ok: false, error: "Illegal promotion move." };

  const us = state.turn;
  const them = oppositeColor(us);
  const capturedPiece: PieceType | null =
    chosen.flag === "ep" ? "p" : state.board[chosen.to] ? state.board[chosen.to]!.t : null;
  const isCapture = capturedPiece !== null;

  const nextBoard = applyUncheckedBoard(state.board, chosen, us);
  const nextCastling: CastlingRights = { ...state.castling };

  if (piece.t === "k") {
    if (us === "w") {
      nextCastling.K = false;
      nextCastling.Q = false;
    } else {
      nextCastling.k = false;
      nextCastling.q = false;
    }
  }
  if (chosen.from === 63 || chosen.to === 63) nextCastling.K = false;
  if (chosen.from === 56 || chosen.to === 56) nextCastling.Q = false;
  if (chosen.from === 7 || chosen.to === 7) nextCastling.k = false;
  if (chosen.from === 0 || chosen.to === 0) nextCastling.q = false;

  const nextEp = chosen.flag === "double" ? (chosen.from + chosen.to) >> 1 : -1;
  const nextHalfmove = piece.t === "p" || isCapture ? 0 : state.halfmove + 1;
  const nextFullmove = us === "b" ? state.fullmove + 1 : state.fullmove;

  const nextState: BoardState = {
    board: nextBoard,
    turn: them,
    castling: nextCastling,
    ep: nextEp,
    halfmove: nextHalfmove,
    fullmove: nextFullmove,
  };

  const nextLegal = generateLegalMoves(nextState);
  const nextCheck = isInCheck(nextState, them);
  const san = buildSan(state, chosen, legalMoves, isCapture, nextCheck, nextLegal.length > 0);
  const posKey = positionHash(nextState);

  let outcome: GameOutcome | null = null;
  if (nextLegal.length === 0) {
    outcome = nextCheck
      ? { status: "finished", winner: us, reason: "checkmate" }
      : { status: "finished", winner: "draw", reason: "stalemate" };
  } else if (isInsufficientMaterial(nextState.board)) {
    outcome = { status: "finished", winner: "draw", reason: "insufficient_material" };
  } else {
    const nextRepCount = (positionCounts?.[posKey] || 0) + 1;
    if (nextRepCount >= 3) {
      outcome = { status: "finished", winner: "draw", reason: "threefold" };
    } else if (nextState.halfmove >= 100) {
      outcome = { status: "finished", winner: "draw", reason: "fifty_move" };
    }
  }

  const normFrom = indexToSq(chosen.from);
  const normTo = indexToSq(chosen.to);
  return {
    ok: true,
    state: nextState,
    fen: serializeFen(nextState),
    positionKey: posKey,
    uci: `${normFrom}${normTo}${chosen.promo || ""}`,
    san,
    from: normFrom,
    to: normTo,
    promo: chosen.promo,
    captured: capturedPiece,
    inCheck: nextCheck,
    outcome,
  };
}
