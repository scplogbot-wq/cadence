import { FormEvent, memo, useCallback, useState } from "react";
import { Download, Heart, ListMusic, Play, Plus, Trash2 } from "lucide-react";
import { Playlist, Track } from "../api/bridge";
import { TrackList } from "../components/TrackList";
import { sanitizeExternalUrl, sanitizeSingleLine } from "../utils/sanitize";

interface PlaylistsViewProps {
  favorites: Track[];
  playlists: Playlist[];
  currentTrackId?: string;
  isPlaying: boolean;
  favoriteIds: Set<string>;
  proxyBase: string;
  onCreatePlaylist: (name: string) => string;
  onDeletePlaylist: (id: string) => void;
  onImportPlaylistUrl: (urlOrId: string) => Promise<string | null>;
  onRemoveFromPlaylist: (playlistId: string, trackIndex: number) => void;
  onPlayTrack: (track: Track, index: number, list: Track[]) => void;
  onAddToQueue: (track: Track) => void;
  onToggleFavorite: (track: Track) => void;
}

export const PlaylistsView = memo(function PlaylistsView({
  favorites,
  playlists,
  currentTrackId,
  isPlaying,
  favoriteIds,
  proxyBase,
  onCreatePlaylist,
  onDeletePlaylist,
  onImportPlaylistUrl,
  onRemoveFromPlaylist,
  onPlayTrack,
  onAddToQueue,
  onToggleFavorite,
}: PlaylistsViewProps) {
  const [selectedId, setSelectedId] = useState<string>("favorites");
  const [newName, setNewName] = useState("");
  const [importUrl, setImportUrl] = useState("");
  const [importing, setImporting] = useState(false);

  const activePlaylist = playlists.find((p) => p.id === selectedId);
  const effectiveSelectedId = selectedId === "favorites" || activePlaylist ? selectedId : "favorites";
  const shownTracks = effectiveSelectedId === "favorites" ? favorites : activePlaylist?.tracks ?? [];
  const activePlaylistId = activePlaylist?.id ?? null;

  const handleRemoveTrackFromActive = useCallback(
    (_track: Track, idx: number) => {
      if (activePlaylistId) onRemoveFromPlaylist(activePlaylistId, idx);
    },
    [activePlaylistId, onRemoveFromPlaylist],
  );

  const handleCreate = (e: FormEvent) => {
    e.preventDefault();
    const clean = sanitizeSingleLine(newName, 120);
    if (!clean) return;
    const createdId = onCreatePlaylist(clean);
    setSelectedId(createdId);
    setNewName("");
  };

  const handleImport = async (e: FormEvent) => {
    e.preventDefault();
    const clean = sanitizeExternalUrl(importUrl, { allowHttp: true });
    if (!clean || importing) return;
    setImporting(true);
    try {
      const importedId = await onImportPlaylistUrl(clean);
      if (importedId) {
        setSelectedId(importedId);
        setImportUrl("");
      }
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className="view-stack">
      <div className="view-header">
        <div className="view-header__copy">
          <h1 className="view-title">Playlists</h1>
          <p className="view-subtitle">
            Favorites, custom collections, and link imports
          </p>
        </div>

        {shownTracks.length > 0 && (
          <div className="view-header__actions">
            <button
              type="button"
              className="pill-btn pill-btn--accent pill-btn--sm"
              onClick={() => onPlayTrack(shownTracks[0], 0, shownTracks)}
            >
              <Play size={14} fill="currentColor" />
              <span>Play Collection</span>
            </button>
          </div>
        )}
      </div>

      <div className="glass-raised panel-card panel-card--stack">
        <form onSubmit={handleImport} className="pill-input-row">
          <input
            type="text"
            className="cadence-input cadence-input--grow"
            value={importUrl}
            onChange={(e) => setImportUrl(e.target.value)}
            placeholder="Paste a Spotify, YouTube Music, SoundCloud, or Deezer playlist link..."
            aria-label="Universal playlist URL"
          />
          <button
            type="submit"
            className="pill-btn pill-btn--accent"
            disabled={importing || !importUrl.trim()}
          >
            <Download size={14} />
            <span>{importing ? "Importing…" : "Import Playlist"}</span>
          </button>
        </form>

        <div className="playlists-create-bar">
          <span className="field-hint">
            Supports Spotify playlists &amp; albums, YouTube Music playlists, SoundCloud sets, and Deezer links.
          </span>

          <form onSubmit={handleCreate} className="pill-input-row playlists-create-form">
            <input
              type="text"
              className="cadence-input cadence-input--sm"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="New playlist name..."
              aria-label="New playlist name"
            />
            <button
              type="submit"
              className="pill-btn pill-btn--sm"
              disabled={!newName.trim()}
            >
              <Plus size={14} />
              <span>Create</span>
            </button>
          </form>
        </div>
      </div>

      <div className="collection-pills-row">
        <button
          type="button"
          className={`pill-btn pill-btn--sm ${effectiveSelectedId === "favorites" ? "pill-btn--accent" : ""}`}
          onClick={() => setSelectedId("favorites")}
        >
          <Heart size={13} fill={effectiveSelectedId === "favorites" ? "currentColor" : "none"} />
          <span>Favorites ({favorites.length})</span>
        </button>

        {playlists.map((pl) => (
          <div key={pl.id} className="collection-pill-group">
            <button
              type="button"
              className={`pill-btn pill-btn--sm ${effectiveSelectedId === pl.id ? "pill-btn--accent" : ""}`}
              onClick={() => setSelectedId(pl.id)}
            >
              <ListMusic size={13} />
              <span>
                {pl.name} ({pl.tracks.length})
              </span>
              {pl.source && <span className="collection-source-tag">{pl.source}</span>}
            </button>
            {effectiveSelectedId === pl.id && (
              <button
                type="button"
                className="icon-circle icon-circle--sm"
                onClick={() => {
                  onDeletePlaylist(pl.id);
                  setSelectedId("favorites");
                }}
                aria-label={`Delete playlist ${pl.name}`}
                title="Delete playlist"
              >
                <Trash2 size={14} />
              </button>
            )}
          </div>
        ))}
      </div>

      <TrackList
        tracks={shownTracks}
        currentTrackId={currentTrackId}
        isPlaying={isPlaying}
        favoriteIds={favoriteIds}
        proxyBase={proxyBase}
        onPlayTrack={onPlayTrack}
        onAddToQueue={onAddToQueue}
        onToggleFavorite={onToggleFavorite}
        onRemoveTrack={activePlaylistId ? handleRemoveTrackFromActive : undefined}
        emptyTitle={
          effectiveSelectedId === "favorites" ? "No favorites saved yet" : "This playlist is empty"
        }
        emptyHint="Paste a playlist link above, or favorite any track from Discover."
      />
    </div>
  );
});
