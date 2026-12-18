import { FormEvent, memo, useEffect, useRef, useState } from "react";
import {
  Activity, ArrowDown, ArrowUp, CheckCircle2, Download, ExternalLink, Link2,
  Play, Radio, RefreshCw, Save, ShieldCheck, User, XCircle,
} from "lucide-react";
import {
  AudiusLibrary, checkProvidersHealth, fetchAudiusUserLibrary, fetchSoundCloudLibrary,
  fetchSpotifyUserPlaylists, ImportedPlaylist, LinkedAccounts, openAuthWindow,
  ProviderHealth, SoundCloudLibrary, Track,
} from "../api/bridge";
import { sanitizeExternalUrl, sanitizeHandle, sanitizeHeaderToken, sanitizeImportTarget } from "../utils/sanitize";
import { ArtworkImg } from "../components/ArtworkImg";
import { CadenceSwitch } from "../components/CadenceControls";
import { TrackList } from "../components/TrackList";
import { providerLabel } from "../utils/format";

interface AccountsViewProps {
  accounts: LinkedAccounts; proxyBase?: string; currentTrackId?: string; isPlaying: boolean;
  favoriteIds: Set<string>; onUpdateAccounts: (next: LinkedAccounts) => Promise<void>;
  onImportPlaylistObject: (pl: ImportedPlaylist) => void; onImportUrl: (url: string) => Promise<string | null>;
  onQuickSearch: (query: string) => void; onPlayTrack: (track: Track, index: number, list: Track[]) => void;
  onAddToQueue: (track: Track) => void; onToggleFavorite: (track: Track) => void;
  onAddToPlaylist: (track: Track) => void; onToast: (msg: string) => void;
}

const CASCADE_PROVIDERS = [
  { id: "youtube", label: "YouTube Music", hint: "Direct AAC streams and Auto-Radio" },
  { id: "soundcloud", label: "SoundCloud", hint: "HLS streaming with linked likes and sets" },
  { id: "jiosaavn", label: "JioSaavn", hint: "320 / 160 / 96 kbps AAC catalog" },
  { id: "audius", label: "Audius", hint: "320 kbps MP3 decentralized catalog" },
  { id: "jamendo", label: "Jamendo", hint: "Creative Commons MP3 (requires free Client ID)" },
  { id: "archive", label: "Archive.org", hint: "Open-access live concerts and recordings" },
];

export const AccountsView = memo(function AccountsView({
  accounts, currentTrackId, isPlaying, favoriteIds, onUpdateAccounts,
  onImportPlaylistObject, onImportUrl, onQuickSearch, onPlayTrack, onAddToQueue,
  onToggleFavorite, onAddToPlaylist, onToast,
}: AccountsViewProps) {
  const [draft, setDraft] = useState<LinkedAccounts>(accounts);
  const [tab, setTab] = useState<"soundcloud" | "spotify" | "youtube" | "more">("soundcloud");
  const [scLib, setScLib] = useState<SoundCloudLibrary | null>(null);
  const [scLoading, setScLoading] = useState(false);
  const [scError, setScError] = useState<string | null>(null);
  const [scSubTab, setScSubTab] = useState<"likes" | "tracks" | "sets">("likes");
  const [auLib, setAuLib] = useState<AudiusLibrary | null>(null);
  const [auSubTab, setAuSubTab] = useState<"tracks" | "favorites">("tracks");
  const [auLoading, setAuLoading] = useState(false);
  const [auError, setAuError] = useState<string | null>(null);
  const [spotifyUrl, setSpotifyUrl] = useState("");
  const [spotifyBusy, setSpotifyBusy] = useState(false);
  const [spotifyPlaylists, setSpotifyPlaylists] = useState<ImportedPlaylist[]>([]);
  const [health, setHealth] = useState<ProviderHealth[]>([]);
  const [healthLoading, setHealthLoading] = useState(false);

  const scReqIdRef = useRef(0);
  const auReqIdRef = useRef(0);
  const spReqIdRef = useRef(0);
  const healthReqIdRef = useRef(0);

  const lastAccountsRef = useRef(accounts);
  useEffect(() => {
    const prevProp = lastAccountsRef.current;
    if (prevProp !== accounts) {
      lastAccountsRef.current = accounts;
      setDraft((cur) => {
        const next: LinkedAccounts = { ...cur };
        (Object.keys(accounts) as Array<keyof LinkedAccounts>).forEach((k) => {
          const prevVal = prevProp[k];
          const nextVal = accounts[k];
          const curVal = cur[k];
          const sameAsPrev = Array.isArray(curVal) && Array.isArray(prevVal)
            ? curVal.length === prevVal.length && curVal.every((v, i) => v === prevVal[i])
            : curVal === prevVal;
          const propChanged = Array.isArray(nextVal) && Array.isArray(prevVal)
            ? nextVal.length !== prevVal.length || nextVal.some((v, i) => v !== prevVal[i])
            : nextVal !== prevVal;
          if (sameAsPrev || propChanged) {
            (next as Record<keyof LinkedAccounts, LinkedAccounts[keyof LinkedAccounts]>)[k] = nextVal;
          }
        });
        return next;
      });
    }
  }, [accounts]);

  const listProps = { currentTrackId, isPlaying, favoriteIds, onPlayTrack, onAddToQueue, onToggleFavorite, onAddToPlaylist };

  const sanitizeDraft = (src: LinkedAccounts): LinkedAccounts => ({
    ...src,
    soundcloudHandle: sanitizeHandle(src.soundcloudHandle, 120),
    soundcloudToken: sanitizeHeaderToken(src.soundcloudToken, 4096),
    soundcloudClientId: sanitizeHeaderToken(src.soundcloudClientId, 256),
    spotifyToken: sanitizeHeaderToken(src.spotifyToken, 4096),
    youtubeCookie: sanitizeHeaderToken(src.youtubeCookie, 16384),
    youtubePoToken: sanitizeHeaderToken(src.youtubePoToken, 4096),
    invidiousInstance: src.invidiousInstance.trim() ? sanitizeExternalUrl(src.invidiousInstance, { allowHttp: false }) ?? "" : "",
    audiusHandle: sanitizeHandle(src.audiusHandle, 120),
    jamendoClientId: sanitizeHeaderToken(src.jamendoClientId, 256),
    listenbrainzUser: sanitizeHandle(src.listenbrainzUser, 120),
  });

  const commitPatch = async (patch: Partial<LinkedAccounts>, msg?: string): Promise<boolean> => {
    if (patch.invidiousInstance !== undefined && patch.invidiousInstance.trim()
      && !sanitizeExternalUrl(patch.invidiousInstance, { allowHttp: false })) {
      onToast("Invidious instance URL must use https://");
      return false;
    }
    const clean = sanitizeDraft({ ...accounts, ...patch });
    setDraft((prev) => ({ ...prev, ...patch, ...(patch.invidiousInstance !== undefined ? { invidiousInstance: clean.invidiousInstance } : {}) }));
    try {
      await onUpdateAccounts(clean);
      if (msg) onToast(msg);
      return true;
    } catch (e) {
      onToast(e instanceof Error ? e.message : "Failed to save source settings");
      return false;
    }
  };

  const runHealthCheck = async () => {
    const reqId = ++healthReqIdRef.current;
    setHealthLoading(true);
    try {
      if (draft.invidiousInstance.trim() && !sanitizeExternalUrl(draft.invidiousInstance, { allowHttp: false })) {
        onToast("Invidious instance URL must use https://");
        return;
      }
      const clean = sanitizeDraft(draft);
      setDraft(clean);
      await onUpdateAccounts(clean);
      const res = await checkProvidersHealth();
      if (reqId === healthReqIdRef.current) setHealth(res);
    } catch (e) {
      if (reqId === healthReqIdRef.current) onToast(e instanceof Error ? e.message : "Source health check failed");
    } finally {
      if (reqId === healthReqIdRef.current) setHealthLoading(false);
    }
  };

  const syncSoundCloud = async (handleRaw: string, nextDraft = draft) => {
    const handle = sanitizeHandle(handleRaw, 120);
    if (!handle) {
      onToast("Enter a valid SoundCloud username or profile URL.");
      return;
    }
    const reqId = ++scReqIdRef.current;
    setScLoading(true); setScError(null);
    try {
      const ok = await commitPatch({
        soundcloudHandle: handle,
        soundcloudToken: nextDraft.soundcloudToken,
        soundcloudClientId: nextDraft.soundcloudClientId,
      });
      if (!ok || reqId !== scReqIdRef.current) return;
      const lib = await fetchSoundCloudLibrary(handle);
      if (reqId !== scReqIdRef.current) return;
      setScLib(lib); onToast(`Linked SoundCloud: ${lib.username}`);
    } catch (e) {
      if (reqId === scReqIdRef.current) setScError(e instanceof Error ? e.message : String(e));
    } finally {
      if (reqId === scReqIdRef.current) setScLoading(false);
    }
  };

  const syncAudius = async (e: FormEvent) => {
    e.preventDefault();
    const handle = sanitizeHandle(draft.audiusHandle, 120);
    if (!handle) {
      onToast("Enter a valid Audius handle.");
      return;
    }
    const reqId = ++auReqIdRef.current;
    setAuLoading(true); setAuError(null);
    try {
      const ok = await commitPatch({ audiusHandle: handle });
      if (!ok || reqId !== auReqIdRef.current) return;
      const lib = await fetchAudiusUserLibrary(handle);
      if (reqId !== auReqIdRef.current) return;
      setAuLib(lib);
      setAuSubTab(lib.tracks.length > 0 ? "tracks" : "favorites");
      onToast(`Linked Audius: ${lib.name}`);
    } catch (err) {
      if (reqId === auReqIdRef.current) setAuError(err instanceof Error ? err.message : String(err));
    } finally {
      if (reqId === auReqIdRef.current) setAuLoading(false);
    }
  };

  const openAuth = (svc: "soundcloud" | "spotify" | "youtube" | "jamendo") =>
    void openAuthWindow(svc).catch((e) => onToast(e instanceof Error ? e.message : String(e)));

  const importSpotify = async (urlRaw: string, clearInput = false) => {
    const clean = sanitizeImportTarget(urlRaw);
    if (!clean || spotifyBusy) {
      if (clearInput && urlRaw.trim() && !clean) onToast("Enter a valid https:// Spotify URL or spotify:playlist:/album:/track: URI");
      return;
    }
    setSpotifyBusy(true);
    try { const ok = await onImportUrl(clean); if (clearInput && ok) setSpotifyUrl(""); }
    finally { setSpotifyBusy(false); }
  };

  const loadMySpotify = async () => {
    const cleanToken = sanitizeHeaderToken(draft.spotifyToken, 4096);
    if (!cleanToken) return onToast("Paste a Spotify access token first, or import any public Spotify URL above.");
    const reqId = ++spReqIdRef.current;
    setSpotifyBusy(true);
    try {
      const ok = await commitPatch({ spotifyToken: cleanToken });
      if (!ok || reqId !== spReqIdRef.current) return;
      const list = await fetchSpotifyUserPlaylists(cleanToken);
      if (reqId !== spReqIdRef.current) return;
      setSpotifyPlaylists(list); onToast(`Loaded ${list.length} playlists from your Spotify account`);
    } catch (e) {
      if (reqId === spReqIdRef.current) onToast(e instanceof Error ? e.message : String(e));
    } finally {
      if (reqId === spReqIdRef.current) setSpotifyBusy(false);
    }
  };

  const allIds = CASCADE_PROVIDERS.map((p) => p.id);
  const knownIds = new Set(allIds);
  const order: string[] = [];
  const seenOrder = new Set<string>();
  for (const rawId of draft.providerOrder) {
    const low = rawId.toLowerCase();
    if (knownIds.has(low) && !seenOrder.has(low)) { seenOrder.add(low); order.push(low); }
  }
  for (const id of allIds) {
    if (!seenOrder.has(id)) { seenOrder.add(id); order.push(id); }
  }

  const toggleProvider = (id: string) => {
    const low = id.toLowerCase(), dis = new Set(draft.disabledProviders.map((d) => d.toLowerCase()));
    dis.has(low) ? dis.delete(low) : dis.add(low);
    void commitPatch({ disabledProviders: [...dis] });
  };
  const moveProvider = (index: number, delta: number) => {
    const target = index + delta;
    if (target < 0 || target >= order.length) return;
    const copy = [...order]; const [item] = copy.splice(index, 1); copy.splice(target, 0, item);
    void commitPatch({ providerOrder: copy });
  };

  return (
    <div className="view-stack">
      <div className="view-header">
        <div className="view-header__copy">
          <h1 className="view-title">Sources &amp; Links</h1>
          <p className="view-subtitle">Connected music libraries and stream fallback order</p>
        </div>
        <div className="view-header__actions">
          <button type="button" className="pill-btn pill-btn--accent pill-btn--sm" onClick={() => void runHealthCheck()} disabled={healthLoading}>
            <Activity size={14} className={healthLoading ? "spin-icon" : ""} /><span>{healthLoading ? "Checking…" : "Test Sources"}</span>
          </button>
        </div>
      </div>

      {health.length > 0 && (
        <div className="health-grid">
          {health.map((item) => (
            <div key={item.id} className="glass-raised health-card">
              <div className="health-card__head">
                <span className="health-card__name">{item.name}</span>
                <span className={`health-badge mono-num ${item.ok ? "health-badge--ok" : "health-badge--err"}`}>
                  {item.ok ? <CheckCircle2 size={13} /> : <XCircle size={13} />}<span>{item.latencyMs}ms</span>
                </span>
              </div>
              <div className="health-card__detail">{item.detail}</div>
            </div>
          ))}
        </div>
      )}

      <div className="toolbar-row">
        <div className="pill-tabs" role="tablist" aria-label="Music sources">
          {([["soundcloud", "SoundCloud"], ["spotify", "Spotify"], ["youtube", "YouTube Music"], ["more", "Priority & More"]] as const).map(([id, label]) => (
            <button key={id} type="button" role="tab" aria-selected={tab === id}
              className={`pill-tab ${tab === id ? "pill-tab--active" : ""}`} onClick={() => setTab(id)}>{label}</button>
          ))}
        </div>
      </div>

      {tab === "soundcloud" && (
        <div className="view-stack">
          <div className="glass-raised panel-card panel-card--stack">
            <div className="panel-card__head">
              <div>
                <div className="panel-card__title">SoundCloud Library</div>
                <div className="panel-card__hint">Connect your handle to browse likes, uploads, and playlists via HLS playback</div>
              </div>
              <button type="button" className="pill-btn pill-btn--ghost pill-btn--sm" onClick={() => openAuth("soundcloud")}><ExternalLink size={13} /><span>Sign In</span></button>
            </div>
            <form onSubmit={(e) => { e.preventDefault(); void syncSoundCloud(draft.soundcloudHandle); }} className="pill-input-row">
              <input type="text" className="cadence-input cadence-input--grow" value={draft.soundcloudHandle}
                onChange={(e) => setDraft({ ...draft, soundcloudHandle: e.target.value })}
                placeholder="SoundCloud username or https://soundcloud.com/..." aria-label="SoundCloud handle" />
              <button type="submit" className="pill-btn pill-btn--accent" disabled={scLoading || !draft.soundcloudHandle.trim()}>
                <Link2 size={14} /><span>{scLoading ? "Loading…" : "Link & Sync"}</span>
              </button>
              <button type="button" className="pill-btn" disabled={scLoading} onClick={() => { const next = { ...draft, soundcloudHandle: "monstercat" }; setDraft(next); void syncSoundCloud("monstercat", next); }}>
                Preview Monstercat
              </button>
            </form>
            <form onSubmit={(e) => { e.preventDefault(); void commitPatch({ soundcloudToken: draft.soundcloudToken, soundcloudClientId: draft.soundcloudClientId }, "Saved SoundCloud credentials"); }} className="pill-input-row">
              <input type="password" className="cadence-input cadence-input--grow" value={draft.soundcloudToken}
                onChange={(e) => setDraft({ ...draft, soundcloudToken: e.target.value })} placeholder="Optional OAuth token (private playlists & Go+)" aria-label="SoundCloud OAuth token" />
              <input type="text" className="cadence-input cadence-input--grow" value={draft.soundcloudClientId}
                onChange={(e) => setDraft({ ...draft, soundcloudClientId: e.target.value })} placeholder="Optional custom client_id (auto-detected by default)" aria-label="SoundCloud client ID" />
              <button type="submit" className="pill-btn"><Save size={14} /><span>Save</span></button>
            </form>
          </div>

          {scError && (
            <div className="empty-capsule empty-capsule--flush" role="alert">
              <div className="empty-capsule__title">SoundCloud sync error</div>
              <div className="empty-capsule__hint">{scError}</div>
              {draft.soundcloudHandle.trim() && (
                <button type="button" className="pill-btn pill-btn--accent pill-btn--sm" disabled={scLoading}
                  onClick={() => void syncSoundCloud(draft.soundcloudHandle)}>
                  <RefreshCw size={13} className={scLoading ? "spin-icon" : ""} aria-hidden="true" /><span>Retry</span>
                </button>
              )}
            </div>
          )}

          {scLib && (
            <div className="view-stack">
              <div className="glass-raised profile-hero">
                <div className="profile-hero__identity">
                  <div className="avatar-squircle avatar-squircle--md"><ArtworkImg rawUrl={scLib.avatarUrl} size="thumb" alt={scLib.username} fallback={<User size={22} />} /></div>
                  <div className="profile-hero__copy">
                    <div className="profile-hero__name">{scLib.username}</div>
                    <div className="profile-hero__sub">{scLib.followers.toLocaleString()} followers · {scLib.likes.length} likes · {scLib.playlists.length} sets</div>
                  </div>
                </div>
                <div className="pill-tabs" role="tablist" aria-label="SoundCloud library sections">
                  {([["likes", `Likes (${scLib.likes.length})`], ["tracks", `Tracks (${scLib.tracks.length})`], ["sets", `Playlists (${scLib.playlists.length})`]] as const).map(([id, label]) => (
                    <button key={id} type="button" role="tab" aria-selected={scSubTab === id} className={`pill-tab ${scSubTab === id ? "pill-tab--active" : ""}`} onClick={() => setScSubTab(id)}>{label}</button>
                  ))}
                </div>
              </div>
              {scSubTab === "likes" && <TrackList tracks={scLib.likes} {...listProps} emptyTitle="No public SoundCloud likes" />}
              {scSubTab === "tracks" && <TrackList tracks={scLib.tracks} {...listProps} emptyTitle="No SoundCloud uploads found" />}
              {scSubTab === "sets" && (!scLib.playlists.length ? (
                <div className="empty-capsule"><div className="empty-capsule__title">No public SoundCloud playlists found</div><div className="empty-capsule__hint">Add a SoundCloud OAuth token above to access private sets.</div></div>
              ) : (
                <div className="card-grid">
                  {scLib.playlists.map((pl, idx) => (
                    <div key={`${pl.name}-${idx}`} className="media-card">
                      <div className="media-card__art" role={pl.tracks.length ? "button" : undefined} tabIndex={pl.tracks.length ? 0 : -1}
                        aria-label={pl.tracks.length ? `Play ${pl.name}` : undefined}
                        onClick={() => pl.tracks.length && onPlayTrack(pl.tracks[0], 0, pl.tracks)}
                        onKeyDown={(e) => {
                          if (pl.tracks.length && (e.key === "Enter" || e.key === " ")) {
                            e.preventDefault(); e.stopPropagation(); onPlayTrack(pl.tracks[0], 0, pl.tracks);
                          }
                        }}>
                        <ArtworkImg rawUrl={pl.artworkUrl} size="card" alt={pl.name} fallback={<Radio size={32} />} />
                        {pl.tracks.length > 0 && <span className="media-card__play" aria-hidden="true"><Play size={16} fill="currentColor" /></span>}
                      </div>
                      <div className="media-card__title">{pl.name}</div>
                      <div className="media-card__sub">{pl.tracks.length} tracks · SoundCloud</div>
                      <div className="media-card__actions">
                        <button type="button" className="pill-btn pill-btn--accent pill-btn--sm media-card__primary-btn" disabled={!pl.tracks.length}
                          onClick={() => pl.tracks.length && onPlayTrack(pl.tracks[0], 0, pl.tracks)}><Play size={12} fill="currentColor" /><span>Play</span></button>
                        <button type="button" className="pill-btn pill-btn--sm" onClick={() => onImportPlaylistObject(pl)} title="Save to Cadence Playlists" aria-label={`Save ${pl.name} to Playlists`}><Download size={12} /></button>
                      </div>
                    </div>
                  ))}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {tab === "spotify" && (
        <div className="view-stack">
          <form onSubmit={(e) => { e.preventDefault(); void importSpotify(spotifyUrl, true); }} className="glass-raised panel-card panel-card--stack">
            <div className="panel-card__head">
              <div>
                <div className="panel-card__title">Import from Spotify</div>
                <div className="panel-card__hint">Paste any public playlist, album, or track URL — no Spotify login required</div>
              </div>
              <button type="button" className="pill-btn pill-btn--ghost pill-btn--sm" onClick={() => openAuth("spotify")}><ExternalLink size={13} /><span>Open Spotify</span></button>
            </div>
            <div className="pill-input-row">
              <input type="text" className="cadence-input cadence-input--grow" value={spotifyUrl} onChange={(e) => setSpotifyUrl(e.target.value)}
                placeholder="https://open.spotify.com/playlist/... or /album/..." aria-label="Spotify playlist or album URL" />
              <button type="submit" className="pill-btn pill-btn--accent" disabled={spotifyBusy || !spotifyUrl.trim()}><Download size={14} /><span>{spotifyBusy ? "Importing…" : "Import"}</span></button>
            </div>
            <div className="preset-pills-row">
              <button type="button" className="pill-btn pill-btn--sm" disabled={spotifyBusy} onClick={() => void importSpotify("https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M")}>Import Today&apos;s Top Hits</button>
              <button type="button" className="pill-btn pill-btn--sm" disabled={spotifyBusy} onClick={() => void importSpotify("https://open.spotify.com/album/4m2880jivSbbyEGAKfITCa")}>Import Daft Punk · Random Access Memories</button>
            </div>
          </form>

          <div className="glass-raised panel-card panel-card--stack">
            <div><div className="panel-card__title">Optional Spotify Bearer Token</div><div className="panel-card__hint">Unlock private playlists and collections longer than 100 tracks</div></div>
            <div className="pill-input-row">
              <input type="password" className="cadence-input cadence-input--grow" value={draft.spotifyToken} onChange={(e) => setDraft({ ...draft, spotifyToken: e.target.value })}
                placeholder="Paste Spotify OAuth access token (stored locally)" aria-label="Spotify OAuth token" />
              <button type="button" className="pill-btn" onClick={() => void commitPatch({ spotifyToken: draft.spotifyToken }, "Saved Spotify token")}><Save size={14} /><span>Save</span></button>
              <button type="button" className="pill-btn pill-btn--accent" onClick={() => void loadMySpotify()} disabled={spotifyBusy}>
                <RefreshCw size={14} className={spotifyBusy ? "spin-icon" : ""} /><span>Load Playlists</span>
              </button>
            </div>
            {spotifyPlaylists.length > 0 && (
              <div className="card-grid">
                {spotifyPlaylists.map((pl, idx) => (
                  <div key={`${pl.name}-${idx}`} className="media-card">
                    <div className="media-card__art"><ArtworkImg rawUrl={pl.artworkUrl} size="card" alt={pl.name} fallback={<Radio size={30} />} /></div>
                    <div className="media-card__title">{pl.name}</div>
                    <div className="media-card__sub">{pl.tracks.length} tracks</div>
                    <div className="media-card__actions">
                      <button type="button" className="pill-btn pill-btn--accent pill-btn--sm media-card__primary-btn" onClick={() => onImportPlaylistObject(pl)}>Save to Playlists</button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {tab === "youtube" && (
        <div className="glass-raised panel-card panel-card--stack">
          <div className="panel-card__head">
            <div>
              <div className="panel-card__title">YouTube Music Session</div>
              <div className="panel-card__hint">Optional Cookie, PO Token, or Invidious endpoint for high-bitrate Opus and age-gated tracks</div>
            </div>
            <button type="button" className="pill-btn pill-btn--ghost pill-btn--sm" onClick={() => openAuth("youtube")}><ExternalLink size={13} /><span>Open YouTube Music</span></button>
          </div>
          <div className="settings-row">
            <div className="settings-row-copy">
              <div className="settings-row-label">Auto-Radio</div>
              <div className="settings-row-hint">Automatically queue related tracks when the queue finishes</div>
            </div>
            <CadenceSwitch size="sm" checked={draft.autoRadio} ariaLabel="Enable Auto-Radio" onChange={(autoRadio) => void commitPatch({ autoRadio })} />
          </div>
          <input type="password" className="cadence-input" value={draft.youtubeCookie} onChange={(e) => setDraft({ ...draft, youtubeCookie: e.target.value })} placeholder="Optional YouTube Cookie header" aria-label="YouTube Cookie header" />
          <input type="password" className="cadence-input" value={draft.youtubePoToken} onChange={(e) => setDraft({ ...draft, youtubePoToken: e.target.value })} placeholder="Optional YouTube PO Token (unlocks 160k adaptive Opus)" aria-label="YouTube PO Token" />
          <input type="text" className="cadence-input" value={draft.invidiousInstance} onChange={(e) => setDraft({ ...draft, invidiousInstance: e.target.value })} placeholder="Optional custom Invidious URL (e.g., https://invidious.example.com)" aria-label="Custom Invidious instance URL" />
          <div className="panel-card__footer">
            <button type="button" className="pill-btn pill-btn--accent" onClick={() => void commitPatch({ youtubeCookie: draft.youtubeCookie, youtubePoToken: draft.youtubePoToken, invidiousInstance: draft.invidiousInstance }, "Saved YouTube Music settings")}><Save size={14} /><span>Save Settings</span></button>
          </div>
        </div>
      )}

      {tab === "more" && (
        <div className="view-stack">
          <div className="glass-raised panel-card panel-card--stack">
            <div className="panel-card__title-line"><ShieldCheck size={16} className="accent-icon" aria-hidden="true" /><span className="panel-card__title">Playback Fallback Priority</span></div>
            <div className="panel-card__hint">Cadence probes enabled providers top-to-bottom until a verified full-length stream responds.</div>
            <div className="cascade-list">
              {order.map((id, idx) => {
                const meta = CASCADE_PROVIDERS.find((p) => p.id === id);
                const enabled = !draft.disabledProviders.some((d) => d.toLowerCase() === id.toLowerCase());
                return (
                  <div key={id} className={`cascade-row ${enabled ? "" : "cascade-row--disabled"}`}>
                    <div className="cascade-row__main">
                      <CadenceSwitch size="sm" checked={enabled} onChange={() => toggleProvider(id)} ariaLabel={`Enable ${meta?.label ?? providerLabel(id)}`} />
                      <span className="mono-num cascade-row__rank">#{idx + 1}</span>
                      <div className="cascade-row__copy">
                        <div className="cascade-row__name">{meta?.label ?? providerLabel(id)}</div>
                        {meta?.hint && <div className="cascade-row__hint">{meta.hint}</div>}
                      </div>
                    </div>
                    <div className="cascade-row__actions">
                      <button type="button" className="icon-circle icon-circle--sm" disabled={idx === 0} onClick={() => moveProvider(idx, -1)} aria-label={`Move ${id} up`} title="Move up"><ArrowUp size={13} /></button>
                      <button type="button" className="icon-circle icon-circle--sm" disabled={idx === order.length - 1} onClick={() => moveProvider(idx, 1)} aria-label={`Move ${id} down`} title="Move down"><ArrowDown size={13} /></button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="glass-raised panel-card panel-card--stack">
            <form onSubmit={(e) => void syncAudius(e)} className="panel-card--stack">
              <div className="panel-card__title">Audius Profile</div>
              <div className="pill-input-row">
                <input type="text" className="cadence-input cadence-input--grow" value={draft.audiusHandle} onChange={(e) => setDraft({ ...draft, audiusHandle: e.target.value })}
                  placeholder="Audius @handle (e.g., deadmau5 or audius.co/handle)" aria-label="Audius handle" />
                <button type="submit" className="pill-btn pill-btn--accent" disabled={auLoading || !draft.audiusHandle.trim()}><Link2 size={14} aria-hidden="true" /><span>{auLoading ? "Loading…" : "Load Profile"}</span></button>
              </div>
            </form>
            {auError && <div className="inline-error-text" role="alert">{auError}</div>}
            {auLib && (
              <div className="view-stack">
                <div className="panel-card__head">
                  <div className="panel-card__title">{auLib.name} (@{auLib.handle})</div>
                  <div className="pill-tabs" role="tablist" aria-label="Audius library sections">
                    <button type="button" role="tab" aria-selected={auSubTab === "tracks"}
                      className={`pill-tab ${auSubTab === "tracks" ? "pill-tab--active" : ""}`}
                      onClick={() => setAuSubTab("tracks")}>Tracks ({auLib.tracks.length})</button>
                    <button type="button" role="tab" aria-selected={auSubTab === "favorites"}
                      className={`pill-tab ${auSubTab === "favorites" ? "pill-tab--active" : ""}`}
                      onClick={() => setAuSubTab("favorites")}>Favorites ({auLib.favorites.length})</button>
                  </div>
                </div>
                <TrackList tracks={auSubTab === "tracks" ? auLib.tracks : auLib.favorites} {...listProps}
                  emptyTitle={auSubTab === "tracks" ? "No Audius uploads found" : "No public Audius favorites found"} />
              </div>
            )}
          </div>

          <div className="glass-raised panel-card panel-card--stack">
            <div className="panel-card__title">Jamendo &amp; ListenBrainz</div>
            <div className="pill-input-row">
              <input type="text" className="cadence-input cadence-input--grow" value={draft.jamendoClientId} onChange={(e) => setDraft({ ...draft, jamendoClientId: e.target.value })}
                placeholder="Free Jamendo API client_id" aria-label="Jamendo client ID" />
              <button type="button" className="pill-btn pill-btn--ghost" onClick={() => openAuth("jamendo")}><ExternalLink size={14} /><span>Get Free Key</span></button>
            </div>
            <div className="pill-input-row">
              <input type="text" className="cadence-input cadence-input--grow" value={draft.listenbrainzUser} onChange={(e) => setDraft({ ...draft, listenbrainzUser: e.target.value })}
                placeholder="ListenBrainz username (e.g., rob)" aria-label="ListenBrainz username" />
              <button type="button" className="pill-btn" onClick={() => void (async () => {
                const cleanUser = sanitizeHandle(draft.listenbrainzUser, 120);
                const ok = await commitPatch({ jamendoClientId: draft.jamendoClientId, listenbrainzUser: cleanUser }, "Saved Jamendo & ListenBrainz settings");
                if (ok && cleanUser) onQuickSearch(`listenbrainz:${cleanUser}`);
              })()}><Play size={14} /><span>Load Feed</span></button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
});
