package ai.cottage.app.tts

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class TtsQueueTest {
    private class Call : TtsCall {
        var resolved = 0
        var rejected: String? = null

        override fun resolve() {
            resolved += 1
        }

        override fun reject(code: String) {
            rejected = code
        }
    }

    @Test
    fun beginTakesTheSlotAndReturnsAUniqueId() {
        val queue = TtsQueue()
        val first = Call()
        val second = Call()

        val firstId = queue.begin(first)
        val secondId = queue.begin(second)

        assertTrue(queue.isActive(secondId))
        assertFalse(queue.isActive(firstId))
        assertTrue(firstId != secondId)
    }

    @Test
    fun aNewCallCancelsThePreviousOneAndIgnoresItsLateCompletion() {
        val queue = TtsQueue()
        val first = Call()
        val second = Call()

        val firstId = queue.begin(first)
        val secondId = queue.begin(second)

        assertEquals(0, first.resolved)
        assertEquals("tts-cancelled", first.rejected)
        assertNull(queue.complete(firstId))
        assertSame(second, queue.complete(secondId))
    }

    @Test
    fun clearDropsTheActiveUtteranceSoAQueuedStartIsSkipped() {
        val queue = TtsQueue()
        val call = Call()
        val id = queue.begin(call)

        assertSame(call, queue.clear())
        assertFalse(queue.isActive(id))
        assertNull(queue.complete(id))
        assertEquals(0, call.resolved)
    }

    @Test
    fun aClearedCallIsRejectedAsCancelledNotResolved() {
        val queue = TtsQueue()
        val call = Call()
        queue.begin(call)

        queue.clear()?.reject("tts-cancelled")

        assertEquals(0, call.resolved)
        assertEquals("tts-cancelled", call.rejected)
    }

    @Test
    fun aCancelledSessionStillAllowsTheNextSpeak() {
        val session = TtsSession()
        val first = Call()
        assertNotNull(session.begin(first))

        val cancelled = session.cancel()
        cancelled?.reject("tts-cancelled")

        assertEquals(0, first.resolved)
        assertEquals("tts-cancelled", first.rejected)
        assertNotNull(session.begin(Call()))
    }

    @Test
    fun aPausedSessionRefusesSpeakAndCancelsTheActiveCall() {
        val session = TtsSession()
        val first = Call()
        assertNotNull(session.begin(first))

        val cancelled = session.pause()
        cancelled?.reject("tts-cancelled")

        assertEquals(0, first.resolved)
        assertEquals("tts-cancelled", first.rejected)
        assertNull(session.begin(Call()))

        session.resume()
        assertNotNull(session.begin(Call()))
    }
}
