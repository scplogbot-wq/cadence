import { Heart, ListPlus, Music, Play, Plus, Trash2 } from "lucide-react";
import { resolveArtworkUrl, Track } from "../api/bridge";
import { formatClock, formatRelativeIso, providerLabel } from "../utils/format";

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

export function TrackList({
  tracks,
  currentTrackId,
  isPlaying = false,
  favoriteIds,
  proxyBase,
  onPlayTrack,
  onAddToQueue,
  onToggleFavorite,
  onAddToPlaylist,
  onRemoveTrack,
  emptyTitle = "No tracks loaded yet",
  emptyHint = "Search any artist, paste a YouTube playlist URL, or link your stats.fm handle.",
}: TrackListProps) {
  if (tracks.length === 0) {
    return (
      <div className="empty-capsule">
        <div style={{ fontWeight: 700, fontSize: 16, marginBottom: 6 }}>{emptyTitle}</div>
        <div style={{ color: "var(--ink-muted)", fontSize: 13 }}>{emptyHint}</div>
      </div>
    );
  }

  return (
    <div className="track-list" role="list">
      {tracks.map((track, idx) => {
        const isCurrent = currentTrackId === track.id;
        const isFav = favoriteIds.has(track.id);
        const artSrc = resolveArtworkUrl(track.artworkUrl, proxyBase);
        const secondaryLine = [track.artist, track.playedAt ? formatRelativeIso(track.playedAt) : ""]
          .filter(Boolean)
          .join(" · ");

        return (
          <div
            key={`${track.id}-${idx}`}
            role="listitem"
            tabIndex={0}
            className={`track-row ${isCurrent ? "track-row--active" : ""}`}
            onClick={() => onPlayTrack(track, idx, tracks)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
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
              {artSrc ? (
                <img src={artSrc} alt="" loading="lazy" />
              ) : (
                <Music size={18} />
              )}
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
      })}
    </div>
  );
}
