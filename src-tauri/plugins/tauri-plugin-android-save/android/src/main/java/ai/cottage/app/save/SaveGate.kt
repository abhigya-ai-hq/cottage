package ai.cottage.app.save

/**
 * Tracks the single save that owns the document picker. Rust cancels a request
 * by id on timeout; [claim] then refuses the late result. [reset] and the stale
 * window in [begin] cover a lost callback.
 */
internal class SaveGate(
    private val now: () -> Long = System::nanoTime,
    private val staleAfterNanos: Long = STALE_AFTER_NANOS
) {
    private var requestId: Long = 0
    private var active = false
    private var startedAt = 0L

    /** Claims the picker for [request]. A second concurrent save is refused. */
    @Synchronized
    fun begin(request: Long): Boolean {
        if (active && now() - startedAt >= staleAfterNanos) resetLocked()
        if (active) return false
        requestId = request
        active = true
        startedAt = now()
        return true
    }

    /**
     * Marks [request] as timed out. Returns true only when it was the pending
     * pick; a callback for it is refused from then on.
     */
    @Synchronized
    fun cancel(request: Long): Boolean {
        if (!active || requestId != request) return false
        resetLocked()
        return true
    }

    /** True only for the live request; cancelled or stale callbacks are refused. */
    @Synchronized
    fun claim(request: Long): Boolean = active && requestId == request

    /** The picker, or its write, finished. Another save may start. */
    @Synchronized
    fun finish(request: Long) {
        if (requestId == request) resetLocked()
    }

    /** The activity was torn down; no callback can be trusted to arrive. */
    @Synchronized
    fun reset() {
        resetLocked()
    }

    private fun resetLocked() {
        requestId = 0
        active = false
        startedAt = 0
    }

    internal companion object {
        /** Longer than the Rust timeout, so a lost callback cannot pin the pick. */
        const val STALE_AFTER_NANOS = 10L * 60L * 1_000_000_000L
    }
}
