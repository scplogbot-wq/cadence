import { memo, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Cloud,
  CloudOff,
  Download,
  FolderOpen,
  Gamepad2,
  Globe,
  HardDrive,
  Palette,
  Play,
  Power,
  Puzzle,
  RefreshCw,
  ShieldCheck,
  Sliders,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import type { Track } from "../api/bridge";
import { CadenceSwitch } from "../components/CadenceControls";
import { renderPluginAppIcon } from "../plugins/icons";
import { DEFAULT_MARKETPLACE_CATALOG_URL, pluginHost, PluginHostSnapshot } from "../plugins/PluginHost";
import { sanitizeExternalUrl, sanitizeSingleLine } from "../utils/sanitize";
import {
  InstalledPluginRecord,
  OfficialCatalogEntry,
  PERMISSION_DESCRIPTIONS,
  PluginManifest,
} from "../plugins/types";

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
  { id: "all", label: "All Official" },
  { id: "apps", label: "Games & Apps" },
  { id: "providers", label: "Providers & Local" },
  { id: "audio", label: "Audio & EQ" },
  { id: "visuals", label: "Themes & Shaders" },
] as const;

function categoryIcon(cat: string, appIcon?: string) {
  if (appIcon) return renderPluginAppIcon(appIcon, 15);
  if (cat === "apps") return <Gamepad2 size={15} />;
  if (cat === "audio") return <Sliders size={15} />;
  if (cat === "visuals") return <Palette size={15} />;
  if (cat === "providers") return <HardDrive size={15} />;
  return <Puzzle size={15} />;
}

function formatBytesShort(bytes?: number): string {
  if (!bytes || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export const PluginsView = memo(function PluginsView({
  snapshot,
  onInstallOfficial,
  onInstallPackageBytes,
  onInstallFromFolder,
  onUninstall,
  onSetEnabled,
  onUpdateSettings,
  onSetCatalogUrl,
  onRefreshCatalog,
  onScanLocalLibrary,
  onPlayLocalTracks,
  onLaunchApp,
}: PluginsViewProps) {
  const [tab, setTab] = useState<"catalog" | "installed" | "import">("catalog");
  const [category, setCategory] = useState<string>("all");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [consent, setConsent] = useState<PendingConsent | null>(null);
  const [devFolderInput, setDevFolderInput] = useState("");
  const [catalogUrlDraft, setCatalogUrlDraft] = useState(snapshot.catalogUrl);
  const [localTracks, setLocalTracks] = useState<Track[]>([]);
  const [scanningLocal, setScanningLocal] = useState(false);
  const [settingsDrafts, setSettingsDrafts] = useState<Record<string, Record<string, unknown>>>({});
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const filteredCatalog = useMemo(() => {
    if (category === "all") return snapshot.catalog;
    return snapshot.catalog.filter((c) => c.manifest.category === category);
  }, [snapshot.catalog, category]);

  const getDraft = (rec: InstalledPluginRecord) =>
    settingsDrafts[rec.manifest.id] ?? rec.settings;

  const setDraftField = (rec: InstalledPluginRecord, key: string, value: unknown) => {
    setSettingsDrafts((prev) => ({
      ...prev,
      [rec.manifest.id]: {
        ...(prev[rec.manifest.id] ?? rec.settings),
        [key]: value,
      },
    }));
  };

  const runAction = async (id: string, fn: () => Promise<void>, successMsg?: string) => {
    setBusyId(id);
    setError(null);
    setNotice(null);
    try {
      await fn();
      if (successMsg) setNotice(successMsg);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const requestOfficialInstall = (entry: OfficialCatalogEntry) => {
    const needsPrompt = entry.manifest.permissions.some(
      (p) => PERMISSION_DESCRIPTIONS[p]?.sensitive,
    );
    if (needsPrompt) {
      setConsent({ kind: "official", manifest: entry.manifest });
      return;
    }
    void runAction(
      entry.manifest.id,
      () => onInstallOfficial(entry.manifest.id, entry.manifest.permissions),
      `Installed ${entry.manifest.name}`,
    );
  };

  const handleFilePicked = async (file: File) => {
    setError(null);
    setNotice(null);
    const bytes = new Uint8Array(await file.arrayBuffer());
    try {
      const manifest = await pluginHost.inspectPackageBytes(bytes);
      setConsent({ kind: "package", manifest, fileName: file.name, bytes });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleInspectFolder = async () => {
    const cleanPath = sanitizeSingleLine(devFolderInput, 512);
    if (!cleanPath) return;
    setError(null);
    setNotice(null);
    try {
      const manifest = await pluginHost.inspectLocalFolder(cleanPath);
      setConsent({ kind: "folder", manifest, folderPath: cleanPath });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const confirmConsent = async () => {
    if (!consent) return;
    const current = consent;
    setConsent(null);
    if (current.kind === "official") {
      await runAction(
        current.manifest.id,
        () => onInstallOfficial(current.manifest.id, current.manifest.permissions),
        `Installed ${current.manifest.name}`,
      );
    } else if (current.kind === "package") {
      await runAction(
        "import-package",
        () => onInstallPackageBytes(current.bytes, current.manifest.permissions),
        `Installed package ${current.manifest.name}`,
      );
      setTab("installed");
    } else {
      await runAction(
        "import-folder",
        () => onInstallFromFolder(current.folderPath, current.manifest.permissions),
        `Loaded developer plugin ${current.manifest.name}`,
      );
      setDevFolderInput("");
      setTab("installed");
    }
  };

  const handleScanLocal = async () => {
    setScanningLocal(true);
    setError(null);
    try {
      const found = await onScanLocalLibrary();
      setLocalTracks(found);
      setNotice(
        found.length > 0
          ? `Indexed ${found.length} local audio track${found.length === 1 ? "" : "s"} — ready for 10-band EQ.`
          : "No supported audio files found in the configured folder.",
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setScanningLocal(false);
    }
  };

  const localLibInstalled = snapshot.installed.find(
    (p) => p.manifest.id === "cadence.local-library" && p.enabled,
  );

  return (
    <div className="view-stack">
      <div className="view-header">
        <div className="view-header__copy">
          <h1 className="view-title">Plugins</h1>
          <p className="view-subtitle">
            Extensions, audio packs, visualizers, and in-app tools
          </p>
        </div>

        <div className="view-header__actions">
          <button
            type="button"
            className="pill-btn pill-btn--sm"
            disabled={busyId === "refresh"}
            onClick={() => void runAction("refresh", onRefreshCatalog, "Plugin catalog refreshed")}
          >
            <RefreshCw size={13} className={busyId === "refresh" ? "spin-icon" : ""} />
            <span>Refresh</span>
          </button>
          <button
            type="button"
            className="pill-btn pill-btn--accent pill-btn--sm"
            onClick={() => setTab("import")}
          >
            <Upload size={13} />
            <span>Install Package</span>
          </button>
        </div>
      </div>

      <div className="toolbar-row">
        <div className="pill-tabs" role="tablist" aria-label="Plugins sections">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "catalog"}
            className={`pill-tab ${tab === "catalog" ? "pill-tab--active" : ""}`}
            onClick={() => setTab("catalog")}
          >
            Official Catalog ({snapshot.catalog.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "installed"}
            className={`pill-tab ${tab === "installed" ? "pill-tab--active" : ""}`}
            onClick={() => setTab("installed")}
          >
            Installed ({snapshot.installed.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "import"}
            className={`pill-tab ${tab === "import" ? "pill-tab--active" : ""}`}
            onClick={() => setTab("import")}
          >
            Import &amp; Developer
          </button>
        </div>

        <span
          className={`market-status-pill ${snapshot.catalogSource === "live" ? "market-status-pill--live" : "market-status-pill--offline"}`}
          title={
            snapshot.catalogSource === "live"
              ? "SHA-256 verified packages loaded from Cadence Official Marketplace"
              : snapshot.catalogError || "Offline cache active"
          }
        >
          {snapshot.catalogSource === "live" ? (
            <Cloud size={12} aria-hidden="true" />
          ) : (
            <CloudOff size={12} aria-hidden="true" />
          )}
          <span>
            {snapshot.catalogSource === "live"
              ? `Live · ${snapshot.catalog.length} verified`
              : snapshot.catalogSource === "cache"
                ? "Offline Cache"
                : "Offline"}
          </span>
        </span>
      </div>

      {(error || notice) && (
        <div
          className={`status-banner ${error ? "status-banner--err" : "status-banner--ok"}`}
          role="status"
        >
          <span className="status-banner__row">
            {error ? (
              <AlertTriangle size={15} className="status-banner__icon" aria-hidden="true" />
            ) : (
              <CheckCircle2 size={15} className="status-banner__icon" aria-hidden="true" />
            )}
            <span className="status-banner__text">{error || notice}</span>
          </span>
          <button
            type="button"
            className="icon-circle icon-circle--xs"
            aria-label="Dismiss message"
            onClick={() => {
              setError(null);
              setNotice(null);
            }}
          >
            <X size={13} />
          </button>
        </div>
      )}

      {tab === "catalog" && (
        <div className="view-stack">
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

          {filteredCatalog.length === 0 ? (
            <div className="empty-capsule">
              <CloudOff size={24} className="empty-capsule__icon" aria-hidden="true" />
              <div className="empty-capsule__title">
                {snapshot.catalog.length === 0
                  ? "No marketplace packages loaded"
                  : "No plugins in this category"}
              </div>
              <div className="empty-capsule__hint">
                {snapshot.catalogError || "Press Refresh to sync the official plugin catalog."}
              </div>
              <button
                type="button"
                className="pill-btn pill-btn--accent pill-btn--sm"
                disabled={busyId === "refresh"}
                onClick={() => void runAction("refresh", onRefreshCatalog, "Plugin catalog refreshed")}
              >
                <RefreshCw size={13} className={busyId === "refresh" ? "spin-icon" : ""} />
                <span>Retry Sync</span>
              </button>
            </div>
          ) : (
            <div className="plugin-grid">
              {filteredCatalog.map((entry) => {
                const m = entry.manifest;
                const isBusy = busyId === m.id;
                const primaryApp = m.contributions.apps?.[0];
                const runtimeTag = primaryApp
                  ? "In-App Sandbox"
                  : m.entry
                    ? "Sandboxed Worker"
                    : "Zero-JS Pack";
                const sizeLabel = formatBytesShort(entry.packageSize);
                const dlCount = entry.downloads ?? 0;
                return (
                  <article key={m.id} className="glass-raised plugin-card">
                    <div className="plugin-card__body">
                      <div className="plugin-card__head">
                        <span className="plugin-card__title">
                          <span className="accent-icon" aria-hidden="true">
                            {categoryIcon(m.category, primaryApp?.icon)}
                          </span>
                          <span>{m.name}</span>
                        </span>
                        <span className="provider-pill provider-pill--accent">
                          <ShieldCheck size={11} aria-hidden="true" />
                          <span>Official</span>
                        </span>
                      </div>

                      <div className="plugin-card__meta mono-num">
                        v{m.version} · {runtimeTag}
                        {sizeLabel ? ` · ${sizeLabel}` : ""}
                        {dlCount > 0 ? ` · ${dlCount.toLocaleString()} installs` : ""}
                      </div>

                      <p className="plugin-card__desc">{m.description}</p>

                      <div className="plugin-perm-tags">
                        {m.permissions.map((perm) => (
                          <span key={perm} className="plugin-perm-tag">
                            {PERMISSION_DESCRIPTIONS[perm]?.label ?? perm}
                          </span>
                        ))}
                      </div>
                    </div>

                    <div className="plugin-card__actions">
                      {entry.installed ? (
                        <>
                          {primaryApp && entry.enabled && (
                            <button
                              type="button"
                              className="pill-btn pill-btn--accent pill-btn--sm"
                              onClick={() => onLaunchApp(m.id, primaryApp.id)}
                            >
                              <Play size={12} fill="currentColor" />
                              <span>Open {primaryApp.title}</span>
                            </button>
                          )}
                          {entry.updateAvailable && (
                            <button
                              type="button"
                              className="pill-btn pill-btn--accent pill-btn--sm"
                              disabled={isBusy}
                              onClick={() => requestOfficialInstall(entry)}
                            >
                              <Download size={12} />
                              <span>{isBusy ? "Updating…" : `Update v${m.version}`}</span>
                            </button>
                          )}
                          <button
                            type="button"
                            className="pill-btn pill-btn--sm"
                            onClick={() => setTab("installed")}
                          >
                            <CheckCircle2 size={12} />
                            <span>{entry.enabled ? "Installed" : "Disabled"}</span>
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="pill-btn pill-btn--accent pill-btn--sm"
                          disabled={isBusy}
                          onClick={() => requestOfficialInstall(entry)}
                        >
                          <Download size={12} />
                          <span>{isBusy ? "Installing…" : "Install"}</span>
                        </button>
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
          {snapshot.installed.length === 0 ? (
            <div className="empty-capsule">
              <Puzzle size={24} className="empty-capsule__icon" aria-hidden="true" />
              <div className="empty-capsule__title">No plugins installed yet</div>
              <div className="empty-capsule__hint">
                Install verified packages from Official Catalog or import a local .cadence-plugin file.
              </div>
              <button
                type="button"
                className="pill-btn pill-btn--accent pill-btn--sm"
                onClick={() => setTab("catalog")}
              >
                Browse Catalog
              </button>
            </div>
          ) : (
            snapshot.installed.map((rec) => {
              const m = rec.manifest;
              const draft = getDraft(rec);
              const isBusy = busyId === m.id;
              return (
                <div key={m.id} className="glass-raised plugin-card">
                  <div className="plugin-installed-head">
                    <div className="plugin-installed-copy">
                      <div className="plugin-installed-title-row">
                        <strong className="plugin-installed-name">{m.name}</strong>
                        <span className="mono-num plugin-installed-ver">v{m.version}</span>
                        {m.official && (
                          <span className="provider-pill provider-pill--accent">Official</span>
                        )}
                        <span className="provider-pill">{rec.source}</span>
                      </div>
                      <p className="plugin-card__desc plugin-card__desc--compact">{m.description}</p>
                      {rec.error && (
                        <div className="inline-error-text">Error: {rec.error}</div>
                      )}
                    </div>

                    <div className="plugin-card__actions">
                      {rec.enabled &&
                        (m.contributions.apps || []).map((app) => (
                          <button
                            key={app.id}
                            type="button"
                            className="pill-btn pill-btn--accent pill-btn--sm"
                            onClick={() => onLaunchApp(m.id, app.id)}
                          >
                            <Play size={12} fill="currentColor" />
                            <span>Open {app.title}</span>
                          </button>
                        ))}

                      <button
                        type="button"
                        className={`pill-btn pill-btn--sm ${rec.enabled ? "pill-btn--accent" : ""}`}
                        disabled={isBusy}
                        onClick={() =>
                          void runAction(
                            m.id,
                            () => onSetEnabled(m.id, !rec.enabled),
                            `${m.name} ${rec.enabled ? "disabled" : "enabled"}`,
                          )
                        }
                      >
                        <Power size={12} />
                        <span>{rec.enabled ? "Enabled" : "Disabled"}</span>
                      </button>

                      <button
                        type="button"
                        className="pill-btn pill-btn--ghost pill-btn--sm"
                        disabled={isBusy}
                        aria-label={`Uninstall ${m.name}`}
                        onClick={() =>
                          void runAction(m.id, () => onUninstall(m.id), `Uninstalled ${m.name}`)
                        }
                      >
                        <Trash2 size={12} />
                        <span>Remove</span>
                      </button>
                    </div>
                  </div>

                  {m.settingsSchema.length > 0 && (
                    <div className="plugin-settings-box">
                      {m.settingsSchema.map((field) => {
                        const val = draft[field.key] ?? field.default;
                        return field.type === "boolean" ? (
                          <div key={field.key} className="plugin-settings-toggle">
                            <div>
                              <div className="plugin-settings-label">{field.label}</div>
                              {field.description && (
                                <div className="field-hint">{field.description}</div>
                              )}
                            </div>
                            <CadenceSwitch
                              size="sm"
                              checked={Boolean(val)}
                              onChange={(next) => setDraftField(rec, field.key, next)}
                              ariaLabel={field.label}
                            />
                          </div>
                        ) : (
                          <label key={field.key} className="field-stack">
                            <span className="plugin-settings-label">{field.label}</span>
                            <input
                              type={field.type === "password" ? "password" : "text"}
                              className="cadence-input"
                              value={String(val ?? "")}
                              placeholder={field.placeholder || ""}
                              spellCheck={false}
                              onChange={(e) => setDraftField(rec, field.key, e.target.value)}
                            />
                            {field.description && (
                              <span className="field-hint">{field.description}</span>
                            )}
                          </label>
                        );
                      })}
                      <div className="plugin-card__actions">
                        <button
                          type="button"
                          className="pill-btn pill-btn--accent pill-btn--sm"
                          disabled={isBusy}
                          onClick={() =>
                            void runAction(
                              m.id,
                              () => onUpdateSettings(m.id, draft),
                              `Saved settings for ${m.name}`,
                            )
                          }
                        >
                          Save Settings
                        </button>
                        {m.id === "cadence.local-library" && rec.enabled && (
                          <button
                            type="button"
                            className="pill-btn pill-btn--sm"
                            disabled={scanningLocal}
                            onClick={() => void handleScanLocal()}
                          >
                            <RefreshCw size={12} className={scanningLocal ? "spin-icon" : ""} />
                            <span>{scanningLocal ? "Scanning…" : "Scan Folder"}</span>
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              );
            })
          )}

          {localLibInstalled && localTracks.length > 0 && (
            <div className="glass-raised panel-card panel-card--stack">
              <div className="panel-card__head">
                <strong className="panel-card__title">
                  Local Library ({localTracks.length} tracks)
                </strong>
                <button
                  type="button"
                  className="pill-btn pill-btn--accent pill-btn--sm"
                  onClick={() => onPlayLocalTracks(localTracks, 0)}
                >
                  <Play size={12} fill="currentColor" />
                  <span>Play All</span>
                </button>
              </div>
              <div className="local-tracks-list">
                {localTracks.slice(0, 100).map((t, idx) => (
                  <button
                    key={t.id}
                    type="button"
                    className="local-track-btn"
                    onClick={() => onPlayLocalTracks(localTracks, idx)}
                  >
                    <span className="local-track-btn__meta">
                      <strong>{t.title}</strong> · <span className="local-track-btn__artist">{t.artist}</span>
                    </span>
                    <span className="mono-num local-track-btn__tag">
                      {t.platform || "LOCAL"}
                    </span>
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
            <div className="panel-card__title-line">
              <Upload size={15} className="accent-icon" aria-hidden="true" />
              <span className="panel-card__title">Install Package or Manifest</span>
            </div>
            <p className="panel-card__hint">
              Import a zipped <code>.cadence-plugin</code> archive or a standalone <code>.json</code> theme, shader, or EQ pack.
            </p>
            <input
              ref={fileInputRef}
              type="file"
              accept=".cadence-plugin,.zip,.json"
              className="visually-hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (file) void handleFilePicked(file);
              }}
            />
            <div className="panel-card__footer">
              <button
                type="button"
                className="pill-btn pill-btn--accent pill-btn--sm"
                disabled={busyId === "import-package"}
                onClick={() => fileInputRef.current?.click()}
              >
                <Upload size={13} />
                <span>Choose Package…</span>
              </button>
            </div>
          </div>

          <div className="glass-raised panel-card panel-card--stack">
            <div className="panel-card__title-line">
              <FolderOpen size={15} className="accent-icon" aria-hidden="true" />
              <span className="panel-card__title">Load Developer Folder</span>
            </div>
            <p className="panel-card__hint">
              Point to a local directory containing <code>cadence-plugin.json</code> to test your plugin live.
            </p>
            <input
              type="text"
              className="cadence-input"
              value={devFolderInput}
              onChange={(e) => setDevFolderInput(e.target.value)}
              placeholder={String.raw`C:\Projects\my-cadence-plugin`}
              spellCheck={false}
              aria-label="Developer plugin folder path"
            />
            <div className="panel-card__footer">
              <button
                type="button"
                className="pill-btn pill-btn--sm"
                disabled={!devFolderInput.trim() || busyId === "import-folder"}
                onClick={() => void handleInspectFolder()}
              >
                <FolderOpen size={13} />
                <span>Load Folder</span>
              </button>
            </div>
          </div>

          <div className="glass-raised panel-card panel-card--stack">
            <div className="panel-card__title-line">
              <Globe size={15} className="accent-icon" aria-hidden="true" />
              <span className="panel-card__title">Catalog Endpoint</span>
            </div>
            <p className="panel-card__hint">
              Leave empty to use the official marketplace, or enter a custom HTTPS catalog URL.
            </p>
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
                  const trimmed = catalogUrlDraft.trim();
                  if (trimmed && !sanitizeExternalUrl(trimmed, { allowHttp: false })) {
                    setError("Custom marketplace catalog URL must be a valid https:// URL.");
                    return;
                  }
                  void runAction(
                    "catalog-url",
                    () => onSetCatalogUrl(trimmed),
                    trimmed
                      ? "Custom marketplace catalog URL saved"
                      : "Using Cadence Official Marketplace",
                  );
                }}
              >
                Save Endpoint
              </button>
              {catalogUrlDraft.trim() && (
                <button
                  type="button"
                  className="pill-btn pill-btn--ghost pill-btn--sm"
                  disabled={busyId === "catalog-url"}
                  onClick={() => {
                    setCatalogUrlDraft("");
                    void runAction(
                      "catalog-url",
                      () => onSetCatalogUrl(""),
                      "Reset to Cadence Official Marketplace",
                    );
                  }}
                >
                  Reset
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {consent && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="plugin-consent-title"
          onClick={() => setConsent(null)}
        >
          <div
            className="glass-panel glass-panel--solid modal-dialog account-modal"
            onClick={(e) => e.stopPropagation()}
          >
            <header className="account-modal__header">
              <div className="account-modal__title-group">
                <span className="account-modal__icon" aria-hidden="true">
                  <ShieldCheck size={18} />
                </span>
                <div>
                  <h2 id="plugin-consent-title" className="account-modal__title">
                    Approve Permissions
                  </h2>
                  <p className="account-modal__subtitle">
                    {`${consent.manifest.name} v${consent.manifest.version}`}
                  </p>
                </div>
              </div>
              <button
                type="button"
                className="icon-circle icon-circle--sm"
                aria-label="Cancel plugin install"
                onClick={() => setConsent(null)}
              >
                <X size={15} />
              </button>
            </header>

            <div className="account-modal__body">
              <p className="panel-card__hint">
                Plugins run in an isolated sandbox without access to your account keys or arbitrary files.
              </p>

              <div className="plugin-perm-list">
                {consent.manifest.permissions.length === 0 ? (
                  <div className="plugin-perm-card">
                    <div className="plugin-perm-card__label">No elevated permissions requested</div>
                    <div className="plugin-perm-card__detail">
                      This plugin does not request network, storage, or playback control capabilities.
                    </div>
                  </div>
                ) : (
                  consent.manifest.permissions.map((perm) => {
                    const info = PERMISSION_DESCRIPTIONS[perm];
                    return (
                      <div
                        key={perm}
                        className={`plugin-perm-card ${info?.sensitive ? "plugin-perm-card--sensitive" : ""}`}
                      >
                        <div className="plugin-perm-card__label">{info?.label ?? perm}</div>
                        <div className="plugin-perm-card__detail">
                          {info?.detail ?? "Capability requested by plugin manifest."}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>

              <div className="modal-footer-actions">
                <button type="button" className="pill-btn" onClick={() => setConsent(null)}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="pill-btn pill-btn--accent"
                  onClick={() => void confirmConsent()}
                >
                  Approve &amp; Install
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
});
