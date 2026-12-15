import { useEffect, useSyncExternalStore } from "react";
import type { NotationMode, Track } from "../api/bridge";
import type { TrackNotationController, TrackNotationSnapshot } from "../core/trackNotation";

export interface UseTrackNotationResult extends TrackNotationSnapshot {
  retryLyrics: () => void;
  selectChordVersion: (url: string) => void;
  searchCustomChordChart: (query: string) => void;
  selectSheetVersion: (url: string) => void;
  searchCustomSheet: (query: string) => void;
  openLocalScore: () => Promise<void>;
  retrySheet: () => void;
}

/**
 * Thin React subscription hook binding a headless `TrackNotationController`
 * keyed strictly on primitive track metadata (never on full Track object identity).
 */
export function useTrackNotation(
  controller: TrackNotationController,
  track: Track | null,
  chordsEnabled: boolean,
  notationMode: NotationMode,
): UseTrackNotationResult {
  const snap = useSyncExternalStore(controller.subscribe, controller.getSnapshot);

  const trackId = track?.id ?? "";
  const trackTitle = track?.title ?? "";
  const trackArtist = track?.artist ?? "";
  const trackAlbum = track?.album ?? "";
  const trackDurationMs = track?.durationMs ?? 0;
  const trackProvider = track?.provider ?? "youtube";

  useEffect(() => {
    controller.syncTrack(trackId ? track : null, { chordsEnabled, notationMode });
    // Intentionally keyed on primitive track fields rather than object identity
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [controller, trackId, trackTitle, trackArtist, trackAlbum, trackDurationMs, trackProvider, chordsEnabled, notationMode]);

  return {
    ...snap,
    retryLyrics: controller.retryLyrics,
    selectChordVersion: controller.selectChordVersion,
    searchCustomChordChart: controller.searchCustomChordChart,
    selectSheetVersion: controller.selectSheetVersion,
    searchCustomSheet: controller.searchCustomSheet,
    openLocalScore: controller.openLocalScore,
    retrySheet: controller.retrySheet,
  };
}
