import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime, PlaybackStream, Track } from "../api/bridge";
import type { PluginDspFilterSpec } from "../audio/AudioEngine";
import type { PluginEqPreset } from "../views/EqualizerView";
import { setPluginShaderPresets, type ShaderPreset } from "../shaders/presets";
import { setPluginThemes } from "../themes/themes";
import type {
  InstalledPluginRecord,
  OfficialCatalogEntry,
  OfficialCatalogResponse,
  PluginAppContribution,
  PluginCommandContribution,
  PluginHttpRequest,
  PluginHttpResponse,
  PluginManifest,
  PluginProviderContribution,
} from "./types";

type WorkerModule = typeof import("./PluginWorkerSandbox");
type SandboxInstance = InstanceType<WorkerModule["PluginWorkerSandbox"]>;

export const DEFAULT_MARKETPLACE_CATALOG_URL =
  "https://cadence-self-omega.vercel.app/api/marketplace/v1/catalog";

export interface RegisteredPluginApp extends PluginAppContribution {
  pluginId: string;
  pluginName: string;
  approvedPermissions: string[];
}

export interface PluginHostSnapshot {
  installed: InstalledPluginRecord[];
  catalog: OfficialCatalogEntry[];
  catalogUrl: string;
  effectiveCatalogUrl: string;
  catalogSource: "live" | "cache" | "offline" | string;
  catalogError: string | null;
  eqPresets: PluginEqPreset[];
  dspFilters: PluginDspFilterSpec[];
  providers: Array<PluginProviderContribution & { pluginId: string; pluginName: string }>;
  commands: Array<PluginCommandContribution & { pluginId: string; pluginName: string }>;
  apps: RegisteredPluginApp[];
  shaderSources: Map<string, string>;
  enabledCount: number;
}

export class PluginHost {
  private installed: InstalledPluginRecord[] = [];
  private catalog: OfficialCatalogEntry[] = [];
  private catalogUrl = "";
  private effectiveCatalogUrl = DEFAULT_MARKETPLACE_CATALOG_URL;
  private catalogSource: string = "offline";
  private catalogError: string | null = null;
  private sandboxes = new Map<string, SandboxInstance>();
  private listeners = new Set<() => void>();
  private snapshot: PluginHostSnapshot = {
    installed: [],
    catalog: [],
    catalogUrl: "",
    effectiveCatalogUrl: DEFAULT_MARKETPLACE_CATALOG_URL,
    catalogSource: "offline",
    catalogError: null,
    eqPresets: [],
    dspFilters: [],
    providers: [],
    commands: [],
    apps: [],
    shaderSources: new Map(),
    enabledCount: 0,
  };

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    this.listeners.forEach((fn) => fn());
  }

  getSnapshot(): PluginHostSnapshot {
    return this.snapshot;
  }

  async refresh(): Promise<PluginHostSnapshot> {
    if (!isTauriRuntime()) {
      // Browser dev preview: fetch live public marketplace catalog directly (read-only)
      try {
        const res = await fetch(DEFAULT_MARKETPLACE_CATALOG_URL);
        if (res.ok) {
          const json = (await res.json()) as { plugins?: OfficialCatalogEntry[] };
          this.catalog = Array.isArray(json.plugins) ? json.plugins : [];
          this.catalogSource = "live";
          this.catalogError = null;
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
    const activeJsPlugins = this.installed.filter(
      (p) => p.enabled && typeof p.entrySource === "string" && p.entrySource.trim().length > 0,
    );
    const activeIds = new Set(activeJsPlugins.map((p) => p.manifest.id));
    for (const [id, box] of this.sandboxes) {
      if (!activeIds.has(id)) {
        box.terminate();
        this.sandboxes.delete(id);
      }
    }
    if (activeJsPlugins.length === 0) return;

    const { PluginWorkerSandbox } = await import("./PluginWorkerSandbox");
    for (const p of activeJsPlugins) {
      if (this.sandboxes.has(p.manifest.id)) continue;
      const pid = p.manifest.id;
      const box = new PluginWorkerSandbox(pid, p.entrySource!, (req: PluginHttpRequest) =>
        invoke<PluginHttpResponse>("plugin_http_fetch", { pluginId: pid, request: req }),
      );
      this.sandboxes.set(pid, box);
    }
  }

  private rebuildSnapshot(): void {
    const enabled = this.installed.filter((p) => p.enabled && !p.error);

    const pluginThemes = enabled.flatMap((p) =>
      (p.manifest.contributions.themes || []).map((t) => ({
        ...t,
        polarity: (t.polarity === "light" ? "light" : "dark") as "dark" | "light",
      })),
    );
    setPluginThemes(pluginThemes);

    const shaderSources = new Map<string, string>();
    const shaderPresets: ShaderPreset[] = [];
    for (const p of enabled) {
      for (const sh of p.manifest.contributions.shaders || []) {
        if (!sh.id || !sh.fragmentSource) continue;
        shaderSources.set(sh.id, sh.fragmentSource);
        const cat = (
          sh.category === "glass" ||
          sh.category === "organic" ||
          sh.category === "optical" ||
          sh.category === "audio"
            ? sh.category
            : "optical"
        ) as ShaderPreset["category"];
        const src = sh.fragmentSource;
        shaderPresets.push({
          id: sh.id,
          name: sh.name || sh.id,
          description: `${sh.description || "Plugin shader"} · ${p.manifest.name}`,
          category: cat,
          fillScale: sh.fillScale,
          loadSource: () => Promise.resolve(src),
        });
      }
    }
    setPluginShaderPresets(shaderPresets);

    const eqPresets: PluginEqPreset[] = [];
    const dspFilters: PluginDspFilterSpec[] = [];
    const providers: PluginHostSnapshot["providers"] = [];
    const commands: PluginHostSnapshot["commands"] = [];
    const apps: RegisteredPluginApp[] = [];

    for (const p of enabled) {
      for (const eq of p.manifest.contributions.eqPresets || []) {
        if (eq.name && Array.isArray(eq.bands) && eq.bands.length === 10) {
          eqPresets.push({
            name: eq.name,
            bands: eq.bands,
            preampDb: eq.preampDb,
            pluginName: p.manifest.name,
          });
        }
      }
      for (const f of p.manifest.contributions.audioDsp || []) {
        dspFilters.push({
          type: f.filterType,
          frequency: f.frequency,
          Q: f.q,
          gain: f.gain,
        });
      }
      for (const pr of p.manifest.contributions.providers || []) {
        providers.push({ ...pr, pluginId: p.manifest.id, pluginName: p.manifest.name });
      }
      for (const cmd of p.manifest.contributions.commands || []) {
        commands.push({ ...cmd, pluginId: p.manifest.id, pluginName: p.manifest.name });
      }
      if (p.approvedPermissions.includes("ui:app")) {
        for (const app of p.manifest.contributions.apps || []) {
          if (app.id && app.entryHtml) {
            apps.push({
              ...app,
              pluginId: p.manifest.id,
              pluginName: p.manifest.name,
              approvedPermissions: p.approvedPermissions,
            });
          }
        }
      }
    }

    this.snapshot = {
      installed: this.installed,
      catalog: this.catalog,
      catalogUrl: this.catalogUrl,
      effectiveCatalogUrl: this.effectiveCatalogUrl,
      catalogSource: this.catalogSource,
      catalogError: this.catalogError,
      eqPresets,
      dspFilters,
      providers,
      commands,
      apps,
      shaderSources,
      enabledCount: enabled.length,
    };
    this.emit();
  }

  async installOfficial(pluginId: string, approvedPermissions: string[]): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke("install_official_plugin", { pluginId, approvedPermissions });
    await this.refresh();
  }

  async inspectPackageBytes(bytes: Uint8Array): Promise<PluginManifest> {
    if (!isTauriRuntime()) {
      throw new Error("Plugin inspection requires the Cadence desktop app.");
    }
    let binary = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    const dataB64 = btoa(binary);
    return invoke<PluginManifest>("inspect_plugin_package_b64", { dataB64 });
  }

  async inspectLocalFolder(folderPath: string): Promise<PluginManifest> {
    if (!isTauriRuntime()) {
      throw new Error("Plugin inspection requires the Cadence desktop app.");
    }
    return invoke<PluginManifest>("inspect_plugin_folder", { folderPath });
  }

  async installPackageBytes(bytes: Uint8Array, approvedPermissions: string[]): Promise<void> {
    if (!isTauriRuntime()) return;
    let binary = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    const dataB64 = btoa(binary);
    await invoke("install_plugin_package_b64", { dataB64, approvedPermissions });
    await this.refresh();
  }

  async installFromFolder(folderPath: string, approvedPermissions: string[]): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke("install_plugin_from_folder", { folderPath, approvedPermissions });
    await this.refresh();
  }

  async uninstall(pluginId: string): Promise<void> {
    if (!isTauriRuntime()) return;
    this.sandboxes.get(pluginId)?.terminate();
    this.sandboxes.delete(pluginId);
    await invoke("uninstall_plugin", { pluginId });
    await this.refresh();
  }

  async setEnabled(pluginId: string, enabled: boolean): Promise<void> {
    if (!isTauriRuntime()) return;
    if (!enabled) {
      this.sandboxes.get(pluginId)?.terminate();
      this.sandboxes.delete(pluginId);
    }
    await invoke("set_plugin_enabled", { pluginId, enabled });
    await this.refresh();
  }

  async updateSettings(pluginId: string, settings: Record<string, unknown>): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke("update_plugin_settings", { pluginId, settings });
    await this.refresh();
  }

  async setCatalogUrl(url: string): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke("set_plugin_catalog_url", { url });
    await this.refresh();
  }

  async storageGet(pluginId: string): Promise<Record<string, unknown>> {
    if (!isTauriRuntime()) return {};
    const val = await invoke<unknown>("plugin_storage_get", { pluginId });
    return val && typeof val === "object" ? (val as Record<string, unknown>) : {};
  }

  async storageSet(pluginId: string, data: unknown): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke("plugin_storage_set", { pluginId, data });
  }

  async httpFetch(pluginId: string, request: PluginHttpRequest): Promise<PluginHttpResponse> {
    if (!isTauriRuntime()) {
      throw new Error("Plugin network proxy requires the Cadence desktop app.");
    }
    return invoke<PluginHttpResponse>("plugin_http_fetch", { pluginId, request });
  }

  async ensureProxyBase(): Promise<string> {
    if (!isTauriRuntime()) return "";
    return invoke<string>("get_proxy_base_url");
  }

  async scanLocalLibrary(query?: string): Promise<Track[]> {
    if (!isTauriRuntime()) return [];
    return invoke<Track[]>("scan_local_library_tracks", { query: query?.trim() || null });
  }

  async searchWorkerProviders(query: string): Promise<Track[]> {
    if (!query.trim() || this.sandboxes.size === 0) return [];
    const tasks: Array<Promise<Track[]>> = [];
    for (const p of this.installed) {
      if (!p.enabled) continue;
      const box = this.sandboxes.get(p.manifest.id);
      if (!box) continue;
      if (!p.approvedPermissions.includes("provider:search")) continue;
      tasks.push(box.search(query, p.settings).catch(() => []));
    }
    if (tasks.length === 0) return [];
    const settled = await Promise.all(tasks);
    return settled.flat();
  }

  async resolvePluginTrackStream(track: Track): Promise<PlaybackStream> {
    if (!isTauriRuntime()) {
      throw new Error("Plugin playback requires the Cadence desktop app.");
    }
    const colonIdx = track.sourceId.indexOf(":");
    if (colonIdx <= 0) {
      throw new Error("Invalid plugin track source identifier.");
    }
    const pluginId = track.sourceId.slice(0, colonIdx);
    const rec = this.installed.find((p) => p.manifest.id === pluginId && p.enabled);
    const box = this.sandboxes.get(pluginId);
    if (!rec || !box) {
      throw new Error(`Plugin '${pluginId}' is not active.`);
    }
    const resolved = await box.resolveStream(track, rec.settings);
    if (!resolved?.url) {
      throw new Error(`Plugin '${rec.manifest.name}' returned no stream URL.`);
    }
    return invoke<PlaybackStream>("register_plugin_stream", {
      pluginId,
      url: resolved.url,
      mimeType: resolved.mimeType ?? null,
      bitrate: resolved.bitrate ?? null,
      qualityLabel: resolved.qualityLabel ?? null,
      title: track.title,
      artist: track.artist,
    });
  }

  dispose(): void {
    for (const [, box] of this.sandboxes) {
      box.terminate();
    }
    this.sandboxes.clear();
  }
}

export const pluginHost = new PluginHost();
