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
import { ArtworkImg } from "../components/ArtworkImg";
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
  { id: "youtube", label: "YouTube Music", hint: "Direct AAC streams + Auto-Radio" },
  { id: "soundcloud", label: "SoundCloud", hint: "Full HLS streaming + linked Likes & Sets" },
  { id: "jiosaavn", label: "JioSaavn", hint: "320 / 160 / 96 kbps AAC catalog" },
  { id: "audius", label: "Audius", hint: "320 kbps MP3 decentralized catalog" },
  { id: "jamendo", label: "Jamendo", hint: "Creative Commons MP3 (requires free Client ID)" },
  { id: "archive", label: "Archive.org", hint: "Open-access live concerts & recordings" },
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

  // SoundCloud live library
  const [scLib, setScLib] = useState<SoundCloudLibrary | null>(null);
  const [scLoading, setScLoading] = useState(false);
  const [scError, setScError] = useState<string | null>(null);
  const [scSubTab, setScSubTab] = useState<"likes" | "tracks" | "sets">("likes");

  // Audius live library
  const [auLib, setAuLib] = useState<AudiusLibrary | null>(null);
  const [auLoading, setAuLoading] = useState(false);
  const [auError, setAuError] = useState<string | null>(null);

  // Spotify quick link & user playlists
  const [spotifyUrl, setSpotifyUrl] = useState("");
  const [spotifyBusy, setSpotifyBusy] = useState(false);
  const [spotifyPlaylists, setSpotifyPlaylists] = useState<ImportedPlaylist[]>([]);

  // Provider Health Diagnostics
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

  const saveDraft = (override?: LinkedAccounts, message = "Saved source settings") => {
    const next = override ?? draft;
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
    if (!spotifyUrl.trim() || spotifyBusy) return;
    setSpotifyBusy(true);
    try {
      const ok = await onImportUrl(spotifyUrl.trim());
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
      onToast("Paste a Spotify access token first, or paste any public Spotify playlist URL above.");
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
    <div>
      <div className="view-header">
        <div>
          <h1 className="view-title">Sources & Linked Accounts</h1>
          <p className="view-subtitle">
            Link SoundCloud, Spotify, YouTube Music, Audius, Jamendo & ListenBrainz and control playback source fallback priority
          </p>
        </div>

        <button
          type="button"
          className="pill-btn pill-btn--accent"
          onClick={() => void runHealthCheck()}
          disabled={healthLoading}
        >
          <Activity size={15} />
          <span>{healthLoading ? "Checking Sources..." : "Test All Sources"}</span>
        </button>
      </div>

      {/* Live Health Grid */}
      {health.length > 0 && (
        <div
          className="swatch-grid"
          style={{ marginBottom: 20, gridTemplateColumns: "repeat(auto-fill, minmax(220px, 1fr))" }}
        >
          {health.map((item) => (
            <div key={item.id} className="glass-raised" style={{ padding: "12px 14px" }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <span style={{ fontWeight: 700, fontSize: 13.5 }}>{item.name}</span>
                <span
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 4,
                    fontSize: 11.5,
                    fontWeight: 700,
                    color: item.ok ? "var(--accent)" : "var(--danger)",
                  }}
                >
                  {item.ok ? <CheckCircle2 size={14} /> : <XCircle size={14} />}
                  <span className="mono-num">{item.latencyMs}ms</span>
                </span>
              </div>
              <div style={{ fontSize: 12, color: "var(--ink-muted)", marginTop: 4 }}>{item.detail}</div>
            </div>
          ))}
        </div>
      )}

      {/* Service Tabs */}
      <div style={{ marginBottom: 18 }}>
        <div className="pill-tabs" role="tablist">
          <button
            type="button"
            className={`pill-tab ${activeTab === "soundcloud" ? "pill-tab--active" : ""}`}
            onClick={() => setActiveTab("soundcloud")}
          >
            SoundCloud
          </button>
          <button
            type="button"
            className={`pill-tab ${activeTab === "spotify" ? "pill-tab--active" : ""}`}
            onClick={() => setActiveTab("spotify")}
          >
            Spotify
          </button>
          <button
            type="button"
            className={`pill-tab ${activeTab === "youtube" ? "pill-tab--active" : ""}`}
            onClick={() => setActiveTab("youtube")}
          >
            YouTube Music
          </button>
          <button
            type="button"
            className={`pill-tab ${activeTab === "more" ? "pill-tab--active" : ""}`}
            onClick={() => setActiveTab("more")}
          >
            Audius · Jamendo · Priority
          </button>
        </div>
      </div>

      {/* SOUNDCLOUD PANEL */}
      {activeTab === "soundcloud" && (
        <div>
          <form
            onSubmit={(e) => void handleLinkSoundCloud(e)}
            className="glass-raised"
            style={{ padding: 18, marginBottom: 18, display: "flex", flexDirection: "column", gap: 12 }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
              <div>
                <div style={{ fontWeight: 700, fontSize: 15 }}>Link SoundCloud Account</div>
                <div style={{ fontSize: 12.5, color: "var(--ink-muted)" }}>
                  Connect your SoundCloud username or profile URL to stream your Likes, Playlists & Uploads via full HLS playback
                </div>
              </div>
              <button
                type="button"
                className="pill-btn pill-btn--ghost"
                onClick={() => handleOpenAuth("soundcloud")}
              >
                <ExternalLink size={14} />
                <span>Sign in to SoundCloud</span>
              </button>
            </div>

            <div className="pill-input-row">
              <input
                type="text"
                className="pill-input"
                style={{ flex: 1 }}
                value={draft.soundcloudHandle}
                onChange={(e) => setDraft({ ...draft, soundcloudHandle: e.target.value })}
                placeholder="SoundCloud username or https://soundcloud.com/..."
              />
              <button
                type="submit"
                className="pill-btn pill-btn--accent"
                disabled={scLoading || !draft.soundcloudHandle.trim()}
              >
                <Link2 size={15} />
                <span>{scLoading ? "Loading..." : "Link & Sync"}</span>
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
                Try Monstercat
              </button>
            </div>

            <div className="pill-input-row">
              <input
                type="password"
                className="pill-input"
                style={{ flex: 1 }}
                value={draft.soundcloudToken}
                onChange={(e) => setDraft({ ...draft, soundcloudToken: e.target.value })}
                placeholder="Optional OAuth token (for private playlists / Go+ streams)"
              />
              <input
                type="text"
                className="pill-input"
                style={{ flex: 1 }}
                value={draft.soundcloudClientId}
                onChange={(e) => setDraft({ ...draft, soundcloudClientId: e.target.value })}
                placeholder="Optional custom SoundCloud client_id (auto-scraped by default)"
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
            <div className="empty-capsule" style={{ marginTop: 0 }}>
              <div style={{ fontWeight: 700, marginBottom: 4 }}>SoundCloud Sync Error</div>
              <div style={{ fontSize: 13, color: "var(--ink-muted)" }}>{scError}</div>
            </div>
          )}

          {scLib && (
            <div>
              <div
                className="glass-raised"
                style={{
                  padding: 16,
                  marginBottom: 16,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  flexWrap: "wrap",
                  gap: 14,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                  <div className="avatar-squircle" style={{ width: 52, height: 52, borderRadius: 16 }}>
                    <ArtworkImg
                      rawUrl={scLib.avatarUrl}
                      size="thumb"
                      alt={scLib.username}
                      fallback={<User size={24} />}
                    />
                  </div>
                  <div>
                    <div style={{ fontWeight: 800, fontSize: 18 }}>{scLib.username}</div>
                    <div style={{ fontSize: 12.5, color: "var(--ink-muted)" }}>
                      {scLib.followers.toLocaleString()} followers · {scLib.likes.length} likes · {scLib.playlists.length} sets
                    </div>
                  </div>
                </div>

                <div className="pill-tabs">
                  <button
                    type="button"
                    className={`pill-tab ${scSubTab === "likes" ? "pill-tab--active" : ""}`}
                    onClick={() => setScSubTab("likes")}
                  >
                    Likes ({scLib.likes.length})
                  </button>
                  <button
                    type="button"
                    className={`pill-tab ${scSubTab === "tracks" ? "pill-tab--active" : ""}`}
                    onClick={() => setScSubTab("tracks")}
                  >
                    Tracks ({scLib.tracks.length})
                  </button>
                  <button
                    type="button"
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
                    <div style={{ fontWeight: 700, fontSize: 16, marginBottom: 6 }}>
                      No public SoundCloud playlists found
                    </div>
                    <div style={{ color: "var(--ink-muted)", fontSize: 13 }}>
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
                        </div>
                        <div className="media-card__title">{pl.name}</div>
                        <div className="media-card__sub" style={{ marginBottom: 10 }}>
                          {pl.tracks.length} tracks · SoundCloud
                        </div>
                        <div style={{ display: "flex", gap: 6 }}>
                          <button
                            type="button"
                            className="pill-btn pill-btn--accent"
                            disabled={pl.tracks.length === 0}
                            style={{ flex: 1, minHeight: 30, padding: "5px 10px", fontSize: 12 }}
                            onClick={() => pl.tracks.length && onPlayTrack(pl.tracks[0], 0, pl.tracks)}
                          >
                            <Play size={12} fill="currentColor" />
                            <span>Play</span>
                          </button>
                          <button
                            type="button"
                            className="pill-btn"
                            style={{ minHeight: 30, padding: "5px 10px", fontSize: 12 }}
                            onClick={() => onImportPlaylistObject(pl)}
                            title="Save to Cadence Playlists"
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
        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          <form
            onSubmit={(e) => void handleImportSpotify(e)}
            className="glass-raised"
            style={{ padding: 18, display: "flex", flexDirection: "column", gap: 12 }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
              <div>
                <div style={{ fontWeight: 700, fontSize: 15 }}>Import Spotify Playlist, Album, or Track (No Login Needed)</div>
                <div style={{ fontSize: 12.5, color: "var(--ink-muted)" }}>
                  Paste any public Spotify URL — Cadence extracts every track and streams full audio automatically via YouTube Music, SoundCloud, JioSaavn & Audius
                </div>
              </div>
              <button
                type="button"
                className="pill-btn pill-btn--ghost"
                onClick={() => handleOpenAuth("spotify")}
              >
                <ExternalLink size={14} />
                <span>Open Spotify</span>
              </button>
            </div>

            <div className="pill-input-row">
              <input
                type="text"
                className="pill-input"
                style={{ flex: 1 }}
                value={spotifyUrl}
                onChange={(e) => setSpotifyUrl(e.target.value)}
                placeholder="https://open.spotify.com/playlist/... or /album/... or spotify:playlist:..."
              />
              <button
                type="submit"
                className="pill-btn pill-btn--accent"
                disabled={spotifyBusy || !spotifyUrl.trim()}
              >
                <Download size={15} />
                <span>{spotifyBusy ? "Importing..." : "Import to Playlists"}</span>
              </button>
            </div>

            <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
              <button
                type="button"
                className="pill-btn"
                style={{ minHeight: 30, padding: "5px 12px", fontSize: 12 }}
                disabled={spotifyBusy}
                onClick={() => void handleQuickImportSpotify("https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M")}
              >
                Import Today's Top Hits
              </button>
              <button
                type="button"
                className="pill-btn"
                style={{ minHeight: 30, padding: "5px 12px", fontSize: 12 }}
                disabled={spotifyBusy}
                onClick={() => void handleQuickImportSpotify("https://open.spotify.com/album/4m2880jivSbbyEGAKfITCa")}
              >
                Import Daft Punk · Random Access Memories
              </button>
            </div>
          </form>

          <div className="glass-raised" style={{ padding: 18, display: "flex", flexDirection: "column", gap: 12 }}>
            <div>
              <div style={{ fontWeight: 700, fontSize: 15 }}>Optional Spotify Bearer Token (Private & 100+ Track Playlists)</div>
              <div style={{ fontSize: 12.5, color: "var(--ink-muted)" }}>
                Unlock playlists longer than 100 tracks and import all your personal Spotify playlists in one click
              </div>
            </div>
            <div className="pill-input-row">
              <input
                type="password"
                className="pill-input"
                style={{ flex: 1 }}
                value={draft.spotifyToken}
                onChange={(e) => setDraft({ ...draft, spotifyToken: e.target.value })}
                placeholder="Paste Spotify OAuth access token (stored locally on this device)"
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
                <RefreshCw size={14} />
                <span>Load My Playlists</span>
              </button>
            </div>

            {spotifyPlaylists.length > 0 && (
              <div className="card-grid" style={{ marginTop: 8 }}>
                {spotifyPlaylists.map((pl, idx) => (
                  <div key={`${pl.name}-${idx}`} className="media-card">
                    <div className="media-card__art">
                      <ArtworkImg rawUrl={pl.artworkUrl} size="card" alt={pl.name} fallback={<Radio size={30} />} />
                    </div>
                    <div className="media-card__title">{pl.name}</div>
                    <div className="media-card__sub" style={{ marginBottom: 8 }}>
                      {pl.tracks.length} tracks
                    </div>
                    <button
                      type="button"
                      className="pill-btn pill-btn--accent"
                      style={{ width: "100%", minHeight: 30, padding: "5px 10px", fontSize: 12 }}
                      onClick={() => onImportPlaylistObject(pl)}
                    >
                      Save to Cadence
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* YOUTUBE MUSIC PANEL */}
      {activeTab === "youtube" && (
        <div className="glass-raised" style={{ padding: 18, display: "flex", flexDirection: "column", gap: 14 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
            <div>
              <div style={{ fontWeight: 700, fontSize: 15 }}>YouTube Music Engine & Optional Session Boost</div>
              <div style={{ fontSize: 12.5, color: "var(--ink-muted)" }}>
                Works out of the box with verified open-range AAC streams & Auto-Radio. Optionally add a Cookie, PO Token, or self-hosted Invidious instance for high-bitrate Opus & age-gated tracks.
              </div>
            </div>
            <button
              type="button"
              className="pill-btn pill-btn--ghost"
              onClick={() => handleOpenAuth("youtube")}
            >
              <ExternalLink size={14} />
              <span>Open YouTube Music</span>
            </button>
          </div>

          <label style={{ display: "flex", alignItems: "center", gap: 10, cursor: "pointer", fontSize: 13.5, fontWeight: 600 }}>
            <input
              type="checkbox"
              checked={draft.autoRadio}
              onChange={(e) => {
                const next = { ...draft, autoRadio: e.target.checked };
                setDraft(next);
                void onUpdateAccounts(next).catch((err) =>
                  onToast(err instanceof Error ? err.message : "Failed to save source settings"),
                );
              }}
              style={{ accentColor: "var(--accent)", width: 16, height: 16 }}
            />
            <span>Auto-Radio (automatically queue related YouTube Music Up Next songs when queue finishes)</span>
          </label>

          <input
            type="password"
            className="pill-input"
            value={draft.youtubeCookie}
            onChange={(e) => setDraft({ ...draft, youtubeCookie: e.target.value })}
            placeholder="Optional YouTube Cookie header (unlocks age-gated & personal sessions)"
          />
          <input
            type="password"
            className="pill-input"
            value={draft.youtubePoToken}
            onChange={(e) => setDraft({ ...draft, youtubePoToken: e.target.value })}
            placeholder="Optional YouTube PO Token (unlocks 160k adaptive Opus)"
          />
          <input
            type="text"
            className="pill-input"
            value={draft.invidiousInstance}
            onChange={(e) => setDraft({ ...draft, invidiousInstance: e.target.value })}
            placeholder="Optional custom Invidious URL (e.g. https://invidious.yourdomain.com)"
          />

          <div style={{ display: "flex", gap: 10 }}>
            <button
              type="button"
              className="pill-btn pill-btn--accent"
              onClick={() => saveDraft(undefined, "Saved YouTube Music settings")}
            >
              <Save size={14} />
              <span>Save YouTube Settings</span>
            </button>
          </div>
        </div>
      )}

      {/* AUDIUS / JAMENDO / LISTENBRAINZ / PRIORITY PANEL */}
      {activeTab === "more" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          {/* Provider Priority & Enable/Disable */}
          <div className="glass-raised" style={{ padding: 18 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 10 }}>
              <ShieldCheck size={17} style={{ color: "var(--accent)" }} />
              <div style={{ fontWeight: 700, fontSize: 15 }}>Playback Fallback Cascade Order</div>
            </div>
            <div style={{ fontSize: 12.5, color: "var(--ink-muted)", marginBottom: 14 }}>
              When you play a song from Spotify, stats.fm, Deezer, or Search, Cadence probes each enabled provider in this order until a verified full-length audio stream responds.
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {order.map((id, idx) => {
                const meta = ALL_CASCADE_PROVIDERS.find((p) => p.id === id);
                const enabled = !draft.disabledProviders.some(
                  (d) => d.toLowerCase() === id.toLowerCase(),
                );
                return (
                  <div
                    key={id}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 12,
                      padding: "10px 14px",
                      borderRadius: "var(--r-row)",
                      background: "var(--surface-interactive)",
                      opacity: enabled ? 1 : 0.55,
                    }}
                  >
                    <label style={{ display: "flex", alignItems: "center", gap: 10, cursor: "pointer", flex: 1 }}>
                      <input
                        type="checkbox"
                        checked={enabled}
                        onChange={() => toggleProvider(id)}
                        style={{ accentColor: "var(--accent)", width: 16, height: 16 }}
                      />
                      <span className="mono-num" style={{ fontSize: 12, color: "var(--ink-muted)", width: 20 }}>
                        #{idx + 1}
                      </span>
                      <div>
                        <div style={{ fontWeight: 700, fontSize: 13.5 }}>
                          {meta?.label ?? providerLabel(id)}
                        </div>
                        {meta?.hint && (
                          <div style={{ fontSize: 11.5, color: "var(--ink-muted)" }}>{meta.hint}</div>
                        )}
                      </div>
                    </label>
                    <div style={{ display: "flex", gap: 4 }}>
                      <button
                        type="button"
                        className="icon-circle"
                        disabled={idx === 0}
                        onClick={() => moveProvider(idx, -1)}
                        aria-label={`Move ${id} up`}
                        style={{ width: 30, height: 30 }}
                      >
                        <ArrowUp size={14} />
                      </button>
                      <button
                        type="button"
                        className="icon-circle"
                        disabled={idx === order.length - 1}
                        onClick={() => moveProvider(idx, 1)}
                        aria-label={`Move ${id} down`}
                        style={{ width: 30, height: 30 }}
                      >
                        <ArrowDown size={14} />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Audius Link */}
          <form
            onSubmit={(e) => void handleLinkAudius(e)}
            className="glass-raised"
            style={{ padding: 18, display: "flex", flexDirection: "column", gap: 12 }}
          >
            <div style={{ fontWeight: 700, fontSize: 15 }}>Link Audius Handle (320 kbps Decentralized Audio)</div>
            <div className="pill-input-row">
              <input
                type="text"
                className="pill-input"
                style={{ flex: 1 }}
                value={draft.audiusHandle}
                onChange={(e) => setDraft({ ...draft, audiusHandle: e.target.value })}
                placeholder="Audius @handle (e.g. deadmau5, skrillex, or audius.co/handle)"
              />
              <button
                type="submit"
                className="pill-btn pill-btn--accent"
                disabled={auLoading || !draft.audiusHandle.trim()}
              >
                <Link2 size={14} />
                <span>{auLoading ? "Loading..." : "Load Audius Profile"}</span>
              </button>
            </div>
            {auError && <div style={{ fontSize: 12.5, color: "var(--danger)" }}>{auError}</div>}
            {auLib && (
              <div style={{ marginTop: 8 }}>
                <div style={{ fontWeight: 700, marginBottom: 8 }}>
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

          {/* Jamendo + ListenBrainz */}
          <div className="glass-raised" style={{ padding: 18, display: "flex", flexDirection: "column", gap: 12 }}>
            <div style={{ fontWeight: 700, fontSize: 15 }}>Jamendo & ListenBrainz</div>
            <div className="pill-input-row">
              <input
                type="text"
                className="pill-input"
                style={{ flex: 1 }}
                value={draft.jamendoClientId}
                onChange={(e) => setDraft({ ...draft, jamendoClientId: e.target.value })}
                placeholder="Free Jamendo API client_id (600,000+ Creative Commons MP3s)"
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
                className="pill-input"
                style={{ flex: 1 }}
                value={draft.listenbrainzUser}
                onChange={(e) => setDraft({ ...draft, listenbrainzUser: e.target.value })}
                placeholder="ListenBrainz username (e.g. rob)"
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
                <span>Load ListenBrainz</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
});
