import type { ChordChartData, LyricsData, NotationMode, SheetMusicData, Track } from "../api/bridge.ts";
import type { NotationTransport } from "./hostTransport.ts";

const LYRICS_NOT_FOUND_PREFIX = "LYRICS_NOT_FOUND:";
interface ResourceResult<T> { data: T | null; error: string | null; }
interface CacheEntry<T> { ts: number; data: T | null; error?: string; }

function createLruResource<T>(maxSize: number, hitTtlMs: number | null, missTtlMs: number, now: () => number, maxChars?: number, measure?: (d: T | null) => number) {
  const cache = new Map<string, CacheEntry<T>>(), inFlight = new Map<string, Promise<ResourceResult<T>>>();
  let generation = 0;
  const put = (key: string, entry: CacheEntry<T>) => {
    cache.delete(key); cache.set(key, entry);
    if (maxChars !== undefined && measure) {
      let total = 0; for (const e of cache.values()) total += measure(e.data);
      while (total > maxChars && cache.size > 1) {
        const k = cache.keys().next().value; if (k === undefined) break;
        total -= measure(cache.get(k)?.data ?? null); cache.delete(k);
      }
    }
    while (cache.size > maxSize) { const k = cache.keys().next().value; if (k === undefined) break; cache.delete(k); }
  };
  const peekFresh = (key: string): CacheEntry<T> | null => {
    const hit = cache.get(key);
    if (!hit) return null;
    const age = now() - hit.ts;
    if (hit.data !== null ? hitTtlMs === null || age < hitTtlMs : age < missTtlMs) return hit;
    cache.delete(key); return null;
  };
  const fetch = (key: string, force: boolean, loader: () => Promise<T>, classifyErr: (m: string) => { cacheMiss: boolean; error: string | null }): Promise<ResourceResult<T>> => {
    if (force) cache.delete(key);
    else {
      const hit = peekFresh(key);
      if (hit) { cache.delete(key); cache.set(key, hit); return Promise.resolve({ data: hit.data, error: hit.error ?? null }); }
      const ex = inFlight.get(key); if (ex) return ex;
    }
    const gen = generation;
    let req: Promise<ResourceResult<T>> | null = null;
    req = (async () => {
      try {
        const data = await loader();
        if (generation === gen && inFlight.get(key) === req) put(key, { ts: now(), data });
        return { data, error: null };
      } catch (err) {
        const { cacheMiss, error } = classifyErr(err instanceof Error ? err.message : String(err));
        if (cacheMiss && generation === gen && inFlight.get(key) === req) put(key, { ts: now(), data: null, error: error ?? undefined });
        return { data: null, error };
      } finally { if (req && inFlight.get(key) === req) inFlight.delete(key); }
    })();
    inFlight.set(key, req);
    return req;
  };
  const purgeExcept = (keep: (k: string) => boolean) => { generation += 1; for (const k of Array.from(cache.keys())) if (!keep(k)) cache.delete(k); };
  return { cache, peekFresh, fetch, purgeExcept };
}

export const notationTrackPrefix = (title: string, artist: string) => `${JSON.stringify([title.trim().toLowerCase(), artist.trim().toLowerCase()])}|`;
export const lyricsCacheKey = (t: Pick<Track, "title" | "artist" | "durationMs"> & { album?: string | null }) =>
  `${notationTrackPrefix(t.title, t.artist)}${JSON.stringify([(t.album || "").trim().toLowerCase(), Math.round((t.durationMs || 0) / 1000)])}`;
export const chartCacheKey = (title: string, artist: string, preferredUrl = "", queryOverride = "") =>
  `${notationTrackPrefix(title, artist)}${JSON.stringify([preferredUrl.trim(), queryOverride.trim().toLowerCase()])}`;

export interface TrackNotationSnapshot {
  lyrics: LyricsData | null; lyricsTrackId: string | null; lyricsLoading: boolean; lyricsError: string | null;
  chordChart: ChordChartData | null; chordLoading: boolean; chordError: string | null;
  sheetData: SheetMusicData | null; sheetLoading: boolean; sheetError: string | null;
}
export interface TrackNotationOptions { now?: () => number; onToast?: (msg: string) => void; }
const EMPTY: TrackNotationSnapshot = { lyrics: null, lyricsTrackId: null, lyricsLoading: false, lyricsError: null, chordChart: null, chordLoading: false, chordError: null, sheetData: null, sheetLoading: false, sheetError: null };

export class TrackNotationController {
  private readonly transport: NotationTransport;
  private readonly onToast?: (msg: string) => void;
  private readonly lyricsStore;
  private readonly chordsStore;
  private readonly sheetStore;
  private readonly listeners = new Set<() => void>();

  private snap: TrackNotationSnapshot = EMPTY;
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
    this.transport = transport; this.onToast = opts.onToast;
    this.lyricsStore = createLruResource<LyricsData>(12, null, 15 * 60_000, now);
    this.chordsStore = createLruResource<ChordChartData>(10, null, 10 * 60_000, now);
    this.sheetStore = createLruResource<SheetMusicData>(4, 30 * 60_000, 15 * 60_000, now, 32 * 1024 * 1024, (d) => d?.data?.length ?? 0);
  }

  subscribe = (l: () => void) => { this.listeners.add(l); return () => { this.listeners.delete(l); }; };
  getSnapshot = () => this.snap;

  private update(patch: Partial<TrackNotationSnapshot>): void {
    if (!(Object.keys(patch) as Array<keyof TrackNotationSnapshot>).some((k) => this.snap[k] !== patch[k])) return;
    this.snap = { ...this.snap, ...patch };
    for (const l of this.listeners) l();
  }

  private fetchLyricsCached(t: Track, force = false): Promise<ResourceResult<LyricsData>> {
    if (t.provider === "radio") return Promise.resolve({ data: null, error: null });
    return this.lyricsStore.fetch(lyricsCacheKey(t), force, () => this.transport.fetchLyrics(t.title, t.artist, t.album || undefined, t.durationMs || undefined),
      (m) => m.startsWith(LYRICS_NOT_FOUND_PREFIX) ? { cacheMiss: true, error: null } : { cacheMiss: false, error: m || "Lyrics lookup timed out" });
  }

  private fetchChordsCached(t: Track, url?: string, q?: string, force = false): Promise<ResourceResult<ChordChartData>> {
    if (t.provider === "radio") return Promise.resolve({ data: null, error: null });
    return this.chordsStore.fetch(chartCacheKey(t.title, t.artist, url ?? "", q ?? ""), force, () => this.transport.fetchChords(t.title, t.artist, url, q),
      (m) => { const l = m.toLowerCase(); return { cacheMiss: l.includes("no verified chord") || l.includes("no chord") || l.includes("empty track"), error: m }; });
  }

  private fetchSheetCached(title: string, artist: string, url?: string, q?: string, force = false): Promise<ResourceResult<SheetMusicData>> {
    return this.sheetStore.fetch(chartCacheKey(title, artist, url ?? "", q ?? ""), force, () => this.transport.fetchSheetMusic(title, artist, url, q),
      (m) => { const l = m.toLowerCase(); return { cacheMiss: l.includes("no sheet") || l.includes("no score") || l.includes("not found") || l.includes("empty track"), error: m }; });
  }

  syncTrack(track: Track | null, opts: { chordsEnabled: boolean; notationMode: NotationMode }): void {
    this.activeTrack = track;
    const id = track?.id ?? "", title = track?.title ?? "", artist = track?.artist ?? "", album = track?.album ?? "", dur = track?.durationMs ?? 0, prov = track?.provider ?? "youtube";
    const wantsScore = opts.chordsEnabled && opts.notationMode !== "chords";

    const lSig = `${id}|${title}|${artist}|${album}|${dur}|${prov}`;
    if (lSig !== this.lastLyricsSyncSig) {
      this.lastLyricsSyncSig = lSig; this.lastResyncedDurKey = ""; this.activeTrackDurMs = dur; this.lyricsResyncId += 1;
      const reqId = ++this.lyricsReqId;
      if (!track || !id || prov === "radio") this.update({ lyrics: null, lyricsTrackId: id || null, lyricsError: null, lyricsLoading: false });
      else {
        const hit = this.lyricsStore.peekFresh(lyricsCacheKey(track));
        if (hit) this.update({ lyrics: hit.data, lyricsTrackId: id, lyricsError: hit.error ?? null, lyricsLoading: false });
        else {
          this.update({ lyrics: null, lyricsTrackId: null, lyricsError: null, lyricsLoading: true });
          void this.fetchLyricsCached(track).then((r) => { if (reqId === this.lyricsReqId && this.resyncSettledForReqId !== reqId) this.update({ lyrics: r.data, lyricsTrackId: id, lyricsError: r.error, lyricsLoading: false }); })
            .catch(() => { if (reqId === this.lyricsReqId && this.resyncSettledForReqId !== reqId) this.update({ lyricsLoading: false }); });
        }
      }
    }

    const cSig = `${opts.chordsEnabled ? 1 : 0}|${id}|${title}|${artist}|${prov}`;
    if (cSig !== this.lastChordsSyncSig) {
      this.lastChordsSyncSig = cSig;
      const reqId = ++this.chordReqId;
      if (!opts.chordsEnabled || !track || !id || prov === "radio") this.update({ chordChart: null, chordLoading: false, chordError: null });
      else {
        const hit = this.chordsStore.peekFresh(chartCacheKey(title, artist));
        if (hit) this.update({ chordChart: hit.data, chordError: hit.error ?? null, chordLoading: false });
        else {
          this.update({ chordChart: null, chordError: null, chordLoading: true });
          void this.fetchChordsCached(track).then((r) => { if (reqId === this.chordReqId) this.update({ chordChart: r.data, chordError: r.error, chordLoading: false }); })
            .catch(() => { if (reqId === this.chordReqId) this.update({ chordLoading: false }); });
        }
      }
    }

    const sTrackSig = `${id}|${title}|${artist}|${prov}`, sSig = `${wantsScore ? 1 : 0}|${sTrackSig}`;
    if (sSig !== this.lastSheetSyncSig) {
      const changed = this.lastSheetSyncSig.slice(2) !== sTrackSig;
      this.lastSheetSyncSig = sSig;
      if (!wantsScore || !track || !id || prov === "radio") { this.sheetReqId += 1; this.update({ sheetData: null, sheetError: null, sheetLoading: false }); }
      else this.runSheetFetch(title, artist, undefined, undefined, false, changed);
    }
  }

  private runSheetFetch(title: string, artist: string, url?: string, q?: string, force = false, clear = false): void {
    const reqId = ++this.sheetReqId;
    if (!force) {
      const hit = this.sheetStore.peekFresh(chartCacheKey(title, artist, url ?? "", q ?? ""));
      if (hit) { this.update({ sheetData: hit.data, sheetError: hit.error ?? null, sheetLoading: false }); return; }
    }
    this.update(clear ? { sheetData: null, sheetLoading: true, sheetError: null } : { sheetLoading: true, sheetError: null });
    void this.fetchSheetCached(title, artist, url, q, force)
      .then((r) => { if (reqId === this.sheetReqId) this.update({ sheetData: r.data, sheetError: r.error, sheetLoading: false }); })
      .catch((e) => { if (reqId === this.sheetReqId) this.update({ sheetData: null, sheetError: e instanceof Error ? e.message : String(e), sheetLoading: false }); });
  }

  prefetchTrack(track: Track, chordsEnabled: boolean): void {
    if (track.provider === "radio") return;
    void this.fetchLyricsCached(track);
    if (chordsEnabled) void this.fetchChordsCached(track);
  }

  resyncLyricsForDuration(track: Track | null, actualDurMs: number): void {
    if (!track || track.provider === "radio" || this.activeTrack?.id !== track.id || !Number.isFinite(actualDurMs) || actualDurMs < 15_000) return;
    if (track.durationMs > 0 && Math.abs(actualDurMs - track.durationMs) <= 2_000) return;
    const key = `${track.id}|${Math.round(actualDurMs / 2_000)}`;
    if (key === this.lastResyncedDurKey) return;
    this.lastResyncedDurKey = key;
    const dur = Math.round(actualDurMs); this.activeTrackDurMs = dur;
    const baseReq = this.lyricsReqId, resyncId = ++this.lyricsResyncId;
    void this.fetchLyricsCached({ ...track, durationMs: dur }).then((r) => {
      if (baseReq !== this.lyricsReqId || resyncId !== this.lyricsResyncId || this.activeTrack?.id !== track.id) return;
      if (r.data?.syncedLyrics || (!this.snap.lyrics?.syncedLyrics && r.data)) {
        this.resyncSettledForReqId = baseReq;
        this.update({ lyrics: r.data, lyricsTrackId: track.id, lyricsError: r.error, lyricsLoading: false });
      }
    }).catch(() => {});
  }

  retryLyrics = (): void => {
    const t = this.activeTrack;
    if (!t || t.provider === "radio") return;
    this.lastResyncedDurKey = ""; this.lyricsResyncId += 1;
    const reqId = ++this.lyricsReqId, eff = this.activeTrackDurMs > 0 && this.activeTrackDurMs !== t.durationMs ? { ...t, durationMs: this.activeTrackDurMs } : t;
    this.update({ lyricsTrackId: null, lyricsError: null, lyricsLoading: true });
    void this.fetchLyricsCached(eff, true).then((r) => { if (reqId === this.lyricsReqId && this.resyncSettledForReqId !== reqId) this.update({ lyrics: r.data, lyricsTrackId: t.id, lyricsError: r.error, lyricsLoading: false }); })
      .catch(() => { if (reqId === this.lyricsReqId && this.resyncSettledForReqId !== reqId) this.update({ lyricsLoading: false }); });
  };

  selectChordVersion = (url: string): void => {
    const t = this.activeTrack; if (!t) return;
    const reqId = ++this.chordReqId, existing = this.snap.chordChart?.versions ?? [];
    this.update({ chordLoading: true, chordError: null });
    void this.fetchChordsCached(t, url).then((r) => {
      if (reqId !== this.chordReqId) return;
      if (r.data) {
        const merged = r.data.versions.length || !existing.length ? r.data : { ...r.data, versions: existing };
        this.update({ chordChart: merged, chordError: null, chordLoading: false });
        this.onToast?.(`Loaded chart: ${merged.artist || t.artist} — ${merged.title || t.title}`);
      } else this.update({ chordError: r.error, chordLoading: false });
    }).catch(() => { if (reqId === this.chordReqId) this.update({ chordLoading: false }); });
  };

  searchCustomChordChart = (query: string): void => {
    const t = this.activeTrack; if (!t) return;
    const reqId = ++this.chordReqId;
    this.update({ chordLoading: true, chordError: null });
    void this.fetchChordsCached(t, undefined, query.trim() || undefined, true).then((r) => {
      if (reqId !== this.chordReqId) return;
      this.update({ chordChart: r.data, chordError: r.error, chordLoading: false });
      if (r.data) this.onToast?.(`Loaded chords: ${r.data.artist} — ${r.data.title}`);
    }).catch(() => { if (reqId === this.chordReqId) this.update({ chordLoading: false }); });
  };

  selectSheetVersion = (url: string): void => {
    const t = this.activeTrack; if (!t?.title) return;
    const existing = this.snap.sheetData?.versions ?? [], reqId = ++this.sheetReqId;
    const mergeV = (d: SheetMusicData | null) => d && !d.versions.length && existing.length ? { ...d, versions: existing } : d;
    const hit = this.sheetStore.peekFresh(chartCacheKey(t.title, t.artist, url, ""));
    if (hit) { this.update({ sheetData: mergeV(hit.data), sheetError: hit.error ?? null, sheetLoading: false }); return; }
    this.update({ sheetLoading: true, sheetError: null });
    void this.fetchSheetCached(t.title, t.artist, url).then((r) => { if (reqId === this.sheetReqId) this.update({ sheetData: mergeV(r.data), sheetError: r.error, sheetLoading: false }); })
      .catch((e) => { if (reqId === this.sheetReqId) this.update({ sheetError: e instanceof Error ? e.message : String(e), sheetLoading: false }); });
  };

  searchCustomSheet = (query: string) => { const q = query.trim(); if (q) this.runSheetFetch(this.activeTrack?.title || q, this.activeTrack?.artist ?? "", undefined, q, true); };
  retrySheet = () => { const t = this.activeTrack; if (t?.title && t.provider !== "radio") this.runSheetFetch(t.title, t.artist, undefined, undefined, true); };
  openLocalScore = async (): Promise<void> => {
    const before = this.sheetReqId;
    try { const loaded = await this.transport.pickLocalScoreFile(); if (!loaded) return; this.sheetReqId += 1; this.update({ sheetData: loaded, sheetError: null, sheetLoading: false }); }
    catch (e) { if (before === this.sheetReqId) this.update({ sheetError: e instanceof Error ? e.message : String(e), sheetLoading: false }); }
  };

  purge(keepTrack: Track | null): void {
    const p = keepTrack ? notationTrackPrefix(keepTrack.title, keepTrack.artist) : null;
    const keep = (k: string) => p !== null && k.startsWith(p);
    this.lyricsStore.purgeExcept(keep); this.chordsStore.purgeExcept(keep); this.sheetStore.purgeExcept(keep);
  }
  cacheSizes = () => ({ lyrics: this.lyricsStore.cache.size, chords: this.chordsStore.cache.size, sheet: this.sheetStore.cache.size });
}
