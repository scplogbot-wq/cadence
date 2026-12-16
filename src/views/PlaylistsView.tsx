import { FormEvent, memo, useCallback, useEffect, useRef, useState } from "react";
import { Download, Heart, ListMusic, Play, Plus, Trash2 } from "lucide-react";
import { Playlist, Track } from "../api/bridge";
import { TrackList } from "../components/TrackList";
import { sanitizeImportTarget, sanitizeSingleLine } from "../utils/sanitize";

interface PlaylistsViewProps {
  favorites: Track[]; playlists: Playlist[]; currentTrackId?: string; isPlaying: boolean;
  favoriteIds: Set<string>; proxyBase?: string; onCreatePlaylist: (name: string) => string;
  onDeletePlaylist: (id: string) => void; onImportPlaylistUrl: (urlOrId: string) => Promise<string | null>;
  onRemoveFromPlaylist: (playlistId: string, trackIndex: number) => void;
  onPlayTrack: (track: Track, index: number, list: Track[]) => void;
  onAddToQueue: (track: Track) => void; onToggleFavorite: (track: Track) => void;
  onAddToPlaylist?: (track: Track) => void;
}

export const PlaylistsView = memo(function PlaylistsView({
  favorites, playlists, currentTrackId, isPlaying, favoriteIds,
  onCreatePlaylist, onDeletePlaylist, onImportPlaylistUrl, onRemoveFromPlaylist,
  onPlayTrack, onAddToQueue, onToggleFavorite, onAddToPlaylist,
}: PlaylistsViewProps) {
  const [selectedId, setSelectedId] = useState("favorites");
  const [newName, setNewName] = useState("");
  const [importUrl, setImportUrl] = useState("");
  const [importError, setImportError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const confirmTimerRef = useRef<number | null>(null);
  const favoritesBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => () => {
    if (confirmTimerRef.current !== null) window.clearTimeout(confirmTimerRef.current);
  }, []);

  const clearDeleteConfirm = useCallback(() => {
    if (confirmTimerRef.current !== null) {
      window.clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = null;
    }
    setConfirmDeleteId(null);
  }, []);

  const requestDeletePlaylist = useCallback((pl: Playlist) => {
    if (pl.tracks.length === 0 || confirmDeleteId === pl.id) {
      clearDeleteConfirm();
      onDeletePlaylist(pl.id);
      setSelectedId("favorites");
      window.requestAnimationFrame(() => favoritesBtnRef.current?.focus({ preventScroll: true }));
      return;
    }
    clearDeleteConfirm();
    setConfirmDeleteId(pl.id);
    confirmTimerRef.current = window.setTimeout(() => {
      confirmTimerRef.current = null;
      setConfirmDeleteId(null);
    }, 3000);
  }, [clearDeleteConfirm, confirmDeleteId, onDeletePlaylist]);

  const activePlaylist = playlists.find((p) => p.id === selectedId);
  const effectiveId = selectedId === "favorites" || activePlaylist ? selectedId : "favorites";
  const shownTracks = effectiveId === "favorites" ? favorites : activePlaylist?.tracks ?? [];
  const activePlaylistId = activePlaylist?.id ?? null;

  const onRemoveTrack = useCallback((_track: Track, idx: number) => {
    if (activePlaylistId) onRemoveFromPlaylist(activePlaylistId, idx);
  }, [activePlaylistId, onRemoveFromPlaylist]);

  const handleCreate = (e: FormEvent) => {
    e.preventDefault();
    const clean = sanitizeSingleLine(newName, 120);
    if (!clean) return;
    setSelectedId(onCreatePlaylist(clean));
    setNewName("");
  };

  const handleImport = async (e: FormEvent) => {
    e.preventDefault();
    if (importing) return;
    const clean = sanitizeImportTarget(importUrl);
    if (!clean) {
      setImportError("Paste a valid https:// playlist link or spotify:playlist:/album:/track: URI.");
      return;
    }
    setImportError(null);
    setImporting(true);
    try {
      const id = await onImportPlaylistUrl(clean);
      if (id) { setSelectedId(id); setImportUrl(""); setImportError(null); }
      else setImportError("Could not import that playlist — verify the link is public and try again.");
    } catch (err) {
      setImportError(err instanceof Error ? err.message : String(err));
    } finally { setImporting(false); }
  };

  return (
    <div className="view-stack">
      <div className="view-header">
        <div className="view-header__copy">
          <h1 className="view-title">Playlists</h1>
          <p className="view-subtitle">Favorites, custom collections, and link imports</p>
        </div>
        {shownTracks.length > 0 && (
          <div className="view-header__actions">
            <button type="button" className="pill-btn pill-btn--accent pill-btn--sm" onClick={() => onPlayTrack(shownTracks[0], 0, shownTracks)}>
              <Play size={14} fill="currentColor" /><span>Play Collection</span>
            </button>
          </div>
        )}
      </div>

      <div className="glass-raised panel-card panel-card--stack">
        <form onSubmit={handleImport} className="pill-input-row">
          <input type="text" className="cadence-input cadence-input--grow" value={importUrl}
            onChange={(e) => { setImportUrl(e.target.value); if (importError) setImportError(null); }}
            placeholder="Paste a Spotify, YouTube Music, SoundCloud, or Deezer playlist link or spotify: URI..." aria-label="Universal playlist URL" />
          <button type="submit" className="pill-btn pill-btn--accent" disabled={importing || !importUrl.trim()}>
            <Download size={14} /><span>{importing ? "Importing…" : "Import Playlist"}</span>
          </button>
        </form>
        {importError && <div className="inline-error-text" role="alert">{importError}</div>}
        <div className="playlists-create-bar">
          <span className="field-hint">Supports Spotify playlists &amp; albums, YouTube Music playlists, SoundCloud sets, and Deezer links.</span>
          <form onSubmit={handleCreate} className="pill-input-row playlists-create-form">
            <input type="text" className="cadence-input cadence-input--sm" value={newName} onChange={(e) => setNewName(e.target.value)}
              placeholder="New playlist name..." aria-label="New playlist name" />
            <button type="submit" className="pill-btn pill-btn--sm" disabled={!newName.trim()}><Plus size={14} /><span>Create</span></button>
          </form>
        </div>
      </div>

      <div className="collection-pills-row">
        <button ref={favoritesBtnRef} type="button" className={`pill-btn pill-btn--sm ${effectiveId === "favorites" ? "pill-btn--accent" : ""}`} onClick={() => { clearDeleteConfirm(); setSelectedId("favorites"); }}>
          <Heart size={13} fill={effectiveId === "favorites" ? "currentColor" : "none"} /><span>Favorites ({favorites.length})</span>
        </button>
        {playlists.map((pl) => (
          <div key={pl.id} className="collection-pill-group">
            <button type="button" className={`pill-btn pill-btn--sm ${effectiveId === pl.id ? "pill-btn--accent" : ""}`} onClick={() => { clearDeleteConfirm(); setSelectedId(pl.id); }}>
              <ListMusic size={13} /><span>{pl.name} ({pl.tracks.length})</span>
              {pl.source && <span className="collection-source-tag">{pl.source}</span>}
            </button>
            {effectiveId === pl.id && (
              confirmDeleteId === pl.id ? (
                <button type="button" className="pill-btn pill-btn--sm pill-btn--danger" aria-label={`Confirm deleting playlist ${pl.name}`}
                  onClick={() => requestDeletePlaylist(pl)}>
                  <Trash2 size={13} /><span>Confirm?</span>
                </button>
              ) : (
                <button type="button" className="icon-circle icon-circle--sm" aria-label={`Delete playlist ${pl.name}`} title="Delete playlist"
                  onClick={() => requestDeletePlaylist(pl)}><Trash2 size={14} /></button>
              )
            )}
          </div>
        ))}
      </div>

      <TrackList tracks={shownTracks} currentTrackId={currentTrackId} isPlaying={isPlaying} favoriteIds={favoriteIds}
        onPlayTrack={onPlayTrack} onAddToQueue={onAddToQueue} onToggleFavorite={onToggleFavorite}
        onAddToPlaylist={effectiveId === "favorites" ? onAddToPlaylist : undefined}
        onRemoveTrack={activePlaylistId ? onRemoveTrack : undefined}
        emptyTitle={effectiveId === "favorites" ? "No favorites saved yet" : "This playlist is empty"}
        emptyHint="Paste a playlist link above, or favorite any track from Discover." />
    </div>
  );
});
