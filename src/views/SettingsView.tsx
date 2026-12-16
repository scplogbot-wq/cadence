import { memo, useCallback, useEffect, useRef, useState } from "react";
import { Cpu, Eye, Gauge, Guitar, Link2, Lock, LogOut, Music, Palette, Radio, RefreshCw, ShieldCheck, Sliders, Sparkles } from "lucide-react";
import {
  AccountStatus, AppearanceConfig, ChordInstrument, ChordPitchMode, ChordViewPreference,
  describeAccountSyncState, formatLastSynced, getMemoryStats, LyricsChordConfig, PerformanceMode, RuntimeMemoryStats,
} from "../api/bridge";
import type { NavSection } from "../components/SidebarRail";
import { CadenceSwitch } from "../components/CadenceControls";
import { previewChordAudio } from "../chords/theory";
import { PLUGINS_ENABLED } from "../plugins/types";

interface SettingsViewProps {
  lyricsChords: LyricsChordConfig; autoRadio: boolean; performanceMode: AppearanceConfig["performanceMode"];
  onChangeLyricsChords: (next: LyricsChordConfig) => void; onToggleAutoRadio: () => void;
  onChangePerformanceMode: (mode: PerformanceMode) => void; onTrimMemoryNow: () => Promise<void>;
  onNavigate: (section: NavSection) => void; accountStatus: AccountStatus; accountSyncing: boolean;
  onOpenAccount: (tab?: "signin" | "register") => void; onSyncAccountNow: () => Promise<void>; onSignOutAccount: () => Promise<void>;
}

const INSTRUMENTS: Array<{ id: ChordInstrument; label: string }> = [{ id: "guitar", label: "Guitar" }, { id: "piano", label: "Piano" }, { id: "ukulele", label: "Ukulele" }];
const PITCH_MODES: Array<{ id: ChordPitchMode; label: string; detail: string }> = [
  { id: "capo", label: "Capo Shapes", detail: "Easier open chords when a song uses a capo" },
  { id: "concert", label: "Concert Pitch", detail: "Exact sounding key (best for piano or no capo)" },
];
const VIEW_MODES: Array<{ id: ChordViewPreference; label: string }> = [{ id: "auto", label: "Sync with Live Lyrics" }, { id: "sheet", label: "Full Chord Sheet" }];
const PERF_MODES: Array<{ id: PerformanceMode; label: string }> = [{ id: "eco", label: "Eco" }, { id: "balanced", label: "Balanced" }, { id: "ultra", label: "Ultra" }];
const PREVIEW_LINES: Array<Array<{ chord?: string; text: string }>> = [
  [{ chord: "G", text: "Joy to the world, the " }, { chord: "D", text: "Lord is " }, { chord: "G", text: "come!" }],
  [{ text: "Let " }, { chord: "C", text: "earth " }, { chord: "D", text: "receive her " }, { chord: "G", text: "King;" }],
];

function RadioPills<T extends string>({ value, options, ariaLabel, onChange }: {
  value: T; options: ReadonlyArray<{ id: T; label: string }>; ariaLabel: string; onChange: (v: T) => void;
}) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const onKey = (e: React.KeyboardEvent, idx: number) => {
    let next = -1;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") next = (idx + 1) % options.length;
    else if (e.key === "ArrowLeft" || e.key === "ArrowUp") next = (idx - 1 + options.length) % options.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = options.length - 1;
    if (next >= 0) {
      e.preventDefault();
      onChange(options[next].id);
      refs.current[next]?.focus();
    }
  };
  return (
    <div className="pill-tabs" role="radiogroup" aria-label={ariaLabel}>
      {options.map((o, idx) => {
        const checked = value === o.id;
        return (
          <button key={o.id} ref={(el) => { refs.current[idx] = el; }} type="button" role="radio"
            aria-checked={checked} tabIndex={checked ? 0 : -1}
            className={`pill-tab ${checked ? "pill-tab--active" : ""}`}
            onClick={() => onChange(o.id)} onKeyDown={(e) => onKey(e, idx)}>{o.label}</button>
        );
      })}
    </div>
  );
}

export const SettingsView = memo(function SettingsView({
  lyricsChords, autoRadio, performanceMode, onChangeLyricsChords, onToggleAutoRadio,
  onChangePerformanceMode, onTrimMemoryNow, onNavigate, accountStatus, accountSyncing,
  onOpenAccount, onSyncAccountNow, onSignOutAccount,
}: SettingsViewProps) {
  const [memStats, setMemStats] = useState<RuntimeMemoryStats | null>(null);
  const [trimming, setTrimming] = useState(false);
  const syncMeta = describeAccountSyncState(accountStatus);

  const refreshStats = useCallback(async () => { const n = await getMemoryStats(); if (n) setMemStats(n); }, []);

  useEffect(() => {
    let active = true, id: number | null = null;
    const poll = () => { if (!document.hidden) void getMemoryStats().then((n) => { if (active && n) setMemStats(n); }); };
    const start = () => { if (id === null) { poll(); id = window.setInterval(poll, 4000); } };
    const stop = () => { if (id !== null) { window.clearInterval(id); id = null; } };
    const onVis = () => (document.hidden ? stop() : start());
    if (!document.hidden) start();
    document.addEventListener("visibilitychange", onVis);
    return () => { active = false; stop(); document.removeEventListener("visibilitychange", onVis); };
  }, []);

  const update = (patch: Partial<LyricsChordConfig>) => onChangeLyricsChords({ ...lyricsChords, ...patch });
  const safeInstrument: ChordInstrument = lyricsChords.instrument === "piano" || lyricsChords.instrument === "ukulele"
    ? lyricsChords.instrument : "guitar";
  const instrumentLabel = `${safeInstrument[0].toUpperCase()}${safeInstrument.slice(1)}`;

  return (
    <div className="settings-page">
      <div className="view-header">
        <div className="view-header__copy">
          <h1 className="view-title">Settings</h1>
          <p className="view-subtitle">Account sync, chord overlays, and render performance</p>
        </div>
      </div>

      <section className="glass-raised settings-section settings-account-card" aria-labelledby="settings-account-heading">
        <div className="settings-hero-row">
          <div className="settings-hero-copy">
            <div className="settings-title-line">
              <ShieldCheck size={17} className="accent-icon" aria-hidden="true" />
              <h2 id="settings-account-heading" className="settings-section-title">{accountStatus.signedIn ? `@${accountStatus.username}` : "Cadence Account"}</h2>
              <span className={`account-status-pill account-status-pill--${syncMeta.tone}`}>
                <span className={`account-status-dot account-status-dot--${syncMeta.tone} ${accountSyncing ? "account-status-dot--pulse" : ""}`} aria-hidden="true" />
                {accountSyncing ? "Syncing…" : syncMeta.label}
              </span>
            </div>
            <p className="settings-section-desc">
              {accountStatus.signedIn ? (
                <>Encrypted with {accountStatus.encryptionLabel} · Rev {accountStatus.revision} · {formatLastSynced(accountStatus.lastSyncedAt)}
                  {accountStatus.needsCloudLink ? " · Confirm password in Manage Account to enable cross-device sync."
                    : accountStatus.syncServerUrl ? (accountStatus.syncMode === "custom" ? " · Syncing via custom server." : " · Syncing via Cadence Cloud.")
                    : " · Stored encrypted on this device."}</>
              ) : <>Guest Mode is active offline. Sign in with a username and password to sync {PLUGINS_ENABLED ? "favorites, playlists, themes, EQ, and plugins" : "favorites, playlists, themes, and EQ"} with {accountStatus.encryptionLabel}.</>}
            </p>
          </div>
        </div>
        <div className="settings-account-actions">
          {!accountStatus.signedIn ? (
            <>
              <button type="button" className="pill-btn pill-btn--accent" onClick={() => onOpenAccount("signin")}><Lock size={14} /><span>Sign In</span></button>
              <button type="button" className="pill-btn" onClick={() => onOpenAccount("register")}><span>Create Account</span></button>
            </>
          ) : (
            <>
              {accountStatus.syncServerUrl && !accountStatus.needsCloudLink && (
                <button type="button" className="pill-btn pill-btn--accent" onClick={() => void onSyncAccountNow()} disabled={accountSyncing}>
                  <RefreshCw size={14} className={accountSyncing ? "spin-icon" : ""} /><span>{accountSyncing ? "Syncing…" : "Sync Now"}</span>
                </button>
              )}
              <button type="button" className="pill-btn" onClick={() => onNavigate("profile")}><Sparkles size={14} aria-hidden="true" /><span>Customize Profile</span></button>
              <button type="button" className="pill-btn" onClick={() => onOpenAccount("signin")}><Lock size={14} /><span>Manage Account</span></button>
              <button type="button" className="pill-btn" onClick={() => void onSignOutAccount()} disabled={accountSyncing}><LogOut size={14} /><span>Sign Out to Guest</span></button>
            </>
          )}
        </div>
      </section>

      <section className="glass-raised settings-section" aria-labelledby="settings-chords-heading">
        <div className="settings-hero-row">
          <div className="settings-hero-copy">
            <div className="settings-title-line">
              <Guitar size={17} className="accent-icon" aria-hidden="true" />
              <h2 id="settings-chords-heading" className="settings-section-title">Chord Mode in Lyrics</h2>
            </div>
            <p className="settings-section-desc">Overlay chords above song lyrics in Fullscreen Stage and Up Next. Click any chord to inspect fingerings and hear it played.</p>
          </div>
          <CadenceSwitch size="md" checked={lyricsChords.enabled} onChange={(enabled) => update({ enabled })} ariaLabel="Enable Chord Mode in Lyrics" />
        </div>

        <div className={`settings-chord-preview ${lyricsChords.enabled ? "" : "settings-chord-preview--dim"}`} aria-label="Live preview of chord badges over lyrics">
          <div className="settings-preview-meta">
            <span className="chord-section-tag">[Verse 1]</span>
            <span className="settings-preview-hint">
              {lyricsChords.enabled ? `Active · ${instrumentLabel} · Click a chord to audition` : "Off · Zero chord requests while disabled"}
            </span>
          </div>
          {PREVIEW_LINES.map((line, li) => (
            <div key={li} className="settings-preview-line">
              {line.map((seg, i) => (
                <span key={i} className="chord-preview-seg">
                  {seg.chord ? (
                    <button type="button" className="chord-pill chord-pill--interactive" disabled={!lyricsChords.enabled}
                      onClick={() => previewChordAudio(seg.chord!, safeInstrument)}
                      title={lyricsChords.enabled ? `Hear ${seg.chord} on ${safeInstrument}` : "Enable Chord Mode to audition chords"}>{seg.chord}</button>
                  ) : <span className="chord-spacer" aria-hidden="true" />}
                  <span className="chord-preview-text">{seg.text}</span>
                </span>
              ))}
            </div>
          ))}
        </div>

        <div className="settings-rows">
          <div className="settings-row">
            <div className="settings-row-copy">
              <div className="settings-row-label">Default Instrument</div>
              <div className="settings-row-hint">Fingering diagram and chord audition voice shown when clicking a chord</div>
            </div>
            <RadioPills value={safeInstrument} options={INSTRUMENTS} ariaLabel="Default chord instrument" onChange={(instrument) => update({ instrument })} />
          </div>
          <div className="settings-row">
            <div className="settings-row-copy">
              <div className="settings-row-label">Capo &amp; Pitch Display</div>
              <div className="settings-row-hint">{PITCH_MODES.find((p) => p.id === lyricsChords.pitchMode)?.detail}</div>
            </div>
            <RadioPills value={lyricsChords.pitchMode} options={PITCH_MODES} ariaLabel="Capo and pitch display" onChange={(pitchMode) => update({ pitchMode })} />
          </div>
          <div className="settings-row">
            <div className="settings-row-copy">
              <div className="settings-row-label">Lyrics Alignment Mode</div>
              <div className="settings-row-hint">Fuse verified chords onto live-scrolling synced lyrics, or always open the full unabridged chord sheet</div>
            </div>
            <RadioPills value={lyricsChords.viewPreference} options={VIEW_MODES} ariaLabel="Lyrics chord layout" onChange={(viewPreference) => update({ viewPreference })} />
          </div>
          <div className="settings-row">
            <div className="settings-row-copy">
              <div className="settings-row-label"><Music size={14} className="accent-icon" aria-hidden="true" /><span>Show Song Chords Bar</span></div>
              <div className="settings-row-hint">Pin a compact strip of every chord used in the track above lyrics</div>
            </div>
            <CadenceSwitch size="sm" checked={lyricsChords.showChordBar} onChange={(showChordBar) => update({ showChordBar })} ariaLabel="Show Song Chords Bar" />
          </div>
          <div className="settings-row">
            <div className="settings-row-copy">
              <div className="settings-row-label"><Eye size={14} className="accent-icon" aria-hidden="true" /><span>Look-Ahead Sharpness in Fullscreen</span></div>
              <div className="settings-row-hint">Keep the next two lyric lines unblurred during Chord Mode</div>
            </div>
            <CadenceSwitch size="sm" checked={lyricsChords.lookaheadClarity} onChange={(lookaheadClarity) => update({ lookaheadClarity })} ariaLabel="Look-Ahead Sharpness in Fullscreen" />
          </div>
        </div>
      </section>

      <section className="glass-raised settings-section" aria-labelledby="settings-general-heading">
        <h2 id="settings-general-heading" className="settings-section-title">Playback &amp; System</h2>
        <div className="settings-rows">
          <div className="settings-row">
            <div className="settings-row-copy">
              <div className="settings-row-label"><Radio size={14} className="accent-icon" aria-hidden="true" /><span>Auto-Radio Up Next</span></div>
              <div className="settings-row-hint">Automatically queue related tracks when your queue reaches the end</div>
            </div>
            <CadenceSwitch size="sm" checked={autoRadio} onChange={onToggleAutoRadio} ariaLabel="Auto-Radio Up Next" />
          </div>
          <div className="settings-row">
            <div className="settings-row-copy">
              <div className="settings-row-label"><Gauge size={14} className="accent-icon" aria-hidden="true" /><span>Render Efficiency</span></div>
              <div className="settings-row-hint">Balance WebGL2 backdrop frame rate and GPU memory</div>
            </div>
            <RadioPills value={performanceMode} options={PERF_MODES} ariaLabel="Render efficiency" onChange={onChangePerformanceMode} />
          </div>
          <div className="settings-mem-bar">
            <div className="settings-mem-head">
              <div className="settings-row-copy">
                <div className="settings-row-label"><Cpu size={14} className="accent-icon" aria-hidden="true" /><span>Memory Footprint</span></div>
                <div className="settings-row-hint">
                  {memStats ? `Rust ${memStats.rustMb.toFixed(1)} MB · WebView2 ${memStats.webviewMb.toFixed(1)} MB · ${memStats.processCount} processes` : "Reading Task Manager private working set…"}
                </div>
              </div>
              <div className="settings-mem-actions">
                {memStats && <span className={`settings-mem-total mono-num ${memStats.totalPrivateWsMb <= 100 ? "settings-mem-total--ok" : ""}`} title="Total Private Working Set matching Windows Task Manager">{memStats.totalPrivateWsMb.toFixed(1)} MB</span>}
                <button type="button" className="pill-btn pill-btn--sm" disabled={trimming}
                  onClick={async () => {
                    setTrimming(true);
                    try { await onTrimMemoryNow(); await refreshStats(); }
                    catch (err) { console.error("Trim RAM failed:", err); }
                    finally { setTrimming(false); }
                  }}>
                  <RefreshCw size={13} className={trimming ? "spin-icon" : ""} /><span>{trimming ? "Trimming…" : "Trim RAM"}</span>
                </button>
              </div>
            </div>
          </div>
          <div className="settings-links-row">
            <button type="button" className="pill-btn" onClick={() => onNavigate("themes")}><Palette size={14} aria-hidden="true" /><span>Themes &amp; Shaders</span></button>
            <button type="button" className="pill-btn" onClick={() => onNavigate("equalizer")}><Sliders size={14} aria-hidden="true" /><span>Equalizer</span></button>
            <button type="button" className="pill-btn" onClick={() => onNavigate("accounts")}><Link2 size={14} aria-hidden="true" /><span>Sources &amp; Links</span></button>
          </div>
        </div>
      </section>
    </div>
  );
});
