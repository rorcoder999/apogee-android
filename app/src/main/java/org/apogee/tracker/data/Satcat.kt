package org.apogee.tracker.data

import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/**
 * The SATCAT census.
 *
 * Two populations that must never be added together:
 *
 *   **Catalogued** -- every object ever assigned a number, whether or not this
 *   phone holds elements for it. That is what answers "how much debris is up
 *   there", and it does not depend on which GP groups were fetched.
 *
 *   **Tracked** -- the objects in [TleStore], which is what this device can
 *   actually propagate.
 *
 * A UI showing only the second number would announce that low Earth orbit is
 * clean; showing only the first would claim a coverage the phone does not have.
 * Both are kept here, and the debris screen shows both with the gap explained.
 *
 * The raw CSV is ~9 MB and 70,000 rows. It is streamed, reduced to aggregates
 * plus a per-object row for the few thousand objects we actually track, and
 * then thrown away -- storing it whole on a phone would be the largest thing in
 * the app for no gain.
 */
class Satcat(private val file: File) {

    /** Per-object detail, kept only for objects we hold elements for. */
    data class Row(val type: String, val rcsM2: Double, val launchDate: String, val country: String)

    var totalRows = 0; private set
    var inOrbit = 0; private set
    var decayed = 0; private set

    /** In-orbit counts by normalised type. */
    val byType = LinkedHashMap<String, Int>()

    /** 50 km shells: index = floor(meanAlt / 50), value = [payload, rocket, debris]. */
    val shells = HashMap<Int, IntArray>()

    val tracked = HashMap<Int, Row>()

    var fetchedAtMs = 0L; private set

    fun isLoaded(): Boolean = totalRows > 0

    /**
     * Normalise SATCAT's object-type abbreviations.
     *
     * SATCAT writes `PAY`, `R/B`, `DEB`, `UNK` -- not the long forms. A parser
     * written against the long forms silently reports zero payloads and zero
     * rocket bodies, which is a plausible-looking answer and completely wrong.
     * `UNK` and `TBA` fall through to `unknown` rather than being counted as
     * payloads: "to be assigned" is not evidence of a payload.
     */
    private fun normaliseType(raw: String): String = when (raw.trim().uppercase()) {
        "PAY", "PAYLOAD" -> "payload"
        "R/B", "ROCKET BODY", "RB" -> "rocket"
        "DEB", "DEBRIS" -> "debris"
        else -> "unknown"
    }

    /**
     * Stream-parse the CSV, keeping only aggregates and the tracked subset.
     *
     * @param trackedIds objects we hold elements for; their rows are retained.
     */
    fun parse(csv: String, trackedIds: Set<Int>) {
        totalRows = 0; inOrbit = 0; decayed = 0
        byType.clear(); shells.clear(); tracked.clear()

        val lines = csv.lineSequence().iterator()
        if (!lines.hasNext()) return
        val header = splitCsv(lines.next()).map { it.trim().uppercase() }
        fun col(vararg names: String): Int {
            for (n in names) {
                val i = header.indexOf(n)
                if (i >= 0) return i
            }
            return -1
        }
        val cNorad = col("NORAD_CAT_ID")
        val cType = col("OBJECT_TYPE")
        val cDecay = col("DECAY_DATE")
        val cPeri = col("PERIGEE")
        val cApo = col("APOGEE")
        val cRcs = col("RCS")
        val cLaunch = col("LAUNCH_DATE")
        val cCountry = col("COUNTRY", "OWNER")
        if (cNorad < 0 || cType < 0) {
            Log.e(TAG, "SATCAT header not recognised: $header")
            return
        }

        while (lines.hasNext()) {
            val line = lines.next()
            if (line.isBlank()) continue
            val f = splitCsv(line)
            if (f.size <= cType) continue
            totalRows++
            val type = normaliseType(f[cType])
            val isDecayed = cDecay >= 0 && f.size > cDecay && f[cDecay].isNotBlank()
            if (isDecayed) {
                decayed++
                continue
            }
            inOrbit++
            byType[type] = (byType[type] ?: 0) + 1

            val peri = f.getOrNull(cPeri)?.toDoubleOrNull()
            val apo = f.getOrNull(cApo)?.toDoubleOrNull()
            if (peri != null && apo != null && apo > 0) {
                val mean = (peri + apo) / 2.0
                if (mean in 0.0..SHELL_MAX_KM) {
                    val bin = (mean / SHELL_KM).toInt()
                    val cell = shells.getOrPut(bin) { IntArray(3) }
                    when (type) {
                        "payload" -> cell[0]++
                        "rocket" -> cell[1]++
                        "debris" -> cell[2]++
                    }
                }
            }

            val id = f.getOrNull(cNorad)?.trim()?.toIntOrNull() ?: continue
            if (id in trackedIds) {
                tracked[id] = Row(
                    type = type,
                    rcsM2 = f.getOrNull(cRcs)?.toDoubleOrNull() ?: 0.0,
                    launchDate = f.getOrNull(cLaunch)?.trim() ?: "",
                    country = f.getOrNull(cCountry)?.trim() ?: "",
                )
            }
        }
        fetchedAtMs = System.currentTimeMillis()
        save()
    }

    private fun List<String>.getOrNull(i: Int): String? =
        if (i in 0 until size) this[i] else null

    /** Minimal RFC-4180 split: SATCAT quotes fields that contain commas. */
    private fun splitCsv(line: String): List<String> {
        val out = ArrayList<String>(16)
        val sb = StringBuilder()
        var inQuotes = false
        var i = 0
        while (i < line.length) {
            val c = line[i]
            when {
                c == '"' && inQuotes && i + 1 < line.length && line[i + 1] == '"' -> {
                    sb.append('"'); i++
                }
                c == '"' -> inQuotes = !inQuotes
                c == ',' && !inQuotes -> { out.add(sb.toString()); sb.setLength(0) }
                else -> sb.append(c)
            }
            i++
        }
        out.add(sb.toString())
        return out
    }

    // --- persistence: the reduction, never the CSV -------------------------

    fun save() {
        try {
            val o = JSONObject()
                .put("total", totalRows).put("in_orbit", inOrbit)
                .put("decayed", decayed).put("fetched_at", fetchedAtMs)
            o.put("by_type", JSONObject().also { j -> byType.forEach { (k, v) -> j.put(k, v) } })
            val sh = JSONObject()
            shells.forEach { (bin, cell) ->
                sh.put(bin.toString(), JSONArray().put(cell[0]).put(cell[1]).put(cell[2]))
            }
            o.put("shells", sh)
            val tr = JSONObject()
            tracked.forEach { (id, r) ->
                tr.put(id.toString(), JSONArray()
                    .put(r.type).put(r.rcsM2).put(r.launchDate).put(r.country))
            }
            o.put("tracked", tr)
            file.writeText(o.toString())
        } catch (e: Exception) {
            Log.e(TAG, "SATCAT save failed", e)
        }
    }

    fun load(): Boolean {
        if (!file.exists()) return false
        return try {
            val o = JSONObject(file.readText())
            totalRows = o.optInt("total")
            inOrbit = o.optInt("in_orbit")
            decayed = o.optInt("decayed")
            fetchedAtMs = o.optLong("fetched_at")
            byType.clear()
            o.optJSONObject("by_type")?.let { j ->
                j.keys().forEach { k -> byType[k] = j.optInt(k) }
            }
            shells.clear()
            o.optJSONObject("shells")?.let { j ->
                j.keys().forEach { k ->
                    val a = j.optJSONArray(k) ?: return@forEach
                    shells[k.toInt()] = intArrayOf(a.optInt(0), a.optInt(1), a.optInt(2))
                }
            }
            tracked.clear()
            o.optJSONObject("tracked")?.let { j ->
                j.keys().forEach { k ->
                    val a = j.optJSONArray(k) ?: return@forEach
                    tracked[k.toInt()] = Row(
                        a.optString(0), a.optDouble(1, 0.0), a.optString(2), a.optString(3))
                }
            }
            totalRows > 0
        } catch (e: Exception) {
            Log.e(TAG, "SATCAT load failed", e)
            false
        }
    }

    companion object {
        private const val TAG = "apogee.satcat"
        const val SHELL_KM = 50.0
        const val SHELL_MAX_KM = 2000.0
    }
}
