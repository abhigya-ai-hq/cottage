package ai.cottage.app.save

import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.OutputStream
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SaveWriterTest {
    private val executor: ExecutorService = Executors.newSingleThreadExecutor()
    private val failure = AtomicReference<Throwable?>(null)
    private fun await() {
        executor.shutdown()
        assertTrue(executor.awaitTermination(5, TimeUnit.SECONDS))
    }
    @Test
    fun writesUtf8AndReportsSuccessOffTheCallerThread() {
        val bytes = ByteArrayOutputStream()
        val callbackThread = AtomicReference<Thread?>(null)
        var saved = false
        val caller = Thread.currentThread()
        SaveWriter(executor).submit(
            contents = "Cottage recovery key\n",
            open = { bytes },
            onSaved = {
                saved = true
                callbackThread.set(Thread.currentThread())
            },
            onFailed = { failure.set(it) }
        )
        await()
        assertNull(failure.get())
        assertTrue(saved)
        assertEquals("Cottage recovery key\n", bytes.toString("UTF-8"))
        assertNotEquals(caller, callbackThread.get())
    }
    @Test
    fun aFailedWriteIsReportedAndTheStreamIsClosed() {
        val stream = object : OutputStream() {
            var closed = false
            override fun write(b: Int) = throw IOException("provider refused")
            override fun close() {
                closed = true
            }
        }
        var saved = false
        val closed = AtomicReference(false)
        SaveWriter(executor).submit(
            contents = "text",
            open = { stream },
            onSaved = { saved = true },
            onFailed = { error ->
                failure.set(error)
                closed.set(stream.closed)
            }
        )
        await()
        assertTrue(failure.get() is IOException)
        assertTrue(closed.get())
        assertFalse(saved)
    }
    @Test
    fun aCancelAfterOpenStopsTheWriteAndClosesTheStream() {
        val stream = object : ByteArrayOutputStream() {
            var closed = false
            override fun close() {
                closed = true
                super.close()
            }
        }
        var saved = false
        var cancelled = false
        SaveWriter(executor).submit(
            contents = "text",
            open = { stream },
            confirm = { false },
            onSaved = { saved = true },
            onCancelled = { cancelled = true },
            onFailed = { failure.set(it) }
        )
        await()
        assertTrue(cancelled)
        assertFalse(saved)
        assertTrue(stream.closed)
        assertEquals(0, stream.size())
    }
    @Test
    fun aMissingStreamIsAFailure() {
        var saved = false
        SaveWriter(executor).submit(
            contents = "text",
            open = { null },
            onSaved = { saved = true },
            onFailed = { failure.set(it) }
        )
        await()
        assertTrue(failure.get() is IllegalStateException)
        assertFalse(saved)
    }
}