import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime, PlaybackStream, Track } from "../api/bridge";
import type { PluginDspFilterSpec } from "../audio/AudioEngine";
import type { PluginEqPreset } from "../views/EqualizerView";
import { setPluginShaderPresets, type ShaderPreset } from "../shaders/presets";
import { setPluginThemes } from "../themes/themes";
import type {
  InstalledPluginRecord,
  OfficialCatalogEntry,
  PluginCommandContribution,
  PluginHttpRequest,
  PluginHttpResponse,
  PluginProviderContribution,
} from "./types";

type WorkerModule = typeof import("./PluginWorkerSandbox");
type SandboxInstance = InstanceType<WorkerModule["PluginWorkerSandbox"]>;

export interface PluginHostSnapshot {
  installed: InstalledPluginRecord[];
  catalog: OfficialCatalogEntry[];
  catalogUrl: string;
  eqPresets: PluginEqPreset[];
  dspFilters: PluginDspFilterSpec[];
  providers: Array<PluginProviderContribution & { pluginId: string; pluginName: string }>;
  commands: Array<PluginCommandContribution & { pluginId: string; pluginName: string }>;
  shaderSources: Map<string, string>;
  enabledCount: number;
}

const PREVIEW_CATALOG: OfficialCatalogEntry[] = [
  {
    manifest: {
      schemaVersion: 1,
      id: "cadence.local-library",
      name: "Local Music Library",
      version: "1.0.0",
      author: "Cadence Official",
      description: "Play local MP3, FLAC, WAV, OGG, M4A, and Opus folders through Cadence's 10-band EQ.",
      minAppVersion: "1.3.0",
      official: true,
      category: "providers",
      license: "MIT",
      homepage: "",
      permissions: ["provider:search", "provider:stream", "local-folders", "commands"],
      allowedHosts: [],
      contributions: { themes: [], shaders: [], eqPresets: [], audioDsp: [], providers: [], commands: [] },
      settingsSchema: [],
    },
    bundled: true,
    installed: false,
    enabled: false,
  },
];

export class PluginHost {
  private installed: InstalledPluginRecord[] = [];
  private catalog: OfficialCatalogEntry[] = [];
  private catalogUrl = "";
  private sandboxes = new Map<string, SandboxInstance>();
  private listeners = new Set<() => void>();
  private snapshot: PluginHostSnapshot = {
    installed: [],
    catalog: [],
    catalogUrl: "",
    eqPresets: [],
    dspFilters: [],
    providers: [],
    commands: [],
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
      this.catalog = PREVIEW_CATALOG;
      this.rebuildSnapshot();
      return this.snapshot;
    }
    const [installed, catalog, catalogUrl] = await Promise.all([
      invoke<InstalledPluginRecord[]>("list_installed_plugins"),
      invoke<OfficialCatalogEntry[]>("get_official_plugin_catalog"),
      invoke<string>("get_plugin_catalog_url"),
    ]);
    this.installed = installed;
    this.catalog = catalog;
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

    // Lazy-load Web Worker sandbox runtime ONLY when at least one scripted plugin is enabled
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
    }

    this.snapshot = {
      installed: this.installed,
      catalog: this.catalog,
      catalogUrl: this.catalogUrl,
      eqPresets,
      dspFilters,
      providers,
      commands,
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
