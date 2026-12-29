use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use tokio::sync::RwLock as AsyncRwLock;

use crate::account_sync::{AccountManager, SyncMode, VaultSyncPort};
use crate::models::{AccountAuthResponse, AccountStatus, LinkedAccounts, PersistedState, SyncResult, SyncServerHealth};
use crate::plugins;
use crate::store::Store;

/// Single owner of active user state, reconciling guest disk state, encrypted vaults, Device Preferences, and cloud sync.
pub struct SessionVault {
    store: Arc<Store>, accounts: Arc<AccountManager>, sync_port: Arc<dyn VaultSyncPort>,
    auth_transition: AsyncRwLock<()>, sync_version: Arc<AtomicU64>, state_commit_lock: Arc<StdMutex<()>>,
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
            store: Arc::new(store), accounts: Arc::new(accounts), sync_port,
            auth_transition: AsyncRwLock::new(()), sync_version: Arc::new(AtomicU64::new(0)),
            state_commit_lock: Arc::new(StdMutex::new(())),
        }
    }

    pub fn dir(&self) -> &Path { self.store.dir() }
    pub fn get_state(&self) -> PersistedState { self.store.get() }
    pub fn get_accounts(&self) -> LinkedAccounts { self.store.get_accounts() }
    pub fn get_spotify_token(&self) -> String { self.store.get_spotify_token() }
    pub fn status(&self) -> AccountStatus { self.accounts.status() }
    pub fn get_sync_server_url(&self) -> String { self.accounts.get_sync_server_url() }

    pub fn set_sync_server_url(&self, url: &str) -> Result<AccountStatus, String> {
        self.accounts.set_sync_server_url(url)?;
        Ok(self.accounts.status())
    }

    pub fn set_sync_config(&self, mode: SyncMode, custom_url: Option<&str>) -> Result<AccountStatus, String> {
        self.accounts.set_sync_config(mode, custom_url)
    }

    pub async fn check_sync_health(&self, override_url: Option<&str>) -> SyncServerHealth {
        self.accounts.check_sync_health_with_port(self.sync_port.as_ref(), override_url).await
    }

    pub async fn save_state(&self, mut state: PersistedState, expected_signed_in: Option<bool>) -> Result<(), String> {
        if state.appearance.performance_mode.eq_ignore_ascii_case("feather") { state.appearance.performance_mode = "balanced".into(); }
        state.user_profile.sanitize();
        let _auth_read = self.auth_transition.read().await;
        let (seq, store_epoch, acct_sid) = (self.store.next_save_seq(), self.store.current_session_epoch(), self.accounts.active_session_id());
        let is_signed_in = acct_sid != 0;
        if expected_signed_in.map(|exp| exp != is_signed_in).unwrap_or(false) { return Ok(()); }
        if !plugins::PLUGINS_ENABLED && state.plugins.is_empty() {
            let existing = self.store.get().plugins;
            if !existing.is_empty() { state.plugins = existing; }
        }
        let (store, accounts) = (Arc::clone(&self.store), Arc::clone(&self.accounts));
        if is_signed_in {
            let (sync_ver_start, sync_ver, commit_lock) = (self.sync_version.load(Ordering::SeqCst), Arc::clone(&self.sync_version), Arc::clone(&self.state_commit_lock));
            tokio::task::spawn_blocking(move || {
                let _commit = commit_lock.lock().unwrap_or_else(|e| e.into_inner());
                let synced_mid = sync_ver.load(Ordering::SeqCst) != sync_ver_start;
                if !synced_mid { let _ = accounts.record_signed_in_save_with_seq_and_session(seq, acct_sid, &state)?; }
                store.save_device_local_fields_checked_opts(seq, store_epoch, &state, !synced_mid)?;
                Ok::<(), String>(())
            }).await.map_err(|e| format!("Encrypted vault save task failed: {e}"))?
        } else {
            tokio::task::spawn_blocking(move || store.save_with_seq_epoch(seq, store_epoch, state))
                .await.map_err(|e| format!("State save task failed: {e}"))?
        }
    }

    pub async fn connect_sync(&self, password: &str) -> Result<AccountAuthResponse, String> {
        let _w = self.auth_transition.write().await;
        let res = self.accounts.connect_active_account_to_sync_with_port(self.sync_port.as_ref(), password, &self.store.get()).await?;
        self.store.set_active_in_memory(res.state.clone());
        Ok(res)
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn register(&self, u: &str, pw: &str, inc: bool, rem: bool, m: Option<&str>, url: Option<&str>) -> Result<AccountAuthResponse, String> {
        let _w = self.auth_transition.write().await;
        let guest = self.store.read_guest_from_disk();
        let res = self.accounts.register_with_port(self.sync_port.as_ref(), u, pw, &guest, inc, rem, m, url).await?;
        self.store.set_active_in_memory(res.state.clone());
        Ok(res)
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn sign_in(&self, u: &str, pw: &str, merge: bool, rem: bool, m: Option<&str>, url: Option<&str>) -> Result<AccountAuthResponse, String> {
        let _w = self.auth_transition.write().await;
        let guest = self.store.read_guest_from_disk();
        let res = self.accounts.sign_in_with_port(self.sync_port.as_ref(), u, pw, &guest, merge, rem, m, url).await?;
        self.store.set_active_in_memory(res.state.clone());
        Ok(res)
    }

    pub async fn sign_out(&self) -> Result<AccountAuthResponse, String> {
        let _w = self.auth_transition.write().await;
        self.store.bump_session_epoch();
        let res = self.accounts.sign_out_with_port(self.sync_port.as_ref(), self.store.read_guest_from_disk()).await?;
        self.store.set_active_in_memory(res.state.clone());
        Ok(res)
    }

    pub async fn sync_now(&self) -> Result<SyncResult, String> {
        let _r = self.auth_transition.read().await;
        let mut res = self.accounts.sync_now_with_port(self.sync_port.as_ref(), &self.store.get()).await?;
        if let Some(ref mut st) = res.state {
            let _commit = self.state_commit_lock.lock().unwrap_or_else(|e| e.into_inner());
            self.sync_version.fetch_add(1, Ordering::SeqCst);
            self.store.device_prefs().apply_onto(st);
            self.store.update_active_from_sync(st.clone());
        }
        Ok(res)
    }

    pub async fn change_password(&self, cur: &str, new_pw: &str) -> Result<AccountStatus, String> {
        let _w = self.auth_transition.write().await;
        self.accounts.change_password_with_port(self.sync_port.as_ref(), cur, new_pw).await
    }

    pub async fn delete_account(&self, password: &str) -> Result<AccountAuthResponse, String> {
        let _w = self.auth_transition.write().await;
        self.store.bump_session_epoch();
        let res = self.accounts.delete_account_with_port(self.sync_port.as_ref(), password, self.store.read_guest_from_disk()).await?;
        self.store.set_active_in_memory(res.state.clone());
        Ok(res)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::account_sync::{PortableProfileV1, SyncFuture, SyncHttpResponse};
    use crate::models::{CustomThemePreset, ProviderKind, Track};
    use serde_json::{json, Value};
    use std::collections::HashMap;
    use std::sync::{atomic::{AtomicBool, AtomicU64, Ordering}, Mutex};
    use std::time::Duration;

    #[derive(Clone)]
    struct MemAcc { id: String, salt: String, kdf: Value, secret: String, rev: u64, upd: String, vault: Value }

    struct MemoryVaultSync {
        accounts: Mutex<HashMap<String, MemAcc>>, sessions: Mutex<HashMap<String, String>>,
        next_tok: AtomicU64, offline: AtomicBool, no_storage: AtomicBool,
    }
    impl MemoryVaultSync {
        fn new() -> Self { Self { accounts: Mutex::new(HashMap::new()), sessions: Mutex::new(HashMap::new()), next_tok: AtomicU64::new(1), offline: AtomicBool::new(false), no_storage: AtomicBool::new(false) } }
        fn issue(&self, u: &str) -> String {
            let tok = format!("memtok-{u}-{}", self.next_tok.fetch_add(1, Ordering::SeqCst));
            self.sessions.lock().unwrap().insert(tok.clone(), u.into()); tok
        }
    }

    impl VaultSyncPort for MemoryVaultSync {
        fn request<'a>(&'a self, method: &'static str, url: String, bearer: Option<String>, inm: Option<String>, body: Option<Value>, _: Duration) -> SyncFuture<'a> {
            Box::pin(async move {
                if self.offline.load(Ordering::SeqCst) { return Err("simulated offline network".into()); }
                let path = url.split("/v1/").nth(1).map(|p| format!("/v1/{p}")).unwrap_or(url);
                let j = |status, body| Ok(SyncHttpResponse { status, body, is_json: true });
                let no_store = self.no_storage.load(Ordering::SeqCst);
                if method == "GET" && path == "/v1/health" {
                    return j(200, json!({"ok":true,"zeroKnowledge":true,"storageConfigured":!no_store,"pepperConfigured":true}));
                }
                if no_store { return j(503, json!({"error":"Storage setup pending","code":"STORAGE_NOT_CONFIGURED"})); }
                let b = body.unwrap_or(Value::Null);
                let s = |k: &str| b[k].as_str().unwrap_or("").to_string();
                let auth_user = || bearer.as_deref().and_then(|t| self.sessions.lock().unwrap().get(t).cloned());
                match (method, path.as_str()) {
                    ("POST", "/v1/auth/register") => {
                        let u = s("username").to_ascii_lowercase();
                        let mut accs = self.accounts.lock().unwrap();
                        if accs.contains_key(&u) { return j(409, json!({"error":"Username taken"})); }
                        let (id, upd) = (format!("acc-{u}"), "2026-12-15T10:00:00Z".to_string());
                        accs.insert(u.clone(), MemAcc { id: id.clone(), salt: s("kdfSaltB64"), kdf: b["kdfParams"].clone(), secret: s("authSecretB64"), rev: 1, upd: upd.clone(), vault: b["initialVault"].clone() });
                        drop(accs);
                        j(201, json!({"accountId":id,"sessionToken":self.issue(&u),"expiresAt":"2027-01-15T10:00:00Z","revision":1,"updatedAt":upd}))
                    }
                    ("POST", "/v1/auth/params") => {
                        let accs = self.accounts.lock().unwrap();
                        let Some(a) = accs.get(&s("username").to_ascii_lowercase()) else { return j(401, json!({"error":"Invalid username or password"})); };
                        j(200, json!({"kdfSaltB64":a.salt,"kdfParams":a.kdf}))
                    }
                    ("POST", "/v1/auth/login") => {
                        let u = s("username").to_ascii_lowercase();
                        let accs = self.accounts.lock().unwrap();
                        let Some(a) = accs.get(&u).filter(|a| a.secret == s("authSecretB64")) else { return j(401, json!({"error":"Invalid username or password"})); };
                        let d = (a.id.clone(), a.rev, a.upd.clone(), a.vault.clone()); drop(accs);
                        j(200, json!({"accountId":d.0,"sessionToken":self.issue(&u),"expiresAt":"2027-01-15T10:00:00Z","revision":d.1,"updatedAt":d.2,"vault":d.3}))
                    }
                    ("GET", "/v1/vault") => {
                        let Some(u) = auth_user() else { return j(401, json!({"error":"Unauthorized"})); };
                        let accs = self.accounts.lock().unwrap();
                        let Some(a) = accs.get(&u) else { return j(401, json!({"error":"Account missing"})); };
                        if inm.as_deref() == Some(&format!("\"{}\"", a.rev)) { return j(304, Value::Null); }
                        j(200, json!({"revision":a.rev,"updatedAt":a.upd,"vault":a.vault}))
                    }
                    ("PUT", "/v1/vault") => {
                        let Some(u) = auth_user() else { return j(401, json!({"error":"Unauthorized"})); };
                        let mut accs = self.accounts.lock().unwrap();
                        let Some(a) = accs.get_mut(&u) else { return j(401, json!({"error":"Account missing"})); };
                        if a.rev != b["baseRevision"].as_u64().unwrap_or(0) { return j(409, json!({"revision":a.rev,"updatedAt":a.upd,"vault":a.vault})); }
                        a.rev += 1; a.vault = b["vault"].clone();
                        j(200, json!({"revision":a.rev,"updatedAt":a.upd}))
                    }
                    ("POST", "/v1/auth/logout") => { if let Some(t) = bearer { self.sessions.lock().unwrap().remove(&t); } j(200, json!({"ok":true})) }
                    ("POST", "/v1/auth/password") => {
                        let Some(u) = auth_user() else { return j(401, json!({"error":"Unauthorized"})); };
                        let mut accs = self.accounts.lock().unwrap();
                        let Some(a) = accs.get_mut(&u) else { return j(401, json!({"error":"Account missing"})); };
                        if a.secret != s("oldAuthSecretB64") { return j(401, json!({"error":"Incorrect password"})); }
                        a.secret = s("newAuthSecretB64"); a.salt = s("newKdfSaltB64"); a.kdf = b["newKdfParams"].clone();
                        a.rev += 1; a.vault = b["vault"].clone();
                        let (rev, upd) = (a.rev, a.upd.clone()); drop(accs);
                        j(200, json!({"sessionToken":self.issue(&u),"expiresAt":"2027-01-15T10:00:00Z","revision":rev,"updatedAt":upd}))
                    }
                    ("DELETE", "/v1/account") => {
                        let Some(u) = auth_user() else { return j(401, json!({"error":"Unauthorized"})); };
                        let mut accs = self.accounts.lock().unwrap();
                        if accs.get(&u).map(|a| a.secret != s("authSecretB64")).unwrap_or(false) { return j(401, json!({"error":"Incorrect password"})); }
                        accs.remove(&u); j(200, json!({"ok":true}))
                    }
                    _ => j(404, json!({"error":"Not found"})),
                }
            })
        }
    }

    fn tmp_dir(tag: &str) -> PathBuf {
        let ns = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        std::env::temp_dir().join(format!("cadence-sv-{tag}-{}-{ns}", std::process::id()))
    }

    fn mk_track(id: &str, title: &str) -> Track {
        Track { id: id.into(), title: title.into(), artist: "Daft Punk".into(), album: "Discovery".into(), duration_ms: 200_000, artwork_url: String::new(), provider: ProviderKind::Youtube, source_id: id.into(), external_url: String::new(), played_at: None, platform: None }
    }

    #[test]
    fn content_hash_tracks_notation_mode_and_sheet_zoom() {
        let mut s1 = PersistedState::default();
        s1.lyrics_chords.notation_mode = "chords".into(); s1.lyrics_chords.sheet_zoom = 100;
        let (mut s2, mut s3) = (s1.clone(), s1.clone());
        s2.lyrics_chords.notation_mode = "scoreTab".into(); s3.lyrics_chords.sheet_zoom = 125;
        let h1 = PortableProfileV1::from_persisted(&s1, 1000).content_hash();
        assert_ne!(h1, PortableProfileV1::from_persisted(&s2, 1000).content_hash());
        assert_ne!(h1, PortableProfileV1::from_persisted(&s3, 1000).content_hash());
    }

    #[tokio::test]
    async fn session_vault_two_device_sync_conflict_device_prefs_and_auth_guards() {
        let (port, dir_a, dir_b, srv) = (Arc::new(MemoryVaultSync::new()), tmp_dir("dev-a"), tmp_dir("dev-b"), "https://sync.cadence.test");
        let (va, vb) = (SessionVault::open_at(dir_a.clone(), port.clone()), SessionVault::open_at(dir_b.clone(), port.clone()));

        let mut ga = va.get_state();
        ga.volume = 0.42; ga.muted = true; ga.appearance.performance_mode = "feather".into();
        ga.favorites.push(mk_track("t-guest", "Digital Love"));
        va.save_state(ga, Some(false)).await.unwrap();
        assert_eq!(va.get_state().appearance.performance_mode, "balanced");

        let reg = va.register("alice_vault", "StrongPass!2026", true, true, Some("custom"), Some(srv)).await.unwrap();
        assert!(reg.status.signed_in && reg.state.favorites.len() == 1 && (reg.state.volume - 0.42).abs() < 1e-4);

        let mut gb = vb.get_state();
        gb.volume = 0.91; gb.muted = false; gb.appearance.performance_mode = "ultra".into();
        vb.save_state(gb, Some(false)).await.unwrap();
        let sb = vb.sign_in("alice_vault", "StrongPass!2026", false, true, Some("custom"), Some(srv)).await.unwrap();
        assert!(sb.state.favorites.len() == 1 && (sb.state.volume - 0.91).abs() < 1e-4 && sb.state.appearance.performance_mode == "ultra");

        let mut stale = va.get_state(); stale.theme_id = "should-not-apply".into();
        va.save_state(stale, Some(false)).await.unwrap();
        assert_ne!(va.get_state().theme_id, "should-not-apply");

        let mut ea = va.get_state();
        ea.lyrics_chords.notation_mode = "scoreTab".into(); ea.lyrics_chords.sheet_zoom = 120;
        ea.favorites.push(mk_track("t-a", "Aerodynamic"));
        va.save_state(ea, Some(true)).await.unwrap();
        let mut eb = vb.get_state(); eb.favorites.push(mk_track("t-b", "Harder Better"));
        vb.save_state(eb, Some(true)).await.unwrap();

        assert_eq!(va.sync_now().await.unwrap().status.revision, 2);
        let push_b = vb.sync_now().await.unwrap();
        assert!(push_b.status.revision == 3 && push_b.changed);
        let st_b = vb.get_state();
        assert!(st_b.favorites.len() == 3 && st_b.lyrics_chords.notation_mode == "scoreTab" && st_b.lyrics_chords.sheet_zoom == 120 && (st_b.volume - 0.91).abs() < 1e-4);

        assert!(va.sync_now().await.unwrap().changed);
        assert!(va.get_state().favorites.len() == 3 && (va.get_state().volume - 0.42).abs() < 1e-4);
        assert!(!va.sync_now().await.unwrap().changed);

        port.no_storage.store(true, Ordering::SeqCst);
        let h = va.check_sync_health(Some(srv)).await;
        assert!(!h.ok && !h.storage_configured);
        port.no_storage.store(false, Ordering::SeqCst);

        port.sessions.lock().unwrap().clear();
        assert!(va.sync_now().await.unwrap_err().to_lowercase().contains("expired"));

        va.sign_in("alice_vault", "StrongPass!2026", false, true, Some("custom"), Some(srv)).await.unwrap();
        assert_eq!(va.change_password("StrongPass!2026", "NewStrongPass!2027").await.unwrap().sync_state, "synced");

        port.offline.store(true, Ordering::SeqCst);
        assert_eq!(va.sync_now().await.unwrap().status.sync_state, "offline");
        port.offline.store(false, Ordering::SeqCst);

        let out = va.sign_out().await.unwrap();
        assert!(!out.status.signed_in && out.state.favorites.len() == 1);

        va.sign_in("alice_vault", "NewStrongPass!2027", false, true, Some("custom"), Some(srv)).await.unwrap();
        assert!(!va.delete_account("NewStrongPass!2027").await.unwrap().status.signed_in);
        let _ = std::fs::remove_dir_all(&dir_a); let _ = std::fs::remove_dir_all(&dir_b);
    }

    #[tokio::test]
    async fn phase3_cloud_register_guard_guest_scalar_eq_and_delete_401_reauth() {
        let (port, dir, dir2, srv) = (Arc::new(MemoryVaultSync::new()), tmp_dir("p3-guards"), tmp_dir("p3-del401"), "https://sync.cadence.test");
        let mut g = PersistedState::default();
        g.appearance.custom_themes.push(CustomThemePreset { id: "ct-1".into(), name: "Neon".into(), polarity: "dark".into(), accent: "#ff00aa".into(), base: "#0a0a0f".into(), secondary: "#00ffee".into(), default_shader: "liquid-glass".into() });
        assert_eq!(PortableProfileV1::from_guest_merge(&g, 5_000).section_timestamps.appearance, 0);

        let v = SessionVault::open_at(dir.clone(), port.clone());
        assert!(v.register("bob_local", "StrongPass!2026", false, true, Some("local"), None).await.unwrap().status.signed_in);
        v.sign_out().await.unwrap();
        assert!(v.register("bob_local", "StrongPass!2026", false, true, Some("custom"), Some(srv)).await.unwrap_err().contains("already exists locally"));

        let v2 = SessionVault::open_at(dir2.clone(), port.clone());
        v2.register("del_user", "StrongPass!2026", false, true, Some("custom"), Some(srv)).await.unwrap();
        port.sessions.lock().unwrap().clear();
        assert!(!v2.delete_account("StrongPass!2026").await.unwrap().status.signed_in);
        let _ = std::fs::remove_dir_all(&dir); let _ = std::fs::remove_dir_all(&dir2);
    }
}
