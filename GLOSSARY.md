# Cadence

Cadence is a standalone Windows desktop music player combining multi-provider audio streaming, audio-reactive shaders, encrypted zero-knowledge profile sync, and synchronized track notation.

## Language

### State & Sync

**Session Vault**:
The single owner of active user state, reconciling guest disk state, encrypted local vaults, and cloud sync transitions across authentication changes.
_Avoid_: Store + AccountManager split, state layer

**Portable Profile**:
The cross-device portion of a user's listening state (favorites, playlists, linked provider credentials, themes, equalizer, and notation settings) encrypted and synced by the **Session Vault**.
_Avoid_: PersistedState (for synced data), cloud backup

**Device Preferences**:
Machine-local settings (volume, mute state, and performance mode) preserved on each Windows installation and never overwritten by a **Portable Profile** sync.
_Avoid_: Local overrides, client flags

**Sync Core**:
The zero-knowledge authentication, revision-checked encrypted vault storage, and rate-limiting protocol hosted behind runtime adapters (Vercel Edge, Cloudflare Worker, and local Node dev server).
_Avoid_: Sync service, backend copy

### Playback & Notation

**Playback Queue**:
The active listening sequence together with its shuffle history, repeat mode, auto-radio expansion, stream prefetching, and multi-provider failover.
_Avoid_: Playlist (which is saved in the **Portable Profile**), player state

**Track Notation**:
The unified synchronized lyrics, chord chart, and engraved sheet music or tablature view for the active track, fetched and purged as one lifecycle.
_Avoid_: Lyrics/chords/sheet split, score state
