import type { ProfileAvatarFrame, ProfileAvatarMode, ProfileAvatarShape, ProfileBannerMode, ProfileCardStyle, ProfileSocialLink, UserProfile } from "../api/bridge.ts";

export const DEFAULT_USER_PROFILE_CLEAN: UserProfile = {
  displayName: "", pronouns: "", bio: "", statusEmoji: "", statusText: "", location: "", favoriteGenres: [], badges: [],
  avatarMode: "initials", avatarImage: "", avatarEmoji: "", avatarGradient: "sunset", avatarShape: "squircle", avatarFrame: "none",
  bannerMode: "gradient", bannerImage: "", bannerGradient: "aurora", bannerFocalY: 50, profileAccent: "", cardStyle: "glass",
  pinnedTrack: null, pinnedPlaylistIds: [], socialLinks: [], showNowPlaying: true, showStatsSummary: true,
};
export interface ProfileGradientPreset { id: string; label: string; css: string; primaryHex: string; }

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
export const PROFILE_BADGE_SUGGESTIONS = ["Audiophile", "Night Owl", "Vinyl Collector", "Guitarist", "Producer", "Playlist Curator", "Lossless", "Early Adopter"] as const;
export const PROFILE_GENRE_SUGGESTIONS = ["K-Pop", "Indie", "Electronic", "R&B", "Hip-Hop", "Jazz", "Rock", "Classical", "Lo-Fi", "Synthwave", "Acoustic", "City Pop"] as const;
export const PROFILE_EMOJI_PRESETS = ["🎧", "🎵", "🎹", "🎸", "💿", "🌙", "✨", "🔥", "🌊", "⚡", "🎙️", "🌌"] as const;

const seg = typeof Intl !== "undefined" && "Segmenter" in Intl ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;
const graphemes = (s: string) => (!s ? [] : seg ? Array.from(seg.segment(s), (x) => x.segment) : Array.from(s));

export function getProfileInitials(displayName?: string | null, username?: string | null): string {
  const src = (displayName || "").trim() || (username || "").trim();
  if (!src) return "CA";
  const words = src.split(/[\s._-]+/).filter(Boolean);
  if (words.length >= 2) { const pair = ((graphemes(words[0])[0] || "") + (graphemes(words[1])[0] || "")).toUpperCase(); if (pair) return pair; }
  const cs = graphemes(src).filter((g) => g.trim().length > 0);
  return cs.length ? cs.slice(0, 2).join("").toUpperCase() : "CA";
}
export const getAvatarGradientCss = (id?: string) => AVATAR_GRADIENTS.find((g) => g.id === id)?.css ?? AVATAR_GRADIENTS[0].css;
export const getBannerGradientCss = (id?: string) => BANNER_GRADIENTS.find((g) => g.id === id)?.css ?? BANNER_GRADIENTS[0].css;
export function isSafeProfileHttpsUrl(raw: string): boolean {
  const t = raw.trim();
  if (!t || t.length > 512 || !t.startsWith("https://")) return false;
  try { const p = new URL(t); return p.protocol === "https:" && Boolean(p.hostname); } catch { return false; }
}

const pick = <T extends string>(v: unknown, ok: readonly T[], fb: T): T => (typeof v === "string" && (ok as readonly string[]).includes(v) ? (v as T) : fb);

export function sanitizeUserProfile(raw?: Partial<UserProfile> | null): UserProfile {
  const s = raw && typeof raw === "object" ? raw : {}, D = DEFAULT_USER_PROFILE_CLEAN;
  const cap = (v: unknown, m: number, nl = false) => (typeof v === "string" ? v.replace(nl ? /[\x00-\x09\x0b-\x1f\x7f]/g : /[\x00-\x1f\x7f]/g, "").trim().slice(0, m) : "");
  const img = (v: unknown, m: number) => {
    if (typeof v !== "string") return "";
    const t = v.trim();
    return !t ? "" : /^data:image\/(?:webp|jpeg|png);base64,/i.test(t) && t.length <= m ? t : isSafeProfileHttpsUrl(t) ? t : "";
  };
  const accent = typeof s.profileAccent === "string" ? s.profileAccent.trim() : "";
  const focalY = typeof s.bannerFocalY === "number" && Number.isFinite(s.bannerFocalY) ? Math.max(0, Math.min(100, Math.round(s.bannerFocalY))) : D.bannerFocalY;
  const uniqStrs = (arr: unknown, maxLen: number, lim: number) => (Array.isArray(arr) ? Array.from(new Set(arr.map((x) => cap(x, maxLen)).filter(Boolean))).slice(0, lim) : []);
  const socialLinks: ProfileSocialLink[] = Array.isArray(s.socialLinks)
    ? s.socialLinks.filter((l): l is ProfileSocialLink => Boolean(l && typeof l === "object")).map((l) => ({ label: cap(l.label, 24), url: cap(l.url, 512) })).filter((l) => Boolean(l.label) && isSafeProfileHttpsUrl(l.url)).slice(0, 4) : [];
  return {
    displayName: cap(s.displayName, 48), pronouns: cap(s.pronouns, 24), bio: cap(s.bio, 280, true), statusEmoji: cap(s.statusEmoji, 8), statusText: cap(s.statusText, 60), location: cap(s.location, 48),
    favoriteGenres: uniqStrs(s.favoriteGenres, 24, 6), badges: uniqStrs(s.badges, 24, 4),
    avatarMode: pick<ProfileAvatarMode>(s.avatarMode, ["initials", "image", "emoji", "gradient"], D.avatarMode),
    avatarImage: img(s.avatarImage, 96 * 1024), avatarEmoji: cap(s.avatarEmoji, 8), avatarGradient: cap(s.avatarGradient, 40) || D.avatarGradient,
    avatarShape: pick<ProfileAvatarShape>(s.avatarShape, ["squircle", "circle", "rounded", "hex"], D.avatarShape),
    avatarFrame: pick<ProfileAvatarFrame>(s.avatarFrame, ["none", "accent-ring", "aurora-ring", "vinyl-groove", "glass-halo"], D.avatarFrame),
    bannerMode: pick<ProfileBannerMode>(s.bannerMode, ["shader", "gradient", "image", "solid"], D.bannerMode),
    bannerImage: img(s.bannerImage, 170 * 1024), bannerGradient: cap(s.bannerGradient, 40) || D.bannerGradient, bannerFocalY: focalY,
    profileAccent: /^#[0-9a-fA-F]{6}$/.test(accent) ? accent : "",
    cardStyle: pick<ProfileCardStyle>(s.cardStyle, ["glass", "elevated", "minimal", "spotlight"], D.cardStyle),
    pinnedTrack: s.pinnedTrack && typeof s.pinnedTrack === "object" && typeof s.pinnedTrack.id === "string" ? s.pinnedTrack : null,
    pinnedPlaylistIds: Array.isArray(s.pinnedPlaylistIds) ? Array.from(new Set(s.pinnedPlaylistIds.filter((i): i is string => typeof i === "string" && i.trim().length > 0))).slice(0, 4) : [],
    socialLinks, showNowPlaying: typeof s.showNowPlaying === "boolean" ? s.showNowPlaying : true, showStatsSummary: typeof s.showStatsSummary === "boolean" ? s.showStatsSummary : true,
  };
}

export function userProfilesEqual(a: UserProfile, b: UserProfile): boolean {
  if (a === b) return true;
  if (
    a.displayName !== b.displayName || a.pronouns !== b.pronouns || a.bio !== b.bio || a.statusEmoji !== b.statusEmoji || a.statusText !== b.statusText
    || a.location !== b.location || a.avatarMode !== b.avatarMode || a.avatarImage !== b.avatarImage || a.avatarEmoji !== b.avatarEmoji
    || a.avatarGradient !== b.avatarGradient || a.avatarShape !== b.avatarShape || a.avatarFrame !== b.avatarFrame || a.bannerMode !== b.bannerMode
    || a.bannerImage !== b.bannerImage || a.bannerGradient !== b.bannerGradient || a.bannerFocalY !== b.bannerFocalY || a.profileAccent !== b.profileAccent
    || a.cardStyle !== b.cardStyle || a.showNowPlaying !== b.showNowPlaying || a.showStatsSummary !== b.showStatsSummary
    || (a.pinnedTrack?.id ?? null) !== (b.pinnedTrack?.id ?? null)
    || a.favoriteGenres.length !== b.favoriteGenres.length || a.badges.length !== b.badges.length
    || a.pinnedPlaylistIds.length !== b.pinnedPlaylistIds.length || a.socialLinks.length !== b.socialLinks.length
  ) return false;
  return a.favoriteGenres.every((v, i) => v === b.favoriteGenres[i])
    && a.badges.every((v, i) => v === b.badges[i])
    && a.pinnedPlaylistIds.every((v, i) => v === b.pinnedPlaylistIds[i])
    && a.socialLinks.every((l, i) => l.label === b.socialLinks[i].label && l.url === b.socialLinks[i].url);
}
