import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Check, ExternalLink, ImagePlus, Link2, Lock, MapPin, Music2, Palette,
  Pin, Play, Plus, RotateCcw, ShieldCheck, Sparkles, Trash2, Upload, User, X,
} from "lucide-react";
import {
  AccountStatus, DEFAULT_USER_PROFILE, describeAccountSyncState, Playlist,
  ProfileAvatarFrame, ProfileAvatarMode, ProfileAvatarShape, ProfileBannerMode,
  ProfileCardStyle, Track, UserProfile,
} from "../api/bridge";
import { ArtworkImg } from "../components/ArtworkImg";
import { CadenceSegmentedTabs, CadenceSlider, CadenceSwitch } from "../components/CadenceControls";
import { ProfileAvatar } from "../components/ProfileAvatar";
import { CURATED_ACCENT_CHIPS, measureHexContrast } from "../themes/themes";
import {
  AVATAR_GRADIENTS, BANNER_GRADIENTS, getBannerGradientCss, isSafeProfileHttpsUrl,
  PROFILE_BADGE_SUGGESTIONS, PROFILE_EMOJI_PRESETS, PROFILE_GENRE_SUGGESTIONS, sanitizeUserProfile,
} from "../utils/profile";
import {
  compressProfileImage, PROFILE_AVATAR_MAX_BYTES, PROFILE_BANNER_MAX_BYTES,
} from "../utils/profileImage";

type StudioTab = "identity" | "visuals" | "music" | "links";

interface ProfileViewProps {
  accountStatus: AccountStatus;
  accountSyncing: boolean;
  profile: UserProfile;
  themeBgHex: string;
  currentTrack: Track | null;
  isPlaying: boolean;
  favorites: Track[];
  playlists: Playlist[];
  onSaveProfile: (next: UserProfile) => void;
  onOpenAccount: () => void;
  onPlayTrack: (track: Track, list?: Track[]) => void;
  onOpenPlaylists: () => void;
  onNotify: (msg: string, tone?: "info" | "success" | "error") => void;
}

const AVATAR_MODES: ReadonlyArray<{ value: ProfileAvatarMode; label: string }> = [
  { value: "initials", label: "Initials" },
  { value: "image", label: "Photo" },
  { value: "emoji", label: "Emoji" },
  { value: "gradient", label: "Gradient" },
];

const AVATAR_SHAPES: ReadonlyArray<{ value: ProfileAvatarShape; label: string }> = [
  { value: "squircle", label: "Squircle" },
  { value: "circle", label: "Circle" },
  { value: "rounded", label: "Rounded" },
  { value: "hex", label: "Hexagon" },
];

const AVATAR_FRAMES: ReadonlyArray<{ value: ProfileAvatarFrame; label: string }> = [
  { value: "none", label: "None" },
  { value: "accent-ring", label: "Accent Ring" },
  { value: "aurora-ring", label: "Aurora Ring" },
  { value: "vinyl-groove", label: "Vinyl Groove" },
  { value: "glass-halo", label: "Glass Halo" },
];

const BANNER_MODES: ReadonlyArray<{ value: ProfileBannerMode; label: string }> = [
  { value: "gradient", label: "Gradient" },
  { value: "image", label: "Cover Photo" },
  { value: "shader", label: "Live Shader" },
  { value: "solid", label: "Minimal" },
];

const CARD_STYLES: ReadonlyArray<{ value: ProfileCardStyle; label: string }> = [
  { value: "glass", label: "Liquid Glass" },
  { value: "elevated", label: "Elevated" },
  { value: "spotlight", label: "Spotlight" },
  { value: "minimal", label: "Minimal" },
];

const STUDIO_TABS = [
  { value: "identity" as const, label: "Identity", icon: <User size={14} aria-hidden="true" /> },
  { value: "visuals" as const, label: "Avatar & Banner", icon: <Palette size={14} aria-hidden="true" /> },
  { value: "music" as const, label: "Anthem & Pins", icon: <Music2 size={14} aria-hidden="true" /> },
  { value: "links" as const, label: "Social Links", icon: <Link2 size={14} aria-hidden="true" /> },
];

export const ProfileView = memo(function ProfileView({
  accountStatus,
  accountSyncing,
  profile,
  themeBgHex,
  currentTrack,
  isPlaying,
  favorites,
  playlists,
  onSaveProfile,
  onOpenAccount,
  onPlayTrack,
  onOpenPlaylists,
  onNotify,
}: ProfileViewProps) {
  const [draft, setDraft] = useState<UserProfile>(() => sanitizeUserProfile(profile));
  const [studioTab, setStudioTab] = useState<StudioTab>("identity");
  const [genreInput, setGenreInput] = useState("");
  const [badgeInput, setBadgeInput] = useState("");
  const [linkLabel, setLinkLabel] = useState("");
  const [linkUrl, setLinkUrl] = useState("");
  const [uploadingKind, setUploadingKind] = useState<"avatar" | "banner" | null>(null);
  const [savedFlash, setSavedFlash] = useState(false);

  const avatarFileRef = useRef<HTMLInputElement | null>(null);
  const bannerFileRef = useRef<HTMLInputElement | null>(null);
  const savedTimerRef = useRef<number | null>(null);

  const profileKey = useMemo(() => JSON.stringify(profile), [profile]);
  useEffect(() => {
    setDraft(sanitizeUserProfile(profile));
  }, [profileKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => () => {
    if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
  }, []);

  const isDirty = useMemo(
    () => JSON.stringify(sanitizeUserProfile(draft)) !== JSON.stringify(sanitizeUserProfile(profile)),
    [draft, profile],
  );

  const patchDraft = useCallback((patch: Partial<UserProfile>) => {
    setDraft((prev) => ({ ...prev, ...patch }));
  }, []);

  const handleSave = useCallback(() => {
    if (!accountStatus.signedIn) {
      onOpenAccount();
      return;
    }
    const clean = sanitizeUserProfile(draft);
    setDraft(clean);
    onSaveProfile(clean);
    setSavedFlash(true);
    if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
    savedTimerRef.current = window.setTimeout(() => setSavedFlash(false), 1800);
    onNotify("Profile saved to your encrypted vault.", "success");
  }, [accountStatus.signedIn, draft, onOpenAccount, onSaveProfile, onNotify]);

  const handleImageUpload = useCallback(async (kind: "avatar" | "banner", file?: File | null) => {
    if (!file) return;
    setUploadingKind(kind);
    try {
      const dataUrl = await compressProfileImage(file, kind === "avatar"
        ? { maxWidth: 256, maxHeight: 256, maxBytes: PROFILE_AVATAR_MAX_BYTES, square: true }
        : { maxWidth: 1200, maxHeight: 400, maxBytes: PROFILE_BANNER_MAX_BYTES, square: false });
      if (kind === "avatar") {
        patchDraft({ avatarImage: dataUrl, avatarMode: "image" });
        onNotify("Avatar optimized and applied to preview.", "success");
      } else {
        patchDraft({ bannerImage: dataUrl, bannerMode: "image" });
        onNotify("Banner optimized and applied to preview.", "success");
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Could not process image.", "error");
    } finally {
      setUploadingKind(null);
    }
  }, [patchDraft, onNotify]);

  const addGenre = useCallback((raw: string) => {
    const clean = raw.trim().slice(0, 24);
    if (!clean) return;
    if (draft.favoriteGenres.some((g) => g.toLowerCase() === clean.toLowerCase())) {
      setGenreInput("");
      return;
    }
    if (draft.favoriteGenres.length >= 6) {
      onNotify("You can showcase up to 6 favorite genres.", "info");
      setGenreInput("");
      return;
    }
    setDraft((prev) => {
      if (prev.favoriteGenres.some((g) => g.toLowerCase() === clean.toLowerCase()) || prev.favoriteGenres.length >= 6) {
        return prev;
      }
      return { ...prev, favoriteGenres: [...prev.favoriteGenres, clean] };
    });
    setGenreInput("");
  }, [draft.favoriteGenres, onNotify]);

  const addBadge = useCallback((raw: string) => {
    const clean = raw.trim().slice(0, 24);
    if (!clean) return;
    if (draft.badges.some((b) => b.toLowerCase() === clean.toLowerCase())) {
      setBadgeInput("");
      return;
    }
    if (draft.badges.length >= 4) {
      onNotify("You can pin up to 4 profile badges.", "info");
      setBadgeInput("");
      return;
    }
    setDraft((prev) => {
      if (prev.badges.some((b) => b.toLowerCase() === clean.toLowerCase()) || prev.badges.length >= 4) {
        return prev;
      }
      return { ...prev, badges: [...prev.badges, clean] };
    });
    setBadgeInput("");
  }, [draft.badges, onNotify]);

  const addSocialLink = useCallback(() => {
    const label = linkLabel.trim().slice(0, 24);
    const url = linkUrl.trim();
    if (!label) { onNotify("Enter a short label for the link.", "error"); return; }
    if (!isSafeProfileHttpsUrl(url)) {
      onNotify("Social links must use a valid https:// URL.", "error");
      return;
    }
    if (draft.socialLinks.length >= 4) {
      onNotify("You can add up to 4 social links.", "info");
      return;
    }
    setDraft((prev) => (prev.socialLinks.length >= 4 ? prev : { ...prev, socialLinks: [...prev.socialLinks, { label, url }] }));
    setLinkLabel("");
    setLinkUrl("");
  }, [draft.socialLinks.length, linkLabel, linkUrl, onNotify]);

  const togglePinnedPlaylist = useCallback((playlistId: string) => {
    const exists = draft.pinnedPlaylistIds.includes(playlistId);
    if (!exists && draft.pinnedPlaylistIds.length >= 4) {
      onNotify("You can pin up to 4 playlists on your profile.", "info");
      return;
    }
    setDraft((prev) => {
      if (prev.pinnedPlaylistIds.includes(playlistId)) {
        return { ...prev, pinnedPlaylistIds: prev.pinnedPlaylistIds.filter((id) => id !== playlistId) };
      }
      if (prev.pinnedPlaylistIds.length >= 4) return prev;
      return { ...prev, pinnedPlaylistIds: [...prev.pinnedPlaylistIds, playlistId] };
    });
  }, [draft.pinnedPlaylistIds, onNotify]);

  const syncMeta = describeAccountSyncState(accountStatus);
  const pinnedPlaylists = useMemo(
    () => draft.pinnedPlaylistIds
      .map((id) => playlists.find((p) => p.id === id))
      .filter((p): p is Playlist => Boolean(p)),
    [draft.pinnedPlaylistIds, playlists],
  );

  const accentContrast = useMemo(
    () => (draft.profileAccent ? measureHexContrast(draft.profileAccent, themeBgHex || "#0c0b0a") : null),
    [draft.profileAccent, themeBgHex],
  );

  // Guest Mode: locked preview inviting sign-in
  if (!accountStatus.signedIn) {
    return (
      <div className="view-stack view-enter profile-view">
        <div className="glass-panel profile-guest-card">
          <div className="profile-guest-card__banner" style={{ background: getBannerGradientCss("aurora") }}>
            <div className="profile-banner__scrim" />
            <div className="profile-guest-card__lock">
              <Lock size={14} aria-hidden="true" />
              <span>Unlocked with a Cadence Account</span>
            </div>
          </div>
          <div className="profile-guest-card__body">
            <div className="profile-guest-card__top">
              <ProfileAvatar
                profile={{ ...DEFAULT_USER_PROFILE, displayName: "Your Profile", avatarMode: "emoji", avatarEmoji: "🎧", avatarFrame: "aurora-ring" }}
                size="xl"
              />
              <div className="profile-guest-card__copy">
                <h1 className="view-title">Customize your Cadence profile freely</h1>
                <p className="view-sub">
                  Sign in or create a free zero-knowledge account to personalize your avatar, cover banner,
                  custom accent, bio, badges, Signature Anthem, pinned playlists, and links — synced encrypted across all your devices.
                </p>
              </div>
            </div>
            <div className="profile-guest-card__features">
              <div className="profile-guest-chip"><ImagePlus size={14} aria-hidden="true" /> Custom Avatar & Banner Upload</div>
              <div className="profile-guest-chip"><Palette size={14} aria-hidden="true" /> Shapes, Frames & Custom Accent</div>
              <div className="profile-guest-chip"><Music2 size={14} aria-hidden="true" /> Playable Signature Anthem</div>
              <div className="profile-guest-chip"><ShieldCheck size={14} aria-hidden="true" /> Argon2id + AES-256-GCM Sync</div>
            </div>
            <div className="profile-guest-card__actions">
              <button type="button" className="btn btn--primary" onClick={onOpenAccount}>
                <Sparkles size={15} aria-hidden="true" />
                Sign In / Create Account
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const displayName = draft.displayName.trim() || `@${accountStatus.username}`;
  const accentStyle: React.CSSProperties | undefined = draft.profileAccent
    ? ({
        "--profile-accent": draft.profileAccent,
        "--profile-accent-ink": measureHexContrast(draft.profileAccent, "#111111") >= measureHexContrast(draft.profileAccent, "#ffffff")
          ? "#111111"
          : "#ffffff",
      } as React.CSSProperties)
    : undefined;

  return (
    <div className="view-stack view-enter profile-view" style={accentStyle}>
      {/* Live Profile Showcase Card */}
      <section className={`glass-panel profile-hero profile-hero--${draft.cardStyle}`} aria-label="Profile preview">
        <div
          className={`profile-banner profile-banner--${draft.bannerMode}`}
          style={draft.bannerMode === "gradient"
            ? { background: getBannerGradientCss(draft.bannerGradient) }
            : draft.bannerMode === "solid"
              ? { background: draft.profileAccent || "var(--surface-raised)" }
              : undefined}
        >
          {draft.bannerMode === "image" && draft.bannerImage ? (
            <img
              src={draft.bannerImage}
              alt=""
              className="profile-banner__img"
              style={{ objectPosition: `50% ${draft.bannerFocalY}%` }}
            />
          ) : draft.bannerMode === "image" ? (
            <div className="profile-banner__placeholder" style={{ background: getBannerGradientCss(draft.bannerGradient) }} />
          ) : null}
          <div className="profile-banner__scrim" aria-hidden="true" />
          <div className="profile-banner__actions">
            <span className={`account-badge account-badge--${syncMeta.tone}`}>
              <ShieldCheck size={12} aria-hidden="true" />
              {accountSyncing ? "Syncing…" : syncMeta.shortLabel}
            </span>
            <button type="button" className="btn btn--sm btn--subtle" onClick={onOpenAccount}>
              Account &amp; Sync
            </button>
          </div>
        </div>

        <div className="profile-hero__body">
          <div className="profile-hero__identity">
            <div className={`profile-hero__avatar-wrap profile-hero__avatar-wrap--${draft.avatarShape}`}>
              <ProfileAvatar profile={draft} username={accountStatus.username} size="xl" />
            </div>
            <div className="profile-hero__meta">
              <div className="profile-hero__name-row">
                <h1 className="profile-hero__name">{displayName}</h1>
                {draft.pronouns && <span className="profile-pronouns">{draft.pronouns}</span>}
              </div>
              <div className="profile-hero__handle-row">
                <span className="mono-num">@{accountStatus.username}</span>
                {draft.location && (
                  <span className="profile-hero__loc">
                    <MapPin size={12} aria-hidden="true" />
                    {draft.location}
                  </span>
                )}
              </div>
              {(draft.statusEmoji || draft.statusText) && (
                <div className="profile-status-pill">
                  {draft.statusEmoji && <span aria-hidden="true">{draft.statusEmoji}</span>}
                  <span>{draft.statusText}</span>
                </div>
              )}
            </div>
          </div>

          {draft.bio && <p className="profile-hero__bio">{draft.bio}</p>}

          {(draft.badges.length > 0 || draft.favoriteGenres.length > 0) && (
            <div className="profile-tags-row">
              {draft.badges.map((b) => (
                <span key={`badge-${b}`} className="profile-badge-chip">
                  <Sparkles size={11} aria-hidden="true" /> {b}
                </span>
              ))}
              {draft.favoriteGenres.map((g) => (
                <span key={`genre-${g}`} className="profile-genre-chip">{g}</span>
              ))}
            </div>
          )}

          {draft.socialLinks.length > 0 && (
            <div className="profile-links-row">
              {draft.socialLinks.map((link, idx) => (
                <a
                  key={`${link.url}-${idx}`}
                  href={link.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="profile-social-link"
                >
                  <ExternalLink size={12} aria-hidden="true" />
                  <span>{link.label}</span>
                </a>
              ))}
            </div>
          )}

          {/* Showcase Grid: Signature Anthem + Live Now Playing + Stats */}
          <div className="profile-showcase-grid">
            {draft.pinnedTrack && (
              <div className="profile-anthem-card">
                <div className="profile-anthem-card__art">
                  <ArtworkImg rawUrl={draft.pinnedTrack.artworkUrl} size="card" alt={draft.pinnedTrack.title} fallback={<Music2 size={18} />} />
                </div>
                <div className="profile-anthem-card__copy">
                  <span className="profile-anthem-card__eyebrow"><Pin size={11} aria-hidden="true" /> Signature Anthem</span>
                  <strong className="profile-anthem-card__title">{draft.pinnedTrack.title}</strong>
                  <span className="profile-anthem-card__artist">{draft.pinnedTrack.artist}</span>
                </div>
                <button
                  type="button"
                  className="btn btn--sm btn--primary profile-anthem-card__play"
                  onClick={() => onPlayTrack(draft.pinnedTrack!, [draft.pinnedTrack!])}
                  aria-label={`Play Signature Anthem ${draft.pinnedTrack.title}`}
                >
                  <Play size={13} fill="currentColor" aria-hidden="true" />
                  Play
                </button>
              </div>
            )}

            {draft.showNowPlaying && currentTrack && (
              <div className="profile-now-card">
                <div className="profile-now-card__art">
                  <ArtworkImg rawUrl={currentTrack.artworkUrl} size="thumb" alt={currentTrack.title} fallback={<Music2 size={15} />} />
                </div>
                <div className="profile-now-card__copy">
                  <span className="profile-now-card__eyebrow">
                    <span className={`profile-live-dot ${isPlaying ? "profile-live-dot--on" : ""}`} aria-hidden="true" />
                    {isPlaying ? "Listening now" : "Paused"}
                  </span>
                  <strong className="profile-now-card__title">{currentTrack.title}</strong>
                  <span className="profile-now-card__artist">{currentTrack.artist}</span>
                </div>
              </div>
            )}

            {draft.showStatsSummary && (
              <div className="profile-stats-strip">
                <div className="profile-stat">
                  <span className="profile-stat__val mono-num">{favorites.length}</span>
                  <span className="profile-stat__lbl">Favorites</span>
                </div>
                <div className="profile-stat">
                  <span className="profile-stat__val mono-num">{playlists.length}</span>
                  <span className="profile-stat__lbl">Playlists</span>
                </div>
                <div className="profile-stat">
                  <span className="profile-stat__val mono-num">r{accountStatus.revision}</span>
                  <span className="profile-stat__lbl">Vault Rev</span>
                </div>
              </div>
            )}
          </div>

          {pinnedPlaylists.length > 0 && (
            <div className="profile-pinned-playlists">
              <div className="profile-pinned-playlists__head">
                <span className="profile-section-eyebrow">Pinned Playlists</span>
                <button type="button" className="btn btn--sm btn--ghost" onClick={onOpenPlaylists}>View All</button>
              </div>
              <div className="profile-pinned-playlists__grid">
                {pinnedPlaylists.map((pl) => (
                  <button
                    key={pl.id}
                    type="button"
                    className="profile-pl-card"
                    onClick={() => {
                      if (pl.tracks.length > 0) onPlayTrack(pl.tracks[0], pl.tracks);
                      else onOpenPlaylists();
                    }}
                  >
                    <span className="profile-pl-card__art">
                      <ArtworkImg rawUrl={pl.artworkUrl || pl.tracks[0]?.artworkUrl} size="thumb" alt={pl.name} fallback={<Music2 size={15} />} />
                    </span>
                    <span className="profile-pl-card__copy">
                      <span className="profile-pl-card__name">{pl.name}</span>
                      <span className="profile-pl-card__count mono-num">{pl.tracks.length} tracks</span>
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </section>

      {/* Customization Studio */}
      <section className="glass-panel profile-studio" aria-label="Profile customization studio">
        <div className="profile-studio__head">
          <div>
            <h2 className="panel-title">Profile Studio</h2>
            <p className="panel-sub">Changes preview live above and sync end-to-end encrypted once saved.</p>
          </div>
          <div className="profile-studio__save-actions">
            {isDirty && (
              <button
                type="button"
                className="btn btn--sm btn--ghost"
                onClick={() => setDraft(sanitizeUserProfile(profile))}
              >
                Discard
              </button>
            )}
            <button
              type="button"
              className="btn btn--sm btn--subtle"
              onClick={() => setDraft({ ...DEFAULT_USER_PROFILE })}
              title="Reset profile fields to defaults"
            >
              <RotateCcw size={13} aria-hidden="true" /> Reset
            </button>
            <button
              type="button"
              className={`btn btn--sm btn--primary profile-save-btn ${savedFlash ? "profile-save-btn--saved" : ""}`}
              onClick={handleSave}
              disabled={!isDirty && !savedFlash}
            >
              {savedFlash ? (
                <>
                  <Check size={14} className="check-draw-icon" aria-hidden="true" />
                  Saved
                </>
              ) : (
                "Save Profile"
              )}
            </button>
          </div>
        </div>

        <CadenceSegmentedTabs
          value={studioTab}
          options={STUDIO_TABS}
          onChange={setStudioTab}
          ariaLabel="Profile studio sections"
          className="profile-studio__tabs"
        />

        {studioTab === "identity" && (
          <div className="profile-form-grid">
            <div className="profile-field">
              <label className="profile-label" htmlFor="prof-display-name">Display Name</label>
              <input
                id="prof-display-name"
                className="cadence-input"
                maxLength={48}
                placeholder={`@${accountStatus.username}`}
                value={draft.displayName}
                onChange={(e) => patchDraft({ displayName: e.target.value })}
              />
            </div>

            <div className="profile-field">
              <label className="profile-label" htmlFor="prof-pronouns">Pronouns</label>
              <input
                id="prof-pronouns"
                className="cadence-input"
                maxLength={24}
                placeholder="e.g. they/them, he/him, she/her"
                value={draft.pronouns}
                onChange={(e) => patchDraft({ pronouns: e.target.value })}
              />
            </div>

            <div className="profile-field">
              <label className="profile-label" htmlFor="prof-location">Location</label>
              <input
                id="prof-location"
                className="cadence-input"
                maxLength={48}
                placeholder="Seoul, Tokyo, Bedroom Studio…"
                value={draft.location}
                onChange={(e) => patchDraft({ location: e.target.value })}
              />
            </div>

            <div className="profile-field">
              <label className="profile-label" htmlFor="prof-status-text">Status Line</label>
              <div className="profile-status-inputs">
                <input
                  className="cadence-input profile-emoji-input"
                  maxLength={8}
                  aria-label="Status emoji"
                  placeholder="🎧"
                  value={draft.statusEmoji}
                  onChange={(e) => patchDraft({ statusEmoji: e.target.value })}
                />
                <input
                  id="prof-status-text"
                  className="cadence-input"
                  maxLength={60}
                  placeholder="Spinning late-night records…"
                  value={draft.statusText}
                  onChange={(e) => patchDraft({ statusText: e.target.value })}
                />
              </div>
            </div>

            <div className="profile-field profile-field--full">
              <div className="profile-label-row">
                <label className="profile-label" htmlFor="prof-bio">Bio</label>
                <span className="mono-num profile-char-count">{draft.bio.length}/280</span>
              </div>
              <textarea
                id="prof-bio"
                className="cadence-input cadence-textarea"
                rows={3}
                maxLength={280}
                placeholder="Tell people what you listen to, play, or collect…"
                value={draft.bio}
                onChange={(e) => patchDraft({ bio: e.target.value })}
              />
            </div>

            <div className="profile-field profile-field--full">
              <div className="profile-label-row">
                <span className="profile-label">Profile Badges (up to 4)</span>
                <span className="mono-num profile-char-count">{draft.badges.length}/4</span>
              </div>
              <div className="profile-chip-editor">
                {draft.badges.map((b) => (
                  <button
                    key={b}
                    type="button"
                    className="profile-edit-chip profile-edit-chip--active"
                    onClick={() => patchDraft({ badges: draft.badges.filter((x) => x !== b) })}
                    aria-label={`Remove badge ${b}`}
                  >
                    <span>{b}</span>
                    <X size={11} aria-hidden="true" />
                  </button>
                ))}
              </div>
              <div className="profile-inline-add">
                <input
                  className="cadence-input"
                  maxLength={24}
                  aria-label="Custom profile badge"
                  placeholder="Custom badge…"
                  value={badgeInput}
                  onChange={(e) => setBadgeInput(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addBadge(badgeInput); } }}
                />
                <button type="button" className="btn btn--sm btn--subtle" onClick={() => addBadge(badgeInput)}>
                  <Plus size={13} aria-hidden="true" /> Add
                </button>
              </div>
              <div className="profile-suggestions">
                {PROFILE_BADGE_SUGGESTIONS.filter((s) => !draft.badges.includes(s)).map((s) => (
                  <button key={s} type="button" className="profile-suggest-btn" onClick={() => addBadge(s)}>+ {s}</button>
                ))}
              </div>
            </div>

            <div className="profile-field profile-field--full">
              <div className="profile-label-row">
                <span className="profile-label">Favorite Genres (up to 6)</span>
                <span className="mono-num profile-char-count">{draft.favoriteGenres.length}/6</span>
              </div>
              <div className="profile-chip-editor">
                {draft.favoriteGenres.map((g) => (
                  <button
                    key={g}
                    type="button"
                    className="profile-edit-chip profile-edit-chip--active"
                    onClick={() => patchDraft({ favoriteGenres: draft.favoriteGenres.filter((x) => x !== g) })}
                    aria-label={`Remove genre ${g}`}
                  >
                    <span>{g}</span>
                    <X size={11} aria-hidden="true" />
                  </button>
                ))}
              </div>
              <div className="profile-inline-add">
                <input
                  className="cadence-input"
                  maxLength={24}
                  aria-label="Favorite genre"
                  placeholder="Add a genre…"
                  value={genreInput}
                  onChange={(e) => setGenreInput(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addGenre(genreInput); } }}
                />
                <button type="button" className="btn btn--sm btn--subtle" onClick={() => addGenre(genreInput)}>
                  <Plus size={13} aria-hidden="true" /> Add
                </button>
              </div>
              <div className="profile-suggestions">
                {PROFILE_GENRE_SUGGESTIONS.filter((s) => !draft.favoriteGenres.includes(s)).map((s) => (
                  <button key={s} type="button" className="profile-suggest-btn" onClick={() => addGenre(s)}>+ {s}</button>
                ))}
              </div>
            </div>

            <div className="profile-toggle-row profile-field--full">
              <div>
                <div className="profile-label">Show Now Playing Card</div>
                <div className="panel-sub">Display your currently playing track on your profile.</div>
              </div>
              <CadenceSwitch
                checked={draft.showNowPlaying}
                onChange={(v) => patchDraft({ showNowPlaying: v })}
                ariaLabel="Show Now Playing card on profile"
              />
            </div>

            <div className="profile-toggle-row profile-field--full">
              <div>
                <div className="profile-label">Show Library Summary</div>
                <div className="panel-sub">Display Favorites, Playlists, and Vault revision badges.</div>
              </div>
              <CadenceSwitch
                checked={draft.showStatsSummary}
                onChange={(v) => patchDraft({ showStatsSummary: v })}
                ariaLabel="Show library stats summary on profile"
              />
            </div>
          </div>
        )}

        {studioTab === "visuals" && (
          <div className="profile-visuals-stack">
            <div className="profile-visual-block">
              <div className="profile-label">Avatar Style</div>
              <CadenceSegmentedTabs
                size="sm"
                value={draft.avatarMode}
                options={AVATAR_MODES}
                onChange={(m) => patchDraft({ avatarMode: m })}
                ariaLabel="Avatar display mode"
              />

              {draft.avatarMode === "image" && (
                <div className="profile-upload-row">
                  <input
                    ref={avatarFileRef}
                    type="file"
                    accept="image/png,image/jpeg,image/webp,image/gif,image/avif"
                    className="sr-only"
                    tabIndex={-1}
                    aria-hidden="true"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      e.target.value = "";
                      void handleImageUpload("avatar", f);
                    }}
                  />
                  <button
                    type="button"
                    className="btn btn--sm btn--subtle"
                    disabled={uploadingKind === "avatar"}
                    onClick={() => avatarFileRef.current?.click()}
                  >
                    <Upload size={13} aria-hidden="true" />
                    {uploadingKind === "avatar" ? "Optimizing…" : "Upload Avatar Photo"}
                  </button>
                  {draft.avatarImage && (
                    <button
                      type="button"
                      className="btn btn--sm btn--ghost"
                      onClick={() => patchDraft({ avatarImage: "", avatarMode: "initials" })}
                    >
                      <Trash2 size={13} aria-hidden="true" /> Remove
                    </button>
                  )}
                  <span className="panel-sub">Auto-cropped square WebP (≤ 64 KB) for instant encrypted sync.</span>
                </div>
              )}

              {draft.avatarMode === "emoji" && (
                <div className="profile-emoji-picker">
                  <input
                    className="cadence-input profile-emoji-input"
                    maxLength={8}
                    aria-label="Custom avatar emoji"
                    placeholder="🎧"
                    value={draft.avatarEmoji}
                    onChange={(e) => patchDraft({ avatarEmoji: e.target.value })}
                  />
                  <div className="profile-emoji-grid">
                    {PROFILE_EMOJI_PRESETS.map((em) => (
                      <button
                        key={em}
                        type="button"
                        className={`profile-emoji-btn ${draft.avatarEmoji === em ? "profile-emoji-btn--active" : ""}`}
                        onClick={() => patchDraft({ avatarEmoji: em })}
                        aria-label={`Select emoji ${em}`}
                      >
                        {em}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div className="profile-label">Avatar Gradient Backdrop</div>
              <div className="profile-gradient-grid">
                {AVATAR_GRADIENTS.map((g) => (
                  <button
                    key={g.id}
                    type="button"
                    className={`profile-swatch-btn ${draft.avatarGradient === g.id ? "profile-swatch-btn--active" : ""}`}
                    style={{ background: g.css }}
                    onClick={() => patchDraft({ avatarGradient: g.id })}
                    title={g.label}
                    aria-label={g.label}
                    aria-pressed={draft.avatarGradient === g.id}
                  />
                ))}
              </div>

              <div className="profile-two-col">
                <div>
                  <div className="profile-label">Avatar Shape</div>
                  <div className="profile-pill-row">
                    {AVATAR_SHAPES.map((s) => (
                      <button
                        key={s.value}
                        type="button"
                        className={`chip-btn ${draft.avatarShape === s.value ? "chip-btn--active" : ""}`}
                        aria-pressed={draft.avatarShape === s.value}
                        onClick={() => patchDraft({ avatarShape: s.value })}
                      >
                        {s.label}
                      </button>
                    ))}
                  </div>
                </div>
                <div>
                  <div className="profile-label">Avatar Frame</div>
                  <div className="profile-pill-row">
                    {AVATAR_FRAMES.map((f) => (
                      <button
                        key={f.value}
                        type="button"
                        className={`chip-btn ${draft.avatarFrame === f.value ? "chip-btn--active" : ""}`}
                        aria-pressed={draft.avatarFrame === f.value}
                        onClick={() => patchDraft({ avatarFrame: f.value })}
                      >
                        {f.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </div>

            <div className="profile-visual-block">
              <div className="profile-label">Cover Banner</div>
              <CadenceSegmentedTabs
                size="sm"
                value={draft.bannerMode}
                options={BANNER_MODES}
                onChange={(m) => patchDraft({ bannerMode: m })}
                ariaLabel="Banner mode"
              />

              {draft.bannerMode === "image" && (
                <>
                  <div className="profile-upload-row">
                    <input
                      ref={bannerFileRef}
                      type="file"
                      accept="image/png,image/jpeg,image/webp,image/gif,image/avif"
                      className="sr-only"
                      tabIndex={-1}
                      aria-hidden="true"
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        e.target.value = "";
                        void handleImageUpload("banner", f);
                      }}
                    />
                    <button
                      type="button"
                      className="btn btn--sm btn--subtle"
                      disabled={uploadingKind === "banner"}
                      onClick={() => bannerFileRef.current?.click()}
                    >
                      <ImagePlus size={13} aria-hidden="true" />
                      {uploadingKind === "banner" ? "Optimizing…" : "Upload Banner Photo"}
                    </button>
                    {draft.bannerImage && (
                      <button
                        type="button"
                        className="btn btn--sm btn--ghost"
                        onClick={() => patchDraft({ bannerImage: "", bannerMode: "gradient" })}
                      >
                        <Trash2 size={13} aria-hidden="true" /> Remove
                      </button>
                    )}
                    <span className="panel-sub">Compressed 1200×400 WebP (≤ 120 KB) with adaptive legibility scrim.</span>
                  </div>
                  {draft.bannerImage && (
                    <div className="profile-focal-row">
                      <span className="profile-label">Vertical Focus ({draft.bannerFocalY}%)</span>
                      <CadenceSlider
                        value={draft.bannerFocalY}
                        min={0}
                        max={100}
                        step={1}
                        defaultValue={50}
                        ariaLabel="Banner vertical focal point"
                        onChange={(v) => patchDraft({ bannerFocalY: v })}
                        formatValue={(v) => `${v}%`}
                      />
                    </div>
                  )}
                </>
              )}

              {(draft.bannerMode === "gradient" || (draft.bannerMode === "image" && !draft.bannerImage)) && (
                <div className="profile-gradient-grid profile-gradient-grid--wide">
                  {BANNER_GRADIENTS.map((g) => (
                    <button
                      key={g.id}
                      type="button"
                      className={`profile-banner-swatch ${draft.bannerGradient === g.id ? "profile-banner-swatch--active" : ""}`}
                      style={{ background: g.css }}
                      onClick={() => patchDraft({ bannerGradient: g.id })}
                      aria-label={g.label}
                      aria-pressed={draft.bannerGradient === g.id}
                    >
                      <span>{g.label}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="profile-visual-block">
              <div className="profile-two-col">
                <div>
                  <div className="profile-label-row">
                    <span className="profile-label">Profile Accent Color</span>
                    {accentContrast !== null && (
                      <span className={`profile-contrast-pill ${accentContrast >= 4.5 ? "profile-contrast-pill--ok" : "profile-contrast-pill--warn"}`}>
                        {accentContrast.toFixed(1)}:1 {accentContrast >= 4.5 ? "AA" : "Low"}
                      </span>
                    )}
                  </div>
                  <div className="profile-accent-row">
                    <input
                      type="color"
                      aria-label="Custom profile accent color"
                      className="profile-color-input"
                      value={/^#[0-9a-fA-F]{6}$/.test(draft.profileAccent) ? draft.profileAccent : "#e87a3e"}
                      onChange={(e) => patchDraft({ profileAccent: e.target.value })}
                    />
                    {CURATED_ACCENT_CHIPS.slice(0, 7).map((c) => (
                      <button
                        key={c.hex}
                        type="button"
                        className={`profile-accent-dot ${draft.profileAccent.toLowerCase() === c.hex.toLowerCase() ? "profile-accent-dot--active" : ""}`}
                        style={{ background: c.hex }}
                        title={c.name}
                        aria-label={c.name}
                        aria-pressed={draft.profileAccent.toLowerCase() === c.hex.toLowerCase()}
                        onClick={() => patchDraft({ profileAccent: c.hex })}
                      />
                    ))}
                    {draft.profileAccent && (
                      <button
                        type="button"
                        className="btn btn--sm btn--ghost"
                        onClick={() => patchDraft({ profileAccent: "" })}
                      >
                        Match Theme
                      </button>
                    )}
                  </div>
                </div>
                <div>
                  <div className="profile-label">Profile Card Style</div>
                  <div className="profile-pill-row">
                    {CARD_STYLES.map((c) => (
                      <button
                        key={c.value}
                        type="button"
                        className={`chip-btn ${draft.cardStyle === c.value ? "chip-btn--active" : ""}`}
                        aria-pressed={draft.cardStyle === c.value}
                        onClick={() => patchDraft({ cardStyle: c.value })}
                      >
                        {c.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}

        {studioTab === "music" && (
          <div className="profile-visuals-stack">
            <div className="profile-visual-block">
              <div className="profile-label">Signature Anthem</div>
              <p className="panel-sub">Pin a favorite song to play right from your profile card.</p>
              <div className="profile-anthem-actions">
                {currentTrack && (
                  <button
                    type="button"
                    className="btn btn--sm btn--primary"
                    onClick={() => patchDraft({ pinnedTrack: currentTrack })}
                  >
                    <Pin size={13} aria-hidden="true" /> Pin Current Track ({currentTrack.title})
                  </button>
                )}
                {draft.pinnedTrack && (
                  <button
                    type="button"
                    className="btn btn--sm btn--ghost"
                    onClick={() => patchDraft({ pinnedTrack: null })}
                  >
                    <Trash2 size={13} aria-hidden="true" /> Clear Anthem
                  </button>
                )}
              </div>
              {favorites.length > 0 && (
                <div className="profile-pick-list">
                  {favorites.slice(0, 8).map((t) => {
                    const selected = draft.pinnedTrack?.id === t.id;
                    return (
                      <button
                        key={t.id}
                        type="button"
                        className={`profile-pick-row ${selected ? "profile-pick-row--active" : ""}`}
                        onClick={() => patchDraft({ pinnedTrack: t })}
                        aria-pressed={selected}
                      >
                        <span className="profile-pick-row__art">
                          <ArtworkImg rawUrl={t.artworkUrl} size="thumb" alt={t.title} fallback={<Music2 size={14} />} />
                        </span>
                        <span className="profile-pick-row__copy">
                          <span className="profile-pick-row__title">{t.title}</span>
                          <span className="profile-pick-row__sub">{t.artist}</span>
                        </span>
                        {selected && <Check size={14} aria-hidden="true" />}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="profile-visual-block">
              <div className="profile-label-row">
                <span className="profile-label">Pinned Playlists (up to 4)</span>
                <span className="mono-num profile-char-count">{draft.pinnedPlaylistIds.length}/4</span>
              </div>
              {playlists.length === 0 ? (
                <p className="panel-sub">Create a playlist first to pin it to your profile.</p>
              ) : (
                <div className="profile-pick-list">
                  {playlists.map((pl) => {
                    const pinned = draft.pinnedPlaylistIds.includes(pl.id);
                    return (
                      <button
                        key={pl.id}
                        type="button"
                        className={`profile-pick-row ${pinned ? "profile-pick-row--active" : ""}`}
                        onClick={() => togglePinnedPlaylist(pl.id)}
                        aria-pressed={pinned}
                      >
                        <span className="profile-pick-row__art">
                          <ArtworkImg rawUrl={pl.artworkUrl || pl.tracks[0]?.artworkUrl} size="thumb" alt={pl.name} fallback={<Music2 size={14} />} />
                        </span>
                        <span className="profile-pick-row__copy">
                          <span className="profile-pick-row__title">{pl.name}</span>
                          <span className="profile-pick-row__sub mono-num">{pl.tracks.length} tracks</span>
                        </span>
                        {pinned && <Check size={14} aria-hidden="true" />}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}

        {studioTab === "links" && (
          <div className="profile-visuals-stack">
            <div className="profile-visual-block">
              <div className="profile-label-row">
                <span className="profile-label">Social &amp; Music Links (up to 4)</span>
                <span className="mono-num profile-char-count">{draft.socialLinks.length}/4</span>
              </div>
              <p className="panel-sub">Add verified https:// links to your stats.fm, Last.fm, Bandcamp, GitHub, or website.</p>
              <div className="profile-link-form">
                <input
                  className="cadence-input"
                  maxLength={24}
                  aria-label="Social link label"
                  placeholder="Label (e.g. stats.fm)"
                  value={linkLabel}
                  onChange={(e) => setLinkLabel(e.target.value)}
                />
                <input
                  className="cadence-input"
                  maxLength={512}
                  aria-label="Social link URL"
                  placeholder="https://stats.fm/yourname"
                  value={linkUrl}
                  onChange={(e) => setLinkUrl(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addSocialLink(); } }}
                />
                <button type="button" className="btn btn--sm btn--primary" onClick={addSocialLink}>
                  <Plus size={13} aria-hidden="true" /> Add Link
                </button>
              </div>
              {draft.socialLinks.length > 0 && (
                <div className="profile-link-list">
                  {draft.socialLinks.map((link, idx) => (
                    <div key={`${link.url}-${idx}`} className="profile-link-item">
                      <div className="profile-link-item__copy">
                        <strong>{link.label}</strong>
                        <span className="mono-num">{link.url}</span>
                      </div>
                      <button
                        type="button"
                        className="btn btn--sm btn--ghost"
                        onClick={() => patchDraft({ socialLinks: draft.socialLinks.filter((_, i) => i !== idx) })}
                        aria-label={`Remove link ${link.label}`}
                      >
                        <Trash2 size={13} aria-hidden="true" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </section>
    </div>
  );
});
