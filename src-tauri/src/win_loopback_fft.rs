//! Optional read-only Windows WASAPI loopback FFT streamer for YouTube Embed playback.
//! Runs ONLY while an embed track is actively playing with visuals visible; burns 0% CPU when idle.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Emitter};

pub struct WinLoopbackFftController {
    running: Arc<AtomicBool>,
}

impl WinLoopbackFftController {
    pub fn new() -> Self {
        Self {
            running: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn set_active(&self, active: bool, app: AppHandle) {
        if !active {
            self.running.store(false, Ordering::SeqCst);
            return;
        }
        if self.running.swap(true, Ordering::SeqCst) {
            return;
        }
        #[cfg(target_os = "windows")]
        {
            let flag = Arc::clone(&self.running);
            std::thread::Builder::new()
                .name("cadence-wasapi-fft".into())
                .spawn(move || {
                    run_wasapi_loopback(flag, app);
                })
                .ok();
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = app;
            self.running.store(false, Ordering::SeqCst);
        }
    }
}

#[cfg(target_os = "windows")]
fn run_wasapi_loopback(running: Arc<AtomicBool>, app: AppHandle) {
    use std::ffi::c_void;
    use std::ptr;
    use std::time::{Duration, Instant};
    use windows_core::GUID;
    use windows_sys::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
        COINIT_MULTITHREADED,
    };

    const CLSID_MM_DEVICE_ENUMERATOR: GUID = GUID::from_u128(0xbcde0395_e52f_467c_8e3d_c4579291692e);
    const IID_IMM_DEVICE_ENUMERATOR: GUID = GUID::from_u128(0xa95664d2_9614_4f35_a746_de8db63617e6);
    const IID_IAUDIO_CLIENT: GUID = GUID::from_u128(0x1cb9ad4c_dbfa_4c32_b178_c2f568a703b2);
    const IID_IAUDIO_CAPTURE_CLIENT: GUID = GUID::from_u128(0xc8adbd64_e71e_48a0_a4de_185c395cd317);

    const E_RENDER: u32 = 0;
    const E_CONSOLE: u32 = 0;
    const AUDCLNT_SHAREMODE_SHARED: u32 = 0;
    const AUDCLNT_STREAMFLAGS_LOOPBACK: u32 = 0x0002_0000;
    const WAVE_FORMAT_PCM: u16 = 1;
    const WAVE_FORMAT_IEEE_FLOAT: u16 = 3;
    const WAVE_FORMAT_EXTENSIBLE: u16 = 0xfffe;

    #[repr(C)]
    struct WaveFormatEx {
        w_format_tag: u16,
        n_channels: u16,
        n_samples_per_sec: u32,
        n_avg_bytes_per_sec: u32,
        n_block_align: u16,
        w_bits_per_sample: u16,
        cb_size: u16,
    }

    #[repr(C)]
    struct IUnknownVtbl {
        query_interface: unsafe extern "system" fn(*mut c_void, *const GUID, *mut *mut c_void) -> i32,
        add_ref: unsafe extern "system" fn(*mut c_void) -> u32,
        release: unsafe extern "system" fn(*mut c_void) -> u32,
    }

    #[repr(C)]
    struct IMMDeviceEnumeratorVtbl {
        base: IUnknownVtbl,
        enum_audio_endpoints: unsafe extern "system" fn(*mut c_void, u32, u32, *mut *mut c_void) -> i32,
        get_default_audio_endpoint: unsafe extern "system" fn(*mut c_void, u32, u32, *mut *mut c_void) -> i32,
    }

    #[repr(C)]
    struct IMMDeviceVtbl {
        base: IUnknownVtbl,
        activate: unsafe extern "system" fn(*mut c_void, *const GUID, u32, *mut c_void, *mut *mut c_void) -> i32,
    }

    #[repr(C)]
    struct IAudioClientVtbl {
        base: IUnknownVtbl,
        initialize: unsafe extern "system" fn(*mut c_void, u32, u32, i64, i64, *const WaveFormatEx, *const GUID) -> i32,
        get_buffer_size: unsafe extern "system" fn(*mut c_void, *mut u32) -> i32,
        get_stream_latency: unsafe extern "system" fn(*mut c_void, *mut i64) -> i32,
        get_current_padding: unsafe extern "system" fn(*mut c_void, *mut u32) -> i32,
        is_format_supported: unsafe extern "system" fn(*mut c_void, u32, *const WaveFormatEx, *mut *mut WaveFormatEx) -> i32,
        get_mix_format: unsafe extern "system" fn(*mut c_void, *mut *mut WaveFormatEx) -> i32,
        get_device_period: unsafe extern "system" fn(*mut c_void, *mut i64, *mut i64) -> i32,
        start: unsafe extern "system" fn(*mut c_void) -> i32,
        stop: unsafe extern "system" fn(*mut c_void) -> i32,
        reset: unsafe extern "system" fn(*mut c_void) -> i32,
        set_event_handle: unsafe extern "system" fn(*mut c_void, *mut c_void) -> i32,
        get_service: unsafe extern "system" fn(*mut c_void, *const GUID, *mut *mut c_void) -> i32,
    }

    #[repr(C)]
    struct IAudioCaptureClientVtbl {
        base: IUnknownVtbl,
        get_buffer: unsafe extern "system" fn(*mut c_void, *mut *const u8, *mut u32, *mut u32, *mut u64, *mut u64) -> i32,
        release_buffer: unsafe extern "system" fn(*mut c_void, u32) -> i32,
        get_next_packet_size: unsafe extern "system" fn(*mut c_void, *mut u32) -> i32,
    }

    unsafe fn release_com(ptr: *mut c_void) {
        if !ptr.is_null() {
            let vtbl = *(ptr as *const *const IUnknownVtbl);
            ((*vtbl).release)(ptr);
        }
    }

    unsafe {
        let hr_init = CoInitializeEx(ptr::null(), COINIT_MULTITHREADED as u32);
        let com_inited = hr_init >= 0;

        let mut enumerator: *mut c_void = ptr::null_mut();
        let hr = CoCreateInstance(
            &CLSID_MM_DEVICE_ENUMERATOR as *const GUID as *const _,
            ptr::null_mut(),
            CLSCTX_ALL,
            &IID_IMM_DEVICE_ENUMERATOR as *const GUID as *const _,
            &mut enumerator,
        );
        if hr < 0 || enumerator.is_null() {
            if com_inited {
                CoUninitialize();
            }
            running.store(false, Ordering::SeqCst);
            return;
        }

        let mut device: *mut c_void = ptr::null_mut();
        let enum_vtbl = *(enumerator as *const *const IMMDeviceEnumeratorVtbl);
        let hr = ((*enum_vtbl).get_default_audio_endpoint)(enumerator, E_RENDER, E_CONSOLE, &mut device);
        release_com(enumerator);
        if hr < 0 || device.is_null() {
            if com_inited {
                CoUninitialize();
            }
            running.store(false, Ordering::SeqCst);
            return;
        }

        let mut audio_client: *mut c_void = ptr::null_mut();
        let dev_vtbl = *(device as *const *const IMMDeviceVtbl);
        let hr = ((*dev_vtbl).activate)(
            device,
            &IID_IAUDIO_CLIENT,
            CLSCTX_ALL,
            ptr::null_mut(),
            &mut audio_client,
        );
        release_com(device);
        if hr < 0 || audio_client.is_null() {
            if com_inited {
                CoUninitialize();
            }
            running.store(false, Ordering::SeqCst);
            return;
        }

        let ac_vtbl = *(audio_client as *const *const IAudioClientVtbl);
        let mut mix_fmt: *mut WaveFormatEx = ptr::null_mut();
        let hr = ((*ac_vtbl).get_mix_format)(audio_client, &mut mix_fmt);
        if hr < 0 || mix_fmt.is_null() {
            release_com(audio_client);
            if com_inited {
                CoUninitialize();
            }
            running.store(false, Ordering::SeqCst);
            return;
        }

        let fmt_tag = (*mix_fmt).w_format_tag;
        let channels = ((*mix_fmt).n_channels as usize).max(1);
        let bits = (*mix_fmt).w_bits_per_sample;
        let is_float = fmt_tag == WAVE_FORMAT_IEEE_FLOAT
            || (fmt_tag == WAVE_FORMAT_EXTENSIBLE && bits == 32);
        let is_i16 = fmt_tag == WAVE_FORMAT_PCM && bits == 16;

        // 100ms shared-mode loopback buffer
        let hr = ((*ac_vtbl).initialize)(
            audio_client,
            AUDCLNT_SHAREMODE_SHARED,
            AUDCLNT_STREAMFLAGS_LOOPBACK,
            1_000_000,
            0,
            mix_fmt,
            ptr::null(),
        );
        CoTaskMemFree(mix_fmt as *const c_void);
        if hr < 0 || (!is_float && !is_i16) {
            release_com(audio_client);
            if com_inited {
                CoUninitialize();
            }
            running.store(false, Ordering::SeqCst);
            return;
        }

        let mut capture: *mut c_void = ptr::null_mut();
        let hr = ((*ac_vtbl).get_service)(audio_client, &IID_IAUDIO_CAPTURE_CLIENT, &mut capture);
        if hr < 0 || capture.is_null() {
            release_com(audio_client);
            if com_inited {
                CoUninitialize();
            }
            running.store(false, Ordering::SeqCst);
            return;
        }

        if ((*ac_vtbl).start)(audio_client) < 0 {
            release_com(capture);
            release_com(audio_client);
            if com_inited {
                CoUninitialize();
            }
            running.store(false, Ordering::SeqCst);
            return;
        }

        let cap_vtbl = *(capture as *const *const IAudioCaptureClientVtbl);
        let mut ring = [0.0f32; 128];
        let mut ring_pos = 0usize;
        let mut smoothed = [0.0f32; 64];
        let mut last_emit = Instant::now();

        while running.load(Ordering::Relaxed) {
            let mut packet_len = 0u32;
            let hr = ((*cap_vtbl).get_next_packet_size)(capture, &mut packet_len);
            if hr < 0 {
                break;
            }
            while packet_len > 0 && running.load(Ordering::Relaxed) {
                let mut data_ptr: *const u8 = ptr::null();
                let mut num_frames = 0u32;
                let mut flags = 0u32;
                let mut dev_pos = 0u64;
                let mut qpc_pos = 0u64;
                let hr = ((*cap_vtbl).get_buffer)(
                    capture,
                    &mut data_ptr,
                    &mut num_frames,
                    &mut flags,
                    &mut dev_pos,
                    &mut qpc_pos,
                );
                if hr < 0 {
                    break;
                }
                let silent = (flags & 0x2) != 0; // AUDCLNT_BUFFERFLAGS_SILENT
                if silent || data_ptr.is_null() {
                    for _ in 0..(num_frames as usize).min(128) {
                        ring[ring_pos] = 0.0;
                        ring_pos = (ring_pos + 1) & 127;
                    }
                } else if is_float {
                    let floats = std::slice::from_raw_parts(
                        data_ptr as *const f32,
                        num_frames as usize * channels,
                    );
                    // Decimate slightly (stride 2) so 128 samples cover low-to-mid spectrum cleanly
                    for f in (0..num_frames as usize).step_by(2) {
                        let base = f * channels;
                        let s = if channels >= 2 {
                            (floats[base] + floats[base + 1]) * 0.5
                        } else {
                            floats[base]
                        };
                        ring[ring_pos] = s;
                        ring_pos = (ring_pos + 1) & 127;
                    }
                } else if is_i16 {
                    let samples = std::slice::from_raw_parts(
                        data_ptr as *const i16,
                        num_frames as usize * channels,
                    );
                    for f in (0..num_frames as usize).step_by(2) {
                        let base = f * channels;
                        let s = if channels >= 2 {
                            (samples[base] as f32 + samples[base + 1] as f32) / 65536.0
                        } else {
                            samples[base] as f32 / 32768.0
                        };
                        ring[ring_pos] = s;
                        ring_pos = (ring_pos + 1) & 127;
                    }
                }
                let _ = ((*cap_vtbl).release_buffer)(capture, num_frames);
                if ((*cap_vtbl).get_next_packet_size)(capture, &mut packet_len) < 0 {
                    break;
                }
            }

            if last_emit.elapsed() >= Duration::from_millis(42) {
                last_emit = Instant::now();
                let bins = compute_64_bins(&ring, ring_pos, &mut smoothed);
                let _ = app.emit("cadence://embed-fft", bins.to_vec());
            }
            std::thread::sleep(Duration::from_millis(16));
        }

        let _ = ((*ac_vtbl).stop)(audio_client);
        release_com(capture);
        release_com(audio_client);
        if com_inited {
            CoUninitialize();
        }
    }
}

#[cfg(any(target_os = "windows", test))]
pub(crate) fn compute_64_bins(ring: &[f32; 128], ring_pos: usize, smoothed: &mut [f32; 64]) -> [u8; 64] {
    let mut re = [0.0f32; 128];
    let mut im = [0.0f32; 128];
    for i in 0..128 {
        let s = ring[(ring_pos + i) & 127];
        // Hann window
        let w = 0.5 * (1.0 - ((2.0 * std::f32::consts::PI * i as f32) / 127.0).cos());
        re[i] = s * w;
    }

    // In-place radix-2 Cooley-Tukey FFT (128 points)
    let mut j = 0usize;
    for i in 1..128 {
        let mut bit = 64usize;
        while j & bit != 0 {
            j ^= bit;
            bit >>= 1;
        }
        j ^= bit;
        if i < j {
            re.swap(i, j);
            im.swap(i, j);
        }
    }
    let mut len = 2usize;
    while len <= 128 {
        let ang = -2.0 * std::f32::consts::PI / (len as f32);
        let wlen_re = ang.cos();
        let wlen_im = ang.sin();
        let half = len / 2;
        for i in (0..128).step_by(len) {
            let mut w_re = 1.0f32;
            let mut w_im = 0.0f32;
            for k in 0..half {
                let u_re = re[i + k];
                let u_im = im[i + k];
                let v_re = re[i + k + half] * w_re - im[i + k + half] * w_im;
                let v_im = re[i + k + half] * w_im + im[i + k + half] * w_re;
                re[i + k] = u_re + v_re;
                im[i + k] = u_im + v_im;
                re[i + k + half] = u_re - v_re;
                im[i + k + half] = u_im - v_im;
                let next_re = w_re * wlen_re - w_im * wlen_im;
                w_im = w_re * wlen_im + w_im * wlen_re;
                w_re = next_re;
            }
        }
        len <<= 1;
    }

    let mut out = [0u8; 64];
    for k in 0..64 {
        let mag = (re[k] * re[k] + im[k] * im[k]).sqrt() / 32.0;
        let db = 20.0 * (mag.max(1e-5)).log10();
        // Match Web Audio AnalyserNode [-100 dB .. -30 dB] -> [0..255]
        let norm = ((db + 92.0) / 68.0).clamp(0.0, 1.0);
        smoothed[k] = smoothed[k] * 0.72 + norm * 0.28;
        out[k] = (smoothed[k] * 255.0).round() as u8;
    }
    out
}
