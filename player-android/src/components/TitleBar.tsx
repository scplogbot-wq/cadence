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
  ShieldCheck,
  Sparkles,
  X,
} from "lucide-react";
import { AccountStatus, describeAccountSyncState, isTauriRuntime, ProviderKind } from "../api/bridge";
import { CADENCE_CHANNEL, IS_ANDROID } from "../utils/platform";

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
  accountStatus: AccountStatus;
  accountSyncing: boolean;
  onOpenAccount: () => void;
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
  accountStatus,
  accountSyncing,
  onOpenAccount,
}: TitleBarProps) {
  const [maximized, setMaximized] = useState(false);
  const mountedRef = useRef(true);
  const syncMeta = describeAccountSyncState(accountStatus);
  const initials = (accountStatus.username || "G").slice(0, 2).toUpperCase();

  useEffect(() => {
    mountedRef.current = true;
    if (!isTauriRuntime() || IS_ANDROID) {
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

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (query.trim()) onSearchSubmit(query.trim());
    else onClearSearch();
  };

  const handleMinimize = () => {
    if (isTauriRuntime() && !IS_ANDROID) void getCurrentWindow().minimize();
  };

  const handleMaximize = () => {
    if (isTauriRuntime() && !IS_ANDROID) {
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
    if (isTauriRuntime() && !IS_ANDROID) void getCurrentWindow().close();
  };

  return (
    <header
      className={`titlebar ${IS_ANDROID ? "titlebar--android" : ""}`}
      data-tauri-drag-region={!IS_ANDROID ? true : undefined}
      onDoubleClick={(e) => {
        if (IS_ANDROID) return;
        if ((e.target as HTMLElement).closest("button, input, select, form")) return;
        handleMaximize();
      }}
    >
      <div className="brand-mark" data-tauri-drag-region={!IS_ANDROID ? true : undefined}>
        <span className="brand-mark__badge" aria-hidden="true">
          <AudioLines size={16} strokeWidth={2.2} style={{ pointerEvents: "none" }} />
        </span>
        <span className="brand-mark__name">Cadence</span>
        <span className="beta-badge">{CADENCE_CHANNEL}</span>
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
        {!IS_ANDROID && <span className="search-capsule__shortcut">Ctrl+K</span>}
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
          className="icon-circle titlebar-account-btn"
          onClick={onOpenAccount}
          aria-label={
            accountStatus.signedIn
              ? `Cadence account @${accountStatus.username} (${syncMeta.label})`
              : "Guest Mode · Sign in or create encrypted account"
          }
          title={
            accountStatus.signedIn
              ? `@${accountStatus.username} · ${syncMeta.label}`
              : "Guest Mode · Sign in to sync"
          }
        >
          {accountStatus.signedIn ? (
            <span className="titlebar-account-initials">{initials}</span>
          ) : (
            <ShieldCheck size={15} strokeWidth={2.1} />
          )}
          <span
            className={`account-status-dot account-status-dot--${syncMeta.tone} ${accountSyncing ? "account-status-dot--pulse" : ""}`}
            aria-hidden="true"
          />
        </button>

        {!IS_ANDROID && (
          <button
            type="button"
            className="icon-circle titlebar-desktop-only"
            onClick={onOpenPalette}
            aria-label="Open Command Palette"
            title="Command Palette (Ctrl+P)"
            style={{ width: "30px", height: "30px" }}
          >
            <Command size={13} />
          </button>
        )}

        <button
          type="button"
          className="icon-circle titlebar-desktop-only"
          onClick={onToggleShaderPause}
          aria-label={shaderPaused ? "Resume shader motion" : "Pause shader motion"}
          title={shaderPaused ? "Resume shader motion" : "Pause shader motion"}
          style={{ width: "30px", height: "30px" }}
        >
          {shaderPaused ? <Play size={13} /> : <Pause size={13} />}
        </button>

        <button
          type="button"
          className="icon-circle titlebar-account-btn"
          onClick={onOpenAccount}
          aria-label={
            accountStatus.signedIn
              ? `Cadence account @${accountStatus.username} (${syncMeta.label})`
              : "Guest Mode · Sign in or create encrypted account"
          }
          title={
            accountStatus.signedIn
              ? `@${accountStatus.username} · ${syncMeta.label}`
              : "Guest Mode · Sign in to sync"
          }
        >
          {accountStatus.signedIn ? (
            <span className="titlebar-account-initials">{initials}</span>
          ) : (
            <ShieldCheck size={15} strokeWidth={2.1} />
          )}
          <span
            className={`account-status-dot account-status-dot--${syncMeta.tone} ${accountSyncing ? "account-status-dot--pulse" : ""}`}
            aria-hidden="true"
          />
        </button>

        {!IS_ANDROID && (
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
