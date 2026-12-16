import { memo, RefObject, useEffect, useRef, useState } from "react";
import { Heart, ListPlus, Music, Play, Plus, Trash2 } from "lucide-react";
import { Track } from "../api/bridge";
import { ArtworkImg } from "./ArtworkImg";
import { formatClock, formatRelativeIso, providerLabel } from "../utils/format";

const VIRTUAL_THRESHOLD = 40;
const VIRTUAL_OVERSCAN = 8;

export function useVirtualWindow(
  containerRef: RefObject<HTMLDivElement | null>, count: number, defaultStride = 64,
): { start: number; end: number; padTop: number; padBottom: number } {
  const active = count > VIRTUAL_THRESHOLD;
  const strideRef = useRef(defaultStride);
  const [range, setRange] = useState({ start: 0, end: active ? Math.min(count, 28) : count, stride: defaultStride });

  useEffect(() => {
    if (!active) {
      setRange((p) => (p.start === 0 && p.end === count ? p : { start: 0, end: count, stride: strideRef.current }));
      return;
    }
    const container = containerRef.current;
    const scroller = (container?.closest(".scroll-region") as HTMLElement | null) ?? container?.parentElement;
    if (!container || !scroller) return;

    let raf = 0, measured = false;
    const update = (remeasure = false) => {
      raf = 0;
      if (remeasure || !measured) {
        const sample = container.querySelector(".track-row") as HTMLElement | null;
        if (sample && sample.offsetHeight >= 36) {
          const gap = parseFloat(getComputedStyle(container).rowGap) || 3;
          strideRef.current = sample.offsetHeight + gap;
          measured = true;
        }
      }
      const stride = strideRef.current;
      const top = Math.max(0, scroller.getBoundingClientRect().top - container.getBoundingClientRect().top);
      const start = Math.min(Math.max(0, count - 1), Math.max(0, Math.floor(top / stride) - VIRTUAL_OVERSCAN));
      const end = Math.min(count, Math.max(start, Math.ceil((top + (scroller.clientHeight || 600)) / stride) + VIRTUAL_OVERSCAN));
      setRange((p) => (p.start === start && p.end === end && p.stride === stride ? p : { start, end, stride }));
    };
    const onScroll = () => { if (!raf) raf = requestAnimationFrame(() => update(false)); };
    const onResize = () => { measured = false; if (!raf) raf = requestAnimationFrame(() => update(true)); };

    update(true);
    scroller.addEventListener("scroll", onScroll, { passive: true });
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(onResize) : null;
    ro?.observe(scroller);
    return () => { scroller.removeEventListener("scroll", onScroll); ro?.disconnect(); if (raf) cancelAnimationFrame(raf); };
  }, [active, count, containerRef]);

  if (!active) return { start: 0, end: count, padTop: 0, padBottom: 0 };
  const start = Math.min(Math.max(0, range.start), Math.max(0, count - 1));
  const end = Math.min(Math.max(range.end, start), count);
  return { start, end, padTop: start * range.stride, padBottom: Math.max(0, (count - end) * range.stride) };
}

interface TrackRowProps {
  track: Track; displayIdx: number; playIdx: number; tracks: Track[]; isCurrent: boolean; isPlaying: boolean; isFav: boolean;
  onPlayTrack: (track: Track, index: number, list: Track[]) => void;
  onAddToQueue: (track: Track) => void; onToggleFavorite: (track: Track) => void;
  onAddToPlaylist?: (track: Track) => void; onRemoveTrack?: (track: Track, index: number) => void;
}

const TrackRow = memo(function TrackRow({
  track, displayIdx, playIdx, tracks, isCurrent, isPlaying, isFav,
  onPlayTrack, onAddToQueue, onToggleFavorite, onAddToPlaylist, onRemoveTrack,
}: TrackRowProps) {
  const secondary = [track.artist, track.playedAt ? formatRelativeIso(track.playedAt) : ""].filter(Boolean).join(" · ");
  return (
    <div role="listitem" tabIndex={0} className={`track-row ${isCurrent ? "track-row--active" : ""}`}
      onClick={() => onPlayTrack(track, playIdx, tracks)}
      onKeyDown={(e) => { if (e.target === e.currentTarget && e.key === "Enter") { e.preventDefault(); e.stopPropagation(); onPlayTrack(track, playIdx, tracks); } }}>
      <div className="track-index">
        {isCurrent && isPlaying ? <span className="eq-bars" aria-label="Playing"><span /><span /><span /></span> : <span>{String(displayIdx + 1).padStart(2, "0")}</span>}
      </div>
      <div className="track-art">
        <ArtworkImg rawUrl={track.artworkUrl} size="thumb" fallback={<Music size={17} />} />
        <span className="track-art__play" aria-hidden="true"><Play size={14} fill="currentColor" /></span>
      </div>
      <div className="track-primary">
        <div className="track-title" title={track.title}>{track.title}</div>
        <div className="track-artist" title={secondary || undefined}>{secondary || "Unknown artist"}</div>
      </div>
      <div className="track-album" title={track.album || track.platform || undefined}>{track.album || track.platform || ""}</div>
      <div className="track-row-right">
        <span className="provider-pill">{providerLabel(track.provider)}</span>
        <span className="mono-num track-duration">{track.durationMs > 0 ? formatClock(track.durationMs, true) : "—"}</span>
      </div>
      <div className="track-actions" onClick={(e) => e.stopPropagation()}>
        <button type="button" className="icon-circle icon-circle--sm track-action-reveal" onClick={() => onAddToQueue(track)}
          aria-label={`Queue ${track.title}`} title="Add to queue"><ListPlus size={15} aria-hidden="true" /></button>
        {onAddToPlaylist && (
          <button type="button" className="icon-circle icon-circle--sm track-action-reveal" onClick={() => onAddToPlaylist(track)}
            aria-label={`Save ${track.title} to playlist`} title="Save to playlist"><Plus size={15} aria-hidden="true" /></button>
        )}
        {onRemoveTrack && (
          <button type="button" className="icon-circle icon-circle--sm track-action-reveal" onClick={() => onRemoveTrack(track, playIdx)}
            aria-label={`Remove ${track.title} from playlist`} title="Remove from playlist"><Trash2 size={14} aria-hidden="true" /></button>
        )}
        <button type="button" className={`icon-circle icon-circle--sm track-action-fav ${isFav ? "icon-circle--active track-action-fav--pinned" : ""}`}
          onClick={() => onToggleFavorite(track)} aria-label={isFav ? `Remove ${track.title} from favorites` : `Favorite ${track.title}`}
          title={isFav ? "Remove favorite" : "Favorite"}><Heart size={14} fill={isFav ? "currentColor" : "none"} aria-hidden="true" /></button>
      </div>
    </div>
  );
});

interface TrackListProps {
  tracks: Track[]; contextList?: Track[]; currentTrackId?: string; isPlaying?: boolean; favoriteIds: Set<string>; proxyBase?: string;
  onPlayTrack: (track: Track, index: number, list: Track[]) => void; onAddToQueue: (track: Track) => void;
  onToggleFavorite: (track: Track) => void; onAddToPlaylist?: (track: Track) => void;
  onRemoveTrack?: (track: Track, index: number) => void; emptyTitle?: string; emptyHint?: string;
}

export const TrackList = memo(function TrackList({
  tracks, contextList, currentTrackId, isPlaying = false, favoriteIds, onPlayTrack, onAddToQueue, onToggleFavorite,
  onAddToPlaylist, onRemoveTrack, emptyTitle = "No tracks loaded yet",
  emptyHint = "Search any artist, paste a playlist link, or connect stats.fm.",
}: TrackListProps) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const { start, end, padTop, padBottom } = useVirtualWindow(listRef, tracks.length);
  if (!tracks.length) {
    return <div className="empty-capsule"><div className="empty-capsule__title">{emptyTitle}</div><div className="empty-capsule__hint">{emptyHint}</div></div>;
  }
  const visible = start === 0 && end === tracks.length ? tracks : tracks.slice(start, end);
  const playbackList = contextList ?? tracks;
  return (
    <div ref={listRef} className="track-list" role="list"
      style={padTop || padBottom ? { paddingTop: padTop, paddingBottom: padBottom } : undefined}>
      {visible.map((track, off) => {
        const displayIdx = start + off, isCurrent = currentTrackId === track.id;
        const resolvedIdx = contextList && contextList !== tracks ? contextList.findIndex((t) => t.id === track.id) : displayIdx;
        const playIdx = resolvedIdx >= 0 ? resolvedIdx : displayIdx;
        return (
          <TrackRow key={`${track.id}-${displayIdx}`} track={track} displayIdx={displayIdx} playIdx={playIdx} tracks={playbackList} isCurrent={isCurrent}
            isPlaying={isCurrent && isPlaying} isFav={favoriteIds.has(track.id)} onPlayTrack={onPlayTrack}
            onAddToQueue={onAddToQueue} onToggleFavorite={onToggleFavorite} onAddToPlaylist={onAddToPlaylist}
            onRemoveTrack={onRemoveTrack} />
        );
      })}
    </div>
  );
});
