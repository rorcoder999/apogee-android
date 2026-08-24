package org.apogee.tracker.loc

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.location.GnssStatus
import android.location.LocationManager
import androidx.core.content.ContextCompat
import org.json.JSONArray
import org.json.JSONObject

/**
 * What the phone's own receiver is hearing, right now.
 *
 * Every Android device carries a GNSS receiver that is continuously measuring
 * the azimuth, elevation and signal strength of the navigation satellites above
 * it -- the same GPS, GLONASS, Galileo and BeiDou spacecraft this app
 * propagates from element sets. The platform will simply hand that over.
 *
 * It is worth having for a reason beyond novelty: it is the only measurement in
 * the entire app. Everything else on the sky dome is a prediction from a TLE,
 * and predictions are exactly the thing that quietly goes wrong as elements
 * age. Drawing the receiver's measured positions alongside the propagated ones
 * turns the dome into its own check -- if a GPS satellite is plotted a degree
 * from where the hardware says it is, that is visible rather than theoretical.
 *
 * Requires a location permission, and reports nothing indoors, which is
 * honestly the same statement twice.
 */
class GnssSource(private val context: Context) {

    fun interface Listener {
        fun onStatus(json: String)
    }

    private var registered = false
    private var callback: GnssStatus.Callback? = null

    private fun hasPermission(): Boolean =
        ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) ==
            PackageManager.PERMISSION_GRANTED

    /**
     * Constellation names as the observer would say them.
     *
     * SBAS is deliberately named rather than folded into "other": a WAAS or
     * EGNOS bird is geostationary and sits at a fixed spot on the dome, which
     * looks like a bug until you know what it is.
     */
    private fun constellationName(type: Int): String = when (type) {
        GnssStatus.CONSTELLATION_GPS -> "GPS"
        GnssStatus.CONSTELLATION_GLONASS -> "GLONASS"
        GnssStatus.CONSTELLATION_GALILEO -> "Galileo"
        GnssStatus.CONSTELLATION_BEIDOU -> "BeiDou"
        GnssStatus.CONSTELLATION_QZSS -> "QZSS"
        GnssStatus.CONSTELLATION_IRNSS -> "NavIC"
        GnssStatus.CONSTELLATION_SBAS -> "SBAS"
        else -> "other"
    }

    @SuppressLint("MissingPermission")
    fun start(listener: Listener): Boolean {
        if (registered || !hasPermission()) return false
        val lm = context.getSystemService(Context.LOCATION_SERVICE) as? LocationManager
            ?: return false

        val cb = object : GnssStatus.Callback() {
            override fun onSatelliteStatusChanged(status: GnssStatus) {
                val sats = JSONArray()
                var used = 0
                var best = 0f
                for (i in 0 until status.satelliteCount) {
                    val inFix = status.usedInFix(i)
                    if (inFix) used++
                    val cn0 = status.getCn0DbHz(i)
                    if (cn0 > best) best = cn0
                    sats.put(JSONObject()
                        .put("constellation", constellationName(status.getConstellationType(i)))
                        .put("svid", status.getSvid(i))
                        .put("az", status.getAzimuthDegrees(i).toDouble())
                        .put("el", status.getElevationDegrees(i).toDouble())
                        // Carrier-to-noise density, dB-Hz. Above ~35 is a good
                        // signal; below ~20 the receiver is hearing a reflection
                        // off a building rather than the satellite.
                        .put("cn0", cn0.toDouble())
                        .put("used", inFix))
                }
                val byConstellation = JSONObject()
                for (i in 0 until sats.length()) {
                    val c = sats.getJSONObject(i).getString("constellation")
                    byConstellation.put(c, byConstellation.optInt(c) + 1)
                }
                listener.onStatus(JSONObject()
                    .put("count", status.satelliteCount)
                    .put("used_in_fix", used)
                    .put("best_cn0", best.toDouble())
                    .put("by_constellation", byConstellation)
                    .put("satellites", sats)
                    .put("note", NOTE)
                    .toString())
            }
        }
        callback = cb
        registered = try {
            lm.registerGnssStatusCallback(cb, android.os.Handler(context.mainLooper))
        } catch (_: SecurityException) {
            false
        }
        return registered
    }

    fun stop() {
        if (!registered) return
        val lm = context.getSystemService(Context.LOCATION_SERVICE) as? LocationManager
        callback?.let { runCatching { lm?.unregisterGnssStatusCallback(it) } }
        callback = null
        registered = false
    }

    companion object {
        const val NOTE =
            "Measured by this phone's receiver, not propagated from an element " +
                "set. Azimuth and elevation are the receiver's own solution and " +
                "are typically good to a degree or so; signal strength is " +
                "carrier-to-noise in dB-Hz, where above about 35 is a clear view " +
                "of the sky and below 20 is usually a reflection off a building."
    }
}
