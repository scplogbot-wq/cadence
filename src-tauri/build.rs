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

#[cfg(windows)]
const UNIFIED_WINDOWS_MANIFEST: &str = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <dependency>
    <dependentAssembly>
      <assemblyIdentity
        type="win32"
        name="Microsoft.Windows.Common-Controls"
        version="6.0.0.0"
        processorArchitecture="*"
        publicKeyToken="6595b64144ccf1df"
        language="*"
      />
    </dependentAssembly>
  </dependency>
  <trustInfo xmlns="urn:schemas-microsoft-com:asm.v3">
    <security>
      <requestedPrivileges>
        <requestedExecutionLevel level="asInvoker" uiAccess="false"/>
      </requestedPrivileges>
    </security>
  </trustInfo>
  <compatibility xmlns="urn:schemas-microsoft-com:compatibility.v1">
    <application>
      <supportedOS Id="{e2011457-1546-43c5-a5fe-008deee3d3f0}"/>
      <supportedOS Id="{35138b9a-5d96-4fbd-8e2d-a2440225f93a}"/>
      <supportedOS Id="{4a2f28e3-53b9-4441-ba9c-d69d4a4a6e38}"/>
      <supportedOS Id="{1f676c76-80e1-4239-95bb-83d0f6d0da78}"/>
      <supportedOS Id="{8e0f7a12-bfb3-4fe8-b9a5-48fd50a15a9a}"/>
    </application>
  </compatibility>
  <application xmlns="urn:schemas-microsoft-com:asm.v3">
    <windowsSettings>
      <longPathAware xmlns="http://schemas.microsoft.com/SMI/2016/WindowsSettings">true</longPathAware>
    </windowsSettings>
  </application>
</assembly>
"#;

#[cfg(windows)]
fn suppress_mingw_default_manifest() {
    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() != Ok("gnu") {
        return;
    }
    let Ok(out_dir) = std::env::var("OUT_DIR") else { return; };
    let Ok(output) = std::process::Command::new("gcc").arg("-dumpspecs").output() else { return; };
    if !output.status.success() {
        return;
    }
    let specs_raw = String::from_utf8_lossy(&output.stdout);
    let mut out = String::with_capacity(specs_raw.len());
    let mut in_endfile = false;
    let mut stripped = false;
    for line in specs_raw.lines() {
        if in_endfile {
            let cleaned = line.replace("%{!shared:%:if-exists(default-manifest.o%s)}", "");
            if cleaned.len() != line.len() {
                stripped = true;
            }
            out.push_str(&cleaned);
            out.push('\n');
            in_endfile = false;
            continue;
        }
        if line.trim() == "*endfile:" {
            in_endfile = true;
        }
        out.push_str(line);
        out.push('\n');
    }
    if stripped {
        let specs_path = std::path::PathBuf::from(&out_dir).join("cadence-no-default-manifest.specs");
        if std::fs::write(&specs_path, out).is_ok() {
            println!("cargo:rustc-link-arg=-specs={}", specs_path.display());
        }
    }
}

fn main() {
    #[cfg(windows)]
    {
        normalize_winres_paths();
        suppress_mingw_default_manifest();
        let attrs = tauri_build::Attributes::new().windows_attributes(
            tauri_build::WindowsAttributes::new().app_manifest(UNIFIED_WINDOWS_MANIFEST),
        );
        if let Err(err) = tauri_build::try_build(attrs) {
            panic!("failed to run tauri-build: {err:#}");
        }
    }
    #[cfg(not(windows))]
    tauri_build::build()
}
