package ai.cottage.app

import android.content.Context
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.view.View
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.ScriptHandler
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import kotlin.math.ceil

class MainActivity : TauriActivity() {
    private var webView: WebView? = null
    private var wasPaused = false

    // The heights last handed to the page. The insets listener runs on every
    // frame of the keyboard animation, so the script is only worth running when
    // a value actually moved. A value alone does not prove the write reached
    // the document the reader will see: `about:blank` accepts it during a
    // navigation. `documentGeneration` advances when a page finishes loading,
    // so an answer written before that lands under the old generation and the
    // next publish still runs.
    private var safeTop = 0
    private var safeBottom = 0
    private var documentGeneration = 0
    private var publishedSafeTop: Int? = null
    private var publishedSafeBottom: Int? = null
    private var publishedGeneration = -1

    // The same script, re-registered on every change, so each new document
    // (including a reload, which drops the inline properties) starts with the
    // current heights instead of waiting for an inset that may never move.
    private var documentScript: ScriptHandler? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // reqwest uses Android's certificate verifier through this crate.
        // Initialize it before the first HTTPS request in the webview or Rust.
        try {
            initRustlsPlatformVerifier(this)
        } catch (error: Throwable) {
            Log.e("CottageTls", "TLS verifier initialization failed", error)
        }

        // `WryActivity` does not ask for edge-to-edge, so the window only draws
        // under the bars on Android 15 and up, where the platform enforces it
        // for `targetSdk` 36. The page is meant to fill the screen on every
        // supported version, and the padding below gives back exactly what the
        // page cannot use, so the request is made here rather than inherited.
        WindowCompat.setDecorFitsSystemWindows(window, false)

        // The keyboard and a landscape camera cutout still take space: the IME
        // because a page under it cannot be typed in, the cutout because the
        // drawer starts at x = 0. The status and navigation bars do not — the
        // page draws under both. The top is not padded at all: `systemBars()`
        // already covers the display cutout in portrait, so the cutout top
        // would clear the same space twice once the page adds the published
        // `--m1-safe-top`.
        val rootView = window.decorView.findViewById<View>(android.R.id.content)
        ViewCompat.setOnApplyWindowInsetsListener(rootView) { view, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or
                    WindowInsetsCompat.Type.displayCutout()
            )
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            view.setPadding(
                bars.left,
                0,
                bars.right,
                ime.bottom
            )

            // The page clears the bars it now draws under, in the unit it
            // measures padding in. The insets above are physical pixels
            // because the padding they feed is native; a CSS custom property
            // is read in CSS pixels, so the heights are converted here with the
            // density of the view whose insets these are. The activity's
            // metrics are the primary display's, which is a different number
            // for a window on a secondary display or an app with its own
            // display size. The bottom is zero while the keyboard is up: the
            // padding above already shrank the page by the IME, so the gesture
            // bar under it would count twice.
            val density = view.resources.displayMetrics.density
            safeTop = cssPixels(bars.top, density)
            safeBottom = if (ime.bottom > 0) 0 else cssPixels(bars.bottom, density)
            publishSafeArea()

            insets
        }

        applySystemBarAppearance()
        refreshBarIconAppearance()
    }

    /**
     * The WebView is created by the Rust side after this activity exists, so
     * the first insets can arrive before there is a document to write to. This
     * hook runs before `loadUrl` commits, which is why the publish it triggers
     * registers the document-start script rather than trusting its own write.
     *
     * `wry` calls this hook from `setWebView` and installs its own
     * `RustWebViewClient` after that call returns, so wrapping here would wrap
     * nothing and the next `setWebViewClient` would discard it. Both the
     * install and the publish are posted instead: the runnable runs once the
     * creation message is done, wrapping the client `wry` has already set.
     */
    override fun onWebViewCreate(webView: WebView) {
        this.webView = webView
        webView.post {
            installDocumentClient(webView)
            publishSafeArea(force = true)
        }
    }

    /**
     * A resumed activity may be showing a document that was never painted with
     * the insets, and the icon colour has to follow that document's theme.
     */
    override fun onResume() {
        super.onResume()
        publishSafeArea(force = true)
        refreshBarIconAppearance()
        repaintWebViewAfterResume()
    }

    override fun onPause() {
        super.onPause()
        wasPaused = true
    }

    /**
     * A WebView that spent time in the background can resume with a stale
     * surface: the page stays blank until a touch or scroll makes it draw.
     * Bouncing the native view's visibility across two frames makes Android
     * drop and re-attach the embedded surface, then invalidating repaints it.
     */
    private fun repaintWebViewAfterResume() {
        if (!wasPaused) return
        wasPaused = false
        val view = webView ?: return
        view.postOnAnimation {
            if (webView !== view) return@postOnAnimation
            view.visibility = View.INVISIBLE
            view.postOnAnimation {
                if (webView !== view) return@postOnAnimation
                view.visibility = View.VISIBLE
                view.invalidate()
            }
        }
    }

    /**
     * Coming back to the foreground, or closing the keyboard, does not move the
     * insets, so nothing would re-publish a page that missed one. Focus is the
     * signal that the document is on screen and can be written to.
     */
    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (!hasFocus) return
        publishSafeArea(force = true)
        refreshBarIconAppearance()
    }

    /**
     * Hands the bar heights to the page as `--m1-safe-top` and
     * `--m1-safe-bottom`. CSS cannot measure a native inset, and these are the
     * two the header and the full-bleed surfaces need.
     *
     * The script returns the value it read back, so the cache only moves when
     * the write landed in a document, and it is stamped with the generation the
     * call was made in. A write that reached `about:blank` during a navigation
     * matches the value but belongs to the generation that is ending, so the
     * publish after the new document commits still runs.
     *
     * The same script is registered as a document-start script, so a reload that
     * drops the inline properties gets them again before the first paint.
     */
    private fun publishSafeArea(force: Boolean = false) {
        val view = webView ?: return
        val top = safeTop
        val bottom = safeBottom
        val generation = documentGeneration
        if (
            !force &&
            top == publishedSafeTop &&
            bottom == publishedSafeBottom &&
            generation == publishedGeneration
        ) {
            return
        }

        val script =
            "document.documentElement.style.setProperty('--m1-safe-top','${top}px');" +
                "document.documentElement.style.setProperty('--m1-safe-bottom','${bottom}px');" +
                "document.documentElement.style.getPropertyValue('--m1-safe-top');"

        registerDocumentScript(view, script)

        view.evaluateJavascript(script) { value ->
            // `evaluateJavascript` returns the script's last expression as
            // JSON. A matching value is the only proof the write reached a
            // document; the call itself can run against `about:blank` before
            // the first commit.
            if (value?.trim()?.trim('"') == "${top}px") {
                publishedSafeTop = top
                publishedSafeBottom = bottom
                publishedGeneration = generation
            }
            refreshBarIconAppearance()
        }
    }

    /**
     * Marks every document that finishes loading as a new generation.
     *
     * The WebView's client belongs to wry, the asset loader behind the app, so
     * it is wrapped rather than replaced: every callback the framework client
     * implements is forwarded below and its answer returned unchanged. The
     * remaining `WebViewClient` callbacks are the no-op defaults on both
     * objects, so leaving them out changes nothing.
     *
     * Call this only after `wry` has set its client, which is why the caller
     * posts it: before that point the getter is null or the platform default.
     */
    private fun installDocumentClient(view: WebView) {
        if (view.webViewClient is DocumentWebViewClient) return
        val delegate = view.webViewClient ?: return
        view.webViewClient = DocumentWebViewClient(delegate)
    }

    private inner class DocumentWebViewClient(
        private val delegate: WebViewClient
    ) : WebViewClient() {
        override fun shouldInterceptRequest(
            view: WebView,
            request: WebResourceRequest
        ): WebResourceResponse? = delegate.shouldInterceptRequest(view, request)

        override fun shouldOverrideUrlLoading(
            view: WebView,
            request: WebResourceRequest
        ): Boolean = delegate.shouldOverrideUrlLoading(view, request)

        // Legacy overload: still called when the page targets an older API.
        @Suppress("DEPRECATION")
        override fun shouldOverrideUrlLoading(view: WebView, url: String): Boolean =
            delegate.shouldOverrideUrlLoading(view, url)

        override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
            delegate.onPageStarted(view, url, favicon)
        }

        override fun doUpdateVisitedHistory(view: WebView, url: String, isReload: Boolean) {
            delegate.doUpdateVisitedHistory(view, url, isReload)
        }

        override fun onPageFinished(view: WebView, url: String) {
            delegate.onPageFinished(view, url)
            documentGeneration += 1
            publishSafeArea(force = true)
        }

        override fun onReceivedError(
            view: WebView,
            request: WebResourceRequest,
            error: WebResourceError
        ) {
            delegate.onReceivedError(view, request, error)
        }

        @Suppress("DEPRECATION")
        override fun onReceivedError(
            view: WebView,
            errorCode: Int,
            description: String,
            failingUrl: String
        ) {
            delegate.onReceivedError(view, errorCode, description, failingUrl)
        }
    }

    /**
     * Converts a window inset from physical pixels to the CSS pixels the page
     * measures its padding in.
     *
     * `WindowInsetsCompat` answers in physical pixels; the page's custom
     * property is read in CSS pixels, which are density-independent. Publishing
     * the raw inset scales every padding site by the display density — 2.8× on
     * a 450 dpi phone — and the page then clears a band nearly three times the
     * bar it draws under, on a canvas no bar occupies. At density 2.8125 the
     * 127 px status bar is 46 and the 68 px gesture bar is 25; zero stays zero.
     *
     * Both numbers are passed in so the arithmetic is a pure function of them:
     * the caller owns which display's density applies, and `safeArea.test.ts`
     * can pin the values this returns rather than the tokens it is written
     * with.
     *
     * The result is rounded up so the page never clears less than the bar it
     * sits under, and it stays an integer so the published-value cache keeps
     * answering in whole pixels.
     */
    private fun cssPixels(pixels: Int, density: Float): Int {
        return ceil(pixels / density.toDouble()).toInt()
    }

    /**
     * Keeps one document-start script installed with the current heights.
     *
     * `DOCUMENT_START_SCRIPT` needs a WebView new enough to have it; on an
     * older one the write above and the re-publish on focus and resume are the
     * only path, which is why they exist. Registration can also fail on a
     * WebView that is not ready yet, so a failure must not take the publish
     * down with it.
     */
    private fun registerDocumentScript(view: WebView, script: String) {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) return

        try {
            documentScript?.remove()
            documentScript = WebViewCompat.addDocumentStartJavaScript(view, script, setOf("*"))
        } catch (error: RuntimeException) {
            Log.w("CottageInsets", "document-start script not registered", error)
        }
    }

    // The activity handles `uiMode` in its configChanges so an OS theme switch
    // does not recreate it and drop an in-flight draft. That means the window
    // resources are not re-derived, so the strip and its icons are re-applied
    // here from the configuration the process now has.
    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        // A density or navigation change moves the bars and their CSS pixel
        // heights. Re-request the insets so the published values and the
        // padding follow the new display metrics instead of the old ones.
        findViewById<View>(android.R.id.content)?.requestApplyInsets()
        applySystemBarAppearance()
        refreshBarIconAppearance()
    }

    /**
     * Clears the bars so the page shows through them, and turns off the scrim
     * the platform adds to a transparent navigation bar.
     *
     * The window keeps a canvas background underneath: a transparent window
     * with nothing behind it flashes black during a resize.
     *
     * The colour setters are the pre-35 path. From API 35 (`targetSdk` 36 here)
     * the platform ignores `statusBarColor` and `navigationBarColor` and takes
     * the transparency from edge-to-edge itself, so the contrast flag below is
     * the only lever that still matters there.
     */
    private fun applySystemBarAppearance() {
        // Resource lookups follow the current configuration, so the canvas is
        // the day or night value in `values/` and `values-night/`.
        window.setBackgroundDrawableResource(R.color.m1_canvas)
        window.statusBarColor = Color.TRANSPARENT
        window.navigationBarColor = Color.TRANSPARENT

        // Defaults to true, and applies exactly when the bar is not fully
        // opaque: with the page showing through, the platform would paint a
        // translucent strip over the bottom of the page. API 29+ only.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.isNavigationBarContrastEnforced = false
        }
    }

    /**
     * Asks the page which theme it is showing and colours the bar icons from
     * that answer. The page follows the app's stored preference, which native
     * code cannot read, so `uiMode` is only the fallback for a page that cannot
     * be asked (no WebView yet, or no answer).
     */
    private fun refreshBarIconAppearance() {
        val view = webView ?: run {
            applyBarIconAppearance(isOsNight())
            return
        }

        view.evaluateJavascript(PAGE_THEME_SCRIPT) { value ->
            val answer = value?.trim()?.trim('"')
            applyBarIconAppearance(
                when (answer) {
                    "dark" -> true
                    "light" -> false
                    else -> isOsNight()
                }
            )
        }
    }

    private fun applyBarIconAppearance(dark: Boolean) {
        val controller = WindowCompat.getInsetsController(window, window.decorView)
        controller.isAppearanceLightStatusBars = !dark
        controller.isAppearanceLightNavigationBars = !dark
    }

    private fun isOsNight(): Boolean =
        (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
            Configuration.UI_MODE_NIGHT_YES

    private external fun initRustlsPlatformVerifier(context: Context)

    companion object {
        init {
            System.loadLibrary("app_lib")
        }

        // The page writes a `dark` class and an inline `color-scheme` on the
        // root, so either names the theme the reader sees. A `color-scheme`
        // that offers both falls through to the class; `null` means nothing is
        // loaded yet and the caller keeps the OS mode.
        private const val PAGE_THEME_SCRIPT =
            "(function(){" +
                "var root=document.documentElement;" +
                "if(!root)return null;" +
                "var scheme=getComputedStyle(root).colorScheme||'';" +
                "if(scheme.indexOf('dark')!==-1&&scheme.indexOf('light')===-1)return 'dark';" +
                "if(scheme.indexOf('light')!==-1&&scheme.indexOf('dark')===-1)return 'light';" +
                "return root.classList.contains('dark')?'dark':'light';" +
                "})()"
    }
}
