import { memo, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle, CheckCircle2, Cloud, CloudOff, Download, FolderOpen, Gamepad2, Globe,
  HardDrive, Layers, Paintbrush, Play, Power, Puzzle, RefreshCw, RotateCcw, Search,
  ShieldAlert, ShieldCheck, Sliders, Sparkles, Trash2, Upload, X,
} from "lucide-react";
import type { Track } from "../api/bridge";
import { CadenceSegmentedTabs, CadenceSwitch } from "../components/CadenceControls";
import { PluginDetailSheet } from "../components/PluginDetailSheet";
import { useConfirmAction } from "../hooks/useConfirmAction";
import { useDialogFocus } from "../hooks/useDialogFocus";
import { renderPluginAppIcon } from "../plugins/icons";
import { DEFAULT_MARKETPLACE_CATALOG_URL, pluginHost, type PluginHostSnapshot } from "../plugins/PluginHost";
import {
  type InstalledPluginRecord,
  type OfficialCatalogEntry,
  PERMISSION_DESCRIPTIONS,
  type PluginManifest,
} from "../plugins/types";
import { sanitizeExternalUrl, sanitizeSingleLine } from "../utils/sanitize";

interface PluginsViewProps {
  snapshot: PluginHostSnapshot;
  onPlayLocalTracks: (tracks: Track[], startIdx?: number) => void;
  onLaunchApp: (pluginId: string, appId: string) => void;
  onToggleSafeMode: () => void;
  onResetUserUiOverrides: () => void;
}

type PendingImport =
  | { kind: "package"; manifest: PluginManifest; fileName: string; bytes: Uint8Array }
  | { kind: "folder"; manifest: PluginManifest; folderPath: string };

const CATEGORIES = [
  { id: "all", label: "All" },
  { id: "ui", label: "UI & Skins" },
  { id: "apps", label: "Games & Apps" },
  { id: "audio", label: "Audio & EQ" },
  { id: "providers", label: "Providers & Local" },
  { id: "visuals", label: "Shaders" },
] as const;

const catIcon = (cat: string, appIcon?: string) =>
  appIcon ? renderPluginAppIcon(appIcon, 15)
    : cat === "ui" ? <Paintbrush size={15} />
    : cat === "apps" ? <Gamepad2 size={15} />
    : cat === "audio" ? <Sliders size={15} />
    : cat === "visuals" ? <Sparkles size={15} />
    : cat === "providers" ? <HardDrive size={15} />
    : <Puzzle size={15} />;

const fmtBytes = (b?: number) =>
  !b || b <= 0 ? "" : b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1048576).toFixed(2)} MB`;

export const PluginsView = memo(function PluginsView({
  snapshot, onPlayLocalTracks, onLaunchApp, onToggleSafeMode, onResetUserUiOverrides,
}: PluginsViewProps) {
  const [tab, setTab] = useState<"catalog" | "installed" | "import">("catalog");
  const [category, setCategory] = useState("all");
  const [query, setQuery] = useState("");
  const [spotlightIdx, setSpotlightIdx] = useState(0);
  const [detailPluginId, setDetailPluginId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pendingImport, setPendingImport] = useState<PendingImport | null>(null);
  const [importPerms, setImportPerms] = useState<string[]>([]);
  const [devFolder, setDevFolder] = useState("");
  const [dropActive, setDropActive] = useState(false);
  const [catalogUrlDraft, setCatalogUrlDraft] = useState(snapshot.catalogUrl);
  const [localTracks, setLocalTracks] = useState<Track[]>([]);
  const [scanningLocal, setScanningLocal] = useState(false);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const importDialogRef = useRef<HTMLDivElement | null>(null);
  const { armedKey: armedAction, confirm: confirmAction } = useConfirmAction();
  useDialogFocus(Boolean(pendingImport), importDialogRef);

  useEffect(() => { setCatalogUrlDraft(snapshot.catalogUrl); }, [snapshot.catalogUrl]);

  useEffect(() => {
    if (!pendingImport) return;
    setImportPerms([...pendingImport.manifest.permissions]);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setPendingImport(null); }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [pendingImport]);

  const installedById = useMemo(() => new Map(snapshot.installed.map((r) => [r.manifest.id, r])), [snapshot.installed]);
  const catalogById = useMemo(() => new Map(snapshot.catalog.map((e) => [e.manifest.id, e])), [snapshot.catalog]);

  const featuredEntries = useMemo(() => {
    const feat = snapshot.catalog.filter((e) => e.featured);
    return feat.length ? feat.slice(0, 5) : snapshot.catalog.slice(0, 4);
  }, [snapshot.catalog]);

  useEffect(() => {
    setSpotlightIdx((prev) => (featuredEntries.length === 0 ? 0 : prev % featuredEntries.length));
  }, [featuredEntries.length]);

  const activeSpotlight = featuredEntries[spotlightIdx % Math.max(1, featuredEntries.length)] ?? null;

  const filteredCatalog = useMemo(() => {
    const q = query.trim().toLowerCase();
    return snapshot.catalog.filter((c) => {
      if (category !== "all" && c.manifest.category !== category) return false;
      if (!q) return true;
      const hay = `${c.manifest.name} ${c.manifest.tagline || ""} ${c.manifest.description} ${c.manifest.category}`.toLowerCase();
      return hay.includes(q);
    });
  }, [snapshot.catalog, category, query]);

  const filteredInstalled = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return snapshot.installed;
    return snapshot.installed.filter((r) =>
      `${r.manifest.name} ${r.manifest.description} ${r.manifest.category}`.toLowerCase().includes(q),
    );
  }, [snapshot.installed, query]);

  const activeSkins = useMemo(() => snapshot.uiSkins.filter((s) => s.active), [snapshot.uiSkins]);
  const activeWidgets = useMemo(() => snapshot.widgets.filter((w) => w.active), [snapshot.widgets]);
  const hasUserUiCustom = useMemo(() => {
    const u = snapshot.userUiOverrides;
    return Object.keys(u.layout || {}).length > 0
      || Object.keys(u.typography || {}).length > 0
      || Object.keys(u.surface || {}).length > 0
      || Object.keys(u.tokens || {}).length > 0
      || Boolean((u.customCss || "").trim());
  }, [snapshot.userUiOverrides]);

  const showUiLayersBar = snapshot.uiSkins.length > 0 || snapshot.widgets.length > 0 || hasUserUiCustom || snapshot.safeMode;

  const run = async (id: string, fn: () => Promise<void>, okMsg?: string): Promise<boolean> => {
    setBusyId(id); setError(null); setNotice(null);
    try { await fn(); if (okMsg) setNotice(okMsg); return true; }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); return false; }
    finally { setBusyId(null); }
  };

  const runOrThrow = async (id: string, fn: () => Promise<void>, okMsg?: string): Promise<void> => {
    setBusyId(id); setError(null); setNotice(null);
    try { await fn(); if (okMsg) setNotice(okMsg); }
    catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      throw err;
    } finally { setBusyId(null); }
  };

  const quickInstallOrReview = (entry: OfficialCatalogEntry) => {
    if (entry.manifest.permissions.some((p) => PERMISSION_DESCRIPTIONS[p]?.sensitive)) {
      setDetailPluginId(entry.manifest.id);
      return;
    }
    void run(
      entry.manifest.id,
      () => pluginHost.installOfficial(entry.manifest.id, entry.manifest.permissions),
      `Installed ${entry.manifest.name}`,
    );
  };

  const pickFile = async (file: File) => {
    setError(null); setNotice(null);
    const bytes = new Uint8Array(await file.arrayBuffer());
    try { setPendingImport({ kind: "package", manifest: await pluginHost.inspectPackageBytes(bytes), fileName: file.name, bytes }); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
  };

  const browseDevFolder = async () => {
    try {
      const picked = await pluginHost.pickLocalFolder("Select Developer Plugin Folder");
      if (picked) {
        setDevFolder(picked);
        setError(null);
        setPendingImport({ kind: "folder", manifest: await pluginHost.inspectLocalFolder(picked), folderPath: picked });
      }
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
  };

  const inspectFolder = async () => {
    const clean = sanitizeSingleLine(devFolder, 512);
    if (!clean) return;
    setError(null); setNotice(null);
    try { setPendingImport({ kind: "folder", manifest: await pluginHost.inspectLocalFolder(clean), folderPath: clean }); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
  };

  const confirmImport = async () => {
    if (!pendingImport) return;
    const cur = pendingImport; setPendingImport(null);
    if (cur.kind === "package") {
      const ok = await run("import-package", () => pluginHost.installPackageBytes(cur.bytes, importPerms), `Installed package ${cur.manifest.name}`);
      if (ok) setTab("installed");
    } else {
      const ok = await run("import-folder", () => pluginHost.installFromFolder(cur.folderPath, importPerms), `Loaded developer plugin ${cur.manifest.name}`);
      if (ok) {
        setDevFolder("");
        setTab("installed");
      }
    }
  };

  const scanLocal = async () => {
    setScanningLocal(true); setError(null);
    try {
      const found = await pluginHost.scanLocalLibrary();
      setLocalTracks(found);
      setNotice(found.length ? `Indexed ${found.length} local audio track${found.length === 1 ? "" : "s"} — ready for 10-band EQ.` : "No supported audio files found in the configured folder.");
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setScanningLocal(false); }
  };

  const detailManifest = detailPluginId
    ? (installedById.get(detailPluginId)?.manifest ?? catalogById.get(detailPluginId)?.manifest ?? null)
    : null;
  const uiStudioInstalled = installedById.get("cadence.ui-studio");
  const localLibInstalled = snapshot.installed.some(
    (p) => p.manifest.id === "cadence.local-library" && p.enabled && p.approvedPermissions.includes("local-folders"),
  );

  const statusLabel = snapshot.catalogSyncing
    ? "Syncing…"
    : snapshot.catalogSource === "live"
      ? `Live · ${snapshot.catalog.length} verified`
      : snapshot.catalogSource === "bundled"
        ? `Offline Ready · ${snapshot.catalog.length} bundled`
        : snapshot.catalogSource === "cache"
          ? "Cached Catalog"
          : "Offline";

  return (
    <div className="view-stack">
      <div className="view-header">
        <div className="view-header__copy">
          <h1 className="view-title">Plugins</h1>
          <p className="view-subtitle">UI skins, interactive studio apps, hardware widgets, audio packs, and local providers</p>
        </div>
        <div className="view-header__actions">
          <div className="plugin-search-wrap">
            <Search size={13} className="plugin-search-wrap__icon" aria-hidden="true" />
            <input
              type="text"
              className="plugin-search-input"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter plugins…"
              aria-label="Filter plugins"
            />
            {query && (
              <button type="button" className="icon-circle icon-circle--xs" aria-label="Clear filter" onClick={() => setQuery("")}>
                <X size={11} />
              </button>
            )}
          </div>
          <button
            type="button"
            className="pill-btn pill-btn--sm"
            disabled={busyId === "refresh" || snapshot.catalogSyncing}
            onClick={() => void run("refresh", async () => { await pluginHost.refresh(); }, "Plugin catalog synced")}
          >
            <RefreshCw size={13} className={busyId === "refresh" || snapshot.catalogSyncing ? "spin-icon" : ""} />
            <span>Sync</span>
          </button>
          <button type="button" className="pill-btn pill-btn--accent pill-btn--sm" onClick={() => setTab("import")}>
            <Upload size={13} /><span>Install Package</span>
          </button>
        </div>
      </div>

      <div className="toolbar-row">
        <CadenceSegmentedTabs
          value={tab}
          options={[
            { value: "catalog" as const, label: `Catalog (${snapshot.catalog.length})` },
            { value: "installed" as const, label: `Installed (${snapshot.installed.length})` },
            { value: "import" as const, label: "Import & Developer" },
          ]}
          onChange={setTab}
          ariaLabel="Plugins sections"
        />
        <span
          className={`market-status-pill ${snapshot.catalogSource === "live" || snapshot.catalogSource === "bundled" ? "market-status-pill--live" : "market-status-pill--offline"}`}
          title={snapshot.catalogError || "Official SHA-256 verified packages"}
        >
          {snapshot.catalogSource === "offline" ? <CloudOff size={12} aria-hidden="true" /> : <Cloud size={12} aria-hidden="true" />}
          <span>{statusLabel}</span>
        </span>
      </div>

      {showUiLayersBar && (
        <div className={`ui-layers-bar glass-raised ${snapshot.safeMode ? "ui-layers-bar--safe" : ""}`}>
          <div className="ui-layers-bar__left">
            <span className="ui-layers-bar__label">
              <Layers size={14} className="accent-icon" aria-hidden="true" />
              <span>UI Layers</span>
            </span>
            <div className="ui-layers-chips">
              {snapshot.uiSkins.map((skin) => {
                const effActive = skin.active && !snapshot.safeMode;
                return (
                <button
                  key={skin.key}
                  type="button"
                  className={`ui-layer-chip ${effActive ? "ui-layer-chip--active" : ""}`}
                  onClick={() => pluginHost.setSkinActive(skin.key, !effActive)}
                  title={effActive ? `Disable ${skin.name}` : `Apply ${skin.name}`}
                >
                  <Paintbrush size={11} />
                  <span>{skin.name}</span>
                </button>
                );
              })}
              {snapshot.widgets.map((w) => {
                const effActive = w.active && !snapshot.safeMode;
                return (
                <button
                  key={w.key}
                  type="button"
                  className={`ui-layer-chip ${effActive ? "ui-layer-chip--active" : ""}`}
                  onClick={() => pluginHost.setWidgetActive(w.key, !effActive)}
                  title={`${effActive ? "Hide" : "Show"} ${w.title} in ${w.slot}`}
                >
                  <span>{w.title}</span>
                </button>
                );
              })}
              {hasUserUiCustom && (
                <span className={`ui-layer-chip ${!snapshot.safeMode ? "ui-layer-chip--active" : ""}`}>
                  <span>Custom CSS / Layout</span>
                </span>
              )}
              {!activeSkins.length && !activeWidgets.length && !hasUserUiCustom && !snapshot.safeMode && (
                <span className="field-hint">Stock Cadence Liquid Glass</span>
              )}
            </div>
          </div>
          <div className="ui-layers-bar__right">
            {uiStudioInstalled?.enabled && uiStudioInstalled.approvedPermissions.includes("ui:app") && (
              <button
                type="button"
                className="pill-btn pill-btn--sm"
                onClick={() => onLaunchApp("cadence.ui-studio", "ui-studio")}
              >
                <Paintbrush size={12} /><span>UI Studio</span>
              </button>
            )}
            {hasUserUiCustom && (
              <button
                type="button"
                className={`pill-btn pill-btn--sm ${armedAction === "reset-ui" ? "pill-btn--danger" : "pill-btn--ghost"}`}
                aria-label={armedAction === "reset-ui" ? "Confirm resetting custom UI overrides" : "Reset custom UI overrides"}
                onClick={() => confirmAction("reset-ui", onResetUserUiOverrides)}
              >
                <RotateCcw size={12} aria-hidden="true" /><span>{armedAction === "reset-ui" ? "Confirm?" : "Reset Custom"}</span>
              </button>
            )}
            <button
              type="button"
              className={`pill-btn pill-btn--sm ${snapshot.safeMode ? "cadence-safemode-pill" : ""}`}
              onClick={onToggleSafeMode}
              title="Toggle UI Safe Mode (Ctrl+Shift+0)"
            >
              <ShieldAlert size={13} aria-hidden="true" />
              <span>{snapshot.safeMode ? "Exit Safe Mode" : "Safe Mode"}</span>
            </button>
          </div>
        </div>
      )}

      {(error || notice) && (
        <div className={`status-banner ${error ? "status-banner--err" : "status-banner--ok"}`} role={error ? "alert" : "status"}>
          <span className="status-banner__row">
            {error ? <AlertTriangle size={15} className="status-banner__icon" aria-hidden="true" /> : <CheckCircle2 size={15} className="status-banner__icon" aria-hidden="true" />}
            <span className="status-banner__text">{error || notice}</span>
          </span>
          <button type="button" className="icon-circle icon-circle--xs" aria-label="Dismiss message" onClick={() => { setError(null); setNotice(null); }}>
            <X size={13} />
          </button>
        </div>
      )}

      {tab === "catalog" && (
        <div className="view-stack">
          {!query.trim() && category === "all" && activeSpotlight && (
            <section className="plugin-spotlight glass-raised" aria-label="Featured plugin spotlight">
              <button
                type="button"
                className="plugin-spotlight__media"
                aria-label={`View details for ${activeSpotlight.manifest.name}`}
                onClick={() => setDetailPluginId(activeSpotlight.manifest.id)}
              >
                {pluginHost.previewUrlFor(activeSpotlight.manifest.id, activeSpotlight.manifest.previewImage) ? (
                  <img
                    src={pluginHost.previewUrlFor(activeSpotlight.manifest.id, activeSpotlight.manifest.previewImage)}
                    alt={activeSpotlight.manifest.name}
                  />
                ) : (
                  <div className="plugin-spotlight__fallback">
                    {catIcon(activeSpotlight.manifest.category, activeSpotlight.manifest.contributions.apps?.[0]?.icon)}
                  </div>
                )}
              </button>
              <div className="plugin-spotlight__content">
                <div className="plugin-spotlight__head">
                  <span className="provider-pill provider-pill--accent"><ShieldCheck size={11} /><span>Featured Official</span></span>
                  <span className="mono-num plugin-card__meta">v{activeSpotlight.manifest.version}{activeSpotlight.bundled ? " · Instant Install" : ""}</span>
                </div>
                <h2 className="plugin-spotlight__title">{activeSpotlight.manifest.name}</h2>
                <p className="plugin-spotlight__desc">{activeSpotlight.manifest.tagline || activeSpotlight.manifest.description}</p>
                <div className="plugin-spotlight__footer">
                  <div className="plugin-card__actions">
                    {(() => {
                      const m = activeSpotlight.manifest;
                      const inst = installedById.get(m.id);
                      const app = m.contributions.apps?.[0];
                      const skin = snapshot.uiSkins.find((s) => s.pluginId === m.id);
                      if (inst && app && inst.enabled && inst.approvedPermissions.includes("ui:app")) {
                        return (
                          <button type="button" className="pill-btn pill-btn--accent" onClick={() => onLaunchApp(m.id, app.id)}>
                            <Play size={13} fill="currentColor" /><span>Open {app.title}</span>
                          </button>
                        );
                      }
                      if (inst && skin) {
                        return (
                          <button type="button" className="pill-btn pill-btn--accent" onClick={() => pluginHost.setSkinActive(skin.key, !skin.active)}>
                            <Paintbrush size={13} /><span>{skin.active ? "Disable Skin" : "Apply Skin"}</span>
                          </button>
                        );
                      }
                      if (inst) {
                        return (
                          <button type="button" className="pill-btn" onClick={() => setDetailPluginId(m.id)}>
                            <CheckCircle2 size={13} /><span>Configure</span>
                          </button>
                        );
                      }
                      return (
                        <button type="button" className="pill-btn pill-btn--accent" disabled={busyId === m.id} onClick={() => quickInstallOrReview(activeSpotlight)}>
                          <Download size={13} /><span>{busyId === m.id ? "Installing…" : "Install"}</span>
                        </button>
                      );
                    })()}
                    <button type="button" className="pill-btn pill-btn--ghost" onClick={() => setDetailPluginId(activeSpotlight.manifest.id)}>
                      <span>Details</span>
                    </button>
                  </div>
                  <div className="plugin-spotlight__switcher" role="tablist" aria-label="Featured plugins">
                    {featuredEntries.map((fe, idx) => (
                      <button
                        key={fe.manifest.id}
                        type="button"
                        role="tab"
                        aria-selected={fe.manifest.id === activeSpotlight.manifest.id}
                        className={`spotlight-dot ${fe.manifest.id === activeSpotlight.manifest.id ? "spotlight-dot--active" : ""}`}
                        onClick={() => setSpotlightIdx(idx)}
                        title={fe.manifest.name}
                      >
                        {fe.manifest.name.replace(/^Cadence\s+/i, "")}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </section>
          )}

          <div className="preset-pills-row">
            {CATEGORIES.map((c) => (
              <button
                key={c.id}
                type="button"
                className={`pill-btn pill-btn--sm ${category === c.id ? "pill-btn--accent" : ""}`}
                onClick={() => setCategory(c.id)}
              >
                {c.label}
              </button>
            ))}
          </div>

          {!filteredCatalog.length ? (
            <div className="empty-capsule">
              <CloudOff size={24} className="empty-capsule__icon" aria-hidden="true" />
              <div className="empty-capsule__title">{snapshot.catalog.length ? "No matching plugins" : "No marketplace packages loaded"}</div>
              <div className="empty-capsule__hint">{query.trim() ? "Try another search phrase or clear your category filter." : snapshot.catalogError || "Press Sync to load the official plugin catalog."}</div>
              {snapshot.catalog.length ? (
                <button type="button" className="pill-btn pill-btn--sm" onClick={() => { setQuery(""); setCategory("all"); }}>
                  <X size={13} aria-hidden="true" /><span>Clear Filter</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="pill-btn pill-btn--accent pill-btn--sm"
                  disabled={busyId === "refresh" || snapshot.catalogSyncing}
                  onClick={() => void run("refresh", async () => { await pluginHost.refresh(); }, "Plugin catalog synced")}
                >
                  <RefreshCw size={13} className={busyId === "refresh" || snapshot.catalogSyncing ? "spin-icon" : ""} aria-hidden="true" />
                  <span>Retry Sync</span>
                </button>
              )}
            </div>
          ) : (
            <div className="plugin-grid plugin-grid--visual">
              {filteredCatalog.map((entry) => {
                const m = entry.manifest, busy = busyId === m.id;
                const app = m.contributions.apps?.[0];
                const installedRec = installedById.get(m.id);
                const skinRec = snapshot.uiSkins.find((s) => s.pluginId === m.id);
                const canOpenApp = Boolean(app && installedRec?.enabled && installedRec.approvedPermissions.includes("ui:app"));
                const previewUrl = pluginHost.previewUrlFor(m.id, m.previewImage);
                const sz = fmtBytes(entry.packageSize);
                return (
                  <article
                    key={m.id}
                    tabIndex={0}
                    className="glass-raised plugin-vcard"
                    aria-label={`${m.name} v${m.version}`}
                    onClick={() => setDetailPluginId(m.id)}
                    onKeyDown={(e) => {
                      if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
                        e.preventDefault();
                        setDetailPluginId(m.id);
                      }
                    }}
                  >
                    <div className="plugin-vcard__media">
                      {previewUrl ? (
                        <img src={previewUrl} alt="" loading="lazy" />
                      ) : (
                        <div className="plugin-vcard__placeholder">{catIcon(m.category, app?.icon)}</div>
                      )}
                    </div>
                    <div className="plugin-vcard__body">
                      <div className="plugin-vcard__head">
                        <span className="plugin-vcard__icon" aria-hidden="true">{catIcon(m.category, app?.icon)}</span>
                        <div className="plugin-vcard__titles">
                          <h3 className="plugin-vcard__name">{m.name}</h3>
                          <div className="plugin-card__meta mono-num">v{m.version}{sz ? ` · ${sz}` : ""}{entry.bundled ? " · Instant" : ""}</div>
                        </div>
                      </div>
                      <p className="plugin-vcard__desc">{m.tagline || m.description}</p>
                      <div className="plugin-vcard__foot" onClick={(e) => e.stopPropagation()}>
                        {installedRec ? (
                          <>
                            {canOpenApp && app ? (
                              <button type="button" className="pill-btn pill-btn--accent pill-btn--sm" onClick={() => onLaunchApp(m.id, app.id)}>
                                <Play size={12} fill="currentColor" /><span>Open</span>
                              </button>
                            ) : skinRec ? (
                              <button type="button" className={`pill-btn pill-btn--sm ${skinRec.active && !snapshot.safeMode ? "pill-btn--accent" : ""}`} onClick={() => pluginHost.setSkinActive(skinRec.key, !(skinRec.active && !snapshot.safeMode))}>
                                <Paintbrush size={12} /><span>{skinRec.active && !snapshot.safeMode ? "Active" : "Apply Skin"}</span>
                              </button>
                            ) : (
                              <button type="button" className="pill-btn pill-btn--sm" onClick={() => setDetailPluginId(m.id)}>
                                <CheckCircle2 size={12} /><span>{installedRec.enabled ? "Installed" : "Disabled"}</span>
                              </button>
                            )}
                            {entry.updateAvailable && (
                              <button type="button" className="pill-btn pill-btn--accent pill-btn--sm" disabled={busy} onClick={() => quickInstallOrReview(entry)}>
                                <Download size={12} /><span>Update</span>
                              </button>
                            )}
                          </>
                        ) : (
                          <button type="button" className="pill-btn pill-btn--accent pill-btn--sm" disabled={busy} onClick={() => quickInstallOrReview(entry)}>
                            <Download size={12} /><span>{busy ? "Installing…" : "Install"}</span>
                          </button>
                        )}
                        <button type="button" className="pill-btn pill-btn--ghost pill-btn--sm" onClick={() => setDetailPluginId(m.id)}>
                          <span>Details</span>
                        </button>
                      </div>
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
          {!filteredInstalled.length ? (
            <div className="empty-capsule">
              <Puzzle size={24} className="empty-capsule__icon" aria-hidden="true" />
              <div className="empty-capsule__title">{snapshot.installed.length ? "No installed plugins match your filter" : "No plugins installed yet"}</div>
              <div className="empty-capsule__hint">Install official plugins in one click from Catalog, or import a local <code>.cadence-plugin</code> package.</div>
              <button type="button" className="pill-btn pill-btn--accent pill-btn--sm" onClick={() => setTab("catalog")}>Browse Catalog</button>
            </div>
          ) : (
            <div className="plugin-installed-list">
              {filteredInstalled.map((rec: InstalledPluginRecord) => {
                const m = rec.manifest, busy = busyId === m.id;
                const app = m.contributions.apps?.[0];
                const skin = snapshot.uiSkins.find((s) => s.pluginId === m.id);
                const previewUrl = pluginHost.previewUrlFor(m.id, m.previewImage);
                return (
                  <div
                    key={m.id}
                    tabIndex={0}
                    className="glass-raised plugin-installed-row"
                    aria-label={`${m.name} v${m.version} (${rec.enabled ? "enabled" : "disabled"})`}
                    onClick={() => setDetailPluginId(m.id)}
                    onKeyDown={(e) => {
                      if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
                        e.preventDefault();
                        setDetailPluginId(m.id);
                      }
                    }}
                  >
                    <div className="plugin-installed-row__thumb">
                      {previewUrl ? <img src={previewUrl} alt="" /> : catIcon(m.category, app?.icon)}
                    </div>
                    <div className="plugin-installed-copy">
                      <div className="plugin-installed-title-row">
                        <strong className="plugin-installed-name">{m.name}</strong>
                        <span className="mono-num plugin-installed-ver">v{m.version}</span>
                        {m.official && <span className="provider-pill provider-pill--accent">Official</span>}
                        <span className="provider-pill">{rec.source}</span>
                      </div>
                      <p className="plugin-card__desc plugin-card__desc--compact">{m.tagline || m.description}</p>
                      {rec.error && <div className="inline-error-text">Error: {rec.error}</div>}
                    </div>
                    <div className="plugin-card__actions" onClick={(e) => e.stopPropagation()}>
                      {rec.enabled && rec.approvedPermissions.includes("ui:app") && app && (
                        <button type="button" className="pill-btn pill-btn--accent pill-btn--sm" onClick={() => onLaunchApp(m.id, app.id)}>
                          <Play size={12} fill="currentColor" /><span>Open</span>
                        </button>
                      )}
                      {rec.enabled && skin && (
                        <button type="button" className={`pill-btn pill-btn--sm ${skin.active && !snapshot.safeMode ? "pill-btn--accent" : ""}`} onClick={() => pluginHost.setSkinActive(skin.key, !(skin.active && !snapshot.safeMode))}>
                          <Paintbrush size={12} /><span>{skin.active && !snapshot.safeMode ? "Skin Active" : "Apply Skin"}</span>
                        </button>
                      )}
                      <button type="button" className="pill-btn pill-btn--sm" onClick={() => setDetailPluginId(m.id)}>
                        <Sliders size={12} /><span>Configure</span>
                      </button>
                      <button
                        type="button"
                        className={`pill-btn pill-btn--sm ${rec.enabled ? "pill-btn--accent" : ""}`}
                        disabled={busy}
                        onClick={() => void run(m.id, () => pluginHost.setEnabled(m.id, !rec.enabled), `${m.name} ${rec.enabled ? "disabled" : "enabled"}`)}
                      >
                        <Power size={12} /><span>{rec.enabled ? "Enabled" : "Disabled"}</span>
                      </button>
                      {armedAction === `uninstall:${m.id}` ? (
                        <button
                          type="button"
                          className="pill-btn pill-btn--sm pill-btn--danger"
                          disabled={busy}
                          aria-label={`Confirm uninstalling ${m.name}`}
                          onClick={() => confirmAction(`uninstall:${m.id}`, () => { void run(m.id, () => pluginHost.uninstall(m.id), `Uninstalled ${m.name}`); })}
                        >
                          <Trash2 size={13} aria-hidden="true" /><span>Confirm?</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="icon-circle icon-circle--sm"
                          disabled={busy}
                          aria-label={`Uninstall ${m.name}`}
                          title={`Uninstall ${m.name}`}
                          onClick={() => confirmAction(`uninstall:${m.id}`, () => { void run(m.id, () => pluginHost.uninstall(m.id), `Uninstalled ${m.name}`); })}
                        >
                          <Trash2 size={14} aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {localLibInstalled && localTracks.length > 0 && (
            <div className="glass-raised panel-card panel-card--stack">
              <div className="panel-card__head">
                <strong className="panel-card__title">Local Library ({localTracks.length} tracks)</strong>
                <button type="button" className="pill-btn pill-btn--accent pill-btn--sm" onClick={() => onPlayLocalTracks(localTracks, 0)}>
                  <Play size={12} fill="currentColor" /><span>Play All</span>
                </button>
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
          <div
            className={`glass-raised panel-card panel-card--stack plugin-dropzone ${dropActive ? "plugin-dropzone--active" : ""}`}
            onDragOver={(e) => { e.preventDefault(); setDropActive(true); }}
            onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropActive(false); }}
            onDrop={(e) => {
              e.preventDefault();
              setDropActive(false);
              const f = e.dataTransfer.files?.[0];
              if (f) void pickFile(f);
            }}
          >
            <div className="panel-card__title-line"><Upload size={15} className="accent-icon" aria-hidden="true" /><span className="panel-card__title">Install Package or UI Skin</span></div>
            <p className="panel-card__hint">Drop a <code>.cadence-plugin</code> archive here or browse to install a third-party plugin, custom UI skin, or JSON pack.</p>
            <input
              ref={fileRef}
              type="file"
              accept=".cadence-plugin,.zip,.json"
              className="visually-hidden"
              tabIndex={-1}
              aria-hidden="true"
              onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void pickFile(f); }}
            />
            <div className="panel-card__footer">
              <button type="button" className="pill-btn pill-btn--accent pill-btn--sm" disabled={busyId === "import-package"} onClick={() => fileRef.current?.click()}>
                <Upload size={13} /><span>Choose Package…</span>
              </button>
            </div>
          </div>

          <div className="glass-raised panel-card panel-card--stack">
            <div className="panel-card__title-line"><FolderOpen size={15} className="accent-icon" aria-hidden="true" /><span className="panel-card__title">Load Developer Folder</span></div>
            <p className="panel-card__hint">Pick a local directory containing <code>cadence-plugin.json</code> to test your plugin or UI skin live.</p>
            <div className="plugin-input-row">
              <input
                type="text"
                className="cadence-input"
                value={devFolder}
                onChange={(e) => setDevFolder(e.target.value)}
                placeholder={String.raw`C:\Projects\my-cadence-plugin`}
                spellCheck={false}
                aria-label="Developer plugin folder path"
              />
              <button type="button" className="pill-btn pill-btn--sm" onClick={() => void browseDevFolder()}>
                <FolderOpen size={13} /><span>Browse…</span>
              </button>
            </div>
            <div className="panel-card__footer">
              <button type="button" className="pill-btn pill-btn--sm" disabled={!devFolder.trim() || busyId === "import-folder"} onClick={() => void inspectFolder()}>
                <FolderOpen size={13} /><span>Load Folder</span>
              </button>
            </div>
          </div>

          <div className="glass-raised panel-card panel-card--stack">
            <div className="panel-card__title-line"><Globe size={15} className="accent-icon" aria-hidden="true" /><span className="panel-card__title">Catalog Endpoint</span></div>
            <p className="panel-card__hint">Leave empty to use the official marketplace, or enter a custom HTTPS catalog URL.</p>
            <input
              type="url"
              className="cadence-input"
              value={catalogUrlDraft}
              onChange={(e) => setCatalogUrlDraft(e.target.value)}
              placeholder={DEFAULT_MARKETPLACE_CATALOG_URL}
              spellCheck={false}
              aria-label="Marketplace catalog URL"
            />
            <div className="panel-card__footer">
              <button
                type="button"
                className="pill-btn pill-btn--sm"
                disabled={busyId === "catalog-url"}
                onClick={() => {
                  const t = catalogUrlDraft.trim();
                  if (t && !sanitizeExternalUrl(t, { allowHttp: false })) return setError("Custom marketplace catalog URL must be a valid https:// URL.");
                  void run("catalog-url", () => pluginHost.setCatalogUrl(t), t ? "Custom marketplace catalog URL saved" : "Using Cadence Official Marketplace");
                }}
              >
                Save Endpoint
              </button>
              {catalogUrlDraft.trim() && (
                <button
                  type="button"
                  className="pill-btn pill-btn--ghost pill-btn--sm"
                  disabled={busyId === "catalog-url"}
                  onClick={() => { setCatalogUrlDraft(""); void run("catalog-url", () => pluginHost.setCatalogUrl(""), "Reset to Cadence Official Marketplace"); }}
                >
                  Reset
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {detailManifest && (
        <PluginDetailSheet
          manifest={detailManifest}
          catalogEntry={catalogById.get(detailManifest.id)}
          installed={installedById.get(detailManifest.id)}
          snapshot={snapshot}
          busy={busyId === detailManifest.id}
          onClose={() => setDetailPluginId(null)}
          onInstallOfficial={(id, perms) => runOrThrow(id, () => pluginHost.installOfficial(id, perms), `Installed ${detailManifest.name}`)}
          onUninstall={(id) => run(id, () => pluginHost.uninstall(id), `Uninstalled ${detailManifest.name}`)}
          onSetEnabled={async (id, en) => { await run(id, () => pluginHost.setEnabled(id, en), `${detailManifest.name} ${en ? "enabled" : "disabled"}`); }}
          onUpdateSettings={(id, s) => runOrThrow(id, () => pluginHost.updateSettings(id, s), `Saved settings for ${detailManifest.name}`)}
          onUpdatePermissions={(id, perms) => runOrThrow(id, () => pluginHost.updatePermissions(id, perms), `Updated permissions for ${detailManifest.name}`)}
          onLaunchApp={onLaunchApp}
          onToggleSkin={(key, active) => pluginHost.setSkinActive(key, active)}
          onToggleWidget={(key, active) => pluginHost.setWidgetActive(key, active)}
          onScanLocalLibrary={detailManifest.id === "cadence.local-library" ? scanLocal : undefined}
          scanningLocal={scanningLocal}
        />
      )}

      {pendingImport && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="plugin-import-title" onClick={() => setPendingImport(null)}>
          <div ref={importDialogRef} className="glass-panel glass-panel--solid modal-dialog account-modal" onClick={(e) => e.stopPropagation()}>
            <header className="account-modal__header">
              <div className="account-modal__title-group">
                <span className="account-modal__icon" aria-hidden="true"><ShieldCheck size={18} /></span>
                <div>
                  <h2 id="plugin-import-title" className="account-modal__title">Review Imported Plugin</h2>
                  <p className="account-modal__subtitle">{`${pendingImport.manifest.name} v${pendingImport.manifest.version}`}</p>
                </div>
              </div>
              <button type="button" className="icon-circle icon-circle--sm" aria-label="Cancel plugin import" onClick={() => setPendingImport(null)}>
                <X size={15} />
              </button>
            </header>
            <div className="account-modal__body">
              <p className="panel-card__hint">Unverified local packages run in an isolated sandbox without access to account keys or arbitrary files.</p>
              <div className="plugin-perm-list">
                {!pendingImport.manifest.permissions.length ? (
                  <div className="plugin-perm-card">
                    <div className="plugin-perm-card__label">No elevated permissions requested</div>
                    <div className="plugin-perm-card__detail">This plugin requests no network, storage, UI customization, or playback capabilities.</div>
                  </div>
                ) : pendingImport.manifest.permissions.map((perm) => {
                  const info = PERMISSION_DESCRIPTIONS[perm];
                  const isOptional = Boolean(info?.optional);
                  const checked = importPerms.includes(perm);
                  return (
                    <div key={perm} className={`plugin-perm-card ${info?.sensitive ? "plugin-perm-card--sensitive" : ""}`}>
                      <div className="plugin-perm-card__head">
                        <div className="plugin-perm-card__label">{info?.label ?? perm}</div>
                        {isOptional ? (
                          <CadenceSwitch
                            size="sm"
                            checked={checked}
                            ariaLabel={`Allow ${info?.label ?? perm}`}
                            onChange={(next) =>
                              setImportPerms((prev) => (next ? (prev.includes(perm) ? prev : [...prev, perm]) : prev.filter((p) => p !== perm)))
                            }
                          />
                        ) : (
                          <span className="provider-pill">Required</span>
                        )}
                      </div>
                      <div className="plugin-perm-card__detail">{info?.detail ?? "Capability requested by plugin manifest."}</div>
                    </div>
                  );
                })}
              </div>
              <div className="modal-footer-actions">
                <button type="button" className="pill-btn" onClick={() => setPendingImport(null)}>Cancel</button>
                <button type="button" className="pill-btn pill-btn--accent" onClick={() => void confirmImport()}>Approve &amp; Install</button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
});
