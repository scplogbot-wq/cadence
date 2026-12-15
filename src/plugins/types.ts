import type { CustomThemePreset, MaterialStyle } from "../api/bridge";
import type { PluginDspFilterSpec } from "../audio/AudioEngine";

export const PLUGINS_ENABLED = true;

export interface PluginThemeContribution extends CustomThemePreset {}
export interface PluginShaderContribution {
  id: string; name: string; description: string;
  category: "glass" | "organic" | "optical" | "audio" | string;
  fillScale?: number; fragmentSource: string;
}
export interface PluginEqPresetContribution { name: string; bands: number[]; preampDb?: number; }
export interface PluginDspFilterContribution { filterType: BiquadFilterType; frequency: number; q?: number; gain?: number; }
export interface PluginProviderContribution { id: string; label: string; badge: string; kind: "local-folder" | "worker" | string; }
export interface PluginCommandContribution { id: string; title: string; hint?: string; }
export interface PluginAppContribution { id: string; title: string; subtitle?: string; icon: string; entryHtml: string; badge?: string; }

export type SidebarPosition = "left" | "right" | "hidden";
export type SidebarMode = "expanded" | "compact" | "rail";
export type DockStyle = "floating" | "attached" | "compact" | "minimal";
export type DockPosition = "bottom" | "top";
export type TitlebarStyle = "pill" | "flush" | "minimal";
export type PluginWidgetSlotKind = "titlebar" | "sidebar" | "transport" | "stage-overlay";

export interface UiLayoutOverrides {
  sidebarPosition?: SidebarPosition;
  sidebarMode?: SidebarMode;
  sidebarWidthPx?: number;
  dockStyle?: DockStyle;
  dockPosition?: DockPosition;
  titlebarStyle?: TitlebarStyle;
  cardRadiusPx?: number;
  contentMaxWidthPx?: number;
}

export interface UiFontFileSpec {
  family: string;
  src: string;
  weight?: string;
  style?: string;
}

export interface UiTypographyOverrides {
  uiFont?: string;
  monoFont?: string;
  fontScale?: number;
  displayTracking?: string;
  fontFiles?: UiFontFileSpec[];
}

export interface UiSurfaceOverrides {
  wallpaper?: string;
  wallpaperDataUrl?: string;
  wallpaperOpacity?: number;
  wallpaperBlurPx?: number;
  wallpaperBlend?: string;
  material?: MaterialStyle;
  glassClarity?: number;
  specularSheen?: number;
  frostPx?: number;
}

export interface PluginUiSkinContribution {
  id: string;
  name: string;
  description: string;
  previewImage?: string | null;
  layout?: UiLayoutOverrides;
  typography?: UiTypographyOverrides;
  surface?: UiSurfaceOverrides;
  tokens?: Record<string, string>;
  cssFile?: string | null;
  customCss?: string | null;
}

export interface PluginWidgetContribution {
  id: string;
  title: string;
  slot: PluginWidgetSlotKind;
  entryHtml: string;
  widthPx: number;
  heightPx: number;
  defaultEnabled?: boolean;
}

export interface UserUiCustomizationState {
  layout: UiLayoutOverrides;
  typography: UiTypographyOverrides;
  surface: UiSurfaceOverrides;
  tokens: Record<string, string>;
  customCss: string;
}

export const EMPTY_USER_UI_OVERRIDES: UserUiCustomizationState = {
  layout: {},
  typography: {},
  surface: {},
  tokens: {},
  customCss: "",
};

export interface PluginContributions {
  themes: PluginThemeContribution[];
  shaders: PluginShaderContribution[];
  eqPresets: PluginEqPresetContribution[];
  audioDsp: PluginDspFilterContribution[];
  providers: PluginProviderContribution[];
  commands: PluginCommandContribution[];
  apps: PluginAppContribution[];
  uiSkins?: PluginUiSkinContribution[];
  widgets?: PluginWidgetContribution[];
}

export interface PluginSettingField {
  key: string; type: "text" | "url" | "password" | "folder" | "boolean" | string;
  label: string; description?: string; default: unknown; placeholder?: string; secret?: boolean;
}

export interface PluginManifest {
  schemaVersion: number; id: string; name: string; version: string; author: string; description: string;
  tagline?: string | null;
  minAppVersion: string; official: boolean; category: string; license: string; homepage: string;
  entry?: string | null; sha256?: string | null;
  previewImage?: string | null; iconImage?: string | null; screenshots?: string[];
  permissions: string[]; allowedHosts: string[];
  contributions: PluginContributions; settingsSchema: PluginSettingField[];
}

export interface InstalledPluginRecord {
  manifest: PluginManifest; enabled: boolean; source: "official" | "local-package" | "local-folder" | string;
  installPath: string; approvedPermissions: string[]; settings: Record<string, unknown>;
  entrySource?: string | null; error?: string | null;
}

export interface OfficialCatalogEntry {
  manifest: PluginManifest; downloadUrl?: string | null; bundled: boolean; installed: boolean; enabled: boolean;
  installedVersion?: string | null; updateAvailable?: boolean; downloads?: number;
  packageSize?: number; updatedAt?: string | null; featured?: boolean;
}

export interface OfficialCatalogResponse {
  entries: OfficialCatalogEntry[]; source: "live" | "bundled" | "cache" | "offline" | string;
  catalogUrl: string; error?: string | null;
}

export interface PluginHttpRequest {
  url: string;
  method?: "GET" | "POST" | "PUT" | "DELETE" | "HEAD";
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}
export interface PluginHttpResponse { status: number; contentType: string; body: string; }
export interface PluginDspSummary { filters: PluginDspFilterSpec[]; }

export const PERMISSION_DESCRIPTIONS: Record<string, { label: string; detail: string; sensitive?: boolean; optional?: boolean }> = {
  themes: { label: "Color Themes", detail: "Register custom color theme presets (zero JavaScript)" },
  shaders: { label: "WebGL2 Shaders", detail: "Register custom GPU backdrop shaders" },
  "eq-presets": { label: "EQ Presets", detail: "Add equalizer preset curves" },
  "audio-dsp": { label: "Audio DSP", detail: "Insert filter nodes into the Web Audio DSP chain" },
  "provider:search": { label: "Music Search", detail: "Return playable tracks inside Search" },
  "provider:stream": { label: "Audio Streaming", detail: "Resolve direct audio streams through Cadence's proxy" },
  "provider:lyrics": { label: "Lyrics", detail: "Provide synced or plain lyrics" },
  commands: { label: "Command Palette", detail: "Add actions to Ctrl+P Command Palette", optional: true },
  "ui:app": { label: "In-App Stage", detail: "Run an isolated interactive app or game inside Cadence" },
  "ui:customize": {
    label: "UI Customization",
    detail: "Reshape Cadence's layout, typography, wallpaper, and sanitized CSS (reversible anytime via Ctrl+Shift+0 Safe Mode)",
    sensitive: true,
  },
  "ui:widget": {
    label: "Chrome Widgets",
    detail: "Mount lightweight sandboxed mini-widgets into Cadence's titlebar, sidebar, transport dock, or stage",
    optional: true,
  },
  "ui:embed-video": { label: "Video Embed", detail: "Embed YouTube video playback inside the plugin stage", sensitive: true },
  "audio:control": { label: "Playback Control", detail: "Pause Cadence music or send a track into Cadence's audio queue", sensitive: true, optional: true },
  "audio:reactive": { label: "Audio Reactivity", detail: "Receive live beat/frequency energy and active track cover while playing", optional: true },
  network: { label: "Outbound Network", detail: "Fetch data from approved hosts via Cadence's SSRF-protected proxy", sensitive: true },
  "network:local": { label: "Local Network (LAN)", detail: "Connect to your self-hosted LAN/localhost media server (e.g., Navidrome)", sensitive: true },
  "local-folders": { label: "Local Music Folder", detail: "Read audio files strictly inside the folder you configure", sensitive: true },
  storage: { label: "Plugin Storage", detail: "Save isolated plugin settings, high scores, and game progress", optional: true },
};
