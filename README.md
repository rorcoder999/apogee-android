# APOGEE for Android

A satellite tracking station that fits in a pocket. Same catalogue, same
mathematics and the same refusals as the [board build](../apogee) — but the
phone plays both roles at once, and the interface is built for a screen you
hold at arm's length in the dark rather than a mission-control layout.

**Output:** `app/build/outputs/apk/debug/app-debug.apk` (2.6 MB)
and `app/build/outputs/apk/release/app-release.apk` (446 KB, signed, R8).

---

## What it does

| | |
|---|---|
| Catalogue | Fetched from CelesTrak on the device, stored locally, no server |
| Propagation | SGP4 in a Web Worker — the station's worker, unchanged |
| Pass prediction | Coarse scan → bisection → golden section, on the device |
| Works offline | Entirely, once elements are held. Only fetching needs a network |
| Sends data anywhere | No |

Five screens: **Sky** (a polar dome you point at the sky), **Passes** (the
schedule, with alerts), **Globe** (WebGL Earth, or a flat map, both of which
pan and pinch), **Catalogue** (search and filter the whole population), and
**Debris** (census, altitude shells, breakup events, reentry watch and
close-approach screening). Search is in the top bar on every screen; the
station panel behind the gear icon holds the observer, catalogue, alerts and
display.

**The compass is a real compass.** Heading comes from the rotation-vector
sensor, corrected to *true* north with the observer's magnetic declination and
remapped for the display rotation, with the calibration state shown. The
WebView's own `deviceorientation` is wrong here in three separate and silent
ways — it is magnetic rather than true (up to 20° out), it ignores display
rotation (90° out in landscape), and its `alpha` is not referenced to north at
all unless the platform happens to fire `deviceorientationabsolute`, which
Android does not guarantee. A graduated rose turns with the phone so you can
see it tracking rather than guess.

**Your phone's own receiver is on the dome.** Android will hand over its
`GnssStatus` — every GPS, GLONASS, Galileo and BeiDou satellite it is hearing,
with azimuth, elevation, signal strength and whether it is used in the fix.
They are drawn as hollow rings beside the propagated dots, sized by
carrier-to-noise. That is worth having for a reason beyond novelty: it is the
only *measurement* in the app. Everything else on the dome is a prediction from
an element set, and predictions are exactly what quietly goes wrong as elements
age — so the sky view becomes its own check.

**Layers.** The catalogue arrives already labelled by group, because each group
is fetched separately, so the layers are the constellations themselves rather
than a classification invented here: stations, navigation, Starlink, comms,
weather, science, military, debris, plus payload / rocket body / debris. A layer
switch narrows the *shared* mask, so the globe, the flat map, the sky dome and
the catalogue list all agree — one that only affected the view you happened to
be looking at would be a different bug in every other view.

**A home-screen widget** shows the next pass with a live countdown. It computes
nothing — it has no WebView and no propagator — so the app publishes its
already-computed schedule to it whenever the search finishes, which is also
whenever the observer or the catalogue changes, so the two cannot drift apart.
The countdown is a platform `Chronometer` in count-down mode rather than a
string this code refreshes: a widget updates by being woken, Android will not
grant a wakeup per second, and a hand-rolled countdown on a home screen is
therefore always either stale or expensive. The platform ticks it for free.

**The dome is an aiming device.** The rotation-vector sensor already reports
pitch alongside heading, and pitch is the missing half: heading says which way
you are facing, pitch says how far up you are tilted. Together they put a
crosshair on the dome, so finding a satellite becomes "move the phone until the
crosshair sits on the dot" instead of working out where 47° elevation on a
bearing of 210 is, in the dark.

**Share the sky** as a captioned image. Composed rather than screenshotted: the
dome is drawn onto a taller canvas with the observer, the timestamp and what is
on it. A sky chart with no position and no time is a picture of nothing — every
fact on it is true for one place and one instant, and the caption is what keeps
that true once the image leaves the app.

**Radio.** The Doppler readout tunes real frequencies: a small built-in table
of downlinks for the amateur satellites, the ISS and the APT weather birds,
with the corrected dial position to 10 Hz. A satellite approaching at 7 km/s
arrives about 10 kHz high on 437 MHz and leaves 10 kHz low — several channel
widths, and the single thing that makes an unprepared operator conclude the
satellite is not transmitting. The list is deliberately short rather than the
station's five-thousand-entry SatNOGS database: what an operator with a handheld
actually tunes, labelled as a starting point because transponders get switched.

**The Sun and the Moon are tappable**, with rise, set, astronomical dark, phase
and whether it is waxing or waning — the illuminated fraction alone cannot tell
those apart, and which one it is decides whether the week gets better or worse.

**Observing sites** can be saved and switched between: a tracker gets used from
home and from the field an hour away with an actual horizon, and re-typing
coordinates in the dark is how you compute a night's passes for the wrong county.

**Touch anything** on the dome, the globe or the map and its live telemetry
appears in a docked card — altitude, orbital speed, elevation and azimuth,
sub-point, period, footprint radius, illumination — without a sheet covering
the view you were reading. The full sheet is one button away. Long-press the
map to read the coordinates under your finger and set the observer there.

The schedule sorts **by time, peak elevation or brightness** — "what is next"
and "what is the best pass tonight" are different questions, and answering the
second by scrolling a thousand chronological rows is not answering it. Each
pass carries an **elevation-against-time profile**, because one that hangs at
40° for four minutes and one that spikes through 40° on its way to the zenith
share every number in the table and are not the same event.

Other things it does: a **watchlist** that narrows the sky and the schedule
together and drives the alerts; **payload / rocket body / debris** filters that
narrow every view at once; **follow mode**, which locks the globe camera to the
selected object; and **time travel** — scrub the clock and the whole catalogue,
the terminator and the ground tracks move with it.

---

## Build

Everything is present in this folder; nothing is downloaded except Gradle's
own dependencies.

```bash
./gradlew assembleDebug
```

The debug APK is signed with the standard debug key and installs directly:

```bash
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

For a release build, make a local signing key first — it is gitignored, and
losing it costs nothing but an uninstall:

```bash
powershell -ExecutionPolicy Bypass -File tools/make-keystore.ps1
```

```bash
./gradlew assembleRelease
```

Requires JDK 17+ and an Android SDK with platform 35. `local.properties` points
at the SDK and is machine-specific — regenerate it elsewhere.

---

## The architecture, and why it is this one

The board build splits the work: the UNO Q is the catalogue authority and the
observatory, the browser is the propagator and the renderer. The phone is both
halves of that, so the split survives as a process boundary instead of a
network one.

```
Kotlin                                  WebView
──────                                  ───────
TLE fetch, checksum, storage            SGP4 in a Web Worker
Upstream politeness (8 h / 2.5 s / 403) Pass search in a second worker
SATCAT census, reentry watch            three.js globe + three canvas views
Location, alarms, share, insets         Everything the user actually sees
Serves /api/* and the assets
        │                                      ▲
        └──── same-origin https ───────────────┘
              appassets.androidplatform.net
```

**The web layer is not a wrapper.** The station's front end already propagates
13,000 objects at 60 fps on this class of hardware — the phone was always the
client. Rewriting it in Compose would mean reimplementing SGP4 and every
coordinate transform a second time, and then reconciling two implementations
that disagree in the fourth decimal place. The station's verification section
exists because that class of duplication is expensive; this build does not
create another instance of it.

**It is served over https, not `file://`.** A `file://` document has an opaque
origin, which disables module scripts, Web Workers and `fetch` — and the
propagation worker is the entire reason this is fast. `WebViewAssetLoader`
gives the assets a real origin, and `/api/*` on that origin is answered in
Kotlin with the same paths and the same JSON the board serves. The front end
cannot tell the difference, and none of it touches the network.

The JavaScript bridge is deliberately narrow: location, vibrator, alarms, share
sheet, window insets, screen-on. Anything that is *data* goes through the API,
so the front end stays portable back to the board.

---

## What is different from the board build

**The default catalogue is smaller.** A full refresh is 31 requests at 2.5 s
spacing plus several megabytes, and most of that payload is constellation
traffic nobody points a phone at. The `core` profile is the groups you would
actually stand outside and look for — roughly 2,000 objects, about a minute.
`full` is one toggle away in the station panel.

**Pass search runs on the device.** A 24-hour search of 636 objects takes
940 ms on a desktop and a few seconds on a phone; the full catalogue is
proportionally longer, which is the other reason `core` is the default. It runs
in its own worker with progress and cancellation, so the sky view never stalls.

**There are alerts.** The one thing a phone does that a board cannot: an exact
alarm a few minutes before a tracked satellite rises, re-armed from a stored
schedule after a reboot. If the OS withholds the exact-alarm permission the app
says so rather than quietly firing late.

**There is a compass mode.** With it on, the dome rotates so that what is at the
top of the screen is what is in front of you. Holding a north-up chart while
facing south-west is a translation exercise nobody wants to do in the cold.

**Dark-adapted mode is a button, not a setting.** Deep red monochrome, one tap
from the station panel.

**Object type does not require the census.** SATCAT knows authoritatively
whether something is a payload, a spent stage or a fragment, but SATCAT is a
9 MB download, and "you cannot tell a rocket body from a satellite until you
download nine megabytes" is a poor answer. Catalogue names carry the same
information by convention — `R/B` for a stage, `DEB` for a fragment — so the
type filters work on a fresh install and the census only sharpens them.

**Debris clouds are opt-in.** The four breakup groups CelesTrak publishes
(Fengyun-1C, Iridium 33, Cosmos 2251, Cosmos 1408) roughly double the object
count, and every one of them is a fragment nobody observes with a phone. The
switch sits in the debris screen next to the count it changes. The *census* does
not depend on it and is right either way.

**Orbital speed costs nothing.** Vis-viva — `v² = μ(2/r − 1/a)` — takes the
radius from the frame the views are already drawing and the semi-major axis from
the element set, so the number needs no second propagation. It is Keplerian
rather than osculating, a few metres per second out, which is far inside
anything worth showing next to a name. (Checked against the ISS: 7.65 km/s,
true value 7.66.)

**Nothing is recomputed between frames that did not change between frames.**
The schedule screen used to remap every pass into the timeline's format inside
the render loop — three `Date` objects and three ISO strings per pass, a few
thousand passes, sixty times a second. Measured at 3 ms per frame on a desktop,
which is most of a frame budget on a phone and about eight thousand allocations
a second. The derived views are now built when the passes or the filters change
and not otherwise. In the same pass: the canvases redraw when their data moves
rather than on a frame clock (the propagator runs at 10 Hz, so sixty redraws a
second paints the same picture six times over); the "up now" list writes its
numbers into existing nodes instead of rebuilding ten rows and rebinding ten
listeners several times a second; the catalogue rebuilds only when the visible
row window actually changes, which took 60 scroll events from 60 rebuilds to 6;
and list taps are delegated rather than re-bound.

**The Moon is on the dome, with its phase.** Moonlight is why a magnitude 5
pass fails, so it belongs next to the satellites it will drown. Meeus's
abbreviated lunar theory — the largest periodic terms only, good to about a
third of a degree in position and a few percent in illuminated fraction, which
is far finer than "is tonight washed out". Verified to sweep new → full → new
over 29.5 days with the distance staying inside the real perigee/apogee range.

**three.js is not on the startup path.** It is 655 KB, and a static import
meant every cold start paid to fetch, parse and compile it — including the
launches that only ever ask "when does the ISS go over", which is most of them.
It now loads on first visit to the globe and is cached thereafter; measured as
zero bytes fetched before the ready mark, one request afterwards.

**Propagation follows the screen.** The dome and the globe are watched
continuously and get the full 10 Hz. The schedule, catalogue and debris screens
show numbers that change over minutes, and propagating 13,000 objects ten times
a second to feed a list nobody is watching move is a straight battery cost for
nothing — they get 2 Hz. Backgrounding stops it entirely.

**The render loop has a watchdog.** `requestAnimationFrame` is the right clock
for this and the wrong one to rely on alone — a WebView stops producing frames
in several situations that are not "the user has gone away", and a tracker whose
numbers quietly freeze while still on screen is worse than one that admits it is
asleep. If no frame arrives for 400 ms while the app is in the foreground, a
timer drives the same tick until frames come back.

**Time travel is free.** The propagation worker already takes a clock offset,
because on the board build the browser's clock is measured against the
station's and corrected. Feeding it a deliberate offset turns the live view into
a simulation: the dome, the globe, the map, the ground track and the terminator
all follow, because every one of them draws from the worker's frame rather than
from its own idea of the time. The pass schedule and the alerts deliberately do
not follow — they are predictions about the real future, and shifting them
would turn "what will the sky look like at midnight" into a wrong alarm.

---

## Accuracy, unchanged

Every number is meant to be checkable, and the honesty notes travel with the
data rather than living only in the UI.

- **TLE age** appears on every row and in the detail sheet, with an estimated
  along-track error range. SGP4 is ~1 km at epoch and degrades 1–3 km/day.
- **Magnitudes** are labelled `est` unless the object is in the small intrinsic
  table (ISS, CSS, HST, NOAA…). Everything else is a name-prefix guess or an
  RCS-derived estimate, and radar cross-section is not optical area.
- **"Observable" is not "visible."** The pass list reads `naked eye` (≤ mag 6),
  `optics`, `lit`, or `daylight` — never a bare flag.
- **AOS/LOS are the geometric 0° horizon.** No refraction: it lifts a horizon
  object ~0.57°, and real horizons have buildings in them.
- **The reentry watch** is refused outright when the two element sets are less
  than a day apart, when mean motion is falling, or when eccentricity exceeds
  0.1 — and the answer is an upper bound, because drag accelerates as an orbit
  drops and a linear extrapolation runs long.
- **Catalogued and tracked debris are never added together.** One is SATCAT and
  covers everything ever numbered; the other is what this phone can propagate.
- **Close-approach screening is not conjunction assessment**, and the note
  saying so is rendered with the results rather than tucked into an about box.
  TLEs carry no covariance and SGP4's own error is kilometres, so a 2 km miss is
  indistinguishable from a hit. An approach is a contiguous *run* below the
  gate, not a sample below it — screening the ISS the naive way returns
  thousands of "approaches" with Poisk, which is docked to it and whose
  separation series is a flat zero, making every sample a local minimum. A pair
  that stays inside the gate for the whole window is labelled `co-orbital`
  rather than counted as a conjunction.

Verified against the board build's own reference values: ISS over Greenwich,
five passes in 24 h, durations 600–655 s, TCA exactly midway between AOS and
LOS, rising WNW and setting ESE across the south — and all of them flagged
daylight, which in August at 51°N they are.

Screening the ISS reproduces the board build's documented result: of 636
objects, 173 share its orbital shell, and the six approaches found are Poisk,
Nauka, Crew Dragon, Cygnus and two Progress vehicles — every one of them
correctly collapsed to a single approach and labelled co-orbital, because they
are docked to it.

---

## Upstream discipline

CelesTrak serves this catalogue for free and asks clients not to poll. A phone
can be opened fifty times a day, so this is enforced structurally rather than by
convention:

- **8-hour hard floor**, with no flag that overrides it. Manual refresh is
  subject to the same floor and says so instead of silently doing nothing.
- **2.5 s between requests**, global to the HTTP client, so no code path can
  skip it.
- **403/429 is never retried.** The cycle stands down for 15 minutes, keeps what
  it already collected, and the cooldown is persisted so force-stopping the app
  cannot escape it.

---

## Layout

```
app/src/main/
  java/org/apogee/tracker/
    MainActivity.kt          WebView, insets, permissions, back handling
    data/Station.kt          refresh orchestration, bundle, debris, reentry
    data/TleStore.kt         parse, validate, store, previous mean motion
    data/Satcat.kt           census reduction (aggregates, not the 9 MB CSV)
    data/Tle.kt              element parsing and orbit geometry
    net/CelestrakClient.kt   the only thing that touches the network
    web/ApiRouter.kt         /api/* and the asset origin
    web/Bridge.kt            the narrow native surface
    alerts/PassAlarms.kt     exact alarms, notifications, boot re-arm
    loc/LocationSource.kt    one fix, no continuous tracking
  assets/www/
    index.html, css/app.css  the interface
    js/app.js                state, screens, workers
    js/worker.js             the station's propagation worker, unchanged
    js/passes.worker.js      the pass engine, ported from astro/passes.py
    js/sky.js                the sky dome, rebuilt for a phone
    js/views2d.js            map and timeline, from the station
    js/globe.js              the WebGL globe, from the station
```
