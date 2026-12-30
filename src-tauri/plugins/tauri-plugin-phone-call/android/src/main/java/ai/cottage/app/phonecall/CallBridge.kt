package ai.cottage.app.phonecall

/**
 * The recording thread's way into Rust.
 *
 * The service owns `AudioRecord`; the decoder lives in the application crate.
 * Every frame crosses here as 16 kHz mono PCM16 and nothing else does: no file,
 * no socket, no copy kept on the Kotlin side. The native methods are implemented
 * by the application library (`src-tauri/src/phone_call.rs`), which is loaded
 * before this class can be reached because the app starts from it.
 *
 * Calls arrive on the service's recorder thread and on the main thread for the
 * notification actions, so the Rust side takes no lock a decoder could hold.
 */
object CallBridge {
    /** One block of mono PCM16 frames, at 16 kHz. */
    @JvmStatic
    external fun pushSamples(samples: ShortArray, length: Int)

    /** The notification's Mute/Unmute action, after the recorder was paused. */
    @JvmStatic
    external fun onMuted(muted: Boolean)

    /** The notification's Hang up action, after the recorder was stopped. */
    @JvmStatic
    external fun onHangUp()

    /** The recorder could not start, or stopped delivering frames. */
    @JvmStatic
    external fun onCaptureError(code: String)
}
