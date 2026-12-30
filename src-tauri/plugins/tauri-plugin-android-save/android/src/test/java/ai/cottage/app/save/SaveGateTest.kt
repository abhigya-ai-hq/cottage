package ai.cottage.app.save

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SaveGateTest {
    private var clock = 0L
    private val gate = SaveGate(now = { clock })
    @Test
    fun oneSaveOwnsThePickerAtATime() {
        assertTrue(gate.begin(1))
        assertFalse(gate.begin(2))
        gate.finish(1)
        assertTrue(gate.begin(2))
    }
    @Test
    fun aTimedOutPickCannotWriteWhenItsResultArrivesLate() {
        assertTrue(gate.begin(7))
        // The Rust wait expired and cancelled the request.
        assertTrue(gate.cancel(7))
        assertFalse(gate.claim(7))
        // A new save may start while the old picker is still on screen.
        assertTrue(gate.begin(8))
        // The late result for 7 must not write over the new request.
        assertFalse(gate.claim(7))
        assertTrue(gate.claim(8))
    }
    @Test
    fun aCancelForAnotherRequestLeavesThePickerAlone() {
        assertTrue(gate.begin(3))
        assertFalse(gate.cancel(4))
        assertTrue(gate.claim(3))
    }
    @Test
    fun aLostCallbackExpires() {
        assertTrue(gate.begin(5))
        clock += SaveGate.STALE_AFTER_NANOS + 1
        assertTrue(gate.begin(6))
        assertFalse(gate.claim(5))
    }
    @Test
    fun finishOnlyClearsItsOwnRequest() {
        assertTrue(gate.begin(9))
        gate.finish(10)
        assertTrue(gate.claim(9))
        gate.finish(9)
        assertFalse(gate.claim(9))
    }
}