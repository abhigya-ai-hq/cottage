package ai.cottage.app.phonecall

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

/**
 * The call's lifecycle: one microphone, held by a foreground service.
 *
 * `start` opens the recorder and the ongoing notification; `stop` ends both.
 * `pause` and `resume` are the notification's Mute action, reachable from the
 * webview too, and neither ends the service: a muted call is still a call.
 *
 * The service owns the capture, not this plugin, because the activity may be
 * destroyed while the call continues. Everything that needs to survive the
 * activity is in [CallService].
 */
@TauriPlugin
class PhoneCallPlugin(private val activity: Activity) : Plugin(activity) {
    private companion object {
        const val MIC_REQUEST = 0x4341
        const val NOTIFICATION_REQUEST = 0x4342
        /** Why a call was not started: its controls have nowhere to live. */
        const val CODE_NOTIFICATION_DENIED = "notification-denied"
    }

    @Command
    fun status(invoke: Invoke) {
        val payload = JSObject()
        payload.put("available", hasMicrophone())
        payload.put("running", CallService.running)
        payload.put("canNotify", canNotify())
        invoke.resolve(payload)
    }

    @Command
    fun start(invoke: Invoke) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            invoke.reject("This device can't hold a call.", "unsupported")
            return
        }
        if (!hasMicrophone()) {
            // The permission result arrives through the activity callback, which
            // a plugin cannot await here. Asking and refusing makes the system
            // prompt appear once; the next press starts because the grant is now
            // in place.
            activity.requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), MIC_REQUEST)
            invoke.reject("Microphone access is not allowed for Cottage.", "permission-denied")
            return
        }
        if (!canNotify()) {
            // The notification is the call's only control while the app is in
            // the background: no permission means no Mute, no Hang up, and a
            // reader who cannot stop the microphone from the lock screen. Ask,
            // and refuse this press: the grant is in place for the next one.
            activity.requestPermissions(
                arrayOf(Manifest.permission.POST_NOTIFICATIONS),
                NOTIFICATION_REQUEST
            )
            val refusal = JSObject()
            refusal.put("started", false)
            refusal.put("code", CODE_NOTIFICATION_DENIED)
            invoke.resolve(refusal)
            return
        }

        val intent = Intent(activity, CallService::class.java).setAction(CallService.ACTION_START)
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                activity.startForegroundService(intent)
            } else {
                activity.startService(intent)
            }
        } catch (_: Exception) {
            invoke.reject("The microphone could not start.", "no-input-device")
            return
        }
        val started = JSObject()
        started.put("started", true)
        invoke.resolve(started)
    }

    @Command
    fun stop(invoke: Invoke) {
        send(CallService.ACTION_STOP)
        invoke.resolve()
    }

    @Command
    fun pause(invoke: Invoke) {
        send(CallService.ACTION_MUTE)
        invoke.resolve()
    }

    @Command
    fun resume(invoke: Invoke) {
        send(CallService.ACTION_UNMUTE)
        invoke.resolve()
    }

    private fun send(action: String) {
        val intent = Intent(activity, CallService::class.java).setAction(action)
        // A service cannot be started from the background on recent Android;
        // the call is already over or closing in that case, so the action has
        // nothing left to change.
        runCatching { activity.startService(intent) }
    }

    private fun hasMicrophone(): Boolean =
        activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO) ==
            PackageManager.PERMISSION_GRANTED

    /** Whether the call's notification, and with it its controls, can be shown. */
    private fun canNotify(): Boolean =
        Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
            activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED
}
