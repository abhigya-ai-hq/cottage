package ai.cottage.app.dictation

import android.app.Activity
import android.content.Context
import android.media.AudioManager
import android.os.Handler
import android.util.Log

/**
 * Silences the OS recogniser's own start/stop tone by briefly muting the streams
 * Google's on-device recogniser plays it through. The original volumes are kept
 * for one transition window and restored after [RESTORE_DELAY_MILLIS] (about
 * 300 ms). A nested transition reuses the first saved volumes and moves the
 * restore out, so the tone stays covered and the user's levels are never lost.
 *
 * The pending mute is persisted before any stream is written to zero, so a crash
 * or process death inside the window is repaired from the marker on next start.
 * Restore failures are logged, retried a couple of times on the main handler,
 * and keep the persisted marker until a later attempt succeeds.
 */
internal class DictationToneSilencer(
    activity: Activity,
    private val handler: Handler,
    private val restoreDelayMillis: Long = RESTORE_DELAY_MILLIS,
) {
    private val streams = intArrayOf(
        AudioManager.STREAM_MUSIC,
        AudioManager.STREAM_NOTIFICATION,
        AudioManager.STREAM_SYSTEM,
    )
    private val silencer = activity.getSystemService(AudioManager::class.java)?.let { manager ->
        VolumeSilencer(
            streams = streams,
            readVolume = { stream ->
                runCatching { manager.getStreamVolume(stream) }
                    .onFailure { Log.w(TAG, "getStreamVolume failed stream=$stream", it) }
                    .getOrDefault(-1)
            },
            writeVolume = { stream, volume ->
                runCatching { manager.setStreamVolume(stream, volume, 0) }
                    .onFailure {
                        Log.w(TAG, "setStreamVolume failed stream=$stream volume=$volume", it)
                    }
                    .isSuccess
            },
            store = SharedPreferencesVolumeMuteStore(
                activity.getSharedPreferences(
                    SharedPreferencesVolumeMuteStore.PREFS_NAME,
                    Context.MODE_PRIVATE,
                ),
                streams,
            ),
        )
    }
    private var pendingRestore: Runnable? = null
    private var restoreRetries = 0

    init {
        if (silencer?.recoverPending() == true) attemptRestore()
    }

    fun mute() {
        val silencer = silencer ?: return
        clearPendingRestore()
        if (!silencer.mute()) return
        val restore = Runnable { attemptRestore() }
        pendingRestore = restore
        handler.postDelayed(restore, restoreDelayMillis)
    }

    /**
     * Mutes until [restoreNow] or a later [mute] schedules the restore. An
     * ordinary streaming session can outlive the transition window because the
     * OS recogniser may end itself, and its stop tone arrives before the final
     * callback. Holding the mute across the session covers that tone too.
     */
    fun hold() {
        val silencer = silencer ?: return
        clearPendingRestore()
        silencer.mute()
    }

    private fun clearPendingRestore() {
        pendingRestore?.let { handler.removeCallbacks(it) }
        pendingRestore = null
        restoreRetries = 0
    }

    fun restoreNow() {
        pendingRestore?.let { handler.removeCallbacks(it) }
        pendingRestore = null
        restoreRetries = 0
        attemptRestore()
    }

    private fun attemptRestore() {
        pendingRestore = null
        when (silencer?.restore() ?: RestoreResult.IDLE) {
            RestoreResult.IDLE, RestoreResult.RESTORED -> restoreRetries = 0
            RestoreResult.FAILED -> {
                if (restoreRetries < MAX_RESTORE_RETRIES) {
                    restoreRetries++
                    val retry = Runnable { attemptRestore() }
                    pendingRestore = retry
                    Log.w(
                        TAG,
                        "Stream volume restore failed; retry $restoreRetries of $MAX_RESTORE_RETRIES",
                    )
                    handler.postDelayed(retry, RESTORE_RETRY_DELAY_MILLIS)
                } else {
                    restoreRetries = 0
                    Log.w(
                        TAG,
                        "Stream volume restore failed after $MAX_RESTORE_RETRIES retries; " +
                            "keeping pending marker for next start",
                    )
                }
            }
        }
    }

    companion object {
        private const val TAG = "DictationToneSilencer"
        const val RESTORE_DELAY_MILLIS = 300L
        const val RESTORE_RETRY_DELAY_MILLIS = 150L
        const val MAX_RESTORE_RETRIES = 2
    }
}
