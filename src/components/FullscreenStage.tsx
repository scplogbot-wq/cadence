import { lazy, memo, RefObject, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlignLeft, Check, ChevronDown, Copy, Disc3, Droplets, Eye, FileMusic, Guitar, Heart, ListOrdered,
  Maximize2, Minus, Music, Palette, Pause, Play, Plus, Radio, Repeat, Repeat1, RotateCcw,
  Shuffle, SkipBack, SkipForward, SlidersHorizontal, Sparkles, Volume2, VolumeX,
} from "lucide-react";
import { ChordChartData, LyricsChordConfig, LyricsData, SheetMusicData, Track } from "../api/bridge";
import { AudioAnalysisFrame, AudioEngine } from "../audio/AudioEngine";
import { useDialogFocus } from "../hooks/useDialogFocus";
import { usePresence } from "../hooks/usePresence";
import { useSleepRemainingSec } from "../hooks/useSleepTimer";
import { ArtworkImg } from "./ArtworkImg";
import { ChordLyricsPane } from "./ChordLyricsPane";
import {
  createSpringDriver, prefersReducedMotion, project, rubberband, SPRING_GESTURE, SPRING_SETTLE,
  SpringConfig, SpringDriverHandle, VelocityTracker,
} from "../motion/spring";
import {
  findActiveLyricIndex, formatClock, LYRIC_LEAD_SEC, LYRIC_OFFSET_MAX_SEC,
  parseSyncedLyrics, providerLabel, readSavedLyricOffset, writeSavedLyricOffset,
} from "../utils/format";

const SheetMusicPane = lazy(() => import("./SheetMusicPane").then((m) => ({ default: m.SheetMusicPane })));

export type StageMode = "lyrics" | "sheet" | "sing" | "queue" | "cinema";
export type StageBackdropMode = "album-mesh" | "shader";

interface FullscreenStageProps {
  audio: AudioEngine; open: boolean; onClose: () => void; currentTrack: Track | null;
  activeQualityLabel: string; playing: boolean; buffering: boolean; duration: number;
  volume: number; muted: boolean; shuffle: boolean; repeat: "off" | "all" | "one";
  isFavorite: boolean; proxyBase: string; activeThemeName: string; activeShaderName: string;
  shaderPaused: boolean; stageBackdropMode: StageBackdropMode; stageMatchCover: boolean;
  lyrics: LyricsData | null; lyricsLoading?: boolean; lyricsSettled?: boolean; lyricsError?: string | null;
  lyricsChords: LyricsChordConfig; chordChart: ChordChartData | null; chordLoading: boolean;
  chordError: string | null; sheetData?: SheetMusicData | null; sheetLoading?: boolean; sheetError?: string | null;
  queue: Track[]; queueIndex: number; autoRadio: boolean;
  registerVisualTick: (cb: ((frame: AudioAnalysisFrame) => void) | null) => void;
  getAudioFrame: () => AudioAnalysisFrame; onTogglePlay: () => void; onNext: () => void; onPrev: () => void;
  onSeek: (seconds: number) => void; onVolumeChange: (val: number) => void; onToggleMute: () => void;
  onToggleShuffle: () => void; onCycleRepeat: () => void; onToggleFavorite: () => void;
  onOpenSources: () => void; onPlayQueueIndex: (index: number) => void; onToggleAutoRadio: () => void;
  onCycleSleepTimer: () => void; onCycleTheme: () => void; onCycleShader: () => void;
  onToggleShaderPause: () => void; onSetStageBackdropMode: (mode: StageBackdropMode) => void;
  onToggleStageMatchCover: () => void; onRetryLyrics?: () => void;
  onChangeLyricsChords: (next: LyricsChordConfig) => void; onSelectChordVersion: (url: string) => void;
  onSearchCustomChordChart: (query: string) => void;
  onSelectSheetVersion?: (url: string) => void; onSearchCustomSheet?: (query: string) => void;
  onOpenLocalScore?: () => Promise<void>; onRetrySheet?: () => void;
  modalOpen?: boolean;
}

const SPRING_LYRIC_SCROLL: SpringConfig = { dampingRatio: 0.95, response: 0.46 };
const STAGE_Q_STRIDE = 58, STAGE_Q_OVERSCAN = 6;
const pctX = (el: HTMLElement, x: number) => { const r = el.getBoundingClientRect(); return r.width > 0 ? Math.min(1, Math.max(0, (x - r.left) / r.width)) : 0; };
const readOffset = readSavedLyricOffset;
const writeOffset = writeSavedLyricOffset;

const STAGE_TABS: Array<{ id: StageMode; title: string; aria: string; icon: typeof AlignLeft; size: number }> = [
  { id: "lyrics", title: "Synced Lyrics & Chords (L)", aria: "Lyrics & Chords", icon: AlignLeft, size: 15 },
  { id: "sheet", title: "Sheet Music & Guitar Tabs (B)", aria: "Sheet Music & Tabs", icon: FileMusic, size: 15 },
  { id: "sing", title: "Sing Fullscreen Lyrics Focus (S)", aria: "Sing Lyrics Focus", icon: Maximize2, size: 14 },
  { id: "queue", title: "Up Next Queue (Q)", aria: "Up Next Queue", icon: ListOrdered, size: 15 },
  { id: "cinema", title: "Cinema Artwork Focus (C)", aria: "Cinema Artwork Focus", icon: Disc3, size: 15 },
];

export const FullscreenStage = memo(function FullscreenStage(p: FullscreenStageProps) {
  const {
    audio, open, onClose, currentTrack, activeQualityLabel, playing, buffering, duration,
    volume, muted, shuffle, repeat, isFavorite, activeThemeName, activeShaderName, shaderPaused,
    stageBackdropMode, stageMatchCover, lyrics, lyricsLoading = false, lyricsSettled = !lyricsLoading,
    lyricsError = null, lyricsChords, chordChart, chordLoading, chordError,
    sheetData = null, sheetLoading = false, sheetError = null,
    queue, queueIndex, autoRadio,
    registerVisualTick, onTogglePlay, onNext, onPrev, onSeek, onVolumeChange,
    onToggleMute, onToggleShuffle, onCycleRepeat, onToggleFavorite, onOpenSources, onPlayQueueIndex,
    onToggleAutoRadio, onCycleSleepTimer, onCycleTheme, onCycleShader, onToggleShaderPause,
    onSetStageBackdropMode, onToggleStageMatchCover, onRetryLyrics, onChangeLyricsChords,
    onSelectChordVersion, onSearchCustomChordChart,
    onSelectSheetVersion, onSearchCustomSheet, onOpenLocalScore, onRetrySheet,
    modalOpen = false,
  } = p;
  const sleepRemainingSec = useSleepRemainingSec();

  const sheetRef = useRef<HTMLDivElement | null>(null);
  const artPulseRef = useRef<HTMLDivElement | null>(null);
  const vizCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const scrubRef = useRef<HTMLDivElement | null>(null);
  const scrubFillRef = useRef<HTMLDivElement | null>(null);
  const scrubThumbRef = useRef<HTMLDivElement | null>(null);
  const scrubTooltipRef = useRef<HTMLDivElement | null>(null);
  const hairlineInkRef = useRef("#ffffff");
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
  const ambienceBtnRef = useRef<HTMLButtonElement | null>(null);

  const sheetDriverRef = useRef<SpringDriverHandle | null>(null);
  const lyricScrollDriverRef = useRef<SpringDriverHandle | null>(null);
  const trackerRef = useRef(new VelocityTracker());
  const dragStartY = useRef<number | null>(null);
  const sheetPointerIdRef = useRef<number | null>(null);
  const scrubPointerIdRef = useRef<number | null>(null);
  const volPointerIdRef = useRef<number | null>(null);
  const currentOffsetY = useRef(0);
  const viewportHRef = useRef(typeof window !== "undefined" ? window.innerHeight || 820 : 820);
  const dragPctRef = useRef<number | null>(null);
  const volDragRef = useRef(false);
  const liveVolRef = useRef(muted ? 0 : volume);
  const lastSecRef = useRef(-1);
  const wordCacheRef = useRef<{ wrap: HTMLElement | null; lines: unknown; idx: number; op: number[]; lift: number[] }>({
    wrap: null,
    lines: null,
    idx: -1,
    op: [],
    lift: [],
  });
  const progScrollUntilRef = useRef(0);
  const timersRef = useRef<{ resume: number | null; idle: number | null; copied: number | null }>({ resume: null, idle: null, copied: null });
  const manualModeRef = useRef(false);
  const swipeClosingRef = useRef(false);

  const [rendered, setRendered] = useState(open);
  const [stageMode, setStageMode] = useState<StageMode>("lyrics");
  const [zenMode, setZenMode] = useState(false);
  const [chromeIdle, setChromeIdle] = useState(false);
  const [ambienceOpen, setAmbienceOpen] = useState(false);
  const { mounted: ambienceMounted, state: ambienceState } = usePresence(ambienceOpen, 170);
  const [showHairlineViz, setShowHairlineViz] = useState(false);
  const [showRemaining, setShowRemaining] = useState(true);
  const [lyricOffsetSec, setLyricOffsetSec] = useState(() => readOffset(currentTrack?.id));
  const [activeLyricIdx, setActiveLyricIdx] = useState(-1);
  const [introWaiting, setIntroWaiting] = useState(false);
  const [userScrolledLyrics, setUserScrolledLyrics] = useState(false);
  const [copiedLineIdx, setCopiedLineIdx] = useState<number | null>(null);
  const [scrubDragging, setScrubDragging] = useState(false);
  const [queueRange, setQueueRange] = useState({ start: 0, end: Math.min(queue.length, 24) });

  const totalSec = duration > 0 ? duration : currentTrack ? currentTrack.durationMs / 1000 : 0;
  const syncedLines = useMemo(() => parseSyncedLyrics(lyrics?.syncedLyrics), [lyrics?.syncedLyrics]);
  const live = useRef({ open, showRemaining, lyricOffsetSec, activeLyricIdx, stageMode, totalSec, syncedLines });
  live.current = { open, showRemaining, lyricOffsetSec, activeLyricIdx, stageMode, totalSec, syncedLines };

  const isLyricsVisible = stageMode === "lyrics" || stageMode === "sing";
  const isSheetVisible = stageMode === "sheet" || (stageMode === "lyrics" && lyricsChords.enabled && (lyricsChords.notationMode || "chords") !== "chords");
  const isSplitMode = stageMode === "lyrics" || stageMode === "sheet" || stageMode === "queue";

  useEffect(() => {
    setLyricOffsetSec(readOffset(currentTrack?.id));
    setUserScrolledLyrics(false); setCopiedLineIdx(null);
    lyricScrollDriverRef.current?.cancel(); lyricScrollDriverRef.current = null;
    if (timersRef.current.resume !== null) { window.clearTimeout(timersRef.current.resume); timersRef.current.resume = null; }
    if (lyricsScrollRef.current) { progScrollUntilRef.current = performance.now() + 250; lyricsScrollRef.current.scrollTop = 0; }
  }, [currentTrack?.id]);

  useEffect(() => {
    const onOffsetEvt = (ev: Event) => {
      const detail = (ev as CustomEvent<{ trackId?: string; sec?: number }>).detail;
      if (detail?.trackId && detail.trackId === currentTrack?.id && typeof detail.sec === "number" && Number.isFinite(detail.sec)) {
        setLyricOffsetSec(detail.sec);
      }
    };
    const onClosePopovers = () => setAmbienceOpen(false);
    window.addEventListener("cadence-lyric-offset", onOffsetEvt);
    window.addEventListener("cadence-close-popovers", onClosePopovers);
    return () => {
      window.removeEventListener("cadence-lyric-offset", onOffsetEvt);
      window.removeEventListener("cadence-close-popovers", onClosePopovers);
    };
  }, [currentTrack?.id]);

  useEffect(() => { if (!open) manualModeRef.current = false; }, [open]);

  useEffect(() => {
    if (!open || manualModeRef.current) return;
    if (lyricsChords.enabled && (lyricsChords.notationMode || "chords") !== "chords") {
      setStageMode("sheet");
      return;
    }
    if (lyricsLoading) return;
    const hasPlain = Boolean(lyrics?.plainLyrics?.trim());
    if (syncedLines.length > 0 || hasPlain || lyricsChords.enabled) {
      setStageMode((m) => (m === "cinema" ? "lyrics" : m));
    } else if (lyricsSettled && !lyricsError && (!hasPlain || lyrics?.instrumental)) {
      setStageMode((m) => (m === "lyrics" || m === "sing" ? "cinema" : m));
    }
  }, [open, lyricsLoading, lyricsSettled, lyricsError, syncedLines.length, lyrics?.plainLyrics, lyrics?.instrumental, lyricsChords.enabled, lyricsChords.notationMode]);

  const selectMode = useCallback((next: StageMode) => {
    manualModeRef.current = true;
    setStageMode(next);
    if (next === "sheet") {
      const curMode = lyricsChords.notationMode || "chords";
      onChangeLyricsChords({ ...lyricsChords, enabled: true, notationMode: curMode === "chords" ? "sheet" : curMode });
    } else if (next === "lyrics" && lyricsChords.enabled && lyricsChords.notationMode !== "chords") {
      onChangeLyricsChords({ ...lyricsChords, notationMode: "chords" });
    }
  }, [lyricsChords, onChangeLyricsChords]);
  const nudgeOffset = useCallback((delta: number) => {
    setLyricOffsetSec((prev) => {
      const next = Math.max(-LYRIC_OFFSET_MAX_SEC, Math.min(LYRIC_OFFSET_MAX_SEC, Math.round((prev + delta) * 4) / 4));
      writeOffset(currentTrack?.id, next);
      return next;
    });
  }, [currentTrack?.id]);
  const resetOffset = useCallback(() => { setLyricOffsetSec(0); writeOffset(currentTrack?.id, 0); }, [currentTrack?.id]);

  useEffect(() => {
    if (!rendered || stageMode !== "queue") return;
    const scroller = queueScrollRef.current;
    if (!scroller) return;
    if (queue.length <= 36) return setQueueRange({ start: 0, end: queue.length });
    let raf = 0;
    const update = () => {
      raf = 0;
      const start = Math.max(0, Math.floor(scroller.scrollTop / STAGE_Q_STRIDE) - STAGE_Q_OVERSCAN);
      const end = Math.min(queue.length, Math.ceil((scroller.scrollTop + (scroller.clientHeight || 500)) / STAGE_Q_STRIDE) + STAGE_Q_OVERSCAN);
      setQueueRange((prev) => (prev.start === start && prev.end === end ? prev : { start, end }));
    };
    const onScroll = () => { if (!raf) raf = requestAnimationFrame(update); };
    update();
    scroller.addEventListener("scroll", onScroll, { passive: true });
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(onScroll) : null;
    ro?.observe(scroller);
    return () => { scroller.removeEventListener("scroll", onScroll); ro?.disconnect(); if (raf) cancelAnimationFrame(raf); };
  }, [rendered, stageMode, queue.length]);

  const paintProgress = useCallback((timeSec: number, pctOverride: number | null) => {
    const dur = live.current.totalSec;
    const pct = pctOverride !== null ? pctOverride : dur > 0 ? Math.min(1, Math.max(0, timeSec / dur)) : 0;
    if (scrubFillRef.current) scrubFillRef.current.style.transform = `scaleX(${pct.toFixed(4)})`;
    if (scrubThumbRef.current) scrubThumbRef.current.style.left = `${(pct * 100).toFixed(2)}%`;
    const shown = pctOverride !== null ? pctOverride * dur : timeSec, sec = Math.max(0, Math.floor(shown));
    if (sec !== lastSecRef.current || pctOverride !== null) {
      lastSecRef.current = sec;
      if (elapsedRef.current) elapsedRef.current.textContent = formatClock(shown, false);
      if (endClockRef.current) {
        endClockRef.current.textContent = dur > 0
          ? (live.current.showRemaining ? `-${formatClock(Math.max(0, dur - shown), false)}` : formatClock(dur, false))
          : currentTrack?.provider === "radio" ? "LIVE" : "0:00";
      }
      scrubRef.current?.setAttribute("aria-valuenow", String(sec));
    }
  }, [currentTrack?.provider]);

  const paintWords = useCallback((timeSec: number) => {
    const wrap = activeWordsWrapRef.current, idx = live.current.activeLyricIdx, lines = live.current.syncedLines;
    if (!wrap || idx < 0 || idx >= lines.length) return;
    const words = lines[idx].words, spans = wrap.children, t = timeSec + live.current.lyricOffsetSec + LYRIC_LEAD_SEC;
    const cache = wordCacheRef.current;
    if (cache.wrap !== wrap || cache.lines !== lines || cache.idx !== idx) {
      cache.wrap = wrap;
      cache.lines = lines;
      cache.idx = idx;
      cache.op.length = 0;
      cache.lift.length = 0;
    }
    for (let i = 0, n = Math.min(words.length, spans.length); i < n; i++) {
      const w = words[i], span = spans[i] as HTMLElement;
      const prog = Math.min(1, Math.max(0, (t - w.startSec) / Math.max(0.08, w.endSec - w.startSec)));
      const opInt = Math.round((0.36 + prog * 0.64) * 100);
      const liftInt = prog > 0.02 && prog < 0.98 ? Math.round(-160 * Math.sin(prog * Math.PI)) : 0;
      if (cache.op[i] !== opInt) {
        cache.op[i] = opInt;
        span.style.opacity = (opInt / 100).toFixed(2);
      }
      if (cache.lift[i] !== liftInt) {
        cache.lift[i] = liftInt;
        span.style.transform = liftInt === 0 ? "translate3d(0,0,0)" : `translate3d(0,${(liftInt / 100).toFixed(2)}px,0)`;
      }
    }
  }, []);

  useEffect(() => { if (rendered) { lastSecRef.current = -1; paintProgress(audio.getCurrentTime(), dragPctRef.current); } }, [audio, rendered, showRemaining, paintProgress]);

  useEffect(() => {
    if (!rendered) return;
    lastSecRef.current = -1;
    let lastWhisper = "";
    const sync = () => {
      const t = audio.getCurrentTime();
      if (dragPctRef.current === null) paintProgress(t, null);
      const lines = live.current.syncedLines;
      if (!lines.length) {
        if (whisperRef.current && lastWhisper) { whisperRef.current.textContent = ""; lastWhisper = ""; }
        setActiveLyricIdx((v) => (v === -1 ? v : -1));
        setIntroWaiting((v) => (v ? false : v));
        return;
      }
      const off = live.current.lyricOffsetSec;
      const before = lines[0].timeSec > 3.2 && t + off + LYRIC_LEAD_SEC < lines[0].timeSec;
      const nextIdx = before ? -1 : findActiveLyricIndex(lines, t, off);
      if (live.current.stageMode === "lyrics" || live.current.stageMode === "sing") {
        setIntroWaiting((v) => (v === before ? v : before));
        setActiveLyricIdx((v) => (v === nextIdx ? v : nextIdx));
        paintWords(t);
      } else if (whisperRef.current) {
        const text = nextIdx >= 0 ? lines[nextIdx].text : "";
        if (text !== lastWhisper) { whisperRef.current.textContent = text; lastWhisper = text; }
      }
    };
    sync();
    return audio.subscribeTime(sync);
  }, [audio, rendered, stageMode, syncedLines, lyricOffsetSec, totalSec, currentTrack?.id, paintProgress, paintWords]);

  useEffect(() => { if (rendered && isLyricsVisible && activeLyricIdx >= 0) paintWords(audio.getCurrentTime()); }, [audio, rendered, isLyricsVisible, activeLyricIdx, lyricOffsetSec, paintWords]);

  useEffect(() => {
    if (volDragRef.current) return;
    const v = muted ? 0 : volume;
    liveVolRef.current = v;
    if (volFillRef.current) volFillRef.current.style.transform = `scaleX(${v.toFixed(4)})`;
  }, [volume, muted, rendered]);

  useEffect(() => {
    if (!ambienceOpen) return;
    const raf = window.requestAnimationFrame(() => {
      ambienceRef.current?.querySelector<HTMLElement>(".stage-ambience-menu button:not([disabled])")?.focus({ preventScroll: true });
    });
    const onDown = (e: PointerEvent) => { if (ambienceRef.current && !ambienceRef.current.contains(e.target as Node)) setAmbienceOpen(false); };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setAmbienceOpen(false);
        ambienceBtnRef.current?.focus();
      } else if (e.key === "Tab") {
        window.requestAnimationFrame(() => {
          const active = document.activeElement;
          if (active && ambienceRef.current && !ambienceRef.current.contains(active)) setAmbienceOpen(false);
        });
      }
    };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [ambienceOpen]);

  useEffect(() => { if (open) setRendered(true); else setAmbienceOpen(false); }, [open]);

  useEffect(() => {
    if (!rendered) return;
    const syncH = () => { viewportHRef.current = window.innerHeight || 820; };
    syncH(); window.addEventListener("resize", syncH);
    return () => window.removeEventListener("resize", syncH);
  }, [rendered]);

  const paintSheet = useCallback((y: number) => {
    const h = viewportHRef.current || 820;
    currentOffsetY.current = y;
    if (sheetRef.current) {
      sheetRef.current.style.transform = `translate3d(0, ${y.toFixed(1)}px, 0)`;
      sheetRef.current.style.opacity = `${Math.max(0, Math.min(1, 1 - y / Math.max(h, 400))).toFixed(3)}`;
    }
    if (!live.current.open && y >= h - 4) setRendered(false);
  }, []);

  useDialogFocus(open && rendered, sheetRef, sheetRef);

  useEffect(() => {
    if (!rendered) {
      swipeClosingRef.current = false;
      sheetDriverRef.current?.cancel();
      sheetDriverRef.current = null;
      return;
    }
    const h = window.innerHeight || 820;
    viewportHRef.current = h;
    if (prefersReducedMotion()) {
      sheetDriverRef.current?.cancel();
      sheetDriverRef.current = null;
      if (open) { swipeClosingRef.current = false; paintSheet(0); }
      else setRendered(false);
      return;
    }
    if (!sheetDriverRef.current) {
      const startY = open ? h : 0;
      currentOffsetY.current = startY;
      if (sheetRef.current) { sheetRef.current.style.transform = `translate3d(0, ${startY}px, 0)`; sheetRef.current.style.opacity = open ? "0" : "1"; }
      sheetDriverRef.current = createSpringDriver(startY, SPRING_SETTLE, paintSheet);
    }
    let raf = 0;
    if (open) {
      swipeClosingRef.current = false;
      raf = requestAnimationFrame(() => { raf = 0; sheetDriverRef.current?.setTarget(0); });
    } else if (!swipeClosingRef.current) {
      sheetDriverRef.current?.setTarget(viewportHRef.current);
    }
    return () => { if (raf) cancelAnimationFrame(raf); };
  }, [rendered, open, paintSheet]);

  useEffect(() => () => {
    sheetDriverRef.current?.cancel(); lyricScrollDriverRef.current?.cancel();
    Object.values(timersRef.current).forEach((t) => { if (t !== null) window.clearTimeout(t); });
  }, []);

  const springScrollToActive = useCallback(() => {
    const c = lyricsScrollRef.current, el = activeLyricRef.current;
    if (!c || !el) return;
    const anchor = live.current.stageMode === "sing" ? 0.30 : 0.33;
    const target = Math.min(Math.max(0, c.scrollHeight - c.clientHeight), Math.max(0, el.offsetTop - c.clientHeight * anchor + el.clientHeight * 0.5));
    if (Math.abs(c.scrollTop - target) < 1.5) return;
    lyricScrollDriverRef.current?.cancel();
    if (prefersReducedMotion()) {
      progScrollUntilRef.current = performance.now() + 90;
      c.scrollTop = target;
      return;
    }
    lyricScrollDriverRef.current = createSpringDriver(c.scrollTop, SPRING_LYRIC_SCROLL, (val) => {
      if (!lyricsScrollRef.current) return;
      progScrollUntilRef.current = performance.now() + 90;
      lyricsScrollRef.current.scrollTop = val;
    });
    lyricScrollDriverRef.current.setTarget(target);
  }, []);

  useEffect(() => {
    if (rendered && isLyricsVisible && !userScrolledLyrics && activeLyricIdx >= 0) springScrollToActive();
  }, [rendered, isLyricsVisible, stageMode, activeLyricIdx, userScrolledLyrics, springScrollToActive]);

  useEffect(() => {
    if (rendered) {
      const target = sheetRef.current ?? document.documentElement;
      hairlineInkRef.current = getComputedStyle(target).getPropertyValue("--stage-ink").trim() || "#ffffff";
    }
  }, [rendered, activeThemeName]);

  useEffect(() => {
    if (!rendered || !playing) {
      if (artPulseRef.current) artPulseRef.current.style.transform = "";
      vizCanvasRef.current?.getContext("2d")?.clearRect(0, 0, vizCanvasRef.current.width, vizCanvasRef.current.height);
      registerVisualTick(null);
      return;
    }
    const reduced = prefersReducedMotion();
    if (reduced && artPulseRef.current) artPulseRef.current.style.transform = "";
    let lastScale = "", vizCtx: CanvasRenderingContext2D | null = null, vizW = 260, vizH = 20, vizRo: ResizeObserver | null = null;
    const syncViz = () => {
      const c = vizCanvasRef.current;
      if (!c) return;
      if (!vizCtx) vizCtx = c.getContext("2d");
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      vizW = Math.max(120, Math.round(c.clientWidth || 260)); vizH = Math.max(16, Math.round(c.clientHeight || 20));
      const tw = Math.round(vizW * dpr), th = Math.round(vizH * dpr);
      if (c.width !== tw || c.height !== th) { c.width = tw; c.height = th; }
      vizCtx?.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    if (showHairlineViz && !zenMode && vizCanvasRef.current) {
      syncViz();
      if (typeof ResizeObserver !== "undefined") { vizRo = new ResizeObserver(syncViz); vizRo.observe(vizCanvasRef.current); }
    }
    registerVisualTick((frame) => {
      const t = audio.getCurrentTime();
      if (dragPctRef.current === null) paintProgress(t, null);
      if (live.current.stageMode === "lyrics" || live.current.stageMode === "sing") {
        const lines = live.current.syncedLines;
        if (lines.length) {
          const off = live.current.lyricOffsetSec;
          const before = lines[0].timeSec > 3.2 && t + off + 0.12 < lines[0].timeSec;
          const nextIdx = before ? -1 : findActiveLyricIndex(lines, t, off);
          if (nextIdx !== live.current.activeLyricIdx) { setIntroWaiting((v) => (v === before ? v : before)); setActiveLyricIdx(nextIdx); }
          else paintWords(t);
        }
      }
      if (!reduced && artPulseRef.current) {
        const sc = `scale(${(1 + frame.bass * 0.024 + frame.beatPulse * 0.015).toFixed(3)})`;
        if (sc !== lastScale) { artPulseRef.current.style.transform = sc; lastScale = sc; }
      }
      if (showHairlineViz && !zenMode && vizCtx) {
        vizCtx.clearRect(0, 0, vizW, vizH);
        const bars = 28, gap = 3, bw = (vizW - gap * (bars - 1)) / bars;
        vizCtx.fillStyle = hairlineInkRef.current;
        for (let i = 0; i < bars; i++) {
          const mag = frame.fft[Math.min(63, Math.floor((i / bars) * 40))] / 255, bh = Math.max(2, mag * vizH);
          vizCtx.globalAlpha = 0.24 + mag * 0.62;
          vizCtx.beginPath(); vizCtx.roundRect(i * (bw + gap), (vizH - bh) * 0.5, bw, bh, 2); vizCtx.fill();
        }
        vizCtx.globalAlpha = 1;
      }
    });
    return () => { vizRo?.disconnect(); registerVisualTick(null); };
  }, [audio, rendered, playing, stageMode, showHairlineViz, zenMode, registerVisualTick, paintProgress, paintWords]);

  const wakeChrome = useCallback(() => {
    setChromeIdle(false);
    if (timersRef.current.idle !== null) { window.clearTimeout(timersRef.current.idle); timersRef.current.idle = null; }
    if (open && playing && !ambienceOpen) timersRef.current.idle = window.setTimeout(() => setChromeIdle(true), 3500);
  }, [open, playing, ambienceOpen]);

  useEffect(() => {
    if (!rendered || !playing || ambienceOpen) {
      setChromeIdle(false);
      if (timersRef.current.idle !== null) { window.clearTimeout(timersRef.current.idle); timersRef.current.idle = null; }
      return;
    }
    wakeChrome();
  }, [rendered, playing, ambienceOpen, wakeChrome]);

  useEffect(() => {
    if (!open || modalOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const el = e.target as HTMLElement | null;
      if (el && (["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName) || el.isContentEditable)) return;
      if (e.key === "Escape" && ambienceOpen) { e.preventDefault(); e.stopPropagation(); setAmbienceOpen(false); ambienceBtnRef.current?.focus(); return; }
      const k = e.key.toLowerCase();
      const act: Record<string, () => void> = {
        l: () => selectMode(live.current.stageMode === "lyrics" ? "cinema" : "lyrics"),
        b: () => selectMode(live.current.stageMode === "sheet" ? "lyrics" : "sheet"),
        s: () => selectMode(live.current.stageMode === "sing" ? "lyrics" : "sing"),
        q: () => selectMode(live.current.stageMode === "queue" ? "cinema" : "queue"),
        c: () => selectMode("cinema"),
        z: () => setZenMode((v) => !v),
        g: () => onChangeLyricsChords({ ...lyricsChords, enabled: !lyricsChords.enabled }),
        "[": () => nudgeOffset(-0.25),
        "]": () => nudgeOffset(0.25),
      };
      if (act[k]) { e.preventDefault(); act[k](); wakeChrome(); }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, modalOpen, ambienceOpen, selectMode, nudgeOffset, wakeChrome, lyricsChords, onChangeLyricsChords]);

  if (!rendered) return null;

  const paintTip = (pct: number | null) => {
    const tip = scrubTooltipRef.current, dur = live.current.totalSec;
    if (!tip) return;
    if (pct === null || dur <= 0) { tip.style.display = "none"; return; }
    tip.style.display = ""; tip.style.left = `${(pct * 100).toFixed(2)}%`; tip.textContent = formatClock(pct * dur, false);
  };
  const pauseAutoScroll = () => {
    lyricScrollDriverRef.current?.cancel(); lyricScrollDriverRef.current = null;
    setUserScrolledLyrics(true);
    if (timersRef.current.resume !== null) window.clearTimeout(timersRef.current.resume);
    timersRef.current.resume = window.setTimeout(() => { setUserScrolledLyrics(false); timersRef.current.resume = null; }, 4500);
  };
  const handleCopyLyric = (e: React.MouseEvent, text: string, idx: number) => {
    e.stopPropagation();
    void navigator.clipboard?.writeText(text).catch(() => {});
    setCopiedLineIdx(idx);
    if (timersRef.current.copied !== null) window.clearTimeout(timersRef.current.copied);
    timersRef.current.copied = window.setTimeout(() => { setCopiedLineIdx(null); timersRef.current.copied = null; }, 1500);
  };
  const applyVol = (v: number) => {
    liveVolRef.current = v; audio.setVolume(v, false);
    if (volFillRef.current) volFillRef.current.style.transform = `scaleX(${v.toFixed(4)})`;
    volRef.current?.setAttribute("aria-valuenow", String(Math.round(v * 100)));
  };
  const lyricDepthClass = (idx: number) => {
    if (activeLyricIdx < 0) return idx <= 4 ? "stage-lyric-line--idle" : "stage-lyric-line--distant";
    const d = idx - activeLyricIdx;
    return d === 0 ? "stage-lyric-line--active" : d >= 1 && d <= 4 ? `stage-lyric-line--near-${d}`
      : d === -1 ? "stage-lyric-line--past-1" : d === -2 ? "stage-lyric-line--past-2" : "stage-lyric-line--distant";
  };

  const qVirt = queue.length > 36;
  const qStart = qVirt ? Math.min(queueRange.start, queue.length) : 0;
  const qEnd = qVirt ? Math.min(Math.max(queueRange.end, qStart), queue.length) : queue.length;
  const qVisible = qVirt ? queue.slice(qStart, qEnd) : queue;
  const qPadTop = qStart * STAGE_Q_STRIDE, qPadBottom = Math.max(0, (queue.length - qEnd) * STAGE_Q_STRIDE);

  return (
    <div ref={sheetRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Fullscreen Stage"
      className={`stage-overlay stage-overlay--${stageMode} ${zenMode ? "stage-overlay--zen" : ""} ${chromeIdle ? "stage-overlay--idle" : ""}`}
      onFocus={wakeChrome}
      onPointerDown={(e) => {
        wakeChrome();
        if (sheetPointerIdRef.current !== null || e.button !== 0 || (e.target as HTMLElement).closest("button, [role='slider'], .stage-lyrics-scroll, .stage-queue-scroll, .stage-interactive, .stage-ambience-menu")) return;
        sheetPointerIdRef.current = e.pointerId;
        e.currentTarget.setPointerCapture(e.pointerId);
        dragStartY.current = e.clientY - currentOffsetY.current;
        trackerRef.current.reset(e.clientY);
      }}
      onPointerMove={(e) => {
        if (chromeIdle) wakeChrome();
        if (dragStartY.current === null || sheetPointerIdRef.current !== e.pointerId) return;
        trackerRef.current.push(e.clientY);
        const raw = e.clientY - dragStartY.current, h = window.innerHeight || 820;
        const clamped = raw < 0 ? rubberband(raw, h * 0.4, 0.55) : raw;
        if (sheetDriverRef.current) sheetDriverRef.current.snap(clamped);
        else paintSheet(clamped);
      }}
      onPointerUp={(e) => {
        if (dragStartY.current === null || sheetPointerIdRef.current !== e.pointerId) return;
        dragStartY.current = null;
        sheetPointerIdRef.current = null;
        if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
        const vy = trackerRef.current.velocity(), h = (viewportHRef.current = window.innerHeight || 820);
        if (currentOffsetY.current + project(vy, 0.996) > h * 0.28) {
          swipeClosingRef.current = true;
          sheetDriverRef.current?.cancel();
          if (prefersReducedMotion()) { onClose(); return; }
          sheetDriverRef.current = createSpringDriver(currentOffsetY.current, SPRING_GESTURE, paintSheet);
          sheetDriverRef.current.setTarget(h, vy);
          onClose();
        } else if (prefersReducedMotion()) paintSheet(0);
        else sheetDriverRef.current?.setTarget(0, vy);
      }}
      onPointerCancel={(e) => {
        if (dragStartY.current === null || sheetPointerIdRef.current !== e.pointerId) return;
        dragStartY.current = null;
        sheetPointerIdRef.current = null;
        if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
        sheetDriverRef.current?.setTarget(0);
      }}>
      <div className="stage-handle-bar">
        <div className="stage-top-left stage-interactive">
          <button type="button" className="stage-glass-pill stage-dismiss-btn" onClick={onClose} aria-label="Minimize fullscreen stage" title="Back to Library (Esc / F)">
            <ChevronDown size={16} /><span className="stage-dismiss-label">Library</span>
          </button>
          {stageMode === "sing" && currentTrack && (
            <div className="stage-mini-track">
              <div className="stage-mini-track__art"><ArtworkImg rawUrl={currentTrack.artworkUrl} size="thumb" eager alt={currentTrack.title} fallback={<Music size={14} />} /></div>
              <div className="stage-mini-track__meta">
                <div className="stage-mini-track__title">{currentTrack.title}</div>
                <div className="stage-mini-track__artist">{currentTrack.artist}</div>
              </div>
              <button type="button" className="stage-mini-track__play" onClick={onTogglePlay} aria-label={playing ? "Pause" : "Play"}>
                {playing ? <Pause size={14} fill="currentColor" /> : <Play size={14} fill="currentColor" style={{ marginLeft: 1 }} />}
              </button>
            </div>
          )}
        </div>
        <div className="stage-grab-pill" title="Drag down to dismiss" />
        <div className="stage-top-right stage-interactive">
          <div className="stage-glass-pill stage-vol-pill">
            <button
              type="button"
              className="stage-vol-btn"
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
            <div ref={volRef} className="volume-track stage-volume-track" role="slider" tabIndex={0} aria-label="Stage Volume"
              aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round((muted ? 0 : volume) * 100)}
              onPointerDown={(e) => {
                if (!volRef.current || volPointerIdRef.current !== null) return;
                volPointerIdRef.current = e.pointerId;
                volDragRef.current = true; volRef.current.setPointerCapture(e.pointerId);
                const v = pctX(volRef.current, e.clientX); applyVol(v); if (muted) onVolumeChange(v);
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
                if (e.key === "ArrowRight" || e.key === "ArrowUp") { e.preventDefault(); e.stopPropagation(); onVolumeChange(Math.min(1, cur + 0.05)); }
                else if (e.key === "ArrowLeft" || e.key === "ArrowDown") { e.preventDefault(); e.stopPropagation(); onVolumeChange(Math.max(0, cur - 0.05)); }
              }}>
              <div className="stage-vol-rail"><div ref={volFillRef} className="stage-vol-fill" style={{ transform: `scaleX(${muted ? 0 : volume})` }} /></div>
            </div>
          </div>
          <div ref={ambienceRef} className="stage-ambience-anchor">
            <button ref={ambienceBtnRef} type="button" className={`stage-glass-icon ${ambienceOpen ? "stage-glass-icon--active" : ""}`}
              onClick={() => setAmbienceOpen((v) => !v)} aria-label="Stage ambience and lyric timing settings" aria-expanded={ambienceOpen}
              aria-haspopup="dialog" title="Stage Ambience, Shaders & Lyric Sync"><SlidersHorizontal size={15} aria-hidden="true" /></button>
            {ambienceMounted && (
              <div className="stage-ambience-menu" data-state={ambienceState} role="dialog" aria-label="Stage ambience controls">
                <div className="stage-menu-section">
                  <div className="stage-menu-label">Backdrop</div>
                  <div className="stage-seg-control">
                    <button type="button" className={`stage-seg-btn ${stageBackdropMode === "shader" ? "stage-seg-btn--active" : ""}`} onClick={() => onSetStageBackdropMode("shader")}><Sparkles size={13} /><span>Shader</span></button>
                    <button type="button" className={`stage-seg-btn ${stageBackdropMode === "album-mesh" ? "stage-seg-btn--active" : ""}`} onClick={() => onSetStageBackdropMode("album-mesh")}><Disc3 size={13} /><span>Album Mesh</span></button>
                  </div>
                </div>
                {stageBackdropMode === "shader" && (
                  <div className="stage-menu-section">
                    <div className="stage-menu-row"><button type="button" className="stage-menu-action" onClick={onCycleShader}><Sparkles size={13} /><span>Shader: {activeShaderName}</span></button></div>
                    <div className="stage-menu-row"><button type="button" className="stage-menu-action" onClick={onCycleTheme}><Palette size={13} /><span>Theme: {activeThemeName}</span></button></div>
                    <div className="stage-menu-row">
                      <button type="button" className={`stage-menu-action ${stageMatchCover ? "stage-menu-action--active" : ""}`} onClick={onToggleStageMatchCover}>
                        <Droplets size={13} /><span>Match Cover Palette</span><span className="stage-menu-state">{stageMatchCover ? "On" : "Off"}</span>
                      </button>
                    </div>
                  </div>
                )}
                <div className="stage-menu-section">
                  <div className="stage-menu-label">
                    <span>Lyric Sync Offset</span>
                    <span className="mono-num">{lyricOffsetSec > 0 ? `+${lyricOffsetSec.toFixed(2)}s` : `${lyricOffsetSec.toFixed(2)}s`}</span>
                  </div>
                  <div className="stage-offset-row">
                    <button type="button" className="stage-offset-btn" onClick={() => nudgeOffset(-2)} aria-label="Delay lyrics by 2 seconds" title="Delay lyrics (-2.0s)"><Minus size={11} /><span className="mono-num">2s</span></button>
                    <button type="button" className="stage-offset-btn" onClick={() => nudgeOffset(-0.25)} aria-label="Delay lyrics by 0.25 seconds" title="Delay lyrics (-0.25s, [)"><Minus size={12} /><span className="mono-num">.25</span></button>
                    <button type="button" className="stage-offset-btn" onClick={resetOffset} disabled={Math.abs(lyricOffsetSec) < 0.01} aria-label="Reset lyric offset" title="Reset to 0.00s"><RotateCcw size={12} /></button>
                    <button type="button" className="stage-offset-btn" onClick={() => nudgeOffset(0.25)} aria-label="Advance lyrics by 0.25 seconds" title="Advance lyrics (+0.25s, ])"><Plus size={12} /><span className="mono-num">.25</span></button>
                    <button type="button" className="stage-offset-btn" onClick={() => nudgeOffset(2)} aria-label="Advance lyrics by 2 seconds" title="Advance lyrics (+2.0s)"><Plus size={11} /><span className="mono-num">2s</span></button>
                  </div>
                </div>
                <div className="stage-menu-section">
                  <div className="stage-menu-row">
                    <button type="button" className={`stage-menu-action ${lyricsChords.enabled ? "stage-menu-action--active" : ""}`}
                      onClick={() => onChangeLyricsChords({ ...lyricsChords, enabled: !lyricsChords.enabled })} title="Toggle Chord Mode in Lyrics (G)">
                      <Guitar size={13} /><span>Chord Mode in Lyrics</span><span className="stage-menu-state">{lyricsChords.enabled ? "On" : "Off"}</span>
                    </button>
                  </div>
                  <div className="stage-menu-row">
                    <button type="button" className={`stage-menu-action ${showHairlineViz ? "stage-menu-action--active" : ""}`} onClick={() => setShowHairlineViz((v) => !v)}>
                      <Radio size={13} /><span>Hairline Spectrum</span><span className="stage-menu-state">{showHairlineViz ? "On" : "Off"}</span>
                    </button>
                  </div>
                  <div className="stage-menu-row">
                    <button type="button" className={`stage-menu-action ${shaderPaused ? "stage-menu-action--active" : ""}`} onClick={onToggleShaderPause}>
                      {shaderPaused ? <Play size={13} /> : <Pause size={13} />}<span>{shaderPaused ? "Resume Motion" : "Pause Motion"}</span>
                    </button>
                  </div>
                  <div className="stage-menu-row">
                    <button type="button" className={`stage-menu-action ${zenMode ? "stage-menu-action--active" : ""}`} onClick={() => setZenMode((v) => !v)}>
                      <Eye size={13} /><span>Zen Focus Mode</span><span className="stage-menu-state">{zenMode ? "On" : "Off"}</span>
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      <div className={`stage-workspace ${stageMode === "sing" ? "stage-workspace--sing" : isSplitMode ? "stage-workspace--split" : "stage-workspace--hero"}`}>
        {stageMode !== "sing" && (
          <section className="stage-hero-col">
            <div className={`stage-art-frame ${playing ? "stage-art-frame--playing" : "stage-art-frame--paused"}`}>
              <div ref={artPulseRef} className="stage-artwork">
                <ArtworkImg rawUrl={currentTrack?.artworkUrl} size="stage" eager alt={currentTrack?.title || "Album art"} fallback={<Music size={76} style={{ color: "var(--stage-ink-muted)" }} />} />
              </div>
            </div>
            <div className="stage-meta-block">
              <div className="stage-meta-head">
                <div style={{ minWidth: 0, flex: 1 }}>
                  <h2 className="stage-meta-title" title={currentTrack?.title}>{currentTrack ? currentTrack.title : "Nothing playing"}</h2>
                  <div className="stage-meta-artist" title={currentTrack ? [currentTrack.artist, currentTrack.album].filter(Boolean).join(" — ") : undefined}>
                    {currentTrack ? <><span>{currentTrack.artist}</span>{currentTrack.album ? <span>{` — ${currentTrack.album}`}</span> : null}</>
                      : "Pick any track from Discover or your stats.fm library"}
                  </div>
                </div>
                {currentTrack && (
                  <button type="button" className={`stage-fav-btn ${isFavorite ? "stage-fav-btn--active" : ""}`} onClick={onToggleFavorite}
                    aria-label={isFavorite ? "Remove from favorites" : "Add to favorites"} title={isFavorite ? "Remove favorite" : "Favorite"}>
                    <Heart size={19} fill={isFavorite ? "currentColor" : "none"} />
                  </button>
                )}
              </div>
              {currentTrack && (
                <div className="stage-meta-badges">
                  <button type="button" className="stage-source-pill" onClick={onOpenSources} title="Switch audio source or quality">
                    <Radio size={11} /><span>{activeQualityLabel || providerLabel(currentTrack.provider)}</span>
                  </button>
                  {sleepRemainingSec !== null && (
                    <button type="button" className="stage-source-pill" onClick={onCycleSleepTimer} title="Cycle sleep timer">
                      <span className="mono-num">Sleep {formatClock(sleepRemainingSec, false)}</span>
                    </button>
                  )}
                </div>
              )}
              {stageMode === "cinema" && <div ref={whisperRef} className="stage-lyric-whisper" aria-live="polite" />}
            </div>

            {showHairlineViz && !zenMode && <canvas ref={vizCanvasRef} width={260} height={20} className="stage-hairline-viz" aria-hidden="true" />}

            <div className="stage-controls-seamless stage-interactive">
              <div className="stage-scrub-block">
                <div ref={scrubRef} className={`scrub-track stage-scrub-track ${scrubDragging ? "scrub-track--dragging" : ""}`}
                  role="slider" tabIndex={0} aria-label="Seek stage position" aria-valuemin={0} aria-valuemax={Math.round(totalSec)}
                  onPointerDown={(e) => {
                    if (!scrubRef.current || totalSec <= 0 || scrubPointerIdRef.current !== null) return;
                    scrubPointerIdRef.current = e.pointerId;
                    scrubRef.current.setPointerCapture(e.pointerId);
                    const pct = pctX(scrubRef.current, e.clientX);
                    dragPctRef.current = pct; setScrubDragging(true); paintTip(pct); paintProgress(audio.getCurrentTime(), pct);
                  }}
                  onPointerMove={(e) => {
                    if (!scrubRef.current) return;
                    if (scrubPointerIdRef.current !== null && scrubPointerIdRef.current !== e.pointerId) return;
                    const pct = pctX(scrubRef.current, e.clientX); paintTip(pct);
                    if (dragPctRef.current !== null) { dragPctRef.current = pct; paintProgress(audio.getCurrentTime(), pct); }
                  }}
                  onPointerUp={(e) => {
                    if (!scrubRef.current || dragPctRef.current === null || scrubPointerIdRef.current !== e.pointerId) return;
                    scrubPointerIdRef.current = null;
                    const pct = pctX(scrubRef.current, e.clientX);
                    dragPctRef.current = null; setScrubDragging(false); paintTip(null);
                    onSeek(pct * totalSec); paintProgress(pct * totalSec, null);
                    if (scrubRef.current.hasPointerCapture(e.pointerId)) scrubRef.current.releasePointerCapture(e.pointerId);
                  }}
                  onPointerCancel={(e) => {
                    if (scrubPointerIdRef.current !== null && scrubPointerIdRef.current !== e.pointerId) return;
                    scrubPointerIdRef.current = null;
                    dragPctRef.current = null; setScrubDragging(false); paintTip(null); paintProgress(audio.getCurrentTime(), null);
                    if (scrubRef.current?.hasPointerCapture(e.pointerId)) scrubRef.current.releasePointerCapture(e.pointerId);
                  }}
                  onPointerLeave={() => { if (dragPctRef.current === null) paintTip(null); }}
                  onKeyDown={(e) => {
                    if (totalSec <= 0) return;
                    const cur = audio.getCurrentTime();
                    const next = e.key === "ArrowRight" || e.key === "ArrowUp" ? Math.min(totalSec, cur + 5)
                      : e.key === "ArrowLeft" || e.key === "ArrowDown" ? Math.max(0, cur - 5)
                      : e.key === "Home" ? 0 : e.key === "End" ? totalSec : null;
                    if (next !== null) { e.preventDefault(); e.stopPropagation(); onSeek(next); }
                  }}>
                  <div className="stage-scrub-rail"><div ref={scrubFillRef} className="stage-scrub-fill" /></div>
                  <div ref={scrubThumbRef} className="stage-scrub-thumb" />
                  <div ref={scrubTooltipRef} className="scrub-tooltip" style={{ display: "none" }} />
                </div>
                <div className="stage-scrub-times">
                  <span ref={elapsedRef} className="stage-time-label">0:00</span>
                  <button type="button" className="stage-time-toggle" onClick={() => setShowRemaining((v) => !v)} title="Toggle remaining vs total duration">
                    <span ref={endClockRef} className="stage-time-label">
                      {totalSec > 0 ? (showRemaining ? `-${formatClock(totalSec, false)}` : formatClock(totalSec, false)) : currentTrack?.provider === "radio" ? "LIVE" : "0:00"}
                    </span>
                  </button>
                </div>
              </div>
              <div className="stage-transport-buttons">
                <button type="button" className={`stage-ctrl-btn ${shuffle ? "stage-ctrl-btn--active" : ""}`} onClick={onToggleShuffle} aria-label="Shuffle" title="Shuffle"><Shuffle size={17} /></button>
                <button type="button" className="stage-ctrl-btn stage-ctrl-btn--skip" onClick={onPrev} aria-label="Previous" title="Previous (P)"><SkipBack size={23} fill="currentColor" /></button>
                <button type="button" className="stage-play-btn" onClick={onTogglePlay} aria-label={playing ? "Pause" : "Play"} title={playing ? "Pause (Space)" : "Play (Space)"}>
                  {buffering ? <span className="stage-spinner" /> : playing ? <Pause size={26} fill="currentColor" /> : <Play size={26} fill="currentColor" style={{ marginLeft: 3 }} />}
                </button>
                <button type="button" className="stage-ctrl-btn stage-ctrl-btn--skip" onClick={onNext} aria-label="Next" title="Next (N)"><SkipForward size={23} fill="currentColor" /></button>
                <button type="button" className={`stage-ctrl-btn ${repeat !== "off" ? "stage-ctrl-btn--active" : ""}`} onClick={onCycleRepeat} aria-label="Repeat" title={`Repeat: ${repeat}`}>
                  {repeat === "one" ? <Repeat1 size={17} /> : <Repeat size={17} />}
                </button>
              </div>
            </div>
          </section>
        )}

        {stageMode !== "cinema" && (
          <section className={`stage-side-pane ${stageMode === "sing" ? "stage-side-pane--sing" : ""} ${isSheetVisible ? "stage-side-pane--sheet" : ""}`} aria-label={stageMode === "queue" ? "Up Next Queue" : isSheetVisible ? "Sheet Music & Tabs" : "Synced Lyrics"}>
            {isSheetVisible && currentTrack && currentTrack.provider !== "radio" ? (
              <div className="stage-sheet-wrap stage-interactive">
                <Suspense fallback={<div className="stage-pane-empty"><div className="stage-lyric-dots" aria-label="Loading sheet music"><span /><span /><span /></div><div style={{ marginTop: 10 }}>Loading engraving engine…</div></div>}>
                  <SheetMusicPane
                    variant="stage"
                    audio={audio}
                    trackId={currentTrack.id}
                    trackTitle={currentTrack.title}
                    trackArtist={currentTrack.artist}
                    trackDurationSec={totalSec}
                    config={lyricsChords}
                    sheetData={sheetData}
                    sheetLoading={sheetLoading}
                    sheetError={sheetError}
                    chordChart={chordChart}
                    onSeek={onSeek}
                    onChangeConfig={(next) => {
                      onChangeLyricsChords(next);
                      if (next.notationMode === "chords") setStageMode("lyrics");
                      else setStageMode("sheet");
                    }}
                    onSelectVersion={(url) => onSelectSheetVersion?.(url)}
                    onSearchCustom={(q) => onSearchCustomSheet?.(q)}
                    onOpenLocalScore={() => (onOpenLocalScore ? onOpenLocalScore() : Promise.resolve())}
                    onRetry={() => onRetrySheet?.()}
                  />
                </Suspense>
              </div>
            ) : stageMode !== "queue" ? (
              <div className="stage-lyrics-wrap">
                <div ref={lyricsScrollRef} className={`stage-lyrics-scroll ${userScrolledLyrics ? "stage-lyrics-scroll--clear" : ""}`}
                  onScroll={() => { if (performance.now() >= progScrollUntilRef.current) pauseAutoScroll(); }}
                  onWheel={pauseAutoScroll} onTouchStart={pauseAutoScroll}>
                  {lyricsChords.enabled && currentTrack && currentTrack.provider !== "radio" ? (
                    <ChordLyricsPane variant="stage" trackId={currentTrack.id} trackTitle={currentTrack.title} trackArtist={currentTrack.artist}
                      config={stageMode === "sing" && lyricsChords.notationMode !== "chords" ? { ...lyricsChords, notationMode: "chords" } : lyricsChords} chordChart={chordChart} chordLoading={chordLoading} chordError={chordError}
                      lyrics={lyrics} lyricsLoading={lyricsLoading} syncedLines={syncedLines} activeLyricIdx={activeLyricIdx}
                      lyricOffsetSec={lyricOffsetSec} introWaiting={introWaiting} copiedLineIdx={copiedLineIdx}
                      activeLyricRef={activeLyricRef} lyricDepthClass={lyricDepthClass}
                      onSeek={(sec) => { setUserScrolledLyrics(false); lyricScrollDriverRef.current?.cancel(); onSeek(sec); }}
                      onCopyLyric={handleCopyLyric} onChangeConfig={(next) => {
                        onChangeLyricsChords(next);
                        if (next.enabled && (next.notationMode || "chords") !== "chords") {
                          manualModeRef.current = true;
                          setStageMode("sheet");
                        }
                      }}
                      onSelectVersion={onSelectChordVersion} onSearchCustomChart={onSearchCustomChordChart} />
                  ) : lyricsLoading ? (
                    <div className="stage-pane-empty">
                      <div className="stage-lyric-dots" aria-label="Loading lyrics"><span /><span /><span /></div>
                      <div style={{ marginTop: 10 }}>Loading synced lyrics…</div>
                    </div>
                  ) : syncedLines.length > 0 ? (
                    <div className="stage-lyrics-list">
                      {introWaiting && <div className="stage-lyric-dots" aria-label="Instrumental intro"><span /><span /><span /></div>}
                      {syncedLines.map((line, idx) => {
                        const isActive = idx === activeLyricIdx;
                        const seekLine = () => { setUserScrolledLyrics(false); lyricScrollDriverRef.current?.cancel(); onSeek(Math.max(0, line.timeSec - lyricOffsetSec)); };
                        return (
                          <div key={`${line.timeSec}-${idx}`} className="stage-lyric-item">
                            {line.interludeBeforeSec && idx > 0 && (
                              <div className={`stage-lyric-dots stage-lyric-dots--mid ${idx === activeLyricIdx + 1 ? "stage-lyric-dots--live" : ""}`} aria-hidden="true"><span /><span /><span /></div>
                            )}
                            <div ref={isActive ? (activeLyricRef as RefObject<HTMLDivElement | null>) : undefined}
                              className={`stage-lyric-line ${lyricDepthClass(idx)}`}>
                              <button type="button" className="stage-lyric-seek" onClick={seekLine}>
                                {isActive ? (
                                  <span ref={activeWordsWrapRef} className="stage-lyric-text stage-lyric-text--active">
                                    {line.words.map((w, wi) => <span key={wi} className="stage-word">{w.text}{wi < line.words.length - 1 ? " " : ""}</span>)}
                                  </span>
                                ) : <span className="stage-lyric-text">{line.text}</span>}
                              </button>
                              <span className="stage-lyric-meta">
                                <span className="stage-lyric-time mono-num">{formatClock(line.timeSec, false)}</span>
                                <button type="button" className="stage-lyric-copy" onClick={(e) => handleCopyLyric(e, line.text, idx)} title="Copy lyric line" aria-label="Copy lyric line">
                                  {copiedLineIdx === idx ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                                </button>
                              </span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : lyrics?.plainLyrics?.trim() ? (
                    <pre className="stage-plain-lyrics">{lyrics.plainLyrics}</pre>
                  ) : lyrics?.instrumental ? (
                    <div className="stage-pane-empty"><div className="stage-pane-empty__title">Instrumental</div><div>Enjoy the live stage backdrop.</div></div>
                  ) : lyricsError ? (
                    <div className="stage-pane-empty">
                      <div className="stage-pane-empty__title">Couldn&rsquo;t load lyrics</div>
                      <div className="stage-pane-empty__sub">{lyricsError}</div>
                      <div style={{ display: "flex", gap: 10, flexWrap: "wrap", justifyContent: "center" }}>
                        {onRetryLyrics && <button type="button" className="stage-glass-pill" onClick={onRetryLyrics}><RotateCcw size={14} /><span>Retry Lyrics</span></button>}
                        <button type="button" className="stage-glass-pill" onClick={() => selectMode("cinema")}><Disc3 size={14} /><span>Cinema Focus</span></button>
                      </div>
                    </div>
                  ) : (
                    <div className="stage-pane-empty">
                      <div className="stage-pane-empty__title">No lyrics indexed yet</div>
                      <div className="stage-pane-empty__sub">Switch to Cinema focus or enjoy the live album backdrop.</div>
                      <button type="button" className="stage-glass-pill" onClick={() => selectMode("cinema")}><Disc3 size={14} /><span>Cinema Focus</span></button>
                    </div>
                  )}
                </div>
                {userScrolledLyrics && syncedLines.length > 0 && (
                  <button type="button" className="stage-sync-pill" onClick={() => {
                    setUserScrolledLyrics(false);
                    if (timersRef.current.resume !== null) { window.clearTimeout(timersRef.current.resume); timersRef.current.resume = null; }
                    requestAnimationFrame(() => springScrollToActive());
                  }}><AlignLeft size={13} /><span>Resume Sync</span></button>
                )}
              </div>
            ) : (
              <div className="stage-queue-wrap stage-interactive">
                <div className="stage-queue-header">
                  <div>
                    <div className="stage-queue-header__title">Up Next</div>
                    <div className="stage-queue-header__sub">{queue.length} {queue.length === 1 ? "track" : "tracks"} in queue</div>
                  </div>
                  <button type="button" className={`stage-glass-pill ${autoRadio ? "stage-glass-pill--active" : ""}`} onClick={onToggleAutoRadio}>
                    <Radio size={13} /><span>Auto-Radio {autoRadio ? "On" : "Off"}</span>
                  </button>
                </div>
                {queue.length === 0 ? (
                  <div className="stage-pane-empty">Queue is empty. Play any chart or playlist to fill Up Next.</div>
                ) : (
                  <div ref={queueScrollRef} className="stage-queue-scroll" role="list">
                    <div className="stage-queue-inner" style={qPadTop || qPadBottom ? { paddingTop: qPadTop, paddingBottom: qPadBottom } : undefined}>
                      {qVisible.map((track, off) => {
                        const idx = qStart + off, isCur = idx === queueIndex;
                        return (
                          <div key={`${track.id}-stageq-${idx}`} role="listitem">
                            <button type="button"
                              className={`stage-queue-row ${isCur ? "stage-queue-row--active" : ""}`} onClick={() => onPlayQueueIndex(idx)}>
                              <div className="stage-queue-art"><ArtworkImg rawUrl={track.artworkUrl} size="thumb" fallback={<Music size={15} />} /></div>
                              <div className="stage-queue-row__copy">
                                <div className="stage-queue-row__title">{track.title}</div>
                                <div className="stage-queue-row__artist">{track.artist}</div>
                              </div>
                              {isCur && playing ? <span className="eq-bars" aria-label="Playing"><span /><span /><span /></span>
                                : <span className="mono-num stage-queue-row__dur">{track.durationMs > 0 ? formatClock(track.durationMs, true) : "—"}</span>}
                            </button>
                          </div>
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

      <div className="stage-bottom-dock stage-interactive" role="tablist" aria-label="Stage view modes">
        {STAGE_TABS.map(({ id, title, aria, icon: Icon, size }) => (
          <button key={id} type="button" role="tab" aria-selected={stageMode === id}
            className={`stage-dock-btn ${stageMode === id ? "stage-dock-btn--active" : ""}`}
            onClick={() => selectMode(id)} title={title} aria-label={aria}><Icon size={size} /></button>
        ))}
      </div>
    </div>
  );
});
