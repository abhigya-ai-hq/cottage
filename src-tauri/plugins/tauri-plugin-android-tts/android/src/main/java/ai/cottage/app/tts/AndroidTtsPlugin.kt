package ai.cottage.app.tts

import android.app.Activity
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.speech.tts.Voice
import android.util.Log
import android.webkit.WebView
import androidx.appcompat.app.AppCompatActivity
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin
import java.util.Locale

/** Jackson has no Kotlin module, so arguments are mutable properties. */
@InvokeArg
class SpeakArgs {
    var text: String? = null
    var rate: Double? = null
}

/**
 * One Android `TextToSpeech` engine, one utterance at a time. It takes text and
 * a rate only, uses a verified on-device voice, and never waits on the main
 * thread for init: `status` and `speak` answer from `onInit` or a timeout.
 */
@TauriPlugin
class AndroidTtsPlugin(activity: Activity) : Plugin(activity) {
    private val context: Context = activity.applicationContext
    private val main = Handler(Looper.getMainLooper())
    private val lock = Any()
    private val session = TtsSession()
    private val init = TtsInitTracker()
    private var engine: TextToSpeech? = null
    private var initStatus: Int? = null
    private var configured: TextToSpeech? = null
    private var engineLanguage: String? = null
    private val pendingStatuses = mutableListOf<Invoke>()
    private var pendingStart: PendingStart? = null
    private var initTimeout: Runnable? = null

    override fun load(webView: WebView) {
        startEngine()
    }

    @Command
    fun status(invoke: Invoke) {
        when (init.current()) {
            InitState.READY -> invoke.resolveObject(statusPayload())
            InitState.IDLE, InitState.UNAVAILABLE -> {
                // Retry is allowed only when no engine init is still pending and
                // the failed attempt's backoff has elapsed.
                startEngine()
                when (init.current()) {
                    InitState.READY -> invoke.resolveObject(statusPayload())
                    InitState.INITIALIZING -> queueStatus(invoke)
                    else -> invoke.resolveObject(statusPayload())
                }
            }
            InitState.INITIALIZING -> queueStatus(invoke)
        }
    }

    @Command
    fun speak(invoke: Invoke) {
        val args = try {
            invoke.parseArgs(SpeakArgs::class.java)
        } catch (_: Throwable) {
            invoke.reject(ERROR_INVALID, ERROR_INVALID)
            return
        }
        val text = args.text?.trim()
        if (text.isNullOrEmpty() || text.length > MAX_TEXT) {
            invoke.reject(ERROR_INVALID, ERROR_INVALID)
            return
        }
        val rate = (args.rate ?: 1.0).toFloat().coerceIn(MIN_RATE, MAX_RATE)
        val id = session.begin(InvokeCall(invoke))
        if (id == null) {
            // A command can arrive just after the activity paused; it must not
            // start audio in the background.
            invoke.reject(ERROR_CANCELLED, ERROR_CANCELLED)
            return
        }
        val start = PendingStart(id, text, rate)
        when (init.current()) {
            InitState.READY -> launch(start)
            InitState.IDLE, InitState.UNAVAILABLE -> {
                pendingStart = start
                startEngine()
                when (init.current()) {
                    InitState.READY -> startPending()
                    InitState.UNAVAILABLE -> settlePending(ERROR_INIT)
                    else -> Unit
                }
            }
            InitState.INITIALIZING -> pendingStart = start
        }
    }

    /** Settles the active utterance as cancelled, never as a finished one. */
    @Command
    fun stop(invoke: Invoke) {
        stopActive()
        invoke.resolve()
    }

    override fun onResume(activity: AppCompatActivity) {
        session.resume()
        startEngine()
    }

    override fun onPause(activity: AppCompatActivity) {
        pauseActive()
    }

    override fun onStop(activity: AppCompatActivity) {
        pauseActive()
    }

    override fun onDestroy(activity: AppCompatActivity) {
        stopActive()
        init.reset()
        synchronized(lock) {
            cancelInitTimeout()
            initStatus = null
            configured = null
            engineLanguage = null
            pendingStart = null
        }
        shutdownEngine()
        completeStatuses()
    }

    private fun statusPayload(): Map<String, Any?> = synchronized(lock) {
        mapOf("available" to (init.current() == InitState.READY), "language" to engineLanguage)
    }

    /** Starts an engine once; a pending engine is never replaced. */
    private fun startEngine() {
        val generation = init.begin(System.currentTimeMillis()) ?: return
        synchronized(lock) {
            initStatus = null
            configured = null
            engineLanguage = null
        }
        shutdownEngine()
        val created = try {
            TextToSpeech(context) { status -> onInit(generation, status) }
        } catch (error: Throwable) {
            Log.w(TAG, "TextToSpeech creation failed: ${error.javaClass.simpleName}")
            if (init.complete(generation, ready = false)) {
                completeStatuses()
                settlePending(ERROR_INIT)
            }
            return
        }
        synchronized(lock) { engine = created }
        initStatus?.let { applyInit(generation, created, it) }
        scheduleInitTimeout(generation)
    }

    private fun onInit(generation: Int, status: Int) {
        if (!init.isCurrent(generation)) return
        initStatus = status
        val tts = engine ?: return
        applyInit(generation, tts, status)
    }

    private fun applyInit(generation: Int, tts: TextToSpeech, status: Int) {
        if (!init.isCurrent(generation)) return
        synchronized(lock) {
            if (configured === tts) return
            configured = tts
            cancelInitTimeout()
            val ready = status == TextToSpeech.SUCCESS && configure(tts)
            if (!init.complete(generation, ready)) return
        }
        completeStatuses()
        if (init.current() == InitState.READY) startPending() else settlePending(ERROR_INIT)
    }

    /** A cold engine must not hang the command or the renderer. */
    private fun scheduleInitTimeout(generation: Int) {
        val timeout = Runnable { failInit(generation) }
        synchronized(lock) {
            initTimeout = timeout
        }
        main.postDelayed(timeout, INIT_TIMEOUT_MILLIS)
    }

    private fun cancelInitTimeout() {
        synchronized(lock) {
            initTimeout?.let { main.removeCallbacks(it) }
            initTimeout = null
        }
    }

    private fun failInit(generation: Int) {
        when (init.expire(generation, System.currentTimeMillis())) {
            InitTimeout.RETRYING -> {
                // The first timeout answers callers but keeps the starting
                // engine eligible; a late callback may still make it ready.
                completeStatuses()
                settlePending(ERROR_INIT)
                scheduleInitTimeout(generation)
            }
            InitTimeout.TERMINAL -> {
                // The platform never called back twice. Abandon this engine,
                // start the backoff, and let a later command build a new one.
                synchronized(lock) {
                    configured = null
                    engineLanguage = null
                }
                completeStatuses()
                settlePending(ERROR_INIT)
                shutdownEngine()
            }
            InitTimeout.IGNORED -> Unit
        }
    }

    private fun queueStatus(invoke: Invoke) {
        synchronized(lock) { pendingStatuses.add(invoke) }
    }

    private fun completeStatuses() {
        val waiting = synchronized(lock) {
            val copy = pendingStatuses.toList()
            pendingStatuses.clear()
            copy
        }
        for (invoke in waiting) invoke.resolveObject(statusPayload())
    }

    private fun startPending() {
        val start = synchronized(lock) {
            val next = pendingStart
            pendingStart = null
            next
        } ?: return
        if (!session.isActive(start.id)) return
        launch(start)
    }

    private fun settlePending(error: String) {
        val start = synchronized(lock) {
            val next = pendingStart
            pendingStart = null
            next
        } ?: return
        session.complete(start.id)?.reject(error)
    }

    /**
     * Selects and sets an on-device voice in the device language. The engine's
     * default voice may need the network, so it is never accepted unverified.
     */
    private fun configure(tts: TextToSpeech): Boolean {
        val preferred = Locale.getDefault()
        val local = try {
            tts.voices.orEmpty().filter { !it.isNetworkConnectionRequired }
        } catch (error: Throwable) {
            Log.w(TAG, "TextToSpeech voice list failed: ${error.javaClass.simpleName}")
            return false
        }
        if (local.isEmpty()) {
            Log.w(TAG, "TextToSpeech reports no on-device voice")
            return false
        }
        var chosen = local.firstOrNull { sameLanguage(it.locale, preferred) }
            ?: local.firstOrNull { it.locale.language == preferred.language }
        if (chosen == null) {
            // A local voice in an unrelated language would read the reply wrong.
            Log.w(TAG, "TextToSpeech has no on-device voice for the device language")
            return false
        }
        var languageStatus = setLanguage(tts, chosen.locale)
        if (languageStatus == TextToSpeech.LANG_MISSING_DATA ||
            languageStatus == TextToSpeech.LANG_NOT_SUPPORTED
        ) {
            val fallback = tts.defaultVoice?.takeIf { voice ->
                !voice.isNetworkConnectionRequired &&
                    local.contains(voice) &&
                    voice.locale.language == preferred.language
            }
            if (fallback == null || fallback.locale == chosen.locale) {
                Log.w(TAG, "TextToSpeech has no usable device language")
                return false
            }
            chosen = fallback
            languageStatus = setLanguage(tts, chosen.locale)
        }
        if (languageStatus == TextToSpeech.LANG_MISSING_DATA ||
            languageStatus == TextToSpeech.LANG_NOT_SUPPORTED
        ) {
            Log.w(TAG, "TextToSpeech has no usable device language")
            return false
        }
        val voiceStatus = try {
            tts.setVoice(chosen)
        } catch (error: Throwable) {
            Log.w(TAG, "TextToSpeech voice selection failed: ${error.javaClass.simpleName}")
            return false
        }
        if (voiceStatus != TextToSpeech.SUCCESS) return false
        synchronized(lock) { engineLanguage = chosen.locale.toLanguageTag() }
        tts.setOnUtteranceProgressListener(progress)
        return true
    }

    private fun setLanguage(tts: TextToSpeech, locale: Locale): Int = try {
        tts.setLanguage(locale)
    } catch (error: Throwable) {
        Log.w(TAG, "TextToSpeech language failed: ${error.javaClass.simpleName}")
        TextToSpeech.ERROR
    }

    private fun sameLanguage(one: Locale, other: Locale): Boolean =
        one.language == other.language && one.country == other.country

    private fun launch(start: PendingStart) {
        main.post {
            // A stop can land before this runnable; then this utterance is dead.
            if (!session.isActive(start.id)) return@post
            val tts = synchronized(lock) { engine }
            if (tts == null) {
                settle(start.id, ERROR_INIT)
                return@post
            }
            val result = try {
                tts.setSpeechRate(start.rate)
                tts.speak(start.text, TextToSpeech.QUEUE_FLUSH, null, start.id)
            } catch (error: Throwable) {
                // Never log the utterance: it is the reply the reader is hearing.
                Log.w(TAG, "TextToSpeech speak failed: ${error.javaClass.simpleName}")
                TextToSpeech.ERROR
            }
            if (result != TextToSpeech.SUCCESS) settle(start.id, ERROR_FAILED)
        }
    }

    /** Cancels the active call without blocking a later speak. */
    private fun stopActive() {
        cancelActive(session.cancel())
    }

    /** Cancels the active call and blocks speech until the activity resumes. */
    private fun pauseActive() {
        cancelActive(session.pause())
    }

    private fun cancelActive(call: TtsCall?) {
        synchronized(lock) { pendingStart = null }
        try {
            engine?.stop()
        } catch (error: Throwable) {
            Log.w(TAG, "TextToSpeech stop failed: ${error.javaClass.simpleName}")
        }
        call?.reject(ERROR_CANCELLED)
    }

    private fun settle(id: String?, error: String?) {
        val call = session.complete(id) ?: return
        if (error == null) call.resolve() else call.reject(error)
    }

    private fun shutdownEngine() {
        val previous = synchronized(lock) {
            val current = engine
            engine = null
            current
        }
        try {
            previous?.shutdown()
        } catch (error: Throwable) {
            Log.w(TAG, "TextToSpeech shutdown failed: ${error.javaClass.simpleName}")
        }
    }

    private val progress = object : UtteranceProgressListener() {
        override fun onStart(utteranceId: String?) {}

        override fun onDone(utteranceId: String?) {
            settle(utteranceId, null)
        }

        @Deprecated("The engine reports a code through the two-argument overload.")
        override fun onError(utteranceId: String?) {
            settle(utteranceId, ERROR_FAILED)
        }

        override fun onError(utteranceId: String?, errorCode: Int) {
            settle(utteranceId, ERROR_FAILED)
        }
    }

    private class InvokeCall(private val invoke: Invoke) : TtsCall {
        override fun resolve() {
            invoke.resolve()
        }

        override fun reject(code: String) {
            invoke.reject(code, code)
        }
    }

    private data class PendingStart(val id: String, val text: String, val rate: Float)

    private companion object {
        const val TAG = "CottageTts"
        const val ERROR_INIT = "tts-init"
        const val ERROR_FAILED = "tts-error"
        const val ERROR_INVALID = "tts-invalid"
        const val ERROR_CANCELLED = "tts-cancelled"
        const val MAX_TEXT = 480
        const val MIN_RATE = 0.1f
        const val MAX_RATE = 3.0f
        const val INIT_TIMEOUT_MILLIS = 5_000L
    }
}
