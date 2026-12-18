import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime, PlaybackStream, Track } from "../api/bridge";
import type { PluginDspFilterSpec } from "../audio/AudioEngine";
import type { PluginEqPreset } from "../views/EqualizerView";
export type { PluginEqPreset };
import { SHADER_PRESETS, setPluginShaderPresets, type ShaderPreset } from "../shaders/presets";
import { setPluginThemes } from "../themes/themes";
import { resolvePluginAssetUrl } from "./cssSanitizer";
import {
  EMPTY_USER_UI_OVERRIDES,
  PLUGINS_ENABLED,
  type InstalledPluginRecord,
  type OfficialCatalogEntry,
  type OfficialCatalogResponse,
  type PluginAppContribution,
  type PluginCommandContribution,
  type PluginHttpRequest,
  type PluginHttpResponse,
  type PluginManifest,
  type PluginProviderContribution,
  type PluginUiSkinContribution,
  type PluginWidgetContribution,
  type UserUiCustomizationState,
} from "./types";

type SandboxInstance = InstanceType<typeof import("./PluginWorkerSandbox")["PluginWorkerSandbox"]>;
export const DEFAULT_MARKETPLACE_CATALOG_URL = "https://cadence-self-omega.vercel.app/api/marketplace/v1/catalog";
const UI_PREFS_STORAGE_KEY = "cadence.plugins.ui.v1";

export interface RegisteredPluginApp extends PluginAppContribution {
  pluginId: string; pluginName: string; approvedPermissions: string[];
}
export interface RegisteredPluginSkin extends PluginUiSkinContribution {
  key: string; pluginId: string; pluginName: string; cssText: string; active: boolean;
}
export interface RegisteredPluginWidget extends PluginWidgetContribution {
  key: string; pluginId: string; pluginName: string; approvedPermissions: string[]; active: boolean;
}

export interface PluginHostSnapshot {
  revision: number;
  installed: InstalledPluginRecord[];
  catalog: OfficialCatalogEntry[];
  catalogUrl: string;
  effectiveCatalogUrl: string;
  catalogSource: "live" | "bundled" | "cache" | "offline" | string;
  catalogSyncing: boolean;
  catalogError: string | null;
  proxyBase: string;
  eqPresets: PluginEqPreset[];
  dspFilters: PluginDspFilterSpec[];
  providers: Array<PluginProviderContribution & { pluginId: string; pluginName: string }>;
  commands: Array<PluginCommandContribution & { pluginId: string; pluginName: string }>;
  apps: RegisteredPluginApp[];
  uiSkins: RegisteredPluginSkin[];
  widgets: RegisteredPluginWidget[];
  safeMode: boolean;
  userUiOverrides: UserUiCustomizationState;
  shaderSources: Map<string, string>;
  enabledCount: number;
}

interface PersistedUiPluginPrefs {
  activeSkins: string[];
  enabledWidgets: string[];
  disabledWidgets: string[];
  safeMode: boolean;
  userUiOverrides: UserUiCustomizationState;
}

const VALID_BIQUAD_TYPES = new Set<string>([
  "lowpass", "highpass", "bandpass", "lowshelf", "highshelf", "peaking", "notch", "allpass",
]);

const bytesToB64 = (bytes: Uint8Array) => {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};

function loadUiPrefs(): PersistedUiPluginPrefs {
  try {
    const raw = typeof window !== "undefined" ? window.localStorage.getItem(UI_PREFS_STORAGE_KEY) : null;
    if (!raw) return { activeSkins: [], enabledWidgets: [], disabledWidgets: [], safeMode: false, userUiOverrides: { ...EMPTY_USER_UI_OVERRIDES } };
    const p = JSON.parse(raw) as Partial<PersistedUiPluginPrefs>;
    return {
      activeSkins: Array.isArray(p.activeSkins) ? p.activeSkins.map(String) : [],
      enabledWidgets: Array.isArray(p.enabledWidgets) ? p.enabledWidgets.map(String) : [],
      disabledWidgets: Array.isArray(p.disabledWidgets) ? p.disabledWidgets.map(String) : [],
      safeMode: Boolean(p.safeMode),
      userUiOverrides: {
        layout: (p.userUiOverrides?.layout && typeof p.userUiOverrides.layout === "object") ? p.userUiOverrides.layout : {},
        typography: (p.userUiOverrides?.typography && typeof p.userUiOverrides.typography === "object") ? p.userUiOverrides.typography : {},
        surface: (p.userUiOverrides?.surface && typeof p.userUiOverrides.surface === "object") ? p.userUiOverrides.surface : {},
        tokens: (p.userUiOverrides?.tokens && typeof p.userUiOverrides.tokens === "object") ? p.userUiOverrides.tokens : {},
        customCss: typeof p.userUiOverrides?.customCss === "string" ? p.userUiOverrides.customCss : "",
      },
    };
  } catch {
    return { activeSkins: [], enabledWidgets: [], disabledWidgets: [], safeMode: false, userUiOverrides: { ...EMPTY_USER_UI_OVERRIDES } };
  }
}

function saveUiPrefs(prefs: PersistedUiPluginPrefs): void {
  try {
    if (typeof window !== "undefined") window.localStorage.setItem(UI_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch { /* ignore storage quota */ }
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
    revision: 0,
    installed: [], catalog: [], catalogUrl: "", effectiveCatalogUrl: DEFAULT_MARKETPLACE_CATALOG_URL,
    catalogSource: "offline", catalogSyncing: false, catalogError: null, proxyBase: "",
    eqPresets: [], dspFilters: [], providers: [], commands: [], apps: [],
    uiSkins: [], widgets: [],
    safeMode: this.uiPrefs.safeMode,
    userUiOverrides: this.uiPrefs.userUiOverrides,
    shaderSources: new Map(), enabledCount: 0,
  };

  subscribe(fn: () => void): () => void { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  private emit(): void { this.listeners.forEach((fn) => fn()); }
  getSnapshot(): PluginHostSnapshot { return this.snapshot; }

  /**
   * Instant local-first boot & refresh (<15ms, zero network wait).
   * Optionally kicks off a non-blocking background remote catalog sync.
   */
  async refreshLocal(opts?: { backgroundSync?: boolean }): Promise<PluginHostSnapshot> {
    if (!PLUGINS_ENABLED) {
      ++this.catalogSyncSeq;
      this.dispose();
      this.installed = [];
      this.catalog = [];
      this.catalogSource = "disabled";
      this.catalogError = null;
      this.rebuildSnapshot();
      return this.snapshot;
    }
    if (!isTauriRuntime()) {
      this.rebuildSnapshot();
      if (opts?.backgroundSync !== false) void this.syncRemoteCatalog(false);
      return this.snapshot;
    }
    const [installed, fastCat, catalogUrl, proxyBase] = await Promise.all([
      invoke<InstalledPluginRecord[]>("list_installed_plugins"),
      invoke<OfficialCatalogResponse>("get_plugin_catalog_fast"),
      invoke<string>("get_plugin_catalog_url"),
      this.proxyBase ? Promise.resolve(this.proxyBase) : invoke<string>("get_proxy_base_url").catch(() => ""),
    ]);
    this.installed = installed;
    this.catalog = fastCat.entries || [];
    this.catalogSource = fastCat.source || "bundled";
    this.effectiveCatalogUrl = fastCat.catalogUrl || DEFAULT_MARKETPLACE_CATALOG_URL;
    this.catalogError = fastCat.error ?? null;
    this.catalogUrl = catalogUrl;
    if (proxyBase) this.proxyBase = proxyBase;

    await Promise.all([this.syncWorkers(), this.loadActiveSkinStylesheets()]);
    this.rebuildSnapshot();
    if (opts?.backgroundSync) void this.syncRemoteCatalog(false);
    return this.snapshot;
  }

  /**
   * Non-blocking stale-while-revalidate remote sync with 5-minute ETag cache in Rust.
   */
  async syncRemoteCatalog(force = false): Promise<PluginHostSnapshot> {
    if (!PLUGINS_ENABLED) return this.snapshot;
    if (this.remoteSyncPromise && !force) return this.remoteSyncPromise;
    const seq = ++this.catalogSyncSeq;
    let task!: Promise<PluginHostSnapshot>;
    task = (async () => {
      this.catalogSyncing = true;
      this.rebuildSnapshot();
      try {
        if (!isTauriRuntime()) {
          const res = await fetch(DEFAULT_MARKETPLACE_CATALOG_URL);
          if (seq !== this.catalogSyncSeq) return this.snapshot;
          if (res.ok) {
            const json = (await res.json()) as { plugins?: OfficialCatalogEntry[] };
            if (seq !== this.catalogSyncSeq) return this.snapshot;
            this.catalog = Array.isArray(json.plugins) ? json.plugins : [];
            this.catalogSource = "live";
            this.catalogError = null;
          }
        } else {
          const remote = await invoke<OfficialCatalogResponse>("sync_official_plugin_catalog", { force });
          if (seq !== this.catalogSyncSeq) return this.snapshot;
          if (remote.entries.length > 0 || this.catalog.length === 0) {
            this.catalog = remote.entries;
          }
          this.catalogSource = remote.source || this.catalogSource;
          this.effectiveCatalogUrl = remote.catalogUrl || DEFAULT_MARKETPLACE_CATALOG_URL;
          this.catalogError = remote.error ?? null;
        }
      } catch (err) {
        if (seq !== this.catalogSyncSeq) return this.snapshot;
        if (this.catalog.length === 0) {
          this.catalogSource = "offline";
          this.catalogError = err instanceof Error ? err.message : String(err);
        }
      } finally {
        if (this.remoteSyncPromise === task && seq === this.catalogSyncSeq) {
          this.catalogSyncing = false;
          this.remoteSyncPromise = null;
          this.rebuildSnapshot();
        }
      }
      return this.snapshot;
    })();
    this.remoteSyncPromise = task;
    return task;
  }

  /** Backwards-compatible explicit Refresh (loads local first, then force-syncs remote). */
  async refresh(): Promise<PluginHostSnapshot> {
    await this.refreshLocal({ backgroundSync: false });
    return this.syncRemoteCatalog(true);
  }

  private async syncWorkers(): Promise<void> {
    const active = this.installed.filter((p) => p.enabled && !p.error && typeof p.entrySource === "string" && p.entrySource.trim().length > 0);
    const activeIds = new Set(active.map((p) => p.manifest.id));
    for (const [id, box] of this.sandboxes) {
      if (!activeIds.has(id)) {
        box.terminate();
        this.sandboxes.delete(id);
        this.sandboxSources.delete(id);
      }
    }
    if (!active.length) return;
    const { PluginWorkerSandbox } = await import("./PluginWorkerSandbox");
    for (const p of active) {
      const pid = p.manifest.id;
      const src = p.entrySource!;
      if (!this.sandboxes.has(pid) || this.sandboxSources.get(pid) !== src) {
        this.sandboxes.get(pid)?.terminate();
        this.sandboxes.set(pid, new PluginWorkerSandbox(pid, src, (req) => invoke<PluginHttpResponse>("plugin_http_fetch", { pluginId: pid, request: req })));
        this.sandboxSources.set(pid, src);
      }
    }
  }

  private async loadActiveSkinStylesheets(): Promise<void> {
    if (!isTauriRuntime()) return;
    const validKeys = new Set<string>();
    const reads: Promise<void>[] = [];
    for (const p of this.installed) {
      if (!p.enabled || p.error || !p.approvedPermissions.includes("ui:customize")) continue;
      for (const skin of p.manifest.contributions.uiSkins || []) {
        const key = `${p.manifest.id}:${skin.id}`;
        validKeys.add(key);
        if (skin.cssFile) {
          reads.push(
            invoke<string>("read_plugin_skin_css", { pluginId: p.manifest.id, cssRelPath: skin.cssFile })
              .then((txt) => { this.skinCssCache.set(key, txt); })
              .catch(() => { this.skinCssCache.set(key, ""); }),
          );
        }
      }
    }
    for (const k of Array.from(this.skinCssCache.keys())) {
      if (!validKeys.has(k)) this.skinCssCache.delete(k);
    }
    if (reads.length) await Promise.all(reads);
  }

  private rebuildSnapshot(): void {
    const enabled = this.installed.filter((p) => p.enabled && !p.error);
    setPluginThemes(enabled.flatMap((p) =>
      p.approvedPermissions.includes("themes")
        ? (p.manifest.contributions.themes || []).map((t) => ({ ...t, polarity: t.polarity === "light" ? "light" : "dark" }))
        : [],
    ));
    const shaderSources = new Map<string, string>(), shaderPresets: ShaderPreset[] = [];
    const eqPresets: PluginEqPreset[] = [], dspFilters: PluginDspFilterSpec[] = [];
    const providers: PluginHostSnapshot["providers"] = [], commands: PluginHostSnapshot["commands"] = [];
    const apps: RegisteredPluginApp[] = [];
    const uiSkins: RegisteredPluginSkin[] = [];
    const widgets: RegisteredPluginWidget[] = [];
    const activeSkinSet = new Set(this.uiPrefs.activeSkins);
    const enabledWidgetSet = new Set(this.uiPrefs.enabledWidgets);
    const disabledWidgetSet = new Set(this.uiPrefs.disabledWidgets);
    const builtinShaderIds = new Set(SHADER_PRESETS.map((p) => p.id));

    for (const p of enabled) {
      const c = p.manifest.contributions, pid = p.manifest.id, pname = p.manifest.name;
      const perms = new Set(p.approvedPermissions);
      if (perms.has("shaders")) {
        for (const sh of c.shaders || []) {
          if (!sh.id || !sh.fragmentSource || builtinShaderIds.has(sh.id)) continue;
          shaderSources.set(sh.id, sh.fragmentSource);
          const cat = (["glass", "organic", "optical", "audio"].includes(sh.category) ? sh.category : "optical") as ShaderPreset["category"];
          const src = sh.fragmentSource;
          shaderPresets.push({ id: sh.id, name: sh.name || sh.id, description: `${sh.description || "Plugin shader"} · ${pname}`, category: cat, fillScale: sh.fillScale, loadSource: () => Promise.resolve(src) });
        }
      }
      if (perms.has("eq-presets")) {
        for (const eq of c.eqPresets || []) {
          if (eq.name && Array.isArray(eq.bands) && eq.bands.length === 10) eqPresets.push({ name: eq.name, bands: eq.bands, preampDb: eq.preampDb, pluginName: pname });
        }
      }
      if (perms.has("audio-dsp")) {
        for (const f of c.audioDsp || []) {
          if (VALID_BIQUAD_TYPES.has(String(f.filterType)) && Number.isFinite(f.frequency)) {
            dspFilters.push({
              type: f.filterType,
              frequency: f.frequency,
              Q: typeof f.q === "number" && Number.isFinite(f.q) ? f.q : undefined,
              gain: typeof f.gain === "number" && Number.isFinite(f.gain) ? f.gain : undefined,
            });
          }
        }
      }
      if (perms.has("provider:search")) {
        for (const pr of c.providers || []) providers.push({ ...pr, pluginId: pid, pluginName: pname });
      }
      if (perms.has("commands")) {
        for (const cmd of c.commands || []) commands.push({ ...cmd, pluginId: pid, pluginName: pname });
      }
      if (perms.has("ui:app")) {
        for (const app of c.apps || []) {
          if (app.id && app.entryHtml) apps.push({ ...app, pluginId: pid, pluginName: pname, approvedPermissions: p.approvedPermissions });
        }
      }
      if (perms.has("ui:customize")) {
        for (const skin of c.uiSkins || []) {
          if (!skin.id || !skin.name) continue;
          const key = `${pid}:${skin.id}`;
          uiSkins.push({
            ...skin, key, pluginId: pid, pluginName: pname,
            cssText: this.skinCssCache.get(key) || "",
            active: activeSkinSet.has(key),
          });
        }
      }
      if (perms.has("ui:widget")) {
        for (const w of c.widgets || []) {
          if (!w.id || !w.entryHtml) continue;
          const key = `${pid}:${w.id}`;
          const active = disabledWidgetSet.has(key)
            ? false
            : enabledWidgetSet.has(key)
              ? true
              : w.defaultEnabled !== false;
          widgets.push({
            ...w, key, pluginId: pid, pluginName: pname, approvedPermissions: p.approvedPermissions,
            active,
          });
        }
      }
    }
    const prev = this.snapshot;
    const reuseJson = <T,>(oldVal: T, nextVal: T): T =>
      JSON.stringify(oldVal) === JSON.stringify(nextVal) ? oldVal : nextVal;
    const sameShaderSources =
      prev.shaderSources.size === shaderSources.size &&
      Array.from(shaderSources.entries()).every(([k, v]) => prev.shaderSources.get(k) === v);
    const stableShaderSources = sameShaderSources ? prev.shaderSources : shaderSources;
    if (!sameShaderSources || shaderPresets.length > 0) {
      setPluginShaderPresets(shaderPresets);
    }
    this.snapshot = {
      revision: ++this.revisionSeq,
      installed: this.installed, catalog: this.catalog, catalogUrl: this.catalogUrl,
      effectiveCatalogUrl: this.effectiveCatalogUrl, catalogSource: this.catalogSource,
      catalogSyncing: this.catalogSyncing, catalogError: this.catalogError, proxyBase: this.proxyBase,
      eqPresets: reuseJson(prev.eqPresets, eqPresets),
      dspFilters: reuseJson(prev.dspFilters, dspFilters),
      providers: reuseJson(prev.providers, providers),
      commands: reuseJson(prev.commands, commands),
      apps: reuseJson(prev.apps, apps),
      uiSkins: reuseJson(prev.uiSkins, uiSkins),
      widgets: reuseJson(prev.widgets, widgets),
      safeMode: this.uiPrefs.safeMode,
      userUiOverrides: this.uiPrefs.userUiOverrides,
      shaderSources: stableShaderSources,
      enabledCount: enabled.length,
    };
    this.emit();
  }

  private async mutateLocal(cmd: string, args: Record<string, unknown>): Promise<void> {
    if (!PLUGINS_ENABLED || !isTauriRuntime()) return;
    await invoke(cmd, args);
    await this.refreshLocal({ backgroundSync: false });
  }

  async installOfficial(pluginId: string, approvedPermissions: string[]): Promise<void> {
    if (!PLUGINS_ENABLED || !isTauriRuntime()) return;
    const rec = await invoke<InstalledPluginRecord>("install_official_plugin", { pluginId, approvedPermissions });
    // Auto-activate the primary UI skin when installing a dedicated UI skin plugin (e.g. Hi-Fi Console)
    if (rec?.approvedPermissions.includes("ui:customize") && rec.manifest.contributions.uiSkins?.length === 1 && !(rec.manifest.contributions.apps?.length)) {
      const key = `${rec.manifest.id}:${rec.manifest.contributions.uiSkins[0].id}`;
      if (!this.uiPrefs.activeSkins.includes(key)) {
        this.uiPrefs = { ...this.uiPrefs, safeMode: false, activeSkins: [...this.uiPrefs.activeSkins, key] };
        saveUiPrefs(this.uiPrefs);
      }
    }
    await this.refreshLocal({ backgroundSync: false });
  }

  installPackageBytes(bytes: Uint8Array, approvedPermissions: string[]) {
    return this.mutateLocal("install_plugin_package_b64", { dataB64: bytesToB64(bytes), approvedPermissions });
  }
  installFromFolder(folderPath: string, approvedPermissions: string[]) {
    return this.mutateLocal("install_plugin_from_folder", { folderPath, approvedPermissions });
  }
  updateSettings(pluginId: string, settings: Record<string, unknown>) {
    return this.mutateLocal("update_plugin_settings", { pluginId, settings });
  }
  async updatePermissions(pluginId: string, approvedPermissions: string[]): Promise<void> {
    await this.mutateLocal("update_plugin_permissions", { pluginId, approvedPermissions });
  }
  async setCatalogUrl(url: string): Promise<void> {
    await this.mutateLocal("set_plugin_catalog_url", { url });
    void this.syncRemoteCatalog(true);
  }

  setSkinActive(skinKey: string, active: boolean): void {
    const next = new Set(this.uiPrefs.activeSkins);
    if (active) next.add(skinKey);
    else next.delete(skinKey);
    this.uiPrefs = { ...this.uiPrefs, safeMode: active ? false : this.uiPrefs.safeMode, activeSkins: Array.from(next) };
    saveUiPrefs(this.uiPrefs);
    this.rebuildSnapshot();
  }

  setWidgetActive(widgetKey: string, active: boolean): void {
    const nextDisabled = new Set(this.uiPrefs.disabledWidgets);
    const nextEnabled = new Set(this.uiPrefs.enabledWidgets);
    if (active) {
      nextDisabled.delete(widgetKey);
      nextEnabled.add(widgetKey);
    } else {
      nextEnabled.delete(widgetKey);
      nextDisabled.add(widgetKey);
    }
    this.uiPrefs = {
      ...this.uiPrefs,
      enabledWidgets: Array.from(nextEnabled),
      disabledWidgets: Array.from(nextDisabled),
      safeMode: active ? false : this.uiPrefs.safeMode,
    };
    saveUiPrefs(this.uiPrefs);
    this.rebuildSnapshot();
  }

  setSafeMode(enabled: boolean): void {
    if (this.uiPrefs.safeMode === enabled) return;
    this.uiPrefs = { ...this.uiPrefs, safeMode: enabled };
    saveUiPrefs(this.uiPrefs);
    this.rebuildSnapshot();
  }

  updateUserUiOverrides(patch: Partial<UserUiCustomizationState>): void {
    const cur = this.uiPrefs.userUiOverrides;
    const next: UserUiCustomizationState = {
      layout: patch.layout ? { ...cur.layout, ...patch.layout } : cur.layout,
      typography: patch.typography ? { ...cur.typography, ...patch.typography } : cur.typography,
      surface: patch.surface ? { ...cur.surface, ...patch.surface } : cur.surface,
      tokens: patch.tokens ? { ...cur.tokens, ...patch.tokens } : cur.tokens,
      customCss: typeof patch.customCss === "string" ? patch.customCss : cur.customCss,
    };
    this.uiPrefs = { ...this.uiPrefs, safeMode: false, userUiOverrides: next };
    saveUiPrefs(this.uiPrefs);
    this.rebuildSnapshot();
  }

  resetUserUiOverrides(): void {
    this.uiPrefs = { ...this.uiPrefs, userUiOverrides: { ...EMPTY_USER_UI_OVERRIDES } };
    saveUiPrefs(this.uiPrefs);
    this.rebuildSnapshot();
  }

  previewUrlFor(pluginId: string, relPath?: string | null): string {
    if (!relPath || !this.proxyBase) return "";
    return resolvePluginAssetUrl(this.proxyBase, pluginId, relPath, "plugin-preview") || "";
  }

  assetUrlFor(pluginId: string, relPath?: string | null): string {
    if (!relPath || !this.proxyBase) return "";
    return resolvePluginAssetUrl(this.proxyBase, pluginId, relPath, "plugin-app") || "";
  }

  async pickLocalFolder(title?: string): Promise<string | null> {
    if (!isTauriRuntime()) return null;
    return invoke<string | null>("pick_local_folder", { title: title ?? null });
  }

  async exportSkinPackage(manifestJson: string, cssText: string, suggestedName?: string): Promise<string | null> {
    if (!PLUGINS_ENABLED || !isTauriRuntime()) throw new Error("Exporting skin packages requires the Cadence desktop app.");
    return invoke<string | null>("export_plugin_skin_package", {
      manifestJson, cssText, suggestedName: suggestedName ?? null,
    });
  }

  async inspectPackageBytes(bytes: Uint8Array): Promise<PluginManifest> {
    if (!PLUGINS_ENABLED) throw new Error("Plugins are temporarily disabled.");
    if (!isTauriRuntime()) throw new Error("Plugin inspection requires the Cadence desktop app.");
    return invoke<PluginManifest>("inspect_plugin_package_b64", { dataB64: bytesToB64(bytes) });
  }
  async inspectLocalFolder(folderPath: string): Promise<PluginManifest> {
    if (!PLUGINS_ENABLED) throw new Error("Plugins are temporarily disabled.");
    if (!isTauriRuntime()) throw new Error("Plugin inspection requires the Cadence desktop app.");
    return invoke<PluginManifest>("inspect_plugin_folder", { folderPath });
  }
  async uninstall(pluginId: string): Promise<void> {
    if (!PLUGINS_ENABLED || !isTauriRuntime()) return;
    this.sandboxes.get(pluginId)?.terminate(); this.sandboxes.delete(pluginId); this.sandboxSources.delete(pluginId);
    const filteredSkins = this.uiPrefs.activeSkins.filter((k) => !k.startsWith(`${pluginId}:`));
    const filteredEnabledWidgets = this.uiPrefs.enabledWidgets.filter((k) => !k.startsWith(`${pluginId}:`));
    const filteredDisabledWidgets = this.uiPrefs.disabledWidgets.filter((k) => !k.startsWith(`${pluginId}:`));
    if (
      filteredSkins.length !== this.uiPrefs.activeSkins.length ||
      filteredEnabledWidgets.length !== this.uiPrefs.enabledWidgets.length ||
      filteredDisabledWidgets.length !== this.uiPrefs.disabledWidgets.length
    ) {
      this.uiPrefs = {
        ...this.uiPrefs,
        activeSkins: filteredSkins,
        enabledWidgets: filteredEnabledWidgets,
        disabledWidgets: filteredDisabledWidgets,
      };
      saveUiPrefs(this.uiPrefs);
    }
    await this.mutateLocal("uninstall_plugin", { pluginId });
  }
  async setEnabled(pluginId: string, enabled: boolean): Promise<void> {
    if (!PLUGINS_ENABLED || !isTauriRuntime()) return;
    if (!enabled) { this.sandboxes.get(pluginId)?.terminate(); this.sandboxes.delete(pluginId); this.sandboxSources.delete(pluginId); }
    await this.mutateLocal("set_plugin_enabled", { pluginId, enabled });
  }
  async storageGet(pluginId: string): Promise<Record<string, unknown>> {
    if (!PLUGINS_ENABLED || !isTauriRuntime()) return {};
    const val = await invoke<unknown>("plugin_storage_get", { pluginId });
    return val && typeof val === "object" ? (val as Record<string, unknown>) : {};
  }
  async storageSet(pluginId: string, data: unknown): Promise<void> {
    if (PLUGINS_ENABLED && isTauriRuntime()) await invoke("plugin_storage_set", { pluginId, data });
  }
  async httpFetch(pluginId: string, request: PluginHttpRequest): Promise<PluginHttpResponse> {
    if (!PLUGINS_ENABLED) throw new Error("Plugins are temporarily disabled.");
    if (!isTauriRuntime()) throw new Error("Plugin network proxy requires the Cadence desktop app.");
    return invoke<PluginHttpResponse>("plugin_http_fetch", { pluginId, request });
  }
  async ensureProxyBase(): Promise<string> {
    if (this.proxyBase) return this.proxyBase;
    if (!isTauriRuntime()) return "";
    const base = await invoke<string>("get_proxy_base_url");
    if (base) {
      this.proxyBase = base;
      this.rebuildSnapshot();
    }
    return base;
  }
  scanLocalLibrary(query?: string): Promise<Track[]> {
    if (!PLUGINS_ENABLED) return Promise.resolve([]);
    return isTauriRuntime() ? invoke<Track[]>("scan_local_library_tracks", { query: query?.trim() || null }) : Promise.resolve([]);
  }

  async testWorkerConnection(pluginId: string, settingsOverride?: Record<string, unknown>): Promise<{ ok: boolean; detail: string }> {
    const rec = this.installed.find((p) => p.manifest.id === pluginId && p.enabled && !p.error);
    const box = this.sandboxes.get(pluginId);
    if (!rec || !box) throw new Error(`Enable '${pluginId}' first before testing connection.`);
    return box.testConnection(settingsOverride ?? rec.settings);
  }

  async searchWorkerProviders(query: string): Promise<Track[]> {
    if (!PLUGINS_ENABLED || !query.trim() || !this.sandboxes.size) return [];
    const eligible = this.installed.filter((p) => p.enabled && !p.error && this.sandboxes.has(p.manifest.id) && p.approvedPermissions.includes("provider:search"));
    if (!eligible.length) return [];
    const needsProxy = eligible.some((p) => p.approvedPermissions.includes("network:local"));
    const proxyBase = needsProxy ? await this.ensureProxyBase().catch(() => "") : "";
    const tasks = eligible.map((p) =>
      this.sandboxes.get(p.manifest.id)!
        .search(query, p.settings, { allowLocalArtwork: p.approvedPermissions.includes("network:local"), proxyBase })
        .catch(() => [] as Track[]),
    );
    return (await Promise.all(tasks)).flat();
  }

  async resolvePluginTrackStream(track: Track): Promise<PlaybackStream> {
    if (!PLUGINS_ENABLED) throw new Error("Plugins are temporarily disabled.");
    if (!isTauriRuntime()) throw new Error("Plugin playback requires the Cadence desktop app.");
    const idx = track.sourceId.indexOf(":");
    if (idx <= 0) throw new Error("Invalid plugin track source identifier.");
    const pluginId = track.sourceId.slice(0, idx);
    const rec = this.installed.find((p) => p.manifest.id === pluginId && p.enabled && !p.error);
    const box = this.sandboxes.get(pluginId);
    if (!rec || !box) throw new Error(`Plugin '${pluginId}' is not active.`);
    if (!rec.approvedPermissions.includes("provider:stream")) {
      throw new Error(`Plugin '${rec.manifest.name}' lacks 'provider:stream' permission.`);
    }
    const resolved = await box.resolveStream(track, rec.settings);
    if (!resolved?.url) throw new Error(`Plugin '${rec.manifest.name}' returned no stream URL.`);
    const rawBitrate = Number(resolved.bitrate);
    const bitrate = resolved.bitrate != null && Number.isFinite(rawBitrate) && rawBitrate >= 0
      ? Math.round(rawBitrate)
      : null;
    return invoke<PlaybackStream>("register_plugin_stream", {
      pluginId, url: resolved.url, mimeType: resolved.mimeType ?? null, bitrate,
      qualityLabel: resolved.qualityLabel ?? null, title: track.title, artist: track.artist,
    });
  }

  dispose(): void { this.sandboxes.forEach((b) => b.terminate()); this.sandboxes.clear(); this.sandboxSources.clear(); }
}

export const pluginHost = new PluginHost();
