import { useRef, useState } from "react";
import {
  Heart,
  ListOrdered,
  Maximize2,
  Music,
  Pause,
  Play,
  Radio,
  Repeat,
  Repeat1,
  Shuffle,
  SkipBack,
  SkipForward,
  Sliders,
  Volume2,
  VolumeX,
} from "lucide-react";
import { resolveArtworkUrl, Track } from "../api/bridge";
import { formatClock, providerLabel } from "../utils/format";

interface TransportDockProps {
  currentTrack: Track | null;
  activeQualityLabel: string;
  playing: boolean;
  buffering: boolean;
  currentTime: number;
  duration: number;
  volume: number;
  muted: boolean;
  shuffle: boolean;
  repeat: "off" | "all" | "one";
  isFavorite: boolean;
  proxyBase: string;
  onTogglePlay: () => void;
  onNext: () => void;
  onPrev: () => void;
  onSeek: (seconds: number) => void;
  onVolumeChange: (val: number) => void;
  onToggleMute: () => void;
  onToggleShuffle: () => void;
  onCycleRepeat: () => void;
  onToggleFavorite: () => void;
  onOpenSources: () => void;
  onOpenStage: () => void;
  onOpenEq: () => void;
  onOpenQueue: () => void;
}

export function TransportDock({
  currentTrack,
  activeQualityLabel,
  playing,
  buffering,
  currentTime,
  duration,
  volume,
  muted,
  shuffle,
  repeat,
  isFavorite,
  proxyBase,
  onTogglePlay,
  onNext,
  onPrev,
  onSeek,
  onVolumeChange,
  onToggleMute,
  onToggleShuffle,
  onCycleRepeat,
  onToggleFavorite,
  onOpenSources,
  onOpenStage,
  onOpenEq,
  onOpenQueue,
}: TransportDockProps) {
  const scrubRef = useRef<HTMLDivElement | null>(null);
  const volRef = useRef<HTMLDivElement | null>(null);

  const [dragPct, setDragPct] = useState<number | null>(null);
  const [hoverPct, setHoverPct] = useState<number | null>(null);

  const totalSec = duration > 0 ? duration : currentTrack ? currentTrack.durationMs / 1000 : 0;
  const activePct =
    dragPct !== null ? dragPct : totalSec > 0 ? Math.min(1, Math.max(0, currentTime / totalSec)) : 0;
  const displayedTime = dragPct !== null ? dragPct * totalSec : currentTime;

  const pctFromClientX = (el: HTMLElement, clientX: number) => {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return 0;
    return Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
  };

  const handleScrubDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!scrubRef.current || totalSec <= 0) return;
    scrubRef.current.setPointerCapture(e.pointerId);
    setDragPct(pctFromClientX(scrubRef.current, e.clientX));
  };

  const handleScrubMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!scrubRef.current) return;
    const pct = pctFromClientX(scrubRef.current, e.clientX);
    setHoverPct(pct);
    if (dragPct !== null) setDragPct(pct);
  };

  const handleScrubUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!scrubRef.current || dragPct === null) return;
    const pct = pctFromClientX(scrubRef.current, e.clientX);
    setDragPct(null);
    onSeek(pct * totalSec);
    if (scrubRef.current.hasPointerCapture(e.pointerId)) {
      scrubRef.current.releasePointerCapture(e.pointerId);
    }
  };

  const handleVolDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!volRef.current) return;
    volRef.current.setPointerCapture(e.pointerId);
    onVolumeChange(pctFromClientX(volRef.current, e.clientX));
  };

  const handleVolMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!volRef.current || e.buttons === 0) return;
    onVolumeChange(pctFromClientX(volRef.current, e.clientX));
  };

  const artSrc = currentTrack?.artworkUrl ? resolveArtworkUrl(currentTrack.artworkUrl, proxyBase) : "";

  return (
    <footer className="transport-dock" aria-label="Playback transport">
      <div className="dock-now">
        <button
          type="button"
          className="dock-art-btn"
          onClick={onOpenStage}
          aria-label="Expand fullscreen visualizer stage"
          title="Open Fullscreen Stage (F)"
        >
          {artSrc ? <img src={artSrc} alt="" /> : <Music size={22} />}
        </button>

        <div style={{ minWidth: 0, flex: 1 }}>
          <div
            style={{
              fontWeight: 700,
              fontSize: 14,
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
            }}
          >
            {currentTrack ? currentTrack.title : "Ready to play"}
          </div>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 6,
              fontSize: 12,
              color: "var(--ink-muted)",
              marginTop: 2,
            }}
          >
            <span style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              {currentTrack ? currentTrack.artist : "Pick any chart or search a song"}
            </span>
            {currentTrack && (
              <button
                type="button"
                className="provider-pill"
                onClick={onOpenSources}
                title="Switch audio source (YouTube / SoundCloud / JioSaavn / Audius)"
                style={{
                  border: 0,
                  cursor: "pointer",
                  padding: "2px 8px",
                  fontSize: 10.5,
                  flexShrink: 0,
                }}
              >
                <Radio size={10} />
                <span>{activeQualityLabel || providerLabel(currentTrack.provider)}</span>
              </button>
            )}
          </div>
        </div>

        {currentTrack && (
          <button
            type="button"
            className={`icon-circle ${isFavorite ? "icon-circle--active" : ""}`}
            onClick={onToggleFavorite}
            aria-label={isFavorite ? "Remove from favorites" : "Add to favorites"}
          >
            <Heart size={16} fill={isFavorite ? "currentColor" : "none"} />
          </button>
        )}
      </div>

      <div className="dock-center">
        <div className="dock-buttons">
          <button
            type="button"
            className={`icon-circle ${shuffle ? "icon-circle--active" : ""}`}
            onClick={onToggleShuffle}
            aria-label="Toggle shuffle"
            title="Shuffle"
            style={{ width: 32, height: 32 }}
          >
            <Shuffle size={15} />
          </button>

          <button
            type="button"
            className="icon-circle"
            onClick={onPrev}
            aria-label="Previous track"
            title="Previous (P)"
          >
            <SkipBack size={18} />
          </button>

          <button
            type="button"
            className="play-capsule"
            onClick={onTogglePlay}
            aria-label={playing ? "Pause playback" : "Play"}
            title={playing ? "Pause (Space)" : "Play (Space)"}
          >
            {buffering ? (
              <span
                style={{
                  width: 16,
                  height: 16,
                  borderRadius: "9999px",
                  border: "2px solid currentColor",
                  borderTopColor: "transparent",
                  animation: "spin 0.8s linear infinite",
                }}
              />
            ) : playing ? (
              <Pause size={18} fill="currentColor" />
            ) : (
              <Play size={18} fill="currentColor" style={{ marginLeft: 2 }} />
            )}
          </button>

          <button
            type="button"
            className="icon-circle"
            onClick={onNext}
            aria-label="Next track"
            title="Next (N)"
          >
            <SkipForward size={18} />
          </button>

          <button
            type="button"
            className={`icon-circle ${repeat !== "off" ? "icon-circle--active" : ""}`}
            onClick={onCycleRepeat}
            aria-label={`Repeat mode: ${repeat}`}
            title={`Repeat: ${repeat}`}
            style={{ width: 32, height: 32 }}
          >
            {repeat === "one" ? <Repeat1 size={15} /> : <Repeat size={15} />}
          </button>
        </div>

        <div className="scrub-row">
          <span className="scrub-time">{formatClock(displayedTime, false)}</span>
          <div
            ref={scrubRef}
            className={`scrub-track ${dragPct !== null ? "scrub-track--dragging" : ""}`}
            role="slider"
            tabIndex={0}
            aria-label="Seek track position"
            aria-valuemin={0}
            aria-valuemax={Math.round(totalSec)}
            aria-valuenow={Math.round(displayedTime)}
            onPointerDown={handleScrubDown}
            onPointerMove={handleScrubMove}
            onPointerUp={handleScrubUp}
            onPointerLeave={() => setHoverPct(null)}
          >
            <div className="scrub-rail">
              <div className="scrub-fill" style={{ width: `${activePct * 100}%` }} />
            </div>
            <div className="scrub-thumb" style={{ left: `${activePct * 100}%` }} />
            {(dragPct !== null || hoverPct !== null) && totalSec > 0 && (
              <div
                className="scrub-tooltip"
                style={{ left: `${((dragPct ?? hoverPct ?? 0) * 100).toFixed(2)}%` }}
              >
                {formatClock((dragPct ?? hoverPct ?? 0) * totalSec, false)}
              </div>
            )}
          </div>
          <span className="scrub-time scrub-time--end">
            {totalSec > 0 ? formatClock(totalSec, false) : currentTrack?.provider === "radio" ? "LIVE" : "0:00"}
          </span>
        </div>
      </div>

      <div className="dock-right">
        <div className="volume-capsule">
          <button
            type="button"
            className="icon-circle"
            onClick={onToggleMute}
            aria-label={muted ? "Unmute" : "Mute"}
            title="Mute (M)"
            style={{ width: 28, height: 28 }}
          >
            {muted || volume === 0 ? <VolumeX size={15} /> : <Volume2 size={15} />}
          </button>
          <div
            ref={volRef}
            className="volume-track"
            role="slider"
            tabIndex={0}
            aria-label="Volume"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round((muted ? 0 : volume) * 100)}
            onPointerDown={handleVolDown}
            onPointerMove={handleVolMove}
          >
            <div className="scrub-rail">
              <div
                className="scrub-fill"
                style={{ width: `${(muted ? 0 : volume) * 100}%` }}
              />
            </div>
          </div>
        </div>

        <button
          type="button"
          className="icon-circle"
          onClick={onOpenEq}
          aria-label="Open Equalizer"
          title="10-Band Equalizer"
        >
          <Sliders size={16} />
        </button>

        <button
          type="button"
          className="icon-circle"
          onClick={onOpenQueue}
          aria-label="Open Up Next & Lyrics"
          title="Up Next & Lyrics"
        >
          <ListOrdered size={16} />
        </button>

        <button
          type="button"
          className="icon-circle"
          onClick={onOpenStage}
          aria-label="Open Fullscreen Shader Stage"
          title="Fullscreen Stage (F)"
        >
          <Maximize2 size={16} />
        </button>
      </div>
    </footer>
  );
}
