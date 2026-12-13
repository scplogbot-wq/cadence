import type { CustomThemePreset } from "../api/bridge";
import type { PluginDspFilterSpec } from "../audio/AudioEngine";

export interface PluginThemeContribution extends CustomThemePreset {}

export interface PluginShaderContribution {
  id: string;
  name: string;
  description: string;
  category: "glass" | "organic" | "optical" | "audio" | string;
  fillScale?: number;
  fragmentSource: string;
}

export interface PluginEqPresetContribution {
  name: string;
  bands: number[];
  preampDb?: number;
}

export interface PluginDspFilterContribution {
  filterType: BiquadFilterType;
  frequency: number;
  q?: number;
  gain?: number;
}

export interface PluginProviderContribution {
  id: string;
  label: string;
  badge: string;
  kind: "local-folder" | "worker" | string;
}

export interface PluginCommandContribution {
  id: string;
  title: string;
  hint?: string;
}

export interface PluginAppContribution {
  id: string;
  title: string;
  subtitle?: string;
  icon: string;
  entryHtml: string;
  badge?: string;
}

export interface PluginContributions {
  themes: PluginThemeContribution[];
  shaders: PluginShaderContribution[];
  eqPresets: PluginEqPresetContribution[];
  audioDsp: PluginDspFilterContribution[];
  providers: PluginProviderContribution[];
  commands: PluginCommandContribution[];
  apps: PluginAppContribution[];
}

export interface PluginSettingField {
  key: string;
  type: "text" | "url" | "password" | "folder" | "boolean" | string;
  label: string;
  description?: string;
  default: unknown;
  placeholder?: string;
  secret?: boolean;
}

export interface PluginManifest {
  schemaVersion: number;
  id: string;
  name: string;
  version: string;
  author: string;
  description: string;
  minAppVersion: string;
  official: boolean;
  category: string;
  license: string;
  homepage: string;
  entry?: string | null;
  sha256?: string | null;
  permissions: string[];
  allowedHosts: string[];
  contributions: PluginContributions;
  settingsSchema: PluginSettingField[];
}

export interface InstalledPluginRecord {
  manifest: PluginManifest;
  enabled: boolean;
  source: "official" | "local-package" | "local-folder" | string;
  installPath: string;
  approvedPermissions: string[];
  settings: Record<string, unknown>;
  entrySource?: string | null;
  error?: string | null;
}

export interface OfficialCatalogEntry {
  manifest: PluginManifest;
  downloadUrl?: string | null;
  bundled: boolean;
  installed: boolean;
  enabled: boolean;
  installedVersion?: string | null;
  updateAvailable?: boolean;
  downloads?: number;
  packageSize?: number;
  updatedAt?: string | null;
  featured?: boolean;
}

export interface OfficialCatalogResponse {
  entries: OfficialCatalogEntry[];
  source: "live" | "cache" | "offline" | string;
  catalogUrl: string;
  error?: string | null;
}

export interface PluginHttpRequest {
  url: string;
  method?: "GET" | "POST" | "HEAD";
  headers?: Record<string, string>;
  body?: string;
}

export interface PluginHttpResponse {
  status: number;
  contentType: string;
  body: string;
}

export interface PluginDspSummary {
  filters: PluginDspFilterSpec[];
}

export const PERMISSION_DESCRIPTIONS: Record<
  string,
  { label: string; detail: string; sensitive?: boolean }
> = {
  themes: { label: "Themes", detail: "Register custom color themes (zero JavaScript)" },
  shaders: { label: "WebGL2 Shaders", detail: "Register custom GPU backdrop shaders" },
  "eq-presets": { label: "EQ Presets", detail: "Add equalizer preset curves" },
  "audio-dsp": { label: "Audio DSP", detail: "Insert filter nodes into the Web Audio DSP chain" },
  "provider:search": { label: "Music Search", detail: "Return playable tracks inside Search" },
  "provider:stream": { label: "Audio Streaming", detail: "Resolve direct audio streams through Cadence's proxy" },
  "provider:lyrics": { label: "Lyrics", detail: "Provide synced or plain lyrics" },
  commands: { label: "Command Palette", detail: "Add actions to Ctrl+K Command Palette" },
  "ui:app": { label: "In-App Stage", detail: "Run an isolated interactive app or game inside Cadence" },
  "ui:embed-video": {
    label: "Video Embed",
    detail: "Embed YouTube video playback inside the plugin stage",
    sensitive: true,
  },
  "audio:control": {
    label: "Playback Control",
    detail: "Pause Cadence music or send a track into Cadence's audio queue",
    sensitive: true,
  },
  "audio:reactive": {
    label: "Audio Reactivity",
    detail: "Receive live beat/frequency energy and active track title while playing",
  },
  network: {
    label: "Outbound Network",
    detail: "Fetch data from approved hosts via Cadence's SSRF-protected proxy",
    sensitive: true,
  },
  "network:local": {
    label: "Local Network (LAN)",
    detail: "Connect to your self-hosted LAN/localhost media server (e.g., Navidrome)",
    sensitive: true,
  },
  "local-folders": {
    label: "Local Music Folder",
    detail: "Read audio files strictly inside the folder you configure",
    sensitive: true,
  },
  storage: { label: "Plugin Storage", detail: "Save isolated plugin settings, high scores, and game progress" },
};
