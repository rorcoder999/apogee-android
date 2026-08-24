/*
 * APOGEE for Android -- application shell.
 *
 * Owns state, the four screens, and the two workers. Nothing in this file
 * computes an orbit: propagation lives in `worker.js` (the station's, verbatim)
 * and pass prediction in `passes.worker.js`. Keeping both off the main thread is
 * what lets the sky dome hold 60 fps while a 24-hour search of the whole
 * catalogue runs underneath it.
 *
 * Data comes from `/api/...` on the app's own origin, answered natively. The
 * front end therefore does not know or care whether the catalogue came from a
 * board on the LAN or from the phone it is running on.
 */

import { WorldMap, PassTimeline, PALETTE, RED_PALETTE } from './views2d.js';
import { SkyDome, drawRowArc, drawPassProfile } from './sky.js';
import {
  $, bridge, isNative, haptic, toast, openSheet, closeSheet, closeTopSheet,
  anySheetOpen, makeDismissable, fmtClockUtc, fmtLocal, fmtLocalWithSeconds,
  fmtDayLabel, fmtCountdown, fmtDuration, compassPoint, visibility,
  fmtMagnitude, tleAge, escapeHtml,
} from './ui.js';

const F_OK = 1, F_SUNLIT = 2, F_ABOVE = 4;
const DEG = 180 / Math.PI;
const RAD = Math.PI / 180;
const WGS84_A = 6378.137;
const WGS84_E2 = (1 / 298.257223563) * (2 - 1 / 298.257223563);
const CAT_ROW_H = 66;

const state = {
  meta: null,
  frame: null,
  mask: null,
  filtered: [],
  selectionIndex: -1,
  selectionNorad: null,
  selectionName: '',
  passArc: null,
  passes: [],
  passReport: null,
  observer: null,
  screen: 'sky',
  view: 'globe',
  search: '',
  facets: new Set(),
  skyFilter: 'all',
  passHours: 24,
  passMinEl: 10,
  observableOnly: false,
  brightOnly: false,
  redMode: false,
  autoRotate: false,
  compass: false,
  alertLead: 10,
  stats: null,
  debris: null,
  searching: false,
  foreground: true,
  propHz: 0,
  // NORAD ids the user has starred. Kept as a Set of numbers, persisted with
  // the rest of the UI state, and applied as a filter on both the sky and the
  // schedule -- the point of a watchlist is that it narrows everything at once.
  watch: new Set(),
  watchOnly: false,
  follow: false,
  types: new Set(),
  debrisTab: 'population',
  conjunctions: null,
  conjunctionReport: null,
  screening: false,
  // Deliberate clock offset, in milliseconds. Zero is "live".
  timeOffsetMs: 0,
  gnssOn: false,
  gnssStatus: null,
  aimElevation: null,
  watchLocation: false,
  // Category and type visibility for the globe, map and everything else.
  layersOff: new Set(),
};

let propWorker = null;
let passWorker = null;
let globe = null;
let worldMap = null;
let skyDome = null;
let timeline = null;
let rafHandle = 0;
// Declared with the other module state rather than beside ensureGlobe: `let`
// is in its temporal dead zone until the declaration is evaluated, and boot
// reaches ensureGlobe before module evaluation gets that far.
let globeLoading = false;
let lastRender = 0;
let dopplerTimer = 0;

// ===========================================================================
//  Boot
// ===========================================================================

boot().catch((e) => {
  console.error(e);
  $('bootStatus').textContent = `Failed to start: ${e.message}`;
});

async function boot() {
  restoreUiState();
  applyRedMode();
  wireChrome();
  wireNativeCallbacks();

  skyDome = new SkyDome($('skyCanvas'));
  skyDome.onPick = (i) => select(i, { inspect: true });
  skyDome.onPickBody = (name) => showBodyCard(name);
  worldMap = new WorldMap($('mapCanvas'));
  worldMap.onPick = (i) => select(i, { inspect: true });
  worldMap.onLongPress = (lat, lon) => showPlaceCard(lat, lon);
  timeline = new PassTimeline($('timelineCanvas'));
  timeline.onPick = (p) => selectByNorad(p.norad_id, { open: true });

  try { performance.mark('apogee-boot-start'); } catch (e) { /* no perf API */ }
  status('Reading observer…');
  await loadObserver();

  status('Loading catalogue…');
  state.stats = await getJson('/api/catalog/stats');

  if (!state.stats.objects) {
    // A first run has nothing to show, so the fetch is not optional and the
    // progress is the interface until it finishes.
    status('First run: fetching elements from CelesTrak…');
    bridge.refreshCatalogue(false);
    await waitForCatalogue();
    state.stats = await getJson('/api/catalog/stats');
  }

  status('Building propagator…');
  const bundle = await getJson('/api/catalog/bundle');
  state.meta = bundle;
  buildIndexes(bundle);

  startWorkers(bundle);
  status('Ready');
  finishBoot();

  if (!bundle.count) {
    // The boot screen said why; it is about to disappear, so say it again
    // somewhere that stays, and open the panel where it can be acted on.
    toast(state.stats.progress
      || 'No elements yet — open the station panel to fetch them', 6000);
    setTimeout(openStation, 700);
  }

  applyObserverToWorkers();
  refreshObserverPrompt();
  requestPasses();
  loadCoastline();
  // Always start live. A saved time offset would mean opening the app to a sky
  // that is wrong in a way nothing on screen explains.
  state.timeOffsetMs = 0;
  updateWarpLabel();
  tickClock();
  setInterval(tickClock, 1000);
  setInterval(pollStats, 5000);
  loop();
  startRenderWatchdog();
}

function status(text) {
  const el = $('bootStatus');
  if (el) el.textContent = text;
}

function finishBoot() {
  // A permanent mark, so startup is measurable rather than estimated. Costs a
  // few microseconds and survives every future change to the boot sequence.
  try { performance.mark('apogee-ready'); } catch (e) { /* no perf API */ }
  const boot = $('boot');
  boot.classList.add('is-gone');
  setTimeout(() => { boot.hidden = true; }, 450);
}

/** Poll the station until it has objects, or until it gives up and says why. */
function waitForCatalogue() {
  return new Promise((resolve) => {
    const check = async () => {
      const s = await getJson('/api/catalog/stats');
      state.stats = s;
      if (s.objects > 0) return resolve();
      if (!s.refreshing) {
        // Nothing arrived and nothing is running: show the reason and let the
        // user act rather than spinning forever on a black screen.
        status(s.progress || 'No catalogue yet — open the station panel');
        return resolve();
      }
      status(s.progress || 'Fetching…');
      setTimeout(check, 1200);
    };
    check();
  });
}

async function getJson(path) {
  const r = await fetch(path, { cache: 'no-store' });
  if (!r.ok) throw new Error(`${path} -> HTTP ${r.status}`);
  return r.json();
}

// ===========================================================================
//  Workers
// ===========================================================================

function startWorkers(bundle) {
  propWorker = new Worker('js/worker.js');
  propWorker.onmessage = (ev) => {
    const msg = ev.data;
    if (msg.type === 'frame') {
      // Hand the previous frame's buffers back for reuse. A view left open
      // overnight would otherwise churn half a megabyte of typed arrays ten
      // times a second.
      if (state.frame) {
        propWorker.postMessage({
          type: 'recycle',
          buffers: {
            ecef: state.frame.ecef, lla: state.frame.lla,
            look: state.frame.look, flags: state.frame.flags,
          },
        }, [state.frame.ecef.buffer, state.frame.lla.buffer,
          state.frame.look.buffer, state.frame.flags.buffer]);
      }
      state.frame = msg;
      state.frameDirty = true;
    } else if (msg.type === 'track') {
      state.track = msg;
      state.trackGiven = false;
    } else if (msg.type === 'ready') {
      console.log(`propagator ready: ${msg.count} objects, ${msg.rejected} rejected`);
    }
  };
  propWorker.postMessage({ type: 'init', bundle });
  state.propHz = 0;
  applyPropagationRate();

  passWorker = new Worker('js/passes.worker.js');
  passWorker.onmessage = (ev) => {
    const msg = ev.data;
    if (msg.type === 'passes') {
      state.passes = msg.passes;
      invalidatePassView();
      state.passReport = msg.report;
      state.searching = false;
      showPassProgress(false);
      renderPasses();
      renderHero();
      armAlertsIfEnabled();
      publishToWidget();
    } else if (msg.type === 'progress') {
      const fraction = msg.done / Math.max(1, msg.total);
      if (state.screening) {
        const bar = $('conjProgressBar');
        if (bar) bar.style.width = `${Math.round(fraction * 100)}%`;
      } else {
        showPassProgress(true, fraction);
      }
    } else if (msg.type === 'conjunctions') {
      state.conjunctions = msg.approaches;
      state.conjunctionReport = msg.report;
      state.conjunctionNote = msg.note;
      state.screening = false;
      if (state.screen === 'debris' && state.debrisTab === 'conjunctions') {
        renderDebrisConjunctions();
      }
      haptic(12);
    } else if (msg.type === 'passArc') {
      state.passArc = msg.arc;
      markViewsDirty();
      renderPassProfile();
    } else if (msg.type === 'doppler') {
      renderDoppler(msg);
    }
  };
  passWorker.postMessage({ type: 'init', bundle });
}

function applyObserverToWorkers() {
  if (!state.observer) return;
  const o = state.observer;
  propWorker.postMessage({
    type: 'observer', lat: o.lat_deg, lon: o.lon_deg, altM: o.alt_m || 0,
  });
}

// ===========================================================================
//  Catalogue indexes and filtering
// ===========================================================================

function buildIndexes(bundle) {
  const counts = new Map();
  for (let i = 0; i < bundle.count; i++) {
    const c = bundle.categories[bundle.cats[i]];
    counts.set(c, (counts.get(c) || 0) + 1);
  }
  state.categoryCounts = counts;
  if (!$('layersPanel').hidden) renderLayers();
  // Lower-cased once, because re-lowering 13,000 names on every keystroke is
  // the difference between a search that feels instant and one that stutters.
  state.searchKeys = bundle.names.map((n, i) => `${n} ${bundle.ids[i]}`.toLowerCase());
  renderFacets();
  applyFilter();
}

/**
 * One filter, applied everywhere.
 *
 * The mask this builds is what the sky dome, the globe, the map and the
 * catalogue list all draw through, so filtering to rocket bodies in the
 * catalogue also strips the sky down to rocket bodies. Two independent filters
 * that both call themselves "the filter" is the reliable way to make a user
 * distrust an instrument.
 */
function applyFilter() {
  const b = state.meta;
  if (!b) return;
  const q = state.search.trim().toLowerCase();
  const facets = state.facets;
  const types = state.types;
  const mask = new Uint8Array(b.count);
  const filtered = [];
  for (let i = 0; i < b.count; i++) {
    const category = b.categories[b.cats[i]];
    if (state.layersOff.has(category)) continue;
    if (facets.size && !facets.has(category)) continue;
    if (types.size && !types.has(objectType(i))) continue;
    if (q && state.searchKeys[i].indexOf(q) < 0) continue;
    mask[i] = 1;
    filtered.push(i);
  }
  state.mask = (facets.size || types.size || state.layersOff.size || q) ? mask : null;
  state.filtered = filtered;
  skyMaskCache = null;
  markViewsDirty();
  renderCatalogue.invalidate = true;
  renderCatalogue();
}

/**
 * Payload, rocket body or debris.
 *
 * Native classifies from SATCAT where it has it and from the catalogue naming
 * convention otherwise, so this works on a fresh install that has not
 * downloaded the 9 MB census. `types` is absent only on a catalogue built by an
 * older version of the app.
 */
function objectType(i) {
  const t = state.meta.types && state.meta.types[i];
  return t && t !== 'unknown' ? t : 'payload';
}

const TYPE_LABEL = { payload: 'payload', rocket: 'rocket body', debris: 'debris' };
// English does not pluralise by appending an s, and "debriss" is the proof.
const TYPE_PLURAL = { payload: 'payloads', rocket: 'rocket bodies', debris: 'debris' };

/**
 * The mask the sky view draws with, which is narrower than the catalogue's.
 *
 * Rebuilt at most a few times a second rather than per frame: it allocates an
 * array the size of the catalogue and walks every object, and doing that sixty
 * times a second to answer a question whose inputs change ten times a second is
 * pure heat.
 */
let skyMaskCache = null;
let skyMaskAtMs = 0;
let skyMaskKey = '';

function skyMask() {
  const b = state.meta;
  if (!b || !state.frame) return state.mask;
  if (state.skyFilter === 'all') return state.mask;

  const key = `${state.skyFilter}|${state.selectionIndex}|${state.watch.size}|${b.count}`;
  const now = performance.now();
  if (skyMaskCache && key === skyMaskKey && now - skyMaskAtMs < 400) return skyMaskCache;

  const out = new Uint8Array(b.count);
  const flags = state.frame.flags;
  for (let i = 0; i < b.count; i++) {
    if (state.mask && !state.mask[i]) continue;
    if (state.skyFilter === 'lit' && !(flags[i] & F_SUNLIT)) continue;
    if (state.skyFilter === 'naked' && !isProbablyNakedEye(i)) continue;
    if (state.skyFilter === 'watch' && !state.watch.has(b.ids[i])) continue;
    if (state.skyFilter === 'tracked' && i !== state.selectionIndex) continue;
    out[i] = 1;
  }
  skyMaskCache = out;
  skyMaskKey = key;
  skyMaskAtMs = now;
  return out;
}

// --- watchlist -------------------------------------------------------------

function isWatched(norad) { return state.watch.has(norad); }

function toggleWatch(norad, name) {
  if (state.watch.has(norad)) {
    state.watch.delete(norad);
    toast(`${name} removed from the watchlist`);
  } else {
    state.watch.add(norad);
    toast(`${name} added to the watchlist`);
  }
  skyMaskCache = null;
  invalidatePassView();
  haptic(14);
  saveUiState();
  renderPasses();
  renderHero();
  armAlertsIfEnabled();
}

function starMarkup(norad) {
  return `<button class="star" data-star="${norad}" aria-pressed="${isWatched(norad)}"
    aria-label="Watchlist">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"
      stroke-linejoin="round"><path d="M12 3l2.7 5.9 6.3.7-4.7 4.3 1.3 6.4L12 17l-5.6 3.3
      1.3-6.4L3 9.6l6.3-.7z"/></svg></button>`;
}

function wireStars(root) {
  for (const btn of root.querySelectorAll('[data-star]')) {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const norad = Number(btn.dataset.star);
      const i = state.meta.ids.indexOf(norad);
      toggleWatch(norad, i >= 0 ? state.meta.names[i] : `NORAD ${norad}`);
      btn.setAttribute('aria-pressed', String(isWatched(norad)));
    });
  }
}

/**
 * A deliberately crude naked-eye filter.
 *
 * Magnitude is only computed inside a pass search, so the live sky cannot ask
 * for it per frame. What it can do is exclude the constellations that are
 * certainly too faint, which is most of what makes the naked-eye view useful:
 * without it the dome is a wall of Starlink.
 */
function isProbablyNakedEye(i) {
  const flags = state.frame.flags[i];
  if (!(flags & F_SUNLIT)) return false;
  const name = state.meta.names[i].toUpperCase();
  if (name.startsWith('STARLINK') || name.startsWith('ONEWEB')) return false;
  const regime = state.meta.regime[i];
  return regime === 0 || regime === 3;   // LEO or HEO; MEO/GEO are never naked eye
}

// ===========================================================================
//  Observer
// ===========================================================================

async function loadObserver() {
  try {
    state.observer = JSON.parse(bridge.getObserver());
  } catch (e) {
    state.observer = await getJson('/api/observers');
  }
}

function setObserver(name, lat, lon, altM) {
  bridge.setObserver(name, lat, lon, altM);
  state.observer = { name, lat_deg: lat, lon_deg: lon, alt_m: altM, is_default: false };
  refreshObserverPrompt();
  markViewsDirty();
  if ($('nightStrip')) $('nightStrip')._at = 0;
  applyObserverToWorkers();
  requestPasses();
  renderStationSheet();
  toast(`Observer set to ${lat.toFixed(3)}, ${lon.toFixed(3)}`);
}

// ===========================================================================
//  Passes
// ===========================================================================

function requestPasses() {
  if (!passWorker || !state.observer) return;
  state.searching = true;
  showPassProgress(true, 0);
  passWorker.postMessage({
    type: 'search',
    lat: state.observer.lat_deg,
    lon: state.observer.lon_deg,
    altM: state.observer.alt_m || 0,
    startMs: Date.now(),
    hours: state.passHours,
    minEl: state.passMinEl,
  });
}

function showPassProgress(on, fraction = 0) {
  const wrap = $('passProgress');
  wrap.hidden = !on;
  $('passProgressBar').style.width = `${Math.round(fraction * 100)}%`;
  $('brandSub').classList.toggle('is-busy', on);
  $('brandSub').textContent = on ? 'searching passes…' : 'tracking station';
}

/**
 * The filtered schedule, and the shape the timeline wants, computed once.
 *
 * Both of these used to be recomputed inside the render loop. The filter was
 * cheap; the timeline remap was not -- it allocated three Date objects and
 * three ISO strings for every one of a few thousand passes, sixty times a
 * second, which measured at 3 ms per frame on a desktop and is the single
 * reason the schedule screen could not hold a frame rate on a phone. Neither
 * input changes between frames, so neither result should be rebuilt between
 * them.
 */
let passViewCache = null;
let passViewKey = '';

function passView() {
  const key = [state.passes, state.observableOnly, state.brightOnly,
    state.watchOnly, state.watch.size].join('|');
  if (passViewCache && passViewKey === key) return passViewCache;
  const visible = state.passes.filter((p) => {
    if (state.observableOnly && !p.illuminated) return false;
    if (state.brightOnly && !(p.magnitude !== null && p.magnitude <= 6)) return false;
    if (state.watchOnly && !state.watch.has(p.norad_id)) return false;
    return true;
  });
  sortPasses(visible);
  passViewCache = { visible, timeline: visible.map(toTimelinePass) };
  passViewKey = key;
  return passViewCache;
}

function invalidatePassView() { passViewCache = null; }

function visiblePasses() { return passView().visible; }

/**
 * Sort order for the schedule.
 *
 * Time is the default because a schedule is a sequence of events. But "what is
 * the best pass tonight" is a different question from "what is next", and
 * answering it by scrolling a thousand chronological rows is not answering it.
 */
function sortPasses(list) {
  const by = state.passSort || 'time';
  if (by === 'elevation') list.sort((a, b) => b.max_el - a.max_el);
  else if (by === 'brightness') {
    // Objects with no magnitude estimate sort last rather than as infinitely
    // bright or infinitely faint -- we do not know, and pretending otherwise
    // would put the unknowns at one end and imply something about them.
    list.sort((a, b) => {
      const am = a.magnitude === null ? Infinity : a.magnitude;
      const bm = b.magnitude === null ? Infinity : b.magnitude;
      return am - bm;
    });
  } else list.sort((a, b) => a.aos_ms - b.aos_ms);
}

/**
 * The pass the hero card is about.
 *
 * Not simply "the first one that has not ended". A geostationary object drifts
 * above the horizon for fifteen hours at a stretch, and if that counted it
 * would occupy the card meant for *what to go outside for next* for most of the
 * day. So: a pass already under way qualifies only while it is still urgent --
 * inside its last half hour, which is every LEO pass there is -- and otherwise
 * the card shows the next one due to rise.
 */
function nextPass() {
  const now = Date.now();
  const list = visiblePasses();
  const urgent = list.find((p) => p.aos_ms <= now && p.los_ms > now
    && p.los_ms - now <= 30 * 60000);
  if (urgent) return urgent;
  return list.find((p) => p.aos_ms > now)
    || list.find((p) => p.los_ms > now)
    || null;
}

// ===========================================================================
//  Selection
// ===========================================================================

function select(index, opts = {}) {
  if (index < 0 || !state.meta) return;
  state.selectionIndex = index;
  state.selectionNorad = state.meta.ids[index];
  state.selectionName = state.meta.names[index];
  haptic(10);

  // The ground track and footprint are drawn by both the globe and the flat
  // map, so the sample is requested on every selection rather than only when
  // the globe happens to be the visible view.
  propWorker.postMessage({ type: 'track', index, norad: state.selectionNorad,
    spanMinutes: 100, steps: 220 });
  if (globe) globe.setSelection(index);
  markViewsDirty();

  const upcoming = state.passes.find(
    (p) => p.norad_id === state.selectionNorad && p.los_ms > Date.now());
  state.passArc = null;
  if (upcoming) requestArc(upcoming);

  if (opts.inspect) showInfoCard();
  else if (opts.open !== false) openDetail();
  else if (!$('infoCard').hidden) updateInfoCard(true);
  renderCatalogue();
}

function selectByNorad(norad, opts) {
  const i = state.meta ? state.meta.ids.indexOf(norad) : -1;
  if (i >= 0) select(i, opts);
}

/** Clear the selection entirely: no reticle, no track, no card. */
function clearSelection() {
  state.selectionIndex = -1;
  state.selectionNorad = null;
  state.selectionName = '';
  state.passArc = null;
  state.follow = false;
  $('btnFollow').setAttribute('aria-pressed', 'false');
  if (globe) globe.setSelection(-1);
  skyMaskCache = null;
  renderCatalogue();
}

function requestArc(pass) {
  passWorker.postMessage({
    type: 'passArc', index: pass.index, norad: pass.norad_id,
    lat: state.observer.lat_deg, lon: state.observer.lon_deg,
    altM: state.observer.alt_m || 0,
    startMs: pass.aos_ms, endMs: pass.los_ms, steps: 120,
  });
}

// ===========================================================================
//  Render loop
// ===========================================================================

/**
 * The render loop, with a watchdog.
 *
 * requestAnimationFrame is the right clock for this and the wrong one to rely
 * on alone. A WebView stops producing frames in several situations that are not
 * "the user has gone away" -- partially obscured windows, some OEM power modes,
 * a compositor under load -- and a satellite tracker whose numbers quietly
 * freeze while still on screen is worse than one that admits it is asleep. So
 * if no frame has arrived for 400 ms while the app is in the foreground, a
 * timer drives the same tick at a reduced rate until frames come back.
 */
function loop(now) {
  rafHandle = requestAnimationFrame(loop);
  renderTick(now === undefined ? performance.now() : now);
}

function startRenderWatchdog() {
  setInterval(() => {
    if (!state.foreground) return;
    if (performance.now() - lastRender > 400) renderTick(performance.now());
  }, 250);
}

function renderTick(now) {
  if (!state.foreground) return;
  const dt = (now - lastRender) / 1000 || 0;
  lastRender = now;

  const s = state.screen;
  if (s === 'sky') {
    // The dome is redrawn when its data moved, not on a frame clock. The
    // propagator runs at 10 Hz, so sixty redraws a second paints the same
    // picture six times over.
    if (skyDome.dirty || state.frameDirty) skyDome.draw(skyState());
    renderUpNow();
  } else if (s === 'globe') {
    if (state.view === 'globe' && globe) {
      // Only when the worker has actually produced something new. Re-uploading
      // 13,000 vertex colours at 60 Hz to display data that changes at 10 Hz is
      // six times the GPU traffic for no visible difference.
      if (state.frameDirty && state.frame) {
        globe.setFilterMask(state.mask);
        globe.updateFrame(state.frame);
      }
      if (state.track && !state.trackGiven) {
        globe.setTrack(state.track);
        // Kept rather than cleared: the flat map draws the same samples, and
        // clearing here meant the map only had a track when the globe was not
        // the visible view.
        state.trackGiven = true;
      }
      if (state.follow && state.frame && state.selectionIndex >= 0
        && (state.frame.flags[state.selectionIndex] & F_OK)) {
        const i = state.selectionIndex;
        globe.followPoint(state.frame.lla[i * 3], state.frame.lla[i * 3 + 1],
          Math.min(dt, 0.1));
      }
      globe.render(Math.min(dt, 0.1));
      renderGlobeOverlay();
    } else if (worldMap && (worldMap.dirty || state.frameDirty)) {
      worldMap.draw(mapState());
    }
  } else if (s === 'passes') {
    // Drawn on a clock rather than on every frame: the bars move by a pixel a
    // minute, so sixty redraws a second buys nothing at all.
    if (!timeline._lastDraw || now - timeline._lastDraw > 1000) {
      timeline._lastDraw = now;
      timeline.setPalette(state.redMode ? RED_PALETTE : PALETTE);
      timeline.setPasses(passView().timeline, state.passHours);
      timeline.draw(Date.now());
    }
  }
  if (s === 'sky' || s === 'passes') updateHeroCountdown();
  updateInfoCard(false);
  // Cleared once, after every view that wanted it has had its look.
  state.frameDirty = false;
}

function toTimelinePass(p) {
  // PassTimeline speaks the station's wire format, where instants are ISO
  // strings. Converting here keeps that view usable unchanged.
  return {
    norad_id: p.norad_id, name: p.name,
    aos_utc: new Date(p.aos_ms).toISOString(),
    tca_utc: new Date(p.tca_ms).toISOString(),
    los_utc: new Date(p.los_ms).toISOString(),
    max_elevation_deg: p.max_el,
    illuminated: p.illuminated,
    magnitude: p.magnitude,
  };
}

function skyState() {
  const st = {
    frame: state.frame, meta: state.meta, mask: skyMask(),
    selectionIndex: state.selectionIndex, selectionName: state.selectionName,
    passArc: state.passArc,
    gnss: state.gnssOn ? state.gnssStatus : null,
    aimElevation: state.compass ? state.aimElevation : null,
  };
  if (state.frame && state.observer) {
    const sun = lookAtEcef(state.frame.sunEcef, state.observer);
    st.sunAz = sun.az;
    st.sunElevationDeg = sun.el;
    const moonVec = moonEcef(displayNow());
    const moon = lookAtEcef(moonVec, state.observer);
    st.moonAz = moon.az;
    st.moonElevationDeg = moon.el;
    st.moonPhase = moonPhaseFraction(moonVec, state.frame.sunEcef);
  }
  return st;
}

function mapState() {
  return {
    frame: state.frame, meta: state.meta, mask: state.mask,
    selectionIndex: state.selectionIndex, track: state.track,
    watch: state.watch,
    observer: state.observer
      ? { lat: state.observer.lat_deg, lon: state.observer.lon_deg } : null,
  };
}

/**
 * The Moon, to about a third of a degree.
 *
 * Meeus's abbreviated lunar theory: the three largest periodic terms in
 * longitude and one in latitude. The full series runs to sixty terms and gets
 * you arcseconds; this gets you a marker in the right place and a phase you can
 * trust, which is all a tracker needs. Moonlight is the reason a magnitude 5
 * pass fails, so it belongs on the dome next to the satellites it will drown.
 *
 * Returned in the same Earth-fixed frame as the sun vector, so it goes through
 * exactly the same topocentric code.
 */
function moonEcef(unixMs) {
  const jd = unixMs / 86400000 + 2440587.5;
  const t = (jd - 2451545.0) / 36525.0;
  const d2r = Math.PI / 180;
  const lp = (218.316 + 481267.881 * t) * d2r;      // mean longitude
  const m = (134.963 + 477198.867 * t) * d2r;       // mean anomaly
  const f = (93.272 + 483202.017 * t) * d2r;        // argument of latitude
  const lambda = lp + 6.289 * d2r * Math.sin(m);
  const beta = 5.128 * d2r * Math.sin(f);
  const dist = 385001 - 20905 * Math.cos(m);        // km
  const eps = (23.439 - 4.0e-7 * (jd - 2451545.0)) * d2r;

  const cb = Math.cos(beta), sb = Math.sin(beta);
  const cl = Math.cos(lambda), sl = Math.sin(lambda);
  const x = dist * cb * cl;
  const y = dist * (Math.cos(eps) * cb * sl - Math.sin(eps) * sb);
  const z = dist * (Math.sin(eps) * cb * sl + Math.cos(eps) * sb);

  // Same TEME-compatible treatment as the sun: one rotation by GMST.
  const tt = (jd - 2451545.0) / 36525.0;
  let secs = 67310.54841 + (876600.0 * 3600.0 + 8640184.812866) * tt
    + 0.093104 * tt * tt - 6.2e-6 * tt * tt * tt;
  let deg = (secs / 240.0) % 360.0;
  if (deg < 0) deg += 360.0;
  const g = deg * d2r;
  const cg = Math.cos(g), sg = Math.sin(g);
  return [cg * x + sg * y, -sg * x + cg * y, z];
}

/**
 * Illuminated fraction, from the Sun-Moon elongation seen from Earth.
 *
 * 0 is new, 1 is full. Good to a percent or so, which is far finer than the
 * question it answers -- "is tonight washed out".
 */
function moonPhaseFraction(moon, sun) {
  const dot = moon[0] * sun[0] + moon[1] * sun[1] + moon[2] * sun[2];
  const nm = Math.hypot(moon[0], moon[1], moon[2]);
  const ns = Math.hypot(sun[0], sun[1], sun[2]);
  const elong = Math.acos(Math.max(-1, Math.min(1, dot / (nm * ns))));
  return (1 - Math.cos(elong)) / 2;
}

/**
 * The sun in Earth-fixed coordinates at an arbitrary time.
 *
 * The propagation frame carries the sun vector for *now*, which is all the dome
 * needs. Rise, set and twilight need it at times that have not happened yet, so
 * the same analytic series the worker uses is repeated here rather than asking
 * the worker for a hundred instants.
 */
function sunEcefAt(unixMs) {
  const jd = unixMs / 86400000 + 2440587.5;
  const n = jd - 2451545.0;
  const d2r = Math.PI / 180;
  const meanLong = (280.460 + 0.9856474 * n) * d2r;
  const meanAnom = (357.528 + 0.9856003 * n) * d2r;
  const lambda = meanLong + 1.915 * d2r * Math.sin(meanAnom)
    + 0.020 * d2r * Math.sin(2 * meanAnom);
  const eps = (23.439 - 4.0e-7 * n) * d2r;
  const dist = (1.00014 - 0.01671 * Math.cos(meanAnom)
    - 0.00014 * Math.cos(2 * meanAnom)) * 149597870.7;
  const x = dist * Math.cos(lambda);
  const y = dist * Math.cos(eps) * Math.sin(lambda);
  const z = dist * Math.sin(eps) * Math.sin(lambda);
  const t = (jd - 2451545.0) / 36525.0;
  let secs = 67310.54841 + (876600.0 * 3600.0 + 8640184.812866) * t
    + 0.093104 * t * t - 6.2e-6 * t * t * t;
  let deg = (secs / 240.0) % 360.0;
  if (deg < 0) deg += 360.0;
  const g = deg * d2r;
  const cg = Math.cos(g), sg = Math.sin(g);
  return [cg * x + sg * y, -sg * x + cg * y, z];
}

/**
 * When it gets dark, and when the moon is in the way.
 *
 * The two questions that decide whether tonight is worth going outside for, and
 * neither is answerable from a sun elevation reading alone. Found by walking
 * the next 24 hours in five-minute steps and bisecting each crossing -- crude,
 * but the whole scan is a few hundred evaluations of an analytic series and it
 * runs once every few minutes rather than once a frame.
 *
 * Thresholds are the conventional ones: 0 deg for rise and set, -6 for civil
 * twilight (the point at which a bright satellite becomes findable) and -18 for
 * astronomical darkness (when a faint one does).
 */
function skyEvents() {
  if (!state.observer) return null;
  const obs = state.observer;
  const stepMs = 5 * 60000;
  const start = displayNow();
  const elevationOf = (vecFn, t) => lookAtEcef(vecFn(t), obs).el;

  const findCrossing = (vecFn, threshold, rising) => {
    let prev = elevationOf(vecFn, start) - threshold;
    for (let i = 1; i <= 288; i++) {
      const t = start + i * stepMs;
      const cur = elevationOf(vecFn, t) - threshold;
      const crossed = rising ? (prev <= 0 && cur > 0) : (prev >= 0 && cur < 0);
      if (crossed) {
        // Bisect to the minute; finer than that is false precision against a
        // geometric horizon with no refraction and buildings in it.
        let lo = t - stepMs, hi = t;
        for (let k = 0; k < 12; k++) {
          const mid = (lo + hi) / 2;
          const v = elevationOf(vecFn, mid) - threshold;
          if ((v > 0) === rising) hi = mid; else lo = mid;
        }
        return (lo + hi) / 2;
      }
      prev = cur;
    }
    return null;
  };

  return {
    sunset: findCrossing(sunEcefAt, 0, false),
    sunrise: findCrossing(sunEcefAt, 0, true),
    duskCivil: findCrossing(sunEcefAt, -6, false),
    darkAstro: findCrossing(sunEcefAt, -18, false),
    dawnAstro: findCrossing(sunEcefAt, -18, true),
    moonrise: findCrossing(moonEcef, 0, true),
    moonset: findCrossing(moonEcef, 0, false),
  };
}

function renderNightStrip() {
  const strip = $('nightStrip');
  if (!strip || !state.frame || !state.observer) return;
  const now = performance.now();
  // The answers move by a minute an hour; recomputing more often than this is
  // work for nothing.
  if (strip._at && now - strip._at < 120000) return;
  strip._at = now;

  const ev = skyEvents();
  if (!ev) return;
  const sunEl = lookAtEcef(state.frame.sunEcef, state.observer).el;
  const moonVec = moonEcef(displayNow());
  const moonEl = lookAtEcef(moonVec, state.observer).el;
  const phase = moonPhaseFraction(moonVec, state.frame.sunEcef);

  const cell = (label, ms, live) => `<div class="${live ? 'now' : ''}">
    <b>${ms ? fmtLocal(ms) : '—'}</b><span>${label}</span></div>`;

  const daylight = sunEl > 0;
  const parts = [];
  parts.push(cell(daylight ? 'sunset' : 'sunrise',
    daylight ? ev.sunset : ev.sunrise, false));
  parts.push(cell(sunEl > -18 ? 'astro dark' : 'dawn',
    sunEl > -18 ? ev.darkAstro : ev.dawnAstro, sunEl <= -18));
  parts.push(cell(moonEl > 0 ? 'moon sets' : 'moon rises',
    moonEl > 0 ? ev.moonset : ev.moonrise, false));
  parts.push(`<div><b>${Math.round(phase * 100)}%</b>
    <span>moon ${moonEl > 0 ? 'up' : 'down'}</span></div>`);

  strip.innerHTML = parts.join('');
  strip.hidden = false;
}

/** Topocentric az/el of an Earth-fixed vector, for the sun marker. */
function lookAtEcef(vec, observer) {
  const lat = observer.lat_deg * RAD, lon = observer.lon_deg * RAD;
  const n = WGS84_A / Math.sqrt(1 - WGS84_E2 * Math.sin(lat) ** 2);
  const alt = (observer.alt_m || 0) / 1000;
  const ox = (n + alt) * Math.cos(lat) * Math.cos(lon);
  const oy = (n + alt) * Math.cos(lat) * Math.sin(lon);
  const oz = (n * (1 - WGS84_E2) + alt) * Math.sin(lat);
  const dx = vec[0] - ox, dy = vec[1] - oy, dz = vec[2] - oz;
  const range = Math.hypot(dx, dy, dz);
  const sinLat = Math.sin(lat), cosLat = Math.cos(lat);
  const sinLon = Math.sin(lon), cosLon = Math.cos(lon);
  const south = sinLat * cosLon * dx + sinLat * sinLon * dy - cosLat * dz;
  const east = -sinLon * dx + cosLon * dy;
  const zenith = cosLat * cosLon * dx + cosLat * sinLon * dy + sinLat * dz;
  let az = Math.atan2(east, -south) * DEG;
  if (az < 0) az += 360;
  return { az, el: Math.asin(Math.max(-1, Math.min(1, zenith / range))) * DEG, range };
}

// ===========================================================================
//  Rendering: sky screen
// ===========================================================================

function renderUpNow() {
  if (!state.frame || !state.meta) return;
  const now = performance.now();
  // Twice a second is plenty: elevations move by hundredths of a degree between
  // frames, and rebuilding a list at 60 Hz is the one thing here that would
  // cost real battery.
  if (renderUpNow._last && now - renderUpNow._last < 500) return;
  renderUpNow._last = now;

  const { look, flags } = state.frame;
  const mask = skyMask();
  let above = 0, lit = 0;
  const rows = [];
  for (let i = 0; i < flags.length; i++) {
    if (!(flags[i] & F_ABOVE)) continue;
    above++;
    if (flags[i] & F_SUNLIT) lit++;
    if (mask && !mask[i]) continue;
    rows.push([look[i * 3 + 1], i]);
  }
  rows.sort((a, b) => b[0] - a[0]);

  $('hudAbove').textContent = above;
  $('hudLit').textContent = lit;
  const sun = state.observer ? lookAtEcef(state.frame.sunEcef, state.observer) : null;
  $('hudSun').textContent = sun ? `${sun.el.toFixed(0)}°` : '—';
  if (state.observer) {
    const mv = moonEcef(displayNow());
    const m = lookAtEcef(mv, state.observer);
    const phase = Math.round(moonPhaseFraction(mv, state.frame.sunEcef) * 100);
    // Below the horizon it cannot wash anything out, and saying so is more
    // use than a percentage that implies it can.
    $('hudMoon').textContent = m.el < 0 ? 'down' : `${phase}%`;
  }
  $('upNowCount').textContent = rows.length;
  renderNightStrip();

  const top = rows.slice(0, 10);
  const list = $('upNowList');

  // Rebuild the rows only when the *set* of listed objects changes -- not when
  // two of them swap rank, which happens constantly as elevations cross. The
  // rows are therefore identity-agnostic shells whose every field, name
  // included, is written in place; the old version keyed off rendered HTML
  // length and tore the list down several times a second to display numbers it
  // could simply have overwritten.
  const key = top.map(([, i]) => i).sort((a, b) => a - b).join(',');
  if (list.dataset.key !== key) {
    list.dataset.key = key;
    list.innerHTML = top.length
      ? top.map(() => `<div class="row row-with-star">
          <span class="dot" data-dot style="margin-left:19px"></span>
          <button class="row-main" data-index="" style="text-align:left;min-width:0">
            <span class="row-title" data-name></span>
            <span class="row-sub" data-sub></span>
          </button>
          <span class="row-side">
            <span class="row-el" data-el></span>
            <span class="row-when">elev</span>
          </span>
          <button class="star" data-star="" aria-pressed="false" aria-label="Watchlist">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"
              stroke-linejoin="round"><path d="M12 3l2.7 5.9 6.3.7-4.7 4.3 1.3 6.4L12 17l-5.6 3.3
              1.3-6.4L3 9.6l6.3-.7z"/></svg>
          </button>
        </div>`).join('')
      : '<p class="note" style="padding:0 2px">Nothing above your horizon right now.</p>';
  }

  const nodes = list.children;
  for (let k = 0; k < top.length && k < nodes.length; k++) {
    const [el, i] = top[k];
    const row = nodes[k];
    const nameNode = row.querySelector ? row.querySelector('[data-name]') : null;
    if (!nameNode) continue;
    const norad = state.meta.ids[i];
    const az = look[i * 3];
    const range = look[i * 3 + 2];
    const sunlit = (state.frame.flags[i] & F_SUNLIT) !== 0;
    const colour = ['var(--amber)', 'var(--cyan)', 'var(--violet)',
      'var(--pink)', 'var(--faint)'][state.meta.regime[i]];

    row.classList.toggle('is-sel', i === state.selectionIndex);
    nameNode.textContent = state.meta.names[i];
    row.querySelector('[data-index]').dataset.index = String(i);
    row.querySelector('[data-dot]').style.background =
      sunlit ? colour : 'var(--eclipsed)';
    row.querySelector('[data-sub]').textContent =
      `${compassPoint(az)} ${az.toFixed(0)}° · ${range.toFixed(0)} km · `
      + `${sunlit ? 'sunlit' : 'eclipsed'}`;
    row.querySelector('[data-el]').textContent = `${el.toFixed(1)}°`;
    const star = row.querySelector('.star');
    star.dataset.star = String(norad);
    star.setAttribute('aria-pressed', String(isWatched(norad)));
  }
}

function renderHero() {
  const p = nextPass();
  $('heroEmpty').hidden = !!p;
  $('heroBody').hidden = !p;
  if (!p) return;
  $('heroName').textContent = p.name;
  $('heroEl').textContent = `${p.max_el.toFixed(0)}°`;
  $('heroDur').textContent = fmtDuration(p.duration_s);
  $('heroAz').textContent = `${compassPoint(p.aos_az)}→${compassPoint(p.los_az)}`;
  const v = visibility(p);
  $('heroMag').textContent = fmtMagnitude(p);
  $('heroMag').className = `num ${v.cls}`;
  updateHeroCountdown();
}

function updateHeroCountdown() {
  const p = nextPass();
  if (!p) return;
  const el = $('heroCount');
  const now = Date.now();
  if (now >= p.aos_ms && now <= p.los_ms) {
    el.textContent = `up · ${fmtCountdown(p.los_ms - now)} left`;
    el.classList.add('is-now');
  } else {
    el.textContent = fmtCountdown(p.aos_ms - now);
    el.classList.remove('is-now');
  }
}

// ===========================================================================
//  Rendering: pass list
// ===========================================================================

function renderPasses() {
  const list = $('passList');
  const passes = visiblePasses();
  $('passCount').textContent = passes.length;
  $('passEmpty').hidden = passes.length > 0;

  const now = Date.now();
  let lastDay = '';
  const parts = [];
  // A 24-hour window over the whole catalogue is a few thousand passes, and
  // nobody reads a few thousand rows. The list is capped and says so, which is
  // an honest prompt to narrow the filters rather than a silent truncation.
  const LIMIT = 200;
  for (const p of passes.slice(0, LIMIT)) {
    const day = fmtDayLabel(p.aos_ms);
    if (day !== lastDay) {
      parts.push(`<div class="daydiv">${escapeHtml(day)}</div>`);
      lastDay = day;
    }
    const v = visibility(p);
    const age = tleAge(p.epoch);
    const live = now >= p.aos_ms && now <= p.los_ms;
    parts.push(`<div class="row row-with-star ${p.norad_id === state.selectionNorad ? 'is-sel' : ''}">
      <svg class="row-arc" viewBox="0 0 46 30" data-arc="${p.norad_id}-${p.aos_ms}"></svg>
      <button class="row-main" style="text-align:left;min-width:0"
        data-norad="${p.norad_id}" data-aos="${p.aos_ms}">
        <span class="row-title">${escapeHtml(p.name)}</span>
        <span class="row-sub">
          <span class="${v.cls}">${v.label}</span> ·
          ${fmtMagnitude(p)} · ${fmtDuration(p.duration_s)} ·
          ${compassPoint(p.aos_az)}→${compassPoint(p.los_az)}
          · <span class="age ${age.badge}">${age.text}</span>
        </span>
      </button>
      <span class="row-side">
        <span class="row-el">${p.max_el.toFixed(0)}°</span>
        <span class="row-when">${live ? 'now' : fmtLocal(p.aos_ms)}</span>
      </span>
      ${starMarkup(p.norad_id)}
    </div>`);
  }
  if (passes.length > LIMIT) {
    parts.push(`<p class="note" style="text-align:center;padding:14px 0">
      Showing the first ${LIMIT} of ${passes.length}. Raise the minimum
      elevation, or filter to observable passes, to see fewer and better ones.</p>`);
  }
  list.innerHTML = parts.join('');

  for (const svg of list.querySelectorAll('.row-arc')) {
    const key = svg.dataset.arc;
    const p = passes.find((q) => `${q.norad_id}-${q.aos_ms}` === key);
    if (p) drawRowArc(svg, p);
  }
  for (const btn of list.querySelectorAll('[data-norad]')) {
    btn.addEventListener('click', () => {
      const p = passes.find((q) => q.norad_id === Number(btn.dataset.norad)
        && q.aos_ms === Number(btn.dataset.aos));
      if (p) { selectByNorad(p.norad_id, { open: false }); requestArc(p); openDetail(p); }
    });
  }
  wireStars(list);
}

// ===========================================================================
//  Rendering: catalogue (virtualised)
// ===========================================================================

function renderCatalogue() {
  const scroll = $('catScroll');
  const inner = $('catInner');
  if (!state.meta) return;
  inner.style.height = `${state.filtered.length * CAT_ROW_H + 12}px`;
  if (renderCatalogue.invalidate) {
    inner.dataset.window = '';
    renderCatalogue.invalidate = false;
  }

  const top = scroll.scrollTop;
  const height = scroll.clientHeight || window.innerHeight;
  const first = Math.max(0, Math.floor(top / CAT_ROW_H) - 3);
  const last = Math.min(state.filtered.length,
    Math.ceil((top + height) / CAT_ROW_H) + 3);

  // Scroll fires far more often than the visible window actually changes rows.
  // Rebuilding identical markup on every one of those events -- and rebinding a
  // listener per row while doing it -- is what makes a virtualised list feel
  // worse than a plain one.
  const windowKey = `${first}:${last}:${state.selectionIndex}:${state.filtered.length}`;
  if (inner.dataset.window === windowKey) return;
  inner.dataset.window = windowKey;

  const frame = state.frame;
  const parts = [];
  for (let k = first; k < last; k++) {
    const i = state.filtered[k];
    const name = state.meta.names[i];
    const colour = ['var(--amber)', 'var(--cyan)', 'var(--violet)',
      'var(--pink)', 'var(--faint)'][state.meta.regime[i]];
    const above = frame && (frame.flags[i] & F_ABOVE);
    const el = above ? `${frame.look[i * 3 + 1].toFixed(1)}°` : '';
    const age = tleAge(state.meta.epochs[i]);
    parts.push(`<div class="catrow ${i === state.selectionIndex ? 'is-sel' : ''}"
      style="top:${k * CAT_ROW_H}px" data-index="${i}">
      <span class="dot" style="background:${colour}"></span>
      <span class="row-main">
        <span class="row-title">${escapeHtml(name)}</span>
        <span class="row-sub">${state.meta.ids[i]} ·
          ${escapeHtml(state.meta.categories[state.meta.cats[i]])} ·
          ${state.meta.regimes[state.meta.regime[i]]}</span>
      </span>
      <span class="row-side">
        <span class="row-el" style="color:${above ? 'var(--text)' : 'var(--faint)'}">${el || '—'}</span>
        <span class="age ${age.badge}">${age.text}</span>
      </span>
    </div>`);
  }
  inner.innerHTML = parts.join('');
}

/**
 * Layer switching for the globe and the map.
 *
 * The catalogue arrives already labelled by group -- stations, navigation,
 * starlink, comms, weather, debris -- because each group is fetched
 * separately, so the layers are the constellations themselves rather than a
 * classification invented here. Turning one off narrows the *shared* mask, so
 * the globe, the flat map, the sky dome and the catalogue list all agree; a
 * layer switch that only affected the view you happened to be looking at would
 * be a different bug in every other view.
 */
const LAYER_COLOURS = {
  stations: 'var(--amber)', visual: 'var(--sunlit)', navigation: 'var(--cyan)',
  starlink: 'var(--violet)', comms: 'var(--violet)', weather: 'var(--cyan)',
  'earth-obs': 'var(--cyan)', science: 'var(--pink)', military: 'var(--red)',
  geostationary: 'var(--violet)', amateur: 'var(--amber)', cubesat: 'var(--amber)',
  debris: 'var(--red)', other: 'var(--faint)',
};

function renderLayers() {
  const body = $('layersBody');
  if (!body || !state.categoryCounts) return;
  const entries = [...state.categoryCounts.entries()].sort((a, b) => b[1] - a[1]);
  body.innerHTML = entries.map(([cat, n]) => {
    const on = !state.layersOff.has(cat);
    return `<button class="layer ${on ? 'is-on' : 'is-off'}" data-layer="${escapeHtml(cat)}">
      <i style="background:${LAYER_COLOURS[cat] || 'var(--faint)'}"></i>
      <span>${escapeHtml(cat)}</span><b>${n}</b>
    </button>`;
  }).join('')
    + `<div style="border-top:1px solid var(--line-soft);margin-top:8px;padding-top:6px">
      ${['payload', 'rocket', 'debris'].map((t) => {
    const on = !state.types.size || state.types.has(t);
    return `<button class="layer ${on ? 'is-on' : 'is-off'}" data-layertype="${t}">
        <i style="background:${t === 'debris' ? 'var(--red)'
      : t === 'rocket' ? 'var(--amber)' : 'var(--cyan)'}"></i>
        <span>${TYPE_PLURAL[t]}</span></button>`;
  }).join('')}</div>`;

  for (const btn of body.querySelectorAll('[data-layer]')) {
    btn.addEventListener('click', () => {
      const c = btn.dataset.layer;
      if (state.layersOff.has(c)) state.layersOff.delete(c); else state.layersOff.add(c);
      haptic(6);
      applyFilter();
      renderLayers();
      saveUiState();
    });
  }
  for (const btn of body.querySelectorAll('[data-layertype]')) {
    btn.addEventListener('click', () => {
      const t = btn.dataset.layertype;
      // An empty type set means "everything"; the first tap has to turn that
      // into an explicit set or it would read as switching everything off.
      if (!state.types.size) {
        state.types = new Set(['payload', 'rocket', 'debris']);
      }
      if (state.types.has(t)) state.types.delete(t); else state.types.add(t);
      if (state.types.size === 3) state.types.clear();
      haptic(6);
      applyFilter();
      renderLayers();
      for (const chip of document.querySelectorAll('[data-type]')) {
        chip.classList.toggle('is-on', state.types.has(chip.dataset.type));
      }
      saveUiState();
    });
  }
}

function renderFacets() {
  const wrap = $('facets');
  const entries = [...state.categoryCounts.entries()].sort((a, b) => b[1] - a[1]);
  wrap.innerHTML = entries.map(([cat, n]) =>
    `<button class="chip ${state.facets.has(cat) ? 'is-on' : ''}" data-facet="${escapeHtml(cat)}">
      ${escapeHtml(cat)}<span class="n">${n}</span></button>`).join('');
  for (const btn of wrap.querySelectorAll('[data-facet]')) {
    btn.addEventListener('click', () => {
      const c = btn.dataset.facet;
      if (state.facets.has(c)) state.facets.delete(c); else state.facets.add(c);
      btn.classList.toggle('is-on');
      haptic(6);
      applyFilter();
      saveUiState();
    });
  }
}

function renderGlobeOverlay() {
  if (!state.frame) return;
  const el = $('globeOverlay');
  const now = performance.now();
  if (el._last && now - el._last < 500) return;
  el._last = now;
  el.innerHTML = `${state.frame.count} objects<br>${state.frame.visible} above horizon<br>`
    + `${state.frame.smoothedCostMs.toFixed(1)} ms / tick`;
}

// ===========================================================================
//  Radio: downlink frequencies and Doppler tuning
// ===========================================================================

/**
 * A small, deliberately incomplete table of downlink frequencies.
 *
 * The station fetches the full SatNOGS transmitter database -- five thousand
 * entries -- but that is another network dependency and another few megabytes
 * for a phone, and the long tail of it is transmitters nobody without a dish
 * will ever hear. What is here is the set an operator with a handheld actually
 * tunes: the amateur satellites, the ISS, and the weather birds whose APT you
 * can decode with a bit of wire.
 *
 * Frequencies are the nominal downlink in MHz. They move: satellites are
 * re-tasked, transponders are switched, and a mode changes with the schedule.
 * Treat this as a starting point for the dial, which is what the Doppler
 * correction beside it is for.
 */
const DOWNLINKS = {
  25544: [{ mhz: 145.800, label: 'ISS voice / SSTV', mode: 'FM' },
          { mhz: 145.825, label: 'ISS APRS digipeater', mode: 'FM' },
          { mhz: 437.800, label: 'ISS repeater down', mode: 'FM' }],
  27607: [{ mhz: 436.795, label: 'SO-50 repeater', mode: 'FM' }],
  43017: [{ mhz: 145.960, label: 'AO-91 repeater', mode: 'FM' }],
  43137: [{ mhz: 145.880, label: 'AO-92 repeater', mode: 'FM' }],
  39444: [{ mhz: 145.935, label: 'FUNcube-1 telemetry', mode: 'BPSK' }],
  42761: [{ mhz: 145.860, label: 'CAS-4A transponder', mode: 'SSB/CW' }],
  42759: [{ mhz: 145.915, label: 'CAS-4B transponder', mode: 'SSB/CW' }],
  40908: [{ mhz: 437.200, label: 'LilacSat-2', mode: 'FM' }],
  25338: [{ mhz: 137.620, label: 'NOAA 15 APT', mode: 'APT' }],
  28654: [{ mhz: 137.9125, label: 'NOAA 18 APT', mode: 'APT' }],
  33591: [{ mhz: 137.100, label: 'NOAA 19 APT', mode: 'APT' }],
  40069: [{ mhz: 137.100, label: 'Meteor-M2 LRPT', mode: 'LRPT' }],
  44387: [{ mhz: 137.900, label: 'Meteor-M2 2 LRPT', mode: 'LRPT' }],
};

/** Default dial positions when the object is not in the table. */
const GENERIC_BANDS = [
  { mhz: 145.800, label: '2 m band', mode: '' },
  { mhz: 437.500, label: '70 cm band', mode: '' },
];

function downlinksFor(norad) {
  return DOWNLINKS[norad] || GENERIC_BANDS;
}

/**
 * Where to actually tune, right now.
 *
 * A satellite approaching at 7 km/s arrives about 10 kHz high on 437 MHz and
 * leaves 10 kHz low; that is several channel widths, and it is the single thing
 * that makes an unprepared operator conclude the satellite is not transmitting.
 */
function dopplerRows(norad, shiftRatio) {
  return downlinksFor(norad).map((tx) => {
    const offsetKhz = tx.mhz * 1000 * shiftRatio;
    return {
      label: tx.label,
      mode: tx.mode,
      nominal: tx.mhz,
      tune: tx.mhz * (1 + shiftRatio),
      offsetKhz,
      known: !!DOWNLINKS[norad],
    };
  });
}

// ===========================================================================
//  Info card
// ===========================================================================

/**
 * Live telemetry for whatever was last touched.
 *
 * Docked rather than modal, because the whole point of tapping something on a
 * map is to carry on looking at the map. The full sheet is one button away for
 * when you actually want the element set and the pass table.
 *
 * Everything here is derived from the propagation frame the views are already
 * drawing, so it costs one read per field and stays exactly in step with the
 * dot you tapped — including under time travel.
 */
function showInfoCard() {
  const card = $('infoCard');
  document.body.classList.add('has-info');
  card.hidden = false;
  card.classList.remove('is-place');
  void card.offsetHeight;
  card.classList.add('is-on');
  state.infoMode = 'satellite';
  updateInfoCard(true);
}

function hideInfoCard() {
  const card = $('infoCard');
  document.body.classList.remove('has-info');
  card.classList.remove('is-on');
  setTimeout(() => {
    if (!card.classList.contains('is-on')) card.hidden = true;
  }, 300);
}

/**
 * Orbital speed without another propagation.
 *
 * Vis-viva: v² = μ(2/r − 1/a). The radius comes from the frame the views are
 * already drawing and the semi-major axis from the element set, so the number
 * is free. It is Keplerian rather than osculating — a few metres per second out
 * — which is far inside anything worth showing next to a name.
 */
function orbitalSpeedKms(index, rKm) {
  const b = state.meta;
  if (!b || !rKm) return null;
  const mm = meanMotionOf(index);
  if (!mm) return null;
  const n = mm * 2 * Math.PI / 86400;
  const a = Math.cbrt(398600.4418 / (n * n));
  const v2 = 398600.4418 * (2 / rKm - 1 / a);
  return v2 > 0 ? Math.sqrt(v2) : null;
}

/** Mean motion in revolutions per day, read straight off line 2. */
function meanMotionOf(index) {
  const l2 = state.meta.l2[index];
  if (!l2 || l2.length < 63) return null;
  const v = parseFloat(l2.substring(52, 63));
  return Number.isFinite(v) ? v : null;
}

function updateInfoCard(force) {
  const card = $('infoCard');
  if (card.hidden || state.infoMode === 'place' || state.infoMode === 'body') return;
  const i = state.selectionIndex;
  const b = state.meta;
  if (i < 0 || !b) return;

  const now = performance.now();
  // Four times a second. The numbers change slowly enough that a 60 Hz rewrite
  // is only heat, and the tabular figures mean nothing shifts between updates.
  if (!force && card._last && now - card._last < 250) return;
  card._last = now;

  const norad = b.ids[i];
  if (force) {
    $('infoName').textContent = b.names[i];
    $('infoDot').style.background = ['var(--amber)', 'var(--cyan)', 'var(--violet)',
      'var(--pink)', 'var(--faint)'][b.regime[i]];
    const age = tleAge(b.epochs[i]);
    $('infoSub').innerHTML = `${norad} · ${escapeHtml(TYPE_LABEL[objectType(i)])} ·
      ${b.regimes[b.regime[i]]} · <span class="age ${age.badge}">${age.text} old</span>`;
    $('infoStar').setAttribute('aria-pressed', String(isWatched(norad)));
  }

  const frame = state.frame;
  const grid = $('infoGrid');
  if (!frame || !(frame.flags[i] & F_OK)) {
    grid.innerHTML = '<div><b>—</b><span>no solution</span></div>';
    return;
  }

  const lat = frame.lla[i * 3];
  const lon = frame.lla[i * 3 + 1];
  const alt = frame.lla[i * 3 + 2];
  const r = Math.hypot(frame.ecef[i * 3], frame.ecef[i * 3 + 1], frame.ecef[i * 3 + 2]);
  const speed = orbitalSpeedKms(i, r);
  const above = (frame.flags[i] & F_ABOVE) !== 0;
  const sunlit = (frame.flags[i] & F_SUNLIT) !== 0;
  const mm = meanMotionOf(i);
  const periodMin = mm ? 1440 / mm : null;
  // How much of the Earth can see it: the Earth-central half-angle.
  const footprint = alt > 0
    ? Math.acos(6378.137 / (6378.137 + alt)) * 6378.137 : null;

  const cells = [
    [`${alt.toFixed(0)} km`, 'altitude'],
    [speed ? `${speed.toFixed(2)}` : '—', 'km/s'],
    [above ? `${frame.look[i * 3 + 1].toFixed(1)}°` : 'below', above ? 'elevation' : 'horizon'],
    [above ? `${frame.look[i * 3 + 2].toFixed(0)}` : '—', above ? 'range km' : ''],
    [`${lat.toFixed(2)}°`, 'latitude'],
    [`${lon.toFixed(2)}°`, 'longitude'],
    [periodMin ? `${periodMin.toFixed(1)}` : '—', 'period min'],
    [sunlit ? 'sunlit' : 'eclipsed', 'illumination'],
  ];
  if (above) {
    cells[2] = [`${frame.look[i * 3 + 1].toFixed(1)}°`, 'elevation'];
    cells[3] = [`${compassPoint(frame.look[i * 3])}`, 'azimuth'];
  }
  if (footprint) cells.push([`${Math.round(footprint)}`, 'footprint km']);

  grid.innerHTML = cells.map(([v, k]) =>
    `<div><b>${escapeHtml(String(v))}</b><span>${escapeHtml(k)}</span></div>`).join('');
}

/**
 * The card in place mode: what is at this point on the map.
 *
 * Long-pressing a map and being told where you pressed is the oldest map
 * affordance there is, and here it doubles as the fastest way to set an
 * observer somewhere you are not.
 */
function showPlaceCard(lat, lon) {
  const card = $('infoCard');
  document.body.classList.add('has-info');
  state.infoMode = 'place';
  state.placeLat = lat;
  state.placeLon = lon;
  card.hidden = false;
  card.classList.add('is-place');
  void card.offsetHeight;
  card.classList.add('is-on');
  haptic(16);

  $('infoDot').style.background = 'var(--cyan)';
  $('infoName').textContent = 'Point on the map';
  $('infoSub').textContent = 'Long press';
  $('infoStar').hidden = true;
  $('infoGrid').innerHTML = `
    <div><b>${lat.toFixed(4)}°</b><span>latitude</span></div>
    <div><b>${lon.toFixed(4)}°</b><span>longitude</span></div>`;
  $('infoDetails').textContent = 'Set as observer';
  $('infoCentre').textContent = 'Dismiss';
}

/**
 * The Sun or the Moon in the info card.
 *
 * Both are already computed for the dome and both answer the question the whole
 * app is really about -- whether it is dark enough, and whether the moon will
 * drown what you came to see -- so they may as well be tappable.
 */
function showBodyCard(name) {
  const card = $('infoCard');
  const ev = skyEvents();
  const isMoon = name === 'moon';
  const vec = isMoon ? moonEcef(displayNow()) : state.frame.sunEcef;
  const look = lookAtEcef(vec, state.observer);
  const phase = isMoon ? moonPhaseFraction(vec, state.frame.sunEcef) : null;

  state.infoMode = 'body';
  document.body.classList.add('has-info');
  card.hidden = false;
  card.classList.remove('is-place');
  void card.offsetHeight;
  card.classList.add('is-on');
  haptic(10);

  $('infoDot').style.background = isMoon ? '#E8ECF2' : 'var(--sunlit)';
  $('infoName').textContent = isMoon ? 'The Moon' : 'The Sun';
  $('infoStar').hidden = true;
  $('infoSub').textContent = isMoon
    ? `${Math.round(phase * 100)}% illuminated · ${phaseName(phase, vec)}`
    : (look.el > 0 ? 'Up — the sky is not dark'
      : look.el > -6 ? 'Civil twilight'
        : look.el > -18 ? 'Nautical / astronomical twilight' : 'Astronomically dark');

  const cells = [
    [`${look.el.toFixed(1)}°`, 'elevation'],
    [`${compassPoint(look.az)}`, 'azimuth'],
    [`${Math.round(look.range).toLocaleString()}`, isMoon ? 'km away' : 'km away'],
  ];
  if (isMoon) {
    cells.push([`${Math.round(phase * 100)}%`, 'illuminated']);
    cells.push([ev && ev.moonrise ? fmtLocal(ev.moonrise) : '—', 'moonrise']);
    cells.push([ev && ev.moonset ? fmtLocal(ev.moonset) : '—', 'moonset']);
  } else {
    cells.push([ev && ev.sunrise ? fmtLocal(ev.sunrise) : '—', 'sunrise']);
    cells.push([ev && ev.sunset ? fmtLocal(ev.sunset) : '—', 'sunset']);
    cells.push([ev && ev.darkAstro ? fmtLocal(ev.darkAstro) : '—', 'astro dark']);
  }
  $('infoGrid').innerHTML = cells.map(([v, k]) =>
    `<div><b>${escapeHtml(String(v))}</b><span>${escapeHtml(k)}</span></div>`).join('');
  $('infoDetails').textContent = 'Dismiss';
  $('infoCentre').textContent = isMoon ? 'Moon phase' : 'Twilight';
}

/**
 * Waxing or waning, from whether the moon leads or trails the sun.
 *
 * The illuminated fraction alone cannot tell them apart -- a 30% crescent looks
 * identical either side of new -- and which one it is decides whether tonight
 * gets better or worse over the next week.
 */
function phaseName(fraction, moonVec) {
  const sun = state.frame.sunEcef;
  // Cross product's z component: positive when the moon is east of the sun,
  // which is the waxing half of the cycle.
  const cross = sun[0] * moonVec[1] - sun[1] * moonVec[0];
  const waxing = cross > 0;
  if (fraction < 0.03) return 'new';
  if (fraction > 0.97) return 'full';
  const dir = waxing ? 'waxing' : 'waning';
  if (fraction < 0.47) return `${dir} crescent`;
  if (fraction < 0.53) return waxing ? 'first quarter' : 'last quarter';
  return `${dir} gibbous`;
}

function leaveBodyMode() {
  state.infoMode = 'satellite';
  $('infoStar').hidden = false;
  $('infoDetails').textContent = 'Full details';
  $('infoCentre').textContent = 'Centre';
}

function leavePlaceMode() {
  state.infoMode = 'satellite';
  $('infoStar').hidden = false;
  $('infoDetails').textContent = 'Full details';
  $('infoCentre').textContent = 'Centre';
  $('infoCard').classList.remove('is-place');
}

function wireInfoCard() {
  $('infoClose').addEventListener('click', () => {
    if (state.infoMode === 'body') leaveBodyMode();
    else if (state.infoMode === 'place') leavePlaceMode();
    else clearSelection();
    hideInfoCard();
  });
  $('infoStar').addEventListener('click', () => {
    if (state.selectionNorad === null) return;
    toggleWatch(state.selectionNorad, state.selectionName);
    $('infoStar').setAttribute('aria-pressed', String(isWatched(state.selectionNorad)));
  });
  $('infoDetails').addEventListener('click', () => {
    if (state.infoMode === 'body') { leaveBodyMode(); hideInfoCard(); return; }
    if (state.infoMode === 'place') {
      setObserver('Here', state.placeLat, state.placeLon, 0);
      leavePlaceMode();
      hideInfoCard();
      return;
    }
    openDetail();
  });
  $('infoCentre').addEventListener('click', () => {
    if (state.infoMode === 'body') { leaveBodyMode(); hideInfoCard(); return; }
    if (state.infoMode === 'place') {
      leavePlaceMode();
      hideInfoCard();
      return;
    }
    // Centre means different things per view, and both are what you want.
    if (state.screen === 'globe' && state.view === 'globe') {
      state.follow = true;
      $('btnFollow').setAttribute('aria-pressed', 'true');
      toast('Camera locked to the selection');
    } else if (state.screen === 'globe' && worldMap && state.frame
      && state.selectionIndex >= 0) {
      centreMapOnSelection();
    } else {
      goto('globe');
    }
    haptic(10);
  });
}

/** Put the selected object in the middle of the flat map, keeping the zoom. */
function centreMapOnSelection() {
  const i = state.selectionIndex;
  const canvas = $('mapCanvas');
  const w = canvas.clientWidth, h = canvas.clientHeight;
  const lat = state.frame.lla[i * 3];
  const lon = state.frame.lla[i * 3 + 1];
  // Solve the projection for the pan that puts this lat/lon at the centre.
  const mw = Math.min(w, h * 2) * worldMap.zoom;
  const mh = mw / 2;
  worldMap.panX = w / 2 - ((lon + 180) / 360) * mw - (w - mw) / 2;
  worldMap.panY = h / 2 - ((90 - lat) / 180) * mh - (h - mh) / 2;
}

// ===========================================================================
//  Detail sheet
// ===========================================================================

async function openDetail(passHint) {
  if (state.selectionIndex < 0) return;
  const norad = state.selectionNorad;
  $('detailName').textContent = state.selectionName;
  $('detailEyebrow').textContent = `NORAD ${norad}`;
  $('detailBody').innerHTML = '<p class="note">Loading…</p>';
  openSheet('detailSheet');
  bridge.keepAwake(true);

  let info = null;
  try {
    info = await getJson(`/api/satellite/${norad}`);
  } catch (e) {
    info = null;
  }
  renderDetail(info, passHint);
  startDoppler();
}

function renderDetail(info, passHint) {
  const i = state.selectionIndex;
  const frame = state.frame;
  const body = $('detailBody');
  const upcoming = state.passes
    .filter((p) => p.norad_id === state.selectionNorad && p.los_ms > Date.now())
    .slice(0, 6);

  const live = [];
  if (frame && (frame.flags[i] & F_ABOVE)) {
    live.push(['Azimuth', `${frame.look[i * 3].toFixed(1)}° ${compassPoint(frame.look[i * 3])}`]);
    live.push(['Elevation', `${frame.look[i * 3 + 1].toFixed(2)}°`]);
    live.push(['Range', `${frame.look[i * 3 + 2].toFixed(0)} km`]);
  }
  if (frame && (frame.flags[i] & F_OK)) {
    live.push(['Sub-point', `${frame.lla[i * 3].toFixed(2)}°, ${frame.lla[i * 3 + 1].toFixed(2)}°`]);
    live.push(['Altitude', `${frame.lla[i * 3 + 2].toFixed(0)} km`]);
    live.push(['Illumination', (frame.flags[i] & F_SUNLIT) ? 'sunlit' : 'eclipsed']);
  }

  const parts = [];

  parts.push(`<div class="block"><h3>${(frame && (frame.flags[i] & F_ABOVE))
    ? 'Above your horizon now' : 'Below your horizon'}</h3>
    <dl class="kv">${live.map(([k, v]) =>
    `<dt>${k}</dt><dd>${escapeHtml(String(v))}</dd>`).join('')}</dl>
    <div id="dopplerBox" class="note">Doppler…</div></div>`);

  if (upcoming.length) {
    parts.push(`<div class="block"><h3>Next pass profile</h3>
      <div class="profile-wrap"><svg class="profile" id="passProfile"></svg></div>
      <p class="note">Elevation against time for the pass below. Two passes with
        the same peak can climb very differently.</p></div>`);
    parts.push('<div class="block"><h3>Next passes</h3>');
    for (const p of upcoming) {
      const v = visibility(p);
      parts.push(`<button class="row" data-pass="${p.aos_ms}" style="margin-bottom:6px">
        <svg class="row-arc" viewBox="0 0 46 30" data-arc="${p.aos_ms}"></svg>
        <span class="row-main">
          <span class="row-title">${fmtLocalWithSeconds(p.aos_ms)} → ${fmtLocal(p.los_ms)}</span>
          <span class="row-sub"><span class="${v.cls}">${v.label}</span> ·
            ${fmtMagnitude(p)} · ${fmtDuration(p.duration_s)}</span>
        </span>
        <span class="row-side"><span class="row-el">${p.max_el.toFixed(0)}°</span>
        <span class="row-when">${fmtCountdown(p.aos_ms - Date.now())}</span></span>
      </button>`);
    }
    parts.push('</div>');
  } else {
    parts.push(`<div class="block"><h3>Next passes</h3>
      <p class="note">No pass above ${state.passMinEl}° in the next
      ${state.passHours} hours from your position.</p></div>`);
  }

  if (info) {
    const age = tleAge(info.epoch_utc);
    parts.push(`<div class="block"><h3>Orbit</h3><dl class="kv">
      <dt>Class</dt><dd>${info.orbit_class}</dd>
      <dt>Period</dt><dd>${info.period_min} min</dd>
      <dt>Inclination</dt><dd>${info.inclination_deg.toFixed(2)}°</dd>
      <dt>Perigee</dt><dd>${info.perigee_km} km</dd>
      <dt>Apogee</dt><dd>${info.apogee_km} km</dd>
      <dt>Eccentricity</dt><dd>${info.eccentricity.toFixed(5)}</dd>
      ${info.launch_date ? `<dt>Launched</dt><dd>${escapeHtml(info.launch_date)}</dd>` : ''}
      ${info.country ? `<dt>Operator</dt><dd>${escapeHtml(info.country)}</dd>` : ''}
      ${info.rcs_m2 ? `<dt>Radar cross-section</dt><dd>${info.rcs_m2} m²</dd>` : ''}
    </dl></div>`);

    parts.push(`<div class="block"><h3>How much to trust this</h3>
      <dl class="kv">
        <dt>Element set age</dt><dd><span class="badge ${age.badge}">${age.badge}</span>
          ${age.text}</dd>
        <dt>Along-track error</dt>
        <dd>${info.accuracy.along_track_km_low}–${info.accuracy.along_track_km_high} km</dd>
      </dl>
      <p class="note">${escapeHtml(info.accuracy.note)}</p></div>`);

    if (info.decay && info.decay.verdict !== 'stable') {
      const d = info.decay;
      parts.push(`<div class="block"><h3>Decay</h3><dl class="kv">
        <dt>Verdict</dt><dd><span class="badge ${d.verdict}">${d.verdict}</span></dd>
        ${d.days_to_reentry !== null ? `<dt>Days to reentry</dt>
          <dd>≤ ${d.days_to_reentry}</dd>` : ''}
      </dl><p class="note">${escapeHtml(d.basis || 'no basis available')}</p></div>`);
    }

    parts.push(`<div class="block"><h3>Element set</h3>
      <pre class="num" style="font-size:10.5px;overflow-x:auto;margin:0;
        -webkit-user-select:text;user-select:text">${escapeHtml(info.tle_line1)}
${escapeHtml(info.tle_line2)}</pre></div>`);
  }

  parts.push(`<div class="row-actions">
    <button class="btn ${isWatched(state.selectionNorad) ? 'btn-filled' : 'btn-tonal'}"
      id="detailWatch">${isWatched(state.selectionNorad) ? '★ Watching' : '☆ Watch'}</button>
    <button class="btn btn-tonal" id="detailAlert">Alert me</button>
    <button class="btn btn-outline" id="detailShare">Share</button>
  </div>`);

  body.innerHTML = parts.join('');

  for (const svg of body.querySelectorAll('.row-arc')) {
    const p = upcoming.find((q) => String(q.aos_ms) === svg.dataset.arc);
    if (p) drawRowArc(svg, p);
  }
  for (const btn of body.querySelectorAll('[data-pass]')) {
    btn.addEventListener('click', () => {
      const p = upcoming.find((q) => String(q.aos_ms) === btn.dataset.pass);
      if (p) { requestArc(p); goto('sky'); closeSheet('detailSheet'); }
    });
  }
  // The arc is fetched asynchronously; draw whatever is already in hand and
  // let the worker's reply fill it in when it lands.
  if (upcoming.length) {
    state.profilePass = upcoming[0];
    if (state.passArc) renderPassProfile();
    else requestArc(upcoming[0]);
  } else {
    state.profilePass = null;
  }

  const watchBtn = $('detailWatch');
  if (watchBtn) {
    watchBtn.addEventListener('click', () => {
      toggleWatch(state.selectionNorad, state.selectionName);
      const on = isWatched(state.selectionNorad);
      watchBtn.textContent = on ? '★ Watching' : '☆ Watch';
      watchBtn.className = `btn ${on ? 'btn-filled' : 'btn-tonal'}`;
    });
  }
  const alertBtn = $('detailAlert');
  if (alertBtn) alertBtn.addEventListener('click', () => scheduleAlertsFor(upcoming));
  const shareBtn = $('detailShare');
  if (shareBtn) shareBtn.addEventListener('click', () => shareSelection(info, upcoming));
}

function renderPassProfile() {
  const svg = $('passProfile');
  if (!svg || !state.passArc || !state.profilePass) return;
  drawPassProfile(svg, state.passArc, state.profilePass);
}

function startDoppler() {
  clearInterval(dopplerTimer);
  const send = () => {
    if (state.selectionIndex < 0 || !state.observer) return;
    passWorker.postMessage({
      type: 'doppler', index: state.selectionIndex, norad: state.selectionNorad,
      lat: state.observer.lat_deg, lon: state.observer.lon_deg,
      altM: state.observer.alt_m || 0, timeMs: displayNow(),
    });
  };
  send();
  dopplerTimer = setInterval(send, 2000);
}

function renderDoppler(msg) {
  const box = $('dopplerBox');
  if (!box || msg.norad !== state.selectionNorad) return;
  const rate = msg.range_rate_kms;
  const rows = dopplerRows(msg.norad, msg.shift_ratio);
  const known = rows.length && rows[0].known;

  box.innerHTML = `
    <div class="doppler-head">Range rate
      <b class="num">${rate >= 0 ? '+' : ''}${rate.toFixed(3)} km/s</b>
      · ${rate > 0 ? 'receding' : 'approaching'}</div>
    <table class="doppler">
      <tr><th>${known ? 'Downlink' : 'Band'}</th><th>Nominal</th>
        <th>Tune now</th><th>Shift</th></tr>
      <!-- Five decimals is 10 Hz. Four would be 100 Hz, which is fine for the
           FM birds and useless for the SSB and CW transponders listed here. -->
      ${rows.map((r) => `<tr>
        <td>${escapeHtml(r.label)}${r.mode ? ` <span class="badge est">${r.mode}</span>` : ''}</td>
        <td class="num">${r.nominal.toFixed(4)}</td>
        <td class="num tune">${r.tune.toFixed(5)}</td>
        <td class="num">${r.offsetKhz >= 0 ? '+' : ''}${r.offsetKhz.toFixed(2)} kHz</td>
      </tr>`).join('')}
    </table>
    <p class="note">${known
    ? 'Nominal downlinks from a small built-in list — transponders get switched '
      + 'and satellites re-tasked, so treat these as a starting point for the dial.'
    : 'No published downlink held for this object; the two amateur bands are '
      + 'shown so the shift is still usable.'}</p>`;
}

function shareSelection(info, upcoming) {
  const lines = [`${state.selectionName} (NORAD ${state.selectionNorad})`];
  if (state.observer) {
    lines.push(`Observer ${state.observer.lat_deg.toFixed(4)}, ${state.observer.lon_deg.toFixed(4)}`);
  }
  for (const p of upcoming) {
    const v = visibility(p);
    lines.push(`${new Date(p.aos_ms).toISOString().replace('T', ' ').slice(0, 19)}Z  `
      + `max ${p.max_el.toFixed(0)}°  ${fmtDuration(p.duration_s)}  ${v.label}`);
  }
  if (info) lines.push('', info.tle_line1, info.tle_line2);
  bridge.shareText(lines.join('\n'));
}

// ===========================================================================
//  Alerts
// ===========================================================================

function scheduleAlertsFor(passes) {
  if (!passes.length) { toast('Nothing to alert on'); return; }
  const entries = passes.map((p) => ({
    norad_id: p.norad_id, name: p.name, aos_ms: p.aos_ms, max_el: p.max_el,
  }));
  bridge.scheduleAlerts(JSON.stringify(entries), state.alertLead);
  toast(`Alerts set ${state.alertLead} min before ${passes.length} pass${passes.length > 1 ? 'es' : ''}`);
  haptic(18);
}

/**
 * Hand the next few passes to the home-screen widget.
 *
 * Sent whenever the search completes, which is also whenever the observer, the
 * window or the catalogue changes -- so the widget cannot quietly disagree with
 * the app. Ten entries is enough for a couple of days and small enough to sit
 * in shared preferences without thinking about it.
 *
 * The *unfiltered* schedule is published deliberately: the display filters are
 * a choice made inside the app, and a widget that silently inherited "naked eye
 * only" would look like it had simply stopped working.
 */
function publishToWidget() {
  const now = Date.now();
  const upcoming = state.passes
    .filter((p) => p.los_ms > now)
    .sort((a, b) => a.aos_ms - b.aos_ms)
    .slice(0, 10)
    .map((p) => ({
      norad_id: p.norad_id, name: p.name, aos_ms: p.aos_ms, los_ms: p.los_ms,
      max_el: p.max_el, illuminated: p.illuminated, magnitude: p.magnitude,
    }));
  try { bridge.publishUpcoming(JSON.stringify(upcoming)); } catch (e) { /* stub */ }
}

function armAlertsIfEnabled() {
  if (!state.autoAlert) return;
  const soon = visiblePasses().filter((p) => p.aos_ms > Date.now()).slice(0, 12);
  if (soon.length) {
    bridge.scheduleAlerts(JSON.stringify(soon.map((p) => ({
      norad_id: p.norad_id, name: p.name, aos_ms: p.aos_ms, max_el: p.max_el,
    }))), state.alertLead);
  }
}

// ===========================================================================
//  Debris screen
// ===========================================================================

function renderDebris() {
  const tab = state.debrisTab;
  if (tab === 'population') renderDebrisPopulation();
  else if (tab === 'reentry') renderDebrisReentry();
  else renderDebrisConjunctions();
}

/**
 * Two populations that must never be added together.
 *
 * **Catalogued** is SATCAT: every object ever assigned a number, in orbit or
 * reentered, whether or not this phone holds elements for it. **Tracked** is
 * what this phone can actually propagate. A display of only the second would
 * announce that low Earth orbit is clean; a display of only the first would
 * claim a coverage the phone does not have. Both, with the gap named.
 */
async function renderDebrisPopulation() {
  const box = $('debrisBody');
  box.innerHTML = '<p class="note">Reading the census…</p>';
  let d;
  try {
    d = await getJson('/api/debris/summary');
  } catch (e) {
    box.innerHTML = '<p class="note">Census unavailable.</p>';
    return;
  }
  state.debris = d;
  // A catalogue written by an older build has no type breakdown, and a missing
  // field must degrade to a zero rather than throw and leave the screen blank.
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const c = Object.fromEntries(
    Object.entries(d.catalogued || {}).map(([k, v]) =>
      [k, typeof v === 'boolean' ? v : num(v)]));
  const raw = d.tracked || {};
  const t = {
    objects: num(raw.objects),
    payload: num(raw.payload),
    rocket: num(raw.rocket),
    debris: num(raw.debris),
    include_debris: !!raw.include_debris,
  };

  const parts = [];

  parts.push(`<div class="section-head" style="padding-left:0"><h2>What this phone tracks</h2></div>
    <div class="statgrid">
      <div class="stat"><b>${t.payload.toLocaleString()}</b><span>payloads</span></div>
      <div class="stat"><b>${t.rocket.toLocaleString()}</b><span>rocket bodies</span></div>
      <div class="stat"><b>${t.debris.toLocaleString()}</b><span>debris fragments</span></div>
      <div class="stat"><b>${t.objects.toLocaleString()}</b><span>objects total</span></div>
    </div>
    <div class="block">
      <div class="switch">
        <div class="switch-text"><b>Track debris clouds</b>
          <span>Fetches the four breakup-event groups CelesTrak publishes —
            Fengyun-1C, Iridium 33, Cosmos 2251 and Cosmos 1408. Roughly doubles
            the object count, and is the only way to see a cloud as a cloud.</span></div>
        <button class="toggle" id="tgDebrisGroups"
          aria-pressed="${!!t.include_debris}"></button>
      </div>
      ${t.include_debris ? `<p class="note">Enabled. Refresh the catalogue from
        the station panel to pull them in.</p>` : ''}
    </div>`);

  if (!c.available) {
    parts.push(`<div class="block">
      <h3>Catalogued population</h3>
      <p class="note">The full census comes from CelesTrak's SATCAT — a separate
        9 MB download that is not fetched automatically, because most of it
        describes objects no phone will ever propagate. Without it this screen
        can only report what this device holds elements for, and the numbers
        above are that, not the sky.</p>
      <div class="row-actions">
        <button class="btn btn-filled" id="btnCensus">Download census</button>
      </div></div>`);
  } else {
    const pct = (n) => (c.in_orbit ? `${((n / c.in_orbit) * 100).toFixed(0)}%` : '—');
    parts.push(`<div class="section-head" style="padding-left:0">
        <h2>What is actually up there</h2></div>
      <div class="statgrid">
        <div class="stat"><b>${c.debris.toLocaleString()}</b>
          <span>debris in orbit — ${pct(c.debris)}</span></div>
        <div class="stat"><b>${c.rocket.toLocaleString()}</b>
          <span>spent rocket bodies</span></div>
        <div class="stat"><b>${c.payload.toLocaleString()}</b><span>payloads</span></div>
        <div class="stat"><b>${c.decayed.toLocaleString()}</b><span>already reentered</span></div>
      </div>
      <p class="note">${escapeHtml(d.note)}
        ${c.in_orbit ? `This phone holds elements for
        <b>${((t.objects / c.in_orbit) * 100).toFixed(1)}%</b> of what is in orbit.` : ''}</p>`);

    const maxShell = Math.max(1, ...d.shells.map((s) => s.payload + s.rocket + s.debris));
    const shells = d.shells.filter((s) => s.payload + s.rocket + s.debris > 0).map((s) => {
      const total = s.payload + s.rocket + s.debris;
      const pc = (n) => `${(n / maxShell) * 100}%`;
      return `<span class="alt">${s.alt_low_km}–${s.alt_high_km}</span>
        <span class="bar"><i class="pay" style="width:${pc(s.payload)}"></i><i class="rb"
          style="width:${pc(s.rocket)}"></i><i class="deb" style="width:${pc(s.debris)}"></i></span>
        <span class="n">${total}</span>`;
    }).join('');
    parts.push(`<div class="block"><h3>Altitude shells (km)</h3>
      <div class="shells">${shells}</div>
      <div class="legend">
        <span><i style="background:var(--cyan)"></i>payload</span>
        <span><i style="background:var(--amber)"></i>rocket body</span>
        <span><i style="background:var(--red)"></i>debris</span>
      </div>
      <p class="note">The two spikes near 800 and 1,000 km are Fengyun-1C and
        Iridium&nbsp;33 / Cosmos&nbsp;2251. Nothing at those altitudes decays on
        a human timescale.</p></div>`);
  }

  parts.push(`<div class="block"><h3>Breakup events</h3>
    ${d.events.map((e) => `<div class="row" style="margin-bottom:6px">
      <span class="dot" style="background:var(--red);margin-left:19px"></span>
      <span class="row-main">
        <span class="row-title">${escapeHtml(e.name)}</span>
        <span class="row-sub">${e.year} · ${e.catalogued_fragments.toLocaleString()}
          fragments catalogued</span>
      </span>
      <span class="row-side">
        <span class="row-el">${e.tracked_fragments}</span>
        <span class="row-when">${e.group_fetched ? 'tracked' : 'not fetched'}</span>
      </span>
    </div>`).join('')}
    <p class="note">Catalogued counts are historical. The tracked count is what
      this phone holds current elements for — zero means the group is not being
      fetched, which is a coverage gap and not an event that never happened.</p>
  </div>`);

  box.innerHTML = parts.join('');

  const census = $('btnCensus');
  if (census) {
    census.addEventListener('click', () => {
      bridge.downloadCensus();
      toast('Downloading SATCAT — a few megabytes');
      setTimeout(() => renderDebrisPopulation(), 6000);
    });
  }
  const tg = $('tgDebrisGroups');
  if (tg) {
    tg.addEventListener('click', () => {
      const next = tg.getAttribute('aria-pressed') !== 'true';
      tg.setAttribute('aria-pressed', String(next));
      bridge.setIncludeDebris(next);
      haptic(12);
      toast(next
        ? 'Debris groups enabled — refresh the catalogue to fetch them'
        : 'Debris groups disabled — they clear on the next refresh');
    });
  }
}

/**
 * The reentry watch.
 *
 * Ranked by measured decay rate where two element sets exist and by perigee
 * where they do not, because an object with no baseline would otherwise sink
 * below everything that happens to have two TLEs — and a fresh install has no
 * baselines at all.
 */
async function renderDebrisReentry() {
  const box = $('debrisBody');
  box.innerHTML = '<p class="note">Screening the catalogue…</p>';
  let r;
  try {
    r = await getJson('/api/debris/reentry?limit=40');
  } catch (e) {
    box.innerHTML = '<p class="note">Unavailable.</p>';
    return;
  }
  if (!r.objects.length) {
    box.innerHTML = `<div class="empty"><p class="note">Nothing this phone
      tracks is low enough to be worth watching. Turn on debris groups, or fetch
      the full catalogue, and there will be plenty.</p></div>`;
    return;
  }
  box.innerHTML = r.objects.map((o) => {
    const d = o.decay;
    return `<div class="row" style="margin-bottom:8px">
      <span class="dot" style="background:${d.verdict === 'imminent'
    ? 'var(--red)' : 'var(--amber)'};margin-left:19px"></span>
      <button class="row-main" data-sat="${o.norad_id}" style="text-align:left;min-width:0">
        <span class="row-title">${escapeHtml(o.name)}</span>
        <span class="row-sub">${TYPE_LABEL[o.object_type] || o.object_type} ·
          perigee ${d.perigee_km} km · ${escapeHtml((d.basis || '').slice(0, 60))}</span>
      </button>
      <span class="row-side">
        <span class="badge ${d.verdict}">${d.verdict}</span>
        <span class="row-when">${d.days_to_reentry !== null
    ? `≤ ${d.days_to_reentry} d` : '—'}</span>
      </span>
    </div>`;
  }).join('')
    + `<p class="note fineprint">Mean motion rises as an orbit decays, so a
      measured dn/dt gives da/dt with no atmosphere model at all. Drag then
      accelerates as the orbit drops, so extrapolating the current rate linearly
      runs systematically long: these are <b>upper bounds</b>, not predictions.
      Eccentric orbits are refused outright — drag acts at perigee and
      circularises an ellipse, so projecting perigee downwards is the wrong
      model for them.</p>`;

  for (const btn of box.querySelectorAll('[data-sat]')) {
    btn.addEventListener('click', () => selectByNorad(Number(btn.dataset.sat), { open: true }));
  }
}

/**
 * Close-approach screening for one object.
 *
 * Explicitly *not* conjunction assessment, and the note saying so is rendered
 * with the results rather than tucked into an about box.
 */
function renderDebrisConjunctions() {
  const box = $('debrisBody');
  const name = state.selectionName || null;

  if (!name) {
    box.innerHTML = `<div class="empty"><p class="note">Pick an object first —
      search for one, or tap it on the sky or the globe — then come back here to
      screen the tracked population against it.</p></div>`;
    return;
  }

  const head = `<div class="block">
      <h3>Target</h3>
      <div class="row-title">${escapeHtml(name)}</div>
      <div class="row-sub">NORAD ${state.selectionNorad}</div>
      <div class="field"><label>Miss distance threshold</label>
        <select id="conjThreshold">
          ${[5, 10, 25, 50].map((k) => `<option value="${k}"
            ${k === (state.conjThreshold || 10) ? 'selected' : ''}>${k} km</option>`).join('')}
        </select></div>
      <div class="row-actions">
        <button class="btn btn-filled" id="btnScreen"
          ${state.screening ? 'disabled' : ''}>
          ${state.screening ? 'Screening…' : 'Screen the catalogue'}</button>
      </div>
      <div class="progress" id="conjProgress" ${state.screening ? '' : 'hidden'}>
        <div class="progress-bar" id="conjProgressBar"></div></div>
    </div>`;

  let body = '';
  if (state.conjunctions) {
    const rep = state.conjunctionReport;
    body += `<div class="statgrid">
        <div class="stat"><b>${rep.shell_overlapping.toLocaleString()}</b>
          <span>share its shell</span></div>
        <div class="stat"><b>${rep.candidates_propagated.toLocaleString()}</b>
          <span>propagated</span></div>
        <div class="stat"><b>${rep.approaches}</b><span>approaches</span></div>
        <div class="stat"><b>${(rep.elapsed_ms / 1000).toFixed(1)} s</b>
          <span>to screen</span></div>
      </div>`;
    if (!state.conjunctions.length) {
      body += `<p class="note">Nothing came within ${rep.threshold_km} km in the
        next ${rep.hours} hours, out of ${rep.candidates_propagated} objects
        propagated.</p>`;
    } else {
      body += state.conjunctions.map((a) => `<div class="row" style="margin-bottom:8px">
        <span class="dot" style="background:${a.miss_km < 5
    ? 'var(--red)' : 'var(--amber)'};margin-left:19px"></span>
        <button class="row-main" data-sat="${a.norad_id}" style="text-align:left;min-width:0">
          <span class="row-title">${escapeHtml(a.name)}${a.co_orbital
    ? ' <span class="badge est">co-orbital</span>' : ''}</span>
          <span class="row-sub">${TYPE_LABEL[a.object_type] || a.object_type} ·
            ${a.relative_speed_kms} km/s closing · ${a.altitude_km} km up</span>
        </button>
        <span class="row-side">
          <span class="row-el">${a.miss_km.toFixed(1)}</span>
          <span class="row-when">km · ${fmtLocal(a.tca_ms)}</span>
        </span>
      </div>`).join('');
    }
    body += `<div class="warnbox">${escapeHtml(state.conjunctionNote || '')}</div>`;
    if (rep.co_orbital) {
      body += `<p class="note">${rep.co_orbital} of these are marked
        <b>co-orbital</b>: they stay inside the gate for the whole window, which
        means they are flying in formation rather than approaching. Docked
        modules and recently released rideshare payloads look exactly like
        this.</p>`;
    }
  } else if (!state.screening) {
    body = `<p class="note">Screens every tracked object whose orbital shell
      overlaps this one, over the next 24 hours. A shell-overlap filter runs
      first from stored elements with no propagation at all, which is what makes
      this affordable on a phone.</p>`;
  }

  box.innerHTML = head + body;

  const btn = $('btnScreen');
  if (btn) btn.addEventListener('click', startScreening);
  const sel = $('conjThreshold');
  if (sel) sel.addEventListener('change', (e) => { state.conjThreshold = Number(e.target.value); });
  for (const b of box.querySelectorAll('[data-sat]')) {
    b.addEventListener('click', () => selectByNorad(Number(b.dataset.sat), { open: true }));
  }
}

function startScreening() {
  if (state.selectionIndex < 0) return;
  state.screening = true;
  state.conjunctions = null;
  renderDebrisConjunctions();
  passWorker.postMessage({
    type: 'screen',
    index: state.selectionIndex,
    thresholdKm: state.conjThreshold || 10,
    hours: 24,
    // A phone is not a workstation: the cap keeps a crowded LEO shell from
    // turning a screening into a minute of blocked worker.
    maxCandidates: 900,
    stepS: 60,
    limit: 40,
  });
}

// ===========================================================================
//  Search
// ===========================================================================

/**
 * Search from anywhere, not just from the catalogue tab.
 *
 * The catalogue screen has always had a search box, but it is the fourth tab,
 * and "which tab is search on" is a question the user should never have to
 * answer. This is the same index, reachable from the top bar on every screen,
 * and its results act directly: tap to select and jump to the sky, star to add
 * to the watchlist.
 */
function openSearch() {
  openSheet('searchSheet');
  renderSearchResults('');
  const input = $('globalSearch');
  input.value = '';
  // Delayed: focusing while the sheet is still travelling makes Android hoist
  // the keyboard and the sheet at the same time, and the layout lands wrong.
  setTimeout(() => input.focus(), 320);
}

function searchIndex(query, limit = 60) {
  const b = state.meta;
  if (!b) return [];
  const q = query.trim().toLowerCase();
  const frame = state.frame;
  const hits = [];

  for (let i = 0; i < b.count; i++) {
    if (q && state.searchKeys[i].indexOf(q) < 0) continue;
    hits.push(i);
    if (!q && hits.length > 400) break;
  }

  // Rank: exact NORAD match, then watchlisted, then what is above the horizon
  // right now, then by how early the name matches. Someone typing "ISS" wants
  // the station, not ISS-DEB-something.
  const qNum = Number(q);
  hits.sort((a, c) => {
    if (Number.isFinite(qNum) && q) {
      if (b.ids[a] === qNum) return -1;
      if (b.ids[c] === qNum) return 1;
    }
    const wa = state.watch.has(b.ids[a]) ? 0 : 1;
    const wc = state.watch.has(b.ids[c]) ? 0 : 1;
    if (wa !== wc) return wa - wc;
    const ua = frame && (frame.flags[a] & F_ABOVE) ? 0 : 1;
    const uc = frame && (frame.flags[c] & F_ABOVE) ? 0 : 1;
    if (ua !== uc) return ua - uc;
    if (q) {
      const pa = b.names[a].toLowerCase().indexOf(q);
      const pc = b.names[c].toLowerCase().indexOf(q);
      if (pa !== pc) return (pa < 0 ? 99 : pa) - (pc < 0 ? 99 : pc);
    }
    return b.names[a].localeCompare(b.names[c]);
  });
  return hits.slice(0, limit);
}

function renderSearchResults(query, mode) {
  const box = $('searchResults');
  const b = state.meta;
  if (!b) { box.innerHTML = '<p class="result-empty">No catalogue yet.</p>'; return; }

  let hits;
  if (mode === 'watch') {
    hits = [...state.watch].map((id) => b.ids.indexOf(id)).filter((i) => i >= 0);
    $('searchCount').textContent = `Watchlist — ${hits.length}`;
  } else if (mode === 'up') {
    const frame = state.frame;
    hits = [];
    if (frame) {
      for (let i = 0; i < frame.flags.length; i++) {
        if (frame.flags[i] & F_ABOVE) hits.push(i);
      }
      hits.sort((a, c) => frame.look[c * 3 + 1] - frame.look[a * 3 + 1]);
      hits = hits.slice(0, 60);
    }
    $('searchCount').textContent = `Above the horizon — ${hits.length}`;
  } else {
    hits = searchIndex(query);
    $('searchCount').textContent = query
      ? `${hits.length}${hits.length === 60 ? '+' : ''} matches` : 'Search';
  }

  if (!hits.length) {
    box.innerHTML = `<p class="result-empty">${mode === 'watch'
      ? 'Nothing starred yet. Tap the star on any object to follow it.'
      : 'No object matches that.'}</p>`;
    return;
  }

  const frame = state.frame;
  box.innerHTML = hits.map((i) => {
    const norad = b.ids[i];
    const above = frame && (frame.flags[i] & F_ABOVE);
    const el = above ? `${frame.look[i * 3 + 1].toFixed(0)}°` : '—';
    const colour = ['var(--amber)', 'var(--cyan)', 'var(--violet)',
      'var(--pink)', 'var(--faint)'][b.regime[i]];
    return `<div class="row row-with-star" style="margin-bottom:8px">
      <span class="dot" style="background:${colour};margin-left:19px"></span>
      <button class="row-main" data-goto-sat="${i}" style="text-align:left;min-width:0">
        <span class="row-title">${escapeHtml(b.names[i])}</span>
        <span class="row-sub">${norad} · ${escapeHtml(b.categories[b.cats[i]])} ·
          ${b.regimes[b.regime[i]]}${above ? ' · up now' : ''}</span>
      </button>
      <span class="row-side"><span class="row-el"
        style="color:${above ? 'var(--text)' : 'var(--faint)'}">${el}</span></span>
      ${starMarkup(norad)}
    </div>`;
  }).join('');

  for (const btn of box.querySelectorAll('[data-goto-sat]')) {
    btn.addEventListener('click', () => {
      const i = Number(btn.dataset.gotoSat);
      closeSheet('searchSheet');
      goto('sky');
      select(i, { open: true });
    });
  }
  wireStars(box);
}

// ===========================================================================
//  Station sheet
// ===========================================================================

function openStation() {
  renderStationSheet();
  openSheet('stationSheet');
}

/**
 * Saved observing sites.
 *
 * A tracker gets used from more than one place -- home, and the field an hour
 * away with an actual horizon -- and re-typing coordinates in the dark is how
 * you end up computing a night's passes for the wrong county. Sites are stored
 * with the rest of the UI state, so they persist without any new plumbing.
 */
function renderSites() {
  const box = $('sitesBox');
  if (!box) return;
  const sites = state.sites || [];
  const current = state.observer || {};
  box.innerHTML = (sites.length
    ? sites.map((site, i) => {
      const here = Math.abs(site.lat - current.lat_deg) < 1e-4
        && Math.abs(site.lon - current.lon_deg) < 1e-4;
      return `<div class="row ${here ? 'is-sel' : ''}" style="margin-bottom:6px">
        <span class="dot" style="background:${here ? 'var(--amber)' : 'var(--faint)'};
          margin-left:19px"></span>
        <button class="row-main" data-site="${i}" style="text-align:left;min-width:0">
          <span class="row-title">${escapeHtml(site.name)}</span>
          <span class="row-sub">${site.lat.toFixed(4)}, ${site.lon.toFixed(4)}
            ${site.alt ? `· ${Math.round(site.alt)} m` : ''}</span>
        </button>
        <button class="icon-btn" data-site-del="${i}" aria-label="Remove">
          <svg viewBox="0 0 24 24" class="ico"><path d="M6 6l12 12M18 6L6 18"/></svg>
        </button>
      </div>`;
    }).join('')
    : '<p class="note">No sites saved yet.</p>')
    + `<div class="row-actions">
      <button class="btn btn-outline" id="btnSaveSite">Save this position</button>
    </div>`;

  for (const btn of box.querySelectorAll('[data-site]')) {
    btn.addEventListener('click', () => {
      const site = state.sites[Number(btn.dataset.site)];
      setObserver(site.name, site.lat, site.lon, site.alt || 0);
      renderSites();
    });
  }
  for (const btn of box.querySelectorAll('[data-site-del]')) {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      state.sites.splice(Number(btn.dataset.siteDel), 1);
      saveUiState();
      renderSites();
      haptic(10);
    });
  }
  const save = $('btnSaveSite');
  if (save) {
    save.addEventListener('click', () => {
      const o = state.observer;
      if (!o) return;
      if (o.is_default) {
        toast('Set a real position first');
        return;
      }
      const name = `Site ${state.sites.length + 1}`;
      state.sites.push({ name, lat: o.lat_deg, lon: o.lon_deg, alt: o.alt_m || 0 });
      saveUiState();
      renderSites();
      toast(`Saved as ${name} — rename it by saving over it later`);
      haptic(14);
    });
  }
}

async function renderStationSheet() {
  const body = $('stationBody');
  const o = state.observer || {};
  const s = state.stats || {};
  let alerts = { scheduled: 0, exact_allowed: true, notifications_allowed: true };
  try { alerts = JSON.parse(bridge.alertStatus()); } catch (e) { /* stub */ }

  const nextFetch = s.fetch_allowed_in_ms > 0
    ? `in ${Math.ceil(s.fetch_allowed_in_ms / 60000)} min` : 'now';

  body.innerHTML = `
    <div class="block">
      <h3>Observer</h3>
      <div class="field-row">
        <div class="field"><label>Latitude</label>
          <input id="obsLat" type="text" inputmode="decimal" value="${(o.lat_deg ?? 0).toFixed(5)}"></div>
        <div class="field"><label>Longitude</label>
          <input id="obsLon" type="text" inputmode="decimal" value="${(o.lon_deg ?? 0).toFixed(5)}"></div>
      </div>
      <div class="field"><label>Altitude (m)</label>
        <input id="obsAlt" type="text" inputmode="decimal" value="${Math.round(o.alt_m || 0)}"></div>
      <div class="row-actions">
        <button class="btn btn-tonal" id="btnGps">Use GPS</button>
        <button class="btn btn-filled" id="btnSaveObs">Save</button>
      </div>
      <div id="sitesBox" style="margin-top:14px"></div>
      <p class="note">${o.is_default
    ? 'Currently the default position (Greenwich). Every pass below was computed for it.'
    : `Saved as “${escapeHtml(o.name || 'Observer')}”.`}
        A kilometre of observer error moves a low-orbit pass by a few hundredths
        of a degree, so a coarse fix is entirely adequate.</p>
    </div>

    <div class="block">
      <h3>Catalogue</h3>
      <div class="statgrid">
        <div class="stat"><b>${(s.objects || 0).toLocaleString()}</b><span>objects held</span></div>
        <div class="stat"><b>${s.stale_over_14d || 0}</b><span>over 14 days old</span></div>
      </div>
      <div class="switch">
        <div class="switch-text"><b>Full catalogue</b>
          <span>Adds Starlink, OneWeb, GEO and the active catch-all —
            about six times the objects and six times the download.</span></div>
        <button class="toggle" id="tgProfile"
          aria-pressed="${s.profile === 'full'}"></button>
      </div>
      <div class="row-actions">
        <button class="btn btn-outline" id="btnRefresh">
          ${s.refreshing ? 'Fetching…' : 'Refresh elements'}</button>
      </div>
      <p class="note">${escapeHtml(s.progress || '')}</p>
      <p class="note">Next fetch allowed <b>${nextFetch}</b>.
        ${escapeHtml(s.upstream_note || '')}</p>
    </div>

    <div class="block">
      <h3>Pass search</h3>
      <div class="field"><label>Window</label>
        <select id="selHours">
          ${[6, 12, 24, 48].map((h) =>
    `<option value="${h}" ${h === state.passHours ? 'selected' : ''}>${h} hours</option>`).join('')}
        </select></div>
      <div class="field"><label>Minimum elevation</label>
        <select id="selMinEl">
          ${[0, 5, 10, 20, 40].map((e) =>
    `<option value="${e}" ${e === state.passMinEl ? 'selected' : ''}>${e}°</option>`).join('')}
        </select></div>
      ${state.passReport ? `<p class="note">Last search: ${state.passReport.checked}
        objects in ${(state.passReport.elapsed_ms / 1000).toFixed(1)} s,
        ${state.passes.length} passes.</p>` : ''}
    </div>

    <div class="block">
      <h3>Alerts</h3>
      <div class="switch">
        <div class="switch-text"><b>Alert on upcoming passes</b>
          <span>Re-armed every time the schedule is recomputed.</span></div>
        <button class="toggle" id="tgAutoAlert" aria-pressed="${!!state.autoAlert}"></button>
      </div>
      <div class="field"><label>Lead time</label>
        <select id="selLead">
          ${[2, 5, 10, 15, 30].map((m) =>
    `<option value="${m}" ${m === state.alertLead ? 'selected' : ''}>${m} minutes</option>`).join('')}
        </select></div>
      <p class="note">${alerts.scheduled} alert${alerts.scheduled === 1 ? '' : 's'} armed.
        ${alerts.exact_allowed ? '' :
    '<b>Exact alarms are not permitted</b>, so a warning may arrive several minutes late. '}
        ${alerts.notifications_allowed ? '' : 'Notifications are switched off for this app. '}</p>
      ${(!alerts.exact_allowed || !alerts.notifications_allowed)
    ? '<div class="row-actions"><button class="btn btn-outline" id="btnPerm">Open settings</button></div>' : ''}
    </div>

    <div class="block">
      <h3>Display</h3>
      <div class="switch">
        <div class="switch-text"><b>Dark-adapted</b>
          <span>Deep red monochrome, so the screen does not destroy your night vision.</span></div>
        <button class="toggle" id="tgRed" aria-pressed="${state.redMode}"></button>
      </div>
      <div class="switch">
        <div class="switch-text"><b>Auto-rotate globe</b><span></span></div>
        <button class="toggle" id="tgRotate" aria-pressed="${state.autoRotate}"></button>
      </div>
    </div>

    <div class="block">
      <h3>Debris</h3>
      <p class="note">The population census, altitude shells, breakup events,
        reentry watch and close-approach screening now have their own screen.</p>
      <div class="row-actions">
        <button class="btn btn-outline" id="btnGoDebris">Open debris</button>
      </div>
    </div>

    <div class="block">
      <h3>About</h3>
      <p class="note">APOGEE tracks the public catalogue on the device. Elements
        come from CelesTrak; propagation is SGP4 in a worker; pass prediction is
        a coarse-to-fine search refined by bisection and golden section. Nothing
        is sent anywhere: the only network traffic this app makes is fetching
        element sets.</p>
      <p class="note" id="aboutVersion"></p>
    </div>`;

  wireStationSheet();
  renderSites();
}

function wireStationSheet() {
  $('btnGps').addEventListener('click', () => bridge.requestLocation());
  $('btnSaveObs').addEventListener('click', () => {
    const lat = parseFloat($('obsLat').value);
    const lon = parseFloat($('obsLon').value);
    const alt = parseFloat($('obsAlt').value) || 0;
    if (!Number.isFinite(lat) || !Number.isFinite(lon)
      || Math.abs(lat) > 90 || Math.abs(lon) > 360) {
      toast('That is not a position on Earth');
      return;
    }
    setObserver(state.observer.name || 'Observer', lat, lon, alt);
  });

  $('btnRefresh').addEventListener('click', () => {
    bridge.refreshCatalogue(true);
    toast('Refresh requested');
    setTimeout(pollStats, 600);
  });

  toggle('tgProfile', (on) => {
    bridge.setProfile(on ? 'full' : 'core');
    toast(on ? 'Full catalogue selected — refresh to fetch it'
      : 'Core catalogue selected');
    pollStats();
  });
  toggle('tgRed', (on) => { state.redMode = on; applyRedMode(); saveUiState(); });
  toggle('tgRotate', (on) => {
    state.autoRotate = on;
    if (globe) globe.autoRotate = on;
    $('btnRotate').setAttribute('aria-pressed', String(on));
    saveUiState();
  });
  toggle('tgAutoAlert', (on) => {
    state.autoAlert = on;
    if (on) armAlertsIfEnabled(); else bridge.cancelAlerts();
    saveUiState();
  });

  $('selHours').addEventListener('change', (e) => {
    state.passHours = Number(e.target.value);
    saveUiState();
    requestPasses();
  });
  $('selMinEl').addEventListener('change', (e) => {
    state.passMinEl = Number(e.target.value);
    saveUiState();
    requestPasses();
  });
  $('selLead').addEventListener('change', (e) => {
    state.alertLead = Number(e.target.value);
    saveUiState();
    armAlertsIfEnabled();
  });
  const perm = $('btnPerm');
  if (perm) perm.addEventListener('click', () => bridge.openExactAlarmSettings());
  const goDebris = $('btnGoDebris');
  if (goDebris) {
    goDebris.addEventListener('click', () => {
      closeSheet('stationSheet');
      goto('debris');
    });
  }

  try {
    const info = JSON.parse(bridge.appInfo());
    $('aboutVersion').textContent =
      `Version ${info.version} · Android SDK ${info.sdk} · ${info.model}`;
  } catch (e) { /* stub bridge */ }
}

function toggle(id, onChange) {
  const el = $(id);
  if (!el) return;
  el.addEventListener('click', () => {
    const next = el.getAttribute('aria-pressed') !== 'true';
    el.setAttribute('aria-pressed', String(next));
    haptic(10);
    onChange(next);
  });
}

/**
 * The sky view as a shareable image.
 *
 * Composed rather than screenshotted: the dome is copied onto a taller canvas
 * with a caption stating the observer, the time and what is on it. A picture of
 * a sky chart with no position and no timestamp is a picture of nothing --
 * every fact on the dome is true only for one place and one instant, and the
 * caption is what keeps that true once the image leaves the app.
 */
function shareSkyImage() {
  const src = $('skyCanvas');
  if (!src || !src.width) { toast('Nothing to share yet'); return; }

  const pad = 16;
  const captionH = 86;
  const out = document.createElement('canvas');
  out.width = src.width;
  out.height = src.height + Math.round(captionH * (src.width / src.clientWidth));
  const scale = src.width / Math.max(1, src.clientWidth);
  const ctx = out.getContext('2d');

  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, out.width, out.height);
  ctx.drawImage(src, 0, 0);

  const y0 = src.height;
  ctx.save();
  ctx.scale(scale, scale);
  const w = out.width / scale;
  const top = y0 / scale;

  ctx.fillStyle = '#FFA23A';
  ctx.font = '700 13px system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText('APOGEE', pad, top + 20);

  const o = state.observer || {};
  const frame = state.frame;
  const above = frame ? [...frame.flags].filter((f) => f & F_ABOVE).length : 0;
  ctx.fillStyle = '#E6EDF3';
  ctx.font = '600 12px system-ui, sans-serif';
  ctx.fillText(`${new Date(displayNow()).toISOString().slice(0, 16).replace('T', ' ')} UTC`,
    pad, top + 40);
  ctx.fillStyle = '#8C97A3';
  ctx.font = '11px system-ui, sans-serif';
  ctx.fillText(`${(o.lat_deg ?? 0).toFixed(3)}°, ${(o.lon_deg ?? 0).toFixed(3)}°`
    + ` · ${above} above the horizon`, pad, top + 58);
  if (state.selectionName) {
    ctx.fillStyle = '#FFF3D6';
    ctx.fillText(`tracking ${state.selectionName}`, pad, top + 74);
  }
  ctx.restore();

  const caption = `Sky over ${(o.lat_deg ?? 0).toFixed(3)}, ${(o.lon_deg ?? 0).toFixed(3)}`
    + ` at ${new Date(displayNow()).toISOString().slice(0, 19).replace('T', ' ')} UTC`
    + (state.selectionName ? ` — tracking ${state.selectionName}` : '');

  try {
    bridge.shareImage('apogee-sky.png', out.toDataURL('image/png'), caption);
    haptic(12);
  } catch (e) {
    toast('Could not render the image');
  }
}

// ===========================================================================
//  Export
// ===========================================================================

function exportCsv() {
  const rows = [['norad_id', 'name', 'aos_utc', 'tca_utc', 'los_utc',
    'duration_s', 'max_elevation_deg', 'aos_az', 'los_az', 'illuminated',
    'magnitude', 'magnitude_is_estimate'].join(',')];
  for (const p of visiblePasses()) {
    rows.push([p.norad_id, `"${p.name.replace(/"/g, '""')}"`,
      new Date(p.aos_ms).toISOString(), new Date(p.tca_ms).toISOString(),
      new Date(p.los_ms).toISOString(), p.duration_s, p.max_el,
      p.aos_az, p.los_az, p.illuminated, p.magnitude ?? '',
      p.magnitude_est].join(','));
  }
  bridge.shareFile('apogee-passes.csv', 'text/csv', rows.join('\n'));
}

function exportIcs() {
  const stamp = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z';
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//APOGEE//Android//EN'];
  for (const p of visiblePasses()) {
    const v = visibility(p);
    lines.push('BEGIN:VEVENT',
      `UID:${p.norad_id}-${p.aos_ms}@apogee`,
      `DTSTAMP:${stamp(Date.now())}`,
      `DTSTART:${stamp(p.aos_ms)}`,
      `DTEND:${stamp(p.los_ms)}`,
      `SUMMARY:${p.name} — ${p.max_el.toFixed(0)}° ${v.label}`,
      `DESCRIPTION:Rises ${compassPoint(p.aos_az)}\\, sets ${compassPoint(p.los_az)}. `
      + `Magnitude ${fmtMagnitude(p)}. Geometric horizon\\, no refraction.`,
      'END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  bridge.shareFile('apogee-passes.ics', 'text/calendar', lines.join('\r\n'));
}

// ===========================================================================
//  Chrome wiring
// ===========================================================================

/**
 * Show the observer prompt while the default position is still in force.
 *
 * Not a modal and not a one-shot: it stays until the observer is set, because
 * until then every number in the app is about somewhere else, and it costs a
 * card at the top of one screen to say so.
 */
/**
 * The acquiring state, on whichever button asked.
 *
 * Both entry points -- the first-run card and the station panel -- share it, so
 * the feedback lands wherever the user actually tapped.
 */
function setGpsSeeking(on, message) {
  for (const id of ['promptGps', 'btnGps']) {
    const btn = $(id);
    if (!btn) continue;
    btn.disabled = on;
    btn.classList.toggle('is-busy', on);
    if (on) {
      if (!btn.dataset.label) btn.dataset.label = btn.textContent;
      btn.textContent = 'Locating…';
    } else if (btn.dataset.label) {
      btn.textContent = btn.dataset.label;
    }
  }
  const line = $('gpsStatus');
  if (line) {
    line.hidden = !on && !message;
    if (message) line.textContent = message;
  }
  if (on && message) toast(message, 4000);
}

function refreshObserverPrompt() {
  const el = $('observerPrompt');
  if (!el) return;
  el.hidden = !(state.observer && state.observer.is_default) || state.promptDismissed;
}

function wireChrome() {
  $('promptGps').addEventListener('click', () => bridge.requestLocation());
  $('promptManual').addEventListener('click', () => {
    openStation();
    setTimeout(() => {
      const input = $('obsLat');
      if (input) input.focus();
    }, 400);
  });

  for (const btn of document.querySelectorAll('[data-goto]')) {
    btn.addEventListener('click', () => goto(btn.dataset.goto));
  }
  $('btnStation').addEventListener('click', openStation);
  $('stationClose').addEventListener('click', () => closeSheet('stationSheet'));
  $('btnSearch').addEventListener('click', openSearch);
  $('searchClose').addEventListener('click', () => closeSheet('searchSheet'));
  makeDismissable('searchSheet', 'searchGrip');
  makeDismissable('stationSheet', 'stationGrip');

  let globalSearchTimer = 0;
  $('globalSearch').addEventListener('input', (e) => {
    clearTimeout(globalSearchTimer);
    const v = e.target.value;
    for (const c of document.querySelectorAll('[data-quick]')) c.classList.remove('is-on');
    globalSearchTimer = setTimeout(() => renderSearchResults(v), 110);
  });
  for (const chip of document.querySelectorAll('[data-quick]')) {
    chip.addEventListener('click', () => {
      const q = chip.dataset.quick;
      for (const c of document.querySelectorAll('[data-quick]')) {
        c.classList.toggle('is-on', c === chip);
      }
      haptic(6);
      if (q === 'watch' || q === 'up') {
        $('globalSearch').value = '';
        renderSearchResults('', q);
      } else {
        $('globalSearch').value = q;
        renderSearchResults(q);
      }
    });
  }
  $('detailClose').addEventListener('click', () => {
    closeSheet('detailSheet');
    clearInterval(dopplerTimer);
    bridge.keepAwake(false);
  });
  $('scrim').addEventListener('click', () => closeTopSheet());
  makeDismissable('detailSheet', 'detailGrip');

  for (const btn of document.querySelectorAll('[data-skyfilter]')) {
    btn.addEventListener('click', () => {
      for (const other of document.querySelectorAll('[data-skyfilter]')) {
        other.classList.toggle('is-on', other === btn);
      }
      state.skyFilter = btn.dataset.skyfilter;
      haptic(6);
      saveUiState();
    });
  }

  $('chipObservable').addEventListener('click', () => {
    state.observableOnly = !state.observableOnly;
    invalidatePassView();
    $('chipObservable').setAttribute('aria-pressed', String(state.observableOnly));
    renderPasses(); renderHero(); saveUiState();
  });
  $('chipBright').addEventListener('click', () => {
    state.brightOnly = !state.brightOnly;
    invalidatePassView();
    $('chipBright').setAttribute('aria-pressed', String(state.brightOnly));
    renderPasses(); renderHero(); saveUiState();
  });
  $('chipWatch').addEventListener('click', () => {
    if (!state.watch.size) {
      toast('Nothing starred yet — tap the star on any object');
      return;
    }
    state.watchOnly = !state.watchOnly;
    invalidatePassView();
    $('chipWatch').setAttribute('aria-pressed', String(state.watchOnly));
    renderPasses(); renderHero(); saveUiState();
  });
  $('chipWindow').addEventListener('click', () => {
    const order = [6, 12, 24, 48];
    state.passHours = order[(order.indexOf(state.passHours) + 1) % order.length];
    $('chipWindow').textContent = `${state.passHours} h`;
    saveUiState();
    requestPasses();
  });
  $('chipSort').addEventListener('click', () => {
    const order = ['time', 'elevation', 'brightness'];
    const label = { time: 'By time', elevation: 'By elevation', brightness: 'By brightness' };
    state.passSort = order[(order.indexOf(state.passSort || 'time') + 1) % order.length];
    $('chipSort').textContent = label[state.passSort];
    invalidatePassView();
    haptic(6);
    renderPasses();
    saveUiState();
  });
  $('chipMinEl').addEventListener('click', () => {
    const order = [0, 5, 10, 20, 40];
    state.passMinEl = order[(order.indexOf(state.passMinEl) + 1) % order.length];
    $('chipMinEl').textContent = `${state.passMinEl}°+`;
  $('chipSort').textContent = { time: 'By time', elevation: 'By elevation',
    brightness: 'By brightness' }[state.passSort] || 'By time';
    saveUiState();
    requestPasses();
  });

  $('heroAlert').addEventListener('click', () => {
    const p = nextPass();
    if (p) scheduleAlertsFor([p]);
  });
  $('heroTrack').addEventListener('click', () => {
    const p = nextPass();
    if (!p) return;
    selectByNorad(p.norad_id, { open: false });
    requestArc(p);
    goto('sky');
  });

  for (const btn of document.querySelectorAll('[data-debris]')) {
    btn.addEventListener('click', () => {
      for (const other of document.querySelectorAll('[data-debris]')) {
        other.classList.toggle('is-on', other === btn);
      }
      state.debrisTab = btn.dataset.debris;
      haptic(6);
      renderDebris();
      saveUiState();
    });
  }

  for (const btn of document.querySelectorAll('[data-type]')) {
    btn.addEventListener('click', () => {
      const t = btn.dataset.type;
      if (state.types.has(t)) state.types.delete(t); else state.types.add(t);
      btn.classList.toggle('is-on', state.types.has(t));
      haptic(6);
      applyFilter();
      saveUiState();
    });
  }

  wireTimeWarp();
  wireInfoCard();

  // Delegated once, rather than re-attached every time a list is rebuilt.
  $('upNowList').addEventListener('click', (e) => {
    const star = e.target.closest('[data-star]');
    if (star) {
      const norad = Number(star.dataset.star);
      const i = state.meta.ids.indexOf(norad);
      toggleWatch(norad, i >= 0 ? state.meta.names[i] : `NORAD ${norad}`);
      star.setAttribute('aria-pressed', String(isWatched(norad)));
      return;
    }
    const btn = e.target.closest('[data-index]');
    if (btn) select(Number(btn.dataset.index), { inspect: true });
  });

  $('btnExportCsv').addEventListener('click', exportCsv);
  $('btnExportIcs').addEventListener('click', exportIcs);

  for (const btn of document.querySelectorAll('[data-view]')) {
    btn.addEventListener('click', () => setView(btn.dataset.view));
  }
  $('btnRotate').addEventListener('click', () => {
    state.autoRotate = !state.autoRotate;
    if (globe) globe.autoRotate = state.autoRotate;
    $('btnRotate').setAttribute('aria-pressed', String(state.autoRotate));
    saveUiState();
  });
  $('btnFollow').addEventListener('click', () => {
    if (state.selectionIndex < 0) {
      toast('Pick an object first — tap one, or use search');
      return;
    }
    state.follow = !state.follow;
    $('btnFollow').setAttribute('aria-pressed', String(state.follow));
    if (state.follow) {
      // Following and auto-rotating at once just fights itself.
      state.autoRotate = false;
      if (globe) globe.autoRotate = false;
      $('btnRotate').setAttribute('aria-pressed', 'false');
      toast('Camera locked to the selection');
    }
    saveUiState();
  });
  $('btnCompass').addEventListener('click', toggleCompass);
  $('btnShareSky').addEventListener('click', shareSkyImage);
  $('btnGnss').addEventListener('click', toggleGnss);
  $('btnLayers').addEventListener('click', () => {
    const panel = $('layersPanel');
    const open = panel.hidden;
    panel.hidden = !open;
    $('btnLayers').setAttribute('aria-pressed', String(open));
    if (open) renderLayers();
    haptic(8);
  });
  $('layersAll').addEventListener('click', () => {
    state.layersOff.clear();
    applyFilter(); renderLayers(); saveUiState();
  });
  $('layersNone').addEventListener('click', () => {
    for (const c of state.categoryCounts.keys()) state.layersOff.add(c);
    applyFilter(); renderLayers(); saveUiState();
  });

  let searchTimer = 0;
  $('search').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    const v = e.target.value;
    // Debounced: a filter pass over 13,000 names per keystroke is fine, but
    // rebuilding the virtual list on every one of them is not.
    searchTimer = setTimeout(() => { state.search = v; applyFilter(); }, 90);
  });
  $('catScroll').addEventListener('scroll', () => renderCatalogue(), { passive: true });
  $('catInner').addEventListener('click', (e) => {
    const row = e.target.closest('.catrow');
    if (row) select(Number(row.dataset.index));
  });

  window.addEventListener('resize', () => {
    if (globe) globe.resize();
    markViewsDirty();
    renderCatalogue();
  });
}

/**
 * Propagation rate, matched to what is actually on screen.
 *
 * The sky dome and the globe are watched continuously and want the full 10 Hz.
 * The schedule, the catalogue and the debris screens show numbers that change
 * on the scale of minutes, and propagating 13,000 objects ten times a second to
 * feed a list nobody is watching move is a straight battery cost for nothing.
 * Backgrounding stops it entirely; this is the middle case.
 */
function propagationRateFor(screen) {
  return (screen === 'sky' || screen === 'globe') ? 10 : 2;
}

function applyPropagationRate() {
  if (!propWorker || !state.foreground) return;
  const hz = propagationRateFor(state.screen);
  if (hz === state.propHz) return;
  state.propHz = hz;
  propWorker.postMessage({ type: 'rate', hz });
}

function goto(screen) {
  if (state.screen === screen) return;
  state.screen = screen;
  for (const s of document.querySelectorAll('.screen')) {
    s.classList.toggle('is-active', s.dataset.screen === screen);
  }
  // A screen that has been hidden has a stale canvas behind it.
  markViewsDirty();
  for (const b of document.querySelectorAll('[data-goto]')) {
    const on = b.dataset.goto === screen;
    b.classList.toggle('is-on', on);
    b.setAttribute('aria-selected', String(on));
  }
  haptic(8);
  if (screen === 'globe') ensureGlobe();
  if (screen === 'cat') renderCatalogue();
  if (screen === 'debris') renderDebris();
  applyPropagationRate();
  saveUiState();
}

function setView(view) {
  state.view = view;
  for (const b of document.querySelectorAll('[data-view]')) {
    b.classList.toggle('is-on', b.dataset.view === view);
  }
  $('globeCanvas').hidden = view !== 'globe';
  $('mapCanvas').hidden = view === 'globe';
  markViewsDirty();
  if (view === 'globe') ensureGlobe();
  saveUiState();
}

/**
 * The globe is built on first visit, not at boot.
 *
 * three.js plus a WebGL context is the single most expensive thing this app
 * constructs, and a user who only ever wants "when does the ISS go over" should
 * not pay for it.
 */
async function ensureGlobe() {
  if (globe || globeLoading || state.view !== 'globe') return;
  globeLoading = true;
  try {
    // Loaded on first use, not at startup.
    //
    // three.js is 655 KB, and a static import at the top of this file meant
    // every cold start paid to fetch, parse and compile it -- including the
    // launches that only ever ask "when does the ISS go over", which is most of
    // them. A dynamic import moves that entirely off the boot path; the module
    // cache means the second visit to this screen is free.
    const { Globe } = await import('./globe.js');
    globe = new Globe($('globeCanvas'));
    globe.onPick = (i) => select(i, { inspect: true });
    globe.setCatalogue(state.meta);
    globe.autoRotate = state.autoRotate;
    if (state.coastline) globe.setCoastline(state.coastline);
    if (state.observer) {
      globe.setObserver(state.observer.lat_deg, state.observer.lon_deg,
        state.observer.alt_m || 0);
    }
    globe.setRedMode(state.redMode);
    globe.resize();
  } catch (e) {
    console.error('globe unavailable', e);
    toast('This device could not start WebGL — using the flat map');
    setView('map');
  } finally {
    globeLoading = false;
  }
}

async function loadCoastline() {
  try {
    const data = await getJson('vendor/coastline.json');
    state.coastline = data;
    if (globe) globe.setCoastline(data);
    if (worldMap) worldMap.setCoastline(data);
  } catch (e) {
    console.warn('coastline unavailable', e);
  }
}

/** Anything that changes the picture without a new propagation frame. */
function markViewsDirty() {
  if (skyDome) skyDome.dirty = true;
  if (worldMap) worldMap.dirty = true;
}

function applyRedMode() {
  document.documentElement.setAttribute('data-red', state.redMode ? '1' : '0');
  markViewsDirty();
  if (skyDome) skyDome.refreshPalette();
  if (worldMap) worldMap.setPalette(state.redMode ? RED_PALETTE : PALETTE);
  if (globe) globe.setRedMode(state.redMode);
}

/**
 * Heading-up mode.
 *
 * The heading comes from the native rotation-vector sensor, corrected to true
 * north for the observer's magnetic declination and remapped for the display
 * rotation -- see CompassSource for why the WebView's own `deviceorientation`
 * is not good enough. That event is kept only as a fallback for running this
 * front end in a plain browser, where it is better than nothing and clearly
 * labelled as magnetic.
 */
function toggleCompass() {
  state.compass = !state.compass;
  $('btnCompass').setAttribute('aria-pressed', String(state.compass));
  $('headingReadout').hidden = !state.compass;
  saveUiState();

  if (!state.compass) {
    bridge.stopCompass();
    window.removeEventListener('deviceorientationabsolute', onOrientationFallback, true);
    window.removeEventListener('deviceorientation', onOrientationFallback, true);
    skyDome.setHeading(null);
    smoothedHeading = null;
    state.aimElevation = null;
    return;
  }

  headingSeen = false;
  bridge.startCompass();
  if (!isNative) {
    window.addEventListener('deviceorientationabsolute', onOrientationFallback, true);
    window.addEventListener('deviceorientation', onOrientationFallback, true);
  }
  setTimeout(() => {
    if (headingSeen) return;
    toast('No compass reading from this device');
    state.compass = false;
    $('btnCompass').setAttribute('aria-pressed', 'false');
    $('headingReadout').hidden = true;
    bridge.stopCompass();
    skyDome.setHeading(null);
  }, 2500);
}

let headingSeen = false;
let smoothedHeading = null;

/**
 * Accuracy from the platform: 0 unreliable, 1 low, 2 medium, 3 high.
 *
 * Surfaced rather than swallowed, because an uncalibrated magnetometer is
 * confidently wrong -- tens of degrees out with no outward sign -- and the fix
 * is a figure of eight that nobody performs unless asked.
 */
const COMPASS_ACCURACY = ['uncalibrated', 'low accuracy', 'fair', 'true north'];

/**
 * Elevation the phone's screen is facing.
 *
 * getOrientation's pitch is zero with the device flat on its back -- screen up,
 * pointing at the zenith -- and -90 degrees when it is upright in portrait,
 * pointing at the horizon. So the aim elevation is simply 90 plus the pitch,
 * and past vertical it folds back down behind you.
 */
function aimElevationFromPitch(pitchDeg) {
  if (pitchDeg === undefined || pitchDeg === null) return null;
  const el = 90 + pitchDeg;
  return el > 90 ? 180 - el : el;
}

function applyHeading(headingDeg, accuracy, declination, magnetic, pitchDeg) {
  headingSeen = true;
  skyDome.setHeading(headingDeg);
  const aim = aimElevationFromPitch(pitchDeg);
  if (aim !== state.aimElevation) {
    state.aimElevation = aim;
    skyDome.dirty = true;
  }
  const value = $('headingValue');
  const note = $('headingNote');
  value.textContent = `${headingDeg.toFixed(0)}° ${compassPoint(headingDeg)}`
    + (aim === null ? '' : ` · ${aim.toFixed(0)}° up`);
  if (magnetic) {
    note.textContent = 'magnetic';
  } else {
    note.textContent = accuracy <= 1
      ? 'move in a figure 8'
      : `${COMPASS_ACCURACY[accuracy] || 'true north'}`
        + (declination ? ` · dec ${declination > 0 ? '+' : ''}${declination.toFixed(1)}°` : '');
  }
  $('headingReadout').classList.toggle('is-uncalibrated', accuracy <= 1);
}

/** Browser-only fallback. Magnetic, unsmoothed by the platform, and labelled. */
function onOrientationFallback(e) {
  let heading = null;
  if (typeof e.webkitCompassHeading === 'number') heading = e.webkitCompassHeading;
  else if (e.absolute && typeof e.alpha === 'number') heading = 360 - e.alpha;
  if (heading === null) return;
  if (smoothedHeading === null) smoothedHeading = heading;
  else {
    const delta = ((heading - smoothedHeading + 540) % 360) - 180;
    smoothedHeading = (smoothedHeading + delta * 0.18 + 360) % 360;
  }
  applyHeading(smoothedHeading, 3, 0, true);
}

// ===========================================================================
//  Time travel
// ===========================================================================

/**
 * Scrub the clock and watch the whole catalogue move.
 *
 * The propagation worker already takes a clock offset, because on the board
 * build the browser's clock is measured against the station's and corrected --
 * 3 s of client error is ~22 km for a LEO satellite. Feeding it a *deliberate*
 * offset instead turns the live view into a simulation for free: the sky dome,
 * the globe, the map, the ground track and the terminator all follow, because
 * every one of them draws from the worker's frame rather than from its own idea
 * of the time.
 *
 * The pass schedule and the alerts deliberately do not follow. They are
 * predictions about the real future, and quietly shifting them would turn a
 * "what will the sky look like at midnight" question into a wrong alarm.
 */
function wireTimeWarp() {
  const slider = $('warpSlider');
  const reset = $('warpReset');

  const apply = (minutes) => {
    state.timeOffsetMs = minutes * 60000;
    if (propWorker) propWorker.postMessage({ type: 'clock', offsetMs: state.timeOffsetMs });
    updateWarpLabel();
    tickClock();
  };

  slider.addEventListener('input', (e) => apply(Number(e.target.value)));
  slider.addEventListener('change', () => haptic(8));
  reset.addEventListener('click', () => {
    slider.value = '0';
    apply(0);
    haptic(12);
  });
}

function updateWarpLabel() {
  const warp = $('timeWarp');
  const label = $('warpLabel');
  const off = state.timeOffsetMs;
  warp.classList.toggle('is-warped', off !== 0);
  if (!off) {
    label.textContent = 'Live';
    return;
  }
  const sign = off > 0 ? '+' : '−';
  const mins = Math.abs(Math.round(off / 60000));
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  const span = h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m`;
  label.textContent = `${sign}${span} · ${fmtClockUtc(Date.now() + off)} UTC`;
}

/** The time the *views* are showing, which is not always the time it is. */
function displayNow() {
  return Date.now() + state.timeOffsetMs;
}

// ===========================================================================
//  GNSS: what this phone's own receiver hears
// ===========================================================================

/**
 * The only measurement in the app.
 *
 * Everything else on the dome is propagated from an element set. These are the
 * receiver's own solutions for the navigation satellites overhead, so drawing
 * them beside the predictions turns the sky view into its own check.
 */
function toggleGnss() {
  state.gnssOn = !state.gnssOn;
  $('btnGnss').setAttribute('aria-pressed', String(state.gnssOn));
  saveUiState();
  if (!state.gnssOn) {
    bridge.stopGnss();
    state.gnssStatus = null;
    markViewsDirty();
    return;
  }
  if (!bridge.hasLocationPermission()) {
    toast('GNSS status needs the location permission');
    bridge.requestLocation();
  }
  gnssSeen = false;
  bridge.startGnss();
  setTimeout(() => {
    if (gnssSeen) return;
    toast('No GNSS signal — this needs a view of the sky');
  }, 6000);
}

let gnssSeen = false;

function renderGnssSummary() {
  const st = state.gnssStatus;
  const hud = $('hudGnss');
  if (!hud) return;
  hud.parentElement.hidden = !st;
  if (st) hud.textContent = `${st.used_in_fix}/${st.count}`;
}

function tickClock() {
  $('clock').textContent = fmtClockUtc(displayNow());
  $('clock').style.color = state.timeOffsetMs ? 'var(--amber)' : '';
  if (state.timeOffsetMs) updateWarpLabel();
}

async function pollStats() {
  if (!state.foreground) return;
  try {
    const s = await getJson('/api/catalog/stats');
    const wasRefreshing = state.stats && state.stats.refreshing;
    const grew = state.stats && s.objects !== state.stats.objects;
    state.stats = s;
    if (anySheetOpen() && $('stationSheet').hidden === false) renderStationSheet();
    if (wasRefreshing && !s.refreshing && grew) {
      toast(`Catalogue updated — ${s.objects.toLocaleString()} objects`);
      reloadBundle();
    }
  } catch (e) { /* the station is on the same device; a miss is a hiccup */ }
}

async function reloadBundle() {
  const bundle = await getJson('/api/catalog/bundle');
  state.meta = bundle;
  state.frame = null;
  buildIndexes(bundle);
  propWorker.postMessage({ type: 'init', bundle });
  passWorker.postMessage({ type: 'init', bundle });
  if (globe) globe.setCatalogue(bundle);
  applyObserverToWorkers();
  requestPasses();
}

// ===========================================================================
//  Native callbacks
// ===========================================================================

function wireNativeCallbacks() {
  window.apogeeNative = {
    onInsets(insets) {
      const r = document.documentElement.style;
      r.setProperty('--inset-top', `${insets.top}px`);
      r.setProperty('--inset-bottom', `${insets.bottom}px`);
      r.setProperty('--inset-left', `${insets.left}px`);
      r.setProperty('--inset-right', `${insets.right}px`);
    },
    onLocation(fix) {
      setObserver('Here', fix.lat, fix.lon, fix.alt_m || 0);
      // A fix *is* the end of the search. Clearing the busy state here rather
      // than waiting for a separate signal means the button cannot be left
      // spinning by a caller that forgets to send one -- the continuous
      // watcher, for instance, only ever sends this.
      if (fix.fresh) setGpsSeeking(false, null);
      if (!fix.fresh) return;          // the progress line already said so
      const acc = fix.accuracy_m > 0 ? `±${Math.round(fix.accuracy_m)} m` : '';
      toast(`Position set ${acc}${fix.precise === false ? ' (approximate)' : ''}`
        + ' — every pass is now yours', 3500);
      haptic(16);
    },

    /**
     * Narration while the fix is being acquired.
     *
     * A location request can take half a minute outdoors and never succeed
     * indoors. Without this the button goes quiet for twenty-five seconds and
     * then reports failure, which is indistinguishable from a button that does
     * nothing at all -- and that is exactly what it looked like.
     */
    onLocationProgress(info) {
      setGpsSeeking(true, info.message);
    },

    onLocationSeeking(on) {
      setGpsSeeking(on, on ? 'Locating…' : null);
    },
    onLocationFailed(locationEnabled) {
      if (locationEnabled === false) {
        toast('Location is switched off on this phone — turn it on, '
          + 'or type your position in', 5000);
      } else {
        toast('No fix yet. GPS needs a view of the sky; indoors, type your '
          + 'position in instead.', 5000);
      }
      // The manual route is now the fast one, so open it rather than leaving
      // the user to find it.
      setTimeout(() => {
        if (state.observer && state.observer.is_default) {
          openStation();
          setTimeout(() => { const i = $('obsLat'); if (i) i.focus(); }, 400);
        }
      }, 900);
    },
    onLocationDenied(permanent) {
      if (permanent) {
        toast('Location is blocked for this app. Allow it in Android settings, '
          + 'or type your position in.', 5000);
        setTimeout(() => bridge.openAppSettings(), 1200);
      } else {
        toast('Location denied — type your position in instead.', 4000);
        setTimeout(() => {
          openStation();
          setTimeout(() => { const i = $('obsLat'); if (i) i.focus(); }, 400);
        }, 900);
      }
    },
    onCompass(reading) {
      applyHeading(reading.heading, reading.accuracy, reading.declination, false,
        reading.pitch);
    },
    onGnss(status) {
      gnssSeen = true;
      state.gnssStatus = status;
      renderGnssSummary();
      markViewsDirty();
    },
    onStationChanged() { pollStats(); },
    focusSatellite(norad) {
      goto('sky');
      selectByNorad(norad, { open: true });
    },
    onBack() {
      if (closeTopSheet()) return true;
      if (state.screen !== 'sky') { goto('sky'); return true; }
      return false;
    },
    onBackground() {
      state.foreground = false;
      // Stop propagating. A worker ticking ten times a second behind a locked
      // screen is a battery complaint waiting to happen.
      if (propWorker) propWorker.postMessage({ type: 'stop' });
      clearInterval(dopplerTimer);
    },
    onForeground() {
      state.foreground = true;
      state.propHz = 0;              // force the rate to be re-sent
      applyPropagationRate();
    },
  };
  try {
    window.apogeeNative.onInsets(JSON.parse(bridge.insets()));
  } catch (e) { /* stub bridge */ }
}

// ===========================================================================
//  Persistence of UI choices
// ===========================================================================

function saveUiState() {
  const keep = {
    screen: state.screen, view: state.view, skyFilter: state.skyFilter,
    passHours: state.passHours, passMinEl: state.passMinEl,
    observableOnly: state.observableOnly, brightOnly: state.brightOnly,
    redMode: state.redMode, autoRotate: state.autoRotate,
    alertLead: state.alertLead, autoAlert: !!state.autoAlert,
    passSort: state.passSort,
    facets: [...state.facets],
    watch: [...state.watch],
    watchOnly: state.watchOnly,
    follow: state.follow,
    types: [...state.types],
    debrisTab: state.debrisTab,
    layersOff: [...state.layersOff],
    sites: state.sites || [],
    gnssOn: state.gnssOn,
    compass: state.compass,
  };
  try { bridge.saveUiState(JSON.stringify(keep)); } catch (e) { /* stub */ }
}

function restoreUiState() {
  let saved = {};
  try { saved = JSON.parse(bridge.loadUiState() || '{}'); } catch (e) { saved = {}; }
  Object.assign(state, {
    view: saved.view || 'globe',
    skyFilter: saved.skyFilter || 'all',
    passHours: saved.passHours || 24,
    passMinEl: saved.passMinEl === undefined ? 10 : saved.passMinEl,
    observableOnly: !!saved.observableOnly,
    brightOnly: !!saved.brightOnly,
    redMode: !!saved.redMode,
    autoRotate: !!saved.autoRotate,
    alertLead: saved.alertLead || 10,
    passSort: saved.passSort || 'time',
    autoAlert: !!saved.autoAlert,
  });
  state.facets = new Set(saved.facets || []);
  state.watch = new Set(saved.watch || []);
  state.types = new Set(saved.types || []);
  state.layersOff = new Set(saved.layersOff || []);
  state.sites = Array.isArray(saved.sites) ? saved.sites : [];
  state.debrisTab = saved.debrisTab || 'population';
  state.watchOnly = !!saved.watchOnly && state.watch.size > 0;
  state.follow = !!saved.follow;

  $('chipWindow').textContent = `${state.passHours} h`;
  $('chipMinEl').textContent = `${state.passMinEl}°+`;
  $('chipObservable').setAttribute('aria-pressed', String(state.observableOnly));
  $('chipBright').setAttribute('aria-pressed', String(state.brightOnly));
  $('chipWatch').setAttribute('aria-pressed', String(state.watchOnly));
  $('btnRotate').setAttribute('aria-pressed', String(state.autoRotate));
  $('btnFollow').setAttribute('aria-pressed', String(state.follow));
  for (const b of document.querySelectorAll('[data-skyfilter]')) {
    b.classList.toggle('is-on', b.dataset.skyfilter === state.skyFilter);
  }
  for (const b of document.querySelectorAll('[data-type]')) {
    b.classList.toggle('is-on', state.types.has(b.dataset.type));
  }
  for (const b of document.querySelectorAll('[data-debris]')) {
    b.classList.toggle('is-on', b.dataset.debris === state.debrisTab);
  }
  for (const b of document.querySelectorAll('[data-view]')) {
    b.classList.toggle('is-on', b.dataset.view === state.view);
  }
  $('globeCanvas').hidden = state.view !== 'globe';
  $('mapCanvas').hidden = state.view === 'globe';
}
