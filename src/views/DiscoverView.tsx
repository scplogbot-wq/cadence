import { memo, useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Clock, CloudMoon, Disc3, Flame, Headphones, Moon, Play, Radio, RefreshCw, X, Zap } from "lucide-react";
import { FeedShelf, ProviderKind, Track } from "../api/bridge";
import { ArtworkImg } from "../components/ArtworkImg";
import { TrackList } from "../components/TrackList";
import { prefersReducedMotion } from "../motion/spring";
import { providerLabel } from "../utils/format";

export type DiscoverFeedTab = "home" | "charts" | "audius" | "radio";

interface DiscoverViewProps {
  searchQuery: string; searchResults: Track[]; searchLoading: boolean; searchError: string | null;
  charts: Track[]; chartsLoading: boolean; ytShelves: FeedShelf[]; audiusTrending: Track[];
  audiusLoading?: boolean; radioStations: Track[]; radioLoading?: boolean;
  providerFilter: ProviderKind | "all"; currentTrackId?: string; isPlaying: boolean;
  favoriteIds: Set<string>; proxyBase?: string; recentSearches?: string[];
  onClearRecentSearches?: () => void; feedTab?: DiscoverFeedTab; onSelectFeedTab?: (tab: DiscoverFeedTab) => void;
  onQuickSearch: (query: string, provider?: ProviderKind | "all") => void; onClearSearch: () => void;
  onPlayTrack: (track: Track, index: number, list: Track[]) => void; onAddToQueue: (track: Track) => void;
  onToggleFavorite: (track: Track) => void; onAddToPlaylist: (track: Track) => void; onRefreshCharts: () => void;
}

const MOOD_CHIPS: Array<{ label: string; query: string; provider?: ProviderKind | "all"; icon: typeof Flame }> = [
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

const SkeletonRows = ({ n = 6 }: { n?: number }) => (
  <div className="track-list">{Array.from({ length: n }, (_, i) => <div key={i} className="skeleton-row" />)}</div>
);

export const DiscoverView = memo(function DiscoverView({
  searchQuery, searchResults, searchLoading, searchError, charts, chartsLoading, ytShelves,
  audiusTrending, audiusLoading = false, radioStations, radioLoading = false, providerFilter,
  currentTrackId, isPlaying, favoriteIds, recentSearches = [], onClearRecentSearches,
  feedTab: controlledTab, onSelectFeedTab, onQuickSearch, onClearSearch, onPlayTrack,
  onAddToQueue, onToggleFavorite, onAddToPlaylist, onRefreshCharts,
}: DiscoverViewProps) {
  const [localTab, setLocalTab] = useState<DiscoverFeedTab>("home");
  const feedTab = controlledTab ?? localTab;
  const [showAllCharts, setShowAllCharts] = useState(false);
  const moodRailRef = useRef<HTMLDivElement | null>(null);
  const [moodScroll, setMoodScroll] = useState({ left: false, right: false });

  useEffect(() => {
    const el = moodRailRef.current;
    if (!el) return;
    const sync = () => {
      const left = el.scrollLeft > 2;
      const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
      setMoodScroll((p) => (p.left === left && p.right === right ? p : { left, right }));
    };
    sync();
    el.addEventListener("scroll", sync, { passive: true });
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(sync) : null;
    ro?.observe(el);
    return () => { el.removeEventListener("scroll", sync); ro?.disconnect(); };
  }, []);

  const scrollMood = (dir: -1 | 1) => {
    moodRailRef.current?.scrollBy({ left: dir * 220, behavior: prefersReducedMotion() ? "auto" : "smooth" });
  };
  const moodFadeCls = moodScroll.left && moodScroll.right ? "mood-rail--fade-both"
    : moodScroll.right ? "mood-rail--fade-right"
    : moodScroll.left ? "mood-rail--fade-left" : "";
  const showSearch = searchQuery.trim().length > 0 || searchResults.length > 0 || searchLoading;
  const homeCharts = useMemo(() => (showAllCharts ? charts : charts.slice(0, 12)), [charts, showAllCharts]);
  const homeShelves = useMemo(() => ytShelves.map((shelf) => ({ shelf, preview: shelf.tracks.slice(0, 6) })), [ytShelves]);
  const switchTab = (next: DiscoverFeedTab) => { if (controlledTab === undefined) setLocalTab(next); onSelectFeedTab?.(next); };
  const anyRefreshing = chartsLoading || audiusLoading || radioLoading;
  const listProps = { currentTrackId, isPlaying, favoriteIds, onPlayTrack, onAddToQueue, onToggleFavorite, onAddToPlaylist };

  const tabs: Array<[DiscoverFeedTab, string]> = [
    ["home", "Quick Picks & Charts"],
    ["charts", `Global Top 30 (${charts.length})`],
    ["audius", `Audius Trending${audiusTrending.length ? ` (${audiusTrending.length})` : ""}`],
    ["radio", `Live Radio${radioStations.length ? ` (${radioStations.length})` : ""}`],
  ];
  const feedSpec: Record<Exclude<DiscoverFeedTab, "home">, { tracks: Track[]; loading: boolean; title: string; hint: string }> = {
    charts: { tracks: charts, loading: chartsLoading, title: "Global charts unavailable", hint: "Check your connection or press Refresh above." },
    audius: { tracks: audiusTrending, loading: audiusLoading, title: "Audius trending unavailable", hint: "Press Refresh to load Audius trending tracks." },
    radio: { tracks: radioStations, loading: radioLoading, title: "No radio stations loaded", hint: "Search a genre with the Live Radio filter in the top bar." },
  };

  return (
    <div className="view-stack">
      <div className="view-header">
        <div className="view-header__copy">
          <h1 className="view-title">{showSearch ? `Results for "${searchQuery}"` : "Discover"}</h1>
          <p className="view-subtitle">
            {showSearch ? (providerFilter === "all" ? "Matched tracks across connected sources" : `${providerLabel(providerFilter)} matches`)
              : "Global charts, curated picks, and live radio"}
          </p>
        </div>
        <div className="view-header__actions">
          {showSearch && <button type="button" className="pill-btn pill-btn--ghost pill-btn--sm" onClick={onClearSearch}><X size={14} /><span>Clear</span></button>}
          {showSearch && searchResults.length > 0 && (
            <button type="button" className="pill-btn pill-btn--accent pill-btn--sm" onClick={() => onPlayTrack(searchResults[0], 0, searchResults)}>
              <Play size={14} fill="currentColor" /><span>Play Results</span>
            </button>
          )}
          <button type="button" className="pill-btn pill-btn--sm" onClick={onRefreshCharts} disabled={anyRefreshing} aria-label="Refresh Discover feeds"><RefreshCw size={13} className={anyRefreshing ? "spin-icon" : ""} /><span>Refresh</span></button>
        </div>
      </div>

      <div className="mood-rail-wrap">
        {moodScroll.left && (
          <button type="button" className="mood-rail__btn mood-rail__btn--left" onClick={() => scrollMood(-1)} aria-label="Scroll mood picks left">
            <ChevronLeft size={14} aria-hidden="true" />
          </button>
        )}
        <div ref={moodRailRef} className={`mood-rail ${moodFadeCls}`} aria-label="Quick mood and station picks"
          onWheel={(e) => {
            const el = moodRailRef.current;
            if (!el || el.scrollWidth <= el.clientWidth || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
            el.scrollLeft += e.deltaY;
          }}>
          {MOOD_CHIPS.map(({ label, query, provider, icon: Icon }) => (
            <button key={label} type="button" className="mood-chip" onClick={() => onQuickSearch(query, provider)}>
              <Icon size={12} aria-hidden="true" /><span>{label}</span>
            </button>
          ))}
        </div>
        {moodScroll.right && (
          <button type="button" className="mood-rail__btn mood-rail__btn--right" onClick={() => scrollMood(1)} aria-label="Scroll mood picks right">
            <ChevronRight size={14} aria-hidden="true" />
          </button>
        )}
      </div>

      {!showSearch && recentSearches.length > 0 && (
        <div className="recent-searches-row">
          <span className="recent-searches-label">Recent</span>
          {recentSearches.slice(0, 8).map((term) => (
            <button key={term} type="button" className="recent-chip" onClick={() => onQuickSearch(term)}><Clock size={11} aria-hidden="true" /><span>{term}</span></button>
          ))}
          {onClearRecentSearches && (
            <button type="button" className="recent-chip recent-chip--clear" onClick={onClearRecentSearches} aria-label="Clear recent searches"><X size={11} aria-hidden="true" /><span>Clear</span></button>
          )}
        </div>
      )}

      {showSearch && (
        <section className="view-section">
          <div className="section-heading">
            <span>{providerFilter === "all" ? "Matched Tracks" : `${providerLabel(providerFilter)} Results`}</span>
            <span className="section-heading__meta mono-num">
              {searchLoading ? (searchResults.length ? `${searchResults.length} tracks · refining…` : "Searching…") : `${searchResults.length} tracks`}
            </span>
          </div>
          {searchLoading && !searchResults.length ? <SkeletonRows n={5} /> : searchError && !searchResults.length ? (
            <div className="empty-capsule">
              <div className="empty-capsule__title">Lookup hit a snag</div>
              <div className="empty-capsule__hint">{searchError}</div>
              <button type="button" className="pill-btn pill-btn--accent pill-btn--sm" onClick={() => onQuickSearch(searchQuery, providerFilter)}>Retry Search</button>
            </div>
          ) : (
            <TrackList tracks={searchResults} {...listProps} emptyTitle="No matching tracks found"
              emptyHint="Try switching the source filter to All Sources or pasting a playlist link." />
          )}
        </section>
      )}

      <div className="toolbar-row">
        <div className="pill-tabs" role="tablist" aria-label="Discover feeds">
          {tabs.map(([id, label]) => (
            <button key={id} type="button" role="tab" aria-selected={feedTab === id}
              className={`pill-tab ${feedTab === id ? "pill-tab--active" : ""}`} onClick={() => switchTab(id)}>{label}</button>
          ))}
        </div>
        {feedTab === "home" && charts.length > 0 && (
          <button type="button" className="pill-btn pill-btn--sm" onClick={() => onPlayTrack(charts[0], 0, charts)}>
            <Play size={12} fill="currentColor" /><span>Play Top Charts</span>
          </button>
        )}
      </div>

      {feedTab === "home" ? (
        <>
          {chartsLoading && charts.length === 0 && ytShelves.length === 0 ? <SkeletonRows /> : (
            <>
              {charts.length > 0 && (
                <section className="view-section">
                  <div className="section-heading section-heading--flush"><span>Trending Worldwide</span><span className="section-heading__meta">stats.fm</span></div>
                  <div className="featured-grid" role="list">
                    {charts.slice(0, 4).map((track, idx) => (
                      <div key={`${track.id}-featured-${idx}`} role="listitem" tabIndex={0} className="media-card"
                        onClick={() => onPlayTrack(track, idx, charts)}
                        onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); onPlayTrack(track, idx, charts); } }}>
                        <div className="media-card__art">
                          <ArtworkImg rawUrl={track.artworkUrl} size="card" eager fallback={<Disc3 size={34} />} />
                          <span className="media-card__rank mono-num">#{idx + 1}</span>
                          <span className="media-card__play" aria-hidden="true"><Play size={16} fill="currentColor" /></span>
                        </div>
                        <div className="media-card__title" title={track.title}>{track.title}</div>
                        <div className="media-card__sub" title={track.artist}>{track.artist}</div>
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
                      <button type="button" className="pill-btn pill-btn--sm" onClick={() => onPlayTrack(shelf.tracks[0], 0, shelf.tracks)}>
                        <Play size={12} fill="currentColor" /><span>Play Mix</span>
                      </button>
                    )}
                  </div>
                  <TrackList tracks={preview} contextList={shelf.tracks} {...listProps} />
                </section>
              ))}
              <section className="view-section">
                <div className="section-heading">
                  <span>Global Top Tracks</span>
                  {charts.length > 12 && (
                    <button type="button" className="pill-btn pill-btn--sm" onClick={() => setShowAllCharts((v) => !v)}>
                      <span>{showAllCharts ? "Show Top 12" : `Show All ${charts.length}`}</span>
                    </button>
                  )}
                </div>
                <TrackList tracks={homeCharts} contextList={charts} {...listProps} emptyTitle="Global charts unavailable" emptyHint="Check your connection or press Refresh above." />
              </section>
            </>
          )}
        </>
      ) : (() => {
        const spec = feedSpec[feedTab];
        return spec.loading && !spec.tracks.length ? <SkeletonRows /> : (
          <TrackList tracks={spec.tracks} {...listProps} emptyTitle={spec.title} emptyHint={spec.hint} />
        );
      })()}
    </div>
  );
});
