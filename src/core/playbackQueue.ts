import type { LinkedAccounts, PlaybackStream, ProviderKind, Track } from "../api/bridge.ts";
import type { PlaybackTransport } from "./hostTransport.ts";

export const CANONICAL_DEFAULT_PROVIDERS = ["youtube", "soundcloud", "jiosaavn", "audius", "jamendo", "archive"] as const;

export function getEnabledProviders(accounts: LinkedAccounts, useOrder: boolean): string[] {
  const disabled = new Set(accounts.disabledProviders.map((d) => d.toLowerCase()));
  const hasJamendo = accounts.jamendoClientId.trim().length > 0;
  const src: readonly string[] = useOrder && accounts.providerOrder.length > 0 ? accounts.providerOrder : CANONICAL_DEFAULT_PROVIDERS;
  const seen = new Set<string>(), out: string[] = [];
  for (const raw of src) {
    const p = raw.toLowerCase();
    if (!disabled.has(p) && (p !== "jamendo" || hasJamendo) && !seen.has(p)) { seen.add(p); out.push(p); }
  }
  if (!disabled.has("youtube") && !seen.has("youtube_embed")) out.push("youtube_embed");
  return out;
}

export interface AudioPlaybackSnapshot { playing: boolean; currentTime: number; duration: number; error: string | null; }
export interface AudioPlaybackPort {
  abortActiveLoad(silent?: boolean): void;
  setMetadata(meta: { title: string; artist: string; album?: string; artwork?: string }): void;
  playStream(proxyUrl: string, isHls: boolean, resumeAtSec: number, isEmbed: boolean): Promise<void>;
  stop(): void; pause(): void; resume(): Promise<boolean>; seek(sec: number): void;
  isPlaying(): boolean; hasSource(): boolean; getCurrentTime(): number; getSnapshot(): AudioPlaybackSnapshot;
}
export interface PlaybackPolicy { shuffle: boolean; repeat: "off" | "all" | "one"; accounts: LinkedAccounts; pluginsEnabled: boolean; chordsEnabled: boolean; }
export interface PlaybackQueueSnapshot { queue: Track[]; queueIndex: number; currentTrack: Track | null; history: Track[]; resolvingId: string | null; activeQualityLabel: string; autoRadioLoading: boolean; }
export interface PlaybackQueueOptions {
  getPolicy: () => PlaybackPolicy; onToast?: (msg: string) => void; onPrefetchNotation?: (track: Track, chordsEnabled: boolean) => void;
  resolveArtwork?: (url: string) => string; formatProviderLabel?: (provider: ProviderKind | string) => string; resolveTimeoutMs?: number; random?: () => number;
}

const EMPTY_QUEUE: PlaybackQueueSnapshot = { queue: [], queueIndex: -1, currentTrack: null, history: [], resolvingId: null, activeQualityLabel: "", autoRadioLoading: false };
const withTimeout = <T>(p: Promise<T>, ms: number, msg: string) => new Promise<T>((res, rej) => {
  const t = globalThis.setTimeout(() => rej(new Error(msg)), ms);
  p.then((v) => { globalThis.clearTimeout(t); res(v); }, (e) => { globalThis.clearTimeout(t); rej(e); });
});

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

  private snap: PlaybackQueueSnapshot = EMPTY_QUEUE;
  private playRequestId = 0;
  private activeResolvedProvider = "";
  private activeResolvedAtMs = 0;
  private midSongRecovery = { trackId: "", failedProviders: [] as string[], attempts: 0 };
  private autoRadioInFlight = false;
  private queueClearSeq = 0;
  private shufflePlayed = new Set<number>();
  private shuffleHistory: number[] = [];
  private nextShuffleIdx = -1;
  private plannedPrefetchTrackId: string | null = null;
  private prefetchedTrackId: string | null = null;

  constructor(transport: PlaybackTransport, audio: AudioPlaybackPort, opts: PlaybackQueueOptions) {
    this.transport = transport; this.audio = audio; this.getPolicy = opts.getPolicy;
    this.onToast = opts.onToast; this.onPrefetchNotation = opts.onPrefetchNotation;
    this.resolveArtwork = opts.resolveArtwork ?? ((u) => u);
    this.formatProviderLabel = opts.formatProviderLabel ?? String;
    this.resolveTimeoutMs = opts.resolveTimeoutMs ?? 95_000;
    this.random = opts.random ?? (() => Math.random());
  }

  subscribe = (l: () => void) => { this.listeners.add(l); return () => { this.listeners.delete(l); }; };
  getSnapshot = () => this.snap;
  getCurrentTrack = () => this.snap.currentTrack;
  isResolving = () => this.snap.resolvingId !== null;

  private emit(patch: Partial<PlaybackQueueSnapshot>): void {
    const queue = patch.queue ?? this.snap.queue, queueIndex = patch.queueIndex ?? this.snap.queueIndex;
    const currentTrack = queueIndex >= 0 && queueIndex < queue.length ? queue[queueIndex] : null;
    const next: PlaybackQueueSnapshot = { ...this.snap, ...patch, queue, queueIndex, currentTrack };
    if (next.queue === this.snap.queue && next.queueIndex === this.snap.queueIndex && next.currentTrack === this.snap.currentTrack && next.history === this.snap.history && next.resolvingId === this.snap.resolvingId && next.activeQualityLabel === this.snap.activeQualityLabel && next.autoRadioLoading === this.snap.autoRadioLoading) return;
    this.snap = next;
    for (const l of this.listeners) l();
  }

  cancelActiveResolve = () => { this.playRequestId += 1; this.emit({ resolvingId: null }); };
  resetShuffleForToggle = () => { this.shufflePlayed.clear(); this.shuffleHistory = []; this.nextShuffleIdx = -1; if (this.snap.queueIndex >= 0) this.shufflePlayed.add(this.snap.queueIndex); };

  playIndex = async (
    index: number, listOverride?: Track[], forceRefresh = false, preferredProvider?: string, resumeAtSec = 0,
    opts?: { isRecoveryAttempt?: boolean; preserveShuffle?: boolean; skipHistory?: boolean },
  ): Promise<void> => {
    const list = listOverride ?? this.snap.queue;
    if (index < 0 || index >= list.length) return;
    const target = list[index];
    if (!this.getPolicy().pluginsEnabled && (target.provider === "plugin" || target.provider === "local")) {
      this.onToast?.("Plugins and local library tracks are temporarily disabled."); return;
    }
    const reqId = ++this.playRequestId, isRec = Boolean(opts?.isRecoveryAttempt);
    if (!isRec) this.midSongRecovery = { trackId: target.id, failedProviders: [], attempts: 0 };
    const prev = this.snap.currentTrack;
    const history = !opts?.skipHistory && prev && prev.id !== target.id ? [prev, ...this.snap.history.filter((t) => t.id !== prev.id)].slice(0, 40) : this.snap.history;
    if (listOverride && !opts?.preserveShuffle) { this.shufflePlayed.clear(); this.shuffleHistory = []; this.nextShuffleIdx = -1; }
    this.shufflePlayed.add(index); this.prefetchedTrackId = null; this.plannedPrefetchTrackId = null;
    this.emit({ queue: list, queueIndex: index, history, resolvingId: target.id, activeQualityLabel: "" });
    this.audio.abortActiveLoad(true);
    this.audio.setMetadata({ title: target.title, artist: target.artist, album: target.album, artwork: this.resolveArtwork(target.artworkUrl) });
    const clearRes = () => { if (this.snap.resolvingId === target.id) this.emit({ resolvingId: null }); };

    const tryStream = async (prov: string | undefined, refresh: boolean): Promise<{ ok: true } | { ok: false; stage: "resolve" | "play"; resolvedProvider?: string; error: string }> => {
      let stream: PlaybackStream;
      try {
        const resP = target.provider === "plugin" && !prov && this.transport.resolvePluginTrackStream
          ? this.transport.resolvePluginTrackStream(target)
          : this.transport.resolveTrackStream(target, refresh, prov);
        stream = await withTimeout(resP, this.resolveTimeoutMs, `Stream resolution timed out after ${Math.round(this.resolveTimeoutMs / 1000)}s`);
      } catch (err) { return { ok: false, stage: "resolve", error: err instanceof Error ? err.message : String(err) }; }
      if (reqId !== this.playRequestId) return { ok: true };
      const eff = stream.isEmbed ? "youtube_embed" : stream.resolvedProvider.toLowerCase();
      this.activeResolvedProvider = eff; this.activeResolvedAtMs = Date.now();
      this.emit({ activeQualityLabel: stream.qualityLabel || this.formatProviderLabel(stream.resolvedProvider) });
      try { await this.audio.playStream(stream.proxyUrl, stream.isHls, resumeAtSec, Boolean(stream.isEmbed)); return { ok: true }; }
      catch (err) { return { ok: false, stage: "play", resolvedProvider: eff, error: err instanceof Error ? err.message : String(err) }; }
    };

    const first = await tryStream(preferredProvider, forceRefresh);
    if (reqId !== this.playRequestId) return;
    if (first.ok) { clearRes(); return; }
    let lastErr = first.error;
    const isMidRec = isRec && this.midSongRecovery.trackId === target.id;
    if (target.provider !== "radio" && ((!preferredProvider && first.stage === "play") || isMidRec)) {
      const tried = new Set<string>(isMidRec ? this.midSongRecovery.failedProviders : []);
      if (preferredProvider) tried.add(preferredProvider.toLowerCase());
      if (first.resolvedProvider) tried.add(first.resolvedProvider.toLowerCase());
      const enabled = getEnabledProviders(this.getPolicy().accounts, true);
      const candidates = target.provider === "archive" || enabled.every((p) => p === "archive") ? enabled : enabled.filter((p) => p !== "archive");
      for (const prov of candidates) {
        if (reqId !== this.playRequestId) return;
        if (tried.has(prov)) continue;
        tried.add(prov);
        if (isMidRec) this.midSongRecovery.failedProviders = Array.from(tried);
        const retry = await tryStream(prov, true);
        if (reqId !== this.playRequestId) return;
        if (retry.ok) { clearRes(); return; }
        if (retry.error && (retry.stage === "play" || !lastErr)) lastErr = retry.error;
      }
    }
    if (reqId !== this.playRequestId) return;
    this.audio.stop();
    this.emit({ activeQualityLabel: "", resolvingId: null });
    this.onToast?.(lastErr);
  };

  playTrack = (track: Track, index: number, list: Track[]) => { void this.playIndex(index, list.length ? list : [track]); };
  addToQueue = (track: Track) => { this.emit({ queue: [...this.snap.queue, track] }); this.onToast?.(`Added "${track.title}" to queue`); };

  appendAutoRadio = async (seed: Track, playFirst = false): Promise<void> => {
    if (seed.provider === "radio" || this.autoRadioInFlight) return;
    const reqAt = this.playRequestId, clearAt = this.queueClearSeq;
    this.autoRadioInFlight = true; this.emit({ autoRadioLoading: true });
    try {
      const rel = await this.transport.fetchYouTubeUpNext(seed, 10);
      if (this.queueClearSeq !== clearAt || rel.length === 0 || (playFirst && this.playRequestId !== reqAt)) return;
      const cur = this.snap.queue, seen = new Set(cur.map((t) => t.id)), fresh: Track[] = [];
      for (const r of rel) if (!seen.has(r.id)) { seen.add(r.id); fresh.push(r); }
      if (!fresh.length) { if (!playFirst) this.onToast?.("Auto-Radio found no new tracks to add"); return; }
      const nextQ = [...cur, ...fresh];
      this.emit({ queue: nextQ });
      if (playFirst) await this.playIndex(cur.length, nextQ, false, undefined, 0, { preserveShuffle: true });
      else this.onToast?.(`Auto-Radio added ${fresh.length} related tracks`);
    } catch { /* silent */ } finally { this.autoRadioInFlight = false; this.emit({ autoRadioLoading: false }); }
  };

  private unplayedIndices(qLen: number, curIdx: number): number[] {
    const out: number[] = [];
    for (let i = 0; i < qLen; i++) if (i !== curIdx && !this.shufflePlayed.has(i)) out.push(i);
    return out;
  }

  advance = (allowRepeatOne: boolean): void => {
    const { queue, queueIndex: idx, currentTrack: cur } = this.snap, policy = this.getPolicy();
    if (!queue.length) return;
    if (allowRepeatOne && policy.repeat === "one") {
      if (cur && cur.provider !== "local" && this.activeResolvedAtMs > 0 && Date.now() - this.activeResolvedAtMs > 45 * 60_000) { void this.playIndex(idx, undefined, true); return; }
      const reqId = this.playRequestId;
      this.audio.seek(0);
      const retry = () => { if (reqId === this.playRequestId && idx >= 0 && idx < this.snap.queue.length) void this.playIndex(idx, undefined, true); };
      void this.audio.resume().then((ok) => { if (!ok) retry(); }).catch(retry);
      return;
    }
    if (policy.shuffle && queue.length > 1) {
      if (idx >= 0) this.shufflePlayed.add(idx);
      const unplayed = this.unplayedIndices(queue.length, idx);
      let nextIdx = this.nextShuffleIdx;
      if (unplayed.length > 0) {
        if (!unplayed.includes(nextIdx)) nextIdx = unplayed[Math.floor(this.random() * unplayed.length)];
        this.nextShuffleIdx = -1;
        if (idx >= 0) this.shuffleHistory = [...this.shuffleHistory.slice(-39), idx];
        void this.playIndex(nextIdx); return;
      }
      this.nextShuffleIdx = -1;
      if (policy.repeat === "all") {
        this.shufflePlayed.clear(); if (idx >= 0) this.shufflePlayed.add(idx);
        let pick = nextIdx >= 0 && nextIdx < queue.length && nextIdx !== idx ? nextIdx : Math.floor(this.random() * queue.length);
        if (pick === idx) pick = (idx + 1) % queue.length;
        if (idx >= 0) this.shuffleHistory = [...this.shuffleHistory.slice(-39), idx];
        void this.playIndex(pick); return;
      }
      if (policy.accounts.autoRadio && cur) void this.appendAutoRadio(cur, true);
      return;
    }
    if (idx + 1 < queue.length) void this.playIndex(idx + 1);
    else if (policy.repeat === "all") void this.playIndex(0);
    else if (policy.accounts.autoRadio && cur) void this.appendAutoRadio(cur, true);
  };

  next = () => this.advance(false);
  handleTrackEnded = () => { this.midSongRecovery = { trackId: "", failedProviders: [], attempts: 0 }; this.advance(true); };

  prev = (): void => {
    const cur = this.snap.currentTrack, s = this.audio.getSnapshot();
    const isLive = cur?.provider === "radio" || !Number.isFinite(s.duration) || s.duration <= 0;
    if (!isLive && this.audio.getCurrentTime() > 4) { this.audio.seek(0); return; }
    const idx = this.snap.queueIndex, policy = this.getPolicy();
    if (policy.shuffle && this.shuffleHistory.length > 0) {
      const p = this.shuffleHistory.pop()!;
      if (p >= 0 && p < this.snap.queue.length && p !== idx) { void this.playIndex(p); return; }
    }
    if (idx > 0) void this.playIndex(idx - 1);
    else if (this.snap.queue.length > 0 && policy.repeat === "all") void this.playIndex(this.snap.queue.length - 1);
    else if (idx === 0) this.audio.seek(0);
  };

  togglePlay = (fallbackTracks?: Track[]): void => {
    if (this.snap.resolvingId !== null) { this.playRequestId += 1; this.emit({ resolvingId: null }); this.audio.abortActiveLoad(true); return; }
    const s = this.audio.getSnapshot(), cur = this.snap.currentTrack;
    if (s.playing) this.audio.pause();
    else if (cur) { if (!this.audio.hasSource() || s.error) void this.playIndex(this.snap.queueIndex, undefined, Boolean(s.error)); else void this.audio.resume(); }
    else if (fallbackTracks?.length) void this.playIndex(0, fallbackTracks);
  };

  handlePlaybackError = (msg: string, resumeTimeSec?: number): void => {
    const { queueIndex: idx, currentTrack: cur, resolvingId } = this.snap;
    if (cur && resolvingId === null) {
      const same = this.midSongRecovery.trackId === cur.id;
      const failed = same ? [...this.midSongRecovery.failedProviders] : [], attempts = same ? this.midSongRecovery.attempts : 0;
      if (this.activeResolvedProvider && !failed.includes(this.activeResolvedProvider)) failed.push(this.activeResolvedProvider);
      if (cur.provider === "radio") {
        if (attempts < 1) { this.midSongRecovery = { trackId: cur.id, failedProviders: ["radio"], attempts: attempts + 1 }; void this.playIndex(idx, undefined, true, undefined, 0, { isRecoveryAttempt: true }); return; }
      } else if (attempts < 3) {
        const enabled = getEnabledProviders(this.getPolicy().accounts, true);
        const candidates = cur.provider === "archive" || enabled.every((p) => p === "archive") ? enabled : enabled.filter((p) => p !== "archive");
        const nextProv = candidates.find((p) => !failed.includes(p));
        if (nextProv) {
          this.midSongRecovery = { trackId: cur.id, failedProviders: [...failed, nextProv], attempts: attempts + 1 };
          const at = typeof resumeTimeSec === "number" && Number.isFinite(resumeTimeSec) && resumeTimeSec > 0 ? resumeTimeSec : this.audio.getCurrentTime();
          void this.playIndex(idx, undefined, true, nextProv, at, { isRecoveryAttempt: true }); return;
        }
      }
    }
    this.onToast?.(msg);
  };

  moveItem = (from: number, to: number): void => {
    const q = this.snap.queue;
    if (from === to || from < 0 || to < 0 || from >= q.length || to >= q.length) return;
    const copy = [...q]; copy.splice(to, 0, copy.splice(from, 1)[0]);
    const remap = (i: number) => i === from ? to : from < i && to >= i ? i - 1 : from > i && to <= i ? i + 1 : i;
    this.shuffleHistory = this.shuffleHistory.map(remap);
    this.shufflePlayed = new Set(Array.from(this.shufflePlayed, remap));
    if (this.nextShuffleIdx >= 0) this.nextShuffleIdx = remap(this.nextShuffleIdx);
    this.emit({ queue: copy, queueIndex: remap(this.snap.queueIndex) });
  };

  removeItem = (idx: number): void => {
    const q = this.snap.queue;
    if (idx < 0 || idx >= q.length) return;
    const next = q.filter((_, i) => i !== idx), shift = (i: number) => (i > idx ? i - 1 : i);
    this.shuffleHistory = this.shuffleHistory.filter((i) => i !== idx).map(shift);
    this.shufflePlayed = new Set(Array.from(this.shufflePlayed).filter((i) => i !== idx).map(shift));
    if (this.nextShuffleIdx === idx) this.nextShuffleIdx = -1; else if (this.nextShuffleIdx > idx) this.nextShuffleIdx -= 1;
    const cur = this.snap.queueIndex;
    if (idx < cur) this.emit({ queue: next, queueIndex: Math.max(0, cur - 1) });
    else if (idx === cur) {
      const was = this.audio.isPlaying(); this.playRequestId += 1; this.audio.stop();
      const ni = next.length ? Math.min(idx, next.length - 1) : -1;
      this.emit({ queue: next, queueIndex: ni, resolvingId: null, activeQualityLabel: "" });
      if (was && ni >= 0) void this.playIndex(ni, next, false, undefined, 0, { preserveShuffle: true });
    } else this.emit({ queue: next });
  };

  clearQueue = (): void => {
    this.queueClearSeq += 1; this.playRequestId += 1; this.audio.stop();
    this.shuffleHistory = []; this.shufflePlayed.clear(); this.nextShuffleIdx = -1;
    this.plannedPrefetchTrackId = null; this.prefetchedTrackId = null;
    this.emit({ queue: [], queueIndex: -1, resolvingId: null, activeQualityLabel: "" });
  };

  playHistoryTrack = (track: Track): void => {
    const q = this.snap.queue, ex = q.findIndex((x) => x.id === track.id);
    if (ex >= 0) { void this.playIndex(ex, q, false, undefined, 0, { preserveShuffle: true }); return; }
    const at = Math.max(0, Math.min(q.length, this.snap.queueIndex + 1));
    const nextQ = [...q.slice(0, at), track, ...q.slice(at)];
    this.shufflePlayed = new Set(Array.from(this.shufflePlayed, (i) => (i >= at ? i + 1 : i)));
    this.shuffleHistory = this.shuffleHistory.map((i) => (i >= at ? i + 1 : i));
    if (this.nextShuffleIdx >= at) this.nextShuffleIdx += 1;
    void this.playIndex(at, nextQ, false, undefined, 0, { preserveShuffle: true });
  };

  replaceCurrentTrack = (cand: Track, resumeAtSec: number): void => {
    const { queueIndex: i, queue: q } = this.snap;
    if (i < 0 || i >= q.length) return;
    void this.playIndex(i, q.map((t, k) => (k === i ? cand : t)), true, undefined, resumeAtSec, { preserveShuffle: true, skipHistory: true });
  };

  planNextTrackForPrefetch(): Track | null {
    const { queue, queueIndex: idx, currentTrack: cur } = this.snap, policy = this.getPolicy();
    if (idx < 0 || !queue.length || policy.repeat === "one") { this.plannedPrefetchTrackId = null; return null; }
    let nextIdx = -1;
    if (policy.shuffle && queue.length > 1) {
      const unplayed = this.unplayedIndices(queue.length, idx);
      if (unplayed.length) {
        nextIdx = this.nextShuffleIdx >= 0 && unplayed.includes(this.nextShuffleIdx) ? this.nextShuffleIdx : unplayed[Math.floor(this.random() * unplayed.length)];
        this.nextShuffleIdx = nextIdx;
      } else if (policy.repeat === "all") {
        let pick = this.nextShuffleIdx >= 0 && this.nextShuffleIdx < queue.length && this.nextShuffleIdx !== idx ? this.nextShuffleIdx : Math.floor(this.random() * queue.length);
        if (pick === idx) pick = (idx + 1) % queue.length;
        this.nextShuffleIdx = nextIdx = pick;
      } else this.nextShuffleIdx = -1;
    } else if (idx + 1 < queue.length) nextIdx = idx + 1;
    else if (policy.repeat === "all" && queue.length > 1) nextIdx = 0;

    const next = nextIdx >= 0 ? queue[nextIdx] : null;
    if (!next || next.provider === "radio" || next.id === cur?.id) { this.plannedPrefetchTrackId = null; return null; }
    if (this.plannedPrefetchTrackId !== next.id) this.prefetchedTrackId = null;
    this.plannedPrefetchTrackId = next.id;
    return next;
  }

  maybePrefetchOnTimeUpdate(nextTrack: Track, s: Pick<AudioPlaybackSnapshot, "playing" | "currentTime" | "duration">): boolean {
    if (this.prefetchedTrackId === nextTrack.id) return true;
    if (this.plannedPrefetchTrackId && this.plannedPrefetchTrackId !== nextTrack.id) return false;
    if (!s.playing || s.duration <= 20) return false;
    if (s.currentTime / s.duration >= 0.7 || s.duration - s.currentTime <= 20) {
      this.prefetchedTrackId = nextTrack.id;
      if (nextTrack.provider !== "local" && nextTrack.provider !== "plugin") void this.transport.prefetchTrackStream(nextTrack);
      this.onPrefetchNotation?.(nextTrack, this.getPolicy().chordsEnabled);
      return true;
    }
    return false;
  }
}
