import { memo, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle, CheckCircle2, Cloud, CloudOff, Download, FolderOpen, Gamepad2, Globe,
  HardDrive, Palette, Play, Power, Puzzle, RefreshCw, ShieldCheck, Sliders, Trash2, Upload, X,
} from "lucide-react";
import type { Track } from "../api/bridge";
import { CadenceSwitch } from "../components/CadenceControls";
import { renderPluginAppIcon } from "../plugins/icons";
import { DEFAULT_MARKETPLACE_CATALOG_URL, pluginHost, PluginHostSnapshot } from "../plugins/PluginHost";
import { sanitizeExternalUrl, sanitizeSingleLine } from "../utils/sanitize";
import { InstalledPluginRecord, OfficialCatalogEntry, PERMISSION_DESCRIPTIONS, PluginManifest } from "../plugins/types";

interface PluginsViewProps {
  snapshot: PluginHostSnapshot;
  onInstallOfficial: (pluginId: string, approvedPermissions: string[]) => Promise<void>;
  onInstallPackageBytes: (bytes: Uint8Array, approvedPermissions: string[]) => Promise<void>;
  onInstallFromFolder: (folderPath: string, approvedPermissions: string[]) => Promise<void>;
  onUninstall: (pluginId: string) => Promise<void>;
  onSetEnabled: (pluginId: string, enabled: boolean) => Promise<void>;
  onUpdateSettings: (pluginId: string, settings: Record<string, unknown>) => Promise<void>;
  onSetCatalogUrl: (url: string) => Promise<void>;
  onRefreshCatalog: () => Promise<void>;
  onScanLocalLibrary: () => Promise<Track[]>;
  onPlayLocalTracks: (tracks: Track[], startIdx?: number) => void;
  onLaunchApp: (pluginId: string, appId: string) => void;
}

type PendingConsent =
  | { kind: "official"; manifest: PluginManifest }
  | { kind: "package"; manifest: PluginManifest; fileName: string; bytes: Uint8Array }
  | { kind: "folder"; manifest: PluginManifest; folderPath: string };

const CATEGORIES = [
  { id: "all", label: "All Official" }, { id: "apps", label: "Games & Apps" },
  { id: "providers", label: "Providers & Local" }, { id: "audio", label: "Audio & EQ" },
  { id: "visuals", label: "Themes & Shaders" },
] as const;

const catIcon = (cat: string, appIcon?: string) =>
  appIcon ? renderPluginAppIcon(appIcon, 15) : cat === "apps" ? <Gamepad2 size={15} />
    : cat === "audio" ? <Sliders size={15} /> : cat === "visuals" ? <Palette size={15} />
    : cat === "providers" ? <HardDrive size={15} /> : <Puzzle size={15} />;

const fmtBytes = (b?: number) => (!b || b <= 0 ? "" : b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1048576).toFixed(2)} MB`);

export const PluginsView = memo(function PluginsView({
  snapshot, onInstallOfficial, onInstallPackageBytes, onInstallFromFolder, onUninstall,
  onSetEnabled, onUpdateSettings, onSetCatalogUrl, onRefreshCatalog, onScanLocalLibrary, onPlayLocalTracks, onLaunchApp,
}: PluginsViewProps) {
  const [tab, setTab] = useState<"catalog" | "installed" | "import">("catalog");
  const [category, setCategory] = useState("all");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [consent, setConsent] = useState<PendingConsent | null>(null);
  const [devFolder, setDevFolder] = useState("");
  const [catalogUrlDraft, setCatalogUrlDraft] = useState(snapshot.catalogUrl);
  const [localTracks, setLocalTracks] = useState<Track[]>([]);
  const [scanningLocal, setScanningLocal] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, Record<string, unknown>>>({});
  const fileRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => { setCatalogUrlDraft(snapshot.catalogUrl); }, [snapshot.catalogUrl]);

  useEffect(() => {
    if (!consent) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setConsent(null); }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [consent]);

  const installedById = useMemo(() => new Map(snapshot.installed.map((r) => [r.manifest.id, r])), [snapshot.installed]);
  const filteredCatalog = useMemo(() => (category === "all" ? snapshot.catalog : snapshot.catalog.filter((c) => c.manifest.category === category)), [snapshot.catalog, category]);
  const buildMergedSettings = (r: InstalledPluginRecord, overrides?: Record<string, unknown>) => {
    const base: Record<string, unknown> = {};
    for (const f of r.manifest.settingsSchema) base[f.key] = f.default;
    return { ...base, ...r.settings, ...(overrides ?? {}) };
  };
  const getDraft = (r: InstalledPluginRecord) => drafts[r.manifest.id] ?? buildMergedSettings(r);
  const setDraftField = (r: InstalledPluginRecord, key: string, val: unknown) =>
    setDrafts((p) => ({ ...p, [r.manifest.id]: { ...(p[r.manifest.id] ?? buildMergedSettings(r)), [key]: val } }));
  const clearDraft = (id: string) => setDrafts((p) => {
    if (!(id in p)) return p;
    const next = { ...p };
    delete next[id];
    return next;
  });

  const run = async (id: string, fn: () => Promise<void>, okMsg?: string) => {
    setBusyId(id); setError(null); setNotice(null);
    try { await fn(); if (okMsg) setNotice(okMsg); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusyId(null); }
  };

  const requestOfficial = (entry: OfficialCatalogEntry) => {
    if (entry.manifest.permissions.some((p) => PERMISSION_DESCRIPTIONS[p]?.sensitive)) {
      return setConsent({ kind: "official", manifest: entry.manifest });
    }
    void run(entry.manifest.id, () => onInstallOfficial(entry.manifest.id, entry.manifest.permissions), `Installed ${entry.manifest.name}`);
  };

  const pickFile = async (file: File) => {
    setError(null); setNotice(null);
    const bytes = new Uint8Array(await file.arrayBuffer());
    try { setConsent({ kind: "package", manifest: await pluginHost.inspectPackageBytes(bytes), fileName: file.name, bytes }); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
  };

  const inspectFolder = async () => {
    const clean = sanitizeSingleLine(devFolder, 512);
    if (!clean) return;
    setError(null); setNotice(null);
    try { setConsent({ kind: "folder", manifest: await pluginHost.inspectLocalFolder(clean), folderPath: clean }); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
  };

  const confirmConsent = async () => {
    if (!consent) return;
    const cur = consent; setConsent(null);
    if (cur.kind === "official") await run(cur.manifest.id, () => onInstallOfficial(cur.manifest.id, cur.manifest.permissions), `Installed ${cur.manifest.name}`);
    else if (cur.kind === "package") { await run("import-package", () => onInstallPackageBytes(cur.bytes, cur.manifest.permissions), `Installed package ${cur.manifest.name}`); setTab("installed"); }
    else { await run("import-folder", () => onInstallFromFolder(cur.folderPath, cur.manifest.permissions), `Loaded developer plugin ${cur.manifest.name}`); setDevFolder(""); setTab("installed"); }
  };

  const scanLocal = async () => {
    setScanningLocal(true); setError(null);
    try {
      const found = await onScanLocalLibrary();
      setLocalTracks(found);
      setNotice(found.length ? `Indexed ${found.length} local audio track${found.length === 1 ? "" : "s"} — ready for 10-band EQ.` : "No supported audio files found in the configured folder.");
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setScanningLocal(false); }
  };

  const localLibInstalled = snapshot.installed.some(
    (p) => p.manifest.id === "cadence.local-library" && p.enabled && p.approvedPermissions.includes("local-folders"),
  );

  return (
    <div className="view-stack">
      <div className="view-header">
        <div className="view-header__copy">
          <h1 className="view-title">Plugins</h1>
          <p className="view-subtitle">Extensions, audio packs, visualizers, and in-app tools</p>
        </div>
        <div className="view-header__actions">
          <button type="button" className="pill-btn pill-btn--sm" disabled={busyId === "refresh"} onClick={() => void run("refresh", onRefreshCatalog, "Plugin catalog refreshed")}>
            <RefreshCw size={13} className={busyId === "refresh" ? "spin-icon" : ""} /><span>Refresh</span>
          </button>
          <button type="button" className="pill-btn pill-btn--accent pill-btn--sm" onClick={() => setTab("import")}><Upload size={13} /><span>Install Package</span></button>
        </div>
      </div>

      <div className="toolbar-row">
        <div className="pill-tabs" role="tablist" aria-label="Plugins sections">
          {([["catalog", `Official Catalog (${snapshot.catalog.length})`], ["installed", `Installed (${snapshot.installed.length})`], ["import", "Import & Developer"]] as const).map(([id, label]) => (
            <button key={id} type="button" role="tab" aria-selected={tab === id} className={`pill-tab ${tab === id ? "pill-tab--active" : ""}`} onClick={() => setTab(id)}>{label}</button>
          ))}
        </div>
        <span className={`market-status-pill ${snapshot.catalogSource === "live" ? "market-status-pill--live" : "market-status-pill--offline"}`}
          title={snapshot.catalogSource === "live" ? "SHA-256 verified packages loaded from Cadence Official Marketplace" : snapshot.catalogError || "Offline cache active"}>
          {snapshot.catalogSource === "live" ? <Cloud size={12} aria-hidden="true" /> : <CloudOff size={12} aria-hidden="true" />}
          <span>{snapshot.catalogSource === "live" ? `Live · ${snapshot.catalog.length} verified` : snapshot.catalogSource === "cache" ? "Offline Cache" : "Offline"}</span>
        </span>
      </div>

      {(error || notice) && (
        <div className={`status-banner ${error ? "status-banner--err" : "status-banner--ok"}`} role="status">
          <span className="status-banner__row">
            {error ? <AlertTriangle size={15} className="status-banner__icon" aria-hidden="true" /> : <CheckCircle2 size={15} className="status-banner__icon" aria-hidden="true" />}
            <span className="status-banner__text">{error || notice}</span>
          </span>
          <button type="button" className="icon-circle icon-circle--xs" aria-label="Dismiss message" onClick={() => { setError(null); setNotice(null); }}><X size={13} /></button>
        </div>
      )}

      {tab === "catalog" && (
        <div className="view-stack">
          <div className="preset-pills-row">
            {CATEGORIES.map((c) => (
              <button key={c.id} type="button" className={`pill-btn pill-btn--sm ${category === c.id ? "pill-btn--accent" : ""}`} onClick={() => setCategory(c.id)}>{c.label}</button>
            ))}
          </div>
          {!filteredCatalog.length ? (
            <div className="empty-capsule">
              <CloudOff size={24} className="empty-capsule__icon" aria-hidden="true" />
              <div className="empty-capsule__title">{snapshot.catalog.length ? "No plugins in this category" : "No marketplace packages loaded"}</div>
              <div className="empty-capsule__hint">{snapshot.catalogError || "Press Refresh to sync the official plugin catalog."}</div>
              <button type="button" className="pill-btn pill-btn--accent pill-btn--sm" disabled={busyId === "refresh"} onClick={() => void run("refresh", onRefreshCatalog, "Plugin catalog refreshed")}>
                <RefreshCw size={13} className={busyId === "refresh" ? "spin-icon" : ""} /><span>Retry Sync</span>
              </button>
            </div>
          ) : (
            <div className="plugin-grid">
              {filteredCatalog.map((entry) => {
                const m = entry.manifest, busy = busyId === m.id, app = m.contributions.apps?.[0];
                const installedRec = installedById.get(m.id);
                const canOpenApp = Boolean(app && entry.enabled && installedRec?.approvedPermissions.includes("ui:app"));
                const runtime = app ? "In-App Sandbox" : m.entry ? "Sandboxed Worker" : "Zero-JS Pack";
                const sz = fmtBytes(entry.packageSize), dls = entry.downloads ?? 0;
                return (
                  <article key={m.id} className="glass-raised plugin-card">
                    <div className="plugin-card__body">
                      <div className="plugin-card__head">
                        <span className="plugin-card__title"><span className="accent-icon" aria-hidden="true">{catIcon(m.category, app?.icon)}</span><span>{m.name}</span></span>
                        <span className="provider-pill provider-pill--accent"><ShieldCheck size={11} aria-hidden="true" /><span>Official</span></span>
                      </div>
                      <div className="plugin-card__meta mono-num">v{m.version} · {runtime}{sz ? ` · ${sz}` : ""}{dls > 0 ? ` · ${dls.toLocaleString()} installs` : ""}</div>
                      <p className="plugin-card__desc">{m.description}</p>
                      <div className="plugin-perm-tags">{m.permissions.map((perm) => <span key={perm} className="plugin-perm-tag">{PERMISSION_DESCRIPTIONS[perm]?.label ?? perm}</span>)}</div>
                    </div>
                    <div className="plugin-card__actions">
                      {entry.installed ? (
                        <>
                          {canOpenApp && app && <button type="button" className="pill-btn pill-btn--accent pill-btn--sm" onClick={() => onLaunchApp(m.id, app.id)}><Play size={12} fill="currentColor" /><span>Open {app.title}</span></button>}
                          {entry.updateAvailable && <button type="button" className="pill-btn pill-btn--accent pill-btn--sm" disabled={busy} onClick={() => requestOfficial(entry)}><Download size={12} /><span>{busy ? "Updating…" : `Update v${m.version}`}</span></button>}
                          <button type="button" className="pill-btn pill-btn--sm" onClick={() => setTab("installed")}><CheckCircle2 size={12} /><span>{entry.enabled ? "Installed" : "Disabled"}</span></button>
                        </>
                      ) : (
                        <button type="button" className="pill-btn pill-btn--accent pill-btn--sm" disabled={busy} onClick={() => requestOfficial(entry)}><Download size={12} /><span>{busy ? "Installing…" : "Install"}</span></button>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      )}

      {tab === "installed" && (
        <div className="view-stack">
          {!snapshot.installed.length ? (
            <div className="empty-capsule">
              <Puzzle size={24} className="empty-capsule__icon" aria-hidden="true" />
              <div className="empty-capsule__title">No plugins installed yet</div>
              <div className="empty-capsule__hint">Install verified packages from Official Catalog or import a local .cadence-plugin file.</div>
              <button type="button" className="pill-btn pill-btn--accent pill-btn--sm" onClick={() => setTab("catalog")}>Browse Catalog</button>
            </div>
          ) : snapshot.installed.map((rec) => {
            const m = rec.manifest, draft = getDraft(rec), busy = busyId === m.id;
            return (
              <div key={m.id} className="glass-raised plugin-card">
                <div className="plugin-installed-head">
                  <div className="plugin-installed-copy">
                    <div className="plugin-installed-title-row">
                      <strong className="plugin-installed-name">{m.name}</strong>
                      <span className="mono-num plugin-installed-ver">v{m.version}</span>
                      {m.official && <span className="provider-pill provider-pill--accent">Official</span>}
                      <span className="provider-pill">{rec.source}</span>
                    </div>
                    <p className="plugin-card__desc plugin-card__desc--compact">{m.description}</p>
                    {rec.error && <div className="inline-error-text">Error: {rec.error}</div>}
                  </div>
                  <div className="plugin-card__actions">
                    {rec.enabled && rec.approvedPermissions.includes("ui:app") && (m.contributions.apps || []).map((app) => (
                      <button key={app.id} type="button" className="pill-btn pill-btn--accent pill-btn--sm" onClick={() => onLaunchApp(m.id, app.id)}><Play size={12} fill="currentColor" /><span>Open {app.title}</span></button>
                    ))}
                    <button type="button" className={`pill-btn pill-btn--sm ${rec.enabled ? "pill-btn--accent" : ""}`} disabled={busy}
                      onClick={() => void run(m.id, () => onSetEnabled(m.id, !rec.enabled), `${m.name} ${rec.enabled ? "disabled" : "enabled"}`)}>
                      <Power size={12} /><span>{rec.enabled ? "Enabled" : "Disabled"}</span>
                    </button>
                    <button type="button" className="pill-btn pill-btn--ghost pill-btn--sm" disabled={busy} aria-label={`Uninstall ${m.name}`}
                      onClick={() => void run(m.id, async () => { await onUninstall(m.id); clearDraft(m.id); }, `Uninstalled ${m.name}`)}><Trash2 size={12} /><span>Remove</span></button>
                  </div>
                </div>
                {m.settingsSchema.length > 0 && (
                  <div className="plugin-settings-box">
                    {m.settingsSchema.map((f) => {
                      const val = draft[f.key] ?? f.default;
                      return f.type === "boolean" ? (
                        <div key={f.key} className="plugin-settings-toggle">
                          <div><div className="plugin-settings-label">{f.label}</div>{f.description && <div className="field-hint">{f.description}</div>}</div>
                          <CadenceSwitch size="sm" checked={Boolean(val)} onChange={(v) => setDraftField(rec, f.key, v)} ariaLabel={f.label} />
                        </div>
                      ) : (
                        <label key={f.key} className="field-stack">
                          <span className="plugin-settings-label">{f.label}</span>
                          <input type={f.type === "password" ? "password" : "text"} className="cadence-input" value={String(val ?? "")}
                            placeholder={f.placeholder || ""} spellCheck={false} onChange={(e) => setDraftField(rec, f.key, e.target.value)} />
                          {f.description && <span className="field-hint">{f.description}</span>}
                        </label>
                      );
                    })}
                    <div className="plugin-card__actions">
                      <button type="button" className="pill-btn pill-btn--accent pill-btn--sm" disabled={busy}
                        onClick={() => void run(m.id, async () => { await onUpdateSettings(m.id, buildMergedSettings(rec, draft)); clearDraft(m.id); }, `Saved settings for ${m.name}`)}>Save Settings</button>
                      {m.id === "cadence.local-library" && rec.enabled && rec.approvedPermissions.includes("local-folders") && (
                        <button type="button" className="pill-btn pill-btn--sm" disabled={scanningLocal} onClick={() => void scanLocal()}>
                          <RefreshCw size={12} className={scanningLocal ? "spin-icon" : ""} /><span>{scanningLocal ? "Scanning…" : "Scan Folder"}</span>
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
          {localLibInstalled && localTracks.length > 0 && (
            <div className="glass-raised panel-card panel-card--stack">
              <div className="panel-card__head">
                <strong className="panel-card__title">Local Library ({localTracks.length} tracks)</strong>
                <button type="button" className="pill-btn pill-btn--accent pill-btn--sm" onClick={() => onPlayLocalTracks(localTracks, 0)}><Play size={12} fill="currentColor" /><span>Play All</span></button>
              </div>
              <div className="local-tracks-list">
                {localTracks.slice(0, 100).map((t, idx) => (
                  <button key={t.id} type="button" className="local-track-btn" onClick={() => onPlayLocalTracks(localTracks, idx)}>
                    <span className="local-track-btn__meta"><strong>{t.title}</strong> · <span className="local-track-btn__artist">{t.artist}</span></span>
                    <span className="mono-num local-track-btn__tag">{t.platform || "LOCAL"}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {tab === "import" && (
        <div className="plugin-import-grid">
          <div className="glass-raised panel-card panel-card--stack">
            <div className="panel-card__title-line"><Upload size={15} className="accent-icon" aria-hidden="true" /><span className="panel-card__title">Install Package or Manifest</span></div>
            <p className="panel-card__hint">Import a zipped <code>.cadence-plugin</code> archive or a standalone <code>.json</code> theme, shader, or EQ pack.</p>
            <input ref={fileRef} type="file" accept=".cadence-plugin,.zip,.json" className="visually-hidden"
              onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void pickFile(f); }} />
            <div className="panel-card__footer">
              <button type="button" className="pill-btn pill-btn--accent pill-btn--sm" disabled={busyId === "import-package"} onClick={() => fileRef.current?.click()}>
                <Upload size={13} /><span>Choose Package…</span>
              </button>
            </div>
          </div>

          <div className="glass-raised panel-card panel-card--stack">
            <div className="panel-card__title-line"><FolderOpen size={15} className="accent-icon" aria-hidden="true" /><span className="panel-card__title">Load Developer Folder</span></div>
            <p className="panel-card__hint">Point to a local directory containing <code>cadence-plugin.json</code> to test your plugin live.</p>
            <input type="text" className="cadence-input" value={devFolder} onChange={(e) => setDevFolder(e.target.value)}
              placeholder={String.raw`C:\Projects\my-cadence-plugin`} spellCheck={false} aria-label="Developer plugin folder path" />
            <div className="panel-card__footer">
              <button type="button" className="pill-btn pill-btn--sm" disabled={!devFolder.trim() || busyId === "import-folder"} onClick={() => void inspectFolder()}>
                <FolderOpen size={13} /><span>Load Folder</span>
              </button>
            </div>
          </div>

          <div className="glass-raised panel-card panel-card--stack">
            <div className="panel-card__title-line"><Globe size={15} className="accent-icon" aria-hidden="true" /><span className="panel-card__title">Catalog Endpoint</span></div>
            <p className="panel-card__hint">Leave empty to use the official marketplace, or enter a custom HTTPS catalog URL.</p>
            <input type="url" className="cadence-input" value={catalogUrlDraft} onChange={(e) => setCatalogUrlDraft(e.target.value)}
              placeholder={DEFAULT_MARKETPLACE_CATALOG_URL} spellCheck={false} aria-label="Marketplace catalog URL" />
            <div className="panel-card__footer">
              <button type="button" className="pill-btn pill-btn--sm" disabled={busyId === "catalog-url"} onClick={() => {
                const t = catalogUrlDraft.trim();
                if (t && !sanitizeExternalUrl(t, { allowHttp: false })) return setError("Custom marketplace catalog URL must be a valid https:// URL.");
                void run("catalog-url", () => onSetCatalogUrl(t), t ? "Custom marketplace catalog URL saved" : "Using Cadence Official Marketplace");
              }}>Save Endpoint</button>
              {catalogUrlDraft.trim() && (
                <button type="button" className="pill-btn pill-btn--ghost pill-btn--sm" disabled={busyId === "catalog-url"}
                  onClick={() => { setCatalogUrlDraft(""); void run("catalog-url", () => onSetCatalogUrl(""), "Reset to Cadence Official Marketplace"); }}>Reset</button>
              )}
            </div>
          </div>
        </div>
      )}

      {consent && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="plugin-consent-title" onClick={() => setConsent(null)}>
          <div className="glass-panel glass-panel--solid modal-dialog account-modal" onClick={(e) => e.stopPropagation()}>
            <header className="account-modal__header">
              <div className="account-modal__title-group">
                <span className="account-modal__icon" aria-hidden="true"><ShieldCheck size={18} /></span>
                <div>
                  <h2 id="plugin-consent-title" className="account-modal__title">Approve Permissions</h2>
                  <p className="account-modal__subtitle">{`${consent.manifest.name} v${consent.manifest.version}`}</p>
                </div>
              </div>
              <button type="button" className="icon-circle icon-circle--sm" aria-label="Cancel plugin install" onClick={() => setConsent(null)}><X size={15} /></button>
            </header>
            <div className="account-modal__body">
              <p className="panel-card__hint">Plugins run in an isolated sandbox without access to your account keys or arbitrary files.</p>
              <div className="plugin-perm-list">
                {!consent.manifest.permissions.length ? (
                  <div className="plugin-perm-card">
                    <div className="plugin-perm-card__label">No elevated permissions requested</div>
                    <div className="plugin-perm-card__detail">This plugin does not request network, storage, or playback control capabilities.</div>
                  </div>
                ) : consent.manifest.permissions.map((perm) => {
                  const info = PERMISSION_DESCRIPTIONS[perm];
                  return (
                    <div key={perm} className={`plugin-perm-card ${info?.sensitive ? "plugin-perm-card--sensitive" : ""}`}>
                      <div className="plugin-perm-card__label">{info?.label ?? perm}</div>
                      <div className="plugin-perm-card__detail">{info?.detail ?? "Capability requested by plugin manifest."}</div>
                    </div>
                  );
                })}
              </div>
              <div className="modal-footer-actions">
                <button type="button" className="pill-btn" onClick={() => setConsent(null)}>Cancel</button>
                <button type="button" className="pill-btn pill-btn--accent" onClick={() => void confirmConsent()}>Approve &amp; Install</button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
});
