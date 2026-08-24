package org.apogee.tracker.data

/**
 * The CelesTrak GP groups this app fetches, and the category each one lands in.
 *
 * Order matters, exactly as on the station: the first group an object appears
 * in wins, so specific groups precede general ones and the `active` catch-all
 * runs last.
 *
 * The phone departs from the station in one way. A full refresh is ~30 requests
 * at 2.5 s spacing plus several megabytes, which is a poor thing to inflict on
 * a handset the first time it is opened -- and most of that payload is
 * constellation traffic nobody points a phone at. So the default profile is
 * `core`: the groups you would actually stand outside and look for, roughly
 * 2,000 objects and about a minute. `full` is one tap away in Settings.
 */
object Groups {

    data class Group(
        val name: String,
        val category: String,
        val core: Boolean,
        val debris: Boolean = false,
    )

    /**
     * The four breakup events CelesTrak publishes as their own groups.
     *
     * Never fetched unless asked for. They roughly double the object count and
     * every one of them is a fragment nobody observes with a phone — but they
     * are the only way to see a debris cloud as a cloud rather than as a number
     * in a census, and the reentry watch has far more to work with once they
     * are held. The switch is in the debris screen, next to the count it
     * changes.
     */
    val DEBRIS: List<Group> = listOf(
        Group("cosmos-1408-debris", "debris", core = false, debris = true),
        Group("fengyun-1c-debris", "debris", core = false, debris = true),
        Group("iridium-33-debris", "debris", core = false, debris = true),
        Group("cosmos-2251-debris", "debris", core = false, debris = true),
    )

    val ALL: List<Group> = listOf(
        Group("stations", "stations", core = true),
        Group("visual", "visual", core = true),
        Group("amateur", "amateur", core = true),
        Group("cubesat", "cubesat", core = false),
        Group("weather", "weather", core = true),
        Group("goes", "weather", core = false),
        Group("resource", "earth-obs", core = true),
        Group("science", "science", core = true),
        Group("geodetic", "science", core = false),
        Group("engineering", "science", core = false),
        Group("education", "science", core = false),
        Group("gps-ops", "navigation", core = true),
        Group("glo-ops", "navigation", core = false),
        Group("galileo", "navigation", core = false),
        Group("beidou", "navigation", core = false),
        Group("sbas", "navigation", core = false),
        Group("starlink", "starlink", core = false),
        Group("oneweb", "comms", core = false),
        Group("iridium-NEXT", "comms", core = true),
        Group("geo", "geostationary", core = false),
        Group("intelsat", "comms", core = false),
        Group("ses", "comms", core = false),
        Group("orbcomm", "comms", core = false),
        Group("globalstar", "comms", core = false),
        Group("military", "military", core = false),
        Group("radar", "military", core = false),
        Group("tdrss", "comms", core = false),
        Group("argos", "earth-obs", core = false),
        Group("planet", "earth-obs", core = false),
        Group("spire", "earth-obs", core = false),
        // Catch-all, always last so it only labels what nothing else claimed.
        Group("active", "other", core = false),
    )

    fun forProfile(profile: String, includeDebris: Boolean = false): List<Group> {
        val base = if (profile == "full") ALL else ALL.filter { it.core }
        // Debris last: the categorised groups claim their objects first, so a
        // fragment that also appears elsewhere keeps the more specific label.
        return if (includeDebris) base + DEBRIS else base
    }
}
