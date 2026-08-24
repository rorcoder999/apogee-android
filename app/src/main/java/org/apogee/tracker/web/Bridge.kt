package org.apogee.tracker.web

import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.provider.Settings
import android.webkit.JavascriptInterface
import android.widget.Toast
import androidx.core.content.FileProvider
import org.apogee.tracker.MainActivity
import org.apogee.tracker.alerts.PassAlarms
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/**
 * The narrow set of things the web layer genuinely cannot do for itself.
 *
 * Everything that is *data* goes through [ApiRouter] as ordinary JSON over the
 * app's own origin, so the front end stays portable. This bridge is only for
 * device capabilities: where the observer is standing, the vibrator, the alarm
 * clock, the share sheet, and the screen.
 *
 * Results that cannot be returned synchronously are pushed back into the page
 * by calling `window.apogeeNative.<handler>(...)`, which the front end defines.
 */
class Bridge(private val activity: MainActivity) {

    private val main = Handler(Looper.getMainLooper())

    // --- observer ----------------------------------------------------------

    @JavascriptInterface
    fun requestLocation() {
        main.post { activity.requestLocationForObserver() }
    }

    @JavascriptInterface
    fun hasLocationPermission(): Boolean = activity.locationSource.hasPermission()

    // --- sensors -----------------------------------------------------------

    /**
     * Begin reporting a true-north heading.
     *
     * Fire and forget: the sensor has to be registered on the main thread, and
     * blocking the JavaScript bridge thread on that would stall the page for as
     * long as the main thread is busy. The page decides the sensor is working
     * when readings start arriving, which is the only honest test anyway --
     * a magnetometer that exists but never reports is not a compass.
     */
    @JavascriptInterface
    fun startCompass() {
        main.post { activity.startCompass() }
    }

    @JavascriptInterface
    fun stopCompass() {
        main.post { activity.stopCompass() }
    }

    @JavascriptInterface
    fun hasCompass(): Boolean = activity.compassSource.isAvailable()

    @JavascriptInterface
    fun startGnss() {
        main.post {
            if (!activity.startGnss()) {
                toast("GNSS status needs the location permission")
            }
        }
    }

    @JavascriptInterface
    fun stopGnss() {
        main.post { activity.stopGnss() }
    }

    @JavascriptInterface
    fun setWatchLocation(on: Boolean) {
        main.post {
            if (on) {
                if (!activity.startWatchingLocation()) toast("Could not start tracking")
            } else {
                activity.stopWatchingLocation()
            }
        }
    }

    @JavascriptInterface
    fun setObserver(name: String, lat: Double, lon: Double, altM: Double) {
        val prefs = activity.station.prefs
        prefs.observerName = if (name.isBlank()) "Observer" else name
        prefs.observerLat = lat.coerceIn(-90.0, 90.0)
        // Longitudes arriving as 0..360 from a text field would put the
        // observer on the wrong side of the planet without ever looking wrong.
        prefs.observerLon = ((lon + 540.0) % 360.0) - 180.0
        prefs.observerAltM = altM
        prefs.observerSet = true
    }

    @JavascriptInterface
    fun getObserver(): String = activity.station.prefs.observerJson().toString()

    // --- persistence for the UI's own state --------------------------------

    @JavascriptInterface
    fun saveUiState(json: String) {
        activity.station.prefs.uiState = json
    }

    @JavascriptInterface
    fun loadUiState(): String = activity.station.prefs.uiState

    @JavascriptInterface
    fun setProfile(profile: String) {
        activity.station.prefs.profile = if (profile == "full") "full" else "core"
    }

    @JavascriptInterface
    fun setIncludeDebris(on: Boolean) {
        activity.station.prefs.includeDebris = on
    }

    // --- device ------------------------------------------------------------

    /** Short confirmation buzz. Long enough to feel, short enough to ignore. */
    @JavascriptInterface
    fun haptic(ms: Int) {
        val duration = ms.coerceIn(1, 120).toLong()
        val vibrator = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            (activity.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager)
                ?.defaultVibrator
        } else {
            @Suppress("DEPRECATION")
            activity.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
        }
        vibrator?.vibrate(VibrationEffect.createOneShot(duration, 60))
    }

    /**
     * Hold the screen on.
     *
     * Tracking a pass means watching one screen for six to twelve minutes
     * without touching it, which is precisely the case the display timeout is
     * designed to end. Set only while a pass view is open, never globally.
     */
    @JavascriptInterface
    fun keepAwake(on: Boolean) {
        main.post { activity.setKeepAwake(on) }
    }

    @JavascriptInterface
    fun toast(message: String) {
        main.post { Toast.makeText(activity, message, Toast.LENGTH_SHORT).show() }
    }

    // --- catalogue ---------------------------------------------------------

    @JavascriptInterface
    fun refreshCatalogue(force: Boolean) {
        activity.station.refresh(force)
    }

    @JavascriptInterface
    fun downloadCensus() {
        activity.station.refreshSatcat()
    }

    // --- alerts ------------------------------------------------------------

    @JavascriptInterface
    fun scheduleAlerts(entriesJson: String, leadMinutes: Int) {
        try {
            PassAlarms.replaceSchedule(activity, JSONArray(entriesJson), leadMinutes.coerceIn(1, 120))
            main.post { activity.ensureNotificationPermission() }
        } catch (e: Exception) {
            toast("Could not set alerts: ${e.message}")
        }
    }

    @JavascriptInterface
    fun cancelAlerts() = PassAlarms.cancelAll(activity)

    /**
     * Hand the computed schedule to the home-screen widget.
     *
     * The widget has no propagator of its own, so this is the only way it knows
     * anything. Published on every completed pass search, which is also every
     * time the observer or the catalogue changes -- so it cannot silently drift
     * out of step with the app.
     */
    @JavascriptInterface
    fun publishUpcoming(passesJson: String) {
        try {
            org.apogee.tracker.widget.PassWidget.publish(activity, passesJson)
        } catch (e: Exception) {
            android.util.Log.w("apogee.widget", "publish failed", e)
        }
    }

    @JavascriptInterface
    fun alertStatus(): String = JSONObject()
        .put("scheduled", PassAlarms.scheduledCount(activity))
        .put("exact_allowed", PassAlarms.canScheduleExact(activity))
        .put("notifications_allowed", activity.hasNotificationPermission())
        .toString()

    /** Opens the OS page for exact alarms; there is no way to grant it in-app. */
    @JavascriptInterface
    fun openExactAlarmSettings() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return
        main.post {
            runCatching {
                activity.startActivity(
                    Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM)
                        .setData(android.net.Uri.parse("package:${activity.packageName}"))
                )
            }
        }
    }

    @JavascriptInterface
    fun openAppSettings() {
        main.post {
            runCatching {
                activity.startActivity(
                    Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
                        .setData(android.net.Uri.parse("package:${activity.packageName}"))
                )
            }
        }
    }

    // --- sharing -----------------------------------------------------------

    /**
     * Write a generated file and hand it to the share sheet.
     *
     * Through a FileProvider rather than a public Downloads write, so exporting
     * a pass schedule never asks for storage permission. The file lives in the
     * app's cache and the system copies it wherever the user sends it.
     */
    @JavascriptInterface
    fun shareFile(filename: String, mime: String, content: String) {
        try {
            val dir = File(activity.cacheDir, "export").apply { mkdirs() }
            val safe = filename.replace(Regex("[^A-Za-z0-9._-]"), "_")
            val file = File(dir, safe)
            file.writeText(content)
            val uri = FileProvider.getUriForFile(
                activity, "${activity.packageName}.fileprovider", file)
            val send = Intent(Intent.ACTION_SEND)
                .setType(mime)
                .putExtra(Intent.EXTRA_STREAM, uri)
                .putExtra(Intent.EXTRA_SUBJECT, safe)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            main.post {
                activity.startActivity(Intent.createChooser(send, "Export $safe"))
            }
        } catch (e: Exception) {
            toast("Export failed: ${e.message}")
        }
    }

    /**
     * Share a rendered image.
     *
     * The canvas hands over a data URL; this decodes it, writes a PNG into the
     * same FileProvider-backed scratch directory the CSV exports use, and opens
     * the share sheet. Kept out of the page because a WebView cannot write a
     * file anywhere the share sheet can read it.
     */
    @JavascriptInterface
    fun shareImage(filename: String, dataUrl: String, caption: String) {
        try {
            val comma = dataUrl.indexOf(',')
            if (comma < 0 || !dataUrl.startsWith("data:image/")) {
                toast("Nothing to share")
                return
            }
            val bytes = android.util.Base64.decode(
                dataUrl.substring(comma + 1), android.util.Base64.DEFAULT)
            val dir = File(activity.cacheDir, "export").apply { mkdirs() }
            val safe = filename.replace(Regex("[^A-Za-z0-9._-]"), "_")
            val file = File(dir, safe)
            file.writeBytes(bytes)
            val uri = FileProvider.getUriForFile(
                activity, "${'$'}{activity.packageName}.fileprovider", file)
            val send = Intent(Intent.ACTION_SEND)
                .setType("image/png")
                .putExtra(Intent.EXTRA_STREAM, uri)
                .putExtra(Intent.EXTRA_TEXT, caption)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            main.post { activity.startActivity(Intent.createChooser(send, "Share the sky")) }
        } catch (e: Exception) {
            toast("Could not share the image: ${'$'}{e.message}")
        }
    }

    @JavascriptInterface
    fun shareText(text: String) {
        val send = Intent(Intent.ACTION_SEND).setType("text/plain")
            .putExtra(Intent.EXTRA_TEXT, text)
        main.post { activity.startActivity(Intent.createChooser(send, "Share")) }
    }

    // --- environment -------------------------------------------------------

    /** Window insets in CSS pixels, so the layout can keep clear of the bars. */
    @JavascriptInterface
    fun insets(): String = activity.insetsJson()

    @JavascriptInterface
    fun appInfo(): String = JSONObject()
        .put("version", org.apogee.tracker.BuildConfig.VERSION_NAME)
        .put("sdk", Build.VERSION.SDK_INT)
        .put("model", "${Build.MANUFACTURER} ${Build.MODEL}")
        .toString()
}
