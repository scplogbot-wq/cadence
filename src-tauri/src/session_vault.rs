use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use tokio::sync::RwLock as AsyncRwLock;

use crate::account_sync::{AccountManager, SyncMode, VaultSyncPort};
use crate::models::{
    AccountAuthResponse, AccountStatus, LinkedAccounts, PersistedState, SyncResult, SyncServerHealth,
};
use crate::plugins;
use crate::store::Store;

/// Deep Session Vault module: single owner of active user state, reconciling guest disk state,
/// encrypted local vaults, Device Preferences, and cloud sync transitions across authentication changes.
pub struct SessionVault {
    store: Arc<Store>,
    accounts: Arc<AccountManager>,
    sync_port: Arc<dyn VaultSyncPort>,
    auth_transition: AsyncRwLock<()>,
    sync_version: Arc<AtomicU64>,
    state_commit_lock: Arc<StdMutex<()>>,
}

impl SessionVault {
    pub fn open(sync_port: Arc<dyn VaultSyncPort>) -> Self {
        let store = Store::open();
        let dir = store.dir().to_path_buf();
        Self::from_parts(store, dir, sync_port)
    }

    pub fn open_at(dir: PathBuf, sync_port: Arc<dyn VaultSyncPort>) -> Self {
        let _ = std::fs::create_dir_all(&dir);
        let store = Store::open_at(dir.join("state.json"));
        Self::from_parts(store, dir, sync_port)
    }

    fn from_parts(store: Store, dir: PathBuf, sync_port: Arc<dyn VaultSyncPort>) -> Self {
        let accounts = AccountManager::open(dir);
        if accounts.is_signed_in() {
            let guest = store.get();
            store.set_active_in_memory(accounts.hydrate_initial_state(&guest));
        }
        Self {
            store: Arc::new(store),
            accounts: Arc::new(accounts),
            sync_port,
            auth_transition: AsyncRwLock::new(()),
            sync_version: Arc::new(AtomicU64::new(0)),
            state_commit_lock: Arc::new(StdMutex::new(())),
        }
    }

    pub fn dir(&self) -> &Path {
        self.store.dir()
    }

    pub fn get_state(&self) -> PersistedState {
        self.store.get()
    }

    pub fn get_accounts(&self) -> LinkedAccounts {
        self.store.get_accounts()
    }

    pub fn get_spotify_token(&self) -> String {
        self.store.get_spotify_token()
    }

    pub fn status(&self) -> AccountStatus {
        self.accounts.status()
    }

    pub fn get_sync_server_url(&self) -> String {
        self.accounts.get_sync_server_url()
    }

    pub fn set_sync_server_url(&self, url: &str) -> Result<AccountStatus, String> {
        self.accounts.set_sync_server_url(url)?;
        Ok(self.accounts.status())
    }

    pub fn set_sync_config(&self, mode: SyncMode, custom_url: Option<&str>) -> Result<AccountStatus, String> {
        self.accounts.set_sync_config(mode, custom_url)
    }

    pub async fn check_sync_health(&self, override_url: Option<&str>) -> SyncServerHealth {
        self.accounts
            .check_sync_health_with_port(self.sync_port.as_ref(), override_url)
            .await
    }

    pub async fn save_state(
        &self,
        mut state: PersistedState,
        expected_signed_in: Option<bool>,
    ) -> Result<(), String> {
        if state.appearance.performance_mode.eq_ignore_ascii_case("feather") {
            state.appearance.performance_mode = "balanced".into();
        }
        state.user_profile.sanitize();
        let _auth_read = self.auth_transition.read().await;
        let seq = self.store.next_save_seq();
        let store_epoch = self.store.current_session_epoch();
        let acct_sess_id = self.accounts.active_session_id();
        let is_signed_in = acct_sess_id != 0;
        if let Some(expected) = expected_signed_in {
            if expected != is_signed_in {
                return Ok(());
            }
        }
        if !plugins::PLUGINS_ENABLED && state.plugins.is_empty() {
            let existing_plugins = self.store.get().plugins;
            if !existing_plugins.is_empty() {
                state.plugins = existing_plugins;
            }
        }
        let store = Arc::clone(&self.store);
        let accounts = Arc::clone(&self.accounts);
        if is_signed_in {
            let sync_ver_start = self.sync_version.load(Ordering::SeqCst);
            let sync_version = Arc::clone(&self.sync_version);
            let commit_lock = Arc::clone(&self.state_commit_lock);
            tokio::task::spawn_blocking(move || {
                let _commit = commit_lock.lock().unwrap_or_else(|e| e.into_inner());
                let synced_mid_save = sync_version.load(Ordering::SeqCst) != sync_ver_start;
                if !synced_mid_save {
                    let _ = accounts.record_signed_in_save_with_seq_and_session(seq, acct_sess_id, &state)?;
                }
                // Apply portable state onto in-memory store ONLY when no remote sync committed
                // while this save was queued; otherwise preserve remote portable fields and apply DevicePrefs only.
                store.save_device_local_fields_checked_opts(seq, store_epoch, &state, !synced_mid_save)?;
                Ok::<(), String>(())
            })
            .await
            .map_err(|e| format!("Encrypted vault save task failed: {e}"))?
        } else {
            tokio::task::spawn_blocking(move || store.save_with_seq_epoch(seq, store_epoch, state))
                .await
                .map_err(|e| format!("State save task failed: {e}"))?
        }
    }

    pub async fn connect_sync(&self, password: &str) -> Result<AccountAuthResponse, String> {
        let _auth_write = self.auth_transition.write().await;
        let res = self
            .accounts
            .connect_active_account_to_sync_with_port(self.sync_port.as_ref(), password, &self.store.get())
            .await?;
        self.store.set_active_in_memory(res.state.clone());
        Ok(res)
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn register(
        &self,
        username: &str,
        password: &str,
        include_guest_data: bool,
        remember_device: bool,
        sync_mode: Option<&str>,
        sync_server_url: Option<&str>,
    ) -> Result<AccountAuthResponse, String> {
        let _auth_write = self.auth_transition.write().await;
        let guest = self.store.read_guest_from_disk();
        let res = self
            .accounts
            .register_with_port(
                self.sync_port.as_ref(),
                username,
                password,
                &guest,
                include_guest_data,
                remember_device,
                sync_mode,
                sync_server_url,
            )
            .await?;
        self.store.set_active_in_memory(res.state.clone());
        Ok(res)
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn sign_in(
        &self,
        username: &str,
        password: &str,
        merge_guest_data: bool,
        remember_device: bool,
        sync_mode: Option<&str>,
        sync_server_url: Option<&str>,
    ) -> Result<AccountAuthResponse, String> {
        let _auth_write = self.auth_transition.write().await;
        let guest = self.store.read_guest_from_disk();
        let res = self
            .accounts
            .sign_in_with_port(
                self.sync_port.as_ref(),
                username,
                password,
                &guest,
                merge_guest_data,
                remember_device,
                sync_mode,
                sync_server_url,
            )
            .await?;
        self.store.set_active_in_memory(res.state.clone());
        Ok(res)
    }

    pub async fn sign_out(&self) -> Result<AccountAuthResponse, String> {
        let _auth_write = self.auth_transition.write().await;
        self.store.bump_session_epoch();
        let res = self
            .accounts
            .sign_out_with_port(self.sync_port.as_ref(), self.store.read_guest_from_disk())
            .await?;
        self.store.set_active_in_memory(res.state.clone());
        Ok(res)
    }

    pub async fn sync_now(&self) -> Result<SyncResult, String> {
        let _auth_read = self.auth_transition.read().await;
        let mut res = self
            .accounts
            .sync_now_with_port(self.sync_port.as_ref(), &self.store.get())
            .await?;
        if let Some(ref mut st) = res.state {
            let _commit = self.state_commit_lock.lock().unwrap_or_else(|e| e.into_inner());
            self.sync_version.fetch_add(1, Ordering::SeqCst);
            // Re-apply latest Device Preferences so local adjustments made mid-sync are never reverted.
            self.store.device_prefs().apply_onto(st);
            self.store.update_active_from_sync(st.clone());
        }
        Ok(res)
    }

    pub async fn change_password(
        &self,
        current_password: &str,
        new_password: &str,
    ) -> Result<AccountStatus, String> {
        let _auth_write = self.auth_transition.write().await;
        self.accounts
            .change_password_with_port(self.sync_port.as_ref(), current_password, new_password)
            .await
    }

    pub async fn delete_account(&self, password: &str) -> Result<AccountAuthResponse, String> {
        let _auth_write = self.auth_transition.write().await;
        self.store.bump_session_epoch();
        let res = self
            .accounts
            .delete_account_with_port(self.sync_port.as_ref(), password, self.store.read_guest_from_disk())
            .await?;
        self.store.set_active_in_memory(res.state.clone());
        Ok(res)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::account_sync::{PortableProfileV1, SyncFuture, SyncHttpResponse};
    use crate::models::{ProviderKind, Track};
    use serde_json::{json, Value};
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::sync::Mutex;
    use std::time::Duration;

    #[derive(Clone)]
    struct StoredMemAccount {
        account_id: String,
        kdf_salt_b64: String,
        kdf_params: Value,
        auth_secret_b64: String,
        revision: u64,
        updated_at: String,
        vault: Value,
    }

    struct MemoryVaultSync {
        accounts: Mutex<HashMap<String, StoredMemAccount>>,
        sessions: Mutex<HashMap<String, String>>,
        next_tok: AtomicU64,
        offline: AtomicBool,
        storage_unconfigured: AtomicBool,
    }

    impl MemoryVaultSync {
        fn new() -> Self {
            Self {
                accounts: Mutex::new(HashMap::new()),
                sessions: Mutex::new(HashMap::new()),
                next_tok: AtomicU64::new(1),
                offline: AtomicBool::new(false),
                storage_unconfigured: AtomicBool::new(false),
            }
        }

        fn set_offline(&self, v: bool) {
            self.offline.store(v, Ordering::SeqCst);
        }

        fn set_storage_unconfigured(&self, v: bool) {
            self.storage_unconfigured.store(v, Ordering::SeqCst);
        }

        fn revoke_all_sessions(&self) {
            self.sessions.lock().unwrap().clear();
        }

        fn issue_token(&self, username: &str) -> String {
            let n = self.next_tok.fetch_add(1, Ordering::SeqCst);
            let tok = format!("memtok-{username}-{n}");
            self.sessions.lock().unwrap().insert(tok.clone(), username.to_string());
            tok
        }
    }

    impl VaultSyncPort for MemoryVaultSync {
        fn request<'a>(
            &'a self,
            method: &'static str,
            url: String,
            bearer: Option<String>,
            if_none_match: Option<String>,
            body: Option<Value>,
            _timeout: Duration,
        ) -> SyncFuture<'a> {
            Box::pin(async move {
                if self.offline.load(Ordering::SeqCst) {
                    return Err("simulated offline network".into());
                }
                let path = url.split("/v1/").nth(1).map(|p| format!("/v1/{p}")).unwrap_or(url);
                let ok_json = |status: u16, body: Value| Ok(SyncHttpResponse { status, body, is_json: true });

                if method == "GET" && path == "/v1/health" {
                    let configured = !self.storage_unconfigured.load(Ordering::SeqCst);
                    return ok_json(200, json!({
                        "ok": true,
                        "zeroKnowledge": true,
                        "storageConfigured": configured,
                        "pepperConfigured": true
                    }));
                }

                if self.storage_unconfigured.load(Ordering::SeqCst) {
                    return ok_json(503, json!({
                        "error": "Storage setup pending",
                        "code": "STORAGE_NOT_CONFIGURED"
                    }));
                }

                let b = body.unwrap_or(Value::Null);
                match (method, path.as_str()) {
                    ("POST", "/v1/auth/register") => {
                        let user = b["username"].as_str().unwrap_or("").to_ascii_lowercase();
                        let mut accs = self.accounts.lock().unwrap();
                        if accs.contains_key(&user) {
                            return ok_json(409, json!({ "error": "Username taken" }));
                        }
                        let account_id = format!("acc-{user}");
                        let updated_at = "2026-12-15T10:00:00Z".to_string();
                        accs.insert(user.clone(), StoredMemAccount {
                            account_id: account_id.clone(),
                            kdf_salt_b64: b["kdfSaltB64"].as_str().unwrap_or("").into(),
                            kdf_params: b["kdfParams"].clone(),
                            auth_secret_b64: b["authSecretB64"].as_str().unwrap_or("").into(),
                            revision: 1,
                            updated_at: updated_at.clone(),
                            vault: b["initialVault"].clone(),
                        });
                        drop(accs);
                        let tok = self.issue_token(&user);
                        ok_json(201, json!({
                            "accountId": account_id,
                            "sessionToken": tok,
                            "expiresAt": "2027-01-15T10:00:00Z",
                            "revision": 1,
                            "updatedAt": updated_at
                        }))
                    }
                    ("POST", "/v1/auth/params") => {
                        let user = b["username"].as_str().unwrap_or("").to_ascii_lowercase();
                        let accs = self.accounts.lock().unwrap();
                        let Some(acc) = accs.get(&user) else {
                            return ok_json(401, json!({ "error": "Invalid username or password" }));
                        };
                        ok_json(200, json!({
                            "kdfSaltB64": acc.kdf_salt_b64,
                            "kdfParams": acc.kdf_params
                        }))
                    }
                    ("POST", "/v1/auth/login") => {
                        let user = b["username"].as_str().unwrap_or("").to_ascii_lowercase();
                        let secret = b["authSecretB64"].as_str().unwrap_or("");
                        let accs = self.accounts.lock().unwrap();
                        let Some(acc) = accs.get(&user) else {
                            return ok_json(401, json!({ "error": "Invalid username or password" }));
                        };
                        if acc.auth_secret_b64 != secret {
                            return ok_json(401, json!({ "error": "Invalid username or password" }));
                        }
                        let resp_data = (acc.account_id.clone(), acc.revision, acc.updated_at.clone(), acc.vault.clone());
                        drop(accs);
                        let tok = self.issue_token(&user);
                        ok_json(200, json!({
                            "accountId": resp_data.0,
                            "sessionToken": tok,
                            "expiresAt": "2027-01-15T10:00:00Z",
                            "revision": resp_data.1,
                            "updatedAt": resp_data.2,
                            "vault": resp_data.3
                        }))
                    }
                    ("GET", "/v1/vault") => {
                        let Some(user) = bearer.and_then(|t| self.sessions.lock().unwrap().get(&t).cloned()) else {
                            return ok_json(401, json!({ "error": "Unauthorized" }));
                        };
                        let accs = self.accounts.lock().unwrap();
                        let Some(acc) = accs.get(&user) else {
                            return ok_json(401, json!({ "error": "Account missing" }));
                        };
                        if if_none_match.as_deref() == Some(&format!("\"{}\"", acc.revision)) {
                            return ok_json(304, Value::Null);
                        }
                        ok_json(200, json!({
                            "revision": acc.revision,
                            "updatedAt": acc.updated_at,
                            "vault": acc.vault
                        }))
                    }
                    ("PUT", "/v1/vault") => {
                        let Some(user) = bearer.and_then(|t| self.sessions.lock().unwrap().get(&t).cloned()) else {
                            return ok_json(401, json!({ "error": "Unauthorized" }));
                        };
                        let base_rev = b["baseRevision"].as_u64().unwrap_or(0);
                        let mut accs = self.accounts.lock().unwrap();
                        let Some(acc) = accs.get_mut(&user) else {
                            return ok_json(401, json!({ "error": "Account missing" }));
                        };
                        if acc.revision != base_rev {
                            return ok_json(409, json!({
                                "revision": acc.revision,
                                "updatedAt": acc.updated_at,
                                "vault": acc.vault
                            }));
                        }
                        acc.revision += 1;
                        acc.vault = b["vault"].clone();
                        ok_json(200, json!({
                            "revision": acc.revision,
                            "updatedAt": acc.updated_at
                        }))
                    }
                    ("POST", "/v1/auth/logout") => {
                        if let Some(tok) = bearer {
                            self.sessions.lock().unwrap().remove(&tok);
                        }
                        ok_json(200, json!({ "ok": true }))
                    }
                    ("POST", "/v1/auth/password") => {
                        let Some(user) = bearer.and_then(|t| self.sessions.lock().unwrap().get(&t).cloned()) else {
                            return ok_json(401, json!({ "error": "Unauthorized" }));
                        };
                        let mut accs = self.accounts.lock().unwrap();
                        let Some(acc) = accs.get_mut(&user) else {
                            return ok_json(401, json!({ "error": "Account missing" }));
                        };
                        if acc.auth_secret_b64 != b["oldAuthSecretB64"].as_str().unwrap_or("") {
                            return ok_json(401, json!({ "error": "Incorrect password" }));
                        }
                        acc.auth_secret_b64 = b["newAuthSecretB64"].as_str().unwrap_or("").into();
                        acc.kdf_salt_b64 = b["newKdfSaltB64"].as_str().unwrap_or("").into();
                        acc.kdf_params = b["newKdfParams"].clone();
                        acc.revision += 1;
                        acc.vault = b["vault"].clone();
                        let rev = acc.revision;
                        let upd = acc.updated_at.clone();
                        drop(accs);
                        let tok = self.issue_token(&user);
                        ok_json(200, json!({
                            "sessionToken": tok,
                            "expiresAt": "2027-01-15T10:00:00Z",
                            "revision": rev,
                            "updatedAt": upd
                        }))
                    }
                    ("DELETE", "/v1/account") => {
                        let Some(user) = bearer.and_then(|t| self.sessions.lock().unwrap().get(&t).cloned()) else {
                            return ok_json(401, json!({ "error": "Unauthorized" }));
                        };
                        let mut accs = self.accounts.lock().unwrap();
                        if let Some(acc) = accs.get(&user) {
                            if acc.auth_secret_b64 != b["authSecretB64"].as_str().unwrap_or("") {
                                return ok_json(401, json!({ "error": "Incorrect password" }));
                            }
                        }
                        accs.remove(&user);
                        ok_json(200, json!({ "ok": true }))
                    }
                    _ => ok_json(404, json!({ "error": "Not found" })),
                }
            })
        }
    }

    fn temp_vault_dir(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!("cadence-sv-{tag}-{}-{nanos}", std::process::id()))
    }

    fn sample_track(id: &str, title: &str) -> Track {
        Track {
            id: id.into(),
            title: title.into(),
            artist: "Daft Punk".into(),
            album: "Discovery".into(),
            duration_ms: 200_000,
            artwork_url: String::new(),
            provider: ProviderKind::Youtube,
            source_id: id.into(),
            external_url: String::new(),
            played_at: None,
            platform: None,
        }
    }

    #[test]
    fn content_hash_tracks_notation_mode_and_sheet_zoom() {
        let mut s1 = PersistedState::default();
        s1.lyrics_chords.notation_mode = "chords".into();
        s1.lyrics_chords.sheet_zoom = 100;
        let mut s2 = s1.clone();
        s2.lyrics_chords.notation_mode = "scoreTab".into();
        let mut s3 = s1.clone();
        s3.lyrics_chords.sheet_zoom = 125;

        let h1 = PortableProfileV1::from_persisted(&s1, 1000).content_hash();
        let h2 = PortableProfileV1::from_persisted(&s2, 1000).content_hash();
        let h3 = PortableProfileV1::from_persisted(&s3, 1000).content_hash();
        assert_ne!(h1, h2, "notation_mode change must affect canonical content_hash");
        assert_ne!(h1, h3, "sheet_zoom change must affect canonical content_hash");
    }

    #[tokio::test]
    async fn session_vault_two_device_sync_conflict_device_prefs_and_auth_guards() {
        let port = Arc::new(MemoryVaultSync::new());
        let dir_a = temp_vault_dir("dev-a");
        let dir_b = temp_vault_dir("dev-b");
        let server_url = "https://sync.cadence.test";

        let va = SessionVault::open_at(dir_a.clone(), port.clone());
        let vb = SessionVault::open_at(dir_b.clone(), port.clone());

        // 1. Guest state + feather normalization + Device Preferences stay local on device A
        let mut guest_a = va.get_state();
        guest_a.volume = 0.42;
        guest_a.muted = true;
        guest_a.appearance.performance_mode = "feather".into();
        guest_a.favorites.push(sample_track("t-guest", "Digital Love"));
        va.save_state(guest_a, Some(false)).await.unwrap();
        assert_eq!(va.get_state().appearance.performance_mode, "balanced");

        // 2. Register on device A including guest data; sign in on device B with distinct Device Preferences
        let reg = va
            .register("alice_vault", "StrongPass!2026", true, true, Some("custom"), Some(server_url))
            .await
            .unwrap();
        assert!(reg.status.signed_in);
        assert_eq!(reg.state.favorites.len(), 1);
        assert!((reg.state.volume - 0.42).abs() < 1e-4);

        let mut dev_b_guest = vb.get_state();
        dev_b_guest.volume = 0.91;
        dev_b_guest.muted = false;
        dev_b_guest.appearance.performance_mode = "ultra".into();
        vb.save_state(dev_b_guest, Some(false)).await.unwrap();

        let sign_b = vb
            .sign_in("alice_vault", "StrongPass!2026", false, true, Some("custom"), Some(server_url))
            .await
            .unwrap();
        assert_eq!(sign_b.state.favorites.len(), 1);
        assert!((sign_b.state.volume - 0.91).abs() < 1e-4, "Device B volume preserved");
        assert_eq!(sign_b.state.appearance.performance_mode, "ultra");

        // 3. Stale save_state with mismatched expected_signed_in is safely ignored
        let mut stale = va.get_state();
        stale.theme_id = "should-not-apply".into();
        va.save_state(stale, Some(false)).await.unwrap();
        assert_ne!(va.get_state().theme_id, "should-not-apply");

        // 4. Concurrent edits on A (notation_mode + track) and B (another track) resolve 409 conflict cleanly
        let mut edit_a = va.get_state();
        edit_a.lyrics_chords.notation_mode = "scoreTab".into();
        edit_a.lyrics_chords.sheet_zoom = 120;
        edit_a.favorites.push(sample_track("t-a", "Aerodynamic"));
        va.save_state(edit_a, Some(true)).await.unwrap();

        let mut edit_b = vb.get_state();
        edit_b.favorites.push(sample_track("t-b", "Harder Better"));
        vb.save_state(edit_b, Some(true)).await.unwrap();

        let push_a = va.sync_now().await.unwrap();
        assert_eq!(push_a.status.revision, 2);
        let push_b = vb.sync_now().await.unwrap();
        assert_eq!(push_b.status.revision, 3, "Device B auto-merged 409 conflict and advanced revision");
        assert!(push_b.changed);
        let state_b = vb.get_state();
        assert_eq!(state_b.favorites.len(), 3);
        assert_eq!(state_b.lyrics_chords.notation_mode, "scoreTab");
        assert_eq!(state_b.lyrics_chords.sheet_zoom, 120);
        assert!((state_b.volume - 0.91).abs() < 1e-4, "Device B volume survived 409 merge");

        // 5. Device A pulls merged state and next sync hits 304 no-op
        let pull_a = va.sync_now().await.unwrap();
        assert!(pull_a.changed);
        assert_eq!(va.get_state().favorites.len(), 3);
        assert!((va.get_state().volume - 0.42).abs() < 1e-4, "Device A volume survived pull");
        let noop_a = va.sync_now().await.unwrap();
        assert!(!noop_a.changed);

        // 6. Health check reports 503 storage_unconfigured cleanly; 401 session expiry surfaces error
        port.set_storage_unconfigured(true);
        let health = va.check_sync_health(Some(server_url)).await;
        assert!(!health.ok && !health.storage_configured);
        port.set_storage_unconfigured(false);

        port.revoke_all_sessions();
        let exp_err = va.sync_now().await.unwrap_err();
        assert!(exp_err.to_lowercase().contains("expired"));

        // 7. Re-sign-in, rotate password, test offline graceful sync, sign out restores guest state
        va.sign_in("alice_vault", "StrongPass!2026", false, true, Some("custom"), Some(server_url))
            .await
            .unwrap();
        let rotated = va.change_password("StrongPass!2026", "NewStrongPass!2027").await.unwrap();
        assert_eq!(rotated.sync_state, "synced");

        port.set_offline(true);
        let off = va.sync_now().await.unwrap();
        assert_eq!(off.status.sync_state, "offline");
        port.set_offline(false);

        let out = va.sign_out().await.unwrap();
        assert!(!out.status.signed_in);
        assert_eq!(out.state.favorites.len(), 1, "Guest favorites restored on sign out");

        // 8. Re-sign-in with new password and delete account
        va.sign_in("alice_vault", "NewStrongPass!2027", false, true, Some("custom"), Some(server_url))
            .await
            .unwrap();
        let del = va.delete_account("NewStrongPass!2027").await.unwrap();
        assert!(!del.status.signed_in);

        let _ = std::fs::remove_dir_all(&dir_a);
        let _ = std::fs::remove_dir_all(&dir_b);
    }

    #[tokio::test]
    async fn phase3_cloud_register_guard_guest_scalar_eq_and_delete_401_reauth() {
        let port = Arc::new(MemoryVaultSync::new());
        let dir = temp_vault_dir("p3-guards");
        let server_url = "https://sync.cadence.test";

        // 1. from_guest_merge uses scalar_eq so adding a custom theme does not stamp appearance scalars
        let mut guest_with_ct = PersistedState::default();
        guest_with_ct.appearance.custom_themes.push(crate::models::CustomThemePreset {
            id: "ct-1".into(),
            name: "Neon".into(),
            polarity: "dark".into(),
            accent: "#ff00aa".into(),
            base: "#0a0a0f".into(),
            secondary: "#00ffee".into(),
            default_shader: "liquid-glass".into(),
        });
        let gp = PortableProfileV1::from_guest_merge(&guest_with_ct, 5_000);
        assert_eq!(gp.section_timestamps.appearance, 0, "custom theme addition must not clobber cloud appearance scalars");

        // 2. Local account creation writes local .cvlt; cloud register with same username must refuse instead of overwriting
        let v = SessionVault::open_at(dir.clone(), port.clone());
        let local_reg = v.register("bob_local", "StrongPass!2026", false, true, Some("local"), None).await.unwrap();
        assert!(local_reg.status.signed_in);
        v.sign_out().await.unwrap();
        let overwrite_err = v
            .register("bob_local", "StrongPass!2026", false, true, Some("custom"), Some(server_url))
            .await
            .unwrap_err();
        assert!(overwrite_err.contains("already exists locally"), "got: {overwrite_err}");

        // 3. Expired session token on delete_account retries once after re-auth and succeeds
        let dir2 = temp_vault_dir("p3-del401");
        let v2 = SessionVault::open_at(dir2.clone(), port.clone());
        v2.register("del_user", "StrongPass!2026", false, true, Some("custom"), Some(server_url))
            .await
            .unwrap();
        port.revoke_all_sessions();
        let del = v2.delete_account("StrongPass!2026").await.unwrap();
        assert!(!del.status.signed_in);

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&dir2);
    }
}
