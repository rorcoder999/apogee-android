package org.apogee.tracker.data

import android.util.Log
import java.io.File

/**
 * The catalogue: one current element set per object, plus the previous one's
 * mean motion.
 *
 * Held as a single tab-separated file rather than SQLite. The access pattern is
 * "write the whole thing after a refresh, read the whole thing at launch" --
 * there are no queries, because every query the UI asks is answered by the
 * JavaScript side against the in-memory bundle. A 13,000-object file is about
 * 2.4 MB and loads in well under a second.
 *
 * Line format (tabs, and TLE lines contain none):
 *
 *     noradId  category  prevMeanMotion  prevEpochMs  name  line1  line2
 *
 * `prevMeanMotion` is what makes the reentry watch possible: mean motion rises
 * as an orbit decays, so a measured dn/dt gives da/dt with no atmosphere model
 * at all. It is only written when a refresh brings a *changed* element set, so
 * on a freshly populated catalogue every row reads "no previous element set" --
 * which is correct, not a bug.
 */
class TleStore(private val file: File) {

    data class Record(
        val noradId: Int,
        var name: String,
        var line1: String,
        var line2: String,
        var category: String,
        var epochMs: Long,
        var meanMotion: Double,
        var eccentricity: Double,
        var inclinationDeg: Double,
        var prevMeanMotion: Double = 0.0,
        var prevEpochMs: Long = 0L,
    )

    private val records = LinkedHashMap<Int, Record>()

    val size: Int get() = records.size

    fun snapshot(): List<Record> = synchronized(records) { records.values.toList() }

    fun get(noradId: Int): Record? = synchronized(records) { records[noradId] }

    // --- ingest ------------------------------------------------------------

    data class IngestResult(val accepted: Int, val rejected: Int, val fresh: Int)

    /**
     * Merge one GP group's TLE text into the catalogue.
     *
     * `firstWins` mirrors the station: categorised groups are fetched before
     * the `active` catch-all, so an object already labelled `stations` must not
     * be relabelled `other` when the catch-all arrives. The *elements* are
     * still taken from whichever copy is newer.
     */
    fun ingestTle(text: String, category: String, firstWins: Boolean = true): IngestResult {
        var accepted = 0
        var rejected = 0
        var fresh = 0
        val lines = text.split('\n')
        var i = 0
        synchronized(records) {
            while (i + 2 < lines.size) {
                val name = lines[i].trim()
                val l1 = lines[i + 1].trimEnd('\r', '\n')
                val l2 = lines[i + 2].trimEnd('\r', '\n')
                i += 3
                if (l1.length < 69 || l2.length < 69 || l1[0] != '1' || l2[0] != '2') {
                    // Lost sync with the 3-line grouping -- a blank line, or a
                    // truncated download. Step forward one line and try to
                    // re-acquire rather than discarding the rest of the group.
                    if (name.isNotEmpty() || l1.isNotEmpty()) rejected++
                    i -= 2
                    continue
                }
                if (!Tle.checksumOk(l1) || !Tle.checksumOk(l2)) {
                    rejected++
                    continue
                }
                val el = Tle.parse(l1, l2)
                if (el == null) {
                    rejected++
                    continue
                }
                val id = try {
                    l1.substring(2, 7).trim().toInt()
                } catch (_: Exception) {
                    rejected++; continue
                }

                val existing = records[id]
                if (existing == null) {
                    records[id] = Record(
                        noradId = id, name = name.ifEmpty { "OBJECT $id" },
                        line1 = l1, line2 = l2, category = category,
                        epochMs = el.epochMs, meanMotion = el.meanMotion,
                        eccentricity = el.eccentricity, inclinationDeg = el.inclinationDeg,
                    )
                    fresh++
                } else {
                    if (el.epochMs > existing.epochMs) {
                        // Only a genuinely newer element set updates the decay
                        // history. Re-ingesting the same TLE from a second
                        // group would otherwise set prev == current and make
                        // dn/dt read as exactly zero.
                        existing.prevMeanMotion = existing.meanMotion
                        existing.prevEpochMs = existing.epochMs
                        existing.line1 = l1
                        existing.line2 = l2
                        existing.epochMs = el.epochMs
                        existing.meanMotion = el.meanMotion
                        existing.eccentricity = el.eccentricity
                        existing.inclinationDeg = el.inclinationDeg
                        if (name.isNotEmpty()) existing.name = name
                    }
                    if (!firstWins || existing.category == "other") existing.category = category
                }
                accepted++
            }
        }
        return IngestResult(accepted, rejected, fresh)
    }

    // --- persistence -------------------------------------------------------

    fun load(): Int {
        if (!file.exists()) return 0
        synchronized(records) {
            records.clear()
            try {
                file.bufferedReader().useLines { seq ->
                    for (line in seq) {
                        if (line.isEmpty() || line.startsWith("#")) continue
                        val f = line.split('\t')
                        if (f.size < 7) continue
                        val id = f[0].toIntOrNull() ?: continue
                        val el = Tle.parse(f[5], f[6]) ?: continue
                        records[id] = Record(
                            noradId = id, name = f[4], line1 = f[5], line2 = f[6],
                            category = f[1], epochMs = el.epochMs,
                            meanMotion = el.meanMotion, eccentricity = el.eccentricity,
                            inclinationDeg = el.inclinationDeg,
                            prevMeanMotion = f[2].toDoubleOrNull() ?: 0.0,
                            prevEpochMs = f[3].toLongOrNull() ?: 0L,
                        )
                    }
                }
            } catch (e: Exception) {
                Log.e(TAG, "catalogue load failed", e)
                records.clear()
            }
            return records.size
        }
    }

    /**
     * Write the catalogue.
     *
     * Via a temporary file and an atomic rename: a phone that is killed
     * mid-write must come back to the previous catalogue, not to a truncated
     * one that parses as half a sky.
     */
    fun save() {
        val tmp = File(file.parentFile, file.name + ".tmp")
        synchronized(records) {
            tmp.bufferedWriter().use { w ->
                w.write("#APOGEE catalogue v1\n")
                for (r in records.values) {
                    w.write(r.noradId.toString()); w.write("\t")
                    w.write(r.category); w.write("\t")
                    w.write(r.prevMeanMotion.toString()); w.write("\t")
                    w.write(r.prevEpochMs.toString()); w.write("\t")
                    w.write(r.name.replace('\t', ' ')); w.write("\t")
                    w.write(r.line1); w.write("\t")
                    w.write(r.line2); w.write("\n")
                }
            }
        }
        if (!tmp.renameTo(file)) {
            file.delete()
            if (!tmp.renameTo(file)) Log.e(TAG, "catalogue save could not be committed")
        }
    }

    fun clear() {
        synchronized(records) { records.clear() }
        file.delete()
    }

    companion object {
        private const val TAG = "apogee.store"
    }
}
