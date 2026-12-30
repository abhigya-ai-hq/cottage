package ai.cottage.app.dictation

/**
 * Whether this device can run the echo-cancelled talk-over capture at all.
 *
 * The capture injects PCM into the OS recogniser through `EXTRA_AUDIO_SOURCE`
 * (Android 13+) and relies on the platform [android.media.audiofx.AcousticEchoCanceler].
 * Both are required: running the gate on an un-cancelled microphone would let
 * the reply's own speaker output cut the reply.
 */
internal object TalkOverPolicy {
    const val MIN_SDK = 33

    /** Null when talk-over may be offered, or the failure code to report. */
    fun refusal(sdkInt: Int, aecAvailable: Boolean): String? = when {
        sdkInt < MIN_SDK -> "unsupported"
        !aecAvailable -> "aec-unavailable"
        else -> null
    }

    fun supported(sdkInt: Int, aecAvailable: Boolean): Boolean =
        refusal(sdkInt, aecAvailable) == null
}
