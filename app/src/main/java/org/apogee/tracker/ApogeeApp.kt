package org.apogee.tracker

import android.app.Application
import org.apogee.tracker.data.Station

/**
 * One [Station] per process.
 *
 * The catalogue is several megabytes and takes a moment to parse; rebuilding it
 * on every configuration change would make rotating the phone cost more than
 * propagating the entire sky. It lives here and outlives the activity.
 */
class ApogeeApp : Application() {

    lateinit var station: Station
        private set

    override fun onCreate() {
        super.onCreate()
        station = Station(this)
        // Off the main thread: a cold start must paint the sky before it has
        // finished reading 13,000 element sets from disk.
        station.io.execute { station.loadFromDisk() }
    }
}
