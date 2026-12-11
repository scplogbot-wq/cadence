# Cadence Beta — R8 / ProGuard keep rules for Android WebView bridge & foreground service

-keepattributes *Annotation*

-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}

-keep class app.cadence.player.beta.MainActivity { *; }
-keep class app.cadence.player.beta.MainActivity$CadenceJsBridge { *; }
-keep class app.cadence.player.beta.CadencePlaybackService { *; }
-keep class app.cadence.player.beta.CadencePlaybackService$* { *; }
