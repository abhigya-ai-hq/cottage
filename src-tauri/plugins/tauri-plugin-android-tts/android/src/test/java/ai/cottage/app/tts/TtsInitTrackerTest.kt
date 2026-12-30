package ai.cottage.app.tts

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TtsInitTrackerTest {
    @Test
    fun aCallbackFromAnOldGenerationIsIgnored() {
        val tracker = TtsInitTracker(backoffMillis = 1_000)
        val first = tracker.begin(0)!!
        tracker.complete(first, ready = true)

        tracker.reset()
        assertFalse(tracker.isCurrent(first))
        val second = tracker.begin(0)!!
        assertTrue(second > first)
        assertFalse(tracker.complete(first, ready = true))
        assertTrue(tracker.complete(second, ready = true))
        assertEquals(InitState.READY, tracker.current())
    }

    @Test
    fun retryWhileInitIsPendingDoesNotCreateASecondEngine() {
        val tracker = TtsInitTracker(backoffMillis = 1_000)
        val first = tracker.begin(0)!!

        assertNull(tracker.begin(1))
        assertNull(tracker.begin(60_000))
        assertEquals(InitState.INITIALIZING, tracker.current())
        assertTrue(tracker.isCurrent(first))
    }

    @Test
    fun aLateInitStillConfiguresTheCurrentEngineAfterTimeout() {
        val tracker = TtsInitTracker(backoffMillis = 1_000)
        val generation = tracker.begin(0)!!

        assertEquals(InitTimeout.RETRYING, tracker.expire(generation, 5_000))
        assertEquals(InitState.UNAVAILABLE, tracker.current())

        assertTrue(tracker.complete(generation, ready = true))
        assertEquals(InitState.READY, tracker.current())
    }

    @Test
    fun consecutiveTimeoutsAbandonTheEngineAndAllowRetryAfterBackoff() {
        val tracker = TtsInitTracker(backoffMillis = 30_000)
        val first = tracker.begin(0)!!

        assertEquals(InitTimeout.RETRYING, tracker.expire(first, 5_000))
        assertNull(tracker.begin(6_000))

        assertEquals(InitTimeout.TERMINAL, tracker.expire(first, 10_000))
        assertNull(tracker.begin(20_000))

        val second = tracker.begin(40_000)
        assertNotNull(second)
        assertTrue(second!! > first)
        assertFalse(tracker.isCurrent(first))
    }

    @Test
    fun aFailedEngineWaitsForTheBackoffBeforeRetrying() {
        val tracker = TtsInitTracker(backoffMillis = 30_000)
        val first = tracker.begin(0)!!
        tracker.complete(first, ready = false)

        assertNull(tracker.begin(5_000))
        val second = tracker.begin(30_000)
        assertNotNull(second)
        assertTrue(second!! > first)
    }
}
