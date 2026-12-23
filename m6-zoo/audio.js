/* NEON FAUNA / procedural audio system v2
 * Seven modules (environment, creature, behavior, growth, interaction, alert,
 * interface), all synthesized with Web Audio. No audio files, no network.
 *
 * - Sound stays OFF after every page load. It starts only when the viewer
 *   presses INITIALIZE AUDIO (browser autoplay rule + the project brief).
 * - Sim-derived events are detected by polling the live state in update()
 *   (called once per draw), so growth sounds follow the real growth value,
 *   not a fixed timer.
 * - Companion creatures heard in the distance are an audio-layer simulation:
 *   the canvas still shows a single specimen.
 */
(() => {
  'use strict';

  const AC = window.AudioContext || window.webkitAudioContext;
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const rnd = (a, b) => a + Math.random() * (b - a);
  const pick = arr => arr[Math.floor(Math.random() * arr.length)];
  const smooth01 = t => { t = clamp(t, 0, 1); return t * t * (3 - 2 * t); };

  /* ---- live state accessors (all optional; audio must never throw) ---- */
  const G = {
    cr: () => (typeof cr !== 'undefined' ? cr : null),
    env: () => (typeof ENV !== 'undefined' ? ENV : null),
    vent: () => (typeof vent !== 'undefined' ? vent : null),
    cfg: () => (typeof CFG !== 'undefined' ? CFG : null),
    cam: () => (typeof cam !== 'undefined' ? cam : null),
    mouse: () => (typeof mouse !== 'undefined' ? mouse : null),
    elapsed: () => (typeof elapsed !== 'undefined' ? elapsed : 0),
    uiHover: () => (typeof uiHover !== 'undefined' ? uiHover : false),
    eco: () => (window.NF_ECO ? window.NF_ECO.state : null)
  };

  const CATS = ['environment', 'creature', 'behavior', 'growth', 'interaction', 'alert', 'interface'];
  const CAT_DEFAULT_VOL = { environment: 1, creature: 1, behavior: 1, growth: 1, interaction: 0.9, alert: 1, interface: 0.7 };
  const MASTER_DEFAULT = 0.85;
  const MAX_VOICES = 44;
  const SOFT_VOICES = 30;

  let ctx = null;
  let shaper = null;
  let built = false;
  let userStarted = false;
  let muted = false;
  let failed = false;
  let installed = false;
  let lastEvent = '';
  let voices = 0;
  let masterVol = MASTER_DEFAULT;

  let master, makeup, comp, limiter, noiseBuf, brownBuf, rvIn, rvOut;
  const cat = {};
  const lastFire = Object.create(null);
  const L = {}; /* continuous layers */

  /* ======================================================================
   * core helpers
   * ==================================================================== */
  const now = () => (ctx ? ctx.currentTime : 0);
  const smoothParam = (p, v, tc = 0.12) => { if (p) p.setTargetAtTime(v, now(), tc); };
  const disc = (...nodes) => { for (const n of nodes) { if (n) try { n.disconnect(); } catch (_) { /* ignore */ } } };

  function ready() { return built && ctx && ctx.state === 'running' && !muted; }
  function catOn(name) { return !!(cat[name] && cat[name].on); }
  function cool(name, sec) {
    const t = now();
    if (t - (lastFire[name] ?? -99) < sec) return false;
    lastFire[name] = t;
    return true;
  }
  function budget(prio) {
    if (prio === 'high') return voices < MAX_VOICES;
    return voices < SOFT_VOICES;
  }

  /* pan relative to the camera's right vector, distance relative to camera */
  function panFor(x, z) {
    const camera = G.cam();
    const c = G.cr();
    if (!Number.isFinite(x)) return 0;
    const cx = camera && Number.isFinite(camera.cx) ? camera.cx : (c ? c.x : 0);
    const cz = camera && Number.isFinite(camera.cz) ? camera.cz : (c ? c.z : 0);
    let rx = 1, rz = 0;
    if (camera && camera.fwd) {
      rx = -camera.fwd.z; rz = camera.fwd.x;
      const m = Math.hypot(rx, rz) || 1; rx /= m; rz /= m;
    }
    const px = x - cx, pz = Number.isFinite(z) ? z - cz : 0;
    return clamp((px * rx + pz * rz) / 520, -1, 1) * 0.9;
  }

  function makeBuffers() {
    const sr = ctx.sampleRate;
    noiseBuf = ctx.createBuffer(1, sr * 2, sr);
    const n = noiseBuf.getChannelData(0);
    for (let i = 0; i < n.length; i++) n[i] = Math.random() * 2 - 1;
    brownBuf = ctx.createBuffer(1, sr * 3, sr);
    const b = brownBuf.getChannelData(0);
    let last = 0, peak = 0.0001;
    for (let i = 0; i < b.length; i++) { last = (last + 0.02 * (Math.random() * 2 - 1)) / 1.02; b[i] = last; if (Math.abs(last) > peak) peak = Math.abs(last); }
    for (let i = 0; i < b.length; i++) b[i] /= peak;
  }

  function makeReverb() {
    const sr = ctx.sampleRate;
    const len = Math.floor(sr * 1.9);
    const ir = ctx.createBuffer(2, len, sr);
    for (let ch = 0; ch < 2; ch++) {
      const d = ir.getChannelData(ch);
      let lp = 0;
      for (let i = 0; i < len; i++) {
        const t = i / len;
        lp += 0.35 * ((Math.random() * 2 - 1) - lp);
        d[i] = lp * Math.pow(1 - t, 2.6);
      }
    }
    const conv = ctx.createConvolver();
    conv.buffer = ir;
    rvIn = ctx.createGain();
    rvOut = ctx.createGain();
    rvOut.gain.value = 0.7;
    rvIn.connect(conv);
    conv.connect(rvOut);
    rvOut.connect(master);
  }

  /* build the tail for one voice: [lowpass by distance] -> [pan] -> dry/wet */
  function sink(catName, o) {
    const c = cat[catName];
    const nodes = [];
    const inp = ctx.createGain();
    nodes.push(inp);
    let tail = inp;
    const far = clamp(o.far || 0, 0, 1);
    if (far > 0.02) {
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 9000 - far * 7200;
      tail.connect(lp); tail = lp; nodes.push(lp);
    }
    const pv = o.pan != null ? o.pan : (o.x != null ? panFor(o.x, o.z) : 0);
    if (pv && typeof ctx.createStereoPanner === 'function') {
      const p = ctx.createStereoPanner();
      p.pan.value = clamp(pv, -1, 1);
      tail.connect(p); tail = p; nodes.push(p);
    }
    const dry = ctx.createGain();
    dry.gain.value = (1 - far * 0.5) * (o.vol ?? 1);
    tail.connect(dry); dry.connect(c.in); nodes.push(dry);
    const wetAmt = (o.wet || 0) + far * 0.55;
    if (wetAmt > 0.01) {
      const w = ctx.createGain();
      w.gain.value = wetAmt * 0.55 * c.vol;
      tail.connect(w); w.connect(rvIn); nodes.push(w);
    }
    return { inp, nodes };
  }

  function gate(catName, o) {
    return ready() && catOn(catName) && budget(o.prio);
  }

  function addFilter(src, f) {
    if (!f) return src;
    const bq = ctx.createBiquadFilter();
    bq.type = f.type || 'lowpass';
    bq.frequency.value = f.freq || 1000;
    bq.Q.value = f.q ?? 0.7;
    if (f.endFreq) bq.frequency.exponentialRampToValueAtTime(Math.max(20, f.endFreq), now() + (f.at || 0) + (f.sweep || 0.3));
    src.connect(bq);
    return bq;
  }

  function tone(catName, freq, o = {}) {
    if (!gate(catName, o)) return;
    const t = now() + (o.at || 0);
    const dur = o.dur ?? 0.3;
    const atk = Math.max(0.002, o.attack ?? 0.008);
    const pk = Math.max(0.0002, (o.gain ?? 0.2));
    const osc = ctx.createOscillator();
    osc.type = o.type || 'sine';
    osc.frequency.setValueAtTime(Math.max(20, freq), t);
    if (o.end) osc.frequency.exponentialRampToValueAtTime(Math.max(20, o.end), t + (o.glide ?? dur * 0.8));
    if (o.detune) osc.detune.value = o.detune;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(pk, t + atk);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    const nodes = [osc, g];
    let mod = null, modGain = null, trem = null, tremGain = null;
    if (o.fm) {
      mod = ctx.createOscillator(); mod.type = 'sine';
      mod.frequency.setValueAtTime(freq * o.fm.ratio, t);
      modGain = ctx.createGain(); modGain.gain.value = freq * (o.fm.index || 1);
      mod.connect(modGain); modGain.connect(osc.frequency);
      mod.start(t); mod.stop(t + dur + 0.05);
      nodes.push(mod, modGain);
    }
    let src = osc;
    if (o.filter) { src = addFilter(osc, { ...o.filter, at: o.at }); nodes.push(src); }
    src.connect(g);
    if (o.trem) {
      trem = ctx.createOscillator(); trem.type = o.trem.type || 'square';
      trem.frequency.value = o.trem.rate || 18;
      tremGain = ctx.createGain(); tremGain.gain.value = o.trem.depth ?? 0.5;
      const base = ctx.createGain(); base.gain.value = 1 - (o.trem.depth ?? 0.5) * 0.5;
      trem.connect(tremGain); tremGain.connect(base.gain);
      g.connect(base);
      const s = sink(catName, o); base.connect(s.inp);
      trem.start(t); trem.stop(t + dur + 0.05);
      nodes.push(trem, tremGain, base, ...s.nodes);
    } else {
      const s = sink(catName, o); g.connect(s.inp); nodes.push(...s.nodes);
    }
    voices++;
    osc.start(t); osc.stop(t + dur + 0.06);
    osc.onended = () => { voices = Math.max(0, voices - 1); disc(...nodes); };
  }

  function noise(catName, o = {}) {
    if (!gate(catName, o)) return;
    const t = now() + (o.at || 0);
    const dur = o.dur ?? 0.2;
    const atk = Math.max(0.002, o.attack ?? 0.008);
    const pk = Math.max(0.0002, o.gain ?? 0.12);
    const src = ctx.createBufferSource();
    src.buffer = o.brown ? brownBuf : noiseBuf;
    src.loop = true;
    const f = ctx.createBiquadFilter();
    f.type = o.type || 'bandpass';
    f.frequency.setValueAtTime(o.freq ?? 1000, t);
    if (o.end) f.frequency.exponentialRampToValueAtTime(Math.max(20, o.end), t + (o.glide ?? dur));
    f.Q.value = o.q ?? 0.8;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(pk, t + atk);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(f); f.connect(g);
    const s = sink(catName, o); g.connect(s.inp);
    voices++;
    src.start(t, Math.random() * 1.5); src.stop(t + dur + 0.06);
    src.onended = () => { voices = Math.max(0, voices - 1); disc(src, f, g, ...s.nodes); };
  }

  /* inharmonic metallic partials */
  function metal(catName, base, o = {}) {
    const ratios = o.ratios || [1, 2.76, 5.4, 8.93];
    ratios.forEach((r, i) => {
      tone(catName, base * r, {
        ...o, dur: (o.dur ?? 0.5) / (1 + i * 0.55), gain: (o.gain ?? 0.15) / (1 + i * 0.7),
        attack: 0.002, type: 'sine', prio: o.prio
      });
    });
  }

  /* ======================================================================
   * individual voice genes (derived from the specimen's real parameters)
   * ==================================================================== */
  let geneKey = '';
  let geneCache = null;
  function genesFor(spec) {
    const t = spec && spec.traits;
    if (!t) return { type: 'legs', pitch: 1, pulseHz: 1, detune: 0, sense: 1, mass: 1, label: 'LONG LEGS' };
    const mass = (t.body.hx * t.body.hy * t.body.hz) / (76 * 21 * 35);
    const legsScore = (t.legScale - 1) * 2.4;
    const hullScore = ((t.body.hx * t.body.hz) / (76 * 35) - 1) * 2.4 + (t.body.hy / 21 - 1);
    const senseScore = (t.antennaScale * t.sensor - 1) * 2.4 + t.antennaDelta * 0.16 + (t.chemAffinity - 1);
    let type = 'legs', best = legsScore;
    if (hullScore > best) { type = 'hull'; best = hullScore; }
    if (senseScore > best) { type = 'sense'; best = senseScore; }
    const seedJit = ((spec.seed >>> 0) % 997) / 997;
    const typeMul = type === 'legs' ? 1.14 : type === 'hull' ? 0.8 : 1.0;
    return {
      type,
      label: type === 'legs' ? 'LONG LEGS' : type === 'hull' ? 'BROAD HULL' : 'SENSOR',
      pitch: clamp(typeMul * Math.pow(1 / mass, 0.3) * (1 + (seedJit - 0.5) * 0.12), 0.6, 1.6),
      pulseHz: clamp(0.82 + (t.metabolism - 0.9) * 1.6 + (type === 'hull' ? -0.12 : type === 'legs' ? 0.08 : 0) + (seedJit - 0.5) * 0.1, 0.62, 1.3),
      detune: (seedJit - 0.5) * 60,
      sense: clamp(t.antennaScale * t.sensor + t.antennaDelta * 0.08, 0.8, 1.35),
      mass
    };
  }
  function genes() {
    const eco = G.eco();
    const spec = eco && eco.specimen;
    const key = spec ? spec.id + '|' + spec.generation : 'none';
    if (geneCache && key === geneKey) return geneCache;
    geneKey = key;
    geneCache = genesFor(spec);
    return geneCache;
  }
  function life(o) {
    const c = G.cr();
    const other = o && o.spec;
    const g = other ? (Number.isFinite(o.growth) ? o.growth : 1) : (c && Number.isFinite(c.growth) ? c.growth : 1);
    const en = other ? clamp((Number.isFinite(o.energy) ? o.energy : 66) / 100, 0, 1) : (c && Number.isFinite(c.energy) ? clamp(c.energy / 100, 0, 1) : 0.66);
    const ge = other ? genesFor(o.spec) : genes();
    const age = smooth01(g);
    return {
      g, en, ge,
      ageMul: lerp(1.5, 1, age),           /* young = higher pitch */
      durMul: lerp(0.72, 1, age),          /* young = shorter */
      pitch: ge.pitch * lerp(1.5, 1, age),
      full: 0.55 + 0.6 * en                /* energy = fuller */
    };
  }

  /* ======================================================================
   * 01 ENVIRONMENT
   * ==================================================================== */
  function ventInfo() {
    const c = G.cr(), v = G.vent();
    const vx = v ? v.x : -268, vz = v ? v.z : -168;
    const d = c ? Math.hypot(c.x - vx, c.z - vz) : 600;
    return { x: vx, z: vz, d, prox: clamp(1 - d / 900, 0, 1) };
  }

  function bubble(far) {
    const f = rnd(180, 520);
    tone('environment', f, { end: f * rnd(1.8, 3.2), dur: rnd(0.08, 0.18), gain: rnd(0.12, 0.22), attack: 0.004, far, x: ventInfo().x, z: ventInfo().z, wet: 0.2 });
    if (Math.random() < 0.5) noise('environment', { type: 'highpass', freq: 3000, dur: 0.03, gain: 0.04, far, x: ventInfo().x, z: ventInfo().z });
  }
  function gasVent() {
    const v = ventInfo();
    const far = clamp(v.d / 1000, 0.1, 0.8);
    noise('environment', { type: 'bandpass', freq: rnd(1800, 3200), end: rnd(900, 1500), q: 0.9, dur: rnd(1.4, 2.6), attack: 0.35, gain: rnd(0.12, 0.2), x: v.x, z: v.z, far, wet: 0.3 });
    tone('environment', rnd(90, 130), { dur: 1.8, attack: 0.5, gain: 0.08, type: 'triangle', far, x: v.x, z: v.z });
  }
  function windGust() {
    const f0 = rnd(300, 700);
    smoothParam(L.windFilter.frequency, f0, 0.6);
    L.windGust = rnd(0.55, 1.35);
  }

  /* ======================================================================
   * 02 CREATURE
   * ==================================================================== */
  function corePulse(at, strong) {
    const s = life();
    const f = 74 * s.pitch;
    const k = strong ? 1.25 : 1;
    const o = { prio: 'high', at: at - now(), pan: panFor(G.cr()?.x, G.cr()?.z) * 0.5 };
    tone('creature', f * 1.9, { ...o, end: f, dur: 0.24 * s.durMul + 0.1, gain: 0.5 * s.full * k, attack: 0.004 });
    tone('creature', f * 3.6, { ...o, end: f * 2.2, dur: 0.12, gain: 0.26 * s.full * k, type: 'triangle', attack: 0.003 });
    noise('creature', { ...o, type: 'bandpass', freq: 1600 * s.ageMul, q: 1.2, dur: 0.025, gain: 0.07 * s.full, attack: 0.002 });
    /* "dub" */
    const o2 = { ...o, at: o.at + 0.17 * s.durMul + 0.06 };
    tone('creature', f * 1.5, { ...o2, end: f * 0.8, dur: 0.2, gain: 0.3 * s.full * k, attack: 0.004 });
    tone('creature', f * 2.9, { ...o2, end: f * 1.8, dur: 0.09, gain: 0.14 * s.full, type: 'triangle', attack: 0.003 });
    if (s.en > 0.6) tone('creature', 330 * s.pitch, { ...o2, dur: 0.32, gain: 0.05 * s.en, attack: 0.02, wet: 0.35 });
  }
  function energyFlow() {
    const s = life();
    const f = rnd(700, 1500) * s.pitch;
    tone('creature', f, { dur: rnd(0.12, 0.3), gain: 0.05 * s.full, type: 'triangle', end: f * rnd(0.6, 1.5), attack: 0.02, pan: rnd(-0.3, 0.3), wet: 0.2 });
  }
  function hullResonance(power = 1) {
    const s = life();
    metal('creature', 150 * s.pitch * (s.ge.type === 'hull' ? 0.8 : 1), { dur: 0.55 * power, gain: 0.2 * power, ratios: [1, 2.32, 4.18, 6.7], wet: 0.25, pan: 0 });
  }
  function sensorSweep(o = {}) {
    const s = life();
    const k = s.ge.sense;
    noise('creature', { type: 'bandpass', freq: 500 * s.ageMul, end: 3600 * s.ageMul, q: 5, dur: 0.5, attack: 0.04, gain: 0.2, ...o });
    tone('creature', 1200 * s.ageMul * k, { dur: 0.35, gain: 0.07, at: 0.42, type: 'sine', end: 1800 * s.ageMul, wet: 0.3, ...o });
    if (s.ge.type === 'sense') {
      tone('creature', 2400 * s.ageMul, { dur: 0.05, gain: 0.05, at: 0.18, ...o });
      tone('creature', 3000 * s.ageMul, { dur: 0.05, gain: 0.05, at: 0.26, ...o });
    }
  }
  function ventilation() {
    const s = life();
    noise('creature', { type: 'bandpass', freq: 520 * s.ageMul, q: 0.9, dur: 1.5 * s.durMul + 0.4, attack: 0.55, gain: 0.07 * s.full, pan: 0 });
  }
  function structuralShift() {
    if (!cool('shift', 0.5)) return;
    noise('creature', { type: 'highpass', freq: 2800, dur: 0.025, gain: 0.12, attack: 0.001 });
    noise('creature', { type: 'bandpass', freq: 1400, q: 2, dur: 0.04, gain: 0.1, at: 0.06, attack: 0.001 });
    tone('creature', 520, { end: 300, dur: 0.12, gain: 0.12, at: 0.03, type: 'triangle' });
  }
  function bioSignal(o = {}) {
    const s = life();
    const base = (o.base || 520) * (o.pitch || s.pitch) * (o.mul || 1);
    const notes = o.notes || [1, 1.5, 1.25];
    notes.forEach((r, i) => {
      tone(o.cat || 'creature', base * r, {
        at: (o.at || 0) + i * (o.step || 0.09), dur: o.dur || 0.12, gain: (o.gain ?? 0.16) * (o.cat ? 1 : s.full),
        type: s.ge.type === 'sense' ? 'triangle' : 'sine', fm: { ratio: 2.01, index: o.fm ?? 0.8 },
        attack: 0.006, far: o.far || 0, pan: o.pan, x: o.x, z: o.z, wet: 0.3, prio: o.prio
      });
    });
  }
  function microbial(far) {
    const f = rnd(1100, 3000);
    tone('creature', f, { end: f * rnd(1.4, 2.2), dur: rnd(0.025, 0.06), gain: rnd(0.04, 0.09), attack: 0.002, pan: rnd(-0.4, 0.4), far });
    if (Math.random() < 0.6) noise('creature', { type: 'highpass', freq: 4200, dur: 0.02, gain: 0.04, attack: 0.001, pan: rnd(-0.4, 0.4) });
  }

  /* ======================================================================
   * 03 BEHAVIOR
   * ==================================================================== */
  function footStep(o = {}) {
    const s = life(o.spec ? o : undefined);
    const c = G.cr();
    const cfg = G.cfg();
    const speed = o.spec ? 0.6 : (c && cfg ? clamp(Math.abs(c.v || 0) / (cfg.walk || 80), 0, 1.4) : 0.5);
    const jit = rnd(0.94, 1.07) * (o.side ? 1.05 : 1);
    const type = s.ge.type;
    const pan = o.x != null ? panFor(o.x, o.z) : 0;
    const base = { x: o.x, z: o.z, prio: 'low', far: o.far || 0, vol: o.vol == null ? 1 : o.vol };
    const vel = 0.8 + speed * 0.45;
    if (type === 'legs') {
      noise('behavior', { ...base, type: 'bandpass', freq: 2300 * jit * s.ageMul, q: 1.6, dur: 0.05, gain: 0.34 * vel, attack: 0.001 });
      tone('behavior', 420 * jit * s.pitch, { ...base, end: 220 * s.pitch, dur: 0.09 * s.durMul, gain: 0.3 * vel, type: 'triangle', attack: 0.001 });
      tone('behavior', 130 * jit * s.pitch, { ...base, end: 85, dur: 0.1, gain: 0.26 * vel, attack: 0.002 });
    } else if (type === 'hull') {
      tone('behavior', 118 * jit * s.pitch, { ...base, end: 62, dur: 0.17, gain: 0.5 * vel, attack: 0.002 });
      noise('behavior', { ...base, type: 'lowpass', freq: 520, q: 0.7, dur: 0.11, gain: 0.3 * vel, attack: 0.001 });
      tone('behavior', 260 * jit * s.pitch, { ...base, end: 150, dur: 0.1, gain: 0.2 * vel, type: 'triangle', attack: 0.001 });
    } else {
      noise('behavior', { ...base, type: 'bandpass', freq: 1700 * jit * s.ageMul, q: 1.3, dur: 0.045, gain: 0.3 * vel, attack: 0.001 });
      tone('behavior', 310 * jit * s.pitch, { ...base, end: 170, dur: 0.1 * s.durMul, gain: 0.3 * vel, type: 'triangle', attack: 0.001 });
      tone('behavior', 2200 * jit, { ...base, dur: 0.02, gain: 0.05, attack: 0.001 });
    }
    if (speed > 0.55 && Math.random() < 0.5) tone('behavior', 900 * jit, { ...base, dur: 0.03, gain: 0.06, attack: 0.001 });
    void pan;
  }
  function settleThud() {
    const s = life();
    tone('behavior', 92 * s.pitch, { end: 48, dur: 0.32, gain: 0.55, attack: 0.003, prio: 'high' });
    noise('behavior', { type: 'lowpass', freq: 380, dur: 0.18, gain: 0.3, prio: 'high' });
    metal('behavior', 190 * s.pitch, { dur: 0.45, gain: 0.12, ratios: [1, 2.4, 4.6], wet: 0.2, prio: 'high' });
  }
  function startleImpact() {
    if (!cool('impact', 0.6)) return;
    const s = life();
    tone('behavior', 150 * s.pitch, { end: 42, dur: 0.38, gain: 0.7, attack: 0.002, prio: 'high' });
    noise('behavior', { type: 'lowpass', freq: 700, end: 160, dur: 0.3, gain: 0.45, attack: 0.002, prio: 'high' });
    noise('behavior', { type: 'highpass', freq: 3200, dur: 0.06, gain: 0.2, attack: 0.001, prio: 'high' });
  }
  function calmDown() {
    const s = life();
    tone('behavior', 480 * s.pitch, { end: 320 * s.pitch, dur: 1.1, attack: 0.25, gain: 0.1, type: 'sine', wet: 0.5 });
    noise('behavior', { type: 'bandpass', freq: 1400, end: 500, dur: 1.2, attack: 0.3, gain: 0.07 });
  }
  function detectAudience() {
    const s = life();
    const f = 1900 * s.ageMul * s.ge.sense;
    tone('behavior', f, { dur: 0.09, gain: 0.22, at: 0, type: 'sine', attack: 0.003, prio: 'high' });
    tone('behavior', f * 1.5, { dur: 0.11, gain: 0.2, at: 0.1, type: 'sine', attack: 0.003, prio: 'high', wet: 0.3 });
  }
  function observe() {
    const s = life();
    tone('behavior', 1500 * s.ageMul, { dur: 0.05, gain: 0.14, type: 'triangle', attack: 0.002 });
    tone('behavior', 1900 * s.ageMul, { dur: 0.05, gain: 0.12, at: 0.07, type: 'triangle', attack: 0.002 });
  }
  /* distant companions (audio-layer simulation) */
  const remoteIds = [
    { mul: 0.86, base: 430, notes: [1, 1.19, 1] },
    { mul: 1.18, base: 560, notes: [1, 1.5, 1.33] },
    { mul: 1.52, base: 700, notes: [1.26, 1, 1.26] }
  ];
  function remoteCall(idx, o = {}) {
    const r = remoteIds[idx % remoteIds.length];
    const c = G.cr();
    const side = (idx % 2 ? 1 : -1) * rnd(0.45, 0.9);
    bioSignal({ cat: 'behavior', base: r.base, mul: r.mul, notes: r.notes, step: 0.1, dur: 0.14, gain: o.gain ?? 0.2, far: o.far ?? 0.7, pan: side, at: o.at || 0, fm: 1.2 });
    return c;
  }
  function replyToCall() {
    const s = life();
    if (s.en < 0.25) return;
    bioSignal({ base: 560 * 1.12, notes: [1, 0.84], step: 0.1, gain: 0.22, at: 0.34, pan: 0, prio: 'high' });
  }
  function conflictClank() {
    metal('behavior', 330, { dur: 0.35, gain: 0.3, ratios: [1, 1.41, 2.33, 3.7], prio: 'high' });
    metal('behavior', 349, { dur: 0.35, gain: 0.25, ratios: [1, 1.38, 2.2], at: 0.06, prio: 'high' });
  }

  /* ======================================================================
   * 04 GROWTH & EVOLUTION
   * ==================================================================== */
  const GROWTH_STAGES = [0.05, 0.14, 0.26, 0.40, 0.52, 0.64, 0.76, 0.88, 0.985];
  const GROWTH_FN = [
    /* 0 spawn */ () => {
      tone('growth', 120, { end: 460, dur: 0.6, gain: 0.22, type: 'sawtooth', filter: { type: 'lowpass', freq: 900 }, attack: 0.05, prio: 'high' });
      for (let i = 0; i < 3; i++) tone('growth', 1500 + i * 400, { at: 0.5 + i * 0.07, dur: 0.03, gain: 0.1, prio: 'high' });
      noise('growth', { type: 'highpass', freq: 3000, dur: 0.12, gain: 0.08, prio: 'high' });
    },
    /* 1 core forms */ () => {
      const s = life();
      [0, 0.55, 0.95, 1.25].forEach((dt, i) => {
        tone('growth', 70 * s.pitch, { at: dt, end: 42, dur: 0.3, gain: 0.3 + i * 0.12, prio: 'high' });
        tone('growth', 200 * s.pitch, { at: dt, end: 120, dur: 0.1, gain: 0.12 + i * 0.05, type: 'triangle', prio: 'high' });
      });
    },
    /* 2 body extends */ () => {
      tone('growth', 130, { end: 1300, dur: 2.2, gain: 0.2, type: 'sawtooth', attack: 0.4, glide: 2.0, filter: { type: 'lowpass', freq: 500, endFreq: 3000, sweep: 2.0 }, prio: 'high', wet: 0.2 });
      tone('growth', 195, { end: 1950, dur: 2.2, gain: 0.08, type: 'sine', attack: 0.4, glide: 2.0, prio: 'high' });
    },
    /* 3 box structure */ () => {
      for (let i = 0; i < 9; i++) {
        noise('growth', { type: 'highpass', freq: 2600, dur: 0.02, gain: 0.14, at: i * 0.075, attack: 0.001, prio: 'high' });
        tone('growth', 360 + i * 38, { at: i * 0.075, end: 220 + i * 20, dur: 0.07, gain: 0.16, type: 'triangle', attack: 0.001, prio: 'high' });
      }
    },
    /* 4 joints */ () => {
      [0, 0.22, 0.4].forEach((dt, i) => metal('growth', 240 + i * 55, { at: dt, dur: 0.4, gain: 0.26, ratios: [1, 2.6, 4.9], wet: 0.15, prio: 'high' }));
    },
    /* 5 sensors calibrate */ () => {
      [880, 1320, 1760].forEach((f, i) => tone('growth', f, { at: i * 0.18, dur: 0.14, gain: 0.17, attack: 0.004, prio: 'high', wet: 0.25 }));
      noise('growth', { type: 'bandpass', freq: 600, end: 3800, q: 6, dur: 0.6, at: 0.6, attack: 0.05, gain: 0.16, prio: 'high' });
    },
    /* 6 shell complete */ () => {
      const s = life();
      metal('growth', 82 * s.pitch, { dur: 1.4, gain: 0.34, ratios: [1, 2.1, 3.3, 5.2], wet: 0.3, prio: 'high' });
      tone('growth', 41 * s.pitch, { dur: 1.3, gain: 0.4, attack: 0.05, prio: 'high' });
    },
    /* 7 first movement */ () => {
      corePulse(now() + 0.02, true);
      footStep({}); setTimeout(() => ready() && footStep({ side: 1 }), 230); setTimeout(() => ready() && footStep({}), 470);
    },
    /* 8 complete */ () => {
      [392, 523.3, 659.3, 784].forEach((f, i) => tone('growth', f, { at: i * 0.11, dur: 0.5, gain: 0.2, type: 'triangle', attack: 0.006, wet: 0.45, prio: 'high' }));
      tone('growth', 1568, { at: 0.4, dur: 0.6, gain: 0.07, wet: 0.6, prio: 'high' });
    }
  ];
  function mutationSound() {
    for (let i = 0; i < 7; i++) {
      const f = rnd(260, 1900);
      tone('growth', f, { at: i * 0.055, end: f * rnd(0.5, 1.8), dur: 0.09, gain: 0.17, type: pick(['sawtooth', 'square']), filter: { type: 'bandpass', freq: f * 1.2, q: 2 }, prio: 'high' });
    }
    noise('growth', { type: 'bandpass', freq: 1800, q: 0.8, dur: 0.4, gain: 0.1, prio: 'high' });
  }
  function branchSound(kind) {
    if (kind === 'hull') {
      tone('growth', 98, { end: 82, dur: 0.6, gain: 0.45, prio: 'high' });
      tone('growth', 147, { dur: 0.6, gain: 0.3, at: 0.14, type: 'triangle', prio: 'high' });
      metal('growth', 120, { dur: 0.7, gain: 0.22, ratios: [1, 2.2, 3.8], at: 0.1, wet: 0.25, prio: 'high' });
    } else if (kind === 'antennae') {
      [1, 1.26, 1.5, 1.89, 2.52].forEach((r, i) => tone('growth', 880 * r, { at: i * 0.06, dur: 0.16, gain: 0.15, attack: 0.003, wet: 0.35, prio: 'high' }));
    } else {
      [440, 554, 659].forEach((f, i) => tone('growth', f, { at: i * 0.07, end: f * 1.12, dur: 0.14, gain: 0.2, type: 'triangle', attack: 0.003, wet: 0.2, prio: 'high' }));
    }
  }
  function evoSuccess() {
    [523.3, 659.3, 784, 1046.5].forEach((f, i) => tone('growth', f, { at: i * 0.09, dur: 0.9, gain: 0.2, type: 'triangle', attack: 0.01, wet: 0.5, prio: 'high' }));
    corePulse(now() + 0.35, true);
  }
  function evoFail() {
    tone('growth', 320, { end: 70, dur: 1.0, gain: 0.3, type: 'sawtooth', filter: { type: 'lowpass', freq: 800 }, trem: { rate: 14, depth: 0.9 }, prio: 'high' });
    noise('growth', { type: 'highpass', freq: 2200, dur: 0.18, gain: 0.14, at: 0.55, prio: 'high' });
    tone('growth', 60, { at: 0.9, dur: 0.5, gain: 0.3, prio: 'high' });
  }
  function propagation() {
    const s = life();
    tone('growth', 70 * s.pitch, { end: 46, dur: 0.3, gain: 0.2, prio: 'high' });
    for (let i = 0; i < 4; i++) {
      const f = rnd(300, 800);
      tone('growth', f, { at: 0.25 + i * rnd(0.08, 0.16), end: f * 2.2, dur: 0.09, gain: 0.1, wet: 0.3 });
    }
  }

  /* ======================================================================
   * 05 ALERTS
   * ==================================================================== */
  function coldWarn(entry) {
    tone('alert', 110, { dur: entry ? 1.0 : 0.5, gain: entry ? 0.38 : 0.2, attack: 0.04, type: 'triangle', prio: 'high' });
    for (let i = 0; i < (entry ? 5 : 2); i++) tone('alert', rnd(2600, 5200), { at: i * rnd(0.05, 0.14), dur: 0.05, gain: 0.1, attack: 0.001, wet: 0.3, pan: rnd(-0.6, 0.6) });
  }
  function hotWarn(entry) {
    noise('alert', { type: 'highpass', freq: 2500, dur: entry ? 0.9 : 0.35, gain: 0.2, attack: 0.02, prio: 'high' });
    tone('alert', 1250, { dur: 0.1, gain: 0.2, type: 'square', filter: { type: 'lowpass', freq: 3000 }, prio: 'high' });
    tone('alert', 1250, { dur: 0.1, gain: 0.2, at: 0.16, type: 'square', filter: { type: 'lowpass', freq: 3000 }, prio: 'high' });
  }
  function phUnstable() {
    const f = rnd(500, 2200);
    tone('alert', f, { end: f * rnd(0.4, 2.2), dur: rnd(0.05, 0.16), gain: 0.14, type: 'sawtooth', filter: { type: 'bandpass', freq: f, q: 3 }, fm: { ratio: 3.3, index: 2 }, pan: rnd(-0.5, 0.5) });
    noise('alert', { type: 'bandpass', freq: rnd(1200, 4000), q: 1.5, dur: 0.07, gain: 0.1 });
  }
  function lowEnergy() {
    tone('alert', 440, { end: 330, dur: 0.35, gain: 0.2, type: 'triangle', prio: 'high', wet: 0.3 });
    tone('alert', 330, { end: 220, dur: 0.5, gain: 0.2, at: 0.3, type: 'triangle', prio: 'high', wet: 0.4 });
  }
  function recovered() {
    tone('alert', 330, { dur: 0.25, gain: 0.18, type: 'triangle', prio: 'high', wet: 0.3 });
    tone('alert', 495, { dur: 0.3, gain: 0.18, at: 0.16, type: 'triangle', prio: 'high', wet: 0.4 });
    tone('alert', 660, { dur: 0.4, gain: 0.16, at: 0.32, type: 'triangle', prio: 'high', wet: 0.5 });
  }
  function toxicBeep() {
    tone('alert', 980, { dur: 0.08, gain: 0.2, type: 'square', filter: { type: 'lowpass', freq: 2500 }, prio: 'high' });
    tone('alert', 980, { dur: 0.08, gain: 0.2, at: 0.14, type: 'square', filter: { type: 'lowpass', freq: 2500 }, prio: 'high' });
  }
  function geoShift() {
    tone('alert', 48, { end: 36, dur: 1.6, gain: 0.5, attack: 0.05, prio: 'high' });
    noise('alert', { type: 'lowpass', freq: 160, dur: 1.5, gain: 0.35, attack: 0.1, brown: true, prio: 'high' });
    tone('alert', 96, { dur: 1.3, gain: 0.18, type: 'triangle', attack: 0.1, prio: 'high' });
  }
  function gravityAnomaly() {
    const s = life();
    tone('alert', 520 * s.pitch, { end: 130, dur: 1.4, gain: 0.26, type: 'sawtooth', filter: { type: 'lowpass', freq: 1400 }, fm: { ratio: 0.5, index: 0.6 }, prio: 'high', wet: 0.4 });
    tone('alert', 260 * s.pitch, { end: 520, dur: 1.4, gain: 0.18, type: 'triangle', at: 0.1, prio: 'high', wet: 0.4 });
    noise('alert', { type: 'bandpass', freq: 400, end: 90, q: 2, dur: 1.4, gain: 0.2, prio: 'high' });
  }
  function dangerWarn() {
    for (let i = 0; i < 4; i++) tone('alert', i % 2 ? 880 : 1175, { at: i * 0.11, dur: 0.09, gain: 0.26, type: 'square', filter: { type: 'lowpass', freq: 3200 }, prio: 'high' });
  }
  function habitatPoor() {
    const s = life();
    const f = rnd(300, 600) * s.pitch;
    tone('alert', f, { end: f * rnd(0.6, 1.5), dur: rnd(0.12, 0.3), gain: 0.14, type: 'triangle', fm: { ratio: 1.9, index: 1.4 }, attack: 0.02, pan: rnd(-0.5, 0.5), wet: 0.35 });
    if (Math.random() < 0.5) tone('alert', f * 1.7, { at: rnd(0.12, 0.3), dur: 0.08, gain: 0.1, wet: 0.3 });
  }

  /* ======================================================================
   * 06 INTERACTION
   * ==================================================================== */
  function attentionPing() {
    const s = life();
    tone('creature', 1250 * s.ageMul, { dur: 0.14, gain: 0.2, end: 1700 * s.ageMul, wet: 0.3, prio: 'high' });
  }
  function sensorWake() { sensorSweep({ prio: 'high' }); }
  function signalFade() {
    const s = life();
    tone('creature', 900 * s.ageMul, { end: 380 * s.ageMul, dur: 0.9, gain: 0.14, attack: 0.05, wet: 0.5 });
  }
  function creatureClick() {
    const s = life();
    tone('interaction', 760 * s.ageMul, { end: 1500 * s.ageMul, dur: 0.16, gain: 0.26, prio: 'high', wet: 0.3 });
    tone('interaction', 1500 * s.ageMul, { dur: 0.1, gain: 0.16, at: 0.1, prio: 'high' });
  }
  function groundRipple(x, z) {
    tone('interaction', 760, { end: 150, dur: 0.55, gain: 0.34, x, z, wet: 0.35, prio: 'high' });
    tone('interaction', 1520, { end: 380, dur: 0.4, gain: 0.12, x, z, at: 0.04, type: 'triangle', wet: 0.4, prio: 'high' });
    noise('interaction', { type: 'bandpass', freq: 2200, end: 500, q: 2, dur: 0.3, gain: 0.12, x, z });
  }
  function dragEnergy() {
    const f = rnd(200, 700);
    tone('interaction', f, { end: f * rnd(0.5, 2), dur: 0.14, gain: 0.14, type: 'sawtooth', filter: { type: 'lowpass', freq: 1400 }, fm: { ratio: 2.4, index: 1.5 }, pan: rnd(-0.3, 0.3) });
  }
  function crystalPlant(x, z) {
    [1046, 1318, 1568].forEach((f, i) => tone('interaction', f, { at: i * 0.06, dur: 0.4, gain: 0.14, x, z, wet: 0.5, prio: 'high' }));
  }
  function zoneSwitch(toHot) {
    noise('interaction', { type: 'bandpass', freq: toHot ? 400 : 3000, end: toHot ? 3000 : 400, q: 1.4, dur: 1.4, attack: 0.3, gain: 0.14, prio: 'high' });
    tone('interaction', toHot ? 220 : 330, { end: toHot ? 330 : 220, dur: 1.0, gain: 0.1, attack: 0.2, type: 'triangle', wet: 0.5, prio: 'high' });
  }
  function deckOpen() {
    tone('interface', 520, { end: 1040, dur: 0.12, gain: 0.2, type: 'triangle', prio: 'high' });
    tone('interface', 1560, { dur: 0.06, gain: 0.1, at: 0.09, prio: 'high' });
    noise('interface', { type: 'highpass', freq: 5000, dur: 0.08, gain: 0.04, prio: 'high' });
  }
  function deckClose() {
    tone('interface', 780, { end: 390, dur: 0.1, gain: 0.18, type: 'triangle', prio: 'high' });
  }
  function identify() {
    const s = life();
    const b = 600 * s.pitch;
    [1, 1.33, 1.78, 1.5].forEach((r, i) => tone('interaction', b * r, { at: i * 0.075, dur: 0.12, gain: 0.2, type: 'triangle', fm: { ratio: 2.0, index: 0.6 }, wet: 0.3, prio: 'high' }));
  }
  function systemReboot() {
    tone('interaction', 80, { end: 360, dur: 0.7, gain: 0.3, type: 'sawtooth', filter: { type: 'lowpass', freq: 1200 }, attack: 0.05, prio: 'high' });
    [0.55, 0.65, 0.75].forEach((t, i) => tone('interaction', 900 + i * 300, { at: t, dur: 0.05, gain: 0.14, prio: 'high' }));
    noise('interaction', { type: 'bandpass', freq: 800, end: 4000, q: 2, dur: 0.6, gain: 0.12, prio: 'high' });
  }
  function growthStart() {
    tone('interaction', 200, { end: 800, dur: 0.5, gain: 0.26, type: 'triangle', attack: 0.04, wet: 0.3, prio: 'high' });
    tone('interaction', 1200, { dur: 0.15, gain: 0.14, at: 0.42, wet: 0.4, prio: 'high' });
  }

  /* ======================================================================
   * 07 INTERFACE
   * ==================================================================== */
  const IF = {
    boot() {
      tone('interface', 55, { end: 110, dur: 1.4, gain: 0.46, attack: 0.1, prio: 'high' });
      tone('interface', 220, { end: 440, dur: 0.9, gain: 0.2, type: 'sawtooth', filter: { type: 'lowpass', freq: 900 }, attack: 0.1, prio: 'high', wet: 0.3 });
      [0.8, 0.95, 1.1].forEach((t, i) => tone('interface', 660 * (1 + i * 0.5), { at: t, dur: 0.1, gain: 0.16, type: 'triangle', prio: 'high', wet: 0.3 }));
    },
    dataLoad() {
      for (let i = 0; i < 10; i++) tone('interface', rnd(1200, 3200), { at: i * 0.04, dur: 0.025, gain: 0.1, type: 'square', filter: { type: 'lowpass', freq: 4000 }, prio: 'high' });
    },
    radar() {
      noise('interface', { type: 'bandpass', freq: 700, end: 2600, q: 4, dur: 0.9, attack: 0.1, gain: 0.18, prio: 'high' });
      tone('interface', 1500, { end: 700, dur: 0.7, gain: 0.14, at: 0.1, wet: 0.5, prio: 'high' });
    },
    geneRead() {
      for (let i = 0; i < 12; i++) tone('interface', 1800 + (i % 4) * 400, { at: i * 0.03, dur: 0.02, gain: 0.1, type: 'square', filter: { type: 'lowpass', freq: 5000 }, prio: 'high' });
    },
    param() { tone('interface', 1500, { dur: 0.03, gain: 0.08, type: 'triangle', attack: 0.001 }); },
    done() {
      tone('interface', 784, { dur: 0.18, gain: 0.2, type: 'triangle', prio: 'high', wet: 0.3 });
      tone('interface', 1175, { dur: 0.4, gain: 0.2, at: 0.13, type: 'triangle', prio: 'high', wet: 0.4 });
    },
    discover() {
      [659, 880, 1109, 1318, 1760].forEach((f, i) => tone('interface', f, { at: i * 0.08, dur: 0.5, gain: 0.17, wet: 0.5, prio: 'high' }));
    },
    warn() {
      tone('interface', 880, { dur: 0.16, gain: 0.24, type: 'square', filter: { type: 'lowpass', freq: 2600 }, prio: 'high' });
      tone('interface', 660, { dur: 0.22, gain: 0.24, at: 0.22, type: 'square', filter: { type: 'lowpass', freq: 2600 }, prio: 'high' });
    },
    save() {
      tone('interface', 1568, { dur: 0.05, gain: 0.14, prio: 'high' });
      tone('interface', 2093, { dur: 0.08, gain: 0.14, at: 0.06, prio: 'high' });
    },
    error() {
      noise('interface', { type: 'bandpass', freq: 900, q: 0.6, dur: 0.5, gain: 0.3, prio: 'high' });
      tone('interface', 140, { end: 90, dur: 0.5, gain: 0.3, type: 'sawtooth', filter: { type: 'lowpass', freq: 600 }, trem: { rate: 28, depth: 1 }, prio: 'high' });
    },
    ui() { tone('interface', 1150, { dur: 0.05, gain: 0.14, attack: 0.003, type: 'sine' }); },
    trialStart() {
      tone('interface', 440, { end: 880, dur: 0.3, gain: 0.2, type: 'sawtooth', filter: { type: 'lowpass', freq: 1800 }, prio: 'high' });
      IF.warn();
    }
  };

  /* ======================================================================
   * 08 COLONY (background individuals from NF_POP)
   * ==================================================================== */
  const popAgents = () => (window.NF_POP && window.NF_POP.agents) || [];
  function farOf(a) { return clamp((a.dist != null ? a.dist : 500) / 1000, 0.12, 0.85); }
  function agentPulse(a, at) {
    const ge = genesFor(a.spec);
    const age = smooth01(a.growth == null ? 1 : a.growth);
    const pitch = ge.pitch * lerp(1.5, 1, age);
    const f = 74 * pitch;
    const full = 0.55 + 0.006 * (a.energy == null ? 60 : a.energy);
    const o = { prio: 'low', at: at - now(), x: a.x, z: a.z, far: farOf(a) };
    tone('creature', f * 1.9, { ...o, end: f, dur: 0.26, gain: 0.24 * full, attack: 0.004 });
    tone('creature', f * 3.6, { ...o, end: f * 2.2, dur: 0.12, gain: 0.1 * full, type: 'triangle', attack: 0.003 });
    tone('creature', f * 1.5, { ...o, at: o.at + 0.2, end: f * 0.8, dur: 0.2, gain: 0.14 * full, attack: 0.004 });
  }
  function agentCall(a, at) {
    const ge = genesFor(a.spec);
    const age = smooth01(a.growth == null ? 1 : a.growth);
    const notes = ge.type === 'sense' ? [1, 1.26, 1.5, 1.26] : ge.type === 'hull' ? [1, 0.84, 1] : [1, 1.5, 1.25];
    bioSignal({ cat: 'behavior', base: 520, pitch: ge.pitch * lerp(1.5, 1, age), notes, step: 0.1, dur: 0.14, gain: 0.2, far: farOf(a), x: a.x, z: a.z, at: at || 0, fm: 1.2 });
  }
  function deathCut(o = {}) {
    const far = o.far || 0;
    tone('growth', 420, { end: 90, dur: 0.8, gain: 0.26, type: 'sawtooth', filter: { type: 'lowpass', freq: 900 }, trem: { rate: 16, depth: 0.9 }, x: o.x, z: o.z, far, prio: 'high' });
    noise('growth', { type: 'highpass', freq: 2400, dur: 0.14, gain: 0.12, at: 0.5, x: o.x, z: o.z, far, prio: 'high' });
  }

  /* ======================================================================
   * event registry (public: NF_AUDIO.event / NF_AUDIO.test)
   * ==================================================================== */
  const REG = {
    /* hooks that the existing sketch already calls */
    step:      { cat: 'behavior',    cd: 0.055, label: 'step',      run: o => { if (rhythmOwnsSteps()) return; footStep(o); if (Math.random() < 0.35) hullResonance(0.35); } },
    sonar:     { cat: 'interface',   cd: 0.4,   label: 'sonar scan', run: o => { IF.radar(); groundRipple(o.x, o.z); sensorSweep({ prio: 'high' }); } },
    eruption:  { cat: 'alert',       cd: 1,     label: 'eruption',  run: () => { const v = ventInfo(); geoShift(); noise('alert', { type: 'lowpass', freq: 700, end: 160, dur: 2.6, gain: 0.5, attack: 0.04, x: v.x, z: v.z, wet: 0.3, prio: 'high' }); noise('alert', { type: 'bandpass', freq: 1800, end: 700, q: 0.7, dur: 2.0, gain: 0.3, attack: 0.1, x: v.x, z: v.z, prio: 'high' }); IF.warn(); } },
    feed:      { cat: 'interaction', cd: 0.2,   label: 'feed drop', run: o => crystalPlant(o.x, o.z) },
    defense:   { cat: 'behavior',    cd: 0.5,   label: 'defense',   run: () => { startleImpact(); structuralShift(); } },
    tick:      { cat: 'interface',   cd: 0.045, label: 'param tick', run: () => IF.param() },
    ui:        { cat: 'interface',   cd: 0.06,  label: 'ui click',  run: () => IF.ui() },
    reset:     { cat: 'interaction', cd: 0.5,   label: 'reset',     run: () => systemReboot() },
    /* new events */
    click:     { cat: 'interaction', cd: 0.12,  label: 'ground click', run: o => { groundRipple(o.x, o.z); if (o.near) startleImpact(); } },
    crystal:   { cat: 'interaction', cd: 0.2,   label: 'crystal plant', run: o => crystalPlant(o.x, o.z) },
    absorb:    { cat: 'creature',    cd: 0.5,   label: 'absorb',    run: () => { const s = life(); [440, 660, 880].forEach((f, i) => tone('creature', f * s.ageMul, { at: i * 0.08, end: f * 2 * s.ageMul, dur: 0.4, gain: 0.18, wet: 0.35, prio: 'high' })); hullResonance(0.8); } },

    agentStep: { cat: 'behavior', cd: 0.09, label: 'colony step', run: o => rhythmOwnsSteps() ? 0 : footStep({ x: o.x, z: o.z, side: o.side, far: clamp((o.dist || 300) / 900, 0.1, 0.8), vol: 0.6, spec: o.spec, growth: o.growth, energy: o.energy }) },
    birth:     { cat: 'growth', cd: 0.4, label: 'colony birth', run: o => { propagation(); if (o.x != null) bioSignal({ cat: 'growth', base: 600, notes: [1, 1.5], x: o.x, z: o.z, gain: 0.16, prio: 'high' }); } },
    death:     { cat: 'growth', cd: 0.4, label: 'colony death', run: o => deathCut(o) },
    colonyCall:{ cat: 'behavior', cd: 0.4, label: 'colony call', run: () => { const a = popAgents(); if (a.length) agentCall(a[0], 0); else remoteCall(0, { far: 0.5, gain: 0.26 }); } },
    corePulse:      { cat: 'creature', cd: 0.2, label: 'core pulse', run: () => corePulse(now() + 0.01, true) },
    energyFlow:     { cat: 'creature', cd: 0.1, label: 'energy flow', run: () => { for (let i = 0; i < 4; i++) setTimeout(() => ready() && energyFlow(), i * 90); } },
    hullResonance:  { cat: 'creature', cd: 0.2, label: 'hull resonance', run: () => hullResonance(1.2) },
    sensorSweep:    { cat: 'creature', cd: 0.4, label: 'sensor sweep', run: () => sensorSweep({ prio: 'high' }) },
    microbial:      { cat: 'creature', cd: 0.2, label: 'microbial', run: () => { for (let i = 0; i < 7; i++) setTimeout(() => ready() && microbial(0), i * 70); } },
    ventilation:    { cat: 'creature', cd: 0.5, label: 'ventilation', run: () => ventilation() },
    structuralShift:{ cat: 'creature', cd: 0.2, label: 'structural shift', run: () => structuralShift() },
    bioSignal:      { cat: 'creature', cd: 0.3, label: 'bio-signal', run: () => bioSignal({ prio: 'high', gain: 0.24 }) },

    footSteps:  { cat: 'behavior', cd: 0.3, label: 'footsteps x6', run: () => { for (let i = 0; i < 6; i++) setTimeout(() => ready() && footStep({ side: i % 2 }), i * 130); } },
    settle:     { cat: 'behavior', cd: 0.3, label: 'stop / settle', run: () => settleThud() },
    startle:    { cat: 'behavior', cd: 0.4, label: 'startle', run: () => startleImpact() },
    audience:   { cat: 'behavior', cd: 0.3, label: 'detect audience', run: () => detectAudience() },
    observe:    { cat: 'behavior', cd: 0.3, label: 'observe', run: () => observe() },
    calm:       { cat: 'behavior', cd: 0.5, label: 'calm down', run: () => calmDown() },
    meet:       { cat: 'behavior', cd: 0.6, label: 'companion meet', run: () => { remoteCall(0, { far: 0.5, gain: 0.26 }); replyToCall(); } },
    cluster:    { cat: 'behavior', cd: 0.6, label: 'cluster chorus', run: () => { remoteCall(0, { far: 0.55, gain: 0.22 }); remoteCall(1, { far: 0.6, at: 0.05, gain: 0.2 }); remoteCall(2, { far: 0.65, at: 0.1, gain: 0.18 }); } },
    conflict:   { cat: 'behavior', cd: 0.5, label: 'group conflict', run: () => conflictClank() },

    growStage0: { cat: 'growth', cd: 0.2, label: '1 spawn',     run: () => GROWTH_FN[0]() },
    growStage1: { cat: 'growth', cd: 0.2, label: '2 core',      run: () => GROWTH_FN[1]() },
    growStage2: { cat: 'growth', cd: 0.2, label: '3 extend',    run: () => GROWTH_FN[2]() },
    growStage3: { cat: 'growth', cd: 0.2, label: '4 box latch', run: () => GROWTH_FN[3]() },
    growStage4: { cat: 'growth', cd: 0.2, label: '5 joints',    run: () => GROWTH_FN[4]() },
    growStage5: { cat: 'growth', cd: 0.2, label: '6 sensors',   run: () => GROWTH_FN[5]() },
    growStage6: { cat: 'growth', cd: 0.2, label: '7 shell',     run: () => GROWTH_FN[6]() },
    growStage7: { cat: 'growth', cd: 0.2, label: '8 first move', run: () => GROWTH_FN[7]() },
    growStage8: { cat: 'growth', cd: 0.2, label: '9 complete',  run: () => GROWTH_FN[8]() },
    mutation:   { cat: 'growth', cd: 0.4, label: 'mutation',    run: () => mutationSound() },
    branchLegs: { cat: 'growth', cd: 0.3, label: 'branch: legs', run: () => branchSound('legs') },
    branchHull: { cat: 'growth', cd: 0.3, label: 'branch: hull', run: () => branchSound('hull') },
    branchAnt:  { cat: 'growth', cd: 0.3, label: 'branch: antenna', run: () => branchSound('antennae') },
    evoSuccess: { cat: 'growth', cd: 0.5, label: 'evolution success', run: () => evoSuccess() },
    evoFail:    { cat: 'growth', cd: 0.5, label: 'evolution failure', run: () => evoFail() },
    propagation:{ cat: 'growth', cd: 0.5, label: 'propagation', run: () => propagation() },

    alertCold:   { cat: 'alert', cd: 0.3, label: 'cold', run: () => coldWarn(true) },
    alertHot:    { cat: 'alert', cd: 0.3, label: 'hot', run: () => hotWarn(true) },
    alertPh:     { cat: 'alert', cd: 0.3, label: 'pH unstable', run: () => { for (let i = 0; i < 6; i++) setTimeout(() => ready() && phUnstable(), i * 110); } },
    alertEnergy: { cat: 'alert', cd: 0.3, label: 'low energy', run: () => lowEnergy() },
    alertRecover:{ cat: 'alert', cd: 0.3, label: 'energy restored', run: () => recovered() },
    alertToxic:  { cat: 'alert', cd: 0.3, label: 'toxic gas', run: () => { toxicBeep(); setTimeout(() => ready() && toxicBeep(), 700); } },
    alertGeo:    { cat: 'alert', cd: 0.5, label: 'geothermal shift', run: () => geoShift() },
    alertGravity:{ cat: 'alert', cd: 0.5, label: 'gravity anomaly', run: () => gravityAnomaly() },
    alertDanger: { cat: 'alert', cd: 0.3, label: 'danger', run: () => dangerWarn() },
    alertHabitat:{ cat: 'alert', cd: 0.3, label: 'poor habitat', run: () => { for (let i = 0; i < 3; i++) setTimeout(() => ready() && habitatPoor(), i * 260); } },

    hoverCreature: { cat: 'interaction', cd: 0.3, label: 'hover creature', run: () => attentionPing() },
    mouseNear:     { cat: 'interaction', cd: 0.4, label: 'mouse near', run: () => sensorWake() },
    mouseLeave:    { cat: 'interaction', cd: 0.4, label: 'mouse leave', run: () => signalFade() },
    clickCreature: { cat: 'interaction', cd: 0.2, label: 'click creature', run: () => creatureClick() },
    drag:          { cat: 'interaction', cd: 0.1, label: 'drag', run: () => { for (let i = 0; i < 4; i++) setTimeout(() => ready() && dragEnergy(), i * 70); } },
    growthStart:   { cat: 'interaction', cd: 0.3, label: 'growth button', run: () => growthStart() },
    zoneToHot:     { cat: 'interaction', cd: 0.5, label: 'habitat → hot', run: () => zoneSwitch(true) },
    zoneToCold:    { cat: 'interaction', cd: 0.5, label: 'habitat → cold', run: () => zoneSwitch(false) },
    deckOpen:      { cat: 'interface', cd: 0.2, label: 'panel open', run: () => deckOpen() },
    deckClose:     { cat: 'interface', cd: 0.2, label: 'panel close', run: () => deckClose() },
    identify:      { cat: 'interaction', cd: 0.3, label: 'new individual', run: () => identify() },

    ifBoot:     { cat: 'interface', cd: 0.5, label: 'system boot', run: () => IF.boot() },
    ifLoad:     { cat: 'interface', cd: 0.3, label: 'data load', run: () => IF.dataLoad() },
    ifRadar:    { cat: 'interface', cd: 0.3, label: 'radar scan', run: () => IF.radar() },
    ifGene:     { cat: 'interface', cd: 0.3, label: 'gene read', run: () => IF.geneRead() },
    ifParam:    { cat: 'interface', cd: 0.1, label: 'param change', run: () => IF.param() },
    ifDone:     { cat: 'interface', cd: 0.3, label: 'analysis done', run: () => IF.done() },
    ifDiscover: { cat: 'interface', cd: 0.3, label: 'new species', run: () => IF.discover() },
    ifWarn:     { cat: 'interface', cd: 0.3, label: 'two-tone warning', run: () => IF.warn() },
    ifSave:     { cat: 'interface', cd: 0.3, label: 'record saved', run: () => IF.save() },
    ifError:    { cat: 'interface', cd: 0.3, label: 'system error', run: () => IF.error() }
  };

  /* the rhythm layer (rhythm.js) voices every footfall itself while it is audible */
  function rhythmOwnsSteps() { return !!(window.NF_RHYTHM && window.NF_RHYTHM.active()); }
  /* shared graph for rhythm.js: same context, master chain, noise buffer and reverb send */
  function bus() { return built && ctx ? { ctx, out: master, noise: noiseBuf, reverb: rvIn, ready: ready(), pan: panFor } : null; }

  function event(name, o = {}) {
    const def = REG[name];
    if (!def) return;
    lastEvent = name;
    if (!ready() || !catOn(def.cat)) return;
    if (!cool('ev:' + name, def.cd)) return;
    try { def.run(o || {}); } catch (e) { /* audio must never break the sim */ }
  }

  /* ======================================================================
   * graph
   * ==================================================================== */
  function layerNoise(buf, type, freq, q) {
    const src = ctx.createBufferSource();
    src.buffer = buf; src.loop = true;
    const f = ctx.createBiquadFilter();
    f.type = type; f.frequency.value = freq; f.Q.value = q;
    const g = ctx.createGain(); g.gain.value = 0.0001;
    src.connect(f); f.connect(g);
    src.start(0, Math.random());
    return { src, f, g };
  }

  function build() {
    if (!ctx || built) return;
    makeBuffers();

    master = ctx.createGain();
    master.gain.value = muted ? 0 : masterVol;
    makeup = ctx.createGain();
    makeup.gain.value = 1.0; /* DynamicsCompressor already adds automatic makeup gain */
    comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -20; comp.knee.value = 10; comp.ratio.value = 5;
    comp.attack.value = 0.004; comp.release.value = 0.22;
    limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = -2; limiter.knee.value = 0; limiter.ratio.value = 20;
    limiter.attack.value = 0.001; limiter.release.value = 0.1;
    /* soft clip guard: nothing can exceed full scale even when many voices stack */
    shaper = ctx.createWaveShaper();
    const curve = new Float32Array(2048);
    for (let i = 0; i < curve.length; i++) { const x = (i / (curve.length - 1)) * 2 - 1; curve[i] = Math.tanh(1.3 * x) / Math.tanh(1.3) * 0.94; }
    shaper.curve = curve;
    master.connect(comp); comp.connect(makeup); makeup.connect(limiter); limiter.connect(shaper); shaper.connect(ctx.destination);

    makeReverb();

    for (const name of CATS) {
      const saved = uiState[name] || { on: true, vol: CAT_DEFAULT_VOL[name] };
      const c = { on: !!saved.on, vol: clamp(saved.vol, 0, 1), in: ctx.createGain() };
      c.in.gain.value = c.on ? c.vol : 0;
      c.in.connect(master);
      cat[name] = c;
    }

    /* --- continuous: environment --- */
    const wind = layerNoise(noiseBuf, 'bandpass', 480, 0.9);
    wind.g.connect(cat.environment.in);
    L.wind = wind.g; L.windFilter = wind.f; L.windGust = 1;
    const steam = layerNoise(noiseBuf, 'highpass', 2600, 0.6);
    steam.g.connect(cat.environment.in);
    L.steam = steam.g;
    const rumble = layerNoise(brownBuf, 'lowpass', 140, 0.8);
    rumble.g.connect(cat.environment.in);
    L.rumble = rumble.g;

    const humGain = ctx.createGain(); humGain.gain.value = 0.0001; humGain.connect(cat.environment.in);
    const humF = ctx.createBiquadFilter(); humF.type = 'lowpass'; humF.frequency.value = 420; humF.Q.value = 0.8; humF.connect(humGain);
    L.hum = humGain; L.humF = humF;
    L.humOsc = [[55, 'sawtooth', 0], [82.4, 'triangle', 5], [110, 'sine', -4], [165, 'triangle', 3]].map(([f, t, d]) => {
      const o = ctx.createOscillator(); o.type = t; o.frequency.value = f; o.detune.value = d;
      const og = ctx.createGain(); og.gain.value = f < 60 ? 0.5 : 0.35;
      o.connect(og); og.connect(humF); o.start(); return o;
    });
    const lfo = ctx.createOscillator(); lfo.type = 'sine'; lfo.frequency.value = 0.07;
    const lfoG = ctx.createGain(); lfoG.gain.value = 80;
    lfo.connect(lfoG); lfoG.connect(humF.frequency); lfo.start();

    /* --- continuous: creature energy-flow whine + body friction --- */
    const flowGain = ctx.createGain(); flowGain.gain.value = 0.0001; flowGain.connect(cat.creature.in);
    const flowF = ctx.createBiquadFilter(); flowF.type = 'bandpass'; flowF.frequency.value = 900; flowF.Q.value = 3; flowF.connect(flowGain);
    const flowOsc = ctx.createOscillator(); flowOsc.type = 'triangle'; flowOsc.frequency.value = 220; flowOsc.connect(flowF); flowOsc.start();
    L.flow = flowGain; L.flowOsc = flowOsc; L.flowF = flowF;

    const fric = layerNoise(noiseBuf, 'bandpass', 260, 0.8);
    fric.g.connect(cat.behavior.in);
    L.fric = fric.g;

    /* --- continuous: research station standby --- */
    const sb = ctx.createGain(); sb.gain.value = 0.0001; sb.connect(cat.interface.in);
    const sbF = ctx.createBiquadFilter(); sbF.type = 'bandpass'; sbF.frequency.value = 300; sbF.Q.value = 2.5; sbF.connect(sb);
    L.standby = sb;
    [[100, 'sawtooth'], [300, 'triangle']].forEach(([f, t]) => {
      const o = ctx.createOscillator(); o.type = t; o.frequency.value = f;
      const og = ctx.createGain(); og.gain.value = f === 100 ? 0.6 : 0.25;
      o.connect(og); og.connect(sbF); o.start();
    });

    built = true;
  }

  /* ======================================================================
   * simulation tracking
   * ==================================================================== */
  const T = {
    nextBeat: 0, nextBreath: 0, nextBubble: 0, nextGas: 0, nextGust: 0, nextMicro: 0,
    nextFlow: 0, nextRemote: 0, nextSense: 0, nextAlert: 0, lastSmooth: -1, lastDrag: 0,
    agentBeat: new Map(), stageIdx: -1, specKey: null, recKey: null, challenge: false,
    prevState: null, prevMode: null, prevV: 0, moved: false, hover: false, near: false,
    zone: null, flags: {}, prevPsi: 0, nextAlertFire: Object.create(null),
    pointerDown: false, prevSatisfied: 0, started: false
  };

  function stageOf(g) { let i = -1; for (let k = 0; k < GROWTH_STAGES.length; k++) if (g >= GROWTH_STAGES[k]) i = k; return i; }

  function trackSim() {
    const eco = G.eco();
    const c = G.cr();
    if (!eco || !c) return;
    const g = Number.isFinite(c.growth) ? c.growth : eco.growth;

    /* growth stages: follow the real growth value */
    const idx = stageOf(g);
    if (T.stageIdx === -1 && !T.started) { T.stageIdx = idx; T.started = true; }
    else if (idx < T.stageIdx) T.stageIdx = idx; /* replay / new seed */
    else if (idx > T.stageIdx) {
      for (let k = T.stageIdx + 1; k <= idx; k++) {
        if (ready() && catOn('growth') && k >= idx - 1) { const kk = k; setTimeout(() => ready() && GROWTH_FN[kk] && GROWTH_FN[kk](), (k - T.stageIdx - 1) * 180); }
      }
      T.stageIdx = idx;
    }

    /* specimen / generation changes */
    const key = eco.specimen ? eco.specimen.id + '|' + eco.specimen.generation : null;
    if (T.specKey && key && key !== T.specKey) {
      const rec = eco.records && eco.records[0];
      const fresh = rec && T.recKey !== rec.childId + '|' + rec.at;
      if (fresh) {
        T.recKey = rec.childId + '|' + rec.at;
        event(rec.success ? 'evoSuccess' : 'evoFail');
        setTimeout(() => { event('mutation'); }, 900);
        setTimeout(() => { event('propagation'); event('ifDone'); }, 1700);
        setTimeout(() => { event('ifSave'); }, 2400);
        if (rec.variant) setTimeout(() => event(rec.variant === 'hull' ? 'branchHull' : rec.variant === 'antennae' ? 'branchAnt' : 'branchLegs'), 600);
      } else {
        event('identify'); event('ifGene');
        setTimeout(() => { event('ifDiscover'); }, 700);
      }
    }
    T.specKey = key;
    if (eco.records && eco.records[0] && !T.recKey) T.recKey = eco.records[0].childId + '|' + eco.records[0].at;

    /* thermal trial */
    const trialNow = !!(eco.challenge && eco.challenge.active);
    if (trialNow && !T.challenge) { event('ifWarn'); duckEnv(0.8); event('zoneToCold'); }
    T.challenge = trialNow;
  }

  function duckEnv(sec) {
    if (!ready() || !cat.environment) return;
    const p = cat.environment.in.gain, t = now();
    p.cancelScheduledValues(t);
    p.setTargetAtTime(cat.environment.vol * 0.3, t, 0.08);
    p.setTargetAtTime(cat.environment.vol, t + sec, 0.5);
  }

  function trackBehavior(t) {
    const c = G.cr(); if (!c) return;
    const cfg = G.cfg();
    const mouse = G.mouse();
    const walk = cfg ? cfg.walk || 80 : 80;
    const v = Math.abs(c.v || 0);
    const spd = clamp(v / walk, 0, 1.3);

    /* stop => last landing */
    if (spd > 0.28) T.moved = true;
    if (T.moved && spd < 0.04) { T.moved = false; event('settle'); }

    /* creature state transitions */
    const st = c.state;
    if (st !== T.prevState) {
      const prev = T.prevState;
      if (prev === 'startled' || prev === 'defensive') event('calm');
      if (st === 'defensive' || st === 'shielded') event('structuralShift');
      if ((st === 'curious' || st === 'watch') && (prev === 'wander' || prev === 'idle' || prev === 'dormant' || prev === 'exploring' || prev === 'clustering' || prev === 'migrating')) {
        if (mouse && G.elapsed() - mouse.lastMove < 3) event('audience');
      }
      if (st === 'wary') event('observe');
      if (st === 'feeding') event('sensorSweep');
      if (st === 'satisfied') event('absorb');
      if (st === 'startled') startleImpact();
      T.prevState = st;
    }

    /* survival mode (explore / cluster / migrate) */
    const mode = c.survival ? c.survival.mode : null;
    if (mode !== T.prevMode) {
      if (mode === 'cluster') { event('cluster'); event('structuralShift'); }
      else if (mode === 'migrate') { event('meet'); }
      else if (mode === 'explore' && T.prevMode) { event('observe'); }
      if (mode === 'cluster' && (st === 'startled' || st === 'defensive')) event('conflict');
      T.prevMode = mode;
    }

    /* mouse hover / near / leave the creature */
    if (mouse && mouse.hit && !G.uiHover()) {
      const d = Math.hypot(mouse.hit.x - c.x, mouse.hit.z - c.z);
      const active = G.elapsed() - mouse.lastMove < 2.5;
      if (!T.hover && d < 150 && active) { T.hover = true; event('hoverCreature'); }
      else if (T.hover && d > 210) T.hover = false;
      const approach = cfg ? cfg.approach || 230 : 230;
      if (!T.near && d < approach && active) { T.near = true; event('mouseNear'); }
      else if (T.near && d > approach + 70) { T.near = false; event('mouseLeave'); }
    }

    /* habitat zone relative to the vent */
    const vi = ventInfo();
    const zone = vi.d < 240 ? 'hot' : vi.d > 520 ? 'cold' : T.zone || 'warm';
    if (T.zone && zone !== T.zone && (zone === 'hot' || zone === 'cold')) event(zone === 'hot' ? 'zoneToHot' : 'zoneToCold');
    T.zone = zone;
    void t;
  }

  function trackAlerts(t) {
    const env = G.env(); const c = G.cr();
    if (!env || !c || !ready() || !catOn('alert')) return;
    const f = T.flags;
    const temp = Number.isFinite(env.AIR_TEMP) ? env.AIR_TEMP : 15;
    const ph = Number.isFinite(env.PH_LEVEL) ? env.PH_LEVEL : 7;
    const psi = env.GEYSER_PSI || 0;
    const energy = Number.isFinite(c.energy) ? c.energy : 66;
    const habitat = Number.isFinite(c.habitat) ? c.habitat : 70;
    const due = (k, gap) => { if (t >= (T.nextAlertFire[k] || 0)) { T.nextAlertFire[k] = t + gap; return true; } return false; };

    const cold = temp < 0; if (cold && !f.cold) coldWarn(true); else if (cold && due('cold', rnd(0.7, 1.6))) coldWarn(false); f.cold = cold;
    const hot = temp > 45; if (hot && !f.hot) hotWarn(true); else if (hot && due('hot', rnd(1.0, 1.8))) hotWarn(false); f.hot = hot;
    const phBad = ph < 3 || ph > 10; if (phBad && due('ph', rnd(0.25, 0.7))) phUnstable(); f.ph = phBad;

    if (energy < 25 && !f.lowE) { lowEnergy(); f.lowE = true; }
    else if (energy > 40 && f.lowE) { recovered(); f.lowE = false; }

    const toxic = psi > 750 || env.eruptT > 0;
    if (toxic && !f.toxic) { IF.warn(); }
    if (toxic && due('toxic', 1.4)) toxicBeep();
    f.toxic = toxic;

    if (psi > 750 && T.prevPsi <= 750) geoShift();
    else if (Math.abs(psi - T.prevPsi) > 220 && due('geo', 4)) geoShift();
    T.prevPsi = psi;

    const vi = ventInfo();
    const danger = (psi > 700 && vi.d < 400) || (env.eruptT > 0 && vi.d < 700) || c.state === 'startled';
    if (danger && due('danger', 2.2)) dangerWarn();

    if (habitat < 35 && due('habitat', rnd(3, 6))) habitatPoor();
  }

  /* ======================================================================
   * per-frame update
   * ==================================================================== */
  function updateLayers(t) {
    const env = G.env(); const c = G.cr();
    if (!env || !c) return;
    const vi = ventInfo();
    const pressure = clamp((env.GEYSER_PSI || 0) / 1000, 0, 1);
    const temp = Number.isFinite(env.AIR_TEMP) ? env.AIR_TEMP : 15;
    const ecoS = G.eco(); const winter = ecoS && Number.isFinite(ecoS.winter) ? ecoS.winter : 0;
    const cold = clamp(-temp / 30 + winter * 0.35, 0, 1);
    const heat = clamp((temp - 35) / 25, 0, 1);
    const erupt = env.eruptT > 0 ? clamp(env.eruptT / (env.eruptTotal || 4.8), 0, 1) : 0;
    const hotZone = clamp(1 - vi.d / 520, 0, 1);
    const coldZone = 1 - clamp(1 - vi.d / 900, 0, 1) * 0.6;
    const cfg = G.cfg();
    const speed = clamp(Math.abs(c.v || 0) / ((cfg && cfg.walk) || 80), 0, 1);
    const dormant = c.state === 'dormant' ? 1 : 0;
    const en = Number.isFinite(c.energy) ? clamp(c.energy / 100, 0, 1) : 0.66;
    const s = life();

    smoothParam(L.wind.gain, (0.1 + cold * 0.12 + 0.05 * coldZone) * L.windGust, 0.6);
    smoothParam(L.steam.gain, 0.02 + pressure * 0.05 + hotZone * 0.04 + erupt * 0.08 + heat * 0.03, 0.4);
    smoothParam(L.rumble.gain, 0.07 + pressure * 0.12 + erupt * 0.25, 0.4);
    smoothParam(L.hum.gain, (0.04 + pressure * 0.03 + vi.prox * 0.025) * (dormant ? 0.7 : 1), 0.5);
    smoothParam(L.humF.frequency, 380 + pressure * 260 + heat * 120, 0.8);
    L.humOsc[0].frequency.setTargetAtTime(55 + pressure * 8, t, 0.5);
    L.humOsc[1].frequency.setTargetAtTime(82.4 + pressure * 10, t, 0.5);

    const wob = 1 + 0.015 * Math.sin(t * 5.3);
    smoothParam(L.flow.gain, (0.05 + speed * 0.12 + en * 0.06) * (dormant ? 0.4 : 1), 0.2);
    smoothParam(L.flowOsc.frequency, (170 + speed * 160 + en * 60) * s.ageMul * wob, 0.2);
    smoothParam(L.flowF.frequency, 700 + speed * 900, 0.2);
    smoothParam(L.fric.gain, speed * 0.28, 0.1);
    smoothParam(L.standby.gain, 0.03, 0.5);
  }

  function schedule(t) {
    const env = G.env(); const c = G.cr();
    if (!env || !c) return;
    const vi = ventInfo();
    const pressure = clamp((env.GEYSER_PSI || 0) / 1000, 0, 1);
    const hotZone = clamp(1 - vi.d / 520, 0, 1);
    const s = life();
    const mode = c.survival ? c.survival.mode : 'explore';
    const dormant = c.state === 'dormant';
    const cfg = G.cfg();
    const speed = clamp(Math.abs(c.v || 0) / ((cfg && cfg.walk) || 80), 0, 1);

    /* core pulse: rate follows energy, age, state; scheduled sample-accurately */
    if (catOn('creature')) {
      if (t >= T.nextBeat - 0.04) {
        const when = Math.max(t + 0.01, T.nextBeat);
        corePulse(when, false);
        let hz = s.ge.pulseHz * (0.5 + 0.7 * s.en) * lerp(1.35, 1, smooth01(s.g));
        if (dormant) hz *= 0.55;
        if (c.state === 'startled' || c.state === 'defensive') hz *= 1.5;
        if (s.en < 0.2) hz *= 0.75;
        T.nextBeat = when + 1 / clamp(hz, 0.3, 2.2);
      }
      /* colony pulses: nearest two individuals; phase-lock to the hero when grouping */
      const ags = popAgents();
      if (ags.length) {
        const group = mode === 'cluster' || mode === 'migrate';
        let idx = 0;
        for (const a of ags) {
          if (!a.audible) continue;
          const nb = T.agentBeat.get(a.id);
          if (nb === undefined) T.agentBeat.set(a.id, t + rnd(0.2, 0.9));
          else if (t >= nb - 0.04) {
            const when = Math.max(t + 0.01, nb);
            agentPulse(a, when);
            const ge = genesFor(a.spec);
            const own = when + 1 / clamp(ge.pulseHz * (0.5 + 0.007 * (a.energy || 60)), 0.3, 2.2);
            T.agentBeat.set(a.id, group ? Math.max(T.nextBeat, t) + 0.05 * (idx + 1) + (own - when) * 0 : own);
          }
          idx++;
        }
      }
      if (speed < 0.1 && t >= T.nextBreath) { ventilation(); T.nextBreath = t + rnd(3.2, 5.2); }
      if (t >= T.nextFlow) { energyFlow(); T.nextFlow = t + rnd(1.1, 2.6) / (0.5 + s.en); }
      if (t >= T.nextMicro) { microbial(0.05); T.nextMicro = t + rnd(0.5, 1.6) / (0.4 + (c.symbiosis || 30) / 60); }
      if (t >= T.nextSense && cool('autoSense', 4)) { if (Math.random() < 0.7) sensorSweep({ vol: 0.55 }); T.nextSense = t + rnd(9, 18) / s.ge.sense; }
    }

    /* environment random events */
    if (catOn('environment')) {
      if (t >= T.nextBubble) { bubble(clamp(vi.d / 1100, 0.05, 0.85)); T.nextBubble = t + rnd(0.5, 2.4) / (0.35 + hotZone * 1.6 + pressure * 1.2); }
      if (t >= T.nextGas) { gasVent(); T.nextGas = t + rnd(7, 15) / (0.6 + pressure * 1.2); }
      if (t >= T.nextGust) { windGust(); T.nextGust = t + rnd(3, 8); }
    }

    /* distant companions: denser and synchronized when the specimen clusters or migrates */
    if (catOn('behavior') && t >= T.nextRemote) {
      const k = mode === 'cluster' ? 3 : mode === 'migrate' ? 2 : 1;
      const gap = mode === 'cluster' ? rnd(3.5, 6) : mode === 'migrate' ? rnd(4, 7) : rnd(9, 18);
      const ags2 = popAgents();
      if (!dormant && ags2.length) {
        const near = ags2.filter(a => a.dist == null || a.dist < 1100).slice();
        if (mode === 'migrate') near.forEach((a, i) => agentCall(a, i * 0.34));
        else if (mode === 'cluster') near.slice(0, 3).forEach((a, i) => agentCall(a, i * 0.06));
        else if (near.length) agentCall(pick(near), 0);
        if (Math.random() < 0.6) replyToCall();
      } else if (!dormant) {
        if (mode === 'migrate') {
          const beat = 0.34;
          for (let i = 0; i < 3; i++) remoteCall(i, { at: i * beat, far: 0.65, gain: 0.17 });
        } else {
          for (let i = 0; i < k; i++) remoteCall(Math.floor(Math.random() * 3) + i, { at: i * 0.06, far: 0.6 + i * 0.05, gain: 0.2 - i * 0.02 });
        }
        if (Math.random() < 0.6) replyToCall();
      }
      T.nextRemote = t + gap;
    }
  }

  function update() {
    if (!built || !ctx) { trackSim(); return; }
    if (document.hidden) return;
    trackSim();
    if (!ready()) return;
    const t = now();
    trackBehavior(t);
    trackAlerts(t);
    if (t - T.lastSmooth > 0.1) { T.lastSmooth = t; updateLayers(t); }
    schedule(t);
  }

  /* ======================================================================
   * control: init / mute / volumes / UI
   * ==================================================================== */
  function setStatus() {
    const el = document.getElementById('audioStatus');
    const btns = document.querySelectorAll('.js-audio-init');
    const mute = document.getElementById('audioMute');
    let txt = 'OFF // 按 INITIALIZE AUDIO 啟動聲音';
    if (failed) txt = 'ERROR // 此瀏覽器不支援 Web Audio';
    else if (userStarted) txt = muted ? 'MUTED // 已靜音（M）' : 'ON // MASTER ' + Math.round(masterVol * 100) + '%';
    if (el) { el.textContent = txt; el.dataset.mode = failed ? 'error' : userStarted ? (muted ? 'muted' : 'on') : 'off'; }
    btns.forEach(b => {
      b.classList.toggle('is-on', userStarted && !muted);
      b.setAttribute('aria-pressed', String(userStarted));
      b.disabled = failed;
      const label = b.querySelector('.aud-label');
      if (label) label.textContent = failed ? 'AUDIO N/A' : userStarted ? (muted ? 'AUDIO MUTED' : 'AUDIO ON') : 'INITIALIZE AUDIO';
    });
    if (mute) { mute.textContent = muted ? 'UNMUTE' : 'MUTE'; mute.setAttribute('aria-pressed', String(muted)); mute.classList.toggle('is-on', muted); mute.disabled = !userStarted; }
  }

  function init() {
    if (!AC || failed) { failed = !AC; setStatus(); return false; }
    try {
      if (!ctx) ctx = new AC({ latencyHint: 'interactive' });
      if (!built) build();
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
      if (!userStarted) {
        userStarted = true;
        T.nextBeat = now() + 1.2; T.nextBreath = now() + 2; T.nextBubble = now() + 0.8; T.nextGas = now() + 5;
        T.nextGust = now() + 2; T.nextMicro = now() + 1; T.nextFlow = now() + 1.5; T.nextRemote = now() + 8; T.nextSense = now() + 10;
        const go = () => { event('ifBoot'); };
        if (ctx.state === 'running') go(); else ctx.resume().then(go).catch(() => {});
      }
    } catch (e) { failed = true; }
    setStatus();
    return !failed;
  }

  function applyMaster() {
    if (master) smoothParam(master.gain, muted ? 0 : masterVol, 0.04);
  }
  function toggleMute() {
    if (!userStarted) return;
    muted = !muted;
    applyMaster();
    if (!muted && ctx && ctx.state === 'suspended') ctx.resume().catch(() => {});
    setStatus();
  }
  function setMaster(v) { masterVol = clamp(v, 0, 1); applyMaster(); setStatus(); }
  function setCategory(name, o) {
    if (uiState[name]) {
      if (o.on != null) uiState[name].on = !!o.on;
      if (o.vol != null) uiState[name].vol = clamp(o.vol, 0, 1);
    }
    const c = cat[name]; if (!c) return;
    if (o.on != null) c.on = !!o.on;
    if (o.vol != null) c.vol = clamp(o.vol, 0, 1);
    smoothParam(c.in.gain, c.on ? c.vol : 0, 0.05);
  }

  /* UI state is kept even before the context exists */
  const uiState = {};
  CATS.forEach(n => { uiState[n] = { on: true, vol: CAT_DEFAULT_VOL[n] }; });

  function bindUi() {
    document.querySelectorAll('.js-audio-init').forEach(b => b.addEventListener('click', () => {
      if (!userStarted) init(); else toggleMute();
    }));
    const muteBtn = document.getElementById('audioMute');
    muteBtn?.addEventListener('click', toggleMute);

    const m = document.getElementById('audioMaster');
    const mv = document.getElementById('audioMasterVal');
    if (m) {
      m.value = String(Math.round(MASTER_DEFAULT * 100));
      const sync = () => { setMaster(parseInt(m.value, 10) / 100); if (mv) mv.textContent = m.value + '%'; };
      m.addEventListener('input', sync);
      if (mv) mv.textContent = m.value + '%';
    }

    document.querySelectorAll('.aud-row[data-cat]').forEach(row => {
      const name = row.dataset.cat;
      const tgl = row.querySelector('.aud-toggle');
      const rng = row.querySelector('input[type=range]');
      if (rng) rng.value = String(Math.round(CAT_DEFAULT_VOL[name] * 100));
      tgl?.addEventListener('click', () => {
        const on = !(tgl.getAttribute('aria-pressed') === 'true');
        tgl.setAttribute('aria-pressed', String(on));
        tgl.classList.toggle('is-on', on);
        uiState[name].on = on;
        setCategory(name, { on });
        row.classList.toggle('is-off', !on);
      });
      rng?.addEventListener('input', () => {
        const vol = parseInt(rng.value, 10) / 100;
        uiState[name].vol = vol;
        setCategory(name, { vol });
      });
    });

    const grid = document.getElementById('audioTestGrid');
    if (grid) {
      const groups = {};
      Object.keys(REG).forEach(k => { (groups[REG[k].cat] = groups[REG[k].cat] || []).push(k); });
      CATS.forEach(cn => {
        if (!groups[cn]) return;
        const h = document.createElement('span');
        h.className = 'aud-test-cat'; h.textContent = cn.toUpperCase();
        grid.appendChild(h);
        groups[cn].forEach(k => {
          const b = document.createElement('button');
          b.type = 'button'; b.dataset.test = k; b.textContent = REG[k].label;
          b.addEventListener('click', () => testEvent(k));
          grid.appendChild(b);
        });
      });
    }

    /* interaction sounds that come straight from the UI */
    const on = (id, fn) => document.getElementById(id)?.addEventListener('click', fn);
    on('deckToggle', () => setTimeout(() => {
      const open = document.getElementById('telemetryDeck')?.classList.contains('is-open');
      event(open ? 'deckOpen' : 'deckClose');
      if (open) setTimeout(() => event('ifLoad'), 160);
    }, 0));
    on('deckClose', () => event('deckClose'));
    on('replayGrowthBtn', () => { event('growthStart'); });
    on('reseedBtn', () => { /* identify / gene read come from the specimen change */ });
    on('trialBtn', () => event('ui'));
    on('eruptBtn', () => event('ui'));
    on('motionToggle', () => event('ui'));
    document.querySelectorAll('.feed-btn').forEach(b => b.addEventListener('click', () => event('ui')));
    document.getElementById('terminalForm')?.addEventListener('submit', () => event('ui'));
    document.querySelectorAll('#variantGrid .variant-btn').forEach(b => b.addEventListener('click', () => {
      const v = b.dataset.variant;
      event(v === 'hull' ? 'branchHull' : v === 'antennae' ? 'branchAnt' : 'branchLegs');
    }));

    /* click on the creature and dragging need the pointer, not the sketch */
    window.addEventListener('pointerdown', e => {
      if (e.target && e.target.tagName === 'CANVAS') {
        T.pointerDown = true;
        const c = G.cr(), m2 = G.mouse();
        if (c && m2 && m2.hit && Math.hypot(m2.hit.x - c.x, m2.hit.z - c.z) < 120) event('clickCreature');
      }
    }, { passive: true });
    window.addEventListener('pointerup', () => { T.pointerDown = false; }, { passive: true });
    window.addEventListener('pointermove', () => {
      if (!T.pointerDown || !ready()) return;
      const c = G.cr(), m2 = G.mouse();
      if (c && m2 && m2.hit && Math.hypot(m2.hit.x - c.x, m2.hit.z - c.z) < 170) event('drag');
    }, { passive: true });

    setStatus();
  }

  function testEvent(name) {
    if (!REG[name]) return false;
    if (!userStarted) { init(); }
    const run = () => {
      const c = G.cr();
      /* test buttons bypass cooldown and category-off silently, but still respect mute/master */
      if (!ready()) return;
      const def = REG[name];
      if (!catOn(def.cat)) return;
      for (const k of Object.keys(lastFire)) delete lastFire[k];
      const o = { x: c ? c.x + 60 : 0, z: c ? c.z : 0, near: true, side: 1 };
      try { def.run(o); lastEvent = name; } catch (_) { /* ignore */ }
    };
    if (ctx && ctx.state === 'running') run();
    else if (ctx) ctx.resume().then(() => setTimeout(run, 60)).catch(() => {});
    return true;
  }

  function onKey(e) {
    const target = e.target;
    if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
    if ((e.key === 'm' || e.key === 'M') && !e.ctrlKey && !e.metaKey && !e.altKey) toggleMute();
  }

  function install() {
    if (installed) return;
    installed = true;
    bindUi();
    window.addEventListener('keydown', onKey, { passive: true });
    document.addEventListener('visibilitychange', () => {
      if (!ctx || !userStarted) return;
      if (document.hidden) ctx.suspend().catch(() => {});
      else if (!muted) ctx.resume().catch(() => {});
    });
    window.addEventListener('pagehide', () => { if (ctx) ctx.suspend().catch(() => {}); });
  }

  function state() {
    return {
      supported: !!AC, started: userStarted, muted, context: ctx ? ctx.state : 'none', lastEvent,
      master: masterVol, voices, genes: genes(), categories: CATS.map(n => ({ name: n, on: cat[n] ? cat[n].on : uiState[n].on, vol: cat[n] ? cat[n].vol : uiState[n].vol }))
    };
  }

  /* expose the graph for offline verification (read-only helpers) */
  window.NF_AUDIO = {
    install, init, update, event, toggleMute, setMaster, setCategory, test: testEvent, state, bus, genesFor,
    events: () => Object.keys(REG),
    _debug: { get L() { return L; }, get ctx() { return ctx; }, REG, GROWTH_FN, build, setCtx(c) { ctx = c; } }
  };
})();
