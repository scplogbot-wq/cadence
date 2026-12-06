import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Radio, X } from "lucide-react";
import {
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
  LinkedAccounts,
  loadPersistedState,
  LyricsData,
  PersistedState,
  ProviderKind,
  resolveArtworkUrl,
  resolveTrackStream,
  savePersistedState,
  searchTracks,
  StatsFmDashboard,
  Track,
} from "./api/bridge";
import { AudioEngine } from "./audio/AudioEngine";
import { FullscreenStage } from "./components/FullscreenStage";
import { NavSection, SidebarRail } from "./components/SidebarRail";
import { TitleBar } from "./components/TitleBar";
import { TransportDock } from "./components/TransportDock";
import { SHADER_PRESETS, ShaderEngine } from "./shaders/ShaderEngine";
import {
  applyThemeCssVars,
  extractAlbumTheme,
  getThemeById,
  THEME_WORLDS,
  ThemeWorld,
} from "./themes/themes";
import { formatClock, providerLabel } from "./utils/format";
import { AccountsView } from "./views/AccountsView";
import { DiscoverView } from "./views/DiscoverView";
import { EqualizerView } from "./views/EqualizerView";
import { PlaylistsView } from "./views/PlaylistsView";
import { QueueView } from "./views/QueueView";
import { StatsFmView, StatsRange } from "./views/StatsFmView";
import { ThemesShadersView } from "./views/ThemesShadersView";

declare global {
  interface Window {
    __CADENCE_VERIFY_SHADERS__?: () => {
      total: number;
      failures: Array<{ id: string; error: string }>;
    };
  }
}

export default function App() {
  const audioRef = useRef<AudioEngine | null>(null);
  if (!audioRef.current) {
    audioRef.current = new AudioEngine();
  }
  const audio = audioRef.current;

  const shaderCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const shaderEngineRef = useRef<ShaderEngine | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const [state, setState] = useState<PersistedState>(DEFAULT_PERSISTED_STATE);
  const [hydrated, setHydrated] = useState(false);
  const [proxyBase, setProxyBase] = useState("");
  const [activeNav, setActiveNav] = useState<NavSection>("discover");
  const [stageOpen, setStageOpen] = useState(false);

  // Audio playback snapshot synced from AudioEngine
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

  // Discover Feeds & Search
  const [searchQuery, setSearchQuery] = useState("");
  const [submittedQuery, setSubmittedQuery] = useState("");
  const [providerFilter, setProviderFilter] = useState<ProviderKind | "all">("all");
  const [searchResults, setSearchResults] = useState<Track[]>([]);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [charts, setCharts] = useState<Track[]>([]);
  const [chartsLoading, setChartsLoading] = useState(true);
  const [ytShelves, setYtShelves] = useState<FeedShelf[]>([]);
  const [audiusTrending, setAudiusTrending] = useState<Track[]>([]);
  const [radioStations, setRadioStations] = useState<Track[]>([]);

  // stats.fm
  const [statsRange, setStatsRange] = useState<StatsRange>("weeks");
  const [statsDashboard, setStatsDashboard] = useState<StatsFmDashboard | null>(null);
  const [statsLoading, setStatsLoading] = useState(false);
  const [statsError, setStatsError] = useState<string | null>(null);

  // Chameleon live theme override + toast feedback
  const [chameleonTheme, setChameleonTheme] = useState<ThemeWorld | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const toastTimer = useRef<number | null>(null);
  const playRequestIdRef = useRef(0);
  const stageOpenRef = useRef(stageOpen);
  stageOpenRef.current = stageOpen;

  useEffect(() => {
    return () => {
      if (toastTimer.current) window.clearTimeout(toastTimer.current);
    };
  }, []);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 3600);
  }, []);

  const currentTrack =
    queueIndex >= 0 && queueIndex < queue.length ? queue[queueIndex] : null;

  const activeTheme = useMemo(() => {
    if (state.themeId === "chameleon" && chameleonTheme) return chameleonTheme;
    return getThemeById(state.themeId);
  }, [state.themeId, chameleonTheme]);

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

  const refreshDiscoverFeeds = useCallback(() => {
    setChartsLoading(true);
    fetchStatsFmCharts(30)
      .then(setCharts)
      .catch(() => {})
      .finally(() => setChartsLoading(false));

    fetchYouTubeHomeFeed()
      .then((feed) => setYtShelves(feed.shelves))
      .catch(() => {});

    fetchAudiusTrending(18)
      .then(setAudiusTrending)
      .catch(() => {});

    fetchFeaturedRadio(16)
      .then(setRadioStations)
      .catch(() => {});
  }, []);

  // 1. Hydrate persisted state, loopback proxy URL, and Discover feeds
  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const [base, saved] = await Promise.all([
          getProxyBaseUrl(),
          loadPersistedState(),
        ]);
        if (!active) return;
        setProxyBase(base);
        setState(saved);
        audio.setVolume(saved.volume, saved.muted);
        audio.setEq(saved.eq.enabled, saved.eq.bands);
        setHydrated(true);

        if (saved.statsfmHandle) {
          setStatsLoading(true);
          fetchStatsFmDashboard(saved.statsfmHandle, "weeks", saved.statsfmToken)
            .then((dash) => {
              if (active) setStatsDashboard(dash);
            })
            .catch((err) => {
              if (active) setStatsError(err instanceof Error ? err.message : String(err));
            })
            .finally(() => {
              if (active) setStatsLoading(false);
            });
        }
      } catch {
        if (active) setHydrated(true);
      }
    })();

    refreshDiscoverFeeds();

    return () => {
      active = false;
    };
  }, [audio, refreshDiscoverFeeds]);

  // 2. Debounced persistence write
  useEffect(() => {
    if (!hydrated) return;
    const id = window.setTimeout(() => {
      void savePersistedState(state);
    }, 280);
    return () => window.clearTimeout(id);
  }, [state, hydrated]);

  // 3. Apply Theme CSS vars + Frost + Shader colors
  useEffect(() => {
    applyThemeCssVars(activeTheme);
    document.documentElement.style.setProperty("--frost", `${Math.min(28, state.shader.frost)}px`);
    shaderEngineRef.current?.setColors(activeTheme.shaderColors, activeTheme.polarity);
  }, [activeTheme, state.shader.frost]);

  // 4. Chameleon album-art color extraction
  useEffect(() => {
    if (state.themeId !== "chameleon" || !currentTrack?.artworkUrl) return;
    const url = resolveArtworkUrl(currentTrack.artworkUrl, proxyBase);
    let cancelled = false;
    extractAlbumTheme(url, getThemeById("obsidian-ember")).then((derived) => {
      if (!cancelled) setChameleonTheme(derived);
    });
    return () => {
      cancelled = true;
    };
  }, [state.themeId, currentTrack?.artworkUrl, proxyBase]);

  // 5. Auto-fetch live synced lyrics whenever current track changes
  useEffect(() => {
    if (!currentTrack || currentTrack.provider === "radio") {
      setLyrics(null);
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

  // 6. WebGL2 Single-Context Shader Loop + Pointer + Resize + Reduced Motion
  useEffect(() => {
    const canvas = shaderCanvasRef.current;
    if (!canvas) return;
    const engine = new ShaderEngine(canvas);
    shaderEngineRef.current = engine;
    window.__CADENCE_VERIFY_SHADERS__ = () => engine.verifyAllShaders();

    engine.setActiveShader(state.shader.id);
    engine.setColors(activeTheme.shaderColors, activeTheme.polarity);

    const mediaReduce = window.matchMedia("(prefers-reduced-motion: reduce)");
    let rafId = 0;
    let lastTime = performance.now();

    const handleResize = () => {
      const scale = stageOpenRef.current ? 1.15 : 0.78;
      engine.resize(window.innerWidth, window.innerHeight, scale);
    };
    handleResize();
    window.addEventListener("resize", handleResize);

    const handlePointer = (e: PointerEvent) => {
      engine.setPointer(
        e.clientX / Math.max(window.innerWidth, 1),
        e.clientY / Math.max(window.innerHeight, 1),
      );
    };
    window.addEventListener("pointermove", handlePointer, { passive: true });

    const frameLoop = (now: number) => {
      const dt = (now - lastTime) / 1000;
      lastTime = now;
      const audioFrame = audio.sampleAudioFrame(dt);
      engine.render(dt, audioFrame, mediaReduce.matches);
      rafId = requestAnimationFrame(frameLoop);
    };
    rafId = requestAnimationFrame(frameLoop);

    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener("resize", handleResize);
      window.removeEventListener("pointermove", handlePointer);
      delete window.__CADENCE_VERIFY_SHADERS__;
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
    engine.resize(window.innerWidth, window.innerHeight, stageOpen ? 1.15 : 0.78);
  }, [state.shader, stageOpen]);

  // 7. Subscribe to AudioEngine state
  useEffect(() => {
    return audio.subscribe(() => setAudioSnap(audio.getSnapshot()));
  }, [audio]);

  // 8. Play a specific index with automatic client-side multi-provider failover!
  const playFromQueueIndex = useCallback(
    async (
      index: number,
      listOverride?: Track[],
      forceRefresh = false,
      preferredProvider?: string,
    ) => {
      const list = listOverride ?? queue;
      if (index < 0 || index >= list.length) return;
      const target = list[index];
      const reqId = ++playRequestIdRef.current;

      if (currentTrack && currentTrack.id !== target.id) {
        setHistory((prev) =>
          [currentTrack, ...prev.filter((t) => t.id !== currentTrack.id)].slice(0, 40),
        );
      }

      if (listOverride) setQueue(listOverride);
      setQueueIndex(index);
      setResolvingId(target.id);
      setActiveQualityLabel("");

      const artUrl = resolveArtworkUrl(target.artworkUrl, proxyBase);
      audio.setMetadata({
        title: target.title,
        artist: target.artist,
        album: target.album,
        artwork: artUrl,
      });

      // Attempt primary resolution, and if <audio> rejects the stream, automatically cascade to alternate providers!
      const attempts: Array<string | undefined> = preferredProvider
        ? [preferredProvider]
        : [undefined, "soundcloud", "jiosaavn", "audius"];

      let lastErr = "No playable audio source found.";
      for (let i = 0; i < attempts.length; i++) {
        if (reqId !== playRequestIdRef.current) return;
        const prov = attempts[i];
        try {
          const stream = await resolveTrackStream(target, forceRefresh || i > 0, prov);
          if (reqId !== playRequestIdRef.current) return;
          setActiveQualityLabel(stream.qualityLabel || providerLabel(stream.resolvedProvider));
          await audio.playStream(stream.proxyUrl, stream.isHls);
          if (reqId !== playRequestIdRef.current) return;
          setResolvingId((prev) => (prev === target.id ? null : prev));
          return;
        } catch (err) {
          lastErr = err instanceof Error ? err.message : String(err);
          // For live radio or explicit user choice, don't silently replace with another song
          if (target.provider === "radio" || preferredProvider) break;
        }
      }

      if (reqId !== playRequestIdRef.current) return;
      setResolvingId((prev) => (prev === target.id ? null : prev));
      showToast(lastErr);
    },
    [queue, currentTrack, proxyBase, audio, showToast],
  );

  const handlePlayTrack = useCallback(
    (track: Track, index: number, list: Track[]) => {
      void playFromQueueIndex(index, list.length ? list : [track]);
    },
    [playFromQueueIndex],
  );

  // Auto-Radio helper: fetches related YouTube Music Up Next songs and appends them to the queue
  const appendAutoRadioTracks = useCallback(
    async (seed: Track, playFirstAppended = false) => {
      if (seed.provider === "radio") return;
      setAutoRadioLoading(true);
      try {
        const related = await fetchYouTubeUpNext(seed, 10);
        if (related.length === 0) return;
        let nextStartIndex = -1;
        let nextQueueSnapshot: Track[] = [];
        setQueue((prev) => {
          const existing = new Set(prev.map((t) => t.id));
          const fresh = related.filter((r) => !existing.has(r.id));
          if (fresh.length === 0) return prev;
          nextStartIndex = prev.length;
          nextQueueSnapshot = [...prev, ...fresh];
          return nextQueueSnapshot;
        });
        if (playFirstAppended && nextStartIndex >= 0 && nextQueueSnapshot.length > nextStartIndex) {
          void playFromQueueIndex(nextStartIndex, nextQueueSnapshot);
        } else if (related.length > 0) {
          showToast(`Auto-Radio added ${related.length} related tracks`);
        }
      } catch {
        // Silent if Auto-Radio unavailable
      } finally {
        setAutoRadioLoading(false);
      }
    },
    [playFromQueueIndex, showToast],
  );

  const handleNext = useCallback(() => {
    if (queue.length === 0) return;
    if (state.repeat === "one") {
      audio.seek(0);
      void audio.resume();
      return;
    }
    if (state.shuffle && queue.length > 1) {
      let nextIdx = Math.floor(Math.random() * queue.length);
      if (nextIdx === queueIndex) nextIdx = (queueIndex + 1) % queue.length;
      void playFromQueueIndex(nextIdx);
      return;
    }
    const nextIdx = queueIndex + 1;
    if (nextIdx < queue.length) {
      void playFromQueueIndex(nextIdx);
    } else if (state.repeat === "all") {
      void playFromQueueIndex(0);
    } else if (state.accounts.autoRadio && currentTrack) {
      void appendAutoRadioTracks(currentTrack, true);
    }
  }, [
    queue.length,
    queueIndex,
    state.repeat,
    state.shuffle,
    state.accounts.autoRadio,
    currentTrack,
    audio,
    playFromQueueIndex,
    appendAutoRadioTracks,
  ]);

  const handlePrev = useCallback(() => {
    if (audio.getSnapshot().currentTime > 4) {
      audio.seek(0);
      return;
    }
    if (queueIndex > 0) {
      void playFromQueueIndex(queueIndex - 1);
    } else if (queue.length > 0 && state.repeat === "all") {
      void playFromQueueIndex(queue.length - 1);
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

  // Wire ended + Windows Media Session hardware buttons
  useEffect(() => {
    const unsubEnded = audio.onEnded(handleNext);
    const unsubError = audio.onError((msg) => showToast(msg));
    audio.setMediaHandlers({
      onPlay: () => void audio.resume(),
      onPause: () => audio.pause(),
      onNext: handleNext,
      onPrev: handlePrev,
    });
    return () => {
      unsubEnded();
      unsubError();
    };
  }, [audio, handleNext, handlePrev, showToast]);

  // Open Switch Source drawer for current track
  const handleOpenSourcePicker = useCallback(async () => {
    if (!currentTrack) return;
    setSourcePickerOpen(true);
    setAltSourcesLoading(true);
    try {
      const cands = await findAlternateSources(currentTrack);
      setAltSources(cands);
    } catch {
      setAltSources([]);
    } finally {
      setAltSourcesLoading(false);
    }
  }, [currentTrack]);

  // Universal Playlist Importer (Spotify / YouTube Music / SoundCloud / Deezer)
  const saveImportedPlaylist = useCallback(
    (imported: ImportedPlaylist) => {
      setState((prev) => ({
        ...prev,
        playlists: [
          {
            id: `pl-${Date.now()}`,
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
    },
    [showToast],
  );

  const handleImportPlaylistUrl = useCallback(
    async (rawUrl: string) => {
      try {
        const imported = await importPlaylistUrl(rawUrl);
        saveImportedPlaylist(imported);
        setActiveNav("playlists");
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err));
      }
    },
    [saveImportedPlaylist, showToast],
  );

  // Search handler (also auto-detects Spotify / YouTube / SoundCloud / Deezer URLs!)
  const runSearch = useCallback(
    async (rawQuery: string, filterOverride?: ProviderKind | "all") => {
      const q = rawQuery.trim();
      if (!q) return;
      if (filterOverride) setProviderFilter(filterOverride);
      setSearchQuery(q);
      setSubmittedQuery(q);
      setActiveNav("discover");
      setSearchLoading(true);
      setSearchError(null);
      try {
        const rows = await searchTracks(q, filterOverride ?? providerFilter);
        setSearchResults(rows);
      } catch (err) {
        setSearchError(err instanceof Error ? err.message : String(err));
        setSearchResults([]);
      } finally {
        setSearchLoading(false);
      }
    },
    [providerFilter],
  );

  // Link / load stats.fm
  const loadStatsFm = useCallback(
    async (handle: string, token: string, nextRange: StatsRange) => {
      setStatsLoading(true);
      setStatsError(null);
      try {
        const dash = await fetchStatsFmDashboard(handle, nextRange, token);
        setStatsDashboard(dash);
        setState((prev) => ({
          ...prev,
          statsfmHandle: dash.profile.customId || handle,
          statsfmToken: token,
        }));
        showToast(`Linked stats.fm: ${dash.profile.displayName}`);
      } catch (err) {
        setStatsError(err instanceof Error ? err.message : String(err));
      } finally {
        setStatsLoading(false);
      }
    },
    [showToast],
  );

  const handleUpdateAccounts = useCallback((nextAccounts: LinkedAccounts) => {
    setState((prev) => ({ ...prev, accounts: nextAccounts }));
  }, []);

  const handleToggleFavorite = useCallback(
    (track: Track) => {
      setState((prev) => {
        const exists = prev.favorites.some((f) => f.id === track.id);
        const nextFavs = exists
          ? prev.favorites.filter((f) => f.id !== track.id)
          : [track, ...prev.favorites];
        showToast(
          exists ? `Removed "${track.title}" from Favorites` : `Saved "${track.title}" to Favorites`,
        );
        return { ...prev, favorites: nextFavs };
      });
    },
    [showToast],
  );

  const handleAddToPlaylist = useCallback(
    (track: Track) => {
      setState((prev) => {
        if (prev.playlists.length === 0) {
          const created = {
            id: `pl-${Date.now()}`,
            name: "Saved Mix",
            createdAt: new Date().toISOString(),
            tracks: [track],
          };
          showToast(`Added "${track.title}" to Saved Mix`);
          return { ...prev, playlists: [created] };
        }
        const first = prev.playlists[0];
        if (first.tracks.some((t) => t.id === track.id)) {
          showToast(`Already in "${first.name}"`);
          return prev;
        }
        const updated = prev.playlists.map((pl, idx) =>
          idx === 0 ? { ...pl, tracks: [...pl.tracks, track] } : pl,
        );
        showToast(`Added "${track.title}" to ${first.name}`);
        return { ...prev, playlists: updated };
      });
    },
    [showToast],
  );

  const cycleTheme = useCallback(() => {
    setState((prev) => {
      const idx = THEME_WORLDS.findIndex((t) => t.id === prev.themeId);
      const next = THEME_WORLDS[(idx + 1) % THEME_WORLDS.length];
      showToast(`Theme: ${next.name}`);
      return { ...prev, themeId: next.id };
    });
  }, [showToast]);

  const cycleShader = useCallback(() => {
    setState((prev) => {
      const idx = SHADER_PRESETS.findIndex((s) => s.id === prev.shader.id);
      const next = SHADER_PRESETS[(idx + 1) % SHADER_PRESETS.length];
      showToast(`Shader: ${next.name}`);
      return { ...prev, shader: { ...prev.shader, id: next.id } };
    });
  }, [showToast]);

  // Global keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
        return;
      }

      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
        if (e.key === "Escape") (e.target as HTMLElement).blur();
        return;
      }

      if (e.key === "/") {
        e.preventDefault();
        searchInputRef.current?.focus();
      } else if (e.code === "Space") {
        e.preventDefault();
        handleTogglePlay();
      } else if (e.key.toLowerCase() === "n") {
        handleNext();
      } else if (e.key.toLowerCase() === "p") {
        handlePrev();
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        audio.seek(audio.getSnapshot().currentTime + 5);
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        audio.seek(Math.max(0, audio.getSnapshot().currentTime - 5));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setState((prev) => {
          const nextVol = Math.min(1, prev.volume + 0.05);
          audio.setVolume(nextVol, false);
          return { ...prev, volume: nextVol, muted: false };
        });
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        setState((prev) => {
          const nextVol = Math.max(0, prev.volume - 0.05);
          audio.setVolume(nextVol, prev.muted);
          return { ...prev, volume: nextVol };
        });
      } else if (e.key.toLowerCase() === "m") {
        setState((prev) => {
          const muted = !prev.muted;
          audio.setVolume(prev.volume, muted);
          return { ...prev, muted };
        });
      } else if (e.key.toLowerCase() === "f") {
        setStageOpen((v) => !v);
      } else if (e.key.toLowerCase() === "t") {
        cycleTheme();
      } else if (e.key.toLowerCase() === "v") {
        cycleShader();
      } else if (e.key === "Escape") {
        if (sourcePickerOpen) setSourcePickerOpen(false);
        else if (stageOpen) setStageOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    audio,
    handleTogglePlay,
    handleNext,
    handlePrev,
    cycleTheme,
    cycleShader,
    stageOpen,
    sourcePickerOpen,
  ]);

  return (
    <div className={stageOpen ? "app-shell app-shell--stage-open" : "app-shell"}>
      <div className="shader-backdrop" aria-hidden="true">
        <canvas ref={shaderCanvasRef} />
      </div>

      <TitleBar
        query={searchQuery}
        onQueryChange={setSearchQuery}
        onSearchSubmit={(val) => void runSearch(val)}
        providerFilter={providerFilter}
        onProviderChange={(next) => {
          setProviderFilter(next);
          if (submittedQuery) void runSearch(submittedQuery, next);
        }}
        searchInputRef={searchInputRef}
        activeThemeName={activeTheme.name}
        activeShaderName={activeShaderPreset.name}
        shaderPaused={state.shader.paused}
        onCycleTheme={cycleTheme}
        onCycleShader={cycleShader}
        onToggleShaderPause={() =>
          setState((prev) => ({
            ...prev,
            shader: { ...prev.shader, paused: !prev.shader.paused },
          }))
        }
      />

      <div className="workspace-body">
        <SidebarRail
          active={activeNav}
          onSelect={setActiveNav}
          queueCount={queue.length}
          favoritesCount={state.favorites.length}
          linkedAccountsCount={linkedAccountsCount}
          statsfmProfile={statsDashboard?.profile ?? null}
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
                radioStations={radioStations}
                providerFilter={providerFilter}
                currentTrackId={currentTrack?.id}
                isPlaying={audioSnap.playing}
                favoriteIds={favoriteIds}
                proxyBase={proxyBase}
                onQuickSearch={(q, prov) => void runSearch(q, prov)}
                onPlayTrack={handlePlayTrack}
                onAddToQueue={(t) => {
                  setQueue((prev) => [...prev, t]);
                  showToast(`Added "${t.title}" to queue`);
                }}
                onToggleFavorite={handleToggleFavorite}
                onAddToPlaylist={handleAddToPlaylist}
                onRefreshCharts={refreshDiscoverFeeds}
              />
            )}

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
                  setStatsDashboard(null);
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
                onAddToQueue={(t) => {
                  setQueue((prev) => [...prev, t]);
                  showToast(`Added "${t.title}" to queue`);
                }}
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
                onAddToQueue={(t) => {
                  setQueue((prev) => [...prev, t]);
                  showToast(`Added "${t.title}" to queue`);
                }}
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
                  setState((prev) => ({
                    ...prev,
                    playlists: [
                      {
                        id: `pl-${Date.now()}`,
                        name,
                        createdAt: new Date().toISOString(),
                        tracks: [],
                      },
                      ...prev.playlists,
                    ],
                  }));
                  showToast(`Created playlist "${name}"`);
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
                onAddToQueue={(t) => {
                  setQueue((prev) => [...prev, t]);
                  showToast(`Added "${t.title}" to queue`);
                }}
                onToggleFavorite={handleToggleFavorite}
              />
            )}

            {activeNav === "queue" && (
              <QueueView
                queue={queue}
                currentIndex={queueIndex}
                history={history}
                proxyBase={proxyBase}
                autoRadio={state.accounts.autoRadio}
                autoRadioLoading={autoRadioLoading}
                currentTime={audioSnap.currentTime}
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
                onSeek={(sec) => audio.seek(sec)}
                onPlayQueueIndex={(idx) => void playFromQueueIndex(idx)}
                onMoveQueueItem={(from, to) => {
                  if (from === to || to < 0 || to >= queue.length) return;
                  setQueue((prev) => {
                    if (to < 0 || to >= prev.length) return prev;
                    const copy = [...prev];
                    const [item] = copy.splice(from, 1);
                    copy.splice(to, 0, item);
                    return copy;
                  });
                  setQueueIndex((cur) => {
                    if (cur === from) return to;
                    if (from < cur && to >= cur) return cur - 1;
                    if (from > cur && to <= cur) return cur + 1;
                    return cur;
                  });
                }}
                onRemoveQueueItem={(idx) => {
                  const nextLen = queue.length - 1;
                  setQueue((prev) => prev.filter((_, i) => i !== idx));
                  if (idx < queueIndex) {
                    setQueueIndex((q) => Math.max(0, q - 1));
                  } else if (idx === queueIndex) {
                    audio.stop();
                    setQueueIndex(nextLen > 0 ? Math.min(idx, nextLen - 1) : -1);
                  }
                }}
                onClearQueue={() => {
                  audio.stop();
                  setQueue([]);
                  setQueueIndex(-1);
                }}
                onPlayHistoryTrack={(t) => handlePlayTrack(t, 0, [t, ...queue])}
              />
            )}

            {activeNav === "equalizer" && (
              <EqualizerView
                eq={state.eq}
                onChangeEq={(nextEq) => {
                  audio.setEq(nextEq.enabled, nextEq.bands);
                  setState((prev) => ({ ...prev, eq: nextEq }));
                }}
              />
            )}

            {activeNav === "themes" && (
              <ThemesShadersView
                activeThemeId={state.themeId}
                shader={state.shader}
                onSelectTheme={(themeId) => {
                  const chosen = getThemeById(themeId);
                  setState((prev) => ({
                    ...prev,
                    themeId,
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
              />
            )}
          </div>
        </main>
      </div>

      <TransportDock
        currentTrack={currentTrack}
        activeQualityLabel={activeQualityLabel}
        playing={audioSnap.playing}
        buffering={audioSnap.buffering || resolvingId !== null}
        currentTime={audioSnap.currentTime}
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
        onSeek={(sec) => audio.seek(sec)}
        onVolumeChange={(v) => {
          audio.setVolume(v, false);
          setState((prev) => ({ ...prev, volume: v, muted: false }));
        }}
        onToggleMute={() => {
          setState((prev) => {
            const muted = !prev.muted;
            audio.setVolume(prev.volume, muted);
            return { ...prev, muted };
          });
        }}
        onToggleShuffle={() => setState((prev) => ({ ...prev, shuffle: !prev.shuffle }))}
        onCycleRepeat={() =>
          setState((prev) => ({
            ...prev,
            repeat: prev.repeat === "off" ? "all" : prev.repeat === "all" ? "one" : "off",
          }))
        }
        onToggleFavorite={() => {
          if (currentTrack) handleToggleFavorite(currentTrack);
        }}
        onOpenSources={() => void handleOpenSourcePicker()}
        onOpenStage={() => setStageOpen(true)}
        onOpenEq={() => setActiveNav("equalizer")}
        onOpenQueue={() => setActiveNav("queue")}
      />

      <FullscreenStage
        open={stageOpen}
        onClose={() => setStageOpen(false)}
        currentTrack={currentTrack}
        activeQualityLabel={activeQualityLabel}
        playing={audioSnap.playing}
        currentTime={audioSnap.currentTime}
        duration={audioSnap.duration}
        shuffle={state.shuffle}
        repeat={state.repeat}
        isFavorite={currentTrack ? favoriteIds.has(currentTrack.id) : false}
        proxyBase={proxyBase}
        activeThemeName={activeTheme.name}
        activeShaderName={activeShaderPreset.name}
        shaderPaused={state.shader.paused}
        lyrics={lyrics}
        getAudioFrame={() => audio.getLatestAudioFrame()}
        onTogglePlay={handleTogglePlay}
        onNext={handleNext}
        onPrev={handlePrev}
        onSeek={(sec) => audio.seek(sec)}
        onToggleShuffle={() => setState((prev) => ({ ...prev, shuffle: !prev.shuffle }))}
        onCycleRepeat={() =>
          setState((prev) => ({
            ...prev,
            repeat: prev.repeat === "off" ? "all" : prev.repeat === "all" ? "one" : "off",
          }))
        }
        onToggleFavorite={() => {
          if (currentTrack) handleToggleFavorite(currentTrack);
        }}
        onCycleTheme={cycleTheme}
        onCycleShader={cycleShader}
        onToggleShaderPause={() =>
          setState((prev) => ({
            ...prev,
            shader: { ...prev.shader, paused: !prev.shader.paused },
          }))
        }
      />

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
            background: "rgba(0,0,0,0.45)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: 20,
          }}
        >
          <div
            className="glass-panel"
            onClick={(e) => e.stopPropagation()}
            style={{
              width: "min(560px, 94vw)",
              maxHeight: "76vh",
              display: "flex",
              flexDirection: "column",
              padding: 20,
              gap: 14,
              background: "var(--bg-elevated)",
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
