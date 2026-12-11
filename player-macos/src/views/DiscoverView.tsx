import { memo, useMemo, useState } from "react";
import { Clock, Disc3, Play, Radio, RefreshCw, Sparkles, X } from "lucide-react";
import { FeedShelf, ProviderKind, Track } from "../api/bridge";
import { ArtworkImg } from "../components/ArtworkImg";
import { TrackList } from "../components/TrackList";
import { providerLabel } from "../utils/format";

export type DiscoverFeedTab = "home" | "charts" | "audius" | "radio";

interface DiscoverViewProps {
  searchQuery: string;
  searchResults: Track[];
  searchLoading: boolean;
  searchError: string | null;
  charts: Track[];
  chartsLoading: boolean;
  ytShelves: FeedShelf[];
  audiusTrending: Track[];
  audiusLoading?: boolean;
  radioStations: Track[];
  radioLoading?: boolean;
  providerFilter: ProviderKind | "all";
  currentTrackId?: string;
  isPlaying: boolean;
  favoriteIds: Set<string>;
  proxyBase: string;
  recentSearches?: string[];
  onClearRecentSearches?: () => void;
  feedTab?: DiscoverFeedTab;
  onSelectFeedTab?: (tab: DiscoverFeedTab) => void;
  onQuickSearch: (query: string, provider?: ProviderKind | "all") => void;
  onClearSearch: () => void;
  onPlayTrack: (track: Track, index: number, list: Track[]) => void;
  onAddToQueue: (track: Track) => void;
  onToggleFavorite: (track: Track) => void;
  onAddToPlaylist: (track: Track) => void;
  onRefreshCharts: () => void;
}

const MOOD_PILLS: Array<{ label: string; query: string; provider?: ProviderKind | "all" }> = [
  { label: "Energize", query: "upbeat electronic dance mix" },
  { label: "Focus & Lo-Fi", query: "lofi hip hop study beats" },
  { label: "Chill", query: "chill synthwave ambient" },
  { label: "Workout", query: "high energy phonk workout" },
  { label: "Late Night", query: "late night rnb soul" },
  { label: "Daft Punk", query: "Daft Punk" },
  { label: "Nujabes", query: "Nujabes" },
  { label: "Lo-Fi Radio", query: "lofi", provider: "radio" },
  { label: "Jazz Radio", query: "jazz", provider: "radio" },
];

export const DiscoverView = memo(function DiscoverView({
  searchQuery,
  searchResults,
  searchLoading,
  searchError,
  charts,
  chartsLoading,
  ytShelves,
  audiusTrending,
  audiusLoading = false,
  radioStations,
  radioLoading = false,
  providerFilter,
  currentTrackId,
  isPlaying,
  favoriteIds,
  proxyBase,
  recentSearches = [],
  onClearRecentSearches,
  feedTab: controlledFeedTab,
  onSelectFeedTab,
  onQuickSearch,
  onClearSearch,
  onPlayTrack,
  onAddToQueue,
  onToggleFavorite,
  onAddToPlaylist,
  onRefreshCharts,
}: DiscoverViewProps) {
  const [uncontrolledFeedTab, setUncontrolledFeedTab] = useState<DiscoverFeedTab>("home");
  const feedTab = controlledFeedTab ?? uncontrolledFeedTab;
  const [showAllHomeCharts, setShowAllHomeCharts] = useState(false);
  const showSearch = searchQuery.trim().length > 0 || searchResults.length > 0 || searchLoading;

  const initialChartCap = 12;
  const homeCharts = useMemo(
    () => (showAllHomeCharts ? charts : charts.slice(0, initialChartCap)),
    [charts, showAllHomeCharts],
  );
  const homeShelves = useMemo(
    () => ytShelves.map((shelf) => ({ shelf, preview: shelf.tracks.slice(0, 6) })),
    [ytShelves],
  );

  const switchTab = (next: DiscoverFeedTab) => {
    if (controlledFeedTab === undefined) setUncontrolledFeedTab(next);
    onSelectFeedTab?.(next);
  };

  return (
    <div>
      <div className="view-header">
        <div>
          <h1 className="view-title">
            {showSearch ? `Results for "${searchQuery}"` : "Discover Music"}
          </h1>
          <p className="view-subtitle">
            Stream seamlessly across YouTube Music, SoundCloud HLS, JioSaavn, Audius, Deezer, Jamendo, Archive & Live Radio
          </p>
        </div>

        <div style={{ display: "flex", gap: 8 }}>
          {showSearch && (
            <button type="button" className="pill-btn pill-btn--ghost" onClick={onClearSearch}>
              <X size={14} />
              <span>Clear Search</span>
            </button>
          )}
          {showSearch && searchResults.length > 0 && (
            <button
              type="button"
              className="pill-btn pill-btn--accent"
              onClick={() => onPlayTrack(searchResults[0], 0, searchResults)}
            >
              <Play size={15} fill="currentColor" />
              <span>Play Results</span>
            </button>
          )}
          <button type="button" className="pill-btn" onClick={onRefreshCharts}>
            <RefreshCw size={14} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {/* YouTube Music Style Mood & Genre Pills */}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: !showSearch && recentSearches.length > 0 ? 10 : 18 }}>
        {MOOD_PILLS.map((pill) => (
          <button
            key={pill.label}
            type="button"
            className="pill-btn"
            style={{ padding: "6px 13px", minHeight: 30, fontSize: 12 }}
            onClick={() => onQuickSearch(pill.query, pill.provider)}
          >
            {pill.provider === "radio" ? <Radio size={12} /> : <Sparkles size={12} />}
            <span>{pill.label}</span>
          </button>
        ))}
      </div>

      {!showSearch && recentSearches.length > 0 && (
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6, marginBottom: 18 }}>
          <span style={{ fontSize: 11.5, color: "var(--ink-muted)", fontWeight: 600, marginRight: 2 }}>
            Recent
          </span>
          {recentSearches.slice(0, 8).map((term) => (
            <button
              key={term}
              type="button"
              className="pill-btn pill-btn--ghost"
              style={{ padding: "4px 10px", minHeight: 26, fontSize: 11.5 }}
              onClick={() => onQuickSearch(term)}
            >
              <Clock size={11} />
              <span>{term}</span>
            </button>
          ))}
          {onClearRecentSearches && (
            <button
              type="button"
              className="pill-btn pill-btn--ghost"
              style={{ padding: "4px 8px", minHeight: 26, fontSize: 11, color: "var(--ink-muted)" }}
              onClick={onClearRecentSearches}
              aria-label="Clear recent searches"
            >
              <X size={11} />
              <span>Clear</span>
            </button>
          )}
        </div>
      )}

      {showSearch && (
        <section style={{ marginBottom: 28 }}>
          <div className="section-heading">
            <span>
              {providerFilter === "all"
                ? "Matched Tracks Across Providers"
                : `${providerLabel(providerFilter)} Results`}
            </span>
            <span style={{ fontSize: 12, color: "var(--ink-muted)", fontWeight: 500 }}>
              {searchLoading
                ? searchResults.length > 0
                  ? `${searchResults.length} tracks · refining sources…`
                  : "Searching…"
                : `${searchResults.length} tracks`}
            </span>
          </div>

          {searchLoading && searchResults.length === 0 ? (
            <div className="track-list">
              {Array.from({ length: 5 }).map((_, i) => (
                <div key={i} className="skeleton-row" />
              ))}
            </div>
          ) : searchError && searchResults.length === 0 ? (
            <div className="empty-capsule">
              <div style={{ fontWeight: 700, marginBottom: 6 }}>Lookup hit a snag</div>
              <div style={{ color: "var(--ink-muted)", fontSize: 13, marginBottom: 14 }}>
                {searchError}
              </div>
              <button
                type="button"
                className="pill-btn pill-btn--accent"
                onClick={() => onQuickSearch(searchQuery)}
              >
                Retry Search
              </button>
            </div>
          ) : (
            <TrackList
              tracks={searchResults}
              currentTrackId={currentTrackId}
              isPlaying={isPlaying}
              favoriteIds={favoriteIds}
              proxyBase={proxyBase}
              onPlayTrack={onPlayTrack}
              onAddToQueue={onAddToQueue}
              onToggleFavorite={onToggleFavorite}
              onAddToPlaylist={onAddToPlaylist}
              emptyTitle="No matching tracks found"
              emptyHint="Try switching the provider filter to All or pasting a Spotify / YouTube / SoundCloud URL."
            />
          )}
        </section>
      )}

      {/* Feed Source Switcher Tabs */}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 10, marginBottom: 14 }}>
        <div className="pill-tabs" role="tablist" aria-label="Discover feeds">
          <button
            type="button"
            className={`pill-tab ${feedTab === "home" ? "pill-tab--active" : ""}`}
            onClick={() => switchTab("home")}
          >
            Quick Picks & Charts
          </button>
          <button
            type="button"
            className={`pill-tab ${feedTab === "charts" ? "pill-tab--active" : ""}`}
            onClick={() => switchTab("charts")}
          >
            Global Top 30 ({charts.length})
          </button>
          <button
            type="button"
            className={`pill-tab ${feedTab === "audius" ? "pill-tab--active" : ""}`}
            onClick={() => switchTab("audius")}
          >
            Audius Trending{audiusTrending.length > 0 ? ` (${audiusTrending.length})` : ""}
          </button>
          <button
            type="button"
            className={`pill-tab ${feedTab === "radio" ? "pill-tab--active" : ""}`}
            onClick={() => switchTab("radio")}
          >
            24/7 Live Radio{radioStations.length > 0 ? ` (${radioStations.length})` : ""}
          </button>
        </div>

        {feedTab === "home" && charts.length > 0 && (
          <button
            type="button"
            className="pill-btn"
            style={{ padding: "5px 12px", minHeight: 30, fontSize: 12 }}
            onClick={() => onPlayTrack(charts[0], 0, charts)}
          >
            <Play size={13} fill="currentColor" />
            <span>Play Top Charts</span>
          </button>
        )}
      </div>

      {/* TAB 1: HOME (Charts Cards + YouTube Music Quick Picks Shelves) */}
      {feedTab === "home" && (
        <div>
          {chartsLoading ? (
            <div className="track-list">
              {Array.from({ length: 6 }).map((_, i) => (
                <div key={i} className="skeleton-row" />
              ))}
            </div>
          ) : (
            <>
              {charts.length > 0 && (
                <section style={{ marginBottom: 24 }}>
                  <div className="section-heading" style={{ marginTop: 4 }}>
                    <span>Trending Worldwide (stats.fm)</span>
                  </div>
                  <div className="card-grid" role="list" style={{ marginBottom: 16 }}>
                    {charts.slice(0, 4).map((track, idx) => (
                      <div
                        key={`${track.id}-featured-${idx}`}
                        role="listitem"
                        tabIndex={0}
                        className="media-card"
                        onClick={() => onPlayTrack(track, idx, charts)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            e.stopPropagation();
                            onPlayTrack(track, idx, charts);
                          }
                        }}
                      >
                        <div className="media-card__art">
                          <ArtworkImg rawUrl={track.artworkUrl} size="card" eager fallback={<Disc3 size={34} />} />
                        </div>
                        <div className="media-card__title">{track.title}</div>
                        <div className="media-card__sub">
                          #{idx + 1} · {track.artist}
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              )}

              {homeShelves.map(({ shelf, preview }, sIdx) => (
                <section key={`${shelf.title}-${sIdx}`} style={{ marginBottom: 24 }}>
                  <div className="section-heading">
                    <span>{shelf.title}</span>
                    {shelf.tracks.length > 0 && (
                      <button
                        type="button"
                        className="pill-btn"
                        style={{ padding: "4px 11px", minHeight: 28, fontSize: 12 }}
                        onClick={() => onPlayTrack(shelf.tracks[0], 0, shelf.tracks)}
                      >
                        <Play size={12} fill="currentColor" />
                        <span>Play Mix</span>
                      </button>
                    )}
                  </div>
                  <TrackList
                    tracks={preview}
                    currentTrackId={currentTrackId}
                    isPlaying={isPlaying}
                    favoriteIds={favoriteIds}
                    proxyBase={proxyBase}
                    onPlayTrack={onPlayTrack}
                    onAddToQueue={onAddToQueue}
                    onToggleFavorite={onToggleFavorite}
                    onAddToPlaylist={onAddToPlaylist}
                  />
                </section>
              ))}

              <section>
                <div className="section-heading">
                  <span>Global stats.fm Top Tracks</span>
                  {charts.length > initialChartCap && (
                    <button
                      type="button"
                      className="pill-btn"
                      style={{ padding: "4px 11px", minHeight: 28, fontSize: 12 }}
                      onClick={() => setShowAllHomeCharts((v) => !v)}
                    >
                      <span>{showAllHomeCharts ? `Show Top ${initialChartCap}` : `Show All ${charts.length}`}</span>
                    </button>
                  )}
                </div>
                <TrackList
                  tracks={homeCharts}
                  currentTrackId={currentTrackId}
                  isPlaying={isPlaying}
                  favoriteIds={favoriteIds}
                  proxyBase={proxyBase}
                  onPlayTrack={onPlayTrack}
                  onAddToQueue={onAddToQueue}
                  onToggleFavorite={onToggleFavorite}
                  onAddToPlaylist={onAddToPlaylist}
                  emptyTitle="Global charts unavailable"
                  emptyHint="Check your connection or click Refresh above."
                />
              </section>
            </>
          )}
        </div>
      )}

      {/* TAB 2: GLOBAL TOP 30 */}
      {feedTab === "charts" &&
        (chartsLoading && charts.length === 0 ? (
          <div className="track-list">
            {Array.from({ length: 6 }).map((_, i) => (
              <div key={i} className="skeleton-row" />
            ))}
          </div>
        ) : (
          <TrackList
            tracks={charts}
            currentTrackId={currentTrackId}
            isPlaying={isPlaying}
            favoriteIds={favoriteIds}
            proxyBase={proxyBase}
            onPlayTrack={onPlayTrack}
            onAddToQueue={onAddToQueue}
            onToggleFavorite={onToggleFavorite}
            onAddToPlaylist={onAddToPlaylist}
            emptyTitle="Global charts unavailable"
            emptyHint="Check your connection or click Refresh above."
          />
        ))}

      {/* TAB 3: AUDIUS TRENDING */}
      {feedTab === "audius" &&
        (audiusLoading && audiusTrending.length === 0 ? (
          <div className="track-list">
            {Array.from({ length: 6 }).map((_, i) => (
              <div key={i} className="skeleton-row" />
            ))}
          </div>
        ) : (
          <TrackList
            tracks={audiusTrending}
            currentTrackId={currentTrackId}
            isPlaying={isPlaying}
            favoriteIds={favoriteIds}
            proxyBase={proxyBase}
            onPlayTrack={onPlayTrack}
            onAddToQueue={onAddToQueue}
            onToggleFavorite={onToggleFavorite}
            onAddToPlaylist={onAddToPlaylist}
            emptyTitle="Audius trending unavailable"
            emptyHint="Click Refresh to fetch 320 kbps Audius trending tracks."
          />
        ))}

      {/* TAB 4: 24/7 LIVE RADIO */}
      {feedTab === "radio" &&
        (radioLoading && radioStations.length === 0 ? (
          <div className="track-list">
            {Array.from({ length: 6 }).map((_, i) => (
              <div key={i} className="skeleton-row" />
            ))}
          </div>
        ) : (
          <TrackList
            tracks={radioStations}
            currentTrackId={currentTrackId}
            isPlaying={isPlaying}
            favoriteIds={favoriteIds}
            proxyBase={proxyBase}
            onPlayTrack={onPlayTrack}
            onAddToQueue={onAddToQueue}
            onToggleFavorite={onToggleFavorite}
            onAddToPlaylist={onAddToPlaylist}
            emptyTitle="No radio stations loaded"
            emptyHint="Try searching a genre with the Live Radio filter in the top bar."
          />
        ))}
    </div>
  );
});
