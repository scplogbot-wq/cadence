import { FormEvent, memo, RefObject, useEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  AudioLines,
  Command,
  Maximize2,
  Minimize2,
  Minus,
  Palette,
  Pause,
  Play,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import { isTauriRuntime, ProviderKind } from "../api/bridge";
import { formatShortcut, IS_MACOS } from "../utils/platform";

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
}

const PROVIDERS: Array<{ id: ProviderKind | "all"; label: string }> = [
  { id: "all", label: "All Sources" },
  { id: "youtube", label: "YouTube Music" },
  { id: "soundcloud", label: "SoundCloud" },
  { id: "jiosaavn", label: "JioSaavn" },
  { id: "audius", label: "Audius" },
  { id: "deezer", label: "Deezer" },
  { id: "radio", label: "Live Radio" },
  { id: "jamendo", label: "Jamendo" },
  { id: "archive", label: "Archive.org" },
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
}: TitleBarProps) {
  const [maximized, setMaximized] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    if (!isTauriRuntime()) {
      return () => {
        mountedRef.current = false;
      };
    }
    const win = getCurrentWindow();
    const syncWindowState = () => {
      void win.isMaximized().then((m) => {
        if (mountedRef.current) setMaximized(m);
      });
      if (IS_MACOS) {
        void win.isFullscreen().then((fs) => {
          if (mountedRef.current) setFullscreen(fs);
        });
      }
    };
    syncWindowState();
    let unlisten: (() => void) | undefined;
    void win.onResized(syncWindowState).then((fn) => {
      if (mountedRef.current) unlisten = fn;
      else fn();
    });
    return () => {
      mountedRef.current = false;
      unlisten?.();
    };
  }, []);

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
      className={`titlebar${IS_MACOS ? " titlebar--macos" : ""}${IS_MACOS && fullscreen ? " titlebar--macos-fullscreen" : ""}`}
      data-tauri-drag-region
      onDoubleClick={(e) => {
        if ((e.target as HTMLElement).closest("button, input, select, form")) return;
        handleMaximize();
      }}
    >
      <div className="brand-mark" data-tauri-drag-region>
        <span className="brand-mark__badge" aria-hidden="true" data-tauri-drag-region>
          <AudioLines size={16} strokeWidth={2.2} style={{ pointerEvents: "none" }} />
        </span>
        <span data-tauri-drag-region>Cadence</span>
      </div>

      <form className="search-capsule" onSubmit={handleSubmit}>
        <Search size={15} strokeWidth={2} style={{ color: "var(--ink-muted)", flexShrink: 0 }} />
        <input
          ref={searchInputRef}
          type="text"
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          placeholder="Search songs or paste Spotify, YouTube, SoundCloud, Deezer link"
          aria-label="Search music or paste playlist URL"
        />
        {query.trim().length > 0 && (
          <button
            type="button"
            className="icon-circle"
            onClick={() => {
              onClearSearch();
              searchInputRef.current?.focus();
            }}
            aria-label="Clear search"
            title="Clear search"
            style={{ width: 22, height: 22, flexShrink: 0 }}
          >
            <X size={12} />
          </button>
        )}
        <select
          aria-label="Filter provider"
          value={providerFilter}
          onChange={(e) => onProviderChange(e.target.value as ProviderKind | "all")}
          style={{
            background: "transparent",
            border: 0,
            outline: "none",
            fontSize: "12px",
            fontWeight: 600,
            color: "var(--ink-muted)",
            cursor: "pointer",
            paddingRight: "2px",
            maxWidth: "115px",
            flexShrink: 0,
          }}
        >
          {PROVIDERS.map((p) => (
            <option key={p.id} value={p.id} style={{ background: "var(--bg-elevated)", color: "var(--ink)" }}>
              {p.label}
            </option>
          ))}
        </select>
        <span className="search-capsule__shortcut">{formatShortcut("K")}</span>
      </form>

      <div className="titlebar-actions">
        <button
          type="button"
          className="pill-btn pill-btn--ghost titlebar-cycle-btn"
          onClick={onCycleTheme}
          title={`Theme: ${activeThemeName} (T)`}
        >
          <Palette size={14} style={{ flexShrink: 0 }} />
          <span className="titlebar-cycle-label">{activeThemeName}</span>
        </button>

        <button
          type="button"
          className="pill-btn pill-btn--ghost titlebar-cycle-btn"
          onClick={onCycleShader}
          title={`Shader: ${activeShaderName} (V)`}
        >
          <Sparkles size={14} style={{ flexShrink: 0 }} />
          <span className="titlebar-cycle-label">{activeShaderName}</span>
        </button>

        <button
          type="button"
          className="icon-circle"
          onClick={onOpenPalette}
          aria-label="Open Command Palette"
          title={`Command Palette (${formatShortcut("P")})`}
          style={{ width: "30px", height: "30px" }}
        >
          <Command size={13} />
        </button>

        <button
          type="button"
          className="icon-circle"
          onClick={onToggleShaderPause}
          aria-label={shaderPaused ? "Resume shader motion" : "Pause shader motion"}
          title={shaderPaused ? "Resume shader motion" : "Pause shader motion"}
          style={{ width: "30px", height: "30px" }}
        >
          {shaderPaused ? <Play size={13} /> : <Pause size={13} />}
        </button>

        {!IS_MACOS && (
          <div className="window-controls">
            <button type="button" className="win-btn" onClick={handleMinimize} aria-label="Minimize window">
              <Minus size={14} />
            </button>
            <button
              type="button"
              className="win-btn"
              onClick={handleMaximize}
              aria-label={maximized ? "Restore window" : "Maximize window"}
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
        )}
      </div>
    </header>
  );
});
