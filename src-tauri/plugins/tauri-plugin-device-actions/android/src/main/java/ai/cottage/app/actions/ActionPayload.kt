package ai.cottage.app.actions

import java.net.URLEncoder
import java.text.ParsePosition
import java.text.SimpleDateFormat
import java.time.DateTimeException
import java.time.ZoneId
import java.util.Date
import java.util.Locale
import java.util.TimeZone

/**
 * Payload validation and URI building for the device-action bridge.
 *
 * The plugin parses JSON and calls the OS; this file decides what is valid and
 * what the OS is asked for. Everything here is pure, so it is tested on the JVM
 * without an emulator. A `null` answer means "this payload cannot work", which
 * the plugin turns into `invalid`.
 *
 * Nothing here logs or copies user content: the strings are handed straight to
 * an intent or dropped.
 */
internal object ActionPayload {
    const val DEFAULT_CONTACTS = 5
    const val MAX_CONTACTS = 20
    const val MAX_AGENDA_DAYS = 60
    const val MAX_NOTES = 200
    const val MIN_TIMER_SECONDS = 1L
    const val MAX_TIMER_SECONDS = 86_400L

    private const val ISO_OUT = "yyyy-MM-dd'T'HH:mm:ssXXX"

    private val ISO_PATTERNS = listOf(
        "yyyy-MM-dd'T'HH:mm:ss.SSSXXX",
        "yyyy-MM-dd'T'HH:mm:ssXXX",
        "yyyy-MM-dd'T'HH:mm:ss.SSS",
        "yyyy-MM-dd'T'HH:mm:ss",
        "yyyy-MM-dd'T'HH:mm",
        "yyyy-MM-dd",
    )
    private val AMOUNT = Regex("""\d{1,9}(\.\d{1,2})?""")
    private val PHONE = Regex("""\+?[0-9]{10,15}""")
    private val VPA = Regex("""[A-Za-z0-9._-]+@[A-Za-z]+""")
    private val CALL_NUMBER = Regex("""[+*#0-9;,]+""")
    private val EMAIL = Regex("""[^@\s,;]+@[^@\s,;]+""")

    /** A dial target: a number to pre-fill, or the dialer with nothing. */
    sealed class CallTarget {
        data class Number(val number: String) : CallTarget()
        object Dialer : CallTarget()
    }

    /** What a Telegram request means: a chat handle, a plain share, or junk. */
    sealed class TelegramTarget {
        data class Handle(val value: String) : TelegramTarget()
        object None : TelegramTarget()
        object Invalid : TelegramTarget()
    }

    fun alarmTime(hour: Int?, minute: Int?): IntArray? {
        if (hour == null || minute == null) return null
        if (hour !in 0..23 || minute !in 0..59) return null
        return intArrayOf(hour, minute)
    }

    fun timerSeconds(seconds: Long?): Long? =
        seconds?.takeIf { it in MIN_TIMER_SECONDS..MAX_TIMER_SECONDS }

    fun percent(value: Int?): Int? = value?.coerceIn(0, 100)

    /**
     * The zone to answer a clock read in. A name the phone does not know falls
     * back to the device zone: reading the time must never fail over a label.
     */
    fun zone(name: String?): ZoneId {
        val requested = name?.trim().orEmpty()
        if (requested.isEmpty()) return ZoneId.systemDefault()
        return try {
            ZoneId.of(requested)
        } catch (_: DateTimeException) {
            ZoneId.systemDefault()
        }
    }

    /** Maps a percentage onto the stream's own step count. */
    fun volumeIndex(percent: Int, max: Int): Int {
        if (max <= 0) return 0
        return ((percent * max + 50) / 100).coerceIn(0, max)
    }

    fun contactLimit(limit: Int?): Int = (limit ?: DEFAULT_CONTACTS).coerceIn(1, MAX_CONTACTS)

    /** Weekdays use the wire format: 1 is Monday and 7 is Sunday (ISO 8601). */
    fun days(values: List<Int>?): List<Int> =
        values.orEmpty().filter { it in 1..7 }.distinct().sorted()

    /** ISO weekday (1 Monday … 7 Sunday) to a `java.util.Calendar` day of week. */
    fun calendarWeekday(isoDay: Int): Int = if (isoDay == 7) 1 else isoDay + 1

    fun agendaDays(days: Int?): Int? = days?.coerceIn(1, MAX_AGENDA_DAYS)

    fun callTarget(number: String?, name: String?): CallTarget? {
        val dialable = dialableNumber(number)
        if (dialable != null) return CallTarget.Number(dialable)
        if (!name.isNullOrBlank()) return CallTarget.Dialer
        return null
    }

    /** A dial string with formatting removed, or `null` when it is not dialable. */
    fun dialableNumber(raw: String?): String? {
        val number = raw?.trim().orEmpty()
        if (number.isEmpty()) return null
        val compact = number.filter { it != ' ' && it != '-' && it != '(' && it != ')' && it != '.' }
        if (!CALL_NUMBER.matches(compact)) return null
        if (compact.none { it.isDigit() }) return null
        return compact
    }

    /** The `smsto:` address: empty when the user picks, `null` when unusable. */
    fun smsAddress(recipient: String?): String? {
        val entered = recipient?.trim().orEmpty()
        if (entered.isEmpty()) return ""
        return dialableNumber(entered)
    }

    fun whatsappUrl(recipient: String?, body: String?): String? {
        val digits = recipient.orEmpty().filter { it.isDigit() }
        if (digits.isEmpty()) return null
        if (body.isNullOrEmpty()) return "https://wa.me/$digits"
        return "https://wa.me/$digits?text=${encode(body)}"
    }

    /**
     * A recipient that is present but is not a handle is junk, not a request
     * to share somewhere else: the caller must reject it.
     */
    fun telegramTarget(recipient: String?): TelegramTarget {
        val handle = telegramHandle(recipient)
        if (handle != null) return TelegramTarget.Handle(handle)
        return if (recipient.isNullOrBlank()) TelegramTarget.None else TelegramTarget.Invalid
    }

    fun telegramHandle(recipient: String?): String? {
        val raw = recipient?.trim().orEmpty()
        val handle = raw
            .removePrefix("https://t.me/")
            .removePrefix("http://t.me/")
            .removePrefix("t.me/")
            .removePrefix("@")
        if (handle.isEmpty()) return null
        if (handle.any { !it.isLetterOrDigit() && it != '_' }) return null
        return handle
    }

    fun telegramUrl(handle: String, body: String?): String =
        if (body.isNullOrEmpty()) {
            "https://t.me/$handle"
        } else {
            "https://t.me/$handle?text=${encode(body)}"
        }

    /**
     * The bare addresses the composer receives. They are never percent-encoded:
     * an addr-spec keeps its `@`, and a plus-tagged address keeps its `+`.
     */
    fun emailRecipients(to: List<String>?): List<String>? {
        val recipients = to.orEmpty().map { it.trim() }.filter { it.isNotEmpty() }
        if (recipients.any { !EMAIL.matches(it) }) return null
        return recipients
    }

    fun navigationUri(destination: String?, mode: String?): String? {
        val target = destination?.trim().orEmpty()
        if (target.isEmpty()) return null
        val flag = when (mode?.trim()?.lowercase(Locale.US)) {
            "walk" -> "w"
            "transit" -> "r"
            else -> "d"
        }
        return "google.navigation:q=${encode(target)}&mode=$flag"
    }

    fun geoUri(destination: String): String = "geo:0,0?q=${encode(destination.trim())}"

    /**
     * A payee phone number, 10 to 15 digits with an optional leading plus. It
     * is only handed to the payment app: no UPI ID is derived from it here.
     */
    fun phoneNumber(raw: String?): String? {
        val value = raw?.trim().orEmpty()
        return value.takeIf { PHONE.matches(it) }
    }

    /** True when a payment amount is a plain rupee value the app can read. */
    fun validAmount(raw: String): Boolean = AMOUNT.matches(raw.trim())

    fun upiUri(vpa: String?, name: String?, amount: String?, note: String?): String? {
        val address = vpa?.trim().orEmpty()
        if (address.isEmpty()) return "upi://pay"
        // The address is a literal handle: payment apps match it, so it is
        // validated and passed through rather than percent-encoded.
        if (!VPA.matches(address)) return null
        val value = amount?.trim().orEmpty()
        if (value.isNotEmpty() && !AMOUNT.matches(value)) return null

        val params = mutableListOf("pa=$address")
        name?.trim()?.takeIf { it.isNotEmpty() }?.let { params.add("pn=${encode(it)}") }
        if (value.isNotEmpty()) params.add("am=$value")
        note?.trim()?.takeIf { it.isNotEmpty() }?.let { params.add("tn=${encode(it)}") }
        return "upi://pay?" + params.joinToString("&")
    }

    /** Percent-encodes a query value. A space is `%20`, never `+`. */
    fun encode(value: String): String =
        URLEncoder.encode(value, "UTF-8").replace("+", "%20")

    /** Parses an ISO 8601 timestamp with an offset, or a local time without one. */
    fun parseIsoMillis(text: String?): Long? {
        val value = text?.trim().orEmpty()
        if (value.isEmpty()) return null
        for (pattern in ISO_PATTERNS) {
            val format = SimpleDateFormat(pattern, Locale.US)
            format.isLenient = false
            val position = ParsePosition(0)
            val parsed = format.parse(value, position) ?: continue
            if (position.index != value.length) continue
            return parsed.time
        }
        return null
    }

    fun isoMillis(millis: Long, zone: TimeZone): String =
        SimpleDateFormat(ISO_OUT, Locale.US).apply { timeZone = zone }.format(Date(millis))

    /** Newest first. */
    fun orderNotes(notes: List<NoteEntry>): List<NoteEntry> =
        notes.sortedWith(compareByDescending { parseIsoMillis(it.createdAt) ?: 0L })

    /** Newest first, capped at the store's limit: the oldest notes fall away. */
    fun trimNotes(notes: List<NoteEntry>): List<NoteEntry> = orderNotes(notes).take(MAX_NOTES)
}

/** One note as the app keeps it. `remindAt` is an ISO timestamp or absent. */
internal data class NoteEntry(
    val id: String,
    val text: String,
    val createdAt: String,
    val remindAt: String?,
)
