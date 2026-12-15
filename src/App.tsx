import { type ComponentType, lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Radio, X } from "lucide-react";
import {
  AccountAuthResponse, AccountStatus, AppearanceConfig, ChordChartData, CustomThemePreset,
  DEFAULT_ACCOUNT_STATUS, DEFAULT_PERSISTED_STATE, FeedShelf, fetchAudiusTrending, fetchChords,
  fetchFeaturedRadio, fetchLyrics, fetchStatsFmCharts, fetchStatsFmDashboard, fetchYouTubeHomeFeed,
  fetchYouTubeUpNext, findAlternateSources, getAccountStatus, getProxyBaseUrl, ImportedPlaylist,
  importPlaylistUrl, isTauriRuntime, LinkedAccounts, loadPersistedState, LyricsChordConfig,
  LyricsData, PerformanceMode, PersistedState, prefetchTrackStream, ProviderKind, quitApp,
  resolveArtworkUrl, resolveCorsArtworkUrl, resolveTrackStream, savePersistedState, searchTracks,
  signOutAccount, StatsFmDashboard, syncAccountNow, SyncResult, Track, trimRuntimeMemory,
} from "./api/bridge";
import { AudioAnalysisFrame, AudioEngine } from "./audio/AudioEngine";
import { sleepTimerStore } from "./hooks/useSleepTimer";
import { useSheetMusic } from "./hooks/useTrackNotation";
import { closeChordPreviewAudio, setChordPreviewAudioPrefs } from "./chords/theory";
import type { AccountModalTab } from "./components/AccountModal";
import type { PaletteAction } from "./components/CommandPalette";
import type { StageBackdropMode } from "./components/FullscreenStage";
import { NavSection, SidebarRail } from "./components/SidebarRail";
import { TitleBar } from "./components/TitleBar";
import { TransportDock } from "./components/TransportDock";
import { pluginHost, type PluginEqPreset, type RegisteredPluginApp } from "./plugins/PluginHost";
import { applyUiCustomizations } from "./plugins/UiCustomizationEngine";
import { PLUGINS_ENABLED } from "./plugins/types";
import { PluginWidgetSlot } from "./components/PluginWidgetSlot";
import { getAllShaderPresets, SHADER_PRESETS } from "./shaders/presets";
import type { ShaderEngine } from "./shaders/ShaderEngine";
import {
  applyAccentOverride, applyThemeCssVars, clearChameleonCache, extractAlbumTheme,
  getAllThemes, getThemeById, loadCorsImageWithTimeout, readBootSnapshot, saveBootSnapshot, ThemeWorld,
} from "./themes/themes";
import { formatClock, providerLabel } from "./utils/format";
import { DiscoverFeedTab, DiscoverView } from "./views/DiscoverView";
import type { StatsRange } from "./views/StatsFmView";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const lazyNamed = <K extends string, C extends ComponentType<any>>(
  load: () => Promise<Record<K, C>>,
  key: K,
) => lazy(() => load().then((m) => ({ default: m[key] })));

const AccountModal = lazyNamed(() => import("./components/AccountModal"), "AccountModal");
const CommandPalette = lazyNamed(() => import("./components/CommandPalette"), "CommandPalette");
const FullscreenStage = lazyNamed(() => import("./components/FullscreenStage"), "FullscreenStage");
const StatsFmView = lazyNamed(() => import("./views/StatsFmView"), "StatsFmView");
const AccountsView = lazyNamed(() => import("./views/AccountsView"), "AccountsView");
const PlaylistsView = lazyNamed(() => import("./views/PlaylistsView"), "PlaylistsView");
const QueueView = lazyNamed(() => import("./views/QueueView"), "QueueView");
const EqualizerView = lazyNamed(() => import("./views/EqualizerView"), "EqualizerView");
const ThemesShadersView = lazyNamed(() => import("./views/ThemesShadersView"), "ThemesShadersView");
const PluginsView = lazyNamed(() => import("./views/PluginsView"), "PluginsView");
const PluginStagePool = lazyNamed(() => import("./components/PluginAppHost"), "PluginStagePool");
const SettingsView = lazyNamed(() => import("./views/SettingsView"), "SettingsView");

const DISCOVER_CACHE_KEY = "cadence.cache.discover.v1";
const STATSFM_PROFILE_CACHE_KEY = "cadence.cache.sfm.profile.v1";
const DISCOVER_FRESH_MS = 10 * 60_000;
const DISCOVER_MAX_AGE_MS = 12 * 60 * 60_000;
const DEFAULT_PROVIDERS = ["youtube", "soundcloud", "jiosaavn", "audius", "archive"];
const EMPTY_PLUGIN_APPS: RegisteredPluginApp[] = [];
const EMPTY_PLUGIN_EQ_PRESETS: PluginEqPreset[] = [];
let sharedArtCanvas: HTMLCanvasElement | null = null;
let sharedArtCtx: CanvasRenderingContext2D | null = null;

function getSharedArtScratch(): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } | null {
  if (!sharedArtCanvas && typeof document !== "undefined") {
    sharedArtCanvas = document.createElement("canvas");
    sharedArtCanvas.width = 64;
    sharedArtCanvas.height = 64;
    sharedArtCtx = sharedArtCanvas.getContext("2d", { willReadFrequently: true });
  }
  return sharedArtCanvas && sharedArtCtx ? { canvas: sharedArtCanvas, ctx: sharedArtCtx } : null;
}

interface CachedStatsFmProfile { handle: string; profile: StatsFmDashboard["profile"]; }
interface DiscoverCachePayload { ts: number; charts: Track[]; ytShelves: FeedShelf[]; }
interface ResourceResult<T> { data: T | null; error: string | null; }
interface CacheEntry<T> { ts: number; data: T | null; error?: string; }

function readLsJson<T>(key: string): T | null {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function writeLsJson(key: string, value: unknown): void {
  try {
    if (value == null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota errors
  }
}

function readCachedStatsFmProfile(): CachedStatsFmProfile | null {
  const parsed = readLsJson<Partial<CachedStatsFmProfile>>(STATSFM_PROFILE_CACHE_KEY);
  return parsed?.handle && parsed?.profile ? { handle: parsed.handle, profile: parsed.profile } : null;
}

function saveCachedStatsFmProfile(handle: string, profile: StatsFmDashboard["profile"] | null): void {
  writeLsJson(STATSFM_PROFILE_CACHE_KEY, handle && profile ? { handle, profile } : null);
}

function readDiscoverCache(): DiscoverCachePayload | null {
  if (!isTauriRuntime()) return null;
  const parsed = readLsJson<Partial<DiscoverCachePayload>>(DISCOVER_CACHE_KEY);
  if (!parsed || typeof parsed.ts !== "number" || Date.now() - parsed.ts > DISCOVER_MAX_AGE_MS) return null;
  return {
    ts: parsed.ts,
    charts: Array.isArray(parsed.charts) ? parsed.charts : [],
    ytShelves: Array.isArray(parsed.ytShelves) ? parsed.ytShelves : [],
  };
}

function saveDiscoverCache(charts: Track[], ytShelves: FeedShelf[]): void {
  if (!isTauriRuntime() || (charts.length === 0 && ytShelves.length === 0)) return;
  writeLsJson(DISCOVER_CACHE_KEY, {
    ts: Date.now(),
    charts: charts.slice(0, 12),
    ytShelves: ytShelves.slice(0, 2).map((s) => ({ title: s.title, tracks: s.tracks.slice(0, 6) })),
  });
}

function getShaderScale(mode: AppearanceConfig["performanceMode"], stageOpen: boolean): number {
  return mode === "eco" ? (stageOpen ? 0.72 : 0.45) : mode === "ultra" ? (stageOpen ? 1.05 : 0.85) : stageOpen ? 0.88 : 0.54;
}

function canCloudSync(acc: AccountStatus): boolean {
  return acc.signedIn && Boolean(acc.syncServerUrl) && !acc.needsCloudLink;
}

function getEnabledProviders(accounts: LinkedAccounts, useOrder: boolean): string[] {
  const disabled = new Set(accounts.disabledProviders.map((d) => d.toLowerCase()));
  const hasJamendo = accounts.jamendoClientId.trim().length > 0;
  const source = useOrder
    ? (accounts.providerOrder.length ? accounts.providerOrder : DEFAULT_PROVIDERS)
    : [...DEFAULT_PROVIDERS, ...(hasJamendo ? ["jamendo"] : [])];
  const out = source
    .map((p) => p.toLowerCase())
    .filter((p) => !disabled.has(p) && (p !== "jamendo" || hasJamendo));
  if (!disabled.has("youtube") && !out.includes("youtube_embed")) out.push("youtube_embed");
  return out;
}

function applyEqToAudio(audio: AudioEngine, eq: PersistedState["eq"]): void {
  audio.setEq(eq.enabled, eq.bands, eq.preampDb, eq.autoHeadroom);
  audio.setDspOptions({
    limiter: eq.limiter,
    spatialWidth: eq.spatialWidth,
    playbackRate: eq.playbackRate,
    preservesPitch: eq.preservesPitch,
    crossfadeSec: eq.crossfadeSec,
    preampDb: eq.preampDb,
    autoHeadroom: eq.autoHeadroom,
  });
}

function createLruResource<T>(maxSize: number, missTtlMs: number) {
  const cache = new Map<string, CacheEntry<T>>();
  const inFlight = new Map<string, Promise<ResourceResult<T>>>();

  const put = (key: string, entry: CacheEntry<T>) => {
    if (cache.size >= maxSize) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, entry);
  };

  const peekFresh = (key: string): CacheEntry<T> | null => {
    const hit = cache.get(key);
    if (!hit) return null;
    if (hit.data !== null || Date.now() - hit.ts < missTtlMs) return hit;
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
        put(key, { ts: Date.now(), data: res });
        return { data: res, error: null };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const { cacheMiss, error } = classifyErr(msg);
        if (cacheMiss) put(key, { ts: Date.now(), data: null, error: error ?? undefined });
        return { data: null, error };
      } finally {
        if (req && inFlight.get(key) === req) inFlight.delete(key);
      }
    })();

    inFlight.set(key, req);
    return req;
  };

  return { cache, peekFresh, fetch };
}

const LYRICS_NOT_FOUND_PREFIX = "LYRICS_NOT_FOUND:";
const lyricsStore = createLruResource<LyricsData>(12, 15 * 60_000);
const chordsStore = createLruResource<ChordChartData>(10, 10 * 60_000);

const lyricsCacheKey = (track: Track) =>
  `${track.title.trim().toLowerCase()}|${track.artist.trim().toLowerCase()}|${Math.round((track.durationMs || 0) / 1000)}`;

const chordsCacheKey = (track: Track, preferredUrl?: string, queryOverride?: string) =>
  `${track.title.trim().toLowerCase()}|${track.artist.trim().toLowerCase()}|${(preferredUrl || "").trim()}|${(queryOverride || "").trim().toLowerCase()}`;

function fetchLyricsCached(track: Track, force = false): Promise<ResourceResult<LyricsData>> {
  if (track.provider === "radio") return Promise.resolve({ data: null, error: null });
  return lyricsStore.fetch(
    lyricsCacheKey(track),
    force,
    () => fetchLyrics(track.title, track.artist, track.album || undefined, track.durationMs || undefined),
    (msg) => msg.startsWith(LYRICS_NOT_FOUND_PREFIX)
      ? { cacheMiss: true, error: null }
      : { cacheMiss: false, error: msg || "Lyrics lookup timed out" },
  );
}

function fetchChordsCached(
  track: Track,
  preferredUrl?: string,
  queryOverride?: string,
  forceRefresh = false,
): Promise<ResourceResult<ChordChartData>> {
  if (track.provider === "radio") return Promise.resolve({ data: null, error: null });
  return chordsStore.fetch(
    chordsCacheKey(track, preferredUrl, queryOverride),
    forceRefresh,
    () => fetchChords(track.title, track.artist, preferredUrl, queryOverride),
    (msg) => {
      const low = msg.toLowerCase();
      return {
        cacheMiss: low.includes("no verified chord") || low.includes("no chord") || low.includes("empty track"),
        error: msg,
      };
    },
  );
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (val) => { window.clearTimeout(timer); resolve(val); },
      (err) => { window.clearTimeout(timer); reject(err); },
    );
  });
}

function bindTauriEvent<T>(eventName: string, handler: (payload: T) => void): () => void {
  let active = true;
  let unlisten: (() => void) | undefined;
  void listen<T>(eventName, (ev) => { if (active) handler(ev.payload); }).then((fn) => {
    if (active) unlisten = fn;
    else fn();
  });
  return () => {
    active = false;
    unlisten?.();
  };
}

export default function App() {
  const audioRef = useRef<AudioEngine | null>(null);
  if (!audioRef.current) audioRef.current = new AudioEngine();
  const audio = audioRef.current;

  const shellRef = useRef<HTMLDivElement | null>(null);
  const pointerGlowRef = useRef<HTMLDivElement | null>(null);
  const shaderCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const shaderEngineRef = useRef<ShaderEngine | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const [state, setState] = useState<PersistedState>(() => {
    const boot = readBootSnapshot();
    return boot ? { ...DEFAULT_PERSISTED_STATE, themeId: boot.themeId, shader: boot.shader, appearance: boot.appearance } : DEFAULT_PERSISTED_STATE;
  });
  const [hydrated, setHydrated] = useState(false);
  const [accountStatus, setAccountStatus] = useState<AccountStatus>(DEFAULT_ACCOUNT_STATUS);
  const [accountSyncing, setAccountSyncing] = useState(false);
  const [accountModalOpen, setAccountModalOpen] = useState(false);
  const [accountModalTab, setAccountModalTab] = useState<AccountModalTab>("signin");
  const accountStatusRef = useRef(accountStatus);
  accountStatusRef.current = accountStatus;
  const accountSyncInFlightRef = useRef(false);
  const lastAutoSyncMsRef = useRef(0);
  const syncDebounceTimerRef = useRef<number | null>(null);
  const saveDebounceTimerRef = useRef<number | null>(null);
  const dirtyLocalStateRef = useRef(false);
  const quittingRef = useRef(false);
  const lastRemoteSyncStateRef = useRef<PersistedState | null>(null);

  const [proxyBase, setProxyBase] = useState("");
  const [activeNav, setActiveNav] = useState<NavSection>("discover");
  const [discoverFeedTab, setDiscoverFeedTab] = useState<DiscoverFeedTab>("home");
  const [stageOpen, setStageOpen] = useState(false);
  const [stageMounted, setStageMounted] = useState(false);
  const [shaderReadySeq, setShaderReadySeq] = useState(0);
  const [shaderUnsupported, setShaderUnsupported] = useState(false);

  const [audioSnap, setAudioSnap] = useState(() => audio.getSnapshot());
  const [pluginSnap, setPluginSnap] = useState(() => pluginHost.getSnapshot());
  const [activePluginApp, setActivePluginApp] = useState<{ pluginId: string; appId: string } | null>(null);
  const [mountedPluginApps, setMountedPluginApps] = useState<string[]>([]);
  const [queue, setQueue] = useState<Track[]>([]);
  const [queueIndex, setQueueIndex] = useState(-1);
  const [history, setHistory] = useState<Track[]>([]);
  const [resolvingId, setResolvingId] = useState<string | null>(null);
  const [activeQualityLabel, setActiveQualityLabel] = useState("");

  const [sourcePickerOpen, setSourcePickerOpen] = useState(false);
  const [altSources, setAltSources] = useState<Track[]>([]);
  const [altSourcesLoading, setAltSourcesLoading] = useState(false);

  const [autoRadioLoading, setAutoRadioLoading] = useState(false);
  const [lyrics, setLyrics] = useState<LyricsData | null>(null);
  const [lyricsTrackId, setLyricsTrackId] = useState<string | null>(null);
  const [lyricsLoading, setLyricsLoading] = useState(false);
  const [lyricsError, setLyricsError] = useState<string | null>(null);
  const lyricsReqIdRef = useRef(0);
  const [chordChart, setChordChart] = useState<ChordChartData | null>(null);
  const chordVersionsRef = useRef<ChordChartData["versions"]>([]);
  chordVersionsRef.current = chordChart?.versions ?? [];
  const [chordLoading, setChordLoading] = useState(false);
  const [chordError, setChordError] = useState<string | null>(null);
  const chordReqIdRef = useRef(0);

  const [searchQuery, setSearchQuery] = useState("");
  const [submittedQuery, setSubmittedQuery] = useState("");
  const [providerFilter, setProviderFilter] = useState<ProviderKind | "all">("all");
  const providerFilterRef = useRef<ProviderKind | "all">("all");
  providerFilterRef.current = providerFilter;
  const [searchResults, setSearchResults] = useState<Track[]>([]);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);

  const initialDiscoverRef = useRef<DiscoverCachePayload | null | undefined>(undefined);
  if (initialDiscoverRef.current === undefined) initialDiscoverRef.current = readDiscoverCache();
  const initialDiscover = initialDiscoverRef.current;

  const [charts, setCharts] = useState<Track[]>(() => initialDiscover?.charts ?? []);
  const [chartsLoading, setChartsLoading] = useState(() => (initialDiscover?.charts.length ?? 0) === 0);
  const [ytShelves, setYtShelves] = useState<FeedShelf[]>(() => initialDiscover?.ytShelves ?? []);
  const discoverCacheRef = useRef<{ charts: Track[]; ytShelves: FeedShelf[] }>({
    charts: initialDiscover?.charts ?? [],
    ytShelves: initialDiscover?.ytShelves ?? [],
  });
  const [audiusTrending, setAudiusTrending] = useState<Track[]>([]);
  const [audiusLoading, setAudiusLoading] = useState(false);
  const [radioStations, setRadioStations] = useState<Track[]>([]);
  const [radioLoading, setRadioLoading] = useState(false);
  const audiusFetchedRef = useRef(false);
  const radioFetchedRef = useRef(false);

  const [statsRange, setStatsRange] = useState<StatsRange>("weeks");
  const [statsDashboard, setStatsDashboard] = useState<StatsFmDashboard | null>(null);
  const statsDashboardRef = useRef<StatsFmDashboard | null>(null);
  statsDashboardRef.current = statsDashboard;
  const [cachedStatsProfile, setCachedStatsProfile] = useState<CachedStatsFmProfile | null>(readCachedStatsFmProfile);
  const [statsLoading, setStatsLoading] = useState(false);
  const [statsError, setStatsError] = useState<string | null>(null);
  const statsFetchedHandleRef = useRef("");

  const [chameleonTheme, setChameleonTheme] = useState<ThemeWorld | null>(null);
  const [stageBackdropMode, setStageBackdropMode] = useState<StageBackdropMode>("album-mesh");
  const [stageMatchCover, setStageMatchCover] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const prefetchedTrackIdRef = useRef<string | null>(null);
  const nextShuffleIdxRef = useRef(-1);
  const shufflePlayedRef = useRef<Set<string>>(new Set());
  const shuffleHistoryRef = useRef<number[]>([]);
  const stageVisualTickRef = useRef<((frame: AudioAnalysisFrame) => void) | null>(null);
  const wakeShaderLoopRef = useRef<(() => void) | null>(null);
  const prevStageOpenForResizeRef = useRef(false);
  const [toast, setToast] = useState<{ msg: string; isError: boolean } | null>(null);
  const toastTimer = useRef<number | null>(null);
  const toastHoverRef = useRef(false);
  const activeResolvedProviderRef = useRef("");
  const midSongRecoveryRef = useRef<{ trackId: string; failedProviders: string[]; attempts: number }>({
    trackId: "", failedProviders: [], attempts: 0,
  });
  const playRequestIdRef = useRef(0);
  const resolvingIdRef = useRef<string | null>(null);
  const resolvingStartedAtRef = useRef(0);
  const searchReqIdRef = useRef(0);
  const searchDebounceRef = useRef<number | null>(null);
  const searchCacheRef = useRef<Map<string, { ts: number; rows: Track[] }>>(new Map());
  const statsReqIdRef = useRef(0);
  const altSourcesReqIdRef = useRef(0);
  const playlistSeqRef = useRef(1);
  const stateRef = useRef(state);
  stateRef.current = state;
  const hydratedRef = useRef(hydrated);
  hydratedRef.current = hydrated;
  const activeNavRef = useRef(activeNav);
  activeNavRef.current = activeNav;
  const discoverFeedTabRef = useRef(discoverFeedTab);
  discoverFeedTabRef.current = discoverFeedTab;
  const queueRef = useRef(queue);
  const queueIndexRef = useRef(queueIndex);
  useLayoutEffect(() => {
    resolvingIdRef.current = resolvingId;
    queueRef.current = queue;
    queueIndexRef.current = queueIndex;
  }, [resolvingId, queue, queueIndex]);
  const autoRadioInFlightRef = useRef(false);
  const stageOpenRef = useRef(stageOpen);
  stageOpenRef.current = stageOpen;
  const stageBackdropModeRef = useRef(stageBackdropMode);
  stageBackdropModeRef.current = stageBackdropMode;
  const perfModeRef = useRef(state.appearance.performanceMode);
  perfModeRef.current = state.appearance.performanceMode;
  const materialRef = useRef(state.appearance.material);
  materialRef.current = state.appearance.material;
  const beatMotionRef = useRef(state.appearance.beatMotion);
  beatMotionRef.current = state.appearance.beatMotion;
  const shaderPausedRef = useRef(state.shader.paused);
  shaderPausedRef.current = state.shader.paused;
  const keyboardNavRef = useRef(false);

  const getActiveTrack = () => {
    const i = queueIndexRef.current;
    const q = queueRef.current;
    return i >= 0 && i < q.length ? q[i] : null;
  };

  useEffect(() => {
    const onPointerDown = () => { keyboardNavRef.current = false; };
    const onNavKey = (e: KeyboardEvent) => {
      if (e.key === "Tab" || e.key.startsWith("Arrow") || e.key === "Home" || e.key === "End") keyboardNavRef.current = true;
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onNavKey, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onNavKey, true);
      if (toastTimer.current) window.clearTimeout(toastTimer.current);
    };
  }, []);

  const dismissToast = useCallback(() => {
    if (toastTimer.current) { window.clearTimeout(toastTimer.current); toastTimer.current = null; }
    setToast(null);
  }, []);

  const scheduleToastDismiss = useCallback((ms: number) => {
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => { if (!toastHoverRef.current) setToast(null); }, ms);
  }, []);

  const showToast = useCallback((msg: string) => {
    const low = msg.toLowerCase();
    const isError = ["no playable stream", "failed", "timed out", "error", "interrupted", "expired", "unavailable"]
      .some((k) => low.includes(k));
    setToast({ msg, isError });
    scheduleToastDismiss(isError ? 5600 : 3400);
  }, [scheduleToastDismiss]);

  const nextPlaylistId = useCallback(() => `pl-${Date.now()}-${playlistSeqRef.current++}`, []);

  useEffect(() => {
    sleepTimerStore.configure(audio, () => {
      playRequestIdRef.current += 1;
      resolvingIdRef.current = null;
      setResolvingId(null);
      showToast("Sleep timer finished — playback paused");
    });
  }, [audio, showToast]);

  const setSleepTimerMinutes = useCallback((minutes: number) => {
    sleepTimerStore.setMinutes(minutes <= 0 ? null : minutes);
    if (minutes <= 0) {
      showToast("Sleep timer cancelled");
    } else {
      showToast(`Sleep timer set for ${minutes} min (15s gentle fade-out)`);
    }
  }, [showToast]);

  const handleCycleSleepTimer = useCallback(() => {
    const next = sleepTimerStore.cycle();
    if (next === null) showToast("Sleep timer cancelled");
    else showToast(`Sleep timer set for ${next} min (15s gentle fade-out)`);
  }, [showToast]);

  const currentTrack = queueIndex >= 0 && queueIndex < queue.length ? queue[queueIndex] : null;
  const {
    sheetData, sheetLoading, sheetError, selectSheetVersion, searchCustomSheet, openLocalScore, retrySheet,
  } = useSheetMusic(currentTrack, state.lyricsChords.enabled, state.lyricsChords.notationMode || "chords");

  const activeTheme = useMemo(() => {
    const stageUsesCover = stageOpen && (stageMatchCover || stageBackdropMode === "album-mesh");
    const useChameleon = state.themeId === "chameleon" || stageUsesCover;
    const base = useChameleon && chameleonTheme
      ? chameleonTheme
      : getThemeById(state.themeId, state.appearance.customThemes);
    return state.appearance.customAccent && !stageUsesCover
      ? applyAccentOverride(base, state.appearance.customAccent)
      : base;
  }, [state.themeId, stageOpen, stageMatchCover, stageBackdropMode, chameleonTheme, state.appearance.customThemes, state.appearance.customAccent, pluginSnap.revision]);
  const activeThemeRef = useRef(activeTheme);
  activeThemeRef.current = activeTheme;

  const activeShaderPreset = useMemo(
    () => getAllShaderPresets().find((s) => s.id === state.shader.id) ?? SHADER_PRESETS[0],
    [state.shader.id, pluginSnap.shaderSources],
  );

  const favoriteIds = useMemo(() => new Set(state.favorites.map((t) => t.id)), [state.favorites]);

  const linkedAccountsCount = useMemo(() => {
    const a = state.accounts;
    return [
      state.statsfmHandle, a.soundcloudHandle, a.spotifyToken,
      a.youtubeCookie || a.youtubePoToken || a.invidiousInstance,
      a.audiusHandle, a.jamendoClientId, a.listenbrainzUser,
    ].filter((v) => Boolean(v && v.trim())).length;
  }, [state.statsfmHandle, state.accounts]);

  const hasGuestData = useMemo(
    () => state.favorites.length > 0 || state.playlists.length > 0 || linkedAccountsCount > 0 || state.appearance.customThemes.length > 0,
    [state.favorites.length, state.playlists.length, linkedAccountsCount, state.appearance.customThemes.length],
  );

  const applyLoadedState = useCallback((next: PersistedState, fromRemote = false) => {
    const prev = stateRef.current;
    const statsChanged = prev.statsfmHandle !== next.statsfmHandle || prev.statsfmToken !== next.statsfmToken;
    if (fromRemote) lastRemoteSyncStateRef.current = next;
    searchCacheRef.current.clear();
    stateRef.current = next;
    setState(next);
    saveBootSnapshot(next.themeId, next.shader, next.appearance);
    audio.setVolume(next.volume, next.muted);
    applyEqToAudio(audio, next.eq);
    if (statsChanged) {
      statsReqIdRef.current += 1;
      statsFetchedHandleRef.current = "";
      setStatsDashboard(null);
      setStatsError(null);
      if (!next.statsfmHandle) {
        setCachedStatsProfile(null);
        saveCachedStatsFmProfile("", null);
      }
    }
  }, [audio]);

  const applySyncResult = useCallback((res: SyncResult, silent = true) => {
    accountStatusRef.current = res.status;
    setAccountStatus(res.status);
    if (res.state) applyLoadedState(res.state, true);
    if (!silent) {
      showToast(
        res.status.lastError
          ? `Sync issue: ${res.status.lastError}`
          : `Synced @${res.status.username} · ${res.changed ? "Vault updated" : "Up to date"}`,
      );
    }
  }, [applyLoadedState, showToast]);

  const runAccountSync = useCallback(async (silent = true) => {
    if (!canCloudSync(accountStatusRef.current) || accountSyncInFlightRef.current) return;
    accountSyncInFlightRef.current = true;
    setAccountSyncing(true);
    try {
      if (dirtyLocalStateRef.current && hydratedRef.current) {
        if (saveDebounceTimerRef.current !== null) {
          window.clearTimeout(saveDebounceTimerRef.current);
          saveDebounceTimerRef.current = null;
        }
        dirtyLocalStateRef.current = false;
        const cur = stateRef.current;
        saveBootSnapshot(cur.themeId, cur.shader, cur.appearance);
        await savePersistedState(cur, accountStatusRef.current.signedIn).catch(() => {});
      }
      const res = await syncAccountNow();
      lastAutoSyncMsRef.current = Date.now();
      applySyncResult(res, silent);
    } catch (err) {
      if (!silent) showToast(err instanceof Error ? err.message : String(err));
    } finally {
      accountSyncInFlightRef.current = false;
      setAccountSyncing(false);
    }
  }, [applySyncResult, showToast]);

  const handleOpenAccount = useCallback((tab: AccountModalTab = "signin") => {
    setAccountModalTab(tab);
    setAccountModalOpen(true);
  }, []);
  const handleCloseAccount = useCallback(() => setAccountModalOpen(false), []);

  const handleAccountAuthComplete = useCallback((res: AccountAuthResponse, message: string) => {
    accountStatusRef.current = res.status;
    setAccountStatus(res.status);
    lastAutoSyncMsRef.current = Date.now();
    applyLoadedState(res.state, true);
    showToast(message);
  }, [applyLoadedState, showToast]);

  const handleAccountStatusChange = useCallback((nextStatus: AccountStatus, message?: string) => {
    accountStatusRef.current = nextStatus;
    setAccountStatus(nextStatus);
    if (message) showToast(message);
  }, [showToast]);

  const handleSyncAccountNow = useCallback(() => runAccountSync(false), [runAccountSync]);

  const handleSignOutFromSettings = useCallback(async () => {
    try {
      handleAccountAuthComplete(await signOutAccount(), "Returned to Guest Mode");
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  }, [handleAccountAuthComplete, showToast]);

  const loadAudiusFeed = useCallback((force = false) => {
    if (!force && audiusFetchedRef.current) return;
    audiusFetchedRef.current = true;
    setAudiusLoading(true);
    fetchAudiusTrending(18)
      .then(setAudiusTrending)
      .catch(() => { audiusFetchedRef.current = false; })
      .finally(() => setAudiusLoading(false));
  }, []);

  const loadRadioFeed = useCallback((force = false) => {
    if (!force && radioFetchedRef.current) return;
    radioFetchedRef.current = true;
    setRadioLoading(true);
    fetchFeaturedRadio(16)
      .then(setRadioStations)
      .catch(() => { radioFetchedRef.current = false; })
      .finally(() => setRadioLoading(false));
  }, []);

  const handleSelectFeedTab = useCallback((tab: DiscoverFeedTab) => {
    setDiscoverFeedTab(tab);
    if (tab === "audius") loadAudiusFeed();
    if (tab === "radio") loadRadioFeed();
  }, [loadAudiusFeed, loadRadioFeed]);

  useEffect(() => {
    if (activeNav !== "discover") return;
    if (discoverFeedTab === "audius" && !audiusFetchedRef.current) loadAudiusFeed();
    else if (discoverFeedTab === "radio" && !radioFetchedRef.current) loadRadioFeed();
  }, [activeNav, discoverFeedTab, loadAudiusFeed, loadRadioFeed]);

  const refreshDiscoverFeeds = useCallback((silent = false) => {
    if (!silent) setChartsLoading(true);
    fetchStatsFmCharts(30)
      .then((rows) => {
        setCharts(rows);
        discoverCacheRef.current.charts = rows;
        saveDiscoverCache(rows, discoverCacheRef.current.ytShelves);
      })
      .catch(() => {})
      .finally(() => setChartsLoading(false));
    fetchYouTubeHomeFeed()
      .then((feed) => {
        setYtShelves(feed.shelves);
        discoverCacheRef.current.ytShelves = feed.shelves;
        saveDiscoverCache(discoverCacheRef.current.charts, feed.shelves);
      })
      .catch(() => {});
    if (audiusFetchedRef.current) loadAudiusFeed(true);
    if (radioFetchedRef.current) loadRadioFeed(true);
  }, [loadAudiusFeed, loadRadioFeed]);

  const handleRefreshDiscover = useCallback(() => refreshDiscoverFeeds(false), [refreshDiscoverFeeds]);

  // 1. Hydrate persisted state & optional account status
  useEffect(() => {
    let active = true;
    let bootSyncTimer = 0;
    void (async () => {
      try {
        const [saved, accStatus] = await Promise.all([loadPersistedState(), getAccountStatus()]);
        if (!active) return;
        accountStatusRef.current = accStatus;
        setAccountStatus(accStatus);
        applyLoadedState(saved, true);
        setHydrated(true);
        if (canCloudSync(accStatus)) {
          bootSyncTimer = window.setTimeout(() => { if (active) void runAccountSync(true); }, 900);
        }
      } catch {
        if (active) setHydrated(true);
      }
    })();

    const cached = initialDiscoverRef.current;
    const isFullAndFresh = Boolean(
      cached && cached.charts.length >= 12 && cached.ytShelves.length >= 2 && Date.now() - cached.ts < DISCOVER_FRESH_MS,
    );
    if (!isFullAndFresh) refreshDiscoverFeeds(Boolean(cached && cached.charts.length > 0));
    return () => {
      active = false;
      if (bootSyncTimer !== 0) window.clearTimeout(bootSyncTimer);
    };
  }, [applyLoadedState, refreshDiscoverFeeds, runAccountSync]);

  // 1b. Defer stats.fm hydration until idle (2.5s) or immediately when stats.fm tab opens
  useEffect(() => {
    const handleKey = state.statsfmHandle ? `${state.statsfmHandle}::${state.statsfmToken}::${statsRange}` : "";
    if (!hydrated || !handleKey || (statsFetchedHandleRef.current === handleKey && statsDashboardRef.current)) return;
    let cancelled = false;
    let settled = false;
    const runFetch = () => {
      if (cancelled || (statsFetchedHandleRef.current === handleKey && statsDashboardRef.current)) return;
      statsFetchedHandleRef.current = handleKey;
      setStatsLoading(true);
      fetchStatsFmDashboard(state.statsfmHandle, statsRange, state.statsfmToken)
        .then((dash) => {
          settled = true;
          if (cancelled) return;
          setStatsDashboard(dash);
          setCachedStatsProfile({ handle: state.statsfmHandle, profile: dash.profile });
          saveCachedStatsFmProfile(state.statsfmHandle, dash.profile);
        })
        .catch((err) => {
          settled = true;
          if (statsFetchedHandleRef.current === handleKey) statsFetchedHandleRef.current = "";
          if (!cancelled) setStatsError(err instanceof Error ? err.message : String(err));
        })
        .finally(() => { if (!cancelled) setStatsLoading(false); });
    };
    const cleanup = () => {
      cancelled = true;
      if (!settled) {
        if (statsFetchedHandleRef.current === handleKey) statsFetchedHandleRef.current = "";
        setStatsLoading(false);
      }
    };
    if (activeNav === "statsfm") {
      runFetch();
      return cleanup;
    }
    const id = window.setTimeout(runFetch, 2500);
    return () => { window.clearTimeout(id); cleanup(); };
  }, [hydrated, state.statsfmHandle, state.statsfmToken, statsRange, activeNav]);

  // 2. Debounced persistence write + encrypted cloud sync + unload flush
  useEffect(() => {
    if (!hydrated) return;
    if (lastRemoteSyncStateRef.current === state) {
      lastRemoteSyncStateRef.current = null;
      dirtyLocalStateRef.current = false;
      return;
    }
    dirtyLocalStateRef.current = true;
    const id = window.setTimeout(() => {
      saveDebounceTimerRef.current = null;
      dirtyLocalStateRef.current = false;
      saveBootSnapshot(state.themeId, state.shader, state.appearance);
      void savePersistedState(state, accountStatusRef.current.signedIn)
        .then(() => {
          if (canCloudSync(accountStatusRef.current)) {
            if (syncDebounceTimerRef.current !== null) window.clearTimeout(syncDebounceTimerRef.current);
            syncDebounceTimerRef.current = window.setTimeout(() => {
              syncDebounceTimerRef.current = null;
              void runAccountSync(true);
            }, 2500);
          }
        })
        .catch((err) => {
          console.error("Failed to save persisted state:", err);
        });
    }, 800);
    saveDebounceTimerRef.current = id;
    return () => {
      window.clearTimeout(id);
      if (saveDebounceTimerRef.current === id) saveDebounceTimerRef.current = null;
    };
  }, [state, hydrated, runAccountSync]);

  useEffect(() => {
    const handleUnload = () => {
      if (syncDebounceTimerRef.current !== null) {
        window.clearTimeout(syncDebounceTimerRef.current);
        syncDebounceTimerRef.current = null;
      }
      if (saveDebounceTimerRef.current !== null) {
        window.clearTimeout(saveDebounceTimerRef.current);
        saveDebounceTimerRef.current = null;
      }
      closeChordPreviewAudio();
      audio.stop();
      if (hydratedRef.current) {
        const cur = stateRef.current;
        dirtyLocalStateRef.current = false;
        saveBootSnapshot(cur.themeId, cur.shader, cur.appearance);
        void savePersistedState(cur, accountStatusRef.current.signedIn).catch(() => {});
      }
    };
    window.addEventListener("beforeunload", handleUnload);
    return () => {
      window.removeEventListener("beforeunload", handleUnload);
      closeChordPreviewAudio();
      audio.dispose();
    };
  }, [audio]);

  // 3. Apply Theme CSS vars + Shader palette + Stage unmount timer
  useEffect(() => { applyThemeCssVars(activeTheme, state.appearance, state.shader.frost); }, [activeTheme, state.appearance, state.shader.frost]);
  useEffect(() => { shaderEngineRef.current?.setColors(activeTheme.shaderColors, activeTheme.polarity); }, [activeTheme]);
  useEffect(() => {
    if (stageOpen) { setStageMounted(true); return; }
    if (!stageMounted) return;
    const id = window.setTimeout(() => setStageMounted(false), 400);
    return () => window.clearTimeout(id);
  }, [stageOpen, stageMounted]);

  const purgeFrontendCaches = useCallback((keepTrack: Track | null, preserveVisibleDiscover = false) => {
    searchCacheRef.current.clear();
    clearChameleonCache();
    const keepLyrKey = keepTrack ? lyricsCacheKey(keepTrack) : null;
    for (const k of Array.from(lyricsStore.cache.keys())) {
      if (k !== keepLyrKey) lyricsStore.cache.delete(k);
    }
    const keepChordPrefix = keepTrack ? `${keepTrack.title.trim().toLowerCase()}|${keepTrack.artist.trim().toLowerCase()}|` : null;
    for (const k of Array.from(chordsStore.cache.keys())) {
      if (!keepChordPrefix || !k.startsWith(keepChordPrefix)) chordsStore.cache.delete(k);
    }
    const visible = preserveVisibleDiscover && activeNavRef.current === "discover";
    if (!(visible && discoverFeedTabRef.current === "audius")) {
      setAudiusTrending((prev) => { if (prev.length > 0) audiusFetchedRef.current = false; return []; });
    }
    if (!(visible && discoverFeedTabRef.current === "radio")) {
      setRadioStations((prev) => { if (prev.length > 0) radioFetchedRef.current = false; return []; });
    }
  }, []);

  // 4. Shared Album-Art Loader for Living Album Mesh GPU texture (64x64) + Chameleon palette
  useEffect(() => {
    const needArtTex = !shaderUnsupported && (state.shader.id === "album-mesh" || (stageOpen && stageBackdropMode === "album-mesh"));
    const needChameleon = state.themeId === "chameleon" || (stageOpen && (stageMatchCover || stageBackdropMode === "album-mesh"));
    if ((!needChameleon && !needArtTex) || !currentTrack?.artworkUrl) {
      if (!currentTrack?.artworkUrl || shaderUnsupported) shaderEngineRef.current?.setArtworkSource(null);
      if (!needChameleon || !currentTrack?.artworkUrl) setChameleonTheme(null);
      return;
    }

    let cancelled = false;
    void (async () => {
      let base = proxyBase;
      if (!base) {
        try {
          base = await getProxyBaseUrl();
          if (!cancelled && base) setProxyBase(base);
        } catch {
          // Fall back to direct artwork URL
        }
      }
      if (cancelled) return;
      const url = resolveCorsArtworkUrl(resolveArtworkUrl(currentTrack.artworkUrl, "", "thumb") || currentTrack.artworkUrl, base);
      if (!url) {
        if (!cancelled) {
          shaderEngineRef.current?.setArtworkSource(null);
          if (needChameleon) setChameleonTheme(null);
        }
        return;
      }

      let sharedImg: HTMLImageElement | null = null;
      try {
        sharedImg = await loadCorsImageWithTimeout(url, 10000);
        if (cancelled) return;
        if (needArtTex && shaderEngineRef.current) {
          const scratch = getSharedArtScratch();
          if (scratch) {
            scratch.ctx.clearRect(0, 0, 64, 64);
            scratch.ctx.drawImage(sharedImg, 0, 0, 64, 64);
            shaderEngineRef.current.setArtworkSource(scratch.canvas, url);
          }
        }
        if (needChameleon && !cancelled) {
          const derived = await extractAlbumTheme(url, getThemeById("obsidian-ember"), sharedImg);
          if (!cancelled) setChameleonTheme(derived);
        }
      } catch {
        if (!cancelled) {
          if (needArtTex) shaderEngineRef.current?.setArtworkSource(null);
          if (needChameleon) setChameleonTheme(null);
        }
      } finally {
        if (sharedImg) sharedImg.src = "";
      }
    })();
    return () => { cancelled = true; };
  }, [shaderUnsupported, shaderReadySeq, state.themeId, state.shader.id, stageOpen, stageBackdropMode, stageMatchCover, currentTrack?.artworkUrl, proxyBase]);

  useEffect(() => { setChordPreviewAudioPrefs(state.volume, state.muted); }, [state.volume, state.muted]);

  const curTrackId = currentTrack?.id ?? "";
  const curTrackTitle = currentTrack?.title ?? "";
  const curTrackArtist = currentTrack?.artist ?? "";
  const curTrackAlbum = currentTrack?.album ?? "";
  const curTrackDurationMs = currentTrack?.durationMs ?? 0;
  const curTrackProvider = currentTrack?.provider ?? "youtube";

  // 5. Auto-fetch live synced lyrics & verified chords keyed strictly on primitive metadata
  useEffect(() => {
    const reqId = ++lyricsReqIdRef.current;
    const tr = getActiveTrack();
    if (!tr || !curTrackId || curTrackProvider === "radio") {
      setLyrics(null); setLyricsTrackId(curTrackId || null); setLyricsError(null); setLyricsLoading(false);
      return;
    }
    const cached = lyricsStore.peekFresh(lyricsCacheKey(tr));
    if (cached) {
      setLyrics(cached.data); setLyricsTrackId(curTrackId); setLyricsError(null); setLyricsLoading(false);
      return;
    }
    setLyrics(null); setLyricsTrackId(null); setLyricsError(null); setLyricsLoading(true);
    void fetchLyricsCached(tr)
      .then((res) => { if (reqId === lyricsReqIdRef.current) { setLyrics(res.data); setLyricsTrackId(curTrackId); setLyricsError(res.error); } })
      .finally(() => { if (reqId === lyricsReqIdRef.current) setLyricsLoading(false); });
  }, [curTrackId, curTrackTitle, curTrackArtist, curTrackAlbum, curTrackDurationMs, curTrackProvider]);

  const handleRetryLyrics = useCallback(() => {
    const track = getActiveTrack();
    if (!track || track.provider === "radio") return;
    const reqId = ++lyricsReqIdRef.current;
    setLyricsTrackId(null); setLyricsError(null); setLyricsLoading(true);
    void fetchLyricsCached(track, true)
      .then((res) => { if (reqId === lyricsReqIdRef.current) { setLyrics(res.data); setLyricsTrackId(track.id); setLyricsError(res.error); } })
      .finally(() => { if (reqId === lyricsReqIdRef.current) setLyricsLoading(false); });
  }, []);

  useEffect(() => {
    const reqId = ++chordReqIdRef.current;
    const tr = getActiveTrack();
    if (!state.lyricsChords.enabled || !tr || !curTrackId || curTrackProvider === "radio") {
      setChordChart(null); setChordLoading(false); setChordError(null);
      return;
    }
    const cached = chordsStore.peekFresh(chordsCacheKey(tr));
    if (cached) {
      setChordChart(cached.data); setChordError(cached.error ?? null); setChordLoading(false);
      return;
    }
    setChordChart(null); setChordError(null); setChordLoading(true);
    void fetchChordsCached(tr)
      .then((res) => { if (reqId === chordReqIdRef.current) { setChordChart(res.data); setChordError(res.error); } })
      .finally(() => { if (reqId === chordReqIdRef.current) setChordLoading(false); });
  }, [state.lyricsChords.enabled, curTrackId, curTrackTitle, curTrackArtist, curTrackProvider]);

  const showToastRef = useRef(showToast);
  showToastRef.current = showToast;
  const runAccountSyncRef = useRef(runAccountSync);
  runAccountSyncRef.current = runAccountSync;

  // 5c. Visibility & tray memory governor
  useEffect(() => {
    let gpuTimer = 0;
    let idlePurgeTimer = 0;
    const clearTimers = () => {
      if (gpuTimer) { window.clearTimeout(gpuTimer); gpuTimer = 0; }
      if (idlePurgeTimer) { window.clearTimeout(idlePurgeTimer); idlePurgeTimer = 0; }
    };
    const onVisibility = () => {
      clearTimers();
      if (document.hidden) {
        audio.setVisualsActive(false);
        closeChordPreviewAudio();
        if (hydratedRef.current) {
          const cur = stateRef.current;
          dirtyLocalStateRef.current = false;
          saveBootSnapshot(cur.themeId, cur.shader, cur.appearance);
          void savePersistedState(cur, accountStatusRef.current.signedIn).catch(() => {});
        }
        gpuTimer = window.setTimeout(() => {
          gpuTimer = 0;
          if (document.hidden) {
            shaderEngineRef.current?.suspendBackbuffer();
            void trimRuntimeMemory(true, !audio.isPlaying(), false);
          }
        }, 2400);
        idlePurgeTimer = window.setTimeout(() => {
          idlePurgeTimer = 0;
          if (!document.hidden || audio.isPlaying()) return;
          purgeFrontendCaches(getActiveTrack(), false);
          void trimRuntimeMemory(true, true, true);
        }, 45_000);
      } else {
        void trimRuntimeMemory(false, !audio.isPlaying(), false);
        audio.setVisualsActive(!shaderPausedRef.current || stageOpenRef.current || pluginNeedsAudioRef.current);
        if (canCloudSync(accountStatusRef.current) && Date.now() - lastAutoSyncMsRef.current >= 60_000) {
          void runAccountSyncRef.current(true);
        }
        if (activeNavRef.current === "discover") {
          if (discoverFeedTabRef.current === "audius" && !audiusFetchedRef.current) loadAudiusFeed();
          else if (discoverFeedTabRef.current === "radio" && !radioFetchedRef.current) loadRadioFeed();
        }
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => { clearTimers(); document.removeEventListener("visibilitychange", onVisibility); };
  }, [audio, purgeFrontendCaches, loadAudiusFeed, loadRadioFeed, runAccountSync]);

  // 5d. Plugin Host bootstrap (instant local hydration + non-blocking background remote sync), UI Engine & FFT tap
  useEffect(() => {
    if (!PLUGINS_ENABLED) return;
    const unsub = pluginHost.subscribe(() => {
      const snap = pluginHost.getSnapshot();
      setPluginSnap(snap);
      if (snap.proxyBase) setProxyBase((prev) => prev || snap.proxyBase);
      searchCacheRef.current.clear();
    });
    void pluginHost.refreshLocal({ backgroundSync: true });
    return () => { unsub(); pluginHost.dispose(); };
  }, []);

  const effectiveProxyBase = proxyBase || pluginSnap.proxyBase;

  // Apply active UI skins, layout overrides, wallpapers, and sanitized user CSS live
  useEffect(() => {
    if (!PLUGINS_ENABLED) return;
    applyUiCustomizations({
      safeMode: pluginSnap.safeMode,
      activeSkins: pluginSnap.uiSkins.filter((s) => s.active).map((s) => ({
        pluginId: s.pluginId, skin: s, cssText: s.cssText,
      })),
      userOverrides: pluginSnap.userUiOverrides,
      proxyBase: effectiveProxyBase,
    });
  }, [pluginSnap.safeMode, pluginSnap.uiSkins, pluginSnap.userUiOverrides, effectiveProxyBase]);

  const hasAnyUiCustomizations = useMemo(() => {
    const u = pluginSnap.userUiOverrides;
    return pluginSnap.uiSkins.some((s) => s.active)
      || pluginSnap.widgets.some((w) => w.active)
      || Object.keys(u.layout || {}).length > 0
      || Object.keys(u.typography || {}).length > 0
      || Object.keys(u.surface || {}).length > 0
      || Object.keys(u.tokens || {}).length > 0
      || Boolean((u.customCss || "").trim());
  }, [pluginSnap.uiSkins, pluginSnap.widgets, pluginSnap.userUiOverrides]);

  const handleToggleUiSafeMode = useCallback(() => {
    const next = !pluginHost.getSnapshot().safeMode;
    pluginHost.setSafeMode(next);
    showToast(next ? "UI Safe Mode enabled — custom skins & CSS paused (Ctrl+Shift+0)" : "UI Safe Mode off — custom UI restored");
  }, [showToast]);

  const resolvedPluginApp = useMemo(
    () => PLUGINS_ENABLED && activePluginApp ? (pluginSnap.apps.find((a) => a.pluginId === activePluginApp.pluginId && a.id === activePluginApp.appId) ?? null) : null,
    [activePluginApp, pluginSnap.apps],
  );
  const pluginNeedsAudio = PLUGINS_ENABLED && (
    (activeNav === "plugin-app" && Boolean(resolvedPluginApp?.approvedPermissions.includes("audio:reactive")))
    || (!pluginSnap.safeMode && pluginSnap.widgets.some((w) => w.active && w.approvedPermissions.includes("audio:reactive")))
  );
  const pluginNeedsAudioRef = useRef(pluginNeedsAudio);
  pluginNeedsAudioRef.current = pluginNeedsAudio;

  useEffect(() => {
    if (!PLUGINS_ENABLED) {
      if (activeNav === "plugins" || activeNav === "plugin-app") {
        setActiveNav("discover");
        setActivePluginApp(null);
      }
      if (providerFilter === "local" || providerFilter === "plugin") {
        providerFilterRef.current = "all";
        setProviderFilter("all");
      }
      return;
    }
    const validAppKeys = new Set(pluginSnap.apps.map((a) => `${a.pluginId}:${a.id}`));
    setMountedPluginApps((prev) => {
      const next = prev.filter((k) => validAppKeys.has(k));
      return next.length === prev.length ? prev : next;
    });
    if (activeNav === "plugin-app" && !resolvedPluginApp) {
      setActiveNav("plugins");
      setActivePluginApp(null);
    }
  }, [activeNav, resolvedPluginApp, providerFilter, pluginSnap.apps]);

  const handleLaunchPluginApp = useCallback((pluginId: string, appId: string) => {
    if (!PLUGINS_ENABLED) return;
    const key = `${pluginId}:${appId}`;
    setActivePluginApp({ pluginId, appId });
    setMountedPluginApps((prev) => {
      const dedup = prev.filter((k) => k !== key);
      return [...dedup.slice(-2), key]; // Keep up to 3 warm stages in LRU pool
    });
    setActiveNav("plugin-app");
    if (!effectiveProxyBase && isTauriRuntime()) {
      void pluginHost.ensureProxyBase().then((base) => { if (base) setProxyBase(base); }).catch(() => {});
    }
  }, [effectiveProxyBase]);

  const handleClosePluginStage = useCallback((key: string) => {
    setMountedPluginApps((prev) => prev.filter((k) => k !== key));
    setActivePluginApp((cur) => {
      if (cur && `${cur.pluginId}:${cur.appId}` === key) {
        setActiveNav("plugins");
        return null;
      }
      return cur;
    });
  }, []);

  useEffect(() => {
    if (!PLUGINS_ENABLED) return;
    audio.setPluginDspChain(pluginSnap.dspFilters);
    shaderEngineRef.current?.syncPluginShaders(pluginSnap.shaderSources);
  }, [audio, pluginSnap.dspFilters, pluginSnap.shaderSources, shaderReadySeq]);

  useEffect(() => {
    if (paletteOpen || accountModalOpen || sourcePickerOpen) {
      window.dispatchEvent(new Event("cadence-close-popovers"));
    }
  }, [paletteOpen, accountModalOpen, sourcePickerOpen]);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    const wantEmbedFft = audioSnap.dspMode === "embed-unavailable" && audioSnap.playing && (!state.shader.paused || stageOpen || pluginNeedsAudio);
    void invoke("set_embed_fft_active", { active: wantEmbedFft }).catch(() => {});
    if (!wantEmbedFft) return;
    const unbind = bindTauriEvent<number[]>("cadence://embed-fft", (payload) => {
      if (Array.isArray(payload)) audio.feedExternalFft(payload);
    });
    return () => { unbind(); void invoke("set_embed_fft_active", { active: false }).catch(() => {}); };
  }, [audio, audioSnap.dspMode, audioSnap.playing, state.shader.paused, stageOpen, pluginNeedsAudio]);

  // 6. Hardware WebGL2 Shader Scheduler + Unified Stage 60fps Ticker
  useEffect(() => {
    const canvas = shaderCanvasRef.current;
    if (!canvas) return;
    let disposed = false;
    let cleanupInner: (() => void) | null = null;

    void import("./shaders/ShaderEngine").then(({ ShaderEngine: ShaderEngineCtor }) => {
      if (disposed || !shaderCanvasRef.current) return;
      let contextFailed = false;
      const engine = new ShaderEngineCtor(canvas, () => { contextFailed = true; });
      if (contextFailed || !engine.isSupported()) {
        engine.dispose();
        if (!disposed) {
          setShaderUnsupported(true);
          showToastRef.current("WebGL2 GPU shaders unavailable — using static Liquid Glass fallback");
        }
        return;
      }
      shaderEngineRef.current = engine;
      setShaderUnsupported(false);

      const mediaReduce = window.matchMedia("(prefers-reduced-motion: reduce)");
      let rafId = 0, timerId = 0;
      let windowFocused = typeof document.hasFocus === "function" ? document.hasFocus() : true;
      let lastDrawTime = performance.now(), lastInteractionMs = lastDrawTime;
      let ptrX = 0.5, ptrY = 0.2, viewW = window.innerWidth, viewH = window.innerHeight, ptrDirty = false;
      let smoothBeat = 0, smoothBass = 0, lastBeatStr = "0", lastBassStr = "0";
      let slowDrawStreak = 0, fastDrawStreak = 0, frameDeltaEmaMs = 16.7;
      let throttled30 = false, throttled30AtMs = 0, probing60 = false, lastScheduledUncapped = false;
      let lastNullRowQueryMs = 0, lastNullNavQueryMs = 0;

      const els: Record<string, HTMLElement | null> = {
        playCap: null, dockArt: null, dock: null, badge: null, sidebar: null, mainStage: null, activeNav: null, activeRow: null,
      };
      const STATIC_SELECTORS: Array<[string, string]> = [
        ["playCap", ".play-capsule"], ["dockArt", ".dock-art-btn"], ["dock", ":scope > .transport-dock"],
        ["badge", ".brand-mark__badge"], ["sidebar", ".sidebar-rail"], ["mainStage", ".main-stage"],
      ];

      const refreshBeatTargets = (nowMs: number) => {
        const root = shellRef.current;
        if (!root) return;
        for (const [k, sel] of STATIC_SELECTORS) {
          if (!els[k]?.isConnected) els[k] = root.querySelector(sel);
        }
        if (!els.activeNav?.isConnected || !els.activeNav.classList.contains("nav-item--active")) {
          if (els.activeNav?.isConnected) els.activeNav.style.removeProperty("--beat");
          els.activeNav = null;
          if (nowMs - lastNullNavQueryMs >= 400) { lastNullNavQueryMs = nowMs; els.activeNav = root.querySelector(".nav-item--active"); }
        }
        if (!els.activeRow?.isConnected || !els.activeRow.classList.contains("track-row--active")) {
          if (els.activeRow?.isConnected) els.activeRow.style.removeProperty("--beat");
          els.activeRow = null;
          if (nowMs - lastNullRowQueryMs >= 400) { lastNullRowQueryMs = nowMs; els.activeRow = root.querySelector(".track-row--active"); }
        }
      };

      const BEAT_BASE_KEYS = ["playCap", "dockArt", "dock", "activeNav", "activeRow"] as const;
      const BOUNCE_KEYS = ["sidebar", "mainStage"] as const;

      const writeBeatTargets = (nowMs: number, beatVal: string, bassVal: string, includeBounce: boolean) => {
        refreshBeatTargets(nowMs);
        if (beatVal !== lastBeatStr) {
          for (const k of BEAT_BASE_KEYS) els[k]?.style.setProperty("--beat", beatVal);
          for (const k of BOUNCE_KEYS) {
            if (includeBounce) els[k]?.style.setProperty("--beat", beatVal);
            else els[k]?.style.removeProperty("--beat");
          }
          lastBeatStr = beatVal;
        }
        if (bassVal !== lastBassStr) {
          els.badge?.style.setProperty("--bass", bassVal);
          lastBassStr = bassVal;
        }
      };

      const resetBeatVars = () => {
        smoothBeat = 0; smoothBass = 0;
        if (lastBeatStr !== "0") {
          for (const k of [...BEAT_BASE_KEYS, ...BOUNCE_KEYS]) els[k]?.style.setProperty("--beat", "0");
          lastBeatStr = "0";
        }
        if (lastBassStr !== "0") { els.badge?.style.setProperty("--bass", "0"); lastBassStr = "0"; }
      };

      const clearScheduled = () => {
        if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
        if (timerId) { window.clearTimeout(timerId); timerId = 0; }
      };
      const scheduleRaf = () => { timerId = 0; if (!rafId && !document.hidden) rafId = requestAnimationFrame(frameLoop); };
      const stageTickActive = () => stageOpenRef.current && stageVisualTickRef.current !== null;

      const scheduleNext = (now: number) => {
        if (document.hidden) { if (!audio.isPlaying()) resetBeatVars(); return; }
        if (stageTickActive()) { lastScheduledUncapped = true; rafId = requestAnimationFrame(frameLoop); return; }
        if (engine.isStaticIdle(mediaReduce.matches)) { lastScheduledUncapped = false; if (!audio.isPlaying()) resetBeatVars(); return; }

        const playing = audio.isPlaying();
        const transitioning = engine.isTransitioning();
        if (!windowFocused) {
          lastScheduledUncapped = false;
          if (!playing && !transitioning) { resetBeatVars(); return; }
          timerId = window.setTimeout(scheduleRaf, 250);
          return;
        }

        const mode = perfModeRef.current;
        const idleAge = now - lastInteractionMs;
        const stageActive = stageOpenRef.current;
        if (playing || transitioning || activeNavRef.current === "themes" || idleAge < 850 || mode === "ultra") {
          if (throttled30 && !probing60 && playing && mode !== "eco" && now - throttled30AtMs >= 8000) {
            probing60 = true; fastDrawStreak = 0; slowDrawStreak = 0; frameDeltaEmaMs = 16.7;
          }
          const cap30 = (mode === "eco" && !stageActive && !transitioning && idleAge >= 850) || (throttled30 && !probing60 && !transitioning);
          lastScheduledUncapped = !cap30;
          if (cap30) timerId = window.setTimeout(scheduleRaf, 33);
          else rafId = requestAnimationFrame(frameLoop);
        } else if (mode === "balanced") {
          lastScheduledUncapped = false;
          if (idleAge < 2600) timerId = window.setTimeout(scheduleRaf, 33);
          else { resetBeatVars(); timerId = window.setTimeout(scheduleRaf, stageActive ? 42 : 50); }
        } else if (idleAge < 2600) {
          lastScheduledUncapped = false;
          timerId = window.setTimeout(scheduleRaf, 56);
        } else {
          lastScheduledUncapped = false;
          resetBeatVars();
        }
      };

      const wakeLoop = () => {
        if (document.hidden) return;
        if (timerId) { window.clearTimeout(timerId); timerId = 0; }
        if (!rafId) { lastDrawTime = performance.now(); rafId = requestAnimationFrame(frameLoop); }
      };
      wakeShaderLoopRef.current = wakeLoop;

      const markInteraction = () => {
        lastInteractionMs = performance.now();
        if (windowFocused || stageTickActive()) wakeLoop();
      };

      const frameLoop = (now: number) => {
        rafId = 0;
        if (document.hidden) return;
        const rawDt = Math.max(0.001, (now - lastDrawTime) / 1000);
        lastDrawTime = now;

        if (ptrDirty && materialRef.current !== "solid" && pointerGlowRef.current) {
          pointerGlowRef.current.style.transform = `translate3d(${(ptrX * viewW - 260).toFixed(1)}px, ${(ptrY * viewH - 260).toFixed(1)}px, 0)`;
          ptrDirty = false;
        }

        const audioFrame = audio.sampleAudioFrame(rawDt);
        const mode = perfModeRef.current;
        const idleAge = now - lastInteractionMs;
        let dtScale = 1.0;
        if (!audio.isPlaying() && !stageOpenRef.current && activeNavRef.current !== "themes" && !engine.isTransitioning() && mode !== "ultra" && idleAge > 850) {
          const t = Math.min(1, (idleAge - 850) / 1750);
          dtScale = mode === "balanced" ? 1.0 - 0.45 * t : (1 - t) * (1 - t);
        }
        engine.render(rawDt * dtScale, audioFrame, mediaReduce.matches);

        if (lastScheduledUncapped && windowFocused && audio.isPlaying() && !shaderPausedRef.current) {
          const dtMs = rawDt * 1000;
          if (dtMs > 4 && dtMs < 250) {
            engine.reportFrameDeltaMs(dtMs);
            frameDeltaEmaMs = frameDeltaEmaMs * 0.88 + dtMs * 0.12;
            if (frameDeltaEmaMs > 28) {
              fastDrawStreak = 0;
              if (++slowDrawStreak >= 18) { throttled30 = true; throttled30AtMs = now; probing60 = false; slowDrawStreak = 0; }
            } else if ((throttled30 || probing60) && frameDeltaEmaMs < 19.5) {
              slowDrawStreak = 0;
              if (++fastDrawStreak >= 90) { throttled30 = false; probing60 = false; fastDrawStreak = 0; }
            } else {
              slowDrawStreak = 0;
            }
          }
        }
        if (stageOpenRef.current && stageVisualTickRef.current) stageVisualTickRef.current(audioFrame);

        const bm = beatMotionRef.current;
        if (!stageOpenRef.current && !shaderPausedRef.current && bm !== "off" && !mediaReduce.matches && audioFrame.fftActive) {
          const mult = bm === "subtle" ? 0.45 : bm === "bounce" ? 1.55 : 1.0;
          const targetBeat = Math.min(1, (audioFrame.beatPulse * 0.8 + audioFrame.bass * 0.45) * mult);
          const targetBass = Math.min(1, audioFrame.bass * mult);
          smoothBeat += (targetBeat - smoothBeat) * (targetBeat > smoothBeat ? 0.55 : 0.16);
          smoothBass += (targetBass - smoothBass) * 0.28;
          writeBeatTargets(now, smoothBeat.toFixed(2), smoothBass.toFixed(2), bm === "bounce");
        } else {
          resetBeatVars();
        }
        scheduleNext(now);
      };

      engine.setOnDirty(() => { lastInteractionMs = performance.now(); wakeLoop(); });
      engine.setOnContextRestored(() => { if (!disposed) { setShaderReadySeq((s) => s + 1); wakeLoop(); } });

      const curShader = stateRef.current.shader;
      const curTheme = activeThemeRef.current;
      engine.setActiveShader(stageOpenRef.current && stageBackdropModeRef.current === "album-mesh" ? "album-mesh" : curShader.id);
      engine.setConfig({ reactivity: curShader.reactivity, speed: curShader.speed, calm: stageOpenRef.current ? 0.14 : curShader.calm, paused: curShader.paused });
      engine.setColors(curTheme.shaderColors, curTheme.polarity);

      const handleResize = () => {
        viewW = window.innerWidth; viewH = window.innerHeight;
        engine.resize(viewW, viewH, getShaderScale(perfModeRef.current, stageOpenRef.current));
        markInteraction();
      };
      handleResize();

      const handlePointer = (e: PointerEvent) => {
        ptrX = e.clientX / Math.max(viewW, 1); ptrY = e.clientY / Math.max(viewH, 1); ptrDirty = true;
        engine.setPointer(ptrX, ptrY);
        if (engine.isStaticIdle(mediaReduce.matches) && materialRef.current === "solid" && !stageTickActive()) return;
        markInteraction();
      };
      const handleFocus = () => {
        windowFocused = true; markInteraction();
        if (canCloudSync(accountStatusRef.current) && Date.now() - lastAutoSyncMsRef.current >= 60_000) {
          void runAccountSyncRef.current(true);
        }
      };
      const handleBlur = () => {
        windowFocused = false;
        if (!audio.isPlaying() && !engine.isTransitioning() && !stageTickActive()) { clearScheduled(); resetBeatVars(); }
      };
      const handleVisibilityShader = () => {
        if (document.hidden) { clearScheduled(); if (!audio.isPlaying()) resetBeatVars(); }
        else {
          if (engine.resumeBackbuffer()) engine.render(0, audio.sampleAudioFrame(0), mediaReduce.matches);
          markInteraction();
        }
      };
      const handleReduceMotionChange = () => { if (mediaReduce.matches) resetBeatVars(); wakeLoop(); };

      window.addEventListener("resize", handleResize);
      window.addEventListener("pointermove", handlePointer, { passive: true });
      window.addEventListener("pointerdown", markInteraction, { passive: true });
      window.addEventListener("wheel", markInteraction, { passive: true });
      window.addEventListener("keydown", markInteraction, { passive: true });
      window.addEventListener("focus", handleFocus);
      window.addEventListener("blur", handleBlur);
      document.addEventListener("visibilitychange", handleVisibilityShader);
      mediaReduce.addEventListener("change", handleReduceMotionChange);

      const unsubAudioWake = audio.subscribe(() => {
        if (audio.isPlaying()) markInteraction();
        else if (!windowFocused || document.hidden) resetBeatVars();
      });

      audio.setVisualsActive(!document.hidden && (!curShader.paused || stageOpenRef.current || pluginNeedsAudioRef.current));
      setShaderReadySeq((s) => s + 1);
      wakeLoop();

      cleanupInner = () => {
        if (wakeShaderLoopRef.current === wakeLoop) wakeShaderLoopRef.current = null;
        clearScheduled(); resetBeatVars(); unsubAudioWake();
        engine.setOnDirty(undefined); engine.setOnContextRestored(undefined);
        mediaReduce.removeEventListener("change", handleReduceMotionChange);
        document.removeEventListener("visibilitychange", handleVisibilityShader);
        window.removeEventListener("focus", handleFocus); window.removeEventListener("blur", handleBlur);
        window.removeEventListener("resize", handleResize); window.removeEventListener("pointermove", handlePointer);
        window.removeEventListener("pointerdown", markInteraction); window.removeEventListener("wheel", markInteraction);
        window.removeEventListener("keydown", markInteraction);
        engine.dispose();
        if (shaderEngineRef.current === engine) shaderEngineRef.current = null;
      };
    }).catch(() => {
      if (!disposed) setShaderUnsupported(true);
    });

    return () => { disposed = true; cleanupInner?.(); cleanupInner = null; };
  }, [audio]);

  // 6a. Fallback 60fps Stage visual ticker ONLY when WebGL2 is unavailable
  useEffect(() => {
    if (!shaderUnsupported || !stageOpen || !audioSnap.playing) return;
    let raf = 0, last = performance.now();
    const tick = (now: number) => {
      raf = 0;
      if (document.hidden) return;
      const dt = Math.max(0.001, (now - last) / 1000);
      last = now;
      stageVisualTickRef.current?.(audio.sampleAudioFrame(dt));
      raf = requestAnimationFrame(tick);
    };
    const onVis = () => {
      if (document.hidden) { if (raf) { cancelAnimationFrame(raf); raf = 0; } }
      else if (!raf) { last = performance.now(); raf = requestAnimationFrame(tick); }
    };
    document.addEventListener("visibilitychange", onVis);
    raf = requestAnimationFrame(tick);
    return () => { document.removeEventListener("visibilitychange", onVis); if (raf) cancelAnimationFrame(raf); };
  }, [audio, shaderUnsupported, stageOpen, audioSnap.playing]);

  useEffect(() => { if (activeNav === "themes" || stageOpen) wakeShaderLoopRef.current?.(); }, [activeNav, stageOpen]);

  useEffect(() => {
    const engine = shaderEngineRef.current;
    audio.setVisualsActive(!document.hidden && (!state.shader.paused || stageOpen || pluginNeedsAudio));
    if (!engine) return;
    engine.setActiveShader(stageOpen && stageBackdropMode === "album-mesh" ? "album-mesh" : state.shader.id);
    engine.setConfig({
      reactivity: state.shader.reactivity, speed: state.shader.speed,
      calm: stageOpen ? 0.14 : state.shader.calm, paused: state.shader.paused,
    });
    const targetScale = getShaderScale(state.appearance.performanceMode, stageOpen);
    const stageToggled = prevStageOpenForResizeRef.current !== stageOpen;
    prevStageOpenForResizeRef.current = stageOpen;
    if (stageToggled) {
      const id = window.setTimeout(() => engine.resize(window.innerWidth, window.innerHeight, targetScale), 340);
      return () => window.clearTimeout(id);
    }
    engine.resize(window.innerWidth, window.innerHeight, targetScale);
  }, [audio, shaderReadySeq, state.shader, state.appearance.performanceMode, stageOpen, stageBackdropMode, pluginNeedsAudio, pluginSnap.shaderSources]);

  // 7. Audio discrete snapshots, gapless prefetch & sleep timer
  useEffect(() => audio.subscribe(() => setAudioSnap(audio.getSnapshot())), [audio]);

  useEffect(() => {
    prefetchedTrackIdRef.current = null;
    nextShuffleIdxRef.current = -1;
    if (queueIndex < 0 || queue.length === 0 || state.repeat === "one") return;

    let nextIdx = -1;
    if (state.shuffle && queue.length > 1) {
      const unplayed: number[] = [];
      for (let i = 0; i < queue.length; i++) {
        if (i !== queueIndex && !shufflePlayedRef.current.has(queue[i].id)) unplayed.push(i);
      }
      if (unplayed.length > 0) {
        nextIdx = unplayed[Math.floor(Math.random() * unplayed.length)];
        nextShuffleIdxRef.current = nextIdx;
      } else if (state.repeat === "all") {
        let pick = Math.floor(Math.random() * queue.length);
        if (pick === queueIndex) pick = (queueIndex + 1) % queue.length;
        nextShuffleIdxRef.current = pick;
        nextIdx = pick;
      }
    } else if (queueIndex + 1 < queue.length) nextIdx = queueIndex + 1;
    else if (state.repeat === "all" && queue.length > 1) nextIdx = 0;
    if (nextIdx < 0) return;

    const nextTrack = queue[nextIdx];
    if (!nextTrack || nextTrack.provider === "radio" || nextTrack.id === currentTrack?.id) return;
    const unsub = audio.subscribeTime(() => {
      if (prefetchedTrackIdRef.current === nextTrack.id) { unsub(); return; }
      const snap = audio.getSnapshot();
      if (!snap.playing || snap.duration <= 20) return;
      if (snap.currentTime / snap.duration >= 0.7 || snap.duration - snap.currentTime <= 20) {
        prefetchedTrackIdRef.current = nextTrack.id;
        unsub();
        if (nextTrack.provider !== "local" && nextTrack.provider !== "plugin") {
          void prefetchTrackStream(nextTrack);
        }
        void fetchLyricsCached(nextTrack);
        if (stateRef.current.lyricsChords.enabled) void fetchChordsCached(nextTrack);
      }
    });
    return unsub;
  }, [audio, queue, queueIndex, state.repeat, state.shuffle, currentTrack?.id]);

  // 8. Play a specific index with multi-provider failover
  const playFromQueueIndex = useCallback(async (
    index: number,
    listOverride?: Track[],
    forceRefresh = false,
    preferredProvider?: string,
    resumeAtSec = 0,
    opts?: { isRecoveryAttempt?: boolean; preserveShuffle?: boolean },
  ) => {
    const list = listOverride ?? queueRef.current;
    if (index < 0 || index >= list.length) return;
    const target = list[index];
    if (!PLUGINS_ENABLED && (target.provider === "plugin" || target.provider === "local")) {
      showToast("Plugins and local library tracks are temporarily disabled.");
      return;
    }
    const reqId = ++playRequestIdRef.current;
    const isRecovery = Boolean(opts?.isRecoveryAttempt);
    if (!isRecovery) {
      midSongRecoveryRef.current = { trackId: target.id, failedProviders: [], attempts: 0 };
    }

    const prevTrack = getActiveTrack();
    if (prevTrack && prevTrack.id !== target.id) {
      setHistory((prev) => [prevTrack, ...prev.filter((t) => t.id !== prevTrack.id)].slice(0, 40));
    }
    if (listOverride) {
      queueRef.current = listOverride;
      setQueue(listOverride);
      if (!opts?.preserveShuffle) {
        shufflePlayedRef.current.clear();
        shuffleHistoryRef.current = [];
      }
    }
    shufflePlayedRef.current.add(target.id);
    queueIndexRef.current = index; setQueueIndex(index);
    resolvingIdRef.current = target.id; resolvingStartedAtRef.current = Date.now();
    setResolvingId(target.id); setActiveQualityLabel("");
    audio.abortActiveLoad(true);
    audio.setMetadata({
      title: target.title, artist: target.artist, album: target.album,
      artwork: resolveArtworkUrl(target.artworkUrl, "", "thumb"),
    });

    const clearResolving = () => {
      if (resolvingIdRef.current === target.id) { resolvingIdRef.current = null; resolvingStartedAtRef.current = 0; }
      setResolvingId((prev) => (prev === target.id ? null : prev));
    };

    const tryStream = async (prov: string | undefined, refresh: boolean): Promise<
      { ok: true } | { ok: false; stage: "resolve" | "play"; resolvedProvider?: string; error: string }
    > => {
      let stream;
      try {
        stream = await withTimeout(
          target.provider === "plugin" && !prov ? pluginHost.resolvePluginTrackStream(target) : resolveTrackStream(target, refresh, prov),
          95_000,
          "Stream resolution timed out after 95s",
        );
      } catch (err) {
        return { ok: false, stage: "resolve", error: err instanceof Error ? err.message : String(err) };
      }
      if (reqId !== playRequestIdRef.current) return { ok: true };
      const effectiveProv = stream.isEmbed ? "youtube_embed" : stream.resolvedProvider.toLowerCase();
      activeResolvedProviderRef.current = effectiveProv;
      setActiveQualityLabel(stream.qualityLabel || providerLabel(stream.resolvedProvider));
      try {
        await audio.playStream(stream.proxyUrl, stream.isHls, resumeAtSec, Boolean(stream.isEmbed));
        return { ok: true };
      } catch (err) {
        return { ok: false, stage: "play", resolvedProvider: effectiveProv, error: err instanceof Error ? err.message : String(err) };
      }
    };

    const first = await tryStream(preferredProvider, forceRefresh);
    if (reqId !== playRequestIdRef.current) return;
    if (first.ok) { clearResolving(); return; }

    let lastErr = first.error;
    const isMidSongRecovery = isRecovery && midSongRecoveryRef.current.trackId === target.id;
    if (target.provider !== "radio" && ((!preferredProvider && first.stage === "play") || isMidSongRecovery)) {
      const tried = new Set<string>(isMidSongRecovery ? midSongRecoveryRef.current.failedProviders : []);
      if (preferredProvider) tried.add(preferredProvider.toLowerCase());
      if (first.resolvedProvider) tried.add(first.resolvedProvider.toLowerCase());
      for (const prov of getEnabledProviders(stateRef.current.accounts, true)) {
        if (reqId !== playRequestIdRef.current) return;
        if (tried.has(prov)) continue;
        tried.add(prov);
        if (isMidSongRecovery) midSongRecoveryRef.current.failedProviders = Array.from(tried);
        const retry = await tryStream(prov, true);
        if (reqId !== playRequestIdRef.current) return;
        if (retry.ok) { clearResolving(); return; }
        if (retry.error) lastErr = retry.error;
      }
    }

    if (reqId !== playRequestIdRef.current) return;
    audio.stop(); setActiveQualityLabel(""); clearResolving(); showToast(lastErr);
  }, [audio, showToast]);

  const handlePlayTrack = useCallback((track: Track, index: number, list: Track[]) => {
    void playFromQueueIndex(index, list.length ? list : [track]);
  }, [playFromQueueIndex]);

  const handleAddToQueue = useCallback((t: Track) => {
    setQueue((prev) => { const next = [...prev, t]; queueRef.current = next; return next; });
    showToast(`Added "${t.title}" to queue`);
  }, [showToast]);

  const appendAutoRadioTracks = useCallback(async (seed: Track, playFirstAppended = false) => {
    if (seed.provider === "radio" || autoRadioInFlightRef.current) return;
    const reqAtStart = playRequestIdRef.current;
    autoRadioInFlightRef.current = true;
    setAutoRadioLoading(true);
    try {
      const related = await fetchYouTubeUpNext(seed, 10);
      if (related.length === 0 || (playFirstAppended && playRequestIdRef.current !== reqAtStart)) return;
      const curQueue = queueRef.current;
      const existing = new Set(curQueue.map((t) => t.id));
      const fresh = related.filter((r) => !existing.has(r.id));
      if (fresh.length === 0) {
        if (!playFirstAppended) showToast("Auto-Radio found no new tracks to add");
        return;
      }
      const nextQueue = [...curQueue, ...fresh];
      queueRef.current = nextQueue;
      setQueue(nextQueue);
      if (playFirstAppended) void playFromQueueIndex(curQueue.length, nextQueue);
      else showToast(`Auto-Radio added ${fresh.length} related tracks`);
    } catch {
      // Silent if Auto-Radio unavailable
    } finally {
      autoRadioInFlightRef.current = false;
      setAutoRadioLoading(false);
    }
  }, [playFromQueueIndex, showToast]);

  const advanceQueue = useCallback((allowRepeatOne: boolean) => {
    const curQueue = queueRef.current;
    const curIdx = queueIndexRef.current;
    const curTrack = getActiveTrack();
    const curState = stateRef.current;
    if (curQueue.length === 0) return;
    if (allowRepeatOne && curState.repeat === "one") {
      audio.seek(0);
      void audio.resume().then((ok) => {
        if (!ok && curIdx >= 0 && curIdx < queueRef.current.length) void playFromQueueIndex(curIdx, undefined, true);
      });
      return;
    }
    if (curState.shuffle && curQueue.length > 1) {
      if (curTrack) shufflePlayedRef.current.add(curTrack.id);
      const unplayed: number[] = [];
      for (let i = 0; i < curQueue.length; i++) {
        if (i !== curIdx && !shufflePlayedRef.current.has(curQueue[i].id)) unplayed.push(i);
      }
      let nextIdx = nextShuffleIdxRef.current;
      if (unplayed.length > 0) {
        if (!unplayed.includes(nextIdx)) {
          nextIdx = unplayed[Math.floor(Math.random() * unplayed.length)];
        }
        nextShuffleIdxRef.current = -1;
        if (curIdx >= 0) shuffleHistoryRef.current = [...shuffleHistoryRef.current.slice(-39), curIdx];
        void playFromQueueIndex(nextIdx);
        return;
      }
      nextShuffleIdxRef.current = -1;
      if (curState.repeat === "all") {
        shufflePlayedRef.current.clear();
        if (curTrack) shufflePlayedRef.current.add(curTrack.id);
        let pick = Math.floor(Math.random() * curQueue.length);
        if (pick === curIdx) pick = (curIdx + 1) % curQueue.length;
        if (curIdx >= 0) shuffleHistoryRef.current = [...shuffleHistoryRef.current.slice(-39), curIdx];
        void playFromQueueIndex(pick);
        return;
      }
      if (curState.accounts.autoRadio && curTrack) void appendAutoRadioTracks(curTrack, true);
      return;
    }
    if (curIdx + 1 < curQueue.length) void playFromQueueIndex(curIdx + 1);
    else if (curState.repeat === "all") void playFromQueueIndex(0);
    else if (curState.accounts.autoRadio && curTrack) void appendAutoRadioTracks(curTrack, true);
  }, [audio, playFromQueueIndex, appendAutoRadioTracks]);

  const handleNext = useCallback(() => advanceQueue(false), [advanceQueue]);
  const handleTrackEnded = useCallback(() => {
    midSongRecoveryRef.current = { trackId: "", failedProviders: [], attempts: 0 };
    advanceQueue(true);
  }, [advanceQueue]);

  const handlePrev = useCallback(() => {
    if (audio.getCurrentTime() > 4) { audio.seek(0); return; }
    const curIdx = queueIndexRef.current;
    if (stateRef.current.shuffle && shuffleHistoryRef.current.length > 0) {
      const prevIdx = shuffleHistoryRef.current.pop()!;
      if (prevIdx >= 0 && prevIdx < queueRef.current.length && prevIdx !== curIdx) {
        void playFromQueueIndex(prevIdx);
        return;
      }
    }
    if (curIdx > 0) void playFromQueueIndex(curIdx - 1);
    else if (queueRef.current.length > 0 && stateRef.current.repeat === "all") void playFromQueueIndex(queueRef.current.length - 1);
    else if (curIdx === 0) audio.seek(0);
  }, [audio, playFromQueueIndex]);

  const handleTogglePlay = useCallback(() => {
    const curTrack = getActiveTrack();
    const curIdx = queueIndexRef.current;
    if (resolvingIdRef.current !== null) {
      playRequestIdRef.current += 1;
      resolvingIdRef.current = null;
      resolvingStartedAtRef.current = 0;
      setResolvingId(null);
      audio.abortActiveLoad(true);
      return;
    }
    const snap = audio.getSnapshot();
    if (snap.playing) audio.pause();
    else if (curTrack) {
      if (!audio.hasSource() || snap.error) void playFromQueueIndex(curIdx, undefined, Boolean(snap.error));
      else void audio.resume();
    } else if (charts.length > 0) void playFromQueueIndex(0, charts);
  }, [audio, charts, playFromQueueIndex]);

  useEffect(() => {
    const unsubEnded = audio.onEnded(handleTrackEnded);
    const unsubError = audio.onError((msg) => {
      const idx = queueIndexRef.current;
      const curTrack = getActiveTrack();
      if (curTrack && resolvingIdRef.current === null) {
        const rec = midSongRecoveryRef.current;
        const sameTrack = rec.trackId === curTrack.id;
        const failed = sameTrack ? [...rec.failedProviders] : [];
        const attempts = sameTrack ? rec.attempts : 0;
        const currentProv = activeResolvedProviderRef.current;
        if (currentProv && !failed.includes(currentProv)) failed.push(currentProv);
        if (curTrack.provider === "radio") {
          if (attempts < 1) {
            midSongRecoveryRef.current = { trackId: curTrack.id, failedProviders: ["radio"], attempts: attempts + 1 };
            void playFromQueueIndex(idx, undefined, true, undefined, 0, { isRecoveryAttempt: true });
            return;
          }
        } else if (attempts < 3) {
          const nextProv = getEnabledProviders(stateRef.current.accounts, true).find((p) => !failed.includes(p));
          if (nextProv) {
            midSongRecoveryRef.current = { trackId: curTrack.id, failedProviders: [...failed, nextProv], attempts: attempts + 1 };
            void playFromQueueIndex(idx, undefined, true, nextProv, audio.getCurrentTime(), { isRecoveryAttempt: true });
            return;
          }
        }
      }
      showToast(msg);
    });
    audio.setMediaHandlers({
      onPlay: () => { if (!audio.isPlaying()) handleTogglePlay(); },
      onPause: () => audio.pause(),
      onNext: handleNext,
      onPrev: handlePrev,
    });
    return () => { unsubEnded(); unsubError(); };
  }, [audio, handleTrackEnded, handleTogglePlay, handleNext, handlePrev, playFromQueueIndex, showToast]);

  const handleGracefulQuit = useCallback(() => {
    if (quittingRef.current) return;
    quittingRef.current = true;
    closeChordPreviewAudio();
    audio.stop();
    void (async () => {
      try {
        if (hydratedRef.current) {
          const cur = stateRef.current;
          dirtyLocalStateRef.current = false;
          saveBootSnapshot(cur.themeId, cur.shader, cur.appearance);
          await savePersistedState(cur, accountStatusRef.current.signedIn).catch(() => {});
        }
        if (canCloudSync(accountStatusRef.current)) {
          await withTimeout(syncAccountNow(), 2500, "sync flush timed out").catch(() => {});
        }
      } finally {
        await quitApp().catch(() => { quittingRef.current = false; });
      }
    })();
  }, [audio]);

  const trayHandlersRef = useRef({ togglePlay: handleTogglePlay, next: handleNext, prev: handlePrev, quit: handleGracefulQuit });
  trayHandlersRef.current = { togglePlay: handleTogglePlay, next: handleNext, prev: handlePrev, quit: handleGracefulQuit };

  useEffect(() => {
    if (!isTauriRuntime()) return;
    const unbindTray = bindTauriEvent<string>("cadence://tray-action", (action) => {
      if (action === "toggle-play") trayHandlersRef.current.togglePlay();
      else if (action === "next") trayHandlersRef.current.next();
      else if (action === "prev") trayHandlersRef.current.prev();
      else if (action === "quit") trayHandlersRef.current.quit();
    });
    const unbindSearch = bindTauriEvent<{ searchId: number; tracks: Track[] }>("cadence://search-partial", ({ searchId, tracks }) => {
      if (searchId === searchReqIdRef.current && Array.isArray(tracks) && tracks.length > 0) setSearchResults(tracks);
    });
    return () => { unbindTray(); unbindSearch(); };
  }, []);

  const handleOpenSourcePicker = useCallback(async () => {
    if (!currentTrack) return;
    const reqId = ++altSourcesReqIdRef.current;
    setSourcePickerOpen(true); setAltSources([]); setAltSourcesLoading(true);
    try {
      const cands = await findAlternateSources(currentTrack);
      if (reqId === altSourcesReqIdRef.current) setAltSources(cands);
    } catch {
      if (reqId === altSourcesReqIdRef.current) setAltSources([]);
    } finally {
      if (reqId === altSourcesReqIdRef.current) setAltSourcesLoading(false);
    }
  }, [currentTrack]);

  const saveImportedPlaylist = useCallback((imported: ImportedPlaylist): string => {
    const id = nextPlaylistId();
    setState((prev) => ({
      ...prev,
      playlists: [
        { id, name: imported.name, createdAt: new Date().toISOString(), updatedAtMs: Date.now(), source: imported.source, artworkUrl: imported.artworkUrl, tracks: imported.tracks },
        ...prev.playlists,
      ],
    }));
    showToast(`Imported "${imported.name}" (${imported.tracks.length} tracks from ${imported.source})`);
    return id;
  }, [nextPlaylistId, showToast]);

  const handleImportPlaylistUrl = useCallback(async (rawUrl: string): Promise<string | null> => {
    try {
      const id = saveImportedPlaylist(await importPlaylistUrl(rawUrl));
      setActiveNav("playlists");
      return id;
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
      return null;
    }
  }, [saveImportedPlaylist, showToast]);

  const handleClearSearch = useCallback(() => {
    if (searchDebounceRef.current !== null) { window.clearTimeout(searchDebounceRef.current); searchDebounceRef.current = null; }
    searchReqIdRef.current += 1;
    setSearchQuery(""); setSubmittedQuery(""); setSearchResults([]); setSearchError(null); setSearchLoading(false);
  }, []);

  const runSearch = useCallback(async (rawQuery: string, filterOverride?: ProviderKind | "all", keepInput = false) => {
    if (searchDebounceRef.current !== null) { window.clearTimeout(searchDebounceRef.current); searchDebounceRef.current = null; }
    const q = rawQuery.trim();
    if (!q) { handleClearSearch(); return; }
    const rawFilter = filterOverride ?? providerFilterRef.current;
    const effFilter: ProviderKind | "all" = !PLUGINS_ENABLED && (rawFilter === "local" || rawFilter === "plugin") ? "all" : rawFilter;
    const reqId = ++searchReqIdRef.current;
    if (filterOverride) { providerFilterRef.current = effFilter; setProviderFilter(effFilter); }
    if (!keepInput) {
      setSearchQuery(q);
      if (q.length >= 2 && q.length <= 120) {
        const lowQ = q.toLowerCase();
        setState((prev) => ({ ...prev, recentSearches: [q, ...prev.recentSearches.filter((item) => item.toLowerCase() !== lowQ)].slice(0, 10) }));
      }
    }
    setSubmittedQuery(q); setActiveNav("discover"); setSearchError(null);

    const cacheKey = `${effFilter}::${q.toLowerCase()}`;
    const cached = searchCacheRef.current.get(cacheKey);
    if (cached && Date.now() - cached.ts < 5 * 60_000) {
      setSearchResults(cached.rows); setSearchLoading(false); return;
    }

    setSearchLoading(true);
    try {
      const [baseOutcome, workerOutcome] = await Promise.allSettled([
        effFilter === "plugin" ? Promise.resolve([] as Track[]) : searchTracks(q, effFilter, reqId),
        PLUGINS_ENABLED && (effFilter === "all" || effFilter === "plugin") ? pluginHost.searchWorkerProviders(q) : Promise.resolve([] as Track[]),
      ]);
      const baseRows = baseOutcome.status === "fulfilled" ? baseOutcome.value : [];
      const workerRows = workerOutcome.status === "fulfilled" ? workerOutcome.value : [];
      const rows = workerRows.length > 0 ? [...workerRows, ...baseRows] : baseRows;
      if (reqId === searchReqIdRef.current) {
        setSearchResults(rows);
        if (rows.length === 0 && baseOutcome.status === "rejected") {
          setSearchError(baseOutcome.reason instanceof Error ? baseOutcome.reason.message : String(baseOutcome.reason));
        } else if (rows.length > 0) {
          const cache = searchCacheRef.current;
          cache.delete(cacheKey); cache.set(cacheKey, { ts: Date.now(), rows });
          if (cache.size > 8) { const oldest = cache.keys().next().value; if (oldest) cache.delete(oldest); }
        }
      }
    } catch (err) {
      if (reqId === searchReqIdRef.current) { setSearchError(err instanceof Error ? err.message : String(err)); setSearchResults([]); }
    } finally {
      if (reqId === searchReqIdRef.current) setSearchLoading(false);
    }
  }, [handleClearSearch]);

  const handleQueryInput = useCallback((val: string) => {
    setSearchQuery(val);
    if (searchDebounceRef.current !== null) { window.clearTimeout(searchDebounceRef.current); searchDebounceRef.current = null; }
    const trimmed = val.trim();
    if (!trimmed) { handleClearSearch(); return; }
    if (trimmed.length < 3 || /^(https?:\/\/|spotify:|listenbrainz:)/i.test(trimmed)) return;
    searchDebounceRef.current = window.setTimeout(() => { searchDebounceRef.current = null; void runSearch(trimmed, undefined, true); }, 300);
  }, [runSearch, handleClearSearch]);

  useEffect(() => () => { if (searchDebounceRef.current !== null) window.clearTimeout(searchDebounceRef.current); }, []);

  const loadStatsFm = useCallback(async (handle: string, token: string, nextRange: StatsRange) => {
    const reqId = ++statsReqIdRef.current;
    statsFetchedHandleRef.current = `${handle}::${token}::${nextRange}`;
    setStatsLoading(true); setStatsError(null);
    try {
      const dash = await fetchStatsFmDashboard(handle, nextRange, token);
      if (reqId !== statsReqIdRef.current) return;
      setStatsDashboard(dash);
      const resolvedHandle = dash.profile.customId || handle;
      statsFetchedHandleRef.current = `${resolvedHandle}::${token}::${nextRange}`;
      setCachedStatsProfile({ handle: resolvedHandle, profile: dash.profile });
      saveCachedStatsFmProfile(resolvedHandle, dash.profile);
      setState((prev) => ({ ...prev, statsfmHandle: resolvedHandle, statsfmToken: token }));
      showToast(`Linked stats.fm: ${dash.profile.displayName}`);
    } catch (err) {
      if (reqId === statsReqIdRef.current) {
        statsFetchedHandleRef.current = "";
        setStatsError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (reqId === statsReqIdRef.current) setStatsLoading(false);
    }
  }, [showToast]);

  const handleClearRecentSearches = useCallback(() => setState((prev) => ({ ...prev, recentSearches: [] })), []);

  const handleUpdateAccounts = useCallback(async (nextAccounts: LinkedAccounts): Promise<void> => {
    searchCacheRef.current.clear();
    const next: PersistedState = { ...stateRef.current, accounts: nextAccounts };
    stateRef.current = next; setState(next);
    dirtyLocalStateRef.current = false;
    await savePersistedState(next, accountStatusRef.current.signedIn);
  }, []);

  const handleToggleFavorite = useCallback((track: Track) => {
    const prev = stateRef.current;
    const wasRemoved = prev.favorites.some((f) => f.id === track.id);
    const next: PersistedState = {
      ...prev,
      favorites: wasRemoved
        ? prev.favorites.filter((f) => f.id !== track.id)
        : [track, ...prev.favorites.filter((f) => f.id !== track.id)],
    };
    stateRef.current = next;
    setState(next);
    showToast(wasRemoved ? `Removed "${track.title}" from Favorites` : `Saved "${track.title}" to Favorites`);
  }, [showToast]);

  const handleAddToPlaylist = useCallback((track: Track) => {
    const prev = stateRef.current;
    if (prev.playlists.length === 0) {
      const next: PersistedState = {
        ...prev,
        playlists: [{ id: nextPlaylistId(), name: "Saved Mix", createdAt: new Date().toISOString(), updatedAtMs: Date.now(), tracks: [track] }],
      };
      stateRef.current = next;
      setState(next);
      showToast(`Added "${track.title}" to Saved Mix`);
      return;
    }
    const first = prev.playlists[0];
    if (first.tracks.some((t) => t.id === track.id)) {
      showToast(`Already in "${first.name}"`);
      return;
    }
    const nowMs = Date.now();
    const next: PersistedState = {
      ...prev,
      playlists: prev.playlists.map((pl) => pl.id === first.id ? { ...pl, updatedAtMs: nowMs, tracks: [...pl.tracks, track] } : pl),
    };
    stateRef.current = next;
    setState(next);
    showToast(`Added "${track.title}" to ${first.name}`);
  }, [nextPlaylistId, showToast]);

  const handleSelectTheme = useCallback((themeId: string) => {
    const chosen = getThemeById(themeId, stateRef.current.appearance.customThemes);
    setState((prev) => ({
      ...prev,
      themeId,
      appearance: { ...prev.appearance, customAccent: "" },
      shader: themeId === "chameleon" ? { ...prev.shader, paused: false } : { ...prev.shader, id: chosen.defaultShader, paused: false },
    }));
    showToast(`Theme: ${chosen.name}`);
  }, [showToast]);

  const cycleTheme = useCallback(() => {
    const cur = stateRef.current;
    const pool = getAllThemes(cur.appearance.customThemes);
    const next = pool[(pool.findIndex((t) => t.id === cur.themeId) + 1) % pool.length];
    setState((prev) => ({ ...prev, themeId: next.id, appearance: { ...prev.appearance, customAccent: "" } }));
    showToast(`Theme: ${next.name}`);
  }, [showToast]);

  const cycleShader = useCallback(() => {
    const cur = stateRef.current;
    const pool = getAllShaderPresets();
    const next = pool[(pool.findIndex((s) => s.id === cur.shader.id) + 1) % pool.length];
    setState((prev) => ({ ...prev, shader: { ...prev.shader, id: next.id, paused: false } }));
    showToast(`Shader: ${next.name}`);
  }, [showToast]);

  const handleToggleShaderPause = useCallback(() => setState((prev) => ({ ...prev, shader: { ...prev.shader, paused: !prev.shader.paused } })), []);
  const handleProviderChange = useCallback((next: ProviderKind | "all") => { setProviderFilter(next); if (submittedQuery) void runSearch(submittedQuery, next); }, [submittedQuery, runSearch]);
  const handleSeek = useCallback((sec: number) => audio.seek(sec), [audio]);
  const handleVolumeChange = useCallback((v: number) => { audio.setVolume(v, false); setState((prev) => ({ ...prev, volume: v, muted: false })); }, [audio]);
  const handleToggleMute = useCallback(() => {
    const cur = stateRef.current;
    const nextMuted = !cur.muted;
    const nextVolume = !nextMuted && cur.volume === 0 ? 0.5 : cur.volume;
    audio.setVolume(nextVolume, nextMuted);
    setState((prev) => ({ ...prev, volume: nextVolume, muted: nextMuted }));
  }, [audio]);
  const handleToggleShuffle = useCallback(() => {
    shufflePlayedRef.current.clear();
    shuffleHistoryRef.current = [];
    const cur = getActiveTrack();
    if (cur) shufflePlayedRef.current.add(cur.id);
    setState((prev) => ({ ...prev, shuffle: !prev.shuffle }));
  }, []);
  const handleCycleRepeat = useCallback(() => setState((prev) => ({ ...prev, repeat: prev.repeat === "off" ? "all" : prev.repeat === "all" ? "one" : "off" })), []);
  const handleToggleCurrentFavorite = useCallback(() => { if (currentTrack) handleToggleFavorite(currentTrack); }, [currentTrack, handleToggleFavorite]);
  const handleOpenStage = useCallback(() => { setStageMounted(true); setStageOpen(true); }, []);
  const handleCloseStage = useCallback(() => setStageOpen(false), []);
  const handleOpenEq = useCallback(() => setActiveNav("equalizer"), []);
  const handleOpenQueue = useCallback(() => setActiveNav("queue"), []);
  const handleSetStageBackdropMode = useCallback((mode: StageBackdropMode) => setStageBackdropMode(mode), []);
  const handleToggleStageMatchCover = useCallback(() => setStageMatchCover((v) => !v), []);
  const handleClosePalette = useCallback(() => setPaletteOpen(false), []);
  const handlePlayQueueIndex = useCallback((idx: number) => void playFromQueueIndex(idx), [playFromQueueIndex]);
  const handleToggleAutoRadio = useCallback(() => setState((prev) => ({ ...prev, accounts: { ...prev.accounts, autoRadio: !prev.accounts.autoRadio } })), []);
  const handleQuickSearchFromView = useCallback((q: string) => void runSearch(q), [runSearch]);
  const handleLinkStatsFm = useCallback((handle: string, token: string) => void loadStatsFm(handle, token, statsRange), [loadStatsFm, statsRange]);
  const handleUnlinkStatsFm = useCallback(() => {
    statsReqIdRef.current += 1; statsFetchedHandleRef.current = "";
    setStatsDashboard(null); setCachedStatsProfile(null); saveCachedStatsFmProfile("", null); setStatsError(null);
    setState((prev) => ({ ...prev, statsfmHandle: "", statsfmToken: "" }));
    showToast("Unlinked stats.fm account");
  }, [showToast]);
  const handleStatsRangeChange = useCallback((nextRange: StatsRange) => {
    setStatsRange(nextRange);
    const cur = stateRef.current;
    if (cur.statsfmHandle) void loadStatsFm(cur.statsfmHandle, cur.statsfmToken, nextRange);
  }, [loadStatsFm]);
  const handleStatsRefresh = useCallback(() => {
    const cur = stateRef.current;
    if (cur.statsfmHandle) void loadStatsFm(cur.statsfmHandle, cur.statsfmToken, statsRange);
  }, [loadStatsFm, statsRange]);
  const handleCreatePlaylist = useCallback((name: string) => {
    const id = nextPlaylistId();
    setState((prev) => ({ ...prev, playlists: [{ id, name, createdAt: new Date().toISOString(), updatedAtMs: Date.now(), tracks: [] }, ...prev.playlists] }));
    showToast(`Created playlist "${name}"`);
    return id;
  }, [nextPlaylistId, showToast]);
  const handleDeletePlaylist = useCallback((id: string) => {
    setState((prev) => ({ ...prev, playlists: prev.playlists.filter((p) => p.id !== id) }));
    showToast("Deleted playlist");
  }, [showToast]);
  const handleRemoveFromPlaylist = useCallback((playlistId: string, trackIndex: number) => {
    const nowMs = Date.now();
    setState((prev) => ({ ...prev, playlists: prev.playlists.map((pl) => pl.id === playlistId ? { ...pl, updatedAtMs: nowMs, tracks: pl.tracks.filter((_, idx) => idx !== trackIndex) } : pl) }));
  }, []);
  const handleLoadUpNextNow = useCallback(() => { const t = getActiveTrack(); if (t) void appendAutoRadioTracks(t, false); }, [appendAutoRadioTracks]);
  const handleMoveQueueItem = useCallback((from: number, to: number) => {
    const curQ = queueRef.current;
    if (from === to || from < 0 || to < 0 || from >= curQ.length || to >= curQ.length) return;
    const copy = [...curQ];
    const [item] = copy.splice(from, 1);
    copy.splice(to, 0, item);
    queueRef.current = copy; setQueue(copy);
    const remap = (idx: number) =>
      idx === from ? to : from < idx && to >= idx ? idx - 1 : from > idx && to <= idx ? idx + 1 : idx;
    const nextIdx = remap(queueIndexRef.current);
    queueIndexRef.current = nextIdx; setQueueIndex(nextIdx);
    shuffleHistoryRef.current = shuffleHistoryRef.current.map(remap);
  }, []);
  const handleRemoveQueueItem = useCallback((idx: number) => {
    const curQ = queueRef.current;
    if (idx < 0 || idx >= curQ.length) return;
    const removed = curQ[idx];
    const next = curQ.filter((_, i) => i !== idx);
    queueRef.current = next; setQueue(next);
    shuffleHistoryRef.current = shuffleHistoryRef.current
      .filter((i) => i !== idx)
      .map((i) => (i > idx ? i - 1 : i));
    if (removed) shufflePlayedRef.current.delete(removed.id);
    const curIdx = queueIndexRef.current;
    if (idx < curIdx) {
      const nextIdx = Math.max(0, curIdx - 1);
      queueIndexRef.current = nextIdx; setQueueIndex(nextIdx);
    } else if (idx === curIdx) {
      const wasPlaying = audio.isPlaying();
      playRequestIdRef.current += 1; resolvingIdRef.current = null; setResolvingId(null); setActiveQualityLabel(""); audio.stop();
      const nextIdx = next.length > 0 ? Math.min(idx, next.length - 1) : -1;
      queueIndexRef.current = nextIdx; setQueueIndex(nextIdx);
      if (wasPlaying && nextIdx >= 0) {
        void playFromQueueIndex(nextIdx, next, false, undefined, 0, { preserveShuffle: true });
      }
    }
  }, [audio, playFromQueueIndex]);
  const handleClearQueue = useCallback(() => {
    playRequestIdRef.current += 1; resolvingIdRef.current = null; setResolvingId(null); setActiveQualityLabel(""); audio.stop();
    shuffleHistoryRef.current = [];
    shufflePlayedRef.current.clear();
    queueRef.current = []; queueIndexRef.current = -1; setQueue([]); setQueueIndex(-1);
  }, [audio]);
  const handlePlayHistoryTrack = useCallback((t: Track) => {
    const curQ = queueRef.current;
    const existingIdx = curQ.findIndex((x) => x.id === t.id);
    if (existingIdx >= 0) {
      void playFromQueueIndex(existingIdx, curQ, false, undefined, 0, { preserveShuffle: true });
      return;
    }
    const insertAt = Math.max(0, Math.min(curQ.length, queueIndexRef.current + 1));
    const nextQ = [...curQ.slice(0, insertAt), t, ...curQ.slice(insertAt)];
    queueRef.current = nextQ;
    setQueue(nextQ);
    void playFromQueueIndex(insertAt, nextQ, false, undefined, 0, { preserveShuffle: true });
  }, [playFromQueueIndex]);
  const handleChangeEq = useCallback((nextEq: PersistedState["eq"]) => { applyEqToAudio(audio, nextEq); setState((prev) => ({ ...prev, eq: nextEq })); }, [audio]);
  const handleChangeShader = useCallback((nextShader: PersistedState["shader"]) => setState((prev) => ({ ...prev, shader: nextShader })), []);
  const handleChangeAppearance = useCallback((nextAppearance: AppearanceConfig) => setState((prev) => ({ ...prev, appearance: nextAppearance })), []);
  const registerStageVisualTick = useCallback((cb: ((frame: AudioAnalysisFrame) => void) | null) => { stageVisualTickRef.current = cb; if (cb !== null) wakeShaderLoopRef.current?.(); }, []);
  const getAudioFrame = useCallback(() => audio.getLatestAudioFrame(), [audio]);

  const handleSaveCustomTheme = useCallback((preset: CustomThemePreset) => {
    setState((prev) => ({
      ...prev, themeId: preset.id, shader: { ...prev.shader, id: preset.defaultShader || prev.shader.id },
      appearance: {
        ...prev.appearance,
        customAccent: "",
        customThemes: [preset, ...prev.appearance.customThemes.filter((t) => t.id !== preset.id)],
      },
    }));
    showToast(`Saved custom theme "${preset.name}"`);
  }, [showToast]);

  const handleDeleteCustomTheme = useCallback((id: string) => {
    setState((prev) => ({
      ...prev, themeId: prev.themeId === id ? "obsidian-ember" : prev.themeId,
      appearance: { ...prev.appearance, customThemes: prev.appearance.customThemes.filter((t) => t.id !== id) },
    }));
    showToast("Deleted custom theme");
  }, [showToast]);

  const handleChangeLyricsChords = useCallback((next: LyricsChordConfig) => {
    const wasEnabled = stateRef.current.lyricsChords.enabled;
    setState((prev) => ({ ...prev, lyricsChords: next }));
    if (wasEnabled !== next.enabled) showToast(next.enabled ? "Chord Mode enabled in lyrics" : "Chord Mode disabled");
  }, [showToast]);

  const handleChangePerformanceMode = useCallback((mode: PerformanceMode) => {
    setState((prev) => ({ ...prev, appearance: { ...prev.appearance, performanceMode: mode } }));
  }, []);

  const handleTrimMemoryNow = useCallback(async () => {
    purgeFrontendCaches(getActiveTrack(), true);
    await trimRuntimeMemory(false, !audio.isPlaying(), true);
    showToast("Trimmed runtime memory and cleared idle caches");
  }, [audio, purgeFrontendCaches, showToast]);

  const handleSelectChordVersion = useCallback((url: string) => {
    const track = getActiveTrack();
    if (!track) return;
    const reqId = ++chordReqIdRef.current;
    const existingVersions = chordVersionsRef.current;
    setChordLoading(true); setChordError(null);
    void fetchChordsCached(track, url)
      .then((res) => {
        if (reqId !== chordReqIdRef.current) return;
        if (res.data) {
          const merged = res.data.versions.length > 0 || existingVersions.length === 0 ? res.data : { ...res.data, versions: existingVersions };
          setChordChart(merged); setChordError(null);
          showToast(`Loaded chart: ${merged.artist || track.artist} — ${merged.title || track.title}`);
        } else setChordError(res.error);
      })
      .finally(() => { if (reqId === chordReqIdRef.current) setChordLoading(false); });
  }, [showToast]);

  const handleSearchCustomChordChart = useCallback((query: string) => {
    const track = getActiveTrack();
    if (!track) return;
    const reqId = ++chordReqIdRef.current;
    setChordLoading(true); setChordError(null);
    void fetchChordsCached(track, undefined, query.trim() || undefined, true)
      .then((res) => {
        if (reqId !== chordReqIdRef.current) return;
        setChordChart(res.data); setChordError(res.error);
        if (res.data) showToast(`Loaded chords: ${res.data.artist} — ${res.data.title}`);
      })
      .finally(() => { if (reqId === chordReqIdRef.current) setChordLoading(false); });
  }, [showToast]);

  // Global keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey) {
        const lk = e.key.toLowerCase();
        if (lk === "p") {
          if (accountModalOpen || sourcePickerOpen || stageOpen) return;
          e.preventDefault(); setPaletteOpen((v) => !v); return;
        }
        if (lk === "k") {
          if (accountModalOpen || paletteOpen || sourcePickerOpen || stageOpen) return;
          e.preventDefault(); searchInputRef.current?.focus(); searchInputRef.current?.select(); return;
        }
        if (e.shiftKey && (e.code === "Digit0" || e.key === ")" || e.key === "0")) {
          if (!PLUGINS_ENABLED) return;
          e.preventDefault();
          handleToggleUiSafeMode();
          return;
        }
      }
      const targetEl = e.target as HTMLElement | null;
      const tag = targetEl?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || tag === "IFRAME" || targetEl?.isContentEditable) {
        if (e.key === "Escape" && tag !== "IFRAME") targetEl?.blur();
        return;
      }
      if (e.key === "Escape") {
        if (accountModalOpen) setAccountModalOpen(false);
        else if (paletteOpen) setPaletteOpen(false);
        else if (sourcePickerOpen) setSourcePickerOpen(false);
        else if (stageOpen) setStageOpen(false);
        return;
      }
      if (accountModalOpen || paletteOpen || sourcePickerOpen || activeNav === "plugin-app" || e.ctrlKey || e.metaKey || e.altKey) return;

      const lower = e.key.toLowerCase();
      if (e.key === "/") { if (stageOpen) return; e.preventDefault(); searchInputRef.current?.focus(); }
      else if (e.code === "Space") {
        if (e.repeat) return;
        if (targetEl?.closest("button, a[href], summary, [role='button'], [role='tab'], [role='switch'], [role='checkbox'], [role='radio'], [role='menuitem'], [role='option']") && keyboardNavRef.current) return;
        e.preventDefault(); handleTogglePlay();
      } else if (lower === "n") handleNext();
      else if (lower === "p") handlePrev();
      else if (e.key === "ArrowRight" || e.key === "ArrowLeft" || e.key === "ArrowUp" || e.key === "ArrowDown") {
        if (targetEl?.closest("[role='slider'], [role='listbox'], [role='menu'], [role='radiogroup']")) return;
        e.preventDefault();
        if (e.key === "ArrowRight") audio.seek(audio.getCurrentTime() + 5);
        else if (e.key === "ArrowLeft") audio.seek(Math.max(0, audio.getCurrentTime() - 5));
        else {
          const rawVol = e.key === "ArrowUp" ? stateRef.current.volume + 0.05 : stateRef.current.volume - 0.05;
          const nextVol = Math.round(Math.max(0, Math.min(1, rawVol)) * 100) / 100;
          audio.setVolume(nextVol, false);
          setState((prev) => ({ ...prev, volume: nextVol, muted: false }));
        }
      } else if (lower === "m") handleToggleMute();
      else if (lower === "f") { setStageMounted(true); setStageOpen((v) => !v); }
      else if (lower === "t") cycleTheme();
      else if (lower === "v") cycleShader();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [audio, handleTogglePlay, handleNext, handlePrev, handleToggleMute, cycleTheme, cycleShader, handleToggleUiSafeMode, stageOpen, sourcePickerOpen, paletteOpen, accountModalOpen, activeNav]);

  const paletteActions = useMemo<PaletteAction[]>(() => {
    if (!paletteOpen) return [];
    const navItems: Array<[NavSection, string]> = [
      ["discover", "Go to Discover Music"], ["statsfm", "Go to stats.fm Analytics"],
      ["accounts", "Go to Sources & Linked Accounts"], ["playlists", "Go to Playlists & Importer"],
      ["queue", "Go to Up Next & Synced Lyrics"], ["equalizer", "Go to Equalizer & Audiophile DSP"],
      ["themes", "Go to Themes, Liquid Glass & Shaders"], ["settings", "Go to Settings & Chord Mode"],
    ];
    return [
      ...navItems.map(([id, label]) => ({ id: `nav-${id}`, label, category: "Navigate", run: () => setActiveNav(id) })),
      {
        id: "account-open",
        label: accountStatus.signedIn ? `Manage Cadence Account (@${accountStatus.username})` : "Sign In or Create Encrypted Cadence Account",
        category: "Account",
        hint: accountStatus.signedIn ? "Encrypted vault status, sync server & password" : "Optional · Guest Mode stays active if skipped",
        run: () => handleOpenAccount("signin"),
      },
      ...(canCloudSync(accountStatus) ? [{
        id: "account-sync-now", label: "Sync Encrypted Account Now", category: "Account",
        hint: "Push and merge latest favorites, playlists, themes & EQ", run: () => void runAccountSync(false),
      }] : []),
      ...(accountStatus.signedIn ? [{
        id: "account-sign-out", label: "Sign Out to Guest Mode", category: "Account",
        hint: "Restores your untouched local Guest library", run: () => void handleSignOutFromSettings(),
      }] : []),
      {
        id: "act-chords",
        label: stateRef.current.lyricsChords.enabled ? "Disable Chord Mode in Lyrics" : "Enable Chord Mode in Lyrics",
        category: "Lyrics", hint: "Show verified guitar, piano & ukulele chords above lyrics",
        run: () => handleChangeLyricsChords({ ...stateRef.current.lyricsChords, enabled: !stateRef.current.lyricsChords.enabled }),
      },
      { id: "act-stage", label: "Open Fullscreen Shader Stage", category: "Playback", hint: "Shortcut: F", run: handleOpenStage },
      ...[15, 30, 45, 60, 0].map((m) => ({
        id: `sleep-${m}`, label: m === 0 ? "Cancel Sleep Timer" : `Set Sleep Timer: ${m} minutes`,
        category: "Sleep", hint: m === 0 ? "Turn off timer" : "15s gentle exponential fade-out", run: () => setSleepTimerMinutes(m),
      })),
      ...[
        { rate: 0.8, pitch: false, label: "Tempo: 0.80× Slowed + Vinyl Pitch" },
        { rate: 1.0, pitch: true, label: "Tempo: 1.00× Studio Original" },
        { rate: 1.2, pitch: true, label: "Tempo: 1.20× Focus Boost" },
      ].map((t) => ({
        id: `tempo-${t.rate}`, label: t.label, category: "DSP",
        run: () => {
          const nextEq = { ...stateRef.current.eq, playbackRate: t.rate, preservesPitch: t.pitch };
          audio.setDspOptions(nextEq); setState((prev) => ({ ...prev, eq: nextEq })); showToast(t.label);
        },
      })),
      ...(["eco", "balanced", "ultra"] as const).map((mode) => ({
        id: `perf-${mode}`, label: `Render Efficiency: ${mode.toUpperCase()}`, category: "Performance",
        run: () => { setState((prev) => ({ ...prev, appearance: { ...prev.appearance, performanceMode: mode } })); showToast(`Efficiency: ${mode}`); },
      })),
      ...(["off", "subtle", "pulse", "bounce"] as const).map((bm) => ({
        id: `beat-${bm}`, label: `UI Beat Motion: ${bm.toUpperCase()}`, category: "Visuals",
        run: () => { setState((prev) => ({ ...prev, appearance: { ...prev.appearance, beatMotion: bm } })); showToast(`Beat Motion: ${bm}`); },
      })),
      ...getAllThemes(state.appearance.customThemes).map((th) => ({
        id: `theme-${th.id}`, label: `Theme: ${th.name}`, category: "Theme", hint: th.tagline,
        run: () => handleSelectTheme(th.id),
      })),
      ...getAllShaderPresets().map((sh) => ({
        id: `shader-${sh.id}`, label: `Shader: ${sh.name}`, category: "Shader", hint: sh.description,
        run: () => { setState((prev) => ({ ...prev, shader: { ...prev.shader, id: sh.id, paused: false } })); showToast(`Shader: ${sh.name}`); },
      })),
      ...(PLUGINS_ENABLED ? [
        { id: "nav-plugins", label: "Open Official Plugins & Extensions", category: "Plugins", hint: `${pluginSnap.enabledCount} enabled · Browse official catalog or import`, run: () => setActiveNav("plugins") },
        { id: "plugin-safe-mode", label: pluginSnap.safeMode ? "Exit UI Safe Mode (Restore Custom UI)" : "Enable UI Safe Mode (Disable Custom UI)", category: "Plugins", hint: "Shortcut: Ctrl+Shift+0", run: handleToggleUiSafeMode },
        ...pluginSnap.uiSkins.map((skin) => ({
          id: `plugin-skin-${skin.key}`, label: `${skin.active ? "Disable" : "Apply"} UI Skin: ${skin.name}`, category: "Plugins",
          hint: skin.pluginName, run: () => { pluginHost.setSkinActive(skin.key, !skin.active); showToast(`${skin.name} ${skin.active ? "disabled" : "applied"}`); },
        })),
        ...pluginSnap.apps.map((app) => ({
          id: `plugin-app-${app.pluginId}-${app.id}`, label: `Launch ${app.title}`, category: "Plugins",
          hint: app.subtitle || app.pluginName, run: () => handleLaunchPluginApp(app.pluginId, app.id),
        })),
        ...pluginSnap.commands
          .filter((cmd) => !pluginSnap.apps.some((a) => a.pluginId === cmd.pluginId))
          .map((cmd) => ({
            id: `plugin-cmd-${cmd.pluginId}-${cmd.id}`, label: cmd.title, category: "Plugins", hint: cmd.hint || cmd.pluginName,
            run: () => {
              if (cmd.pluginId === "cadence.local-library" && cmd.id === "rescan") {
                void pluginHost.scanLocalLibrary().then((tracks) => showToast(`Local Library: indexed ${tracks.length} tracks`)).catch((e) => showToast(e instanceof Error ? e.message : String(e)));
              } else setActiveNav("plugins");
            },
          })),
      ] : []),
      { id: "app-quit", label: "Quit Cadence", category: "App", hint: "Exit completely from system tray", run: handleGracefulQuit },
    ];
  }, [paletteOpen, accountStatus, state.appearance.customThemes, pluginSnap.enabledCount, pluginSnap.safeMode, pluginSnap.uiSkins, pluginSnap.commands, pluginSnap.apps, pluginSnap.shaderSources, handleLaunchPluginApp, handleToggleUiSafeMode, handleSelectTheme, audio, handleOpenAccount, handleSignOutFromSettings, runAccountSync, handleOpenStage, handleChangeLyricsChords, setSleepTimerMinutes, showToast, handleGracefulQuit]);

  const handleOpenPalette = useCallback(() => setPaletteOpen(true), []);
  const handleOpenThemes = useCallback(() => setActiveNav("themes"), []);
  const handleOpenAccountsNav = useCallback(() => setActiveNav("accounts"), []);
  const handleOpenPluginsNav = useCallback(() => setActiveNav("plugins"), []);
  const handlePauseAudio = useCallback(() => audio.pause(), [audio]);
  const handleOpenSheetMusic = useCallback(() => {
    setState((prev) => ({
      ...prev,
      lyricsChords: {
        ...prev.lyricsChords,
        enabled: true,
        notationMode: prev.lyricsChords.notationMode === "chords" ? "sheet" : (prev.lyricsChords.notationMode || "sheet"),
      },
    }));
    handleOpenStage();
  }, [handleOpenStage]);

  const handleInstallOfficialPlugin = useCallback((id: string, perms: string[]) => pluginHost.installOfficial(id, perms), []);
  const handleInstallPackageBytes = useCallback((bytes: Uint8Array, perms: string[]) => pluginHost.installPackageBytes(bytes, perms), []);
  const handleInstallFromFolder = useCallback((folder: string, perms: string[]) => pluginHost.installFromFolder(folder, perms), []);
  const handleUninstallPlugin = useCallback((id: string) => pluginHost.uninstall(id), []);
  const handleSetPluginEnabled = useCallback((id: string, en: boolean) => pluginHost.setEnabled(id, en), []);
  const handleUpdatePluginSettings = useCallback((id: string, s: Record<string, unknown>) => pluginHost.updateSettings(id, s), []);
  const handleUpdatePluginPerms = useCallback((id: string, perms: string[]) => pluginHost.updatePermissions(id, perms), []);
  const handleSetCatalogUrl = useCallback((u: string) => pluginHost.setCatalogUrl(u), []);
  const handleRefreshCatalog = useCallback(async () => { await pluginHost.refresh(); }, []);
  const handleScanLocalLibrary = useCallback(() => pluginHost.scanLocalLibrary(), []);
  const handlePlayLocalTracks = useCallback((tracks: Track[], idx = 0) => {
    if (tracks[idx]) void handlePlayTrack(tracks[idx], idx, tracks);
  }, [handlePlayTrack]);
  const handleToggleSkin = useCallback((key: string, on: boolean) => pluginHost.setSkinActive(key, on), []);
  const handleToggleWidget = useCallback((key: string, on: boolean) => pluginHost.setWidgetActive(key, on), []);
  const handleResetUserUiOverrides = useCallback(() => {
    pluginHost.resetUserUiOverrides();
    showToast("Custom UI overrides reset");
  }, [showToast]);
  const handlePlayYouTubeVideoAudio = useCallback((video: { videoId: string; title: string; artist: string; durationMs: number; artworkUrl: string }) => {
    const track: Track = {
      id: `yt-${video.videoId}`, title: video.title, artist: video.artist, album: "YouTube",
      durationMs: video.durationMs, artworkUrl: video.artworkUrl, provider: "youtube",
      sourceId: video.videoId, externalUrl: `https://www.youtube.com/watch?v=${video.videoId}`,
    };
    void handlePlayTrack(track, 0, [track]);
    showToast(`Playing "${video.title}" in Cadence Audio EQ`);
  }, [handlePlayTrack, showToast]);
  const handleFindAltSourceFromEq = useCallback(() => { void handleOpenSourcePicker(); }, [handleOpenSourcePicker]);

  const viewFallback = useMemo(() => (
    <div className="track-list">
      {Array.from({ length: 4 }).map((_, i) => <div key={i} className="skeleton-row" />)}
    </div>
  ), []);
  const themeKey = `${activeTheme.id}:${activeTheme.polarity}:${activeTheme.tokens.accent}:${activeTheme.tokens.bg}:${state.appearance.customAccent}`;

  const titlebarWidgetSlot = useMemo(() => (PLUGINS_ENABLED ? (
    <PluginWidgetSlot slot="titlebar" widgets={pluginSnap.widgets} safeMode={pluginSnap.safeMode}
      proxyBase={effectiveProxyBase} themeKey={themeKey} audio={audio} isPlaying={audioSnap.playing} currentTrack={currentTrack} occluded={stageOpen} />
  ) : null), [pluginSnap.widgets, pluginSnap.safeMode, effectiveProxyBase, themeKey, audio, audioSnap.playing, currentTrack, stageOpen]);

  const sidebarWidgetSlot = useMemo(() => (PLUGINS_ENABLED ? (
    <PluginWidgetSlot slot="sidebar" widgets={pluginSnap.widgets} safeMode={pluginSnap.safeMode}
      proxyBase={effectiveProxyBase} themeKey={themeKey} audio={audio} isPlaying={audioSnap.playing} currentTrack={currentTrack} occluded={stageOpen} />
  ) : null), [pluginSnap.widgets, pluginSnap.safeMode, effectiveProxyBase, themeKey, audio, audioSnap.playing, currentTrack, stageOpen]);

  const transportWidgetSlot = useMemo(() => (PLUGINS_ENABLED ? (
    <PluginWidgetSlot slot="transport" widgets={pluginSnap.widgets} safeMode={pluginSnap.safeMode}
      proxyBase={effectiveProxyBase} themeKey={themeKey} audio={audio} isPlaying={audioSnap.playing} currentTrack={currentTrack} occluded={stageOpen} />
  ) : null), [pluginSnap.widgets, pluginSnap.safeMode, effectiveProxyBase, themeKey, audio, audioSnap.playing, currentTrack, stageOpen]);

  return (
    <div ref={shellRef} className={stageOpen ? "app-shell app-shell--stage-open" : "app-shell"}>
      <div className="shader-backdrop" aria-hidden="true">
        {!shaderUnsupported && <canvas ref={shaderCanvasRef} />}
      </div>
      <div className="cadence-ui-wallpaper" aria-hidden="true" />
      {state.appearance.material !== "solid" && <div ref={pointerGlowRef} className="glass-pointer-glow" aria-hidden="true" />}

      <TitleBar
        query={searchQuery} onQueryChange={handleQueryInput} onSearchSubmit={runSearch} onClearSearch={handleClearSearch}
        providerFilter={providerFilter} onProviderChange={handleProviderChange} searchInputRef={searchInputRef}
        activeThemeName={activeTheme.name} activeShaderName={activeShaderPreset.name} shaderPaused={state.shader.paused}
        onCycleTheme={cycleTheme} onCycleShader={cycleShader} onToggleShaderPause={handleToggleShaderPause}
        onOpenPalette={handleOpenPalette} onOpenThemes={handleOpenThemes} hasPluginSearch={PLUGINS_ENABLED && pluginSnap.providers.length > 0}
        hasUiCustomizations={hasAnyUiCustomizations} uiSafeMode={pluginSnap.safeMode} onToggleUiSafeMode={handleToggleUiSafeMode}
        titlebarWidgetSlot={titlebarWidgetSlot}
      />

      <div className="workspace-body">
        <SidebarRail
          active={activeNav} onSelect={setActiveNav} queueCount={queue.length} favoritesCount={state.favorites.length}
          linkedAccountsCount={linkedAccountsCount} pluginsCount={PLUGINS_ENABLED ? pluginSnap.enabledCount : 0}
          pluginApps={PLUGINS_ENABLED ? pluginSnap.apps : EMPTY_PLUGIN_APPS}
          activePluginAppKey={PLUGINS_ENABLED && activePluginApp ? `${activePluginApp.pluginId}:${activePluginApp.appId}` : null}
          onLaunchPluginApp={handleLaunchPluginApp}
          statsfmProfile={statsDashboard?.profile ?? (cachedStatsProfile && cachedStatsProfile.handle === state.statsfmHandle ? cachedStatsProfile.profile : null)}
          statsfmCurrent={statsDashboard?.currentlyPlaying ?? null} linkedHandle={state.statsfmHandle}
          accountStatus={accountStatus} accountSyncing={accountSyncing} onOpenAccount={handleOpenAccount}
          sidebarWidgetSlot={sidebarWidgetSlot}
        />

        <main className="glass-panel main-stage">
          <div className={`scroll-region ${activeNav === "plugin-app" ? "scroll-region--plugin-app" : ""}`}>
            {activeNav === "discover" && (
              <DiscoverView
                searchQuery={submittedQuery} searchResults={searchResults} searchLoading={searchLoading} searchError={searchError}
                charts={charts} chartsLoading={chartsLoading} ytShelves={ytShelves} audiusTrending={audiusTrending} audiusLoading={audiusLoading}
                radioStations={radioStations} radioLoading={radioLoading} providerFilter={providerFilter} currentTrackId={currentTrack?.id}
                isPlaying={audioSnap.playing} favoriteIds={favoriteIds} proxyBase={proxyBase} recentSearches={state.recentSearches}
                onClearRecentSearches={handleClearRecentSearches} feedTab={discoverFeedTab} onSelectFeedTab={handleSelectFeedTab}
                onQuickSearch={runSearch} onClearSearch={handleClearSearch} onPlayTrack={handlePlayTrack} onAddToQueue={handleAddToQueue}
                onToggleFavorite={handleToggleFavorite} onAddToPlaylist={handleAddToPlaylist} onRefreshCharts={handleRefreshDiscover}
              />
            )}

            <Suspense fallback={viewFallback}>
              {activeNav === "statsfm" && (
                <StatsFmView
                  linkedHandle={state.statsfmHandle} linkedToken={state.statsfmToken} range={statsRange} dashboard={statsDashboard}
                  loading={statsLoading} error={statsError} currentTrackId={currentTrack?.id} isPlaying={audioSnap.playing}
                  favoriteIds={favoriteIds} proxyBase={proxyBase} onLinkAccount={handleLinkStatsFm} onUnlinkAccount={handleUnlinkStatsFm}
                  onRangeChange={handleStatsRangeChange} onRefresh={handleStatsRefresh} onPlayTrack={handlePlayTrack}
                  onAddToQueue={handleAddToQueue} onToggleFavorite={handleToggleFavorite} onAddToPlaylist={handleAddToPlaylist}
                  onSearchArtistOrAlbum={handleQuickSearchFromView} onToast={showToast}
                />
              )}

              {activeNav === "accounts" && (
                <AccountsView
                  accounts={state.accounts} proxyBase={proxyBase} currentTrackId={currentTrack?.id} isPlaying={audioSnap.playing}
                  favoriteIds={favoriteIds} onUpdateAccounts={handleUpdateAccounts} onImportPlaylistObject={saveImportedPlaylist}
                  onImportUrl={handleImportPlaylistUrl} onQuickSearch={handleQuickSearchFromView} onPlayTrack={handlePlayTrack}
                  onAddToQueue={handleAddToQueue} onToggleFavorite={handleToggleFavorite} onAddToPlaylist={handleAddToPlaylist} onToast={showToast}
                />
              )}

              {activeNav === "playlists" && (
                <PlaylistsView
                  favorites={state.favorites} playlists={state.playlists} currentTrackId={currentTrack?.id} isPlaying={audioSnap.playing}
                  favoriteIds={favoriteIds} onCreatePlaylist={handleCreatePlaylist} onDeletePlaylist={handleDeletePlaylist}
                  onImportPlaylistUrl={handleImportPlaylistUrl} onRemoveFromPlaylist={handleRemoveFromPlaylist} onPlayTrack={handlePlayTrack}
                  onAddToQueue={handleAddToQueue} onToggleFavorite={handleToggleFavorite} onAddToPlaylist={handleAddToPlaylist}
                />
              )}

              {activeNav === "queue" && (
                <QueueView
                  audio={audio} queue={queue} currentIndex={queueIndex} currentTrack={currentTrack} history={history}
                  autoRadio={state.accounts.autoRadio} autoRadioLoading={autoRadioLoading} lyrics={lyrics} lyricsLoading={lyricsLoading}
                  lyricsError={lyricsError} lyricsChords={state.lyricsChords} chordChart={chordChart} chordLoading={chordLoading}
                  chordError={chordError} sheetData={sheetData} sheetLoading={sheetLoading} sheetError={sheetError}
                  onToggleAutoRadio={handleToggleAutoRadio} onLoadUpNextNow={handleLoadUpNextNow}
                  onSeek={handleSeek} onPlayQueueIndex={handlePlayQueueIndex} onMoveQueueItem={handleMoveQueueItem}
                  onRemoveQueueItem={handleRemoveQueueItem} onClearQueue={handleClearQueue} onPlayHistoryTrack={handlePlayHistoryTrack}
                  onRetryLyrics={handleRetryLyrics} onChangeLyricsChords={handleChangeLyricsChords}
                  onSelectChordVersion={handleSelectChordVersion} onSearchCustomChordChart={handleSearchCustomChordChart}
                  onSelectSheetVersion={selectSheetVersion} onSearchCustomSheet={searchCustomSheet}
                  onOpenLocalScore={openLocalScore} onRetrySheet={retrySheet}
                />
              )}

              {activeNav === "equalizer" && (
                <EqualizerView
                  eq={state.eq} themeKey={themeKey} dspMode={audioSnap.dspMode} dspNote={audioSnap.dspNote}
                  activeTrackTitle={currentTrack?.title ?? ""} extraPresets={PLUGINS_ENABLED ? pluginSnap.eqPresets : EMPTY_PLUGIN_EQ_PRESETS} onChangeEq={handleChangeEq}
                  onFindAlternateSource={currentTrack ? handleFindAltSourceFromEq : undefined}
                  onOpenAccounts={handleOpenAccountsNav} onOpenPlugins={PLUGINS_ENABLED ? handleOpenPluginsNav : undefined}
                />
              )}

              {PLUGINS_ENABLED && activeNav === "plugins" && (
                <PluginsView
                  snapshot={pluginSnap}
                  onInstallOfficial={handleInstallOfficialPlugin}
                  onInstallPackageBytes={handleInstallPackageBytes}
                  onInstallFromFolder={handleInstallFromFolder}
                  onUninstall={handleUninstallPlugin}
                  onSetEnabled={handleSetPluginEnabled}
                  onUpdateSettings={handleUpdatePluginSettings}
                  onUpdatePermissions={handleUpdatePluginPerms}
                  onSetCatalogUrl={handleSetCatalogUrl}
                  onRefreshCatalog={handleRefreshCatalog}
                  onScanLocalLibrary={handleScanLocalLibrary}
                  onPlayLocalTracks={handlePlayLocalTracks}
                  onLaunchApp={handleLaunchPluginApp}
                  onToggleSkin={handleToggleSkin}
                  onToggleWidget={handleToggleWidget}
                  onToggleSafeMode={handleToggleUiSafeMode}
                  onResetUserUiOverrides={handleResetUserUiOverrides}
                />
              )}

              {PLUGINS_ENABLED && mountedPluginApps.length > 0 && (
                <PluginStagePool
                  apps={pluginSnap.apps}
                  activeAppKey={activePluginApp ? `${activePluginApp.pluginId}:${activePluginApp.appId}` : null}
                  mountedKeys={mountedPluginApps}
                  isPluginAppView={activeNav === "plugin-app"}
                  proxyBase={effectiveProxyBase}
                  themeKey={themeKey}
                  audio={audio}
                  isPlaying={audioSnap.playing}
                  currentTrack={currentTrack}
                  onPauseMusic={handlePauseAudio}
                  onPlayYouTubeVideoAudio={handlePlayYouTubeVideoAudio}
                  onToast={showToast}
                  onBackToPlugins={handleOpenPluginsNav}
                  onCloseStage={handleClosePluginStage}
                />
              )}

              {activeNav === "themes" && (
                <ThemesShadersView
                  activeThemeId={state.themeId} shader={state.shader} appearance={state.appearance} pluginRevision={pluginSnap.revision}
                  onSelectTheme={handleSelectTheme} onChangeShader={handleChangeShader} onChangeAppearance={handleChangeAppearance}
                  onSaveCustomTheme={handleSaveCustomTheme} onDeleteCustomTheme={handleDeleteCustomTheme}
                />
              )}

              {activeNav === "settings" && (
                <SettingsView
                  lyricsChords={state.lyricsChords} autoRadio={state.accounts.autoRadio} performanceMode={state.appearance.performanceMode}
                  onChangeLyricsChords={handleChangeLyricsChords} onToggleAutoRadio={handleToggleAutoRadio}
                  onChangePerformanceMode={handleChangePerformanceMode} onTrimMemoryNow={handleTrimMemoryNow}
                  onNavigate={setActiveNav} accountStatus={accountStatus} accountSyncing={accountSyncing}
                  onOpenAccount={handleOpenAccount} onSyncAccountNow={handleSyncAccountNow} onSignOutAccount={handleSignOutFromSettings}
                />
              )}
            </Suspense>
          </div>
        </main>
      </div>

      <TransportDock
        audio={audio} currentTrack={currentTrack} activeQualityLabel={activeQualityLabel}
        playing={audioSnap.playing} buffering={audioSnap.buffering || resolvingId !== null} duration={audioSnap.duration}
        volume={state.volume} muted={state.muted} shuffle={state.shuffle} repeat={state.repeat}
        isFavorite={currentTrack ? favoriteIds.has(currentTrack.id) : false} proxyBase={proxyBase}
        onTogglePlay={handleTogglePlay} onNext={handleNext} onPrev={handlePrev} onSeek={handleSeek}
        onVolumeChange={handleVolumeChange} onToggleMute={handleToggleMute} onToggleShuffle={handleToggleShuffle}
        onCycleRepeat={handleCycleRepeat} onToggleFavorite={handleToggleCurrentFavorite} onOpenSources={handleOpenSourcePicker}
        onOpenStage={handleOpenStage} onOpenSheet={handleOpenSheetMusic}
        sheetActive={state.lyricsChords.enabled && (state.lyricsChords.notationMode || "chords") !== "chords"}
        onOpenEq={handleOpenEq} onOpenQueue={handleOpenQueue}
        onCycleSleepTimer={handleCycleSleepTimer} activeNav={activeNav} suspended={stageOpen}
        transportWidgetSlot={transportWidgetSlot}
      />

      {paletteOpen && (
        <Suspense fallback={null}>
          <CommandPalette open={paletteOpen} onClose={handleClosePalette} actions={paletteActions} />
        </Suspense>
      )}

      {accountModalOpen && (
        <Suspense fallback={null}>
          <AccountModal
            open={accountModalOpen} initialTab={accountModalTab} status={accountStatus} hasGuestData={hasGuestData}
            syncing={accountSyncing} onClose={handleCloseAccount} onAuthComplete={handleAccountAuthComplete}
            onSyncComplete={applySyncResult} onStatusChange={handleAccountStatusChange}
          />
        </Suspense>
      )}

      {stageMounted && (
        <Suspense fallback={null}>
          <FullscreenStage
            audio={audio} open={stageOpen} onClose={handleCloseStage} currentTrack={currentTrack} activeQualityLabel={activeQualityLabel}
            playing={audioSnap.playing} buffering={audioSnap.buffering || resolvingId !== null} duration={audioSnap.duration}
            volume={state.volume} muted={state.muted} shuffle={state.shuffle} repeat={state.repeat}
            isFavorite={currentTrack ? favoriteIds.has(currentTrack.id) : false} proxyBase={proxyBase}
            activeThemeName={activeTheme.name} activeShaderName={activeShaderPreset.name} shaderPaused={state.shader.paused}
            stageBackdropMode={stageBackdropMode} stageMatchCover={stageMatchCover} lyrics={lyrics} lyricsLoading={lyricsLoading}
            lyricsSettled={!lyricsLoading && lyricsTrackId === (currentTrack?.id ?? null)} lyricsError={lyricsError}
            lyricsChords={state.lyricsChords} chordChart={chordChart} chordLoading={chordLoading} chordError={chordError}
            sheetData={sheetData} sheetLoading={sheetLoading} sheetError={sheetError}
            queue={queue} queueIndex={queueIndex} autoRadio={state.accounts.autoRadio}
            registerVisualTick={registerStageVisualTick} getAudioFrame={getAudioFrame}
            onTogglePlay={handleTogglePlay} onNext={handleNext} onPrev={handlePrev} onSeek={handleSeek}
            onVolumeChange={handleVolumeChange} onToggleMute={handleToggleMute} onToggleShuffle={handleToggleShuffle}
            onCycleRepeat={handleCycleRepeat} onToggleFavorite={handleToggleCurrentFavorite} onOpenSources={handleOpenSourcePicker}
            onPlayQueueIndex={handlePlayQueueIndex} onToggleAutoRadio={handleToggleAutoRadio} onCycleSleepTimer={handleCycleSleepTimer}
            onCycleTheme={cycleTheme} onCycleShader={cycleShader} onToggleShaderPause={handleToggleShaderPause}
            onSetStageBackdropMode={handleSetStageBackdropMode} onToggleStageMatchCover={handleToggleStageMatchCover}
            onRetryLyrics={handleRetryLyrics} onChangeLyricsChords={handleChangeLyricsChords}
            onSelectChordVersion={handleSelectChordVersion} onSearchCustomChordChart={handleSearchCustomChordChart}
            onSelectSheetVersion={selectSheetVersion} onSearchCustomSheet={searchCustomSheet}
            onOpenLocalScore={openLocalScore} onRetrySheet={retrySheet}
            modalOpen={paletteOpen || sourcePickerOpen || accountModalOpen}
          />
        </Suspense>
      )}

      {sourcePickerOpen && currentTrack && (
        <div role="dialog" aria-modal="true" aria-label="Switch Audio Source" className="modal-backdrop" onClick={() => setSourcePickerOpen(false)}>
          <div className="glass-panel glass-panel--solid modal-dialog source-picker-dialog" onClick={(e) => e.stopPropagation()}>
            <div className="source-picker-dialog__head">
              <div className="source-picker-dialog__copy">
                <div className="source-picker-dialog__title">Switch Audio Source</div>
                <div className="source-picker-dialog__sub">{currentTrack.title} — {currentTrack.artist}</div>
              </div>
              <button type="button" className="icon-circle icon-circle--sm" onClick={() => setSourcePickerOpen(false)} aria-label="Close source picker">
                <X size={15} />
              </button>
            </div>

            <div className="preset-pills-row">
              {getEnabledProviders(state.accounts, false).map((prov) => (
                <button
                  key={prov}
                  type="button"
                  className="pill-btn pill-btn--sm"
                  onClick={() => {
                    setSourcePickerOpen(false);
                    const resumeSec = currentTrack.provider === "radio" ? 0 : audio.getCurrentTime();
                    void playFromQueueIndex(queueIndexRef.current, undefined, true, prov, resumeSec);
                  }}
                >
                  <Radio size={12} />
                  <span>Force {providerLabel(prov)}</span>
                </button>
              ))}
            </div>

            <div className="source-picker-list">
              {altSourcesLoading ? (
                <div className="track-list" aria-label="Searching alternate sources">
                  {Array.from({ length: 4 }).map((_, i) => <div key={i} className="skeleton-row" />)}
                </div>
              ) : altSources.length === 0 ? (
                <div className="palette-empty">No alternate matches found.</div>
              ) : (
                altSources.map((cand) => (
                  <button
                    key={cand.id}
                    type="button"
                    className="track-row source-picker-row"
                    onClick={() => {
                      setSourcePickerOpen(false);
                      const curIdx = queueIndexRef.current;
                      const curQueue = queueRef.current;
                      if (curIdx < 0 || curIdx >= curQueue.length) return;
                      const replaced = curQueue.map((t, idx) => (idx === curIdx ? cand : t));
                      const resumeSec = cand.provider === "radio" ? 0 : audio.getCurrentTime();
                      void playFromQueueIndex(curIdx, replaced, true, undefined, resumeSec, { preserveShuffle: true });
                    }}
                  >
                    <div className="track-primary">
                      <div className="track-title">{cand.title}</div>
                      <div className="track-artist">{cand.artist}</div>
                    </div>
                    <span className="provider-pill">{providerLabel(cand.provider)}</span>
                    <span className="mono-num track-duration">{cand.durationMs > 0 ? formatClock(cand.durationMs, true) : "—"}</span>
                  </button>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {toast && (
        <div
          className={`toast-pill ${toast.isError ? "toast-pill--error" : ""}`}
          role={toast.isError ? "alert" : "status"}
          aria-live={toast.isError ? "assertive" : "polite"}
          onMouseEnter={() => { toastHoverRef.current = true; }}
          onMouseLeave={() => { toastHoverRef.current = false; scheduleToastDismiss(2200); }}
        >
          <span className="toast-pill__body">{toast.msg}</span>
          <button type="button" className="toast-pill__dismiss" onClick={dismissToast} aria-label="Dismiss notification">
            <X size={14} />
          </button>
        </div>
      )}
    </div>
  );
}
