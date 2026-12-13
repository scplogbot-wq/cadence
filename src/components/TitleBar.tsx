import { FormEvent, memo, RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  ArrowRight,
  AudioLines,
  ChevronRight,
  Command,
  Layers,
  Maximize2,
  Minimize2,
  Minus,
  Palette,
  Search,
  X,
} from "lucide-react";
import { isTauriRuntime, ProviderKind } from "../api/bridge";
import { CadenceSelect, CadenceSwitch } from "./CadenceControls";

interface TitleBarProps {
  query: string;
  onQueryChange: (val: string) => void;
  onSearchSubmit: (val: string) => void;
  onClearSearch: () => void;
  providerFilter: ProviderKind | "all";
  onProviderChange: (next: ProviderKind | "all") => void;
  searchInputRef: RefObject<HTMLInputElement | null>;
  activeThemeName: string;
  activeShaderName: string;
  shaderPaused: boolean;
  onCycleTheme: () => void;
  onCycleShader: () => void;
  onToggleShaderPause: () => void;
  onOpenPalette: () => void;
  onOpenThemes?: () => void;
}

const PROVIDERS: ReadonlyArray<{ value: ProviderKind | "all"; label: string }> = [
  { value: "all", label: "All Sources" },
  { value: "youtube", label: "YouTube Music" },
  { value: "soundcloud", label: "SoundCloud" },
  { value: "jiosaavn", label: "JioSaavn" },
  { value: "audius", label: "Audius" },
  { value: "deezer", label: "Deezer" },
  { value: "radio", label: "Live Radio" },
  { value: "jamendo", label: "Jamendo" },
  { value: "archive", label: "Archive.org" },
  { value: "local", label: "Local Files" },
];

export const TitleBar = memo(function TitleBar({
  query,
  onQueryChange,
  onSearchSubmit,
  onClearSearch,
  providerFilter,
  onProviderChange,
  searchInputRef,
  activeThemeName,
  activeShaderName,
  shaderPaused,
  onCycleTheme,
  onCycleShader,
  onToggleShaderPause,
  onOpenPalette,
  onOpenThemes,
}: TitleBarProps) {
  const [maximized, setMaximized] = useState(false);
  const [appearanceOpen, setAppearanceOpen] = useState(false);
  const [popoverPos, setPopoverPos] = useState<{ right: number; top: number } | null>(null);
  const mountedRef = useRef(true);
  const appearanceBtnRef = useRef<HTMLButtonElement | null>(null);
  const appearanceMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    if (!isTauriRuntime()) {
      return () => {
        mountedRef.current = false;
      };
    }
    const win = getCurrentWindow();
    const syncMax = () => {
      void win.isMaximized().then((m) => {
        if (mountedRef.current) setMaximized(m);
      });
    };
    syncMax();
    let unlisten: (() => void) | undefined;
    void win.onResized(syncMax).then((fn) => {
      if (mountedRef.current) unlisten = fn;
      else fn();
    });
    return () => {
      mountedRef.current = false;
      unlisten?.();
    };
  }, []);

  const syncPopoverPosition = useCallback(() => {
    const btn = appearanceBtnRef.current;
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    setPopoverPos({
      right: Math.max(12, window.innerWidth - rect.right),
      top: rect.bottom + 8,
    });
  }, []);

  useLayoutEffect(() => {
    if (!appearanceOpen) return;
    syncPopoverPosition();
  }, [appearanceOpen, syncPopoverPosition]);

  useEffect(() => {
    if (!appearanceOpen) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (
        appearanceBtnRef.current?.contains(target) ||
        appearanceMenuRef.current?.contains(target)
      ) {
        return;
      }
      setAppearanceOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setAppearanceOpen(false);
        appearanceBtnRef.current?.focus();
      }
    };
    const onResize = () => syncPopoverPosition();
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", onResize);
    };
  }, [appearanceOpen, syncPopoverPosition]);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (query.trim()) onSearchSubmit(query.trim());
    else onClearSearch();
  };

  const handleMinimize = () => {
    if (isTauriRuntime()) void getCurrentWindow().minimize();
  };

  const handleMaximize = () => {
    if (isTauriRuntime()) {
      const win = getCurrentWindow();
      void win
        .toggleMaximize()
        .then(() => win.isMaximized())
        .then((m) => {
          if (mountedRef.current) setMaximized(m);
        });
    }
  };

  const handleClose = () => {
    if (isTauriRuntime()) void getCurrentWindow().close();
  };

  return (
    <header
      className="titlebar"
      data-tauri-drag-region
      onDoubleClick={(e) => {
        if ((e.target as HTMLElement).closest("button, input, select, form")) return;
        handleMaximize();
      }}
    >
      <div className="brand-mark" data-tauri-drag-region>
        <span className="brand-mark__badge" aria-hidden="true" data-tauri-drag-region>
          <AudioLines size={15} strokeWidth={2.25} className="brand-mark__icon" />
        </span>
        <span className="brand-mark__wordmark" data-tauri-drag-region>
          Cadence
        </span>
      </div>

      <form className="search-capsule" onSubmit={handleSubmit}>
        <Search size={14} strokeWidth={2} className="search-capsule__icon" aria-hidden="true" />
        <input
          ref={searchInputRef}
          type="text"
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          placeholder="Search tracks, artists, or paste a link"
          aria-label="Search music or paste playlist URL"
        />
        {query.trim().length > 0 && (
          <button
            type="button"
            className="icon-circle icon-circle--xs"
            onClick={() => {
              onClearSearch();
              searchInputRef.current?.focus();
            }}
            aria-label="Clear search"
            title="Clear search"
          >
            <X size={12} />
          </button>
        )}
        <span className="search-capsule__divider" aria-hidden="true" />
        <CadenceSelect
          ariaLabel="Filter audio source"
          variant="inline"
          align="right"
          value={providerFilter}
          options={PROVIDERS}
          onChange={onProviderChange}
        />
        <span className="search-capsule__shortcut" aria-hidden="true">
          Ctrl+K
        </span>
      </form>

      <div className="titlebar-actions">
        <button
          ref={appearanceBtnRef}
          type="button"
          className={`pill-btn pill-btn--ghost titlebar-appearance-btn ${appearanceOpen ? "titlebar-appearance-btn--open" : ""}`}
          onClick={() => setAppearanceOpen((v) => !v)}
          aria-expanded={appearanceOpen}
          aria-haspopup="dialog"
          aria-label={`Quick appearance controls (${activeThemeName}, ${activeShaderName})`}
          title={`${activeThemeName} · ${activeShaderName} (T / V)`}
        >
          <span className="titlebar-theme-dot" aria-hidden="true" />
          <span className="titlebar-cycle-label">{activeThemeName}</span>
        </button>

        <button
          type="button"
          className="icon-circle icon-circle--sm"
          onClick={onOpenPalette}
          aria-label="Open Command Palette"
          title="Command Palette (Ctrl+P)"
        >
          <Command size={14} />
        </button>

        <div className="window-controls">
          <button
            type="button"
            className="win-btn"
            onClick={handleMinimize}
            aria-label="Minimize window"
            title="Minimize"
          >
            <Minus size={14} />
          </button>
          <button
            type="button"
            className="win-btn"
            onClick={handleMaximize}
            aria-label={maximized ? "Restore window" : "Maximize window"}
            title={maximized ? "Restore" : "Maximize"}
          >
            {maximized ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
          </button>
          <button
            type="button"
            className="win-btn win-btn--close"
            onClick={handleClose}
            aria-label="Minimize Cadence to system tray"
            title="Minimize to system tray"
          >
            <X size={14} />
          </button>
        </div>
      </div>

      {appearanceOpen &&
        popoverPos &&
        createPortal(
          <div
            ref={appearanceMenuRef}
            role="dialog"
            aria-label="Quick appearance"
            className="quick-appearance-popover"
            style={{ top: popoverPos.top, right: popoverPos.right }}
          >
            <div className="quick-appearance-popover__header">
              <span className="quick-appearance-popover__title">Atmosphere</span>
              <span className="quick-appearance-popover__keys mono-num">T · V</span>
            </div>

            <button
              type="button"
              className="quick-appearance-row"
              onClick={onCycleTheme}
            >
              <span className="quick-appearance-row__icon" aria-hidden="true">
                <Palette size={14} />
              </span>
              <span className="quick-appearance-row__copy">
                <span className="quick-appearance-row__label">Theme World</span>
                <span className="quick-appearance-row__value">{activeThemeName}</span>
              </span>
              <ChevronRight size={14} className="quick-appearance-row__trail" aria-hidden="true" />
            </button>

            <button
              type="button"
              className="quick-appearance-row"
              onClick={onCycleShader}
            >
              <span className="quick-appearance-row__icon" aria-hidden="true">
                <Layers size={14} />
              </span>
              <span className="quick-appearance-row__copy">
                <span className="quick-appearance-row__label">Backdrop Shader</span>
                <span className="quick-appearance-row__value">{activeShaderName}</span>
              </span>
              <ChevronRight size={14} className="quick-appearance-row__trail" aria-hidden="true" />
            </button>

            <div className="quick-appearance-toggle">
              <span className="quick-appearance-row__copy">
                <span className="quick-appearance-row__label">Live Backdrop Motion</span>
                <span className="quick-appearance-row__value">
                  {shaderPaused ? "Paused" : "Audio-reactive"}
                </span>
              </span>
              <CadenceSwitch
                size="sm"
                checked={!shaderPaused}
                onChange={onToggleShaderPause}
                ariaLabel={shaderPaused ? "Resume backdrop motion" : "Pause backdrop motion"}
              />
            </div>

            {onOpenThemes && (
              <button
                type="button"
                className="quick-appearance-studio-btn"
                onClick={() => {
                  setAppearanceOpen(false);
                  onOpenThemes();
                }}
              >
                <span>Open Themes &amp; Shaders</span>
                <ArrowRight size={13} aria-hidden="true" />
              </button>
            )}
          </div>,
          document.body,
        )}
    </header>
  );
});
