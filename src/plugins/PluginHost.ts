import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime, PlaybackStream, Track } from "../api/bridge";
import type { PluginDspFilterSpec } from "../audio/AudioEngine";
import type { PluginEqPreset } from "../views/EqualizerView";
export type { PluginEqPreset };
import { SHADER_PRESETS, setPluginShaderPresets, type ShaderPreset } from "../shaders/presets";
import { setPluginThemes } from "../themes/themes";
import { resolvePluginAssetUrl } from "./cssSanitizer";
import { EMPTY_USER_UI_OVERRIDES, PLUGINS_ENABLED, type InstalledPluginRecord, type OfficialCatalogEntry, type OfficialCatalogResponse, type PluginAppContribution, type PluginCommandContribution, type PluginHttpRequest, type PluginHttpResponse, type PluginManifest, type PluginProviderContribution, type PluginUiSkinContribution, type PluginWidgetContribution, type UserUiCustomizationState } from "./types";

type SandboxInstance = InstanceType<typeof import("./PluginWorkerSandbox")["PluginWorkerSandbox"]>;
export const DEFAULT_MARKETPLACE_CATALOG_URL = "https://cadence-self-omega.vercel.app/api/marketplace/v1/catalog";
const UI_PREFS_KEY = "cadence.plugins.ui.v1";

export interface RegisteredPluginApp extends PluginAppContribution { pluginId: string; pluginName: string; approvedPermissions: string[]; }
export interface RegisteredPluginSkin extends PluginUiSkinContribution { key: string; pluginId: string; pluginName: string; cssText: string; active: boolean; }
export interface RegisteredPluginWidget extends PluginWidgetContribution { key: string; pluginId: string; pluginName: string; approvedPermissions: string[]; active: boolean; }
export interface PluginHostSnapshot {
  revision: number; installed: InstalledPluginRecord[]; catalog: OfficialCatalogEntry[]; catalogUrl: string; effectiveCatalogUrl: string;
  catalogSource: "live" | "bundled" | "cache" | "offline" | string; catalogSyncing: boolean; catalogError: string | null; proxyBase: string;
  eqPresets: PluginEqPreset[]; dspFilters: PluginDspFilterSpec[];
  providers: Array<PluginProviderContribution & { pluginId: string; pluginName: string }>;
  commands: Array<PluginCommandContribution & { pluginId: string; pluginName: string }>;
  apps: RegisteredPluginApp[]; uiSkins: RegisteredPluginSkin[]; widgets: RegisteredPluginWidget[];
  safeMode: boolean; userUiOverrides: UserUiCustomizationState; shaderSources: Map<string, string>; enabledCount: number;
}
interface PersistedUiPluginPrefs { activeSkins: string[]; enabledWidgets: string[]; disabledWidgets: string[]; safeMode: boolean; userUiOverrides: UserUiCustomizationState; }

const VALID_BIQUAD = new Set(["lowpass", "highpass", "bandpass", "lowshelf", "highshelf", "peaking", "notch", "allpass"]);
const bytesToB64 = (b: Uint8Array) => { let s = ""; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s); };
const emptyPrefs = (): PersistedUiPluginPrefs => ({ activeSkins: [], enabledWidgets: [], disabledWidgets: [], safeMode: false, userUiOverrides: { ...EMPTY_USER_UI_OVERRIDES } });
const objOrEmpty = <T extends object>(v: unknown): T => (v && typeof v === "object" ? (v as T) : ({} as T));
function loadUiPrefs(): PersistedUiPluginPrefs {
  try {
    const raw = typeof window !== "undefined" ? window.localStorage.getItem(UI_PREFS_KEY) : null;
    if (!raw) return emptyPrefs();
    const p = JSON.parse(raw) as Partial<PersistedUiPluginPrefs>, u = p.userUiOverrides;
    return {
      activeSkins: Array.isArray(p.activeSkins) ? p.activeSkins.map(String) : [],
      enabledWidgets: Array.isArray(p.enabledWidgets) ? p.enabledWidgets.map(String) : [],
      disabledWidgets: Array.isArray(p.disabledWidgets) ? p.disabledWidgets.map(String) : [],
      safeMode: Boolean(p.safeMode),
      userUiOverrides: { layout: objOrEmpty(u?.layout), typography: objOrEmpty(u?.typography), surface: objOrEmpty(u?.surface), tokens: objOrEmpty(u?.tokens), customCss: typeof u?.customCss === "string" ? u.customCss : "" },
    };
  } catch { return emptyPrefs(); }
}
const saveUiPrefs = (p: PersistedUiPluginPrefs) => { try { if (typeof window !== "undefined") window.localStorage.setItem(UI_PREFS_KEY, JSON.stringify(p)); } catch { /* ignore */ } };

function sameShallowArr<T extends Record<string, unknown>>(a: T[], b: T[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i], y = b[i], ks = Object.keys(x);
    if (ks.length !== Object.keys(y).length) return false;
    for (const k of ks) {
      const xv = x[k], yv = y[k];
      if (xv !== yv && !(Array.isArray(xv) && Array.isArray(yv) && xv.length === yv.length && xv.every((v, j) => v === yv[j]))) return false;
    }
  }
  return true;
}

export class PluginHost {
  private installed: InstalledPluginRecord[] = [];
  private catalog: OfficialCatalogEntry[] = [];
  private catalogUrl = "";
  private effectiveCatalogUrl = DEFAULT_MARKETPLACE_CATALOG_URL;
  private catalogSource = "offline";
  private catalogSyncing = false;
  private catalogError: string | null = null;
  private proxyBase = "";
  private sandboxes = new Map<string, SandboxInstance>();
  private sandboxSources = new Map<string, string>();
  private skinCssCache = new Map<string, string>();
  private uiPrefs: PersistedUiPluginPrefs = loadUiPrefs();
  private revisionSeq = 0;
  private catalogSyncSeq = 0;
  private listeners = new Set<() => void>();
  private remoteSyncPromise: Promise<PluginHostSnapshot> | null = null;

  private snapshot: PluginHostSnapshot = {
    revision: 0, installed: [], catalog: [], catalogUrl: "", effectiveCatalogUrl: DEFAULT_MARKETPLACE_CATALOG_URL,
    catalogSource: "offline", catalogSyncing: false, catalogError: null, proxyBase: "",
    eqPresets: [], dspFilters: [], providers: [], commands: [], apps: [], uiSkins: [], widgets: [],
    safeMode: this.uiPrefs.safeMode, userUiOverrides: this.uiPrefs.userUiOverrides, shaderSources: new Map(), enabledCount: 0,
  };

  subscribe = (fn: () => void): (() => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  private emit() { this.listeners.forEach((fn) => fn()); }
  getSnapshot = () => this.snapshot;

  async refreshLocal(opts?: { backgroundSync?: boolean }): Promise<PluginHostSnapshot> {
    if (!PLUGINS_ENABLED) {
      ++this.catalogSyncSeq; this.dispose(); this.installed = []; this.catalog = []; this.catalogSource = "disabled"; this.catalogError = null;
      this.rebuildSnapshot(); return this.snapshot;
    }
    if (!isTauriRuntime()) { this.rebuildSnapshot(); if (opts?.backgroundSync !== false) void this.syncRemoteCatalog(false); return this.snapshot; }
    const [installed, fastCat, catalogUrl, proxyBase] = await Promise.all([
      invoke<InstalledPluginRecord[]>("list_installed_plugins"),
      invoke<OfficialCatalogResponse>("get_plugin_catalog_fast"),
      invoke<string>("get_plugin_catalog_url"),
      this.proxyBase ? Promise.resolve(this.proxyBase) : invoke<string>("get_proxy_base_url").catch(() => ""),
    ]);
    this.installed = installed; this.catalog = fastCat.entries || []; this.catalogSource = fastCat.source || "bundled";
    this.effectiveCatalogUrl = fastCat.catalogUrl || DEFAULT_MARKETPLACE_CATALOG_URL; this.catalogError = fastCat.error ?? null;
    this.catalogUrl = catalogUrl; if (proxyBase) this.proxyBase = proxyBase;
    await Promise.all([this.syncWorkers(), this.loadActiveSkinStylesheets()]);
    this.rebuildSnapshot();
    if (opts?.backgroundSync) void this.syncRemoteCatalog(false);
    return this.snapshot;
  }

  async syncRemoteCatalog(force = false): Promise<PluginHostSnapshot> {
    if (!PLUGINS_ENABLED) return this.snapshot;
    if (this.remoteSyncPromise && !force) return this.remoteSyncPromise;
    const seq = ++this.catalogSyncSeq;
    let task!: Promise<PluginHostSnapshot>;
    task = (async () => {
      this.catalogSyncing = true; this.rebuildSnapshot();
      try {
        if (!isTauriRuntime()) {
          const res = await fetch(DEFAULT_MARKETPLACE_CATALOG_URL);
          if (seq !== this.catalogSyncSeq) return this.snapshot;
          if (res.ok) { const j = (await res.json()) as { plugins?: OfficialCatalogEntry[] }; if (seq === this.catalogSyncSeq) { this.catalog = Array.isArray(j.plugins) ? j.plugins : []; this.catalogSource = "live"; this.catalogError = null; } }
        } else {
          const r = await invoke<OfficialCatalogResponse>("sync_official_plugin_catalog", { force });
          if (seq !== this.catalogSyncSeq) return this.snapshot;
          if (r.entries.length > 0 || !this.catalog.length) this.catalog = r.entries;
          this.catalogSource = r.source || this.catalogSource; this.effectiveCatalogUrl = r.catalogUrl || DEFAULT_MARKETPLACE_CATALOG_URL; this.catalogError = r.error ?? null;
        }
      } catch (err) {
        if (seq === this.catalogSyncSeq && !this.catalog.length) { this.catalogSource = "offline"; this.catalogError = err instanceof Error ? err.message : String(err); }
      } finally {
        if (this.remoteSyncPromise === task && seq === this.catalogSyncSeq) { this.catalogSyncing = false; this.remoteSyncPromise = null; this.rebuildSnapshot(); }
      }
      return this.snapshot;
    })();
    return (this.remoteSyncPromise = task);
  }

  async refresh(): Promise<PluginHostSnapshot> { await this.refreshLocal({ backgroundSync: false }); return this.syncRemoteCatalog(true); }

  private async syncWorkers(): Promise<void> {
    const active = this.installed.filter((p) => p.enabled && !p.error && typeof p.entrySource === "string" && p.entrySource.trim().length > 0);
    const activeIds = new Set(active.map((p) => p.manifest.id));
    for (const [id, box] of this.sandboxes) if (!activeIds.has(id)) { box.terminate(); this.sandboxes.delete(id); this.sandboxSources.delete(id); }
    if (!active.length) return;
    const { PluginWorkerSandbox } = await import("./PluginWorkerSandbox");
    for (const p of active) {
      const pid = p.manifest.id, src = p.entrySource!;
      if (!this.sandboxes.has(pid) || this.sandboxSources.get(pid) !== src) {
        this.sandboxes.get(pid)?.terminate();
        const box = new PluginWorkerSandbox(pid, src, (req) => invoke<PluginHttpResponse>("plugin_http_fetch", { pluginId: pid, request: req }),
          (deadId, deadBox) => { if (this.sandboxes.get(deadId) === deadBox) { this.sandboxes.delete(deadId); this.sandboxSources.delete(deadId); } });
        this.sandboxes.set(pid, box); this.sandboxSources.set(pid, src);
      }
    }
  }

  private async loadActiveSkinStylesheets(): Promise<void> {
    if (!isTauriRuntime()) return;
    const valid = new Set<string>(), activeSet = new Set(this.uiPrefs.activeSkins), reads: Promise<void>[] = [];
    for (const p of this.installed) {
      if (!p.enabled || p.error || !p.approvedPermissions.includes("ui:customize")) continue;
      for (const s of p.manifest.contributions.uiSkins || []) {
        const key = `${p.manifest.id}:${s.id}`; valid.add(key);
        if (s.cssFile && activeSet.has(key) && !this.skinCssCache.has(key)) {
          reads.push(invoke<string>("read_plugin_skin_css", { pluginId: p.manifest.id, cssRelPath: s.cssFile }).then((t) => { this.skinCssCache.set(key, t); }).catch(() => { this.skinCssCache.set(key, ""); }));
        }
      }
    }
    for (const k of Array.from(this.skinCssCache.keys())) if (!valid.has(k)) this.skinCssCache.delete(k);
    if (reads.length) await Promise.all(reads);
  }

  private rebuildSnapshot(): void {
    const enabled = this.installed.filter((p) => p.enabled && !p.error);
    setPluginThemes(enabled.flatMap((p) => p.approvedPermissions.includes("themes") ? (p.manifest.contributions.themes || []).map((t) => ({ ...t, polarity: t.polarity === "light" ? "light" : "dark" })) : []));
    const shaderSources = new Map<string, string>(), shaderPresets: ShaderPreset[] = [], eqPresets: PluginEqPreset[] = [], dspFilters: PluginDspFilterSpec[] = [];
    const providers: PluginHostSnapshot["providers"] = [], commands: PluginHostSnapshot["commands"] = [], apps: RegisteredPluginApp[] = [], uiSkins: RegisteredPluginSkin[] = [], widgets: RegisteredPluginWidget[] = [];
    const activeSkins = new Set(this.uiPrefs.activeSkins), onW = new Set(this.uiPrefs.enabledWidgets), offW = new Set(this.uiPrefs.disabledWidgets), builtins = new Set(SHADER_PRESETS.map((p) => p.id));

    for (const p of enabled) {
      const c = p.manifest.contributions, pid = p.manifest.id, pname = p.manifest.name, perms = new Set(p.approvedPermissions);
      if (perms.has("shaders")) for (const sh of c.shaders || []) {
        if (!sh.id || !sh.fragmentSource || builtins.has(sh.id)) continue;
        shaderSources.set(sh.id, sh.fragmentSource);
        const cat = (["glass", "organic", "optical", "audio"].includes(sh.category) ? sh.category : "optical") as ShaderPreset["category"];
        shaderPresets.push({ id: sh.id, name: sh.name || sh.id, description: `${sh.description || "Plugin shader"} · ${pname}`, category: cat, fillScale: sh.fillScale, loadSource: () => Promise.resolve(sh.fragmentSource) });
      }
      if (perms.has("eq-presets")) for (const eq of c.eqPresets || []) if (eq.name && Array.isArray(eq.bands) && eq.bands.length === 10) eqPresets.push({ name: eq.name, bands: eq.bands, preampDb: eq.preampDb, pluginName: pname });
      if (perms.has("audio-dsp")) for (const f of c.audioDsp || []) if (VALID_BIQUAD.has(String(f.filterType)) && Number.isFinite(f.frequency)) dspFilters.push({ type: f.filterType, frequency: f.frequency, Q: typeof f.q === "number" && Number.isFinite(f.q) ? f.q : undefined, gain: typeof f.gain === "number" && Number.isFinite(f.gain) ? f.gain : undefined });
      if (perms.has("provider:search")) for (const pr of c.providers || []) providers.push({ ...pr, pluginId: pid, pluginName: pname });
      if (perms.has("commands")) for (const cmd of c.commands || []) commands.push({ ...cmd, pluginId: pid, pluginName: pname });
      if (perms.has("ui:app")) for (const a of c.apps || []) if (a.id && a.entryHtml) apps.push({ ...a, pluginId: pid, pluginName: pname, approvedPermissions: p.approvedPermissions });
      if (perms.has("ui:customize")) for (const s of c.uiSkins || []) if (s.id && s.name) { const key = `${pid}:${s.id}`; uiSkins.push({ ...s, key, pluginId: pid, pluginName: pname, cssText: this.skinCssCache.get(key) || "", active: activeSkins.has(key) }); }
      if (perms.has("ui:widget")) for (const w of c.widgets || []) if (w.id && w.entryHtml) { const key = `${pid}:${w.id}`; widgets.push({ ...w, key, pluginId: pid, pluginName: pname, approvedPermissions: p.approvedPermissions, active: offW.has(key) ? false : onW.has(key) ? true : w.defaultEnabled !== false }); }
    }
    const prev = this.snapshot;
    const reuse = <T,>(o: T[], n: T[]): T[] => sameShallowArr(o as unknown as Record<string, unknown>[], n as unknown as Record<string, unknown>[]) ? o : n;
    const sameSh = prev.shaderSources.size === shaderSources.size && Array.from(shaderSources.entries()).every(([k, v]) => prev.shaderSources.get(k) === v);
    if (!sameSh || shaderPresets.length > 0) setPluginShaderPresets(shaderPresets);
    this.snapshot = {
      revision: ++this.revisionSeq, installed: this.installed, catalog: this.catalog, catalogUrl: this.catalogUrl, effectiveCatalogUrl: this.effectiveCatalogUrl,
      catalogSource: this.catalogSource, catalogSyncing: this.catalogSyncing, catalogError: this.catalogError, proxyBase: this.proxyBase,
      eqPresets: reuse(prev.eqPresets, eqPresets), dspFilters: reuse(prev.dspFilters, dspFilters), providers: reuse(prev.providers, providers),
      commands: reuse(prev.commands, commands), apps: reuse(prev.apps, apps), uiSkins: reuse(prev.uiSkins, uiSkins), widgets: reuse(prev.widgets, widgets),
      safeMode: this.uiPrefs.safeMode, userUiOverrides: this.uiPrefs.userUiOverrides, shaderSources: sameSh ? prev.shaderSources : shaderSources, enabledCount: enabled.length,
    };
    this.emit();
  }

  private async mutateLocal(cmd: string, args: Record<string, unknown>) { if (!PLUGINS_ENABLED || !isTauriRuntime()) return; await invoke(cmd, args); await this.refreshLocal({ backgroundSync: false }); }

  async installOfficial(pluginId: string, approvedPermissions: string[]): Promise<void> {
    if (!PLUGINS_ENABLED || !isTauriRuntime()) return;
    const rec = await invoke<InstalledPluginRecord>("install_official_plugin", { pluginId, approvedPermissions });
    if (rec?.approvedPermissions.includes("ui:customize") && rec.manifest.contributions.uiSkins?.length === 1 && !(rec.manifest.contributions.apps?.length)) {
      const key = `${rec.manifest.id}:${rec.manifest.contributions.uiSkins[0].id}`;
      if (!this.uiPrefs.activeSkins.includes(key)) { this.uiPrefs = { ...this.uiPrefs, safeMode: false, activeSkins: [...this.uiPrefs.activeSkins, key] }; saveUiPrefs(this.uiPrefs); }
    }
    await this.refreshLocal({ backgroundSync: false });
  }

  installPackageBytes = (b: Uint8Array, approvedPermissions: string[]) => this.mutateLocal("install_plugin_package_b64", { dataB64: bytesToB64(b), approvedPermissions });
  installFromFolder = (folderPath: string, approvedPermissions: string[]) => this.mutateLocal("install_plugin_from_folder", { folderPath, approvedPermissions });
  updateSettings = (pluginId: string, settings: Record<string, unknown>) => this.mutateLocal("update_plugin_settings", { pluginId, settings });
  updatePermissions = (pluginId: string, approvedPermissions: string[]) => this.mutateLocal("update_plugin_permissions", { pluginId, approvedPermissions });
  async setCatalogUrl(url: string) { await this.mutateLocal("set_plugin_catalog_url", { url }); void this.syncRemoteCatalog(true); }

  setSkinActive(skinKey: string, active: boolean): void {
    const next = new Set(this.uiPrefs.activeSkins);
    if (active) next.add(skinKey); else next.delete(skinKey);
    this.uiPrefs = { ...this.uiPrefs, safeMode: active ? false : this.uiPrefs.safeMode, activeSkins: Array.from(next) };
    saveUiPrefs(this.uiPrefs);
    if (active && !this.skinCssCache.has(skinKey)) void this.loadActiveSkinStylesheets().then(() => this.rebuildSnapshot());
    this.rebuildSnapshot();
  }

  setWidgetActive(widgetKey: string, active: boolean): void {
    const on = new Set(this.uiPrefs.enabledWidgets), off = new Set(this.uiPrefs.disabledWidgets);
    if (active) { off.delete(widgetKey); on.add(widgetKey); } else { on.delete(widgetKey); off.add(widgetKey); }
    this.uiPrefs = { ...this.uiPrefs, enabledWidgets: Array.from(on), disabledWidgets: Array.from(off), safeMode: active ? false : this.uiPrefs.safeMode };
    saveUiPrefs(this.uiPrefs); this.rebuildSnapshot();
  }

  setSafeMode(enabled: boolean) { if (this.uiPrefs.safeMode !== enabled) { this.uiPrefs = { ...this.uiPrefs, safeMode: enabled }; saveUiPrefs(this.uiPrefs); this.rebuildSnapshot(); } }

  updateUserUiOverrides(patch: Partial<UserUiCustomizationState>): void {
    const c = this.uiPrefs.userUiOverrides;
    this.uiPrefs = {
      ...this.uiPrefs, safeMode: false,
      userUiOverrides: { layout: patch.layout ? { ...c.layout, ...patch.layout } : c.layout, typography: patch.typography ? { ...c.typography, ...patch.typography } : c.typography, surface: patch.surface ? { ...c.surface, ...patch.surface } : c.surface, tokens: patch.tokens ? { ...c.tokens, ...patch.tokens } : c.tokens, customCss: typeof patch.customCss === "string" ? patch.customCss : c.customCss },
    };
    saveUiPrefs(this.uiPrefs); this.rebuildSnapshot();
  }

  resetUserUiOverrides() { this.uiPrefs = { ...this.uiPrefs, userUiOverrides: { ...EMPTY_USER_UI_OVERRIDES } }; saveUiPrefs(this.uiPrefs); this.rebuildSnapshot(); }
  previewUrlFor = (pluginId: string, rel?: string | null) => rel && this.proxyBase ? resolvePluginAssetUrl(this.proxyBase, pluginId, rel, "plugin-preview") || "" : "";
  assetUrlFor = (pluginId: string, rel?: string | null) => rel && this.proxyBase ? resolvePluginAssetUrl(this.proxyBase, pluginId, rel, "plugin-app") || "" : "";
  pickLocalFolder = (title?: string) => isTauriRuntime() ? invoke<string | null>("pick_local_folder", { title: title ?? null }) : Promise.resolve(null);
  exportSkinPackage = async (manifestJson: string, cssText: string, suggestedName?: string) => { if (!PLUGINS_ENABLED || !isTauriRuntime()) throw new Error("Exporting skin packages requires the Cadence desktop app."); return invoke<string | null>("export_plugin_skin_package", { manifestJson, cssText, suggestedName: suggestedName ?? null }); };
  inspectPackageBytes = async (b: Uint8Array) => { if (!PLUGINS_ENABLED || !isTauriRuntime()) throw new Error("Plugin inspection requires the Cadence desktop app."); return invoke<PluginManifest>("inspect_plugin_package_b64", { dataB64: bytesToB64(b) }); };
  inspectLocalFolder = async (folderPath: string) => { if (!PLUGINS_ENABLED || !isTauriRuntime()) throw new Error("Plugin inspection requires the Cadence desktop app."); return invoke<PluginManifest>("inspect_plugin_folder", { folderPath }); };

  async uninstall(pluginId: string): Promise<void> {
    if (!PLUGINS_ENABLED || !isTauriRuntime()) return;
    this.sandboxes.get(pluginId)?.terminate(); this.sandboxes.delete(pluginId); this.sandboxSources.delete(pluginId);
    const keep = (arr: string[]) => arr.filter((k) => !k.startsWith(`${pluginId}:`));
    const s = keep(this.uiPrefs.activeSkins), on = keep(this.uiPrefs.enabledWidgets), off = keep(this.uiPrefs.disabledWidgets);
    if (s.length !== this.uiPrefs.activeSkins.length || on.length !== this.uiPrefs.enabledWidgets.length || off.length !== this.uiPrefs.disabledWidgets.length) {
      this.uiPrefs = { ...this.uiPrefs, activeSkins: s, enabledWidgets: on, disabledWidgets: off }; saveUiPrefs(this.uiPrefs);
    }
    await this.mutateLocal("uninstall_plugin", { pluginId });
  }

  async setEnabled(pluginId: string, enabled: boolean): Promise<void> {
    if (!PLUGINS_ENABLED || !isTauriRuntime()) return;
    if (!enabled) { this.sandboxes.get(pluginId)?.terminate(); this.sandboxes.delete(pluginId); this.sandboxSources.delete(pluginId); }
    await this.mutateLocal("set_plugin_enabled", { pluginId, enabled });
  }

  storageGet = async (pluginId: string) => { if (!PLUGINS_ENABLED || !isTauriRuntime()) return {}; const v = await invoke<unknown>("plugin_storage_get", { pluginId }); return v && typeof v === "object" ? (v as Record<string, unknown>) : {}; };
  storageSet = async (pluginId: string, data: unknown) => { if (PLUGINS_ENABLED && isTauriRuntime()) await invoke("plugin_storage_set", { pluginId, data }); };
  httpFetch = async (pluginId: string, request: PluginHttpRequest) => { if (!PLUGINS_ENABLED || !isTauriRuntime()) throw new Error("Plugin network proxy requires the Cadence desktop app."); return invoke<PluginHttpResponse>("plugin_http_fetch", { pluginId, request }); };
  async ensureProxyBase(): Promise<string> {
    if (this.proxyBase || !isTauriRuntime()) return this.proxyBase;
    const base = await invoke<string>("get_proxy_base_url");
    if (base) { this.proxyBase = base; this.rebuildSnapshot(); }
    return base;
  }
  scanLocalLibrary = (query?: string) => PLUGINS_ENABLED && isTauriRuntime() ? invoke<Track[]>("scan_local_library_tracks", { query: query?.trim() || null }) : Promise.resolve([]);

  async testWorkerConnection(pluginId: string, settingsOverride?: Record<string, unknown>) {
    const rec = this.installed.find((p) => p.manifest.id === pluginId && p.enabled && !p.error), box = this.sandboxes.get(pluginId);
    if (!rec || !box) throw new Error(`Enable '${pluginId}' first before testing connection.`);
    return box.testConnection(settingsOverride ?? rec.settings);
  }

  async searchWorkerProviders(query: string): Promise<Track[]> {
    if (!PLUGINS_ENABLED || !query.trim() || !this.sandboxes.size) return [];
    const eligible = this.installed.filter((p) => p.enabled && !p.error && this.sandboxes.has(p.manifest.id) && p.approvedPermissions.includes("provider:search"));
    if (!eligible.length) return [];
    const proxyBase = eligible.some((p) => p.approvedPermissions.includes("network:local")) ? await this.ensureProxyBase().catch(() => "") : "";
    return (await Promise.all(eligible.map((p) => this.sandboxes.get(p.manifest.id)!.search(query, p.settings, { allowLocalArtwork: p.approvedPermissions.includes("network:local"), proxyBase }).catch(() => [] as Track[])))).flat();
  }

  async resolvePluginTrackStream(track: Track): Promise<PlaybackStream> {
    if (!PLUGINS_ENABLED || !isTauriRuntime()) throw new Error("Plugin playback requires the Cadence desktop app.");
    const idx = track.sourceId.indexOf(":"); if (idx <= 0) throw new Error("Invalid plugin track source identifier.");
    const pluginId = track.sourceId.slice(0, idx), rec = this.installed.find((p) => p.manifest.id === pluginId && p.enabled && !p.error), box = this.sandboxes.get(pluginId);
    if (!rec || !box) throw new Error(`Plugin '${pluginId}' is not active.`);
    if (!rec.approvedPermissions.includes("provider:stream")) throw new Error(`Plugin '${rec.manifest.name}' lacks 'provider:stream' permission.`);
    const resolved = await box.resolveStream(track, rec.settings);
    if (!resolved?.url) throw new Error(`Plugin '${rec.manifest.name}' returned no stream URL.`);
    const br = Number(resolved.bitrate);
    return invoke<PlaybackStream>("register_plugin_stream", { pluginId, url: resolved.url, mimeType: resolved.mimeType ?? null, bitrate: resolved.bitrate != null && Number.isFinite(br) && br >= 0 ? Math.round(br) : null, qualityLabel: resolved.qualityLabel ?? null, title: track.title, artist: track.artist });
  }

  dispose() { this.sandboxes.forEach((b) => b.terminate()); this.sandboxes.clear(); this.sandboxSources.clear(); }
}

export const pluginHost = new PluginHost();
