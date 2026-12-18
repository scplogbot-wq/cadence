import { invoke } from "@tauri-apps/api/core";
import { DSP_LIMITS } from "../audio/dspLimits";
export { DSP_LIMITS };

export type ProviderKind =
  | "youtube" | "soundcloud" | "audius" | "jiosaavn" | "deezer" | "radio"
  | "jamendo" | "archive" | "spotify" | "statsfm" | "listenbrainz" | "local" | "plugin";

export interface Track {
  id: string; title: string; artist: string; album: string; durationMs: number;
  artworkUrl: string; provider: ProviderKind; sourceId: string; externalUrl: string;
  playedAt?: string | null; platform?: string | null;
}
export interface PlaybackStream {
  proxyUrl: string; mimeType: string; bitrate: number; isHls: boolean; isEmbed?: boolean;
  qualityLabel: string; resolvedProvider: ProviderKind; title: string; artist: string;
}
export interface ImportedPlaylist { name: string; source: string; artworkUrl: string; tracks: Track[]; }
export interface SoundCloudLibrary {
  username: string; permalink: string; avatarUrl: string; followers: number;
  likes: Track[]; tracks: Track[]; playlists: ImportedPlaylist[];
}
export interface AudiusLibrary {
  handle: string; name: string; avatarUrl: string; followers: number; favorites: Track[]; tracks: Track[];
}
export interface FeedShelf { title: string; tracks: Track[]; }
export interface YouTubeHomeFeed { shelves: FeedShelf[]; }
export interface LyricsData { syncedLyrics: string | null; plainLyrics: string | null; instrumental: boolean; source: string; }

export type ChordInstrument = "guitar" | "piano" | "ukulele";
export type ChordPitchMode = "capo" | "concert";
export type ChordViewPreference = "auto" | "sheet";
export type NotationMode = "chords" | "tabs" | "sheet" | "scoreTab";
export interface LyricsChordConfig {
  enabled: boolean; instrument: ChordInstrument; pitchMode: ChordPitchMode;
  showChordBar: boolean; viewPreference: ChordViewPreference; lookaheadClarity: boolean;
  notationMode: NotationMode; sheetZoom: number;
}
export const DEFAULT_LYRICS_CHORDS: LyricsChordConfig = {
  enabled: false, instrument: "guitar", pitchMode: "capo", showChordBar: true,
  viewPreference: "auto", lookaheadClarity: true, notationMode: "chords", sheetZoom: 100,
};
export interface SheetMusicTrackInfo {
  index: number; name: string; instrument: string; isGrandStaff: boolean; hasTab: boolean;
}
export interface SheetMusicVersion {
  id: string; title: string; artist: string; source: string; url: string;
  format: string; hasTab: boolean; hasSheet: boolean;
}
export interface SheetMusicData {
  title: string; artist: string; source: string; sourceUrl: string;
  format: "musicxml" | "mxl" | "gp" | string; data: string; isBase64: boolean;
  keySignature: string | null; timeSignature: string | null; tempoBpm: number | null;
  matchConfidence: string; hasTab: boolean; hasGrandStaff: boolean;
  tracks: SheetMusicTrackInfo[]; versions: SheetMusicVersion[];
}
export interface ChordBarre { fret: number; fromString: number; toString: number; finger: number; }
export interface ChordVoicing { frets: number[]; fingers: number[]; baseFret: number; barres: ChordBarre[]; }
export interface ChordChartVersion { id: string; artist: string; title: string; rating: number; votes: number; url: string; source: string; }
export interface ChordChartData {
  title: string; artist: string; source: string; sourceUrl: string; key: string | null; capo: number;
  tuning: string | null; rating: number; votes: number; matchConfidence: "exact" | "cover" | "manual" | string;
  content: string; contentFormat: "ug" | "chordpro" | "plain" | string;
  voicings: Record<string, ChordVoicing[]>; versions: ChordChartVersion[];
}
export interface ProcessMemoryEntry { pid: number; role: string; privateWsMb: number; workingSetMb: number; }
export interface RuntimeMemoryStats {
  totalPrivateWsMb: number; totalWorkingSetMb: number; rustMb: number; webviewMb: number;
  processCount: number; processes: ProcessMemoryEntry[];
}
export interface ProviderHealth { id: string; name: string; ok: boolean; latencyMs: number; detail: string; }
export interface StatsFmProfile {
  id: string; customId: string; displayName: string; image: string | null; isPlus: boolean;
  bio: string | null; privacySummary: string | null;
}
export interface StatsFmSummary { count: number; durationMs: number; avgTrackMs: number; range: string; privacyRestricted: boolean; }
export interface StatsFmRecentItem { endTime: string; platform: string; track: Track; }
export interface StatsFmTopTrack { position: number; streams: number; playedMs: number; track: Track; }
export interface StatsFmTopArtist { position: number; streams: number; playedMs: number; name: string; image: string | null; genres: string[]; }
export interface StatsFmTopAlbum { position: number; streams: number; playedMs: number; name: string; artist: string; image: string | null; }
export interface StatsFmDashboard {
  profile: StatsFmProfile; currentlyPlaying: Track | null; summary: StatsFmSummary;
  recent: StatsFmRecentItem[]; topTracks: StatsFmTopTrack[]; topArtists: StatsFmTopArtist[];
  topAlbums: StatsFmTopAlbum[]; warnings: string[];
}
export interface Playlist {
  id: string; name: string; createdAt: string; updatedAtMs?: number;
  source?: string; artworkUrl?: string; tracks: Track[];
}

export type AccountSyncState = "guest" | "synced" | "pending" | "offline" | "local_only";
export type AccountSyncMode = "cloud" | "custom" | "local";
export interface AccountStatus {
  mode: "guest" | "account"; signedIn: boolean; username: string | null; syncServerUrl: string;
  syncMode: AccountSyncMode; customSyncServerUrl: string; needsCloudLink: boolean; syncState: AccountSyncState;
  revision: number; lastSyncedAt: string | null; pendingSync: boolean; encryptionLabel: string; lastError: string | null;
}
export interface SyncServerHealth { ok: boolean; storageConfigured: boolean; zeroKnowledge: boolean; url: string; message: string; }
export interface AccountAuthResponse { status: AccountStatus; state: PersistedState; }
export interface SyncResult { status: AccountStatus; state: PersistedState | null; changed: boolean; }

export const DEFAULT_ACCOUNT_STATUS: AccountStatus = {
  mode: "guest", signedIn: false, username: null, syncServerUrl: "", syncMode: "cloud",
  customSyncServerUrl: "", needsCloudLink: false, syncState: "guest", revision: 0,
  lastSyncedAt: null, pendingSync: false, encryptionLabel: "Argon2id + AES-256-GCM", lastError: null,
};

export function describeAccountSyncState(s: AccountStatus): {
  label: string; shortLabel: string; tone: "guest" | "synced" | "pending" | "offline" | "local";
} {
  if (!s.signedIn) return { label: "Guest Mode", shortLabel: "Sign in to sync", tone: "guest" };
  if (s.needsCloudLink) return { label: s.syncMode === "custom" ? "Local · Connect Server" : "Local · Enable Cloud", shortLabel: "Enable cloud sync", tone: "pending" };
  if (s.syncState === "synced") return { label: s.syncMode === "custom" ? "Synced · Custom Server" : "Synced · Cadence Cloud", shortLabel: "Synced", tone: "synced" };
  if (s.syncState === "pending") return { label: "Pending sync", shortLabel: "Pending sync", tone: "pending" };
  if (s.syncState === "offline") return { label: "Offline · Encrypted locally", shortLabel: "Offline", tone: "offline" };
  return { label: "Encrypted on this device", shortLabel: "Encrypted locally", tone: "local" };
}

export function formatLastSynced(iso: string | null): string {
  if (!iso) return "Not synced yet";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "Recently";
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (sec < 15) return "Just now";
  if (sec < 60) return `${sec}s ago`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.round(min / 60);
  return hr < 24 ? `${hr}h ago` : new Date(ts).toLocaleDateString();
}

export interface LinkedAccounts {
  soundcloudHandle: string; soundcloudToken: string; soundcloudClientId: string; spotifyToken: string;
  youtubeCookie: string; youtubePoToken: string; invidiousInstance: string; audiusHandle: string;
  jamendoClientId: string; listenbrainzUser: string; providerOrder: string[]; disabledProviders: string[]; autoRadio: boolean;
}
export const DEFAULT_LINKED_ACCOUNTS: LinkedAccounts = {
  soundcloudHandle: "", soundcloudToken: "", soundcloudClientId: "", spotifyToken: "",
  youtubeCookie: "", youtubePoToken: "", invidiousInstance: "", audiusHandle: "",
  jamendoClientId: "", listenbrainzUser: "",
  providerOrder: ["youtube", "soundcloud", "jiosaavn", "audius", "jamendo", "archive"],
  disabledProviders: [], autoRadio: true,
};

export type MaterialStyle = "liquid-glass" | "frosted" | "crystal" | "smoked" | "solid";
export type CornerScale = "soft" | "apple" | "pill";
export type UiDensity = "comfortable" | "compact";
export type PerformanceMode = "eco" | "balanced" | "ultra";
export type BeatMotion = "off" | "subtle" | "pulse" | "bounce";
export type ArtworkSize = "thumb" | "card" | "stage";

export const normalizePerformanceMode = (m: unknown): PerformanceMode =>
  m === "eco" || m === "balanced" || m === "ultra" ? m : "balanced";

export interface CustomThemePreset {
  id: string; name: string; polarity: "dark" | "light"; accent: string; base: string; secondary: string; defaultShader: string;
}
export interface AppearanceConfig {
  material: MaterialStyle; glassClarity: number; specularSheen: number; cornerScale: CornerScale;
  density: UiDensity; performanceMode: PerformanceMode; beatMotion: BeatMotion;
  customAccent: string; customThemes: CustomThemePreset[];
}
export const DEFAULT_APPEARANCE: AppearanceConfig = {
  material: "liquid-glass", glassClarity: 0.54, specularSheen: 0.90, cornerScale: "apple",
  density: "comfortable", performanceMode: "balanced", beatMotion: "pulse", customAccent: "", customThemes: [],
};
export interface ShaderConfig { id: string; reactivity: number; speed: number; frost: number; calm: number; paused: boolean; }
export interface EqConfig {
  preset: string; bands: number[]; enabled: boolean; limiter: boolean; spatialWidth: number;
  playbackRate: number; preservesPitch: boolean; crossfadeSec: number; preampDb?: number; autoHeadroom?: boolean;
}
export interface PluginStateEntry { id: string; enabled: boolean; approvedPermissions: string[]; settings: Record<string, unknown>; }

export type ProfileAvatarMode = "initials" | "image" | "emoji" | "gradient";
export type ProfileAvatarShape = "squircle" | "circle" | "rounded" | "hex";
export type ProfileAvatarFrame = "none" | "accent-ring" | "aurora-ring" | "vinyl-groove" | "glass-halo";
export type ProfileBannerMode = "shader" | "gradient" | "image" | "solid";
export type ProfileCardStyle = "glass" | "elevated" | "minimal" | "spotlight";

export interface ProfileSocialLink {
  label: string;
  url: string;
}

export interface UserProfile {
  displayName: string;
  pronouns: string;
  bio: string;
  statusEmoji: string;
  statusText: string;
  location: string;
  favoriteGenres: string[];
  badges: string[];
  avatarMode: ProfileAvatarMode;
  avatarImage: string;
  avatarEmoji: string;
  avatarGradient: string;
  avatarShape: ProfileAvatarShape;
  avatarFrame: ProfileAvatarFrame;
  bannerMode: ProfileBannerMode;
  bannerImage: string;
  bannerGradient: string;
  bannerFocalY: number;
  profileAccent: string;
  cardStyle: ProfileCardStyle;
  pinnedTrack: Track | null;
  pinnedPlaylistIds: string[];
  socialLinks: ProfileSocialLink[];
  showNowPlaying: boolean;
  showStatsSummary: boolean;
}

export const DEFAULT_USER_PROFILE: UserProfile = {
  displayName: "",
  pronouns: "",
  bio: "",
  statusEmoji: "",
  statusText: "",
  location: "",
  favoriteGenres: [],
  badges: [],
  avatarMode: "initials",
  avatarImage: "",
  avatarEmoji: "",
  avatarGradient: "sunset",
  avatarShape: "squircle",
  avatarFrame: "none",
  bannerMode: "gradient",
  bannerImage: "",
  bannerGradient: "aurora",
  bannerFocalY: 50,
  profileAccent: "",
  cardStyle: "glass",
  pinnedTrack: null,
  pinnedPlaylistIds: [],
  socialLinks: [],
  showNowPlaying: true,
  showStatsSummary: true,
};

export interface PersistedState {
  themeId: string; shader: ShaderConfig; appearance: AppearanceConfig; eq: EqConfig;
  lyricsChords: LyricsChordConfig; volume: number; muted: boolean; shuffle: boolean;
  repeat: "off" | "all" | "one"; statsfmHandle: string; statsfmToken: string;
  accounts: LinkedAccounts; favorites: Track[]; playlists: Playlist[]; recentSearches: string[]; plugins?: PluginStateEntry[];
  userProfile: UserProfile;
}
export const DEFAULT_PERSISTED_STATE: PersistedState = {
  themeId: "obsidian-ember",
  shader: { id: "liquid-glass", reactivity: 0.85, speed: 1.0, frost: 18, calm: 0.42, paused: false },
  appearance: DEFAULT_APPEARANCE,
  eq: { preset: "Flat", bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], enabled: true, limiter: true, spatialWidth: 0, playbackRate: 1.0, preservesPitch: true, crossfadeSec: 0, preampDb: 0, autoHeadroom: true },
  lyricsChords: DEFAULT_LYRICS_CHORDS,
  volume: 0.85, muted: false, shuffle: false, repeat: "off", statsfmHandle: "", statsfmToken: "",
  accounts: DEFAULT_LINKED_ACCOUNTS, favorites: [], playlists: [], recentSearches: [], plugins: [],
  userProfile: DEFAULT_USER_PROFILE,
};

export const isTauriRuntime = (): boolean => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

const PREVIEW_CHARTS: Track[] = [
  { id: "preview-1", title: "Midnight City", artist: "M83", album: "Hurry Up, We're Dreaming", durationMs: 243000, artworkUrl: "", provider: "statsfm", sourceId: "351284081", externalUrl: "", platform: "SPOTIFY" },
  { id: "preview-2", title: "Get Lucky", artist: "Daft Punk, Pharrell Williams", album: "Random Access Memories", durationMs: 369000, artworkUrl: "", provider: "youtube", sourceId: "4D7u5KF7SP8", externalUrl: "https://music.youtube.com/watch?v=4D7u5KF7SP8" },
  { id: "preview-3", title: "Resonance", artist: "HOME", album: "Odyssey", durationMs: 212000, artworkUrl: "", provider: "soundcloud", sourceId: "id:325096798", externalUrl: "" },
  { id: "preview-4", title: "Genesis", artist: "Justice", album: "Cross", durationMs: 234000, artworkUrl: "", provider: "audius", sourceId: "bVrd2zW", externalUrl: "" },
  { id: "preview-5", title: "Nightcall", artist: "Kavinsky", album: "OutRun", durationMs: 258000, artworkUrl: "", provider: "youtube", sourceId: "MV_3Dpw-BRY", externalUrl: "" },
  { id: "preview-6", title: "Nights", artist: "Frank Ocean", album: "Blonde", durationMs: 307000, artworkUrl: "", provider: "jiosaavn", sourceId: "nights-fo", externalUrl: "" },
];

let cachedProxyBase = "";
let proxyBasePromise: Promise<string> | null = null;
export async function getProxyBaseUrl(): Promise<string> {
  if (cachedProxyBase || !isTauriRuntime()) return cachedProxyBase;
  if (!proxyBasePromise) {
    proxyBasePromise = invoke<string>("get_proxy_base_url")
      .then((u) => { cachedProxyBase = u; return u; })
      .catch((err) => { proxyBasePromise = null; throw err; });
  }
  return proxyBasePromise;
}

const SAFE_RASTER_DATA_IMAGE_RE = /^data:image\/(?:png|jpe?g|webp|gif|avif|bmp);/i;

const isSafeArtworkScheme = (u: string) =>
  u.startsWith("https://") || u.startsWith("http://") || SAFE_RASTER_DATA_IMAGE_RE.test(u);

const normalizeHttp = (raw: string) => {
  const t = raw.trim();
  if (t.startsWith("//")) return `https:${t}`;
  if (t.startsWith("http://")) {
    try {
      const h = new URL(t).hostname.toLowerCase();
      if (h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]") return t;
    } catch { /* fall through */ }
    return t.replace("http://", "https://");
  }
  return t;
};

export function resolveArtworkUrl(rawUrl: string, _proxyBase = "", size: ArtworkSize = "thumb"): string {
  if (!rawUrl) return "";
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.includes("default_avatar")) return "";
  if (trimmed.toLowerCase().startsWith("data:")) {
    return SAFE_RASTER_DATA_IMAGE_RE.test(trimmed) ? trimmed : "";
  }
  const url = normalizeHttp(trimmed);
  if (!isSafeArtworkScheme(url)) return "";
  if (url.includes("googleusercontent.com") || url.includes("yt3.ggpht.com")) {
    const dim = size === "stage" ? "=w544-h544-l90-rj" : size === "card" ? "=w240-h240-l80-rj" : "=w96-h96-l75-rj";
    return /=w\d+-h\d+[^&\s]*/.test(url) ? url.replace(/=w\d+-h\d+[^&\s]*/, dim) : url;
  }
  if (url.includes("sndcdn.com")) {
    if (url.includes("avatars")) return url.replace(/-t\d+x\d+/i, "-large");
    const target = size === "stage" ? "-t500x500" : size === "card" ? "-t300x300" : "-large";
    return /-(large|t\d+x\d+)/i.test(url) ? url.replace(/-(large|t\d+x\d+)/i, target) : url;
  }
  if (url.includes("i.scdn.co/image/ab67616d0000b273") && size !== "stage") {
    return url.replace("ab67616d0000b273", size === "thumb" ? "ab67616d00004851" : "ab67616d00001e02");
  }
  if (url.includes("saavncdn.com") && size === "thumb") return url.replace("500x500", "150x150");
  if (size === "thumb" && url.includes("480x480")) return url.replace("480x480", "150x150");
  return url;
}

export function resolveArtworkFallbackUrl(failedUrl: string, originalRaw: string): string {
  if (failedUrl.includes("sndcdn.com") && /-t\d+x\d+/i.test(failedUrl)) return failedUrl.replace(/-t\d+x\d+/i, "-large");
  if (failedUrl.includes("ab67616d00004851")) return failedUrl.replace("ab67616d00004851", "ab67616d00001e02");
  if (failedUrl.includes("ab67616d00001e02")) return failedUrl.replace("ab67616d00001e02", "ab67616d0000b273");
  const trimmedOrig = originalRaw.trim();
  if (trimmedOrig && !trimmedOrig.includes("default_avatar")) {
    const normalized = normalizeHttp(trimmedOrig);
    if (failedUrl.includes("150x150") && normalized.includes("480x480") && isSafeArtworkScheme(normalized)) return normalized;
    if (normalized && normalized !== failedUrl && isSafeArtworkScheme(normalized)) return normalized;
  }
  return "";
}

export function resolveCorsArtworkUrl(rawUrl: string, proxyBase: string): string {
  const trimmed = rawUrl.trim();
  if (proxyBase && /^http:\/\//i.test(trimmed) && !trimmed.startsWith(proxyBase)) {
    return `${proxyBase}/artwork?url=${encodeURIComponent(trimmed)}`;
  }
  const direct = resolveArtworkUrl(rawUrl, "", "thumb");
  if (!direct) return "";
  return !proxyBase || direct.startsWith(proxyBase) || direct.startsWith("data:")
    ? direct : `${proxyBase}/artwork?url=${encodeURIComponent(direct)}`;
}

const finiteOr = (v: unknown, fallback: number, min: number, max: number) =>
  typeof v === "number" && Number.isFinite(v) ? Math.max(min, Math.min(max, v)) : fallback;

function mergePersisted(src: Partial<PersistedState>): PersistedState {
  const rawApp = (src.appearance && typeof src.appearance === "object" ? src.appearance : {}) as Partial<AppearanceConfig>;
  const appearance: AppearanceConfig = {
    ...DEFAULT_APPEARANCE,
    ...rawApp,
    material: (["liquid-glass", "frosted", "crystal", "smoked", "solid"] as const).includes(rawApp.material as MaterialStyle)
      ? (rawApp.material as MaterialStyle) : DEFAULT_APPEARANCE.material,
    cornerScale: (["soft", "apple", "pill"] as const).includes(rawApp.cornerScale as CornerScale)
      ? (rawApp.cornerScale as CornerScale) : DEFAULT_APPEARANCE.cornerScale,
    density: rawApp.density === "compact" ? "compact" : "comfortable",
    performanceMode: normalizePerformanceMode(rawApp.performanceMode),
    beatMotion: (["off", "subtle", "pulse", "bounce"] as const).includes(rawApp.beatMotion as BeatMotion)
      ? (rawApp.beatMotion as BeatMotion) : DEFAULT_APPEARANCE.beatMotion,
    glassClarity: finiteOr(rawApp.glassClarity, DEFAULT_APPEARANCE.glassClarity, 0, 1),
    specularSheen: finiteOr(rawApp.specularSheen, DEFAULT_APPEARANCE.specularSheen, 0, 1.5),
    customAccent: typeof rawApp.customAccent === "string" ? rawApp.customAccent : "",
    customThemes: Array.isArray(rawApp.customThemes) ? rawApp.customThemes : [],
  };

  const rawShader = (src.shader && typeof src.shader === "object" ? src.shader : {}) as Partial<ShaderConfig>;
  const shader: ShaderConfig = {
    ...DEFAULT_PERSISTED_STATE.shader,
    ...rawShader,
    id: typeof rawShader.id === "string" && rawShader.id.trim() ? rawShader.id : DEFAULT_PERSISTED_STATE.shader.id,
    reactivity: finiteOr(rawShader.reactivity, DEFAULT_PERSISTED_STATE.shader.reactivity, 0, 1.5),
    speed: finiteOr(rawShader.speed, DEFAULT_PERSISTED_STATE.shader.speed, 0.1, 3.0),
    frost: Math.round(finiteOr(rawShader.frost, DEFAULT_PERSISTED_STATE.shader.frost, 0, 48)),
    calm: finiteOr(rawShader.calm, DEFAULT_PERSISTED_STATE.shader.calm, 0, 1),
    paused: Boolean(rawShader.paused),
  };

  const rawEq = (src.eq && typeof src.eq === "object" ? src.eq : {}) as Partial<EqConfig>;
  const bandsSrc = Array.isArray(rawEq.bands) && rawEq.bands.length === 10 ? rawEq.bands : DEFAULT_PERSISTED_STATE.eq.bands;
  const eq: EqConfig = {
    ...DEFAULT_PERSISTED_STATE.eq,
    ...rawEq,
    preset: typeof rawEq.preset === "string" && rawEq.preset ? rawEq.preset : "Flat",
    bands: bandsSrc.map((b) => finiteOr(b, 0, DSP_LIMITS.bandMin, DSP_LIMITS.bandMax)),
    enabled: typeof rawEq.enabled === "boolean" ? rawEq.enabled : DEFAULT_PERSISTED_STATE.eq.enabled,
    limiter: typeof rawEq.limiter === "boolean" ? rawEq.limiter : DEFAULT_PERSISTED_STATE.eq.limiter,
    spatialWidth: finiteOr(rawEq.spatialWidth, 0, 0, 1),
    playbackRate: finiteOr(rawEq.playbackRate, 1.0, DSP_LIMITS.playbackRateMin, DSP_LIMITS.playbackRateMax),
    preservesPitch: typeof rawEq.preservesPitch === "boolean" ? rawEq.preservesPitch : true,
    crossfadeSec: Math.round(finiteOr(rawEq.crossfadeSec, 0, DSP_LIMITS.crossfadeMin, DSP_LIMITS.crossfadeMax)),
    preampDb: finiteOr(rawEq.preampDb, 0, DSP_LIMITS.preampMin, DSP_LIMITS.preampMax),
    autoHeadroom: typeof rawEq.autoHeadroom === "boolean" ? rawEq.autoHeadroom : true,
  };

  const rawLc = (src.lyricsChords && typeof src.lyricsChords === "object" ? src.lyricsChords : {}) as Partial<LyricsChordConfig>;
  const lyricsChords: LyricsChordConfig = {
    ...DEFAULT_LYRICS_CHORDS,
    ...rawLc,
    enabled: Boolean(rawLc.enabled),
    instrument: (rawLc.instrument === "guitar" || rawLc.instrument === "piano" || rawLc.instrument === "ukulele")
      ? rawLc.instrument : DEFAULT_LYRICS_CHORDS.instrument,
    pitchMode: rawLc.pitchMode === "concert" ? "concert" : "capo",
    showChordBar: typeof rawLc.showChordBar === "boolean" ? rawLc.showChordBar : DEFAULT_LYRICS_CHORDS.showChordBar,
    viewPreference: rawLc.viewPreference === "sheet" ? "sheet" : "auto",
    lookaheadClarity: typeof rawLc.lookaheadClarity === "boolean" ? rawLc.lookaheadClarity : DEFAULT_LYRICS_CHORDS.lookaheadClarity,
    notationMode: (rawLc.notationMode === "tabs" || rawLc.notationMode === "sheet" || rawLc.notationMode === "scoreTab")
      ? rawLc.notationMode : "chords",
    sheetZoom: Math.round(finiteOr(rawLc.sheetZoom, 100, 75, 150)),
  };

  const rawAcc = (src.accounts && typeof src.accounts === "object" ? src.accounts : {}) as Partial<LinkedAccounts>;
  const accounts: LinkedAccounts = {
    ...DEFAULT_LINKED_ACCOUNTS,
    ...rawAcc,
    providerOrder: Array.isArray(rawAcc.providerOrder) && rawAcc.providerOrder.length > 0
      ? rawAcc.providerOrder.filter((p): p is string => typeof p === "string")
      : DEFAULT_LINKED_ACCOUNTS.providerOrder,
    disabledProviders: Array.isArray(rawAcc.disabledProviders)
      ? rawAcc.disabledProviders.filter((p): p is string => typeof p === "string")
      : [],
    autoRadio: typeof rawAcc.autoRadio === "boolean" ? rawAcc.autoRadio : true,
  };

  const rawProf = (src.userProfile && typeof src.userProfile === "object" ? src.userProfile : {}) as Partial<UserProfile>;
  const safeStr = (v: unknown, max: number) => typeof v === "string" ? v.trim().slice(0, max) : "";
  const safeImg = (v: unknown, maxDataBytes: number) => {
    if (typeof v !== "string") return "";
    const t = v.trim();
    if (!t) return "";
    if (/^data:image\/(?:webp|jpeg|png);base64,/i.test(t) && t.length <= maxDataBytes) return t;
    if (t.length <= 512 && t.startsWith("https://")) {
      try { if (new URL(t).protocol === "https:") return t; } catch { /* ignore */ }
    }
    return "";
  };
  const rawAccent = typeof rawProf.profileAccent === "string" ? rawProf.profileAccent.trim() : "";
  const userProfile: UserProfile = {
    displayName: safeStr(rawProf.displayName, 48),
    pronouns: safeStr(rawProf.pronouns, 24),
    bio: typeof rawProf.bio === "string" ? rawProf.bio.trim().slice(0, 280) : "",
    statusEmoji: safeStr(rawProf.statusEmoji, 8),
    statusText: safeStr(rawProf.statusText, 60),
    location: safeStr(rawProf.location, 48),
    favoriteGenres: Array.isArray(rawProf.favoriteGenres)
      ? rawProf.favoriteGenres.map((g) => safeStr(g, 24)).filter(Boolean).slice(0, 6)
      : [],
    badges: Array.isArray(rawProf.badges)
      ? rawProf.badges.map((b) => safeStr(b, 24)).filter(Boolean).slice(0, 4)
      : [],
    avatarMode: (["initials", "image", "emoji", "gradient"] as const).includes(rawProf.avatarMode as ProfileAvatarMode)
      ? (rawProf.avatarMode as ProfileAvatarMode) : "initials",
    avatarImage: safeImg(rawProf.avatarImage, 96 * 1024),
    avatarEmoji: safeStr(rawProf.avatarEmoji, 8),
    avatarGradient: safeStr(rawProf.avatarGradient, 40) || "sunset",
    avatarShape: (["squircle", "circle", "rounded", "hex"] as const).includes(rawProf.avatarShape as ProfileAvatarShape)
      ? (rawProf.avatarShape as ProfileAvatarShape) : "squircle",
    avatarFrame: (["none", "accent-ring", "aurora-ring", "vinyl-groove", "glass-halo"] as const).includes(rawProf.avatarFrame as ProfileAvatarFrame)
      ? (rawProf.avatarFrame as ProfileAvatarFrame) : "none",
    bannerMode: (["shader", "gradient", "image", "solid"] as const).includes(rawProf.bannerMode as ProfileBannerMode)
      ? (rawProf.bannerMode as ProfileBannerMode) : "gradient",
    bannerImage: safeImg(rawProf.bannerImage, 170 * 1024),
    bannerGradient: safeStr(rawProf.bannerGradient, 40) || "aurora",
    bannerFocalY: Math.round(finiteOr(rawProf.bannerFocalY, 50, 0, 100)),
    profileAccent: /^#[0-9a-fA-F]{6}$/.test(rawAccent) ? rawAccent : "",
    cardStyle: (["glass", "elevated", "minimal", "spotlight"] as const).includes(rawProf.cardStyle as ProfileCardStyle)
      ? (rawProf.cardStyle as ProfileCardStyle) : "glass",
    pinnedTrack: rawProf.pinnedTrack && typeof rawProf.pinnedTrack === "object" && typeof rawProf.pinnedTrack.id === "string"
      ? rawProf.pinnedTrack : null,
    pinnedPlaylistIds: Array.isArray(rawProf.pinnedPlaylistIds)
      ? rawProf.pinnedPlaylistIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0).slice(0, 4)
      : [],
    socialLinks: Array.isArray(rawProf.socialLinks)
      ? rawProf.socialLinks
        .filter((l): l is ProfileSocialLink => Boolean(l && typeof l === "object"))
        .map((l) => ({ label: safeStr(l.label, 24), url: safeStr(l.url, 512) }))
        .filter((l) => {
          if (!l.label || !l.url.startsWith("https://")) return false;
          try { return new URL(l.url).protocol === "https:"; } catch { return false; }
        })
        .slice(0, 4)
      : [],
    showNowPlaying: typeof rawProf.showNowPlaying === "boolean" ? rawProf.showNowPlaying : true,
    showStatsSummary: typeof rawProf.showStatsSummary === "boolean" ? rawProf.showStatsSummary : true,
  };

  return {
    ...DEFAULT_PERSISTED_STATE,
    ...src,
    themeId: typeof src.themeId === "string" && src.themeId.trim() ? src.themeId : DEFAULT_PERSISTED_STATE.themeId,
    volume: finiteOr(src.volume, DEFAULT_PERSISTED_STATE.volume, 0, 1),
    muted: Boolean(src.muted),
    shuffle: Boolean(src.shuffle),
    repeat: src.repeat === "all" || src.repeat === "one" ? src.repeat : "off",
    statsfmHandle: typeof src.statsfmHandle === "string" ? src.statsfmHandle : "",
    statsfmToken: typeof src.statsfmToken === "string" ? src.statsfmToken : "",
    favorites: Array.isArray(src.favorites) ? src.favorites : [],
    playlists: Array.isArray(src.playlists) ? src.playlists : [],
    recentSearches: Array.isArray(src.recentSearches) ? src.recentSearches.filter((s): s is string => typeof s === "string") : [],
    plugins: Array.isArray(src.plugins) ? src.plugins : [],
    appearance,
    shader,
    eq,
    lyricsChords,
    accounts,
    userProfile,
  };
}

export async function loadPersistedState(): Promise<PersistedState> {
  if (!isTauriRuntime()) {
    try {
      const raw = localStorage.getItem("cadence.preview.state");
      if (raw) return mergePersisted(JSON.parse(raw) as Partial<PersistedState>);
    } catch { /* fallback */ }
    return DEFAULT_PERSISTED_STATE;
  }
  return mergePersisted(await invoke<PersistedState>("get_persisted_state"));
}

export async function savePersistedState(state: PersistedState, expectedSignedIn?: boolean): Promise<void> {
  if (!isTauriRuntime()) {
    try {
      const sanitized: PersistedState = {
        ...state, statsfmToken: "",
        accounts: { ...state.accounts, soundcloudToken: "", soundcloudClientId: "", spotifyToken: "", youtubeCookie: "", youtubePoToken: "", jamendoClientId: "" },
      };
      localStorage.setItem("cadence.preview.state", JSON.stringify(sanitized));
    } catch { /* quota */ }
    return;
  }
  await invoke("save_persisted_state", { state, expectedSignedIn: expectedSignedIn ?? null });
}

const DESKTOP_ACC_ERR = "Encrypted Cadence accounts require the native desktop or mobile app.";
const trimOrNull = (s?: string) => (s?.trim() ? s.trim() : null);

export async function searchTracks(query: string, providerFilter: ProviderKind | "all" = "all", searchId?: number): Promise<Track[]> {
  if (!isTauriRuntime()) {
    const q = query.trim().toLowerCase();
    return PREVIEW_CHARTS.filter((t) => (providerFilter === "all" || t.provider === providerFilter) && (!q || t.title.toLowerCase().includes(q) || t.artist.toLowerCase().includes(q) || t.album.toLowerCase().includes(q)));
  }
  return invoke<Track[]>("search_tracks", { query, providerFilter, searchId: searchId ?? null });
}
export async function resolveTrackStream(track: Track, forceRefresh = false, preferredProvider?: string): Promise<PlaybackStream> {
  if (!isTauriRuntime()) throw new Error("Audio streaming requires running inside the Cadence desktop app.");
  return invoke<PlaybackStream>("resolve_track_stream", { track, forceRefresh, preferredProvider: preferredProvider ?? null });
}
export const findAlternateSources = (track: Track) =>
  isTauriRuntime() ? invoke<Track[]>("find_alternate_sources", { track }) : Promise.resolve(PREVIEW_CHARTS.slice(0, 4));
export const importPlaylistUrl = (url: string) =>
  isTauriRuntime() ? invoke<ImportedPlaylist>("import_playlist_url", { url }) : Promise.resolve({ name: "Imported Preview Mix", source: "Spotify", artworkUrl: "", tracks: PREVIEW_CHARTS });
export const fetchYouTubeHomeFeed = () =>
  isTauriRuntime() ? invoke<YouTubeHomeFeed>("youtube_home_feed") : Promise.resolve({ shelves: [{ title: "Quick Picks", tracks: PREVIEW_CHARTS }] });
export const fetchYouTubeUpNext = (track: Track, limit = 12) =>
  isTauriRuntime() ? invoke<Track[]>("youtube_up_next", { track, limit }) : Promise.resolve(PREVIEW_CHARTS.slice(0, 4));
export const fetchAudiusTrending = (limit = 18) =>
  isTauriRuntime() ? invoke<Track[]>("audius_trending", { limit }) : Promise.resolve(PREVIEW_CHARTS.filter((t) => t.provider === "audius"));
export const fetchAudiusUserLibrary = (handle: string) =>
  isTauriRuntime() ? invoke<AudiusLibrary>("audius_user_library", { handle }) : Promise.resolve({ handle, name: handle, avatarUrl: "", followers: 4200, favorites: PREVIEW_CHARTS.slice(0, 2), tracks: PREVIEW_CHARTS.slice(2, 4) });
export const fetchFeaturedRadio = (limit = 16) =>
  isTauriRuntime() ? invoke<Track[]>("radio_featured", { limit }) : Promise.resolve([]);
export const fetchSoundCloudLibrary = (handle: string) =>
  isTauriRuntime() ? invoke<SoundCloudLibrary>("soundcloud_user_library", { handle }) : Promise.resolve({ username: handle, permalink: `https://soundcloud.com/${handle}`, avatarUrl: "", followers: 12000, likes: PREVIEW_CHARTS.slice(0, 3), tracks: PREVIEW_CHARTS.slice(3, 6), playlists: [] });
export const fetchSpotifyUserPlaylists = (token?: string) =>
  isTauriRuntime() ? invoke<ImportedPlaylist[]>("spotify_user_playlists", { token: trimOrNull(token) }) : Promise.resolve([]);
export const fetchLyrics = (title: string, artist: string, album?: string, durationMs?: number) => {
  const safeDurMs = typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0
    ? Math.round(durationMs)
    : null;
  return isTauriRuntime()
    ? invoke<LyricsData>("fetch_lyrics", { title, artist, album: album ?? null, durationMs: safeDurMs })
    : Promise.resolve({ syncedLyrics: null, plainLyrics: "Lyrics are fetched live from LRCLIB inside the Cadence desktop app.", instrumental: false, source: "LRCLIB" });
};

export async function fetchChords(title: string, artist: string, preferredUrl?: string, queryOverride?: string): Promise<ChordChartData> {
  if (!isTauriRuntime()) {
    return {
      title: title || "Joy To The World", artist: artist || "Traditional", source: "Preview Fixture", sourceUrl: "",
      key: "G", capo: 0, tuning: "E A D G B E", rating: 4.81, votes: 2429, matchConfidence: "exact", contentFormat: "ug",
      content: `[Verse 1]\n[tab][ch]G[/ch]                     [ch]D[/ch]       [ch]G[/ch]\nJoy to the world, the Lord is come![/tab]\n[tab]    [ch]C[/ch]     [ch]D[/ch]           [ch]G[/ch]\nLet earth receive her King;[/tab]\n[tab]    [ch]G[/ch]\nLet every heart prepare Him room,[/tab]\n\nAnd Heaven and nature sing,\n[tab]    [ch]D[/ch]\nAnd Heaven and nature sing,[/tab]\n[tab]    [ch]G[/ch]           [ch]C[/ch]           [ch]G[/ch]  [ch]D[/ch]   [ch]G[/ch]\nAnd Heaven, and Heaven, and nature sing.[/tab]`,
      voicings: {}, versions: [],
    };
  }
  return invoke<ChordChartData>("fetch_chords", { title, artist, preferredUrl: preferredUrl ?? null, queryOverride: queryOverride ?? null });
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
  return invoke<ProviderHealth[]>("check_providers_health");
}

export const fetchStatsFmCharts = (limit = 30) =>
  isTauriRuntime() ? invoke<Track[]>("statsfm_charts", { limit }) : Promise.resolve(PREVIEW_CHARTS);

export async function fetchStatsFmDashboard(handle: string, range: "today" | "weeks" | "months" | "lifetime" = "weeks", token = ""): Promise<StatsFmDashboard> {
  if (!isTauriRuntime()) {
    return {
      profile: { id: handle, customId: handle, displayName: handle, image: null, isPlus: true, bio: "Preview listening session", privacySummary: null },
      currentlyPlaying: PREVIEW_CHARTS[0],
      summary: { count: 1842, durationMs: 368400000, avgTrackMs: 200000, range, privacyRestricted: false },
      recent: PREVIEW_CHARTS.slice(0, 4).map((track, idx) => ({ endTime: new Date(Date.now() - idx * 480000).toISOString(), platform: idx % 2 === 0 ? "SPOTIFY" : "APPLE_MUSIC", track })),
      topTracks: PREVIEW_CHARTS.map((track, idx) => ({ position: idx + 1, streams: 42 - idx * 5, playedMs: (42 - idx * 5) * track.durationMs, track })),
      topArtists: [
        { position: 1, streams: 164, playedMs: 34200000, name: "Daft Punk", image: null, genres: ["french house", "electronic"] },
        { position: 2, streams: 118, playedMs: 24800000, name: "M83", image: null, genres: ["synthpop", "shoegaze"] },
      ],
      topAlbums: [{ position: 1, streams: 120, playedMs: 25100000, name: "Random Access Memories", artist: "Daft Punk", image: null }],
      warnings: [],
    };
  }
  return invoke<StatsFmDashboard>("statsfm_dashboard", { handle, range, token: trimOrNull(token) });
}

export const openAuthWindow = async (service: "statsfm" | "soundcloud" | "youtube" | "spotify" | "audius" | "jamendo"): Promise<void> => {
  if (isTauriRuntime()) await invoke("open_auth_window", { service });
};
export const openStatsFmAuthWindow = () => openAuthWindow("statsfm");
export const prefetchTrackStream = async (track: Track): Promise<boolean> => {
  if (!isTauriRuntime()) return false;
  try { return await invoke<boolean>("prefetch_track_stream", { track }); } catch { return false; }
};
export async function getMemoryStats(): Promise<RuntimeMemoryStats | null> {
  if (!isTauriRuntime()) {
    return {
      totalPrivateWsMb: 38.4, totalWorkingSetMb: 74.2, rustMb: 4.8, webviewMb: 33.6, processCount: 5,
      processes: [
        { pid: 1001, role: "WebView2 Browser", privateWsMb: 15.2, workingSetMb: 31.0 },
        { pid: 1002, role: "WebView2 Renderer", privateWsMb: 13.4, workingSetMb: 28.4 },
        { pid: 1003, role: "WebView2 Utility", privateWsMb: 5.0, workingSetMb: 9.2 },
        { pid: 1000, role: "Rust Core", privateWsMb: 4.8, workingSetMb: 5.6 },
      ],
    };
  }
  try { return await invoke<RuntimeMemoryStats>("get_memory_stats"); } catch { return null; }
}
export async function trimRuntimeMemory(hidden: boolean, paused = false, purgeCaches = hidden): Promise<void> {
  if (!isTauriRuntime()) return;
  try { await invoke("trim_runtime_memory", { hidden, paused, purgeCaches }); } catch { /* non-fatal */ }
}
export const quitApp = async (): Promise<void> => { if (isTauriRuntime()) await invoke("quit_app"); };
export async function getAccountStatus(): Promise<AccountStatus> {
  if (!isTauriRuntime()) return { ...DEFAULT_ACCOUNT_STATUS };
  try { return await invoke<AccountStatus>("get_account_status"); } catch { return { ...DEFAULT_ACCOUNT_STATUS }; }
}
export async function getSyncServerUrl(): Promise<string> {
  if (!isTauriRuntime()) return "";
  try { return await invoke<string>("get_sync_server_url"); } catch { return ""; }
}
export const setSyncServerUrl = (url: string) =>
  isTauriRuntime() ? invoke<AccountStatus>("set_sync_server_url", { url }) : Promise.resolve({ ...DEFAULT_ACCOUNT_STATUS, syncServerUrl: url.trim() });
export const setSyncConfig = (mode: AccountSyncMode, customUrl?: string) =>
  isTauriRuntime()
    ? invoke<AccountStatus>("set_sync_config", { mode, customUrl: trimOrNull(customUrl) })
    : Promise.resolve({ ...DEFAULT_ACCOUNT_STATUS, syncMode: mode, customSyncServerUrl: mode === "custom" ? (customUrl?.trim() ?? "") : "" });
export const checkSyncServerHealth = (url?: string) =>
  isTauriRuntime()
    ? invoke<SyncServerHealth>("check_sync_server_health", { url: trimOrNull(url) })
    : Promise.resolve({ ok: false, storageConfigured: false, zeroKnowledge: true, url: url?.trim() ?? "", message: "Sync health check requires the native desktop or mobile app." });

const normalizeAuthResponse = (res: AccountAuthResponse): AccountAuthResponse => ({
  ...res,
  state: mergePersisted(res.state ?? {}),
});
const normalizeSyncResult = (res: SyncResult): SyncResult => ({
  ...res,
  state: res.state ? mergePersisted(res.state) : null,
});

export async function connectAccountSync(password: string): Promise<AccountAuthResponse> {
  if (!isTauriRuntime()) throw new Error(DESKTOP_ACC_ERR);
  return normalizeAuthResponse(await invoke<AccountAuthResponse>("connect_account_sync", { password }));
}
export async function registerAccount(p: {
  username: string; password: string; includeGuestData: boolean; rememberDevice: boolean;
  syncMode?: AccountSyncMode; syncServerUrl?: string;
}): Promise<AccountAuthResponse> {
  if (!isTauriRuntime()) throw new Error(DESKTOP_ACC_ERR);
  return normalizeAuthResponse(await invoke<AccountAuthResponse>("register_account", {
    username: p.username, password: p.password, includeGuestData: p.includeGuestData,
    rememberDevice: p.rememberDevice, syncMode: p.syncMode ?? null, syncServerUrl: trimOrNull(p.syncServerUrl),
  }));
}
export async function signInAccount(p: {
  username: string; password: string; mergeGuestData: boolean; rememberDevice: boolean;
  syncMode?: AccountSyncMode; syncServerUrl?: string;
}): Promise<AccountAuthResponse> {
  if (!isTauriRuntime()) throw new Error(DESKTOP_ACC_ERR);
  return normalizeAuthResponse(await invoke<AccountAuthResponse>("sign_in_account", {
    username: p.username, password: p.password, mergeGuestData: p.mergeGuestData,
    rememberDevice: p.rememberDevice, syncMode: p.syncMode ?? null, syncServerUrl: trimOrNull(p.syncServerUrl),
  }));
}
export const signOutAccount = async (): Promise<AccountAuthResponse> =>
  isTauriRuntime()
    ? normalizeAuthResponse(await invoke<AccountAuthResponse>("sign_out_account"))
    : { status: { ...DEFAULT_ACCOUNT_STATUS }, state: { ...DEFAULT_PERSISTED_STATE } };
export const syncAccountNow = async (): Promise<SyncResult> =>
  isTauriRuntime()
    ? normalizeSyncResult(await invoke<SyncResult>("sync_account_now"))
    : { status: { ...DEFAULT_ACCOUNT_STATUS }, state: null, changed: false };
export async function changeAccountPassword(currentPassword: string, newPassword: string): Promise<AccountStatus> {
  if (!isTauriRuntime()) throw new Error(DESKTOP_ACC_ERR);
  return invoke<AccountStatus>("change_account_password", { currentPassword, newPassword });
}
export async function fetchSheetMusic(
  title: string,
  artist: string,
  preferredUrl?: string,
  queryOverride?: string,
): Promise<SheetMusicData> {
  if (!isTauriRuntime()) {
    throw new Error("Sheet music lookup requires the Cadence desktop app.");
  }
  return invoke<SheetMusicData>("fetch_sheet_music", {
    title,
    artist,
    preferredUrl: trimOrNull(preferredUrl),
    queryOverride: trimOrNull(queryOverride),
  });
}

export async function pickLocalScoreFile(): Promise<SheetMusicData | null> {
  if (!isTauriRuntime()) {
    throw new Error("Opening local score files requires the Cadence desktop app.");
  }
  return invoke<SheetMusicData | null>("pick_local_score_file");
}

export async function deleteAccount(password: string): Promise<AccountAuthResponse> {
  if (!isTauriRuntime()) throw new Error(DESKTOP_ACC_ERR);
  return normalizeAuthResponse(await invoke<AccountAuthResponse>("delete_account", { password }));
}
