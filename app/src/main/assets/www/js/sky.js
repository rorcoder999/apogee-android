/*
 * The sky dome, rebuilt for a phone.
 *
 * On the station this view is a 260 px panel in the corner of a mission-control
 * layout. On a handset it is the whole point of the app: it is the thing you
 * hold up while standing in a field, so here it is the hero, it fills the
 * width, and it is designed to be read at arm's length in the dark.
 *
 * What that changes, concretely:
 *
 *   - Targets. A fingertip covers about 9 mm; the pick radius is sized for that
 *     rather than for a cursor, and the dots are drawn large enough to aim at.
 *   - Orientation. With the compass on, the dome rotates so that what is at the
 *     top of the screen is what is in front of you. Holding a north-up chart
 *     while facing south-west is a translation exercise nobody wants to do in
 *     the cold.
 *   - Sky state. The background carries the observer's own darkness, because
 *     "is it dark enough to see anything" is the first question and it should
 *     not need reading a number.
 *
 * Plain canvas 2D, one path per class of object. There is no DOM node per
 * satellite anywhere -- at 13,000 objects that approach dies long before it
 * draws.
 */

const DEG = Math.PI / 180;
const F_OK = 1, F_SUNLIT = 2, F_ABOVE = 4;
const REGIME_VARS = ['--amber', '--cyan', '--violet', '--pink', '--faint'];

function css(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

export class SkyDome {
  constructor(canvas) {
    this.canvas = canvas;
    this.onPick = null;
    this.state = null;
    this.headingDeg = null;      // null == north up
    this.palette = null;
    this.dirty = true;
    this._bindTouch();
  }

  refreshPalette() {
    this._monoFont = null;
    this.dirty = true;
    this.palette = {
      regime: REGIME_VARS.map(css),
      text: css('--text'),
      dim: css('--dim'),
      faint: css('--faint'),
      line: css('--line'),
      sunlit: css('--sunlit'),
      eclipsed: css('--eclipsed'),
      amber: css('--amber'),
      cyan: css('--cyan'),
      surf: css('--surf-1'),
    };
  }

  setHeading(deg) {
    if (deg !== this.headingDeg) this.dirty = true;
    this.headingDeg = deg;
  }

  _bindTouch() {
    // pointerup rather than click: a click that follows a scroll gesture on the
    // page below would otherwise select whatever happened to be under the
    // finger when it lifted.
    let downX = 0, downY = 0, downT = 0;
    this.canvas.addEventListener('pointerdown', (e) => {
      downX = e.clientX; downY = e.clientY; downT = performance.now();
    });
    this.canvas.addEventListener('pointerup', (e) => {
      const moved = Math.hypot(e.clientX - downX, e.clientY - downY);
      if (moved > 12 || performance.now() - downT > 700) return;
      this._pick(e.clientX, e.clientY);
    });
  }

  _geometry(w, h) {
    // Leave room at the rim for the cardinal letters without shrinking the
    // usable dome on a narrow phone. Clamped above zero because the first draw
    // can land before layout has given the canvas a size, and a negative radius
    // is a thrown exception rather than an empty dome.
    const radius = Math.max(1, Math.min(w, h) / 2 - 26);
    return { cx: w / 2, cy: h / 2, radius };
  }

  /** Az/el to screen. Zenith at the centre; the rim is the horizon. */
  _project(az, el, g) {
    const r = g.radius * (1 - Math.max(0, Math.min(90, el)) / 90);
    const a = (az - (this.headingDeg || 0)) * DEG;
    return [g.cx + r * Math.sin(a), g.cy - r * Math.cos(a)];
  }

  _pick(clientX, clientY) {
    // Read the frame live rather than from a snapshot taken during draw():
    // worker frames arrive on transferred buffers that are handed back for
    // reuse, so a frame captured one render ago may already be detached.
    const st = this.state;
    const frame = st && st.frame;
    if (!this.onPick || !frame || !frame.flags.length) return;
    const rect = this.canvas.getBoundingClientRect();
    const g = this._geometry(rect.width, rect.height);
    const px = clientX - rect.left, py = clientY - rect.top;

    // The sun and the moon are pickable too, and they win ties: they are the
    // two largest things on the dome and the two whose details decide whether
    // any of the rest is observable.
    if (this.onPickBody) {
      const bodies = [
        ['sun', st.sunAz, st.sunElevationDeg],
        ['moon', st.moonAz, st.moonElevationDeg],
      ];
      for (const [name, az, el] of bodies) {
        if (az === undefined || el === undefined || el === null || el < 0) continue;
        const [bx, by] = this._project(az, el, g);
        if ((bx - px) ** 2 + (by - py) ** 2 < 26 * 26) {
          this.onPickBody(name);
          return;
        }
      }
    }

    const { look, flags } = frame;
    let best = -1, bestD = 34 * 34;      // ~9 mm at typical phone density
    for (let i = 0; i < flags.length; i++) {
      if (!(flags[i] & F_ABOVE)) continue;
      if (st.mask && !st.mask[i]) continue;
      const [x, y] = this._project(look[i * 3], look[i * 3 + 1], g);
      const d = (x - px) ** 2 + (y - py) ** 2;
      if (d < bestD) { bestD = d; best = i; }
    }
    if (best >= 0) this.onPick(best);
  }

  draw(state) {
    const canvas = this.canvas;
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    const w = Math.max(1, canvas.clientWidth);
    const h = Math.max(1, canvas.clientHeight);
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (!this.palette) this.refreshPalette();
    this.dirty = false;
    const P = this.palette;
    const g = this._geometry(w, h);
    this.state = state;

    ctx.clearRect(0, 0, w, h);
    this._drawSkyDisc(ctx, g, state);
    this._drawGrid(ctx, g, P);

    this._drawRose(ctx, g, P);
    if (state.gnss) this._drawGnss(ctx, g, state, P);
    if (state.passArc) this._drawArc(ctx, g, state.passArc, P);
    if (state.frame) {
      // Moon first: at new moon the two coincide almost exactly, and it is
      // the sun that decides whether any of this is observable, so the sun is
      // the one that must stay visible.
      this._drawMoon(ctx, g, state, P);
      this._drawSun(ctx, g, state, P);
      this._drawSatellites(ctx, g, state, P);
      this._drawSelection(ctx, g, state, P);
    }
    this._drawCardinals(ctx, g, P);
    this._drawAim(ctx, g, state, P);
  }

  /**
   * Where the phone is actually pointing.
   *
   * The rotation vector already gives pitch alongside the heading, and pitch is
   * exactly the missing half of an aiming device: heading says which way you
   * are facing, pitch says how far up you are tilted. Together they place a
   * crosshair on the dome, so finding a satellite becomes "move the phone until
   * the crosshair sits on the dot" rather than "work out where 47 degrees
   * elevation on a bearing of 210 is, in the dark".
   *
   * Only drawn with the compass on, because a crosshair on a north-up chart
   * would be pointing at nothing in particular.
   */
  _drawAim(ctx, g, state, P) {
    if (this.headingDeg === null || state.aimElevation === undefined
      || state.aimElevation === null) return;
    const el = state.aimElevation;
    if (el < -5) return;                    // pointing at the ground
    // The aim is always straight up the screen once the dome is heading-up, so
    // the azimuth term cancels and only the elevation places it.
    const r = g.radius * (1 - Math.max(0, Math.min(90, el)) / 90);
    const x = g.cx;
    const y = g.cy - r;

    ctx.save();
    ctx.strokeStyle = P.cyan || '#4FD1E0';
    ctx.globalAlpha = 0.85;
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.arc(x, y, 16, 0, Math.PI * 2);
    ctx.stroke();
    ctx.globalAlpha = 0.55;
    ctx.beginPath();
    ctx.moveTo(x - 24, y); ctx.lineTo(x - 8, y);
    ctx.moveTo(x + 8, y); ctx.lineTo(x + 24, y);
    ctx.moveTo(x, y - 24); ctx.lineTo(x, y - 8);
    ctx.moveTo(x, y + 8); ctx.lineTo(x, y + 24);
    ctx.stroke();
    ctx.globalAlpha = 0.9;
    ctx.fillStyle = P.cyan || '#4FD1E0';
    ctx.beginPath();
    ctx.arc(x, y, 2, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  /**
   * The disc itself, tinted by how dark the observer's sky is.
   *
   * Daylight, civil twilight and full darkness are visibly different states,
   * and which one you are in decides whether any of this is worth going
   * outside for. Encoding it in the background means the answer is present
   * without anyone having to read a sun elevation.
   */
  _drawSkyDisc(ctx, g, state) {
    const sunEl = state.sunElevationDeg;
    let inner, outer;
    if (sunEl === undefined || sunEl === null) {
      inner = '#05080C'; outer = '#020406';
    } else if (sunEl > 0) {
      inner = '#12212F'; outer = '#0A1520';          // daylight
    } else if (sunEl > -6) {
      inner = '#0D1622'; outer = '#070C14';          // civil twilight
    } else if (sunEl > -18) {
      inner = '#070C14'; outer = '#03060A';          // nautical/astronomical
    } else {
      inner = '#04060A'; outer = '#010203';          // properly dark
    }
    const grad = ctx.createRadialGradient(g.cx, g.cy, 0, g.cx, g.cy, g.radius);
    grad.addColorStop(0, inner);
    grad.addColorStop(1, outer);
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(g.cx, g.cy, g.radius, 0, Math.PI * 2);
    ctx.fill();
  }

  _drawGrid(ctx, g, P) {
    ctx.strokeStyle = P.line;
    ctx.lineWidth = 1;
    for (const el of [30, 60]) {
      ctx.beginPath();
      ctx.arc(g.cx, g.cy, g.radius * (1 - el / 90), 0, Math.PI * 2);
      ctx.stroke();
    }
    // The horizon gets its own weight: it is the boundary that matters.
    ctx.strokeStyle = P.dim;
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.arc(g.cx, g.cy, g.radius, 0, Math.PI * 2);
    ctx.stroke();

    ctx.strokeStyle = P.line;
    ctx.lineWidth = 0.8;
    ctx.beginPath();
    for (let az = 0; az < 360; az += 45) {
      const [x, y] = this._project(az, 0, g);
      ctx.moveTo(g.cx, g.cy);
      ctx.lineTo(x, y);
    }
    ctx.stroke();

    ctx.fillStyle = P.faint;
    // Resolved once. getComputedStyle forces a style flush, and doing that
    // inside a draw that runs every frame is a self-inflicted wound.
    if (!this._monoFont) {
      const mono = getComputedStyle(document.body).getPropertyValue('--mono');
      this._monoFont = `500 10px ${mono || 'monospace'}`;
    }
    ctx.font = this._monoFont;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('60°', g.cx, g.cy - g.radius * (1 - 60 / 90) - 8);
    ctx.fillText('30°', g.cx, g.cy - g.radius * (1 - 30 / 90) - 8);
  }

  _drawCardinals(ctx, g, P) {
    const labels = [[0, 'N'], [90, 'E'], [180, 'S'], [270, 'W']];
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (const [az, label] of labels) {
      const [x, y] = this._project(az, -13, g);
      ctx.fillStyle = label === 'N' ? P.amber : P.dim;
      ctx.font = `700 ${label === 'N' ? 15 : 13}px ${'system-ui, sans-serif'}`;
      ctx.fillText(label, x, y);
    }
  }

  _drawSun(ctx, g, state, P) {
    if (!state.sunAz && state.sunAz !== 0) return;
    const el = state.sunElevationDeg;
    if (el === undefined || el === null || el < -12) return;
    const [x, y] = this._project(state.sunAz, Math.max(el, 0), g);
    ctx.save();
    ctx.globalAlpha = el < 0 ? 0.35 : 0.85;
    ctx.fillStyle = P.sunlit;
    ctx.beginPath();
    ctx.arc(x, y, 7, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = el < 0 ? 0.10 : 0.18;
    ctx.beginPath();
    ctx.arc(x, y, 18, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  /**
   * The Moon, drawn with its actual phase.
   *
   * A disc with the unlit part masked off: a gibbous moon low in the south is
   * the difference between a good night and a wasted one, and drawing it as a
   * plain circle would hide exactly the fact that matters.
   */
  /**
   * The compass rose: a ring of ticks that turns with the phone.
   *
   * With heading-up on, the cardinal letters alone leave you unsure whether the
   * dome is tracking or has quietly stuck -- everything else on screen moves so
   * slowly. A graduated ring makes the rotation continuous and legible, and the
   * degree ticks give the heading a scale rather than a single number.
   */
  _drawRose(ctx, g, P) {
    if (this.headingDeg === null) return;
    const rOuter = g.radius + 13;
    ctx.save();
    ctx.lineWidth = 1;
    for (let az = 0; az < 360; az += 5) {
      const major = az % 30 === 0;
      const [x1, y1] = this._polar(az, rOuter - (major ? 8 : 4), g);
      const [x2, y2] = this._polar(az, rOuter, g);
      ctx.strokeStyle = major ? P.dim : P.line;
      ctx.globalAlpha = major ? 0.9 : 0.55;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
    }
    // The heading marker is fixed to the screen, not to the rose: it marks
    // where the phone is pointing, which is straight up the display.
    ctx.globalAlpha = 1;
    ctx.fillStyle = P.amber;
    ctx.beginPath();
    ctx.moveTo(g.cx, g.cy - rOuter - 2);
    ctx.lineTo(g.cx - 5, g.cy - rOuter - 11);
    ctx.lineTo(g.cx + 5, g.cy - rOuter - 11);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  /** Screen position at a bearing and a pixel radius, honouring the heading. */
  _polar(az, radiusPx, g) {
    const a = (az - (this.headingDeg || 0)) * DEG;
    return [g.cx + radiusPx * Math.sin(a), g.cy - radiusPx * Math.cos(a)];
  }

  /**
   * What the phone's own receiver hears, drawn as hollow rings.
   *
   * Hollow so they never read as another satellite: these are *measurements*,
   * the only ones on the dome, and everything else is a prediction from an
   * element set. Ring size carries signal strength, and a satellite actually
   * used in the position fix gets a filled centre.
   */
  _drawGnss(ctx, g, state, P) {
    const sats = state.gnss.satellites || [];
    ctx.save();
    for (const sv of sats) {
      if (!(sv.el > 0)) continue;
      const [x, y] = this._project(sv.az, sv.el, g);
      // 15 dB-Hz is noise, 45 is a clear sky. Map that span onto the ring.
      const strength = Math.max(0, Math.min(1, (sv.cn0 - 15) / 30));
      const r = 5 + strength * 5;
      ctx.strokeStyle = sv.used ? P.cyan || '#4FD1E0' : P.dim;
      ctx.globalAlpha = sv.used ? 0.95 : 0.45;
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.stroke();
      if (sv.used) {
        ctx.globalAlpha = 0.85;
        ctx.fillStyle = P.cyan || '#4FD1E0';
        ctx.beginPath();
        ctx.arc(x, y, 1.8, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.restore();
  }

  _drawMoon(ctx, g, state, P) {
    const el = state.moonElevationDeg;
    if (el === undefined || el === null || el < -2) return;
    const [x, y] = this._project(state.moonAz, Math.max(el, 0), g);
    const r = 9;
    const phase = state.moonPhase === undefined ? 1 : state.moonPhase;

    ctx.save();
    // The unlit disc first, so a crescent still reads as a moon rather than as
    // a stray dot.
    ctx.globalAlpha = 0.22;
    ctx.fillStyle = P.dim;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();

    ctx.globalAlpha = 0.92;
    ctx.fillStyle = '#E8ECF2';
    ctx.beginPath();
    if (phase >= 0.995) {
      ctx.arc(x, y, r, 0, Math.PI * 2);
    } else {
      // Half the outline is the limb; the other half is the terminator, a
      // semi-ellipse whose semi-axis is r·|2f − 1|. At new and at full that
      // axis is the full radius, and the *sweep direction* is the only thing
      // that distinguishes the two: a crescent needs the terminator to curve
      // back into the limb and cancel it, a gibbous needs it to bulge away and
      // complete the disc. Getting that flag the wrong way round drew every
      // new moon as a full one -- a bright white disc labelled 0%.
      const k = (phase - 0.5) * 2;      // -1 at new, 0 at quarter, +1 at full
      const crescent = k < 0;
      ctx.arc(x, y, r, -Math.PI / 2, Math.PI / 2, false);
      ctx.ellipse(x, y, Math.abs(k) * r, r, 0, Math.PI / 2, -Math.PI / 2, crescent);
    }
    ctx.closePath();
    ctx.fill();

    ctx.globalAlpha = 0.30;
    ctx.strokeStyle = P.dim;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  _drawSatellites(ctx, g, state, P) {
    const { look, flags } = state.frame;
    const regimes = state.meta.regime;
    // Eclipsed objects first so a sunlit one is never hidden behind a dim one.
    for (const pass of [0, 1]) {
      for (let i = 0; i < flags.length; i++) {
        if (!(flags[i] & F_ABOVE)) continue;
        if (state.mask && !state.mask[i]) continue;
        const sunlit = (flags[i] & F_SUNLIT) !== 0;
        if ((pass === 0) === sunlit) continue;
        const [x, y] = this._project(look[i * 3], look[i * 3 + 1], g);
        if (sunlit) {
          ctx.fillStyle = P.regime[regimes[i]] || P.dim;
          ctx.globalAlpha = 1;
          ctx.beginPath();
          ctx.arc(x, y, 3.4, 0, Math.PI * 2);
          ctx.fill();
          // A soft halo: at 3 px a dot on a black field is easy to lose, and
          // the halo is also what makes a crowded shell read as crowded.
          ctx.globalAlpha = 0.16;
          ctx.beginPath();
          ctx.arc(x, y, 8, 0, Math.PI * 2);
          ctx.fill();
        } else {
          ctx.globalAlpha = 0.75;
          ctx.fillStyle = P.eclipsed;
          ctx.beginPath();
          ctx.arc(x, y, 2.4, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }
    ctx.globalAlpha = 1;
  }

  _drawSelection(ctx, g, state, P) {
    const i = state.selectionIndex;
    if (i < 0 || !(state.frame.flags[i] & F_ABOVE)) return;
    const look = state.frame.look;
    const [x, y] = this._project(look[i * 3], look[i * 3 + 1], g);

    ctx.strokeStyle = P.text;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.arc(x, y, 12, 0, Math.PI * 2);
    ctx.stroke();
    // Reticle ticks, so the selection is findable at a glance even when the
    // dot itself is inside a cluster.
    ctx.beginPath();
    for (const a of [0, 90, 180, 270]) {
      const rad = a * DEG;
      ctx.moveTo(x + 14 * Math.sin(rad), y - 14 * Math.cos(rad));
      ctx.lineTo(x + 20 * Math.sin(rad), y - 20 * Math.cos(rad));
    }
    ctx.stroke();

    const name = state.selectionName || '';
    if (!name) return;
    ctx.font = '600 12px system-ui, sans-serif';
    const tw = ctx.measureText(name).width;
    // Flip the label to the other side rather than let it run off the dome.
    const left = x + 26 + tw > this.canvas.clientWidth - 8;
    const lx = left ? x - 26 - tw : x + 26;
    ctx.fillStyle = 'rgba(0,0,0,0.55)';
    ctx.fillRect(lx - 5, y - 10, tw + 10, 20);
    ctx.fillStyle = P.text;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(name, lx, y);
  }

  _drawArc(ctx, g, arc, P) {
    const n = arc.length / 2;
    ctx.save();
    ctx.strokeStyle = P.sunlit;
    ctx.globalAlpha = 0.5;
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';
    ctx.beginPath();
    let started = false;
    for (let i = 0; i < n; i++) {
      const el = arc[i * 2 + 1];
      if (el < 0) { started = false; continue; }
      const [x, y] = this._project(arc[i * 2], el, g);
      if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
    }
    ctx.stroke();

    // Direction of motion, two thirds of the way along.
    const i0 = Math.floor(n * 0.62), i1 = Math.min(n - 1, i0 + 2);
    if (arc[i0 * 2 + 1] > 0 && arc[i1 * 2 + 1] > 0) {
      const [x0, y0] = this._project(arc[i0 * 2], arc[i0 * 2 + 1], g);
      const [x1, y1] = this._project(arc[i1 * 2], arc[i1 * 2 + 1], g);
      const a = Math.atan2(y1 - y0, x1 - x0);
      ctx.globalAlpha = 0.9;
      ctx.fillStyle = P.sunlit;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x1 - 9 * Math.cos(a - 0.42), y1 - 9 * Math.sin(a - 0.42));
      ctx.lineTo(x1 - 9 * Math.cos(a + 0.42), y1 - 9 * Math.sin(a + 0.42));
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
  }
}

/**
 * Elevation against time for one pass, as an SVG.
 *
 * The arc beside a list row says which way it goes; this says how it climbs.
 * A pass that hangs at 40 degrees for four minutes and one that spikes through
 * 40 on its way to the zenith are different observing propositions and share
 * every number in the table.
 */
export function drawPassProfile(svg, arc, pass) {
  const w = 300, h = 90, padL = 4, padB = 16;
  const n = arc.length / 2;
  const pts = [];
  for (let i = 0; i < n; i++) {
    const el = arc[i * 2 + 1];
    const x = padL + (i / (n - 1)) * (w - padL * 2);
    const y = (h - padB) - (Math.max(0, el) / 90) * (h - padB - 6);
    pts.push(`${x.toFixed(1)},${y.toFixed(1)}`);
  }
  const grid = [30, 60].map((el) => {
    const y = (h - padB) - (el / 90) * (h - padB - 6);
    return `<line x1="${padL}" y1="${y}" x2="${w - padL}" y2="${y}"
      stroke="var(--line)" stroke-width="0.6"/>
      <text x="${padL + 2}" y="${y - 2}" font-size="7"
        fill="var(--faint)">${el}°</text>`;
  }).join('');
  const colour = pass && pass.illuminated ? 'var(--sunlit)' : 'var(--dim)';
  svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
  svg.innerHTML = `${grid}
    <line x1="${padL}" y1="${h - padB}" x2="${w - padL}" y2="${h - padB}"
      stroke="var(--dim)" stroke-width="1"/>
    <polyline points="${pts.join(' ')}" fill="none" stroke="${colour}"
      stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
    <text x="${padL}" y="${h - 4}" font-size="8" fill="var(--faint)">rise</text>
    <text x="${w - padL}" y="${h - 4}" font-size="8" fill="var(--faint)"
      text-anchor="end">set</text>`;
}

/**
 * The little arc drawn beside a row in the pass list.
 *
 * Shape carries information that four numbers do not: a pass that crawls along
 * the northern horizon and one that goes straight overhead can share an AOS,
 * a duration and a maximum elevation, and they are not the same event.
 */
export function drawRowArc(svg, pass) {
  const w = 46, h = 30;
  const cx = w / 2, cy = h - 2, r = h - 4;
  const parts = [];
  parts.push(`<path d="M${cx - r} ${cy} A ${r} ${r} 0 0 1 ${cx + r} ${cy}"
    fill="none" stroke="var(--line)" stroke-width="1"/>`);

  // Azimuth spread across the pass, mapped to the half-dome, with elevation as
  // height. Three points is enough to distinguish the shapes that matter.
  const span = ((pass.los_az - pass.aos_az + 540) % 360) - 180;
  const t = (frac) => {
    const az = pass.aos_az + span * frac;
    const el = frac === 0 || frac === 1 ? 0 : pass.max_el;
    const x = cx + r * Math.sin(((az - pass.tca_az) * Math.PI) / 180) * 0.9;
    const y = cy - (r * el) / 90 - (frac === 0 || frac === 1 ? 0 : 0);
    return [x, y];
  };
  const [x0, y0] = t(0), [x1, y1] = t(0.5), [x2, y2] = t(1);
  const colour = pass.illuminated ? 'var(--sunlit)' : 'var(--dim)';
  parts.push(`<path d="M${x0.toFixed(1)} ${y0.toFixed(1)}
    Q ${x1.toFixed(1)} ${(y1 * 2 - cy).toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}"
    fill="none" stroke="${colour}" stroke-width="1.8" stroke-linecap="round"/>`);
  parts.push(`<circle cx="${x1.toFixed(1)}" cy="${y1.toFixed(1)}" r="2"
    fill="${colour}"/>`);
  svg.innerHTML = parts.join('');
}
