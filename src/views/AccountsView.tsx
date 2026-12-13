import { FormEvent, memo, useEffect, useRef, useState } from "react";
import {
  Activity,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  Download,
  ExternalLink,
  Link2,
  Play,
  Radio,
  RefreshCw,
  Save,
  ShieldCheck,
  User,
  XCircle,
} from "lucide-react";
import {
  AudiusLibrary,
  checkProvidersHealth,
  fetchAudiusUserLibrary,
  fetchSoundCloudLibrary,
  fetchSpotifyUserPlaylists,
  ImportedPlaylist,
  LinkedAccounts,
  openAuthWindow,
  ProviderHealth,
  SoundCloudLibrary,
  Track,
} from "../api/bridge";
import { sanitizeExternalUrl, sanitizeHandle, sanitizeHeaderToken } from "../utils/sanitize";
import { ArtworkImg } from "../components/ArtworkImg";
import { CadenceSwitch } from "../components/CadenceControls";
import { TrackList } from "../components/TrackList";
import { providerLabel } from "../utils/format";

interface AccountsViewProps {
  accounts: LinkedAccounts;
  proxyBase: string;
  currentTrackId?: string;
  isPlaying: boolean;
  favoriteIds: Set<string>;
  onUpdateAccounts: (next: LinkedAccounts) => Promise<void>;
  onImportPlaylistObject: (pl: ImportedPlaylist) => void;
  onImportUrl: (url: string) => Promise<string | null>;
  onQuickSearch: (query: string) => void;
  onPlayTrack: (track: Track, index: number, list: Track[]) => void;
  onAddToQueue: (track: Track) => void;
  onToggleFavorite: (track: Track) => void;
  onAddToPlaylist: (track: Track) => void;
  onToast: (msg: string) => void;
}

const ALL_CASCADE_PROVIDERS = [
  { id: "youtube", label: "YouTube Music", hint: "Direct AAC streams and Auto-Radio" },
  { id: "soundcloud", label: "SoundCloud", hint: "HLS streaming with linked likes and sets" },
  { id: "jiosaavn", label: "JioSaavn", hint: "320 / 160 / 96 kbps AAC catalog" },
  { id: "audius", label: "Audius", hint: "320 kbps MP3 decentralized catalog" },
  { id: "jamendo", label: "Jamendo", hint: "Creative Commons MP3 (requires free Client ID)" },
  { id: "archive", label: "Archive.org", hint: "Open-access live concerts and recordings" },
];

export const AccountsView = memo(function AccountsView({
  accounts,
  proxyBase,
  currentTrackId,
  isPlaying,
  favoriteIds,
  onUpdateAccounts,
  onImportPlaylistObject,
  onImportUrl,
  onQuickSearch,
  onPlayTrack,
  onAddToQueue,
  onToggleFavorite,
  onAddToPlaylist,
  onToast,
}: AccountsViewProps) {
  const [draft, setDraft] = useState<LinkedAccounts>(accounts);
  const [activeTab, setActiveTab] = useState<"soundcloud" | "spotify" | "youtube" | "more">(
    "soundcloud",
  );

  const [scLib, setScLib] = useState<SoundCloudLibrary | null>(null);
  const [scLoading, setScLoading] = useState(false);
  const [scError, setScError] = useState<string | null>(null);
  const [scSubTab, setScSubTab] = useState<"likes" | "tracks" | "sets">("likes");

  const [auLib, setAuLib] = useState<AudiusLibrary | null>(null);
  const [auLoading, setAuLoading] = useState(false);
  const [auError, setAuError] = useState<string | null>(null);

  const [spotifyUrl, setSpotifyUrl] = useState("");
  const [spotifyBusy, setSpotifyBusy] = useState(false);
  const [spotifyPlaylists, setSpotifyPlaylists] = useState<ImportedPlaylist[]>([]);

  const [health, setHealth] = useState<ProviderHealth[]>([]);
  const [healthLoading, setHealthLoading] = useState(false);

  const lastAccountsJsonRef = useRef<string>(JSON.stringify(accounts));
  useEffect(() => {
    const serialized = JSON.stringify(accounts);
    if (serialized !== lastAccountsJsonRef.current) {
      lastAccountsJsonRef.current = serialized;
      setDraft(accounts);
    }
  }, [accounts]);

  const sanitizeAccountsDraft = (src: LinkedAccounts): LinkedAccounts => {
    const invTrim = src.invidiousInstance.trim();
    const safeInv = invTrim ? sanitizeExternalUrl(invTrim, { allowHttp: false }) ?? "" : "";
    return {
      ...src,
      soundcloudHandle: sanitizeHandle(src.soundcloudHandle, 120),
      soundcloudToken: sanitizeHeaderToken(src.soundcloudToken, 4096),
      soundcloudClientId: sanitizeHeaderToken(src.soundcloudClientId, 256),
      spotifyToken: sanitizeHeaderToken(src.spotifyToken, 4096),
      youtubeCookie: sanitizeHeaderToken(src.youtubeCookie, 16384),
      youtubePoToken: sanitizeHeaderToken(src.youtubePoToken, 4096),
      invidiousInstance: safeInv,
      audiusHandle: sanitizeHandle(src.audiusHandle, 120),
      jamendoClientId: sanitizeHeaderToken(src.jamendoClientId, 256),
      listenbrainzUser: sanitizeHandle(src.listenbrainzUser, 120),
    };
  };

  const saveDraft = (override?: LinkedAccounts, message = "Saved source settings") => {
    const raw = override ?? draft;
    if (raw.invidiousInstance.trim() && !sanitizeExternalUrl(raw.invidiousInstance, { allowHttp: false })) {
      onToast("Invidious instance URL must use https://");
      return;
    }
    const next = sanitizeAccountsDraft(raw);
    setDraft(next);
    void onUpdateAccounts(next)
      .then(() => onToast(message))
      .catch((err) => onToast(err instanceof Error ? err.message : "Failed to save source settings"));
  };

  const runHealthCheck = async () => {
    setHealthLoading(true);
    try {
      await onUpdateAccounts(draft);
      const rows = await checkProvidersHealth();
      setHealth(rows);
    } finally {
      setHealthLoading(false);
    }
  };

  const handleLinkSoundCloud = async (e?: FormEvent) => {
    e?.preventDefault();
    const handle = draft.soundcloudHandle.trim();
    if (!handle) return;
    setScLoading(true);
    setScError(null);
    try {
      await onUpdateAccounts(draft);
      const lib = await fetchSoundCloudLibrary(handle);
      setScLib(lib);
      onToast(`Linked SoundCloud: ${lib.username}`);
    } catch (err) {
      setScError(err instanceof Error ? err.message : String(err));
    } finally {
      setScLoading(false);
    }
  };

  const handleLinkAudius = async (e?: FormEvent) => {
    e?.preventDefault();
    const handle = draft.audiusHandle.trim();
    if (!handle) return;
    setAuLoading(true);
    setAuError(null);
    try {
      await onUpdateAccounts(draft);
      const lib = await fetchAudiusUserLibrary(handle);
      setAuLib(lib);
      onToast(`Linked Audius: ${lib.name}`);
    } catch (err) {
      setAuError(err instanceof Error ? err.message : String(err));
    } finally {
      setAuLoading(false);
    }
  };

  const handleOpenAuth = (service: "soundcloud" | "spotify" | "youtube" | "jamendo") => {
    void openAuthWindow(service).catch((err) => {
      onToast(err instanceof Error ? err.message : String(err));
    });
  };

  const handleImportSpotify = async (e: FormEvent) => {
    e.preventDefault();
    const cleanUrl = sanitizeExternalUrl(spotifyUrl, { allowHttp: true });
    if (!cleanUrl || spotifyBusy) {
      if (spotifyUrl.trim() && !cleanUrl) onToast("Enter a valid https:// playlist URL");
      return;
    }
    setSpotifyBusy(true);
    try {
      const ok = await onImportUrl(cleanUrl);
      if (ok) setSpotifyUrl("");
    } finally {
      setSpotifyBusy(false);
    }
  };

  const handleQuickImportSpotify = async (url: string) => {
    if (spotifyBusy) return;
    setSpotifyBusy(true);
    try {
      await onImportUrl(url);
    } finally {
      setSpotifyBusy(false);
    }
  };

  const handleLoadMySpotify = async () => {
    if (!draft.spotifyToken.trim()) {
      onToast("Paste a Spotify access token first, or import any public Spotify URL above.");
      return;
    }
    setSpotifyBusy(true);
    try {
      await onUpdateAccounts(draft);
      const list = await fetchSpotifyUserPlaylists(draft.spotifyToken);
      setSpotifyPlaylists(list);
      onToast(`Loaded ${list.length} playlists from your Spotify account`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setSpotifyBusy(false);
    }
  };

  const order = (() => {
    const allIds = ALL_CASCADE_PROVIDERS.map((p) => p.id);
    if (!draft.providerOrder.length) return allIds;
    const seen = new Set(draft.providerOrder.map((p) => p.toLowerCase()));
    return [...draft.providerOrder, ...allIds.filter((id) => !seen.has(id.toLowerCase()))];
  })();

  const toggleProvider = (id: string) => {
    const low = id.toLowerCase();
    const disabled = new Set(draft.disabledProviders.map((d) => d.toLowerCase()));
    if (disabled.has(low)) disabled.delete(low);
    else disabled.add(low);
    const next = { ...draft, disabledProviders: [...disabled] };
    setDraft(next);
    void onUpdateAccounts(next).catch((err) =>
      onToast(err instanceof Error ? err.message : "Failed to save source settings"),
    );
  };

  const moveProvider = (index: number, delta: number) => {
    const target = index + delta;
    if (target < 0 || target >= order.length) return;
    const copy = [...order];
    const [item] = copy.splice(index, 1);
    copy.splice(target, 0, item);
    const next = { ...draft, providerOrder: copy };
    setDraft(next);
    void onUpdateAccounts(next).catch((err) =>
      onToast(err instanceof Error ? err.message : "Failed to save source settings"),
    );
  };

  return (
    <div className="view-stack">
      <div className="view-header">
        <div className="view-header__copy">
          <h1 className="view-title">Sources &amp; Links</h1>
          <p className="view-subtitle">
            Connected music libraries and stream fallback order
          </p>
        </div>

        <div className="view-header__actions">
          <button
            type="button"
            className="pill-btn pill-btn--accent pill-btn--sm"
            onClick={() => void runHealthCheck()}
            disabled={healthLoading}
          >
            <Activity size={14} className={healthLoading ? "spin-icon" : ""} />
            <span>{healthLoading ? "Checking…" : "Test Sources"}</span>
          </button>
        </div>
      </div>

      {/* Live Health Grid */}
      {health.length > 0 && (
        <div className="health-grid">
          {health.map((item) => (
            <div key={item.id} className="glass-raised health-card">
              <div className="health-card__head">
                <span className="health-card__name">{item.name}</span>
                <span className={`health-badge mono-num ${item.ok ? "health-badge--ok" : "health-badge--err"}`}>
                  {item.ok ? <CheckCircle2 size={13} /> : <XCircle size={13} />}
                  <span>{item.latencyMs}ms</span>
                </span>
              </div>
              <div className="health-card__detail">{item.detail}</div>
            </div>
          ))}
        </div>
      )}

      {/* Service Tabs */}
      <div className="toolbar-row">
        <div className="pill-tabs" role="tablist" aria-label="Music sources">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "soundcloud"}
            className={`pill-tab ${activeTab === "soundcloud" ? "pill-tab--active" : ""}`}
            onClick={() => setActiveTab("soundcloud")}
          >
            SoundCloud
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "spotify"}
            className={`pill-tab ${activeTab === "spotify" ? "pill-tab--active" : ""}`}
            onClick={() => setActiveTab("spotify")}
          >
            Spotify
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "youtube"}
            className={`pill-tab ${activeTab === "youtube" ? "pill-tab--active" : ""}`}
            onClick={() => setActiveTab("youtube")}
          >
            YouTube Music
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "more"}
            className={`pill-tab ${activeTab === "more" ? "pill-tab--active" : ""}`}
            onClick={() => setActiveTab("more")}
          >
            Priority &amp; More
          </button>
        </div>
      </div>

      {/* SOUNDCLOUD PANEL */}
      {activeTab === "soundcloud" && (
        <div className="view-stack">
          <form onSubmit={(e) => void handleLinkSoundCloud(e)} className="glass-raised panel-card panel-card--stack">
            <div className="panel-card__head">
              <div>
                <div className="panel-card__title">SoundCloud Library</div>
                <div className="panel-card__hint">
                  Connect your handle to browse likes, uploads, and playlists via HLS playback
                </div>
              </div>
              <button
                type="button"
                className="pill-btn pill-btn--ghost pill-btn--sm"
                onClick={() => handleOpenAuth("soundcloud")}
              >
                <ExternalLink size={13} />
                <span>Sign In</span>
              </button>
            </div>

            <div className="pill-input-row">
              <input
                type="text"
                className="cadence-input cadence-input--grow"
                value={draft.soundcloudHandle}
                onChange={(e) => setDraft({ ...draft, soundcloudHandle: e.target.value })}
                placeholder="SoundCloud username or https://soundcloud.com/..."
                aria-label="SoundCloud handle"
              />
              <button
                type="submit"
                className="pill-btn pill-btn--accent"
                disabled={scLoading || !draft.soundcloudHandle.trim()}
              >
                <Link2 size={14} />
                <span>{scLoading ? "Loading…" : "Link & Sync"}</span>
              </button>
              <button
                type="button"
                className="pill-btn"
                onClick={() => {
                  const next = { ...draft, soundcloudHandle: "monstercat" };
                  setDraft(next);
                  setScLoading(true);
                  setScError(null);
                  onUpdateAccounts(next)
                    .then(() => fetchSoundCloudLibrary("monstercat"))
                    .then((lib) => {
                      setScLib(lib);
                      onToast(`Loaded SoundCloud: ${lib.username}`);
                    })
                    .catch((err) => setScError(err instanceof Error ? err.message : String(err)))
                    .finally(() => setScLoading(false));
                }}
              >
                Preview Monstercat
              </button>
            </div>

            <div className="pill-input-row">
              <input
                type="password"
                className="cadence-input cadence-input--grow"
                value={draft.soundcloudToken}
                onChange={(e) => setDraft({ ...draft, soundcloudToken: e.target.value })}
                placeholder="Optional OAuth token (private playlists & Go+)"
                aria-label="SoundCloud OAuth token"
              />
              <input
                type="text"
                className="cadence-input cadence-input--grow"
                value={draft.soundcloudClientId}
                onChange={(e) => setDraft({ ...draft, soundcloudClientId: e.target.value })}
                placeholder="Optional custom client_id (auto-detected by default)"
                aria-label="SoundCloud client ID"
              />
              <button
                type="button"
                className="pill-btn"
                onClick={() => saveDraft(undefined, "Saved SoundCloud credentials")}
              >
                <Save size={14} />
                <span>Save</span>
              </button>
            </div>
          </form>

          {scError && (
            <div className="empty-capsule empty-capsule--flush">
              <div className="empty-capsule__title">SoundCloud sync error</div>
              <div className="empty-capsule__hint">{scError}</div>
            </div>
          )}

          {scLib && (
            <div className="view-stack">
              <div className="glass-raised profile-hero">
                <div className="profile-hero__identity">
                  <div className="avatar-squircle avatar-squircle--md">
                    <ArtworkImg
                      rawUrl={scLib.avatarUrl}
                      size="thumb"
                      alt={scLib.username}
                      fallback={<User size={22} />}
                    />
                  </div>
                  <div className="profile-hero__copy">
                    <div className="profile-hero__name">{scLib.username}</div>
                    <div className="profile-hero__sub">
                      {scLib.followers.toLocaleString()} followers · {scLib.likes.length} likes · {scLib.playlists.length} sets
                    </div>
                  </div>
                </div>

                <div className="pill-tabs" role="tablist" aria-label="SoundCloud library sections">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={scSubTab === "likes"}
                    className={`pill-tab ${scSubTab === "likes" ? "pill-tab--active" : ""}`}
                    onClick={() => setScSubTab("likes")}
                  >
                    Likes ({scLib.likes.length})
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={scSubTab === "tracks"}
                    className={`pill-tab ${scSubTab === "tracks" ? "pill-tab--active" : ""}`}
                    onClick={() => setScSubTab("tracks")}
                  >
                    Tracks ({scLib.tracks.length})
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={scSubTab === "sets"}
                    className={`pill-tab ${scSubTab === "sets" ? "pill-tab--active" : ""}`}
                    onClick={() => setScSubTab("sets")}
                  >
                    Playlists ({scLib.playlists.length})
                  </button>
                </div>
              </div>

              {scSubTab === "likes" && (
                <TrackList
                  tracks={scLib.likes}
                  currentTrackId={currentTrackId}
                  isPlaying={isPlaying}
                  favoriteIds={favoriteIds}
                  proxyBase={proxyBase}
                  onPlayTrack={onPlayTrack}
                  onAddToQueue={onAddToQueue}
                  onToggleFavorite={onToggleFavorite}
                  onAddToPlaylist={onAddToPlaylist}
                  emptyTitle="No public SoundCloud likes"
                />
              )}

              {scSubTab === "tracks" && (
                <TrackList
                  tracks={scLib.tracks}
                  currentTrackId={currentTrackId}
                  isPlaying={isPlaying}
                  favoriteIds={favoriteIds}
                  proxyBase={proxyBase}
                  onPlayTrack={onPlayTrack}
                  onAddToQueue={onAddToQueue}
                  onToggleFavorite={onToggleFavorite}
                  onAddToPlaylist={onAddToPlaylist}
                  emptyTitle="No SoundCloud uploads found"
                />
              )}

              {scSubTab === "sets" &&
                (scLib.playlists.length === 0 ? (
                  <div className="empty-capsule">
                    <div className="empty-capsule__title">No public SoundCloud playlists found</div>
                    <div className="empty-capsule__hint">
                      Add a SoundCloud OAuth token above to access private sets.
                    </div>
                  </div>
                ) : (
                  <div className="card-grid">
                    {scLib.playlists.map((pl, idx) => (
                      <div key={`${pl.name}-${idx}`} className="media-card">
                        <div
                          className="media-card__art"
                          onClick={() => pl.tracks.length && onPlayTrack(pl.tracks[0], 0, pl.tracks)}
                        >
                          <ArtworkImg rawUrl={pl.artworkUrl} size="card" alt={pl.name} fallback={<Radio size={32} />} />
                          <span className="media-card__play" aria-hidden="true">
                            <Play size={16} fill="currentColor" />
                          </span>
                        </div>
                        <div className="media-card__title">{pl.name}</div>
                        <div className="media-card__sub">
                          {pl.tracks.length} tracks · SoundCloud
                        </div>
                        <div className="media-card__actions">
                          <button
                            type="button"
                            className="pill-btn pill-btn--accent pill-btn--sm media-card__primary-btn"
                            disabled={pl.tracks.length === 0}
                            onClick={() => pl.tracks.length && onPlayTrack(pl.tracks[0], 0, pl.tracks)}
                          >
                            <Play size={12} fill="currentColor" />
                            <span>Play</span>
                          </button>
                          <button
                            type="button"
                            className="pill-btn pill-btn--sm"
                            onClick={() => onImportPlaylistObject(pl)}
                            title="Save to Cadence Playlists"
                            aria-label={`Save ${pl.name} to Playlists`}
                          >
                            <Download size={12} />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                ))}
            </div>
          )}
        </div>
      )}

      {/* SPOTIFY PANEL */}
      {activeTab === "spotify" && (
        <div className="view-stack">
          <form onSubmit={(e) => void handleImportSpotify(e)} className="glass-raised panel-card panel-card--stack">
            <div className="panel-card__head">
              <div>
                <div className="panel-card__title">Import from Spotify</div>
                <div className="panel-card__hint">
                  Paste any public playlist, album, or track URL — no Spotify login required
                </div>
              </div>
              <button
                type="button"
                className="pill-btn pill-btn--ghost pill-btn--sm"
                onClick={() => handleOpenAuth("spotify")}
              >
                <ExternalLink size={13} />
                <span>Open Spotify</span>
              </button>
            </div>

            <div className="pill-input-row">
              <input
                type="text"
                className="cadence-input cadence-input--grow"
                value={spotifyUrl}
                onChange={(e) => setSpotifyUrl(e.target.value)}
                placeholder="https://open.spotify.com/playlist/... or /album/..."
                aria-label="Spotify playlist or album URL"
              />
              <button
                type="submit"
                className="pill-btn pill-btn--accent"
                disabled={spotifyBusy || !spotifyUrl.trim()}
              >
                <Download size={14} />
                <span>{spotifyBusy ? "Importing…" : "Import"}</span>
              </button>
            </div>

            <div className="preset-pills-row">
              <button
                type="button"
                className="pill-btn pill-btn--sm"
                disabled={spotifyBusy}
                onClick={() => void handleQuickImportSpotify("https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M")}
              >
                Import Today&apos;s Top Hits
              </button>
              <button
                type="button"
                className="pill-btn pill-btn--sm"
                disabled={spotifyBusy}
                onClick={() => void handleQuickImportSpotify("https://open.spotify.com/album/4m2880jivSbbyEGAKfITCa")}
              >
                Import Daft Punk · Random Access Memories
              </button>
            </div>
          </form>

          <div className="glass-raised panel-card panel-card--stack">
            <div>
              <div className="panel-card__title">Optional Spotify Bearer Token</div>
              <div className="panel-card__hint">
                Unlock private playlists and collections longer than 100 tracks
              </div>
            </div>
            <div className="pill-input-row">
              <input
                type="password"
                className="cadence-input cadence-input--grow"
                value={draft.spotifyToken}
                onChange={(e) => setDraft({ ...draft, spotifyToken: e.target.value })}
                placeholder="Paste Spotify OAuth access token (stored locally)"
                aria-label="Spotify OAuth token"
              />
              <button
                type="button"
                className="pill-btn"
                onClick={() => saveDraft(undefined, "Saved Spotify token")}
              >
                <Save size={14} />
                <span>Save</span>
              </button>
              <button
                type="button"
                className="pill-btn pill-btn--accent"
                onClick={() => void handleLoadMySpotify()}
                disabled={spotifyBusy}
              >
                <RefreshCw size={14} className={spotifyBusy ? "spin-icon" : ""} />
                <span>Load Playlists</span>
              </button>
            </div>

            {spotifyPlaylists.length > 0 && (
              <div className="card-grid">
                {spotifyPlaylists.map((pl, idx) => (
                  <div key={`${pl.name}-${idx}`} className="media-card">
                    <div className="media-card__art">
                      <ArtworkImg rawUrl={pl.artworkUrl} size="card" alt={pl.name} fallback={<Radio size={30} />} />
                    </div>
                    <div className="media-card__title">{pl.name}</div>
                    <div className="media-card__sub">{pl.tracks.length} tracks</div>
                    <div className="media-card__actions">
                      <button
                        type="button"
                        className="pill-btn pill-btn--accent pill-btn--sm media-card__primary-btn"
                        onClick={() => onImportPlaylistObject(pl)}
                      >
                        Save to Playlists
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* YOUTUBE MUSIC PANEL */}
      {activeTab === "youtube" && (
        <div className="glass-raised panel-card panel-card--stack">
          <div className="panel-card__head">
            <div>
              <div className="panel-card__title">YouTube Music Session</div>
              <div className="panel-card__hint">
                Optional Cookie, PO Token, or Invidious endpoint for high-bitrate Opus and age-gated tracks
              </div>
            </div>
            <button
              type="button"
              className="pill-btn pill-btn--ghost pill-btn--sm"
              onClick={() => handleOpenAuth("youtube")}
            >
              <ExternalLink size={13} />
              <span>Open YouTube Music</span>
            </button>
          </div>

          <div className="settings-row">
            <div className="settings-row-copy">
              <div className="settings-row-label">Auto-Radio</div>
              <div className="settings-row-hint">
                Automatically queue related tracks when the queue finishes
              </div>
            </div>
            <CadenceSwitch
              size="sm"
              checked={draft.autoRadio}
              ariaLabel="Enable Auto-Radio"
              onChange={(checked) => {
                const next = { ...draft, autoRadio: checked };
                setDraft(next);
                void onUpdateAccounts(next).catch((err) =>
                  onToast(err instanceof Error ? err.message : "Failed to save source settings"),
                );
              }}
            />
          </div>

          <input
            type="password"
            className="cadence-input"
            value={draft.youtubeCookie}
            onChange={(e) => setDraft({ ...draft, youtubeCookie: e.target.value })}
            placeholder="Optional YouTube Cookie header"
            aria-label="YouTube Cookie header"
          />
          <input
            type="password"
            className="cadence-input"
            value={draft.youtubePoToken}
            onChange={(e) => setDraft({ ...draft, youtubePoToken: e.target.value })}
            placeholder="Optional YouTube PO Token (unlocks 160k adaptive Opus)"
            aria-label="YouTube PO Token"
          />
          <input
            type="text"
            className="cadence-input"
            value={draft.invidiousInstance}
            onChange={(e) => setDraft({ ...draft, invidiousInstance: e.target.value })}
            placeholder="Optional custom Invidious URL (e.g., https://invidious.example.com)"
            aria-label="Custom Invidious instance URL"
          />

          <div className="panel-card__footer">
            <button
              type="button"
              className="pill-btn pill-btn--accent"
              onClick={() => saveDraft(undefined, "Saved YouTube Music settings")}
            >
              <Save size={14} />
              <span>Save Settings</span>
            </button>
          </div>
        </div>
      )}

      {/* PRIORITY / AUDIUS / JAMENDO / LISTENBRAINZ PANEL */}
      {activeTab === "more" && (
        <div className="view-stack">
          <div className="glass-raised panel-card panel-card--stack">
            <div className="panel-card__title-line">
              <ShieldCheck size={16} className="accent-icon" aria-hidden="true" />
              <span className="panel-card__title">Playback Fallback Priority</span>
            </div>
            <div className="panel-card__hint">
              Cadence probes enabled providers top-to-bottom until a verified full-length stream responds.
            </div>
            <div className="cascade-list">
              {order.map((id, idx) => {
                const meta = ALL_CASCADE_PROVIDERS.find((p) => p.id === id);
                const enabled = !draft.disabledProviders.some(
                  (d) => d.toLowerCase() === id.toLowerCase(),
                );
                return (
                  <div
                    key={id}
                    className={`cascade-row ${enabled ? "" : "cascade-row--disabled"}`}
                  >
                    <div className="cascade-row__main">
                      <CadenceSwitch
                        size="sm"
                        checked={enabled}
                        onChange={() => toggleProvider(id)}
                        ariaLabel={`Enable ${meta?.label ?? providerLabel(id)}`}
                      />
                      <span className="mono-num cascade-row__rank">#{idx + 1}</span>
                      <div className="cascade-row__copy">
                        <div className="cascade-row__name">
                          {meta?.label ?? providerLabel(id)}
                        </div>
                        {meta?.hint && <div className="cascade-row__hint">{meta.hint}</div>}
                      </div>
                    </div>
                    <div className="cascade-row__actions">
                      <button
                        type="button"
                        className="icon-circle icon-circle--sm"
                        disabled={idx === 0}
                        onClick={() => moveProvider(idx, -1)}
                        aria-label={`Move ${id} up`}
                        title="Move up"
                      >
                        <ArrowUp size={13} />
                      </button>
                      <button
                        type="button"
                        className="icon-circle icon-circle--sm"
                        disabled={idx === order.length - 1}
                        onClick={() => moveProvider(idx, 1)}
                        aria-label={`Move ${id} down`}
                        title="Move down"
                      >
                        <ArrowDown size={13} />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <form onSubmit={(e) => void handleLinkAudius(e)} className="glass-raised panel-card panel-card--stack">
            <div className="panel-card__title">Audius Profile</div>
            <div className="pill-input-row">
              <input
                type="text"
                className="cadence-input cadence-input--grow"
                value={draft.audiusHandle}
                onChange={(e) => setDraft({ ...draft, audiusHandle: e.target.value })}
                placeholder="Audius @handle (e.g., deadmau5 or audius.co/handle)"
                aria-label="Audius handle"
              />
              <button
                type="submit"
                className="pill-btn pill-btn--accent"
                disabled={auLoading || !draft.audiusHandle.trim()}
              >
                <Link2 size={14} />
                <span>{auLoading ? "Loading…" : "Load Profile"}</span>
              </button>
            </div>
            {auError && <div className="inline-error-text">{auError}</div>}
            {auLib && (
              <div className="view-stack">
                <div className="panel-card__title">
                  {auLib.name} (@{auLib.handle}) · {auLib.tracks.length} tracks · {auLib.favorites.length} favorites
                </div>
                <TrackList
                  tracks={auLib.tracks.length ? auLib.tracks : auLib.favorites}
                  currentTrackId={currentTrackId}
                  isPlaying={isPlaying}
                  favoriteIds={favoriteIds}
                  proxyBase={proxyBase}
                  onPlayTrack={onPlayTrack}
                  onAddToQueue={onAddToQueue}
                  onToggleFavorite={onToggleFavorite}
                  onAddToPlaylist={onAddToPlaylist}
                />
              </div>
            )}
          </form>

          <div className="glass-raised panel-card panel-card--stack">
            <div className="panel-card__title">Jamendo &amp; ListenBrainz</div>
            <div className="pill-input-row">
              <input
                type="text"
                className="cadence-input cadence-input--grow"
                value={draft.jamendoClientId}
                onChange={(e) => setDraft({ ...draft, jamendoClientId: e.target.value })}
                placeholder="Free Jamendo API client_id"
                aria-label="Jamendo client ID"
              />
              <button
                type="button"
                className="pill-btn pill-btn--ghost"
                onClick={() => handleOpenAuth("jamendo")}
              >
                <ExternalLink size={14} />
                <span>Get Free Key</span>
              </button>
            </div>
            <div className="pill-input-row">
              <input
                type="text"
                className="cadence-input cadence-input--grow"
                value={draft.listenbrainzUser}
                onChange={(e) => setDraft({ ...draft, listenbrainzUser: e.target.value })}
                placeholder="ListenBrainz username (e.g., rob)"
                aria-label="ListenBrainz username"
              />
              <button
                type="button"
                className="pill-btn"
                onClick={() => {
                  saveDraft(undefined, "Saved Jamendo & ListenBrainz settings");
                  if (draft.listenbrainzUser.trim()) {
                    onQuickSearch(`listenbrainz:${draft.listenbrainzUser.trim()}`);
                  }
                }}
              >
                <Play size={14} />
                <span>Load Feed</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
});
