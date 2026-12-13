import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Radio, X } from "lucide-react";
import {
  AccountAuthResponse,
  AccountStatus,
  AppearanceConfig,
  ChordChartData,
  CustomThemePreset,
  DEFAULT_ACCOUNT_STATUS,
  DEFAULT_PERSISTED_STATE,
  FeedShelf,
  fetchAudiusTrending,
  fetchChords,
  fetchFeaturedRadio,
  fetchLyrics,
  fetchStatsFmCharts,
  fetchStatsFmDashboard,
  fetchYouTubeHomeFeed,
  fetchYouTubeUpNext,
  findAlternateSources,
  getAccountStatus,
  getProxyBaseUrl,
  ImportedPlaylist,
  importPlaylistUrl,
  isTauriRuntime,
  LinkedAccounts,
  loadPersistedState,
  LyricsChordConfig,
  LyricsData,
  PerformanceMode,
  PersistedState,
  prefetchTrackStream,
  ProviderKind,
  quitApp,
  resolveArtworkUrl,
  resolveCorsArtworkUrl,
  resolveTrackStream,
  savePersistedState,
  searchTracks,
  signOutAccount,
  StatsFmDashboard,
  syncAccountNow,
  SyncResult,
  Track,
  trimRuntimeMemory,
} from "./api/bridge";
import { AudioAnalysisFrame, AudioEngine } from "./audio/AudioEngine";
import { closeChordPreviewAudio, setChordPreviewAudioPrefs } from "./chords/theory";
import type { AccountModalTab } from "./components/AccountModal";
import { NavSection, SidebarRail } from "./components/SidebarRail";
import { TitleBar } from "./components/TitleBar";
import { TransportDock } from "./components/TransportDock";
import { getAllShaderPresets, SHADER_PRESETS } from "./shaders/presets";
import type { ShaderEngine } from "./shaders/ShaderEngine";
import { pluginHost } from "./plugins/PluginHost";
import {
  applyAccentOverride,
  applyThemeCssVars,
  clearChameleonCache,
  extractAlbumTheme,
  getAllThemes,
  getThemeById,
  readBootSnapshot,
  saveBootSnapshot,
  ThemeWorld,
} from "./themes/themes";
import { formatClock, providerLabel } from "./utils/format";
import { DiscoverFeedTab, DiscoverView } from "./views/DiscoverView";
import type { StatsRange } from "./views/StatsFmView";
import type { PaletteAction } from "./components/CommandPalette";
import type { StageBackdropMode } from "./components/FullscreenStage";

// Code-split secondary views, account modal, stage sheet & command palette so Guest Mode startup JS stays minimal
const AccountModal = lazy(() =>
  import("./components/AccountModal").then((m) => ({ default: m.AccountModal })),
);
const CommandPalette = lazy(() =>
  import("./components/CommandPalette").then((m) => ({ default: m.CommandPalette })),
);
const FullscreenStage = lazy(() =>
  import("./components/FullscreenStage").then((m) => ({ default: m.FullscreenStage })),
);
const StatsFmView = lazy(() =>
  import("./views/StatsFmView").then((m) => ({ default: m.StatsFmView })),
);
const AccountsView = lazy(() =>
  import("./views/AccountsView").then((m) => ({ default: m.AccountsView })),
);
const PlaylistsView = lazy(() =>
  import("./views/PlaylistsView").then((m) => ({ default: m.PlaylistsView })),
);
const QueueView = lazy(() =>
  import("./views/QueueView").then((m) => ({ default: m.QueueView })),
);
const EqualizerView = lazy(() =>
  import("./views/EqualizerView").then((m) => ({ default: m.EqualizerView })),
);
const ThemesShadersView = lazy(() =>
  import("./views/ThemesShadersView").then((m) => ({ default: m.ThemesShadersView })),
);
const PluginsView = lazy(() =>
  import("./views/PluginsView").then((m) => ({ default: m.PluginsView })),
);
const PluginAppHost = lazy(() =>
  import("./components/PluginAppHost").then((m) => ({ default: m.PluginAppHost })),
);
const SettingsView = lazy(() =>
  import("./views/SettingsView").then((m) => ({ default: m.SettingsView })),
);

const DISCOVER_CACHE_KEY = "cadence.cache.discover.v1";
const STATSFM_PROFILE_CACHE_KEY = "cadence.cache.sfm.profile.v1";
const DISCOVER_FRESH_MS = 10 * 60_000;
const DISCOVER_MAX_AGE_MS = 12 * 60 * 60_000;

interface CachedStatsFmProfile {
  handle: string;
  profile: StatsFmDashboard["profile"];
}

function readCachedStatsFmProfile(): CachedStatsFmProfile | null {
  try {
    const raw = window.localStorage.getItem(STATSFM_PROFILE_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CachedStatsFmProfile>;
    if (!parsed?.handle || !parsed?.profile) return null;
    return { handle: parsed.handle, profile: parsed.profile };
  } catch {
    return null;
  }
}

function saveCachedStatsFmProfile(handle: string, profile: StatsFmDashboard["profile"] | null): void {
  try {
    if (!handle || !profile) {
      window.localStorage.removeItem(STATSFM_PROFILE_CACHE_KEY);
    } else {
      window.localStorage.setItem(STATSFM_PROFILE_CACHE_KEY, JSON.stringify({ handle, profile }));
    }
  } catch {
    // Ignore storage quota errors
  }
}

interface DiscoverCachePayload {
  ts: number;
  charts: Track[];
  ytShelves: FeedShelf[];
}

function readDiscoverCache(): DiscoverCachePayload | null {
  if (!isTauriRuntime()) return null;
  try {
    const raw = window.localStorage.getItem(DISCOVER_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<DiscoverCachePayload>;
    if (!parsed || typeof parsed.ts !== "number" || Date.now() - parsed.ts > DISCOVER_MAX_AGE_MS) {
      return null;
    }
    return {
      ts: parsed.ts,
      charts: Array.isArray(parsed.charts) ? parsed.charts : [],
      ytShelves: Array.isArray(parsed.ytShelves) ? parsed.ytShelves : [],
    };
  } catch {
    return null;
  }
}

function saveDiscoverCache(charts: Track[], ytShelves: FeedShelf[]): void {
  if (!isTauriRuntime() || (charts.length === 0 && ytShelves.length === 0)) return;
  try {
    // Keep localStorage payload tiny (< 12 KB) to minimize WebView2 Storage Service commit RAM
    const slimCharts = charts.slice(0, 12);
    const slimShelves = ytShelves.slice(0, 2).map((s) => ({
      title: s.title,
      tracks: s.tracks.slice(0, 6),
    }));
    window.localStorage.setItem(
      DISCOVER_CACHE_KEY,
      JSON.stringify({ ts: Date.now(), charts: slimCharts, ytShelves: slimShelves }),
    );
  } catch {
    // Ignore storage quota errors
  }
}

function getShaderScale(mode: AppearanceConfig["performanceMode"], stageOpen: boolean): number {
  if (mode === "eco") return stageOpen ? 0.72 : 0.45;
  if (mode === "ultra") return stageOpen ? 1.05 : 0.85;
  return stageOpen ? 0.88 : 0.54;
}

const MAX_LYRICS_CACHE = 12;
const LYRICS_MISS_TTL_MS = 15 * 60_000;
const LYRICS_NOT_FOUND_PREFIX = "LYRICS_NOT_FOUND:";
const lyricsCache = new Map<string, { ts: number; data: LyricsData | null }>();
const lyricsInFlight = new Map<string, Promise<{ data: LyricsData | null; error: string | null }>>();

function lyricsCacheKey(track: Track): string {
  const t = track.title.trim().toLowerCase();
  const a = track.artist.trim().toLowerCase();
  const d = Math.round((track.durationMs || 0) / 1000);
  return `${t}|${a}|${d}`;
}

async function fetchLyricsCached(
  track: Track,
  force = false,
): Promise<{ data: LyricsData | null; error: string | null }> {
  if (track.provider === "radio") return { data: null, error: null };
  const key = lyricsCacheKey(track);
  if (force) {
    lyricsCache.delete(key);
  } else {
    const hit = lyricsCache.get(key);
    if (hit) {
      if (hit.data !== null || Date.now() - hit.ts < LYRICS_MISS_TTL_MS) {
        lyricsCache.delete(key);
        lyricsCache.set(key, hit);
        return { data: hit.data, error: null };
      }
      lyricsCache.delete(key);
    }
    const existing = lyricsInFlight.get(key);
    if (existing) return existing;
  }

  let req: Promise<{ data: LyricsData | null; error: string | null }> | null = null;
  req = (async (): Promise<{ data: LyricsData | null; error: string | null }> => {
    try {
      const res = await fetchLyrics(
        track.title,
        track.artist,
        track.album || undefined,
        track.durationMs || undefined,
      );
      if (lyricsCache.size >= MAX_LYRICS_CACHE) {
        const oldest = lyricsCache.keys().next().value;
        if (oldest) lyricsCache.delete(oldest);
      }
      lyricsCache.set(key, { ts: Date.now(), data: res });
      return { data: res, error: null };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith(LYRICS_NOT_FOUND_PREFIX)) {
        if (lyricsCache.size >= MAX_LYRICS_CACHE) {
          const oldest = lyricsCache.keys().next().value;
          if (oldest) lyricsCache.delete(oldest);
        }
        lyricsCache.set(key, { ts: Date.now(), data: null });
        return { data: null, error: null };
      }
      // Transient network/timeout error: never poison the 15-minute cache
      return { data: null, error: msg || "Lyrics lookup timed out" };
    } finally {
      if (req && lyricsInFlight.get(key) === req) lyricsInFlight.delete(key);
    }
  })();

  lyricsInFlight.set(key, req);
  return req;
}

const MAX_CHORDS_CACHE = 10;
const CHORDS_MISS_TTL_MS = 10 * 60_000;
const chordsCache = new Map<string, { ts: number; data: ChordChartData | null; error?: string }>();
const chordsInFlight = new Map<string, Promise<{ data: ChordChartData | null; error: string | null }>>();

function chordsCacheKey(track: Track, preferredUrl?: string, queryOverride?: string): string {
  const t = track.title.trim().toLowerCase();
  const a = track.artist.trim().toLowerCase();
  const u = (preferredUrl || "").trim();
  const q = (queryOverride || "").trim().toLowerCase();
  return `${t}|${a}|${u}|${q}`;
}

async function fetchChordsCached(
  track: Track,
  preferredUrl?: string,
  queryOverride?: string,
  forceRefresh = false,
): Promise<{ data: ChordChartData | null; error: string | null }> {
  if (track.provider === "radio") return { data: null, error: null };
  const key = chordsCacheKey(track, preferredUrl, queryOverride);
  if (forceRefresh) {
    chordsCache.delete(key);
  }
  const hit = chordsCache.get(key);
  if (hit) {
    if (hit.data !== null || Date.now() - hit.ts < CHORDS_MISS_TTL_MS) {
      chordsCache.delete(key);
      chordsCache.set(key, hit);
      return { data: hit.data, error: hit.error ?? null };
    }
    chordsCache.delete(key);
  }
  const existing = chordsInFlight.get(key);
  if (existing) return existing;

  let req: Promise<{ data: ChordChartData | null; error: string | null }> | null = null;
  req = (async (): Promise<{ data: ChordChartData | null; error: string | null }> => {
    try {
      const res = await fetchChords(track.title, track.artist, preferredUrl, queryOverride);
      if (chordsCache.size >= MAX_CHORDS_CACHE) {
        const oldest = chordsCache.keys().next().value;
        if (oldest) chordsCache.delete(oldest);
      }
      chordsCache.set(key, { ts: Date.now(), data: res });
      return { data: res, error: null };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isAuthoritativeMiss =
        msg.toLowerCase().includes("no verified chord") ||
        msg.toLowerCase().includes("no chord") ||
        msg.toLowerCase().includes("empty track");
      if (isAuthoritativeMiss) {
        if (chordsCache.size >= MAX_CHORDS_CACHE) {
          const oldest = chordsCache.keys().next().value;
          if (oldest) chordsCache.delete(oldest);
        }
        chordsCache.set(key, { ts: Date.now(), data: null, error: msg });
      }
      return { data: null, error: msg };
    } finally {
      if (req && chordsInFlight.get(key) === req) chordsInFlight.delete(key);
    }
  })();

  chordsInFlight.set(key, req);
  return req;
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (val) => {
        window.clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        window.clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export default function App() {
  const audioRef = useRef<AudioEngine | null>(null);
  if (!audioRef.current) {
    audioRef.current = new AudioEngine();
  }
  const audio = audioRef.current;

  const shellRef = useRef<HTMLDivElement | null>(null);
  const pointerGlowRef = useRef<HTMLDivElement | null>(null);
  const shaderCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const shaderEngineRef = useRef<ShaderEngine | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const [state, setState] = useState<PersistedState>(() => {
    const boot = readBootSnapshot();
    return boot
      ? {
          ...DEFAULT_PERSISTED_STATE,
          themeId: boot.themeId,
          shader: boot.shader,
          appearance: boot.appearance,
        }
      : DEFAULT_PERSISTED_STATE;
  });
  const [hydrated, setHydrated] = useState(false);
  const [accountStatus, setAccountStatus] = useState<AccountStatus>(DEFAULT_ACCOUNT_STATUS);
  const [accountSyncing, setAccountSyncing] = useState(false);
  const [accountModalOpen, setAccountModalOpen] = useState(false);
  const [accountModalTab, setAccountModalTab] = useState<AccountModalTab>("signin");
  const accountStatusRef = useRef<AccountStatus>(DEFAULT_ACCOUNT_STATUS);
  accountStatusRef.current = accountStatus;
  const accountSyncInFlightRef = useRef(false);
  const lastAutoSyncMsRef = useRef(0);
  const syncDebounceTimerRef = useRef<number | null>(null);
  const lastRemoteSyncStateRef = useRef<PersistedState | null>(null);
  const [proxyBase, setProxyBase] = useState("");
  const [activeNav, setActiveNav] = useState<NavSection>("discover");
  const [discoverFeedTab, setDiscoverFeedTab] = useState<DiscoverFeedTab>("home");
  const [stageOpen, setStageOpen] = useState(false);
  const [stageMounted, setStageMounted] = useState(false);
  const [shaderReadySeq, setShaderReadySeq] = useState(0);
  const [shaderUnsupported, setShaderUnsupported] = useState(false);

  // Audio discrete playback snapshot (does NOT fire on 4Hz timeupdate ticks!)
  const [audioSnap, setAudioSnap] = useState(() => audio.getSnapshot());
  const [pluginSnap, setPluginSnap] = useState(() => pluginHost.getSnapshot());
  const [activePluginApp, setActivePluginApp] = useState<{ pluginId: string; appId: string } | null>(null);
  const [queue, setQueue] = useState<Track[]>([]);
  const [queueIndex, setQueueIndex] = useState(-1);
  const [history, setHistory] = useState<Track[]>([]);
  const [resolvingId, setResolvingId] = useState<string | null>(null);
  const [activeQualityLabel, setActiveQualityLabel] = useState("");

  // Source Switcher drawer state
  const [sourcePickerOpen, setSourcePickerOpen] = useState(false);
  const [altSources, setAltSources] = useState<Track[]>([]);
  const [altSourcesLoading, setAltSourcesLoading] = useState(false);

  // Auto-Radio, Synced Lyrics & Verified Chords state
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

  // Discover Feeds & Search (Audius & Radio load lazily only when their tab is opened!)
  const [searchQuery, setSearchQuery] = useState("");
  const [submittedQuery, setSubmittedQuery] = useState("");
  const [providerFilter, setProviderFilter] = useState<ProviderKind | "all">("all");
  const providerFilterRef = useRef<ProviderKind | "all">("all");
  providerFilterRef.current = providerFilter;
  const [searchResults, setSearchResults] = useState<Track[]>([]);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const initialDiscoverRef = useRef<DiscoverCachePayload | null | undefined>(undefined);
  if (initialDiscoverRef.current === undefined) {
    initialDiscoverRef.current = readDiscoverCache();
  }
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

  // stats.fm
  const [statsRange, setStatsRange] = useState<StatsRange>("weeks");
  const [statsDashboard, setStatsDashboard] = useState<StatsFmDashboard | null>(null);
  const [cachedStatsProfile, setCachedStatsProfile] = useState<CachedStatsFmProfile | null>(() =>
    readCachedStatsFmProfile(),
  );
  const [statsLoading, setStatsLoading] = useState(false);
  const [statsError, setStatsError] = useState<string | null>(null);
  const statsFetchedHandleRef = useRef<string>("");

  // Chameleon live theme override, Stage Backdrop Mode, Sleep Timer, Command Palette
  const [chameleonTheme, setChameleonTheme] = useState<ThemeWorld | null>(null);
  const [stageBackdropMode, setStageBackdropMode] = useState<StageBackdropMode>("album-mesh");
  const [stageMatchCover, setStageMatchCover] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [sleepEndsAt, setSleepEndsAt] = useState<number | null>(null);
  const [sleepRemainingSec, setSleepRemainingSec] = useState<number | null>(null);
  const prefetchedTrackIdRef = useRef<string | null>(null);
  const nextShuffleIdxRef = useRef<number>(-1);
  const stageVisualTickRef = useRef<((frame: AudioAnalysisFrame) => void) | null>(null);
  const wakeShaderLoopRef = useRef<(() => void) | null>(null);
  const prevStageOpenForResizeRef = useRef(false);
  const [toast, setToast] = useState<{ msg: string; isError: boolean } | null>(null);
  const toastTimer = useRef<number | null>(null);
  const toastHoverRef = useRef(false);
  const activeResolvedProviderRef = useRef<string>("");
  const midSongRecoveryRef = useRef<{ trackId: string; failedProviders: string[] }>({
    trackId: "",
    failedProviders: [],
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
  const discoverFeedTabRef = useRef<DiscoverFeedTab>(discoverFeedTab);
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
  const stageBackdropModeRef = useRef<StageBackdropMode>(stageBackdropMode);
  stageBackdropModeRef.current = stageBackdropMode;
  const perfModeRef = useRef<AppearanceConfig["performanceMode"]>(state.appearance.performanceMode);
  perfModeRef.current = state.appearance.performanceMode;
  const materialRef = useRef(state.appearance.material);
  materialRef.current = state.appearance.material;
  const beatMotionRef = useRef(state.appearance.beatMotion);
  beatMotionRef.current = state.appearance.beatMotion;
  const shaderPausedRef = useRef(state.shader.paused);
  shaderPausedRef.current = state.shader.paused;
  const keyboardNavRef = useRef(false);

  useEffect(() => {
    const onPointerDown = () => {
      keyboardNavRef.current = false;
    };
    const onNavKey = (e: KeyboardEvent) => {
      if (e.key === "Tab" || e.key.startsWith("Arrow") || e.key === "Home" || e.key === "End") {
        keyboardNavRef.current = true;
      }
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
    if (toastTimer.current) {
      window.clearTimeout(toastTimer.current);
      toastTimer.current = null;
    }
    setToast(null);
  }, []);

  const scheduleToastDismiss = useCallback((ms: number) => {
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => {
      if (!toastHoverRef.current) setToast(null);
    }, ms);
  }, []);

  const showToast = useCallback(
    (msg: string) => {
      const low = msg.toLowerCase();
      const isError =
        low.includes("no playable stream") ||
        low.includes("failed") ||
        low.includes("timed out") ||
        low.includes("error") ||
        low.includes("interrupted") ||
        low.includes("expired") ||
        low.includes("unavailable");
      setToast({ msg, isError });
      scheduleToastDismiss(isError ? 5600 : 3400);
    },
    [scheduleToastDismiss],
  );

  const nextPlaylistId = useCallback(() => {
    const seq = playlistSeqRef.current++;
    return `pl-${Date.now()}-${seq}`;
  }, []);

  const setSleepTimerMinutes = useCallback(
    (minutes: number) => {
      if (minutes <= 0) {
        setSleepEndsAt(null);
        setSleepRemainingSec(null);
        audio.setSleepFadeFactor(1.0);
        showToast("Sleep timer cancelled");
      } else {
        const target = Date.now() + minutes * 60_000;
        setSleepEndsAt(target);
        setSleepRemainingSec(minutes * 60);
        audio.setSleepFadeFactor(1.0);
        showToast(`Sleep timer set for ${minutes} min (15s gentle fade-out)`);
      }
    },
    [audio, showToast],
  );

  const handleCycleSleepTimer = useCallback(() => {
    if (sleepRemainingSec === null) setSleepTimerMinutes(15);
    else if (sleepRemainingSec <= 15 * 60) setSleepTimerMinutes(30);
    else if (sleepRemainingSec <= 30 * 60) setSleepTimerMinutes(45);
    else if (sleepRemainingSec <= 45 * 60) setSleepTimerMinutes(60);
    else setSleepTimerMinutes(0);
  }, [sleepRemainingSec, setSleepTimerMinutes]);

  const currentTrack =
    queueIndex >= 0 && queueIndex < queue.length ? queue[queueIndex] : null;

  const activeTheme = useMemo(() => {
    const useChameleon =
      state.themeId === "chameleon" ||
      (stageOpen && (stageMatchCover || stageBackdropMode === "album-mesh"));
    const base =
      useChameleon && chameleonTheme
        ? chameleonTheme
        : getThemeById(state.themeId, state.appearance.customThemes);
    return state.appearance.customAccent && !(stageOpen && (stageMatchCover || stageBackdropMode === "album-mesh"))
      ? applyAccentOverride(base, state.appearance.customAccent)
      : base;
  }, [
    state.themeId,
    stageOpen,
    stageMatchCover,
    stageBackdropMode,
    chameleonTheme,
    state.appearance.customThemes,
    state.appearance.customAccent,
    pluginSnap.enabledCount,
  ]);
  const activeThemeRef = useRef<ThemeWorld>(activeTheme);
  activeThemeRef.current = activeTheme;

  const activeShaderPreset = useMemo(() => {
    const all = getAllShaderPresets();
    return all.find((s) => s.id === state.shader.id) ?? SHADER_PRESETS[0];
  }, [state.shader.id, pluginSnap.shaderSources]);

  const favoriteIds = useMemo(
    () => new Set(state.favorites.map((t) => t.id)),
    [state.favorites],
  );

  const linkedAccountsCount = useMemo(() => {
    const a = state.accounts;
    return [
      state.statsfmHandle,
      a.soundcloudHandle,
      a.spotifyToken,
      a.youtubeCookie || a.youtubePoToken || a.invidiousInstance,
      a.audiusHandle,
      a.jamendoClientId,
      a.listenbrainzUser,
    ].filter((v) => Boolean(v && v.trim())).length;
  }, [state.statsfmHandle, state.accounts]);

  const hasGuestData = useMemo(
    () =>
      state.favorites.length > 0 ||
      state.playlists.length > 0 ||
      linkedAccountsCount > 0 ||
      state.appearance.customThemes.length > 0,
    [
      state.favorites.length,
      state.playlists.length,
      linkedAccountsCount,
      state.appearance.customThemes.length,
    ],
  );

  const applyLoadedState = useCallback(
    (next: PersistedState, fromRemote = false) => {
      const prev = stateRef.current;
      const statsChanged =
        prev.statsfmHandle !== next.statsfmHandle || prev.statsfmToken !== next.statsfmToken;
      if (fromRemote) {
        lastRemoteSyncStateRef.current = next;
      }
      searchCacheRef.current.clear();
      stateRef.current = next;
      setState(next);
      saveBootSnapshot(next.themeId, next.shader, next.appearance);
      audio.setVolume(next.volume, next.muted);
      audio.setEq(next.eq.enabled, next.eq.bands, next.eq.preampDb, next.eq.autoHeadroom);
      audio.setDspOptions({
        limiter: next.eq.limiter,
        spatialWidth: next.eq.spatialWidth,
        playbackRate: next.eq.playbackRate,
        preservesPitch: next.eq.preservesPitch,
        crossfadeSec: next.eq.crossfadeSec,
        preampDb: next.eq.preampDb,
        autoHeadroom: next.eq.autoHeadroom,
      });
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
    },
    [audio],
  );

  const applySyncResult = useCallback(
    (res: SyncResult, silent = true) => {
      accountStatusRef.current = res.status;
      setAccountStatus(res.status);
      if (res.state) {
        applyLoadedState(res.state, true);
      }
      if (!silent) {
        if (res.status.lastError) {
          showToast(`Sync issue: ${res.status.lastError}`);
        } else if (res.changed) {
          showToast(`Synced @${res.status.username} · Vault updated`);
        } else {
          showToast(`Synced @${res.status.username} · Up to date`);
        }
      }
    },
    [applyLoadedState, showToast],
  );

  const runAccountSync = useCallback(
    async (silent = true) => {
      const cur = accountStatusRef.current;
      if (!cur.signedIn || !cur.syncServerUrl || cur.needsCloudLink || accountSyncInFlightRef.current) return;
      accountSyncInFlightRef.current = true;
      setAccountSyncing(true);
      try {
        const res = await syncAccountNow();
        lastAutoSyncMsRef.current = Date.now();
        applySyncResult(res, silent);
      } catch (err) {
        if (!silent) {
          showToast(err instanceof Error ? err.message : String(err));
        }
      } finally {
        accountSyncInFlightRef.current = false;
        setAccountSyncing(false);
      }
    },
    [applySyncResult, showToast],
  );

  const handleOpenAccount = useCallback((tab: AccountModalTab = "signin") => {
    setAccountModalTab(tab);
    setAccountModalOpen(true);
  }, []);

  const handleCloseAccount = useCallback(() => setAccountModalOpen(false), []);

  const handleAccountAuthComplete = useCallback(
    (res: AccountAuthResponse, message: string) => {
      accountStatusRef.current = res.status;
      setAccountStatus(res.status);
      lastAutoSyncMsRef.current = Date.now();
      applyLoadedState(res.state, true);
      showToast(message);
    },
    [applyLoadedState, showToast],
  );

  const handleAccountStatusChange = useCallback(
    (nextStatus: AccountStatus, message?: string) => {
      accountStatusRef.current = nextStatus;
      setAccountStatus(nextStatus);
      if (message) showToast(message);
    },
    [showToast],
  );

  const handleSyncAccountNow = useCallback(() => runAccountSync(false), [runAccountSync]);

  const handleSignOutFromSettings = useCallback(async () => {
    try {
      const res = await signOutAccount();
      handleAccountAuthComplete(res, "Returned to Guest Mode");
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
      .catch(() => {
        audiusFetchedRef.current = false;
      })
      .finally(() => setAudiusLoading(false));
  }, []);

  const loadRadioFeed = useCallback((force = false) => {
    if (!force && radioFetchedRef.current) return;
    radioFetchedRef.current = true;
    setRadioLoading(true);
    fetchFeaturedRadio(16)
      .then(setRadioStations)
      .catch(() => {
        radioFetchedRef.current = false;
      })
      .finally(() => setRadioLoading(false));
  }, []);

  const handleSelectFeedTab = useCallback(
    (tab: DiscoverFeedTab) => {
      setDiscoverFeedTab(tab);
      if (tab === "audius") loadAudiusFeed();
      if (tab === "radio") loadRadioFeed();
    },
    [loadAudiusFeed, loadRadioFeed],
  );

  // Ensure active Audius/Radio tab reloads if it was purged while in Settings or tray
  useEffect(() => {
    if (activeNav !== "discover") return;
    if (discoverFeedTab === "audius" && !audiusFetchedRef.current) {
      loadAudiusFeed();
    } else if (discoverFeedTab === "radio" && !radioFetchedRef.current) {
      loadRadioFeed();
    }
  }, [activeNav, discoverFeedTab, loadAudiusFeed, loadRadioFeed]);

  const refreshDiscoverFeeds = useCallback(
    (silent = false) => {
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
    },
    [loadAudiusFeed, loadRadioFeed],
  );

  const handleRefreshDiscover = useCallback(() => {
    refreshDiscoverFeeds(false);
  }, [refreshDiscoverFeeds]);

  // 1. Hydrate persisted state & optional account status (Guest Mode = zero sync network calls)
  useEffect(() => {
    let active = true;
    let bootSyncTimer = 0;
    (async () => {
      try {
        const [saved, accStatus] = await Promise.all([loadPersistedState(), getAccountStatus()]);
        if (!active) return;
        accountStatusRef.current = accStatus;
        setAccountStatus(accStatus);
        applyLoadedState(saved, true);
        setHydrated(true);
        if (accStatus.signedIn && accStatus.syncServerUrl && !accStatus.needsCloudLink) {
          bootSyncTimer = window.setTimeout(() => {
            if (active) void runAccountSync(true);
          }, 900);
        }
      } catch {
        if (active) setHydrated(true);
      }
    })();

    const cached = initialDiscoverRef.current;
    const isFullAndFresh =
      cached !== null &&
      cached !== undefined &&
      cached.charts.length >= 12 &&
      cached.ytShelves.length >= 2 &&
      Date.now() - cached.ts < DISCOVER_FRESH_MS;
    if (!isFullAndFresh) {
      refreshDiscoverFeeds(Boolean(cached && cached.charts.length > 0));
    }

    return () => {
      active = false;
      if (bootSyncTimer !== 0) window.clearTimeout(bootSyncTimer);
    };
  }, [applyLoadedState, refreshDiscoverFeeds, runAccountSync]);

  // 1b. Defer 6-request stats.fm dashboard hydration until idle (2.5s) or immediately when stats.fm tab opens
  useEffect(() => {
    const handleKey = state.statsfmHandle ? `${state.statsfmHandle}::${state.statsfmToken}` : "";
    if (!hydrated || !handleKey) return;
    if (statsFetchedHandleRef.current === handleKey && statsDashboard) return;
    let cancelled = false;
    const runFetch = () => {
      if (cancelled || (statsFetchedHandleRef.current === handleKey && statsDashboard)) return;
      statsFetchedHandleRef.current = handleKey;
      setStatsLoading(true);
      fetchStatsFmDashboard(state.statsfmHandle, statsRange, state.statsfmToken)
        .then((dash) => {
          if (cancelled) return;
          setStatsDashboard(dash);
          setCachedStatsProfile({ handle: state.statsfmHandle, profile: dash.profile });
          saveCachedStatsFmProfile(state.statsfmHandle, dash.profile);
        })
        .catch((err) => {
          if (statsFetchedHandleRef.current === handleKey) statsFetchedHandleRef.current = "";
          if (!cancelled) setStatsError(err instanceof Error ? err.message : String(err));
        })
        .finally(() => {
          if (!cancelled) setStatsLoading(false);
        });
    };
    if (activeNav === "statsfm") {
      runFetch();
      return () => {
        cancelled = true;
      };
    }
    const id = window.setTimeout(runFetch, 2500);
    return () => {
      cancelled = true;
      window.clearTimeout(id);
    };
  }, [hydrated, state.statsfmHandle, state.statsfmToken, statsRange, activeNav, statsDashboard]);

  // 2. Debounced persistence write + boot snapshot + debounced encrypted cloud sync + flush on window close
  useEffect(() => {
    if (!hydrated) return;
    const id = window.setTimeout(() => {
      saveBootSnapshot(state.themeId, state.shader, state.appearance);
      void savePersistedState(state).then(() => {
        if (lastRemoteSyncStateRef.current === state) {
          lastRemoteSyncStateRef.current = null;
          return;
        }
        const curAcc = accountStatusRef.current;
        if (curAcc.signedIn && curAcc.syncServerUrl && !curAcc.needsCloudLink) {
          if (syncDebounceTimerRef.current !== null) {
            window.clearTimeout(syncDebounceTimerRef.current);
          }
          syncDebounceTimerRef.current = window.setTimeout(() => {
            syncDebounceTimerRef.current = null;
            void runAccountSync(true);
          }, 2500);
        }
      });
    }, 800);
    return () => window.clearTimeout(id);
  }, [state, hydrated, runAccountSync]);

  useEffect(() => {
    const handleUnload = () => {
      if (syncDebounceTimerRef.current !== null) {
        window.clearTimeout(syncDebounceTimerRef.current);
        syncDebounceTimerRef.current = null;
      }
      closeChordPreviewAudio();
      audio.stop();
      if (hydratedRef.current) {
        const cur = stateRef.current;
        saveBootSnapshot(cur.themeId, cur.shader, cur.appearance);
        void savePersistedState(cur);
      }
    };
    window.addEventListener("beforeunload", handleUnload);
    return () => window.removeEventListener("beforeunload", handleUnload);
  }, [audio]);

  // 3. Apply Theme + Liquid Glass Material CSS vars (diff-guarded; decoupled from shader runtime sliders)
  useEffect(() => {
    applyThemeCssVars(activeTheme, state.appearance, state.shader.frost);
  }, [activeTheme, state.appearance, state.shader.frost]);

  useEffect(() => {
    shaderEngineRef.current?.setColors(activeTheme.shaderColors, activeTheme.polarity);
  }, [activeTheme]);

  // Unmount FullscreenStage DOM completely after close animation completes (reclaims stage memory)
  useEffect(() => {
    if (stageOpen) {
      setStageMounted(true);
      return;
    }
    if (!stageMounted) return;
    const id = window.setTimeout(() => setStageMounted(false), 400);
    return () => window.clearTimeout(id);
  }, [stageOpen, stageMounted]);

  const purgeFrontendCaches = useCallback(
    (keepTrack: Track | null, preserveVisibleDiscover = false) => {
      searchCacheRef.current.clear();
      clearChameleonCache();
      const keepLyrKey = keepTrack ? lyricsCacheKey(keepTrack) : null;
      for (const k of Array.from(lyricsCache.keys())) {
        if (k !== keepLyrKey) lyricsCache.delete(k);
      }
      const keepChordPrefix = keepTrack
        ? `${keepTrack.title.trim().toLowerCase()}|${keepTrack.artist.trim().toLowerCase()}|`
        : null;
      for (const k of Array.from(chordsCache.keys())) {
        if (!keepChordPrefix || !k.startsWith(keepChordPrefix)) chordsCache.delete(k);
      }
      const keepAudius =
        preserveVisibleDiscover &&
        activeNavRef.current === "discover" &&
        discoverFeedTabRef.current === "audius";
      if (!keepAudius) {
        setAudiusTrending((prev) => {
          if (prev.length > 0) audiusFetchedRef.current = false;
          return [];
        });
      }
      const keepRadio =
        preserveVisibleDiscover &&
        activeNavRef.current === "discover" &&
        discoverFeedTabRef.current === "radio";
      if (!keepRadio) {
        setRadioStations((prev) => {
          if (prev.length > 0) radioFetchedRef.current = false;
          return [];
        });
      }
    },
    [],
  );

  // 4. Shared Album-Art Loader for Living Album Mesh GPU texture (64x64) + Chameleon palette
  useEffect(() => {
    const needArtTex =
      !shaderUnsupported &&
      (state.shader.id === "album-mesh" || (stageOpen && stageBackdropMode === "album-mesh"));
    const needChameleon =
      state.themeId === "chameleon" ||
      (stageOpen && (stageMatchCover || stageBackdropMode === "album-mesh"));

    if ((!needChameleon && !needArtTex) || !currentTrack?.artworkUrl) {
      if (!currentTrack?.artworkUrl || shaderUnsupported) {
        shaderEngineRef.current?.setArtworkSource(null);
      }
      if (!needChameleon || !currentTrack?.artworkUrl) {
        setChameleonTheme(null);
      }
      return;
    }

    let cancelled = false;
    (async () => {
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
      const thumbUrl = resolveArtworkUrl(currentTrack.artworkUrl, "", "thumb");
      const url = resolveCorsArtworkUrl(thumbUrl || currentTrack.artworkUrl, base);

      if (needArtTex && url && shaderEngineRef.current) {
        try {
          const img = await new Promise<HTMLImageElement>((resolve, reject) => {
            const el = new Image();
            el.crossOrigin = "anonymous";
            el.onload = () => resolve(el);
            el.onerror = () => reject(new Error("art texture load failed"));
            el.src = url;
          });
          if (!cancelled && shaderEngineRef.current) {
            const dim = 64;
            const scratch = document.createElement("canvas");
            scratch.width = dim;
            scratch.height = dim;
            const ctx = scratch.getContext("2d");
            if (ctx) {
              ctx.drawImage(img, 0, 0, dim, dim);
              shaderEngineRef.current.setArtworkSource(scratch, url);
            }
            scratch.width = 0;
            scratch.height = 0;
          }
          img.src = "";
        } catch {
          if (!cancelled) shaderEngineRef.current?.setArtworkSource(null);
        }
      }

      if (needChameleon && !cancelled) {
        const derived = await extractAlbumTheme(url, getThemeById("obsidian-ember"));
        if (!cancelled) setChameleonTheme(derived);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    shaderUnsupported,
    shaderReadySeq,
    state.themeId,
    state.shader.id,
    stageOpen,
    stageBackdropMode,
    stageMatchCover,
    currentTrack?.artworkUrl,
    proxyBase,
  ]);

  // Keep isolated chord preview synthesizer in sync with user mute & volume
  useEffect(() => {
    setChordPreviewAudioPrefs(state.volume, state.muted);
  }, [state.volume, state.muted]);

  // 5. Auto-fetch live synced lyrics with bounded LRU cache (0ms on back/replay/prefetched tracks)
  useEffect(() => {
    const reqId = ++lyricsReqIdRef.current;
    if (!currentTrack || currentTrack.provider === "radio") {
      setLyrics(null);
      setLyricsTrackId(currentTrack?.id ?? null);
      setLyricsError(null);
      setLyricsLoading(false);
      return;
    }
    const trackId = currentTrack.id;
    const cached = lyricsCache.get(lyricsCacheKey(currentTrack));
    if (cached && (cached.data !== null || Date.now() - cached.ts < LYRICS_MISS_TTL_MS)) {
      setLyrics(cached.data);
      setLyricsTrackId(trackId);
      setLyricsError(null);
      setLyricsLoading(false);
      return;
    }
    setLyrics(null);
    setLyricsTrackId(null);
    setLyricsError(null);
    setLyricsLoading(true);
    fetchLyricsCached(currentTrack)
      .then((res) => {
        if (reqId !== lyricsReqIdRef.current) return;
        setLyrics(res.data);
        setLyricsTrackId(trackId);
        setLyricsError(res.error);
      })
      .finally(() => {
        if (reqId === lyricsReqIdRef.current) setLyricsLoading(false);
      });
  }, [currentTrack]);

  const handleRetryLyrics = useCallback(() => {
    const idx = queueIndexRef.current;
    const list = queueRef.current;
    const track = idx >= 0 && idx < list.length ? list[idx] : null;
    if (!track || track.provider === "radio") return;
    const reqId = ++lyricsReqIdRef.current;
    setLyricsTrackId(null);
    setLyricsError(null);
    setLyricsLoading(true);
    fetchLyricsCached(track, true)
      .then((res) => {
        if (reqId !== lyricsReqIdRef.current) return;
        setLyrics(res.data);
        setLyricsTrackId(track.id);
        setLyricsError(res.error);
      })
      .finally(() => {
        if (reqId === lyricsReqIdRef.current) setLyricsLoading(false);
      });
  }, []);

  // 5b. Auto-fetch verified chords ONLY when Chord Mode is enabled in Settings (0 requests when off)
  useEffect(() => {
    const reqId = ++chordReqIdRef.current;
    if (!state.lyricsChords.enabled || !currentTrack || currentTrack.provider === "radio") {
      setChordChart(null);
      setChordLoading(false);
      setChordError(null);
      return;
    }
    const key = chordsCacheKey(currentTrack);
    const cached = chordsCache.get(key);
    if (cached && (cached.data !== null || Date.now() - cached.ts < CHORDS_MISS_TTL_MS)) {
      setChordChart(cached.data);
      setChordError(cached.error ?? null);
      setChordLoading(false);
      return;
    }
    setChordChart(null);
    setChordError(null);
    setChordLoading(true);
    fetchChordsCached(currentTrack)
      .then((res) => {
        if (reqId !== chordReqIdRef.current) return;
        setChordChart(res.data);
        setChordError(res.error);
      })
      .finally(() => {
        if (reqId === chordReqIdRef.current) setChordLoading(false);
      });
  }, [state.lyricsChords.enabled, currentTrack]);

  // 5c. Visibility & tray memory governor (preserves active playback caches on brief minimize)
  useEffect(() => {
    let gpuTimer = 0;
    let idlePurgeTimer = 0;
    const onVisibility = () => {
      if (document.hidden) {
        audio.setVisualsActive(false);
        closeChordPreviewAudio();
        if (hydratedRef.current) {
          const cur = stateRef.current;
          saveBootSnapshot(cur.themeId, cur.shader, cur.appearance);
          void savePersistedState(cur);
        }
        if (gpuTimer !== 0) window.clearTimeout(gpuTimer);
        if (idlePurgeTimer !== 0) window.clearTimeout(idlePurgeTimer);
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
          const activeTrack =
            queueIndexRef.current >= 0 && queueIndexRef.current < queueRef.current.length
              ? queueRef.current[queueIndexRef.current]
              : null;
          purgeFrontendCaches(activeTrack, false);
          void trimRuntimeMemory(true, true, true);
        }, 45_000);
      } else {
        if (gpuTimer !== 0) {
          window.clearTimeout(gpuTimer);
          gpuTimer = 0;
        }
        if (idlePurgeTimer !== 0) {
          window.clearTimeout(idlePurgeTimer);
          idlePurgeTimer = 0;
        }
        void trimRuntimeMemory(false, !audio.isPlaying(), false);
        audio.setVisualsActive(!shaderPausedRef.current || stageOpenRef.current);
        const curAcc = accountStatusRef.current;
        if (
          curAcc.signedIn &&
          curAcc.syncServerUrl &&
          !curAcc.needsCloudLink &&
          Date.now() - lastAutoSyncMsRef.current >= 60_000
        ) {
          void runAccountSyncRef.current(true);
        }
        if (activeNavRef.current === "discover") {
          if (discoverFeedTabRef.current === "audius" && !audiusFetchedRef.current) {
            loadAudiusFeed();
          } else if (discoverFeedTabRef.current === "radio" && !radioFetchedRef.current) {
            loadRadioFeed();
          }
        }
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      if (gpuTimer !== 0) window.clearTimeout(gpuTimer);
      if (idlePurgeTimer !== 0) window.clearTimeout(idlePurgeTimer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [audio, purgeFrontendCaches, loadAudiusFeed, loadRadioFeed, runAccountSync]);

  const showToastRef = useRef(showToast);
  showToastRef.current = showToast;
  const runAccountSyncRef = useRef(runAccountSync);
  runAccountSyncRef.current = runAccountSync;

  // 5d. Official Plugin Host bootstrap, DSP filter sync, shader sync & Windows Embed WASAPI FFT tap
  useEffect(() => {
    const unsub = pluginHost.subscribe(() => {
      const snap = pluginHost.getSnapshot();
      setPluginSnap(snap);
      searchCacheRef.current.clear();
    });
    void pluginHost.refresh();
    return () => {
      unsub();
      pluginHost.dispose();
    };
  }, []);

  const resolvedPluginApp = useMemo(() => {
    if (!activePluginApp) return null;
    return (
      pluginSnap.apps.find(
        (a) => a.pluginId === activePluginApp.pluginId && a.id === activePluginApp.appId,
      ) ?? null
    );
  }, [activePluginApp, pluginSnap.apps]);

  useEffect(() => {
    if (activeNav === "plugin-app" && !resolvedPluginApp) {
      setActiveNav("plugins");
      setActivePluginApp(null);
    }
  }, [activeNav, resolvedPluginApp]);

  const handleLaunchPluginApp = useCallback(
    (pluginId: string, appId: string) => {
      setActivePluginApp({ pluginId, appId });
      setActiveNav("plugin-app");
      if (!proxyBase && isTauriRuntime()) {
        void pluginHost
          .ensureProxyBase()
          .then((base) => {
            if (base) setProxyBase(base);
          })
          .catch(() => {});
      }
    },
    [proxyBase],
  );

  useEffect(() => {
    audio.setPluginDspChain(pluginSnap.dspFilters);
    shaderEngineRef.current?.syncPluginShaders(pluginSnap.shaderSources);
  }, [audio, pluginSnap.dspFilters, pluginSnap.shaderSources, shaderReadySeq]);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    const wantEmbedFft =
      audioSnap.dspMode === "embed-unavailable" &&
      audioSnap.playing &&
      (!state.shader.paused || stageOpen);
    void invoke("set_embed_fft_active", { active: wantEmbedFft }).catch(() => {});
    if (!wantEmbedFft) return;
    let active = true;
    let unlisten: (() => void) | undefined;
    void listen<number[]>("cadence://embed-fft", (ev) => {
      if (active && Array.isArray(ev.payload)) {
        audio.feedExternalFft(ev.payload);
      }
    }).then((fn) => {
      if (active) unlisten = fn;
      else fn();
    });
    return () => {
      active = false;
      unlisten?.();
      void invoke("set_embed_fft_active", { active: false }).catch(() => {});
    };
  }, [audio, audioSnap.dspMode, audioSnap.playing, state.shader.paused, stageOpen]);

  // 6. Hardware WebGL2 Shader Scheduler + Unified Stage 60fps Ticker (canvas stays mounted on pause)
  useEffect(() => {
    const canvas = shaderCanvasRef.current;
    if (!canvas) return;
    let disposed = false;
    let cleanupInner: (() => void) | null = null;

    void import("./shaders/ShaderEngine").then(({ ShaderEngine: ShaderEngineCtor }) => {
      if (disposed || !shaderCanvasRef.current) return;
      let contextFailed = false;
      const engine = new ShaderEngineCtor(canvas, () => {
        contextFailed = true;
      });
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
      let rafId = 0;
      let timerId = 0;
      let windowFocused = typeof document.hasFocus === "function" ? document.hasFocus() : true;
      let lastDrawTime = performance.now();
      let lastInteractionMs = lastDrawTime;
      let ptrX = 0.5;
      let ptrY = 0.2;
      let viewW = window.innerWidth;
      let viewH = window.innerHeight;
      let ptrDirty = false;
      let smoothBeat = 0;
      let smoothBass = 0;
      let lastBeatStr = "0";
      let lastBassStr = "0";
      let slowDrawStreak = 0;
      let fastDrawStreak = 0;
      let frameDeltaEmaMs = 16.7;
      let throttled30 = false;
      let throttled30AtMs = 0;
      let probing60 = false;
      let lastScheduledUncapped = false;
      let lastNullRowQueryMs = 0;
      let lastNullNavQueryMs = 0;

      let playCapEl: HTMLElement | null = null;
      let dockArtEl: HTMLElement | null = null;
      let dockEl: HTMLElement | null = null;
      let badgeEl: HTMLElement | null = null;
      let sidebarEl: HTMLElement | null = null;
      let mainStageEl: HTMLElement | null = null;
      let activeNavEl: HTMLElement | null = null;
      let activeRowEl: HTMLElement | null = null;

      const refreshBeatTargets = (nowMs: number) => {
        const root = shellRef.current;
        if (!root) return;
        if (!playCapEl || !playCapEl.isConnected) playCapEl = root.querySelector(".play-capsule");
        if (!dockArtEl || !dockArtEl.isConnected) dockArtEl = root.querySelector(".dock-art-btn");
        if (!dockEl || !dockEl.isConnected) dockEl = root.querySelector(":scope > .transport-dock");
        if (!badgeEl || !badgeEl.isConnected) badgeEl = root.querySelector(".brand-mark__badge");
        if (!sidebarEl || !sidebarEl.isConnected) sidebarEl = root.querySelector(".sidebar-rail");
        if (!mainStageEl || !mainStageEl.isConnected) mainStageEl = root.querySelector(".main-stage");
        if (!activeNavEl || !activeNavEl.isConnected || !activeNavEl.classList.contains("nav-item--active")) {
          if (activeNavEl && activeNavEl.isConnected) activeNavEl.style.removeProperty("--beat");
          activeNavEl = null;
          if (nowMs - lastNullNavQueryMs >= 400) {
            lastNullNavQueryMs = nowMs;
            activeNavEl = root.querySelector(".nav-item--active");
          }
        }
        if (!activeRowEl || !activeRowEl.isConnected || !activeRowEl.classList.contains("track-row--active")) {
          if (activeRowEl && activeRowEl.isConnected) activeRowEl.style.removeProperty("--beat");
          activeRowEl = null;
          // Throttle absent-row lookups to 2.5 Hz so non-list views (Equalizer, Settings, Themes, Plugins) run 0 DOM walks/frame
          if (nowMs - lastNullRowQueryMs >= 400) {
            lastNullRowQueryMs = nowMs;
            activeRowEl = root.querySelector(".track-row--active");
          }
        }
      };

      const writeBeatTargets = (nowMs: number, beatVal: string, bassVal: string, includeBounce: boolean) => {
        refreshBeatTargets(nowMs);
        if (beatVal !== lastBeatStr) {
          playCapEl?.style.setProperty("--beat", beatVal);
          dockArtEl?.style.setProperty("--beat", beatVal);
          dockEl?.style.setProperty("--beat", beatVal);
          activeNavEl?.style.setProperty("--beat", beatVal);
          activeRowEl?.style.setProperty("--beat", beatVal);
          if (includeBounce) {
            sidebarEl?.style.setProperty("--beat", beatVal);
            mainStageEl?.style.setProperty("--beat", beatVal);
          } else {
            sidebarEl?.style.removeProperty("--beat");
            mainStageEl?.style.removeProperty("--beat");
          }
          lastBeatStr = beatVal;
        }
        if (bassVal !== lastBassStr) {
          badgeEl?.style.setProperty("--bass", bassVal);
          lastBassStr = bassVal;
        }
      };

      const resetBeatVars = () => {
        smoothBeat = 0;
        smoothBass = 0;
        if (lastBeatStr !== "0") {
          playCapEl?.style.setProperty("--beat", "0");
          dockArtEl?.style.setProperty("--beat", "0");
          dockEl?.style.setProperty("--beat", "0");
          activeNavEl?.style.setProperty("--beat", "0");
          activeRowEl?.style.setProperty("--beat", "0");
          sidebarEl?.style.setProperty("--beat", "0");
          mainStageEl?.style.setProperty("--beat", "0");
          lastBeatStr = "0";
        }
        if (lastBassStr !== "0") {
          badgeEl?.style.setProperty("--bass", "0");
          lastBassStr = "0";
        }
      };

      const clearScheduled = () => {
        if (rafId !== 0) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        }
        if (timerId !== 0) {
          window.clearTimeout(timerId);
          timerId = 0;
        }
      };

      const scheduleRaf = () => {
        timerId = 0;
        if (rafId === 0 && !document.hidden) {
          rafId = requestAnimationFrame(frameLoop);
        }
      };

      const stageTickActive = () =>
        stageOpenRef.current && stageVisualTickRef.current !== null;

      const scheduleNext = (now: number) => {
        if (document.hidden) {
          if (!audio.isPlaying()) resetBeatVars();
          return;
        }

        // Fullscreen Stage karaoke sweep, smooth scrub & hairline spectrum stay 60fps even if shader motion is paused
        if (stageTickActive()) {
          lastScheduledUncapped = true;
          rafId = requestAnimationFrame(frameLoop);
          return;
        }

        if (engine.isStaticIdle(mediaReduce.matches)) {
          lastScheduledUncapped = false;
          if (!audio.isPlaying()) resetBeatVars();
          return;
        }

        const playing = audio.isPlaying();
        const transitioning = engine.isTransitioning();

        if (!windowFocused) {
          lastScheduledUncapped = false;
          if (!playing && !transitioning) {
            resetBeatVars();
            return;
          }
          timerId = window.setTimeout(scheduleRaf, 250);
          return;
        }

        const mode = perfModeRef.current;
        const idleAge = now - lastInteractionMs;
        const stageActive = stageOpenRef.current;
        const inThemesPreview = activeNavRef.current === "themes";

        if (playing || transitioning || inThemesPreview || idleAge < 850 || mode === "ultra") {
          // Periodically probe uncapped 60fps after 8s in 30fps throttle so transient stalls never permanently lock 30fps
          if (throttled30 && !probing60 && playing && mode !== "eco" && now - throttled30AtMs >= 8000) {
            probing60 = true;
            fastDrawStreak = 0;
            slowDrawStreak = 0;
            frameDeltaEmaMs = 16.7;
          }
          const cap30 =
            (mode === "eco" && !stageActive && !transitioning && idleAge >= 850) ||
            (throttled30 && !probing60 && !transitioning);
          if (cap30) {
            lastScheduledUncapped = false;
            timerId = window.setTimeout(scheduleRaf, 33);
          } else {
            lastScheduledUncapped = true;
            rafId = requestAnimationFrame(frameLoop);
          }
        } else if (mode === "balanced") {
          lastScheduledUncapped = false;
          // Maintain smooth gentle ambient motion while focused & unpaused in Balanced mode
          if (idleAge < 2600) {
            timerId = window.setTimeout(scheduleRaf, 33);
          } else {
            resetBeatVars();
            timerId = window.setTimeout(scheduleRaf, stageActive ? 42 : 50);
          }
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
        if (timerId !== 0) {
          window.clearTimeout(timerId);
          timerId = 0;
        }
        if (rafId === 0) {
          lastDrawTime = performance.now();
          rafId = requestAnimationFrame(frameLoop);
        }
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
          const gx = (ptrX * viewW - 260).toFixed(1);
          const gy = (ptrY * viewH - 260).toFixed(1);
          pointerGlowRef.current.style.transform = `translate3d(${gx}px, ${gy}px, 0)`;
          ptrDirty = false;
        }

        const audioFrame = audio.sampleAudioFrame(rawDt);
        const mode = perfModeRef.current;
        const idleAge = now - lastInteractionMs;
        const inThemesPreview = activeNavRef.current === "themes";
        let dtScale = 1.0;
        if (
          !audio.isPlaying() &&
          !stageOpenRef.current &&
          !inThemesPreview &&
          !engine.isTransitioning() &&
          mode !== "ultra" &&
          idleAge > 850
        ) {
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
              if (++slowDrawStreak >= 18) {
                throttled30 = true;
                throttled30AtMs = now;
                probing60 = false;
                slowDrawStreak = 0;
              }
            } else if ((throttled30 || probing60) && frameDeltaEmaMs < 19.5) {
              slowDrawStreak = 0;
              if (++fastDrawStreak >= 90) {
                throttled30 = false;
                probing60 = false;
                fastDrawStreak = 0;
              }
            } else {
              slowDrawStreak = 0;
            }
          }
        }
        if (stageOpenRef.current && stageVisualTickRef.current) {
          stageVisualTickRef.current(audioFrame);
        }

        const bm = beatMotionRef.current;
        if (
          !stageOpenRef.current &&
          !shaderPausedRef.current &&
          bm !== "off" &&
          !mediaReduce.matches &&
          audioFrame.fftActive
        ) {
          const mult = bm === "subtle" ? 0.45 : bm === "bounce" ? 1.55 : 1.0;
          const targetBeat = Math.min(1, (audioFrame.beatPulse * 0.8 + audioFrame.bass * 0.45) * mult);
          const targetBass = Math.min(1, audioFrame.bass * mult);
          const attack = targetBeat > smoothBeat ? 0.55 : 0.16;
          smoothBeat += (targetBeat - smoothBeat) * attack;
          smoothBass += (targetBass - smoothBass) * 0.28;
          writeBeatTargets(now, smoothBeat.toFixed(2), smoothBass.toFixed(2), bm === "bounce");
        } else {
          resetBeatVars();
        }

        scheduleNext(now);
      };

      // Register setOnDirty & setOnContextRestored BEFORE setActiveShader so initial async GLSL import and GPU restores always recover
      engine.setOnDirty(() => {
        lastInteractionMs = performance.now();
        wakeLoop();
      });
      engine.setOnContextRestored(() => {
        if (!disposed) {
          setShaderReadySeq((s) => s + 1);
          wakeLoop();
        }
      });

      const curShader = stateRef.current.shader;
      const curTheme = activeThemeRef.current;
      engine.setActiveShader(
        stageOpenRef.current && stageBackdropModeRef.current === "album-mesh"
          ? "album-mesh"
          : curShader.id,
      );
      engine.setConfig({
        reactivity: curShader.reactivity,
        speed: curShader.speed,
        calm: stageOpenRef.current ? 0.14 : curShader.calm,
        paused: curShader.paused,
      });
      engine.setColors(curTheme.shaderColors, curTheme.polarity);

      const handleResize = () => {
        viewW = window.innerWidth;
        viewH = window.innerHeight;
        const scale = getShaderScale(perfModeRef.current, stageOpenRef.current);
        engine.resize(viewW, viewH, scale);
        markInteraction();
      };
      handleResize();
      window.addEventListener("resize", handleResize);

      const handlePointer = (e: PointerEvent) => {
        ptrX = e.clientX / Math.max(viewW, 1);
        ptrY = e.clientY / Math.max(viewH, 1);
        ptrDirty = true;
        engine.setPointer(ptrX, ptrY);
        if (engine.isStaticIdle(mediaReduce.matches) && materialRef.current === "solid" && !stageTickActive()) {
          return;
        }
        markInteraction();
      };
      window.addEventListener("pointermove", handlePointer, { passive: true });
      window.addEventListener("pointerdown", markInteraction, { passive: true });
      window.addEventListener("wheel", markInteraction, { passive: true });
      window.addEventListener("keydown", markInteraction, { passive: true });

      const handleFocus = () => {
        windowFocused = true;
        markInteraction();
        const curAcc = accountStatusRef.current;
        if (
          curAcc.signedIn &&
          curAcc.syncServerUrl &&
          !curAcc.needsCloudLink &&
          Date.now() - lastAutoSyncMsRef.current >= 60_000
        ) {
          void runAccountSyncRef.current(true);
        }
      };
      const handleBlur = () => {
        windowFocused = false;
        if (!audio.isPlaying() && !engine.isTransitioning() && !stageTickActive()) {
          clearScheduled();
          resetBeatVars();
        }
      };
      window.addEventListener("focus", handleFocus);
      window.addEventListener("blur", handleBlur);

      const handleVisibilityShader = () => {
        if (document.hidden) {
          clearScheduled();
          if (!audio.isPlaying()) resetBeatVars();
        } else {
          if (engine.resumeBackbuffer()) {
            engine.render(0, audio.sampleAudioFrame(0), mediaReduce.matches);
          }
          markInteraction();
        }
      };
      document.addEventListener("visibilitychange", handleVisibilityShader);

      const handleReduceMotionChange = () => {
        if (mediaReduce.matches) resetBeatVars();
        wakeLoop();
      };
      mediaReduce.addEventListener("change", handleReduceMotionChange);

      const unsubAudioWake = audio.subscribe(() => {
        if (audio.isPlaying()) markInteraction();
        else if (!windowFocused || document.hidden) resetBeatVars();
      });

      audio.setVisualsActive(!document.hidden && (!curShader.paused || stageOpenRef.current));
      setShaderReadySeq((s) => s + 1);
      wakeLoop();

      cleanupInner = () => {
        if (wakeShaderLoopRef.current === wakeLoop) wakeShaderLoopRef.current = null;
        clearScheduled();
        resetBeatVars();
        unsubAudioWake();
        engine.setOnDirty(undefined);
        engine.setOnContextRestored(undefined);
        mediaReduce.removeEventListener("change", handleReduceMotionChange);
        document.removeEventListener("visibilitychange", handleVisibilityShader);
        window.removeEventListener("focus", handleFocus);
        window.removeEventListener("blur", handleBlur);
        window.removeEventListener("resize", handleResize);
        window.removeEventListener("pointermove", handlePointer);
        window.removeEventListener("pointerdown", markInteraction);
        window.removeEventListener("wheel", markInteraction);
        window.removeEventListener("keydown", markInteraction);
        engine.dispose();
        if (shaderEngineRef.current === engine) shaderEngineRef.current = null;
      };
    });

    return () => {
      disposed = true;
      cleanupInner?.();
      cleanupInner = null;
    };
  }, [audio]);

  // 6a. Fallback 60fps Stage visual ticker ONLY when WebGL2 is unavailable
  useEffect(() => {
    if (!shaderUnsupported || !stageOpen || !audioSnap.playing) return;
    let raf = 0;
    let last = performance.now();
    const tick = (now: number) => {
      raf = 0;
      if (document.hidden) return;
      const dt = Math.max(0.001, (now - last) / 1000);
      last = now;
      if (stageVisualTickRef.current) {
        stageVisualTickRef.current(audio.sampleAudioFrame(dt));
      }
      raf = requestAnimationFrame(tick);
    };
    const onVis = () => {
      if (document.hidden) {
        if (raf !== 0) {
          cancelAnimationFrame(raf);
          raf = 0;
        }
      } else if (raf === 0) {
        last = performance.now();
        raf = requestAnimationFrame(tick);
      }
    };
    document.addEventListener("visibilitychange", onVis);
    raf = requestAnimationFrame(tick);
    return () => {
      document.removeEventListener("visibilitychange", onVis);
      if (raf !== 0) cancelAnimationFrame(raf);
    };
  }, [audio, shaderUnsupported, stageOpen, audioSnap.playing]);

  // 6b. Wake shader loop immediately on entering Themes preview or opening Stage
  useEffect(() => {
    if (activeNav === "themes" || stageOpen) {
      wakeShaderLoopRef.current?.();
    }
  }, [activeNav, stageOpen]);

  useEffect(() => {
    const engine = shaderEngineRef.current;
    audio.setVisualsActive(!document.hidden && (!state.shader.paused || stageOpen));
    if (!engine) return;
    const effectiveShaderId =
      stageOpen && stageBackdropMode === "album-mesh" ? "album-mesh" : state.shader.id;
    engine.setActiveShader(effectiveShaderId);
    engine.setConfig({
      reactivity: state.shader.reactivity,
      speed: state.shader.speed,
      calm: stageOpen ? 0.14 : state.shader.calm,
      paused: state.shader.paused,
    });

    const targetScale = getShaderScale(state.appearance.performanceMode, stageOpen);
    const stageToggled = prevStageOpenForResizeRef.current !== stageOpen;
    prevStageOpenForResizeRef.current = stageOpen;
    if (stageToggled) {
      const id = window.setTimeout(() => {
        engine.resize(window.innerWidth, window.innerHeight, targetScale);
      }, 340);
      return () => window.clearTimeout(id);
    }
    engine.resize(window.innerWidth, window.innerHeight, targetScale);
  }, [audio, shaderReadySeq, state.shader, state.appearance.performanceMode, stageOpen, stageBackdropMode]);

  // 7. Subscribe to discrete AudioEngine state changes (NOT timeupdate ticks)
  useEffect(() => {
    return audio.subscribe(() => setAudioSnap(audio.getSnapshot()));
  }, [audio]);

  // 7b. Shuffle-Aware Gapless Next-Track Pre-Resolution + Lyrics Warmup (at >=70% or <=20s left)
  useEffect(() => {
    prefetchedTrackIdRef.current = null;
    nextShuffleIdxRef.current = -1;
    if (queueIndex < 0 || queue.length === 0 || state.repeat === "one") return;

    let nextIdx = -1;
    if (state.shuffle && queue.length > 1) {
      let pick = Math.floor(Math.random() * queue.length);
      if (pick === queueIndex) pick = (queueIndex + 1) % queue.length;
      nextShuffleIdxRef.current = pick;
      nextIdx = pick;
    } else if (queueIndex + 1 < queue.length) {
      nextIdx = queueIndex + 1;
    } else if (state.repeat === "all" && queue.length > 1) {
      nextIdx = 0;
    }
    if (nextIdx < 0) return;

    const nextTrack = queue[nextIdx];
    if (!nextTrack || nextTrack.provider === "radio" || nextTrack.id === currentTrack?.id) return;
    const unsub = audio.subscribeTime(() => {
      if (prefetchedTrackIdRef.current === nextTrack.id) {
        unsub();
        return;
      }
      const snap = audio.getSnapshot();
      if (!snap.playing || snap.duration <= 20) return;
      const rem = snap.duration - snap.currentTime;
      if (snap.currentTime / snap.duration >= 0.7 || rem <= 20) {
        prefetchedTrackIdRef.current = nextTrack.id;
        unsub();
        void prefetchTrackStream(nextTrack);
        void fetchLyricsCached(nextTrack);
        if (stateRef.current.lyricsChords.enabled) {
          void fetchChordsCached(nextTrack);
        }
      }
    });
    return unsub;
  }, [audio, queue, queueIndex, state.repeat, state.shuffle, currentTrack?.id]);

  // 7c. Sleep Timer countdown with 15-second exponential audio fade-out (0 timers when inactive)
  useEffect(() => {
    if (sleepEndsAt === null) return;
    const tick = () => {
      const remSec = Math.max(0, Math.ceil((sleepEndsAt - Date.now()) / 1000));
      setSleepRemainingSec(remSec);
      if (remSec <= 15 && remSec > 0) {
        audio.setSleepFadeFactor(Math.pow(remSec / 15, 1.6));
      } else if (remSec === 0) {
        playRequestIdRef.current += 1;
        resolvingIdRef.current = null;
        setResolvingId(null);
        audio.pause();
        audio.setSleepFadeFactor(1.0);
        setSleepEndsAt(null);
        setSleepRemainingSec(null);
        showToast("Sleep timer finished — playback paused");
      }
    };
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [sleepEndsAt, audio, showToast]);

  // 8. Play a specific index with automatic client-side multi-provider failover
  const playFromQueueIndex = useCallback(
    async (
      index: number,
      listOverride?: Track[],
      forceRefresh = false,
      preferredProvider?: string,
      resumeAtSec = 0,
    ) => {
      const list = listOverride ?? queueRef.current;
      if (index < 0 || index >= list.length) return;
      const target = list[index];
      const reqId = ++playRequestIdRef.current;
      // Reset failed-provider list on any fresh user play (including replaying a track that failed earlier)
      if (resumeAtSec <= 0) {
        midSongRecoveryRef.current = { trackId: target.id, failedProviders: [] };
      }

      const prevTrack =
        queueIndexRef.current >= 0 && queueIndexRef.current < queueRef.current.length
          ? queueRef.current[queueIndexRef.current]
          : null;
      if (prevTrack && prevTrack.id !== target.id) {
        setHistory((prev) =>
          [prevTrack, ...prev.filter((t) => t.id !== prevTrack.id)].slice(0, 40),
        );
      }

      if (listOverride) {
        queueRef.current = listOverride;
        setQueue(listOverride);
      }
      queueIndexRef.current = index;
      setQueueIndex(index);
      resolvingIdRef.current = target.id;
      resolvingStartedAtRef.current = Date.now();
      setResolvingId(target.id);
      setActiveQualityLabel("");
      audio.abortActiveLoad(true);

      const artUrl = resolveArtworkUrl(target.artworkUrl, "", "thumb");
      audio.setMetadata({
        title: target.title,
        artist: target.artist,
        album: target.album,
        artwork: artUrl,
      });

      const disabled = new Set(
        stateRef.current.accounts.disabledProviders.map((d) => d.toLowerCase()),
      );
      const hasJamendoKey = stateRef.current.accounts.jamendoClientId.trim().length > 0;
      const fallbackOrder = (
        stateRef.current.accounts.providerOrder.length
          ? stateRef.current.accounts.providerOrder
          : ["youtube", "soundcloud", "jiosaavn", "audius", "archive"]
      ).filter((p) => {
        const low = p.toLowerCase();
        if (disabled.has(low)) return false;
        if (low === "jamendo" && !hasJamendoKey) return false;
        return true;
      });
      if (!disabled.has("youtube") && !fallbackOrder.some((p) => p.toLowerCase() === "youtube_embed")) {
        fallbackOrder.push("youtube_embed");
      }

      const tryStream = async (
        prov: string | undefined,
        refresh: boolean,
      ): Promise<{ ok: true } | { ok: false; stage: "resolve" | "play"; resolvedProvider?: string; error: string }> => {
        let stream;
        try {
          stream = await withTimeout(
            target.provider === "plugin"
              ? pluginHost.resolvePluginTrackStream(target)
              : resolveTrackStream(target, refresh, prov),
            95_000,
            "Stream resolution timed out after 95s",
          );
        } catch (err) {
          return {
            ok: false,
            stage: "resolve",
            error: err instanceof Error ? err.message : String(err),
          };
        }
        if (reqId !== playRequestIdRef.current) return { ok: true };
        activeResolvedProviderRef.current = stream.resolvedProvider.toLowerCase();
        setActiveQualityLabel(stream.qualityLabel || providerLabel(stream.resolvedProvider));
        try {
          await audio.playStream(stream.proxyUrl, stream.isHls, resumeAtSec, Boolean(stream.isEmbed));
          return { ok: true };
        } catch (err) {
          return {
            ok: false,
            stage: "play",
            resolvedProvider: stream.resolvedProvider,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      };

      const first = await tryStream(preferredProvider, forceRefresh);
      if (reqId !== playRequestIdRef.current) return;
      if (first.ok) {
        if (resolvingIdRef.current === target.id) {
          resolvingIdRef.current = null;
          resolvingStartedAtRef.current = 0;
        }
        setResolvingId((prev) => (prev === target.id ? null : prev));
        return;
      }

      let lastErr = first.error;
      // If playback failed (e.g. expired CDN / decode error), fail over across remaining enabled providers
      if (!preferredProvider && target.provider !== "radio" && first.stage === "play") {
        const failedProv = first.resolvedProvider?.toLowerCase();
        for (const prov of fallbackOrder) {
          if (reqId !== playRequestIdRef.current) return;
          if (prov.toLowerCase() === failedProv) continue;
          const retry = await tryStream(prov, true);
          if (reqId !== playRequestIdRef.current) return;
          if (retry.ok) {
            if (resolvingIdRef.current === target.id) {
              resolvingIdRef.current = null;
              resolvingStartedAtRef.current = 0;
            }
            setResolvingId((prev) => (prev === target.id ? null : prev));
            return;
          }
          if (retry.error) {
            lastErr = retry.error;
          }
        }
      }

      if (reqId !== playRequestIdRef.current) return;
      audio.stop();
      setActiveQualityLabel("");
      if (resolvingIdRef.current === target.id) {
        resolvingIdRef.current = null;
        resolvingStartedAtRef.current = 0;
      }
      setResolvingId((prev) => (prev === target.id ? null : prev));
      showToast(lastErr);
    },
    [audio, showToast],
  );

  const handlePlayTrack = useCallback(
    (track: Track, index: number, list: Track[]) => {
      void playFromQueueIndex(index, list.length ? list : [track]);
    },
    [playFromQueueIndex],
  );

  const handleAddToQueue = useCallback(
    (t: Track) => {
      setQueue((prev) => {
        const next = [...prev, t];
        queueRef.current = next;
        return next;
      });
      showToast(`Added "${t.title}" to queue`);
    },
    [showToast],
  );

  const appendAutoRadioTracks = useCallback(
    async (seed: Track, playFirstAppended = false) => {
      if (seed.provider === "radio" || autoRadioInFlightRef.current) return;
      const reqAtStart = playRequestIdRef.current;
      autoRadioInFlightRef.current = true;
      setAutoRadioLoading(true);
      try {
        const related = await fetchYouTubeUpNext(seed, 10);
        if (related.length === 0) return;
        if (playFirstAppended && playRequestIdRef.current !== reqAtStart) return;
        const curQueue = queueRef.current;
        const existing = new Set(curQueue.map((t) => t.id));
        const fresh = related.filter((r) => !existing.has(r.id));
        if (fresh.length === 0) {
          if (!playFirstAppended) showToast("Auto-Radio found no new tracks to add");
          return;
        }
        const nextStartIndex = curQueue.length;
        const nextQueueSnapshot = [...curQueue, ...fresh];
        queueRef.current = nextQueueSnapshot;
        setQueue(nextQueueSnapshot);
        if (playFirstAppended) {
          void playFromQueueIndex(nextStartIndex, nextQueueSnapshot);
        } else {
          showToast(`Auto-Radio added ${fresh.length} related tracks`);
        }
      } catch {
        // Silent if Auto-Radio unavailable
      } finally {
        autoRadioInFlightRef.current = false;
        setAutoRadioLoading(false);
      }
    },
    [playFromQueueIndex, showToast],
  );

  const advanceQueue = useCallback(
    (allowRepeatOne: boolean) => {
      const curQueue = queueRef.current;
      const curIdx = queueIndexRef.current;
      const curTrack = curIdx >= 0 && curIdx < curQueue.length ? curQueue[curIdx] : null;
      const curState = stateRef.current;
      if (curQueue.length === 0) return;
      if (allowRepeatOne && curState.repeat === "one") {
        audio.seek(0);
        void audio.resume().then((ok) => {
          if (!ok && curIdx >= 0 && curIdx < queueRef.current.length) {
            void playFromQueueIndex(curIdx, undefined, true);
          }
        });
        return;
      }
      if (curState.shuffle && curQueue.length > 1) {
        let nextIdx = nextShuffleIdxRef.current;
        if (nextIdx < 0 || nextIdx >= curQueue.length || nextIdx === curIdx) {
          nextIdx = Math.floor(Math.random() * curQueue.length);
          if (nextIdx === curIdx) nextIdx = (curIdx + 1) % curQueue.length;
        }
        nextShuffleIdxRef.current = -1;
        void playFromQueueIndex(nextIdx);
        return;
      }
      const nextIdx = curIdx + 1;
      if (nextIdx < curQueue.length) {
        void playFromQueueIndex(nextIdx);
      } else if (curState.repeat === "all") {
        void playFromQueueIndex(0);
      } else if (curState.accounts.autoRadio && curTrack) {
        void appendAutoRadioTracks(curTrack, true);
      }
    },
    [audio, playFromQueueIndex, appendAutoRadioTracks],
  );

  const handleNext = useCallback(() => advanceQueue(false), [advanceQueue]);
  const handleTrackEnded = useCallback(() => {
    midSongRecoveryRef.current = { trackId: "", failedProviders: [] };
    advanceQueue(true);
  }, [advanceQueue]);

  const handlePrev = useCallback(() => {
    if (audio.getCurrentTime() > 4) {
      audio.seek(0);
      return;
    }
    const curQueue = queueRef.current;
    const curIdx = queueIndexRef.current;
    if (curIdx > 0) {
      void playFromQueueIndex(curIdx - 1);
    } else if (curQueue.length > 0 && stateRef.current.repeat === "all") {
      void playFromQueueIndex(curQueue.length - 1);
    } else if (curIdx === 0) {
      audio.seek(0);
    }
  }, [audio, playFromQueueIndex]);

  const handleTogglePlay = useCallback(() => {
    const curQueue = queueRef.current;
    const curIdx = queueIndexRef.current;
    const curTrack = curIdx >= 0 && curIdx < curQueue.length ? curQueue[curIdx] : null;
    if (resolvingIdRef.current !== null) {
      const elapsed = Date.now() - resolvingStartedAtRef.current;
      if (elapsed > 3_000 && curTrack) {
        playRequestIdRef.current += 1;
        resolvingIdRef.current = null;
        resolvingStartedAtRef.current = 0;
        setResolvingId(null);
        audio.abortActiveLoad();
        void playFromQueueIndex(curIdx, undefined, true);
      }
      return;
    }
    const snap = audio.getSnapshot();
    if (snap.playing) {
      audio.pause();
    } else if (curTrack) {
      if (!audio.hasSource() || snap.error) {
        void playFromQueueIndex(curIdx, undefined, Boolean(snap.error));
      } else {
        void audio.resume();
      }
    } else if (charts.length > 0) {
      void playFromQueueIndex(0, charts);
    }
  }, [audio, charts, playFromQueueIndex]);

  useEffect(() => {
    const unsubEnded = audio.onEnded(handleTrackEnded);
    const unsubError = audio.onError((msg) => {
      const idx = queueIndexRef.current;
      const list = queueRef.current;
      const curTrack = idx >= 0 && idx < list.length ? list[idx] : null;
      if (curTrack && resolvingIdRef.current === null) {
        const rec = midSongRecoveryRef.current;
        const failed = rec.trackId === curTrack.id ? [...rec.failedProviders] : [];
        const currentProv = activeResolvedProviderRef.current;
        if (currentProv && !failed.includes(currentProv)) {
          failed.push(currentProv);
        }
        if (curTrack.provider === "radio") {
          if (failed.length <= 1) {
            midSongRecoveryRef.current = { trackId: curTrack.id, failedProviders: ["radio", "radio-retry"] };
            void playFromQueueIndex(idx, undefined, true, undefined, 0);
            return;
          }
        } else if (failed.length <= 3) {
          const disabled = new Set(
            stateRef.current.accounts.disabledProviders.map((d) => d.toLowerCase()),
          );
          const hasJamendoKey = stateRef.current.accounts.jamendoClientId.trim().length > 0;
          const candidates = (
            stateRef.current.accounts.providerOrder.length
              ? stateRef.current.accounts.providerOrder
              : ["youtube", "soundcloud", "jiosaavn", "audius", "archive"]
          )
            .map((p) => p.toLowerCase())
            .filter((p) => !disabled.has(p) && (p !== "jamendo" || hasJamendoKey));
          if (!disabled.has("youtube") && !candidates.includes("youtube_embed")) {
            candidates.push("youtube_embed");
          }
          const nextProv = candidates.find((p) => !failed.includes(p));
          if (nextProv) {
            midSongRecoveryRef.current = {
              trackId: curTrack.id,
              failedProviders: [...failed, nextProv],
            };
            const resumeSec = audio.getCurrentTime();
            void playFromQueueIndex(idx, undefined, true, nextProv, resumeSec);
            return;
          }
        }
      }
      showToast(msg);
    });
    audio.setMediaHandlers({
      onPlay: () => {
        if (!audio.isPlaying()) handleTogglePlay();
      },
      onPause: () => audio.pause(),
      onNext: handleNext,
      onPrev: handlePrev,
    });
    return () => {
      unsubEnded();
      unsubError();
    };
  }, [audio, handleTrackEnded, handleTogglePlay, handleNext, handlePrev, playFromQueueIndex, showToast]);

  const handleGracefulQuit = useCallback(() => {
    void (async () => {
      try {
        if (hydratedRef.current) {
          const cur = stateRef.current;
          saveBootSnapshot(cur.themeId, cur.shader, cur.appearance);
          await savePersistedState(cur);
        }
        if (
          accountStatusRef.current.signedIn &&
          accountStatusRef.current.syncServerUrl &&
          !accountStatusRef.current.needsCloudLink
        ) {
          await withTimeout(syncAccountNow(), 2500, "sync flush timed out").catch(() => {});
        }
      } finally {
        await quitApp();
      }
    })();
  }, []);

  const trayHandlersRef = useRef({
    togglePlay: handleTogglePlay,
    next: handleNext,
    prev: handlePrev,
    quit: handleGracefulQuit,
  });
  trayHandlersRef.current = {
    togglePlay: handleTogglePlay,
    next: handleNext,
    prev: handlePrev,
    quit: handleGracefulQuit,
  };

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let active = true;
    let unlisten: (() => void) | undefined;
    void listen<string>("cadence://tray-action", (event) => {
      if (event.payload === "toggle-play") trayHandlersRef.current.togglePlay();
      else if (event.payload === "next") trayHandlersRef.current.next();
      else if (event.payload === "prev") trayHandlersRef.current.prev();
      else if (event.payload === "quit") trayHandlersRef.current.quit();
    }).then((fn) => {
      if (active) unlisten = fn;
      else fn();
    });
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  const handleOpenSourcePicker = useCallback(async () => {
    if (!currentTrack) return;
    const reqId = ++altSourcesReqIdRef.current;
    setSourcePickerOpen(true);
    setAltSources([]);
    setAltSourcesLoading(true);
    try {
      const cands = await findAlternateSources(currentTrack);
      if (reqId === altSourcesReqIdRef.current) setAltSources(cands);
    } catch {
      if (reqId === altSourcesReqIdRef.current) setAltSources([]);
    } finally {
      if (reqId === altSourcesReqIdRef.current) setAltSourcesLoading(false);
    }
  }, [currentTrack]);

  const saveImportedPlaylist = useCallback(
    (imported: ImportedPlaylist): string => {
      const id = nextPlaylistId();
      setState((prev) => ({
        ...prev,
        playlists: [
          {
            id,
            name: imported.name,
            createdAt: new Date().toISOString(),
            updatedAtMs: Date.now(),
            source: imported.source,
            artworkUrl: imported.artworkUrl,
            tracks: imported.tracks,
          },
          ...prev.playlists,
        ],
      }));
      showToast(`Imported "${imported.name}" (${imported.tracks.length} tracks from ${imported.source})`);
      return id;
    },
    [nextPlaylistId, showToast],
  );

  const handleImportPlaylistUrl = useCallback(
    async (rawUrl: string): Promise<string | null> => {
      try {
        const imported = await importPlaylistUrl(rawUrl);
        const id = saveImportedPlaylist(imported);
        setActiveNav("playlists");
        return id;
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err));
        return null;
      }
    },
    [saveImportedPlaylist, showToast],
  );

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let active = true;
    let unlisten: (() => void) | undefined;
    void listen<{ searchId: number; tracks: Track[] }>("cadence://search-partial", (event) => {
      if (!active) return;
      const { searchId, tracks } = event.payload;
      if (searchId === searchReqIdRef.current && Array.isArray(tracks) && tracks.length > 0) {
        setSearchResults(tracks);
      }
    }).then((fn) => {
      if (active) unlisten = fn;
      else fn();
    });
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  const handleClearSearch = useCallback(() => {
    if (searchDebounceRef.current !== null) {
      window.clearTimeout(searchDebounceRef.current);
      searchDebounceRef.current = null;
    }
    searchReqIdRef.current += 1;
    setSearchQuery("");
    setSubmittedQuery("");
    setSearchResults([]);
    setSearchError(null);
    setSearchLoading(false);
  }, []);

  const runSearch = useCallback(
    async (rawQuery: string, filterOverride?: ProviderKind | "all", keepInput = false) => {
      if (searchDebounceRef.current !== null) {
        window.clearTimeout(searchDebounceRef.current);
        searchDebounceRef.current = null;
      }
      const q = rawQuery.trim();
      if (!q) {
        handleClearSearch();
        return;
      }
      const effFilter = filterOverride ?? providerFilterRef.current;
      const reqId = ++searchReqIdRef.current;
      if (filterOverride) {
        providerFilterRef.current = filterOverride;
        setProviderFilter(filterOverride);
      }
      if (!keepInput) {
        setSearchQuery(q);
        if (q.length >= 2 && q.length <= 120) {
          const lowQ = q.toLowerCase();
          setState((prev) => ({
            ...prev,
            recentSearches: [
              q,
              ...prev.recentSearches.filter((item) => item.toLowerCase() !== lowQ),
            ].slice(0, 10),
          }));
        }
      }
      setSubmittedQuery(q);
      setActiveNav("discover");
      setSearchError(null);

      // 0 ms hit on warm frontend search cache (5-minute TTL)
      const cacheKey = `${effFilter}::${q.toLowerCase()}`;
      const cached = searchCacheRef.current.get(cacheKey);
      if (cached && Date.now() - cached.ts < 5 * 60_000) {
        setSearchResults(cached.rows);
        setSearchLoading(false);
        return;
      }

      setSearchLoading(true);
      try {
        const [baseRows, workerRows] = await Promise.all([
          effFilter === "plugin" ? Promise.resolve([] as Track[]) : searchTracks(q, effFilter, reqId),
          effFilter === "all" || effFilter === "plugin"
            ? pluginHost.searchWorkerProviders(q)
            : Promise.resolve([] as Track[]),
        ]);
        const rows = workerRows.length > 0 ? [...workerRows, ...baseRows] : baseRows;
        if (reqId === searchReqIdRef.current) {
          setSearchResults(rows);
          if (rows.length > 0) {
            const cache = searchCacheRef.current;
            cache.delete(cacheKey);
            cache.set(cacheKey, { ts: Date.now(), rows });
            if (cache.size > 8) {
              const oldest = cache.keys().next().value;
              if (oldest) cache.delete(oldest);
            }
          }
        }
      } catch (err) {
        if (reqId === searchReqIdRef.current) {
          setSearchError(err instanceof Error ? err.message : String(err));
          setSearchResults([]);
        }
      } finally {
        if (reqId === searchReqIdRef.current) setSearchLoading(false);
      }
    },
    [handleClearSearch],
  );

  const handleQueryInput = useCallback(
    (val: string) => {
      setSearchQuery(val);
      if (searchDebounceRef.current !== null) {
        window.clearTimeout(searchDebounceRef.current);
        searchDebounceRef.current = null;
      }
      const trimmed = val.trim();
      if (!trimmed) {
        handleClearSearch();
        return;
      }
      if (trimmed.length < 3) return;
      // Don't auto-fire pasted URLs or listenbrainz prefixes; wait for Enter
      if (/^(https?:\/\/|spotify:|listenbrainz:)/i.test(trimmed)) return;
      searchDebounceRef.current = window.setTimeout(() => {
        searchDebounceRef.current = null;
        void runSearch(trimmed, undefined, true);
      }, 300);
    },
    [runSearch, handleClearSearch],
  );

  useEffect(() => {
    return () => {
      if (searchDebounceRef.current !== null) {
        window.clearTimeout(searchDebounceRef.current);
      }
    };
  }, []);

  const loadStatsFm = useCallback(
    async (handle: string, token: string, nextRange: StatsRange) => {
      const reqId = ++statsReqIdRef.current;
      setStatsLoading(true);
      setStatsError(null);
      try {
        const dash = await fetchStatsFmDashboard(handle, nextRange, token);
        if (reqId !== statsReqIdRef.current) return;
        setStatsDashboard(dash);
        const resolvedHandle = dash.profile.customId || handle;
        setCachedStatsProfile({ handle: resolvedHandle, profile: dash.profile });
        saveCachedStatsFmProfile(resolvedHandle, dash.profile);
        setState((prev) => ({
          ...prev,
          statsfmHandle: resolvedHandle,
          statsfmToken: token,
        }));
        showToast(`Linked stats.fm: ${dash.profile.displayName}`);
      } catch (err) {
        if (reqId === statsReqIdRef.current) {
          setStatsError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (reqId === statsReqIdRef.current) setStatsLoading(false);
      }
    },
    [showToast],
  );

  const handleClearRecentSearches = useCallback(() => {
    setState((prev) => ({ ...prev, recentSearches: [] }));
  }, []);

  const handleUpdateAccounts = useCallback(async (nextAccounts: LinkedAccounts): Promise<void> => {
    searchCacheRef.current.clear();
    const next: PersistedState = { ...stateRef.current, accounts: nextAccounts };
    stateRef.current = next;
    setState(next);
    await savePersistedState(next);
  }, []);

  const handleToggleFavorite = useCallback(
    (track: Track) => {
      let wasRemoved = false;
      setState((prev) => {
        wasRemoved = prev.favorites.some((f) => f.id === track.id);
        const next = {
          ...prev,
          favorites: wasRemoved
            ? prev.favorites.filter((f) => f.id !== track.id)
            : [track, ...prev.favorites.filter((f) => f.id !== track.id)],
        };
        stateRef.current = next;
        return next;
      });
      showToast(
        wasRemoved ? `Removed "${track.title}" from Favorites` : `Saved "${track.title}" to Favorites`,
      );
    },
    [showToast],
  );

  const handleAddToPlaylist = useCallback(
    (track: Track) => {
      let toastMsg = `Added "${track.title}" to Saved Mix`;
      setState((prev) => {
        if (prev.playlists.length === 0) {
          const nowIso = new Date().toISOString();
          const created = {
            id: nextPlaylistId(),
            name: "Saved Mix",
            createdAt: nowIso,
            updatedAtMs: Date.now(),
            tracks: [track],
          };
          toastMsg = `Added "${track.title}" to Saved Mix`;
          const next = { ...prev, playlists: [created] };
          stateRef.current = next;
          return next;
        }
        const first = prev.playlists[0];
        if (first.tracks.some((t) => t.id === track.id)) {
          toastMsg = `Already in "${first.name}"`;
          return prev;
        }
        toastMsg = `Added "${track.title}" to ${first.name}`;
        const nowMs = Date.now();
        const next = {
          ...prev,
          playlists: prev.playlists.map((pl) =>
            pl.id === first.id ? { ...pl, updatedAtMs: nowMs, tracks: [...pl.tracks, track] } : pl,
          ),
        };
        stateRef.current = next;
        return next;
      });
      showToast(toastMsg);
    },
    [nextPlaylistId, showToast],
  );

  const cycleTheme = useCallback(() => {
    const cur = stateRef.current;
    const pool = getAllThemes(cur.appearance.customThemes);
    const idx = pool.findIndex((t) => t.id === cur.themeId);
    const next = pool[(idx + 1) % pool.length];
    setState((prev) => ({ ...prev, themeId: next.id }));
    showToast(`Theme: ${next.name}`);
  }, [showToast]);

  const cycleShader = useCallback(() => {
    const cur = stateRef.current;
    const pool = getAllShaderPresets();
    const idx = pool.findIndex((s) => s.id === cur.shader.id);
    const next = pool[(idx + 1) % pool.length];
    setState((prev) => ({ ...prev, shader: { ...prev.shader, id: next.id, paused: false } }));
    showToast(`Shader: ${next.name}`);
  }, [showToast]);

  const handleToggleShaderPause = useCallback(() => {
    setState((prev) => ({
      ...prev,
      shader: { ...prev.shader, paused: !prev.shader.paused },
    }));
  }, []);

  const handleProviderChange = useCallback(
    (next: ProviderKind | "all") => {
      setProviderFilter(next);
      if (submittedQuery) void runSearch(submittedQuery, next);
    },
    [submittedQuery, runSearch],
  );

  const handleSeek = useCallback((sec: number) => audio.seek(sec), [audio]);

  const handleVolumeChange = useCallback(
    (v: number) => {
      audio.setVolume(v, false);
      setState((prev) => ({ ...prev, volume: v, muted: false }));
    },
    [audio],
  );

  const handleToggleMute = useCallback(() => {
    const cur = stateRef.current;
    const nextMuted = !cur.muted;
    const nextVolume = !nextMuted && cur.volume === 0 ? 0.5 : cur.volume;
    audio.setVolume(nextVolume, nextMuted);
    setState((prev) => ({ ...prev, volume: nextVolume, muted: nextMuted }));
  }, [audio]);

  const handleToggleShuffle = useCallback(
    () => setState((prev) => ({ ...prev, shuffle: !prev.shuffle })),
    [],
  );

  const handleCycleRepeat = useCallback(
    () =>
      setState((prev) => ({
        ...prev,
        repeat: prev.repeat === "off" ? "all" : prev.repeat === "all" ? "one" : "off",
      })),
    [],
  );

  const handleToggleCurrentFavorite = useCallback(() => {
    if (currentTrack) handleToggleFavorite(currentTrack);
  }, [currentTrack, handleToggleFavorite]);

  const handleOpenStage = useCallback(() => {
    setStageMounted(true);
    setStageOpen(true);
  }, []);
  const handleCloseStage = useCallback(() => setStageOpen(false), []);
  const handleOpenEq = useCallback(() => setActiveNav("equalizer"), []);
  const handleOpenQueue = useCallback(() => setActiveNav("queue"), []);
  const handleSetStageBackdropMode = useCallback((mode: StageBackdropMode) => setStageBackdropMode(mode), []);
  const handleToggleStageMatchCover = useCallback(() => setStageMatchCover((v) => !v), []);
  const handleClosePalette = useCallback(() => setPaletteOpen(false), []);
  const handlePlayQueueIndex = useCallback(
    (idx: number) => void playFromQueueIndex(idx),
    [playFromQueueIndex],
  );
  const handleToggleAutoRadio = useCallback(() => {
    setState((prev) => ({
      ...prev,
      accounts: { ...prev.accounts, autoRadio: !prev.accounts.autoRadio },
    }));
  }, []);
  const handleQuickSearchFromView = useCallback((q: string) => void runSearch(q), [runSearch]);
  const handleLinkStatsFm = useCallback(
    (handle: string, token: string) => void loadStatsFm(handle, token, statsRange),
    [loadStatsFm, statsRange],
  );
  const handleUnlinkStatsFm = useCallback(() => {
    statsReqIdRef.current += 1;
    statsFetchedHandleRef.current = "";
    setStatsDashboard(null);
    setCachedStatsProfile(null);
    saveCachedStatsFmProfile("", null);
    setStatsError(null);
    setState((prev) => ({ ...prev, statsfmHandle: "", statsfmToken: "" }));
    showToast("Unlinked stats.fm account");
  }, [showToast]);
  const handleStatsRangeChange = useCallback(
    (nextRange: StatsRange) => {
      setStatsRange(nextRange);
      const cur = stateRef.current;
      if (cur.statsfmHandle) {
        void loadStatsFm(cur.statsfmHandle, cur.statsfmToken, nextRange);
      }
    },
    [loadStatsFm],
  );
  const handleStatsRefresh = useCallback(() => {
    const cur = stateRef.current;
    if (cur.statsfmHandle) {
      void loadStatsFm(cur.statsfmHandle, cur.statsfmToken, statsRange);
    }
  }, [loadStatsFm, statsRange]);
  const handleCreatePlaylist = useCallback(
    (name: string) => {
      const id = nextPlaylistId();
      setState((prev) => ({
        ...prev,
        playlists: [
          { id, name, createdAt: new Date().toISOString(), updatedAtMs: Date.now(), tracks: [] },
          ...prev.playlists,
        ],
      }));
      showToast(`Created playlist "${name}"`);
      return id;
    },
    [nextPlaylistId, showToast],
  );
  const handleDeletePlaylist = useCallback(
    (id: string) => {
      setState((prev) => ({
        ...prev,
        playlists: prev.playlists.filter((p) => p.id !== id),
      }));
      showToast("Deleted playlist");
    },
    [showToast],
  );
  const handleRemoveFromPlaylist = useCallback((playlistId: string, trackIndex: number) => {
    const nowMs = Date.now();
    setState((prev) => ({
      ...prev,
      playlists: prev.playlists.map((pl) =>
        pl.id === playlistId
          ? { ...pl, updatedAtMs: nowMs, tracks: pl.tracks.filter((_, idx) => idx !== trackIndex) }
          : pl,
      ),
    }));
  }, []);
  const handleLoadUpNextNow = useCallback(() => {
    const idx = queueIndexRef.current;
    const list = queueRef.current;
    if (idx >= 0 && idx < list.length) {
      void appendAutoRadioTracks(list[idx], false);
    }
  }, [appendAutoRadioTracks]);
  const handleMoveQueueItem = useCallback((from: number, to: number) => {
    const curQ = queueRef.current;
    if (from === to || from < 0 || to < 0 || from >= curQ.length || to >= curQ.length) return;
    const copy = [...curQ];
    const [item] = copy.splice(from, 1);
    copy.splice(to, 0, item);
    queueRef.current = copy;
    setQueue(copy);
    const curIdx = queueIndexRef.current;
    const nextIdx =
      curIdx === from
        ? to
        : from < curIdx && to >= curIdx
          ? curIdx - 1
          : from > curIdx && to <= curIdx
            ? curIdx + 1
            : curIdx;
    queueIndexRef.current = nextIdx;
    setQueueIndex(nextIdx);
  }, []);
  const handleRemoveQueueItem = useCallback(
    (idx: number) => {
      const curQ = queueRef.current;
      if (idx < 0 || idx >= curQ.length) return;
      const next = curQ.filter((_, i) => i !== idx);
      queueRef.current = next;
      setQueue(next);
      const curIdx = queueIndexRef.current;
      if (idx < curIdx) {
        const nextIdx = Math.max(0, curIdx - 1);
        queueIndexRef.current = nextIdx;
        setQueueIndex(nextIdx);
      } else if (idx === curIdx) {
        playRequestIdRef.current += 1;
        resolvingIdRef.current = null;
        setResolvingId(null);
        setActiveQualityLabel("");
        audio.stop();
        const nextIdx = next.length > 0 ? Math.min(idx, next.length - 1) : -1;
        queueIndexRef.current = nextIdx;
        setQueueIndex(nextIdx);
      }
    },
    [audio],
  );
  const handleClearQueue = useCallback(() => {
    playRequestIdRef.current += 1;
    resolvingIdRef.current = null;
    setResolvingId(null);
    setActiveQualityLabel("");
    audio.stop();
    queueRef.current = [];
    queueIndexRef.current = -1;
    setQueue([]);
    setQueueIndex(-1);
  }, [audio]);
  const handlePlayHistoryTrack = useCallback(
    (t: Track) => handlePlayTrack(t, 0, [t, ...queueRef.current.filter((x) => x.id !== t.id)]),
    [handlePlayTrack],
  );
  const handleChangeEq = useCallback(
    (nextEq: PersistedState["eq"]) => {
      audio.setEq(nextEq.enabled, nextEq.bands, nextEq.preampDb, nextEq.autoHeadroom);
      audio.setDspOptions({
        limiter: nextEq.limiter,
        spatialWidth: nextEq.spatialWidth,
        playbackRate: nextEq.playbackRate,
        preservesPitch: nextEq.preservesPitch,
        crossfadeSec: nextEq.crossfadeSec,
        preampDb: nextEq.preampDb,
        autoHeadroom: nextEq.autoHeadroom,
      });
      setState((prev) => ({ ...prev, eq: nextEq }));
    },
    [audio],
  );
  const handleSelectTheme = useCallback(
    (themeId: string) => {
      const chosen = getThemeById(themeId, stateRef.current.appearance.customThemes);
      setState((prev) => ({
        ...prev,
        themeId,
        appearance: { ...prev.appearance, customAccent: "" },
        shader:
          themeId === "chameleon"
            ? { ...prev.shader, paused: false }
            : { ...prev.shader, id: chosen.defaultShader, paused: false },
      }));
      showToast(`Theme: ${chosen.name}`);
    },
    [showToast],
  );
  const handleChangeShader = useCallback((nextShader: PersistedState["shader"]) => {
    setState((prev) => ({ ...prev, shader: nextShader }));
  }, []);
  const handleChangeAppearance = useCallback((nextAppearance: AppearanceConfig) => {
    setState((prev) => ({ ...prev, appearance: nextAppearance }));
  }, []);
  const registerStageVisualTick = useCallback(
    (cb: ((frame: AudioAnalysisFrame) => void) | null) => {
      stageVisualTickRef.current = cb;
      if (cb !== null) {
        wakeShaderLoopRef.current?.();
      }
    },
    [],
  );
  const getAudioFrame = useCallback(() => audio.getLatestAudioFrame(), [audio]);

  const handleSaveCustomTheme = useCallback(
    (preset: CustomThemePreset) => {
      setState((prev) => ({
        ...prev,
        themeId: preset.id,
        shader: { ...prev.shader, id: preset.defaultShader || prev.shader.id },
        appearance: {
          ...prev.appearance,
          customAccent: "",
          customThemes: [preset, ...prev.appearance.customThemes],
        },
      }));
      showToast(`Saved custom theme "${preset.name}"`);
    },
    [showToast],
  );

  const handleDeleteCustomTheme = useCallback(
    (id: string) => {
      setState((prev) => {
        const remaining = prev.appearance.customThemes.filter((t) => t.id !== id);
        return {
          ...prev,
          themeId: prev.themeId === id ? "obsidian-ember" : prev.themeId,
          appearance: { ...prev.appearance, customThemes: remaining },
        };
      });
      showToast("Deleted custom theme");
    },
    [showToast],
  );

  const handleChangeLyricsChords = useCallback(
    (next: LyricsChordConfig) => {
      const wasEnabled = stateRef.current.lyricsChords.enabled;
      setState((prev) => ({ ...prev, lyricsChords: next }));
      if (wasEnabled !== next.enabled) {
        showToast(next.enabled ? "Chord Mode enabled in lyrics" : "Chord Mode disabled");
      }
    },
    [showToast],
  );

  const handleChangePerformanceMode = useCallback((mode: PerformanceMode) => {
    setState((prev) => ({
      ...prev,
      appearance: { ...prev.appearance, performanceMode: mode },
    }));
  }, []);

  const handleTrimMemoryNow = useCallback(async () => {
    const activeTrack =
      queueIndexRef.current >= 0 && queueIndexRef.current < queueRef.current.length
        ? queueRef.current[queueIndexRef.current]
        : null;
    purgeFrontendCaches(activeTrack, true);
    await trimRuntimeMemory(false, !audio.isPlaying(), true);
    showToast("Trimmed runtime memory and cleared idle caches");
  }, [audio, purgeFrontendCaches, showToast]);

  const handleSelectChordVersion = useCallback(
    (url: string) => {
      const track =
        queueIndexRef.current >= 0 && queueIndexRef.current < queueRef.current.length
          ? queueRef.current[queueIndexRef.current]
          : null;
      if (!track) return;
      const reqId = ++chordReqIdRef.current;
      const existingVersions = chordVersionsRef.current;
      setChordLoading(true);
      setChordError(null);
      fetchChordsCached(track, url)
        .then((res) => {
          if (reqId !== chordReqIdRef.current) return;
          if (res.data) {
            const merged =
              res.data.versions.length > 0 || existingVersions.length === 0
                ? res.data
                : { ...res.data, versions: existingVersions };
            setChordChart(merged);
            setChordError(null);
            showToast(`Loaded chart: ${merged.artist || track.artist} — ${merged.title || track.title}`);
          } else {
            setChordError(res.error);
          }
        })
        .finally(() => {
          if (reqId === chordReqIdRef.current) setChordLoading(false);
        });
    },
    [showToast],
  );

  const handleSearchCustomChordChart = useCallback(
    (query: string) => {
      const track =
        queueIndexRef.current >= 0 && queueIndexRef.current < queueRef.current.length
          ? queueRef.current[queueIndexRef.current]
          : null;
      if (!track) return;
      const trimmed = query.trim();
      const reqId = ++chordReqIdRef.current;
      setChordLoading(true);
      setChordError(null);
      fetchChordsCached(track, undefined, trimmed || undefined, true)
        .then((res) => {
          if (reqId !== chordReqIdRef.current) return;
          setChordChart(res.data);
          setChordError(res.error);
          if (res.data) {
            showToast(`Loaded chords: ${res.data.artist} — ${res.data.title}`);
          }
        })
        .finally(() => {
          if (reqId === chordReqIdRef.current) setChordLoading(false);
        });
    },
    [showToast],
  );

  // Global keyboard shortcuts + Command Palette
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "p") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
        return;
      }

      const targetEl = e.target as HTMLElement | null;
      const tag = targetEl?.tagName;
      if (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        tag === "IFRAME" ||
        targetEl?.isContentEditable
      ) {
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

      // Don't fire background transport/navigation shortcuts while a modal or interactive plugin app is open
      if (accountModalOpen || paletteOpen || sourcePickerOpen || activeNav === "plugin-app") return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      const lower = e.key.toLowerCase();
      if (e.key === "/") {
        e.preventDefault();
        searchInputRef.current?.focus();
      } else if (e.code === "Space") {
        if (e.repeat) return;
        const interactiveTarget = targetEl?.closest(
          "button, a[href], summary, [role='button'], [role='tab'], [role='switch'], [role='checkbox'], [role='radio'], [role='menuitem'], [role='option']",
        );
        if (interactiveTarget && keyboardNavRef.current) {
          return;
        }
        e.preventDefault();
        handleTogglePlay();
      } else if (lower === "n") {
        handleNext();
      } else if (lower === "p") {
        handlePrev();
      } else if (
        e.key === "ArrowRight" ||
        e.key === "ArrowLeft" ||
        e.key === "ArrowUp" ||
        e.key === "ArrowDown"
      ) {
        if (targetEl?.closest("[role='slider'], [role='listbox'], [role='menu'], [role='radiogroup']")) {
          return;
        }
        e.preventDefault();
        if (e.key === "ArrowRight") {
          audio.seek(audio.getCurrentTime() + 5);
        } else if (e.key === "ArrowLeft") {
          audio.seek(Math.max(0, audio.getCurrentTime() - 5));
        } else if (e.key === "ArrowUp") {
          const nextVol = Math.min(1, stateRef.current.volume + 0.05);
          audio.setVolume(nextVol, false);
          setState((prev) => ({ ...prev, volume: nextVol, muted: false }));
        } else {
          const nextVol = Math.max(0, stateRef.current.volume - 0.05);
          audio.setVolume(nextVol, false);
          setState((prev) => ({ ...prev, volume: nextVol, muted: false }));
        }
      } else if (lower === "m") {
        handleToggleMute();
      } else if (lower === "f") {
        setStageMounted(true);
        setStageOpen((v) => !v);
      } else if (lower === "t") {
        cycleTheme();
      } else if (lower === "v") {
        cycleShader();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    audio,
    handleTogglePlay,
    handleNext,
    handlePrev,
    handleToggleMute,
    cycleTheme,
    cycleShader,
    stageOpen,
    sourcePickerOpen,
    paletteOpen,
    accountModalOpen,
    activeNav,
  ]);

  const paletteActions = useMemo<PaletteAction[]>(() => {
    if (!paletteOpen) return [];
    const navItems: Array<{ id: NavSection; label: string }> = [
      { id: "discover", label: "Go to Discover Music" },
      { id: "statsfm", label: "Go to stats.fm Analytics" },
      { id: "accounts", label: "Go to Sources & Linked Accounts" },
      { id: "playlists", label: "Go to Playlists & Importer" },
      { id: "queue", label: "Go to Up Next & Synced Lyrics" },
      { id: "equalizer", label: "Go to Equalizer & Audiophile DSP" },
      { id: "themes", label: "Go to Themes, Liquid Glass & Shaders" },
      { id: "settings", label: "Go to Settings & Chord Mode" },
    ];
    const items: PaletteAction[] = [
      ...navItems.map((n) => ({
        id: `nav-${n.id}`,
        label: n.label,
        category: "Navigate",
        run: () => setActiveNav(n.id),
      })),
      {
        id: "account-open",
        label: accountStatus.signedIn
          ? `Manage Cadence Account (@${accountStatus.username})`
          : "Sign In or Create Encrypted Cadence Account",
        category: "Account",
        hint: accountStatus.signedIn
          ? "Encrypted vault status, sync server & password"
          : "Optional · Guest Mode stays active if skipped",
        run: () => handleOpenAccount("signin"),
      },
      ...(accountStatus.signedIn && accountStatus.syncServerUrl && !accountStatus.needsCloudLink
        ? [
            {
              id: "account-sync-now",
              label: "Sync Encrypted Account Now",
              category: "Account",
              hint: "Push and merge latest favorites, playlists, themes & EQ",
              run: () => void runAccountSync(false),
            },
          ]
        : []),
      ...(accountStatus.signedIn
        ? [
            {
              id: "account-sign-out",
              label: "Sign Out to Guest Mode",
              category: "Account",
              hint: "Restores your untouched local Guest library",
              run: () => void handleSignOutFromSettings(),
            },
          ]
        : []),
      {
        id: "act-chords",
        label: stateRef.current.lyricsChords.enabled
          ? "Disable Chord Mode in Lyrics"
          : "Enable Chord Mode in Lyrics",
        category: "Lyrics",
        hint: "Show verified guitar, piano & ukulele chords above lyrics",
        run: () =>
          handleChangeLyricsChords({
            ...stateRef.current.lyricsChords,
            enabled: !stateRef.current.lyricsChords.enabled,
          }),
      },
      {
        id: "act-stage",
        label: "Open Fullscreen Shader Stage",
        category: "Playback",
        hint: "Shortcut: F",
        run: handleOpenStage,
      },
      ...[15, 30, 45, 60, 0].map((m) => ({
        id: `sleep-${m}`,
        label: m === 0 ? "Cancel Sleep Timer" : `Set Sleep Timer: ${m} minutes`,
        category: "Sleep",
        hint: m === 0 ? "Turn off timer" : "15s gentle exponential fade-out",
        run: () => setSleepTimerMinutes(m),
      })),
      ...[
        { rate: 0.8, pitch: false, label: "Tempo: 0.80× Slowed + Vinyl Pitch" },
        { rate: 1.0, pitch: true, label: "Tempo: 1.00× Studio Original" },
        { rate: 1.2, pitch: true, label: "Tempo: 1.20× Focus Boost" },
      ].map((t) => ({
        id: `tempo-${t.rate}`,
        label: t.label,
        category: "DSP",
        run: () => {
          const nextEq = { ...stateRef.current.eq, playbackRate: t.rate, preservesPitch: t.pitch };
          audio.setDspOptions(nextEq);
          setState((prev) => ({ ...prev, eq: nextEq }));
          showToast(t.label);
        },
      })),
      ...(["eco", "balanced", "ultra"] as const).map((mode) => ({
        id: `perf-${mode}`,
        label: `Render Efficiency: ${mode.toUpperCase()}`,
        category: "Performance",
        run: () => {
          setState((prev) => ({
            ...prev,
            appearance: { ...prev.appearance, performanceMode: mode },
          }));
          showToast(`Efficiency: ${mode}`);
        },
      })),
      ...(["off", "subtle", "pulse", "bounce"] as const).map((bm) => ({
        id: `beat-${bm}`,
        label: `UI Beat Motion: ${bm.toUpperCase()}`,
        category: "Visuals",
        run: () => {
          setState((prev) => ({
            ...prev,
            appearance: { ...prev.appearance, beatMotion: bm },
          }));
          showToast(`Beat Motion: ${bm}`);
        },
      })),
      ...getAllThemes(state.appearance.customThemes).map((th) => ({
        id: `theme-${th.id}`,
        label: `Theme: ${th.name}`,
        category: "Theme",
        hint: th.tagline,
        run: () => {
          setState((prev) => ({
            ...prev,
            themeId: th.id,
            appearance: { ...prev.appearance, customAccent: "" },
            shader:
              th.id === "chameleon"
                ? { ...prev.shader, paused: false }
                : { ...prev.shader, id: th.defaultShader, paused: false },
          }));
          showToast(`Theme: ${th.name}`);
        },
      })),
      ...getAllShaderPresets().map((sh) => ({
        id: `shader-${sh.id}`,
        label: `Shader: ${sh.name}`,
        category: "Shader",
        hint: sh.description,
        run: () => {
          setState((prev) => ({ ...prev, shader: { ...prev.shader, id: sh.id, paused: false } }));
          showToast(`Shader: ${sh.name}`);
        },
      })),
      {
        id: "nav-plugins",
        label: "Open Official Plugins & Extensions",
        category: "Plugins",
        hint: `${pluginSnap.enabledCount} enabled · Browse official catalog or import`,
        run: () => setActiveNav("plugins"),
      },
      ...pluginSnap.apps.map((app) => ({
        id: `plugin-app-${app.pluginId}-${app.id}`,
        label: `Launch ${app.title}`,
        category: "Plugins",
        hint: app.subtitle || app.pluginName,
        run: () => handleLaunchPluginApp(app.pluginId, app.id),
      })),
      ...pluginSnap.commands.map((cmd) => ({
        id: `plugin-cmd-${cmd.pluginId}-${cmd.id}`,
        label: `${cmd.title}`,
        category: "Plugins",
        hint: cmd.hint || cmd.pluginName,
        run: () => {
          const matchingApp = pluginSnap.apps.find((a) => a.pluginId === cmd.pluginId);
          if (matchingApp) {
            handleLaunchPluginApp(matchingApp.pluginId, matchingApp.id);
          } else if (cmd.pluginId === "cadence.local-library" && cmd.id === "rescan") {
            void pluginHost
              .scanLocalLibrary()
              .then((tracks) => showToast(`Local Library: indexed ${tracks.length} tracks`))
              .catch((e) => showToast(e instanceof Error ? e.message : String(e)));
          } else {
            setActiveNav("plugins");
          }
        },
      })),
      {
        id: "app-quit",
        label: "Quit Cadence",
        category: "App",
        hint: "Exit completely from system tray",
        run: handleGracefulQuit,
      },
    ];
    return items;
  }, [
    paletteOpen,
    accountStatus,
    state.appearance.customThemes,
    pluginSnap.enabledCount,
    pluginSnap.commands,
    pluginSnap.apps,
    pluginSnap.shaderSources,
    handleLaunchPluginApp,
    audio,
    handleOpenAccount,
    handleSignOutFromSettings,
    runAccountSync,
    handleOpenStage,
    handleChangeLyricsChords,
    setSleepTimerMinutes,
    showToast,
    handleGracefulQuit,
  ]);

  const handleOpenPalette = useCallback(() => setPaletteOpen(true), []);
  const handleOpenThemes = useCallback(() => setActiveNav("themes"), []);

  const viewFallback = (
    <div className="track-list">
      {Array.from({ length: 4 }).map((_, i) => (
        <div key={i} className="skeleton-row" />
      ))}
    </div>
  );

  return (
    <div ref={shellRef} className={stageOpen ? "app-shell app-shell--stage-open" : "app-shell"}>
      <div className="shader-backdrop" aria-hidden="true">
        {!shaderUnsupported && <canvas ref={shaderCanvasRef} />}
      </div>
      {state.appearance.material !== "solid" && (
        <div ref={pointerGlowRef} className="glass-pointer-glow" aria-hidden="true" />
      )}

      <TitleBar
        query={searchQuery}
        onQueryChange={handleQueryInput}
        onSearchSubmit={runSearch}
        onClearSearch={handleClearSearch}
        providerFilter={providerFilter}
        onProviderChange={handleProviderChange}
        searchInputRef={searchInputRef}
        activeThemeName={activeTheme.name}
        activeShaderName={activeShaderPreset.name}
        shaderPaused={state.shader.paused}
        onCycleTheme={cycleTheme}
        onCycleShader={cycleShader}
        onToggleShaderPause={handleToggleShaderPause}
        onOpenPalette={handleOpenPalette}
        onOpenThemes={handleOpenThemes}
      />

      <div className="workspace-body">
        <SidebarRail
          active={activeNav}
          onSelect={setActiveNav}
          queueCount={queue.length}
          favoritesCount={state.favorites.length}
          linkedAccountsCount={linkedAccountsCount}
          pluginsCount={pluginSnap.enabledCount}
          pluginApps={pluginSnap.apps}
          activePluginAppKey={
            activePluginApp ? `${activePluginApp.pluginId}:${activePluginApp.appId}` : null
          }
          onLaunchPluginApp={handleLaunchPluginApp}
          statsfmProfile={
            statsDashboard?.profile ??
            (cachedStatsProfile && cachedStatsProfile.handle === state.statsfmHandle
              ? cachedStatsProfile.profile
              : null)
          }
          statsfmCurrent={statsDashboard?.currentlyPlaying ?? null}
          linkedHandle={state.statsfmHandle}
          proxyBase={proxyBase}
          accountStatus={accountStatus}
          accountSyncing={accountSyncing}
          onOpenAccount={handleOpenAccount}
        />

        <main className="glass-panel main-stage">
          <div className={`scroll-region ${activeNav === "plugin-app" ? "scroll-region--plugin-app" : ""}`}>
            {activeNav === "discover" && (
              <DiscoverView
                searchQuery={submittedQuery}
                searchResults={searchResults}
                searchLoading={searchLoading}
                searchError={searchError}
                charts={charts}
                chartsLoading={chartsLoading}
                ytShelves={ytShelves}
                audiusTrending={audiusTrending}
                audiusLoading={audiusLoading}
                radioStations={radioStations}
                radioLoading={radioLoading}
                providerFilter={providerFilter}
                currentTrackId={currentTrack?.id}
                isPlaying={audioSnap.playing}
                favoriteIds={favoriteIds}
                proxyBase={proxyBase}
                recentSearches={state.recentSearches}
                onClearRecentSearches={handleClearRecentSearches}
                feedTab={discoverFeedTab}
                onSelectFeedTab={handleSelectFeedTab}
                onQuickSearch={runSearch}
                onClearSearch={handleClearSearch}
                onPlayTrack={handlePlayTrack}
                onAddToQueue={handleAddToQueue}
                onToggleFavorite={handleToggleFavorite}
                onAddToPlaylist={handleAddToPlaylist}
                onRefreshCharts={handleRefreshDiscover}
              />
            )}

            <Suspense fallback={viewFallback}>
              {activeNav === "statsfm" && (
                <StatsFmView
                  linkedHandle={state.statsfmHandle}
                  linkedToken={state.statsfmToken}
                  range={statsRange}
                  dashboard={statsDashboard}
                  loading={statsLoading}
                  error={statsError}
                  currentTrackId={currentTrack?.id}
                  isPlaying={audioSnap.playing}
                  favoriteIds={favoriteIds}
                  proxyBase={proxyBase}
                  onLinkAccount={handleLinkStatsFm}
                  onUnlinkAccount={handleUnlinkStatsFm}
                  onRangeChange={handleStatsRangeChange}
                  onRefresh={handleStatsRefresh}
                  onPlayTrack={handlePlayTrack}
                  onAddToQueue={handleAddToQueue}
                  onToggleFavorite={handleToggleFavorite}
                  onAddToPlaylist={handleAddToPlaylist}
                  onSearchArtistOrAlbum={handleQuickSearchFromView}
                  onToast={showToast}
                />
              )}

              {activeNav === "accounts" && (
                <AccountsView
                  accounts={state.accounts}
                  proxyBase={proxyBase}
                  currentTrackId={currentTrack?.id}
                  isPlaying={audioSnap.playing}
                  favoriteIds={favoriteIds}
                  onUpdateAccounts={handleUpdateAccounts}
                  onImportPlaylistObject={saveImportedPlaylist}
                  onImportUrl={handleImportPlaylistUrl}
                  onQuickSearch={handleQuickSearchFromView}
                  onPlayTrack={handlePlayTrack}
                  onAddToQueue={handleAddToQueue}
                  onToggleFavorite={handleToggleFavorite}
                  onAddToPlaylist={handleAddToPlaylist}
                  onToast={showToast}
                />
              )}

              {activeNav === "playlists" && (
                <PlaylistsView
                  favorites={state.favorites}
                  playlists={state.playlists}
                  currentTrackId={currentTrack?.id}
                  isPlaying={audioSnap.playing}
                  favoriteIds={favoriteIds}
                  proxyBase={proxyBase}
                  onCreatePlaylist={handleCreatePlaylist}
                  onDeletePlaylist={handleDeletePlaylist}
                  onImportPlaylistUrl={handleImportPlaylistUrl}
                  onRemoveFromPlaylist={handleRemoveFromPlaylist}
                  onPlayTrack={handlePlayTrack}
                  onAddToQueue={handleAddToQueue}
                  onToggleFavorite={handleToggleFavorite}
                />
              )}

              {activeNav === "queue" && (
                <QueueView
                  audio={audio}
                  queue={queue}
                  currentIndex={queueIndex}
                  currentTrack={currentTrack}
                  history={history}
                  proxyBase={proxyBase}
                  autoRadio={state.accounts.autoRadio}
                  autoRadioLoading={autoRadioLoading}
                  lyrics={lyrics}
                  lyricsLoading={lyricsLoading}
                  lyricsError={lyricsError}
                  lyricsChords={state.lyricsChords}
                  chordChart={chordChart}
                  chordLoading={chordLoading}
                  chordError={chordError}
                  onToggleAutoRadio={handleToggleAutoRadio}
                  onLoadUpNextNow={handleLoadUpNextNow}
                  onSeek={handleSeek}
                  onPlayQueueIndex={handlePlayQueueIndex}
                  onMoveQueueItem={handleMoveQueueItem}
                  onRemoveQueueItem={handleRemoveQueueItem}
                  onClearQueue={handleClearQueue}
                  onPlayHistoryTrack={handlePlayHistoryTrack}
                  onRetryLyrics={handleRetryLyrics}
                  onChangeLyricsChords={handleChangeLyricsChords}
                  onSelectChordVersion={handleSelectChordVersion}
                  onSearchCustomChordChart={handleSearchCustomChordChart}
                />
              )}

              {activeNav === "equalizer" && (
                <EqualizerView
                  eq={state.eq}
                  themeKey={`${activeTheme.id}:${state.appearance.customAccent}`}
                  dspMode={audioSnap.dspMode}
                  dspNote={audioSnap.dspNote}
                  activeTrackTitle={currentTrack?.title ?? ""}
                  extraPresets={pluginSnap.eqPresets}
                  onChangeEq={handleChangeEq}
                  onFindAlternateSource={currentTrack ? () => void handleOpenSourcePicker() : undefined}
                  onOpenAccounts={() => setActiveNav("accounts")}
                  onOpenPlugins={() => setActiveNav("plugins")}
                />
              )}

              {activeNav === "plugins" && (
                <PluginsView
                  snapshot={pluginSnap}
                  onInstallOfficial={(id, perms) => pluginHost.installOfficial(id, perms)}
                  onInstallPackageBytes={(bytes, perms) => pluginHost.installPackageBytes(bytes, perms)}
                  onInstallFromFolder={(folder, perms) => pluginHost.installFromFolder(folder, perms)}
                  onUninstall={(id) => pluginHost.uninstall(id)}
                  onSetEnabled={(id, en) => pluginHost.setEnabled(id, en)}
                  onUpdateSettings={(id, s) => pluginHost.updateSettings(id, s)}
                  onSetCatalogUrl={(u) => pluginHost.setCatalogUrl(u)}
                  onRefreshCatalog={async () => {
                    await pluginHost.refresh();
                  }}
                  onScanLocalLibrary={() => pluginHost.scanLocalLibrary()}
                  onPlayLocalTracks={(tracks, idx = 0) => {
                    if (tracks[idx]) void handlePlayTrack(tracks[idx], idx, tracks);
                  }}
                  onLaunchApp={handleLaunchPluginApp}
                />
              )}

              {activeNav === "plugin-app" && resolvedPluginApp && (
                <PluginAppHost
                  app={resolvedPluginApp}
                  proxyBase={proxyBase}
                  themeKey={`${activeTheme.id}:${state.appearance.customAccent}`}
                  audio={audio}
                  isPlaying={audioSnap.playing}
                  currentTrack={currentTrack}
                  onPauseMusic={() => audio.pause()}
                  onPlayYouTubeVideoAudio={(video) => {
                    const track: Track = {
                      id: `yt-${video.videoId}`,
                      title: video.title,
                      artist: video.artist,
                      album: "YouTube",
                      durationMs: video.durationMs,
                      artworkUrl: video.artworkUrl,
                      provider: "youtube",
                      sourceId: video.videoId,
                      externalUrl: `https://www.youtube.com/watch?v=${video.videoId}`,
                    };
                    void handlePlayTrack(track, 0, [track]);
                    showToast(`Playing "${video.title}" in Cadence Audio EQ`);
                  }}
                  onToast={showToast}
                  onBackToPlugins={() => setActiveNav("plugins")}
                />
              )}

              {activeNav === "themes" && (
                <ThemesShadersView
                  activeThemeId={state.themeId}
                  shader={state.shader}
                  appearance={state.appearance}
                  onSelectTheme={handleSelectTheme}
                  onChangeShader={handleChangeShader}
                  onChangeAppearance={handleChangeAppearance}
                  onSaveCustomTheme={handleSaveCustomTheme}
                  onDeleteCustomTheme={handleDeleteCustomTheme}
                />
              )}

              {activeNav === "settings" && (
                <SettingsView
                  lyricsChords={state.lyricsChords}
                  autoRadio={state.accounts.autoRadio}
                  performanceMode={state.appearance.performanceMode}
                  onChangeLyricsChords={handleChangeLyricsChords}
                  onToggleAutoRadio={handleToggleAutoRadio}
                  onChangePerformanceMode={handleChangePerformanceMode}
                  onTrimMemoryNow={handleTrimMemoryNow}
                  onNavigate={setActiveNav}
                  accountStatus={accountStatus}
                  accountSyncing={accountSyncing}
                  onOpenAccount={handleOpenAccount}
                  onSyncAccountNow={handleSyncAccountNow}
                  onSignOutAccount={handleSignOutFromSettings}
                />
              )}
            </Suspense>
          </div>
        </main>
      </div>

      <TransportDock
        audio={audio}
        currentTrack={currentTrack}
        activeQualityLabel={activeQualityLabel}
        playing={audioSnap.playing}
        buffering={audioSnap.buffering || resolvingId !== null}
        duration={audioSnap.duration}
        volume={state.volume}
        muted={state.muted}
        shuffle={state.shuffle}
        repeat={state.repeat}
        isFavorite={currentTrack ? favoriteIds.has(currentTrack.id) : false}
        proxyBase={proxyBase}
        onTogglePlay={handleTogglePlay}
        onNext={handleNext}
        onPrev={handlePrev}
        onSeek={handleSeek}
        onVolumeChange={handleVolumeChange}
        onToggleMute={handleToggleMute}
        onToggleShuffle={handleToggleShuffle}
        onCycleRepeat={handleCycleRepeat}
        onToggleFavorite={handleToggleCurrentFavorite}
        onOpenSources={handleOpenSourcePicker}
        onOpenStage={handleOpenStage}
        onOpenEq={handleOpenEq}
        onOpenQueue={handleOpenQueue}
        sleepRemainingSec={sleepRemainingSec}
        onCycleSleepTimer={handleCycleSleepTimer}
        activeNav={activeNav}
        suspended={stageOpen}
      />

      {paletteOpen && (
        <Suspense fallback={null}>
          <CommandPalette
            open={paletteOpen}
            onClose={handleClosePalette}
            actions={paletteActions}
          />
        </Suspense>
      )}

      {accountModalOpen && (
        <Suspense fallback={null}>
          <AccountModal
            open={accountModalOpen}
            initialTab={accountModalTab}
            status={accountStatus}
            hasGuestData={hasGuestData}
            syncing={accountSyncing}
            onClose={handleCloseAccount}
            onAuthComplete={handleAccountAuthComplete}
            onSyncComplete={applySyncResult}
            onStatusChange={handleAccountStatusChange}
          />
        </Suspense>
      )}

      {stageMounted && (
        <Suspense fallback={null}>
          <FullscreenStage
            audio={audio}
            open={stageOpen}
            onClose={handleCloseStage}
            currentTrack={currentTrack}
            activeQualityLabel={activeQualityLabel}
            playing={audioSnap.playing}
            buffering={audioSnap.buffering || resolvingId !== null}
            duration={audioSnap.duration}
            volume={state.volume}
            muted={state.muted}
            shuffle={state.shuffle}
            repeat={state.repeat}
            isFavorite={currentTrack ? favoriteIds.has(currentTrack.id) : false}
            proxyBase={proxyBase}
            activeThemeName={activeTheme.name}
            activeShaderName={activeShaderPreset.name}
            shaderPaused={state.shader.paused}
            stageBackdropMode={stageBackdropMode}
            stageMatchCover={stageMatchCover}
            lyrics={lyrics}
            lyricsLoading={lyricsLoading}
            lyricsSettled={!lyricsLoading && lyricsTrackId === (currentTrack?.id ?? null)}
            lyricsError={lyricsError}
            lyricsChords={state.lyricsChords}
            chordChart={chordChart}
            chordLoading={chordLoading}
            chordError={chordError}
            queue={queue}
            queueIndex={queueIndex}
            autoRadio={state.accounts.autoRadio}
            sleepRemainingSec={sleepRemainingSec}
            registerVisualTick={registerStageVisualTick}
            getAudioFrame={getAudioFrame}
            onTogglePlay={handleTogglePlay}
            onNext={handleNext}
            onPrev={handlePrev}
            onSeek={handleSeek}
            onVolumeChange={handleVolumeChange}
            onToggleMute={handleToggleMute}
            onToggleShuffle={handleToggleShuffle}
            onCycleRepeat={handleCycleRepeat}
            onToggleFavorite={handleToggleCurrentFavorite}
            onOpenSources={handleOpenSourcePicker}
            onPlayQueueIndex={handlePlayQueueIndex}
            onToggleAutoRadio={handleToggleAutoRadio}
            onCycleSleepTimer={handleCycleSleepTimer}
            onCycleTheme={cycleTheme}
            onCycleShader={cycleShader}
            onToggleShaderPause={handleToggleShaderPause}
            onSetStageBackdropMode={handleSetStageBackdropMode}
            onToggleStageMatchCover={handleToggleStageMatchCover}
            onRetryLyrics={handleRetryLyrics}
            onChangeLyricsChords={handleChangeLyricsChords}
            onSelectChordVersion={handleSelectChordVersion}
            onSearchCustomChordChart={handleSearchCustomChordChart}
          />
        </Suspense>
      )}

      {/* Switch Audio Source Popover */}
      {sourcePickerOpen && currentTrack && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Switch Audio Source"
          className="modal-backdrop"
          onClick={() => setSourcePickerOpen(false)}
        >
          <div
            className="glass-panel glass-panel--solid modal-dialog source-picker-dialog"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="source-picker-dialog__head">
              <div className="source-picker-dialog__copy">
                <div className="source-picker-dialog__title">Switch Audio Source</div>
                <div className="source-picker-dialog__sub">
                  {currentTrack.title} — {currentTrack.artist}
                </div>
              </div>
              <button
                type="button"
                className="icon-circle icon-circle--sm"
                onClick={() => setSourcePickerOpen(false)}
                aria-label="Close source picker"
              >
                <X size={15} />
              </button>
            </div>

            <div className="preset-pills-row">
              {(() => {
                const disabled = new Set(
                  state.accounts.disabledProviders.map((d) => d.toLowerCase()),
                );
                const hasJamendo = state.accounts.jamendoClientId.trim().length > 0;
                const base = [
                  "youtube",
                  "soundcloud",
                  "jiosaavn",
                  "audius",
                  "archive",
                  ...(hasJamendo ? ["jamendo"] : []),
                ].filter((p) => !disabled.has(p));
                if (!disabled.has("youtube")) base.push("youtube_embed");
                return base;
              })().map((prov) => (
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
                  {Array.from({ length: 4 }).map((_, i) => (
                    <div key={i} className="skeleton-row" />
                  ))}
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
                      void playFromQueueIndex(curIdx, replaced, true, undefined, resumeSec);
                    }}
                  >
                    <div className="track-primary">
                      <div className="track-title">{cand.title}</div>
                      <div className="track-artist">{cand.artist}</div>
                    </div>
                    <span className="provider-pill">{providerLabel(cand.provider)}</span>
                    <span className="mono-num track-duration">
                      {cand.durationMs > 0 ? formatClock(cand.durationMs, true) : "—"}
                    </span>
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
          onMouseEnter={() => {
            toastHoverRef.current = true;
          }}
          onMouseLeave={() => {
            toastHoverRef.current = false;
            scheduleToastDismiss(2200);
          }}
        >
          <span className="toast-pill__body">{toast.msg}</span>
          <button
            type="button"
            className="toast-pill__dismiss"
            onClick={dismissToast}
            aria-label="Dismiss notification"
          >
            <X size={14} />
          </button>
        </div>
      )}
    </div>
  );
}
