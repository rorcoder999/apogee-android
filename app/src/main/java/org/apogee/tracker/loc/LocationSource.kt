package org.apogee.tracker.loc

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log
import androidx.core.content.ContextCompat

/**
 * Observer position, from the platform location manager and nothing else.
 *
 * No Play Services: the fused provider would be more accurate, but a satellite
 * tracker does not need it. A kilometre of observer error moves a LEO pass by
 * a few hundredths of a degree and its timing by well under a second, which is
 * two orders of magnitude inside SGP4's own error. Last-known-location is
 * therefore taken immediately if it exists, and a single fresh fix is requested
 * to refine it -- there is no continuous tracking, because the observer does
 * not move while they are looking up.
 */
class LocationSource(private val context: Context) {

    fun hasPermission(): Boolean =
        ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_COARSE_LOCATION) ==
            PackageManager.PERMISSION_GRANTED ||
            ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) ==
            PackageManager.PERMISSION_GRANTED

    /**
     * @param onResult (lat, lon, altM, accuracyM, isFresh) or null on failure.
     */
    /**
     * One fix, as fast as this phone can manage it.
     *
     * @param onProgress narration while it waits. A location request can take
     *   thirty seconds outdoors and forever indoors, and a button that goes
     *   silent for that long reads as a broken button rather than a busy one.
     * @param onResult (location, isFresh); null when nothing answered.
     */
    @SuppressLint("MissingPermission")
    fun requestFix(
        onProgress: (String) -> Unit = {},
        onResult: (Location?, Boolean) -> Unit,
    ) {
        if (!hasPermission()) {
            onResult(null, false)
            return
        }
        val lm = context.getSystemService(Context.LOCATION_SERVICE) as? LocationManager
        if (lm == null) {
            onResult(null, false)
            return
        }

        // Anything already known is worth reporting straight away: a stale fix
        // from across town is a far better observer than the default one, and
        // the passive provider costs nothing -- it is whatever some other app
        // most recently asked for.
        val cached = listOfNotNull(
            runCatching { lm.getLastKnownLocation(LocationManager.GPS_PROVIDER) }.getOrNull(),
            runCatching { lm.getLastKnownLocation(LocationManager.NETWORK_PROVIDER) }.getOrNull(),
            runCatching { lm.getLastKnownLocation(LocationManager.PASSIVE_PROVIDER) }.getOrNull(),
        ).maxByOrNull { it.time }
        if (cached != null) {
            val ageMin = (System.currentTimeMillis() - cached.time) / 60000
            onProgress(if (ageMin < 2) "Using the last known position"
            else "Using a fix from $ageMin min ago while a fresh one arrives")
            onResult(cached, false)
        }

        /*
         * Ask every enabled provider at once and take whichever answers first.
         *
         * The previous version preferred GPS and asked only GPS. That is the
         * right provider outdoors and the wrong one everywhere else: indoors a
         * cold GPS never locks, the request simply times out, and the app
         * reports "no fix" on a phone whose network provider would have
         * answered in under a second. Coarse is entirely adequate here -- a
         * kilometre of observer error moves a low pass by a few hundredths of a
         * degree -- so the fastest answer is the best one.
         *
         * It also matters for the permission level. On Android 12 and later the
         * user can grant "approximate" only, and a GPS request then throws
         * outright; asking each provider separately means the network one still
         * answers instead of the whole attempt failing.
         */
        val providers = lm.getProviders(true).filter {
            it == LocationManager.GPS_PROVIDER || it == LocationManager.NETWORK_PROVIDER
        }
        if (providers.isEmpty()) {
            Log.w(TAG, "no location provider is enabled")
            if (cached == null) onResult(null, false)
            return
        }

        val handler = Handler(Looper.getMainLooper())
        val settled = java.util.concurrent.atomic.AtomicBoolean(false)
        val cancellation = androidx.core.os.CancellationSignal()

        onProgress(
            if (providers.size > 1) "Waiting for a fix…"
            else "Waiting for ${providers[0]}…"
        )

        for (provider in providers) {
            try {
                // The modern one-shot request. It manages its own timeout and
                // its own provider plumbing, and unlike requestLocationUpdates
                // it reports null rather than simply never calling back.
                androidx.core.location.LocationManagerCompat.getCurrentLocation(
                    lm, provider, cancellation,
                    ContextCompat.getMainExecutor(context)
                ) { location ->
                    if (location == null) return@getCurrentLocation
                    if (settled.compareAndSet(false, true)) {
                        runCatching { cancellation.cancel() }
                        onResult(location, true)
                    }
                }
            } catch (e: Exception) {
                // A provider the current permission level does not allow. The
                // others still stand a chance.
                Log.w(TAG, "could not request $provider: ${e.message}")
            }
        }

        // Progress, so a long wait looks like a wait.
        handler.postDelayed({
            if (!settled.get()) {
                onProgress("Still waiting — GPS needs a clear view of the sky")
            }
        }, 8_000L)

        // A satellite pass will not wait for a cold GPS lock indoors.
        handler.postDelayed({
            if (settled.compareAndSet(false, true)) {
                runCatching { cancellation.cancel() }
                if (cached == null) onResult(null, false)
            }
        }, TIMEOUT_MS)
    }

    /**
     * True when the app holds precise location rather than approximate only.
     *
     * Worth distinguishing in the UI: approximate is a few hundred metres to a
     * couple of kilometres, which for this app is entirely fine, and saying so
     * is better than leaving someone to wonder why the fix looks coarse.
     */
    fun hasPreciseLocation(): Boolean =
        ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) ==
            PackageManager.PERMISSION_GRANTED

    /** True when the user has location switched on at all, at the system level. */
    fun isLocationEnabled(): Boolean {
        val lm = context.getSystemService(Context.LOCATION_SERVICE) as? LocationManager
            ?: return false
        return runCatching {
            lm.isProviderEnabled(LocationManager.GPS_PROVIDER) ||
                lm.isProviderEnabled(LocationManager.NETWORK_PROVIDER)
        }.getOrDefault(false)
    }

    // --- continuous tracking -----------------------------------------------

    private var watchListener: LocationListener? = null

    /**
     * Keep following the observer.
     *
     * Off by default and explicitly opt-in, because a satellite tracker does
     * not need it: you do not move while looking up, and a kilometre of
     * observer error moves a low pass by a few hundredths of a degree. It earns
     * its place for the case where you *are* moving -- a car, a boat, a walk to
     * somewhere with a horizon -- and there the 30 s / 250 m throttle is chosen
     * so the GPS does not sit at full power for the whole session.
     */
    @SuppressLint("MissingPermission")
    fun startWatching(onUpdate: (Location) -> Unit): Boolean {
        if (!hasPermission() || watchListener != null) return false
        val lm = context.getSystemService(Context.LOCATION_SERVICE) as? LocationManager
            ?: return false
        val provider = when {
            LocationManager.GPS_PROVIDER in lm.getProviders(true) -> LocationManager.GPS_PROVIDER
            LocationManager.NETWORK_PROVIDER in lm.getProviders(true) ->
                LocationManager.NETWORK_PROVIDER
            else -> return false
        }
        val listener = object : LocationListener {
            override fun onLocationChanged(location: Location) = onUpdate(location)
            override fun onStatusChanged(p: String?, s: Int, e: Bundle?) {}
            override fun onProviderEnabled(p: String) {}
            override fun onProviderDisabled(p: String) {}
        }
        return try {
            lm.requestLocationUpdates(provider, 30_000L, 250f, listener,
                Looper.getMainLooper())
            watchListener = listener
            true
        } catch (e: Exception) {
            Log.w(TAG, "could not start watching", e)
            false
        }
    }

    fun stopWatching() {
        val lm = context.getSystemService(Context.LOCATION_SERVICE) as? LocationManager
        watchListener?.let { runCatching { lm?.removeUpdates(it) } }
        watchListener = null
    }

    fun isWatching(): Boolean = watchListener != null

    companion object {
        private const val TAG = "apogee.loc"
        private const val TIMEOUT_MS = 25_000L
    }
}
