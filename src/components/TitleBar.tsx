import { FormEvent, memo, type ReactNode, RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ArrowRight, AudioLines, ChevronRight, Command, Layers, Maximize2, Minimize2, Minus, Palette, Search, ShieldAlert, X } from "lucide-react";
import { isTauriRuntime, ProviderKind } from "../api/bridge";
import { usePresence } from "../hooks/usePresence";
import { PLUGINS_ENABLED } from "../plugins/types";
import { CadenceSelect, CadenceSwitch } from "./CadenceControls";

interface TitleBarProps {
  submittedQuery: string; onSearchSubmit: (val: string, filterOverride?: ProviderKind | "all", liveDraft?: boolean) => void;
  onClearSearch: () => void; providerFilter: ProviderKind | "all"; onProviderChange: (next: ProviderKind | "all") => void;
  searchInputRef: RefObject<HTMLInputElement | null>; activeThemeName: string; activeShaderName: string; shaderPaused: boolean;
  onCycleTheme: () => void; onCycleShader: () => void; onToggleShaderPause: () => void; onOpenPalette: () => void; onOpenThemes?: () => void;
  hasPluginSearch?: boolean; titlebarWidgetSlot?: ReactNode; hasUiCustomizations?: boolean; uiSafeMode?: boolean; onToggleUiSafeMode?: () => void;
}
const PROVIDERS: ReadonlyArray<{ value: ProviderKind | "all"; label: string }> = [
  { value: "all", label: "All Sources" }, { value: "youtube", label: "YouTube Music" }, { value: "soundcloud", label: "SoundCloud" },
  { value: "jiosaavn", label: "JioSaavn" }, { value: "audius", label: "Audius" }, { value: "deezer", label: "Deezer" },
  { value: "radio", label: "Live Radio" }, { value: "jamendo", label: "Jamendo" }, { value: "archive", label: "Archive.org" },
  ...(PLUGINS_ENABLED ? [{ value: "local" as const, label: "Local Files" }] : []),
];

export const TitleBar = memo(function TitleBar({
  submittedQuery, onSearchSubmit, onClearSearch, providerFilter, onProviderChange, searchInputRef,
  activeThemeName, activeShaderName, shaderPaused, onCycleTheme, onCycleShader, onToggleShaderPause,
  onOpenPalette, onOpenThemes, hasPluginSearch = false, titlebarWidgetSlot, hasUiCustomizations = false, uiSafeMode = false, onToggleUiSafeMode,
}: TitleBarProps) {
  const [draft, setDraft] = useState(submittedQuery);
  const debounceRef = useRef<number | null>(null), prevSubRef = useRef(submittedQuery);
  useEffect(() => { if (prevSubRef.current !== submittedQuery) { prevSubRef.current = submittedQuery; setDraft(submittedQuery); } }, [submittedQuery]);
  useEffect(() => () => { if (debounceRef.current !== null) window.clearTimeout(debounceRef.current); }, []);
  const handleInput = (val: string) => {
    setDraft(val); if (debounceRef.current !== null) { window.clearTimeout(debounceRef.current); debounceRef.current = null; }
    const t = val.trim(); if (!t) { onClearSearch(); return; }
    if (t.length < 3 || /^(https?:\/\/|spotify:|listenbrainz:)/i.test(t)) return;
    debounceRef.current = window.setTimeout(() => { debounceRef.current = null; onSearchSubmit(t, undefined, true); }, 300);
  };
  const providerOptions = useMemo(() => (PLUGINS_ENABLED && hasPluginSearch ? [...PROVIDERS, { value: "plugin" as const, label: "Plugins" }] : PROVIDERS), [hasPluginSearch]);
  const [maximized, setMaximized] = useState(false), [appearanceOpen, setAppearanceOpen] = useState(false);
  const [popoverPos, setPopoverPos] = useState<{ right: number; top: number } | null>(null);
  const { mounted: appearanceMounted, state: appearanceState } = usePresence(appearanceOpen, 170);
  const mountedRef = useRef(true), btnRef = useRef<HTMLButtonElement | null>(null), menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    if (!isTauriRuntime()) return () => { mountedRef.current = false; };
    const win = getCurrentWindow(), syncMax = () => { void win.isMaximized().then((m) => { if (mountedRef.current) setMaximized(m); }).catch(() => {}); };
    syncMax(); let unlisten: (() => void) | undefined;
    void win.onResized(syncMax).then((fn) => { if (mountedRef.current) unlisten = fn; else fn(); }).catch(() => {});
    return () => { mountedRef.current = false; unlisten?.(); };
  }, []);

  const syncPos = useCallback(() => {
    const r = btnRef.current?.getBoundingClientRect(); if (!r) return;
    const popW = menuRef.current?.offsetWidth || 268, popH = menuRef.current?.offsetHeight || 256;
    setPopoverPos({ right: Math.max(12, Math.min(Math.max(12, window.innerWidth - popW - 12), window.innerWidth - r.right)), top: Math.max(12, Math.min(window.innerHeight - popH - 12, r.bottom + 8)) });
  }, []);

  useLayoutEffect(() => {
    if (!appearanceOpen) return;
    syncPos();
    const raf = window.requestAnimationFrame(() => menuRef.current?.querySelector<HTMLElement>("button:not([disabled]), [tabindex='0']")?.focus({ preventScroll: true }));
    return () => window.cancelAnimationFrame(raf);
  }, [appearanceOpen, syncPos]);

  useEffect(() => {
    if (!appearanceOpen) return;
    const close = () => setAppearanceOpen(false);
    const onDown = (e: PointerEvent) => { const t = e.target as Node; if (!btnRef.current?.contains(t) && !menuRef.current?.contains(t)) setAppearanceOpen(false); };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setAppearanceOpen(false); btnRef.current?.focus(); }
      else if (e.key === "Tab") window.requestAnimationFrame(() => { const a = document.activeElement; if (a && !menuRef.current?.contains(a) && !btnRef.current?.contains(a)) setAppearanceOpen(false); });
    };
    window.addEventListener("pointerdown", onDown, true); window.addEventListener("keydown", onKey, true); window.addEventListener("resize", syncPos); window.addEventListener("cadence-close-popovers", close);
    return () => { window.removeEventListener("pointerdown", onDown, true); window.removeEventListener("keydown", onKey, true); window.removeEventListener("resize", syncPos); window.removeEventListener("cadence-close-popovers", close); };
  }, [appearanceOpen, syncPos]);

  const handleSubmit = (e: FormEvent) => { e.preventDefault(); if (debounceRef.current !== null) { window.clearTimeout(debounceRef.current); debounceRef.current = null; } draft.trim() ? onSearchSubmit(draft.trim(), undefined, false) : onClearSearch(); };
  const handleMaximize = () => { if (!isTauriRuntime()) return; const w = getCurrentWindow(); void w.toggleMaximize().then(() => w.isMaximized()).then((m) => { if (mountedRef.current) setMaximized(m); }).catch(() => {}); };

  return (
    <header className="titlebar" data-tauri-drag-region>
      <div className="brand-mark" data-tauri-drag-region>
        <span className="brand-mark__badge" aria-hidden="true" data-tauri-drag-region><AudioLines size={15} strokeWidth={2.25} className="brand-mark__icon" /></span>
        <span className="brand-mark__wordmark" data-tauri-drag-region>Cadence</span>
      </div>
      <form className="search-capsule" onSubmit={handleSubmit}>
        <Search size={14} strokeWidth={2} className="search-capsule__icon" aria-hidden="true" />
        <input ref={searchInputRef} type="text" value={draft} onChange={(e) => handleInput(e.target.value)} placeholder="Search tracks, artists, or paste a link" aria-label="Search music or paste playlist URL" />
        {draft.trim().length > 0 && (
          <button type="button" className="icon-circle icon-circle--xs" aria-label="Clear search" title="Clear search" onClick={() => { if (debounceRef.current !== null) { window.clearTimeout(debounceRef.current); debounceRef.current = null; } setDraft(""); onClearSearch(); searchInputRef.current?.focus(); }}><X size={12} aria-hidden="true" /></button>
        )}
        <span className="search-capsule__divider" aria-hidden="true" />
        <CadenceSelect ariaLabel="Filter audio source" variant="inline" align="right" value={providerFilter} options={providerOptions} onChange={onProviderChange} />
        <span className="search-capsule__shortcut" aria-hidden="true">Ctrl+K</span>
      </form>
      <div className="titlebar-actions">
        {titlebarWidgetSlot}
        {uiSafeMode && onToggleUiSafeMode && <button type="button" className="pill-btn pill-btn--sm cadence-safemode-pill" onClick={onToggleUiSafeMode} title="UI Safe Mode is active — click or press Ctrl+Shift+0 to re-enable custom UI skins"><ShieldAlert size={13} aria-hidden="true" /><span>Safe Mode</span></button>}
        <button ref={btnRef} type="button" className={`pill-btn pill-btn--ghost titlebar-appearance-btn ${appearanceOpen ? "titlebar-appearance-btn--open" : ""}`} onClick={() => setAppearanceOpen((v) => !v)} aria-expanded={appearanceOpen} aria-haspopup="dialog" aria-label={`Quick appearance controls (${activeThemeName}, ${activeShaderName})`} title={`${activeThemeName} · ${activeShaderName} (T / V)`}>
          <span className="titlebar-theme-dot" aria-hidden="true" /><span className="titlebar-cycle-label">{activeThemeName}</span>
        </button>
        <button type="button" className="icon-circle icon-circle--sm" onClick={onOpenPalette} aria-label="Open Command Palette" title="Command Palette (Ctrl+P)"><Command size={14} aria-hidden="true" /></button>
        <div className="window-controls">
          <button type="button" className="win-btn" aria-label="Minimize window" title="Minimize" onClick={() => isTauriRuntime() && void getCurrentWindow().minimize().catch(() => {})}><Minus size={14} aria-hidden="true" /></button>
          <button type="button" className="win-btn" onClick={handleMaximize} aria-label={maximized ? "Restore window" : "Maximize window"} title={maximized ? "Restore" : "Maximize"}>{maximized ? <Minimize2 size={12} aria-hidden="true" /> : <Maximize2 size={12} aria-hidden="true" />}</button>
          <button type="button" className="win-btn win-btn--close" aria-label="Minimize Cadence to system tray" title="Minimize to system tray" onClick={() => isTauriRuntime() && void getCurrentWindow().close().catch(() => {})}><X size={14} aria-hidden="true" /></button>
        </div>
      </div>

      {appearanceMounted && popoverPos && createPortal(
        <div ref={menuRef} role="dialog" aria-label="Quick appearance" data-state={appearanceState} className="quick-appearance-popover" style={{ top: popoverPos.top, right: popoverPos.right }}>
          <div className="quick-appearance-popover__header"><span className="quick-appearance-popover__title">Atmosphere</span><span className="quick-appearance-popover__keys mono-num">T · V</span></div>
          <button type="button" className="quick-appearance-row" onClick={onCycleTheme}>
            <span className="quick-appearance-row__icon" aria-hidden="true"><Palette size={14} /></span>
            <span className="quick-appearance-row__copy"><span className="quick-appearance-row__label">Theme World</span><span className="quick-appearance-row__value">{activeThemeName}</span></span>
            <ChevronRight size={14} className="quick-appearance-row__trail" aria-hidden="true" />
          </button>
          <button type="button" className="quick-appearance-row" onClick={onCycleShader}>
            <span className="quick-appearance-row__icon" aria-hidden="true"><Layers size={14} /></span>
            <span className="quick-appearance-row__copy"><span className="quick-appearance-row__label">Backdrop Shader</span><span className="quick-appearance-row__value">{activeShaderName}</span></span>
            <ChevronRight size={14} className="quick-appearance-row__trail" aria-hidden="true" />
          </button>
          <div className="quick-appearance-toggle">
            <span className="quick-appearance-row__copy"><span className="quick-appearance-row__label">Live Backdrop Motion</span><span className="quick-appearance-row__value">{shaderPaused ? "Paused" : "Audio-reactive"}</span></span>
            <CadenceSwitch size="sm" checked={!shaderPaused} onChange={onToggleShaderPause} ariaLabel={shaderPaused ? "Resume backdrop motion" : "Pause backdrop motion"} />
          </div>
          {hasUiCustomizations && onToggleUiSafeMode && (
            <div className="quick-appearance-toggle">
              <span className="quick-appearance-row__copy"><span className="quick-appearance-row__label">UI Safe Mode (Ctrl+Shift+0)</span><span className="quick-appearance-row__value">{uiSafeMode ? "Skins paused" : "Custom UI active"}</span></span>
              <CadenceSwitch size="sm" checked={uiSafeMode} onChange={onToggleUiSafeMode} ariaLabel={uiSafeMode ? "Exit UI Safe Mode" : "Enable UI Safe Mode"} />
            </div>
          )}
          {onOpenThemes && <button type="button" className="quick-appearance-studio-btn" onClick={() => { setAppearanceOpen(false); onOpenThemes(); }}><span>Open Themes &amp; Shaders</span><ArrowRight size={13} aria-hidden="true" /></button>}
        </div>,
        document.body,
      )}
    </header>
  );
});
