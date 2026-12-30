package ai.cottage.app.dictation

/**
 * The dictation plugin's bridge into the shell's speech state.
 *
 * `reportAvailable` tells the Rust speech availability check whether this
 * device has both Android 13+ injected audio and a platform echo canceller; a
 * reply is only advertised interruptible when that report is true. `interrupt`
 * is called by the verified talk-over capture when sustained speech should cut
 * the reply. No audio crosses here.
 */
internal object BargeBridge {
    @JvmStatic
    external fun reportAvailable(available: Boolean)

    @JvmStatic
    external fun interrupt(): Boolean
}
