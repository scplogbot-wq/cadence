use aes_gcm::{
    aead::{Aead, Payload},
    Aes256Gcm, KeyInit, Nonce,
};
use argon2::{Algorithm, Argon2, Params, Version};
use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine as _,
};
use hkdf::Hkdf;
use rand_core::{OsRng, RngCore};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;
use std::sync::{LazyLock, Mutex};
use zeroize::{Zeroize, Zeroizing};

use crate::store::atomic_replace_file;

static DEVICE_KEY_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

pub const DEFAULT_ARGON2_MEM_KIB: u32 = 49_152; // 48 MiB (OWASP minimum >=46 MiB @ t=3, p=1)
pub const DEFAULT_ARGON2_TIME: u32 = 3;
pub const DEFAULT_ARGON2_LANES: u32 = 1;
pub const SECRET_FIELD_PREFIX: &str = "enc:v1:";

const DPAPI_MAGIC: &[u8; 7] = b"DPAPI1\0";
const DKEY_MAGIC: &[u8; 7] = b"DKEY1\0\0";
const DEVICE_KEY_FILE: &str = ".cadence_dk";
const DEVICE_AAD: &[u8] = b"cadence-device-secret-v1";
#[cfg(all(target_os = "windows", feature = "win-dpapi"))]
const DPAPI_ENTROPY: &[u8] = b"Cadence.Vault.DPAPI.v1";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct KdfParams {
    pub alg: String,
    pub m: u32,
    pub t: u32,
    pub p: u32,
}

impl Default for KdfParams {
    fn default() -> Self {
        Self {
            alg: "argon2id".into(),
            m: DEFAULT_ARGON2_MEM_KIB,
            t: DEFAULT_ARGON2_TIME,
            p: DEFAULT_ARGON2_LANES,
        }
    }
}

pub struct DerivedKeys {
    pub vault_key: Zeroizing<[u8; 32]>,
    pub auth_secret: Zeroizing<[u8; 32]>,
}

pub fn normalize_username(raw: &str) -> Result<String, String> {
    let norm = raw.trim().to_ascii_lowercase();
    if norm.len() < 3 || norm.len() > 32 {
        return Err("Username must be 3–32 characters long.".into());
    }
    if !norm
        .bytes()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'.' | b'-'))
    {
        return Err("Username may only use letters, numbers, '.', '_' or '-'.".into());
    }
    Ok(norm)
}

pub fn validate_password(password: &str) -> Result<(), String> {
    let len = password.chars().count();
    if len < 8 {
        return Err("Password must be at least 8 characters.".into());
    }
    if len > 128 {
        return Err("Password must be 128 characters or fewer.".into());
    }
    Ok(())
}

pub fn validate_new_password(username_norm: &str, password: &str) -> Result<(), String> {
    let len = password.chars().count();
    if len < 10 {
        return Err("Password must be at least 10 characters long.".into());
    }
    if len > 128 {
        return Err("Password must be 128 characters or fewer.".into());
    }
    let lower = password.trim().to_ascii_lowercase();
    if !username_norm.is_empty() && lower == username_norm {
        return Err("Password cannot match your username.".into());
    }
    let mut chars = password.chars();
    if let Some(first) = chars.next() {
        if chars.all(|c| c == first) {
            return Err("Password cannot be a single repeated character.".into());
        }
    }
    const WEAK_PASSWORDS: &[&str] = &[
        "1234567890",
        "0123456789",
        "password123",
        "password1234",
        "qwertyuiop",
        "abcdefghij",
        "cadence1234",
    ];
    if WEAK_PASSWORDS.contains(&lower.as_str()) {
        return Err("Choose a stronger password (avoid common sequences).".into());
    }
    Ok(())
}

pub fn b64url_encode(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

pub fn b64url_decode(raw: &str) -> Result<Vec<u8>, String> {
    let trimmed = raw.trim();
    URL_SAFE_NO_PAD
        .decode(trimmed)
        .or_else(|_| STANDARD.decode(trimmed))
        .map_err(|_| "Invalid base64 encoding".to_string())
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

pub fn random_salt_16() -> [u8; 16] {
    let mut buf = [0u8; 16];
    OsRng.fill_bytes(&mut buf);
    buf
}

pub fn derive_keys(
    username_norm: &str,
    password: &str,
    salt: &[u8; 16],
    params: &KdfParams,
) -> Result<DerivedKeys, String> {
    if params.alg != "argon2id" {
        return Err(format!("Unsupported KDF algorithm: {}", params.alg));
    }
    if !(16_384..=262_144).contains(&params.m)
        || !(1..=10).contains(&params.t)
        || !(1..=4).contains(&params.p)
    {
        return Err("Invalid Argon2id parameters".into());
    }

    // Bind KDF salt cryptographically to canonical username so salts never transfer across accounts
    let mut hasher = Sha256::new();
    hasher.update(salt);
    hasher.update(b":cadence-v1:");
    hasher.update(username_norm.as_bytes());
    let domain_salt = hasher.finalize();

    let argon_params = Params::new(params.m, params.t, params.p, Some(32))
        .map_err(|e| format!("Argon2 parameter error: {e}"))?;
    let argon2 = Argon2::new(Algorithm::Argon2id, Version::V0x13, argon_params);

    let mut master_key = Zeroizing::new([0u8; 32]);
    argon2
        .hash_password_into(password.as_bytes(), &domain_salt, &mut *master_key)
        .map_err(|e| format!("Key derivation failed: {e}"))?;

    let hk = Hkdf::<Sha256>::from_prk(&*master_key)
        .map_err(|_| "HKDF expansion failed".to_string())?;
    let mut vault_key = Zeroizing::new([0u8; 32]);
    let mut auth_secret = Zeroizing::new([0u8; 32]);
    hk.expand(b"cadence-vault-aes256gcm-v1", &mut *vault_key)
        .map_err(|_| "Vault key derivation failed".to_string())?;
    hk.expand(b"cadence-auth-verifier-v1", &mut *auth_secret)
        .map_err(|_| "Auth secret derivation failed".to_string())?;

    Ok(DerivedKeys {
        vault_key,
        auth_secret,
    })
}

fn vault_aad(username_norm: &str, revision: u64) -> String {
    format!("cadence-vault-v1:{username_norm}:{revision}")
}

pub fn seal_vault_bytes(
    vault_key: &[u8; 32],
    username_norm: &str,
    revision: u64,
    plaintext: &[u8],
) -> Result<(String, String), String> {
    let cipher = Aes256Gcm::new_from_slice(vault_key)
        .map_err(|_| "Vault cipher init failed".to_string())?;
    let mut nonce_bytes = [0u8; 12];
    OsRng.fill_bytes(&mut nonce_bytes);
    let nonce = Nonce::from_slice(&nonce_bytes);
    let aad = vault_aad(username_norm, revision);
    let ct = cipher
        .encrypt(
            nonce,
            Payload {
                msg: plaintext,
                aad: aad.as_bytes(),
            },
        )
        .map_err(|_| "Vault encryption failed".to_string())?;
    Ok((b64url_encode(&nonce_bytes), b64url_encode(&ct)))
}

pub fn open_vault_bytes(
    vault_key: &[u8; 32],
    username_norm: &str,
    revision: u64,
    nonce_b64: &str,
    ciphertext_b64: &str,
) -> Result<Vec<u8>, String> {
    let nonce_vec = b64url_decode(nonce_b64)?;
    if nonce_vec.len() != 12 {
        return Err("Invalid vault nonce".into());
    }
    let ct_vec = b64url_decode(ciphertext_b64)?;
    let cipher = Aes256Gcm::new_from_slice(vault_key)
        .map_err(|_| "Vault cipher init failed".to_string())?;
    let nonce = Nonce::from_slice(&nonce_vec);
    let aad = vault_aad(username_norm, revision);
    cipher
        .decrypt(
            nonce,
            Payload {
                msg: &ct_vec,
                aad: aad.as_bytes(),
            },
        )
        .map_err(|_| "Unable to decrypt account vault (wrong password or corrupted data)".into())
}

#[cfg(all(target_os = "windows", feature = "win-dpapi"))]
fn dpapi_protect(plaintext: &[u8]) -> Result<Vec<u8>, String> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    let in_blob = CRYPT_INTEGER_BLOB {
        cbData: plaintext.len() as u32,
        pbData: plaintext.as_ptr() as *mut u8,
    };
    let entropy = CRYPT_INTEGER_BLOB {
        cbData: DPAPI_ENTROPY.len() as u32,
        pbData: DPAPI_ENTROPY.as_ptr() as *mut u8,
    };
    let mut out_blob = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };

    let ok = unsafe {
        CryptProtectData(
            &in_blob,
            std::ptr::null(),
            &entropy,
            std::ptr::null(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out_blob,
        )
    };
    if ok == 0 || out_blob.pbData.is_null() {
        return Err(format!(
            "Windows DPAPI seal failed: {}",
            std::io::Error::last_os_error()
        ));
    }
    let slice = unsafe { std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize) };
    let mut out = Vec::with_capacity(DPAPI_MAGIC.len() + slice.len());
    out.extend_from_slice(DPAPI_MAGIC);
    out.extend_from_slice(slice);
    unsafe {
        LocalFree(out_blob.pbData as _);
    }
    Ok(out)
}

#[cfg(all(target_os = "windows", feature = "win-dpapi"))]
fn dpapi_unprotect(payload: &[u8]) -> Result<Vec<u8>, String> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    let in_blob = CRYPT_INTEGER_BLOB {
        cbData: payload.len() as u32,
        pbData: payload.as_ptr() as *mut u8,
    };
    let entropy = CRYPT_INTEGER_BLOB {
        cbData: DPAPI_ENTROPY.len() as u32,
        pbData: DPAPI_ENTROPY.as_ptr() as *mut u8,
    };
    let mut out_blob = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };

    let ok = unsafe {
        CryptUnprotectData(
            &in_blob,
            std::ptr::null_mut(),
            &entropy,
            std::ptr::null(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out_blob,
        )
    };
    if ok == 0 || out_blob.pbData.is_null() {
        return Err("Windows DPAPI unseal failed".into());
    }
    let slice = unsafe { std::slice::from_raw_parts_mut(out_blob.pbData, out_blob.cbData as usize) };
    let out = slice.to_vec();
    slice.zeroize();
    unsafe {
        LocalFree(out_blob.pbData as _);
    }
    Ok(out)
}

fn load_or_create_device_key(data_dir: &Path) -> Result<Zeroizing<[u8; 32]>, String> {
    let key_path = data_dir.join(DEVICE_KEY_FILE);
    if let Ok(raw) = fs::read(&key_path) {
        if raw.len() == 32 {
            let mut key = Zeroizing::new([0u8; 32]);
            key.copy_from_slice(&raw);
            return Ok(key);
        }
    }
    let _guard = DEVICE_KEY_LOCK
        .lock()
        .map_err(|_| "Device key lock poisoned".to_string())?;
    if let Ok(raw) = fs::read(&key_path) {
        if raw.len() == 32 {
            let mut key = Zeroizing::new([0u8; 32]);
            key.copy_from_slice(&raw);
            return Ok(key);
        }
    }
    fs::create_dir_all(data_dir).map_err(|e| format!("Failed creating data dir: {e}"))?;
    let mut key = Zeroizing::new([0u8; 32]);
    OsRng.fill_bytes(&mut *key);

    let tmp_path = data_dir.join(".cadence_dk.tmp");
    {
        let mut opts = OpenOptions::new();
        opts.create(true).write(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts
            .open(&tmp_path)
            .map_err(|e| format!("Failed creating device key: {e}"))?;
        file.write_all(&*key)
            .map_err(|e| format!("Failed writing device key: {e}"))?;
        let _ = file.sync_all();
    }
    atomic_replace_file(&tmp_path, &key_path)?;
    Ok(key)
}

#[cfg(not(all(target_os = "windows", feature = "win-dpapi")))]
fn dkey_seal(data_dir: &Path, plaintext: &[u8]) -> Result<Vec<u8>, String> {
    let key = load_or_create_device_key(data_dir)?;
    let cipher = Aes256Gcm::new_from_slice(&*key)
        .map_err(|_| "Device cipher init failed".to_string())?;
    let mut nonce_bytes = [0u8; 12];
    OsRng.fill_bytes(&mut nonce_bytes);
    let ct = cipher
        .encrypt(
            Nonce::from_slice(&nonce_bytes),
            Payload {
                msg: plaintext,
                aad: DEVICE_AAD,
            },
        )
        .map_err(|_| "Device seal failed".to_string())?;
    let mut out = Vec::with_capacity(DKEY_MAGIC.len() + 12 + ct.len());
    out.extend_from_slice(DKEY_MAGIC);
    out.extend_from_slice(&nonce_bytes);
    out.extend_from_slice(&ct);
    Ok(out)
}

fn dkey_open(data_dir: &Path, payload: &[u8]) -> Result<Vec<u8>, String> {
    if payload.len() < 12 + 16 {
        return Err("Corrupt device-sealed payload".into());
    }
    let key = load_or_create_device_key(data_dir)?;
    let cipher = Aes256Gcm::new_from_slice(&*key)
        .map_err(|_| "Device cipher init failed".to_string())?;
    let (nonce_bytes, ct) = payload.split_at(12);
    cipher
        .decrypt(
            Nonce::from_slice(nonce_bytes),
            Payload {
                msg: ct,
                aad: DEVICE_AAD,
            },
        )
        .map_err(|_| "Device unseal failed".to_string())
}

pub fn seal_device_secret(data_dir: &Path, plaintext: &[u8]) -> Result<Vec<u8>, String> {
    #[cfg(all(target_os = "windows", feature = "win-dpapi"))]
    {
        let _ = data_dir;
        dpapi_protect(plaintext)
    }
    #[cfg(not(all(target_os = "windows", feature = "win-dpapi")))]
    {
        dkey_seal(data_dir, plaintext)
    }
}

pub fn open_device_secret(data_dir: &Path, blob: &[u8]) -> Result<Vec<u8>, String> {
    if blob.len() < 7 {
        return Err("Truncated sealed secret".into());
    }
    let (magic, rest) = blob.split_at(7);
    if magic == DPAPI_MAGIC {
        #[cfg(all(target_os = "windows", feature = "win-dpapi"))]
        {
            return dpapi_unprotect(rest);
        }
        #[cfg(not(all(target_os = "windows", feature = "win-dpapi")))]
        {
            let _ = rest;
            return Err("Windows DPAPI blob cannot be opened on this OS".into());
        }
    }
    if magic == DKEY_MAGIC {
        return dkey_open(data_dir, rest);
    }
    Err("Unknown sealed secret format".into())
}

pub fn try_encrypt_secret_field(data_dir: &Path, plain: &str) -> Result<String, String> {
    let trimmed = plain.trim();
    if trimmed.is_empty() || trimmed.starts_with(SECRET_FIELD_PREFIX) {
        return Ok(plain.to_string());
    }
    let sealed = seal_device_secret(data_dir, plain.as_bytes())?;
    Ok(format!("{SECRET_FIELD_PREFIX}{}", b64url_encode(&sealed)))
}

pub fn encrypt_secret_field(data_dir: &Path, plain: &str) -> String {
    try_encrypt_secret_field(data_dir, plain).unwrap_or_default()
}

pub fn decrypt_secret_field(data_dir: &Path, stored: &str) -> String {
    let Some(encoded) = stored.strip_prefix(SECRET_FIELD_PREFIX) else {
        return stored.to_string();
    };
    let Ok(blob) = b64url_decode(encoded) else {
        return String::new();
    };
    match open_device_secret(data_dir, &blob) {
        Ok(bytes) => String::from_utf8(bytes).unwrap_or_default(),
        Err(_) => String::new(),
    }
}
