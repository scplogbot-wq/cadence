import { type ComponentType, lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { ListPlus, Radio, X } from "lucide-react";
import {
  AppearanceConfig, CustomThemePreset, DEFAULT_ACCOUNT_STATUS, DEFAULT_PERSISTED_STATE, FeedShelf,
  fetchAudiusTrending, fetchFeaturedRadio, fetchStatsFmCharts, fetchStatsFmDashboard, fetchYouTubeHomeFeed,
  findAlternateSources, getProxyBaseUrl, ImportedPlaylist, importPlaylistUrl, isTauriRuntime, LinkedAccounts,
  LyricsChordConfig, PerformanceMode, PersistedState, ProviderKind, quitApp, resolveArtworkUrl,
  resolveCorsArtworkUrl, searchTracks, StatsFmDashboard, Track, trimRuntimeMemory, UserProfile,
} from "./api/bridge";
import { AudioAnalysisFrame, AudioEngine } from "./audio/AudioEngine";
import { getEnabledProviders, PlaybackQueueController } from "./core/playbackQueue";
import { canCloudSync, StateSyncController } from "./core/stateSync";
import { createTauriHostTransport } from "./core/tauriHostTransport";
import { TrackNotationController } from "./core/trackNotation";
import { sleepTimerStore } from "./hooks/useSleepTimer";
import { useDialogFocus } from "./hooks/useDialogFocus";
import { usePresence } from "./hooks/usePresence";
import { useTrackNotation } from "./hooks/useTrackNotation";
import { closeChordPreviewAudio, setChordPreviewAudioPrefs } from "./chords/theory";
import type { AccountModalTab } from "./components/AccountModal";
import { setArtworkProxyBase } from "./components/ArtworkImg";
import type { PaletteAction } from "./components/CommandPalette";
import type { StageBackdropMode } from "./components/FullscreenStage";
import { NavSection, SidebarRail } from "./components/SidebarRail";
import { TitleBar } from "./components/TitleBar";
import { ToastHost, type ToastItem, type ToastTone } from "./components/ToastHost";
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
const ProfileView = lazyNamed(() => import("./views/ProfileView"), "ProfileView");
const SettingsView = lazyNamed(() => import("./views/SettingsView"), "SettingsView");

const DISCOVER_CACHE_KEY = "cadence.cache.discover.v1";
const STATSFM_PROFILE_CACHE_KEY = "cadence.cache.sfm.profile.v1";
const DISCOVER_FRESH_MS = 10 * 60_000;
const DISCOVER_MAX_AGE_MS = 12 * 60 * 60_000;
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

  const showToastRef = useRef<(msg: string) => void>(() => {});
  const onStateAppliedRef = useRef<(next: PersistedState, prev: PersistedState) => void>(() => {});
  const hostTransportRef = useRef<ReturnType<typeof createTauriHostTransport> | null>(null);
  if (!hostTransportRef.current) {
    hostTransportRef.current = createTauriHostTransport((t) => pluginHost.resolvePluginTrackStream(t));
  }
  const hostTransport = hostTransportRef.current;

  const stateSyncRef = useRef<StateSyncController | null>(null);
  if (!stateSyncRef.current) {
    const boot = readBootSnapshot();
    const initialState = boot
      ? { ...DEFAULT_PERSISTED_STATE, themeId: boot.themeId, shader: boot.shader, appearance: boot.appearance }
      : DEFAULT_PERSISTED_STATE;
    stateSyncRef.current = new StateSyncController(hostTransport, {
      initialState,
      initialAccountStatus: DEFAULT_ACCOUNT_STATUS,
      onBootSnapshot: (s) => saveBootSnapshot(s.themeId, s.shader, s.appearance),
      onStateApplied: (next, prev) => onStateAppliedRef.current(next, prev),
      onToast: (msg) => showToastRef.current(msg),
      onSaveError: (err) => console.error("Failed to save persisted state:", err),
    });
  }
  const stateSync = stateSyncRef.current;
  const { state, hydrated, accountStatus, accountSyncing } = useSyncExternalStore(
    stateSync.subscribe,
    stateSync.getSnapshot,
  );
  const setState = stateSync.setState;

  const notationRef = useRef<TrackNotationController | null>(null);
  if (!notationRef.current) {
    notationRef.current = new TrackNotationController(hostTransport, {
      onToast: (msg) => showToastRef.current(msg),
    });
  }
  const notation = notationRef.current;

  const playbackQueueRef = useRef<PlaybackQueueController | null>(null);
  if (!playbackQueueRef.current) {
    playbackQueueRef.current = new PlaybackQueueController(hostTransport, audio, {
      getPolicy: () => {
        const cur = stateSync.getState();
        return {
          shuffle: cur.shuffle,
          repeat: cur.repeat,
          accounts: cur.accounts,
          pluginsEnabled: PLUGINS_ENABLED,
          chordsEnabled: cur.lyricsChords.enabled,
        };
      },
      onToast: (msg) => showToastRef.current(msg),
      onPrefetchNotation: (track, chordsEnabled) => notation.prefetchTrack(track, chordsEnabled),
      resolveArtwork: (url) => resolveArtworkUrl(url, "", "thumb"),
      formatProviderLabel: providerLabel,
    });
  }
  const playbackQueue = playbackQueueRef.current;
  const {
    queue,
    queueIndex,
    currentTrack,
    history,
    resolvingId,
    activeQualityLabel,
    autoRadioLoading,
  } = useSyncExternalStore(playbackQueue.subscribe, playbackQueue.getSnapshot);

  const [accountModalOpen, setAccountModalOpen] = useState(false);
  const [accountModalLoaded, setAccountModalLoaded] = useState(false);
  const [accountModalTab, setAccountModalTab] = useState<AccountModalTab>("signin");
  const quittingRef = useRef(false);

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

  const [sourcePickerOpen, setSourcePickerOpen] = useState(false);
  const [altSources, setAltSources] = useState<Track[]>([]);
  const [altSourcesLoading, setAltSourcesLoading] = useState(false);
  const [playlistPickerTrack, setPlaylistPickerTrack] = useState<Track | null>(null);
  const playlistPickerLastRef = useRef<Track | null>(null);
  if (playlistPickerTrack) playlistPickerLastRef.current = playlistPickerTrack;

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
  const chartsRef = useRef(charts);
  chartsRef.current = charts;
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
  const [stageBackdropMode, setStageBackdropMode] = useState<StageBackdropMode>(() => {
    try {
      const raw = window.localStorage.getItem("cadence.stage.backdrop.v1");
      if (raw) {
        const parsed = JSON.parse(raw) as { mode?: string };
        if (parsed?.mode === "album-mesh" || parsed?.mode === "shader") return parsed.mode;
      }
    } catch { /* ignore */ }
    return "shader";
  });
  const [stageMatchCover, setStageMatchCover] = useState(() => {
    try {
      const raw = window.localStorage.getItem("cadence.stage.backdrop.v1");
      if (raw) return Boolean((JSON.parse(raw) as { matchCover?: boolean })?.matchCover);
    } catch { /* ignore */ }
    return false;
  });
  const [paletteOpen, setPaletteOpen] = useState(false);
  const stageVisualTickRef = useRef<((frame: AudioAnalysisFrame) => void) | null>(null);
  const wakeShaderLoopRef = useRef<(() => void) | null>(null);
  const prevStageOpenForResizeRef = useRef(false);
  const [toastItem, setToastItem] = useState<ToastItem | null>(null);
  const toastSeqRef = useRef(0);
  const searchReqIdRef = useRef(0);
  const activeSearchIdRef = useRef<number | null>(null);
  const searchDebounceRef = useRef<number | null>(null);
  const searchCacheRef = useRef<Map<string, { ts: number; rows: Track[] }>>(new Map());
  const statsReqIdRef = useRef(0);
  const altSourcesReqIdRef = useRef(0);
  const playlistSeqRef = useRef(1);
  const stateRef = useRef(state);
  stateRef.current = state;
  const activeNavRef = useRef(activeNav);
  activeNavRef.current = activeNav;
  const discoverFeedTabRef = useRef(discoverFeedTab);
  discoverFeedTabRef.current = discoverFeedTab;
  const stageOpenRef = useRef(stageOpen);
  stageOpenRef.current = stageOpen;
  const stageBackdropModeRef = useRef(stageBackdropMode);
  stageBackdropModeRef.current = stageBackdropMode;
  const stageMatchCoverRef = useRef(stageMatchCover);
  stageMatchCoverRef.current = stageMatchCover;
  const perfModeRef = useRef(state.appearance.performanceMode);
  perfModeRef.current = state.appearance.performanceMode;
  const materialRef = useRef(state.appearance.material);
  materialRef.current = state.appearance.material;
  const beatMotionRef = useRef(state.appearance.beatMotion);
  beatMotionRef.current = state.appearance.beatMotion;
  const shaderPausedRef = useRef(state.shader.paused);
  shaderPausedRef.current = state.shader.paused;
  const keyboardNavRef = useRef(false);

  onStateAppliedRef.current = (next: PersistedState, prev: PersistedState) => {
    const statsChanged = prev.statsfmHandle !== next.statsfmHandle || prev.statsfmToken !== next.statsfmToken;
    searchCacheRef.current.clear();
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
    };
  }, []);

  const dismissToast = useCallback(() => {
    setToastItem(null);
  }, []);

  const showToast = useCallback((msg: string, toneOverride?: ToastTone) => {
    const low = msg.toLowerCase();
    const inferredTone: ToastTone = toneOverride ?? (
      ["no playable stream", "failed", "timed out", "error", "interrupted", "expired", "unavailable"]
        .some((k) => low.includes(k))
        ? "error"
        : ["saved", "created", "synced", "copied", "added", "updated", "restored"]
          .some((k) => low.includes(k))
          ? "success"
          : "info"
    );
    const id = ++toastSeqRef.current;
    setToastItem({ id, message: msg, tone: inferredTone, durationMs: inferredTone === "error" ? 5600 : 3400 });
  }, []);
  showToastRef.current = showToast;

  const nextPlaylistId = useCallback(() => `pl-${Date.now()}-${playlistSeqRef.current++}`, []);

  useEffect(() => {
    sleepTimerStore.configure(audio, () => {
      const wasResolving = playbackQueue.getSnapshot().resolvingId !== null;
      playbackQueue.cancelActiveResolve();
      if (wasResolving) audio.abortActiveLoad(true);
      showToast("Sleep timer finished — playback paused");
    });
  }, [audio, playbackQueue, showToast]);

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

  const {
    lyrics,
    lyricsTrackId,
    lyricsLoading,
    lyricsError,
    chordChart,
    chordLoading,
    chordError,
    sheetData,
    sheetLoading,
    sheetError,
    retryLyrics: handleRetryLyrics,
    selectChordVersion: handleSelectChordVersion,
    searchCustomChordChart: handleSearchCustomChordChart,
    selectSheetVersion,
    searchCustomSheet,
    openLocalScore,
    retrySheet,
  } = useTrackNotation(notation, currentTrack, state.lyricsChords.enabled, state.lyricsChords.notationMode || "chords");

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

  const handleOpenAccount = useCallback((tab: AccountModalTab = "signin") => {
    const safeTab: AccountModalTab = tab === "register" ? "register" : "signin";
    setAccountModalTab(safeTab);
    setAccountModalLoaded(true);
    setAccountModalOpen(true);
  }, []);
  const handleCloseAccount = useCallback(() => setAccountModalOpen(false), []);
  const handleSyncAccountNow = useCallback(async () => { await stateSync.syncNow(false); }, [stateSync]);
  const handleSaveUserProfile = useCallback((nextProfile: UserProfile) => {
    if (!accountStatus.signedIn) {
      handleOpenAccount("signin");
      return;
    }
    setState((prev) => ({ ...prev, userProfile: nextProfile }));
  }, [accountStatus.signedIn, handleOpenAccount, setState]);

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
    void stateSync.hydrate();
    const cached = initialDiscoverRef.current;
    const isFullAndFresh = Boolean(
      cached && cached.charts.length >= 12 && cached.ytShelves.length >= 2 && Date.now() - cached.ts < DISCOVER_FRESH_MS,
    );
    if (!isFullAndFresh) refreshDiscoverFeeds(Boolean(cached && cached.charts.length > 0));
  }, [stateSync, refreshDiscoverFeeds]);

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

  // 2. Unload flush & controller teardown
  useEffect(() => {
    const handleUnload = () => {
      closeChordPreviewAudio();
      audio.stop();
      void stateSync.flushPendingSave(true);
    };
    window.addEventListener("beforeunload", handleUnload);
    return () => {
      window.removeEventListener("beforeunload", handleUnload);
      stateSync.dispose();
      closeChordPreviewAudio();
      audio.dispose();
    };
  }, [audio, stateSync]);

  // 3. Apply Theme CSS vars + Shader palette + Stage unmount timer (ordered with UI skins below)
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
    notation.purge(keepTrack);
    const visible = preserveVisibleDiscover && activeNavRef.current === "discover";
    if (!(visible && discoverFeedTabRef.current === "audius")) {
      setAudiusTrending((prev) => { if (prev.length > 0) audiusFetchedRef.current = false; return []; });
    }
    if (!(visible && discoverFeedTabRef.current === "radio")) {
      setRadioStations((prev) => { if (prev.length > 0) radioFetchedRef.current = false; return []; });
    }
  }, [notation]);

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
        void stateSync.flushPendingSave(true);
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
          purgeFrontendCaches(playbackQueue.getCurrentTrack(), false);
          void trimRuntimeMemory(true, true, true);
        }, 45_000);
      } else {
        void trimRuntimeMemory(false, !audio.isPlaying(), false);
        audio.setVisualsActive(!shaderPausedRef.current || stageOpenRef.current || pluginNeedsAudioRef.current);
        stateSync.maybeAutoSync();
        if (activeNavRef.current === "discover") {
          if (discoverFeedTabRef.current === "audius" && !audiusFetchedRef.current) loadAudiusFeed();
          else if (discoverFeedTabRef.current === "radio" && !radioFetchedRef.current) loadRadioFeed();
        }
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => { clearTimers(); document.removeEventListener("visibilitychange", onVisibility); };
  }, [audio, playbackQueue, stateSync, purgeFrontendCaches, loadAudiusFeed, loadRadioFeed]);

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

  // Keep ArtworkImg proxy fallback synchronized (Bug #122)
  useEffect(() => {
    setArtworkProxyBase(effectiveProxyBase);
  }, [effectiveProxyBase]);

  useEffect(() => {
    if (!isTauriRuntime() || effectiveProxyBase) return;
    let cancelled = false;
    void getProxyBaseUrl()
      .then((base) => {
        if (!cancelled && base) setProxyBase((prev) => prev || base);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [effectiveProxyBase]);

  // Apply active theme CSS variables first, then overlay active UI skins, layout overrides, wallpapers, and sanitized user CSS live
  useEffect(() => {
    const applyBaseTheme = () => applyThemeCssVars(activeTheme, state.appearance, state.shader.frost);
    applyBaseTheme();
    if (!PLUGINS_ENABLED) return;
    applyUiCustomizations({
      safeMode: pluginSnap.safeMode,
      activeSkins: pluginSnap.uiSkins.filter((s) => s.active).map((s) => ({
        pluginId: s.pluginId, skin: s, cssText: s.cssText,
      })),
      userOverrides: pluginSnap.userUiOverrides,
      proxyBase: effectiveProxyBase,
      onRestoreTheme: applyBaseTheme,
    });
  }, [activeTheme, state.appearance, state.shader.frost, pluginSnap.safeMode, pluginSnap.uiSkins, pluginSnap.userUiOverrides, effectiveProxyBase]);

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

  const [docHidden, setDocHidden] = useState(() => (typeof document !== "undefined" ? document.hidden : false));
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVis = () => setDocHidden(document.hidden);
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);

  const wantEmbedFft =
    audioSnap.dspMode === "embed-unavailable" &&
    audioSnap.playing &&
    !docHidden &&
    (!state.shader.paused || stageOpen || pluginNeedsAudio);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    void invoke("set_embed_fft_active", { active: wantEmbedFft }).catch(() => {});
    if (!wantEmbedFft) return;
    const unbind = bindTauriEvent<number[]>("cadence://embed-fft", (payload) => {
      if (Array.isArray(payload)) audio.feedExternalFft(payload);
    });
    return () => { unbind(); void invoke("set_embed_fft_active", { active: false }).catch(() => {}); };
  }, [audio, wantEmbedFft]);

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
            const targetFrameMs = mode === "eco" || throttled30 ? 33.3 : 16.7;
            engine.reportFrameDeltaMs(dtMs, targetFrameMs);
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
        stateSync.maybeAutoSync();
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
        if (audio.isPlaying()) {
          if (!document.hidden) wakeLoop();
          markInteraction();
        } else if (!windowFocused || document.hidden) resetBeatVars();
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

  // 7. Audio discrete snapshots, duration-driven lyrics resync (Bug #18), gapless prefetch & playback queue events
  useEffect(() => audio.subscribe(() => setAudioSnap(audio.getSnapshot())), [audio]);

  useEffect(() => {
    if (!currentTrack || !(audioSnap.duration > 0)) return;
    notation.resyncLyricsForDuration(currentTrack, Math.round(audioSnap.duration * 1000));
  }, [notation, currentTrack, audioSnap.duration]);

  useEffect(() => {
    const nextTrack = playbackQueue.planNextTrackForPrefetch();
    if (!nextTrack) return;
    const unsub = audio.subscribeTime(() => {
      if (playbackQueue.maybePrefetchOnTimeUpdate(nextTrack, audio.getSnapshot())) {
        unsub();
      }
    });
    return unsub;
  }, [audio, playbackQueue, queue, queueIndex, state.repeat, state.shuffle, currentTrack?.id]);

  const handleTogglePlay = useCallback(() => playbackQueue.togglePlay(chartsRef.current), [playbackQueue]);

  useEffect(() => {
    const unsubEnded = audio.onEnded(playbackQueue.handleTrackEnded);
    const unsubError = audio.onError(playbackQueue.handlePlaybackError);
    audio.setMediaHandlers({
      onPlay: () => { if (!audio.isPlaying()) handleTogglePlay(); },
      onPause: () => audio.pause(),
      onNext: playbackQueue.next,
      onPrev: playbackQueue.prev,
    });
    return () => { unsubEnded(); unsubError(); };
  }, [audio, playbackQueue, handleTogglePlay]);

  const handleGracefulQuit = useCallback(() => {
    if (quittingRef.current) return;
    quittingRef.current = true;
    closeChordPreviewAudio();
    audio.stop();
    void (async () => {
      try {
        await stateSync.flushForQuit(2500);
      } finally {
        await quitApp().catch(() => { quittingRef.current = false; });
      }
    })();
  }, [audio, stateSync]);

  const trayHandlersRef = useRef({ togglePlay: handleTogglePlay, next: playbackQueue.next, prev: playbackQueue.prev, quit: handleGracefulQuit });
  trayHandlersRef.current = { togglePlay: handleTogglePlay, next: playbackQueue.next, prev: playbackQueue.prev, quit: handleGracefulQuit };

  useEffect(() => {
    if (!isTauriRuntime()) return;
    const unbindTray = bindTauriEvent<string>("cadence://tray-action", (action) => {
      if (action === "toggle-play") trayHandlersRef.current.togglePlay();
      else if (action === "next") trayHandlersRef.current.next();
      else if (action === "prev") trayHandlersRef.current.prev();
      else if (action === "quit") trayHandlersRef.current.quit();
    });
    const unbindSearch = bindTauriEvent<{ searchId: number; tracks: Track[] }>("cadence://search-partial", ({ searchId, tracks }) => {
      if (searchId === activeSearchIdRef.current && Array.isArray(tracks) && tracks.length > 0) setSearchResults(tracks);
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
    activeSearchIdRef.current = null;
    setSearchQuery(""); setSubmittedQuery(""); setSearchResults([]); setSearchError(null); setSearchLoading(false);
  }, []);

  const runSearch = useCallback(async (rawQuery: string, filterOverride?: ProviderKind | "all", keepInput = false) => {
    if (searchDebounceRef.current !== null) { window.clearTimeout(searchDebounceRef.current); searchDebounceRef.current = null; }
    const q = rawQuery.trim();
    if (!q) { handleClearSearch(); return; }
    const rawFilter = filterOverride ?? providerFilterRef.current;
    const effFilter: ProviderKind | "all" = !PLUGINS_ENABLED && (rawFilter === "local" || rawFilter === "plugin") ? "all" : rawFilter;
    const reqId = ++searchReqIdRef.current;
    activeSearchIdRef.current = null;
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

    activeSearchIdRef.current = reqId;
    setSearchLoading(true);
    try {
      const [baseOutcome, workerOutcome] = await Promise.allSettled([
        effFilter === "plugin" ? Promise.resolve([] as Track[]) : searchTracks(q, effFilter, reqId),
        PLUGINS_ENABLED && (effFilter === "all" || effFilter === "plugin") ? pluginHost.searchWorkerProviders(q) : Promise.resolve([] as Track[]),
      ]);
      if (activeSearchIdRef.current === reqId) activeSearchIdRef.current = null;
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
      if (activeSearchIdRef.current === reqId) activeSearchIdRef.current = null;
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
    await stateSync.commitStateImmediate((prev) => ({ ...prev, accounts: nextAccounts }));
  }, [stateSync]);

  const handleToggleFavorite = useCallback((track: Track) => {
    let wasRemoved = false;
    setState((prev) => {
      wasRemoved = prev.favorites.some((f) => f.id === track.id);
      return {
        ...prev,
        favorites: wasRemoved
          ? prev.favorites.filter((f) => f.id !== track.id)
          : [track, ...prev.favorites.filter((f) => f.id !== track.id)],
      };
    });
    showToast(wasRemoved ? `Removed "${track.title}" from Favorites` : `Saved "${track.title}" to Favorites`, wasRemoved ? "info" : "success");
  }, [setState, showToast]);

  const handleCommitAddToPlaylist = useCallback((playlistId: string, track: Track) => {
    const outcome: { status: "added" | "duplicate" | "missing"; playlistName: string } = {
      status: "missing",
      playlistName: "",
    };
    const nowMs = Date.now();
    setState((prev) => {
      const target = prev.playlists.find((p) => p.id === playlistId);
      if (!target) return prev;
      outcome.playlistName = target.name;
      if (target.tracks.some((t) => t.id === track.id)) {
        outcome.status = "duplicate";
        return prev;
      }
      outcome.status = "added";
      return {
        ...prev,
        playlists: prev.playlists.map((pl) => pl.id === playlistId
          ? { ...pl, updatedAtMs: nowMs, tracks: [...pl.tracks, track] }
          : pl),
      };
    });
    if (outcome.status === "duplicate") showToast(`Already in "${outcome.playlistName}"`, "info");
    else if (outcome.status === "added") showToast(`Added "${track.title}" to ${outcome.playlistName}`, "success");
    setPlaylistPickerTrack(null);
  }, [setState, showToast]);

  const handleAddToPlaylist = useCallback((track: Track) => {
    const currentPlaylists = stateRef.current.playlists;
    if (currentPlaylists.length > 1) {
      setPlaylistPickerTrack(track);
      return;
    }
    if (currentPlaylists.length === 0) {
      const createdId = nextPlaylistId();
      const nowIso = new Date().toISOString();
      const nowMs = Date.now();
      setState((prev) => {
        if (prev.playlists.length > 0) {
          const first = prev.playlists[0];
          if (first.tracks.some((t) => t.id === track.id)) return prev;
          return {
            ...prev,
            playlists: prev.playlists.map((pl) => pl.id === first.id
              ? { ...pl, updatedAtMs: nowMs, tracks: [...pl.tracks, track] }
              : pl),
          };
        }
        return {
          ...prev,
          playlists: [{ id: createdId, name: "Saved Mix", createdAt: nowIso, updatedAtMs: nowMs, tracks: [track] }],
        };
      });
      showToast(`Added "${track.title}" to Saved Mix`, "success");
      return;
    }
    handleCommitAddToPlaylist(currentPlaylists[0].id, track);
  }, [handleCommitAddToPlaylist, nextPlaylistId, setState, showToast]);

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
    setState((prev) => ({
      ...prev,
      themeId: next.id,
      appearance: { ...prev.appearance, customAccent: "" },
      shader: next.id === "chameleon"
        ? { ...prev.shader, paused: false }
        : { ...prev.shader, id: next.defaultShader, paused: false },
    }));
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
    playbackQueue.resetShuffleForToggle();
    setState((prev) => ({ ...prev, shuffle: !prev.shuffle }));
  }, [playbackQueue, setState]);
  const handleCycleRepeat = useCallback(() => setState((prev) => ({ ...prev, repeat: prev.repeat === "off" ? "all" : prev.repeat === "all" ? "one" : "off" })), [setState]);
  const handleToggleCurrentFavorite = useCallback(() => { if (currentTrack) handleToggleFavorite(currentTrack); }, [currentTrack, handleToggleFavorite]);
  const handleOpenStage = useCallback(() => { setStageMounted(true); setStageOpen(true); }, []);
  const handleCloseStage = useCallback(() => setStageOpen(false), []);
  const handleOpenEq = useCallback(() => setActiveNav("equalizer"), []);
  const handleOpenQueue = useCallback(() => setActiveNav("queue"), []);
  const handleSetStageBackdropMode = useCallback((mode: StageBackdropMode) => {
    setStageBackdropMode(mode);
    try {
      window.localStorage.setItem("cadence.stage.backdrop.v1", JSON.stringify({ mode, matchCover: stageMatchCoverRef.current }));
    } catch { /* ignore */ }
  }, []);
  const handleToggleStageMatchCover = useCallback(() => {
    setStageMatchCover((v) => {
      const next = !v;
      try {
        window.localStorage.setItem("cadence.stage.backdrop.v1", JSON.stringify({ mode: stageBackdropModeRef.current, matchCover: next }));
      } catch { /* ignore */ }
      return next;
    });
  }, []);
  const handleClosePalette = useCallback(() => setPaletteOpen(false), []);
  const handlePlayQueueIndex = useCallback((idx: number) => void playbackQueue.playIndex(idx), [playbackQueue]);
  const handleToggleAutoRadio = useCallback(() => setState((prev) => ({ ...prev, accounts: { ...prev.accounts, autoRadio: !prev.accounts.autoRadio } })), [setState]);
  const handleQuickSearchFromView = useCallback((q: string) => void runSearch(q), [runSearch]);
  const handleLinkStatsFm = useCallback((handle: string, token: string) => void loadStatsFm(handle, token, statsRange), [loadStatsFm, statsRange]);
  const handleUnlinkStatsFm = useCallback(() => {
    statsReqIdRef.current += 1; statsFetchedHandleRef.current = "";
    setStatsDashboard(null); setCachedStatsProfile(null); saveCachedStatsFmProfile("", null); setStatsError(null);
    setState((prev) => ({ ...prev, statsfmHandle: "", statsfmToken: "" }));
    showToast("Unlinked stats.fm account");
  }, [setState, showToast]);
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
  }, [nextPlaylistId, setState, showToast]);
  const handleDeletePlaylist = useCallback((id: string) => {
    setState((prev) => ({ ...prev, playlists: prev.playlists.filter((p) => p.id !== id) }));
    showToast("Deleted playlist");
  }, [setState, showToast]);
  const handleRemoveFromPlaylist = useCallback((playlistId: string, trackIndex: number) => {
    const nowMs = Date.now();
    setState((prev) => ({ ...prev, playlists: prev.playlists.map((pl) => pl.id === playlistId ? { ...pl, updatedAtMs: nowMs, tracks: pl.tracks.filter((_, idx) => idx !== trackIndex) } : pl) }));
  }, [setState]);
  const handleLoadUpNextNow = useCallback(() => { const t = playbackQueue.getCurrentTrack(); if (t) void playbackQueue.appendAutoRadio(t, false); }, [playbackQueue]);
  const handleChangeEq = useCallback((nextEq: PersistedState["eq"]) => { applyEqToAudio(audio, nextEq); setState((prev) => ({ ...prev, eq: nextEq })); }, [audio, setState]);
  const handleChangeShader = useCallback((nextShader: PersistedState["shader"]) => setState((prev) => ({ ...prev, shader: nextShader })), [setState]);
  const handleChangeAppearance = useCallback((nextAppearance: AppearanceConfig) => setState((prev) => ({ ...prev, appearance: nextAppearance })), [setState]);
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
  }, [setState, showToast]);

  const handleDeleteCustomTheme = useCallback((id: string) => {
    setState((prev) => ({
      ...prev, themeId: prev.themeId === id ? "obsidian-ember" : prev.themeId,
      appearance: { ...prev.appearance, customThemes: prev.appearance.customThemes.filter((t) => t.id !== id) },
    }));
    showToast("Deleted custom theme");
  }, [setState, showToast]);

  const handleChangeLyricsChords = useCallback((next: LyricsChordConfig) => {
    const wasEnabled = stateRef.current.lyricsChords.enabled;
    setState((prev) => ({ ...prev, lyricsChords: next }));
    if (wasEnabled !== next.enabled) showToast(next.enabled ? "Chord Mode enabled in lyrics" : "Chord Mode disabled");
  }, [setState, showToast]);

  const handleChangePerformanceMode = useCallback((mode: PerformanceMode) => {
    setState((prev) => ({ ...prev, appearance: { ...prev.appearance, performanceMode: mode } }));
  }, [setState]);

  const handleTrimMemoryNow = useCallback(async () => {
    purgeFrontendCaches(playbackQueue.getCurrentTrack(), true);
    await trimRuntimeMemory(false, !audio.isPlaying(), true);
    showToast("Trimmed runtime memory and cleared idle caches");
  }, [audio, playbackQueue, purgeFrontendCaches, showToast]);

  const scrollRegionRef = useRef<HTMLDivElement | null>(null);
  const sourcePickerRef = useRef<HTMLDivElement | null>(null);
  const playlistPickerRef = useRef<HTMLDivElement | null>(null);
  const sourcePickerPresence = usePresence(sourcePickerOpen && Boolean(currentTrack), 200);
  const playlistPickerPresence = usePresence(Boolean(playlistPickerTrack), 200);
  useDialogFocus(sourcePickerOpen && Boolean(currentTrack), sourcePickerRef);
  useDialogFocus(Boolean(playlistPickerTrack), playlistPickerRef);
  useEffect(() => {
    if (scrollRegionRef.current) scrollRegionRef.current.scrollTop = 0;
  }, [activeNav]);

  // Global keyboard shortcuts
  useEffect(() => {
    const hasOpenModalDialog = () => Boolean(document.querySelector('[role="dialog"][aria-modal="true"]:not(.stage-overlay)'));
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey) {
        const lk = e.key.toLowerCase();
        if (lk === "p") {
          if (accountModalOpen || sourcePickerOpen || Boolean(playlistPickerTrack) || stageOpen || (!paletteOpen && hasOpenModalDialog())) return;
          e.preventDefault(); setPaletteOpen((v) => !v); return;
        }
        if (lk === "k") {
          if (accountModalOpen || paletteOpen || sourcePickerOpen || Boolean(playlistPickerTrack) || stageOpen || hasOpenModalDialog()) return;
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
        if (accountModalOpen) return;
        if (playlistPickerTrack) setPlaylistPickerTrack(null);
        else if (paletteOpen) setPaletteOpen(false);
        else if (sourcePickerOpen) setSourcePickerOpen(false);
        else if (stageOpen) setStageOpen(false);
        return;
      }
      if (e.defaultPrevented) return;
      if (accountModalOpen || paletteOpen || sourcePickerOpen || Boolean(playlistPickerTrack) || hasOpenModalDialog() || activeNav === "plugin-app" || e.ctrlKey || e.metaKey || e.altKey) return;

      const lower = e.key.toLowerCase();
      if (e.key === "/") { if (stageOpen) return; e.preventDefault(); searchInputRef.current?.focus(); }
      else if (e.code === "Space") {
        if (e.repeat) return;
        if (targetEl?.closest("button, a[href], summary, [role='button'], [role='tab'], [role='switch'], [role='checkbox'], [role='radio'], [role='menuitem'], [role='option']") && keyboardNavRef.current) return;
        e.preventDefault(); handleTogglePlay();
      } else if (lower === "n") playbackQueue.next();
      else if (lower === "p") playbackQueue.prev();
      else if (e.key === "ArrowRight" || e.key === "ArrowLeft" || e.key === "ArrowUp" || e.key === "ArrowDown") {
        if (targetEl?.closest("[role='slider'], [role='listbox'], [role='menu'], [role='radiogroup'], [role='tablist'], [role='combobox']")) return;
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
  }, [audio, playbackQueue, handleTogglePlay, handleToggleMute, cycleTheme, cycleShader, handleToggleUiSafeMode, setState, stageOpen, sourcePickerOpen, playlistPickerTrack, paletteOpen, accountModalOpen, activeNav]);

  const paletteActions = useMemo<PaletteAction[]>(() => {
    if (!paletteOpen) return [];
    const navItems: Array<[NavSection, string]> = [
      ["discover", "Go to Discover"], ["profile", "Go to Profile & Customization"],
      ["statsfm", "Go to stats.fm"],
      ["accounts", "Go to Sources & Links"], ["playlists", "Go to Playlists"],
      ["queue", "Go to Up Next & Notation"], ["equalizer", "Go to Equalizer"],
      ["themes", "Go to Themes & Shaders"],
      ...(PLUGINS_ENABLED ? [["plugins", "Go to Plugins"] as [NavSection, string]] : []),
      ["settings", "Go to Settings"],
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
        hint: "Push and merge latest favorites, playlists, themes & EQ", run: () => void stateSync.syncNow(false),
      }] : []),
      ...(accountStatus.signedIn ? [{
        id: "account-sign-out", label: "Sign Out to Guest Mode", category: "Account",
        hint: "Restores your untouched local Guest library", run: () => void stateSync.signOut(),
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
  }, [paletteOpen, accountStatus, state.appearance.customThemes, pluginSnap.enabledCount, pluginSnap.safeMode, pluginSnap.uiSkins, pluginSnap.commands, pluginSnap.apps, pluginSnap.shaderSources, handleLaunchPluginApp, handleToggleUiSafeMode, handleSelectTheme, audio, handleOpenAccount, stateSync, setState, handleOpenStage, handleChangeLyricsChords, setSleepTimerMinutes, showToast, handleGracefulQuit]);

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
  }, [setState, handleOpenStage]);

  const handlePlayLocalTracks = useCallback((tracks: Track[], idx = 0) => {
    if (tracks[idx]) playbackQueue.playTrack(tracks[idx], idx, tracks);
  }, [playbackQueue]);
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
    playbackQueue.playTrack(track, 0, [track]);
    showToast(`Playing "${video.title}" in Cadence Audio EQ`);
  }, [playbackQueue, showToast]);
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
          userProfile={state.userProfile}
          sidebarWidgetSlot={sidebarWidgetSlot}
        />

        <main className="glass-panel main-stage">
          <div ref={scrollRegionRef} className={`scroll-region ${activeNav === "plugin-app" ? "scroll-region--plugin-app" : ""}`}>
            {activeNav === "discover" && (
              <DiscoverView
                searchQuery={submittedQuery} searchResults={searchResults} searchLoading={searchLoading} searchError={searchError}
                charts={charts} chartsLoading={chartsLoading} ytShelves={ytShelves} audiusTrending={audiusTrending} audiusLoading={audiusLoading}
                radioStations={radioStations} radioLoading={radioLoading} providerFilter={providerFilter} currentTrackId={currentTrack?.id}
                isPlaying={audioSnap.playing} favoriteIds={favoriteIds} proxyBase={proxyBase} recentSearches={state.recentSearches}
                onClearRecentSearches={handleClearRecentSearches} feedTab={discoverFeedTab} onSelectFeedTab={handleSelectFeedTab}
                onQuickSearch={runSearch} onClearSearch={handleClearSearch} onPlayTrack={playbackQueue.playTrack} onAddToQueue={playbackQueue.addToQueue}
                onToggleFavorite={handleToggleFavorite} onAddToPlaylist={handleAddToPlaylist} onRefreshCharts={handleRefreshDiscover}
              />
            )}

            <Suspense fallback={viewFallback}>
              {activeNav === "profile" && (
                <ProfileView
                  accountStatus={accountStatus}
                  accountSyncing={accountSyncing}
                  profile={state.userProfile}
                  themeBgHex={activeTheme.tokens.bg}
                  currentTrack={currentTrack}
                  isPlaying={audioSnap.playing}
                  favorites={state.favorites}
                  playlists={state.playlists}
                  onSaveProfile={handleSaveUserProfile}
                  onOpenAccount={() => handleOpenAccount("signin")}
                  onPlayTrack={(t, list) => playbackQueue.playTrack(t, 0, list ?? [t])}
                  onOpenPlaylists={() => setActiveNav("playlists")}
                  onNotify={showToast}
                />
              )}

              {activeNav === "statsfm" && (
                <StatsFmView
                  linkedHandle={state.statsfmHandle} linkedToken={state.statsfmToken} range={statsRange} dashboard={statsDashboard}
                  loading={statsLoading} error={statsError} currentTrackId={currentTrack?.id} isPlaying={audioSnap.playing}
                  favoriteIds={favoriteIds} proxyBase={proxyBase} onLinkAccount={handleLinkStatsFm} onUnlinkAccount={handleUnlinkStatsFm}
                  onRangeChange={handleStatsRangeChange} onRefresh={handleStatsRefresh} onPlayTrack={playbackQueue.playTrack}
                  onAddToQueue={playbackQueue.addToQueue} onToggleFavorite={handleToggleFavorite} onAddToPlaylist={handleAddToPlaylist}
                  onSearchArtistOrAlbum={handleQuickSearchFromView} onToast={showToast}
                />
              )}

              {activeNav === "accounts" && (
                <AccountsView
                  accounts={state.accounts} proxyBase={proxyBase} currentTrackId={currentTrack?.id} isPlaying={audioSnap.playing}
                  favoriteIds={favoriteIds} onUpdateAccounts={handleUpdateAccounts} onImportPlaylistObject={saveImportedPlaylist}
                  onImportUrl={handleImportPlaylistUrl} onQuickSearch={handleQuickSearchFromView} onPlayTrack={playbackQueue.playTrack}
                  onAddToQueue={playbackQueue.addToQueue} onToggleFavorite={handleToggleFavorite} onAddToPlaylist={handleAddToPlaylist} onToast={showToast}
                />
              )}

              {activeNav === "playlists" && (
                <PlaylistsView
                  favorites={state.favorites} playlists={state.playlists} currentTrackId={currentTrack?.id} isPlaying={audioSnap.playing}
                  favoriteIds={favoriteIds} onCreatePlaylist={handleCreatePlaylist} onDeletePlaylist={handleDeletePlaylist}
                  onImportPlaylistUrl={handleImportPlaylistUrl} onRemoveFromPlaylist={handleRemoveFromPlaylist} onPlayTrack={playbackQueue.playTrack}
                  onAddToQueue={playbackQueue.addToQueue} onToggleFavorite={handleToggleFavorite} onAddToPlaylist={handleAddToPlaylist}
                />
              )}

              {activeNav === "queue" && (
                <QueueView
                  audio={audio} queue={queue} currentIndex={queueIndex} currentTrack={currentTrack} history={history}
                  autoRadio={state.accounts.autoRadio} autoRadioLoading={autoRadioLoading} lyrics={lyrics} lyricsLoading={lyricsLoading}
                  lyricsError={lyricsError} lyricsChords={state.lyricsChords} chordChart={chordChart} chordLoading={chordLoading}
                  chordError={chordError} sheetData={sheetData} sheetLoading={sheetLoading} sheetError={sheetError}
                  onToggleAutoRadio={handleToggleAutoRadio} onLoadUpNextNow={handleLoadUpNextNow}
                  onSeek={handleSeek} onPlayQueueIndex={handlePlayQueueIndex} onMoveQueueItem={playbackQueue.moveItem}
                  onRemoveQueueItem={playbackQueue.removeItem} onClearQueue={playbackQueue.clearQueue} onPlayHistoryTrack={playbackQueue.playHistoryTrack}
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
                  onPlayLocalTracks={handlePlayLocalTracks}
                  onLaunchApp={handleLaunchPluginApp}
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
                  onOpenAccount={handleOpenAccount} onSyncAccountNow={handleSyncAccountNow} onSignOutAccount={stateSync.signOut}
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
        onTogglePlay={handleTogglePlay} onNext={playbackQueue.next} onPrev={playbackQueue.prev} onSeek={handleSeek}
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

      {(accountModalLoaded || accountModalOpen) && (
        <Suspense fallback={null}>
          <AccountModal
            open={accountModalOpen} initialTab={accountModalTab} status={accountStatus} hasGuestData={hasGuestData}
            syncing={accountSyncing} userProfile={state.userProfile} onClose={handleCloseAccount}
            onOpenProfile={() => setActiveNav("profile")}
            onAuthComplete={stateSync.applyAuthComplete}
            onSyncComplete={stateSync.applySyncResult} onStatusChange={stateSync.setAccountStatus}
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
            onTogglePlay={handleTogglePlay} onNext={playbackQueue.next} onPrev={playbackQueue.prev} onSeek={handleSeek}
            onVolumeChange={handleVolumeChange} onToggleMute={handleToggleMute} onToggleShuffle={handleToggleShuffle}
            onCycleRepeat={handleCycleRepeat} onToggleFavorite={handleToggleCurrentFavorite} onOpenSources={handleOpenSourcePicker}
            onPlayQueueIndex={handlePlayQueueIndex} onToggleAutoRadio={handleToggleAutoRadio} onCycleSleepTimer={handleCycleSleepTimer}
            onCycleTheme={cycleTheme} onCycleShader={cycleShader} onToggleShaderPause={handleToggleShaderPause}
            onSetStageBackdropMode={handleSetStageBackdropMode} onToggleStageMatchCover={handleToggleStageMatchCover}
            onRetryLyrics={handleRetryLyrics} onChangeLyricsChords={handleChangeLyricsChords}
            onSelectChordVersion={handleSelectChordVersion} onSearchCustomChordChart={handleSearchCustomChordChart}
            onSelectSheetVersion={selectSheetVersion} onSearchCustomSheet={searchCustomSheet}
            onOpenLocalScore={openLocalScore} onRetrySheet={retrySheet}
            modalOpen={paletteOpen || sourcePickerOpen || accountModalOpen || Boolean(playlistPickerTrack)}
          />
        </Suspense>
      )}

      {sourcePickerPresence.mounted && currentTrack && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Switch Audio Source"
          className="modal-backdrop"
          data-state={sourcePickerPresence.state}
          onClick={() => setSourcePickerOpen(false)}
        >
          <div
            ref={sourcePickerRef}
            className="glass-panel glass-panel--solid modal-dialog source-picker-dialog"
            data-state={sourcePickerPresence.state}
            onClick={(e) => e.stopPropagation()}
          >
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
                    void playbackQueue.playIndex(playbackQueue.getSnapshot().queueIndex, undefined, true, prov, resumeSec);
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
                      const resumeSec = cand.provider === "radio" ? 0 : audio.getCurrentTime();
                      playbackQueue.replaceCurrentTrack(cand, resumeSec);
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

      {playlistPickerPresence.mounted && playlistPickerLastRef.current && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Add to Playlist"
          className="modal-backdrop"
          data-state={playlistPickerPresence.state}
          onClick={() => setPlaylistPickerTrack(null)}
        >
          <div
            ref={playlistPickerRef}
            className="glass-panel glass-panel--solid modal-dialog source-picker-dialog"
            data-state={playlistPickerPresence.state}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="source-picker-dialog__head">
              <div className="source-picker-dialog__copy">
                <div className="source-picker-dialog__title">Add to Playlist</div>
                <div className="source-picker-dialog__sub">
                  {playlistPickerLastRef.current.title} — {playlistPickerLastRef.current.artist}
                </div>
              </div>
              <button type="button" className="icon-circle icon-circle--sm" onClick={() => setPlaylistPickerTrack(null)} aria-label="Close playlist picker">
                <X size={15} />
              </button>
            </div>
            <div className="source-picker-list">
              {state.playlists.map((pl) => {
                const targetTrack = playlistPickerLastRef.current!;
                const alreadyIn = pl.tracks.some((t) => t.id === targetTrack.id);
                return (
                  <button
                    key={pl.id}
                    type="button"
                    className="track-row source-picker-row playlist-picker-row"
                    disabled={alreadyIn}
                    onClick={() => handleCommitAddToPlaylist(pl.id, targetTrack)}
                  >
                    <ListPlus size={14} aria-hidden="true" />
                    <div className="track-primary">
                      <div className="track-title">{pl.name}</div>
                      <div className="track-artist">{pl.tracks.length} {pl.tracks.length === 1 ? "track" : "tracks"}</div>
                    </div>
                    <span className="provider-pill">{alreadyIn ? "Added" : "Add"}</span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}

      <ToastHost toast={toastItem} onDismiss={dismissToast} />
    </div>
  );
}
