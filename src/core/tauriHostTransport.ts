// Concrete HostTransport adapter binding Cadence's Tauri bridge + plugin runtime.

import {
  fetchChords,
  fetchLyrics,
  fetchSheetMusic,
  fetchYouTubeUpNext,
  getAccountStatus,
  loadPersistedState,
  pickLocalScoreFile,
  prefetchTrackStream,
  resolveTrackStream,
  savePersistedState,
  signOutAccount,
  syncAccountNow,
  type PlaybackStream,
  type Track,
} from "../api/bridge";
import type { HostTransport } from "./hostTransport";

export function createTauriHostTransport(
  resolvePluginTrackStream?: (track: Track) => Promise<PlaybackStream>,
): HostTransport {
  return {
    fetchLyrics,
    fetchChords,
    fetchSheetMusic,
    pickLocalScoreFile,
    resolveTrackStream,
    resolvePluginTrackStream,
    prefetchTrackStream,
    fetchYouTubeUpNext,
    loadPersistedState,
    savePersistedState,
    getAccountStatus,
    syncAccountNow,
    signOutAccount,
  };
}
