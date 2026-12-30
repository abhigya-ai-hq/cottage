package ai.cottage.app.actions

import android.content.Context
import android.provider.CalendarContract.Instances
import android.provider.ContactsContract.CommonDataKinds.Email as ContactEmail
import android.provider.ContactsContract.CommonDataKinds.Phone as ContactPhone
import java.util.TimeZone

/**
 * The two reads that ask a content provider a question.
 *
 * The plugin owns the permission check and the JSON shape; this file owns the
 * cursor, so a query change never touches the dispatch table. Neither read
 * writes anything, and neither result leaves the app except as the action's
 * answer.
 */
internal class DeviceQueries(private val context: Context) {
    /** Contacts whose display name or phone number matches the query. */
    fun contacts(query: String, limit: Int): List<ContactRow> {
        val like = "%$query%"
        val names = LinkedHashMap<String, String>()
        val numbers = LinkedHashMap<String, MutableList<String>>()
        val resolver = context.contentResolver

        val selection = "(${ContactPhone.DISPLAY_NAME} LIKE ? OR ${ContactPhone.NUMBER} LIKE ?)"
        resolver.query(
            ContactPhone.CONTENT_URI,
            arrayOf(ContactPhone.CONTACT_ID, ContactPhone.DISPLAY_NAME, ContactPhone.NUMBER),
            selection,
            arrayOf(like, like),
            "${ContactPhone.DISPLAY_NAME} ASC",
        )?.use { cursor ->
            var rows = 0
            while (cursor.moveToNext() && rows < MAX_CONTACT_ROWS) {
                rows++
                val id = cursor.getString(0)
                if (id.isNullOrEmpty()) continue
                // Rows arrive sorted by name, so a contact's numbers are next
                // to each other; stop once the requested count is filled.
                if (id !in names && names.size >= limit) break
                if (id !in names) names[id] = cursor.getString(1).orEmpty()
                val number = cursor.getString(2)
                if (!number.isNullOrBlank()) {
                    val bucket = numbers.getOrPut(id) { mutableListOf() }
                    if (number !in bucket) bucket.add(number)
                }
            }
        }

        val emails = LinkedHashMap<String, MutableList<String>>()
        if (names.isNotEmpty()) {
            val emailSelection = ContactEmail.CONTACT_ID + " IN (" +
                names.keys.joinToString(",") { "?" } + ")"
            resolver.query(
                ContactEmail.CONTENT_URI,
                arrayOf(ContactEmail.CONTACT_ID, ContactEmail.ADDRESS),
                emailSelection,
                names.keys.toTypedArray(),
                null,
            )?.use { cursor ->
                while (cursor.moveToNext()) {
                    val id = cursor.getString(0)
                    val address = cursor.getString(1)
                    if (id.isNullOrEmpty() || address.isNullOrBlank()) continue
                    val bucket = emails.getOrPut(id) { mutableListOf() }
                    if (address !in bucket) bucket.add(address)
                }
            }
        }

        return names.map { (id, name) ->
            ContactRow(id, name, numbers[id].orEmpty(), emails[id].orEmpty())
        }
    }

    /** Event instances overlapping the window, oldest first. */
    fun agenda(now: Long, until: Long): List<AgendaRow> {
        // `Instances` expands a recurring event into the occurrences inside the
        // window, so a weekly meeting is listed even when its original start
        // predates the window. `id` is the instance id: one row per occurrence
        // needs a value that is unique inside the result.
        // `Instances.CONTENT_URI` is the `instances/when` range URI; the two
        // ids are the window. This is the equivalent form to
        // `CONTENT_BY_DAY_URI`, which the provider on some devices rejects.
        val uri = Instances.CONTENT_URI.buildUpon()
            .appendPath(now.toString())
            .appendPath(until.toString())
            .build()
        val projection = arrayOf(
            Instances._ID,
            Instances.TITLE,
            Instances.BEGIN,
            Instances.END,
            Instances.ALL_DAY,
            Instances.EVENT_LOCATION,
        )
        val selection = "${Instances.BEGIN} <= ? AND ${Instances.END} >= ?"

        val events = mutableListOf<AgendaRow>()
        context.contentResolver.query(
            uri,
            projection,
            selection,
            arrayOf(until.toString(), now.toString()),
            "${Instances.BEGIN} ASC",
        )?.use { cursor ->
            val idIndex = cursor.getColumnIndexOrThrow(Instances._ID)
            val titleIndex = cursor.getColumnIndexOrThrow(Instances.TITLE)
            val startIndex = cursor.getColumnIndexOrThrow(Instances.BEGIN)
            val endIndex = cursor.getColumnIndexOrThrow(Instances.END)
            val allDayIndex = cursor.getColumnIndexOrThrow(Instances.ALL_DAY)
            val locationIndex = cursor.getColumnIndexOrThrow(Instances.EVENT_LOCATION)
            while (cursor.moveToNext()) {
                val start = cursor.getLong(startIndex)
                val end = cursor.getLong(endIndex)
                val allDay = cursor.getInt(allDayIndex) == 1
                // An all-day instance is stored as UTC midnight, so it is read
                // and reported in UTC rather than shifted into local time.
                val zone = if (allDay) UTC else TimeZone.getDefault()
                events.add(
                    AgendaRow(
                        id = cursor.getString(idIndex).orEmpty(),
                        title = cursor.getString(titleIndex).orEmpty(),
                        start = ActionPayload.isoMillis(start, zone),
                        end = ActionPayload.isoMillis(end, zone),
                        allDay = allDay,
                        location = cursor.getString(locationIndex),
                    ),
                )
            }
        }
        return events
    }

    private companion object {
        const val MAX_CONTACT_ROWS = 400
        val UTC: TimeZone = TimeZone.getTimeZone("UTC")
    }
}

internal data class ContactRow(
    val id: String,
    val name: String,
    val numbers: List<String>,
    val emails: List<String>,
)

internal data class AgendaRow(
    val id: String,
    val title: String,
    val start: String,
    val end: String,
    val allDay: Boolean,
    val location: String?,
)
