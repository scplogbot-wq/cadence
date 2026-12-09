use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, RwLock};

use crate::models::{LinkedAccounts, PersistedState};

pub struct Store {
    path: PathBuf,
    state: RwLock<PersistedState>,
    io_lock: Mutex<Option<(u64, usize)>>,
}

fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

#[cfg(target_os = "windows")]
fn atomic_replace(src: &Path, dst: &Path) -> Result<(), String> {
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
            "Failed replacing state file: {}",
            std::io::Error::last_os_error()
        ))
    }
}

#[cfg(not(target_os = "windows"))]
fn atomic_replace(src: &Path, dst: &Path) -> Result<(), String> {
    fs::rename(src, dst).map_err(|e| format!("Failed replacing state file: {e}"))
}

impl Store {
    pub fn open() -> Self {
        let base = dirs::config_dir().unwrap_or_else(|| PathBuf::from("."));
        let dir = base.join("Cadence");
        let _ = fs::create_dir_all(&dir);
        let path = dir.join("state.json");
        Self::open_at(path)
    }

    pub fn open_at(path: PathBuf) -> Self {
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

        // Cleanly normalize any legacy "feather" state back to "balanced" so hardware WebGL2 & Liquid Glass run immediately.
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
            state: RwLock::new(loaded.clone()),
            io_lock: Mutex::new(None),
        };
        if migrated && (store.path.exists() || tmp.exists()) {
            let _ = store.save(loaded);
        }
        store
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

    pub fn save(&self, next: PersistedState) -> Result<(), String> {
        let mut last_sig = self
            .io_lock
            .lock()
            .map_err(|_| "State persistence lock poisoned".to_string())?;
        let json = serde_json::to_vec(&next)
            .map_err(|e| format!("Failed serializing state: {e}"))?;
        let sig = (fnv1a_64(&json), json.len());
        if *last_sig == Some(sig) && self.path.exists() {
            if let Ok(mut guard) = self.state.write() {
                *guard = next;
            }
            return Ok(());
        }
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("Failed creating config dir: {e}"))?;
        }
        let tmp = self.path.with_extension("json.tmp");
        let mut file = fs::File::create(&tmp)
            .map_err(|e| format!("Failed creating temp state: {e}"))?;
        file.write_all(&json)
            .map_err(|e| format!("Failed writing temp state: {e}"))?;
        let _ = file.sync_all();
        drop(file);
        atomic_replace(&tmp, &self.path)?;
        *last_sig = Some(sig);
        if let Ok(mut guard) = self.state.write() {
            *guard = next;
        }
        Ok(())
    }
}
