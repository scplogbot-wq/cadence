import { memo, useMemo, useState } from "react";
import {
  Clock,
  CloudMoon,
  Disc3,
  Flame,
  Headphones,
  Moon,
  Play,
  Radio,
  RefreshCw,
  X,
  Zap,
} from "lucide-react";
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

const MOOD_CHIPS: Array<{
  label: string;
  query: string;
  provider?: ProviderKind | "all";
  icon: typeof Flame;
}> = [
  { label: "Energize", query: "upbeat electronic dance mix", icon: Zap },
  { label: "Focus & Lo-Fi", query: "lofi hip hop study beats", icon: Headphones },
  { label: "Chill", query: "chill synthwave ambient", icon: CloudMoon },
  { label: "Workout", query: "high energy phonk workout", icon: Flame },
  { label: "Late Night", query: "late night rnb soul", icon: Moon },
  { label: "Daft Punk", query: "Daft Punk", icon: Disc3 },
  { label: "Nujabes", query: "Nujabes", icon: Disc3 },
  { label: "Lo-Fi Radio", query: "lofi", provider: "radio", icon: Radio },
  { label: "Jazz Radio", query: "jazz", provider: "radio", icon: Radio },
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
    <div className="view-stack">
      <div className="view-header">
        <div className="view-header__copy">
          <h1 className="view-title">
            {showSearch ? `Results for "${searchQuery}"` : "Discover"}
          </h1>
          <p className="view-subtitle">
            {showSearch
              ? providerFilter === "all"
                ? "Matched tracks across connected sources"
                : `${providerLabel(providerFilter)} matches`
              : "Global charts, curated picks, and live radio"}
          </p>
        </div>

        <div className="view-header__actions">
          {showSearch && (
            <button type="button" className="pill-btn pill-btn--ghost pill-btn--sm" onClick={onClearSearch}>
              <X size={14} />
              <span>Clear</span>
            </button>
          )}
          {showSearch && searchResults.length > 0 && (
            <button
              type="button"
              className="pill-btn pill-btn--accent pill-btn--sm"
              onClick={() => onPlayTrack(searchResults[0], 0, searchResults)}
            >
              <Play size={14} fill="currentColor" />
              <span>Play Results</span>
            </button>
          )}
          <button
            type="button"
            className="pill-btn pill-btn--sm"
            onClick={onRefreshCharts}
            aria-label="Refresh Discover feeds"
          >
            <RefreshCw size={13} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {/* Quiet Single-Row Mood & Genre Rail */}
      <div className="mood-rail" aria-label="Quick mood and station picks">
        {MOOD_CHIPS.map((chip) => {
          const Icon = chip.icon;
          return (
            <button
              key={chip.label}
              type="button"
              className="mood-chip"
              onClick={() => onQuickSearch(chip.query, chip.provider)}
            >
              <Icon size={12} aria-hidden="true" />
              <span>{chip.label}</span>
            </button>
          );
        })}
      </div>

      {!showSearch && recentSearches.length > 0 && (
        <div className="recent-searches-row">
          <span className="recent-searches-label">Recent</span>
          {recentSearches.slice(0, 8).map((term) => (
            <button
              key={term}
              type="button"
              className="recent-chip"
              onClick={() => onQuickSearch(term)}
            >
              <Clock size={11} aria-hidden="true" />
              <span>{term}</span>
            </button>
          ))}
          {onClearRecentSearches && (
            <button
              type="button"
              className="recent-chip recent-chip--clear"
              onClick={onClearRecentSearches}
              aria-label="Clear recent searches"
            >
              <X size={11} aria-hidden="true" />
              <span>Clear</span>
            </button>
          )}
        </div>
      )}

      {showSearch && (
        <section className="view-section">
          <div className="section-heading">
            <span>
              {providerFilter === "all"
                ? "Matched Tracks"
                : `${providerLabel(providerFilter)} Results`}
            </span>
            <span className="section-heading__meta mono-num">
              {searchLoading
                ? searchResults.length > 0
                  ? `${searchResults.length} tracks · refining…`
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
              <div className="empty-capsule__title">Lookup hit a snag</div>
              <div className="empty-capsule__hint">{searchError}</div>
              <button
                type="button"
                className="pill-btn pill-btn--accent pill-btn--sm"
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
              emptyHint="Try switching the source filter to All Sources or pasting a playlist link."
            />
          )}
        </section>
      )}

      {/* Feed Source Switcher Bar */}
      <div className="toolbar-row">
        <div className="pill-tabs" role="tablist" aria-label="Discover feeds">
          <button
            type="button"
            role="tab"
            aria-selected={feedTab === "home"}
            className={`pill-tab ${feedTab === "home" ? "pill-tab--active" : ""}`}
            onClick={() => switchTab("home")}
          >
            Quick Picks &amp; Charts
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={feedTab === "charts"}
            className={`pill-tab ${feedTab === "charts" ? "pill-tab--active" : ""}`}
            onClick={() => switchTab("charts")}
          >
            Global Top 30 ({charts.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={feedTab === "audius"}
            className={`pill-tab ${feedTab === "audius" ? "pill-tab--active" : ""}`}
            onClick={() => switchTab("audius")}
          >
            Audius Trending{audiusTrending.length > 0 ? ` (${audiusTrending.length})` : ""}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={feedTab === "radio"}
            className={`pill-tab ${feedTab === "radio" ? "pill-tab--active" : ""}`}
            onClick={() => switchTab("radio")}
          >
            Live Radio{radioStations.length > 0 ? ` (${radioStations.length})` : ""}
          </button>
        </div>

        {feedTab === "home" && charts.length > 0 && (
          <button
            type="button"
            className="pill-btn pill-btn--sm"
            onClick={() => onPlayTrack(charts[0], 0, charts)}
          >
            <Play size={12} fill="currentColor" />
            <span>Play Top Charts</span>
          </button>
        )}
      </div>

      {/* TAB 1: HOME (Full-Width 4-Column Featured Strip + Quick Picks + Global Charts) */}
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
                <section className="view-section">
                  <div className="section-heading section-heading--flush">
                    <span>Trending Worldwide</span>
                    <span className="section-heading__meta">stats.fm</span>
                  </div>
                  <div className="featured-grid" role="list">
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
                          <span className="media-card__rank mono-num">#{idx + 1}</span>
                          <span className="media-card__play" aria-hidden="true">
                            <Play size={16} fill="currentColor" />
                          </span>
                        </div>
                        <div className="media-card__title">{track.title}</div>
                        <div className="media-card__sub">{track.artist}</div>
                      </div>
                    ))}
                  </div>
                </section>
              )}

              {homeShelves.map(({ shelf, preview }, sIdx) => (
                <section key={`${shelf.title}-${sIdx}`} className="view-section">
                  <div className="section-heading">
                    <span>{shelf.title}</span>
                    {shelf.tracks.length > 0 && (
                      <button
                        type="button"
                        className="pill-btn pill-btn--sm"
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

              <section className="view-section">
                <div className="section-heading">
                  <span>Global Top Tracks</span>
                  {charts.length > initialChartCap && (
                    <button
                      type="button"
                      className="pill-btn pill-btn--sm"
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
                  emptyHint="Check your connection or press Refresh above."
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
            emptyHint="Check your connection or press Refresh above."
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
            emptyHint="Press Refresh to load Audius trending tracks."
          />
        ))}

      {/* TAB 4: LIVE RADIO */}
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
            emptyHint="Search a genre with the Live Radio filter in the top bar."
          />
        ))}
    </div>
  );
});
