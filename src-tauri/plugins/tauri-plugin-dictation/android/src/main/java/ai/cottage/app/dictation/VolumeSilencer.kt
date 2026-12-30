package ai.cottage.app.dictation

/**
 * Durable marker for a brief stream mute. [save] must persist the original
 * volumes and the pending marker before the caller writes any stream to zero.
 * [load] returns the saved volumes while a marker is still present, or null
 * when nothing is pending.
 */
internal interface VolumeMuteStore {
    fun save(volumes: IntArray): Boolean
    fun load(): IntArray?
    fun clear(): Boolean
}

internal enum class RestoreResult {
    IDLE,
    RESTORED,
    FAILED,
}

/**
 * Bookkeeping for a brief mute of audio streams. The original volumes are read
 * only on the first mute in a window and reused across nested transitions, so a
 * second mute cannot overwrite them with zeroes. A negative reading means the
 * stream could not be read and is left untouched.
 *
 * The pending marker is persisted before any stream is written to zero and is
 * cleared only after every restore write succeeds. A failed restore keeps the
 * marker so a retry or the next app start can repair the levels. During restore,
 * a stream the user raised above zero inside the window is left at the user's
 * value instead of being overwritten with the saved one. Pure Kotlin so these
 * rules can be unit tested without an Android runtime.
 */
internal class VolumeSilencer(
    private val streams: IntArray,
    private val readVolume: (Int) -> Int,
    private val writeVolume: (Int, Int) -> Boolean,
    private val store: VolumeMuteStore,
) {
    private val saved = IntArray(streams.size)
    private var muted = false

    val isMuted: Boolean get() = muted

    fun mute(): Boolean {
        if (!muted) {
            for (index in streams.indices) {
                saved[index] = readVolume(streams[index])
            }
            if (saved.none { it >= 0 }) return false
            if (!store.save(saved.copyOf())) return false
            muted = true
        }
        for (index in streams.indices) {
            if (saved[index] >= 0) writeVolume(streams[index], 0)
        }
        return true
    }

    /** Loads a crash-left pending mute into memory. Returns true when one was found. */
    fun recoverPending(): Boolean {
        if (muted) return false
        val loaded = store.load() ?: return false
        if (loaded.size != streams.size) return false
        loaded.copyInto(saved)
        muted = true
        return true
    }

    fun restore(): RestoreResult {
        if (!muted) return RestoreResult.IDLE
        var failed = false
        for (index in streams.indices) {
            val volume = saved[index]
            if (volume < 0) continue
            val current = readVolume(streams[index])
            if (current < 0) {
                failed = true
                continue
            }
            // A non-zero current value means the user changed the volume during
            // the brief window; keep their choice instead of overwriting it.
            if (current != 0) continue
            if (volume != 0 && !writeVolume(streams[index], volume)) {
                failed = true
            }
        }
        if (failed || !store.clear()) return RestoreResult.FAILED
        muted = false
        return RestoreResult.RESTORED
    }
}
