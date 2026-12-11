param(
    [ValidateSet("debug", "release")]
    [string]$Mode = "debug",
    [ValidateSet("aarch64", "universal")]
    [string]$Target = "aarch64",
    [switch]$SkipTests,
    [switch]$SkipFrontend
)

$ErrorActionPreference = "Stop"
$Root = Resolve-Path (Join-Path $PSScriptRoot "..")

if (-not $env:JAVA_HOME -or -not (Test-Path "$($env:JAVA_HOME)\bin\javac.exe")) {
    $jdkCandidates = @(
        "C:\Android\jdk-21",
        "C:\Users\name\coding\vrphone-tools\jdk-21"
    ) + (Get-ChildItem "C:\Program Files\Eclipse Adoptium" -Directory -Filter "jdk-21*" -ErrorAction SilentlyContinue | Select-Object -ExpandProperty FullName)
    $foundJdk = $jdkCandidates | Where-Object { $_ -and (Test-Path (Join-Path $_ "bin\javac.exe")) } | Select-Object -First 1
    if ($foundJdk) { $env:JAVA_HOME = $foundJdk }
}
if (-not $env:ANDROID_HOME -or -not (Test-Path $env:ANDROID_HOME)) {
    $sdkCandidates = @(
        "C:\Android\Sdk",
        (Join-Path $env:LOCALAPPDATA "Android\Sdk"),
        "C:\Users\name\coding\vrphone-tools\android-sdk"
    )
    $foundSdk = $sdkCandidates | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
    if ($foundSdk) { $env:ANDROID_HOME = $foundSdk }
}
$env:ANDROID_SDK_ROOT = $env:ANDROID_HOME
if (-not $env:NDK_HOME -and (Test-Path "$($env:ANDROID_HOME)\ndk")) {
    $latestNdk = Get-ChildItem "$($env:ANDROID_HOME)\ndk" -Directory | Sort-Object Name -Descending | Select-Object -First 1
    if ($latestNdk) { $env:NDK_HOME = $latestNdk.FullName }
}
$env:PATH = "$($env:JAVA_HOME)\bin;$($env:ANDROID_HOME)\platform-tools;$($env:PATH)"
$env:GRADLE_OPTS = "-Xmx1024m -XX:MaxMetaspaceSize=512m -XX:CICompilerCount=2 -XX:+UseSerialGC -Dfile.encoding=UTF-8"

Push-Location $Root
try {
    if (-not (Test-Path "android-overlay\res\mipmap-xxxhdpi\ic_launcher.png")) {
        & "$PSScriptRoot\generate-beta-icons.ps1"
    }

    if (-not $SkipTests) {
        Write-Host "==> Running frontend typecheck, chord tests & Rust offline unit tests..."
        npx tsc --noEmit
        if ($LASTEXITCODE -ne 0) { throw "tsc failed" }
        npm run test:chords
        if ($LASTEXITCODE -ne 0) { throw "chord tests failed" }
        Push-Location (Join-Path $Root "src-tauri")
        try {
            cargo test --lib -- test_parse_proc_status_memory test_store_custom_path_and_atomic_save test_official_music_filter_blocks_viral_live_and_ugc test_matcher_prefers_studio_over_karaoke test_jiosaavn_des_ecb_decrypt test_android_audit_security_and_regressions
            if ($LASTEXITCODE -ne 0) { throw "Rust unit tests failed" }
        } finally {
            Pop-Location
        }
    }

    if (-not $SkipFrontend) {
        Write-Host "==> Building frontend dist..."
        npm run build
        if ($LASTEXITCODE -ne 0) { throw "vite build failed" }
    }

    $genDir = Join-Path $Root "src-tauri\gen\android"
    if (-not (Test-Path $genDir)) {
        Write-Host "==> Running tauri android init..."
        npx tauri android init --ci
        if ($LASTEXITCODE -ne 0) { throw "tauri android init failed" }
    }

    Write-Host "==> Applying Cadence Beta Android overlay..."
    $appDir = Join-Path $genDir "app"
    $mainDir = Join-Path $appDir "src\main"
    $kotlinDir = Join-Path $mainDir "java\app\cadence\player\beta"
    $resDir = Join-Path $mainDir "res"
    New-Item -ItemType Directory -Force -Path $kotlinDir, $resDir | Out-Null

    # Clean stale Tauri default launcher drawables replaced by Beta mipmap icons
    Remove-Item -Force -ErrorAction SilentlyContinue `
        (Join-Path $resDir "drawable\ic_launcher_background.xml"), `
        (Join-Path $resDir "drawable-v24\ic_launcher_foreground.xml")

    Copy-Item -Recurse -Force "android-overlay\res\*" $resDir
    Copy-Item -Force "android-overlay\kotlin\*.kt" $kotlinDir
    if (Test-Path "android-overlay\AndroidManifest.xml") {
        Copy-Item -Force "android-overlay\AndroidManifest.xml" (Join-Path $mainDir "AndroidManifest.xml")
    }
    if (Test-Path "android-overlay\gradle.properties") {
        Copy-Item -Force "android-overlay\gradle.properties" (Join-Path $genDir "gradle.properties")
    }
    if (Test-Path "android-overlay\proguard-rules.pro") {
        Copy-Item -Force "android-overlay\proguard-rules.pro" (Join-Path $appDir "proguard-rules.pro")
    }

    # Pin stable compileSdk = 36 (required by :tauri-android) & targetSdk = 35 (avoid preview API 37 behavior)
    $gradleFile = Join-Path $appDir "build.gradle.kts"
    if (Test-Path $gradleFile) {
        $gradleContent = Get-Content $gradleFile -Raw
        $gradleContent = $gradleContent -replace 'compileSdk\s*=\s*\d+', 'compileSdk = 36'
        $gradleContent = $gradleContent -replace 'targetSdk\s*=\s*\d+', 'targetSdk = 35'
        Set-Content -Path $gradleFile -Value $gradleContent -NoNewline
    }

    $apkRoot = Join-Path $genDir "app\build\outputs\apk"
    Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $apkRoot

    $tauriArgs = @("tauri", "android", "build", "--apk")
    if ($Mode -eq "debug") { $tauriArgs += "--debug" }
    if ($Target -eq "aarch64") { $tauriArgs += @("--split-per-abi", "--target", "aarch64") }
    Write-Host "==> Building Android Beta APK ($Target, $Mode)..."
    & npx @tauriArgs
    if ($LASTEXITCODE -ne 0) { throw "tauri android build failed" }

    $flavorDir = if ($Target -eq "aarch64") { "arm64" } else { "universal" }
    $apk = Get-ChildItem -Recurse -Path $apkRoot -Filter "*.apk" -ErrorAction SilentlyContinue |
        Where-Object { $Mode -eq "debug" -or $_.Name -notlike "*-unsigned.apk" } |
        Select-Object -First 1
    if (-not $apk) {
        $apk = Get-ChildItem -Recurse -Path $apkRoot -Filter "*.apk" -ErrorAction SilentlyContinue | Select-Object -First 1
    }
    if (-not $apk) { throw "No APK found under $apkRoot" }

    $appVersion = (Get-Content (Join-Path $Root "package.json") -Raw | ConvertFrom-Json).version
    $releaseDir = Join-Path $Root "release"
    New-Item -ItemType Directory -Force -Path $releaseDir | Out-Null
    $modeTag = if ($Mode -eq "debug") { "-debug" } else { "" }
    $outApk = Join-Path $releaseDir "Cadence-$appVersion-android-$flavorDir$modeTag.apk"
    Copy-Item -Force $apk.FullName $outApk

    $mb = [Math]::Round((Get-Item $outApk).Length / 1MB, 2)
    Write-Host "==> APK ready: $outApk ($mb MB)"
} finally {
    Pop-Location
}
