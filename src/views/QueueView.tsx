import { memo, RefObject, useEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Guitar, Music, Play, Radio, RotateCcw, Sparkles, Trash2 } from "lucide-react";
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
    <div>
      <div className="view-header">
        <div>
          <h1 className="view-title">Up Next & Live Lyrics</h1>
          <p className="view-subtitle">
            YouTube Music-style Auto-Radio queue, live synced lyrics (click any line to seek), and session history
          </p>
        </div>

        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button
            type="button"
            className={`pill-btn ${autoRadio ? "pill-btn--accent" : ""}`}
            onClick={onToggleAutoRadio}
          >
            <Radio size={14} />
            <span>Auto-Radio {autoRadio ? "On" : "Off"}</span>
          </button>
          {currentIndex >= 0 && (
            <button
              type="button"
              className="pill-btn"
              onClick={onLoadUpNextNow}
              disabled={autoRadioLoading}
            >
              <Sparkles size={14} />
              <span>{autoRadioLoading ? "Finding Similar..." : "Add Similar Songs"}</span>
            </button>
          )}
          {queue.length > 0 && (
            <button type="button" className="pill-btn pill-btn--ghost" onClick={onClearQueue}>
              <Trash2 size={14} />
              <span>Clear</span>
            </button>
          )}
        </div>
      </div>

      <div style={{ marginBottom: 16 }}>
        <div className="pill-tabs" role="tablist">
          <button
            type="button"
            className={`pill-tab ${tab === "upnext" ? "pill-tab--active" : ""}`}
            onClick={() => setTab("upnext")}
          >
            Up Next ({queue.length})
          </button>
          <button
            type="button"
            className={`pill-tab ${tab === "lyrics" ? "pill-tab--active" : ""}`}
            onClick={() => setTab("lyrics")}
          >
            Lyrics {syncedLines.length > 0 ? "· Synced" : ""}
          </button>
          <button
            type="button"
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
              <div style={{ fontWeight: 700, fontSize: 16, marginBottom: 6 }}>Queue is empty</div>
              <div style={{ color: "var(--ink-muted)", fontSize: 13 }}>
                Play any track and Auto-Radio will automatically keep similar songs queued up next.
              </div>
            </div>
          ) : (
            <div
              ref={queueListRef}
              className="track-list"
              role="list"
              style={{
                marginBottom: 26,
                ...(queueWindow.padTop > 0 || queueWindow.padBottom > 0
                  ? { paddingTop: queueWindow.padTop, paddingBottom: queueWindow.padBottom }
                  : {}),
              }}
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
                    </div>
                    <div className="track-primary">
                      <div className="track-title">{track.title}</div>
                      <div className="track-artist">{track.artist}</div>
                    </div>
                    <div className="track-album">{isCurrent ? "Now playing" : track.album}</div>
                    <div className="track-row-right">
                      <span className="provider-pill">{providerLabel(track.provider)}</span>
                      <span className="mono-num" style={{ fontSize: 12, color: "var(--ink-muted)" }}>
                        {track.durationMs > 0 ? formatClock(track.durationMs, true) : "—"}
                      </span>
                    </div>
                    <div className="track-actions" onClick={(e) => e.stopPropagation()}>
                      <button
                        type="button"
                        className="icon-circle"
                        disabled={idx === 0}
                        onClick={() => onMoveQueueItem(idx, idx - 1)}
                        aria-label="Move up"
                        style={{ width: 30, height: 30 }}
                      >
                        <ArrowUp size={13} />
                      </button>
                      <button
                        type="button"
                        className="icon-circle"
                        disabled={idx === queue.length - 1}
                        onClick={() => onMoveQueueItem(idx, idx + 1)}
                        aria-label="Move down"
                        style={{ width: 30, height: 30 }}
                      >
                        <ArrowDown size={13} />
                      </button>
                      <button
                        type="button"
                        className="icon-circle"
                        onClick={() => onRemoveQueueItem(idx)}
                        aria-label="Remove from queue"
                        style={{ width: 30, height: 30 }}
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
        <div ref={lyricsPanelRef} className="glass-raised" style={{ padding: 24 }}>
          <div className="queue-lyrics-bar">
            <div style={{ fontSize: 12.5, color: "var(--ink-muted)", fontWeight: 600 }}>
              {currentTrack
                ? `${currentTrack.title} — ${currentTrack.artist}`
                : "Play any song to load lyrics and chords"}
            </div>
            <button
              type="button"
              className={`pill-btn ${lyricsChords.enabled ? "pill-btn--accent" : ""}`}
              style={{ minHeight: 32, padding: "5px 12px", fontSize: 12 }}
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
            <div style={{ color: "var(--ink-muted)", textAlign: "center", padding: 24 }}>
              Fetching lyrics from LRCLIB...
            </div>
          ) : lyrics?.instrumental ? (
            <div style={{ textAlign: "center", padding: 24, color: "var(--ink-muted)" }}>
              Instrumental track
            </div>
          ) : syncedLines.length > 0 ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              {syncedLines.map((line, i) => {
                const isActive = i === activeLyricIdx;
                return (
                  <button
                    key={`${line.timeSec}-${i}`}
                    ref={isActive ? (activeLyricRef as RefObject<HTMLButtonElement | null>) : undefined}
                    type="button"
                    onClick={() => onSeek(line.timeSec)}
                    style={{
                      border: 0,
                      background: isActive ? "var(--accent-soft)" : "transparent",
                      color: isActive ? "var(--ink)" : "var(--ink-muted)",
                      fontSize: isActive ? 20 : 16,
                      fontWeight: isActive ? 800 : 500,
                      textAlign: "left",
                      padding: "8px 14px",
                      borderRadius: "var(--r-row)",
                      cursor: "pointer",
                      transition: "all 180ms ease",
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
                fontSize: 15,
                lineHeight: 1.75,
                whiteSpace: "pre-wrap",
                color: "var(--ink)",
              }}
            >
              {lyrics.plainLyrics}
            </pre>
          ) : lyricsError ? (
            <div style={{ textAlign: "center", padding: 24, color: "var(--ink-muted)" }}>
              <div style={{ marginBottom: 12 }}>Could not load lyrics: {lyricsError}</div>
              {onRetryLyrics && (
                <button
                  type="button"
                  className="pill-btn pill-btn--accent"
                  onClick={onRetryLyrics}
                >
                  <RotateCcw size={13} />
                  <span>Retry Lyrics</span>
                </button>
              )}
            </div>
          ) : (
            <div style={{ textAlign: "center", padding: 24, color: "var(--ink-muted)" }}>
              {currentIndex >= 0
                ? "No lyrics found for this track on LRCLIB."
                : "Play a track to load synced lyrics automatically."}
            </div>
          )}
        </div>
      )}

      {tab === "history" && (
        <>
          {history.length === 0 ? (
            <div className="empty-capsule">
              <div style={{ fontWeight: 700, fontSize: 16, marginBottom: 6 }}>No playback history yet</div>
              <div style={{ color: "var(--ink-muted)", fontSize: 13 }}>
                Tracks you play during this session appear here.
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
                        className="icon-circle"
                        aria-label={`Replay ${track.title}`}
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
