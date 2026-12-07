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
import { LyricsData, Track } from "../api/bridge";
import { AudioAnalysisFrame, AudioEngine } from "../audio/AudioEngine";
import { ArtworkImg } from "./ArtworkImg";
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
  audio: AudioEngine;
  open: boolean;
  onClose: () => void;
  currentTrack: Track | null;
  activeQualityLabel: string;
  playing: boolean;
  duration: number;
  shuffle: boolean;
  repeat: "off" | "all" | "one";
  isFavorite: boolean;
  proxyBase: string;
  activeThemeName: string;
  activeShaderName: string;
  shaderPaused: boolean;
  lyrics: LyricsData | null;
  lyricsLoading?: boolean;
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
  audio,
  open,
  onClose,
  currentTrack,
  activeQualityLabel,
  playing,
  duration,
  shuffle,
  repeat,
  isFavorite,
  proxyBase: _proxyBase,
  activeThemeName,
  activeShaderName,
  shaderPaused,
  lyrics,
  lyricsLoading = false,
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
  const scrubFillRef = useRef<HTMLDivElement | null>(null);
  const scrubThumbRef = useRef<HTMLDivElement | null>(null);
  const elapsedRef = useRef<HTMLSpanElement | null>(null);
  const activeLyricRef = useRef<HTMLButtonElement | null>(null);
  const driverRef = useRef<SpringDriverHandle | null>(null);
  const trackerRef = useRef(new VelocityTracker());
  const dragStartY = useRef<number | null>(null);
  const currentOffsetY = useRef(0);
  const dragPctRef = useRef<number | null>(null);
  const lastWholeSecRef = useRef(-1);

  const [rendered, setRendered] = useState(open);
  const [activeLyricIdx, setActiveLyricIdx] = useState(-1);
  const [showLyrics, setShowLyrics] = useState(false);
  const openRef = useRef(open);
  openRef.current = open;

  const totalSec = duration > 0 ? duration : currentTrack ? currentTrack.durationMs / 1000 : 0;
  const totalSecRef = useRef(totalSec);
  totalSecRef.current = totalSec;

  const syncedLines = useMemo(() => parseSyncedLyrics(lyrics?.syncedLyrics), [lyrics?.syncedLyrics]);
  const syncedLinesRef = useRef(syncedLines);
  syncedLinesRef.current = syncedLines;

  const paintStageProgress = (timeSec: number, pctOverride: number | null) => {
    const dur = totalSecRef.current;
    const pct =
      pctOverride !== null ? pctOverride : dur > 0 ? Math.min(1, Math.max(0, timeSec / dur)) : 0;
    if (scrubFillRef.current) {
      scrubFillRef.current.style.transform = `scaleX(${pct.toFixed(4)})`;
    }
    if (scrubThumbRef.current) {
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
    if (!rendered) return;
    lastWholeSecRef.current = -1;
    const syncAll = () => {
      const t = audio.getCurrentTime();
      if (dragPctRef.current === null) {
        paintStageProgress(t, null);
      }
      const lines = syncedLinesRef.current;
      let nextIdx = -1;
      if (lines.length > 0) {
        nextIdx = 0;
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].timeSec <= t + 0.15) nextIdx = i;
          else break;
        }
      }
      setActiveLyricIdx((prev) => (prev === nextIdx ? prev : nextIdx));
    };
    syncAll();
    return audio.subscribeTime(syncAll);
  }, [audio, rendered, syncedLines, totalSec, currentTrack?.id]);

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
    if (showLyrics && activeLyricIdx >= 0) {
      activeLyricRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, [showLyrics, activeLyricIdx]);

  useEffect(() => {
    if (!rendered || !playing || showLyrics) {
      if (artRef.current) artRef.current.style.transform = "scale(1)";
      if (barsRef.current) {
        const kids = barsRef.current.children;
        for (let i = 0; i < kids.length; i++) {
          const el = kids[i] as HTMLElement;
          el.style.transform = "scaleY(0.095)";
          el.style.opacity = "0.35";
        }
      }
      return;
    }
    let raf = 0;
    let timerId = 0;
    let windowFocused = typeof document.hasFocus === "function" ? document.hasFocus() : true;
    const prevQuant = new Int16Array(36).fill(-1);
    let lastArtScale = "";

    const clearTimers = () => {
      if (raf !== 0) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
      if (timerId !== 0) {
        window.clearTimeout(timerId);
        timerId = 0;
      }
    };

    const schedule = () => {
      if (document.hidden) return;
      if (windowFocused) {
        raf = requestAnimationFrame(loop);
      } else {
        timerId = window.setTimeout(() => {
          timerId = 0;
          if (!document.hidden && raf === 0) raf = requestAnimationFrame(loop);
        }, 250);
      }
    };

    const loop = () => {
      raf = 0;
      if (document.hidden) return;
      const frame = getAudioFrame();
      if (artRef.current) {
        const scaleStr = `scale(${(1 + frame.bass * 0.045 + frame.beatPulse * 0.025).toFixed(3)})`;
        if (scaleStr !== lastArtScale) {
          artRef.current.style.transform = scaleStr;
          lastArtScale = scaleStr;
        }
      }
      if (barsRef.current) {
        const kids = barsRef.current.children;
        const n = kids.length;
        for (let i = 0; i < n; i++) {
          const bin = Math.min(63, Math.floor((i / n) * 44));
          const mag = frame.fft[bin] / 255;
          const quant = Math.max(4, Math.round(mag * 42));
          if (prevQuant[i] === quant) continue;
          prevQuant[i] = quant;
          const el = kids[i] as HTMLElement;
          el.style.transform = `scaleY(${(quant / 42).toFixed(3)})`;
          el.style.opacity = `${(0.35 + mag * 0.65).toFixed(2)}`;
        }
      }
      schedule();
    };

    const wake = () => {
      if (document.hidden) return;
      clearTimers();
      raf = requestAnimationFrame(loop);
    };
    const onVis = () => {
      if (document.hidden) clearTimers();
      else wake();
    };
    const onFocus = () => {
      windowFocused = true;
      wake();
    };
    const onBlur = () => {
      windowFocused = false;
    };

    document.addEventListener("visibilitychange", onVis);
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    schedule();
    return () => {
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
      clearTimers();
    };
  }, [rendered, playing, showLyrics, getAudioFrame]);

  if (!rendered) return null;

  const handleGrabDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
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

  const handleGrabCancel = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragStartY.current === null) return;
    dragStartY.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    driverRef.current?.setTarget(0);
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
      onPointerCancel={handleGrabCancel}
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
            {lyricsLoading ? (
              <div style={{ textAlign: "center", color: "var(--ink-muted)", padding: 20 }}>
                Loading lyrics...
              </div>
            ) : lyrics?.instrumental ? (
              <div style={{ textAlign: "center", color: "var(--ink-muted)", padding: 20 }}>
                Instrumental track
              </div>
            ) : syncedLines.length > 0 ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                {syncedLines.map((line, idx) => {
                  const active = idx === activeLyricIdx;
                  return (
                    <button
                      key={`${line.timeSec}-${idx}`}
                      ref={active ? activeLyricRef : undefined}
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
              <ArtworkImg
                rawUrl={currentTrack?.artworkUrl}
                size="stage"
                eager
                alt={currentTrack?.title || "Album art"}
                fallback={<Music size={72} style={{ color: "var(--ink-muted)" }} />}
              />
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
          <span ref={elapsedRef} className="scrub-time">0:00</span>
          <div
            ref={scrubRef}
            className="scrub-track"
            role="slider"
            tabIndex={0}
            aria-label="Seek stage position"
            aria-valuemin={0}
            aria-valuemax={Math.round(totalSec)}
            aria-valuenow={0}
            onPointerDown={(e) => {
              if (!scrubRef.current || totalSec <= 0) return;
              scrubRef.current.setPointerCapture(e.pointerId);
              const next = pctFromClientX(scrubRef.current, e.clientX);
              dragPctRef.current = next;
              paintStageProgress(audio.getCurrentTime(), next);
            }}
            onPointerMove={(e) => {
              if (!scrubRef.current || dragPctRef.current === null) return;
              const next = pctFromClientX(scrubRef.current, e.clientX);
              dragPctRef.current = next;
              paintStageProgress(audio.getCurrentTime(), next);
            }}
            onPointerUp={(e) => {
              if (!scrubRef.current || dragPctRef.current === null) return;
              const next = pctFromClientX(scrubRef.current, e.clientX);
              dragPctRef.current = null;
              onSeek(next * totalSec);
              paintStageProgress(next * totalSec, null);
              if (scrubRef.current.hasPointerCapture(e.pointerId)) {
                scrubRef.current.releasePointerCapture(e.pointerId);
              }
            }}
            onPointerCancel={(e) => {
              dragPctRef.current = null;
              paintStageProgress(audio.getCurrentTime(), null);
              if (scrubRef.current?.hasPointerCapture(e.pointerId)) {
                scrubRef.current.releasePointerCapture(e.pointerId);
              }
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
