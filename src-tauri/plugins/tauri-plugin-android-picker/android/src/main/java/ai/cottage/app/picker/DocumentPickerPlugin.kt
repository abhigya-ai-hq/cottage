package ai.cottage.app.picker

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.webkit.WebView
import androidx.activity.result.ActivityResult
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin

@InvokeArg
class OpenUriArgs {
    var uri: String? = null
}

/**
 * Picks one document with the system picker and opens only content URIs that
 * the Rust host registered from the current picker grant. JavaScript cannot
 * call this plugin directly: build.rs registers no webview commands.
 */
@TauriPlugin
class DocumentPickerPlugin(private val activity: Activity) : Plugin(activity) {
    override fun load(webView: WebView) {
        // The plugin manager registers the activity-result launchers.
    }

    @Command
    fun pickDocument(invoke: Invoke) {
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "*/*"
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        activity.runOnUiThread {
            try {
                startActivityForResult(invoke, intent, "onPickResult")
            } catch (_: Throwable) {
                invoke.reject("picker-open", "picker-open")
            }
        }
    }

    @ActivityCallback
    private fun onPickResult(invoke: Invoke, result: ActivityResult) {
        val uri = result.data?.data
        if (result.resultCode != Activity.RESULT_OK || uri == null) {
            invoke.resolve()
            return
        }
        invoke.resolveObject(uri.toString())
    }

    @Command
    fun openUri(invoke: Invoke) {
        val args = try {
            invoke.parseArgs(OpenUriArgs::class.java)
        } catch (_: Throwable) {
            invoke.reject("invalid-uri", "invalid-uri")
            return
        }
        val raw = args.uri?.takeIf { it.startsWith("content://") }
        if (raw == null) {
            invoke.reject("invalid-uri", "invalid-uri")
            return
        }
        val uri = Uri.parse(raw)
        val mime = try {
            activity.contentResolver.getType(uri) ?: "*/*"
        } catch (_: Throwable) {
            "*/*"
        }
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, mime)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        activity.runOnUiThread {
            try {
                activity.startActivity(intent)
                invoke.resolve()
            } catch (_: Throwable) {
                invoke.reject("open-failed", "open-failed")
            }
        }
    }
}
