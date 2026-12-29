import assert from "node:assert/strict";
import test from "node:test";
import type { LinkedAccounts, PlaybackStream, Track } from "../api/bridge.ts";
import type { PlaybackTransport } from "./hostTransport.ts";
import { type AudioPlaybackPort, getEnabledProviders, PlaybackQueueController, type PlaybackPolicy } from "./playbackQueue.ts";

const mkTrack = (id: string, title = `Track ${id}`, provider: Track["provider"] = "youtube"): Track => ({
  id, title, artist: "Artist", album: "Album", durationMs: 200_000, artworkUrl: "", provider, sourceId: id, externalUrl: "",
});
const mkAccounts = (ov: Partial<LinkedAccounts> = {}): LinkedAccounts => ({
  soundcloudHandle: "", soundcloudToken: "", soundcloudClientId: "", spotifyToken: "", youtubeCookie: "", youtubePoToken: "",
  invidiousInstance: "", audiusHandle: "", jamendoClientId: "", listenbrainzUser: "",
  providerOrder: ["youtube", "soundcloud", "jiosaavn", "audius", "jamendo", "archive"], disabledProviders: [], autoRadio: false, ...ov,
});
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function mkAudio(failUrls?: Set<string>) {
  let playing = false, currentTime = 0, duration = 200, hasSrc = false, seeks = 0;
  const played: string[] = [];
  const port: AudioPlaybackPort = {
    abortActiveLoad: () => {}, setMetadata: () => {},
    playStream: async (u) => { played.push(u); if (failUrls?.has(u)) throw new Error(`decode failed for ${u}`); hasSrc = playing = true; },
    stop: () => { playing = hasSrc = false; }, pause: () => { playing = false; },
    resume: async () => ((playing = true), true), seek: (s) => { currentTime = s; seeks += 1; },
    isPlaying: () => playing, hasSource: () => hasSrc, getCurrentTime: () => currentTime,
    getSnapshot: () => ({ playing, currentTime, duration, error: null }),
  };
  return { port, played, getSeeks: () => seeks, setTime: (t: number, d = 200) => { currentTime = t; duration = d; } };
}

test("getEnabledProviders honors canonical provider order including Jamendo when configured", () => {
  assert.deepEqual(getEnabledProviders(mkAccounts({ providerOrder: [] }), true), ["youtube", "soundcloud", "jiosaavn", "audius", "archive", "youtube_embed"]);
  assert.deepEqual(getEnabledProviders(mkAccounts({ providerOrder: [], jamendoClientId: "cid-123" }), true), ["youtube", "soundcloud", "jiosaavn", "audius", "jamendo", "archive", "youtube_embed"]);
  const noYt = getEnabledProviders(mkAccounts({ disabledProviders: ["youtube"] }), true);
  assert.equal(noYt.includes("youtube"), false); assert.equal(noYt.includes("youtube_embed"), false);
});

test("PlaybackQueueController: sequential, repeat-one, shuffle without repeats, auto-radio, and prefetch", async () => {
  const audio = mkAudio(), prefStreams: string[] = [], prefNot: string[] = [];
  const policy: PlaybackPolicy = { shuffle: false, repeat: "off", accounts: mkAccounts({ autoRadio: true }), pluginsEnabled: true, chordsEnabled: true };
  const [t1, t2, t3, r1] = [mkTrack("t1"), mkTrack("t2"), mkTrack("t3"), mkTrack("r1", "Auto Radio 1")];
  const transport: PlaybackTransport = {
    resolveTrackStream: async (tr, _r, p): Promise<PlaybackStream> => ({
      proxyUrl: `http://127.0.0.1/stream/${tr.id}/${p ?? tr.provider}`, mimeType: "audio/mp4", bitrate: 160, isHls: false,
      qualityLabel: "AAC 160k", resolvedProvider: (p as Track["provider"]) || tr.provider, title: tr.title, artist: tr.artist,
    }),
    prefetchTrackStream: async (tr) => (prefStreams.push(tr.id), true), fetchYouTubeUpNext: async () => [t2, r1],
  };
  const ctrl = new PlaybackQueueController(transport, audio.port, { getPolicy: () => policy, onPrefetchNotation: (t) => prefNot.push(t.id), random: () => 0 });
  await ctrl.playIndex(0, [t1, t2, t3]);
  assert.equal(ctrl.getCurrentTrack()?.id, "t1"); assert.equal(ctrl.getSnapshot().activeQualityLabel, "AAC 160k");
  const pl = ctrl.planNextTrackForPrefetch();
  assert.equal(pl?.id, "t2");
  assert.equal(ctrl.maybePrefetchOnTimeUpdate(pl!, { playing: true, currentTime: 100, duration: 200 }), false);
  assert.equal(ctrl.maybePrefetchOnTimeUpdate(pl!, { playing: true, currentTime: 150, duration: 200 }), true);
  assert.deepEqual(prefStreams, ["t2"]); assert.deepEqual(prefNot, ["t2"]);
  policy.repeat = "one"; ctrl.handleTrackEnded(); assert.equal(audio.getSeeks(), 1); assert.equal(ctrl.getCurrentTrack()?.id, "t1");
  ctrl.next(); await wait(10); assert.equal(ctrl.getCurrentTrack()?.id, "t2");
  policy.repeat = "off"; policy.shuffle = true; ctrl.resetShuffleForToggle();
  ctrl.next(); await wait(10); assert.equal(ctrl.getCurrentTrack()?.id, "t1");
  ctrl.next(); await wait(10); assert.equal(ctrl.getCurrentTrack()?.id, "t3");
  ctrl.prev(); await wait(10); assert.equal(ctrl.getCurrentTrack()?.id, "t1");
  ctrl.moveItem(0, 2); assert.equal(ctrl.getSnapshot().queueIndex, 2); assert.equal(ctrl.getCurrentTrack()?.id, "t1");
  policy.shuffle = false; ctrl.next(); await wait(20);
  assert.equal(ctrl.getSnapshot().queue.map((t) => t.id).join(","), "t2,t3,t1,r1"); assert.equal(ctrl.getCurrentTrack()?.id, "r1");
});

test("PlaybackQueueController: initial play failover, mid-song recovery, and Bug #23 skips Archive.org & preserves primary error", async () => {
  const failUrls = new Set(["http://127.0.0.1/stream/s1/youtube", "http://127.0.0.1/stream/s1/soundcloud"]);
  const audio = mkAudio(failUrls), tried: string[] = [];
  const policy: PlaybackPolicy = { shuffle: false, repeat: "off", accounts: mkAccounts({ providerOrder: ["youtube", "soundcloud", "jiosaavn", "audius", "archive"] }), pluginsEnabled: true, chordsEnabled: false };
  const transport: PlaybackTransport = {
    resolveTrackStream: async (tr, _r, p): Promise<PlaybackStream> => {
      const eff = p ?? "youtube"; tried.push(eff);
      return { proxyUrl: `http://127.0.0.1/stream/${tr.id}/${eff}`, mimeType: "audio/mp4", bitrate: 160, isHls: false, qualityLabel: eff, resolvedProvider: eff as Track["provider"], title: tr.title, artist: tr.artist };
    },
    prefetchTrackStream: async () => false, fetchYouTubeUpNext: async () => [],
  };
  const ctrl = new PlaybackQueueController(transport, audio.port, { getPolicy: () => policy });
  await ctrl.playIndex(0, [mkTrack("s1")]);
  assert.deepEqual(tried, ["youtube", "soundcloud", "jiosaavn"]); assert.equal(ctrl.getSnapshot().activeQualityLabel, "jiosaavn");
  audio.setTime(42, 200); ctrl.handlePlaybackError("stream dropped"); await wait(20);
  assert.equal(ctrl.getSnapshot().activeQualityLabel, "audius");

  // Bug #23: YouTube play failure never probes archive or lets fallback resolve miss clobber the primary play error
  const toasts: string[] = [], tried2: string[] = [];
  const audio2 = mkAudio(new Set(["http://127.0.0.1/stream/yt1/youtube"]));
  const ctrl2 = new PlaybackQueueController({
    resolveTrackStream: async (tr, _r, p) => {
      const eff = p ?? "youtube"; tried2.push(eff);
      if (eff !== "youtube") throw new Error(`No ${eff} stream matched`);
      return { proxyUrl: `http://127.0.0.1/stream/${tr.id}/youtube`, mimeType: "audio/mp4", bitrate: 160, isHls: false, qualityLabel: "YouTube", resolvedProvider: "youtube", title: tr.title, artist: tr.artist };
    },
    prefetchTrackStream: async () => false, fetchYouTubeUpNext: async () => [],
  }, audio2.port, { getPolicy: () => policy, onToast: (m) => toasts.push(m) });
  await ctrl2.playIndex(0, [mkTrack("yt1")]);
  assert.equal(tried2.includes("archive"), false);
  assert.match(toasts[0] ?? "", /decode failed/);
});

test("PlaybackQueueController: repeat-one resume race, explicit resumeTimeSec, and prev() on live duration<=0", async () => {
  let resResume!: (ok: boolean) => void;
  const playCalls: Array<{ url: string; resumeAt: number }> = [];
  let currentTime = 0, duration = 0, playing = false, hasSrc = false, repeat: PlaybackPolicy["repeat"] = "one";
  const port: AudioPlaybackPort = {
    abortActiveLoad: () => {}, setMetadata: () => {},
    playStream: async (u, _h, r) => { playCalls.push({ url: u, resumeAt: r }); hasSrc = playing = true; },
    stop: () => { playing = hasSrc = false; }, pause: () => { playing = false; },
    resume: () => new Promise<boolean>((r) => { resResume = r; }), seek: (s) => { currentTime = s; },
    isPlaying: () => playing, hasSource: () => hasSrc, getCurrentTime: () => currentTime,
    getSnapshot: () => ({ playing, currentTime, duration, error: null }),
  };
  const ctrl = new PlaybackQueueController({
    resolveTrackStream: async (tr, _r, p) => ({
      proxyUrl: `http://127.0.0.1/stream/${tr.id}/${p ?? "youtube"}`, mimeType: "audio/mp4", bitrate: 160, isHls: false,
      qualityLabel: p ?? "youtube", resolvedProvider: (p ?? "youtube") as Track["provider"], title: tr.title, artist: tr.artist,
    }),
    prefetchTrackStream: async () => false, fetchYouTubeUpNext: async () => [],
  }, port, { getPolicy: () => ({ shuffle: false, repeat, accounts: mkAccounts({ providerOrder: ["youtube", "soundcloud"] }), pluginsEnabled: false, chordsEnabled: false }) });

  await ctrl.playIndex(0, [mkTrack("t1"), mkTrack("t2")]);
  ctrl.handleTrackEnded(); await ctrl.playIndex(1); resResume(false); await wait(15);
  assert.equal(ctrl.getCurrentTrack()?.id, "t2");
  currentTime = 0; playCalls.length = 0; ctrl.handlePlaybackError("embed died", 73.5); await wait(15);
  assert.equal(playCalls[0]?.resumeAt, 73.5);
  repeat = "off"; currentTime = 30; duration = 0; ctrl.prev(); await wait(15);
  assert.equal(ctrl.getCurrentTrack()?.id, "t1");
});
