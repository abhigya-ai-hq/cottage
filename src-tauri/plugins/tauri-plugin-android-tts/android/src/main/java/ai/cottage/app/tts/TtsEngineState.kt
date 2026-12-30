package ai.cottage.app.tts

/** Engine init state, kept pure so the lifecycle has JVM tests. */
internal enum class InitState { IDLE, INITIALIZING, READY, UNAVAILABLE }

/** What a timeout means for the engine attempt that produced it. */
internal enum class InitTimeout { IGNORED, RETRYING, TERMINAL }

/**
 * Tracks one engine generation and its retry policy.
 *
 * An engine whose init is pending is never replaced: [begin] returns null until
 * its callback arrives, fails, or the caller resets. A failed engine retries no
 * sooner than [backoffMillis]. A callback for an older generation is ignored,
 * and a late callback for the current generation is still accepted after the
 * first timeout, so the engine can become ready without a restart.
 *
 * One timeout only answers callers and keeps waiting. A second consecutive
 * timeout is terminal: the attempt is abandoned, its backoff starts, and a
 * later [begin] may replace the hung engine.
 */
internal class TtsInitTracker(
    private val backoffMillis: Long = DEFAULT_BACKOFF_MILLIS
) {
    private var generation = 0
    private var state = InitState.IDLE
    private var awaiting = false
    private var attemptedAt = Long.MIN_VALUE
    private var timeouts = 0

    @Synchronized
    fun begin(now: Long): Int? {
        if (state == InitState.READY || awaiting) return null
        if (state == InitState.UNAVAILABLE && now - attemptedAt < backoffMillis) return null
        generation += 1
        state = InitState.INITIALIZING
        awaiting = true
        attemptedAt = now
        timeouts = 0
        return generation
    }

    @Synchronized
    fun isCurrent(candidate: Int): Boolean = candidate == generation

    /** Accepts only the current generation; a late callback may still win. */
    @Synchronized
    fun complete(candidate: Int, ready: Boolean): Boolean {
        if (candidate != generation) return false
        awaiting = false
        timeouts = 0
        state = if (ready) InitState.READY else InitState.UNAVAILABLE
        return true
    }

    /**
     * The first timeout answers callers but keeps the callback eligible. The
     * second consecutive one abandons the attempt and starts the backoff.
     */
    @Synchronized
    fun expire(candidate: Int, now: Long): InitTimeout {
        if (candidate != generation || !awaiting) return InitTimeout.IGNORED
        timeouts += 1
        state = InitState.UNAVAILABLE
        if (timeouts < MAX_TIMEOUTS) return InitTimeout.RETRYING
        awaiting = false
        attemptedAt = now
        return InitTimeout.TERMINAL
    }

    @Synchronized
    fun current(): InitState = state

    /** Invalidates the old engine's callback before the plugin tears it down. */
    @Synchronized
    fun reset() {
        generation += 1
        awaiting = false
        timeouts = 0
        state = InitState.IDLE
    }

    internal companion object {
        const val DEFAULT_BACKOFF_MILLIS = 30_000L
        const val MAX_TIMEOUTS = 2
    }
}

/** The utterance slot plus the foreground gate, with no Android dependency. */
internal class TtsSession {
    private val queue = TtsQueue()
    @Volatile
    private var paused = false

    /** Null while the app is paused; the caller rejects the command. */
    fun begin(call: TtsCall): String? = synchronized(this) {
        if (paused) null else queue.begin(call)
    }

    fun isActive(id: String): Boolean = queue.isActive(id)

    fun complete(id: String?): TtsCall? = queue.complete(id)

    fun resume() {
        paused = false
    }

    /** Cancels the active utterance without leaving the foreground. */
    fun cancel(): TtsCall? = synchronized(this) {
        queue.clear()
    }

    /** Leaves the foreground; returns the call to settle as cancelled. */
    fun pause(): TtsCall? = synchronized(this) {
        paused = true
        queue.clear()
    }
}
