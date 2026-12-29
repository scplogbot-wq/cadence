use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock, RwLock};

use crate::account_crypto::{
    secret_field_already_stored_clean, try_decrypt_secret_field, try_encrypt_secret_field, SECRET_FIELD_PREFIX,
};
use crate::models::{LinkedAccounts, PersistedState, StateFeed};

static DATA_DIR: OnceLock<PathBuf> = OnceLock::new();
static ATOMIC_TMP_SEQ: AtomicU64 = AtomicU64::new(1);

pub fn init_data_dir(dir: PathBuf) { let _ = fs::create_dir_all(&dir); let _ = DATA_DIR.set(dir); }
pub fn data_dir() -> PathBuf {
    DATA_DIR.get().cloned().unwrap_or_else(|| dirs::config_dir().unwrap_or_else(|| PathBuf::from(".")).join("Cadence"))
}

struct Fnv64(u64);
impl Fnv64 {
    fn new() -> Self { Self(0xcbf29ce484222325) }
    #[inline] fn secret_str(&mut self, s: &str) {
        let (mut h, mut n) = (self.0, 0u64);
        for &b in s.trim().as_bytes() {
            if !matches!(b, b'\r' | b'\n' | 0) { h = (h ^ b as u64).wrapping_mul(0x100000001b3); n += 1; }
        }
        self.0 = h; self.u64(n);
    }
}
impl StateFeed for Fnv64 {
    #[inline] fn feed_bytes(&mut self, mut b: &[u8]) {
        let mut h = self.0;
        while b.len() >= 8 {
            h = (h ^ u64::from_le_bytes(b[..8].try_into().unwrap())).wrapping_mul(0x100000001b3);
            b = &b[8..];
        }
        if !b.is_empty() {
            let mut tail = [0u8; 8]; tail[..b.len()].copy_from_slice(b);
            h = (h ^ u64::from_le_bytes(tail)).wrapping_mul(0x100000001b3);
        }
        self.0 = h;
    }
}

fn state_plaintext_sig(s: &PersistedState) -> (u64, usize) {
    let mut h = Fnv64::new();
    h.str(&s.theme_id); h.shader(&s.shader);
    h.str(&s.appearance.material); h.f32(s.appearance.glass_clarity); h.f32(s.appearance.specular_sheen);
    for a in [&s.appearance.corner_scale, &s.appearance.density, &s.appearance.performance_mode, &s.appearance.beat_motion, &s.appearance.custom_accent] { h.str(a); }
    h.custom_themes(&s.appearance.custom_themes);
    h.eq(&s.eq); h.lyrics_chords(&s.lyrics_chords);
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
    h.playlists(&s.playlists);
    h.u64(s.recent_searches.len() as u64); for r in &s.recent_searches { h.str(r); }
    h.plugins(&s.plugins); h.user_profile(&s.user_profile);
    (h.0, s.favorites.len().wrapping_mul(31).wrapping_add(s.playlists.len()))
}

#[cfg(all(target_os = "windows", feature = "win-dpapi"))]
pub fn atomic_replace_file(src: &Path, dst: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{MoveFileExW, MOVEFILE_REPLACE_EXISTING};
    let wide = |p: &Path| p.as_os_str().encode_wide().chain(Some(0)).collect::<Vec<u16>>();
    let (src_w, dst_w) = (wide(src), wide(dst));
    let mut last_err = None;
    for (i, &ms) in [15u64, 30, 50, 80, 0].iter().enumerate() {
        if unsafe { MoveFileExW(src_w.as_ptr(), dst_w.as_ptr(), MOVEFILE_REPLACE_EXISTING) } != 0 { return Ok(()); }
        let err = std::io::Error::last_os_error();
        let retry = matches!(err.raw_os_error(), Some(5 | 32));
        last_err = Some(err);
        if !retry || i == 4 { break; }
        std::thread::sleep(std::time::Duration::from_millis(ms));
    }
    Err(format!("Failed replacing file: {}", last_err.unwrap()))
}

#[cfg(not(all(target_os = "windows", feature = "win-dpapi")))]
pub fn atomic_replace_file(src: &Path, dst: &Path) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        for &ms in &[15u64, 30, 50, 80] {
            match fs::rename(src, dst) {
                Ok(()) => return Ok(()),
                Err(e) if matches!(e.raw_os_error(), Some(5 | 32)) => std::thread::sleep(std::time::Duration::from_millis(ms)),
                Err(_) => break,
            }
        }
        if dst.exists() { let _ = fs::remove_file(dst); }
    }
    fs::rename(src, dst).map_err(|e| format!("Failed replacing file: {e}"))
}

pub fn write_atomic_bytes(dst: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = dst.parent() { fs::create_dir_all(parent).map_err(|e| format!("Failed creating dir: {e}"))?; }
    let seq = ATOMIC_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let mut name = dst.file_name().map(|n| n.to_os_string()).unwrap_or_else(|| "file".into());
    name.push(format!(".{}.{seq:x}.tmp", std::process::id()));
    let tmp = dst.with_file_name(name);
    {
        let mut f = File::create(&tmp).map_err(|e| format!("Failed creating temp file: {e}"))?;
        f.write_all(bytes).map_err(|e| format!("Failed writing temp file: {e}"))?;
        let _ = f.sync_all();
    }
    if let Err(e) = atomic_replace_file(&tmp, dst) { let _ = fs::remove_file(&tmp); return Err(e); }
    Ok(())
}

fn sanitize_secret_header_value(raw: &str) -> String {
    raw.chars().filter(|&c| c.is_ascii() && !c.is_ascii_control()).collect::<String>().trim().to_string()
}

#[derive(Debug, Clone, PartialEq)]
pub struct DevicePrefs { pub volume: f32, pub muted: bool, pub performance_mode: String }
impl DevicePrefs {
    pub fn from_state(s: &PersistedState) -> Self {
        Self { volume: if s.volume.is_finite() { s.volume.clamp(0.0, 1.0) } else { 0.85 }, muted: s.muted, performance_mode: s.appearance.performance_mode.clone() }
    }
    pub fn apply_onto(&self, s: &mut PersistedState) { s.volume = self.volume; s.muted = self.muted; s.appearance.performance_mode = self.performance_mode.clone(); }
    pub fn matches_state(&self, s: &PersistedState) -> bool {
        let nv = if s.volume.is_finite() { s.volume.clamp(0.0, 1.0) } else { self.volume };
        (self.volume - nv).abs() <= f32::EPSILON && self.muted == s.muted && self.performance_mode == s.appearance.performance_mode
    }
}

fn secret_fields_mut(s: &mut PersistedState) -> [&mut String; 7] {
    [&mut s.statsfm_token, &mut s.accounts.soundcloud_token, &mut s.accounts.soundcloud_client_id, &mut s.accounts.spotify_token, &mut s.accounts.youtube_cookie, &mut s.accounts.youtube_po_token, &mut s.accounts.jamendo_client_id]
}
fn secret_fields(s: &PersistedState) -> [&String; 7] {
    [&s.statsfm_token, &s.accounts.soundcloud_token, &s.accounts.soundcloud_client_id, &s.accounts.spotify_token, &s.accounts.youtube_cookie, &s.accounts.youtube_po_token, &s.accounts.jamendo_client_id]
}
fn sanitize_state_secrets(s: &mut PersistedState) { for f in secret_fields_mut(s) { *f = sanitize_secret_header_value(f); } }

fn encrypt_state_secrets(dir: &Path, state: &PersistedState, preserved: &mut [Option<String>; 7]) -> Result<PersistedState, String> {
    let mut out = state.clone();
    for (idx, f) in secret_fields_mut(&mut out).into_iter().enumerate() {
        let clean = sanitize_secret_header_value(f);
        if clean.is_empty() { if let Some(ref orig) = preserved[idx] { *f = orig.clone(); continue; } }
        else { preserved[idx] = None; }
        *f = try_encrypt_secret_field(dir, &clean)?;
    }
    Ok(out)
}

fn load_state_file(path: &Path, dir: &Path) -> (PersistedState, bool, [Option<String>; 7]) {
    let tmp = path.with_extension("json.tmp");
    let mut loaded = [path, tmp.as_path()].iter()
        .find_map(|p| fs::read_to_string(p).ok().and_then(|raw| serde_json::from_str::<PersistedState>(&raw).ok()))
        .unwrap_or_default();
    let mut migrated = secret_fields(&loaded).into_iter().any(|v| !v.trim().is_empty() && !v.starts_with(SECRET_FIELD_PREFIX));
    let mut preserved: [Option<String>; 7] = Default::default();
    for (idx, f) in secret_fields_mut(&mut loaded).into_iter().enumerate() {
        if f.starts_with(SECRET_FIELD_PREFIX) {
            match try_decrypt_secret_field(dir, f) {
                Ok(plain) => *f = plain,
                Err(_) => { preserved[idx] = Some(f.clone()); *f = String::new(); }
            }
        }
    }
    sanitize_state_secrets(&mut loaded);
    loaded.user_profile.sanitize();
    if loaded.appearance.performance_mode.eq_ignore_ascii_case("feather") {
        loaded.appearance.performance_mode = "balanced".into();
        migrated = true;
    }
    (loaded, migrated, preserved)
}

struct IoLockState { last_seq: u64, last_disk_sig: Option<(u64, usize)>, preserved_secrets: [Option<String>; 7], last_guest_device_local: Option<DevicePrefs> }

pub struct Store { path: PathBuf, dir: PathBuf, state: RwLock<PersistedState>, io_lock: Mutex<IoLockState>, save_seq: AtomicU64, session_epoch: AtomicU64 }

impl Store {
    pub fn open() -> Self { let dir = data_dir(); let _ = fs::create_dir_all(&dir); Self::open_at(dir.join("state.json")) }
    pub fn open_at(path: PathBuf) -> Self {
        let dir = path.parent().map(Path::to_path_buf).unwrap_or_else(|| PathBuf::from("."));
        let tmp = path.with_extension("json.tmp");
        let (loaded, migrated, preserved) = load_state_file(&path, &dir);
        let exists = path.exists();
        let store = Self {
            path, dir,
            io_lock: Mutex::new(IoLockState {
                last_seq: 0, last_disk_sig: (!migrated && exists).then(|| state_plaintext_sig(&loaded)),
                preserved_secrets: preserved, last_guest_device_local: exists.then(|| DevicePrefs::from_state(&loaded)),
            }),
            state: RwLock::new(loaded), save_seq: AtomicU64::new(0), session_epoch: AtomicU64::new(0),
        };
        if migrated && (store.path.exists() || tmp.exists()) { let _ = store.save(store.get()); }
        store
    }

    pub fn dir(&self) -> &Path { &self.dir }
    pub fn read_guest_from_disk(&self) -> PersistedState { load_state_file(&self.path, &self.dir).0 }
    pub fn current_session_epoch(&self) -> u64 { self.session_epoch.load(Ordering::SeqCst) }
    pub fn next_save_seq(&self) -> u64 { self.save_seq.fetch_add(1, Ordering::SeqCst) + 1 }
    pub fn get(&self) -> PersistedState { self.state.read().map(|g| g.clone()).unwrap_or_default() }
    pub fn get_accounts(&self) -> LinkedAccounts { self.state.read().map(|g| g.accounts.clone()).unwrap_or_default() }
    pub fn get_spotify_token(&self) -> String { self.state.read().map(|g| g.accounts.spotify_token.clone()).unwrap_or_default() }
    pub fn device_prefs(&self) -> DevicePrefs {
        self.state.read().map(|g| DevicePrefs::from_state(&g)).unwrap_or_else(|_| DevicePrefs { volume: 0.85, muted: false, performance_mode: "balanced".into() })
    }
    pub fn device_local_snapshot(&self) -> (f32, bool, String) { let p = self.device_prefs(); (p.volume, p.muted, p.performance_mode) }

    pub fn bump_session_epoch(&self) {
        let seq = self.next_save_seq();
        if let Ok(mut g) = self.io_lock.lock() { if seq > g.last_seq { g.last_seq = seq; } }
        self.session_epoch.fetch_add(1, Ordering::SeqCst);
    }
    pub fn set_active_in_memory(&self, mut next: PersistedState) {
        sanitize_state_secrets(&mut next); next.user_profile.sanitize();
        let seq = self.next_save_seq();
        let _io = self.io_lock.lock().map(|mut g| { if seq > g.last_seq { g.last_seq = seq; } g });
        self.session_epoch.fetch_add(1, Ordering::SeqCst);
        if let Ok(mut g) = self.state.write() { *g = next; }
    }
    pub fn update_active_from_sync(&self, mut next: PersistedState) {
        sanitize_state_secrets(&mut next); next.user_profile.sanitize();
        let _io = self.io_lock.lock();
        if let Ok(mut g) = self.state.write() { *g = next; }
    }
    pub fn save(&self, next: PersistedState) -> Result<(), String> { self.save_with_seq_epoch(self.next_save_seq(), self.current_session_epoch(), next) }
    pub fn save_with_seq(&self, seq: u64, next: PersistedState) -> Result<(), String> { self.save_with_seq_epoch(seq, self.current_session_epoch(), next) }
    pub fn save_device_local_fields(&self, active_next: &PersistedState) -> Result<(), String> { self.save_device_local_fields_checked_opts(self.next_save_seq(), self.current_session_epoch(), active_next, true) }
    pub fn save_device_local_fields_checked(&self, seq: u64, expected_epoch: u64, active_next: &PersistedState) -> Result<(), String> { self.save_device_local_fields_checked_opts(seq, expected_epoch, active_next, true) }

    pub fn save_device_local_fields_checked_opts(&self, seq: u64, expected_epoch: u64, active_next: &PersistedState, apply_portable: bool) -> Result<(), String> {
        let mut io = self.io_lock.lock().map_err(|_| "State persistence lock poisoned".to_string())?;
        if self.session_epoch.load(Ordering::SeqCst) != expected_epoch || seq < io.last_seq { return Ok(()); }
        if io.last_guest_device_local.as_ref().map(|c| c.matches_state(active_next)).unwrap_or(false) {
            io.last_seq = seq;
        } else {
            let (mut guest, _, mut gp) = load_state_file(&self.path, &self.dir);
            let prefs = DevicePrefs::from_state(&guest);
            if !prefs.matches_state(active_next) {
                DevicePrefs::from_state(active_next).apply_onto(&mut guest);
                self.write_disk_locked_with_preserved(&mut io, seq, &guest, &mut gp)?;
                io.preserved_secrets = gp;
            } else { io.last_seq = seq; io.last_guest_device_local = Some(prefs); }
        }
        if apply_portable {
            let mut norm = active_next.clone();
            sanitize_state_secrets(&mut norm); norm.user_profile.sanitize();
            if let Ok(mut g) = self.state.write() { *g = norm; }
        } else if let Ok(mut g) = self.state.write() { DevicePrefs::from_state(active_next).apply_onto(&mut g); }
        Ok(())
    }

    fn write_disk_locked_with_preserved(&self, io: &mut IoLockState, seq: u64, st: &PersistedState, preserved: &mut [Option<String>; 7]) -> Result<bool, String> {
        if seq < io.last_seq { return Ok(false); }
        let sig = state_plaintext_sig(st);
        if io.last_disk_sig == Some(sig) {
            io.last_seq = seq; io.last_guest_device_local = Some(DevicePrefs::from_state(st));
            return Ok(true);
        }
        let needs_tx = preserved.iter().any(Option::is_some) || secret_fields(st).iter().any(|v| !secret_field_already_stored_clean(v));
        let json = if needs_tx {
            serde_json::to_vec(&encrypt_state_secrets(&self.dir, st, preserved)?)
        } else {
            serde_json::to_vec(st)
        }.map_err(|e| format!("Failed serializing state: {e}"))?;
        write_atomic_bytes(&self.path, &json)?;
        io.last_seq = seq; io.last_disk_sig = Some(sig);
        io.last_guest_device_local = Some(DevicePrefs::from_state(st));
        Ok(true)
    }

    pub fn save_with_seq_epoch(&self, seq: u64, expected_epoch: u64, mut next: PersistedState) -> Result<(), String> {
        sanitize_state_secrets(&mut next); next.user_profile.sanitize();
        let mut io = self.io_lock.lock().map_err(|_| "State persistence lock poisoned".to_string())?;
        if self.session_epoch.load(Ordering::SeqCst) != expected_epoch || seq < io.last_seq { return Ok(()); }
        let mut preserved = std::mem::take(&mut io.preserved_secrets);
        let res = self.write_disk_locked_with_preserved(&mut io, seq, &next, &mut preserved);
        io.preserved_secrets = preserved;
        if res? { if let Ok(mut g) = self.state.write() { *g = next; } }
        Ok(())
    }
}
