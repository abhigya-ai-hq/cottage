package ai.cottage.app.dictation

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TalkOverGateTest {
    private val onsetSpeech = listOf(0.02f, 0.05f, 0.09f, 0.12f, 0.11f, 0.08f, 0.05f, 0.025f)
    private val midVowelSpeech = listOf(0.10f, 0.08f, 0.115f, 0.075f, 0.12f, 0.09f, 0.06f, 0.105f)
    private val speechEnvelope = listOf(0.061f, 0.09f, 0.07f, 0.10f, 0.065f, 0.095f, 0.075f, 0.11f)
    private val ambientSpeech = listOf(0.09f, 0.13f, 0.11f, 0.08f, 0.14f, 0.10f)
    private val loudAmbientSpeech = listOf(0.12f, 0.16f, 0.13f, 0.10f, 0.17f, 0.14f)
    private val consonantSpeech = listOf(0.08f, 0.03f, 0.11f, 0.02f, 0.09f, 0.04f)

    private fun block(amplitude: Int, size: Int = 320): ShortArray =
        ShortArray(size) { amplitude.toShort() }

    private fun rmsBlock(rms: Float, size: Int = 320): ShortArray =
        block(Math.round(rms * 32_768f), size)

    @Test
    fun faintRoomSoundNeverOpensTheGate() {
        val gate = TalkOverGate()
        var now = 0L
        repeat(100) {
            val decision = gate.accept(block(80), 320, now)
            assertFalse(decision.open)
            assertFalse(decision.barge)
            now += 20
        }
    }

    @Test
    fun steadyAmbientAboveMinSpeechRmsNeverOpens() {
        val gate = TalkOverGate()
        var now = 0L
        repeat(700) {
            val decision = gate.accept(rmsBlock(0.021f), 320, now)
            assertFalse("ambient 0.021 must not open", decision.open)
            assertFalse("ambient 0.021 must not barge", decision.barge)
            now += 20
        }
    }

    @Test
    fun steadyAmbientBelowThresholdNeverOpens() {
        val gate = TalkOverGate()
        var now = 0L
        repeat(700) {
            val decision = gate.accept(rmsBlock(0.008f), 320, now)
            assertFalse(decision.open)
            assertFalse(decision.barge)
            now += 20
        }
    }

    @Test
    fun faintAmbientAtOneMilliNeverOpens() {
        val gate = TalkOverGate()
        var now = 0L
        repeat(700) {
            val decision = gate.accept(rmsBlock(0.001f), 320, now)
            assertFalse(decision.open)
            assertFalse(decision.barge)
            now += 20
        }
    }

    @Test
    fun steadyLoudAmbientNeverOpensOrBarges() {
        for (ambient in listOf(0.045f, 0.05f, 0.06f)) {
            val gate = TalkOverGate()
            var now = 0L
            repeat(700) {
                val decision = gate.accept(rmsBlock(ambient), 320, now)
                assertFalse("steady $ambient ambient must not open", decision.open)
                assertFalse("steady $ambient ambient must not barge", decision.barge)
                now += 20
            }
        }
    }

    @Test
    fun steadyAmbientAtThirtyMilliNeverOpens() {
        val gate = TalkOverGate()
        var now = 0L
        repeat(700) {
            val decision = gate.accept(rmsBlock(0.03f), 320, now)
            assertFalse("steady 0.03 ambient must not open", decision.open)
            assertFalse("steady 0.03 ambient must not barge", decision.barge)
            now += 20
        }
    }

    @Test
    fun quietLeadInThenSteadyLoudAmbientNeverOpensOrBarges() {
        for (seed in listOf(0f, 0.001f, 0.003f)) {
            for (ambient in listOf(0.045f, 0.05f, 0.06f)) {
                val gate = TalkOverGate()
                var now = 0L
                assertFalse(gate.accept(rmsBlock(seed), 320, now).open)
                now += 20
                repeat(700) {
                    val decision = gate.accept(rmsBlock(ambient), 320, now)
                    assertFalse(
                        "quiet seed $seed then steady $ambient ambient must not open",
                        decision.open
                    )
                    assertFalse(
                        "quiet seed $seed then steady $ambient ambient must not barge",
                        decision.barge
                    )
                    now += 20
                }
            }
        }

        val gate = TalkOverGate()
        var now = 0L
        repeat(5) {
            assertFalse(gate.accept(rmsBlock(0.002f), 320, now).open)
            now += 20
        }
        repeat(700) {
            val decision = gate.accept(rmsBlock(0.05f), 320, now)
            assertFalse("five quiet blocks then 0.05 ambient must not open", decision.open)
            assertFalse("five quiet blocks then 0.05 ambient must not barge", decision.barge)
            now += 20
        }
    }

    @Test
    fun modulatedFaintSoundNeverOpens() {
        val pattern = listOf(0.0005f, 0.003f, 0.001f, 0.004f)
        val gate = TalkOverGate()
        var now = 0L
        repeat(700) {
            val decision = gate.accept(rmsBlock(pattern[it % pattern.size]), 320, now)
            assertFalse("faint modulated sound must not open", decision.open)
            assertFalse("faint modulated sound must not barge", decision.barge)
            now += 20
        }
    }

    @Test
    fun modulatedSpeechFromFirstBlockOpensAndHolds() {
        for ((name, pattern) in listOf("onset" to onsetSpeech, "mid-vowel" to midVowelSpeech)) {
            val gate = TalkOverGate()
            var now = 0L
            var opened = false
            var barged = false
            repeat(100) {
                val decision = gate.accept(rmsBlock(pattern[it % pattern.size]), 320, now)
                if (decision.open) opened = true
                if (decision.barge) barged = true
                now += 20
            }
            assertTrue("$name speech from the first block must open", opened)
            assertTrue("$name speech from the first block must barge once", barged)
            assertTrue("$name speech from the first block must hold", gate.isOpen)
        }
    }

    @Test
    fun sustainedSpeechOpensOnceWithPrerollAndTheFirstWord() {
        val gate = TalkOverGate()
        var now = 0L
        repeat(5) {
            assertFalse(gate.accept(rmsBlock(0.002f), 320, now).open)
            now += 20
        }
        var opened: GateDecision? = null
        for (index in 0 until 100) {
            val decision =
                gate.accept(rmsBlock(speechEnvelope[index % speechEnvelope.size]), 320, now)
            if (decision.open) {
                opened = decision
                break
            }
            now += 20
        }
        assertTrue("speech must open after the hold", opened != null)
        assertTrue(opened!!.barge)
        assertTrue(opened.frames.size >= 2)
        assertEquals(320, opened.frames.last().size)
    }

    private fun openWithSpeech(
        gate: TalkOverGate,
        pattern: List<Float>,
        now: () -> Long
    ): Boolean {
        var guard = 0
        while (guard < 100) {
            if (gate.accept(rmsBlock(pattern[guard % pattern.size]), 320, now.invoke()).open) {
                return true
            }
            guard += 1
        }
        return false
    }

    private fun openAfterSpeech(gate: TalkOverGate, now: () -> Long): Boolean =
        openWithSpeech(gate, speechEnvelope, now)

    @Test
    fun ambientThirtyMilliThenSpeechOpensAndHolds() {
        val gate = TalkOverGate()
        var now = 0L
        repeat(30) {
            assertFalse(gate.accept(rmsBlock(0.03f), 320, now).open)
            now += 20
        }
        assertTrue(openWithSpeech(gate, ambientSpeech) { now.also { now += 20 } })
        repeat(100) {
            val decision =
                gate.accept(rmsBlock(ambientSpeech[it % ambientSpeech.size]), 320, now)
            assertTrue("sustained speech must hold the gate open", decision.open)
            assertFalse("only the first speech block is a barge", decision.barge)
            now += 20
        }
    }

    @Test
    fun ambientFortyFiveMilliThenSpeechOpensAndHolds() {
        val gate = TalkOverGate()
        var now = 0L
        repeat(30) {
            assertFalse(gate.accept(rmsBlock(0.045f), 320, now).open)
            now += 20
        }
        var opened = false
        var barged = false
        repeat(100) {
            val decision =
                gate.accept(rmsBlock(loudAmbientSpeech[it % loudAmbientSpeech.size]), 320, now)
            if (decision.open) opened = true
            if (decision.barge) barged = true
            now += 20
        }
        assertTrue("0.045 ambient then speech must open", opened)
        assertTrue("0.045 ambient then speech must barge once", barged)
        assertTrue("0.045 ambient then speech must hold", gate.isOpen)
    }

    @Test
    fun quietLeadInThenModulatedSpeechOpensAndHolds() {
        val gate = TalkOverGate()
        var now = 0L
        repeat(5) {
            assertFalse(gate.accept(rmsBlock(0.002f), 320, now).open)
            now += 20
        }
        var opened = false
        var barged = false
        repeat(100) {
            val decision =
                gate.accept(rmsBlock(onsetSpeech[it % onsetSpeech.size]), 320, now)
            if (decision.open) opened = true
            if (decision.barge) barged = true
            now += 20
        }
        assertTrue("quiet lead-in then modulated speech must open", opened)
        assertTrue("quiet lead-in then modulated speech must barge once", barged)
        assertTrue("quiet lead-in then modulated speech must hold", gate.isOpen)
    }

    @Test
    fun sustainedQuietRoomSpeechOpensAndHolds() {
        val gate = TalkOverGate()
        var now = 0L
        repeat(5) {
            assertFalse(gate.accept(rmsBlock(0.002f), 320, now).open)
            now += 20
        }
        assertTrue(openAfterSpeech(gate) { now.also { now += 20 } })
        var forwarded = false
        repeat(100) {
            val decision =
                gate.accept(rmsBlock(speechEnvelope[it % speechEnvelope.size]), 320, now)
            assertTrue("sustained modulated speech must stay open", decision.open)
            if (decision.frames.any { frame -> frame.any { it.toInt() != 0 } }) {
                forwarded = true
            }
            now += 20
        }
        assertTrue("open speech cycles must forward live frames", forwarded)
    }

    @Test
    fun consonantDipsStayOpen() {
        val gate = TalkOverGate()
        var now = 0L
        repeat(5) {
            assertFalse(gate.accept(rmsBlock(0.002f), 320, now).open)
            now += 20
        }
        assertTrue(openWithSpeech(gate, consonantSpeech) { now.also { now += 20 } })
        repeat(100) {
            val decision =
                gate.accept(rmsBlock(consonantSpeech[it % consonantSpeech.size]), 320, now)
            assertTrue("short consonant dips must keep the gate open", decision.open)
            now += 20
        }
    }

    @Test
    fun loudRoomSteadyAmbientClosesAfterSpeech() {
        val gate = TalkOverGate()
        var now = 0L
        repeat(10) {
            assertFalse(gate.accept(rmsBlock(0.003f), 320, now).open)
            now += 20
        }
        assertTrue(openWithSpeech(gate, loudAmbientSpeech) { now.also { now += 20 } })
        var closed = false
        repeat(300) {
            now += 20
            val decision = gate.accept(rmsBlock(0.06f), 320, now)
            if (!decision.open) {
                closed = true
                return@repeat
            }
            assertTrue(
                "steady 0.06 ambient must not be forwarded as speech",
                decision.frames.all { frame -> frame.all { it.toInt() == 0 } }
            )
        }
        assertTrue("steady 0.06 ambient must close the gate after speech", closed)
    }

    @Test
    fun steadyBackgroundAtReleaseLevelClosesAfterSpeech() {
        val gate = TalkOverGate()
        var now = 0L
        repeat(10) {
            gate.accept(rmsBlock(0.003f), 320, now)
            now += 20
        }
        assertTrue(openAfterSpeech(gate) { now.also { now += 20 } })
        var closed = false
        repeat(100) {
            now += 20
            val decision = gate.accept(rmsBlock(0.008f), 320, now)
            if (!decision.open) {
                closed = true
                return@repeat
            }
            // Noise at the release level must not be forwarded as speech.
            assertTrue(decision.frames.all { frame -> frame.all { it.toInt() == 0 } })
        }
        assertTrue("steady 0.008 background must close the gate", closed)
    }

    @Test
    fun silenceAfterSpeechHangsOnThenCloses() {
        val gate = TalkOverGate()
        var now = 0L
        repeat(5) {
            assertFalse(gate.accept(rmsBlock(0.002f), 320, now).open)
            now += 20
        }
        assertTrue(openAfterSpeech(gate) { now.also { now += 20 } })
        now += 20
        val gap = gate.accept(rmsBlock(0f), 320, now)
        assertTrue(gap.open)
        assertFalse(gap.barge)
        assertEquals(0, gap.frames.first()[0].toInt())
        now += 1_000
        assertFalse(gate.accept(rmsBlock(0f), 320, now).open)
    }

    @Test
    fun smoothSpeechRampOpensAndHolds() {
        val gate = TalkOverGate()
        var now = 0L
        val ramp = listOf(0.03f, 0.05f, 0.06f, 0.065f, 0.067f, 0.07f, 0.072f, 0.073f, 0.074f)
        assertTrue(openWithSpeech(gate, ramp) { now.also { now += 20 } })
        repeat(100) {
            now += 20
            val decision = gate.accept(rmsBlock(ramp[it % ramp.size]), 320, now)
            assertTrue("smooth speech must hold the gate open", decision.open)
        }
    }

    @Test
    fun steadyVowelBeforeModulationIsNotLearnedAsRoomAmbient() {
        val gate = TalkOverGate()
        var now = 0L
        repeat(5) {
            assertFalse(gate.accept(rmsBlock(0.002f), 320, now).open)
            now += 20
        }
        val vowel = listOf(0.08f, 0.081f, 0.082f, 0.083f, 0.08f, 0.095f, 0.075f)
        assertTrue(openWithSpeech(gate, vowel) { now.also { now += 20 } })
        repeat(100) {
            now += 20
            val decision = gate.accept(rmsBlock(vowel[it % vowel.size]), 320, now)
            assertTrue("a sustained vowel must hold the gate open", decision.open)
        }
    }

    @Test
    fun policyRefusesOldApisAndMissingEchoCanceller() {
        assertTrue(TalkOverPolicy.supported(33, true))
        assertFalse(TalkOverPolicy.supported(32, true))
        assertFalse(TalkOverPolicy.supported(33, false))
        assertEquals("unsupported", TalkOverPolicy.refusal(32, true))
        assertEquals("aec-unavailable", TalkOverPolicy.refusal(33, false))
        assertNull(TalkOverPolicy.refusal(37, true))
    }
}
