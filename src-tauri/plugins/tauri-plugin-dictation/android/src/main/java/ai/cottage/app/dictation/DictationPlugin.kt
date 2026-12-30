package ai.cottage.app.dictation

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioFormat
import android.media.audiofx.AcousticEchoCanceler
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.webkit.WebView
import app.tauri.annotation.Command
import app.tauri.annotation.Permission
import app.tauri.annotation.PermissionCallback
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.util.Locale

private const val ALIAS_MICROPHONE = "microphone"
private const val CALLBACK_START_MICROPHONE = "afterStartMicrophonePermission"
private const val CALLBACK_STREAM_START_MICROPHONE = "afterStreamStartMicrophonePermission"

/**
 * On-device dictation through the OS recogniser.
 *
 * Only `createOnDeviceSpeechRecognizer` is ever constructed. The network
 * recogniser is a different object with different privacy properties, so there
 * is no fallback to it: a device without the on-device model is told it cannot
 * dictate and nothing is uploaded.
 *
 * See `docs/voice-input.md` for the contract this implements.
 */
@TauriPlugin(
    permissions = [
        Permission(alias = ALIAS_MICROPHONE, strings = [Manifest.permission.RECORD_AUDIO]),
    ],
)
class DictationPlugin(private val activity: Activity) : Plugin(activity) {
    private companion object {
        const val MAX_MILLIS = 60_000L
        const val STOP_WAIT_MILLIS = 2_500L
        const val STREAM_EVENT = "dictation://transcript"
        const val STREAM_EMIT_MILLIS = 150L
        const val LEVEL_EVENT = "dictation://level"
        const val STREAM_LEVEL_MILLIS = 16L
    }

    private val handler = Handler(Looper.getMainLooper())
    private val toneSilencer = DictationToneSilencer(activity, handler)
    private var recognizer: SpeechRecognizer? = null
    private var text = ""
    private var cappedFlag = false
    private var settled = true
    private var waiter: Invoke? = null
    private var lastResult: JSObject? = null
    private var lastError: Pair<String, String>? = null
    private var cap: Runnable? = null
    private var stopTimeout: Runnable? = null

    /**
     * Retires a start that is waiting on the microphone prompt or the UI hop.
     * A cancel bumps it so the waiting command resolves without opening a
     * microphone nobody owns.
     */
    @Volatile
    private var openGeneration = 0L
    /** The run waiting on the permission prompt, or 0 when none is. */
    @Volatile
    private var pendingStartRun = 0L
    @Volatile
    private var pendingStreamRun = 0L

    private var streamRecognizer: SpeechRecognizer? = null
    /** Claimed on the invoke thread, cleared on the main thread; written from both. */
    @Volatile
    private var streamOpen = false
    /**
     * Whether this streaming session is listening over a reply. Talk-over
     * sessions capture through the echo canceller and inject gated PCM into the
     * recogniser; they also leave the music stream alone so the reply's first
     * words are not muted.
     */
    @Volatile
    private var streamTalkOver = false
    @Volatile
    private var streamSerial = 0L
    private var talkOver: TalkOverCapture? = null
    private var streamText = ""
    private var streamWaiter: Invoke? = null
    private var streamLast: String? = null
    private var streamLastError: Pair<String, String>? = null
    private var streamCap: Runnable? = null
    private var streamStopTimeout: Runnable? = null
    private var streamPending: Runnable? = null
    private var streamPendingText: String? = null
    private var streamLastEmit = 0L
    private var streamLastLevel = 0L

    override fun load(webView: WebView) {
        reportTalkOverAvailability()
    }

    private fun reportTalkOverAvailability() {
        val available = TalkOverPolicy.supported(
            Build.VERSION.SDK_INT,
            AcousticEchoCanceler.isAvailable(),
        )
        runCatching { BargeBridge.reportAvailable(available) }
    }

    /** Privacy: the talk-over microphone never outlives the visible activity. */
    private fun stopActiveTalkOver() {
        if (!streamOpen || !streamTalkOver) return
        streamOpen = false
        clearStreamTimers()
        val created = streamRecognizer
        val capture = talkOver
        streamRecognizer = null
        talkOver = null
        streamTalkOver = false
        runCatching { created?.destroy() }
        capture?.stop()
        streamWaiter?.let {
            streamWaiter = null
            it.resolveObject("")
        }
    }

    @Suppress("OVERRIDE_DEPRECATION")
    override fun onStop() {
        stopActiveTalkOver()
        toneSilencer.restoreNow()
    }

    @Suppress("OVERRIDE_DEPRECATION")
    override fun onDestroy() {
        stopActiveTalkOver()
        toneSilencer.restoreNow()
    }

    @SuppressLint("NewApi")
    @Command
    fun status(invoke: Invoke) {
        val payload = JSObject()
        when {
            Build.VERSION.SDK_INT < Build.VERSION_CODES.S -> {
                payload.put("available", false)
                payload.put("code", "unsupported")
            }
            !SpeechRecognizer.isOnDeviceRecognitionAvailable(activity) -> {
                payload.put("available", false)
                payload.put("code", "on-device-unavailable")
            }
            else -> {
                payload.put("available", true)
                payload.put("code", null)
            }
        }
        invoke.resolve(payload)
    }

    @SuppressLint("NewApi")
    @Command
    fun start(invoke: Invoke) {
        if (pendingStartRun != 0L || pendingStreamRun != 0L) {
            invoke.reject("A dictation is already running.", "decode-failed")
            return
        }
        if (!settled || streamOpen) {
            invoke.reject("A dictation is already running.", "decode-failed")
            return
        }
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
            invoke.reject("This device has no on-device dictation.", "unsupported")
            return
        }
        if (!SpeechRecognizer.isOnDeviceRecognitionAvailable(activity)) {
            invoke.reject("This device can't dictate offline.", "on-device-unavailable")
            return
        }
        val run = ++openGeneration
        if (!hasMicrophone()) {
            pendingStartRun = run
            requestPermissionForAlias(ALIAS_MICROPHONE, invoke, CALLBACK_START_MICROPHONE)
            return
        }
        beginOneShot(invoke, run)
    }

    @PermissionCallback
    fun afterStartMicrophonePermission(invoke: Invoke) {
        val run = pendingStartRun
        pendingStartRun = 0L
        if (run == 0L || run != openGeneration) {
            invoke.resolve()
            return
        }
        if (!hasMicrophone()) {
            invoke.reject("Microphone access is not allowed for Cottage.", "permission-denied")
            return
        }
        beginOneShot(invoke, run)
    }

    private fun beginOneShot(invoke: Invoke, run: Long) {
        activity.runOnUiThread {
            if (run != openGeneration) {
                invoke.resolve()
                return@runOnUiThread
            }
            try {
                begin()
                invoke.resolve()
            } catch (_: Exception) {
                teardown()
                invoke.reject("The microphone could not start.", "no-input-device")
            }
        }
    }

    @Command
    fun stop(invoke: Invoke) {
        if (settled) {
            // A capped or failed session ends on its own; hand back what it kept
            // so the words are not lost when the user presses stop afterwards.
            val result = lastResult
            val error = lastError
            lastResult = null
            lastError = null
            when {
                error != null -> invoke.reject(error.second, error.first)
                result != null -> invoke.resolve(result)
                else -> invoke.resolve(emptyPayload())
            }
            return
        }

        waiter = invoke
        stopTimeout = Runnable { finish(cappedFlag) }.also {
            handler.postDelayed(it, STOP_WAIT_MILLIS)
        }
        activity.runOnUiThread {
            recognizer?.let {
                toneSilencer.mute()
                it.stopListening()
            }
        }
    }

    @Command
    fun cancel(invoke: Invoke) {
        openGeneration += 1
        waiter = null
        lastResult = null
        lastError = null
        settled = true
        clearTimers()
        teardown()
        invoke.resolve()
    }

    // The streaming session. The OS recogniser owns capture and decides when
    // speech ended; this plugin only carries its revisions to the event.

    @SuppressLint("NewApi")
    @Command
    fun streamStart(invoke: Invoke) {
        if (pendingStartRun != 0L || pendingStreamRun != 0L) {
            invoke.reject("A dictation is already running.", "decode-failed")
            return
        }
        if (streamOpen || !settled) {
            invoke.reject("A dictation is already running.", "decode-failed")
            return
        }
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
            invoke.reject("This device has no on-device dictation.", "unsupported")
            return
        }
        if (!SpeechRecognizer.isOnDeviceRecognitionAvailable(activity)) {
            invoke.reject("This device can't dictate offline.", "on-device-unavailable")
            return
        }
        val run = ++openGeneration
        if (!hasMicrophone()) {
            pendingStreamRun = run
            requestPermissionForAlias(ALIAS_MICROPHONE, invoke, CALLBACK_STREAM_START_MICROPHONE)
            return
        }
        beginStreamStart(invoke, run)
    }

    @PermissionCallback
    fun afterStreamStartMicrophonePermission(invoke: Invoke) {
        val run = pendingStreamRun
        pendingStreamRun = 0L
        if (run == 0L || run != openGeneration) {
            invoke.resolve()
            return
        }
        if (!hasMicrophone()) {
            invoke.reject("Microphone access is not allowed for Cottage.", "permission-denied")
            return
        }
        beginStreamStart(invoke, run)
    }

    @SuppressLint("NewApi")
    private fun beginStreamStart(invoke: Invoke, run: Long) {
        val requestTalkOver = runCatching {
            invoke.getArgs().optBoolean("talkOver", false)
        }.getOrDefault(false)
        if (requestTalkOver) {
            when (TalkOverPolicy.refusal(Build.VERSION.SDK_INT, AcousticEchoCanceler.isAvailable())) {
                "unsupported" -> {
                    invoke.reject("The echo-cancelled talk-over capture needs Android 13 or newer.", "unsupported")
                    return
                }
                "aec-unavailable" -> {
                    invoke.reject("This device has no platform echo canceller for talk-over.", "aec-unavailable")
                    return
                }
            }
        }
        if (run != openGeneration) {
            invoke.resolve()
            return
        }

        // Claim the slot before the hop to the UI thread: the check above runs on
        // the caller's thread, so a second invoke in the same tick would pass it
        // and open a second recogniser.
        streamOpen = true
        streamTalkOver = requestTalkOver
        streamSerial += 1
        activity.runOnUiThread {
            if (run != openGeneration) {
                closeStream()
                invoke.resolve()
                return@runOnUiThread
            }
            try {
                beginStream()
                invoke.resolve()
            } catch (error: TalkOverUnavailableException) {
                closeStream()
                invoke.reject(error.message ?: "The talk-over capture could not start.", error.code)
            } catch (_: Exception) {
                closeStream()
                invoke.reject("The microphone could not start.", "no-input-device")
            }
        }
    }

    @Command
    fun streamStop(invoke: Invoke) {
        if (!streamOpen) {
            // A session that ended on its own — the cap, the OS final result —
            // keeps its text here, because the client stops after its `final`.
            val error = streamLastError
            val text = streamLast
            streamLastError = null
            streamLast = null
            when {
                error != null -> invoke.reject(error.second, error.first)
                // A settled transcript is a bare JSON string: the Rust command
                // returns `String`, and `resolveObject` is the only call on the
                // Android Invoke that writes one.
                text != null -> invoke.resolveObject(text)
                else -> invoke.resolveObject("")
            }
            return
        }
        if (streamWaiter != null) {
            // Two stops would overwrite the first waiter and leave its JS
            // promise unsettled.
            invoke.reject("A dictation is already stopping.", "decode-failed")
            return
        }

        streamWaiter = invoke
        streamStopTimeout = Runnable { finishStream() }.also {
            handler.postDelayed(it, STOP_WAIT_MILLIS)
        }
        activity.runOnUiThread {
            streamRecognizer?.let {
                if (!streamTalkOver) toneSilencer.hold()
                it.stopListening()
            }
        }
    }

    @Command
    fun streamCancel(invoke: Invoke) {
        openGeneration += 1
        val pending = streamWaiter
        streamWaiter = null
        streamLast = null
        streamLastError = null
        closeStream()
        // The stop that was waiting gets an empty transcript rather than a
        // promise that never settles.
        pending?.resolveObject("")
        invoke.resolve()
    }

    @SuppressLint("NewApi")
    private fun begin() {
        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
            putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            putExtra(RecognizerIntent.EXTRA_LANGUAGE, Locale.getDefault().toLanguageTag())
            putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
            putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
            putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
        }

        val created = SpeechRecognizer.createOnDeviceSpeechRecognizer(activity)
        recognizer = created
        text = ""
        cappedFlag = false
        settled = false
        created.setRecognitionListener(listener)
        toneSilencer.mute()
        created.startListening(intent)

        cap = Runnable { finish(capped = true) }.also { handler.postDelayed(it, MAX_MILLIS) }
    }

    private val listener = object : RecognitionListener {
        override fun onPartialResults(partialResults: Bundle?) {
            collect(partialResults)
        }

        override fun onResults(results: Bundle?) {
            collect(results)
            finish(cappedFlag)
        }

        override fun onError(error: Int) {
            if (settled) return
            // Some devices report a client error after the final text; keep the
            // words rather than turning a finished dictation into a failure.
            if (text.isNotBlank()) {
                finish(cappedFlag)
                return
            }
            fail(codeFor(error))
        }

        override fun onReadyForSpeech(params: Bundle?) {}
        override fun onBeginningOfSpeech() {}
        override fun onRmsChanged(rmsdB: Float) {}
        override fun onBufferReceived(buffer: ByteArray?) {}
        override fun onEndOfSpeech() {}
        override fun onEvent(eventType: Int, params: Bundle?) {}
    }

    private fun collect(bundle: Bundle?) {
        // Android hands back the whole utterance so far, not a delta.
        val matches = bundle?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION) ?: return
        val candidate = matches.firstOrNull()?.trim().orEmpty()
        if (candidate.isNotEmpty()) text = candidate
    }

    private fun finish(capped: Boolean) {
        if (settled) return
        settled = true
        cappedFlag = capped
        clearTimers()

        val payload = JSObject()
        payload.put("text", text.trim())
        payload.put("capped", capped)
        teardown()

        val pending = waiter
        waiter = null
        if (pending != null) pending.resolve(payload) else lastResult = payload
    }

    private fun fail(code: String) {
        if (settled) return
        settled = true
        clearTimers()
        teardown()

        val message = messageFor(code)
        val pending = waiter
        waiter = null
        if (pending != null) pending.reject(message, code) else lastError = code to message
    }

    private fun clearTimers() {
        cap?.let { handler.removeCallbacks(it) }
        stopTimeout?.let { handler.removeCallbacks(it) }
        cap = null
        stopTimeout = null
    }

    private fun teardown() {
        val created = recognizer ?: return
        recognizer = null
        activity.runOnUiThread {
            toneSilencer.mute()
            runCatching { created.destroy() }
        }
    }

    private fun hasMicrophone(): Boolean =
        activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO) ==
            PackageManager.PERMISSION_GRANTED

    private fun emptyPayload(): JSObject = JSObject().apply {
        put("text", "")
        put("capped", false)
    }

    @SuppressLint("NewApi")
    private fun beginStream() {
        // A cancel can clear the claim before the UI thread runs this post.
        if (!streamOpen) return
        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
            putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            putExtra(RecognizerIntent.EXTRA_LANGUAGE, Locale.getDefault().toLanguageTag())
            putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
            putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
            putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
        }

        val created = SpeechRecognizer.createOnDeviceSpeechRecognizer(activity)
        if (!streamOpen) {
            // Cancelled between the claim and this hop: the session has no owner.
            activity.runOnUiThread { runCatching { created.destroy() } }
            return
        }
        streamRecognizer = created
        streamText = ""
        streamLast = null
        streamLastError = null
        streamPendingText = null
        streamLastEmit = 0L
        streamLastLevel = 0L
        if (streamTalkOver) {
            val serial = streamSerial
            val capture = TalkOverCapture { code ->
                handler.post {
                    if (streamOpen && streamTalkOver && streamSerial == serial) failStream(code)
                }
            }
            val input = capture.open()
            talkOver = capture
            intent.putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE, input)
            intent.putExtra("android.speech.extra.AUDIO_SOURCE_CHANNEL_COUNT", 1)
            intent.putExtra(
                "android.speech.extra.AUDIO_SOURCE_ENCODING",
                AudioFormat.ENCODING_PCM_16BIT
            )
            intent.putExtra(
                "android.speech.extra.AUDIO_SOURCE_SAMPLING_RATE",
                TalkOverCapture.SAMPLE_RATE
            )
        }
        created.setRecognitionListener(streamListener)
        // A talk-over session starts while the reply's first words play. Muting
        // STREAM_MUSIC here would silence them, so tone silencing stays with
        // ordinary one-shot and composer sessions. An ordinary stream holds the
        // mute for the whole session: the OS recogniser can end itself on a
        // silent timeout and play its stop tone before the callback arrives,
        // which a transition-window mute cannot cover.
        if (!streamTalkOver) toneSilencer.hold()
        created.startListening(intent)
        talkOver?.start()
        // The session is listening before the recogniser has heard anything.
        triggerStream("", "", "listening")
        streamCap = Runnable { finishStream() }.also { handler.postDelayed(it, MAX_MILLIS) }
    }

    private val streamListener = object : RecognitionListener {
        override fun onPartialResults(partialResults: Bundle?) {
            collectStream(partialResults)
            emitStreamPartial()
        }

        override fun onResults(results: Bundle?) {
            collectStream(results)
            finishStream()
        }

        override fun onError(error: Int) {
            if (!streamOpen) return
            // Some devices report a client error after the final text; keep the
            // words rather than turning a finished dictation into a failure.
            if (streamText.isNotBlank()) {
                finishStream()
                return
            }
            failStream(codeFor(error))
        }

        override fun onReadyForSpeech(params: Bundle?) {}
        override fun onBeginningOfSpeech() {}
        override fun onRmsChanged(rmsdB: Float) {
            if (!streamOpen) return
            val now = SystemClock.uptimeMillis()
            if (now - streamLastLevel < STREAM_LEVEL_MILLIS) return
            streamLastLevel = now
            // The recogniser reports -2..10 dB for speech; below that is room
            // noise and above it is clipping.
            triggerLevel(((rmsdB + 2f) / 12f).coerceIn(0f, 1f))
        }
        override fun onBufferReceived(buffer: ByteArray?) {}
        override fun onEndOfSpeech() {
            if (!streamOpen) return
            // The recogniser has stopped hearing speech even before it delivers a
            // final result; release the wave now instead of holding the last peak.
            streamLastLevel = SystemClock.uptimeMillis()
            triggerLevel(0f)
        }
        override fun onEvent(eventType: Int, params: Bundle?) {}
    }

    private fun collectStream(bundle: Bundle?) {
        // Android hands back the whole utterance so far, not a delta.
        val matches = bundle?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION) ?: return
        val candidate = matches.firstOrNull()?.trim().orEmpty()
        if (candidate.isNotEmpty()) streamText = candidate
    }

    /** Emits the newest revision, at most once per interval, keeping the last. */
    private fun emitStreamPartial() {
        if (!streamOpen) return
        val text = streamText.trim()
        if (text.isEmpty()) return
        val wait = STREAM_EMIT_MILLIS - (SystemClock.uptimeMillis() - streamLastEmit)
        if (wait <= 0) {
            streamPending?.let { handler.removeCallbacks(it) }
            streamPending = null
            streamPendingText = null
            sendStreamPartial(text)
            return
        }
        // Replacing the pending text is the point: the newest revision is the
        // only one worth painting, and the timer already covers the wait.
        streamPendingText = text
        if (streamPending != null) return
        streamPending = Runnable { flushStreamPartial() }.also { handler.postDelayed(it, wait) }
    }

    private fun flushStreamPartial() {
        streamPending = null
        if (!streamOpen) return
        val text = streamPendingText ?: return
        streamPendingText = null
        sendStreamPartial(text)
    }

    private fun sendStreamPartial(text: String) {
        if (!streamOpen) return
        streamLastEmit = SystemClock.uptimeMillis()
        val (committed, tentative) = splitTail(text)
        triggerStream(committed, tentative, "transcribing")
    }

    private fun finishStream() {
        if (!streamOpen) return
        streamOpen = false
        clearStreamTimers()
        val text = streamText.trim()
        teardownStream()
        // The terminal phase carries the settled text and an empty tentative;
        // a session that heard nothing carries empty strings, which the client
        // reads as no speech.
        triggerStream(text, "", "final")
        val pending = streamWaiter
        streamWaiter = null
        if (pending != null) {
            streamLast = null
            pending.resolveObject(text)
        } else {
            // Ended on its own: the stop that follows its final collects this.
            streamLast = text
        }
    }

    private fun failStream(code: String) {
        if (!streamOpen) return
        streamOpen = false
        clearStreamTimers()
        teardownStream()
        streamLast = null
        val message = messageFor(code)
        // The terminal phase still fires so the client settles the session; the
        // stop that follows reports why it ended.
        triggerStream("", "", "final")
        val pending = streamWaiter
        streamWaiter = null
        if (pending != null) pending.reject(message, code) else streamLastError = code to message
    }

    private fun closeStream() {
        if (!streamOpen) return
        streamOpen = false
        clearStreamTimers()
        teardownStream()
    }

    private fun clearStreamTimers() {
        streamCap?.let { handler.removeCallbacks(it) }
        streamStopTimeout?.let { handler.removeCallbacks(it) }
        streamPending?.let { handler.removeCallbacks(it) }
        streamCap = null
        streamStopTimeout = null
        streamPending = null
        streamPendingText = null
    }

    private fun teardownStream() {
        val created = streamRecognizer
        val capture = talkOver
        val talkOverSession = streamTalkOver
        streamRecognizer = null
        talkOver = null
        streamTalkOver = false
        if (created == null && capture == null) return
        activity.runOnUiThread {
            if (!talkOverSession) toneSilencer.mute()
            capture?.stopAsync()
            created?.let { runCatching { it.destroy() } }
        }
    }

    private fun triggerStream(committed: String, tentative: String, phase: String) {
        val payload = JSObject()
        payload.put("committed", committed)
        payload.put("tentative", tentative)
        payload.put("phase", phase)
        trigger(STREAM_EVENT, payload)
    }

    private fun triggerLevel(level: Float) {
        val payload = JSObject()
        payload.put("level", level.toDouble())
        trigger(LEVEL_EVENT, payload)
    }

    /**
     * The OS recogniser revises the whole utterance instead of reporting which
     * words it settled, so the last word is the only one it may still change.
     * That is the shape the desktop session sends: stable text, then the part
     * that can move.
     */
    private fun splitTail(text: String): Pair<String, String> {
        val words = text.split(Regex("\\s+")).filter { it.isNotEmpty() }
        if (words.isEmpty()) return "" to ""
        return words.dropLast(1).joinToString(" ") to words.last()
    }

    private fun codeFor(error: Int): String = when (error) {
        // ERROR_INSUFFICIENT_PERMISSIONS
        9 -> "permission-denied"
        // ERROR_SPEECH_TIMEOUT, ERROR_NO_MATCH
        6, 7 -> "no-speech"
        // ERROR_LANGUAGE_NOT_SUPPORTED, ERROR_LANGUAGE_UNAVAILABLE
        12, 13 -> "on-device-unavailable"
        // ERROR_AUDIO
        3 -> "no-input-device"
        else -> "decode-failed"
    }

    private fun messageFor(code: String): String = when (code) {
        "permission-denied" -> "Microphone access is not allowed for Cottage."
        "no-input-device" -> "No microphone was found."
        "on-device-unavailable" -> "This device can't dictate offline."
        "aec-unavailable" -> "This device can't cancel echo for voice mode."
        "no-speech" -> "Cottage didn't hear anything."
        else -> "Cottage couldn't turn that into text."
    }
}
