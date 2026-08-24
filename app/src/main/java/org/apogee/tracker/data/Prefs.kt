package org.apogee.tracker.data

import android.content.Context
import android.content.SharedPreferences
import org.json.JSONObject

/**
 * Everything the app remembers between launches.
 *
 * Deliberately a thin wrapper over SharedPreferences rather than a database:
 * the only durable state worth keeping is the observer, a handful of display
 * choices, and the fetch bookkeeping that enforces upstream politeness. The
 * catalogue itself lives in files, because it is written whole and read whole.
 */
class Prefs(context: Context) {

    private val sp: SharedPreferences =
        context.getSharedPreferences("apogee", Context.MODE_PRIVATE)

    // --- observer ----------------------------------------------------------

    var observerLat: Double
        get() = java.lang.Double.longBitsToDouble(sp.getLong(K_LAT, DEFAULT_LAT_BITS))
        set(v) = sp.edit().putLong(K_LAT, java.lang.Double.doubleToRawLongBits(v)).apply()

    var observerLon: Double
        get() = java.lang.Double.longBitsToDouble(sp.getLong(K_LON, DEFAULT_LON_BITS))
        set(v) = sp.edit().putLong(K_LON, java.lang.Double.doubleToRawLongBits(v)).apply()

    var observerAltM: Double
        get() = java.lang.Double.longBitsToDouble(sp.getLong(K_ALT, ZERO_BITS))
        set(v) = sp.edit().putLong(K_ALT, java.lang.Double.doubleToRawLongBits(v)).apply()

    var observerName: String
        get() = sp.getString(K_OBS_NAME, "Home") ?: "Home"
        set(v) = sp.edit().putString(K_OBS_NAME, v).apply()

    /** True once the user has either granted location or typed coordinates in. */
    var observerSet: Boolean
        get() = sp.getBoolean(K_OBS_SET, false)
        set(v) = sp.edit().putBoolean(K_OBS_SET, v).apply()

    // --- catalogue bookkeeping --------------------------------------------

    /** Wall-clock ms of the last successful CelesTrak request of any kind. */
    var lastFetchMs: Long
        get() = sp.getLong(K_LAST_FETCH, 0L)
        set(v) = sp.edit().putLong(K_LAST_FETCH, v).apply()

    /** Wall-clock ms of the last completed full catalogue refresh. */
    var lastRefreshMs: Long
        get() = sp.getLong(K_LAST_REFRESH, 0L)
        set(v) = sp.edit().putLong(K_LAST_REFRESH, v).apply()

    /**
     * When a 403/429 cooldown expires. Persisted rather than held in memory so
     * that force-stopping the app cannot be used to escape the stand-down.
     */
    var rateLimitedUntilMs: Long
        get() = sp.getLong(K_RATELIMIT, 0L)
        set(v) = sp.edit().putLong(K_RATELIMIT, v).apply()

    /** "core" or "full" -- see [Groups]. */
    var profile: String
        get() = sp.getString(K_PROFILE, "core") ?: "core"
        set(v) = sp.edit().putString(K_PROFILE, v).apply()

    /**
     * Fetch the breakup-event debris groups as well.
     *
     * Off by default: it roughly doubles the propagation load for objects
     * nobody points a phone at. The debris *census* does not depend on it --
     * that comes from SATCAT and is right either way.
     */
    var includeDebris: Boolean
        get() = sp.getBoolean(K_DEBRIS, false)
        set(v) = sp.edit().putBoolean(K_DEBRIS, v).apply()

    var wifiOnly: Boolean
        get() = sp.getBoolean(K_WIFI_ONLY, false)
        set(v) = sp.edit().putBoolean(K_WIFI_ONLY, v).apply()

    // --- display -----------------------------------------------------------

    /** Free-form UI state, owned entirely by the web layer. */
    var uiState: String
        get() = sp.getString(K_UI, "{}") ?: "{}"
        set(v) = sp.edit().putString(K_UI, v).apply()

    fun observerJson(): JSONObject = JSONObject()
        .put("name", observerName)
        .put("lat_deg", observerLat)
        .put("lon_deg", observerLon)
        .put("alt_m", observerAltM)
        .put("is_default", !observerSet)

    companion object {
        private const val K_LAT = "obs_lat"
        private const val K_LON = "obs_lon"
        private const val K_ALT = "obs_alt"
        private const val K_OBS_NAME = "obs_name"
        private const val K_OBS_SET = "obs_set"
        private const val K_LAST_FETCH = "last_fetch"
        private const val K_LAST_REFRESH = "last_refresh"
        private const val K_RATELIMIT = "ratelimit_until"
        private const val K_PROFILE = "profile"
        private const val K_DEBRIS = "include_debris"
        private const val K_WIFI_ONLY = "wifi_only"
        private const val K_UI = "ui_state"

        // Greenwich. A fresh install shows something real rather than a blank
        // sky, and it is an honest placeholder because every pass table says
        // which observer it was computed for.
        private val DEFAULT_LAT_BITS = java.lang.Double.doubleToRawLongBits(51.4779)
        private val DEFAULT_LON_BITS = java.lang.Double.doubleToRawLongBits(-0.0015)
        private val ZERO_BITS = java.lang.Double.doubleToRawLongBits(0.0)
    }
}
