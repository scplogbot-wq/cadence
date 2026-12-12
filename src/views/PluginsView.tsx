import { memo, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FolderOpen,
  Globe,
  HardDrive,
  Palette,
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
import { PluginHostSnapshot } from "../plugins/PluginHost";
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
}

type PendingConsent =
  | { kind: "official"; manifest: PluginManifest }
  | { kind: "package"; manifest: PluginManifest | null; fileName: string; bytes: Uint8Array }
  | { kind: "folder"; folderPath: string };

const CATEGORIES = [
  { id: "all", label: "All Official" },
  { id: "providers", label: "Providers & Local" },
  { id: "audio", label: "Audio & EQ" },
  { id: "visuals", label: "Themes & Shaders" },
] as const;

function categoryIcon(cat: string) {
  if (cat === "audio") return <Sliders size={15} />;
  if (cat === "visuals") return <Palette size={15} />;
  if (cat === "providers") return <HardDrive size={15} />;
  return <Puzzle size={15} />;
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
    let parsedManifest: PluginManifest | null = null;
    if (file.name.toLowerCase().endsWith(".json")) {
      try {
        parsedManifest = JSON.parse(new TextDecoder().decode(bytes)) as PluginManifest;
      } catch {
        setError("Selected .json file is not valid JSON.");
        return;
      }
    }
    setConsent({ kind: "package", manifest: parsedManifest, fileName: file.name, bytes });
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
      const perms = current.manifest?.permissions ?? [];
      await runAction(
        "import-package",
        () => onInstallPackageBytes(current.bytes, perms),
        `Installed package ${current.fileName}`,
      );
      setTab("installed");
    } else {
      await runAction(
        "import-folder",
        () => onInstallFromFolder(current.folderPath, []),
        `Loaded developer plugin from ${current.folderPath}`,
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
    <div>
      <div className="view-header">
        <div>
          <h1 className="view-title">Official Plugins & Extensions</h1>
          <p className="view-subtitle">
            Verified audio packs, shaders, themes, and sandboxed music providers with strict permission controls
          </p>
        </div>

        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button
            type="button"
            className="pill-btn"
            disabled={busyId === "refresh"}
            onClick={() => void runAction("refresh", onRefreshCatalog, "Plugin catalog refreshed")}
          >
            <RefreshCw size={14} className={busyId === "refresh" ? "spin-icon" : ""} />
            <span>Refresh</span>
          </button>
          <button
            type="button"
            className="pill-btn pill-btn--accent"
            onClick={() => setTab("import")}
          >
            <Upload size={14} />
            <span>Install Package</span>
          </button>
        </div>
      </div>

      <div className="pill-tabs" role="tablist" aria-label="Plugins sections" style={{ marginBottom: 16 }}>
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
          Import & Developer
        </button>
      </div>

      {(error || notice) && (
        <div
          className="glass-raised"
          role="status"
          style={{
            marginBottom: 16,
            padding: "12px 14px",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
            borderColor: error
              ? "color-mix(in srgb, #ef4444 45%, var(--border-soft))"
              : "color-mix(in srgb, var(--accent) 45%, var(--border-soft))",
          }}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 8, fontSize: 13 }}>
            {error ? (
              <AlertTriangle size={15} style={{ color: "#ef4444", flexShrink: 0 }} />
            ) : (
              <CheckCircle2 size={15} style={{ color: "var(--accent)", flexShrink: 0 }} />
            )}
            <span>{error || notice}</span>
          </span>
          <button
            type="button"
            className="icon-circle"
            aria-label="Dismiss message"
            style={{ width: 26, height: 26 }}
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
        <div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 16 }}>
            {CATEGORIES.map((c) => (
              <button
                key={c.id}
                type="button"
                className={`pill-btn ${category === c.id ? "pill-btn--accent" : ""}`}
                onClick={() => setCategory(c.id)}
              >
                {c.label}
              </button>
            ))}
          </div>

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fill, minmax(300px, 1fr))",
              gap: 14,
            }}
          >
            {filteredCatalog.map((entry) => {
              const m = entry.manifest;
              const isBusy = busyId === m.id;
              return (
                <article
                  key={m.id}
                  className="glass-raised plugin-card"
                  style={{
                    padding: 16,
                    display: "flex",
                    flexDirection: "column",
                    justifyContent: "space-between",
                    gap: 12,
                  }}
                >
                  <div>
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 8, fontWeight: 700, fontSize: 14.5 }}>
                        <span style={{ color: "var(--accent)" }}>{categoryIcon(m.category)}</span>
                        <span>{m.name}</span>
                      </span>
                      <span
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 4,
                          fontSize: 11,
                          fontWeight: 700,
                          padding: "2px 8px",
                          borderRadius: 9999,
                          background: "var(--accent-soft)",
                          color: "var(--accent)",
                        }}
                      >
                        <ShieldCheck size={11} />
                        Official
                      </span>
                    </div>

                    <div style={{ fontSize: 11.5, color: "var(--ink-muted)", marginTop: 3 }}>
                      v{m.version} · {m.author} · {m.entry ? "Sandboxed Worker" : "Zero-JS Declarative"}
                    </div>

                    <p style={{ fontSize: 12.5, color: "var(--ink-muted)", lineHeight: 1.48, margin: "10px 0 10px" }}>
                      {m.description}
                    </p>

                    <div style={{ display: "flex", flexWrap: "wrap", gap: 5 }}>
                      {m.permissions.map((perm) => (
                        <span
                          key={perm}
                          style={{
                            fontSize: 10.5,
                            padding: "2px 7px",
                            borderRadius: 9999,
                            background: "var(--surface-interactive)",
                            color: "var(--ink-muted)",
                          }}
                        >
                          {PERMISSION_DESCRIPTIONS[perm]?.label ?? perm}
                        </span>
                      ))}
                    </div>
                  </div>

                  <div style={{ display: "flex", gap: 8, alignItems: "center", paddingTop: 6 }}>
                    {entry.installed ? (
                      <>
                        <button
                          type="button"
                          className="pill-btn"
                          onClick={() => setTab("installed")}
                        >
                          <CheckCircle2 size={13} />
                          <span>{entry.enabled ? "Installed · Configure" : "Installed (Disabled)"}</span>
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="pill-btn pill-btn--accent"
                        disabled={isBusy}
                        onClick={() => requestOfficialInstall(entry)}
                      >
                        <Download size={13} />
                        <span>{isBusy ? "Installing…" : "Install Official Plugin"}</span>
                      </button>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        </div>
      )}

      {tab === "installed" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          {snapshot.installed.length === 0 ? (
            <div className="glass-raised" style={{ padding: 24, textAlign: "center" }}>
              <Puzzle size={26} style={{ color: "var(--ink-muted)", marginBottom: 8 }} />
              <div style={{ fontWeight: 700, fontSize: 14 }}>No plugins installed yet</div>
              <p style={{ fontSize: 12.5, color: "var(--ink-muted)", margin: "6px 0 14px" }}>
                Install verified plugins from the Official Catalog or import a local .cadence-plugin package.
              </p>
              <button type="button" className="pill-btn pill-btn--accent" onClick={() => setTab("catalog")}>
                Browse Official Catalog
              </button>
            </div>
          ) : (
            snapshot.installed.map((rec) => {
              const m = rec.manifest;
              const draft = getDraft(rec);
              const isBusy = busyId === m.id;
              return (
                <div key={m.id} className="glass-raised plugin-card" style={{ padding: 16 }}>
                  <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
                    <div>
                      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <strong style={{ fontSize: 14.5 }}>{m.name}</strong>
                        <span className="mono-num" style={{ fontSize: 11.5, color: "var(--ink-muted)" }}>
                          v{m.version}
                        </span>
                        {m.official && (
                          <span
                            style={{
                              fontSize: 10.5,
                              fontWeight: 700,
                              padding: "2px 7px",
                              borderRadius: 9999,
                              background: "var(--accent-soft)",
                              color: "var(--accent)",
                            }}
                          >
                            Official
                          </span>
                        )}
                        <span
                          style={{
                            fontSize: 10.5,
                            padding: "2px 7px",
                            borderRadius: 9999,
                            background: "var(--surface-interactive)",
                            color: "var(--ink-muted)",
                          }}
                        >
                          {rec.source}
                        </span>
                      </div>
                      <p style={{ fontSize: 12.5, color: "var(--ink-muted)", margin: "4px 0 0" }}>
                        {m.description}
                      </p>
                      {rec.error && (
                        <div style={{ fontSize: 12, color: "#ef4444", marginTop: 6 }}>
                          Error: {rec.error}
                        </div>
                      )}
                    </div>

                    <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                      <button
                        type="button"
                        className={`pill-btn ${rec.enabled ? "pill-btn--accent" : ""}`}
                        disabled={isBusy}
                        onClick={() =>
                          void runAction(
                            m.id,
                            () => onSetEnabled(m.id, !rec.enabled),
                            `${m.name} ${rec.enabled ? "disabled" : "enabled"}`,
                          )
                        }
                      >
                        <Power size={13} />
                        <span>{rec.enabled ? "Enabled" : "Disabled"}</span>
                      </button>

                      <button
                        type="button"
                        className="pill-btn"
                        disabled={isBusy}
                        aria-label={`Uninstall ${m.name}`}
                        onClick={() =>
                          void runAction(m.id, () => onUninstall(m.id), `Uninstalled ${m.name}`)
                        }
                      >
                        <Trash2 size={13} />
                        <span>Remove</span>
                      </button>
                    </div>
                  </div>

                  {m.settingsSchema.length > 0 && (
                    <div
                      style={{
                        marginTop: 14,
                        paddingTop: 14,
                        borderTop: "1px solid var(--border-soft)",
                        display: "flex",
                        flexDirection: "column",
                        gap: 10,
                      }}
                    >
                      {m.settingsSchema.map((field) => {
                        const val = draft[field.key] ?? field.default;
                        return (
                          <label key={field.key} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                            <span style={{ fontSize: 12.5, fontWeight: 600 }}>{field.label}</span>
                            {field.type === "boolean" ? (
                              <span style={{ display: "inline-flex", alignItems: "center", gap: 8, fontSize: 12, color: "var(--ink-muted)" }}>
                                <input
                                  type="checkbox"
                                  checked={Boolean(val)}
                                  onChange={(e) => setDraftField(rec, field.key, e.target.checked)}
                                  style={{ accentColor: "var(--accent)" }}
                                />
                                {field.description || "Enable option"}
                              </span>
                            ) : (
                              <>
                                <input
                                  type={field.type === "password" ? "password" : "text"}
                                  className="account-input"
                                  value={String(val ?? "")}
                                  placeholder={field.placeholder || ""}
                                  spellCheck={false}
                                  onChange={(e) => setDraftField(rec, field.key, e.target.value)}
                                />
                                {field.description && (
                                  <span style={{ fontSize: 11.5, color: "var(--ink-muted)" }}>
                                    {field.description}
                                  </span>
                                )}
                              </>
                            )}
                          </label>
                        );
                      })}
                      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 4 }}>
                        <button
                          type="button"
                          className="pill-btn pill-btn--accent"
                          disabled={isBusy}
                          onClick={() =>
                            void runAction(
                              m.id,
                              () => onUpdateSettings(m.id, draft),
                              `Saved settings for ${m.name}`,
                            )
                          }
                        >
                          Save Plugin Settings
                        </button>
                        {m.id === "cadence.local-library" && rec.enabled && (
                          <button
                            type="button"
                            className="pill-btn"
                            disabled={scanningLocal}
                            onClick={() => void handleScanLocal()}
                          >
                            <RefreshCw size={13} className={scanningLocal ? "spin-icon" : ""} />
                            <span>{scanningLocal ? "Scanning…" : "Scan & Load Folder"}</span>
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
            <div className="glass-raised" style={{ padding: 16 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10 }}>
                <strong style={{ fontSize: 14 }}>
                  Local Music Library ({localTracks.length} tracks · Direct Web Audio EQ)
                </strong>
                <button
                  type="button"
                  className="pill-btn pill-btn--accent"
                  onClick={() => onPlayLocalTracks(localTracks, 0)}
                >
                  Play All
                </button>
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 280, overflowY: "auto" }}>
                {localTracks.slice(0, 100).map((t, idx) => (
                  <button
                    key={t.id}
                    type="button"
                    className="pill-btn"
                    style={{ justifyContent: "space-between", textAlign: "left", width: "100%" }}
                    onClick={() => onPlayLocalTracks(localTracks, idx)}
                  >
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      <strong>{t.title}</strong> · <span style={{ color: "var(--ink-muted)" }}>{t.artist}</span>
                    </span>
                    <span className="mono-num" style={{ fontSize: 11, color: "var(--accent)", flexShrink: 0 }}>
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
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(290px, 1fr))", gap: 16 }}>
          <div className="glass-raised" style={{ padding: 18, display: "flex", flexDirection: "column", gap: 10 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 700, fontSize: 14 }}>
              <Upload size={15} style={{ color: "var(--accent)" }} />
              <span>Install .cadence-plugin or .json Manifest</span>
            </div>
            <p style={{ fontSize: 12.5, color: "var(--ink-muted)", margin: 0, lineHeight: 1.48 }}>
              Import a zipped <code>.cadence-plugin</code> package (with <code>cadence-plugin.json</code>) or a single declarative <code>.json</code> theme/shader/EQ pack. All packages pass zip-slip, schema, and permission verification.
            </p>
            <input
              ref={fileInputRef}
              type="file"
              accept=".cadence-plugin,.zip,.json"
              style={{ display: "none" }}
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (file) void handleFilePicked(file);
              }}
            />
            <button
              type="button"
              className="pill-btn pill-btn--accent"
              style={{ alignSelf: "flex-start" }}
              disabled={busyId === "import-package"}
              onClick={() => fileInputRef.current?.click()}
            >
              <Upload size={14} />
              <span>Choose Package File…</span>
            </button>
          </div>

          <div className="glass-raised" style={{ padding: 18, display: "flex", flexDirection: "column", gap: 10 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 700, fontSize: 14 }}>
              <FolderOpen size={15} style={{ color: "var(--accent)" }} />
              <span>Developer Mode · Load Plugin Folder</span>
            </div>
            <p style={{ fontSize: 12.5, color: "var(--ink-muted)", margin: 0, lineHeight: 1.48 }}>
              Point directly to a folder containing <code>cadence-plugin.json</code> to test and reload your own Cadence plugin locally.
            </p>
            <input
              type="text"
              className="account-input"
              value={devFolderInput}
              onChange={(e) => setDevFolderInput(e.target.value)}
              placeholder={String.raw`C:\Projects\my-cadence-plugin`}
              spellCheck={false}
            />
            <button
              type="button"
              className="pill-btn"
              style={{ alignSelf: "flex-start" }}
              disabled={!devFolderInput.trim() || busyId === "import-folder"}
              onClick={() => setConsent({ kind: "folder", folderPath: devFolderInput.trim() })}
            >
              <FolderOpen size={14} />
              <span>Load Folder</span>
            </button>
          </div>

          <div className="glass-raised" style={{ padding: 18, display: "flex", flexDirection: "column", gap: 10 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 700, fontSize: 14 }}>
              <Globe size={15} style={{ color: "var(--accent)" }} />
              <span>Remote Official Catalog URL (Optional)</span>
            </div>
            <p style={{ fontSize: 12.5, color: "var(--ink-muted)", margin: 0, lineHeight: 1.48 }}>
              Optionally sync additional official signed plugins from an HTTPS catalog JSON endpoint (SHA-256 verified on install).
            </p>
            <input
              type="url"
              className="account-input"
              value={catalogUrlDraft}
              onChange={(e) => setCatalogUrlDraft(e.target.value)}
              placeholder="https://plugins.cadence.app/catalog.json"
              spellCheck={false}
            />
            <button
              type="button"
              className="pill-btn"
              style={{ alignSelf: "flex-start" }}
              disabled={busyId === "catalog-url"}
              onClick={() =>
                void runAction(
                  "catalog-url",
                  () => onSetCatalogUrl(catalogUrlDraft.trim()),
                  catalogUrlDraft.trim() ? "Remote catalog URL saved" : "Using bundled catalog only",
                )
              }
            >
              Save Catalog URL
            </button>
          </div>
        </div>
      )}

      {consent && (
        <div
          className="account-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="plugin-consent-title"
          onClick={() => setConsent(null)}
        >
          <div
            className="glass-panel glass-panel--solid account-modal"
            style={{ maxWidth: 460 }}
            onClick={(e) => e.stopPropagation()}
          >
            <header className="account-modal__header">
              <div className="account-modal__title-group">
                <span className="account-modal__icon" aria-hidden="true">
                  <ShieldCheck size={18} />
                </span>
                <div>
                  <h2 id="plugin-consent-title" className="account-modal__title">
                    Approve Plugin Permissions
                  </h2>
                  <p className="account-modal__subtitle">
                    {consent.kind === "official"
                      ? `${consent.manifest.name} v${consent.manifest.version}`
                      : consent.kind === "package"
                        ? consent.manifest?.name || consent.fileName
                        : consent.folderPath}
                  </p>
                </div>
              </div>
              <button
                type="button"
                className="icon-circle"
                aria-label="Cancel plugin install"
                style={{ width: 32, height: 32 }}
                onClick={() => setConsent(null)}
              >
                <X size={15} />
              </button>
            </header>

            <div className="account-modal__body" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <p style={{ fontSize: 12.5, color: "var(--ink-muted)", margin: 0, lineHeight: 1.48 }}>
                Plugins run in an isolated sandbox without access to your Cadence account password, vault keys, or arbitrary system files. Review the capabilities requested below:
              </p>

              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {(consent.kind === "official"
                  ? consent.manifest.permissions
                  : consent.kind === "package" && consent.manifest
                    ? consent.manifest.permissions
                    : ["themes", "shaders", "eq-presets", "provider:search", "provider:stream"]
                ).map((perm) => {
                  const info = PERMISSION_DESCRIPTIONS[perm];
                  return (
                    <div
                      key={perm}
                      className="glass-raised"
                      style={{
                        padding: "9px 12px",
                        borderColor: info?.sensitive
                          ? "color-mix(in srgb, #f59e0b 45%, var(--border-soft))"
                          : undefined,
                      }}
                    >
                      <div style={{ fontSize: 12.5, fontWeight: 700 }}>
                        {info?.label ?? perm}
                      </div>
                      <div style={{ fontSize: 11.5, color: "var(--ink-muted)" }}>
                        {info?.detail ?? "Capability requested by plugin manifest."}
                      </div>
                    </div>
                  );
                })}
              </div>

              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 6 }}>
                <button type="button" className="pill-btn" onClick={() => setConsent(null)}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="pill-btn pill-btn--accent"
                  onClick={() => void confirmConsent()}
                >
                  Approve & Install
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
});
