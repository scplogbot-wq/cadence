// Headless Track Notation controller: unifies lyrics, verified chord charts,
// and engraved sheet music / guitar tabs under one race-safe LRU cache & purge seam.

import type {
  ChordChartData,
  LyricsData,
  NotationMode,
  SheetMusicData,
  Track,
} from "../api/bridge.ts";
import type { NotationTransport } from "./hostTransport.ts";

const LYRICS_NOT_FOUND_PREFIX = "LYRICS_NOT_FOUND:";

interface ResourceResult<T> {
  data: T | null;
  error: string | null;
}

interface CacheEntry<T> {
  ts: number;
  data: T | null;
  error?: string;
}

function createLruResource<T>(
  maxSize: number,
  hitTtlMs: number | null,
  missTtlMs: number,
  now: () => number,
) {
  const cache = new Map<string, CacheEntry<T>>();
  const inFlight = new Map<string, Promise<ResourceResult<T>>>();

  const put = (key: string, entry: CacheEntry<T>) => {
    cache.delete(key);
    if (cache.size >= maxSize) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, entry);
  };

  const peekFresh = (key: string): CacheEntry<T> | null => {
    const hit = cache.get(key);
    if (!hit) return null;
    const age = now() - hit.ts;
    if (hit.data !== null) {
      if (hitTtlMs === null || age < hitTtlMs) return hit;
    } else if (age < missTtlMs) {
      return hit;
    }
    cache.delete(key);
    return null;
  };

  const fetch = (
    key: string,
    force: boolean,
    loader: () => Promise<T>,
    classifyErr: (msg: string) => { cacheMiss: boolean; error: string | null },
  ): Promise<ResourceResult<T>> => {
    if (force) {
      cache.delete(key);
    } else {
      const hit = peekFresh(key);
      if (hit) {
        cache.delete(key);
        cache.set(key, hit);
        return Promise.resolve({ data: hit.data, error: hit.error ?? null });
      }
      const existing = inFlight.get(key);
      if (existing) return existing;
    }

    let req: Promise<ResourceResult<T>> | null = null;
    req = (async (): Promise<ResourceResult<T>> => {
      try {
        const res = await loader();
        put(key, { ts: now(), data: res });
        return { data: res, error: null };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const { cacheMiss, error } = classifyErr(msg);
        if (cacheMiss) put(key, { ts: now(), data: null, error: error ?? undefined });
        return { data: null, error };
      } finally {
        if (req && inFlight.get(key) === req) inFlight.delete(key);
      }
    })();

    inFlight.set(key, req);
    return req;
  };

  const purgeExcept = (keepPredicate: (key: string) => boolean) => {
    for (const k of Array.from(cache.keys())) {
      if (!keepPredicate(k)) cache.delete(k);
    }
  };

  return { cache, peekFresh, fetch, purgeExcept };
}

export function lyricsCacheKey(track: Pick<Track, "title" | "artist" | "durationMs">): string {
  return `${track.title.trim().toLowerCase()}|${track.artist.trim().toLowerCase()}|${Math.round((track.durationMs || 0) / 1000)}`;
}

export function notationTrackPrefix(title: string, artist: string): string {
  return `${title.trim().toLowerCase()}|${artist.trim().toLowerCase()}|`;
}

export function chartCacheKey(title: string, artist: string, preferredUrl = "", queryOverride = ""): string {
  return `${notationTrackPrefix(title, artist)}${preferredUrl.trim()}|${queryOverride.trim().toLowerCase()}`;
}

export interface TrackNotationSnapshot {
  lyrics: LyricsData | null;
  lyricsTrackId: string | null;
  lyricsLoading: boolean;
  lyricsError: string | null;
  chordChart: ChordChartData | null;
  chordLoading: boolean;
  chordError: string | null;
  sheetData: SheetMusicData | null;
  sheetLoading: boolean;
  sheetError: string | null;
}

export interface TrackNotationOptions {
  now?: () => number;
  onToast?: (msg: string) => void;
}

const EMPTY_SNAPSHOT: TrackNotationSnapshot = {
  lyrics: null,
  lyricsTrackId: null,
  lyricsLoading: false,
  lyricsError: null,
  chordChart: null,
  chordLoading: false,
  chordError: null,
  sheetData: null,
  sheetLoading: false,
  sheetError: null,
};

export class TrackNotationController {
  private readonly transport: NotationTransport;
  private readonly onToast?: (msg: string) => void;
  private readonly lyricsStore;
  private readonly chordsStore;
  private readonly sheetStore;
  private readonly listeners = new Set<() => void>();

  private snap: TrackNotationSnapshot = EMPTY_SNAPSHOT;
  private activeTrack: Track | null = null;
  private activeTrackDurMs = 0;
  private lyricsReqId = 0;
  private lyricsResyncId = 0;
  private resyncSettledForReqId = 0;
  private chordReqId = 0;
  private sheetReqId = 0;

  private lastLyricsSyncSig = "";
  private lastResyncedDurKey = "";
  private lastChordsSyncSig = "";
  private lastSheetSyncSig = "";

  constructor(transport: NotationTransport, opts: TrackNotationOptions = {}) {
    const now = opts.now ?? (() => Date.now());
    this.transport = transport;
    this.onToast = opts.onToast;
    this.lyricsStore = createLruResource<LyricsData>(12, null, 15 * 60_000, now);
    this.chordsStore = createLruResource<ChordChartData>(10, null, 10 * 60_000, now);
    this.sheetStore = createLruResource<SheetMusicData>(12, 30 * 60_000, 15 * 60_000, now);
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): TrackNotationSnapshot => this.snap;

  private update(patch: Partial<TrackNotationSnapshot>): void {
    let changed = false;
    for (const k of Object.keys(patch) as Array<keyof TrackNotationSnapshot>) {
      if (this.snap[k] !== patch[k]) {
        changed = true;
        break;
      }
    }
    if (!changed) return;
    this.snap = { ...this.snap, ...patch };
    for (const listener of this.listeners) listener();
  }

  private fetchLyricsCached(track: Track, force = false): Promise<ResourceResult<LyricsData>> {
    if (track.provider === "radio") return Promise.resolve({ data: null, error: null });
    return this.lyricsStore.fetch(
      lyricsCacheKey(track),
      force,
      () => this.transport.fetchLyrics(track.title, track.artist, track.album || undefined, track.durationMs || undefined),
      (msg) =>
        msg.startsWith(LYRICS_NOT_FOUND_PREFIX)
          ? { cacheMiss: true, error: null }
          : { cacheMiss: false, error: msg || "Lyrics lookup timed out" },
    );
  }

  private fetchChordsCached(
    track: Track,
    preferredUrl?: string,
    queryOverride?: string,
    forceRefresh = false,
  ): Promise<ResourceResult<ChordChartData>> {
    if (track.provider === "radio") return Promise.resolve({ data: null, error: null });
    return this.chordsStore.fetch(
      chartCacheKey(track.title, track.artist, preferredUrl ?? "", queryOverride ?? ""),
      forceRefresh,
      () => this.transport.fetchChords(track.title, track.artist, preferredUrl, queryOverride),
      (msg) => {
        const low = msg.toLowerCase();
        return {
          cacheMiss: low.includes("no verified chord") || low.includes("no chord") || low.includes("empty track"),
          error: msg,
        };
      },
    );
  }

  private fetchSheetCached(
    title: string,
    artist: string,
    preferredUrl?: string,
    queryOverride?: string,
    forceRefresh = false,
  ): Promise<ResourceResult<SheetMusicData>> {
    return this.sheetStore.fetch(
      chartCacheKey(title, artist, preferredUrl ?? "", queryOverride ?? ""),
      forceRefresh,
      () => this.transport.fetchSheetMusic(title, artist, preferredUrl, queryOverride),
      (msg) => {
        const low = msg.toLowerCase();
        return {
          cacheMiss:
            low.includes("no sheet") ||
            low.includes("no score") ||
            low.includes("not found") ||
            low.includes("empty track"),
          error: msg,
        };
      },
    );
  }

  /**
   * Synchronize active track + notation settings keyed strictly on primitive metadata.
   * Safe to invoke from React effects without triggering redundant network calls.
   */
  syncTrack(track: Track | null, opts: { chordsEnabled: boolean; notationMode: NotationMode }): void {
    this.activeTrack = track;
    const trackId = track?.id ?? "";
    const title = track?.title ?? "";
    const artist = track?.artist ?? "";
    const album = track?.album ?? "";
    const durationMs = track?.durationMs ?? 0;
    const provider = track?.provider ?? "youtube";
    const chordsEnabled = opts.chordsEnabled;
    const wantsScore = chordsEnabled && opts.notationMode !== "chords";

    // 1. Lyrics
    const lyricsSig = `${trackId}|${title}|${artist}|${album}|${durationMs}|${provider}`;
    if (lyricsSig !== this.lastLyricsSyncSig) {
      this.lastLyricsSyncSig = lyricsSig;
      this.lastResyncedDurKey = "";
      this.activeTrackDurMs = durationMs;
      this.lyricsResyncId += 1;
      const reqId = ++this.lyricsReqId;
      if (!track || !trackId || provider === "radio") {
        this.update({ lyrics: null, lyricsTrackId: trackId || null, lyricsError: null, lyricsLoading: false });
      } else {
        const cached = this.lyricsStore.peekFresh(lyricsCacheKey(track));
        if (cached) {
          this.update({ lyrics: cached.data, lyricsTrackId: trackId, lyricsError: cached.error ?? null, lyricsLoading: false });
        } else {
          this.update({ lyrics: null, lyricsTrackId: null, lyricsError: null, lyricsLoading: true });
          void this.fetchLyricsCached(track)
            .then((res) => {
              if (reqId === this.lyricsReqId && this.resyncSettledForReqId !== reqId) {
                this.update({ lyrics: res.data, lyricsTrackId: trackId, lyricsError: res.error, lyricsLoading: false });
              }
            })
            .catch(() => {
              if (reqId === this.lyricsReqId && this.resyncSettledForReqId !== reqId) {
                this.update({ lyricsLoading: false });
              }
            });
        }
      }
    }

    // 2. Chord charts
    const chordsSig = `${chordsEnabled ? 1 : 0}|${trackId}|${title}|${artist}|${provider}`;
    if (chordsSig !== this.lastChordsSyncSig) {
      this.lastChordsSyncSig = chordsSig;
      const reqId = ++this.chordReqId;
      if (!chordsEnabled || !track || !trackId || provider === "radio") {
        this.update({ chordChart: null, chordLoading: false, chordError: null });
      } else {
        const cached = this.chordsStore.peekFresh(chartCacheKey(title, artist));
        if (cached) {
          this.update({ chordChart: cached.data, chordError: cached.error ?? null, chordLoading: false });
        } else {
          this.update({ chordChart: null, chordError: null, chordLoading: true });
          void this.fetchChordsCached(track)
            .then((res) => {
              if (reqId === this.chordReqId) {
                this.update({ chordChart: res.data, chordError: res.error, chordLoading: false });
              }
            })
            .catch(() => {
              if (reqId === this.chordReqId) this.update({ chordLoading: false });
            });
        }
      }
    }

    // 3. Engraved sheet music / tabs
    const sheetTrackSig = `${trackId}|${title}|${artist}|${provider}`;
    const sheetSig = `${wantsScore ? 1 : 0}|${sheetTrackSig}`;
    if (sheetSig !== this.lastSheetSyncSig) {
      const trackChanged = this.lastSheetSyncSig.slice(2) !== sheetTrackSig;
      this.lastSheetSyncSig = sheetSig;
      if (!wantsScore) {
        if (trackChanged) {
          this.sheetReqId += 1;
          this.update({ sheetData: null, sheetError: null, sheetLoading: false });
        } else {
          this.update({ sheetLoading: false });
        }
      } else if (!track || !trackId || provider === "radio") {
        this.sheetReqId += 1;
        this.update({ sheetData: null, sheetError: null, sheetLoading: false });
      } else {
        this.runSheetFetch(title, artist, undefined, undefined, false, trackChanged);
      }
    }
  }

  private runSheetFetch(
    title: string,
    artist: string,
    preferredUrl?: string,
    queryOverride?: string,
    forceRefresh = false,
    clearExisting = false,
  ): void {
    const reqId = ++this.sheetReqId;
    const key = chartCacheKey(title, artist, preferredUrl ?? "", queryOverride ?? "");
    if (!forceRefresh) {
      const hit = this.sheetStore.peekFresh(key);
      if (hit) {
        this.update({ sheetData: hit.data, sheetError: hit.error ?? null, sheetLoading: false });
        return;
      }
    }
    this.update(clearExisting ? { sheetData: null, sheetLoading: true, sheetError: null } : { sheetLoading: true, sheetError: null });
    void this.fetchSheetCached(title, artist, preferredUrl, queryOverride, forceRefresh)
      .then((res) => {
        if (reqId === this.sheetReqId) {
          this.update({ sheetData: res.data, sheetError: res.error, sheetLoading: false });
        }
      })
      .catch((err) => {
        if (reqId === this.sheetReqId) {
          this.update({
            sheetData: null,
            sheetError: err instanceof Error ? err.message : String(err),
            sheetLoading: false,
          });
        }
      });
  }

  prefetchTrack(track: Track, chordsEnabled: boolean): void {
    if (track.provider === "radio") return;
    void this.fetchLyricsCached(track);
    if (chordsEnabled) void this.fetchChordsCached(track);
  }

  /**
   * Re-fetches synced lyrics when actual playback duration diverges significantly (> 4s)
   * from pre-playback metadata durationMs (e.g. MV vs studio duration mismatch).
   */
  resyncLyricsForDuration(track: Track | null, actualDurationMs: number): void {
    if (!track || track.provider === "radio" || !this.activeTrack || this.activeTrack.id !== track.id) return;
    if (!Number.isFinite(actualDurationMs) || actualDurationMs < 15_000) return;
    const metaMs = track.durationMs || 0;
    if (metaMs > 0 && Math.abs(actualDurationMs - metaMs) <= 4_000) return;
    const bucket = Math.round(actualDurationMs / 5_000);
    const durKey = `${track.id}|${bucket}`;
    if (durKey === this.lastResyncedDurKey) return;
    this.lastResyncedDurKey = durKey;
    const roundedDur = Math.round(actualDurationMs);
    this.activeTrackDurMs = roundedDur;
    const adjusted: Track = { ...track, durationMs: roundedDur };
    const baseReqId = this.lyricsReqId;
    const resyncId = ++this.lyricsResyncId;
    void this.fetchLyricsCached(adjusted)
      .then((res) => {
        if (baseReqId !== this.lyricsReqId || resyncId !== this.lyricsResyncId || this.activeTrack?.id !== track.id) return;
        if (res.data?.syncedLyrics || (!this.snap.lyrics?.syncedLyrics && res.data)) {
          this.resyncSettledForReqId = baseReqId;
          this.update({ lyrics: res.data, lyricsTrackId: track.id, lyricsError: res.error, lyricsLoading: false });
        }
      })
      .catch(() => {});
  }

  retryLyrics = (): void => {
    const track = this.activeTrack;
    if (!track || track.provider === "radio") return;
    this.lastResyncedDurKey = "";
    this.lyricsResyncId += 1;
    const reqId = ++this.lyricsReqId;
    const effectiveTrack = this.activeTrackDurMs > 0 && this.activeTrackDurMs !== track.durationMs
      ? { ...track, durationMs: this.activeTrackDurMs }
      : track;
    this.update({ lyricsTrackId: null, lyricsError: null, lyricsLoading: true });
    void this.fetchLyricsCached(effectiveTrack, true)
      .then((res) => {
        if (reqId === this.lyricsReqId && this.resyncSettledForReqId !== reqId) {
          this.update({ lyrics: res.data, lyricsTrackId: track.id, lyricsError: res.error, lyricsLoading: false });
        }
      })
      .catch(() => {
        if (reqId === this.lyricsReqId && this.resyncSettledForReqId !== reqId) {
          this.update({ lyricsLoading: false });
        }
      });
  };

  selectChordVersion = (url: string): void => {
    const track = this.activeTrack;
    if (!track) return;
    const reqId = ++this.chordReqId;
    const existingVersions = this.snap.chordChart?.versions ?? [];
    this.update({ chordLoading: true, chordError: null });
    void this.fetchChordsCached(track, url)
      .then((res) => {
        if (reqId !== this.chordReqId) return;
        if (res.data) {
          const merged =
            res.data.versions.length > 0 || existingVersions.length === 0
              ? res.data
              : { ...res.data, versions: existingVersions };
          this.update({ chordChart: merged, chordError: null, chordLoading: false });
          this.onToast?.(`Loaded chart: ${merged.artist || track.artist} — ${merged.title || track.title}`);
        } else {
          this.update({ chordError: res.error, chordLoading: false });
        }
      })
      .catch(() => {
        if (reqId === this.chordReqId) this.update({ chordLoading: false });
      });
  };

  searchCustomChordChart = (query: string): void => {
    const track = this.activeTrack;
    if (!track) return;
    const reqId = ++this.chordReqId;
    this.update({ chordLoading: true, chordError: null });
    void this.fetchChordsCached(track, undefined, query.trim() || undefined, true)
      .then((res) => {
        if (reqId !== this.chordReqId) return;
        this.update({ chordChart: res.data, chordError: res.error, chordLoading: false });
        if (res.data) this.onToast?.(`Loaded chords: ${res.data.artist} — ${res.data.title}`);
      })
      .catch(() => {
        if (reqId === this.chordReqId) this.update({ chordLoading: false });
      });
  };

  selectSheetVersion = (url: string): void => {
    const track = this.activeTrack;
    if (!track?.title) return;
    const existingVersions = this.snap.sheetData?.versions ?? [];
    const reqId = ++this.sheetReqId;
    const key = chartCacheKey(track.title, track.artist, url, "");
    const hit = this.sheetStore.peekFresh(key);
    if (hit) {
      const merged =
        hit.data && hit.data.versions.length === 0 && existingVersions.length > 0
          ? { ...hit.data, versions: existingVersions }
          : hit.data;
      this.update({ sheetData: merged, sheetError: hit.error ?? null, sheetLoading: false });
      return;
    }
    this.update({ sheetLoading: true, sheetError: null });
    void this.fetchSheetCached(track.title, track.artist, url)
      .then((res) => {
        if (reqId !== this.sheetReqId) return;
        const merged =
          res.data && res.data.versions.length === 0 && existingVersions.length > 0
            ? { ...res.data, versions: existingVersions }
            : res.data;
        this.update({ sheetData: merged, sheetError: res.error, sheetLoading: false });
      })
      .catch((err) => {
        if (reqId === this.sheetReqId) {
          this.update({ sheetError: err instanceof Error ? err.message : String(err), sheetLoading: false });
        }
      });
  };

  searchCustomSheet = (query: string): void => {
    const clean = query.trim();
    if (!clean) return;
    const track = this.activeTrack;
    this.runSheetFetch(track?.title || clean, track?.artist ?? "", undefined, clean, true);
  };

  retrySheet = (): void => {
    const track = this.activeTrack;
    if (!track?.title || track.provider === "radio") return;
    this.runSheetFetch(track.title, track.artist, undefined, undefined, true);
  };

  openLocalScore = async (): Promise<void> => {
    const reqBefore = this.sheetReqId;
    try {
      const loaded = await this.transport.pickLocalScoreFile();
      if (!loaded) return;
      this.sheetReqId += 1;
      this.update({ sheetData: loaded, sheetError: null, sheetLoading: false });
    } catch (err) {
      if (reqBefore === this.sheetReqId) {
        this.update({ sheetError: err instanceof Error ? err.message : String(err), sheetLoading: false });
      }
    }
  };

  /**
   * Purge all three notation LRU caches (lyrics, chords, AND sheet music)
   * while optionally preserving entries belonging to the active track.
   */
  purge(keepTrack: Track | null): void {
    const keepPrefix = keepTrack ? notationTrackPrefix(keepTrack.title, keepTrack.artist) : null;
    this.lyricsStore.purgeExcept((k) => keepPrefix !== null && k.startsWith(keepPrefix));
    this.chordsStore.purgeExcept((k) => keepPrefix !== null && k.startsWith(keepPrefix));
    this.sheetStore.purgeExcept((k) => keepPrefix !== null && k.startsWith(keepPrefix));
  }

  cacheSizes(): { lyrics: number; chords: number; sheet: number } {
    return {
      lyrics: this.lyricsStore.cache.size,
      chords: this.chordsStore.cache.size,
      sheet: this.sheetStore.cache.size,
    };
  }
}
