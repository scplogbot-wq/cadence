//! Shared MusicXML 4.0 emitter helpers used by MIDI, ABC, and ASCII Tab converters.

use std::fmt::Write as _;
use crate::text_util::xml_escape;

pub const GUITAR_TUNING: [u8; 6] = [64, 59, 55, 50, 45, 40];
pub const BASS_TUNING: [u8; 4] = [43, 38, 33, 28];

pub fn pitch_to_step_alter_octave(midi: u8, prefer_flats: bool) -> (&'static str, i8, i8) {
    const FLAT: [(&str, i8); 12] = [
        ("C",0),("D",-1),("D",0),("E",-1),("E",0),("F",0),("G",-1),("G",0),("A",-1),("A",0),("B",-1),("B",0),
    ];
    const SHARP: [(&str, i8); 12] = [
        ("C",0),("C",1),("D",0),("D",1),("E",0),("F",0),("F",1),("G",0),("G",1),("A",0),("A",1),("B",0),
    ];
    let p = midi & 0x7f;
    let (step, alter) = (if prefer_flats { FLAT } else { SHARP })[(p % 12) as usize];
    (step, alter, (p as i8 / 12) - 1)
}

pub fn choose_fret(midi: u8, tuning: &[u8], prev_fret: i32, used_strings: u8) -> Option<(usize, u8)> {
    let mut best: Option<(usize, u8, i32)> = None;
    for (idx, &open) in tuning.iter().enumerate() {
        if (idx < 8 && (used_strings & (1u8 << idx)) != 0) || midi < open { continue; }
        let fret = midi - open;
        if fret > 22 { continue; }
        let cost = if fret == 0 { 1 } else { (fret as i32 - prev_fret).abs() * 2 + (fret as i32 / 5) };
        if best.map(|b| cost < b.2).unwrap_or(true) { best = Some((idx + 1, fret, cost)); }
    }
    best.map(|(s, f, _)| (s, f))
}

pub fn split_duration_units(mut units: u32) -> Vec<(u32, &'static str, bool)> {
    const TABLE: &[(u32, &str, bool)] = &[
        (48,"whole",false),(36,"half",true),(24,"half",false),(18,"quarter",true),
        (12,"quarter",false),(9,"eighth",true),(6,"eighth",false),(3,"16th",false),
    ];
    let mut out = Vec::new();
    while units >= 3 {
        if let Some(&(len, typ, dot)) = TABLE.iter().find(|&&(l, _, _)| l <= units) {
            out.push((len, typ, dot));
            units -= len;
        } else { break; }
    }
    if units > 0 && out.is_empty() { out.push((3, "16th", false)); }
    out
}

pub fn begin_score(cap: usize, title: &str, artist: &str) -> String {
    let mut xml = String::with_capacity(cap);
    let _ = write!(
        xml,
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE score-partwise PUBLIC \"-//Recordare//DTD MusicXML 4.0 Partwise//EN\" \"http://www.musicxml.org/dtds/partwise.dtd\">\n<score-partwise version=\"4.0\">\n  <work><work-title>{}</work-title></work>\n  <identification><creator type=\"composer\">{}</creator></identification>\n  <part-list>\n",
        xml_escape(title), xml_escape(artist),
    );
    xml
}

pub fn write_staff_tuning(xml: &mut String, tuning: &[u8]) {
    let _ = write!(xml, "<staff-details><staff-lines>{}</staff-lines>", tuning.len());
    for (si, &open) in tuning.iter().rev().enumerate() {
        let (step, alter, oct) = pitch_to_step_alter_octave(open, false);
        let _ = write!(xml, "<staff-tuning line=\"{}\"><tuning-step>{step}</tuning-step>", si + 1);
        if alter != 0 { let _ = write!(xml, "<tuning-alter>{alter}</tuning-alter>"); }
        let _ = write!(xml, "<tuning-octave>{oct}</tuning-octave></staff-tuning>");
    }
    xml.push_str("</staff-details>");
}

pub fn write_metronome(xml: &mut String, bpm: u16) {
    let _ = writeln!(
        xml,
        "      <direction placement=\"above\"><direction-type><metronome><beat-unit>quarter</beat-unit><per-minute>{bpm}</per-minute></metronome></direction-type><sound tempo=\"{bpm}\"/></direction>"
    );
}

pub fn write_pitch(xml: &mut String, step: &str, alter: i8, oct: i8) {
    let _ = write!(xml, "<pitch><step>{step}</step>");
    if alter != 0 { let _ = write!(xml, "<alter>{alter}</alter>"); }
    let _ = write!(xml, "<octave>{oct}</octave></pitch>");
}
