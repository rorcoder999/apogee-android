package org.apogee.tracker.widget

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context
import android.content.Intent
import android.view.View
import android.widget.RemoteViews
import org.apogee.tracker.MainActivity
import org.apogee.tracker.R
import org.json.JSONArray
import org.json.JSONObject
import kotlin.math.roundToInt

/**
 * The next pass, on the home screen.
 *
 * A widget cannot run the propagator: it has no WebView, no worker, and a few
 * milliseconds of RemoteViews inflation to work with. So it does not compute
 * anything. The app publishes its already-computed schedule here whenever the
 * pass search finishes, and the widget renders whichever entry is next.
 *
 * The countdown is a `Chronometer` in count-down mode rather than a string this
 * code refreshes. That matters more than it sounds: a widget that updates by
 * being woken costs a wakeup per tick and Android will not grant one per
 * second, so a hand-rolled countdown on a home screen is always either stale or
 * expensive. The platform ticks a Chronometer for free.
 */
class PassWidget : AppWidgetProvider() {

    override fun onUpdate(
        context: Context, manager: AppWidgetManager, ids: IntArray,
    ) {
        for (id in ids) render(context, manager, id)
    }

    override fun onReceive(context: Context, intent: Intent) {
        super.onReceive(context, intent)
        if (intent.action == ACTION_REFRESH) refreshAll(context)
    }

    companion object {
        const val ACTION_REFRESH = "org.apogee.tracker.WIDGET_REFRESH"
        private const val PREFS = "apogee_widget"
        private const val K_PASSES = "passes"

        /**
         * Store the upcoming schedule and repaint every placed widget.
         *
         * Called from the JavaScript bridge each time the pass search completes,
         * which is also every time the observer or the catalogue changes -- so
         * the widget cannot drift out of step with the app without the app
         * knowing about it.
         */
        fun publish(context: Context, passesJson: String) {
            context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                .putString(K_PASSES, passesJson).apply()
            refreshAll(context)
        }

        fun refreshAll(context: Context) {
            val manager = AppWidgetManager.getInstance(context)
            val ids = manager.getAppWidgetIds(
                android.content.ComponentName(context, PassWidget::class.java))
            for (id in ids) render(context, manager, id)
        }

        /** The next entry that has not already finished. */
        private fun nextPass(context: Context): JSONObject? {
            val raw = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                .getString(K_PASSES, null) ?: return null
            return try {
                val arr = JSONArray(raw)
                val now = System.currentTimeMillis()
                var best: JSONObject? = null
                for (i in 0 until arr.length()) {
                    val p = arr.optJSONObject(i) ?: continue
                    if (p.optLong("los_ms") <= now) continue
                    if (best == null || p.optLong("aos_ms") < best!!.optLong("aos_ms")) best = p
                }
                best
            } catch (_: Exception) {
                null
            }
        }

        private fun render(context: Context, manager: AppWidgetManager, id: Int) {
            val views = RemoteViews(context.packageName, R.layout.widget_next_pass)
            val pass = nextPass(context)

            val open = PendingIntent.getActivity(
                context, 0,
                Intent(context, MainActivity::class.java).apply {
                    if (pass != null) putExtra("focus_norad", pass.optInt("norad_id"))
                    addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
                },
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            views.setOnClickPendingIntent(R.id.widget_root, open)

            if (pass == null) {
                views.setTextViewText(R.id.widget_name, "No pass scheduled")
                views.setTextViewText(R.id.widget_detail, "Open APOGEE to compute one")
                views.setViewVisibility(R.id.widget_countdown, View.GONE)
                views.setViewVisibility(R.id.widget_when, View.GONE)
                manager.updateAppWidget(id, views)
                return
            }

            val aos = pass.optLong("aos_ms")
            val los = pass.optLong("los_ms")
            val now = System.currentTimeMillis()
            val underway = now in aos..los

            views.setTextViewText(R.id.widget_name, pass.optString("name"))
            views.setViewVisibility(R.id.widget_countdown, View.VISIBLE)
            views.setViewVisibility(R.id.widget_when, View.VISIBLE)

            // Chronometer bases are on the elapsed-realtime clock, not wall
            // clock, so the target has to be converted across.
            val target = (if (underway) los else aos) - now +
                android.os.SystemClock.elapsedRealtime()
            views.setChronometerCountDown(R.id.widget_countdown, true)
            views.setChronometer(R.id.widget_countdown, target, null, true)

            val el = pass.optDouble("max_el", 0.0).roundToInt()
            val visibility = when {
                !pass.optBoolean("illuminated") -> "daylight"
                pass.isNull("magnitude") -> "lit"
                pass.optDouble("magnitude") <= 6 -> "naked eye"
                else -> "optics"
            }
            views.setTextViewText(R.id.widget_when, if (underway) "until it sets" else "until it rises")
            views.setTextViewText(R.id.widget_detail, "$el° peak · $visibility")
            manager.updateAppWidget(id, views)
        }
    }
}
