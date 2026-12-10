import { FormEvent, memo, RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Check,
  ChevronDown,
  Copy,
  Minus,
  Plus,
  RotateCcw,
  Search,
  Star,
} from "lucide-react";
import type {
  ChordChartData,
  ChordInstrument,
  LyricsChordConfig,
  LyricsData,
} from "../api/bridge";
import { formatClock, SyncedLyricLine } from "../utils/format";
import { registerBackHandler } from "../utils/platform";
import { alignChordsToSyncedLyrics } from "../chords/align";
import {
  ChordLyricSegment,
  groupSegmentsIntoWords,
  parseChordSheet,
} from "../chords/parser";
import {
  previewChordAudio,
  shouldUseFlatsForKey,
  transposeChord,
} from "../chords/theory";
import { ChordDiagramPopover } from "./ChordDiagramPopover";

interface ChordLyricsPaneProps {
  variant: "stage" | "panel";
  trackId?: string;
  trackTitle?: string;
  trackArtist?: string;
  config: LyricsChordConfig;
  chordChart: ChordChartData | null;
  chordLoading: boolean;
  chordError: string | null;
  lyrics: LyricsData | null;
  lyricsLoading?: boolean;
  syncedLines: SyncedLyricLine[];
  activeLyricIdx: number;
  lyricOffsetSec?: number;
  introWaiting?: boolean;
  copiedLineIdx?: number | null;
  activeLyricRef?: RefObject<HTMLElement | null>;
  lyricDepthClass?: (idx: number) => string;
  onSeek: (seconds: number) => void;
  onCopyLyric?: (e: React.MouseEvent, text: string, idx: number) => void;
  onChangeConfig: (next: LyricsChordConfig) => void;
  onSelectVersion: (url: string) => void;
  onSearchCustomChart: (query: string) => void;
}

interface ActiveChordPopover {
  symbol: string;
  rect: DOMRect;
}

function formatVotes(votes: number): string {
  if (votes >= 1000) return `${(votes / 1000).toFixed(1)}k`;
  return String(votes);
}

const ChordSegmentsRow = memo(function ChordSegmentsRow({
  segments,
  semitones,
  preferFlats,
  hasAnyChord,
  onClickChord,
}: {
  segments: ChordLyricSegment[];
  semitones: number;
  preferFlats: boolean;
  hasAnyChord: boolean;
  onClickChord: (e: React.MouseEvent<HTMLElement>, displaySymbol: string) => void;
}) {
  const atoms = useMemo(() => groupSegmentsIntoWords(segments), [segments]);

  if (!hasAnyChord) {
    return (
      <span className="chord-plain-row">
        {segments.map((s) => s.text).join("")}
      </span>
    );
  }

  return (
    <span className="chord-lyric-row">
      {atoms.map((atom, ai) => (
        <span key={ai} className="chord-word-atom">
          {atom.parts.map((part, pi) => {
            const sym = part.chord ? transposeChord(part.chord, semitones, preferFlats) : undefined;
            return (
              <span key={pi} className="chord-seg">
                {sym ? (
                  <button
                    type="button"
                    className="chord-pill chord-pill--interactive"
                    onClick={(e) => onClickChord(e, sym)}
                    title={`Inspect & hear ${sym}`}
                  >
                    {sym}
                  </button>
                ) : (
                  <span className="chord-spacer" aria-hidden="true" />
                )}
                <span className="chord-lyric-frag">{part.text}</span>
              </span>
            );
          })}
          {atom.trailingSpace ? <span className="chord-space">{" "}</span> : null}
        </span>
      ))}
    </span>
  );
});

export const ChordLyricsPane = memo(function ChordLyricsPane({
  variant,
  trackId,
  trackTitle,
  trackArtist,
  config,
  chordChart,
  chordLoading,
  chordError,
  lyrics,
  lyricsLoading = false,
  syncedLines,
  activeLyricIdx,
  lyricOffsetSec = 0,
  introWaiting = false,
  copiedLineIdx = null,
  activeLyricRef,
  lyricDepthClass,
  onSeek,
  onCopyLyric,
  onChangeConfig,
  onSelectVersion,
  onSearchCustomChart,
}: ChordLyricsPaneProps) {
  const [userTranspose, setUserTranspose] = useState(0);
  const [viewOverride, setViewOverride] = useState<"synced" | "sheet" | null>(null);
  const [popover, setPopover] = useState<ActiveChordPopover | null>(null);
  const popoverRef = useRef<ActiveChordPopover | null>(null);
  popoverRef.current = popover;
  const [versionMenuOpen, setVersionMenuOpen] = useState(false);
  const [versionMenuPos, setVersionMenuPos] = useState<{ left: number; top: number } | null>(null);
  const [customQuery, setCustomQuery] = useState("");
  const versionBtnRef = useRef<HTMLButtonElement | null>(null);
  const versionMenuRef = useRef<HTMLDivElement | null>(null);

  // Reset per-track transpose, popovers, and view override when switching songs
  useEffect(() => {
    setUserTranspose(0);
    setViewOverride(null);
    setPopover(null);
    setVersionMenuOpen(false);
    setCustomQuery("");
  }, [trackId]);

  useEffect(() => {
    if (!popover && !versionMenuOpen) return;
    return registerBackHandler(() => {
      if (popover) {
        setPopover(null);
        return true;
      }
      if (versionMenuOpen) {
        setVersionMenuOpen(false);
        return true;
      }
      return false;
    });
  }, [popover, versionMenuOpen]);

  useEffect(() => {
    if (!versionMenuOpen) return;
    const onDown = (e: PointerEvent) => {
      if (
        versionMenuRef.current &&
        !versionMenuRef.current.contains(e.target as Node) &&
        versionBtnRef.current &&
        !versionBtnRef.current.contains(e.target as Node)
      ) {
        setVersionMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setVersionMenuOpen(false);
      }
    };
    const onResize = () => setVersionMenuOpen(false);
    const onScroll = (e: Event) => {
      if (versionMenuRef.current && versionMenuRef.current.contains(e.target as Node)) return;
      setVersionMenuOpen(false);
    };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [versionMenuOpen]);

  const parsedSheet = useMemo(
    () => (chordChart ? parseChordSheet(chordChart.content) : null),
    [chordChart],
  );

  const alignment = useMemo(() => {
    if (!parsedSheet || syncedLines.length === 0) return null;
    return alignChordsToSyncedLyrics(syncedLines, parsedSheet);
  }, [parsedSheet, syncedLines]);

  const canShowSynced = Boolean(alignment && alignment.matchedCount >= 2);
  const effectiveView: "synced" | "sheet" = useMemo(() => {
    if (viewOverride) {
      return viewOverride === "synced" && canShowSynced ? "synced" : "sheet";
    }
    if (config.viewPreference === "sheet") return "sheet";
    if (alignment?.recommendSynced) return "synced";
    return "sheet";
  }, [viewOverride, canShowSynced, config.viewPreference, alignment?.recommendSynced]);

  // Capo -> Concert Pitch automatically shifts written capo shapes by +capo semitones
  const capoShift = chordChart && chordChart.capo > 0 && config.pitchMode === "concert" ? chordChart.capo : 0;
  const totalSemitones = capoShift + userTranspose;
  const preferFlats = useMemo(
    () => shouldUseFlatsForKey(chordChart?.key, userTranspose),
    [chordChart?.key, userTranspose],
  );

  const displayKey = useMemo(() => {
    if (!chordChart?.key) return null;
    return transposeChord(chordChart.key, userTranspose, preferFlats);
  }, [chordChart?.key, userTranspose, preferFlats]);

  const uniqueDisplayChords = useMemo(() => {
    if (!parsedSheet) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of parsedSheet.uniqueChords) {
      const t = transposeChord(raw, totalSemitones, preferFlats);
      if (!seen.has(t)) {
        seen.add(t);
        out.push(t);
      }
    }
    return out;
  }, [parsedSheet, totalSemitones, preferFlats]);

  const handleClickChord = useCallback(
    (e: React.MouseEvent<HTMLElement>, symbol: string) => {
      e.stopPropagation();
      const rect = e.currentTarget.getBoundingClientRect();
      setVersionMenuOpen(false);
      const closingSame = popoverRef.current?.symbol === symbol;
      setPopover(closingSame ? null : { symbol, rect });
      if (!closingSame) {
        previewChordAudio(symbol, config.instrument);
      }
    },
    [config.instrument],
  );

  const handleToggleVersionMenu = () => {
    if (versionMenuOpen) {
      setVersionMenuOpen(false);
      return;
    }
    setPopover(null);
    if (versionBtnRef.current) {
      const r = versionBtnRef.current.getBoundingClientRect();
      const menuW = 300;
      const left = Math.max(12, Math.min(window.innerWidth - menuW - 12, r.right - menuW));
      const top = Math.max(12, Math.min(window.innerHeight - 280, r.bottom + 8));
      setVersionMenuPos({ left, top });
    }
    setVersionMenuOpen(true);
  };

  const isChordNetworkError = Boolean(
    chordError && /\b(reach|network|connection|timed out|offline)\b/i.test(chordError),
  );

  const handleCustomSearchSubmit = (e: FormEvent) => {
    e.preventDefault();
    const q = customQuery.trim();
    if (!q && !isChordNetworkError) return;
    setVersionMenuOpen(false);
    onSearchCustomChart(q);
  };

  const handleInstrumentChange = useCallback(
    (instrument: ChordInstrument) => {
      onChangeConfig({ ...config, instrument });
    },
    [config, onChangeConfig],
  );

  const togglePitchMode = () => {
    onChangeConfig({
      ...config,
      pitchMode: config.pitchMode === "capo" ? "concert" : "capo",
    });
  };

  const isStage = variant === "stage";

  return (
    <div className={`chord-pane chord-pane--${variant}`}>
      {/* Compact Musician Toolbar */}
      <div className="chord-toolbar stage-interactive">
        <div className="chord-toolbar__group">
          {chordChart && (
            <>
              {(displayKey || chordChart.capo > 0) && (
                <button
                  type="button"
                  className={`chord-meta-chip ${chordChart.capo > 0 ? "chord-meta-chip--clickable" : ""}`}
                  onClick={chordChart.capo > 0 ? togglePitchMode : undefined}
                  title={
                    chordChart.capo > 0
                      ? config.pitchMode === "capo"
                        ? "Showing Capo shapes — click for exact Concert Pitch"
                        : "Showing Concert Pitch — click for easier Capo shapes"
                      : "Verified song key"
                  }
                >
                  {displayKey ? <span>Key {displayKey}</span> : null}
                  {displayKey && chordChart.capo > 0 ? <span aria-hidden="true">·</span> : null}
                  {chordChart.capo > 0 ? (
                    <span>
                      {config.pitchMode === "capo" ? `Capo ${chordChart.capo}` : "Concert Pitch"}
                    </span>
                  ) : null}
                </button>
              )}

              <div className="chord-transpose-ctrl" aria-label="Transpose chords">
                <button
                  type="button"
                  className="chord-ctrl-btn"
                  onClick={() => setUserTranspose((v) => Math.max(-6, v - 1))}
                  disabled={userTranspose <= -6}
                  aria-label="Transpose down one semitone"
                  title="Transpose -1 semitone"
                >
                  <Minus size={12} />
                </button>
                <span className="chord-transpose-val mono-num">
                  {userTranspose === 0 ? "0st" : userTranspose > 0 ? `+${userTranspose}` : `${userTranspose}`}
                </span>
                <button
                  type="button"
                  className="chord-ctrl-btn"
                  onClick={() => setUserTranspose((v) => Math.min(6, v + 1))}
                  disabled={userTranspose >= 6}
                  aria-label="Transpose up one semitone"
                  title="Transpose +1 semitone"
                >
                  <Plus size={12} />
                </button>
                {userTranspose !== 0 && (
                  <button
                    type="button"
                    className="chord-ctrl-btn"
                    onClick={() => setUserTranspose(0)}
                    aria-label="Reset transposition"
                    title="Reset transposition"
                  >
                    <RotateCcw size={11} />
                  </button>
                )}
              </div>
            </>
          )}
        </div>

        <div className="chord-toolbar__group">
          {chordChart && canShowSynced && (
            <div className="chord-view-toggle" role="tablist" aria-label="Chord view mode">
              <button
                type="button"
                role="tab"
                aria-selected={effectiveView === "synced"}
                className={`chord-view-btn ${effectiveView === "synced" ? "chord-view-btn--active" : ""}`}
                onClick={() => setViewOverride("synced")}
              >
                Synced
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={effectiveView === "sheet"}
                className={`chord-view-btn ${effectiveView === "sheet" ? "chord-view-btn--active" : ""}`}
                onClick={() => setViewOverride("sheet")}
              >
                Full Sheet
              </button>
            </div>
          )}

          {trackTitle && (
            <button
              ref={versionBtnRef}
              type="button"
              className="chord-meta-chip chord-meta-chip--clickable"
              onClick={handleToggleVersionMenu}
              aria-expanded={versionMenuOpen}
              title="Switch verified chord chart or refine search"
            >
              {chordChart ? (
                <>
                  {chordChart.rating > 0 && (
                    <span className="chord-rating-inline mono-num">
                      <Star size={11} fill="currentColor" />
                      {chordChart.rating.toFixed(1)}
                      {chordChart.votes > 0 ? ` (${formatVotes(chordChart.votes)})` : ""}
                    </span>
                  )}
                  {chordChart.matchConfidence === "cover" && (
                    <span className="chord-cover-tag">Cover</span>
                  )}
                  {chordChart.rating === 0 && <span>{chordChart.source}</span>}
                </>
              ) : (
                <>
                  <Search size={11} />
                  <span>Find Chart</span>
                </>
              )}
              <ChevronDown size={12} />
            </button>
          )}
        </div>
      </div>

      {/* Unique Chords Summary Bar */}
      {chordChart && config.showChordBar && uniqueDisplayChords.length > 0 && (
        <div className="chord-palette-bar stage-interactive" aria-label="Chords in this song">
          {uniqueDisplayChords.map((sym) => (
            <button
              key={sym}
              type="button"
              className={`chord-pill chord-pill--summary ${
                popover?.symbol === sym ? "chord-pill--selected" : ""
              }`}
              onClick={(e) => handleClickChord(e, sym)}
              title={`View ${sym} diagram & hear chord`}
            >
              {sym}
            </button>
          ))}
        </div>
      )}

      {/* Loading Skeleton */}
      {(chordLoading || lyricsLoading) && !chordChart && (
        <div className="chord-skeleton" aria-label="Loading verified chord chart">
          <div className="chord-skeleton__row chord-skeleton__row--short" />
          <div className="chord-skeleton__row" />
          <div className="chord-skeleton__row chord-skeleton__row--med" />
          <div className="chord-skeleton__row" />
          <div className="chord-skeleton__row chord-skeleton__row--short" />
        </div>
      )}

      {/* Unmatched or Network-Unreachable Notice (honest fallback — never fabricates chords) */}
      {!chordLoading && !lyricsLoading && !chordChart && trackTitle && (
        <div className="chord-empty-banner stage-interactive">
          <div className="chord-empty-banner__copy">
            <div className="chord-empty-banner__title">
              {isChordNetworkError
                ? "Chord sources couldn’t be reached"
                : <>No verified chord chart matched &ldquo;{trackTitle}&rdquo;</>}
            </div>
            <div className="chord-empty-banner__sub">
              {chordError || "Try searching by the original song title without remix or live labels."}
            </div>
          </div>
          <form className="chord-inline-search" onSubmit={handleCustomSearchSubmit}>
            <input
              type="text"
              className="chord-search-input"
              value={customQuery}
              onChange={(e) => setCustomQuery(e.target.value)}
              placeholder={`${trackTitle}${trackArtist ? ` ${trackArtist}` : ""}`}
              aria-label="Search chord chart by song title"
            />
            <button
              type="submit"
              className="chord-search-btn"
              disabled={!customQuery.trim() && !isChordNetworkError}
            >
              {!customQuery.trim() && isChordNetworkError ? (
                <>
                  <RotateCcw size={13} />
                  <span>Retry</span>
                </>
              ) : (
                <>
                  <Search size={13} />
                  <span>Search</span>
                </>
              )}
            </button>
          </form>
        </div>
      )}

      {/* SYNCED LYRICS + VERIFIED CHORDS FUSION */}
      {chordChart && effectiveView === "synced" && alignment && (
        <div
          className={
            isStage
              ? `stage-lyrics-list stage-lyrics-list--chords ${
                  config.lookaheadClarity ? "stage-lyrics-list--lookahead" : ""
                }`
              : "chord-panel-list"
          }
        >
          {isStage && introWaiting && (
            <div className="stage-lyric-dots" aria-label="Instrumental intro">
              <span />
              <span />
              <span />
            </div>
          )}

          {alignment.lines.map((row, idx) => {
            const isActive = idx === activeLyricIdx;
            const showInterlude = isStage && Boolean(row.synced.interludeBeforeSec && idx > 0);
            const hasChords = row.chords.length > 0;
            const depthCls = isStage && lyricDepthClass ? lyricDepthClass(idx) : "";

            return (
              <div key={`${row.synced.timeSec}-${idx}`} className={isStage ? "stage-lyric-item" : "chord-panel-item"}>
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

                {row.sectionBefore && (
                  <div className="chord-section-tag chord-section-tag--inline">{row.sectionBefore}</div>
                )}

                {row.chordBarBefore && row.chordBarBefore.length > 0 && (
                  <div className="chord-progression-bar stage-interactive">
                    {row.chordBarBefore.map((sym, bi) => {
                      const shown = transposeChord(sym, totalSemitones, preferFlats);
                      return (
                        <button
                          key={`${bi}-${shown}`}
                          type="button"
                          className="chord-pill chord-pill--interactive"
                          onClick={(e) => handleClickChord(e, shown)}
                        >
                          {shown}
                        </button>
                      );
                    })}
                  </div>
                )}

                <div
                  ref={isActive ? (activeLyricRef as RefObject<HTMLDivElement | null>) : undefined}
                  role="button"
                  tabIndex={0}
                  className={
                    isStage
                      ? `stage-lyric-line stage-lyric-line--chords ${depthCls}`
                      : `chord-panel-line ${isActive ? "chord-panel-line--active" : ""}`
                  }
                  onClick={() => onSeek(Math.max(0, row.synced.timeSec - lyricOffsetSec))}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget) return;
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      e.stopPropagation();
                      onSeek(Math.max(0, row.synced.timeSec - lyricOffsetSec));
                    }
                  }}
                >
                  <span className="chord-line-body">
                    <ChordSegmentsRow
                      segments={row.segments}
                      semitones={totalSemitones}
                      preferFlats={preferFlats}
                      hasAnyChord={hasChords}
                      onClickChord={handleClickChord}
                    />
                  </span>

                  {isStage && (
                    <span className="stage-lyric-meta">
                      <span className="stage-lyric-time mono-num">
                        {formatClock(row.synced.timeSec, false)}
                      </span>
                      {onCopyLyric && (
                        <button
                          type="button"
                          className="stage-lyric-copy"
                          onClick={(e) => onCopyLyric(e, row.synced.text, idx)}
                          title="Copy lyric line"
                          aria-label="Copy lyric line"
                        >
                          {copiedLineIdx === idx ? <Check size={13} /> : <Copy size={13} />}
                        </button>
                      )}
                    </span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* FULL VERIFIED CHORD SHEET (Reference Screenshot Layout) */}
      {chordChart && effectiveView === "sheet" && parsedSheet && (
        <div className={`chord-sheet-body chord-sheet-body--${variant}`}>
          {parsedSheet.lines.map((line, idx) => {
            if (line.kind === "blank") {
              return <div key={`b-${idx}`} className="chord-sheet-gap" aria-hidden="true" />;
            }
            if (line.kind === "section" && line.section) {
              return (
                <div key={`s-${idx}`} className="chord-section-tag">
                  {line.section}
                </div>
              );
            }
            if (line.kind === "chords-only") {
              return (
                <div key={`c-${idx}`} className="chord-progression-bar stage-interactive">
                  {line.chords.map((c, ci) => {
                    const shown = transposeChord(c.symbol, totalSemitones, preferFlats);
                    return (
                      <button
                        key={`${ci}-${shown}`}
                        type="button"
                        className="chord-pill chord-pill--interactive"
                        onClick={(e) => handleClickChord(e, shown)}
                      >
                        {shown}
                      </button>
                    );
                  })}
                </div>
              );
            }
            return (
              <div key={`l-${idx}`} className="chord-sheet-line">
                <ChordSegmentsRow
                  segments={line.segments}
                  semitones={totalSemitones}
                  preferFlats={preferFlats}
                  hasAnyChord={line.chords.length > 0}
                  onClickChord={handleClickChord}
                />
              </div>
            );
          })}
        </div>
      )}

      {/* Fallback standard lyrics underneath if chord lookup failed so lyrics remain usable */}
      {!chordLoading && !chordChart && syncedLines.length > 0 && (
        <div className={isStage ? "stage-lyrics-list" : "chord-panel-list"} style={{ marginTop: 14 }}>
          {syncedLines.map((line, idx) => {
            const isActive = idx === activeLyricIdx;
            const depthCls = isStage && lyricDepthClass ? lyricDepthClass(idx) : "";
            return (
              <button
                key={`${line.timeSec}-${idx}`}
                ref={isActive ? (activeLyricRef as RefObject<HTMLButtonElement | null>) : undefined}
                type="button"
                className={
                  isStage
                    ? `stage-lyric-line ${depthCls}`
                    : `chord-panel-line ${isActive ? "chord-panel-line--active" : ""}`
                }
                onClick={() => onSeek(Math.max(0, line.timeSec - lyricOffsetSec))}
              >
                <span className="stage-lyric-text">{line.text}</span>
              </button>
            );
          })}
        </div>
      )}

      {!chordLoading && !chordChart && syncedLines.length === 0 && lyrics?.plainLyrics && (
        <pre className={isStage ? "stage-plain-lyrics" : "chord-plain-fallback"} style={{ marginTop: 14 }}>
          {lyrics.plainLyrics}
        </pre>
      )}

      {/* Interactive Chord Diagram Portal Popover */}
      {popover && (
        <ChordDiagramPopover
          symbol={popover.symbol}
          anchorRect={popover.rect}
          instrument={config.instrument}
          preferFlats={preferFlats}
          chartVoicings={chordChart?.voicings}
          useChartVoicing={totalSemitones === 0}
          onChangeInstrument={handleInstrumentChange}
          onClose={() => setPopover(null)}
        />
      )}

      {/* Chart Version Switcher & Manual Search Portal Popover */}
      {versionMenuOpen &&
        versionMenuPos &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={versionMenuRef}
            role="dialog"
            aria-label="Choose chord chart version"
            className="chord-version-popover"
            style={{ left: `${versionMenuPos.left}px`, top: `${versionMenuPos.top}px` }}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
          >
            {chordChart && (
              <div className="chord-version-header">
                <div className="chord-version-current">
                  {chordChart.title || trackTitle}
                </div>
                <div className="chord-version-sub">
                  {chordChart.artist ? `${chordChart.artist} · ` : ""}
                  {chordChart.source}
                  {chordChart.tuning ? ` · ${chordChart.tuning}` : ""}
                </div>
              </div>
            )}

            {chordChart && chordChart.versions.length > 1 && (
              <div className="chord-version-list">
                {chordChart.versions.map((v, vi) => {
                  const selected = v.url === chordChart.sourceUrl;
                  return (
                    <button
                      key={v.id || v.url}
                      type="button"
                      className={`chord-version-item ${selected ? "chord-version-item--active" : ""}`}
                      onClick={() => {
                        setVersionMenuOpen(false);
                        if (!selected) onSelectVersion(v.url);
                      }}
                    >
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div className="chord-version-item__title">
                          v{vi + 1} · {v.artist} — {v.title}
                        </div>
                        <div className="chord-version-item__meta mono-num">
                          {v.rating > 0
                            ? `${v.rating.toFixed(2)}★ · ${formatVotes(v.votes)} votes`
                            : v.source}
                        </div>
                      </div>
                      {selected && <Check size={14} style={{ color: "var(--accent)", flexShrink: 0 }} />}
                    </button>
                  );
                })}
              </div>
            )}

            <form className="chord-version-search" onSubmit={handleCustomSearchSubmit}>
              <input
                type="text"
                className="chord-search-input"
                value={customQuery}
                onChange={(e) => setCustomQuery(e.target.value)}
                placeholder="Search another chart (e.g. Song Artist)..."
                aria-label="Search another chord chart"
              />
              <button type="submit" className="chord-search-btn" disabled={!customQuery.trim()}>
                <Search size={13} />
              </button>
            </form>
          </div>,
          document.body,
        )}
    </div>
  );
});
