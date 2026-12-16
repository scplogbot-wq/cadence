import type {
  ProfileAvatarFrame,
  ProfileAvatarMode,
  ProfileAvatarShape,
  ProfileBannerMode,
  ProfileCardStyle,
  ProfileSocialLink,
  UserProfile,
} from "../api/bridge.ts";

export const DEFAULT_USER_PROFILE_CLEAN: UserProfile = {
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
const DEFAULT_USER_PROFILE = DEFAULT_USER_PROFILE_CLEAN;

export interface ProfileGradientPreset {
  id: string;
  label: string;
  css: string;
  primaryHex: string;
}

export const AVATAR_GRADIENTS: readonly ProfileGradientPreset[] = [
  { id: "sunset", label: "Copper Sunset", css: "linear-gradient(135deg, #f97316 0%, #e11d48 55%, #7c2d12 100%)", primaryHex: "#f97316" },
  { id: "aurora", label: "Boreal Aurora", css: "linear-gradient(135deg, #2dd4bf 0%, #38bdf8 52%, #1e3a8a 100%)", primaryHex: "#2dd4bf" },
  { id: "obsidian", label: "Obsidian Gold", css: "linear-gradient(135deg, #f59e0b 0%, #b45309 48%, #1c1917 100%)", primaryHex: "#f59e0b" },
  { id: "velvet", label: "Velvet Rose", css: "linear-gradient(135deg, #fb7185 0%, #c026d3 54%, #3b0764 100%)", primaryHex: "#fb7185" },
  { id: "glacier", label: "Glacier Mist", css: "linear-gradient(135deg, #67e8f9 0%, #2563eb 56%, #0f172a 100%)", primaryHex: "#38bdf8" },
  { id: "jade", label: "Kyoto Jade", css: "linear-gradient(135deg, #34d399 0%, #059669 52%, #064e3b 100%)", primaryHex: "#34d399" },
  { id: "vinyl", label: "Midnight Vinyl", css: "linear-gradient(135deg, #d9a441 0%, #334155 58%, #090c16 100%)", primaryHex: "#d9a441" },
  { id: "monolith", label: "Mercury Ink", css: "linear-gradient(135deg, #e4e4e7 0%, #71717a 52%, #18181b 100%)", primaryHex: "#d4d4d8" },
];

export const BANNER_GRADIENTS: readonly ProfileGradientPreset[] = [
  { id: "aurora", label: "Boreal Aurora", css: "linear-gradient(125deg, #06141e 0%, #0f3a4a 36%, #1f8a88 74%, #38bdf8 100%)", primaryHex: "#2dd4bf" },
  { id: "ember", label: "Copper Ember", css: "linear-gradient(125deg, #120b09 0%, #431c10 38%, #b4471f 74%, #f59e42 100%)", primaryHex: "#e87a3e" },
  { id: "horizon", label: "Event Horizon", css: "linear-gradient(125deg, #05070e 0%, #15223d 42%, #8b5a1e 76%, #f5a642 100%)", primaryHex: "#f5a642" },
  { id: "cobalt", label: "Cobalt Glass", css: "linear-gradient(125deg, #07101f 0%, #112a4f 40%, #1d5ca8 76%, #56ccf2 100%)", primaryHex: "#38bdf8" },
  { id: "rosewood", label: "Rosewood Dusk", css: "linear-gradient(125deg, #190c10 0%, #4f1d28 42%, #a83c48 76%, #f28b82 100%)", primaryHex: "#e6736c" },
  { id: "moss", label: "Kyoto Forest", css: "linear-gradient(125deg, #08120c 0%, #153827 42%, #2c7a57 76%, #74d4a6 100%)", primaryHex: "#4db88a" },
  { id: "noir", label: "Monolith Noir", css: "linear-gradient(125deg, #09090b 0%, #1f2026 48%, #3f3f46 82%, #71717a 100%)", primaryHex: "#e4e4e7" },
  { id: "sakura", label: "Sakura Horizon", css: "linear-gradient(125deg, #2b141a 0%, #6b2434 40%, #c94b5e 75%, #f6b4b0 100%)", primaryHex: "#e6736c" },
];

export const PROFILE_BADGE_SUGGESTIONS = [
  "Audiophile",
  "Night Owl",
  "Vinyl Collector",
  "Guitarist",
  "Producer",
  "Playlist Curator",
  "Lossless",
  "Early Adopter",
] as const;

export const PROFILE_GENRE_SUGGESTIONS = [
  "K-Pop",
  "Indie",
  "Electronic",
  "R&B",
  "Hip-Hop",
  "Jazz",
  "Rock",
  "Classical",
  "Lo-Fi",
  "Synthwave",
  "Acoustic",
  "City Pop",
] as const;

export const PROFILE_EMOJI_PRESETS = [
  "🎧", "🎵", "🎹", "🎸", "💿", "🌙", "✨", "🔥", "🌊", "⚡", "🎙️", "🌌",
] as const;

const graphemeSegmenter = typeof Intl !== "undefined" && "Segmenter" in Intl
  ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
  : null;

function splitGraphemes(input: string): string[] {
  if (!input) return [];
  if (graphemeSegmenter) {
    return Array.from(graphemeSegmenter.segment(input), (s) => s.segment);
  }
  return Array.from(input);
}

/**
 * Grapheme-safe profile initials (handles emoji, surrogate pairs, CJK, and multi-word names).
 */
export function getProfileInitials(displayName?: string | null, username?: string | null): string {
  const source = (displayName || "").trim() || (username || "").trim();
  if (!source) return "CA";
  const words = source.split(/[\s._-]+/).filter(Boolean);
  if (words.length >= 2) {
    const a = splitGraphemes(words[0])[0] || "";
    const b = splitGraphemes(words[1])[0] || "";
    const pair = (a + b).toUpperCase();
    if (pair) return pair;
  }
  const chars = splitGraphemes(source).filter((g) => g.trim().length > 0);
  if (chars.length === 0) return "CA";
  return chars.slice(0, 2).join("").toUpperCase();
}

export function getAvatarGradientCss(id?: string): string {
  return AVATAR_GRADIENTS.find((g) => g.id === id)?.css ?? AVATAR_GRADIENTS[0].css;
}

export function getBannerGradientCss(id?: string): string {
  return BANNER_GRADIENTS.find((g) => g.id === id)?.css ?? BANNER_GRADIENTS[0].css;
}

export function isSafeProfileHttpsUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512 || !trimmed.startsWith("https://")) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

export function sanitizeUserProfile(raw?: Partial<UserProfile> | null): UserProfile {
  const src = raw && typeof raw === "object" ? raw : {};
  const trimCap = (v: unknown, max: number, allowNewlines = false): string => {
    if (typeof v !== "string") return "";
    const cleaned = allowNewlines
      ? v.replace(/[\x00-\x09\x0b-\x1f\x7f]/g, "")
      : v.replace(/[\x00-\x1f\x7f]/g, "");
    return cleaned.trim().slice(0, max);
  };
  const sanitizeImg = (v: unknown, maxBytes: number): string => {
    if (typeof v !== "string") return "";
    const t = v.trim();
    if (!t) return "";
    if (/^data:image\/(?:webp|jpeg|png);base64,/i.test(t) && t.length <= maxBytes) return t;
    return isSafeProfileHttpsUrl(t) ? t : "";
  };
  const accent = typeof src.profileAccent === "string" ? src.profileAccent.trim() : "";
  const focalY = typeof src.bannerFocalY === "number" && Number.isFinite(src.bannerFocalY)
    ? Math.max(0, Math.min(100, Math.round(src.bannerFocalY)))
    : DEFAULT_USER_PROFILE.bannerFocalY;

  const avatarMode: ProfileAvatarMode =
    src.avatarMode === "initials" || src.avatarMode === "image" || src.avatarMode === "emoji" || src.avatarMode === "gradient"
      ? src.avatarMode : DEFAULT_USER_PROFILE.avatarMode;
  const avatarShape: ProfileAvatarShape =
    src.avatarShape === "squircle" || src.avatarShape === "circle" || src.avatarShape === "rounded" || src.avatarShape === "hex"
      ? src.avatarShape : DEFAULT_USER_PROFILE.avatarShape;
  const avatarFrame: ProfileAvatarFrame =
    src.avatarFrame === "none" || src.avatarFrame === "accent-ring" || src.avatarFrame === "aurora-ring" || src.avatarFrame === "vinyl-groove" || src.avatarFrame === "glass-halo"
      ? src.avatarFrame : DEFAULT_USER_PROFILE.avatarFrame;
  const bannerMode: ProfileBannerMode =
    src.bannerMode === "shader" || src.bannerMode === "gradient" || src.bannerMode === "image" || src.bannerMode === "solid"
      ? src.bannerMode : DEFAULT_USER_PROFILE.bannerMode;
  const cardStyle: ProfileCardStyle =
    src.cardStyle === "glass" || src.cardStyle === "elevated" || src.cardStyle === "minimal" || src.cardStyle === "spotlight"
      ? src.cardStyle : DEFAULT_USER_PROFILE.cardStyle;

  const favoriteGenres = Array.isArray(src.favoriteGenres)
    ? Array.from(new Set(src.favoriteGenres.map((g) => trimCap(g, 24)).filter(Boolean))).slice(0, 6)
    : [];
  const badges = Array.isArray(src.badges)
    ? Array.from(new Set(src.badges.map((b) => trimCap(b, 24)).filter(Boolean))).slice(0, 4)
    : [];
  const pinnedPlaylistIds = Array.isArray(src.pinnedPlaylistIds)
    ? Array.from(new Set(src.pinnedPlaylistIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0))).slice(0, 4)
    : [];
  const socialLinks: ProfileSocialLink[] = Array.isArray(src.socialLinks)
    ? src.socialLinks
      .filter((l): l is ProfileSocialLink => Boolean(l && typeof l === "object"))
      .map((l) => ({ label: trimCap(l.label, 24), url: trimCap(l.url, 512) }))
      .filter((l) => Boolean(l.label) && isSafeProfileHttpsUrl(l.url))
      .slice(0, 4)
    : [];

  return {
    displayName: trimCap(src.displayName, 48),
    pronouns: trimCap(src.pronouns, 24),
    bio: trimCap(src.bio, 280, true),
    statusEmoji: trimCap(src.statusEmoji, 8),
    statusText: trimCap(src.statusText, 60),
    location: trimCap(src.location, 48),
    favoriteGenres,
    badges,
    avatarMode,
    avatarImage: sanitizeImg(src.avatarImage, 96 * 1024),
    avatarEmoji: trimCap(src.avatarEmoji, 8),
    avatarGradient: trimCap(src.avatarGradient, 40) || DEFAULT_USER_PROFILE.avatarGradient,
    avatarShape,
    avatarFrame,
    bannerMode,
    bannerImage: sanitizeImg(src.bannerImage, 170 * 1024),
    bannerGradient: trimCap(src.bannerGradient, 40) || DEFAULT_USER_PROFILE.bannerGradient,
    bannerFocalY: focalY,
    profileAccent: /^#[0-9a-fA-F]{6}$/.test(accent) ? accent : "",
    cardStyle,
    pinnedTrack: src.pinnedTrack && typeof src.pinnedTrack === "object" && typeof src.pinnedTrack.id === "string"
      ? src.pinnedTrack : null,
    pinnedPlaylistIds,
    socialLinks,
    showNowPlaying: typeof src.showNowPlaying === "boolean" ? src.showNowPlaying : true,
    showStatsSummary: typeof src.showStatsSummary === "boolean" ? src.showStatsSummary : true,
  };
}
