//! Pure-Rust Standard MIDI File (SMF 0/1) -> MusicXML 4.0 Quantizer & Grand-Staff Engraver.

use std::collections::BTreeMap;
use std::fmt::Write as _;

use crate::models::SheetMusicTrackInfo;
use crate::mxml::{
    begin_score, choose_fret, pitch_to_step_alter_octave, split_duration_units, write_metronome,
    write_pitch, write_staff_tuning, BASS_TUNING, GUITAR_TUNING,
};
use crate::text_util::xml_escape;

pub const MAX_MIDI_BYTES: usize = 2 * 1024 * 1024;
const MAX_TRACKS: usize = 16;
const MAX_EVENTS: usize = 100_000;
const MAX_MEASURES: usize = 240;
const DIVISIONS_PER_QUARTER: u32 = 12;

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

#[derive(Debug, Clone)] struct RawNote { start_tick: u64, end_tick: u64, pitch: u8, velocity: u8 }
#[derive(Debug, Clone)] struct RawTrack { name: String, program: u8, channel: u8, notes: Vec<RawNote>, pedals: Vec<(u64, bool)> }
#[derive(Clone)] struct QNote { start: u64, dur: u64, pitch: u8, vel: u8, staff: u8, tie_start: bool, tie_stop: bool }

struct Reader<'a> { data: &'a [u8], pos: usize }
impl<'a> Reader<'a> {
    fn new(data: &'a [u8]) -> Self { Self { data, pos: 0 } }
    fn remaining(&self) -> usize { self.data.len().saturating_sub(self.pos) }
    fn u8(&mut self) -> Option<u8> { let b = *self.data.get(self.pos)?; self.pos += 1; Some(b) }
    fn u16(&mut self) -> Option<u16> { Some(((self.u8()? as u16) << 8) | self.u8()? as u16) }
    fn u32(&mut self) -> Option<u32> {
        let b = self.bytes(4)?;
        Some(u32::from_be_bytes([b[0], b[1], b[2], b[3]]))
    }
    fn bytes(&mut self, n: usize) -> Option<&'a [u8]> {
        let end = self.pos.checked_add(n)?;
        if end > self.data.len() { return None; }
        let s = &self.data[self.pos..end]; self.pos = end; Some(s)
    }
    fn vlq(&mut self) -> Option<u32> {
        let mut val = 0u32;
        for _ in 0..4 {
            let b = self.u8()?;
            val = (val << 7) | (b & 0x7f) as u32;
            if (b & 0x80) == 0 { return Some(val); }
        }
        None
    }
}

fn gm_instrument(program: u8, channel: u8) -> (&'static str, bool, bool) {
    if channel == 9 { return ("Drums", false, false); }
    match program {
        0..=7 => ("Piano", true, false), 8..=15 => ("Chromatic Percussion", false, false),
        16..=23 => ("Organ", true, false), 24..=25 => ("Acoustic Guitar", false, true),
        26..=31 => ("Electric Guitar", false, true), 32..=39 => ("Bass", false, true),
        40..=43 => ("Strings", false, false), 44..=47 => ("Harp / Strings", true, false),
        48..=55 => ("Ensemble", true, false), 56..=63 => ("Brass", false, false),
        64..=71 => ("Reed / Sax", false, false), 72..=79 => ("Flute / Pipe", false, false),
        80..=87 => ("Synth Lead", false, false), 88..=95 => ("Synth Pad", true, false),
        _ => ("Melody", false, false),
    }
}

fn key_sig_label(fifths: i8, minor: bool) -> String {
    const MAJ: [&str; 15] = ["Cb","Gb","Db","Ab","Eb","Bb","F","C","G","D","A","E","B","F#","C#"];
    const MIN: [&str; 15] = ["Abm","Ebm","Bbm","Fm","Cm","Gm","Dm","Am","Em","Bm","F#m","C#m","G#m","D#m","A#m"];
    (if minor { MIN } else { MAJ })[(fifths.clamp(-7, 7) + 7) as usize].into()
}

fn velocity_dynamic(v: u8) -> &'static str {
    match v { 0..=35 => "pp", 36..=55 => "p", 56..=72 => "mp", 73..=92 => "mf", 93..=112 => "f", _ => "ff" }
}

fn emit_rests(xml: &mut String, units: u32, voice: &str, staff: Option<u8>) {
    for (len, typ, dot) in split_duration_units(units) {
        let _ = write!(xml, "      <note><rest/><duration>{len}</duration><voice>{voice}</voice><type>{typ}</type>");
        if dot { xml.push_str("<dot/>"); }
        if let Some(s) = staff { let _ = write!(xml, "<staff>{s}</staff>"); }
        xml.push_str("</note>\n");
    }
}

pub fn midi_bytes_to_musicxml(bytes: &[u8], title: &str, artist: &str) -> Result<ConvertedMidi, String> {
    if bytes.len() < 14 || bytes.len() > MAX_MIDI_BYTES { return Err("MIDI file size out of supported bounds.".into()); }
    let mut r = Reader::new(bytes);
    if r.bytes(4) != Some(b"MThd") { return Err("Invalid MIDI header (missing MThd).".into()); }
    let hdr_len = r.u32().ok_or("Truncated MIDI header")? as usize;
    if hdr_len < 6 { return Err("Invalid MIDI header length.".into()); }
    let _format = r.u16().ok_or("Missing MIDI format")?;
    let ntracks = r.u16().ok_or("Missing MIDI track count")? as usize;
    let division = r.u16().ok_or("Missing MIDI time division")?;
    if (division & 0x8000) != 0 || division == 0 { return Err("SMPTE MIDI timecode division is not supported.".into()); }
    let ppq = division as u64;
    if hdr_len > 6 { r.bytes(hdr_len - 6).ok_or("Truncated MIDI header extension")?; }

    let (mut time_sigs, mut key_sigs, mut tempos) = (Vec::new(), Vec::new(), Vec::new());
    let mut raw_tracks = Vec::new();
    let mut total_events = 0usize;

    for _ in 0..ntracks.min(64) {
        if r.remaining() < 8 { break; }
        let cid = r.bytes(4).ok_or("Truncated track header")?;
        let clen = r.u32().ok_or("Truncated track length")? as usize;
        let chunk = r.bytes(clen).ok_or("Truncated track chunk")?;
        if cid != b"MTrk" { continue; }
        let (mut tr, mut tick, mut running, mut track_name) = (Reader::new(chunk), 0u64, 0u8, String::new());
        let mut chan_program = [0u8; 16];
        let mut active: BTreeMap<(u8, u8), Vec<(u64, u8)>> = BTreeMap::new();
        let mut notes_by_chan: BTreeMap<u8, Vec<RawNote>> = BTreeMap::new();
        let mut pedals_by_chan: BTreeMap<u8, Vec<(u64, bool)>> = BTreeMap::new();

        let close_note = |active: &mut BTreeMap<(u8, u8), Vec<(u64, u8)>>, notes: &mut BTreeMap<u8, Vec<RawNote>>, ch: u8, pitch: u8, tick: u64| {
            if let Some(starts) = active.get_mut(&(ch, pitch)) {
                if !starts.is_empty() {
                    let (st, vel) = starts.remove(0);
                    notes.entry(ch).or_default().push(RawNote { start_tick: st, end_tick: tick.max(st + (ppq / 8).max(1)), pitch, velocity: vel });
                }
            }
        };

        while tr.remaining() > 0 && total_events < MAX_EVENTS {
            let Some(delta) = tr.vlq() else { break };
            tick = tick.saturating_add(delta as u64);
            total_events += 1;
            let Some(peek) = tr.data.get(tr.pos).copied() else { break };
            let status = if (peek & 0x80) != 0 { tr.pos += 1; if peek < 0xf0 { running = peek; } peek }
                else if running != 0 { running } else { break };
            match status {
                0x80..=0x8f => {
                    let (Some(p), Some(_)) = (tr.u8(), tr.u8()) else { break };
                    close_note(&mut active, &mut notes_by_chan, status & 0x0f, p & 0x7f, tick);
                }
                0x90..=0x9f => {
                    let (Some(p), Some(v)) = (tr.u8(), tr.u8()) else { break };
                    let (ch, pitch, vel) = (status & 0x0f, p & 0x7f, v & 0x7f);
                    if vel == 0 { close_note(&mut active, &mut notes_by_chan, ch, pitch, tick); }
                    else { active.entry((ch, pitch)).or_default().push((tick, vel)); }
                }
                0xa0..=0xaf | 0xe0..=0xef => { if tr.bytes(2).is_none() { break; } }
                0xb0..=0xbf => {
                    let (Some(cc), Some(val)) = (tr.u8(), tr.u8()) else { break };
                    if cc == 64 { pedals_by_chan.entry(status & 0x0f).or_default().push((tick, val >= 64)); }
                }
                0xc0..=0xcf => { let Some(prog) = tr.u8() else { break }; chan_program[(status & 0x0f) as usize] = prog; }
                0xd0..=0xdf => { if tr.u8().is_none() { break; } }
                0xf0 | 0xf7 => { let Some(l) = tr.vlq() else { break }; if tr.bytes(l as usize).is_none() { break; } }
                0xff => {
                    let (Some(mt), Some(l)) = (tr.u8(), tr.vlq()) else { break };
                    let Some(pl) = tr.bytes(l as usize) else { break };
                    match mt {
                        0x03 => { let s = String::from_utf8_lossy(pl).trim().to_string(); if !s.is_empty() && track_name.is_empty() { track_name = s; } }
                        0x2f => break,
                        0x51 if pl.len() >= 3 => {
                            let usec = ((pl[0] as u32) << 16) | ((pl[1] as u32) << 8) | pl[2] as u32;
                            if usec > 0 { tempos.push((60_000_000u32 / usec).clamp(32, 260) as u16); }
                        }
                        0x58 if pl.len() >= 2 => time_sigs.push((pl[0].clamp(1, 16), 1u8.checked_shl(pl[1].min(4) as u32).unwrap_or(4))),
                        0x59 if pl.len() >= 2 => key_sigs.push(((pl[0] as i8).clamp(-7, 7), pl[1] != 0)),
                        _ => {}
                    }
                }
                _ => break,
            }
        }
        for ((ch, pitch), starts) in active {
            for (st, vel) in starts {
                notes_by_chan.entry(ch).or_default().push(RawNote { start_tick: st, end_tick: tick.max(st + ppq / 2), pitch, velocity: vel });
            }
        }
        for (ch, mut notes) in notes_by_chan {
            if ch == 9 || notes.is_empty() { continue; }
            notes.sort_by_key(|n| (n.start_tick, n.pitch));
            let prog = chan_program[ch as usize];
            let name = if !track_name.is_empty() { track_name.clone() } else { gm_instrument(prog, ch).0.to_string() };
            raw_tracks.push(RawTrack { name, program: prog, channel: ch, notes, pedals: pedals_by_chan.remove(&ch).unwrap_or_default() });
        }
    }
    if raw_tracks.is_empty() { return Err("MIDI file contains no pitched musical tracks.".into()); }
    if raw_tracks.len() > MAX_TRACKS { raw_tracks.sort_by(|a, b| b.notes.len().cmp(&a.notes.len())); raw_tracks.truncate(MAX_TRACKS); }
    raw_tracks.sort_by(|a, b| {
        let sc = |t: &RawTrack| { let (_, g, f) = gm_instrument(t.program, t.channel); (if g { 50_000 } else if f { 30_000 } else { 0 }) + t.notes.len() };
        sc(b).cmp(&sc(a))
    });
    raw_tracks.truncate(8);

    let (ts_num, ts_den) = time_sigs.first().copied().unwrap_or((4, 4));
    let (ks_fifths, ks_minor) = key_sigs.first().copied().unwrap_or((0, false));
    let init_bpm = tempos.first().copied().unwrap_or(120);
    let prefer_flats = ks_fifths < 0;
    let to_units = |t: u64| (((t as f64) * (DIVISIONS_PER_QUARTER as f64) / (ppq as f64) / 3.0).round() as u64) * 3;
    let measure_units = (((ts_num as u64) * (DIVISIONS_PER_QUARTER as u64) * 4) / (ts_den as u64).max(1)).max(12);
    let max_end = raw_tracks.iter().flat_map(|t| t.notes.iter().map(|n| to_units(n.end_tick))).max().unwrap_or(measure_units);
    let total_measures = ((max_end + measure_units - 1) / measure_units).clamp(1, MAX_MEASURES as u64) as usize;

    let mut xml = begin_score(64 * 1024, title, artist);
    let (mut track_infos, mut has_guitar_tab, mut has_grand_staff) = (Vec::with_capacity(raw_tracks.len()), false, false);
    let mut is_bass_flags = Vec::with_capacity(raw_tracks.len());

    for (idx, rt) in raw_tracks.iter().enumerate() {
        let pid = format!("P{}", idx + 1);
        let (gm_name, grand_h, fret_h) = gm_instrument(rt.program, rt.channel);
        let min_p = rt.notes.iter().map(|n| n.pitch).min().unwrap_or(60);
        let max_p = rt.notes.iter().map(|n| n.pitch).max().unwrap_or(60);
        let wide = max_p.saturating_sub(min_p) >= 18 && min_p < 58 && max_p >= 62;
        let is_bass = matches!(rt.program, 32..=39) || max_p <= 56;
        let is_guitar = !is_bass && (fret_h || (!grand_h && !wide && min_p >= 40 && max_p <= 86));
        let is_grand = (grand_h || wide) && !is_bass && !fret_h;
        has_guitar_tab |= is_guitar || is_bass;
        has_grand_staff |= is_grand;
        is_bass_flags.push(is_bass);
        let clean_name = if rt.name.trim().is_empty() { gm_name.to_string() } else { rt.name.clone() };
        let _ = writeln!(xml, "    <score-part id=\"{pid}\"><part-name>{}</part-name><midi-instrument id=\"{pid}-I1\"><midi-channel>{}</midi-channel><midi-program>{}</midi-program></midi-instrument></score-part>", xml_escape(&clean_name), rt.channel as usize + 1, rt.program as usize + 1);
        track_infos.push(SheetMusicTrackInfo { index: idx, name: clean_name, instrument: gm_name.into(), is_grand_staff: is_grand, has_tab: is_guitar || is_bass });
    }
    xml.push_str("  </part-list>\n");

    for (idx, rt) in raw_tracks.iter().enumerate() {
        let info = &track_infos[idx];
        let is_bass = is_bass_flags[idx];
        let tuning: Option<&[u8]> = info.has_tab.then_some(if is_bass { &BASS_TUNING[..] } else { &GUITAR_TUNING[..] });
        let mut per_measure: Vec<Vec<QNote>> = vec![Vec::new(); total_measures];
        let mut split_pt = 60u8;
        let max_total = (total_measures as u64) * measure_units;

        for n in &rt.notes {
            let s0 = to_units(n.start_tick);
            if s0 >= max_total { continue; }
            let e_c = to_units(n.end_tick).max(s0 + 3).min(max_total);
            let staff = if info.is_grand_staff {
                if n.pitch < split_pt.saturating_sub(2) { split_pt = split_pt.saturating_sub(1).max(56); 2 }
                else if n.pitch >= split_pt.saturating_add(2) { split_pt = split_pt.saturating_add(1).min(64); 1 }
                else if n.pitch < 60 { 2 } else { 1 }
            } else { 1 };
            let (mut cur, mut first) = (s0, true);
            while cur < e_c {
                let m_idx = (cur / measure_units) as usize;
                if m_idx >= total_measures { break; }
                let seg_end = e_c.min(((m_idx as u64) + 1) * measure_units);
                if seg_end - cur >= 3 {
                    per_measure[m_idx].push(QNote { start: cur - (m_idx as u64) * measure_units, dur: seg_end - cur, pitch: n.pitch, vel: n.velocity, staff, tie_start: seg_end < e_c, tie_stop: !first });
                }
                cur = seg_end; first = false;
            }
        }
        let mut pedal_by_m: BTreeMap<usize, bool> = BTreeMap::new();
        for &(pt, down) in &rt.pedals {
            let m_idx = (to_units(pt) / measure_units) as usize;
            if m_idx < total_measures { pedal_by_m.entry(m_idx).or_insert(down); }
        }

        let _ = writeln!(xml, "  <part id=\"P{}\">", idx + 1);
        let (mut last_dyn, mut prev_fret) = ("", 3i32);

        for m_idx in 0..total_measures {
            let _ = writeln!(xml, "    <measure number=\"{}\">", m_idx + 1);
            if m_idx == 0 {
                let _ = write!(xml, "      <attributes><divisions>{DIVISIONS_PER_QUARTER}</divisions><key><fifths>{ks_fifths}</fifths><mode>{}</mode></key><time><beats>{ts_num}</beats><beat-type>{ts_den}</beat-type></time>", if ks_minor { "minor" } else { "major" });
                if info.is_grand_staff { xml.push_str("<staves>2</staves><clef number=\"1\"><sign>G</sign><line>2</line></clef><clef number=\"2\"><sign>F</sign><line>4</line></clef>"); }
                else if is_bass { xml.push_str("<clef><sign>F</sign><line>4</line></clef>"); }
                else { xml.push_str("<clef><sign>G</sign><line>2</line></clef>"); }
                if let Some(tun) = tuning { write_staff_tuning(&mut xml, tun); }
                xml.push_str("</attributes>\n");
                write_metronome(&mut xml, init_bpm);
            }
            let staves: &[u8] = if info.is_grand_staff { &[1, 2] } else { &[1] };
            for (s_pos, &staff_num) in staves.iter().enumerate() {
                if s_pos > 0 { let _ = writeln!(xml, "      <backup><duration>{measure_units}</duration></backup>"); }
                let mut by_start: BTreeMap<u64, Vec<&QNote>> = BTreeMap::new();
                for qn in &per_measure[m_idx] { if qn.staff == staff_num { by_start.entry(qn.start).or_default().push(qn); } }
                let (voice, staff_opt) = (if staff_num == 1 { "1" } else { "2" }, info.is_grand_staff.then_some(staff_num));
                if by_start.is_empty() { emit_rests(&mut xml, measure_units as u32, voice, staff_opt); continue; }
                let starts: Vec<u64> = by_start.keys().copied().collect();
                let mut cursor = 0u64;
                for (si, &start) in starts.iter().enumerate() {
                    if start > cursor { emit_rests(&mut xml, (start - cursor) as u32, voice, staff_opt); cursor = start; }
                    let max_slot = starts.get(si + 1).copied().unwrap_or(measure_units).saturating_sub(cursor).max(3);
                    let chord = &by_start[&start];
                    let segs = split_duration_units(chord.iter().map(|n| n.dur).min().unwrap_or(3).min(max_slot) as u32);
                    let emitted: u64 = segs.iter().map(|s| s.0 as u64).sum();
                    if staff_num == 1 {
                        let d = velocity_dynamic(chord[0].vel);
                        if d != last_dyn && (m_idx == 0 || si == 0) {
                            last_dyn = d;
                            let _ = writeln!(xml, "      <direction placement=\"below\"><direction-type><dynamics><{d}/></dynamics></direction-type>{}</direction>", if info.is_grand_staff { "<staff>1</staff>" } else { "" });
                        }
                    }
                    let mut uniq: Vec<&QNote> = Vec::with_capacity(chord.len().min(5));
                    for &qn in chord { if !uniq.iter().any(|u| u.pitch == qn.pitch) && uniq.len() < 5 { uniq.push(qn); } }
                    let hits_end = start.saturating_add(emitted) >= measure_units;
                    for (seg_idx, &(len, typ, dot)) in segs.iter().enumerate() {
                        let (st_seg, sp_seg, mut used_str) = (seg_idx + 1 < segs.len(), seg_idx > 0, 0u8);
                        for (ci, qn) in uniq.iter().enumerate() {
                            let (step, alter, oct) = pitch_to_step_alter_octave(qn.pitch, prefer_flats);
                            let (t_st, t_sp) = ((seg_idx + 1 == segs.len() && qn.tie_start && hits_end) || st_seg, (seg_idx == 0 && qn.tie_stop) || sp_seg);
                            xml.push_str("      <note>");
                            if ci > 0 { xml.push_str("<chord/>"); }
                            write_pitch(&mut xml, step, alter, oct);
                            let _ = write!(xml, "<duration>{len}</duration>");
                            if t_sp { xml.push_str("<tie type=\"stop\"/>"); }
                            if t_st { xml.push_str("<tie type=\"start\"/>"); }
                            let _ = write!(xml, "<voice>{voice}</voice><type>{typ}</type>");
                            if dot { xml.push_str("<dot/>"); }
                            if let Some(s) = staff_opt { let _ = write!(xml, "<staff>{s}</staff>"); }
                            let tech = tuning.and_then(|tun| {
                                let ch = choose_fret(qn.pitch, tun, prev_fret, used_str).or_else(|| choose_fret(qn.pitch, tun, prev_fret, 0))?;
                                if (1..=8).contains(&ch.0) { used_str |= 1u8 << (ch.0 - 1); }
                                prev_fret = ch.1 as i32;
                                Some(ch)
                            });
                            if t_st || t_sp || tech.is_some() {
                                xml.push_str("<notations>");
                                if t_sp { xml.push_str("<tied type=\"stop\"/>"); }
                                if t_st { xml.push_str("<tied type=\"start\"/>"); }
                                if let Some((sn, fn_)) = tech { let _ = write!(xml, "<technical><string>{sn}</string><fret>{fn_}</fret></technical>"); }
                                xml.push_str("</notations>");
                            }
                            xml.push_str("</note>\n");
                        }
                    }
                    cursor = cursor.saturating_add(emitted).min(measure_units);
                }
                if cursor < measure_units { emit_rests(&mut xml, (measure_units - cursor) as u32, voice, staff_opt); }
            }
            if info.is_grand_staff {
                if let Some(&down) = pedal_by_m.get(&m_idx) {
                    let _ = writeln!(xml, "      <direction placement=\"below\"><direction-type><pedal type=\"{}\" line=\"no\" sign=\"yes\"/></direction-type><staff>2</staff></direction>", if down { "start" } else { "stop" });
                }
            }
            xml.push_str("    </measure>\n");
        }
        xml.push_str("  </part>\n");
    }
    xml.push_str("</score-partwise>\n");
    Ok(ConvertedMidi { musicxml: xml, key_signature: Some(key_sig_label(ks_fifths, ks_minor)), time_signature: format!("{ts_num}/{ts_den}"), tempo_bpm: init_bpm, tracks: track_infos, has_guitar_tab, has_grand_staff })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn wrap_smf(track: &[u8]) -> Vec<u8> {
        let mut out = b"MThd\x00\x00\x00\x06\x00\x00\x00\x01\x01\xe0MTrk".to_vec();
        out.extend_from_slice(&(track.len() as u32).to_be_bytes());
        out.extend_from_slice(track);
        out
    }
    #[test]
    fn converts_grand_staff_beethoven_midi_with_key_time_dynamics_and_pedal() {
        let mut t = vec![0,0xFF,0x51,3,4,0x3D,0x11, 0,0xFF,0x58,4,2,2,24,8, 0,0xFF,0x59,2,(-3i8) as u8,1, 0,0xC0,0];
        for i in 0..3 {
            if i == 0 { t.extend_from_slice(&[0x81, 0x70]); } else { t.push(0); }
            t.extend_from_slice(&[0x90,67,118, 0,0x90,43,118, 0x81,0x70,0x80,67,0, 0,0x80,43,0]);
        }
        t.extend_from_slice(&[0,0xB0,64,127, 0,0x90,63,118, 0,0x90,39,118, 0x87,0x40,0x80,63,0, 0,0x80,39,0, 0,0xB0,64,0, 0,0xFF,0x2F,0]);
        let res = midi_bytes_to_musicxml(&wrap_smf(&t), "Symphony No. 5", "Beethoven").expect("midi conversion");
        assert_eq!((res.key_signature.as_deref(), res.time_signature.as_str(), res.has_grand_staff), (Some("Cm"), "2/4", true));
        for tok in ["<staves>2</staves>", "<fifths>-3</fifths>", "<ff/>", "<pedal type=\"start\""] { assert!(res.musicxml.contains(tok)); }
    }
    #[test]
    fn converts_guitar_midi_with_technical_fret_and_string_tags() {
        let t = [0,0xC0,25, 0,0x90,64,96, 0x83,0x60,0x80,64,0, 0,0x90,67,96, 0x83,0x60,0x80,67,0, 0,0xFF,0x2F,0];
        let res = midi_bytes_to_musicxml(&wrap_smf(&t), "Guitar Study", "Composer").expect("guitar midi");
        assert!(res.has_guitar_tab && res.musicxml.contains("<technical><string>") && res.musicxml.contains("<fret>"));
    }
    #[test]
    fn rejects_invalid_or_truncated_midi() {
        assert!(midi_bytes_to_musicxml(b"NOT_MIDI", "X", "Y").is_err());
        assert!(midi_bytes_to_musicxml(b"MThd\x00\x00\x00\x06\x00\x00", "X", "Y").is_err());
    }
}
