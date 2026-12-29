//! Pure-Rust ASCII Guitar / Bass Tablature -> MusicXML 4.0 Converter.

use std::fmt::Write as _;

use crate::models::SheetMusicTrackInfo;
use crate::mxml::{begin_score, pitch_to_step_alter_octave, write_metronome, write_pitch, write_staff_tuning};

const DIVISIONS: u32 = 4;

#[derive(Debug, Clone)]
pub struct ConvertedTab {
    pub musicxml: String,
    pub tuning_label: String,
    pub string_count: usize,
    pub tracks: Vec<SheetMusicTrackInfo>,
}

fn label_to_midi(lbl: &str, idx: usize, total: usize) -> u8 {
    let clean = lbl.trim();
    let default = match total {
        4 => if clean.eq_ignore_ascii_case("A") && idx == 0 { 69 } else { [43,38,33,28][idx] },
        5 => [43,38,33,28,23][idx.min(4)],
        7 => [64,59,55,50,45,40,35][idx.min(6)],
        _ => [64,59,55,50,45,40][idx.min(5)],
    };
    let mut chars = clean.chars();
    let Some(c0) = chars.next() else { return default };
    let pc: i8 = match c0.to_ascii_uppercase() { 'C'=>0,'D'=>2,'E'=>4,'F'=>5,'G'=>7,'A'=>9,'B'=>11,_=>return default };
    let acc: i8 = match chars.next() { Some('#') => 1, Some('b') => -1, _ => 0 };
    let base_oct = (default as i16) / 12;
    ((base_oct - 1)..=(base_oct + 1))
        .map(|oct| (oct * 12 + (pc + acc) as i16).clamp(24, 84) as u8)
        .min_by_key(|&c| (c as i16 - default as i16).abs())
        .unwrap_or(default)
}

fn parse_tab_line(line: &str) -> Option<(String, String)> {
    let trimmed = line.trim();
    let pipe = trimmed.find('|').filter(|&p| trimmed.len() >= 8 && p <= 3)?;
    let label = trimmed[..pipe].trim().to_string();
    if !label.is_empty() && !label.chars().all(|c| matches!(c, 'a'..='g' | 'A'..='G' | '#')) { return None; }
    let body = trimmed[pipe + 1..].to_string();
    if body.bytes().filter(|&b| b == b'-').count() < 4 && body.bytes().filter(u8::is_ascii_digit).count() < 2 { return None; }
    Some((label, body))
}

#[derive(Clone)] struct TabHit { string_idx: usize, fret: u8, tech: Option<char> }

pub fn ascii_tab_to_musicxml(raw_tab: &str, title: &str, artist: &str, is_bass_hint: bool) -> Result<ConvertedTab, String> {
    let cleaned = raw_tab.replace("[tab]", "").replace("[/tab]", "");
    let (mut blocks, mut cur) = (Vec::new(), Vec::new());
    for line in cleaned.lines() {
        if let Some(p) = parse_tab_line(line) {
            cur.push(p);
            if cur.len() == 7 { blocks.push(std::mem::take(&mut cur)); }
        } else if matches!(cur.len(), 4..=7) { blocks.push(std::mem::take(&mut cur)); }
        else { cur.clear(); }
    }
    if matches!(cur.len(), 4..=7) { blocks.push(cur); }
    if blocks.is_empty() { return Err("No valid 4/5/6/7-string ASCII tablature staves found.".into()); }

    let sc = blocks[0].len();
    let tuning: Vec<u8> = blocks[0].iter().enumerate().map(|(i, (l, _))| label_to_midi(l, i, sc)).collect();
    let is_bass = is_bass_hint || (matches!(sc, 4 | 5) && tuning[0] <= 48);
    let mut measures: Vec<Vec<Vec<TabHit>>> = Vec::new();

    for block in &blocks {
        if block.len() != sc { continue; }
        let max_len = block.iter().map(|(_, b)| b.len()).max().unwrap_or(0);
        let grids: Vec<&[u8]> = block.iter().map(|(_, b)| b.as_bytes()).collect();
        let (mut cur_m, mut consumed, mut col) = (Vec::new(), vec![0usize; sc], 0usize);
        while col < max_len && measures.len() < 160 {
            if grids.iter().filter(|g| g.get(col) == Some(&b'|')).count() >= sc / 2 {
                if !cur_m.is_empty() { measures.push(std::mem::take(&mut cur_m)); }
                col += 1; continue;
            }
            let mut hits = Vec::new();
            for s in 0..sc {
                if col < consumed[s] { continue; }
                let b0 = grids[s].get(col).copied().unwrap_or(b'-');
                if b0.is_ascii_digit() {
                    let b1 = grids[s].get(col + 1).copied().unwrap_or(b'-');
                    let (fret, next_c) = if b1.is_ascii_digit() { (((b0 - b'0') * 10 + (b1 - b'0')).min(24), col + 2) } else { (b0 - b'0', col + 1) };
                    consumed[s] = next_c;
                    let tech = grids[s].get(next_c).copied().map(|b| b as char).filter(|c| matches!(c, 'h'|'p'|'/'|'\\'|'b'|'~'));
                    hits.push(TabHit { string_idx: s, fret, tech });
                }
            }
            if !hits.is_empty() {
                cur_m.push(hits);
                if cur_m.len() >= 16 { measures.push(std::mem::take(&mut cur_m)); }
            }
            col += 1;
        }
        if !cur_m.is_empty() { measures.push(cur_m); }
    }
    if measures.is_empty() { return Err("ASCII tab contained no playable fret numbers.".into()); }

    let (inst, prog) = if is_bass { ("Electric Bass", 34) } else { ("Guitar", 26) };
    let tuning_label = blocks[0].iter().rev().map(|(l, _)| if l.is_empty() { "?" } else { l.as_str() }).collect::<Vec<_>>().join(" ");
    let mut xml = begin_score(32 * 1024, title, artist);
    let _ = write!(xml, "    <score-part id=\"P1\"><part-name>{inst}</part-name><midi-instrument id=\"P1-I1\"><midi-channel>1</midi-channel><midi-program>{prog}</midi-program></midi-instrument></score-part>\n  </part-list>\n  <part id=\"P1\">\n");

    let mut pending: Vec<Option<char>> = vec![None; sc];
    for (m_idx, slots) in measures.iter().enumerate() {
        let _ = writeln!(xml, "    <measure number=\"{}\">", m_idx + 1);
        if m_idx == 0 {
            let _ = write!(xml, "      <attributes><divisions>{DIVISIONS}</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>{}</sign><line>{}</line><clef-octave-change>-1</clef-octave-change></clef>", if is_bass { "F" } else { "G" }, if is_bass { "4" } else { "2" });
            write_staff_tuning(&mut xml, &tuning);
            xml.push_str("</attributes>\n");
            write_metronome(&mut xml, 120);
        }
        let (dur, typ) = match slots.len().clamp(1, 16) { 1..=4 => (4u32, "quarter"), 5..=8 => (2, "eighth"), _ => (1, "16th") };
        for slot in slots.iter().take(16) {
            for (ci, hit) in slot.iter().enumerate() {
                let (step, alter, oct) = pitch_to_step_alter_octave(tuning[hit.string_idx].saturating_add(hit.fret).min(108), false);
                let stop = pending[hit.string_idx].take();
                xml.push_str("      <note>");
                if ci > 0 { xml.push_str("<chord/>"); }
                write_pitch(&mut xml, step, alter, oct);
                let _ = write!(xml, "<duration>{dur}</duration><voice>1</voice><type>{typ}</type><notations><technical><string>{}</string><fret>{}</fret>", hit.string_idx + 1, hit.fret);
                if stop == Some('h') { xml.push_str("<hammer-on type=\"stop\"/>"); }
                else if stop == Some('p') { xml.push_str("<pull-off type=\"stop\"/>"); }
                match hit.tech {
                    Some('h') => { xml.push_str("<hammer-on type=\"start\">H</hammer-on>"); pending[hit.string_idx] = Some('h'); }
                    Some('p') => { xml.push_str("<pull-off type=\"start\">P</pull-off>"); pending[hit.string_idx] = Some('p'); }
                    Some('b') => xml.push_str("<bend><bend-alter>2</bend-alter></bend>"),
                    _ => {}
                }
                xml.push_str("</technical>");
                if matches!(stop, Some('/') | Some('\\')) { xml.push_str("<slide type=\"stop\"/>"); }
                if matches!(hit.tech, Some('/') | Some('\\')) { xml.push_str("<slide type=\"start\"/>"); pending[hit.string_idx] = hit.tech; }
                xml.push_str("</notations></note>\n");
            }
        }
        xml.push_str("    </measure>\n");
    }
    xml.push_str("  </part>\n</score-partwise>\n");
    Ok(ConvertedTab { musicxml: xml, tuning_label, string_count: sc, tracks: vec![SheetMusicTrackInfo { index: 0, name: inst.into(), instrument: inst.into(), is_grand_staff: false, has_tab: true }] })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn converts_six_string_guitar_tab_with_techniques_to_musicxml() {
        let tab = "e|---0---3---5h7---|---8---7---5---|\nB|---1---3---5-----|---8---8---5---|\nG|---0---0---------|---------------|\nD|---2---0---------|---------------|\nA|---3---2---------|---------------|\nE|-------3---------|---------------|\n";
        let res = ascii_tab_to_musicxml(tab, "Test Riff", "Guitarist", false).expect("tab");
        assert_eq!(res.string_count, 6);
        for tok in ["<string>1</string><fret>5</fret><hammer-on", "<chord/>", "<measure number=\"2\">"] { assert!(res.musicxml.contains(tok)); }
    }
}
