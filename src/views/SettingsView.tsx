import { memo, useCallback, useEffect, useState } from "react";
import {
  Cpu,
  Eye,
  Gauge,
  Guitar,
  Link2,
  Lock,
  LogOut,
  Music,
  Palette,
  Radio,
  RefreshCw,
  ShieldCheck,
  Sliders,
} from "lucide-react";
import {
  AccountStatus,
  AppearanceConfig,
  ChordInstrument,
  ChordPitchMode,
  ChordViewPreference,
  describeAccountSyncState,
  formatLastSynced,
  getMemoryStats,
  LyricsChordConfig,
  PerformanceMode,
  RuntimeMemoryStats,
} from "../api/bridge";
import type { NavSection } from "../components/SidebarRail";
import { CadenceSwitch } from "../components/CadenceControls";
import { previewChordAudio } from "../chords/theory";

interface SettingsViewProps {
  lyricsChords: LyricsChordConfig;
  autoRadio: boolean;
  performanceMode: AppearanceConfig["performanceMode"];
  onChangeLyricsChords: (next: LyricsChordConfig) => void;
  onToggleAutoRadio: () => void;
  onChangePerformanceMode: (mode: PerformanceMode) => void;
  onTrimMemoryNow: () => Promise<void>;
  onNavigate: (section: NavSection) => void;
  accountStatus: AccountStatus;
  accountSyncing: boolean;
  onOpenAccount: (tab?: "signin" | "register") => void;
  onSyncAccountNow: () => Promise<void>;
  onSignOutAccount: () => Promise<void>;
}

const INSTRUMENTS: Array<{ id: ChordInstrument; label: string }> = [
  { id: "guitar", label: "Guitar" },
  { id: "piano", label: "Piano" },
  { id: "ukulele", label: "Ukulele" },
];

const PITCH_MODES: Array<{ id: ChordPitchMode; label: string; detail: string }> = [
  { id: "capo", label: "Capo Shapes", detail: "Easier open chords when a song uses a capo" },
  { id: "concert", label: "Concert Pitch", detail: "Exact sounding key (best for piano or no capo)" },
];

const VIEW_MODES: Array<{ id: ChordViewPreference; label: string }> = [
  { id: "auto", label: "Sync with Live Lyrics" },
  { id: "sheet", label: "Full Chord Sheet" },
];

const PERF_MODES: Array<{ id: PerformanceMode; label: string }> = [
  { id: "eco", label: "Eco" },
  { id: "balanced", label: "Balanced" },
  { id: "ultra", label: "Ultra" },
];

const PREVIEW_LINE_1: Array<{ chord?: string; text: string }> = [
  { chord: "G", text: "Joy to the world, the " },
  { chord: "D", text: "Lord is " },
  { chord: "G", text: "come!" },
];

const PREVIEW_LINE_2: Array<{ chord?: string; text: string }> = [
  { text: "Let " },
  { chord: "C", text: "earth " },
  { chord: "D", text: "receive her " },
  { chord: "G", text: "King;" },
];

export const SettingsView = memo(function SettingsView({
  lyricsChords,
  autoRadio,
  performanceMode,
  onChangeLyricsChords,
  onToggleAutoRadio,
  onChangePerformanceMode,
  onTrimMemoryNow,
  onNavigate,
  accountStatus,
  accountSyncing,
  onOpenAccount,
  onSyncAccountNow,
  onSignOutAccount,
}: SettingsViewProps) {
  const [memStats, setMemStats] = useState<RuntimeMemoryStats | null>(null);
  const [trimming, setTrimming] = useState(false);
  const syncMeta = describeAccountSyncState(accountStatus);

  const refreshStats = useCallback(async () => {
    const next = await getMemoryStats();
    if (next) setMemStats(next);
  }, []);

  useEffect(() => {
    let active = true;
    let id: number | null = null;
    const poll = () => {
      if (document.hidden) return;
      void getMemoryStats().then((next) => {
        if (active && next) setMemStats(next);
      });
    };
    const startPolling = () => {
      if (id !== null) return;
      poll();
      id = window.setInterval(poll, 4000);
    };
    const stopPolling = () => {
      if (id !== null) {
        window.clearInterval(id);
        id = null;
      }
    };
    const onVisibility = () => {
      if (document.hidden) stopPolling();
      else startPolling();
    };
    if (!document.hidden) startPolling();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      active = false;
      stopPolling();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  const handleTrimNow = async () => {
    setTrimming(true);
    try {
      await onTrimMemoryNow();
      await refreshStats();
    } finally {
      setTrimming(false);
    }
  };

  const update = (patch: Partial<LyricsChordConfig>) => {
    onChangeLyricsChords({ ...lyricsChords, ...patch });
  };

  return (
    <div className="settings-page">
      <div className="view-header">
        <div className="view-header__copy">
          <h1 className="view-title">Settings</h1>
          <p className="view-subtitle">
            Account sync, chord overlays, and render performance
          </p>
        </div>
      </div>

      {/* Optional Cadence Account & Encrypted Sync (Guest Mode first) */}
      <section className="glass-raised settings-section settings-account-card" aria-labelledby="settings-account-heading">
        <div className="settings-hero-row">
          <div className="settings-hero-copy">
            <div className="settings-title-line">
              <ShieldCheck size={17} className="accent-icon" aria-hidden="true" />
              <h2 id="settings-account-heading" className="settings-section-title">
                {accountStatus.signedIn ? `@${accountStatus.username}` : "Cadence Account"}
              </h2>
              <span className={`account-status-pill account-status-pill--${syncMeta.tone}`}>
                <span
                  className={`account-status-dot account-status-dot--${syncMeta.tone} ${accountSyncing ? "account-status-dot--pulse" : ""}`}
                  aria-hidden="true"
                />
                {accountSyncing ? "Syncing…" : syncMeta.label}
              </span>
            </div>
            <p className="settings-section-desc">
              {accountStatus.signedIn ? (
                <>
                  Encrypted with {accountStatus.encryptionLabel} · Rev {accountStatus.revision} ·{" "}
                  {formatLastSynced(accountStatus.lastSyncedAt)}
                  {accountStatus.needsCloudLink
                    ? " · Confirm password in Manage Account to enable cross-device sync."
                    : accountStatus.syncServerUrl
                      ? accountStatus.syncMode === "custom"
                        ? " · Syncing via custom server."
                        : " · Syncing via Cadence Cloud."
                      : " · Stored encrypted on this device."}
                </>
              ) : (
                <>
                  Guest Mode is active offline. Sign in with a username and password to sync
                  favorites, playlists, themes, EQ, and plugins with {accountStatus.encryptionLabel}.
                </>
              )}
            </p>
          </div>
        </div>

        <div className="settings-account-actions">
          {!accountStatus.signedIn ? (
            <>
              <button
                type="button"
                className="pill-btn pill-btn--accent"
                onClick={() => onOpenAccount("signin")}
              >
                <Lock size={14} />
                <span>Sign In</span>
              </button>
              <button
                type="button"
                className="pill-btn pill-btn--ghost"
                onClick={() => onOpenAccount("register")}
              >
                <span>Create Account</span>
              </button>
            </>
          ) : (
            <>
              {accountStatus.syncServerUrl && !accountStatus.needsCloudLink && (
                <button
                  type="button"
                  className="pill-btn pill-btn--accent"
                  onClick={() => void onSyncAccountNow()}
                  disabled={accountSyncing}
                >
                  <RefreshCw size={14} className={accountSyncing ? "spin-icon" : ""} />
                  <span>{accountSyncing ? "Syncing…" : "Sync Now"}</span>
                </button>
              )}
              <button
                type="button"
                className="pill-btn pill-btn--ghost"
                onClick={() => onOpenAccount("signin")}
              >
                <Lock size={14} />
                <span>Manage Account</span>
              </button>
              <button
                type="button"
                className="pill-btn pill-btn--ghost"
                onClick={() => void onSignOutAccount()}
                disabled={accountSyncing}
              >
                <LogOut size={14} />
                <span>Sign Out to Guest</span>
              </button>
            </>
          )}
        </div>
      </section>

      {/* Primary Section: Lyrics Chord Mode */}
      <section className="glass-raised settings-section" aria-labelledby="settings-chords-heading">
        <div className="settings-hero-row">
          <div className="settings-hero-copy">
            <div className="settings-title-line">
              <Guitar size={17} className="accent-icon" aria-hidden="true" />
              <h2 id="settings-chords-heading" className="settings-section-title">
                Chord Mode in Lyrics
              </h2>
            </div>
            <p className="settings-section-desc">
              Overlay chords above song lyrics in Fullscreen Stage and Up Next. Click any chord to inspect fingerings and hear it played.
            </p>
          </div>

          <CadenceSwitch
            size="md"
            checked={lyricsChords.enabled}
            onChange={(next) => update({ enabled: next })}
            ariaLabel="Enable Chord Mode in Lyrics"
          />
        </div>

        {/* Interactive live preview of exact chord-over-lyric layout */}
        <div
          className={`settings-chord-preview ${lyricsChords.enabled ? "" : "settings-chord-preview--dim"}`}
          aria-label="Live preview of chord badges over lyrics"
        >
          <div className="settings-preview-meta">
            <span className="chord-section-tag">[Verse 1]</span>
            <span className="settings-preview-hint">
              {lyricsChords.enabled
                ? `Active · ${lyricsChords.instrument[0].toUpperCase()}${lyricsChords.instrument.slice(1)} · Click a chord to audition`
                : "Off · Zero chord requests while disabled"}
            </span>
          </div>
          <div className="settings-preview-line">
            {PREVIEW_LINE_1.map((seg, i) => (
              <span key={i} className="chord-preview-seg">
                {seg.chord ? (
                  <button
                    type="button"
                    className="chord-pill chord-pill--interactive"
                    onClick={() => previewChordAudio(seg.chord!, lyricsChords.instrument)}
                    title={`Hear ${seg.chord} on ${lyricsChords.instrument}`}
                  >
                    {seg.chord}
                  </button>
                ) : (
                  <span className="chord-spacer" aria-hidden="true" />
                )}
                <span className="chord-preview-text">{seg.text}</span>
              </span>
            ))}
          </div>
          <div className="settings-preview-line">
            {PREVIEW_LINE_2.map((seg, i) => (
              <span key={i} className="chord-preview-seg">
                {seg.chord ? (
                  <button
                    type="button"
                    className="chord-pill chord-pill--interactive"
                    onClick={() => previewChordAudio(seg.chord!, lyricsChords.instrument)}
                    title={`Hear ${seg.chord} on ${lyricsChords.instrument}`}
                  >
                    {seg.chord}
                  </button>
                ) : (
                  <span className="chord-spacer" aria-hidden="true" />
                )}
                <span className="chord-preview-text">{seg.text}</span>
              </span>
            ))}
          </div>
        </div>

        {/* Chord learning preference controls */}
        <div className="settings-rows">
          <div className="settings-row">
            <div className="settings-row-copy">
              <div className="settings-row-label">Default Instrument</div>
              <div className="settings-row-hint">
                Fingering diagram and chord audition voice shown when clicking a chord
              </div>
            </div>
            <div className="pill-tabs" role="radiogroup" aria-label="Default chord instrument">
              {INSTRUMENTS.map((inst) => (
                <button
                  key={inst.id}
                  type="button"
                  role="radio"
                  aria-checked={lyricsChords.instrument === inst.id}
                  className={`pill-tab ${lyricsChords.instrument === inst.id ? "pill-tab--active" : ""}`}
                  onClick={() => update({ instrument: inst.id })}
                >
                  {inst.label}
                </button>
              ))}
            </div>
          </div>

          <div className="settings-row">
            <div className="settings-row-copy">
              <div className="settings-row-label">Capo &amp; Pitch Display</div>
              <div className="settings-row-hint">
                {PITCH_MODES.find((p) => p.id === lyricsChords.pitchMode)?.detail}
              </div>
            </div>
            <div className="pill-tabs" role="radiogroup" aria-label="Capo and pitch display">
              {PITCH_MODES.map((pm) => (
                <button
                  key={pm.id}
                  type="button"
                  role="radio"
                  aria-checked={lyricsChords.pitchMode === pm.id}
                  className={`pill-tab ${lyricsChords.pitchMode === pm.id ? "pill-tab--active" : ""}`}
                  onClick={() => update({ pitchMode: pm.id })}
                >
                  {pm.label}
                </button>
              ))}
            </div>
          </div>

          <div className="settings-row">
            <div className="settings-row-copy">
              <div className="settings-row-label">Lyrics Alignment Mode</div>
              <div className="settings-row-hint">
                Fuse verified chords onto live-scrolling synced lyrics, or always open the full unabridged chord sheet
              </div>
            </div>
            <div className="pill-tabs" role="radiogroup" aria-label="Lyrics chord layout">
              {VIEW_MODES.map((vm) => (
                <button
                  key={vm.id}
                  type="button"
                  role="radio"
                  aria-checked={lyricsChords.viewPreference === vm.id}
                  className={`pill-tab ${lyricsChords.viewPreference === vm.id ? "pill-tab--active" : ""}`}
                  onClick={() => update({ viewPreference: vm.id })}
                >
                  {vm.label}
                </button>
              ))}
            </div>
          </div>

          <div className="settings-row">
            <div className="settings-row-copy">
              <div className="settings-row-label">
                <Music size={14} className="accent-icon" aria-hidden="true" />
                <span>Show Song Chords Bar</span>
              </div>
              <div className="settings-row-hint">
                Pin a compact strip of every chord used in the track above lyrics
              </div>
            </div>
            <CadenceSwitch
              size="sm"
              checked={lyricsChords.showChordBar}
              onChange={(next) => update({ showChordBar: next })}
              ariaLabel="Show Song Chords Bar"
            />
          </div>

          <div className="settings-row">
            <div className="settings-row-copy">
              <div className="settings-row-label">
                <Eye size={14} className="accent-icon" aria-hidden="true" />
                <span>Look-Ahead Sharpness in Fullscreen</span>
              </div>
              <div className="settings-row-hint">
                Keep the next two lyric lines unblurred during Chord Mode
              </div>
            </div>
            <CadenceSwitch
              size="sm"
              checked={lyricsChords.lookaheadClarity}
              onChange={(next) => update({ lookaheadClarity: next })}
              ariaLabel="Look-Ahead Sharpness in Fullscreen"
            />
          </div>
        </div>
      </section>

      {/* Secondary Section: Playback & Quick Links */}
      <section className="glass-raised settings-section" aria-labelledby="settings-general-heading">
        <h2 id="settings-general-heading" className="settings-section-title">
          Playback &amp; System
        </h2>

        <div className="settings-rows">
          <div className="settings-row">
            <div className="settings-row-copy">
              <div className="settings-row-label">
                <Radio size={14} className="accent-icon" aria-hidden="true" />
                <span>Auto-Radio Up Next</span>
              </div>
              <div className="settings-row-hint">
                Automatically queue related tracks when your queue reaches the end
              </div>
            </div>
            <CadenceSwitch
              size="sm"
              checked={autoRadio}
              onChange={onToggleAutoRadio}
              ariaLabel="Auto-Radio Up Next"
            />
          </div>

          <div className="settings-row">
            <div className="settings-row-copy">
              <div className="settings-row-label">
                <Gauge size={14} className="accent-icon" aria-hidden="true" />
                <span>Render Efficiency</span>
              </div>
              <div className="settings-row-hint">
                Balance WebGL2 backdrop frame rate and GPU memory
              </div>
            </div>
            <div className="pill-tabs" role="radiogroup" aria-label="Render efficiency">
              {PERF_MODES.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  role="radio"
                  aria-checked={performanceMode === m.id}
                  className={`pill-tab ${performanceMode === m.id ? "pill-tab--active" : ""}`}
                  onClick={() => onChangePerformanceMode(m.id)}
                >
                  {m.label}
                </button>
              ))}
            </div>
          </div>

          <div className="settings-mem-bar" aria-live="polite">
            <div className="settings-mem-head">
              <div className="settings-row-copy">
                <div className="settings-row-label">
                  <Cpu size={14} className="accent-icon" aria-hidden="true" />
                  <span>Memory Footprint</span>
                </div>
                <div className="settings-row-hint">
                  {memStats
                    ? `Rust ${memStats.rustMb.toFixed(1)} MB · WebView2 ${memStats.webviewMb.toFixed(1)} MB · ${memStats.processCount} processes`
                    : "Reading Task Manager private working set…"}
                </div>
              </div>
              <div className="settings-mem-actions">
                {memStats && (
                  <span
                    className={`settings-mem-total mono-num ${memStats.totalPrivateWsMb <= 100 ? "settings-mem-total--ok" : ""}`}
                    title="Total Private Working Set matching Windows Task Manager"
                  >
                    {memStats.totalPrivateWsMb.toFixed(1)} MB
                  </span>
                )}
                <button
                  type="button"
                  className="pill-btn pill-btn--sm"
                  disabled={trimming}
                  onClick={() => void handleTrimNow()}
                >
                  <RefreshCw size={13} className={trimming ? "spin-icon" : ""} />
                  <span>{trimming ? "Trimming…" : "Trim RAM"}</span>
                </button>
              </div>
            </div>
          </div>

          <div className="settings-links-row">
            <button type="button" className="pill-btn" onClick={() => onNavigate("themes")}>
              <Palette size={14} />
              <span>Appearance &amp; Shaders</span>
            </button>
            <button type="button" className="pill-btn" onClick={() => onNavigate("equalizer")}>
              <Sliders size={14} />
              <span>Equalizer &amp; DSP</span>
            </button>
            <button type="button" className="pill-btn" onClick={() => onNavigate("accounts")}>
              <Link2 size={14} />
              <span>Sources &amp; Accounts</span>
            </button>
          </div>
        </div>
      </section>
    </div>
  );
});
