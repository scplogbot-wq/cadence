import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime, PlaybackStream, Track } from "../api/bridge";
import type { PluginDspFilterSpec } from "../audio/AudioEngine";
import type { PluginEqPreset } from "../views/EqualizerView";
import { setPluginShaderPresets, type ShaderPreset } from "../shaders/presets";
import { setPluginThemes } from "../themes/themes";
import type {
  InstalledPluginRecord, OfficialCatalogEntry, OfficialCatalogResponse, PluginAppContribution,
  PluginCommandContribution, PluginHttpRequest, PluginHttpResponse, PluginManifest, PluginProviderContribution,
} from "./types";

type SandboxInstance = InstanceType<typeof import("./PluginWorkerSandbox")["PluginWorkerSandbox"]>;
export const DEFAULT_MARKETPLACE_CATALOG_URL = "https://cadence-self-omega.vercel.app/api/marketplace/v1/catalog";

export interface RegisteredPluginApp extends PluginAppContribution {
  pluginId: string; pluginName: string; approvedPermissions: string[];
}
export interface PluginHostSnapshot {
  installed: InstalledPluginRecord[]; catalog: OfficialCatalogEntry[]; catalogUrl: string;
  effectiveCatalogUrl: string; catalogSource: "live" | "cache" | "offline" | string;
  catalogError: string | null; eqPresets: PluginEqPreset[]; dspFilters: PluginDspFilterSpec[];
  providers: Array<PluginProviderContribution & { pluginId: string; pluginName: string }>;
  commands: Array<PluginCommandContribution & { pluginId: string; pluginName: string }>;
  apps: RegisteredPluginApp[]; shaderSources: Map<string, string>; enabledCount: number;
}

const bytesToB64 = (bytes: Uint8Array) => {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};

export class PluginHost {
  private installed: InstalledPluginRecord[] = [];
  private catalog: OfficialCatalogEntry[] = [];
  private catalogUrl = "";
  private effectiveCatalogUrl = DEFAULT_MARKETPLACE_CATALOG_URL;
  private catalogSource = "offline";
  private catalogError: string | null = null;
  private sandboxes = new Map<string, SandboxInstance>();
  private listeners = new Set<() => void>();
  private snapshot: PluginHostSnapshot = {
    installed: [], catalog: [], catalogUrl: "", effectiveCatalogUrl: DEFAULT_MARKETPLACE_CATALOG_URL,
    catalogSource: "offline", catalogError: null, eqPresets: [], dspFilters: [], providers: [],
    commands: [], apps: [], shaderSources: new Map(), enabledCount: 0,
  };

  subscribe(fn: () => void): () => void { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  private emit(): void { this.listeners.forEach((fn) => fn()); }
  getSnapshot(): PluginHostSnapshot { return this.snapshot; }

  async refresh(): Promise<PluginHostSnapshot> {
    if (!isTauriRuntime()) {
      try {
        const res = await fetch(DEFAULT_MARKETPLACE_CATALOG_URL);
        if (res.ok) {
          const json = (await res.json()) as { plugins?: OfficialCatalogEntry[] };
          this.catalog = Array.isArray(json.plugins) ? json.plugins : [];
          this.catalogSource = "live"; this.catalogError = null;
        }
      } catch (err) {
        this.catalogSource = "offline";
        this.catalogError = err instanceof Error ? err.message : String(err);
      }
      this.rebuildSnapshot();
      return this.snapshot;
    }
    const [installed, catalogRes, catalogUrl] = await Promise.all([
      invoke<InstalledPluginRecord[]>("list_installed_plugins"),
      invoke<OfficialCatalogResponse>("get_official_plugin_catalog"),
      invoke<string>("get_plugin_catalog_url"),
    ]);
    this.installed = installed;
    this.catalog = catalogRes.entries || [];
    this.catalogSource = catalogRes.source || "offline";
    this.effectiveCatalogUrl = catalogRes.catalogUrl || DEFAULT_MARKETPLACE_CATALOG_URL;
    this.catalogError = catalogRes.error ?? null;
    this.catalogUrl = catalogUrl;
    await this.syncWorkers();
    this.rebuildSnapshot();
    return this.snapshot;
  }

  private async syncWorkers(): Promise<void> {
    const active = this.installed.filter((p) => p.enabled && typeof p.entrySource === "string" && p.entrySource.trim().length > 0);
    const activeIds = new Set(active.map((p) => p.manifest.id));
    for (const [id, box] of this.sandboxes) {
      if (!activeIds.has(id)) { box.terminate(); this.sandboxes.delete(id); }
    }
    if (!active.length) return;
    const { PluginWorkerSandbox } = await import("./PluginWorkerSandbox");
    for (const p of active) {
      const pid = p.manifest.id;
      if (!this.sandboxes.has(pid)) {
        this.sandboxes.set(pid, new PluginWorkerSandbox(pid, p.entrySource!, (req) => invoke<PluginHttpResponse>("plugin_http_fetch", { pluginId: pid, request: req })));
      }
    }
  }

  private rebuildSnapshot(): void {
    const enabled = this.installed.filter((p) => p.enabled && !p.error);
    setPluginThemes(enabled.flatMap((p) => (p.manifest.contributions.themes || []).map((t) => ({ ...t, polarity: t.polarity === "light" ? "light" : "dark" }))));
    const shaderSources = new Map<string, string>(), shaderPresets: ShaderPreset[] = [];
    const eqPresets: PluginEqPreset[] = [], dspFilters: PluginDspFilterSpec[] = [];
    const providers: PluginHostSnapshot["providers"] = [], commands: PluginHostSnapshot["commands"] = [], apps: RegisteredPluginApp[] = [];

    for (const p of enabled) {
      const c = p.manifest.contributions, pid = p.manifest.id, pname = p.manifest.name;
      for (const sh of c.shaders || []) {
        if (!sh.id || !sh.fragmentSource) continue;
        shaderSources.set(sh.id, sh.fragmentSource);
        const cat = (["glass", "organic", "optical", "audio"].includes(sh.category) ? sh.category : "optical") as ShaderPreset["category"];
        const src = sh.fragmentSource;
        shaderPresets.push({ id: sh.id, name: sh.name || sh.id, description: `${sh.description || "Plugin shader"} · ${pname}`, category: cat, fillScale: sh.fillScale, loadSource: () => Promise.resolve(src) });
      }
      for (const eq of c.eqPresets || []) {
        if (eq.name && Array.isArray(eq.bands) && eq.bands.length === 10) eqPresets.push({ name: eq.name, bands: eq.bands, preampDb: eq.preampDb, pluginName: pname });
      }
      for (const f of c.audioDsp || []) dspFilters.push({ type: f.filterType, frequency: f.frequency, Q: f.q, gain: f.gain });
      for (const pr of c.providers || []) providers.push({ ...pr, pluginId: pid, pluginName: pname });
      for (const cmd of c.commands || []) commands.push({ ...cmd, pluginId: pid, pluginName: pname });
      if (p.approvedPermissions.includes("ui:app")) {
        for (const app of c.apps || []) {
          if (app.id && app.entryHtml) apps.push({ ...app, pluginId: pid, pluginName: pname, approvedPermissions: p.approvedPermissions });
        }
      }
    }
    setPluginShaderPresets(shaderPresets);
    this.snapshot = {
      installed: this.installed, catalog: this.catalog, catalogUrl: this.catalogUrl,
      effectiveCatalogUrl: this.effectiveCatalogUrl, catalogSource: this.catalogSource, catalogError: this.catalogError,
      eqPresets, dspFilters, providers, commands, apps, shaderSources, enabledCount: enabled.length,
    };
    this.emit();
  }

  private async mutate(cmd: string, args: Record<string, unknown>): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke(cmd, args);
    await this.refresh();
  }

  installOfficial(pluginId: string, approvedPermissions: string[]) { return this.mutate("install_official_plugin", { pluginId, approvedPermissions }); }
  installPackageBytes(bytes: Uint8Array, approvedPermissions: string[]) { return this.mutate("install_plugin_package_b64", { dataB64: bytesToB64(bytes), approvedPermissions }); }
  installFromFolder(folderPath: string, approvedPermissions: string[]) { return this.mutate("install_plugin_from_folder", { folderPath, approvedPermissions }); }
  updateSettings(pluginId: string, settings: Record<string, unknown>) { return this.mutate("update_plugin_settings", { pluginId, settings }); }
  setCatalogUrl(url: string) { return this.mutate("set_plugin_catalog_url", { url }); }

  async inspectPackageBytes(bytes: Uint8Array): Promise<PluginManifest> {
    if (!isTauriRuntime()) throw new Error("Plugin inspection requires the Cadence desktop app.");
    return invoke<PluginManifest>("inspect_plugin_package_b64", { dataB64: bytesToB64(bytes) });
  }
  async inspectLocalFolder(folderPath: string): Promise<PluginManifest> {
    if (!isTauriRuntime()) throw new Error("Plugin inspection requires the Cadence desktop app.");
    return invoke<PluginManifest>("inspect_plugin_folder", { folderPath });
  }
  async uninstall(pluginId: string): Promise<void> {
    if (!isTauriRuntime()) return;
    this.sandboxes.get(pluginId)?.terminate(); this.sandboxes.delete(pluginId);
    await this.mutate("uninstall_plugin", { pluginId });
  }
  async setEnabled(pluginId: string, enabled: boolean): Promise<void> {
    if (!isTauriRuntime()) return;
    if (!enabled) { this.sandboxes.get(pluginId)?.terminate(); this.sandboxes.delete(pluginId); }
    await this.mutate("set_plugin_enabled", { pluginId, enabled });
  }
  async storageGet(pluginId: string): Promise<Record<string, unknown>> {
    if (!isTauriRuntime()) return {};
    const val = await invoke<unknown>("plugin_storage_get", { pluginId });
    return val && typeof val === "object" ? (val as Record<string, unknown>) : {};
  }
  async storageSet(pluginId: string, data: unknown): Promise<void> {
    if (isTauriRuntime()) await invoke("plugin_storage_set", { pluginId, data });
  }
  async httpFetch(pluginId: string, request: PluginHttpRequest): Promise<PluginHttpResponse> {
    if (!isTauriRuntime()) throw new Error("Plugin network proxy requires the Cadence desktop app.");
    return invoke<PluginHttpResponse>("plugin_http_fetch", { pluginId, request });
  }
  ensureProxyBase(): Promise<string> { return isTauriRuntime() ? invoke<string>("get_proxy_base_url") : Promise.resolve(""); }
  scanLocalLibrary(query?: string): Promise<Track[]> {
    return isTauriRuntime() ? invoke<Track[]>("scan_local_library_tracks", { query: query?.trim() || null }) : Promise.resolve([]);
  }

  async searchWorkerProviders(query: string): Promise<Track[]> {
    if (!query.trim() || !this.sandboxes.size) return [];
    const tasks = this.installed
      .filter((p) => p.enabled && this.sandboxes.has(p.manifest.id) && p.approvedPermissions.includes("provider:search"))
      .map((p) => this.sandboxes.get(p.manifest.id)!.search(query, p.settings).catch(() => [] as Track[]));
    return tasks.length ? (await Promise.all(tasks)).flat() : [];
  }

  async resolvePluginTrackStream(track: Track): Promise<PlaybackStream> {
    if (!isTauriRuntime()) throw new Error("Plugin playback requires the Cadence desktop app.");
    const idx = track.sourceId.indexOf(":");
    if (idx <= 0) throw new Error("Invalid plugin track source identifier.");
    const pluginId = track.sourceId.slice(0, idx);
    const rec = this.installed.find((p) => p.manifest.id === pluginId && p.enabled);
    const box = this.sandboxes.get(pluginId);
    if (!rec || !box) throw new Error(`Plugin '${pluginId}' is not active.`);
    const resolved = await box.resolveStream(track, rec.settings);
    if (!resolved?.url) throw new Error(`Plugin '${rec.manifest.name}' returned no stream URL.`);
    return invoke<PlaybackStream>("register_plugin_stream", {
      pluginId, url: resolved.url, mimeType: resolved.mimeType ?? null, bitrate: resolved.bitrate ?? null,
      qualityLabel: resolved.qualityLabel ?? null, title: track.title, artist: track.artist,
    });
  }

  dispose(): void { this.sandboxes.forEach((b) => b.terminate()); this.sandboxes.clear(); }
}

export const pluginHost = new PluginHost();
