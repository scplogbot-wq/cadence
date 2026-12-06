import { invoke } from "@tauri-apps/api/core";

export type ProviderKind =
  | "youtube"
  | "soundcloud"
  | "audius"
  | "jiosaavn"
  | "deezer"
  | "radio"
  | "jamendo"
  | "archive"
  | "spotify"
  | "statsfm"
  | "listenbrainz";

export interface Track {
  id: string;
  title: string;
  artist: string;
  album: string;
  durationMs: number;
  artworkUrl: string;
  provider: ProviderKind;
  sourceId: string;
  externalUrl: string;
  playedAt?: string | null;
  platform?: string | null;
}

export interface PlaybackStream {
  proxyUrl: string;
  mimeType: string;
  bitrate: number;
  isHls: boolean;
  qualityLabel: string;
  resolvedProvider: ProviderKind;
  title: string;
  artist: string;
}

export interface ImportedPlaylist {
  name: string;
  source: string;
  artworkUrl: string;
  tracks: Track[];
}

export interface SoundCloudLibrary {
  username: string;
  permalink: string;
  avatarUrl: string;
  followers: number;
  likes: Track[];
  tracks: Track[];
  playlists: ImportedPlaylist[];
}

export interface AudiusLibrary {
  handle: string;
  name: string;
  avatarUrl: string;
  followers: number;
  favorites: Track[];
  tracks: Track[];
}

export interface FeedShelf {
  title: string;
  tracks: Track[];
}

export interface YouTubeHomeFeed {
  shelves: FeedShelf[];
}

export interface LyricsData {
  syncedLyrics: string | null;
  plainLyrics: string | null;
  instrumental: boolean;
  source: string;
}

export interface ProviderHealth {
  id: string;
  name: string;
  ok: boolean;
  latencyMs: number;
  detail: string;
}

export interface StatsFmProfile {
  id: string;
  customId: string;
  displayName: string;
  image: string | null;
  isPlus: boolean;
  bio: string | null;
  privacySummary: string | null;
}

export interface StatsFmSummary {
  count: number;
  durationMs: number;
  avgTrackMs: number;
  range: string;
  privacyRestricted: boolean;
}

export interface StatsFmRecentItem {
  endTime: string;
  platform: string;
  track: Track;
}

export interface StatsFmTopTrack {
  position: number;
  streams: number;
  playedMs: number;
  track: Track;
}

export interface StatsFmTopArtist {
  position: number;
  streams: number;
  playedMs: number;
  name: string;
  image: string | null;
  genres: string[];
}

export interface StatsFmTopAlbum {
  position: number;
  streams: number;
  playedMs: number;
  name: string;
  artist: string;
  image: string | null;
}

export interface StatsFmDashboard {
  profile: StatsFmProfile;
  currentlyPlaying: Track | null;
  summary: StatsFmSummary;
  recent: StatsFmRecentItem[];
  topTracks: StatsFmTopTrack[];
  topArtists: StatsFmTopArtist[];
  topAlbums: StatsFmTopAlbum[];
  warnings: string[];
}

export interface Playlist {
  id: string;
  name: string;
  createdAt: string;
  source?: string;
  artworkUrl?: string;
  tracks: Track[];
}

export interface LinkedAccounts {
  soundcloudHandle: string;
  soundcloudToken: string;
  soundcloudClientId: string;
  spotifyToken: string;
  youtubeCookie: string;
  youtubePoToken: string;
  invidiousInstance: string;
  audiusHandle: string;
  jamendoClientId: string;
  listenbrainzUser: string;
  providerOrder: string[];
  disabledProviders: string[];
  autoRadio: boolean;
}

export const DEFAULT_LINKED_ACCOUNTS: LinkedAccounts = {
  soundcloudHandle: "",
  soundcloudToken: "",
  soundcloudClientId: "",
  spotifyToken: "",
  youtubeCookie: "",
  youtubePoToken: "",
  invidiousInstance: "",
  audiusHandle: "",
  jamendoClientId: "",
  listenbrainzUser: "",
  providerOrder: ["youtube", "soundcloud", "jiosaavn", "audius", "jamendo", "archive"],
  disabledProviders: [],
  autoRadio: true,
};

export interface ShaderConfig {
  id: string;
  reactivity: number;
  speed: number;
  frost: number;
  calm: number;
  paused: boolean;
}

export interface EqConfig {
  preset: string;
  bands: number[];
  enabled: boolean;
}

export interface PersistedState {
  themeId: string;
  shader: ShaderConfig;
  eq: EqConfig;
  volume: number;
  muted: boolean;
  shuffle: boolean;
  repeat: "off" | "all" | "one";
  statsfmHandle: string;
  statsfmToken: string;
  accounts: LinkedAccounts;
  favorites: Track[];
  playlists: Playlist[];
  recentSearches: string[];
}

export const DEFAULT_PERSISTED_STATE: PersistedState = {
  themeId: "obsidian-ember",
  shader: {
    id: "silk-folds",
    reactivity: 0.85,
    speed: 1.0,
    frost: 24,
    calm: 0.72,
    paused: false,
  },
  eq: {
    preset: "Flat",
    bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    enabled: true,
  },
  volume: 0.85,
  muted: false,
  shuffle: false,
  repeat: "off",
  statsfmHandle: "",
  statsfmToken: "",
  accounts: DEFAULT_LINKED_ACCOUNTS,
  favorites: [],
  playlists: [],
  recentSearches: [],
};

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

const PREVIEW_CHARTS: Track[] = [
  {
    id: "preview-1",
    title: "Midnight City",
    artist: "M83",
    album: "Hurry Up, We're Dreaming",
    durationMs: 243000,
    artworkUrl: "",
    provider: "statsfm",
    sourceId: "351284081",
    externalUrl: "",
    platform: "SPOTIFY",
  },
  {
    id: "preview-2",
    title: "Get Lucky",
    artist: "Daft Punk, Pharrell Williams",
    album: "Random Access Memories",
    durationMs: 369000,
    artworkUrl: "",
    provider: "youtube",
    sourceId: "4D7u5KF7SP8",
    externalUrl: "https://music.youtube.com/watch?v=4D7u5KF7SP8",
  },
  {
    id: "preview-3",
    title: "Resonance",
    artist: "HOME",
    album: "Odyssey",
    durationMs: 212000,
    artworkUrl: "",
    provider: "soundcloud",
    sourceId: "id:325096798",
    externalUrl: "",
  },
  {
    id: "preview-4",
    title: "Genesis",
    artist: "Justice",
    album: "Cross",
    durationMs: 234000,
    artworkUrl: "",
    provider: "audius",
    sourceId: "bVrd2zW",
    externalUrl: "",
  },
  {
    id: "preview-5",
    title: "Nightcall",
    artist: "Kavinsky",
    album: "OutRun",
    durationMs: 258000,
    artworkUrl: "",
    provider: "youtube",
    sourceId: "MV_3Dpw-BRY",
    externalUrl: "",
  },
  {
    id: "preview-6",
    title: "Nights",
    artist: "Frank Ocean",
    album: "Blonde",
    durationMs: 307000,
    artworkUrl: "",
    provider: "jiosaavn",
    sourceId: "nights-fo",
    externalUrl: "",
  },
];

let cachedProxyBase = "";

export async function getProxyBaseUrl(): Promise<string> {
  if (cachedProxyBase) return cachedProxyBase;
  if (!isTauriRuntime()) return "";
  cachedProxyBase = await invoke<string>("get_proxy_base_url");
  return cachedProxyBase;
}

export function resolveArtworkUrl(rawUrl: string, proxyBase: string): string {
  if (!rawUrl) return "";
  if (!proxyBase || rawUrl.startsWith(proxyBase) || rawUrl.startsWith("data:")) {
    return rawUrl;
  }
  return `${proxyBase}/artwork?url=${encodeURIComponent(rawUrl)}`;
}

export async function loadPersistedState(): Promise<PersistedState> {
  if (!isTauriRuntime()) {
    try {
      const raw = localStorage.getItem("cadence.preview.state");
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<PersistedState>;
        return {
          ...DEFAULT_PERSISTED_STATE,
          ...parsed,
          accounts: { ...DEFAULT_LINKED_ACCOUNTS, ...(parsed.accounts ?? {}) },
        };
      }
    } catch {
      // Fallback to default
    }
    return DEFAULT_PERSISTED_STATE;
  }
  const state = await invoke<PersistedState>("get_persisted_state");
  return {
    ...DEFAULT_PERSISTED_STATE,
    ...state,
    accounts: { ...DEFAULT_LINKED_ACCOUNTS, ...(state.accounts ?? {}) },
  };
}

export async function savePersistedState(state: PersistedState): Promise<void> {
  if (!isTauriRuntime()) {
    try {
      localStorage.setItem("cadence.preview.state", JSON.stringify(state));
    } catch {
      // Ignore storage quota errors
    }
    return;
  }
  await invoke("save_persisted_state", { state });
}

export async function searchTracks(
  query: string,
  providerFilter: ProviderKind | "all" = "all",
): Promise<Track[]> {
  if (!isTauriRuntime()) {
    const q = query.trim().toLowerCase();
    return PREVIEW_CHARTS.filter((t) => {
      const matchProv = providerFilter === "all" || t.provider === providerFilter;
      const matchText =
        !q ||
        t.title.toLowerCase().includes(q) ||
        t.artist.toLowerCase().includes(q) ||
        t.album.toLowerCase().includes(q);
      return matchProv && matchText;
    });
  }
  return await invoke<Track[]>("search_tracks", {
    query,
    providerFilter,
  });
}

export async function resolveTrackStream(
  track: Track,
  forceRefresh = false,
  preferredProvider?: string,
): Promise<PlaybackStream> {
  if (!isTauriRuntime()) {
    throw new Error("Audio streaming requires running inside the Cadence desktop app.");
  }
  return await invoke<PlaybackStream>("resolve_track_stream", {
    track,
    forceRefresh,
    preferredProvider: preferredProvider ?? null,
  });
}

export async function findAlternateSources(track: Track): Promise<Track[]> {
  if (!isTauriRuntime()) return PREVIEW_CHARTS.slice(0, 4);
  return await invoke<Track[]>("find_alternate_sources", { track });
}

export async function importPlaylistUrl(url: string): Promise<ImportedPlaylist> {
  if (!isTauriRuntime()) {
    return {
      name: "Imported Preview Mix",
      source: "Spotify",
      artworkUrl: "",
      tracks: PREVIEW_CHARTS,
    };
  }
  return await invoke<ImportedPlaylist>("import_playlist_url", { url });
}

export async function fetchYouTubeHomeFeed(): Promise<YouTubeHomeFeed> {
  if (!isTauriRuntime()) {
    return {
      shelves: [{ title: "Quick Picks", tracks: PREVIEW_CHARTS }],
    };
  }
  return await invoke<YouTubeHomeFeed>("youtube_home_feed");
}

export async function fetchYouTubeUpNext(track: Track, limit = 12): Promise<Track[]> {
  if (!isTauriRuntime()) return PREVIEW_CHARTS.slice(0, 4);
  return await invoke<Track[]>("youtube_up_next", { track, limit });
}

export async function fetchAudiusTrending(limit = 18): Promise<Track[]> {
  if (!isTauriRuntime()) return PREVIEW_CHARTS.filter((t) => t.provider === "audius");
  return await invoke<Track[]>("audius_trending", { limit });
}

export async function fetchAudiusUserLibrary(handle: string): Promise<AudiusLibrary> {
  if (!isTauriRuntime()) {
    return {
      handle,
      name: handle,
      avatarUrl: "",
      followers: 4200,
      favorites: PREVIEW_CHARTS.slice(0, 2),
      tracks: PREVIEW_CHARTS.slice(2, 4),
    };
  }
  return await invoke<AudiusLibrary>("audius_user_library", { handle });
}

export async function fetchFeaturedRadio(limit = 16): Promise<Track[]> {
  if (!isTauriRuntime()) return [];
  return await invoke<Track[]>("radio_featured", { limit });
}

export async function fetchSoundCloudLibrary(handle: string): Promise<SoundCloudLibrary> {
  if (!isTauriRuntime()) {
    return {
      username: handle,
      permalink: `https://soundcloud.com/${handle}`,
      avatarUrl: "",
      followers: 12000,
      likes: PREVIEW_CHARTS.slice(0, 3),
      tracks: PREVIEW_CHARTS.slice(3, 6),
      playlists: [],
    };
  }
  return await invoke<SoundCloudLibrary>("soundcloud_user_library", { handle });
}

export async function fetchSpotifyUserPlaylists(token?: string): Promise<ImportedPlaylist[]> {
  if (!isTauriRuntime()) return [];
  return await invoke<ImportedPlaylist[]>("spotify_user_playlists", {
    token: token?.trim() ? token.trim() : null,
  });
}

export async function fetchLyrics(
  title: string,
  artist: string,
  album?: string,
  durationMs?: number,
): Promise<LyricsData> {
  if (!isTauriRuntime()) {
    return {
      syncedLyrics: null,
      plainLyrics: "Lyrics are fetched live from LRCLIB inside the Cadence desktop app.",
      instrumental: false,
      source: "LRCLIB",
    };
  }
  return await invoke<LyricsData>("fetch_lyrics", {
    title,
    artist,
    album: album ?? null,
    durationMs: durationMs ?? null,
  });
}

export async function checkProvidersHealth(): Promise<ProviderHealth[]> {
  if (!isTauriRuntime()) {
    return [
      { id: "youtube", name: "YouTube Music", ok: true, latencyMs: 140, detail: "Direct AAC + Up Next Auto-Radio" },
      { id: "soundcloud", name: "SoundCloud", ok: true, latencyMs: 185, detail: "Full HLS streaming ready" },
      { id: "jiosaavn", name: "JioSaavn", ok: true, latencyMs: 210, detail: "320/160/96k AAC ready" },
      { id: "audius", name: "Audius", ok: true, latencyMs: 165, detail: "320k MP3 nodes online" },
      { id: "radio", name: "Live Radio", ok: true, latencyMs: 120, detail: "24/7 global stations online" },
      { id: "spotify", name: "Spotify Importer", ok: true, latencyMs: 150, detail: "Embed scraper ready" },
    ];
  }
  return await invoke<ProviderHealth[]>("check_providers_health");
}

export async function fetchStatsFmCharts(limit = 30): Promise<Track[]> {
  if (!isTauriRuntime()) {
    return PREVIEW_CHARTS;
  }
  return await invoke<Track[]>("statsfm_charts", { limit });
}

export async function fetchStatsFmDashboard(
  handle: string,
  range: "today" | "weeks" | "months" | "lifetime" = "weeks",
  token = "",
): Promise<StatsFmDashboard> {
  if (!isTauriRuntime()) {
    return {
      profile: {
        id: handle,
        customId: handle,
        displayName: handle,
        image: null,
        isPlus: true,
        bio: "Preview listening session",
        privacySummary: null,
      },
      currentlyPlaying: PREVIEW_CHARTS[0],
      summary: {
        count: 1842,
        durationMs: 368400000,
        avgTrackMs: 200000,
        range,
        privacyRestricted: false,
      },
      recent: PREVIEW_CHARTS.slice(0, 4).map((track, idx) => ({
        endTime: new Date(Date.now() - idx * 480000).toISOString(),
        platform: idx % 2 === 0 ? "SPOTIFY" : "APPLE_MUSIC",
        track,
      })),
      topTracks: PREVIEW_CHARTS.map((track, idx) => ({
        position: idx + 1,
        streams: 42 - idx * 5,
        playedMs: (42 - idx * 5) * track.durationMs,
        track,
      })),
      topArtists: [
        { position: 1, streams: 164, playedMs: 34200000, name: "Daft Punk", image: null, genres: ["french house", "electronic"] },
        { position: 2, streams: 118, playedMs: 24800000, name: "M83", image: null, genres: ["synthpop", "shoegaze"] },
      ],
      topAlbums: [
        { position: 1, streams: 120, playedMs: 25100000, name: "Random Access Memories", artist: "Daft Punk", image: null },
      ],
      warnings: [],
    };
  }
  return await invoke<StatsFmDashboard>("statsfm_dashboard", {
    handle,
    range,
    token: token.trim() ? token.trim() : null,
  });
}

export async function openAuthWindow(
  service: "statsfm" | "soundcloud" | "youtube" | "spotify" | "audius" | "jamendo",
): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke("open_auth_window", { service });
}

export async function openStatsFmAuthWindow(): Promise<void> {
  await openAuthWindow("statsfm");
}
