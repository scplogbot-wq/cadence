import { memo, useEffect, useRef, useState } from "react";
import {
  Heart,
  ListOrdered,
  Maximize2,
  Moon,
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
import { Track } from "../api/bridge";
import { AudioEngine } from "../audio/AudioEngine";
import { ArtworkImg } from "./ArtworkImg";
import { formatClock, providerLabel } from "../utils/format";

interface TransportDockProps {
  audio: AudioEngine;
  currentTrack: Track | null;
  activeQualityLabel: string;
  playing: boolean;
  buffering: boolean;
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
  sleepRemainingSec: number | null;
  onCycleSleepTimer: () => void;
  /** Pause 4Hz timeupdate DOM paints while hidden behind FullscreenStage. */
  suspended?: boolean;
}

export const TransportDock = memo(function TransportDock({
  audio,
  currentTrack,
  activeQualityLabel,
  playing,
  buffering,
  duration,
  volume,
  muted,
  shuffle,
  repeat,
  isFavorite,
  proxyBase: _proxyBase,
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
  sleepRemainingSec,
  onCycleSleepTimer,
  suspended = false,
}: TransportDockProps) {
  const scrubRef = useRef<HTMLDivElement | null>(null);
  const scrubFillRef = useRef<HTMLDivElement | null>(null);
  const miniFillRef = useRef<HTMLDivElement | null>(null);
  const scrubThumbRef = useRef<HTMLDivElement | null>(null);
  const scrubTooltipRef = useRef<HTMLDivElement | null>(null);
  const elapsedRef = useRef<HTMLSpanElement | null>(null);
  const volRef = useRef<HTMLDivElement | null>(null);
  const volFillRef = useRef<HTMLDivElement | null>(null);
  const volDraggingRef = useRef(false);
  const liveVolRef = useRef(muted ? 0 : volume);
  const hoveringScrubRef = useRef(false);
  const dragPctRef = useRef<number | null>(null);
  const lastWholeSecRef = useRef(-1);

  const [scrubDragging, setScrubDragging] = useState(false);

  const totalSec = duration > 0 ? duration : currentTrack ? currentTrack.durationMs / 1000 : 0;
  const totalSecRef = useRef(totalSec);
  totalSecRef.current = totalSec;

  const paintScrubTooltip = (pct: number | null) => {
    const tip = scrubTooltipRef.current;
    if (!tip) return;
    const dur = totalSecRef.current;
    if (pct === null || dur <= 0) {
      tip.style.display = "none";
      return;
    }
    tip.style.display = "";
    tip.style.left = `${(pct * 100).toFixed(2)}%`;
    tip.textContent = formatClock(pct * dur, false);
  };

  const paintProgress = (timeSec: number, pctOverride: number | null, forceThumb = false) => {
    const dur = totalSecRef.current;
    const pct =
      pctOverride !== null ? pctOverride : dur > 0 ? Math.min(1, Math.max(0, timeSec / dur)) : 0;
    if (scrubFillRef.current) {
      scrubFillRef.current.style.transform = `scaleX(${pct.toFixed(4)})`;
    }
    if (miniFillRef.current) {
      miniFillRef.current.style.transform = `scaleX(${pct.toFixed(4)})`;
    }
    if (scrubThumbRef.current && (forceThumb || hoveringScrubRef.current || pctOverride !== null)) {
      scrubThumbRef.current.style.left = `${(pct * 100).toFixed(2)}%`;
    }
    const shown = pctOverride !== null ? pctOverride * dur : timeSec;
    const wholeSec = Math.max(0, Math.floor(shown));
    if (wholeSec !== lastWholeSecRef.current || pctOverride !== null) {
      lastWholeSecRef.current = wholeSec;
      if (elapsedRef.current) {
        elapsedRef.current.textContent = formatClock(shown, false);
      }
      if (scrubRef.current) {
        scrubRef.current.setAttribute("aria-valuenow", String(wholeSec));
      }
    }
  };

  useEffect(() => {
    if (suspended) return;
    lastWholeSecRef.current = -1;
    paintProgress(audio.getCurrentTime(), dragPctRef.current, true);
    return audio.subscribeTime(() => {
      if (dragPctRef.current === null) {
        paintProgress(audio.getCurrentTime(), null);
      }
    });
  }, [audio, totalSec, currentTrack?.id, suspended]);

  useEffect(() => {
    if (!volDraggingRef.current) {
      const effectiveVol = muted ? 0 : volume;
      liveVolRef.current = effectiveVol;
      if (volFillRef.current) {
        volFillRef.current.style.transform = `scaleX(${effectiveVol.toFixed(4)})`;
      }
    }
  }, [volume, muted]);

  const pctFromClientX = (el: HTMLElement, clientX: number) => {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return 0;
    return Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
  };

  const handleScrubDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!scrubRef.current || totalSec <= 0) return;
    scrubRef.current.setPointerCapture(e.pointerId);
    const pct = pctFromClientX(scrubRef.current, e.clientX);
    dragPctRef.current = pct;
    setScrubDragging(true);
    paintScrubTooltip(pct);
    paintProgress(audio.getCurrentTime(), pct, true);
  };

  const handleScrubMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!scrubRef.current) return;
    const pct = pctFromClientX(scrubRef.current, e.clientX);
    hoveringScrubRef.current = true;
    paintScrubTooltip(pct);
    if (dragPctRef.current !== null) {
      dragPctRef.current = pct;
      paintProgress(audio.getCurrentTime(), pct, true);
    } else if (scrubThumbRef.current) {
      const curPct = totalSec > 0 ? Math.min(1, Math.max(0, audio.getCurrentTime() / totalSec)) : 0;
      scrubThumbRef.current.style.left = `${(curPct * 100).toFixed(2)}%`;
    }
  };

  const handleScrubUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!scrubRef.current || dragPctRef.current === null) return;
    const pct = pctFromClientX(scrubRef.current, e.clientX);
    dragPctRef.current = null;
    setScrubDragging(false);
    if (!hoveringScrubRef.current) paintScrubTooltip(null);
    onSeek(pct * totalSec);
    paintProgress(pct * totalSec, null, true);
    if (scrubRef.current.hasPointerCapture(e.pointerId)) {
      scrubRef.current.releasePointerCapture(e.pointerId);
    }
  };

  const handleScrubCancel = (e: React.PointerEvent<HTMLDivElement>) => {
    dragPctRef.current = null;
    setScrubDragging(false);
    paintScrubTooltip(null);
    paintProgress(audio.getCurrentTime(), null, true);
    if (scrubRef.current?.hasPointerCapture(e.pointerId)) {
      scrubRef.current.releasePointerCapture(e.pointerId);
    }
  };

  const applyLiveVolume = (nextVol: number) => {
    liveVolRef.current = nextVol;
    audio.setVolume(nextVol, false);
    if (volFillRef.current) {
      volFillRef.current.style.transform = `scaleX(${nextVol.toFixed(4)})`;
    }
    if (volRef.current) {
      volRef.current.setAttribute("aria-valuenow", String(Math.round(nextVol * 100)));
    }
  };

  const handleVolDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!volRef.current) return;
    volDraggingRef.current = true;
    volRef.current.setPointerCapture(e.pointerId);
    const nextVol = pctFromClientX(volRef.current, e.clientX);
    applyLiveVolume(nextVol);
    if (muted) onVolumeChange(nextVol);
  };

  const handleVolMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!volRef.current || !volDraggingRef.current) return;
    applyLiveVolume(pctFromClientX(volRef.current, e.clientX));
  };

  const handleVolUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!volDraggingRef.current) return;
    volDraggingRef.current = false;
    onVolumeChange(liveVolRef.current);
    if (volRef.current?.hasPointerCapture(e.pointerId)) {
      volRef.current.releasePointerCapture(e.pointerId);
    }
  };

  return (
    <footer className="transport-dock" aria-label="Playback transport">
      <div className="mini-progress-rail" aria-hidden="true">
        <div ref={miniFillRef} className="mini-progress-fill" />
      </div>
      <div
        className="dock-now"
        onClick={(e) => {
          if ((e.target as HTMLElement).closest("button")) return;
          onOpenStage();
        }}
      >
        <button
          type="button"
          className="dock-art-btn"
          onClick={onOpenStage}
          aria-label="Expand fullscreen visualizer stage"
          title="Open Fullscreen Stage (F)"
        >
          <ArtworkImg rawUrl={currentTrack?.artworkUrl} size="thumb" eager fallback={<Music size={22} />} />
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
          <span ref={elapsedRef} className="scrub-time">0:00</span>
          <div
            ref={scrubRef}
            className={`scrub-track ${scrubDragging ? "scrub-track--dragging" : ""}`}
            role="slider"
            tabIndex={0}
            aria-label="Seek track position"
            aria-valuemin={0}
            aria-valuemax={Math.round(totalSec)}
            aria-valuenow={0}
            onPointerDown={handleScrubDown}
            onPointerMove={handleScrubMove}
            onPointerUp={handleScrubUp}
            onPointerCancel={handleScrubCancel}
            onPointerLeave={() => {
              hoveringScrubRef.current = false;
              if (dragPctRef.current === null) paintScrubTooltip(null);
            }}
            onKeyDown={(e) => {
              if (totalSec <= 0) return;
              const cur = audio.getCurrentTime();
              if (e.key === "ArrowRight" || e.key === "ArrowUp") {
                e.preventDefault();
                e.stopPropagation();
                onSeek(Math.min(totalSec, cur + 5));
              } else if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
                e.preventDefault();
                e.stopPropagation();
                onSeek(Math.max(0, cur - 5));
              } else if (e.key === "Home") {
                e.preventDefault();
                e.stopPropagation();
                onSeek(0);
              } else if (e.key === "End") {
                e.preventDefault();
                e.stopPropagation();
                onSeek(totalSec);
              }
            }}
          >
            <div className="scrub-rail">
              <div ref={scrubFillRef} className="scrub-fill" />
            </div>
            <div ref={scrubThumbRef} className="scrub-thumb" />
            <div ref={scrubTooltipRef} className="scrub-tooltip" style={{ display: "none" }} />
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
            onPointerUp={handleVolUp}
            onPointerCancel={handleVolUp}
            onKeyDown={(e) => {
              const cur = muted ? 0 : volume;
              if (e.key === "ArrowRight" || e.key === "ArrowUp") {
                e.preventDefault();
                e.stopPropagation();
                onVolumeChange(Math.min(1, cur + 0.05));
              } else if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
                e.preventDefault();
                e.stopPropagation();
                onVolumeChange(Math.max(0, cur - 0.05));
              } else if (e.key === "Home") {
                e.preventDefault();
                e.stopPropagation();
                onVolumeChange(0);
              } else if (e.key === "End") {
                e.preventDefault();
                e.stopPropagation();
                onVolumeChange(1);
              }
            }}
          >
            <div className="scrub-rail">
              <div
                ref={volFillRef}
                className="scrub-fill"
                style={{ transform: `scaleX(${muted ? 0 : volume})` }}
              />
            </div>
          </div>
        </div>

        <button
          type="button"
          className={sleepRemainingSec !== null ? "pill-btn pill-btn--accent" : "icon-circle"}
          onClick={onCycleSleepTimer}
          aria-label="Cycle sleep timer"
          title={
            sleepRemainingSec !== null
              ? `Sleep timer: ${formatClock(sleepRemainingSec, false)} remaining (click to adjust)`
              : "Sleep Timer (Off / 15m / 30m / 45m / 60m)"
          }
          style={
            sleepRemainingSec !== null
              ? { minHeight: 30, padding: "4px 10px", fontSize: 11.5 }
              : undefined
          }
        >
          <Moon size={15} />
          {sleepRemainingSec !== null && (
            <span className="mono-num">{formatClock(sleepRemainingSec, false)}</span>
          )}
        </button>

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
});
