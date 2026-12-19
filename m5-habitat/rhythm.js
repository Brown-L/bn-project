/* NEON FAUNA / rhythm
 *
 * Footfall-driven generative music. Every real foot touchdown (hero: stepLegs; colony: the
 * phase-driven foot cycle) calls NF_RHYTHM.foot(). The event is
 *   1. mapped to a voice by the individual's gene type, foot side, age and state,
 *   2. optionally snapped to a shared 16th-note grid (delay only, never earlier than the touchdown,
 *      and never more than the quantize window, so gait animation is untouched),
 *   3. synthesised on the existing NF_AUDIO graph (same master, compressor, limiter, reverb),
 *   4. mirrored by a ground ripple that starts at the same scheduled time.
 * A lookahead scheduler (25 ms timer, 140 ms window; see web.dev "A tale of two clocks") adds the
 * collective layers (pad, hats, bass, unison kick, arpeggio). They fade in with the number of
 * walking individuals, their cohesion and their heading sync, and fade out when everyone stops.
 *
 * Nothing here plays sound by itself on a fixed interval: with no footfalls the layers decay to silence.
 */
(() => {
  'use strict';

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const pnow = () => performance.now() / 1000;
  const rnd = (a, b) => a + Math.random() * (b - a);
  const STORE = 'neon-fauna-rhythm-v1';

  /* ---------------------------------------------------------------- settings */
  const S = { enabled: true, visual: true, hud: false, paused: false, muted: false, vol: 0.9, quant: 0.85, backing: 0.8 };
  try {
    const raw = window.localStorage && localStorage.getItem(STORE);
    if (raw) { const o = JSON.parse(raw); for (const k of Object.keys(S)) if (typeof o[k] === typeof S[k]) S[k] = o[k]; }
  } catch (_) { /* optional */ }
  S.paused = false;
  const saveSettings = () => { try { localStorage.setItem(STORE, JSON.stringify(S)); } catch (_) { /* optional */ } };

  /* ------------------------------------------------------------ musical data */
  const TYPE = {
    legs: { col: [25, 242, 255], label: 'LONG LEGS', voices: 'HAT · SNARE · PLUCK' },
    hull: { col: [255, 184, 0], label: 'BROAD HULL', voices: 'KICK · BASS' },
    sense: { col: [255, 46, 147], label: 'SENSOR', voices: 'PERC · BLIP' }
  };
  /* A minor pentatonic world: summer A-F-C-G, winter A-Dm-F-E7 (semitones above A) */
  const PROG_SUMMER = [
    { name: 'Am', root: 0, tones: [0, 3, 7] }, { name: 'F', root: 8, tones: [8, 12, 15] },
    { name: 'C', root: 3, tones: [3, 7, 10] }, { name: 'G', root: 10, tones: [10, 14, 17] }];
  const PROG_WINTER = [
    { name: 'Am', root: 0, tones: [0, 3, 7] }, { name: 'Dm', root: 5, tones: [5, 8, 12] },
    { name: 'F', root: 8, tones: [8, 12, 15] }, { name: 'E7', root: 7, tones: [7, 11, 14] }];
  const A1 = 55;
  const hz = (semi, oct = 0) => A1 * Math.pow(2, (semi + 12 * oct) / 12);

  /* ------------------------------------------------------------------- state */
  const R = {
    bpm: 94, bpmApplied: 94, anchorT: pnow(), anchorBeat: 0, nextSlot: 0,
    walkers: 0, total: 0, coh: 0, sync: 0, lastFoot: -99,
    layers: { hat: 0, pad: 0, bass: 0, uni: 0, arp: 0 },
    target: { hat: 0, pad: 0, bass: 0, uni: 0, arp: 0 },
    chord: PROG_SUMMER[0], chordIdx: 0, winter: 0,
    active: 0, stats: { foots: 0, snapped: 0, played: 0, dropped: 0, ripples: 0 }, log: [],
    lastAnalysis: 0, lastLink: -99, linkPairs: new Map(), lastHud: 0
  };
  const creatures = new Map();
  const pending = [];
  let ripples = [];
  const MAXV = 16, MAX_RIPPLES = 26, MAX_PENDING = 48;
  const kindCd = Object.create(null);
  let AU = null;             /* NF_AUDIO.bus() snapshot */
  let G = null;              /* our own graph on that context */
  let timer = 0;

  const beatPos = t => R.anchorBeat + (t - R.anchorT) * R.bpmApplied / 60;
  const slotTime = k => R.anchorT + (k / 4 - R.anchorBeat) * 60 / R.bpmApplied;
  function reanchor(newBpm) {
    const t = pnow();
    R.anchorBeat = beatPos(t); R.anchorT = t; R.bpmApplied = newBpm;
  }

  /* ----------------------------------------------------------------- genes */
  function genesOf(spec) {
    if (window.NF_AUDIO && window.NF_AUDIO.genesFor) { try { return window.NF_AUDIO.genesFor(spec); } catch (_) { /* fall through */ } }
    return { type: 'legs', pitch: 1, pulseHz: 1, mass: 1 };
  }

  /* voice profile from the individual's real traits and current state, not from its id */
  function profile(o) {
    const ge = genesOf(o.spec);
    const type = TYPE[ge.type] ? ge.type : 'legs';
    const growth = Number.isFinite(o.growth) ? clamp(o.growth, 0, 1) : 1;
    const age = growth * growth * (3 - 2 * growth);          /* 0 propagule .. 1 adult */
    const young = 1 - age;
    const walk = o.walk || 80;
    const sp = clamp(Math.abs(o.v || 0) / walk, 0, 1.3);
    const en = Number.isFinite(o.energy) ? clamp(o.energy / 100, 0, 1) : 0.66;
    const tired = en < 0.28 ? (0.28 - en) / 0.28 : 0;
    const dist = Math.max(0, o.dist || 0);
    const far = clamp(dist / 900, 0, 0.85);
    return {
      type, ge, age, young, sp, far,
      pm: clamp(ge.pitch * (1 + 0.55 * young) * (0.96 + 0.08 * sp) * (1 - 0.06 * tired), 0.55, 2.2),
      dec: lerp(0.62, 1.0, age) * (type === 'hull' ? 1.25 : type === 'legs' ? 0.85 : 1),
      body: lerp(0.35, 1.0, age) * (type === 'hull' ? 1.25 : 0.85),
      bright: type === 'legs' ? 1.25 : type === 'hull' ? 0.7 : 1,
      vel: clamp((0.5 + 0.5 * Math.min(1, sp)) * (1 - 0.4 * tired) * (1 - 0.55 * far), 0.12, 1.1),
      q: lerp(0.4, 1.0, age),           /* quantize strength: young gaits are looser */
      jitter: 0.018 * young + 0.002
    };
  }

  function creature(o, pf) {
    const key = String(o.id);
    let c = creatures.get(key);
    if (!c) {
      c = { id: key, hero: !!o.hero, n: 0, last: [-9, -9], slotT: new Float64Array(16).fill(-9), slotV: new Float32Array(16), type: pf.type, seen: 0, x: 0, z: 0, v: 0, a: 0, voice: '' };
      creatures.set(key, c);
    }
    c.type = pf.type; c.seen = pnow(); c.x = o.x; c.z = o.z; c.v = o.v || 0; c.a = o.a || 0;
    return c;
  }

  /* ------------------------------------------------------------- audio graph */
  function graph() {
    if (!window.NF_AUDIO || !window.NF_AUDIO.bus) return false;
    const b = window.NF_AUDIO.bus();
    if (!b) return false;
    AU = b;
    if (G && G.ctx === b.ctx) return true;
    const ctx = b.ctx;
    const mk = v => { const g = ctx.createGain(); g.gain.value = v; return g; };
    const sum = mk(1), out = mk(0);
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -18; comp.knee.value = 12; comp.ratio.value = 4; comp.attack.value = 0.006; comp.release.value = 0.18;
    const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 28; hp.Q.value = 0.5;
    sum.connect(hp); hp.connect(comp); comp.connect(out); out.connect(b.out);
    const drum = mk(1), synth = mk(1), fx = mk(1);
    const bassBus = mk(1), padBus = mk(0), bassDuck = mk(1), padDuck = mk(1);
    drum.connect(sum); synth.connect(sum); fx.connect(sum);
    bassBus.connect(bassDuck); bassDuck.connect(sum); padBus.connect(padDuck); padDuck.connect(sum);
    G = { ctx, sum, out, comp, drum, synth, fx, bass: bassBus, pad: padBus, bassDuck, padDuck, noise: b.noise, reverb: b.reverb };
    applyOut(0.5);
    return true;
  }
  function applyOut(tc = 0.08) {
    if (!G) return;
    const on = S.enabled && !S.paused && !S.muted;
    G.out.gain.setTargetAtTime(on ? S.vol : 0, G.ctx.currentTime, tc);
  }
  function audioOK() {
    if (!S.enabled || S.paused || S.muted) return false;
    if (!graph()) return false;
    return !!(AU && AU.ready && G.ctx.state === 'running');
  }
  const toAudio = tp => Math.max(G.ctx.currentTime + 0.002, G.ctx.currentTime + (tp - pnow()));

  /* ------------------------------------------------------------ voice helpers */
  function track(src, nodes) {
    R.active++;
    let done = false;
    src.onended = () => {
      if (done) return; done = true; R.active = Math.max(0, R.active - 1);
      for (const n of nodes) { try { n.disconnect(); } catch (_) { /* ignore */ } }
    };
  }
  function env(p, t, a, pk, d) {
    p.setValueAtTime(0.0001, t);
    p.exponentialRampToValueAtTime(Math.max(0.0002, pk), t + a);
    p.exponentialRampToValueAtTime(0.0001, t + a + d);
  }
  /* one voice = a group of sources feeding a shared tail (optional pan, reverb send) */
  function tail(o, dest, nodes) {
    const ctx = G.ctx;
    let head = dest;
    if (o.pan && ctx.createStereoPanner) {
      const p = ctx.createStereoPanner(); p.pan.value = clamp(o.pan, -1, 1); p.connect(dest); nodes.push(p); head = p;
    }
    if (o.wet > 0.02 && G.reverb) {
      const w = ctx.createGain(); w.gain.value = o.wet; w.connect(G.reverb); nodes.push(w);
      const g = ctx.createGain(); g.connect(head); g.connect(w); nodes.push(g); return g;
    }
    return head;
  }
  function osc(t, type, f, o, dest, nodes, last) {
    const ctx = G.ctx;
    const os = ctx.createOscillator(); os.type = type;
    os.frequency.setValueAtTime(Math.max(20, f), t);
    if (o.end) os.frequency.exponentialRampToValueAtTime(Math.max(20, o.end), t + (o.glide || o.d * 0.3));
    if (o.det) os.detune.value = o.det;
    const g = ctx.createGain(); env(g.gain, t, o.a || 0.002, o.g, o.d);
    os.connect(g);
    let out = g;
    if (o.lp) {
      const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.Q.value = o.q || 0.7;
      lp.frequency.setValueAtTime(o.lp, t);
      if (o.lpEnd) lp.frequency.exponentialRampToValueAtTime(Math.max(40, o.lpEnd), t + (o.lpT || o.d * 0.6));
      g.connect(lp); out = lp; nodes.push(lp);
    }
    out.connect(dest); nodes.push(os, g);
    os.start(t); os.stop(t + (o.a || 0.002) + o.d + 0.06);
    if (last) track(os, nodes);
    return os;
  }
  function noiseHit(t, o, dest, nodes, last) {
    const ctx = G.ctx;
    const src = ctx.createBufferSource(); src.buffer = G.noise; src.loop = true;
    const f = ctx.createBiquadFilter(); f.type = o.type || 'bandpass';
    f.frequency.setValueAtTime(o.f, t); if (o.fEnd) f.frequency.exponentialRampToValueAtTime(Math.max(40, o.fEnd), t + o.d);
    f.Q.value = o.q || 0.8;
    const g = ctx.createGain(); env(g.gain, t, o.a || 0.001, o.g, o.d);
    src.connect(f); f.connect(g); g.connect(dest); nodes.push(src, f, g);
    src.start(t, Math.random() * 1.5); src.stop(t + (o.a || 0.001) + o.d + 0.06);
    if (last) track(src, nodes);
  }
  function duck(t, amt, tc = 0.1) {
    for (const g of [G.bassDuck.gain, G.padDuck.gain]) {
      g.setValueAtTime(1 - amt, t); g.setTargetAtTime(1, t + 0.012, tc);
    }
  }

  /* ------------------------------------------------------------------ voices */
  const V = {
    kick(t, o) {
      const n = [], d = tail(o, G.drum, n), pm = o.pm, dec = 0.3 * o.dec;
      osc(t, 'sine', 165 * pm, { end: 46 * pm, glide: 0.05, a: 0.002, g: 0.95 * o.vel, d: dec + 0.08 }, d, n);
      noiseHit(t, { type: 'highpass', f: 1800, g: 0.22 * o.vel, d: 0.014 }, d, n);
      osc(t, 'sine', 54 * pm, { a: 0.004, g: 0.42 * o.vel * o.body, d: 0.22 + 0.45 * o.body * o.dec }, d, n, true);
      duck(t, 0.5 * o.vel);
    },
    snare(t, o) {
      const n = [], d = tail(o, G.drum, n);
      osc(t, 'triangle', 205 * o.pm, { end: 130 * o.pm, glide: 0.04, a: 0.001, g: 0.34 * o.vel, d: 0.07 }, d, n);
      noiseHit(t, { f: 1700 * Math.sqrt(o.pm), q: 0.7, g: 0.5 * o.vel, d: 0.17 * o.dec }, d, n, true);
    },
    hat(t, o) {
      const n = [], d = tail(o, G.drum, n), open = o.open;
      osc(t, 'square', 7800 * Math.sqrt(o.pm), { a: 0.001, g: 0.05 * o.vel, d: open ? 0.2 : 0.035 }, d, n);
      noiseHit(t, { type: 'highpass', f: 7000 * o.bright, q: 0.6, g: 0.32 * o.vel, d: open ? 0.26 : 0.04 * o.dec + 0.03 }, d, n, true);
    },
    perc(t, o) {
      const n = [], d = tail(o, G.fx, n), base = 420 * o.pm;
      osc(t, 'triangle', 720 * o.pm, { end: 260 * o.pm, glide: 0.03, a: 0.001, g: 0.26 * o.vel, d: 0.05 }, d, n);
      noiseHit(t, { f: 3300, q: 4, g: 0.16 * o.vel, d: 0.025 }, d, n);
      [1, 2.76, 5.4].forEach((r, i) => osc(t, 'sine', base * r, { a: 0.001, g: 0.24 * o.vel / (1 + i * 0.8), d: (0.16 * o.dec) / (1 + i * 0.55) }, d, n, i === 0));
    },
    bass(t, o) {
      const n = [], d = tail(o, G.bass, n), f = o.f;
      osc(t, 'sawtooth', f, { a: 0.004, g: 0.34 * o.vel, d: 0.3 * o.dec, lp: f * 7, lpEnd: f * 1.6, lpT: 0.2, q: 1.2 }, d, n);
      osc(t, 'sine', f, { a: 0.004, g: 0.5 * o.vel * o.body, d: 0.34 * o.dec + 0.06 }, d, n, true);
    },
    pluck(t, o) {
      const n = [], d = tail(o, G.synth, n), f = o.f;
      osc(t, 'sine', f * 2, { a: 0.002, g: 0.05 * o.vel, d: 0.18 }, d, n);
      [-7, 7].forEach((det, i) => osc(t, 'sawtooth', f, { det, a: 0.002, g: 0.17 * o.vel, d: 0.34 * o.dec, lp: 3400 * o.bright, lpEnd: 600, lpT: 0.25 }, d, n, i === 1));
    },
    blip(t, o) {
      const n = [], d = tail(o, G.synth, n), f = o.f;
      osc(t, 'triangle', f * 2.005, { a: 0.002, g: 0.05 * o.vel, d: 0.14 }, d, n);
      const car = osc(t, 'sine', f, { a: 0.002, g: 0.22 * o.vel, d: 0.22 * o.dec, end: f * 1.03, glide: 0.08 }, d, n, true);
      const ctx = G.ctx, mod = ctx.createOscillator(), mg = ctx.createGain();
      mod.type = 'sine'; mod.frequency.setValueAtTime(f * 3, t);
      mg.gain.setValueAtTime(f * 1.6, t); mg.gain.exponentialRampToValueAtTime(f * 0.05, t + 0.2);
      mod.connect(mg); mg.connect(car.frequency); mod.start(t); mod.stop(t + 0.3); n.push(mod, mg);
    },
    chirp(t, o) {
      const tones = o.tones;
      tones.forEach((f, i) => {
        const n = [], d = tail(o, G.fx, n), tt = t + i * 0.058;
        osc(tt, 'triangle', f * 2.01, { a: 0.002, g: 0.06 * o.vel, d: 0.07 }, d, n);
        osc(tt, 'sine', f, { a: 0.002, g: 0.2 * o.vel, d: 0.1 }, d, n, true);
      });
    },
    padChord(t, o) {
      const n = [], d = tail({ wet: 0.35 }, G.pad, n), dur = o.dur, ctx = G.ctx;
      o.chord.tones.forEach((semi, ti) => {
        for (const det of [-6, 6]) {
          const f = hz(semi, ti === 0 ? 1 : 2);
          const os = ctx.createOscillator(); os.type = 'sawtooth'; os.frequency.value = f; os.detune.value = det;
          const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 760; lp.Q.value = 0.6;
          const g = ctx.createGain();
          g.gain.setValueAtTime(0.0001, t);
          g.gain.exponentialRampToValueAtTime(0.1, t + Math.min(1.2, dur * 0.3));
          g.gain.setValueAtTime(0.1, t + dur * 0.7);
          g.gain.exponentialRampToValueAtTime(0.0001, t + dur + 0.9);
          os.connect(lp); lp.connect(g); g.connect(d);
          os.start(t); os.stop(t + dur + 1);
          if (ti === 2 && det === 6) track(os, [os, lp, g, ...n]);
        }
      });
    }
  };

  /* global per-kind cooldown + voice budget; drums outrank decoration */
  const PRIO = { kick: 3, bass: 3, snare: 2, hat: 1, perc: 1, pluck: 2, blip: 1, chirp: 1, padChord: 3 };
  const CD = { kick: 0.05, snare: 0.04, hat: 0.03, perc: 0.04, bass: 0.07, pluck: 0.06, blip: 0.06, chirp: 0.3, padChord: 1 };
  function play(kind, tp, o) {
    if (!G) return false;
    const t = toAudio(tp);
    const prio = PRIO[kind] || 1;
    if (R.active >= MAXV && prio < 3) { R.stats.dropped++; return false; }
    if (R.active >= MAXV + 8) { R.stats.dropped++; return false; }
    if (tp - (kindCd[kind] ?? -9) < CD[kind]) { R.stats.dropped++; return false; }
    kindCd[kind] = tp;
    try { V[kind](t, o); R.stats.played++; return true; } catch (e) { return false; }
  }

  /* ------------------------------------------------------- footfall → music */
  function noteFor(c, side, pf) {
    const ch = R.chord, n = c.n;
    if (pf.type === 'hull') return hz(side === 1 && n % 4 >= 2 ? ch.root + 7 : ch.root, 0);                   /* root / fifth */
    const idx = n % 6, oct = (pf.type === 'legs' ? 3 : 2) + (idx >= 3 ? 1 : 0);
    return hz(ch.tones[idx % 3], oct);
  }

  function foot(o) {
    if (!o) return;
    const t = pnow();
    if (Math.abs(o.v || 0) < 10) return;                  /* standing / adjusting in place: no beat */
    const pf = profile(o), c = creature(o, pf), side = o.side ? 1 : 0;
    if (t - c.last[side] < 0.085) return;                 /* per-individual, per-foot cooldown */
    c.last[side] = t; R.lastFoot = t; R.stats.foots++;
    c.n++;

    /* beat quantization: wait for the next 16th only if it is close enough; never play early */
    const bp = beatPos(t), nextG = Math.ceil(bp * 4 - 1e-6) / 4;
    const dGrid = (nextG - bp) * 60 / R.bpmApplied;
    const win = S.quant * 0.075 * pf.q;
    let delay = 0, snapped = false;
    if (dGrid <= win) { delay = dGrid; snapped = true; R.stats.snapped++; }
    delay += Math.random() * pf.jitter;                   /* loose, unsteady young gait */
    const slot = ((Math.round((bp + delay * R.bpmApplied / 60) * 4) % 16) + 16) % 16;
    const tEvt = t + delay;
    c.slotT[slot] = tEvt; c.slotV[slot] = pf.vel; c.last[side] = t;

    /* voice plan (type × foot side × step counter) */
    const heavy = pf.sp > 0.7;
    let kind;
    if (pf.type === 'legs') kind = side === 0 ? 'hat' : (c.n % 4 < 2 ? 'pluck' : 'snare');
    else if (pf.type === 'hull') kind = side === 0 ? 'kick' : 'bass';
    else kind = side === 0 ? 'perc' : 'blip';
    c.voice = kind.toUpperCase();

    const accent = slot % 4 === 0 ? 1.18 : slot % 2 === 0 ? 1 : 0.88;
    const crowd = 1 / (1 + 0.22 * Math.max(0, R.walkers - 1));      /* keep many walkers readable */
    const vel = clamp(pf.vel * accent * crowd * (heavy ? 1.08 : 1), 0.08, 1.2);
    const pan = AU && AU.pan ? AU.pan(o.x, o.z) : 0;
    const lat = G ? clamp(G.ctx.outputLatency || G.ctx.baseLatency || 0, 0, 0.15) : 0;

    if (S.visual && pending.length < MAX_PENDING) {
      const col = TYPE[pf.type].col;
      pending.push({ t: tEvt + lat, x: o.x, z: o.z, rot: (o.a || 0) + (side ? 0 : Math.PI), col, s: clamp(0.35 + 0.65 * pf.sp, 0.3, 1.2) * (accent > 1 ? 1.2 : 1) * (0.7 + 0.3 * pf.age), life: 1.25, side, link: false });
    }
    if (R.log.length > 80) R.log.shift();
    R.log.push({ id: c.id, side, kind, t, delay: +(delay * 1000).toFixed(1), slot, snapped, v: +vel.toFixed(2) });

    if (!audioOK()) return;
    const f = (kind === 'bass' || kind === 'pluck' || kind === 'blip') ? noteFor(c, side, pf) * (kind === 'blip' ? 2 : 1) : 0;
    const opt = { vel, pm: pf.pm, dec: pf.dec, body: pf.body, bright: pf.bright, pan: pan * 0.9, wet: 0.08 + pf.far * 0.5, f, open: kind === 'hat' && c.n % 8 === 0 };
    play(kind, tEvt, opt);
  }

  /* ------------------------------------------------- collective analysis (4 Hz) */
  function everyone() {
    const out = [];
    const E = window.NF_ECO, hero = typeof cr !== 'undefined' ? cr : null;
    if (hero) out.push({ id: 'hero', hero: true, x: hero.x, z: hero.z, a: hero.a || 0, v: hero.v || 0, walk: typeof CFG !== 'undefined' ? CFG.walk : 80, spec: E && E.state ? E.state.specimen : null });
    const P = window.NF_POP;
    if (P && P.agents) for (const a of P.agents) out.push({ id: a.id, x: a.x, z: a.z, a: a.a || 0, v: a.v || 0, walk: a.walk || 80, spec: a.spec });
    return out;
  }

  function analyse(t) {
    const all = everyone();
    const mv = all.filter(p => Math.abs(p.v) > 12);
    const n = mv.length;
    R.total = all.length; R.walkers = n;
    let coh = 0, sync = 0, spd = 0;
    if (n >= 2) {
      let cx = 0, cz = 0, hx = 0, hz2 = 0;
      for (const p of mv) { cx += p.x; cz += p.z; hx += Math.cos(p.a); hz2 += Math.sin(p.a); spd += Math.abs(p.v) / p.walk; }
      cx /= n; cz /= n; spd /= n;
      let md = 0; for (const p of mv) md += Math.hypot(p.x - cx, p.z - cz); md /= n;
      coh = clamp(1 - md / 360, 0, 1);
      sync = Math.hypot(hx, hz2) / n;
    } else if (n === 1) spd = Math.abs(mv[0].v) / mv[0].walk;
    R.coh = coh; R.sync = sync;

    /* tempo follows how fast the colony is walking and how many are walking */
    const bt = clamp(86 + 20 * clamp(spd, 0, 1.1) + 3 * Math.max(0, n - 1), 82, 128);
    R.bpm += (bt - R.bpm) * 0.22;
    if (Math.abs(R.bpm - R.bpmApplied) >= 0.6) reanchor(Math.round(R.bpm * 2) / 2);

    const idle = t - R.lastFoot > 1.6;
    const tg = R.target;
    tg.pad = idle ? 0 : clamp(0.3 + 0.18 * all.length, 0, 1);
    tg.hat = idle || n < 2 ? 0 : clamp(0.35 + 0.18 * (n - 2) + 0.3 * coh, 0, 1);
    tg.bass = idle || !(n >= 3 || (n >= 2 && coh > 0.5)) ? 0 : 0.5 + 0.5 * coh;
    tg.uni = idle || !(n >= 2 && sync > 0.72 && coh > 0.3) ? 0 : sync;
    tg.arp = idle || !(n >= 4 || (n >= 3 && coh > 0.6)) ? 0 : coh;
    for (const k of Object.keys(R.layers)) R.layers[k] += (tg[k] - R.layers[k]) * (tg[k] > R.layers[k] ? 0.3 : 0.14);

    const E = window.NF_ECO, w = E && E.state ? E.state.winter : 0;
    R.winter = w;

    /* short signal when two individuals meet (rate limited per pair) */
    if (audioOK() && all.length >= 2 && t - R.lastLink > 0.7) {
      for (let i = 0; i < all.length && t - R.lastLink > 0.7; i++) for (let j = i + 1; j < all.length; j++) {
        const A = all[i], B = all[j], d = Math.hypot(A.x - B.x, A.z - B.z);
        if (d > 120) continue;
        const key = A.id + '|' + B.id;
        if (t - (R.linkPairs.get(key) || -99) < 4.5) continue;
        R.linkPairs.set(key, t); R.lastLink = t;
        const ch = R.chord, tones = [hz(ch.tones[0], 4), hz(ch.tones[2], 4), hz(ch.tones[1], 5)];
        const mx = (A.x + B.x) / 2, mz = (A.z + B.z) / 2;
        play('chirp', t + 0.02, { vel: 0.5, tones, pan: AU.pan ? AU.pan(mx, mz) : 0, wet: 0.3 });
        if (S.visual) pending.push({ t: t + 0.02, x: mx, z: mz, rot: 0, col: [255, 255, 255], s: 0.8, life: 1.0, side: 0, link: true });
        break;
      }
    }
    if (R.linkPairs.size > 40) R.linkPairs.clear();

    /* forget lanes of individuals that left */
    for (const [k, c] of creatures) if (t - c.seen > 6) creatures.delete(k);
  }

  /* --------------------------------------------- lookahead scheduler (layers) */
  const AHEAD = 0.14;
  function tick() {
    if (document.hidden) return;
    const t = pnow();
    const bp = beatPos(t);
    if (R.nextSlot < Math.floor(bp * 4) - 2) R.nextSlot = Math.ceil(bp * 4);   /* e.g. after a throttled tab */
    const on = audioOK();
    while (slotTime(R.nextSlot) < t + AHEAD) {
      const k = R.nextSlot++;
      if (on) try { slot(k, slotTime(k)); } catch (_) { /* never break the sim */ }
    }
  }

  function slot(k, tp) {
    const s = k % 16, bar = Math.floor(k / 16), L = R.layers, B = S.backing;
    const prog = R.winter > 0.5 ? PROG_WINTER : PROG_SUMMER;
    const ci = Math.floor(bar / 2) % 4;
    R.chord = prog[ci]; R.chordIdx = ci;
    const base = { pm: 1, dec: 1, body: 1, bright: 1, wet: 0.12, pan: 0 };

    if (k % 32 === 0 && L.pad * B > 0.04) {
      G.pad.gain.setTargetAtTime(0.9 * L.pad * B, G.ctx.currentTime, 0.6);
      play('padChord', tp, { chord: R.chord, dur: 60 / R.bpmApplied * 8 });
    } else if (L.pad * B <= 0.04) G.pad.gain.setTargetAtTime(0, G.ctx.currentTime, 0.8);
    else G.pad.gain.setTargetAtTime(0.9 * L.pad * B, G.ctx.currentTime, 0.8);

    const hv = L.hat * B;
    if (hv > 0.05) {
      if (s % 2 === 0) play('hat', tp, { ...base, vel: 0.2 * hv * (s % 4 === 0 ? 1 : 0.7), open: false, pan: 0.25 });
      if (s % 8 === 6) play('hat', tp, { ...base, vel: 0.22 * hv, open: true, pan: -0.2 });
      if (hv > 0.65 && s % 2 === 1) play('hat', tp, { ...base, vel: 0.07 * hv, open: false, pan: 0.35 });
    }
    const bv = L.bass * B;
    if (bv > 0.05 && (s === 0 || s === 6 || s === 10)) {
      play('bass', tp, { ...base, f: hz(s === 10 ? R.chord.root + 7 : R.chord.root, s === 6 ? 1 : 0), vel: 0.42 * bv, dec: 1, body: 1 });
    }
    const uv = L.uni * B;
    if (uv > 0.05) {
      if (s % 4 === 0) play('kick', tp, { ...base, vel: 0.5 * uv, pm: 0.95, body: 0.8 });
      if (s === 4 || s === 12) play('snare', tp, { ...base, vel: 0.28 * uv, pm: 1 });
    }
    const av = L.arp * B;
    if (av > 0.05 && s % 2 === 1) {
      const i = (k >> 1) % 6;
      play('blip', tp, { ...base, f: hz(R.chord.tones[i % 3], 3 + (i >= 3 ? 1 : 0)), vel: 0.2 * av, pan: s % 4 === 1 ? -0.3 : 0.3, wet: 0.3 });
    }
  }

  /* ------------------------------------------------------------ ripples (GL) */
  let geoLine = null, geoFill = null, gidN = 0;
  const TERR = () => (window.NF_TERRAIN && window.NF_TERRAIN.enabled && window.NF_TERRAIN.isBuilt && window.NF_TERRAIN.isBuilt());
  const GH = (x, z) => (TERR() ? window.NF_TERRAIN.h(x, z) : 0);
  const SEG = 14;
  function newGeo() { const g = new p5.Geometry(); g.gid = 'nf_rhythm_' + (gidN++); return g; }
  const vpool = [];
  function vec(x, y, z) {
    const v = vpool.pop();
    if (v) { v.x = x; v.y = y; v.z = z; return v; }
    return createVector(x, y, z);
  }
  function release(g) { if (!g) return; for (const v of g.vertices) vpool.push(v);
    for (const v of g.vertexNormals) vpool.push(v); try { freeGeometry(g); } catch (_) { /* ignore */ } }

  function draw(dt) {
    void dt;
    const t = pnow();
    for (let i = pending.length - 1; i >= 0; i--) {
      if (pending[i].t <= t) { ripples.push(pending[i]); pending.splice(i, 1); R.stats.ripples++; }
    }
    if (ripples.length > MAX_RIPPLES) ripples.splice(0, ripples.length - MAX_RIPPLES);
    ripples = ripples.filter(r => t - r.t < r.life);
    release(geoLine); release(geoFill); geoLine = geoFill = null;
    if (!ripples.length || !S.visual) return;
    const reduce = typeof reduceMotion !== 'undefined' && reduceMotion;

    const lg = newGeo(), fg = newGeo();
    const lc = [], le = [], fc = [];
    const ring = (r, rad, a, yoff, bright) => {
      const base = lg.vertices.length, c = [lerp(r.col[0], 255, bright), lerp(r.col[1], 255, bright), lerp(r.col[2], 255, bright)];
      for (let s = 0; s < SEG; s++) {
        const th = s / SEG * Math.PI * 2, x = r.x + Math.cos(th) * rad, z = r.z + Math.sin(th) * rad;
        lg.vertices.push(vec(x, -GH(x, z) - yoff, z));
        lc.push(c[0] / 255, c[1] / 255, c[2] / 255, a);
        le.push([base + s, base + (s + 1) % SEG]);
      }
    };
    for (const r of ripples) {
      const age = t - r.t, k = clamp(age / r.life, 0, 1), s = r.s;
      const ease = 1 - Math.pow(1 - k, 2.2);
      const rad = 15 + (30 + 70 * s) * ease;
      const a1 = 0.95 * Math.pow(1 - k, 1.6);
      if (a1 > 0.015) ring(r, rad, a1, 2.6 + rad * 0.03, 0.45 * (1 - k));
      const k2 = clamp((age - 0.14) / r.life, 0, 1);
      if (k2 > 0 && k2 < 1) {
        const rad2 = 10 + (22 + 52 * s) * (1 - Math.pow(1 - k2, 2));
        ring(r, rad2, 0.7 * Math.pow(1 - k2, 1.6), 2.6 + rad2 * 0.03, 0.2);
      }
      /* ground glow: a bright flash that settles into a soft pad under the foot */
      const flash = reduce ? 0 : Math.exp(-age * 7), glow = 0.16 * Math.pow(1 - k, 2);
      const a = Math.min(0.95, 0.75 * flash + glow * 1.5);
      if (a > 0.01) {
        const half = (r.link ? 18 : 11 + 9 * s) * (1 + 0.8 * Math.min(1, age * 3)), cs = Math.cos(r.rot), sn = Math.sin(r.rot);
        const y = -GH(r.x, r.z) - 2.0, b = fg.vertices.length, c = r.col;
        const mix = flash > 0.2 ? 0.55 * flash : 0;
        const cr2 = lerp(c[0], 255, mix) / 255, cg = lerp(c[1], 255, mix) / 255, cb = lerp(c[2], 255, mix) / 255;
        for (const [sx, sz] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
          fg.vertices.push(vec(r.x + (cs * sx - sn * sz) * half, y, r.z + (sn * sx + cs * sz) * half));
          fg.vertexNormals.push(vec(0, -1, 0));
          fc.push(cr2, cg, cb, a);
        }
        fg.faces.push([b, b + 1, b + 2], [b, b + 2, b + 3]);
      }
    }
    if (le.length) { lg.edges = le; lg.vertexStrokeColors = lc; }
    if (fg.faces.length) fg.vertexColors = fc;

    push();
    const gl = drawingContext;
    gl.depthMask(false);
    if (fg.faces.length) { noStroke(); fill(255); blendMode(ADD); model(fg); blendMode(BLEND); }
    if (le.length) { noFill(); stroke(255); strokeWeight(2.6); blendMode(ADD); model(lg); blendMode(BLEND); }
    gl.depthMask(true);
    pop();
    geoLine = le.length ? lg : null; geoFill = fg.faces.length ? fg : null;
    if (!geoLine) release(lg);
    if (!geoFill) release(fg);
  }

  /* --------------------------------------------------------------- UI + HUD */
  const UI = {};
  const $ = id => document.getElementById(id);
  function status() {
    let txt = 'AUDIO OFF // 先按 INITIALIZE AUDIO（畫面波紋仍會顯示）';
    let mode = 'off';
    if (!S.enabled) { txt = 'OFF // 腳步音樂已關閉'; mode = 'off'; }
    else if (S.paused) { txt = 'PAUSED // 已暫停'; mode = 'muted'; }
    else if (S.muted) { txt = 'MUTED // 節奏已靜音'; mode = 'muted'; }
    else if (AU && AU.ready) { txt = `ON // ${Math.round(R.bpmApplied)} BPM · ${R.walkers} 隻行走`; mode = 'on'; }
    if (UI.status) { UI.status.textContent = txt; UI.status.dataset.mode = mode; }
  }
  function syncUi() {
    const set = (el, on) => { if (el) { el.classList.toggle('is-on', !!on); el.setAttribute('aria-pressed', String(!!on)); } };
    set(UI.mode, S.hud); set(UI.sound, S.enabled); set(UI.vis, S.visual); set(UI.mute, S.muted);
    if (UI.play) { UI.play.textContent = S.paused ? '▶ PLAY' : '❚❚ PAUSE'; UI.play.classList.toggle('is-on', S.paused); }
    if (UI.vol) UI.vol.value = Math.round(S.vol * 100);
    if (UI.quant) UI.quant.value = Math.round(S.quant * 100);
    if (UI.back) UI.back.value = Math.round(S.backing * 100);
    if (UI.volVal) UI.volVal.textContent = Math.round(S.vol * 100) + '%';
    if (UI.quantVal) UI.quantVal.textContent = Math.round(S.quant * 100) + '%';
    if (UI.backVal) UI.backVal.textContent = Math.round(S.backing * 100) + '%';
    if (UI.hud) UI.hud.hidden = !S.hud;
    status();
  }
  function setHud(on) { S.hud = !!on; saveSettings(); syncUi(); if (window.NF_AUDIO) window.NF_AUDIO.event('ui'); }

  function initUi() {
    UI.status = $('rhythmStatus'); UI.mode = $('rhyMode'); UI.sound = $('rhySound'); UI.vis = $('rhyVisual');
    UI.play = $('rhyPlay'); UI.mute = $('rhyMute'); UI.vol = $('rhyVol'); UI.quant = $('rhyQuant'); UI.back = $('rhyBack');
    UI.volVal = $('rhyVolVal'); UI.quantVal = $('rhyQuantVal'); UI.backVal = $('rhyBackVal');
    UI.hud = $('rhythmHud'); UI.canvas = $('rhythmCanvas'); UI.readout = $('rhyReadout');
    const ev = n => { if (window.NF_AUDIO) window.NF_AUDIO.event(n); };
    UI.mode?.addEventListener('click', () => setHud(!S.hud));
    UI.sound?.addEventListener('click', () => { S.enabled = !S.enabled; applyOut(); saveSettings(); syncUi(); ev('tick'); });
    UI.vis?.addEventListener('click', () => { S.visual = !S.visual; if (!S.visual) { pending.length = 0; ripples = []; } saveSettings(); syncUi(); ev('tick'); });
    UI.play?.addEventListener('click', () => { S.paused = !S.paused; applyOut(S.paused ? 0.05 : 0.2); syncUi(); ev('tick'); });
    UI.mute?.addEventListener('click', () => { S.muted = !S.muted; applyOut(); saveSettings(); syncUi(); });
    UI.vol?.addEventListener('input', () => { S.vol = clamp(Number(UI.vol.value) / 100, 0, 1); applyOut(0.05); saveSettings(); syncUi(); });
    UI.quant?.addEventListener('input', () => { S.quant = clamp(Number(UI.quant.value) / 100, 0, 1); saveSettings(); syncUi(); });
    UI.back?.addEventListener('input', () => { S.backing = clamp(Number(UI.back.value) / 100, 0, 1); saveSettings(); syncUi(); });
    window.addEventListener('keydown', e => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const tg = e.target && e.target.tagName;
      if (tg === 'INPUT' || tg === 'TEXTAREA' || (e.target && e.target.isContentEditable)) return;
      if (e.key === 'r' || e.key === 'R') setHud(!S.hud);
    });
    syncUi();
  }

  function hudDraw(t) {
    const cv = UI.canvas; if (!cv || !S.hud) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1), w = cv.clientWidth, h = cv.clientHeight;
    if (!w || !h) return;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
    const g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h);
    const mono = "8px 'DM Mono',monospace";
    g.font = mono; g.textBaseline = 'middle';
    const bp = beatPos(t), cur = ((Math.floor(bp * 4) % 16) + 16) % 16, frac = (bp * 4) % 1;
    const lx = 10, lab = 74, x0 = lx + lab, cw = (w - x0 - 10) / 16;
    g.fillStyle = '#33f5f4'; g.fillText('RHYTHM', lx, 10);
    g.fillStyle = '#e7f7f7'; g.fillText(`${Math.round(R.bpmApplied)} BPM`, lx + 46, 10);
    g.fillStyle = '#ffb800'; g.fillText(`${R.chord.name}`, lx + 100, 10);
    g.fillStyle = '#6f949a'; g.fillText(`${R.walkers}/${R.total} WALK · COH ${Math.round(R.coh * 100)} · SYNC ${Math.round(R.sync * 100)}`, lx + 130, 10);
    /* beat indicator: 16 steps, bar position, downbeat marked */
    for (let s = 0; s < 16; s++) {
      const x = x0 + s * cw, on = s === cur;
      g.fillStyle = on ? `rgba(255,255,255,${0.95 - frac * 0.55})` : s % 4 === 0 ? 'rgba(25,242,255,.32)' : 'rgba(25,242,255,.13)';
      g.fillRect(x + 1, 20, cw - 2, 6);
    }
    g.fillStyle = '#6f949a'; g.fillText('BEAT', lx, 23);
    /* lanes: one per individual, hits fade out */
    const list = [...creatures.values()].sort((a, b) => (b.hero ? 1 : 0) - (a.hero ? 1 : 0)).slice(0, 5);
    list.forEach((c, i) => {
      const y = 33 + i * 14, col = TYPE[c.type].col;
      g.fillStyle = `rgb(${col[0]},${col[1]},${col[2]})`;
      g.fillText((c.hero ? '★ ' : '') + c.id.replace(/^NF-/, '').slice(0, 6), lx, y + 5);
      g.fillStyle = '#6f949a'; g.fillText(c.voice.slice(0, 5), lx + 44, y + 5);
      for (let s = 0; s < 16; s++) {
        const age = t - c.slotT[s], a = age < 0 ? 0 : Math.exp(-age / 1.1) * clamp(c.slotV[s] * 1.3, 0.25, 1);
        g.fillStyle = `rgba(${col[0]},${col[1]},${col[2]},${(0.08 + 0.9 * a).toFixed(3)})`;
        g.fillRect(x0 + s * cw + 1, y, cw - 2, 10);
      }
    });
    /* layers */
    const ly = 33 + 5 * 14 + 2, names = ['pad', 'hat', 'bass', 'uni', 'arp'], lw = (w - lx - 10) / 5;
    names.forEach((n, i) => {
      const v = R.layers[n] * S.backing, x = lx + i * lw;
      g.fillStyle = '#6f949a'; g.fillText(n.toUpperCase(), x, ly + 5);
      g.fillStyle = 'rgba(25,242,255,.14)'; g.fillRect(x + 28, ly + 2, lw - 36, 5);
      g.fillStyle = v > 0.05 ? '#ff2e93' : '#33505a'; g.fillRect(x + 28, ly + 2, (lw - 36) * clamp(v, 0, 1), 5);
    });
    if (UI.readout) UI.readout.textContent = `BPM ${Math.round(R.bpmApplied)} · VOICES ${R.active} · SNAP ${R.stats.snapped}/${R.stats.foots}`;
  }

  /* ------------------------------------------------------------- per-frame */
  let hudT = 0, statT = 0;
  function update() {
    const t = pnow();
    if (t - R.lastAnalysis > 0.25) { R.lastAnalysis = t; try { analyse(t); } catch (_) { /* ignore */ } }
    if (S.hud && t - hudT > 0.066) { hudT = t; hudDraw(t); }
    if (t - statT > 0.5) { statT = t; status(); if (UI.readout && !S.hud) UI.readout.textContent = `BPM ${Math.round(R.bpmApplied)} · VOICES ${R.active} · SNAP ${R.stats.snapped}/${R.stats.foots}`; }
  }

  function init() {
    initUi();
    timer = setInterval(tick, 25);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) { R.nextSlot = Math.ceil(beatPos(pnow()) * 4); pending.length = 0; }
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();

  window.NF_RHYTHM = {
    foot, draw, update,
    active: () => !!(S.enabled && !S.paused && !S.muted && AU && AU.ready),
    settings: S,
    state: () => ({ bpm: R.bpmApplied, walkers: R.walkers, total: R.total, coh: R.coh, sync: R.sync, layers: { ...R.layers }, chord: R.chord.name, voices: R.active, stats: { ...R.stats }, ripples: ripples.length, pending: pending.length, lanes: creatures.size }),
    _debug: { R, log: () => R.log, creatures, V, play, profile, beatPos, stop() { clearInterval(timer); } }
  };
})();
