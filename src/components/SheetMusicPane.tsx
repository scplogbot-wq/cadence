import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BookOpen, Download, FileMusic, FolderOpen, Guitar, Info, Minus, Moon, Music2, Plus, RotateCcw, Search, Sun } from "lucide-react";
import type { ChordChartData, LyricsChordConfig, NotationMode, SheetMusicData } from "../api/bridge";
import type { AudioEngine } from "../audio/AudioEngine";
import { prefersReducedMotion } from "../motion/spring";
import { CadenceSelect } from "./CadenceControls";
import { buildLeadSheetFromChords, buildSheetPalette, decodeScoreBytes, estimateMeasureStartSec, findActiveMeasureIndex, normalizeScoreStaves, resolveSafeStaveProfile, type SafeStaveProfileKey } from "../sheet/leadSheet";

interface SheetMusicPaneProps {
  variant: "stage" | "panel"; hideModeSwitcher?: boolean; suspended?: boolean; audio: AudioEngine;
  trackId: string; trackTitle: string; trackArtist: string; trackDurationSec: number;
  config: LyricsChordConfig; sheetData: SheetMusicData | null; sheetLoading: boolean; sheetError: string | null; chordChart: ChordChartData | null;
  onSeek: (s: number) => void; onChangeConfig: (n: LyricsChordConfig) => void; onSelectVersion: (u: string) => void;
  onSearchCustom: (q: string) => void; onOpenLocalScore: () => Promise<void>; onRetry: () => void;
}
type AlphaTabModule = typeof import("@coderline/alphatab/core");

const MODES: Array<{ id: NotationMode; label: string; title: string }> = [
  { id: "chords", label: "Chords", title: "Synced lyrics and chord symbols" },
  { id: "tabs", label: "Tabs", title: "Guitar / Bass tablature" },
  { id: "sheet", label: "Sheet", title: "Standard notation & grand staff" },
  { id: "scoreTab", label: "Both", title: "Sheet music + tabs aligned" },
];
const COLOR_KEYS = ["mainGlyphColor", "secondaryGlyphColor", "staffLineColor", "barSeparatorColor", "barNumberColor", "scoreInfoColor"] as const;

export const SheetMusicPane = memo(function SheetMusicPane({
  variant, hideModeSwitcher = false, suspended = false, audio, trackId, trackTitle, trackArtist, trackDurationSec,
  config, sheetData, sheetLoading, sheetError, chordChart, onSeek, onChangeConfig, onSelectVersion, onSearchCustom, onOpenLocalScore, onRetry,
}: SheetMusicPaneProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const scrollWrapRef = useRef<HTMLDivElement | null>(null);
  const cursorElRef = useRef<HTMLDivElement | null>(null);
  const lastCursorRef = useRef({ el: null as HTMLDivElement | null, x: -1, y: -1, w: -1, h: -1, visible: false });
  const lastSigRef = useRef("");
  const apiRef = useRef<InstanceType<AlphaTabModule["AlphaTabApi"]> | null>(null);
  const modRef = useRef<AlphaTabModule | null>(null);
  const scoreRef = useRef<InstanceType<AlphaTabModule["model"]["Score"]> | null>(null);
  const loadedSheetRef = useRef<SheetMusicData | null>(null);
  const barCountRef = useRef(0), tempoRef = useRef<number | null>(null), beatsRef = useRef(4), userScrolledUntilRef = useRef(0);
  const followTimerRef = useRef<number | null>(null), mountedRef = useRef(true);

  const [themeRev, setThemeRev] = useState(0);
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
  const settingsRef = useRef({ notationMode, zoom, surface, transpose, themeRev });
  settingsRef.current = { notationMode, zoom, surface, transpose, themeRev };

  const effectiveSheet = useMemo<SheetMusicData | null>(() => sheetData ?? (!sheetLoading && chordChart ? buildLeadSheetFromChords(chordChart, trackTitle, trackArtist) : null), [sheetData, sheetLoading, chordChart, trackTitle, trackArtist]);
  const liveRef = useRef({ trackDurationSec, syncOffsetSec, onSeek, fallbackTempo: effectiveSheet?.tempoBpm ?? null });
  liveRef.current = { trackDurationSec, syncOffsetSec, onSeek, fallbackTempo: effectiveSheet?.tempoBpm ?? null };
  const trackOpts = useMemo(() => scoreTracks.map((t) => ({ value: String(t.index), label: t.name })), [scoreTracks]);
  const versionOpts = useMemo(() => (effectiveSheet?.versions ?? []).map((v) => ({ value: v.url, label: `${v.title} (${v.source})` })), [effectiveSheet?.versions]);

  useEffect(() => {
    setSelectedTrackIdx(0); setTranspose(0); setSyncOffsetSec(0); setActiveBarIdx(-1); setFollowPaused(false);
    lastCursorRef.current = { el: null, x: -1, y: -1, w: -1, h: -1, visible: false };
    if (cursorElRef.current) cursorElRef.current.style.display = "none";
  }, [trackId]);

  const applyRenderSettings = useCallback((api: InstanceType<AlphaTabModule["AlphaTabApi"]>, mod: AlphaTabModule, pKey: SafeStaveProfileKey, trackCount: number, z: number, surf: "paper" | "ink", tr: number) => {
    const pol = document.documentElement.dataset.polarity === "light" ? "light" : "dark";
    const pal = buildSheetPalette(surf, pol, getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#38bdf8");
    api.settings.display.staveProfile = pKey === "Tab" ? mod.StaveProfile.Tab : pKey === "ScoreTab" ? mod.StaveProfile.ScoreTab : pKey === "Default" ? mod.StaveProfile.Default : mod.StaveProfile.Score;
    api.settings.display.scale = z / 100;
    for (const k of COLOR_KEYS) { const c = mod.model.Color.fromJson(pal[k]); if (c) api.settings.display.resources[k] = c; }
    api.settings.notation.displayTranspositionPitches = Array.from({ length: Math.max(1, trackCount) }, () => tr);
    api.updateSettings();
  }, []);

  useEffect(() => {
    if (!effectiveSheet) {
      scoreRef.current = null; loadedSheetRef.current = null; lastSigRef.current = ""; barCountRef.current = 0;
      setScoreTracks([]); setSelectedTrackIdx(0); setFallbackNotice(null); setRenderErr(null); setRenderBusy(false); setActiveBarIdx(-1);
      lastCursorRef.current = { el: null, x: -1, y: -1, w: -1, h: -1, visible: false };
      if (cursorElRef.current) cursorElRef.current.style.display = "none";
      return;
    }
    if (!hostRef.current) return;
    let cancelled = false;
    setRenderBusy(true); setRenderErr(null); setFallbackNotice(null); setSelectedTrackIdx(0);

    void (async () => {
      try {
        const mod = modRef.current ?? (await import("@coderline/alphatab/core"));
        if (cancelled || !mountedRef.current || !hostRef.current) return;
        modRef.current = mod;
        const cur = settingsRef.current;
        if (!apiRef.current) {
          const pol = document.documentElement.dataset.polarity === "light" ? "light" : "dark";
          const pal = buildSheetPalette(cur.surface, pol, getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#38bdf8");
          const api = new mod.AlphaTabApi(hostRef.current, {
            core: { engine: "svg", fontDirectory: "/font/", useWorkers: false, includeNoteBounds: false },
            display: { layoutMode: mod.LayoutMode.Page, staveProfile: mod.StaveProfile.Default, scale: cur.zoom / 100, stretchForce: 0.9, resources: pal },
            notation: { displayTranspositionPitches: [cur.transpose] },
            player: { enablePlayer: false },
          });
          api.renderFinished.on(() => { if (mountedRef.current) setRenderBusy(false); });
          api.error.on((e) => { if (mountedRef.current) { setRenderErr(e?.message || "Could not engrave this score."); setRenderBusy(false); } });
          api.beatMouseDown.on((b) => {
            const idx = b?.voice?.bar?.index;
            if (typeof idx === "number" && barCountRef.current > 0) {
              const { trackDurationSec: d, syncOffsetSec: o, onSeek: seek } = liveRef.current;
              seek(Math.max(0, estimateMeasureStartSec(idx, barCountRef.current, d, tempoRef.current, beatsRef.current) - o));
            }
          });
          apiRef.current = api;
        }
        const api = apiRef.current, score = mod.importer.ScoreLoader.loadScoreFromBytes(decodeScoreBytes(effectiveSheet), api.settings);
        if (cancelled || !mountedRef.current) return;
        if (!normalizeScoreStaves(score)) {
          scoreRef.current = null; loadedSheetRef.current = null; lastSigRef.current = ""; barCountRef.current = 0;
          setScoreTracks([]); setRenderErr("This score contains no playable notation bars."); setRenderBusy(false); return;
        }
        scoreRef.current = score; loadedSheetRef.current = effectiveSheet; barCountRef.current = score.masterBars.length;
        tempoRef.current = score.tempo || liveRef.current.fallbackTempo || 120;
        beatsRef.current = score.masterBars[0]?.timeSignatureNumerator ?? 4;
        setScoreTracks(score.tracks.map((t, i) => ({ index: i, name: t.name || `Track ${i + 1}` })));
        const l = settingsRef.current, res = resolveSafeStaveProfile(score, 0, l.notationMode);
        setSelectedTrackIdx(res.safeTrackIndex); setFallbackNotice(res.fallbackNotice);
        applyRenderSettings(api, mod, res.profileKey, score.tracks.length, l.zoom, l.surface, l.transpose);
        lastSigRef.current = `${res.safeTrackIndex}|${l.notationMode}|${l.zoom}|${l.surface}|${l.transpose}|${l.themeRev}`;
        api.renderScore(score, [res.safeTrackIndex]);
      } catch (e) {
        if (!cancelled && mountedRef.current) { scoreRef.current = null; loadedSheetRef.current = null; lastSigRef.current = ""; setRenderErr(e instanceof Error ? e.message : String(e)); setRenderBusy(false); }
      }
    })();
    return () => { cancelled = true; };
  }, [effectiveSheet, applyRenderSettings]);

  useEffect(() => {
    const api = apiRef.current, mod = modRef.current, score = scoreRef.current;
    if (!api || !mod || !score || !effectiveSheet || loadedSheetRef.current !== effectiveSheet) return;
    const res = resolveSafeStaveProfile(score, selectedTrackIdx, notationMode);
    const sig = `${res.safeTrackIndex}|${notationMode}|${zoom}|${surface}|${transpose}|${themeRev}`;
    if (lastSigRef.current === sig) return;
    lastSigRef.current = sig; setRenderErr(null); setFallbackNotice(res.fallbackNotice);
    try { applyRenderSettings(api, mod, res.profileKey, score.tracks.length, zoom, surface, transpose); api.renderScore(score, [res.safeTrackIndex]); }
    catch (e) { setRenderErr(e instanceof Error ? e.message : String(e)); setRenderBusy(false); }
  }, [applyRenderSettings, selectedTrackIdx, notationMode, zoom, surface, transpose, effectiveSheet, themeRev]);

  useEffect(() => {
    if (typeof MutationObserver === "undefined" || surface === "paper") return;
    const key = () => { const cs = getComputedStyle(document.documentElement); return `${document.documentElement.dataset.theme ?? ""}|${document.documentElement.dataset.polarity ?? ""}|${cs.getPropertyValue("--ink").trim()}|${cs.getPropertyValue("--accent").trim()}`; };
    let last = key();
    const obs = new MutationObserver(() => { const n = key(); if (n !== last) { last = n; setThemeRev((v) => v + 1); } });
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-polarity", "style"] });
    return () => obs.disconnect();
  }, [surface]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (followTimerRef.current !== null) { window.clearTimeout(followTimerRef.current); followTimerRef.current = null; }
      scoreRef.current = null; loadedSheetRef.current = null; lastSigRef.current = "";
      try { apiRef.current?.destroy(); } catch { /* ignore */ }
      apiRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (suspended) return;
    const tick = () => {
      const api = apiRef.current, total = barCountRef.current; if (!api || total <= 0) return;
      const barIdx = findActiveMeasureIndex(audio.getSyncedTime(), syncOffsetSec, total, trackDurationSec, tempoRef.current, beatsRef.current);
      setActiveBarIdx((p) => (p === barIdx ? p : barIdx));
      const b = api.renderer?.boundsLookup?.findMasterBarByIndex(barIdx)?.visualBounds;
      if (!b) return;
      const rx = Math.round(b.x), ry = Math.round(b.y), rw = Math.max(12, Math.round(b.w)), rh = Math.max(24, Math.round(b.h));
      const prev = lastCursorRef.current, el = cursorElRef.current, rem = prev.el !== el;
      if (el && (rem || !prev.visible || prev.x !== rx || prev.y !== ry || prev.w !== rw || prev.h !== rh)) {
        if (rem || !prev.visible) el.style.display = "block";
        if (rem || !prev.visible || prev.x !== rx || prev.y !== ry) el.style.transform = `translate3d(${rx}px, ${ry}px, 0)`;
        if (rem || !prev.visible || prev.w !== rw) el.style.width = `${rw}px`;
        if (rem || !prev.visible || prev.h !== rh) el.style.height = `${rh}px`;
        lastCursorRef.current = { el, x: rx, y: ry, w: rw, h: rh, visible: true };
      }
      const sc = scrollWrapRef.current;
      if (sc && performance.now() >= userScrolledUntilRef.current) {
        const tgt = Math.max(0, b.y - sc.clientHeight * 0.32);
        if (Math.abs(sc.scrollTop - tgt) > 72) sc.scrollTo({ top: tgt, behavior: prefersReducedMotion() ? "auto" : "smooth" });
      }
    };
    tick();
    return audio.subscribeTime(tick);
  }, [audio, trackDurationSec, syncOffsetSec, effectiveSheet, suspended]);

  const handleExportXml = useCallback(() => {
    if (!effectiveSheet || effectiveSheet.isBase64) return;
    const url = URL.createObjectURL(new Blob([effectiveSheet.data], { type: "application/vnd.recordare.musicxml+xml" }));
    const a = Object.assign(document.createElement("a"), { href: url, download: `${(effectiveSheet.title || "score").replace(/[^a-z0-9-_ ]/gi, "_")}.musicxml` });
    a.style.display = "none"; document.body.appendChild(a); a.click(); a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }, [effectiveSheet]);
  const handleMode = useCallback((m: NotationMode) => onChangeConfig({ ...config, enabled: true, notationMode: m }), [config, onChangeConfig]);
  const handleZoom = useCallback((d: number) => onChangeConfig({ ...config, sheetZoom: Math.max(75, Math.min(150, zoom + d)) }), [config, zoom, onChangeConfig]);

  return (
    <div className={`sheet-pane sheet-pane--${variant}`}>
      <div className="sheet-toolbar">
        {!hideModeSwitcher && (
          <div className="pill-tabs sheet-mode-tabs" role="tablist" aria-label="Notation view mode">
            {MODES.map((m) => (
              <button key={m.id} type="button" role="tab" aria-selected={notationMode === m.id} title={m.title}
                className={`pill-tab ${notationMode === m.id ? "pill-tab--active" : ""}`} onClick={() => handleMode(m.id)}>
                {m.id === "tabs" ? <Guitar size={12} aria-hidden="true" /> : m.id === "sheet" ? <FileMusic size={12} aria-hidden="true" /> : m.id === "scoreTab" ? <BookOpen size={12} aria-hidden="true" /> : <Music2 size={12} aria-hidden="true" />}
                <span>{m.label}</span>
              </button>
            ))}
          </div>
        )}
        <div className="sheet-toolbar__right">
          {effectiveSheet && (
            <span className="provider-pill sheet-source-pill" title={effectiveSheet.sourceUrl || effectiveSheet.source}>
              {effectiveSheet.source}{effectiveSheet.keySignature ? ` · ${effectiveSheet.keySignature}` : ""}{effectiveSheet.timeSignature ? ` · ${effectiveSheet.timeSignature}` : ""}
            </span>
          )}
          <button type="button" className="pill-btn pill-btn--sm" onClick={() => setSurface((s) => (s === "paper" ? "ink" : "paper"))} title={surface === "paper" ? "Switch to Midnight Ink surface" : "Switch to Engraved Paper surface"}>
            {surface === "paper" ? <Moon size={12} /> : <Sun size={12} />}<span>{surface === "paper" ? "Paper" : "Ink"}</span>
          </button>
          <button type="button" className="pill-btn pill-btn--sm" onClick={() => void onOpenLocalScore()} title="Open local MusicXML, Guitar Pro, MIDI, or ABC file"><FolderOpen size={12} /><span>Open File</span></button>
          <button type="button" className="icon-circle icon-circle--sm" onClick={() => setSearchOpen((v) => !v)} title="Search another score" aria-label="Search custom score"><Search size={13} /></button>
        </div>
      </div>

      <div className="sheet-subbar">
        {scoreTracks.length > 1 && <div className="sheet-select-wrap"><span className="sheet-subbar__lbl">Part</span><CadenceSelect variant="inline" ariaLabel="Select score instrument part" value={String(selectedTrackIdx)} options={trackOpts} onChange={(v) => setSelectedTrackIdx(Number(v) || 0)} /></div>}
        {effectiveSheet && effectiveSheet.versions.length > 1 && <div className="sheet-select-wrap"><span className="sheet-subbar__lbl">Edition</span><CadenceSelect variant="inline" ariaLabel="Select sheet music edition" value={effectiveSheet.sourceUrl} options={versionOpts} onChange={(v) => { if (v) onSelectVersion(v); }} /></div>}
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
        {activeBarIdx >= 0 && barCountRef.current > 0 && <span className="mono-num sheet-bar-badge">Bar {activeBarIdx + 1}/{barCountRef.current}</span>}
        {effectiveSheet && !effectiveSheet.isBase64 && <button type="button" className="pill-btn pill-btn--ghost pill-btn--sm" onClick={handleExportXml} title="Save MusicXML file"><Download size={12} /><span>MusicXML</span></button>}
      </div>

      {searchOpen && (
        <form className="sheet-search-bar" onSubmit={(e) => { e.preventDefault(); if (customQuery.trim()) { onSearchCustom(customQuery.trim()); setSearchOpen(false); } }}>
          <input type="text" className="cadence-input cadence-input--sm cadence-input--grow" value={customQuery} onChange={(e) => setCustomQuery(e.target.value)} placeholder="Search composer or song (e.g. Beethoven Symphony 5, Hotel California)..." aria-label="Search sheet music catalog" />
          <button type="submit" className="pill-btn pill-btn--accent pill-btn--sm">Find Score</button>
        </form>
      )}

      <div ref={scrollWrapRef} className={`sheet-viewport sheet-viewport--${surface}`} onWheel={() => {
        userScrolledUntilRef.current = performance.now() + 4500; setFollowPaused(true);
        if (followTimerRef.current !== null) window.clearTimeout(followTimerRef.current);
        followTimerRef.current = window.setTimeout(() => { followTimerRef.current = null; setFollowPaused(false); }, 4500);
      }}>
        {(sheetLoading || renderBusy) && !effectiveSheet && (
          <div className="sheet-empty-state">
            <div className="chord-skeleton" aria-label="Engraving sheet music"><div className="chord-skeleton__row" /><div className="chord-skeleton__row chord-skeleton__row--med" /><div className="chord-skeleton__row chord-skeleton__row--short" /></div>
            <div className="sheet-empty-state__sub">Searching verified open scores &amp; engraving staves…</div>
          </div>
        )}
        {!sheetLoading && !effectiveSheet && (
          <div className="sheet-empty-state">
            <FileMusic size={28} className="accent-icon" aria-hidden="true" />
            <div className="sheet-empty-state__title">No verified score found automatically</div>
            <div className="sheet-empty-state__sub">{sheetError || "Try searching by composer/title, switching to Chords mode, or opening a local .musicxml / .gp / .mid file."}</div>
            <div className="sheet-empty-state__actions">
              <button type="button" className="pill-btn pill-btn--accent pill-btn--sm" onClick={onRetry}><RotateCcw size={12} /><span>Retry Lookup</span></button>
              <button type="button" className="pill-btn pill-btn--sm" onClick={() => void onOpenLocalScore()}><FolderOpen size={12} /><span>Open Local Score</span></button>
              <button type="button" className="pill-btn pill-btn--ghost pill-btn--sm" onClick={() => handleMode("chords")}><Music2 size={12} /><span>Lyrics &amp; Chords</span></button>
            </div>
          </div>
        )}
        {renderErr && <div className="sheet-error-banner" role="alert"><span>{renderErr}</span></div>}
        {fallbackNotice && !renderErr && effectiveSheet && <div className="sheet-info-pill" role="status"><Info size={13} aria-hidden="true" /><span>{fallbackNotice}</span></div>}
        <div className="sheet-canvas-wrap" style={effectiveSheet ? undefined : { display: "none" }}>
          <div ref={cursorElRef} className="sheet-bar-cursor" aria-hidden="true" style={{ display: "none" }} />
          <div ref={hostRef} className="sheet-alphatab-host" />
        </div>
        {followPaused && effectiveSheet && (
          <button type="button" className="stage-sync-pill sheet-resume-pill" onClick={() => {
            userScrolledUntilRef.current = 0; if (followTimerRef.current !== null) { window.clearTimeout(followTimerRef.current); followTimerRef.current = null; } setFollowPaused(false);
          }}><FileMusic size={12} /><span>Follow Score</span></button>
        )}
      </div>
    </div>
  );
});
