/* NEON FAUNA / tour
 *
 * Idle guided tour and exhibit (kiosk) mode. Nothing here changes the simulation rules: the tour
 * only (1) moves the camera, (2) flips controls that already exist (lens, winter lock, rhythm HUD,
 * one release of a new individual) and (3) shows captions in the voice of the abandoned station.
 *
 *   - After IDLE seconds without any input the tour starts; ANY input hands control back at once
 *     and puts everything it touched back (lens, winter lock, rhythm HUD, the released individual).
 *   - Key T starts / stops the tour by hand; the "TOUR" button sits in the lens bar.
 *   - ?tour=1  exhibit mode: deck and lens bar hidden, a start screen (needed for the browser's
 *     autoplay rule, it also starts audio), shorter idle time, environment and population are reset
 *     after every tour.
 *   - ?idle=<s> and ?stop=<s> change the idle time and the seconds per stop (for tuning / testing).
 */
(() => {
  'use strict';

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const qs = (() => { try { return new URLSearchParams(window.location.search); } catch (_) { return new URLSearchParams(''); } })();
  const KIOSK = qs.get('tour') === '1';
  const num = (k, d) => { const v = parseFloat(qs.get(k)); return Number.isFinite(v) && v > 0 ? v : d; };
  const IDLE = num('idle', KIOSK ? 20 : 30);
  const STOP_S = num('stop', 14);
  const $ = id => document.getElementById(id);

  /* the five stops: camera (yaw / pitch / distance), what to show, what to say */
  const hero = () => ({ x: cr.x, z: cr.z });
  const ventAt = (dx = 0, dz = 0) => ({ x: vent.x + dx, z: vent.z + dz });
  const colony = () => {
    const P = window.NF_POP, pts = [{ x: cr.x, z: cr.z }];
    if (P && P.agents) for (const a of P.agents) pts.push({ x: a.x, z: a.z });
    let x = 0, z = 0; for (const p of pts) { x += p.x; z += p.z; }
    return { x: x / pts.length, z: z / pts.length };
  };
  const STOPS = [
    { title: '熱泉與菌毯帶', en: 'VENT // MICROBIAL MAT', yaw: 0.95, pitch: 0.52, dist: 720, focus: () => ventAt(40, 20),
      text: '回報：熱泉周圍依距離分成過熱核心、菌毯帶、過渡帶與冷外圈。無機化學源（H₂S、Fe²⁺）→ 共生微生物 → 宿主；這條能量鏈是推測機制，不是已證實的生物學。' },
    { title: '階地的落差', en: 'TERRACE // 4 STEPS', yaw: 0.2, pitch: 0.2, dist: 520, focus: () => ventAt(250, 0),
      text: '地形掃描：熱泉位於最高台地，向外有四階石灰華階地，落差 18／18／13／9 單位。個體的軀幹、腳落點與腳印都貼著這個高度走。' },
    { title: '熱像鏡片', en: 'THERMAL LENS', yaw: 0.55, pitch: 0.5, dist: 560, focus: hero, lens: 1,
      text: '切換熱像鏡片：腳下依局部溫度著色。越靠近熱泉越熱；個體會在自己的耐溫範圍內停留、群聚或遷移。' },
    { title: '冬季鎖定', en: 'WINTER LOCK 100%', yaw: 0.8, pitch: 0.62, dist: 900, focus: () => ventAt(120, 60), winter: 1,
      text: '冬季因子鎖定在 100%：局部溫度最多降低 9°C，積雪線由 900 縮到 430，菌毯吸收半徑縮小約 22%。族群的宜居帶變窄。' },
    { title: '新個體與腳步節奏', en: 'RELEASE // RHYTHM', yaw: 0.6, pitch: 0.46, dist: 740, focus: colony, release: true, rhythm: true,
      text: '新個體進入訊號範圍。每一次腳掌著地都是一個節拍，地面的波紋與聲音同時發生；多隻同行時才會疊出和聲。（聲音需先按 INITIALIZE AUDIO）' }
  ];

  const T = {
    active: false, idleT: 0, t: 0, stop: -1, stopT: 0, saved: null, cur: null, releasedAt: null, gate: false,
    started: 0, finished: 0, interrupted: 0
  };
  const el = {};

  /* ------------------------------------------------------------------ DOM */
  function build() {
    const stage = $('stage');
    if (!stage) return;
    const cap = document.createElement('div');
    cap.className = 'tour-cap'; cap.hidden = true; cap.setAttribute('aria-live', 'polite');
    cap.innerHTML = '<div class="tour-meta"><span id="tourMeta">LOG 0x7F4A // STOP 1/5</span><i id="tourDots"></i></div>' +
      '<b id="tourTitle"></b><p id="tourText"></p><div class="tour-bar"><i id="tourBar"></i></div><small>任意操作 → 回到自由模式 · 按 T 結束導覽</small>';
    stage.appendChild(cap);
    el.cap = cap; el.meta = $('tourMeta'); el.dots = $('tourDots'); el.title = $('tourTitle'); el.text = $('tourText'); el.bar = $('tourBar');
    el.dots.innerHTML = STOPS.map(() => '<u></u>').join('');

    const lens = document.querySelector('.lens-bar');
    if (lens && !KIOSK) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'lens-btn tour-btn'; b.id = 'tourBtn'; b.textContent = '▶ TOUR (T)';
      b.addEventListener('click', e => { e.stopPropagation(); start('button'); });
      lens.insertBefore(b, lens.firstChild);
      el.btn = b;
    }
    if (KIOSK) {
      document.body.classList.add('kiosk');
      const g = document.createElement('div');
      g.className = 'tour-gate'; g.id = 'tourGate';
      g.innerHTML = '<div class="tour-gate-box"><span class="eyebrow">YELLOWSTONE CALDERA / +50,000 YR</span><h2>THERMOPEDA QUADRATA</h2>' +
        '<p>遺留的自動監測站仍在回傳訊號。<br>點擊開始觀測（同時啟用聲音）。</p><button type="button" id="tourEnter" class="env-btn">ENTER STATION / 進入監測站</button></div>';
      stage.appendChild(g);
      T.gate = true;
      $('tourEnter').addEventListener('click', () => {
        g.remove(); T.gate = false;
        const a = document.querySelector('.js-audio-init');
        if (a && window.NF_AUDIO && window.NF_AUDIO.state && !window.NF_AUDIO.state().started) a.click();
        T.idleT = Math.max(0, IDLE - 3);            /* first tour begins a few seconds after entry */
      });
    }
  }

  function showStop(i) {
    const s = STOPS[i];
    el.meta.textContent = `LOG 0x7F4A // STOP ${i + 1}/${STOPS.length} // ${s.en}`;
    el.title.textContent = s.title; el.text.textContent = s.text;
    [...el.dots.children].forEach((d, k) => d.className = k < i ? 'done' : k === i ? 'now' : '');
    el.cap.classList.remove('in'); void el.cap.offsetWidth; el.cap.classList.add('in');
  }

  /* ------------------------------------------------------- start / stop */
  function aud(name) { try { if (window.NF_AUDIO) window.NF_AUDIO.event(name); } catch (_) { /* optional */ } }

  function start(why) {
    if (T.active || T.gate || typeof cam === 'undefined' || !cam || !window.p5) return false;
    const E = window.NF_ECO, R = window.NF_RHYTHM;
    T.saved = {
      lens: typeof lens !== 'undefined' ? lens : 0,
      lock: E && E.state ? E.state.winterLock : null,
      hud: !!(R && R.settings && R.settings.hud)
    };
    T.cur = { yaw: cam.yaw, pitch: cam.pitch, dist: cam.dist, x: cam.cx, z: cam.cz };
    T.active = true; T.t = 0; T.stop = -1; T.stopT = 0; T.releasedAt = null; T.started++;
    cr.dormant = false;                                  /* a sleeping specimen would give a still picture and no footsteps */
    document.body.classList.add('touring');
    el.cap.hidden = false;
    if (el.btn) el.btn.classList.add('is-active');
    if (typeof logTerminal === 'function') logTerminal('TOUR // 導覽開始（' + (why === 'idle' ? '待機' : '手動') + '）；任意操作即返回自由模式。', 'sys');
    nextStop(0);
    return true;
  }

  function nextStop(i) {
    leaveStop();
    T.stop = i; T.stopT = 0;
    const s = STOPS[i];
    if (!s) return;
    showStop(i);
    const E = window.NF_ECO, R = window.NF_RHYTHM;
    if (typeof setLens === 'function') setLens(s.lens != null ? s.lens : 0);
    if (E && E.setWinterLock) E.setWinterLock(s.winter != null ? s.winter : T.saved.lock);
    if (s.rhythm && R && R.settings && !R.settings.hud) { const b = $('rhyMode'); if (b) b.click(); }
    if (s.release && window.NF_POP && window.NF_POP.release && T.releasedAt == null) {
      const before = window.NF_POP.agents ? window.NF_POP.agents.length : 0;
      /* the default colony is already at its limit of 3: open one slot for the demo, put the limit back on exit */
      if (before + 1 >= window.NF_POP.cap && window.NF_POP.cap < 5 && window.NF_POP.setCap) { T.capBefore = window.NF_POP.cap; window.NF_POP.setCap(window.NF_POP.cap + 1); }
      if (window.NF_POP.release('legs') && window.NF_POP.agents && window.NF_POP.agents.length > before) {
        const a = window.NF_POP.agents[window.NF_POP.agents.length - 1];
        T.releasedAt = { x: a.x, z: a.z, id: a.id };
      }
    }
  }
  function leaveStop() { /* per-stop state is re-set by the next stop; the full restore is in restore() */ }

  function restore() {
    const E = window.NF_ECO, R = window.NF_RHYTHM, P = window.NF_POP, S = T.saved;
    if (S) {
      if (typeof setLens === 'function') setLens(S.lens);
      if (E && E.setWinterLock) E.setWinterLock(S.lock);
      if (R && R.settings && R.settings.hud !== S.hud) { const b = $('rhyMode'); if (b) b.click(); }
    }
    /* the individual released for the demo leaves again (select it by its exact position, then remove) */
    if (T.releasedAt && P && P.agents) {
      const a = P.agents.find(x => x.id === T.releasedAt.id);
      if (a && P.trySelect({ x: a.x, z: a.z }) && P.cull) P.cull();
    }
    T.releasedAt = null;
    if (T.capBefore != null && P && P.setCap) { P.setCap(T.capBefore); T.capBefore = null; }
    if (KIOSK) {
      try { if (typeof runCommand === 'function') runCommand('reset'); } catch (_) { /* optional */ }
      const pr = $('popReset'); if (pr) pr.click();
    }
  }

  function stop(why) {
    if (!T.active) return;
    T.active = false;
    document.body.classList.remove('touring');
    if (el.cap) el.cap.hidden = true;
    if (el.btn) el.btn.classList.remove('is-active');
    restore();
    T.idleT = 0;
    if (why === 'done') T.finished++; else T.interrupted++;
    if (typeof logTerminal === 'function') logTerminal('TOUR // ' + (why === 'done' ? '導覽結束' : '已返回自由模式') + '。', 'sys');
  }

  /* ----------------------------------------------------------- per frame */
  /* called from updateCamera(dt): advances the idle timer / the tour and writes the camera */
  function camStep(cam, dt) {
    if (!T.active) {
      if (T.gate) return;
      T.idleT += dt;
      if (T.idleT >= IDLE && !document.hidden) start('idle');
      return;
    }
    T.t += dt; T.stopT += dt;
    mouse.lastMove = elapsed - 6;                      /* not "watching the cursor", not yet dormant: the specimen wanders */
    const s = STOPS[T.stop];
    if (!s) { stop('done'); return; }
    if (T.stopT >= STOP_S) {
      if (T.stop + 1 >= STOPS.length) { stop('done'); return; }
      nextStop(T.stop + 1);
    }
    const c = T.cur, f = s.focus(), rate = reduceMotion ? 6 : 1.15, k = 1 - Math.exp(-dt * rate);
    const drift = reduceMotion ? 0 : 0.1 * Math.sin(T.t * 0.32);
    c.yaw = lerp(c.yaw, s.yaw + drift, k);
    c.pitch = lerp(c.pitch, s.pitch, k);
    c.dist = lerp(c.dist, s.dist, k);
    c.x = lerp(c.x, f.x, k); c.z = lerp(c.z, f.z, k);
    cam.yaw = c.yaw; cam.pitch = c.pitch; cam.dist = c.dist; cam.cx = c.x; cam.cz = c.z;
    cam.cy = lerp(cam.cy, (typeof H === 'function' ? H(c.x, c.z) : 0) * 0.75, k);
    if (el.bar) el.bar.style.width = (clamp(T.stopT / STOP_S, 0, 1) * 100).toFixed(1) + '%';
  }

  /* ---------------------------------------------------------------- input */
  let lastPX = null, lastPY = null;
  function onInput() {
    if (T.active) stop('input'); else T.idleT = 0;
  }
  function init() {
    build();
    const opt = { passive: true, capture: true };
    window.addEventListener('pointerdown', e => { if (e.target && e.target.closest && e.target.closest('.tour-gate')) return; onInput(); }, opt);
    window.addEventListener('wheel', onInput, opt);
    window.addEventListener('touchstart', onInput, opt);
    window.addEventListener('pointermove', e => {
      if (lastPX == null) { lastPX = e.clientX; lastPY = e.clientY; return; }
      if (Math.hypot(e.clientX - lastPX, e.clientY - lastPY) > 6) { lastPX = e.clientX; lastPY = e.clientY; onInput(); }
    }, opt);
    window.addEventListener('keydown', e => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
      const tg = e.target && e.target.tagName;
      if (tg === 'INPUT' || tg === 'TEXTAREA' || (e.target && e.target.isContentEditable)) { T.idleT = 0; return; }
      if (e.key === 't' || e.key === 'T') { if (T.active) stop('input'); else { T.idleT = 0; start('key'); } return; }
      onInput();
    }, { capture: true });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();

  window.NF_TOUR = {
    cam: camStep, active: () => T.active, start, stop, touch: () => onInput(),
    kiosk: KIOSK, idle: IDLE, stopSeconds: STOP_S, stops: STOPS.length,
    state: () => ({ active: T.active, stop: T.stop, stopT: T.stopT, idleT: T.idleT, started: T.started, finished: T.finished, interrupted: T.interrupted, gate: T.gate, released: !!T.releasedAt })
  };
})();
