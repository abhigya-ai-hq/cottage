package ai.cottage.app.dictation

import kotlin.math.sqrt

/** One block's decision from [TalkOverGate]. */
internal data class GateDecision(
    /** Whether the recogniser stream should remain open to this capture. */
    val open: Boolean,
    /** Whether this block opened the gate for the first time in the session. */
    val barge: Boolean,
    /** Frames to write when the gate just opened: the AEC-cleaned pre-roll plus this block. */
    val frames: List<ShortArray>,
)

/**
 * The echo-safe speech gate for a talk-over capture.
 *
 * The recorder runs with a verified platform echo canceller, so the playback
 * the mic still hears is already reduced. Only modulated blocks above
 * `max(minSpeechRms, floor * noiseOpenMultiple)` across the four-block
 * modulation window may open the gate. A steady ambient level has no
 * modulation range and never opens, while a varying speech envelope from the
 * first block still opens.
 *
 * While open, recent speech peak is tracked and the floor learns from blocks
 * well below that peak, capped so speech still clears the open and release
 * thresholds. Steady ambient after speech therefore raises the floor until the
 * relative release threshold is above it, stops refreshing the hangover, and
 * closes the gate. Steady speech keeps refreshing because its peak stays above
 * the capped release threshold; gaps write silence rather than background
 * noise and close only after the hangover.
 *
 * Keeping a [prerollMillis] window and flushing it on open preserves the first
 * syllable that crossed the threshold. Those pre-roll frames are AEC-cleaned
 * room capture from before the gate opened, not gate-open speech.
 *
 * Pure Kotlin so its sensitivity rules are unit-testable without a device.
 */
internal class TalkOverGate(
    private val minSpeechRms: Float = 0.012f,
    private val minReleaseRms: Float = 0.006f,
    private val noiseOpenMultiple: Float = 1.75f,
    private val noiseReleaseMultiple: Float = 1.3f,
    private val closedLearnRate: Float = 0.02f,
    private val modulationWindowBlocks: Int = 4,
    private val modulationRangeRatio: Float = 0.12f,
    private val openHoldMillis: Long = 80L,
    private val hangoverMillis: Long = 450L,
    private val prerollMillis: Long = 300L,
    private val blockMillis: Long = 20L,
) {
    private val preroll = ArrayDeque<ShortArray>()
    private val prerollBlocks = maxOf(1, (prerollMillis / blockMillis).toInt())
    private val recentRms = ArrayDeque<Float>()
    /**
     * Estimated room floor. `null` until learned; an initial loud block is
     * capped at the minimum speech threshold rather than trusted as ambient.
     */
    private var noiseFloor: Float? = null
    /** Recent speech level kept while open so steady ambient can be learned below it. */
    private var speechPeak = 0f
    private var loudSince: Long? = null
    private var lastLoud = 0L
    private var open = false
    private var interrupted = false

    val isOpen: Boolean get() = open

    fun accept(block: ShortArray, length: Int, nowMs: Long): GateDecision {
        val count = length.coerceIn(0, block.size)
        if (count == 0) return GateDecision(false, false, emptyList())
        val frame = block.copyOf(count)
        val rms = rms(frame)
        var floor = noiseFloor ?: minOf(rms, minSpeechRms)
        noiseFloor = floor
        var openThreshold = maxOf(minSpeechRms, floor * noiseOpenMultiple)

        if (!open) {
            recentRms.addLast(rms)
            while (recentRms.size > modulationWindowBlocks) recentRms.removeFirst()
            val recent = recentRms.toList()
            val modulated =
                recent.size >= 2 && relativeRange(recent) >= modulationRangeRatio
            if (rms < floor) {
                floor += (rms - floor) * closedLearnRate
            } else if (rms < openThreshold) {
                floor += (rms - floor) * closedLearnRate
            }
            noiseFloor = floor
            openThreshold = maxOf(minSpeechRms, floor * noiseOpenMultiple)
            remember(frame)
            if (rms < openThreshold) {
                loudSince = null
                return GateDecision(false, false, emptyList())
            }
            val since = loudSince ?: nowMs.also { loudSince = it }
            if (nowMs - since >= openHoldMillis && modulated) {
                open = true
                speechPeak = maxOf(rms, recent.maxOrNull() ?: rms, minSpeechRms)
                lastLoud = nowMs
                loudSince = null
                recentRms.clear()
                val barge = !interrupted
                interrupted = true
                val frames = preroll.toList()
                preroll.clear()
                return GateDecision(true, barge, frames)
            }
            return GateDecision(false, false, emptyList())
        }

        if (rms > speechPeak) {
            speechPeak = rms
        } else {
            speechPeak = maxOf(rms, speechPeak * 0.995f)
        }
        // While open, lower blocks can be room ambient after speech has
        // stopped. Learn them upward into the floor immediately, but never
        // above the level that would keep the current speech peak from
        // clearing the open threshold. Quiet gaps do not lower the learned
        // floor.
        if (rms < speechPeak * 0.75f && rms > floor) {
            val cap = speechPeak / (noiseOpenMultiple * 1.05f)
            floor = minOf(rms, maxOf(floor, cap))
            noiseFloor = floor
        }
        val releaseThreshold = maxOf(minReleaseRms, floor * noiseReleaseMultiple)
        val currentOpenThreshold = maxOf(minSpeechRms, floor * noiseOpenMultiple)
        if (rms >= releaseThreshold) {
            lastLoud = nowMs
        }
        if (rms < releaseThreshold && nowMs - lastLoud > hangoverMillis) {
            open = false
            speechPeak = 0f
            loudSince = null
            recentRms.clear()
            remember(frame)
            return GateDecision(false, false, emptyList())
        }
        val emitted =
            if (rms >= currentOpenThreshold) listOf(frame) else listOf(ShortArray(count))
        return GateDecision(true, false, emitted)
    }

    fun reset() {
        preroll.clear()
        recentRms.clear()
        noiseFloor = null
        speechPeak = 0f
        loudSince = null
        lastLoud = 0L
        open = false
        interrupted = false
    }

    private fun relativeRange(values: List<Float>): Float {
        val max = values.maxOrNull() ?: return 0f
        if (max <= 0f) return 0f
        val min = values.minOrNull() ?: return 0f
        return (max - min) / max
    }

    private fun remember(frame: ShortArray) {
        preroll.addLast(frame)
        while (preroll.size > prerollBlocks) preroll.removeFirst()
    }

    private fun rms(frame: ShortArray): Float {
        if (frame.isEmpty()) return 0f
        var sum = 0.0
        for (sample in frame) {
            val value = sample.toDouble() / 32_768.0
            sum += value * value
        }
        return sqrt(sum / frame.size).toFloat()
    }
}
