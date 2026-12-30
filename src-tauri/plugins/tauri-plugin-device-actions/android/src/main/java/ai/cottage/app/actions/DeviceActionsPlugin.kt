package ai.cottage.app.actions

import android.Manifest
import android.app.Activity
import android.app.AlarmManager
import android.app.PendingIntent
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraManager
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.media.AudioManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.BatteryManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.util.Log
import android.view.WindowManager
import app.tauri.annotation.Command
import app.tauri.annotation.Permission
import app.tauri.annotation.PermissionCallback
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import org.json.JSONObject
import java.io.IOException
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import java.util.Locale
import java.util.TimeZone
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

internal const val ERROR_UNAVAILABLE = "unavailable"
internal const val ERROR_PERMISSION_DENIED = "permission-denied"
internal const val ERROR_INVALID = "invalid"
internal const val ERROR_FAILED = "failed"
internal const val ERROR_CANCELLED = "cancelled"

internal const val MESSAGE_INVALID = "That request is not valid."
internal const val MESSAGE_UNAVAILABLE = "No app on this device can do that."
internal const val MESSAGE_FAILED = "That action failed."
internal const val MESSAGE_CANCELLED = "That action was cancelled."

private const val ALIAS_CONTACTS = "contacts"
private const val ALIAS_CALENDAR = "calendar"
private const val ALIAS_NOTIFICATIONS = "notifications"
private const val ALIAS_LOCATION = "location"
private const val CALLBACK_CONTACTS = "afterContactsPermission"
private const val CALLBACK_CALENDAR = "afterCalendarPermission"
private const val CALLBACK_NOTIFICATIONS = "afterNotificationsPermission"
private const val CALLBACK_LOCATION = "afterLocationPermission"

/**
 * The Android half of the device-action bridge.
 *
 * One command, `dispatch`, carries `{ action, args }` and answers with the
 * action's result object (`docs/device-actions.md`). The Rust crate validates
 * the action name; this class validates the payload, asks for the permission an
 * action needs the first time it is used, and hands the OS an intent.
 *
 * Three rules hold everywhere here:
 *
 * - Nothing is sent, dialled or paid by the app. A call opens the dialer, a
 *   message opens a composer, a payment opens the payment app.
 * - Provider and file work runs on one worker thread, never on the main looper,
 *   and the answer is posted back to the main thread.
 * - Logs carry the action name and the failure class only. A message body, a
 *   contact name, a number, a note or the clipboard is never written to logcat.
 */
@TauriPlugin(
    permissions = [
        Permission(alias = ALIAS_CONTACTS, strings = [Manifest.permission.READ_CONTACTS]),
        Permission(alias = ALIAS_CALENDAR, strings = [Manifest.permission.READ_CALENDAR]),
        Permission(
            alias = ALIAS_NOTIFICATIONS,
            strings = [Manifest.permission.POST_NOTIFICATIONS],
        ),
        Permission(
            alias = ALIAS_LOCATION,
            strings = [
                Manifest.permission.ACCESS_COARSE_LOCATION,
                Manifest.permission.ACCESS_FINE_LOCATION,
            ],
        ),
    ],
)
class DeviceActionsPlugin(private val activity: Activity) : Plugin(activity) {
    private val context: Context = activity.applicationContext
    private val notes = NoteStore(context)
    private val queries = DeviceQueries(context)
    private val main = Handler(Looper.getMainLooper())
    private val worker: ExecutorService = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, WORKER_THREAD)
    }
    private var torchCamera: String? = null

    @Command
    fun dispatch(invoke: Invoke) {
        val request = try {
            invoke.getArgs()
        } catch (error: Throwable) {
            Log.w(TAG, "dispatch unreadable: ${error.javaClass.simpleName}")
            invoke.reject(MESSAGE_INVALID, ERROR_INVALID)
            return
        }
        val action = request.optString("action", "")
        val payload = request.optJSONObject("args") ?: JSONObject()
        try {
            when (action) {
                "alarm_set" -> invoke.resolve(setAlarm(payload))
                "timer_start" -> invoke.resolve(startTimer(payload))
                "call_place" -> invoke.resolve(placeCall(payload))
                "message_compose" -> invoke.resolve(composeMessage(payload))
                "email_compose" -> invoke.resolve(composeEmail(payload))
                "contact_find" -> findContacts(invoke, payload)
                "calendar_create" -> invoke.resolve(createEvent(payload))
                "calendar_agenda" -> readAgenda(invoke, payload)
                "navigate" -> invoke.resolve(navigate(payload))
                "share_text" -> invoke.resolve(shareText(payload))
                "clipboard_read" -> invoke.resolve(readClipboard())
                "clipboard_write" -> invoke.resolve(writeClipboard(payload))
                "flashlight_set" -> invoke.resolve(setFlashlight(payload))
                "volume_set" -> invoke.resolve(setVolume(payload))
                "brightness_set" -> invoke.resolve(setBrightness(payload))
                "device_status" -> invoke.resolve(readStatus())
                "time_now" -> invoke.resolve(readTime(payload))
                "location_current" -> readLocation(invoke)
                "note_save" -> saveNote(invoke, payload)
                "note_list" -> listNotes(invoke)
                "payment_upi" -> invoke.resolve(payWithUpi(payload))
                else -> throw ActionFailure.invalid()
            }
        } catch (failure: ActionFailure) {
            reject(invoke, action, failure)
        } catch (error: Throwable) {
            fail(invoke, action, error)
        }
    }

    /**
     * Local-only model and raw OS machine id for the app's own device row.
     * Separate from [dispatch] so no agent device action exposes it; the id is
     * returned once to the Rust shell and never logged here.
     */
    @Command
    fun deviceIdentity(invoke: Invoke) {
        val model = (Build.MODEL ?: "").trim()
        val machineId = try {
            Settings.Secure.getString(
                context.contentResolver,
                Settings.Secure.ANDROID_ID,
            )?.trim().orEmpty()
        } catch (error: Throwable) {
            Log.w(TAG, "device identity unreadable: ${error.javaClass.simpleName}")
            ""
        }
        val body = JSObject()
        body.put("model", if (model.isEmpty()) JSONObject.NULL else model)
        body.put("machineId", if (machineId.isEmpty()) JSONObject.NULL else machineId)
        invoke.resolve(body)
    }

    // Alarm and timer

    private fun setAlarm(payload: JSONObject): JSObject {
        val time = ActionPayload.alarmTime(payload.integer("hour"), payload.integer("minute"))
            ?: throw ActionFailure.invalid("An alarm needs an hour and a minute.")
        open(
            ActionIntents.alarm(
                hour = time[0],
                minute = time[1],
                label = payload.text("label"),
                weekdays = payload.weekdays("days"),
            ),
        )
        return result("scheduled" to true)
    }

    private fun startTimer(payload: JSONObject): JSObject {
        val seconds = ActionPayload.timerSeconds(payload.seconds("seconds"))
            ?: throw ActionFailure.invalid("A timer needs a length between 1 and 86400 seconds.")
        open(ActionIntents.timer(seconds, payload.text("label")))
        return result("scheduled" to true)
    }

    // Surfaces the user completes

    private fun placeCall(payload: JSONObject): JSObject {
        val target = ActionPayload.callTarget(payload.text("number"), payload.text("name"))
            ?: throw ActionFailure.invalid("A call needs a number or a name.")
        // A name alone is not dialable: the dialer opens and the user picks.
        open(ActionIntents.dial((target as? ActionPayload.CallTarget.Number)?.number))
        return result("opened" to true)
    }

    private fun composeMessage(payload: JSONObject): JSObject {
        val body = payload.text("body")
        val recipient = payload.text("recipient")
        val intent = when (payload.text("channel")?.lowercase(Locale.US)) {
            "sms" -> ActionIntents.sms(
                ActionPayload.smsAddress(recipient)
                    ?: throw ActionFailure.invalid("That message recipient is not valid."),
                body,
            )
            "whatsapp" -> ActionIntents.view(
                ActionPayload.whatsappUrl(recipient, body)
                    ?: throw ActionFailure.invalid("WhatsApp needs a number."),
            )
            "telegram" -> when (val target = ActionPayload.telegramTarget(recipient)) {
                is ActionPayload.TelegramTarget.Handle ->
                    ActionIntents.view(ActionPayload.telegramUrl(target.value, body))
                ActionPayload.TelegramTarget.None -> ActionIntents.sendText(body.orEmpty())
                // A recipient that is not a handle is a bad request, not a
                // reason to hand the text to any app that accepts a share.
                ActionPayload.TelegramTarget.Invalid ->
                    throw ActionFailure.invalid("That Telegram handle is not valid.")
            }
            else -> throw ActionFailure.invalid("That message channel is not supported.")
        }
        open(intent)
        return result("opened" to true)
    }

    private fun composeEmail(payload: JSONObject): JSObject {
        val recipients = ActionPayload.emailRecipients(payload.strings("to"))
            ?: throw ActionFailure.invalid("An email address in that payload is not valid.")
        open(ActionIntents.email(recipients, payload.text("subject"), payload.text("body")))
        return result("opened" to true)
    }

    private fun navigate(payload: JSONObject): JSObject {
        val destination = payload.text("destination")
        val route = ActionPayload.navigationUri(destination, payload.text("mode"))
            ?: throw ActionFailure.invalid("Navigation needs a destination.")
        openFirst(
            ActionIntents.view(route),
            ActionIntents.view(ActionPayload.geoUri(destination.orEmpty())),
        )
        return result("opened" to true)
    }

    private fun shareText(payload: JSONObject): JSObject {
        val text = payload.text("text")
            ?: throw ActionFailure.invalid("A share needs text.")
        open(ActionIntents.share(text, payload.text("url")))
        return result("opened" to true)
    }

    // Contacts and calendar

    private fun findContacts(invoke: Invoke, payload: JSONObject) {
        val query = payload.text("query")
            ?: throw ActionFailure.invalid("A contact search needs a name or a number.")
        val limit = ActionPayload.contactLimit(payload.integer("limit"))
        if (!granted(Manifest.permission.READ_CONTACTS)) {
            requestPermissionForAlias(ALIAS_CONTACTS, invoke, CALLBACK_CONTACTS)
            return
        }
        offload(invoke, "contact_find") {
            val rows = try {
                queries.contacts(query, limit)
            } catch (_: SecurityException) {
                throw ActionFailure.denied(MESSAGE_CONTACTS)
            }
            val contacts = JSArray()
            for (row in rows) {
                val contact = JSObject()
                contact.put("id", row.id)
                contact.put("name", row.name)
                contact.put("numbers", JSArray(row.numbers))
                contact.put("emails", JSArray(row.emails))
                contacts.put(contact)
            }
            result("contacts" to contacts)
        }
    }

    @PermissionCallback
    fun afterContactsPermission(invoke: Invoke) = continueAfterPermission(
        invoke = invoke,
        action = "contact_find",
        permission = Manifest.permission.READ_CONTACTS,
        message = MESSAGE_CONTACTS,
    ) { findContacts(it, payloadOf(it)) }

    private fun createEvent(payload: JSONObject): JSObject {
        val title = payload.text("title")
            ?: throw ActionFailure.invalid("An event needs a title.")
        val start = ActionPayload.parseIsoMillis(payload.text("start"))
            ?: throw ActionFailure.invalid("An event needs a valid start time.")
        val allDay = payload.flag("allDay") ?: false
        val end = ActionPayload.parseIsoMillis(payload.text("end"))
            ?: start + if (allDay) DAY_MILLIS else HOUR_MILLIS
        if (end < start) throw ActionFailure.invalid("That event ends before it starts.")
        // The system editor owns the write; the user can still cancel it there.
        open(
            ActionIntents.calendarInsert(
                title = title,
                start = start,
                end = end,
                allDay = allDay,
                location = payload.text("location"),
                notes = payload.text("notes"),
            ),
        )
        return result("created" to true)
    }

    private fun readAgenda(invoke: Invoke, payload: JSONObject) {
        val days = ActionPayload.agendaDays(payload.integer("days"))
            ?: throw ActionFailure.invalid("An agenda needs a number of days.")
        if (!granted(Manifest.permission.READ_CALENDAR)) {
            requestPermissionForAlias(ALIAS_CALENDAR, invoke, CALLBACK_CALENDAR)
            return
        }
        val now = System.currentTimeMillis()
        val until = now + days * DAY_MILLIS
        offload(invoke, "calendar_agenda") {
            val rows = try {
                queries.agenda(now, until)
            } catch (_: SecurityException) {
                throw ActionFailure.denied(MESSAGE_CALENDAR)
            }
            val events = JSArray()
            for (row in rows) {
                val event = JSObject()
                event.put("id", row.id)
                event.put("title", row.title)
                event.put("start", row.start)
                event.put("end", row.end)
                event.put("allDay", row.allDay)
                row.location?.let { event.put("location", it) }
                events.put(event)
            }
            result("events" to events)
        }
    }

    @PermissionCallback
    fun afterCalendarPermission(invoke: Invoke) = continueAfterPermission(
        invoke = invoke,
        action = "calendar_agenda",
        permission = Manifest.permission.READ_CALENDAR,
        message = MESSAGE_CALENDAR,
    ) { readAgenda(it, payloadOf(it)) }

    // Clipboard, torch, sound and screen

    private fun readClipboard(): JSObject {
        val manager = context.getSystemService(ClipboardManager::class.java)
            ?: throw ActionFailure.unavailable("This device has no clipboard.")
        if (!activity.hasWindowFocus()) {
            // Android refuses the read to an app that is not on screen. That is
            // not a refused grant: the user never refused anything.
            throw ActionFailure.failed(MESSAGE_CLIPBOARD)
        }
        val clip = manager.primaryClip
        val text = if (clip == null || clip.itemCount == 0) {
            ""
        } else {
            clip.getItemAt(0).coerceToText(context)?.toString().orEmpty()
        }
        return result("text" to text)
    }

    private fun writeClipboard(payload: JSONObject): JSObject {
        val text = payload.rawText("text")
            ?: throw ActionFailure.invalid("That clipboard write has no text.")
        writeClipboardText(text)
        return result("written" to true)
    }

    private fun writeClipboardText(text: String) {
        val manager = context.getSystemService(ClipboardManager::class.java)
            ?: throw ActionFailure.unavailable("This device has no clipboard.")
        manager.setPrimaryClip(ClipData.newPlainText(CLIP_LABEL, text))
    }

    private fun setFlashlight(payload: JSONObject): JSObject {
        val on = payload.flag("on")
            ?: throw ActionFailure.invalid("A flashlight request needs an on or off.")
        val manager = context.getSystemService(CameraManager::class.java)
            ?: throw ActionFailure.unavailable("This device has no flashlight.")
        val camera = rearCameraWithFlash(manager)
            ?: throw ActionFailure.unavailable("This device has no flashlight.")
        try {
            manager.setTorchMode(camera, on)
        } catch (_: SecurityException) {
            throw ActionFailure.failed(MESSAGE_TORCH)
        } catch (error: Exception) {
            Log.w(TAG, "torch failed: ${error.javaClass.simpleName}")
            throw ActionFailure.failed(MESSAGE_TORCH)
        }
        torchCamera = if (on) camera else null
        return result("on" to on)
    }

    /** The first rear camera that can flash; a front-only device has none. */
    private fun rearCameraWithFlash(manager: CameraManager): String? {
        val cameras = try {
            manager.cameraIdList
        } catch (error: Exception) {
            Log.w(TAG, "camera list failed: ${error.javaClass.simpleName}")
            return null
        }
        for (id in cameras) {
            val characteristics = try {
                manager.getCameraCharacteristics(id)
            } catch (error: Exception) {
                continue
            }
            val flashes = characteristics.get(CameraCharacteristics.FLASH_INFO_AVAILABLE) ?: false
            val facing = characteristics.get(CameraCharacteristics.LENS_FACING)
            if (flashes && facing == CameraCharacteristics.LENS_FACING_BACK) return id
        }
        return null
    }

    /**
     * A torch this plugin lit is turned off when the app leaves the screen, so
     * closing Cottage cannot leave the light on.
     */
    private fun releaseTorch() {
        val camera = torchCamera ?: return
        torchCamera = null
        val manager = context.getSystemService(CameraManager::class.java) ?: return
        try {
            manager.setTorchMode(camera, false)
        } catch (error: Exception) {
            // The camera may be gone already; there is nothing left to release.
            Log.w(TAG, "torch release failed: ${error.javaClass.simpleName}")
        }
    }

    /**
     * Released here, not in `onStop`: `onStop` also fires when the screen
     * locks, and a torch the user asked for must survive that.
     *
     * The no-argument overload is deprecated in favour of the one that takes an
     * `AppCompatActivity`, but that type only exists on this module's compile
     * classpath with the appcompat dependency this module does not carry. The
     * plugin manager calls both overloads.
     */
    @Suppress("OVERRIDE_DEPRECATION")
    override fun onDestroy() {
        restoreBrightness()
        releaseTorch()
        for (task in worker.shutdownNow()) {
            (task as? PendingWork)?.cancel()
        }
    }

    private fun setVolume(payload: JSONObject): JSObject {
        val percent = ActionPayload.percent(payload.integer("percent"))
            ?: throw ActionFailure.invalid("A volume request needs a percentage.")
        val manager = context.getSystemService(AudioManager::class.java)
            ?: throw ActionFailure.unavailable("This device has no audio stream.")
        val max = manager.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
        val index = ActionPayload.volumeIndex(percent, max)
        try {
            manager.setStreamVolume(AudioManager.STREAM_MUSIC, index, 0)
        } catch (error: Exception) {
            Log.w(TAG, "volume failed: ${error.javaClass.simpleName}")
            throw ActionFailure.failed(MESSAGE_VOLUME)
        }
        // The stream rounds to its own steps, so report what it holds now, not
        // the percentage that was asked for.
        val applied = manager.getStreamVolume(AudioManager.STREAM_MUSIC)
        val actual = if (max > 0) Math.round(applied * 100f / max).coerceIn(0, 100) else 0
        return result("percent" to actual)
    }

    private fun setBrightness(payload: JSONObject): JSObject {
        val percent = ActionPayload.percent(payload.integer("percent"))
            ?: throw ActionFailure.invalid("A brightness request needs a percentage.")
        // A window override, not the system setting: it needs no permission, it
        // leaves the rest of the phone alone, and the screen is at the system
        // level again as soon as this window is gone.
        activity.runOnUiThread {
            activity.window.attributes = activity.window.attributes.apply {
                screenBrightness = percent / 100f
            }
        }
        return result("applied" to "window")
    }

    /**
     * A window override must not outlive the window, or the next screen opens
     * dim. The system level is what the phone had before the app asked.
     */
    private fun restoreBrightness() {
        activity.runOnUiThread {
            activity.window.attributes = activity.window.attributes.apply {
                screenBrightness = WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE
            }
        }
    }

    // Time

    private fun readTime(payload: JSONObject): JSObject {
        val now = ZonedDateTime.now(ActionPayload.zone(payload.text("zone")))
        return result(
            "iso" to now.format(DateTimeFormatter.ISO_OFFSET_DATE_TIME),
            "zone" to now.zone.id,
            "epochMillis" to now.toInstant().toEpochMilli(),
        )
    }

    private fun readStatus(): JSObject {
        val status = JSObject()
        status.put("platform", "android")
        status.put("osVersion", Build.VERSION.RELEASE)
        status.put("model", Build.MODEL)
        battery(status)
        status.put("network", network())
        return status
    }

    private fun battery(status: JSObject) {
        val intent = try {
            context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        } catch (error: Exception) {
            Log.w(TAG, "battery failed: ${error.javaClass.simpleName}")
            null
        } ?: return
        val level = intent.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
        val scale = intent.getIntExtra(BatteryManager.EXTRA_SCALE, -1)
        if (level >= 0 && scale > 0) {
            status.put("battery", Math.round(level * 100f / scale))
        }
        val state = intent.getIntExtra(BatteryManager.EXTRA_STATUS, -1)
        if (state != -1) {
            status.put(
                "charging",
                state == BatteryManager.BATTERY_STATUS_CHARGING ||
                    state == BatteryManager.BATTERY_STATUS_FULL,
            )
        }
    }

    private fun network(): String {
        val manager = context.getSystemService(ConnectivityManager::class.java)
            ?: return NETWORK_UNKNOWN
        return try {
            val active = manager.activeNetwork ?: return NETWORK_OFFLINE
            val capabilities = manager.getNetworkCapabilities(active) ?: return NETWORK_OFFLINE
            when {
                capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
                capabilities.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
                else -> NETWORK_UNKNOWN
            }
        } catch (_: SecurityException) {
            // ACCESS_NETWORK_STATE is a normal grant, but a revoked or
            // overridden grant must not turn the status read into a failure.
            NETWORK_UNKNOWN
        }
    }

    // Location

    private fun readLocation(invoke: Invoke) {
        if (!locationGranted()) {
            requestPermissionForAlias(ALIAS_LOCATION, invoke, CALLBACK_LOCATION)
            return
        }
        offload(invoke, "location_current") { locationFix() }
    }

    @PermissionCallback
    fun afterLocationPermission(invoke: Invoke) = continueAfterPermission(
        invoke = invoke,
        action = "location_current",
        // Coarse is the minimum: a precise grant always includes it.
        permission = Manifest.permission.ACCESS_COARSE_LOCATION,
        message = MESSAGE_LOCATION,
    ) { readLocation(it) }

    private fun locationGranted(): Boolean =
        granted(Manifest.permission.ACCESS_COARSE_LOCATION) ||
            granted(Manifest.permission.ACCESS_FINE_LOCATION)

    /**
     * One fix, on the worker thread. A recent cached fix answers at once;
     * otherwise the enabled providers are asked once and the wait is bounded,
     * so a phone without a signal rejects instead of holding the tool call.
     */
    private fun locationFix(): JSObject {
        val manager = context.getSystemService(LocationManager::class.java)
            ?: throw ActionFailure.unavailable("This device has no location service.")
        val providers = LOCATION_PROVIDERS.filter { enabled(manager, it) }
        if (providers.isEmpty()) throw ActionFailure.denied(MESSAGE_LOCATION)

        val cached = providers.mapNotNull { lastKnown(manager, it) }.maxByOrNull { it.time }
        if (cached != null && System.currentTimeMillis() - cached.time <= LOCATION_FRESH_MILLIS) {
            return locationResult(cached)
        }
        val fresh = awaitFix(manager, providers)
        return locationResult(fresh ?: cached ?: throw ActionFailure.failed(MESSAGE_LOCATION_TIMEOUT))
    }

    private fun enabled(manager: LocationManager, provider: String): Boolean = try {
        manager.isProviderEnabled(provider)
    } catch (error: Exception) {
        Log.w(TAG, "location provider failed: ${error.javaClass.simpleName}")
        false
    }

    private fun lastKnown(manager: LocationManager, provider: String): Location? = try {
        manager.getLastKnownLocation(provider)
    } catch (error: Exception) {
        Log.w(TAG, "location cache failed: ${error.javaClass.simpleName}")
        null
    }

    /**
     * Asks every provider at once and waits on the worker thread, never on the
     * main looper. The listener is removed on the way out, fix or timeout.
     */
    @Suppress("DEPRECATION")
    private fun awaitFix(manager: LocationManager, providers: List<String>): Location? {
        val latch = CountDownLatch(1)
        val received = AtomicReference<Location?>(null)
        val listener = object : LocationListener {
            override fun onLocationChanged(location: Location) {
                if (received.compareAndSet(null, location)) latch.countDown()
            }

            // The platform still calls these before API 29, so they are kept.
            override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) = Unit

            override fun onProviderEnabled(provider: String) = Unit

            override fun onProviderDisabled(provider: String) = Unit
        }
        val registered = mutableListOf<String>()
        try {
            for (provider in providers) {
                try {
                    manager.requestLocationUpdates(provider, 0L, 0f, listener, Looper.getMainLooper())
                    registered.add(provider)
                } catch (error: Exception) {
                    Log.w(TAG, "location request failed: ${error.javaClass.simpleName}")
                }
            }
            if (registered.isEmpty()) return null
            latch.await(LOCATION_TIMEOUT_MILLIS, TimeUnit.MILLISECONDS)
            return received.get()
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
            return null
        } finally {
            manager.removeUpdates(listener)
        }
    }

    private fun locationResult(location: Location): JSObject = result(
        "latitude" to location.latitude,
        "longitude" to location.longitude,
        "accuracyMeters" to location.accuracy.toDouble(),
        "fetchedAtIso" to ActionPayload.isoMillis(location.time, TimeZone.getDefault()),
    )

    // Notes

    private fun saveNote(invoke: Invoke, payload: JSONObject) {
        val text = payload.text("text")
            ?: throw ActionFailure.invalid("A note needs text.")
        val remindAtText = payload.text("remindAt")
        val remindAt = remindAtText?.let {
            ActionPayload.parseIsoMillis(it)
                ?: throw ActionFailure.invalid("That reminder time is not valid.")
        }
        if (remindAt != null && remindAt <= System.currentTimeMillis()) {
            throw ActionFailure.invalid("That reminder time is in the past.")
        }
        if (remindAt != null && needsNotificationPermission()) {
            requestPermissionForAlias(ALIAS_NOTIFICATIONS, invoke, CALLBACK_NOTIFICATIONS)
            return
        }

        val entry = NoteEntry(
            id = UUID.randomUUID().toString(),
            text = text,
            createdAt = NoteStore.createdAtText(System.currentTimeMillis()),
            remindAt = remindAt?.let { ActionPayload.isoMillis(it, TimeZone.getDefault()) },
        )
        offload(invoke, "note_save") {
            // The alarm is set before the write so a store failure can take the
            // alarm back with it; a scheduled reminder never points at no note.
            if (remindAt != null) scheduleReminder(entry, remindAt)
            val dropped = try {
                notes.append(entry)
            } catch (error: IOException) {
                if (remindAt != null) cancelReminder(entry.id)
                Log.w(TAG, "note store write failed: ${error.javaClass.simpleName}")
                throw ActionFailure.failed(MESSAGE_NOTE)
            }
            // A note the cap pushed out must not still fire its reminder.
            for (id in dropped) cancelReminder(id)
            result("saved" to true, "id" to entry.id)
        }
    }

    @PermissionCallback
    fun afterNotificationsPermission(invoke: Invoke) = continueAfterPermission(
        invoke = invoke,
        action = "note_save",
        permission = Manifest.permission.POST_NOTIFICATIONS,
        message = MESSAGE_NOTIFICATIONS,
    ) { saveNote(it, payloadOf(it)) }

    private fun listNotes(invoke: Invoke) {
        offload(invoke, "note_list") {
            val stored = JSArray()
            for (note in notes.list()) {
                val json = JSObject()
                json.put("id", note.id)
                json.put("text", note.text)
                json.put("createdAt", note.createdAt)
                note.remindAt?.let { json.put("remindAt", it) }
                stored.put(json)
            }
            result("notes" to stored)
        }
    }

    private fun scheduleReminder(note: NoteEntry, at: Long) {
        val alarms = context.getSystemService(AlarmManager::class.java)
            ?: throw ActionFailure.unavailable("This device has no alarm service.")
        ReminderReceiver.ensureChannel(context)
        // The app holds no exact-alarm special access, so an exact alarm would
        // be refused; the doze-safe alarm is the supported path.
        alarms.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, reminderIntent(note))
    }

    private fun cancelReminder(id: String) {
        val alarms = context.getSystemService(AlarmManager::class.java) ?: return
        val stale = PendingIntent.getBroadcast(
            context,
            id.hashCode(),
            reminderSource(id),
            PendingIntent.FLAG_NO_CREATE or PendingIntent.FLAG_IMMUTABLE,
        ) ?: return
        alarms.cancel(stale)
        stale.cancel()
    }

    private fun reminderIntent(note: NoteEntry): PendingIntent = PendingIntent.getBroadcast(
        context,
        note.id.hashCode(),
        reminderSource(note.id, note.text),
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )

    private fun reminderSource(id: String, text: String = ""): Intent =
        Intent(context, ReminderReceiver::class.java).apply {
            putExtra(ReminderReceiver.EXTRA_NOTE_ID, id)
            putExtra(ReminderReceiver.EXTRA_TEXT, text.take(ReminderReceiver.MAX_TEXT))
        }

    // Payment

    private fun payWithUpi(payload: JSONObject): JSObject {
        val phone = payload.text("phone")
        val vpa = payload.text("vpa")
        val amount = payload.text("amount")
        if (phone != null && vpa == null) {
            // Only the payer's PSP app can resolve a number to a UPI ID. The
            // chooser opens bare: no `pa`, no `am`, and no handle is invented
            // from the number.
            if (ActionPayload.phoneNumber(phone) == null) {
                throw ActionFailure.invalid("That phone number is not valid.")
            }
            if (amount != null) {
                if (!ActionPayload.validAmount(amount)) {
                    throw ActionFailure.invalid("That payment amount is not valid.")
                }
                // The chooser carries no amount, so the payer reads it here.
                writeClipboardText("₹${amount.trim()}")
            }
            open(ActionIntents.view(UPI_CHOOSER))
            return result("opened" to true, "handedOff" to true, "moneySent" to false)
        }
        val uri = ActionPayload.upiUri(vpa, payload.text("name"), amount, payload.text("note"))
            ?: throw ActionFailure.invalid("That payment request is not valid.")
        open(ActionIntents.view(uri))
        return result("opened" to true)
    }

    // Bridge plumbing

    /**
     * Runs provider and file work on the worker thread so the main looper and
     * the bridge stay free, then answers on the main thread. Validation and the
     * permission request have already happened on the calling path.
     */
    private fun offload(invoke: Invoke, action: String, work: () -> JSObject) {
        worker.execute(PendingWork(invoke, action, work))
    }

    /** Answers a request whose permission the user has just decided. */
    private fun continueAfterPermission(
        invoke: Invoke,
        action: String,
        permission: String,
        message: String,
        retry: (Invoke) -> Unit,
    ) {
        if (!granted(permission)) {
            Log.w(TAG, "$action rejected: $ERROR_PERMISSION_DENIED")
            invoke.reject(message, ERROR_PERMISSION_DENIED)
            return
        }
        try {
            retry(invoke)
        } catch (failure: ActionFailure) {
            reject(invoke, action, failure)
        } catch (error: Throwable) {
            fail(invoke, action, error)
        }
    }

    private fun granted(permission: String): Boolean =
        context.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED

    private fun needsNotificationPermission(): Boolean =
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            !granted(Manifest.permission.POST_NOTIFICATIONS)

    private fun payloadOf(invoke: Invoke): JSONObject = try {
        invoke.getArgs().optJSONObject("args") ?: JSONObject()
    } catch (error: Throwable) {
        JSONObject()
    }

    private fun reject(invoke: Invoke, action: String, failure: ActionFailure) {
        Log.w(TAG, "$action rejected: ${failure.code}")
        invoke.reject(failure.message, failure.code)
    }

    private fun fail(invoke: Invoke, action: String, error: Throwable) {
        Log.w(TAG, "$action failed: ${error.javaClass.simpleName}")
        invoke.reject(MESSAGE_FAILED, ERROR_FAILED)
    }

    private fun open(intent: Intent) {
        try {
            activity.startActivity(intent)
        } catch (_: ActivityNotFoundException) {
            throw ActionFailure.unavailable()
        } catch (_: SecurityException) {
            throw ActionFailure.failed()
        }
    }

    /** Tries each surface in turn; only "no app handles it" moves on. */
    private fun openFirst(vararg intents: Intent) {
        for (intent in intents) {
            try {
                open(intent)
                return
            } catch (failure: ActionFailure) {
                if (failure.code != ERROR_UNAVAILABLE) throw failure
            }
        }
        throw ActionFailure.unavailable()
    }

    private fun result(vararg pairs: Pair<String, Any?>): JSObject {
        val json = JSObject()
        for ((key, value) in pairs) json.put(key, value)
        return json
    }

    private fun JSONObject.integer(key: String): Int? = when (val value = opt(key)) {
        is Int -> value
        is Long -> if (value >= Int.MIN_VALUE.toLong() && value <= Int.MAX_VALUE.toLong()) {
            value.toInt()
        } else {
            null
        }
        is Double -> if (value % 1.0 == 0.0 &&
            value >= Int.MIN_VALUE.toDouble() && value <= Int.MAX_VALUE.toDouble()
        ) {
            value.toInt()
        } else {
            null
        }
        else -> null
    }

    private fun JSONObject.seconds(key: String): Long? = when (val value = opt(key)) {
        is Int -> value.toLong()
        is Long -> value
        is Double -> if (value % 1.0 == 0.0) value.toLong() else null
        else -> null
    }

    private fun JSONObject.flag(key: String): Boolean? = when (val value = opt(key)) {
        is Boolean -> value
        else -> null
    }

    private fun JSONObject.text(key: String): String? {
        if (!has(key) || isNull(key)) return null
        return optString(key).takeIf { it.isNotBlank() }
    }

    private fun JSONObject.rawText(key: String): String? {
        if (!has(key) || isNull(key)) return null
        return optString(key)
    }

    private fun JSONObject.strings(key: String): List<String> {
        val array = optJSONArray(key) ?: return emptyList()
        val values = mutableListOf<String>()
        for (index in 0 until array.length()) {
            val value = array.optString(index, "")
            if (value.isNotBlank()) values.add(value)
        }
        return values
    }

    private fun JSONObject.weekdays(key: String): List<Int> {
        val array = optJSONArray(key) ?: return emptyList()
        val values = mutableListOf<Int>()
        for (index in 0 until array.length()) {
            val value = array.opt(index)
            if (value is Number) values.add(value.toInt())
        }
        return ActionPayload.days(values)
    }

    /** What the worker produced, posted back to the main thread. */
    private sealed class Answer {
        class Ok(val value: JSObject) : Answer()
        class Err(val code: String, val message: String) : Answer()

        fun deliver(invoke: Invoke) {
            when (this) {
                is Ok -> invoke.resolve(value)
                is Err -> invoke.reject(message, code)
            }
        }
    }

    /**
     * One queued offload. Kept as a runnable so a shutdown can answer it as
     * cancelled instead of dropping the invoke on the floor.
     */
    private inner class PendingWork(
        private val invoke: Invoke,
        private val action: String,
        private val work: () -> JSObject,
    ) : Runnable {
        override fun run() {
            val answer = try {
                Answer.Ok(work())
            } catch (failure: ActionFailure) {
                Log.w(TAG, "$action rejected: ${failure.code}")
                Answer.Err(failure.code, failure.message.orEmpty())
            } catch (error: Throwable) {
                Log.w(TAG, "$action failed: ${error.javaClass.simpleName}")
                Answer.Err(ERROR_FAILED, MESSAGE_FAILED)
            }
            main.post { answer.deliver(invoke) }
        }

        fun cancel() {
            Log.w(TAG, "$action rejected: $ERROR_CANCELLED")
            invoke.reject(MESSAGE_CANCELLED, ERROR_CANCELLED)
        }
    }

    private companion object {
        const val TAG = "CottageDeviceActions"
        const val WORKER_THREAD = "device-actions-worker"

        const val MESSAGE_CONTACTS = "Contacts access is not allowed for Cottage."
        const val MESSAGE_CALENDAR = "Calendar access is not allowed for Cottage."
        const val MESSAGE_NOTIFICATIONS = "Notifications are not allowed for Cottage."
        const val MESSAGE_VOLUME = "The volume could not be changed."
        const val MESSAGE_TORCH = "The flashlight could not be switched."
        const val MESSAGE_NOTE = "The note could not be saved."
        const val MESSAGE_CLIPBOARD = "The clipboard can only be read while Cottage is on screen."
        const val MESSAGE_LOCATION = "Location is off or not allowed."
        const val MESSAGE_LOCATION_TIMEOUT = "The location fix timed out."

        const val NETWORK_UNKNOWN = "unknown"
        const val NETWORK_OFFLINE = "offline"
        const val UPI_CHOOSER = "upi://pay"

        const val HOUR_MILLIS = 60L * 60L * 1000L
        const val DAY_MILLIS = 24L * HOUR_MILLIS
        const val CLIP_LABEL = "Cottage"

        const val LOCATION_TIMEOUT_MILLIS = 20_000L
        const val LOCATION_FRESH_MILLIS = 120_000L
        val LOCATION_PROVIDERS =
            listOf(LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER)
    }
}

/** A rejection with the contract's code and a sentence safe to show. */
internal class ActionFailure(val code: String, message: String) : Exception(message) {
    companion object {
        fun invalid(message: String = MESSAGE_INVALID) = ActionFailure(ERROR_INVALID, message)
        fun unavailable(message: String = MESSAGE_UNAVAILABLE) =
            ActionFailure(ERROR_UNAVAILABLE, message)
        fun denied(message: String) = ActionFailure(ERROR_PERMISSION_DENIED, message)
        fun failed(message: String = MESSAGE_FAILED) = ActionFailure(ERROR_FAILED, message)
    }
}
