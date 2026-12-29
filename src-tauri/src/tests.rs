use super::*;
use crate::models::{LinkedAccounts, PersistedState, Playlist, ProviderKind, ResolvedStream, Track};
use crate::store::Store;
use axum::{http::{header, HeaderMap, StatusCode}, response::IntoResponse, routing::get, Router};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

fn mk_tmp(tag: &str) -> PathBuf {
    static N: AtomicUsize = AtomicUsize::new(0);
    let p = std::env::temp_dir().join(format!("cadence-{tag}-{}-{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed)));
    let _ = std::fs::remove_dir_all(&p);
    std::fs::create_dir_all(&p).unwrap();
    p
}

fn mk_track(id: &str, title: &str, artist: &str, duration_ms: u64, provider: ProviderKind, sid: &str, platform: Option<&str>) -> Track {
    Track {
        id: id.into(), title: title.into(), artist: artist.into(), album: String::new(), duration_ms,
        artwork_url: String::new(), provider, source_id: sid.into(), external_url: String::new(), played_at: None, platform: platform.map(str::to_string),
    }
}

fn mk_stream(url: &str, mime: &str, is_hls: bool, provider: ProviderKind, auth: Option<&str>) -> ResolvedStream {
    ResolvedStream {
        url: url.into(), mime_type: mime.into(), bitrate: 128_000, is_hls, quality_label: "Test".into(),
        user_agent: "CadenceTest/1.0".into(), referer: None, auth_header: auth.map(str::to_string), provider, cached_at_epoch: 0, warmed_head: None,
    }
}

fn mk_pl(id: &str, name: &str, ts: u64, tracks: Vec<Track>) -> Playlist {
    Playlist { id: id.into(), name: name.into(), created_at: "2026-12-10T00:00:00Z".into(), updated_at_ms: ts, source: String::new(), artwork_url: String::new(), tracks }
}

struct ChildGuard(Child);
impl Drop for ChildGuard { fn drop(&mut self) { let _ = self.0.kill(); let _ = self.0.wait(); } }

fn spawn_sync_server(data_file: &Path) -> (ChildGuard, String) {
    let script = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join("sync-server").join("dev-server.mjs");
    assert!(script.exists(), "missing {:?}", script);
    let mut child = Command::new("node").arg(&script).env("PORT", "0").env("SYNC_DATA_FILE", data_file).env("SYNC_DISABLE_RATE_LIMIT", "1")
        .stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().expect("spawn sync-server");
    let stdout = child.stdout.take().unwrap();
    let guard = ChildGuard(child);
    let mut line = String::new();
    BufReader::new(stdout).read_line(&mut line).unwrap();
    let url = line.split_whitespace().find(|t| t.starts_with("http://127.0.0.1:")).unwrap().to_string();
    (guard, url)
}

fn live_client() -> Client {
    Client::builder().connect_timeout(Duration::from_secs(20)).read_timeout(Duration::from_secs(25)).tcp_nodelay(true)
        .tcp_keepalive(Duration::from_secs(30)).pool_max_idle_per_host(6).pool_idle_timeout(Duration::from_secs(120)).build().unwrap()
}

#[test]
fn test_official_music_filter_blocks_viral_live_and_ugc() {
    assert!(!providers::youtube::is_official_music_track("PUNDHUTNA REMBULAN (Live)", "Denny Caknan", "", 240_000, Some("MUSIC_VIDEO_TYPE_OMV"), None));
    assert!(!providers::youtube::is_official_music_track("MUSIK VIRAL ALA DRACIN! Dike Sabrina", "Sahli Himawan", "", 0, Some("MUSIC_VIDEO_TYPE_UGC"), None));
    assert!(!providers::youtube::is_official_music_track("AMNESIA - AJENG FEBRIA ft. OM NIRWANA", "Warna Warni Musik", "", 250_000, Some("MUSIC_VIDEO_TYPE_OMV"), None));
    assert!(!providers::youtube::is_official_music_track("Misery (Karaoke) (In the style of Maroon 5)", "2010s Karaoke Band", "", 218_000, Some("MUSIC_VIDEO_TYPE_ATV"), Some("misery")));
    assert!(providers::youtube::is_official_music_track("Stop The Wedding!", "Ashe", "The Girl Of Your Dreams", 200_000, Some("MUSIC_VIDEO_TYPE_ATV"), Some("stop the wedding")));
    assert!(providers::youtube::is_official_music_track("Misery", "Maroon 5", "Hands All Over", 217_000, Some("MUSIC_VIDEO_TYPE_ATV"), Some("misery")));
}

#[test]
fn test_matcher_prefers_studio_over_karaoke() {
    let mut studio = mk_track("1", "Get Lucky", "Daft Punk", 248_000, ProviderKind::Youtube, "x", None);
    studio.album = "Random Access Memories".into();
    let karaoke = mk_track("2", "Get Lucky (Karaoke Version)", "Karaoke Band", 245_000, ProviderKind::Youtube, "y", None);
    assert!(providers::score_candidate("Get Lucky", "Daft Punk", 248_000, &studio) > providers::score_candidate("Get Lucky", "Daft Punk", 248_000, &karaoke) + 50);
}

#[test]
fn test_jiosaavn_des_ecb_decrypt() {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use cipher::{block_padding::Pkcs7, BlockEncryptMut, KeyInit};
    let sample = "https://aac.saavncdn.com/123/test_96.mp4";
    let mut buf = [0u8; 64]; buf[..sample.len()].copy_from_slice(sample.as_bytes());
    let enc = ecb::Encryptor::<des::Des>::new_from_slice(b"38346591").unwrap().encrypt_padded_mut::<Pkcs7>(&mut buf, sample.len()).unwrap();
    assert_eq!(providers::jiosaavn::decrypt_media_url(&STANDARD.encode(enc)).unwrap(), "https://aac.saavncdn.com/123/test_320.mp4");
}

#[tokio::test]
#[ignore = "requires live external network"]
async fn test_statsfm_live_and_charts() {
    let client = Client::new();
    let charts = statsfm::fetch_global_charts(&client, 5).await.unwrap();
    assert!(!charts.is_empty() && charts.len() <= 5);
    let dash = statsfm::fetch_dashboard(&client, "https://stats.fm/user/sjoerd", "weeks", None).await.unwrap();
    assert!(dash.profile.custom_id.eq_ignore_ascii_case("sjoerd") && (!dash.top_tracks.is_empty() || !dash.recent.is_empty()));
}

#[tokio::test]
#[ignore = "requires live external network"]
async fn test_youtube_open_range_and_cascade_live() {
    let (client, accounts, cache, flight) = (Client::new(), LinkedAccounts::default(), providers::new_stream_cache(), crate::cache::SingleFlight::new());
    let mut swim = mk_track("sfm-test-swim", "SWIM", "BTS", 159_000, ProviderKind::StatsFm, "0", None); swim.album = "ARIRANG".into();
    let mut stream = providers::resolve_track_stream(&client, &swim, &cache, &flight, &accounts, true, None).await.unwrap();
    assert!(stream.url.starts_with("http"));
    let proxy = StreamProxyHandle::start(client.clone()).await.unwrap();
    if let Some(h) = stream.warmed_head.take() { proxy.seed_warmed_head(h).await; }
    let proxied = proxy.register_stream(stream.clone()).await;
    let resp = client.get(&proxied).header(reqwest::header::ORIGIN, "http://tauri.localhost").header(reqwest::header::RANGE, "bytes=0-").send().await.unwrap();
    assert!(matches!(resp.status().as_u16(), 200 | 206));
    assert_eq!(resp.headers().get("access-control-allow-origin").and_then(|v| v.to_str().ok()), Some("http://tauri.localhost"));
    if !stream.is_hls {
        let cont = client.get(&proxied).header(reqwest::header::RANGE, "bytes=98304-131071").send().await.unwrap();
        assert!(matches!(cont.status().as_u16(), 200 | 206));
    }
    let home = providers::youtube::fetch_home_feed(&client).await.unwrap();
    assert!(!home.shelves.is_empty());
    for t in home.shelves.iter().flat_map(|s| &s.tracks) {
        let low = t.title.to_lowercase();
        assert!(!low.contains("viral") && !low.contains("dracin") && !low.contains("(live)") && !t.album.to_lowercase().contains("views"));
    }
    let stw = providers::youtube::search_songs(&client, "stop the wedding", 6).await.unwrap();
    assert!(!stw.is_empty() && stw.iter().all(|t| !t.title.to_lowercase().contains("sped up") && !t.title.to_lowercase().contains("karaoke")));
    let mis = providers::youtube::search_songs(&client, "misery maroon 5", 6).await.unwrap();
    assert!(!mis.is_empty() && mis.iter().all(|t| !t.title.to_lowercase().contains("karaoke") && !t.artist.to_lowercase().contains("karaoke")));
    assert!(!providers::youtube::fetch_up_next(&client, "qZTVU04UOO4", 8).await.unwrap().is_empty());
}

#[tokio::test]
#[ignore = "requires live external network"]
async fn test_soundcloud_hls_proxy_and_user_library_live() {
    let (client, accounts) = (Client::new(), LinkedAccounts::default());
    let results = providers::soundcloud::search(&client, "HOME Resonance", 5, &accounts).await.unwrap();
    assert!(!results.is_empty());
    let stream = providers::soundcloud::resolve_audio_stream(&client, &results[0].source_id, &accounts).await.unwrap();
    let proxy = StreamProxyHandle::start(client.clone()).await.unwrap();
    let resp = client.get(proxy.register_stream(stream.clone()).await).send().await.unwrap();
    assert_eq!(resp.status().as_u16(), 200);
    if stream.is_hls {
        let m3u = resp.text().await.unwrap();
        assert!(m3u.contains("#EXTM3U") && m3u.contains("/hls-seg/"));
        let seg = client.get(m3u.lines().find(|l| l.starts_with("http://127.0.0.1")).unwrap()).send().await.unwrap();
        assert!(seg.status().as_u16() == 200 && seg.bytes().await.unwrap().len() > 2048);
    }
    let lib = providers::soundcloud::fetch_user_library(&client, "monstercat", &accounts).await.unwrap();
    assert!(!lib.username.is_empty() && (!lib.tracks.is_empty() || !lib.likes.is_empty()));
}

#[tokio::test]
#[ignore = "requires live external network"]
async fn test_spotify_import_and_lyrics_live() {
    let (client, accounts) = (Client::new(), LinkedAccounts::default());
    let pl = providers::import_playlist_url(&client, "https://open.spotify.com/album/4m2880jivSbbyEGAKfITCa", &accounts).await.unwrap();
    assert!(pl.source == "Spotify" && pl.tracks.len() >= 10);
    let lyr = lyrics::fetch_lyrics(&client, &crate::cache::RuntimeCaches::new().lyrics, "Get Lucky", "Daft Punk", None, None).await.unwrap();
    assert!(lyr.synced_lyrics.is_some() || lyr.plain_lyrics.is_some());
    assert!(!providers::radiobrowser::fetch_featured_stations(&client, 5).await.unwrap().is_empty());
}

#[tokio::test]
async fn test_proxy_range_206_and_cors() {
    let app = Router::new().route("/audio", get(|h: HeaderMap| async move {
        let data = b"0123456789ABCDEF";
        if h.get(header::RANGE).and_then(|v| v.to_str().ok()) == Some("bytes=0-3") {
            (StatusCode::PARTIAL_CONTENT, [(header::CONTENT_TYPE, "audio/mpeg"), (header::CONTENT_RANGE, "bytes 0-3/16"), (header::CONTENT_LENGTH, "4")], data[0..4].to_vec()).into_response()
        } else { (StatusCode::OK, data.to_vec()).into_response() }
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move { let _ = axum::serve(listener, app).await; });
    let client = Client::new();
    let proxy = StreamProxyHandle::start_allow_loopback_for_test(client.clone()).await.unwrap();
    let url = proxy.register_stream(mk_stream(&format!("http://127.0.0.1:{port}/audio"), "audio/mpeg", false, ProviderKind::Audius, None)).await;
    let res = client.get(&url).header(reqwest::header::ORIGIN, "http://tauri.localhost").header(reqwest::header::RANGE, "bytes=0-3").send().await.unwrap();
    assert_eq!((res.status().as_u16(), res.headers().get("access-control-allow-origin").and_then(|v| v.to_str().ok())), (206, Some("http://tauri.localhost")));
    assert_eq!(&res.bytes().await.unwrap()[..], b"0123");
    let opt = client.request(reqwest::Method::OPTIONS, &url).header(reqwest::header::ORIGIN, "http://tauri.localhost").header(reqwest::header::ACCESS_CONTROL_REQUEST_METHOD, "GET").header(reqwest::header::ACCESS_CONTROL_REQUEST_HEADERS, "range").send().await.unwrap();
    assert_eq!((opt.status().as_u16(), opt.headers().get("access-control-allow-origin").and_then(|v| v.to_str().ok()), opt.headers().get("access-control-allow-private-network")), (204, Some("http://tauri.localhost"), None));
    assert_eq!(client.head(&url).send().await.unwrap().status().as_u16(), 200);
}

#[test]
fn test_bug_regressions_unicode_url_ssrf_store() {
    assert_eq!((text_util::clean_title("İstanbul Night (Official Video)").as_str(), text_util::clean_title("İİİ Test (feat. Guest)").as_str()), ("İstanbul Night", "İİİ Test"));
    for s in ["Unstoppable", "Imagination", "Butterflies"] { assert_eq!(providers::youtube::extract_video_id(s), None); }
    assert_eq!(providers::youtube::extract_video_id("https://music.youtube.com/watch?v=4D7u5KF7SP8").as_deref(), Some("4D7u5KF7SP8"));
    assert_eq!(providers::youtube::extract_video_id("https://youtu.be/MV_3Dpw-BRY?si=abc").as_deref(), Some("MV_3Dpw-BRY"));
    for priv_h in ["127.0.0.1", "172.16.0.1", "172.31.255.254", "100.64.0.1", "[::ffff:127.0.0.1]", "fe80::1", "fd12:3456::1"] { assert!(stream_proxy::is_private_or_local_host(priv_h)); }
    assert!(!stream_proxy::is_private_or_local_host("172.32.0.1") && !stream_proxy::is_private_or_local_host("cf-hls-media.sndcdn.com"));
    assert_eq!((text_util::unix_secs_to_iso8601(0).as_str(), text_util::unix_secs_to_iso8601(1_704_067_200).as_str()), ("1970-01-01T00:00:00Z", "2024-01-01T00:00:00Z"));
    let tmp = mk_tmp("store").join("state.json");
    let store = Store::open_at(tmp.clone());
    let mut st = PersistedState::default(); st.volume = 0.42; st.theme_id = "cobalt-studio".into();
    store.save(st).unwrap();
    let re = Store::open_at(tmp.clone()).get();
    assert!((re.volume - 0.42).abs() < 1e-5 && re.theme_id == "cobalt-studio");
    std::fs::write(&tmp, r#"{"themeId":"kyoto-moss","shader":{"id":"silk-folds"}}"#).unwrap();
    let part = Store::open_at(tmp.clone()).get();
    assert_eq!((part.theme_id.as_str(), part.shader.id.as_str(), part.shader.frost), ("kyoto-moss", "silk-folds", 18));
    let _ = std::fs::remove_dir_all(tmp.parent().unwrap());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires live external network"]
async fn test_fast_streaming_search_and_cache_live() {
    let (client, accounts, caches) = (live_client(), LinkedAccounts::default(), crate::cache::RuntimeCaches::new());
    let res = providers::search_streaming(&client, &caches.search, "the weeknd", Some("all"), &accounts, |_| {}).await.unwrap();
    let res2 = providers::search_streaming(&client, &caches.search, "coldplay", Some("all"), &accounts, |_| {}).await.unwrap();
    assert!(!res.is_empty() && !res2.is_empty());
    let t = Instant::now();
    let cached = providers::search(&client, &caches.search, "the weeknd", Some("all"), &accounts).await.unwrap();
    assert!(cached.len() == res.len() && t.elapsed().as_millis() < 25);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_single_flight_and_warm_head_and_artwork_lru() {
    let sf = crate::cache::SingleFlight::new();
    let calls = Arc::new(AtomicUsize::new(0));
    let tasks: Vec<_> = (0..4).map(|_| {
        let (s, c) = (sf.clone(), Arc::clone(&calls));
        tokio::spawn(async move { match s.enter("sf-test-key") {
            crate::cache::FlightSlot::Leader(_g) => { c.fetch_add(1, Ordering::SeqCst); tokio::time::sleep(Duration::from_millis(45)).await; }
            crate::cache::FlightSlot::Follower(rx) => crate::cache::SingleFlight::wait_done(rx).await,
        }})
    }).collect();
    for t in tasks { let _ = t.await; }
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(stream_proxy::test_artwork_lru_helper(), (stream_proxy::MAX_ARTWORK_CACHE_ENTRIES, true));

    let payload: Vec<u8> = (0..(260 * 1024)).map(|i| (i % 251) as u8).collect();
    let (p_arc, hits) = (Arc::new(payload.clone()), Arc::new(AtomicUsize::new(0)));
    let (pc, hc) = (Arc::clone(&p_arc), Arc::clone(&hits));
    let app = Router::new().route("/audio", get(move |h: HeaderMap| {
        let (data, hits) = (Arc::clone(&pc), Arc::clone(&hc));
        async move {
            hits.fetch_add(1, Ordering::SeqCst);
            let total = data.len();
            if let Some(r) = h.get(header::RANGE).and_then(|v| v.to_str().ok()) {
                let mut it = r.trim_start_matches("bytes=").split('-');
                let s: usize = it.next().and_then(|x| x.parse().ok()).unwrap_or(0);
                let e: usize = it.next().filter(|x| !x.is_empty()).and_then(|x| x.parse().ok()).unwrap_or(total - 1).min(total - 1);
                let slice = data[s..=e].to_vec();
                (StatusCode::PARTIAL_CONTENT, [(header::CONTENT_TYPE, "audio/mp4".to_string()), (header::ACCEPT_RANGES, "bytes".into()), (header::CONTENT_RANGE, format!("bytes {s}-{e}/{total}")), (header::CONTENT_LENGTH, slice.len().to_string())], slice).into_response()
            } else { (StatusCode::OK, [(header::CONTENT_TYPE, "audio/mp4".to_string()), (header::ACCEPT_RANGES, "bytes".into())], (*data).clone()).into_response() }
        }
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { let _ = axum::serve(listener, app).await; });
    let client = Client::new();
    let proxy = StreamProxyHandle::start_allow_loopback_for_test(client.clone()).await.unwrap();
    let spec = mk_stream(&format!("http://{addr}/audio"), "audio/mp4", false, ProviderKind::Youtube, None);
    assert!(proxy.warm_stream_head(&spec).await && hits.load(Ordering::SeqCst) == 1);
    let url = proxy.register_stream(spec).await;
    let r1 = client.get(&url).header(reqwest::header::RANGE, "bytes=0-").send().await.unwrap();
    assert!(r1.status().as_u16() == 206 && hits.load(Ordering::SeqCst) == 1);
    let p1 = r1.bytes().await.unwrap(); assert_eq!(p1.len(), 96 * 1024);
    let r2 = client.get(&url).header(reqwest::header::RANGE, format!("bytes={}-", p1.len())).send().await.unwrap();
    assert_eq!(r2.status().as_u16(), 206);
    let mut comb = p1.to_vec(); comb.extend_from_slice(&r2.bytes().await.unwrap());
    assert_eq!(comb, payload);
}

#[test]
fn test_chords_ug_ranking_applicature_guitaretab_and_state_compat() {
    let ug = serde_json::json!({"store":{"page":{"data":{"results":[
        {"id":124395,"song_name":"With A Smile","artist_name":"Eraserheads","type":"Chords","rating":4.86,"votes":612,"tab_url":"https://tabs.ultimate-guitar.com/tab/eraserheads/with-a-smile-chords-124395"},
        {"id":5389398,"song_name":"Die With A Smile","artist_name":"Lady Gaga","type":"Chords","rating":4.87,"votes":2889,"tab_url":"https://tabs.ultimate-guitar.com/tab/lady-gaga/die-with-a-smile-chords-5389398"},
        {"id":9999999,"song_name":"Die With A Smile","artist_name":"Lady Gaga","type":"Bass Tabs","rating":5.0,"votes":5000,"tab_url":"https://tabs.ultimate-guitar.com/tab/lady-gaga/die-with-a-smile-bass-9999999"}
    ]}}}});
    let r = chords::rank_ug_search_results(&ug, "Die With A Smile", "Lady Gaga, Bruno Mars", false);
    assert!(r.len() == 1 && r[0].version.artist == "Lady Gaga" && r[0].version.title == "Die With A Smile");
    let hymn = serde_json::json!({"store":{"page":{"data":{"results":[{"id":277200,"song_name":"Joy To The World","artist_name":"Misc Christmas","type":"Chords","rating":4.81,"votes":2429,"tab_url":"https://tabs.ultimate-guitar.com/tab/misc-christmas/joy-to-the-world-chords-277200"}]}}}});
    let hr = chords::rank_ug_search_results(&hymn, "Joy To The World", "Pentatonix", false);
    assert!(hr.len() == 1 && hr[0].version.artist == "Misc Christmas");
    let tab = serde_json::json!({"store":{"page":{"data":{"tab":{"artist_name":"Misc Christmas","song_name":"Joy To The World","rating":4.81,"votes":2429},"tab_view":{"meta":{"tonality":"G","capo":2,"tuning":{"value":"E A D G B E"}},"wiki_tab":{"content":"[Verse 1]\n[tab][ch]G[/ch]  [ch]D[/ch]\nJoy to the world[/tab]"},"applicature":{"C":[{"frets":[0,1,0,2,3,-1],"fingers":[0,1,0,2,3,0],"fret":0,"listCapos":[]}]}}}}}});
    let parsed = chords::parse_ug_tab_page(&tab, "https://tabs.ultimate-guitar.com/tab/misc-christmas/joy-to-the-world-chords-277200", "cover", vec![]).unwrap();
    assert_eq!((parsed.key.as_deref(), parsed.capo, &parsed.voicings["C"][0].frets, &parsed.voicings["C"][0].fingers), (Some("G"), 2, &vec![-1,3,2,0,1,0], &vec![0,3,2,0,1,0]));

    let gt = chords::parse_guitaretab_html(r#"<pre><span class="js-tab-row">Capo on 2</span><div class="js-text-tab"><span class="js-tab-row"><span class="gt-chord">Em7</span>      <span class="gt-chord">G</span></span><span class="js-tab-row">Today is gonna be the day</span></div></pre>"#, "Wonderwall", "Oasis", "https://www.guitaretab.com/o/oasis/274688.html", "exact", vec![]).unwrap();
    assert!(gt.capo == 2 && gt.content.contains("[tab][ch]Em7[/ch]      [ch]G[/ch]\nToday is gonna be the day[/tab]"));

    let ce_s = r#"<div class="song-title-singers"><a href="https://chordseasy.com/song/37791/die-with-a-smile/?s=1" class="song-title">Die With a Smile</a><span class="song-singers"> - <a class="author-item">Bruno Mars</a>, <a class="author-item">Lady Gaga</a></span></div><div class="song-title-singers"><a href="https://chordseasy.com/song/29746/normal/?s=1" class="song-title">Normal</a><span class="song-singers"> - <a class="author-item">Sasha Sloan</a></span></div>"#;
    let ce_sm = chords::rank_chordseasy_search_html(ce_s, "Die With A Smile", "Lady Gaga, Bruno Mars", false);
    assert!(ce_sm.len() == 1 && ce_sm[0].version.url == "https://chordseasy.com/song/37791/die-with-a-smile/" && ce_sm[0].match_confidence == "exact");
    assert!(chords::rank_chordseasy_search_html(ce_s, "NORMAL", "BTS", false).is_empty());
    let ce_p = chords::parse_chordseasy_html(r#"<a class="song-key-badge" data-key="Em7"></a><div id="song-lyric"><div class="pre"><div class="song-lyric-note"><div class="chord_lyric_line"><span class="hopamchuan_lyric">Tone: </span><span class="hopamchuan_chord_inline"><i>[</i><span class="hopamchuan_chord">Em7</span><i>]</i></span></div></div><div class="chord_lyric_line text_only">(Put lyrics and chords here)</div><div class="chord_lyric_line text_only">Capo 2</div><div class="chord_lyric_line text_only">Verse 1</div><div class="chord_lyric_line"><span class="hopamchuan_lyric">You&#039;re my </span><span class="hopamchuan_chord_inline"><i>[</i><span class="hopamchuan_chord">Em7</span><i>]</i></span><span class="hopamchuan_lyric falling_chars_before">wonder</span><span class="hopamchuan_chord_inline"><i>[</i><span class="hopamchuan_chord">Cadd9</span><i>]</i></span><span class="hopamchuan_lyric falling_chars_after">wonder</span><span class="hopamchuan_lyric">wall.</span></div></div></div>"#, "Wonderwall", "Oasis", "https://chordseasy.com/song/28022/wonderwall/", "exact", vec![]).unwrap();
    assert!(ce_p.key.as_deref() == Some("Em7") && ce_p.capo == 2 && ce_p.content.contains("[Verse 1]") && ce_p.content.contains("You're my [Em7]wonder[Cadd9]wall.") && !ce_p.content.contains("wonderwonder") && !ce_p.content.contains("Put lyrics and chords here"));

    let gg_r = chords::rank_gitagram_search_html(r#"<tr><td><a href="https://www.gitagram.com/chords/wonderwall-oasis/"> <span class="title is-6">Wonderwall</span></a><br /><span class="subtitle is-6">&#8227; Oasis</span></td><td><span class="title is-7">Chords</span></td></tr>"#, "Wonderwall", "Oasis", false);
    assert!(gg_r.len() == 1 && gg_r[0].version.artist == "Oasis");
    let gg_p = chords::parse_gitagram_html("<pre data-key=\"G\">\n[Verse 1]\nEm       G\nToday is gonna be the day\n</pre>", "Wonderwall", "Oasis", "https://www.gitagram.com/chords/wonderwall-oasis/", "exact", vec![]).unwrap();
    assert!(gg_p.key.as_deref() == Some("G") && gg_p.content.contains("Em       G"));

    for ok in ["https://tabs.ultimate-guitar.com/tab/oasis/wonderwall-chords-39144", "https://chordseasy.com/song/28022/wonderwall/", "https://www.gitagram.com/chords/wonderwall-oasis/"] { assert!(chords::validate_chord_url(ok).is_ok()); }
    for bad in ["http://127.0.0.1/secret", "https://evil.example.com/tab"] { assert!(chords::validate_chord_url(bad).is_err()); }
    let leg: PersistedState = serde_json::from_str(r#"{"themeId":"obsidian-ember"}"#).unwrap();
    assert_eq!((leg.lyrics_chords.enabled, leg.lyrics_chords.instrument.as_str(), leg.lyrics_chords.pitch_mode.as_str()), (false, "guitar", "capo"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_feather_removal_ssrf_hls_purge_lyrics_and_disabled_providers() {
    let dir = mk_tmp("ram");
    let sp = dir.join("state.json");
    std::fs::write(&sp, r#"{"themeId":"kyoto-moss","appearance":{"performanceMode":"feather","ramProfileMigrated":true}}"#).unwrap();
    let s1 = Store::open_at(sp.clone());
    let mut mig = s1.get();
    assert!(mig.appearance.performance_mode == "balanced" && std::fs::read_to_string(&sp).unwrap().contains("\"performanceMode\":\"balanced\""));
    mig.appearance.performance_mode = "ultra".into(); s1.save(mig).unwrap();
    assert_eq!(Store::open_at(sp).get().appearance.performance_mode, "ultra");
    let _ = std::fs::remove_dir_all(&dir);

    #[cfg(target_os = "windows")]
    {
        let a = webview_browser_args();
        assert!(a.contains("--enable-features=NetworkServiceInProcess") && a.contains("--max-old-space-size=1024") && a.contains("--media-cache-size=67108864"));
        for bad in ["--renderer-process-limit=1", "--memory-reducer", "--optimize-for-size", "--disable-gpu-shader-disk-cache", "--single-process", "--in-process-gpu", "--disable-gpu ", "--disable-webgl", "--use-gl=disabled", "--lite-mode"] { assert!(!a.contains(bad)); }
    }
    assert!(stream_proxy::validate_public_http_url("https://aac.saavncdn.com/123/test_320.mp4").is_ok());
    for bad in ["http://127.0.0.1:8080/internal", "http://localhost/secret", "http://192.168.1.10/audio.mp3", "http://169.254.169.254/latest/meta-data", "file:///C:/Windows/win.ini"] { assert!(stream_proxy::validate_public_http_url(bad).is_err()); }

    let client = Client::new();
    let proxy = StreamProxyHandle::start(client.clone()).await.unwrap();
    let blk = proxy.register_stream(mk_stream("http://127.0.0.1:9/secret", "audio/mpeg", false, ProviderKind::Radio, None)).await;
    assert_eq!(client.get(&blk).send().await.unwrap().status().as_u16(), 403);
    let _ = proxy.register_stream(mk_stream("https://cf-hls-media.sndcdn.com/playlist.m3u8", "application/vnd.apple.mpegurl", true, ProviderKind::Soundcloud, None)).await;
    proxy.state.hls_hosts.write().await.insert("stream.radio-cdn.example".into());
    proxy.purge_caches().await;
    assert!(proxy.state.hls_hosts.read().await.contains("stream.radio-cdn.example"));
    proxy.state.registry.write().await.map.clear();
    proxy.purge_caches().await;
    assert!(proxy.state.hls_hosts.read().await.is_empty());

    assert!(!lyrics::matches_artist_item(&serde_json::json!({"artistName":"","trackName":"Some Track"}), "daft punk"));
    let valid = serde_json::json!({"artistName":"Daft Punk","trackName":"Get Lucky"});
    assert!(lyrics::matches_artist_item(&valid, "daft punk") && !lyrics::matches_title_item(&valid, "") && lyrics::matches_title_item(&valid, "get lucky"));
    let mut acc = LinkedAccounts::default(); acc.disabled_providers = vec!["youtube".into(), "radio".into()];
    assert!(!providers::should_try_direct_provider(ProviderKind::Youtube, &acc) && providers::should_try_direct_provider(ProviderKind::Soundcloud, &acc) && providers::should_try_direct_provider(ProviderKind::Radio, &acc));

    let sf = crate::cache::SingleFlight::new();
    let (tx, rx) = tokio::sync::oneshot::channel();
    let sf_l = sf.clone();
    let leader = tokio::spawn(async move { let _g = sf_l.enter("cancel-key"); let _ = tx.send(()); tokio::time::sleep(Duration::from_secs(30)).await; });
    let _ = rx.await;
    let crate::cache::FlightSlot::Follower(done_rx) = sf.enter("cancel-key") else { panic!("expected follower"); };
    leader.abort(); let _ = leader.await;
    assert!(tokio::time::timeout(Duration::from_millis(200), crate::cache::SingleFlight::wait_done(done_rx)).await.is_ok() && matches!(sf.enter("cancel-key"), crate::cache::FlightSlot::Leader(_)));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires live external network"]
async fn test_fetch_chords_live_accuracy() {
    let client = Client::builder().connect_timeout(Duration::from_secs(10)).read_timeout(Duration::from_secs(14)).build().unwrap();
    let has = |c: &str, s: &str| c.contains(&format!("[ch]{s}[/ch]")) || c.contains(&format!("[{s}]")) || c.split_whitespace().any(|t| t == s);
    let cc = crate::cache::RuntimeCaches::new().chords;
    let joy = chords::fetch_chords(&client, &cc, "Joy To The World", "Pentatonix", None, None).await.unwrap();
    assert!(((has(&joy.content, "G") && has(&joy.content, "D") && has(&joy.content, "C")) || (has(&joy.content, "C") && has(&joy.content, "F") && has(&joy.content, "G"))) && joy.content.to_ascii_lowercase().contains("joy to the"));
    let smile = chords::fetch_chords(&client, &cc, "Die With A Smile", "Lady Gaga, Bruno Mars", None, None).await.unwrap();
    assert!(smile.artist.to_ascii_lowercase().contains("lady gaga") && has(&smile.content, "Amaj7") && has(&smile.content, "Dmaj7"));
    let ww = chords::fetch_chords(&client, &cc, "Wonderwall (Remastered)", "Oasis", None, None).await.unwrap();
    assert!(ww.capo == 2 && has(&ww.content, "Em7") && has(&ww.content, "Dsus4"));
    let sw = chords::fetch_chords(&client, &cc, "SWIM", "BTS", None, None).await.unwrap();
    assert!(sw.artist.to_ascii_lowercase().contains("bts") && (has(&sw.content, "Dmaj7") || has(&sw.content, "Gbm")));
    match chords::fetch_chords(&client, &cc, "NORMAL", "BTS", None, None).await {
        Ok(c) => assert!(c.artist.to_ascii_lowercase().contains("bts")),
        Err(e) => assert!(!e.contains("http://") && !e.contains("https://") && !e.contains("error sending request")),
    }
}

#[test]
fn test_v121_matcher_word_boundaries_and_strict_lyrics() {
    for w in ["Alive", "Deliver", "Discover", "Recovery"] {
        let s = providers::score_candidate(w, "Artist A", 210_000, &mk_track("s", w, "Artist A", 210_000, ProviderKind::Youtube, "v", None));
        let l = providers::score_candidate(w, "Artist A", 210_000, &mk_track("l", &format!("{w} (Live)"), "Artist A", 210_000, ProviderKind::Youtube, "v", None));
        let c = providers::score_candidate(w, "Artist A", 210_000, &mk_track("c", &format!("{w} (Cover)"), "Artist A", 210_000, ProviderKind::Youtube, "v", None));
        assert!(s >= 120 && s > l + 40 && s > c + 40);
    }
    let unrel = vec![serde_json::json!({"trackName":"Completely Different Song","artistName":"BTS","duration":180.0,"syncedLyrics":"[00:01.00] Wrong"}), serde_json::json!({"trackName":"Random Remix","artistName":"Other","duration":180.0,"plainLyrics":"Wrong"})];
    assert!(lyrics::select_best_lrclib_candidate(&unrel, "NORMAL", "BTS", Some(178_000)).is_none());
    let mixed = vec![
        serde_json::json!({"trackName":"NORMAL","artistName":"Other Band","duration":178.0,"syncedLyrics":"[00:01.00] Cover"}),
        serde_json::json!({"trackName":"NORMAL","artistName":"BTS","duration":240.0,"plainLyrics":"Plain only"}),
        serde_json::json!({"trackName":"NORMAL","artistName":"BTS","duration":179.0,"syncedLyrics":"[00:01.00] Exact synced"}),
    ];
    let (picked, hi) = lyrics::select_best_lrclib_candidate(&mixed, "NORMAL", "BTS", Some(178_000)).unwrap();
    assert!(hi && picked["syncedLyrics"].as_str() == Some("[00:01.00] Exact synced"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_v121_proxy_ssrf_redirect_warmed_head_hls_fifo_auth_and_yt_retries() {
    let mut hc = stream_proxy::HlsHostCache::new();
    for i in 0..32 { hc.insert(format!("cdn-{i}.sndcdn.com")); }
    hc.insert("cdn-0.sndcdn.com".into()); hc.insert("cdn-32.sndcdn.com".into());
    assert!(hc.len() == 32 && hc.contains("cdn-0.sndcdn.com") && hc.contains("cdn-32.sndcdn.com") && !hc.contains("cdn-1.sndcdn.com"));

    let (sec_h, yth, ytab, up_h) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let rt = format!("http://127.0.0.1:{}/secret", addr.port());
    let (sc, yh, ya, uc) = (Arc::clone(&sec_h), Arc::clone(&yth), Arc::clone(&ytab), Arc::clone(&up_h));
    let app = Router::new()
        .route("/redir", get(move || { let t = rt.clone(); async move { (StatusCode::FOUND, [(header::LOCATION, t)]).into_response() } }))
        .route("/secret", get(move || { let c = Arc::clone(&sc); async move { c.fetch_add(1, Ordering::SeqCst); (StatusCode::OK, [(header::CONTENT_TYPE, "audio/mpeg")], b"SECRET".to_vec()).into_response() } }))
        .route("/hls-seg-auth", get(|h: HeaderMap| async move { if h.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()) == Some("OAuth secret-go-token") { (StatusCode::OK, [(header::CONTENT_TYPE, "video/MP2T")], b"SEGMENT_BYTES_OK".to_vec()).into_response() } else { (StatusCode::UNAUTHORIZED, "missing").into_response() } }))
        .route("/warmed-upstream", get(move || { let c = Arc::clone(&uc); async move { c.fetch_add(1, Ordering::SeqCst); (StatusCode::OK, b"FALLBACK".to_vec()).into_response() } }))
        .route("/yt-hard", axum::routing::post(move || { let c = Arc::clone(&yh); async move { c.fetch_add(1, Ordering::SeqCst); axum::Json(serde_json::json!({"playabilityStatus":{"status":"LOGIN_REQUIRED","reason":"Sign in to confirm your age"}})) } }))
        .route("/yt-ab", axum::routing::post(move || { let c = Arc::clone(&ya); async move { c.fetch_add(1, Ordering::SeqCst); axum::Json(serde_json::json!({"playabilityStatus":{"status":"OK"},"streamingData":{}})) } }));
    tokio::spawn(async move { let _ = axum::serve(listener, app).await; });

    let ssrf_c = Client::builder().resolve("public.cadence.test", addr).build().unwrap();
    let prod = StreamProxyHandle::start(ssrf_c).await.unwrap();
    let redir_u = prod.register_stream(mk_stream(&format!("http://public.cadence.test:{}/redir", addr.port()), "audio/mpeg", false, ProviderKind::Radio, None)).await;
    let plain = Client::new();
    assert_eq!(plain.get(&redir_u).send().await.unwrap().status().as_u16(), 403);
    let art_u = format!("{}/artwork?url={}", prod.base_url, url::form_urlencoded::byte_serialize(format!("http://public.cadence.test:{}/redir", addr.port()).as_bytes()).collect::<String>());
    assert_eq!(plain.get(&art_u).send().await.unwrap().status().as_u16(), 403);

    let lb = StreamProxyHandle::start_allow_loopback_for_test(plain.clone()).await.unwrap();
    let wu = format!("http://{addr}/warmed-upstream");
    let hb: Vec<u8> = (0u8..128).collect();
    assert!(lb.seed_warmed_head(stream_proxy::WarmedHead { url: wu.clone(), content_type: "audio/mp4".into(), bytes: hb.clone(), total_len: Some(4096), cached_at_secs: SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs() }).await);
    let rw = lb.register_stream(mk_stream(&wu, "audio/mp4", false, ProviderKind::Youtube, None)).await;
    let r1 = plain.get(&rw).header(reqwest::header::RANGE, "bytes=0-").send().await.unwrap();
    assert_eq!((r1.status().as_u16(), r1.headers().get("content-range").and_then(|v| v.to_str().ok())), (206, Some("bytes 0-127/4096")));
    assert_eq!(r1.bytes().await.unwrap().as_ref(), &hb[..]);
    let r2 = plain.get(&rw).header(reqwest::header::RANGE, "bytes=0-15").send().await.unwrap();
    assert_eq!((r2.status().as_u16(), r2.headers().get("content-range").and_then(|v| v.to_str().ok())), (206, Some("bytes 0-15/4096")));
    assert!(r2.bytes().await.unwrap().as_ref() == &hb[0..=15] && up_h.load(Ordering::SeqCst) == 0);

    let hls_u = lb.register_stream(mk_stream(&format!("http://{addr}/playlist.m3u8"), "application/vnd.apple.mpegurl", true, ProviderKind::Soundcloud, Some("OAuth secret-go-token"))).await;
    let tok = hls_u.split("/hls/").nth(1).unwrap().split('/').next().unwrap();
    let seg_t: String = url::form_urlencoded::byte_serialize(format!("http://{addr}/hls-seg-auth").as_bytes()).collect();
    let seg_r = plain.get(format!("{}/hls-seg/{tok}?u={seg_t}", lb.base_url)).send().await.unwrap();
    assert!(seg_r.status().as_u16() == 200 && seg_r.bytes().await.unwrap().as_ref() == b"SEGMENT_BYTES_OK");

    let acc = LinkedAccounts::default();
    assert!(providers::youtube::resolve_audio_stream_at_endpoint(&plain, &format!("http://{addr}/yt-hard"), "dQw4w9WgXcQ", &acc).await.is_err() && yth.load(Ordering::SeqCst) == 1);
    assert!(providers::youtube::resolve_audio_stream_at_endpoint(&plain, &format!("http://{addr}/yt-ab"), "dQw4w9WgXcQ", &acc).await.is_err() && ytab.load(Ordering::SeqCst) == 3);

    let lc = crate::cache::RuntimeCaches::new().lyrics;
    assert!(lyrics::fetch_lyrics(&plain, &lc, "   ", "BTS", None, None).await.unwrap_err().starts_with(lyrics::LYRICS_NOT_FOUND_PREFIX));
    let dead = Client::builder().resolve("lrclib.net", std::net::SocketAddr::from(([127,0,0,1], 1))).connect_timeout(Duration::from_millis(250)).build().unwrap();
    assert!(!lyrics::fetch_lyrics(&dead, &lc, "NORMAL", "BTS", None, None).await.unwrap_err().starts_with(lyrics::LYRICS_NOT_FOUND_PREFIX));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires live external network"]
async fn test_v121_normal_by_bts_live_stream_and_synced_lyrics() {
    let (client, sc, acc, caches) = (live_client(), live_client(), LinkedAccounts::default(), crate::cache::RuntimeCaches::new());
    let mut tr = mk_track("sfm-live-normal-bts", "NORMAL", "BTS", 178_000, ProviderKind::StatsFm, "0", None); tr.album = "ARIRANG".into();
    let t0 = Instant::now();
    let (sr, lr) = tokio::join!(providers::resolve_track_stream_with_gen(&client, &sc, &tr, &caches.streams, &caches.resolve_flight, &acc, true, None, None), lyrics::fetch_lyrics(&client, &caches.lyrics, "NORMAL", "BTS", Some("ARIRANG"), Some(178_000)));
    let (mut st, lyr) = (sr.unwrap(), lr.unwrap());
    assert!(lyr.synced_lyrics.is_some() && t0.elapsed().as_millis() < 55_000);
    let proxy = StreamProxyHandle::start(sc).await.unwrap();
    if let Some(h) = st.warmed_head.take() { proxy.seed_warmed_head(h).await; }
    let r = client.get(proxy.register_stream(st).await).header(reqwest::header::RANGE, "bytes=0-").send().await.unwrap();
    assert!(matches!(r.status().as_u16(), 200 | 206));
}

#[test]
fn test_v122_bug_predator_regressions() {
    assert!(!providers::youtube::is_hard_unplayable_response("LOGIN_REQUIRED", "Sign in to confirm you’re not a bot"));
    assert!(!providers::youtube::is_hard_unplayable_response("LOGIN_REQUIRED", "Sign in to confirm you're not a bot"));
    assert!(providers::youtube::is_hard_unplayable_response("LOGIN_REQUIRED", "Sign in to confirm your age") && providers::youtube::is_hard_unplayable_response("UNPLAYABLE", "Video unavailable"));
    let remix = [serde_json::json!({"trackName":"The Weekend - Funk Wav Remix","artistName":"SZA, Calvin Harris, Funk Wav","duration":171.0,"syncedLyrics":"[00:10.00] You say you got a girl"})];
    let (hit, hi) = lyrics::select_best_lrclib_candidate(&remix, "The Weekend (Funk Wav Remix)", "SZA, Calvin Harris", Some(171_000)).unwrap();
    assert!(hi && hit["trackName"] == "The Weekend - Funk Wav Remix");
    assert_eq!((text_util::clean_title("Bohemian Rhapsody - Remastered 2011").as_str(), text_util::base_title_without_version("The Weekend (Funk Wav Remix)").as_str()), ("Bohemian Rhapsody", "The Weekend"));
    assert!(lyrics::select_best_lrclib_candidate(&[serde_json::json!({"trackName":"APT","artistName":"ROSÉ, Bruno Mars","duration":170.0,"syncedLyrics":"[00:05.00] Apateu"})], "APT.", "ROSE, Bruno Mars", Some(170_000)).is_some());
    assert!(lyrics::select_best_lrclib_candidate(&[serde_json::json!({"trackName":"Home","artistName":"Michael Bublé","duration":225.0,"syncedLyrics":"[00:10.00] Another summer day"})], "Home", "BTS", Some(234_000)).is_none());
    let ko = mk_track("js-ko", "The Weekend (Originally Performed by SZA) [Instrumental]", "Karaoke Band", 171_000, ProviderKind::Jiosaavn, "x", None);
    let sc = mk_track("sc-real", "The Weekend (Funk Wav Remix)", "SZA", 171_000, ProviderKind::Soundcloud, "id:123", None);
    assert!(providers::score_candidate("The Weekend (Funk Wav Remix)", "SZA", 171_000, &ko) < 0 && providers::score_candidate("The Weekend (Funk Wav Remix)", "SZA", 171_000, &sc) > 100);
    assert!(providers::youtube::is_official_music_track("Reverberation", "The 13th Floor Elevators", "Easter Everywhere", 180_000, Some("MUSIC_VIDEO_TYPE_ATV"), None));
    assert!(!providers::youtube::is_official_music_track("The Weekend (Slowed + Reverb)", "Random User", "", 180_000, None, None));
    assert!(stream_proxy::should_forward_segment_auth("https://cf-hls-media.sndcdn.com/playlist.m3u8", "cf-hls-media.sndcdn.com") && stream_proxy::should_forward_segment_auth("https://cf-hls-media.sndcdn.com/playlist.m3u8", "api-v2.soundcloud.com") && !stream_proxy::should_forward_segment_auth("https://cf-hls-media.sndcdn.com/playlist.m3u8", "d12345.cloudfront.net"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires live external network"]
async fn test_v122_ten_track_playback_and_lyrics_stress_live() {
    let (client, accounts, cache) = (live_client(), LinkedAccounts::default(), providers::new_stream_cache());
    let suite = [("The Weekend (Funk Wav Remix)","SZA, Calvin Harris",ProviderKind::Youtube,"JPorwNZZoY4",171_000u64),("Blinding Lights","The Weeknd",ProviderKind::Youtube,"4NRXx6U8ABQ",200_000),("Die With A Smile","Lady Gaga, Bruno Mars",ProviderKind::Youtube,"kPa7bsKwL-c",251_000),("APT.","ROSÉ, Bruno Mars",ProviderKind::Youtube,"ekr2nIex040",170_000),("Bohemian Rhapsody - Remastered 2011","Queen",ProviderKind::StatsFm,"0",354_000),("Get Lucky","Daft Punk",ProviderKind::Spotify,"Get Lucky Daft Punk",248_000),("Nights","Frank Ocean",ProviderKind::StatsFm,"0",307_000),("Levitating","Dua Lipa",ProviderKind::StatsFm,"0",203_000),("Starboy","The Weeknd, Daft Punk",ProviderKind::StatsFm,"0",230_000),("As It Was","Harry Styles",ProviderKind::StatsFm,"0",167_000)];
    let (mut sok, mut lok) = (0, 0);
    for (i, (t, a, p, sid, d)) in suite.iter().enumerate() {
        let tr = mk_track(&format!("stress-{i}"), t, a, *d, *p, sid, None);
        let c = crate::cache::RuntimeCaches::new();
        let (sr, lr) = tokio::join!(providers::resolve_track_stream(&client, &tr, &cache, &c.resolve_flight, &accounts, true, None), lyrics::fetch_lyrics(&client, &c.lyrics, t, a, None, Some(*d)));
        if sr.is_ok() { sok += 1; } if lr.is_ok() { lok += 1; }
    }
    assert_eq!((sok, lok), (suite.len(), suite.len()));
}

#[tokio::test]
async fn test_v123_prefetch_cancel_partial_warm_and_diacritic_scoring() {
    let ml = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let ma = ml.local_addr().unwrap();
    std::thread::spawn(move || for mut s in ml.incoming().flatten() { std::thread::spawn(move || { let _ = s.read(&mut [0u8; 1024]); let _ = s.write_all(b"HTTP/1.1 206 Partial Content\r\nContent-Type: audio/mp4\r\nContent-Range: bytes 0-199999/200000\r\nContent-Length: 200000\r\nConnection: close\r\n\r\n"); let _ = s.write_all(&[0x41u8; 2048]); let _ = s.flush(); std::thread::sleep(Duration::from_secs(6)); }); });
    let mc = Client::builder().resolve("media.cadence.test", ma).build().unwrap();
    let (fu, w) = providers::youtube::probe_and_warm_open_range(&mc, &format!("http://media.cadence.test:{}/slow-body", ma.port()), "CadenceTest", "audio/mp4", Duration::from_secs(5)).await.unwrap();
    let h = w.unwrap();
    assert!(fu.contains("/slow-body") && h.bytes.len() == 2048 && h.total_len == Some(200_000));

    let hl = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let ha = hl.local_addr().unwrap();
    std::thread::spawn(move || for s in hl.incoming().flatten() { std::thread::spawn(move || { let _k = s; std::thread::sleep(Duration::from_secs(10)); }); });
    let bh = Client::builder().resolve("music.youtube.com", ha).resolve("www.youtube.com", ha).resolve("api-v2.soundcloud.com", ha).resolve("soundcloud.com", ha).build().unwrap();
    let tr = mk_track("v123-pf", "Cancel Me Fast", "Test Artist", 180_000, ProviderKind::StatsFm, "0", None);
    let (cache, flight, acc) = (providers::new_stream_cache(), crate::cache::SingleFlight::new(), LinkedAccounts::default());
    let task = tokio::spawn({ let (c, ca, fl) = (bh, cache, flight); async move { providers::resolve_track_stream_prefetch(&c, &c, &tr, &ca, &fl, &acc).await } });
    tokio::time::sleep(Duration::from_millis(30)).await;
    let t0 = Instant::now(); let _ = providers::next_play_generation();
    assert!(tokio::time::timeout(Duration::from_secs(1), task).await.unwrap().unwrap().is_err() && t0.elapsed() < Duration::from_millis(400));

    let rose = mk_track("yt-rose", "APT.", "ROSÉ & Bruno Mars", 170_000, ProviderKind::Youtube, "ekr2nIex040", None);
    let (sa, s2) = (providers::score_candidate("APT.", "ROSE", 170_000, &rose), providers::score_candidate("APT.", "ROSÉ", 170_000, &rose));
    assert!(sa == s2 && sa >= 100);
}

#[test]
fn test_encrypted_vault_crypto_guest_migration_and_crdt_merge() {
    use crate::account_crypto::*;
    use crate::account_sync::{merge_portable_profiles, PortableProfileV1};
    assert!(normalize_username("  Julio.Music  ").unwrap() == "julio.music" && normalize_username("ab").is_err() && normalize_username("bad user!").is_err() && validate_password("short").is_err() && validate_password("CorrectHorseBatteryStaple").is_ok());
    let (salt, params) = (random_salt_16(), KdfParams::default());
    let keys = derive_keys("julio.music", "SuperSecretPass99!", &salt, &params).unwrap();
    assert_ne!(&*keys.vault_key, &*keys.auth_secret);
    let payload = br#"{"favorites":["secret-song"],"spotifyToken":"tok_super_secret"}"#;
    let (nonce, ct) = seal_vault_bytes(&keys.vault_key, "julio.music", 1, payload).unwrap();
    assert!(!ct.contains("secret-song") && !ct.contains("tok_super_secret") && open_vault_bytes(&keys.vault_key, "julio.music", 1, &nonce, &ct).unwrap() == payload);
    assert!(open_vault_bytes(&keys.vault_key, "julio.music", 2, &nonce, &ct).is_err());
    assert!(open_vault_bytes(&derive_keys("julio.music", "WrongPassword99!", &salt, &params).unwrap().vault_key, "julio.music", 1, &nonce, &ct).is_err());

    let tmp = mk_tmp("vault");
    let sp = tmp.join("state.json");
    let mut leg = PersistedState::default(); leg.statsfm_token = "sfm_live_bearer_xyz".into(); leg.accounts.spotify_token = "sp_secret_abc".into();
    std::fs::write(&sp, serde_json::to_vec(&leg).unwrap()).unwrap();
    let loaded = Store::open_at(sp.clone()).get();
    let raw = std::fs::read_to_string(&sp).unwrap();
    assert!(loaded.statsfm_token == "sfm_live_bearer_xyz" && loaded.accounts.spotify_token == "sp_secret_abc" && !raw.contains("sfm_live_bearer_xyz") && !raw.contains("sp_secret_abc") && raw.contains(SECRET_FIELD_PREFIX));

    let t = |id: &str| mk_track(id, &format!("Song {id}"), "Artist", 180_000, ProviderKind::Youtube, id, None);
    let mut base = PersistedState::default(); base.favorites = vec![t("t1"), t("t2")]; base.volume = 0.45;
    let bp = PortableProfileV1::from_persisted(&base, 1000);
    let (mut sa, mut sb) = (base.clone(), base);
    sa.favorites = vec![t("t2")]; sa.playlists.push(mk_pl("pl-win", "Windows Mix", 2000, vec![t("t2")])); sa.theme_id = "midnight-aurora".into();
    sb.favorites = vec![t("t1"), t("t2"), t("t3")]; sb.playlists.push(mk_pl("pl-android", "Android Commute", 2100, vec![t("t3")])); sb.eq.preset = "Deep Bass".into(); sb.volume = 1.0; sb.appearance.performance_mode = "eco".into();
    let ((pa, _), (pb, _)) = (bp.apply_local_mutation(&sa, 2000), bp.apply_local_mutation(&sb, 2100));
    let (mab, mba) = (merge_portable_profiles(&pa, &pb, 2200), merge_portable_profiles(&pb, &pa, 2200));
    fn ids(p: &PortableProfileV1) -> Vec<&str> { p.favorites.iter().map(|x| x.id.as_str()).collect() }
    assert!(ids(&mab) == ids(&mba) && !ids(&mab).contains(&"t1") && ids(&mab).contains(&"t2") && ids(&mab).contains(&"t3") && mab.playlists.len() == 2 && mab.theme_id == "midnight-aurora" && mab.eq.preset == "Deep Bass");
    let app = mab.apply_to_device_state(&sb);
    assert!((app.volume - 1.0).abs() < 0.001 && app.appearance.performance_mode == "eco");
    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn test_bug_fixes_lyrics_statsfm_chords_listenbrainz() {
    assert_eq!((text_util::primary_artist_name(", Leading Comma").as_str(), statsfm::normalize_handle("https://STATS.FM/user/Sjoerd/?tab=top").as_str(), chords::clean_chord_title("(Official Audio)").as_str()), (", Leading Comma", "Sjoerd", "(Official Audio)"));
}

#[tokio::test]
async fn test_live_two_client_encrypted_sync_e2e() {
    use crate::account_sync::AccountManager;
    let base = mk_tmp("e2e-sync");
    let (da, db, dc, sdata) = (base.join("a"), base.join("b"), base.join("c"), base.join("server.json"));
    for d in [&da, &db, &dc] { std::fs::create_dir_all(d).unwrap(); }
    let (_g, url) = spawn_sync_server(&sdata);
    let client = Client::builder().timeout(Duration::from_secs(10)).build().unwrap();
    let mt = |id: &str, t: &str| mk_track(id, t, "Cadence Artist", 210_000, ProviderKind::Youtube, id, None);

    let mgr_a = AccountManager::open(da.clone());
    let mut ga = PersistedState::default(); ga.favorites.push(mt("fav-secret-1", "SecretStarlightSong")); ga.statsfm_token = "sfm_ultra_secret_token_999".into(); ga.theme_id = "solar-silk".into(); ga.volume = 0.42;
    let reg = mgr_a.register(&client, "e2e_user", "InitialVaultPass#2026", &ga, true, true, None, Some(&url)).await.unwrap();
    assert!(reg.status.signed_in && reg.status.sync_state == "synced" && reg.status.revision == 1);

    fn collect(dir: &Path, out: &mut Vec<PathBuf>) { for e in std::fs::read_dir(dir).into_iter().flatten().flatten() { let p = e.path(); if p.is_dir() { collect(&p, out); } else { out.push(p); } } }
    let mut files = Vec::new(); collect(&da, &mut files);
    assert!(files.iter().any(|p| p.extension().and_then(|e| e.to_str()) == Some("cvlt")));
    let needles = ["SecretStarlightSong", "sfm_ultra_secret_token_999", "InitialVaultPass#2026", "solar-silk"];
    for f in files.iter().chain(std::iter::once(&sdata)) {
        let s = String::from_utf8_lossy(&std::fs::read(f).unwrap()).into_owned();
        for n in needles { assert!(!s.contains(n), "leaked {n} in {:?}", f); }
    }

    let mgr_b = AccountManager::open(db);
    let mut gb = PersistedState::default(); gb.favorites.push(mt("guest-b-only", "LocalGuestAnthem")); gb.volume = 1.0; gb.appearance.performance_mode = "eco".into();
    let sb = mgr_b.sign_in(&client, "e2e_user", "InitialVaultPass#2026", &gb, false, true, None, Some(&url)).await.unwrap();
    assert!(sb.state.favorites.len() == 1 && sb.state.favorites[0].title == "SecretStarlightSong" && sb.state.statsfm_token == "sfm_ultra_secret_token_999" && sb.state.theme_id == "solar-silk" && (sb.state.volume - 1.0).abs() < 0.001 && sb.state.appearance.performance_mode == "eco");

    let (mut na, mut nb) = (reg.state.clone(), sb.state.clone());
    na.favorites.push(mt("fav-from-a", "DesktopTrackA")); na.playlists.push(mk_pl("pl-desktop", "Desktop Playlist", 5000, vec![mt("fav-from-a", "DesktopTrackA")]));
    nb.favorites.push(mt("fav-from-b", "MobileTrackB")); nb.playlists.push(mk_pl("pl-mobile", "Mobile Playlist", 5100, vec![mt("fav-from-b", "MobileTrackB")]));
    mgr_a.record_signed_in_save(&na).unwrap(); mgr_b.record_signed_in_save(&nb).unwrap();
    assert_eq!(mgr_a.sync_now(&client, &na).await.unwrap().status.revision, 2);
    let b1 = mgr_b.sync_now(&client, &nb).await.unwrap();
    let a2 = mgr_a.sync_now(&client, &na).await.unwrap();
    assert!(b1.status.revision == 3 && a2.status.revision == 3);
    let (mb, ma) = (b1.state.unwrap(), a2.state.unwrap());
    assert_eq!((mb.favorites.len(), mb.playlists.len(), ma.favorites.len(), ma.playlists.len()), (3, 2, 3, 2));

    assert_eq!(mgr_a.change_password(&client, "InitialVaultPass#2026", "RotatedVaultPass#2027").await.unwrap().revision, 4);
    let mgr_c = AccountManager::open(dc);
    assert!(mgr_c.sign_in(&client, "e2e_user", "InitialVaultPass#2026", &PersistedState::default(), false, false, None, Some(&url)).await.is_err());
    let sc = mgr_c.sign_in(&client, "e2e_user", "RotatedVaultPass#2027", &PersistedState::default(), false, false, None, Some(&url)).await.unwrap();
    assert_eq!((sc.state.favorites.len(), sc.state.playlists.len()), (3, 2));

    let ob = mgr_b.sign_out(&client, gb).await.unwrap();
    assert!(!ob.status.signed_in && ob.status.mode == "guest" && ob.state.favorites.len() == 1 && ob.state.favorites[0].title == "LocalGuestAnthem");
    let da_out = mgr_a.delete_account(&client, "RotatedVaultPass#2027", ga).await.unwrap();
    assert!(!da_out.status.signed_in && da_out.status.mode == "guest");
    let _ = std::fs::remove_dir_all(&base);
}

#[tokio::test]
async fn test_v124_po_token_tail_reject_proxy_auto_resume_and_embed_route() {
    let po_l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let po_a = po_l.local_addr().unwrap();
    std::thread::spawn(move || for mut s in po_l.incoming().flatten() { std::thread::spawn(move || {
        let mut buf = [0u8; 2048]; let n = s.read(&mut buf).unwrap_or(0);
        if String::from_utf8_lossy(&buf[..n]).contains("bytes=0-98303") {
            let _ = s.write_all(b"HTTP/1.1 206 Partial Content\r\nContent-Type: audio/mp4\r\nContent-Range: bytes 0-98303/1050000\r\nContent-Length: 98304\r\nConnection: close\r\n\r\n");
            let _ = s.write_all(&vec![0x55u8; 98304]);
        } else { let _ = s.write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"); }
        let _ = s.flush();
    }); });
    let mc = Client::builder().resolve("po-test.cadence.test", po_a).build().unwrap();
    assert!(providers::youtube::probe_and_warm_open_range(&mc, &format!("http://po-test.cadence.test:{}/gated", po_a.port()), "CadenceTest", "audio/mp4", Duration::from_secs(5)).await.is_none());

    let full: Vec<u8> = (0..100_000usize).map(|i| ((i * 31) % 251) as u8).collect();
    let (fsrv, hits) = (full.clone(), Arc::new(AtomicUsize::new(0)));
    let dl = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let da = dl.local_addr().unwrap();
    let hs = Arc::clone(&hits);
    std::thread::spawn(move || for mut s in dl.incoming().flatten() {
        let (data, ctr) = (fsrv.clone(), Arc::clone(&hs));
        std::thread::spawn(move || {
            let mut buf = [0u8; 2048]; let n = s.read(&mut buf).unwrap_or(0);
            let att = ctr.fetch_add(1, Ordering::SeqCst);
            let start = String::from_utf8_lossy(&buf[..n]).lines().find_map(|l| l.to_ascii_lowercase().strip_prefix("range: bytes=")?.split('-').next()?.trim().parse::<usize>().ok()).unwrap_or(0);
            let slice = &data[start..];
            let _ = s.write_all(format!("HTTP/1.1 206 Partial Content\r\nContent-Type: audio/mp4\r\nAccept-Ranges: bytes\r\nContent-Range: bytes {}-{}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", start, data.len() - 1, data.len(), slice.len()).as_bytes());
            let _ = s.write_all(if att == 0 { &slice[..12_000] } else { slice });
            let _ = s.flush();
        });
    });
    let client = Client::new();
    let proxy = StreamProxyHandle::start_allow_loopback_for_test(client.clone()).await.unwrap();
    let pu = proxy.register_stream(mk_stream(&format!("http://{da}/flaky"), "audio/mp4", false, ProviderKind::Youtube, None)).await;
    let resp = client.get(&pu).header(reqwest::header::RANGE, "bytes=0-").send().await.unwrap();
    assert!(resp.status().as_u16() == 206 && &resp.bytes().await.unwrap()[..] == &full[..] && hits.load(Ordering::SeqCst) >= 2);

    let es = mk_stream("yt-embed:hVAZas6BKY8", "text/html", false, ProviderKind::Youtube, None);
    assert_eq!(es.youtube_embed_id(), Some("hVAZas6BKY8"));
    let eu = proxy.register_stream(es).await;
    assert!(eu.ends_with("/yt-embed/hVAZas6BKY8"));
    let eh = client.get(&eu).send().await.unwrap();
    assert!(eh.status().as_u16() == 200 && { let t = eh.text().await.unwrap(); t.contains("youtube.com/iframe_api") && t.contains("hVAZas6BKY8") });
    assert_eq!(client.get(format!("{}/yt-embed/bad!id", proxy.base_url)).send().await.unwrap().status().as_u16(), 400);
}

#[test]
fn test_v124_search_filters_url_parsing_scoring_lyrics_chords_sync() {
    use crate::account_sync::{merge_portable_profiles, PortableProfileV1};
    assert_eq!(providers::youtube::extract_video_id("https://pie.yt/?v=https://youtu.be/uWYjyxDtXps?si=wp329Dtv6ZZ2iW7n&pieshare=1").as_deref(), Some("uWYjyxDtXps"));
    assert_eq!(providers::youtube::extract_video_id("https://YOUTUBE.COM/LIVE/hVAZas6BKY8?feature=share").as_deref(), Some("hVAZas6BKY8"));
    let rd = providers::youtube::extract_playlist_id("https://www.youtube.com/watch?v=qJKcADiAuAw&list=RDqJKcADiAuAw").unwrap();
    assert!(providers::youtube::is_dynamic_radio_playlist(&rd) && !providers::youtube::is_dynamic_radio_playlist("RDCLAK5uy_curated123"));
    assert!(providers::youtube::is_allowed_search_track("In My Wishings", "Neon Milkbox OST", "", 184_000, Some("MUSIC_VIDEO_TYPE_UGC"), Some("neon milkbox ost in my wishings")));
    assert!(providers::youtube::is_allowed_search_track("Horse Race Tests Fan Song (UTAU)", "Indie Creator", "", 199_000, Some("MUSIC_VIDEO_TYPE_UGC"), Some("horse race tests fan songs")));
    assert!(!providers::youtube::is_allowed_search_track("10 Hours Rain Sleep Sounds", "Relax Channel", "", 36_000_000, Some("MUSIC_VIDEO_TYPE_UGC"), Some("rain")));
    assert!(!providers::youtube::is_allowed_search_track("Misery (Karaoke Version)", "Karaoke Backing Tracks", "", 166_000, Some("MUSIC_VIDEO_TYPE_UGC"), Some("misery pupsies")));

    let sc = mk_track("sc-2285257661", "misery . . . (prod. pupsies & elujjin/goetia)", "pupsies", 166_000, ProviderKind::Soundcloud, "2285257661", None);
    assert!(providers::score_candidate("misery.", "pupsies - Topic", 166_000, &sc) >= 100);
    assert_eq!((text_util::percent_encode_path_segment("My Song/Live").as_str(), text_util::primary_artist_name("pupsies - Topic").as_str(), chords::strip_artist_qualifiers("(G)I-DLE").as_str()), ("My%20Song%2FLive", "pupsies", "(G)I-DLE"));
    let mut cs = PersistedState::default(); cs.theme_id = "solar-silk".into();
    let mut gs = PersistedState::default(); gs.favorites.push(sc);
    let gp = PortableProfileV1::from_guest_merge(&gs, 5000);
    assert_eq!(gp.section_timestamps.theme, 0);
    let m = merge_portable_profiles(&gp, &PortableProfileV1::from_persisted(&cs, 1000), 6000);
    assert!(m.theme_id == "solar-silk" && m.favorites.len() == 1);
}

#[tokio::test]
#[ignore = "requires live external network"]
async fn test_v124_live_user_reported_songs() {
    let (client, acc, caches) = (Client::builder().timeout(Duration::from_secs(20)).build().unwrap(), LinkedAccounts::default(), crate::cache::RuntimeCaches::new());
    let mh = providers::search(&client, &caches.search, "Misery pupsies", Some("all"), &acc).await.unwrap();
    let mt = mh.iter().find(|t| t.title.to_lowercase().contains("misery") && t.artist.to_lowercase().contains("pupsies")).unwrap_or(&mh[0]);
    providers::resolve_track_stream(&client, mt, &caches.streams, &caches.resolve_flight, &acc, true, None).await.unwrap();
    let nh = providers::search(&client, &caches.search, "neon milkbox ost in my wishings", Some("all"), &acc).await.unwrap();
    let nt = nh.iter().find(|t| t.source_id == "hVAZas6BKY8" || t.title.to_lowercase().contains("wishings")).unwrap();
    providers::resolve_track_stream(&client, nt, &caches.streams, &caches.resolve_flight, &acc, true, None).await.unwrap();
    let ph = providers::search(&client, &caches.search, "https://pie.yt/?v=https://youtu.be/uWYjyxDtXps?si=wp329Dtv6ZZ2iW7n&pieshare=1", Some("all"), &acc).await.unwrap();
    assert!(ph.iter().any(|t| t.source_id == "uWYjyxDtXps"));
    providers::resolve_track_stream(&client, &ph[0], &caches.streams, &caches.resolve_flight, &acc, true, None).await.unwrap();
    let hrt = providers::search(&client, &caches.search, "horse race tests fan songs", Some("all"), &acc).await.unwrap();
    assert!(hrt.iter().any(|t| format!("{} {}", t.title, t.artist).to_lowercase().contains("horse race")));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_v130_plugins_local_proxy_sync_and_fft() {
    let tmp = mk_tmp("v130");
    let pm = Arc::new(plugins::PluginManager::open(tmp.clone()));
    pm.set_allow_loopback_catalog(true);
    let client = Client::new();
    let eq_m = serde_json::json!({"schemaVersion":1,"id":"cadence.audiophile-eq-pack","name":"Studio & Headphone EQ Pack","version":"1.0.0","author":"Cadence Official","description":"Calibrated curves","official":true,"category":"audio","permissions":["eq-presets"],"contributions":{"eqPresets":[{"name":"Harman","bands":[3,2,1,0,0,0,1,2,1,0]},{"name":"Studio","bands":[0,0,0,0,0,0,0,0,0,0]}]}});
    let loc_m = serde_json::json!({"schemaVersion":1,"id":"cadence.local-library","name":"Local Music Library","version":"1.0.0","author":"Cadence Official","description":"Local folder scanner","official":true,"category":"providers","permissions":["provider:search","provider:stream","local-folders","commands"],"contributions":{"providers":[{"id":"local","label":"Local Files","badge":"LOCAL","kind":"local-folder"}]}});
    let ch_m = serde_json::json!({"schemaVersion":1,"id":"cadence.chess","name":"Cadence Chess","version":"1.0.0","author":"Cadence Official","description":"In-app chess","official":true,"category":"apps","permissions":["ui:app","storage","commands"],"contributions":{"apps":[{"id":"chess","title":"Chess","icon":"crown","entryHtml":"app.html"}]}});
    let eq_z = plugins::build_zip_package(&[("cadence-plugin.json", eq_m.to_string().as_bytes())]).unwrap();
    let loc_z = plugins::build_zip_package(&[("cadence-plugin.json", loc_m.to_string().as_bytes())]).unwrap();
    let ch_z = plugins::build_zip_package(&[("cadence-plugin.json", ch_m.to_string().as_bytes()), ("app.html", b"<!doctype html><html><body><h1>Chess</h1></body></html>")]).unwrap();

    let ml = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let orig = format!("http://127.0.0.1:{}", ml.local_addr().unwrap().port());
    let cat = serde_json::json!({"schemaVersion":1,"plugins":[
        {"manifest":eq_m,"downloadUrl":format!("{orig}/pkg/eq"),"sha256":account_crypto::sha256_hex(&eq_z),"packageSize":eq_z.len(),"downloads":42},
        {"manifest":loc_m,"downloadUrl":format!("{orig}/pkg/local"),"sha256":account_crypto::sha256_hex(&loc_z),"packageSize":loc_z.len(),"downloads":19},
        {"manifest":ch_m,"downloadUrl":format!("{orig}/pkg/chess"),"sha256":account_crypto::sha256_hex(&ch_z),"packageSize":ch_z.len(),"downloads":88,"featured":true},
        {"manifest":{"schemaVersion":1,"id":"cadence.tampered","name":"Tampered","version":"1.0.0","official":true,"category":"apps","permissions":["eq-presets"],"contributions":{}},"downloadUrl":format!("{orig}/pkg/eq"),"sha256":"0000000000000000000000000000000000000000000000000000000000000000","packageSize":eq_z.len()}
    ]}).to_string();
    let (ez, lz, cz) = (eq_z.clone(), loc_z.clone(), ch_z.clone());
    let mr = Router::new()
        .route("/catalog", get(move || { let b = cat.clone(); async move { ([(header::CONTENT_TYPE, "application/json")], b) } }))
        .route("/pkg/eq", get(move || { let b = ez.clone(); async move { b } }))
        .route("/pkg/local", get(move || { let b = lz.clone(); async move { b } }))
        .route("/pkg/chess", get(move || { let b = cz.clone(); async move { b } }));
    tokio::spawn(async move { let _ = axum::serve(ml, mr).await; });

    pm.set_catalog_url(&format!("{orig}/catalog")).unwrap();
    let cr = pm.get_official_catalog(&client).await;
    assert!(cr.source == "live" && cr.entries.len() == 4 && cr.entries.iter().all(|e| !e.bundled));
    assert!(pm.install_official(&client, "cadence.tampered", vec!["eq-presets".into()]).await.is_err());
    let eq_r = pm.install_official(&client, "cadence.audiophile-eq-pack", vec!["eq-presets".into()]).await.unwrap();
    assert!(eq_r.manifest.contributions.eq_presets.len() == 2 && eq_r.enabled);
    assert_eq!(pm.install_official(&client, "cadence.chess", vec!["ui:app".into(), "storage".into(), "commands".into()]).await.unwrap().manifest.contributions.apps.len(), 1);
    pm.set_plugin_storage("cadence.chess", serde_json::json!({"wins":7})).unwrap();
    assert!(pm.get_plugin_storage("cadence.chess").unwrap()["wins"] == 7 && pm.get_plugin_storage("cadence.audiophile-eq-pack").is_err());

    assert!(plugins::validate_manifest(&plugins::PluginManifest { schema_version: 1, id: "../bad".into(), name: "Bad".into(), version: "1.0.0".into(), ..Default::default() }).is_err());
    assert!(plugins::validate_manifest(&plugins::PluginManifest { schema_version: 1, id: "test.badperm".into(), name: "B".into(), version: "1.0.0".into(), permissions: vec!["shell:exec".into()], ..Default::default() }).is_err());
    let mut evil_z = Vec::new();
    let (en, ed) = (b"../escape.txt".as_slice(), b"nope".as_slice());
    let mut ecrc = flate2::Crc::new(); ecrc.update(ed); let ec = ecrc.sum();
    evil_z.extend_from_slice(&0x04034b50u32.to_le_bytes());
    for v in [20u16, 0, 0, 0, 0] { evil_z.extend_from_slice(&v.to_le_bytes()); }
    for v in [ec, ed.len() as u32, ed.len() as u32] { evil_z.extend_from_slice(&v.to_le_bytes()); }
    for v in [en.len() as u16, 0] { evil_z.extend_from_slice(&v.to_le_bytes()); }
    evil_z.extend_from_slice(en); evil_z.extend_from_slice(ed);
    let cd_off = evil_z.len() as u32;
    evil_z.extend_from_slice(&0x02014b50u32.to_le_bytes());
    for v in [20u16, 20, 0, 0, 0, 0] { evil_z.extend_from_slice(&v.to_le_bytes()); }
    for v in [ec, ed.len() as u32, ed.len() as u32] { evil_z.extend_from_slice(&v.to_le_bytes()); }
    for v in [en.len() as u16, 0, 0, 0, 0] { evil_z.extend_from_slice(&v.to_le_bytes()); }
    for v in [0u32, 0] { evil_z.extend_from_slice(&v.to_le_bytes()); }
    evil_z.extend_from_slice(en);
    let cd_sz = evil_z.len() as u32 - cd_off;
    evil_z.extend_from_slice(&0x06054b50u32.to_le_bytes());
    for v in [0u16, 0, 1, 1] { evil_z.extend_from_slice(&v.to_le_bytes()); }
    for v in [cd_sz, cd_off] { evil_z.extend_from_slice(&v.to_le_bytes()); }
    evil_z.extend_from_slice(&0u16.to_le_bytes());
    assert!(plugins::extract_zip_package(&evil_z, &tmp.join("evil")).is_err());
    let gm = serde_json::json!({"schemaVersion":1,"id":"community.warm-preset","name":"Warm","version":"1.0.0","author":"T","description":"T","permissions":["eq-presets"],"contributions":{"eqPresets":[{"name":"Test Warm","bands":[2,1,0,0,0,0,0,0,1,2]}]}}).to_string();
    assert_eq!(pm.install_package_bytes(&plugins::build_zip_package(&[("cadence-plugin.json", gm.as_bytes())]).unwrap(), "local-package", vec!["eq-presets".into()]).unwrap().manifest.id, "community.warm-preset");
    assert!(pm.http_fetch(&client, "community.warm-preset", plugins::PluginHttpRequest { url: "http://127.0.0.1:8080/secret".into(), method: Some("GET".into()), headers: None, body: None, timeout_ms: None }).await.is_err());

    let mdir = tmp.join("music"); std::fs::create_dir_all(&mdir).unwrap();
    let sample: Vec<u8> = (0u8..=255).cycle().take(2048).collect();
    std::fs::write(mdir.join("01 - Neon Milkbox - In My Wishings.mp3"), &sample).unwrap();
    pm.install_official(&client, "cadence.local-library", vec!["provider:search".into(), "provider:stream".into(), "local-folders".into(), "commands".into()]).await.unwrap();
    pm.update_settings("cadence.local-library", [("folderPath".into(), serde_json::json!(mdir.to_string_lossy())), ("recursive".into(), serde_json::json!(true))].into_iter().collect()).unwrap();
    let lt = pm.scan_local_library(Some("wishings")).unwrap();
    assert!(lt.len() == 1 && lt[0].title == "In My Wishings" && lt[0].artist == "Neon Milkbox");

    let proxy = StreamProxyHandle::start(client.clone()).await.unwrap();
    proxy.set_plugin_manager(Arc::clone(&pm)).await;
    let rr = client.get(proxy.register_stream(pm.resolve_local_track(&lt[0].source_id).unwrap()).await).header(reqwest::header::RANGE, "bytes=100-199").send().await.unwrap();
    assert_eq!((rr.status().as_u16(), rr.headers().get("content-range").and_then(|v| v.to_str().ok())), (206, Some("bytes 100-199/2048")));
    assert_eq!(rr.bytes().await.unwrap().as_ref(), &sample[100..200]);

    let ar = client.get(format!("{}/plugin-app/cadence.chess/app.html", proxy.base_url)).send().await.unwrap();
    let csp = ar.headers().get("content-security-policy").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    assert!(ar.status().as_u16() == 200 && csp.contains("connect-src 'none'") && csp.contains("frame-src 'none'") && ar.text().await.unwrap().contains("<h1>Chess</h1>"));
    let br = client.get(format!("{}/plugin-app/_bridge.js", proxy.base_url)).send().await.unwrap();
    assert!(br.status().as_u16() == 200 && br.text().await.unwrap().contains("window.cadenceApp"));
    assert_eq!(client.get(format!("{}/plugin-app/cadence.chess/../registry.json", proxy.base_url)).send().await.unwrap().status().as_u16(), 404);
    let yr = client.get(format!("{}/yt-video/dQw4w9WgXcQ", proxy.base_url)).send().await.unwrap();
    assert!(yr.status().as_u16() == 200 && { let t = yr.text().await.unwrap(); t.contains("controls: 1") && t.contains("cadence-yt-video") });

    let mut sl = PersistedState::default(); sl.eq.preamp_db = -3.0; sl.eq.auto_headroom = true; sl.plugins = pm.export_sync_entries();
    let m = account_sync::merge_portable_profiles(&account_sync::PortableProfileV1::from_persisted(&sl, 2000), &account_sync::PortableProfileV1::from_persisted(&PersistedState::default(), 1000), 2500);
    assert!(m.eq.preamp_db == -3.0 && m.plugins.iter().any(|p| p.id == "cadence.audiophile-eq-pack"));

    let mut ring = [0.0f32; 128]; for i in 0..128 { ring[i] = (2.0 * std::f32::consts::PI * 8.0 * i as f32 / 128.0).sin() * 0.8; }
    let bins = win_loopback_fft::compute_64_bins(&ring, 0, &mut [0.0f32; 64]);
    assert!(bins[8] > bins[2] && bins[8] > bins[30]);
    let _ = std::fs::remove_dir_all(&tmp);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires live external network"]
async fn test_live_official_marketplace_db_e2e() {
    let tmp = mk_tmp("live-mkt");
    let (pm, client) = (Arc::new(plugins::PluginManager::open(tmp.clone())), Client::new());
    assert_eq!(pm.effective_catalog_url(), plugins::BUILTIN_MARKETPLACE_URL);
    let res = pm.get_official_catalog(&client).await;
    assert!(res.source == "live" && res.entries.len() >= 8 && res.entries.iter().all(|e| !e.bundled));
    let proxy = StreamProxyHandle::start(client.clone()).await.unwrap();
    proxy.set_plugin_manager(Arc::clone(&pm)).await;
    for (id, perms) in [("cadence.chess", vec!["ui:app","storage","commands"]), ("cadence.youtube-player", vec!["ui:app","ui:embed-video","network","audio:control","storage","commands"]), ("cadence.flappy-bird", vec!["ui:app","audio:reactive","storage","commands"]), ("cadence.vinyl-clicker", vec!["ui:app","audio:reactive","storage","commands"])] {
        let rec = pm.install_official(&client, id, perms.into_iter().map(String::from).collect()).await.unwrap();
        let resp = client.get(format!("{}/plugin-app/{id}/{}", proxy.base_url, rec.manifest.contributions.apps[0].entry_html)).send().await.unwrap();
        let csp = resp.headers().get("content-security-policy").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
        assert!(resp.status().as_u16() == 200 && if id == "cadence.youtube-player" { csp.contains("https://www.youtube.com") } else { csp.contains("frame-src 'none'") } && resp.text().await.unwrap().contains("/plugin-app/_bridge.js"));
    }
    pm.set_catalog_url("https://nonexistent.invalid/catalog.json").unwrap();
    let cached = pm.get_official_catalog(&client).await;
    assert!(cached.source == "cache" && cached.entries.len() >= 8);
    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn test_default_cloud_sync_mode_and_local_persistence() {
    use crate::account_sync::{default_cloud_sync_url, AccountManager, SyncMode};
    let tmp = mk_tmp("sync-mode");
    let m1 = AccountManager::open(tmp.clone());
    assert_eq!((m1.status().sync_mode.as_str(), m1.status().sync_server_url.as_str(), m1.status().custom_sync_server_url.as_str(), m1.status().needs_cloud_link), ("cloud", default_cloud_sync_url(), "", false));
    assert_eq!((m1.set_sync_config(SyncMode::Local, None).unwrap().sync_mode.as_str(), m1.status().sync_server_url.as_str()), ("local", ""));
    drop(m1);
    let m2 = AccountManager::open(tmp.clone());
    assert!(m2.status().sync_mode == "local" && m2.set_sync_config(SyncMode::Custom, Some("")).is_err());
    let sc = m2.set_sync_config(SyncMode::Custom, Some("https://sync.example.org/api/")).unwrap();
    assert_eq!((sc.sync_mode.as_str(), sc.sync_server_url.as_str(), sc.custom_sync_server_url.as_str()), ("custom", "https://sync.example.org/api", "https://sync.example.org/api"));
    drop(m2);
    let m3 = AccountManager::open(tmp.clone());
    assert_eq!((m3.status().sync_mode.as_str(), m3.status().sync_server_url.as_str()), ("custom", "https://sync.example.org/api"));
    let cl = m3.set_sync_config(SyncMode::Cloud, None).unwrap();
    assert_eq!((cl.sync_mode.as_str(), cl.sync_server_url.as_str(), cl.custom_sync_server_url.as_str()), ("cloud", default_cloud_sync_url(), ""));
    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn test_legacy_sync_config_migration() {
    use crate::account_sync::{default_cloud_sync_url, AccountManager};
    let base = mk_tmp("legacy-sync");
    let (db, dc) = (base.join("blank"), base.join("custom"));
    std::fs::create_dir_all(db.join("accounts")).unwrap(); std::fs::create_dir_all(dc.join("accounts")).unwrap();
    std::fs::write(db.join("accounts/sync_config.json"), r#"{"syncServerUrl":""}"#).unwrap();
    std::fs::write(dc.join("accounts/sync_config.json"), r#"{"syncServerUrl":"https://selfhosted.music.dev"}"#).unwrap();
    let mb = AccountManager::open(db); let mc = AccountManager::open(dc);
    assert_eq!((mb.status().sync_mode.as_str(), mb.status().sync_server_url.as_str()), ("cloud", default_cloud_sync_url()));
    assert_eq!((mc.status().sync_mode.as_str(), mc.status().sync_server_url.as_str(), mc.status().custom_sync_server_url.as_str()), ("custom", "https://selfhosted.music.dev", "https://selfhosted.music.dev"));
    let _ = std::fs::remove_dir_all(&base);
}

#[tokio::test]
async fn test_local_account_promotion_and_auto_sign_in_upgrade() {
    use crate::account_sync::{AccountManager, SyncMode};
    let base = mk_tmp("promo-sync");
    let (da, db, dc, sdata) = (base.join("a"), base.join("b"), base.join("c"), base.join("s.json"));
    for d in [&da, &db, &dc] { std::fs::create_dir_all(d).unwrap(); }
    let (_g, url) = spawn_sync_server(&sdata);
    let client = Client::builder().timeout(Duration::from_secs(10)).build().unwrap();
    let mt = |id: &str, t: &str| mk_track(id, t, "Cadence", 180_000, ProviderKind::Youtube, id, None);

    let ma = AccountManager::open(da);
    let mut ga = PersistedState::default(); ga.favorites.push(mt("local-fav-1", "LocalVaultSong")); ga.theme_id = "midnight-ink".into();
    let rl = ma.register(&client, "promo_user", "LocalUpgradePass#2026", &ga, true, true, Some("local"), None).await.unwrap();
    assert!(rl.status.sync_mode == "local" && rl.status.sync_state == "local_only" && !rl.status.needs_cloud_link);
    let sw = ma.set_sync_config(SyncMode::Custom, Some(&url)).unwrap();
    assert!(sw.needs_cloud_link && sw.sync_state == "local_only");
    let h = ma.check_sync_health(&client, Some(&url)).await;
    assert!(h.ok && h.storage_configured && h.zero_knowledge);
    assert!(ma.connect_active_account_to_sync(&client, "WrongPassword#99", &rl.state).await.is_err());
    let pr = ma.connect_active_account_to_sync(&client, "LocalUpgradePass#2026", &rl.state).await.unwrap();
    assert!(!pr.status.needs_cloud_link && pr.status.sync_state == "synced");

    let sb = AccountManager::open(db).sign_in(&client, "promo_user", "LocalUpgradePass#2026", &PersistedState::default(), false, true, Some("custom"), Some(&url)).await.unwrap();
    assert!(sb.state.favorites.len() == 1 && sb.state.favorites[0].title == "LocalVaultSong" && sb.state.theme_id == "midnight-ink");

    let mc = AccountManager::open(dc);
    let mut gc = PersistedState::default(); gc.favorites.push(mt("auto-fav-1", "AutoPromotedTrack"));
    mc.register(&client, "auto_promo", "AutoPromoPass#2026", &gc, true, false, Some("local"), None).await.unwrap();
    mc.sign_out(&client, PersistedState::default()).await.unwrap();
    let sc = mc.sign_in(&client, "auto_promo", "AutoPromoPass#2026", &PersistedState::default(), false, true, Some("custom"), Some(&url)).await.unwrap();
    assert!(sc.status.sync_state == "synced" && !sc.status.needs_cloud_link && sc.state.favorites.len() == 1 && sc.state.favorites[0].title == "AutoPromotedTrack");
    let _ = std::fs::remove_dir_all(&base);
}

#[tokio::test]
async fn test_storage_not_configured_503_friendly_error() {
    use crate::account_sync::AccountManager;
    let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let a = l.local_addr().unwrap();
    let th = std::thread::spawn(move || for _ in 0..2 {
        if let Ok((mut s, _)) = l.accept() {
            let mut buf = [0u8; 2048]; let n = s.read(&mut buf).unwrap_or(0);
            let (st, b) = if String::from_utf8_lossy(&buf[..n]).starts_with("GET /v1/health") {
                ("200 OK", r#"{"ok":true,"version":1,"zeroKnowledge":true,"storageConfigured":false}"#)
            } else { ("503 Service Unavailable", r#"{"error":"Sync storage env vars (KV_REST_API_URL / KV_REST_API_TOKEN) not configured","code":"STORAGE_NOT_CONFIGURED"}"#) };
            let _ = s.write_all(format!("HTTP/1.1 {st}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{b}", b.len()).as_bytes());
        }
    });
    let tmp = mk_tmp("503-sync");
    let (mgr, client, url) = (AccountManager::open(tmp.clone()), Client::builder().timeout(Duration::from_secs(5)).build().unwrap(), format!("http://{a}"));
    let h = mgr.check_sync_health(&client, Some(&url)).await;
    assert!(!h.ok && !h.storage_configured);
    let err = mgr.register(&client, "user_503", "StrongPass#2026", &PersistedState::default(), false, false, Some("custom"), Some(&url)).await.unwrap_err();
    assert!(!err.contains("KV_REST_API_URL"));
    let _ = th.join(); let _ = std::fs::remove_dir_all(&tmp);
}

#[tokio::test]
async fn test_security_hardening_v133_controls() {
    use crate::account_crypto::{validate_new_password, DEFAULT_ARGON2_MEM_KIB, SECRET_FIELD_PREFIX};
    assert!(DEFAULT_ARGON2_MEM_KIB >= 49_152 && validate_new_password("julio", "CorrectHorse#2026").is_ok());
    for bad in ["short9chr", "julio", "aaaaaaaaaa", "1234567890"] { assert!(validate_new_password("julio", bad).is_err()); }

    let tmp = mk_tmp("sec-v133");
    let sp = tmp.join("state.json");
    let st = Store::open_at(sp.clone());
    let mut s = PersistedState::default(); s.accounts.soundcloud_client_id = "sc-secret-id-xyz\r\nInjected: 1".into(); s.accounts.jamendo_client_id = "jam-secret-id-999".into();
    st.save(s).unwrap();
    let raw = std::fs::read_to_string(&sp).unwrap();
    assert!(!raw.contains("sc-secret-id-xyz") && !raw.contains("jam-secret-id-999") && raw.contains(SECRET_FIELD_PREFIX));
    let s2 = Store::open_at(sp).get();
    assert_eq!((s2.accounts.soundcloud_client_id.as_str(), s2.accounts.jamendo_client_id.as_str()), ("sc-secret-id-xyzInjected: 1", "jam-secret-id-999"));

    let sl = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let sa = sl.local_addr().unwrap();
    tokio::spawn(async move { let _ = axum::serve(sl, Router::new().route("/img.svg", get(|| async { (StatusCode::OK, [(header::CONTENT_TYPE, "image/svg+xml")], "<svg><script>alert(1)</script></svg>") }))).await; });
    let tc = Client::builder().resolve("art.cadence.test", sa).build().unwrap();
    let proxy = StreamProxyHandle::start_allow_loopback_for_test(tc.clone()).await.unwrap();
    let orig = proxy.state.origin.as_ref().to_string();
    assert!(proxy.base_url.starts_with(&format!("{orig}/")) && proxy.base_url.len() > orig.len() + 20);
    assert_eq!(tc.get(format!("{orig}/artwork?url=https://example.com/a.jpg")).send().await.unwrap().status().as_u16(), 404);
    let bo = tc.request(reqwest::Method::OPTIONS, format!("{}/artwork", proxy.base_url)).header("Origin", "https://evil.example").send().await.unwrap();
    assert!(bo.status().as_u16() == 403 && bo.headers().get("access-control-allow-origin").is_none() && bo.headers().get("access-control-allow-private-network").is_none());
    let oo = tc.request(reqwest::Method::OPTIONS, format!("{}/artwork", proxy.base_url)).header("Origin", "https://tauri.localhost").send().await.unwrap();
    assert!(oo.status().as_u16() == 204 && oo.headers().get("access-control-allow-origin").and_then(|v| v.to_str().ok()) == Some("https://tauri.localhost") && oo.headers().get("access-control-allow-private-network").is_none());
    let svg_u = format!("{}/artwork?url={}", proxy.base_url, url::form_urlencoded::byte_serialize(format!("http://art.cadence.test:{}/img.svg", sa.port()).as_bytes()).collect::<String>());
    assert_eq!(tc.get(&svg_u).send().await.unwrap().status().as_u16(), 415);
    let ru = proxy.register_stream(mk_stream("https://example.com/song.mp3", "audio/mpeg", false, ProviderKind::Radio, None)).await;
    let tok = ru.rsplit('/').next().unwrap();
    assert!(tok.len() == 32 && tok.chars().all(|c| c.is_ascii_hexdigit()));

    let pm = PluginManager::open(tmp.clone());
    let mj = serde_json::json!({"schemaVersion":1,"id":"test.sec.plugin","name":"Sec","version":"1.0.0","permissions":["provider:stream","network","storage"],"allowedHosts":["audio.example.com"],"settingsSchema":[{"key":"apiKey","type":"string","label":"API Key","default":"","secret":true}]}).to_string();
    assert!(pm.install_package_bytes(mj.as_bytes(), "local-package", vec![]).unwrap().approved_permissions.is_empty());
    assert!(pm.validate_plugin_stream_registration("test.sec.plugin", "https://audio.example.com/a.mp3").is_err());
    pm.install_package_bytes(mj.as_bytes(), "local-package", vec!["provider:stream".into()]).unwrap();
    assert!(pm.validate_plugin_stream_registration("test.sec.plugin", "local-file:C:/Windows/win.ini").is_err() && pm.validate_plugin_stream_registration("test.sec.plugin", "https://evil.example.org/a.mp3").is_err() && pm.validate_plugin_stream_registration("test.sec.plugin", "https://audio.example.com/a.mp3").is_ok());
    pm.update_settings("test.sec.plugin", [("apiKey".into(), serde_json::json!("my-top-secret-key"))].into_iter().collect()).unwrap();
    assert!(!std::fs::read_to_string(tmp.join("plugins/registry.json")).unwrap().contains("my-top-secret-key"));
    assert_eq!(pm.list_installed().iter().find(|p| p.manifest.id == "test.sec.plugin").unwrap().settings["apiKey"].as_str(), Some("my-top-secret-key"));
    assert!(validate_plugin_stream_mime(Some("text/html".into())).is_err() && validate_plugin_stream_mime(Some("image/svg+xml".into())).is_err() && validate_plugin_stream_mime(Some("audio/mpeg; charset=binary".into())).unwrap() == "audio/mpeg");
    assert!(plugins::validate_relative_subpath("CON.txt").is_err() && plugins::validate_relative_subpath("sub/NUL").is_err());
    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn test_phase6_utf8_store_epoch_scoring_and_plugin_validation() {
    assert_eq!((statsfm::normalize_handle("üüüüü").as_str(), statsfm::normalize_handle("https://stats.fm/user/日本語").as_str(), statsfm::normalize_handle("éé/user/test").as_str()), ("üüüüü", "日本語", "éé"));
    assert!(providers::spotify::parse_spotify_url("spotify:playlist:37i9dQZF1DXcBWIGoYBM5M").is_some());
    let sym = mk_track("sym", "!!! --- ???", "Daft Punk", 200_000, ProviderKind::Youtube, "abc12345678", None);
    assert_eq!(providers::score_candidate("Get Lucky", "Other Artist", 0, &sym), 0);
    let ss = providers::score_candidate("Get Lucky", "Daft Punk", 200_000, &sym);
    assert!(!providers::passes_candidate_match("get lucky", "daft punk", 9, ss, &sym));

    let tmp = mk_tmp("phase6-reg");
    let store = Store::open_at(tmp.join("state.json"));
    let (e1, q1) = (store.current_session_epoch(), store.next_save_seq());
    let mut s1 = PersistedState::default(); s1.theme_id = "guest-old".into(); s1.statsfm_token = "tok1\r\nX-Injected: bad".into();
    store.save_with_seq_epoch(q1, e1, s1).unwrap();
    assert!(!store.get().statsfm_token.contains('\r') && !store.get().statsfm_token.contains('\n'));
    let mut ac = PersistedState::default(); ac.theme_id = "account-fresh".into(); store.set_active_in_memory(ac);
    let mut stale = PersistedState::default(); stale.theme_id = "stale-overwrite".into();
    store.save_with_seq_epoch(store.next_save_seq(), e1, stale).unwrap();
    assert_eq!(store.get().theme_id, "account-fresh");

    let pm = PluginManager::open(tmp.clone());
    assert!(pm.inspect_package_bytes(serde_json::json!({"schemaVersion":1,"id":"test.bad.dsp","name":"Bad","version":"1.0.0","permissions":["audio-dsp"],"contributions":{"audioDsp":[{"id":"b1","name":"B","filterType":"invalid-filter","frequency":1000.0,"gain":3.0,"q":1.0}]}}).to_string().as_bytes()).is_err());
    assert!(pm.inspect_package_bytes(serde_json::json!({"schemaVersion":1,"id":"test.standalone.app","name":"S","version":"1.0.0","permissions":["ui:app"],"contributions":{"apps":[{"id":"a","title":"A","subtitle":"S","icon":"x","entryHtml":"app.html"}]}}).to_string().as_bytes()).is_err());
    let _ = std::fs::remove_dir_all(&tmp);
}

#[tokio::test]
async fn test_phase6_radio_does_not_cascade_and_account_server_switch() {
    let client = Client::new();
    let bad = mk_track("radio:bad", "Jazz FM", "Live Radio", 0, ProviderKind::Radio, "not-a-valid-url", None);
    assert!(providers::resolve_track_stream(&client, &bad, &providers::new_stream_cache(), &crate::cache::SingleFlight::new(), &LinkedAccounts::default(), true, None).await.is_err());
    let tmp = mk_tmp("acct-switch");
    let mgr = account_sync::AccountManager::open(tmp.clone());
    mgr.set_sync_config(SyncMode::Local, None).unwrap();
    mgr.register(&client, "switch_tester", "StrongPass!2026", &PersistedState::default(), false, false, None, None).await.unwrap();
    assert!(mgr.is_signed_in());
    mgr.set_sync_config(SyncMode::Custom, Some("https://sync-a.example.com")).unwrap();
    assert!(mgr.status().needs_cloud_link);
    mgr.set_sync_config(SyncMode::Local, None).unwrap();
    assert_eq!(mgr.status().sync_mode, "local");
    let _ = std::fs::remove_dir_all(&tmp);
}

#[tokio::test]
async fn test_audit_v2_critical_and_high_regressions() {
    assert!(plugins::PLUGINS_ENABLED);
    let client = Client::new();
    let proxy = StreamProxyHandle::start(client.clone()).await.unwrap();
    for path in ["/plugin-app/_bridge.js", "/plugin-app/test.app/index.html", "/yt-video/dQw4w9WgXcQ"] {
        assert_eq!(client.get(format!("{}{path}", proxy.base_url)).send().await.unwrap().status().as_u16(), 404);
    }
    for bad in ["http://[fec0::1]/audio.mp3", "http://[64:ff9b:1::1]/audio.mp3", "http://nas.home.arpa/audio.mp3"] { assert!(stream_proxy::validate_public_http_url(bad).is_err()); }
    assert!(stream_proxy::validate_public_http_url_dns("http://cadence-nonexistent-ssrf-check.invalid/test").await.is_err());

    let (mut ring, mut pos) = ([0.0f32; 128], 0usize);
    let mut raw = vec![0u8; 1];
    raw.extend_from_slice(&[0x00,0x00,0x40,0x00,0x00,0x40, 0x00,0x00,0xC0,0x00,0x00,0xC0, 0x00,0x00,0x40,0x00,0x00,0x40, 0x00,0x00,0x40,0x00,0x00,0x40]);
    win_loopback_fft::decode_pcm_frames_to_mono_ring(&raw[1..], 4, 2, 6, win_loopback_fft::SampleFmt::I24, &mut ring, &mut pos);
    assert!(pos == 2 && ring[0].abs() < 1e-4 && (ring[1] - 0.5).abs() < 1e-4);
    win_loopback_fft::decode_pcm_frames_to_mono_ring(&[], 0, 2, 6, win_loopback_fft::SampleFmt::I24, &mut ring, &mut pos);
    assert_eq!(pos, 2);

    assert!(account_crypto::validate_new_password("alice", "   ab     ").is_err() && account_crypto::validate_new_password("alice", "aAaAaAaAaA").is_err() && account_crypto::validate_new_password("alice", "StrongPass!2026").is_ok());
    assert!(lyrics::select_best_lrclib_candidate(&[serde_json::json!({"trackName":"愛のうた","artistName":"Koda Kumi","duration":290.0,"syncedLyrics":"[00:10.00] もし君に"})], "愛", "Unrelated Artist", Some(290_000)).is_none());
    assert!(lyrics::select_best_lrclib_candidate(&[serde_json::json!({"trackName":"Somewhere Over The Rainbow Extended","artistName":"Other Singer","syncedLyrics":"[00:10.00] Somewhere"})], "Somewhere Over The Rainbow", "Israel Kamakawiwo'ole", None).is_none());

    let voicings = chords::parse_ug_applicature(&serde_json::json!({"applicature":{"G":[{"fret":3,"frets":[1,1,2,3,3,1],"fingers":[1,1,2,4,3,1],"listCapos":[{"fret":1,"startString":5,"lastString":0,"finger":1}]}]}}));
    let g = &voicings["G"][0];
    assert_eq!((g.base_fret, &g.frets, g.barres[0].fret, g.barres[0].from_string, g.barres[0].to_string), (3, &vec![3,5,5,4,3,3], 3, 0, 5));

    let tmp = mk_tmp("audit-v2");
    assert!(account_crypto::try_decrypt_secret_field(&tmp, "enc:v1:invalid-payload").is_err() && !tmp.join(".cadence_dk").exists());
    let mgr = account_sync::AccountManager::open(tmp.clone());
    mgr.set_sync_config(SyncMode::Local, None).unwrap();
    mgr.register(&client, "crdt_readd", "StrongPass!2026", &PersistedState::default(), false, false, None, None).await.unwrap();
    let mut sa = PersistedState::default(); sa.favorites.push(mk_track("yt-readd-1", "Track One", "Artist", 180_000, ProviderKind::Youtube, "dQw4w9WgXcQ", None));
    mgr.record_signed_in_save(&sa).unwrap(); mgr.record_signed_in_save(&PersistedState::default()).unwrap(); mgr.record_signed_in_save(&sa).unwrap();
    let l = mgr.hydrate_initial_state(&PersistedState::default());
    assert!(l.favorites.len() == 1 && l.favorites[0].id == "yt-readd-1");
    let _ = std::fs::remove_dir_all(&tmp);
}

#[tokio::test]
async fn test_plugin_v2_bundled_catalog_ui_skins_and_zip_roundtrip() {
    let tmp = mk_tmp("plugin-v2");
    let (data_dir, bdir) = (tmp.join("data"), tmp.join("bundled"));
    std::fs::create_dir_all(bdir.join("previews/community.test-skin/assets")).unwrap();
    let mj = serde_json::json!({"schemaVersion":1,"id":"community.test-skin","name":"Test Studio Skin","version":"1.0.0","author":"Cadence Test","tagline":"Machined","description":"Verifies skin","previewImage":"assets/preview.webp","minAppVersion":"1.3.0","official":true,"category":"ui","license":"MIT","homepage":"https://cadence-self-omega.vercel.app/#plugins","entry":null,"permissions":["ui:customize","ui:widget"],"allowedHosts":[],"contributions":{"themes":[],"shaders":[],"eqPresets":[],"audioDsp":[],"providers":[],"commands":[],"apps":[],"uiSkins":[{"id":"test-console","name":"Test Console","description":"Test skin","cssFile":"skin.css"}],"widgets":[{"id":"test-vu","title":"Test VU","slot":"transport","entryHtml":"widget.html","widthPx":140,"heightPx":36,"defaultEnabled":true}]},"settingsSchema":[]});
    let prev = b"RIFF\x10\x00\x00\x00WEBPVP8 ";
    let zb = plugins::build_zip_package(&[("cadence-plugin.json", &serde_json::to_vec_pretty(&mj).unwrap()), ("skin.css", b".transport-dock { border-radius: 8px; }"), ("widget.html", b"<!doctype html><html><body><script src=\"../_bridge.js\"></script></body></html>"), ("assets/preview.webp", prev)]).unwrap();
    let sha = account_crypto::sha256_hex(&zb);
    std::fs::write(bdir.join("community.test-skin.cadence-plugin"), &zb).unwrap();
    std::fs::write(bdir.join("previews/community.test-skin/assets/preview.webp"), prev).unwrap();
    let mut cm = mj; cm["sha256"] = serde_json::Value::String(sha.clone());
    std::fs::write(bdir.join("catalog.json"), serde_json::to_vec_pretty(&serde_json::json!({"schemaVersion":1,"updatedAt":"2026-12-14T00:00:00Z","plugins":[{"manifest":cm,"downloadUrl":"https://cadence-self-omega.vercel.app/api/marketplace/v1/packages/community.test-skin","sha256":sha,"packageSize":zb.len(),"downloads":0,"featured":true}]})).unwrap()).unwrap();

    let pm = plugins::PluginManager::open(data_dir);
    pm.set_bundled_dir(bdir);
    let fast = pm.get_cached_or_bundled_catalog();
    assert!(fast.source == "bundled" && fast.entries.len() == 1 && fast.entries[0].bundled && pm.resolve_preview_file("community.test-skin", "assets/preview.webp").is_ok());
    let rec = pm.install_official(&Client::new(), "community.test-skin", vec!["ui:customize".into(), "ui:widget".into()]).await.unwrap();
    assert!(rec.manifest.id == "community.test-skin" && rec.enabled && pm.read_plugin_skin_css("community.test-skin", "skin.css").unwrap().contains("border-radius: 8px") && pm.resolve_plugin_app_file("community.test-skin", "widget.html").is_ok());
    assert_eq!(pm.update_approved_permissions("community.test-skin", vec!["ui:widget".into()]).unwrap(), vec!["ui:widget".to_string()]);
    assert!(pm.read_plugin_skin_css("community.test-skin", "skin.css").is_err());
    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn test_bts_swim_rejects_instrumentals_and_prefers_studio_vocals() {
    let target = mk_track("target-swim", "SWIM", "BTS", 184_000, ProviderKind::Spotify, "target-swim", None);
    let studio = mk_track("yt-studio", "SWIM", "BTS - Topic", 184_000, ProviderKind::Youtube, "yt-studio", Some("MUSIC_VIDEO_TYPE_ATV"));
    let mv = mk_track("yt-mv", "BTS (방탄소년단) 'SWIM' Official MV", "HYBE LABELS", 205_000, ProviderKind::Youtube, "yt-mv", Some("MUSIC_VIDEO_TYPE_OMV"));
    let inst = mk_track("yt-inst", "BTS - SWIM (Instrumental)", "Kpop Inst", 184_000, ProviderKind::Youtube, "yt-inst", Some("MUSIC_VIDEO_TYPE_UGC"));
    let mr = mk_track("yt-mr", "SWIM - BTS (MR / Off Vocal)", "Karaoke Studio", 184_000, ProviderKind::Youtube, "yt-mr", Some("MUSIC_VIDEO_TYPE_UGC"));
    let piano = mk_track("yt-piano", "BTS - SWIM (Piano Cover)", "DooPiano", 185_000, ProviderKind::Youtube, "yt-piano", Some("MUSIC_VIDEO_TYPE_UGC"));
    let slow = mk_track("yt-slow", "BTS - SWIM (Slowed + Reverb)", "Slowed Vibes", 215_000, ProviderKind::Youtube, "yt-slow", Some("MUSIC_VIDEO_TYPE_UGC"));
    let sc = |t: &Track| providers::score_candidate(&target.title, &target.artist, target.duration_ms, t);
    let (ss, smv, si, smr, sp, ssl) = (sc(&studio), sc(&mv), sc(&inst), sc(&mr), sc(&piano), sc(&slow));
    assert!(ss > smv && ss > si + 150 && ss > smr + 150 && ss > sp + 100 && ss > ssl + 100);
    let qr = |t: &Track| providers::youtube::query_relevance_score("BTS SWIM", t);
    assert!(qr(&studio) > qr(&inst) && qr(&studio) > qr(&piano));
    let ranked = providers::rank_matching_candidates(vec![inst, piano, mr, slow, mv, studio], &target, None);
    assert!(!ranked.is_empty() && ranked[0].id == "yt-studio" && !ranked.iter().any(|t| t.id == "yt-inst" || t.id == "yt-mr"));
}

#[test]
fn test_lrclib_skips_instrumental_and_duration_mismatched_synced_lyrics() {
    let items = vec![
        serde_json::json!({"trackName":"SWIM","artistName":"BTS","albumName":"SWIM","duration":184.0,"instrumental":true,"syncedLyrics":null,"plainLyrics":null}),
        serde_json::json!({"trackName":"SWIM","artistName":"BTS","albumName":"SWIM (Live Stadium)","duration":260.0,"instrumental":false,"syncedLyrics":"[00:10.00] Live intro...","plainLyrics":"Live intro..."}),
        serde_json::json!({"trackName":"SWIM","artistName":"BTS","albumName":"SWIM","duration":185.0,"instrumental":false,"syncedLyrics":"[00:12.40] Dive into the deep blue\n[00:16.80] Keep swimming with you","plainLyrics":"Dive into the deep blue\nKeep swimming with you"}),
    ];
    let (p, _) = lyrics::select_best_lrclib_candidate(&items, "SWIM", "BTS", Some(184_000)).unwrap();
    assert!(p["instrumental"].as_bool() == Some(false) && p["duration"].as_f64() == Some(185.0) && p["syncedLyrics"].as_str().is_some());
}

#[test]
fn test_user_profile_sanitize_and_crdt_vault_sync() {
    let mut bad = crate::models::UserProfile {
        display_name: "  Alex\x00\nStudio  ".into(), pronouns: "they/them".into(), bio: "Music lover\x07\nLine two".into(), status_emoji: "🎧".into(), status_text: "Spinning vinyl".into(), location: "Seoul".into(),
        avatar_mode: "invalid-mode".into(), avatar_image: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=".into(), avatar_emoji: "💿".into(), avatar_gradient: "sunset".into(), avatar_shape: "triangle".into(), avatar_frame: "unknown".into(),
        banner_mode: "image".into(), banner_image: "javascript:alert(1)".into(), banner_gradient: "aurora".into(), banner_focal_y: 250, profile_accent: "not-hex".into(), card_style: "invalid".into(),
        favorite_genres: vec!["K-Pop".into(),"Synthwave".into(),"Jazz".into(),"Rock".into(),"Lo-Fi".into(),"House".into(),"Extra".into()],
        badges: vec!["Vinyl".into(),"Hi-Fi".into(),"Night Owl".into(),"Audiophile".into(),"Overflow".into()],
        pinned_track: None, pinned_playlist_ids: vec!["pl-1".into(),"".into(),"pl-2".into(),"pl-3".into(),"pl-4".into(),"pl-5".into()],
        social_links: vec![crate::models::ProfileSocialLink { label: "Site".into(), url: "https://cadence.app".into() }, crate::models::ProfileSocialLink { label: "Bad".into(), url: "javascript:alert(1)".into() }, crate::models::ProfileSocialLink { label: "Insecure".into(), url: "http://example.com".into() }],
        show_now_playing: true, show_stats_summary: true,
    };
    bad.sanitize();
    assert_eq!((bad.display_name.as_str(), bad.avatar_mode.as_str(), bad.avatar_image.is_empty(), bad.banner_image.is_empty(), bad.banner_focal_y, bad.profile_accent.is_empty(), bad.avatar_shape.as_str(), bad.avatar_frame.as_str(), bad.card_style.as_str()), ("AlexStudio", "initials", true, true, 100, true, "squircle", "none", "glass"));
    assert_eq!((bad.favorite_genres.len(), bad.badges.len(), bad.pinned_playlist_ids.len(), bad.social_links.len(), bad.social_links[0].url.as_str()), (6, 4, 4, 1, "https://cadence.app"));

    let (mut so, mut sn) = (PersistedState::default(), PersistedState::default());
    so.user_profile.display_name = "Old Name".into(); so.user_profile.profile_accent = "#ff5500".into();
    sn.user_profile.display_name = "New Studio".into(); sn.user_profile.profile_accent = "#38bdf8".into();
    let (po, pn) = (account_sync::PortableProfileV1::from_persisted(&so, 1000), account_sync::PortableProfileV1::from_persisted(&sn, 2500));
    assert_ne!(po.content_hash(), pn.content_hash());
    let m = account_sync::merge_portable_profiles(&po, &pn, 3000);
    assert!(m.user_profile.display_name == "New Studio" && m.user_profile.profile_accent == "#38bdf8" && m.apply_to_device_state(&PersistedState::default()).user_profile.display_name == "New Studio");
}

#[test]
fn test_plugin_zip_rejects_case_insensitive_duplicate_entries() {
    let zb = plugins::build_zip_package(&[("cadence-plugin.json", b"{}"), ("Skin.css", b"body{}"), ("skin.css", b"body{color:red}")]).unwrap();
    let tmp = mk_tmp("dup-zip");
    assert!(plugins::extract_zip_package(&zb, &tmp).is_err());
    let _ = std::fs::remove_dir_all(&tmp);
}

#[test]
fn test_phase1_swim_and_verity_matching_lyrics_and_wasapi_layout() {
    assert_eq!((text_util::clean_title("Bohemian Rhapsody - 2011 (Remastered)").as_str(), text_util::primary_artist_name("Unknown Artist").as_str(), text_util::primary_artist_name("SoundCloud").as_str(), text_util::primary_artist_name("Various Artists").as_str()), ("Bohemian Rhapsody", "", "", ""));
    assert!(text_util::detect_variant_flags("SWIM (반주)").has(text_util::VariantFlags::INSTRUMENTAL) && text_util::detect_variant_flags("SWIM インスト").has(text_util::VariantFlags::INSTRUMENTAL) && text_util::detect_variant_flags("SWIM минус").has(text_util::VariantFlags::INSTRUMENTAL));
    assert!(text_util::detect_variant_flags("SWIM 커버").has(text_util::VariantFlags::COVER) && text_util::detect_variant_flags("BTS - SWIM (HENRY R$ VIP)").has(text_util::VariantFlags::REMIX));
    assert!(text_util::detect_title_mashup_flag("misery. x It's me, It's Verity") && !text_util::detect_title_mashup_flag("It's me, It's Verity"));

    let mut swim = mk_track("yt-qZTVU04UOO4", "SWIM", "BTS", 159_000, ProviderKind::Youtube, "qZTVU04UOO4", None); swim.album = "ARIRANG".into();
    let sc_anna = mk_track("sc-2287299974", "SWIM - BTS (New album)", "ANNA", 146_000, ProviderKind::Soundcloud, "2287299974", None);
    let au_vip = mk_track("au-vip", "BTS - SWIM (HENRY R$ VIP)", "HENRY R$", 159_000, ProviderKind::Audius, "vip", None);
    assert!(!providers::is_verified_studio_cross_match(&swim, &sc_anna) && !providers::is_verified_studio_cross_match(&swim, &au_vip));

    let ver = mk_track("yt-9jNqEN2wLB8", "It's me, It's Verity", "Horror Skunx", 122_000, ProviderKind::Youtube, "9jNqEN2wLB8", None);
    let mash = mk_track("sc-mash", "misery. x It's me, It's Verity", "Trashinated", 122_000, ProviderKind::Soundcloud, "2369153693", None);
    let meme = mk_track("sc-meme", "ITS ME ITS VERITY (BOI TUFF ALERT)", "KAS.", 122_000, ProviderKind::Soundcloud, "2363233844", None);
    assert!(!providers::is_verified_studio_cross_match(&ver, &mash) && !providers::is_verified_studio_cross_match(&ver, &meme));

    assert!(lyrics::validate_and_parse_lrclib_item(&serde_json::json!({"trackName":"SWIM - Trust","artistName":"BTS","duration":159.0,"instrumental":false,"syncedLyrics":"[00:05.00] Wrong"}), "SWIM", "BTS", Some(159_000), false).is_none());
    assert!(lyrics::validate_and_parse_lrclib_item(&serde_json::json!({"trackName":"SWIM","artistName":"BTS","duration":159.0,"instrumental":true,"plainLyrics":"Instrumental"}), "SWIM", "BTS", Some(159_000), false).is_none());
    let lrc = "[00:03.49] Line 1\n[00:15.00] Line 2\n[00:35.00] Line 3\n[01:00.00] Line 4\n[01:30.00] Line 5\n[02:10.00] Line 6\n[02:38.42] Final line";
    assert!(!lyrics::validate_synced_lrc(lrc, Some(159), Some(147)) && !lyrics::validate_synced_lrc(lrc, Some(244), Some(244)) && lyrics::validate_synced_lrc(lrc, Some(159), Some(159)));
    assert!(lyrics::validate_and_parse_lrclib_item(&serde_json::json!({"trackName":"It's me, It's Verity","artistName":"Horror Skunx","duration":122.0,"instrumental":false,"syncedLyrics":"[00:05.00] Hey it's me\n[00:10.00] It's Verity","plainLyrics":"Hey it's me\nIt's Verity"}), "Hey it's me, it's Verity", "Horror Skunx", Some(122_000), false).is_some());

    #[cfg(target_os = "windows")]
    {
        use crate::win_loopback_fft::{WaveFormatEx, WaveFormatExtensible};
        assert_eq!((std::mem::size_of::<WaveFormatEx>(), std::mem::size_of::<WaveFormatExtensible>(), std::mem::offset_of!(WaveFormatExtensible, sub_format)), (18, 40, 24));
        let mut raw = [0u8; 40]; raw[0..2].copy_from_slice(&0xfffeu16.to_le_bytes()); raw[16..18].copy_from_slice(&22u16.to_le_bytes());
        let g = windows_core::GUID::from_u128(0x00000003_0000_0010_8000_00aa00389b71);
        unsafe { let p = raw.as_mut_ptr() as *mut WaveFormatExtensible; std::ptr::write_unaligned(std::ptr::addr_of_mut!((*p).sub_format), g); assert_eq!(std::ptr::read_unaligned(std::ptr::addr_of!((*p).sub_format)), g); }
    }
}

#[tokio::test]
#[ignore]
async fn live_verify_swim_and_verity_stream_and_lyrics() {
    let (client, cache, flight, acc) = (Client::builder().timeout(Duration::from_secs(25)).build().unwrap(), providers::new_stream_cache(), crate::cache::SingleFlight::new(), LinkedAccounts::default());
    let lc = crate::cache::SingleFlightCache::new(Duration::from_secs(60), 16);
    let mut swim = mk_track("yt-qZTVU04UOO4", "SWIM", "BTS", 159_000, ProviderKind::Youtube, "qZTVU04UOO4", None); swim.album = "ARIRANG".into();
    assert_eq!(providers::resolve_track_stream(&client, &swim, &cache, &flight, &acc, true, None).await.unwrap().provider, ProviderKind::Youtube);
    let sl = lyrics::fetch_lyrics(&client, &lc, "SWIM", "BTS", Some("ARIRANG"), Some(159_000)).await.unwrap();
    assert!(!sl.instrumental && if let Some(ref s) = sl.synced_lyrics { lyrics::validate_synced_lrc(s, Some(159), Some(159)) } else { sl.plain_lyrics.is_some() });
    let ver = mk_track("yt-9jNqEN2wLB8", "It's me, It's Verity", "Horror Skunx", 122_000, ProviderKind::Youtube, "9jNqEN2wLB8", None);
    assert_eq!(providers::resolve_track_stream(&client, &ver, &cache, &flight, &acc, true, None).await.unwrap().provider, ProviderKind::Youtube);
    if let Ok(vl) = lyrics::fetch_lyrics(&client, &lc, "It's me, It's Verity", "Horror Skunx", None, Some(122_000)).await {
        assert!(!vl.instrumental && vl.synced_lyrics.as_deref().map_or(true, |s| lyrics::validate_synced_lrc(s, Some(122), Some(122))));
    }
}

#[test]
fn test_phase6_mime_aliases_zip_backslash_catalog_cache_and_local_library() {
    for (raw, exp) in [("audio/x-flac","audio/flac"),("audio/x-m4a; codecs=mp4a","audio/mp4"),("audio/x-wav","audio/wav"),("audio/mp3","audio/mpeg"),("audio/aacp","audio/aac")] {
        assert_eq!(crate::validate_plugin_stream_mime(Some(raw.into())).unwrap(), exp);
    }
    assert!(crate::validate_plugin_stream_mime(Some("text/html".into())).is_err());

    let tmp = mk_tmp("phase6");
    let zb = plugins::build_zip_package(&[("assets\\", b""), ("cadence-plugin.json", b"{}"), ("assets/icon.txt", b"ok")]).unwrap();
    plugins::extract_zip_package(&zb, &tmp.join("ext")).unwrap();
    assert!(tmp.join("ext/assets/icon.txt").is_file());

    let pm = plugins::PluginManager::open(tmp.join("data"));
    let cf = tmp.join("data/plugins/catalog-cache.json");
    std::fs::write(&cf, r#"{"plugins":[{"id":"stale.plugin"}]}"#).unwrap();
    pm.set_catalog_url("https://example.com/custom-catalog.json").unwrap();
    assert!(!cf.is_file());

    let (fa, fb) = (tmp.join("music_a"), tmp.join("music_b"));
    std::fs::create_dir_all(&fa).unwrap(); std::fs::create_dir_all(&fb).unwrap();
    std::fs::write(fa.join("Beyoncé - Halo.mp3"), b"ID3fake").unwrap();
    std::fs::write(fb.join("Other - Track.mp3"), b"ID3fake").unwrap();
    let lm = serde_json::json!({"schemaVersion":1,"id":"cadence.local-library","name":"Local Music Library","version":"1.0.0","author":"Cadence","description":"Local","minAppVersion":"1.3.0","official":true,"category":"providers","license":"MIT","permissions":["local-folders","provider:stream"],"allowedHosts":[],"contributions":{},"settingsSchema":[{"key":"folderPath","label":"Music Folder","type":"folder","default":""},{"key":"recursive","label":"Recursive","type":"boolean","default":true},{"key":"readEmbeddedTags","label":"Read Tags","type":"boolean","default":false}]});
    pm.install_package_bytes(&plugins::build_zip_package(&[("cadence-plugin.json", &serde_json::to_vec(&lm).unwrap())]).unwrap(), "official", vec!["local-folders".into(), "provider:stream".into()]).unwrap();
    pm.update_settings("cadence.local-library", [("folderPath".into(), serde_json::json!(fa.to_string_lossy())), ("readEmbeddedTags".into(), serde_json::json!(false))].into_iter().collect()).unwrap();
    let found = pm.scan_local_library(Some("beyonce")).unwrap();
    assert!(found.len() == 1 && pm.resolve_local_track(&found[0].source_id).is_ok());
    pm.update_settings("cadence.local-library", [("folderPath".into(), serde_json::json!(fb.to_string_lossy())), ("readEmbeddedTags".into(), serde_json::json!(false))].into_iter().collect()).unwrap();
    assert!(pm.resolve_local_track(&found[0].source_id).is_err());
    let _ = std::fs::remove_dir_all(&tmp);
}

#[tokio::test]
async fn test_v153_regressions() {
    // 1. Bug #2: session.enc is cleanly rewritten after sign_out + re-sign-in (last_session_file_sha reset)
    let tmp = mk_tmp("v153");
    let client = Client::new();
    let mgr = account_sync::AccountManager::open(tmp.join("acct"));
    mgr.set_sync_config(SyncMode::Local, None).unwrap();
    mgr.register(&client, "v153_user", "StrongPass!2026", &PersistedState::default(), false, true, None, None).await.unwrap();
    assert!(tmp.join("acct/accounts/session.enc").is_file());
    mgr.sign_out(&client, PersistedState::default()).await.unwrap();
    assert!(!tmp.join("acct/accounts/session.enc").is_file());
    mgr.sign_in(&client, "v153_user", "StrongPass!2026", &PersistedState::default(), false, true, None, None).await.unwrap();
    assert!(tmp.join("acct/accounts/session.enc").is_file());

    // 2. Bug #8: /plugin-preview sets sandbox CSP & X-Content-Type-Options: nosniff
    let bdir = tmp.join("bundled");
    std::fs::create_dir_all(bdir.join("previews/cadence.preview-test/assets")).unwrap();
    std::fs::write(bdir.join("previews/cadence.preview-test/assets/p.webp"), b"RIFF\x10\x00\x00\x00WEBPVP8 ").unwrap();
    let pm = Arc::new(plugins::PluginManager::open(tmp.join("plugs")));
    pm.set_bundled_dir(bdir);
    let proxy = StreamProxyHandle::start(client.clone()).await.unwrap();
    proxy.set_plugin_manager(pm).await;
    let pr = client.get(format!("{}/plugin-preview/cadence.preview-test/assets/p.webp", proxy.base_url)).send().await.unwrap();
    assert_eq!(pr.status().as_u16(), 200);
    assert!(pr.headers().get("content-security-policy").and_then(|v| v.to_str().ok()).unwrap_or("").contains("sandbox"));
    assert_eq!(pr.headers().get("x-content-type-options").and_then(|v| v.to_str().ok()), Some("nosniff"));

    // 3. Bug #7: open_external_url scheme gate only allows https/http public URLs
    assert!(stream_proxy::validate_public_http_url("https://cadence-self-omega.vercel.app").is_ok());
    for bad in ["javascript:alert(1)", "file:///C:/Windows/win.ini", "http://127.0.0.1/x", "ms-msdt:/id"] {
        assert!(stream_proxy::validate_public_http_url(bad).is_err());
    }

    // 4. Bug #9: read_body_capped enforces hard size cap
    let cap_l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let cap_a = cap_l.local_addr().unwrap();
    tokio::spawn(async move { let _ = axum::serve(cap_l, Router::new().route("/big", get(|| async { vec![b'A'; 4096] }))).await; });
    let big_resp = client.get(format!("http://{cap_a}/big")).send().await.unwrap();
    assert!(http_util::read_body_capped(big_resp, 1024, Duration::from_secs(5)).await.is_err());

    // 5. Bug #23 & #25: YouTube InnerTube tries ANDROID -> ANDROID_VR -> IOS in sequence on retryable failures
    let seen_clients = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let sc_srv = Arc::clone(&seen_clients);
    let yt_l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let yt_a = yt_l.local_addr().unwrap();
    tokio::spawn(async move {
        let app = Router::new().route("/player", axum::routing::post(move |axum::Json(v): axum::Json<serde_json::Value>| {
            let log = Arc::clone(&sc_srv);
            async move {
                if let Some(cn) = v.pointer("/context/client/clientName").and_then(|x| x.as_str()) { log.lock().unwrap().push(cn.into()); }
                axum::Json(serde_json::json!({"playabilityStatus":{"status":"OK"},"streamingData":{}}))
            }
        }));
        let _ = axum::serve(yt_l, app).await;
    });
    assert!(providers::youtube::resolve_audio_stream_at_endpoint(&client, &format!("http://{yt_a}/player"), "dQw4w9WgXcQ", &LinkedAccounts::default()).await.is_err());
    assert_eq!(*seen_clients.lock().unwrap(), vec!["ANDROID", "ANDROID_VR", "IOS"]);

    let _ = std::fs::remove_dir_all(&tmp);
}
