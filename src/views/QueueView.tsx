import { useMemo, useState } from "react";
import { ArrowDown, ArrowUp, Music, Play, Radio, Sparkles, Trash2 } from "lucide-react";
import { LyricsData, resolveArtworkUrl, Track } from "../api/bridge";
import { formatClock, parseSyncedLyrics, providerLabel } from "../utils/format";

interface QueueViewProps {
  queue: Track[];
  currentIndex: number;
  history: Track[];
  proxyBase: string;
  autoRadio: boolean;
  autoRadioLoading: boolean;
  currentTime: number;
  lyrics: LyricsData | null;
  lyricsLoading: boolean;
  onToggleAutoRadio: () => void;
  onLoadUpNextNow: () => void;
  onSeek: (seconds: number) => void;
  onPlayQueueIndex: (index: number) => void;
  onMoveQueueItem: (from: number, to: number) => void;
  onRemoveQueueItem: (index: number) => void;
  onClearQueue: () => void;
  onPlayHistoryTrack: (track: Track) => void;
}

export function QueueView({
  queue,
  currentIndex,
  history,
  proxyBase,
  autoRadio,
  autoRadioLoading,
  currentTime,
  lyrics,
  lyricsLoading,
  onToggleAutoRadio,
  onLoadUpNextNow,
  onSeek,
  onPlayQueueIndex,
  onMoveQueueItem,
  onRemoveQueueItem,
  onClearQueue,
  onPlayHistoryTrack,
}: QueueViewProps) {
  const [tab, setTab] = useState<"upnext" | "lyrics" | "history">("upnext");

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
            <div className="track-list" style={{ marginBottom: 26 }}>
              {queue.map((track, idx) => {
                const isCurrent = idx === currentIndex;
                const artSrc = resolveArtworkUrl(track.artworkUrl, proxyBase);
                return (
                  <div
                    key={`${track.id}-q-${idx}`}
                    className={`track-row ${isCurrent ? "track-row--active" : ""}`}
                    onClick={() => onPlayQueueIndex(idx)}
                  >
                    <div className="track-index">{String(idx + 1).padStart(2, "0")}</div>
                    <div className="track-art">
                      {artSrc ? <img src={artSrc} alt="" /> : <Music size={16} />}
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
        <div className="glass-raised" style={{ padding: 24 }}>
          {lyricsLoading ? (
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
          ) : (
            <div style={{ textAlign: "center", padding: 24, color: "var(--ink-muted)" }}>
              Play a track to load synced lyrics automatically.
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
            <div className="track-list">
              {history.map((track, idx) => {
                const histArtSrc = resolveArtworkUrl(track.artworkUrl, proxyBase);
                return (
                  <div
                    key={`${track.id}-hist-${idx}`}
                    className="track-row"
                    onClick={() => onPlayHistoryTrack(track)}
                  >
                    <div className="track-index">{String(idx + 1).padStart(2, "0")}</div>
                    <div className="track-art">
                      {histArtSrc ? <img src={histArtSrc} alt="" /> : <Music size={16} />}
                    </div>
                    <div className="track-primary">
                      <div className="track-title">{track.title}</div>
                      <div className="track-artist">{track.artist}</div>
                    </div>
                    <div className="track-album">{track.album}</div>
                    <div className="track-row-right">
                      <span className="provider-pill">{providerLabel(track.provider)}</span>
                    </div>
                    <div className="track-actions">
                      <button type="button" className="icon-circle" aria-label="Replay track">
                        <Play size={14} />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}
