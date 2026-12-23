/* NEON FAUNA / anomaly
 *
 * An optional overlay: two things the "Visit" might have left in the caldera. Both are SPECULATIVE
 * mechanisms (推測機制) and OFF by default; they never kill anyone and change no movement, collision,
 * breeding or ecology rule, only add a small local modifier.
 *
 *   GRAVITY PATCH (蚊子斑)  a round patch of ground. Inside it an individual sinks a little and walks
 *                          slower (smooth falloff, centre strongest); agents bend their path a little
 *                          around it. Rings contract inward on the ground.
 *   RELICS (遺物)           three objects of no known purpose. A creature within reach triggers one:
 *                          the chemical source (CHEM_FLUX) rises for ~25 s, then falls below normal for
 *                          ~45 s (the hidden side effect), then settles. Each relic then rests for 120 s.
 *
 * Hooks (all optional): sketch.js movement + body height, population.js movement + body height,
 * ecology.js chemFlux(). NF_ANOM.set(false) is called by "reset environment".
 */
(() => {
  'use strict';
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const sstep = t => { t = clamp(t, 0, 1); return t * t * (3 - 2 * t); };

  const ZONE_ANGLE = 0.9, ZONE_DIST = 250, ZONE_R = 100;      /* placed relative to the vent, so it moves with the map */
  const A = { on: false, fade: 0, t: 0, fx: [], relics: [], pulse: null, zone: null };
  const SLOW = 0.5, SINK = 7;
  const $ = id => document.getElementById(id);

  function layout() {
    if (typeof vent === 'undefined' || !vent) return false;
    const c = (d, a) => ({ x: vent.x + Math.cos(a) * d, z: vent.z + Math.sin(a) * d });
    A.zone = Object.assign(c(ZONE_DIST, ZONE_ANGLE), { r: ZONE_R, a: ZONE_ANGLE });
    const rim = { x: A.zone.x + Math.cos(ZONE_ANGLE + 1.5) * ZONE_R * 0.55, z: A.zone.z + Math.sin(ZONE_ANGLE + 1.5) * ZONE_R * 0.55 };
    A.relics = [
      Object.assign(rim, { kind: 'can', rest: 0, spin: 0.4 }),
      Object.assign(c(185, ZONE_ANGLE + 1.0), { kind: 'cell', rest: 0, spin: 1.9 }),
      Object.assign(c(400, ZONE_ANGLE - 1.7), { kind: 'shard', rest: 0, spin: 3.3 })
    ];
    return true;
  }

  /* strength of the patch at a point, 0 outside, 1 at the centre */
  function s(x, z) {
    if (!A.on || !A.zone) return 0;
    return sstep(1 - Math.hypot(x - A.zone.x, z - A.zone.z) / A.zone.r) * A.fade;
  }
  const k = (x, z) => 1 - SLOW * s(x, z);               /* walking speed factor */
  const sink = (x, z) => SINK * s(x, z);                 /* body drops this many units */
  /* mild path bend for agents: blend the heading with "away from the centre" near the patch */
  function steer(x, z, angle) {
    if (!A.on || !A.zone) return angle;
    const dx = x - A.zone.x, dz = z - A.zone.z, d = Math.hypot(dx, dz);
    const w = 0.4 * sstep(1 - d / (A.zone.r * 1.35)) * A.fade;
    if (w <= 0.001) return angle;
    const hx = Math.cos(angle) * (1 - w) + dx / (d || 1) * w, hz = Math.sin(angle) * (1 - w) + dz / (d || 1) * w;
    return Math.atan2(hz, hx);
  }
  /* multiplier on CHEM_FLUX from the relic pulse: up, then below normal, then back */
  function flux() {
    const p = A.pulse; if (!A.on || !p) return 1;
    const t = p.t;
    if (t < 25) return 1 + 0.45 * Math.sin(Math.min(1, t / 4) * Math.PI / 2);
    if (t < 70) return 1 - 0.35 * sstep((t - 25) / 6) * (1 - sstep((t - 55) / 15));
    return 1;
  }

  function note(msg) { try { if (typeof logTerminal === 'function') logTerminal(msg, 'sys'); } catch (_) { /* optional */ } }
  function trigger(i) {
    const r = A.relics[i]; if (!r || r.rest > 0) return false;
    r.rest = 120; A.pulse = { t: 0, i };
    A.fx.push({ x: r.x, z: r.z, t: 0 });
    note('ANOMALY // 遺物 ' + (i + 1) + ' 有反應：化學源濃度暫時升高，之後會低於平常（推測機制）。');
    try { if (window.NF_AUDIO) window.NF_AUDIO.event('birth', { x: r.x, z: r.z }); } catch (_) { /* optional */ }
    return true;
  }

  function who() {
    const out = [];
    if (typeof cr !== 'undefined' && cr) out.push(cr);
    const P = window.NF_POP; if (P && P.agents) for (const a of P.agents) out.push(a);
    return out;
  }

  function update(dt, ts) {
    if (!A.zone && !layout()) return;
    const sdt = dt * (ts || 1);
    A.fade = clamp(A.fade + (A.on ? dt : -dt) / 0.8, 0, 1);
    A.t += dt;
    if (!A.on) return;
    if (A.pulse) { A.pulse.t += sdt; if (A.pulse.t > 75) A.pulse = null; }
    const list = who();
    for (let i = 0; i < A.relics.length; i++) {
      const r = A.relics[i];
      if (r.rest > 0) r.rest -= sdt;
      else for (const c of list) if (Math.hypot(c.x - r.x, c.z - r.z) < 58) { trigger(i); break; }
    }
    for (let i = A.fx.length - 1; i >= 0; i--) { A.fx[i].t += dt; if (A.fx[i].t > 2.2) A.fx.splice(i, 1); }
  }

  /* ----------------------------------------------------------------- drawing */
  const GH = (x, z) => (typeof H === 'function' ? H(x, z) : 0);
  const lift = () => (typeof terrainOn === 'function' && terrainOn() ? 1.8 : 0.8);

  function ringLine(cx, cz, r, seg, dash) {
    const o = lift();
    for (let i = 0; i < seg; i++) {
      if (dash && (i & 1)) continue;
      const a0 = i / seg * 6.2832, a1 = (i + 1) / seg * 6.2832;
      const x0 = cx + Math.cos(a0) * r, z0 = cz + Math.sin(a0) * r, x1 = cx + Math.cos(a1) * r, z1 = cz + Math.sin(a1) * r;
      vertex(x0, -o - GH(x0, z0), z0); vertex(x1, -o - GH(x1, z1), z1);
    }
  }
  function drawBox(w, h, d) {
    const x = w / 2, y = h / 2, z = d / 2;
    const f = (a, b, c, e) => { vertex(...a); vertex(...b); vertex(...c); vertex(...e); };
    beginShape(QUADS);
    f([-x, -y, -z], [x, -y, -z], [x, y, -z], [-x, y, -z]); f([-x, -y, z], [x, -y, z], [x, y, z], [-x, y, z]);
    f([-x, -y, -z], [-x, -y, z], [-x, y, z], [-x, y, -z]); f([x, -y, -z], [x, -y, z], [x, y, z], [x, y, -z]);
    f([-x, -y, -z], [x, -y, -z], [x, -y, z], [-x, -y, z]); f([-x, y, -z], [x, y, -z], [x, y, z], [-x, y, z]);
    endShape();
  }
  function draw(fd) {
    if (!A.zone || A.fade < 0.01) return;
    const Z = A.zone, f = A.fade;
    push(); noFill();
    /* contracting rings = the pull */
    for (let i = 0; i < 5; i++) {
      const ph = ((i / 5) + 1 - (A.t * 0.11) % 1) % 1;          /* 0 = centre, 1 = rim; moves inward */
      const rr = Z.r * (0.12 + 0.88 * ph), al = (46 + 110 * Math.sin(ph * Math.PI)) * f;
      stroke(255, 46, 147, al); strokeWeight(1.4);
      beginShape(LINES); ringLine(Z.x, Z.z, rr, 36, false); endShape();
    }
    stroke(255, 46, 147, 120 * f); strokeWeight(1.4);
    beginShape(LINES); ringLine(Z.x, Z.z, Z.r, 48, true); endShape();
    /* relics */
    for (const r of A.relics) {
      const rest = r.rest > 0, y = -GH(r.x, r.z) - 16 - Math.sin(A.t * 1.6 + r.spin) * 2.2;
      push(); translate(r.x, y, r.z); rotateY(A.t * 0.35 + r.spin);
      fill(10, 14, 24, 215 * f); stroke(255, 184, 0, (rest ? 80 : 210) * f); strokeWeight(1.2);
      if (r.kind === 'can') drawBox(11, 20, 11);
      else if (r.kind === 'cell') { drawBox(10, 14, 10); translate(0, -11, 0); drawBox(5, 5, 5); }
      else { rotateZ(0.35); drawBox(5, 26, 9); }
      pop();
      if (!rest) {                                                  /* faint pole to the ground: "something is here" */
        stroke(255, 184, 0, 45 * f); strokeWeight(1);
        beginShape(LINES); vertex(r.x, y + 10, r.z); vertex(r.x, -GH(r.x, r.z) - 1, r.z); endShape();
      }
    }
    for (const e of A.fx) {                                         /* relic trigger ripple */
      const t = e.t / 2.2; stroke(255, 184, 0, 200 * (1 - t) * f); strokeWeight(1.4);
      beginShape(LINES); ringLine(e.x, e.z, 14 + t * 120, 40, false); endShape();
    }
    pop();
  }

  /* ---------------------------------------------------------------------- UI */
  function setOn(v) {
    v = !!v; if (v === A.on) return;
    A.on = v; if (!v) A.pulse = null;
    paint();
    note('ANOMALY // 區域異常（推測機制）' + (v ? '開啟' : '關閉') + '。');
  }
  function paint() {
    const b = $('anomBtn'); if (b) { b.classList.toggle('is-on', A.on); b.setAttribute('aria-pressed', A.on ? 'true' : 'false'); }
    const n = $('anomNote');
    if (n) n.textContent = A.on ? '蚊子斑：進入的個體下沉、變慢。遺物：靠近會讓化學源濃度先升後降。（推測機制）' : '關閉中。開啟後加入一塊重力異常區與三件用途不明的遺物。（推測機制）';
  }
  function bind() {
    const b = $('anomBtn'); if (b) b.addEventListener('click', () => setOn(!A.on));
    paint();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind); else bind();

  window.NF_ANOM = {
    update, draw, k, sink, steer, flux, set: setOn, on: () => A.on, trigger,
    zone: () => { if (!A.zone) layout(); return A.zone; },
    relics: () => { if (!A.zone) layout(); return A.relics; },
    state: () => ({ on: A.on, fade: A.fade, pulse: A.pulse ? Object.assign({}, A.pulse) : null, flux: flux(), rest: A.relics.map(r => Math.round(r.rest)) })
  };
})();
