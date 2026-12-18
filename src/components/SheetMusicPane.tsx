import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  BookOpen,
  Download,
  FileMusic,
  FolderOpen,
  Guitar,
  Info,
  Minus,
  Moon,
  Music2,
  Plus,
  RotateCcw,
  Search,
  Sun,
} from "lucide-react";
import type {
  ChordChartData,
  LyricsChordConfig,
  NotationMode,
  SheetMusicData,
} from "../api/bridge";
import type { AudioEngine } from "../audio/AudioEngine";
import { prefersReducedMotion } from "../motion/spring";
import { CadenceSelect } from "./CadenceControls";
import {
  buildLeadSheetFromChords,
  buildSheetPalette,
  decodeScoreBytes,
  estimateMeasureStartSec,
  findActiveMeasureIndex,
  normalizeScoreStaves,
  resolveSafeStaveProfile,
  type SafeStaveProfileKey,
} from "../sheet/leadSheet";

interface SheetMusicPaneProps {
  variant: "stage" | "panel";
  hideModeSwitcher?: boolean;
  audio: AudioEngine;
  trackId: string;
  trackTitle: string;
  trackArtist: string;
  trackDurationSec: number;
  config: LyricsChordConfig;
  sheetData: SheetMusicData | null;
  sheetLoading: boolean;
  sheetError: string | null;
  chordChart: ChordChartData | null;
  onSeek: (seconds: number) => void;
  onChangeConfig: (next: LyricsChordConfig) => void;
  onSelectVersion: (url: string) => void;
  onSearchCustom: (query: string) => void;
  onOpenLocalScore: () => Promise<void>;
  onRetry: () => void;
}

type AlphaTabModule = typeof import("@coderline/alphatab/core");

const NOTATION_MODES: Array<{ id: NotationMode; label: string; title: string }> = [
  { id: "chords", label: "Chords", title: "Synced lyrics and chord symbols" },
  { id: "tabs", label: "Tabs", title: "Guitar / Bass tablature" },
  { id: "sheet", label: "Sheet", title: "Standard notation & grand staff" },
  { id: "scoreTab", label: "Both", title: "Sheet music + tabs aligned" },
];

export const SheetMusicPane = memo(function SheetMusicPane({
  variant,
  hideModeSwitcher = false,
  audio,
  trackId,
  trackTitle,
  trackArtist,
  trackDurationSec,
  config,
  sheetData,
  sheetLoading,
  sheetError,
  chordChart,
  onSeek,
  onChangeConfig,
  onSelectVersion,
  onSearchCustom,
  onOpenLocalScore,
  onRetry,
}: SheetMusicPaneProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const scrollWrapRef = useRef<HTMLDivElement | null>(null);
  const cursorElRef = useRef<HTMLDivElement | null>(null);
  const lastCursorRef = useRef<{ el: HTMLDivElement | null; x: number; y: number; w: number; h: number; visible: boolean }>({
    el: null,
    x: -1,
    y: -1,
    w: -1,
    h: -1,
    visible: false,
  });
  const lastRenderedSigRef = useRef("");
  const apiRef = useRef<InstanceType<AlphaTabModule["AlphaTabApi"]> | null>(null);
  const modRef = useRef<AlphaTabModule | null>(null);
  const scoreRef = useRef<InstanceType<AlphaTabModule["model"]["Score"]> | null>(null);
  const loadedSheetRef = useRef<SheetMusicData | null>(null);
  const barCountRef = useRef(0);
  const tempoRef = useRef<number | null>(null);
  const beatsRef = useRef(4);
  const userScrolledUntilRef = useRef(0);
  const followTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const [themeRevision, setThemeRevision] = useState(0);

  const [renderBusy, setRenderBusy] = useState(false);
  const [renderErr, setRenderErr] = useState<string | null>(null);
  const [fallbackNotice, setFallbackNotice] = useState<string | null>(null);
  const [scoreTracks, setScoreTracks] = useState<Array<{ index: number; name: string }>>([]);
  const [selectedTrackIdx, setSelectedTrackIdx] = useState(0);
  const [transpose, setTranspose] = useState(0);
  const [surface, setSurface] = useState<"paper" | "ink">("paper");
  const [syncOffsetSec, setSyncOffsetSec] = useState(0);
  const [activeBarIdx, setActiveBarIdx] = useState(-1);
  const [searchOpen, setSearchOpen] = useState(false);
  const [customQuery, setCustomQuery] = useState("");
  const [followPaused, setFollowPaused] = useState(false);

  const notationMode: NotationMode = config.notationMode || "sheet";
  const zoom = Math.max(75, Math.min(150, config.sheetZoom || 100));
  const renderSettingsRef = useRef({ notationMode, zoom, surface, transpose, themeRevision });
  renderSettingsRef.current = { notationMode, zoom, surface, transpose, themeRevision };

  const effectiveSheet = useMemo<SheetMusicData | null>(() => {
    if (sheetData) return sheetData;
    if (!sheetLoading && chordChart) {
      return buildLeadSheetFromChords(chordChart, trackTitle, trackArtist);
    }
    return null;
  }, [sheetData, sheetLoading, chordChart, trackTitle, trackArtist]);

  const liveRef = useRef({ trackDurationSec, syncOffsetSec, onSeek, fallbackTempo: effectiveSheet?.tempoBpm ?? null });
  liveRef.current = { trackDurationSec, syncOffsetSec, onSeek, fallbackTempo: effectiveSheet?.tempoBpm ?? null };

  const trackOptions = useMemo(
    () => scoreTracks.map((t) => ({ value: String(t.index), label: t.name })),
    [scoreTracks],
  );
  const versionOptions = useMemo(
    () => (effectiveSheet?.versions ?? []).map((v) => ({ value: v.url, label: `${v.title} (${v.source})` })),
    [effectiveSheet?.versions],
  );

  // Reset per-track transpose/selection cleanly
  useEffect(() => {
    setSelectedTrackIdx(0);
    setTranspose(0);
    setSyncOffsetSec(0);
    setActiveBarIdx(-1);
    lastCursorRef.current = { el: null, x: -1, y: -1, w: -1, h: -1, visible: false };
    if (cursorElRef.current) cursorElRef.current.style.display = "none";
    setFollowPaused(false);
  }, [trackId]);

  const applyRenderSettings = useCallback(
    (
      api: InstanceType<AlphaTabModule["AlphaTabApi"]>,
      mod: AlphaTabModule,
      profileKey: SafeStaveProfileKey,
      trackCount: number,
      zoomVal: number,
      surfaceVal: "paper" | "ink",
      transposeVal: number,
    ) => {
      const polarity = document.documentElement.dataset.polarity === "light" ? "light" : "dark";
      const accent = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#38bdf8";
      const pal = buildSheetPalette(surfaceVal, polarity, accent);
      const profile =
        profileKey === "Tab"
          ? mod.StaveProfile.Tab
          : profileKey === "ScoreTab"
            ? mod.StaveProfile.ScoreTab
            : profileKey === "Default"
              ? mod.StaveProfile.Default
              : mod.StaveProfile.Score;

      api.settings.display.staveProfile = profile;
      api.settings.display.scale = zoomVal / 100;
      const setColor = (
        key: "mainGlyphColor" | "secondaryGlyphColor" | "staffLineColor" | "barSeparatorColor" | "barNumberColor" | "scoreInfoColor",
        hex: string,
      ) => {
        const parsed = mod.model.Color.fromJson(hex);
        if (parsed) api.settings.display.resources[key] = parsed;
      };
      setColor("mainGlyphColor", pal.mainGlyphColor);
      setColor("secondaryGlyphColor", pal.secondaryGlyphColor);
      setColor("staffLineColor", pal.staffLineColor);
      setColor("barSeparatorColor", pal.barSeparatorColor);
      setColor("barNumberColor", pal.barNumberColor);
      setColor("scoreInfoColor", pal.scoreInfoColor);
      api.settings.notation.displayTranspositionPitches = Array.from(
        { length: Math.max(1, trackCount) },
        () => transposeVal,
      );
      api.updateSettings();
    },
    [],
  );

  // Lazy-load @coderline/alphatab, parse & normalize current score once per effectiveSheet
  useEffect(() => {
    if (!effectiveSheet) {
      scoreRef.current = null;
      loadedSheetRef.current = null;
      lastRenderedSigRef.current = "";
      barCountRef.current = 0;
      setScoreTracks([]);
      setSelectedTrackIdx(0);
      setFallbackNotice(null);
      setRenderErr(null);
      setRenderBusy(false);
      setActiveBarIdx(-1);
      lastCursorRef.current = { el: null, x: -1, y: -1, w: -1, h: -1, visible: false };
      if (cursorElRef.current) cursorElRef.current.style.display = "none";
      return;
    }
    if (!hostRef.current) return;
    let cancelled = false;
    setRenderBusy(true);
    setRenderErr(null);
    setFallbackNotice(null);
    setSelectedTrackIdx(0);

    void (async () => {
      try {
        const mod = modRef.current ?? (await import("@coderline/alphatab/core"));
        if (cancelled || !mountedRef.current || !hostRef.current) return;
        modRef.current = mod;

        const cur = renderSettingsRef.current;
        if (!apiRef.current) {
          const polarity = document.documentElement.dataset.polarity === "light" ? "light" : "dark";
          const accent = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#38bdf8";
          const pal = buildSheetPalette(cur.surface, polarity, accent);

          const api = new mod.AlphaTabApi(hostRef.current, {
            core: {
              engine: "svg",
              fontDirectory: "/font/",
              useWorkers: false,
              includeNoteBounds: false,
            },
            display: {
              layoutMode: mod.LayoutMode.Page,
              staveProfile: mod.StaveProfile.Default,
              scale: cur.zoom / 100,
              stretchForce: 0.9,
              resources: pal,
            },
            notation: {
              displayTranspositionPitches: [cur.transpose],
            },
            player: {
              enablePlayer: false,
            },
          });

          api.renderFinished.on(() => {
            if (mountedRef.current) setRenderBusy(false);
          });

          api.error.on((err) => {
            if (mountedRef.current) {
              setRenderErr(err?.message || "Could not engrave this score.");
              setRenderBusy(false);
            }
          });

          api.beatMouseDown.on((beat) => {
            const barIdx = beat?.voice?.bar?.index;
            if (typeof barIdx === "number" && barCountRef.current > 0) {
              const { trackDurationSec: dur, syncOffsetSec: off, onSeek: seek } = liveRef.current;
              const sec = estimateMeasureStartSec(
                barIdx,
                barCountRef.current,
                dur,
                tempoRef.current,
                beatsRef.current,
              );
              seek(Math.max(0, sec - off));
            }
          });

          apiRef.current = api;
        }

        const api = apiRef.current;
        const bytes = decodeScoreBytes(effectiveSheet);
        const score = mod.importer.ScoreLoader.loadScoreFromBytes(bytes, api.settings);
        if (cancelled || !mountedRef.current) return;

        if (!normalizeScoreStaves(score)) {
          scoreRef.current = null;
          loadedSheetRef.current = null;
          lastRenderedSigRef.current = "";
          barCountRef.current = 0;
          setScoreTracks([]);
          setRenderErr("This score contains no playable notation bars.");
          setRenderBusy(false);
          return;
        }

        scoreRef.current = score;
        loadedSheetRef.current = effectiveSheet;
        barCountRef.current = score.masterBars.length;
        tempoRef.current = score.tempo || liveRef.current.fallbackTempo || 120;
        const firstBar = score.masterBars[0];
        beatsRef.current = firstBar ? firstBar.timeSignatureNumerator : 4;
        setScoreTracks(score.tracks.map((t, idx) => ({ index: idx, name: t.name || `Track ${idx + 1}` })));

        const latest = renderSettingsRef.current;
        const resolved = resolveSafeStaveProfile(score, 0, latest.notationMode);
        setSelectedTrackIdx(resolved.safeTrackIndex);
        setFallbackNotice(resolved.fallbackNotice);
        applyRenderSettings(
          api,
          mod,
          resolved.profileKey,
          score.tracks.length,
          latest.zoom,
          latest.surface,
          latest.transpose,
        );
        lastRenderedSigRef.current = `${resolved.safeTrackIndex}|${latest.notationMode}|${latest.zoom}|${latest.surface}|${latest.transpose}|${latest.themeRevision}`;
        api.renderScore(score, [resolved.safeTrackIndex]);
      } catch (err) {
        if (!cancelled && mountedRef.current) {
          scoreRef.current = null;
          loadedSheetRef.current = null;
          lastRenderedSigRef.current = "";
          setRenderErr(err instanceof Error ? err.message : String(err));
          setRenderBusy(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [effectiveSheet, applyRenderSettings]);

  // Re-apply track selection, StaveProfile, Zoom, Paper-Ink, Transpose, or Theme Palette without re-parsing score bytes
  useEffect(() => {
    const api = apiRef.current;
    const mod = modRef.current;
    const score = scoreRef.current;
    if (!api || !mod || !score || !effectiveSheet || loadedSheetRef.current !== effectiveSheet) return;
    const resolved = resolveSafeStaveProfile(score, selectedTrackIdx, notationMode);
    const sig = `${resolved.safeTrackIndex}|${notationMode}|${zoom}|${surface}|${transpose}|${themeRevision}`;
    if (lastRenderedSigRef.current === sig) return;
    lastRenderedSigRef.current = sig;
    setRenderErr(null);
    setFallbackNotice(resolved.fallbackNotice);
    try {
      applyRenderSettings(api, mod, resolved.profileKey, score.tracks.length, zoom, surface, transpose);
      api.renderScore(score, [resolved.safeTrackIndex]);
    } catch (err) {
      setRenderErr(err instanceof Error ? err.message : String(err));
      setRenderBusy(false);
    }
  }, [applyRenderSettings, selectedTrackIdx, notationMode, zoom, surface, transpose, effectiveSheet, themeRevision]);

  // Observe document theme/polarity changes so "ink" surface immediately adapts its SVG colors
  useEffect(() => {
    if (typeof MutationObserver === "undefined") return;
    const obs = new MutationObserver(() => setThemeRevision((v) => v + 1));
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-polarity", "style"] });
    return () => obs.disconnect();
  }, []);

  // Dispose alphaTab cleanly on unmount to preserve WebView2 RAM ceiling
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (followTimerRef.current !== null) {
        window.clearTimeout(followTimerRef.current);
        followTimerRef.current = null;
      }
      scoreRef.current = null;
      loadedSheetRef.current = null;
      lastRenderedSigRef.current = "";
      try {
        apiRef.current?.destroy();
      } catch {
        /* ignore */
      }
      apiRef.current = null;
    };
  }, []);

  // Sync live playback cursor to current measure without re-rendering SVG
  useEffect(() => {
    const updateCursor = () => {
      const api = apiRef.current;
      const total = barCountRef.current;
      if (!api || total <= 0) return;
      const barIdx = findActiveMeasureIndex(
        audio.getCurrentTime(),
        syncOffsetSec,
        total,
        trackDurationSec,
        tempoRef.current,
        beatsRef.current,
      );
      setActiveBarIdx((prev) => (prev === barIdx ? prev : barIdx));
      const lookup = api.renderer?.boundsLookup;
      const mb = lookup?.findMasterBarByIndex(barIdx);
      if (mb?.visualBounds) {
        const b = mb.visualBounds;
        const rx = Math.round(b.x);
        const ry = Math.round(b.y);
        const rw = Math.max(12, Math.round(b.w));
        const rh = Math.max(24, Math.round(b.h));
        const prev = lastCursorRef.current;
        const el = cursorElRef.current;
        const remounted = prev.el !== el;
        if (el && (remounted || !prev.visible || prev.x !== rx || prev.y !== ry || prev.w !== rw || prev.h !== rh)) {
          if (remounted || !prev.visible) el.style.display = "block";
          if (remounted || !prev.visible || prev.x !== rx || prev.y !== ry) {
            el.style.transform = `translate3d(${rx}px, ${ry}px, 0)`;
          }
          if (remounted || !prev.visible || prev.w !== rw) el.style.width = `${rw}px`;
          if (remounted || !prev.visible || prev.h !== rh) el.style.height = `${rh}px`;
          lastCursorRef.current = { el, x: rx, y: ry, w: rw, h: rh, visible: true };
        }
        const scroller = scrollWrapRef.current;
        if (scroller && performance.now() >= userScrolledUntilRef.current) {
          const targetTop = Math.max(0, b.y - scroller.clientHeight * 0.32);
          if (Math.abs(scroller.scrollTop - targetTop) > 72) {
            scroller.scrollTo({ top: targetTop, behavior: prefersReducedMotion() ? "auto" : "smooth" });
          }
        }
      }
    };
    updateCursor();
    return audio.subscribeTime(updateCursor);
  }, [audio, trackDurationSec, syncOffsetSec, effectiveSheet]);

  const handleExportXml = useCallback(() => {
    if (!effectiveSheet || effectiveSheet.isBase64) return;
    const blob = new Blob([effectiveSheet.data], { type: "application/vnd.recordare.musicxml+xml" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${(effectiveSheet.title || "score").replace(/[^a-z0-9-_ ]/gi, "_")}.musicxml`;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }, [effectiveSheet]);

  const handleModeChange = useCallback(
    (nextMode: NotationMode) => {
      onChangeConfig({ ...config, enabled: true, notationMode: nextMode });
    },
    [config, onChangeConfig],
  );

  const handleZoom = useCallback(
    (delta: number) => {
      const next = Math.max(75, Math.min(150, zoom + delta));
      onChangeConfig({ ...config, sheetZoom: next });
    },
    [config, zoom, onChangeConfig],
  );

  return (
    <div className={`sheet-pane sheet-pane--${variant}`}>
      {/* Primary Notation Mode & Source Header */}
      <div className="sheet-toolbar">
        {!hideModeSwitcher && (
          <div className="pill-tabs sheet-mode-tabs" role="tablist" aria-label="Notation view mode">
            {NOTATION_MODES.map((m) => (
              <button
                key={m.id}
                type="button"
                role="tab"
                aria-selected={notationMode === m.id}
                title={m.title}
                className={`pill-tab ${notationMode === m.id ? "pill-tab--active" : ""}`}
                onClick={() => handleModeChange(m.id)}
              >
                {m.id === "tabs" ? <Guitar size={12} aria-hidden="true" /> : m.id === "sheet" ? <FileMusic size={12} aria-hidden="true" /> : m.id === "scoreTab" ? <BookOpen size={12} aria-hidden="true" /> : <Music2 size={12} aria-hidden="true" />}
                <span>{m.label}</span>
              </button>
            ))}
          </div>
        )}

        <div className="sheet-toolbar__right">
          {effectiveSheet && (
            <span className="provider-pill sheet-source-pill" title={effectiveSheet.sourceUrl || effectiveSheet.source}>
              {effectiveSheet.source}
              {effectiveSheet.keySignature ? ` · ${effectiveSheet.keySignature}` : ""}
              {effectiveSheet.timeSignature ? ` · ${effectiveSheet.timeSignature}` : ""}
            </span>
          )}
          <button
            type="button"
            className="pill-btn pill-btn--sm"
            onClick={() => setSurface((s) => (s === "paper" ? "ink" : "paper"))}
            title={surface === "paper" ? "Switch to Midnight Ink surface" : "Switch to Engraved Paper surface"}
          >
            {surface === "paper" ? <Moon size={12} /> : <Sun size={12} />}
            <span>{surface === "paper" ? "Paper" : "Ink"}</span>
          </button>
          <button type="button" className="pill-btn pill-btn--sm" onClick={() => void onOpenLocalScore()} title="Open local MusicXML, Guitar Pro, MIDI, or ABC file">
            <FolderOpen size={12} /><span>Open File</span>
          </button>
          <button type="button" className="icon-circle icon-circle--sm" onClick={() => setSearchOpen((v) => !v)} title="Search another score" aria-label="Search custom score">
            <Search size={13} />
          </button>
        </div>
      </div>

      {/* Engraving Controls Strip */}
      <div className="sheet-subbar">
        {scoreTracks.length > 1 && (
          <div className="sheet-select-wrap">
            <span className="sheet-subbar__lbl">Part</span>
            <CadenceSelect
              variant="inline"
              ariaLabel="Select score instrument part"
              value={String(selectedTrackIdx)}
              options={trackOptions}
              onChange={(val) => setSelectedTrackIdx(Number(val) || 0)}
            />
          </div>
        )}

        {effectiveSheet && effectiveSheet.versions.length > 1 && (
          <div className="sheet-select-wrap">
            <span className="sheet-subbar__lbl">Edition</span>
            <CadenceSelect
              variant="inline"
              ariaLabel="Select sheet music edition"
              value={effectiveSheet.sourceUrl}
              options={versionOptions}
              onChange={(val) => { if (val) onSelectVersion(val); }}
            />
          </div>
        )}

        <div className="sheet-stepper" aria-label="Transpose semitones">
          <span className="sheet-subbar__lbl">Key</span>
          <button type="button" className="icon-circle icon-circle--xs" onClick={() => setTranspose((v) => Math.max(-6, v - 1))} aria-label="Transpose down"><Minus size={11} /></button>
          <span className="mono-num sheet-stepper__val">{transpose > 0 ? `+${transpose}` : transpose}</span>
          <button type="button" className="icon-circle icon-circle--xs" onClick={() => setTranspose((v) => Math.min(6, v + 1))} aria-label="Transpose up"><Plus size={11} /></button>
        </div>

        <div className="sheet-stepper" aria-label="Score zoom">
          <span className="sheet-subbar__lbl">Zoom</span>
          <button type="button" className="icon-circle icon-circle--xs" onClick={() => handleZoom(-10)} aria-label="Zoom out"><Minus size={11} /></button>
          <span className="mono-num sheet-stepper__val">{zoom}%</span>
          <button type="button" className="icon-circle icon-circle--xs" onClick={() => handleZoom(10)} aria-label="Zoom in"><Plus size={11} /></button>
        </div>

        <div className="sheet-stepper" aria-label="Cursor timing sync">
          <span className="sheet-subbar__lbl">Sync</span>
          <button type="button" className="icon-circle icon-circle--xs" onClick={() => setSyncOffsetSec((s) => Math.max(-3, +(s - 0.5).toFixed(1)))} aria-label="Delay cursor"><Minus size={11} /></button>
          <span className="mono-num sheet-stepper__val">{syncOffsetSec > 0 ? `+${syncOffsetSec.toFixed(1)}s` : `${syncOffsetSec.toFixed(1)}s`}</span>
          <button type="button" className="icon-circle icon-circle--xs" onClick={() => setSyncOffsetSec((s) => Math.min(3, +(s + 0.5).toFixed(1)))} aria-label="Advance cursor"><Plus size={11} /></button>
        </div>

        {activeBarIdx >= 0 && barCountRef.current > 0 && (
          <span className="mono-num sheet-bar-badge">Bar {activeBarIdx + 1}/{barCountRef.current}</span>
        )}

        {effectiveSheet && !effectiveSheet.isBase64 && (
          <button type="button" className="pill-btn pill-btn--ghost pill-btn--sm" onClick={handleExportXml} title="Save MusicXML file">
            <Download size={12} /><span>MusicXML</span>
          </button>
        )}
      </div>

      {searchOpen && (
        <form
          className="sheet-search-bar"
          onSubmit={(e) => {
            e.preventDefault();
            if (customQuery.trim()) {
              onSearchCustom(customQuery.trim());
              setSearchOpen(false);
            }
          }}
        >
          <input
            type="text"
            className="cadence-input cadence-input--sm cadence-input--grow"
            value={customQuery}
            onChange={(e) => setCustomQuery(e.target.value)}
            placeholder="Search composer or song (e.g. Beethoven Symphony 5, Hotel California)..."
            aria-label="Search sheet music catalog"
          />
          <button type="submit" className="pill-btn pill-btn--accent pill-btn--sm">Find Score</button>
        </form>
      )}

      {/* Main Engraved Score Viewport */}
      <div
        ref={scrollWrapRef}
        className={`sheet-viewport sheet-viewport--${surface}`}
        onWheel={() => {
          userScrolledUntilRef.current = performance.now() + 4500;
          setFollowPaused(true);
          if (followTimerRef.current !== null) window.clearTimeout(followTimerRef.current);
          followTimerRef.current = window.setTimeout(() => {
            followTimerRef.current = null;
            setFollowPaused(false);
          }, 4500);
        }}
      >
        {(sheetLoading || renderBusy) && !effectiveSheet && (
          <div className="sheet-empty-state">
            <div className="chord-skeleton" aria-label="Engraving sheet music">
              <div className="chord-skeleton__row" />
              <div className="chord-skeleton__row chord-skeleton__row--med" />
              <div className="chord-skeleton__row chord-skeleton__row--short" />
            </div>
            <div className="sheet-empty-state__sub">Searching verified open scores &amp; engraving staves…</div>
          </div>
        )}

        {!sheetLoading && !effectiveSheet && (
          <div className="sheet-empty-state">
            <FileMusic size={28} className="accent-icon" aria-hidden="true" />
            <div className="sheet-empty-state__title">No verified score found automatically</div>
            <div className="sheet-empty-state__sub">
              {sheetError || "Try searching by composer/title, switching to Chords mode, or opening a local .musicxml / .gp / .mid file."}
            </div>
            <div className="sheet-empty-state__actions">
              <button type="button" className="pill-btn pill-btn--accent pill-btn--sm" onClick={onRetry}>
                <RotateCcw size={12} /><span>Retry Lookup</span>
              </button>
              <button type="button" className="pill-btn pill-btn--sm" onClick={() => void onOpenLocalScore()}>
                <FolderOpen size={12} /><span>Open Local Score</span>
              </button>
              <button type="button" className="pill-btn pill-btn--ghost pill-btn--sm" onClick={() => handleModeChange("chords")}>
                <Music2 size={12} /><span>Lyrics &amp; Chords</span>
              </button>
            </div>
          </div>
        )}

        {renderErr && (
          <div className="sheet-error-banner" role="alert">
            <span>{renderErr}</span>
          </div>
        )}

        {fallbackNotice && !renderErr && effectiveSheet && (
          <div className="sheet-info-pill" role="status">
            <Info size={13} aria-hidden="true" />
            <span>{fallbackNotice}</span>
          </div>
        )}

        <div className="sheet-canvas-wrap" style={effectiveSheet ? undefined : { display: "none" }}>
          <div
            ref={cursorElRef}
            className="sheet-bar-cursor"
            aria-hidden="true"
            style={{ display: "none" }}
          />
          <div ref={hostRef} className="sheet-alphatab-host" />
        </div>

        {followPaused && effectiveSheet && (
          <button
            type="button"
            className="stage-sync-pill sheet-resume-pill"
            onClick={() => {
              userScrolledUntilRef.current = 0;
              if (followTimerRef.current !== null) {
                window.clearTimeout(followTimerRef.current);
                followTimerRef.current = null;
              }
              setFollowPaused(false);
            }}
          >
            <FileMusic size={12} /><span>Follow Score</span>
          </button>
        )}
      </div>
    </div>
  );
});
