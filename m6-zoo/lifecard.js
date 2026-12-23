/* ============================================================
 * lifecard.js — 「牠的一生」生命卡
 *
 * A museum-label style card for one individual (or the trace it left behind).
 * It only READS state (NF_POP / NF_ECO / the sketch's camera) and draws DOM + one SVG line;
 * it never changes the simulation. The card is shown when an individual is picked, followed
 * (including by the camera swipe), released, or when the followed one dies (then it turns into its trace).
 *
 * Design notes (see visual-policy.md "Life card"):
 *  - hierarchy by size and spacing, not by colour: ID 20 px / sub line 13 px / numbers 22 px / captions 10 px
 *  - one accent colour per card (the individual's clan colour; a trace takes the colour of how it ended)
 *  - the life line is the only graphic: filled = lived, notches = winters, hollow notches = winters still ahead
 *  - a hairline leader ties the label to the animal (the label must visibly belong to its object)
 *  - no glow on text, no blur, 8 px spacing scale, hairline border lighter than the card and the background
 * ============================================================ */
(function () {
  'use strict';
  const CLAN = [[255, 46, 147], [255, 184, 0], [70, 255, 168], [84, 196, 255]];
  const GRAVE = { age: [143, 180, 192], starve: [255, 184, 0], exposure: [255, 184, 0], cull: [255, 46, 147] };
  const WHY = { age: '壽終', starve: '能量耗盡', exposure: '棲地長期不適', cull: '人為移除' };
  const HOLD_S = 14;                    /* the hero / a trace stays this long; a followed individual stays until released */
  const W = 232;                        /* card width (px) */
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const rgb = c => c.join(',');

  const D = { gx: 0, gy: 0, card: null, svg: null, line: null, dot: null, key: '', x: 0, y: 0, shown: false, last: 0, raf: 0, stage: null };

  function build() {
    D.stage = document.getElementById('stage');
    if (!D.stage || D.card) return !!D.card;
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'life-leader'); svg.setAttribute('aria-hidden', 'true');
    svg.innerHTML = '<line x1="0" y1="0" x2="0" y2="0"></line><circle r="3"></circle>';
    D.stage.appendChild(svg);
    D.svg = svg; D.line = svg.firstChild; D.dot = svg.lastChild;
    const c = document.createElement('aside');
    c.id = 'lifeCard'; c.className = 'life-card'; c.hidden = true; c.setAttribute('aria-live', 'polite');
    D.stage.appendChild(c);
    D.card = c;
    return true;
  }

  /* ---------------------------------------------------------------- what is on the card */
  function subject() {
    const P = window.NF_POP; if (!P || !P.state || !P.state.cardOn) return null;
    const st = P.state;
    if (st.cardGrave) return { kind: 'grave', g: st.cardGrave };
    const so = P.selectedObject();
    return so === 'hero' ? { kind: 'hero' } : { kind: 'agent', a: so };
  }

  /* seconds (in life time) until the year turns to winter; null while the winter is locked by the control panel */
  function toWinter() {
    const S = window.NF_ECO && window.NF_ECO.state, E = window.NF_ECO;
    if (!S || !E || S.winterLock != null) return null;
    const pos = S.seasonPhase * E.SEASON_SECONDS + S.seasonT, year = 2 * E.SEASON_SECONDS;
    let d = E.SEASON_SECONDS - pos; if (d <= 0.5) d += year;
    return { d, year };
  }

  function fmtClock(sec) {
    const s = Math.max(0, Math.floor(sec)), m = Math.floor(s / 60), r = s % 60;
    return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  }

  /* the life line: an SVG strip, 200 x 28 */
  function lineSvg(o) {
    const w = 200, y = 16, acc = `rgb(${rgb(o.col)})`, snow = '#d6ecff';
    let s = `<svg class="lc-line" viewBox="0 0 ${w} 28" preserveAspectRatio="xMinYMid meet" role="img" aria-label="${o.label}">`;
    s += `<line x1="0" y1="${y}" x2="${w}" y2="${y}" stroke="rgba(214,236,255,.22)" stroke-width="1"${o.open ? ' stroke-dasharray="2 4"' : ''}/>`;
    s += `<line x1="0" y1="${y}" x2="${(o.now * w).toFixed(1)}" y2="${y}" stroke="${acc}" stroke-width="3" stroke-linecap="butt"/>`;
    for (const x of o.past) s += `<line x1="${(x * w).toFixed(1)}" y1="7" x2="${(x * w).toFixed(1)}" y2="25" stroke="${snow}" stroke-width="1.2" opacity=".9"/>`;
    for (const x of o.future) s += `<line x1="${(x * w).toFixed(1)}" y1="10" x2="${(x * w).toFixed(1)}" y2="22" stroke="${snow}" stroke-width="1" stroke-dasharray="2 2" opacity=".5"/>`;
    if (o.end === 'death') s += `<path d="M${w - 4} ${y - 4}l4 4-4 4" fill="none" stroke="${acc}" stroke-width="1.2"/>`;
    else if (o.end === 'cap') s += `<line x1="${w - .5}" y1="9" x2="${w - .5}" y2="23" stroke="rgba(214,236,255,.5)" stroke-width="1"/>`;
    if (o.mark) s += `<path d="M${(o.now * w).toFixed(1)} 3.5l3 4h-6z" fill="${acc}"/>`;
    return s + '</svg>';
  }

  function model(sub) {
    const P = window.NF_POP.state, S = window.NF_ECO.state, tw = toWinter();
    if (sub.kind === 'agent') {
      const a = sub.a, life = a.life, now = clamp(a.age / life, 0, 1);
      const past = a.hist.filter(e => e.k === 'winter').map(e => clamp((a.age - (P.t - e.t)) / life, 0, 1));
      const future = [];
      if (tw) for (let t = a.age + tw.d; t < life && future.length < 8; t += tw.year) future.push(t / life);
      const col = CLAN[a.clan % CLAN.length];
      return {
        key: 'a' + a.id, col, id: a.id, gen: a.spec.generation,
        from: a.origin === 'born' ? `${a.spec.parent || '未記錄'} 的後代` : a.origin === 'migrant' ? '由荒原邊緣遷入' : a.origin === 'release' ? '人為放生' : '創始個體',
        line: { now, past, future, end: 'cap', mark: true, col, label: '生命線' },
        when: `已走過 ${Math.round(now * 100)}%` + (tw ? ` · 下個冬季 ${Math.round(tw.d)} 秒` : ' · 冬季鎖定'),
        n: [a.seasons, a.winters, a.kids], accent: col, dim: false
      };
    }
    if (sub.kind === 'hero') {
      const hl = P.heroLife, span = Math.max(P.t + (tw ? tw.d + tw.year : 0), 240);
      const past = hl.wt.map(t => clamp(t / span, 0, 1));
      const future = []; if (tw) for (let t = P.t + tw.d; t < span && future.length < 8; t += tw.year) future.push(t / span);
      const col = CLAN[0];
      return {
        key: 'h', col, id: S.specimen.id, gen: S.specimen.generation,
        from: '遺留監測站的觀測標本',
        line: { now: clamp(P.t / span, 0, 1), past, future, end: 'open', open: true, mark: true, col, label: '觀測紀錄線' },
        when: `觀測 ${fmtClock(P.t)}` + (tw ? ` · 下個冬季 ${Math.round(tw.d)} 秒` : ' · 冬季鎖定'),
        n: [hl.seasons, hl.winters, hl.kids], accent: col, dim: false
      };
    }
    const g = sub.g, col = GRAVE[g.kind] || GRAVE.age, now = clamp(g.age / (g.life || 1), 0, 1);
    return {
      key: 'g' + g.id + g.died, col, id: g.id, gen: g.gen,
      from: `${WHY[g.kind] || '離世'} · 活了 ${g.seasons} 個季節`,
      line: { now, past: g.wt || [], future: [], end: now >= 0.985 ? 'death' : 'cap', mark: false, col, label: '生命線' },
      when: g.kind === 'age' ? '走完了全部壽命' : `只走完了 ${Math.round(now * 100)}% 的壽命`,
      n: [g.seasons, g.winters, g.kids], accent: col, dim: true, trace: true
    };
  }

  function render(m) {
    const c = D.card;
    c.style.setProperty('--lc', rgb(m.accent));
    c.classList.toggle('is-trace', !!m.trace);
    c.innerHTML =
      `<div class="lc-head"><b class="lc-id">${m.id}</b><span class="lc-gen">GEN ${String(m.gen).padStart(2, '0')}</span></div>`
      + `<p class="lc-from">${m.from}</p>`
      + lineSvg(m.line)
      + `<p class="lc-when">${m.when}</p>`
      + `<dl class="lc-stats"><div><dd data-n="0">${m.n[0]}</dd><dt>季節 SEASONS</dt></div><div><dd data-n="1">${m.n[1]}</dd><dt>冬季 WINTERS</dt></div><div><dd data-n="2">${m.n[2]}</dd><dt>後代 OFFSPRING</dt></div></dl>`
      + `<p class="lc-credit">${m.trace ? '遺留痕跡 · TRACE' : 'THERMOPEDA QUADRATA'}</p>`;
  }

  /* ---------------------------------------------------------------- placement: beside the animal, inside the stage's free centre */
  function project(x, y, z) {
    if (typeof cam === 'undefined' || !cam.eye || !cam.fwd || typeof width === 'undefined') return null;
    const f = cam.fwd, ex = cam.eye;
    let rx = f.y * 0 - f.z * 1, ry = f.z * 0 - f.x * 0, rz = f.x * 1 - f.y * 0;           /* right = fwd x up(0,1,0) */
    const rl = Math.hypot(rx, ry, rz) || 1; rx /= rl; ry /= rl; rz /= rl;
    const dx = ry * f.z - rz * f.y, dy = rz * f.x - rx * f.z, dz = rx * f.y - ry * f.x;     /* down = right x fwd */
    const vx = x - ex.x, vy = y - ex.y, vz = z - ex.z, zc = vx * f.x + vy * f.y + vz * f.z;
    if (zc < 10) return null;
    const tn = Math.tan(cam.fov / 2);
    return { x: ((vx * rx + vy * ry + vz * rz) / (zc * tn * (width / height)) * 0.5 + 0.5) * width, y: ((vx * dx + vy * dy + vz * dz) / (zc * tn) * 0.5 + 0.5) * height };
  }

  function anchorOf(sub) {
    const GH = typeof H === 'function' ? H : () => 0;
    if (sub.kind === 'agent') return { x: sub.a.x, z: sub.a.z, up: 46 };
    if (sub.kind === 'hero') return { x: cr.x, z: cr.z, up: 46 };
    return { x: sub.g.x, z: sub.g.z, up: 8, gh: GH };
  }

  /* what the card must keep clear of (stage coordinates): the corner readouts, the title block, the camera panel, the gesture menu, the deck */
  function obstacles(sr) {
    const out = [];
    for (const sel of ['.readout-left', '.readout-right', '.readout-thermal', '.readout-energy', '.stage-heading', '.cam-wrap', '.cam-menu', '.lens-bar', '.rhythm-hud', '.habitat-key', '.tour-cap', '.cam-toast', '#telemetryDeck']) {
      const e = document.querySelector(sel); if (!e || e.hidden) continue;
      const r = e.getBoundingClientRect(); if (r.width < 4 || r.height < 4) continue;
      if (sel === '#telemetryDeck' && !(r.left < sr.right - 8 && r.right > sr.left + 8)) continue;
      out.push({ l: r.left - sr.left - 12, r: r.right - sr.left + 12, t: r.top - sr.top - 10, b: r.bottom - sr.top + 10 });
    }
    return out;
  }
  /* pick the free spot nearest to the animal: scan the stage on a coarse grid, reject spots that touch an obstacle or hide the animal,
   * and prefer staying where the card already is so it does not jump between spots */
  function findSpot(px, py, rad, h, obs, box) {
    let best = null, bs = 1e12;
    for (let x = box.left; x <= box.right - W; x += 20) {
      for (let y = box.top; y <= box.bottom - h; y += 14) {
        let bad = false;
        for (const o of obs) if (x + W > o.l && x < o.r && y + h > o.t && y < o.b) { bad = true; break; }
        if (bad) continue;
        const cx = x + W / 2, cy = y + h / 2;
        let sc = Math.hypot(cx - px, (cy - py) * 1.4) - (cx > px ? 40 : 0);
        if (px > x - rad && px < x + W + rad && py > y - rad * 0.9 && py < y + h + rad * 0.9) sc += 1500;
        if (D.shown) sc += 0.3 * Math.hypot(x - D.gx, y - D.gy);
        if (sc < bs) { bs = sc; best = { x, y }; }
      }
    }
    return best;
  }

  function place(sub, dtS) {
    const sr = D.stage.getBoundingClientRect(), cv = D.stage.querySelector('canvas'), cr0 = cv ? cv.getBoundingClientRect() : sr;
    const an = anchorOf(sub), gy = typeof H === 'function' ? H(an.x, an.z) : 0, p = project(an.x, -gy - an.up, an.z);
    const narrow = sr.width < 700;
    D.card.classList.toggle('is-docked', narrow);
    if (!p || narrow) { D.svg.style.display = 'none'; if (narrow) { D.card.style.transform = ''; } return; }
    const k = (cr0.width / (typeof width === 'undefined' ? cr0.width : width)) || 1;
    const px = (cr0.left - sr.left) + p.x * k, py = (cr0.top - sr.top) + p.y * k;
    const box = { left: 12, right: sr.width - 12, top: 56, bottom: (() => { const f = document.querySelector('.stage-footer'); return f ? f.getBoundingClientRect().top - sr.top - 6 : sr.height - 20; })() }, obs = obstacles(sr), ch = D.card.offsetHeight || 190;
    const deck = document.getElementById('telemetryDeck');
    if (deck) { const dr = deck.getBoundingClientRect(); if (dr.left < sr.right - 8 && dr.right > sr.left + 8) box.right = Math.min(box.right, dr.left - sr.left - 12); }
    const pe = project(an.x + 90, -gy - an.up, an.z), rad = clamp(pe ? Math.abs(pe.x - p.x) * k : 80, 56, 150);
    const spot = findSpot(px, py, rad, ch, obs, box) || { x: clamp(px + 64, box.left, box.right - W), y: clamp(py - ch / 2, box.top, box.bottom - ch) };
    D.gx = spot.x; D.gy = spot.y;
    const tx = spot.x, ty = spot.y;
    const f = 1 - Math.exp(-dtS * 9);
    if (!D.shown) { D.x = tx; D.y = ty; } else { D.x += (tx - D.x) * f; D.y += (ty - D.y) * f; }
    D.card.style.transform = `translate(${D.x.toFixed(1)}px,${D.y.toFixed(1)}px)`;
    /* leader: from the nearest card edge (at the header line) to the animal */
    const ex = px > D.x + W / 2 ? D.x + W : D.x, ey = D.y + 22;
    D.svg.style.display = '';
    D.line.setAttribute('x1', ex.toFixed(1)); D.line.setAttribute('y1', ey.toFixed(1));
    D.line.setAttribute('x2', px.toFixed(1)); D.line.setAttribute('y2', py.toFixed(1));
    D.dot.setAttribute('cx', px.toFixed(1)); D.dot.setAttribute('cy', py.toFixed(1));
    D.svg.style.setProperty('--lc', D.card.style.getPropertyValue('--lc'));
  }

  /* ---------------------------------------------------------------- loop (runs only while something is picked) */
  function tick(now) {
    D.raf = 0;
    if (!build()) { D.raf = requestAnimationFrame(tick); return; }
    const dtS = Math.min(0.1, (now - D.last) / 1000 || 0.016); D.last = now;
    const P = window.NF_POP, sub = P && P.state && P.state.ready ? subject() : null;
    if (sub && sub.kind !== 'agent' && !document.body.classList.contains('touring') && Date.now() - P.state.cardAt > HOLD_S * 1000) { P.state.cardOn = false; P.state.cardGrave = null; }
    const live = sub && P.state.cardOn ? sub : null;
    if (!live) { hide(); D.raf = requestAnimationFrame(tick); return; }
    const m = model(live), sig = m.key + '|' + m.when + '|' + m.n.join(',') + '|' + JSON.stringify(m.line.past) + '|' + m.line.future.length + '|' + m.line.now.toFixed(3);
    if (sig !== D.key) { D.key = sig; render(m); }
    if (!D.shown) { D.card.hidden = false; D.svg.classList.add('on'); requestAnimationFrame(() => D.card.classList.add('on')); }
    place(live, dtS);
    D.shown = true;
    D.raf = requestAnimationFrame(tick);
  }
  function hide() {
    if (!D.shown) return;
    D.shown = false; D.key = '';
    D.card.classList.remove('on'); D.svg.classList.remove('on');
    setTimeout(() => { if (!D.shown && D.card) D.card.hidden = true; }, 220);
  }

  function init() {
    if (document.readyState === 'loading') { document.addEventListener('DOMContentLoaded', init); return; }
    build();
    if (!D.raf) D.raf = requestAnimationFrame(tick);
  }
  window.NF_LIFECARD = { init, get shown() { return D.shown; }, _model: () => { const s = subject(); return s ? model(s) : null; }, _project: project };
  init();
})();
