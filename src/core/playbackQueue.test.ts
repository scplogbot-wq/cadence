import assert from "node:assert/strict";
import test from "node:test";
import type { LinkedAccounts, PlaybackStream, Track } from "../api/bridge.ts";
import type { PlaybackTransport } from "./hostTransport.ts";
import {
  type AudioPlaybackPort,
  getEnabledProviders,
  PlaybackQueueController,
  type PlaybackPolicy,
} from "./playbackQueue.ts";

function makeTrack(id: string, title = `Track ${id}`, provider: Track["provider"] = "youtube"): Track {
  return {
    id,
    title,
    artist: "Artist",
    album: "Album",
    durationMs: 200_000,
    artworkUrl: "",
    provider,
    sourceId: id,
    externalUrl: "",
  };
}

function makeAccounts(overrides: Partial<LinkedAccounts> = {}): LinkedAccounts {
  return {
    soundcloudHandle: "",
    soundcloudToken: "",
    soundcloudClientId: "",
    spotifyToken: "",
    youtubeCookie: "",
    youtubePoToken: "",
    invidiousInstance: "",
    audiusHandle: "",
    jamendoClientId: "",
    listenbrainzUser: "",
    providerOrder: ["youtube", "soundcloud", "jiosaavn", "audius", "jamendo", "archive"],
    disabledProviders: [],
    autoRadio: false,
    ...overrides,
  };
}

function makeFakeAudio(opts: { failPlayUrls?: Set<string> } = {}) {
  let playing = false;
  let currentTime = 0;
  let duration = 200;
  let hasSrc = false;
  const played: string[] = [];
  let seeks = 0;

  const port: AudioPlaybackPort = {
    abortActiveLoad: () => {},
    setMetadata: () => {},
    playStream: async (proxyUrl) => {
      played.push(proxyUrl);
      if (opts.failPlayUrls?.has(proxyUrl)) {
        throw new Error(`decode failed for ${proxyUrl}`);
      }
      hasSrc = true;
      playing = true;
    },
    stop: () => {
      playing = false;
      hasSrc = false;
    },
    pause: () => {
      playing = false;
    },
    resume: async () => {
      playing = true;
      return true;
    },
    seek: (sec) => {
      currentTime = sec;
      seeks += 1;
    },
    isPlaying: () => playing,
    hasSource: () => hasSrc,
    getCurrentTime: () => currentTime,
    getSnapshot: () => ({ playing, currentTime, duration, error: null }),
  };

  return {
    port,
    played,
    getSeeks: () => seeks,
    setTime: (t: number, d = 200) => {
      currentTime = t;
      duration = d;
    },
  };
}

test("getEnabledProviders honors canonical provider order including Jamendo when configured", () => {
  const withoutJamendo = getEnabledProviders(makeAccounts({ providerOrder: [] }), true);
  assert.deepEqual(withoutJamendo, ["youtube", "soundcloud", "jiosaavn", "audius", "archive", "youtube_embed"]);

  const withJamendo = getEnabledProviders(makeAccounts({ providerOrder: [], jamendoClientId: "cid-123" }), true);
  assert.deepEqual(withJamendo, ["youtube", "soundcloud", "jiosaavn", "audius", "jamendo", "archive", "youtube_embed"]);

  const noYoutube = getEnabledProviders(makeAccounts({ disabledProviders: ["youtube"] }), true);
  assert.equal(noYoutube.includes("youtube"), false);
  assert.equal(noYoutube.includes("youtube_embed"), false);
});

test("PlaybackQueueController: sequential, repeat-one, shuffle without repeats, auto-radio, and prefetch", async () => {
  const audio = makeFakeAudio();
  const prefetchedStreams: string[] = [];
  const prefetchedNotation: string[] = [];
  const policy: PlaybackPolicy = {
    shuffle: false,
    repeat: "off",
    accounts: makeAccounts({ autoRadio: true }),
    pluginsEnabled: true,
    chordsEnabled: true,
  };

  const t1 = makeTrack("t1");
  const t2 = makeTrack("t2");
  const t3 = makeTrack("t3");
  const radioTrack = makeTrack("r1", "Auto Radio 1");

  const transport: PlaybackTransport = {
    resolveTrackStream: async (track, _refresh, prov): Promise<PlaybackStream> => ({
      proxyUrl: `http://127.0.0.1/stream/${track.id}/${prov ?? track.provider}`,
      mimeType: "audio/mp4",
      bitrate: 160,
      isHls: false,
      qualityLabel: "AAC 160k",
      resolvedProvider: (prov as Track["provider"]) || track.provider,
      title: track.title,
      artist: track.artist,
    }),
    prefetchTrackStream: async (track) => {
      prefetchedStreams.push(track.id);
      return true;
    },
    fetchYouTubeUpNext: async () => [t2, radioTrack], // t2 already in queue -> must dedupe
  };

  const ctrl = new PlaybackQueueController(transport, audio.port, {
    getPolicy: () => policy,
    onPrefetchNotation: (t) => prefetchedNotation.push(t.id),
    random: () => 0,
  });

  // Play t1 from [t1, t2, t3]
  await ctrl.playIndex(0, [t1, t2, t3]);
  assert.equal(ctrl.getCurrentTrack()?.id, "t1");
  assert.equal(ctrl.getSnapshot().activeQualityLabel, "AAC 160k");

  // Plan gapless prefetch -> selects t2; does not fire at 50%, fires once at 75%
  const planned = ctrl.planNextTrackForPrefetch();
  assert.equal(planned?.id, "t2");
  assert.equal(ctrl.maybePrefetchOnTimeUpdate(planned!, { playing: true, currentTime: 100, duration: 200 }), false);
  assert.equal(ctrl.maybePrefetchOnTimeUpdate(planned!, { playing: true, currentTime: 150, duration: 200 }), true);
  assert.deepEqual(prefetchedStreams, ["t2"]);
  assert.deepEqual(prefetchedNotation, ["t2"]);

  // Repeat one restarts current track on ended, while manual next() advances
  policy.repeat = "one";
  ctrl.handleTrackEnded();
  assert.equal(audio.getSeeks(), 1);
  assert.equal(ctrl.getCurrentTrack()?.id, "t1");
  ctrl.next();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ctrl.getCurrentTrack()?.id, "t2");

  // Shuffle advances through remaining unplayed tracks without repeating
  policy.repeat = "off";
  policy.shuffle = true;
  ctrl.resetShuffleForToggle();
  ctrl.next(); // only t1 and t3 are unplayed; random()=0 picks t1
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ctrl.getCurrentTrack()?.id, "t1");
  ctrl.next(); // only t3 unplayed
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ctrl.getCurrentTrack()?.id, "t3");

  // Prev pops shuffle history back to t1
  ctrl.prev();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ctrl.getCurrentTrack()?.id, "t1");

  // Move and remove items keep queueIndex accurate
  ctrl.moveItem(0, 2); // [t2, t3, t1], currentTrack t1 moves from idx 0 -> 2
  assert.equal(ctrl.getSnapshot().queueIndex, 2);
  assert.equal(ctrl.getCurrentTrack()?.id, "t1");

  // End of queue with autoRadio=true appends deduplicated r1 and plays it
  policy.shuffle = false;
  ctrl.next();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(ctrl.getSnapshot().queue.map((t) => t.id).join(","), "t2,t3,t1,r1");
  assert.equal(ctrl.getCurrentTrack()?.id, "r1");
});

test("PlaybackQueueController: initial play failover and mid-song recovery skip failed providers", async () => {
  const failUrls = new Set([
    "http://127.0.0.1/stream/s1/youtube",
    "http://127.0.0.1/stream/s1/soundcloud",
  ]);
  const audio = makeFakeAudio({ failPlayUrls: failUrls });
  const triedProviders: string[] = [];
  const policy: PlaybackPolicy = {
    shuffle: false,
    repeat: "off",
    accounts: makeAccounts({ providerOrder: ["youtube", "soundcloud", "jiosaavn", "audius"] }),
    pluginsEnabled: true,
    chordsEnabled: false,
  };

  const transport: PlaybackTransport = {
    resolveTrackStream: async (track, _refresh, prov): Promise<PlaybackStream> => {
      const p = prov ?? "youtube";
      triedProviders.push(p);
      return {
        proxyUrl: `http://127.0.0.1/stream/${track.id}/${p}`,
        mimeType: "audio/mp4",
        bitrate: 160,
        isHls: false,
        qualityLabel: p,
        resolvedProvider: p as Track["provider"],
        title: track.title,
        artist: track.artist,
      };
    },
    prefetchTrackStream: async () => false,
    fetchYouTubeUpNext: async () => [],
  };

  const ctrl = new PlaybackQueueController(transport, audio.port, { getPolicy: () => policy });
  const s1 = makeTrack("s1");

  // Initial play fails on youtube & soundcloud, succeeds on jiosaavn
  await ctrl.playIndex(0, [s1]);
  assert.deepEqual(triedProviders, ["youtube", "soundcloud", "jiosaavn"]);
  assert.equal(ctrl.getSnapshot().activeQualityLabel, "jiosaavn");

  // Mid-song playback error triggers recovery skipping jiosaavn and falling over to next enabled provider (youtube -> fails -> audius!)
  // Actually initial play did not populate midSongRecovery.failedProviders, so currentProv="jiosaavn" is marked failed;
  // recovery tries youtube (fails play) -> soundcloud (fails play) -> audius (succeeds)!
  audio.setTime(42, 200);
  ctrl.handlePlaybackError("stream dropped");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(ctrl.getSnapshot().activeQualityLabel, "audius");
});

test("PlaybackQueueController: repeat-one resume race does not hijack newer track, explicit resumeTimeSec preserved, prev() skips live duration<=0", async () => {
  let resumeResolve!: (ok: boolean) => void;
  const playCalls: Array<{ url: string; resumeAt: number }> = [];
  let currentTime = 0;
  let duration = 0;
  let playing = false;
  let hasSrc = false;

  const port: AudioPlaybackPort = {
    abortActiveLoad: () => {},
    setMetadata: () => {},
    playStream: async (proxyUrl, _isHls, resumeAt) => {
      playCalls.push({ url: proxyUrl, resumeAt });
      hasSrc = true;
      playing = true;
    },
    stop: () => { playing = false; hasSrc = false; },
    pause: () => { playing = false; },
    resume: () => new Promise<boolean>((res) => { resumeResolve = res; }),
    seek: (sec) => { currentTime = sec; },
    isPlaying: () => playing,
    hasSource: () => hasSrc,
    getCurrentTime: () => currentTime,
    getSnapshot: () => ({ playing, currentTime, duration, error: null }),
  };

  let repeatMode: PlaybackPolicy["repeat"] = "one";
  const policy = (): PlaybackPolicy => ({
    shuffle: false,
    repeat: repeatMode,
    accounts: makeAccounts({ providerOrder: ["youtube", "soundcloud"] }),
    pluginsEnabled: false,
    chordsEnabled: false,
  });

  const transport: PlaybackTransport = {
    resolveTrackStream: async (track, _refresh, prov): Promise<PlaybackStream> => ({
      proxyUrl: `http://127.0.0.1/stream/${track.id}/${prov ?? "youtube"}`,
      mimeType: "audio/mp4",
      bitrate: 160,
      isHls: false,
      qualityLabel: prov ?? "youtube",
      resolvedProvider: (prov ?? "youtube") as Track["provider"],
      title: track.title,
      artist: track.artist,
    }),
    prefetchTrackStream: async () => false,
    fetchYouTubeUpNext: async () => [],
  };

  const ctrl = new PlaybackQueueController(transport, port, { getPolicy: policy });
  const t1 = makeTrack("t1");
  const t2 = makeTrack("t2");
  await ctrl.playIndex(0, [t1, t2]);

  // Trigger repeat-one advance -> calls audio.resume() which is pending
  ctrl.handleTrackEnded();
  // User immediately clicks next to play t2 before stale resume rejects/returns false
  await ctrl.playIndex(1);
  resumeResolve(false);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(ctrl.getCurrentTrack()?.id, "t2", "stale repeat-one resume failure must NOT replay t1");

  // Explicit resumeTimeSec passed to handlePlaybackError survives audio clock reset to 0
  currentTime = 0;
  playCalls.length = 0;
  ctrl.handlePlaybackError("embed died", 73.5);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(playCalls[0]?.resumeAt, 73.5);

  // prev() on stream with duration === 0 skips to previous track even if currentTime > 4
  repeatMode = "off";
  currentTime = 30;
  duration = 0;
  ctrl.prev();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(ctrl.getCurrentTrack()?.id, "t1");
});
