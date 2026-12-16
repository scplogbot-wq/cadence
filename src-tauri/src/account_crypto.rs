use aes_gcm::{aead::{Aead, Payload}, Aes256Gcm, KeyInit, Nonce};
use argon2::{Algorithm, Argon2, Params, Version};
use base64::{engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD}, Engine as _};
use hkdf::Hkdf;
use rand_core::{OsRng, RngCore};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
#[cfg(not(all(target_os = "windows", feature = "win-dpapi")))]
use std::fs::OpenOptions;
#[cfg(not(all(target_os = "windows", feature = "win-dpapi")))]
use std::io::Write;
use std::path::Path;
#[cfg(not(all(target_os = "windows", feature = "win-dpapi")))]
use std::sync::{LazyLock, Mutex};
use zeroize::{Zeroize, Zeroizing};

#[cfg(not(all(target_os = "windows", feature = "win-dpapi")))]
use crate::store::atomic_replace_file;

#[cfg(not(all(target_os = "windows", feature = "win-dpapi")))]
static DEVICE_KEY_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

pub const DEFAULT_ARGON2_MEM_KIB: u32 = 49_152;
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
        Self { alg: "argon2id".into(), m: DEFAULT_ARGON2_MEM_KIB, t: DEFAULT_ARGON2_TIME, p: DEFAULT_ARGON2_LANES }
    }
}

pub struct DerivedKeys {
    pub vault_key: Zeroizing<[u8; 32]>,
    pub auth_secret: Zeroizing<[u8; 32]>,
}

pub fn normalize_username(raw: &str) -> Result<String, String> {
    let norm = raw.trim().to_ascii_lowercase();
    if !(3..=32).contains(&norm.len()) {
        return Err("Username must be 3–32 characters long.".into());
    }
    if !norm.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'.' | b'-')) {
        return Err("Username may only use letters, numbers, '.', '_' or '-'.".into());
    }
    Ok(norm)
}

pub fn validate_password(password: &str) -> Result<(), String> {
    let len = password.chars().count();
    if len < 8 { return Err("Password must be at least 8 characters.".into()); }
    if len > 128 { return Err("Password must be 128 characters or fewer.".into()); }
    Ok(())
}

pub fn validate_new_password(username_norm: &str, password: &str) -> Result<(), String> {
    let len = password.chars().count();
    if len > 128 { return Err("Password must be 128 characters or fewer.".into()); }
    let trimmed = password.trim();
    if trimmed.is_empty() {
        return Err("Password cannot be whitespace only.".into());
    }
    if trimmed.chars().count() < 10 {
        return Err("Password must be at least 10 non-whitespace characters long.".into());
    }
    let lower = trimmed.to_ascii_lowercase();
    if !username_norm.is_empty() && lower == username_norm {
        return Err("Password cannot match your username.".into());
    }
    let mut chars = trimmed.chars();
    if let Some(first) = chars.next() {
        if chars.all(|c| c.eq_ignore_ascii_case(&first)) {
            return Err("Password cannot be a single repeated character.".into());
        }
    }
    const WEAK: &[&str] = &[
        "1234567890", "0123456789", "password123", "password1234", "qwertyuiop", "abcdefghij", "cadence1234",
    ];
    if WEAK.contains(&lower.as_str()) {
        return Err("Choose a stronger password (avoid common sequences).".into());
    }
    Ok(())
}

pub fn b64url_encode(bytes: &[u8]) -> String { URL_SAFE_NO_PAD.encode(bytes) }

pub fn b64url_decode(raw: &str) -> Result<Vec<u8>, String> {
    let t = raw.trim();
    URL_SAFE_NO_PAD.decode(t).or_else(|_| STANDARD.decode(t)).map_err(|_| "Invalid base64 encoding".into())
}

pub fn bytes_to_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0xf) as usize] as char);
    }
    out
}

pub fn sha256_hex(bytes: &[u8]) -> String { bytes_to_hex(&Sha256::digest(bytes)) }

pub fn random_hex_128() -> String {
    let mut buf = [0u8; 16];
    OsRng.fill_bytes(&mut buf);
    bytes_to_hex(&buf)
}

pub fn random_salt_16() -> [u8; 16] {
    let mut buf = [0u8; 16];
    OsRng.fill_bytes(&mut buf);
    buf
}

pub fn derive_keys(username_norm: &str, password: &str, salt: &[u8; 16], params: &KdfParams) -> Result<DerivedKeys, String> {
    if params.alg != "argon2id" {
        return Err(format!("Unsupported KDF algorithm: {}", params.alg));
    }
    if !(16_384..=262_144).contains(&params.m) || !(1..=10).contains(&params.t) || !(1..=4).contains(&params.p) {
        return Err("Invalid Argon2id parameters".into());
    }
    let mut hasher = Sha256::new();
    hasher.update(salt);
    hasher.update(b":cadence-v1:");
    hasher.update(username_norm.as_bytes());
    let domain_salt = hasher.finalize();

    let argon_params = Params::new(params.m, params.t, params.p, Some(32))
        .map_err(|e| format!("Argon2 parameter error: {e}"))?;
    let mut master_key = Zeroizing::new([0u8; 32]);
    Argon2::new(Algorithm::Argon2id, Version::V0x13, argon_params)
        .hash_password_into(password.as_bytes(), &domain_salt, &mut *master_key)
        .map_err(|e| format!("Key derivation failed: {e}"))?;

    let hk = Hkdf::<Sha256>::from_prk(&*master_key).map_err(|_| "HKDF expansion failed".to_string())?;
    let (mut vault_key, mut auth_secret) = (Zeroizing::new([0u8; 32]), Zeroizing::new([0u8; 32]));
    hk.expand(b"cadence-vault-aes256gcm-v1", &mut *vault_key).map_err(|_| "Vault key derivation failed".to_string())?;
    hk.expand(b"cadence-auth-verifier-v1", &mut *auth_secret).map_err(|_| "Auth secret derivation failed".to_string())?;
    Ok(DerivedKeys { vault_key, auth_secret })
}

fn vault_aad(username_norm: &str, revision: u64) -> String {
    format!("cadence-vault-v1:{username_norm}:{revision}")
}

pub fn seal_vault_bytes(vault_key: &[u8; 32], username_norm: &str, revision: u64, plaintext: &[u8]) -> Result<(String, String), String> {
    let cipher = Aes256Gcm::new_from_slice(vault_key).map_err(|_| "Vault cipher init failed".to_string())?;
    let mut nonce_bytes = [0u8; 12];
    OsRng.fill_bytes(&mut nonce_bytes);
    let aad = vault_aad(username_norm, revision);
    let ct = cipher.encrypt(Nonce::from_slice(&nonce_bytes), Payload { msg: plaintext, aad: aad.as_bytes() })
        .map_err(|_| "Vault encryption failed".to_string())?;
    Ok((b64url_encode(&nonce_bytes), b64url_encode(&ct)))
}

pub fn open_vault_bytes(vault_key: &[u8; 32], username_norm: &str, revision: u64, nonce_b64: &str, ciphertext_b64: &str) -> Result<Vec<u8>, String> {
    let nonce_vec = b64url_decode(nonce_b64)?;
    if nonce_vec.len() != 12 { return Err("Invalid vault nonce".into()); }
    let ct_vec = b64url_decode(ciphertext_b64)?;
    let cipher = Aes256Gcm::new_from_slice(vault_key).map_err(|_| "Vault cipher init failed".to_string())?;
    let aad = vault_aad(username_norm, revision);
    cipher.decrypt(Nonce::from_slice(&nonce_vec), Payload { msg: &ct_vec, aad: aad.as_bytes() })
        .map_err(|_| "Unable to decrypt account vault (wrong password or corrupted data)".into())
}

#[cfg(all(target_os = "windows", feature = "win-dpapi"))]
fn dpapi_op(input: &[u8], protect: bool) -> Result<Vec<u8>, String> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };
    let cb_data = u32::try_from(input.len()).map_err(|_| "Secret exceeds DPAPI size limit".to_string())?;
    let in_blob = CRYPT_INTEGER_BLOB { cbData: cb_data, pbData: input.as_ptr() as *mut u8 };
    let entropy = CRYPT_INTEGER_BLOB { cbData: DPAPI_ENTROPY.len() as u32, pbData: DPAPI_ENTROPY.as_ptr() as *mut u8 };
    let mut out_blob = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
    let ok = unsafe {
        if protect {
            CryptProtectData(&in_blob, std::ptr::null(), &entropy, std::ptr::null(), std::ptr::null(), CRYPTPROTECT_UI_FORBIDDEN, &mut out_blob)
        } else {
            CryptUnprotectData(&in_blob, std::ptr::null_mut(), &entropy, std::ptr::null(), std::ptr::null(), CRYPTPROTECT_UI_FORBIDDEN, &mut out_blob)
        }
    };
    if ok == 0 || out_blob.pbData.is_null() {
        return Err(if protect {
            format!("Windows DPAPI seal failed: {}", std::io::Error::last_os_error())
        } else {
            "Windows DPAPI unseal failed".into()
        });
    }
    let slice = unsafe { std::slice::from_raw_parts_mut(out_blob.pbData, out_blob.cbData as usize) };
    let out = if protect {
        let mut v = Vec::with_capacity(DPAPI_MAGIC.len() + slice.len());
        v.extend_from_slice(DPAPI_MAGIC);
        v.extend_from_slice(slice);
        v
    } else {
        let v = slice.to_vec();
        slice.zeroize();
        v
    };
    unsafe { LocalFree(out_blob.pbData as _); }
    Ok(out)
}

fn load_device_key_readonly(data_dir: &Path) -> Result<Zeroizing<[u8; 32]>, String> {
    let key_path = data_dir.join(DEVICE_KEY_FILE);
    let raw = fs::read(&key_path).map_err(|_| "Device key missing".to_string())?;
    if raw.len() != 32 { return Err("Corrupt device key".into()); }
    let mut key = Zeroizing::new([0u8; 32]);
    key.copy_from_slice(&raw);
    Ok(key)
}

#[cfg(not(all(target_os = "windows", feature = "win-dpapi")))]
fn load_or_create_device_key(data_dir: &Path) -> Result<Zeroizing<[u8; 32]>, String> {
    if let Ok(k) = load_device_key_readonly(data_dir) { return Ok(k); }
    let _guard = DEVICE_KEY_LOCK.lock().map_err(|_| "Device key lock poisoned".to_string())?;
    if let Ok(k) = load_device_key_readonly(data_dir) { return Ok(k); }
    let key_path = data_dir.join(DEVICE_KEY_FILE);
    fs::create_dir_all(data_dir).map_err(|e| format!("Failed creating data dir: {e}"))?;
    let mut key = Zeroizing::new([0u8; 32]);
    OsRng.fill_bytes(&mut *key);
    let tmp_path = data_dir.join(".cadence_dk.tmp");
    {
        let mut opts = OpenOptions::new();
        opts.create(true).write(true).truncate(true);
        #[cfg(unix)]
        { use std::os::unix::fs::OpenOptionsExt; opts.mode(0o600); }
        let mut f = opts.open(&tmp_path).map_err(|e| format!("Failed creating device key: {e}"))?;
        f.write_all(&*key).map_err(|e| format!("Failed writing device key: {e}"))?;
        let _ = f.sync_all();
    }
    atomic_replace_file(&tmp_path, &key_path)?;
    Ok(key)
}

#[cfg(not(all(target_os = "windows", feature = "win-dpapi")))]
fn dkey_seal(data_dir: &Path, plaintext: &[u8]) -> Result<Vec<u8>, String> {
    let key = load_or_create_device_key(data_dir)?;
    let cipher = Aes256Gcm::new_from_slice(&*key).map_err(|_| "Device cipher init failed".to_string())?;
    let mut nonce = [0u8; 12];
    OsRng.fill_bytes(&mut nonce);
    let ct = cipher.encrypt(Nonce::from_slice(&nonce), Payload { msg: plaintext, aad: DEVICE_AAD })
        .map_err(|_| "Device seal failed".to_string())?;
    let mut out = Vec::with_capacity(DKEY_MAGIC.len() + 12 + ct.len());
    out.extend_from_slice(DKEY_MAGIC);
    out.extend_from_slice(&nonce);
    out.extend_from_slice(&ct);
    Ok(out)
}

fn dkey_open(data_dir: &Path, payload: &[u8]) -> Result<Vec<u8>, String> {
    if payload.len() < 28 { return Err("Corrupt device-sealed payload".into()); }
    let key = load_device_key_readonly(data_dir)?;
    let cipher = Aes256Gcm::new_from_slice(&*key).map_err(|_| "Device cipher init failed".to_string())?;
    let (nonce, ct) = payload.split_at(12);
    cipher.decrypt(Nonce::from_slice(nonce), Payload { msg: ct, aad: DEVICE_AAD })
        .map_err(|_| "Device unseal failed".to_string())
}

pub fn seal_device_secret(data_dir: &Path, plaintext: &[u8]) -> Result<Vec<u8>, String> {
    #[cfg(all(target_os = "windows", feature = "win-dpapi"))]
    { let _ = data_dir; dpapi_op(plaintext, true) }
    #[cfg(not(all(target_os = "windows", feature = "win-dpapi")))]
    { dkey_seal(data_dir, plaintext) }
}

pub fn open_device_secret(data_dir: &Path, blob: &[u8]) -> Result<Vec<u8>, String> {
    if blob.len() < 7 { return Err("Truncated sealed secret".into()); }
    let (magic, rest) = blob.split_at(7);
    if magic == DPAPI_MAGIC {
        #[cfg(all(target_os = "windows", feature = "win-dpapi"))]
        return dpapi_op(rest, false);
        #[cfg(not(all(target_os = "windows", feature = "win-dpapi")))]
        { let _ = rest; return Err("Windows DPAPI blob cannot be opened on this OS".into()); }
    }
    if magic == DKEY_MAGIC { return dkey_open(data_dir, rest); }
    Err("Unknown sealed secret format".into())
}

fn looks_like_sealed_secret_field(raw: &str) -> bool {
    let Some(encoded) = raw.strip_prefix(SECRET_FIELD_PREFIX) else {
        return false;
    };
    let Ok(blob) = b64url_decode(encoded) else {
        return false;
    };
    blob.len() >= 14 && (blob.starts_with(DPAPI_MAGIC) || blob.starts_with(DKEY_MAGIC))
}

pub fn try_encrypt_secret_field(data_dir: &Path, plain: &str) -> Result<String, String> {
    let trimmed = plain.trim();
    if trimmed.is_empty() { return Ok(String::new()); }
    // Only treat as already encrypted when it carries a valid sealed DPAPI1/DKEY1 envelope.
    if looks_like_sealed_secret_field(plain) {
        return Ok(trimmed.to_string());
    }
    let sealed = seal_device_secret(data_dir, plain.as_bytes())?;
    Ok(format!("{SECRET_FIELD_PREFIX}{}", b64url_encode(&sealed)))
}

pub fn encrypt_secret_field(data_dir: &Path, plain: &str) -> String {
    try_encrypt_secret_field(data_dir, plain).unwrap_or_else(|e| {
        eprintln!("[cadence] secret field encryption failed: {e}");
        String::new()
    })
}

pub fn try_decrypt_secret_field(data_dir: &Path, stored: &str) -> Result<String, String> {
    let Some(encoded) = stored.strip_prefix(SECRET_FIELD_PREFIX) else {
        return Ok(stored.to_string());
    };
    let blob = b64url_decode(encoded)?;
    let bytes = open_device_secret(data_dir, &blob)?;
    String::from_utf8(bytes).map_err(|_| "Decrypted secret is not valid UTF-8".into())
}

pub fn decrypt_secret_field(data_dir: &Path, stored: &str) -> String {
    try_decrypt_secret_field(data_dir, stored).unwrap_or_default()
}
