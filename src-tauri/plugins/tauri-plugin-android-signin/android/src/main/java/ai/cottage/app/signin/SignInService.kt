package ai.cottage.app.signin

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper

/**
 * The foreground state that keeps the loopback listener alive behind Chrome.
 *
 * Android freezes a cached process. The listener's socket stays bound in the
 * kernel, but the app never runs to accept or answer, so the browser's redirect
 * hangs. A `dataSync` foreground service moves the process out of the cached
 * state for as long as a sign-in can wait.
 *
 * The service stops when the connector flow completes, cancels, or reopens, and
 * stops itself after [TIMEOUT_MS] so an abandoned attempt cannot leave a
 * notification behind. The timeout is one minute longer than the loopback
 * listener's five-minute window.
 */
class SignInService : Service() {
    companion object {
        const val ACTION_START = "ai.cottage.app.signin.START"
        private const val CHANNEL_ID = "cottage_signin"
        private const val NOTIFICATION_ID = 0x5347
        private const val TIMEOUT_MS = 6 * 60 * 1000L
    }

    private val handler = Handler(Looper.getMainLooper())
    private val timeout = Runnable { stopSelf() }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val channel = NotificationChannel(
            CHANNEL_ID,
            "Sign-in",
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            description = "Keeps Cottage awake while the browser finishes connecting an app"
            setShowBadge(false)
        }
        manager.createNotificationChannel(channel)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        startForegroundCompat()
        handler.removeCallbacks(timeout)
        handler.postDelayed(timeout, TIMEOUT_MS)
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        handler.removeCallbacks(timeout)
        super.onDestroy()
    }

    private fun startForegroundCompat() {
        val notification = Notification.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_signin)
            .setContentTitle("Finishing sign-in")
            .setContentText("Return to Cottage to finish connecting the app.")
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .build()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
            )
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }
}
