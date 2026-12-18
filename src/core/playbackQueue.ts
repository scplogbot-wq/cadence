// Headless Playback Queue controller: owns queue, history, shuffle unplayed set,
// repeat, multi-provider stream failover, mid-song recovery, auto-radio, and gapless prefetch.

import type { LinkedAccounts, PlaybackStream, ProviderKind, Track } from "../api/bridge.ts";
import type { PlaybackTransport } from "./hostTransport.ts";

export const CANONICAL_DEFAULT_PROVIDERS = [
  "youtube",
  "soundcloud",
  "jiosaavn",
  "audius",
  "jamendo",
  "archive",
] as const;

export function getEnabledProviders(accounts: LinkedAccounts, useOrder: boolean): string[] {
  const disabled = new Set(accounts.disabledProviders.map((d) => d.toLowerCase()));
  const hasJamendo = accounts.jamendoClientId.trim().length > 0;
  const source: readonly string[] = useOrder
    ? accounts.providerOrder.length > 0
      ? accounts.providerOrder
      : CANONICAL_DEFAULT_PROVIDERS
    : CANONICAL_DEFAULT_PROVIDERS;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of source) {
    const p = raw.toLowerCase();
    if (!disabled.has(p) && (p !== "jamendo" || hasJamendo) && !seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
  }
  if (!disabled.has("youtube") && !seen.has("youtube_embed")) out.push("youtube_embed");
  return out;
}

export interface AudioPlaybackSnapshot {
  playing: boolean;
  currentTime: number;
  duration: number;
  error: string | null;
}

export interface AudioPlaybackPort {
  abortActiveLoad(silent?: boolean): void;
  setMetadata(meta: { title: string; artist: string; album?: string; artwork?: string }): void;
  playStream(proxyUrl: string, isHls: boolean, resumeAtSec: number, isEmbed: boolean): Promise<void>;
  stop(): void;
  pause(): void;
  resume(): Promise<boolean>;
  seek(sec: number): void;
  isPlaying(): boolean;
  hasSource(): boolean;
  getCurrentTime(): number;
  getSnapshot(): AudioPlaybackSnapshot;
}

export interface PlaybackPolicy {
  shuffle: boolean;
  repeat: "off" | "all" | "one";
  accounts: LinkedAccounts;
  pluginsEnabled: boolean;
  chordsEnabled: boolean;
}

export interface PlaybackQueueSnapshot {
  queue: Track[];
  queueIndex: number;
  currentTrack: Track | null;
  history: Track[];
  resolvingId: string | null;
  activeQualityLabel: string;
  autoRadioLoading: boolean;
}

export interface PlaybackQueueOptions {
  getPolicy: () => PlaybackPolicy;
  onToast?: (msg: string) => void;
  onPrefetchNotation?: (track: Track, chordsEnabled: boolean) => void;
  resolveArtwork?: (url: string) => string;
  formatProviderLabel?: (provider: ProviderKind | string) => string;
  resolveTimeoutMs?: number;
  random?: () => number;
}

const EMPTY_QUEUE_SNAPSHOT: PlaybackQueueSnapshot = {
  queue: [],
  queueIndex: -1,
  currentTrack: null,
  history: [],
  resolvingId: null,
  activeQualityLabel: "",
  autoRadioLoading: false,
};

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = globalThis.setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (val) => {
        globalThis.clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        globalThis.clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export class PlaybackQueueController {
  private readonly transport: PlaybackTransport;
  private readonly audio: AudioPlaybackPort;
  private readonly getPolicy: () => PlaybackPolicy;
  private readonly onToast?: (msg: string) => void;
  private readonly onPrefetchNotation?: (track: Track, chordsEnabled: boolean) => void;
  private readonly resolveArtwork: (url: string) => string;
  private readonly formatProviderLabel: (provider: ProviderKind | string) => string;
  private readonly resolveTimeoutMs: number;
  private readonly random: () => number;
  private readonly listeners = new Set<() => void>();

  private snap: PlaybackQueueSnapshot = EMPTY_QUEUE_SNAPSHOT;
  private playRequestId = 0;
  private activeResolvedProvider = "";
  private activeResolvedAtMs = 0;
  private midSongRecovery: { trackId: string; failedProviders: string[]; attempts: number } = {
    trackId: "",
    failedProviders: [],
    attempts: 0,
  };
  private autoRadioInFlight = false;
  private shufflePlayed = new Set<string>();
  private shuffleHistory: number[] = [];
  private nextShuffleIdx = -1;
  private plannedPrefetchTrackId: string | null = null;
  private prefetchedTrackId: string | null = null;

  constructor(transport: PlaybackTransport, audio: AudioPlaybackPort, opts: PlaybackQueueOptions) {
    this.transport = transport;
    this.audio = audio;
    this.getPolicy = opts.getPolicy;
    this.onToast = opts.onToast;
    this.onPrefetchNotation = opts.onPrefetchNotation;
    this.resolveArtwork = opts.resolveArtwork ?? ((url) => url);
    this.formatProviderLabel = opts.formatProviderLabel ?? ((p) => String(p));
    this.resolveTimeoutMs = opts.resolveTimeoutMs ?? 95_000;
    this.random = opts.random ?? (() => Math.random());
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): PlaybackQueueSnapshot => this.snap;

  getCurrentTrack = (): Track | null => this.snap.currentTrack;

  isResolving = (): boolean => this.snap.resolvingId !== null;

  private emit(patch: Partial<PlaybackQueueSnapshot>): void {
    const nextQueue = patch.queue ?? this.snap.queue;
    const nextIndex = patch.queueIndex ?? this.snap.queueIndex;
    const nextCurrent = nextIndex >= 0 && nextIndex < nextQueue.length ? nextQueue[nextIndex] : null;
    const next: PlaybackQueueSnapshot = {
      ...this.snap,
      ...patch,
      queue: nextQueue,
      queueIndex: nextIndex,
      currentTrack: nextCurrent,
    };
    if (
      next.queue === this.snap.queue &&
      next.queueIndex === this.snap.queueIndex &&
      next.currentTrack === this.snap.currentTrack &&
      next.history === this.snap.history &&
      next.resolvingId === this.snap.resolvingId &&
      next.activeQualityLabel === this.snap.activeQualityLabel &&
      next.autoRadioLoading === this.snap.autoRadioLoading
    ) {
      return;
    }
    this.snap = next;
    for (const listener of this.listeners) listener();
  }

  cancelActiveResolve = (): void => {
    this.playRequestId += 1;
    this.emit({ resolvingId: null });
  };

  resetShuffleForToggle = (): void => {
    this.shufflePlayed.clear();
    this.shuffleHistory = [];
    this.nextShuffleIdx = -1;
    const cur = this.snap.currentTrack;
    if (cur) this.shufflePlayed.add(cur.id);
  };

  playIndex = async (
    index: number,
    listOverride?: Track[],
    forceRefresh = false,
    preferredProvider?: string,
    resumeAtSec = 0,
    opts?: { isRecoveryAttempt?: boolean; preserveShuffle?: boolean; skipHistory?: boolean },
  ): Promise<void> => {
    const list = listOverride ?? this.snap.queue;
    if (index < 0 || index >= list.length) return;
    const target = list[index];
    const policy = this.getPolicy();
    if (!policy.pluginsEnabled && (target.provider === "plugin" || target.provider === "local")) {
      this.onToast?.("Plugins and local library tracks are temporarily disabled.");
      return;
    }

    const reqId = ++this.playRequestId;
    const isRecovery = Boolean(opts?.isRecoveryAttempt);
    if (!isRecovery) {
      this.midSongRecovery = { trackId: target.id, failedProviders: [], attempts: 0 };
    }

    const prevTrack = this.snap.currentTrack;
    const nextHistory =
      !opts?.skipHistory && prevTrack && prevTrack.id !== target.id
        ? [prevTrack, ...this.snap.history.filter((t) => t.id !== prevTrack.id)].slice(0, 40)
        : this.snap.history;

    if (listOverride && !opts?.preserveShuffle) {
      this.shufflePlayed.clear();
      this.shuffleHistory = [];
      this.nextShuffleIdx = -1;
    }
    this.shufflePlayed.add(target.id);
    this.prefetchedTrackId = null;
    this.plannedPrefetchTrackId = null;

    this.emit({
      queue: list,
      queueIndex: index,
      history: nextHistory,
      resolvingId: target.id,
      activeQualityLabel: "",
    });

    this.audio.abortActiveLoad(true);
    this.audio.setMetadata({
      title: target.title,
      artist: target.artist,
      album: target.album,
      artwork: this.resolveArtwork(target.artworkUrl),
    });

    const clearResolving = () => {
      if (this.snap.resolvingId === target.id) {
        this.emit({ resolvingId: null });
      }
    };

    const tryStream = async (
      prov: string | undefined,
      refresh: boolean,
    ): Promise<{ ok: true } | { ok: false; stage: "resolve" | "play"; resolvedProvider?: string; error: string }> => {
      let stream: PlaybackStream;
      try {
        const resolver =
          target.provider === "plugin" && !prov && this.transport.resolvePluginTrackStream
            ? this.transport.resolvePluginTrackStream(target)
            : this.transport.resolveTrackStream(target, refresh, prov);
        stream = await withTimeout(
          resolver,
          this.resolveTimeoutMs,
          `Stream resolution timed out after ${Math.round(this.resolveTimeoutMs / 1000)}s`,
        );
      } catch (err) {
        return { ok: false, stage: "resolve", error: err instanceof Error ? err.message : String(err) };
      }
      if (reqId !== this.playRequestId) return { ok: true };
      const effectiveProv = stream.isEmbed ? "youtube_embed" : stream.resolvedProvider.toLowerCase();
      this.activeResolvedProvider = effectiveProv;
      this.activeResolvedAtMs = Date.now();
      this.emit({ activeQualityLabel: stream.qualityLabel || this.formatProviderLabel(stream.resolvedProvider) });
      try {
        await this.audio.playStream(stream.proxyUrl, stream.isHls, resumeAtSec, Boolean(stream.isEmbed));
        return { ok: true };
      } catch (err) {
        return {
          ok: false,
          stage: "play",
          resolvedProvider: effectiveProv,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    };

    const first = await tryStream(preferredProvider, forceRefresh);
    if (reqId !== this.playRequestId) return;
    if (first.ok) {
      clearResolving();
      return;
    }

    let lastErr = first.error;
    const isMidSongRecovery = isRecovery && this.midSongRecovery.trackId === target.id;
    if (target.provider !== "radio" && ((!preferredProvider && first.stage === "play") || isMidSongRecovery)) {
      const tried = new Set<string>(isMidSongRecovery ? this.midSongRecovery.failedProviders : []);
      if (preferredProvider) tried.add(preferredProvider.toLowerCase());
      if (first.resolvedProvider) tried.add(first.resolvedProvider.toLowerCase());
      for (const prov of getEnabledProviders(this.getPolicy().accounts, true)) {
        if (reqId !== this.playRequestId) return;
        if (tried.has(prov)) continue;
        tried.add(prov);
        if (isMidSongRecovery) this.midSongRecovery.failedProviders = Array.from(tried);
        const retry = await tryStream(prov, true);
        if (reqId !== this.playRequestId) return;
        if (retry.ok) {
          clearResolving();
          return;
        }
        if (retry.error) lastErr = retry.error;
      }
    }

    if (reqId !== this.playRequestId) return;
    this.audio.stop();
    this.emit({ activeQualityLabel: "", resolvingId: null });
    this.onToast?.(lastErr);
  };

  playTrack = (track: Track, index: number, list: Track[]): void => {
    void this.playIndex(index, list.length ? list : [track]);
  };

  addToQueue = (track: Track): void => {
    this.emit({ queue: [...this.snap.queue, track] });
    this.onToast?.(`Added "${track.title}" to queue`);
  };

  appendAutoRadio = async (seed: Track, playFirstAppended = false): Promise<void> => {
    if (seed.provider === "radio" || this.autoRadioInFlight) return;
    const reqAtStart = this.playRequestId;
    this.autoRadioInFlight = true;
    this.emit({ autoRadioLoading: true });
    try {
      const related = await this.transport.fetchYouTubeUpNext(seed, 10);
      if (related.length === 0 || (playFirstAppended && this.playRequestId !== reqAtStart)) return;
      const curQueue = this.snap.queue;
      const existing = new Set(curQueue.map((t) => t.id));
      const fresh = related.filter((r) => !existing.has(r.id));
      if (fresh.length === 0) {
        if (!playFirstAppended) this.onToast?.("Auto-Radio found no new tracks to add");
        return;
      }
      const nextQueue = [...curQueue, ...fresh];
      this.emit({ queue: nextQueue });
      if (playFirstAppended) {
        await this.playIndex(curQueue.length, nextQueue, false, undefined, 0, { preserveShuffle: true });
      } else {
        this.onToast?.(`Auto-Radio added ${fresh.length} related tracks`);
      }
    } catch {
      // Silent if Auto-Radio unavailable
    } finally {
      this.autoRadioInFlight = false;
      this.emit({ autoRadioLoading: false });
    }
  };

  advance = (allowRepeatOne: boolean): void => {
    const curQueue = this.snap.queue;
    const curIdx = this.snap.queueIndex;
    const curTrack = this.snap.currentTrack;
    const policy = this.getPolicy();
    if (curQueue.length === 0) return;

    if (allowRepeatOne && policy.repeat === "one") {
      const streamAgeMs = this.activeResolvedAtMs > 0 ? Date.now() - this.activeResolvedAtMs : 0;
      if (curTrack && curTrack.provider !== "local" && streamAgeMs > 45 * 60_000) {
        void this.playIndex(curIdx, undefined, true);
        return;
      }
      const reqId = this.playRequestId;
      this.audio.seek(0);
      void this.audio
        .resume()
        .then((ok) => {
          if (reqId !== this.playRequestId) return;
          if (!ok && curIdx >= 0 && curIdx < this.snap.queue.length) {
            void this.playIndex(curIdx, undefined, true);
          }
        })
        .catch(() => {
          if (reqId !== this.playRequestId) return;
          if (curIdx >= 0 && curIdx < this.snap.queue.length) {
            void this.playIndex(curIdx, undefined, true);
          }
        });
      return;
    }

    if (policy.shuffle && curQueue.length > 1) {
      if (curTrack) this.shufflePlayed.add(curTrack.id);
      const unplayed: number[] = [];
      for (let i = 0; i < curQueue.length; i++) {
        if (i !== curIdx && !this.shufflePlayed.has(curQueue[i].id)) unplayed.push(i);
      }
      let nextIdx = this.nextShuffleIdx;
      if (unplayed.length > 0) {
        if (!unplayed.includes(nextIdx)) {
          nextIdx = unplayed[Math.floor(this.random() * unplayed.length)];
        }
        this.nextShuffleIdx = -1;
        if (curIdx >= 0) this.shuffleHistory = [...this.shuffleHistory.slice(-39), curIdx];
        void this.playIndex(nextIdx);
        return;
      }
      this.nextShuffleIdx = -1;
      if (policy.repeat === "all") {
        this.shufflePlayed.clear();
        if (curTrack) this.shufflePlayed.add(curTrack.id);
        let pick = nextIdx >= 0 && nextIdx < curQueue.length && nextIdx !== curIdx
          ? nextIdx
          : Math.floor(this.random() * curQueue.length);
        if (pick === curIdx) pick = (curIdx + 1) % curQueue.length;
        if (curIdx >= 0) this.shuffleHistory = [...this.shuffleHistory.slice(-39), curIdx];
        void this.playIndex(pick);
        return;
      }
      if (policy.accounts.autoRadio && curTrack) void this.appendAutoRadio(curTrack, true);
      return;
    }

    if (curIdx + 1 < curQueue.length) void this.playIndex(curIdx + 1);
    else if (policy.repeat === "all") void this.playIndex(0);
    else if (policy.accounts.autoRadio && curTrack) void this.appendAutoRadio(curTrack, true);
  };

  next = (): void => {
    this.advance(false);
  };

  handleTrackEnded = (): void => {
    this.midSongRecovery = { trackId: "", failedProviders: [], attempts: 0 };
    this.advance(true);
  };

  prev = (): void => {
    const curTrack = this.snap.currentTrack;
    const snap = this.audio.getSnapshot();
    const isLive = curTrack?.provider === "radio" || !Number.isFinite(snap.duration) || snap.duration <= 0;
    if (!isLive && this.audio.getCurrentTime() > 4) {
      this.audio.seek(0);
      return;
    }
    const curIdx = this.snap.queueIndex;
    const policy = this.getPolicy();
    if (policy.shuffle && this.shuffleHistory.length > 0) {
      const prevIdx = this.shuffleHistory.pop()!;
      if (prevIdx >= 0 && prevIdx < this.snap.queue.length && prevIdx !== curIdx) {
        void this.playIndex(prevIdx);
        return;
      }
    }
    if (curIdx > 0) void this.playIndex(curIdx - 1);
    else if (this.snap.queue.length > 0 && policy.repeat === "all") void this.playIndex(this.snap.queue.length - 1);
    else if (curIdx === 0) this.audio.seek(0);
  };

  togglePlay = (fallbackTracks?: Track[]): void => {
    if (this.snap.resolvingId !== null) {
      this.playRequestId += 1;
      this.emit({ resolvingId: null });
      this.audio.abortActiveLoad(true);
      return;
    }
    const snap = this.audio.getSnapshot();
    const curTrack = this.snap.currentTrack;
    if (snap.playing) {
      this.audio.pause();
    } else if (curTrack) {
      if (!this.audio.hasSource() || snap.error) {
        void this.playIndex(this.snap.queueIndex, undefined, Boolean(snap.error));
      } else {
        void this.audio.resume();
      }
    } else if (fallbackTracks && fallbackTracks.length > 0) {
      void this.playIndex(0, fallbackTracks);
    }
  };

  handlePlaybackError = (msg: string, resumeTimeSec?: number): void => {
    const idx = this.snap.queueIndex;
    const curTrack = this.snap.currentTrack;
    if (curTrack && this.snap.resolvingId === null) {
      const rec = this.midSongRecovery;
      const sameTrack = rec.trackId === curTrack.id;
      const failed = sameTrack ? [...rec.failedProviders] : [];
      const attempts = sameTrack ? rec.attempts : 0;
      const currentProv = this.activeResolvedProvider;
      if (currentProv && !failed.includes(currentProv)) failed.push(currentProv);

      if (curTrack.provider === "radio") {
        if (attempts < 1) {
          this.midSongRecovery = { trackId: curTrack.id, failedProviders: ["radio"], attempts: attempts + 1 };
          void this.playIndex(idx, undefined, true, undefined, 0, { isRecoveryAttempt: true });
          return;
        }
      } else if (attempts < 3) {
        const nextProv = getEnabledProviders(this.getPolicy().accounts, true).find((p) => !failed.includes(p));
        if (nextProv) {
          this.midSongRecovery = { trackId: curTrack.id, failedProviders: [...failed, nextProv], attempts: attempts + 1 };
          const resumeAt = typeof resumeTimeSec === "number" && Number.isFinite(resumeTimeSec) && resumeTimeSec > 0
            ? resumeTimeSec
            : this.audio.getCurrentTime();
          void this.playIndex(idx, undefined, true, nextProv, resumeAt, { isRecoveryAttempt: true });
          return;
        }
      }
    }
    this.onToast?.(msg);
  };

  moveItem = (from: number, to: number): void => {
    const curQ = this.snap.queue;
    if (from === to || from < 0 || to < 0 || from >= curQ.length || to >= curQ.length) return;
    const copy = [...curQ];
    const [item] = copy.splice(from, 1);
    copy.splice(to, 0, item);
    const remap = (idx: number) =>
      idx === from ? to : from < idx && to >= idx ? idx - 1 : from > idx && to <= idx ? idx + 1 : idx;
    this.shuffleHistory = this.shuffleHistory.map(remap);
    this.emit({ queue: copy, queueIndex: remap(this.snap.queueIndex) });
  };

  removeItem = (idx: number): void => {
    const curQ = this.snap.queue;
    if (idx < 0 || idx >= curQ.length) return;
    const removed = curQ[idx];
    const next = curQ.filter((_, i) => i !== idx);
    this.shuffleHistory = this.shuffleHistory.filter((i) => i !== idx).map((i) => (i > idx ? i - 1 : i));
    if (removed && !next.some((t) => t.id === removed.id)) {
      this.shufflePlayed.delete(removed.id);
    }

    const curIdx = this.snap.queueIndex;
    if (idx < curIdx) {
      this.emit({ queue: next, queueIndex: Math.max(0, curIdx - 1) });
    } else if (idx === curIdx) {
      const wasPlaying = this.audio.isPlaying();
      this.playRequestId += 1;
      this.audio.stop();
      const nextIdx = next.length > 0 ? Math.min(idx, next.length - 1) : -1;
      this.emit({ queue: next, queueIndex: nextIdx, resolvingId: null, activeQualityLabel: "" });
      if (wasPlaying && nextIdx >= 0) {
        void this.playIndex(nextIdx, next, false, undefined, 0, { preserveShuffle: true });
      }
    } else {
      this.emit({ queue: next });
    }
  };

  clearQueue = (): void => {
    this.playRequestId += 1;
    this.audio.stop();
    this.shuffleHistory = [];
    this.shufflePlayed.clear();
    this.nextShuffleIdx = -1;
    this.emit({ queue: [], queueIndex: -1, resolvingId: null, activeQualityLabel: "" });
  };

  playHistoryTrack = (track: Track): void => {
    const curQ = this.snap.queue;
    const existingIdx = curQ.findIndex((x) => x.id === track.id);
    if (existingIdx >= 0) {
      void this.playIndex(existingIdx, curQ, false, undefined, 0, { preserveShuffle: true });
      return;
    }
    const insertAt = Math.max(0, Math.min(curQ.length, this.snap.queueIndex + 1));
    const nextQ = [...curQ.slice(0, insertAt), track, ...curQ.slice(insertAt)];
    void this.playIndex(insertAt, nextQ, false, undefined, 0, { preserveShuffle: true });
  };

  replaceCurrentTrack = (candidate: Track, resumeAtSec: number): void => {
    const curIdx = this.snap.queueIndex;
    const curQueue = this.snap.queue;
    if (curIdx < 0 || curIdx >= curQueue.length) return;
    const replaced = curQueue.map((t, idx) => (idx === curIdx ? candidate : t));
    void this.playIndex(curIdx, replaced, true, undefined, resumeAtSec, { preserveShuffle: true, skipHistory: true });
  };

  /**
   * Compute and latch the next track candidate for gapless prefetching.
   * Returns null when prefetch does not apply (repeat one, radio, empty queue).
   */
  planNextTrackForPrefetch(): Track | null {
    this.prefetchedTrackId = null;
    this.nextShuffleIdx = -1;
    this.plannedPrefetchTrackId = null;

    const { queue, queueIndex, currentTrack } = this.snap;
    const policy = this.getPolicy();
    if (queueIndex < 0 || queue.length === 0 || policy.repeat === "one") return null;

    let nextIdx = -1;
    if (policy.shuffle && queue.length > 1) {
      const unplayed: number[] = [];
      for (let i = 0; i < queue.length; i++) {
        if (i !== queueIndex && !this.shufflePlayed.has(queue[i].id)) unplayed.push(i);
      }
      if (unplayed.length > 0) {
        nextIdx = unplayed[Math.floor(this.random() * unplayed.length)];
        this.nextShuffleIdx = nextIdx;
      } else if (policy.repeat === "all") {
        let pick = Math.floor(this.random() * queue.length);
        if (pick === queueIndex) pick = (queueIndex + 1) % queue.length;
        this.nextShuffleIdx = pick;
        nextIdx = pick;
      }
    } else if (queueIndex + 1 < queue.length) {
      nextIdx = queueIndex + 1;
    } else if (policy.repeat === "all" && queue.length > 1) {
      nextIdx = 0;
    }

    if (nextIdx < 0) return null;
    const nextTrack = queue[nextIdx];
    if (!nextTrack || nextTrack.provider === "radio" || nextTrack.id === currentTrack?.id) return null;
    this.plannedPrefetchTrackId = nextTrack.id;
    return nextTrack;
  }

  /**
   * Trigger gapless stream + notation prefetch once playback crosses 70% or <=20s remaining.
   * Returns true if prefetch fired (or already fired for `nextTrack`).
   */
  maybePrefetchOnTimeUpdate(nextTrack: Track, audioSnap: Pick<AudioPlaybackSnapshot, "playing" | "currentTime" | "duration">): boolean {
    if (this.prefetchedTrackId === nextTrack.id) return true;
    if (this.plannedPrefetchTrackId && this.plannedPrefetchTrackId !== nextTrack.id) return false;
    if (!audioSnap.playing || audioSnap.duration <= 20) return false;
    if (audioSnap.currentTime / audioSnap.duration >= 0.7 || audioSnap.duration - audioSnap.currentTime <= 20) {
      this.prefetchedTrackId = nextTrack.id;
      if (nextTrack.provider !== "local" && nextTrack.provider !== "plugin") {
        void this.transport.prefetchTrackStream(nextTrack);
      }
      this.onPrefetchNotation?.(nextTrack, this.getPolicy().chordsEnabled);
      return true;
    }
    return false;
  }
}
