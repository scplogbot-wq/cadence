//! Pure-Rust ASCII Guitar / Bass Tablature -> MusicXML 4.0 Converter.
//! Emits exact `<pitch>` AND `<notations><technical><string><fret>` tags so alphaTab
//! toggles seamlessly between Tabs, Sheet Music (Standard Notation), and Score + Tab.

use std::fmt::Write as _;

use crate::models::SheetMusicTrackInfo;
use crate::text_util::xml_escape;

const DIVISIONS: u32 = 4; // 4 per quarter -> 16th-note grid

#[derive(Debug, Clone)]
pub struct ConvertedTab {
    pub musicxml: String,
    pub tuning_label: String,
    pub string_count: usize,
    pub tracks: Vec<SheetMusicTrackInfo>,
}

fn label_to_midi(lbl: &str, idx: usize, total: usize) -> u8 {
    let clean = lbl.trim();
    let guitar_std = [64u8, 59, 55, 50, 45, 40];
    let guitar7_std = [64u8, 59, 55, 50, 45, 40, 35];
    let bass_std = [43u8, 38, 33, 28];
    let bass5_std = [43u8, 38, 33, 28, 23];
    let uke_std = [69u8, 64, 60, 67];
    let default_midi = match total {
        4 => {
            if clean.eq_ignore_ascii_case("A") && idx == 0 {
                uke_std[idx]
            } else {
                bass_std[idx]
            }
        }
        5 => bass5_std[idx.min(4)],
        7 => guitar7_std[idx.min(6)],
        _ => guitar_std[idx.min(5)],
    };
    if clean.is_empty() {
        return default_midi;
    }
    let mut chars = clean.chars();
    let Some(c0) = chars.next() else { return default_midi };
    let pc: i8 = match c0.to_ascii_uppercase() {
        'C' => 0, 'D' => 2, 'E' => 4, 'F' => 5, 'G' => 7, 'A' => 9, 'B' => 11,
        _ => return default_midi,
    };
    let acc: i8 = match chars.next() {
        Some('#') => 1,
        Some('b') => -1,
        _ => 0,
    };
    // Pick octave nearest to default_midi
    let base_oct = (default_midi as i16) / 12;
    let mut best = default_midi;
    let mut best_dist = 999i16;
    for oct in (base_oct - 1)..=(base_oct + 1) {
        let cand = (oct * 12 + (pc + acc) as i16).clamp(24, 84) as u8;
        let d = (cand as i16 - default_midi as i16).abs();
        if d < best_dist {
            best_dist = d;
            best = cand;
        }
    }
    best
}

fn midi_to_pitch(midi: u8) -> (&'static str, i8, i8) {
    let octave = (midi as i8 / 12) - 1;
    match midi % 12 {
        0 => ("C", 0, octave),
        1 => ("C", 1, octave),
        2 => ("D", 0, octave),
        3 => ("D", 1, octave),
        4 => ("E", 0, octave),
        5 => ("F", 0, octave),
        6 => ("F", 1, octave),
        7 => ("G", 0, octave),
        8 => ("G", 1, octave),
        9 => ("A", 0, octave),
        10 => ("A", 1, octave),
        _ => ("B", 0, octave),
    }
}

fn parse_tab_line(line: &str) -> Option<(String, String)> {
    let trimmed = line.trim();
    if trimmed.len() < 8 {
        return None;
    }
    let pipe_pos = trimmed.find('|')?;
    if pipe_pos > 3 {
        return None;
    }
    let label = trimmed[..pipe_pos].trim().to_string();
    if !label.is_empty() && !label.chars().all(|c| matches!(c, 'a'..='g' | 'A'..='G' | '#')) {
        return None;
    }
    let body = trimmed[pipe_pos + 1..].to_string();
    let dashes = body.bytes().filter(|&b| b == b'-').count();
    let digits = body.bytes().filter(|b| b.is_ascii_digit()).count();
    if dashes < 4 && digits < 2 {
        return None;
    }
    Some((label, body))
}

#[derive(Clone)]
struct TabHit {
    string_idx: usize, // 0 = highest string (string 1 in MusicXML)
    fret: u8,
    technique: Option<char>,
}

pub fn ascii_tab_to_musicxml(raw_tab: &str, title: &str, artist: &str, is_bass_hint: bool) -> Result<ConvertedTab, String> {
    // Strip UG [tab]/[/tab] markers cleanly
    let cleaned = raw_tab.replace("[tab]", "").replace("[/tab]", "");
    let lines: Vec<&str> = cleaned.lines().collect();

    // Group contiguous tab lines into blocks of 4, 5, 6, or 7 strings (bass/uke/guitar/7-string)
    let mut blocks: Vec<Vec<(String, String)>> = Vec::new();
    let mut cur_block: Vec<(String, String)> = Vec::new();

    for line in lines {
        if let Some(parsed) = parse_tab_line(line) {
            cur_block.push(parsed);
            if cur_block.len() == 7 {
                blocks.push(std::mem::take(&mut cur_block));
            }
        } else {
            if matches!(cur_block.len(), 4 | 5 | 6 | 7) {
                blocks.push(std::mem::take(&mut cur_block));
            } else {
                cur_block.clear();
            }
        }
    }
    if matches!(cur_block.len(), 4 | 5 | 6 | 7) {
        blocks.push(cur_block);
    }
    if blocks.is_empty() {
        return Err("No valid 4/5/6/7-string ASCII tablature staves found.".into());
    }

    let string_count = blocks[0].len();
    let tuning: Vec<u8> = blocks[0]
        .iter()
        .enumerate()
        .map(|(i, (lbl, _))| label_to_midi(lbl, i, string_count))
        .collect();
    let is_bass = is_bass_hint || (matches!(string_count, 4 | 5) && tuning[0] <= 48);

    // Extract vertical slices grouped into measures (split on '|' or every 16 hits)
    let mut measures: Vec<Vec<Vec<TabHit>>> = Vec::new();

    for block in &blocks {
        if block.len() != string_count {
            continue;
        }
        let max_len = block.iter().map(|(_, b)| b.len()).max().unwrap_or(0);
        let grids: Vec<Vec<u8>> = block.iter().map(|(_, b)| b.as_bytes().to_vec()).collect();
        let mut cur_measure: Vec<Vec<TabHit>> = Vec::new();
        let mut consumed_until = vec![0usize; string_count];
        let mut col = 0usize;

        while col < max_len && measures.len() < 160 {
            // Check barline column
            let is_bar = grids.iter().filter(|g| g.get(col) == Some(&b'|')).count() >= (string_count / 2);
            if is_bar {
                if !cur_measure.is_empty() {
                    measures.push(std::mem::take(&mut cur_measure));
                }
                col += 1;
                continue;
            }

            let mut hits = Vec::new();
            for s in 0..string_count {
                if col < consumed_until[s] {
                    continue;
                }
                let b0 = grids[s].get(col).copied().unwrap_or(b'-');
                if b0.is_ascii_digit() {
                    let b1 = grids[s].get(col + 1).copied().unwrap_or(b'-');
                    let (fret, next_col) = if b1.is_ascii_digit() {
                        let val = ((b0 - b'0') * 10 + (b1 - b'0')).min(24);
                        consumed_until[s] = col + 2;
                        (val, col + 2)
                    } else {
                        consumed_until[s] = col + 1;
                        (b0 - b'0', col + 1)
                    };
                    let tech = grids[s].get(next_col).copied().and_then(|tb| {
                        let tc = tb as char;
                        matches!(tc, 'h' | 'p' | '/' | '\\' | 'b' | '~').then_some(tc)
                    });
                    hits.push(TabHit { string_idx: s, fret, technique: tech });
                }
            }
            if !hits.is_empty() {
                cur_measure.push(hits);
                if cur_measure.len() >= 16 {
                    measures.push(std::mem::take(&mut cur_measure));
                }
            }
            col += 1;
        }
        if !cur_measure.is_empty() {
            measures.push(cur_measure);
        }
    }

    if measures.is_empty() {
        return Err("ASCII tab contained no playable fret numbers.".into());
    }

    let inst_name = if is_bass { "Electric Bass" } else { "Guitar" };
    let midi_prog = if is_bass { 34 } else { 26 };
    let tuning_label: String = blocks[0]
        .iter()
        .rev()
        .map(|(l, _)| if l.is_empty() { "?" } else { l.as_str() })
        .collect::<Vec<_>>()
        .join(" ");

    let mut xml = String::with_capacity(32 * 1024);
    xml.push_str(r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 4.0 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">
<score-partwise version="4.0">
  <work><work-title>"#);
    xml.push_str(&xml_escape(title));
    xml.push_str("</work-title></work>\n  <identification><creator type=\"composer\">");
    xml.push_str(&xml_escape(artist));
    let _ = write!(
        xml,
        "</creator></identification>\n  <part-list><score-part id=\"P1\"><part-name>{inst_name}</part-name><midi-instrument id=\"P1-I1\"><midi-channel>1</midi-channel><midi-program>{midi_prog}</midi-program></midi-instrument></score-part></part-list>\n  <part id=\"P1\">\n"
    );

    let mut pending_tech: Vec<Option<char>> = vec![None; string_count];
    for (m_idx, slots) in measures.iter().enumerate() {
        let _ = writeln!(xml, "    <measure number=\"{}\">", m_idx + 1);
        if m_idx == 0 {
            let _ = write!(
                xml,
                "      <attributes><divisions>{DIVISIONS}</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>{}</sign><line>{}</line><clef-octave-change>-1</clef-octave-change></clef><staff-details><staff-lines>{string_count}</staff-lines>",
                if is_bass { "F" } else { "G" },
                if is_bass { "4" } else { "2" },
            );
            for (si, &open_midi) in tuning.iter().rev().enumerate() {
                let (step, alter, oct) = midi_to_pitch(open_midi);
                let _ = write!(xml, "<staff-tuning line=\"{}\"><tuning-step>{step}</tuning-step>", si + 1);
                if alter != 0 {
                    let _ = write!(xml, "<tuning-alter>{alter}</tuning-alter>");
                }
                let _ = write!(xml, "<tuning-octave>{oct}</tuning-octave></staff-tuning>");
            }
            xml.push_str("</staff-details></attributes>\n");
            xml.push_str("      <direction placement=\"above\"><direction-type><metronome><beat-unit>quarter</beat-unit><per-minute>120</per-minute></metronome></direction-type><sound tempo=\"120\"/></direction>\n");
        }

        // Distribute slots cleanly across the 16 sixteenth-note units in 4/4
        let count = slots.len().clamp(1, 16);
        let (dur, typ): (u32, &str) = if count <= 4 {
            (4, "quarter")
        } else if count <= 8 {
            (2, "eighth")
        } else {
            (1, "16th")
        };

        for slot in slots.iter().take(16) {
            for (ci, hit) in slot.iter().enumerate() {
                let midi = tuning[hit.string_idx].saturating_add(hit.fret).min(108);
                let (step, alter, oct) = midi_to_pitch(midi);
                let stop_tech = pending_tech[hit.string_idx].take();
                xml.push_str("      <note>");
                if ci > 0 { xml.push_str("<chord/>"); }
                let _ = write!(xml, "<pitch><step>{step}</step>");
                if alter != 0 {
                    let _ = write!(xml, "<alter>{alter}</alter>");
                }
                let _ = write!(
                    xml,
                    "<octave>{oct}</octave></pitch><duration>{dur}</duration><voice>1</voice><type>{typ}</type><notations><technical><string>{}</string><fret>{}</fret>",
                    hit.string_idx + 1,
                    hit.fret
                );
                match stop_tech {
                    Some('h') => xml.push_str("<hammer-on type=\"stop\"/>"),
                    Some('p') => xml.push_str("<pull-off type=\"stop\"/>"),
                    _ => {}
                }
                match hit.technique {
                    Some('h') => {
                        xml.push_str("<hammer-on type=\"start\">H</hammer-on>");
                        pending_tech[hit.string_idx] = Some('h');
                    }
                    Some('p') => {
                        xml.push_str("<pull-off type=\"start\">P</pull-off>");
                        pending_tech[hit.string_idx] = Some('p');
                    }
                    Some('b') => xml.push_str("<bend><bend-alter>2</bend-alter></bend>"),
                    _ => {}
                }
                xml.push_str("</technical>");
                if matches!(stop_tech, Some('/') | Some('\\')) {
                    xml.push_str("<slide type=\"stop\"/>");
                }
                if matches!(hit.technique, Some('/') | Some('\\')) {
                    xml.push_str("<slide type=\"start\"/>");
                    pending_tech[hit.string_idx] = hit.technique;
                }
                xml.push_str("</notations></note>\n");
            }
        }
        xml.push_str("    </measure>\n");
    }

    xml.push_str("  </part>\n</score-partwise>\n");

    Ok(ConvertedTab {
        musicxml: xml,
        tuning_label,
        string_count,
        tracks: vec![SheetMusicTrackInfo {
            index: 0,
            name: inst_name.into(),
            instrument: inst_name.into(),
            is_grand_staff: false,
            has_tab: true,
        }],
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_six_string_guitar_tab_with_techniques_to_musicxml() {
        let tab = r#"
e|---0---3---5h7---|---8---7---5---|
B|---1---3---5-----|---8---8---5---|
G|---0---0---------|---------------|
D|---2---0---------|---------------|
A|---3---2---------|---------------|
E|-------3---------|---------------|
"#;
        let res = ascii_tab_to_musicxml(tab, "Test Riff", "Guitarist", false).expect("tab convert");
        assert_eq!(res.string_count, 6);
        assert!(res.musicxml.contains("<string>1</string><fret>5</fret><hammer-on"));
        assert!(res.musicxml.contains("<chord/>"));
        assert!(res.musicxml.contains("<measure number=\"2\">"));
    }
}
