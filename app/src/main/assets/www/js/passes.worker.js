/*
 * APOGEE pass engine, on the phone.
 *
 * On the station this search runs in Python on the board, vectorised with
 * numpy, and the browser is handed the answers. A phone has no board to ask, so
 * the whole coarse-to-fine search is reimplemented here -- same algorithm, same
 * constants, same refusals -- and runs in its own worker so the sky view never
 * drops a frame while it is thinking.
 *
 *   1. Sample elevation on a grid whose spacing is chosen per orbital regime.
 *   2. Detect sign changes across the 0 deg horizon to bracket AOS and LOS.
 *   3. Bisect each bracket to +/-0.5 s.
 *   4. Golden-section search between them for time of closest approach.
 *
 * AOS and LOS are reported at the geometric 0 deg horizon. Passes are then
 * filtered by their maximum elevation. Refraction is not applied: it lifts a
 * body at the horizon by about 0.57 deg, but real horizons have buildings and
 * trees in them, so correcting for refraction would imply a precision the
 * observing situation does not have.
 *
 * Numpy vectorises across brackets; here the loop is explicit, which costs
 * nothing that matters because the expensive term is SGP4 itself and the count
 * of SGP4 calls is identical.
 */

/* global importScripts, satellite, postMessage, onmessage */

importScripts('../vendor/satellite.min.js');

const WGS84_A = 6378.137;
const WGS84_F = 1.0 / 298.257223563;
const WGS84_E2 = WGS84_F * (2.0 - WGS84_F);
const AU_KM = 149597870.7;
const SUN_RADIUS_KM = 696000.0;
const MU_EARTH = 398600.4418;
const DEG = 180.0 / Math.PI;
const RAD = Math.PI / 180.0;

// 1 s is well inside SGP4's own error at any realistic TLE age, so refining
// further would be false precision.
const BISECTION_TOLERANCE_S = 0.5;
const BISECTION_MAX_ITER = 24;
const GOLDEN_MAX_ITER = 22;
const GOLDEN_RATIO = (Math.sqrt(5.0) - 1.0) / 2.0;
const ILLUMINATION_SAMPLES = 9;

// Sun elevation below which the observer's sky counts as dark. Civil twilight:
// the point at which a magnitude 3 satellite becomes findable by eye.
const DARKNESS_SUN_ELEVATION_DEG = -6.0;

let satrecs = [];
let bundle = null;
let generation = 0;      // bumped by every new request, so stale work stops

// --- time and frames -------------------------------------------------------

function julianDate(unixMs) { return unixMs / 86400000.0 + 2440587.5; }

function minutesSinceEpoch(rec, jd) {
  return (jd - rec.jdsatepoch - (rec.jdsatepochF || 0)) * 1440.0;
}

/** Greenwich Mean Sidereal Time in radians, IAU-1982 -- the frame TEME uses. */
function gmstFromJd(jd) {
  const t = (jd - 2451545.0) / 36525.0;
  const seconds = 67310.54841
    + (876600.0 * 3600.0 + 8640184.812866) * t
    + 0.093104 * t * t
    - 6.2e-6 * t * t * t;
  let degrees = (seconds / 240.0) % 360.0;
  if (degrees < 0) degrees += 360.0;
  return degrees * RAD;
}

function observerEcef(latDeg, lonDeg, altM) {
  const lat = latDeg * RAD, lon = lonDeg * RAD, alt = altM / 1000.0;
  const n = WGS84_A / Math.sqrt(1.0 - WGS84_E2 * Math.sin(lat) ** 2);
  return [
    (n + alt) * Math.cos(lat) * Math.cos(lon),
    (n + alt) * Math.cos(lat) * Math.sin(lon),
    (n * (1.0 - WGS84_E2) + alt) * Math.sin(lat),
  ];
}

function makeObserver(lat, lon, altM) {
  const ecef = observerEcef(lat, lon, altM);
  return {
    lat, lon, altM, ecef,
    sinLat: Math.sin(lat * RAD), cosLat: Math.cos(lat * RAD),
    sinLon: Math.sin(lon * RAD), cosLon: Math.cos(lon * RAD),
  };
}

/** Earth-fixed vector -> topocentric az/el/range for this observer. */
function lookAngles(x, y, z, obs, out) {
  const dx = x - obs.ecef[0], dy = y - obs.ecef[1], dz = z - obs.ecef[2];
  const range = Math.sqrt(dx * dx + dy * dy + dz * dz);
  const south = obs.sinLat * obs.cosLon * dx + obs.sinLat * obs.sinLon * dy - obs.cosLat * dz;
  const east = -obs.sinLon * dx + obs.cosLon * dy;
  const zenith = obs.cosLat * obs.cosLon * dx + obs.cosLat * obs.sinLon * dy + obs.sinLat * dz;
  let az = Math.atan2(east, -south) * DEG;
  if (az < 0) az += 360;
  out[0] = az;
  out[1] = Math.asin(Math.max(-1, Math.min(1, zenith / range))) * DEG;
  out[2] = range;
  return out;
}

/** TEME position for one satellite at a time, rotated into Earth-fixed. */
function positionEcef(rec, unixMs, out) {
  const jd = julianDate(unixMs);
  const pv = satellite.sgp4(rec, minutesSinceEpoch(rec, jd));
  if (!pv || !pv.position) return false;
  const g = gmstFromJd(jd);
  const cosG = Math.cos(g), sinG = Math.sin(g);
  out[0] = cosG * pv.position.x + sinG * pv.position.y;
  out[1] = -sinG * pv.position.x + cosG * pv.position.y;
  out[2] = pv.position.z;
  return true;
}

const _p = [0, 0, 0];
const _look = [0, 0, 0];

/**
 * Elevation in degrees, or NaN.
 *
 * A propagation failure must never masquerade as a satellite below the horizon
 * that then brackets a spurious crossing -- hence NaN rather than -90.
 */
function elevationAt(rec, unixMs, obs) {
  if (!positionEcef(rec, unixMs, _p)) return NaN;
  lookAngles(_p[0], _p[1], _p[2], obs, _look);
  return _look[1];
}

// --- solar geometry --------------------------------------------------------

/** Geocentric sun vector in km, mean equinox of date (TEME-compatible). */
function sunVectorEcef(unixMs, out) {
  const jd = julianDate(unixMs);
  const n = jd - 2451545.0;
  const meanLong = (280.460 + 0.9856474 * n) * RAD;
  const meanAnom = (357.528 + 0.9856003 * n) * RAD;
  const lambda = meanLong + 1.915 * RAD * Math.sin(meanAnom)
    + 0.020 * RAD * Math.sin(2 * meanAnom);
  const eps = (23.439 - 4.0e-7 * n) * RAD;
  const dist = (1.00014 - 0.01671 * Math.cos(meanAnom)
    - 0.00014 * Math.cos(2 * meanAnom)) * AU_KM;
  const tx = dist * Math.cos(lambda);
  const ty = dist * Math.cos(eps) * Math.sin(lambda);
  const tz = dist * Math.sin(eps) * Math.sin(lambda);
  const g = gmstFromJd(jd);
  const cosG = Math.cos(g), sinG = Math.sin(g);
  out[0] = cosG * tx + sinG * ty;
  out[1] = -sinG * tx + cosG * ty;
  out[2] = tz;
  return out;
}

/**
 * Conical Earth shadow.
 *
 * The cylindrical approximation is not used: it misclassifies satellites near
 * the terminator, which is exactly where every worthwhile pass happens.
 * Penumbra counts as lit -- a satellite in partial eclipse is dimmed, sometimes
 * dramatically, but it is still reflecting sunlight and still observable.
 */
function isSunlit(x, y, z, sun) {
  const sunDist = Math.sqrt(sun[0] * sun[0] + sun[1] * sun[1] + sun[2] * sun[2]);
  const ux = sun[0] / sunDist, uy = sun[1] / sunDist, uz = sun[2] / sunDist;
  const alongAntisun = -(x * ux + y * uy + z * uz);
  if (alongAntisun <= 0) return true;
  const rSq = x * x + y * y + z * z;
  const perp = Math.sqrt(Math.max(rSq - alongAntisun * alongAntisun, 0));
  const alphaUmb = Math.asin((SUN_RADIUS_KM - WGS84_A) / sunDist);
  const xUmb = WGS84_A / Math.sin(alphaUmb);
  const umbRadius = Math.tan(alphaUmb) * (xUmb - alongAntisun);
  return !(umbRadius > 0 && perp <= umbRadius);
}

function phaseAngleDeg(satX, satY, satZ, sun, obs) {
  let sx = sun[0] - satX, sy = sun[1] - satY, sz = sun[2] - satZ;
  let ox = obs.ecef[0] - satX, oy = obs.ecef[1] - satY, oz = obs.ecef[2] - satZ;
  const sn = Math.sqrt(sx * sx + sy * sy + sz * sz);
  const on = Math.sqrt(ox * ox + oy * oy + oz * oz);
  sx /= sn; sy /= sn; sz /= sn;
  ox /= on; oy /= on; oz /= on;
  const c = Math.max(-1, Math.min(1, sx * ox + sy * oy + sz * oz));
  return Math.acos(c) * DEG;
}

/**
 *   m = m0 - 15.75 + 2.5 log10( range_km^2 / F(phase) )
 *
 * with F(phase) = (1 + cos phase) / 2, the illuminated fraction of the disc.
 * The -15.75 makes this identity hold at the standard-magnitude reference
 * point of 1000 km and 90 deg phase, which is what m0 is quoted against.
 */
function apparentMagnitude(stdMag, rangeKm, phaseDeg) {
  const fraction = Math.max((1.0 + Math.cos(phaseDeg * RAD)) / 2.0, 1e-6);
  const rng = Math.max(rangeKm, 1.0);
  return stdMag - 15.75 + 2.5 * Math.log10((rng * rng) / fraction);
}

// --- standard magnitudes ---------------------------------------------------

// Apparent magnitude at 1000 km and 90 deg phase. These are the only ones we
// claim any confidence in; everything else is flagged as an estimate all the
// way to the UI, because a magnitude derived from radar cross-section can
// easily be two magnitudes out.
const INTRINSIC_MAGNITUDE = {
  25544: -1.8,   // ISS (ZARYA)
  48274: -0.8,   // CSS (TIANHE)
  20580: 2.0,    // HST
  27386: 3.0,    // ENVISAT (tumbling, highly variable)
  25994: 3.0,    // TERRA
  27424: 3.0,    // AQUA
  28654: 3.5,    // NOAA 18
  33591: 3.5,    // NOAA 19
  25338: 3.5,    // NOAA 15
  36411: 3.0,    // COSMOS 2455
  39679: 2.5,    // SL-16 R/B class reference
};

// First match wins, so longer and more specific prefixes come first.
const NAME_MAGNITUDE_RULES = [
  ['STARLINK', 5.5], ['ONEWEB', 6.5], ['IRIDIUM', 6.0], ['GLOBALSTAR', 6.0],
  ['COSMOS', 4.0], ['SL-', 3.0], ['ATLAS', 3.0], ['DELTA', 3.5], ['CZ-', 3.5],
  ['FALCON', 3.5], ['H-2A', 3.5], ['ARIANE', 3.5], ['NOAA', 3.5],
  ['METEOR', 3.5], ['LACROSSE', 3.0], ['ONYX', 3.0], ['TIANGONG', -0.5],
  ['PROGRESS', 2.5], ['SOYUZ', 2.5], ['CYGNUS', 2.5], ['DRAGON', 2.5],
];

/**
 * Treats radar cross-section as projected optical area and evaluates a
 * Lambertian sphere at the standard reference geometry. RCS is emphatically
 * *not* optical area -- it depends on geometry, material and wavelength and can
 * be an order of magnitude out either way. Last resort, always tagged as an
 * estimate.
 */
function magnitudeFromRcs(rcsM2, albedo = 0.2) {
  const radiusM = Math.sqrt(Math.max(rcsM2, 1e-4) / Math.PI);
  const rangeM = 1.0e6;
  const fluxRatio = (2.0 / 3.0) * albedo * radiusM * radiusM / (rangeM * rangeM) * 0.5;
  return -26.74 - 2.5 * Math.log10(fluxRatio);
}

function standardMagnitude(noradId, name, rcsM2) {
  const known = INTRINSIC_MAGNITUDE[noradId];
  if (known !== undefined) return [known, false];
  if (name) {
    const upper = name.toUpperCase().trim();
    for (const [prefix, mag] of NAME_MAGNITUDE_RULES) {
      if (upper.startsWith(prefix)) return [mag, true];
    }
  }
  if (rcsM2 && rcsM2 > 0) return [magnitudeFromRcs(rcsM2), true];
  return [null, true];
}

// --- orbit geometry and the reachability filter ----------------------------

function orbitGeometry(meanMotionRevDay, ecc) {
  const n = meanMotionRevDay * 2.0 * Math.PI / 86400.0;
  if (n <= 0) return [0, 0, 0];
  const a = Math.cbrt(MU_EARTH / (n * n));
  return [2.0 * Math.PI / n, a * (1.0 - ecc) - WGS84_A, a * (1.0 + ecc) - WGS84_A];
}

/**
 * Can this orbit *ever* be seen from this latitude?
 *
 * A ground track never exceeds the orbit's inclination in latitude (retrograde
 * folds to 180-i). Add the Earth-central coverage half-angle for its altitude
 * and you have the highest observer latitude that could ever see it. For a
 * high-latitude observer this discards whole equatorial constellations before
 * a single propagation.
 */
function reachable(inclDeg, apogeeKm, observerLatDeg) {
  let incl = Math.abs(inclDeg);
  if (incl > 90) incl = 180 - incl;
  const r = WGS84_A + apogeeKm;
  const coverage = Math.acos(Math.max(-1, Math.min(1, WGS84_A / r))) * DEG;
  return Math.abs(observerLatDeg) <= incl + coverage;
}

/**
 * Grid spacing for the coarse scan.
 *
 * Keyed on perigee altitude first, because that is what sets the maximum
 * angular rate: a Molniya orbit has a 12-hour period but screams through
 * perigee at nearly 10 km/s, and sampling it on a period-derived grid would
 * step straight over the pass.
 */
function coarseStepSeconds(periodS, perigeeAltKm) {
  if (perigeeAltKm < 2000.0) return 30.0;
  if (periodS < 20 * 3600.0) return 120.0;
  return 300.0;
}

// --- refinement ------------------------------------------------------------

function bisectCrossing(rec, obs, tBelowMs, tAboveMs) {
  let lo = tBelowMs, hi = tAboveMs;
  for (let i = 0; i < BISECTION_MAX_ITER; i++) {
    if (Math.abs(hi - lo) <= BISECTION_TOLERANCE_S * 1000) break;
    const mid = 0.5 * (lo + hi);
    const el = elevationAt(rec, mid, obs);
    // NaN collapses the bracket towards `hi` rather than inventing a crossing.
    const positive = (Number.isNaN(el) ? 1 : el) > 0;
    if (positive) hi = mid; else lo = mid;
  }
  return 0.5 * (lo + hi);
}

/**
 * Golden-section search for peak elevation on [loMs, hiMs].
 *
 * Elevation across a single pass is unimodal, which is what makes this valid;
 * it converges on the interior maximum without needing derivatives.
 */
function goldenMax(rec, obs, loMs, hiMs) {
  let a = loMs, b = hiMs;
  let c = b - GOLDEN_RATIO * (b - a);
  let d = a + GOLDEN_RATIO * (b - a);
  let fc = elevationAt(rec, c, obs);
  let fd = elevationAt(rec, d, obs);
  for (let i = 0; i < GOLDEN_MAX_ITER; i++) {
    if (Math.abs(b - a) <= BISECTION_TOLERANCE_S * 1000) break;
    const left = (Number.isNaN(fc) ? -90 : fc) > (Number.isNaN(fd) ? -90 : fd);
    if (left) { b = d; } else { a = c; }
    c = b - GOLDEN_RATIO * (b - a);
    d = a + GOLDEN_RATIO * (b - a);
    fc = elevationAt(rec, c, obs);
    fd = elevationAt(rec, d, obs);
  }
  const t = 0.5 * (a + b);
  return [t, elevationAt(rec, t, obs)];
}

/**
 * Observability and peak brightness, sampled across the pass.
 *
 * Evaluating only at closest approach is not good enough: a satellite routinely
 * enters Earth's shadow partway through a pass, so the instant of maximum
 * elevation and the instant of best visibility are often different moments.
 *
 * Brightness is reported even for daylight passes, because it is a property of
 * the satellite and the geometry rather than of whether the observer's sky
 * happens to be dark -- that verdict travels separately in `illuminated`.
 */
function passIllumination(rec, obs, aosMs, losMs, stdMag) {
  const sun = [0, 0, 0];
  const p = [0, 0, 0];
  const look = [0, 0, 0];
  let anyObservable = false;
  let best = Infinity;

  for (let s = 0; s < ILLUMINATION_SAMPLES; s++) {
    const t = aosMs + (losMs - aosMs) * (s / (ILLUMINATION_SAMPLES - 1));
    if (!positionEcef(rec, t, p)) continue;
    lookAngles(p[0], p[1], p[2], obs, look);
    if (look[1] <= 0) continue;

    sunVectorEcef(t, sun);
    const lit = isSunlit(p[0], p[1], p[2], sun);
    if (!lit) continue;

    const sunLook = lookAngles(sun[0], sun[1], sun[2], obs, [0, 0, 0]);
    if (sunLook[1] < DARKNESS_SUN_ELEVATION_DEG) anyObservable = true;

    if (stdMag !== null) {
      const phase = phaseAngleDeg(p[0], p[1], p[2], sun, obs);
      const m = apparentMagnitude(stdMag, look[2], phase);
      if (m < best) best = m;
    }
  }
  return {
    illuminated: anyObservable,
    magnitude: Number.isFinite(best) ? Math.round(best * 10) / 10 : null,
  };
}

// --- one satellite ---------------------------------------------------------

function passesForSatellite(index, obs, t0Ms, t1Ms, minEl) {
  const rec = satrecs[index];
  if (!rec) return [];

  // satellite.js 5.x stores the Kozai mean motion in `no` (rad/min); the
  // Python sgp4 module and satellite.js 6 call it `no_kozai`. Reading only one
  // of them yields undefined, and `undefined * 1440` is NaN -- which does not
  // throw. It would propagate into the reachability filter and quietly return
  // "nothing is ever visible" rather than an error, so support both shapes.
  const noRadMin = rec.no_kozai !== undefined ? rec.no_kozai : rec.no;
  const meanMotion = noRadMin * 1440.0 / (2.0 * Math.PI);
  const [periodS, perigee, apogee] = orbitGeometry(meanMotion, rec.ecco);
  if (!reachable(rec.inclo * DEG, apogee, obs.lat)) return [];

  const stepMs = coarseStepSeconds(periodS, perigee) * 1000;
  const nSamples = Math.ceil((t1Ms - t0Ms) / stepMs) + 1;

  // Coarse scan. Only the sign of elevation is kept, and only the two samples
  // straddling a change are ever revisited.
  const brackets = [];
  let prevT = t0Ms;
  let prevAbove = (elevationAt(rec, t0Ms, obs) || -90) > 0;
  let riseLo = null, riseHi = null;
  for (let i = 1; i < nSamples; i++) {
    const t = t0Ms + i * stepMs;
    const el = elevationAt(rec, t, obs);
    const above = (Number.isNaN(el) ? -90 : el) > 0;
    if (above && !prevAbove) {
      riseLo = prevT; riseHi = t;
    } else if (!above && prevAbove && riseLo !== null) {
      brackets.push([riseLo, riseHi, prevT, t]);
      riseLo = null;
    }
    prevT = t; prevAbove = above;
  }
  // A pass still under way at the end of the window is dropped; the caller
  // pads the window so nothing of interest lands on a boundary.

  if (!brackets.length) return [];

  const meta = bundle;
  const noradId = meta.ids[index];
  const name = meta.names[index];
  const rcs = meta.rcs ? meta.rcs[index] : 0;
  const [stdMag, magIsEstimate] = standardMagnitude(noradId, name, rcs);

  const out = [];
  const p = [0, 0, 0];
  const look = [0, 0, 0];
  for (const [aLo, aHi, lLo, lHi] of brackets) {
    const aos = bisectCrossing(rec, obs, aLo, aHi);
    const los = bisectCrossing(rec, obs, lHi, lLo);
    const [tca, maxEl] = goldenMax(rec, obs, aos, los);
    if (!(maxEl >= minEl)) continue;

    const azAt = (t) => {
      if (!positionEcef(rec, t, p)) return null;
      lookAngles(p[0], p[1], p[2], obs, look);
      return Math.round(look[0] * 10) / 10;
    };
    const illum = passIllumination(rec, obs, aos, los, stdMag);

    out.push({
      index,
      norad_id: noradId,
      name,
      cat: meta.cats[index],
      regime: meta.regime[index],
      aos_ms: Math.round(aos),
      tca_ms: Math.round(tca),
      los_ms: Math.round(los),
      duration_s: Math.round((los - aos) / 1000),
      max_el: Math.round(maxEl * 100) / 100,
      aos_az: azAt(aos),
      tca_az: azAt(tca),
      los_az: azAt(los),
      illuminated: illum.illuminated,
      magnitude: illum.magnitude,
      magnitude_est: magIsEstimate,
      epoch: meta.epochs[index],
    });
  }
  return out;
}

// --- the sweep -------------------------------------------------------------

function buildSatrecs(b) {
  satrecs = new Array(b.count);
  let rejected = 0;
  for (let i = 0; i < b.count; i++) {
    try {
      const rec = satellite.twoline2satrec(b.l1[i], b.l2[i]);
      satrecs[i] = rec.error ? null : rec;
      if (rec.error) rejected++;
    } catch (e) {
      satrecs[i] = null;
      rejected++;
    }
  }
  bundle = b;
  return rejected;
}

function search(msg) {
  const myGeneration = ++generation;
  const obs = makeObserver(msg.lat, msg.lon, msg.altM || 0);
  const startMs = msg.startMs || Date.now();
  // Pad backwards so a pass already under way has its true AOS inside the
  // window rather than clipped against the boundary.
  const t0 = startMs - 30 * 60000;
  const t1 = startMs + (msg.hours || 24) * 3600000;
  const minEl = msg.minEl === undefined ? 10 : msg.minEl;
  const indices = msg.indices || null;

  const total = indices ? indices.length : satrecs.length;
  const results = [];
  let checked = 0;
  let skipped = 0;
  const started = Date.now();

  for (let k = 0; k < total; k++) {
    if (generation !== myGeneration) return;   // superseded; abandon quietly
    const i = indices ? indices[k] : k;
    const rec = satrecs[i];
    if (!rec) { skipped++; continue; }
    try {
      const found = passesForSatellite(i, obs, t0, t1, minEl);
      for (const p of found) results.push(p);
    } catch (e) {
      // One object must never stop the sweep.
      skipped++;
    }
    checked++;
    if ((k & 63) === 0) {
      postMessage({
        type: 'progress', generation: myGeneration,
        done: k, total, found: results.length,
      });
    }
  }

  results.sort((a, b) => a.aos_ms - b.aos_ms);
  postMessage({
    type: 'passes',
    generation: myGeneration,
    passes: results,
    report: {
      objects: total,
      checked,
      skipped,
      window_start_ms: t0,
      window_end_ms: t1,
      min_elevation_deg: minEl,
      elapsed_ms: Date.now() - started,
    },
  });
}

/** Az/el samples across one pass, for the arc drawn on the sky dome. */
function passArc(msg) {
  const rec = satrecs[msg.index];
  if (!rec) return;
  const obs = makeObserver(msg.lat, msg.lon, msg.altM || 0);
  const steps = msg.steps || 96;
  const arc = new Float32Array(steps * 2);
  const p = [0, 0, 0];
  const look = [0, 0, 0];
  for (let s = 0; s < steps; s++) {
    const t = msg.startMs + (msg.endMs - msg.startMs) * (s / (steps - 1));
    if (!positionEcef(rec, t, p)) continue;
    lookAngles(p[0], p[1], p[2], obs, look);
    arc[s * 2] = look[0];
    arc[s * 2 + 1] = look[1];
  }
  postMessage({ type: 'passArc', index: msg.index, norad: msg.norad, arc }, [arc.buffer]);
}

/**
 * Range rate now, for the Doppler readout.
 *
 * A central difference over two seconds. The analytic velocity is available
 * from SGP4, but it is in TEME and would need the Earth-rotation term added
 * back to become a *topocentric* rate; differencing the range gets the same
 * number with no chance of dropping that term.
 */
function doppler(msg) {
  const rec = satrecs[msg.index];
  if (!rec) return;
  const obs = makeObserver(msg.lat, msg.lon, msg.altM || 0);
  const t = msg.timeMs || Date.now();
  const p = [0, 0, 0], look = [0, 0, 0];
  if (!positionEcef(rec, t - 1000, p)) return;
  lookAngles(p[0], p[1], p[2], obs, look);
  const r0 = look[2];
  if (!positionEcef(rec, t + 1000, p)) return;
  lookAngles(p[0], p[1], p[2], obs, look);
  const r1 = look[2];
  const rangeRateKms = (r1 - r0) / 2.0;
  postMessage({
    type: 'doppler', index: msg.index, norad: msg.norad,
    range_km: (r0 + r1) / 2, range_rate_kms: rangeRateKms,
    // Classical shift is exact to well under a hertz at orbital speeds; the
    // relativistic term is ~1e-10 and irrelevant next to oscillator drift.
    shift_ratio: -rangeRateKms / 299792.458,
  });
}

// ===========================================================================
//  Close-approach screening
// ===========================================================================

/*
 * This is a geometric screening over TLEs. It is NOT conjunction assessment,
 * and the note below travels with every result rather than living in the UI.
 *
 * TLEs carry no covariance and SGP4's own error is kilometres, so a 2 km miss
 * here is indistinguishable from a hit. The questions this can answer honestly
 * are "which objects share this orbit's shell" and "when does something pass
 * near it" -- not "will they collide".
 */
const CONJUNCTION_NOTE =
  'Geometric screening from TLEs. SGP4 position error is roughly 1 km at epoch '
  + 'and grows 1-3 km/day, and TLEs carry no covariance, so a miss distance '
  + 'below a few kilometres is not distinguishable from a hit. This is not a '
  + 'conjunction assessment and must not be used as one — operators screen '
  + 'against the owner/operator catalogue with covariance and get a probability '
  + 'of collision.';

// Two LEO objects meeting head-on at about 7.8 km/s each. Sizes the coarse
// gate so a true minimum cannot slip between grid samples unseen.
const MAX_RELATIVE_SPEED_KMS = 15.6;

// Mean elements are not osculating: J2 makes the true radius oscillate about
// the mean by tens of kilometres over one orbit, so a strict comparison of
// mean perigee and apogee would discard real candidates near the shell edges.
const SHELL_PAD_KM = 50.0;

const REFINE_TOLERANCE_S = 0.5;

// A pair that stays inside the gate for most of the window is not approaching
// and receding, it is flying in formation. Docked modules, recently released
// rideshare payloads and the two halves of a deployment all look like this,
// and calling their permanent proximity a "close approach" would bury the real
// ones underneath them.
const CO_ORBITAL_WINDOW_FRACTION = 0.9;

/** Mean radial extent of an orbit, in km from Earth's centre. */
function radialRange(rec) {
  const noRadMin = rec.no_kozai !== undefined ? rec.no_kozai : rec.no;
  const meanMotion = noRadMin * 1440.0 / (2.0 * Math.PI);
  const [, perigee, apogee] = orbitGeometry(meanMotion, rec.ecco);
  return [WGS84_A + perigee, WGS84_A + apogee];
}

/**
 * Objects whose radial band overlaps the target's, nearest shells first.
 *
 * Done from stored elements with no propagation at all, which is what makes
 * the whole search affordable: a LEO target in a crowded shell overlaps
 * thousands of objects, and everything outside the band cannot come near it at
 * any time in the window, however it is phased.
 */
function shellCandidates(targetIndex, thresholdKm, limit) {
  const target = satrecs[targetIndex];
  const [tLo, tHi] = radialRange(target);
  const pad = thresholdKm + SHELL_PAD_KM;
  const scored = [];
  for (let i = 0; i < satrecs.length; i++) {
    if (i === targetIndex) continue;
    const rec = satrecs[i];
    if (!rec) continue;
    const [lo, hi] = radialRange(rec);
    if (hi + pad < tLo || lo - pad > tHi) continue;
    // Rank by how closely the shells sit, so a candidate cap keeps the
    // objects most likely to come near rather than an arbitrary slice.
    const centreGap = Math.abs((lo + hi) / 2 - (tLo + tHi) / 2);
    scored.push([centreGap, i]);
  }
  scored.sort((a, b) => a[0] - b[0]);
  return { indices: scored.slice(0, limit).map((s) => s[1]), overlapping: scored.length };
}

/** Separation in km between two satellites at one instant, TEME. */
const _pa = [0, 0, 0];
const _pb = [0, 0, 0];

function pairSeparation(recA, recB, unixMs) {
  const jd = julianDate(unixMs);
  const a = satellite.sgp4(recA, minutesSinceEpoch(recA, jd));
  const b = satellite.sgp4(recB, minutesSinceEpoch(recB, jd));
  if (!a || !a.position || !b || !b.position) return Infinity;
  const dx = a.position.x - b.position.x;
  const dy = a.position.y - b.position.y;
  const dz = a.position.z - b.position.z;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

/** Golden-section minimum of separation on a bracket. */
function refineMinimum(recA, recB, loMs, hiMs) {
  let a = loMs, b = hiMs;
  let c = b - GOLDEN_RATIO * (b - a);
  let d = a + GOLDEN_RATIO * (b - a);
  let fc = pairSeparation(recA, recB, c);
  let fd = pairSeparation(recA, recB, d);
  for (let i = 0; i < 24; i++) {
    if (Math.abs(b - a) <= REFINE_TOLERANCE_S * 1000) break;
    if (fc < fd) { b = d; d = c; fd = fc; c = b - GOLDEN_RATIO * (b - a); fc = pairSeparation(recA, recB, c); }
    else { a = c; c = d; fc = fd; d = a + GOLDEN_RATIO * (b - a); fd = pairSeparation(recA, recB, d); }
  }
  const t = 0.5 * (a + b);
  return [t, pairSeparation(recA, recB, t)];
}

function screen(msg) {
  const myGeneration = ++generation;
  const targetIndex = msg.index;
  const target = satrecs[targetIndex];
  if (!target) {
    postMessage({ type: 'conjunctions', generation: myGeneration, approaches: [],
      report: { error: 'target has no usable element set' }, note: CONJUNCTION_NOTE });
    return;
  }

  const thresholdKm = msg.thresholdKm || 10;
  const hours = msg.hours || 24;
  const limit = msg.limit || 40;
  const maxCandidates = msg.maxCandidates || 900;
  const stepS = msg.stepS || 60;
  const t0 = Date.now();
  const t1 = t0 + hours * 3600000;
  const stepMs = stepS * 1000;
  const nSamples = Math.floor((t1 - t0) / stepMs) + 1;

  // The gate has to be wide enough that a true minimum between two samples
  // still shows up in at least one of them: half a step at the maximum closing
  // speed, plus the threshold itself.
  const gate = thresholdKm + MAX_RELATIVE_SPEED_KMS * stepS * 0.5;

  const started = Date.now();
  const { indices, overlapping } = shellCandidates(targetIndex, thresholdKm, maxCandidates);

  // Propagate the target once for the whole grid rather than once per
  // candidate: it is the one object every pair has in common.
  const targetPos = new Float64Array(nSamples * 3);
  const targetOk = new Uint8Array(nSamples);
  for (let s = 0; s < nSamples; s++) {
    const jd = julianDate(t0 + s * stepMs);
    const pv = satellite.sgp4(target, minutesSinceEpoch(target, jd));
    if (pv && pv.position) {
      targetPos[s * 3] = pv.position.x;
      targetPos[s * 3 + 1] = pv.position.y;
      targetPos[s * 3 + 2] = pv.position.z;
      targetOk[s] = 1;
    }
  }

  const approaches = [];
  const sep = new Float64Array(nSamples);
  let propagated = 0;

  for (let k = 0; k < indices.length; k++) {
    if (generation !== myGeneration) return;
    const i = indices[k];
    const rec = satrecs[i];
    if (!rec) continue;
    propagated++;

    for (let s = 0; s < nSamples; s++) {
      if (!targetOk[s]) { sep[s] = Infinity; continue; }
      const jd = julianDate(t0 + s * stepMs);
      const pv = satellite.sgp4(rec, minutesSinceEpoch(rec, jd));
      if (!pv || !pv.position) { sep[s] = Infinity; continue; }
      const dx = pv.position.x - targetPos[s * 3];
      const dy = pv.position.y - targetPos[s * 3 + 1];
      const dz = pv.position.z - targetPos[s * 3 + 2];
      sep[s] = Math.sqrt(dx * dx + dy * dy + dz * dz);
    }

    // An approach is a contiguous *run* below the gate, not a sample below it.
    // Screening the ISS the naive way returns thousands of "approaches" with
    // Poisk, which is docked to it: their separation series is a flat zero, so
    // every sample is a local minimum. One run is one approach.
    let s = 0;
    while (s < nSamples) {
      if (!(sep[s] <= gate)) { s++; continue; }
      let end = s;
      let best = s;
      while (end < nSamples && sep[end] <= gate) {
        if (sep[end] < sep[best]) best = end;
        end++;
      }
      const spanS = (end - s) * stepS;
      let lo = t0 + Math.max(0, best - 1) * stepMs;
      let hi = t0 + Math.min(nSamples - 1, best + 1) * stepMs;
      // A minimum sitting on an endpoint has a degenerate bracket; widen it by
      // one step so the search has something to work with.
      if (hi - lo < stepMs) { lo -= stepMs; hi += stepMs; }
      const [tca, miss] = refineMinimum(target, rec, lo, hi);
      if (miss <= thresholdKm) {
        approaches.push({
          norad_id: bundle.ids[i],
          name: bundle.names[i],
          object_type: bundle.types ? bundle.types[i] : 'unknown',
          index: i,
          tca_ms: Math.round(tca),
          miss_km: Math.round(miss * 1000) / 1000,
          relative_speed_kms: relativeSpeed(target, rec, tca),
          altitude_km: Math.round((vectorLength(target, tca) - WGS84_A) * 10) / 10,
          proximity_s: Math.round(spanS),
          co_orbital: spanS >= CO_ORBITAL_WINDOW_FRACTION * hours * 3600,
          epoch: bundle.epochs[i],
        });
      }
      s = end;
    }

    if ((k & 31) === 0) {
      postMessage({ type: 'progress', generation: myGeneration,
        done: k, total: indices.length, found: approaches.length });
    }
  }

  approaches.sort((a, b) => a.miss_km - b.miss_km);
  postMessage({
    type: 'conjunctions',
    generation: myGeneration,
    approaches: approaches.slice(0, limit),
    note: CONJUNCTION_NOTE,
    report: {
      target: bundle.names[targetIndex],
      target_norad: bundle.ids[targetIndex],
      threshold_km: thresholdKm,
      hours,
      shell_overlapping: overlapping,
      candidates_propagated: propagated,
      candidate_cap: maxCandidates,
      approaches: approaches.length,
      co_orbital: approaches.filter((a) => a.co_orbital).length,
      gate_km: Math.round(gate),
      elapsed_ms: Date.now() - started,
    },
  });
}

function relativeSpeed(recA, recB, unixMs) {
  const jd = julianDate(unixMs);
  const a = satellite.sgp4(recA, minutesSinceEpoch(recA, jd));
  const b = satellite.sgp4(recB, minutesSinceEpoch(recB, jd));
  if (!a || !a.velocity || !b || !b.velocity) return 0;
  const dx = a.velocity.x - b.velocity.x;
  const dy = a.velocity.y - b.velocity.y;
  const dz = a.velocity.z - b.velocity.z;
  return Math.round(Math.sqrt(dx * dx + dy * dy + dz * dz) * 1000) / 1000;
}

function vectorLength(rec, unixMs) {
  const jd = julianDate(unixMs);
  const pv = satellite.sgp4(rec, minutesSinceEpoch(rec, jd));
  if (!pv || !pv.position) return WGS84_A;
  const { x, y, z } = pv.position;
  return Math.sqrt(x * x + y * y + z * z);
}

onmessage = (ev) => {
  const msg = ev.data;
  switch (msg.type) {
    case 'screen': screen(msg); break;
    case 'init': {
      const rejected = buildSatrecs(msg.bundle);
      postMessage({ type: 'ready', count: satrecs.length, rejected });
      break;
    }
    case 'search': search(msg); break;
    case 'passArc': passArc(msg); break;
    case 'doppler': doppler(msg); break;
    case 'cancel': generation++; break;
    default: break;
  }
};
