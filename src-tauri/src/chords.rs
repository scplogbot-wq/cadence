use regex::Regex;
use reqwest::Client;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;
use std::time::{Duration, Instant};
use tokio::sync::RwLock;

use crate::lyrics::{clean_title, primary_artist_name};
use crate::models::{ChordBarre, ChordChartData, ChordChartVersion, ChordVoicing};

const CHORD_HTTP_TIMEOUT: Duration = Duration::from_millis(10000);
const CHORD_CACHE_TTL: Duration = Duration::from_secs(30 * 60);
const CHORD_CACHE_MAX: usize = 8;
const CHORD_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

static CHORD_CACHE: LazyLock<RwLock<Vec<(String, Instant, ChordChartData)>>> =
    LazyLock::new(|| RwLock::new(Vec::new()));

static DATA_CONTENT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"class="js-store"[^>]*data-content="([^"]+)""#).unwrap());
static DATA_CONTENT_FALLBACK_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"data-content="([^"]+)""#).unwrap());
static CAPO_TEXT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\bcapo(?:\s+on)?(?:\s+fret)?\s*[:#-]?\s*(\d{1,2})\b").unwrap());
static NUM_ENTITY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"&#(x[0-9a-fA-F]+|\d+);").unwrap());
static GT_LINK_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"href="(/(?:[a-z0-9])/(?:[a-z0-9-]+)/\d+\.html)"[^>]*>([^<]+)<"#).unwrap()
});
static GT_PRE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)<pre[^>]*>(.*?)</pre>").unwrap());
static GT_PAIR_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?is)<div[^>]*class="[^"]*js-text-tab[^"]*"[^>]*>(.*?)</div>"#).unwrap()
});
static GT_ROW_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?is)<span[^>]*class="[^"]*js-tab-row[^"]*"[^>]*>(.*?)</span>"#).unwrap()
});
static GT_CHORD_SPAN_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?is)<span[^>]*class="[^"]*gt-chord[^"]*"[^>]*>(.*?)</span>"#).unwrap()
});
static HTML_TAG_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?is)<[^>]+>").unwrap());

#[derive(Debug, Clone)]
pub(crate) struct RankedCandidate {
    pub(crate) version: ChordChartVersion,
    pub(crate) score: f64,
    pub(crate) match_confidence: &'static str,
}

pub(crate) fn clean_chord_title(raw: &str) -> String {
    let mut s = clean_title(raw);
    for marker in [
        "(remaster",
        "[remaster",
        "(radio edit",
        "[radio edit",
        "(single version",
        "(album version",
        "(acoustic",
        "[acoustic",
        "(live",
        "[live",
        "(deluxe",
        "(bonus",
        "(slowed",
        "(sped up",
        " - remaster",
        " - radio edit",
        " - single",
        " - acoustic",
        " - live",
    ] {
        if let Some(idx) = s.to_ascii_lowercase().find(marker) {
            s.truncate(idx);
        }
    }
    s.trim().trim_end_matches('-').trim().to_string()
}

pub(crate) fn strip_artist_qualifiers(raw: &str) -> String {
    let mut s = primary_artist_name(raw);
    if let Some(idx) = s.find('(') {
        s.truncate(idx);
    }
    s.trim().to_string()
}

pub(crate) fn normalize_tokens(text: &str) -> Vec<String> {
    let mut cleaned = String::with_capacity(text.len());
    for ch in text.chars() {
        if ch.is_alphanumeric() {
            for lc in ch.to_lowercase() {
                cleaned.push(lc);
            }
        } else if ch == '\'' || ch == '\u{2019}' {
            // Keep contractions joined ("don't" -> "dont", "he's" -> "hes")
        } else {
            cleaned.push(' ');
        }
    }
    cleaned
        .split_whitespace()
        .filter(|tok| !tok.is_empty())
        .map(|tok| tok.to_string())
        .collect()
}

pub(crate) fn token_similarity(a: &str, b: &str) -> f64 {
    let ta = normalize_tokens(a);
    let tb = normalize_tokens(b);
    if ta.is_empty() || tb.is_empty() {
        return 0.0;
    }
    if ta == tb {
        return 1.0;
    }
    let joined_a = ta.join(" ");
    let joined_b = tb.join(" ");
    if joined_a == joined_b {
        return 1.0;
    }
    let set_a: HashSet<&str> = ta.iter().map(|s| s.as_str()).collect();
    let set_b: HashSet<&str> = tb.iter().map(|s| s.as_str()).collect();
    let inter = set_a.intersection(&set_b).count();
    if inter == 0 {
        return 0.0;
    }
    (2.0 * inter as f64) / (set_a.len() + set_b.len()) as f64
}

pub(crate) fn decode_html_entities(input: &str) -> String {
    let step1 = input
        .replace("&quot;", "\"")
        .replace("&#039;", "'")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&nbsp;", " ");
    let step2 = NUM_ENTITY_RE.replace_all(&step1, |caps: &regex::Captures| {
        let raw = &caps[1];
        let code = if let Some(hex) = raw.strip_prefix('x').or_else(|| raw.strip_prefix('X')) {
            u32::from_str_radix(hex, 16).ok()
        } else {
            raw.parse::<u32>().ok()
        };
        code.and_then(char::from_u32)
            .map(|c| c.to_string())
            .unwrap_or_else(|| caps[0].to_string())
    });
    step2.replace("&amp;", "&")
}

pub(crate) fn validate_chord_url(raw: &str) -> Result<url::Url, String> {
    let parsed = url::Url::parse(raw.trim()).map_err(|_| "Invalid chord chart URL".to_string())?;
    if parsed.scheme() != "https" {
        return Err("Only HTTPS chord URLs are allowed".to_string());
    }
    match parsed.host_str() {
        Some("tabs.ultimate-guitar.com") | Some("www.guitaretab.com") | Some("guitaretab.com") => {
            Ok(parsed)
        }
        _ => Err("Unsupported chord host".to_string()),
    }
}

pub(crate) fn extract_ug_store_json(html: &str) -> Result<Value, String> {
    let raw = DATA_CONTENT_RE
        .captures(html)
        .or_else(|| DATA_CONTENT_FALLBACK_RE.captures(html))
        .and_then(|c| c.get(1))
        .map(|m| m.as_str())
        .ok_or_else(|| "Chord store payload not found".to_string())?;
    let decoded = decode_html_entities(raw);
    serde_json::from_str::<Value>(&decoded)
        .map_err(|e| format!("Chord store JSON parse failed: {e}"))
}

pub(crate) fn rank_ug_search_results(
    store: &Value,
    target_title: &str,
    target_artist: &str,
    manual_query: bool,
) -> Vec<RankedCandidate> {
    let Some(results) = store
        .pointer("/store/page/data/results")
        .and_then(|v| v.as_array())
    else {
        return Vec::new();
    };

    let clean_target_artist = strip_artist_qualifiers(target_artist);
    let has_artist = !clean_target_artist.is_empty();
    let mut ranked: Vec<RankedCandidate> = Vec::new();
    let mut seen_urls: HashSet<String> = HashSet::new();

    for item in results {
        let tab_type = item.get("type").and_then(|v| v.as_str()).unwrap_or("");
        if !tab_type.eq_ignore_ascii_case("Chords") {
            continue;
        }
        let marketing = item
            .get("marketing_type")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if marketing.eq_ignore_ascii_case("official") || marketing.eq_ignore_ascii_case("pro") {
            continue;
        }
        let tab_url = item
            .get("tab_url")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        if tab_url.is_empty()
            || !tab_url.starts_with("https://tabs.ultimate-guitar.com/")
            || !seen_urls.insert(tab_url.to_string())
        {
            continue;
        }

        let song_name = item
            .get("song_name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        let artist_name = item
            .get("artist_name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        if song_name.is_empty() {
            continue;
        }

        let rating = item.get("rating").and_then(|v| v.as_f64()).unwrap_or(0.0);
        let votes = item.get("votes").and_then(|v| v.as_u64()).unwrap_or(0);
        let id = item
            .get("id")
            .and_then(|v| v.as_u64())
            .map(|n| n.to_string())
            .unwrap_or_else(|| tab_url.to_string());

        let clean_song = clean_chord_title(song_name);
        let clean_cand_artist = strip_artist_qualifiers(artist_name);
        let title_sim = token_similarity(target_title, &clean_song);
        let artist_sim = if has_artist {
            let direct = token_similarity(&clean_target_artist, &clean_cand_artist);
            let a_low = clean_target_artist.to_ascii_lowercase();
            let b_low = clean_cand_artist.to_ascii_lowercase();
            if direct < 0.85
                && a_low.len() >= 3
                && b_low.len() >= 3
                && (a_low.contains(&b_low) || b_low.contains(&a_low))
            {
                0.85
            } else {
                direct
            }
        } else {
            0.0
        };

        let confidence: &'static str;
        if manual_query {
            // Manual user query allows broader matching across title + artist combined
            let combined = format!("{artist_name} {song_name}");
            let q_sim = token_similarity(target_title, &combined).max(title_sim);
            if q_sim < 0.28 && votes < 5 {
                continue;
            }
            confidence = "manual";
        } else {
            if title_sim < 0.72 {
                continue;
            }
            if has_artist && artist_sim >= 0.48 {
                confidence = "exact";
            } else if title_sim >= 0.94 {
                // Allow traditional/hymn/cover charts (e.g., "Joy To The World" -> "Misc Christmas")
                confidence = "cover";
            } else {
                continue;
            }
        }

        let vote_weight = ((votes as f64) + 2.0).ln();
        let consensus_bonus = if votes >= 30 && rating >= 4.2 { 0.85 } else { 0.0 };
        let exact_bonus = if confidence == "exact" { 2.4 } else { 0.0 };
        let score = title_sim * 5.0
            + artist_sim * 4.5
            + rating * vote_weight * 0.65
            + consensus_bonus
            + exact_bonus;

        ranked.push(RankedCandidate {
            version: ChordChartVersion {
                id,
                artist: artist_name.to_string(),
                title: song_name.to_string(),
                rating,
                votes,
                url: tab_url.to_string(),
                source: "Ultimate Guitar".to_string(),
            },
            score,
            match_confidence: confidence,
        });
    }

    ranked.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    ranked
}

pub(crate) fn parse_ug_applicature(tab_view: &Value) -> HashMap<String, Vec<ChordVoicing>> {
    let mut map: HashMap<String, Vec<ChordVoicing>> = HashMap::new();
    let Some(obj) = tab_view.get("applicature").and_then(|v| v.as_object()) else {
        return map;
    };
    for (chord_name, variants) in obj {
        let Some(arr) = variants.as_array() else {
            continue;
        };
        let mut parsed_variants: Vec<ChordVoicing> = Vec::new();
        for variant in arr.iter().take(2) {
            let Some(raw_frets) = variant.get("frets").and_then(|v| v.as_array()) else {
                continue;
            };
            if raw_frets.len() != 6 {
                continue;
            }
            // UG stores frets from high-e (index 0) down to low-E (index 5); reverse to low-E..high-e
            let mut frets: Vec<i8> = raw_frets
                .iter()
                .rev()
                .map(|n| n.as_i64().unwrap_or(-1).clamp(-1, 24) as i8)
                .collect();
            let fingers: Vec<u8> = variant
                .get("fingers")
                .and_then(|v| v.as_array())
                .filter(|a| a.len() == 6)
                .map(|a| {
                    a.iter()
                        .rev()
                        .map(|n| n.as_u64().unwrap_or(0).min(4) as u8)
                        .collect()
                })
                .unwrap_or_else(|| vec![0; 6]);

            let raw_base = variant.get("fret").and_then(|v| v.as_u64()).unwrap_or(0) as u8;
            let positive_max = frets.iter().copied().filter(|&f| f > 0).max().unwrap_or(0);
            let positive_min = frets.iter().copied().filter(|&f| f > 0).min().unwrap_or(1);
            let base_fret = if raw_base > 1 {
                raw_base
            } else if positive_max > 4 {
                positive_min as u8
            } else {
                1
            };

            // Normalize relative frets if UG ever reports base_fret > 1 with small relative offsets
            if raw_base > 1 && positive_max > 0 && positive_max < raw_base as i8 {
                let shift = (raw_base - 1) as i8;
                for f in &mut frets {
                    if *f > 0 {
                        *f = f.saturating_add(shift);
                    }
                }
            }

            let mut barres: Vec<ChordBarre> = Vec::new();
            if let Some(capos) = variant.get("listCapos").and_then(|v| v.as_array()) {
                for c in capos {
                    let fret = c.get("fret").and_then(|v| v.as_u64()).unwrap_or(0) as u8;
                    let start = c.get("startString").and_then(|v| v.as_u64()).unwrap_or(0) as u8;
                    let end = c.get("lastString").and_then(|v| v.as_u64()).unwrap_or(0) as u8;
                    let finger = c.get("finger").and_then(|v| v.as_u64()).unwrap_or(1) as u8;
                    if fret > 0 && start <= 5 && end <= 5 {
                        let s1 = 5 - start;
                        let s2 = 5 - end;
                        barres.push(ChordBarre {
                            fret,
                            from_string: s1.min(s2),
                            to_string: s1.max(s2),
                            finger,
                        });
                    }
                }
            }

            parsed_variants.push(ChordVoicing {
                frets,
                fingers,
                base_fret,
                barres,
            });
        }
        if !parsed_variants.is_empty() {
            map.insert(chord_name.clone(), parsed_variants);
        }
    }
    map
}

fn parse_capo_from_text(content: &str) -> u8 {
    for line in content.lines().take(16) {
        if let Some(caps) = CAPO_TEXT_RE.captures(line) {
            if let Ok(n) = caps[1].parse::<u8>() {
                if n <= 12 {
                    return n;
                }
            }
        }
    }
    0
}

pub(crate) fn parse_ug_tab_page(
    store: &Value,
    source_url: &str,
    match_confidence: &str,
    versions: Vec<ChordChartVersion>,
) -> Result<ChordChartData, String> {
    let tab_view = store
        .pointer("/store/page/data/tab_view")
        .ok_or_else(|| "Missing tab_view payload".to_string())?;
    let tab = store.pointer("/store/page/data/tab");

    if tab_view
        .get("blocked")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
    {
        return Err("Chord chart is restricted".to_string());
    }

    let content = tab_view
        .pointer("/wiki_tab/content")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if content.is_empty() {
        return Err("Chord chart has no lyric content".to_string());
    }

    let title = tab
        .and_then(|t| t.get("song_name"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let artist = tab
        .and_then(|t| t.get("artist_name"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let rating = tab
        .and_then(|t| t.get("rating"))
        .and_then(|v| v.as_f64())
        .unwrap_or(0.0);
    let votes = tab
        .and_then(|t| t.get("votes"))
        .and_then(|v| v.as_u64())
        .unwrap_or(0);

    let key = tab_view
        .pointer("/meta/tonality")
        .and_then(|v| v.as_str())
        .or_else(|| {
            tab.and_then(|t| t.get("tonality_name"))
                .and_then(|v| v.as_str())
        })
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let capo = tab_view
        .pointer("/meta/capo")
        .and_then(|v| v.as_u64())
        .or_else(|| tab.and_then(|t| t.get("capo")).and_then(|v| v.as_u64()))
        .map(|n| n.min(12) as u8)
        .filter(|&n| n > 0)
        .unwrap_or_else(|| parse_capo_from_text(&content));

    let tuning = tab_view
        .pointer("/meta/tuning/value")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let voicings = parse_ug_applicature(tab_view);

    Ok(ChordChartData {
        title,
        artist,
        source: "Ultimate Guitar".to_string(),
        source_url: source_url.to_string(),
        key,
        capo,
        tuning,
        rating,
        votes,
        match_confidence: match_confidence.to_string(),
        content,
        content_format: "ug".to_string(),
        voicings,
        versions,
    })
}

pub(crate) fn parse_guitaretab_html(
    html: &str,
    title: &str,
    artist: &str,
    source_url: &str,
    match_confidence: &str,
    versions: Vec<ChordChartVersion>,
) -> Result<ChordChartData, String> {
    let pre_inner_raw = GT_PRE_RE
        .captures(html)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str())
        .ok_or_else(|| "GuitareTab content block missing".to_string())?;

    // Flatten nested <span class="gt-chord"> before scanning outer <span class="js-tab-row"> blocks
    let pre_inner = GT_CHORD_SPAN_RE.replace_all(pre_inner_raw, |caps: &regex::Captures| {
        let sym = decode_html_entities(&HTML_TAG_RE.replace_all(&caps[1], ""));
        format!("[ch]{}[/ch]", sym.trim())
    });

    let convert_row = |row_html: &str| -> String {
        let plain = HTML_TAG_RE.replace_all(row_html, "");
        decode_html_entities(&plain).trim_end().to_string()
    };

    // Walk <pre> preserving both <div class="js-text-tab"> pairs and standalone <span class="js-tab-row"> lines
    let mut lines_out: Vec<String> = Vec::new();
    let mut cursor = 0usize;
    for pair in GT_PAIR_RE.captures_iter(&pre_inner) {
        let whole = pair.get(0).unwrap();
        if whole.start() > cursor {
            for row in GT_ROW_RE.captures_iter(&pre_inner[cursor..whole.start()]) {
                lines_out.push(convert_row(&row[1]));
            }
        }
        let pair_rows: Vec<String> = GT_ROW_RE
            .captures_iter(&pair[1])
            .map(|r| convert_row(&r[1]))
            .collect();
        if pair_rows.len() >= 2 {
            lines_out.push(format!("[tab]{}\n{}[/tab]", pair_rows[0], pair_rows[1]));
        } else if let Some(only) = pair_rows.first() {
            lines_out.push(only.clone());
        }
        cursor = whole.end();
    }
    if cursor < pre_inner.len() {
        for row in GT_ROW_RE.captures_iter(&pre_inner[cursor..]) {
            lines_out.push(convert_row(&row[1]));
        }
    }

    let content = lines_out.join("\n").trim().to_string();
    if content.is_empty() || !content.contains("[ch]") {
        return Err("No chords found in GuitareTab sheet".to_string());
    }
    let capo = parse_capo_from_text(&content);

    Ok(ChordChartData {
        title: title.to_string(),
        artist: artist.to_string(),
        source: "GuitareTab".to_string(),
        source_url: source_url.to_string(),
        key: None,
        capo,
        tuning: Some("E A D G B E".to_string()),
        rating: 0.0,
        votes: 0,
        match_confidence: match_confidence.to_string(),
        content,
        content_format: "ug".to_string(),
        voicings: HashMap::new(),
        versions,
    })
}

async fn fetch_url_text(client: &Client, url: &str) -> Result<String, String> {
    let resp = client
        .get(url)
        .timeout(CHORD_HTTP_TIMEOUT)
        .header("User-Agent", CHORD_UA)
        .header("Accept", "text/html,application/xhtml+xml")
        .header("Accept-Language", "en-US,en;q=0.9")
        .send()
        .await
        .map_err(|e| format!("Chord request failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("Chord source returned HTTP {}", resp.status()));
    }
    resp.text()
        .await
        .map_err(|e| format!("Chord response decode failed: {e}"))
}

async fn search_ug_candidates(
    client: &Client,
    query: &str,
    target_title: &str,
    target_artist: &str,
    manual_query: bool,
) -> Vec<RankedCandidate> {
    let enc: String = url::form_urlencoded::byte_serialize(query.trim().as_bytes()).collect();
    let search_url = format!("https://www.ultimate-guitar.com/search.php?search_type=title&value={enc}");
    let Ok(html) = fetch_url_text(client, &search_url).await else {
        return Vec::new();
    };
    let Ok(store) = extract_ug_store_json(&html) else {
        return Vec::new();
    };
    rank_ug_search_results(&store, target_title, target_artist, manual_query)
}

async fn fetch_guitaretab_fallback(
    client: &Client,
    clean_t: &str,
    clean_a: &str,
    manual_query: bool,
) -> Result<ChordChartData, String> {
    let q = if manual_query || clean_a.is_empty() {
        clean_t.to_string()
    } else {
        format!("{clean_a} {clean_t}")
    };
    let enc: String = url::form_urlencoded::byte_serialize(q.trim().as_bytes()).collect();
    let search_url = format!("https://www.guitaretab.com/fetch/?type=tab&query={enc}");
    let html = fetch_url_text(client, &search_url).await?;

    let mut ranked: Vec<(f64, String, String, String, &'static str)> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for caps in GT_LINK_RE.captures_iter(&html) {
        let path = &caps[1];
        let label = decode_html_entities(caps[2].trim());
        if !label.to_ascii_lowercase().contains("chords") || !seen.insert(path.to_string()) {
            continue;
        }
        // Path form: /o/oasis/274688.html -> artist slug is segment 2
        let artist_slug = path
            .split('/')
            .nth(2)
            .unwrap_or("")
            .replace('-', " ");
        let song_label = label
            .replace("chords", "")
            .replace("Chords", "")
            .trim()
            .to_string();
        let clean_song = clean_chord_title(&song_label);
        let title_sim = token_similarity(clean_t, &clean_song);
        let artist_sim = if !clean_a.is_empty() {
            token_similarity(clean_a, &artist_slug)
        } else {
            0.0
        };

        let confidence = if manual_query {
            if title_sim < 0.25 && artist_sim < 0.25 {
                continue;
            }
            "manual"
        } else if title_sim >= 0.72 && !clean_a.is_empty() && artist_sim >= 0.45 {
            "exact"
        } else if title_sim >= 0.94 {
            "cover"
        } else {
            continue;
        };

        let score = title_sim * 5.0 + artist_sim * 4.5 + if confidence == "exact" { 2.0 } else { 0.0 };
        ranked.push((
            score,
            format!("https://www.guitaretab.com{path}"),
            clean_song,
            artist_slug,
            confidence,
        ));
    }

    ranked.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
    let versions: Vec<ChordChartVersion> = ranked
        .iter()
        .take(5)
        .map(|(_, url, t, a, _)| ChordChartVersion {
            id: url.clone(),
            artist: a.clone(),
            title: t.clone(),
            rating: 0.0,
            votes: 0,
            url: url.clone(),
            source: "GuitareTab".to_string(),
        })
        .collect();

    for (_, url, t, a, conf) in ranked.into_iter().take(2) {
        if let Ok(page_html) = fetch_url_text(client, &url).await {
            if let Ok(parsed) = parse_guitaretab_html(&page_html, &t, &a, &url, conf, versions.clone()) {
                return Ok(parsed);
            }
        }
    }

    Err("No verified chord chart found for this track.".to_string())
}

pub async fn fetch_chords(
    client: &Client,
    title: &str,
    artist: &str,
    preferred_url: Option<&str>,
    query_override: Option<&str>,
) -> Result<ChordChartData, String> {
    let manual_q = query_override
        .map(|s| s.trim())
        .filter(|s| !s.is_empty());
    let pref_url = preferred_url.map(|s| s.trim()).filter(|s| !s.is_empty());

    let clean_t = clean_chord_title(manual_q.unwrap_or(title));
    let clean_a = if manual_q.is_some() {
        String::new()
    } else {
        strip_artist_qualifiers(artist)
    };
    if clean_t.is_empty() && pref_url.is_none() {
        return Err("Track title is empty.".to_string());
    }

    let cache_key = format!(
        "{}|{}|{}|{}",
        clean_t.to_ascii_lowercase(),
        clean_a.to_ascii_lowercase(),
        pref_url.unwrap_or(""),
        manual_q.unwrap_or("").to_ascii_lowercase()
    );
    {
        let guard = CHORD_CACHE.read().await;
        if let Some((_, ts, data)) = guard.iter().find(|(k, _, _)| k == &cache_key) {
            if ts.elapsed() < CHORD_CACHE_TTL {
                return Ok(data.clone());
            }
        }
    }

    // Direct preferred chart version switch (strict host allowlist)
    if let Some(url_str) = pref_url {
        let validated = validate_chord_url(url_str)?;
        let html = fetch_url_text(client, validated.as_str()).await?;
        let data = if validated.host_str() == Some("tabs.ultimate-guitar.com") {
            let store = extract_ug_store_json(&html)?;
            parse_ug_tab_page(&store, validated.as_str(), "exact", Vec::new())?
        } else {
            parse_guitaretab_html(
                &html,
                &clean_t,
                &clean_a,
                validated.as_str(),
                "exact",
                Vec::new(),
            )?
        };
        store_chord_cache(cache_key, data.clone()).await;
        return Ok(data);
    }

    let is_manual = manual_q.is_some();
    let primary_query = if is_manual || clean_a.is_empty() {
        clean_t.clone()
    } else {
        format!("{clean_t} {clean_a}")
    };

    let mut candidates =
        search_ug_candidates(client, &primary_query, &clean_t, &clean_a, is_manual).await;

    // Title-only fallback for traditional hymns/carols or covers indexed under another artist (e.g., Joy To The World)
    if candidates.is_empty() && !is_manual && !clean_a.is_empty() {
        candidates = search_ug_candidates(client, &clean_t, &clean_t, &clean_a, false).await;
    }

    if !candidates.is_empty() {
        let versions: Vec<ChordChartVersion> = candidates
            .iter()
            .take(5)
            .map(|c| c.version.clone())
            .collect();
        for cand in candidates.iter().take(3) {
            if let Ok(page_html) = fetch_url_text(client, &cand.version.url).await {
                if let Ok(store) = extract_ug_store_json(&page_html) {
                    if let Ok(parsed) = parse_ug_tab_page(
                        &store,
                        &cand.version.url,
                        cand.match_confidence,
                        versions.clone(),
                    ) {
                        store_chord_cache(cache_key, parsed.clone()).await;
                        return Ok(parsed);
                    }
                }
            }
        }
    }

    // Fallback to GuitareTab if UG had no passing chart or was unreachable
    let fallback = fetch_guitaretab_fallback(client, &clean_t, &clean_a, is_manual).await?;
    store_chord_cache(cache_key, fallback.clone()).await;
    Ok(fallback)
}

async fn store_chord_cache(key: String, data: ChordChartData) {
    let mut guard = CHORD_CACHE.write().await;
    guard.retain(|(k, ts, _)| k != &key && ts.elapsed() < CHORD_CACHE_TTL);
    if guard.len() >= CHORD_CACHE_MAX {
        guard.remove(0);
    }
    guard.push((key, Instant::now(), data));
}

pub async fn purge_cache() {
    let mut guard = CHORD_CACHE.write().await;
    guard.clear();
    guard.shrink_to_fit();
}
