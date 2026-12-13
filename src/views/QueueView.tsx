import { memo, RefObject, useEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Guitar, ListPlus, Music, Play, Radio, RotateCcw, Trash2 } from "lucide-react";
import { ChordChartData, LyricsChordConfig, LyricsData, Track } from "../api/bridge";
import { AudioEngine } from "../audio/AudioEngine";
import { ArtworkImg } from "../components/ArtworkImg";
import { ChordLyricsPane } from "../components/ChordLyricsPane";
import { useVirtualWindow } from "../components/TrackList";
import { findActiveLyricIndex, formatClock, parseSyncedLyrics, providerLabel } from "../utils/format";

interface QueueViewProps {
  audio: AudioEngine;
  queue: Track[];
  currentIndex: number;
  currentTrack: Track | null;
  history: Track[];
  proxyBase: string;
  autoRadio: boolean;
  autoRadioLoading: boolean;
  lyrics: LyricsData | null;
  lyricsLoading: boolean;
  lyricsError?: string | null;
  lyricsChords: LyricsChordConfig;
  chordChart: ChordChartData | null;
  chordLoading: boolean;
  chordError: string | null;
  onToggleAutoRadio: () => void;
  onLoadUpNextNow: () => void;
  onSeek: (seconds: number) => void;
  onPlayQueueIndex: (index: number) => void;
  onMoveQueueItem: (from: number, to: number) => void;
  onRemoveQueueItem: (index: number) => void;
  onClearQueue: () => void;
  onPlayHistoryTrack: (track: Track) => void;
  onRetryLyrics?: () => void;
  onChangeLyricsChords: (next: LyricsChordConfig) => void;
  onSelectChordVersion: (url: string) => void;
  onSearchCustomChordChart: (query: string) => void;
}

export const QueueView = memo(function QueueView({
  audio,
  queue,
  currentIndex,
  currentTrack,
  history,
  proxyBase: _proxyBase,
  autoRadio,
  autoRadioLoading,
  lyrics,
  lyricsLoading,
  lyricsError = null,
  lyricsChords,
  chordChart,
  chordLoading,
  chordError,
  onToggleAutoRadio,
  onLoadUpNextNow,
  onSeek,
  onPlayQueueIndex,
  onMoveQueueItem,
  onRemoveQueueItem,
  onClearQueue,
  onPlayHistoryTrack,
  onRetryLyrics,
  onChangeLyricsChords,
  onSelectChordVersion,
  onSearchCustomChordChart,
}: QueueViewProps) {
  const [tab, setTab] = useState<"upnext" | "lyrics" | "history">("upnext");
  const [activeLyricIdx, setActiveLyricIdx] = useState(-1);
  const activeLyricRef = useRef<HTMLElement | null>(null);
  const lyricsPanelRef = useRef<HTMLDivElement | null>(null);
  const userScrolledUntilRef = useRef(0);
  const programmaticScrollUntilRef = useRef(0);
  const queueListRef = useRef<HTMLDivElement | null>(null);
  const queueWindow = useVirtualWindow(queueListRef, tab === "upnext" ? queue.length : 0);

  const syncedLines = useMemo(() => parseSyncedLyrics(lyrics?.syncedLyrics), [lyrics?.syncedLyrics]);

  useEffect(() => {
    userScrolledUntilRef.current = 0;
  }, [currentTrack?.id]);

  // Pause auto-scroll for 3.5s whenever user manually scrolls inside the Lyrics tab
  useEffect(() => {
    if (tab !== "lyrics") return;
    const scroller =
      (lyricsPanelRef.current?.closest(".scroll-region") as HTMLElement | null) ??
      lyricsPanelRef.current;
    if (!scroller) return;
    const markUserScroll = () => {
      userScrolledUntilRef.current = performance.now() + 3500;
    };
    const onScroll = () => {
      if (performance.now() < programmaticScrollUntilRef.current) return;
      markUserScroll();
    };
    scroller.addEventListener("wheel", markUserScroll, { passive: true });
    scroller.addEventListener("touchstart", markUserScroll, { passive: true });
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      scroller.removeEventListener("wheel", markUserScroll);
      scroller.removeEventListener("touchstart", markUserScroll);
      scroller.removeEventListener("scroll", onScroll);
    };
  }, [tab]);

  useEffect(() => {
    if (tab !== "lyrics") return;
    const syncLyric = () => {
      if (syncedLines.length === 0) {
        setActiveLyricIdx((prev) => (prev === -1 ? prev : -1));
        return;
      }
      const active = findActiveLyricIndex(syncedLines, audio.getCurrentTime());
      setActiveLyricIdx((prev) => (prev === active ? prev : active));
    };
    syncLyric();
    return audio.subscribeTime(syncLyric);
  }, [audio, tab, syncedLines]);

  useEffect(() => {
    if (tab !== "lyrics" || activeLyricIdx < 0) return;
    if (performance.now() < userScrolledUntilRef.current) return;
    if (activeLyricRef.current) {
      programmaticScrollUntilRef.current = performance.now() + 550;
      activeLyricRef.current.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, [tab, activeLyricIdx]);

  return (
    <div className="view-stack">
      <div className="view-header">
        <div className="view-header__copy">
          <h1 className="view-title">Up Next &amp; Lyrics</h1>
          <p className="view-subtitle">
            Playback queue, time-synced lyrics, and recent plays
          </p>
        </div>

        <div className="view-header__actions">
          <button
            type="button"
            className={`pill-btn pill-btn--sm ${autoRadio ? "pill-btn--accent" : ""}`}
            onClick={onToggleAutoRadio}
          >
            <Radio size={13} />
            <span>Auto-Radio {autoRadio ? "On" : "Off"}</span>
          </button>
          {currentIndex >= 0 && (
            <button
              type="button"
              className="pill-btn pill-btn--sm"
              onClick={onLoadUpNextNow}
              disabled={autoRadioLoading}
            >
              <ListPlus size={13} />
              <span>{autoRadioLoading ? "Finding Similar…" : "Queue Similar"}</span>
            </button>
          )}
          {queue.length > 0 && (
            <button type="button" className="pill-btn pill-btn--ghost pill-btn--sm" onClick={onClearQueue}>
              <Trash2 size={13} />
              <span>Clear</span>
            </button>
          )}
        </div>
      </div>

      <div className="toolbar-row">
        <div className="pill-tabs" role="tablist" aria-label="Queue sections">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "upnext"}
            className={`pill-tab ${tab === "upnext" ? "pill-tab--active" : ""}`}
            onClick={() => setTab("upnext")}
          >
            Up Next ({queue.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "lyrics"}
            className={`pill-tab ${tab === "lyrics" ? "pill-tab--active" : ""}`}
            onClick={() => setTab("lyrics")}
          >
            Lyrics {syncedLines.length > 0 ? "· Synced" : ""}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "history"}
            className={`pill-tab ${tab === "history" ? "pill-tab--active" : ""}`}
            onClick={() => setTab("history")}
          >
            History ({history.length})
          </button>
        </div>
      </div>

      {tab === "upnext" && (
        <>
          {queue.length === 0 ? (
            <div className="empty-capsule">
              <div className="empty-capsule__title">Queue is empty</div>
              <div className="empty-capsule__hint">
                Play any track and Auto-Radio will keep related songs lined up next.
              </div>
            </div>
          ) : (
            <div
              ref={queueListRef}
              className="track-list"
              role="list"
              style={
                queueWindow.padTop > 0 || queueWindow.padBottom > 0
                  ? { paddingTop: queueWindow.padTop, paddingBottom: queueWindow.padBottom }
                  : undefined
              }
            >
              {(queueWindow.start === 0 && queueWindow.end === queue.length
                ? queue
                : queue.slice(queueWindow.start, queueWindow.end)
              ).map((track, offset) => {
                const idx = queueWindow.start + offset;
                const isCurrent = idx === currentIndex;
                return (
                  <div
                    key={`${track.id}-q-${idx}`}
                    role="listitem"
                    tabIndex={0}
                    className={`track-row ${isCurrent ? "track-row--active" : ""}`}
                    onClick={() => onPlayQueueIndex(idx)}
                    onKeyDown={(e) => {
                      if (e.target !== e.currentTarget) return;
                      if (e.key === "Enter") {
                        e.preventDefault();
                        e.stopPropagation();
                        onPlayQueueIndex(idx);
                      }
                    }}
                  >
                    <div className="track-index">{String(idx + 1).padStart(2, "0")}</div>
                    <div className="track-art">
                      <ArtworkImg rawUrl={track.artworkUrl} size="thumb" fallback={<Music size={16} />} />
                      <span className="track-art__play" aria-hidden="true">
                        <Play size={14} fill="currentColor" />
                      </span>
                    </div>
                    <div className="track-primary">
                      <div className="track-title">{track.title}</div>
                      <div className="track-artist">{track.artist}</div>
                    </div>
                    <div className="track-album">{isCurrent ? "Now playing" : track.album}</div>
                    <div className="track-row-right">
                      <span className="provider-pill">{providerLabel(track.provider)}</span>
                      <span className="mono-num track-duration">
                        {track.durationMs > 0 ? formatClock(track.durationMs, true) : "—"}
                      </span>
                    </div>
                    <div className="track-actions" onClick={(e) => e.stopPropagation()}>
                      <button
                        type="button"
                        className="icon-circle icon-circle--sm track-action-reveal"
                        disabled={idx === 0}
                        onClick={() => onMoveQueueItem(idx, idx - 1)}
                        aria-label="Move up"
                        title="Move up"
                      >
                        <ArrowUp size={13} />
                      </button>
                      <button
                        type="button"
                        className="icon-circle icon-circle--sm track-action-reveal"
                        disabled={idx === queue.length - 1}
                        onClick={() => onMoveQueueItem(idx, idx + 1)}
                        aria-label="Move down"
                        title="Move down"
                      >
                        <ArrowDown size={13} />
                      </button>
                      <button
                        type="button"
                        className="icon-circle icon-circle--sm track-action-reveal"
                        onClick={() => onRemoveQueueItem(idx)}
                        aria-label="Remove from queue"
                        title="Remove from queue"
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}

      {tab === "lyrics" && (
        <div ref={lyricsPanelRef} className="glass-raised lyrics-panel">
          <div className="queue-lyrics-bar">
            <div className="queue-lyrics-bar__track">
              {currentTrack
                ? `${currentTrack.title} — ${currentTrack.artist}`
                : "Play any song to load lyrics and chords"}
            </div>
            <button
              type="button"
              className={`pill-btn pill-btn--sm ${lyricsChords.enabled ? "pill-btn--accent" : ""}`}
              onClick={() =>
                onChangeLyricsChords({ ...lyricsChords, enabled: !lyricsChords.enabled })
              }
            >
              <Guitar size={13} />
              <span>Chord Mode {lyricsChords.enabled ? "On" : "Off"}</span>
            </button>
          </div>

          {lyricsChords.enabled && currentTrack && currentTrack.provider !== "radio" ? (
            <ChordLyricsPane
              variant="panel"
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
              activeLyricRef={activeLyricRef}
              onSeek={onSeek}
              onChangeConfig={onChangeLyricsChords}
              onSelectVersion={onSelectChordVersion}
              onSearchCustomChart={onSearchCustomChordChart}
            />
          ) : lyricsLoading ? (
            <div className="chord-skeleton" aria-label="Loading lyrics">
              <div className="chord-skeleton__row chord-skeleton__row--med" />
              <div className="chord-skeleton__row" />
              <div className="chord-skeleton__row chord-skeleton__row--short" />
              <div className="chord-skeleton__row chord-skeleton__row--med" />
              <div className="chord-skeleton__row" />
            </div>
          ) : lyrics?.instrumental ? (
            <div className="lyrics-empty-state">Instrumental track</div>
          ) : syncedLines.length > 0 ? (
            <div className="queue-lyrics-lines">
              {syncedLines.map((line, i) => {
                const isActive = i === activeLyricIdx;
                return (
                  <button
                    key={`${line.timeSec}-${i}`}
                    ref={isActive ? (activeLyricRef as RefObject<HTMLButtonElement | null>) : undefined}
                    type="button"
                    className={`queue-lyric-line ${isActive ? "queue-lyric-line--active" : ""}`}
                    onClick={() => onSeek(line.timeSec)}
                  >
                    {line.text}
                  </button>
                );
              })}
            </div>
          ) : lyrics?.plainLyrics ? (
            <pre className="queue-plain-lyrics">{lyrics.plainLyrics}</pre>
          ) : lyricsError ? (
            <div className="lyrics-empty-state">
              <div className="lyrics-empty-state__msg">Could not load lyrics: {lyricsError}</div>
              {onRetryLyrics && (
                <button
                  type="button"
                  className="pill-btn pill-btn--accent pill-btn--sm"
                  onClick={onRetryLyrics}
                >
                  <RotateCcw size={13} />
                  <span>Retry Lyrics</span>
                </button>
              )}
            </div>
          ) : (
            <div className="lyrics-empty-state">
              {currentIndex >= 0
                ? "No lyrics found for this track on LRCLIB."
                : "Play a track to load time-synced lyrics."}
            </div>
          )}
        </div>
      )}

      {tab === "history" && (
        <>
          {history.length === 0 ? (
            <div className="empty-capsule">
              <div className="empty-capsule__title">No playback history yet</div>
              <div className="empty-capsule__hint">
                Tracks played during this session appear here.
              </div>
            </div>
          ) : (
            <div className="track-list" role="list">
              {history.map((track, idx) => (
                <div
                  key={`${track.id}-hist-${idx}`}
                  role="listitem"
                  tabIndex={0}
                  className="track-row"
                  onClick={() => onPlayHistoryTrack(track)}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget) return;
                    if (e.key === "Enter") {
                      e.preventDefault();
                      e.stopPropagation();
                      onPlayHistoryTrack(track);
                    }
                  }}
                >
                  <div className="track-index">{String(idx + 1).padStart(2, "0")}</div>
                  <div className="track-art">
                    <ArtworkImg rawUrl={track.artworkUrl} size="thumb" fallback={<Music size={16} />} />
                    <span className="track-art__play" aria-hidden="true">
                      <Play size={14} fill="currentColor" />
                    </span>
                  </div>
                  <div className="track-primary">
                    <div className="track-title">{track.title}</div>
                    <div className="track-artist">{track.artist}</div>
                  </div>
                  <div className="track-album">{track.album}</div>
                  <div className="track-row-right">
                    <span className="provider-pill">{providerLabel(track.provider)}</span>
                  </div>
                  <div className="track-actions" onClick={(e) => e.stopPropagation()}>
                    <button
                      type="button"
                      className="icon-circle icon-circle--sm track-action-reveal"
                      aria-label={`Replay ${track.title}`}
                      title="Replay track"
                      onClick={() => onPlayHistoryTrack(track)}
                    >
                      <Play size={14} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
});
