use regex::Regex;
use reqwest::Client;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use crate::cache::SingleFlightCache;
use crate::http_util::{enc_query as enc_q, read_text_capped};
use crate::models::{ChordBarre, ChordChartData, ChordChartVersion, ChordVoicing};
pub(crate) use crate::text_util::decode_html_entities;
use crate::text_util::{ascii_lower_with, clean_title, primary_artist_name};

const CHORD_HTTP_TIMEOUT: Duration = Duration::from_secs(12);
const CHORD_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const CHORD_TITLE_MARKERS: &[&str] = &[
    "(remaster", "[remaster", "(radio edit", "[radio edit", "(single version", "(album version",
    "(acoustic", "[acoustic", "(live", "[live", "(deluxe", "(bonus", "(slowed", "(sped up",
    " - remaster", " - radio edit", " - single", " - acoustic", " - live",
];

macro_rules! re { ($p:expr) => { LazyLock::new(|| Regex::new($p).unwrap()) }; }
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
static CE_H1_RE: LazyLock<Regex> = re!(r"(?is)<h1[^>]*>(.*?)</h1>");
static CE_DATA_KEY_RE: LazyLock<Regex> = re!(r#"(?i)data-key="([^"]{1,12})""#);
static CE_NOTE_CHORD_RE: LazyLock<Regex> = re!(r#"(?is)song-lyric-note.*?class="[^"]*hopamchuan_chord[^"]*"[^>]*>([^<]+)<"#);
static CE_LINE_RE: LazyLock<Regex> = re!(r#"(?is)<div[^>]*class="[^"]*chord_lyric_line([^"]*)"[^>]*>(.*?)</div>"#);
static CE_FALLING_AFTER_RE: LazyLock<Regex> = re!(r#"(?is)<span[^>]*class="[^"]*falling_chars_after[^"]*"[^>]*>.*?</span>"#);
static CE_CHORD_INLINE_RE: LazyLock<Regex> = re!(r#"(?is)<span[^>]*class="[^"]*hopamchuan_chord_inline[^"]*"[^>]*>.*?<span[^>]*class="[^"]*hopamchuan_chord[^"]*"[^>]*>(.*?)</span>.*?</span>"#);
static CE_SECTION_LABEL_RE: LazyLock<Regex> = re!(r"(?i)^(intro|verse|pre-?chorus|post-?chorus|chorus|bridge|outro|interlude|instrumental|solo|hook|refrain|tag|coda|ending|rap|break|pre-?bridge)(?:\s+\d+)?(?:\s*[-–—:(].*)?$");
static GG_SEARCH_ROW_RE: LazyLock<Regex> = re!(r#"(?is)<tr>\s*<td>\s*<a[^>]+href="(https?://(?:www\.)?gitagram\.com/chords/[^"]+)"[^>]*>.*?<span[^>]*class="[^"]*title[^"]*"[^>]*>(.*?)</span>.*?<span[^>]*class="[^"]*subtitle[^"]*"[^>]*>(.*?)</span>.*?</tr>"#);
static GG_PRE_RE: LazyLock<Regex> = re!(r#"(?is)<pre(?:[^>]*data-key="([^"]{1,12})")?[^>]*>(.*?)</pre>"#);
static CHORD_TOKEN_RE: LazyLock<Regex> = re!(r"^(?:[A-G][#b]?(?:maj|min|mMaj|mmaj|m|M|dim|aug|sus|add|[°ø+])?\d*(?:(?:sus[24]|add\d+|maj\d+|dim\d*|aug|alt|[#b](?:5|9|11|13)|\([#b]?(?:5|9|11|13)\)|/9|6/9))*(?:/[A-G][#b]?)?|N\.?C\.?)$");
static CHORDPRO_BRACKET_RE: LazyLock<Regex> = re!(r"\[((?:[A-G][#b]?(?:maj|min|mMaj|mmaj|m|M|dim|aug|sus|add|[°ø+])?\d*(?:(?:sus[24]|add\d+|maj\d+|dim\d*|aug|alt|[#b](?:5|9|11|13)|\([#b]?(?:5|9|11|13)\)|/9|6/9))*(?:/[A-G][#b]?)?|N\.?C\.?))\]");
static ARTIST_SPLIT_RE: LazyLock<Regex> = re!(r"(?i)\s*(?:,|;|&|\bfeat\.?\b|\bft\.?\b|\bfeaturing\b|\band\b|\bx\b)\s*");

#[derive(Debug, Clone)]
pub(crate) struct RankedCandidate { pub(crate) version: ChordChartVersion, pub(crate) score: f64, pub(crate) match_confidence: &'static str }
#[derive(Debug)] enum FetchErr { Network, Http(u16), Decode }

pub(crate) fn clean_chord_title(raw: &str) -> String {
    let base = clean_title(raw);
    if !base.as_bytes().iter().any(|&b| matches!(b, b'(' | b'[' | b'-')) { return base; }
    let end = ascii_lower_with(&base, |low| CHORD_TITLE_MARKERS.iter().filter_map(|m| low.find(m).filter(|&i| i > 0)).min().unwrap_or(base.len()));
    base[..end].trim().trim_end_matches('-').trim().into()
}

pub(crate) fn strip_artist_qualifiers(raw: &str) -> String {
    let mut s = primary_artist_name(raw);
    if let Some(i) = s.find('(').filter(|&i| i > 0) { s.truncate(i); }
    s.trim().into()
}

fn split_artist_credits(raw: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for part in ARTIST_SPLIT_RE.split(raw) {
        let mut s = part.trim();
        if let Some(i) = s.find('(').filter(|&i| i > 0) { s = s[..i].trim(); }
        if !s.is_empty() && !out.iter().any(|x| x.eq_ignore_ascii_case(s)) { out.push(s.into()); }
    }
    out
}

pub(crate) fn artist_similarity(target: &str, cand: &str) -> f64 {
    let mut best = token_similarity(target, cand);
    for tp in &split_artist_credits(target) {
        let tl = tp.to_ascii_lowercase();
        for cp in &split_artist_credits(cand) {
            best = best.max(token_similarity(tp, cp));
            if best < 0.85 && tl.len() >= 3 && cp.len() >= 3 {
                let cl = cp.to_ascii_lowercase();
                if crate::text_util::contains_whole_phrase(&tl, &cl) || crate::text_util::contains_whole_phrase(&cl, &tl) { best = 0.85; }
            }
        }
    }
    best
}

pub(crate) fn classify_chord_match(target_t: &str, raw_target_a: &str, cand_t: &str, cand_a: &str, manual: bool) -> Option<(f64, f64, &'static str)> {
    let t_sim = token_similarity(target_t, &clean_chord_title(cand_t));
    let has_a = !strip_artist_qualifiers(raw_target_a).is_empty();
    let a_sim = if has_a { artist_similarity(raw_target_a, cand_a) } else { 0.0 };
    if manual {
        let q_sim = token_similarity(target_t, &format!("{cand_a} {cand_t}")).max(t_sim);
        let q_art = artist_similarity(target_t, cand_a);
        return (q_sim >= 0.30 || q_art >= 0.50).then(|| (q_sim, q_art.max(a_sim), "manual"));
    }
    if t_sim < 0.72 { return None; }
    if !has_a || a_sim >= 0.45 { return Some((t_sim, a_sim, "exact")); }
    let low_a = cand_a.trim().to_ascii_lowercase();
    let misc = !low_a.is_empty() && ["misc", "traditional", "christmas", "hymn", "unknown", "various", "public domain", "folk", "carol"].iter().any(|k| low_a.contains(k));
    (t_sim >= 0.94 && (misc || normalize_tokens(target_t).len() >= 3)).then_some((t_sim, a_sim, "cover"))
}

pub(crate) fn normalize_tokens(text: &str) -> Vec<String> {
    let (mut out, mut cur) = (Vec::new(), String::new());
    for ch in text.chars() {
        if ch.is_alphanumeric() { if ch.is_ascii() { cur.push(ch.to_ascii_lowercase()); } else { cur.extend(ch.to_lowercase()); } }
        else if !matches!(ch, '\'' | '\u{2019}') && !cur.is_empty() { out.push(std::mem::take(&mut cur)); }
    }
    if !cur.is_empty() { out.push(cur); }
    out
}

pub(crate) fn token_similarity(a: &str, b: &str) -> f64 {
    let (ta, tb) = (normalize_tokens(a), normalize_tokens(b));
    if ta.is_empty() || tb.is_empty() { return 0.0; }
    if ta == tb { return 1.0; }
    let (mut ua, mut ub): (Vec<&str>, Vec<&str>) = (ta.iter().map(String::as_str).collect(), tb.iter().map(String::as_str).collect());
    ua.sort_unstable(); ua.dedup(); ub.sort_unstable(); ub.dedup();
    let (mut i, mut j, mut inter) = (0, 0, 0usize);
    while i < ua.len() && j < ub.len() {
        match ua[i].cmp(ub[j]) { std::cmp::Ordering::Equal => { inter += 1; i += 1; j += 1; } std::cmp::Ordering::Less => i += 1, std::cmp::Ordering::Greater => j += 1 }
    }
    if inter == 0 { 0.0 } else { (2.0 * inter as f64) / (ua.len() + ub.len()) as f64 }
}

pub(crate) fn validate_chord_url(raw: &str) -> Result<url::Url, String> {
    let p = url::Url::parse(raw.trim()).map_err(|_| "Invalid chord chart URL")?;
    if p.scheme() != "https" { return Err("Only HTTPS chord URLs are allowed".into()); }
    if !p.username().is_empty() || p.password().is_some() { return Err("Chord URL cannot contain embedded credentials".into()); }
    match p.host_str() {
        Some("tabs.ultimate-guitar.com" | "chordseasy.com" | "www.chordseasy.com" | "www.gitagram.com" | "gitagram.com" | "www.guitaretab.com" | "guitaretab.com") => Ok(p),
        _ => Err("Unsupported chord host".into()),
    }
}

pub(crate) fn extract_ug_store_json(html: &str) -> Result<Value, String> {
    let raw = DATA_CONTENT_RE.captures(html).or_else(|| DATA_CONTENT_FALLBACK_RE.captures(html)).and_then(|c| c.get(1)).ok_or("Chord store payload not found")?.as_str();
    serde_json::from_str(&decode_html_entities(raw)).map_err(|e| format!("Chord store JSON parse failed: {e}"))
}

fn sort_ranked(r: &mut [RankedCandidate]) { r.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal)); }
fn clean_html_text(raw: &str) -> String { decode_html_entities(&HTML_TAG_RE.replace_all(raw, "")).split_whitespace().collect::<Vec<_>>().join(" ") }

pub(crate) fn rank_ug_search_results(store: &Value, target_t: &str, target_a: &str, manual: bool) -> Vec<RankedCandidate> {
    let Some(results) = store.pointer("/store/page/data/results").and_then(Value::as_array) else { return Vec::new(); };
    let (mut ranked, mut seen) = (Vec::new(), HashSet::new());
    for it in results {
        let (tt, mkt, url) = (it["type"].as_str().unwrap_or(""), it["marketing_type"].as_str().unwrap_or(""), it["tab_url"].as_str().unwrap_or("").trim());
        if !tt.eq_ignore_ascii_case("Chords") || mkt.eq_ignore_ascii_case("official") || mkt.eq_ignore_ascii_case("pro") || !url.starts_with("https://tabs.ultimate-guitar.com/") || !seen.insert(url.to_string()) { continue; }
        let (song, art) = (it["song_name"].as_str().unwrap_or("").trim(), it["artist_name"].as_str().unwrap_or("").trim());
        if song.is_empty() { continue; }
        let (rating, votes) = (it["rating"].as_f64().unwrap_or(0.0), it["votes"].as_u64().unwrap_or(0));
        let id = it["id"].as_u64().map(|n| n.to_string()).unwrap_or_else(|| url.into());
        let Some((ts, asim, conf)) = classify_chord_match(target_t, target_a, song, art, manual) else { continue; };
        let score = ts * 5.0 + asim * 4.5 + rating * (votes as f64 + 2.0).ln() * 0.65 + if votes >= 30 && rating >= 4.2 { 0.85 } else { 0.0 } + if conf == "exact" { 2.4 } else { 0.0 };
        ranked.push(RankedCandidate { version: ChordChartVersion { id, artist: art.into(), title: song.into(), rating, votes, url: url.into(), source: "Ultimate Guitar".into() }, score, match_confidence: conf });
    }
    sort_ranked(&mut ranked);
    ranked
}

pub(crate) fn parse_ug_applicature(tab_view: &Value) -> HashMap<String, Vec<ChordVoicing>> {
    let mut map = HashMap::new();
    let Some(obj) = tab_view.get("applicature").and_then(Value::as_object) else { return map; };
    for (name, variants) in obj {
        let Some(arr) = variants.as_array() else { continue; };
        let parsed: Vec<ChordVoicing> = arr.iter().take(2).filter_map(|v| {
            let raw_f = v.get("frets").and_then(Value::as_array).filter(|a| a.len() == 6)?;
            let mut frets: Vec<i8> = raw_f.iter().rev().map(|n| n.as_i64().unwrap_or(-1).clamp(-1, 24) as i8).collect();
            let fingers: Vec<u8> = v.get("fingers").and_then(Value::as_array).filter(|a| a.len() == 6).map(|a| a.iter().rev().map(|n| n.as_u64().unwrap_or(0).min(4) as u8).collect()).unwrap_or_else(|| vec![0; 6]);
            let raw_base = v.get("fret").and_then(Value::as_u64).unwrap_or(0).min(24) as u8;
            let (pmax, pmin) = (frets.iter().copied().filter(|&f| f > 0).max().unwrap_or(0), frets.iter().copied().filter(|&f| f > 0).min().unwrap_or(0));
            let base_fret = if raw_base > 1 { raw_base } else if pmax > 4 { pmin.max(1) as u8 } else { 1 };
            let shift = if raw_base > 1 && pmin > 0 && pmin < raw_base as i8 { let s = (raw_base - 1) as i8; for f in &mut frets { if *f > 0 { *f = f.saturating_add(s); } } s as u8 } else { 0 };
            let barres = v.get("listCapos").and_then(Value::as_array).map(|cs| cs.iter().filter_map(|c| {
                let rf = c["fret"].as_u64().unwrap_or(0).min(24) as u8;
                let fret = if shift > 0 && rf > 0 && rf < raw_base { rf.saturating_add(shift) } else { rf };
                let (s, e, finger) = (c["startString"].as_u64().unwrap_or(0) as u8, c["lastString"].as_u64().unwrap_or(0) as u8, c["finger"].as_u64().unwrap_or(1) as u8);
                (fret > 0 && s <= 5 && e <= 5).then(|| { let (s1, s2) = (5 - s, 5 - e); ChordBarre { fret, from_string: s1.min(s2), to_string: s1.max(s2), finger } })
            }).collect()).unwrap_or_default();
            Some(ChordVoicing { frets, fingers, base_fret, barres })
        }).collect();
        if !parsed.is_empty() { map.insert(name.clone(), parsed); }
    }
    map
}

fn parse_capo_from_text(content: &str) -> u8 {
    content.lines().take(16).find_map(|l| CAPO_TEXT_RE.captures(l)?.get(1)?.as_str().parse::<u8>().ok().filter(|&n| n <= 12)).unwrap_or(0)
}

fn count_plain_chords(content: &str) -> usize {
    content.lines().filter_map(|line| {
        let t = line.trim();
        if t.is_empty() || (t.starts_with('[') && t.ends_with(']')) { return None; }
        let mut n = 0usize;
        for raw in t.split_whitespace() {
            let tok = raw.trim_matches(|c| matches!(c, '(' | ')' | '|' | ',' | '.' | ':' | ';'));
            if tok.is_empty() || matches!(tok.to_ascii_lowercase().as_str(), "x2" | "x3" | "x4") { continue; }
            if CHORD_TOKEN_RE.is_match(tok) { n += 1; } else { return None; }
        }
        (n > 0).then_some(n)
    }).sum()
}

#[cfg(test)] pub(crate) fn parse_ug_tab_page(s: &Value, u: &str, c: &str, v: Vec<ChordChartVersion>) -> Result<ChordChartData, String> { parse_ug_tab_page_with_fallback(s, u, c, v, "", "") }

pub(crate) fn parse_ug_tab_page_with_fallback(store: &Value, source_url: &str, match_confidence: &str, versions: Vec<ChordChartVersion>, fb_t: &str, fb_a: &str) -> Result<ChordChartData, String> {
    let tv = store.pointer("/store/page/data/tab_view").ok_or("Missing tab_view payload")?;
    let tab = store.pointer("/store/page/data/tab");
    if tv["blocked"].as_bool().unwrap_or(false) { return Err("Chord chart is restricted".into()); }
    let content = tv.pointer("/wiki_tab/content").and_then(Value::as_str).unwrap_or("").trim().to_string();
    if content.is_empty() { return Err("Chord chart has no lyric content".into()); }
    let key = tv.pointer("/meta/tonality").and_then(Value::as_str).or_else(|| tab.and_then(|t| t["tonality_name"].as_str())).map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let capo = tv.pointer("/meta/capo").and_then(Value::as_u64).or_else(|| tab.and_then(|t| t["capo"].as_u64())).map(|n| n.min(12) as u8).filter(|&n| n > 0).unwrap_or_else(|| parse_capo_from_text(&content));
    Ok(ChordChartData {
        title: tab.and_then(|t| t["song_name"].as_str()).map(str::trim).filter(|s| !s.is_empty()).unwrap_or(fb_t.trim()).into(),
        artist: tab.and_then(|t| t["artist_name"].as_str()).map(str::trim).filter(|s| !s.is_empty()).unwrap_or(fb_a.trim()).into(),
        source: "Ultimate Guitar".into(), source_url: source_url.into(), key, capo,
        tuning: tv.pointer("/meta/tuning/value").and_then(Value::as_str).map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
        rating: tab.and_then(|t| t["rating"].as_f64()).unwrap_or(0.0), votes: tab.and_then(|t| t["votes"].as_u64()).unwrap_or(0),
        match_confidence: match_confidence.into(), content, content_format: "ug".into(), voicings: parse_ug_applicature(tv), versions,
    })
}

pub(crate) fn rank_chordseasy_search_html(html: &str, target_t: &str, target_a: &str, manual: bool) -> Vec<RankedCandidate> {
    let (mut ranked, mut seen) = (Vec::new(), HashSet::new());
    for block in CE_RESULT_BLOCK_RE.captures_iter(html) {
        let Some(tc) = CE_SONG_TITLE_RE.captures(&block[1]) else { continue; };
        let url = tc[1].trim().split(['#', '?']).next().unwrap_or("").to_string();
        if !seen.insert(url.clone()) { continue; }
        let song = clean_html_text(&tc[2]);
        if song.is_empty() { continue; }
        let art = CE_AUTHOR_RE.captures_iter(&block[1]).map(|c| clean_html_text(&c[1])).filter(|a| !a.is_empty()).collect::<Vec<_>>().join(", ");
        let Some((ts, asim, conf)) = classify_chord_match(target_t, target_a, &song, &art, manual) else { continue; };
        ranked.push(RankedCandidate { version: ChordChartVersion { id: url.clone(), artist: art, title: song, rating: 0.0, votes: 0, url, source: "ChordsEasy".into() }, score: ts * 5.0 + asim * 4.5 + if conf == "exact" { 2.4 } else { 0.0 }, match_confidence: conf });
    }
    sort_ranked(&mut ranked);
    ranked
}

pub(crate) fn parse_chordseasy_html(html: &str, fb_t: &str, fb_a: &str, source_url: &str, conf: &str, versions: Vec<ChordChartVersion>) -> Result<ChordChartData, String> {
    let key = CE_DATA_KEY_RE.captures(html).or_else(|| CE_NOTE_CHORD_RE.captures(html)).and_then(|c| c.get(1)).map(|m| decode_html_entities(m.as_str()).trim().to_string()).filter(|s| !s.is_empty() && CHORD_TOKEN_RE.is_match(s));
    let slice = html.find("id=\"song-lyric\"").map(|i| &html[i..]).unwrap_or(html);
    let mut lines = Vec::new();
    for caps in CE_LINE_RE.captures_iter(slice) {
        if caps[1].contains("empty_line") { lines.push(String::new()); continue; }
        let deduped = CE_FALLING_AFTER_RE.replace_all(&caps[2], "");
        let wb = CE_CHORD_INLINE_RE.replace_all(&deduped, |c: &regex::Captures| format!("[{}]", decode_html_entities(&HTML_TAG_RE.replace_all(&c[1], "")).trim()));
        let line = decode_html_entities(&HTML_TAG_RE.replace_all(&wb, "")).trim_end().to_string();
        let tr = line.trim();
        if tr.eq_ignore_ascii_case("(put lyrics and chords here)") || tr.to_ascii_lowercase().starts_with("tone:") { continue; }
        if caps[1].contains("text_only") && !tr.is_empty() && !tr.starts_with('[') && tr.len() <= 42 && CE_SECTION_LABEL_RE.is_match(tr) {
            lines.push(format!("[{}]", tr.trim_end_matches(':').trim()));
        } else { lines.push(line); }
    }
    let content = lines.join("\n").trim().to_string();
    if content.is_empty() || (CHORDPRO_BRACKET_RE.captures_iter(&content).count() == 0 && count_plain_chords(&content) < 2) { return Err("No chords found in ChordsEasy sheet".into()); }
    let title = if !fb_t.trim().is_empty() { fb_t.trim().into() } else { CE_H1_RE.captures(html).and_then(|c| c.get(1)).map(|m| clean_html_text(m.as_str())).unwrap_or_default() };
    Ok(ChordChartData { title, artist: fb_a.trim().into(), source: "ChordsEasy".into(), source_url: source_url.into(), key, capo: parse_capo_from_text(&content), tuning: Some("E A D G B E".into()), rating: 0.0, votes: 0, match_confidence: conf.into(), content, content_format: "chordpro".into(), voicings: HashMap::new(), versions })
}

pub(crate) fn rank_gitagram_search_html(html: &str, target_t: &str, target_a: &str, manual: bool) -> Vec<RankedCandidate> {
    let (mut ranked, mut seen) = (Vec::new(), HashSet::new());
    for caps in GG_SEARCH_ROW_RE.captures_iter(html) {
        let url = caps[1].trim().to_string();
        if !seen.insert(url.clone()) { continue; }
        let (song, art) = (clean_html_text(&caps[2]), clean_html_text(&caps[3]).replace('\u{2023}', "").split_whitespace().collect::<Vec<_>>().join(" "));
        if song.is_empty() { continue; }
        let Some((ts, asim, conf)) = classify_chord_match(target_t, target_a, &song, &art, manual) else { continue; };
        ranked.push(RankedCandidate { version: ChordChartVersion { id: url.clone(), artist: art, title: song, rating: 0.0, votes: 0, url, source: "Gitagram".into() }, score: ts * 5.0 + asim * 4.5 + if conf == "exact" { 2.4 } else { 0.0 }, match_confidence: conf });
    }
    sort_ranked(&mut ranked);
    ranked
}

pub(crate) fn parse_gitagram_html(html: &str, title: &str, artist: &str, source_url: &str, conf: &str, versions: Vec<ChordChartVersion>) -> Result<ChordChartData, String> {
    let caps = GG_PRE_RE.captures(html).ok_or("Gitagram chord block missing")?;
    let key = caps.get(1).map(|m| decode_html_entities(m.as_str()).trim().to_string()).filter(|s| !s.is_empty() && CHORD_TOKEN_RE.is_match(s));
    let content = decode_html_entities(&HTML_TAG_RE.replace_all(&caps[2], "")).replace("\r\n", "\n").trim().to_string();
    if content.is_empty() || count_plain_chords(&content) < 2 { return Err("No chords found in Gitagram sheet".into()); }
    Ok(ChordChartData { title: title.trim().into(), artist: artist.trim().into(), source: "Gitagram".into(), source_url: source_url.into(), key, capo: parse_capo_from_text(&content), tuning: Some("E A D G B E".into()), rating: 0.0, votes: 0, match_confidence: conf.into(), content, content_format: "plain".into(), voicings: HashMap::new(), versions })
}

pub(crate) fn parse_guitaretab_html(html: &str, title: &str, artist: &str, source_url: &str, conf: &str, versions: Vec<ChordChartVersion>) -> Result<ChordChartData, String> {
    let pre_raw = GT_PRE_RE.captures(html).and_then(|c| c.get(1)).ok_or("GuitareTab content block missing")?.as_str();
    let pre = GT_CHORD_SPAN_RE.replace_all(pre_raw, |c: &regex::Captures| format!("[ch]{}[/ch]", decode_html_entities(&HTML_TAG_RE.replace_all(&c[1], "")).trim()));
    let conv = |r: &str| decode_html_entities(&HTML_TAG_RE.replace_all(r, "")).trim_end().to_string();
    let (mut lines, mut cur) = (Vec::new(), 0usize);
    for pair in GT_PAIR_RE.captures_iter(&pre) {
        let Some(whole) = pair.get(0) else { continue; };
        if whole.start() > cur { lines.extend(GT_ROW_RE.captures_iter(&pre[cur..whole.start()]).map(|r| conv(&r[1]))); }
        let rows: Vec<String> = GT_ROW_RE.captures_iter(&pair[1]).map(|r| conv(&r[1])).collect();
        if rows.len() >= 2 { lines.push(format!("[tab]{}\n{}[/tab]", rows[0], rows[1])); lines.extend(rows.into_iter().skip(2)); }
        else if let Some(o) = rows.into_iter().next() { lines.push(o); }
        cur = whole.end();
    }
    if cur < pre.len() { lines.extend(GT_ROW_RE.captures_iter(&pre[cur..]).map(|r| conv(&r[1]))); }
    let content = lines.join("\n").trim().to_string();
    if content.is_empty() || !content.contains("[ch]") { return Err("No chords found in GuitareTab sheet".into()); }
    Ok(ChordChartData { title: title.into(), artist: artist.into(), source: "GuitareTab".into(), source_url: source_url.into(), key: None, capo: parse_capo_from_text(&content), tuning: Some("E A D G B E".into()), rating: 0.0, votes: 0, match_confidence: conf.into(), content, content_format: "ug".into(), voicings: HashMap::new(), versions })
}

async fn fetch_url_text(client: &Client, url: &str) -> Result<String, FetchErr> {
    let resp = client.get(url).timeout(CHORD_HTTP_TIMEOUT).header("User-Agent", CHORD_UA).header("Accept", "text/html,application/xhtml+xml").header("Accept-Language", "en-US,en;q=0.9").send().await.map_err(|_| FetchErr::Network)?;
    if !resp.status().is_success() { return Err(FetchErr::Http(resp.status().as_u16())); }
    read_text_capped(resp, 2 * 1024 * 1024, CHORD_HTTP_TIMEOUT).await.map_err(|_| FetchErr::Decode)
}

async fn fetch_best_from<F>(client: &Client, cands: &[RankedCandidate], limit: usize, parse: F) -> Option<ChordChartData>
where F: Fn(&str, &RankedCandidate, Vec<ChordChartVersion>) -> Result<ChordChartData, String> {
    let versions: Vec<_> = cands.iter().take(5).map(|c| c.version.clone()).collect();
    for c in cands.iter().take(limit) {
        if let Ok(h) = fetch_url_text(client, &c.version.url).await {
            if let Ok(p) = parse(&h, c, versions.clone()) { return Some(p); }
        }
    }
    None
}

async fn search_ug_once(client: &Client, q: &str, ct: &str, ra: &str, m: bool) -> Result<Vec<RankedCandidate>, FetchErr> {
    let html = fetch_url_text(client, &format!("https://www.ultimate-guitar.com/search.php?search_type=title&value={}", enc_q(q))).await?;
    Ok(extract_ug_store_json(&html).map(|s| rank_ug_search_results(&s, ct, ra, m)).unwrap_or_default())
}

async fn try_ug(client: &Client, pq: &str, ct: &str, ra: &str, ca: &str, manual: bool, rch: &AtomicUsize) -> Option<ChordChartData> {
    let mut cands = search_ug_once(client, pq, ct, ra, manual).await.ok()?;
    rch.fetch_add(1, Ordering::Relaxed);
    if cands.is_empty() && !manual && !ca.is_empty() { if let Ok(l) = search_ug_once(client, ct, ct, ra, false).await { cands = l; } }
    fetch_best_from(client, &cands, 3, |h, c, vs| parse_ug_tab_page_with_fallback(&extract_ug_store_json(h)?, &c.version.url, c.match_confidence, vs, &c.version.title, &c.version.artist)).await
}

async fn try_chordseasy(client: &Client, ct: &str, ra: &str, ca: &str, manual: bool, rch: &AtomicUsize) -> Option<ChordChartData> {
    let pq = if manual || ca.is_empty() { ct.to_string() } else { format!("{ct} {ca}") };
    let html = fetch_url_text(client, &format!("https://chordseasy.com/search?q={}", enc_q(&pq))).await.ok()?;
    rch.fetch_add(1, Ordering::Relaxed);
    let mut cands = rank_chordseasy_search_html(&html, ct, ra, manual);
    if cands.is_empty() {
        let alts: Vec<String> = if !manual && !ca.is_empty() { vec![ct.into()] } else if manual {
            let w: Vec<&str> = ct.split_whitespace().collect();
            if w.len() >= 2 { vec![w[..w.len() - 1].join(" "), w[1..].join(" ")] } else { Vec::new() }
        } else { Vec::new() };
        for aq in alts {
            if !aq.eq_ignore_ascii_case(&pq) && !aq.trim().is_empty() {
                if let Ok(h) = fetch_url_text(client, &format!("https://chordseasy.com/search?q={}", enc_q(&aq))).await {
                    cands = rank_chordseasy_search_html(&h, ct, ra, manual);
                    if !cands.is_empty() { break; }
                }
            }
        }
    }
    fetch_best_from(client, &cands, 3, |h, c, vs| parse_chordseasy_html(h, &c.version.title, &c.version.artist, &c.version.url, c.match_confidence, vs)).await
}

async fn try_gitagram(client: &Client, ct: &str, ra: &str, ca: &str, manual: bool, rch: &AtomicUsize) -> Option<ChordChartData> {
    let pq = if manual || ca.is_empty() { ct.to_string() } else { format!("{ct} {ca}") };
    let html = fetch_url_text(client, &format!("https://www.gitagram.com/?s={}", enc_q(&pq))).await.ok()?;
    rch.fetch_add(1, Ordering::Relaxed);
    let mut cands = rank_gitagram_search_html(&html, ct, ra, manual);
    if cands.is_empty() && !manual && !ca.is_empty() {
        if let Ok(h) = fetch_url_text(client, &format!("https://www.gitagram.com/?s={}", enc_q(ct))).await { cands = rank_gitagram_search_html(&h, ct, ra, false); }
    }
    fetch_best_from(client, &cands, 2, |h, c, vs| parse_gitagram_html(h, &c.version.title, &c.version.artist, &c.version.url, c.match_confidence, vs)).await
}

async fn try_guitaretab(client: &Client, ct: &str, ra: &str, ca: &str, manual: bool, rch: &AtomicUsize) -> Option<ChordChartData> {
    let q = if manual || ca.is_empty() { ct.to_string() } else { format!("{ca} {ct}") };
    let html = fetch_url_text(client, &format!("https://www.guitaretab.com/fetch/?type=tab&query={}", enc_q(&q))).await.ok()?;
    rch.fetch_add(1, Ordering::Relaxed);
    let (mut ranked, mut seen) = (Vec::new(), HashSet::new());
    for caps in GT_LINK_RE.captures_iter(&html) {
        let (path, label) = (&caps[1], decode_html_entities(caps[2].trim()));
        if !label.to_ascii_lowercase().contains("chords") || !seen.insert(path.to_string()) { continue; }
        let (slug, song) = (path.split('/').nth(2).unwrap_or("").replace('-', " "), clean_chord_title(label.replace("chords", "").replace("Chords", "").trim()));
        let Some((ts, asim, conf)) = classify_chord_match(ct, ra, &song, &slug, manual) else { continue; };
        let url = format!("https://www.guitaretab.com{path}");
        ranked.push(RankedCandidate { version: ChordChartVersion { id: url.clone(), artist: slug, title: song, rating: 0.0, votes: 0, url, source: "GuitareTab".into() }, score: ts * 5.0 + asim * 4.5 + if conf == "exact" { 2.0 } else { 0.0 }, match_confidence: conf });
    }
    sort_ranked(&mut ranked);
    fetch_best_from(client, &ranked, 2, |h, c, vs| parse_guitaretab_html(h, &c.version.title, &c.version.artist, &c.version.url, c.match_confidence, vs)).await
}

pub async fn fetch_chords(client: &Client, cache: &SingleFlightCache<ChordChartData>, title: &str, artist: &str, preferred_url: Option<&str>, query_override: Option<&str>) -> Result<ChordChartData, String> {
    let (manual_q, pref_url) = (query_override.map(str::trim).filter(|s| !s.is_empty()), preferred_url.map(str::trim).filter(|s| !s.is_empty()));
    let (clean_t, raw_a, clean_a) = (clean_chord_title(manual_q.unwrap_or(title)), if manual_q.is_some() { "" } else { artist.trim() }, if manual_q.is_some() { String::new() } else { strip_artist_qualifiers(artist) });
    if clean_t.is_empty() && pref_url.is_none() { return Err("Track title is empty.".into()); }
    let key = format!("{}|{}|{}|{}", clean_t.to_ascii_lowercase(), raw_a.to_ascii_lowercase(), pref_url.unwrap_or(""), manual_q.unwrap_or("").to_ascii_lowercase());
    cache.get_or_try_load(&key, Duration::from_secs(25), || fetch_chords_uncached(client, cache, &clean_t, raw_a, &clean_a, pref_url, manual_q)).await
}

async fn fetch_chords_uncached(client: &Client, cache: &SingleFlightCache<ChordChartData>, clean_t: &str, raw_a: &str, clean_a: &str, pref_url: Option<&str>, manual_q: Option<&str>) -> Result<ChordChartData, String> {
    if let Some(url_str) = pref_url {
        let v = validate_chord_url(url_str)?;
        let inherited = cache.find_fresh(|d| d.versions.iter().any(|x| x.url == v.as_str()).then(|| d.versions.clone())).await.unwrap_or_default();
        let html = fetch_url_text(client, v.as_str()).await.map_err(|e| match e { FetchErr::Http(c) => format!("Chord source returned HTTP {c}."), _ => "Could not load that chord chart version on this network.".into() })?;
        return match v.host_str() {
            Some("tabs.ultimate-guitar.com") => parse_ug_tab_page_with_fallback(&extract_ug_store_json(&html)?, v.as_str(), "exact", inherited, clean_t, raw_a),
            Some("chordseasy.com" | "www.chordseasy.com") => parse_chordseasy_html(&html, clean_t, raw_a, v.as_str(), "exact", inherited),
            Some("www.gitagram.com" | "gitagram.com") => parse_gitagram_html(&html, clean_t, raw_a, v.as_str(), "exact", inherited),
            _ => parse_guitaretab_html(&html, clean_t, clean_a, v.as_str(), "exact", inherited),
        };
    }
    let is_manual = manual_q.is_some();
    let pq = if is_manual || clean_a.is_empty() { clean_t.to_string() } else { format!("{clean_t} {clean_a}") };
    let rch = Arc::new(AtomicUsize::new(0));
    let mut set: tokio::task::JoinSet<(usize, Option<ChordChartData>)> = tokio::task::JoinSet::new();
    let mut pending: u8 = 0b0001;
    { let (c, ct, ra, ca, r) = (client.clone(), clean_t.to_string(), raw_a.to_string(), clean_a.to_string(), Arc::clone(&rch)); set.spawn(async move { (0, try_ug(&c, &pq, &ct, &ra, &ca, is_manual, &r).await) }); }
    if let Ok(Some(Ok((0, opt)))) = tokio::time::timeout(Duration::from_millis(900), set.join_next()).await {
        pending &= !0b0001;
        if let Some(p) = opt { return Ok(p); }
    }
    pending |= 0b1110;
    for prio in 1..=3usize {
        let (c, ct, ra, ca, r) = (client.clone(), clean_t.to_string(), raw_a.to_string(), clean_a.to_string(), Arc::clone(&rch));
        set.spawn(async move {
            (prio, match prio { 1 => try_chordseasy(&c, &ct, &ra, &ca, is_manual, &r).await, 2 => try_gitagram(&c, &ct, &ra, &ca, is_manual, &r).await, _ => try_guitaretab(&c, &ct, &ra, &ca, is_manual, &r).await })
        });
    }
    let (mut best, mut grace): (Option<(usize, ChordChartData)>, Option<tokio::time::Instant>) = (None, None);
    while !set.is_empty() {
        let next = match grace { Some(dl) => match tokio::time::timeout_at(dl, set.join_next()).await { Ok(x) => x, Err(_) => { set.abort_all(); break; } }, None => set.join_next().await };
        let Some(Ok((prio, opt))) = next else { if next.is_none() { break; } continue; };
        pending &= !(1u8 << prio);
        if let Some(d) = opt { if best.as_ref().map(|(bp, _)| prio < *bp).unwrap_or(true) { best = Some((prio, d)); } }
        if let Some((bp, _)) = best {
            if (pending & ((1u8 << bp) - 1)) == 0 { set.abort_all(); break; }
            if grace.is_none() { grace = Some(tokio::time::Instant::now() + Duration::from_millis(450)); }
        }
    }
    best.map(|(_, p)| p).ok_or_else(|| if rch.load(Ordering::Relaxed) == 0 {
        "Could not reach chord sources on this network. Check your connection or try again.".into()
    } else { "No verified chord chart found for this track.".into() })
}

pub(crate) struct UgTabCandidate { pub id: String, pub title: String, pub artist: String, pub url: String, pub is_bass: bool, pub score: f64, pub confidence: &'static str }

pub(crate) async fn fetch_ug_guitar_tab_candidates(client: &Client, target_t: &str, target_a: &str, manual_q: Option<&str>) -> Result<Vec<UgTabCandidate>, String> {
    let is_manual = manual_q.is_some();
    let (ct, ca) = (clean_chord_title(manual_q.unwrap_or(target_t)), if is_manual { String::new() } else { strip_artist_qualifiers(target_a) });
    let q = if is_manual || ca.is_empty() { ct.clone() } else { format!("{ct} {ca}") };
    let html = fetch_url_text(client, &format!("https://www.ultimate-guitar.com/search.php?search_type=title&value={}", enc_q(&q))).await.map_err(|_| "UG tab search failed")?;
    let store = extract_ug_store_json(&html)?;
    let Some(results) = store.pointer("/store/page/data/results").and_then(Value::as_array) else { return Ok(Vec::new()); };
    let (mut out, mut seen) = (Vec::new(), HashSet::new());
    for it in results {
        let (tt, mkt, url) = (it["type"].as_str().unwrap_or(""), it["marketing_type"].as_str().unwrap_or(""), it["tab_url"].as_str().unwrap_or("").trim());
        let (is_tab, is_bass) = (tt.eq_ignore_ascii_case("Tabs"), tt.eq_ignore_ascii_case("Bass Tabs"));
        if (!is_tab && !is_bass) || mkt.eq_ignore_ascii_case("official") || mkt.eq_ignore_ascii_case("pro") || !url.starts_with("https://tabs.ultimate-guitar.com/") || !seen.insert(url.to_string()) { continue; }
        let (song, art) = (it["song_name"].as_str().unwrap_or("").trim(), it["artist_name"].as_str().unwrap_or("").trim());
        if song.is_empty() { continue; }
        let (rating, votes) = (it["rating"].as_f64().unwrap_or(0.0), it["votes"].as_u64().unwrap_or(0));
        let id = it["id"].as_u64().map(|n| n.to_string()).unwrap_or_else(|| url.into());
        let Some((ts, asim, conf)) = classify_chord_match(&ct, target_a, song, art, is_manual) else { continue; };
        let score = ts * 5.0 + asim * 4.5 + rating * (votes as f64 + 2.0).ln() * 0.5 + if conf == "exact" { 2.0 } else { 0.0 };
        out.push(UgTabCandidate { id, title: song.into(), artist: art.into(), url: url.into(), is_bass, score, confidence: conf });
    }
    out.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal));
    Ok(out)
}

pub(crate) async fn fetch_ug_tab_raw_text(client: &Client, url: &str) -> Result<String, String> {
    let v = validate_chord_url(url)?;
    if v.host_str() != Some("tabs.ultimate-guitar.com") { return Err("Unsupported tab host".into()); }
    let html = fetch_url_text(client, v.as_str()).await.map_err(|_| "UG tab fetch failed")?;
    let content = extract_ug_store_json(&html)?.pointer("/store/page/data/tab_view/wiki_tab/content").and_then(Value::as_str).unwrap_or("").replace("\r\n", "\n");
    if content.trim().is_empty() { Err("UG tab content empty".into()) } else { Ok(content) }
}
