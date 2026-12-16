import { memo, type ReactNode, useEffect, useRef, useState } from "react";
import {
  FileMusic, Heart, ListOrdered, Maximize2, Moon, Music, Pause, Play, Radio,
  Repeat, Repeat1, Shuffle, SkipBack, SkipForward, Sliders, Volume2, VolumeX,
} from "lucide-react";
import { Track } from "../api/bridge";
import { AudioEngine } from "../audio/AudioEngine";
import { useSleepRemainingSec } from "../hooks/useSleepTimer";
import { ArtworkImg } from "./ArtworkImg";
import type { NavSection } from "./SidebarRail";
import { formatClock, providerLabel } from "../utils/format";

interface TransportDockProps {
  audio: AudioEngine; currentTrack: Track | null; activeQualityLabel: string;
  playing: boolean; buffering: boolean; duration: number; volume: number; muted: boolean;
  shuffle: boolean; repeat: "off" | "all" | "one"; isFavorite: boolean; proxyBase?: string;
  onTogglePlay: () => void; onNext: () => void; onPrev: () => void;
  onSeek: (seconds: number) => void; onVolumeChange: (val: number) => void;
  onToggleMute: () => void; onToggleShuffle: () => void; onCycleRepeat: () => void;
  onToggleFavorite: () => void; onOpenSources: () => void; onOpenStage: () => void;
  onOpenSheet?: () => void; sheetActive?: boolean;
  onOpenEq: () => void; onOpenQueue: () => void;
  onCycleSleepTimer: () => void; activeNav?: NavSection; suspended?: boolean;
  transportWidgetSlot?: ReactNode;
}

const pctX = (el: HTMLElement, x: number) => {
  const r = el.getBoundingClientRect();
  return r.width > 0 ? Math.min(1, Math.max(0, (x - r.left) / r.width)) : 0;
};

export const TransportDock = memo(function TransportDock({
  audio, currentTrack, activeQualityLabel, playing, buffering, duration, volume, muted,
  shuffle, repeat, isFavorite, onTogglePlay, onNext, onPrev, onSeek, onVolumeChange,
  onToggleMute, onToggleShuffle, onCycleRepeat, onToggleFavorite, onOpenSources,
  onOpenStage, onOpenSheet, sheetActive = false, onOpenEq, onOpenQueue, onCycleSleepTimer, activeNav, suspended = false, transportWidgetSlot,
}: TransportDockProps) {
  const sleepRemainingSec = useSleepRemainingSec();
  const scrubRef = useRef<HTMLDivElement | null>(null);
  const scrubFillRef = useRef<HTMLDivElement | null>(null);
  const scrubThumbRef = useRef<HTMLDivElement | null>(null);
  const scrubTooltipRef = useRef<HTMLDivElement | null>(null);
  const elapsedRef = useRef<HTMLSpanElement | null>(null);
  const volRef = useRef<HTMLDivElement | null>(null);
  const volFillRef = useRef<HTMLDivElement | null>(null);
  const volDragRef = useRef(false);
  const volPointerIdRef = useRef<number | null>(null);
  const scrubPointerIdRef = useRef<number | null>(null);
  const liveVolRef = useRef(muted ? 0 : volume);
  const hoverScrubRef = useRef(false);
  const dragPctRef = useRef<number | null>(null);
  const lastSecRef = useRef(-1);
  const [scrubDragging, setScrubDragging] = useState(false);

  const totalSec = duration > 0 ? duration : currentTrack ? currentTrack.durationMs / 1000 : 0;
  const totalSecRef = useRef(totalSec);
  totalSecRef.current = totalSec;

  const paintTip = (pct: number | null) => {
    const tip = scrubTooltipRef.current, dur = totalSecRef.current;
    if (!tip) return;
    if (pct === null || dur <= 0) { tip.style.display = "none"; return; }
    tip.style.display = ""; tip.style.left = `${(pct * 100).toFixed(2)}%`; tip.textContent = formatClock(pct * dur, false);
  };

  const paintProgress = (timeSec: number, pctOverride: number | null, forceThumb = false) => {
    const dur = totalSecRef.current;
    const pct = pctOverride !== null ? pctOverride : dur > 0 ? Math.min(1, Math.max(0, timeSec / dur)) : 0;
    if (scrubFillRef.current) scrubFillRef.current.style.transform = `scaleX(${pct.toFixed(4)})`;
    if (scrubThumbRef.current && (forceThumb || hoverScrubRef.current || pctOverride !== null)) {
      scrubThumbRef.current.style.left = `${(pct * 100).toFixed(2)}%`;
    }
    const shown = pctOverride !== null ? pctOverride * dur : timeSec;
    const sec = Math.max(0, Math.floor(shown));
    if (sec !== lastSecRef.current || pctOverride !== null) {
      lastSecRef.current = sec;
      if (elapsedRef.current) elapsedRef.current.textContent = formatClock(shown, false);
      scrubRef.current?.setAttribute("aria-valuenow", String(sec));
    }
  };

  useEffect(() => {
    if (suspended) return;
    lastSecRef.current = -1;
    paintProgress(audio.getCurrentTime(), dragPctRef.current, true);
    return audio.subscribeTime(() => { if (dragPctRef.current === null) paintProgress(audio.getCurrentTime(), null); });
  }, [audio, totalSec, currentTrack?.id, suspended]);

  useEffect(() => {
    if (volDragRef.current) return;
    const v = muted ? 0 : volume;
    liveVolRef.current = v;
    if (volFillRef.current) volFillRef.current.style.transform = `scaleX(${v.toFixed(4)})`;
  }, [volume, muted]);

  const applyVol = (v: number) => {
    liveVolRef.current = v;
    audio.setVolume(v, false);
    if (volFillRef.current) volFillRef.current.style.transform = `scaleX(${v.toFixed(4)})`;
    volRef.current?.setAttribute("aria-valuenow", String(Math.round(v * 100)));
  };

  return (
    <footer className="transport-dock" aria-label="Playback transport">
      <div className="dock-now">
        <button type="button" className="dock-art-btn" onClick={onOpenStage}
          aria-label="Expand fullscreen visualizer stage" title="Open Fullscreen Stage (F)">
          <ArtworkImg rawUrl={currentTrack?.artworkUrl} size="thumb" eager fallback={<Music size={22} />} />
        </button>
        <div className="dock-now__meta">
          <div className="dock-now__title" title={currentTrack?.title}>{currentTrack ? currentTrack.title : "Ready to play"}</div>
          <div className="dock-now__sub">
            <span className="dock-now__artist" title={currentTrack?.artist}>{currentTrack ? currentTrack.artist : "Select any track to listen"}</span>
            {currentTrack && (
              <button type="button" className="provider-pill dock-source-pill" onClick={onOpenSources} title="Switch audio source">
                <Radio size={10} /><span>{activeQualityLabel || providerLabel(currentTrack.provider)}</span>
              </button>
            )}
          </div>
        </div>
        {currentTrack && (
          <button type="button" className={`icon-circle fav-heart-btn ${isFavorite ? "icon-circle--active fav-heart-btn--active" : ""}`} onClick={onToggleFavorite}
            aria-label={isFavorite ? "Remove from favorites" : "Add to favorites"} title={isFavorite ? "Remove favorite" : "Favorite"}>
            <Heart size={16} fill={isFavorite ? "currentColor" : "none"} />
          </button>
        )}
      </div>

      <div className="dock-center">
        <div className="dock-buttons">
          <button type="button" className={`icon-circle icon-circle--sm ${shuffle ? "icon-circle--active" : ""}`}
            onClick={onToggleShuffle} aria-label="Toggle shuffle" title="Shuffle"><Shuffle size={15} /></button>
          <button type="button" className="icon-circle" onClick={onPrev} aria-label="Previous track" title="Previous (P)"><SkipBack size={18} /></button>
          <button type="button" className="play-capsule" onClick={onTogglePlay}
            aria-label={playing ? "Pause playback" : "Play"} title={playing ? "Pause (Space)" : "Play (Space)"}>
            {buffering ? (
              <span className="dock-play-spinner" />
            ) : (
              <span className="play-icon-swap" aria-hidden="true">
                <span className={`play-icon-swap__layer ${playing ? "play-icon-swap__layer--active" : ""}`}>
                  <Pause size={18} fill="currentColor" />
                </span>
                <span className={`play-icon-swap__layer ${!playing ? "play-icon-swap__layer--active" : ""}`}>
                  <Play size={18} fill="currentColor" className="dock-play-icon" />
                </span>
              </span>
            )}
          </button>
          <button type="button" className="icon-circle" onClick={onNext} aria-label="Next track" title="Next (N)"><SkipForward size={18} /></button>
          <button type="button" className={`icon-circle icon-circle--sm ${repeat !== "off" ? "icon-circle--active" : ""}`}
            onClick={onCycleRepeat} aria-label={`Repeat mode: ${repeat}`} title={`Repeat: ${repeat}`}>
            {repeat === "one" ? <Repeat1 size={15} /> : <Repeat size={15} />}
          </button>
        </div>

        <div className="scrub-row">
          <span ref={elapsedRef} className="scrub-time">0:00</span>
          <div ref={scrubRef} className={`scrub-track ${scrubDragging ? "scrub-track--dragging" : ""}`}
            role="slider" tabIndex={0} aria-label="Seek track position" aria-valuemin={0} aria-valuemax={Math.round(totalSec)} aria-valuenow={0}
            onPointerDown={(e) => {
              if (!scrubRef.current || totalSec <= 0 || scrubPointerIdRef.current !== null) return;
              scrubPointerIdRef.current = e.pointerId;
              scrubRef.current.setPointerCapture(e.pointerId);
              const pct = pctX(scrubRef.current, e.clientX);
              dragPctRef.current = pct; setScrubDragging(true); paintTip(pct); paintProgress(audio.getCurrentTime(), pct, true);
            }}
            onPointerMove={(e) => {
              if (!scrubRef.current) return;
              if (scrubPointerIdRef.current !== null && scrubPointerIdRef.current !== e.pointerId) return;
              const pct = pctX(scrubRef.current, e.clientX);
              hoverScrubRef.current = true; paintTip(pct);
              if (dragPctRef.current !== null) { dragPctRef.current = pct; paintProgress(audio.getCurrentTime(), pct, true); }
              else if (scrubThumbRef.current) {
                const curPct = totalSec > 0 ? Math.min(1, Math.max(0, audio.getCurrentTime() / totalSec)) : 0;
                scrubThumbRef.current.style.left = `${(curPct * 100).toFixed(2)}%`;
              }
            }}
            onPointerUp={(e) => {
              if (!scrubRef.current || dragPctRef.current === null || scrubPointerIdRef.current !== e.pointerId) return;
              scrubPointerIdRef.current = null;
              const rect = scrubRef.current.getBoundingClientRect();
              const inside = e.clientX >= rect.left && e.clientX <= rect.right && e.clientY >= rect.top && e.clientY <= rect.bottom;
              const pct = pctX(scrubRef.current, e.clientX);
              dragPctRef.current = null; setScrubDragging(false);
              if (!inside) { hoverScrubRef.current = false; paintTip(null); }
              onSeek(pct * totalSec); paintProgress(pct * totalSec, null, true);
              if (scrubRef.current.hasPointerCapture(e.pointerId)) scrubRef.current.releasePointerCapture(e.pointerId);
            }}
            onPointerCancel={(e) => {
              if (scrubPointerIdRef.current !== null && scrubPointerIdRef.current !== e.pointerId) return;
              scrubPointerIdRef.current = null;
              dragPctRef.current = null; hoverScrubRef.current = false; setScrubDragging(false); paintTip(null); paintProgress(audio.getCurrentTime(), null, true);
              if (scrubRef.current?.hasPointerCapture(e.pointerId)) scrubRef.current.releasePointerCapture(e.pointerId);
            }}
            onPointerLeave={() => { hoverScrubRef.current = false; if (dragPctRef.current === null) paintTip(null); }}
            onKeyDown={(e) => {
              if (totalSec <= 0) return;
              const cur = audio.getCurrentTime();
              const next = e.key === "ArrowRight" || e.key === "ArrowUp" ? Math.min(totalSec, cur + 5)
                : e.key === "ArrowLeft" || e.key === "ArrowDown" ? Math.max(0, cur - 5)
                : e.key === "Home" ? 0 : e.key === "End" ? totalSec : null;
              if (next !== null) { e.preventDefault(); e.stopPropagation(); onSeek(next); }
            }}>
            <div className="scrub-rail"><div ref={scrubFillRef} className="scrub-fill" /></div>
            <div ref={scrubThumbRef} className="scrub-thumb" />
            <div ref={scrubTooltipRef} className="scrub-tooltip" style={{ display: "none" }} />
          </div>
          <span className="scrub-time scrub-time--end">
            {totalSec > 0 ? formatClock(totalSec, false) : currentTrack?.provider === "radio" ? "LIVE" : "0:00"}
          </span>
        </div>
      </div>

      <div className="dock-right">
        {transportWidgetSlot}
        <div className="volume-capsule">
          <button
            type="button"
            className="icon-circle icon-circle--xs"
            onClick={() => {
              if (volume <= 0.001) {
                applyVol(0.5);
                onVolumeChange(0.5);
              } else {
                onToggleMute();
              }
            }}
            aria-label={muted || volume <= 0.001 ? "Unmute" : "Mute"}
            title="Mute (M)"
          >
            {muted || volume <= 0.001 ? <VolumeX size={15} /> : <Volume2 size={15} />}
          </button>
          <div ref={volRef} className="volume-track" role="slider" tabIndex={0} aria-label="Volume"
            aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round((muted ? 0 : volume) * 100)}
            onPointerDown={(e) => {
              if (!volRef.current || volPointerIdRef.current !== null) return;
              volPointerIdRef.current = e.pointerId;
              volDragRef.current = true; volRef.current.setPointerCapture(e.pointerId);
              const next = pctX(volRef.current, e.clientX); applyVol(next); if (muted) onVolumeChange(next);
            }}
            onPointerMove={(e) => { if (volRef.current && volDragRef.current && volPointerIdRef.current === e.pointerId) applyVol(pctX(volRef.current, e.clientX)); }}
            onPointerUp={(e) => {
              if (!volDragRef.current || volPointerIdRef.current !== e.pointerId) return;
              volPointerIdRef.current = null;
              volDragRef.current = false; onVolumeChange(liveVolRef.current);
              if (volRef.current?.hasPointerCapture(e.pointerId)) volRef.current.releasePointerCapture(e.pointerId);
            }}
            onPointerCancel={(e) => {
              if (!volDragRef.current || volPointerIdRef.current !== e.pointerId) return;
              volPointerIdRef.current = null;
              volDragRef.current = false; onVolumeChange(liveVolRef.current);
              if (volRef.current?.hasPointerCapture(e.pointerId)) volRef.current.releasePointerCapture(e.pointerId);
            }}
            onKeyDown={(e) => {
              const cur = muted ? 0 : volume;
              const next = e.key === "ArrowRight" || e.key === "ArrowUp" ? Math.min(1, cur + 0.05)
                : e.key === "ArrowLeft" || e.key === "ArrowDown" ? Math.max(0, cur - 0.05)
                : e.key === "Home" ? 0 : e.key === "End" ? 1 : null;
              if (next !== null) { e.preventDefault(); e.stopPropagation(); onVolumeChange(next); }
            }}>
            <div className="scrub-rail"><div ref={volFillRef} className="scrub-fill" style={{ transform: `scaleX(${muted ? 0 : volume})` }} /></div>
          </div>
        </div>
        <button type="button" onClick={onCycleSleepTimer} aria-label="Cycle sleep timer"
          className={sleepRemainingSec !== null ? "pill-btn pill-btn--accent pill-btn--sm dock-sleep-pill" : "icon-circle"}
          title={sleepRemainingSec !== null ? `Sleep timer: ${formatClock(sleepRemainingSec, false)} remaining` : "Sleep Timer (Off / 15m / 30m / 45m / 60m)"}>
          <Moon size={15} />{sleepRemainingSec !== null && <span className="mono-num">{formatClock(sleepRemainingSec, false)}</span>}
        </button>
        {onOpenSheet && (
          <button type="button" className={`icon-circle ${sheetActive ? "icon-circle--active" : ""}`}
            onClick={onOpenSheet} disabled={currentTrack?.provider === "radio"}
            aria-label="Open Sheet Music & Tabs" title="Sheet Music & Tabs"><FileMusic size={16} /></button>
        )}
        <button type="button" className={`icon-circle ${activeNav === "equalizer" ? "icon-circle--active" : ""}`}
          onClick={onOpenEq} aria-label="Open Equalizer" title="10-Band Equalizer"><Sliders size={16} /></button>
        <button type="button" className={`icon-circle ${activeNav === "queue" ? "icon-circle--active" : ""}`}
          onClick={onOpenQueue} aria-label="Open Up Next & Lyrics" title="Up Next & Lyrics"><ListOrdered size={16} /></button>
        <button type="button" className="icon-circle" onClick={onOpenStage}
          aria-label="Open Fullscreen Shader Stage" title="Fullscreen Stage (F)"><Maximize2 size={16} /></button>
      </div>
    </footer>
  );
});
