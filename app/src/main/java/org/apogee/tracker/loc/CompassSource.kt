package org.apogee.tracker.loc

import android.content.Context
import android.hardware.GeomagneticField
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.os.Build
import android.view.Surface
import android.view.WindowManager
import kotlin.math.abs
import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.sin

/**
 * Which way the phone is pointing, in degrees east of **true** north.
 *
 * The web layer used to get this from the WebView's `deviceorientation` event,
 * which is wrong here in three separate ways and silently so:
 *
 *   1. **It is magnetic, not true.** Magnetic declination reaches 20 degrees in
 *      parts of the world and is still several degrees across most of Europe
 *      and North America. On a sky dome that is a satellite drawn a finger's
 *      width from where it actually is, and nothing on screen says why.
 *   2. **It ignores the display rotation.** Turn the phone to landscape and the
 *      sensor frame turns with the device while the canvas does not, so the
 *      dome ends up ninety degrees out.
 *   3. **`alpha` is not referenced to north at all** unless the platform happens
 *      to fire `deviceorientationabsolute`, which Android WebView does not
 *      guarantee. A relative heading looks entirely plausible and is simply the
 *      angle from wherever the phone was when the listener attached.
 *
 * So the heading is computed here instead, from the rotation-vector sensor,
 * corrected for declination with [GeomagneticField] and remapped for the
 * current display rotation. The calibration state comes with it, because a
 * magnetometer that needs a figure-of-eight is the single most common reason a
 * compass is confidently wrong.
 */
class CompassSource(private val context: Context) {

    /** (trueHeadingDeg, pitchDeg, rollDeg, accuracy 0..3, declinationDeg). */
    fun interface Listener {
        fun onHeading(heading: Double, pitch: Double, roll: Double,
                      accuracy: Int, declination: Double)
    }

    private val sensors =
        context.getSystemService(Context.SENSOR_SERVICE) as? SensorManager

    private val rotationVector: Sensor? =
        sensors?.getDefaultSensor(Sensor.TYPE_ROTATION_VECTOR)
            ?: sensors?.getDefaultSensor(Sensor.TYPE_GEOMAGNETIC_ROTATION_VECTOR)

    private var listener: Listener? = null
    private var declination = 0.0
    private var accuracy = SensorManager.SENSOR_STATUS_ACCURACY_HIGH

    private val rotation = FloatArray(9)
    private val remapped = FloatArray(9)
    private val orientation = FloatArray(3)

    // Circularly smoothed, so the dome does not jitter with every sample and
    // does not flip end for end when the heading crosses north.
    private var smoothedSin = 0.0
    private var smoothedCos = 0.0
    private var haveSample = false
    private var lastEmitMs = 0L
    private var lastEmitted = Double.NaN

    fun isAvailable(): Boolean = rotationVector != null

    /** Declination needs a position; call this whenever the observer moves. */
    fun setObserver(latDeg: Double, lonDeg: Double, altM: Double) {
        declination = GeomagneticField(
            latDeg.toFloat(), lonDeg.toFloat(), altM.toFloat(),
            System.currentTimeMillis()
        ).declination.toDouble()
    }

    fun start(listener: Listener) {
        val sensor = rotationVector ?: return
        this.listener = listener
        haveSample = false
        // GAME rate is about 50 Hz. That is more than the screen needs, but the
        // smoothing wants the samples; the *emit* is throttled instead.
        sensors?.registerListener(events, sensor, SensorManager.SENSOR_DELAY_GAME)
    }

    fun stop() {
        sensors?.unregisterListener(events)
        listener = null
    }

    private val events = object : SensorEventListener {
        override fun onSensorChanged(event: SensorEvent) {
            if (event.sensor.type != Sensor.TYPE_ROTATION_VECTOR &&
                event.sensor.type != Sensor.TYPE_GEOMAGNETIC_ROTATION_VECTOR
            ) return

            SensorManager.getRotationMatrixFromVector(rotation, event.values)

            // The sensor frame is fixed to the device; the canvas is fixed to
            // the display. Remap one onto the other or landscape reads 90 out.
            val (axisX, axisY) = when (displayRotation()) {
                Surface.ROTATION_90 -> SensorManager.AXIS_Y to SensorManager.AXIS_MINUS_X
                Surface.ROTATION_180 -> SensorManager.AXIS_MINUS_X to SensorManager.AXIS_MINUS_Y
                Surface.ROTATION_270 -> SensorManager.AXIS_MINUS_Y to SensorManager.AXIS_X
                else -> SensorManager.AXIS_X to SensorManager.AXIS_Y
            }
            SensorManager.remapCoordinateSystem(rotation, axisX, axisY, remapped)
            SensorManager.getOrientation(remapped, orientation)

            val magneticDeg = Math.toDegrees(orientation[0].toDouble())
            val pitch = Math.toDegrees(orientation[1].toDouble())
            val roll = Math.toDegrees(orientation[2].toDouble())
            val trueDeg = ((magneticDeg + declination) % 360.0 + 360.0) % 360.0

            // Smoothed as a unit vector rather than as an angle: averaging 359
            // and 1 the naive way gives 180, and a dome that swings through
            // south whenever you face north is worse than no smoothing at all.
            val rad = Math.toRadians(trueDeg)
            if (!haveSample) {
                smoothedSin = sin(rad); smoothedCos = cos(rad); haveSample = true
            } else {
                val k = 0.18
                smoothedSin += (sin(rad) - smoothedSin) * k
                smoothedCos += (cos(rad) - smoothedCos) * k
            }
            var heading = Math.toDegrees(atan2(smoothedSin, smoothedCos))
            if (heading < 0) heading += 360.0

            val now = System.currentTimeMillis()
            val moved = lastEmitted.isNaN() ||
                abs(((heading - lastEmitted + 540) % 360) - 180) > 0.4
            // Every sample crosses a JNI boundary and a JavaScript evaluation,
            // so 50 Hz of unchanged headings is pure waste.
            if (now - lastEmitMs < 66 || !moved) return
            lastEmitMs = now
            lastEmitted = heading
            listener?.onHeading(heading, pitch, roll, accuracy, declination)
        }

        override fun onAccuracyChanged(sensor: Sensor?, acc: Int) {
            accuracy = acc
        }
    }

    @Suppress("DEPRECATION")
    private fun displayRotation(): Int = try {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            context.display?.rotation ?: Surface.ROTATION_0
        } else {
            (context.getSystemService(Context.WINDOW_SERVICE) as WindowManager)
                .defaultDisplay.rotation
        }
    } catch (_: Exception) {
        Surface.ROTATION_0
    }
}
