package ai.cottage.app.save

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.util.Log
import android.webkit.WebView
import androidx.activity.result.ActivityResult
import androidx.appcompat.app.AppCompatActivity
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin
import java.util.Locale
import java.util.concurrent.Executor
import java.util.concurrent.Executors

/** Jackson has no Kotlin module, so arguments are mutable properties. */
@InvokeArg
class SaveArgs {
    var requestId: Long? = null
    var fileName: String? = null
    var contents: String? = null
}
/** The request id Rust cancels when its wait expires. */
@InvokeArg
class CancelArgs {
    var requestId: Long? = null
}
/**
 * Android save through the system document picker. The write runs on a worker;
 * a timeout cancels the pending request, so a late pick does not write. A write
 * already in flight cannot be undone and is reported as unconfirmed.
 */
@TauriPlugin
class SaveExportPlugin(private val activity: Activity) : Plugin(activity) {
    private val executor: Executor = Executors.newSingleThreadExecutor()
    private val gate = SaveGate()
    /**
     * The one live request's arguments. Holding them here keeps the activity
     * result from re-deserialising a payload of up to 32 MiB on the UI thread.
     */
    @Volatile
    private var pending: SaveArgs? = null
    override fun load(webView: WebView) {
        // The plugin manager registers the activity-result launchers.
    }
    @Command
    fun saveExport(invoke: Invoke) {
        val args = try {
            invoke.parseArgs(SaveArgs::class.java)
        } catch (_: Throwable) {
            invoke.reject(ERROR_NAME, ERROR_NAME)
            return
        }
        val name = args.fileName
        val contents = args.contents
        val request = args.requestId
        if (name.isNullOrEmpty() || contents == null || request == null) {
            invoke.reject(ERROR_NAME, ERROR_NAME)
            return
        }
        if (!gate.begin(request)) {
            invoke.reject(ERROR_OPEN, ERROR_OPEN)
            return
        }
        pending = args
        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = mimeType(name)
            putExtra(Intent.EXTRA_TITLE, name)
        }

        activity.runOnUiThread {
            try {
                startActivityForResult(invoke, intent, "onSaveResult")
            } catch (_: Throwable) {
                release(request)
                invoke.reject(ERROR_FAILED, ERROR_FAILED)
            }
        }
    }

    /** The Rust wait expired; a later pick must not write. */
    @Command
    fun cancelSave(invoke: Invoke) {
        val args = try {
            invoke.parseArgs(CancelArgs::class.java)
        } catch (_: Throwable) {
            invoke.reject(ERROR_NAME, ERROR_NAME)
            return
        }
        args.requestId?.let { request ->
            if (gate.cancel(request)) clearPending(request)
        }
        invoke.resolve()
    }

    /** A dismissed picker cancels; a chosen destination saves after the write. */
    @ActivityCallback
    private fun onSaveResult(invoke: Invoke, result: ActivityResult) {
        val args = pending
        val request = args?.requestId
        if (args == null || request == null) {
            gate.reset()
            pending = null
            invoke.resolveObject(false)
            return
        }

        val uri = result.data?.data
        if (result.resultCode != Activity.RESULT_OK || uri == null) {
            release(request)
            invoke.resolveObject(false)
            return
        }
        if (!gate.claim(request)) {
            // Timed out or superseded: a late pick never writes.
            clearPending(request)
            invoke.resolveObject(false)
            return
        }

        SaveWriter(executor).submit(
            contents = args.contents ?: "",
            open = { activity.contentResolver.openOutputStream(uri, "wt") },
            confirm = { gate.claim(request) },
            onSaved = {
                release(request)
                invoke.resolveObject(true)
            },
            onCancelled = {
                release(request)
                invoke.resolveObject(false)
            },
            onFailed = { error ->
                release(request)
                // Never log the message or destination: providers embed the URI.
                Log.w(TAG, "The document picker write failed: ${error.javaClass.simpleName}")
                invoke.reject(ERROR_WRITE, ERROR_WRITE)
            }
        )
    }

    /** A lost result must not pin the next save. */
    override fun onDestroy(activity: AppCompatActivity) {
        gate.reset()
        pending = null
    }

    private fun release(request: Long) {
        gate.finish(request)
        clearPending(request)
    }

    private fun clearPending(request: Long) {
        if (pending?.requestId == request) pending = null
    }

    private fun mimeType(name: String): String {
        val lower = name.lowercase(Locale.ROOT)
        return when {
            lower.endsWith(".json") -> "application/json"
            lower.endsWith(".md") -> "text/markdown"
            else -> "text/plain"
        }
    }

    private companion object {
        const val TAG = "CottageSave"
        const val ERROR_OPEN = "save-open"
        const val ERROR_NAME = "invalid-name"
        const val ERROR_WRITE = "write-failed"
        const val ERROR_FAILED = "save-failed"
    }
}
