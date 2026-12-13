import { FormEvent, memo, useEffect, useMemo, useState } from "react";
import {
  Disc3,
  ExternalLink,
  KeyRound,
  Link2,
  Play,
  RefreshCw,
  ShieldAlert,
  User,
} from "lucide-react";
import {
  openStatsFmAuthWindow,
  StatsFmDashboard,
  Track,
} from "../api/bridge";
import { ArtworkImg } from "../components/ArtworkImg";
import { TrackList } from "../components/TrackList";
import { formatClock, formatHoursTotal } from "../utils/format";
import { sanitizeHandle, sanitizeHeaderToken } from "../utils/sanitize";

export type StatsRange = "today" | "weeks" | "months" | "lifetime";

interface StatsFmViewProps {
  linkedHandle: string;
  linkedToken: string;
  range: StatsRange;
  dashboard: StatsFmDashboard | null;
  loading: boolean;
  error: string | null;
  currentTrackId?: string;
  isPlaying: boolean;
  favoriteIds: Set<string>;
  proxyBase: string;
  onLinkAccount: (handle: string, token: string) => void;
  onUnlinkAccount: () => void;
  onRangeChange: (next: StatsRange) => void;
  onRefresh: () => void;
  onPlayTrack: (track: Track, index: number, list: Track[]) => void;
  onAddToQueue: (track: Track) => void;
  onToggleFavorite: (track: Track) => void;
  onAddToPlaylist: (track: Track) => void;
  onSearchArtistOrAlbum: (query: string) => void;
  onToast?: (msg: string) => void;
}

const RANGES: Array<{ id: StatsRange; label: string }> = [
  { id: "today", label: "Today" },
  { id: "weeks", label: "4 Weeks" },
  { id: "months", label: "6 Months" },
  { id: "lifetime", label: "Lifetime" },
];

export const StatsFmView = memo(function StatsFmView({
  linkedHandle,
  linkedToken,
  range,
  dashboard,
  loading,
  error,
  currentTrackId,
  isPlaying,
  favoriteIds,
  proxyBase,
  onLinkAccount,
  onUnlinkAccount,
  onRangeChange,
  onRefresh,
  onPlayTrack,
  onAddToQueue,
  onToggleFavorite,
  onAddToPlaylist,
  onSearchArtistOrAlbum,
  onToast,
}: StatsFmViewProps) {
  const [handleInput, setHandleInput] = useState(linkedHandle);
  const [tokenInput, setTokenInput] = useState(linkedToken);
  const [showTokenBox, setShowTokenBox] = useState(Boolean(linkedToken));
  const [activeTab, setActiveTab] = useState<"topTracks" | "recent" | "artists" | "albums">(
    "topTracks",
  );

  useEffect(() => {
    setHandleInput(linkedHandle);
  }, [linkedHandle]);

  useEffect(() => {
    setTokenInput(linkedToken);
    if (linkedToken) setShowTokenBox(true);
  }, [linkedToken]);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const cleanHandle = sanitizeHandle(handleInput, 100);
    if (cleanHandle) {
      onLinkAccount(cleanHandle, sanitizeHeaderToken(tokenInput, 4096));
    }
  };

  const topTrackList = useMemo<Track[]>(
    () => (dashboard ? dashboard.topTracks.map((t) => t.track) : []),
    [dashboard],
  );
  const recentTrackList = useMemo<Track[]>(
    () => (dashboard ? dashboard.recent.map((r) => r.track) : []),
    [dashboard],
  );

  return (
    <div className="view-stack">
      <div className="view-header">
        <div className="view-header__copy">
          <h1 className="view-title">stats.fm</h1>
          <p className="view-subtitle">
            Listening history, top charts, and live scrobble
          </p>
        </div>

        {linkedHandle && (
          <div className="view-header__actions">
            <button type="button" className="pill-btn pill-btn--sm" onClick={onRefresh} disabled={loading}>
              <RefreshCw size={13} className={loading ? "spin-icon" : ""} />
              <span>Sync Now</span>
            </button>
            <button type="button" className="pill-btn pill-btn--ghost pill-btn--sm" onClick={onUnlinkAccount}>
              Unlink
            </button>
          </div>
        )}
      </div>

      <form onSubmit={handleSubmit} className="glass-raised panel-card panel-card--stack">
        <div className="pill-input-row">
          <input
            type="text"
            className="cadence-input cadence-input--grow"
            value={handleInput}
            onChange={(e) => setHandleInput(e.target.value)}
            placeholder="stats.fm username, @handle, or profile URL"
            aria-label="stats.fm username or profile link"
          />

          <button type="submit" className="pill-btn pill-btn--accent" disabled={loading || !handleInput.trim()}>
            <Link2 size={14} />
            <span>{linkedHandle ? "Update Link" : "Link Handle"}</span>
          </button>

          <button
            type="button"
            className="pill-btn"
            onClick={() => setShowTokenBox((v) => !v)}
          >
            <KeyRound size={14} />
            <span>{showTokenBox ? "Hide Token" : "Private Token"}</span>
          </button>

          <button
            type="button"
            className="pill-btn pill-btn--ghost"
            onClick={() => {
              void openStatsFmAuthWindow().catch((err) => {
                onToast?.(err instanceof Error ? err.message : String(err));
              });
            }}
            title="Open stats.fm sign-in window"
          >
            <ExternalLink size={14} />
            <span>Sign In</span>
          </button>
        </div>

        {showTokenBox && (
          <div className="field-stack">
            <input
              type="password"
              className="cadence-input"
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              placeholder="Optional Bearer token for private stats.fm profiles"
              aria-label="Optional private stats.fm bearer token"
            />
            <span className="field-hint">
              Public profiles need only a handle. Session tokens stay encrypted on this device.
            </span>
          </div>
        )}
      </form>

      {error && (
        <div className="empty-capsule empty-capsule--flush">
          <div className="empty-capsule__title">Could not load stats.fm profile</div>
          <div className="empty-capsule__hint">{error}</div>
        </div>
      )}

      {loading && !dashboard && (
        <div className="track-list">
          {Array.from({ length: 6 }).map((_, i) => (
            <div key={i} className="skeleton-row" />
          ))}
        </div>
      )}

      {!loading && !dashboard && !error && (
        <div className="empty-capsule">
          <div className="empty-capsule__title">Connect your stats.fm profile</div>
          <div className="empty-capsule__hint">
            Enter your handle above — or preview a public profile like <span className="mono-num">sjoerd</span>.
          </div>
          <button
            type="button"
            className="pill-btn pill-btn--accent"
            onClick={() => {
              setHandleInput("sjoerd");
              onLinkAccount("sjoerd", "");
            }}
          >
            Preview Public Profile (sjoerd)
          </button>
        </div>
      )}

      {dashboard && (
        <div className="view-stack">
          <div className="glass-raised profile-hero">
            <div className="profile-hero__identity">
              <div className="avatar-squircle avatar-squircle--lg">
                <ArtworkImg
                  rawUrl={dashboard.profile.image}
                  size="thumb"
                  alt={dashboard.profile.displayName}
                  fallback={<User size={26} />}
                />
              </div>

              <div className="profile-hero__copy">
                <div className="profile-hero__name-row">
                  <span className="profile-hero__name">{dashboard.profile.displayName}</span>
                  {dashboard.profile.isPlus && (
                    <span className="provider-pill provider-pill--accent">Plus</span>
                  )}
                </div>
                <div className="profile-hero__sub">
                  @{dashboard.profile.customId}
                  {dashboard.profile.bio ? ` · ${dashboard.profile.bio}` : ""}
                </div>
              </div>
            </div>

            <div className="pill-tabs" role="tablist" aria-label="Time range">
              {RANGES.map((r) => (
                <button
                  key={r.id}
                  type="button"
                  role="tab"
                  aria-selected={range === r.id}
                  className={`pill-tab ${range === r.id ? "pill-tab--active" : ""}`}
                  onClick={() => onRangeChange(r.id)}
                >
                  {r.label}
                </button>
              ))}
            </div>
          </div>

          {dashboard.warnings.length > 0 && (
            <div className="status-banner status-banner--warn" role="status">
              <ShieldAlert size={16} className="status-banner__icon" aria-hidden="true" />
              <div className="status-banner__text">
                {dashboard.warnings.join(" · ")} — add a Private Token above if your profile restricts these feeds.
              </div>
            </div>
          )}

          {dashboard.currentlyPlaying && (
            <div className="glass-raised live-scrobble-card">
              <div className="live-scrobble-card__copy">
                <div className="live-scrobble-card__label">Live on stats.fm</div>
                <div className="live-scrobble-card__track">
                  {dashboard.currentlyPlaying.title} — {dashboard.currentlyPlaying.artist}
                </div>
              </div>
              <button
                type="button"
                className="pill-btn pill-btn--accent pill-btn--sm"
                onClick={() =>
                  onPlayTrack(dashboard.currentlyPlaying!, 0, [dashboard.currentlyPlaying!])
                }
              >
                <Play size={13} fill="currentColor" />
                <span>Play Now</span>
              </button>
            </div>
          )}

          <div className="stats-summary-row">
            <div className="stat-capsule">
              <div className="stat-capsule__value mono-num">
                {dashboard.summary.privacyRestricted
                  ? "Private"
                  : dashboard.summary.count.toLocaleString()}
              </div>
              <div className="stat-capsule__label">
                Streams ({RANGES.find((r) => r.id === range)?.label ?? range})
              </div>
            </div>
            <div className="stat-capsule">
              <div className="stat-capsule__value mono-num">
                {dashboard.summary.privacyRestricted
                  ? "—"
                  : formatHoursTotal(dashboard.summary.durationMs)}
              </div>
              <div className="stat-capsule__label">Listening Time</div>
            </div>
            <div className="stat-capsule">
              <div className="stat-capsule__value mono-num">
                {dashboard.summary.avgTrackMs > 0
                  ? formatClock(dashboard.summary.avgTrackMs, true)
                  : "—"}
              </div>
              <div className="stat-capsule__label">Average Track Length</div>
            </div>
          </div>

          <div className="toolbar-row">
            <div className="pill-tabs" role="tablist" aria-label="stats.fm feeds">
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "topTracks"}
                className={`pill-tab ${activeTab === "topTracks" ? "pill-tab--active" : ""}`}
                onClick={() => setActiveTab("topTracks")}
              >
                Top Tracks ({topTrackList.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "recent"}
                className={`pill-tab ${activeTab === "recent" ? "pill-tab--active" : ""}`}
                onClick={() => setActiveTab("recent")}
              >
                Recently Played ({recentTrackList.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "artists"}
                className={`pill-tab ${activeTab === "artists" ? "pill-tab--active" : ""}`}
                onClick={() => setActiveTab("artists")}
              >
                Top Artists ({dashboard.topArtists.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "albums"}
                className={`pill-tab ${activeTab === "albums" ? "pill-tab--active" : ""}`}
                onClick={() => setActiveTab("albums")}
              >
                Top Albums ({dashboard.topAlbums.length})
              </button>
            </div>

            {activeTab === "topTracks" && topTrackList.length > 0 && (
              <button
                type="button"
                className="pill-btn pill-btn--accent pill-btn--sm"
                onClick={() => onPlayTrack(topTrackList[0], 0, topTrackList)}
              >
                <Play size={13} fill="currentColor" />
                <span>Play Top Tracks</span>
              </button>
            )}
            {activeTab === "recent" && recentTrackList.length > 0 && (
              <button
                type="button"
                className="pill-btn pill-btn--accent pill-btn--sm"
                onClick={() => onPlayTrack(recentTrackList[0], 0, recentTrackList)}
              >
                <Play size={13} fill="currentColor" />
                <span>Play Recent</span>
              </button>
            )}
          </div>

          {activeTab === "topTracks" && (
            <TrackList
              tracks={topTrackList}
              currentTrackId={currentTrackId}
              isPlaying={isPlaying}
              favoriteIds={favoriteIds}
              proxyBase={proxyBase}
              onPlayTrack={onPlayTrack}
              onAddToQueue={onAddToQueue}
              onToggleFavorite={onToggleFavorite}
              onAddToPlaylist={onAddToPlaylist}
              emptyTitle="No top tracks visible for this window"
              emptyHint="Try switching to Lifetime or adding a private stats.fm token."
            />
          )}

          {activeTab === "recent" && (
            <TrackList
              tracks={recentTrackList}
              currentTrackId={currentTrackId}
              isPlaying={isPlaying}
              favoriteIds={favoriteIds}
              proxyBase={proxyBase}
              onPlayTrack={onPlayTrack}
              onAddToQueue={onAddToQueue}
              onToggleFavorite={onToggleFavorite}
              onAddToPlaylist={onAddToPlaylist}
              emptyTitle="No recent streams visible"
              emptyHint="Your stats.fm privacy settings may hide recent streams from public view."
            />
          )}

          {activeTab === "artists" &&
            (dashboard.topArtists.length === 0 ? (
              <div className="empty-capsule">
                <div className="empty-capsule__title">No top artists visible for this window</div>
                <div className="empty-capsule__hint">
                  Try switching to Lifetime or adding a private stats.fm token.
                </div>
              </div>
            ) : (
              <div className="card-grid">
                {dashboard.topArtists.map((art) => (
                  <div
                    key={`${art.position}-${art.name}`}
                    role="button"
                    tabIndex={0}
                    className="media-card"
                    onClick={() => onSearchArtistOrAlbum(art.name)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        e.stopPropagation();
                        onSearchArtistOrAlbum(art.name);
                      }
                    }}
                  >
                    <div className="media-card__art media-card__art--round">
                      <ArtworkImg rawUrl={art.image} size="card" alt={art.name} fallback={<User size={34} />} />
                    </div>
                    <div className="media-card__title">
                      #{art.position} · {art.name}
                    </div>
                    <div className="media-card__sub">
                      {art.streams} streams · {formatHoursTotal(art.playedMs)}
                    </div>
                  </div>
                ))}
              </div>
            ))}

          {activeTab === "albums" &&
            (dashboard.topAlbums.length === 0 ? (
              <div className="empty-capsule">
                <div className="empty-capsule__title">No top albums visible for this window</div>
                <div className="empty-capsule__hint">
                  Try switching to Lifetime or adding a private stats.fm token.
                </div>
              </div>
            ) : (
              <div className="card-grid">
                {dashboard.topAlbums.map((alb) => (
                  <div
                    key={`${alb.position}-${alb.name}`}
                    role="button"
                    tabIndex={0}
                    className="media-card"
                    onClick={() => onSearchArtistOrAlbum(`${alb.name} ${alb.artist}`.trim())}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        e.stopPropagation();
                        onSearchArtistOrAlbum(`${alb.name} ${alb.artist}`.trim());
                      }
                    }}
                  >
                    <div className="media-card__art">
                      <ArtworkImg rawUrl={alb.image} size="card" alt={alb.name} fallback={<Disc3 size={34} />} />
                      <span className="media-card__rank mono-num">#{alb.position}</span>
                    </div>
                    <div className="media-card__title">{alb.name}</div>
                    <div className="media-card__sub">
                      {alb.artist} · {alb.streams} streams
                    </div>
                  </div>
                ))}
              </div>
            ))}
        </div>
      )}
    </div>
  );
});
