package ai.cottage.app.phonecall

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.os.Build
import android.os.IBinder
import kotlin.concurrent.thread

/**
 * The microphone a phone call holds for its whole length.
 *
 * One `AudioRecord` opens when the call starts and is not closed between turns.
 * The service exists for two reasons Android does not let the app choose: a
 * recording that outlives the activity has to run from a foreground service of
 * type `microphone`, and that service is what keeps the OS microphone indicator
 * on for the call instead of blinking once per recognised sentence.
 *
 * The notification is the call's only control when the app is in the background:
 * Mute pauses the recorder without ending the call, Hang up stops it. Both act on
 * the capture here, not on a webview that Android may have suspended, so a call
 * always has a way to end.
 *
 * Audio is read as 16 kHz mono PCM16 and handed to the Rust decoder; it is never
 * written to a file and never sent anywhere.
 */
class CallService : Service() {
    companion object {
        const val ACTION_START = "ai.cottage.app.phonecall.START"
        const val ACTION_STOP = "ai.cottage.app.phonecall.STOP"
        const val ACTION_MUTE = "ai.cottage.app.phonecall.MUTE"
        const val ACTION_UNMUTE = "ai.cottage.app.phonecall.UNMUTE"
        const val ACTION_HANG_UP = "ai.cottage.app.phonecall.HANG_UP"

        private const val CHANNEL_ID = "cottage_call"
        private const val NOTIFICATION_ID = 0x4341
        private const val SAMPLE_RATE = 16_000
        /** 20 ms of audio per JNI call: small enough to keep the VAD frame tight. */
        private const val BLOCK_FRAMES = SAMPLE_RATE / 50

        /** Whether a call is holding the microphone, for `status`. */
        @Volatile
        var running = false
    }

    /**
     * One recorder and the thread reading it.
     *
     * The flag belongs to this session, not to the service: `closeRecorder`
     * clears it before it joins, so a read that returns late from a recorder
     * that has already been released cannot be mistaken for a failure of the
     * next session. A shared flag let the old thread re-enter its loop after
     * Unmute and report a dead microphone, which ended a live call.
     */
    private class Session(val recorder: AudioRecord) {
        @Volatile var alive = true
        var worker: Thread? = null
        var canceller: AcousticEchoCanceler? = null
    }

    private var capture: Session? = null
    @Volatile private var muted = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        running = true
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val channel = NotificationChannel(
            CHANNEL_ID,
            "Voice call",
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            description = "Microphone and hang-up controls for a Cottage voice call"
            setShowBadge(false)
        }
        manager.createNotificationChannel(channel)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_MUTE -> {
                if (!muted) {
                    muted = true
                    closeRecorder()
                    CallBridge.onMuted(true)
                    updateNotification()
                }
                return START_NOT_STICKY
            }
            ACTION_UNMUTE -> {
                if (muted) {
                    muted = false
                    openRecorder()
                    CallBridge.onMuted(false)
                    updateNotification()
                }
                return START_NOT_STICKY
            }
            ACTION_HANG_UP -> {
                finishCall(hangUp = true)
                return START_NOT_STICKY
            }
            ACTION_STOP -> {
                finishCall(hangUp = false)
                return START_NOT_STICKY
            }
        }

        // START, and the system restarting the service. Foreground first: the
        // platform allows five seconds to show the notification after the start,
        // and a recording opened before it would be a microphone with no visible
        // call behind it.
        startForegroundCompat()
        if (capture == null && !muted) openRecorder()
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        closeRecorder()
        running = false
        super.onDestroy()
    }

    private fun startForegroundCompat() {
        val notification = buildNotification()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
            )
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    private fun openRecorder() {
        if (capture != null) return
        val minimum = AudioRecord.getMinBufferSize(
            SAMPLE_RATE,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT
        )
        if (minimum <= 0) {
            CallBridge.onCaptureError("no-input-device")
            stopSelf()
            return
        }
        val buffer = maxOf(minimum, BLOCK_FRAMES * 2 * 8)
        val created = try {
            // The raw microphone, not VOICE_COMMUNICATION. The call path is
            // tuned for telephony: its noise suppression and automatic gain
            // remove exactly the detail the decoder needs, and the app does not
            // need its echo canceller because a reply's audio is never
            // transcribed. The recogniser gets the device's own signal.
            AudioRecord(
                MediaRecorder.AudioSource.MIC,
                SAMPLE_RATE,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
                buffer
            )
        } catch (_: Exception) {
            null
        } ?: try {
            AudioRecord(
                MediaRecorder.AudioSource.VOICE_RECOGNITION,
                SAMPLE_RATE,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
                buffer
            )
        } catch (_: Exception) {
            null
        }

        if (created == null || created.state != AudioRecord.STATE_INITIALIZED) {
            created?.release()
            CallBridge.onCaptureError("no-input-device")
            stopSelf()
            return
        }
        val session = Session(created)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N &&
            AcousticEchoCanceler.isAvailable()
        ) {
            session.canceller = AcousticEchoCanceler.create(created.audioSessionId)?.also {
                runCatching { it.enabled = true }
            }
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            runCatching {
                created.preferredDevice = null
            }
        }
        try {
            created.startRecording()
        } catch (_: Exception) {
            created.release()
            CallBridge.onCaptureError("no-input-device")
            stopSelf()
            return
        }
        if (created.recordingState != AudioRecord.RECORDSTATE_RECORDING) {
            created.release()
            CallBridge.onCaptureError("no-input-device")
            stopSelf()
            return
        }

        capture = session
        val block = ShortArray(BLOCK_FRAMES)
        session.worker = thread(name = "cottage-call-capture") {
            while (session.alive) {
                val read = try {
                    created.read(block, 0, block.size)
                } catch (_: Exception) {
                    -1
                }
                if (read <= 0) {
                    // A read that fails after this session was closed is the
                    // close waking the thread, not a dead microphone: another
                    // session may own the recorder by now.
                    if (read < 0 && session.alive) {
                        // A dead recorder is a call that can no longer listen.
                        // Rust ends the mode rather than pretending to hear.
                        CallBridge.onCaptureError("no-input-device")
                        stopSelf()
                    }
                    continue
                }
                // A read that was in flight across a close is this session's
                // last one, and it is not the call's audio any more.
                if (session.alive) CallBridge.pushSamples(block, read)
            }
        }
    }

    private fun closeRecorder() {
        val closing = capture
        capture = null
        // Cleared before the join, so the thread's own checks see the close even
        // if it is still blocked in a read and the join times out.
        closing?.alive = false
        closing?.worker?.let { runCatching { it.join(500) } }
        closing?.canceller?.let { runCatching { it.release() } }
        closing?.recorder?.let {
            runCatching { it.stop() }
            runCatching { it.release() }
        }
    }

    private fun finishCall(hangUp: Boolean) {
        closeRecorder()
        if (hangUp) CallBridge.onHangUp()
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    private fun updateNotification() {
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        manager.notify(NOTIFICATION_ID, buildNotification())
    }

    private fun buildNotification(): Notification {
        val open = PendingIntent.getActivity(
            this,
            0,
            packageManager.getLaunchIntentForPackage(packageName),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val muteAction = if (muted) ACTION_UNMUTE else ACTION_MUTE
        val muteTitle = if (muted) "Unmute" else "Mute"
        val mute = PendingIntent.getService(
            this,
            1,
            Intent(this, CallService::class.java).setAction(muteAction),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val hangUp = PendingIntent.getService(
            this,
            2,
            Intent(this, CallService::class.java).setAction(ACTION_HANG_UP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val builder = Notification.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_call)
            .setContentTitle("Cottage voice call")
            .setContentText(if (muted) "Microphone muted" else "Listening")
            .setContentIntent(open)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(Notification.CATEGORY_CALL)
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .addAction(Notification.Action.Builder(null, muteTitle, mute).build())
            .addAction(Notification.Action.Builder(null, "Hang up", hangUp).build())
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
        }
        return builder.build()
    }
}
