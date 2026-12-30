package ai.cottage.app.actions

import android.content.Intent
import android.net.Uri
import android.provider.AlarmClock
import android.provider.CalendarContract

/**
 * The intents the bridge hands to the OS.
 *
 * Every function takes values the plugin already validated, so a builder here
 * never decides what is valid. Nothing sends, dials or pays: a call opens the
 * dialer, a message opens a composer, a payment opens the payment app, which is
 * the whole point of `docs/device-actions.md`.
 */
internal object ActionIntents {
    fun alarm(hour: Int, minute: Int, label: String?, weekdays: List<Int>): Intent =
        Intent(AlarmClock.ACTION_SET_ALARM).apply {
            putExtra(AlarmClock.EXTRA_HOUR, hour)
            putExtra(AlarmClock.EXTRA_MINUTES, minute)
            putExtra(AlarmClock.EXTRA_SKIP_UI, true)
            label?.let { putExtra(AlarmClock.EXTRA_MESSAGE, it) }
            if (weekdays.isNotEmpty()) {
                putIntegerArrayListExtra(
                    AlarmClock.EXTRA_DAYS,
                    ArrayList(weekdays.map { ActionPayload.calendarWeekday(it) }),
                )
            }
        }

    fun timer(seconds: Long, label: String?): Intent =
        Intent(AlarmClock.ACTION_SET_TIMER).apply {
            putExtra(AlarmClock.EXTRA_LENGTH, seconds.toInt())
            label?.let { putExtra(AlarmClock.EXTRA_MESSAGE, it) }
        }

    /** A number pre-fills the dialer; no number opens the dialer empty. */
    fun dial(number: String?): Intent = if (number == null) {
        Intent(Intent.ACTION_DIAL)
    } else {
        // `Uri.fromParts` encodes the number into the scheme-specific part, so
        // a `#` stays inside it as `%23` and the dialer reads the decoded part.
        // Parsing a "tel:" string would cut a USSD code at its first `#`, so
        // *123#4# would reach the dialer as *123.
        Intent(Intent.ACTION_DIAL, Uri.fromParts("tel", number, null))
    }

    fun sms(address: String, body: String?): Intent =
        // `Uri.fromParts` encodes the address into the scheme-specific part, so
        // `+` travels as `%2B` and a `#` as `%23`; the composer reads the
        // decoded part and fills in the typed number. Parsing a "smsto:" string
        // would leave `+` as typed but cut a `#` as a fragment.
        Intent(Intent.ACTION_SENDTO, Uri.fromParts(SMS_SCHEME, address, null)).apply {
            body?.let { putExtra(SMS_BODY, it) }
        }

    fun email(recipients: List<String>, subject: String?, body: String?): Intent =
        Intent(Intent.ACTION_SENDTO, Uri.parse(MAILTO)).apply {
            // The addresses travel as extras, not in the URI, so an addr-spec
            // arrives exactly as the person typed it.
            if (recipients.isNotEmpty()) putExtra(Intent.EXTRA_EMAIL, recipients.toTypedArray())
            subject?.let { putExtra(Intent.EXTRA_SUBJECT, it) }
            body?.let { putExtra(Intent.EXTRA_TEXT, it) }
        }

    fun view(url: String): Intent = Intent(Intent.ACTION_VIEW, Uri.parse(url))

    fun sendText(text: String): Intent = Intent(Intent.ACTION_SEND).apply {
        type = "text/plain"
        putExtra(Intent.EXTRA_TEXT, text)
    }

    fun share(text: String, url: String?): Intent =
        Intent.createChooser(sendText(if (url == null) text else "$text\n$url"), null)

    fun email(uri: String, subject: String?, body: String?): Intent =
        Intent(Intent.ACTION_SENDTO, Uri.parse(uri)).apply {
            subject?.let { putExtra(Intent.EXTRA_SUBJECT, it) }
            body?.let { putExtra(Intent.EXTRA_TEXT, it) }
        }

    fun calendarInsert(
        title: String,
        start: Long,
        end: Long,
        allDay: Boolean,
        location: String?,
        notes: String?,
    ): Intent = Intent(Intent.ACTION_INSERT, CalendarContract.Events.CONTENT_URI).apply {
        putExtra(CalendarContract.Events.TITLE, title)
        putExtra(CalendarContract.EXTRA_EVENT_BEGIN_TIME, start)
        putExtra(CalendarContract.EXTRA_EVENT_END_TIME, end)
        putExtra(CalendarContract.EXTRA_EVENT_ALL_DAY, allDay)
        location?.let { putExtra(CalendarContract.Events.EVENT_LOCATION, it) }
        notes?.let { putExtra(CalendarContract.Events.DESCRIPTION, it) }
    }

    private const val SMS_BODY = "sms_body"
    private const val SMS_SCHEME = "smsto"
    private const val MAILTO = "mailto:"
}
