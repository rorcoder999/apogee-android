package org.apogee.tracker.net

import android.util.Log
import org.apogee.tracker.data.Prefs
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.zip.GZIPInputStream

/** Thrown when upstream asked us to stop. Never retried inside a refresh. */
class RateLimited(val cooldownMs: Long) : Exception("upstream rate limited")

/**
 * The only thing in this app that touches CelesTrak.
 *
 * CelesTrak serves this catalogue for free and asks clients not to poll. On the
 * station that is enforced structurally rather than by convention, and the same
 * rules apply here -- more so, because a phone can be opened fifty times a day:
 *
 *   - **8-hour hard floor.** No network call inside it, and there is no force
 *     flag that overrides it. Pull-to-refresh is subject to the same floor and
 *     says so instead of silently doing nothing.
 *   - **2.5 s spacing.** A full refresh walks up to 31 groups. Firing them back
 *     to back earns a 403; the pacing is global to this object, so every code
 *     path that reaches the network is throttled by it.
 *   - **Cooldown, not retry.** A 403/429 stands the whole refresh down for 15
 *     minutes, keeps whatever was already collected, and propagates
 *     [RateLimited] so the group loop stops rather than walking on to the next
 *     group and earning another one.
 */
class CelestrakClient(private val prefs: Prefs) {

    private var lastRequestMs = 0L

    @Volatile
    var lastError: String? = null
        private set

    /** Remaining milliseconds of the 8-hour floor, 0 when a fetch is allowed. */
    fun floorRemainingMs(now: Long = System.currentTimeMillis()): Long {
        val elapsed = now - prefs.lastFetchMs
        val floor = MIN_FETCH_INTERVAL_MS - elapsed
        val cooldown = prefs.rateLimitedUntilMs - now
        return maxOf(0L, maxOf(floor, cooldown))
    }

    /** True when a network fetch is permitted right now. */
    fun mayFetch(now: Long = System.currentTimeMillis()): Boolean =
        floorRemainingMs(now) == 0L

    /**
     * GET a URL as text, honouring the spacing rule.
     *
     * The floor is *not* checked here -- callers check it once for a whole
     * refresh cycle, because a refresh is many requests and re-checking per
     * group would abort halfway through the first one.
     */
    @Throws(Exception::class)
    fun getText(url: String): String {
        pace()
        val conn = (URL(url).openConnection() as HttpURLConnection).apply {
            requestMethod = "GET"
            connectTimeout = CONNECT_TIMEOUT_MS
            readTimeout = READ_TIMEOUT_MS
            instanceFollowRedirects = true
            setRequestProperty("User-Agent", USER_AGENT)
            setRequestProperty("Accept-Encoding", "gzip")
            setRequestProperty("Accept", "text/plain, text/csv, application/json;q=0.9, */*;q=0.5")
        }
        try {
            val code = conn.responseCode
            if (code == 403 || code == 429) {
                prefs.rateLimitedUntilMs = System.currentTimeMillis() + RATE_LIMIT_COOLDOWN_MS
                lastError = "upstream returned $code; standing down for 15 minutes"
                Log.w(TAG, "$code from $url -- cooldown until ${prefs.rateLimitedUntilMs}")
                throw RateLimited(RATE_LIMIT_COOLDOWN_MS)
            }
            if (code !in 200..299) {
                lastError = "HTTP $code"
                throw Exception("HTTP $code for $url")
            }
            val gzipped = conn.contentEncoding?.equals("gzip", ignoreCase = true) == true
            val raw = BufferedInputStream(conn.inputStream).use { input ->
                val src = if (gzipped) GZIPInputStream(input) else input
                val out = ByteArrayOutputStream(1 shl 16)
                val buf = ByteArray(1 shl 15)
                while (true) {
                    val n = src.read(buf)
                    if (n < 0) break
                    out.write(buf, 0, n)
                }
                out.toByteArray()
            }
            prefs.lastFetchMs = System.currentTimeMillis()
            lastError = null
            return String(raw, Charsets.UTF_8)
        } finally {
            conn.disconnect()
        }
    }

    fun gpUrl(group: String): String =
        "$CELESTRAK_BASE/NORAD/elements/gp.php?GROUP=$group&FORMAT=tle"

    fun satcatUrl(): String = "$CELESTRAK_BASE/pub/satcat.csv"

    /**
     * Sleep out whatever is left of the inter-request gap.
     *
     * Global to the client rather than per-call-site, which is what makes it
     * impossible to add a new fetch that quietly skips the pacing.
     */
    private fun pace() {
        val since = System.currentTimeMillis() - lastRequestMs
        if (lastRequestMs != 0L && since < INTER_REQUEST_DELAY_MS) {
            try {
                Thread.sleep(INTER_REQUEST_DELAY_MS - since)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
            }
        }
        lastRequestMs = System.currentTimeMillis()
    }

    companion object {
        private const val TAG = "apogee.net"
        const val CELESTRAK_BASE = "https://celestrak.org"

        const val MIN_FETCH_INTERVAL_MS = 8L * 3600L * 1000L
        const val INTER_REQUEST_DELAY_MS = 2_500L
        const val RATE_LIMIT_COOLDOWN_MS = 15L * 60L * 1000L
        private const val CONNECT_TIMEOUT_MS = 20_000
        private const val READ_TIMEOUT_MS = 90_000

        // Identifying and contactable, as upstream asks. A phone that hides
        // behind a browser UA is exactly the client CelesTrak cannot police.
        const val USER_AGENT =
            "APOGEE-Android/1.0 (satellite tracker; +https://celestrak.org/publications/)"
    }
}
