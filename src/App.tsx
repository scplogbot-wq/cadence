import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { Radio, X } from "lucide-react";
import {
  AppearanceConfig,
  CustomThemePreset,
  DEFAULT_PERSISTED_STATE,
  FeedShelf,
  fetchAudiusTrending,
  fetchFeaturedRadio,
  fetchLyrics,
  fetchStatsFmCharts,
  fetchStatsFmDashboard,
  fetchYouTubeHomeFeed,
  fetchYouTubeUpNext,
  findAlternateSources,
  getProxyBaseUrl,
  ImportedPlaylist,
  importPlaylistUrl,
  isTauriRuntime,
  LinkedAccounts,
  loadPersistedState,
  LyricsData,
  PersistedState,
  prefetchTrackStream,
  ProviderKind,
  quitApp,
  resolveArtworkUrl,
  resolveCorsArtworkUrl,
  resolveTrackStream,
  savePersistedState,
  searchTracks,
  StatsFmDashboard,
  Track,
  trimRuntimeMemory,
} from "./api/bridge";
import { AudioEngine } from "./audio/AudioEngine";
import { NavSection, SidebarRail } from "./components/SidebarRail";
import { TitleBar } from "./components/TitleBar";
import { TransportDock } from "./components/TransportDock";
import { SHADER_PRESETS, ShaderEngine } from "./shaders/ShaderEngine";
import {
  applyAccentOverride,
  applyThemeCssVars,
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

// Code-split secondary views, stage sheet & command palette so startup JS stays minimal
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
    window.localStorage.setItem(
      DISCOVER_CACHE_KEY,
      JSON.stringify({ ts: Date.now(), charts, ytShelves }),
    );
  } catch {
    // Ignore storage quota errors
  }
}

function getShaderScale(mode: AppearanceConfig["performanceMode"], stageOpen: boolean): number {
  if (mode === "eco") return stageOpen ? 0.90 : 0.45;
  if (mode === "ultra") return stageOpen ? 1.25 : 0.88;
  return stageOpen ? 1.08 : 0.54;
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
  const [proxyBase, setProxyBase] = useState("");
  const [activeNav, setActiveNav] = useState<NavSection>("discover");
  const [stageOpen, setStageOpen] = useState(false);
  const [stageEverOpened, setStageEverOpened] = useState(false);

  // Audio discrete playback snapshot (does NOT fire on 4Hz timeupdate ticks!)
  const [audioSnap, setAudioSnap] = useState(() => audio.getSnapshot());
  const [queue, setQueue] = useState<Track[]>([]);
  const [queueIndex, setQueueIndex] = useState(-1);
  const [history, setHistory] = useState<Track[]>([]);
  const [resolvingId, setResolvingId] = useState<string | null>(null);
  const [activeQualityLabel, setActiveQualityLabel] = useState("");

  // Source Switcher drawer state
  const [sourcePickerOpen, setSourcePickerOpen] = useState(false);
  const [altSources, setAltSources] = useState<Track[]>([]);
  const [altSourcesLoading, setAltSourcesLoading] = useState(false);

  // Auto-Radio & Synced Lyrics state
  const [autoRadioLoading, setAutoRadioLoading] = useState(false);
  const [lyrics, setLyrics] = useState<LyricsData | null>(null);
  const [lyricsLoading, setLyricsLoading] = useState(false);

  // Discover Feeds & Search (Audius & Radio load lazily only when their tab is opened!)
  const [searchQuery, setSearchQuery] = useState("");
  const [submittedQuery, setSubmittedQuery] = useState("");
  const [providerFilter, setProviderFilter] = useState<ProviderKind | "all">("all");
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
  const statsBootFetchedRef = useRef(false);

  // Chameleon live theme override, Sleep Timer, Command Palette
  const [chameleonTheme, setChameleonTheme] = useState<ThemeWorld | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [sleepEndsAt, setSleepEndsAt] = useState<number | null>(null);
  const [sleepRemainingSec, setSleepRemainingSec] = useState<number | null>(null);
  const prefetchedTrackIdRef = useRef<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const toastTimer = useRef<number | null>(null);
  const playRequestIdRef = useRef(0);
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
  const queueRef = useRef(queue);
  queueRef.current = queue;
  const queueIndexRef = useRef(queueIndex);
  queueIndexRef.current = queueIndex;
  const autoRadioInFlightRef = useRef(false);
  const stageOpenRef = useRef(stageOpen);
  stageOpenRef.current = stageOpen;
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

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 3600);
  }, []);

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
    const base =
      state.themeId === "chameleon" && chameleonTheme
        ? chameleonTheme
        : getThemeById(state.themeId, state.appearance.customThemes);
    return state.appearance.customAccent
      ? applyAccentOverride(base, state.appearance.customAccent)
      : base;
  }, [state.themeId, chameleonTheme, state.appearance.customThemes, state.appearance.customAccent]);

  const activeShaderPreset = useMemo(
    () => SHADER_PRESETS.find((s) => s.id === state.shader.id) ?? SHADER_PRESETS[0],
    [state.shader.id],
  );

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
      if (tab === "audius") loadAudiusFeed();
      if (tab === "radio") loadRadioFeed();
    },
    [loadAudiusFeed, loadRadioFeed],
  );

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

  // 1. Hydrate persisted state and stale-while-revalidate Discover feeds (lazy proxy startup!)
  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const saved = await loadPersistedState();
        if (!active) return;
        setState(saved);
        audio.setVolume(saved.volume, saved.muted);
        audio.setEq(saved.eq.enabled, saved.eq.bands);
        audio.setDspOptions({
          limiter: saved.eq.limiter,
          spatialWidth: saved.eq.spatialWidth,
          playbackRate: saved.eq.playbackRate,
          preservesPitch: saved.eq.preservesPitch,
          crossfadeSec: saved.eq.crossfadeSec,
        });
        setHydrated(true);
      } catch {
        if (active) setHydrated(true);
      }
    })();

    const cached = initialDiscoverRef.current;
    const isFresh =
      cached !== null &&
      cached !== undefined &&
      cached.charts.length > 0 &&
      Date.now() - cached.ts < DISCOVER_FRESH_MS;
    if (!isFresh) {
      refreshDiscoverFeeds(Boolean(cached && cached.charts.length > 0));
    }

    return () => {
      active = false;
    };
  }, [audio, refreshDiscoverFeeds]);

  // 1b. Defer 6-request stats.fm dashboard hydration until idle (2.5s) or immediately when stats.fm tab opens
  useEffect(() => {
    if (!hydrated || !state.statsfmHandle || statsDashboard || statsBootFetchedRef.current) return;
    let cancelled = false;
    const runFetch = () => {
      if (cancelled || statsBootFetchedRef.current) return;
      statsBootFetchedRef.current = true;
      setStatsLoading(true);
      fetchStatsFmDashboard(state.statsfmHandle, statsRange, state.statsfmToken)
        .then((dash) => {
          if (cancelled) return;
          setStatsDashboard(dash);
          setCachedStatsProfile({ handle: state.statsfmHandle, profile: dash.profile });
          saveCachedStatsFmProfile(state.statsfmHandle, dash.profile);
        })
        .catch((err) => {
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

  // 2. Debounced persistence write + boot snapshot + flush on window close
  useEffect(() => {
    if (!hydrated) return;
    const id = window.setTimeout(() => {
      saveBootSnapshot(state.themeId, state.shader, state.appearance);
      void savePersistedState(state);
    }, 800);
    return () => window.clearTimeout(id);
  }, [state, hydrated]);

  useEffect(() => {
    const handleUnload = () => {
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

  // 4. Chameleon album-art color extraction (lazily boots loopback proxy only if Chameleon is active)
  useEffect(() => {
    if (state.themeId !== "chameleon" || !currentTrack?.artworkUrl) {
      setChameleonTheme(null);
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
      const url = resolveCorsArtworkUrl(currentTrack.artworkUrl, base);
      const derived = await extractAlbumTheme(url, getThemeById("obsidian-ember"));
      if (!cancelled) setChameleonTheme(derived);
    })();
    return () => {
      cancelled = true;
    };
  }, [state.themeId, currentTrack?.artworkUrl, proxyBase]);

  // 5. Auto-fetch live synced lyrics whenever current track changes
  useEffect(() => {
    if (!currentTrack || currentTrack.provider === "radio") {
      setLyrics(null);
      setLyricsLoading(false);
      return;
    }
    let cancelled = false;
    setLyricsLoading(true);
    fetchLyrics(
      currentTrack.title,
      currentTrack.artist,
      currentTrack.album || undefined,
      currentTrack.durationMs || undefined,
    )
      .then((res) => {
        if (!cancelled) setLyrics(res);
      })
      .catch(() => {
        if (!cancelled) setLyrics(null);
      })
      .finally(() => {
        if (!cancelled) setLyricsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [currentTrack?.id]);

  // 6. Dual-Mode Adaptive WebGL2 Shader Scheduler (60fps active, Eco 30fps, timer-paced idle, 0% unfocused/hidden CPU)
  useEffect(() => {
    const canvas = shaderCanvasRef.current;
    if (!canvas) return;
    const engine = new ShaderEngine(canvas);
    shaderEngineRef.current = engine;

    engine.setActiveShader(stateRef.current.shader.id);
    engine.setColors(activeTheme.shaderColors, activeTheme.polarity);

    const mediaReduce = window.matchMedia("(prefers-reduced-motion: reduce)");
    let rafId = 0;
    let timerId = 0;
    let hiddenSuspendTimer = 0;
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

    // Targeted non-inherited Beat Motion element cache (zero full-DOM style invalidation on .app-shell)
    let playCapEl: HTMLElement | null = null;
    let dockArtEl: HTMLElement | null = null;
    let dockEl: HTMLElement | null = null;
    let badgeEl: HTMLElement | null = null;
    let sidebarEl: HTMLElement | null = null;
    let mainStageEl: HTMLElement | null = null;
    let activeNavEl: HTMLElement | null = null;
    let activeRowEl: HTMLElement | null = null;

    const refreshBeatTargets = () => {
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
        activeNavEl = root.querySelector(".nav-item--active");
      }
      if (!activeRowEl || !activeRowEl.isConnected || !activeRowEl.classList.contains("track-row--active")) {
        if (activeRowEl && activeRowEl.isConnected) activeRowEl.style.removeProperty("--beat");
        activeRowEl = root.querySelector(".track-row--active");
      }
    };

    const writeBeatTargets = (beatVal: string, bassVal: string, includeBounce: boolean) => {
      refreshBeatTargets();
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

    const scheduleNext = (now: number) => {
      if (document.hidden || engine.isStaticIdle(mediaReduce.matches)) {
        if (!audio.isPlaying()) resetBeatVars();
        return;
      }

      const playing = audio.isPlaying();
      const transitioning = engine.isTransitioning();

      if (!windowFocused) {
        if (!playing && !transitioning) {
          resetBeatVars();
          return;
        }
        timerId = window.setTimeout(scheduleRaf, 250);
        return;
      }

      const mode = perfModeRef.current;
      const idleAge = now - lastInteractionMs;
      const activeMotion =
        playing ||
        stageOpenRef.current ||
        transitioning ||
        idleAge < 850 ||
        mode === "ultra";

      if (activeMotion) {
        if (mode === "eco" && !stageOpenRef.current && !transitioning && idleAge >= 850) {
          timerId = window.setTimeout(scheduleRaf, 33);
        } else {
          rafId = requestAnimationFrame(frameLoop);
        }
      } else if (idleAge < 2600) {
        // ProMotion-style smooth ease-out settle before resting at 0% idle GPU/CPU
        timerId = window.setTimeout(scheduleRaf, mode === "eco" ? 56 : 42);
      } else {
        resetBeatVars();
      }
      // Once idle > 2.6s while paused and untouched, rest at 0fps; any input or Play wakes on frame 0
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

    const markInteraction = () => {
      lastInteractionMs = performance.now();
      if (windowFocused) wakeLoop();
    };

    const frameLoop = (now: number) => {
      rafId = 0;
      if (document.hidden) return;

      const rawDt = Math.max(0.001, (now - lastDrawTime) / 1000);
      lastDrawTime = now;

      // Update Liquid Glass specular catchlight on a dedicated compositor-only layer (zero panel tile repaints)
      if (ptrDirty && materialRef.current !== "solid" && pointerGlowRef.current) {
        const gx = (ptrX * viewW - 260).toFixed(1);
        const gy = (ptrY * viewH - 260).toFixed(1);
        pointerGlowRef.current.style.transform = `translate3d(${gx}px, ${gy}px, 0)`;
        ptrDirty = false;
      }

      const audioFrame = audio.sampleAudioFrame(rawDt);
      const mode = perfModeRef.current;
      const idleAge = now - lastInteractionMs;
      let dtScale = 1.0;
      if (
        !audio.isPlaying() &&
        !stageOpenRef.current &&
        !engine.isTransitioning() &&
        mode !== "ultra" &&
        idleAge > 850
      ) {
        const t = Math.min(1, (idleAge - 850) / 1750);
        dtScale = (1 - t) * (1 - t);
      }
      engine.render(rawDt * dtScale, audioFrame, mediaReduce.matches);

      // Drive targeted non-inherited GPU-composited UI Beat Motion (zero full-DOM style recalc, skipped while stage is open)
      const bm = beatMotionRef.current;
      if (!stageOpenRef.current && bm !== "off" && !mediaReduce.matches && audioFrame.fftActive) {
        const mult = bm === "subtle" ? 0.45 : bm === "bounce" ? 1.55 : 1.0;
        const targetBeat = Math.min(1, (audioFrame.beatPulse * 0.8 + audioFrame.bass * 0.45) * mult);
        const targetBass = Math.min(1, audioFrame.bass * mult);
        const attack = targetBeat > smoothBeat ? 0.55 : 0.16;
        smoothBeat += (targetBeat - smoothBeat) * attack;
        smoothBass += (targetBass - smoothBass) * 0.28;
        writeBeatTargets(smoothBeat.toFixed(2), smoothBass.toFixed(2), bm === "bounce");
      } else {
        resetBeatVars();
      }

      scheduleNext(now);
    };

    engine.setOnDirty(() => {
      lastInteractionMs = performance.now();
      wakeLoop();
    });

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
      if (engine.isStaticIdle(mediaReduce.matches) && materialRef.current === "solid") {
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
    };
    const handleBlur = () => {
      windowFocused = false;
      if (!audio.isPlaying() && !engine.isTransitioning()) {
        clearScheduled();
        resetBeatVars();
      }
    };
    window.addEventListener("focus", handleFocus);
    window.addEventListener("blur", handleBlur);

    const handleVisibility = () => {
      if (document.hidden) {
        clearScheduled();
        audio.setVisualsActive(false);
        if (!audio.isPlaying()) resetBeatVars();
        if (hydratedRef.current) {
          const cur = stateRef.current;
          saveBootSnapshot(cur.themeId, cur.shader, cur.appearance);
          void savePersistedState(cur);
        }
        if (hiddenSuspendTimer !== 0) window.clearTimeout(hiddenSuspendTimer);
        hiddenSuspendTimer = window.setTimeout(() => {
          hiddenSuspendTimer = 0;
          if (document.hidden) {
            engine.suspendBackbuffer();
            void trimRuntimeMemory(true);
          }
        }, 3000);
      } else {
        if (hiddenSuspendTimer !== 0) {
          window.clearTimeout(hiddenSuspendTimer);
          hiddenSuspendTimer = 0;
        }
        void trimRuntimeMemory(false);
        audio.setVisualsActive(!shaderPausedRef.current || stageOpenRef.current);
        if (engine.resumeBackbuffer()) {
          engine.render(0, audio.sampleAudioFrame(0), mediaReduce.matches);
        }
        markInteraction();
      }
    };
    document.addEventListener("visibilitychange", handleVisibility);

    const handleReduceMotionChange = () => {
      if (mediaReduce.matches) resetBeatVars();
      wakeLoop();
    };
    mediaReduce.addEventListener("change", handleReduceMotionChange);

    const unsubAudioWake = audio.subscribe(() => {
      if (audio.isPlaying()) markInteraction();
      else if (!windowFocused || document.hidden) resetBeatVars();
    });

    wakeLoop();

    return () => {
      clearScheduled();
      if (hiddenSuspendTimer !== 0) window.clearTimeout(hiddenSuspendTimer);
      unsubAudioWake();
      engine.setOnDirty(undefined);
      mediaReduce.removeEventListener("change", handleReduceMotionChange);
      document.removeEventListener("visibilitychange", handleVisibility);
      window.removeEventListener("focus", handleFocus);
      window.removeEventListener("blur", handleBlur);
      window.removeEventListener("resize", handleResize);
      window.removeEventListener("pointermove", handlePointer);
      window.removeEventListener("pointerdown", markInteraction);
      window.removeEventListener("wheel", markInteraction);
      window.removeEventListener("keydown", markInteraction);
      engine.dispose();
      shaderEngineRef.current = null;
    };
  }, [audio]);

  useEffect(() => {
    const engine = shaderEngineRef.current;
    if (!engine) return;
    engine.setActiveShader(state.shader.id);
    engine.setConfig({
      reactivity: state.shader.reactivity,
      speed: state.shader.speed,
      calm: stageOpen ? 0.22 : state.shader.calm,
      paused: state.shader.paused,
    });
    engine.resize(
      window.innerWidth,
      window.innerHeight,
      getShaderScale(state.appearance.performanceMode, stageOpen),
    );
    audio.setVisualsActive(!document.hidden && (!state.shader.paused || stageOpen));
  }, [audio, state.shader, state.appearance.performanceMode, stageOpen]);

  // 7. Subscribe to discrete AudioEngine state changes (NOT timeupdate ticks)
  useEffect(() => {
    return audio.subscribe(() => setAudioSnap(audio.getSnapshot()));
  }, [audio]);

  // 7b. Gapless Next-Track Pre-Resolution (warms Rust StreamCache once track passes 70%)
  useEffect(() => {
    prefetchedTrackIdRef.current = null;
    if (queueIndex < 0 || queue.length === 0 || state.repeat === "one" || state.shuffle) return;
    const nextIdx =
      queueIndex + 1 < queue.length
        ? queueIndex + 1
        : state.repeat === "all" && queue.length > 1
          ? 0
          : -1;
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
    ) => {
      const list = listOverride ?? queueRef.current;
      if (index < 0 || index >= list.length) return;
      const target = list[index];
      const reqId = ++playRequestIdRef.current;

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
      setResolvingId(target.id);
      setActiveQualityLabel("");
      audio.stop();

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
          : ["youtube", "soundcloud", "jiosaavn", "audius"]
      ).filter((p) => {
        const low = p.toLowerCase();
        if (disabled.has(low)) return false;
        if (low === "jamendo" && !hasJamendoKey) return false;
        return true;
      });

      const tryStream = async (
        prov: string | undefined,
        refresh: boolean,
      ): Promise<{ ok: true } | { ok: false; stage: "resolve" | "play"; resolvedProvider?: string; error: string }> => {
        let stream;
        try {
          stream = await resolveTrackStream(target, refresh, prov);
        } catch (err) {
          return {
            ok: false,
            stage: "resolve",
            error: err instanceof Error ? err.message : String(err),
          };
        }
        if (reqId !== playRequestIdRef.current) return { ok: true };
        setActiveQualityLabel(stream.qualityLabel || providerLabel(stream.resolvedProvider));
        try {
          await audio.playStream(stream.proxyUrl, stream.isHls);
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
        setResolvingId((prev) => (prev === target.id ? null : prev));
        return;
      }

      let lastErr = first.error;
      // If Rust resolved a stream whose playback failed (e.g. expired CDN / decode error), fail over across remaining enabled providers
      if (!preferredProvider && target.provider !== "radio" && first.stage === "play") {
        const failedProv = first.resolvedProvider?.toLowerCase();
        for (const prov of fallbackOrder) {
          if (reqId !== playRequestIdRef.current) return;
          if (prov.toLowerCase() === failedProv) continue;
          const retry = await tryStream(prov, true);
          if (reqId !== playRequestIdRef.current) return;
          if (retry.ok) {
            setResolvingId((prev) => (prev === target.id ? null : prev));
            return;
          }
          if (retry.stage === "play") {
            lastErr = retry.error;
          }
        }
      }

      if (reqId !== playRequestIdRef.current) return;
      audio.stop();
      setActiveQualityLabel("");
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
      if (curQueue.length === 0) return;
      if (allowRepeatOne && state.repeat === "one") {
        audio.seek(0);
        void audio.resume();
        return;
      }
      if (state.shuffle && curQueue.length > 1) {
        let nextIdx = Math.floor(Math.random() * curQueue.length);
        if (nextIdx === queueIndex) nextIdx = (queueIndex + 1) % curQueue.length;
        void playFromQueueIndex(nextIdx);
        return;
      }
      const nextIdx = queueIndex + 1;
      if (nextIdx < curQueue.length) {
        void playFromQueueIndex(nextIdx);
      } else if (state.repeat === "all") {
        void playFromQueueIndex(0);
      } else if (state.accounts.autoRadio && currentTrack) {
        void appendAutoRadioTracks(currentTrack, true);
      }
    },
    [
      queueIndex,
      state.repeat,
      state.shuffle,
      state.accounts.autoRadio,
      currentTrack,
      audio,
      playFromQueueIndex,
      appendAutoRadioTracks,
    ],
  );

  const handleNext = useCallback(() => advanceQueue(false), [advanceQueue]);
  const handleTrackEnded = useCallback(() => advanceQueue(true), [advanceQueue]);

  const handlePrev = useCallback(() => {
    if (audio.getCurrentTime() > 4) {
      audio.seek(0);
      return;
    }
    if (queueIndex > 0) {
      void playFromQueueIndex(queueIndex - 1);
    } else if (queue.length > 0 && state.repeat === "all") {
      void playFromQueueIndex(queue.length - 1);
    } else if (queueIndex === 0) {
      audio.seek(0);
    }
  }, [audio, queueIndex, queue.length, state.repeat, playFromQueueIndex]);

  const handleTogglePlay = useCallback(() => {
    const snap = audio.getSnapshot();
    if (snap.playing) {
      audio.pause();
    } else if (currentTrack) {
      if (!audio.hasSource() || snap.error) {
        void playFromQueueIndex(queueIndex, undefined, Boolean(snap.error));
      } else {
        void audio.resume();
      }
    } else if (charts.length > 0) {
      void playFromQueueIndex(0, charts);
    }
  }, [audio, currentTrack, queueIndex, charts, playFromQueueIndex]);

  useEffect(() => {
    const unsubEnded = audio.onEnded(handleTrackEnded);
    const unsubError = audio.onError((msg) => showToast(msg));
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
  }, [audio, handleTrackEnded, handleTogglePlay, handleNext, handlePrev, showToast]);

  const trayHandlersRef = useRef({
    togglePlay: handleTogglePlay,
    next: handleNext,
    prev: handlePrev,
  });
  trayHandlersRef.current = {
    togglePlay: handleTogglePlay,
    next: handleNext,
    prev: handlePrev,
  };

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let active = true;
    let unlisten: (() => void) | undefined;
    void listen<string>("cadence://tray-action", (event) => {
      if (event.payload === "toggle-play") trayHandlersRef.current.togglePlay();
      else if (event.payload === "next") trayHandlersRef.current.next();
      else if (event.payload === "prev") trayHandlersRef.current.prev();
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
      const effFilter = filterOverride ?? providerFilter;
      const reqId = ++searchReqIdRef.current;
      if (filterOverride) setProviderFilter(filterOverride);
      if (!keepInput) setSearchQuery(q);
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
        const rows = await searchTracks(q, effFilter, reqId);
        if (reqId === searchReqIdRef.current) {
          setSearchResults(rows);
          if (rows.length > 0) {
            const cache = searchCacheRef.current;
            cache.delete(cacheKey);
            cache.set(cacheKey, { ts: Date.now(), rows });
            if (cache.size > 32) {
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
    [providerFilter, handleClearSearch],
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

  const handleUpdateAccounts = useCallback(async (nextAccounts: LinkedAccounts): Promise<void> => {
    searchCacheRef.current.clear();
    const nextState: PersistedState = { ...stateRef.current, accounts: nextAccounts };
    stateRef.current = nextState;
    setState(nextState);
    try {
      await savePersistedState(nextState);
    } catch {
      // Debounced write will retry
    }
  }, []);

  const handleToggleFavorite = useCallback(
    (track: Track) => {
      const exists = stateRef.current.favorites.some((f) => f.id === track.id);
      setState((prev) => ({
        ...prev,
        favorites: exists
          ? prev.favorites.filter((f) => f.id !== track.id)
          : [track, ...prev.favorites.filter((f) => f.id !== track.id)],
      }));
      showToast(
        exists ? `Removed "${track.title}" from Favorites` : `Saved "${track.title}" to Favorites`,
      );
    },
    [showToast],
  );

  const handleAddToPlaylist = useCallback(
    (track: Track) => {
      const curPlaylists = stateRef.current.playlists;
      if (curPlaylists.length === 0) {
        const created = {
          id: nextPlaylistId(),
          name: "Saved Mix",
          createdAt: new Date().toISOString(),
          tracks: [track],
        };
        setState((prev) => ({ ...prev, playlists: [created, ...prev.playlists] }));
        showToast(`Added "${track.title}" to Saved Mix`);
        return;
      }
      const first = curPlaylists[0];
      if (first.tracks.some((t) => t.id === track.id)) {
        showToast(`Already in "${first.name}"`);
        return;
      }
      setState((prev) => ({
        ...prev,
        playlists: prev.playlists.map((pl) =>
          pl.id === first.id ? { ...pl, tracks: [...pl.tracks, track] } : pl,
        ),
      }));
      showToast(`Added "${track.title}" to ${first.name}`);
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
    const idx = SHADER_PRESETS.findIndex((s) => s.id === cur.shader.id);
    const next = SHADER_PRESETS[(idx + 1) % SHADER_PRESETS.length];
    setState((prev) => ({ ...prev, shader: { ...prev.shader, id: next.id } }));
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
    setStageEverOpened(true);
    setStageOpen(true);
  }, []);
  const handleCloseStage = useCallback(() => setStageOpen(false), []);
  const handleOpenEq = useCallback(() => setActiveNav("equalizer"), []);
  const handleOpenQueue = useCallback(() => setActiveNav("queue"), []);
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
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || targetEl?.isContentEditable) {
        if (e.key === "Escape") targetEl?.blur();
        return;
      }

      if (e.key === "Escape") {
        if (paletteOpen) setPaletteOpen(false);
        else if (sourcePickerOpen) setSourcePickerOpen(false);
        else if (stageOpen) setStageOpen(false);
        return;
      }

      // Don't fire background transport/navigation shortcuts while a modal dialog is open
      if (paletteOpen || sourcePickerOpen) return;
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
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        audio.seek(audio.getCurrentTime() + 5);
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        audio.seek(Math.max(0, audio.getCurrentTime() - 5));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        const nextVol = Math.min(1, stateRef.current.volume + 0.05);
        audio.setVolume(nextVol, false);
        setState((prev) => ({ ...prev, volume: nextVol, muted: false }));
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        const nextVol = Math.max(0, stateRef.current.volume - 0.05);
        audio.setVolume(nextVol, stateRef.current.muted);
        setState((prev) => ({ ...prev, volume: nextVol }));
      } else if (lower === "m") {
        handleToggleMute();
      } else if (lower === "f") {
        setStageEverOpened(true);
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
    ];
    const items: PaletteAction[] = [
      ...navItems.map((n) => ({
        id: `nav-${n.id}`,
        label: n.label,
        category: "Navigate",
        run: () => setActiveNav(n.id),
      })),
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
            shader: th.id === "chameleon" ? prev.shader : { ...prev.shader, id: th.defaultShader },
          }));
          showToast(`Theme: ${th.name}`);
        },
      })),
      ...SHADER_PRESETS.map((sh) => ({
        id: `shader-${sh.id}`,
        label: `Shader: ${sh.name}`,
        category: "Shader",
        hint: sh.description,
        run: () => {
          setState((prev) => ({ ...prev, shader: { ...prev.shader, id: sh.id } }));
          showToast(`Shader: ${sh.name}`);
        },
      })),
      {
        id: "app-quit",
        label: "Quit Cadence",
        category: "App",
        hint: "Exit completely from system tray",
        run: () => {
          if (hydratedRef.current) {
            void savePersistedState(stateRef.current);
          }
          void quitApp();
        },
      },
    ];
    return items;
  }, [paletteOpen, state.appearance.customThemes, audio, handleOpenStage, setSleepTimerMinutes, showToast]);

  const handleOpenPalette = useCallback(() => setPaletteOpen(true), []);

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
        <canvas ref={shaderCanvasRef} />
      </div>
      <div ref={pointerGlowRef} className="glass-pointer-glow" aria-hidden="true" />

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
      />

      <div className="workspace-body">
        <SidebarRail
          active={activeNav}
          onSelect={setActiveNav}
          queueCount={queue.length}
          favoritesCount={state.favorites.length}
          linkedAccountsCount={linkedAccountsCount}
          statsfmProfile={
            statsDashboard?.profile ??
            (cachedStatsProfile && cachedStatsProfile.handle === state.statsfmHandle
              ? cachedStatsProfile.profile
              : null)
          }
          statsfmCurrent={statsDashboard?.currentlyPlaying ?? null}
          linkedHandle={state.statsfmHandle}
          proxyBase={proxyBase}
        />

        <main className="glass-panel main-stage">
          <div className="scroll-region">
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
                  onLinkAccount={(handle, token) => void loadStatsFm(handle, token, statsRange)}
                  onUnlinkAccount={() => {
                    statsBootFetchedRef.current = false;
                    setStatsDashboard(null);
                    setCachedStatsProfile(null);
                    saveCachedStatsFmProfile("", null);
                    setStatsError(null);
                    setState((prev) => ({ ...prev, statsfmHandle: "", statsfmToken: "" }));
                    showToast("Unlinked stats.fm account");
                  }}
                  onRangeChange={(nextRange) => {
                    setStatsRange(nextRange);
                    if (state.statsfmHandle) {
                      void loadStatsFm(state.statsfmHandle, state.statsfmToken, nextRange);
                    }
                  }}
                  onRefresh={() => {
                    if (state.statsfmHandle) {
                      void loadStatsFm(state.statsfmHandle, state.statsfmToken, statsRange);
                    }
                  }}
                  onPlayTrack={handlePlayTrack}
                  onAddToQueue={handleAddToQueue}
                  onToggleFavorite={handleToggleFavorite}
                  onAddToPlaylist={handleAddToPlaylist}
                  onSearchArtistOrAlbum={(q) => void runSearch(q)}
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
                  onQuickSearch={(q) => void runSearch(q)}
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
                  onCreatePlaylist={(name) => {
                    const id = nextPlaylistId();
                    setState((prev) => ({
                      ...prev,
                      playlists: [
                        {
                          id,
                          name,
                          createdAt: new Date().toISOString(),
                          tracks: [],
                        },
                        ...prev.playlists,
                      ],
                    }));
                    showToast(`Created playlist "${name}"`);
                    return id;
                  }}
                  onDeletePlaylist={(id) => {
                    setState((prev) => ({
                      ...prev,
                      playlists: prev.playlists.filter((p) => p.id !== id),
                    }));
                    showToast("Deleted playlist");
                  }}
                  onImportPlaylistUrl={handleImportPlaylistUrl}
                  onRemoveFromPlaylist={(playlistId, trackIndex) => {
                    setState((prev) => ({
                      ...prev,
                      playlists: prev.playlists.map((pl) =>
                        pl.id === playlistId
                          ? { ...pl, tracks: pl.tracks.filter((_, idx) => idx !== trackIndex) }
                          : pl,
                      ),
                    }));
                  }}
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
                  history={history}
                  proxyBase={proxyBase}
                  autoRadio={state.accounts.autoRadio}
                  autoRadioLoading={autoRadioLoading}
                  lyrics={lyrics}
                  lyricsLoading={lyricsLoading}
                  onToggleAutoRadio={() => {
                    setState((prev) => ({
                      ...prev,
                      accounts: { ...prev.accounts, autoRadio: !prev.accounts.autoRadio },
                    }));
                  }}
                  onLoadUpNextNow={() => {
                    if (currentTrack) void appendAutoRadioTracks(currentTrack, false);
                  }}
                  onSeek={handleSeek}
                  onPlayQueueIndex={(idx) => void playFromQueueIndex(idx)}
                  onMoveQueueItem={(from, to) => {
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
                  }}
                  onRemoveQueueItem={(idx) => {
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
                      setResolvingId(null);
                      setActiveQualityLabel("");
                      audio.stop();
                      const nextIdx = next.length > 0 ? Math.min(idx, next.length - 1) : -1;
                      queueIndexRef.current = nextIdx;
                      setQueueIndex(nextIdx);
                    }
                  }}
                  onClearQueue={() => {
                    playRequestIdRef.current += 1;
                    setResolvingId(null);
                    setActiveQualityLabel("");
                    audio.stop();
                    queueRef.current = [];
                    queueIndexRef.current = -1;
                    setQueue([]);
                    setQueueIndex(-1);
                  }}
                  onPlayHistoryTrack={(t) => handlePlayTrack(t, 0, [t, ...queue.filter((x) => x.id !== t.id)])}
                />
              )}

              {activeNav === "equalizer" && (
                <EqualizerView
                  eq={state.eq}
                  themeKey={`${activeTheme.id}:${state.appearance.customAccent}`}
                  onChangeEq={(nextEq) => {
                    audio.setEq(nextEq.enabled, nextEq.bands);
                    audio.setDspOptions({
                      limiter: nextEq.limiter,
                      spatialWidth: nextEq.spatialWidth,
                      playbackRate: nextEq.playbackRate,
                      preservesPitch: nextEq.preservesPitch,
                      crossfadeSec: nextEq.crossfadeSec,
                    });
                    setState((prev) => ({ ...prev, eq: nextEq }));
                  }}
                />
              )}

              {activeNav === "themes" && (
                <ThemesShadersView
                  activeThemeId={state.themeId}
                  shader={state.shader}
                  appearance={state.appearance}
                  onSelectTheme={(themeId) => {
                    const chosen = getThemeById(themeId, state.appearance.customThemes);
                    setState((prev) => ({
                      ...prev,
                      themeId,
                      appearance: { ...prev.appearance, customAccent: "" },
                      shader:
                        themeId === "chameleon"
                          ? prev.shader
                          : { ...prev.shader, id: chosen.defaultShader },
                    }));
                    showToast(`Theme: ${chosen.name}`);
                  }}
                  onChangeShader={(nextShader) => {
                    setState((prev) => ({ ...prev, shader: nextShader }));
                  }}
                  onChangeAppearance={(nextAppearance) => {
                    setState((prev) => ({ ...prev, appearance: nextAppearance }));
                  }}
                  onSaveCustomTheme={handleSaveCustomTheme}
                  onDeleteCustomTheme={handleDeleteCustomTheme}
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
      />

      {paletteOpen && (
        <Suspense fallback={null}>
          <CommandPalette
            open={paletteOpen}
            onClose={() => setPaletteOpen(false)}
            actions={paletteActions}
          />
        </Suspense>
      )}

      {stageEverOpened && (
        <Suspense fallback={null}>
          <FullscreenStage
            audio={audio}
            open={stageOpen}
            onClose={handleCloseStage}
            currentTrack={currentTrack}
            activeQualityLabel={activeQualityLabel}
            playing={audioSnap.playing}
            duration={audioSnap.duration}
            shuffle={state.shuffle}
            repeat={state.repeat}
            isFavorite={currentTrack ? favoriteIds.has(currentTrack.id) : false}
            proxyBase={proxyBase}
            activeThemeName={activeTheme.name}
            activeShaderName={activeShaderPreset.name}
            shaderPaused={state.shader.paused}
            lyrics={lyrics}
            lyricsLoading={lyricsLoading}
            getAudioFrame={getAudioFrame}
            onTogglePlay={handleTogglePlay}
            onNext={handleNext}
            onPrev={handlePrev}
            onSeek={handleSeek}
            onToggleShuffle={handleToggleShuffle}
            onCycleRepeat={handleCycleRepeat}
            onToggleFavorite={handleToggleCurrentFavorite}
            onCycleTheme={cycleTheme}
            onCycleShader={cycleShader}
            onToggleShaderPause={handleToggleShaderPause}
          />
        </Suspense>
      )}

      {/* Switch Audio Source Popover */}
      {sourcePickerOpen && currentTrack && (
        <div
          role="dialog"
          aria-label="Switch Audio Source"
          onClick={() => setSourcePickerOpen(false)}
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 25,
            background: "var(--scrim)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: 20,
          }}
        >
          <div
            className="glass-panel glass-panel--solid"
            onClick={(e) => e.stopPropagation()}
            style={{
              width: "min(560px, 94vw)",
              maxHeight: "76vh",
              display: "flex",
              flexDirection: "column",
              padding: 20,
              gap: 14,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
              <div>
                <div style={{ fontWeight: 800, fontSize: 17 }}>Switch Audio Source</div>
                <div style={{ fontSize: 12.5, color: "var(--ink-muted)" }}>
                  {currentTrack.title} — {currentTrack.artist}
                </div>
              </div>
              <button
                type="button"
                className="icon-circle"
                onClick={() => setSourcePickerOpen(false)}
                aria-label="Close source picker"
              >
                <X size={16} />
              </button>
            </div>

            <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
              {["youtube", "soundcloud", "jiosaavn", "audius"].map((prov) => (
                <button
                  key={prov}
                  type="button"
                  className="pill-btn"
                  style={{ minHeight: 32, padding: "5px 12px", fontSize: 12 }}
                  onClick={() => {
                    setSourcePickerOpen(false);
                    void playFromQueueIndex(queueIndex, undefined, true, prov);
                  }}
                >
                  <Radio size={12} />
                  <span>Force {providerLabel(prov)}</span>
                </button>
              ))}
            </div>

            <div style={{ overflowY: "auto", display: "flex", flexDirection: "column", gap: 6 }}>
              {altSourcesLoading ? (
                <div style={{ color: "var(--ink-muted)", padding: 18, textAlign: "center" }}>
                  Searching YouTube, SoundCloud, JioSaavn & Audius...
                </div>
              ) : altSources.length === 0 ? (
                <div style={{ color: "var(--ink-muted)", padding: 18, textAlign: "center" }}>
                  No alternate matches found.
                </div>
              ) : (
                altSources.map((cand) => (
                  <button
                    key={cand.id}
                    type="button"
                    className="track-row"
                    style={{ border: 0, textAlign: "left", width: "100%", gridTemplateColumns: "1fr auto auto" }}
                    onClick={() => {
                      setSourcePickerOpen(false);
                      const replaced = queue.map((t, idx) => (idx === queueIndex ? cand : t));
                      void playFromQueueIndex(queueIndex, replaced, true);
                    }}
                  >
                    <div className="track-primary">
                      <div className="track-title">{cand.title}</div>
                      <div className="track-artist">{cand.artist}</div>
                    </div>
                    <span className="provider-pill">{providerLabel(cand.provider)}</span>
                    <span className="mono-num" style={{ fontSize: 12, color: "var(--ink-muted)" }}>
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
        <div className="toast-pill" role="status" aria-live="polite">
          {toast}
        </div>
      )}
    </div>
  );
}
