package org.apogee.tracker.data

import android.content.Context
import android.util.Log
import org.apogee.tracker.net.CelestrakClient
import org.apogee.tracker.net.RateLimited
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.text.SimpleDateFormat
import java.util.Locale
import java.util.TimeZone
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.abs
import kotlin.math.cbrt
import kotlin.math.roundToInt

/**
 * The station, running inside the phone.
 *
 * On the Arduino UNO Q build, the board is the catalogue authority and the
 * browser is the propagator. That split is the right one and it is kept here:
 * this class does the fetching, validation, storage and pass-independent
 * bookkeeping, and hands the web layer a bundle it propagates itself in a
 * worker. The phone simply plays both roles.
 *
 * Every method that touches the network or the disk is called from [io]; the
 * web layer reaches this class only through [org.apogee.tracker.web.ApiRouter],
 * which runs on WebView's background request thread.
 */
class Station(context: Context) {

    private val appContext = context.applicationContext
    val prefs = Prefs(appContext)
    private val client = CelestrakClient(prefs)

    private val dataDir = File(appContext.filesDir, "catalog").apply { mkdirs() }
    val store = TleStore(File(dataDir, "catalog.tsv"))
    val satcat = Satcat(File(dataDir, "satcat.json"))

    val io = Executors.newSingleThreadExecutor { r -> Thread(r, "apogee-io") }

    private val refreshing = AtomicBoolean(false)

    @Volatile var progress: String = ""
        private set
    @Volatile var progressFraction: Double = 0.0
        private set
    @Volatile var lastRefreshReport: JSONObject? = null
        private set

    private var bundleCache: String? = null
    private var bundleCount = 0
    private var bundleBuiltAtMs = 0L

    /** Called on the main thread whenever long-running work changes state. */
    @Volatile var onStateChanged: (() -> Unit)? = null

    // --- lifecycle ---------------------------------------------------------

    /**
     * Gate on the initial disk load.
     *
     * The catalogue is read off the main thread so a cold start can paint
     * before it has finished parsing 13,000 element sets. That leaves a window
     * in which the web layer can ask for the catalogue and be told there is
     * none -- whereupon it concludes this is a first run and tries to fetch,
     * which the 8-hour floor then refuses. The user would see "next fetch
     * allowed in 7 h" on a device that already holds a perfectly good
     * catalogue. Every read waits on this instead.
     */
    private val loaded = java.util.concurrent.CountDownLatch(1)

    fun loadFromDisk() {
        try {
            val n = store.load()
            satcat.load()
            Log.i(TAG, "catalogue loaded: $n objects, satcat=${satcat.isLoaded()}")
        } finally {
            loaded.countDown()
        }
    }

    /** Blocks the caller's thread, never the main one -- see [ApiRouter]. */
    private fun awaitLoaded() {
        try {
            loaded.await(10, java.util.concurrent.TimeUnit.SECONDS)
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        }
    }

    fun isEmpty(): Boolean = store.size == 0

    // --- refresh -----------------------------------------------------------

    /**
     * Walk the configured groups and merge every one into the catalogue.
     *
     * Returns immediately; progress is published through [progress] and the
     * `/api/catalog/stats` endpoint polls it. A refresh that upstream refuses
     * keeps everything already collected -- a half-refreshed catalogue is worth
     * far more than an empty one, and every object carries its own epoch so a
     * stale entry is visibly stale rather than silently wrong.
     */
    fun refresh(force: Boolean = false, onDone: ((JSONObject) -> Unit)? = null) {
        if (!refreshing.compareAndSet(false, true)) return
        io.execute {
            awaitLoaded()
            val report = JSONObject()
            val started = System.currentTimeMillis()
            try {
                // `force` is the manual pull-to-refresh. It does not override
                // the floor -- nothing does -- it only changes a silent no-op
                // into a message that says why.
                val wait = client.floorRemainingMs()
                if (wait > 0) {
                    report.put("skipped", true)
                        .put("reason", "upstream floor")
                        .put("retry_in_ms", wait)
                    progress = if (force)
                        "CelesTrak asks for 8 h between fetches — ${humanDuration(wait)} to go"
                    else
                        "Next fetch allowed in ${humanDuration(wait)}"
                    return@execute
                }

                val groups = Groups.forProfile(prefs.profile, prefs.includeDebris)
                var accepted = 0
                var rejected = 0
                var groupsDone = 0
                var stoodDown = false

                for ((index, g) in groups.withIndex()) {
                    progressFraction = index.toDouble() / groups.size
                    progress = "Fetching ${g.name}…"
                    onStateChanged?.invoke()
                    try {
                        val text = client.getText(client.gpUrl(g.name))
                        val r = store.ingestTle(text, g.category)
                        accepted += r.accepted
                        rejected += r.rejected
                        groupsDone++
                    } catch (e: RateLimited) {
                        // Never retried. The whole cycle stands down and keeps
                        // what it already has.
                        stoodDown = true
                        progress = "CelesTrak rate-limited us; standing down 15 min"
                        break
                    } catch (e: Exception) {
                        Log.w(TAG, "group ${g.name} failed: ${e.message}")
                    }
                }

                if (groupsDone > 0) {
                    store.save()
                    invalidateBundle()
                    prefs.lastRefreshMs = System.currentTimeMillis()
                }
                report.put("groups_requested", groups.size)
                    .put("groups_fetched", groupsDone)
                    .put("elements_accepted", accepted)
                    .put("elements_rejected", rejected)
                    .put("objects", store.size)
                    .put("rate_limited", stoodDown)
                    .put("elapsed_s", (System.currentTimeMillis() - started) / 1000.0)
                progress = if (stoodDown) progress
                else "Catalogue updated — ${store.size} objects"
            } catch (e: Exception) {
                Log.e(TAG, "refresh failed", e)
                report.put("error", e.message ?: e.javaClass.simpleName)
                progress = "Refresh failed: ${e.message}"
            } finally {
                progressFraction = 1.0
                refreshing.set(false)
                lastRefreshReport = report
                onStateChanged?.invoke()
                onDone?.invoke(report)
            }
        }
    }

    /** Download and reduce the SATCAT census. Explicit, never automatic. */
    fun refreshSatcat(onDone: ((JSONObject) -> Unit)? = null) {
        io.execute {
            val report = JSONObject()
            try {
                progress = "Downloading SATCAT census…"
                onStateChanged?.invoke()
                val csv = client.getText(client.satcatUrl())
                progress = "Parsing ${csv.length / 1_000_000} MB census…"
                onStateChanged?.invoke()
                satcat.parse(csv, store.snapshot().map { it.noradId }.toSet())
                invalidateBundle()
                report.put("rows", satcat.totalRows)
                    .put("in_orbit", satcat.inOrbit)
                    .put("decayed", satcat.decayed)
                progress = "Census: ${satcat.inOrbit} objects in orbit"
            } catch (e: RateLimited) {
                report.put("error", "rate limited")
                progress = "CelesTrak rate-limited us; standing down 15 min"
            } catch (e: Exception) {
                Log.e(TAG, "satcat failed", e)
                report.put("error", e.message ?: "failed")
                progress = "Census download failed"
            } finally {
                onStateChanged?.invoke()
                onDone?.invoke(report)
            }
        }
    }

    fun isRefreshing(): Boolean = refreshing.get()

    private fun invalidateBundle() {
        synchronized(this) { bundleCache = null }
    }

    // --- the bundle --------------------------------------------------------

    /**
     * The whole catalogue as one JSON document, in exactly the shape the
     * station serves so the propagation worker is byte-for-byte the same code.
     *
     * Built by hand with a StringBuilder rather than through org.json: a 13,000
     * object payload built through JSONObject allocates several times its own
     * size in intermediate strings, and this runs on a phone.
     */
    fun bundleJson(): String {
        awaitLoaded()
        synchronized(this) { bundleCache?.let { return it } }

        val rows = store.snapshot()
        val categories = LinkedHashMap<String, Int>()
        val regimeNames = listOf("LEO", "MEO", "GEO", "HEO", "unknown")

        val sb = StringBuilder(rows.size * 200 + 1024)
        sb.append("{\"generated_utc\":\"").append(iso(System.currentTimeMillis()))
            .append("\",\"count\":").append(rows.size)

        val ids = StringBuilder("[")
        val names = StringBuilder("[")
        val cats = StringBuilder("[")
        val regimes = StringBuilder("[")
        val epochs = StringBuilder("[")
        val l1 = StringBuilder("[")
        val l2 = StringBuilder("[")
        val rcs = StringBuilder("[")
        val types = StringBuilder("[")

        for ((i, r) in rows.withIndex()) {
            if (i > 0) {
                ids.append(','); names.append(','); cats.append(','); regimes.append(',')
                epochs.append(','); l1.append(','); l2.append(','); rcs.append(',')
                types.append(',')
            }
            val catIdx = categories.getOrPut(r.category) { categories.size }
            val (periodS, perigee, apogee) = Tle.orbitGeometry(r.meanMotion, r.eccentricity)
            val regime = Tle.classifyOrbit(periodS / 60.0, apogee, perigee)
            val sc = satcat.tracked[r.noradId]

            ids.append(r.noradId)
            names.append(jsonString(r.name))
            cats.append(catIdx)
            regimes.append(regimeNames.indexOf(regime).coerceAtLeast(4))
            epochs.append('"').append(iso(r.epochMs)).append('"')
            l1.append(jsonString(r.line1))
            l2.append(jsonString(r.line2))
            rcs.append(sc?.rcsM2 ?: 0.0)
            types.append(jsonString(Tle.classifyType(r.name, sc?.type)))
        }
        ids.append(']'); names.append(']'); cats.append(']'); regimes.append(']')
        epochs.append(']'); l1.append(']'); l2.append(']'); rcs.append(']'); types.append(']')

        sb.append(",\"categories\":[")
        categories.keys.forEachIndexed { i, c ->
            if (i > 0) sb.append(',')
            sb.append(jsonString(c))
        }
        sb.append("],\"regimes\":[")
        regimeNames.forEachIndexed { i, r ->
            if (i > 0) sb.append(',')
            sb.append(jsonString(r))
        }
        sb.append(']')
        sb.append(",\"ids\":").append(ids)
        sb.append(",\"names\":").append(names)
        sb.append(",\"cats\":").append(cats)
        sb.append(",\"regime\":").append(regimes)
        sb.append(",\"epochs\":").append(epochs)
        sb.append(",\"l1\":").append(l1)
        sb.append(",\"l2\":").append(l2)
        sb.append(",\"rcs\":").append(rcs)
        sb.append(",\"types\":").append(types)
        sb.append(",\"satcat\":").append(satcat.isLoaded())
        sb.append(",\"accuracy_note\":").append(jsonString(ACCURACY_NOTE))
        sb.append('}')

        val out = sb.toString()
        synchronized(this) {
            bundleCache = out
            bundleCount = rows.size
            bundleBuiltAtMs = System.currentTimeMillis()
        }
        return out
    }

    // --- status ------------------------------------------------------------

    fun statsJson(): JSONObject {
        awaitLoaded()
        val rows = store.snapshot()
        val byCategory = JSONObject()
        val counts = HashMap<String, Int>()
        var stale = 0
        val now = System.currentTimeMillis()
        for (r in rows) {
            counts[r.category] = (counts[r.category] ?: 0) + 1
            if (now - r.epochMs > 14L * 86_400_000L) stale++
        }
        counts.forEach { (k, v) -> byCategory.put(k, v) }

        val floorMs = client.floorRemainingMs(now)
        return JSONObject()
            .put("objects", rows.size)
            .put("by_category", byCategory)
            .put("stale_over_14d", stale)
            .put("profile", prefs.profile)
            .put("include_debris", prefs.includeDebris)
            .put("last_refresh_ms", prefs.lastRefreshMs)
            .put("last_fetch_ms", prefs.lastFetchMs)
            .put("fetch_allowed_in_ms", floorMs)
            .put("may_fetch", floorMs == 0L)
            .put("rate_limited_until_ms", prefs.rateLimitedUntilMs)
            .put("refreshing", isRefreshing())
            .put("progress", progress)
            .put("progress_fraction", progressFraction)
            .put("satcat_loaded", satcat.isLoaded())
            .put("satcat_fetched_ms", satcat.fetchedAtMs)
            .put("last_report", lastRefreshReport ?: JSONObject())
            .put("upstream_note", UPSTREAM_NOTE)
    }

    // --- one object --------------------------------------------------------

    fun satelliteJson(noradId: Int): JSONObject? {
        awaitLoaded()
        val r = store.get(noradId) ?: return null
        val (periodS, perigee, apogee) = Tle.orbitGeometry(r.meanMotion, r.eccentricity)
        val ageDays = (System.currentTimeMillis() - r.epochMs) / 86_400_000.0
        val sc = satcat.tracked[noradId]
        return JSONObject()
            .put("norad_id", r.noradId)
            .put("name", r.name)
            .put("category", r.category)
            .put("tle_line1", r.line1)
            .put("tle_line2", r.line2)
            .put("epoch_utc", iso(r.epochMs))
            .put("tle_age_days", round1(ageDays))
            .put("mean_motion", r.meanMotion)
            .put("eccentricity", r.eccentricity)
            .put("inclination_deg", r.inclinationDeg)
            .put("period_min", round1(periodS / 60.0))
            .put("perigee_km", round1(perigee))
            .put("apogee_km", round1(apogee))
            .put("orbit_class", Tle.classifyOrbit(periodS / 60.0, apogee, perigee))
            .put("rcs_m2", sc?.rcsM2 ?: 0.0)
            .put("object_type", Tle.classifyType(r.name, sc?.type))
            .put("object_type_source", if (sc?.type != null && sc.type != "unknown")
                "SATCAT" else "name")
            .put("launch_date", sc?.launchDate ?: "")
            .put("country", sc?.country ?: "")
            .put("accuracy", accuracyJson(ageDays))
            .put("decay", decayJson(r))
    }

    /**
     * Along-track error, stated as a range rather than a number.
     *
     * SGP4 is roughly a kilometre at epoch and degrades by 1-3 km/day. Both
     * ends of that are quoted because the true figure depends on the object's
     * drag and on how good the fit was, neither of which is in a TLE.
     */
    private fun accuracyJson(ageDays: Double): JSONObject {
        val lo = 1.0 + 1.0 * ageDays
        val hi = 1.0 + 3.0 * ageDays
        val badge = when {
            ageDays < 2 -> "good"
            ageDays < 7 -> "fair"
            ageDays < 14 -> "stale"
            else -> "unreliable"
        }
        return JSONObject()
            .put("badge", badge)
            .put("along_track_km_low", round1(lo))
            .put("along_track_km_high", round1(hi))
            .put("note", ACCURACY_NOTE)
    }

    // --- reentry watch -----------------------------------------------------

    /**
     * Days to reentry from the measured drift in mean motion.
     *
     * Mean motion rises as an orbit decays. With `a` from Kepler and
     * `a ∝ n^(-2/3)`, a measured `dn/dt` gives `da/dt = -(2/3)(a/n)(dn/dt)`
     * with no atmosphere model at all; extrapolating that to 120 km is the
     * estimate. Drag accelerates as the orbit drops, so a linear extrapolation
     * runs systematically long -- reported as an upper bound rather than
     * multiplied by a fudge factor.
     *
     * Refused outright when the two element sets are less than a day apart
     * (that measures fit noise), when mean motion is falling (that is a burn,
     * not decay), and when eccentricity exceeds 0.1 (drag acts at perigee and
     * circularises an ellipse, so projecting perigee downwards is simply the
     * wrong model).
     */
    fun decayJson(r: TleStore.Record): JSONObject {
        val out = JSONObject()
            .put("days_to_reentry", JSONObject.NULL)
            .put("verdict", "unknown")
        val (_, perigee, apogee) = Tle.orbitGeometry(r.meanMotion, r.eccentricity)
        out.put("perigee_km", round1(perigee)).put("apogee_km", round1(apogee))
        val eccentric = r.eccentricity > MAX_ECC_FOR_DECAY

        if (r.meanMotion <= 0) return out
        if (r.prevMeanMotion <= 0 || r.prevEpochMs <= 0) {
            return out.put("basis", "no previous element set")
                .put("verdict", fallbackVerdict(perigee, eccentric))
        }
        val baselineDays = (r.epochMs - r.prevEpochMs) / 86_400_000.0
        if (baselineDays < 1.0) {
            return out.put("basis",
                "element sets only ${round1(baselineDays * 24)} h apart")
                .put("verdict", fallbackVerdict(perigee, eccentric))
        }
        val dnDt = (r.meanMotion - r.prevMeanMotion) / baselineDays
        out.put("mean_motion_rate_rev_day2", dnDt)
        if (dnDt <= 0) {
            return out.put("basis", "mean motion not increasing")
                .put("verdict", fallbackVerdict(perigee, eccentric))
        }
        if (eccentric) {
            return out.put("basis",
                "eccentricity ${"%.3f".format(r.eccentricity)} is too high for " +
                    "this method: drag lowers apogee and leaves perigee nearly " +
                    "fixed, so extrapolating perigee downwards would be the wrong model")
        }
        val n = r.meanMotion * 2.0 * Math.PI / 86400.0
        val a = cbrt(Tle.MU_EARTH / (n * n))
        val daDt = -(2.0 / 3.0) * (a / r.meanMotion) * dnDt
        if (daDt >= 0) return out
        val drop = perigee - REENTRY_ALTITUDE_KM
        if (drop <= 0) {
            return out.put("days_to_reentry", 0.0)
                .put("basis", "already below the reentry altitude")
                .put("verdict", "imminent")
        }
        val days = drop / abs(daDt)
        return out.put("days_to_reentry", round1(days))
            .put("basis", "measured dn/dt over a ${round1(baselineDays)} day " +
                "baseline; linear extrapolation, so this is an upper bound")
            .put("verdict", when {
                days < 14 -> "imminent"
                days < 90 -> "weeks"
                days < 730 -> "months"
                else -> "years"
            })
    }

    private fun fallbackVerdict(perigeeKm: Double, eccentric: Boolean): String = when {
        eccentric -> "unknown"
        perigeeKm < REENTRY_ALTITUDE_KM -> "imminent"
        perigeeKm < 200 -> "weeks"
        perigeeKm < 300 -> "months"
        perigeeKm < 600 -> "years"
        else -> "stable"
    }

    /** Objects whose orbit is low enough to be worth watching, worst first. */
    fun reentryWatchJson(limit: Int = 40): JSONArray {
        awaitLoaded()
        val out = ArrayList<Pair<Double, JSONObject>>()
        for (r in store.snapshot()) {
            val (_, perigee, _) = Tle.orbitGeometry(r.meanMotion, r.eccentricity)
            if (perigee > REENTRY_PERIGEE_KM || perigee <= 0) continue
            if (r.eccentricity > MAX_ECC_FOR_DECAY) continue
            val d = decayJson(r)
            val days = if (d.isNull("days_to_reentry")) Double.MAX_VALUE
            else d.optDouble("days_to_reentry", Double.MAX_VALUE)
            val obj = JSONObject()
                .put("norad_id", r.noradId).put("name", r.name)
                .put("category", r.category).put("decay", d)
                .put("object_type", Tle.classifyType(r.name, satcat.tracked[r.noradId]?.type))
            // Rank by measured lifetime where we have one, and by perigee where
            // we do not, so an object with no baseline still surfaces rather
            // than sinking below everything that happens to have two TLEs.
            out.add((if (days == Double.MAX_VALUE) 1e6 + perigee else days) to obj)
        }
        out.sortBy { it.first }
        val arr = JSONArray()
        out.take(limit).forEach { arr.put(it.second) }
        return arr
    }

    /**
     * The debris picture: catalogued census beside tracked coverage.
     *
     * The two are reported separately and the gap is stated, because they
     * answer different questions and adding them together answers neither.
     */
    fun debrisSummaryJson(): JSONObject {
        awaitLoaded()
        val rows = store.snapshot()
        var trackedDebris = 0
        val shellTracked = HashMap<Int, Int>()
        var trackedRockets = 0
        for (r in rows) {
            val t = Tle.classifyType(r.name, satcat.tracked[r.noradId]?.type)
            if (t == "debris") trackedDebris++
            if (t == "rocket") trackedRockets++
            val (_, perigee, apogee) = Tle.orbitGeometry(r.meanMotion, r.eccentricity)
            val mean = (perigee + apogee) / 2.0
            if (mean in 0.0..Satcat.SHELL_MAX_KM) {
                val bin = (mean / Satcat.SHELL_KM).toInt()
                shellTracked[bin] = (shellTracked[bin] ?: 0) + 1
            }
        }

        val shells = JSONArray()
        val maxBin = (Satcat.SHELL_MAX_KM / Satcat.SHELL_KM).toInt()
        for (bin in 0 until maxBin) {
            val census = satcat.shells[bin]
            val tracked = shellTracked[bin] ?: 0
            if (census == null && tracked == 0) continue
            shells.put(JSONObject()
                .put("alt_low_km", (bin * Satcat.SHELL_KM).roundToInt())
                .put("alt_high_km", ((bin + 1) * Satcat.SHELL_KM).roundToInt())
                .put("payload", census?.get(0) ?: 0)
                .put("rocket", census?.get(1) ?: 0)
                .put("debris", census?.get(2) ?: 0)
                .put("tracked", tracked))
        }

        return JSONObject()
            .put("catalogued", JSONObject()
                .put("available", satcat.isLoaded())
                .put("total_ever", satcat.totalRows)
                .put("in_orbit", satcat.inOrbit)
                .put("decayed", satcat.decayed)
                .put("payload", satcat.byType["payload"] ?: 0)
                .put("rocket", satcat.byType["rocket"] ?: 0)
                .put("debris", satcat.byType["debris"] ?: 0)
                .put("unknown", satcat.byType["unknown"] ?: 0))
            .put("tracked", JSONObject()
                .put("objects", rows.size)
                .put("debris", trackedDebris)
                .put("rocket", trackedRockets)
                .put("payload", rows.size - trackedDebris - trackedRockets)
                .put("include_debris", prefs.includeDebris)
                .put("profile", prefs.profile))
            .put("shells", shells)
            .put("shell_km", Satcat.SHELL_KM)
            .put("note", DEBRIS_NOTE)
            .put("events", breakupEventsJson())
    }

    /**
     * The four breakup events CelesTrak publishes as their own groups.
     *
     * Each carries its historical catalogued fragment count as context beside
     * the live count from this catalogue. The two differ, because fragments
     * decay and because a group this phone does not fetch contributes nothing.
     * Events with zero tracked fragments are still listed: an event silently
     * missing from the table reads as "this never happened" rather than "that
     * group is not being fetched".
     */
    private fun breakupEventsJson(): JSONArray {
        val events = listOf(
            Triple("Fengyun-1C", 2007, 3532),
            Triple("Iridium 33", 2009, 628),
            Triple("Cosmos 2251", 2009, 1668),
            Triple("Cosmos 1408", 2021, 1784),
        )
        val prefixes = mapOf(
            "Fengyun-1C" to "FENGYUN 1C",
            "Iridium 33" to "IRIDIUM 33",
            "Cosmos 2251" to "COSMOS 2251",
            "Cosmos 1408" to "COSMOS 1408",
        )
        val rows = store.snapshot()
        val arr = JSONArray()
        for ((name, year, catalogued) in events) {
            val prefix = prefixes[name] ?: name.uppercase()
            val live = rows.count {
                it.name.uppercase().startsWith(prefix) && it.name.uppercase().contains("DEB")
            }
            arr.put(JSONObject()
                .put("name", name).put("year", year)
                .put("catalogued_fragments", catalogued)
                .put("tracked_fragments", live)
                .put("group_fetched", prefs.includeDebris))
        }
        return arr
    }

    // --- helpers -----------------------------------------------------------

    companion object {
        private const val TAG = "apogee.station"
        const val MAX_ECC_FOR_DECAY = 0.1
        const val REENTRY_ALTITUDE_KM = 120.0
        const val REENTRY_PERIGEE_KM = 300.0

        const val ACCURACY_NOTE =
            "SGP4 is roughly kilometre-accurate at epoch and degrades by " +
                "1-3 km/day. Check the TLE age badge before trusting a position."

        const val UPSTREAM_NOTE =
            "CelesTrak serves this catalogue for free and asks clients not to " +
                "poll. This app will not fetch more often than once every 8 hours, " +
                "spaces requests 2.5 s apart, and stands down for 15 minutes on a " +
                "403 or 429 rather than retrying."

        const val DEBRIS_NOTE =
            "Catalogued and tracked are different populations and must not be " +
                "added together. Catalogued comes from SATCAT and covers every " +
                "object ever numbered; tracked is what this phone holds current " +
                "elements for and can actually propagate."

        private val ISO: ThreadLocal<SimpleDateFormat> = object : ThreadLocal<SimpleDateFormat>() {
            override fun initialValue() =
                SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", Locale.US).apply {
                    timeZone = TimeZone.getTimeZone("UTC")
                }
        }

        fun iso(ms: Long): String = ISO.get()!!.format(java.util.Date(ms))

        fun round1(v: Double): Double =
            if (v.isNaN() || v.isInfinite()) 0.0 else Math.round(v * 10.0) / 10.0

        fun humanDuration(ms: Long): String {
            val minutes = ms / 60000
            return when {
                minutes < 60 -> "$minutes min"
                else -> "${minutes / 60} h ${minutes % 60} min"
            }
        }

        /** JSON string literal, including the quotes. */
        fun jsonString(s: String): String {
            val sb = StringBuilder(s.length + 2)
            sb.append('"')
            for (c in s) {
                when {
                    c == '"' -> sb.append("\\\"")
                    c == '\\' -> sb.append("\\\\")
                    c == '\n' -> sb.append("\\n")
                    c == '\r' -> sb.append("\\r")
                    c == '\t' -> sb.append("\\t")
                    c < ' ' -> sb.append(String.format("\\u%04x", c.code))
                    else -> sb.append(c)
                }
            }
            sb.append('"')
            return sb.toString()
        }
    }
}
