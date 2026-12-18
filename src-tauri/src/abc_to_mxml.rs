//! Pure-Rust ABC Notation -> MusicXML 4.0 Converter (for TheSession.org & local .abc scores).

use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;

use crate::models::SheetMusicTrackInfo;
use crate::text_util::xml_escape;

const DIVISIONS: u32 = 8; // 8 per quarter -> 32nd-note resolution

#[derive(Debug, Clone)]
pub struct ConvertedAbc {
    pub musicxml: String,
    pub key_signature: Option<String>,
    pub time_signature: String,
    pub tempo_bpm: u16,
    pub tracks: Vec<SheetMusicTrackInfo>,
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
    explicit_accidental: Option<i8>,
    octave: i8,
    units: u32,
    chord_cont: bool,
    tie_start: bool,
}

#[derive(Clone, Default)]
struct AbcMeasure {
    notes: Vec<AbcNote>,
    key_change: Option<(i8, bool)>,
    meter_change: Option<(u8, u8)>,
}

fn accidental_xml_name(alter: i8) -> &'static str {
    match alter {
        -2 => "flat-flat",
        -1 => "flat",
        0 => "natural",
        1 => "sharp",
        _ => "double-sharp",
    }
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
        let is_info_field = line.len() >= 2
            && line.as_bytes()[1] == b':'
            && line.as_bytes()[0].is_ascii_alphabetic();
        if !in_body && is_info_field {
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
        } else if in_body && is_info_field {
            let tag = line.as_bytes()[0] as char;
            let val = line[2..].trim();
            // Convert body-level K:/M:/L: into inline directives; ignore W:/w:/P:/V:/etc. lyrics & metadata lines.
            if matches!(tag, 'K' | 'M' | 'L') {
                body_lines.push(format!("[{tag}:{val}]"));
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

    let mut base_units = ((DIVISIONS * 4 * default_len_num) / default_len_den.max(1)).max(1);
    let mut cur_fifths = fifths;
    let mut measures: Vec<AbcMeasure> = vec![AbcMeasure::default()];
    let mut measure_accs: HashMap<(char, i8), i8> = HashMap::new();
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
                let mut scan = i + 1;
                let max_scan = (i + 25).min(bytes.len());
                let mut closed = None;
                while scan < max_scan {
                    let b = bytes[scan];
                    if b == delim {
                        closed = Some(scan + 1);
                        break;
                    }
                    if matches!(b, b' ' | b'\t' | b'\r' | b'\n' | b'|') {
                        break;
                    }
                    scan += 1;
                }
                i = closed.unwrap_or(i + 1);
            }
            '|' | ':' => {
                while i < bytes.len() && matches!(bytes[i], b'|' | b':' | b']' | b'[' | b'1' | b'2') {
                    i += 1;
                }
                measure_accs.clear();
                if !measures.last().map(|m| m.notes.is_empty()).unwrap_or(true) {
                    measures.push(AbcMeasure::default());
                }
            }
            '[' => {
                if i + 2 < bytes.len() && bytes[i + 2] == b':' {
                    // Apply inline field like [K:G], [M:6/8], [L:1/16]
                    let field_start = i + 1;
                    while i < bytes.len() && bytes[i] != b']' { i += 1; }
                    let field_end = i;
                    if i < bytes.len() { i += 1; }
                    if field_end > field_start + 1 {
                        let tag = bytes[field_start] as char;
                        let val = body[field_start + 2..field_end].trim();
                        match tag {
                            'K' => {
                                let (f, m, _) = parse_abc_key(val);
                                cur_fifths = f;
                                measure_accs.clear();
                                if let Some(cur_m) = measures.last_mut() {
                                    cur_m.key_change = Some((f, m));
                                }
                            }
                            'M' => {
                                let parsed = if val == "C" {
                                    Some((4u8, 4u8))
                                } else if val == "C|" {
                                    Some((2u8, 2u8))
                                } else if let Some((a, b)) = val.split_once('/') {
                                    Some((
                                        a.trim().parse::<u8>().unwrap_or(4).clamp(1, 16),
                                        b.trim().parse::<u8>().unwrap_or(4).clamp(1, 16),
                                    ))
                                } else {
                                    None
                                };
                                if let (Some(meter), Some(cur_m)) = (parsed, measures.last_mut()) {
                                    cur_m.meter_change = Some(meter);
                                }
                            }
                            'L' => {
                                if let Some((a, b)) = val.split_once('/') {
                                    let num = a.trim().parse::<u32>().unwrap_or(1).clamp(1, 8);
                                    let den = b.trim().parse::<u32>().unwrap_or(8).clamp(1, 32);
                                    base_units = ((DIVISIONS * 4 * num) / den.max(1)).max(1);
                                }
                            }
                            _ => {}
                        }
                    }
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
                        b'^' => explicit_acc.unwrap_or(0).saturating_add(1).clamp(-2, 2),
                        b'_' => explicit_acc.unwrap_or(0).saturating_sub(1).clamp(-2, 2),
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
                let (alter, explicit_accidental) = if let Some(s) = step {
                    if let Some(acc) = explicit_acc {
                        let clamped = acc.clamp(-2, 2);
                        measure_accs.insert((s, octave), clamped);
                        (clamped, Some(clamped))
                    } else if let Some(&persisted) = measure_accs.get(&(s, octave)) {
                        (persisted, None)
                    } else {
                        (key_default_alter(s, cur_fifths).clamp(-2, 2), None)
                    }
                } else {
                    (0, None)
                };
                if let Some(m) = measures.last_mut() {
                    m.notes.push(AbcNote {
                        step,
                        alter,
                        explicit_accidental,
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

    measures.retain(|m| !m.notes.is_empty());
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

    let mut active_ties: HashSet<(char, i8, i8)> = HashSet::new();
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
        } else if m.key_change.is_some() || m.meter_change.is_some() {
            xml.push_str("      <attributes>");
            if let Some((kf, km)) = m.key_change {
                let _ = write!(xml, "<key><fifths>{kf}</fifths><mode>{}</mode></key>", if km { "minor" } else { "major" });
            }
            if let Some((mb, mbt)) = m.meter_change {
                let _ = write!(xml, "<time><beats>{mb}</beats><beat-type>{mbt}</beat-type></time>");
            }
            xml.push_str("</attributes>\n");
        }
        for n in &m.notes {
            let (typ, dot) = dur_to_type(n.units);
            let pitch_key = n.step.map(|s| (s, n.alter, n.octave));
            let tie_stop = pitch_key.map(|k| active_ties.remove(&k)).unwrap_or(false);
            if n.tie_start {
                if let Some(k) = pitch_key {
                    active_ties.insert(k);
                }
            }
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
            let _ = write!(xml, "<duration>{}</duration>", n.units);
            if tie_stop { xml.push_str("<tie type=\"stop\"/>"); }
            if n.tie_start { xml.push_str("<tie type=\"start\"/>"); }
            let _ = write!(xml, "<voice>1</voice><type>{typ}</type>");
            if dot { xml.push_str("<dot/>"); }
            if let Some(acc) = n.explicit_accidental {
                let _ = write!(xml, "<accidental>{}</accidental>", accidental_xml_name(acc));
            }
            if tie_stop || n.tie_start {
                xml.push_str("<notations>");
                if tie_stop { xml.push_str("<tied type=\"stop\"/>"); }
                if n.tie_start { xml.push_str("<tied type=\"start\"/>"); }
                xml.push_str("</notations>");
            }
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

    #[test]
    fn phase5_body_headers_unclosed_bang_and_accidental_saturation() {
        let abc = "X:1\nT:Lyric Test\nM:4/4\nL:1/4\nK:C\nC D E F!|\nw: Come all ye faithful\nW: Extra lyric line with A B C D\nK:G\nG A B c|\n";
        let res = abc_to_musicxml(abc, "Lyric Test", "Anon").expect("abc body headers & bang");
        // Must NOT turn "w: Come all ye faithful" or "W: ..." into extra measures/notes, and must NOT truncate after single '!'
        assert!(res.musicxml.contains("<fifths>1</fifths>"), "body-level K:G must emit key change");
        assert!(res.musicxml.contains("<step>G</step>"), "notes after single '!' line break must survive");
        // 150 carets must saturate instead of panicking on i8 overflow
        let extreme = format!("X:1\nT:Acc\nK:C\n{}C|", "^".repeat(150));
        let acc_res = abc_to_musicxml(&extreme, "Acc", "Anon").expect("saturated accidental");
        assert!(acc_res.musicxml.contains("<alter>2</alter>"));
    }
}
