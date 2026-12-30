package ai.cottage.app.actions

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.util.Log

/**
 * Posts the local notification a note with `remindAt` asked for.
 *
 * The plugin registers it in the module manifest as not exported and schedules
 * it with an alarm; nothing here leaves the device. The note text travels in
 * the intent because the receiver runs without the activity, and it is written
 * nowhere else.
 */
class ReminderReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val id = intent.getStringExtra(EXTRA_NOTE_ID) ?: return
        val text = intent.getStringExtra(EXTRA_TEXT).orEmpty()
        if (!canNotify(context)) {
            Log.w(TAG, "reminder skipped: notifications are not allowed")
            return
        }
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        ensureChannel(context)
        manager.notify(id.hashCode(), notification(context, id, text))
    }

    private fun canNotify(context: Context): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return true
        return context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED
    }

    private fun notification(context: Context, id: String, text: String): Notification {
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        val launch = context.packageManager.getLaunchIntentForPackage(context.packageName)
        val tap = launch?.let { PendingIntent.getActivity(context, id.hashCode(), it, flags) }
        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(context, CHANNEL_ID)
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(context)
        }
        builder
            .setSmallIcon(android.R.drawable.ic_popup_reminder)
            .setContentTitle(context.getString(R.string.device_note_reminder))
            .setContentText(text.take(MAX_TEXT))
            .setStyle(Notification.BigTextStyle().bigText(text.take(MAX_TEXT)))
            .setAutoCancel(true)
        if (tap != null) builder.setContentIntent(tap)
        return builder.build()
    }

    companion object {
        const val EXTRA_NOTE_ID = "ai.cottage.app.actions.NOTE_ID"
        const val EXTRA_TEXT = "ai.cottage.app.actions.NOTE_TEXT"
        private const val TAG = "CottageDeviceActions"
        private const val CHANNEL_ID = "device-notes"
        const val MAX_TEXT = 400

        /**
         * The channel is created where the reminder is scheduled, so the user
         * sees the reminder category in settings before the first one fires.
         */
        fun ensureChannel(context: Context) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
            val manager = context.getSystemService(NotificationManager::class.java) ?: return
            if (manager.getNotificationChannel(CHANNEL_ID) != null) return
            manager.createNotificationChannel(
                NotificationChannel(
                    CHANNEL_ID,
                    context.getString(R.string.device_note_channel),
                    NotificationManager.IMPORTANCE_DEFAULT,
                ),
            )
        }
    }
}
