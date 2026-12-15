#[cfg(windows)]
fn to_short_path(raw: &str) -> Option<String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    extern "system" {
        fn GetShortPathNameW(lpszLongPath: *const u16, lpszShortPath: *mut u16, cchBuffer: u32) -> u32;
    }
    let wide: Vec<u16> = OsStr::new(raw).encode_wide().chain(Some(0)).collect();
    let needed = unsafe { GetShortPathNameW(wide.as_ptr(), std::ptr::null_mut(), 0) };
    if needed == 0 {
        return None;
    }
    let mut buf = vec![0u16; needed as usize];
    let written = unsafe { GetShortPathNameW(wide.as_ptr(), buf.as_mut_ptr(), needed) };
    if written == 0 || written as usize >= buf.len() {
        return None;
    }
    let short = String::from_utf16_lossy(&buf[..written as usize]);
    if short.is_empty() || short == raw {
        None
    } else {
        Some(short)
    }
}

#[cfg(windows)]
fn normalize_winres_paths() {
    // GNU windres invokes gcc's preprocessor without quoting paths containing spaces/hyphens
    // (e.g. "OneDrive - Org Name"), causing `gcc: unrecognized command-line option '-\'`.
    // Converting build paths to Windows 8.3 short paths keeps windres 100% space-free.
    for key in ["OUT_DIR", "CARGO_MANIFEST_DIR"] {
        if let Ok(val) = std::env::var(key) {
            if val.contains(' ') {
                if let Some(short) = to_short_path(&val) {
                    std::env::set_var(key, &short);
                }
            }
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        let s = cwd.to_string_lossy();
        if s.contains(' ') {
            if let Some(short) = to_short_path(&s) {
                let _ = std::env::set_current_dir(short);
            }
        }
    }
}

fn main() {
    #[cfg(windows)]
    normalize_winres_paths();
    tauri_build::build()
}
