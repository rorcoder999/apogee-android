package org.apogee.tracker

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.View
import android.view.WindowManager
import android.webkit.ConsoleMessage
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import org.apogee.tracker.data.Station
import org.apogee.tracker.loc.CompassSource
import org.apogee.tracker.loc.GnssSource
import org.apogee.tracker.loc.LocationSource
import org.apogee.tracker.web.ApiRouter
import org.apogee.tracker.web.Bridge
import org.json.JSONObject

/**
 * The whole application, which is one WebView.
 *
 * That is a design decision, not a shortcut. The station's front end already
 * propagates the entire catalogue in a Web Worker, renders a WebGL globe and
 * three canvas views, and hits 60 fps doing it -- on this same class of
 * hardware, since the phone was always the client. Rewriting that in Compose
 * would mean reimplementing SGP4 and every coordinate transform a second time
 * and then reconciling the two, which is exactly the class of duplication the
 * station's verification section exists to catch.
 *
 * What Kotlin owns is what a browser cannot: the catalogue, upstream
 * politeness, location, alarms, and the window.
 */
class MainActivity : Activity() {

    lateinit var station: Station
        private set
    lateinit var locationSource: LocationSource
        private set
    lateinit var compassSource: CompassSource
        private set
    lateinit var gnssSource: GnssSource
        private set

    private lateinit var web: WebView
    private lateinit var router: ApiRouter

    private var lastInsets = JSONObject()
        .put("top", 0).put("bottom", 0).put("left", 0).put("right", 0)

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setTheme(R.style.Theme_Apogee)

        station = (application as ApogeeApp).station
        locationSource = LocationSource(this)
        compassSource = CompassSource(this)
        gnssSource = GnssSource(this)
        // Declination depends on where you are standing, so seed it from the
        // stored observer and refresh it whenever that moves.
        compassSource.setObserver(station.prefs.observerLat, station.prefs.observerLon,
            station.prefs.observerAltM)
        router = ApiRouter(this, station)

        // Edge to edge. The sky view wants every pixel, and the web layer is
        // told where the system bars are so nothing important hides under them.
        WindowCompat.setDecorFitsSystemWindows(window, false)
        window.statusBarColor = Color.TRANSPARENT
        window.navigationBarColor = Color.TRANSPARENT
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            window.attributes = window.attributes.apply {
                layoutInDisplayCutoutMode =
                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
            }
        }
        WindowCompat.getInsetsController(window, window.decorView)
            .isAppearanceLightStatusBars = false

        web = WebView(this).apply {
            setBackgroundColor(Color.BLACK)
            isVerticalScrollBarEnabled = false
            isHorizontalScrollBarEnabled = false
            overScrollMode = View.OVER_SCROLL_NEVER
        }
        setContentView(web)

        ViewCompat.setOnApplyWindowInsetsListener(web) { _, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            val d = resources.displayMetrics.density
            lastInsets = JSONObject()
                .put("top", (bars.top / d).toInt())
                .put("bottom", (bars.bottom / d).toInt())
                .put("left", (bars.left / d).toInt())
                .put("right", (bars.right / d).toInt())
            pushInsets()
            insets
        }

        configureWebView()
        web.loadUrl(ApiRouter.START_URL)

        // The station publishes refresh progress; the page polls stats, but a
        // nudge means a long fetch updates the moment it changes rather than
        // on the next tick.
        station.onStateChanged = {
            runOnUiThread { evaluate("window.apogeeNative && apogeeNative.onStationChanged()") }
        }

        intent?.getIntExtra("focus_norad", 0)?.takeIf { it > 0 }?.let { pendingFocus = it }
    }

    private var pendingFocus: Int = 0

    @SuppressLint("SetJavaScriptEnabled")
    private fun configureWebView() {
        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            // Everything is served from the app's own origin, so nothing needs
            // file access and turning it off closes the classic WebView hole.
            allowFileAccess = false
            allowContentAccess = false
            allowFileAccessFromFileURLs = false
            allowUniversalAccessFromFileURLs = false
            mediaPlaybackRequiresUserGesture = true
            cacheMode = WebSettings.LOAD_DEFAULT
            // The layout is designed at exactly one density and handles its own
            // scaling; letting the WebView second-guess it produces a sky dome
            // that is subtly the wrong size.
            useWideViewPort = true
            loadWithOverviewMode = false
            setSupportZoom(false)
            builtInZoomControls = false
            displayZoomControls = false
            textZoom = 100
        }
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)

        web.addJavascriptInterface(Bridge(this), "apogeeBridge")

        web.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(
                view: WebView, request: WebResourceRequest
            ): WebResourceResponse? = router.handle(request.url)

            override fun shouldOverrideUrlLoading(
                view: WebView, request: WebResourceRequest
            ): Boolean {
                val url = request.url
                // Anything that is not our own origin is not part of this app
                // and must open in a browser, where the user can see what it
                // is. A WebView that silently follows external links is a
                // phishing surface.
                if (url.host == ApiRouter.DOMAIN) return false
                runCatching { startActivity(Intent(Intent.ACTION_VIEW, url)) }
                return true
            }

            override fun onPageFinished(view: WebView, url: String) {
                pushInsets()
                if (pendingFocus > 0) {
                    evaluate("window.apogeeNative && apogeeNative.focusSatellite($pendingFocus)")
                    pendingFocus = 0
                }
            }
        }

        web.webChromeClient = object : WebChromeClient() {
            override fun onConsoleMessage(m: ConsoleMessage): Boolean {
                if (BuildConfig.DEBUG) {
                    android.util.Log.d("apogee.web",
                        "${m.message()} @${m.sourceId()}:${m.lineNumber()}")
                }
                return true
            }
        }
    }

    // --- things the bridge asks for ----------------------------------------

    fun insetsJson(): String = lastInsets.toString()

    private fun pushInsets() {
        evaluate("window.apogeeNative && apogeeNative.onInsets($lastInsets)")
    }

    // --- sensors -----------------------------------------------------------

    fun startCompass(): Boolean {
        if (!compassSource.isAvailable()) return false
        compassSource.setObserver(station.prefs.observerLat, station.prefs.observerLon,
            station.prefs.observerAltM)
        compassSource.start { heading, pitch, roll, accuracy, declination ->
            val payload = JSONObject()
                .put("heading", heading)
                .put("pitch", pitch)
                .put("roll", roll)
                .put("accuracy", accuracy)
                .put("declination", declination)
            evaluate("window.apogeeNative && apogeeNative.onCompass($payload)")
        }
        return true
    }

    fun stopCompass() = compassSource.stop()

    fun startGnss(): Boolean = gnssSource.start { json ->
        runOnUiThread { evaluate("window.apogeeNative && apogeeNative.onGnss($json)") }
    }

    fun stopGnss() = gnssSource.stop()

    fun startWatchingLocation(): Boolean = locationSource.startWatching { location ->
        runOnUiThread {
            val payload = JSONObject()
                .put("lat", location.latitude)
                .put("lon", location.longitude)
                .put("alt_m", if (location.hasAltitude()) location.altitude else 0.0)
                .put("accuracy_m", if (location.hasAccuracy()) location.accuracy else -1f)
                .put("fresh", true)
                .put("age_s", 0)
                .put("watching", true)
            evaluate("window.apogeeNative && apogeeNative.onLocation($payload)")
        }
    }

    fun stopWatchingLocation() = locationSource.stopWatching()

    fun setKeepAwake(on: Boolean) {
        if (on) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    }

    fun hasNotificationPermission(): Boolean =
        Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED

    fun ensureNotificationPermission() {
        if (hasNotificationPermission()) return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), REQ_NOTIFY)
        }
    }

    /**
     * Ask for location, then hand the fix to the web layer.
     *
     * Two results may arrive: a cached fix immediately and a fresh one a few
     * seconds later. Both are forwarded, flagged, and the UI shows which it is
     * -- a tracker that quietly uses a fix from another city is worse than one
     * that says it is using a stale fix from another city.
     */
    fun requestLocationForObserver() {
        if (!locationSource.hasPermission()) {
            requestPermissions(
                arrayOf(Manifest.permission.ACCESS_FINE_LOCATION,
                    Manifest.permission.ACCESS_COARSE_LOCATION),
                REQ_LOCATION
            )
            return
        }
        evaluate("window.apogeeNative && apogeeNative.onLocationSeeking(true)")
        locationSource.requestFix(onProgress = { message ->
            runOnUiThread {
                val json = JSONObject().put("message", message)
                evaluate("window.apogeeNative && apogeeNative.onLocationProgress($json)")
            }
        }) { location, fresh ->
            runOnUiThread {
                if (location == null) {
                    // "No fix" has two entirely different causes and two
                    // entirely different remedies: location switched off at the
                    // system level, or switched on but nothing answered. Saying
                    // which is the difference between an actionable message and
                    // a shrug.
                    val enabled = locationSource.isLocationEnabled()
                    evaluate("window.apogeeNative && apogeeNative.onLocationFailed($enabled)")
                    evaluate("window.apogeeNative && apogeeNative.onLocationSeeking(false)")
                } else {
                    val payload = JSONObject()
                        .put("lat", location.latitude)
                        .put("lon", location.longitude)
                        .put("alt_m", if (location.hasAltitude()) location.altitude else 0.0)
                        .put("accuracy_m", if (location.hasAccuracy()) location.accuracy else -1f)
                        .put("fresh", fresh)
                        .put("age_s", (System.currentTimeMillis() - location.time) / 1000)
                        .put("precise", locationSource.hasPreciseLocation())
                    evaluate("window.apogeeNative && apogeeNative.onLocation($payload)")
                    // A cached fix is an interim answer; the search continues,
                    // so the button stays busy until a fresh one lands or the
                    // attempt gives up.
                    if (fresh) {
                        evaluate("window.apogeeNative && apogeeNative.onLocationSeeking(false)")
                    }
                }
            }
        }
    }

    override fun onRequestPermissionsResult(
        requestCode: Int, permissions: Array<out String>, grantResults: IntArray
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        when (requestCode) {
            REQ_LOCATION -> {
                if (grantResults.any { it == PackageManager.PERMISSION_GRANTED }) {
                    requestLocationForObserver()
                } else {
                    // shouldShowRequestPermissionRationale is false after a
                    // permanent denial, and that is the case where the only
                    // remedy is the system settings page.
                    val permanent = !shouldShowRequestPermissionRationale(
                        Manifest.permission.ACCESS_COARSE_LOCATION)
                    evaluate("window.apogeeNative && apogeeNative.onLocationDenied($permanent)")
                    evaluate("window.apogeeNative && apogeeNative.onLocationSeeking(false)")
                }
            }
            REQ_NOTIFY -> evaluate("window.apogeeNative && apogeeNative.onStationChanged()")
        }
    }

    override fun onNewIntent(intent: Intent?) {
        super.onNewIntent(intent)
        intent?.getIntExtra("focus_norad", 0)?.takeIf { it > 0 }?.let {
            evaluate("window.apogeeNative && apogeeNative.focusSatellite($it)")
        }
    }

    private fun evaluate(js: String) {
        runCatching { web.evaluateJavascript(js, null) }
    }

    // --- lifecycle ---------------------------------------------------------

    override fun onPause() {
        super.onPause()
        // Stop the propagation timer. A worker ticking ten times a second in
        // the background is a battery complaint waiting to happen.
        evaluate("window.apogeeNative && apogeeNative.onBackground()")
        // A magnetometer and a GNSS callback left running behind a locked
        // screen are a battery complaint with extra steps.
        compassSource.stop()
        gnssSource.stop()
        web.onPause()
    }

    override fun onResume() {
        super.onResume()
        web.onResume()
        // The page knows which of these it wants; it re-requests them.
        evaluate("window.apogeeNative && apogeeNative.onForeground()")
    }

    /**
     * Back: the page gets first refusal, then the activity.
     *
     * This only runs because the manifest sets `enableOnBackInvokedCallback` to
     * false. An app targeting SDK 35 opts into predictive back by default, and
     * predictive back does not call `onBackPressed` at all -- so back would
     * skip the page entirely and close the app while a sheet was still open,
     * which reads as "back does not work".
     */
    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        web.evaluateJavascript("window.apogeeNative ? apogeeNative.onBack() : false") { result ->
            // A page that failed to boot returns neither true nor false; treat
            // anything that is not an explicit "handled" as unhandled, or back
            // would stop working entirely on a broken load.
            if (result != "true") {
                @Suppress("DEPRECATION")
                super.onBackPressed()
            }
        }
    }

    override fun onDestroy() {
        compassSource.stop()
        gnssSource.stop()
        locationSource.stopWatching()
        station.onStateChanged = null
        web.destroy()
        super.onDestroy()
    }

    companion object {
        private const val REQ_LOCATION = 1001
        private const val REQ_NOTIFY = 1002
    }
}
