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
    if (handleInput.trim()) {
      onLinkAccount(handleInput.trim(), tokenInput.trim());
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
    <div>
      <div className="view-header">
        <div>
          <h1 className="view-title">stats.fm Account</h1>
          <p className="view-subtitle">
            Link your stats.fm username or profile URL to stream your Top Tracks, Recently Played & Artists
          </p>
        </div>

        {linkedHandle && (
          <div style={{ display: "flex", gap: 8 }}>
            <button type="button" className="pill-btn" onClick={onRefresh} disabled={loading}>
              <RefreshCw size={14} />
              <span>Sync Now</span>
            </button>
            <button type="button" className="pill-btn pill-btn--ghost" onClick={onUnlinkAccount}>
              Unlink
            </button>
          </div>
        )}
      </div>

      <form
        onSubmit={handleSubmit}
        className="glass-raised"
        style={{ padding: 16, marginBottom: 20 }}
      >
        <div className="pill-input-row">
          <input
            type="text"
            className="pill-input"
            style={{ flex: 1 }}
            value={handleInput}
            onChange={(e) => setHandleInput(e.target.value)}
            placeholder="stats.fm username, @handle, or https://stats.fm/user/..."
            aria-label="stats.fm username or profile link"
          />

          <button type="submit" className="pill-btn pill-btn--accent" disabled={loading || !handleInput.trim()}>
            <Link2 size={15} />
            <span>{linkedHandle ? "Update Link" : "Link stats.fm"}</span>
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
            title="Open stats.fm login window"
          >
            <ExternalLink size={14} />
            <span>stats.fm Sign-In</span>
          </button>
        </div>

        {showTokenBox && (
          <div style={{ marginTop: 12, display: "flex", flexDirection: "column", gap: 6 }}>
            <input
              type="password"
              className="pill-input"
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              placeholder="Optional Bearer token for private stats.fm profiles"
              aria-label="Optional private stats.fm bearer token"
            />
            <span style={{ fontSize: 12, color: "var(--ink-muted)" }}>
              Public profiles only need your handle. For private profiles, sign in to stats.fm or paste your session token here (encrypted on this device, and end-to-end encrypted if you sign in).
            </span>
          </div>
        )}
      </form>

      {error && (
        <div className="empty-capsule" style={{ marginTop: 0, marginBottom: 18 }}>
          <div style={{ fontWeight: 700, marginBottom: 6 }}>Could not load stats.fm profile</div>
          <div style={{ color: "var(--ink-muted)", fontSize: 13 }}>{error}</div>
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
          <div style={{ fontWeight: 700, fontSize: 16, marginBottom: 6 }}>
            Connect your stats.fm profile above
          </div>
          <div style={{ color: "var(--ink-muted)", fontSize: 13, marginBottom: 14 }}>
            Enter your username (or try a public handle like <span className="mono-num">sjoerd</span>) to sync your listening history and stream any track instantly.
          </div>
          <button
            type="button"
            className="pill-btn pill-btn--accent"
            onClick={() => {
              setHandleInput("sjoerd");
              onLinkAccount("sjoerd", "");
            }}
          >
            Try Public Profile (sjoerd)
          </button>
        </div>
      )}

      {dashboard && (
        <div>
          {/* Profile Hero Pill */}
          <div
            className="glass-raised"
            style={{
              padding: 18,
              marginBottom: 16,
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 16,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
              <div className="avatar-squircle" style={{ width: 64, height: 64, borderRadius: 18 }}>
                <ArtworkImg
                  rawUrl={dashboard.profile.image}
                  size="thumb"
                  alt={dashboard.profile.displayName}
                  fallback={<User size={28} />}
                />
              </div>

              <div>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <span style={{ fontSize: 20, fontWeight: 800, letterSpacing: "-0.02em" }}>
                    {dashboard.profile.displayName}
                  </span>
                  {dashboard.profile.isPlus && (
                    <span
                      className="provider-pill"
                      style={{ background: "var(--accent-soft)", color: "var(--accent)" }}
                    >
                      Plus
                    </span>
                  )}
                </div>
                <div style={{ fontSize: 13, color: "var(--ink-muted)", marginTop: 2 }}>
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
            <div
              className="glass-raised"
              style={{
                padding: "12px 16px",
                marginBottom: 16,
                display: "flex",
                alignItems: "center",
                gap: 10,
                background: "var(--accent-soft)",
              }}
            >
              <ShieldAlert size={18} style={{ color: "var(--accent)", flexShrink: 0 }} />
              <div style={{ fontSize: 13 }}>
                {dashboard.warnings.join(" · ")} — add a Private Token above if your profile restricts these feeds.
              </div>
            </div>
          )}

          {dashboard.currentlyPlaying && (
            <div
              className="glass-raised"
              style={{
                padding: "12px 16px",
                marginBottom: 16,
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 12,
              }}
            >
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 11, fontWeight: 700, color: "var(--accent)" }}>
                  Live on stats.fm right now
                </div>
                <div style={{ fontWeight: 700, fontSize: 15 }}>
                  {dashboard.currentlyPlaying.title} — {dashboard.currentlyPlaying.artist}
                </div>
              </div>
              <button
                type="button"
                className="pill-btn pill-btn--accent"
                onClick={() =>
                  onPlayTrack(dashboard.currentlyPlaying!, 0, [dashboard.currentlyPlaying!])
                }
              >
                <Play size={14} fill="currentColor" />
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

          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 12,
              marginBottom: 14,
            }}
          >
            <div className="pill-tabs">
              <button
                type="button"
                className={`pill-tab ${activeTab === "topTracks" ? "pill-tab--active" : ""}`}
                onClick={() => setActiveTab("topTracks")}
              >
                Top Tracks ({topTrackList.length})
              </button>
              <button
                type="button"
                className={`pill-tab ${activeTab === "recent" ? "pill-tab--active" : ""}`}
                onClick={() => setActiveTab("recent")}
              >
                Recently Played ({recentTrackList.length})
              </button>
              <button
                type="button"
                className={`pill-tab ${activeTab === "artists" ? "pill-tab--active" : ""}`}
                onClick={() => setActiveTab("artists")}
              >
                Top Artists ({dashboard.topArtists.length})
              </button>
              <button
                type="button"
                className={`pill-tab ${activeTab === "albums" ? "pill-tab--active" : ""}`}
                onClick={() => setActiveTab("albums")}
              >
                Top Albums ({dashboard.topAlbums.length})
              </button>
            </div>

            {activeTab === "topTracks" && topTrackList.length > 0 && (
              <button
                type="button"
                className="pill-btn pill-btn--accent"
                onClick={() => onPlayTrack(topTrackList[0], 0, topTrackList)}
              >
                <Play size={14} fill="currentColor" />
                <span>Play All Top Tracks</span>
              </button>
            )}
            {activeTab === "recent" && recentTrackList.length > 0 && (
              <button
                type="button"
                className="pill-btn pill-btn--accent"
                onClick={() => onPlayTrack(recentTrackList[0], 0, recentTrackList)}
              >
                <Play size={14} fill="currentColor" />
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
                <div style={{ fontWeight: 700, fontSize: 16, marginBottom: 6 }}>
                  No top artists visible for this window
                </div>
                <div style={{ color: "var(--ink-muted)", fontSize: 13 }}>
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
                <div style={{ fontWeight: 700, fontSize: 16, marginBottom: 6 }}>
                  No top albums visible for this window
                </div>
                <div style={{ color: "var(--ink-muted)", fontSize: 13 }}>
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
                    </div>
                    <div className="media-card__title">
                      #{alb.position} · {alb.name}
                    </div>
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
