import { FormEvent, RefObject } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  AudioLines,
  Maximize2,
  Minus,
  Palette,
  Pause,
  Play,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import { isTauriRuntime, ProviderKind } from "../api/bridge";

interface TitleBarProps {
  query: string;
  onQueryChange: (val: string) => void;
  onSearchSubmit: (val: string) => void;
  providerFilter: ProviderKind | "all";
  onProviderChange: (next: ProviderKind | "all") => void;
  searchInputRef: RefObject<HTMLInputElement | null>;
  activeThemeName: string;
  activeShaderName: string;
  shaderPaused: boolean;
  onCycleTheme: () => void;
  onCycleShader: () => void;
  onToggleShaderPause: () => void;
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

export function TitleBar({
  query,
  onQueryChange,
  onSearchSubmit,
  providerFilter,
  onProviderChange,
  searchInputRef,
  activeThemeName,
  activeShaderName,
  shaderPaused,
  onCycleTheme,
  onCycleShader,
  onToggleShaderPause,
}: TitleBarProps) {
  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (query.trim()) onSearchSubmit(query.trim());
  };

  const handleMinimize = () => {
    if (isTauriRuntime()) void getCurrentWindow().minimize();
  };

  const handleMaximize = () => {
    if (isTauriRuntime()) void getCurrentWindow().toggleMaximize();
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
        <span className="search-capsule__shortcut">Ctrl+K</span>
      </form>

      <div className="titlebar-actions">
        <button
          type="button"
          className="pill-btn pill-btn--ghost"
          onClick={onCycleTheme}
          title={`Theme: ${activeThemeName} (T)`}
          style={{ padding: "5px 11px", minHeight: "30px", fontSize: "12px" }}
        >
          <Palette size={14} />
          <span>{activeThemeName}</span>
        </button>

        <button
          type="button"
          className="pill-btn pill-btn--ghost"
          onClick={onCycleShader}
          title={`Shader: ${activeShaderName} (V)`}
          style={{ padding: "5px 11px", minHeight: "30px", fontSize: "12px" }}
        >
          <Sparkles size={14} />
          <span>{activeShaderName}</span>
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

        <div className="window-controls">
          <button type="button" className="win-btn" onClick={handleMinimize} aria-label="Minimize window">
            <Minus size={14} />
          </button>
          <button type="button" className="win-btn" onClick={handleMaximize} aria-label="Maximize window">
            <Maximize2 size={12} />
          </button>
          <button type="button" className="win-btn win-btn--close" onClick={handleClose} aria-label="Close Cadence">
            <X size={14} />
          </button>
        </div>
      </div>
    </header>
  );
}
