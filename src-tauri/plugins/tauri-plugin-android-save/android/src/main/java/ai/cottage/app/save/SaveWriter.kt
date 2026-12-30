package ai.cottage.app.save

import java.io.OutputStream
import java.util.concurrent.Executor

/**
 * Writes the export away from the UI thread: a provider's `openOutputStream`
 * can block, so the stream is opened, confirmed and written on [executor]. A
 * missing stream is a failure, never a save.
 */
internal class SaveWriter(private val executor: Executor) {
    fun submit(
        contents: String,
        open: () -> OutputStream?,
        confirm: () -> Boolean = { true },
        onSaved: () -> Unit,
        onCancelled: () -> Unit = {},
        onFailed: (Throwable) -> Unit
    ) {
        executor.execute {
            try {
                val stream = open() ?: throw IllegalStateException("no output stream")
                // A timeout can land while a provider is opening the stream;
                // check again before any bytes are written.
                if (!confirm()) {
                    stream.close()
                    onCancelled()
                    return@execute
                }
                stream.use { it.write(contents.toByteArray(Charsets.UTF_8)) }
            } catch (error: Throwable) {
                onFailed(error)
                return@execute
            }
            onSaved()
        }
    }
}
