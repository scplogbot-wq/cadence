import { memo, RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlignLeft,
  Check,
  ChevronDown,
  Copy,
  Disc3,
  Droplets,
  Eye,
  Guitar,
  Heart,
  ListOrdered,
  Maximize2,
  Minus,
  Music,
  Palette,
  Pause,
  Play,
  Plus,
  Radio,
  Repeat,
  Repeat1,
  RotateCcw,
  Shuffle,
  SkipBack,
  SkipForward,
  SlidersHorizontal,
  Sparkles,
  Volume2,
  VolumeX,
} from "lucide-react";
import { ChordChartData, LyricsChordConfig, LyricsData, Track } from "../api/bridge";
import { AudioAnalysisFrame, AudioEngine } from "../audio/AudioEngine";
import { ArtworkImg } from "./ArtworkImg";
import { ChordLyricsPane } from "./ChordLyricsPane";
import { CADENCE_CHANNEL, registerBackHandler } from "../utils/platform";
import {
  createSpringDriver,
  project,
  rubberband,
  SPRING_GESTURE,
  SPRING_SETTLE,
  SpringConfig,
  SpringDriverHandle,
  VelocityTracker,
} from "../motion/spring";
import {
  findActiveLyricIndex,
  formatClock,
  parseSyncedLyrics,
  providerLabel,
} from "../utils/format";

export type StageMode = "lyrics" | "sing" | "queue" | "cinema";
export type StageBackdropMode = "album-mesh" | "shader";

interface FullscreenStageProps {
  audio: AudioEngine;
  open: boolean;
  onClose: () => void;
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
  activeThemeName: string;
  activeShaderName: string;
  shaderPaused: boolean;
  stageBackdropMode: StageBackdropMode;
  stageMatchCover: boolean;
  lyrics: LyricsData | null;
  lyricsLoading?: boolean;
  lyricsSettled?: boolean;
  lyricsError?: string | null;
  lyricsChords: LyricsChordConfig;
  chordChart: ChordChartData | null;
  chordLoading: boolean;
  chordError: string | null;
  queue: Track[];
  queueIndex: number;
  autoRadio: boolean;
  sleepRemainingSec: number | null;
  registerVisualTick: (cb: ((frame: AudioAnalysisFrame) => void) | null) => void;
  getAudioFrame: () => AudioAnalysisFrame;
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
  onPlayQueueIndex: (index: number) => void;
  onToggleAutoRadio: () => void;
  onCycleSleepTimer: () => void;
  onCycleTheme: () => void;
  onCycleShader: () => void;
  onToggleShaderPause: () => void;
  onSetStageBackdropMode: (mode: StageBackdropMode) => void;
  onToggleStageMatchCover: () => void;
  onRetryLyrics?: () => void;
  onChangeLyricsChords: (next: LyricsChordConfig) => void;
  onSelectChordVersion: (url: string) => void;
  onSearchCustomChordChart: (query: string) => void;
}

const LYRIC_OFFSET_KEY = "cadence.lyric.offsets.v1";
const MAX_OFFSET_ENTRIES = 64;
const SPRING_LYRIC_SCROLL: SpringConfig = { dampingRatio: 0.95, response: 0.46 };
const STAGE_Q_ROW_STRIDE = 58;
const STAGE_Q_OVERSCAN = 6;

function readSavedOffset(trackId: string | undefined): number {
  if (!trackId) return 0;
  try {
    const raw = window.localStorage.getItem(LYRIC_OFFSET_KEY);
    if (!raw) return 0;
    const map = JSON.parse(raw) as Record<string, number>;
    const v = map[trackId];
    return typeof v === "number" && Number.isFinite(v) ? Math.max(-2.5, Math.min(2.5, v)) : 0;
  } catch {
    return 0;
  }
}

function writeSavedOffset(trackId: string | undefined, offsetSec: number): void {
  if (!trackId) return;
  try {
    const raw = window.localStorage.getItem(LYRIC_OFFSET_KEY);
    const map: Record<string, number> = raw ? (JSON.parse(raw) as Record<string, number>) : {};
    if (Math.abs(offsetSec) < 0.01) {
      delete map[trackId];
    } else {
      delete map[trackId];
      map[trackId] = Number(offsetSec.toFixed(2));
      const keys = Object.keys(map);
      while (keys.length > MAX_OFFSET_ENTRIES) {
        const oldest = keys.shift();
        if (oldest) delete map[oldest];
      }
    }
    window.localStorage.setItem(LYRIC_OFFSET_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota errors
  }
}

export const FullscreenStage = memo(function FullscreenStage({
  audio,
  open,
  onClose,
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
  activeThemeName,
  activeShaderName,
  shaderPaused,
  stageBackdropMode,
  stageMatchCover,
  lyrics,
  lyricsLoading = false,
  lyricsSettled = !lyricsLoading,
  lyricsError = null,
  lyricsChords,
  chordChart,
  chordLoading,
  chordError,
  queue,
  queueIndex,
  autoRadio,
  sleepRemainingSec,
  registerVisualTick,
  getAudioFrame: _getAudioFrame,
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
  onPlayQueueIndex,
  onToggleAutoRadio,
  onCycleSleepTimer,
  onCycleTheme,
  onCycleShader,
  onToggleShaderPause,
  onSetStageBackdropMode,
  onToggleStageMatchCover,
  onRetryLyrics,
  onChangeLyricsChords,
  onSelectChordVersion,
  onSearchCustomChordChart,
}: FullscreenStageProps) {
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const artPulseRef = useRef<HTMLDivElement | null>(null);
  const artSwipeRef = useRef<{ id: number; x: number; y: number } | null>(null);
  const vizCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const scrubRef = useRef<HTMLDivElement | null>(null);
  const scrubFillRef = useRef<HTMLDivElement | null>(null);
  const scrubThumbRef = useRef<HTMLDivElement | null>(null);
  const scrubTooltipRef = useRef<HTMLDivElement | null>(null);
  const hairlineInkRef = useRef<string>("#ffffff");
  const elapsedRef = useRef<HTMLSpanElement | null>(null);
  const endClockRef = useRef<HTMLSpanElement | null>(null);
  const volRef = useRef<HTMLDivElement | null>(null);
  const volFillRef = useRef<HTMLDivElement | null>(null);
  const whisperRef = useRef<HTMLDivElement | null>(null);
  const lyricsScrollRef = useRef<HTMLDivElement | null>(null);
  const activeLyricRef = useRef<HTMLElement | null>(null);
  const activeWordsWrapRef = useRef<HTMLSpanElement | null>(null);
  const queueScrollRef = useRef<HTMLDivElement | null>(null);
  const ambienceRef = useRef<HTMLDivElement | null>(null);

  const sheetDriverRef = useRef<SpringDriverHandle | null>(null);
  const lyricScrollDriverRef = useRef<SpringDriverHandle | null>(null);
  const trackerRef = useRef(new VelocityTracker());
  const dragStartY = useRef<number | null>(null);
  const currentOffsetY = useRef(0);
  const viewportHRef = useRef(typeof window !== "undefined" ? window.innerHeight || 820 : 820);
  const dragPctRef = useRef<number | null>(null);
  const volDraggingRef = useRef(false);
  const liveVolRef = useRef(muted ? 0 : volume);
  const lastWholeSecRef = useRef(-1);
  const programmaticScrollUntilRef = useRef(0);
  const resumeSyncTimerRef = useRef<number | null>(null);
  const idleTimerRef = useRef<number | null>(null);
  const copiedTimerRef = useRef<number | null>(null);
  const manualModeRef = useRef(false);

  const [rendered, setRendered] = useState(open);
  const [stageMode, setStageMode] = useState<StageMode>("lyrics");
  const [zenMode, setZenMode] = useState(false);
  const [chromeIdle, setChromeIdle] = useState(false);
  const [ambienceOpen, setAmbienceOpen] = useState(false);
  const [showHairlineViz, setShowHairlineViz] = useState(false);
  const [showRemaining, setShowRemaining] = useState(true);
  const [lyricOffsetSec, setLyricOffsetSec] = useState(() => readSavedOffset(currentTrack?.id));
  const [activeLyricIdx, setActiveLyricIdx] = useState(-1);
  const [introWaiting, setIntroWaiting] = useState(false);
  const [userScrolledLyrics, setUserScrolledLyrics] = useState(false);
  const [copiedLineIdx, setCopiedLineIdx] = useState<number | null>(null);
  const [scrubDragging, setScrubDragging] = useState(false);
  const [queueRange, setQueueRange] = useState<{ start: number; end: number }>({
    start: 0,
    end: Math.min(queue.length, 24),
  });

  const openRef = useRef(open);
  openRef.current = open;
  const showRemainingRef = useRef(showRemaining);
  showRemainingRef.current = showRemaining;
  const lyricOffsetRef = useRef(lyricOffsetSec);
  lyricOffsetRef.current = lyricOffsetSec;
  const activeLyricIdxRef = useRef(activeLyricIdx);
  activeLyricIdxRef.current = activeLyricIdx;
  const stageModeRef = useRef(stageMode);
  stageModeRef.current = stageMode;

  const totalSec = duration > 0 ? duration : currentTrack ? currentTrack.durationMs / 1000 : 0;
  const totalSecRef = useRef(totalSec);
  totalSecRef.current = totalSec;

  const syncedLines = useMemo(() => parseSyncedLyrics(lyrics?.syncedLyrics), [lyrics?.syncedLyrics]);
  const syncedLinesRef = useRef(syncedLines);
  syncedLinesRef.current = syncedLines;

  const isLyricsVisible = stageMode === "lyrics" || stageMode === "sing";
  const isSplitMode = stageMode === "lyrics" || stageMode === "queue";

  // Load saved lyric offset on track switch & reset lyric scroll state
  useEffect(() => {
    setLyricOffsetSec(readSavedOffset(currentTrack?.id));
    setUserScrolledLyrics(false);
    setCopiedLineIdx(null);
    lyricScrollDriverRef.current?.cancel();
    lyricScrollDriverRef.current = null;
    if (resumeSyncTimerRef.current !== null) {
      window.clearTimeout(resumeSyncTimerRef.current);
      resumeSyncTimerRef.current = null;
    }
    if (lyricsScrollRef.current) {
      programmaticScrollUntilRef.current = performance.now() + 250;
      lyricsScrollRef.current.scrollTop = 0;
    }
  }, [currentTrack?.id]);

  // Reset manual mode choice when Stage closes so reopening on a new song applies smart layout
  useEffect(() => {
    if (!open) {
      manualModeRef.current = false;
    }
  }, [open]);

  // Smart auto-layout: show Lyrics Split when synced OR plain lyrics or chords arrive,
  // keep Lyrics visible during loading & transient errors, and only switch to Cinema on settled no-lyrics/instrumental.
  useEffect(() => {
    if (!open || lyricsLoading || manualModeRef.current) return;
    const hasPlain = Boolean(lyrics?.plainLyrics?.trim());
    if (
      syncedLines.length > 0 ||
      (hasPlain && !lyrics?.instrumental) ||
      (lyricsChords.enabled && (chordChart || chordLoading))
    ) {
      setStageMode((prev) => (prev === "cinema" ? "lyrics" : prev));
    } else if (lyricsSettled && !lyricsError && (!hasPlain || lyrics?.instrumental)) {
      setStageMode((prev) => (prev === "lyrics" || prev === "sing" ? "cinema" : prev));
    }
  }, [
    open,
    lyricsLoading,
    lyricsSettled,
    lyricsError,
    syncedLines.length,
    lyrics?.plainLyrics,
    lyrics?.instrumental,
    lyricsChords.enabled,
    chordChart,
    chordLoading,
  ]);

  const selectStageMode = useCallback((next: StageMode) => {
    manualModeRef.current = true;
    setStageMode(next);
  }, []);

  const nudgeLyricOffset = useCallback(
    (delta: number) => {
      setLyricOffsetSec((prev) => {
        const next = Math.max(-2.5, Math.min(2.5, Math.round((prev + delta) * 4) / 4));
        writeSavedOffset(currentTrack?.id, next);
        return next;
      });
    },
    [currentTrack?.id],
  );

  const resetLyricOffset = useCallback(() => {
    setLyricOffsetSec(0);
    writeSavedOffset(currentTrack?.id, 0);
  }, [currentTrack?.id]);

  // Virtualized scroll window for Up Next queue inside FullscreenStage
  useEffect(() => {
    if (!rendered || stageMode !== "queue") return;
    const scroller = queueScrollRef.current;
    if (!scroller) return;
    if (queue.length <= 36) {
      setQueueRange({ start: 0, end: queue.length });
      return;
    }
    let raf = 0;
    const update = () => {
      raf = 0;
      const top = scroller.scrollTop;
      const h = scroller.clientHeight || 500;
      const start = Math.max(0, Math.floor(top / STAGE_Q_ROW_STRIDE) - STAGE_Q_OVERSCAN);
      const end = Math.min(queue.length, Math.ceil((top + h) / STAGE_Q_ROW_STRIDE) + STAGE_Q_OVERSCAN);
      setQueueRange((prev) => (prev.start === start && prev.end === end ? prev : { start, end }));
    };
    const onScroll = () => {
      if (raf === 0) raf = requestAnimationFrame(update);
    };
    update();
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      if (raf !== 0) cancelAnimationFrame(raf);
    };
  }, [rendered, stageMode, queue.length]);

  const paintStageProgress = useCallback(
    (timeSec: number, pctOverride: number | null) => {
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
        if (endClockRef.current) {
          if (dur > 0) {
            endClockRef.current.textContent = showRemainingRef.current
              ? `-${formatClock(Math.max(0, dur - shown), false)}`
              : formatClock(dur, false);
          } else {
            endClockRef.current.textContent = currentTrack?.provider === "radio" ? "LIVE" : "0:00";
          }
        }
        if (scrubRef.current) {
          scrubRef.current.setAttribute("aria-valuenow", String(wholeSec));
        }
      }
    },
    [currentTrack?.provider],
  );

  // Imperative 60fps word-by-word sweep (pure opacity + translate3d, zero gradient text, zero React re-renders)
  const paintActiveWords = useCallback((timeSec: number) => {
    const wrap = activeWordsWrapRef.current;
    const idx = activeLyricIdxRef.current;
    const lines = syncedLinesRef.current;
    if (!wrap || idx < 0 || idx >= lines.length) return;
    const words = lines[idx].words;
    const spans = wrap.children;
    const count = Math.min(words.length, spans.length);
    const t = timeSec + lyricOffsetRef.current;

    for (let i = 0; i < count; i++) {
      const w = words[i];
      const span = spans[i] as HTMLElement;
      const spanDur = Math.max(0.08, w.endSec - w.startSec);
      const p = Math.min(1, Math.max(0, (t - w.startSec) / spanDur));
      const opVal = (0.36 + p * 0.64).toFixed(2);
      const liftPx = p > 0.02 && p < 0.98 ? (-1.6 * Math.sin(p * Math.PI)).toFixed(2) : "0";
      if (span.dataset.op !== opVal) {
        span.dataset.op = opVal;
        span.style.opacity = opVal;
      }
      if (span.dataset.ly !== liftPx) {
        span.dataset.ly = liftPx;
        span.style.transform = liftPx === "0" ? "translate3d(0,0,0)" : `translate3d(0,${liftPx}px,0)`;
      }
    }
  }, []);

  // Re-paint end clock when toggling Remaining vs Total
  useEffect(() => {
    if (!rendered) return;
    lastWholeSecRef.current = -1;
    paintStageProgress(audio.getCurrentTime(), dragPctRef.current);
  }, [audio, rendered, showRemaining, paintStageProgress]);

  // Discrete lyric line sync (re-renders React only when active line index changes, ~every 3-5s)
  useEffect(() => {
    if (!rendered) return;
    lastWholeSecRef.current = -1;
    let lastWhisperText = "";

    const syncTimeline = () => {
      const t = audio.getCurrentTime();
      if (dragPctRef.current === null) {
        paintStageProgress(t, null);
      }
      const lines = syncedLinesRef.current;
      if (lines.length === 0) {
        if (whisperRef.current && lastWhisperText !== "") {
          whisperRef.current.textContent = "";
          lastWhisperText = "";
        }
        setActiveLyricIdx((prev) => (prev === -1 ? prev : -1));
        setIntroWaiting((prev) => (prev ? false : prev));
        return;
      }

      const adj = t + lyricOffsetRef.current;
      const beforeFirst = lines[0].timeSec > 3.2 && adj + 0.12 < lines[0].timeSec;
      const nextIdx = beforeFirst ? -1 : findActiveLyricIndex(lines, t, lyricOffsetRef.current);

      if (stageModeRef.current === "lyrics" || stageModeRef.current === "sing") {
        setIntroWaiting((prev) => (prev === beforeFirst ? prev : beforeFirst));
        setActiveLyricIdx((prev) => (prev === nextIdx ? prev : nextIdx));
        paintActiveWords(t);
      } else if (whisperRef.current) {
        const text = nextIdx >= 0 ? lines[nextIdx].text : "";
        if (text !== lastWhisperText) {
          whisperRef.current.textContent = text;
          lastWhisperText = text;
        }
      }
    };

    syncTimeline();
    return audio.subscribeTime(syncTimeline);
  }, [
    audio,
    rendered,
    stageMode,
    syncedLines,
    lyricOffsetSec,
    totalSec,
    currentTrack?.id,
    paintStageProgress,
    paintActiveWords,
  ]);

  // Paint initial word states right after activeLyricIdx switches
  useEffect(() => {
    if (rendered && isLyricsVisible && activeLyricIdx >= 0) {
      paintActiveWords(audio.getCurrentTime());
    }
  }, [audio, rendered, isLyricsVisible, activeLyricIdx, paintActiveWords]);

  // Sync volume bar when changed externally (hotkeys / TransportDock)
  useEffect(() => {
    if (!volDraggingRef.current) {
      const effectiveVol = muted ? 0 : volume;
      liveVolRef.current = effectiveVol;
      if (volFillRef.current) {
        volFillRef.current.style.transform = `scaleX(${effectiveVol.toFixed(4)})`;
      }
    }
  }, [volume, muted, rendered]);

  // Close ambience popover on outside pointerdown
  useEffect(() => {
    if (!ambienceOpen) return;
    const onDown = (e: PointerEvent) => {
      if (ambienceRef.current && !ambienceRef.current.contains(e.target as Node)) {
        setAmbienceOpen(false);
      }
    };
    window.addEventListener("pointerdown", onDown, true);
    return () => window.removeEventListener("pointerdown", onDown, true);
  }, [ambienceOpen]);

  useEffect(() => {
    if (open) {
      setRendered(true);
    } else {
      setAmbienceOpen(false);
    }
  }, [open]);

  // Track viewport height dynamically while Stage is rendered so resizing/maximizing never breaks dismiss
  useEffect(() => {
    if (!rendered) return;
    const syncH = () => {
      viewportHRef.current = window.innerHeight || 820;
    };
    syncH();
    window.addEventListener("resize", syncH);
    return () => window.removeEventListener("resize", syncH);
  }, [rendered]);

  // Interruptible Apple spring sheet presentation / dismiss driver
  useEffect(() => {
    if (!rendered) {
      sheetDriverRef.current?.cancel();
      sheetDriverRef.current = null;
      return;
    }
    const h = window.innerHeight || 820;
    viewportHRef.current = h;
    if (!sheetDriverRef.current) {
      const startY = open ? h : 0;
      currentOffsetY.current = startY;
      if (sheetRef.current) {
        sheetRef.current.style.transform = `translate3d(0, ${startY}px, 0)`;
        sheetRef.current.style.opacity = open ? "0" : "1";
      }
      sheetDriverRef.current = createSpringDriver(startY, SPRING_SETTLE, (y) => {
        const curH = viewportHRef.current || 820;
        currentOffsetY.current = y;
        if (sheetRef.current) {
          const progress = Math.max(0, Math.min(1, 1 - y / Math.max(curH, 400)));
          sheetRef.current.style.transform = `translate3d(0, ${y.toFixed(1)}px, 0)`;
          sheetRef.current.style.opacity = `${progress.toFixed(3)}`;
        }
        if (!openRef.current && y >= curH - 4) {
          setRendered(false);
        }
      });
    }

    let openRafId = 0;
    if (open) {
      openRafId = requestAnimationFrame(() => {
        openRafId = 0;
        sheetDriverRef.current?.setTarget(0);
      });
    } else {
      sheetDriverRef.current?.setTarget(viewportHRef.current);
    }
    return () => {
      if (openRafId !== 0) cancelAnimationFrame(openRafId);
    };
  }, [rendered, open]);

  useEffect(() => {
    return () => {
      sheetDriverRef.current?.cancel();
      sheetDriverRef.current = null;
      lyricScrollDriverRef.current?.cancel();
      lyricScrollDriverRef.current = null;
      if (resumeSyncTimerRef.current !== null) window.clearTimeout(resumeSyncTimerRef.current);
      if (idleTimerRef.current !== null) window.clearTimeout(idleTimerRef.current);
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    };
  }, []);

  // Interruptible Apple spring lyric scroll centering (replaces rigid browser smooth scroll)
  const springScrollToActiveLyric = useCallback(() => {
    const container = lyricsScrollRef.current;
    const activeEl = activeLyricRef.current;
    if (!container || !activeEl) return;

    const anchorFrac = stageModeRef.current === "sing" ? 0.30 : 0.33;
    const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
    const targetTop = Math.min(
      maxScroll,
      Math.max(0, activeEl.offsetTop - container.clientHeight * anchorFrac + activeEl.clientHeight * 0.5),
    );

    if (Math.abs(container.scrollTop - targetTop) < 1.5) return;

    lyricScrollDriverRef.current?.cancel();
    lyricScrollDriverRef.current = createSpringDriver(
      container.scrollTop,
      SPRING_LYRIC_SCROLL,
      (val) => {
        if (!lyricsScrollRef.current) return;
        programmaticScrollUntilRef.current = performance.now() + 90;
        lyricsScrollRef.current.scrollTop = val;
      },
    );
    lyricScrollDriverRef.current.setTarget(targetTop);
  }, []);

  useEffect(() => {
    if (!rendered || !isLyricsVisible || userScrolledLyrics) return;
    if (activeLyricIdx < 0) return;
    springScrollToActiveLyric();
  }, [rendered, isLyricsVisible, stageMode, activeLyricIdx, userScrolledLyrics, springScrollToActiveLyric]);

  // Cache hairline visualizer color whenever theme changes instead of polling getComputedStyle in rAF
  useEffect(() => {
    if (!rendered) return;
    hairlineInkRef.current =
      getComputedStyle(document.documentElement).getPropertyValue("--ink").trim() || "#ffffff";
  }, [rendered, activeThemeName]);

  // Unified single-rAF 60fps visual tick: smooth scrub + word-by-word sweep + subtle cover breathing + optional hairline canvas viz
  useEffect(() => {
    if (!rendered || !playing) {
      if (artPulseRef.current) artPulseRef.current.style.transform = "";
      if (vizCanvasRef.current) {
        const ctx = vizCanvasRef.current.getContext("2d");
        ctx?.clearRect(0, 0, vizCanvasRef.current.width, vizCanvasRef.current.height);
      }
      registerVisualTick(null);
      return;
    }

    let lastArtScale = "";

    registerVisualTick((frame) => {
      const t = audio.getCurrentTime();
      if (dragPctRef.current === null) {
        paintStageProgress(t, null);
      }

      if (stageModeRef.current === "lyrics" || stageModeRef.current === "sing") {
        // Also catch line boundary transitions at 60fps instead of waiting 250ms for HTMLAudio timeupdate
        const lines = syncedLinesRef.current;
        if (lines.length > 0) {
          const adj = t + lyricOffsetRef.current;
          const beforeFirst = lines[0].timeSec > 3.2 && adj + 0.12 < lines[0].timeSec;
          const nextIdx = beforeFirst ? -1 : findActiveLyricIndex(lines, t, lyricOffsetRef.current);
          if (nextIdx !== activeLyricIdxRef.current) {
            setIntroWaiting((prev) => (prev === beforeFirst ? prev : beforeFirst));
            setActiveLyricIdx(nextIdx);
          } else {
            paintActiveWords(t);
          }
        }
      }

      if (artPulseRef.current) {
        const scaleVal = 1 + frame.bass * 0.024 + frame.beatPulse * 0.015;
        const scaleStr = `scale(${scaleVal.toFixed(3)})`;
        if (scaleStr !== lastArtScale) {
          artPulseRef.current.style.transform = scaleStr;
          lastArtScale = scaleStr;
        }
      }

      if (showHairlineViz && !zenMode && vizCanvasRef.current) {
        const canvas = vizCanvasRef.current;
        const ctx = canvas.getContext("2d");
        if (ctx) {
          const dpr = Math.min(window.devicePixelRatio || 1, 2);
          const w = Math.max(120, Math.round(canvas.clientWidth || 260));
          const h = Math.max(16, Math.round(canvas.clientHeight || 20));
          const targetW = Math.round(w * dpr);
          const targetH = Math.round(h * dpr);
          if (canvas.width !== targetW || canvas.height !== targetH) {
            canvas.width = targetW;
            canvas.height = targetH;
          }
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          ctx.clearRect(0, 0, w, h);
          const bars = 28;
          const gap = 3;
          const barW = (w - gap * (bars - 1)) / bars;
          ctx.fillStyle = hairlineInkRef.current;
          for (let i = 0; i < bars; i++) {
            const bin = Math.min(63, Math.floor((i / bars) * 40));
            const mag = frame.fft[bin] / 255;
            const bh = Math.max(2, mag * h);
            ctx.globalAlpha = 0.24 + mag * 0.62;
            const x = i * (barW + gap);
            const y = (h - bh) * 0.5;
            ctx.beginPath();
            ctx.roundRect(x, y, barW, bh, 2);
            ctx.fill();
          }
          ctx.globalAlpha = 1;
        }
      }
    });

    return () => {
      registerVisualTick(null);
    };
  }, [audio, rendered, playing, showHairlineViz, zenMode, registerVisualTick, paintStageProgress, paintActiveWords]);

  // Auto-fade subtle corner chrome after 3.5s of pointer stillness during playback
  const wakeChrome = useCallback(() => {
    setChromeIdle(false);
    if (idleTimerRef.current !== null) {
      window.clearTimeout(idleTimerRef.current);
      idleTimerRef.current = null;
    }
    if (open && playing && !ambienceOpen) {
      idleTimerRef.current = window.setTimeout(() => {
        setChromeIdle(true);
      }, 3500);
    }
  }, [open, playing, ambienceOpen]);

  useEffect(() => {
    if (!rendered || !playing || ambienceOpen) {
      setChromeIdle(false);
      if (idleTimerRef.current !== null) {
        window.clearTimeout(idleTimerRef.current);
        idleTimerRef.current = null;
      }
      return;
    }
    wakeChrome();
  }, [rendered, playing, ambienceOpen, wakeChrome]);

  // Stage shortcuts: L = Lyrics, S = Sing Focus, Q = Queue, C = Cinema, Z = Zen, [ / ] = Sync Offset
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const targetEl = e.target as HTMLElement | null;
      const tag = targetEl?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || targetEl?.isContentEditable) {
        return;
      }
      if (e.key === "Escape" && ambienceOpen) {
        e.preventDefault();
        e.stopPropagation();
        setAmbienceOpen(false);
        return;
      }
      const low = e.key.toLowerCase();
      if (low === "l") {
        e.preventDefault();
        selectStageMode(stageModeRef.current === "lyrics" ? "cinema" : "lyrics");
        wakeChrome();
      } else if (low === "s") {
        e.preventDefault();
        selectStageMode(stageModeRef.current === "sing" ? "lyrics" : "sing");
        wakeChrome();
      } else if (low === "q") {
        e.preventDefault();
        selectStageMode(stageModeRef.current === "queue" ? "cinema" : "queue");
        wakeChrome();
      } else if (low === "c") {
        e.preventDefault();
        selectStageMode("cinema");
        wakeChrome();
      } else if (low === "z") {
        e.preventDefault();
        setZenMode((v) => !v);
        wakeChrome();
      } else if (low === "g") {
        e.preventDefault();
        onChangeLyricsChords({ ...lyricsChords, enabled: !lyricsChords.enabled });
        wakeChrome();
      } else if (e.key === "[") {
        e.preventDefault();
        nudgeLyricOffset(-0.25);
        wakeChrome();
      } else if (e.key === "]") {
        e.preventDefault();
        nudgeLyricOffset(0.25);
        wakeChrome();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, ambienceOpen, selectStageMode, nudgeLyricOffset, wakeChrome, lyricsChords, onChangeLyricsChords]);

  useEffect(() => {
    if (!open || !ambienceOpen) return;
    return registerBackHandler(() => {
      setAmbienceOpen(false);
      return true;
    });
  }, [open, ambienceOpen]);

  if (!rendered) return null;

  const handleGrabDown = (e: React.PointerEvent<HTMLDivElement>) => {
    wakeChrome();
    if (e.button !== 0) return;
    if (
      (e.target as HTMLElement).closest(
        "button, [role='slider'], .stage-lyrics-scroll, .stage-queue-scroll, .stage-interactive, .stage-ambience-menu, .stage-art-frame",
      )
    ) {
      return;
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    dragStartY.current = e.clientY - currentOffsetY.current;
    trackerRef.current.reset(e.clientY);
  };

  const handleGrabMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (chromeIdle) wakeChrome();
    if (dragStartY.current === null) return;
    trackerRef.current.push(e.clientY);
    const raw = e.clientY - dragStartY.current;
    const h = window.innerHeight || 820;
    const bounded = raw < 0 ? rubberband(raw, h * 0.4, 0.55) : raw;
    sheetDriverRef.current?.snap(bounded);
  };

  const handleGrabUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragStartY.current === null) return;
    dragStartY.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    const vy = trackerRef.current.velocity();
    const h = window.innerHeight || 820;
    viewportHRef.current = h;
    const projected = currentOffsetY.current + project(vy, 0.996);
    if (projected > h * 0.28) {
      sheetDriverRef.current?.cancel();
      sheetDriverRef.current = createSpringDriver(currentOffsetY.current, SPRING_GESTURE, (y) => {
        const curH = viewportHRef.current || 820;
        currentOffsetY.current = y;
        if (sheetRef.current) {
          sheetRef.current.style.transform = `translate3d(0, ${y.toFixed(1)}px, 0)`;
          sheetRef.current.style.opacity = `${Math.max(0, 1 - y / curH).toFixed(3)}`;
        }
        if (y >= curH - 4 && !openRef.current) setRendered(false);
      });
      sheetDriverRef.current.setTarget(h, vy);
      onClose();
    } else {
      sheetDriverRef.current?.setTarget(0, vy);
    }
  };

  const handleGrabCancel = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragStartY.current === null) return;
    dragStartY.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    sheetDriverRef.current?.setTarget(0);
  };

  const pctFromClientX = (el: HTMLElement, clientX: number) => {
    const rect = el.getBoundingClientRect();
    return rect.width > 0 ? Math.min(1, Math.max(0, (clientX - rect.left) / rect.width)) : 0;
  };

  const paintStageTooltip = (pct: number | null) => {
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

  const pauseAutoLyricScroll = () => {
    lyricScrollDriverRef.current?.cancel();
    lyricScrollDriverRef.current = null;
    setUserScrolledLyrics(true);
    if (resumeSyncTimerRef.current !== null) {
      window.clearTimeout(resumeSyncTimerRef.current);
    }
    resumeSyncTimerRef.current = window.setTimeout(() => {
      setUserScrolledLyrics(false);
      resumeSyncTimerRef.current = null;
    }, 4500);
  };

  const handleLyricsScroll = () => {
    if (performance.now() < programmaticScrollUntilRef.current) return;
    pauseAutoLyricScroll();
  };

  const handleResumeLyricSync = () => {
    setUserScrolledLyrics(false);
    if (resumeSyncTimerRef.current !== null) {
      window.clearTimeout(resumeSyncTimerRef.current);
      resumeSyncTimerRef.current = null;
    }
    requestAnimationFrame(() => springScrollToActiveLyric());
  };

  const handleCopyLyric = (e: React.MouseEvent, text: string, idx: number) => {
    e.stopPropagation();
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).catch(() => {});
    }
    setCopiedLineIdx(idx);
    if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = window.setTimeout(() => {
      setCopiedLineIdx(null);
      copiedTimerRef.current = null;
    }, 1500);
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

  // GPU-windowed progressive depth-of-field blur: strictly <= 6 lines ever carry CSS filter: blur()
  const lyricDepthClass = (idx: number): string => {
    if (activeLyricIdx < 0) {
      return idx <= 4 ? "stage-lyric-line--idle" : "stage-lyric-line--distant";
    }
    const diff = idx - activeLyricIdx;
    if (diff === 0) return "stage-lyric-line--active";
    if (diff === 1) return "stage-lyric-line--near-1";
    if (diff === 2) return "stage-lyric-line--near-2";
    if (diff === 3) return "stage-lyric-line--near-3";
    if (diff === 4) return "stage-lyric-line--near-4";
    if (diff === -1) return "stage-lyric-line--past-1";
    if (diff === -2) return "stage-lyric-line--past-2";
    return "stage-lyric-line--distant";
  };

  const qVirtualized = queue.length > 36;
  const qStart = qVirtualized ? Math.min(queueRange.start, queue.length) : 0;
  const qEnd = qVirtualized ? Math.min(Math.max(queueRange.end, qStart), queue.length) : queue.length;
  const qVisible = qVirtualized ? queue.slice(qStart, qEnd) : queue;
  const qPadTop = qStart * STAGE_Q_ROW_STRIDE;
  const qPadBottom = Math.max(0, (queue.length - qEnd) * STAGE_Q_ROW_STRIDE);

  return (
    <div
      ref={sheetRef}
      className={`stage-overlay stage-overlay--${stageMode} ${
        zenMode ? "stage-overlay--zen" : ""
      } ${chromeIdle ? "stage-overlay--idle" : ""}`}
      role="dialog"
      aria-label="Fullscreen Stage"
      onPointerDown={handleGrabDown}
      onPointerMove={handleGrabMove}
      onPointerUp={handleGrabUp}
      onPointerCancel={handleGrabCancel}
    >
      {/* Top Floating Corner Chrome (Apple-minimal: Dismiss + Optional Sing Track Pill | Volume Pill + Ambience Popover) */}
      <div className="stage-handle-bar">
        <div className="stage-top-left stage-interactive">
          <button
            type="button"
            className="stage-glass-pill stage-dismiss-btn"
            onClick={onClose}
            aria-label="Minimize fullscreen stage"
            title="Back to Library (Esc / F)"
          >
            <ChevronDown size={16} />
            <span className="stage-dismiss-label">Library</span>
          </button>
          <span className="beta-badge stage-beta-badge">{CADENCE_CHANNEL}</span>

          {stageMode === "sing" && currentTrack && (
            <div className="stage-mini-track">
              <div className="stage-mini-track__art">
                <ArtworkImg
                  rawUrl={currentTrack.artworkUrl}
                  size="thumb"
                  eager
                  alt={currentTrack.title}
                  fallback={<Music size={14} />}
                />
              </div>
              <div className="stage-mini-track__meta">
                <div className="stage-mini-track__title">{currentTrack.title}</div>
                <div className="stage-mini-track__artist">{currentTrack.artist}</div>
              </div>
              <button
                type="button"
                className="stage-mini-track__play"
                onClick={onTogglePlay}
                aria-label={playing ? "Pause" : "Play"}
              >
                {playing ? (
                  <Pause size={14} fill="currentColor" />
                ) : (
                  <Play size={14} fill="currentColor" style={{ marginLeft: 1 }} />
                )}
              </button>
            </div>
          )}
        </div>

        <div className="stage-grab-pill" title="Drag down to dismiss" />

        <div className="stage-top-right stage-interactive">
          {/* Apple Music-style Translucent Volume Pill */}
          <div className="stage-glass-pill stage-vol-pill">
            <button
              type="button"
              className="stage-vol-btn"
              onClick={onToggleMute}
              aria-label={muted ? "Unmute" : "Mute"}
              title="Mute (M)"
            >
              {muted || volume === 0 ? <VolumeX size={15} /> : <Volume2 size={15} />}
            </button>
            <div
              ref={volRef}
              className="volume-track stage-volume-track"
              role="slider"
              tabIndex={0}
              aria-label="Stage Volume"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round((muted ? 0 : volume) * 100)}
              onPointerDown={(e) => {
                if (!volRef.current) return;
                volDraggingRef.current = true;
                volRef.current.setPointerCapture(e.pointerId);
                const nextVol = pctFromClientX(volRef.current, e.clientX);
                applyLiveVolume(nextVol);
                if (muted) onVolumeChange(nextVol);
              }}
              onPointerMove={(e) => {
                if (!volRef.current || !volDraggingRef.current) return;
                applyLiveVolume(pctFromClientX(volRef.current, e.clientX));
              }}
              onPointerUp={(e) => {
                if (!volDraggingRef.current) return;
                volDraggingRef.current = false;
                onVolumeChange(liveVolRef.current);
                if (volRef.current?.hasPointerCapture(e.pointerId)) {
                  volRef.current.releasePointerCapture(e.pointerId);
                }
              }}
              onPointerCancel={(e) => {
                if (!volDraggingRef.current) return;
                volDraggingRef.current = false;
                onVolumeChange(liveVolRef.current);
                if (volRef.current?.hasPointerCapture(e.pointerId)) {
                  volRef.current.releasePointerCapture(e.pointerId);
                }
              }}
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
                }
              }}
            >
              <div className="stage-vol-rail">
                <div
                  ref={volFillRef}
                  className="stage-vol-fill"
                  style={{ transform: `scaleX(${muted ? 0 : volume})` }}
                />
              </div>
            </div>
          </div>

          {/* Single Tidy Ambience & Timing Popover (replaces 5 noisy header pills) */}
          <div ref={ambienceRef} className="stage-ambience-anchor">
            <button
              type="button"
              className={`stage-glass-icon ${ambienceOpen ? "stage-glass-icon--active" : ""}`}
              onClick={() => setAmbienceOpen((v) => !v)}
              aria-label="Stage ambience and lyric timing settings"
              aria-expanded={ambienceOpen}
              title="Stage Ambience, Shaders & Lyric Sync"
            >
              <SlidersHorizontal size={15} />
            </button>

            {ambienceOpen && (
              <div className="stage-ambience-menu" role="menu" aria-label="Stage ambience controls">
                <div className="stage-menu-section">
                  <div className="stage-menu-label">Backdrop</div>
                  <div className="stage-seg-control">
                    <button
                      type="button"
                      className={`stage-seg-btn ${stageBackdropMode === "album-mesh" ? "stage-seg-btn--active" : ""}`}
                      onClick={() => onSetStageBackdropMode("album-mesh")}
                    >
                      <Disc3 size={13} />
                      <span>Album Mesh</span>
                    </button>
                    <button
                      type="button"
                      className={`stage-seg-btn ${stageBackdropMode === "shader" ? "stage-seg-btn--active" : ""}`}
                      onClick={() => onSetStageBackdropMode("shader")}
                    >
                      <Sparkles size={13} />
                      <span>Shader</span>
                    </button>
                  </div>
                </div>

                {stageBackdropMode === "shader" && (
                  <div className="stage-menu-section">
                    <div className="stage-menu-row">
                      <button type="button" className="stage-menu-action" onClick={onCycleShader}>
                        <Sparkles size={13} />
                        <span>Shader: {activeShaderName}</span>
                      </button>
                    </div>
                    <div className="stage-menu-row">
                      <button type="button" className="stage-menu-action" onClick={onCycleTheme}>
                        <Palette size={13} />
                        <span>Theme: {activeThemeName}</span>
                      </button>
                    </div>
                    <div className="stage-menu-row">
                      <button
                        type="button"
                        className={`stage-menu-action ${stageMatchCover ? "stage-menu-action--active" : ""}`}
                        onClick={onToggleStageMatchCover}
                      >
                        <Droplets size={13} />
                        <span>Match Cover Palette</span>
                        <span className="stage-menu-state">{stageMatchCover ? "On" : "Off"}</span>
                      </button>
                    </div>
                  </div>
                )}

                <div className="stage-menu-section">
                  <div className="stage-menu-label">
                    <span>Lyric Sync Offset</span>
                    <span className="mono-num">
                      {lyricOffsetSec > 0 ? `+${lyricOffsetSec.toFixed(2)}s` : `${lyricOffsetSec.toFixed(2)}s`}
                    </span>
                  </div>
                  <div className="stage-offset-row">
                    <button
                      type="button"
                      className="stage-offset-btn"
                      onClick={() => nudgeLyricOffset(-0.25)}
                      aria-label="Delay lyrics by 0.25 seconds"
                      title="Delay lyrics (-0.25s, [)"
                    >
                      <Minus size={13} />
                      <span className="mono-num">0.25s</span>
                    </button>
                    <button
                      type="button"
                      className="stage-offset-btn"
                      onClick={resetLyricOffset}
                      disabled={Math.abs(lyricOffsetSec) < 0.01}
                      aria-label="Reset lyric offset"
                      title="Reset to 0.00s"
                    >
                      <RotateCcw size={12} />
                    </button>
                    <button
                      type="button"
                      className="stage-offset-btn"
                      onClick={() => nudgeLyricOffset(0.25)}
                      aria-label="Advance lyrics by 0.25 seconds"
                      title="Advance lyrics (+0.25s, ])"
                    >
                      <Plus size={13} />
                      <span className="mono-num">0.25s</span>
                    </button>
                  </div>
                </div>

                <div className="stage-menu-section">
                  <div className="stage-menu-row">
                    <button
                      type="button"
                      className={`stage-menu-action ${lyricsChords.enabled ? "stage-menu-action--active" : ""}`}
                      onClick={() =>
                        onChangeLyricsChords({ ...lyricsChords, enabled: !lyricsChords.enabled })
                      }
                      title="Toggle Chord Mode in Lyrics (G)"
                    >
                      <Guitar size={13} />
                      <span>Chord Mode in Lyrics</span>
                      <span className="stage-menu-state">{lyricsChords.enabled ? "On" : "Off"}</span>
                    </button>
                  </div>
                  <div className="stage-menu-row">
                    <button
                      type="button"
                      className={`stage-menu-action ${showHairlineViz ? "stage-menu-action--active" : ""}`}
                      onClick={() => setShowHairlineViz((v) => !v)}
                    >
                      <Radio size={13} />
                      <span>Hairline Spectrum</span>
                      <span className="stage-menu-state">{showHairlineViz ? "On" : "Off"}</span>
                    </button>
                  </div>
                  <div className="stage-menu-row">
                    <button
                      type="button"
                      className={`stage-menu-action ${shaderPaused ? "stage-menu-action--active" : ""}`}
                      onClick={onToggleShaderPause}
                    >
                      {shaderPaused ? <Play size={13} /> : <Pause size={13} />}
                      <span>{shaderPaused ? "Resume Motion" : "Pause Motion"}</span>
                    </button>
                  </div>
                  <div className="stage-menu-row">
                    <button
                      type="button"
                      className={`stage-menu-action ${zenMode ? "stage-menu-action--active" : ""}`}
                      onClick={() => setZenMode((v) => !v)}
                    >
                      <Eye size={13} />
                      <span>Zen Focus Mode</span>
                      <span className="stage-menu-state">{zenMode ? "On" : "Off"}</span>
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Main Workspace: Split (Artwork + Lyrics/Queue), Cinema Hero, or Sing Focus */}
      <div
        className={`stage-workspace ${
          stageMode === "sing"
            ? "stage-workspace--sing"
            : isSplitMode
              ? "stage-workspace--split"
              : "stage-workspace--hero"
        }`}
      >
        {/* Left / Center Artwork & Borderless Apple-Clean Controls */}
        {stageMode !== "sing" && (
          <section className="stage-hero-col">
            <div
              className={`stage-art-frame ${playing ? "stage-art-frame--playing" : "stage-art-frame--paused"}`}
              onPointerDown={(e) => {
                if (e.pointerType !== "touch") return;
                artSwipeRef.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
              }}
              onPointerUp={(e) => {
                const start = artSwipeRef.current;
                artSwipeRef.current = null;
                if (!start || start.id !== e.pointerId) return;
                const dx = e.clientX - start.x;
                const dy = e.clientY - start.y;
                if (Math.abs(dx) > 56 && Math.abs(dx) > Math.abs(dy) * 1.4) {
                  if (dx < 0) onNext();
                  else onPrev();
                }
              }}
              onPointerCancel={() => {
                artSwipeRef.current = null;
              }}
            >
              <div ref={artPulseRef} className="stage-artwork">
                <ArtworkImg
                  rawUrl={currentTrack?.artworkUrl}
                  size="stage"
                  eager
                  alt={currentTrack?.title || "Album art"}
                  fallback={<Music size={76} style={{ color: "var(--ink-muted)" }} />}
                />
              </div>
            </div>

            <div className="stage-meta-block">
              <div className="stage-meta-head">
                <div style={{ minWidth: 0, flex: 1 }}>
                  <h2 className="stage-meta-title">
                    {currentTrack ? currentTrack.title : "Nothing playing"}
                  </h2>
                  <div className="stage-meta-artist">
                    {currentTrack ? (
                      <>
                        <span>{currentTrack.artist}</span>
                        {currentTrack.album ? <span>{` — ${currentTrack.album}`}</span> : null}
                      </>
                    ) : (
                      "Pick any track from Discover or your stats.fm library"
                    )}
                  </div>
                </div>

                {currentTrack && (
                  <button
                    type="button"
                    className={`stage-fav-btn ${isFavorite ? "stage-fav-btn--active" : ""}`}
                    onClick={onToggleFavorite}
                    aria-label={isFavorite ? "Remove from favorites" : "Add to favorites"}
                    title={isFavorite ? "Remove favorite" : "Favorite"}
                  >
                    <Heart size={19} fill={isFavorite ? "currentColor" : "none"} />
                  </button>
                )}
              </div>

              {currentTrack && (
                <div className="stage-meta-badges">
                  <button
                    type="button"
                    className="stage-source-pill"
                    onClick={onOpenSources}
                    title="Switch audio source or quality"
                  >
                    <Radio size={11} />
                    <span>{activeQualityLabel || providerLabel(currentTrack.provider)}</span>
                  </button>
                  {sleepRemainingSec !== null && (
                    <button
                      type="button"
                      className="stage-source-pill"
                      onClick={onCycleSleepTimer}
                      title="Cycle sleep timer"
                    >
                      <span className="mono-num">Sleep {formatClock(sleepRemainingSec, false)}</span>
                    </button>
                  )}
                </div>
              )}

              {stageMode === "cinema" && (
                <div ref={whisperRef} className="stage-lyric-whisper" aria-live="polite" />
              )}
            </div>

            {showHairlineViz && !zenMode && (
              <canvas
                ref={vizCanvasRef}
                width={260}
                height={20}
                className="stage-hairline-viz"
                aria-hidden="true"
              />
            )}

            {/* Borderless Floating Scrub + Transport (Zero Heavy Card Box) */}
            <div className="stage-controls-seamless stage-interactive">
              <div className="stage-scrub-block">
                <div
                  ref={scrubRef}
                  className={`scrub-track stage-scrub-track ${scrubDragging ? "scrub-track--dragging" : ""}`}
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
                    setScrubDragging(true);
                    paintStageTooltip(next);
                    paintStageProgress(audio.getCurrentTime(), next);
                  }}
                  onPointerMove={(e) => {
                    if (!scrubRef.current) return;
                    const next = pctFromClientX(scrubRef.current, e.clientX);
                    paintStageTooltip(next);
                    if (dragPctRef.current !== null) {
                      dragPctRef.current = next;
                      paintStageProgress(audio.getCurrentTime(), next);
                    }
                  }}
                  onPointerUp={(e) => {
                    if (!scrubRef.current || dragPctRef.current === null) return;
                    const next = pctFromClientX(scrubRef.current, e.clientX);
                    dragPctRef.current = null;
                    setScrubDragging(false);
                    paintStageTooltip(null);
                    onSeek(next * totalSec);
                    paintStageProgress(next * totalSec, null);
                    if (scrubRef.current.hasPointerCapture(e.pointerId)) {
                      scrubRef.current.releasePointerCapture(e.pointerId);
                    }
                  }}
                  onPointerCancel={(e) => {
                    dragPctRef.current = null;
                    setScrubDragging(false);
                    paintStageTooltip(null);
                    paintStageProgress(audio.getCurrentTime(), null);
                    if (scrubRef.current?.hasPointerCapture(e.pointerId)) {
                      scrubRef.current.releasePointerCapture(e.pointerId);
                    }
                  }}
                  onPointerLeave={() => {
                    if (dragPctRef.current === null) paintStageTooltip(null);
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
                  <div className="stage-scrub-rail">
                    <div ref={scrubFillRef} className="stage-scrub-fill" />
                  </div>
                  <div ref={scrubThumbRef} className="stage-scrub-thumb" />
                  <div ref={scrubTooltipRef} className="scrub-tooltip" style={{ display: "none" }} />
                </div>

                <div className="stage-scrub-times">
                  <span ref={elapsedRef} className="stage-time-label">0:00</span>
                  <button
                    type="button"
                    className="stage-time-toggle"
                    onClick={() => setShowRemaining((v) => !v)}
                    title="Toggle remaining vs total duration"
                  >
                    <span ref={endClockRef} className="stage-time-label">
                      {totalSec > 0
                        ? showRemaining
                          ? `-${formatClock(totalSec, false)}`
                          : formatClock(totalSec, false)
                        : currentTrack?.provider === "radio"
                          ? "LIVE"
                          : "0:00"}
                    </span>
                  </button>
                </div>
              </div>

              <div className="stage-transport-buttons">
                <button
                  type="button"
                  className={`stage-ctrl-btn ${shuffle ? "stage-ctrl-btn--active" : ""}`}
                  onClick={onToggleShuffle}
                  aria-label="Shuffle"
                  title="Shuffle"
                >
                  <Shuffle size={17} />
                </button>
                <button
                  type="button"
                  className="stage-ctrl-btn stage-ctrl-btn--skip"
                  onClick={onPrev}
                  aria-label="Previous"
                  title="Previous (P)"
                >
                  <SkipBack size={23} fill="currentColor" />
                </button>
                <button
                  type="button"
                  className="stage-play-btn"
                  onClick={onTogglePlay}
                  aria-label={playing ? "Pause" : "Play"}
                  title={playing ? "Pause (Space)" : "Play (Space)"}
                >
                  {buffering ? (
                    <span className="stage-spinner" />
                  ) : playing ? (
                    <Pause size={26} fill="currentColor" />
                  ) : (
                    <Play size={26} fill="currentColor" style={{ marginLeft: 3 }} />
                  )}
                </button>
                <button
                  type="button"
                  className="stage-ctrl-btn stage-ctrl-btn--skip"
                  onClick={onNext}
                  aria-label="Next"
                  title="Next (N)"
                >
                  <SkipForward size={23} fill="currentColor" />
                </button>
                <button
                  type="button"
                  className={`stage-ctrl-btn ${repeat !== "off" ? "stage-ctrl-btn--active" : ""}`}
                  onClick={onCycleRepeat}
                  aria-label="Repeat"
                  title={`Repeat: ${repeat}`}
                >
                  {repeat === "one" ? <Repeat1 size={17} /> : <Repeat size={17} />}
                </button>
              </div>
            </div>
          </section>
        )}

        {/* Right / Full-Bleed Pane: Apple Music+ Lyrics OR Virtualized Queue */}
        {stageMode !== "cinema" && (
          <section
            className={`stage-side-pane ${stageMode === "sing" ? "stage-side-pane--sing" : ""}`}
            aria-label={stageMode === "queue" ? "Up Next Queue" : "Synced Lyrics"}
          >
            {stageMode !== "queue" ? (
              <div className="stage-lyrics-wrap">
                <div
                  ref={lyricsScrollRef}
                  className={`stage-lyrics-scroll ${userScrolledLyrics ? "stage-lyrics-scroll--clear" : ""}`}
                  onScroll={handleLyricsScroll}
                  onWheel={pauseAutoLyricScroll}
                  onTouchStart={pauseAutoLyricScroll}
                >
                  {lyricsChords.enabled && currentTrack && currentTrack.provider !== "radio" ? (
                    <ChordLyricsPane
                      variant="stage"
                      trackId={currentTrack.id}
                      trackTitle={currentTrack.title}
                      trackArtist={currentTrack.artist}
                      config={lyricsChords}
                      chordChart={chordChart}
                      chordLoading={chordLoading}
                      chordError={chordError}
                      lyrics={lyrics}
                      lyricsLoading={lyricsLoading}
                      syncedLines={syncedLines}
                      activeLyricIdx={activeLyricIdx}
                      lyricOffsetSec={lyricOffsetSec}
                      introWaiting={introWaiting}
                      copiedLineIdx={copiedLineIdx}
                      activeLyricRef={activeLyricRef}
                      lyricDepthClass={lyricDepthClass}
                      onSeek={(sec) => {
                        setUserScrolledLyrics(false);
                        lyricScrollDriverRef.current?.cancel();
                        onSeek(sec);
                      }}
                      onCopyLyric={handleCopyLyric}
                      onChangeConfig={onChangeLyricsChords}
                      onSelectVersion={onSelectChordVersion}
                      onSearchCustomChart={onSearchCustomChordChart}
                    />
                  ) : lyricsLoading ? (
                    <div className="stage-pane-empty">
                      <div className="stage-lyric-dots" aria-label="Loading lyrics">
                        <span />
                        <span />
                        <span />
                      </div>
                      <div style={{ marginTop: 10 }}>Loading synced lyrics…</div>
                    </div>
                  ) : lyrics?.instrumental ? (
                    <div className="stage-pane-empty">
                      <div style={{ fontSize: 24, fontWeight: 800, color: "var(--stage-ink)", marginBottom: 8 }}>
                        Instrumental
                      </div>
                      <div>Enjoy the live stage backdrop.</div>
                    </div>
                  ) : syncedLines.length > 0 ? (
                    <div className="stage-lyrics-list">
                      {introWaiting && (
                        <div className="stage-lyric-dots" aria-label="Instrumental intro">
                          <span />
                          <span />
                          <span />
                        </div>
                      )}
                      {syncedLines.map((line, idx) => {
                        const isActive = idx === activeLyricIdx;
                        const showInterlude = Boolean(line.interludeBeforeSec && idx > 0);
                        return (
                          <div key={`${line.timeSec}-${idx}`} className="stage-lyric-item">
                            {showInterlude && (
                              <div
                                className={`stage-lyric-dots stage-lyric-dots--mid ${
                                  idx === activeLyricIdx + 1 ? "stage-lyric-dots--live" : ""
                                }`}
                                aria-hidden="true"
                              >
                                <span />
                                <span />
                                <span />
                              </div>
                            )}
                            <div
                              ref={isActive ? (activeLyricRef as RefObject<HTMLDivElement | null>) : undefined}
                              role="button"
                              tabIndex={0}
                              className={`stage-lyric-line ${lyricDepthClass(idx)}`}
                              onClick={() => {
                                setUserScrolledLyrics(false);
                                lyricScrollDriverRef.current?.cancel();
                                onSeek(Math.max(0, line.timeSec - lyricOffsetSec));
                              }}
                              onKeyDown={(e) => {
                                if (e.target !== e.currentTarget) return;
                                if (e.key === "Enter" || e.key === " ") {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  setUserScrolledLyrics(false);
                                  lyricScrollDriverRef.current?.cancel();
                                  onSeek(Math.max(0, line.timeSec - lyricOffsetSec));
                                }
                              }}
                            >
                              {isActive ? (
                                <span ref={activeWordsWrapRef} className="stage-lyric-text stage-lyric-text--active">
                                  {line.words.map((w, wi) => (
                                    <span key={wi} className="stage-word">
                                      {w.text}
                                      {wi < line.words.length - 1 ? " " : ""}
                                    </span>
                                  ))}
                                </span>
                              ) : (
                                <span className="stage-lyric-text">{line.text}</span>
                              )}

                              <span className="stage-lyric-meta">
                                <span className="stage-lyric-time mono-num">
                                  {formatClock(line.timeSec, false)}
                                </span>
                                <button
                                  type="button"
                                  className="stage-lyric-copy"
                                  onClick={(e) => handleCopyLyric(e, line.text, idx)}
                                  title="Copy lyric line"
                                  aria-label="Copy lyric line"
                                >
                                  {copiedLineIdx === idx ? <Check size={13} /> : <Copy size={13} />}
                                </button>
                              </span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : lyrics?.plainLyrics ? (
                    <pre className="stage-plain-lyrics">{lyrics.plainLyrics}</pre>
                  ) : lyricsError ? (
                    <div className="stage-pane-empty">
                      <div style={{ fontSize: 22, fontWeight: 800, color: "var(--stage-ink)", marginBottom: 8 }}>
                        Couldn&rsquo;t load lyrics
                      </div>
                      <div style={{ marginBottom: 18 }}>
                        {lyricsError}
                      </div>
                      <div style={{ display: "flex", gap: 10, flexWrap: "wrap", justifyContent: "center" }}>
                        {onRetryLyrics && (
                          <button
                            type="button"
                            className="stage-glass-pill"
                            onClick={onRetryLyrics}
                          >
                            <RotateCcw size={14} />
                            <span>Retry Lyrics</span>
                          </button>
                        )}
                        <button
                          type="button"
                          className="stage-glass-pill"
                          onClick={() => selectStageMode("cinema")}
                        >
                          <Disc3 size={14} />
                          <span>Cinema Focus</span>
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="stage-pane-empty">
                      <div style={{ fontSize: 22, fontWeight: 800, color: "var(--stage-ink)", marginBottom: 8 }}>
                        No lyrics indexed yet
                      </div>
                      <div style={{ marginBottom: 18 }}>
                        Switch to Cinema focus or enjoy the live album backdrop.
                      </div>
                      <button
                        type="button"
                        className="stage-glass-pill"
                        onClick={() => selectStageMode("cinema")}
                      >
                        <Disc3 size={14} />
                        <span>Cinema Focus</span>
                      </button>
                    </div>
                  )}
                </div>

                {userScrolledLyrics && syncedLines.length > 0 && (
                  <button
                    type="button"
                    className="stage-sync-pill"
                    onClick={handleResumeLyricSync}
                  >
                    <AlignLeft size={13} />
                    <span>Resume Sync</span>
                  </button>
                )}
              </div>
            ) : (
              <div className="stage-queue-wrap stage-interactive">
                <div className="stage-queue-header">
                  <div>
                    <div style={{ fontWeight: 800, fontSize: 18, letterSpacing: "-0.02em" }}>Up Next</div>
                    <div style={{ fontSize: 12.5, color: "var(--stage-ink-muted)" }}>
                      {queue.length} {queue.length === 1 ? "track" : "tracks"} in queue
                    </div>
                  </div>
                  <button
                    type="button"
                    className={`stage-glass-pill ${autoRadio ? "stage-glass-pill--active" : ""}`}
                    onClick={onToggleAutoRadio}
                  >
                    <Radio size={13} />
                    <span>Auto-Radio {autoRadio ? "On" : "Off"}</span>
                  </button>
                </div>

                {queue.length === 0 ? (
                  <div className="stage-pane-empty">Queue is empty. Play any chart or playlist to fill Up Next.</div>
                ) : (
                  <div ref={queueScrollRef} className="stage-queue-scroll" role="list">
                    <div
                      className="stage-queue-inner"
                      style={
                        qPadTop > 0 || qPadBottom > 0
                          ? { paddingTop: qPadTop, paddingBottom: qPadBottom }
                          : undefined
                      }
                    >
                      {qVisible.map((track, offset) => {
                        const idx = qStart + offset;
                        const isCurrent = idx === queueIndex;
                        return (
                          <button
                            key={`${track.id}-stageq-${idx}`}
                            type="button"
                            role="listitem"
                            className={`stage-queue-row ${isCurrent ? "stage-queue-row--active" : ""}`}
                            onClick={() => onPlayQueueIndex(idx)}
                          >
                            <div className="stage-queue-art">
                              <ArtworkImg
                                rawUrl={track.artworkUrl}
                                size="thumb"
                                fallback={<Music size={15} />}
                              />
                            </div>
                            <div style={{ minWidth: 0, flex: 1, textAlign: "left" }}>
                              <div className="track-title" style={{ fontSize: 13.5, color: "var(--stage-ink)" }}>
                                {track.title}
                              </div>
                              <div className="track-artist" style={{ fontSize: 12, color: "var(--stage-ink-muted)" }}>
                                {track.artist}
                              </div>
                            </div>
                            {isCurrent && playing ? (
                              <span className="eq-bars" aria-label="Playing">
                                <span />
                                <span />
                                <span />
                              </span>
                            ) : (
                              <span className="mono-num" style={{ fontSize: 11.5, color: "var(--stage-ink-muted)" }}>
                                {track.durationMs > 0 ? formatClock(track.durationMs, true) : "—"}
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            )}
          </section>
        )}
      </div>

      {/* Bottom-Right Apple-Style Compact Liquid Glass Mode Dock */}
      <div className="stage-bottom-dock stage-interactive" role="tablist" aria-label="Stage view modes">
        <button
          type="button"
          role="tab"
          aria-selected={stageMode === "lyrics"}
          className={`stage-dock-btn ${stageMode === "lyrics" ? "stage-dock-btn--active" : ""}`}
          onClick={() => selectStageMode("lyrics")}
          title="Synced Lyrics Split (L)"
          aria-label="Lyrics Split"
        >
          <AlignLeft size={15} />
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={stageMode === "sing"}
          className={`stage-dock-btn ${stageMode === "sing" ? "stage-dock-btn--active" : ""}`}
          onClick={() => selectStageMode("sing")}
          title="Sing Fullscreen Lyrics Focus (S)"
          aria-label="Sing Lyrics Focus"
        >
          <Maximize2 size={14} />
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={stageMode === "queue"}
          className={`stage-dock-btn ${stageMode === "queue" ? "stage-dock-btn--active" : ""}`}
          onClick={() => selectStageMode("queue")}
          title="Up Next Queue (Q)"
          aria-label="Up Next Queue"
        >
          <ListOrdered size={15} />
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={stageMode === "cinema"}
          className={`stage-dock-btn ${stageMode === "cinema" ? "stage-dock-btn--active" : ""}`}
          onClick={() => selectStageMode("cinema")}
          title="Cinema Artwork Focus (C)"
          aria-label="Cinema Artwork Focus"
        >
          <Disc3 size={15} />
        </button>
      </div>
    </div>
  );
});
