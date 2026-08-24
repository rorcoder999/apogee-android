/*
 * APOGEE canvas views: world map, sky dome, pass timeline.
 *
 * All three are plain canvas 2D. There is no DOM element per satellite
 * anywhere -- at 13,000 objects that approach dies long before it draws.
 */

const DEG = Math.PI / 180;
const EARTH_RADIUS_KM = 6378.137;

export const PALETTE = {
  void: '#000000', panel: '#07090C', raised: '#12161B', line: '#1E252C',
  text: '#DDE4EA', muted: '#68737D',
  leo: '#FFA23A', meo: '#4FD1E0', geo: '#B98BFF', heo: '#FF5FA2',
  decaying: '#FF3B30', sunlit: '#FFF3D6', eclipsed: '#2B3138',
  // The daylit hemisphere needs a base tone to sit on. Shading night with a
  // near-black wash over a black page is invisible -- the terminator has to
  // be a contrast between two tones, not a darkening of nothing.
  dayFill: '#0A1017', nightFill: 'rgba(0,0,0,0.82)',
};

export const RED_PALETTE = {
  void: '#000000', panel: '#060202', raised: '#150606', line: '#3A0F0C',
  text: '#FF6A5E', muted: '#7A231C',
  leo: '#FF4438', meo: '#C4332B', geo: '#E0483C', heo: '#FF5A4C',
  decaying: '#FF3B30', sunlit: '#FF8577', eclipsed: '#2A0A08',
  dayFill: '#180605', nightFill: 'rgba(0,0,0,0.82)',
};

const REGIME_KEYS = ['leo', 'meo', 'geo', 'heo', 'muted'];
const F_OK = 1, F_SUNLIT = 2, F_ABOVE = 4;

/** Size a canvas to its CSS box at device pixel ratio. Returns the 2D context. */
function fit(canvas) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.max(1, canvas.clientWidth);
  const h = Math.max(1, canvas.clientHeight);
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

// ===========================================================================
//  World map -- equirectangular
// ===========================================================================

export class WorldMap {
  constructor(canvas) {
    this.canvas = canvas;
    this.coastline = null;
    this.palette = PALETTE;
    this.showAll = true;
    this.onPick = null;
    // An equirectangular map is 2:1. Stretching it to a portrait phone is not
    // a projection, it is a smear, so the map keeps its aspect ratio and is
    // letterboxed -- and because that leaves it small, it pans and zooms.
    this.zoom = 1;
    this.panX = 0;
    this.panY = 0;
    // Set by anything that changes what the map should look like. The caller
    // draws only when it is true, so a still map costs nothing per frame.
    this.dirty = true;
    this._attachControls();
  }

  setCoastline(polylines) { this.coastline = polylines; }
  setPalette(p) { this.palette = p; }

  /** Map rectangle in canvas pixels: origin, width, height. */
  _layout(w, h) {
    const mw = Math.min(w, h * 2) * this.zoom;
    const mh = mw / 2;
    // Clamp so the map can always be dragged back: at least a third of it
    // stays on screen in each direction.
    const limitX = Math.max(0, (mw - w) / 2 + w / 3);
    const limitY = Math.max(0, (mh - h) / 2 + h / 3);
    this.panX = Math.max(-limitX, Math.min(limitX, this.panX));
    this.panY = Math.max(-limitY, Math.min(limitY, this.panY));
    return {
      ox: (w - mw) / 2 + this.panX,
      oy: (h - mh) / 2 + this.panY,
      mw, mh,
    };
  }

  _project(lat, lon, w, h) {
    const l = this._lay || this._layout(w, h);
    return [l.ox + ((lon + 180) / 360) * l.mw, l.oy + ((90 - lat) / 180) * l.mh];
  }

  _unproject(px, py, w, h) {
    const l = this._lay || this._layout(w, h);
    return [90 - ((py - l.oy) / l.mh) * 180, ((px - l.ox) / l.mw) * 360 - 180];
  }

  /**
   * Drag to pan, pinch to zoom, tap to select, double-tap to fit.
   *
   * Tap and drag are separated by distance travelled rather than by time, so a
   * slow careful drag is still a drag and a hurried tap is still a tap.
   */
  _attachControls() {
    const el = this.canvas;
    const pointers = new Map();
    let lastX = 0, lastY = 0, moved = 0, pinchDist = 0, lastTapMs = 0;

    const centroid = () => {
      let x = 0, y = 0;
      for (const p of pointers.values()) { x += p.x; y += p.y; }
      return { x: x / pointers.size, y: y / pointers.size };
    };
    const spread = () => {
      const [a, b] = [...pointers.values()];
      return Math.hypot(a.x - b.x, a.y - b.y);
    };

    let pressTimer = 0;
    const cancelPress = () => { clearTimeout(pressTimer); pressTimer = 0; };

    el.addEventListener('pointerdown', (e) => {
      el.setPointerCapture(e.pointerId);
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const c = centroid();
      lastX = c.x; lastY = c.y;
      if (pointers.size === 1) {
        moved = 0;
        // Long press reports the coordinates under the finger. Cancelled by any
        // real movement, so a slow pan never turns into a place lookup.
        cancelPress();
        const px = e.clientX, py = e.clientY;
        pressTimer = setTimeout(() => {
          pressTimer = 0;
          if (moved >= 10 || pointers.size !== 1 || !this.onLongPress) return;
          const rect = el.getBoundingClientRect();
          const [lat, lon] = this._unproject(px - rect.left, py - rect.top,
            rect.width, rect.height);
          if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return;  // outside the map
          this.onLongPress(lat, lon);
        }, 520);
      }
      if (pointers.size === 2) { cancelPress(); pinchDist = spread(); }
    });

    el.addEventListener('pointermove', (e) => {
      if (!pointers.has(e.pointerId)) return;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const rect = el.getBoundingClientRect();

      if (pointers.size >= 2) {
        const d = spread();
        if (pinchDist > 0 && d > 0) {
          const factor = d / pinchDist;
          const next = Math.max(1, Math.min(14, this.zoom * factor));
          // Zoom about the fingers, not about the middle of the screen: the
          // feature you pinched on is the one you want to stay put.
          const c = centroid();
          const cx = c.x - rect.left - rect.width / 2;
          const cy = c.y - rect.top - rect.height / 2;
          const applied = next / this.zoom;
          this.panX = (this.panX - cx) * applied + cx;
          this.panY = (this.panY - cy) * applied + cy;
          this.zoom = next;
        }
        pinchDist = d;
      }

      const c = centroid();
      const dx = c.x - lastX, dy = c.y - lastY;
      lastX = c.x; lastY = c.y;
      moved += Math.abs(dx) + Math.abs(dy);
      if (moved >= 10) cancelPress();
      this.panX += dx;
      this.panY += dy;
      this.dirty = true;
    });

    const release = (e) => {
      const had = pointers.size;
      pointers.delete(e.pointerId);
      if (pointers.size === 1) {
        const c = centroid();
        lastX = c.x; lastY = c.y;
      }
      pinchDist = 0;
      return had;
    };

    el.addEventListener('pointerup', (e) => {
      const wasPending = pressTimer !== 0;
      cancelPress();
      const had = release(e);
      if (had !== 1 || moved >= 8) return;
      // A finger lifted after the long press already fired is not also a tap.
      if (!wasPending) return;
      const now = performance.now();
      if (now - lastTapMs < 320) {
        lastTapMs = 0;
        this.zoom = 1; this.panX = 0; this.panY = 0;   // double tap: fit
        this.dirty = true;
        return;
      }
      lastTapMs = now;
      this._pick(e.clientX, e.clientY);
    });
    el.addEventListener('pointercancel', (e) => { cancelPress(); release(e); });

    el.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.zoom = Math.max(1, Math.min(14,
        this.zoom * (1 - Math.sign(e.deltaY) * 0.12)));
      this.dirty = true;
    }, { passive: false });
  }

  _pick(clientX, clientY) {
    // Read the frame live rather than from a snapshot taken during draw().
    // Worker frames arrive on transferred buffers that are handed back for
    // reuse, so a frame captured one render ago may already be detached --
    // which would make picking silently stop working.
    const frame = this.state && this.state.frame;
    if (!this.onPick || !frame || !frame.flags.length) return;
    const rect = this.canvas.getBoundingClientRect();
    const [lat, lon] = this._unproject(clientX - rect.left, clientY - rect.top,
      rect.width, rect.height);

    // The tolerance is a fixed number of pixels, so zooming in genuinely helps
    // you separate two objects rather than just drawing them further apart.
    const l = this._lay || this._layout(rect.width, rect.height);
    const perDegLat = l.mh / 180;
    const tol = 26 / perDegLat;
    const { lla, flags } = frame;
    let best = -1, bestD = tol * tol;
    for (let i = 0; i < flags.length; i++) {
      if (!(flags[i] & F_OK)) continue;
      if (this.state.mask && !this.state.mask[i]) continue;
      const dLat = lla[i * 3] - lat;
      let dLon = lla[i * 3 + 1] - lon;
      if (dLon > 180) dLon -= 360; else if (dLon < -180) dLon += 360;
      const d = dLat * dLat + dLon * dLon;
      if (d < bestD) { bestD = d; best = i; }
    }
    if (best >= 0) this.onPick(best);
  }

  draw(state) {
    const { ctx, w, h } = fit(this.canvas);
    const P = this.palette;
    this.state = state;
    this.dirty = false;
    const l = this._layout(w, h);
    this._lay = l;

    ctx.fillStyle = P.void;
    ctx.fillRect(0, 0, w, h);

    // Everything is clipped to the map rectangle, so a pan cannot smear the
    // night polygon or a ground track across the letterbox.
    ctx.save();
    ctx.beginPath();
    ctx.rect(l.ox, l.oy, l.mw, l.mh);
    ctx.clip();

    // Fill with the daylit tone first; the night polygon is then drawn as a
    // genuine darkening on top of it.
    ctx.fillStyle = state.frame ? P.dayFill : P.void;
    ctx.fillRect(l.ox, l.oy, l.mw, l.mh);

    if (state.frame) this._drawNight(ctx, w, h, state.frame.sunEcef, state.frame.gmst);
    this._drawGraticule(ctx, w, h);
    this._drawCoastline(ctx, w, h);

    if (state.frame) {
      if (state.selectionIndex >= 0 && state.track) {
        this._drawFootprint(ctx, w, h, state);
        this._drawGroundTrack(ctx, w, h, state.track);
      }
      this._drawSatellites(ctx, w, h, state);
    }
    if (state.observer) this._drawObserver(ctx, w, h, state.observer);
    ctx.restore();

    ctx.strokeStyle = P.line;
    ctx.lineWidth = 1;
    ctx.strokeRect(l.ox + 0.5, l.oy + 0.5, l.mw - 1, l.mh - 1);
  }

  /**
   * Night shading.
   *
   * The terminator is a great circle 90 degrees from the subsolar point, so
   * it is drawn analytically as one polygon rather than by testing every
   * pixel. Closing the polygon at whichever pole is in darkness is what makes
   * the polar day and polar night regions come out right.
   */
  _drawNight(ctx, w, h, sunEcef, gmst) {
    const [sx, sy, sz] = sunEcef;
    const r = Math.hypot(sx, sy, sz);
    const subLat = Math.asin(sz / r) / DEG;
    const subLon = Math.atan2(sy, sx) / DEG;

    ctx.save();
    ctx.beginPath();
    const tanLatS = Math.sin(subLat * DEG);
    const cosLatS = Math.cos(subLat * DEG);
    let started = false;
    for (let lon = -180; lon <= 180; lon += 2) {
      const lat = Math.atan2(-cosLatS * Math.cos((lon - subLon) * DEG), tanLatS) / DEG;
      const [x, y] = this._project(lat, lon, w, h);
      if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
    }
    // Close towards the dark pole: opposite hemisphere to the subsolar point.
    const darkPole = subLat >= 0 ? -90 : 90;
    const [xEnd] = this._project(0, 180, w, h);
    const [, yPole] = this._project(darkPole, 0, w, h);
    ctx.lineTo(xEnd, yPole);
    const [xStart] = this._project(0, -180, w, h);
    ctx.lineTo(xStart, yPole);
    ctx.closePath();
    ctx.fillStyle = this.palette.nightFill;
    ctx.fill();

    // Twilight band: a second, slightly offset terminator at -6 degrees.
    ctx.strokeStyle = this.palette === RED_PALETTE
      ? 'rgba(255,90,76,0.30)' : 'rgba(255,243,214,0.22)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    started = false;
    for (let lon = -180; lon <= 180; lon += 2) {
      const lat = Math.atan2(-cosLatS * Math.cos((lon - subLon) * DEG), tanLatS) / DEG;
      const [x, y] = this._project(lat, lon, w, h);
      if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
    }
    ctx.stroke();

    // The subsolar point itself.
    const [sxp, syp] = this._project(subLat, subLon, w, h);
    ctx.fillStyle = this.palette.sunlit;
    ctx.globalAlpha = 0.8;
    ctx.beginPath(); ctx.arc(sxp, syp, 3, 0, Math.PI * 2); ctx.fill();
    ctx.globalAlpha = 1;
    ctx.restore();
  }

  _drawGraticule(ctx, w, h) {
    const l = this._lay || this._layout(w, h);
    ctx.strokeStyle = this.palette.line;
    ctx.lineWidth = 0.5;
    ctx.beginPath();
    // Finer graticule as you zoom in, or a 30 degree grid becomes two lines on
    // screen and stops telling you where you are.
    const step = this.zoom >= 6 ? 10 : this.zoom >= 3 ? 15 : 30;
    for (let lon = -180; lon <= 180; lon += step) {
      const [x] = this._project(0, lon, w, h);
      ctx.moveTo(x, l.oy); ctx.lineTo(x, l.oy + l.mh);
    }
    for (let lat = -90 + step; lat <= 90 - step; lat += step) {
      const [, y] = this._project(lat, 0, w, h);
      ctx.moveTo(l.ox, y); ctx.lineTo(l.ox + l.mw, y);
    }
    ctx.stroke();
    // The equator gets its own weight.
    ctx.strokeStyle = this.palette.line;
    ctx.lineWidth = 1;
    ctx.beginPath();
    const [, yEq] = this._project(0, 0, w, h);
    ctx.moveTo(l.ox, yEq); ctx.lineTo(l.ox + l.mw, yEq);
    ctx.stroke();
  }

  _drawCoastline(ctx, w, h) {
    if (!this.coastline) return;
    const mapW = (this._lay || this._layout(w, h)).mw;
    ctx.strokeStyle = this.palette === RED_PALETTE ? '#7A231C' : '#3C4A57';
    // Coastlines that stay hairline at every zoom read as a chart; ones that
    // thicken read as a drawing.
    ctx.lineWidth = 0.7;
    ctx.beginPath();
    for (const flat of this.coastline) {
      let prevX = null;
      for (let i = 0; i < flat.length; i += 2) {
        const [x, y] = this._project(flat[i + 1], flat[i], w, h);
        // Break the stroke rather than slashing a horizontal line across the
        // map when a landmass crosses the antimeridian.
        if (prevX !== null && Math.abs(x - prevX) > mapW / 2) ctx.moveTo(x, y);
        else if (prevX === null) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
        prevX = x;
      }
    }
    ctx.stroke();
  }

  _drawSatellites(ctx, w, h, state) {
    const { lla, flags } = state.frame;
    const regimes = state.meta.regime;
    const P = this.palette;
    const n = flags.length;

    for (let i = 0; i < n; i++) {
      if (!(flags[i] & F_OK)) continue;
      if (state.mask && !state.mask[i]) continue;
      const [x, y] = this._project(lla[i * 3], lla[i * 3 + 1], w, h);
      const sunlit = (flags[i] & F_SUNLIT) !== 0;
      const above = (flags[i] & F_ABOVE) !== 0;
      ctx.fillStyle = sunlit ? P[REGIME_KEYS[regimes[i]]] : P.eclipsed;
      ctx.globalAlpha = sunlit ? (above ? 1 : 0.75) : 0.55;
      const r = above ? 3.0 : 2.0;
      ctx.beginPath();
      ctx.arc(x, y, r / 2, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    this._drawLabels(ctx, w, h, state);

    if (state.selectionIndex >= 0 && (flags[state.selectionIndex] & F_OK)) {
      const i = state.selectionIndex;
      const [x, y] = this._project(lla[i * 3], lla[i * 3 + 1], w, h);
      ctx.strokeStyle = P.text;
      ctx.lineWidth = 1.2;
      ctx.beginPath(); ctx.arc(x, y, 5, 0, Math.PI * 2); ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(x - 9, y); ctx.lineTo(x - 5, y);
      ctx.moveTo(x + 5, y); ctx.lineTo(x + 9, y);
      ctx.moveTo(x, y - 9); ctx.lineTo(x, y - 5);
      ctx.moveTo(x, y + 5); ctx.lineTo(x, y + 9);
      ctx.stroke();
    }
  }

  /**
   * Names on the map.
   *
   * A map of 600 identical dots tells you where things are and nothing about
   * what they are, and tapping each one to find out is not reading a map. So:
   * the selection and anything starred are always named, and zooming in past
   * 2.5x starts naming everything else — capped, because a label is only
   * information while you can still see the map under it.
   */
  _drawLabels(ctx, w, h, state) {
    const { lla, flags } = state.frame;
    const names = state.meta && state.meta.names;
    if (!names) return;
    const l = this._lay || this._layout(w, h);

    const always = new Set();
    if (state.selectionIndex >= 0) always.add(state.selectionIndex);
    if (state.watch && state.watch.size && state.meta.ids) {
      for (let i = 0; i < flags.length; i++) {
        if (state.watch.has(state.meta.ids[i])) always.add(i);
      }
    }

    const budget = this.zoom >= 2.5 ? 26 : 0;
    const drawn = [];
    ctx.font = '600 10px system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';

    const place = (i, emphasis) => {
      if (!(flags[i] & F_OK)) return;
      const [x, y] = this._project(lla[i * 3], lla[i * 3 + 1], w, h);
      if (x < l.ox - 40 || x > l.ox + l.mw || y < l.oy || y > l.oy + l.mh) return;
      const text = names[i].length > 18 ? names[i].slice(0, 17) + '…' : names[i];
      const tw = ctx.measureText(text).width;
      // Cheap overlap rejection: labels that would collide are simply dropped,
      // which reads far better than a pile of overlapping text.
      for (const d of drawn) {
        if (Math.abs(d.x - x) < (d.w + tw) / 2 + 6 && Math.abs(d.y - y) < 13) return;
      }
      drawn.push({ x, y, w: tw });
      ctx.fillStyle = 'rgba(0,0,0,0.55)';
      ctx.fillRect(x + 5, y - 7, tw + 6, 14);
      ctx.fillStyle = emphasis ? this.palette.text : this.palette.muted;
      ctx.fillText(text, x + 8, y);
    };

    for (const i of always) place(i, true);
    if (budget) {
      let n = 0;
      for (let i = 0; i < flags.length && n < budget; i++) {
        if (always.has(i)) continue;
        if (state.mask && !state.mask[i]) continue;
        if (!(flags[i] & F_OK)) continue;
        const before = drawn.length;
        place(i, false);
        if (drawn.length > before) n++;
      }
    }
  }

  /**
   * Ground track, split at the antimeridian.
   *
   * The classic bug this avoids is a horizontal line slashing straight across
   * the map every time the track wraps from +180 to -180.
   */
  _drawGroundTrack(ctx, w, h, track) {
    const { lla } = track;
    const n = lla.length / 3;
    ctx.strokeStyle = this.palette.sunlit;
    ctx.globalAlpha = 0.6;
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    let prevLon = null;
    for (let i = 0; i < n; i++) {
      const lat = lla[i * 3], lon = lla[i * 3 + 1];
      const [x, y] = this._project(lat, lon, w, h);
      if (prevLon === null || Math.abs(lon - prevLon) > 180) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
      prevLon = lon;
    }
    ctx.stroke();
    ctx.globalAlpha = 1;
  }

  /** Circle of ground visibility for the selected satellite. */
  _drawFootprint(ctx, w, h, state) {
    const i = state.selectionIndex;
    const { lla } = state.frame;
    const lat0 = lla[i * 3] * DEG, lon0 = lla[i * 3 + 1] * DEG;
    const alt = lla[i * 3 + 2];
    if (!(alt > 0)) return;
    const central = Math.acos(EARTH_RADIUS_KM / (EARTH_RADIUS_KM + alt));

    ctx.strokeStyle = this.palette.meo;
    ctx.globalAlpha = 0.45;
    ctx.lineWidth = 1;
    ctx.beginPath();
    let prevLon = null;
    for (let b = 0; b <= 360; b += 3) {
      const brg = b * DEG;
      const lat = Math.asin(Math.sin(lat0) * Math.cos(central)
        + Math.cos(lat0) * Math.sin(central) * Math.cos(brg));
      const lon = lon0 + Math.atan2(
        Math.sin(brg) * Math.sin(central) * Math.cos(lat0),
        Math.cos(central) - Math.sin(lat0) * Math.sin(lat));
      let lonDeg = ((lon / DEG + 540) % 360) - 180;
      const [x, y] = this._project(lat / DEG, lonDeg, w, h);
      if (prevLon === null || Math.abs(lonDeg - prevLon) > 180) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
      prevLon = lonDeg;
    }
    ctx.stroke();
    ctx.globalAlpha = 1;
  }

  _drawObserver(ctx, w, h, obs) {
    const [x, y] = this._project(obs.lat, obs.lon, w, h);
    ctx.strokeStyle = this.palette.meo;
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(x - 5, y); ctx.lineTo(x + 5, y);
    ctx.moveTo(x, y - 5); ctx.lineTo(x, y + 5);
    ctx.stroke();
  }
}

// ===========================================================================
//  Sky dome -- polar az/el plot
// ===========================================================================

export class SkyDome {
  constructor(canvas) {
    this.canvas = canvas;
    this.palette = PALETTE;
    this.onPick = null;
    canvas.addEventListener('click', (e) => this._handleClick(e));
  }

  setPalette(p) { this.palette = p; }

  _geometry(w, h) {
    const cx = w / 2, cy = h / 2;
    const radius = Math.min(w, h) / 2 - 22;
    return { cx, cy, radius };
  }

  /** Az/el to screen. North up, east right, zenith at the centre. */
  _project(az, el, g) {
    const r = g.radius * (1 - Math.max(0, Math.min(90, el)) / 90);
    const a = az * DEG;
    return [g.cx + r * Math.sin(a), g.cy - r * Math.cos(a)];
  }

  _handleClick(e) {
    // Live frame, not a snapshot -- see the note in WorldMap._handleClick.
    const frame = this.state?.frame;
    if (!this.onPick || !frame || !frame.flags.length) return;
    const rect = this.canvas.getBoundingClientRect();
    const g = this._geometry(rect.width, rect.height);
    const px = e.clientX - rect.left, py = e.clientY - rect.top;
    const { look, flags } = frame;
    let best = -1, bestD = 900;
    for (let i = 0; i < flags.length; i++) {
      if (!(flags[i] & F_ABOVE)) continue;
      if (this.state.mask && !this.state.mask[i]) continue;
      const [x, y] = this._project(look[i * 3], look[i * 3 + 1], g);
      const d = (x - px) ** 2 + (y - py) ** 2;
      if (d < bestD) { bestD = d; best = i; }
    }
    if (best >= 0) this.onPick(best);
  }

  draw(state) {
    const { ctx, w, h } = fit(this.canvas);
    const P = this.palette;
    const g = this._geometry(w, h);
    this.state = state;

    ctx.fillStyle = P.void;
    ctx.fillRect(0, 0, w, h);

    // Elevation rings at 30 and 60 degrees, plus the horizon.
    ctx.strokeStyle = P.line;
    ctx.lineWidth = 1;
    for (const el of [0, 30, 60]) {
      ctx.beginPath();
      ctx.arc(g.cx, g.cy, g.radius * (1 - el / 90), 0, Math.PI * 2);
      ctx.stroke();
    }
    // Cardinal spokes.
    ctx.beginPath();
    for (let az = 0; az < 360; az += 45) {
      const [x, y] = this._project(az, 0, g);
      ctx.moveTo(g.cx, g.cy); ctx.lineTo(x, y);
    }
    ctx.stroke();

    ctx.fillStyle = P.muted;
    ctx.font = '600 10px ui-monospace, "JetBrains Mono", monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (const [az, label] of [[0, 'N'], [90, 'E'], [180, 'S'], [270, 'W']]) {
      const [x, y] = this._project(az, -7, g);
      ctx.fillText(label, x, y);
    }
    ctx.fillStyle = P.muted;
    ctx.font = '9px ui-monospace, "JetBrains Mono", monospace';
    ctx.fillText('60', g.cx, g.cy - g.radius * (1 - 60 / 90) - 6);
    ctx.fillText('30', g.cx, g.cy - g.radius * (1 - 30 / 90) - 6);

    if (!state.frame) return;

    // The pass arc for the selection, with a direction-of-motion arrow.
    if (state.passArc) this._drawArc(ctx, g, state.passArc);

    const { look, flags } = state.frame;
    const regimes = state.meta.regime;
    for (let i = 0; i < flags.length; i++) {
      if (!(flags[i] & F_ABOVE)) continue;
      if (state.mask && !state.mask[i]) continue;
      const [x, y] = this._project(look[i * 3], look[i * 3 + 1], g);
      const sunlit = (flags[i] & F_SUNLIT) !== 0;
      ctx.fillStyle = sunlit ? P[REGIME_KEYS[regimes[i]]] : P.eclipsed;
      ctx.globalAlpha = sunlit ? 1 : 0.6;
      ctx.beginPath();
      ctx.arc(x, y, sunlit ? 2.6 : 1.8, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    if (state.selectionIndex >= 0 && (flags[state.selectionIndex] & F_ABOVE)) {
      const i = state.selectionIndex;
      const [x, y] = this._project(look[i * 3], look[i * 3 + 1], g);
      ctx.strokeStyle = P.text;
      ctx.lineWidth = 1.4;
      ctx.beginPath(); ctx.arc(x, y, 7, 0, Math.PI * 2); ctx.stroke();
      ctx.fillStyle = P.text;
      ctx.font = '10px ui-monospace, "JetBrains Mono", monospace';
      ctx.textAlign = 'left';
      ctx.fillText(state.selectionName || '', x + 10, y);
    }
  }

  _drawArc(ctx, g, arc) {
    const n = arc.length / 2;
    ctx.strokeStyle = this.palette.sunlit;
    ctx.globalAlpha = 0.55;
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    let started = false;
    for (let i = 0; i < n; i++) {
      const el = arc[i * 2 + 1];
      if (el < 0) { started = false; continue; }
      const [x, y] = this._project(arc[i * 2], el, g);
      if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
    }
    ctx.stroke();

    // Direction of motion: an arrowhead two thirds of the way along.
    const i0 = Math.floor(n * 0.62), i1 = Math.min(n - 1, i0 + 2);
    if (arc[i0 * 2 + 1] > 0 && arc[i1 * 2 + 1] > 0) {
      const [x0, y0] = this._project(arc[i0 * 2], arc[i0 * 2 + 1], g);
      const [x1, y1] = this._project(arc[i1 * 2], arc[i1 * 2 + 1], g);
      const a = Math.atan2(y1 - y0, x1 - x0);
      ctx.globalAlpha = 0.9;
      ctx.fillStyle = this.palette.sunlit;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x1 - 7 * Math.cos(a - 0.4), y1 - 7 * Math.sin(a - 0.4));
      ctx.lineTo(x1 - 7 * Math.cos(a + 0.4), y1 - 7 * Math.sin(a + 0.4));
      ctx.closePath(); ctx.fill();
    }
    ctx.globalAlpha = 1;
  }
}

// ===========================================================================
//  Pass timeline -- Gantt
// ===========================================================================

export class PassTimeline {
  constructor(canvas) {
    this.canvas = canvas;
    this.palette = PALETTE;
    this.passes = [];
    this.hours = 24;
    this.onPick = null;
    canvas.addEventListener('click', (e) => this._handleClick(e));
  }

  setPalette(p) { this.palette = p; }
  setPasses(passes, hours) { this.passes = passes || []; this.hours = hours || 24; }

  _handleClick(e) {
    if (!this.onPick || !this._rows) return;
    const rect = this.canvas.getBoundingClientRect();
    const y = e.clientY - rect.top;
    const row = Math.floor((y - 18) / 13);
    if (row >= 0 && row < this._rows.length) this.onPick(this._rows[row]);
  }

  draw(nowMs) {
    const { ctx, w, h } = fit(this.canvas);
    const P = this.palette;
    ctx.fillStyle = P.void;
    ctx.fillRect(0, 0, w, h);

    const t0 = nowMs;
    const t1 = nowMs + this.hours * 3600000;
    const left = 96;
    const plotW = w - left - 8;
    const xOf = (ms) => left + ((ms - t0) / (t1 - t0)) * plotW;

    // Hour grid.
    ctx.strokeStyle = P.line;
    ctx.lineWidth = 0.5;
    ctx.fillStyle = P.muted;
    ctx.font = '9px ui-monospace, "JetBrains Mono", monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    const stepH = this.hours <= 12 ? 2 : this.hours <= 30 ? 4 : 12;
    const first = new Date(t0);
    first.setUTCMinutes(0, 0, 0);
    for (let t = first.getTime(); t <= t1; t += stepH * 3600000) {
      if (t < t0) continue;
      const x = xOf(t);
      ctx.beginPath(); ctx.moveTo(x, 14); ctx.lineTo(x, h); ctx.stroke();
      ctx.fillText(new Date(t).toISOString().slice(11, 16), x, 2);
    }

    const rows = this.passes.slice(0, Math.floor((h - 20) / 13));
    this._rows = rows;
    ctx.textBaseline = 'middle';

    rows.forEach((p, i) => {
      const y = 18 + i * 13 + 6;
      const aos = Date.parse(p.aos_utc);
      const los = Date.parse(p.los_utc);
      const x0 = Math.max(left, xOf(aos));
      const x1 = Math.min(left + plotW, xOf(los));

      ctx.fillStyle = P.muted;
      ctx.textAlign = 'left';
      ctx.font = '10px ui-monospace, "JetBrains Mono", monospace';
      const name = (p.name || '').slice(0, 14);
      ctx.fillText(name, 4, y);

      if (x1 <= left || x0 >= left + plotW) return;
      // Bar height encodes maximum elevation; colour encodes observability.
      const barH = 3 + (p.max_elevation_deg / 90) * 6;
      ctx.fillStyle = p.illuminated ? P.sunlit : P.eclipsed;
      ctx.globalAlpha = p.illuminated ? 0.95 : 0.7;
      ctx.fillRect(x0, y - barH / 2, Math.max(2, x1 - x0), barH);
      ctx.globalAlpha = 1;
    });

    // "Now" marker.
    ctx.strokeStyle = P.decaying;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(xOf(nowMs), 14); ctx.lineTo(xOf(nowMs), h);
    ctx.stroke();
  }
}
