package app.cadence.player.beta

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.webkit.JavascriptInterface
import android.webkit.WebSettings
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import org.json.JSONObject

class MainActivity : TauriActivity() {

    override val handleBackNavigation: Boolean = false

    private var cadenceWebView: WebView? = null
    @Volatile private var playbackActiveHint = false
    @Volatile private var safeTopDp = 0f
    @Volatile private var safeBottomDp = 0f
    @Volatile private var safeLeftDp = 0f
    @Volatile private var safeRightDp = 0f
    @Volatile private var imeBottomDp = 0f

    private val myMediaDispatcher: (String, Long?) -> Unit = { action, value ->
        runOnUiThread {
            val jsVal = value?.toString() ?: "undefined"
            cadenceWebView?.evaluateJavascript(
                "window.__cadenceNativeMediaAction && window.__cadenceNativeMediaAction('$action', $jsVal);",
                null
            )
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)

        WindowCompat.setDecorFitsSystemWindows(window, false)
        @Suppress("DEPRECATION")
        window.statusBarColor = Color.TRANSPARENT
        @Suppress("DEPRECATION")
        window.navigationBarColor = Color.TRANSPARENT
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.isNavigationBarContrastEnforced = false
        }
        applySystemBarAppearance(false)

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val granted = ContextCompat.checkSelfPermission(
                this,
                Manifest.permission.POST_NOTIFICATIONS
            ) == PackageManager.PERMISSION_GRANTED
            if (!granted) {
                ActivityCompat.requestPermissions(
                    this,
                    arrayOf(Manifest.permission.POST_NOTIFICATIONS),
                    1001
                )
            }
        }

        val root = window.decorView.findViewById<android.view.View>(android.R.id.content)
        ViewCompat.setOnApplyWindowInsetsListener(root) { _, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
            )
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            val density = resources.displayMetrics.density.coerceAtLeast(1f)
            safeTopDp = bars.top / density
            safeBottomDp = bars.bottom / density
            safeLeftDp = bars.left / density
            safeRightDp = bars.right / density
            imeBottomDp = (ime.bottom - bars.bottom).coerceAtLeast(0) / density
            pushSafeAreaInsetsToWebView()
            insets
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                val wv = cadenceWebView
                if (wv == null) {
                    moveTaskToBack(true)
                    return
                }
                wv.evaluateJavascript(
                    "(function(){return typeof window.__cadenceHandleBack==='function'?window.__cadenceHandleBack():false;})()"
                ) { result ->
                    if (result != "true") {
                        moveTaskToBack(true)
                    }
                }
            }
        })

        CadencePlaybackService.actionDispatcher = myMediaDispatcher
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onWebViewCreate(webView: WebView) {
        super.onWebViewCreate(webView)
        cadenceWebView = webView
        webView.settings.apply {
            mediaPlaybackRequiresUserGesture = false
            domStorageEnabled = true
            mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
        }
        webView.addJavascriptInterface(CadenceJsBridge(), "CadenceAndroid")
        ViewCompat.requestApplyInsets(window.decorView)
        webView.postDelayed({ pushSafeAreaInsetsToWebView() }, 250)
        webView.postDelayed({ pushSafeAreaInsetsToWebView() }, 1200)
    }

    override fun onPause() {
        super.onPause()
        if (playbackActiveHint || CadencePlaybackService.isPlayingNow || CadencePlaybackService.isServiceRunning) {
            cadenceWebView?.onResume()
            cadenceWebView?.resumeTimers()
        }
    }

    override fun onResume() {
        super.onResume()
        cadenceWebView?.onResume()
        cadenceWebView?.resumeTimers()
        pushSafeAreaInsetsToWebView()
    }

    override fun onDestroy() {
        if (CadencePlaybackService.actionDispatcher === myMediaDispatcher) {
            CadencePlaybackService.actionDispatcher = null
        }
        if (!CadencePlaybackService.isPlayingNow && CadencePlaybackService.isServiceRunning) {
            stopService(Intent(this, CadencePlaybackService::class.java))
        }
        super.onDestroy()
    }

    private fun pushSafeAreaInsetsToWebView() {
        val wv = cadenceWebView ?: return
        val js = String.format(
            java.util.Locale.US,
            "(function(){var s=document.documentElement.style;s.setProperty('--safe-top','%.1fpx');s.setProperty('--safe-bottom','%.1fpx');s.setProperty('--safe-left','%.1fpx');s.setProperty('--safe-right','%.1fpx');s.setProperty('--ime-bottom','%.1fpx');})();",
            safeTopDp,
            safeBottomDp,
            safeLeftDp,
            safeRightDp,
            imeBottomDp
        )
        wv.post { wv.evaluateJavascript(js, null) }
    }

    private fun applySystemBarAppearance(isLight: Boolean) {
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        controller.isAppearanceLightStatusBars = isLight
        controller.isAppearanceLightNavigationBars = isLight
    }

    inner class CadenceJsBridge {
        @JavascriptInterface
        fun updatePlayback(
            title: String,
            artist: String,
            album: String,
            artworkUrl: String,
            playing: Boolean,
            positionMs: Double,
            durationMs: Double,
            playbackRate: Double
        ) {
            val safePos = if (positionMs.isFinite() && positionMs > 0.0) positionMs.toLong() else 0L
            val safeDur = if (durationMs.isFinite() && durationMs > 0.0) durationMs.toLong() else 0L
            val safeRate = if (playbackRate.isFinite() && playbackRate in 0.25..4.0) playbackRate.toFloat() else 1.0f
            playbackActiveHint = playing
            runOnUiThread {
                val running = CadencePlaybackService.isServiceRunning
                if (!playing && !running) {
                    return@runOnUiThread
                }
                val startAsForeground = playing && !running
                val intent = Intent(this@MainActivity, CadencePlaybackService::class.java).apply {
                    action = CadencePlaybackService.ACTION_UPDATE
                    putExtra("title", title)
                    putExtra("artist", artist)
                    putExtra("album", album)
                    putExtra("artworkUrl", artworkUrl)
                    putExtra("playing", playing)
                    putExtra("positionMs", safePos)
                    putExtra("durationMs", safeDur)
                    putExtra("playbackSpeed", safeRate)
                    putExtra(CadencePlaybackService.EXTRA_START_FOREGROUND, startAsForeground)
                }
                try {
                    if (startAsForeground && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                        ContextCompat.startForegroundService(this@MainActivity, intent)
                    } else {
                        startService(intent)
                    }
                } catch (t: Throwable) {
                    Log.w("CadenceAndroid", "Failed to update playback service", t)
                }
            }
        }

        @JavascriptInterface
        fun stopPlaybackService() {
            playbackActiveHint = false
            runOnUiThread {
                if (!CadencePlaybackService.isServiceRunning) return@runOnUiThread
                val intent = Intent(this@MainActivity, CadencePlaybackService::class.java).apply {
                    action = CadencePlaybackService.ACTION_STOP
                }
                try {
                    startService(intent)
                } catch (t: Throwable) {
                    Log.w("CadenceAndroid", "Failed to stop playback service", t)
                }
            }
        }

        @JavascriptInterface
        fun setSystemBarAppearance(isLight: Boolean) {
            runOnUiThread { applySystemBarAppearance(isLight) }
        }

        @JavascriptInterface
        fun openExternalUrl(url: String) {
            if (!url.startsWith("https://") && !url.startsWith("http://")) return
            runOnUiThread {
                try {
                    startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
                } catch (_: Throwable) {
                }
            }
        }

        @JavascriptInterface
        fun moveToBackground() {
            runOnUiThread { moveTaskToBack(true) }
        }

        @JavascriptInterface
        fun getSafeAreaInsets(): String {
            return JSONObject().apply {
                put("top", safeTopDp.toDouble())
                put("bottom", safeBottomDp.toDouble())
                put("left", safeLeftDp.toDouble())
                put("right", safeRightDp.toDouble())
                put("imeBottom", imeBottomDp.toDouble())
            }.toString()
        }

        @JavascriptInterface
        fun getDeviceInfo(): String {
            return JSONObject().apply {
                put("sdkInt", Build.VERSION.SDK_INT)
                put("release", Build.VERSION.RELEASE ?: "")
                put("model", Build.MODEL ?: "")
                put("manufacturer", Build.MANUFACTURER ?: "")
            }.toString()
        }
    }
}
