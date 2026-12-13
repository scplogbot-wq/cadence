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
  | "listenbrainz"
  | "local"
  | "plugin";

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
  isEmbed?: boolean;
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

export type ChordInstrument = "guitar" | "piano" | "ukulele";
export type ChordPitchMode = "capo" | "concert";
export type ChordViewPreference = "auto" | "sheet";

export interface LyricsChordConfig {
  enabled: boolean;
  instrument: ChordInstrument;
  pitchMode: ChordPitchMode;
  showChordBar: boolean;
  viewPreference: ChordViewPreference;
  lookaheadClarity: boolean;
}

export const DEFAULT_LYRICS_CHORDS: LyricsChordConfig = {
  enabled: false,
  instrument: "guitar",
  pitchMode: "capo",
  showChordBar: true,
  viewPreference: "auto",
  lookaheadClarity: true,
};

export interface ChordBarre {
  fret: number;
  fromString: number;
  toString: number;
  finger: number;
}

export interface ChordVoicing {
  frets: number[];
  fingers: number[];
  baseFret: number;
  barres: ChordBarre[];
}

export interface ChordChartVersion {
  id: string;
  artist: string;
  title: string;
  rating: number;
  votes: number;
  url: string;
  source: string;
}

export interface ChordChartData {
  title: string;
  artist: string;
  source: string;
  sourceUrl: string;
  key: string | null;
  capo: number;
  tuning: string | null;
  rating: number;
  votes: number;
  matchConfidence: "exact" | "cover" | "manual" | string;
  content: string;
  contentFormat: "ug" | "chordpro" | "plain" | string;
  voicings: Record<string, ChordVoicing[]>;
  versions: ChordChartVersion[];
}

export interface ProcessMemoryEntry {
  pid: number;
  role: string;
  privateWsMb: number;
  workingSetMb: number;
}

export interface RuntimeMemoryStats {
  totalPrivateWsMb: number;
  totalWorkingSetMb: number;
  rustMb: number;
  webviewMb: number;
  processCount: number;
  processes: ProcessMemoryEntry[];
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
  updatedAtMs?: number;
  source?: string;
  artworkUrl?: string;
  tracks: Track[];
}

export type AccountSyncState = "guest" | "synced" | "pending" | "offline" | "local_only";
export type AccountSyncMode = "cloud" | "custom" | "local";

export interface AccountStatus {
  mode: "guest" | "account";
  signedIn: boolean;
  username: string | null;
  syncServerUrl: string;
  syncMode: AccountSyncMode;
  customSyncServerUrl: string;
  needsCloudLink: boolean;
  syncState: AccountSyncState;
  revision: number;
  lastSyncedAt: string | null;
  pendingSync: boolean;
  encryptionLabel: string;
  lastError: string | null;
}

export interface SyncServerHealth {
  ok: boolean;
  storageConfigured: boolean;
  zeroKnowledge: boolean;
  url: string;
  message: string;
}

export interface AccountAuthResponse {
  status: AccountStatus;
  state: PersistedState;
}

export interface SyncResult {
  status: AccountStatus;
  state: PersistedState | null;
  changed: boolean;
}

export const DEFAULT_ACCOUNT_STATUS: AccountStatus = {
  mode: "guest",
  signedIn: false,
  username: null,
  syncServerUrl: "",
  syncMode: "cloud",
  customSyncServerUrl: "",
  needsCloudLink: false,
  syncState: "guest",
  revision: 0,
  lastSyncedAt: null,
  pendingSync: false,
  encryptionLabel: "Argon2id + AES-256-GCM",
  lastError: null,
};

export function describeAccountSyncState(status: AccountStatus): {
  label: string;
  shortLabel: string;
  tone: "guest" | "synced" | "pending" | "offline" | "local";
} {
  if (!status.signedIn) {
    return { label: "Guest Mode", shortLabel: "Sign in to sync", tone: "guest" };
  }
  if (status.needsCloudLink) {
    return {
      label: status.syncMode === "custom" ? "Local · Connect Server" : "Local · Enable Cloud",
      shortLabel: "Enable cloud sync",
      tone: "pending",
    };
  }
  if (status.syncState === "synced") {
    return {
      label: status.syncMode === "custom" ? "Synced · Custom Server" : "Synced · Cadence Cloud",
      shortLabel: "Synced",
      tone: "synced",
    };
  }
  if (status.syncState === "pending") {
    return { label: "Pending sync", shortLabel: "Pending sync", tone: "pending" };
  }
  if (status.syncState === "offline") {
    return { label: "Offline · Encrypted locally", shortLabel: "Offline", tone: "offline" };
  }
  return { label: "Encrypted on this device", shortLabel: "Encrypted locally", tone: "local" };
}

export function formatLastSynced(iso: string | null): string {
  if (!iso) return "Not synced yet";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "Recently";
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffSec < 15) return "Just now";
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return new Date(ts).toLocaleDateString();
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

export type MaterialStyle = "liquid-glass" | "frosted" | "crystal" | "smoked" | "solid";
export type CornerScale = "soft" | "apple" | "pill";
export type UiDensity = "comfortable" | "compact";
export type PerformanceMode = "eco" | "balanced" | "ultra";
export type BeatMotion = "off" | "subtle" | "pulse" | "bounce";
export type ArtworkSize = "thumb" | "card" | "stage";

export function normalizePerformanceMode(mode: unknown): PerformanceMode {
  if (mode === "eco" || mode === "balanced" || mode === "ultra") return mode;
  return "balanced";
}

export interface CustomThemePreset {
  id: string;
  name: string;
  polarity: "dark" | "light";
  accent: string;
  base: string;
  secondary: string;
  defaultShader: string;
}

export interface AppearanceConfig {
  material: MaterialStyle;
  glassClarity: number;
  specularSheen: number;
  cornerScale: CornerScale;
  density: UiDensity;
  performanceMode: PerformanceMode;
  beatMotion: BeatMotion;
  customAccent: string;
  customThemes: CustomThemePreset[];
}

export const DEFAULT_APPEARANCE: AppearanceConfig = {
  material: "liquid-glass",
  glassClarity: 0.54,
  specularSheen: 0.90,
  cornerScale: "apple",
  density: "comfortable",
  performanceMode: "balanced",
  beatMotion: "pulse",
  customAccent: "",
  customThemes: [],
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
  limiter: boolean;
  spatialWidth: number;
  playbackRate: number;
  preservesPitch: boolean;
  crossfadeSec: number;
  preampDb?: number;
  autoHeadroom?: boolean;
}

export interface PluginStateEntry {
  id: string;
  enabled: boolean;
  approvedPermissions: string[];
  settings: Record<string, unknown>;
}

export interface PersistedState {
  themeId: string;
  shader: ShaderConfig;
  appearance: AppearanceConfig;
  eq: EqConfig;
  lyricsChords: LyricsChordConfig;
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
  plugins?: PluginStateEntry[];
}

export const DEFAULT_PERSISTED_STATE: PersistedState = {
  themeId: "obsidian-ember",
  shader: {
    id: "liquid-glass",
    reactivity: 0.85,
    speed: 1.0,
    frost: 18,
    calm: 0.42,
    paused: false,
  },
  appearance: DEFAULT_APPEARANCE,
  eq: {
    preset: "Flat",
    bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    enabled: true,
    limiter: true,
    spatialWidth: 0,
    playbackRate: 1.0,
    preservesPitch: true,
    crossfadeSec: 0,
    preampDb: 0,
    autoHeadroom: true,
  },
  lyricsChords: DEFAULT_LYRICS_CHORDS,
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
  plugins: [],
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

/**
 * Returns a direct HTTPS CDN URL resized for the exact UI slot so Chromium
 * fetches thumbnails in parallel over HTTP/2+3 and decodes minimal GPU textures.
 */
export function resolveArtworkUrl(
  rawUrl: string,
  _proxyBase = "",
  size: ArtworkSize = "thumb",
): string {
  if (!rawUrl) return "";
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.includes("default_avatar")) return "";
  if (trimmed.startsWith("data:")) return trimmed;

  const url = trimmed.startsWith("//")
    ? `https:${trimmed}`
    : trimmed.startsWith("http://")
      ? trimmed.replace("http://", "https://")
      : trimmed;

  // YouTube Music thumbnails: 96px list / 240px card / 544px stage
  if (url.includes("googleusercontent.com") || url.includes("yt3.ggpht.com")) {
    const dim = size === "stage" ? "=w544-h544-l90-rj" : size === "card" ? "=w240-h240-l80-rj" : "=w96-h96-l75-rj";
    if (/=w\d+-h\d+[^&\s]*/.test(url)) {
      return url.replace(/=w\d+-h\d+[^&\s]*/, dim);
    }
    return url;
  }

  // SoundCloud CDN: never upgrade user avatars; use 100px (-large) for compact list rows
  if (url.includes("sndcdn.com")) {
    if (url.includes("avatars")) {
      return url.replace(/-t\d+x\d+/i, "-large");
    }
    const target = size === "stage" ? "-t500x500" : size === "card" ? "-t300x300" : "-large";
    if (/-(large|t\d+x\d+)/i.test(url)) {
      return url.replace(/-(large|t\d+x\d+)/i, target);
    }
    return url;
  }

  // Spotify / stats.fm covers: 64px (4851 = 16 KB RGBA) for 44px rows, 300px (1e02) for cards, 640px for stage
  if (url.includes("i.scdn.co/image/ab67616d0000b273") && size !== "stage") {
    return url.replace(
      "ab67616d0000b273",
      size === "thumb" ? "ab67616d00004851" : "ab67616d00001e02",
    );
  }

  // JioSaavn CDN: 150px for list rows, 500px for cards & stage
  if (url.includes("saavncdn.com") && size === "thumb") {
    return url.replace("500x500", "150x150");
  }

  // Audius nodes: 150px for list rows, 480px for cards & stage
  if (size === "thumb" && url.includes("480x480")) {
    return url.replace("480x480", "150x150");
  }

  return url;
}

/**
 * Computes a guaranteed-safe fallback URL when an upgraded CDN image variant returns 404.
 */
export function resolveArtworkFallbackUrl(failedUrl: string, originalRaw: string): string {
  if (failedUrl.includes("sndcdn.com") && /-t\d+x\d+/i.test(failedUrl)) {
    return failedUrl.replace(/-t\d+x\d+/i, "-large");
  }
  if (failedUrl.includes("ab67616d00004851")) {
    return failedUrl.replace("ab67616d00004851", "ab67616d00001e02");
  }
  if (failedUrl.includes("ab67616d00001e02")) {
    return failedUrl.replace("ab67616d00001e02", "ab67616d0000b273");
  }
  if (failedUrl.includes("150x150") && originalRaw.includes("480x480")) {
    return originalRaw;
  }
  if (originalRaw && !originalRaw.includes("default_avatar")) {
    const normalized = originalRaw.trim().startsWith("//")
      ? `https:${originalRaw.trim()}`
      : originalRaw.trim().startsWith("http://")
        ? originalRaw.trim().replace("http://", "https://")
        : originalRaw.trim();
    if (normalized && normalized !== failedUrl) {
      return normalized;
    }
  }
  return "";
}

/**
 * Localhost CORS-proxied artwork URL strictly for Chameleon <canvas> pixel extraction.
 */
export function resolveCorsArtworkUrl(rawUrl: string, proxyBase: string): string {
  const direct = resolveArtworkUrl(rawUrl, "", "thumb");
  if (!direct) return "";
  if (!proxyBase || direct.startsWith(proxyBase) || direct.startsWith("data:")) {
    return direct;
  }
  return `${proxyBase}/artwork?url=${encodeURIComponent(direct)}`;
}

export async function loadPersistedState(): Promise<PersistedState> {
  if (!isTauriRuntime()) {
    try {
      const raw = localStorage.getItem("cadence.preview.state");
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<PersistedState>;
        const mergedAppearance = { ...DEFAULT_APPEARANCE, ...(parsed.appearance ?? {}) };
        mergedAppearance.performanceMode = normalizePerformanceMode(mergedAppearance.performanceMode);
        return {
          ...DEFAULT_PERSISTED_STATE,
          ...parsed,
          shader: { ...DEFAULT_PERSISTED_STATE.shader, ...(parsed.shader ?? {}) },
          appearance: mergedAppearance,
          eq: { ...DEFAULT_PERSISTED_STATE.eq, ...(parsed.eq ?? {}) },
          lyricsChords: { ...DEFAULT_LYRICS_CHORDS, ...(parsed.lyricsChords ?? {}) },
          accounts: { ...DEFAULT_LINKED_ACCOUNTS, ...(parsed.accounts ?? {}) },
        };
      }
    } catch {
      // Fallback to default
    }
    return DEFAULT_PERSISTED_STATE;
  }
  const state = await invoke<PersistedState>("get_persisted_state");
  const mergedAppearance = { ...DEFAULT_APPEARANCE, ...(state.appearance ?? {}) };
  mergedAppearance.performanceMode = normalizePerformanceMode(mergedAppearance.performanceMode);
  return {
    ...DEFAULT_PERSISTED_STATE,
    ...state,
    shader: { ...DEFAULT_PERSISTED_STATE.shader, ...(state.shader ?? {}) },
    appearance: mergedAppearance,
    eq: { ...DEFAULT_PERSISTED_STATE.eq, ...(state.eq ?? {}) },
    lyricsChords: { ...DEFAULT_LYRICS_CHORDS, ...(state.lyricsChords ?? {}) },
    accounts: { ...DEFAULT_LINKED_ACCOUNTS, ...(state.accounts ?? {}) },
  };
}

export async function savePersistedState(state: PersistedState): Promise<void> {
  if (!isTauriRuntime()) {
    try {
      // Never write credentials/API tokens into plaintext browser localStorage during web previews
      const sanitized: PersistedState = {
        ...state,
        statsfmToken: "",
        accounts: {
          ...state.accounts,
          soundcloudToken: "",
          soundcloudClientId: "",
          spotifyToken: "",
          youtubeCookie: "",
          youtubePoToken: "",
          jamendoClientId: "",
        },
      };
      localStorage.setItem("cadence.preview.state", JSON.stringify(sanitized));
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
  searchId?: number,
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
    searchId: searchId ?? null,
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

export async function fetchChords(
  title: string,
  artist: string,
  preferredUrl?: string,
  queryOverride?: string,
): Promise<ChordChartData> {
  if (!isTauriRuntime()) {
    return {
      title: title || "Joy To The World",
      artist: artist || "Traditional",
      source: "Preview Fixture",
      sourceUrl: "",
      key: "G",
      capo: 0,
      tuning: "E A D G B E",
      rating: 4.81,
      votes: 2429,
      matchConfidence: "exact",
      contentFormat: "ug",
      content: `[Verse 1]
[tab][ch]G[/ch]                     [ch]D[/ch]       [ch]G[/ch]
Joy to the world, the Lord is come![/tab]
[tab]    [ch]C[/ch]     [ch]D[/ch]           [ch]G[/ch]
Let earth receive her King;[/tab]
[tab]    [ch]G[/ch]
Let every heart prepare Him room,[/tab]

And Heaven and nature sing,
[tab]    [ch]D[/ch]
And Heaven and nature sing,[/tab]
[tab]    [ch]G[/ch]           [ch]C[/ch]           [ch]G[/ch]  [ch]D[/ch]   [ch]G[/ch]
And Heaven, and Heaven, and nature sing.[/tab]`,
      voicings: {},
      versions: [],
    };
  }
  return await invoke<ChordChartData>("fetch_chords", {
    title,
    artist,
    preferredUrl: preferredUrl ?? null,
    queryOverride: queryOverride ?? null,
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

export async function prefetchTrackStream(track: Track): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  try {
    return await invoke<boolean>("prefetch_track_stream", { track });
  } catch {
    return false;
  }
}

export async function getMemoryStats(): Promise<RuntimeMemoryStats | null> {
  if (!isTauriRuntime()) {
    return {
      totalPrivateWsMb: 38.4,
      totalWorkingSetMb: 74.2,
      rustMb: 4.8,
      webviewMb: 33.6,
      processCount: 5,
      processes: [
        { pid: 1001, role: "WebView2 Browser", privateWsMb: 15.2, workingSetMb: 31.0 },
        { pid: 1002, role: "WebView2 Renderer", privateWsMb: 13.4, workingSetMb: 28.4 },
        { pid: 1003, role: "WebView2 Utility", privateWsMb: 5.0, workingSetMb: 9.2 },
        { pid: 1000, role: "Rust Core", privateWsMb: 4.8, workingSetMb: 5.6 },
      ],
    };
  }
  try {
    return await invoke<RuntimeMemoryStats>("get_memory_stats");
  } catch {
    return null;
  }
}

export async function trimRuntimeMemory(
  hidden: boolean,
  paused = false,
  purgeCaches = hidden,
): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    await invoke("trim_runtime_memory", { hidden, paused, purgeCaches });
  } catch {
    // Non-fatal memory hint
  }
}

export async function quitApp(): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke("quit_app");
}

export async function getAccountStatus(): Promise<AccountStatus> {
  if (!isTauriRuntime()) return { ...DEFAULT_ACCOUNT_STATUS };
  try {
    return await invoke<AccountStatus>("get_account_status");
  } catch {
    return { ...DEFAULT_ACCOUNT_STATUS };
  }
}

export async function getSyncServerUrl(): Promise<string> {
  if (!isTauriRuntime()) return "";
  try {
    return await invoke<string>("get_sync_server_url");
  } catch {
    return "";
  }
}

export async function setSyncServerUrl(url: string): Promise<AccountStatus> {
  if (!isTauriRuntime()) {
    return { ...DEFAULT_ACCOUNT_STATUS, syncServerUrl: url.trim() };
  }
  return await invoke<AccountStatus>("set_sync_server_url", { url });
}

export async function setSyncConfig(
  mode: AccountSyncMode,
  customUrl?: string,
): Promise<AccountStatus> {
  if (!isTauriRuntime()) {
    return {
      ...DEFAULT_ACCOUNT_STATUS,
      syncMode: mode,
      customSyncServerUrl: mode === "custom" ? (customUrl?.trim() ?? "") : "",
    };
  }
  return await invoke<AccountStatus>("set_sync_config", {
    mode,
    customUrl: customUrl?.trim() ? customUrl.trim() : null,
  });
}

export async function checkSyncServerHealth(url?: string): Promise<SyncServerHealth> {
  if (!isTauriRuntime()) {
    return {
      ok: false,
      storageConfigured: false,
      zeroKnowledge: true,
      url: url?.trim() ?? "",
      message: "Sync health check requires the native desktop or mobile app.",
    };
  }
  return await invoke<SyncServerHealth>("check_sync_server_health", {
    url: url?.trim() ? url.trim() : null,
  });
}

export async function connectAccountSync(password: string): Promise<AccountAuthResponse> {
  if (!isTauriRuntime()) {
    throw new Error("Encrypted Cadence accounts require the native desktop or mobile app.");
  }
  return await invoke<AccountAuthResponse>("connect_account_sync", { password });
}

export async function registerAccount(params: {
  username: string;
  password: string;
  includeGuestData: boolean;
  rememberDevice: boolean;
  syncMode?: AccountSyncMode;
  syncServerUrl?: string;
}): Promise<AccountAuthResponse> {
  if (!isTauriRuntime()) {
    throw new Error("Encrypted Cadence accounts require the native desktop or mobile app.");
  }
  return await invoke<AccountAuthResponse>("register_account", {
    username: params.username,
    password: params.password,
    includeGuestData: params.includeGuestData,
    rememberDevice: params.rememberDevice,
    syncMode: params.syncMode ?? null,
    syncServerUrl: params.syncServerUrl?.trim() ? params.syncServerUrl.trim() : null,
  });
}

export async function signInAccount(params: {
  username: string;
  password: string;
  mergeGuestData: boolean;
  rememberDevice: boolean;
  syncMode?: AccountSyncMode;
  syncServerUrl?: string;
}): Promise<AccountAuthResponse> {
  if (!isTauriRuntime()) {
    throw new Error("Encrypted Cadence accounts require the native desktop or mobile app.");
  }
  return await invoke<AccountAuthResponse>("sign_in_account", {
    username: params.username,
    password: params.password,
    mergeGuestData: params.mergeGuestData,
    rememberDevice: params.rememberDevice,
    syncMode: params.syncMode ?? null,
    syncServerUrl: params.syncServerUrl?.trim() ? params.syncServerUrl.trim() : null,
  });
}

export async function signOutAccount(): Promise<AccountAuthResponse> {
  if (!isTauriRuntime()) {
    return { status: { ...DEFAULT_ACCOUNT_STATUS }, state: { ...DEFAULT_PERSISTED_STATE } };
  }
  return await invoke<AccountAuthResponse>("sign_out_account");
}

export async function syncAccountNow(): Promise<SyncResult> {
  if (!isTauriRuntime()) {
    return { status: { ...DEFAULT_ACCOUNT_STATUS }, state: null, changed: false };
  }
  return await invoke<SyncResult>("sync_account_now");
}

export async function changeAccountPassword(
  currentPassword: string,
  newPassword: string,
): Promise<AccountStatus> {
  if (!isTauriRuntime()) {
    throw new Error("Encrypted Cadence accounts require the native desktop or mobile app.");
  }
  return await invoke<AccountStatus>("change_account_password", {
    currentPassword,
    newPassword,
  });
}

export async function deleteAccount(password: string): Promise<AccountAuthResponse> {
  if (!isTauriRuntime()) {
    throw new Error("Encrypted Cadence accounts require the native desktop or mobile app.");
  }
  return await invoke<AccountAuthResponse>("delete_account", { password });
}
