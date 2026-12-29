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
import { showToast, ToastHost } from "./components/ToastHost";
import { TransportDock } from "./components/TransportDock";
import { pluginHost, type PluginEqPreset, type RegisteredPluginApp } from "./plugins/PluginHost";
import { applyUiCustomizations } from "./plugins/UiCustomizationEngine";
import { PLUGINS_ENABLED } from "./plugins/types";
import { PluginWidgetSlot } from "./components/PluginWidgetSlot";
import { getAllShaderPresets, SHADER_PRESETS } from "./shaders/presets";
import type { ShaderEngine } from "./shaders/ShaderEngine";
import { applyAccentOverride, applyThemeCssVars, clearChameleonCache, extractAlbumTheme, getAllThemes, getThemeById, loadCorsImageWithTimeout, readBootSnapshot, saveBootSnapshot, ThemeWorld } from "./themes/themes";
import { formatClock, providerLabel } from "./utils/format";
import { subscribeVisibility } from "./utils/visibility";
import { DiscoverFeedTab, DiscoverView } from "./views/DiscoverView";
import type { StatsRange } from "./views/StatsFmView";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const lazyNamed = <K extends string, C extends ComponentType<any>>(load: () => Promise<Record<K, C>>, key: K) => lazy(() => load().then((m) => ({ default: m[key] })));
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

const DISCOVER_CACHE_KEY = "cadence.cache.discover.v1", STATSFM_PROFILE_CACHE_KEY = "cadence.cache.sfm.profile.v1", STAGE_BACKDROP_KEY = "cadence.stage.backdrop.v1";
const DISCOVER_FRESH_MS = 10 * 60_000, DISCOVER_MAX_AGE_MS = 12 * 60 * 60_000;
const EMPTY_PLUGIN_APPS: RegisteredPluginApp[] = [], EMPTY_PLUGIN_EQ_PRESETS: PluginEqPreset[] = [];
let sharedArtCanvas: HTMLCanvasElement | null = null, sharedArtCtx: CanvasRenderingContext2D | null = null;
const getSharedArtScratch = () => {
  if (!sharedArtCanvas && typeof document !== "undefined") {
    sharedArtCanvas = Object.assign(document.createElement("canvas"), { width: 64, height: 64 });
    sharedArtCtx = sharedArtCanvas.getContext("2d", { willReadFrequently: true });
  }
  return sharedArtCanvas && sharedArtCtx ? { canvas: sharedArtCanvas, ctx: sharedArtCtx } : null;
};
interface CachedStatsFmProfile { handle: string; profile: StatsFmDashboard["profile"]; }
interface DiscoverCachePayload { ts: number; charts: Track[]; ytShelves: FeedShelf[]; }
const readLs = <T,>(k: string): T | null => { try { const r = window.localStorage.getItem(k); return r ? (JSON.parse(r) as T) : null; } catch { return null; } };
const writeLs = (k: string, v: unknown) => { try { if (v == null) window.localStorage.removeItem(k); else window.localStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ } };
const readCachedSfm = (): CachedStatsFmProfile | null => { const p = readLs<Partial<CachedStatsFmProfile>>(STATSFM_PROFILE_CACHE_KEY); return p?.handle && p?.profile ? { handle: p.handle, profile: p.profile } : null; };
const saveCachedSfm = (handle: string, profile: StatsFmDashboard["profile"] | null) => writeLs(STATSFM_PROFILE_CACHE_KEY, handle && profile ? { handle, profile } : null);
const readDiscoverCache = (): DiscoverCachePayload | null => {
  if (!isTauriRuntime()) return null;
  const p = readLs<Partial<DiscoverCachePayload>>(DISCOVER_CACHE_KEY);
  return p && typeof p.ts === "number" && Date.now() - p.ts <= DISCOVER_MAX_AGE_MS ? { ts: p.ts, charts: Array.isArray(p.charts) ? p.charts : [], ytShelves: Array.isArray(p.ytShelves) ? p.ytShelves : [] } : null;
};
const saveDiscoverCache = (charts: Track[], ytShelves: FeedShelf[]) => {
  if (isTauriRuntime() && (charts.length || ytShelves.length)) writeLs(DISCOVER_CACHE_KEY, { ts: Date.now(), charts: charts.slice(0, 12), ytShelves: ytShelves.slice(0, 2).map((s) => ({ title: s.title, tracks: s.tracks.slice(0, 6) })) });
};
const getShaderScale = (mode: AppearanceConfig["performanceMode"], stageOpen: boolean) =>
  mode === "eco" ? (stageOpen ? 0.72 : 0.45) : mode === "ultra" ? (stageOpen ? 1.05 : 0.85) : stageOpen ? 0.88 : 0.54;
const applyEqToAudio = (audio: AudioEngine, eq: PersistedState["eq"]) => {
  audio.setEq(eq.enabled, eq.bands, eq.preampDb, eq.autoHeadroom);
  audio.setDspOptions({ limiter: eq.limiter, spatialWidth: eq.spatialWidth, playbackRate: eq.playbackRate, preservesPitch: eq.preservesPitch, crossfadeSec: eq.crossfadeSec, preampDb: eq.preampDb, autoHeadroom: eq.autoHeadroom });
};
function bindTauriEvent<T>(eventName: string, handler: (payload: T) => void): () => void {
  let active = true, unlisten: (() => void) | undefined;
  void listen<T>(eventName, (ev) => { if (active) handler(ev.payload); }).then((fn) => { if (active) unlisten = fn; else fn(); });
  return () => { active = false; unlisten?.(); };
}

export default function App() {
  const audioRef = useRef<AudioEngine | null>(null); if (!audioRef.current) audioRef.current = new AudioEngine();
  const audio = audioRef.current;
  const shellRef = useRef<HTMLDivElement | null>(null), pointerGlowRef = useRef<HTMLDivElement | null>(null);
  const shaderCanvasRef = useRef<HTMLCanvasElement | null>(null), shaderEngineRef = useRef<ShaderEngine | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null), scrollRegionRef = useRef<HTMLDivElement | null>(null);
  const sourcePickerRef = useRef<HTMLDivElement | null>(null), playlistPickerRef = useRef<HTMLDivElement | null>(null);

  const onStateAppliedRef = useRef<(next: PersistedState, prev: PersistedState) => void>(() => {});
  const hostTransportRef = useRef<ReturnType<typeof createTauriHostTransport> | null>(null);
  if (!hostTransportRef.current) hostTransportRef.current = createTauriHostTransport((t) => pluginHost.resolvePluginTrackStream(t));
  const hostTransport = hostTransportRef.current;

  const stateSyncRef = useRef<StateSyncController | null>(null);
  if (!stateSyncRef.current) {
    const boot = readBootSnapshot();
    const initialState = boot ? { ...DEFAULT_PERSISTED_STATE, themeId: boot.themeId, shader: boot.shader, appearance: boot.appearance } : DEFAULT_PERSISTED_STATE;
    stateSyncRef.current = new StateSyncController(hostTransport, {
      initialState, initialAccountStatus: DEFAULT_ACCOUNT_STATUS,
      onBootSnapshot: (s) => saveBootSnapshot(s.themeId, s.shader, s.appearance),
      onStateApplied: (n, p) => onStateAppliedRef.current(n, p), onToast: showToast, onSaveError: (e) => console.error("Failed to save persisted state:", e),
    });
  }
  const stateSync = stateSyncRef.current;
  const { state, hydrated, accountStatus, accountSyncing } = useSyncExternalStore(stateSync.subscribe, stateSync.getSnapshot);
  const setState = stateSync.setState;

  const notationRef = useRef<TrackNotationController | null>(null);
  if (!notationRef.current) notationRef.current = new TrackNotationController(hostTransport, { onToast: showToast });
  const notation = notationRef.current;

  const playbackQueueRef = useRef<PlaybackQueueController | null>(null);
  if (!playbackQueueRef.current) {
    playbackQueueRef.current = new PlaybackQueueController(hostTransport, audio, {
      getPolicy: () => { const c = stateSync.getState(); return { shuffle: c.shuffle, repeat: c.repeat, accounts: c.accounts, pluginsEnabled: PLUGINS_ENABLED, chordsEnabled: c.lyricsChords.enabled }; },
      onToast: showToast, onPrefetchNotation: (t, ch) => notation.prefetchTrack(t, ch),
      resolveArtwork: (u) => resolveArtworkUrl(u, "", "thumb"), formatProviderLabel: providerLabel,
    });
  }
  const playbackQueue = playbackQueueRef.current;
  const { queue, queueIndex, currentTrack, history, resolvingId, activeQualityLabel, autoRadioLoading } = useSyncExternalStore(playbackQueue.subscribe, playbackQueue.getSnapshot);

  const [accountModalOpen, setAccountModalOpen] = useState(false), [accountModalLoaded, setAccountModalLoaded] = useState(false), [accountModalTab, setAccountModalTab] = useState<AccountModalTab>("signin");
  const [proxyBase, setProxyBase] = useState(""), [activeNav, setActiveNav] = useState<NavSection>("discover"), [discoverFeedTab, setDiscoverFeedTab] = useState<DiscoverFeedTab>("home");
  const [stageOpen, setStageOpen] = useState(false), [stageMounted, setStageMounted] = useState(false), [shaderReadySeq, setShaderReadySeq] = useState(0), [shaderUnsupported, setShaderUnsupported] = useState(false);
  const [audioSnap, setAudioSnap] = useState(() => audio.getSnapshot()), [pluginSnap, setPluginSnap] = useState(() => pluginHost.getSnapshot());
  const [activePluginApp, setActivePluginApp] = useState<{ pluginId: string; appId: string } | null>(null), [mountedPluginApps, setMountedPluginApps] = useState<string[]>([]);
  const [sourcePickerOpen, setSourcePickerOpen] = useState(false), [altSources, setAltSources] = useState<Track[]>([]), [altSourcesLoading, setAltSourcesLoading] = useState(false);
  const [playlistPickerTrack, setPlaylistPickerTrack] = useState<Track | null>(null);
  const playlistPickerLastRef = useRef<Track | null>(null); if (playlistPickerTrack) playlistPickerLastRef.current = playlistPickerTrack;
  const [submittedQuery, setSubmittedQuery] = useState(""), [providerFilter, setProviderFilter] = useState<ProviderKind | "all">("all");
  const [searchResults, setSearchResults] = useState<Track[]>([]), [searchLoading, setSearchLoading] = useState(false), [searchError, setSearchError] = useState<string | null>(null);
  const initialDiscoverRef = useRef<DiscoverCachePayload | null | undefined>(undefined);
  if (initialDiscoverRef.current === undefined) initialDiscoverRef.current = readDiscoverCache();
  const initD = initialDiscoverRef.current;
  const [charts, setCharts] = useState<Track[]>(() => initD?.charts ?? []), [chartsLoading, setChartsLoading] = useState(() => (initD?.charts.length ?? 0) === 0);
  const [ytShelves, setYtShelves] = useState<FeedShelf[]>(() => initD?.ytShelves ?? []);
  const discoverCacheRef = useRef({ charts: initD?.charts ?? [], ytShelves: initD?.ytShelves ?? [] });
  const [audiusTrending, setAudiusTrending] = useState<Track[]>([]), [audiusLoading, setAudiusLoading] = useState(false), [radioStations, setRadioStations] = useState<Track[]>([]), [radioLoading, setRadioLoading] = useState(false);
  const [statsRange, setStatsRange] = useState<StatsRange>("weeks"), [statsDashboard, setStatsDashboard] = useState<StatsFmDashboard | null>(null);
  const [cachedStatsProfile, setCachedStatsProfile] = useState<CachedStatsFmProfile | null>(readCachedSfm), [statsLoading, setStatsLoading] = useState(false), [statsError, setStatsError] = useState<string | null>(null);
  const [chameleonTheme, setChameleonTheme] = useState<ThemeWorld | null>(null), [paletteOpen, setPaletteOpen] = useState(false);
  const [stageBackdropMode, setStageBackdropMode] = useState<StageBackdropMode>(() => { const p = readLs<{ mode?: string }>(STAGE_BACKDROP_KEY); return p?.mode === "album-mesh" || p?.mode === "shader" ? p.mode : "shader"; });
  const [stageMatchCover, setStageMatchCover] = useState(() => Boolean(readLs<{ matchCover?: boolean }>(STAGE_BACKDROP_KEY)?.matchCover));

  const quittingRef = useRef(false), audiusFetchedRef = useRef(false), radioFetchedRef = useRef(false), statsFetchedHandleRef = useRef("");
  const stageVisualTickRef = useRef<((frame: AudioAnalysisFrame) => void) | null>(null), wakeShaderLoopRef = useRef<(() => void) | null>(null);
  const prevStageOpenForResizeRef = useRef(false), eqAppliedOnceRef = useRef(false), keyboardNavRef = useRef(false);
  const searchReqIdRef = useRef(0), activeSearchIdRef = useRef<number | null>(null), statsReqIdRef = useRef(0), altSourcesReqIdRef = useRef(0), playlistSeqRef = useRef(1);
  const searchCacheRef = useRef<Map<string, { ts: number; rows: Track[] }>>(new Map());
  const live = useRef({ state, activeNav, discoverFeedTab, stageOpen, stageBackdropMode, stageMatchCover, providerFilter, charts, statsDashboard });
  live.current = { state, activeNav, discoverFeedTab, stageOpen, stageBackdropMode, stageMatchCover, providerFilter, charts, statsDashboard };

  onStateAppliedRef.current = (next, prev) => {
    const statsChanged = prev.statsfmHandle !== next.statsfmHandle || prev.statsfmToken !== next.statsfmToken;
    searchCacheRef.current.clear(); audio.setVolume(next.volume, next.muted);
    if (!eqAppliedOnceRef.current || next.eq !== prev.eq) { eqAppliedOnceRef.current = true; applyEqToAudio(audio, next.eq); }
    if (statsChanged) {
      statsReqIdRef.current += 1; statsFetchedHandleRef.current = ""; setStatsDashboard(null); setStatsError(null);
      if (!next.statsfmHandle) { setCachedStatsProfile(null); saveCachedSfm("", null); }
    }
  };

  useEffect(() => {
    const onPtr = () => { keyboardNavRef.current = false; };
    const onNav = (e: KeyboardEvent) => { if (e.key === "Tab" || e.key.startsWith("Arrow") || e.key === "Home" || e.key === "End") keyboardNavRef.current = true; };
    window.addEventListener("pointerdown", onPtr, true); window.addEventListener("keydown", onNav, true);
    return () => { window.removeEventListener("pointerdown", onPtr, true); window.removeEventListener("keydown", onNav, true); };
  }, []);

  const nextPlaylistId = useCallback(() => `pl-${Date.now()}-${playlistSeqRef.current++}`, []);
  useEffect(() => {
    sleepTimerStore.configure(audio, () => {
      const was = playbackQueue.getSnapshot().resolvingId !== null; playbackQueue.cancelActiveResolve();
      if (was) audio.abortActiveLoad(true); showToast("Sleep timer finished — playback paused");
    });
  }, [audio, playbackQueue]);
  const setSleepTimerMinutes = useCallback((m: number) => { sleepTimerStore.setMinutes(m <= 0 ? null : m); showToast(m <= 0 ? "Sleep timer cancelled" : `Sleep timer set for ${m} min (15s gentle fade-out)`); }, []);
  const handleCycleSleepTimer = useCallback(() => { const n = sleepTimerStore.cycle(); showToast(n === null ? "Sleep timer cancelled" : `Sleep timer set for ${n} min (15s gentle fade-out)`); }, []);

  const {
    lyrics, lyricsTrackId, lyricsLoading, lyricsError, chordChart, chordLoading, chordError,
    sheetData, sheetLoading, sheetError, retryLyrics: handleRetryLyrics, selectChordVersion: handleSelectChordVersion,
    searchCustomChordChart: handleSearchCustomChordChart, selectSheetVersion, searchCustomSheet, openLocalScore, retrySheet,
  } = useTrackNotation(notation, currentTrack, state.lyricsChords.enabled, state.lyricsChords.notationMode || "chords");

  const activeTheme = useMemo(() => {
    const cover = stageOpen && (stageMatchCover || stageBackdropMode === "album-mesh");
    const base = (state.themeId === "chameleon" || cover) && chameleonTheme ? chameleonTheme : getThemeById(state.themeId, state.appearance.customThemes);
    return state.appearance.customAccent && !cover ? applyAccentOverride(base, state.appearance.customAccent) : base;
  }, [state.themeId, stageOpen, stageMatchCover, stageBackdropMode, chameleonTheme, state.appearance.customThemes, state.appearance.customAccent, pluginSnap.revision]);
  const activeThemeRef = useRef(activeTheme); activeThemeRef.current = activeTheme;

  const activeShaderPreset = useMemo(() => getAllShaderPresets().find((s) => s.id === state.shader.id) ?? SHADER_PRESETS[0], [state.shader.id, pluginSnap.shaderSources]);
  const favoriteIds = useMemo(() => new Set(state.favorites.map((t) => t.id)), [state.favorites]);
  const linkedAccountsCount = useMemo(() => {
    const a = state.accounts;
    return [state.statsfmHandle, a.soundcloudHandle, a.spotifyToken, a.youtubeCookie || a.youtubePoToken || a.invidiousInstance, a.audiusHandle, a.jamendoClientId, a.listenbrainzUser].filter((v) => Boolean(v && v.trim())).length;
  }, [state.statsfmHandle, state.accounts]);
  const hasGuestData = useMemo(() => state.favorites.length > 0 || state.playlists.length > 0 || linkedAccountsCount > 0 || state.appearance.customThemes.length > 0, [state.favorites.length, state.playlists.length, linkedAccountsCount, state.appearance.customThemes.length]);

  const handleOpenAccount = useCallback((tab: AccountModalTab = "signin") => { setAccountModalTab(tab === "register" ? "register" : "signin"); setAccountModalLoaded(true); setAccountModalOpen(true); }, []);
  const handleCloseAccount = useCallback(() => setAccountModalOpen(false), []);
  const handleSyncAccountNow = useCallback(async () => { await stateSync.syncNow(false); }, [stateSync]);
  const handleSaveUserProfile = useCallback((p: UserProfile) => { if (!accountStatus.signedIn) { handleOpenAccount("signin"); return; } setState((prev) => ({ ...prev, userProfile: p })); }, [accountStatus.signedIn, handleOpenAccount, setState]);

  const loadAudiusFeed = useCallback((force = false) => {
    if (!force && audiusFetchedRef.current) return;
    audiusFetchedRef.current = true; setAudiusLoading(true);
    fetchAudiusTrending(18).then(setAudiusTrending).catch(() => { audiusFetchedRef.current = false; }).finally(() => setAudiusLoading(false));
  }, []);
  const loadRadioFeed = useCallback((force = false) => {
    if (!force && radioFetchedRef.current) return;
    radioFetchedRef.current = true; setRadioLoading(true);
    fetchFeaturedRadio(16).then(setRadioStations).catch(() => { radioFetchedRef.current = false; }).finally(() => setRadioLoading(false));
  }, []);
  const handleSelectFeedTab = useCallback((tab: DiscoverFeedTab) => { setDiscoverFeedTab(tab); if (tab === "audius") loadAudiusFeed(); if (tab === "radio") loadRadioFeed(); }, [loadAudiusFeed, loadRadioFeed]);
  useEffect(() => { if (activeNav === "discover") { if (discoverFeedTab === "audius" && !audiusFetchedRef.current) loadAudiusFeed(); else if (discoverFeedTab === "radio" && !radioFetchedRef.current) loadRadioFeed(); } }, [activeNav, discoverFeedTab, loadAudiusFeed, loadRadioFeed]);

  const refreshDiscoverFeeds = useCallback((silent = false) => {
    if (!silent) setChartsLoading(true);
    fetchStatsFmCharts(30).then((r) => { setCharts(r); discoverCacheRef.current.charts = r; saveDiscoverCache(r, discoverCacheRef.current.ytShelves); }).catch(() => {}).finally(() => setChartsLoading(false));
    fetchYouTubeHomeFeed().then((f) => { setYtShelves(f.shelves); discoverCacheRef.current.ytShelves = f.shelves; saveDiscoverCache(discoverCacheRef.current.charts, f.shelves); }).catch(() => {});
    if (audiusFetchedRef.current) loadAudiusFeed(true); if (radioFetchedRef.current) loadRadioFeed(true);
  }, [loadAudiusFeed, loadRadioFeed]);
  const handleRefreshDiscover = useCallback(() => refreshDiscoverFeeds(false), [refreshDiscoverFeeds]);

  useEffect(() => {
    void stateSync.hydrate();
    const c = initialDiscoverRef.current;
    if (!(c && c.charts.length >= 12 && c.ytShelves.length >= 2 && Date.now() - c.ts < DISCOVER_FRESH_MS)) refreshDiscoverFeeds(Boolean(c && c.charts.length > 0));
  }, [stateSync, refreshDiscoverFeeds]);

  useEffect(() => {
    const key = state.statsfmHandle ? `${state.statsfmHandle}::${state.statsfmToken}::${statsRange}` : "";
    if (!hydrated || !key || (statsFetchedHandleRef.current === key && live.current.statsDashboard)) return;
    let cancelled = false, settled = false;
    const run = () => {
      if (cancelled || (statsFetchedHandleRef.current === key && live.current.statsDashboard)) return;
      statsFetchedHandleRef.current = key; setStatsLoading(true);
      fetchStatsFmDashboard(state.statsfmHandle, statsRange, state.statsfmToken)
        .then((dash) => { settled = true; if (!cancelled) { setStatsDashboard(dash); setCachedStatsProfile({ handle: state.statsfmHandle, profile: dash.profile }); saveCachedSfm(state.statsfmHandle, dash.profile); } })
        .catch((err) => { settled = true; if (statsFetchedHandleRef.current === key) statsFetchedHandleRef.current = ""; if (!cancelled) setStatsError(err instanceof Error ? err.message : String(err)); })
        .finally(() => { if (!cancelled) setStatsLoading(false); });
    };
    const cleanup = () => { cancelled = true; if (!settled) { if (statsFetchedHandleRef.current === key) statsFetchedHandleRef.current = ""; setStatsLoading(false); } };
    if (activeNav === "statsfm") { run(); return cleanup; }
    const id = window.setTimeout(run, 2500);
    return () => { window.clearTimeout(id); cleanup(); };
  }, [hydrated, state.statsfmHandle, state.statsfmToken, statsRange, activeNav]);

  useEffect(() => {
    const onUnload = () => { closeChordPreviewAudio(); audio.stop(); void stateSync.flushPendingSave(true); };
    window.addEventListener("beforeunload", onUnload);
    return () => { window.removeEventListener("beforeunload", onUnload); stateSync.dispose(); closeChordPreviewAudio(); audio.dispose(); };
  }, [audio, stateSync]);

  useEffect(() => { shaderEngineRef.current?.setColors(activeTheme.shaderColors, activeTheme.polarity); }, [activeTheme]);
  useEffect(() => { if (stageOpen) { setStageMounted(true); return; } if (!stageMounted) return; const id = window.setTimeout(() => setStageMounted(false), 400); return () => window.clearTimeout(id); }, [stageOpen, stageMounted]);

  const purgeFrontendCaches = useCallback((keepTrack: Track | null, preserveVis = false) => {
    searchCacheRef.current.clear(); clearChameleonCache(); notation.purge(keepTrack);
    const vis = preserveVis && live.current.activeNav === "discover";
    if (!(vis && live.current.discoverFeedTab === "audius")) setAudiusTrending((p) => { if (p.length) audiusFetchedRef.current = false; return []; });
    if (!(vis && live.current.discoverFeedTab === "radio")) setRadioStations((p) => { if (p.length) radioFetchedRef.current = false; return []; });
  }, [notation]);

  useEffect(() => {
    const needArt = !shaderUnsupported && (state.shader.id === "album-mesh" || (stageOpen && stageBackdropMode === "album-mesh"));
    const needCham = state.themeId === "chameleon" || (stageOpen && (stageMatchCover || stageBackdropMode === "album-mesh"));
    if ((!needCham && !needArt) || !currentTrack?.artworkUrl) {
      if (!currentTrack?.artworkUrl || shaderUnsupported) shaderEngineRef.current?.setArtworkSource(null);
      if (!needCham || !currentTrack?.artworkUrl) setChameleonTheme(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      let base = proxyBase;
      if (!base) { try { base = await getProxyBaseUrl(); if (!cancelled && base) setProxyBase(base); } catch { /* fallback */ } }
      if (cancelled) return;
      const url = resolveCorsArtworkUrl(resolveArtworkUrl(currentTrack.artworkUrl, "", "thumb") || currentTrack.artworkUrl, base);
      if (!url) { if (!cancelled) { shaderEngineRef.current?.setArtworkSource(null); if (needCham) setChameleonTheme(null); } return; }
      let img: HTMLImageElement | null = null;
      try {
        img = await loadCorsImageWithTimeout(url, 10000);
        if (cancelled) return;
        if (needArt && shaderEngineRef.current) { const s = getSharedArtScratch(); if (s) { s.ctx.clearRect(0, 0, 64, 64); s.ctx.drawImage(img, 0, 0, 64, 64); shaderEngineRef.current.setArtworkSource(s.canvas, url); } }
        if (needCham && !cancelled) { const d = await extractAlbumTheme(url, getThemeById("obsidian-ember"), img); if (!cancelled) setChameleonTheme(d); }
      } catch { if (!cancelled) { if (needArt) shaderEngineRef.current?.setArtworkSource(null); if (needCham) setChameleonTheme(null); } }
      finally { if (img) img.src = ""; }
    })();
    return () => { cancelled = true; };
  }, [shaderUnsupported, shaderReadySeq, state.themeId, state.shader.id, stageOpen, stageBackdropMode, stageMatchCover, currentTrack?.artworkUrl, proxyBase]);

  useEffect(() => { setChordPreviewAudioPrefs(state.volume, state.muted); }, [state.volume, state.muted]);
  const resolvedPluginApp = useMemo(() => (PLUGINS_ENABLED && activePluginApp ? (pluginSnap.apps.find((a) => a.pluginId === activePluginApp.pluginId && a.id === activePluginApp.appId) ?? null) : null), [activePluginApp, pluginSnap.apps]);
  const pluginNeedsAudio = PLUGINS_ENABLED && ((activeNav === "plugin-app" && Boolean(resolvedPluginApp?.approvedPermissions.includes("audio:reactive"))) || (!pluginSnap.safeMode && pluginSnap.widgets.some((w) => w.active && w.approvedPermissions.includes("audio:reactive"))));
  const pluginNeedsAudioRef = useRef(pluginNeedsAudio); pluginNeedsAudioRef.current = pluginNeedsAudio;

  useEffect(() => {
    let gpuT = 0, idleT = 0;
    const clr = () => { if (gpuT) { window.clearTimeout(gpuT); gpuT = 0; } if (idleT) { window.clearTimeout(idleT); idleT = 0; } };
    const unsub = subscribeVisibility(() => {
      clr();
      if (document.hidden) {
        audio.setVisualsActive(false); closeChordPreviewAudio(); void stateSync.flushPendingSave(true);
        gpuT = window.setTimeout(() => { gpuT = 0; if (document.hidden) { shaderEngineRef.current?.suspendBackbuffer(); void trimRuntimeMemory(true, !audio.isPlaying(), false); } }, 2400);
        idleT = window.setTimeout(() => { idleT = 0; if (!document.hidden || audio.isPlaying()) return; purgeFrontendCaches(playbackQueue.getCurrentTrack(), false); void trimRuntimeMemory(true, true, true); }, 45_000);
      } else {
        void trimRuntimeMemory(false, !audio.isPlaying(), false);
        audio.setVisualsActive(!live.current.state.shader.paused || live.current.stageOpen || pluginNeedsAudioRef.current);
        stateSync.maybeAutoSync();
        if (live.current.activeNav === "discover") {
          if (live.current.discoverFeedTab === "audius" && !audiusFetchedRef.current) loadAudiusFeed();
          else if (live.current.discoverFeedTab === "radio" && !radioFetchedRef.current) loadRadioFeed();
        }
      }
    });
    return () => { clr(); unsub(); };
  }, [audio, playbackQueue, stateSync, purgeFrontendCaches, loadAudiusFeed, loadRadioFeed]);

  useEffect(() => {
    if (!PLUGINS_ENABLED) return;
    const unsub = pluginHost.subscribe(() => { const s = pluginHost.getSnapshot(); setPluginSnap(s); if (s.proxyBase) setProxyBase((p) => p || s.proxyBase); searchCacheRef.current.clear(); });
    void pluginHost.refreshLocal({ backgroundSync: true });
    return () => { unsub(); pluginHost.dispose(); };
  }, []);

  const effectiveProxyBase = proxyBase || pluginSnap.proxyBase;
  useEffect(() => { setArtworkProxyBase(effectiveProxyBase); }, [effectiveProxyBase]);
  useEffect(() => {
    if (!isTauriRuntime() || effectiveProxyBase) return;
    let c = false; void getProxyBaseUrl().then((b) => { if (!c && b) setProxyBase((p) => p || b); }).catch(() => {}); return () => { c = true; };
  }, [effectiveProxyBase]);

  useEffect(() => {
    const applyBase = () => applyThemeCssVars(activeTheme, state.appearance, state.shader.frost);
    applyBase();
    if (!PLUGINS_ENABLED) return;
    applyUiCustomizations({ safeMode: pluginSnap.safeMode, activeSkins: pluginSnap.uiSkins.filter((s) => s.active).map((s) => ({ pluginId: s.pluginId, skin: s, cssText: s.cssText })), userOverrides: pluginSnap.userUiOverrides, proxyBase: effectiveProxyBase, onRestoreTheme: applyBase });
  }, [activeTheme, state.appearance, state.shader.frost, pluginSnap.safeMode, pluginSnap.uiSkins, pluginSnap.userUiOverrides, effectiveProxyBase]);

  const hasAnyUiCustomizations = useMemo(() => {
    const u = pluginSnap.userUiOverrides;
    return pluginSnap.uiSkins.some((s) => s.active) || pluginSnap.widgets.some((w) => w.active)
      || [u.layout, u.typography, u.surface, u.tokens].some((o) => Object.keys(o || {}).length > 0) || Boolean((u.customCss || "").trim());
  }, [pluginSnap.uiSkins, pluginSnap.widgets, pluginSnap.userUiOverrides]);

  const handleToggleUiSafeMode = useCallback(() => {
    const next = !pluginHost.getSnapshot().safeMode; pluginHost.setSafeMode(next);
    showToast(next ? "UI Safe Mode enabled — custom skins & CSS paused (Ctrl+Shift+0)" : "UI Safe Mode off — custom UI restored");
  }, []);

  useEffect(() => {
    if (!PLUGINS_ENABLED) {
      if (activeNav === "plugins" || activeNav === "plugin-app") { setActiveNav("discover"); setActivePluginApp(null); }
      if (providerFilter === "local" || providerFilter === "plugin") setProviderFilter("all");
      return;
    }
    const valid = new Set(pluginSnap.apps.map((a) => `${a.pluginId}:${a.id}`));
    setMountedPluginApps((p) => { const n = p.filter((k) => valid.has(k)); return n.length === p.length ? p : n; });
    if (activeNav === "plugin-app" && !resolvedPluginApp) { setActiveNav("plugins"); setActivePluginApp(null); }
  }, [activeNav, resolvedPluginApp, providerFilter, pluginSnap.apps]);

  const handleLaunchPluginApp = useCallback((pluginId: string, appId: string) => {
    if (!PLUGINS_ENABLED) return;
    const key = `${pluginId}:${appId}`;
    setActivePluginApp({ pluginId, appId }); setMountedPluginApps((p) => [...p.filter((k) => k !== key).slice(-2), key]); setActiveNav("plugin-app");
    if (!effectiveProxyBase && isTauriRuntime()) void pluginHost.ensureProxyBase().then((b) => { if (b) setProxyBase(b); }).catch(() => {});
  }, [effectiveProxyBase]);
  const handleClosePluginStage = useCallback((key: string) => {
    setMountedPluginApps((p) => p.filter((k) => k !== key));
    setActivePluginApp((cur) => { if (cur && `${cur.pluginId}:${cur.appId}` === key) { setActiveNav("plugins"); return null; } return cur; });
  }, []);

  useEffect(() => { if (PLUGINS_ENABLED) { audio.setPluginDspChain(pluginSnap.dspFilters); shaderEngineRef.current?.syncPluginShaders(pluginSnap.shaderSources); } }, [audio, pluginSnap.dspFilters, pluginSnap.shaderSources, shaderReadySeq]);
  useEffect(() => { if (paletteOpen || accountModalOpen || sourcePickerOpen) window.dispatchEvent(new Event("cadence-close-popovers")); }, [paletteOpen, accountModalOpen, sourcePickerOpen]);

  const [docHidden, setDocHidden] = useState(() => (typeof document !== "undefined" ? document.hidden : false));
  useEffect(() => subscribeVisibility(setDocHidden), []);
  const wantEmbedFft = audioSnap.dspMode === "embed-unavailable" && audioSnap.playing && !docHidden && (!state.shader.paused || stageOpen || pluginNeedsAudio);
  useEffect(() => {
    if (!isTauriRuntime()) return;
    void invoke("set_embed_fft_active", { active: wantEmbedFft }).catch(() => {});
    if (!wantEmbedFft) return;
    const u = bindTauriEvent<number[]>("cadence://embed-fft", (p) => { if (Array.isArray(p)) audio.feedExternalFft(p); });
    return () => { u(); void invoke("set_embed_fft_active", { active: false }).catch(() => {}); };
  }, [audio, wantEmbedFft]);

  useEffect(() => {
    const canvas = shaderCanvasRef.current; if (!canvas) return;
    let disposed = false, cleanupInner: (() => void) | null = null;
    void import("./shaders/ShaderEngine").then(({ ShaderEngine: Ctor }) => {
      if (disposed || !shaderCanvasRef.current) return;
      let failed = false; const engine = new Ctor(canvas, () => { failed = true; });
      if (failed || !engine.isSupported()) { engine.dispose(); if (!disposed) { setShaderUnsupported(true); showToast("WebGL2 GPU shaders unavailable — using static Liquid Glass fallback"); } return; }
      shaderEngineRef.current = engine; setShaderUnsupported(false);

      const mediaReduce = window.matchMedia("(prefers-reduced-motion: reduce)");
      let rafId = 0, timerId = 0, focused = typeof document.hasFocus === "function" ? document.hasFocus() : true;
      let lastDraw = performance.now(), lastInteract = lastDraw, ptrX = 0.5, ptrY = 0.2, viewW = window.innerWidth, viewH = window.innerHeight, ptrDirty = false;
      let smoothBeat = 0, smoothBass = 0, lastBeatStr = "0", lastBassStr = "0", slowStreak = 0, fastStreak = 0, emaMs = 16.7, throttled30 = false, throttledAt = 0, probing60 = false, lastUncapped = false, lastNullRow = 0, lastNullNav = 0;

      const els: Record<string, HTMLElement | null> = { playCap: null, dockArt: null, dock: null, badge: null, sidebar: null, mainStage: null, activeNav: null, activeRow: null };
      const STATIC_SEL: Array<[string, string]> = [["playCap", ".play-capsule"], ["dockArt", ".dock-art-btn"], ["dock", ":scope > .transport-dock"], ["badge", ".brand-mark__badge"], ["sidebar", ".sidebar-rail"], ["mainStage", ".main-stage"]];
      const BEAT_KEYS = ["playCap", "dockArt", "dock", "activeNav", "activeRow"] as const, BOUNCE_KEYS = ["sidebar", "mainStage"] as const;

      const refreshTargets = (nowMs: number) => {
        const root = shellRef.current; if (!root) return;
        for (const [k, sel] of STATIC_SEL) if (!els[k]?.isConnected) els[k] = root.querySelector(sel);
        if (!els.activeNav?.isConnected || !els.activeNav.classList.contains("nav-item--active")) { if (els.activeNav?.isConnected) els.activeNav.style.removeProperty("--beat"); els.activeNav = null; if (nowMs - lastNullNav >= 400) { lastNullNav = nowMs; els.activeNav = root.querySelector(".nav-item--active"); } }
        if (!els.activeRow?.isConnected || !els.activeRow.classList.contains("track-row--active")) { if (els.activeRow?.isConnected) els.activeRow.style.removeProperty("--beat"); els.activeRow = null; if (nowMs - lastNullRow >= 400) { lastNullRow = nowMs; els.activeRow = root.querySelector(".track-row--active"); } }
      };
      const writeBeat = (nowMs: number, bv: string, bsv: string, bounce: boolean) => {
        refreshTargets(nowMs);
        if (bv !== lastBeatStr) { for (const k of BEAT_KEYS) els[k]?.style.setProperty("--beat", bv); for (const k of BOUNCE_KEYS) { if (bounce) els[k]?.style.setProperty("--beat", bv); else els[k]?.style.removeProperty("--beat"); } lastBeatStr = bv; }
        if (bsv !== lastBassStr) { els.badge?.style.setProperty("--bass", bsv); lastBassStr = bsv; }
      };
      const resetBeat = () => {
        smoothBeat = smoothBass = 0;
        if (lastBeatStr !== "0") { for (const k of [...BEAT_KEYS, ...BOUNCE_KEYS]) els[k]?.style.setProperty("--beat", "0"); lastBeatStr = "0"; }
        if (lastBassStr !== "0") { els.badge?.style.setProperty("--bass", "0"); lastBassStr = "0"; }
      };
      const clearSched = () => { if (rafId) { cancelAnimationFrame(rafId); rafId = 0; } if (timerId) { window.clearTimeout(timerId); timerId = 0; } };
      const schedRaf = () => { timerId = 0; if (!rafId && !document.hidden) rafId = requestAnimationFrame(frameLoop); };
      const stageTickOn = () => live.current.stageOpen && stageVisualTickRef.current !== null;

      const scheduleNext = (now: number) => {
        if (document.hidden) { if (!audio.isPlaying()) resetBeat(); return; }
        if (stageTickOn()) { lastUncapped = true; rafId = requestAnimationFrame(frameLoop); return; }
        if (engine.isStaticIdle(mediaReduce.matches)) { lastUncapped = false; if (!audio.isPlaying()) resetBeat(); return; }
        const playing = audio.isPlaying(), trans = engine.isTransitioning();
        if (!focused) { lastUncapped = false; if (!playing && !trans) { resetBeat(); return; } timerId = window.setTimeout(schedRaf, 250); return; }
        const mode = live.current.state.appearance.performanceMode, idleAge = now - lastInteract, st = live.current.stageOpen;
        if (playing || trans || live.current.activeNav === "themes" || idleAge < 850 || mode === "ultra") {
          if (throttled30 && !probing60 && playing && mode !== "eco" && now - throttledAt >= 8000) { probing60 = true; fastStreak = slowStreak = 0; emaMs = 16.7; }
          const cap30 = (mode === "eco" && !st && !trans && idleAge >= 850) || (throttled30 && !probing60 && !trans);
          lastUncapped = !cap30;
          if (cap30) timerId = window.setTimeout(schedRaf, 33); else rafId = requestAnimationFrame(frameLoop);
        } else if (mode === "balanced") { lastUncapped = false; if (idleAge < 2600) timerId = window.setTimeout(schedRaf, 33); else { resetBeat(); timerId = window.setTimeout(schedRaf, st ? 42 : 50); } }
        else if (idleAge < 2600) { lastUncapped = false; timerId = window.setTimeout(schedRaf, 56); }
        else { lastUncapped = false; resetBeat(); }
      };

      const wakeLoop = () => { if (document.hidden) return; if (timerId) { window.clearTimeout(timerId); timerId = 0; } if (!rafId) { lastDraw = performance.now(); rafId = requestAnimationFrame(frameLoop); } };
      wakeShaderLoopRef.current = wakeLoop;
      const markInteract = () => { lastInteract = performance.now(); if (focused || stageTickOn()) wakeLoop(); };

      const frameLoop = (now: number) => {
        rafId = 0; if (document.hidden) return;
        const rawDt = Math.max(0.001, (now - lastDraw) / 1000); lastDraw = now;
        const { state: st, stageOpen: stOpen, activeNav: nav } = live.current;
        if (ptrDirty && st.appearance.material !== "solid" && pointerGlowRef.current) { pointerGlowRef.current.style.transform = `translate3d(${(ptrX * viewW - 260).toFixed(1)}px, ${(ptrY * viewH - 260).toFixed(1)}px, 0)`; ptrDirty = false; }
        const af = audio.sampleAudioFrame(rawDt), mode = st.appearance.performanceMode, idleAge = now - lastInteract;
        let dtScale = 1.0;
        if (!audio.isPlaying() && !stOpen && nav !== "themes" && !engine.isTransitioning() && mode !== "ultra" && idleAge > 850) {
          const t = Math.min(1, (idleAge - 850) / 1750); dtScale = mode === "balanced" ? 1.0 - 0.45 * t : (1 - t) * (1 - t);
        }
        engine.render(rawDt * dtScale, af, mediaReduce.matches);
        if (lastUncapped && focused && audio.isPlaying() && !st.shader.paused) {
          const dtMs = rawDt * 1000;
          if (dtMs > 4 && dtMs < 250) {
            engine.reportFrameDeltaMs(dtMs, mode === "eco" || throttled30 ? 33.3 : 16.7); emaMs = emaMs * 0.88 + dtMs * 0.12;
            if (emaMs > 28) { fastStreak = 0; if (++slowStreak >= 18) { throttled30 = true; throttledAt = now; probing60 = false; slowStreak = 0; } }
            else if ((throttled30 || probing60) && emaMs < 19.5) { slowStreak = 0; if (++fastStreak >= 90) { throttled30 = probing60 = false; fastStreak = 0; } }
            else slowStreak = 0;
          }
        }
        if (stOpen && stageVisualTickRef.current) stageVisualTickRef.current(af);
        const bm = st.appearance.beatMotion;
        if (!stOpen && !st.shader.paused && bm !== "off" && !mediaReduce.matches && af.fftActive) {
          const mult = bm === "subtle" ? 0.45 : bm === "bounce" ? 1.55 : 1.0;
          const tb = Math.min(1, (af.beatPulse * 0.8 + af.bass * 0.45) * mult), tbs = Math.min(1, af.bass * mult);
          smoothBeat += (tb - smoothBeat) * (tb > smoothBeat ? 0.55 : 0.16); smoothBass += (tbs - smoothBass) * 0.28;
          writeBeat(now, smoothBeat.toFixed(2), smoothBass.toFixed(2), bm === "bounce");
        } else resetBeat();
        scheduleNext(now);
      };

      engine.setOnDirty(() => { lastInteract = performance.now(); wakeLoop(); });
      engine.setOnContextRestored(() => { if (!disposed) { setShaderReadySeq((s) => s + 1); wakeLoop(); } });
      const cs = live.current.state.shader, ct = activeThemeRef.current;
      engine.setActiveShader(live.current.stageOpen && live.current.stageBackdropMode === "album-mesh" ? "album-mesh" : cs.id);
      engine.setConfig({ reactivity: cs.reactivity, speed: cs.speed, calm: live.current.stageOpen ? 0.14 : cs.calm, paused: cs.paused });
      engine.setColors(ct.shaderColors, ct.polarity);

      const onResize = () => { viewW = window.innerWidth; viewH = window.innerHeight; engine.resize(viewW, viewH, getShaderScale(live.current.state.appearance.performanceMode, live.current.stageOpen)); markInteract(); };
      onResize();
      const onPtr = (e: PointerEvent) => { ptrX = e.clientX / Math.max(viewW, 1); ptrY = e.clientY / Math.max(viewH, 1); ptrDirty = true; engine.setPointer(ptrX, ptrY); if (!engine.isStaticIdle(mediaReduce.matches) || live.current.state.appearance.material !== "solid" || stageTickOn()) markInteract(); };
      const onFocus = () => { focused = true; markInteract(); stateSync.maybeAutoSync(); };
      const onBlur = () => { focused = false; if (!audio.isPlaying() && !engine.isTransitioning() && !stageTickOn()) { clearSched(); resetBeat(); } };
      const onVis = () => { if (document.hidden) { clearSched(); if (!audio.isPlaying()) resetBeat(); } else { if (engine.resumeBackbuffer()) engine.render(0, audio.sampleAudioFrame(0), mediaReduce.matches); markInteract(); } };
      const onReduce = () => { if (mediaReduce.matches) resetBeat(); wakeLoop(); };

      window.addEventListener("resize", onResize); window.addEventListener("pointermove", onPtr, { passive: true });
      window.addEventListener("pointerdown", markInteract, { passive: true }); window.addEventListener("wheel", markInteract, { passive: true });
      window.addEventListener("keydown", markInteract, { passive: true }); window.addEventListener("focus", onFocus); window.addEventListener("blur", onBlur);
      const unsubVis = subscribeVisibility(onVis); mediaReduce.addEventListener("change", onReduce);
      const unsubAudio = audio.subscribe(() => { if (audio.isPlaying()) { if (!document.hidden) wakeLoop(); markInteract(); } else if (!focused || document.hidden) resetBeat(); });
      audio.setVisualsActive(!document.hidden && (!cs.paused || live.current.stageOpen || pluginNeedsAudioRef.current));
      setShaderReadySeq((s) => s + 1); wakeLoop();

      cleanupInner = () => {
        if (wakeShaderLoopRef.current === wakeLoop) wakeShaderLoopRef.current = null;
        clearSched(); resetBeat(); unsubAudio(); engine.setOnDirty(undefined); engine.setOnContextRestored(undefined);
        mediaReduce.removeEventListener("change", onReduce); unsubVis();
        window.removeEventListener("focus", onFocus); window.removeEventListener("blur", onBlur); window.removeEventListener("resize", onResize);
        window.removeEventListener("pointermove", onPtr); window.removeEventListener("pointerdown", markInteract); window.removeEventListener("wheel", markInteract); window.removeEventListener("keydown", markInteract);
        engine.dispose(); if (shaderEngineRef.current === engine) shaderEngineRef.current = null;
      };
    }).catch(() => { if (!disposed) setShaderUnsupported(true); });
    return () => { disposed = true; cleanupInner?.(); cleanupInner = null; };
  }, [audio, stateSync]);

  useEffect(() => {
    if (!shaderUnsupported || !stageOpen || !audioSnap.playing) return;
    let raf = 0, last = performance.now();
    const tick = (now: number) => { raf = 0; if (document.hidden) return; stageVisualTickRef.current?.(audio.sampleAudioFrame(Math.max(0.001, (now - last) / 1000))); last = now; raf = requestAnimationFrame(tick); };
    const unsub = subscribeVisibility((h) => { if (h) { if (raf) { cancelAnimationFrame(raf); raf = 0; } } else if (!raf) { last = performance.now(); raf = requestAnimationFrame(tick); } });
    raf = requestAnimationFrame(tick); return () => { unsub(); if (raf) cancelAnimationFrame(raf); };
  }, [audio, shaderUnsupported, stageOpen, audioSnap.playing]);

  useEffect(() => { if (activeNav === "themes" || stageOpen) wakeShaderLoopRef.current?.(); }, [activeNav, stageOpen]);
  useEffect(() => {
    const engine = shaderEngineRef.current;
    audio.setVisualsActive(!document.hidden && (!state.shader.paused || stageOpen || pluginNeedsAudio));
    if (!engine) return;
    engine.setActiveShader(stageOpen && stageBackdropMode === "album-mesh" ? "album-mesh" : state.shader.id);
    engine.setConfig({ reactivity: state.shader.reactivity, speed: state.shader.speed, calm: stageOpen ? 0.14 : state.shader.calm, paused: state.shader.paused });
    const scale = getShaderScale(state.appearance.performanceMode, stageOpen), toggled = prevStageOpenForResizeRef.current !== stageOpen;
    prevStageOpenForResizeRef.current = stageOpen;
    if (toggled) { const id = window.setTimeout(() => engine.resize(window.innerWidth, window.innerHeight, scale), 340); return () => window.clearTimeout(id); }
    engine.resize(window.innerWidth, window.innerHeight, scale);
  }, [audio, shaderReadySeq, state.shader, state.appearance.performanceMode, stageOpen, stageBackdropMode, pluginNeedsAudio, pluginSnap.shaderSources]);

  useEffect(() => audio.subscribe(() => {
    setAudioSnap((p) => { const n = audio.getSnapshot(); return p.playing === n.playing && p.buffering === n.buffering && p.duration === n.duration && p.error === n.error && p.dspMode === n.dspMode && p.dspNote === n.dspNote && p.effectivePreampDb === n.effectivePreampDb ? p : n; });
  }), [audio]);
  useEffect(() => { if (currentTrack && audioSnap.duration > 0) notation.resyncLyricsForDuration(currentTrack, Math.round(audioSnap.duration * 1000)); }, [notation, currentTrack, audioSnap.duration]);
  useEffect(() => {
    const nextTrack = playbackQueue.planNextTrackForPrefetch(); if (!nextTrack) return;
    const unsub = audio.subscribeTime(() => { if (playbackQueue.maybePrefetchOnTimeUpdate(nextTrack, audio.getSnapshot())) unsub(); });
    return unsub;
  }, [audio, playbackQueue, queue, queueIndex, state.repeat, state.shuffle, currentTrack?.id]);

  const handleTogglePlay = useCallback(() => playbackQueue.togglePlay(live.current.charts), [playbackQueue]);
  useEffect(() => {
    const u1 = audio.onEnded(playbackQueue.handleTrackEnded), u2 = audio.onError(playbackQueue.handlePlaybackError);
    audio.setMediaHandlers({ onPlay: () => { if (!audio.isPlaying()) handleTogglePlay(); }, onPause: () => audio.pause(), onNext: playbackQueue.next, onPrev: playbackQueue.prev });
    return () => { u1(); u2(); };
  }, [audio, playbackQueue, handleTogglePlay]);

  const handleGracefulQuit = useCallback(() => {
    if (quittingRef.current) return;
    quittingRef.current = true; closeChordPreviewAudio(); audio.stop();
    void (async () => { try { await stateSync.flushForQuit(2500); } finally { await quitApp().catch(() => { quittingRef.current = false; }); } })();
  }, [audio, stateSync]);
  const trayRef = useRef({ togglePlay: handleTogglePlay, next: playbackQueue.next, prev: playbackQueue.prev, quit: handleGracefulQuit });
  trayRef.current = { togglePlay: handleTogglePlay, next: playbackQueue.next, prev: playbackQueue.prev, quit: handleGracefulQuit };
  useEffect(() => {
    if (!isTauriRuntime()) return;
    const u1 = bindTauriEvent<string>("cadence://tray-action", (a) => { if (a === "toggle-play") trayRef.current.togglePlay(); else if (a === "next") trayRef.current.next(); else if (a === "prev") trayRef.current.prev(); else if (a === "quit") trayRef.current.quit(); });
    const u2 = bindTauriEvent<{ searchId: number; tracks: Track[] }>("cadence://search-partial", ({ searchId, tracks }) => { if (searchId === activeSearchIdRef.current && Array.isArray(tracks) && tracks.length) setSearchResults(tracks); });
    return () => { u1(); u2(); };
  }, []);

  const handleOpenSourcePicker = useCallback(async () => {
    if (!currentTrack) return;
    const reqId = ++altSourcesReqIdRef.current; setSourcePickerOpen(true); setAltSources([]); setAltSourcesLoading(true);
    try { const c = await findAlternateSources(currentTrack); if (reqId === altSourcesReqIdRef.current) setAltSources(c); }
    catch { if (reqId === altSourcesReqIdRef.current) setAltSources([]); }
    finally { if (reqId === altSourcesReqIdRef.current) setAltSourcesLoading(false); }
  }, [currentTrack]);

  const saveImportedPlaylist = useCallback((imp: ImportedPlaylist): string => {
    const id = nextPlaylistId();
    setState((p) => ({ ...p, playlists: [{ id, name: imp.name, createdAt: new Date().toISOString(), updatedAtMs: Date.now(), source: imp.source, artworkUrl: imp.artworkUrl, tracks: imp.tracks }, ...p.playlists] }));
    showToast(`Imported "${imp.name}" (${imp.tracks.length} tracks from ${imp.source})`); return id;
  }, [nextPlaylistId, setState]);
  const handleImportPlaylistUrl = useCallback(async (url: string) => {
    try { const id = saveImportedPlaylist(await importPlaylistUrl(url)); setActiveNav("playlists"); return id; }
    catch (e) { showToast(e instanceof Error ? e.message : String(e)); return null; }
  }, [saveImportedPlaylist]);
  const handleClearSearch = useCallback(() => { searchReqIdRef.current += 1; activeSearchIdRef.current = null; setSubmittedQuery(""); setSearchResults([]); setSearchError(null); setSearchLoading(false); }, []);

  const runSearch = useCallback(async (raw: string, filterOv?: ProviderKind | "all", keepInput = false) => {
    const q = raw.trim(); if (!q) { handleClearSearch(); return; }
    const rf = filterOv ?? live.current.providerFilter, eff: ProviderKind | "all" = !PLUGINS_ENABLED && (rf === "local" || rf === "plugin") ? "all" : rf;
    const reqId = ++searchReqIdRef.current; activeSearchIdRef.current = null;
    if (filterOv) setProviderFilter(eff);
    if (!keepInput && q.length >= 2 && q.length <= 120) { const low = q.toLowerCase(); setState((p) => ({ ...p, recentSearches: [q, ...p.recentSearches.filter((i) => i.toLowerCase() !== low)].slice(0, 10) })); }
    setSubmittedQuery(q); setActiveNav("discover"); setSearchError(null);
    const ck = `${eff}::${q.toLowerCase()}`, cached = searchCacheRef.current.get(ck);
    if (cached && Date.now() - cached.ts < 5 * 60_000) { setSearchResults(cached.rows); setSearchLoading(false); return; }
    activeSearchIdRef.current = reqId; setSearchLoading(true);
    try {
      const [base, work] = await Promise.allSettled([
        eff === "plugin" ? Promise.resolve([] as Track[]) : searchTracks(q, eff, reqId),
        PLUGINS_ENABLED && (eff === "all" || eff === "plugin") ? pluginHost.searchWorkerProviders(q) : Promise.resolve([] as Track[]),
      ]);
      if (activeSearchIdRef.current === reqId) activeSearchIdRef.current = null;
      const rows = [...(work.status === "fulfilled" ? work.value : []), ...(base.status === "fulfilled" ? base.value : [])];
      if (reqId === searchReqIdRef.current) {
        setSearchResults(rows);
        if (!rows.length && (base.status === "rejected" || (eff === "plugin" && work.status === "rejected"))) {
          const r = base.status === "rejected" ? base.reason : (work as PromiseRejectedResult).reason;
          setSearchError(r instanceof Error ? r.message : String(r));
        } else if (rows.length) {
          const c = searchCacheRef.current; c.delete(ck); c.set(ck, { ts: Date.now(), rows });
          if (c.size > 8) { const o = c.keys().next().value; if (o) c.delete(o); }
        }
      }
    } catch (e) { if (reqId === searchReqIdRef.current) { setSearchError(e instanceof Error ? e.message : String(e)); setSearchResults([]); } }
    finally { if (activeSearchIdRef.current === reqId) activeSearchIdRef.current = null; if (reqId === searchReqIdRef.current) setSearchLoading(false); }
  }, [handleClearSearch, setState]);

  const loadStatsFm = useCallback(async (handle: string, token: string, nextRange: StatsRange) => {
    const reqId = ++statsReqIdRef.current; statsFetchedHandleRef.current = `${handle}::${token}::${nextRange}`; setStatsLoading(true); setStatsError(null);
    try {
      const dash = await fetchStatsFmDashboard(handle, nextRange, token); if (reqId !== statsReqIdRef.current) return;
      setStatsDashboard(dash); const rh = dash.profile.customId || handle; statsFetchedHandleRef.current = `${rh}::${token}::${nextRange}`;
      setCachedStatsProfile({ handle: rh, profile: dash.profile }); saveCachedSfm(rh, dash.profile);
      setState((p) => ({ ...p, statsfmHandle: rh, statsfmToken: token })); showToast(`Linked stats.fm: ${dash.profile.displayName}`);
    } catch (e) { if (reqId === statsReqIdRef.current) { statsFetchedHandleRef.current = ""; setStatsError(e instanceof Error ? e.message : String(e)); } }
    finally { if (reqId === statsReqIdRef.current) setStatsLoading(false); }
  }, [setState]);

  const handleClearRecentSearches = useCallback(() => setState((p) => ({ ...p, recentSearches: [] })), [setState]);
  const handleUpdateAccounts = useCallback(async (a: LinkedAccounts) => { searchCacheRef.current.clear(); await stateSync.commitStateImmediate((p) => ({ ...p, accounts: a })); }, [stateSync]);
  const handleToggleFavorite = useCallback((track: Track) => {
    let rem = false;
    setState((p) => { rem = p.favorites.some((f) => f.id === track.id); return { ...p, favorites: rem ? p.favorites.filter((f) => f.id !== track.id) : [track, ...p.favorites.filter((f) => f.id !== track.id)] }; });
    showToast(rem ? `Removed "${track.title}" from Favorites` : `Saved "${track.title}" to Favorites`, rem ? "info" : "success");
  }, [setState]);
  const handleCommitAddToPlaylist = useCallback((playlistId: string, track: Track) => {
    const out: { status: "added" | "duplicate" | "missing"; name: string } = { status: "missing", name: "" }, now = Date.now();
    setState((p) => {
      const t = p.playlists.find((pl) => pl.id === playlistId); if (!t) return p;
      out.name = t.name; if (t.tracks.some((x) => x.id === track.id)) { out.status = "duplicate"; return p; }
      out.status = "added"; return { ...p, playlists: p.playlists.map((pl) => (pl.id === playlistId ? { ...pl, updatedAtMs: now, tracks: [...pl.tracks, track] } : pl)) };
    });
    if (out.status === "duplicate") showToast(`Already in "${out.name}"`, "info"); else if (out.status === "added") showToast(`Added "${track.title}" to ${out.name}`, "success");
    setPlaylistPickerTrack(null);
  }, [setState]);
  const handleAddToPlaylist = useCallback((track: Track) => {
    const pls = live.current.state.playlists;
    if (pls.length > 1) { setPlaylistPickerTrack(track); return; }
    if (!pls.length) {
      const id = nextPlaylistId(), iso = new Date().toISOString(), now = Date.now();
      setState((p) => p.playlists.length
        ? (p.playlists[0].tracks.some((t) => t.id === track.id) ? p : { ...p, playlists: p.playlists.map((pl, i) => (i === 0 ? { ...pl, updatedAtMs: now, tracks: [...pl.tracks, track] } : pl)) })
        : { ...p, playlists: [{ id, name: "Saved Mix", createdAt: iso, updatedAtMs: now, tracks: [track] }] });
      showToast(`Added "${track.title}" to Saved Mix`, "success"); return;
    }
    handleCommitAddToPlaylist(pls[0].id, track);
  }, [handleCommitAddToPlaylist, nextPlaylistId, setState]);

  const handleSelectTheme = useCallback((themeId: string) => {
    const chosen = getThemeById(themeId, live.current.state.appearance.customThemes);
    setState((p) => ({ ...p, themeId, appearance: { ...p.appearance, customAccent: "" }, shader: themeId === "chameleon" ? { ...p.shader, paused: false } : { ...p.shader, id: chosen.defaultShader, paused: false } }));
    showToast(`Theme: ${chosen.name}`);
  }, [setState]);
  const cycleTheme = useCallback(() => { const c = live.current.state, pool = getAllThemes(c.appearance.customThemes); handleSelectTheme(pool[(pool.findIndex((t) => t.id === c.themeId) + 1) % pool.length].id); }, [handleSelectTheme]);
  const cycleShader = useCallback(() => { const c = live.current.state, pool = getAllShaderPresets(), next = pool[(pool.findIndex((s) => s.id === c.shader.id) + 1) % pool.length]; setState((p) => ({ ...p, shader: { ...p.shader, id: next.id, paused: false } })); showToast(`Shader: ${next.name}`); }, [setState]);
  const handleToggleShaderPause = useCallback(() => setState((p) => ({ ...p, shader: { ...p.shader, paused: !p.shader.paused } })), [setState]);
  const handleProviderChange = useCallback((n: ProviderKind | "all") => { setProviderFilter(n); if (submittedQuery) void runSearch(submittedQuery, n); }, [submittedQuery, runSearch]);
  const handleSeek = useCallback((sec: number) => audio.seek(sec), [audio]);
  const handleVolumeChange = useCallback((v: number) => { audio.setVolume(v, false); setState((p) => ({ ...p, volume: v, muted: false })); }, [audio, setState]);
  const handleToggleMute = useCallback(() => { const c = live.current.state, nm = !c.muted, nv = !nm && c.volume === 0 ? 0.5 : c.volume; audio.setVolume(nv, nm); setState((p) => ({ ...p, volume: nv, muted: nm })); }, [audio, setState]);
  const handleToggleShuffle = useCallback(() => { playbackQueue.resetShuffleForToggle(); setState((p) => ({ ...p, shuffle: !p.shuffle })); }, [playbackQueue, setState]);
  const handleCycleRepeat = useCallback(() => setState((p) => ({ ...p, repeat: p.repeat === "off" ? "all" : p.repeat === "all" ? "one" : "off" })), [setState]);
  const handleToggleCurrentFavorite = useCallback(() => { if (currentTrack) handleToggleFavorite(currentTrack); }, [currentTrack, handleToggleFavorite]);
  const handleOpenStage = useCallback(() => { setStageMounted(true); setStageOpen(true); }, []);
  const handleCloseStage = useCallback(() => setStageOpen(false), []);
  const handleSetStageBackdropMode = useCallback((mode: StageBackdropMode) => { setStageBackdropMode(mode); writeLs(STAGE_BACKDROP_KEY, { mode, matchCover: live.current.stageMatchCover }); }, []);
  const handleToggleStageMatchCover = useCallback(() => { setStageMatchCover((v) => { const n = !v; writeLs(STAGE_BACKDROP_KEY, { mode: live.current.stageBackdropMode, matchCover: n }); return n; }); }, []);
  const handleClosePalette = useCallback(() => setPaletteOpen(false), []);
  const handlePlayQueueIndex = useCallback((i: number) => void playbackQueue.playIndex(i), [playbackQueue]);
  const handleToggleAutoRadio = useCallback(() => setState((p) => ({ ...p, accounts: { ...p.accounts, autoRadio: !p.accounts.autoRadio } })), [setState]);
  const handleQuickSearchFromView = useCallback((q: string) => void runSearch(q), [runSearch]);
  const handleLinkStatsFm = useCallback((h: string, t: string) => void loadStatsFm(h, t, statsRange), [loadStatsFm, statsRange]);
  const handleUnlinkStatsFm = useCallback(() => { statsReqIdRef.current += 1; statsFetchedHandleRef.current = ""; setStatsDashboard(null); setCachedStatsProfile(null); saveCachedSfm("", null); setStatsError(null); setState((p) => ({ ...p, statsfmHandle: "", statsfmToken: "" })); showToast("Unlinked stats.fm account"); }, [setState]);
  const handleStatsRangeChange = useCallback((nr: StatsRange) => { setStatsRange(nr); const c = live.current.state; if (c.statsfmHandle) void loadStatsFm(c.statsfmHandle, c.statsfmToken, nr); }, [loadStatsFm]);
  const handleStatsRefresh = useCallback(() => { const c = live.current.state; if (c.statsfmHandle) void loadStatsFm(c.statsfmHandle, c.statsfmToken, statsRange); }, [loadStatsFm, statsRange]);
  const handleCreatePlaylist = useCallback((name: string) => { const id = nextPlaylistId(); setState((p) => ({ ...p, playlists: [{ id, name, createdAt: new Date().toISOString(), updatedAtMs: Date.now(), tracks: [] }, ...p.playlists] })); showToast(`Created playlist "${name}"`); return id; }, [nextPlaylistId, setState]);
  const handleDeletePlaylist = useCallback((id: string) => { setState((p) => ({ ...p, playlists: p.playlists.filter((pl) => pl.id !== id) })); showToast("Deleted playlist"); }, [setState]);
  const handleRemoveFromPlaylist = useCallback((pid: string, idx: number) => { const now = Date.now(); setState((p) => ({ ...p, playlists: p.playlists.map((pl) => (pl.id === pid ? { ...pl, updatedAtMs: now, tracks: pl.tracks.filter((_, i) => i !== idx) } : pl)) })); }, [setState]);
  const handleLoadUpNextNow = useCallback(() => { const t = playbackQueue.getCurrentTrack(); if (t) void playbackQueue.appendAutoRadio(t, false); }, [playbackQueue]);
  const handleChangeEq = useCallback((eq: PersistedState["eq"]) => { applyEqToAudio(audio, eq); setState((p) => ({ ...p, eq })); }, [audio, setState]);
  const handleChangeShader = useCallback((shader: PersistedState["shader"]) => setState((p) => ({ ...p, shader })), [setState]);
  const handleChangeAppearance = useCallback((appearance: AppearanceConfig) => setState((p) => ({ ...p, appearance })), [setState]);
  const registerStageVisualTick = useCallback((cb: ((f: AudioAnalysisFrame) => void) | null) => { stageVisualTickRef.current = cb; if (cb) wakeShaderLoopRef.current?.(); }, []);
  const getAudioFrame = useCallback(() => audio.getLatestAudioFrame(), [audio]);
  const handleSaveCustomTheme = useCallback((preset: CustomThemePreset) => { setState((p) => ({ ...p, themeId: preset.id, shader: { ...p.shader, id: preset.defaultShader || p.shader.id }, appearance: { ...p.appearance, customAccent: "", customThemes: [preset, ...p.appearance.customThemes.filter((t) => t.id !== preset.id)] } })); showToast(`Saved custom theme "${preset.name}"`); }, [setState]);
  const handleDeleteCustomTheme = useCallback((id: string) => { setState((p) => ({ ...p, themeId: p.themeId === id ? "obsidian-ember" : p.themeId, appearance: { ...p.appearance, customThemes: p.appearance.customThemes.filter((t) => t.id !== id) } })); showToast("Deleted custom theme"); }, [setState]);
  const handleChangeLyricsChords = useCallback((next: LyricsChordConfig) => { const was = live.current.state.lyricsChords.enabled; setState((p) => ({ ...p, lyricsChords: next })); if (was !== next.enabled) showToast(next.enabled ? "Chord Mode enabled in lyrics" : "Chord Mode disabled"); }, [setState]);
  const handleChangePerformanceMode = useCallback((mode: PerformanceMode) => setState((p) => ({ ...p, appearance: { ...p.appearance, performanceMode: mode } })), [setState]);
  const handleTrimMemoryNow = useCallback(async () => { purgeFrontendCaches(playbackQueue.getCurrentTrack(), true); await trimRuntimeMemory(false, !audio.isPlaying(), true); showToast("Trimmed runtime memory and cleared idle caches"); }, [audio, playbackQueue, purgeFrontendCaches]);

  const sourcePickerPresence = usePresence(sourcePickerOpen && Boolean(currentTrack), 200);
  const playlistPickerPresence = usePresence(Boolean(playlistPickerTrack), 200);
  useDialogFocus(sourcePickerOpen && Boolean(currentTrack), sourcePickerRef);
  useDialogFocus(Boolean(playlistPickerTrack), playlistPickerRef);
  useEffect(() => { if (scrollRegionRef.current) scrollRegionRef.current.scrollTop = 0; }, [activeNav]);

  useEffect(() => {
    const hasModal = () => Boolean(document.querySelector('[role="dialog"][aria-modal="true"]:not(.stage-overlay)'));
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey) {
        const lk = e.key.toLowerCase();
        if (lk === "p") { if (accountModalOpen || sourcePickerOpen || Boolean(playlistPickerTrack) || stageOpen || (!paletteOpen && hasModal())) return; e.preventDefault(); setPaletteOpen((v) => !v); return; }
        if (lk === "k") { if (accountModalOpen || paletteOpen || sourcePickerOpen || Boolean(playlistPickerTrack) || stageOpen || hasModal()) return; e.preventDefault(); searchInputRef.current?.focus(); searchInputRef.current?.select(); return; }
        if (e.shiftKey && (e.code === "Digit0" || e.key === ")" || e.key === "0")) { if (!PLUGINS_ENABLED) return; e.preventDefault(); handleToggleUiSafeMode(); return; }
      }
      const el = e.target as HTMLElement | null, tag = el?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || tag === "IFRAME" || el?.isContentEditable) { if (e.key === "Escape" && tag !== "IFRAME") el?.blur(); return; }
      if (e.key === "Escape") { if (accountModalOpen) return; if (playlistPickerTrack) setPlaylistPickerTrack(null); else if (paletteOpen) setPaletteOpen(false); else if (sourcePickerOpen) setSourcePickerOpen(false); else if (stageOpen) setStageOpen(false); return; }
      if (e.defaultPrevented || accountModalOpen || paletteOpen || sourcePickerOpen || Boolean(playlistPickerTrack) || hasModal() || activeNav === "plugin-app" || e.ctrlKey || e.metaKey || e.altKey) return;
      const lower = e.key.toLowerCase();
      if (e.key === "/") { if (!stageOpen) { e.preventDefault(); searchInputRef.current?.focus(); } }
      else if (e.code === "Space") { if (e.repeat || (el?.closest("button, a[href], summary, [role='button'], [role='tab'], [role='switch'], [role='checkbox'], [role='radio'], [role='menuitem'], [role='option']") && keyboardNavRef.current)) return; e.preventDefault(); handleTogglePlay(); }
      else if (lower === "n") playbackQueue.next();
      else if (lower === "p") playbackQueue.prev();
      else if (e.key.startsWith("Arrow")) {
        if (el?.closest("[role='slider'], [role='listbox'], [role='menu'], [role='radiogroup'], [role='tablist'], [role='combobox']")) return;
        e.preventDefault();
        if (e.key === "ArrowRight") audio.seek(audio.getCurrentTime() + 5);
        else if (e.key === "ArrowLeft") audio.seek(Math.max(0, audio.getCurrentTime() - 5));
        else { const nv = Math.round(Math.max(0, Math.min(1, live.current.state.volume + (e.key === "ArrowUp" ? 0.05 : -0.05))) * 100) / 100; audio.setVolume(nv, false); setState((p) => ({ ...p, volume: nv, muted: false })); }
      } else if (lower === "m") handleToggleMute();
      else if (lower === "f") { setStageMounted(true); setStageOpen((v) => !v); }
      else if (lower === "t") cycleTheme();
      else if (lower === "v") cycleShader();
    };
    window.addEventListener("keydown", onKey); return () => window.removeEventListener("keydown", onKey);
  }, [audio, playbackQueue, handleTogglePlay, handleToggleMute, cycleTheme, cycleShader, handleToggleUiSafeMode, setState, stageOpen, sourcePickerOpen, playlistPickerTrack, paletteOpen, accountModalOpen, activeNav]);

  const paletteActions = useMemo<PaletteAction[]>(() => {
    if (!paletteOpen) return [];
    const navs: Array<[NavSection, string]> = [["discover", "Go to Discover"], ["profile", "Go to Profile & Customization"], ["statsfm", "Go to stats.fm"], ["accounts", "Go to Sources & Links"], ["playlists", "Go to Playlists"], ["queue", "Go to Up Next & Notation"], ["equalizer", "Go to Equalizer"], ["themes", "Go to Themes & Shaders"], ...(PLUGINS_ENABLED ? [["plugins", "Go to Plugins"] as [NavSection, string]] : []), ["settings", "Go to Settings"]];
    return [
      ...navs.map(([id, label]) => ({ id: `nav-${id}`, label, category: "Navigate", run: () => setActiveNav(id) })),
      { id: "account-open", label: accountStatus.signedIn ? `Manage Cadence Account (@${accountStatus.username})` : "Sign In or Create Encrypted Cadence Account", category: "Account", hint: accountStatus.signedIn ? "Encrypted vault status, sync server & password" : "Optional · Guest Mode stays active if skipped", run: () => handleOpenAccount("signin") },
      ...(canCloudSync(accountStatus) ? [{ id: "account-sync-now", label: "Sync Encrypted Account Now", category: "Account", hint: "Push and merge latest favorites, playlists, themes & EQ", run: () => void stateSync.syncNow(false) }] : []),
      ...(accountStatus.signedIn ? [{ id: "account-sign-out", label: "Sign Out to Guest Mode", category: "Account", hint: "Restores your untouched local Guest library", run: () => void stateSync.signOut() }] : []),
      { id: "act-chords", label: live.current.state.lyricsChords.enabled ? "Disable Chord Mode in Lyrics" : "Enable Chord Mode in Lyrics", category: "Lyrics", hint: "Show verified guitar, piano & ukulele chords above lyrics", run: () => handleChangeLyricsChords({ ...live.current.state.lyricsChords, enabled: !live.current.state.lyricsChords.enabled }) },
      { id: "act-stage", label: "Open Fullscreen Shader Stage", category: "Playback", hint: "Shortcut: F", run: handleOpenStage },
      ...[15, 30, 45, 60, 0].map((m) => ({ id: `sleep-${m}`, label: m === 0 ? "Cancel Sleep Timer" : `Set Sleep Timer: ${m} minutes`, category: "Sleep", hint: m === 0 ? "Turn off timer" : "15s gentle exponential fade-out", run: () => setSleepTimerMinutes(m) })),
      ...[{ rate: 0.8, pitch: false, label: "Tempo: 0.80× Slowed + Vinyl Pitch" }, { rate: 1.0, pitch: true, label: "Tempo: 1.00× Studio Original" }, { rate: 1.2, pitch: true, label: "Tempo: 1.20× Focus Boost" }].map((t) => ({ id: `tempo-${t.rate}`, label: t.label, category: "DSP", run: () => { const eq = { ...live.current.state.eq, playbackRate: t.rate, preservesPitch: t.pitch }; audio.setDspOptions(eq); setState((p) => ({ ...p, eq })); showToast(t.label); } })),
      ...(["eco", "balanced", "ultra"] as const).map((m) => ({ id: `perf-${m}`, label: `Render Efficiency: ${m.toUpperCase()}`, category: "Performance", run: () => { setState((p) => ({ ...p, appearance: { ...p.appearance, performanceMode: m } })); showToast(`Efficiency: ${m}`); } })),
      ...(["off", "subtle", "pulse", "bounce"] as const).map((bm) => ({ id: `beat-${bm}`, label: `UI Beat Motion: ${bm.toUpperCase()}`, category: "Visuals", run: () => { setState((p) => ({ ...p, appearance: { ...p.appearance, beatMotion: bm } })); showToast(`Beat Motion: ${bm}`); } })),
      ...getAllThemes(state.appearance.customThemes).map((th) => ({ id: `theme-${th.id}`, label: `Theme: ${th.name}`, category: "Theme", hint: th.tagline, run: () => handleSelectTheme(th.id) })),
      ...getAllShaderPresets().map((sh) => ({ id: `shader-${sh.id}`, label: `Shader: ${sh.name}`, category: "Shader", hint: sh.description, run: () => { setState((p) => ({ ...p, shader: { ...p.shader, id: sh.id, paused: false } })); showToast(`Shader: ${sh.name}`); } })),
      ...(PLUGINS_ENABLED ? [
        { id: "plugin-safe-mode", label: pluginSnap.safeMode ? "Exit UI Safe Mode (Restore Custom UI)" : "Enable UI Safe Mode (Disable Custom UI)", category: "Plugins", hint: "Shortcut: Ctrl+Shift+0", run: handleToggleUiSafeMode },
        ...pluginSnap.uiSkins.map((s) => ({ id: `plugin-skin-${s.key}`, label: `${s.active ? "Disable" : "Apply"} UI Skin: ${s.name}`, category: "Plugins", hint: s.pluginName, run: () => { pluginHost.setSkinActive(s.key, !s.active); showToast(`${s.name} ${s.active ? "disabled" : "applied"}`); } })),
        ...pluginSnap.apps.map((a) => ({ id: `plugin-app-${a.pluginId}-${a.id}`, label: `Launch ${a.title}`, category: "Plugins", hint: a.subtitle || a.pluginName, run: () => handleLaunchPluginApp(a.pluginId, a.id) })),
        ...pluginSnap.commands.filter((c) => !pluginSnap.apps.some((a) => a.pluginId === c.pluginId)).map((c) => ({ id: `plugin-cmd-${c.pluginId}-${c.id}`, label: c.title, category: "Plugins", hint: c.hint || c.pluginName, run: () => { if (c.pluginId === "cadence.local-library" && c.id === "rescan") void pluginHost.scanLocalLibrary().then((tr) => showToast(`Local Library: indexed ${tr.length} tracks`)).catch((e) => showToast(e instanceof Error ? e.message : String(e))); else setActiveNav("plugins"); } })),
      ] : []),
      { id: "app-quit", label: "Quit Cadence", category: "App", hint: "Exit completely from system tray", run: handleGracefulQuit },
    ];
  }, [paletteOpen, accountStatus, state.appearance.customThemes, pluginSnap.enabledCount, pluginSnap.safeMode, pluginSnap.uiSkins, pluginSnap.commands, pluginSnap.apps, pluginSnap.shaderSources, handleLaunchPluginApp, handleToggleUiSafeMode, handleSelectTheme, audio, handleOpenAccount, stateSync, setState, handleOpenStage, handleChangeLyricsChords, setSleepTimerMinutes, handleGracefulQuit]);

  const handleOpenPalette = useCallback(() => setPaletteOpen(true), []), handleOpenThemes = useCallback(() => setActiveNav("themes"), []), handleOpenEq = useCallback(() => setActiveNav("equalizer"), []);
  const handleOpenQueue = useCallback(() => setActiveNav("queue"), []), handleOpenAccountsNav = useCallback(() => setActiveNav("accounts"), []), handleOpenPlaylistsNav = useCallback(() => setActiveNav("playlists"), []);
  const handleOpenProfileNav = useCallback(() => setActiveNav("profile"), []), handleOpenPluginsNav = useCallback(() => setActiveNav("plugins"), []), handleOpenSignInAccount = useCallback(() => handleOpenAccount("signin"), [handleOpenAccount]);
  const handlePlayProfileTrack = useCallback((t: Track, list?: Track[]) => playbackQueue.playTrack(t, 0, list ?? [t]), [playbackQueue]);
  const handlePauseAudio = useCallback(() => audio.pause(), [audio]);
  const handleOpenSheetMusic = useCallback(() => { setState((p) => ({ ...p, lyricsChords: { ...p.lyricsChords, enabled: true, notationMode: p.lyricsChords.notationMode === "chords" ? "sheet" : (p.lyricsChords.notationMode || "sheet") } })); handleOpenStage(); }, [setState, handleOpenStage]);
  const handlePlayLocalTracks = useCallback((tracks: Track[], idx = 0) => { if (tracks[idx]) playbackQueue.playTrack(tracks[idx], idx, tracks); }, [playbackQueue]);
  const handleResetUserUiOverrides = useCallback(() => { pluginHost.resetUserUiOverrides(); showToast("Custom UI overrides reset"); }, []);
  const handlePlayYouTubeVideoAudio = useCallback((v: { videoId: string; title: string; artist: string; durationMs: number; artworkUrl: string }) => {
    const t: Track = { id: `yt-${v.videoId}`, title: v.title, artist: v.artist, album: "YouTube", durationMs: v.durationMs, artworkUrl: v.artworkUrl, provider: "youtube", sourceId: v.videoId, externalUrl: `https://www.youtube.com/watch?v=${v.videoId}` };
    playbackQueue.playTrack(t, 0, [t]); showToast(`Playing "${v.title}" in Cadence Audio EQ`);
  }, [playbackQueue]);
  const handleFindAltSourceFromEq = useCallback(() => { void handleOpenSourcePicker(); }, [handleOpenSourcePicker]);

  const viewFallback = useMemo(() => <div className="track-list">{[0, 1, 2, 3].map((i) => <div key={i} className="skeleton-row" />)}</div>, []);
  const themeKey = `${activeTheme.id}:${activeTheme.polarity}:${activeTheme.tokens.accent}:${activeTheme.tokens.bg}:${state.appearance.customAccent}`;
  const slotNode = (slot: "titlebar" | "sidebar" | "transport") => PLUGINS_ENABLED
    ? <PluginWidgetSlot slot={slot} widgets={pluginSnap.widgets} safeMode={pluginSnap.safeMode} proxyBase={effectiveProxyBase} themeKey={themeKey} audio={audio} isPlaying={audioSnap.playing} currentTrack={currentTrack} occluded={stageOpen} /> : null;
  const titlebarWidgetSlot = useMemo(() => slotNode("titlebar"), [pluginSnap.widgets, pluginSnap.safeMode, effectiveProxyBase, themeKey, audio, audioSnap.playing, currentTrack, stageOpen]);
  const sidebarWidgetSlot = useMemo(() => slotNode("sidebar"), [pluginSnap.widgets, pluginSnap.safeMode, effectiveProxyBase, themeKey, audio, audioSnap.playing, currentTrack, stageOpen]);
  const transportWidgetSlot = useMemo(() => slotNode("transport"), [pluginSnap.widgets, pluginSnap.safeMode, effectiveProxyBase, themeKey, audio, audioSnap.playing, currentTrack, stageOpen]);

  return (
    <div ref={shellRef} className={stageOpen ? "app-shell app-shell--stage-open" : "app-shell"}>
      <div className="shader-backdrop" aria-hidden="true">{!shaderUnsupported && <canvas ref={shaderCanvasRef} />}</div>
      <div className="cadence-ui-wallpaper" aria-hidden="true" />
      {state.appearance.material !== "solid" && <div ref={pointerGlowRef} className="glass-pointer-glow" aria-hidden="true" />}

      <TitleBar submittedQuery={submittedQuery} onSearchSubmit={runSearch} onClearSearch={handleClearSearch} providerFilter={providerFilter} onProviderChange={handleProviderChange}
        searchInputRef={searchInputRef} activeThemeName={activeTheme.name} activeShaderName={activeShaderPreset.name} shaderPaused={state.shader.paused}
        onCycleTheme={cycleTheme} onCycleShader={cycleShader} onToggleShaderPause={handleToggleShaderPause} onOpenPalette={handleOpenPalette} onOpenThemes={handleOpenThemes}
        hasPluginSearch={PLUGINS_ENABLED && pluginSnap.providers.length > 0} hasUiCustomizations={hasAnyUiCustomizations} uiSafeMode={pluginSnap.safeMode} onToggleUiSafeMode={handleToggleUiSafeMode} titlebarWidgetSlot={titlebarWidgetSlot} />

      <div className="workspace-body">
        <SidebarRail active={activeNav} onSelect={setActiveNav} queueCount={queue.length} favoritesCount={state.favorites.length} linkedAccountsCount={linkedAccountsCount}
          pluginsCount={PLUGINS_ENABLED ? pluginSnap.enabledCount : 0} pluginApps={PLUGINS_ENABLED ? pluginSnap.apps : EMPTY_PLUGIN_APPS}
          activePluginAppKey={PLUGINS_ENABLED && activePluginApp ? `${activePluginApp.pluginId}:${activePluginApp.appId}` : null} onLaunchPluginApp={handleLaunchPluginApp}
          statsfmProfile={statsDashboard?.profile ?? (cachedStatsProfile && cachedStatsProfile.handle === state.statsfmHandle ? cachedStatsProfile.profile : null)}
          statsfmCurrent={statsDashboard?.currentlyPlaying ?? null} linkedHandle={state.statsfmHandle} accountStatus={accountStatus} accountSyncing={accountSyncing}
          onOpenAccount={handleOpenAccount} userProfile={state.userProfile} sidebarWidgetSlot={sidebarWidgetSlot} />

        <main className="glass-panel main-stage">
          <div ref={scrollRegionRef} className={`scroll-region ${activeNav === "plugin-app" ? "scroll-region--plugin-app" : ""}`}>
            {activeNav === "discover" && (
              <DiscoverView searchQuery={submittedQuery} searchResults={searchResults} searchLoading={searchLoading} searchError={searchError} charts={charts} chartsLoading={chartsLoading}
                ytShelves={ytShelves} audiusTrending={audiusTrending} audiusLoading={audiusLoading} radioStations={radioStations} radioLoading={radioLoading} providerFilter={providerFilter}
                currentTrackId={currentTrack?.id} isPlaying={audioSnap.playing} favoriteIds={favoriteIds} proxyBase={effectiveProxyBase} recentSearches={state.recentSearches}
                onClearRecentSearches={handleClearRecentSearches} feedTab={discoverFeedTab} onSelectFeedTab={handleSelectFeedTab} onQuickSearch={runSearch} onClearSearch={handleClearSearch}
                onPlayTrack={playbackQueue.playTrack} onAddToQueue={playbackQueue.addToQueue} onToggleFavorite={handleToggleFavorite} onAddToPlaylist={handleAddToPlaylist} onRefreshCharts={handleRefreshDiscover} />
            )}
            <Suspense fallback={viewFallback}>
              {activeNav === "profile" && <ProfileView accountStatus={accountStatus} accountSyncing={accountSyncing} profile={state.userProfile} themeBgHex={activeTheme.tokens.bg} currentTrack={currentTrack} isPlaying={audioSnap.playing} favorites={state.favorites} playlists={state.playlists} onSaveProfile={handleSaveUserProfile} onOpenAccount={handleOpenSignInAccount} onPlayTrack={handlePlayProfileTrack} onOpenPlaylists={handleOpenPlaylistsNav} onNotify={showToast} />}
              {activeNav === "statsfm" && <StatsFmView linkedHandle={state.statsfmHandle} linkedToken={state.statsfmToken} range={statsRange} dashboard={statsDashboard} loading={statsLoading} error={statsError} currentTrackId={currentTrack?.id} isPlaying={audioSnap.playing} favoriteIds={favoriteIds} proxyBase={effectiveProxyBase} onLinkAccount={handleLinkStatsFm} onUnlinkAccount={handleUnlinkStatsFm} onRangeChange={handleStatsRangeChange} onRefresh={handleStatsRefresh} onPlayTrack={playbackQueue.playTrack} onAddToQueue={playbackQueue.addToQueue} onToggleFavorite={handleToggleFavorite} onAddToPlaylist={handleAddToPlaylist} onSearchArtistOrAlbum={handleQuickSearchFromView} onToast={showToast} />}
              {activeNav === "accounts" && <AccountsView accounts={state.accounts} currentTrackId={currentTrack?.id} isPlaying={audioSnap.playing} favoriteIds={favoriteIds} onUpdateAccounts={handleUpdateAccounts} onImportPlaylistObject={saveImportedPlaylist} onImportUrl={handleImportPlaylistUrl} onQuickSearch={handleQuickSearchFromView} onPlayTrack={playbackQueue.playTrack} onAddToQueue={playbackQueue.addToQueue} onToggleFavorite={handleToggleFavorite} onAddToPlaylist={handleAddToPlaylist} onToast={showToast} />}
              {activeNav === "playlists" && <PlaylistsView favorites={state.favorites} playlists={state.playlists} currentTrackId={currentTrack?.id} isPlaying={audioSnap.playing} favoriteIds={favoriteIds} onCreatePlaylist={handleCreatePlaylist} onDeletePlaylist={handleDeletePlaylist} onImportPlaylistUrl={handleImportPlaylistUrl} onRemoveFromPlaylist={handleRemoveFromPlaylist} onPlayTrack={playbackQueue.playTrack} onAddToQueue={playbackQueue.addToQueue} onToggleFavorite={handleToggleFavorite} onAddToPlaylist={handleAddToPlaylist} />}
              {activeNav === "queue" && <QueueView suspended={stageOpen} audio={audio} queue={queue} currentIndex={queueIndex} currentTrack={currentTrack} history={history} autoRadio={state.accounts.autoRadio} autoRadioLoading={autoRadioLoading} lyrics={lyrics} lyricsLoading={lyricsLoading} lyricsError={lyricsError} lyricsChords={state.lyricsChords} chordChart={chordChart} chordLoading={chordLoading} chordError={chordError} sheetData={sheetData} sheetLoading={sheetLoading} sheetError={sheetError} onToggleAutoRadio={handleToggleAutoRadio} onLoadUpNextNow={handleLoadUpNextNow} onSeek={handleSeek} onPlayQueueIndex={handlePlayQueueIndex} onMoveQueueItem={playbackQueue.moveItem} onRemoveQueueItem={playbackQueue.removeItem} onClearQueue={playbackQueue.clearQueue} onPlayHistoryTrack={playbackQueue.playHistoryTrack} onRetryLyrics={handleRetryLyrics} onChangeLyricsChords={handleChangeLyricsChords} onSelectChordVersion={handleSelectChordVersion} onSearchCustomChordChart={handleSearchCustomChordChart} onSelectSheetVersion={selectSheetVersion} onSearchCustomSheet={searchCustomSheet} onOpenLocalScore={openLocalScore} onRetrySheet={retrySheet} />}
              {activeNav === "equalizer" && <EqualizerView eq={state.eq} themeKey={themeKey} dspMode={audioSnap.dspMode} dspNote={audioSnap.dspNote} activeTrackTitle={currentTrack?.title ?? ""} extraPresets={PLUGINS_ENABLED ? pluginSnap.eqPresets : EMPTY_PLUGIN_EQ_PRESETS} onChangeEq={handleChangeEq} onFindAlternateSource={currentTrack ? handleFindAltSourceFromEq : undefined} onOpenAccounts={handleOpenAccountsNav} onOpenPlugins={PLUGINS_ENABLED ? handleOpenPluginsNav : undefined} />}
              {PLUGINS_ENABLED && activeNav === "plugins" && <PluginsView snapshot={pluginSnap} onPlayLocalTracks={handlePlayLocalTracks} onLaunchApp={handleLaunchPluginApp} onToggleSafeMode={handleToggleUiSafeMode} onResetUserUiOverrides={handleResetUserUiOverrides} />}
              {PLUGINS_ENABLED && mountedPluginApps.length > 0 && <PluginStagePool apps={pluginSnap.apps} activeAppKey={activePluginApp ? `${activePluginApp.pluginId}:${activePluginApp.appId}` : null} mountedKeys={mountedPluginApps} isPluginAppView={activeNav === "plugin-app"} proxyBase={effectiveProxyBase} themeKey={themeKey} audio={audio} isPlaying={audioSnap.playing} currentTrack={currentTrack} onPauseMusic={handlePauseAudio} onPlayYouTubeVideoAudio={handlePlayYouTubeVideoAudio} onToast={showToast} onBackToPlugins={handleOpenPluginsNav} onCloseStage={handleClosePluginStage} />}
              {activeNav === "themes" && <ThemesShadersView activeThemeId={state.themeId} shader={state.shader} appearance={state.appearance} pluginRevision={pluginSnap.revision} onSelectTheme={handleSelectTheme} onChangeShader={handleChangeShader} onChangeAppearance={handleChangeAppearance} onSaveCustomTheme={handleSaveCustomTheme} onDeleteCustomTheme={handleDeleteCustomTheme} />}
              {activeNav === "settings" && <SettingsView lyricsChords={state.lyricsChords} autoRadio={state.accounts.autoRadio} performanceMode={state.appearance.performanceMode} onChangeLyricsChords={handleChangeLyricsChords} onToggleAutoRadio={handleToggleAutoRadio} onChangePerformanceMode={handleChangePerformanceMode} onTrimMemoryNow={handleTrimMemoryNow} onNavigate={setActiveNav} accountStatus={accountStatus} accountSyncing={accountSyncing} onOpenAccount={handleOpenAccount} onSyncAccountNow={handleSyncAccountNow} onSignOutAccount={stateSync.signOut} />}
            </Suspense>
          </div>
        </main>
      </div>

      <TransportDock audio={audio} currentTrack={currentTrack} activeQualityLabel={activeQualityLabel} playing={audioSnap.playing} buffering={audioSnap.buffering || resolvingId !== null} duration={audioSnap.duration}
        volume={state.volume} muted={state.muted} shuffle={state.shuffle} repeat={state.repeat} isFavorite={currentTrack ? favoriteIds.has(currentTrack.id) : false}
        onTogglePlay={handleTogglePlay} onNext={playbackQueue.next} onPrev={playbackQueue.prev} onSeek={handleSeek} onVolumeChange={handleVolumeChange} onToggleMute={handleToggleMute}
        onToggleShuffle={handleToggleShuffle} onCycleRepeat={handleCycleRepeat} onToggleFavorite={handleToggleCurrentFavorite} onOpenSources={handleOpenSourcePicker} onOpenStage={handleOpenStage}
        onOpenSheet={handleOpenSheetMusic} sheetActive={state.lyricsChords.enabled && (state.lyricsChords.notationMode || "chords") !== "chords"} onOpenEq={handleOpenEq} onOpenQueue={handleOpenQueue}
        onCycleSleepTimer={handleCycleSleepTimer} activeNav={activeNav} suspended={stageOpen} transportWidgetSlot={transportWidgetSlot} />

      {paletteOpen && <Suspense fallback={null}><CommandPalette open={paletteOpen} onClose={handleClosePalette} actions={paletteActions} /></Suspense>}
      {(accountModalLoaded || accountModalOpen) && (
        <Suspense fallback={null}><AccountModal open={accountModalOpen} initialTab={accountModalTab} status={accountStatus} hasGuestData={hasGuestData} syncing={accountSyncing} userProfile={state.userProfile} onClose={handleCloseAccount} onOpenProfile={handleOpenProfileNav} onAuthComplete={stateSync.applyAuthComplete} onSyncComplete={stateSync.applySyncResult} onStatusChange={stateSync.setAccountStatus} onSyncNow={() => stateSync.syncNow(false)} onSignOut={stateSync.signOut} onFlushPendingSave={() => stateSync.flushPendingSave(false)} /></Suspense>
      )}
      {stageMounted && (
        <Suspense fallback={null}>
          <FullscreenStage audio={audio} open={stageOpen} onClose={handleCloseStage} currentTrack={currentTrack} activeQualityLabel={activeQualityLabel} playing={audioSnap.playing}
            buffering={audioSnap.buffering || resolvingId !== null} duration={audioSnap.duration} volume={state.volume} muted={state.muted} shuffle={state.shuffle} repeat={state.repeat}
            isFavorite={currentTrack ? favoriteIds.has(currentTrack.id) : false} activeThemeName={activeTheme.name} activeShaderName={activeShaderPreset.name} shaderPaused={state.shader.paused}
            stageBackdropMode={stageBackdropMode} stageMatchCover={stageMatchCover} lyrics={lyrics} lyricsLoading={lyricsLoading} lyricsSettled={!lyricsLoading && lyricsTrackId === (currentTrack?.id ?? null)}
            lyricsError={lyricsError} lyricsChords={state.lyricsChords} chordChart={chordChart} chordLoading={chordLoading} chordError={chordError} sheetData={sheetData} sheetLoading={sheetLoading}
            sheetError={sheetError} queue={queue} queueIndex={queueIndex} autoRadio={state.accounts.autoRadio} registerVisualTick={registerStageVisualTick} getAudioFrame={getAudioFrame}
            onTogglePlay={handleTogglePlay} onNext={playbackQueue.next} onPrev={playbackQueue.prev} onSeek={handleSeek} onVolumeChange={handleVolumeChange} onToggleMute={handleToggleMute}
            onToggleShuffle={handleToggleShuffle} onCycleRepeat={handleCycleRepeat} onToggleFavorite={handleToggleCurrentFavorite} onOpenSources={handleOpenSourcePicker}
            onPlayQueueIndex={handlePlayQueueIndex} onToggleAutoRadio={handleToggleAutoRadio} onCycleSleepTimer={handleCycleSleepTimer} onCycleTheme={cycleTheme} onCycleShader={cycleShader}
            onToggleShaderPause={handleToggleShaderPause} onSetStageBackdropMode={handleSetStageBackdropMode} onToggleStageMatchCover={handleToggleStageMatchCover} onRetryLyrics={handleRetryLyrics}
            onChangeLyricsChords={handleChangeLyricsChords} onSelectChordVersion={handleSelectChordVersion} onSearchCustomChordChart={handleSearchCustomChordChart}
            onSelectSheetVersion={selectSheetVersion} onSearchCustomSheet={searchCustomSheet} onOpenLocalScore={openLocalScore} onRetrySheet={retrySheet}
            modalOpen={paletteOpen || sourcePickerOpen || accountModalOpen || Boolean(playlistPickerTrack)} />
        </Suspense>
      )}

      {sourcePickerPresence.mounted && currentTrack && (
        <div role="dialog" aria-modal="true" aria-label="Switch Audio Source" className="modal-backdrop" data-state={sourcePickerPresence.state} style={sourcePickerPresence.state === "closing" ? { pointerEvents: "none" } : undefined} onClick={() => setSourcePickerOpen(false)}>
          <div ref={sourcePickerRef} className="glass-panel glass-panel--solid modal-dialog source-picker-dialog" data-state={sourcePickerPresence.state} onClick={(e) => e.stopPropagation()}>
            <div className="source-picker-dialog__head">
              <div className="source-picker-dialog__copy"><div className="source-picker-dialog__title">Switch Audio Source</div><div className="source-picker-dialog__sub">{currentTrack.title} — {currentTrack.artist}</div></div>
              <button type="button" className="icon-circle icon-circle--sm" onClick={() => setSourcePickerOpen(false)} aria-label="Close source picker"><X size={15} /></button>
            </div>
            <div className="preset-pills-row">
              {getEnabledProviders(state.accounts, false).map((prov) => (
                <button key={prov} type="button" className="pill-btn pill-btn--sm" onClick={() => { setSourcePickerOpen(false); void playbackQueue.playIndex(playbackQueue.getSnapshot().queueIndex, undefined, true, prov, currentTrack.provider === "radio" ? 0 : audio.getCurrentTime()); }}><Radio size={12} /><span>Force {providerLabel(prov)}</span></button>
              ))}
            </div>
            <div className="source-picker-list">
              {altSourcesLoading ? <div className="track-list" aria-label="Searching alternate sources">{[0, 1, 2, 3].map((i) => <div key={i} className="skeleton-row" />)}</div>
                : !altSources.length ? <div className="palette-empty">No alternate matches found.</div>
                : altSources.map((cand) => (
                  <button key={cand.id} type="button" className="track-row source-picker-row" onClick={() => { setSourcePickerOpen(false); playbackQueue.replaceCurrentTrack(cand, cand.provider === "radio" ? 0 : audio.getCurrentTime()); }}>
                    <div className="track-primary"><div className="track-title">{cand.title}</div><div className="track-artist">{cand.artist}</div></div>
                    <span className="provider-pill">{providerLabel(cand.provider)}</span><span className="mono-num track-duration">{cand.durationMs > 0 ? formatClock(cand.durationMs, true) : "—"}</span>
                  </button>
                ))}
            </div>
          </div>
        </div>
      )}

      {playlistPickerPresence.mounted && playlistPickerLastRef.current && (
        <div role="dialog" aria-modal="true" aria-label="Add to Playlist" className="modal-backdrop" data-state={playlistPickerPresence.state} style={playlistPickerPresence.state === "closing" ? { pointerEvents: "none" } : undefined} onClick={() => setPlaylistPickerTrack(null)}>
          <div ref={playlistPickerRef} className="glass-panel glass-panel--solid modal-dialog source-picker-dialog" data-state={playlistPickerPresence.state} onClick={(e) => e.stopPropagation()}>
            <div className="source-picker-dialog__head">
              <div className="source-picker-dialog__copy"><div className="source-picker-dialog__title">Add to Playlist</div><div className="source-picker-dialog__sub">{playlistPickerLastRef.current.title} — {playlistPickerLastRef.current.artist}</div></div>
              <button type="button" className="icon-circle icon-circle--sm" onClick={() => setPlaylistPickerTrack(null)} aria-label="Close playlist picker"><X size={15} /></button>
            </div>
            <div className="source-picker-list">
              {state.playlists.map((pl) => {
                const target = playlistPickerLastRef.current!, alreadyIn = pl.tracks.some((t) => t.id === target.id);
                return (
                  <button key={pl.id} type="button" className="track-row source-picker-row playlist-picker-row" disabled={alreadyIn} onClick={() => handleCommitAddToPlaylist(pl.id, target)}>
                    <ListPlus size={14} aria-hidden="true" /><div className="track-primary"><div className="track-title">{pl.name}</div><div className="track-artist">{pl.tracks.length} {pl.tracks.length === 1 ? "track" : "tracks"}</div></div>
                    <span className="provider-pill">{alreadyIn ? "Added" : "Add"}</span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}
      <ToastHost />
    </div>
  );
}
