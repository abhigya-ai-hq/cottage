package ai.cottage.app.authsession

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.util.Log
import android.webkit.WebView
import androidx.activity.result.ActivityResultCaller
import androidx.activity.result.ActivityResultLauncher
import androidx.browser.auth.AuthTabIntent
import androidx.browser.customtabs.CustomTabsClient
import androidx.browser.customtabs.CustomTabsIntent
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin

/**
 * Arguments for `openAuthSession`. Jackson's mapper has no Kotlin module, so
 * this is a no-argument class with a mutable property.
 */
@InvokeArg
class OpenArgs {
    var url: String? = null
}

/**
 * Presents the sign-in page in an OS-owned browser tab, never in a WebView.
 *
 * Auth Tab is used when the default browser implements it: the browser verifies
 * the redirect, keeps a real URL bar, and shares the browser session. Browsers
 * without it get a Custom Tab, which offers the same in-app surface without the
 * redirect hardening.
 *
 * The callback is not returned to Rust. The redirect reopens the app through
 * the existing `ai.cottage.app` intent filter, so the deep-link claim path stays
 * the only way a grant is spent. No second scheme is declared here.
 */
@TauriPlugin
class AuthSessionPlugin(private val activity: Activity) : Plugin(activity) {
    private var launcher: ActivityResultLauncher<Intent>? = null

    /**
     * The Auth Tab launcher must be registered before the activity starts, so it
     * is created here rather than on the first sign-in.
     */
    override fun load(webView: WebView) {
        val caller = activity as? ActivityResultCaller ?: return
        launcher = try {
            AuthTabIntent.registerActivityResultLauncher(caller) { result ->
                deliver(result)
            }
        } catch (_: Throwable) {
            // An activity that cannot register, or an ActivityX version that
            // rejects late registration, falls back to a Custom Tab.
            null
        }
    }

    @Command
    fun openAuthSession(invoke: Invoke) {
        val args = try {
            invoke.parseArgs(OpenArgs::class.java)
        } catch (_: Throwable) {
            invoke.reject(ERROR_INVALID_URL, ERROR_INVALID_URL)
            return
        }
        val url = args.url
        val uri = if (url == null) null else httpsUrl(url)
        if (uri == null) {
            invoke.reject(ERROR_INVALID_URL, ERROR_INVALID_URL)
            return
        }

        activity.runOnUiThread {
            try {
                present(uri)
                invoke.resolve()
            } catch (_: Throwable) {
                // Never fall through to an in-app WebView on failure.
                invoke.reject(ERROR_UNAVAILABLE, ERROR_UNAVAILABLE)
            }
        }
    }

    private fun present(uri: Uri) {
        val tab = launcher
        val provider = try {
            CustomTabsClient.getPackageName(activity, null, false)
        } catch (_: Throwable) {
            null
        }
        if (tab != null && provider != null && CustomTabsClient.isAuthTabSupported(activity, provider)) {
            AuthTabIntent.Builder().build().launch(tab, uri, CALLBACK_SCHEME)
            return
        }
        CustomTabsIntent.Builder().build().launchUrl(activity, uri)
    }

    /**
     * Auth Tab reports its redirect through the activity result. Re-enter the
     * app through the same intent filter the browser would use, so both paths
     * end in one deep-link handler.
     *
     * A process death while the tab is open loses that result; unlike a Custom
     * Tab, the browser does not reopen the app on its own, so the user has to
     * start the sign-in again. Resuming a pending session is not implemented.
     */
    private fun deliver(result: AuthTabIntent.AuthResult) {
        if (result.resultCode != AuthTabIntent.RESULT_OK) {
            // Never log the URI. A failed or timed-out redirect verification is
            // the one signal that the callback may have been tampered with.
            if (result.resultCode == AuthTabIntent.RESULT_CANCELED) {
                Log.i(TAG, "Auth Tab closed without a redirect")
            } else {
                Log.w(TAG, "Auth Tab ended with result code ${result.resultCode}")
            }
            return
        }
        val callback = result.resultUri ?: return
        if (callback.scheme != CALLBACK_SCHEME) return
        val intent = Intent(Intent.ACTION_VIEW, callback)
            .setPackage(activity.packageName)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
        try {
            activity.startActivity(intent)
        } catch (_: Throwable) {
            // The launcher result is the last chance to deliver; nothing else
            // is safe to fall back to.
        }
    }

    private fun httpsUrl(value: String): Uri? {
        val uri = try {
            Uri.parse(value)
        } catch (_: Throwable) {
            return null
        }
        if (uri.scheme != "https") return null
        if (uri.host.isNullOrEmpty()) return null
        if (uri.userInfo != null) return null
        return uri
    }

    private companion object {
        const val TAG = "CottageAuth"
        const val CALLBACK_SCHEME = "ai.cottage.app"
        const val ERROR_INVALID_URL = "invalid-url"
        const val ERROR_UNAVAILABLE = "unavailable"
    }
}
