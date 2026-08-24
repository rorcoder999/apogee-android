/*
 * Formatting, sheets, and the native bridge shim.
 *
 * Every unit that reaches the screen goes through this file, which is how the
 * app keeps one answer to questions like "how do we write a magnitude we do not
 * really trust" rather than four slightly different answers.
 */

export const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------- bridge

/**
 * The native side, or a stub.
 *
 * The stub exists so the whole front end can be opened in a desktop browser
 * during development, where there is no Android to answer. Anything the stub
 * cannot do fails quietly and visibly rather than throwing.
 */
const noBridge = {
  requestLocation() { console.warn('no bridge: location'); },
  hasLocationPermission() { return false; },
  setObserver() {},
  getObserver() {
    return JSON.stringify({
      name: 'Greenwich', lat_deg: 51.4779, lon_deg: -0.0015, alt_m: 0,
      is_default: true,
    });
  },
  saveUiState() {}, loadUiState() { return '{}'; },
  setProfile() {},
  haptic() {}, keepAwake() {}, toast(m) { console.log(m); },
  refreshCatalogue() {}, downloadCensus() {},
  scheduleAlerts() {}, cancelAlerts() {},
  alertStatus() {
    return JSON.stringify({ scheduled: 0, exact_allowed: false, notifications_allowed: false });
  },
  openExactAlarmSettings() {}, openAppSettings() {},
  shareFile() {}, shareText() {},
  startCompass() {}, stopCompass() {}, hasCompass() { return false; },
  shareImage() {}, publishUpcoming() {},
  startGnss() {}, stopGnss() {}, setWatchLocation() {},
  insets() { return JSON.stringify({ top: 24, bottom: 16, left: 0, right: 0 }); },
  appInfo() { return JSON.stringify({ version: 'dev', sdk: 0, model: 'browser' }); },
};

export const bridge = window.apogeeBridge || noBridge;
export const isNative = !!window.apogeeBridge;

export function haptic(ms = 10) {
  try { bridge.haptic(ms); } catch (e) { /* device without a vibrator */ }
}

// ------------------------------------------------------------- formatting

const pad = (n, w = 2) => String(Math.floor(Math.abs(n))).padStart(w, '0');

export function fmtClockUtc(ms) {
  const d = new Date(ms);
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

export function fmtLocal(ms) {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function fmtLocalWithSeconds(ms) {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function fmtDayLabel(ms) {
  const d = new Date(ms);
  const today = new Date();
  const sameDay = (a, b) => a.getFullYear() === b.getFullYear()
    && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  const tomorrow = new Date(today.getTime() + 86400000);
  if (sameDay(d, today)) return 'Today';
  if (sameDay(d, tomorrow)) return 'Tomorrow';
  return d.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'short' });
}

/** "in 2h 14m" / "in 4m 12s" / "now". Seconds only appear inside ten minutes. */
export function fmtCountdown(deltaMs) {
  if (deltaMs <= 0) return 'now';
  const s = Math.floor(deltaMs / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}h ${pad(m)}m`;
  if (m >= 10) return `${m}m`;
  return `${m}m ${pad(sec)}s`;
}

export function fmtDuration(seconds) {
  const m = Math.floor(seconds / 60);
  const s = Math.round(seconds % 60);
  // High orbits stay up for hours, and "390m 18s" is a number you have to do
  // arithmetic on before it means anything.
  if (m >= 60) return `${Math.floor(m / 60)}h ${pad(m % 60)}m`;
  return m > 0 ? `${m}m ${pad(s)}s` : `${s}s`;
}

export function fmtDeg(v, digits = 1) {
  return v === null || v === undefined || Number.isNaN(v)
    ? '—' : `${v.toFixed(digits)}°`;
}

const COMPASS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE',
  'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];

export function compassPoint(azDeg) {
  if (azDeg === null || azDeg === undefined) return '—';
  return COMPASS[Math.round(((azDeg % 360) + 360) % 360 / 22.5) % 16];
}

/**
 * The visibility verdict.
 *
 * "Observable" is not the same as "visible", and the difference matters enough
 * to spell out every time. `illuminated` means only that the satellite is
 * sunlit while the observer's sky is dark. Most objects that satisfy it are
 * navigation satellites at magnitude 10-12 that no unaided eye will ever see,
 * so the verdict is graded by magnitude rather than reported as a bare flag.
 */
export function visibility(pass) {
  if (!pass.illuminated) return { label: 'daylight', cls: 'vis-no' };
  if (pass.magnitude === null || pass.magnitude === undefined) {
    return { label: 'lit', cls: 'vis-lit' };
  }
  if (pass.magnitude <= 6) return { label: 'naked eye', cls: 'vis-naked' };
  return { label: 'optics', cls: 'vis-optics' };
}

export function fmtMagnitude(pass) {
  if (pass.magnitude === null || pass.magnitude === undefined) return '—';
  return pass.magnitude.toFixed(1) + (pass.magnitude_est ? ' est' : '');
}

/**
 * TLE age badge.
 *
 * SGP4 is roughly kilometre-accurate at epoch and degrades by 1-3 km/day, so
 * age is the single most useful accuracy signal there is, and it is shown
 * wherever a position is.
 */
export function tleAge(epochIso) {
  const days = (Date.now() - Date.parse(epochIso)) / 86400000;
  let badge = 'good';
  if (days >= 14) badge = 'unreliable';
  else if (days >= 7) badge = 'stale';
  else if (days >= 2) badge = 'fair';
  return { days, badge, text: days < 1 ? `${Math.round(days * 24)} h` : `${days.toFixed(1)} d` };
}

export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

// ------------------------------------------------------------------ toast

let toastTimer = null;

export function toast(message, ms = 2800) {
  const el = $('toast');
  el.textContent = message;
  el.classList.add('is-on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('is-on'), ms);
}

// ----------------------------------------------------------------- sheets

const openSheets = [];

export function openSheet(id) {
  const sheet = $(id);
  const scrim = $('scrim');
  if (openSheets.includes(id)) return;
  scrim.hidden = false;
  sheet.hidden = false;
  // Force layout, then start the transition in the same task.
  //
  // The obvious version waits two animation frames so the transition has a
  // start value to animate from. That is fine until the WebView is busy --
  // parsing a catalogue, say -- and defers frames: the sheet then never gets
  // `is-open`, so it stays translated off the bottom of the screen while the
  // scrim sits over everything, and the app looks frozen. Reading offsetHeight
  // flushes layout synchronously and gets the same effect with no dependency
  // on the frame clock.
  void sheet.offsetHeight;
  scrim.classList.add('is-open');
  sheet.classList.add('is-open');
  openSheets.push(id);
  haptic(8);
}

export function closeSheet(id) {
  const idx = openSheets.indexOf(id);
  if (idx < 0) return;
  openSheets.splice(idx, 1);
  const sheet = $(id);
  sheet.classList.remove('is-open');
  if (!openSheets.length) $('scrim').classList.remove('is-open');
  setTimeout(() => {
    sheet.hidden = true;
    if (!openSheets.length) $('scrim').hidden = true;
  }, 300);
}

export function closeTopSheet() {
  if (!openSheets.length) {
    // Nothing is registered as open, so if the scrim is still up the
    // bookkeeping has drifted -- and a stuck scrim swallows every tap on the
    // app behind it. Clear it rather than leave the UI unusable.
    forceCloseAll();
    return false;
  }
  closeSheet(openSheets[openSheets.length - 1]);
  return true;
}

/** Last resort: put every sheet and the scrim back down, immediately. */
export function forceCloseAll() {
  openSheets.length = 0;
  for (const sheet of document.querySelectorAll('.sheet')) {
    sheet.classList.remove('is-open');
    sheet.style.transform = '';
    sheet.hidden = true;
  }
  const scrim = $('scrim');
  scrim.classList.remove('is-open');
  scrim.hidden = true;
}

export function anySheetOpen() { return openSheets.length > 0; }

/**
 * Drag-to-dismiss on the grip.
 *
 * Only the grip, never the body: a sheet whose whole surface drags away is a
 * sheet you cannot scroll.
 */
export function makeDismissable(sheetId, gripId) {
  const sheet = $(sheetId);
  const grip = $(gripId);
  if (!grip) return;
  let startY = 0, dragging = false;
  grip.addEventListener('pointerdown', (e) => {
    dragging = true; startY = e.clientY;
    sheet.style.transition = 'none';
    grip.setPointerCapture(e.pointerId);
  });
  grip.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const dy = Math.max(0, e.clientY - startY);
    sheet.style.transform = `translateY(${dy}px)`;
  });
  const end = (e) => {
    if (!dragging) return;
    dragging = false;
    sheet.style.transition = '';
    sheet.style.transform = '';
    if (e.clientY - startY > 90) closeSheet(sheetId);
  };
  grip.addEventListener('pointerup', end);
  grip.addEventListener('pointercancel', end);
}
