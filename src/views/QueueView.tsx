import { lazy, memo, RefObject, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowUp, FileMusic, Guitar, ListPlus, Minus, Music, Play, Plus, Radio, RotateCcw, Trash2 } from "lucide-react";
import { ChordChartData, LyricsChordConfig, LyricsData, NotationMode, SheetMusicData, Track } from "../api/bridge";
import { AudioEngine } from "../audio/AudioEngine";
import { ArtworkImg } from "../components/ArtworkImg";
import { CadenceSegmentedTabs } from "../components/CadenceControls";
import { ChordLyricsPane } from "../components/ChordLyricsPane";
import { useVirtualWindow } from "../components/TrackList";
import { useConfirmAction } from "../hooks/useConfirmAction";
import { prefersReducedMotion } from "../motion/spring";
import {
  findActiveLyricIndex, formatClock, LYRIC_OFFSET_MAX_SEC, parseSyncedLyrics,
  providerLabel, readSavedLyricOffset, writeSavedLyricOffset,
} from "../utils/format";

const SheetMusicPane = lazy(() => import("../components/SheetMusicPane").then((m) => ({ default: m.SheetMusicPane })));

interface QueueViewProps {
  audio: AudioEngine; queue: Track[]; currentIndex: number; currentTrack: Track | null; history: Track[];
  proxyBase?: string; autoRadio: boolean; autoRadioLoading: boolean; lyrics: LyricsData | null;
  lyricsLoading: boolean; lyricsError?: string | null; lyricsChords: LyricsChordConfig;
  chordChart: ChordChartData | null; chordLoading: boolean; chordError: string | null;
  sheetData?: SheetMusicData | null; sheetLoading?: boolean; sheetError?: string | null;
  onToggleAutoRadio: () => void; onLoadUpNextNow: () => void; onSeek: (seconds: number) => void;
  onPlayQueueIndex: (index: number) => void; onMoveQueueItem: (from: number, to: number) => void;
  onRemoveQueueItem: (index: number) => void; onClearQueue: () => void;
  onPlayHistoryTrack: (track: Track) => void; onRetryLyrics?: () => void;
  onChangeLyricsChords: (next: LyricsChordConfig) => void; onSelectChordVersion: (url: string) => void;
  onSearchCustomChordChart: (query: string) => void;
  onSelectSheetVersion?: (url: string) => void; onSearchCustomSheet?: (query: string) => void;
  onOpenLocalScore?: () => Promise<void>; onRetrySheet?: () => void;
}

export const QueueView = memo(function QueueView({
  audio, queue, currentIndex, currentTrack, history, autoRadio, autoRadioLoading,
  lyrics, lyricsLoading, lyricsError = null, lyricsChords, chordChart, chordLoading, chordError,
  sheetData = null, sheetLoading = false, sheetError = null,
  onToggleAutoRadio, onLoadUpNextNow, onSeek, onPlayQueueIndex, onMoveQueueItem, onRemoveQueueItem,
  onClearQueue, onPlayHistoryTrack, onRetryLyrics, onChangeLyricsChords, onSelectChordVersion, onSearchCustomChordChart,
  onSelectSheetVersion, onSearchCustomSheet, onOpenLocalScore, onRetrySheet,
}: QueueViewProps) {
  const [tab, setTab] = useState<"upnext" | "lyrics" | "history">("upnext");
  const { armedKey: armedClear, confirm: confirmClear, clear: resetClearConfirm } = useConfirmAction();
  const [activeLyricIdx, setActiveLyricIdx] = useState(-1);
  const [lyricOffsetSec, setLyricOffsetSec] = useState(() => readSavedLyricOffset(currentTrack?.id));
  const [liveDurationSec, setLiveDurationSec] = useState(() => audio.getDuration());
  const activeLyricRef = useRef<HTMLElement | null>(null);
  const lyricsPanelRef = useRef<HTMLDivElement | null>(null);
  const userScrolledUntil = useRef(0);
  const progScrollUntil = useRef(0);
  const queueListRef = useRef<HTMLDivElement | null>(null);
  const pendingReorderFocusRef = useRef<{ idx: number; dir: "up" | "down" } | null>(null);
  const qWin = useVirtualWindow(queueListRef, tab === "upnext" ? queue.length : 0);
  const syncedLines = useMemo(() => parseSyncedLyrics(lyrics?.syncedLyrics), [lyrics?.syncedLyrics]);
  const queueKeys = useMemo(() => {
    const counts = new Map<string, number>();
    return queue.map((t) => {
      const n = (counts.get(t.id) ?? 0) + 1;
      counts.set(t.id, n);
      return `${t.id}#${n}`;
    });
  }, [queue]);

  useEffect(() => {
    const pending = pendingReorderFocusRef.current;
    if (!pending) return;
    pendingReorderFocusRef.current = null;
    const container = queueListRef.current;
    if (!container) return;
    const prefer = container.querySelector<HTMLButtonElement>(`button[data-q-move="${pending.idx}:${pending.dir}"]`);
    const fallbackDir = pending.dir === "up" ? "down" : "up";
    const target = (prefer && !prefer.disabled ? prefer : null)
      ?? container.querySelector<HTMLButtonElement>(`button[data-q-move="${pending.idx}:${fallbackDir}"]`);
    target?.focus();
  }, [queue]);

  useEffect(() => {
    userScrolledUntil.current = 0;
    setLyricOffsetSec(readSavedLyricOffset(currentTrack?.id));
    setLiveDurationSec(audio.getDuration());
  }, [audio, currentTrack?.id]);

  useEffect(() => {
    if (tab !== "lyrics") return;
    const syncDur = () => {
      const d = audio.getDuration();
      if (d > 0) setLiveDurationSec((prev) => (Math.abs(prev - d) > 0.25 ? d : prev));
    };
    syncDur();
    return audio.subscribeTime(syncDur);
  }, [audio, tab, currentTrack?.id]);

  const nudgeLyricOffset = useCallback((delta: number) => {
    setLyricOffsetSec((prev) => {
      const next = Math.max(-LYRIC_OFFSET_MAX_SEC, Math.min(LYRIC_OFFSET_MAX_SEC, Math.round((prev + delta) * 4) / 4));
      writeSavedLyricOffset(currentTrack?.id, next);
      return next;
    });
  }, [currentTrack?.id]);

  const resetLyricOffset = useCallback(() => {
    setLyricOffsetSec(0);
    writeSavedLyricOffset(currentTrack?.id, 0);
  }, [currentTrack?.id]);

  useEffect(() => {
    const onOffset = (e: Event) => {
      const detail = (e as CustomEvent<{ trackId?: string; sec?: number }>).detail;
      if (!detail || detail.trackId === currentTrack?.id) {
        setLyricOffsetSec(typeof detail?.sec === "number" ? detail.sec : readSavedLyricOffset(currentTrack?.id));
      }
    };
    window.addEventListener("cadence-lyric-offset", onOffset);
    return () => window.removeEventListener("cadence-lyric-offset", onOffset);
  }, [currentTrack?.id]);

  useEffect(() => {
    if (tab !== "lyrics") return;
    const scroller = (lyricsPanelRef.current?.closest(".scroll-region") as HTMLElement | null) ?? lyricsPanelRef.current;
    if (!scroller) return;
    const mark = () => { userScrolledUntil.current = performance.now() + 3500; };
    const onScroll = () => { if (performance.now() >= progScrollUntil.current) mark(); };
    scroller.addEventListener("wheel", mark, { passive: true });
    scroller.addEventListener("touchstart", mark, { passive: true });
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => { scroller.removeEventListener("wheel", mark); scroller.removeEventListener("touchstart", mark); scroller.removeEventListener("scroll", onScroll); };
  }, [tab]);

  useEffect(() => {
    if (tab !== "lyrics") return;
    const sync = () => {
      const next = syncedLines.length ? findActiveLyricIndex(syncedLines, audio.getCurrentTime(), lyricOffsetSec) : -1;
      setActiveLyricIdx((p) => (p === next ? p : next));
    };
    sync();
    return audio.subscribeTime(sync);
  }, [audio, tab, syncedLines, lyricOffsetSec]);

  useEffect(() => {
    if (tab !== "lyrics" || activeLyricIdx < 0 || performance.now() < userScrolledUntil.current || !activeLyricRef.current) return;
    progScrollUntil.current = performance.now() + 550;
    activeLyricRef.current.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "center" });
  }, [tab, activeLyricIdx]);

  const visibleQueue = qWin.start === 0 && qWin.end === queue.length ? queue : queue.slice(qWin.start, qWin.end);

  return (
    <div className="view-stack">
      <div className="view-header">
        <div className="view-header__copy">
          <h1 className="view-title">Up Next &amp; Notation</h1>
          <p className="view-subtitle">Playback queue, synced lyrics, guitar tabs, and engraved sheet music</p>
        </div>
        <div className="view-header__actions">
          <button type="button" className={`pill-btn pill-btn--sm ${autoRadio ? "pill-btn--accent" : ""}`} onClick={onToggleAutoRadio}>
            <Radio size={13} /><span>Auto-Radio {autoRadio ? "On" : "Off"}</span>
          </button>
          {currentIndex >= 0 && (
            <button type="button" className="pill-btn pill-btn--sm" onClick={onLoadUpNextNow} disabled={autoRadioLoading}>
              <ListPlus size={13} /><span>{autoRadioLoading ? "Finding Similar…" : "Queue Similar"}</span>
            </button>
          )}
          {queue.length > 0 && (
            <button type="button"
              className={`pill-btn pill-btn--sm ${armedClear === "queue" ? "pill-btn--danger" : "pill-btn--ghost"}`}
              aria-label={armedClear === "queue" ? "Confirm clearing playback queue" : "Clear playback queue"}
              onClick={() => confirmClear("queue", onClearQueue)}>
              <Trash2 size={13} aria-hidden="true" /><span>{armedClear === "queue" ? "Confirm?" : "Clear"}</span>
            </button>
          )}
        </div>
      </div>

      <div className="toolbar-row">
        <CadenceSegmentedTabs
          value={tab}
          options={[
            { value: "upnext" as const, label: `Up Next (${queue.length})` },
            { value: "lyrics" as const, label: syncedLines.length > 0 ? "Lyrics & Sheet · Synced" : "Lyrics & Sheet" },
            { value: "history" as const, label: `History (${history.length})` },
          ]}
          onChange={(id) => { resetClearConfirm(); setTab(id); }}
          ariaLabel="Queue sections"
        />
      </div>

      {tab === "upnext" && (queue.length === 0 ? (
        <div className="empty-capsule">
          <div className="empty-capsule__title">Queue is empty</div>
          <div className="empty-capsule__hint">Play any track and Auto-Radio will keep related songs lined up next.</div>
        </div>
      ) : (
        <div ref={queueListRef} className="track-list" role="list"
          style={qWin.padTop || qWin.padBottom ? { paddingTop: qWin.padTop, paddingBottom: qWin.padBottom } : undefined}>
          {visibleQueue.map((track, off) => {
            const idx = qWin.start + off, isCur = idx === currentIndex;
            return (
              <div key={queueKeys[idx]} role="listitem" tabIndex={0} className={`track-row ${isCur ? "track-row--active" : ""}`}
                onClick={() => onPlayQueueIndex(idx)}
                onKeyDown={(e) => { if (e.target === e.currentTarget && e.key === "Enter") { e.preventDefault(); e.stopPropagation(); onPlayQueueIndex(idx); } }}>
                <div className="track-index">{String(idx + 1).padStart(2, "0")}</div>
                <div className="track-art"><ArtworkImg rawUrl={track.artworkUrl} size="thumb" fallback={<Music size={16} />} /><span className="track-art__play" aria-hidden="true"><Play size={14} fill="currentColor" /></span></div>
                <div className="track-primary"><div className="track-title" title={track.title}>{track.title}</div><div className="track-artist" title={track.artist}>{track.artist}</div></div>
                <div className="track-album" title={isCur ? "Now playing" : track.album || undefined}>{isCur ? "Now playing" : track.album}</div>
                <div className="track-row-right">
                  <span className="provider-pill">{providerLabel(track.provider)}</span>
                  <span className="mono-num track-duration">{track.durationMs > 0 ? formatClock(track.durationMs, true) : "—"}</span>
                </div>
                <div className="track-actions" onClick={(e) => e.stopPropagation()}>
                  <button type="button" data-q-move={`${idx}:up`} className="icon-circle icon-circle--sm track-action-reveal" disabled={idx === 0}
                    onClick={() => { pendingReorderFocusRef.current = { idx: idx - 1, dir: "up" }; onMoveQueueItem(idx, idx - 1); }} aria-label={`Move ${track.title} up`} title="Move up"><ArrowUp size={13} aria-hidden="true" /></button>
                  <button type="button" data-q-move={`${idx}:down`} className="icon-circle icon-circle--sm track-action-reveal" disabled={idx === queue.length - 1}
                    onClick={() => { pendingReorderFocusRef.current = { idx: idx + 1, dir: "down" }; onMoveQueueItem(idx, idx + 1); }} aria-label={`Move ${track.title} down`} title="Move down"><ArrowDown size={13} aria-hidden="true" /></button>
                  <button type="button" className="icon-circle icon-circle--sm track-action-reveal" onClick={() => onRemoveQueueItem(idx)} aria-label={`Remove ${track.title} from queue`} title="Remove from queue"><Trash2 size={13} aria-hidden="true" /></button>
                </div>
              </div>
            );
          })}
        </div>
      ))}

      {tab === "lyrics" && (
        <div ref={lyricsPanelRef} className="glass-raised lyrics-panel">
          <div className="queue-lyrics-bar">
            <div className="queue-lyrics-bar__track">{currentTrack ? `${currentTrack.title} — ${currentTrack.artist}` : "Play any song to load lyrics, tabs, and sheet music"}</div>
            {syncedLines.length > 0 && (
              <div className="queue-offset-ctrl" aria-label="Lyric sync offset">
                <button type="button" className="icon-circle icon-circle--xs" onClick={() => nudgeLyricOffset(-1)} title="Delay lyrics (-1s)" aria-label="Delay lyrics by 1 second"><Minus size={11} /></button>
                <button type="button" className="queue-offset-pill mono-num" onClick={resetLyricOffset} title="Click to reset offset (or use +/- to sync)" aria-label={`Lyric offset ${lyricOffsetSec.toFixed(2)} seconds, click to reset`}>
                  {lyricOffsetSec > 0 ? `+${lyricOffsetSec.toFixed(2)}s` : `${lyricOffsetSec.toFixed(2)}s`}
                </button>
                <button type="button" className="icon-circle icon-circle--xs" onClick={() => nudgeLyricOffset(1)} title="Advance lyrics (+1s)" aria-label="Advance lyrics by 1 second"><Plus size={11} /></button>
              </div>
            )}
            <div className="pill-tabs" role="tablist" aria-label="Notation mode">
              <button type="button" role="tab" aria-selected={!lyricsChords.enabled}
                className={`pill-tab ${!lyricsChords.enabled ? "pill-tab--active" : ""}`}
                onClick={() => onChangeLyricsChords({ ...lyricsChords, enabled: false })}>Lyrics</button>
              {([
                ["chords", "Chords"],
                ["tabs", "Tabs"],
                ["sheet", "Sheet"],
                ["scoreTab", "Both"],
              ] as Array<[NotationMode, string]>).map(([modeId, label]) => (
                <button
                  key={modeId}
                  type="button"
                  role="tab"
                  disabled={currentTrack?.provider === "radio"}
                  aria-selected={lyricsChords.enabled && (lyricsChords.notationMode || "chords") === modeId}
                  className={`pill-tab ${lyricsChords.enabled && (lyricsChords.notationMode || "chords") === modeId ? "pill-tab--active" : ""}`}
                  onClick={() => onChangeLyricsChords({ ...lyricsChords, enabled: true, notationMode: modeId })}
                >
                  {modeId === "tabs" ? <Guitar size={12} /> : modeId === "sheet" ? <FileMusic size={12} /> : null}
                  <span>{label}</span>
                </button>
              ))}
            </div>
          </div>
          {lyricsChords.enabled && currentTrack && currentTrack.provider !== "radio" && (lyricsChords.notationMode || "chords") !== "chords" ? (
            <Suspense fallback={<div className="chord-skeleton" aria-label="Loading notation engine"><div className="chord-skeleton__row" /><div className="chord-skeleton__row chord-skeleton__row--med" /></div>}>
              <SheetMusicPane
                variant="panel"
                hideModeSwitcher
                audio={audio}
                trackId={currentTrack.id}
                trackTitle={currentTrack.title}
                trackArtist={currentTrack.artist}
                trackDurationSec={liveDurationSec > 0 ? liveDurationSec : (currentTrack.durationMs > 0 ? currentTrack.durationMs / 1000 : 0)}
                config={lyricsChords}
                sheetData={sheetData}
                sheetLoading={sheetLoading}
                sheetError={sheetError}
                chordChart={chordChart}
                onSeek={onSeek}
                onChangeConfig={onChangeLyricsChords}
                onSelectVersion={(url) => onSelectSheetVersion?.(url)}
                onSearchCustom={(q) => onSearchCustomSheet?.(q)}
                onOpenLocalScore={() => (onOpenLocalScore ? onOpenLocalScore() : Promise.resolve())}
                onRetry={() => onRetrySheet?.()}
              />
            </Suspense>
          ) : lyricsChords.enabled && currentTrack && currentTrack.provider !== "radio" ? (
            <ChordLyricsPane variant="panel" hideModeSwitcher trackId={currentTrack.id} trackTitle={currentTrack.title} trackArtist={currentTrack.artist}
              config={lyricsChords} chordChart={chordChart} chordLoading={chordLoading} chordError={chordError}
              lyrics={lyrics} lyricsLoading={lyricsLoading} syncedLines={syncedLines} activeLyricIdx={activeLyricIdx}
              lyricOffsetSec={lyricOffsetSec} activeLyricRef={activeLyricRef} onSeek={onSeek} onChangeConfig={onChangeLyricsChords}
              onSelectVersion={onSelectChordVersion} onSearchCustomChart={onSearchCustomChordChart} />
          ) : lyricsLoading ? (
            <div className="chord-skeleton" aria-label="Loading lyrics">
              {["--med", "", "--short", "--med", ""].map((m, i) => <div key={i} className={`chord-skeleton__row ${m ? `chord-skeleton__row${m}` : ""}`} />)}
            </div>
          ) : syncedLines.length > 0 ? (
            <div className="queue-lyrics-lines">
              {syncedLines.map((line, i) => (
                <button key={`${line.timeSec}-${i}`} ref={i === activeLyricIdx ? (activeLyricRef as RefObject<HTMLButtonElement | null>) : undefined}
                  type="button" className={`queue-lyric-line ${i === activeLyricIdx ? "queue-lyric-line--active" : ""}`}
                  onClick={() => onSeek(Math.max(0, line.timeSec - lyricOffsetSec))}>{line.text}</button>
              ))}
            </div>
          ) : lyrics?.plainLyrics?.trim() ? (
            <pre className="queue-plain-lyrics">{lyrics.plainLyrics}</pre>
          ) : lyrics?.instrumental ? (
            <div className="lyrics-empty-state">Instrumental track</div>
          ) : lyricsError ? (
            <div className="lyrics-empty-state">
              <div className="lyrics-empty-state__msg">Could not load lyrics: {lyricsError}</div>
              {onRetryLyrics && <button type="button" className="pill-btn pill-btn--accent pill-btn--sm" onClick={onRetryLyrics}><RotateCcw size={13} /><span>Retry Lyrics</span></button>}
            </div>
          ) : (
            <div className="lyrics-empty-state">{currentIndex >= 0 ? "No lyrics found for this track on LRCLIB." : "Play a track to load time-synced lyrics."}</div>
          )}
        </div>
      )}

      {tab === "history" && (history.length === 0 ? (
        <div className="empty-capsule">
          <div className="empty-capsule__title">No playback history yet</div>
          <div className="empty-capsule__hint">Tracks played during this session appear here.</div>
        </div>
      ) : (
        <div className="track-list" role="list">
          {history.map((track, idx) => (
            <div key={`${track.id}-hist-${idx}`} role="listitem" tabIndex={0} className="track-row"
              onClick={() => onPlayHistoryTrack(track)}
              onKeyDown={(e) => { if (e.target === e.currentTarget && e.key === "Enter") { e.preventDefault(); e.stopPropagation(); onPlayHistoryTrack(track); } }}>
              <div className="track-index">{String(idx + 1).padStart(2, "0")}</div>
              <div className="track-art"><ArtworkImg rawUrl={track.artworkUrl} size="thumb" fallback={<Music size={16} />} /><span className="track-art__play" aria-hidden="true"><Play size={14} fill="currentColor" /></span></div>
              <div className="track-primary"><div className="track-title" title={track.title}>{track.title}</div><div className="track-artist" title={track.artist}>{track.artist}</div></div>
              <div className="track-album" title={track.album || undefined}>{track.album}</div>
              <div className="track-row-right"><span className="provider-pill">{providerLabel(track.provider)}</span></div>
              <div className="track-actions" onClick={(e) => e.stopPropagation()}>
                <button type="button" className="icon-circle icon-circle--sm track-action-reveal" aria-label={`Replay ${track.title}`} title="Replay track" onClick={() => onPlayHistoryTrack(track)}><Play size={14} /></button>
              </div>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
});
