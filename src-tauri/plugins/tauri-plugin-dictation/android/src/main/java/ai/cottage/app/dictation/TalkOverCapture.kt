package ai.cottage.app.dictation

import android.annotation.SuppressLint
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import java.io.FileOutputStream

/** Refusal from the talk-over capture; [code] is the contract the client reads. */
internal class TalkOverUnavailableException(val code: String, message: String) : Exception(message)

/**
 * The microphone for a reply the reader may talk over.
 *
 * The capture requires the platform [AcousticEchoCanceler]; without a verified
 * enabled canceller it refuses instead of running a gate on an un-cancelled
 * microphone. It feeds only gated speech to the on-device recogniser through an
 * injected audio source, while the pre-roll kept to preserve the first syllable
 * is AEC-cleaned capture audio from before the gate opened.
 *
 * One capture owns one `AudioRecord`, the canceller, the pipe and the feed
 * thread. Every open failure releases everything it acquired. [stop] wakes the
 * worker and lets it release the native objects itself if it is still running
 * when the join times out, so no resource is released under a live read/write.
 */
internal class TalkOverCapture(private val onLost: (String) -> Unit) {
    companion object {
        const val SAMPLE_RATE = 16_000
        const val BLOCK_FRAMES = SAMPLE_RATE / 50
    }

    private val releaseLock = Any()
    private var released = false
    private var recorder: AudioRecord? = null
    private var canceller: AcousticEchoCanceler? = null
    private var readEnd: ParcelFileDescriptor? = null
    private var writeEnd: ParcelFileDescriptor? = null
    private var output: FileOutputStream? = null
    private var worker: Thread? = null
    @Volatile private var alive = false

    /** Opens the recorder and pipe and returns the read end for the intent. */
    @SuppressLint("MissingPermission")
    fun open(): ParcelFileDescriptor {
        if (!AcousticEchoCanceler.isAvailable()) {
            throw TalkOverUnavailableException(
                "aec-unavailable",
                "This device has no platform echo canceller for talk-over.",
            )
        }
        val minimum = AudioRecord.getMinBufferSize(
            SAMPLE_RATE,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT,
        )
        if (minimum <= 0) {
            throw TalkOverUnavailableException("no-input-device", "The microphone is unavailable.")
        }
        val buffer = maxOf(minimum, BLOCK_FRAMES * 2 * 16)
        var created: AudioRecord? = null
        var effect: AcousticEchoCanceler? = null
        var pipe: Array<ParcelFileDescriptor>? = null
        var stream: FileOutputStream? = null
        try {
            created = createRecorder(buffer)
                ?: throw TalkOverUnavailableException("no-input-device", "The microphone could not open.")
            val echoCanceller = AcousticEchoCanceler.create(created.audioSessionId)
                ?: throw TalkOverUnavailableException(
                    "aec-unavailable",
                    "The platform echo canceller could not be created.",
                )
            effect = echoCanceller
            try {
                echoCanceller.enabled = true
            } catch (_: Exception) {
                throw TalkOverUnavailableException(
                    "aec-unavailable",
                    "The platform echo canceller could not be enabled.",
                )
            }
            if (!echoCanceller.enabled) {
                throw TalkOverUnavailableException(
                    "aec-unavailable",
                    "The platform echo canceller did not enable.",
                )
            }
            val descriptors = try {
                ParcelFileDescriptor.createPipe()
            } catch (_: Exception) {
                throw TalkOverUnavailableException("no-input-device", "The talk-over pipe could not open.")
            }
            pipe = descriptors
            try {
                created.startRecording()
            } catch (_: Exception) {
                throw TalkOverUnavailableException("no-input-device", "The microphone could not record.")
            }
            if (created.recordingState != AudioRecord.RECORDSTATE_RECORDING) {
                throw TalkOverUnavailableException("no-input-device", "The microphone did not record.")
            }
            stream = try {
                FileOutputStream(descriptors[1].fileDescriptor)
            } catch (_: Exception) {
                throw TalkOverUnavailableException("no-input-device", "The talk-over pipe stream failed.")
            }
            recorder = created
            canceller = effect
            readEnd = descriptors[0]
            writeEnd = descriptors[1]
            output = stream
            return descriptors[0]
        } catch (error: Throwable) {
            runCatching { stream?.close() }
            runCatching { pipe?.get(0)?.close() }
            runCatching { pipe?.get(1)?.close() }
            cancellerRelease(effect)
            created?.let {
                runCatching { it.stop() }
                runCatching { it.release() }
            }
            if (error is TalkOverUnavailableException) throw error
            throw TalkOverUnavailableException("no-input-device", "The talk-over capture could not open.")
        }
    }

    fun start() {
        val active = recorder ?: return
        if (alive) return
        alive = true
        worker = Thread({ feed(active) }, "cottage-talk-over").also { it.start() }
    }

    private fun feed(recorder: AudioRecord) {
        try {
            val gate = TalkOverGate()
            val block = ShortArray(BLOCK_FRAMES)
            val bytes = ByteArray(BLOCK_FRAMES * 2)
            val silence = ByteArray(BLOCK_FRAMES * 2)
            val out = output ?: return
            while (alive) {
                val read = try {
                    recorder.read(block, 0, block.size)
                } catch (_: Exception) {
                    -1
                }
                if (read <= 0) {
                    if (!alive) break
                    fail("no-input-device")
                    return
                }
                val decision = gate.accept(block, read, SystemClock.uptimeMillis())
                if (decision.barge) {
                    runCatching { BargeBridge.interrupt() }
                }
                try {
                    if (decision.frames.isNotEmpty()) {
                        for (frame in decision.frames) writeFrame(out, frame, bytes)
                    } else if (decision.open) {
                        writeFrame(out, block.copyOf(read), bytes)
                    } else {
                        out.write(silence, 0, read * 2)
                    }
                } catch (_: Exception) {
                    if (alive) fail("no-input-device")
                    return
                }
            }
        } finally {
            releaseResources(recorder)
        }
    }

    private fun writeFrame(out: FileOutputStream, frame: ShortArray, bytes: ByteArray) {
        var index = 0
        for (sample in frame) {
            val value = sample.toInt()
            bytes[index++] = (value and 0xFF).toByte()
            bytes[index++] = ((value shr 8) and 0xFF).toByte()
        }
        out.write(bytes, 0, frame.size * 2)
    }

    private fun fail(code: String) {
        if (!alive) return
        alive = false
        onLost(code)
    }

    @SuppressLint("MissingPermission")
    private fun createRecorder(buffer: Int): AudioRecord? {
        val sources = intArrayOf(
            MediaRecorder.AudioSource.VOICE_COMMUNICATION,
            MediaRecorder.AudioSource.VOICE_RECOGNITION,
            MediaRecorder.AudioSource.MIC,
        )
        for (source in sources) {
            val recorder = runCatching {
                AudioRecord(
                    source,
                    SAMPLE_RATE,
                    AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT,
                    buffer,
                )
            }.getOrNull()
            if (recorder?.state == AudioRecord.STATE_INITIALIZED) return recorder
            recorder?.let { runCatching { it.release() } }
        }
        return null
    }

    private fun cancellerRelease(canceller: AcousticEchoCanceler?) {
        canceller?.let {
            runCatching { it.enabled = false }
            runCatching { it.release() }
        }
    }

    /** Stops the recorder and closes the pipe ends without waiting for the worker. */
    @SuppressLint("MissingPermission")
    private fun halt() {
        alive = false
        recorder?.let { runCatching { it.stop() } }
        output?.let { runCatching { it.close() } }
        writeEnd?.let { runCatching { it.close() } }
    }

    /** Blocks until the worker exits and releases the native objects. */
    private fun finishStop() {
        val thread = worker
        if (thread != null && thread !== Thread.currentThread()) {
            runCatching { thread.join(500) }
            if (thread.isAlive) {
                // The worker owns the native objects until its finally block
                // runs; releasing them here would pull them out from under a
                // blocked read or write.
                worker = null
                return
            }
        }
        worker = null
        releaseResources()
    }

    /** Stops and releases synchronously (lifecycle callbacks). */
    fun stop() {
        halt()
        finishStop()
    }

    /** Stops on the caller and lets a short-lived thread wait/release off the UI thread. */
    fun stopAsync() {
        halt()
        Thread({ finishStop() }, "cottage-talk-over-stop").start()
    }

    private fun releaseResources(stopping: AudioRecord? = null) {
        synchronized(releaseLock) {
            if (released) return
            released = true
            val activeRecorder = recorder ?: stopping
            canceller?.let { cancellerRelease(it) }
            canceller = null
            activeRecorder?.let {
                runCatching { it.stop() }
                runCatching { it.release() }
            }
            recorder = null
            output?.let { runCatching { it.close() } }
            output = null
            writeEnd?.let { runCatching { it.close() } }
            writeEnd = null
            readEnd?.let { runCatching { it.close() } }
            readEnd = null
        }
    }
}
