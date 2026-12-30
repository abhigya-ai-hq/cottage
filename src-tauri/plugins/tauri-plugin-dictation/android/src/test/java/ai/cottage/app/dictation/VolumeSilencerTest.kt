package ai.cottage.app.dictation

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class VolumeSilencerTest {
    private val streams = intArrayOf(3, 5, 2)

    private class FakeStore(initial: IntArray? = null) : VolumeMuteStore {
        var pending: IntArray? = initial?.copyOf()
            private set
        var failSave = false
        var failClear = false
        var saveCount = 0

        override fun save(volumes: IntArray): Boolean {
            if (failSave) return false
            saveCount++
            pending = volumes.copyOf()
            return true
        }

        override fun load(): IntArray? = pending?.copyOf()

        override fun clear(): Boolean {
            if (failClear) return false
            pending = null
            return true
        }
    }

    private fun silencer(
        volumes: MutableMap<Int, Int>,
        store: VolumeMuteStore,
        failWrites: () -> Boolean = { false },
    ) = VolumeSilencer(
        streams = streams,
        readVolume = { volumes.getValue(it) },
        writeVolume = { stream, volume ->
            if (failWrites()) {
                false
            } else {
                volumes[stream] = volume
                true
            }
        },
        store = store,
    )

    @Test
    fun restoresExactVolumesIncludingAnAlreadyMutedStream() {
        val volumes = mutableMapOf(3 to 7, 5 to 0, 2 to 4).toMutableMap()
        val store = FakeStore()
        val silencer = silencer(volumes, store)

        assertTrue(silencer.mute())
        assertTrue(silencer.isMuted)
        assertEquals(mapOf(3 to 0, 5 to 0, 2 to 0), volumes)
        assertNotNull(store.pending)

        assertEquals(RestoreResult.RESTORED, silencer.restore())
        assertFalse(silencer.isMuted)
        assertEquals(mapOf(3 to 7, 5 to 0, 2 to 4), volumes)
        assertNull(store.pending)
    }

    @Test
    fun nestedMuteKeepsTheFirstSavedVolumes() {
        val volumes = mutableMapOf(3 to 9, 5 to 6, 2 to 3)
        val store = FakeStore()
        val silencer = silencer(volumes, store)

        assertTrue(silencer.mute())
        assertTrue(silencer.mute())
        assertEquals(mapOf(3 to 0, 5 to 0, 2 to 0), volumes)
        assertEquals(1, store.saveCount)

        assertEquals(RestoreResult.RESTORED, silencer.restore())
        assertEquals(mapOf(3 to 9, 5 to 6, 2 to 3), volumes)
    }

    @Test
    fun aNewWindowAfterRestoreReadsCurrentVolumesAgain() {
        val volumes = mutableMapOf(3 to 9, 5 to 6, 2 to 3)
        val store = FakeStore()
        val silencer = silencer(volumes, store)

        assertTrue(silencer.mute())
        assertEquals(RestoreResult.RESTORED, silencer.restore())
        volumes[3] = 4
        assertTrue(silencer.mute())
        assertEquals(RestoreResult.RESTORED, silencer.restore())

        assertEquals(mapOf(3 to 4, 5 to 6, 2 to 3), volumes)
    }

    @Test
    fun anUnreadableStreamIsLeftUntouched() {
        val volumes = mutableMapOf(3 to 4, 5 to 6, 2 to 4)
        val writes = mutableListOf<Pair<Int, Int>>()
        val silencer = VolumeSilencer(
            streams = streams,
            readVolume = { stream -> if (stream == 5) -1 else volumes.getValue(stream) },
            writeVolume = { stream, volume ->
                writes.add(stream to volume)
                volumes[stream] = volume
                true
            },
            store = FakeStore(),
        )

        assertTrue(silencer.mute())
        assertEquals(RestoreResult.RESTORED, silencer.restore())

        assertEquals(listOf(3 to 0, 2 to 0, 3 to 4, 2 to 4), writes)
    }

    @Test
    fun restoreWithoutMuteWritesNothing() {
        val writes = mutableListOf<Pair<Int, Int>>()
        val store = FakeStore()
        val silencer = VolumeSilencer(
            streams = streams,
            readVolume = { 5 },
            writeVolume = { stream, volume ->
                writes.add(stream to volume)
                true
            },
            store = store,
        )

        assertEquals(RestoreResult.IDLE, silencer.restore())

        assertTrue(writes.isEmpty())
        assertNull(store.pending)
    }

    @Test
    fun restoreFailureKeepsTheMarkerAndARetryCompletes() {
        val volumes = mutableMapOf(3 to 7, 5 to 2, 2 to 4)
        val store = FakeStore()
        var failWrites = false
        val silencer = silencer(volumes, store) { failWrites }

        assertTrue(silencer.mute())
        failWrites = true
        assertEquals(RestoreResult.FAILED, silencer.restore())
        assertNotNull(store.pending)
        assertTrue(silencer.isMuted)
        assertEquals(mapOf(3 to 0, 5 to 0, 2 to 0), volumes)

        failWrites = false
        assertEquals(RestoreResult.RESTORED, silencer.restore())
        assertNull(store.pending)
        assertFalse(silencer.isMuted)
        assertEquals(mapOf(3 to 7, 5 to 2, 2 to 4), volumes)
    }

    @Test
    fun aVolumeTheUserRaisedDuringTheWindowIsNotOverwritten() {
        val volumes = mutableMapOf(3 to 7, 5 to 2, 2 to 4)
        val store = FakeStore()
        val silencer = silencer(volumes, store)

        assertTrue(silencer.mute())
        volumes[3] = 4

        assertEquals(RestoreResult.RESTORED, silencer.restore())
        assertNull(store.pending)
        assertEquals(mapOf(3 to 4, 5 to 2, 2 to 4), volumes)
    }

    @Test
    fun aFailedPersistDoesNotMuteStreams() {
        val volumes = mutableMapOf(3 to 7, 5 to 2, 2 to 4)
        val store = FakeStore().apply { failSave = true }
        val silencer = silencer(volumes, store)

        assertFalse(silencer.mute())
        assertFalse(silencer.isMuted)
        assertEquals(mapOf(3 to 7, 5 to 2, 2 to 4), volumes)
        assertNull(store.pending)
    }

    @Test
    fun recoverPendingRestoresCrashLeftMuteOnce() {
        val volumes = mutableMapOf(3 to 0, 5 to 0, 2 to 0)
        val store = FakeStore(intArrayOf(7, 0, 4))
        val silencer = silencer(volumes, store)

        assertTrue(silencer.recoverPending())
        assertTrue(silencer.isMuted)
        assertEquals(RestoreResult.RESTORED, silencer.restore())
        assertNull(store.pending)
        assertEquals(mapOf(3 to 7, 5 to 0, 2 to 4), volumes)
        assertFalse(silencer.recoverPending())
    }
}
