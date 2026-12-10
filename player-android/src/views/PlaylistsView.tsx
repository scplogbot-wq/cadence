import { FormEvent, memo, useCallback, useState } from "react";
import { Download, Heart, ListMusic, Play, Plus, Trash2 } from "lucide-react";
import { Playlist, Track } from "../api/bridge";
import { TrackList } from "../components/TrackList";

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
    if (!newName.trim()) return;
    const createdId = onCreatePlaylist(newName.trim());
    setSelectedId(createdId);
    setNewName("");
  };

  const handleImport = async (e: FormEvent) => {
    e.preventDefault();
    if (!importUrl.trim() || importing) return;
    setImporting(true);
    try {
      const importedId = await onImportPlaylistUrl(importUrl.trim());
      if (importedId) {
        setSelectedId(importedId);
        setImportUrl("");
      }
    } finally {
      setImporting(false);
    }
  };

  return (
    <div>
      <div className="view-header">
        <div>
          <h1 className="view-title">Playlists & Importer</h1>
          <p className="view-subtitle">
            Import Spotify, YouTube Music, YouTube, SoundCloud, or Deezer playlists — every song resolves automatically to a playable audio stream
          </p>
        </div>

        {shownTracks.length > 0 && (
          <button
            type="button"
            className="pill-btn pill-btn--accent"
            onClick={() => onPlayTrack(shownTracks[0], 0, shownTracks)}
          >
            <Play size={15} fill="currentColor" />
            <span>Play Collection</span>
          </button>
        )}
      </div>

      <div
        className="glass-raised"
        style={{ padding: 16, marginBottom: 18, display: "flex", flexDirection: "column", gap: 12 }}
      >
        <form onSubmit={handleImport} className="pill-input-row">
          <input
            type="text"
            className="pill-input"
            style={{ flex: "1 1 200px", minWidth: 0, width: "100%" }}
            value={importUrl}
            onChange={(e) => setImportUrl(e.target.value)}
            placeholder="Paste Spotify, YouTube Music, SoundCloud set, or Deezer playlist/album URL..."
            aria-label="Universal playlist URL"
          />
          <button
            type="submit"
            className="pill-btn pill-btn--accent"
            disabled={importing || !importUrl.trim()}
          >
            <Download size={14} />
            <span>{importing ? "Importing..." : "Import Playlist"}</span>
          </button>
        </form>

        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            <span className="provider-pill">Spotify Playlists & Albums</span>
            <span className="provider-pill">YouTube Music Playlists</span>
            <span className="provider-pill">SoundCloud Sets & Profiles</span>
            <span className="provider-pill">Deezer Playlists</span>
          </div>

          <form onSubmit={handleCreate} className="pill-input-row" style={{ gap: 8 }}>
            <input
              type="text"
              className="pill-input"
              style={{ height: 34, minWidth: 160, fontSize: 12.5 }}
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="New blank playlist..."
              aria-label="New playlist name"
            />
            <button
              type="submit"
              className="pill-btn"
              disabled={!newName.trim()}
              style={{ minHeight: 34, padding: "6px 13px", fontSize: 12.5 }}
            >
              <Plus size={14} />
              <span>Create</span>
            </button>
          </form>
        </div>
      </div>

      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 18 }}>
        <button
          type="button"
          className={`pill-btn ${effectiveSelectedId === "favorites" ? "pill-btn--accent" : ""}`}
          onClick={() => setSelectedId("favorites")}
        >
          <Heart size={14} fill={effectiveSelectedId === "favorites" ? "currentColor" : "none"} />
          <span>Favorites ({favorites.length})</span>
        </button>

        {playlists.map((pl) => (
          <div key={pl.id} style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
            <button
              type="button"
              className={`pill-btn ${effectiveSelectedId === pl.id ? "pill-btn--accent" : ""}`}
              onClick={() => setSelectedId(pl.id)}
            >
              <ListMusic size={14} />
              <span>
                {pl.name} ({pl.tracks.length})
              </span>
              {pl.source && (
                <span
                  style={{
                    fontSize: 10,
                    opacity: 0.8,
                    padding: "1px 6px",
                    borderRadius: 9999,
                    background: "var(--chip-overlay)",
                  }}
                >
                  {pl.source}
                </span>
              )}
            </button>
            {effectiveSelectedId === pl.id && (
              <button
                type="button"
                className="icon-circle"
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
        emptyHint="Paste any Spotify, YouTube Music, SoundCloud, or Deezer playlist link above — or click the heart/plus on any song."
      />
    </div>
  );
});
