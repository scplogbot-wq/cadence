import { useCallback, useEffect, useRef, useState } from "react";
import {
  fetchSheetMusic,
  pickLocalScoreFile,
  type NotationMode,
  type SheetMusicData,
  type Track,
} from "../api/bridge";

const SHEET_CACHE_TTL_MS = 30 * 60_000;
const SHEET_CACHE_MAX = 12;

interface SheetCacheEntry {
  ts: number;
  data: SheetMusicData | null;
  error: string | null;
}

const sheetCache = new Map<string, SheetCacheEntry>();

function sheetCacheKey(title: string, artist: string, preferredUrl = "", queryOverride = ""): string {
  return `${title.trim().toLowerCase()}|${artist.trim().toLowerCase()}|${preferredUrl.trim()}|${queryOverride.trim().toLowerCase()}`;
}

function getFreshCached(key: string): SheetCacheEntry | null {
  const hit = sheetCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.ts > SHEET_CACHE_TTL_MS) {
    sheetCache.delete(key);
    return null;
  }
  return hit;
}

function putCache(key: string, entry: SheetCacheEntry): void {
  sheetCache.delete(key);
  sheetCache.set(key, entry);
  if (sheetCache.size > SHEET_CACHE_MAX) {
    const oldest = sheetCache.keys().next().value;
    if (oldest) sheetCache.delete(oldest);
  }
}

export function clearSheetMusicCache(): void {
  sheetCache.clear();
}

export interface UseSheetMusicState {
  sheetData: SheetMusicData | null;
  sheetLoading: boolean;
  sheetError: string | null;
  selectSheetVersion: (url: string) => void;
  searchCustomSheet: (query: string) => void;
  openLocalScore: () => Promise<void>;
  retrySheet: () => void;
}

/**
 * Race-safe Sheet Music & Guitar Tab loader keyed strictly on primitive track metadata
 * (never on full Track object identity) and only active when notationMode needs engraved scores.
 */
export function useSheetMusic(
  track: Track | null,
  enabled: boolean,
  notationMode: NotationMode,
): UseSheetMusicState {
  const [sheetData, setSheetData] = useState<SheetMusicData | null>(null);
  const [sheetLoading, setSheetLoading] = useState(false);
  const [sheetError, setSheetError] = useState<string | null>(null);
  const reqIdRef = useRef(0);

  const trackId = track?.id ?? "";
  const trackTitle = track?.title ?? "";
  const trackArtist = track?.artist ?? "";
  const trackProvider = track?.provider ?? "youtube";
  const wantsScore = enabled && notationMode !== "chords";

  const runFetch = useCallback(
    (title: string, artist: string, preferredUrl?: string, queryOverride?: string, bypassCache = false) => {
      const reqId = ++reqIdRef.current;
      const key = sheetCacheKey(title, artist, preferredUrl ?? "", queryOverride ?? "");
      if (!bypassCache) {
        const hit = getFreshCached(key);
        if (hit) {
          setSheetData(hit.data);
          setSheetError(hit.error);
          setSheetLoading(false);
          return;
        }
      }
      setSheetLoading(true);
      setSheetError(null);
      void fetchSheetMusic(title, artist, preferredUrl, queryOverride)
        .then((data) => {
          putCache(key, { ts: Date.now(), data, error: null });
          if (reqId === reqIdRef.current) {
            setSheetData(data);
            setSheetError(null);
          }
        })
        .catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          putCache(key, { ts: Date.now(), data: null, error: msg });
          if (reqId === reqIdRef.current) {
            setSheetData(null);
            setSheetError(msg);
          }
        })
        .finally(() => {
          if (reqId === reqIdRef.current) setSheetLoading(false);
        });
    },
    [],
  );

  useEffect(() => {
    if (!wantsScore || !trackId || trackProvider === "radio") {
      if (!wantsScore) {
        setSheetLoading(false);
      } else {
        reqIdRef.current += 1;
        setSheetData(null);
        setSheetError(null);
        setSheetLoading(false);
      }
      return;
    }
    runFetch(trackTitle, trackArtist);
  }, [wantsScore, trackId, trackTitle, trackArtist, trackProvider, runFetch]);

  const selectSheetVersion = useCallback(
    (url: string) => {
      if (!trackTitle) return;
      runFetch(trackTitle, trackArtist, url);
    },
    [trackTitle, trackArtist, runFetch],
  );

  const searchCustomSheet = useCallback(
    (query: string) => {
      const clean = query.trim();
      if (!clean) return;
      runFetch(trackTitle || clean, trackArtist, undefined, clean, true);
    },
    [trackTitle, trackArtist, runFetch],
  );

  const retrySheet = useCallback(() => {
    if (!trackTitle || trackProvider === "radio") return;
    runFetch(trackTitle, trackArtist, undefined, undefined, true);
  }, [trackTitle, trackArtist, trackProvider, runFetch]);

  const openLocalScore = useCallback(async () => {
    const reqId = ++reqIdRef.current;
    try {
      const loaded = await pickLocalScoreFile();
      if (!loaded || reqId !== reqIdRef.current) return;
      setSheetData(loaded);
      setSheetError(null);
      setSheetLoading(false);
    } catch (err) {
      if (reqId === reqIdRef.current) {
        setSheetError(err instanceof Error ? err.message : String(err));
      }
    }
  }, []);

  return {
    sheetData,
    sheetLoading,
    sheetError,
    selectSheetVersion,
    searchCustomSheet,
    openLocalScore,
    retrySheet,
  };
}
