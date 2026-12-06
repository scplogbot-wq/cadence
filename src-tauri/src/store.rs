use std::fs;
use std::path::PathBuf;
use std::sync::RwLock;

use crate::models::PersistedState;

pub struct Store {
    path: PathBuf,
    state: RwLock<PersistedState>,
}

impl Store {
    pub fn open() -> Self {
        let base = dirs::config_dir().unwrap_or_else(|| PathBuf::from("."));
        let dir = base.join("Cadence");
        let _ = fs::create_dir_all(&dir);
        let path = dir.join("state.json");

        let loaded = fs::read_to_string(&path)
            .ok()
            .and_then(|raw| serde_json::from_str::<PersistedState>(&raw).ok())
            .unwrap_or_default();

        Self {
            path,
            state: RwLock::new(loaded),
        }
    }

    pub fn get(&self) -> PersistedState {
        self.state
            .read()
            .map(|g| g.clone())
            .unwrap_or_default()
    }

    pub fn save(&self, next: PersistedState) -> Result<(), String> {
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("Failed creating config dir: {e}"))?;
        }
        let json = serde_json::to_string_pretty(&next)
            .map_err(|e| format!("Failed serializing state: {e}"))?;
        let tmp = self.path.with_extension("json.tmp");
        fs::write(&tmp, json).map_err(|e| format!("Failed writing temp state: {e}"))?;
        if self.path.exists() {
            let _ = fs::remove_file(&self.path);
        }
        fs::rename(&tmp, &self.path).map_err(|e| format!("Failed replacing state file: {e}"))?;
        if let Ok(mut guard) = self.state.write() {
            *guard = next;
        }
        Ok(())
    }
}
