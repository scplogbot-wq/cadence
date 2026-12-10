# Cadence Beta for Android (`player-android/`)

Standalone Android Beta port (`v1.2.3-beta.1`, package `app.cadence.player.beta`) built with Tauri v2 Mobile, React 19, WebGL2 ES 3.00 shaders, Web Audio 10-band EQ, Rust streaming providers (`rustls-tls`), and a native Kotlin `CadencePlaybackService` foreground media session.

## Requirements
- **Android SDK** (`ANDROID_HOME=C:\Android\Sdk`, API 35+)
- **Android NDK** (`NDK_HOME=C:\Android\Sdk\ndk\27.2.12479018`)
- **JDK 21** (`JAVA_HOME=C:\Android\jdk-21`)
- **Rust** with `aarch64-linux-android` target (`rustup target add aarch64-linux-android`)
- **Node.js 22+**

## Build Locally (Windows)
```powershell
cd player-android
.\scripts\build-android.ps1 -Mode debug -Target aarch64
```
Output APK: `player-android/release/Cadence-1.2.3-beta.1-android-arm64.apk`

## Sideload via ADB
```powershell
adb install -r player-android\release\Cadence-1.2.3-beta.1-android-arm64.apk
```

## Beta Notes
- Coexists side-by-side with non-beta builds (`app.cadence.player.beta`).
- Loopback cleartext traffic is enabled strictly for `127.0.0.1` / `localhost` (`network_security_config.xml`) to serve the local Axum stream & HLS proxy.
- Grant the notification permission on Android 13+ for lockscreen & Quick Settings media controls.
