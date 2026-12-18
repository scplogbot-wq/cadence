use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock, RwLock};

use crate::account_crypto::{try_decrypt_secret_field, try_encrypt_secret_field, SECRET_FIELD_PREFIX};
use crate::models::{LinkedAccounts, PersistedState};

static DATA_DIR: OnceLock<PathBuf> = OnceLock::new();

pub fn init_data_dir(dir: PathBuf) {
    let _ = fs::create_dir_all(&dir);
    let _ = DATA_DIR.set(dir);
}

pub fn data_dir() -> PathBuf {
    if let Some(dir) = DATA_DIR.get() { return dir.clone(); }
    #[cfg(target_os = "android")]
    { return std::env::temp_dir().join("CadenceBeta"); }
    #[cfg(not(target_os = "android"))]
    { dirs::config_dir().unwrap_or_else(|| PathBuf::from(".")).join("Cadence") }
}

/// Zero-allocation, zero-clone direct binary FNV-1a 64-bit state hasher for O(n) fast dirty-checking.
struct Fnv64(u64);
impl Fnv64 {
    fn new() -> Self { Self(0xcbf29ce484222325) }
    #[inline]
    fn bytes(&mut self, b: &[u8]) {
        let mut h = self.0;
        for &x in b { h ^= x as u64; h = h.wrapping_mul(0x100000001b3); }
        self.0 = h;
    }
    #[inline] fn u64(&mut self, v: u64) { self.bytes(&v.to_le_bytes()); }
    #[inline] fn u32(&mut self, v: u32) { self.bytes(&v.to_le_bytes()); }
    #[inline] fn f32(&mut self, v: f32) { self.u32(if v.is_nan() { 0x7fc0_0000 } else if v == 0.0 { 0 } else { v.to_bits() }); }
    #[inline] fn str(&mut self, s: &str) { self.u64(s.len() as u64); self.bytes(s.as_bytes()); }
    #[inline] fn opt_str(&mut self, s: &Option<String>) {
        match s { Some(v) => { self.bytes(&[1]); self.str(v); } None => self.bytes(&[0]) }
    }
    #[inline] fn secret_str(&mut self, s: &str) {
        let t = s.trim();
        let mut h = self.0;
        let mut n = 0u64;
        for &b in t.as_bytes() {
            if b != b'\r' && b != b'\n' && b != 0 { h ^= b as u64; h = h.wrapping_mul(0x100000001b3); n += 1; }
        }
        self.0 = h;
        self.u64(n);
    }
    fn track(&mut self, t: &crate::models::Track) {
        self.str(&t.id); self.str(&t.title); self.str(&t.artist); self.str(&t.album);
        self.u64(t.duration_ms); self.str(&t.artwork_url); self.u32(t.provider as u32);
        self.str(&t.source_id); self.str(&t.external_url);
        self.opt_str(&t.played_at); self.opt_str(&t.platform);
    }
    fn user_profile(&mut self, p: &crate::models::UserProfile) {
        self.str(&p.display_name); self.str(&p.pronouns); self.str(&p.bio);
        self.str(&p.status_emoji); self.str(&p.status_text); self.str(&p.location);
        self.u64(p.favorite_genres.len() as u64); for g in &p.favorite_genres { self.str(g); }
        self.u64(p.badges.len() as u64); for b in &p.badges { self.str(b); }
        self.str(&p.avatar_mode); self.str(&p.avatar_image); self.str(&p.avatar_emoji);
        self.str(&p.avatar_gradient); self.str(&p.avatar_shape); self.str(&p.avatar_frame);
        self.str(&p.banner_mode); self.str(&p.banner_image); self.str(&p.banner_gradient);
        self.u32(p.banner_focal_y as u32); self.str(&p.profile_accent); self.str(&p.card_style);
        match &p.pinned_track {
            Some(t) => { self.bytes(&[1]); self.track(t); }
            None => self.bytes(&[0]),
        }
        self.u64(p.pinned_playlist_ids.len() as u64); for id in &p.pinned_playlist_ids { self.str(id); }
        self.u64(p.social_links.len() as u64);
        for l in &p.social_links { self.str(&l.label); self.str(&l.url); }
        self.u32(((p.show_now_playing as u32) << 1) | (p.show_stats_summary as u32));
    }
}

fn state_plaintext_sig(s: &PersistedState) -> (u64, usize) {
    let mut h = Fnv64::new();
    h.str(&s.theme_id);
    h.str(&s.shader.id); h.f32(s.shader.reactivity); h.f32(s.shader.speed); h.u32(s.shader.frost); h.f32(s.shader.calm); h.u32(s.shader.paused as u32);
    h.str(&s.appearance.material); h.f32(s.appearance.glass_clarity); h.f32(s.appearance.specular_sheen);
    h.str(&s.appearance.corner_scale); h.str(&s.appearance.density); h.str(&s.appearance.performance_mode);
    h.str(&s.appearance.beat_motion); h.str(&s.appearance.custom_accent);
    h.u64(s.appearance.custom_themes.len() as u64);
    for c in &s.appearance.custom_themes {
        h.str(&c.id); h.str(&c.name); h.str(&c.polarity); h.str(&c.accent); h.str(&c.base); h.str(&c.secondary); h.str(&c.default_shader);
    }
    h.str(&s.eq.preset); h.u64(s.eq.bands.len() as u64); for &b in &s.eq.bands { h.f32(b); }
    h.u32(s.eq.enabled as u32); h.u32(s.eq.limiter as u32); h.f32(s.eq.spatial_width);
    h.f32(s.eq.playback_rate); h.u32(s.eq.preserves_pitch as u32); h.u32(s.eq.crossfade_sec);
    h.f32(s.eq.preamp_db); h.u32(s.eq.auto_headroom as u32);
    h.u32(s.lyrics_chords.enabled as u32); h.str(&s.lyrics_chords.instrument); h.str(&s.lyrics_chords.pitch_mode);
    h.u32(s.lyrics_chords.show_chord_bar as u32); h.str(&s.lyrics_chords.view_preference); h.u32(s.lyrics_chords.lookahead_clarity as u32);
    h.str(&s.lyrics_chords.notation_mode); h.u32(s.lyrics_chords.sheet_zoom as u32);
    h.f32(s.volume); h.u32(((s.muted as u32) << 1) | (s.shuffle as u32)); h.str(&s.repeat);
    h.str(&s.statsfm_handle); h.secret_str(&s.statsfm_token);
    h.str(&s.accounts.soundcloud_handle); h.secret_str(&s.accounts.soundcloud_token);
    h.secret_str(&s.accounts.soundcloud_client_id); h.secret_str(&s.accounts.spotify_token);
    h.secret_str(&s.accounts.youtube_cookie); h.secret_str(&s.accounts.youtube_po_token);
    h.str(&s.accounts.invidious_instance); h.str(&s.accounts.audius_handle);
    h.secret_str(&s.accounts.jamendo_client_id); h.str(&s.accounts.listenbrainz_user);
    h.u64(s.accounts.provider_order.len() as u64); for p in &s.accounts.provider_order { h.str(p); }
    h.u64(s.accounts.disabled_providers.len() as u64); for p in &s.accounts.disabled_providers { h.str(p); }
    h.u32(s.accounts.auto_radio as u32);
    h.u64(s.favorites.len() as u64); for t in &s.favorites { h.track(t); }
    h.u64(s.playlists.len() as u64);
    for pl in &s.playlists {
        h.str(&pl.id); h.str(&pl.name); h.str(&pl.created_at); h.u64(pl.updated_at_ms);
        h.str(&pl.source); h.str(&pl.artwork_url);
        h.u64(pl.tracks.len() as u64); for t in &pl.tracks { h.track(t); }
    }
    h.u64(s.recent_searches.len() as u64); for r in &s.recent_searches { h.str(r); }
    h.u64(s.plugins.len() as u64);
    for p in &s.plugins {
        h.str(&p.id); h.u32(p.enabled as u32);
        h.u64(p.approved_permissions.len() as u64); for perm in &p.approved_permissions { h.str(perm); }
        let mut keys: Vec<&str> = p.settings.keys().map(String::as_str).collect();
        keys.sort_unstable();
        h.u64(keys.len() as u64);
        for k in keys {
            h.str(k);
            if let Ok(v) = serde_json::to_vec(&p.settings[k]) {
                h.u64(v.len() as u64);
                h.bytes(&v);
            } else {
                h.u64(0);
            }
        }
    }
    h.user_profile(&s.user_profile);
    (h.0, s.favorites.len().wrapping_mul(31).wrapping_add(s.playlists.len()))
}

#[cfg(all(target_os = "windows", feature = "win-dpapi"))]
pub fn atomic_replace_file(src: &Path, dst: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH};
    let src_w: Vec<u16> = src.as_os_str().encode_wide().chain(Some(0)).collect();
    let dst_w: Vec<u16> = dst.as_os_str().encode_wide().chain(Some(0)).collect();
    let backoffs = [15u64, 30, 50, 80];
    let mut last_err = None;
    for attempt in 0..=backoffs.len() {
        if unsafe { MoveFileExW(src_w.as_ptr(), dst_w.as_ptr(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH) } != 0 {
            return Ok(());
        }
        let err = std::io::Error::last_os_error();
        let retryable = matches!(err.raw_os_error(), Some(5 | 32));
        last_err = Some(err);
        if !retryable || attempt == backoffs.len() {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(backoffs[attempt]));
    }
    Err(format!("Failed replacing file: {}", last_err.unwrap()))
}

#[cfg(not(all(target_os = "windows", feature = "win-dpapi")))]
pub fn atomic_replace_file(src: &Path, dst: &Path) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let backoffs = [15u64, 30, 50, 80];
        for attempt in 0..=backoffs.len() {
            match fs::rename(src, dst) {
                Ok(()) => return Ok(()),
                Err(e) if matches!(e.raw_os_error(), Some(5 | 32)) && attempt < backoffs.len() => {
                    std::thread::sleep(std::time::Duration::from_millis(backoffs[attempt]));
                }
                Err(_) => break,
            }
        }
        if dst.exists() { let _ = fs::remove_file(dst); }
    }
    fs::rename(src, dst).map_err(|e| format!("Failed replacing file: {e}"))
}

fn sanitize_secret_header_value(raw: &str) -> String {
    raw.chars()
        .filter(|&c| c.is_ascii() && !c.is_ascii_control())
        .collect::<String>()
        .trim()
        .to_string()
}

/// Machine-local settings that stay per installation and are never overwritten by Portable Profile sync.
#[derive(Debug, Clone, PartialEq)]
pub struct DevicePrefs {
    pub volume: f32,
    pub muted: bool,
    pub performance_mode: String,
}

impl DevicePrefs {
    pub fn from_state(s: &PersistedState) -> Self {
        Self {
            volume: if s.volume.is_finite() { s.volume.clamp(0.0, 1.0) } else { 0.85 },
            muted: s.muted,
            performance_mode: s.appearance.performance_mode.clone(),
        }
    }

    pub fn apply_onto(&self, s: &mut PersistedState) {
        s.volume = self.volume;
        s.muted = self.muted;
        s.appearance.performance_mode = self.performance_mode.clone();
    }

    pub fn matches_state(&self, s: &PersistedState) -> bool {
        let next_vol = if s.volume.is_finite() { s.volume.clamp(0.0, 1.0) } else { self.volume };
        (self.volume - next_vol).abs() <= f32::EPSILON
            && self.muted == s.muted
            && self.performance_mode == s.appearance.performance_mode
    }
}

fn secret_fields_mut(s: &mut PersistedState) -> [&mut String; 7] {
    [
        &mut s.statsfm_token, &mut s.accounts.soundcloud_token, &mut s.accounts.soundcloud_client_id,
        &mut s.accounts.spotify_token, &mut s.accounts.youtube_cookie,
        &mut s.accounts.youtube_po_token, &mut s.accounts.jamendo_client_id,
    ]
}

fn has_plaintext_secrets(s: &PersistedState) -> bool {
    let mut probe = s.clone();
    let found = secret_fields_mut(&mut probe)
        .into_iter()
        .any(|v| !v.trim().is_empty() && !v.starts_with(SECRET_FIELD_PREFIX));
    found
}

fn sanitize_state_secrets(state: &mut PersistedState) {
    for f in secret_fields_mut(state) { *f = sanitize_secret_header_value(f); }
}

fn encrypt_state_secrets(dir: &Path, state: &PersistedState, preserved: &mut [Option<String>; 7]) -> Result<PersistedState, String> {
    let mut out = state.clone();
    for (idx, f) in secret_fields_mut(&mut out).into_iter().enumerate() {
        let clean = sanitize_secret_header_value(f);
        if clean.is_empty() {
            if let Some(ref orig_enc) = preserved[idx] {
                *f = orig_enc.clone();
                continue;
            }
        } else {
            preserved[idx] = None;
        }
        *f = try_encrypt_secret_field(dir, &clean)?;
    }
    Ok(out)
}

fn decrypt_state_secrets(dir: &Path, state: &mut PersistedState) -> [Option<String>; 7] {
    let mut preserved: [Option<String>; 7] = Default::default();
    for (idx, f) in secret_fields_mut(state).into_iter().enumerate() {
        if f.starts_with(SECRET_FIELD_PREFIX) {
            match try_decrypt_secret_field(dir, f) {
                Ok(plain) => *f = plain,
                Err(_) => {
                    preserved[idx] = Some(f.clone());
                    *f = String::new();
                }
            }
        }
    }
    preserved
}

fn load_state_file(path: &Path, dir: &Path) -> (PersistedState, bool, [Option<String>; 7]) {
    let tmp = path.with_extension("json.tmp");
    let mut loaded = [path, tmp.as_path()]
        .iter()
        .find_map(|p| fs::read_to_string(p).ok().and_then(|raw| serde_json::from_str::<PersistedState>(&raw).ok()))
        .unwrap_or_default();
    let mut migrated = has_plaintext_secrets(&loaded);
    let preserved = decrypt_state_secrets(dir, &mut loaded);
    sanitize_state_secrets(&mut loaded);
    loaded.user_profile.sanitize();
    if loaded.appearance.performance_mode.eq_ignore_ascii_case("feather") {
        loaded.appearance.performance_mode = "balanced".into();
        migrated = true;
    }
    (loaded, migrated, preserved)
}

struct IoLockState {
    last_seq: u64,
    last_disk_sig: Option<(u64, usize)>,
    preserved_secrets: [Option<String>; 7],
    last_guest_device_local: Option<DevicePrefs>,
}

pub struct Store {
    path: PathBuf,
    dir: PathBuf,
    state: RwLock<PersistedState>,
    io_lock: Mutex<IoLockState>,
    save_seq: AtomicU64,
    session_epoch: AtomicU64,
}

impl Store {
    pub fn open() -> Self {
        let dir = data_dir();
        let _ = fs::create_dir_all(&dir);
        Self::open_at(dir.join("state.json"))
    }

    pub fn open_at(path: PathBuf) -> Self {
        let dir = path.parent().map(Path::to_path_buf).unwrap_or_else(|| PathBuf::from("."));
        let tmp = path.with_extension("json.tmp");
        let (loaded, migrated, preserved) = load_state_file(&path, &dir);
        let exists = path.exists();
        let init_sig = if !migrated && exists { Some(state_plaintext_sig(&loaded)) } else { None };
        let init_device_local = exists.then(|| DevicePrefs::from_state(&loaded));
        let store = Self {
            path, dir, state: RwLock::new(loaded.clone()),
            io_lock: Mutex::new(IoLockState {
                last_seq: 0,
                last_disk_sig: init_sig,
                preserved_secrets: preserved,
                last_guest_device_local: init_device_local,
            }),
            save_seq: AtomicU64::new(0),
            session_epoch: AtomicU64::new(0),
        };
        if migrated && (store.path.exists() || tmp.exists()) {
            let _ = store.save(loaded);
        }
        store
    }

    pub fn dir(&self) -> &Path { &self.dir }

    pub fn read_guest_from_disk(&self) -> PersistedState { load_state_file(&self.path, &self.dir).0 }

    pub fn current_session_epoch(&self) -> u64 { self.session_epoch.load(Ordering::SeqCst) }

    pub fn bump_session_epoch(&self) {
        let seq = self.next_save_seq();
        if let Ok(mut guard_io) = self.io_lock.lock() {
            if seq > guard_io.last_seq { guard_io.last_seq = seq; }
            self.session_epoch.fetch_add(1, Ordering::SeqCst);
        } else {
            self.session_epoch.fetch_add(1, Ordering::SeqCst);
        }
    }

    pub fn device_prefs(&self) -> DevicePrefs {
        self.state.read().map(|g| DevicePrefs::from_state(&g))
            .unwrap_or_else(|_| DevicePrefs { volume: 0.85, muted: false, performance_mode: "balanced".into() })
    }

    pub fn device_local_snapshot(&self) -> (f32, bool, String) {
        let p = self.device_prefs();
        (p.volume, p.muted, p.performance_mode)
    }

    pub fn set_active_in_memory(&self, mut next: PersistedState) {
        sanitize_state_secrets(&mut next);
        next.user_profile.sanitize();
        let seq = self.next_save_seq();
        if let Ok(mut guard_io) = self.io_lock.lock() {
            if seq > guard_io.last_seq { guard_io.last_seq = seq; }
            self.session_epoch.fetch_add(1, Ordering::SeqCst);
            if let Ok(mut g) = self.state.write() { *g = next; }
        } else {
            self.session_epoch.fetch_add(1, Ordering::SeqCst);
            if let Ok(mut g) = self.state.write() { *g = next; }
        }
    }

    /// Updates active in-memory state after a background sync pull/merge WITHOUT bumping
    /// `session_epoch` or `last_seq`, so concurrent in-flight user saves are not dropped.
    pub fn update_active_from_sync(&self, mut next: PersistedState) {
        sanitize_state_secrets(&mut next);
        next.user_profile.sanitize();
        let _guard_io = self.io_lock.lock();
        if let Ok(mut g) = self.state.write() { *g = next; }
    }

    pub fn get(&self) -> PersistedState { self.state.read().map(|g| g.clone()).unwrap_or_default() }
    pub fn get_accounts(&self) -> LinkedAccounts { self.state.read().map(|g| g.accounts.clone()).unwrap_or_default() }
    pub fn get_spotify_token(&self) -> String { self.state.read().map(|g| g.accounts.spotify_token.clone()).unwrap_or_default() }
    pub fn next_save_seq(&self) -> u64 { self.save_seq.fetch_add(1, Ordering::SeqCst) + 1 }
    pub fn save(&self, next: PersistedState) -> Result<(), String> {
        self.save_with_seq_epoch(self.next_save_seq(), self.current_session_epoch(), next)
    }

    pub fn save_device_local_fields(&self, active_next: &PersistedState) -> Result<(), String> {
        self.save_device_local_fields_checked_opts(self.next_save_seq(), self.current_session_epoch(), active_next, true)
    }

    pub fn save_device_local_fields_checked(&self, seq: u64, expected_epoch: u64, active_next: &PersistedState) -> Result<(), String> {
        self.save_device_local_fields_checked_opts(seq, expected_epoch, active_next, true)
    }

    pub fn save_device_local_fields_checked_opts(
        &self, seq: u64, expected_epoch: u64, active_next: &PersistedState, apply_portable: bool,
    ) -> Result<(), String> {
        let mut guard_io = self.io_lock.lock().map_err(|_| "State persistence lock poisoned".to_string())?;
        if self.session_epoch.load(Ordering::SeqCst) != expected_epoch || seq < guard_io.last_seq {
            return Ok(());
        }
        let unchanged_fast = guard_io.last_guest_device_local.as_ref()
            .map(|cached| cached.matches_state(active_next))
            .unwrap_or(false);

        if unchanged_fast {
            guard_io.last_seq = seq;
        } else {
            let (mut guest, _, mut guest_preserved) = load_state_file(&self.path, &self.dir);
            let guest_prefs = DevicePrefs::from_state(&guest);
            if !guest_prefs.matches_state(active_next) {
                DevicePrefs::from_state(active_next).apply_onto(&mut guest);
                self.write_disk_locked_with_preserved(&mut guard_io, seq, &guest, &mut guest_preserved)?;
                guard_io.preserved_secrets = guest_preserved;
            } else {
                guard_io.last_seq = seq;
                guard_io.last_guest_device_local = Some(guest_prefs);
            }
        }
        if apply_portable {
            let mut normalized = active_next.clone();
            sanitize_state_secrets(&mut normalized);
            normalized.user_profile.sanitize();
            if let Ok(mut g) = self.state.write() { *g = normalized; }
        } else if let Ok(mut g) = self.state.write() {
            DevicePrefs::from_state(active_next).apply_onto(&mut g);
        }
        Ok(())
    }

    fn write_disk_locked(&self, guard_io: &mut IoLockState, seq: u64, state_to_write: &PersistedState) -> Result<bool, String> {
        let mut preserved = std::mem::take(&mut guard_io.preserved_secrets);
        let res = self.write_disk_locked_with_preserved(guard_io, seq, state_to_write, &mut preserved);
        guard_io.preserved_secrets = preserved;
        res
    }

    fn write_disk_locked_with_preserved(
        &self,
        guard_io: &mut IoLockState,
        seq: u64,
        state_to_write: &PersistedState,
        preserved: &mut [Option<String>; 7],
    ) -> Result<bool, String> {
        if seq < guard_io.last_seq { return Ok(false); }
        // Zero-clone canonical plaintext hash BEFORE DPAPI (DPAPI uses random salt per call!).
        // last_disk_sig is only Some(sig) after open_at confirmed path.exists() or after atomic_replace_file succeeded.
        let sig = state_plaintext_sig(state_to_write);
        if guard_io.last_disk_sig == Some(sig) {
            guard_io.last_seq = seq;
            guard_io.last_guest_device_local = Some(DevicePrefs::from_state(state_to_write));
            return Ok(true);
        }
        // encrypt_state_secrets clones once and sanitizes every secret field before encryption.
        let encrypted = encrypt_state_secrets(&self.dir, state_to_write, preserved)?;
        let json = serde_json::to_vec(&encrypted).map_err(|e| format!("Failed serializing state: {e}"))?;
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("Failed creating data dir: {e}"))?;
        }
        let tmp = self.path.with_extension("json.tmp");
        {
            let mut file = File::create(&tmp).map_err(|e| format!("Failed creating temp state: {e}"))?;
            file.write_all(&json).map_err(|e| format!("Failed writing temp state: {e}"))?;
            let _ = file.sync_all();
        }
        atomic_replace_file(&tmp, &self.path)?;
        guard_io.last_seq = seq;
        guard_io.last_disk_sig = Some(sig);
        guard_io.last_guest_device_local = Some(DevicePrefs::from_state(state_to_write));
        Ok(true)
    }

    pub fn save_with_seq(&self, seq: u64, next: PersistedState) -> Result<(), String> {
        self.save_with_seq_epoch(seq, self.current_session_epoch(), next)
    }

    pub fn save_with_seq_epoch(&self, seq: u64, expected_epoch: u64, mut next: PersistedState) -> Result<(), String> {
        sanitize_state_secrets(&mut next);
        next.user_profile.sanitize();
        let mut guard_io = self.io_lock.lock().map_err(|_| "State persistence lock poisoned".to_string())?;
        if self.session_epoch.load(Ordering::SeqCst) != expected_epoch || seq < guard_io.last_seq {
            return Ok(());
        }
        let applied = self.write_disk_locked(&mut guard_io, seq, &next)?;
        if applied {
            if let Ok(mut g) = self.state.write() { *g = next; }
        }
        Ok(())
    }
}
