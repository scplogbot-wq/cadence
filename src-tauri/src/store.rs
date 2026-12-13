use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock, RwLock};

use crate::account_crypto::{
    decrypt_secret_field, try_encrypt_secret_field, SECRET_FIELD_PREFIX,
};
use crate::models::{LinkedAccounts, PersistedState};

static DATA_DIR: OnceLock<PathBuf> = OnceLock::new();

pub fn init_data_dir(dir: PathBuf) {
    let _ = fs::create_dir_all(&dir);
    let _ = DATA_DIR.set(dir);
}

pub fn data_dir() -> PathBuf {
    if let Some(dir) = DATA_DIR.get() {
        return dir.clone();
    }
    #[cfg(target_os = "android")]
    {
        return std::env::temp_dir().join("CadenceBeta");
    }
    #[cfg(not(target_os = "android"))]
    {
        dirs::config_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .join("Cadence")
    }
}

pub struct Store {
    path: PathBuf,
    dir: PathBuf,
    state: RwLock<PersistedState>,
    io_lock: Mutex<(u64, Option<(u64, usize)>)>,
    save_seq: AtomicU64,
}

fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

#[cfg(all(target_os = "windows", feature = "win-dpapi"))]
pub fn atomic_replace_file(src: &Path, dst: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    };

    let src_w: Vec<u16> = src.as_os_str().encode_wide().chain(Some(0)).collect();
    let dst_w: Vec<u16> = dst.as_os_str().encode_wide().chain(Some(0)).collect();
    let ok = unsafe {
        MoveFileExW(
            src_w.as_ptr(),
            dst_w.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if ok != 0 {
        Ok(())
    } else {
        Err(format!(
            "Failed replacing file: {}",
            std::io::Error::last_os_error()
        ))
    }
}

#[cfg(not(all(target_os = "windows", feature = "win-dpapi")))]
pub fn atomic_replace_file(src: &Path, dst: &Path) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        if fs::rename(src, dst).is_ok() {
            return Ok(());
        }
        if dst.exists() {
            let _ = fs::remove_file(dst);
        }
        fs::rename(src, dst).map_err(|e| format!("Failed replacing file: {e}"))
    }
    #[cfg(not(target_os = "windows"))]
    {
        fs::rename(src, dst).map_err(|e| format!("Failed replacing file: {e}"))
    }
}

fn sanitize_secret_header_value(raw: &str) -> String {
    raw.chars()
        .filter(|&c| c != '\r' && c != '\n' && c != '\0')
        .collect::<String>()
        .trim()
        .to_string()
}

fn has_plaintext_secrets(s: &PersistedState) -> bool {
    [
        s.statsfm_token.as_str(),
        s.accounts.soundcloud_token.as_str(),
        s.accounts.soundcloud_client_id.as_str(),
        s.accounts.spotify_token.as_str(),
        s.accounts.youtube_cookie.as_str(),
        s.accounts.youtube_po_token.as_str(),
        s.accounts.jamendo_client_id.as_str(),
    ]
    .iter()
    .any(|v| !v.trim().is_empty() && !v.trim().starts_with(SECRET_FIELD_PREFIX))
}

fn encrypt_state_secrets(dir: &Path, state: &PersistedState) -> Result<PersistedState, String> {
    let mut out = state.clone();
    out.statsfm_token = try_encrypt_secret_field(dir, &sanitize_secret_header_value(&out.statsfm_token))?;
    out.accounts.soundcloud_token =
        try_encrypt_secret_field(dir, &sanitize_secret_header_value(&out.accounts.soundcloud_token))?;
    out.accounts.soundcloud_client_id =
        try_encrypt_secret_field(dir, &sanitize_secret_header_value(&out.accounts.soundcloud_client_id))?;
    out.accounts.spotify_token =
        try_encrypt_secret_field(dir, &sanitize_secret_header_value(&out.accounts.spotify_token))?;
    out.accounts.youtube_cookie =
        try_encrypt_secret_field(dir, &sanitize_secret_header_value(&out.accounts.youtube_cookie))?;
    out.accounts.youtube_po_token =
        try_encrypt_secret_field(dir, &sanitize_secret_header_value(&out.accounts.youtube_po_token))?;
    out.accounts.jamendo_client_id =
        try_encrypt_secret_field(dir, &sanitize_secret_header_value(&out.accounts.jamendo_client_id))?;
    Ok(out)
}

fn decrypt_state_secrets(dir: &Path, state: &mut PersistedState) {
    state.statsfm_token = decrypt_secret_field(dir, &state.statsfm_token);
    state.accounts.soundcloud_token = decrypt_secret_field(dir, &state.accounts.soundcloud_token);
    state.accounts.soundcloud_client_id =
        decrypt_secret_field(dir, &state.accounts.soundcloud_client_id);
    state.accounts.spotify_token = decrypt_secret_field(dir, &state.accounts.spotify_token);
    state.accounts.youtube_cookie = decrypt_secret_field(dir, &state.accounts.youtube_cookie);
    state.accounts.youtube_po_token = decrypt_secret_field(dir, &state.accounts.youtube_po_token);
    state.accounts.jamendo_client_id = decrypt_secret_field(dir, &state.accounts.jamendo_client_id);
}

impl Store {
    pub fn open() -> Self {
        let dir = data_dir();
        let _ = fs::create_dir_all(&dir);
        Self::open_at(dir.join("state.json"))
    }

    pub fn open_at(path: PathBuf) -> Self {
        let dir = path
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from("."));
        let tmp = path.with_extension("json.tmp");
        let mut migrated = false;
        let mut loaded = fs::read_to_string(&path)
            .ok()
            .and_then(|raw| serde_json::from_str::<PersistedState>(&raw).ok())
            .or_else(|| {
                fs::read_to_string(&tmp)
                    .ok()
                    .and_then(|raw| serde_json::from_str::<PersistedState>(&raw).ok())
            })
            .unwrap_or_default();

        if has_plaintext_secrets(&loaded) {
            migrated = true;
        }
        decrypt_state_secrets(&dir, &mut loaded);

        if loaded
            .appearance
            .performance_mode
            .eq_ignore_ascii_case("feather")
        {
            loaded.appearance.performance_mode = "balanced".into();
            migrated = true;
        }

        let store = Self {
            path,
            dir,
            state: RwLock::new(loaded.clone()),
            io_lock: Mutex::new((0, None)),
            save_seq: AtomicU64::new(0),
        };
        if migrated && (store.path.exists() || tmp.exists()) {
            let _ = store.save(loaded);
        }
        store
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    pub fn read_guest_from_disk(&self) -> PersistedState {
        let tmp = self.path.with_extension("json.tmp");
        let mut loaded = fs::read_to_string(&self.path)
            .ok()
            .and_then(|raw| serde_json::from_str::<PersistedState>(&raw).ok())
            .or_else(|| {
                fs::read_to_string(&tmp)
                    .ok()
                    .and_then(|raw| serde_json::from_str::<PersistedState>(&raw).ok())
            })
            .unwrap_or_default();
        decrypt_state_secrets(&self.dir, &mut loaded);
        if loaded
            .appearance
            .performance_mode
            .eq_ignore_ascii_case("feather")
        {
            loaded.appearance.performance_mode = "balanced".into();
        }
        loaded
    }

    pub fn set_active_in_memory(&self, next: PersistedState) {
        if let Ok(mut guard) = self.state.write() {
            *guard = next;
        }
    }

    pub fn get(&self) -> PersistedState {
        self.state
            .read()
            .map(|g| g.clone())
            .unwrap_or_default()
    }

    pub fn get_accounts(&self) -> LinkedAccounts {
        self.state
            .read()
            .map(|g| g.accounts.clone())
            .unwrap_or_default()
    }

    pub fn get_spotify_token(&self) -> String {
        self.state
            .read()
            .map(|g| g.accounts.spotify_token.clone())
            .unwrap_or_default()
    }

    pub fn next_save_seq(&self) -> u64 {
        self.save_seq.fetch_add(1, Ordering::SeqCst) + 1
    }

    pub fn save(&self, next: PersistedState) -> Result<(), String> {
        let seq = self.next_save_seq();
        self.save_with_seq(seq, next)
    }

    /// Persists ONLY device-local fields (`volume`, `muted`, `performance_mode`) into Guest `state.json`
    /// while preserving all Guest favorites, playlists, themes, and linked tokens untouched on disk.
    pub fn save_device_local_fields(&self, active_next: &PersistedState) -> Result<(), String> {
        let seq = self.next_save_seq();
        {
            let mut guard_io = self
                .io_lock
                .lock()
                .map_err(|_| "State persistence lock poisoned".to_string())?;
            if seq >= guard_io.0 {
                let mut guest = self.read_guest_from_disk();
                let changed = (guest.volume - active_next.volume).abs() > f32::EPSILON
                    || guest.muted != active_next.muted
                    || guest.appearance.performance_mode != active_next.appearance.performance_mode;
                if changed {
                    guest.volume = active_next.volume;
                    guest.muted = active_next.muted;
                    guest.appearance.performance_mode =
                        active_next.appearance.performance_mode.clone();
                    self.write_disk_locked(&mut guard_io, seq, &guest)?;
                }
            }
        }
        self.set_active_in_memory(active_next.clone());
        Ok(())
    }

    fn write_disk_locked(
        &self,
        guard_io: &mut (u64, Option<(u64, usize)>),
        seq: u64,
        state_to_write: &PersistedState,
    ) -> Result<bool, String> {
        if seq < guard_io.0 {
            return Ok(false);
        }
        let encrypted = encrypt_state_secrets(&self.dir, state_to_write)?;
        let json = serde_json::to_vec(&encrypted)
            .map_err(|e| format!("Failed serializing state: {e}"))?;
        let sig = (fnv1a_64(&json), json.len());
        if guard_io.1 == Some(sig) && self.path.exists() {
            guard_io.0 = seq;
            return Ok(true);
        }
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("Failed creating data dir: {e}"))?;
        }
        let tmp = self.path.with_extension("json.tmp");
        {
            let mut file =
                File::create(&tmp).map_err(|e| format!("Failed creating temp state: {e}"))?;
            file.write_all(&json)
                .map_err(|e| format!("Failed writing temp state: {e}"))?;
            let _ = file.sync_all();
        }
        atomic_replace_file(&tmp, &self.path)?;
        guard_io.0 = seq;
        guard_io.1 = Some(sig);
        Ok(true)
    }

    pub fn save_with_seq(&self, seq: u64, next: PersistedState) -> Result<(), String> {
        let applied = {
            let mut guard_io = self
                .io_lock
                .lock()
                .map_err(|_| "State persistence lock poisoned".to_string())?;
            self.write_disk_locked(&mut guard_io, seq, &next)?
        };
        if applied {
            self.set_active_in_memory(next);
        }
        Ok(())
    }
}
