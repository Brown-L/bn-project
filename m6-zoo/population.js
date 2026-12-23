/* NEON FAUNA / population layer
 *
 * Adds a small colony around the hero specimen without touching the hero's own
 * renderer or simulation:
 *   - the hero (cr) keeps its full-detail body, IK legs and six FABRIK antennae;
 *   - background individuals are simplified (boxy body, 4-leg analytic 2-bone IK,
 *     2 short antennae) and are drawn in two batched shapes each;
 *   - every individual uses the same energy / habitat / symbiosis formulas
 *     (NF_ECO.stepMetrics) and the same explore / cluster / migrate chooser;
 *   - natural reproduction, starvation / exposure death, lineage and trait
 *     statistics make this an accelerated population simulation, NOT a model of
 *     real evolutionary time.
 */
(() => {
  'use strict';

  const CAP = 5;                      /* largest allowed population (hero + background individuals) */
  const DEFAULT_CAP = 3;              /* default population limit: three individuals of three different ages */
  const KEY = 'neon-fauna-pop-v1';
  const SCALES = [1, 2, 4];
  const CLAN = [[255, 46, 147], [255, 184, 0], [70, 255, 168], [84, 196, 255]];
  const HERO_HIP = [[0.74, -1], [0.74, 1], [-0.74, -1], [-0.74, 1]];
  const OFFLINE_MAX = 900;
  /* same six antenna chains as the hero (base offsets in body units, idle direction, segment lengths, tracking weight) */
  const ANT_DEFS = [
    { base: [-62, 21, 16], idle: [-0.7, 0.9, 0.2], seg: [34, 34, 30], w: 0.55 },
    { base: [8, 21, -20], idle: [0.1, 1, -0.5], seg: [26, 24, 22], w: 0.8 },
    { base: [42, 21, 18], idle: [0.8, 0.7, 0.3], seg: [32, 30, 26], w: 0.9 },
    { base: [76, 8, -12], idle: [1, 0.1, -0.3], seg: [34, 32, 30], w: 1 },
    { base: [76, 0, 10], idle: [1, 0.05, 0.35], seg: [30, 30, 26], w: 1 },
    { base: [76, -8, 0], idle: [1, -0.1, 0], seg: [28, 26], w: 0.9 }
  ];
  const JOINT_DORM = [30, 60, 90, 255], AMBER_FILL = [255, 184, 0, 255], JOINT_DORM_EDGE = [30, 60, 90, 80], AMBER_EDGE = [255, 184, 0, 200];
  const STRIDE = 24;                  /* gait: foot swing half-length in world units (before body scale) */            /* seconds of estimated population change */

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const eco = () => window.NF_ECO || null;
  const ecoState = () => (window.NF_ECO ? window.NF_ECO.state : null);
  const mixc = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
  const fmtId = s => String(s || '--');
  /* terrain height under (x, z); 0 when the terrain module is off */
  const GH = (x, z) => (typeof H === 'function' ? H(x, z) : 0);
  const TERR = () => (typeof terrainOn === 'function' && terrainOn());

  const SC = { on: false, snap: null, ids: null };   /* scripted-story state (tour.js) */

  const P = {
    ready: false,
    agents: [],
    cap: DEFAULT_CAP,
    scaleIdx: 0,
    births: 0,
    deaths: 0,
    log: [],
    selected: 'hero',
    founder: null,
    heroCd: 45,
    t: 0,
    graves: [],
    heroLife: { seasons: 0, winters: 0, kids: 0, wt: [] },
    lastPhase: null,
    cardOn: false,
    cardGrave: null,
    cardAt: 0,
    lastSave: 0,
    lastPanel: 0,
    offline: null,
    seen: new WeakSet(),
    dom: {}
  };

  /* ---------------------------------------------------------------- helpers */
  function growthScale(g) { const e = g * g * (3 - 2 * g); return 0.58 + 0.42 * e; }
  function growthEase(g) { return g * g * (3 - 2 * g); }
  function trialActive() { const s = ecoState(); return !!(s && s.challenge && s.challenge.active); }
  function scale() { return trialActive() ? 1 : SCALES[P.scaleIdx]; }
  function note(text, type = 'sys') { if (typeof logTerminal === 'function') logTerminal(text, type); }
  function audio(name, o) { if (window.NF_AUDIO) window.NF_AUDIO.event(name, o || {}); }
  function ventDist(x, z) { return Math.hypot(x - vent.x, z - vent.z); }

  function pushLog(type, text) {
    P.log.unshift({ type, text, at: Math.round(P.t) });
    if (P.log.length > 14) P.log.length = 14;
  }

  /* a new individual walks in from the caldera rim (colony floor, and the story tour) */
  function spawnMigrant(angOverride, distOverride, way) {
    const salt = 0x51 + P.births + P.deaths * 3;
    const spec = founderSpec(salt);
    const fixed = angOverride != null, dist = distOverride || 420;
    const ang = fixed ? angOverride : Math.atan2(vent.z, vent.x) + Math.PI + (Math.random() - 0.5) * 1.6;
    const x = clamp(vent.x + Math.cos(ang) * dist, -CFG.arena + 60, CFG.arena - 60), z = clamp(vent.z + Math.sin(ang) * dist, -CFG.arena + 60, CFG.arena - 60);
    const ag = makeAgent(spec, x, z, 0.55, 66, 3);
    if (way) ag.way = { x: way.x, z: way.z };
    if (fixed) ag.a = ang + Math.PI;                        /* scripted entry: walks straight in toward the vent */
    ag.age = ag.life * 0.1;
    ag.origin = 'migrant';
    lifeEvent(ag, 'migrant');
    P.agents.push(ag);
    pushLog('MIGRANT', `migrant ${ag.id}`);
    note(`POPULATION // 遷入個體 ${ag.id}（由荒原邊緣遷入）`, 'ok');
    audio('birth', { x, z });
    return ag;
  }

  /* a life is a short list of events (born / season / winter / child / ...), capped so the first entry is always kept */
  /* life card: shown when an individual (or a trace) is picked; population.js only keeps the flag, lifecard.js draws it */
  function showCard(grave) { P.cardOn = true; P.cardGrave = grave || null; P.cardAt = Date.now(); }

  function lifeEvent(a, k, extra) {
    a.hist.push(Object.assign({ t: Math.round(P.t), k }, extra || {}));
    if (a.hist.length > 16) a.hist.splice(1, 1);
  }

  function makeAgent(spec, x, z, growth, energy, clan) {
    const t = spec.traits;
    return {
      id: spec.id,
      spec,
      clan: clan || 0,
      x, z,
      a: Math.random() * Math.PI * 2,
      v: 0,
      state: 'idle',
      energy,
      habitat: 70,
      symbiosis: 30,
      vitality: 60,
      localTemp: 15,
      heatStress: 0,
      growth,
      st: { exploreTarget: null, exploreT: 0, homing: 0.7, rng: eco().rngFrom((spec.seed ^ 0x9E3779B9) >>> 0) },
      survival: null,
      cd: 50 + Math.random() * 30,
      danger: 0,
      born: P.t,
      origin: 'founder',
      hist: [],
      seasons: 0,
      winters: 0,
      kids: 0,
      age: 0,
      life: 700 + Math.random() * 300,
      phase: Math.random() * 6,
      fleeT: 0,
      fleeA: 0,
      walk: eco().walkOf(t),
      tint: null,
      stepSide: [0, 0, 0, 0],
      chains: ANT_DEFS.map((d, i) => ({ i, pts: null, tip: null }))
    };
  }

  function founderSpec(salt) {
    const E = eco();
    const hero = ecoState().specimen;
    /* founders are drawn from the hero's seed, keeping only viable ones: they must tolerate the
     * heat at the edge of the microbial-mat zone and survive a cool winter. */
    let spec = null;
    for (let k = 0; k < 24; k++) {
      spec = E.makeSpecimen(E.hashSeed(hero.seed, 0xF0, salt + k * 17));
      const t = spec.traits;
      if (t.temp[1] >= 40 && t.temp[0] <= 7) break;
    }
    return spec;
  }

  function spawnFounders() {
    P.agents = [];
    /* three different ages from the start: the hero (propagule on a fresh load), a juvenile and a mid-life adult.
     * The adult starts part-way through its lifespan so the deaths are staggered, not simultaneous. */
    const defs = [[1, 2.4, 330, 0.3, 0.02], [2, 5.1, 395, 1, 0.42]];
    for (const [salt, ang, rad, growth, lifeFrac] of defs) {
      const spec = founderSpec(salt);
      const x = clamp(vent.x + Math.cos(ang) * rad, -CFG.arena + 60, CFG.arena - 60);
      const z = clamp(vent.z + Math.sin(ang) * rad, -CFG.arena + 60, CFG.arena - 60);
      const ag = makeAgent(spec, x, z, growth, 72, salt);
      ag.age = ag.life * lifeFrac;
      lifeEvent(ag, 'founder');
      P.agents.push(ag);
    }
    P.births = 0;
    P.deaths = 0;
    P.graves = [];
    P.heroLife = { seasons: 0, winters: 0, kids: 0, wt: [] };
    P.log = [];
    P.heroCd = 45;
    P.founder = null;
    pushLog('INIT', `founders ${P.agents.map(a => a.id).join(' · ')}`);
  }

  /* trait summary used by the statistics block */
  function traitSet(spec) {
    const t = spec.traits;
    return {
      leg: t.legScale,
      tmin: t.temp[0],
      tmax: t.temp[1],
      mass: eco().massOf(t),
      sense: t.sensor
    };
  }
  function meanTraits(list) {
    const m = { leg: 0, tmin: 0, tmax: 0, mass: 0, sense: 0 };
    if (!list.length) return m;
    for (const s of list) { const v = traitSet(s); for (const k in m) m[k] += v[k]; }
    for (const k in m) m[k] /= list.length;
    return m;
  }
  function livingSpecs() {
    const s = ecoState();
    const list = [];
    if (s && s.specimen) list.push(s.specimen);
    for (const a of P.agents) list.push(a.spec);
    return list;
  }

  /* ---------------------------------------------------------------- persistence */
  /* the persisted state as a plain object (also used as the snapshot the story tour restores) */
  function pack() {
    return {
        v: 2,
        savedAt: Date.now(),
        heroSeed: ecoState().specimen.seed,
        t: P.t,
        births: P.births,
        deaths: P.deaths,
        heroCd: P.heroCd,
        cap: P.cap,
        scaleIdx: P.scaleIdx,
        graves: P.graves,
        heroLife: P.heroLife,
        log: P.log.slice(0, 14),
        founder: P.founder,
        agents: P.agents.map(a => ({
          spec: a.spec, clan: a.clan, x: a.x, z: a.z, growth: a.growth, energy: a.energy,
          symbiosis: a.symbiosis, cd: a.cd, born: a.born, age: a.age, life: a.life,
          origin: a.origin, hist: a.hist, seasons: a.seasons, winters: a.winters, kids: a.kids
        }))
    };
  }
  function save() {
    if (SC.on) return;                      /* a scripted story never overwrites the visitor's real colony */
    try { localStorage.setItem(KEY, JSON.stringify(pack())); } catch (_) { /* storage may be blocked */ }
    P.lastSave = Date.now();
  }

  function load() {
    try {
      const raw = localStorage.getItem(KEY);
      if (!raw) return null;
      const d = JSON.parse(raw);
      if (!d || d.v !== 2 || !Array.isArray(d.agents)) return null;
      return d;
    } catch (_) { return null; }
  }

  /* ---------------------------------------------------------------- simulation */
  function roster() {
    const list = P.agents.slice();
    list.push({ hero: true, x: cr.x, z: cr.z, a: cr.a, v: cr.v, growth: cr.growth == null ? 1 : cr.growth });
    return list;
  }

  function neighborsOf(a, list) {
    let sx = 0, sz = 0, ax = 0, az = 0, cx = 0, cz = 0, n = 0, crowd = 0;
    const sizeA = growthScale(a.growth);
    for (const o of list) {
      if (o === a) continue;
      const dx = a.x - o.x, dz = a.z - o.z, d = Math.hypot(dx, dz) || 0.001;
      const minD = 150 * (sizeA + growthScale(o.growth)) * 0.5 + 20;
      if (d < minD) { const k = (1 - d / minD); sx += dx / d * k; sz += dz / d * k; }
      if (d < 360) {
        crowd++;
        ax += Math.cos(o.a); az += Math.sin(o.a);
        cx += o.x; cz += o.z; n++;
      }
    }
    return { sx, sz, ax, az, cx: n ? cx / n : a.x, cz: n ? cz / n : a.z, n, crowd };
  }

  function consumeFood(a, dt) {
    /* background individuals graze the same crystals / mats as the hero */
    let best = null, bestD = 1e9, kind = null;
    const range = 300 * a.spec.traits.sensor;
    for (const c of crystals) { const d = Math.hypot(c.x - a.x, c.z - a.z); if (d < bestD) { bestD = d; best = c; kind = 'crystal'; } }
    for (const m of mats) { const d = Math.hypot(m.x - a.x, m.z - a.z); if (d < bestD) { bestD = d; best = m; kind = 'mat'; } }
    if (!best || bestD > range) return null;
    if (bestD < 110) {
      best.e -= dt * CFG.absorb * 0.8;
      a.energy = clamp(a.energy + dt * 6, 0, 100);
      a.symbiosis = clamp(a.symbiosis + dt * 1.2, 0, 100);
      a.state = 'feeding';
      if (best.e <= 0) {
        if (kind === 'mat') { a.tint = best.color; mats.splice(mats.indexOf(best), 1); } else crystals.splice(crystals.indexOf(best), 1);
        audio('absorb', { x: best.x, z: best.z });
      }
      return { x: a.x, z: a.z, eating: true };
    }
    return { x: best.x, z: best.z, eating: false };
  }

  function stepAgent(a, dt, sdt, list) {
    const E = eco();
    const t = a.spec.traits;
    const dormant = a.state === 'dormant';

    if (a.growth < 1) a.growth = Math.min(1, a.growth + sdt / E.GROWTH_SECONDS);
    const size = growthScale(a.growth);
    const walk = a.walk * (0.7 + 0.3 * growthEase(a.growth));

    E.stepMetrics(a, t, sdt, { walk });
    a.vitality = clamp(a.vitality, 0, 100);

    /* death by prolonged starvation or exposure */
    const bad = a.energy <= 0.02 ? 1 : a.habitat < 6 ? 0.6 : 0;
    a.danger = bad ? a.danger + sdt * bad : Math.max(0, a.danger - sdt * 2);

    a.survival = E.chooseSurvivalFor(a, t, a.st, sdt);
    const sv = a.survival;
    const nb = neighborsOf(a, list);
    a.crowd = nb.crowd;
    if (nb.crowd > 1) a.energy = clamp(a.energy - sdt * 0.04 * (nb.crowd - 1), 0, 100);

    const ventD = ventDist(a.x, a.z);
    let angle = a.a, want = 0;
    let food = null;

    if ((ENV.eruptT > 0 && ventD < 780) || (ENV.GEYSER_PSI > 700 && ventD < 400)) {
      if (a.fleeT <= 0) { a.fleeT = 0.9; a.fleeA = Math.atan2(a.z - vent.z, a.x - vent.x); }
    }

    if (a.state === 'dormant' && a.energy > 22) a.state = 'idle';
    if (a.fleeT > 0) {
      a.fleeT -= dt;
      angle = Math.hypot(a.x, a.z) > CFG.arena * 0.85 ? Math.atan2(-a.z, -a.x) : a.fleeA;
      want = CFG.flee * 0.7 * Math.min(1, a.fleeT / 0.4);
      a.state = 'startled';
    } else if (a.energy < 7 && a.state !== 'dormant') {
      a.state = 'dormant';
    } else if (a.state === 'dormant') {
      want = 0;
    } else if (ventD < CFG.ventR) {
      angle = Math.atan2(a.z - vent.z, a.x - vent.x);
      want = 92;
      a.state = 'overheat';
    } else {
      if (sv.mode !== 'explore' || a.energy < 70) food = consumeFood(a, dt);
      let tx = sv.target ? sv.target.x : a.x, tz = sv.target ? sv.target.z : a.z;
      if (food && sv.mode === 'cluster') { tx = food.x; tz = food.z; }
      const dx = tx - a.x, dz = tz - a.z, dist = Math.hypot(dx, dz);
      angle = Math.atan2(dz, dx);
      if (food && food.eating) { want = 0; }
      else {
        const k = sv.mode === 'migrate' ? 0.94 : sv.mode === 'cluster' ? 0.82 : 0.5;
        want = dist > 40 ? Math.min(walk * k, 22 + dist * 0.4) : 0;
        a.state = want ? (sv.mode === 'migrate' ? 'migrating' : sv.mode === 'cluster' ? 'clustering' : 'exploring') : 'idle';
      }
    }

    /* scripted waypoint (story tour only): walk to it, then go back to normal behaviour */
    if (a.way && a.fleeT <= 0 && a.state !== 'dormant') {
      const wx = a.way.x - a.x, wz = a.way.z - a.z, wd = Math.hypot(wx, wz);
      if (wd < 26) a.way = null;
      else { angle = Math.atan2(wz, wx); want = Math.max(want, walk * 0.6); a.state = 'migrating'; }
    }

    /* flocking: separation always; alignment / cohesion when the group is moving together */
    if (a.state !== 'dormant' && a.state !== 'feeding' && a.fleeT <= 0) {
      let hx = Math.cos(angle) * (want > 0 ? 1 : 0.0001), hz = Math.sin(angle) * (want > 0 ? 1 : 0.0001);
      hx += nb.sx * 1.7; hz += nb.sz * 1.7;
      if (nb.n) {
        const group = sv.mode !== 'explore' ? 1 : 0.35;
        const am = Math.hypot(nb.ax, nb.az) || 1;
        hx += nb.ax / am * 0.42 * group; hz += nb.az / am * 0.42 * group;
        const cdx = nb.cx - a.x, cdz = nb.cz - a.z, cd = Math.hypot(cdx, cdz) || 1;
        if (cd > 180) { hx += cdx / cd * 0.2 * group; hz += cdz / cd * 0.2 * group; }
      }
      if (Math.hypot(nb.sx, nb.sz) > 0.05) want = Math.max(want, 26 * Math.min(1.5, Math.hypot(nb.sx, nb.sz) * 1.5));
      if (want > 0) angle = Math.atan2(hz, hx);
    }

    const ek = 1 - Math.exp(-dt * 2.5);
    a.airCold = (a.airCold || 0) + (clamp(-ENV.AIR_TEMP / 22, 0, 1) - (a.airCold || 0)) * ek;
    a.heat = (a.heat || 0) + (clamp((ENV.AIR_TEMP - 45) / 15, 0, 1) - (a.heat || 0)) * ek;
    a.acid = (a.acid || 0) + (clamp((3 - ENV.PH_LEVEL) / 2, 0, 1) - (a.acid || 0)) * ek;
    a.alk = (a.alk || 0) + (clamp((ENV.PH_LEVEL - 10) / 2, 0, 1) - (a.alk || 0)) * ek;
    want *= (1 - 0.5 * a.airCold) * (a.acid > 0.4 ? 0.85 : 1);

    if (a.fleeT <= 0 && !a.way && window.NF_ANOM) angle = window.NF_ANOM.steer(a.x, a.z, angle);   /* speculative gravity patch: bend around it a little */
    let da = angle - a.a;
    while (da > Math.PI) da -= Math.PI * 2;
    while (da < -Math.PI) da += Math.PI * 2;
    const turn = (a.fleeT > 0 ? 7 : 2.4) * dt;
    a.a += clamp(da, -turn, turn);
    if (Math.abs(da) > 1) want *= 0.2;
    a.v += (want - a.v) * (1 - Math.exp(-dt * 4));
    const gk = window.NF_ANOM ? window.NF_ANOM.k(a.x, a.z) : 1;
    a.x += Math.cos(a.a) * a.v * dt * (size > 0.9 ? 1 : 0.9) * gk;
    a.z += Math.sin(a.a) * a.v * dt * (size > 0.9 ? 1 : 0.9) * gk;
    const r = Math.hypot(a.x, a.z);
    if (r > CFG.arena) { a.x *= CFG.arena / r; a.z *= CFG.arena / r; }
    a.phase += a.v * dt * Math.PI / (2 * Math.max(12, STRIDE * size));
    {
      const hx = t.body.hx * size, hz = t.body.hz * size, fx = Math.cos(a.a), fz = Math.sin(a.a), sx = -fz, sz = fx;
      let m = 0;
      for (const [hf, hs] of HERO_HIP) m += GH(a.x + fx * hf * hx + sx * hs * (hz - 4 * size), a.z + fz * hf * hx + sz * hs * (hz - 4 * size));
      m /= 4;
      a.gy = a.gy == null ? m : a.gy + (m - a.gy) * (1 - Math.exp(-dt * 7));
    }
    a.cd -= sdt;
    a.age += sdt;
  }

  /* A thin colony (three or fewer, hero included) breeds a little more readily: lower energy bar and a
   * shorter cool-down, so the default three-individual colony refills after a death instead of fading out. */
  function canBreed(c, spec) {
    const thin = P.agents.length + 1 <= 3;
    return c.growth >= 1 && c.energy >= (thin ? 58 : 72) && c.symbiosis >= 26 && c.habitat > 50 && c.cd <= (thin ? 40 : 0)
      && P.agents.length + 1 < P.cap && !trialActive();
  }

  function spawnChild(parentSpec, px, pz, parentLabel, clan) {
    const E = eco();
    const spec = E.naturalChild(parentSpec, P.births + 1);
    const ang = Math.random() * Math.PI * 2;
    const x = clamp(px + Math.cos(ang) * 140, -CFG.arena + 60, CFG.arena - 60);
    const z = clamp(pz + Math.sin(ang) * 140, -CFG.arena + 60, CFG.arena - 60);
    const child = makeAgent(spec, x, z, 0.05, 55, clan);
    child.cd = 85;
    child.origin = 'born';
    lifeEvent(child, 'born', { from: parentLabel });
    const pa = P.agents.find(x => x.id === parentLabel);
    if (pa) { pa.kids++; lifeEvent(pa, 'child', { id: spec.id }); } else P.heroLife.kids++;
    P.agents.push(child);
    P.births++;
    const dTmax = spec.traits.temp[1] - parentSpec.traits.temp[1];
    const dLeg = (spec.traits.legScale / parentSpec.traits.legScale - 1) * 100;
    const text = `BIRTH // ${spec.id} ← ${parentLabel} · GEN ${String(spec.generation).padStart(2, '0')} · 腿長 ${dLeg >= 0 ? '+' : ''}${dLeg.toFixed(1)}% · 耐熱上限 ${dTmax >= 0 ? '+' : ''}${dTmax.toFixed(1)}°C`;
    pushLog('BIRTH', text);
    note(text, 'ok');
    audio('birth', { x, z });
    return child;
  }

  function kill(a, why, kind) {
    const i = P.agents.indexOf(a);
    if (i < 0) return;
    P.agents.splice(i, 1);
    P.deaths++;
    /* leave a trace: kept short (8), drawn faintly on the ground, rings = seasons lived */
    P.graves.push({ id: a.id, gen: a.spec.generation, x: a.x, z: a.z, born: Math.round(a.born), died: Math.round(P.t), age: Math.round(a.age), life: Math.round(a.life), kind: kind || 'exposure', seasons: a.seasons, winters: a.winters, kids: a.kids, parent: a.spec.parent || null, origin: a.origin,
      wt: a.hist.filter(e => e.k === 'winter').map(e => +clamp((a.age - (P.t - e.t)) / a.life, 0, 1).toFixed(3)) });
    if (P.graves.length > 8) P.graves.shift();
    if (P.selected === a.id) { P.selected = 'hero'; showCard(P.graves[P.graves.length - 1]); }
    /* the body becomes a nutrient patch that neighbours can graze */
    if (typeof mats !== 'undefined') {
      mats.push({ x: a.x, z: a.z, type: 'EMERALD', color: FEED_COLORS.EMERALD.slice(), e: 0.8, t: 0, rot: Math.random() * 6.28 });
      while (mats.length > 6) mats.shift();
    }
    const text = `DEATH // ${a.id} · GEN ${String(a.spec.generation).padStart(2, '0')} · ${why}`;
    pushLog('DEATH', text);
    note(text, 'warn');
    audio('death', { x: a.x, z: a.z });
  }

  function update(dt, ts) {
    if (!P.ready || typeof cr === 'undefined' || !cr) return;
    const S = ecoState();
    if (!S || !S.specimen) return;
    const sdt = dt * ts;
    P.t += sdt;
    const list = roster();

    /* clicks / sonar / blasts scare the colony as well */
    if (typeof shocks !== 'undefined') {
      for (const s of shocks) {
        if (s.t < 0.15 && !P.seen.has(s)) {
          P.seen.add(s);
          for (const a of P.agents) {
            const d = Math.hypot(a.x - s.x, a.z - s.z);
            if (d < 360 && a.state !== 'dormant') { a.fleeT = 0.8; a.fleeA = Math.atan2(a.z - s.z, a.x - s.x); }
          }
        }
      }
    }

    for (const a of P.agents.slice()) {
      stepAgent(a, dt, sdt, list);
      if (a.danger > 14) kill(a, a.energy <= 0.02 ? '長期能量耗盡' : '棲地長期不適', a.energy <= 0.02 ? 'starve' : 'exposure');
      else if (a.age > a.life) kill(a, '壽終（模擬壽命）', 'age');
    }

    /* seasons lived: every season flip is counted for each living individual; a winter counts when the year turns to winter
     * (not while winter is locked by the control panel) */
    if (S.seasonPhase !== P.lastPhase) {
      if (P.lastPhase != null) {
        const w = S.seasonPhase === 1 && S.winterLock == null;
        for (const a of P.agents) { a.seasons++; if (w) { a.winters++; lifeEvent(a, 'winter'); } }
        P.heroLife.seasons++; if (w) { P.heroLife.winters++; P.heroLife.wt.push(Math.round(P.t)); if (P.heroLife.wt.length > 24) P.heroLife.wt.shift(); }
      }
      P.lastPhase = S.seasonPhase;
    }

    /* colony floor: whatever the cause, a colony below the default three is topped up by a migrant from the caldera rim
     * (only when the cap allows three, and not for 90 s after a manual cull, so removing one on purpose still works) */
    {
      const want = Math.min(DEFAULT_CAP, P.cap), have = P.agents.length + 1;
      if (!SC.on && have < want && Date.now() - (P.lastCull || 0) > 90000) {
        P.floorT = (P.floorT || 0) + sdt;
        if (P.floorT > 15) {
          P.floorT = 0;
          spawnMigrant();
        }
      } else P.floorT = 0;
    }

    /* hero: crowd stress and soft separation (hero sim itself is unchanged) */
    const hs = neighborsOf({ x: cr.x, z: cr.z, growth: cr.growth == null ? 1 : cr.growth }, P.agents.map(a => ({ x: a.x, z: a.z, a: a.a, growth: a.growth })));
    if (hs.crowd > 1) cr.energy = clamp(cr.energy - sdt * 0.04 * (hs.crowd - 1), 0, 100);
    if (Math.hypot(hs.sx, hs.sz) > 0) {
      cr.x += hs.sx * dt * 22; cr.z += hs.sz * dt * 22;
      const r = Math.hypot(cr.x, cr.z);
      if (r > CFG.arena) { cr.x *= CFG.arena / r; cr.z *= CFG.arena / r; }
    }

    /* reproduction (switched off while the story tour is scripting births) */
    P.heroCd -= sdt;
    if (!SC.on && P.heroCd <= 0 && canBreed({ growth: S.growth, energy: cr.energy, symbiosis: cr.symbiosis, habitat: cr.habitat, cd: P.heroCd }, S.specimen)) {
      spawnChild(S.specimen, cr.x, cr.z, S.specimen.id, 0);
      cr.energy = clamp(cr.energy - 26, 0, 100);
      P.heroCd = 75;
    }
    if (!SC.on) for (const a of P.agents.slice()) {
      if (canBreed(a, a.spec)) {
        spawnChild(a.spec, a.x, a.z, a.spec.id, a.clan);
        a.energy = clamp(a.energy - 26, 0, 100);
        a.cd = 80;
      }
    }

    if (Date.now() - P.lastSave > 9000) save();
    if (Date.now() - P.lastPanel > 350) { P.lastPanel = Date.now(); updatePanel(); }
  }

  /* ---------------------------------------------------------------- offline estimate */
  function offlineEstimate(data) {
    const secs = (Date.now() - data.savedAt) / 1000;
    if (secs < 15) return null;
    const before = P.agents.length + 1;
    const births0 = P.births, deaths0 = P.deaths;
    const span = Math.min(secs, OFFLINE_MAX);
    const step = 2;
    const list = () => roster();
    const keepScale = P.scaleIdx;
    let seasonIdx = Math.floor(P.t / eco().SEASON_SECONDS);
    for (let t = 0; t < span; t += step) {
      P.t += step;
      const si = Math.floor(P.t / eco().SEASON_SECONDS);
      if (si !== seasonIdx) { seasonIdx = si; for (const a of P.agents) { a.seasons++; if (si % 2 === 1) a.winters++; } P.heroLife.seasons++; if (si % 2 === 1) P.heroLife.winters++; }
      const l = list();
      for (const a of P.agents.slice()) {
        stepAgent(a, step, step, l);
        if (a.danger > 14) kill(a, '離線期間：長期不適（估計）', a.energy <= 0.02 ? 'starve' : 'exposure');
        else if (a.age > a.life) kill(a, '離線期間：壽終（估計）', 'age');
      }
      for (const a of P.agents.slice()) {
        if (canBreed(a, a.spec)) { spawnChild(a.spec, a.x, a.z, a.spec.id, a.clan); a.energy -= 26; a.cd = 80; }
      }
    }
    P.scaleIdx = keepScale;
    const seasons = Math.floor(secs / eco().SEASON_SECONDS);
    return {
      seconds: secs,
      simulated: span,
      before,
      after: P.agents.length + 1,
      births: P.births - births0,
      deaths: P.deaths - deaths0,
      seasons
    };
  }

  /* ---------------------------------------------------------------- drawing */
  const v3 = (x, y, z) => ({ x, y, z });
  const add3 = (a, b) => v3(a.x + b.x, a.y + b.y, a.z + b.z);
  const sub3 = (a, b) => v3(a.x - b.x, a.y - b.y, a.z - b.z);
  const mul3 = (a, k) => v3(a.x * k, a.y * k, a.z * k);
  const len3 = a => Math.hypot(a.x, a.y, a.z);
  const nrm3 = a => mul3(a, 1 / (len3(a) || 1));
  const crs3 = (a, b) => v3(a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x);
  const dot3 = (a, b) => a.x * b.x + a.y * b.y + a.z * b.z;
  const FACES = [[0, 1, 2, 3], [4, 7, 6, 5], [0, 4, 5, 1], [3, 2, 6, 7], [1, 5, 6, 2], [0, 3, 7, 4]];
  const EDGES = [[0, 1], [1, 2], [2, 3], [3, 0], [4, 5], [5, 6], [6, 7], [7, 4], [0, 4], [1, 5], [2, 6], [3, 7]];

  function twoBone(H, F, a, b, pole) {
    const d = sub3(F, H);
    const dist = clamp(len3(d), Math.abs(a - b) + 1, a + b - 0.5);
    const dn = nrm3(d);
    const x = (a * a - b * b + dist * dist) / (2 * dist);
    const h = Math.sqrt(Math.max(0, a * a - x * x));
    const pp = nrm3(sub3(pole, mul3(dn, dot3(pole, dn))));
    return add3(add3(H, mul3(dn, x)), mul3(pp, h));
  }

  /* ---- box batching without per-vertex colour calls ------------------------------------
   * Boxes are bucketed by colour and written as plain numbers into reusable arrays. When flushed,
   * fill()/stroke() is called once per colour bucket instead of once per vertex (p5 builds a
   * p5.Color object for every call, which dominated the frame time). */
  const QB = new Map(), LB = new Map(), C8 = new Float64Array(24);
  const colKey = c => (((c[0] & 255) << 24) | ((c[1] & 255) << 16) | ((c[2] & 255) << 8) | ((c[3] == null ? 255 : c[3]) & 255)) >>> 0;
  function bucket(map, col) {
    const k = colKey(col);
    let b = map.get(k);
    if (!b) { b = { c: col, v: [], n: 0 }; map.set(k, b); }
    if (b.n === 0) b.c = col;
    return b;
  }
  /* each edge belongs to two faces; only faces / edges that can face the camera are emitted
   * (back faces are hidden behind opaque front faces anyway, so the picture is unchanged) */
  const EDGE_FACES = EDGES.map(([a, b]) => { const f = []; FACES.forEach((fc, i) => { if (fc.includes(a) && fc.includes(b)) f.push(i); }); return f; });
  const VIS = new Uint8Array(6);
  let EYE = null;
  function pushBox(P, col, edge) {
    let cx = 0, cy = 0, cz = 0;
    for (let i = 0; i < 24; i += 3) { cx += P[i]; cy += P[i + 1]; cz += P[i + 2]; }
    cx /= 8; cy /= 8; cz /= 8;
    for (let f = 0; f < 6; f++) {
      if (!EYE) { VIS[f] = 1; continue; }
      const fc = FACES[f];
      const fx = (P[fc[0] * 3] + P[fc[1] * 3] + P[fc[2] * 3] + P[fc[3] * 3]) * 0.25;
      const fy = (P[fc[0] * 3 + 1] + P[fc[1] * 3 + 1] + P[fc[2] * 3 + 1] + P[fc[3] * 3 + 1]) * 0.25;
      const fz = (P[fc[0] * 3 + 2] + P[fc[1] * 3 + 2] + P[fc[2] * 3 + 2] + P[fc[3] * 3 + 2]) * 0.25;
      VIS[f] = ((fx - cx) * (EYE.x - fx) + (fy - cy) * (EYE.y - fy) + (fz - cz) * (EYE.z - fz)) > 0 ? 1 : 0;
    }
    let b = bucket(QB, col), v = b.v, n = b.n;
    for (let f = 0; f < 6; f++) {
      if (!VIS[f]) continue;
      const fc = FACES[f];
      for (let q = 0; q < 4; q++) { const o = fc[q] * 3; v[n++] = P[o]; v[n++] = P[o + 1]; v[n++] = P[o + 2]; }
    }
    b.n = n;
    if (!edge) return;
    b = bucket(LB, edge); v = b.v; n = b.n;
    for (let e = 0; e < 12; e++) {
      const ef = EDGE_FACES[e];
      if (!VIS[ef[0]] && !VIS[ef[1]]) continue;
      const ed = EDGES[e], o0 = ed[0] * 3, o1 = ed[1] * 3;
      v[n++] = P[o0]; v[n++] = P[o0 + 1]; v[n++] = P[o0 + 2]; v[n++] = P[o1]; v[n++] = P[o1 + 1]; v[n++] = P[o1 + 2];
    }
    b.n = n;
  }
  const SGN = [[-1, -1, -1], [1, -1, -1], [1, 1, -1], [-1, 1, -1], [-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]];
  function orientedBox(c, F, U, S, hx, hy, hz) {
    for (let i = 0; i < 8; i++) {
      const g = SGN[i], f = g[0] * hx, u = g[1] * hy, s = g[2] * hz;
      C8[i * 3] = c.x + F.x * f + U.x * u + S.x * s;
      C8[i * 3 + 1] = c.y + F.y * f + U.y * u + S.y * s;
      C8[i * 3 + 2] = c.z + F.z * f + U.z * u + S.z * s;
    }
    return C8;
  }
  function segmentBox(A, B, w, d, pole) {
    let ax = B.x - A.x, ay = B.y - A.y, az = B.z - A.z;
    const len = Math.hypot(ax, ay, az) || 1;
    ax /= len; ay /= len; az /= len;
    let sx = ay * pole.z - az * pole.y, sy = az * pole.x - ax * pole.z, sz = ax * pole.y - ay * pole.x;
    if (Math.hypot(sx, sy, sz) < 1e-3) { sx = 0; sy = az; sz = -ay; }          /* cross(axis, (1,0,0)) */
    const sl = Math.hypot(sx, sy, sz) || 1;
    sx /= sl; sy /= sl; sz /= sl;
    let ux = sy * az - sz * ay, uy = sz * ax - sx * az, uz = sx * ay - sy * ax;
    const ul = Math.hypot(ux, uy, uz) || 1;
    ux /= ul; uy /= ul; uz /= ul;
    const mx = (A.x + B.x) * 0.5, my = (A.y + B.y) * 0.5, mz = (A.z + B.z) * 0.5, half = len * 0.5;
    for (let i = 0; i < 8; i++) {
      const g = SGN[i], x = g[0] * w, y = g[1] * half, z = g[2] * d;
      C8[i * 3] = mx + sx * x + ax * y + ux * z;
      C8[i * 3 + 1] = my + sy * x + ay * y + uy * z;
      C8[i * 3 + 2] = mz + sz * x + az * y + uz * z;
    }
    return C8;
  }
  function flushBoxes() {
    noStroke();
    beginShape(QUADS);
    for (const b of QB.values()) {
      if (!b.n) continue;
      const c = b.c, v = b.v, n = b.n;
      fill(c[0], c[1], c[2], c[3] == null ? 255 : c[3]);
      for (let i = 0; i < n; i += 3) vertex(v[i], v[i + 1], v[i + 2]);
      b.n = 0;
    }
    endShape();
    strokeWeight(1.4);
    noFill();
    beginShape(LINES);
    for (const b of LB.values()) {
      if (!b.n) continue;
      const c = b.c, v = b.v, n = b.n;
      stroke(c[0], c[1], c[2], c[3] == null ? 255 : c[3]);
      for (let i = 0; i < n; i += 3) vertex(v[i], v[i + 1], v[i + 2]);
      b.n = 0;
    }
    endShape();
  }

  function fabrik(pts, lens, base, target) {
    const n = lens.length;
    pts[n] = v3(target.x, target.y, target.z);
    for (let i = n - 1; i >= 0; i--) pts[i] = add3(pts[i + 1], mul3(nrm3(sub3(pts[i], pts[i + 1])), lens[i]));
    pts[0] = v3(base.x, base.y, base.z);
    for (let i = 0; i < n; i++) pts[i + 1] = add3(pts[i], mul3(nrm3(sub3(pts[i + 1], pts[i])), lens[i]));
    for (const q of pts) if (q.y > -3) q.y = -3;
  }

  /* six multi-segment antennae, same layout and look as the hero; solved with FABRIK
   * toward an idle sway target, the cursor (when nearby and active) or an alarm pose */
  function antennae(a, B, F, U, S, size, e, dt, edgeCol, dorm, alarm) {
    const t = a.spec.traits, K = eco().BASE.body;
    const kx = t.body.hx / K.hx, ky = t.body.h / K.h, kz = t.body.hz / K.hz;
    const mouseOn = typeof mouse !== 'undefined' && mouse.hit && typeof elapsed !== 'undefined' && (elapsed - mouse.lastMove) < 4.5 && !(typeof uiHover !== 'undefined' && uiHover);
    const dm = mouseOn ? Math.hypot(mouse.hit.x - a.x, mouse.hit.z - a.z) : 1e9;
    const att = mouseOn ? clamp(1 - dm / 520, 0, 1) : 0;
    const dark = typeof C !== 'undefined' && C.ant ? C.ant : [24, 28, 58];
    const pink = [255, 46, 147], amber0 = [255, 184, 0];
    const edge = alarm ? [255, 80, 96] : (a.acid || 0) > 0.4 ? amber0 : a.tint ? mixc(pink, a.tint, 0.7) : pink;
    const amber = [255, 184, 0];
    a.chains.forEach((c, ci) => {
      const d = ANT_DEFS[ci];
      let seg = d.seg.map(v => v * t.antennaScale);
      if (t.antennaDelta > 0) seg.push(seg[seg.length - 1] * 0.7);
      else if (t.antennaDelta < 0 && seg.length > 2) seg.pop();
      seg = seg.map(v => v * (0.56 + 0.44 * e));
      const total = seg.reduce((s, v) => s + v, 0);
      const bf = d.base[0] * kx * size, bu = d.base[1] * ky * size, bs = d.base[2] * kz * size;
      const base = add3(add3(add3(B, mul3(F, bf)), mul3(U, bu)), mul3(S, bs));
      const ph = elapsed * (0.7 + ci * 0.17) + ci * 1.9;
      const heat = a.heat || 0, alk = a.alk || 0, acidK = a.acid || 0, coldK = a.airCold || 0;
      const idleDir = nrm3(add3(add3(mul3(F, d.idle[0] * (1 - coldK * 0.2)), mul3(U, d.idle[1] + Math.sin(ph) * 0.25 + (dorm ? -0.9 : 0) - heat * 1.15 + coldK * 0.35)), mul3(S, (d.idle[2] + Math.cos(ph * 1.3) * 0.3) * (1 + heat * 0.95))));
      let target = add3(base, mul3(idleDir, total * 0.88));
      target = add3(target, v3(Math.sin(ph * 1.6) * 14 * size, Math.cos(ph * 1.1) * 8 * size, Math.cos(ph * 1.6) * 14 * size));
      if (att > 0.02 && !dorm && !alarm) {
        const toM = sub3(v3(mouse.hit.x, (mouse.hit.y || 0) - 48, mouse.hit.z), base);
        const mt = add3(base, mul3(nrm3(toM), Math.min(len3(toM), total * 0.97)));
        const k = Math.min(1, att * d.w);
        target = v3(target.x + (mt.x - target.x) * k, target.y + (mt.y - target.y) * k, target.z + (mt.z - target.z) * k);
      }
      if (acidK > 0.4 && !alarm) {
        const curl = nrm3(add3(add3(mul3(U, 1.08), mul3(F, -0.42)), mul3(S, -Math.sign(d.idle[2] || 1) * 0.52)));
        target = add3(base, mul3(curl, total * (0.34 + ci * 0.018)));
      }
      if (alk > 0.03) target = add3(target, v3(Math.sin(elapsed * 66 + ci * 1.7) * 6 * alk, Math.cos(elapsed * 71 + ci) * 5 * alk, Math.sin(elapsed * 63 + ci * 0.8) * 6 * alk));
      if (coldK > 0.05) target = add3(target, v3(Math.sin(elapsed * 52 + ci) * 3 * coldK, Math.cos(elapsed * 47 + ci) * 2 * coldK, Math.cos(elapsed * 55 + ci) * 3 * coldK));
      if (alarm) {
        const ad = nrm3(add3(mul3(U, 0.9), mul3(F, -0.5 + ci * 0.1)));
        target = add3(add3(base, mul3(ad, total * 0.95)), v3(Math.sin(elapsed * 38 + ci) * 6, Math.sin(elapsed * 31 + ci * 2) * 6, Math.cos(elapsed * 35 + ci) * 6));
      }
      const k = 1 - Math.exp(-dt * (alarm ? 22 : 9));
      c.tip = c.tip ? v3(c.tip.x + (target.x - c.tip.x) * k, c.tip.y + (target.y - c.tip.y) * k, c.tip.z + (target.z - c.tip.z) * k) : target;
      if (!c.pts || c.pts.length !== seg.length + 1) {
        c.pts = [base];
        for (let i = 0; i < seg.length; i++) c.pts.push(add3(c.pts[i], mul3(idleDir, seg[i])));
      }
      fabrik(c.pts, seg, base, c.tip);
      const n = seg.length, la = dorm ? 90 : 235;
      for (let i = 0; i < n; i++) {
        const w = Math.max(1.4, (3.4 - i * 0.55) * size);
        pushBox(segmentBox(c.pts[i], c.pts[i + 1], w, w, v3(0, -1, 0)), [...dark, 255], [...edge, la]);
        if (i > 0) pushBox(orientedBox(c.pts[i], F, U, S, w * 0.78, w * 0.78, w * 0.78), dorm ? JOINT_DORM : AMBER_FILL, dorm ? JOINT_DORM_EDGE : AMBER_EDGE);
      }
      const tipc = a.tint || pink, tr = 3.2 * size + 0.6;
      pushBox(orientedBox(c.pts[n], F, U, S, tr, tr, tr), [tipc[0], tipc[1], tipc[2], dorm ? 140 : 235], [tipc[0], tipc[1], tipc[2], 230]);
    });
  }

  function drawAgent(a, dt, lensMode) {
    EYE = typeof cam !== 'undefined' && cam.eye ? cam.eye : null;
    const t = a.spec.traits;
    const size = growthScale(a.growth), e = growthEase(a.growth);
    const hx = t.body.hx * size, hy = t.body.hy * size, hz = t.body.hz * size, hh = t.body.h * size;
    const l1 = eco().BASE.l1 * t.legScale * (0.62 + 0.38 * e), l2 = eco().BASE.l2 * t.legScale * (0.62 + 0.38 * e);
    const dorm = a.state === 'dormant', def = a.state === 'startled';
    const F = v3(Math.cos(a.a), 0, Math.sin(a.a)), S = v3(-Math.sin(a.a), 0, Math.cos(a.a)), U = v3(0, -1, 0);
    const acid = (a.acid || 0) > 0.4, airCold = a.airCold || 0;
    const sink = dorm ? 9 : acid ? 5 : 0;
    const bob = Math.sin(a.phase * 2) * 2.4 * Math.min(1, a.v / 40) + Math.sin(elapsed * 52 + a.phase * 7) * 1.6 * airCold;
    const B = v3(a.x, -(hh + bob - sink) - ((a.gy || 0) - (window.NF_ANOM ? window.NF_ANOM.sink(a.x, a.z) : 0)), a.z);
    const clan = CLAN[a.clan % CLAN.length];
    const base = a.tint || [25, 242, 255];
    const alpha = dorm ? 90 : 235;
    const cold = Math.max(clamp((t.temp[0] - a.localTemp) / 10, 0, 1), airCold);
    let hull = mixc(mixc([34, 38, 68], [12, 38, 96], cold * 0.8), [5, 9, 20], dorm ? 0.7 : 0);
    if (a.tint) hull = mixc(hull, a.tint, 0.12);
    const edge = def ? [255, 62, 86] : dorm ? [30, 90, 150] : acid ? [255, 184, 0] : airCold > 0.05 ? mixc(base, [70, 130, 255], airCold * 0.6) : base;

    pushBox(orientedBox(B, F, U, S, hx, hy, hz), [...hull, 255], [...edge, alpha]);
    pushBox(orientedBox(add3(B, mul3(U, hy - 1)), F, U, S, hx - 12 * size, 2.5, hz - 10 * size), [18, 20, 40, 255], [...clan, dorm ? 90 : 210]);
    pushBox(orientedBox(add3(B, mul3(F, hx + 1)), F, U, S, 1.5, hy - 5 * size, hz - 8 * size), [14, 16, 34, 255], [255, 184, 0, dorm ? 90 : 210]);

    /* legs: analytic 2-bone IK on a phase-driven foot cycle */
    const speed = Math.abs(a.v);
    const stride = STRIDE * size * Math.min(1, speed / 18), lift = Math.min(1, speed / 24) * 24 * size;
    for (let i = 0; i < 4; i++) {
      const [hf, hs] = HERO_HIP[i];
      const lf = hf * hx, ls = hs * (hz - 4 * size);
      const hip = add3(add3(add3(B, mul3(F, lf)), mul3(U, -hy + 4)), mul3(S, ls));
      const ph = a.phase + (i === 0 || i === 3 ? 0 : Math.PI);
      const sw = Math.sin(ph), up = Math.max(0, Math.cos(ph));
      const fxw = hip.x + F.x * stride * sw, fzw = hip.z + F.z * stride * sw;
      const foot = v3(fxw, -GH(fxw, fzw) - up * lift, fzw);
      const knee = twoBone(hip, foot, l1, l2, F);
      const colU = mixc([28, 32, 60], [10, 30, 70], cold * 0.6), colL = mixc([46, 50, 90], [14, 36, 80], cold * 0.55);
      pushBox(segmentBox(hip, knee, 6.5, 6.5, F), [...colU, 255], [...edge, dorm ? 65 : 200]);
      pushBox(segmentBox(knee, foot, 9.5, 8.5, F), [...colL, 255], [...edge, dorm ? 75 : 230]);
      /* footfall → sound / print, rate limited by the audio module */
      const down = up < 0.02 && a.v > 12;
      if (down && !a.stepSide[i]) { a.stepSide[i] = 1; if (window.NF_RHYTHM) window.NF_RHYTHM.foot({ id: a.id, x: foot.x, z: foot.z, a: a.a, side: i & 1, v: a.v, walk: a.walk, spec: a.spec, growth: a.growth, energy: a.energy, dist: a.dist || 0 }); if (a.audible) audio('agentStep', { x: foot.x, z: foot.z, side: i & 1, dist: a.dist, spec: a.spec, growth: a.growth, energy: a.energy }); }
      else if (up > 0.2) a.stepSide[i] = 0;
    }

    antennae(a, B, F, U, S, size, e, dt, edge, dorm, def);

    flushBoxes();

    /* soft shadow */
    noStroke();
    fill(0, 0, 0, 110);
    beginShape();
    for (const [f, s] of [[1, 1], [1, -1], [-1, -1], [-1, 1]]) { const sx = a.x + F.x * f * hx * 1.1 + S.x * s * hz * 1.05, sz = a.z + F.z * f * hx * 1.1 + S.z * s * hz * 1.05; vertex(sx, -(TERR() ? 1.6 : 0.4) - GH(sx, sz), sz); }
    endShape(CLOSE);
    void lensMode;
  }

  function ringAt(x, z, r, col, alpha, w) {
    noFill();
    stroke(col[0], col[1], col[2], alpha);
    strokeWeight(w || 1.2);
    beginShape(LINES);
    const seg = 40;
    for (let i = 0; i < seg; i++) {
      const a0 = i / seg * Math.PI * 2, a1 = (i + 1) / seg * Math.PI * 2;
      const x0 = x + Math.cos(a0) * r, z0 = z + Math.sin(a0) * r, x1 = x + Math.cos(a1) * r, z1 = z + Math.sin(a1) * r, o = TERR() ? 1.6 : 0.8;
      vertex(x0, -o - GH(x0, z0), z0);
      vertex(x1, -o - GH(x1, z1), z1);
    }
    endShape();
  }

  /* traces of the dead: one faint ring per individual, one notch per winter it lived through, colour = how it ended.
   * Fades slowly; at most 8 are kept, drawn as one small LINES shape each. */
  const GRAVE_COL = { age: [143, 180, 192], starve: [255, 184, 0], exposure: [255, 184, 0], cull: [255, 46, 147] };
  function drawGraves() {
    if (!P.graves.length) return;
    noFill();
    for (const g of P.graves) {
      const c = GRAVE_COL[g.kind] || GRAVE_COL.age, fade = clamp(1 - (P.t - g.died) / 2400, 0, 1);
      const on = P.cardOn && P.cardGrave === g, a = (on ? 190 + 50 * Math.sin(elapsed * 4) : 50 + 60 * fade);
      stroke(c[0], c[1], c[2], a);
      strokeWeight(on ? 1.6 : 1.1);
      const o = TERR() ? 1.4 : 0.7, seg = 20, r = 18;
      beginShape(LINES);
      for (let i = 0; i < seg; i++) {
        const a0 = i / seg * 6.2832, a1 = (i + 1) / seg * 6.2832;
        const x0 = g.x + Math.cos(a0) * r, z0 = g.z + Math.sin(a0) * r, x1 = g.x + Math.cos(a1) * r, z1 = g.z + Math.sin(a1) * r;
        vertex(x0, -o - GH(x0, z0), z0); vertex(x1, -o - GH(x1, z1), z1);
      }
      const n = Math.min(8, g.winters | 0);
      for (let i = 0; i < n; i++) {
        const t = i / 8 * 6.2832 - 1.5708, ca = Math.cos(t), sa = Math.sin(t);
        const x0 = g.x + ca * (r + 3), z0 = g.z + sa * (r + 3), x1 = g.x + ca * (r + 10), z1 = g.z + sa * (r + 10);
        vertex(x0, -o - GH(x0, z0), z0); vertex(x1, -o - GH(x1, z1), z1);
      }
      endShape();
    }
  }

  function draw(dt) {
    if (!P.ready || typeof cr === 'undefined' || !cr) return;
    const lensMode = typeof lens !== 'undefined' ? lens : 0;
    /* audible = closest two individuals only (voice budget) */
    const byDist = P.agents.map(a => ({ a, d: Math.hypot(a.x - cr.x, a.z - cr.z) })).sort((p, q) => p.d - q.d);
    byDist.forEach((o, i) => { o.a.audible = i < 2 && o.d < 650; o.a.dist = o.d; });
    for (const a of P.agents) drawAgent(a, dt, lensMode);
    drawGraves();

    /* selection / lens overlays (flat rings, batched per individual) */
    const sel = selectedObject();
    const pulse = 0.6 + 0.4 * Math.sin(elapsed * 4);
    if (sel && sel !== 'hero') ringAt(sel.x, sel.z, 110, [255, 255, 255], 110 * pulse, 1.6);
    else if (sel === 'hero') ringAt(cr.x, cr.z, 110, [255, 255, 255], 70 * pulse, 1.2);
    if (lensMode === 1) {
      const items = P.agents.map(a => ({ x: a.x, z: a.z, T: a.localTemp })).concat([{ x: cr.x, z: cr.z, T: cr.localTemp == null ? 15 : cr.localTemp }]);
      for (const it of items) { const k = clamp((it.T + 5) / 55, 0, 1); const c = mixc([62, 176, 255], [255, 90, 40], k); ringAt(it.x, it.z, 92, c, 150, 2); ringAt(it.x, it.z, 100, c, 60, 1); }
    } else if (lensMode === 2) {
      const items = P.agents.map(a => ({ x: a.x, z: a.z, S: a.symbiosis })).concat([{ x: cr.x, z: cr.z, S: cr.symbiosis || 0 }]);
      for (const it of items) { const k = clamp(it.S / 100, 0, 1); ringAt(it.x, it.z, 70 + k * 40, [70, 255, 168], 80 + 90 * k, 1.6); }
    }
  }

  function selectedObject() {
    if (P.selected === 'hero') return 'hero';
    const a = P.agents.find(x => x.id === P.selected);
    return a || 'hero';
  }

  /* ---------------------------------------------------------------- selection */
  function trySelect(p) {
    let best = null, bestD = 120;
    for (const a of P.agents) {
      const d = Math.hypot(a.x - p.x, a.z - p.z);
      if (d < bestD) { bestD = d; best = a; }
    }
    if (best) { P.selected = best.id; showCard(); audio('identify'); updatePanel(); return true; }
    if (Math.hypot(cr.x - p.x, cr.z - p.z) < 120) { P.selected = 'hero'; showCard(); updatePanel(); return false; }
    let gb = null, gd = 70;
    for (const g of P.graves) { const d = Math.hypot(g.x - p.x, g.z - p.z); if (d < gd) { gd = d; gb = g; } }
    if (gb) { showCard(gb); audio('identify'); return true; }
    return false;
  }
  function camTarget() {
    const s = selectedObject();
    return s && s !== 'hero' ? { x: s.x, z: s.z } : null;
  }
  function deselect() { P.selected = 'hero'; P.cardOn = false; P.cardGrave = null; updatePanel(); }

  /* ---------------------------------------------------------------- UI */
  function el(id) { return document.getElementById(id); }

  function stateLabel(a) {
    const m = a.survival ? a.survival.mode : '';
    return a.state === 'dormant' ? 'DORMANT' : a.state === 'startled' ? 'STARTLED' : a.state === 'feeding' ? 'FEEDING' : m ? m.toUpperCase() : 'IDLE';
  }

  function updatePanel() {
    const d = P.dom;
    if (!d.count) return;
    const S = ecoState();
    const n = P.agents.length + 1;
    d.count.textContent = `${n} / ${P.cap}`;
    const capR = el('capRange'), capN = el('capNumber'), capNote = el('capNote');
    if (capR && document.activeElement !== capR) capR.value = String(P.cap);
    if (capN && document.activeElement !== capN) capN.value = String(P.cap);
    if (capNote) capNote.textContent = n >= P.cap ? `已達上限 ${n} / ${P.cap}：不再繁殖或放生。` : `還能容納 ${P.cap - n} 隻。放生的個體會出現在游標落點（或熱泉外圈）。`;
    d.scale.forEach(b => { const on = Number(b.dataset.scale) === SCALES[P.scaleIdx]; b.classList.toggle('is-active', on); b.setAttribute('aria-pressed', String(on)); });
    d.note.textContent = trialActive()
      ? '考驗進行中：時間倍率暫時固定為 ×1。'
      : P.scaleIdx ? `加速族群模擬 ×${SCALES[P.scaleIdx]}：只加速生態時鐘（能量、生長、季節、繁殖），不是真實演化時間。`
        : '族群會依能量、季節與擁擠度自行繁殖與死亡。可用 ×2 / ×4 加速生態時鐘。';

    /* roster */
    const rows = [];
    const hero = { id: S && S.specimen ? S.specimen.id : '--', gen: S && S.specimen ? S.specimen.generation : 1, vit: cr.vitality || 0, mode: cr.survival ? cr.survival.mode : '', growth: cr.growth == null ? 1 : cr.growth, clan: 0, isHero: true };
    const all = [hero].concat(P.agents.map(a => ({ id: a.id, gen: a.spec.generation, vit: a.vitality, mode: stateLabel(a), growth: a.growth, clan: a.clan, isHero: false })));
    for (const r of all) {
      const sel = (P.selected === 'hero' && r.isHero) || P.selected === r.id;
      const c = CLAN[r.clan % CLAN.length];
      rows.push(`<button type="button" class="pop-row${sel ? ' is-selected' : ''}" data-id="${r.isHero ? 'hero' : r.id}" style="--clan:${c.join(',')}"><i></i><b>${fmtId(r.id)}${r.isHero ? ' ★' : ''}</b><span>G${String(r.gen).padStart(2, '0')}</span><span>${r.growth < 1 ? Math.round(r.growth * 100) + '%' : 'ADULT'}</span><span class="pop-vit"><em style="width:${clamp(r.vit, 0, 100)}%"></em></span><small>${String(r.mode).toUpperCase().slice(0, 9)}</small></button>`);
    }
    d.roster.innerHTML = rows.join('');

    /* selected individual */
    const so = selectedObject();
    let spec, vit, en, hab, sym, st, age;
    if (so === 'hero') {
      spec = S && S.specimen; vit = cr.vitality; en = cr.energy; hab = cr.habitat; sym = cr.symbiosis; st = cr.survival ? cr.survival.reason : '';
    } else { spec = so.spec; vit = so.vitality; en = so.energy; hab = so.habitat; sym = so.symbiosis; st = so.survival ? so.survival.reason : ''; }
    if (spec) {
      const t = spec.traits;
      d.selected.innerHTML = `<div class="pop-sel-head"><b>${spec.id}</b><span>${so === 'hero' ? 'HERO' : 'FOLLOW'} · GEN ${String(spec.generation).padStart(2, '0')}</span></div>`
        + `<div class="pop-sel-grid"><div><span>PARENT</span><b>${spec.parent || 'FOUNDER'}</b></div><div><span>DRIVE</span><b>${st || '--'}</b></div>`
        + `<div><span>ENERGY</span><b>${Math.round(en || 0)}</b></div><div><span>HABITAT</span><b>${Math.round(hab || 0)}</b></div>`
        + `<div><span>SYMBIONT</span><b>${Math.round(sym || 0)}</b></div><div><span>VITAL</span><b>${Math.round(vit || 0)}</b></div>`
        + `<div><span>LEG</span><b>${t.legScale.toFixed(2)}</b></div><div><span>MASS</span><b>${eco().massOf(t).toFixed(2)}</b></div>`
        + `<div><span>SENSOR</span><b>${t.sensor.toFixed(2)}</b></div><div><span>TEMP</span><b>${t.temp[0].toFixed(1)}~${t.temp[1].toFixed(1)}°</b></div></div>`;
    }

    /* trait statistics vs founders */
    const cur = meanTraits(livingSpecs());
    if (!P.founder) P.founder = cur;
    const f = P.founder;
    const dlt = (a, b, d = 2) => { const x = a - b; return `${x >= 0 ? '+' : ''}${x.toFixed(d)}`; };
    d.stats.innerHTML = `<div><span>MEAN LEG</span><b>${cur.leg.toFixed(2)}</b><em>${dlt(cur.leg, f.leg)}</em></div>`
      + `<div><span>MEAN MASS</span><b>${cur.mass.toFixed(2)}</b><em>${dlt(cur.mass, f.mass)}</em></div>`
      + `<div><span>TEMP MIN</span><b>${cur.tmin.toFixed(1)}</b><em>${dlt(cur.tmin, f.tmin, 1)}</em></div>`
      + `<div><span>TEMP MAX</span><b>${cur.tmax.toFixed(1)}</b><em>${dlt(cur.tmax, f.tmax, 1)}</em></div>`
      + `<div><span>BIRTHS</span><b>${P.births}</b><em>DEATHS ${P.deaths}</em></div>`
      + `<div><span>WINTER</span><b>${Math.round((S ? S.winter : 0) * 100)}%</b><em>${S ? 'SEASON 0' + (S.seasonPhase + 1) : ''}</em></div>`;

    d.log.innerHTML = P.log.length ? P.log.slice(0, 8).map(l => `<div class="gen-row"><b>${l.type}</b><span>${String(l.text).replace(/^(BIRTH|DEATH) \/\/ /, '')}</span></div>`).join('') : '<div class="gen-row"><span>尚無出生／死亡紀錄。</span></div>';

    if (d.offline) d.offline.textContent = P.offline
      ? `OFFLINE // 離開 ${fmtTime(P.offline.seconds)}：族群 ${P.offline.before}→${P.offline.after}（出生 ${P.offline.births}／死亡 ${P.offline.deaths}），約 ${P.offline.seasons} 次季節切換（模擬估計，非逐秒模擬）。`
      : 'OFFLINE // 尚無離線族群估算。';

    if (d.follow) {
      d.follow.hidden = !(so && so !== 'hero');
      if (so && so !== 'hero') d.follow.textContent = `FOLLOW // ${so.id} · GEN ${String(so.spec.generation).padStart(2, '0')} · Esc 返回主角`;
    }
  }

  function fmtTime(sec) {
    const s = Math.max(0, Math.floor(sec)), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
    return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  }

  function bindUi() {
    const d = P.dom;
    d.count = el('popCount'); d.roster = el('popRoster'); d.selected = el('popSelected'); d.stats = el('popStats');
    d.log = el('popLog'); d.note = el('popNote'); d.offline = el('popOffline'); d.follow = el('followBadge');
    d.scale = [...document.querySelectorAll('.pop-scale')];
    d.scale.forEach(b => b.addEventListener('click', () => { P.scaleIdx = Math.max(0, SCALES.indexOf(Number(b.dataset.scale))); audio('ui'); updatePanel(); }));
    if (d.roster) d.roster.addEventListener('click', e => {
      const row = e.target.closest('.pop-row');
      if (!row) return;
      P.selected = row.dataset.id;
      showCard();
      audio('identify');
      updatePanel();
    });
    const hook = (id, fn) => { const b = el(id); if (b) b.addEventListener('click', () => { audio('ui'); fn(); }); };
    hook('releaseLegs', () => release('legs'));
    hook('releaseHull', () => release('hull'));
    hook('releaseAnt', () => release('antennae'));
    hook('cullBtn', () => cull());
    const cap = el('capRange'), capN = el('capNumber');
    if (cap) {
      const apply = () => { setCap(Number(cap.value)); if (capN) capN.value = String(P.cap); };
      cap.addEventListener('input', () => { audio('tick'); apply(); });
      if (capN) capN.addEventListener('change', () => { cap.value = capN.value; apply(); });
    }
    const reset = el('popReset');
    if (reset) reset.addEventListener('click', () => { resetPopulation(); audio('reset'); });
    window.addEventListener('keydown', e => {
      if (e.key === 'Escape' && !(e.target && /^(INPUT|TEXTAREA)$/.test(e.target.tagName))) deselect();
    });
  }

  /* ---- viewer controls: release / remove / cap ------------------------------------ */
  function release(kind) {
    if (!P.ready) return false;
    const v = String(kind || 'legs').toLowerCase() === 'ant' ? 'antennae' : String(kind || 'legs').toLowerCase();
    if (!['legs', 'hull', 'antennae'].includes(v)) return false;
    if (P.agents.length + 1 >= P.cap) { note(`POPULATION // 族群已達上限（${P.agents.length + 1} / ${P.cap}），無法放生。`, 'warn'); return false; }
    const E = eco();
    let spec = null;
    for (let k = 0; k < 24; k++) {
      spec = E.makeSpecimen(E.hashSeed(Date.now() & 0xffffff, P.births + P.deaths + k, 0xAB, k * 31));
      if (spec.traits.temp[1] >= 40 && spec.traits.temp[0] <= 7) break;
    }
    const t = spec.traits;
    if (v === 'legs') { t.legScale *= 1.10; t.speed *= 1.06; t.temp[1] += 2; t.body.hx *= 0.95; }
    else if (v === 'hull') { t.body.hx *= 1.08; t.body.hz *= 1.1; t.temp[0] -= 2; t.temp[1] += 2; t.metabolism *= 0.95; }
    else { t.antennaDelta = Math.min(1, t.antennaDelta + 1); t.sensor *= 1.12; t.chemAffinity *= 1.1; t.antennaScale *= 1.08; }
    E.clampTraits(t);
    let x, z;
    const m = typeof mouse !== 'undefined' ? mouse.hit : null;
    if (m && Math.hypot(m.x, m.z) < CFG.arena - 70 && ventDist(m.x, m.z) > CFG.ventR + 30 && Math.hypot(m.x - cr.x, m.z - cr.z) > 150) { x = m.x; z = m.z; }
    else { const ang = Math.random() * Math.PI * 2; x = clamp(vent.x + Math.cos(ang) * 330, -CFG.arena + 60, CFG.arena - 60); z = clamp(vent.z + Math.sin(ang) * 330, -CFG.arena + 60, CFG.arena - 60); }
    const a = makeAgent(spec, x, z, 1, 62, 3);
    a.origin = 'release';
    lifeEvent(a, 'release');
    P.agents.push(a);
    P.selected = a.id;
    showCard();
    const text = `RELEASE // ${spec.id} · ${v.toUpperCase()} 型 · 腿長 ${t.legScale.toFixed(2)} · 耐溫 ${t.temp[0].toFixed(1)}~${t.temp[1].toFixed(1)}°C`;
    pushLog('RELEASE', text);
    note(text, 'ok');
    audio('birth', { x, z });
    updatePanel();
    return true;
  }
  function cull() {
    const so = selectedObject();
    if (so === 'hero') { note('POPULATION // 主角是觀測標本，不能移除；請先點選背景個體。', 'warn'); return false; }
    P.lastCull = Date.now();
    kill(so, '人為移除', 'cull');
    updatePanel();
    return true;
  }
  function setCap(n) {
    P.cap = clamp(Math.round(n), 1, CAP);
    note(`POPULATION // 族群上限 → ${P.cap}（目前 ${P.agents.length + 1}）。${P.agents.length + 1 > P.cap ? '超出的個體不會被移除，但不會再繁殖。' : ''}`, 'sys');
    updatePanel();
  }
  function report() {
    note(`POPULATION // ${P.agents.length + 1} / ${P.cap} · 出生 ${P.births} · 死亡 ${P.deaths} · 冬季 ${Math.round((ecoState().winter || 0) * 100)}%`, 'scan');
    const S = ecoState();
    note(`  ★ ${S.specimen.id} G${String(S.specimen.generation).padStart(2, '0')} ${cr.survival ? cr.survival.mode : ''} E${Math.round(cr.energy || 0)}`, 'scan');
    for (const a of P.agents) note(`  ${a.id} G${String(a.spec.generation).padStart(2, '0')} ${a.survival ? a.survival.mode : ''} E${Math.round(a.energy)} 年齡 ${Math.round(a.age)}s`, 'scan');
  }

  function resetPopulation() {
    spawnFounders();
    P.selected = 'hero';
    P.founder = meanTraits(livingSpecs());
    P.offline = null;
    save();
    updatePanel();
    note('POPULATION // 族群已重置為兩位創始個體（由主角 seed 推導，可重現）。', 'sys');
  }

  /* ---------------------------------------------------------------- scripted story (tour.js)
   * begin() keeps a snapshot of the real colony, sets a fixed cast (a juvenile and an old founder) and turns off
   * natural births and the colony floor, so the story always plays the same. end() puts the real colony back.
   * Nothing is saved to storage while a story runs. */
  function scriptBegin() {
    if (SC.on || !P.ready) return null;
    SC.snap = JSON.parse(JSON.stringify(pack()));
    SC.on = true;
    spawnFounders();
    P.cap = Math.max(P.cap, 4); P.scaleIdx = 0; P.selected = 'hero'; P.cardOn = false; P.cardGrave = null; P.lastPhase = null;
    const juv = P.agents[0], elder = P.agents[1];
    elder.life = 725; elder.age = 540;                  /* about 80 % of a life when the fast-forward starts, and ~140 life-seconds left */
    SC.ids = { juv: juv.id, elder: elder.id };
    updatePanel();
    return SC.ids;
  }
  function scriptEnd() {
    if (!SC.on) return;
    SC.on = false;
    if (SC.snap) { applyData(SC.snap); }
    SC.snap = null; SC.ids = null;
    P.selected = 'hero'; P.cardOn = false; P.cardGrave = null; P.lastPhase = null; P.floorT = 0;
    save(); updatePanel();
  }
  const scriptApi = {
    begin: scriptBegin,
    end: scriptEnd,
    on: () => SC.on,
    ids: () => SC.ids,
    speed: i => { P.scaleIdx = clamp(i | 0, 0, SCALES.length - 1); },
    migrant: (ang, dist, way) => { const a = spawnMigrant(ang, dist, way); if (SC.ids) SC.ids.migrant = a.id; return a.id; },
    birth: () => { const S = ecoState(); const c = spawnChild(S.specimen, cr.x, cr.z, S.specimen.id, 0); if (SC.ids) SC.ids.child = c.id; return c.id; },
    die: id => { const a = P.agents.find(x => x.id === id); if (a) kill(a, '壽終（模擬壽命）', 'age'); return !!a; },
    follow: id => { const a = P.agents.find(x => x.id === id); if (!a) return false; P.selected = a.id; showCard(); updatePanel(); return true; },
    trace: () => { const g = P.graves[P.graves.length - 1]; if (!g) return null; P.selected = 'hero'; showCard(g); updatePanel(); return g; },
    overview: () => { P.selected = 'hero'; P.cardOn = false; P.cardGrave = null; updatePanel(); },
    find: id => P.agents.find(x => x.id === id) || null
  };

  /* ---------------------------------------------------------------- init */
  /* put a saved / snapshot state into P (no offline estimate) */
  function applyData(data) {
    P.t = data.t || 0; P.births = data.births || 0; P.deaths = data.deaths || 0; P.heroCd = data.heroCd == null ? 45 : data.heroCd;
    P.cap = clamp(data.cap | 0 || DEFAULT_CAP, 1, CAP);
    P.scaleIdx = clamp(data.scaleIdx | 0, 0, SCALES.length - 1); P.log = data.log || []; P.founder = data.founder || null;
    P.graves = Array.isArray(data.graves) ? data.graves.slice(-8) : []; P.heroLife = Object.assign({ seasons: 0, winters: 0, kids: 0, wt: [] }, data.heroLife || {});
    P.agents = data.agents.map(s => {
      const a = makeAgent(s.spec, s.x, s.z, s.growth, s.energy, s.clan);
      a.symbiosis = s.symbiosis; a.cd = s.cd; a.born = s.born; if (s.age != null) { a.age = s.age; a.life = s.life; }
      a.origin = s.origin || 'founder'; a.hist = Array.isArray(s.hist) ? s.hist : []; a.seasons = s.seasons | 0; a.winters = s.winters | 0; a.kids = s.kids | 0;
      return a;
    });
  }

  function init() {
    if (P.ready) return;
    const S = ecoState();
    if (!eco() || !S || !S.specimen) return;
    bindUi();
    const data = load();
    if (data && data.heroSeed === S.specimen.seed) {
      applyData(data);
      if (!P.agents.length) spawnFounders();
      P.ready = true;
      P.offline = offlineEstimate(data);
      if (P.offline) { note(`OFFLINE // 離開 ${fmtTime(P.offline.seconds)}；族群 ${P.offline.before}→${P.offline.after}（出生 ${P.offline.births}／死亡 ${P.offline.deaths}）· 模擬估計。`, 'sys'); }
    } else {
      spawnFounders();
      P.ready = true;
    }
    if (!P.founder) P.founder = meanTraits(livingSpecs());
    updatePanel();
    window.addEventListener('pagehide', save);
  }

  window.NF_POP = {
    init, update, draw, scale, trySelect, camTarget, deselect, resetPopulation, release, cull, setCap, report,
    selectedObject,
    script: scriptApi,
    get graves() { return P.graves; },
    get heroLife() { return P.heroLife; },
    get state() { return P; },
    get agents() { return P.agents; },
    get ready() { return P.ready; },
    get cap() { return P.cap; }
  };
})();
