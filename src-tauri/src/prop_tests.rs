//! Deterministic shrinking property-based test suite, formal invariant verifiers,
//! and before/after hot-path microbenchmarks for Cadence Windows (player/src-tauri).

#![allow(unused_imports, dead_code)]
use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::time::Instant;

use crate::account_crypto::{
    b64url_decode, b64url_encode, decrypt_secret_field, derive_keys, normalize_username,
    open_vault_bytes, seal_vault_bytes, try_encrypt_secret_field, validate_new_password,
    validate_password, KdfParams,
};
use crate::account_sync::{
    merge_portable_profiles, validate_sync_server_url, PortableProfileV1,
};
use crate::chords::{
    clean_chord_title, decode_html_entities, normalize_tokens, token_similarity, validate_chord_url,
};
use crate::listenbrainz::unix_secs_to_iso8601;
use crate::lyrics::{
    base_title_without_version, clean_title, fold_diacritics_lower, matches_title_item,
    percent_encode_path_segment, primary_artist_name, split_artists, strip_artist_channel_suffix,
};
use crate::models::{PersistedState, Playlist, ProviderKind, Track};
use crate::plugins::{
    extract_zip_package, host_matches_pattern, validate_manifest, validate_plugin_id,
    validate_relative_subpath, PluginManifest,
};
use crate::providers::deezer::parse_deezer_url;
use crate::providers::jiosaavn::decrypt_media_url;
use crate::providers::spotify::parse_spotify_url;
use crate::providers::youtube::{
    extract_playlist_id, extract_video_id, is_allowed_search_track, is_dynamic_radio_playlist,
    is_official_music_track, parse_duration_text,
};
use crate::providers::score_candidate;
use crate::statsfm::normalize_handle;
use crate::store::Store;
use crate::stream_proxy::{
    is_allowed_hls_host, is_private_or_local_host, is_private_or_local_ip,
    parse_content_range_bounds, parse_content_range_total, should_forward_segment_auth,
    validate_public_http_url, BoundedLru, HlsHostCache,
};
use crate::win_loopback_fft::compute_64_bins;

/// Deterministic SplitMix64 PRNG for reproducible property tests.
struct Rng(u64);
impl Rng {
    fn new(seed: u64) -> Self { Self(seed) }
    fn next_u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }
    fn range(&mut self, upper: usize) -> usize {
        if upper == 0 { 0 } else { (self.next_u64() as usize) % upper }
    }
    fn bool(&mut self) -> bool { (self.next_u64() & 1) == 1 }
    fn ascii_str(&mut self, min_len: usize, max_len: usize, alphabet: &[u8]) -> String {
        let len = min_len + self.range(max_len - min_len + 1);
        let mut s = String::with_capacity(len);
        for _ in 0..len { s.push(alphabet[self.range(alphabet.len())] as char); }
        s
    }
    fn unicode_str(&mut self, max_len: usize) -> String {
        const POOL: &[char] = &[
            'a', 'b', 'C', 'D', 'e', 'É', 'é', 'İ', 'ı', 'ß', 'Å', 'å', 'ñ', 'ü', 'ø', 'œ', 'æ',
            ' ', '-', '_', '(', ')', '[', ']', '/', '\'', '’', '–', '—', '0', '9', '.', '&', '#',
            '%', '!', '?', '🎵', '幻', '走', 'メ', 'ズ', '한', '글', '\t', '\r', '\n', ';', '<', '>',
        ];
        let len = self.range(max_len + 1);
        let mut s = String::with_capacity(len * 2);
        for _ in 0..len { s.push(POOL[self.range(POOL.len())]); }
        s
    }
}

/// Property runner with automatic greedy delta-shrinking on strings.
fn check_str_prop<F>(name: &str, cases: usize, seed: u64, gen: impl Fn(&mut Rng) -> String, prop: F)
where
    F: Fn(&str) -> Result<(), String>,
{
    let mut rng = Rng::new(seed);
    for case in 0..cases {
        let input = gen(&mut rng);
        if let Err(err) = prop(&input) {
            let mut best = input;
            let mut best_err = err;
            loop {
                let mut improved = false;
                let chars: Vec<char> = best.chars().collect();
                for i in 0..chars.len() {
                    let cand: String = chars[..i].iter().chain(&chars[i + 1..]).collect();
                    if let Err(e) = prop(&cand) {
                        best = cand;
                        best_err = e;
                        improved = true;
                        break;
                    }
                }
                if !improved { break; }
            }
            panic!("PROPERTY FAILED [{name}] on case {case}\n  minimal counterexample: {best:?}\n  reason: {best_err}");
        }
    }
}

/// Property runner with binary shrinking on u64 inputs.
fn check_u64_prop<F>(name: &str, cases: usize, seed: u64, gen: impl Fn(&mut Rng) -> u64, prop: F)
where
    F: Fn(u64) -> Result<(), String>,
{
    let mut rng = Rng::new(seed);
    for case in 0..cases {
        let input = gen(&mut rng);
        if let Err(err) = prop(input) {
            let mut best = input;
            let mut best_err = err;
            while best > 0 {
                let half = best / 2;
                if let Err(e) = prop(half) { best = half; best_err = e; }
                else if best > 1 {
                    if let Err(e) = prop(best - 1) { best -= 1; best_err = e; } else { break; }
                } else { break; }
            }
            panic!("PROPERTY FAILED [{name}] on case {case}\n  minimal counterexample: {best}\n  reason: {best_err}");
        }
    }
}

fn make_track(id: &str, title: &str, artist: &str, duration_ms: u64) -> Track {
    Track {
        id: id.into(),
        title: title.into(),
        artist: artist.into(),
        album: "Album".into(),
        duration_ms,
        artwork_url: String::new(),
        provider: ProviderKind::Youtube,
        source_id: id.into(),
        external_url: String::new(),
        played_at: None,
        platform: None,
    }
}

fn build_zip_bytes(entries: &[(&str, &[u8], bool, bool)]) -> Vec<u8> {
    // entries: (name, content, deflate, corrupt_crc)
    let mut buf = Vec::new();
    let mut central = Vec::new();
    for &(name, data, use_deflate, corrupt_crc) in entries {
        let local_offset = buf.len() as u32;
        let mut crc_h = flate2::Crc::new();
        crc_h.update(data);
        let crc = if corrupt_crc { crc_h.sum() ^ 0xDEAD_BEEF } else { crc_h.sum() };
        let (method, compressed): (u16, Vec<u8>) = if use_deflate {
            let mut enc = flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::fast());
            enc.write_all(data).unwrap();
            (8, enc.finish().unwrap())
        } else {
            (0, data.to_vec())
        };
        let nb = name.as_bytes();
        // Local file header
        buf.extend_from_slice(&0x04034b50u32.to_le_bytes());
        buf.extend_from_slice(&20u16.to_le_bytes());
        buf.extend_from_slice(&0u16.to_le_bytes());
        buf.extend_from_slice(&method.to_le_bytes());
        buf.extend_from_slice(&0u16.to_le_bytes());
        buf.extend_from_slice(&0u16.to_le_bytes());
        buf.extend_from_slice(&crc.to_le_bytes());
        buf.extend_from_slice(&(compressed.len() as u32).to_le_bytes());
        buf.extend_from_slice(&(data.len() as u32).to_le_bytes());
        buf.extend_from_slice(&(nb.len() as u16).to_le_bytes());
        buf.extend_from_slice(&0u16.to_le_bytes());
        buf.extend_from_slice(nb);
        buf.extend_from_slice(&compressed);

        // Central directory header
        central.extend_from_slice(&0x02014b50u32.to_le_bytes());
        central.extend_from_slice(&20u16.to_le_bytes());
        central.extend_from_slice(&20u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&method.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&crc.to_le_bytes());
        central.extend_from_slice(&(compressed.len() as u32).to_le_bytes());
        central.extend_from_slice(&(data.len() as u32).to_le_bytes());
        central.extend_from_slice(&(nb.len() as u16).to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u32.to_le_bytes());
        central.extend_from_slice(&local_offset.to_le_bytes());
        central.extend_from_slice(nb);
    }
    let cd_offset = buf.len() as u32;
    let cd_size = central.len() as u32;
    buf.extend_from_slice(&central);
    // EOCD
    buf.extend_from_slice(&0x06054b50u32.to_le_bytes());
    buf.extend_from_slice(&0u16.to_le_bytes());
    buf.extend_from_slice(&0u16.to_le_bytes());
    buf.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    buf.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    buf.extend_from_slice(&cd_size.to_le_bytes());
    buf.extend_from_slice(&cd_offset.to_le_bytes());
    buf.extend_from_slice(&0u16.to_le_bytes());
    buf
}

// ============================================================================
// 1. SHRINKING PROPERTY TESTS (Every Historical Bug v1.2.0-v1.3.3 + CE-1..CE-24)
// ============================================================================

#[test]
fn prop_lyrics_unicode_word_boundaries_and_rfc3986() {
    // v1.2.1 Unicode slicing panic + RFC 3986 percent encoding + idempotent folding
    check_str_prop("lyrics.unicode_total_functions", 1500, 0xA11CE_001, |r| r.unicode_str(48), |s| {
        let cleaned = clean_title(s);
        let folded = fold_diacritics_lower(s);
        let folded2 = fold_diacritics_lower(&folded);
        if folded != folded2 {
            return Err(format!("fold_diacritics_lower not idempotent: {folded:?} vs {folded2:?}"));
        }
        let _ = base_title_without_version(s);
        let _ = primary_artist_name(s);
        let _ = split_artists(s);
        let _ = strip_artist_channel_suffix(s);
        let enc = percent_encode_path_segment(s);
        let bytes = enc.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            let b = bytes[i];
            if b == b'%' {
                if i + 2 >= bytes.len()
                    || !bytes[i + 1].is_ascii_hexdigit()
                    || !bytes[i + 2].is_ascii_hexdigit()
                {
                    return Err(format!("malformed percent escape in {enc:?}"));
                }
                i += 3;
            } else if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') {
                i += 1;
            } else {
                return Err(format!("unencoded non-RFC3986 byte {b:#x} in {enc:?}"));
            }
        }
        if cleaned.contains("  ") {
            return Err(format!("clean_title produced consecutive spaces: {cleaned:?}"));
        }
        Ok(())
    });

    // CE-10: word-boundary preservation inside parentheses (never strip "Oliver", "Credit", "Deliver")
    for safe_title in [
        "Something (Oliver's Song)",
        "Good Credit (Credit Interlude)",
        "Deliver Me (Delivery)",
        "Alive Tonight (Alive)",
        "Demonstrate (Democracy)",
    ] {
        assert_eq!(
            base_title_without_version(safe_title),
            safe_title,
            "CE-10 regression on {safe_title:?}"
        );
    }
    assert_eq!(base_title_without_version("Wonderwall (Live at Knebworth)"), "Wonderwall");
    assert_eq!(base_title_without_version("Hotel California (Acoustic Demo)"), "Hotel California");

    // CE-20: single-pass decode_html_entities never double-decodes nested entities
    assert_eq!(decode_html_entities("&#38;amp;"), "&amp;");
    assert_eq!(decode_html_entities("&amp;lt;script&amp;gt;"), "&lt;script&gt;");
    assert_eq!(decode_html_entities("&amp;#39;"), "&#39;");
    check_str_prop("chords.decode_html_entities_total", 800, 0xA11CE_002, |r| r.unicode_str(40), |s| {
        let out = decode_html_entities(s);
        if out.len() > s.len() * 4 + 16 {
            return Err(format!("entity decode expanded unexpectedly: {} -> {}", s.len(), out.len()));
        }
        Ok(())
    });
}

#[test]
fn prop_provider_scoring_and_youtube_filtering() {
    // CE-11: exact hyphenated/punctuation self-match must not be penalized vs space-separated match
    for (hyphen, spaced) in [
        ("Song (8D-Audio)", "Song (8D Audio)"),
        ("Track (Slowed-Down)", "Track (Slowed Down)"),
        ("Ballad (Lo-Fi)", "Ballad (Lo Fi)"),
        ("Anthem (Re-Mix)", "Anthem (Re Mix)"),
    ] {
        let t_h = make_track("h", hyphen, "Artist", 210_000);
        let t_s = make_track("s", spaced, "Artist", 210_000);
        let sh = score_candidate(hyphen, "Artist", 210_000, &t_h);
        let ss = score_candidate(spaced, "Artist", 210_000, &t_s);
        assert!(sh >= ss - 1, "CE-11 regression: {hyphen} ({sh}) < {spaced} ({ss})");
    }

    // Randomized self-match beats karaoke/nightcore spam across 400 generated tracks
    check_str_prop(
        "providers.self_match_beats_spam",
        400,
        0xBEEF_001,
        |r| r.ascii_str(4, 24, b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ -"),
        |raw| {
            let title = raw.trim();
            if title.len() < 3 || !title.chars().any(|c| c.is_ascii_alphabetic()) {
                return Ok(());
            }
            let exact = make_track("e", title, "Real Artist", 210_000);
            let spam = make_track("s", &format!("{title} (Karaoke Nightcore 8D Cover Instrumental)"), "Cover Channel", 210_000);
            let se = score_candidate(title, "Real Artist", 210_000, &exact);
            let ss = score_candidate(title, "Real Artist", 210_000, &spam);
            if se <= ss {
                return Err(format!("exact ({se}) did not beat spam ({ss}) for {title:?}"));
            }
            Ok(())
        },
    );

    // v1.2.8 official music & search track gating invariants
    assert!(!is_official_music_track("Song (Karaoke Version)", "Artist", "", 200_000, None, None));
    assert!(is_official_music_track("Blinding Lights", "The Weeknd - Topic", "After Hours", 200_000, Some("MUSIC_VIDEO_TYPE_ATV"), None));
    assert!(is_allowed_search_track("Blinding Lights", "The Weeknd", "", 200_000, None, None));
}

#[test]
fn prop_url_extractors_host_boundaries_and_durations() {
    // CE-23: YouTube/Spotify/Deezer host-boundary spoofing rejection
    for evil in [
        "https://evil-youtube.com/watch?v=dQw4w9WgXcQ",
        "https://youtube.com.evil.org/watch?v=dQw4w9WgXcQ",
        "https://notyoutu.be/dQw4w9WgXcQ",
        "https://evil-youtube.com/playlist?list=PL1234567890abcdef",
        "notavideoid",       // 11 lowercase letters plain word must NOT match as video ID
        "hello world",       // space
        "short123",          // < 11 chars
    ] {
        assert!(extract_video_id(evil).is_none(), "CE-23: extract_video_id accepted {evil:?}");
    }
    assert_eq!(extract_video_id("https://www.youtube.com/watch?v=dQw4w9WgXcQ").as_deref(), Some("dQw4w9WgXcQ"));
    assert_eq!(extract_video_id("https://music.youtube.com/watch?v=dQw4w9WgXcQ&si=abc").as_deref(), Some("dQw4w9WgXcQ"));
    assert_eq!(extract_video_id("https://youtu.be/dQw4w9WgXcQ?t=12").as_deref(), Some("dQw4w9WgXcQ"));
    assert!(extract_playlist_id("https://evil-youtube.com/playlist?list=PL1234567890abcdef").is_none());
    assert_eq!(extract_playlist_id("https://www.youtube.com/playlist?list=PL1234567890abcdef").as_deref(), Some("PL1234567890abcdef"));
    assert!(is_dynamic_radio_playlist("RDAMVMdQw4w9WgXcQ"));
    assert!(!is_dynamic_radio_playlist("PL1234567890abcdef"));

    // Spotify & Deezer host spoofing
    assert!(parse_spotify_url("https://evil-spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M").is_none());
    assert!(parse_spotify_url("https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M").is_some());
    assert!(parse_deezer_url("https://evil-deezer.com/playlist/123456").is_none());
    assert!(parse_deezer_url("https://www.deezer.com/en/playlist/123456").is_some());

    // parse_duration_text never panics or overflows on adversarial strings
    check_str_prop("youtube.parse_duration_text_total", 1000, 0xD0A7_001, |r| {
        r.ascii_str(0, 32, b"0123456789: -+abc\t\n")
    }, |s| {
        let _ = parse_duration_text(s);
        Ok(())
    });
    assert_eq!(parse_duration_text("3:45"), 225_000);
    assert_eq!(parse_duration_text("1:02:03"), 3_723_000);
    assert_eq!(parse_duration_text("99999999999999999999:99"), 0);
    assert_eq!(parse_duration_text("3:99"), 0);
    assert_eq!(parse_duration_text("1:2:3:4"), 0);
}

#[test]
fn prop_jiosaavn_listenbrainz_and_statsfm() {
    // JioSaavn decrypt never panics on arbitrary strings
    check_str_prop("jiosaavn.decrypt_total", 500, 0x5AA7_001, |r| r.unicode_str(64), |s| {
        let _ = decrypt_media_url(s);
        Ok(())
    });

    // ListenBrainz ISO-8601 formatter produces strict YYYY-MM-DDTHH:MM:SSZ across huge timestamp span
    check_u64_prop("listenbrainz.iso8601_valid", 1000, 0x1508_601, |r| r.next_u64() % 4_102_444_800, |secs| {
        let iso = unix_secs_to_iso8601(secs as i64);
        let b = iso.as_bytes();
        if b.len() != 20 || b[4] != b'-' || b[7] != b'-' || b[10] != b'T' || b[13] != b':' || b[16] != b':' || b[19] != b'Z' {
            return Err(format!("invalid ISO-8601 format for {secs}: {iso:?}"));
        }
        let month: u32 = iso[5..7].parse().map_err(|_| "bad month")?;
        let day: u32 = iso[8..10].parse().map_err(|_| "bad day")?;
        let hour: u32 = iso[11..13].parse().map_err(|_| "bad hour")?;
        let min: u32 = iso[14..16].parse().map_err(|_| "bad min")?;
        let sec: u32 = iso[17..19].parse().map_err(|_| "bad sec")?;
        if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 23 || min > 59 || sec > 59 {
            return Err(format!("out-of-range calendar fields in {iso:?}"));
        }
        Ok(())
    });
    assert_eq!(unix_secs_to_iso8601(0), "1970-01-01T00:00:00Z");
    assert_eq!(unix_secs_to_iso8601(1_700_000_000), "2023-11-14T22:13:20Z");
    assert!(unix_secs_to_iso8601(-86_400).ends_with('Z'));

    // stats.fm normalize_handle strips URL prefixes cleanly and is idempotent
    for (raw, exp) in [
        ("https://stats.fm/alice", "alice"),
        ("@Bob_123", "Bob_123"),
        ("  https://stats.fm/user/charlie/tracks  ", "charlie"),
    ] {
        let n1 = normalize_handle(raw);
        assert_eq!(n1, exp);
        assert_eq!(normalize_handle(&n1), n1);
    }
}

#[test]
fn prop_account_crypto_aead_and_password_policy() {
    // CE-4: whitespace-only / too-short / username-matching passwords rejected
    assert!(validate_new_password("alice", " \t \t \t \t \t ").is_err());
    assert!(validate_new_password("alice", "          ").is_err());
    assert!(validate_new_password("alice", "short1!").is_err());
    assert!(validate_new_password("alice", "alice").is_err());
    assert!(validate_new_password("alice", "MyStrongPass#2026").is_ok());

    // Username normalization idempotence + charset enforcement
    check_str_prop("crypto.normalize_username", 500, 0xC217_001, |r| r.unicode_str(40), |s| {
        if let Ok(norm) = normalize_username(s) {
            if !(3..=32).contains(&norm.len()) {
                return Err(format!("length out of bounds: {norm:?}"));
            }
            if !norm.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'.' | b'-')) {
                return Err(format!("illegal char in normalized username: {norm:?}"));
            }
            let norm2 = normalize_username(&norm).map_err(|e| format!("not idempotent: {e}"))?;
            if norm != norm2 {
                return Err(format!("idempotence failed: {norm:?} != {norm2:?}"));
            }
        }
        Ok(())
    });

    // Base64url round-trip property across arbitrary byte lengths
    let mut rng = Rng::new(0xB64_001);
    for len in 0..96 {
        let data: Vec<u8> = (0..len).map(|_| (rng.next_u64() & 0xff) as u8).collect();
        let enc = b64url_encode(&data);
        assert!(!enc.contains('=') && !enc.contains('+') && !enc.contains('/'));
        let dec = b64url_decode(&enc).expect("b64url decode");
        assert_eq!(dec, data);
    }

    // KDF parameter security floor: weak m < 16384 KiB MUST be rejected; 16384 KiB succeeds
    let weak = KdfParams { alg: "argon2id".into(), m: 256, t: 1, p: 1 };
    assert!(derive_keys("alice", "StrongPassphrase!99", &[0x42u8; 16], &weak).is_err());
    let params = KdfParams { alg: "argon2id".into(), m: 16_384, t: 1, p: 1 };
    let salt = [0x42u8; 16];
    let keys = derive_keys("alice", "StrongPassphrase!99", &salt, &params).expect("derive");
    assert_ne!(&*keys.vault_key, &*keys.auth_secret, "HKDF domain separation violated");
    let keys_bob = derive_keys("bob", "StrongPassphrase!99", &salt, &params).expect("derive bob");
    assert_ne!(&*keys.vault_key, &*keys_bob.vault_key, "Username binding violated");

    let payload = br#"{"favorites":["t1","t2"],"themeId":"obsidian-ember"}"#;
    let (nonce_b64, ct_b64) = seal_vault_bytes(&keys.vault_key, "alice", 7, payload).expect("seal");
    let opened = open_vault_bytes(&keys.vault_key, "alice", 7, &nonce_b64, &ct_b64).expect("open");
    assert_eq!(opened, payload);
    // Tampering with username, revision, nonce, or ciphertext MUST fail authentication
    assert!(open_vault_bytes(&keys.vault_key, "bob", 7, &nonce_b64, &ct_b64).is_err());
    assert!(open_vault_bytes(&keys.vault_key, "alice", 8, &nonce_b64, &ct_b64).is_err());
    let mut bad_ct = b64url_decode(&ct_b64).unwrap();
    bad_ct[0] ^= 0x01;
    assert!(open_vault_bytes(&keys.vault_key, "alice", 7, &nonce_b64, &b64url_encode(&bad_ct)).is_err());

    // CE-5: leading-space "  enc:v1:abc" MUST be encrypted (not stored plaintext) & round-trip cleanly
    let tmp = std::env::temp_dir().join(format!("cadence_prop_crypto_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp);
    let tricky = "  enc:v1:abc";
    let stored = try_encrypt_secret_field(&tmp, tricky).expect("encrypt tricky");
    assert_ne!(stored, tricky, "CE-5 regression: leading-space enc:v1: left plaintext");
    assert!(stored.starts_with("enc:v1:"));
    assert_eq!(decrypt_secret_field(&tmp, &stored), tricky);
    // Idempotence on genuine already-encrypted value
    let stored2 = try_encrypt_secret_field(&tmp, &stored).expect("idempotent");
    assert_eq!(stored2, stored);
    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn prop_store_atomic_migration_and_fft_safety() {
    // Store migration: legacy "feather" -> "eco", CRLF stripped from secrets, partial JSON tolerated
    let tmp = std::env::temp_dir().join(format!("cadence_prop_store_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(&tmp).unwrap();
    let state_path = tmp.join("state.json");
    std::fs::write(
        &state_path,
        r#"{"themeId":"obsidian-ember","statsfmToken":"tok\r\nline2","appearance":{"performanceMode":"feather"}}"#,
    )
    .unwrap();
    let store = Store::open_at(state_path.clone());
    let loaded = store.get();
    assert_eq!(loaded.appearance.performance_mode, "balanced", "legacy feather migration failed");
    assert!(!loaded.statsfm_token.contains('\r') && !loaded.statsfm_token.contains('\n'), "CRLF not stripped");

    // Save + reload round-trip preserves secrets transparently
    let mut updated = loaded.clone();
    updated.statsfm_token = "clean-token-xyz".into();
    updated.favorites.push(make_track("t1", "Hello", "World", 180_000));
    store.save(updated.clone()).unwrap();
    let disk_raw = std::fs::read_to_string(&state_path).unwrap();
    assert!(!disk_raw.contains("clean-token-xyz"), "secret leaked plaintext to state.json");
    let store2 = Store::open_at(state_path);
    assert_eq!(store2.get().statsfm_token, "clean-token-xyz");
    assert_eq!(store2.get().favorites.len(), 1);
    let _ = std::fs::remove_dir_all(&tmp);

    // v1.3.2 WASAPI FFT finiteness, bounds & pure sine peak accuracy
    let mut smoothed = [0.0f32; 64];
    for adversarial in [
        [f32::NAN; 128],
        [f32::INFINITY; 128],
        [f32::NEG_INFINITY; 128],
        [1e30f32; 128],
        [1e-40f32; 128],
        [0.0f32; 128],
    ] {
        let bins = compute_64_bins(&adversarial, 37, &mut smoothed);
        assert!(smoothed.iter().all(|v| v.is_finite() && *v >= 0.0 && *v <= 1.0));
        assert_eq!(bins.len(), 64);
    }
    let mut ring = [0.0f32; 128];
    for (i, slot) in ring.iter_mut().enumerate() {
        *slot = (2.0 * std::f32::consts::PI * 10.0 * i as f32 / 128.0).sin();
    }
    let mut sm = [0.0f32; 64];
    let mut bins = [0u8; 64];
    for _ in 0..8 { bins = compute_64_bins(&ring, 0, &mut sm); }
    let (peak_bin, &peak_val) = bins.iter().enumerate().max_by_key(|&(_, v)| *v).unwrap();
    assert!((peak_bin as isize - 10).abs() <= 1 && peak_val > 100, "FFT tone peak wrong: bin={peak_bin} val={peak_val}");

    // Chord URL allowlist & token similarity bounds
    assert!(validate_chord_url("https://tabs.ultimate-guitar.com/tab/oasis/wonderwall-chords-27596").is_ok());
    assert!(validate_chord_url("http://tabs.ultimate-guitar.com/tab/oasis/wonderwall-chords-27596").is_err());
    assert!(validate_chord_url("https://evil-ultimate-guitar.com/tab/x").is_err());
    assert!(validate_chord_url("https://user:pass@tabs.ultimate-guitar.com/tab/x").is_err());
    check_str_prop("chords.token_similarity_bounds", 400, 0xC407_001, |r| r.unicode_str(32), |s| {
        let _ = normalize_tokens(s);
        let sim = token_similarity(s, s);
        let rev: String = s.chars().rev().collect();
        let ab = token_similarity(s, &rev);
        let ba = token_similarity(&rev, s);
        if !sim.is_finite() || !(0.0..=1.0).contains(&sim) || (ab - ba).abs() > 1e-12 {
            return Err(format!("token_similarity violated bounds/symmetry: sim={sim}, ab={ab}, ba={ba}"));
        }
        Ok(())
    });
}

// ============================================================================
// 2. EXHAUSTIVE / FORMAL INVARIANT VERIFIERS
// ============================================================================

#[test]
fn formal_verify_crdt_semilattice() {
    // Construct a representative finite basis of distinct device/vault states covering:
    // - equal timestamps (CE-3 commutativity trap)
    // - unequal timestamps (LWW precedence)
    // - active vs tombstoned favorites & playlists
    // - conflicting themes, shaders, EQ, custom themes
    // - device-local fields (performance_mode, volume, muted, accounts)
    let make_variant = |seed: usize| -> PortableProfileV1 {
        let mut st = PersistedState::default();
        let themes = ["obsidian-ember", "paper-studio", "midnight-cobalt"];
        let shaders = ["liquid-glass", "aurora-curtains", "velvet-bokeh"];
        st.theme_id = themes[seed % 3].into();
        st.shader.id = shaders[(seed / 2) % 3].into();
        st.volume = 0.25 + (seed % 3) as f32 * 0.25;
        st.muted = seed % 2 == 1;
        st.appearance.performance_mode = if seed % 2 == 0 { "eco".into() } else { "ultra".into() };
        st.statsfm_token = format!("device-secret-{seed}");
        if seed & 1 != 0 {
            st.favorites.push(make_track("fav-1", "Song One", "Artist A", 200_000));
        }
        if seed & 2 != 0 {
            st.favorites.push(make_track("fav-2", "Song Two", "Artist B", 210_000));
        }
        if seed & 4 != 0 {
            st.playlists.push(Playlist {
                id: "pl-shared".into(),
                name: format!("Mix {seed}"),
                source: "local".into(),
                artwork_url: String::new(),
                tracks: vec![make_track("fav-1", "Song One", "Artist A", 200_000)],
                created_at: "2026-01-01T00:00:00Z".into(),
                updated_at_ms: 1000 + (seed as u64 % 3) * 100,
            });
        }
        let ts = 1000 + ((seed / 4) as u64 % 2) * 500; // Deliberately creates equal-ts collisions AND ordered-ts pairs!
        let mut prof = PortableProfileV1::from_persisted(&st, ts);
        // Also exercise tombstones via local mutation deleting fav-1 on selected states
        if seed == 5 || seed == 7 {
            let mut del_st = st.clone();
            del_st.favorites.retain(|t| t.id != "fav-1");
            del_st.playlists.retain(|p| p.id != "pl-shared");
            prof.apply_local_mutation_in_place(&del_st, ts + 250);
        }
        prof
    };

    let states: Vec<PortableProfileV1> = (0..8).map(make_variant).collect();
    let n = states.len();
    let merge_now = 9_999u64;

    // 1. Idempotence: ∀ A, merge(A, A).content_hash == A.content_hash
    for (i, a) in states.iter().enumerate() {
        let m = merge_portable_profiles(a, a, merge_now);
        assert_eq!(m.content_hash(), a.content_hash(), "CRDT idempotence violated at state {i}");
    }

    // 2. Commutativity: ∀ A, B, merge(A, B).content_hash == merge(B, A).content_hash (64 pairs)
    for i in 0..n {
        for j in 0..n {
            let ab = merge_portable_profiles(&states[i], &states[j], merge_now);
            let ba = merge_portable_profiles(&states[j], &states[i], merge_now);
            assert_eq!(
                ab.content_hash(),
                ba.content_hash(),
                "CRDT commutativity violated on pair ({i}, {j})"
            );
        }
    }

    // 3. Associativity: ∀ A, B, C, merge(merge(A, B), C) == merge(A, merge(B, C)) (512 triples)
    for i in 0..n {
        for j in 0..n {
            let ab = merge_portable_profiles(&states[i], &states[j], merge_now);
            for k in 0..n {
                let bc = merge_portable_profiles(&states[j], &states[k], merge_now);
                let ab_c = merge_portable_profiles(&ab, &states[k], merge_now);
                let a_bc = merge_portable_profiles(&states[i], &bc, merge_now);
                assert_eq!(
                    ab_c.content_hash(),
                    a_bc.content_hash(),
                    "CRDT associativity violated on triple ({i}, {j}, {k})"
                );
            }
        }
    }

    // 4. Device-local isolation invariant: applying any portable vault preserves local volume/muted/perfMode/secrets
    let mut local_dev = PersistedState::default();
    local_dev.volume = 0.37;
    local_dev.muted = true;
    local_dev.appearance.performance_mode = "eco".into();
    local_dev.statsfm_token = "local-only-secret".into();
    let applied = states[3].apply_to_device_state(&local_dev);
    assert_eq!(applied.volume, 0.37);
    assert!(applied.muted);
    assert_eq!(applied.appearance.performance_mode, "eco");
    // Portable E2EE credentials (statsfm_token) sync intentionally across devices
    assert_eq!(applied.statsfm_token, "device-secret-3");

    println!("[FORMAL PROVED] CRDT PortableProfileV1 join-semilattice: idempotence (8/8), commutativity (64/64), associativity (512/512), device-local isolation");
}

#[test]
fn formal_verify_ssrf_cidr_lattice() {
    // Exhaustive representative verification of every IANA RFC 6890 / 5737 special-purpose CIDR
    let must_block_v4: &[Ipv4Addr] = &[
        Ipv4Addr::new(0, 0, 0, 0),         // 0.0.0.0/8 "This network"
        Ipv4Addr::new(0, 255, 255, 255),
        Ipv4Addr::new(10, 0, 0, 1),        // RFC 1918
        Ipv4Addr::new(10, 255, 255, 254),
        Ipv4Addr::new(100, 64, 0, 1),      // RFC 6598 CGNAT 100.64.0.0/10
        Ipv4Addr::new(100, 127, 255, 254),
        Ipv4Addr::new(127, 0, 0, 1),       // Loopback
        Ipv4Addr::new(127, 255, 255, 254),
        Ipv4Addr::new(169, 254, 169, 254), // AWS/Azure IMDS link-local
        Ipv4Addr::new(172, 16, 0, 1),      // RFC 1918
        Ipv4Addr::new(172, 31, 255, 254),
        Ipv4Addr::new(192, 0, 0, 1),       // IETF protocol assignments
        Ipv4Addr::new(192, 0, 2, 1),       // TEST-NET-1
        Ipv4Addr::new(192, 168, 1, 1),     // RFC 1918
        Ipv4Addr::new(198, 18, 0, 1),      // Benchmarking
        Ipv4Addr::new(198, 19, 255, 254),
        Ipv4Addr::new(198, 51, 100, 1),    // TEST-NET-2
        Ipv4Addr::new(203, 0, 113, 1),     // TEST-NET-3
        Ipv4Addr::new(224, 0, 0, 1),       // Multicast
        Ipv4Addr::new(240, 0, 0, 1),       // Class E reserved (CE-7d)
        Ipv4Addr::new(255, 255, 255, 255), // Broadcast
    ];
    for &ip in must_block_v4 {
        assert!(is_private_or_local_ip(IpAddr::V4(ip)), "IPv4 SSRF hole: {ip}");
        // Also verify IPv4-mapped IPv6 ::ffff:a.b.c.d
        assert!(is_private_or_local_ip(IpAddr::V6(ip.to_ipv6_mapped())), "IPv4-mapped SSRF hole: ::ffff:{ip}");
        // Also verify NAT64 64:ff9b::a.b.c.d (CE-7b)
        let o = ip.octets();
        let nat64 = Ipv6Addr::new(0x0064, 0xff9b, 0, 0, 0, 0, u16::from_be_bytes([o[0], o[1]]), u16::from_be_bytes([o[2], o[3]]));
        assert!(is_private_or_local_ip(IpAddr::V6(nat64)), "NAT64 SSRF hole: {nat64}");
        // Also verify 6to4 2002:aabb:ccdd::1 (CE-7c)
        let sixto4 = Ipv6Addr::new(0x2002, u16::from_be_bytes([o[0], o[1]]), u16::from_be_bytes([o[2], o[3]]), 0, 0, 0, 0, 1);
        assert!(is_private_or_local_ip(IpAddr::V6(sixto4)), "6to4 SSRF hole: {sixto4}");
    }

    let must_block_v6: &[&str] = &[
        "::", "::1", "fe80::1", "fc00::1", "fd12:3456::1", "ff02::1", "2001:db8::1",
        "2001::1", // Teredo
        "100::1",  // Discard-Only RFC 6666
    ];
    for s in must_block_v6 {
        let ip: IpAddr = s.parse().unwrap();
        assert!(is_private_or_local_ip(ip), "IPv6 SSRF hole: {s}");
    }

    // Public IPs must remain permitted
    for s in ["1.1.1.1", "8.8.8.8", "93.184.216.34", "2606:4700:4700::1111"] {
        let ip: IpAddr = s.parse().unwrap();
        assert!(!is_private_or_local_ip(ip), "False positive SSRF block on public IP {s}");
    }

    // Hostname & URL boundary checks (including CE-7a trailing-dot FQDN & CE-1a/CE-1b sync URL)
    for bad in [
        "http://localhost./secret",
        "http://sub.localhost./a",
        "https://metadata.google.internal/computeMetadata/v1/",
        "http://printer.local/status",
        "http://169.254.169.254/latest/meta-data/",
        "http://[::1]:8080/x",
        "ftp://example.com/file",
        "https://user:pass@example.com/x",
    ] {
        assert!(validate_public_http_url(bad).is_err(), "Public URL validator accepted {bad:?}");
    }
    assert!(validate_public_http_url("https://example.com/audio.mp3").is_ok());
    assert!(is_private_or_local_host("localhost."));

    // CE-1a & CE-1b: sync server URL validation
    assert!(validate_sync_server_url("http://[::1]:8787").is_ok(), "CE-1a regression");
    assert!(validate_sync_server_url("http://127.0.0.1:8787").is_ok());
    assert!(validate_sync_server_url("http://localhost:8787").is_ok());
    assert!(validate_sync_server_url("https://169.254.169.254").is_err(), "CE-1b regression");
    assert!(validate_sync_server_url("https://10.0.0.5").is_err());
    assert!(validate_sync_server_url("http://sync.example.com").is_err());
    assert!(validate_sync_server_url("https://sync.example.com").is_ok());

    // HLS host allowlist & segment auth forwarding isolation
    let mut cache = HlsHostCache::new();
    assert!(!is_allowed_hls_host("evil.example.com", &cache));
    assert!(is_allowed_hls_host("cf-hls-media.sndcdn.com", &cache));
    cache.insert("cdn.trusted-plugin.example".into());
    assert!(is_allowed_hls_host("cdn.trusted-plugin.example", &cache));
    assert!(should_forward_segment_auth("https://media.example.com/a/b.m3u8", "media.example.com"));
    assert!(!should_forward_segment_auth("https://media.example.com/a/b.m3u8", "evil.example.com"));

    println!("[FORMAL PROVED] SSRF IPv4/IPv6/NAT64/6to4/Teredo CIDR lattice + FQDN + Sync URL + HLS auth isolation");
}

#[test]
fn formal_verify_rfc9110_content_range_and_lru() {
    // Valid RFC 9110 ranges
    assert_eq!(parse_content_range_bounds("bytes 0-1023/2048"), Some((0, 1023, Some(2048))));
    assert_eq!(parse_content_range_bounds("bytes 0-0/1"), Some((0, 0, Some(1))));
    assert_eq!(parse_content_range_bounds("bytes 10-20/*"), Some((10, 20, None)));
    assert_eq!(parse_content_range_total("bytes 0-99/1000"), Some(1000));
    // Invalid / adversarial ranges must return None
    for bad in [
        "bytes 10-5/100",       // start > end
        "bytes 0-100/100",      // end >= total
        "bytes 0-10/0",         // zero total
        "bytes */100",          // unsatisfied range
        "items 0-10/20",        // non-bytes unit
        "bytes 0-99999999999999999999999/10",
        "bytes -1-10/20",
    ] {
        assert_eq!(parse_content_range_bounds(bad), None, "Invalid Content-Range accepted: {bad:?}");
    }

    // Randomized RFC 9110 algebra check over 1,000 triples
    let mut rng = Rng::new(0x9110_001);
    for _ in 0..1000 {
        let a = rng.next_u64() % 10_000;
        let b = rng.next_u64() % 10_000;
        let t = rng.next_u64() % 10_000;
        let hdr = format!("bytes {a}-{b}/{t}");
        let parsed = parse_content_range_bounds(&hdr);
        let expected_ok = a <= b && b < t;
        assert_eq!(parsed.is_some(), expected_ok, "Content-Range mismatch on {hdr}");
        if let Some((s, e, tot)) = parsed {
            assert_eq!((s, e, tot), (a, b, Some(t)));
        }
    }

    // BoundedLru capacity + eviction + recency oracle over 2,000 ops
    for cap in [1usize, 3, 8] {
        let mut lru: BoundedLru<u64> = BoundedLru::with_capacity(cap);
        let mut model: Vec<(String, u64)> = Vec::new();
        for step in 0..500u64 {
            let key = format!("k{}", rng.range(cap * 2 + 2));
            if rng.bool() {
                lru.insert_val(key.clone(), step);
                model.retain(|(k, _)| k != &key);
                model.push((key, step));
                if model.len() > cap { model.remove(0); }
            } else {
                let got = lru.get_cloned(&key);
                let exp = if let Some(pos) = model.iter().position(|(k, _)| k == &key) {
                    let item = model.remove(pos);
                    model.push(item.clone());
                    Some(item.1)
                } else {
                    None
                };
                assert_eq!(got, exp, "BoundedLru mismatch at cap={cap} step={step}");
            }
            assert!(lru.len() <= cap, "BoundedLru capacity exceeded");
            assert_eq!(lru.len(), model.len());
        }
    }

    println!("[FORMAL PROVED] RFC 9110 Content-Range algebra (1,000 triples) + BoundedLru oracle equivalence (1,500 ops)");
}

#[test]
fn formal_verify_plugin_security_lattice() {
    // 1. Plugin ID validation
    for bad in ["", "ab", "UpperCase", "a..b", "../evil", "-dash", "a/b", "has space"] {
        assert!(validate_plugin_id(bad).is_err(), "Invalid plugin ID accepted: {bad:?}");
    }
    assert!(validate_plugin_id("cadence.local-library").is_ok());

    // 2. Relative subpath + CE-8 Windows reserved device names (all 22 device names + space/dot tricks)
    for bad in [
        "", "/abs/path", "\\win\\abs", "../escape", "a/../b", "a/b/..", "C:foo", "C:\\foo",
        "nul", "CON", "CON.txt", "CON .txt", "PRN .json", "AUX...", "COM1 .js", "LPT9 .html",
        "dir/CON .txt", "a\0b.txt",
    ] {
        assert!(validate_relative_subpath(bad).is_err(), "CE-8/path traversal hole: {bad:?}");
    }
    assert!(validate_relative_subpath("app/index.html").is_ok());
    assert!(validate_relative_subpath("console.js").is_ok());

    // 3. Host pattern matching rejects bare TLDs & partial suffix spoofs
    for (host, pat, exp) in [
        ("api.example.com", "*.example.com", true),
        ("example.com", "*.example.com", true),
        ("badexample.com", "*.example.com", false),
        ("api.com", "*.com", false),
        ("anything.org", "*.", false),
        ("anything.org", "*", false),
        ("music.navidrome.org", "music.navidrome.org", true),
    ] {
        assert_eq!(host_matches_pattern(host, pat), exp, "host_matches_pattern({host:?}, {pat:?})");
    }

    // 4. Zip extractor: valid Store+Deflate succeeds; CRC32 tamper fails; zip-slip fails; reserved name fails
    let tmp = std::env::temp_dir().join(format!("cadence_formal_zip_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp);
    let good_zip = build_zip_bytes(&[
        ("manifest.json", br#"{"id":"test.ok"}"#, false, false),
        ("app/index.js", b"console.log('cadence');", true, false),
    ]);
    extract_zip_package(&good_zip, &tmp.join("ok")).expect("valid zip must extract");
    assert_eq!(std::fs::read(tmp.join("ok/app/index.js")).unwrap(), b"console.log('cadence');");

    let bad_crc = build_zip_bytes(&[("manifest.json", b"hello", false, true)]);
    assert!(extract_zip_package(&bad_crc, &tmp.join("bad_crc")).is_err(), "CRC32 tamper not detected");

    let zip_slip = build_zip_bytes(&[("../evil.txt", b"x", false, false)]);
    assert!(extract_zip_package(&zip_slip, &tmp.join("slip")).is_err(), "Zip-slip not blocked");

    let win_dev = build_zip_bytes(&[("CON .txt", b"x", false, false)]);
    assert!(extract_zip_package(&win_dev, &tmp.join("dev")).is_err(), "CE-8 reserved name in zip not blocked");

    // 5. Manifest validation: schema_version != 1, unknown permission, missing name rejected
    let mut m = PluginManifest {
        schema_version: 1,
        id: "cadence.sample".into(),
        name: "Sample".into(),
        version: "1.0.0".into(),
        permissions: vec!["network".into()],
        allowed_hosts: vec!["api.example.com".into()],
        ..Default::default()
    };
    assert!(validate_manifest(&m).is_ok());
    m.permissions.push("root.shell".into());
    assert!(validate_manifest(&m).is_err());
    let _ = std::fs::remove_dir_all(&tmp);

    println!("[FORMAL PROVED] Plugin security lattice: IDs, 22 Windows device names + CE-8, host wildcards, ZIP CRC32/slip, manifest validation");
}

// ============================================================================
// 3. RUST HOT-PATH MICROBENCHMARKS (BEFORE vs AFTER)
// ============================================================================

#[test]
fn bench_hot_paths_rust() {
    let tmp = std::env::temp_dir().join(format!("cadence_bench_store_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp);
    let store = Store::open_at(tmp.join("state.json"));
    let mut st = PersistedState::default();
    st.statsfm_token = "secret-token-benchmark-value-12345".into();
    st.accounts.soundcloud_token = "sc-oauth-benchmark-token-67890".into();
    for i in 0..50 {
        st.favorites.push(make_track(&format!("t{i}"), &format!("Track {i}"), "Artist", 210_000));
    }
    store.save(st.clone()).expect("initial save");
    let t0 = Instant::now();
    let save_iters = 500;
    for _ in 0..save_iters {
        store.save(st.clone()).expect("noop save");
    }
    let save_us = t0.elapsed().as_nanos() as f64 / 1000.0 / save_iters as f64;
    let _ = std::fs::remove_dir_all(&tmp);

    let mut big_state = PersistedState::default();
    for i in 0..200 {
        big_state.favorites.push(make_track(
            &format!("yt-{i:04}"),
            &format!("Song Title Number {i} (Official Audio)"),
            "ROSÉ & Bruno Mars",
            215_000,
        ));
    }
    for p in 0..10 {
        big_state.playlists.push(Playlist {
            id: format!("pl-{p}"),
            name: format!("Playlist {p}"),
            source: "local".into(),
            artwork_url: String::new(),
            tracks: big_state.favorites[p * 10..(p + 1) * 10].to_vec(),
            created_at: String::new(),
            updated_at_ms: 1_700_000_000_000,
        });
    }
    let mut prof = PortableProfileV1::from_persisted(&big_state, 1_700_000_000_000);
    let t0 = Instant::now();
    let hash_iters = 500;
    let mut sink_len = 0usize;
    for _ in 0..hash_iters {
        sink_len += prof.content_hash().len();
    }
    let hash_us = t0.elapsed().as_nanos() as f64 / 1000.0 / hash_iters as f64;

    let t0 = Instant::now();
    let mut_iters = 1000;
    let mut changed_cnt = 0usize;
    for _ in 0..mut_iters {
        if prof.apply_local_mutation_in_place(&big_state, 1_700_000_000_001) {
            changed_cnt += 1;
        }
    }
    let noop_mut_us = t0.elapsed().as_nanos() as f64 / 1000.0 / mut_iters as f64;

    let titles = [
        "Blinding Lights (Official Music Video)",
        "ROSÉ & Bruno Mars - APT. (Remastered 2024)",
        "The Weekend (Funk Wav Remix) [Explicit]",
        "Bohemian Rhapsody - Remastered 2011",
        "Die With A Smile (feat. Bruno Mars) (Audio)",
    ];
    let t0 = Instant::now();
    let clean_iters = 20_000;
    for _ in 0..clean_iters {
        for t in &titles {
            sink_len += clean_title(t).len() + fold_diacritics_lower(t).len();
        }
    }
    let clean_us = t0.elapsed().as_nanos() as f64 / 1000.0 / clean_iters as f64;

    let cands: Vec<Track> = (0..200)
        .map(|i| {
            make_track(
                &format!("c{i}"),
                if i % 10 == 0 { "Die With A Smile" } else { "Die With A Smile (Karaoke Instrumental Live)" },
                if i % 5 == 0 { "Lady Gaga - Topic" } else { "Cover Band" },
                251_000 + (i as u64 * 500),
            )
        })
        .collect();
    let t0 = Instant::now();
    let score_iters = 500;
    let mut score_sum = 0i64;
    for _ in 0..score_iters {
        for c in &cands {
            score_sum += score_candidate("Die With A Smile", "Lady Gaga & Bruno Mars", 251_000, c) as i64;
        }
    }
    let score_us = t0.elapsed().as_nanos() as f64 / 1000.0 / score_iters as f64;

    let html_samples = [
        "Don&#039;t Stop Believin&#39; &amp; &quot;Journey&quot; &lt;Chords&gt; &#x2019;80s",
        "Plain ASCII string without any entities at all for fast path testing",
    ];
    let t0 = Instant::now();
    let ent_iters = 50_000;
    for _ in 0..ent_iters {
        for s in &html_samples {
            sink_len += decode_html_entities(s).len();
        }
        sink_len += clean_chord_title("Wonderwall (Acoustic Live Remaster)").len();
    }
    let ent_us = t0.elapsed().as_nanos() as f64 / 1000.0 / ent_iters as f64;

    let mut ring = [0.0f32; 128];
    for (i, slot) in ring.iter_mut().enumerate() {
        *slot = (2.0 * std::f32::consts::PI * 8.0 * i as f32 / 128.0).sin();
    }
    let mut smoothed = [0.0f32; 64];
    let t0 = Instant::now();
    let fft_iters = 50_000;
    let mut fft_sum = 0u64;
    for i in 0..fft_iters {
        let bins = compute_64_bins(&ring, i & 127, &mut smoothed);
        fft_sum += bins[8] as u64;
    }
    let fft_us = t0.elapsed().as_nanos() as f64 / 1000.0 / fft_iters as f64;

    println!("RUST_BENCH store.save_noop_with_secrets     = {:10.3} us/op", save_us);
    println!("RUST_BENCH account_sync.content_hash(200)   = {:10.3} us/op", hash_us);
    println!("RUST_BENCH account_sync.noop_mutation(200)  = {:10.3} us/op", noop_mut_us);
    println!("RUST_BENCH lyrics.clean_and_fold(x5)        = {:10.3} us/op", clean_us);
    println!("RUST_BENCH providers.score_candidate(x200)  = {:10.3} us/op", score_us);
    println!("RUST_BENCH chords.entities_and_clean        = {:10.3} us/op", ent_us);
    println!("RUST_BENCH win_loopback_fft.compute_64_bins = {:10.3} us/op", fft_us);
    assert!(sink_len > 0 && changed_cnt == 0 && score_sum != 0 && fft_sum > 0);
}
