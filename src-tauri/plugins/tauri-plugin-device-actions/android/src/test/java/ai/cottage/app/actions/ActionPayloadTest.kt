package ai.cottage.app.actions

import java.time.ZoneId
import java.util.Calendar
import java.util.TimeZone
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ActionPayloadTest {
    @Test
    fun alarmAcceptsTheWholeDay() {
        assertEquals(0, ActionPayload.alarmTime(0, 0)!![0])
        assertEquals(59, ActionPayload.alarmTime(23, 59)!![1])
    }
    @Test
    fun alarmRejectsImpossibleTimes() {
        assertNull(ActionPayload.alarmTime(24, 0))
        assertNull(ActionPayload.alarmTime(-1, 0))
        assertNull(ActionPayload.alarmTime(12, 60))
        assertNull(ActionPayload.alarmTime(null, 30))
    }
    @Test
    fun timerAcceptsOneSecondToOneDay() {
        assertEquals(1L, ActionPayload.timerSeconds(1))
        assertEquals(86_400L, ActionPayload.timerSeconds(86_400))
        assertNull(ActionPayload.timerSeconds(0))
        assertNull(ActionPayload.timerSeconds(86_401))
        assertNull(ActionPayload.timerSeconds(null))
    }
    @Test
    fun percentClampsAndKeepsTheEdges() {
        assertEquals(0, ActionPayload.percent(-5))
        assertEquals(100, ActionPayload.percent(150))
        assertEquals(40, ActionPayload.percent(40))
        assertNull(ActionPayload.percent(null))
    }
    @Test
    fun zoneFallsBackToTheDeviceZone() {
        // A clock read answers in the zone asked for, and never fails because
        // the planner sent a name this phone does not know.
        assertEquals(ZoneId.of("Asia/Kolkata"), ActionPayload.zone("Asia/Kolkata"))
        assertEquals(ZoneId.of("Asia/Kolkata"), ActionPayload.zone(" Asia/Kolkata "))
        assertEquals(ZoneId.systemDefault(), ActionPayload.zone(null))
        assertEquals(ZoneId.systemDefault(), ActionPayload.zone("  "))
        assertEquals(ZoneId.systemDefault(), ActionPayload.zone("Not/AZone"))
    }
    @Test
    fun volumeIndexMapsPercentOntoTheStreamSteps() {
        assertEquals(0, ActionPayload.volumeIndex(0, 15))
        assertEquals(15, ActionPayload.volumeIndex(100, 15))
        assertEquals(8, ActionPayload.volumeIndex(50, 15))
        assertEquals(0, ActionPayload.volumeIndex(50, 0))
    }
    @Test
    fun limitsAreClampedToTheContract() {
        assertEquals(ActionPayload.DEFAULT_CONTACTS, ActionPayload.contactLimit(null))
        assertEquals(ActionPayload.MAX_CONTACTS, ActionPayload.contactLimit(500))
        assertEquals(1, ActionPayload.contactLimit(0))
        assertEquals(60, ActionPayload.agendaDays(365))
        assertEquals(1, ActionPayload.agendaDays(-3))
        assertNull(ActionPayload.agendaDays(null))
    }
    @Test
    fun daysKeepOnlyWireWeekdays() {
        assertEquals(listOf(1, 3, 7), ActionPayload.days(listOf(1, 7, 0, 8, 3, 3)))
        assertEquals(emptyList<Int>(), ActionPayload.days(null))
    }
    @Test
    fun weekdayMapsIsoOntoCalendar() {
        assertEquals(Calendar.MONDAY, ActionPayload.calendarWeekday(1))
        assertEquals(Calendar.FRIDAY, ActionPayload.calendarWeekday(5))
        assertEquals(Calendar.SUNDAY, ActionPayload.calendarWeekday(7))
    }
    @Test
    fun numberTargetDialsTheFormattingStripped() {
        val target = ActionPayload.callTarget("+1 (415) 555-0100", null)
        assertTrue(target is ActionPayload.CallTarget.Number)
        assertEquals("+14155550100", (target as ActionPayload.CallTarget.Number).number)
    }
    @Test
    fun dialStringKeepsEverythingIncludingTheHash() {
        // The dialer receives this through Uri.fromParts, so `#` is part of the
        // number: a USSD code must not be cut at its first fragment marker.
        assertEquals("*123#4#", ActionPayload.dialableNumber("*123#4#"))
        assertEquals("*123#4#;5", ActionPayload.dialableNumber("*123#4#;5"))
        assertEquals("611", ActionPayload.dialableNumber("611"))
        assertNull(ActionPayload.dialableNumber("*#"))
    }
    @Test
    fun nameTargetOpensTheDialer() {
        assertTrue(ActionPayload.callTarget(null, "Sam") is ActionPayload.CallTarget.Dialer)
    }
    @Test
    fun noTargetIsInvalid() {
        assertNull(ActionPayload.callTarget(null, null))
        assertNull(ActionPayload.callTarget("", " "))
        assertNull(ActionPayload.callTarget("not a number", null))
    }
    @Test
    fun smsRecipientKeepsThePlusAndThePauseCharacters() {
        // This is the exact scheme-specific part handed to
        // Uri.fromParts("smsto", …): the plus stays a plus, and a `#` is not a
        // fragment marker here.
        assertEquals("+14155550100", ActionPayload.smsAddress("+1 415 555 0100"))
        assertEquals("+14155550100;1234", ActionPayload.smsAddress("+14155550100;1234"))
        assertEquals("*123#4#", ActionPayload.smsAddress("*123#4#"))
        assertEquals("", ActionPayload.smsAddress(null))
        assertNull(ActionPayload.smsAddress("nobody"))
    }
    @Test
    fun whatsappNeedsDigits() {
        assertNull(ActionPayload.whatsappUrl(null, "hi"))
        assertEquals(
            "https://wa.me/14155550100?text=on%20my%20way",
            ActionPayload.whatsappUrl("+1 415 555 0100", "on my way"),
        )
        assertEquals(
            "https://wa.me/14155550100",
            ActionPayload.whatsappUrl("+14155550100", null),
        )
    }
    @Test
    fun telegramHandleStripsTheWaysItArrives() {
        assertEquals("sam", ActionPayload.telegramHandle("@sam"))
        assertEquals("sam", ActionPayload.telegramHandle("https://t.me/sam"))
        assertEquals("sam", ActionPayload.telegramHandle("t.me/sam"))
        assertEquals("sam_2", ActionPayload.telegramHandle("sam_2"))
        assertNull(ActionPayload.telegramHandle("sam smith"))
        assertNull(ActionPayload.telegramHandle(null))
    }
    @Test
    fun telegramRecipientDecidesBetweenChatShareAndRejection() {
        assertTrue(
            ActionPayload.telegramTarget("@sam") is ActionPayload.TelegramTarget.Handle,
        )
        assertEquals(
            "sam",
            (ActionPayload.telegramTarget("@sam") as ActionPayload.TelegramTarget.Handle).value,
        )
        assertTrue(ActionPayload.telegramTarget(null) is ActionPayload.TelegramTarget.None)
        assertTrue(ActionPayload.telegramTarget("  ") is ActionPayload.TelegramTarget.None)
        // A recipient that is present but unusable must be rejected, not turned
        // into a bare share sheet.
        assertTrue(
            ActionPayload.telegramTarget("sam smith") is ActionPayload.TelegramTarget.Invalid,
        )
        assertTrue(
            ActionPayload.telegramTarget("s@m") is ActionPayload.TelegramTarget.Invalid,
        )
    }
    @Test
    fun telegramUrlCarriesTheBody() {
        assertEquals("https://t.me/sam", ActionPayload.telegramUrl("sam", null))
        assertEquals(
            "https://t.me/sam?text=on%20my%20way",
            ActionPayload.telegramUrl("sam", "on my way"),
        )
    }
    @Test
    fun emailRecipientsStayBareForTheExtra() {
        // These strings go into Intent.EXTRA_EMAIL unchanged, so the composer
        // sees the address the person typed: no %40, no %2B.
        assertEquals(
            listOf("sam@example.com", "kim@example.com"),
            ActionPayload.emailRecipients(listOf("sam@example.com", " kim@example.com ")),
        )
        assertEquals(
            listOf("sam+lists@example.com"),
            ActionPayload.emailRecipients(listOf("sam+lists@example.com")),
        )
        assertEquals(emptyList<String>(), ActionPayload.emailRecipients(null))
        assertNull(ActionPayload.emailRecipients(listOf("sam")))
        assertNull(ActionPayload.emailRecipients(listOf("sam@example.com,dana@example.com")))
    }
    @Test
    fun navigationUsesTheModeFlag() {
        assertEquals(
            "google.navigation:q=San%20Francisco%20Airport&mode=d",
            ActionPayload.navigationUri(" San Francisco Airport ", "drive"),
        )
        assertEquals(
            "google.navigation:q=SFO&mode=w",
            ActionPayload.navigationUri("SFO", "walk"),
        )
        assertEquals(
            "google.navigation:q=SFO&mode=r",
            ActionPayload.navigationUri("SFO", "transit"),
        )
        assertEquals(
            "google.navigation:q=SFO&mode=d",
            ActionPayload.navigationUri("SFO", "fly"),
        )
        assertNull(ActionPayload.navigationUri(" ", "drive"))
    }
    @Test
    fun geoIsASearchUri() {
        assertEquals("geo:0,0?q=Blue%20Bottle", ActionPayload.geoUri(" Blue Bottle "))
    }
    @Test
    fun upiBuildsThePaymentUri() {
        assertEquals(
            "upi://pay?pa=sam@bank&pn=Sam&am=250.00&tn=Dinner",
            ActionPayload.upiUri("sam@bank", "Sam", "250.00", "Dinner"),
        )
        assertEquals(
            "upi://pay?pa=sam@bank",
            ActionPayload.upiUri("sam@bank", null, null, null),
        )
    }
    @Test
    fun upiWithoutAnAddressOpensTheChooser() {
        assertEquals("upi://pay", ActionPayload.upiUri(null, "Sam", "250", "Dinner"))
    }
    @Test
    fun upiRejectsABrokenAmount() {
        assertNull(ActionPayload.upiUri("sam@bank", null, "250.999", null))
        assertNull(ActionPayload.upiUri("sam@bank", null, "two fifty", null))
        assertNull(ActionPayload.upiUri("not an address", null, "250", null))
    }
    @Test
    fun phoneNumberIsTenToFifteenDigits() {
        assertEquals("9876543210", ActionPayload.phoneNumber("9876543210"))
        assertEquals("+919876543210", ActionPayload.phoneNumber(" +919876543210 "))
        assertEquals("123456789012345", ActionPayload.phoneNumber("123456789012345"))
        assertNull(ActionPayload.phoneNumber("987654321"))
        assertNull(ActionPayload.phoneNumber("1234567890123456"))
        assertNull(ActionPayload.phoneNumber("+91 98765 43210"))
        assertNull(ActionPayload.phoneNumber("sam@bank"))
        assertNull(ActionPayload.phoneNumber(null))
    }
    @Test
    fun amountIsValidatedBeforeItReachesTheClipboard() {
        assertTrue(ActionPayload.validAmount("250"))
        assertTrue(ActionPayload.validAmount(" 250.00 "))
        assertFalse(ActionPayload.validAmount("250.999"))
        assertFalse(ActionPayload.validAmount("two fifty"))
        assertFalse(ActionPayload.validAmount(""))
    }
    @Test
    fun encodeNeverWritesAPlusForASpace() {
        assertEquals("a%20b%26c%2Fd", ActionPayload.encode("a b&c/d"))
    }
    @Test
    fun isoParsesAnOffsetAndKeepsTheInstant() {
        val utc = ActionPayload.parseIsoMillis("2026-12-08T10:00:00Z")
        val offset = ActionPayload.parseIsoMillis("2026-12-08T15:30:00+05:30")
        assertEquals(utc, offset)
        assertNull(ActionPayload.parseIsoMillis("tomorrow"))
        assertNull(ActionPayload.parseIsoMillis(""))
        assertNull(ActionPayload.parseIsoMillis(null))
    }
    @Test
    fun isoFormatsWithAnOffset() {
        val millis = ActionPayload.parseIsoMillis("2026-12-08T10:00:00Z")!!
        assertEquals("2026-12-08T10:00:00Z", ActionPayload.isoMillis(millis, TimeZone.getTimeZone("UTC")))
        assertEquals(
            "2026-12-08T15:30:00+05:30",
            ActionPayload.isoMillis(millis, TimeZone.getTimeZone("GMT+05:30")),
        )
    }
    @Test
    fun localTimeWithoutAnOffsetParses() {
        assertTrue(ActionPayload.parseIsoMillis("2026-12-08T10:00") != null)
        assertTrue(ActionPayload.parseIsoMillis("2026-12-08") != null)
    }
    @Test
    fun notesKeepTheNewestTwoHundred() {
        val notes = (0 until 205).map { index ->
            NoteEntry(
                id = "note-$index",
                text = "text",
                createdAt = ActionPayload.isoMillis(
                    1_800_000_000_000L + index * 60_000L,
                    TimeZone.getTimeZone("UTC"),
                ),
                remindAt = null,
            )
        }
        val trimmed = ActionPayload.trimNotes(notes)
        assertEquals(ActionPayload.MAX_NOTES, trimmed.size)
        assertEquals("note-204", trimmed.first().id)
        assertEquals("note-5", trimmed.last().id)
    }
    @Test
    fun notesSortByInstantNotByText() {
        val earlier = NoteEntry("a", "text", "2026-12-08T02:00:00Z", null)
        val later = NoteEntry("b", "text", "2026-12-08T10:00:00+05:30", null)
        assertEquals(listOf("b", "a"), ActionPayload.trimNotes(listOf(earlier, later)).map { it.id })
    }
    @Test
    fun anUnreadableNoteTimeSortsLast() {
        val broken = NoteEntry("a", "text", "not a time", null)
        val whole = NoteEntry("b", "text", "2026-12-08T02:00:00Z", null)
        assertEquals(listOf("b", "a"), ActionPayload.trimNotes(listOf(broken, whole)).map { it.id })
    }
    @Test
    fun callNumberIsNotDialableWithoutADigit() {
        assertNull(ActionPayload.dialableNumber("+*#"))
        assertNull(ActionPayload.dialableNumber(null))
        assertFalse(ActionPayload.dialableNumber("911")!!.isEmpty())
    }
}
