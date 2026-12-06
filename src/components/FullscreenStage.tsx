import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlignLeft,
  ChevronDown,
  Heart,
  Music,
  Palette,
  Pause,
  Play,
  Repeat,
  Repeat1,
  Shuffle,
  SkipBack,
  SkipForward,
  Sparkles,
} from "lucide-react";
import { LyricsData, resolveArtworkUrl, Track } from "../api/bridge";
import { AudioAnalysisFrame } from "../audio/AudioEngine";
import {
  createSpringDriver,
  project,
  rubberband,
  SPRING_GESTURE,
  SPRING_SETTLE,
  SpringDriverHandle,
  VelocityTracker,
} from "../motion/spring";
import { formatClock, parseSyncedLyrics, providerLabel } from "../utils/format";

interface FullscreenStageProps {
  open: boolean;
  onClose: () => void;
  currentTrack: Track | null;
  activeQualityLabel: string;
  playing: boolean;
  currentTime: number;
  duration: number;
  shuffle: boolean;
  repeat: "off" | "all" | "one";
  isFavorite: boolean;
  proxyBase: string;
  activeThemeName: string;
  activeShaderName: string;
  shaderPaused: boolean;
  lyrics: LyricsData | null;
  getAudioFrame: () => AudioAnalysisFrame;
  onTogglePlay: () => void;
  onNext: () => void;
  onPrev: () => void;
  onSeek: (seconds: number) => void;
  onToggleShuffle: () => void;
  onCycleRepeat: () => void;
  onToggleFavorite: () => void;
  onCycleTheme: () => void;
  onCycleShader: () => void;
  onToggleShaderPause: () => void;
}

export function FullscreenStage({
  open,
  onClose,
  currentTrack,
  activeQualityLabel,
  playing,
  currentTime,
  duration,
  shuffle,
  repeat,
  isFavorite,
  proxyBase,
  activeThemeName,
  activeShaderName,
  shaderPaused,
  lyrics,
  getAudioFrame,
  onTogglePlay,
  onNext,
  onPrev,
  onSeek,
  onToggleShuffle,
  onCycleRepeat,
  onToggleFavorite,
  onCycleTheme,
  onCycleShader,
  onToggleShaderPause,
}: FullscreenStageProps) {
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const artRef = useRef<HTMLDivElement | null>(null);
  const barsRef = useRef<HTMLDivElement | null>(null);
  const scrubRef = useRef<HTMLDivElement | null>(null);
  const driverRef = useRef<SpringDriverHandle | null>(null);
  const trackerRef = useRef(new VelocityTracker());
  const dragStartY = useRef<number | null>(null);
  const currentOffsetY = useRef(0);

  const [rendered, setRendered] = useState(open);
  const [dragPct, setDragPct] = useState<number | null>(null);
  const [showLyrics, setShowLyrics] = useState(false);
  const openRef = useRef(open);
  openRef.current = open;

  const syncedLines = useMemo(() => parseSyncedLyrics(lyrics?.syncedLyrics), [lyrics?.syncedLyrics]);
  const activeLyricIdx = useMemo(() => {
    if (syncedLines.length === 0) return -1;
    let active = 0;
    for (let i = 0; i < syncedLines.length; i++) {
      if (syncedLines[i].timeSec <= currentTime + 0.15) active = i;
      else break;
    }
    return active;
  }, [syncedLines, currentTime]);

  useEffect(() => {
    if (open) {
      setRendered(true);
    }
  }, [open]);

  useEffect(() => {
    if (!rendered) {
      driverRef.current?.cancel();
      driverRef.current = null;
      return;
    }
    const h = window.innerHeight || 820;
    if (!driverRef.current) {
      const startY = open ? h : 0;
      currentOffsetY.current = startY;
      if (sheetRef.current) {
        sheetRef.current.style.transform = `translate3d(0, ${startY}px, 0)`;
        sheetRef.current.style.opacity = open ? "0" : "1";
      }
      driverRef.current = createSpringDriver(startY, SPRING_SETTLE, (y) => {
        currentOffsetY.current = y;
        if (sheetRef.current) {
          const progress = Math.max(0, Math.min(1, 1 - y / Math.max(h, 400)));
          sheetRef.current.style.transform = `translate3d(0, ${y.toFixed(1)}px, 0)`;
          sheetRef.current.style.opacity = `${progress.toFixed(3)}`;
        }
        if (!openRef.current && y >= h - 4) {
          setRendered(false);
        }
      });
    }

    if (open) {
      requestAnimationFrame(() => {
        driverRef.current?.setTarget(0);
      });
    } else {
      driverRef.current?.setTarget(h);
    }
  }, [rendered, open]);

  useEffect(() => {
    return () => {
      driverRef.current?.cancel();
      driverRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!rendered) return;
    let raf = 0;
    const loop = () => {
      const frame = getAudioFrame();
      if (artRef.current) {
        const scale = 1 + frame.bass * 0.045 + frame.beatPulse * 0.025;
        artRef.current.style.transform = `scale(${scale.toFixed(4)})`;
      }
      if (barsRef.current) {
        const kids = barsRef.current.children;
        for (let i = 0; i < kids.length; i++) {
          const bin = Math.min(63, Math.floor((i / kids.length) * 44));
          const mag = frame.fft[bin] / 255;
          const el = kids[i] as HTMLElement;
          el.style.height = `${Math.max(4, Math.round(mag * 42))}px`;
          el.style.opacity = `${(0.35 + mag * 0.65).toFixed(2)}`;
        }
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [rendered, getAudioFrame]);

  if (!rendered) return null;

  const totalSec = duration > 0 ? duration : currentTrack ? currentTrack.durationMs / 1000 : 0;
  const pct =
    dragPct !== null ? dragPct : totalSec > 0 ? Math.min(1, Math.max(0, currentTime / totalSec)) : 0;
  const artSrc = currentTrack?.artworkUrl ? resolveArtworkUrl(currentTrack.artworkUrl, proxyBase) : "";

  const handleGrabDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest("button, [role='slider'], .stage-lyrics-box")) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragStartY.current = e.clientY - currentOffsetY.current;
    trackerRef.current.reset(e.clientY);
  };

  const handleGrabMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragStartY.current === null) return;
    trackerRef.current.push(e.clientY);
    const raw = e.clientY - dragStartY.current;
    const h = window.innerHeight || 820;
    const bounded = raw < 0 ? rubberband(raw, h * 0.4, 0.55) : raw;
    driverRef.current?.snap(bounded);
  };

  const handleGrabUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragStartY.current === null) return;
    dragStartY.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    const vy = trackerRef.current.velocity();
    const h = window.innerHeight || 820;
    const projected = currentOffsetY.current + project(vy, 0.996);
    if (projected > h * 0.28) {
      driverRef.current?.cancel();
      driverRef.current = createSpringDriver(currentOffsetY.current, SPRING_GESTURE, (y) => {
        currentOffsetY.current = y;
        if (sheetRef.current) {
          sheetRef.current.style.transform = `translate3d(0, ${y.toFixed(1)}px, 0)`;
          sheetRef.current.style.opacity = `${Math.max(0, 1 - y / h).toFixed(3)}`;
        }
        if (y >= h - 4) setRendered(false);
      });
      driverRef.current.setTarget(h, vy);
      onClose();
    } else {
      driverRef.current?.setTarget(0, vy);
    }
  };

  const pctFromClientX = (el: HTMLElement, clientX: number) => {
    const rect = el.getBoundingClientRect();
    return rect.width > 0 ? Math.min(1, Math.max(0, (clientX - rect.left) / rect.width)) : 0;
  };

  const activeLine = activeLyricIdx >= 0 ? syncedLines[activeLyricIdx]?.text : null;

  return (
    <div
      ref={sheetRef}
      className="stage-overlay"
      role="dialog"
      aria-label="Fullscreen Shader Stage"
      onPointerDown={handleGrabDown}
      onPointerMove={handleGrabMove}
      onPointerUp={handleGrabUp}
    >
      <div className="stage-handle-bar">
        <button type="button" className="pill-btn" onClick={onClose} aria-label="Minimize stage">
          <ChevronDown size={16} />
          <span>Back to Library</span>
        </button>

        <div className="stage-grab-pill" title="Drag down to dismiss" />

        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <button
            type="button"
            className={`pill-btn ${showLyrics ? "pill-btn--accent" : ""}`}
            onClick={() => setShowLyrics((v) => !v)}
          >
            <AlignLeft size={15} />
            <span>Lyrics</span>
          </button>
          <button type="button" className="pill-btn" onClick={onCycleTheme}>
            <Palette size={15} />
            <span>{activeThemeName}</span>
          </button>
          <button type="button" className="pill-btn" onClick={onCycleShader}>
            <Sparkles size={15} />
            <span>{activeShaderName}</span>
          </button>
          <button
            type="button"
            className="icon-circle"
            onClick={onToggleShaderPause}
            aria-label={shaderPaused ? "Resume shader" : "Pause shader"}
            style={{ background: "var(--surface-interactive)" }}
          >
            {shaderPaused ? <Play size={14} /> : <Pause size={14} />}
          </button>
        </div>
      </div>

      <div className="stage-center">
        {showLyrics ? (
          <div
            className="stage-lyrics-box glass-panel"
            style={{
              width: "min(720px, 90vw)",
              maxHeight: "52vh",
              overflowY: "auto",
              padding: "24px 28px",
              textAlign: "left",
            }}
          >
            {syncedLines.length > 0 ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                {syncedLines.map((line, idx) => {
                  const active = idx === activeLyricIdx;
                  return (
                    <button
                      key={`${line.timeSec}-${idx}`}
                      type="button"
                      onClick={() => onSeek(line.timeSec)}
                      style={{
                        border: 0,
                        background: active ? "var(--accent-soft)" : "transparent",
                        color: active ? "var(--ink)" : "var(--ink-muted)",
                        fontSize: active ? 22 : 16,
                        fontWeight: active ? 800 : 500,
                        textAlign: "left",
                        padding: "6px 12px",
                        borderRadius: "var(--r-row)",
                        cursor: "pointer",
                      }}
                    >
                      {line.text}
                    </button>
                  );
                })}
              </div>
            ) : lyrics?.plainLyrics ? (
              <pre
                style={{
                  margin: 0,
                  fontFamily: "var(--font-ui)",
                  fontSize: 16,
                  lineHeight: 1.75,
                  whiteSpace: "pre-wrap",
                }}
              >
                {lyrics.plainLyrics}
              </pre>
            ) : (
              <div style={{ textAlign: "center", color: "var(--ink-muted)", padding: 20 }}>
                No lyrics found for this track on LRCLIB.
              </div>
            )}
          </div>
        ) : (
          <>
            <div ref={artRef} className="stage-artwork">
              {artSrc ? (
                <img src={artSrc} alt={currentTrack?.title || "Album art"} />
              ) : (
                <Music size={72} style={{ color: "var(--ink-muted)" }} />
              )}
            </div>

            <div>
              <h2 className="stage-meta-title">
                {currentTrack ? currentTrack.title : "Nothing playing"}
              </h2>
              <div className="stage-meta-artist">
                {currentTrack ? (
                  <>
                    {currentTrack.artist}
                    {currentTrack.album ? ` — ${currentTrack.album}` : ""}
                    {" · "}
                    <span className="provider-pill">
                      {activeQualityLabel || providerLabel(currentTrack.provider)}
                    </span>
                  </>
                ) : (
                  "Pick any track from Discover or your stats.fm library"
                )}
              </div>
              {activeLine && (
                <div
                  style={{
                    marginTop: 10,
                    fontSize: 15,
                    fontWeight: 600,
                    color: "var(--accent)",
                    maxWidth: 640,
                  }}
                >
                  {activeLine}
                </div>
              )}
            </div>

            <div ref={barsRef} className="stage-spectrum" aria-hidden="true">
              {Array.from({ length: 36 }).map((_, i) => (
                <div key={i} className="stage-spectrum-bar" />
              ))}
            </div>
          </>
        )}
      </div>

      <div className="stage-controls-pill">
        <div className="scrub-row">
          <span className="scrub-time">
            {formatClock(dragPct !== null ? dragPct * totalSec : currentTime, false)}
          </span>
          <div
            ref={scrubRef}
            className="scrub-track"
            role="slider"
            tabIndex={0}
            aria-label="Seek stage position"
            aria-valuemin={0}
            aria-valuemax={Math.round(totalSec)}
            aria-valuenow={Math.round(currentTime)}
            onPointerDown={(e) => {
              if (!scrubRef.current || totalSec <= 0) return;
              scrubRef.current.setPointerCapture(e.pointerId);
              setDragPct(pctFromClientX(scrubRef.current, e.clientX));
            }}
            onPointerMove={(e) => {
              if (!scrubRef.current || dragPct === null) return;
              setDragPct(pctFromClientX(scrubRef.current, e.clientX));
            }}
            onPointerUp={(e) => {
              if (!scrubRef.current || dragPct === null) return;
              const next = pctFromClientX(scrubRef.current, e.clientX);
              setDragPct(null);
              onSeek(next * totalSec);
              if (scrubRef.current.hasPointerCapture(e.pointerId)) {
                scrubRef.current.releasePointerCapture(e.pointerId);
              }
            }}
          >
            <div className="scrub-rail">
              <div className="scrub-fill" style={{ width: `${pct * 100}%` }} />
            </div>
            <div className="scrub-thumb" style={{ left: `${pct * 100}%` }} />
          </div>
          <span className="scrub-time scrub-time--end">{formatClock(totalSec, false)}</span>
        </div>

        <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 16 }}>
          <button
            type="button"
            className={`icon-circle ${shuffle ? "icon-circle--active" : ""}`}
            onClick={onToggleShuffle}
            aria-label="Shuffle"
          >
            <Shuffle size={18} />
          </button>
          <button type="button" className="icon-circle" onClick={onPrev} aria-label="Previous">
            <SkipBack size={22} />
          </button>
          <button
            type="button"
            className="play-capsule"
            onClick={onTogglePlay}
            aria-label={playing ? "Pause" : "Play"}
            style={{ width: 52, height: 52 }}
          >
            {playing ? (
              <Pause size={22} fill="currentColor" />
            ) : (
              <Play size={22} fill="currentColor" style={{ marginLeft: 2 }} />
            )}
          </button>
          <button type="button" className="icon-circle" onClick={onNext} aria-label="Next">
            <SkipForward size={22} />
          </button>
          <button
            type="button"
            className={`icon-circle ${repeat !== "off" ? "icon-circle--active" : ""}`}
            onClick={onCycleRepeat}
            aria-label="Repeat"
          >
            {repeat === "one" ? <Repeat1 size={18} /> : <Repeat size={18} />}
          </button>
          {currentTrack && (
            <button
              type="button"
              className={`icon-circle ${isFavorite ? "icon-circle--active" : ""}`}
              onClick={onToggleFavorite}
              aria-label="Favorite"
            >
              <Heart size={18} fill={isFavorite ? "currentColor" : "none"} />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
