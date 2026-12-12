import { memo, RefObject, useEffect, useRef, useState } from "react";
import { Heart, ListPlus, Music, Play, Plus, Trash2 } from "lucide-react";
import { Track } from "../api/bridge";
import { ArtworkImg } from "./ArtworkImg";
import { formatClock, formatRelativeIso, providerLabel } from "../utils/format";

const VIRTUAL_THRESHOLD = 40;
const VIRTUAL_OVERSCAN = 8;

/**
 * Zero-dependency fixed-row-height virtual windowing bound to the nearest `.scroll-region`.
 * Activates only when `count > 40`, capping live DOM nodes at ~25 rows for 400+ track playlists.
 */
export function useVirtualWindow(
  containerRef: RefObject<HTMLDivElement | null>,
  count: number,
  defaultStride = 64,
): { start: number; end: number; padTop: number; padBottom: number } {
  const active = count > VIRTUAL_THRESHOLD;
  const strideRef = useRef(defaultStride);
  const [range, setRange] = useState<{ start: number; end: number; stride: number }>({
    start: 0,
    end: active ? Math.min(count, 28) : count,
    stride: defaultStride,
  });

  useEffect(() => {
    if (!active) {
      setRange((prev) =>
        prev.start === 0 && prev.end === count ? prev : { start: 0, end: count, stride: strideRef.current },
      );
      return;
    }
    const container = containerRef.current;
    if (!container) return;
    const scroller = (container.closest(".scroll-region") as HTMLElement | null) ?? container.parentElement;
    if (!scroller) return;

    let raf = 0;
    let strideMeasured = false;
    const measureAndUpdate = (remeasureStride = false) => {
      raf = 0;
      if (remeasureStride || !strideMeasured) {
        const sampleRow = container.querySelector(".track-row") as HTMLElement | null;
        if (sampleRow && sampleRow.offsetHeight >= 36) {
          strideRef.current = sampleRow.offsetHeight + 4; // row height + 4px flex gap
          strideMeasured = true;
        }
      }
      const stride = strideRef.current;
      const scrollerRect = scroller.getBoundingClientRect();
      const listRect = container.getBoundingClientRect();
      const visibleTop = Math.max(0, scrollerRect.top - listRect.top);
      const viewportH = scroller.clientHeight || 600;
      const maxStart = Math.max(0, count - 1);
      const start = Math.min(maxStart, Math.max(0, Math.floor(visibleTop / stride) - VIRTUAL_OVERSCAN));
      const end = Math.min(
        count,
        Math.max(start, Math.ceil((visibleTop + viewportH) / stride) + VIRTUAL_OVERSCAN),
      );
      setRange((prev) =>
        prev.start === start && prev.end === end && prev.stride === stride
          ? prev
          : { start, end, stride },
      );
    };

    const scheduleScroll = () => {
      if (raf === 0) raf = requestAnimationFrame(() => measureAndUpdate(false));
    };
    const scheduleResize = () => {
      strideMeasured = false;
      if (raf === 0) raf = requestAnimationFrame(() => measureAndUpdate(true));
    };

    measureAndUpdate(true);
    scroller.addEventListener("scroll", scheduleScroll, { passive: true });
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(scheduleResize) : null;
    ro?.observe(scroller);
    ro?.observe(container);
    return () => {
      scroller.removeEventListener("scroll", scheduleScroll);
      ro?.disconnect();
      if (raf !== 0) cancelAnimationFrame(raf);
    };
  }, [active, count, containerRef]);

  if (!active) {
    return { start: 0, end: count, padTop: 0, padBottom: 0 };
  }
  const start = Math.min(Math.max(0, range.start), Math.max(0, count - 1));
  const end = Math.min(Math.max(range.end, start), count);
  return {
    start,
    end,
    padTop: start * range.stride,
    padBottom: Math.max(0, (count - end) * range.stride),
  };
}

interface TrackRowProps {
  track: Track;
  idx: number;
  tracks: Track[];
  isCurrent: boolean;
  isPlaying: boolean;
  isFav: boolean;
  onPlayTrack: (track: Track, index: number, list: Track[]) => void;
  onAddToQueue: (track: Track) => void;
  onToggleFavorite: (track: Track) => void;
  onAddToPlaylist?: (track: Track) => void;
  onRemoveTrack?: (track: Track, index: number) => void;
}

const TrackRow = memo(function TrackRow({
  track,
  idx,
  tracks,
  isCurrent,
  isPlaying,
  isFav,
  onPlayTrack,
  onAddToQueue,
  onToggleFavorite,
  onAddToPlaylist,
  onRemoveTrack,
}: TrackRowProps) {
  const secondaryLine = [track.artist, track.playedAt ? formatRelativeIso(track.playedAt) : ""]
    .filter(Boolean)
    .join(" · ");

  return (
    <div
      role="listitem"
      tabIndex={0}
      className={`track-row ${isCurrent ? "track-row--active" : ""}`}
      onClick={() => onPlayTrack(track, idx, tracks)}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter") {
          e.preventDefault();
          e.stopPropagation();
          onPlayTrack(track, idx, tracks);
        }
      }}
    >
      <div className="track-index">
        {isCurrent && isPlaying ? (
          <span className="eq-bars" aria-label="Playing">
            <span />
            <span />
            <span />
          </span>
        ) : (
          <span>{String(idx + 1).padStart(2, "0")}</span>
        )}
      </div>

      <div className="track-art">
        <ArtworkImg rawUrl={track.artworkUrl} size="thumb" fallback={<Music size={18} />} />
      </div>

      <div className="track-primary">
        <div className="track-title">{track.title}</div>
        <div className="track-artist">{secondaryLine || "Unknown artist"}</div>
      </div>

      <div className="track-album">{track.album || (track.platform ? track.platform : "")}</div>

      <div className="track-row-right">
        <span className="provider-pill">{providerLabel(track.provider)}</span>
        <span className="mono-num" style={{ fontSize: 12, color: "var(--ink-muted)", minWidth: 40, textAlign: "right" }}>
          {track.durationMs > 0 ? formatClock(track.durationMs, true) : "—"}
        </span>
      </div>

      <div
        className="track-actions"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          className="icon-circle"
          onClick={() => onPlayTrack(track, idx, tracks)}
          aria-label={`Play ${track.title}`}
          title="Play now"
          style={{ width: 32, height: 32 }}
        >
          <Play size={14} />
        </button>
        <button
          type="button"
          className={`icon-circle ${isFav ? "icon-circle--active" : ""}`}
          onClick={() => onToggleFavorite(track)}
          aria-label={isFav ? `Remove ${track.title} from favorites` : `Favorite ${track.title}`}
          title={isFav ? "Remove favorite" : "Favorite"}
          style={{ width: 32, height: 32 }}
        >
          <Heart size={14} fill={isFav ? "currentColor" : "none"} />
        </button>
        <button
          type="button"
          className="icon-circle"
          onClick={() => onAddToQueue(track)}
          aria-label={`Queue ${track.title}`}
          title="Add to queue"
          style={{ width: 32, height: 32 }}
        >
          <ListPlus size={15} />
        </button>
        {onAddToPlaylist && (
          <button
            type="button"
            className="icon-circle"
            onClick={() => onAddToPlaylist(track)}
            aria-label={`Save ${track.title} to playlist`}
            title="Save to playlist"
            style={{ width: 32, height: 32 }}
          >
            <Plus size={15} />
          </button>
        )}
        {onRemoveTrack && (
          <button
            type="button"
            className="icon-circle"
            onClick={() => onRemoveTrack(track, idx)}
            aria-label={`Remove ${track.title} from playlist`}
            title="Remove from playlist"
            style={{ width: 32, height: 32 }}
          >
            <Trash2 size={14} />
          </button>
        )}
      </div>
    </div>
  );
});

interface TrackListProps {
  tracks: Track[];
  currentTrackId?: string;
  isPlaying?: boolean;
  favoriteIds: Set<string>;
  proxyBase: string;
  onPlayTrack: (track: Track, index: number, list: Track[]) => void;
  onAddToQueue: (track: Track) => void;
  onToggleFavorite: (track: Track) => void;
  onAddToPlaylist?: (track: Track) => void;
  onRemoveTrack?: (track: Track, index: number) => void;
  emptyTitle?: string;
  emptyHint?: string;
}

export const TrackList = memo(function TrackList({
  tracks,
  currentTrackId,
  isPlaying = false,
  favoriteIds,
  proxyBase: _proxyBase,
  onPlayTrack,
  onAddToQueue,
  onToggleFavorite,
  onAddToPlaylist,
  onRemoveTrack,
  emptyTitle = "No tracks loaded yet",
  emptyHint = "Search any artist, paste a YouTube playlist URL, or link your stats.fm handle.",
}: TrackListProps) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const { start, end, padTop, padBottom } = useVirtualWindow(listRef, tracks.length);

  if (tracks.length === 0) {
    return (
      <div className="empty-capsule">
        <div style={{ fontWeight: 700, fontSize: 16, marginBottom: 6 }}>{emptyTitle}</div>
        <div style={{ color: "var(--ink-muted)", fontSize: 13 }}>{emptyHint}</div>
      </div>
    );
  }

  const visible = start === 0 && end === tracks.length ? tracks : tracks.slice(start, end);

  return (
    <div
      ref={listRef}
      className="track-list"
      role="list"
      style={padTop > 0 || padBottom > 0 ? { paddingTop: padTop, paddingBottom: padBottom } : undefined}
    >
      {visible.map((track, offset) => {
        const idx = start + offset;
        const isCurrent = currentTrackId === track.id;
        return (
          <TrackRow
            key={`${track.id}-${idx}`}
            track={track}
            idx={idx}
            tracks={tracks}
            isCurrent={isCurrent}
            isPlaying={isCurrent && isPlaying}
            isFav={favoriteIds.has(track.id)}
            onPlayTrack={onPlayTrack}
            onAddToQueue={onAddToQueue}
            onToggleFavorite={onToggleFavorite}
            onAddToPlaylist={onAddToPlaylist}
            onRemoveTrack={onRemoveTrack}
          />
        );
      })}
    </div>
  );
});
