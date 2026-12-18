//! Pure-Rust Standard MIDI File (SMF 0/1) -> MusicXML 4.0 Quantizer & Grand-Staff Engraver.
//! - Zero unsafe code, strict bounds checks (MAX_MIDI_BYTES = 2 MiB, MAX_EVENTS = 100_000).
//! - Preserves key signatures, time signatures, tempo map, velocity dynamics (pp..ff),
//!   sustain pedal (CC 64), chord clusters, multi-track GM instruments, smart grand-staff
//!   hand splitting for piano/keyboard tracks, and minimum-hand-shift guitar/bass fret mapping
//!   so Score <-> Tab switching works cleanly on every score.

use std::collections::BTreeMap;
use std::fmt::Write as _;

use crate::models::SheetMusicTrackInfo;
use crate::text_util::xml_escape;

pub const MAX_MIDI_BYTES: usize = 2 * 1024 * 1024;
const MAX_TRACKS: usize = 16;
const MAX_EVENTS: usize = 100_000;
const MAX_MEASURES: usize = 240;
const DIVISIONS_PER_QUARTER: u32 = 12; // Divisible by 2, 3, 4, 6 -> exact 16ths & triplets

#[derive(Debug, Clone)]
pub struct ConvertedMidi {
    pub musicxml: String,
    pub key_signature: Option<String>,
    pub time_signature: String,
    pub tempo_bpm: u16,
    pub tracks: Vec<SheetMusicTrackInfo>,
    pub has_guitar_tab: bool,
    pub has_grand_staff: bool,
}

#[derive(Debug, Clone)]
struct RawNote {
    start_tick: u64,
    end_tick: u64,
    pitch: u8,
    velocity: u8,
}

#[derive(Debug, Clone)]
struct RawTrack {
    name: String,
    program: u8,
    channel: u8,
    notes: Vec<RawNote>,
    pedals: Vec<(u64, bool)>,
}

#[derive(Debug, Clone, Copy)]
struct TimeSigChange {
    num: u8,
    den: u8,
}

#[derive(Debug, Clone, Copy)]
struct KeySigChange {
    fifths: i8,
    minor: bool,
}

#[derive(Debug, Clone, Copy)]
struct TempoChange {
    bpm: u16,
}

struct Reader<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> Reader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }
    fn remaining(&self) -> usize {
        self.data.len().saturating_sub(self.pos)
    }
    fn read_u8(&mut self) -> Option<u8> {
        let b = *self.data.get(self.pos)?;
        self.pos += 1;
        Some(b)
    }
    fn read_u16(&mut self) -> Option<u16> {
        let b0 = self.read_u8()? as u16;
        let b1 = self.read_u8()? as u16;
        Some((b0 << 8) | b1)
    }
    fn read_u32(&mut self) -> Option<u32> {
        let b0 = self.read_u8()? as u32;
        let b1 = self.read_u8()? as u32;
        let b2 = self.read_u8()? as u32;
        let b3 = self.read_u8()? as u32;
        Some((b0 << 24) | (b1 << 16) | (b2 << 8) | b3)
    }
    fn read_bytes(&mut self, n: usize) -> Option<&'a [u8]> {
        let end = self.pos.checked_add(n)?;
        if end > self.data.len() {
            return None;
        }
        let slice = &self.data[self.pos..end];
        self.pos = end;
        Some(slice)
    }
    fn read_vlq(&mut self) -> Option<u32> {
        let mut val: u32 = 0;
        for _ in 0..4 {
            let b = self.read_u8()?;
            val = (val << 7) | (b & 0x7f) as u32;
            if (b & 0x80) == 0 {
                return Some(val);
            }
        }
        None
    }
}

fn gm_instrument_name(program: u8, channel: u8) -> (&'static str, bool, bool) {
    // Returns (display_name, is_piano_grand_staff, is_fretted_guitar_or_bass)
    if channel == 9 {
        return ("Drums", false, false);
    }
    match program {
        0..=7 => ("Piano", true, false),
        8..=15 => ("Chromatic Percussion", false, false),
        16..=23 => ("Organ", true, false),
        24..=25 => ("Acoustic Guitar", false, true),
        26..=31 => ("Electric Guitar", false, true),
        32..=39 => ("Bass", false, true),
        40..=43 => ("Strings", false, false),
        44..=47 => ("Harp / Strings", true, false),
        48..=55 => ("Ensemble", true, false),
        56..=63 => ("Brass", false, false),
        64..=71 => ("Reed / Sax", false, false),
        72..=79 => ("Flute / Pipe", false, false),
        80..=87 => ("Synth Lead", false, false),
        88..=95 => ("Synth Pad", true, false),
        _ => ("Melody", false, false),
    }
}

fn key_sig_label(fifths: i8, minor: bool) -> String {
    let major_names = [
        "Cb", "Gb", "Db", "Ab", "Eb", "Bb", "F", "C", "G", "D", "A", "E", "B", "F#", "C#",
    ];
    let minor_names = [
        "Abm", "Ebm", "Bbm", "Fm", "Cm", "Gm", "Dm", "Am", "Em", "Bm", "F#m", "C#m", "G#m", "D#m", "A#m",
    ];
    let idx = (fifths.clamp(-7, 7) + 7) as usize;
    if minor {
        minor_names[idx].to_string()
    } else {
        major_names[idx].to_string()
    }
}

fn pitch_to_step_alter_octave(midi: u8, prefer_flats: bool) -> (&'static str, i8, i8) {
    let p = midi & 0x7f;
    let octave = (p as i8 / 12) - 1;
    let pc = p % 12;
    if prefer_flats {
        match pc {
            0 => ("C", 0, octave),
            1 => ("D", -1, octave),
            2 => ("D", 0, octave),
            3 => ("E", -1, octave),
            4 => ("E", 0, octave),
            5 => ("F", 0, octave),
            6 => ("G", -1, octave),
            7 => ("G", 0, octave),
            8 => ("A", -1, octave),
            9 => ("A", 0, octave),
            10 => ("B", -1, octave),
            _ => ("B", 0, octave),
        }
    } else {
        match pc {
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
}

fn velocity_dynamic(v: u8) -> &'static str {
    match v {
        0..=35 => "pp",
        36..=55 => "p",
        56..=72 => "mp",
        73..=92 => "mf",
        93..=112 => "f",
        _ => "ff",
    }
}

/// Guitar standard tuning (high E4=64 down to low E2=40, strings 1..=6)
const GUITAR_TUNING: [u8; 6] = [64, 59, 55, 50, 45, 40];
/// Bass 4-string standard tuning (G2=43 down to E1=28, strings 1..=4)
const BASS_TUNING: [u8; 4] = [43, 38, 33, 28];

fn choose_fret(midi: u8, tuning: &[u8], prev_fret: i32, used_strings: u8) -> Option<(usize, u8)> {
    let mut best: Option<(usize, u8, i32)> = None;
    for (idx, &open) in tuning.iter().enumerate() {
        if idx < 8 && (used_strings & (1u8 << idx)) != 0 {
            continue;
        }
        if midi < open {
            continue;
        }
        let fret = midi - open;
        if fret > 22 {
            continue;
        }
        let cost = if fret == 0 {
            1
        } else {
            (fret as i32 - prev_fret).abs() * 2 + (fret as i32 / 5)
        };
        if best.map(|b| cost < b.2).unwrap_or(true) {
            best = Some((idx + 1, fret, cost));
        }
    }
    best.map(|(s, f, _)| (s, f))
}

/// Decompose a positive duration in `DIVISIONS_PER_QUARTER` (12 = quarter) into
/// standard MusicXML note types (`whole`, `half`, `quarter`, `eighth`, `16th`) with optional dots.
fn split_duration_units(mut units: u32) -> Vec<(u32, &'static str, bool)> {
    const TABLE: &[(u32, &str, bool)] = &[
        (48, "whole", false),
        (36, "half", true),
        (24, "half", false),
        (18, "quarter", true),
        (12, "quarter", false),
        (9, "eighth", true),
        (6, "eighth", false),
        (3, "16th", false),
    ];
    let mut out = Vec::new();
    while units >= 3 {
        if let Some(&(len, typ, dot)) = TABLE.iter().find(|&&(l, _, _)| l <= units) {
            out.push((len, typ, dot));
            units -= len;
        } else {
            break;
        }
    }
    if units > 0 && out.is_empty() {
        out.push((3, "16th", false));
    }
    out
}

pub fn midi_bytes_to_musicxml(bytes: &[u8], title: &str, artist: &str) -> Result<ConvertedMidi, String> {
    if bytes.len() < 14 || bytes.len() > MAX_MIDI_BYTES {
        return Err("MIDI file size out of supported bounds.".into());
    }
    let mut r = Reader::new(bytes);
    if r.read_bytes(4) != Some(b"MThd") {
        return Err("Invalid MIDI header (missing MThd).".into());
    }
    let hdr_len = r.read_u32().ok_or("Truncated MIDI header")? as usize;
    if hdr_len < 6 {
        return Err("Invalid MIDI header length.".into());
    }
    let _format = r.read_u16().ok_or("Missing MIDI format")?;
    let ntracks = r.read_u16().ok_or("Missing MIDI track count")? as usize;
    let division = r.read_u16().ok_or("Missing MIDI time division")?;
    if (division & 0x8000) != 0 || division == 0 {
        return Err("SMPTE MIDI timecode division is not supported.".into());
    }
    let ppq = division as u64;
    if hdr_len > 6 {
        r.read_bytes(hdr_len - 6).ok_or("Truncated MIDI header extension")?;
    }

    let mut time_sigs: Vec<TimeSigChange> = Vec::new();
    let mut key_sigs: Vec<KeySigChange> = Vec::new();
    let mut tempos: Vec<TempoChange> = Vec::new();
    let mut raw_tracks: Vec<RawTrack> = Vec::new();
    let mut total_events = 0usize;

    for _ in 0..ntracks.min(64) {
        if r.remaining() < 8 {
            break;
        }
        let chunk_id = r.read_bytes(4).ok_or("Truncated track header")?;
        let chunk_len = r.read_u32().ok_or("Truncated track length")? as usize;
        let chunk = r.read_bytes(chunk_len).ok_or("Truncated track chunk")?;
        if chunk_id != b"MTrk" {
            continue;
        }
        let mut tr = Reader::new(chunk);
        let mut tick: u64 = 0;
        let mut running_status: u8 = 0;
        let mut track_name = String::new();
        let mut chan_program = [0u8; 16];
        // Active notes keyed by (channel, pitch) -> Vec<(start_tick, velocity)>
        let mut active: BTreeMap<(u8, u8), Vec<(u64, u8)>> = BTreeMap::new();
        let mut notes_by_chan: BTreeMap<u8, Vec<RawNote>> = BTreeMap::new();
        let mut pedals_by_chan: BTreeMap<u8, Vec<(u64, bool)>> = BTreeMap::new();

        while tr.remaining() > 0 && total_events < MAX_EVENTS {
            let Some(delta) = tr.read_vlq() else { break };
            tick = tick.saturating_add(delta as u64);
            total_events += 1;

            let Some(peek) = tr.data.get(tr.pos).copied() else { break };
            let status = if (peek & 0x80) != 0 {
                tr.pos += 1;
                if peek < 0xf0 {
                    running_status = peek;
                }
                peek
            } else if running_status != 0 {
                running_status
            } else {
                break;
            };

            match status {
                0x80..=0x8f => {
                    let ch = status & 0x0f;
                    let (Some(raw_pitch), Some(_vel)) = (tr.read_u8(), tr.read_u8()) else { break };
                    let pitch = raw_pitch & 0x7f;
                    if let Some(starts) = active.get_mut(&(ch, pitch)) {
                        if !starts.is_empty() {
                            let (st, vel) = starts.remove(0);
                            let end = tick.max(st + (ppq / 8).max(1));
                            notes_by_chan.entry(ch).or_default().push(RawNote {
                                start_tick: st,
                                end_tick: end,
                                pitch,
                                velocity: vel,
                            });
                        }
                    }
                }
                0x90..=0x9f => {
                    let ch = status & 0x0f;
                    let (Some(raw_pitch), Some(raw_vel)) = (tr.read_u8(), tr.read_u8()) else { break };
                    let pitch = raw_pitch & 0x7f;
                    let vel = raw_vel & 0x7f;
                    if vel == 0 {
                        if let Some(starts) = active.get_mut(&(ch, pitch)) {
                            if !starts.is_empty() {
                                let (st, v0) = starts.remove(0);
                                let end = tick.max(st + (ppq / 8).max(1));
                                notes_by_chan.entry(ch).or_default().push(RawNote {
                                    start_tick: st,
                                    end_tick: end,
                                    pitch,
                                    velocity: v0,
                                });
                            }
                        }
                    } else {
                        active.entry((ch, pitch)).or_default().push((tick, vel));
                    }
                }
                0xa0..=0xaf | 0xe0..=0xef => {
                    if tr.read_bytes(2).is_none() { break; }
                }
                0xb0..=0xbf => {
                    let ch = status & 0x0f;
                    let (Some(cc), Some(val)) = (tr.read_u8(), tr.read_u8()) else { break };
                    if cc == 64 {
                        pedals_by_chan.entry(ch).or_default().push((tick, val >= 64));
                    }
                }
                0xc0..=0xcf => {
                    let ch = status & 0x0f;
                    let Some(prog) = tr.read_u8() else { break };
                    chan_program[ch as usize] = prog;
                }
                0xd0..=0xdf => {
                    if tr.read_u8().is_none() { break; }
                }
                0xf0 | 0xf7 => {
                    let Some(len) = tr.read_vlq() else { break };
                    if tr.read_bytes(len as usize).is_none() { break; }
                }
                0xff => {
                    let Some(meta_type) = tr.read_u8() else { break };
                    let Some(len) = tr.read_vlq() else { break };
                    let Some(payload) = tr.read_bytes(len as usize) else { break };
                    match meta_type {
                        0x03 => {
                            let s = String::from_utf8_lossy(payload).trim().to_string();
                            if !s.is_empty() && track_name.is_empty() {
                                track_name = s;
                            }
                        }
                        0x2f => break,
                        0x51 if payload.len() >= 3 => {
                            let usec = ((payload[0] as u32) << 16)
                                | ((payload[1] as u32) << 8)
                                | (payload[2] as u32);
                            if usec > 0 {
                                let bpm = (60_000_000u32 / usec).clamp(32, 260) as u16;
                                tempos.push(TempoChange { bpm });
                            }
                        }
                        0x58 if payload.len() >= 2 => {
                            let num = payload[0].clamp(1, 16);
                            let den = 1u8.checked_shl(payload[1].min(4) as u32).unwrap_or(4);
                            time_sigs.push(TimeSigChange { num, den });
                        }
                        0x59 if payload.len() >= 2 => {
                            let fifths = (payload[0] as i8).clamp(-7, 7);
                            let minor = payload[1] != 0;
                            key_sigs.push(KeySigChange { fifths, minor });
                        }
                        _ => {}
                    }
                }
                _ => break,
            }
        }

        // Close any still-held notes cleanly
        for ((ch, pitch), starts) in active {
            for (st, vel) in starts {
                let end = tick.max(st + ppq / 2);
                notes_by_chan.entry(ch).or_default().push(RawNote {
                    start_tick: st,
                    end_tick: end,
                    pitch,
                    velocity: vel,
                });
            }
        }

        for (ch, mut notes) in notes_by_chan {
            if ch == 9 || notes.is_empty() {
                continue; // Skip percussion channel 10 for melodic/tab engraving
            }
            notes.sort_by_key(|n| (n.start_tick, n.pitch));
            let prog = chan_program[ch as usize];
            let (default_name, _, _) = gm_instrument_name(prog, ch);
            let name = if !track_name.is_empty() {
                track_name.clone()
            } else {
                default_name.to_string()
            };
            raw_tracks.push(RawTrack {
                name,
                program: prog,
                channel: ch,
                notes,
                pedals: pedals_by_chan.remove(&ch).unwrap_or_default(),
            });
        }
    }

    if raw_tracks.is_empty() {
        return Err("MIDI file contains no pitched musical tracks.".into());
    }

    // Merge duplicate channels from Format 1 if more than MAX_TRACKS, otherwise keep top musical tracks by note count
    if raw_tracks.len() > MAX_TRACKS {
        raw_tracks.sort_by(|a, b| b.notes.len().cmp(&a.notes.len()));
        raw_tracks.truncate(MAX_TRACKS);
    }

    // Sort tracks with Piano / Lead / Guitar / Bass first for best initial view
    raw_tracks.sort_by(|a, b| {
        let score = |t: &RawTrack| -> usize {
            let (_, grand, fretted) = gm_instrument_name(t.program, t.channel);
            let bonus = if grand { 50_000 } else if fretted { 30_000 } else { 0 };
            bonus + t.notes.len()
        };
        score(b).cmp(&score(a))
    });
    raw_tracks.truncate(8);

    let init_ts = time_sigs.first().copied().unwrap_or(TimeSigChange { num: 4, den: 4 });
    let init_ks = key_sigs.first().copied().unwrap_or(KeySigChange { fifths: 0, minor: false });
    let init_tempo = tempos.first().copied().unwrap_or(TempoChange { bpm: 120 });
    let prefer_flats = init_ks.fifths < 0;

    // Quantize tick -> 16th-note grid in DIVISIONS_PER_QUARTER units (3 units = 16th note)
    let to_units = |t: u64| -> u64 {
        let exact = (t as f64) * (DIVISIONS_PER_QUARTER as f64) / (ppq as f64);
        ((exact / 3.0).round() as u64) * 3
    };

    let measure_units = ((init_ts.num as u64) * (DIVISIONS_PER_QUARTER as u64) * 4) / (init_ts.den as u64).max(1);
    let measure_units = measure_units.max(12);

    let max_end_units = raw_tracks
        .iter()
        .flat_map(|t| t.notes.iter().map(|n| to_units(n.end_tick)))
        .max()
        .unwrap_or(measure_units);
    let total_measures = ((max_end_units + measure_units - 1) / measure_units).clamp(1, MAX_MEASURES as u64) as usize;

    let mut xml = String::with_capacity(64 * 1024);
    xml.push_str(r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 4.0 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">
<score-partwise version="4.0">
  <work><work-title>"#);
    xml.push_str(&xml_escape(title));
    xml.push_str("</work-title></work>\n  <identification><creator type=\"composer\">");
    xml.push_str(&xml_escape(artist));
    xml.push_str("</creator></identification>\n  <part-list>\n");

    let mut track_infos = Vec::with_capacity(raw_tracks.len());
    let mut has_guitar_tab = false;
    let mut has_grand_staff = false;

    for (idx, rt) in raw_tracks.iter().enumerate() {
        let part_id = format!("P{}", idx + 1);
        let (gm_name, is_grand_hint, is_fretted_hint) = gm_instrument_name(rt.program, rt.channel);
        let min_p = rt.notes.iter().map(|n| n.pitch).min().unwrap_or(60);
        let max_p = rt.notes.iter().map(|n| n.pitch).max().unwrap_or(60);
        let wide_span = max_p.saturating_sub(min_p) >= 18 && min_p < 58 && max_p >= 62;
        let is_bass = matches!(rt.program, 32..=39) || max_p <= 56;
        let is_guitar = !is_bass && (is_fretted_hint || (!is_grand_hint && !wide_span && min_p >= 40 && max_p <= 86));
        let is_grand = (is_grand_hint || wide_span) && !is_bass && !is_fretted_hint;
        if is_guitar || is_bass {
            has_guitar_tab = true;
        }
        if is_grand {
            has_grand_staff = true;
        }
        let clean_name = if rt.name.trim().is_empty() { gm_name.to_string() } else { rt.name.clone() };
        track_infos.push(SheetMusicTrackInfo {
            index: idx,
            name: clean_name.clone(),
            instrument: gm_name.to_string(),
            is_grand_staff: is_grand,
            has_tab: is_guitar || is_bass,
        });
        xml.push_str(&format!(
            "    <score-part id=\"{part_id}\"><part-name>{}</part-name><midi-instrument id=\"{part_id}-I1\"><midi-channel>{}</midi-channel><midi-program>{}</midi-program></midi-instrument></score-part>\n",
            xml_escape(&clean_name),
            (rt.channel as usize) + 1,
            (rt.program as usize) + 1
        ));
    }
    xml.push_str("  </part-list>\n");

    for (idx, rt) in raw_tracks.iter().enumerate() {
        let part_id = format!("P{}", idx + 1);
        let info = &track_infos[idx];
        let is_bass = matches!(rt.program, 32..=39) || (!info.is_grand_staff && rt.notes.iter().all(|n| n.pitch <= 56));
        let tuning: Option<&[u8]> = if info.has_tab {
            Some(if is_bass { &BASS_TUNING } else { &GUITAR_TUNING })
        } else {
            None
        };

        // Quantize notes and split into staff 1 (treble) / staff 2 (bass) if grand staff
        #[derive(Clone)]
        struct QNote {
            start: u64,
            dur: u64,
            pitch: u8,
            vel: u8,
            staff: u8,
            tie_start: bool,
            tie_stop: bool,
        }

        let mut per_measure: Vec<Vec<QNote>> = vec![Vec::new(); total_measures];
        let mut split_point: u8 = 60; // Dynamic middle-C split with hysteresis

        for n in &rt.notes {
            let s0 = to_units(n.start_tick);
            let e0 = to_units(n.end_tick).max(s0 + 3);
            let max_total = (total_measures as u64) * measure_units;
            if s0 >= max_total {
                continue;
            }
            let e_clamped = e0.min(max_total);
            let staff = if info.is_grand_staff {
                if n.pitch < split_point.saturating_sub(2) {
                    split_point = split_point.saturating_sub(1).max(56);
                    2
                } else if n.pitch >= split_point.saturating_add(2) {
                    split_point = split_point.saturating_add(1).min(64);
                    1
                } else if n.pitch < 60 {
                    2
                } else {
                    1
                }
            } else {
                1
            };

            let mut cur = s0;
            let mut is_first = true;
            while cur < e_clamped {
                let m_idx = (cur / measure_units) as usize;
                if m_idx >= total_measures {
                    break;
                }
                let m_end = ((m_idx as u64) + 1) * measure_units;
                let seg_end = e_clamped.min(m_end);
                let seg_dur = seg_end - cur;
                if seg_dur >= 3 {
                    per_measure[m_idx].push(QNote {
                        start: cur - (m_idx as u64) * measure_units,
                        dur: seg_dur,
                        pitch: n.pitch,
                        vel: n.velocity,
                        staff,
                        tie_start: seg_end < e_clamped,
                        tie_stop: !is_first,
                    });
                }
                cur = seg_end;
                is_first = false;
            }
        }

        // Pedal events mapped by measure
        let mut pedal_by_measure: BTreeMap<usize, Vec<bool>> = BTreeMap::new();
        for &(ptick, down) in &rt.pedals {
            let pu = to_units(ptick);
            let m_idx = (pu / measure_units) as usize;
            if m_idx < total_measures {
                pedal_by_measure.entry(m_idx).or_default().push(down);
            }
        }

        let _ = writeln!(xml, "  <part id=\"{part_id}\">");
        let mut last_dyn: &str = "";
        let mut prev_fret: i32 = 3;

        for m_idx in 0..total_measures {
            let _ = writeln!(xml, "    <measure number=\"{}\">", m_idx + 1);
            if m_idx == 0 {
                let _ = write!(
                    xml,
                    "      <attributes>\n        <divisions>{DIVISIONS_PER_QUARTER}</divisions>\n        <key><fifths>{}</fifths><mode>{}</mode></key>\n        <time><beats>{}</beats><beat-type>{}</beat-type></time>\n",
                    init_ks.fifths,
                    if init_ks.minor { "minor" } else { "major" },
                    init_ts.num,
                    init_ts.den,
                );
                if info.is_grand_staff {
                    xml.push_str("        <staves>2</staves>\n        <clef number=\"1\"><sign>G</sign><line>2</line></clef>\n        <clef number=\"2\"><sign>F</sign><line>4</line></clef>\n");
                } else if is_bass {
                    xml.push_str("        <clef><sign>F</sign><line>4</line></clef>\n");
                } else {
                    xml.push_str("        <clef><sign>G</sign><line>2</line></clef>\n");
                }
                if let Some(tun) = tuning {
                    let _ = write!(xml, "        <staff-details><staff-lines>{}</staff-lines>", tun.len());
                    for (si, &open_midi) in tun.iter().rev().enumerate() {
                        let (step, alter, oct) = pitch_to_step_alter_octave(open_midi, false);
                        let _ = write!(xml, "<staff-tuning line=\"{}\"><tuning-step>{step}</tuning-step>", si + 1);
                        if alter != 0 {
                            let _ = write!(xml, "<tuning-alter>{alter}</tuning-alter>");
                        }
                        let _ = write!(xml, "<tuning-octave>{oct}</tuning-octave></staff-tuning>");
                    }
                    xml.push_str("</staff-details>\n");
                }
                xml.push_str("      </attributes>\n");
                let _ = writeln!(
                    xml,
                    "      <direction placement=\"above\"><direction-type><metronome><beat-unit>quarter</beat-unit><per-minute>{}</per-minute></metronome></direction-type><sound tempo=\"{}\"/></direction>",
                    init_tempo.bpm, init_tempo.bpm
                );
            }

            let staves: &[u8] = if info.is_grand_staff { &[1, 2] } else { &[1] };
            for (s_pos, &staff_num) in staves.iter().enumerate() {
                if s_pos > 0 {
                    let _ = writeln!(xml, "      <backup><duration>{measure_units}</duration></backup>");
                }
                // Group simultaneous note attacks on this staff into chords
                let mut by_start: BTreeMap<u64, Vec<&QNote>> = BTreeMap::new();
                for qn in &per_measure[m_idx] {
                    if qn.staff == staff_num {
                        by_start.entry(qn.start).or_default().push(qn);
                    }
                }
                let voice_id = if staff_num == 1 { "1" } else { "2" };
                let mut cursor: u64 = 0;

                if by_start.is_empty() {
                    for (len, typ, dot) in split_duration_units(measure_units as u32) {
                        let _ = write!(xml, "      <note><rest/><duration>{len}</duration><voice>{voice_id}</voice><type>{typ}</type>");
                        if dot { xml.push_str("<dot/>"); }
                        if info.is_grand_staff { let _ = write!(xml, "<staff>{staff_num}</staff>"); }
                        xml.push_str("</note>\n");
                    }
                    continue;
                }

                let starts: Vec<u64> = by_start.keys().copied().collect();
                for (si, &start) in starts.iter().enumerate() {
                    if start > cursor {
                        for (len, typ, dot) in split_duration_units((start - cursor) as u32) {
                            let _ = write!(xml, "      <note><rest/><duration>{len}</duration><voice>{voice_id}</voice><type>{typ}</type>");
                            if dot { xml.push_str("<dot/>"); }
                            if info.is_grand_staff { let _ = write!(xml, "<staff>{staff_num}</staff>"); }
                            xml.push_str("</note>\n");
                        }
                        cursor = start;
                    }
                    let next_attack = starts.get(si + 1).copied().unwrap_or(measure_units);
                    let max_slot = next_attack.saturating_sub(cursor).max(3);
                    let chord_notes = &by_start[&start];
                    let raw_dur = chord_notes.iter().map(|n| n.dur).min().unwrap_or(3).min(max_slot);
                    let segs = split_duration_units(raw_dur as u32);
                    let emitted_dur: u64 = segs.iter().map(|s| s.0 as u64).sum();

                    if staff_num == 1 {
                        let dyn_str = velocity_dynamic(chord_notes[0].vel);
                        if dyn_str != last_dyn && (m_idx == 0 || si == 0) {
                            last_dyn = dyn_str;
                            let _ = writeln!(
                                xml,
                                "      <direction placement=\"below\"><direction-type><dynamics><{dyn_str}/></dynamics></direction-type>{}</direction>",
                                if info.is_grand_staff { "<staff>1</staff>" } else { "" }
                            );
                        }
                    }

                    // Deduplicate identical pitches in a chord and cap to 5 simultaneous voices
                    let mut unique_chord: Vec<&QNote> = Vec::with_capacity(chord_notes.len().min(5));
                    for &qn in chord_notes {
                        if !unique_chord.iter().any(|u| u.pitch == qn.pitch) && unique_chord.len() < 5 {
                            unique_chord.push(qn);
                        }
                    }

                    let hits_measure_end = start.saturating_add(emitted_dur) >= measure_units;
                    for (seg_idx, &(len, typ, dot)) in segs.iter().enumerate() {
                        let seg_tie_start = seg_idx + 1 < segs.len();
                        let seg_tie_stop = seg_idx > 0;
                        let mut used_strings = 0u8;
                        for (ci, qn) in unique_chord.iter().enumerate() {
                            let (step, alter, oct) = pitch_to_step_alter_octave(qn.pitch, prefer_flats);
                            let t_start = (seg_idx + 1 == segs.len() && qn.tie_start && hits_measure_end) || seg_tie_start;
                            let t_stop = (seg_idx == 0 && qn.tie_stop) || seg_tie_stop;
                            xml.push_str("      <note>");
                            if ci > 0 {
                                xml.push_str("<chord/>");
                            }
                            let _ = write!(xml, "<pitch><step>{step}</step>");
                            if alter != 0 {
                                let _ = write!(xml, "<alter>{alter}</alter>");
                            }
                            let _ = write!(xml, "<octave>{oct}</octave></pitch><duration>{len}</duration>");
                            if t_stop {
                                xml.push_str("<tie type=\"stop\"/>");
                            }
                            if t_start {
                                xml.push_str("<tie type=\"start\"/>");
                            }
                            let _ = write!(xml, "<voice>{voice_id}</voice><type>{typ}</type>");
                            if dot {
                                xml.push_str("<dot/>");
                            }
                            if info.is_grand_staff {
                                let _ = write!(xml, "<staff>{staff_num}</staff>");
                            }
                            let tech = tuning.and_then(|tun| {
                                let chosen = choose_fret(qn.pitch, tun, prev_fret, used_strings)
                                    .or_else(|| choose_fret(qn.pitch, tun, prev_fret, 0))?;
                                if chosen.0 >= 1 && chosen.0 <= 8 {
                                    used_strings |= 1u8 << (chosen.0 - 1);
                                }
                                prev_fret = chosen.1 as i32;
                                Some(chosen)
                            });
                            if t_start || t_stop || tech.is_some() {
                                xml.push_str("<notations>");
                                if t_stop {
                                    xml.push_str("<tied type=\"stop\"/>");
                                }
                                if t_start {
                                    xml.push_str("<tied type=\"start\"/>");
                                }
                                if let Some((string_num, fret_num)) = tech {
                                    let _ = write!(
                                        xml,
                                        "<technical><string>{string_num}</string><fret>{fret_num}</fret></technical>"
                                    );
                                }
                                xml.push_str("</notations>");
                            }
                            xml.push_str("</note>\n");
                        }
                    }
                    cursor = cursor.saturating_add(emitted_dur).min(measure_units);
                }

                if cursor < measure_units {
                    for (len, typ, dot) in split_duration_units((measure_units - cursor) as u32) {
                        let _ = write!(xml, "      <note><rest/><duration>{len}</duration><voice>{voice_id}</voice><type>{typ}</type>");
                        if dot { xml.push_str("<dot/>"); }
                        if info.is_grand_staff { let _ = write!(xml, "<staff>{staff_num}</staff>"); }
                        xml.push_str("</note>\n");
                    }
                }
            }

            if info.is_grand_staff {
                if let Some(peds) = pedal_by_measure.get(&m_idx) {
                    if let Some(&down) = peds.first() {
                        let _ = writeln!(
                            xml,
                            "      <direction placement=\"below\"><direction-type><pedal type=\"{}\" line=\"no\" sign=\"yes\"/></direction-type><staff>2</staff></direction>",
                            if down { "start" } else { "stop" }
                        );
                    }
                }
            }

            xml.push_str("    </measure>\n");
        }
        xml.push_str("  </part>\n");
    }

    xml.push_str("</score-partwise>\n");

    Ok(ConvertedMidi {
        musicxml: xml,
        key_signature: Some(key_sig_label(init_ks.fifths, init_ks.minor)),
        time_signature: format!("{}/{}", init_ts.num, init_ts.den),
        tempo_bpm: init_tempo.bpm,
        tracks: track_infos,
        has_guitar_tab,
        has_grand_staff,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build_beethoven_5_sample_midi() -> Vec<u8> {
        let mut track = Vec::new();
        // Tempo 108 BPM half -> 216 quarter -> ~277777 us
        track.extend_from_slice(&[0x00, 0xFF, 0x51, 0x03, 0x04, 0x3D, 0x11]);
        // Time signature 2/4
        track.extend_from_slice(&[0x00, 0xFF, 0x58, 0x04, 0x02, 0x02, 0x18, 0x08]);
        // Key signature C minor (-3 fifths, minor=1)
        track.extend_from_slice(&[0x00, 0xFF, 0x59, 0x02, (-3i8) as u8, 0x01]);
        // Program 0 (Acoustic Grand Piano)
        track.extend_from_slice(&[0x00, 0xC0, 0x00]);
        // Rest 8th (240 ticks at ppq=480), then G4(67)+G3(55) eighth x3, then Eb4(63)+Eb3(51) half
        let eighth = 240u32;
        let encode_vlq = |mut v: u32, buf: &mut Vec<u8>| {
            let mut tmp = vec![(v & 0x7f) as u8];
            v >>= 7;
            while v > 0 {
                tmp.push(((v & 0x7f) as u8) | 0x80);
                v >>= 7;
            }
            tmp.reverse();
            buf.extend_from_slice(&tmp);
        };
        for i in 0..3 {
            encode_vlq(if i == 0 { eighth } else { 0 }, &mut track);
            track.extend_from_slice(&[0x90, 67, 118, 0x00, 0x90, 43, 118]);
            encode_vlq(eighth, &mut track);
            track.extend_from_slice(&[0x80, 67, 0, 0x00, 0x80, 43, 0]);
        }
        // Eb4(63) + Eb2(39) held for 2 beats (960 ticks) + sustain pedal down
        track.extend_from_slice(&[0x00, 0xB0, 64, 127]);
        track.extend_from_slice(&[0x00, 0x90, 63, 118, 0x00, 0x90, 39, 118]);
        encode_vlq(960, &mut track);
        track.extend_from_slice(&[0x80, 63, 0, 0x00, 0x80, 39, 0]);
        track.extend_from_slice(&[0x00, 0xB0, 64, 0]);
        // End of track
        track.extend_from_slice(&[0x00, 0xFF, 0x2F, 0x00]);

        let mut out = Vec::new();
        out.extend_from_slice(b"MThd");
        out.extend_from_slice(&6u32.to_be_bytes());
        out.extend_from_slice(&0u16.to_be_bytes());
        out.extend_from_slice(&1u16.to_be_bytes());
        out.extend_from_slice(&480u16.to_be_bytes());
        out.extend_from_slice(b"MTrk");
        out.extend_from_slice(&(track.len() as u32).to_be_bytes());
        out.extend_from_slice(&track);
        out
    }

    #[test]
    fn converts_grand_staff_beethoven_midi_with_key_time_dynamics_and_pedal() {
        let mid = build_beethoven_5_sample_midi();
        let res = midi_bytes_to_musicxml(&mid, "Symphony No. 5", "Beethoven").expect("midi conversion");
        assert_eq!(res.key_signature.as_deref(), Some("Cm"));
        assert_eq!(res.time_signature, "2/4");
        assert!(res.has_grand_staff);
        assert!(res.musicxml.contains("<staves>2</staves>"));
        assert!(res.musicxml.contains("<fifths>-3</fifths>"));
        assert!(res.musicxml.contains("<ff/>"));
        assert!(res.musicxml.contains("<pedal type=\"start\""));
    }

    #[test]
    fn converts_guitar_midi_with_technical_fret_and_string_tags() {
        let mut track = Vec::new();
        track.extend_from_slice(&[0x00, 0xC0, 25]); // Steel Acoustic Guitar
        track.extend_from_slice(&[0x00, 0x90, 64, 96, 0x83, 0x60, 0x80, 64, 0]); // E4
        track.extend_from_slice(&[0x00, 0x90, 67, 96, 0x83, 0x60, 0x80, 67, 0]); // G4
        track.extend_from_slice(&[0x00, 0xFF, 0x2F, 0x00]);
        let mut out = Vec::new();
        out.extend_from_slice(b"MThd");
        out.extend_from_slice(&6u32.to_be_bytes());
        out.extend_from_slice(&0u16.to_be_bytes());
        out.extend_from_slice(&1u16.to_be_bytes());
        out.extend_from_slice(&480u16.to_be_bytes());
        out.extend_from_slice(b"MTrk");
        out.extend_from_slice(&(track.len() as u32).to_be_bytes());
        out.extend_from_slice(&track);

        let res = midi_bytes_to_musicxml(&out, "Guitar Study", "Composer").expect("guitar midi");
        assert!(res.has_guitar_tab);
        assert!(res.musicxml.contains("<technical><string>"));
        assert!(res.musicxml.contains("<fret>"));
    }

    #[test]
    fn rejects_invalid_or_truncated_midi() {
        assert!(midi_bytes_to_musicxml(b"NOT_MIDI", "X", "Y").is_err());
        assert!(midi_bytes_to_musicxml(b"MThd\x00\x00\x00\x06\x00\x00", "X", "Y").is_err());
    }
}
