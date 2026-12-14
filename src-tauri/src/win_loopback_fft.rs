//! Optional read-only Windows WASAPI loopback FFT streamer for YouTube Embed playback.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock};
use tauri::{AppHandle, Emitter};

pub struct WinLoopbackFftController {
    running: Arc<AtomicBool>,
}

impl WinLoopbackFftController {
    pub fn new() -> Self { Self { running: Arc::new(AtomicBool::new(false)) } }

    pub fn set_active(&self, active: bool, app: AppHandle) {
        if !active { self.running.store(false, Ordering::SeqCst); return; }
        if self.running.swap(true, Ordering::SeqCst) { return; }
        #[cfg(target_os = "windows")]
        {
            let flag = Arc::clone(&self.running);
            let _ = std::thread::Builder::new().name("cadence-wasapi-fft".into()).spawn(move || run_wasapi_loopback(flag, app));
        }
        #[cfg(not(target_os = "windows"))]
        { let _ = app; self.running.store(false, Ordering::SeqCst); }
    }
}

#[cfg(target_os = "windows")]
fn run_wasapi_loopback(running: Arc<AtomicBool>, app: AppHandle) {
    use std::ffi::c_void;
    use std::ptr;
    use std::time::{Duration, Instant};
    use windows_core::GUID;
    use windows_sys::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED,
    };

    const CLSID_MM_DEVICE_ENUMERATOR: GUID = GUID::from_u128(0xbcde0395_e52f_467c_8e3d_c4579291692e);
    const IID_IMM_DEVICE_ENUMERATOR: GUID = GUID::from_u128(0xa95664d2_9614_4f35_a746_de8db63617e6);
    const IID_IAUDIO_CLIENT: GUID = GUID::from_u128(0x1cb9ad4c_dbfa_4c32_b178_c2f568a703b2);
    const IID_IAUDIO_CAPTURE_CLIENT: GUID = GUID::from_u128(0xc8adbd64_e71e_48a0_a4de_185c395cd317);
    const SUBFORMAT_IEEE_FLOAT: GUID = GUID::from_u128(0x00000003_0000_0010_8000_00aa00389b71);
    const SUBFORMAT_PCM: GUID = GUID::from_u128(0x00000001_0000_0010_8000_00aa00389b71);

    #[repr(C)]
    struct WaveFormatEx {
        w_format_tag: u16, n_channels: u16, n_samples_per_sec: u32,
        n_avg_bytes_per_sec: u32, n_block_align: u16, w_bits_per_sample: u16, cb_size: u16,
    }
    #[repr(C)]
    struct WaveFormatExtensible {
        format: WaveFormatEx, valid_bits_per_sample: u16, channel_mask: u32, sub_format: GUID,
    }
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

    #[derive(Clone, Copy)]
    enum SampleFmt { F32, I16, I32 }

    unsafe {
        let _com = ComGuard(CoInitializeEx(ptr::null(), COINIT_MULTITHREADED as u32) >= 0);
        let mut raw_enum = ptr::null_mut();
        if CoCreateInstance(&CLSID_MM_DEVICE_ENUMERATOR as *const GUID as *const _, ptr::null_mut(), CLSCTX_ALL, &IID_IMM_DEVICE_ENUMERATOR as *const GUID as *const _, &mut raw_enum) < 0 || raw_enum.is_null() {
            running.store(false, Ordering::SeqCst); return;
        }
        let enumerator = ComPtr(raw_enum);
        let mut raw_dev = ptr::null_mut();
        if ((**(enumerator.0 as *const *const EnumVtbl)).get_default)(enumerator.0, 0, 0, &mut raw_dev) < 0 || raw_dev.is_null() {
            running.store(false, Ordering::SeqCst); return;
        }
        drop(enumerator);
        let device = ComPtr(raw_dev);
        let mut raw_ac = ptr::null_mut();
        if ((**(device.0 as *const *const DevVtbl)).activate)(device.0, &IID_IAUDIO_CLIENT, CLSCTX_ALL, ptr::null_mut(), &mut raw_ac) < 0 || raw_ac.is_null() {
            running.store(false, Ordering::SeqCst); return;
        }
        drop(device);
        let audio_client = ComPtr(raw_ac);
        let ac_vtbl = *(audio_client.0 as *const *const ClientVtbl);
        let mut mix_fmt: *mut WaveFormatEx = ptr::null_mut();
        if ((*ac_vtbl).get_mix)(audio_client.0, &mut mix_fmt) < 0 || mix_fmt.is_null() {
            running.store(false, Ordering::SeqCst); return;
        }
        let (fmt_tag, channels, bits, cb_size) = ((*mix_fmt).w_format_tag, ((*mix_fmt).n_channels as usize).max(1), (*mix_fmt).w_bits_per_sample, (*mix_fmt).cb_size);
        // Inspect WAVEFORMATEXTENSIBLE SubFormat GUID so 32-bit integer PCM is never misread as f32
        let sample_fmt = match (fmt_tag, bits) {
            (3, 32) => Some(SampleFmt::F32),
            (1, 16) => Some(SampleFmt::I16),
            (1, 32) => Some(SampleFmt::I32),
            (0xfffe, 32) if cb_size >= 22 => {
                let sub = (*(mix_fmt as *const WaveFormatExtensible)).sub_format;
                if sub == SUBFORMAT_IEEE_FLOAT { Some(SampleFmt::F32) }
                else if sub == SUBFORMAT_PCM { Some(SampleFmt::I32) }
                else { None }
            }
            (0xfffe, 16) if cb_size >= 22 => {
                if (*(mix_fmt as *const WaveFormatExtensible)).sub_format == SUBFORMAT_PCM { Some(SampleFmt::I16) } else { None }
            }
            _ => None,
        };
        let hr_init = ((*ac_vtbl).init)(audio_client.0, 0, 0x0002_0000, 1_000_000, 0, mix_fmt, ptr::null());
        CoTaskMemFree(mix_fmt as *const c_void);
        let Some(sample_fmt) = sample_fmt.filter(|_| hr_init >= 0) else {
            running.store(false, Ordering::SeqCst); return;
        };
        let mut raw_cap = ptr::null_mut();
        if ((*ac_vtbl).get_svc)(audio_client.0, &IID_IAUDIO_CAPTURE_CLIENT, &mut raw_cap) < 0 || raw_cap.is_null() {
            running.store(false, Ordering::SeqCst); return;
        }
        let capture = ComPtr(raw_cap);
        if ((*ac_vtbl).start)(audio_client.0) < 0 { running.store(false, Ordering::SeqCst); return; }

        let cap_vtbl = *(capture.0 as *const *const CapVtbl);
        let (mut ring, mut ring_pos, mut smoothed, mut last_emit) = ([0.0f32; 128], 0usize, [0.0f32; 64], Instant::now());
        while running.load(Ordering::Relaxed) {
            let mut pkt_len = 0u32;
            if ((*cap_vtbl).next_pkt)(capture.0, &mut pkt_len) < 0 { break; }
            while pkt_len > 0 && running.load(Ordering::Relaxed) {
                let (mut data_ptr, mut frames, mut flags, mut dev_pos, mut qpc_pos) = (ptr::null(), 0u32, 0u32, 0u64, 0u64);
                if ((*cap_vtbl).get_buf)(capture.0, &mut data_ptr, &mut frames, &mut flags, &mut dev_pos, &mut qpc_pos) < 0 { break; }
                let nf = frames as usize;
                if (flags & 0x2) != 0 || data_ptr.is_null() {
                    for _ in 0..nf.min(128) { ring[ring_pos] = 0.0; ring_pos = (ring_pos + 1) & 127; }
                } else {
                    match sample_fmt {
                        SampleFmt::F32 => {
                            let s = std::slice::from_raw_parts(data_ptr as *const f32, nf * channels);
                            for f in (0..nf).step_by(2) {
                                let b = f * channels;
                                let v = if channels >= 2 { (s[b] + s[b + 1]) * 0.5 } else { s[b] };
                                ring[ring_pos] = if v.is_finite() { v } else { 0.0 };
                                ring_pos = (ring_pos + 1) & 127;
                            }
                        }
                        SampleFmt::I16 => {
                            let s = std::slice::from_raw_parts(data_ptr as *const i16, nf * channels);
                            for f in (0..nf).step_by(2) {
                                let b = f * channels;
                                ring[ring_pos] = if channels >= 2 { (s[b] as f32 + s[b + 1] as f32) / 65536.0 } else { s[b] as f32 / 32768.0 };
                                ring_pos = (ring_pos + 1) & 127;
                            }
                        }
                        SampleFmt::I32 => {
                            let s = std::slice::from_raw_parts(data_ptr as *const i32, nf * channels);
                            for f in (0..nf).step_by(2) {
                                let b = f * channels;
                                ring[ring_pos] = if channels >= 2 { (s[b] as f32 + s[b + 1] as f32) / 4_294_967_296.0 } else { s[b] as f32 / 2_147_483_648.0 };
                                ring_pos = (ring_pos + 1) & 127;
                            }
                        }
                    }
                }
                let _ = ((*cap_vtbl).rel_buf)(capture.0, frames);
                if ((*cap_vtbl).next_pkt)(capture.0, &mut pkt_len) < 0 { break; }
            }
            if last_emit.elapsed() >= Duration::from_millis(42) {
                last_emit = Instant::now();
                let bins = compute_64_bins(&ring, ring_pos, &mut smoothed);
                let _ = app.emit("cadence://embed-fft", &bins[..]);
            }
            std::thread::sleep(Duration::from_millis(16));
        }
        let _ = ((*ac_vtbl).stop)(audio_client.0);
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
