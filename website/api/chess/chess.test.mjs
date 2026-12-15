import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

// Allow extensionless relative TS imports (used by Vercel Edge bundler / tsconfig.json)
// to resolve seamlessly under Node's native TypeScript runner.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if ((specifier === "./_chessEngine" || specifier === "./_core") && context.parentURL?.includes("/api/chess/")) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
});

const engine = await import("./_chessEngine.ts");
const core = await import("./_core.ts");

const {
  INITIAL_FEN,
  parseFen,
  serializeFen,
  generateLegalMoves,
  applyMove,
  isInsufficientMaterial,
  positionHash,
} = engine;

const {
  createChessHandler,
  MemoryChessStore,
  QUICK_CHAT_MESSAGES,
} = core;

const BASE = "https://cadence.test/api/chess";

async function reqJson(handler, method, path, body, headers = {}) {
  const init = {
    method,
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  };
  const res = await handler(new Request(`${BASE}${path}`, init));
  const text = await res.text();
  return { status: res.status, headers: res.headers, json: text ? JSON.parse(text) : null };
}

// ---------------------------------------------------------------------------
// Engine Tests (FIDE Rules)
// ---------------------------------------------------------------------------

test("engine: initial position has 20 legal moves and exact FEN round-trip", () => {
  const st = parseFen(INITIAL_FEN);
  assert.equal(serializeFen(st), INITIAL_FEN);
  assert.equal(generateLegalMoves(st).length, 20);
});

test("engine: Fool's mate checkmate and SAN check/mate annotations", () => {
  let st = parseFen(INITIAL_FEN);
  const seq = [
    ["f2", "f3", "f3"],
    ["e7", "e5", "e5"],
    ["g2", "g4", "g4"],
    ["d8", "h4", "Qh4#"],
  ];
  let last = null;
  for (const [from, to, expectedSan] of seq) {
    last = applyMove(st, from, to);
    assert.equal(last.ok, true);
    assert.equal(last.san, expectedSan);
    st = last.state;
  }
  assert.deepEqual(last.outcome, { status: "finished", winner: "b", reason: "checkmate" });
});

test("engine: castling kingside/queenside legality and through-check block", () => {
  const canBoth = parseFen("r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1");
  const kRes = applyMove(canBoth, "e1", "g1");
  assert.equal(kRes.ok, true);
  assert.equal(kRes.san, "O-O");
  assert.equal(kRes.state.board[61]?.t, "r");

  const qRes = applyMove(canBoth, "e1", "c1");
  assert.equal(qRes.ok, true);
  assert.equal(qRes.san, "O-O-O");
  assert.equal(qRes.state.board[59]?.t, "r");

  // f1 attacked by black bishop on a6 -> kingside castling illegal, queenside legal
  const blockedK = parseFen("4k3/8/b7/8/8/8/8/R3K2R w KQ - 0 1");
  assert.equal(applyMove(blockedK, "e1", "g1").ok, false);
  assert.equal(applyMove(blockedK, "e1", "c1").ok, true);
});

test("engine: en passant capture and horizontal-pin rejection", () => {
  // Normal en passant: White pawn on e5, Black plays d7-d5, White captures exd6
  let st = parseFen("4k3/3p4/8/4P3/8/8/8/4K3 b - - 0 1");
  const push = applyMove(st, "d7", "d5");
  assert.equal(push.ok, true);
  assert.equal(push.state.ep, 19); // d6
  const ep = applyMove(push.state, "e5", "d6");
  assert.equal(ep.ok, true);
  assert.equal(ep.san, "exd6");
  assert.equal(ep.state.board[27], null); // captured d5 pawn removed

  // Horizontal pin: White king on a5, White pawn on e5, Black pawn d5 just pushed, Black rook on h5 -> exd6 exposes king!
  const pinnedEp = parseFen("4k3/8/8/K2pP2r/8/8/8/8 w - d6 0 1");
  assert.equal(applyMove(pinnedEp, "e5", "d6").ok, false);
});

test("engine: promotion to Q/R/B/N and invalid promotion rejection", () => {
  const st = parseFen("7k/P7/8/8/8/8/8/4K3 w - - 0 1");
  const underPromo = applyMove(st, "a7", "a8", "n");
  assert.equal(underPromo.ok, true);
  assert.equal(underPromo.san, "a8=N");
  assert.equal(underPromo.state.board[0]?.t, "n");

  const badPromo = applyMove(st, "a7", "a8", "k");
  assert.equal(badPromo.ok, false);
});

test("engine: SAN file and rank disambiguation", () => {
  const fileDisambig = parseFen("4k3/8/8/8/8/8/4K3/R6R w - - 0 1");
  const r1 = applyMove(fileDisambig, "a1", "d1");
  assert.equal(r1.ok, true);
  assert.equal(r1.san, "Rad1");

  const rankDisambig = parseFen("4k3/8/8/8/R7/8/8/R3K3 w - - 0 1");
  const r2 = applyMove(rankDisambig, "a4", "a2");
  assert.equal(r2.ok, true);
  assert.equal(r2.san, "R4a2");
});

test("engine: stalemate, threefold repetition, 50-move rule, and insufficient material", () => {
  // Stalemate: Black king on h8, White queen f7 + White king g6
  const stStale = parseFen("7k/5Q2/6K1/8/8/8/8/8 w - - 0 1");
  const staleRes = applyMove(stStale, "f7", "g7");
  assert.equal(staleRes.ok, true);
  assert.deepEqual(staleRes.outcome, { status: "finished", winner: "w", reason: "checkmate" });

  const preStale = parseFen("7k/5Q2/5K2/8/8/8/8/8 w - - 0 1");
  const actualStale = applyMove(preStale, "f6", "g6");
  assert.equal(actualStale.ok, true);
  assert.deepEqual(actualStale.outcome, { status: "finished", winner: "draw", reason: "stalemate" });

  // 50-move rule (halfmove 99 -> 100)
  const fifty = parseFen("4k3/8/8/8/8/8/R6r/4K3 w - - 99 60");
  const fiftyRes = applyMove(fifty, "a2", "a3");
  assert.equal(fiftyRes.ok, true);
  assert.deepEqual(fiftyRes.outcome, { status: "finished", winner: "draw", reason: "fifty_move" });

  // Threefold repetition
  let repState = parseFen("4k3/8/8/8/8/8/R6r/4K3 w - - 0 1");
  const counts = { [positionHash(repState)]: 1 };
  const repMoves = [
    ["a2", "b2"], ["h2", "g2"], ["b2", "a2"], ["g2", "h2"], // 2nd occurrence
    ["a2", "b2"], ["h2", "g2"], ["b2", "a2"], ["g2", "h2"], // 3rd occurrence -> draw
  ];
  let repLast = null;
  for (const [f, t] of repMoves) {
    repLast = applyMove(repState, f, t, undefined, counts);
    assert.equal(repLast.ok, true);
    counts[repLast.positionKey] = (counts[repLast.positionKey] || 0) + 1;
    repState = repLast.state;
  }
  assert.deepEqual(repLast.outcome, { status: "finished", winner: "draw", reason: "threefold" });

  // Insufficient material checks
  assert.equal(isInsufficientMaterial(parseFen("4k3/8/8/8/8/8/8/4K3 w - - 0 1").board), true);
  assert.equal(isInsufficientMaterial(parseFen("4k3/8/8/8/8/8/8/4KB2 w - - 0 1").board), true);
  assert.equal(isInsufficientMaterial(parseFen("4k3/8/8/8/8/8/8/4KN2 w - - 0 1").board), true);
  assert.equal(isInsufficientMaterial(parseFen("4kb2/8/8/8/8/8/8/2B1K3 w - - 0 1").board), true); // both dark-square bishops
  assert.equal(isInsufficientMaterial(parseFen("4kb2/8/8/8/8/8/8/4KB2 w - - 0 1").board), false); // opposite-color bishops
});

// ---------------------------------------------------------------------------
// API Core Integration Tests
// ---------------------------------------------------------------------------

test("API: health + strict CORS allowlist (zero wildcard)", async () => {
  const store = new MemoryChessStore();
  const handler = createChessHandler({ store, rateLimitDisabled: true });

  const allowed = await reqJson(handler, "GET", "/v1/health", undefined, {
    Origin: "https://cadence-self-omega.vercel.app",
  });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.json.ok, true);
  assert.equal(allowed.headers.get("access-control-allow-origin"), "https://cadence-self-omega.vercel.app");
  assert.equal(allowed.headers.get("x-content-type-options"), "nosniff");

  const denied = await reqJson(handler, "GET", "/v1/health", undefined, {
    Origin: "https://evil.example",
  });
  assert.equal(denied.status, 200);
  assert.equal(denied.headers.get("access-control-allow-origin"), null);

  const deniedOpt = await reqJson(handler, "OPTIONS", "/v1/health", undefined, {
    Origin: "https://evil.example",
  });
  assert.equal(deniedOpt.status, 403);
});

test("API: Quick Match atomic pairing + live long-poll wakeup + leave cancellation", async () => {
  const store = new MemoryChessStore();
  const handler = createChessHandler({
    store,
    rateLimitDisabled: true,
    pollTimeoutMs: 2000,
    pollIntervalMs: 20,
  });

  // Join and immediately leave on 1+0
  const solo = await reqJson(handler, "POST", "/v1/matchmaking/join", { tc: "1+0", name: "Solo" });
  assert.equal(solo.status, 200);
  assert.equal(solo.json.status, "waiting");

  const badLeave = await reqJson(handler, "DELETE", `/v1/matchmaking/leave?ticketId=${solo.json.ticketId}`, undefined, {
    Authorization: "Bearer wrong-token-value-1234567890",
  });
  assert.equal(badLeave.status, 401);

  const okLeave = await reqJson(handler, "DELETE", `/v1/matchmaking/leave?ticketId=${solo.json.ticketId}`, undefined, {
    Authorization: `Bearer ${solo.json.ticketToken}`,
  });
  assert.equal(okLeave.status, 200);
  assert.equal(okLeave.json.cancelled, true);

  // Player 1 joins 5+0
  const p1Join = await reqJson(handler, "POST", "/v1/matchmaking/join", { tc: "5+0", name: "Alice" });
  assert.equal(p1Join.status, 200);
  assert.equal(p1Join.json.status, "waiting");
  assert.equal(p1Join.json.queueCount, 1);

  // Start Player 1 long-poll while Player 2 joins 40ms later
  const p1PollPromise = reqJson(
    handler,
    "GET",
    `/v1/matchmaking/poll?ticketId=${p1Join.json.ticketId}`,
    undefined,
    { Authorization: `Bearer ${p1Join.json.ticketToken}` },
  );

  await new Promise((r) => setTimeout(r, 40));
  const p2Join = await reqJson(handler, "POST", "/v1/matchmaking/join", { tc: "5+0", name: "Bob" });
  assert.equal(p2Join.status, 200);
  assert.equal(p2Join.json.status, "matched");
  assert.match(p2Join.json.roomCode, /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{6}$/);

  const p1Poll = await p1PollPromise;
  assert.equal(p1Poll.status, 200);
  assert.equal(p1Poll.json.status, "matched");
  assert.equal(p1Poll.json.roomCode, p2Join.json.roomCode);
  assert.notEqual(p1Poll.json.color, p2Join.json.color);
  assert.ok(p1Poll.json.seatToken && p2Join.json.seatToken);
  assert.notEqual(p1Poll.json.seatToken, p2Join.json.seatToken);
});

test("API: Private room lifecycle, CAS conflict, illegal moves, clock increment & timeout", async () => {
  let fakeNow = 1_700_000_000_000;
  const store = new MemoryChessStore();
  const handler = createChessHandler({
    store,
    rateLimitDisabled: true,
    pollTimeoutMs: 500,
    pollIntervalMs: 20,
    now: () => fakeNow,
  });

  // White creates private 3+2 room
  const created = await reqJson(handler, "POST", "/v1/rooms", {
    tc: "3+2",
    preferredColor: "w",
    name: "Kasparov",
  });
  assert.equal(created.status, 201);
  assert.equal(created.json.color, "w");
  assert.equal(created.json.state.status, "waiting");
  const code = created.json.roomCode;
  const wToken = created.json.seatToken;

  // Black joins
  const joined = await reqJson(handler, "POST", `/v1/rooms/${code}/join`, { name: "DeepBlue" });
  assert.equal(joined.status, 200);
  assert.equal(joined.json.color, "b");
  assert.equal(joined.json.state.status, "active");
  const bToken = joined.json.seatToken;

  // Third player blocked with 409
  const third = await reqJson(handler, "POST", `/v1/rooms/${code}/join`, { name: "Intruder" });
  assert.equal(third.status, 409);

  // Wrong token rejected
  const badAuth = await reqJson(
    handler,
    "POST",
    `/v1/rooms/${code}/move`,
    { from: "e2", to: "e4", clientRev: joined.json.state.rev },
    { Authorization: "Bearer totally-fake-seat-token-0123456789" },
  );
  assert.equal(badAuth.status, 403);

  // Black moving on White's turn rejected 409
  const wrongTurn = await reqJson(
    handler,
    "POST",
    `/v1/rooms/${code}/move`,
    { from: "e7", to: "e5", clientRev: joined.json.state.rev },
    { Authorization: `Bearer ${bToken}` },
  );
  assert.equal(wrongTurn.status, 409);

  // Illegal move rejected 400
  const illegal = await reqJson(
    handler,
    "POST",
    `/v1/rooms/${code}/move`,
    { from: "e2", to: "e5", clientRev: joined.json.state.rev },
    { Authorization: `Bearer ${wToken}` },
  );
  assert.equal(illegal.status, 400);

  // Advance clock 5s, White plays e2-e4 -> 180_000 - 5_000 + 2_000 = 177_000ms
  fakeNow += 5_000;
  const m1 = await reqJson(
    handler,
    "POST",
    `/v1/rooms/${code}/move`,
    { from: "e2", to: "e4", clientRev: joined.json.state.rev },
    { Authorization: `Bearer ${wToken}` },
  );
  assert.equal(m1.status, 200);
  assert.equal(m1.json.move.san, "e4");
  assert.equal(m1.json.state.whiteMs, 177_000);
  assert.equal(m1.json.state.turn, "b");

  // Stale clientRev rejected 409 with REV_CONFLICT
  const stale = await reqJson(
    handler,
    "POST",
    `/v1/rooms/${code}/move`,
    { from: "e7", to: "e5", clientRev: joined.json.state.rev },
    { Authorization: `Bearer ${bToken}` },
  );
  assert.equal(stale.status, 409);
  assert.equal(stale.json.code, "REV_CONFLICT");

  // Advance clock 181s -> Black flags on poll!
  fakeNow += 181_000;
  const pollTimeout = await reqJson(
    handler,
    "GET",
    `/v1/rooms/${code}/poll?sinceRev=${m1.json.state.rev}&waitMs=0`,
    undefined,
    { Authorization: `Bearer ${wToken}` },
  );
  assert.equal(pollTimeout.status, 200);
  assert.equal(pollTimeout.json.changed, true);
  assert.equal(pollTimeout.json.state.status, "finished");
  assert.equal(pollTimeout.json.state.winner, "w");
  assert.equal(pollTimeout.json.state.endReason, "timeout");
  assert.equal(pollTimeout.json.state.blackMs, 0);
});

test("API: takeback, quick chat enum security, draw agreement, and rematch color swap", async () => {
  const store = new MemoryChessStore();
  const handler = createChessHandler({
    store,
    rateLimitDisabled: true,
    pollTimeoutMs: 500,
    pollIntervalMs: 20,
  });

  const c = await reqJson(handler, "POST", "/v1/rooms", { tc: "5+0", preferredColor: "w", name: "WhiteP" });
  const code = c.json.roomCode;
  const wToken = c.json.seatToken;
  const j = await reqJson(handler, "POST", `/v1/rooms/${code}/join`, { name: "BlackP" });
  const bToken = j.json.seatToken;

  // White plays d2-d4
  const m1 = await reqJson(
    handler,
    "POST",
    `/v1/rooms/${code}/move`,
    { from: "d2", to: "d4", clientRev: j.json.state.rev },
    { Authorization: `Bearer ${wToken}` },
  );
  assert.equal(m1.status, 200);

  // Quick chat rejects arbitrary free-text/XSS, accepts strict enum
  const badChat = await reqJson(
    handler,
    "POST",
    `/v1/rooms/${code}/action`,
    { type: "quick_chat", message: "<script>alert(1)</script>" },
    { Authorization: `Bearer ${wToken}` },
  );
  assert.equal(badChat.status, 400);

  const okChat = await reqJson(
    handler,
    "POST",
    `/v1/rooms/${code}/action`,
    { type: "quick_chat", message: QUICK_CHAT_MESSAGES[0] },
    { Authorization: `Bearer ${wToken}` },
  );
  assert.equal(okChat.status, 200);
  assert.equal(okChat.json.state.chats.length, 1);
  assert.equal(okChat.json.state.chats[0].text, "Good luck!");

  // Takeback request by White, accepted by Black -> reverts d4 back to initial FEN
  const tbReq = await reqJson(
    handler,
    "POST",
    `/v1/rooms/${code}/action`,
    { type: "request_takeback" },
    { Authorization: `Bearer ${wToken}` },
  );
  assert.equal(tbReq.status, 200);
  assert.equal(tbReq.json.state.takebackOfferBy, "w");

  const tbAcc = await reqJson(
    handler,
    "POST",
    `/v1/rooms/${code}/action`,
    { type: "accept_takeback" },
    { Authorization: `Bearer ${bToken}` },
  );
  assert.equal(tbAcc.status, 200);
  assert.equal(tbAcc.json.state.fen, INITIAL_FEN);
  assert.equal(tbAcc.json.state.moves.length, 0);
  assert.equal(tbAcc.json.state.turn, "w");

  // Draw offer -> accept
  const drawOffer = await reqJson(
    handler,
    "POST",
    `/v1/rooms/${code}/action`,
    { type: "offer_draw" },
    { Authorization: `Bearer ${wToken}` },
  );
  assert.equal(drawOffer.status, 200);
  assert.equal(drawOffer.json.state.drawOfferBy, "w");

  const drawAccept = await reqJson(
    handler,
    "POST",
    `/v1/rooms/${code}/action`,
    { type: "accept_draw" },
    { Authorization: `Bearer ${bToken}` },
  );
  assert.equal(drawAccept.status, 200);
  assert.equal(drawAccept.json.state.status, "finished");
  assert.equal(drawAccept.json.state.winner, "draw");
  assert.equal(drawAccept.json.state.endReason, "agreement");

  // Rematch offer by White -> accept by Black -> creates new room with swapped colors!
  const remOffer = await reqJson(
    handler,
    "POST",
    `/v1/rooms/${code}/action`,
    { type: "offer_rematch" },
    { Authorization: `Bearer ${wToken}` },
  );
  assert.equal(remOffer.status, 200);
  assert.equal(remOffer.json.state.rematchOfferBy, "w");

  const remAcc = await reqJson(
    handler,
    "POST",
    `/v1/rooms/${code}/action`,
    { type: "accept_rematch" },
    { Authorization: `Bearer ${bToken}` },
  );
  assert.equal(remAcc.status, 200);
  assert.ok(remAcc.json.rematch?.roomCode);
  assert.equal(remAcc.json.rematch.color, "w"); // Old Black is now White!
  assert.equal(remAcc.json.newRoomState.white.name, "BlackP");
  assert.equal(remAcc.json.newRoomState.black.name, "WhiteP");

  // Old White polls old room and receives ONLY its own swapped seat (color: "b")
  const wPollRematch = await reqJson(
    handler,
    "GET",
    `/v1/rooms/${code}/poll?sinceRev=0&waitMs=0`,
    undefined,
    { Authorization: `Bearer ${wToken}` },
  );
  assert.equal(wPollRematch.status, 200);
  assert.equal(wPollRematch.json.state.rematch.roomCode, remAcc.json.rematch.roomCode);
  assert.equal(wPollRematch.json.state.rematch.color, "b");
  assert.notEqual(wPollRematch.json.state.rematch.seatToken, remAcc.json.rematch.seatToken);

  // Verify the new White (formerly Black) can immediately move in the rematch room,
  // while the new Black long-polls and wakes immediately on the move!
  const newCode = remAcc.json.rematch.roomCode;
  const newWhiteToken = remAcc.json.rematch.seatToken;
  const newBlackToken = wPollRematch.json.state.rematch.seatToken;

  const blackPollPromise = reqJson(
    handler,
    "GET",
    `/v1/rooms/${newCode}/poll?sinceRev=1`,
    undefined,
    { Authorization: `Bearer ${newBlackToken}` },
  );
  await new Promise((r) => setTimeout(r, 35));

  const newMove = await reqJson(
    handler,
    "POST",
    `/v1/rooms/${newCode}/move`,
    { from: "e2", to: "e4", clientRev: 1 },
    { Authorization: `Bearer ${newWhiteToken}` },
  );
  assert.equal(newMove.status, 200);
  assert.equal(newMove.json.move.san, "e4");

  const blackWoke = await blackPollPromise;
  assert.equal(blackWoke.status, 200);
  assert.equal(blackWoke.json.changed, true);
  assert.equal(blackWoke.json.state.rev, 2);
  assert.equal(blackWoke.json.state.lastMove.san, "e4");
});
