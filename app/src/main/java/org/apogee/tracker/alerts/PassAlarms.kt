package org.apogee.tracker.alerts

import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import org.apogee.tracker.MainActivity
import org.apogee.tracker.R
import org.json.JSONArray
import org.json.JSONObject
import kotlin.math.roundToInt

/**
 * Pass alerts.
 *
 * This is the one thing a phone does that the station cannot: put a satellite
 * in your pocket and tap you on the shoulder a few minutes before it rises.
 *
 * Alarms are exact, because "some time in the next fifteen minutes" is useless
 * for an event that lasts six -- and they are re-armed from a stored schedule
 * on boot, because the alarm queue does not survive a restart.
 */
object PassAlarms {

    const val CHANNEL_ID = "passes"
    private const val TAG = "apogee.alerts"
    private const val PREFS = "apogee_alerts"
    private const val K_SCHEDULE = "schedule"

    fun ensureChannel(context: Context) {
        val nm = context.getSystemService(NotificationManager::class.java) ?: return
        if (nm.getNotificationChannel(CHANNEL_ID) != null) return
        val channel = NotificationChannel(
            CHANNEL_ID,
            context.getString(R.string.channel_passes),
            NotificationManager.IMPORTANCE_HIGH
        ).apply {
            description = context.getString(R.string.channel_passes_desc)
            enableVibration(true)
            setShowBadge(true)
        }
        nm.createNotificationChannel(channel)
    }

    /**
     * Replace the whole alert schedule.
     *
     * `entries` is the JSON the web layer builds from the pass table: each has
     * norad_id, name, aos_ms and max_el. Replacing wholesale rather than
     * merging is deliberate -- passes are recomputed whenever the observer or
     * the catalogue changes, and a stale alarm for a pass that no longer exists
     * is worse than no alarm.
     */
    fun replaceSchedule(context: Context, entries: JSONArray, leadMinutes: Int) {
        cancelAll(context)
        ensureChannel(context)
        val am = context.getSystemService(AlarmManager::class.java) ?: return
        val now = System.currentTimeMillis()
        val kept = JSONArray()

        for (i in 0 until entries.length()) {
            val e = entries.optJSONObject(i) ?: continue
            val aos = e.optLong("aos_ms")
            val fireAt = aos - leadMinutes * 60_000L
            if (fireAt <= now + 5_000L) continue        // already too late to warn
            if (kept.length() >= MAX_ALARMS) break

            val id = (i + 1)
            val intent = Intent(context, PassAlarmReceiver::class.java).apply {
                putExtra("norad_id", e.optInt("norad_id"))
                putExtra("name", e.optString("name"))
                putExtra("aos_ms", aos)
                putExtra("max_el", e.optDouble("max_el", 0.0))
                putExtra("lead", leadMinutes)
            }
            val pi = PendingIntent.getBroadcast(
                context, id, intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            try {
                if (canScheduleExact(context, am)) {
                    am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, fireAt, pi)
                } else {
                    // Without the exact-alarm permission the OS may slide this
                    // by several minutes. Still worth setting -- a late warning
                    // for a six-minute pass is better than none -- and the UI
                    // says the permission is missing rather than pretending.
                    am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, fireAt, pi)
                }
                kept.put(e.put("_alarm_id", id))
            } catch (e2: SecurityException) {
                Log.w(TAG, "cannot schedule alarm", e2)
                break
            }
        }
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putString(K_SCHEDULE, JSONObject()
                .put("lead", leadMinutes).put("entries", kept).toString())
            .apply()
    }

    fun canScheduleExact(context: Context, am: AlarmManager? = null): Boolean {
        val mgr = am ?: context.getSystemService(AlarmManager::class.java) ?: return false
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) mgr.canScheduleExactAlarms()
        else true
    }

    fun cancelAll(context: Context) {
        val am = context.getSystemService(AlarmManager::class.java) ?: return
        val stored = storedSchedule(context) ?: return
        val entries = stored.optJSONArray("entries") ?: return
        for (i in 0 until entries.length()) {
            val id = entries.optJSONObject(i)?.optInt("_alarm_id") ?: continue
            val pi = PendingIntent.getBroadcast(
                context, id, Intent(context, PassAlarmReceiver::class.java),
                PendingIntent.FLAG_NO_CREATE or PendingIntent.FLAG_IMMUTABLE
            )
            if (pi != null) {
                am.cancel(pi)
                pi.cancel()
            }
        }
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .remove(K_SCHEDULE).apply()
    }

    fun storedSchedule(context: Context): JSONObject? = try {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .getString(K_SCHEDULE, null)?.let { JSONObject(it) }
    } catch (_: Exception) {
        null
    }

    fun scheduledCount(context: Context): Int =
        storedSchedule(context)?.optJSONArray("entries")?.length() ?: 0

    /** Re-arm whatever is still in the future. Used after a reboot. */
    fun rearm(context: Context) {
        val stored = storedSchedule(context) ?: return
        val entries = stored.optJSONArray("entries") ?: return
        replaceSchedule(context, entries, stored.optInt("lead", 10))
    }

    fun notifyPass(context: Context, noradId: Int, name: String, aosMs: Long, maxEl: Double) {
        ensureChannel(context)
        val minutes = ((aosMs - System.currentTimeMillis()) / 60_000.0).roundToInt()
        val open = PendingIntent.getActivity(
            context, noradId,
            Intent(context, MainActivity::class.java)
                .putExtra("focus_norad", noradId)
                .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val when1 = if (minutes <= 0) "now" else "in $minutes min"
        val notification: Notification = NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle("$name rises $when1")
            .setContentText("Peak elevation ${maxEl.roundToInt()}° — tap for the sky view")
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_ALARM)
            .setAutoCancel(true)
            .setContentIntent(open)
            .build()

        if (ContextCompat.checkSelfPermission(
                context, android.Manifest.permission.POST_NOTIFICATIONS
            ) == android.content.pm.PackageManager.PERMISSION_GRANTED ||
            Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU
        ) {
            context.getSystemService(NotificationManager::class.java)
                ?.notify(noradId, notification)
        }
    }

    private const val MAX_ALARMS = 24
}

class PassAlarmReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        PassAlarms.notifyPass(
            context,
            intent.getIntExtra("norad_id", 0),
            intent.getStringExtra("name") ?: "Satellite",
            intent.getLongExtra("aos_ms", System.currentTimeMillis()),
            intent.getDoubleExtra("max_el", 0.0),
        )
    }
}

class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == Intent.ACTION_BOOT_COMPLETED) PassAlarms.rearm(context)
    }
}
