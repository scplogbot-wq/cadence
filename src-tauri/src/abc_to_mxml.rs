//! Pure-Rust ABC Notation -> MusicXML 4.0 Converter (for TheSession.org & local .abc scores).

use std::fmt::Write as _;

use crate::models::SheetMusicTrackInfo;

const DIVISIONS: u32 = 8; // 8 per quarter -> 32nd-note resolution

#[derive(Debug, Clone)]
pub struct ConvertedAbc {
    pub musicxml: String,
    pub key_signature: Option<String>,
    pub time_signature: String,
    pub tempo_bpm: u16,
    pub tracks: Vec<SheetMusicTrackInfo>,
}

fn xml_escape(s: &str) -> String {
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

fn parse_abc_key(raw: &str) -> (i8, bool, String) {
    let clean = raw.trim();
    if clean.is_empty() {
        return (0, false, "C".into());
    }
    let mut chars = clean.chars();
    let Some(root_c) = chars.next() else { return (0, false, "C".into()) };
    let root = root_c.to_ascii_uppercase();
    let rest: String = chars.collect();
    let (acc, mode_raw) = if let Some(r) = rest.strip_prefix('#') {
        ("#", r.trim())
    } else if let Some(r) = rest.strip_prefix('b') {
        ("b", r.trim())
    } else {
        ("", rest.trim())
    };
    let tonic = format!("{root}{acc}");
    let ml = mode_raw.to_ascii_lowercase();
    let (mode_offset, minor) = if ml.starts_with("min") || ml == "m" || ml.starts_with("aeo") {
        (-3i8, true)
    } else if ml.starts_with("dor") {
        (-2, true)
    } else if ml.starts_with("mix") {
        (-1, false)
    } else if ml.starts_with("lyd") {
        (1, false)
    } else if ml.starts_with("phr") {
        (-4, true)
    } else {
        (0, false)
    };
    let base_fifths = match tonic.as_str() {
        "Cb" => -7, "Gb" => -6, "Db" => -5, "Ab" => -4, "Eb" => -3, "Bb" => -2, "F" => -1,
        "C" => 0, "G" => 1, "D" => 2, "A" => 3, "E" => 4, "B" => 5, "F#" => 6, "C#" => 7,
        _ => 0,
    };
    let fifths = (base_fifths + mode_offset).clamp(-7, 7);
    let label = if minor { format!("{tonic}m") } else { tonic };
    (fifths, minor, label)
}

fn key_default_alter(step: char, fifths: i8) -> i8 {
    const SHARPS: [char; 7] = ['F', 'C', 'G', 'D', 'A', 'E', 'B'];
    const FLATS: [char; 7] = ['B', 'E', 'A', 'D', 'G', 'C', 'F'];
    if fifths > 0 {
        if SHARPS[..(fifths as usize).min(7)].contains(&step) { 1 } else { 0 }
    } else if fifths < 0 {
        if FLATS[..((-fifths) as usize).min(7)].contains(&step) { -1 } else { 0 }
    } else {
        0
    }
}

fn dur_to_type(units: u32) -> (&'static str, bool) {
    match units {
        0..=1 => ("32nd", false),
        2 => ("16th", false),
        3 => ("16th", true),
        4..=5 => ("eighth", false),
        6..=7 => ("eighth", true),
        8..=11 => ("quarter", false),
        12..=15 => ("quarter", true),
        16..=23 => ("half", false),
        24..=31 => ("half", true),
        _ => ("whole", false),
    }
}

#[derive(Clone)]
struct AbcNote {
    step: Option<char>,
    alter: i8,
    octave: i8,
    units: u32,
    chord_cont: bool,
    tie_start: bool,
}

pub fn abc_to_musicxml(abc: &str, fallback_title: &str, fallback_artist: &str) -> Result<ConvertedAbc, String> {
    let mut title = fallback_title.trim().to_string();
    let mut composer = fallback_artist.trim().to_string();
    let mut beats: u8 = 4;
    let mut beat_type: u8 = 4;
    let mut default_len_num: u32 = 1;
    let mut default_len_den: u32 = 8;
    let mut fifths: i8 = 0;
    let mut is_minor = false;
    let mut key_label = "C".to_string();
    let mut tempo_bpm: u16 = 120;
    let mut body_lines: Vec<String> = Vec::new();
    let mut in_body = false;

    for raw_line in abc.lines() {
        let line = raw_line.split('%').next().unwrap_or("").trim();
        if line.is_empty() {
            continue;
        }
        if !in_body && line.len() >= 2 && line.as_bytes()[1] == b':' {
            let tag = line.as_bytes()[0] as char;
            let val = line[2..].trim();
            match tag {
                'T' if !val.is_empty() && title.is_empty() => title = val.to_string(),
                'C' if !val.is_empty() && composer.is_empty() => composer = val.to_string(),
                'M' => {
                    if val == "C" { beats = 4; beat_type = 4; }
                    else if val == "C|" { beats = 2; beat_type = 2; }
                    else if let Some((a, b)) = val.split_once('/') {
                        beats = a.trim().parse::<u8>().unwrap_or(4).clamp(1, 16);
                        beat_type = b.trim().parse::<u8>().unwrap_or(4).clamp(1, 16);
                    }
                }
                'L' => {
                    if let Some((a, b)) = val.split_once('/') {
                        default_len_num = a.trim().parse::<u32>().unwrap_or(1).clamp(1, 8);
                        default_len_den = b.trim().parse::<u32>().unwrap_or(8).clamp(1, 32);
                    }
                }
                'Q' => {
                    if let Some(bpm_str) = val.rsplit('=').next() {
                        if let Ok(b) = bpm_str.trim().parse::<u16>() {
                            tempo_bpm = b.clamp(40, 260);
                        }
                    }
                }
                'K' => {
                    let (f, m, lbl) = parse_abc_key(val);
                    fifths = f;
                    is_minor = m;
                    key_label = lbl;
                    in_body = true;
                }
                _ => {}
            }
        } else {
            in_body = true;
            body_lines.push(line.to_string());
        }
    }

    let body = body_lines.join(" ");
    if body.trim().is_empty() {
        return Err("ABC tune contains no musical notes.".into());
    }

    let base_units = ((DIVISIONS * 4 * default_len_num) / default_len_den.max(1)).max(1);
    let mut measures: Vec<Vec<AbcNote>> = vec![Vec::new()];
    let bytes = body.as_bytes();
    let mut i = 0usize;
    let mut in_chord = false;
    let mut chord_first = true;

    while i < bytes.len() && measures.len() <= 200 {
        let ch = bytes[i] as char;
        match ch {
            ' ' | '\t' | '\r' | '\n' => { i += 1; }
            '"' => {
                // Skip inline chord symbol or annotation
                i += 1;
                while i < bytes.len() && bytes[i] != b'"' { i += 1; }
                if i < bytes.len() { i += 1; }
            }
            '!' | '+' => {
                let delim = bytes[i];
                i += 1;
                while i < bytes.len() && bytes[i] != delim { i += 1; }
                if i < bytes.len() { i += 1; }
            }
            '|' | ':' => {
                while i < bytes.len() && matches!(bytes[i], b'|' | b':' | b']' | b'[' | b'1' | b'2') {
                    i += 1;
                }
                if !measures.last().map(|m| m.is_empty()).unwrap_or(true) {
                    measures.push(Vec::new());
                }
            }
            '[' => {
                if i + 2 < bytes.len() && bytes[i + 2] == b':' {
                    // Inline field like [K:G] or [M:6/8]
                    while i < bytes.len() && bytes[i] != b']' { i += 1; }
                    if i < bytes.len() { i += 1; }
                } else {
                    in_chord = true;
                    chord_first = true;
                    i += 1;
                }
            }
            ']' => {
                in_chord = false;
                i += 1;
            }
            '^' | '_' | '=' | 'A'..='G' | 'a'..='g' | 'z' | 'Z' | 'x' => {
                let mut explicit_acc: Option<i8> = None;
                while i < bytes.len() && matches!(bytes[i], b'^' | b'_' | b'=') {
                    explicit_acc = Some(match bytes[i] {
                        b'^' => explicit_acc.unwrap_or(0) + 1,
                        b'_' => explicit_acc.unwrap_or(0) - 1,
                        _ => 0,
                    });
                    i += 1;
                }
                if i >= bytes.len() { break; }
                let nc = bytes[i] as char;
                if !matches!(nc, 'A'..='G' | 'a'..='g' | 'z' | 'Z' | 'x') {
                    continue;
                }
                i += 1;
                let is_rest = matches!(nc, 'z' | 'Z' | 'x');
                let step = if is_rest { None } else { Some(nc.to_ascii_uppercase()) };
                let mut octave: i8 = if nc.is_ascii_lowercase() { 5 } else { 4 };
                while i < bytes.len() && matches!(bytes[i], b'\'' | b',') {
                    if bytes[i] == b'\'' { octave = (octave + 1).min(7); }
                    else { octave = (octave - 1).max(2); }
                    i += 1;
                }
                // Parse optional multiplier / divider (e.g. 2, /2, /, 3/2)
                let mut mult = 1u32;
                let mut div = 1u32;
                let mut num_buf = 0u32;
                let mut has_num = false;
                while i < bytes.len() && bytes[i].is_ascii_digit() {
                    num_buf = num_buf.saturating_mul(10).saturating_add((bytes[i] - b'0') as u32);
                    has_num = true;
                    i += 1;
                }
                if has_num && num_buf > 0 { mult = num_buf.min(16); }
                while i < bytes.len() && bytes[i] == b'/' {
                    i += 1;
                    let mut d_buf = 0u32;
                    let mut has_d = false;
                    while i < bytes.len() && bytes[i].is_ascii_digit() {
                        d_buf = d_buf.saturating_mul(10).saturating_add((bytes[i] - b'0') as u32);
                        has_d = true;
                        i += 1;
                    }
                    div = div.saturating_mul(if has_d && d_buf > 0 { d_buf.min(16) } else { 2 });
                }
                let mut tie_start = false;
                if i < bytes.len() && bytes[i] == b'-' {
                    tie_start = true;
                    i += 1;
                }
                let units = ((base_units * mult) / div.max(1)).clamp(1, 32);
                let alter = if let Some(s) = step {
                    explicit_acc.unwrap_or_else(|| key_default_alter(s, fifths)).clamp(-2, 2)
                } else {
                    0
                };
                if let Some(m) = measures.last_mut() {
                    m.push(AbcNote {
                        step,
                        alter,
                        octave,
                        units,
                        chord_cont: in_chord && !chord_first,
                        tie_start,
                    });
                }
                if in_chord { chord_first = false; }
            }
            _ => { i += 1; }
        }
    }

    measures.retain(|m| !m.is_empty());
    if measures.is_empty() {
        return Err("No playable notes parsed from ABC notation.".into());
    }

    let mut xml = String::with_capacity(16 * 1024);
    xml.push_str(r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 4.0 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">
<score-partwise version="4.0">
  <work><work-title>"#);
    xml.push_str(&xml_escape(&title));
    xml.push_str("</work-title></work>\n  <identification><creator type=\"composer\">");
    xml.push_str(&xml_escape(&composer));
    xml.push_str("</creator></identification>\n  <part-list><score-part id=\"P1\"><part-name>Melody</part-name></score-part></part-list>\n  <part id=\"P1\">\n");

    let mut prev_tie = false;
    for (m_idx, m) in measures.iter().enumerate() {
        let _ = writeln!(xml, "    <measure number=\"{}\">", m_idx + 1);
        if m_idx == 0 {
            let _ = writeln!(
                xml,
                "      <attributes><divisions>{DIVISIONS}</divisions><key><fifths>{fifths}</fifths><mode>{}</mode></key><time><beats>{beats}</beats><beat-type>{beat_type}</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes>",
                if is_minor { "minor" } else { "major" }
            );
            let _ = writeln!(
                xml,
                "      <direction placement=\"above\"><direction-type><metronome><beat-unit>quarter</beat-unit><per-minute>{tempo_bpm}</per-minute></metronome></direction-type><sound tempo=\"{tempo_bpm}\"/></direction>"
            );
        }
        for n in m {
            let (typ, dot) = dur_to_type(n.units);
            xml.push_str("      <note>");
            if n.chord_cont { xml.push_str("<chord/>"); }
            if let Some(step) = n.step {
                let _ = write!(xml, "<pitch><step>{step}</step>");
                if n.alter != 0 {
                    let _ = write!(xml, "<alter>{}</alter>", n.alter);
                }
                let _ = write!(xml, "<octave>{}</octave></pitch>", n.octave);
            } else {
                xml.push_str("<rest/>");
            }
            let _ = write!(xml, "<duration>{}</duration><voice>1</voice><type>{typ}</type>", n.units);
            if dot { xml.push_str("<dot/>"); }
            if prev_tie || n.tie_start {
                if prev_tie { xml.push_str("<tie type=\"stop\"/>"); }
                if n.tie_start { xml.push_str("<tie type=\"start\"/>"); }
                xml.push_str("<notations>");
                if prev_tie { xml.push_str("<tied type=\"stop\"/>"); }
                if n.tie_start { xml.push_str("<tied type=\"start\"/>"); }
                xml.push_str("</notations>");
            }
            prev_tie = n.tie_start;
            xml.push_str("</note>\n");
        }
        xml.push_str("    </measure>\n");
    }
    xml.push_str("  </part>\n</score-partwise>\n");

    Ok(ConvertedAbc {
        musicxml: xml,
        key_signature: Some(key_label),
        time_signature: format!("{beats}/{beat_type}"),
        tempo_bpm,
        tracks: vec![SheetMusicTrackInfo {
            index: 0,
            name: "Melody".into(),
            instrument: "Melody".into(),
            is_grand_staff: false,
            has_tab: false,
        }],
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_irish_reel_abc_into_valid_musicxml() {
        let abc = "X:1\nT:Cooley's\nM:4/4\nL:1/8\nK:Edor\n|:D2|EBBA B2 EB|B2 AB dBAG|";
        let res = abc_to_musicxml(abc, "Cooley's", "Traditional").expect("abc convert");
        assert_eq!(res.time_signature, "4/4");
        assert_eq!(res.key_signature.as_deref(), Some("Em"));
        assert!(res.musicxml.contains("<fifths>2</fifths>")); // E dorian = 2 sharps
        assert!(res.musicxml.contains("<step>E</step>"));
        assert!(res.musicxml.contains("<measure number=\"2\">"));
    }
}
