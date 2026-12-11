package app.cadence.player.beta

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.drawable.Icon
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.MediaMetadata
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import java.io.ByteArrayOutputStream
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.URL
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException

class CadencePlaybackService : Service() {

    companion object {
        const val CHANNEL_ID = "cadence_beta_playback"
        const val NOTIFICATION_ID = 4201

        const val ACTION_UPDATE = "app.cadence.player.beta.UPDATE"
        const val ACTION_PLAY = "app.cadence.player.beta.PLAY"
        const val ACTION_PAUSE = "app.cadence.player.beta.PAUSE"
        const val ACTION_NEXT = "app.cadence.player.beta.NEXT"
        const val ACTION_PREV = "app.cadence.player.beta.PREV"
        const val ACTION_STOP = "app.cadence.player.beta.STOP"
        const val EXTRA_START_FOREGROUND = "startForeground"

        private const val MAX_ARTWORK_BYTES = 2 * 1024 * 1024
        private const val MAX_DURATION_MS = 24L * 60L * 60L * 1000L

        @Volatile
        var isServiceRunning: Boolean = false

        @Volatile
        var isPlayingNow: Boolean = false

        @Volatile
        var actionDispatcher: ((String, Long?) -> Unit)? = null
    }

    private val mainHandler = Handler(Looper.getMainLooper())
    private var mediaSession: MediaSession? = null
    private var audioManager: AudioManager? = null
    private var focusRequest: AudioFocusRequest? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var noisyRegistered = false
    private var controlRegistered = false
    private var hasAudioFocus = false
    private var pausedByTransientLoss = false
    private var isDucked = false
    private var isForegroundActive = false

    @Volatile
    private var serviceStopped = false

    private val artExecutor = Executors.newSingleThreadExecutor()

    private var curTitle = "Cadence Beta"
    private var curArtist = ""
    private var curAlbum = "Cadence Beta"
    private var curArtUrl = ""
    private var curArtBitmap: Bitmap? = null
    private var curPlaying = false
    private var curPositionMs = 0L
    private var curDurationMs = 0L
    private var curPlaybackSpeed = 1.0f

    private val noisyReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            if (intent?.action == AudioManager.ACTION_AUDIO_BECOMING_NOISY && curPlaying) {
                pausedByTransientLoss = false
                actionDispatcher?.invoke("pause", null)
            }
        }
    }

    private val controlReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            when (intent?.action) {
                ACTION_PLAY -> actionDispatcher?.invoke("play", null)
                ACTION_PAUSE -> {
                    pausedByTransientLoss = false
                    actionDispatcher?.invoke("pause", null)
                }
                ACTION_NEXT -> actionDispatcher?.invoke("next", null)
                ACTION_PREV -> actionDispatcher?.invoke("prev", null)
            }
        }
    }

    private val focusListener = AudioManager.OnAudioFocusChangeListener { change ->
        when (change) {
            AudioManager.AUDIOFOCUS_LOSS -> {
                hasAudioFocus = false
                pausedByTransientLoss = false
                if (isDucked) {
                    isDucked = false
                    actionDispatcher?.invoke("unduck", null)
                }
                if (curPlaying) actionDispatcher?.invoke("pause", null)
            }
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> {
                hasAudioFocus = false
                if (curPlaying) {
                    pausedByTransientLoss = true
                    actionDispatcher?.invoke("pause", null)
                }
            }
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK -> {
                if (curPlaying && !isDucked) {
                    isDucked = true
                    actionDispatcher?.invoke("duck", null)
                }
            }
            AudioManager.AUDIOFOCUS_GAIN -> {
                hasAudioFocus = true
                if (isDucked) {
                    isDucked = false
                    actionDispatcher?.invoke("unduck", null)
                }
                if (pausedByTransientLoss) {
                    pausedByTransientLoss = false
                    actionDispatcher?.invoke("play", null)
                }
            }
        }
    }

    override fun onCreate() {
        super.onCreate()
        serviceStopped = false
        isServiceRunning = true
        ensureChannel()
        audioManager = getSystemService(Context.AUDIO_SERVICE) as AudioManager

        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "CadenceBeta::AudioWakeLock").apply {
            setReferenceCounted(false)
        }

        mediaSession = MediaSession(this, "CadenceBetaSession").apply {
            setCallback(object : MediaSession.Callback() {
                override fun onPlay() {
                    pausedByTransientLoss = false
                    actionDispatcher?.invoke("play", null)
                }

                override fun onPause() {
                    pausedByTransientLoss = false
                    actionDispatcher?.invoke("pause", null)
                }

                override fun onSkipToNext() {
                    actionDispatcher?.invoke("next", null)
                }

                override fun onSkipToPrevious() {
                    actionDispatcher?.invoke("prev", null)
                }

                override fun onSeekTo(pos: Long) {
                    actionDispatcher?.invoke("seek", pos.coerceAtLeast(0L))
                }

                override fun onStop() {
                    pausedByTransientLoss = false
                    actionDispatcher?.invoke("pause", null)
                }
            })
            isActive = true
        }

        val noisyFilter = IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY)
        val controlFilter = IntentFilter().apply {
            addAction(ACTION_PLAY)
            addAction(ACTION_PAUSE)
            addAction(ACTION_NEXT)
            addAction(ACTION_PREV)
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            registerReceiver(noisyReceiver, noisyFilter, RECEIVER_NOT_EXPORTED)
            registerReceiver(controlReceiver, controlFilter, RECEIVER_NOT_EXPORTED)
        } else {
            registerReceiver(noisyReceiver, noisyFilter)
            registerReceiver(controlReceiver, controlFilter)
        }
        noisyRegistered = true
        controlRegistered = true
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val mustStartForeground = intent?.getBooleanExtra(EXTRA_START_FOREGROUND, false) == true

        when (intent?.action) {
            ACTION_PLAY -> {
                if (mustStartForeground && !isForegroundActive) {
                    updateSessionAndNotification(forceForeground = true)
                }
                actionDispatcher?.invoke("play", null)
            }
            ACTION_PAUSE -> {
                pausedByTransientLoss = false
                if (mustStartForeground && !isForegroundActive) {
                    updateSessionAndNotification(forceForeground = true)
                }
                actionDispatcher?.invoke("pause", null)
            }
            ACTION_NEXT -> {
                if (mustStartForeground && !isForegroundActive) {
                    updateSessionAndNotification(forceForeground = true)
                }
                actionDispatcher?.invoke("next", null)
            }
            ACTION_PREV -> {
                if (mustStartForeground && !isForegroundActive) {
                    updateSessionAndNotification(forceForeground = true)
                }
                actionDispatcher?.invoke("prev", null)
            }
            ACTION_STOP -> {
                curPlaying = false
                isPlayingNow = false
                pausedByTransientLoss = false
                isDucked = false
                isForegroundActive = false
                isServiceRunning = false
                releaseWakeAndFocus()
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
                return START_NOT_STICKY
            }
            ACTION_UPDATE -> {
                curTitle = intent.getStringExtra("title") ?: curTitle
                curArtist = intent.getStringExtra("artist") ?: ""
                curAlbum = intent.getStringExtra("album") ?: "Cadence Beta"
                val nextArt = intent.getStringExtra("artworkUrl") ?: ""
                curPlaying = intent.getBooleanExtra("playing", false)
                curPositionMs = intent.getLongExtra("positionMs", 0L).coerceAtLeast(0L)
                val rawDur = intent.getLongExtra("durationMs", 0L)
                curDurationMs = if (rawDur in 1..MAX_DURATION_MS) rawDur else 0L
                val rawSpeed = intent.getFloatExtra("playbackSpeed", 1.0f)
                curPlaybackSpeed = if (rawSpeed.isFinite() && rawSpeed in 0.25f..4.0f) rawSpeed else 1.0f
                isPlayingNow = curPlaying

                if (curPlaying) {
                    pausedByTransientLoss = false
                    requestFocusAndWake()
                } else {
                    releaseWakeLockOnly()
                }

                if (nextArt != curArtUrl) {
                    curArtUrl = nextArt
                    curArtBitmap = null
                    if (nextArt.startsWith("http://") || nextArt.startsWith("https://")) {
                        fetchArtworkAsync(nextArt)
                    }
                }

                val promoted = updateSessionAndNotification(forceForeground = mustStartForeground || curPlaying)
                if (mustStartForeground && !promoted) {
                    curPlaying = false
                    isPlayingNow = false
                    isServiceRunning = false
                    releaseWakeAndFocus()
                    stopSelf()
                    return START_NOT_STICKY
                }
            }
            else -> {
                if (mustStartForeground && !isForegroundActive) {
                    updateSessionAndNotification(forceForeground = true)
                }
                if (!curPlaying && !isForegroundActive) {
                    isServiceRunning = false
                    stopSelf()
                }
            }
        }
        return START_NOT_STICKY
    }

    private fun isAllowedArtworkUrl(url: URL): Boolean {
        val scheme = url.protocol.lowercase()
        if (scheme != "http" && scheme != "https") return false
        val host = url.host?.lowercase() ?: return false
        if (host.isEmpty()) return false
        // Permit Cadence's own loopback artwork proxy (/artwork?...)
        if ((host == "127.0.0.1" || host == "localhost") && url.path.startsWith("/artwork")) {
            return true
        }
        val addrs = try {
            InetAddress.getAllByName(host)
        } catch (_: Throwable) {
            return false
        }
        if (addrs.isEmpty()) return false
        for (addr in addrs) {
            if (addr.isAnyLocalAddress ||
                addr.isLoopbackAddress ||
                addr.isLinkLocalAddress ||
                addr.isSiteLocalAddress ||
                addr.isMulticastAddress
            ) {
                return false
            }
        }
        return true
    }

    private fun fetchArtworkAsync(urlStr: String) {
        if (serviceStopped) return
        try {
            artExecutor.execute {
                if (serviceStopped) return@execute
                var conn: HttpURLConnection? = null
                try {
                    var target = URL(urlStr)
                    var redirects = 0
                    while (true) {
                        if (!isAllowedArtworkUrl(target)) return@execute
                        conn?.disconnect()
                        conn = (target.openConnection() as HttpURLConnection).apply {
                            connectTimeout = 6000
                            readTimeout = 6000
                            instanceFollowRedirects = false
                        }
                        val code = conn.responseCode
                        if (code in 300..399 && redirects < 4) {
                            val loc = conn.getHeaderField("Location") ?: return@execute
                            target = URL(target, loc)
                            redirects += 1
                            continue
                        }
                        if (code !in 200..299) return@execute
                        break
                    }
                    val activeConn = conn ?: return@execute
                    val bytes = activeConn.inputStream.use { stream ->
                        val out = ByteArrayOutputStream()
                        val buf = ByteArray(8192)
                        var total = 0
                        while (true) {
                            val n = stream.read(buf)
                            if (n <= 0) break
                            total += n
                            if (total > MAX_ARTWORK_BYTES) return@use null
                            out.write(buf, 0, n)
                        }
                        out.toByteArray()
                    } ?: return@execute

                    if (serviceStopped) return@execute
                    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
                    if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return@execute

                    var sample = 1
                    val maxDim = maxOf(bounds.outWidth, bounds.outHeight)
                    while (maxDim / (sample * 2) >= 256) {
                        sample *= 2
                    }
                    val decodeOpts = BitmapFactory.Options().apply { inSampleSize = sample }
                    val decoded = BitmapFactory.decodeByteArray(bytes, 0, bytes.size, decodeOpts) ?: return@execute
                    val scaled = if (decoded.width > 256 || decoded.height > 256) {
                        val s = Bitmap.createScaledBitmap(decoded, 256, 256, true)
                        if (s !== decoded) decoded.recycle()
                        s
                    } else {
                        decoded
                    }

                    mainHandler.post {
                        if (serviceStopped || urlStr != curArtUrl) {
                            scaled.recycle()
                            return@post
                        }
                        curArtBitmap = scaled
                        updateSessionAndNotification(forceForeground = false)
                    }
                } catch (_: Throwable) {
                    // Keep notification without artwork on transient error
                } finally {
                    try {
                        conn?.disconnect()
                    } catch (_: Throwable) {
                    }
                }
            }
        } catch (_: RejectedExecutionException) {
            // Service shutting down
        }
    }

    private fun requestFocusAndWake() {
        if (!hasAudioFocus) {
            try {
                val am = audioManager
                if (am != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    if (focusRequest == null) {
                        focusRequest = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                            .setAudioAttributes(
                                AudioAttributes.Builder()
                                    .setUsage(AudioAttributes.USAGE_MEDIA)
                                    .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                                    .build()
                            )
                            .setOnAudioFocusChangeListener(focusListener, mainHandler)
                            .build()
                    }
                    val res = focusRequest?.let { am.requestAudioFocus(it) }
                    hasAudioFocus = res == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
                }
            } catch (_: Throwable) {
            }
        }
        try {
            wakeLock?.let {
                if (!it.isHeld) it.acquire(4 * 60 * 60 * 1000L)
            }
        } catch (_: Throwable) {
        }
    }

    private fun releaseWakeLockOnly() {
        try {
            wakeLock?.let { if (it.isHeld) it.release() }
        } catch (_: Throwable) {
        }
    }

    private fun releaseWakeAndFocus() {
        releaseWakeLockOnly()
        hasAudioFocus = false
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                focusRequest?.let { audioManager?.abandonAudioFocusRequest(it) }
            }
        } catch (_: Throwable) {
        }
    }

    private fun updateSessionAndNotification(forceForeground: Boolean): Boolean {
        if (serviceStopped) return false
        val session = mediaSession ?: return false

        val metaBuilder = MediaMetadata.Builder()
            .putString(MediaMetadata.METADATA_KEY_TITLE, curTitle)
            .putString(MediaMetadata.METADATA_KEY_ARTIST, curArtist)
            .putString(MediaMetadata.METADATA_KEY_ALBUM, curAlbum)
        if (curDurationMs in 1..MAX_DURATION_MS) {
            metaBuilder.putLong(MediaMetadata.METADATA_KEY_DURATION, curDurationMs)
        }
        curArtBitmap?.let {
            if (!it.isRecycled) {
                metaBuilder.putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, it)
            }
        }
        session.setMetadata(metaBuilder.build())

        val actions = PlaybackState.ACTION_PLAY or
            PlaybackState.ACTION_PAUSE or
            PlaybackState.ACTION_PLAY_PAUSE or
            PlaybackState.ACTION_SKIP_TO_NEXT or
            PlaybackState.ACTION_SKIP_TO_PREVIOUS or
            PlaybackState.ACTION_SEEK_TO or
            PlaybackState.ACTION_STOP

        val stateCode = if (curPlaying) PlaybackState.STATE_PLAYING else PlaybackState.STATE_PAUSED
        val pbState = PlaybackState.Builder()
            .setActions(actions)
            .setState(stateCode, curPositionMs, if (curPlaying) curPlaybackSpeed else 0.0f)
            .build()
        session.setPlaybackState(pbState)

        val notification = buildNotification(session)
        if (forceForeground || !isForegroundActive) {
            return try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    startForeground(
                        NOTIFICATION_ID,
                        notification,
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
                    )
                } else {
                    startForeground(NOTIFICATION_ID, notification)
                }
                isForegroundActive = true
                true
            } catch (_: Throwable) {
                false
            }
        }

        return try {
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            nm.notify(NOTIFICATION_ID, notification)
            true
        } catch (_: Throwable) {
            false
        }
    }

    private fun buildNotification(session: MediaSession): Notification {
        val openIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val contentPi = PendingIntent.getActivity(
            this,
            0,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val prevAction = Notification.Action.Builder(
            Icon.createWithResource(this, android.R.drawable.ic_media_previous),
            "Previous",
            controlBroadcastIntent(ACTION_PREV, 1)
        ).build()

        val toggleAction = if (curPlaying) {
            Notification.Action.Builder(
                Icon.createWithResource(this, android.R.drawable.ic_media_pause),
                "Pause",
                controlBroadcastIntent(ACTION_PAUSE, 2)
            ).build()
        } else {
            Notification.Action.Builder(
                Icon.createWithResource(this, android.R.drawable.ic_media_play),
                "Play",
                controlBroadcastIntent(ACTION_PLAY, 2)
            ).build()
        }

        val nextAction = Notification.Action.Builder(
            Icon.createWithResource(this, android.R.drawable.ic_media_next),
            "Next",
            controlBroadcastIntent(ACTION_NEXT, 3)
        ).build()

        val builder = Notification.Builder(this, CHANNEL_ID)
            .setContentTitle(curTitle)
            .setContentText(if (curArtist.isNotBlank()) curArtist else "Cadence Beta")
            .setSubText("BETA")
            .setSmallIcon(R.drawable.ic_stat_cadence)
            .setContentIntent(contentPi)
            .setOngoing(curPlaying)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .addAction(prevAction)
            .addAction(toggleAction)
            .addAction(nextAction)
            .setStyle(
                Notification.MediaStyle()
                    .setMediaSession(session.sessionToken)
                    .setShowActionsInCompactView(0, 1, 2)
            )

        curArtBitmap?.let { if (!it.isRecycled) builder.setLargeIcon(it) }
        return builder.build()
    }

    private fun controlBroadcastIntent(action: String, reqCode: Int): PendingIntent {
        val intent = Intent(action).setPackage(packageName)
        return PendingIntent.getBroadcast(
            this,
            reqCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
    }

    private fun ensureChannel() {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val existing = nm.getNotificationChannel(CHANNEL_ID)
        if (existing == null) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                "Cadence Beta Playback",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "Active audio playback controls for Cadence Beta"
                setShowBadge(false)
                lockscreenVisibility = Notification.VISIBILITY_PUBLIC
            }
            nm.createNotificationChannel(channel)
        }
    }

    override fun onDestroy() {
        serviceStopped = true
        isServiceRunning = false
        isPlayingNow = false
        isForegroundActive = false
        pausedByTransientLoss = false
        isDucked = false
        mainHandler.removeCallbacksAndMessages(null)
        releaseWakeAndFocus()
        if (noisyRegistered) {
            try {
                unregisterReceiver(noisyReceiver)
            } catch (_: Throwable) {
            }
            noisyRegistered = false
        }
        if (controlRegistered) {
            try {
                unregisterReceiver(controlReceiver)
            } catch (_: Throwable) {
            }
            controlRegistered = false
        }
        mediaSession?.isActive = false
        mediaSession?.release()
        mediaSession = null
        artExecutor.shutdownNow()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null
}
