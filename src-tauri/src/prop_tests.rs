#![allow(unused_imports, dead_code)]
use std::io::Write;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::time::Instant;

use crate::account_crypto::*;
use crate::account_sync::{merge_portable_profiles, validate_sync_server_url, PortableProfileV1};
use crate::chords::{clean_chord_title, decode_html_entities, normalize_tokens, token_similarity, validate_chord_url};
use crate::lyrics::{matches_title_item, split_artists};
use crate::models::{PersistedState, Playlist, ProviderKind, Track};
use crate::plugins::{extract_zip_package, host_matches_pattern, validate_manifest, validate_plugin_id, validate_relative_subpath, PluginManifest};
use crate::providers::{deezer::parse_deezer_url, jiosaavn::decrypt_media_url, score_candidate, spotify::parse_spotify_url, youtube::*};
use crate::statsfm::normalize_handle;
use crate::store::Store;
use crate::stream_proxy::{is_allowed_hls_host, is_private_or_local_host, is_private_or_local_ip, parse_content_range_bounds, parse_content_range_total, should_forward_segment_auth, validate_public_http_url, BoundedLru, HlsHostCache};
use crate::text_util::*;
use crate::win_loopback_fft::compute_64_bins;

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
    fn range(&mut self, n: usize) -> usize { if n == 0 { 0 } else { (self.next_u64() as usize) % n } }
    fn bool(&mut self) -> bool { (self.next_u64() & 1) == 1 }
    fn ascii_str(&mut self, lo: usize, hi: usize, alpha: &[u8]) -> String {
        let len = lo + self.range(hi - lo + 1);
        (0..len).map(|_| alpha[self.range(alpha.len())] as char).collect()
    }
    fn unicode_str(&mut self, max_len: usize) -> String {
        const P: &[char] = &['a','b','C','D','e','É','é','İ','ı','ß','Å','å','ñ','ü','ø','œ','æ',' ','-','_','(',')','[',']','/','\'','’','–','—','0','9','.','&','#','%','!','?','🎵','幻','走','メ','ズ','한','글','\t','\r','\n',';','<','>'];
        let len = self.range(max_len + 1);
        (0..len).map(|_| P[self.range(P.len())]).collect()
    }
}

fn check_str_prop(name: &str, cases: usize, seed: u64, gen: impl Fn(&mut Rng) -> String, prop: impl Fn(&str) -> Result<(), String>) {
    let mut rng = Rng::new(seed);
    for case in 0..cases {
        let input = gen(&mut rng);
        if let Err(mut best_err) = prop(&input) {
            let mut best = input;
            loop {
                let cs: Vec<char> = best.chars().collect();
                let mut improved = false;
                for i in 0..cs.len() {
                    let cand: String = cs[..i].iter().chain(&cs[i + 1..]).collect();
                    if let Err(e) = prop(&cand) { best = cand; best_err = e; improved = true; break; }
                }
                if !improved { break; }
            }
            panic!("PROPERTY FAILED [{name}] case {case}: {best:?} => {best_err}");
        }
    }
}

fn check_u64_prop(name: &str, cases: usize, seed: u64, gen: impl Fn(&mut Rng) -> u64, prop: impl Fn(u64) -> Result<(), String>) {
    let mut rng = Rng::new(seed);
    for case in 0..cases {
        let input = gen(&mut rng);
        if let Err(mut best_err) = prop(input) {
            let mut best = input;
            while best > 0 {
                if let Err(e) = prop(best / 2) { best /= 2; best_err = e; }
                else if best > 1 && prop(best - 1).is_err() { best_err = prop(best - 1).unwrap_err(); best -= 1; }
                else { break; }
            }
            panic!("PROPERTY FAILED [{name}] case {case}: {best} => {best_err}");
        }
    }
}

fn make_track(id: &str, title: &str, artist: &str, duration_ms: u64) -> Track {
    Track {
        id: id.into(), title: title.into(), artist: artist.into(), album: "Album".into(), duration_ms,
        artwork_url: String::new(), provider: ProviderKind::Youtube, source_id: id.into(), external_url: String::new(), played_at: None, platform: None,
    }
}

fn build_zip_bytes(entries: &[(&str, &[u8], bool, bool)]) -> Vec<u8> {
    let (mut buf, mut cd) = (Vec::new(), Vec::new());
    for &(name, data, deflate, corrupt) in entries {
        let off = buf.len() as u32;
        let mut h = flate2::Crc::new(); h.update(data);
        let crc = if corrupt { h.sum() ^ 0xDEAD_BEEF } else { h.sum() };
        let (method, comp): (u16, Vec<u8>) = if deflate {
            let mut enc = flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::fast());
            enc.write_all(data).unwrap(); (8, enc.finish().unwrap())
        } else { (0, data.to_vec()) };
        let nb = name.as_bytes();
        let (cl, dl, nl) = (comp.len() as u32, data.len() as u32, nb.len() as u16);
        buf.extend_from_slice(&0x04034b50u32.to_le_bytes());
        for v in [20u16, 0, method, 0, 0] { buf.extend_from_slice(&v.to_le_bytes()); }
        for v in [crc, cl, dl] { buf.extend_from_slice(&v.to_le_bytes()); }
        for v in [nl, 0u16] { buf.extend_from_slice(&v.to_le_bytes()); }
        buf.extend_from_slice(nb); buf.extend_from_slice(&comp);

        cd.extend_from_slice(&0x02014b50u32.to_le_bytes());
        for v in [20u16, 20, 0, method, 0, 0] { cd.extend_from_slice(&v.to_le_bytes()); }
        for v in [crc, cl, dl] { cd.extend_from_slice(&v.to_le_bytes()); }
        for v in [nl, 0, 0, 0, 0] { cd.extend_from_slice(&v.to_le_bytes()); }
        for v in [0u32, off] { cd.extend_from_slice(&v.to_le_bytes()); }
        cd.extend_from_slice(nb);
    }
    let (cd_off, cd_sz) = (buf.len() as u32, cd.len() as u32);
    buf.extend_from_slice(&cd);
    buf.extend_from_slice(&0x06054b50u32.to_le_bytes());
    for v in [0u16, 0, entries.len() as u16, entries.len() as u16] { buf.extend_from_slice(&v.to_le_bytes()); }
    for v in [cd_sz, cd_off] { buf.extend_from_slice(&v.to_le_bytes()); }
    buf.extend_from_slice(&0u16.to_le_bytes());
    buf
}

#[test]
fn prop_lyrics_unicode_word_boundaries_and_rfc3986() {
    check_str_prop("lyrics.unicode_total_functions", 1500, 0xA11CE_001, |r| r.unicode_str(48), |s| {
        let cleaned = clean_title(s);
        let folded = fold_diacritics_lower(s);
        if folded != fold_diacritics_lower(&folded) { return Err(format!("not idempotent: {folded:?}")); }
        let _ = (base_title_without_version(s), primary_artist_name(s), split_artists(s), strip_artist_channel_suffix(s));
        let enc = percent_encode_path_segment(s);
        let (bs, mut i) = (enc.as_bytes(), 0);
        while i < bs.len() {
            if bs[i] == b'%' {
                if i + 2 >= bs.len() || !bs[i + 1].is_ascii_hexdigit() || !bs[i + 2].is_ascii_hexdigit() { return Err(format!("bad escape {enc:?}")); }
                i += 3;
            } else if bs[i].is_ascii_alphanumeric() || matches!(bs[i], b'-' | b'.' | b'_' | b'~') { i += 1; }
            else { return Err(format!("unencoded byte {:#x} in {enc:?}", bs[i])); }
        }
        if cleaned.contains("  ") { return Err(format!("double space: {cleaned:?}")); }
        Ok(())
    });
    for safe in ["Something (Oliver's Song)", "Good Credit (Credit Interlude)", "Deliver Me (Delivery)", "Alive Tonight (Alive)", "Demonstrate (Democracy)"] {
        assert_eq!(base_title_without_version(safe), safe);
    }
    assert_eq!(base_title_without_version("Wonderwall (Live at Knebworth)"), "Wonderwall");
    assert_eq!(base_title_without_version("Hotel California (Acoustic Demo)"), "Hotel California");
    assert_eq!(decode_html_entities("&#38;amp;"), "&amp;");
    assert_eq!(decode_html_entities("&amp;lt;script&amp;gt;"), "&lt;script&gt;");
    assert_eq!(decode_html_entities("&amp;#39;"), "&#39;");
    check_str_prop("chords.decode_html_entities_total", 800, 0xA11CE_002, |r| r.unicode_str(40), |s| {
        let out = decode_html_entities(s);
        if out.len() > s.len() * 4 + 16 { return Err(format!("expanded {} -> {}", s.len(), out.len())); }
        Ok(())
    });
}

#[test]
fn prop_provider_scoring_and_youtube_filtering() {
    for (h, s) in [("Song (8D-Audio)", "Song (8D Audio)"), ("Track (Slowed-Down)", "Track (Slowed Down)"), ("Ballad (Lo-Fi)", "Ballad (Lo Fi)"), ("Anthem (Re-Mix)", "Anthem (Re Mix)")] {
        let sh = score_candidate(h, "Artist", 210_000, &make_track("h", h, "Artist", 210_000));
        let ss = score_candidate(s, "Artist", 210_000, &make_track("s", s, "Artist", 210_000));
        assert!(sh >= ss - 1, "CE-11: {h} ({sh}) < {s} ({ss})");
    }
    check_str_prop("providers.self_match_beats_spam", 400, 0xBEEF_001, |r| r.ascii_str(4, 24, b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ -"), |raw| {
        let title = raw.trim();
        if title.len() < 3 || !title.chars().any(|c| c.is_ascii_alphabetic()) { return Ok(()); }
        let se = score_candidate(title, "Real Artist", 210_000, &make_track("e", title, "Real Artist", 210_000));
        let ss = score_candidate(title, "Real Artist", 210_000, &make_track("s", &format!("{title} (Karaoke Nightcore 8D Cover Instrumental)"), "Cover Channel", 210_000));
        if se <= ss { Err(format!("exact ({se}) <= spam ({ss}) for {title:?}")) } else { Ok(()) }
    });
    assert!(!is_official_music_track("Song (Karaoke Version)", "Artist", "", 200_000, None, None));
    assert!(is_official_music_track("Blinding Lights", "The Weeknd - Topic", "After Hours", 200_000, Some("MUSIC_VIDEO_TYPE_ATV"), None));
    assert!(is_allowed_search_track("Blinding Lights", "The Weeknd", "", 200_000, None, None));
}

#[test]
fn prop_url_extractors_host_boundaries_and_durations() {
    for evil in ["https://evil-youtube.com/watch?v=dQw4w9WgXcQ", "https://youtube.com.evil.org/watch?v=dQw4w9WgXcQ", "https://notyoutu.be/dQw4w9WgXcQ", "https://evil-youtube.com/playlist?list=PL1234567890abcdef", "notavideoid", "hello world", "short123"] {
        assert!(extract_video_id(evil).is_none(), "accepted {evil:?}");
    }
    for ok in ["https://www.youtube.com/watch?v=dQw4w9WgXcQ", "https://music.youtube.com/watch?v=dQw4w9WgXcQ&si=abc", "https://youtu.be/dQw4w9WgXcQ?t=12"] {
        assert_eq!(extract_video_id(ok).as_deref(), Some("dQw4w9WgXcQ"));
    }
    assert!(extract_playlist_id("https://evil-youtube.com/playlist?list=PL1234567890abcdef").is_none());
    assert_eq!(extract_playlist_id("https://www.youtube.com/playlist?list=PL1234567890abcdef").as_deref(), Some("PL1234567890abcdef"));
    assert!(is_dynamic_radio_playlist("RDAMVMdQw4w9WgXcQ") && !is_dynamic_radio_playlist("PL1234567890abcdef"));
    assert!(parse_spotify_url("https://evil-spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M").is_none());
    assert!(parse_spotify_url("https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M").is_some());
    assert!(parse_deezer_url("https://evil-deezer.com/playlist/123456").is_none());
    assert!(parse_deezer_url("https://www.deezer.com/en/playlist/123456").is_some());
    check_str_prop("youtube.parse_duration_text_total", 1000, 0xD0A7_001, |r| r.ascii_str(0, 32, b"0123456789: -+abc\t\n"), |s| { let _ = parse_duration_text(s); Ok(()) });
    assert_eq!((parse_duration_text("3:45"), parse_duration_text("1:02:03"), parse_duration_text("99999999999999999999:99"), parse_duration_text("3:99"), parse_duration_text("1:2:3:4")), (225_000, 3_723_000, 0, 0, 0));
}

#[test]
fn prop_jiosaavn_listenbrainz_and_statsfm() {
    check_str_prop("jiosaavn.decrypt_total", 500, 0x5AA7_001, |r| r.unicode_str(64), |s| { let _ = decrypt_media_url(s); Ok(()) });
    check_u64_prop("listenbrainz.iso8601_valid", 1000, 0x1508_601, |r| r.next_u64() % 4_102_444_800, |secs| {
        let iso = unix_secs_to_iso8601(secs as i64);
        let b = iso.as_bytes();
        if b.len() != 20 || b[4] != b'-' || b[7] != b'-' || b[10] != b'T' || b[13] != b':' || b[16] != b':' || b[19] != b'Z' { return Err(format!("bad iso {iso:?}")); }
        let (mo, dy, hr, mi, sc): (u32, u32, u32, u32, u32) = (iso[5..7].parse().map_err(|_| "m")?, iso[8..10].parse().map_err(|_| "d")?, iso[11..13].parse().map_err(|_| "h")?, iso[14..16].parse().map_err(|_| "i")?, iso[17..19].parse().map_err(|_| "s")?);
        if !(1..=12).contains(&mo) || !(1..=31).contains(&dy) || hr > 23 || mi > 59 || sc > 59 { return Err(format!("oob {iso:?}")); }
        Ok(())
    });
    assert_eq!(unix_secs_to_iso8601(0), "1970-01-01T00:00:00Z");
    assert_eq!(unix_secs_to_iso8601(1_700_000_000), "2023-11-14T22:13:20Z");
    assert!(unix_secs_to_iso8601(-86_400).ends_with('Z'));
    for (raw, exp) in [("https://stats.fm/alice", "alice"), ("@Bob_123", "Bob_123"), ("  https://stats.fm/user/charlie/tracks  ", "charlie")] {
        let n1 = normalize_handle(raw);
        assert_eq!((n1.as_str(), normalize_handle(&n1).as_str()), (exp, exp));
    }
}

#[test]
fn prop_account_crypto_aead_and_password_policy() {
    for bad in [" \t \t \t \t \t ", "          ", "short1!", "alice"] { assert!(validate_new_password("alice", bad).is_err()); }
    assert!(validate_new_password("alice", "MyStrongPass#2026").is_ok());
    check_str_prop("crypto.normalize_username", 500, 0xC217_001, |r| r.unicode_str(40), |s| {
        if let Ok(norm) = normalize_username(s) {
            if !(3..=32).contains(&norm.len()) || !norm.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'.' | b'-')) { return Err(format!("bad norm {norm:?}")); }
            if normalize_username(&norm).map_err(|e| e)? != norm { return Err("not idempotent".into()); }
        }
        Ok(())
    });
    let mut rng = Rng::new(0xB64_001);
    for len in 0..96 {
        let data: Vec<u8> = (0..len).map(|_| (rng.next_u64() & 0xff) as u8).collect();
        let enc = b64url_encode(&data);
        assert!(!enc.contains('=') && !enc.contains('+') && !enc.contains('/') && b64url_decode(&enc).unwrap() == data);
    }
    assert!(derive_keys("alice", "StrongPassphrase!99", &[0x42u8; 16], &KdfParams { alg: "argon2id".into(), m: 256, t: 1, p: 1 }).is_err());
    let params = KdfParams { alg: "argon2id".into(), m: 16_384, t: 1, p: 1 };
    let (keys, keys_bob) = (derive_keys("alice", "StrongPassphrase!99", &[0x42u8; 16], &params).unwrap(), derive_keys("bob", "StrongPassphrase!99", &[0x42u8; 16], &params).unwrap());
    assert!(&*keys.vault_key != &*keys.auth_secret && &*keys.vault_key != &*keys_bob.vault_key);
    let payload = br#"{"favorites":["t1","t2"],"themeId":"obsidian-ember"}"#;
    let (n, ct) = seal_vault_bytes(&keys.vault_key, "alice", 7, payload).unwrap();
    assert_eq!(open_vault_bytes(&keys.vault_key, "alice", 7, &n, &ct).unwrap(), payload);
    let mut bad_ct = b64url_decode(&ct).unwrap(); bad_ct[0] ^= 1;
    assert!(open_vault_bytes(&keys.vault_key, "bob", 7, &n, &ct).is_err() && open_vault_bytes(&keys.vault_key, "alice", 8, &n, &ct).is_err() && open_vault_bytes(&keys.vault_key, "alice", 7, &n, &b64url_encode(&bad_ct)).is_err());

    let tmp = std::env::temp_dir().join(format!("cadence_prop_crypto_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp);
    let tricky = "  enc:v1:abc";
    let stored = try_encrypt_secret_field(&tmp, tricky).unwrap();
    assert!(stored != tricky && stored.starts_with("enc:v1:") && decrypt_secret_field(&tmp, &stored) == tricky && try_encrypt_secret_field(&tmp, &stored).unwrap() == stored);
    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn prop_store_atomic_migration_and_fft_safety() {
    let tmp = std::env::temp_dir().join(format!("cadence_prop_store_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp); std::fs::create_dir_all(&tmp).unwrap();
    let sp = tmp.join("state.json");
    std::fs::write(&sp, r#"{"themeId":"obsidian-ember","statsfmToken":"tok\r\nline2","appearance":{"performanceMode":"feather"}}"#).unwrap();
    let store = Store::open_at(sp.clone());
    let loaded = store.get();
    assert!(loaded.appearance.performance_mode == "balanced" && !loaded.statsfm_token.contains('\r') && !loaded.statsfm_token.contains('\n'));
    let mut upd = loaded; upd.statsfm_token = "clean-token-xyz".into(); upd.favorites.push(make_track("t1", "Hello", "World", 180_000));
    store.save(upd).unwrap();
    assert!(!std::fs::read_to_string(&sp).unwrap().contains("clean-token-xyz"));
    let s2 = Store::open_at(sp).get();
    assert_eq!((s2.statsfm_token.as_str(), s2.favorites.len()), ("clean-token-xyz", 1));
    let _ = std::fs::remove_dir_all(&tmp);

    let mut sm = [0.0f32; 64];
    for adv in [[f32::NAN; 128], [f32::INFINITY; 128], [f32::NEG_INFINITY; 128], [1e30f32; 128], [1e-40f32; 128], [0.0f32; 128]] {
        assert_eq!(compute_64_bins(&adv, 37, &mut sm).len(), 64);
        assert!(sm.iter().all(|v| v.is_finite() && (0.0..=1.0).contains(v)));
    }
    let mut ring = [0.0f32; 128];
    for (i, slot) in ring.iter_mut().enumerate() { *slot = (2.0 * std::f32::consts::PI * 10.0 * i as f32 / 128.0).sin(); }
    let (mut sm, mut bins) = ([0.0f32; 64], [0u8; 64]);
    for _ in 0..8 { bins = compute_64_bins(&ring, 0, &mut sm); }
    let (pk, &pv) = bins.iter().enumerate().max_by_key(|&(_, v)| *v).unwrap();
    assert!((pk as isize - 10).abs() <= 1 && pv > 100);

    assert!(validate_chord_url("https://tabs.ultimate-guitar.com/tab/oasis/wonderwall-chords-27596").is_ok());
    for bad in ["http://tabs.ultimate-guitar.com/tab/oasis/wonderwall-chords-27596", "https://evil-ultimate-guitar.com/tab/x", "https://user:pass@tabs.ultimate-guitar.com/tab/x"] {
        assert!(validate_chord_url(bad).is_err());
    }
    check_str_prop("chords.token_similarity_bounds", 400, 0xC407_001, |r| r.unicode_str(32), |s| {
        let _ = normalize_tokens(s);
        let (sim, rev) = (token_similarity(s, s), s.chars().rev().collect::<String>());
        let (ab, ba) = (token_similarity(s, &rev), token_similarity(&rev, s));
        if !sim.is_finite() || !(0.0..=1.0).contains(&sim) || (ab - ba).abs() > 1e-12 { Err("bounds/sym".into()) } else { Ok(()) }
    });
}

#[test]
fn formal_verify_crdt_semilattice() {
    let states: Vec<PortableProfileV1> = (0..8usize).map(|seed| {
        let mut st = PersistedState::default();
        st.theme_id = ["obsidian-ember", "paper-studio", "midnight-cobalt"][seed % 3].into();
        st.shader.id = ["liquid-glass", "aurora-curtains", "velvet-bokeh"][(seed / 2) % 3].into();
        st.volume = 0.25 + (seed % 3) as f32 * 0.25; st.muted = seed % 2 == 1;
        st.appearance.performance_mode = if seed % 2 == 0 { "eco" } else { "ultra" }.into();
        st.statsfm_token = format!("device-secret-{seed}");
        if seed & 1 != 0 { st.favorites.push(make_track("fav-1", "Song One", "Artist A", 200_000)); }
        if seed & 2 != 0 { st.favorites.push(make_track("fav-2", "Song Two", "Artist B", 210_000)); }
        if seed & 4 != 0 {
            st.playlists.push(Playlist { id: "pl-shared".into(), name: format!("Mix {seed}"), source: "local".into(), artwork_url: String::new(), tracks: vec![make_track("fav-1", "Song One", "Artist A", 200_000)], created_at: "2026-01-01T00:00:00Z".into(), updated_at_ms: 1000 + (seed as u64 % 3) * 100 });
        }
        let ts = 1000 + ((seed / 4) as u64 % 2) * 500;
        let mut p = PortableProfileV1::from_persisted(&st, ts);
        if seed == 5 || seed == 7 {
            let mut d = st; d.favorites.retain(|t| t.id != "fav-1"); d.playlists.retain(|x| x.id != "pl-shared");
            p.apply_local_mutation_in_place(&d, ts + 250);
        }
        p
    }).collect();
    let (n, now) = (states.len(), 9_999u64);
    for (i, a) in states.iter().enumerate() { assert_eq!(merge_portable_profiles(a, a, now).content_hash(), a.content_hash(), "idem {i}"); }
    for i in 0..n {
        for j in 0..n {
            let ab = merge_portable_profiles(&states[i], &states[j], now);
            assert_eq!(ab.content_hash(), merge_portable_profiles(&states[j], &states[i], now).content_hash(), "comm {i},{j}");
            for k in 0..n {
                let bc = merge_portable_profiles(&states[j], &states[k], now);
                assert_eq!(merge_portable_profiles(&ab, &states[k], now).content_hash(), merge_portable_profiles(&states[i], &bc, now).content_hash(), "assoc {i},{j},{k}");
            }
        }
    }
    let mut dev = PersistedState::default();
    dev.volume = 0.37; dev.muted = true; dev.appearance.performance_mode = "eco".into(); dev.statsfm_token = "local-only-secret".into();
    let app = states[3].apply_to_device_state(&dev);
    assert_eq!((app.volume, app.muted, app.appearance.performance_mode.as_str(), app.statsfm_token.as_str()), (0.37, true, "eco", "device-secret-3"));
}

#[test]
fn formal_verify_ssrf_cidr_lattice() {
    let v4s: &[[u8; 4]] = &[[0,0,0,0],[0,255,255,255],[10,0,0,1],[10,255,255,254],[100,64,0,1],[100,127,255,254],[127,0,0,1],[127,255,255,254],[169,254,169,254],[172,16,0,1],[172,31,255,254],[192,0,0,1],[192,0,2,1],[192,168,1,1],[198,18,0,1],[198,19,255,254],[198,51,100,1],[203,0,113,1],[224,0,0,1],[240,0,0,1],[255,255,255,255]];
    for &o in v4s {
        let ip = Ipv4Addr::from(o);
        let (hi, lo) = (u16::from_be_bytes([o[0], o[1]]), u16::from_be_bytes([o[2], o[3]]));
        assert!(is_private_or_local_ip(IpAddr::V4(ip)) && is_private_or_local_ip(IpAddr::V6(ip.to_ipv6_mapped()))
            && is_private_or_local_ip(IpAddr::V6(Ipv6Addr::new(0x0064, 0xff9b, 0, 0, 0, 0, hi, lo)))
            && is_private_or_local_ip(IpAddr::V6(Ipv6Addr::new(0x2002, hi, lo, 0, 0, 0, 0, 1))));
    }
    for s in ["::", "::1", "fe80::1", "fc00::1", "fd12:3456::1", "ff02::1", "2001:db8::1", "2001::1", "100::1"] { assert!(is_private_or_local_ip(s.parse().unwrap())); }
    for s in ["1.1.1.1", "8.8.8.8", "93.184.216.34", "2606:4700:4700::1111"] { assert!(!is_private_or_local_ip(s.parse().unwrap())); }
    for bad in ["http://localhost./secret", "http://sub.localhost./a", "https://metadata.google.internal/computeMetadata/v1/", "http://printer.local/status", "http://169.254.169.254/latest/meta-data/", "http://[::1]:8080/x", "ftp://example.com/file", "https://user:pass@example.com/x"] {
        assert!(validate_public_http_url(bad).is_err());
    }
    assert!(validate_public_http_url("https://example.com/audio.mp3").is_ok() && is_private_or_local_host("localhost."));
    for ok in ["http://[::1]:8787", "http://127.0.0.1:8787", "http://localhost:8787", "https://sync.example.com"] { assert!(validate_sync_server_url(ok).is_ok()); }
    for bad in ["https://169.254.169.254", "https://10.0.0.5", "http://sync.example.com"] { assert!(validate_sync_server_url(bad).is_err()); }
    let mut cache = HlsHostCache::new();
    assert!(!is_allowed_hls_host("evil.example.com", &cache) && is_allowed_hls_host("cf-hls-media.sndcdn.com", &cache));
    cache.insert("cdn.trusted-plugin.example".into());
    assert!(is_allowed_hls_host("cdn.trusted-plugin.example", &cache));
    assert!(should_forward_segment_auth("https://media.example.com/a/b.m3u8", "media.example.com") && !should_forward_segment_auth("https://media.example.com/a/b.m3u8", "evil.example.com"));
}

#[test]
fn formal_verify_rfc9110_content_range_and_lru() {
    assert_eq!((parse_content_range_bounds("bytes 0-1023/2048"), parse_content_range_bounds("bytes 0-0/1"), parse_content_range_bounds("bytes 10-20/*"), parse_content_range_total("bytes 0-99/1000")), (Some((0, 1023, Some(2048))), Some((0, 0, Some(1))), Some((10, 20, None)), Some(1000)));
    for bad in ["bytes 10-5/100", "bytes 0-100/100", "bytes 0-10/0", "bytes */100", "items 0-10/20", "bytes 0-99999999999999999999999/10", "bytes -1-10/20"] {
        assert_eq!(parse_content_range_bounds(bad), None);
    }
    let mut rng = Rng::new(0x9110_001);
    for _ in 0..1000 {
        let (a, b, t) = (rng.next_u64() % 10_000, rng.next_u64() % 10_000, rng.next_u64() % 10_000);
        let parsed = parse_content_range_bounds(&format!("bytes {a}-{b}/{t}"));
        assert_eq!(parsed, if a <= b && b < t { Some((a, b, Some(t))) } else { None });
    }
    for cap in [1usize, 3, 8] {
        let (mut lru, mut model): (BoundedLru<u64>, Vec<(String, u64)>) = (BoundedLru::with_capacity(cap), Vec::new());
        for step in 0..500u64 {
            let key = format!("k{}", rng.range(cap * 2 + 2));
            if rng.bool() {
                lru.insert_val(key.clone(), step); model.retain(|(k, _)| k != &key); model.push((key, step));
                if model.len() > cap { model.remove(0); }
            } else {
                let exp = model.iter().position(|(k, _)| k == &key).map(|pos| { let it = model.remove(pos); model.push(it.clone()); it.1 });
                assert_eq!(lru.get_cloned(&key), exp);
            }
            assert!(lru.len() <= cap && lru.len() == model.len());
        }
    }
}

#[test]
fn formal_verify_plugin_security_lattice() {
    for bad in ["", "ab", "UpperCase", "a..b", "../evil", "-dash", "a/b", "has space"] { assert!(validate_plugin_id(bad).is_err()); }
    assert!(validate_plugin_id("cadence.local-library").is_ok());
    for bad in ["", "/abs/path", "\\win\\abs", "../escape", "a/../b", "a/b/..", "C:foo", "C:\\foo", "nul", "CON", "CON.txt", "CON .txt", "PRN .json", "AUX...", "COM1 .js", "LPT9 .html", "dir/CON .txt", "a\0b.txt"] {
        assert!(validate_relative_subpath(bad).is_err());
    }
    assert!(validate_relative_subpath("app/index.html").is_ok() && validate_relative_subpath("console.js").is_ok());
    for (h, p, e) in [("api.example.com","*.example.com",true),("example.com","*.example.com",true),("badexample.com","*.example.com",false),("api.com","*.com",false),("anything.org","*.",false),("anything.org","*",false),("music.navidrome.org","music.navidrome.org",true)] {
        assert_eq!(host_matches_pattern(h, p), e);
    }
    let tmp = std::env::temp_dir().join(format!("cadence_formal_zip_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp);
    extract_zip_package(&build_zip_bytes(&[("manifest.json", br#"{"id":"test.ok"}"#, false, false), ("app/index.js", b"console.log('cadence');", true, false)]), &tmp.join("ok")).unwrap();
    assert_eq!(std::fs::read(tmp.join("ok/app/index.js")).unwrap(), b"console.log('cadence');");
    assert!(extract_zip_package(&build_zip_bytes(&[("manifest.json", b"hello", false, true)]), &tmp.join("bad_crc")).is_err());
    assert!(extract_zip_package(&build_zip_bytes(&[("../evil.txt", b"x", false, false)]), &tmp.join("slip")).is_err());
    assert!(extract_zip_package(&build_zip_bytes(&[("CON .txt", b"x", false, false)]), &tmp.join("dev")).is_err());
    let mut m = PluginManifest { schema_version: 1, id: "cadence.sample".into(), name: "Sample".into(), version: "1.0.0".into(), permissions: vec!["network".into()], allowed_hosts: vec!["api.example.com".into()], ..Default::default() };
    assert!(validate_manifest(&m).is_ok());
    m.permissions.push("root.shell".into());
    assert!(validate_manifest(&m).is_err());
    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn bench_hot_paths_rust() {
    let tmp = std::env::temp_dir().join(format!("cadence_bench_store_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp);
    let store = Store::open_at(tmp.join("state.json"));
    let mut st = PersistedState::default();
    st.statsfm_token = "secret-token-benchmark-value-12345".into(); st.accounts.soundcloud_token = "sc-oauth-benchmark-token-67890".into();
    for i in 0..50 { st.favorites.push(make_track(&format!("t{i}"), &format!("Track {i}"), "Artist", 210_000)); }
    store.save(st.clone()).unwrap();
    let t0 = Instant::now(); for _ in 0..500 { store.save(st.clone()).unwrap(); }
    let save_us = t0.elapsed().as_nanos() as f64 / 500_000.0;
    let _ = std::fs::remove_dir_all(&tmp);

    let mut big = PersistedState::default();
    for i in 0..200 { big.favorites.push(make_track(&format!("yt-{i:04}"), &format!("Song Title Number {i} (Official Audio)"), "ROSÉ & Bruno Mars", 215_000)); }
    for p in 0..10 { big.playlists.push(Playlist { id: format!("pl-{p}"), name: format!("Playlist {p}"), source: "local".into(), artwork_url: String::new(), tracks: big.favorites[p * 10..(p + 1) * 10].to_vec(), created_at: String::new(), updated_at_ms: 1_700_000_000_000 }); }
    let mut prof = PortableProfileV1::from_persisted(&big, 1_700_000_000_000);
    let (mut sink, mut chg, mut sum, mut fsum) = (0usize, 0usize, 0i64, 0u64);
    let t0 = Instant::now(); for _ in 0..500 { sink += prof.content_hash().len(); }
    let hash_us = t0.elapsed().as_nanos() as f64 / 500_000.0;
    let t0 = Instant::now(); for _ in 0..1000 { if prof.apply_local_mutation_in_place(&big, 1_700_000_000_001) { chg += 1; } }
    let noop_us = t0.elapsed().as_nanos() as f64 / 1_000_000.0;
    let titles = ["Blinding Lights (Official Music Video)", "ROSÉ & Bruno Mars - APT. (Remastered 2024)", "The Weekend (Funk Wav Remix) [Explicit]", "Bohemian Rhapsody - Remastered 2011", "Die With A Smile (feat. Bruno Mars) (Audio)"];
    let t0 = Instant::now(); for _ in 0..20_000 { for t in &titles { sink += clean_title(t).len() + fold_diacritics_lower(t).len(); } }
    let clean_us = t0.elapsed().as_nanos() as f64 / 20_000_000.0;
    let cands: Vec<Track> = (0..200).map(|i| make_track(&format!("c{i}"), if i % 10 == 0 { "Die With A Smile" } else { "Die With A Smile (Karaoke Instrumental Live)" }, if i % 5 == 0 { "Lady Gaga - Topic" } else { "Cover Band" }, 251_000 + i as u64 * 500)).collect();
    let t0 = Instant::now(); for _ in 0..500 { for c in &cands { sum += score_candidate("Die With A Smile", "Lady Gaga & Bruno Mars", 251_000, c) as i64; } }
    let score_us = t0.elapsed().as_nanos() as f64 / 500_000.0;
    let t0 = Instant::now();
    for _ in 0..50_000 {
        for s in ["Don&#039;t Stop Believin&#39; &amp; &quot;Journey&quot; &lt;Chords&gt; &#x2019;80s", "Plain ASCII string without any entities at all for fast path testing"] { sink += decode_html_entities(s).len(); }
        sink += clean_chord_title("Wonderwall (Acoustic Live Remaster)").len();
    }
    let ent_us = t0.elapsed().as_nanos() as f64 / 50_000_000.0;
    let mut ring = [0.0f32; 128]; for (i, s) in ring.iter_mut().enumerate() { *s = (2.0 * std::f32::consts::PI * 8.0 * i as f32 / 128.0).sin(); }
    let mut sm = [0.0f32; 64];
    let t0 = Instant::now(); for i in 0..50_000 { fsum += compute_64_bins(&ring, i & 127, &mut sm)[8] as u64; }
    let fft_us = t0.elapsed().as_nanos() as f64 / 50_000_000.0;
    println!("RUST_BENCH save={save_us:.2}us hash={hash_us:.2}us noop={noop_us:.2}us clean={clean_us:.2}us score={score_us:.2}us ent={ent_us:.2}us fft={fft_us:.2}us");
    assert!(sink > 0 && chg == 0 && sum != 0 && fsum > 0);
}
