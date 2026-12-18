const CLEAN_MARKERS: &[&str] = &[
    "(official", "[official", "(lyrics", "[lyrics", "(lyric", "[lyric", "(audio", "[audio",
    "(music video", "[music video", "(visualizer", "[visualizer", "(explicit", "[explicit",
    "(clean", "[clean", "(remaster", "[remaster", " - remaster", " – remaster", " — remaster",
    " - 20", " – 20", " — 20", " - 19", " – 19", " — 19",
    "(radio edit", "[radio edit", " - radio edit", " – radio edit", " — radio edit",
    "(single version", " - single version", " – single version", " — single version",
    "(album version", " - album version", " – album version", " — album version",
    "(deluxe", "[deluxe", "(bonus", "[bonus",
    "(mv", "[mv", "(m/v", "[m/v", "(color coded", "[color coded",
    "(han/rom", "[han/rom", "(eng sub", "[eng sub",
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
    if !trimmed.chars().any(|c| matches!(c, '(' | '[' | '-' | '–' | '—')) {
        return collapse_ws(trimmed.trim_end_matches(&['-', '–', '—'][..]).trim());
    }
    let end = ascii_lower_with(trimmed, |low| {
        let mut end = trimmed.len();
        for marker in CLEAN_MARKERS {
            if let Some(idx) = low[..end].find(marker) {
                if matches!(*marker, " - 20" | " – 20" | " — 20" | " - 19" | " – 19" | " — 19") {
                    let tail = &low[idx..];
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

pub(crate) fn find_word_boundary(hay: &str, pat: &str) -> Option<usize> {
    if pat.is_empty() || hay.len() < pat.len() {
        return None;
    }
    let mut offset = 0;
    while offset < hay.len() {
        let Some(rel) = hay[offset..].find(pat) else {
            break;
        };
        let pos = offset + rel;
        let end = pos + pat.len();
        let left_ok = pos == 0 || hay[..pos].chars().next_back().map_or(true, |c| !c.is_alphanumeric());
        let right_ok = end == hay.len() || hay[end..].chars().next().map_or(true, |c| !c.is_alphanumeric());
        if left_ok && right_ok {
            return Some(pos);
        }
        let step = hay[pos..].chars().next().map_or(1, char::len_utf8);
        offset = pos + step;
    }
    None
}

/// Checks whether `phrase` appears as a whole word/phrase sequence inside `hay`
/// (both strings should already be folded/normalized lowercase).
#[inline]
pub(crate) fn contains_whole_phrase(hay: &str, phrase: &str) -> bool {
    let p = phrase.trim();
    if p.is_empty() || hay.is_empty() {
        return false;
    }
    find_word_boundary(hay, p).is_some()
}

/// Bitmask of track-edition / variant qualities used to prevent cross-variant mismatches
/// (e.g. instrumental / off-vocal / piano cover / slowed / live / language edition
/// colliding with an official studio vocal track).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) struct VariantFlags(pub u32);

impl VariantFlags {
    pub const INSTRUMENTAL: u32 = 1 << 0;
    pub const COVER: u32 = 1 << 1;
    pub const TEMPO: u32 = 1 << 2;
    pub const LIVE: u32 = 1 << 3;
    pub const ACOUSTIC: u32 = 1 << 4;
    pub const REMIX: u32 = 1 << 5;
    pub const LANG_JP: u32 = 1 << 6;
    pub const LANG_EN: u32 = 1 << 7;
    pub const LANG_KR: u32 = 1 << 8;
    pub const LANG_ZH: u32 = 1 << 9;
    pub const LANG_ES: u32 = 1 << 10;

    #[inline]
    pub const fn has(self, mask: u32) -> bool {
        (self.0 & mask) != 0
    }

    #[inline]
    pub const fn extra_over(self, target: Self) -> Self {
        Self(self.0 & !target.0)
    }

    #[inline]
    pub const fn union(self, other: Self) -> Self {
        Self(self.0 | other.0)
    }
}

pub(crate) fn detect_variant_flags(raw: &str) -> VariantFlags {
    let low = fold_diacritics_lower(raw);
    let mut norm = String::with_capacity(low.len());
    let mut need_sp = false;
    for ch in low.chars() {
        if ch.is_alphanumeric() {
            if need_sp && !norm.is_empty() {
                norm.push(' ');
            }
            norm.push(ch);
            need_sp = false;
        } else if !norm.is_empty() {
            need_sp = true;
        }
    }
    detect_variant_flags_with_norm(&norm, &low)
}

pub(crate) fn detect_variant_flags_with_norm(norm: &str, raw_low: &str) -> VariantFlags {
    let mut bits = 0u32;
    let has_word = |w: &str| norm.split(' ').any(|t| t == w);
    let has_phrase = |p: &str| find_word_boundary(norm, p).is_some();

    // Instrumental / karaoke / off-vocal / backing / solo-instrument arrangements
    if [
        "instrumental", "inst", "karaoke", "kalimba", "lullaby", "ringtone", "8bit", "orchestral",
        "acapella", "acappella", "минус", "инструментал", "반주", "인스트", "インスト", "カラオケ",
    ]
    .iter()
    .any(|w| has_word(w))
        || [
            "mr removed", "mr ver", "mr version", "off vocal", "off vocals", "no vocal",
            "no vocals", "without vocal", "without vocals", "backing track", "minus one",
            "minus track", "minus version", "melody karaoke", "a cappella", "inst ver",
            "music box", "8 bit", "type beat", "piano version", "piano ver", "piano cover",
            "piano instrumental", "piano arrangement", "piano karaoke", "piano tutorial",
            "guitar cover", "guitar version", "violin cover", "violin version", "cello cover",
            "flute cover", "synth cover", "orchestra version", "string quartet", "beat version",
            "instrumental version", "instrumental ver",
        ]
        .iter()
        .any(|p| has_phrase(p))
        || [
            "(mr)", "[mr]", " - mr", " – mr", "(inst)", "[inst]", "(inst.)", "[inst.]",
            " - inst", " – inst", "インスト", "カラオケ", "반주", "인스트", "минус", "инструментал",
        ]
        .iter()
        .any(|m| raw_low.contains(m))
        || raw_low.ends_with(" mr")
    {
        bits |= VariantFlags::INSTRUMENTAL;
    }

    // Cover / tribute / knockoff
    if ["cover", "tribute", "performs", "reimagined", "parody", "кавер", "커버", "カバー"]
        .iter()
        .any(|w| has_word(w))
        || ["originally performed by", "in the style of", "made famous by"]
            .iter()
            .any(|p| has_phrase(p))
        || ["커버", "カバー", "кавер"].iter().any(|m| raw_low.contains(m))
    {
        bits |= VariantFlags::COVER;
    }

    // Tempo / pitch / effect edits
    if ["slowed", "nightcore", "daycore", "reverb", "chipmunk", "lofi"]
        .iter()
        .any(|w| has_word(w))
        || ["sped up", "speed up", "8d audio", "bass boosted", "lo fi"]
            .iter()
            .any(|p| has_phrase(p))
    {
        bits |= VariantFlags::TEMPO;
    }

    // Live performances
    if ["live", "unplugged"].iter().any(|w| has_word(w))
        || ["live session", "live performance", "live concert", "tiny desk"]
            .iter()
            .any(|p| has_phrase(p))
    {
        bits |= VariantFlags::LIVE;
    }

    // Acoustic / stripped
    if ["acoustic", "stripped", "unplugged"].iter().any(|w| has_word(w)) {
        bits |= VariantFlags::ACOUSTIC;
    }

    // Remix / mashup
    if ["remix", "mashup", "bootleg", "megamix", "vip", "flip", "rework", "refix"]
        .iter()
        .any(|w| has_word(w))
        || ["dj remix", "club mix", "extended mix", "dub mix"]
            .iter()
            .any(|p| has_phrase(p))
    {
        bits |= VariantFlags::REMIX;
    }

    // Language version markers (explicit edition tags only — avoids "Japanese Denim" etc.)
    if ["japanese ver", "japanese version", "jp ver", "jpn ver"]
        .iter()
        .any(|p| has_phrase(p))
        || raw_low.contains("(japanese)")
        || raw_low.contains("[japanese]")
    {
        bits |= VariantFlags::LANG_JP;
    }
    if ["english ver", "english version", "eng ver"]
        .iter()
        .any(|p| has_phrase(p))
        || raw_low.contains("(english)")
        || raw_low.contains("[english]")
    {
        bits |= VariantFlags::LANG_EN;
    }
    if ["korean ver", "korean version", "kor ver", "kr ver"]
        .iter()
        .any(|p| has_phrase(p))
        || raw_low.contains("(korean)")
        || raw_low.contains("[korean]")
    {
        bits |= VariantFlags::LANG_KR;
    }
    if ["chinese ver", "chinese version", "chn ver"]
        .iter()
        .any(|p| has_phrase(p))
        || raw_low.contains("(chinese)")
        || raw_low.contains("[chinese]")
    {
        bits |= VariantFlags::LANG_ZH;
    }
    if ["spanish ver", "spanish version", "esp ver"]
        .iter()
        .any(|p| has_phrase(p))
        || raw_low.contains("(spanish)")
        || raw_low.contains("[spanish]")
    {
        bits |= VariantFlags::LANG_ES;
    }

    VariantFlags(bits)
}

/// Detects title-only mashup separators (e.g. "misery. x It's me, It's Verity" or "Song A vs Song B")
/// without penalizing artist collaborations in the artist field.
pub(crate) fn detect_title_mashup_flag(raw_title: &str) -> bool {
    let low = fold_diacritics_lower(raw_title);
    [" x ", " vs ", " vs. ", " х ", " × "]
        .iter()
        .any(|sep| low.contains(sep))
}

pub(crate) fn is_placeholder_artist(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return true;
    }
    matches!(
        trimmed.to_ascii_lowercase().as_str(),
        "unknown artist"
            | "unknown"
            | "various artists"
            | "various"
            | "youtube"
            | "youtube music"
            | "soundcloud"
            | "audius"
            | "jiosaavn"
            | "internet archive"
            | "n/a"
            | "none"
            | "untitled"
    )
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
    let stripped = ascii_lower_with(trimmed, |low| {
        for suffix in [
            " - topic",
            " – topic",
            " — topic",
            " - official",
            " – official",
            " — official",
            " official channel",
            " official",
        ] {
            if low.ends_with(suffix) && trimmed.len() > suffix.len() {
                return trimmed[..trimmed.len() - suffix.len()].trim().to_string();
            }
        }
        trimmed.to_string()
    });
    if stripped.len() >= 7 && (stripped.ends_with("VEVO") || stripped.ends_with("Vevo")) {
        stripped[..stripped.len() - 4].trim().to_string()
    } else {
        stripped
    }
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
    let res = strip_artist_channel_suffix(&base[..end]);
    if is_placeholder_artist(&res) {
        String::new()
    } else {
        res
    }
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
