package ai.cottage.app.tts

/**
 * The single utterance slot. A new call supersedes the old one, a stop clears
 * it, and a completion for an id that is no longer active is ignored.
 *
 * Pure Kotlin so the state machine has JVM tests; the plugin supplies calls
 * backed by Tauri invokes.
 */
internal interface TtsCall {
    fun resolve()
    fun reject(code: String)
}

internal class TtsQueue {
    private val lock = Any()
    private var pending: TtsCall? = null
    private var activeId: String? = null
    private var nextId = 0L

    /** Takes the slot for [call], cancelling whatever was active before it. */
    fun begin(call: TtsCall): String = synchronized(lock) {
        pending?.reject(ERROR_CANCELLED)
        nextId += 1
        val id = nextId.toString()
        pending = call
        activeId = id
        id
    }

    /** False once a stop cleared the slot, so a queued start must not speak. */
    fun isActive(id: String): Boolean = synchronized(lock) { activeId == id }

    /** A stop takes the pending call; the caller rejects it as cancelled. */
    fun clear(): TtsCall? = synchronized(lock) {
        val call = pending
        pending = null
        activeId = null
        call
    }

    /** Settles only the active utterance; an older completion returns null. */
    fun complete(id: String?): TtsCall? = synchronized(lock) {
        if (activeId == null || activeId != id) return@synchronized null
        val call = pending
        pending = null
        activeId = null
        call
    }

    private companion object {
        const val ERROR_CANCELLED = "tts-cancelled"
    }
}
