// Typed host transport seams decoupling headless frontend controllers from Tauri IPC.

import type {
  AccountAuthResponse,
  AccountStatus,
  ChordChartData,
  LyricsData,
  PersistedState,
  PlaybackStream,
  SheetMusicData,
  SyncResult,
  Track,
} from "../api/bridge.ts";

export interface NotationTransport {
  fetchLyrics(title: string, artist: string, album?: string, durationMs?: number): Promise<LyricsData>;
  fetchChords(title: string, artist: string, preferredUrl?: string, queryOverride?: string): Promise<ChordChartData>;
  fetchSheetMusic(title: string, artist: string, preferredUrl?: string, queryOverride?: string): Promise<SheetMusicData>;
  pickLocalScoreFile(): Promise<SheetMusicData | null>;
}

export interface PlaybackTransport {
  resolveTrackStream(track: Track, forceRefresh?: boolean, preferredProvider?: string): Promise<PlaybackStream>;
  resolvePluginTrackStream?(track: Track): Promise<PlaybackStream>;
  prefetchTrackStream(track: Track): Promise<boolean>;
  fetchYouTubeUpNext(track: Track, limit?: number): Promise<Track[]>;
}

export interface StateSyncTransport {
  loadPersistedState(): Promise<PersistedState>;
  savePersistedState(state: PersistedState, expectedSignedIn?: boolean): Promise<void>;
  getAccountStatus(): Promise<AccountStatus>;
  syncAccountNow(): Promise<SyncResult>;
  signOutAccount(): Promise<AccountAuthResponse>;
}

export interface HostTransport extends NotationTransport, PlaybackTransport, StateSyncTransport {}
