//! Optional read-only Windows WASAPI loopback FFT streamer for YouTube Embed playback.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, LazyLock, Mutex};
use tauri::{AppHandle, Emitter};

#[cfg(target_os = "windows")]
#[repr(C, packed(1))]
pub(crate) struct WaveFormatEx {
    pub(crate) w_format_tag: u16, pub(crate) n_channels: u16, pub(crate) n_samples_per_sec: u32,
    pub(crate) n_avg_bytes_per_sec: u32, pub(crate) n_block_align: u16, pub(crate) w_bits_per_sample: u16, pub(crate) cb_size: u16,
}

#[cfg(target_os = "windows")]
#[repr(C, packed(1))]
pub(crate) struct WaveFormatExtensible {
    pub(crate) format: WaveFormatEx, pub(crate) valid_bits_per_sample: u16,
    pub(crate) channel_mask: u32, pub(crate) sub_format: windows_core::GUID,
}

#[cfg(target_os = "windows")]
const _: () = {
    assert!(std::mem::size_of::<WaveFormatEx>() == 18);
    assert!(std::mem::size_of::<WaveFormatExtensible>() == 40);
    assert!(std::mem::offset_of!(WaveFormatExtensible, sub_format) == 24);
};

#[cfg(any(target_os = "windows", test))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SampleFmt { F32, I16, I24, I32 }

#[cfg(any(target_os = "windows", test))]
impl SampleFmt {
    #[inline] pub(crate) fn bytes_per_sample(self) -> usize { match self { Self::I16 => 2, Self::I24 => 3, Self::F32 | Self::I32 => 4 } }
}

#[cfg(any(target_os = "windows", test))]
pub(crate) fn decode_pcm_frames_to_mono_ring(bytes: &[u8], frames: usize, channels: usize, block_align: usize, fmt: SampleFmt, ring: &mut [f32; 128], ring_pos: &mut usize) {
    let (bps, ch) = (fmt.bytes_per_sample(), channels.max(1));
    let stride = block_align.max(ch.saturating_mul(bps));
    if frames == 0 || stride < ch.saturating_mul(bps) { return; }
    let max_frames = (bytes.len() / stride).min(frames);
    let sample_at = |o: usize| match fmt {
        SampleFmt::F32 => { let v = f32::from_le_bytes([bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]]); if v.is_finite() { v } else { 0.0 } }
        SampleFmt::I16 => i16::from_le_bytes([bytes[o], bytes[o + 1]]) as f32 / 32_768.0,
        SampleFmt::I24 => ((((bytes[o] as i32) << 8) | ((bytes[o + 1] as i32) << 16) | ((bytes[o + 2] as i32) << 24)) >> 8) as f32 / 8_388_608.0,
        SampleFmt::I32 => i32::from_le_bytes([bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]]) as f32 / 2_147_483_648.0,
    };
    let mono = |fi: usize| { let b = fi * stride; if ch >= 2 { (sample_at(b) + sample_at(b + bps)) * 0.5 } else { sample_at(b) } };
    let mut f = 0;
    while f < max_frames {
        let s = if f + 1 < max_frames { (mono(f) + mono(f + 1)) * 0.5 } else { mono(f) };
        ring[*ring_pos] = if s.is_finite() { s } else { 0.0 };
        *ring_pos = (*ring_pos + 1) & 127;
        f += 2;
    }
}

pub struct WinLoopbackFftController {
    running: Arc<AtomicBool>, generation: Arc<AtomicU64>, wake: Arc<(Mutex<u64>, Condvar)>,
    worker: Mutex<Option<std::thread::JoinHandle<()>>>, toggle_lock: Mutex<()>,
}

impl WinLoopbackFftController {
    pub fn new() -> Self {
        Self { running: Arc::new(AtomicBool::new(false)), generation: Arc::new(AtomicU64::new(0)), wake: Arc::new((Mutex::new(0), Condvar::new())), worker: Mutex::new(None), toggle_lock: Mutex::new(()) }
    }
    fn signal_wake(&self) {
        let (lock, cv) = &*self.wake;
        let mut seq = lock.lock().unwrap_or_else(|e| e.into_inner());
        *seq = seq.wrapping_add(1);
        cv.notify_all();
    }
    pub fn set_active(&self, active: bool, app: AppHandle) {
        let _guard = self.toggle_lock.lock().unwrap_or_else(|e| e.into_inner());
        if !active {
            self.generation.fetch_add(1, Ordering::SeqCst);
            let was = self.running.swap(false, Ordering::SeqCst);
            self.signal_wake();
            if was { let _ = app.emit("cadence://embed-fft", &[0u8; 64][..]); }
            return;
        }
        if self.running.load(Ordering::SeqCst) { return; }
        self.signal_wake();
        if let Some(prev) = self.worker.lock().unwrap_or_else(|e| e.into_inner()).take() { let _ = prev.join(); }
        let my_gen = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
        self.running.store(true, Ordering::SeqCst);
        #[cfg(target_os = "windows")]
        {
            let (flag, gen_arc, wake_arc) = (Arc::clone(&self.running), Arc::clone(&self.generation), Arc::clone(&self.wake));
            match std::thread::Builder::new().name("cadence-wasapi-fft".into()).spawn(move || run_wasapi_loopback(flag, gen_arc, wake_arc, my_gen, app)) {
                Ok(h) => *self.worker.lock().unwrap_or_else(|e| e.into_inner()) = Some(h),
                Err(_) if self.generation.load(Ordering::SeqCst) == my_gen => self.running.store(false, Ordering::SeqCst),
                Err(_) => {}
            }
        }
        #[cfg(not(target_os = "windows"))]
        { let _ = (app, my_gen); self.running.store(false, Ordering::SeqCst); }
    }
}

#[cfg(target_os = "windows")]
fn wait_interruptible(wake: &(Mutex<u64>, Condvar), running: &AtomicBool, generation: &AtomicU64, my_gen: u64, dur: std::time::Duration) {
    let (lock, cv) = wake;
    let g = lock.lock().unwrap_or_else(|e| e.into_inner());
    let start = *g;
    let _ = cv.wait_timeout_while(g, dur, |seq| *seq == start && running.load(Ordering::Relaxed) && generation.load(Ordering::SeqCst) == my_gen);
}

#[cfg(target_os = "windows")]
fn run_wasapi_loopback(running: Arc<AtomicBool>, generation: Arc<AtomicU64>, wake: Arc<(Mutex<u64>, Condvar)>, my_gen: u64, app: AppHandle) {
    use std::ffi::c_void;
    use std::ptr;
    use std::time::{Duration, Instant};
    use windows_core::GUID;
    use windows_sys::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED};

    let is_rec = |hr: i32| matches!(hr as u32, 0x8889_0004 | 0x8889_000F | 0x8889_0010);
    let is_active = || running.load(Ordering::Relaxed) && generation.load(Ordering::SeqCst) == my_gen;

    const CLSID_ENUM: GUID = GUID::from_u128(0xbcde0395_e52f_467c_8e3d_c4579291692e);
    const IID_ENUM: GUID = GUID::from_u128(0xa95664d2_9614_4f35_a746_de8db63617e6);
    const IID_AC: GUID = GUID::from_u128(0x1cb9ad4c_dbfa_4c32_b178_c2f568a703b2);
    const IID_CAP: GUID = GUID::from_u128(0xc8adbd64_e71e_48a0_a4de_185c395cd317);
    const SUB_FLT: GUID = GUID::from_u128(0x00000003_0000_0010_8000_00aa00389b71);
    const SUB_PCM: GUID = GUID::from_u128(0x00000001_0000_0010_8000_00aa00389b71);

    #[repr(C)] struct IUnkVtbl { _qi: *const c_void, _ar: *const c_void, release: unsafe extern "system" fn(*mut c_void) -> u32 }
    #[repr(C)] struct EnumVtbl { _b: IUnkVtbl, _e: *const c_void, get_def: unsafe extern "system" fn(*mut c_void, u32, u32, *mut *mut c_void) -> i32 }
    #[repr(C)] struct DevVtbl { _b: IUnkVtbl, activate: unsafe extern "system" fn(*mut c_void, *const GUID, u32, *mut c_void, *mut *mut c_void) -> i32 }
    #[repr(C)] struct AcVtbl {
        _b: IUnkVtbl, init: unsafe extern "system" fn(*mut c_void, u32, u32, i64, i64, *const WaveFormatEx, *const GUID) -> i32,
        _p1: [*const c_void; 4], get_mix: unsafe extern "system" fn(*mut c_void, *mut *mut WaveFormatEx) -> i32,
        _p2: *const c_void, start: unsafe extern "system" fn(*mut c_void) -> i32, stop: unsafe extern "system" fn(*mut c_void) -> i32,
        _p3: [*const c_void; 2], get_svc: unsafe extern "system" fn(*mut c_void, *const GUID, *mut *mut c_void) -> i32,
    }
    #[repr(C)] struct CapVtbl {
        _b: IUnkVtbl,
        get_buf: unsafe extern "system" fn(*mut c_void, *mut *const u8, *mut u32, *mut u32, *mut u64, *mut u64) -> i32,
        rel_buf: unsafe extern "system" fn(*mut c_void, u32) -> i32,
        next_pkt: unsafe extern "system" fn(*mut c_void, *mut u32) -> i32,
    }
    struct ComPtr(*mut c_void);
    impl Drop for ComPtr { fn drop(&mut self) { if !self.0.is_null() { unsafe { ((**(self.0 as *const *const IUnkVtbl)).release)(self.0); } } } }
    struct ComGuard(bool);
    impl Drop for ComGuard { fn drop(&mut self) { if self.0 { unsafe { CoUninitialize(); } } } }

    unsafe {
        let _com = ComGuard(CoInitializeEx(ptr::null(), COINIT_MULTITHREADED as u32) >= 0);
        let (mut fails, mut ring, mut ring_pos, mut smoothed, mut last_emit) = (0u32, [0.0f32; 128], 0usize, [0.0f32; 64], Instant::now());
        macro_rules! retry_or_break { () => {{ fails += 1; if fails >= 5 { break; } wait_interruptible(&wake, &running, &generation, my_gen, Duration::from_millis(350)); continue; }}; }

        while is_active() {
            let mut raw_enum = ptr::null_mut();
            if CoCreateInstance(&CLSID_ENUM as *const GUID as *const _, ptr::null_mut(), CLSCTX_ALL, &IID_ENUM as *const GUID as *const _, &mut raw_enum) < 0 || raw_enum.is_null() { break; }
            let enumerator = ComPtr(raw_enum);
            let mut raw_dev = ptr::null_mut();
            if ((**(enumerator.0 as *const *const EnumVtbl)).get_def)(enumerator.0, 0, 0, &mut raw_dev) < 0 || raw_dev.is_null() { retry_or_break!(); }
            drop(enumerator);
            let device = ComPtr(raw_dev);
            let mut raw_ac = ptr::null_mut();
            if ((**(device.0 as *const *const DevVtbl)).activate)(device.0, &IID_AC, CLSCTX_ALL, ptr::null_mut(), &mut raw_ac) < 0 || raw_ac.is_null() { retry_or_break!(); }
            drop(device);
            let ac = ComPtr(raw_ac);
            let ac_vtbl = *(ac.0 as *const *const AcVtbl);
            let mut mix_fmt: *mut WaveFormatEx = ptr::null_mut();
            if ((*ac_vtbl).get_mix)(ac.0, &mut mix_fmt) < 0 || mix_fmt.is_null() { retry_or_break!(); }
            let (tag, channels, bits, block_align, cb_size) = (
                ptr::read_unaligned(ptr::addr_of!((*mix_fmt).w_format_tag)),
                ptr::read_unaligned(ptr::addr_of!((*mix_fmt).n_channels)) as usize,
                ptr::read_unaligned(ptr::addr_of!((*mix_fmt).w_bits_per_sample)),
                ptr::read_unaligned(ptr::addr_of!((*mix_fmt).n_block_align)) as usize,
                ptr::read_unaligned(ptr::addr_of!((*mix_fmt).cb_size)),
            );
            let sub = if tag == 0xfffe && cb_size >= 22 { Some(ptr::read_unaligned(ptr::addr_of!((*(mix_fmt as *const WaveFormatExtensible)).sub_format))) } else { None };
            let sample_fmt = match (tag, bits, sub) {
                (3, 32, _) => Some(SampleFmt::F32),
                (0xfffe, 32, Some(s)) if s == SUB_FLT => Some(SampleFmt::F32),
                (1, 32, _) => Some(SampleFmt::I32),
                (0xfffe, 32, Some(s)) if s == SUB_PCM => Some(SampleFmt::I32),
                (1, 24, _) => Some(SampleFmt::I24),
                (0xfffe, 24, Some(s)) if s == SUB_PCM => Some(SampleFmt::I24),
                (1, 16, _) => Some(SampleFmt::I16),
                (0xfffe, 16, Some(s)) if s == SUB_PCM => Some(SampleFmt::I16),
                _ => None,
            }.filter(|sf| channels > 0 && channels.checked_mul(sf.bytes_per_sample()).map_or(false, |m| m > 0 && block_align >= m));
            let Some(sample_fmt) = sample_fmt else { CoTaskMemFree(mix_fmt as *const c_void); retry_or_break!(); };
            let hr_init = ((*ac_vtbl).init)(ac.0, 0, 0x0002_0000, 1_000_000, 0, mix_fmt, ptr::null());
            CoTaskMemFree(mix_fmt as *const c_void);
            if hr_init < 0 { retry_or_break!(); }
            let mut raw_cap = ptr::null_mut();
            if ((*ac_vtbl).get_svc)(ac.0, &IID_CAP, &mut raw_cap) < 0 || raw_cap.is_null() { retry_or_break!(); }
            let cap = ComPtr(raw_cap);
            if ((*ac_vtbl).start)(ac.0) < 0 { retry_or_break!(); }

            fails = 0;
            let cap_vtbl = *(cap.0 as *const *const CapVtbl);
            let (mut last_pkt, mut reopen) = (Instant::now(), false);
            while is_active() {
                let mut pkt_len = 0u32;
                let hr = ((*cap_vtbl).next_pkt)(cap.0, &mut pkt_len);
                if hr < 0 { reopen = is_rec(hr); break; }
                let mut got_audio = false;
                while pkt_len > 0 && is_active() {
                    let (mut ptr_b, mut frames, mut flags, mut dp, mut qp) = (ptr::null(), 0u32, 0u32, 0u64, 0u64);
                    let hr_b = ((*cap_vtbl).get_buf)(cap.0, &mut ptr_b, &mut frames, &mut flags, &mut dp, &mut qp);
                    if hr_b < 0 { reopen = is_rec(hr_b); break; }
                    got_audio = true;
                    let nf = frames as usize;
                    if (flags & 0x2) != 0 || ptr_b.is_null() || nf == 0 {
                        for _ in 0..(nf / 2).max(usize::from(nf > 0)).min(128) { ring[ring_pos] = 0.0; ring_pos = (ring_pos + 1) & 127; }
                    } else if let Some(blen) = nf.checked_mul(block_align) {
                        decode_pcm_frames_to_mono_ring(std::slice::from_raw_parts(ptr_b, blen), nf, channels, block_align, sample_fmt, &mut ring, &mut ring_pos);
                    }
                    let _ = ((*cap_vtbl).rel_buf)(cap.0, frames);
                    let hr_m = ((*cap_vtbl).next_pkt)(cap.0, &mut pkt_len);
                    if hr_m < 0 { reopen = is_rec(hr_m); break; }
                }
                if reopen { break; }
                if got_audio { last_pkt = Instant::now(); } else if last_pkt.elapsed() >= Duration::from_millis(80) { ring.fill(0.0); }
                if last_emit.elapsed() >= Duration::from_millis(42) {
                    last_emit = Instant::now();
                    let _ = app.emit("cadence://embed-fft", &compute_64_bins(&ring, ring_pos, &mut smoothed)[..]);
                }
                wait_interruptible(&wake, &running, &generation, my_gen, Duration::from_millis(16));
            }
            let _ = ((*ac_vtbl).stop)(ac.0);
            if !reopen { break; }
            ring.fill(0.0);
            retry_or_break!();
        }
        if generation.load(Ordering::SeqCst) == my_gen {
            running.store(false, Ordering::SeqCst);
            let _ = app.emit("cadence://embed-fft", &[0u8; 64][..]);
        }
    }
}

#[cfg(any(target_os = "windows", test))]
struct FftLut { hann: [f32; 128], bitrev: [u8; 128], tw_re: [f32; 128], tw_im: [f32; 128] }

#[cfg(any(target_os = "windows", test))]
static FFT_LUT: LazyLock<FftLut> = LazyLock::new(|| {
    let (mut hann, mut bitrev, mut tw_re, mut tw_im) = ([0.0f32; 128], [0u8; 128], [0.0f32; 128], [0.0f32; 128]);
    for i in 0..128 {
        hann[i] = 0.5 * (1.0 - ((2.0 * std::f32::consts::PI * i as f32) / 127.0).cos());
        bitrev[i] = (i as u8).reverse_bits() >> 1;
    }
    let mut half = 1usize;
    while half < 128 {
        let step = -std::f32::consts::PI / half as f32;
        for k in 0..half { let a = step * k as f32; tw_re[half + k] = a.cos(); tw_im[half + k] = a.sin(); }
        half <<= 1;
    }
    FftLut { hann, bitrev, tw_re, tw_im }
});

#[cfg(any(target_os = "windows", test))]
pub(crate) fn compute_64_bins(ring: &[f32; 128], ring_pos: usize, smoothed: &mut [f32; 64]) -> [u8; 64] {
    let lut = &*FFT_LUT;
    let (mut re, mut im) = ([0.0f32; 128], [0.0f32; 128]);
    for i in 0..128 { let s = ring[(ring_pos + i) & 127]; re[lut.bitrev[i] as usize] = if s.is_finite() { s * lut.hann[i] } else { 0.0 }; }
    let mut half = 1usize;
    while half < 128 {
        let step = half << 1;
        for i in (0..128).step_by(step) {
            for k in 0..half {
                let (wr, wi, ur, ui, xr, xi) = (lut.tw_re[half + k], lut.tw_im[half + k], re[i + k], im[i + k], re[i + k + half], im[i + k + half]);
                let (vr, vi) = (xr * wr - xi * wi, xr * wi + xi * wr);
                re[i + k] = ur + vr; im[i + k] = ui + vi; re[i + k + half] = ur - vr; im[i + k + half] = ui - vi;
            }
        }
        half = step;
    }
    let mut out = [0u8; 64];
    for k in 0..64 {
        let mag = (re[k] * re[k] + im[k] * im[k]).sqrt() * (1.0 / 32.0);
        let norm = ((20.0 * mag.max(1e-5).log10() + 92.0) * (1.0 / 68.0)).clamp(0.0, 1.0);
        let prev = if smoothed[k].is_finite() { smoothed[k].clamp(0.0, 1.0) } else { 0.0 };
        smoothed[k] = prev * 0.72 + norm * 0.28;
        out[k] = (smoothed[k] * 255.0).round() as u8;
    }
    out
}
