package org.apogee.tracker.data

import kotlin.math.PI
import kotlin.math.cbrt

/**
 * Two-line element parsing and the small amount of orbital geometry the native
 * side needs.
 *
 * Propagation happens in JavaScript, in a worker, exactly as it does in the
 * station's browser client. What Kotlin needs from an element set is only what
 * is required to *organise* the catalogue: epoch (for the age badge), mean
 * motion and eccentricity (for the regime colour, the reentry watch, and the
 * pass search's reachability filter).
 */
object Tle {

    const val WGS84_A = 6378.137
    const val MU_EARTH = 398_600.4418

    data class Elements(
        val epochMs: Long,
        val meanMotion: Double,   // revolutions per day
        val eccentricity: Double,
        val inclinationDeg: Double,
        val bstar: Double,
    )

    /**
     * Validate a TLE line's trailing checksum.
     *
     * A corrupted element set that still parses is far worse than one that
     * fails outright: it produces a satellite that is somewhere plausible and
     * entirely wrong. Lines that do not check out are dropped at ingest.
     */
    fun checksumOk(line: String): Boolean {
        if (line.length < 69) return false
        var sum = 0
        for (i in 0 until 68) {
            val c = line[i]
            when {
                c in '0'..'9' -> sum += c - '0'
                c == '-' -> sum += 1
            }
        }
        val given = line[68]
        if (given !in '0'..'9') return false
        return sum % 10 == given - '0'
    }

    fun parse(line1: String, line2: String): Elements? {
        if (line1.length < 69 || line2.length < 69) return null
        if (line1[0] != '1' || line2[0] != '2') return null
        return try {
            val epochField = line1.substring(18, 32).trim()
            val epochMs = epochToUnixMs(epochField) ?: return null
            val meanMotion = line2.substring(52, 63).trim().toDouble()
            // The eccentricity field carries an assumed leading decimal point;
            // reading it as a plain number puts every orbit on a hyperbola.
            val ecc = ("0." + line2.substring(26, 33).trim()).toDouble()
            val incl = line2.substring(8, 16).trim().toDouble()
            Elements(epochMs, meanMotion, ecc, incl, parseExponential(line1.substring(53, 61)))
        } catch (_: Exception) {
            null
        }
    }

    /** "25217.51782528" -> unix ms. Two-digit years: 57-99 are 1900s. */
    fun epochToUnixMs(field: String): Long? {
        if (field.length < 5) return null
        return try {
            val yy = field.substring(0, 2).toInt()
            val year = if (yy < 57) 2000 + yy else 1900 + yy
            val dayOfYear = field.substring(2).toDouble()   // 1.0 == Jan 1 00:00
            val yearStart = java.util.GregorianCalendar(
                java.util.TimeZone.getTimeZone("UTC")
            ).apply {
                clear()
                set(year, 0, 1, 0, 0, 0)
            }.timeInMillis
            yearStart + ((dayOfYear - 1.0) * 86_400_000.0).toLong()
        } catch (_: Exception) {
            null
        }
    }

    /** TLE exponential notation: " 12345-3" means 0.12345e-3. */
    private fun parseExponential(field: String): Double {
        val s = field.trim()
        if (s.isEmpty()) return 0.0
        return try {
            val sign = if (s.startsWith("-")) -1.0 else 1.0
            val body = s.trimStart('+', '-')
            val expIdx = body.indexOfLast { it == '+' || it == '-' }
            if (expIdx <= 0) return 0.0
            val mantissa = ("0." + body.substring(0, expIdx)).toDouble()
            val exp = body.substring(expIdx).toInt()
            sign * mantissa * Math.pow(10.0, exp.toDouble())
        } catch (_: Exception) {
            0.0
        }
    }

    /**
     * Payload, rocket body, or debris — from the name.
     *
     * SATCAT knows this authoritatively, but SATCAT is a 9 MB download this app
     * does not make unless asked, and "you cannot tell a rocket stage from a
     * satellite until you download nine megabytes" is a poor answer. Catalogue
     * names carry the same information by convention: a fragment is suffixed
     * `DEB`, a spent stage `R/B`. Both conventions are near-universal in the
     * public catalogue, so the fallback is right almost always and wrong
     * harmlessly — an unlabelled object reads as a payload, which is what an
     * unlabelled object usually is.
     *
     * The SATCAT answer wins whenever it is present; see [Satcat].
     */
    fun classifyType(name: String, satcatType: String?): String {
        if (!satcatType.isNullOrBlank() && satcatType != "unknown") return satcatType
        val u = name.uppercase()
        return when {
            u.contains("DEB") || u.contains("FRAGMENT") || u.contains("COOLANT") ||
                u.contains("SHROUD") || u.contains("WESTFORD NEEDLE") -> "debris"
            u.contains("R/B") || u.contains("ROCKET BODY") || u.contains("AKM") ||
                u.contains("PKM") || u.endsWith(" RB") -> "rocket"
            else -> "payload"
        }
    }

    /** (period seconds, perigee altitude km, apogee altitude km). */
    fun orbitGeometry(meanMotionRevDay: Double, ecc: Double): Triple<Double, Double, Double> {
        val n = meanMotionRevDay * 2.0 * PI / 86400.0
        if (n <= 0) return Triple(0.0, 0.0, 0.0)
        val a = cbrt(MU_EARTH / (n * n))
        return Triple(2.0 * PI / n, a * (1.0 - ecc) - WGS84_A, a * (1.0 + ecc) - WGS84_A)
    }

    /**
     * Coarse orbital regime, matching the station's `classify_orbit`.
     *
     * The UI uses this to carry physics through colour, so the boundaries are
     * the conventional regime names rather than anything more precise. The
     * apogee/perigee spread is tested first: that spread is what defines HEO
     * (Molniya, Tundra, GTO) regardless of where the apogee lands.
     */
    fun classifyOrbit(periodMin: Double, apogeeKm: Double, perigeeKm: Double): String = when {
        apogeeKm - perigeeKm > 5000 -> "HEO"
        apogeeKm < 2000 -> "LEO"
        periodMin in 1400.0..1480.0 && apogeeKm > 30000 -> "GEO"
        apogeeKm < 35000 -> "MEO"
        apogeeKm < 37000 -> "GEO"
        else -> "HEO"
    }
}
