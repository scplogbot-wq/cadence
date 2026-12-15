use regex::Regex;
use reqwest::Client;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, LazyLock, Mutex as StdMutex};
use std::time::{Duration, Instant};
use tokio::sync::{watch, RwLock};

pub(crate) use crate::lyrics::decode_html_entities;
use crate::lyrics::{ascii_lower_with, clean_title, primary_artist_name};
use crate::models::{ChordBarre, ChordChartData, ChordChartVersion, ChordVoicing};

const CHORD_HTTP_TIMEOUT: Duration = Duration::from_secs(12);
const CHORD_CACHE_TTL: Duration = Duration::from_secs(30 * 60);
const CHORD_CACHE_MAX: usize = 64;
const CHORD_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const CHORD_TITLE_MARKERS: &[&str] = &[
    "(remaster", "[remaster", "(radio edit", "[radio edit", "(single version", "(album version",
    "(acoustic", "[acoustic", "(live", "[live", "(deluxe", "(bonus", "(slowed", "(sped up",
    " - remaster", " - radio edit", " - single", " - acoustic", " - live",
];

static CHORD_CACHE: LazyLock<RwLock<HashMap<String, (Instant, ChordChartData)>>> =
    LazyLock::new(|| RwLock::new(HashMap::with_capacity(CHORD_CACHE_MAX)));
static CHORD_INFLIGHT: LazyLock<StdMutex<HashMap<String, watch::Sender<bool>>>> =
    LazyLock::new(|| StdMutex::new(HashMap::new()));

macro_rules! re { ($pat:expr) => { LazyLock::new(|| Regex::new($pat).unwrap()) }; }
static DATA_CONTENT_RE: LazyLock<Regex> = re!(r#"class="js-store"[^>]*data-content="([^"]+)""#);
static DATA_CONTENT_FALLBACK_RE: LazyLock<Regex> = re!(r#"data-content="([^"]+)""#);
static CAPO_TEXT_RE: LazyLock<Regex> = re!(r"(?i)\bcapo(?:\s+on)?(?:\s+fret)?\s*[:#-]?\s*(\d{1,2})\b");
static GT_LINK_RE: LazyLock<Regex> = re!(r#"href="(/(?:[a-z0-9])/(?:[a-z0-9-]+)/\d+\.html)"[^>]*>([^<]+)<"#);
static GT_PRE_RE: LazyLock<Regex> = re!(r"(?is)<pre[^>]*>(.*?)</pre>");
static GT_PAIR_RE: LazyLock<Regex> = re!(r#"(?is)<div[^>]*class="[^"]*js-text-tab[^"]*"[^>]*>(.*?)</div>"#);
static GT_ROW_RE: LazyLock<Regex> = re!(r#"(?is)<span[^>]*class="[^"]*js-tab-row[^"]*"[^>]*>(.*?)</span>"#);
static GT_CHORD_SPAN_RE: LazyLock<Regex> = re!(r#"(?is)<span[^>]*class="[^"]*gt-chord[^"]*"[^>]*>(.*?)</span>"#);
static HTML_TAG_RE: LazyLock<Regex> = re!(r"(?is)<[^>]+>");
static CE_RESULT_BLOCK_RE: LazyLock<Regex> = re!(r#"(?is)<div[^>]*class="[^"]*song-title-singers[^"]*"[^>]*>(.*?)</div>"#);
static CE_SONG_TITLE_RE: LazyLock<Regex> = re!(r#"(?is)<a[^>]*href="(https?://(?:www\.)?chordseasy\.com/song/\d+/[^"]+)"[^>]*class="[^"]*song-title[^"]*"[^>]*>(.*?)</a>"#);
static CE_AUTHOR_RE: LazyLock<Regex> = re!(r#"(?is)<a[^>]*class="[^"]*author-item[^"]*"[^>]*>(.*?)</a>"#);
static CE_H1_RE: LazyLock<Regex> = re!(r#"(?is)<h1[^>]*>(.*?)</h1>"#);
static CE_DATA_KEY_RE: LazyLock<Regex> = re!(r#"(?i)data-key="([^"]{1,12})""#);
static CE_NOTE_CHORD_RE: LazyLock<Regex> = re!(r#"(?is)song-lyric-note.*?class="[^"]*hopamchuan_chord[^"]*"[^>]*>([^<]+)<"#);
static CE_LINE_RE: LazyLock<Regex> = re!(r#"(?is)<div[^>]*class="[^"]*chord_lyric_line([^"]*)"[^>]*>(.*?)</div>"#);
static CE_FALLING_AFTER_RE: LazyLock<Regex> = re!(r#"(?is)<span[^>]*class="[^"]*falling_chars_after[^"]*"[^>]*>.*?</span>"#);
static CE_CHORD_INLINE_RE: LazyLock<Regex> = re!(r#"(?is)<span[^>]*class="[^"]*hopamchuan_chord_inline[^"]*"[^>]*>.*?<span[^>]*class="[^"]*hopamchuan_chord[^"]*"[^>]*>(.*?)</span>.*?</span>"#);
static CE_SECTION_LABEL_RE: LazyLock<Regex> = re!(r"(?i)^(intro|verse|pre-?chorus|post-?chorus|chorus|bridge|outro|interlude|instrumental|solo|hook|refrain|tag|coda|ending|rap|break|pre-?bridge)(?:\s+\d+)?(?:\s*[-–—:(].*)?$");
static GG_SEARCH_ROW_RE: LazyLock<Regex> = re!(r#"(?is)<tr>\s*<td>\s*<a[^>]+href="(https?://(?:www\.)?gitagram\.com/chords/[^"]+)"[^>]*>.*?<span[^>]*class="[^"]*title[^"]*"[^>]*>(.*?)</span>.*?<span[^>]*class="[^"]*subtitle[^"]*"[^>]*>(.*?)</span>.*?</tr>"#);
static GG_PRE_RE: LazyLock<Regex> = re!(r#"(?is)<pre(?:[^>]*data-key="([^"]{1,12})")?[^>]*>(.*?)</pre>"#);
static CHORD_TOKEN_RE: LazyLock<Regex> = re!(r"^[A-G][#b]?(?:maj|min|m|dim|aug|sus|add|M)?\d*(?:sus[24]|add\d+|maj\d+)?(?:/[A-G][#b]?)?$");
static CHORDPRO_BRACKET_RE: LazyLock<Regex> = re!(r"\[([A-G][#b]?(?:maj|min|m|dim|aug|sus|add|M)?\d*(?:sus[24]|add\d+|maj\d+)?(?:/[A-G][#b]?)?)\]");
static ARTIST_SPLIT_RE: LazyLock<Regex> = re!(r"(?i)\s*(?:,|;|&|\bfeat\.?\b|\bft\.?\b|\bfeaturing\b|\band\b|\bx\b)\s*");

#[derive(Debug, Clone)]
pub(crate) struct RankedCandidate {
    pub(crate) version: ChordChartVersion,
    pub(crate) score: f64,
    pub(crate) match_confidence: &'static str,
}

#[derive(Debug)]
enum FetchErr { Network, Http(u16), Decode }

pub(crate) fn clean_chord_title(raw: &str) -> String {
    let base = clean_title(raw);
    if !base.as_bytes().iter().any(|&b| matches!(b, b'(' | b'[' | b'-')) {
        return base;
    }
    let end = ascii_lower_with(&base, |low| {
        let mut end = base.len();
        for marker in CHORD_TITLE_MARKERS {
            if let Some(idx) = low[..end].find(marker) {
                if idx > 0 { end = idx; }
            }
        }
        end
    });
    base[..end].trim().trim_end_matches('-').trim().to_string()
}

pub(crate) fn strip_artist_qualifiers(raw: &str) -> String {
    let mut s = primary_artist_name(raw);
    if let Some(idx) = s.find('(') {
        if idx > 0 { s.truncate(idx); }
    }
    s.trim().to_string()
}

fn split_artist_credits(raw: &str) -> Vec<String> {
    let mut out = Vec::new();
    for part in ARTIST_SPLIT_RE.split(raw) {
        let mut s = part.trim();
        if let Some(idx) = s.find('(') {
            if idx > 0 { s = s[..idx].trim(); }
        }
        if !s.is_empty() && !out.iter().any(|x: &String| x.eq_ignore_ascii_case(s)) {
            out.push(s.to_string());
        }
    }
    out
}

pub(crate) fn artist_similarity(target_artist: &str, cand_artist: &str) -> f64 {
    let mut best = token_similarity(target_artist, cand_artist);
    let target_parts = split_artist_credits(target_artist);
    let cand_parts = split_artist_credits(cand_artist);
    for tp in &target_parts {
        let tp_low = tp.to_ascii_lowercase();
        for cp in &cand_parts {
            best = best.max(token_similarity(tp, cp));
            if best < 0.85 && tp_low.len() >= 3 && cp.len() >= 3 {
                let cp_low = cp.to_ascii_lowercase();
                if tp_low.contains(&cp_low) || cp_low.contains(&tp_low) {
                    best = 0.85;
                }
            }
        }
    }
    best
}

fn is_traditional_or_misc_artist(artist: &str) -> bool {
    let low = artist.trim().to_ascii_lowercase();
    !low.is_empty() && ["misc", "traditional", "christmas", "hymn", "unknown", "various", "public domain", "folk", "carol"]
        .iter().any(|kw| low.contains(kw))
}

pub(crate) fn classify_chord_match(
    clean_target_title: &str, raw_target_artist: &str, cand_title: &str, cand_artist: &str, manual_query: bool,
) -> Option<(f64, f64, &'static str)> {
    let clean_song = clean_chord_title(cand_title);
    let title_sim = token_similarity(clean_target_title, &clean_song);
    let has_artist = !strip_artist_qualifiers(raw_target_artist).is_empty();
    let art_sim = if has_artist { artist_similarity(raw_target_artist, cand_artist) } else { 0.0 };

    if manual_query {
        let q_sim = token_similarity(clean_target_title, &format!("{cand_artist} {cand_title}")).max(title_sim);
        let q_artist = artist_similarity(clean_target_title, cand_artist);
        return (q_sim >= 0.30 || q_artist >= 0.50).then(|| (q_sim, q_artist.max(art_sim), "manual"));
    }
    if title_sim < 0.72 { return None; }
    if !has_artist || art_sim >= 0.45 { return Some((title_sim, art_sim, "exact")); }
    let title_tokens = normalize_tokens(clean_target_title).len();
    (title_sim >= 0.94 && (is_traditional_or_misc_artist(cand_artist) || title_tokens >= 3))
        .then_some((title_sim, art_sim, "cover"))
}

pub(crate) fn normalize_tokens(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    for ch in text.chars() {
        if ch.is_alphanumeric() {
            if ch.is_ascii() { cur.push(ch.to_ascii_lowercase()); }
            else { for lc in ch.to_lowercase() { cur.push(lc); } }
        } else if ch != '\'' && ch != '\u{2019}' && !cur.is_empty() {
            out.push(std::mem::take(&mut cur));
        }
    }
    if !cur.is_empty() { out.push(cur); }
    out
}

pub(crate) fn token_similarity(a: &str, b: &str) -> f64 {
    let ta = normalize_tokens(a);
    let tb = normalize_tokens(b);
    if ta.is_empty() || tb.is_empty() { return 0.0; }
    if ta == tb { return 1.0; }
    let mut ua: Vec<&str> = ta.iter().map(String::as_str).collect();
    let mut ub: Vec<&str> = tb.iter().map(String::as_str).collect();
    ua.sort_unstable(); ua.dedup();
    ub.sort_unstable(); ub.dedup();
    let (mut i, mut j, mut inter) = (0, 0, 0usize);
    while i < ua.len() && j < ub.len() {
        match ua[i].cmp(ub[j]) {
            std::cmp::Ordering::Equal => { inter += 1; i += 1; j += 1; }
            std::cmp::Ordering::Less => i += 1,
            std::cmp::Ordering::Greater => j += 1,
        }
    }
    if inter == 0 { 0.0 } else { (2.0 * inter as f64) / (ua.len() + ub.len()) as f64 }
}

pub(crate) fn validate_chord_url(raw: &str) -> Result<url::Url, String> {
    let parsed = url::Url::parse(raw.trim()).map_err(|_| "Invalid chord chart URL".to_string())?;
    if parsed.scheme() != "https" {
        return Err("Only HTTPS chord URLs are allowed".to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Chord URL cannot contain embedded credentials".to_string());
    }
    match parsed.host_str() {
        Some("tabs.ultimate-guitar.com" | "chordseasy.com" | "www.chordseasy.com"
            | "www.gitagram.com" | "gitagram.com" | "www.guitaretab.com" | "guitaretab.com") => Ok(parsed),
        _ => Err("Unsupported chord host".to_string()),
    }
}

pub(crate) fn extract_ug_store_json(html: &str) -> Result<Value, String> {
    let raw = DATA_CONTENT_RE.captures(html)
        .or_else(|| DATA_CONTENT_FALLBACK_RE.captures(html))
        .and_then(|c| c.get(1))
        .map(|m| m.as_str())
        .ok_or_else(|| "Chord store payload not found".to_string())?;
    serde_json::from_str::<Value>(&decode_html_entities(raw))
        .map_err(|e| format!("Chord store JSON parse failed: {e}"))
}

fn sort_ranked(ranked: &mut [RankedCandidate]) {
    ranked.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal));
}

fn clean_html_text(raw: &str) -> String {
    decode_html_entities(&HTML_TAG_RE.replace_all(raw, "")).split_whitespace().collect::<Vec<_>>().join(" ")
}

pub(crate) fn rank_ug_search_results(
    store: &Value, target_title: &str, target_artist: &str, manual_query: bool,
) -> Vec<RankedCandidate> {
    let Some(results) = store.pointer("/store/page/data/results").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut ranked = Vec::new();
    let mut seen_urls = HashSet::new();
    for item in results {
        let tab_type = item.get("type").and_then(Value::as_str).unwrap_or("");
        let marketing = item.get("marketing_type").and_then(Value::as_str).unwrap_or("");
        let tab_url = item.get("tab_url").and_then(Value::as_str).unwrap_or("").trim();
        if !tab_type.eq_ignore_ascii_case("Chords")
            || marketing.eq_ignore_ascii_case("official")
            || marketing.eq_ignore_ascii_case("pro")
            || !tab_url.starts_with("https://tabs.ultimate-guitar.com/")
            || !seen_urls.insert(tab_url.to_string())
        {
            continue;
        }
        let song_name = item.get("song_name").and_then(Value::as_str).unwrap_or("").trim();
        let artist_name = item.get("artist_name").and_then(Value::as_str).unwrap_or("").trim();
        if song_name.is_empty() { continue; }
        let rating = item.get("rating").and_then(Value::as_f64).unwrap_or(0.0);
        let votes = item.get("votes").and_then(Value::as_u64).unwrap_or(0);
        let id = item.get("id").and_then(Value::as_u64).map(|n| n.to_string()).unwrap_or_else(|| tab_url.to_string());
        let Some((title_sim, artist_sim, confidence)) =
            classify_chord_match(target_title, target_artist, song_name, artist_name, manual_query)
        else { continue; };
        let score = title_sim * 5.0 + artist_sim * 4.5
            + rating * ((votes as f64) + 2.0).ln() * 0.65
            + if votes >= 30 && rating >= 4.2 { 0.85 } else { 0.0 }
            + if confidence == "exact" { 2.4 } else { 0.0 };
        ranked.push(RankedCandidate {
            version: ChordChartVersion {
                id, artist: artist_name.into(), title: song_name.into(), rating, votes,
                url: tab_url.into(), source: "Ultimate Guitar".into(),
            },
            score,
            match_confidence: confidence,
        });
    }
    sort_ranked(&mut ranked);
    ranked
}

pub(crate) fn parse_ug_applicature(tab_view: &Value) -> HashMap<String, Vec<ChordVoicing>> {
    let mut map = HashMap::new();
    let Some(obj) = tab_view.get("applicature").and_then(Value::as_object) else { return map; };
    for (chord_name, variants) in obj {
        let Some(arr) = variants.as_array() else { continue; };
        let mut parsed_variants = Vec::new();
        for variant in arr.iter().take(2) {
            let Some(raw_frets) = variant.get("frets").and_then(Value::as_array).filter(|a| a.len() == 6) else { continue; };
            let mut frets: Vec<i8> = raw_frets.iter().rev().map(|n| n.as_i64().unwrap_or(-1).clamp(-1, 24) as i8).collect();
            let fingers: Vec<u8> = variant.get("fingers").and_then(Value::as_array).filter(|a| a.len() == 6)
                .map(|a| a.iter().rev().map(|n| n.as_u64().unwrap_or(0).min(4) as u8).collect())
                .unwrap_or_else(|| vec![0; 6]);
            let raw_base = variant.get("fret").and_then(Value::as_u64).unwrap_or(0).min(24) as u8;
            let pos_max = frets.iter().copied().filter(|&f| f > 0).max().unwrap_or(0);
            let pos_min = frets.iter().copied().filter(|&f| f > 0).min().unwrap_or(0);
            let base_fret = if raw_base > 1 { raw_base } else if pos_max > 4 { pos_min.max(1) as u8 } else { 1 };
            // UG encodes barre/capo shapes either as absolute frets (pos_min >= raw_base) or 1-based relative frets (pos_min < raw_base, e.g. [1,3,3,2,1,1] at raw_base=3).
            let fret_shift = if raw_base > 1 && pos_min > 0 && pos_min < raw_base as i8 {
                let shift = (raw_base - 1) as i8;
                for f in &mut frets { if *f > 0 { *f = f.saturating_add(shift); } }
                shift as u8
            } else { 0 };
            let barres = variant.get("listCapos").and_then(Value::as_array).map(|capos| {
                capos.iter().filter_map(|c| {
                    let raw_fret = c.get("fret").and_then(Value::as_u64).unwrap_or(0).min(24) as u8;
                    let fret = if fret_shift > 0 && raw_fret > 0 && raw_fret <= 5 {
                        raw_fret.saturating_add(fret_shift)
                    } else { raw_fret };
                    let s = c.get("startString").and_then(Value::as_u64).unwrap_or(0) as u8;
                    let e = c.get("lastString").and_then(Value::as_u64).unwrap_or(0) as u8;
                    let finger = c.get("finger").and_then(Value::as_u64).unwrap_or(1) as u8;
                    (fret > 0 && s <= 5 && e <= 5).then(|| {
                        let (s1, s2) = (5 - s, 5 - e);
                        ChordBarre { fret, from_string: s1.min(s2), to_string: s1.max(s2), finger }
                    })
                }).collect()
            }).unwrap_or_default();
            parsed_variants.push(ChordVoicing { frets, fingers, base_fret, barres });
        }
        if !parsed_variants.is_empty() { map.insert(chord_name.clone(), parsed_variants); }
    }
    map
}

fn parse_capo_from_text(content: &str) -> u8 {
    for line in content.lines().take(16) {
        if let Some(n) = CAPO_TEXT_RE.captures(line).and_then(|c| c[1].parse::<u8>().ok()).filter(|&n| n <= 12) {
            return n;
        }
    }
    0
}

fn count_plain_chords(content: &str) -> usize {
    content.lines().filter_map(|line| {
        let t = line.trim();
        if t.is_empty() || (t.starts_with('[') && t.ends_with(']')) { return None; }
        let mut n = 0usize;
        for raw in t.split_whitespace() {
            let tok = raw.trim_matches(|c| matches!(c, '(' | ')' | '|' | ',' | '.' | ':' | ';'));
            if tok.is_empty() || tok.eq_ignore_ascii_case("x2") || tok.eq_ignore_ascii_case("x3") || tok.eq_ignore_ascii_case("x4") { continue; }
            if CHORD_TOKEN_RE.is_match(tok) { n += 1; } else { return None; }
        }
        (n > 0).then_some(n)
    }).sum()
}

pub(crate) fn parse_ug_tab_page(
    store: &Value, source_url: &str, match_confidence: &str, versions: Vec<ChordChartVersion>,
) -> Result<ChordChartData, String> {
    let tab_view = store.pointer("/store/page/data/tab_view").ok_or_else(|| "Missing tab_view payload".to_string())?;
    let tab = store.pointer("/store/page/data/tab");
    if tab_view.get("blocked").and_then(Value::as_bool).unwrap_or(false) {
        return Err("Chord chart is restricted".into());
    }
    let content = tab_view.pointer("/wiki_tab/content").and_then(Value::as_str).unwrap_or("").trim().to_string();
    if content.is_empty() { return Err("Chord chart has no lyric content".into()); }
    let key = tab_view.pointer("/meta/tonality").and_then(Value::as_str)
        .or_else(|| tab.and_then(|t| t.get("tonality_name")).and_then(Value::as_str))
        .map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let capo = tab_view.pointer("/meta/capo").and_then(Value::as_u64)
        .or_else(|| tab.and_then(|t| t.get("capo")).and_then(Value::as_u64))
        .map(|n| n.min(12) as u8).filter(|&n| n > 0)
        .unwrap_or_else(|| parse_capo_from_text(&content));
    Ok(ChordChartData {
        title: tab.and_then(|t| t.get("song_name")).and_then(Value::as_str).unwrap_or("").trim().into(),
        artist: tab.and_then(|t| t.get("artist_name")).and_then(Value::as_str).unwrap_or("").trim().into(),
        source: "Ultimate Guitar".into(),
        source_url: source_url.into(),
        key, capo,
        tuning: tab_view.pointer("/meta/tuning/value").and_then(Value::as_str).map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
        rating: tab.and_then(|t| t.get("rating")).and_then(Value::as_f64).unwrap_or(0.0),
        votes: tab.and_then(|t| t.get("votes")).and_then(Value::as_u64).unwrap_or(0),
        match_confidence: match_confidence.into(),
        content, content_format: "ug".into(),
        voicings: parse_ug_applicature(tab_view), versions,
    })
}

pub(crate) fn rank_chordseasy_search_html(
    html: &str, target_title: &str, target_artist: &str, manual_query: bool,
) -> Vec<RankedCandidate> {
    let mut ranked = Vec::new();
    let mut seen_urls = HashSet::new();
    for block in CE_RESULT_BLOCK_RE.captures_iter(html) {
        let inner = &block[1];
        let Some(title_cap) = CE_SONG_TITLE_RE.captures(inner) else { continue; };
        let raw_url = title_cap[1].trim();
        let canonical = raw_url.split('#').next().unwrap_or(raw_url).split('?').next().unwrap_or(raw_url).to_string();
        if !seen_urls.insert(canonical.clone()) { continue; }
        let song_name = clean_html_text(&title_cap[2]);
        if song_name.is_empty() { continue; }
        let artist_name = CE_AUTHOR_RE.captures_iter(inner).map(|c| clean_html_text(&c[1]))
            .filter(|a| !a.is_empty()).collect::<Vec<_>>().join(", ");
        let Some((ts, asim, conf)) = classify_chord_match(target_title, target_artist, &song_name, &artist_name, manual_query) else { continue; };
        ranked.push(RankedCandidate {
            version: ChordChartVersion {
                id: canonical.clone(), artist: artist_name, title: song_name,
                rating: 0.0, votes: 0, url: canonical, source: "ChordsEasy".into(),
            },
            score: ts * 5.0 + asim * 4.5 + if conf == "exact" { 2.4 } else { 0.0 },
            match_confidence: conf,
        });
    }
    sort_ranked(&mut ranked);
    ranked
}

pub(crate) fn parse_chordseasy_html(
    html: &str, fallback_title: &str, fallback_artist: &str, source_url: &str,
    match_confidence: &str, versions: Vec<ChordChartVersion>,
) -> Result<ChordChartData, String> {
    let key = CE_DATA_KEY_RE.captures(html).or_else(|| CE_NOTE_CHORD_RE.captures(html))
        .and_then(|c| c.get(1)).map(|m| decode_html_entities(m.as_str()).trim().to_string())
        .filter(|s| !s.is_empty() && CHORD_TOKEN_RE.is_match(s));
    let slice = html.find("id=\"song-lyric\"").map(|idx| &html[idx..]).unwrap_or(html);
    let mut lines_out = Vec::new();
    for caps in CE_LINE_RE.captures_iter(slice) {
        let cls = &caps[1];
        if cls.contains("empty_line") { lines_out.push(String::new()); continue; }
        let deduped = CE_FALLING_AFTER_RE.replace_all(&caps[2], "");
        let with_brackets = CE_CHORD_INLINE_RE.replace_all(&deduped, |c: &regex::Captures| {
            format!("[{}]", decode_html_entities(&HTML_TAG_RE.replace_all(&c[1], "")).trim())
        });
        let line = decode_html_entities(&HTML_TAG_RE.replace_all(&with_brackets, "")).trim_end().to_string();
        let trimmed = line.trim();
        if trimmed.eq_ignore_ascii_case("(put lyrics and chords here)") || trimmed.to_ascii_lowercase().starts_with("tone:") {
            continue;
        }
        if cls.contains("text_only") && !trimmed.is_empty() && !trimmed.starts_with('[')
            && trimmed.len() <= 42 && CE_SECTION_LABEL_RE.is_match(trimmed)
        {
            lines_out.push(format!("[{}]", trimmed.trim_end_matches(':').trim()));
        } else {
            lines_out.push(line);
        }
    }
    let content = lines_out.join("\n").trim().to_string();
    if content.is_empty() || (CHORDPRO_BRACKET_RE.captures_iter(&content).count() == 0 && count_plain_chords(&content) < 2) {
        return Err("No chords found in ChordsEasy sheet".into());
    }
    let title = if !fallback_title.trim().is_empty() {
        fallback_title.trim().to_string()
    } else {
        CE_H1_RE.captures(html).and_then(|c| c.get(1)).map(|m| clean_html_text(m.as_str())).unwrap_or_default()
    };
    let capo = parse_capo_from_text(&content);
    Ok(ChordChartData {
        title, artist: fallback_artist.trim().into(), source: "ChordsEasy".into(),
        source_url: source_url.into(), key, capo, tuning: Some("E A D G B E".into()),
        rating: 0.0, votes: 0, match_confidence: match_confidence.into(),
        content, content_format: "chordpro".into(), voicings: HashMap::new(), versions,
    })
}

pub(crate) fn rank_gitagram_search_html(
    html: &str, target_title: &str, target_artist: &str, manual_query: bool,
) -> Vec<RankedCandidate> {
    let mut ranked = Vec::new();
    let mut seen_urls = HashSet::new();
    for caps in GG_SEARCH_ROW_RE.captures_iter(html) {
        let url = caps[1].trim().to_string();
        if !seen_urls.insert(url.clone()) { continue; }
        let song_name = clean_html_text(&caps[2]);
        let artist_name = clean_html_text(&caps[3]).replace('\u{2023}', "").split_whitespace().collect::<Vec<_>>().join(" ");
        if song_name.is_empty() { continue; }
        let Some((ts, asim, conf)) = classify_chord_match(target_title, target_artist, &song_name, &artist_name, manual_query) else { continue; };
        ranked.push(RankedCandidate {
            version: ChordChartVersion {
                id: url.clone(), artist: artist_name, title: song_name,
                rating: 0.0, votes: 0, url, source: "Gitagram".into(),
            },
            score: ts * 5.0 + asim * 4.5 + if conf == "exact" { 2.4 } else { 0.0 },
            match_confidence: conf,
        });
    }
    sort_ranked(&mut ranked);
    ranked
}

pub(crate) fn parse_gitagram_html(
    html: &str, title: &str, artist: &str, source_url: &str,
    match_confidence: &str, versions: Vec<ChordChartVersion>,
) -> Result<ChordChartData, String> {
    let caps = GG_PRE_RE.captures(html).ok_or_else(|| "Gitagram chord block missing".to_string())?;
    let key = caps.get(1).map(|m| decode_html_entities(m.as_str()).trim().to_string())
        .filter(|s| !s.is_empty() && CHORD_TOKEN_RE.is_match(s));
    let content = decode_html_entities(&HTML_TAG_RE.replace_all(&caps[2], "")).replace("\r\n", "\n").trim().to_string();
    if content.is_empty() || count_plain_chords(&content) < 2 {
        return Err("No chords found in Gitagram sheet".into());
    }
    let capo = parse_capo_from_text(&content);
    Ok(ChordChartData {
        title: title.trim().into(), artist: artist.trim().into(), source: "Gitagram".into(),
        source_url: source_url.into(), key, capo, tuning: Some("E A D G B E".into()),
        rating: 0.0, votes: 0, match_confidence: match_confidence.into(),
        content, content_format: "plain".into(), voicings: HashMap::new(), versions,
    })
}

pub(crate) fn parse_guitaretab_html(
    html: &str, title: &str, artist: &str, source_url: &str,
    match_confidence: &str, versions: Vec<ChordChartVersion>,
) -> Result<ChordChartData, String> {
    let pre_raw = GT_PRE_RE.captures(html).and_then(|c| c.get(1)).map(|m| m.as_str())
        .ok_or_else(|| "GuitareTab content block missing".to_string())?;
    let pre_inner = GT_CHORD_SPAN_RE.replace_all(pre_raw, |c: &regex::Captures| {
        format!("[ch]{}[/ch]", decode_html_entities(&HTML_TAG_RE.replace_all(&c[1], "")).trim())
    });
    let conv = |row: &str| decode_html_entities(&HTML_TAG_RE.replace_all(row, "")).trim_end().to_string();
    let mut lines_out = Vec::new();
    let mut cursor = 0usize;
    for pair in GT_PAIR_RE.captures_iter(&pre_inner) {
        let Some(whole) = pair.get(0) else { continue };
        if whole.start() > cursor {
            for r in GT_ROW_RE.captures_iter(&pre_inner[cursor..whole.start()]) { lines_out.push(conv(&r[1])); }
        }
        let rows: Vec<String> = GT_ROW_RE.captures_iter(&pair[1]).map(|r| conv(&r[1])).collect();
        if rows.len() >= 2 {
            lines_out.push(format!("[tab]{}\n{}[/tab]", rows[0], rows[1]));
            for extra in &rows[2..] { lines_out.push(extra.clone()); }
        } else if let Some(only) = rows.into_iter().next() {
            lines_out.push(only);
        }
        cursor = whole.end();
    }
    if cursor < pre_inner.len() {
        for r in GT_ROW_RE.captures_iter(&pre_inner[cursor..]) { lines_out.push(conv(&r[1])); }
    }
    let content = lines_out.join("\n").trim().to_string();
    if content.is_empty() || !content.contains("[ch]") {
        return Err("No chords found in GuitareTab sheet".into());
    }
    let capo = parse_capo_from_text(&content);
    Ok(ChordChartData {
        title: title.into(), artist: artist.into(), source: "GuitareTab".into(),
        source_url: source_url.into(), key: None, capo, tuning: Some("E A D G B E".into()),
        rating: 0.0, votes: 0, match_confidence: match_confidence.into(),
        content, content_format: "ug".into(), voicings: HashMap::new(), versions,
    })
}

fn enc_q(q: &str) -> String { url::form_urlencoded::byte_serialize(q.trim().as_bytes()).collect() }

async fn fetch_url_text(client: &Client, url: &str) -> Result<String, FetchErr> {
    let resp = client.get(url).timeout(CHORD_HTTP_TIMEOUT)
        .header("User-Agent", CHORD_UA)
        .header("Accept", "text/html,application/xhtml+xml")
        .header("Accept-Language", "en-US,en;q=0.9")
        .send().await.map_err(|_| FetchErr::Network)?;
    if !resp.status().is_success() { return Err(FetchErr::Http(resp.status().as_u16())); }
    crate::stream_proxy::read_text_capped(resp, 2 * 1024 * 1024, CHORD_HTTP_TIMEOUT).await.map_err(|_| FetchErr::Decode)
}

async fn search_ug_candidates(
    client: &Client, query: &str, target_title: &str, target_artist: &str, manual_query: bool,
) -> Result<Vec<RankedCandidate>, FetchErr> {
    let html = fetch_url_text(client, &format!("https://www.ultimate-guitar.com/search.php?search_type=title&value={}", enc_q(query))).await?;
    Ok(extract_ug_store_json(&html).map(|s| rank_ug_search_results(&s, target_title, target_artist, manual_query)).unwrap_or_default())
}

async fn try_chordseasy(
    client: &Client, clean_t: &str, raw_artist: &str, clean_a: &str, manual: bool, reachable: &AtomicUsize,
) -> Option<ChordChartData> {
    let primary_q = if manual || clean_a.is_empty() { clean_t.to_string() } else { format!("{clean_t} {clean_a}") };
    let html = fetch_url_text(client, &format!("https://chordseasy.com/search?q={}", enc_q(&primary_q))).await.ok()?;
    reachable.fetch_add(1, Ordering::Relaxed);
    let mut cands = rank_chordseasy_search_html(&html, clean_t, raw_artist, manual);
    if cands.is_empty() {
        let alts: Vec<String> = if !manual && !clean_a.is_empty() {
            vec![clean_t.to_string()]
        } else if manual {
            let w: Vec<&str> = clean_t.split_whitespace().collect();
            if w.len() >= 2 { vec![w[..w.len() - 1].join(" "), w[1..].join(" ")] } else { Vec::new() }
        } else { Vec::new() };
        for alt_q in alts {
            if alt_q.eq_ignore_ascii_case(&primary_q) || alt_q.trim().is_empty() { continue; }
            if let Ok(h) = fetch_url_text(client, &format!("https://chordseasy.com/search?q={}", enc_q(&alt_q))).await {
                cands = rank_chordseasy_search_html(&h, clean_t, raw_artist, manual);
                if !cands.is_empty() { break; }
            }
        }
    }
    let versions: Vec<ChordChartVersion> = cands.iter().take(5).map(|c| c.version.clone()).collect();
    for c in cands.iter().take(3) {
        if let Ok(h) = fetch_url_text(client, &c.version.url).await {
            if let Ok(p) = parse_chordseasy_html(&h, &c.version.title, &c.version.artist, &c.version.url, c.match_confidence, versions.clone()) {
                return Some(p);
            }
        }
    }
    None
}

async fn try_gitagram(
    client: &Client, clean_t: &str, raw_artist: &str, clean_a: &str, manual: bool, reachable: &AtomicUsize,
) -> Option<ChordChartData> {
    let primary_q = if manual || clean_a.is_empty() { clean_t.to_string() } else { format!("{clean_t} {clean_a}") };
    let html = fetch_url_text(client, &format!("https://www.gitagram.com/?s={}", enc_q(&primary_q))).await.ok()?;
    reachable.fetch_add(1, Ordering::Relaxed);
    let mut cands = rank_gitagram_search_html(&html, clean_t, raw_artist, manual);
    if cands.is_empty() && !manual && !clean_a.is_empty() {
        if let Ok(h) = fetch_url_text(client, &format!("https://www.gitagram.com/?s={}", enc_q(clean_t))).await {
            cands = rank_gitagram_search_html(&h, clean_t, raw_artist, false);
        }
    }
    let versions: Vec<ChordChartVersion> = cands.iter().take(5).map(|c| c.version.clone()).collect();
    for c in cands.iter().take(2) {
        if let Ok(h) = fetch_url_text(client, &c.version.url).await {
            if let Ok(p) = parse_gitagram_html(&h, &c.version.title, &c.version.artist, &c.version.url, c.match_confidence, versions.clone()) {
                return Some(p);
            }
        }
    }
    None
}

async fn try_guitaretab(
    client: &Client, clean_t: &str, raw_artist: &str, clean_a: &str, manual: bool, reachable: &AtomicUsize,
) -> Option<ChordChartData> {
    let q = if manual || clean_a.is_empty() { clean_t.to_string() } else { format!("{clean_a} {clean_t}") };
    let html = fetch_url_text(client, &format!("https://www.guitaretab.com/fetch/?type=tab&query={}", enc_q(&q))).await.ok()?;
    reachable.fetch_add(1, Ordering::Relaxed);
    let mut ranked = Vec::new();
    let mut seen = HashSet::new();
    for caps in GT_LINK_RE.captures_iter(&html) {
        let path = &caps[1];
        let label = decode_html_entities(caps[2].trim());
        if !label.to_ascii_lowercase().contains("chords") || !seen.insert(path.to_string()) { continue; }
        let artist_slug = path.split('/').nth(2).unwrap_or("").replace('-', " ");
        let clean_song = clean_chord_title(label.replace("chords", "").replace("Chords", "").trim());
        let Some((ts, asim, conf)) = classify_chord_match(clean_t, raw_artist, &clean_song, &artist_slug, manual) else { continue; };
        let url = format!("https://www.guitaretab.com{path}");
        ranked.push(RankedCandidate {
            version: ChordChartVersion { id: url.clone(), artist: artist_slug, title: clean_song, rating: 0.0, votes: 0, url, source: "GuitareTab".into() },
            score: ts * 5.0 + asim * 4.5 + if conf == "exact" { 2.0 } else { 0.0 },
            match_confidence: conf,
        });
    }
    sort_ranked(&mut ranked);
    let versions: Vec<ChordChartVersion> = ranked.iter().take(5).map(|c| c.version.clone()).collect();
    for c in ranked.iter().take(2) {
        if let Ok(h) = fetch_url_text(client, &c.version.url).await {
            if let Ok(p) = parse_guitaretab_html(&h, &c.version.title, &c.version.artist, &c.version.url, c.match_confidence, versions.clone()) {
                return Some(p);
            }
        }
    }
    None
}

async fn try_ug_full(
    client: &Client, primary_q: &str, clean_t: &str, raw_a: &str, clean_a: &str, is_manual: bool, reachable: &AtomicUsize,
) -> Option<ChordChartData> {
    let mut ug_ok = false;
    let mut ug_cands = match search_ug_candidates(client, primary_q, clean_t, raw_a, is_manual).await {
        Ok(list) => { reachable.fetch_add(1, Ordering::Relaxed); ug_ok = true; list }
        Err(_) => Vec::new(),
    };
    if ug_cands.is_empty() && ug_ok && !is_manual && !clean_a.is_empty() {
        if let Ok(list) = search_ug_candidates(client, clean_t, clean_t, raw_a, false).await {
            ug_cands = list;
        }
    }
    if ug_cands.is_empty() { return None; }
    let versions: Vec<ChordChartVersion> = ug_cands.iter().take(5).map(|c| c.version.clone()).collect();
    for c in ug_cands.iter().take(3) {
        if let Ok(h) = fetch_url_text(client, &c.version.url).await {
            if let Ok(store) = extract_ug_store_json(&h) {
                if let Ok(parsed) = parse_ug_tab_page(&store, &c.version.url, c.match_confidence, versions.clone()) {
                    return Some(parsed);
                }
            }
        }
    }
    None
}

struct ChordFlightGuard {
    key: String,
    tx: watch::Sender<bool>,
}

impl Drop for ChordFlightGuard {
    fn drop(&mut self) {
        if let Ok(mut g) = CHORD_INFLIGHT.lock() {
            g.remove(&self.key);
        }
        let _ = self.tx.send(true);
    }
}

pub async fn fetch_chords(
    client: &Client, title: &str, artist: &str, preferred_url: Option<&str>, query_override: Option<&str>,
) -> Result<ChordChartData, String> {
    let manual_q = query_override.map(str::trim).filter(|s| !s.is_empty());
    let pref_url = preferred_url.map(str::trim).filter(|s| !s.is_empty());
    let clean_t = clean_chord_title(manual_q.unwrap_or(title));
    let raw_a = if manual_q.is_some() { "" } else { artist.trim() };
    let clean_a = if manual_q.is_some() { String::new() } else { strip_artist_qualifiers(artist) };
    if clean_t.is_empty() && pref_url.is_none() { return Err("Track title is empty.".into()); }

    let cache_key = format!("{}|{}|{}|{}", clean_t.to_ascii_lowercase(), raw_a.to_ascii_lowercase(), pref_url.unwrap_or(""), manual_q.unwrap_or("").to_ascii_lowercase());
    if let Some(hit) = CHORD_CACHE.read().await.get(&cache_key).filter(|(ts, _)| ts.elapsed() < CHORD_CACHE_TTL).map(|(_, d)| d.clone()) {
        return Ok(hit);
    }

    let role = {
        let mut g = CHORD_INFLIGHT.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(tx) = g.get(&cache_key) {
            Err(tx.subscribe())
        } else {
            let (tx, _rx) = watch::channel(false);
            g.insert(cache_key.clone(), tx.clone());
            Ok(tx)
        }
    };
    let _flight_guard = match role {
        Err(mut rx) => {
            let _ = tokio::time::timeout(Duration::from_secs(25), rx.wait_for(|&done| done)).await;
            if let Some(hit) = CHORD_CACHE.read().await.get(&cache_key).filter(|(ts, _)| ts.elapsed() < CHORD_CACHE_TTL).map(|(_, d)| d.clone()) {
                return Ok(hit);
            }
            None
        }
        Ok(tx) => Some(ChordFlightGuard { key: cache_key.clone(), tx }),
    };

    if let Some(url_str) = pref_url {
        let validated = validate_chord_url(url_str)?;
        let inherited_versions: Vec<ChordChartVersion> = CHORD_CACHE.read().await.values()
            .find(|(ts, d)| ts.elapsed() < CHORD_CACHE_TTL && d.versions.iter().any(|v| v.url == validated.as_str()))
            .map(|(_, d)| d.versions.clone())
            .unwrap_or_default();
        let html = fetch_url_text(client, validated.as_str()).await.map_err(|e| match e {
            FetchErr::Http(code) => format!("Chord source returned HTTP {code}."),
            FetchErr::Network | FetchErr::Decode => "Could not load that chord chart version on this network.".into(),
        })?;
        let data = match validated.host_str() {
            Some("tabs.ultimate-guitar.com") => parse_ug_tab_page(&extract_ug_store_json(&html)?, validated.as_str(), "exact", inherited_versions)?,
            Some("chordseasy.com" | "www.chordseasy.com") => parse_chordseasy_html(&html, &clean_t, raw_a, validated.as_str(), "exact", inherited_versions)?,
            Some("www.gitagram.com" | "gitagram.com") => parse_gitagram_html(&html, &clean_t, raw_a, validated.as_str(), "exact", inherited_versions)?,
            _ => parse_guitaretab_html(&html, &clean_t, &clean_a, validated.as_str(), "exact", inherited_versions)?,
        };
        store_chord_cache(cache_key, data.clone()).await;
        return Ok(data);
    }

    let is_manual = manual_q.is_some();
    let primary_q = if is_manual || clean_a.is_empty() { clean_t.clone() } else { format!("{clean_t} {clean_a}") };
    let reachable = Arc::new(AtomicUsize::new(0));

    // Give Ultimate Guitar a 900ms head-start (highest-quality charts + chord voicings).
    // If UG misses the head-start or returns None, race fallbacks concurrently via JoinSet
    // and cancel remaining slow providers as soon as the highest-priority winner settles.
    let mut set: tokio::task::JoinSet<(usize, Option<ChordChartData>)> = tokio::task::JoinSet::new();
    let mut pending_mask: u8 = 0b0001;
    {
        let (c, pq, ct, ra, ca, rch) = (client.clone(), primary_q, clean_t.clone(), raw_a.to_string(), clean_a.clone(), Arc::clone(&reachable));
        set.spawn(async move { (0, try_ug_full(&c, &pq, &ct, &ra, &ca, is_manual, &rch).await) });
    }
    if let Ok(Some(Ok((0, ug_opt)))) = tokio::time::timeout(Duration::from_millis(900), set.join_next()).await {
        pending_mask &= !0b0001;
        if let Some(parsed) = ug_opt {
            store_chord_cache(cache_key, parsed.clone()).await;
            return Ok(parsed);
        }
    }

    // Spawn all 3 fallback providers concurrently while UG (if still pending) continues racing.
    pending_mask |= 0b1110;
    {
        let (c, ct, ra, ca, rch) = (client.clone(), clean_t.clone(), raw_a.to_string(), clean_a.clone(), Arc::clone(&reachable));
        set.spawn(async move { (1, try_chordseasy(&c, &ct, &ra, &ca, is_manual, &rch).await) });
    }
    {
        let (c, ct, ra, ca, rch) = (client.clone(), clean_t.clone(), raw_a.to_string(), clean_a.clone(), Arc::clone(&reachable));
        set.spawn(async move { (2, try_gitagram(&c, &ct, &ra, &ca, is_manual, &rch).await) });
    }
    {
        let (c, ct, ra, ca, rch) = (client.clone(), clean_t.clone(), raw_a.to_string(), clean_a.clone(), Arc::clone(&reachable));
        set.spawn(async move { (3, try_guitaretab(&c, &ct, &ra, &ca, is_manual, &rch).await) });
    }

    let mut best: Option<(usize, ChordChartData)> = None;
    let mut grace: Option<tokio::time::Instant> = None;
    while !set.is_empty() {
        let next = if let Some(dl) = grace {
            match tokio::time::timeout_at(dl, set.join_next()).await {
                Ok(item) => item,
                Err(_) => { set.abort_all(); break; }
            }
        } else {
            set.join_next().await
        };
        let Some(joined) = next else { break; };
        if let Ok((prio, opt)) = joined {
            pending_mask &= !(1u8 << prio);
            if let Some(data) = opt {
                if best.as_ref().map(|(bp, _)| prio < *bp).unwrap_or(true) {
                    best = Some((prio, data));
                }
            }
            if let Some((best_prio, _)) = best {
                let higher_mask = (1u8 << best_prio) - 1;
                if (pending_mask & higher_mask) == 0 {
                    set.abort_all();
                    break;
                }
                if grace.is_none() {
                    grace = Some(tokio::time::Instant::now() + Duration::from_millis(450));
                }
            }
        }
    }
    if let Some((_, p)) = best {
        store_chord_cache(cache_key, p.clone()).await;
        return Ok(p);
    }

    Err(if reachable.load(Ordering::Relaxed) == 0 {
        "Could not reach chord sources on this network. Check your connection or try again.".into()
    } else {
        "No verified chord chart found for this track.".into()
    })
}

async fn store_chord_cache(key: String, data: ChordChartData) {
    let mut guard = CHORD_CACHE.write().await;
    guard.retain(|_, (ts, _)| ts.elapsed() < CHORD_CACHE_TTL);
    if !guard.contains_key(&key) && guard.len() >= CHORD_CACHE_MAX {
        if let Some(oldest) = guard.iter().min_by_key(|(_, (ts, _))| *ts).map(|(k, _)| k.clone()) {
            guard.remove(&oldest);
        }
    }
    guard.insert(key, (Instant::now(), data));
}

pub(crate) struct UgTabCandidate {
    pub id: String,
    pub title: String,
    pub artist: String,
    pub url: String,
    pub is_bass: bool,
    pub score: f64,
    pub confidence: &'static str,
}

pub(crate) async fn fetch_ug_guitar_tab_candidates(
    client: &Client,
    target_title: &str,
    target_artist: &str,
    manual_query: Option<&str>,
) -> Result<Vec<UgTabCandidate>, String> {
    let is_manual = manual_query.is_some();
    let clean_t = clean_chord_title(manual_query.unwrap_or(target_title));
    let clean_a = if is_manual { String::new() } else { strip_artist_qualifiers(target_artist) };
    let q = if is_manual || clean_a.is_empty() { clean_t.clone() } else { format!("{clean_t} {clean_a}") };
    let html = fetch_url_text(
        client,
        &format!("https://www.ultimate-guitar.com/search.php?search_type=title&value={}", enc_q(&q)),
    ).await.map_err(|_| "UG tab search failed".to_string())?;
    let store = extract_ug_store_json(&html)?;
    let Some(results) = store.pointer("/store/page/data/results").and_then(Value::as_array) else {
        return Ok(Vec::new());
    };
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for item in results {
        let tab_type = item.get("type").and_then(Value::as_str).unwrap_or("");
        let marketing = item.get("marketing_type").and_then(Value::as_str).unwrap_or("");
        let tab_url = item.get("tab_url").and_then(Value::as_str).unwrap_or("").trim();
        let is_tabs = tab_type.eq_ignore_ascii_case("Tabs");
        let is_bass = tab_type.eq_ignore_ascii_case("Bass Tabs");
        if (!is_tabs && !is_bass)
            || marketing.eq_ignore_ascii_case("official")
            || marketing.eq_ignore_ascii_case("pro")
            || !tab_url.starts_with("https://tabs.ultimate-guitar.com/")
            || !seen.insert(tab_url.to_string())
        {
            continue;
        }
        let song_name = item.get("song_name").and_then(Value::as_str).unwrap_or("").trim();
        let artist_name = item.get("artist_name").and_then(Value::as_str).unwrap_or("").trim();
        if song_name.is_empty() { continue; }
        let rating = item.get("rating").and_then(Value::as_f64).unwrap_or(0.0);
        let votes = item.get("votes").and_then(Value::as_u64).unwrap_or(0);
        let id = item.get("id").and_then(Value::as_u64).map(|n| n.to_string()).unwrap_or_else(|| tab_url.to_string());
        let Some((ts, asim, conf)) = classify_chord_match(&clean_t, target_artist, song_name, artist_name, is_manual) else { continue };
        let score = ts * 5.0 + asim * 4.5 + rating * ((votes as f64) + 2.0).ln() * 0.5 + if conf == "exact" { 2.0 } else { 0.0 };
        out.push(UgTabCandidate {
            id,
            title: song_name.into(),
            artist: artist_name.into(),
            url: tab_url.into(),
            is_bass,
            score,
            confidence: conf,
        });
    }
    out.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal));
    Ok(out)
}

pub(crate) async fn fetch_ug_tab_raw_text(client: &Client, url: &str) -> Result<String, String> {
    let validated = validate_chord_url(url)?;
    if validated.host_str() != Some("tabs.ultimate-guitar.com") {
        return Err("Unsupported tab host".into());
    }
    let html = fetch_url_text(client, validated.as_str()).await.map_err(|_| "UG tab fetch failed".to_string())?;
    let store = extract_ug_store_json(&html)?;
    let content = store
        .pointer("/store/page/data/tab_view/wiki_tab/content")
        .and_then(Value::as_str)
        .unwrap_or("")
        .replace("\r\n", "\n");
    if content.trim().is_empty() {
        return Err("UG tab content empty".into());
    }
    Ok(content)
}

pub async fn purge_cache() {
    let mut guard = CHORD_CACHE.write().await;
    guard.clear();
    guard.shrink_to_fit();
}
