//! Optional read-only Windows WASAPI loopback FFT streamer for YouTube Embed playback.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, LazyLock, Mutex};
use tauri::{AppHandle, Emitter};

#[cfg(target_os = "windows")]
#[repr(C, packed(1))]
pub(crate) struct WaveFormatEx {
    pub(crate) w_format_tag: u16,
    pub(crate) n_channels: u16,
    pub(crate) n_samples_per_sec: u32,
    pub(crate) n_avg_bytes_per_sec: u32,
    pub(crate) n_block_align: u16,
    pub(crate) w_bits_per_sample: u16,
    pub(crate) cb_size: u16,
}

#[cfg(target_os = "windows")]
#[repr(C, packed(1))]
pub(crate) struct WaveFormatExtensible {
    pub(crate) format: WaveFormatEx,
    pub(crate) valid_bits_per_sample: u16,
    pub(crate) channel_mask: u32,
    pub(crate) sub_format: windows_core::GUID,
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
    #[inline]
    pub(crate) fn bytes_per_sample(self) -> usize {
        match self {
            SampleFmt::I16 => 2,
            SampleFmt::I24 => 3,
            SampleFmt::F32 | SampleFmt::I32 => 4,
        }
    }
}

/// Byte-safe PCM decoder with 2-tap anti-aliasing box filter prior to 2x decimation.
/// Eliminates unaligned raw-pointer casts and supports 16/24/32-bit PCM & 32-bit float DACs.
#[cfg(any(target_os = "windows", test))]
pub(crate) fn decode_pcm_frames_to_mono_ring(
    bytes: &[u8], frames: usize, channels: usize, block_align: usize,
    fmt: SampleFmt, ring: &mut [f32; 128], ring_pos: &mut usize,
) {
    let bps = fmt.bytes_per_sample();
    let ch = channels.max(1);
    let stride = block_align.max(ch.saturating_mul(bps));
    if frames == 0 || stride < ch.saturating_mul(bps) { return; }
    let max_frames = (bytes.len() / stride).min(frames);
    let read_sample = |off: usize| -> f32 {
        match fmt {
            SampleFmt::F32 => {
                let v = f32::from_le_bytes([bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]]);
                if v.is_finite() { v } else { 0.0 }
            }
            SampleFmt::I16 => i16::from_le_bytes([bytes[off], bytes[off + 1]]) as f32 / 32_768.0,
            SampleFmt::I24 => {
                // Sign-extend 24-bit signed little-endian integer into i32
                let raw = ((bytes[off] as i32) << 8)
                    | ((bytes[off + 1] as i32) << 16)
                    | ((bytes[off + 2] as i32) << 24);
                (raw >> 8) as f32 / 8_388_608.0
            }
            SampleFmt::I32 => i32::from_le_bytes([bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]]) as f32 / 2_147_483_648.0,
        }
    };
    let read_frame_mono = |frame_idx: usize| -> f32 {
        let base = frame_idx * stride;
        if ch >= 2 {
            (read_sample(base) + read_sample(base + bps)) * 0.5
        } else {
            read_sample(base)
        }
    };
    let mut f = 0usize;
    while f < max_frames {
        let s0 = read_frame_mono(f);
        let sample = if f + 1 < max_frames { (s0 + read_frame_mono(f + 1)) * 0.5 } else { s0 };
        ring[*ring_pos] = if sample.is_finite() { sample } else { 0.0 };
        *ring_pos = (*ring_pos + 1) & 127;
        f += 2;
    }
}

pub struct WinLoopbackFftController {
    running: Arc<AtomicBool>,
    generation: Arc<AtomicU64>,
    wake: Arc<(Mutex<u64>, Condvar)>,
    worker: Mutex<Option<std::thread::JoinHandle<()>>>,
    toggle_lock: Mutex<()>,
}

impl WinLoopbackFftController {
    pub fn new() -> Self {
        Self {
            running: Arc::new(AtomicBool::new(false)),
            generation: Arc::new(AtomicU64::new(0)),
            wake: Arc::new((Mutex::new(0), Condvar::new())),
            worker: Mutex::new(None),
            toggle_lock: Mutex::new(()),
        }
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
            let was_running = self.running.swap(false, Ordering::SeqCst);
            self.signal_wake();
            if was_running {
                let _ = app.emit("cadence://embed-fft", &[0u8; 64][..]);
            }
            return;
        }
        if self.running.load(Ordering::SeqCst) { return; }
        self.signal_wake();
        // Join any exiting capture thread before starting a new WASAPI session (prevents concurrent capture overlap).
        if let Some(prev) = self.worker.lock().unwrap_or_else(|e| e.into_inner()).take() {
            let _ = prev.join();
        }
        let my_gen = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
        self.running.store(true, Ordering::SeqCst);
        #[cfg(target_os = "windows")]
        {
            let flag = Arc::clone(&self.running);
            let gen_arc = Arc::clone(&self.generation);
            let wake_arc = Arc::clone(&self.wake);
            match std::thread::Builder::new()
                .name("cadence-wasapi-fft".into())
                .spawn(move || run_wasapi_loopback(flag, gen_arc, wake_arc, my_gen, app))
            {
                Ok(handle) => {
                    *self.worker.lock().unwrap_or_else(|e| e.into_inner()) = Some(handle);
                }
                Err(_) => {
                    if self.generation.load(Ordering::SeqCst) == my_gen {
                        self.running.store(false, Ordering::SeqCst);
                    }
                }
            }
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = (app, my_gen);
            self.running.store(false, Ordering::SeqCst);
        }
    }
}

#[cfg(target_os = "windows")]
fn wait_interruptible(
    wake: &(Mutex<u64>, Condvar),
    running: &AtomicBool,
    generation: &AtomicU64,
    my_gen: u64,
    dur: std::time::Duration,
) {
    let (lock, cv) = wake;
    let guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    let start_seq = *guard;
    let _ = cv.wait_timeout_while(guard, dur, |seq| {
        *seq == start_seq && running.load(Ordering::Relaxed) && generation.load(Ordering::SeqCst) == my_gen
    });
}

#[cfg(target_os = "windows")]
fn run_wasapi_loopback(
    running: Arc<AtomicBool>,
    generation: Arc<AtomicU64>,
    wake: Arc<(Mutex<u64>, Condvar)>,
    my_gen: u64,
    app: AppHandle,
) {
    use std::ffi::c_void;
    use std::ptr;
    use std::time::{Duration, Instant};
    use windows_core::GUID;
    use windows_sys::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED,
    };

    const AUDCLNT_E_DEVICE_INVALIDATED: i32 = 0x8889_0004_u32 as i32;
    const AUDCLNT_E_ENDPOINT_CREATE_FAILED: i32 = 0x8889_000F_u32 as i32;
    const AUDCLNT_E_SERVICE_NOT_RUNNING: i32 = 0x8889_0010_u32 as i32;
    let is_recoverable_hr = |hr: i32| matches!(
        hr,
        AUDCLNT_E_DEVICE_INVALIDATED | AUDCLNT_E_ENDPOINT_CREATE_FAILED | AUDCLNT_E_SERVICE_NOT_RUNNING
    );
    let is_active = || running.load(Ordering::Relaxed) && generation.load(Ordering::SeqCst) == my_gen;

    const CLSID_MM_DEVICE_ENUMERATOR: GUID = GUID::from_u128(0xbcde0395_e52f_467c_8e3d_c4579291692e);
    const IID_IMM_DEVICE_ENUMERATOR: GUID = GUID::from_u128(0xa95664d2_9614_4f35_a746_de8db63617e6);
    const IID_IAUDIO_CLIENT: GUID = GUID::from_u128(0x1cb9ad4c_dbfa_4c32_b178_c2f568a703b2);
    const IID_IAUDIO_CAPTURE_CLIENT: GUID = GUID::from_u128(0xc8adbd64_e71e_48a0_a4de_185c395cd317);
    const SUBFORMAT_IEEE_FLOAT: GUID = GUID::from_u128(0x00000003_0000_0010_8000_00aa00389b71);
    const SUBFORMAT_PCM: GUID = GUID::from_u128(0x00000001_0000_0010_8000_00aa00389b71);

    #[repr(C)]
    struct IUnknownVtbl {
        qi: unsafe extern "system" fn(*mut c_void, *const GUID, *mut *mut c_void) -> i32,
        add_ref: unsafe extern "system" fn(*mut c_void) -> u32,
        release: unsafe extern "system" fn(*mut c_void) -> u32,
    }
    #[repr(C)]
    struct EnumVtbl {
        base: IUnknownVtbl,
        _enum: unsafe extern "system" fn(*mut c_void, u32, u32, *mut *mut c_void) -> i32,
        get_default: unsafe extern "system" fn(*mut c_void, u32, u32, *mut *mut c_void) -> i32,
    }
    #[repr(C)]
    struct DevVtbl {
        base: IUnknownVtbl,
        activate: unsafe extern "system" fn(*mut c_void, *const GUID, u32, *mut c_void, *mut *mut c_void) -> i32,
    }
    #[repr(C)]
    struct ClientVtbl {
        base: IUnknownVtbl,
        init: unsafe extern "system" fn(*mut c_void, u32, u32, i64, i64, *const WaveFormatEx, *const GUID) -> i32,
        _buf_sz: *const c_void, _lat: *const c_void, _pad: *const c_void, _sup: *const c_void,
        get_mix: unsafe extern "system" fn(*mut c_void, *mut *mut WaveFormatEx) -> i32,
        _per: *const c_void,
        start: unsafe extern "system" fn(*mut c_void) -> i32,
        stop: unsafe extern "system" fn(*mut c_void) -> i32,
        _rst: *const c_void, _ev: *const c_void,
        get_svc: unsafe extern "system" fn(*mut c_void, *const GUID, *mut *mut c_void) -> i32,
    }
    #[repr(C)]
    struct CapVtbl {
        base: IUnknownVtbl,
        get_buf: unsafe extern "system" fn(*mut c_void, *mut *const u8, *mut u32, *mut u32, *mut u64, *mut u64) -> i32,
        rel_buf: unsafe extern "system" fn(*mut c_void, u32) -> i32,
        next_pkt: unsafe extern "system" fn(*mut c_void, *mut u32) -> i32,
    }

    struct ComPtr(*mut c_void);
    impl Drop for ComPtr {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { ((**(self.0 as *const *const IUnknownVtbl)).release)(self.0); }
            }
        }
    }
    struct ComGuard(bool);
    impl Drop for ComGuard {
        fn drop(&mut self) { if self.0 { unsafe { CoUninitialize(); } } }
    }

    unsafe {
        let _com = ComGuard(CoInitializeEx(ptr::null(), COINIT_MULTITHREADED as u32) >= 0);
        let mut init_failures = 0u32;
        let (mut ring, mut ring_pos, mut smoothed, mut last_emit) = ([0.0f32; 128], 0usize, [0.0f32; 64], Instant::now());

        while is_active() {
            let mut raw_enum = ptr::null_mut();
            if CoCreateInstance(&CLSID_MM_DEVICE_ENUMERATOR as *const GUID as *const _, ptr::null_mut(), CLSCTX_ALL, &IID_IMM_DEVICE_ENUMERATOR as *const GUID as *const _, &mut raw_enum) < 0 || raw_enum.is_null() {
                break;
            }
            let enumerator = ComPtr(raw_enum);
            let mut raw_dev = ptr::null_mut();
            if ((**(enumerator.0 as *const *const EnumVtbl)).get_default)(enumerator.0, 0, 0, &mut raw_dev) < 0 || raw_dev.is_null() {
                init_failures += 1;
                if init_failures >= 5 { break; }
                wait_interruptible(&wake, &running, &generation, my_gen, Duration::from_millis(350));
                continue;
            }
            drop(enumerator);
            let device = ComPtr(raw_dev);
            let mut raw_ac = ptr::null_mut();
            if ((**(device.0 as *const *const DevVtbl)).activate)(device.0, &IID_IAUDIO_CLIENT, CLSCTX_ALL, ptr::null_mut(), &mut raw_ac) < 0 || raw_ac.is_null() {
                init_failures += 1;
                if init_failures >= 5 { break; }
                wait_interruptible(&wake, &running, &generation, my_gen, Duration::from_millis(350));
                continue;
            }
            drop(device);
            let audio_client = ComPtr(raw_ac);
            let ac_vtbl = *(audio_client.0 as *const *const ClientVtbl);
            let mut mix_fmt: *mut WaveFormatEx = ptr::null_mut();
            if ((*ac_vtbl).get_mix)(audio_client.0, &mut mix_fmt) < 0 || mix_fmt.is_null() {
                init_failures += 1;
                if init_failures >= 5 { break; }
                wait_interruptible(&wake, &running, &generation, my_gen, Duration::from_millis(350));
                continue;
            }
            let (fmt_tag, channels, bits, block_align, cb_size) = (
                ptr::read_unaligned(ptr::addr_of!((*mix_fmt).w_format_tag)),
                ptr::read_unaligned(ptr::addr_of!((*mix_fmt).n_channels)) as usize,
                ptr::read_unaligned(ptr::addr_of!((*mix_fmt).w_bits_per_sample)),
                ptr::read_unaligned(ptr::addr_of!((*mix_fmt).n_block_align)) as usize,
                ptr::read_unaligned(ptr::addr_of!((*mix_fmt).cb_size)),
            );
            // Inspect WAVEFORMATEXTENSIBLE SubFormat GUID via unaligned read BEFORE initializing IAudioClient.
            let sample_fmt = match (fmt_tag, bits) {
                (3, 32) => Some(SampleFmt::F32),
                (1, 16) => Some(SampleFmt::I16),
                (1, 24) => Some(SampleFmt::I24),
                (1, 32) => Some(SampleFmt::I32),
                (0xfffe, 32) if cb_size >= 22 => {
                    let sub = ptr::read_unaligned(ptr::addr_of!((*(mix_fmt as *const WaveFormatExtensible)).sub_format));
                    if sub == SUBFORMAT_IEEE_FLOAT { Some(SampleFmt::F32) }
                    else if sub == SUBFORMAT_PCM { Some(SampleFmt::I32) }
                    else { None }
                }
                (0xfffe, 24) if cb_size >= 22 => {
                    let sub = ptr::read_unaligned(ptr::addr_of!((*(mix_fmt as *const WaveFormatExtensible)).sub_format));
                    if sub == SUBFORMAT_PCM { Some(SampleFmt::I24) } else { None }
                }
                (0xfffe, 16) if cb_size >= 22 => {
                    let sub = ptr::read_unaligned(ptr::addr_of!((*(mix_fmt as *const WaveFormatExtensible)).sub_format));
                    if sub == SUBFORMAT_PCM { Some(SampleFmt::I16) } else { None }
                }
                _ => None,
            };
            let min_align = sample_fmt.and_then(|sf| channels.checked_mul(sf.bytes_per_sample()));
            let Some(sample_fmt) = sample_fmt.filter(|_| channels > 0 && min_align.map_or(false, |m| m > 0 && block_align >= m)) else {
                CoTaskMemFree(mix_fmt as *const c_void);
                init_failures += 1;
                if init_failures >= 5 { break; }
                wait_interruptible(&wake, &running, &generation, my_gen, Duration::from_millis(350));
                continue;
            };
            let hr_init = ((*ac_vtbl).init)(audio_client.0, 0, 0x0002_0000, 1_000_000, 0, mix_fmt, ptr::null());
            CoTaskMemFree(mix_fmt as *const c_void);
            if hr_init < 0 {
                init_failures += 1;
                if init_failures >= 5 { break; }
                wait_interruptible(&wake, &running, &generation, my_gen, Duration::from_millis(350));
                continue;
            }
            let mut raw_cap = ptr::null_mut();
            if ((*ac_vtbl).get_svc)(audio_client.0, &IID_IAUDIO_CAPTURE_CLIENT, &mut raw_cap) < 0 || raw_cap.is_null() {
                init_failures += 1;
                if init_failures >= 5 { break; }
                wait_interruptible(&wake, &running, &generation, my_gen, Duration::from_millis(350));
                continue;
            }
            let capture = ComPtr(raw_cap);
            if ((*ac_vtbl).start)(audio_client.0) < 0 {
                init_failures += 1;
                if init_failures >= 5 { break; }
                wait_interruptible(&wake, &running, &generation, my_gen, Duration::from_millis(350));
                continue;
            }

            init_failures = 0;
            let cap_vtbl = *(capture.0 as *const *const CapVtbl);
            let mut last_packet_at = Instant::now();
            let mut should_reopen = false;

            while is_active() {
                let mut pkt_len = 0u32;
                let hr_next = ((*cap_vtbl).next_pkt)(capture.0, &mut pkt_len);
                if hr_next < 0 {
                    should_reopen = is_recoverable_hr(hr_next);
                    break;
                }
                let mut got_audio = false;
                while pkt_len > 0 && is_active() {
                    let (mut data_ptr, mut frames, mut flags, mut dev_pos, mut qpc_pos) = (ptr::null(), 0u32, 0u32, 0u64, 0u64);
                    let hr_buf = ((*cap_vtbl).get_buf)(capture.0, &mut data_ptr, &mut frames, &mut flags, &mut dev_pos, &mut qpc_pos);
                    if hr_buf < 0 {
                        should_reopen = is_recoverable_hr(hr_buf);
                        break;
                    }
                    got_audio = true;
                    let nf = frames as usize;
                    if (flags & 0x2) != 0 || data_ptr.is_null() || nf == 0 {
                        for _ in 0..(nf / 2).max(usize::from(nf > 0)).min(128) { ring[ring_pos] = 0.0; ring_pos = (ring_pos + 1) & 127; }
                    } else {
                        if let Some(byte_len) = nf.checked_mul(block_align) {
                            let raw_bytes = std::slice::from_raw_parts(data_ptr, byte_len);
                            decode_pcm_frames_to_mono_ring(raw_bytes, nf, channels, block_align, sample_fmt, &mut ring, &mut ring_pos);
                        }
                    }
                    let _ = ((*cap_vtbl).rel_buf)(capture.0, frames);
                    let hr_more = ((*cap_vtbl).next_pkt)(capture.0, &mut pkt_len);
                    if hr_more < 0 {
                        should_reopen = is_recoverable_hr(hr_more);
                        break;
                    }
                }
                if should_reopen { break; }
                if got_audio {
                    last_packet_at = Instant::now();
                } else if last_packet_at.elapsed() >= Duration::from_millis(80) {
                    // Silence / paused audio: decay ring to zero so FFT bins never freeze non-zero
                    ring.fill(0.0);
                }
                if last_emit.elapsed() >= Duration::from_millis(42) {
                    last_emit = Instant::now();
                    let bins = compute_64_bins(&ring, ring_pos, &mut smoothed);
                    let _ = app.emit("cadence://embed-fft", &bins[..]);
                }
                std::thread::sleep(Duration::from_millis(16));
            }
            let _ = ((*ac_vtbl).stop)(audio_client.0);
            if !should_reopen { break; }
            init_failures += 1;
            if init_failures >= 5 { break; }
            ring.fill(0.0);
            wait_interruptible(&wake, &running, &generation, my_gen, Duration::from_millis(350));
        }
        if generation.load(Ordering::SeqCst) == my_gen {
            running.store(false, Ordering::SeqCst);
            let _ = app.emit("cadence://embed-fft", &[0u8; 64][..]);
        }
    }
}

#[cfg(any(target_os = "windows", test))]
struct FftLut {
    hann: [f32; 128],
    bitrev: [u8; 128],
    tw_re: [f32; 128],
    tw_im: [f32; 128],
}

#[cfg(any(target_os = "windows", test))]
static FFT_LUT: LazyLock<FftLut> = LazyLock::new(|| {
    let mut hann = [0.0f32; 128];
    let mut bitrev = [0u8; 128];
    for i in 0..128 {
        hann[i] = 0.5 * (1.0 - ((2.0 * std::f32::consts::PI * i as f32) / 127.0).cos());
        bitrev[i] = (i as u8).reverse_bits() >> 1;
    }
    let (mut tw_re, mut tw_im) = ([0.0f32; 128], [0.0f32; 128]);
    let mut half = 1usize;
    while half < 128 {
        let step = -std::f32::consts::PI / (half as f32);
        for k in 0..half {
            let ang = step * k as f32;
            tw_re[half + k] = ang.cos();
            tw_im[half + k] = ang.sin();
        }
        half <<= 1;
    }
    FftLut { hann, bitrev, tw_re, tw_im }
});

#[cfg(any(target_os = "windows", test))]
pub(crate) fn compute_64_bins(ring: &[f32; 128], ring_pos: usize, smoothed: &mut [f32; 64]) -> [u8; 64] {
    let lut = &*FFT_LUT;
    let mut re = [0.0f32; 128];
    let mut im = [0.0f32; 128];
    // Window + bit-reversal scatter in one pass (zero cos/sin per tick!)
    for i in 0..128 {
        let s = ring[(ring_pos + i) & 127];
        re[lut.bitrev[i] as usize] = if s.is_finite() { s * lut.hann[i] } else { 0.0 };
    }
    let mut half = 1usize;
    while half < 128 {
        let step = half << 1;
        for i in (0..128).step_by(step) {
            for k in 0..half {
                let (w_re, w_im) = (lut.tw_re[half + k], lut.tw_im[half + k]);
                let (u_re, u_im) = (re[i + k], im[i + k]);
                let (x_re, x_im) = (re[i + k + half], im[i + k + half]);
                let v_re = x_re * w_re - x_im * w_im;
                let v_im = x_re * w_im + x_im * w_re;
                re[i + k] = u_re + v_re;
                im[i + k] = u_im + v_im;
                re[i + k + half] = u_re - v_re;
                im[i + k + half] = u_im - v_im;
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
