package ai.cottage.app.signin

import android.app.Activity
import android.content.Intent
import android.os.Build
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin

/**
 * Starts and stops the keepalive around one connector sign-in.
 *
 * The service, not this plugin, holds the process: the activity may already be
 * behind Chrome when the browser reaches the loopback listener.
 */
@TauriPlugin
class SignInPlugin(private val activity: Activity) : Plugin(activity) {
    @Command
    fun start(invoke: Invoke) {
        val intent = Intent(activity, SignInService::class.java)
            .setAction(SignInService.ACTION_START)
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                activity.startForegroundService(intent)
            } else {
                activity.startService(intent)
            }
        } catch (_: Exception) {
            invoke.reject("The sign-in keepalive could not start.", "unavailable")
            return
        }
        invoke.resolve()
    }

    @Command
    fun stop(invoke: Invoke) {
        // Stopping a service that is already gone is success: the sign-in it
        // guarded has ended either way.
        runCatching {
            activity.stopService(Intent(activity, SignInService::class.java))
        }
        invoke.resolve()
    }
}
