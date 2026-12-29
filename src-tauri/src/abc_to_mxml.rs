//! Pure-Rust ABC Notation -> MusicXML 4.0 Converter (TheSession.org & local .abc scores).

use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;

use crate::models::SheetMusicTrackInfo;
use crate::mxml::{begin_score, write_metronome, write_pitch};

const DIVISIONS: u32 = 8;

#[derive(Debug, Clone)]
pub struct ConvertedAbc {
    pub musicxml: String,
    pub key_signature: Option<String>,
    pub time_signature: String,
    pub tempo_bpm: u16,
    pub tracks: Vec<SheetMusicTrackInfo>,
}

fn parse_abc_key(raw: &str) -> (i8, bool, String) {
    let mut chars = raw.trim().chars();
    let Some(root_c) = chars.next() else { return (0, false, "C".into()) };
    let rest: String = chars.collect();
    let (acc, mode_raw) = rest.strip_prefix('#').map(|r| ("#", r.trim()))
        .or_else(|| rest.strip_prefix('b').map(|r| ("b", r.trim())))
        .unwrap_or(("", rest.trim()));
    let tonic = format!("{}{acc}", root_c.to_ascii_uppercase());
    let ml = mode_raw.to_ascii_lowercase();
    let (off, minor) = if ml.starts_with("min") || ml == "m" || ml.starts_with("aeo") { (-3i8, true) }
        else if ml.starts_with("dor") { (-2, true) } else if ml.starts_with("mix") { (-1, false) }
        else if ml.starts_with("lyd") { (1, false) } else if ml.starts_with("phr") { (-4, true) }
        else { (0, false) };
    let base = match tonic.as_str() {
        "Cb"=>-7,"Gb"=>-6,"Db"=>-5,"Ab"=>-4,"Eb"=>-3,"Bb"=>-2,"F"=>-1,"C"=>0,"G"=>1,"D"=>2,"A"=>3,"E"=>4,"B"=>5,"F#"=>6,"C#"=>7,_=>0,
    };
    ((base + off).clamp(-7, 7), minor, if minor { format!("{tonic}m") } else { tonic })
}

fn parse_meter(val: &str) -> Option<(u8, u8)> {
    if val == "C" { Some((4, 4)) } else if val == "C|" { Some((2, 2)) }
    else { val.split_once('/').map(|(a, b)| (a.trim().parse().unwrap_or(4u8).clamp(1, 16), b.trim().parse().unwrap_or(4u8).clamp(1, 16))) }
}

fn key_default_alter(step: char, fifths: i8) -> i8 {
    const SHARPS: [char; 7] = ['F','C','G','D','A','E','B'];
    const FLATS: [char; 7] = ['B','E','A','D','G','C','F'];
    if fifths > 0 && SHARPS[..(fifths as usize).min(7)].contains(&step) { 1 }
    else if fifths < 0 && FLATS[..((-fifths) as usize).min(7)].contains(&step) { -1 } else { 0 }
}

fn dur_to_type(u: u32) -> (&'static str, bool) {
    match u {
        0..=1 => ("32nd",false), 2 => ("16th",false), 3 => ("16th",true), 4..=5 => ("eighth",false),
        6..=7 => ("eighth",true), 8..=11 => ("quarter",false), 12..=15 => ("quarter",true),
        16..=23 => ("half",false), 24..=31 => ("half",true), _ => ("whole",false),
    }
}

#[derive(Clone)] struct AbcNote { step: Option<char>, alter: i8, explicit_acc: Option<i8>, octave: i8, units: u32, chord: bool, tie: bool }
#[derive(Clone, Default)] struct AbcMeasure { notes: Vec<AbcNote>, key_change: Option<(i8, bool)>, meter_change: Option<(u8, u8)> }

pub fn abc_to_musicxml(abc: &str, fallback_title: &str, fallback_artist: &str) -> Result<ConvertedAbc, String> {
    let (mut title, mut composer) = (fallback_title.trim().to_string(), fallback_artist.trim().to_string());
    let (mut beats, mut beat_type, mut def_num, mut def_den) = (4u8, 4u8, 1u32, 8u32);
    let (mut fifths, mut is_minor, mut key_label, mut tempo_bpm) = (0i8, false, "C".to_string(), 120u16);
    let (mut body_lines, mut in_body) = (Vec::new(), false);

    for raw in abc.lines() {
        let line = raw.split('%').next().unwrap_or("").trim();
        if line.is_empty() { continue; }
        let is_field = line.len() >= 2 && line.as_bytes()[1] == b':' && line.as_bytes()[0].is_ascii_alphabetic();
        if !in_body && is_field {
            let (tag, val) = (line.as_bytes()[0] as char, line[2..].trim());
            match tag {
                'T' if !val.is_empty() && title.is_empty() => title = val.into(),
                'C' if !val.is_empty() && composer.is_empty() => composer = val.into(),
                'M' => if let Some((b, bt)) = parse_meter(val) { beats = b; beat_type = bt; },
                'L' => if let Some((a, b)) = val.split_once('/') { def_num = a.trim().parse().unwrap_or(1).clamp(1, 8); def_den = b.trim().parse().unwrap_or(8).clamp(1, 32); },
                'Q' => if let Some(Ok(b)) = val.rsplit('=').next().map(|s| s.trim().parse::<u16>()) { tempo_bpm = b.clamp(40, 260); },
                'K' => { let (f, m, l) = parse_abc_key(val); fifths = f; is_minor = m; key_label = l; in_body = true; }
                _ => {}
            }
        } else if in_body && is_field {
            let tag = line.as_bytes()[0] as char;
            if matches!(tag, 'K' | 'M' | 'L') { body_lines.push(format!("[{tag}:{}]", line[2..].trim())); }
        } else { in_body = true; body_lines.push(line.to_string()); }
    }
    let body = body_lines.join(" ");
    if body.trim().is_empty() { return Err("ABC tune contains no musical notes.".into()); }

    let (mut base_units, mut cur_fifths) = (((DIVISIONS * 4 * def_num) / def_den.max(1)).max(1), fifths);
    let mut measures = vec![AbcMeasure::default()];
    let mut measure_accs: HashMap<(char, i8), i8> = HashMap::new();
    let (bytes, mut i, mut in_chord, mut chord_first) = (body.as_bytes(), 0usize, false, true);

    while i < bytes.len() && measures.len() <= 200 {
        match bytes[i] as char {
            ' ' | '\t' | '\r' | '\n' => i += 1,
            '"' => { i += 1; while i < bytes.len() && bytes[i] != b'"' { i += 1; } if i < bytes.len() { i += 1; } }
            '!' | '+' => {
                let d = bytes[i];
                let mut scan = i + 1;
                let max_s = (i + 25).min(bytes.len());
                let mut closed = None;
                while scan < max_s {
                    if bytes[scan] == d { closed = Some(scan + 1); break; }
                    if matches!(bytes[scan], b' '|b'\t'|b'\r'|b'\n'|b'|') { break; }
                    scan += 1;
                }
                i = closed.unwrap_or(i + 1);
            }
            '|' | ':' => {
                while i < bytes.len() && matches!(bytes[i], b'|'|b':'|b']'|b'['|b'1'|b'2') { i += 1; }
                measure_accs.clear();
                if !measures.last().map(|m| m.notes.is_empty()).unwrap_or(true) { measures.push(AbcMeasure::default()); }
            }
            '[' if i + 2 < bytes.len() && bytes[i + 2] == b':' => {
                let start = i + 1;
                while i < bytes.len() && bytes[i] != b']' { i += 1; }
                let end = i; if i < bytes.len() { i += 1; }
                if end > start + 1 {
                    let (tag, val) = (bytes[start] as char, body[start + 2..end].trim());
                    match tag {
                        'K' => { let (f, m, _) = parse_abc_key(val); cur_fifths = f; measure_accs.clear(); if let Some(cm) = measures.last_mut() { cm.key_change = Some((f, m)); } }
                        'M' => if let (Some(mt), Some(cm)) = (parse_meter(val), measures.last_mut()) { cm.meter_change = Some(mt); },
                        'L' => if let Some((a, b)) = val.split_once('/') { base_units = ((DIVISIONS * 4 * a.trim().parse::<u32>().unwrap_or(1).clamp(1, 8)) / b.trim().parse::<u32>().unwrap_or(8).clamp(1, 32)).max(1); },
                        _ => {}
                    }
                }
            }
            '[' => { in_chord = true; chord_first = true; i += 1; }
            ']' => { in_chord = false; i += 1; }
            '^' | '_' | '=' | 'A'..='G' | 'a'..='g' | 'z' | 'Z' | 'x' => {
                let mut exp: Option<i8> = None;
                while i < bytes.len() && matches!(bytes[i], b'^' | b'_' | b'=') {
                    exp = Some(match bytes[i] { b'^' => exp.unwrap_or(0).saturating_add(1).clamp(-2, 2), b'_' => exp.unwrap_or(0).saturating_sub(1).clamp(-2, 2), _ => 0 });
                    i += 1;
                }
                if i >= bytes.len() { break; }
                let nc = bytes[i] as char;
                if !matches!(nc, 'A'..='G' | 'a'..='g' | 'z' | 'Z' | 'x') { continue; }
                i += 1;
                let step = (!matches!(nc, 'z' | 'Z' | 'x')).then(|| nc.to_ascii_uppercase());
                let mut oct: i8 = if nc.is_ascii_lowercase() { 5 } else { 4 };
                while i < bytes.len() && matches!(bytes[i], b'\'' | b',') { oct = if bytes[i] == b'\'' { (oct + 1).min(7) } else { (oct - 1).max(2) }; i += 1; }
                let (mut mult, mut div, mut nb, mut hn) = (1u32, 1u32, 0u32, false);
                while i < bytes.len() && bytes[i].is_ascii_digit() { nb = nb.saturating_mul(10).saturating_add((bytes[i] - b'0') as u32); hn = true; i += 1; }
                if hn && nb > 0 { mult = nb.min(16); }
                while i < bytes.len() && bytes[i] == b'/' {
                    i += 1;
                    let (mut db, mut hd) = (0u32, false);
                    while i < bytes.len() && bytes[i].is_ascii_digit() { db = db.saturating_mul(10).saturating_add((bytes[i] - b'0') as u32); hd = true; i += 1; }
                    div = div.saturating_mul(if hd && db > 0 { db.min(16) } else { 2 });
                }
                let tie = i < bytes.len() && bytes[i] == b'-';
                if tie { i += 1; }
                let units = ((base_units * mult) / div.max(1)).clamp(1, 32);
                let (alter, explicit_acc) = if let Some(s) = step {
                    if let Some(a) = exp { let c = a.clamp(-2, 2); measure_accs.insert((s, oct), c); (c, Some(c)) }
                    else if let Some(&p) = measure_accs.get(&(s, oct)) { (p, None) }
                    else { (key_default_alter(s, cur_fifths).clamp(-2, 2), None) }
                } else { (0, None) };
                if let Some(m) = measures.last_mut() { m.notes.push(AbcNote { step, alter, explicit_acc, octave: oct, units, chord: in_chord && !chord_first, tie }); }
                if in_chord { chord_first = false; }
            }
            _ => i += 1,
        }
    }
    measures.retain(|m| !m.notes.is_empty());
    if measures.is_empty() { return Err("No playable notes parsed from ABC notation.".into()); }

    let mut xml = begin_score(16 * 1024, &title, &composer);
    xml.push_str("    <score-part id=\"P1\"><part-name>Melody</part-name></score-part>\n  </part-list>\n  <part id=\"P1\">\n");
    let mut active_ties: HashSet<(char, i8, i8)> = HashSet::new();
    for (m_idx, m) in measures.iter().enumerate() {
        let _ = writeln!(xml, "    <measure number=\"{}\">", m_idx + 1);
        if m_idx == 0 {
            let _ = writeln!(xml, "      <attributes><divisions>{DIVISIONS}</divisions><key><fifths>{fifths}</fifths><mode>{}</mode></key><time><beats>{beats}</beats><beat-type>{beat_type}</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes>", if is_minor { "minor" } else { "major" });
            write_metronome(&mut xml, tempo_bpm);
        } else if m.key_change.is_some() || m.meter_change.is_some() {
            xml.push_str("      <attributes>");
            if let Some((kf, km)) = m.key_change { let _ = write!(xml, "<key><fifths>{kf}</fifths><mode>{}</mode></key>", if km { "minor" } else { "major" }); }
            if let Some((mb, mbt)) = m.meter_change { let _ = write!(xml, "<time><beats>{mb}</beats><beat-type>{mbt}</beat-type></time>"); }
            xml.push_str("</attributes>\n");
        }
        for n in &m.notes {
            let (typ, dot) = dur_to_type(n.units);
            let pk = n.step.map(|s| (s, n.alter, n.octave));
            let t_sp = pk.map(|k| active_ties.remove(&k)).unwrap_or(false);
            if n.tie { if let Some(k) = pk { active_ties.insert(k); } }
            xml.push_str("      <note>");
            if n.chord { xml.push_str("<chord/>"); }
            if let Some(s) = n.step { let mut sb = [0u8; 4]; write_pitch(&mut xml, s.encode_utf8(&mut sb), n.alter, n.octave); }
            else { xml.push_str("<rest/>"); }
            let _ = write!(xml, "<duration>{}</duration>", n.units);
            if t_sp { xml.push_str("<tie type=\"stop\"/>"); }
            if n.tie { xml.push_str("<tie type=\"start\"/>"); }
            let _ = write!(xml, "<voice>1</voice><type>{typ}</type>");
            if dot { xml.push_str("<dot/>"); }
            if let Some(acc) = n.explicit_acc {
                let name = match acc { -2 => "flat-flat", -1 => "flat", 0 => "natural", 1 => "sharp", _ => "double-sharp" };
                let _ = write!(xml, "<accidental>{name}</accidental>");
            }
            if t_sp || n.tie {
                xml.push_str("<notations>");
                if t_sp { xml.push_str("<tied type=\"stop\"/>"); }
                if n.tie { xml.push_str("<tied type=\"start\"/>"); }
                xml.push_str("</notations>");
            }
            xml.push_str("</note>\n");
        }
        xml.push_str("    </measure>\n");
    }
    xml.push_str("  </part>\n</score-partwise>\n");
    Ok(ConvertedAbc { musicxml: xml, key_signature: Some(key_label), time_signature: format!("{beats}/{beat_type}"), tempo_bpm, tracks: vec![SheetMusicTrackInfo { index: 0, name: "Melody".into(), instrument: "Melody".into(), is_grand_staff: false, has_tab: false }] })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn converts_irish_reel_abc_into_valid_musicxml() {
        let res = abc_to_musicxml("X:1\nT:Cooley's\nM:4/4\nL:1/8\nK:Edor\n|:D2|EBBA B2 EB|B2 AB dBAG|", "Cooley's", "Traditional").expect("abc");
        assert_eq!((res.time_signature.as_str(), res.key_signature.as_deref()), ("4/4", Some("Em")));
        for tok in ["<fifths>2</fifths>", "<step>E</step>", "<measure number=\"2\">"] { assert!(res.musicxml.contains(tok)); }
    }
    #[test]
    fn phase5_body_headers_unclosed_bang_and_accidental_saturation() {
        let res = abc_to_musicxml("X:1\nT:Lyric Test\nM:4/4\nL:1/4\nK:C\nC D E F!|\nw: Come all ye\nW: A B C D\nK:G\nG A B c|\n", "Lyric Test", "Anon").expect("body");
        assert!(res.musicxml.contains("<fifths>1</fifths>") && res.musicxml.contains("<step>G</step>"));
        let acc = abc_to_musicxml(&format!("X:1\nT:Acc\nK:C\n{}C|", "^".repeat(150)), "Acc", "Anon").expect("sat");
        assert!(acc.musicxml.contains("<alter>2</alter>"));
    }
}
