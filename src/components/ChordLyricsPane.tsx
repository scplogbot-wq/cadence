import { FormEvent, memo, RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, Copy, FileMusic, Guitar, Minus, Plus, RotateCcw, Search, Star } from "lucide-react";
import type { ChordChartData, ChordInstrument, LyricsChordConfig, LyricsData, NotationMode } from "../api/bridge";
import { formatClock, SyncedLyricLine } from "../utils/format";
import { alignChordsToSyncedLyrics } from "../chords/align";
import { ChordLyricSegment, groupSegmentsIntoWords, parseChordSheet } from "../chords/parser";
import { previewChordAudio, shouldUseFlatsForKey, transposeChord } from "../chords/theory";
import { usePresence } from "../hooks/usePresence";
import { ChordDiagramPopover } from "./ChordDiagramPopover";

interface ChordLyricsPaneProps {
  variant: "stage" | "panel"; hideModeSwitcher?: boolean; trackId?: string; trackTitle?: string; trackArtist?: string;
  config: LyricsChordConfig; chordChart: ChordChartData | null; chordLoading: boolean;
  chordError: string | null; lyrics: LyricsData | null; lyricsLoading?: boolean;
  syncedLines: SyncedLyricLine[]; activeLyricIdx: number; lyricOffsetSec?: number;
  introWaiting?: boolean; copiedLineIdx?: number | null; activeLyricRef?: RefObject<HTMLElement | null>;
  lyricDepthClass?: (idx: number) => string; onSeek: (seconds: number) => void;
  onCopyLyric?: (e: React.MouseEvent, text: string, idx: number) => void;
  onChangeConfig: (next: LyricsChordConfig) => void; onSelectVersion: (url: string) => void;
  onSearchCustomChart: (query: string) => void;
}

const fmtVotes = (v: number) => (v >= 1000 ? `${(v / 1000).toFixed(1)}k` : String(v));

const ChordSegmentsRow = memo(function ChordSegmentsRow({
  segments, semitones, preferFlats, hasAnyChord, onClickChord,
}: {
  segments: ChordLyricSegment[]; semitones: number; preferFlats: boolean;
  hasAnyChord: boolean; onClickChord: (e: React.MouseEvent<HTMLElement>, rawSym: string, shownSym: string) => void;
}) {
  const atoms = useMemo(() => groupSegmentsIntoWords(segments), [segments]);
  if (!hasAnyChord) return <span className="chord-plain-row">{segments.map((s) => s.text).join("")}</span>;
  return (
    <span className="chord-lyric-row">
      {atoms.map((atom, ai) => (
        <span key={ai} className="chord-word-atom">
          {atom.parts.map((part, pi) => {
            const sym = part.chord ? transposeChord(part.chord, semitones, preferFlats) : undefined;
            return (
              <span key={pi} className="chord-seg">
                {sym && part.chord ? (
                  <button type="button" className="chord-pill chord-pill--interactive"
                    onClick={(e) => onClickChord(e, part.chord!, sym)} title={`Inspect & hear ${sym}`}>{sym}</button>
                ) : <span className="chord-spacer" aria-hidden="true" />}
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
  variant, hideModeSwitcher = false, trackId, trackTitle, trackArtist, config, chordChart, chordLoading, chordError,
  lyrics, lyricsLoading = false, syncedLines, activeLyricIdx, lyricOffsetSec = 0, introWaiting = false,
  copiedLineIdx = null, activeLyricRef, lyricDepthClass, onSeek, onCopyLyric,
  onChangeConfig, onSelectVersion, onSearchCustomChart,
}: ChordLyricsPaneProps) {
  const [userTranspose, setUserTranspose] = useState(0);
  const [viewOverride, setViewOverride] = useState<"synced" | "sheet" | null>(null);
  const [popover, setPopover] = useState<{ rawSymbol: string; rect: DOMRect } | null>(null);
  const popoverRef = useRef(popover); popoverRef.current = popover;
  const [versionOpen, setVersionOpen] = useState(false);
  const { mounted: versionMounted, state: versionState } = usePresence(versionOpen, 160);
  const [versionPos, setVersionPos] = useState<{ left: number; top: number } | null>(null);
  const [customQuery, setCustomQuery] = useState("");
  const versionBtnRef = useRef<HTMLButtonElement | null>(null);
  const versionMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => { setUserTranspose(0); setViewOverride(null); setPopover(null); setVersionOpen(false); setCustomQuery(""); }, [trackId]);

  useEffect(() => {
    if (!versionOpen) return;
    const raf = window.requestAnimationFrame(() => {
      versionMenuRef.current?.querySelector<HTMLElement>("button, input")?.focus({ preventScroll: true });
    });
    const close = () => setVersionOpen(false);
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!versionMenuRef.current?.contains(t) && !versionBtnRef.current?.contains(t)) close();
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); versionBtnRef.current?.focus(); } };
    const onUserScroll = (e: Event) => { if (!versionMenuRef.current?.contains(e.target as Node)) close(); };
    window.addEventListener("pointerdown", onDown, true); window.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", close);
    window.addEventListener("wheel", onUserScroll, { capture: true, passive: true });
    window.addEventListener("touchmove", onUserScroll, { capture: true, passive: true });
    window.addEventListener("cadence-close-popovers", close);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("pointerdown", onDown, true); window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("wheel", onUserScroll, true);
      window.removeEventListener("touchmove", onUserScroll, true);
      window.removeEventListener("cadence-close-popovers", close);
    };
  }, [versionOpen]);

  const parsedSheet = useMemo(() => (chordChart ? parseChordSheet(chordChart.content) : null), [chordChart]);
  const alignment = useMemo(() => (parsedSheet && syncedLines.length ? alignChordsToSyncedLyrics(syncedLines, parsedSheet) : null), [parsedSheet, syncedLines]);
  const canShowSynced = Boolean(alignment && alignment.matchedCount >= 2);
  const effectiveView: "synced" | "sheet" = useMemo(() => {
    if (viewOverride) return viewOverride === "synced" && canShowSynced ? "synced" : "sheet";
    return config.viewPreference === "sheet" ? "sheet" : alignment?.recommendSynced ? "synced" : "sheet";
  }, [viewOverride, canShowSynced, config.viewPreference, alignment?.recommendSynced]);

  const capoShift = chordChart && chordChart.capo > 0 && config.pitchMode === "concert" ? chordChart.capo : 0;
  const totalSemitones = capoShift + userTranspose;
  const concertPreferFlats = useMemo(() => shouldUseFlatsForKey(chordChart?.key, userTranspose), [chordChart?.key, userTranspose]);
  const shapeKeyOffset = chordChart && chordChart.capo > 0 && config.pitchMode === "capo" ? userTranspose - chordChart.capo : userTranspose;
  const preferFlats = useMemo(() => shouldUseFlatsForKey(chordChart?.key, shapeKeyOffset), [chordChart?.key, shapeKeyOffset]);
  const displayKey = useMemo(() => (chordChart?.key ? transposeChord(chordChart.key, userTranspose, concertPreferFlats) : null), [chordChart?.key, userTranspose, concertPreferFlats]);
  const uniqueDisplayChords = useMemo(() => {
    if (!parsedSheet) return [];
    const seen = new Set<string>(), out: Array<{ raw: string; shown: string }> = [];
    for (const raw of parsedSheet.uniqueChords) {
      const shown = transposeChord(raw, totalSemitones, preferFlats);
      if (!seen.has(shown)) { seen.add(shown); out.push({ raw, shown }); }
    }
    return out;
  }, [parsedSheet, totalSemitones, preferFlats]);

  const activePopoverSymbol = popover ? transposeChord(popover.rawSymbol, totalSemitones, preferFlats) : null;

  const handleClickChord = useCallback((e: React.MouseEvent<HTMLElement>, rawSymbol: string, shownSymbol: string) => {
    e.stopPropagation();
    const rect = e.currentTarget.getBoundingClientRect();
    setVersionOpen(false);
    const same = popoverRef.current?.rawSymbol === rawSymbol;
    setPopover(same ? null : { rawSymbol, rect });
    if (!same) previewChordAudio(shownSymbol, config.instrument);
  }, [config.instrument]);

  const toggleVersionMenu = () => {
    if (versionOpen) return setVersionOpen(false);
    setPopover(null);
    const r = versionBtnRef.current?.getBoundingClientRect();
    if (r) setVersionPos({ left: Math.max(12, Math.min(window.innerWidth - 312, r.right - 300)), top: Math.max(12, Math.min(window.innerHeight - 280, r.bottom + 8)) });
    setVersionOpen(true);
  };

  const isNetErr = Boolean(chordError && /\b(reach|network|connection|timed out|offline)\b/i.test(chordError));
  const submitCustomSearch = (e: FormEvent) => {
    e.preventDefault();
    const q = customQuery.trim();
    if (!q && !isNetErr) return;
    setVersionOpen(false);
    onSearchCustomChart(q);
  };
  const onInstrument = useCallback((instrument: ChordInstrument) => onChangeConfig({ ...config, instrument }), [config, onChangeConfig]);
  const isStage = variant === "stage";

  const renderChordBar = (syms: string[], keyPrefix: string) => (
    <div key={keyPrefix} className="chord-progression-bar stage-interactive">
      {syms.map((raw, bi) => {
        const shown = transposeChord(raw, totalSemitones, preferFlats);
        return <button key={`${bi}-${shown}`} type="button" className="chord-pill chord-pill--interactive" onClick={(e) => handleClickChord(e, raw, shown)}>{shown}</button>;
      })}
    </div>
  );

  return (
    <div className={`chord-pane chord-pane--${variant}`}>
      <div className="chord-toolbar stage-interactive">
        <div className="chord-toolbar__group">
          {!hideModeSwitcher && (
            <div className="chord-view-toggle" role="tablist" aria-label="Switch notation mode">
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
                  aria-selected={(config.notationMode || "chords") === modeId}
                  className={`chord-view-btn ${(config.notationMode || "chords") === modeId ? "chord-view-btn--active" : ""}`}
                  onClick={() => onChangeConfig({ ...config, enabled: true, notationMode: modeId })}
                  title={modeId === "tabs" ? "Switch to Guitar / Bass Tabs" : modeId === "sheet" ? "Switch to Engraved Sheet Music" : modeId === "scoreTab" ? "Show Sheet Music + Tabs together" : "Lyrics & Chords"}
                >
                  {modeId === "tabs" ? <Guitar size={11} aria-hidden="true" /> : modeId === "sheet" ? <FileMusic size={11} aria-hidden="true" /> : null}
                  <span>{label}</span>
                </button>
              ))}
            </div>
          )}
          {chordChart && (
            <>
              {(displayKey || chordChart.capo > 0) && (
                chordChart.capo > 0 ? (
                  <button type="button" className="chord-meta-chip chord-meta-chip--clickable"
                    onClick={() => onChangeConfig({ ...config, pitchMode: config.pitchMode === "capo" ? "concert" : "capo" })}
                    title={config.pitchMode === "capo" ? "Showing Capo shapes — click for exact Concert Pitch" : "Showing Concert Pitch — click for easier Capo shapes"}>
                    {displayKey && <span>Key {displayKey}</span>}
                    {displayKey && <span aria-hidden="true">·</span>}
                    <span>{config.pitchMode === "capo" ? `Capo ${chordChart.capo}` : "Concert Pitch"}</span>
                  </button>
                ) : (
                  <span className="chord-meta-chip" title="Verified song key">Key {displayKey}</span>
                )
              )}
              <div className="chord-transpose-ctrl" aria-label="Transpose chords">
                <button type="button" className="chord-ctrl-btn" onClick={() => setUserTranspose((v) => Math.max(-6, v - 1))} disabled={userTranspose <= -6} aria-label="Transpose down one semitone" title="Transpose -1 semitone"><Minus size={12} /></button>
                <span className="chord-transpose-val mono-num">{userTranspose === 0 ? "0st" : userTranspose > 0 ? `+${userTranspose}` : `${userTranspose}`}</span>
                <button type="button" className="chord-ctrl-btn" onClick={() => setUserTranspose((v) => Math.min(6, v + 1))} disabled={userTranspose >= 6} aria-label="Transpose up one semitone" title="Transpose +1 semitone"><Plus size={12} /></button>
                {userTranspose !== 0 && (
                  <button type="button" className="chord-ctrl-btn" onClick={() => setUserTranspose(0)} aria-label="Reset transposition" title="Reset transposition"><RotateCcw size={11} /></button>
                )}
              </div>
            </>
          )}
        </div>
        <div className="chord-toolbar__group">
          {chordChart && canShowSynced && (
            <div className="chord-view-toggle" role="tablist" aria-label="Chord view mode">
              {(["synced", "sheet"] as const).map((m) => (
                <button key={m} type="button" role="tab" aria-selected={effectiveView === m}
                  className={`chord-view-btn ${effectiveView === m ? "chord-view-btn--active" : ""}`}
                  onClick={() => setViewOverride(m)}>{m === "synced" ? "Synced" : "Full Sheet"}</button>
              ))}
            </div>
          )}
          {trackTitle && (
            <button ref={versionBtnRef} type="button" className="chord-meta-chip chord-meta-chip--clickable"
              onClick={toggleVersionMenu} aria-expanded={versionOpen} title="Switch verified chord chart or refine search">
              {chordChart ? (
                <>
                  {chordChart.rating > 0 && (
                    <span className="chord-rating-inline mono-num">
                      <Star size={11} fill="currentColor" />{chordChart.rating.toFixed(1)}{chordChart.votes > 0 ? ` (${fmtVotes(chordChart.votes)})` : ""}
                    </span>
                  )}
                  {chordChart.matchConfidence === "cover" && <span className="chord-cover-tag">Cover</span>}
                  {chordChart.rating === 0 && <span>{chordChart.source}</span>}
                </>
              ) : <><Search size={11} /><span>Find Chart</span></>}
              <ChevronDown size={12} />
            </button>
          )}
        </div>
      </div>

      {chordChart && config.showChordBar && uniqueDisplayChords.length > 0 && (
        <div className="chord-palette-bar stage-interactive" aria-label="Chords in this song">
          {uniqueDisplayChords.map(({ raw, shown }) => (
            <button key={shown} type="button" className={`chord-pill chord-pill--summary ${activePopoverSymbol === shown ? "chord-pill--selected" : ""}`}
              onClick={(e) => handleClickChord(e, raw, shown)} title={`View ${shown} diagram & hear chord`}>{shown}</button>
          ))}
        </div>
      )}

      {(chordLoading || lyricsLoading) && !chordChart && (
        <div className="chord-skeleton" aria-label="Loading verified chord chart">
          {["--short", "", "--med", "", "--short"].map((m, i) => <div key={i} className={`chord-skeleton__row ${m ? `chord-skeleton__row${m}` : ""}`} />)}
        </div>
      )}

      {!chordLoading && !lyricsLoading && !chordChart && trackTitle && (
        <div className="chord-empty-banner stage-interactive">
          <div className="chord-empty-banner__copy">
            <div className="chord-empty-banner__title">
              {isNetErr ? "Chord sources couldn’t be reached" : <>No verified chord chart matched &ldquo;{trackTitle}&rdquo;</>}
            </div>
            <div className="chord-empty-banner__sub">{chordError || "Try searching by the original song title without remix or live labels."}</div>
          </div>
          <form className="chord-inline-search" onSubmit={submitCustomSearch}>
            <input type="text" className="chord-search-input" value={customQuery} onChange={(e) => setCustomQuery(e.target.value)}
              placeholder={`${trackTitle}${trackArtist ? ` ${trackArtist}` : ""}`} aria-label="Search chord chart by song title" />
            <button type="submit" className="chord-search-btn" disabled={!customQuery.trim() && !isNetErr}>
              {!customQuery.trim() && isNetErr ? <><RotateCcw size={13} /><span>Retry</span></> : <><Search size={13} /><span>Search</span></>}
            </button>
          </form>
        </div>
      )}

      {chordChart && effectiveView === "synced" && alignment && (
        <div className={isStage ? `stage-lyrics-list stage-lyrics-list--chords ${config.lookaheadClarity ? "stage-lyrics-list--lookahead" : ""}` : "chord-panel-list"}>
          {isStage && introWaiting && <div className="stage-lyric-dots" aria-label="Instrumental intro"><span /><span /><span /></div>}
          {alignment.lines.map((row, idx) => {
            const isActive = idx === activeLyricIdx;
            const depthCls = isStage && lyricDepthClass ? lyricDepthClass(idx) : "";
            return (
              <div key={`${row.synced.timeSec}-${idx}`} className={isStage ? "stage-lyric-item" : "chord-panel-item"}>
                {isStage && row.synced.interludeBeforeSec && idx > 0 && (
                  <div className={`stage-lyric-dots stage-lyric-dots--mid ${idx === activeLyricIdx + 1 ? "stage-lyric-dots--live" : ""}`} aria-hidden="true"><span /><span /><span /></div>
                )}
                {row.sectionBefore && <div className="chord-section-tag chord-section-tag--inline">{row.sectionBefore}</div>}
                {row.chordBarBefore?.length ? renderChordBar(row.chordBarBefore, `bar-${idx}`) : null}
                <div ref={isActive ? (activeLyricRef as RefObject<HTMLDivElement | null>) : undefined}
                  className={isStage ? `stage-lyric-line stage-lyric-line--chords ${depthCls}` : `chord-panel-line ${isActive ? "chord-panel-line--active" : ""}`}
                  onClick={(e) => {
                    if ((e.target as HTMLElement).closest("button")) return;
                    onSeek(Math.max(0, row.synced.timeSec - lyricOffsetSec));
                  }}>
                  <span className="chord-line-body">
                    <ChordSegmentsRow segments={row.segments} semitones={totalSemitones} preferFlats={preferFlats} hasAnyChord={row.chords.length > 0} onClickChord={handleClickChord} />
                  </span>
                  {isStage ? (
                    <span className="stage-lyric-meta">
                      <button
                        type="button"
                        className="stage-lyric-time mono-num stage-lyric-time-btn"
                        onClick={() => onSeek(Math.max(0, row.synced.timeSec - lyricOffsetSec))}
                        aria-label={`Seek to ${formatClock(row.synced.timeSec, false)}: ${row.synced.text}`}
                      >
                        {formatClock(row.synced.timeSec, false)}
                      </button>
                      {onCopyLyric && (
                        <button type="button" className="stage-lyric-copy" onClick={(e) => onCopyLyric(e, row.synced.text, idx)} title="Copy lyric line" aria-label="Copy lyric line">
                          {copiedLineIdx === idx ? <Check size={13} /> : <Copy size={13} />}
                        </button>
                      )}
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="chord-panel-seek-btn mono-num"
                      onClick={() => onSeek(Math.max(0, row.synced.timeSec - lyricOffsetSec))}
                      aria-label={`Seek to ${formatClock(row.synced.timeSec, false)}: ${row.synced.text}`}
                    >
                      {formatClock(row.synced.timeSec, false)}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {chordChart && effectiveView === "sheet" && parsedSheet && (
        <div className={`chord-sheet-body chord-sheet-body--${variant}`}>
          {parsedSheet.lines.map((line, idx) => {
            if (line.kind === "blank") return <div key={`b-${idx}`} className="chord-sheet-gap" aria-hidden="true" />;
            if (line.kind === "section" && line.section) return <div key={`s-${idx}`} className="chord-section-tag">{line.section}</div>;
            if (line.kind === "chords-only") return renderChordBar(line.chords.map((c) => c.symbol), `c-${idx}`);
            return (
              <div key={`l-${idx}`} className="chord-sheet-line">
                <ChordSegmentsRow segments={line.segments} semitones={totalSemitones} preferFlats={preferFlats} hasAnyChord={line.chords.length > 0} onClickChord={handleClickChord} />
              </div>
            );
          })}
        </div>
      )}

      {!chordLoading && !chordChart && syncedLines.length > 0 && (
        <div className={isStage ? "stage-lyrics-list" : "chord-panel-list"} style={{ marginTop: 14 }}>
          {syncedLines.map((line, idx) => {
            const isActive = idx === activeLyricIdx;
            return (
              <button key={`${line.timeSec}-${idx}`} ref={isActive ? (activeLyricRef as RefObject<HTMLButtonElement | null>) : undefined}
                type="button" className={isStage ? `stage-lyric-line ${lyricDepthClass?.(idx) ?? ""}` : `chord-panel-line ${isActive ? "chord-panel-line--active" : ""}`}
                onClick={() => onSeek(Math.max(0, line.timeSec - lyricOffsetSec))}>
                <span className="stage-lyric-text">{line.text}</span>
              </button>
            );
          })}
        </div>
      )}

      {!chordLoading && !chordChart && syncedLines.length === 0 && lyrics?.plainLyrics && (
        <pre className={isStage ? "stage-plain-lyrics" : "chord-plain-fallback"} style={{ marginTop: 14 }}>{lyrics.plainLyrics}</pre>
      )}

      {popover && activePopoverSymbol && (
        <ChordDiagramPopover symbol={activePopoverSymbol} anchorRect={popover.rect} instrument={config.instrument}
          preferFlats={preferFlats} chartVoicings={chordChart?.voicings} useChartVoicing={totalSemitones === 0}
          onChangeInstrument={onInstrument} onClose={() => setPopover(null)} />
      )}

      {versionMounted && versionPos && typeof document !== "undefined" && createPortal(
        <div ref={versionMenuRef} role="dialog" aria-label="Choose chord chart version" data-state={versionState} className="chord-version-popover"
          style={{ left: `${versionPos.left}px`, top: `${versionPos.top}px` }}
          onPointerDown={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()}>
          {chordChart && (
            <div className="chord-version-header">
              <div className="chord-version-current">{chordChart.title || trackTitle}</div>
              <div className="chord-version-sub">
                {chordChart.artist ? `${chordChart.artist} · ` : ""}{chordChart.source}{chordChart.tuning ? ` · ${chordChart.tuning}` : ""}
              </div>
            </div>
          )}
          {chordChart && chordChart.versions.length > 1 && (
            <div className="chord-version-list">
              {chordChart.versions.map((v, vi) => {
                const selected = v.url === chordChart.sourceUrl;
                return (
                  <button key={v.id || v.url} type="button" className={`chord-version-item ${selected ? "chord-version-item--active" : ""}`}
                    onClick={() => { setVersionOpen(false); if (!selected) onSelectVersion(v.url); }}>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div className="chord-version-item__title">v{vi + 1} · {v.artist} — {v.title}</div>
                      <div className="chord-version-item__meta mono-num">{v.rating > 0 ? `${v.rating.toFixed(2)}★ · ${fmtVotes(v.votes)} votes` : v.source}</div>
                    </div>
                    {selected && <Check size={14} style={{ color: "var(--accent)", flexShrink: 0 }} />}
                  </button>
                );
              })}
            </div>
          )}
          <form className="chord-version-search" onSubmit={submitCustomSearch}>
            <input type="text" className="chord-search-input" value={customQuery} onChange={(e) => setCustomQuery(e.target.value)}
              placeholder="Search another chart (e.g. Song Artist)..." aria-label="Search another chord chart" />
            <button type="submit" className="chord-search-btn" disabled={!customQuery.trim()} aria-label="Search chord chart"><Search size={13} aria-hidden="true" /></button>
          </form>
        </div>,
        document.body,
      )}
    </div>
  );
});
