package ai.cottage.app.actions

import android.content.Context
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.util.TimeZone

/**
 * The app-private note store.
 *
 * One JSON file in the app's files directory, replaced atomically through a
 * temporary file so a crash mid-write cannot truncate the notes. The store
 * keeps the newest 200 and drops the oldest, and it never leaves the app's
 * sandbox.
 */
internal class NoteStore(private val context: Context) {
    private val lock = Any()

    private val file: File
        get() = File(context.filesDir, FILE_NAME)

    /**
     * Writes the note and returns the ids the cap pushed out, so the caller can
     * cancel their reminders: a dropped note must not still fire an alarm.
     */
    fun append(entry: NoteEntry): List<String> {
        synchronized(lock) {
            val all = ActionPayload.orderNotes(listOf(entry) + read())
            write(ActionPayload.trimNotes(all))
            return all.drop(ActionPayload.MAX_NOTES).map { it.id }
        }
    }

    fun list(): List<NoteEntry> = synchronized(lock) { ActionPayload.orderNotes(read()) }

    private fun read(): List<NoteEntry> {
        val target = file
        if (!target.isFile) return emptyList()
        return try {
            val array = JSONObject(target.readText()).optJSONArray(KEY_NOTES) ?: return emptyList()
            (0 until array.length()).mapNotNull { index -> entry(array.optJSONObject(index)) }
        } catch (error: Exception) {
            // A store that cannot be parsed is treated as empty: the next save
            // rewrites it, and no half-read note is shown as if it were whole.
            Log.w(TAG, "note store unreadable: ${error.javaClass.simpleName}")
            emptyList()
        }
    }

    private fun entry(json: JSONObject?): NoteEntry? {
        if (json == null) return null
        val id = json.optString(KEY_ID).takeIf { it.isNotEmpty() } ?: return null
        val createdAt = json.optString(KEY_CREATED_AT).takeIf { it.isNotEmpty() } ?: return null
        val remindAt = if (json.isNull(KEY_REMIND_AT)) {
            null
        } else {
            json.optString(KEY_REMIND_AT).takeIf { it.isNotEmpty() }
        }
        return NoteEntry(id, json.optString(KEY_TEXT), createdAt, remindAt)
    }

    private fun write(notes: List<NoteEntry>) {
        val array = JSONArray()
        for (note in notes) {
            val json = JSONObject()
            json.put(KEY_ID, note.id)
            json.put(KEY_TEXT, note.text)
            json.put(KEY_CREATED_AT, note.createdAt)
            if (note.remindAt != null) json.put(KEY_REMIND_AT, note.remindAt)
            array.put(json)
        }
        val root = JSONObject()
        root.put(KEY_NOTES, array)

        val target = file
        val temp = File(target.parentFile, "$FILE_NAME.tmp")
        FileOutputStream(temp).use { stream ->
            stream.write(root.toString().toByteArray(Charsets.UTF_8))
            stream.fd.sync()
        }
        if (!temp.renameTo(target)) {
            temp.delete()
            throw IOException("note store replace failed")
        }
    }

    companion object {
        private const val TAG = "CottageDeviceActions"
        private const val FILE_NAME = "device-notes.json"
        private const val KEY_NOTES = "notes"
        private const val KEY_ID = "id"
        private const val KEY_TEXT = "text"
        private const val KEY_CREATED_AT = "createdAt"
        private const val KEY_REMIND_AT = "remindAt"

        fun createdAtText(millis: Long): String = ActionPayload.isoMillis(millis, TimeZone.getDefault())
    }
}
