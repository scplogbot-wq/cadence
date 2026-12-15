const CLEAN_MARKERS: &[&str] = &[
    "(official", "[official", "(lyrics", "[lyrics", "(lyric", "[lyric", "(audio", "[audio",
    "(music video", "[music video", "(visualizer", "[visualizer", "(explicit", "[explicit",
    "(clean", "[clean", "(remaster", "[remaster", " - remaster", " - 20", " - 19",
    "(radio edit", "[radio edit", " - radio edit", "(single version", " - single version",
    "(album version", " - album version", "(deluxe", "[deluxe", "(bonus", "[bonus",
    "(feat.", "[feat.", "(ft.", "[ft.", "(with ", "[with ", " - from \"", " (from \"",
];

/// Single-pass HTML entity decoder (named + decimal/hex numeric; immune to double-decoding).
pub(crate) fn decode_html_entities(input: &str) -> String {
    let bytes = input.as_bytes();
    let Some(first_amp) = bytes.iter().position(|&b| b == b'&') else {
        return input.to_string();
    };
    let mut out = String::with_capacity(input.len());
    out.push_str(&input[..first_amp]);
    let mut i = first_amp;
    while i < bytes.len() {
        if bytes[i] == b'&' {
            let max_end = (i + 12).min(bytes.len());
            let mut semi = None;
            for j in (i + 2)..max_end {
                if bytes[j] == b';' {
                    semi = Some(j);
                    break;
                }
                if bytes[j] == b'&' || bytes[j].is_ascii_whitespace() {
                    break;
                }
            }
            if let Some(end) = semi {
                let ent = &input[i + 1..end];
                let decoded = match ent {
                    "quot" => Some('"'),
                    "amp" => Some('&'),
                    "apos" => Some('\''),
                    "lt" => Some('<'),
                    "gt" => Some('>'),
                    "nbsp" => Some(' '),
                    _ if ent.starts_with('#') => {
                        let num = &ent[1..];
                        let code = if let Some(hex) = num.strip_prefix('x').or_else(|| num.strip_prefix('X')) {
                            u32::from_str_radix(hex, 16).ok()
                        } else {
                            num.parse::<u32>().ok()
                        };
                        code.and_then(|c| if c == 0 { None } else { char::from_u32(c) })
                    }
                    _ => None,
                };
                if let Some(ch) = decoded {
                    out.push(ch);
                    i = end + 1;
                    continue;
                }
            }
            out.push('&');
            i += 1;
        } else {
            let start = i;
            i += 1;
            while i < bytes.len() && bytes[i] != b'&' {
                i += 1;
            }
            out.push_str(&input[start..i]);
        }
    }
    out
}

/// Folds common Latin diacritics into ASCII lowercase for tolerant artist/title matching.
pub(crate) fn fold_diacritics_lower(raw: &str) -> String {
    if raw.is_ascii() {
        let buf: Vec<u8> = raw
            .bytes()
            .map(|b| if b == b'`' { b'\'' } else { b.to_ascii_lowercase() })
            .collect();
        return String::from_utf8(buf).unwrap_or_default();
    }
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if ch.is_ascii() {
            out.push(if ch == '`' { '\'' } else { ch.to_ascii_lowercase() });
            continue;
        }
        match ch {
            'À'..='Å' | 'à'..='å' | 'Ā' | 'ā' | 'Ă' | 'ă' | 'Ą' | 'ą' => out.push('a'),
            'Æ' | 'æ' => out.push_str("ae"),
            'Ç' | 'ç' | 'Ć' | 'ć' | 'Č' | 'č' => out.push('c'),
            'Ď' | 'ď' | 'Đ' | 'đ' => out.push('d'),
            'È'..='Ë' | 'è'..='ë' | 'Ē' | 'ē' | 'Ě' | 'ě' | 'Ę' | 'ę' => out.push('e'),
            'Ğ' | 'ğ' => out.push('g'),
            'Ì'..='Ï' | 'ì'..='ï' | 'Ī' | 'ī' | 'İ' | 'ı' => out.push('i'),
            'Ł' | 'ł' => out.push('l'),
            'Ñ' | 'ñ' | 'Ń' | 'ń' | 'Ň' | 'ň' => out.push('n'),
            'Ò'..='Ö' | 'Ø' | 'ò'..='ö' | 'ø' | 'Ō' | 'ō' => out.push('o'),
            'Œ' | 'œ' => out.push_str("oe"),
            'Ŕ' | 'ŕ' | 'Ř' | 'ř' => out.push('r'),
            'Ś' | 'ś' | 'Š' | 'š' | 'Ş' | 'ş' => out.push('s'),
            'ß' => out.push_str("ss"),
            'Ť' | 'ť' | 'Ţ' | 'ţ' => out.push('t'),
            'Ù'..='Ü' | 'ù'..='ü' | 'Ū' | 'ū' | 'Ů' | 'ů' => out.push('u'),
            'Ý' | 'ý' | 'Ÿ' | 'ÿ' => out.push('y'),
            'Ź' | 'ź' | 'Ż' | 'ż' | 'Ž' | 'ž' => out.push('z'),
            '’' | '‘' => out.push('\''),
            '–' | '—' => out.push('-'),
            other => {
                for lc in other.to_lowercase() {
                    out.push(lc);
                }
            }
        }
    }
    out
}

#[inline]
pub(crate) fn ascii_lower_with<R>(s: &str, f: impl FnOnce(&str) -> R) -> R {
    let bytes = s.as_bytes();
    if bytes.len() <= 256 {
        let mut buf = [0u8; 256];
        for (dst, &src) in buf[..bytes.len()].iter_mut().zip(bytes) {
            *dst = src.to_ascii_lowercase();
        }
        // ASCII lowercasing preserves UTF-8 validity and byte offsets.
        let low = std::str::from_utf8(&buf[..bytes.len()]).unwrap_or(s);
        f(low)
    } else {
        let low = s.to_ascii_lowercase();
        f(&low)
    }
}

fn collapse_ws(s: &str) -> String {
    if !s.contains("  ") && !s.bytes().any(|b| matches!(b, b'\t' | b'\r' | b'\n')) {
        return s.to_string();
    }
    let mut out = String::with_capacity(s.len());
    for word in s.split_whitespace() {
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(word);
    }
    out
}

pub(crate) fn clean_title(raw: &str) -> String {
    let trimmed = raw.trim();
    if !trimmed.as_bytes().iter().any(|&b| matches!(b, b'(' | b'[' | b'-')) {
        return collapse_ws(trimmed.trim_end_matches(&['-', '–', '—'][..]).trim());
    }
    let end = ascii_lower_with(trimmed, |low| {
        let mut end = trimmed.len();
        for marker in CLEAN_MARKERS {
            if let Some(idx) = low[..end].find(marker) {
                if *marker == " - 20" || *marker == " - 19" {
                    let tail = &low[idx..end];
                    if !tail.contains("remaster") && !tail.contains("version") && !tail.contains("mix") {
                        continue;
                    }
                }
                if idx > 0 {
                    end = idx;
                }
            }
        }
        end
    });
    collapse_ws(trimmed[..end].trim().trim_end_matches(&['-', '–', '—'][..]).trim())
}

fn find_word_boundary(hay: &str, pat: &str) -> Option<usize> {
    let bytes = hay.as_bytes();
    let mut offset = 0;
    while let Some(rel) = hay[offset..].find(pat) {
        let pos = offset + rel;
        let end = pos + pat.len();
        let left_ok = pos == 0 || !bytes[pos - 1].is_ascii_alphanumeric();
        let right_ok = end == bytes.len() || !bytes[end].is_ascii_alphanumeric();
        if left_ok && right_ok {
            return Some(pos);
        }
        offset = pos + 1;
    }
    None
}

/// Strips trailing remix / live / acoustic / edit qualifiers to recover core song title.
pub(crate) fn base_title_without_version(raw: &str) -> String {
    let cleaned = clean_title(raw);
    ascii_lower_with(&cleaned, |low| {
        for pat in [
            "remix", "mix", "edit", "version", "live", "acoustic", "unplugged", "stripped", "sped up", "slowed",
        ] {
            if let Some(pos) = find_word_boundary(low, pat) {
                let prefix = &cleaned[..pos];
                let cut = prefix
                    .rfind('(')
                    .or_else(|| prefix.rfind('['))
                    .or_else(|| prefix.rfind(" - "))
                    .or_else(|| prefix.rfind(" – "));
                if let Some(idx) = cut {
                    if idx > 0 {
                        let cand = cleaned[..idx].trim().trim_end_matches(&['-', '–', '—'][..]).trim();
                        if cand.chars().count() >= 2 {
                            return cand.to_string();
                        }
                    }
                }
            }
        }
        cleaned.clone()
    })
}

/// RFC 3986 path-segment percent encoder (encodes spaces as `%20`, never `+`).
pub(crate) fn percent_encode_path_segment(input: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(input.len() + 12);
    for b in input.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push('%');
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 0x0f) as usize] as char);
        }
    }
    out
}

pub(crate) fn strip_artist_channel_suffix(artist: &str) -> String {
    let trimmed = artist.trim();
    ascii_lower_with(trimmed, |low| {
        for suffix in [" - topic", " – topic", " — topic", " - official"] {
            if low.ends_with(suffix) && trimmed.len() > suffix.len() {
                return trimmed[..trimmed.len() - suffix.len()].trim().to_string();
            }
        }
        trimmed.to_string()
    })
}

pub(crate) fn primary_artist_name(artist: &str) -> String {
    let base = strip_artist_channel_suffix(artist);
    let end = ascii_lower_with(&base, |low| {
        let mut end = base.len();
        for sep in [",", " & ", " feat.", " ft.", " feat ", " ft ", " x ", " / "] {
            if let Some(idx) = low[..end].find(sep) {
                if idx > 0 {
                    end = idx;
                }
            }
        }
        end
    });
    strip_artist_channel_suffix(&base[..end])
}

pub(crate) fn unix_secs_to_iso8601(secs: i64) -> String {
    let days = secs.div_euclid(86_400);
    let sod = secs.rem_euclid(86_400);
    let (hour, minute, second) = (sod / 3600, (sod % 3600) / 60, sod % 60);
    let z = days.saturating_add(719_468);
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if month <= 2 { y + 1 } else { y };
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
}

pub(crate) fn xml_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            c if c.is_control() => {}
            c => out.push(c),
        }
    }
    out
}
