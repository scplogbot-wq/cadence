import { invoke } from "@tauri-apps/api/core";
import { DSP_LIMITS } from "../audio/dspLimits";
export { DSP_LIMITS };

export type ProviderKind = "youtube" | "soundcloud" | "audius" | "jiosaavn" | "deezer" | "radio" | "jamendo" | "archive" | "spotify" | "statsfm" | "listenbrainz" | "local" | "plugin";
export interface Track { id: string; title: string; artist: string; album: string; durationMs: number; artworkUrl: string; provider: ProviderKind; sourceId: string; externalUrl: string; playedAt?: string | null; platform?: string | null; }
export interface PlaybackStream { proxyUrl: string; mimeType: string; bitrate: number; isHls: boolean; isEmbed?: boolean; qualityLabel: string; resolvedProvider: ProviderKind; title: string; artist: string; }
export interface ImportedPlaylist { name: string; source: string; artworkUrl: string; tracks: Track[]; }
export interface SoundCloudLibrary { username: string; permalink: string; avatarUrl: string; followers: number; likes: Track[]; tracks: Track[]; playlists: ImportedPlaylist[]; }
export interface AudiusLibrary { handle: string; name: string; avatarUrl: string; followers: number; favorites: Track[]; tracks: Track[]; }
export interface FeedShelf { title: string; tracks: Track[]; }
export interface YouTubeHomeFeed { shelves: FeedShelf[]; }
export interface LyricsData { syncedLyrics: string | null; plainLyrics: string | null; instrumental: boolean; source: string; }

export type ChordInstrument = "guitar" | "piano" | "ukulele";
export type ChordPitchMode = "capo" | "concert";
export type ChordViewPreference = "auto" | "sheet";
export type NotationMode = "chords" | "tabs" | "sheet" | "scoreTab";
export interface LyricsChordConfig { enabled: boolean; instrument: ChordInstrument; pitchMode: ChordPitchMode; showChordBar: boolean; viewPreference: ChordViewPreference; lookaheadClarity: boolean; notationMode: NotationMode; sheetZoom: number; }
export const DEFAULT_LYRICS_CHORDS: LyricsChordConfig = { enabled: false, instrument: "guitar", pitchMode: "capo", showChordBar: true, viewPreference: "auto", lookaheadClarity: true, notationMode: "chords", sheetZoom: 100 };

export interface SheetMusicTrackInfo { index: number; name: string; instrument: string; isGrandStaff: boolean; hasTab: boolean; }
export interface SheetMusicVersion { id: string; title: string; artist: string; source: string; url: string; format: string; hasTab: boolean; hasSheet: boolean; }
export interface SheetMusicData { title: string; artist: string; source: string; sourceUrl: string; format: "musicxml" | "mxl" | "gp" | string; data: string; isBase64: boolean; keySignature: string | null; timeSignature: string | null; tempoBpm: number | null; matchConfidence: string; hasTab: boolean; hasGrandStaff: boolean; tracks: SheetMusicTrackInfo[]; versions: SheetMusicVersion[]; }
export interface ChordBarre { fret: number; fromString: number; toString: number; finger: number; }
export interface ChordVoicing { frets: number[]; fingers: number[]; baseFret: number; barres: ChordBarre[]; }
export interface ChordChartVersion { id: string; artist: string; title: string; rating: number; votes: number; url: string; source: string; }
export interface ChordChartData { title: string; artist: string; source: string; sourceUrl: string; key: string | null; capo: number; tuning: string | null; rating: number; votes: number; matchConfidence: "exact" | "cover" | "manual" | string; content: string; contentFormat: "ug" | "chordpro" | "plain" | string; voicings: Record<string, ChordVoicing[]>; versions: ChordChartVersion[]; }
export interface ProcessMemoryEntry { pid: number; role: string; privateWsMb: number; workingSetMb: number; }
export interface RuntimeMemoryStats { totalPrivateWsMb: number; totalWorkingSetMb: number; rustMb: number; webviewMb: number; processCount: number; processes: ProcessMemoryEntry[]; }
export interface ProviderHealth { id: string; name: string; ok: boolean; latencyMs: number; detail: string; }
export interface StatsFmProfile { id: string; customId: string; displayName: string; image: string | null; isPlus: boolean; bio: string | null; privacySummary: string | null; }
export interface StatsFmSummary { count: number; durationMs: number; avgTrackMs: number; range: string; privacyRestricted: boolean; }
export interface StatsFmRecentItem { endTime: string; platform: string; track: Track; }
export interface StatsFmTopTrack { position: number; streams: number; playedMs: number; track: Track; }
export interface StatsFmTopArtist { position: number; streams: number; playedMs: number; name: string; image: string | null; genres: string[]; }
export interface StatsFmTopAlbum { position: number; streams: number; playedMs: number; name: string; artist: string; image: string | null; }
export interface StatsFmDashboard { profile: StatsFmProfile; currentlyPlaying: Track | null; summary: StatsFmSummary; recent: StatsFmRecentItem[]; topTracks: StatsFmTopTrack[]; topArtists: StatsFmTopArtist[]; topAlbums: StatsFmTopAlbum[]; warnings: string[]; }
export interface Playlist { id: string; name: string; createdAt: string; updatedAtMs?: number; source?: string; artworkUrl?: string; tracks: Track[]; }

export type AccountSyncState = "guest" | "synced" | "pending" | "offline" | "local_only";
export type AccountSyncMode = "cloud" | "custom" | "local";
export interface AccountStatus { mode: "guest" | "account"; signedIn: boolean; username: string | null; syncServerUrl: string; syncMode: AccountSyncMode; customSyncServerUrl: string; needsCloudLink: boolean; syncState: AccountSyncState; revision: number; lastSyncedAt: string | null; pendingSync: boolean; encryptionLabel: string; lastError: string | null; }
export interface SyncServerHealth { ok: boolean; storageConfigured: boolean; zeroKnowledge: boolean; url: string; message: string; }
export interface AccountAuthResponse { status: AccountStatus; state: PersistedState; }
export interface SyncResult { status: AccountStatus; state: PersistedState | null; changed: boolean; }

export const DEFAULT_ACCOUNT_STATUS: AccountStatus = { mode: "guest", signedIn: false, username: null, syncServerUrl: "", syncMode: "cloud", customSyncServerUrl: "", needsCloudLink: false, syncState: "guest", revision: 0, lastSyncedAt: null, pendingSync: false, encryptionLabel: "Argon2id + AES-256-GCM", lastError: null };

export function describeAccountSyncState(s: AccountStatus): { label: string; shortLabel: string; tone: "guest" | "synced" | "pending" | "offline" | "local" } {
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

export interface LinkedAccounts { soundcloudHandle: string; soundcloudToken: string; soundcloudClientId: string; spotifyToken: string; youtubeCookie: string; youtubePoToken: string; invidiousInstance: string; audiusHandle: string; jamendoClientId: string; listenbrainzUser: string; providerOrder: string[]; disabledProviders: string[]; autoRadio: boolean; }
export const DEFAULT_LINKED_ACCOUNTS: LinkedAccounts = { soundcloudHandle: "", soundcloudToken: "", soundcloudClientId: "", spotifyToken: "", youtubeCookie: "", youtubePoToken: "", invidiousInstance: "", audiusHandle: "", jamendoClientId: "", listenbrainzUser: "", providerOrder: ["youtube", "soundcloud", "jiosaavn", "audius", "jamendo", "archive"], disabledProviders: [], autoRadio: true };

export type MaterialStyle = "liquid-glass" | "frosted" | "crystal" | "smoked" | "solid";
export type CornerScale = "soft" | "apple" | "pill";
export type UiDensity = "comfortable" | "compact";
export type PerformanceMode = "eco" | "balanced" | "ultra";
export type BeatMotion = "off" | "subtle" | "pulse" | "bounce";
export type ArtworkSize = "thumb" | "card" | "stage";
export const normalizePerformanceMode = (m: unknown): PerformanceMode => m === "eco" || m === "balanced" || m === "ultra" ? m : "balanced";

export interface CustomThemePreset { id: string; name: string; polarity: "dark" | "light"; accent: string; base: string; secondary: string; defaultShader: string; }
export interface AppearanceConfig { material: MaterialStyle; glassClarity: number; specularSheen: number; cornerScale: CornerScale; density: UiDensity; performanceMode: PerformanceMode; beatMotion: BeatMotion; customAccent: string; customThemes: CustomThemePreset[]; }
export const DEFAULT_APPEARANCE: AppearanceConfig = { material: "liquid-glass", glassClarity: 0.54, specularSheen: 0.90, cornerScale: "apple", density: "comfortable", performanceMode: "balanced", beatMotion: "pulse", customAccent: "", customThemes: [] };
export interface ShaderConfig { id: string; reactivity: number; speed: number; frost: number; calm: number; paused: boolean; }
export interface EqConfig { preset: string; bands: number[]; enabled: boolean; limiter: boolean; spatialWidth: number; playbackRate: number; preservesPitch: boolean; crossfadeSec: number; preampDb?: number; autoHeadroom?: boolean; }
export interface PluginStateEntry { id: string; enabled: boolean; approvedPermissions: string[]; settings: Record<string, unknown>; }

export type ProfileAvatarMode = "initials" | "image" | "emoji" | "gradient";
export type ProfileAvatarShape = "squircle" | "circle" | "rounded" | "hex";
export type ProfileAvatarFrame = "none" | "accent-ring" | "aurora-ring" | "vinyl-groove" | "glass-halo";
export type ProfileBannerMode = "shader" | "gradient" | "image" | "solid";
export type ProfileCardStyle = "glass" | "elevated" | "minimal" | "spotlight";
export interface ProfileSocialLink { label: string; url: string; }
export interface UserProfile {
  displayName: string; pronouns: string; bio: string; statusEmoji: string; statusText: string; location: string;
  favoriteGenres: string[]; badges: string[]; avatarMode: ProfileAvatarMode; avatarImage: string; avatarEmoji: string;
  avatarGradient: string; avatarShape: ProfileAvatarShape; avatarFrame: ProfileAvatarFrame; bannerMode: ProfileBannerMode;
  bannerImage: string; bannerGradient: string; bannerFocalY: number; profileAccent: string; cardStyle: ProfileCardStyle;
  pinnedTrack: Track | null; pinnedPlaylistIds: string[]; socialLinks: ProfileSocialLink[]; showNowPlaying: boolean; showStatsSummary: boolean;
}
export const DEFAULT_USER_PROFILE: UserProfile = {
  displayName: "", pronouns: "", bio: "", statusEmoji: "", statusText: "", location: "", favoriteGenres: [], badges: [],
  avatarMode: "initials", avatarImage: "", avatarEmoji: "", avatarGradient: "sunset", avatarShape: "squircle", avatarFrame: "none",
  bannerMode: "gradient", bannerImage: "", bannerGradient: "aurora", bannerFocalY: 50, profileAccent: "", cardStyle: "glass",
  pinnedTrack: null, pinnedPlaylistIds: [], socialLinks: [], showNowPlaying: true, showStatsSummary: true,
};

export interface PersistedState {
  themeId: string; shader: ShaderConfig; appearance: AppearanceConfig; eq: EqConfig; lyricsChords: LyricsChordConfig;
  volume: number; muted: boolean; shuffle: boolean; repeat: "off" | "all" | "one"; statsfmHandle: string; statsfmToken: string;
  accounts: LinkedAccounts; favorites: Track[]; playlists: Playlist[]; recentSearches: string[]; plugins?: PluginStateEntry[]; userProfile: UserProfile;
}
export const DEFAULT_PERSISTED_STATE: PersistedState = {
  themeId: "obsidian-ember",
  shader: { id: "liquid-glass", reactivity: 0.85, speed: 1.0, frost: 18, calm: 0.42, paused: false },
  appearance: DEFAULT_APPEARANCE,
  eq: { preset: "Flat", bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], enabled: true, limiter: true, spatialWidth: 0, playbackRate: 1.0, preservesPitch: true, crossfadeSec: 0, preampDb: 0, autoHeadroom: true },
  lyricsChords: DEFAULT_LYRICS_CHORDS, volume: 0.85, muted: false, shuffle: false, repeat: "off", statsfmHandle: "", statsfmToken: "",
  accounts: DEFAULT_LINKED_ACCOUNTS, favorites: [], playlists: [], recentSearches: [], plugins: [], userProfile: DEFAULT_USER_PROFILE,
};

export const isTauriRuntime = (): boolean => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

let cachedProxyBase = "";
let proxyBasePromise: Promise<string> | null = null;
export async function getProxyBaseUrl(): Promise<string> {
  if (cachedProxyBase || !isTauriRuntime()) return cachedProxyBase;
  return (proxyBasePromise ??= invoke<string>("get_proxy_base_url").then((u) => (cachedProxyBase = u)).catch((e) => { proxyBasePromise = null; throw e; }));
}

const SAFE_RASTER_DATA_IMAGE_RE = /^data:image\/(?:png|jpe?g|webp|gif|avif|bmp);/i;
const isSafeArtworkScheme = (u: string) => u.startsWith("https://") || u.startsWith("http://") || SAFE_RASTER_DATA_IMAGE_RE.test(u);
const normalizeHttp = (raw: string) => {
  const t = raw.trim();
  if (t.startsWith("//")) return `https:${t}`;
  if (t.startsWith("http://")) {
    try { const h = new URL(t).hostname.toLowerCase(); if (h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]") return t; } catch { /* ignore */ }
    return t.replace("http://", "https://");
  }
  return t;
};

export function resolveArtworkUrl(rawUrl: string, _proxyBase = "", size: ArtworkSize = "thumb"): string {
  const t = rawUrl?.trim() ?? "";
  if (!t || t.includes("default_avatar")) return "";
  if (t.toLowerCase().startsWith("data:")) return SAFE_RASTER_DATA_IMAGE_RE.test(t) ? t : "";
  const url = normalizeHttp(t);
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
  if (url.includes("i.scdn.co/image/ab67616d0000b273") && size !== "stage") return url.replace("ab67616d0000b273", size === "thumb" ? "ab67616d00004851" : "ab67616d00001e02");
  if (url.includes("saavncdn.com") && size === "thumb") return url.replace("500x500", "150x150");
  if (size === "thumb" && url.includes("480x480")) return url.replace("480x480", "150x150");
  return url;
}

export function resolveArtworkFallbackUrl(failedUrl: string, originalRaw: string): string {
  if (failedUrl.includes("sndcdn.com") && /-t\d+x\d+/i.test(failedUrl)) return failedUrl.replace(/-t\d+x\d+/i, "-large");
  if (failedUrl.includes("ab67616d00004851")) return failedUrl.replace("ab67616d00004851", "ab67616d00001e02");
  if (failedUrl.includes("ab67616d00001e02")) return failedUrl.replace("ab67616d00001e02", "ab67616d0000b273");
  const t = originalRaw.trim();
  if (t && !t.includes("default_avatar")) {
    const n = normalizeHttp(t);
    if (failedUrl.includes("150x150") && n.includes("480x480") && isSafeArtworkScheme(n)) return n;
    if (n && n !== failedUrl && isSafeArtworkScheme(n)) return n;
  }
  return "";
}

export function resolveCorsArtworkUrl(rawUrl: string, proxyBase: string): string {
  const t = rawUrl.trim();
  if (proxyBase && /^http:\/\//i.test(t) && !t.startsWith(proxyBase)) return `${proxyBase}/artwork?url=${encodeURIComponent(t)}`;
  const direct = resolveArtworkUrl(rawUrl, "", "thumb");
  if (!direct) return "";
  return !proxyBase || direct.startsWith(proxyBase) || direct.startsWith("data:") ? direct : `${proxyBase}/artwork?url=${encodeURIComponent(direct)}`;
}

const finiteOr = (v: unknown, fb: number, lo: number, hi: number) => typeof v === "number" && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : fb;
const oneOf = <T extends string>(v: unknown, list: readonly T[], fb: T): T => list.includes(v as T) ? (v as T) : fb;
const safeStr = (v: unknown, max: number) => typeof v === "string" ? v.trim().slice(0, max) : "";
const safeImg = (v: unknown, maxBytes: number) => {
  if (typeof v !== "string") return "";
  const t = v.trim();
  if (!t) return "";
  if (/^data:image\/(?:webp|jpeg|png);base64,/i.test(t) && t.length <= maxBytes) return t;
  if (t.length <= 512 && t.startsWith("https://")) { try { if (new URL(t).protocol === "https:") return t; } catch { /* ignore */ } }
  return "";
};

function mergePersisted(src: Partial<PersistedState>): PersistedState {
  const ra = (src.appearance && typeof src.appearance === "object" ? src.appearance : {}) as Partial<AppearanceConfig>;
  const rs = (src.shader && typeof src.shader === "object" ? src.shader : {}) as Partial<ShaderConfig>;
  const re = (src.eq && typeof src.eq === "object" ? src.eq : {}) as Partial<EqConfig>;
  const rl = (src.lyricsChords && typeof src.lyricsChords === "object" ? src.lyricsChords : {}) as Partial<LyricsChordConfig>;
  const rac = (src.accounts && typeof src.accounts === "object" ? src.accounts : {}) as Partial<LinkedAccounts>;
  const rp = (src.userProfile && typeof src.userProfile === "object" ? src.userProfile : {}) as Partial<UserProfile>;
  const rawAccent = typeof rp.profileAccent === "string" ? rp.profileAccent.trim() : "";

  return {
    ...DEFAULT_PERSISTED_STATE, ...src,
    themeId: typeof src.themeId === "string" && src.themeId.trim() ? src.themeId : DEFAULT_PERSISTED_STATE.themeId,
    volume: finiteOr(src.volume, DEFAULT_PERSISTED_STATE.volume, 0, 1),
    muted: Boolean(src.muted), shuffle: Boolean(src.shuffle),
    repeat: src.repeat === "all" || src.repeat === "one" ? src.repeat : "off",
    statsfmHandle: typeof src.statsfmHandle === "string" ? src.statsfmHandle : "",
    statsfmToken: typeof src.statsfmToken === "string" ? src.statsfmToken : "",
    favorites: Array.isArray(src.favorites) ? src.favorites : [],
    playlists: Array.isArray(src.playlists) ? src.playlists : [],
    recentSearches: Array.isArray(src.recentSearches) ? src.recentSearches.filter((s): s is string => typeof s === "string") : [],
    plugins: Array.isArray(src.plugins) ? src.plugins : [],
    appearance: {
      ...DEFAULT_APPEARANCE, ...ra,
      material: oneOf(ra.material, ["liquid-glass", "frosted", "crystal", "smoked", "solid"] as const, DEFAULT_APPEARANCE.material),
      cornerScale: oneOf(ra.cornerScale, ["soft", "apple", "pill"] as const, DEFAULT_APPEARANCE.cornerScale),
      density: ra.density === "compact" ? "compact" : "comfortable",
      performanceMode: normalizePerformanceMode(ra.performanceMode),
      beatMotion: oneOf(ra.beatMotion, ["off", "subtle", "pulse", "bounce"] as const, DEFAULT_APPEARANCE.beatMotion),
      glassClarity: finiteOr(ra.glassClarity, DEFAULT_APPEARANCE.glassClarity, 0, 1),
      specularSheen: finiteOr(ra.specularSheen, DEFAULT_APPEARANCE.specularSheen, 0, 1.5),
      customAccent: typeof ra.customAccent === "string" ? ra.customAccent : "",
      customThemes: Array.isArray(ra.customThemes) ? ra.customThemes : [],
    },
    shader: {
      ...DEFAULT_PERSISTED_STATE.shader, ...rs,
      id: typeof rs.id === "string" && rs.id.trim() ? rs.id : DEFAULT_PERSISTED_STATE.shader.id,
      reactivity: finiteOr(rs.reactivity, DEFAULT_PERSISTED_STATE.shader.reactivity, 0, 1.5),
      speed: finiteOr(rs.speed, DEFAULT_PERSISTED_STATE.shader.speed, 0.1, 3.0),
      frost: Math.round(finiteOr(rs.frost, DEFAULT_PERSISTED_STATE.shader.frost, 0, 48)),
      calm: finiteOr(rs.calm, DEFAULT_PERSISTED_STATE.shader.calm, 0, 1),
      paused: Boolean(rs.paused),
    },
    eq: {
      ...DEFAULT_PERSISTED_STATE.eq, ...re,
      preset: typeof re.preset === "string" && re.preset ? re.preset : "Flat",
      bands: (Array.isArray(re.bands) && re.bands.length === 10 ? re.bands : DEFAULT_PERSISTED_STATE.eq.bands).map((b) => finiteOr(b, 0, DSP_LIMITS.bandMin, DSP_LIMITS.bandMax)),
      enabled: typeof re.enabled === "boolean" ? re.enabled : true,
      limiter: typeof re.limiter === "boolean" ? re.limiter : true,
      spatialWidth: finiteOr(re.spatialWidth, 0, 0, 1),
      playbackRate: finiteOr(re.playbackRate, 1.0, DSP_LIMITS.playbackRateMin, DSP_LIMITS.playbackRateMax),
      preservesPitch: typeof re.preservesPitch === "boolean" ? re.preservesPitch : true,
      crossfadeSec: Math.round(finiteOr(re.crossfadeSec, 0, DSP_LIMITS.crossfadeMin, DSP_LIMITS.crossfadeMax)),
      preampDb: finiteOr(re.preampDb, 0, DSP_LIMITS.preampMin, DSP_LIMITS.preampMax),
      autoHeadroom: typeof re.autoHeadroom === "boolean" ? re.autoHeadroom : true,
    },
    lyricsChords: {
      ...DEFAULT_LYRICS_CHORDS, ...rl,
      enabled: Boolean(rl.enabled),
      instrument: oneOf(rl.instrument, ["guitar", "piano", "ukulele"] as const, DEFAULT_LYRICS_CHORDS.instrument),
      pitchMode: rl.pitchMode === "concert" ? "concert" : "capo",
      showChordBar: typeof rl.showChordBar === "boolean" ? rl.showChordBar : true,
      viewPreference: rl.viewPreference === "sheet" ? "sheet" : "auto",
      lookaheadClarity: typeof rl.lookaheadClarity === "boolean" ? rl.lookaheadClarity : true,
      notationMode: oneOf(rl.notationMode, ["chords", "tabs", "sheet", "scoreTab"] as const, "chords"),
      sheetZoom: Math.round(finiteOr(rl.sheetZoom, 100, 75, 150)),
    },
    accounts: {
      ...DEFAULT_LINKED_ACCOUNTS, ...rac,
      providerOrder: Array.isArray(rac.providerOrder) && rac.providerOrder.length ? rac.providerOrder.filter((p): p is string => typeof p === "string") : DEFAULT_LINKED_ACCOUNTS.providerOrder,
      disabledProviders: Array.isArray(rac.disabledProviders) ? rac.disabledProviders.filter((p): p is string => typeof p === "string") : [],
      autoRadio: typeof rac.autoRadio === "boolean" ? rac.autoRadio : true,
    },
    userProfile: {
      displayName: safeStr(rp.displayName, 48), pronouns: safeStr(rp.pronouns, 24), bio: safeStr(rp.bio, 280),
      statusEmoji: safeStr(rp.statusEmoji, 8), statusText: safeStr(rp.statusText, 60), location: safeStr(rp.location, 48),
      favoriteGenres: Array.isArray(rp.favoriteGenres) ? rp.favoriteGenres.map((g) => safeStr(g, 24)).filter(Boolean).slice(0, 6) : [],
      badges: Array.isArray(rp.badges) ? rp.badges.map((b) => safeStr(b, 24)).filter(Boolean).slice(0, 4) : [],
      avatarMode: oneOf(rp.avatarMode, ["initials", "image", "emoji", "gradient"] as const, "initials"),
      avatarImage: safeImg(rp.avatarImage, 96 * 1024), avatarEmoji: safeStr(rp.avatarEmoji, 8),
      avatarGradient: safeStr(rp.avatarGradient, 40) || "sunset",
      avatarShape: oneOf(rp.avatarShape, ["squircle", "circle", "rounded", "hex"] as const, "squircle"),
      avatarFrame: oneOf(rp.avatarFrame, ["none", "accent-ring", "aurora-ring", "vinyl-groove", "glass-halo"] as const, "none"),
      bannerMode: oneOf(rp.bannerMode, ["shader", "gradient", "image", "solid"] as const, "gradient"),
      bannerImage: safeImg(rp.bannerImage, 170 * 1024), bannerGradient: safeStr(rp.bannerGradient, 40) || "aurora",
      bannerFocalY: Math.round(finiteOr(rp.bannerFocalY, 50, 0, 100)),
      profileAccent: /^#[0-9a-fA-F]{6}$/.test(rawAccent) ? rawAccent : "",
      cardStyle: oneOf(rp.cardStyle, ["glass", "elevated", "minimal", "spotlight"] as const, "glass"),
      pinnedTrack: rp.pinnedTrack && typeof rp.pinnedTrack === "object" && typeof rp.pinnedTrack.id === "string" ? rp.pinnedTrack : null,
      pinnedPlaylistIds: Array.isArray(rp.pinnedPlaylistIds) ? rp.pinnedPlaylistIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0).slice(0, 4) : [],
      socialLinks: Array.isArray(rp.socialLinks) ? rp.socialLinks.filter((l): l is ProfileSocialLink => Boolean(l && typeof l === "object")).map((l) => ({ label: safeStr(l.label, 24), url: safeStr(l.url, 512) })).filter((l) => { if (!l.label || !l.url.startsWith("https://")) return false; try { return new URL(l.url).protocol === "https:"; } catch { return false; } }).slice(0, 4) : [],
      showNowPlaying: typeof rp.showNowPlaying === "boolean" ? rp.showNowPlaying : true,
      showStatsSummary: typeof rp.showStatsSummary === "boolean" ? rp.showStatsSummary : true,
    },
  };
}

export async function loadPersistedState(): Promise<PersistedState> {
  if (!isTauriRuntime()) {
    try { const raw = localStorage.getItem("cadence.preview.state"); if (raw) return mergePersisted(JSON.parse(raw) as Partial<PersistedState>); } catch { /* ignore */ }
    return DEFAULT_PERSISTED_STATE;
  }
  return mergePersisted(await invoke<PersistedState>("get_persisted_state"));
}

export async function savePersistedState(state: PersistedState, expectedSignedIn?: boolean): Promise<void> {
  if (!isTauriRuntime()) {
    try { localStorage.setItem("cadence.preview.state", JSON.stringify({ ...state, statsfmToken: "", accounts: { ...state.accounts, soundcloudToken: "", soundcloudClientId: "", spotifyToken: "", youtubeCookie: "", youtubePoToken: "", jamendoClientId: "" } })); } catch { /* ignore */ }
    return;
  }
  await invoke("save_persisted_state", { state, expectedSignedIn: expectedSignedIn ?? null });
}

const DESKTOP_ACC_ERR = "Encrypted Cadence accounts require the native desktop or mobile app.";
const trimOrNull = (s?: string) => (s?.trim() ? s.trim() : null);
const dedupe = <T>(map: Map<string, Promise<T>>, key: string, make: () => Promise<T>) => {
  const hit = map.get(key);
  if (hit) return hit;
  const p = make().finally(() => { if (map.get(key) === p) map.delete(key); });
  map.set(key, p); return p;
};
const lyricsInFlight = new Map<string, Promise<LyricsData>>();
const chordsInFlight = new Map<string, Promise<ChordChartData>>();
const sheetInFlight = new Map<string, Promise<SheetMusicData>>();
let accountStatusInFlight: Promise<AccountStatus> | null = null;
const normAuth = (r: AccountAuthResponse): AccountAuthResponse => ({ ...r, state: mergePersisted(r.state ?? {}) });
const normSync = (r: SyncResult): SyncResult => ({ ...r, state: r.state ? mergePersisted(r.state) : null });

export const searchTracks = (query: string, providerFilter: ProviderKind | "all" = "all", searchId?: number) =>
  isTauriRuntime() ? invoke<Track[]>("search_tracks", { query, providerFilter, searchId: searchId ?? null }) : Promise.resolve([]);
export const resolveTrackStream = async (track: Track, forceRefresh = false, preferredProvider?: string): Promise<PlaybackStream> => {
  if (!isTauriRuntime()) throw new Error("Audio streaming requires running inside the Cadence desktop app.");
  return invoke<PlaybackStream>("resolve_track_stream", { track, forceRefresh, preferredProvider: preferredProvider ?? null });
};
export const findAlternateSources = (track: Track) => isTauriRuntime() ? invoke<Track[]>("find_alternate_sources", { track }) : Promise.resolve([]);
export const importPlaylistUrl = (url: string) => isTauriRuntime() ? invoke<ImportedPlaylist>("import_playlist_url", { url }) : Promise.resolve({ name: "Imported Mix", source: "Spotify", artworkUrl: "", tracks: [] });
export const fetchYouTubeHomeFeed = () => isTauriRuntime() ? invoke<YouTubeHomeFeed>("youtube_home_feed") : Promise.resolve({ shelves: [] });
export const fetchYouTubeUpNext = (track: Track, limit = 12) => isTauriRuntime() ? invoke<Track[]>("youtube_up_next", { track, limit }) : Promise.resolve([]);
export const fetchAudiusTrending = (limit = 18) => isTauriRuntime() ? invoke<Track[]>("audius_trending", { limit }) : Promise.resolve([]);
export const fetchAudiusUserLibrary = (handle: string) => isTauriRuntime() ? invoke<AudiusLibrary>("audius_user_library", { handle }) : Promise.resolve({ handle, name: handle, avatarUrl: "", followers: 0, favorites: [], tracks: [] });
export const fetchFeaturedRadio = (limit = 16) => isTauriRuntime() ? invoke<Track[]>("radio_featured", { limit }) : Promise.resolve([]);
export const fetchSoundCloudLibrary = (handle: string) => isTauriRuntime() ? invoke<SoundCloudLibrary>("soundcloud_user_library", { handle }) : Promise.resolve({ username: handle, permalink: `https://soundcloud.com/${handle}`, avatarUrl: "", followers: 0, likes: [], tracks: [], playlists: [] });
export const fetchSpotifyUserPlaylists = (token?: string) => isTauriRuntime() ? invoke<ImportedPlaylist[]>("spotify_user_playlists", { token: trimOrNull(token) }) : Promise.resolve([]);
export const fetchLyrics = (title: string, artist: string, album?: string, durationMs?: number) => {
  const safeDurMs = typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0 ? Math.round(durationMs) : null;
  return isTauriRuntime() ? dedupe(lyricsInFlight, JSON.stringify([title, artist, album ?? null, safeDurMs]), () => invoke<LyricsData>("fetch_lyrics", { title, artist, album: album ?? null, durationMs: safeDurMs }))
    : Promise.resolve({ syncedLyrics: null, plainLyrics: "Lyrics are fetched live inside the Cadence desktop app.", instrumental: false, source: "LRCLIB" });
};
export const fetchChords = async (title: string, artist: string, preferredUrl?: string, queryOverride?: string): Promise<ChordChartData> => {
  if (!isTauriRuntime()) throw new Error("Chord charts require the Cadence desktop app.");
  return dedupe(chordsInFlight, JSON.stringify([title, artist, preferredUrl ?? null, queryOverride ?? null]), () => invoke<ChordChartData>("fetch_chords", { title, artist, preferredUrl: preferredUrl ?? null, queryOverride: queryOverride ?? null }));
};
export const checkProvidersHealth = () => isTauriRuntime() ? invoke<ProviderHealth[]>("check_providers_health") : Promise.resolve([]);
export const fetchStatsFmCharts = (limit = 30) => isTauriRuntime() ? invoke<Track[]>("statsfm_charts", { limit }) : Promise.resolve([]);
export const fetchStatsFmDashboard = async (handle: string, range: "today" | "weeks" | "months" | "lifetime" = "weeks", token = ""): Promise<StatsFmDashboard> => {
  if (!isTauriRuntime()) throw new Error("stats.fm requires the Cadence desktop app.");
  return invoke<StatsFmDashboard>("statsfm_dashboard", { handle, range, token: trimOrNull(token) });
};
export const openAuthWindow = async (service: "statsfm" | "soundcloud" | "youtube" | "spotify" | "audius" | "jamendo") => { if (isTauriRuntime()) await invoke("open_auth_window", { service }); };
export const openStatsFmAuthWindow = () => openAuthWindow("statsfm");
export const prefetchTrackStream = async (track: Track) => { if (!isTauriRuntime()) return false; try { return await invoke<boolean>("prefetch_track_stream", { track }); } catch { return false; } };
export const getMemoryStats = async (): Promise<RuntimeMemoryStats | null> => { if (!isTauriRuntime()) return null; try { return await invoke<RuntimeMemoryStats>("get_memory_stats"); } catch { return null; } };
export const trimRuntimeMemory = async (hidden: boolean, paused = false, purgeCaches = hidden) => { if (isTauriRuntime()) try { await invoke("trim_runtime_memory", { hidden, paused, purgeCaches }); } catch { /* ignore */ } };
export const quitApp = async () => { if (isTauriRuntime()) await invoke("quit_app"); };
export async function getAccountStatus(): Promise<AccountStatus> {
  if (!isTauriRuntime()) return { ...DEFAULT_ACCOUNT_STATUS };
  accountStatusInFlight ??= invoke<AccountStatus>("get_account_status").catch(() => ({ ...DEFAULT_ACCOUNT_STATUS })).finally(() => { accountStatusInFlight = null; });
  try { return { ...(await accountStatusInFlight) }; } catch { return { ...DEFAULT_ACCOUNT_STATUS }; }
}
export const getSyncServerUrl = async () => { if (!isTauriRuntime()) return ""; try { return await invoke<string>("get_sync_server_url"); } catch { return ""; } };
export const setSyncServerUrl = (url: string) => isTauriRuntime() ? invoke<AccountStatus>("set_sync_server_url", { url }) : Promise.resolve({ ...DEFAULT_ACCOUNT_STATUS, syncServerUrl: url.trim() });
export const setSyncConfig = (mode: AccountSyncMode, customUrl?: string) => isTauriRuntime() ? invoke<AccountStatus>("set_sync_config", { mode, customUrl: trimOrNull(customUrl) }) : Promise.resolve({ ...DEFAULT_ACCOUNT_STATUS, syncMode: mode, customSyncServerUrl: mode === "custom" ? (customUrl?.trim() ?? "") : "" });
export const checkSyncServerHealth = (url?: string) => isTauriRuntime() ? invoke<SyncServerHealth>("check_sync_server_health", { url: trimOrNull(url) }) : Promise.resolve({ ok: false, storageConfigured: false, zeroKnowledge: true, url: url?.trim() ?? "", message: DESKTOP_ACC_ERR });
export const connectAccountSync = async (password: string) => { if (!isTauriRuntime()) throw new Error(DESKTOP_ACC_ERR); return normAuth(await invoke<AccountAuthResponse>("connect_account_sync", { password })); };
export const registerAccount = async (p: { username: string; password: string; includeGuestData: boolean; rememberDevice: boolean; syncMode?: AccountSyncMode; syncServerUrl?: string }) => {
  if (!isTauriRuntime()) throw new Error(DESKTOP_ACC_ERR);
  return normAuth(await invoke<AccountAuthResponse>("register_account", { username: p.username, password: p.password, includeGuestData: p.includeGuestData, rememberDevice: p.rememberDevice, syncMode: p.syncMode ?? null, syncServerUrl: trimOrNull(p.syncServerUrl) }));
};
export const signInAccount = async (p: { username: string; password: string; mergeGuestData: boolean; rememberDevice: boolean; syncMode?: AccountSyncMode; syncServerUrl?: string }) => {
  if (!isTauriRuntime()) throw new Error(DESKTOP_ACC_ERR);
  return normAuth(await invoke<AccountAuthResponse>("sign_in_account", { username: p.username, password: p.password, mergeGuestData: p.mergeGuestData, rememberDevice: p.rememberDevice, syncMode: p.syncMode ?? null, syncServerUrl: trimOrNull(p.syncServerUrl) }));
};
export const signOutAccount = async () => isTauriRuntime() ? normAuth(await invoke<AccountAuthResponse>("sign_out_account")) : { status: { ...DEFAULT_ACCOUNT_STATUS }, state: { ...DEFAULT_PERSISTED_STATE } };
export const syncAccountNow = async () => isTauriRuntime() ? normSync(await invoke<SyncResult>("sync_account_now")) : { status: { ...DEFAULT_ACCOUNT_STATUS }, state: null, changed: false };
export const changeAccountPassword = async (currentPassword: string, newPassword: string) => { if (!isTauriRuntime()) throw new Error(DESKTOP_ACC_ERR); return invoke<AccountStatus>("change_account_password", { currentPassword, newPassword }); };
export const fetchSheetMusic = async (title: string, artist: string, preferredUrl?: string, queryOverride?: string) => {
  if (!isTauriRuntime()) throw new Error("Sheet music lookup requires the Cadence desktop app.");
  return dedupe(sheetInFlight, JSON.stringify([title, artist, trimOrNull(preferredUrl), trimOrNull(queryOverride)]), () => invoke<SheetMusicData>("fetch_sheet_music", { title, artist, preferredUrl: trimOrNull(preferredUrl), queryOverride: trimOrNull(queryOverride) }));
};
export const pickLocalScoreFile = async () => { if (!isTauriRuntime()) throw new Error("Opening local score files requires the Cadence desktop app."); return invoke<SheetMusicData | null>("pick_local_score_file"); };
export const deleteAccount = async (password: string) => { if (!isTauriRuntime()) throw new Error(DESKTOP_ACC_ERR); return normAuth(await invoke<AccountAuthResponse>("delete_account", { password })); };
export async function openExternalUrl(url: string): Promise<void> {
  const clean = url.trim();
  if (!/^https:\/\//i.test(clean)) throw new Error("External links must use https://.");
  if (isTauriRuntime()) await invoke<void>("open_external_url", { url: clean });
  else window.open(clean, "_blank", "noopener,noreferrer");
}
