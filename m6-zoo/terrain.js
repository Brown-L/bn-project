/* NEON FAUNA / terrain
 *
 * A radial travertine terrace around the vent: the vent sits on the highest plateau and four
 * steps cascade outward and down to the flat floor. The height field is purely radial (distance
 * to the vent), so it is cheap to evaluate (lookup table) and every vent-centred ring has a
 * constant height. Everything that rests on the ground asks NF_TERRAIN.h(x, z).
 *
 * Coordinates follow the sketch: world y is negative upward, so the surface is at y = -h(x, z).
 *
 * Static visuals (mesh, rim blocks, boulders, mineral plates) are built once as retained
 * p5.Geometry. Add ?terrain=0 to the URL to fall back to the previous flat floor.
 */
(() => {
  'use strict';

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const sm = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
  const mixc = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

  /* terrace edges (distance to vent), drop of each step and the ramp width */
  const RB = [150, 250, 400, 540];
  const DROP = [18, 18, 13, 9];
  const W = 44;
  const RMAX = 720;
  const MESH_R = 660;

  const params = (() => { try { return new URLSearchParams(window.location.search); } catch (_) { return new URLSearchParams(''); } })();
  const T = { enabled: params.get('terrain') !== '0', RB, DROP, W, TOP: DROP.reduce((s, v) => s + v, 0) };

  /* ---------- height field (lookup table over the radial profile) ---------- */
  const STEP = 0.5;
  const LUT = new Float32Array(Math.ceil(RMAX / STEP) + 2);
  const profile = r => { let h = 0; for (let i = 0; i < RB.length; i++) h += DROP[i] * (1 - sm(RB[i] - W / 2, RB[i] + W / 2, r)); return h; };
  for (let i = 0; i < LUT.length; i++) LUT[i] = profile(i * STEP);

  const vc = () => (typeof vent !== 'undefined' && vent ? vent : { x: -268, z: -168 });

  T.hr = r => {
    if (r >= RMAX) return 0;
    const f = r / STEP, i = f | 0, t = f - i;
    return LUT[i] + (LUT[i + 1] - LUT[i]) * t;
  };
  T.h = (x, z) => {
    if (!T.enabled) return 0;
    const v = vc();
    return T.hr(Math.hypot(x - v.x, z - v.z));
  };
  T.y = (x, z) => -T.h(x, z);
  /* gradient magnitude (rise per unit run) */
  T.slope = (x, z) => {
    if (!T.enabled) return 0;
    const v = vc(), r = Math.hypot(x - v.x, z - v.z);
    return Math.abs(T.hr(r + 1) - T.hr(Math.max(0, r - 1))) / 2;
  };

  /* radial sample radii between r0 and r1: dense on ramps, sparse on plateaus */
  T.radials = (r0, r1, ramp = 6, flat = 40) => {
    const pts = [r0];
    const push = r => { if (r > pts[pts.length - 1] + 1e-6 && r < r1 - 1e-6) pts.push(r); };
    const fill = (a, b, step) => { const n = Math.max(1, Math.ceil((b - a) / step)); for (let k = 1; k < n; k++) push(a + (b - a) * k / n); };
    let cur = r0;
    for (const rb of RB) {
      const a = rb - W / 2, b = rb + W / 2;
      if (b <= r0 || a >= r1) continue;
      const s = Math.max(a, r0), e = Math.min(b, r1);
      if (s > cur) { fill(cur, s, flat); push(s); }
      fill(s, e, ramp); push(e);
      cur = e;
    }
    if (cur < r1) fill(cur, r1, flat);
    pts.push(r1);
    return pts;
  };

  /* ---------- palette ---------- */
  const TIER = [[9, 14, 28], [15, 24, 42], [13, 36, 38], [42, 36, 15], [58, 29, 20]];
  const tierColor = r => {
    const s = i => 1 - sm(RB[i] - W / 2, RB[i] + W / 2, r);
    let c = TIER[0];
    c = mixc(c, TIER[1], s(3));
    c = mixc(c, TIER[2], s(2));
    c = mixc(c, TIER[3], s(1));
    c = mixc(c, TIER[4], s(0));
    return c;
  };
  const LIGHT = (() => { const l = [-0.45, 0.8, -0.4], m = Math.hypot(...l); return l.map(v => v / m); })();

  /* ---------- retained geometry ---------- */
  let meshGeo = null, discGeo = null, propGeo = null, propEdgeGeo = null, built = false, buildFailed = false;
  const annCache = new Map();
  let gidN = 0;
  /* Retained geometry built by hand: p5's buildGeometry bakes the camera matrix into the vertices
   * when called inside a frame, so we assemble the p5.Geometry ourselves (positions in world space). */
  /* retained line geometry: pos = flat xyz, edges = [[i, j], ...], col = optional per-vertex rgba (0..1) */
  function makeLineGeo(pos, edges, col) {
    const g = new p5.Geometry();
    g.gid = 'nf_lines_' + (gidN++);
    const n = pos.length / 3;
    for (let i = 0; i < n; i++) g.vertices.push(createVector(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]));
    g.edges = edges;
    if (col) g.vertexStrokeColors = col;
    return g;
  }
  /* segments given as [x1, z1, x2, z2, ...] with end heights ys = [y1, y2, ...] (grid, arena boundary) */
  T.lines = (segs, ys) => {
    const pos = [], edges = [];
    for (let i = 0, k = 0; i < segs.length; i += 4, k += 2) {
      const a = pos.length / 3;
      pos.push(segs[i], ys[k], segs[i + 1], segs[i + 2], ys[k + 1], segs[i + 3]);
      edges.push([a, a + 1]);
    }
    return makeLineGeo(pos, edges, null);
  };
  const ringCache = new Map();
  function ringGeo(r) {
    const key = Math.round(r / 2);
    let g = ringCache.get(key);
    if (g) return g;
    const v = vc(), SEG = 96, y = -T.hr(key * 2) - 1.5, pos = [], edges = [];
    for (let s = 0; s < SEG; s++) {
      const a = s / SEG * Math.PI * 2;
      pos.push(v.x + Math.cos(a) * key * 2, y, v.z + Math.sin(a) * key * 2);
      edges.push([s, (s + 1) % SEG]);
    }
    g = makeLineGeo(pos, edges, null);
    ringCache.set(key, g);
    if (ringCache.size > 64) {
      const first = ringCache.keys().next().value, old = ringCache.get(first);
      ringCache.delete(first);
      try { freeGeometry(old); } catch (_) { /* ignore */ }
    }
    return g;
  }
  /* a vent-centred ring that follows the terrain; cached by radius (2-unit steps), no per-frame vertices */
  T.ringLine = (r, col, alpha, weight = 1.4) => {
    if (!T.enabled || !built) return;
    push();
    noFill();
    stroke(col[0], col[1], col[2], alpha);
    strokeWeight(weight);
    model(ringGeo(r));
    pop();
  };

  /* several vent-centred rings with their own colours in ONE retained geometry (cached by radii/colours) */
  const setCache = new Map();
  T.ringSet = (specs, weight = 1.4) => {
    if (!T.enabled || !built) return;
    const key = weight + '|' + specs.map(s => Math.round(s[0] / 2) + ',' + Math.round(s[1][0]) + ',' + Math.round(s[1][1]) + ',' + Math.round(s[1][2]) + ',' + Math.round(s[2])).join('|');
    let g = setCache.get(key);
    if (!g) {
      const v = vc(), SEG = 96, pos = [], edges = [], col = [];
      for (const [r0, c, a] of specs) {
        const r = Math.round(r0 / 2) * 2, y = -T.hr(r) - 1.5, base = pos.length / 3;
        for (let s = 0; s < SEG; s++) {
          const th = s / SEG * Math.PI * 2;
          pos.push(v.x + Math.cos(th) * r, y, v.z + Math.sin(th) * r);
          col.push(c[0] / 255, c[1] / 255, c[2] / 255, clamp(a, 0, 255) / 255);
          edges.push([base + s, base + (s + 1) % SEG]);
        }
      }
      g = makeLineGeo(pos, edges, col);
      setCache.set(key, g);
      if (setCache.size > 48) {
        const first = setCache.keys().next().value, old = setCache.get(first);
        setCache.delete(first);
        try { freeGeometry(old); } catch (_) { /* ignore */ }
      }
    }
    push();
    noFill();
    stroke(255);
    strokeWeight(weight);
    model(g);
    pop();
  };

  function makeGeo(pos, col) {
    const g = new p5.Geometry();
    g.gid = 'nf_terrain_' + (gidN++);
    const n = pos.length / 3;
    for (let i = 0; i < n; i++) g.vertices.push(createVector(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]));
    for (let i = 0; i < n; i += 3) g.faces.push([i, i + 1, i + 2]);
    for (let i = 0; i < n; i++) g.vertexNormals.push(createVector(0, -1, 0));
    if (col) g.vertexColors = col;
    return g;
  }

  function meshColor(r, th) {
    const base = tierColor(r);
    const sl = (T.hr(r + 1) - T.hr(Math.max(0, r - 1))) / 2;  /* dh/dr, negative outward */
    const nx = -sl * Math.cos(th), nz = -sl * Math.sin(th), ny = 1, nm = Math.hypot(nx, ny, nz);
    const lit = Math.max(0, (nx * LIGHT[0] + ny * LIGHT[1] + nz * LIGHT[2]) / nm);
    const k = 0.62 + 0.62 * lit;
    const rim = clamp(Math.abs(sl) * 5, 0, 1);              /* ramps catch a cool edge light */
    const a = r < 560 ? 255 : Math.round(255 * (1 - sm(560, MESH_R - 6, r)));
    return [Math.min(255, base[0] * k + rim * 8), Math.min(255, base[1] * k + rim * 22), Math.min(255, base[2] * k + rim * 30), a];
  }

  function buildMesh() {
    const v = vc(), SEG = 96, rads = T.radials(0, MESH_R, 5, 36), pos = [], col = [];
    const emit = (r, th) => {
      const c = meshColor(r, th);
      pos.push(v.x + Math.cos(th) * r, -T.hr(r), v.z + Math.sin(th) * r);
      col.push(c[0] / 255, c[1] / 255, c[2] / 255, c[3] / 255);
    };
    for (let i = 0; i < rads.length - 1; i++) {
      const r0 = rads[i], r1 = rads[i + 1];
      for (let s2 = 0; s2 < SEG; s2++) {
        const a0 = s2 / SEG * Math.PI * 2, a1 = (s2 + 1) / SEG * Math.PI * 2;
        emit(r0, a0); emit(r1, a0); emit(r1, a1);
        if (r0 > 0) { emit(r0, a0); emit(r1, a1); emit(r0, a1); }
      }
    }
    return makeGeo(pos, col);
  }

  /* annulus (r0 <= r < r1 around the vent) that follows the terrain; cached by radii */
  T.annulus = (r0, r1, yoff = 1.4, seg = 64) => {
    if (!T.enabled) return null;
    const key = Math.round(r0 / 2) + ':' + Math.round(r1 / 2) + ':' + seg + ':' + yoff;
    let g = annCache.get(key);
    if (g) return g;
    const v = vc(), rads = T.radials(Math.max(0, r0), r1, 6, 60);
    const pos = [];
    for (let i = 0; i < rads.length - 1; i++) {
      const a = rads[i], b = rads[i + 1], ya = -T.hr(a) - yoff, yb = -T.hr(b) - yoff;
      for (let s2 = 0; s2 < seg; s2++) {
        const t0 = s2 / seg * Math.PI * 2, t1 = (s2 + 1) / seg * Math.PI * 2;
        const c0 = Math.cos(t0), s0 = Math.sin(t0), c1 = Math.cos(t1), s1 = Math.sin(t1);
        pos.push(v.x + c0 * a, ya, v.z + s0 * a, v.x + c0 * b, yb, v.z + s0 * b, v.x + c1 * b, yb, v.z + s1 * b);
        if (a > 0) pos.push(v.x + c0 * a, ya, v.z + s0 * a, v.x + c1 * b, yb, v.z + s1 * b, v.x + c1 * a, ya, v.z + s1 * a);
      }
    }
    g = makeGeo(pos, null);
    annCache.set(key, g);
    if (annCache.size > 48) {
      const first = annCache.keys().next().value;
      const old = annCache.get(first);
      annCache.delete(first);
      try { freeGeometry(old); } catch (_) { /* ignore */ }
    }
    return g;
  };

  /* ---------- props: rim blocks, boulders, mineral plates ---------- */
  function lcg(seed) { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; }
  const FACE = [[0, 1, 2, 3], [4, 7, 6, 5], [0, 4, 5, 1], [3, 2, 6, 7], [1, 5, 6, 2], [0, 3, 7, 4]];
  const FSHADE = [0.62, 1.0, 0.8, 0.5, 0.9, 0.7];
  const EDGE = [[0, 1], [1, 2], [2, 3], [3, 0], [4, 5], [5, 6], [6, 7], [7, 4], [0, 4], [1, 5], [2, 6], [3, 7]];

  function makeProps() {
    const rnd = lcg(0x5EED1E57), v = vc(), list = [];
    const near = (x, z) => Math.hypot(x - v.x, z - v.z);
    /* 1 rim blocks along the upper lip of every step (low, walk-over) */
    for (let i = 0; i < RB.length; i++) {
      const rLip = RB[i] - W / 2 - 4, n = 9 + i * 3;
      for (let k = 0; k < n; k++) {
        const th = (k + rnd() * 0.8) / n * Math.PI * 2, w = 5 + rnd() * 7, hgt = 3 + rnd() * 6;
        const x = v.x + Math.cos(th) * rLip, z = v.z + Math.sin(th) * rLip;
        list.push({ x, z, base: T.hr(rLip), w, d: w * (0.7 + rnd() * 0.8), hgt, yaw: th + rnd() * 0.5, kind: 'rim', tier: i });
      }
    }
    /* 2 mineral crust plates scattered over the plateaus */
    for (let k = 0; k < 34; k++) {
      const tier = Math.floor(rnd() * 4), a = tier === 0 ? 45 : RB[tier - 1] + W / 2 + 14, b = RB[tier] - W / 2 - 14;
      if (b <= a) continue;
      const r = a + rnd() * (b - a), th = rnd() * Math.PI * 2;
      list.push({ x: v.x + Math.cos(th) * r, z: v.z + Math.sin(th) * r, base: T.hr(r), w: 9 + rnd() * 20, d: 8 + rnd() * 18, hgt: 1.4 + rnd() * 1.8, yaw: rnd() * Math.PI, kind: 'plate', tier });
    }
    /* 3 boulders framing the arena (kept outside the walkable radius) */
    for (let k = 0; k < 20; k++) {
      for (let tries = 0; tries < 20; tries++) {
        const th = rnd() * Math.PI * 2, r = 545 + rnd() * 150, x = Math.cos(th) * r, z = Math.sin(th) * r;
        if (near(x, z) < 190) continue;
        const w = 22 + rnd() * 38, hgt = 22 + rnd() * 62;
        list.push({ x, z, base: T.hr(near(x, z)), w, d: w * (0.7 + rnd() * 0.7), hgt, yaw: rnd() * Math.PI, kind: 'boulder', tier: 4 });
        /* a smaller companion block */
        if (rnd() < 0.6) list.push({ x: x + (rnd() - 0.5) * 70, z: z + (rnd() - 0.5) * 70, base: T.hr(near(x, z)), w: w * 0.45, d: w * 0.4, hgt: hgt * 0.45, yaw: rnd() * Math.PI, kind: 'boulder', tier: 4 });
        break;
      }
    }
    return list;
  }

  const PROP_COL = { rim: [34, 30, 26], plate: [30, 34, 30], boulder: [22, 26, 40] };
  const PROP_EDGE = [[255, 120, 60], [255, 184, 0], [70, 255, 168], [84, 196, 255], [60, 130, 255]];

  function propCorners(p) {
    const cy = Math.cos(p.yaw), sy = Math.sin(p.yaw), y0 = -p.base, y1 = -p.base - p.hgt;
    const c = (sx, sz, y) => [p.x + cy * sx * p.w - sy * sz * p.d, y, p.z + sy * sx * p.w + cy * sz * p.d];
    return [c(-1, -1, y0), c(1, -1, y0), c(1, -1, y1), c(-1, -1, y1), c(-1, 1, y0), c(1, 1, y0), c(1, 1, y1), c(-1, 1, y1)];
  }

  function buildProps(list) {
    const pos = [], col = [];
    for (const p of list) {
      const P = propCorners(p), c0 = PROP_COL[p.kind], tint = p.kind === 'boulder' ? 0 : 0.18;
      const base = mixc(c0, PROP_EDGE[p.tier], tint * 0.35);
      FACE.forEach((f, fi) => {
        const k = FSHADE[fi];
        for (const tri of [[f[0], f[1], f[2]], [f[0], f[2], f[3]]]) for (const i of tri) {
          pos.push(P[i][0], P[i][1], P[i][2]);
          col.push(base[0] * k / 255, base[1] * k / 255, base[2] * k / 255, 1);
        }
      });
    }
    return makeGeo(pos, col);
  }

  let propList = [], pools = [], rimsGeo = null, poolGeo = null, poolRimGeo = null;

  /* shallow mineral pools on the plateaus (flat, so they never cross a ramp) */
  function makePools() {
    const rnd = lcg(0x900D5EA), v = vc(), out = [];
    const spec = [[1, 3], [2, 3], [3, 2], [4, 1]];     /* [tier index, count] — tier 0 is the vent plateau */
    for (const [tier, count] of spec) {
      const a = RB[tier - 1] + W / 2 + 34, b = (tier < RB.length ? RB[tier] - W / 2 : MESH_R - 60) - 34;
      for (let k = 0; k < count; k++) {
        const r = a + rnd() * (b - a), th = rnd() * Math.PI * 2;
        out.push({ x: v.x + Math.cos(th) * r, z: v.z + Math.sin(th) * r, rad: 13 + rnd() * 15, base: T.hr(r), tier: Math.min(tier, 3), ph: rnd() * 6 });
      }
    }
    return out;
  }
  const POOL_COL = [[255, 120, 60], [255, 184, 0], [70, 255, 168], [84, 196, 255]];

  /* every static line (rims, ridges, prop outlines, pool rims) and the pool surfaces become retained geometry */
  function buildStaticLines() {
    const v = vc(), SEG = 96;
    let pos = [], edges = [], col = [];
    const ring = (r, c, a) => {
      const y = -T.hr(r) - 1.5, base = pos.length / 3;
      for (let s = 0; s < SEG; s++) {
        const th = s / SEG * Math.PI * 2;
        pos.push(v.x + Math.cos(th) * r, y, v.z + Math.sin(th) * r);
        col.push(c[0] / 255, c[1] / 255, c[2] / 255, a / 255);
        edges.push([base + s, base + (s + 1) % SEG]);
      }
    };
    for (let i = 0; i < RB.length; i++) {
      const c = PROP_EDGE[i];
      ring(RB[i] - W / 2, c, 150);
      ring(RB[i] + W / 2, c, 55);
      const a = RB[i] + W / 2, b = i + 1 < RB.length ? RB[i + 1] - W / 2 : MESH_R - 40;
      for (let j = 1; j <= 3; j++) { const r = a + (b - a) * j / 4; if (r < b - 6) ring(r, c, 24); }
    }
    rimsGeo = makeLineGeo(pos, edges, col);
    pos = []; edges = []; col = [];
    for (const p of propList) {
      if (p.kind === 'plate') continue;
      const P = propCorners(p), c = PROP_EDGE[p.tier], a = p.kind === 'boulder' ? 120 : 150, base = pos.length / 3;
      for (const q of P) { pos.push(q[0], q[1] - 0.2, q[2]); col.push(c[0] / 255, c[1] / 255, c[2] / 255, a / 255); }
      for (const e of EDGE) edges.push([base + e[0], base + e[1]]);
    }
    propEdgeGeo = makeLineGeo(pos, edges, col);
    const NP = 22, spos = [], scol = [];
    pos = []; edges = []; col = [];
    for (const p of pools) {
      const c = POOL_COL[p.tier], y = -p.base - 1.0, yr = -p.base - 1.4, base = pos.length / 3;
      for (let s = 0; s < NP; s++) {
        const a0 = s / NP * Math.PI * 2, a1 = (s + 1) / NP * Math.PI * 2;
        spos.push(p.x, y, p.z, p.x + Math.cos(a0) * p.rad, y, p.z + Math.sin(a0) * p.rad, p.x + Math.cos(a1) * p.rad, y, p.z + Math.sin(a1) * p.rad);
        scol.push(c[0] / 255, c[1] / 255, c[2] / 255, 70 / 255, c[0] / 255, c[1] / 255, c[2] / 255, 22 / 255, c[0] / 255, c[1] / 255, c[2] / 255, 22 / 255);
        pos.push(p.x + Math.cos(a0) * p.rad, yr, p.z + Math.sin(a0) * p.rad);
        col.push(c[0] / 255, c[1] / 255, c[2] / 255, 120 / 255);
        edges.push([base + s, base + (s + 1) % NP]);
      }
    }
    poolGeo = makeGeo(spos, scol);
    poolRimGeo = makeLineGeo(pos, edges, col);
  }

  /* translucent water + rim (static retained geometry; no per-frame vertex work) */
  T.drawPools = () => {
    if (!T.enabled || !built || !poolGeo) return;
    push();
    const gl = drawingContext;
    gl.depthMask(false);
    noStroke();
    fill(255);
    model(poolGeo);
    gl.depthMask(true);
    noFill();
    stroke(255);
    strokeWeight(1.3);
    model(poolRimGeo);
    pop();
  };

  /* ---------- build / draw ---------- */
  function ensure() {
    if (built || buildFailed || !T.enabled) return built;
    try {
      meshGeo = buildMesh();
      propList = makeProps();
      propGeo = buildProps(propList);
      pools = makePools();
      buildStaticLines();
      built = true;
    } catch (e) {
      buildFailed = true;
      T.enabled = false;
      if (typeof console !== 'undefined') console.warn('NF_TERRAIN: retained geometry unavailable, using flat floor', e);
    }
    return built;
  }

  /* opaque terrain surface + props. Drawn first so that everything else depth-tests against it. */
  T.drawBase = () => {
    if (!ensure()) return;
    push();
    noStroke();
    fill(255);            /* p5 skips retained fills while _doFill is off; vertex colours override this */
    model(meshGeo);
    model(propGeo);
    noFill();
    stroke(255);
    strokeWeight(1.2);
    model(propEdgeGeo);   /* per-vertex stroke colours */
    pop();
  };

  /* rim lines of every step (lip, foot) and travertine ridges: one retained line geometry */
  T.drawRims = () => {
    if (!T.enabled || !built || !rimsGeo) return;
    push();
    noFill();
    stroke(255);
    strokeWeight(1.5);
    model(rimsGeo);
    pop();
  };

  T.isBuilt = () => built;
  T.debug = () => ({ meshGeo, propGeo });
  T.propCount = () => propList.length;
  T.poolCount = () => pools.length;
  T.dispose = () => { try { if (meshGeo) freeGeometry(meshGeo); if (propGeo) freeGeometry(propGeo); } catch (_) { /* ignore */ } built = false; };

  window.NF_TERRAIN = T;
})();
