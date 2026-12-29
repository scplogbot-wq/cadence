import { memo, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, Download, FolderOpen, Layers, Play, Power, RefreshCw, ShieldCheck, Sliders, Trash2, Wifi, X } from "lucide-react";
import { useConfirmAction } from "../hooks/useConfirmAction";
import { useDialogFocus } from "../hooks/useDialogFocus";
import { CadenceSwitch } from "./CadenceControls";
import { renderPluginAppIcon } from "../plugins/icons";
import { pluginHost, type PluginHostSnapshot } from "../plugins/PluginHost";
import { type InstalledPluginRecord, type OfficialCatalogEntry, PERMISSION_DESCRIPTIONS, type PluginManifest } from "../plugins/types";

export interface PluginDetailSheetProps {
  manifest: PluginManifest; catalogEntry?: OfficialCatalogEntry; installed?: InstalledPluginRecord;
  snapshot: PluginHostSnapshot; busy: boolean; onClose: () => void;
  onInstallOfficial: (id: string, perms: string[]) => Promise<void>;
  onUninstall: (id: string) => Promise<boolean>;
  onSetEnabled: (id: string, en: boolean) => Promise<void>;
  onUpdateSettings: (id: string, s: Record<string, unknown>) => Promise<void>;
  onUpdatePermissions: (id: string, p: string[]) => Promise<void>;
  onLaunchApp: (pid: string, aid: string) => void;
  onToggleSkin: (k: string, a: boolean) => void; onToggleWidget: (k: string, a: boolean) => void;
  onScanLocalLibrary?: () => Promise<void>; scanningLocal?: boolean;
}

const fmtBytes = (b?: number) => (!b || b <= 0 ? "" : b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1048576).toFixed(2)} MB`);
const initSettings = (m: PluginManifest, inst?: InstalledPluginRecord) => {
  const base: Record<string, unknown> = {};
  for (const f of m.settingsSchema) base[f.key] = f.default;
  return { ...base, ...(inst?.settings ?? {}) };
};

export const PluginDetailSheet = memo(function PluginDetailSheet({
  manifest, catalogEntry, installed, snapshot, busy, onClose, onInstallOfficial, onUninstall, onSetEnabled,
  onUpdateSettings, onUpdatePermissions, onLaunchApp, onToggleSkin, onToggleWidget, onScanLocalLibrary, scanningLocal = false,
}: PluginDetailSheetProps) {
  const target = catalogEntry?.updateAvailable ? catalogEntry.manifest : manifest;
  const displayPerms = useMemo(() => Array.from(new Set([...manifest.permissions, ...target.permissions])), [manifest.permissions, target.permissions]);
  const newPerms = useMemo(() => {
    if (!catalogEntry?.updateAvailable) return new Set<string>();
    const cur = new Set(manifest.permissions);
    return new Set(target.permissions.filter((p) => !cur.has(p)));
  }, [catalogEntry?.updateAvailable, manifest.permissions, target.permissions]);

  const [selectedPerms, setSelectedPerms] = useState<string[]>(() => (installed ? [...installed.approvedPermissions] : [...target.permissions]));
  const [settingsDraft, setSettingsDraft] = useState<Record<string, unknown>>(() => initSettings(manifest, installed));
  const [permDirty, setPermDirty] = useState(false);
  const [settingsDirty, setSettingsDirty] = useState(false);
  const [connTesting, setConnTesting] = useState(false);
  const [connResult, setConnResult] = useState<{ ok: boolean; detail: string } | null>(null);
  const [localMsg, setLocalMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const sheetRef = useRef<HTMLElement | null>(null), permDirtyRef = useRef(false), settingsDirtyRef = useRef(false);
  permDirtyRef.current = permDirty; settingsDirtyRef.current = settingsDirty;
  const { armedKey, confirm, clear: clearConfirm } = useConfirmAction();
  useDialogFocus(true, sheetRef);

  const approvedKey = installed ? installed.approvedPermissions.join(",") : "";
  useEffect(() => {
    clearConfirm(); permDirtyRef.current = settingsDirtyRef.current = false;
    setSelectedPerms(installed ? [...installed.approvedPermissions] : [...target.permissions]);
    setSettingsDraft(initSettings(manifest, installed)); setPermDirty(false); setSettingsDirty(false); setConnResult(null); setLocalMsg(null);
  }, [manifest.id]);
  useEffect(() => { if (!permDirtyRef.current) setSelectedPerms(installed ? [...installed.approvedPermissions] : [...target.permissions]); }, [approvedKey, Boolean(installed), target.version]);
  useEffect(() => { if (!settingsDirtyRef.current) setSettingsDraft(initSettings(manifest, installed)); }, [installed?.settings, installed?.manifest.version]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onClose(); } };
    window.addEventListener("keydown", onKey, true); return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const previewUrl = useMemo(() => pluginHost.previewUrlFor(manifest.id, manifest.previewImage), [manifest.id, manifest.previewImage, snapshot.proxyBase, snapshot.revision]);
  const pluginSkins = useMemo(() => snapshot.uiSkins.filter((s) => s.pluginId === manifest.id), [snapshot.uiSkins, manifest.id]);
  const pluginWidgets = useMemo(() => snapshot.widgets.filter((w) => w.pluginId === manifest.id), [snapshot.widgets, manifest.id]);
  const primaryApp = manifest.contributions.apps?.[0];
  const canOpenApp = Boolean(primaryApp && installed?.enabled && installed.approvedPermissions.includes("ui:app"));
  const runtimeLabel = primaryApp ? "Sandboxed Stage" : manifest.contributions.uiSkins?.length ? "UI Skin Engine" : manifest.entry ? "Sandboxed Worker" : "Zero-JS Pack";

  const handlePickFolder = async (key: string, label: string) => {
    try { const picked = await pluginHost.pickLocalFolder(`Choose ${label}`); if (picked) { setSettingsDraft((p) => ({ ...p, [key]: picked })); setSettingsDirty(true); } }
    catch (e) { setLocalMsg({ ok: false, text: e instanceof Error ? e.message : String(e) }); }
  };
  const handleTestConn = async () => {
    setConnTesting(true); setConnResult(null);
    try { if (settingsDirty) { await onUpdateSettings(manifest.id, settingsDraft); setSettingsDirty(false); } setConnResult(await pluginHost.testWorkerConnection(manifest.id, settingsDraft)); }
    catch (e) { setConnResult({ ok: false, detail: e instanceof Error ? e.message : String(e) }); }
    finally { setConnTesting(false); }
  };
  const banner = (m: { ok: boolean; text: string }) => (
    <div className={`status-banner ${m.ok ? "status-banner--ok" : "status-banner--err"}`} role={m.ok ? "status" : "alert"}>
      <span className="status-banner__row">{m.ok ? <CheckCircle2 size={14} /> : <AlertTriangle size={14} />}<span className="status-banner__text">{m.text}</span></span>
    </div>
  );

  return (
    <div className="plugin-sheet-backdrop" role="dialog" aria-modal="true" aria-labelledby="plugin-sheet-title" onClick={onClose}>
      <aside ref={sheetRef} className="plugin-sheet glass-panel glass-panel--solid" onClick={(e) => e.stopPropagation()}>
        <header className="plugin-sheet__head">
          <div className="plugin-sheet__title-wrap">
            <span className="plugin-sheet__icon" aria-hidden="true">{renderPluginAppIcon(primaryApp?.icon || (manifest.category === "ui" ? "paintbrush" : manifest.category === "audio" ? "sliders" : manifest.category === "providers" ? "hard-drive" : "sparkles"), 18)}</span>
            <div className="plugin-sheet__head-copy">
              <h2 id="plugin-sheet-title" className="plugin-sheet__title">{manifest.name}</h2>
              <div className="plugin-sheet__meta mono-num">v{manifest.version} · {runtimeLabel}{catalogEntry?.packageSize ? ` · ${fmtBytes(catalogEntry.packageSize)}` : ""}{catalogEntry?.bundled ? " · Offline Ready" : ""}</div>
            </div>
          </div>
          <button type="button" className="icon-circle icon-circle--sm" aria-label="Close plugin details" onClick={onClose}><X size={16} /></button>
        </header>

        <div className="plugin-sheet__scroll">
          {previewUrl && <div className="plugin-sheet__hero"><img src={previewUrl} alt={`${manifest.name} preview`} /></div>}
          <p className="plugin-sheet__desc">{manifest.description}</p>

          <div className="plugin-sheet__primary-bar">
            {!installed ? (
              <button type="button" className="pill-btn pill-btn--accent" disabled={busy} onClick={() => void onInstallOfficial(manifest.id, selectedPerms)}>
                <Download size={14} /><span>{busy ? "Installing…" : catalogEntry?.bundled ? "Install Instantly" : "Approve & Install"}</span>
              </button>
            ) : (<>
              {canOpenApp && primaryApp && <button type="button" className="pill-btn pill-btn--accent" onClick={() => { onClose(); onLaunchApp(manifest.id, primaryApp.id); }}><Play size={14} fill="currentColor" /><span>Open {primaryApp.title}</span></button>}
              {catalogEntry?.updateAvailable && <button type="button" className="pill-btn pill-btn--accent" disabled={busy} onClick={() => void onInstallOfficial(manifest.id, selectedPerms).then(() => { setPermDirty(false); setLocalMsg({ ok: true, text: `Updated to v${target.version}.` }); }).catch((e) => setLocalMsg({ ok: false, text: e instanceof Error ? e.message : String(e) }))}><Download size={14} /><span>Update to v{target.version}</span></button>}
              <button type="button" className={`pill-btn ${installed.enabled ? "" : "pill-btn--accent"}`} disabled={busy} onClick={() => void onSetEnabled(manifest.id, !installed.enabled)}><Power size={14} /><span>{installed.enabled ? "Disable" : "Enable"}</span></button>
              <button type="button" className={`pill-btn ${armedKey === manifest.id ? "pill-btn--danger" : ""}`} disabled={busy} aria-label={armedKey === manifest.id ? `Confirm uninstalling ${manifest.name}` : `Uninstall ${manifest.name}`} onClick={() => confirm(manifest.id, () => { void onUninstall(manifest.id).then((ok) => { if (ok) onClose(); }); })}><Trash2 size={14} aria-hidden="true" /><span>{armedKey === manifest.id ? "Confirm?" : "Uninstall"}</span></button>
            </>)}
          </div>

          {localMsg && banner(localMsg)}

          {installed && (pluginSkins.length > 0 || pluginWidgets.length > 0) && (
            <section className="plugin-sheet__section">
              <h3 className="plugin-sheet__section-title"><Layers size={14} /><span>UI Skins &amp; Chrome Widgets</span></h3>
              <div className="plugin-sheet__list">
                {pluginSkins.map((s) => (
                  <div key={s.key} className="plugin-sheet__toggle-row">
                    <div><div className="plugin-settings-label">{s.name}</div><div className="field-hint">{s.description}</div></div>
                    <CadenceSwitch size="sm" checked={s.active && !snapshot.safeMode} onChange={(n) => onToggleSkin(s.key, n)} ariaLabel={`Toggle UI skin ${s.name}`} />
                  </div>
                ))}
                {pluginWidgets.map((w) => (
                  <div key={w.key} className="plugin-sheet__toggle-row">
                    <div><div className="plugin-settings-label">{w.title}</div><div className="field-hint">Mounted in {w.slot} slot · {w.widthPx}×{w.heightPx}px</div></div>
                    <CadenceSwitch size="sm" checked={w.active && !snapshot.safeMode} onChange={(n) => onToggleWidget(w.key, n)} ariaLabel={`Toggle widget ${w.title}`} />
                  </div>
                ))}
              </div>
            </section>
          )}

          {installed && manifest.settingsSchema.length > 0 && (
            <section className="plugin-sheet__section">
              <h3 className="plugin-sheet__section-title"><Sliders size={14} /><span>Configuration</span></h3>
              <div className="plugin-sheet__list">
                {manifest.settingsSchema.map((f) => {
                  const val = settingsDraft[f.key] ?? f.default;
                  if (f.type === "boolean") return (
                    <div key={f.key} className="plugin-sheet__toggle-row">
                      <div><div className="plugin-settings-label">{f.label}</div>{f.description && <div className="field-hint">{f.description}</div>}</div>
                      <CadenceSwitch size="sm" checked={Boolean(val)} onChange={(v) => { setSettingsDraft((p) => ({ ...p, [f.key]: v })); setSettingsDirty(true); }} ariaLabel={f.label} />
                    </div>
                  );
                  return (
                    <div key={f.key} className="field-stack">
                      <label className="plugin-settings-label" htmlFor={`pf-${manifest.id}-${f.key}`}>{f.label}</label>
                      <div className="plugin-input-row">
                        <input id={`pf-${manifest.id}-${f.key}`} type={f.type === "password" ? "password" : "text"} className="cadence-input" value={String(val ?? "")} placeholder={f.placeholder || ""} spellCheck={false} onChange={(e) => { setSettingsDraft((p) => ({ ...p, [f.key]: e.target.value })); setSettingsDirty(true); }} />
                        {f.type === "folder" && <button type="button" className="pill-btn pill-btn--sm" onClick={() => void handlePickFolder(f.key, f.label)}><FolderOpen size={13} /><span>Browse…</span></button>}
                      </div>
                      {f.description && <span className="field-hint">{f.description}</span>}
                    </div>
                  );
                })}
                <div className="plugin-card__actions">
                  <button type="button" className="pill-btn pill-btn--accent pill-btn--sm" disabled={busy || !settingsDirty} onClick={() => void onUpdateSettings(manifest.id, settingsDraft).then(() => { setSettingsDirty(false); setLocalMsg({ ok: true, text: "Settings saved." }); }).catch((e) => setLocalMsg({ ok: false, text: e instanceof Error ? e.message : String(e) }))}>Save Settings</button>
                  {manifest.id === "cadence.local-library" && installed.enabled && onScanLocalLibrary && <button type="button" className="pill-btn pill-btn--sm" disabled={scanningLocal} onClick={() => void onScanLocalLibrary()}><RefreshCw size={12} className={scanningLocal ? "spin-icon" : ""} /><span>{scanningLocal ? "Scanning…" : "Scan Music Folder"}</span></button>}
                  {manifest.entry && installed.enabled && <button type="button" className="pill-btn pill-btn--sm" disabled={connTesting} onClick={() => void handleTestConn()}><Wifi size={12} /><span>{connTesting ? "Testing…" : "Test Connection"}</span></button>}
                </div>
                {connResult && banner({ ok: connResult.ok, text: connResult.detail })}
              </div>
            </section>
          )}

          <section className="plugin-sheet__section">
            <div className="plugin-sheet__section-head">
              <h3 className="plugin-sheet__section-title"><ShieldCheck size={14} /><span>Permissions ({selectedPerms.filter((p) => displayPerms.includes(p)).length}/{displayPerms.length})</span></h3>
              {installed && permDirty && <button type="button" className="pill-btn pill-btn--accent pill-btn--sm" disabled={busy} onClick={() => void onUpdatePermissions(manifest.id, selectedPerms.filter((p) => manifest.permissions.includes(p))).then(() => { setPermDirty(false); setLocalMsg({ ok: true, text: "Permissions updated." }); }).catch((e) => setLocalMsg({ ok: false, text: e instanceof Error ? e.message : String(e) }))}>Apply Changes</button>}
            </div>
            <div className="plugin-perm-list">
              {!displayPerms.length ? <div className="plugin-perm-card"><div className="plugin-perm-card__label">Zero elevated permissions</div><div className="plugin-perm-card__detail">Pure declarative pack with zero executable code.</div></div>
                : displayPerms.map((perm) => {
                  const info = PERMISSION_DESCRIPTIONS[perm];
                  return (
                    <div key={perm} className={`plugin-perm-card plugin-perm-card--interactive ${info?.sensitive ? "plugin-perm-card--sensitive" : ""}`}>
                      <div className="plugin-perm-card__copy">
                        <div className="plugin-perm-card__label"><span>{info?.label ?? perm}</span>{newPerms.has(perm) && <span className="plugin-perm-flag">New in v{target.version}</span>}{info?.sensitive && <span className="plugin-perm-flag">Sensitive</span>}</div>
                        <div className="plugin-perm-card__detail">{info?.detail ?? "Capability requested by plugin manifest."}</div>
                      </div>
                      <CadenceSwitch size="sm" checked={selectedPerms.includes(perm)} onChange={() => { setSelectedPerms((p) => (p.includes(perm) ? p.filter((x) => x !== perm) : [...p, perm])); setPermDirty(true); }} ariaLabel={`Grant ${info?.label ?? perm} permission`} />
                    </div>
                  );
                })}
            </div>
          </section>
        </div>
      </aside>
    </div>
  );
});
