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
 *
 * Two scripts. The default is the 7-act story (about 3 min 05 s: station online, meet one old individual,
 * fast-forward through winters, its death and the ring it leaves, a migrant arrives, the hero gives birth,
 * pull-out). The story uses a fixed cast (NF_POP.script) and puts the visitor's real colony and environment
 * back when it ends. ?script=features plays the older 5-stop feature tour instead.
 *
 * Stage mode (?stage=1, or Shift+T): for presenting. Mouse, touch, camera hands and ordinary keys do NOT
 * interrupt; Esc ends, T toggles, Space pauses, [ and ] go to the previous / next act. No idle auto-start.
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
  const STORY = qs.get('script') !== 'features';
  const STAGE_PARAM = qs.get('stage') === '1';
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

  /* ---------------------------------------------------------- the story */
  const SP = () => (window.NF_POP && window.NF_POP.script) || null;
  const ids = () => (SP() && SP().ids()) || {};
  const agentPos = id => { const a = id && SP() && SP().find(id); return a ? { x: a.x, z: a.z } : null; };
  const gravePos = () => { const g = window.NF_POP && window.NF_POP.graves && window.NF_POP.graves[window.NF_POP.graves.length - 1]; return g ? { x: g.x, z: g.z } : null; };
  const elderOrGrave = () => agentPos(ids().elder) || gravePos() || colony();
  const setLensSafe = n => { if (typeof setLens === 'function') setLens(n); };
  const wide = () => { const c = colony(), v = ventAt(); return { x: lerp(c.x, v.x, 0.35), z: lerp(c.z, v.z, 0.35) }; };
  const anom = v => { try { if (window.NF_ANOM) window.NF_ANOM.set(v); } catch (_) { /* optional */ } };
  const zoneC = () => { const z = window.NF_ANOM && window.NF_ANOM.zone(); return z ? { x: z.x, z: z.z } : wide(); };
  const mid = (p, q) => (p && q ? { x: (p.x + q.x) / 2, z: (p.z + q.z) / 2 } : p || q);
  const spawnMigrantAtPatch = () => {                    /* the visitor walks in along the line through the gravity patch */
    if (ids().migrant) return;
    const z = window.NF_ANOM && window.NF_ANOM.zone();
    SP().migrant(z ? z.a : undefined, z ? 450 : undefined, z ? { x: z.x, z: z.z } : undefined);
  };
  const relicPos = i => { const r = window.NF_ANOM && window.NF_ANOM.relics()[i]; return r ? { x: r.x, z: r.z } : wide(); };
  const ACTS = [
    { title: '黃石破火山口，人類離開五萬年後。', en: 'STATION ONLINE', dur: 15, yaw: 0.9, pitch: 0.5, dist: 900, focus: wide,
      text: '遺留的自動監測站重新上線，仍在記錄這片熱泉。',
      enter() { SP().overview(); SP().speed(0); setLensSafe(0); } },
    { title: '牠已經很老了。', en: 'ONE LIFE', dur: 25, yaw: 0.55, pitch: 0.34, dist: 360, focus: () => elderOrGrave(),
      text: '這條線是牠的一生，白色刻痕是冬季。',
      enter() { SP().speed(0); setLensSafe(0); SP().follow(ids().elder); } },
    { title: '時間加快 ×4。', en: 'FAST FORWARD', dur: 38, yaw: 0.8, pitch: 0.58, dist: 700, focus: () => elderOrGrave(), lens: 1,
      text: '冬季一次次經過，個體往熱泉聚集。',
      enter() { SP().speed(2); setLensSafe(1); if (SP().find(ids().elder)) SP().follow(ids().elder); },
      ev: [{ t: 33, fn() { if (SP().find(ids().elder)) SP().die(ids().elder); } }] },
    { title: '壽終。', en: 'TRACE', dur: 18, yaw: 0.35, pitch: 0.22, dist: 250, focus: () => gravePos() || elderOrGrave(),
      text: '地上留下一圈環，每一道刻痕是牠活過的一個冬季。',
      pre() { if (SP().find(ids().elder)) SP().die(ids().elder); },
      enter() { SP().speed(0); setLensSafe(0); if (SP().find(ids().elder)) SP().die(ids().elder); SP().trace(); } },
    { title: '荒原邊緣來了新的訪客。', en: 'MIGRANT // GRAVITY PATCH', dur: 30, yaw: 1.0, pitch: 0.5, dist: 620,
      focus: () => mid(agentPos(ids().migrant), zoneC()) || wide(),
      text: '這塊地的重力不對：走進去的個體會下沉、變慢。（推測機制）',
      pre() { anom(true); spawnMigrantAtPatch(); },
      enter() { SP().speed(0); setLensSafe(0); SP().overview(); anom(true); },
      ev: [{ t: 1, fn() { spawnMigrantAtPatch(); SP().follow(ids().migrant); } }] },
    { title: '這是誰留下的罐頭？', en: 'RELIC', dur: 20, yaw: 0.3, pitch: 0.58, dist: 400, focus: () => relicPos(0),
      text: '沒有人知道它是什麼。靠近它，化學源濃度會先升高，之後低於平常。（推測機制）',
      pre() { anom(true); },
      enter() { SP().speed(0); setLensSafe(0); SP().overview(); anom(true); },
      ev: [{ t: 3, fn() { if (window.NF_ANOM) window.NF_ANOM.trigger(0); } }] },
    { title: '主角生下一隻新個體。', en: 'BIRTH', dur: 28, yaw: 0.6, pitch: 0.4, dist: 340, focus: () => agentPos(ids().child) || { x: cr.x, z: cr.z },
      text: '牠還沒經歷過任何冬季。',
      enter() { SP().speed(0); setLensSafe(0); SP().overview(); },
      ev: [{ t: 3, fn() { if (!ids().child) SP().birth(); SP().follow(ids().child); } }] },
    { title: '遺留監測站持續記錄。', en: 'STILL RECORDING', dur: 22, yaw: 0.95, pitch: 0.5, dist: 1000, focus: wide, rhythm: true,
      text: '群體的腳步，成為這座荒原的節奏。',
      enter() { SP().speed(0); setLensSafe(0); SP().overview(); } }
  ];
  const LIST = STORY ? ACTS : STOPS;
  const durOf = s => (s && s.dur) || STOP_S;

  const T = {
    active: false, idleT: 0, t: 0, stop: -1, stopT: 0, saved: null, cur: null, releasedAt: null, gate: false,
    started: 0, finished: 0, interrupted: 0, stage: STAGE_PARAM, paused: false, fired: {}, envSaved: null, story: false
  };
  const el = {};

  /* ------------------------------------------------------------------ DOM */
  function build() {
    const stage = $('stage');
    if (!stage) return;
    const cap = document.createElement('div');
    cap.className = 'tour-cap'; cap.hidden = true; cap.setAttribute('aria-live', 'polite');
    cap.innerHTML = '<div class="tour-meta"><span id="tourMeta">LOG 0x7F4A</span><i id="tourDots"></i></div>' +
      '<b id="tourTitle"></b><p id="tourText"></p><div class="tour-bar"><i id="tourBar"></i></div><div class="tour-foot"><small id="tourHint"></small><span class="tour-nav"><button type="button" id="tourPrev" aria-label="上一幕">‹ 上一幕</button><button type="button" id="tourNext" aria-label="下一幕">下一幕 ›</button></span></div>';
    stage.appendChild(cap);
    el.cap = cap; el.meta = $('tourMeta'); el.dots = $('tourDots'); el.title = $('tourTitle'); el.text = $('tourText'); el.bar = $('tourBar');
    el.dots.innerHTML = LIST.map(() => '<u></u>').join(''); el.hint = $('tourHint');
    $('tourPrev').addEventListener('click', e => { e.stopPropagation(); nav(-1); });
    $('tourNext').addEventListener('click', e => { e.stopPropagation(); nav(1); });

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
    const s = LIST[i];
    el.meta.textContent = STORY ? `LOG 0x7F4A // 幕 ${i + 1}/${LIST.length} // ${s.en}` : `LOG 0x7F4A // STOP ${i + 1}/${LIST.length} // ${s.en}`;
    el.title.textContent = s.title; el.text.textContent = s.text;
    if (el.hint) el.hint.textContent = T.stage ? 'ESC 結束 · SPACE 暫停 · ← → 換幕' : '← → 換幕 · 其他操作 → 自由模式 · T 結束';
    [...el.dots.children].forEach((d, k) => d.className = k < i ? 'done' : k === i ? 'now' : '');
    el.cap.classList.remove('in'); void el.cap.offsetWidth; el.cap.classList.add('in');
  }

  /* ------------------------------------------------------- start / stop */
  function aud(name) { try { if (window.NF_AUDIO) window.NF_AUDIO.event(name); } catch (_) { /* optional */ } }

  function start(why, stage) {
    if (T.active || T.gate || typeof cam === 'undefined' || !cam || !window.p5) return false;
    const E = window.NF_ECO, R = window.NF_RHYTHM;
    T.saved = {
      lens: typeof lens !== 'undefined' ? lens : 0,
      lock: E && E.state ? E.state.winterLock : null,
      hud: !!(R && R.settings && R.settings.hud)
    };
    T.cur = { yaw: cam.yaw, pitch: cam.pitch, dist: cam.dist, x: cam.cx, z: cam.cz };
    T.stage = !!stage || STAGE_PARAM; T.paused = false;
    if (STORY && !beginStory()) return false;
    T.active = true; T.t = 0; T.stop = -1; T.stopT = 0; T.releasedAt = null; T.started++;
    cr.dormant = false;                                  /* a sleeping specimen would give a still picture and no footsteps */
    document.body.classList.add('touring');
    el.cap.hidden = false;
    if (el.btn) el.btn.classList.add('is-active');
    if (typeof logTerminal === 'function') logTerminal('TOUR // 導覽開始（' + (why === 'idle' ? '待機' : why === 'stage' ? '舞台' : '手動') + '）；任意操作即返回自由模式。', 'sys');
    nextStop(0);
    return true;
  }

  /* story: keep the visitor's environment, run a fixed cast on a fresh clock, put everything back afterwards */
  const ENV_KEYS = ['AIR_TEMP', 'PH_LEVEL', 'GEYSER_PSI', 'VENT_OUTPUT', 'CHEM_FLUX', 'autoRate'];
  function beginStory() {
    const P = window.NF_POP, E = window.NF_ECO;
    if (!P || !P.script || !P.ready || !E || !E.state) return false;
    T.envSaved = {}; for (const k of ENV_KEYS) T.envSaved[k] = ENV[k];
    T.anomSaved = !!(window.NF_ANOM && window.NF_ANOM.on());
    try { if (typeof runCommand === 'function') runCommand('reset'); } catch (_) { /* optional */ }
    if (!P.script.begin()) return false;
    const st = E.state;                               /* the clock starts in late summer: the first winter peaks ~6 s into the fast-forward */
    st.seasonPhase = 1; st.seasonT = 26; if ('seasonPulse' in st) st.seasonPulse = 0;
    if (E.setWinterLock) E.setWinterLock(null);
    T.story = true; T.fired = {};
    return true;
  }
  function endStory() {
    const P = window.NF_POP;
    if (!T.story) return;
    T.story = false;
    if (P && P.script) P.script.end();
    anom(T.anomSaved);
    if (T.envSaved) {
      for (const k of ENV_KEYS) ENV[k] = T.envSaved[k];
      T.envSaved = null;
      try { if (typeof syncEnvControls === 'function') syncEnvControls(true); } catch (_) { /* optional */ }
    }
  }
  /* jumping to an act without having played the ones before: bring the cast to the state those acts leave behind */
  function catchUp(i) {
    for (let k = 1; k <= i; k++) { const a = LIST[k]; if (a && a.pre) a.pre(); }
  }
  function restartStory() {
    endStory();
    if (!beginStory()) return false;
    T.story = true;
    return true;
  }
  /* previous / next act (buttons, arrow keys, [ ], hand swipe in stage mode) */
  function nav(d) {
    if (!T.active) return false;
    const i = T.stop + d;
    if (i >= LIST.length) { stop('done'); return true; }
    goto(Math.max(0, i));
    return true;
  }
  function goto(i) {
    if (!T.active) return;
    i = clamp(i | 0, 0, LIST.length - 1);
    if (STORY) {
      if (i < T.stop) { if (!restartStory()) return; }
      catchUp(i);
    }
    nextStop(i);
    T.paused = false;
  }

  function nextStop(i) {
    leaveStop();
    T.stop = i; T.stopT = 0; T.fired = {};
    const s = LIST[i];
    if (!s) return;
    showStop(i);
    const E = window.NF_ECO, R = window.NF_RHYTHM;
    if (STORY) { if (s.enter) s.enter(); } else {
    if (typeof setLens === 'function') setLens(s.lens != null ? s.lens : 0);
    if (E && E.setWinterLock) E.setWinterLock(s.winter != null ? s.winter : T.saved.lock);
    }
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
    endStory();
    if (T.capBefore != null && P && P.setCap) { P.setCap(T.capBefore); T.capBefore = null; }
    if (KIOSK) {
      try { if (typeof runCommand === 'function') runCommand('reset'); } catch (_) { /* optional */ }
      const pr = $('popReset'); if (pr) pr.click();
    }
  }

  function stop(why) {
    if (!T.active) return;
    T.active = false; T.paused = false;
    if (!STAGE_PARAM) T.stage = false;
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
      if (!STAGE_PARAM && T.idleT >= IDLE && !document.hidden) start('idle');
      return;
    }
    if (!T.paused) { T.t += dt; T.stopT += dt; }
    mouse.lastMove = elapsed - 6;                      /* not "watching the cursor", not yet dormant: the specimen wanders */
    const s = LIST[T.stop];
    if (!s) { stop('done'); return; }
    if (s.ev && !T.paused) for (let k = 0; k < s.ev.length; k++) if (!T.fired[k] && T.stopT >= s.ev[k].t) { T.fired[k] = true; try { s.ev[k].fn(); } catch (e) { /* keep the show going */ } }
    if (!T.paused && T.stopT >= durOf(s)) {
      if (T.stop + 1 >= LIST.length) { stop('done'); return; }
      nextStop(T.stop + 1);
    }
    const s2 = LIST[T.stop] || s; const c = T.cur, f = s2.focus(), rate = reduceMotion ? 6 : 1.15, k = 1 - Math.exp(-dt * rate);
    const drift = reduceMotion ? 0 : 0.1 * Math.sin(T.t * 0.32);
    c.yaw = lerp(c.yaw, s2.yaw + drift, k);
    c.pitch = lerp(c.pitch, s2.pitch, k);
    c.dist = lerp(c.dist, s2.dist, k);
    c.x = lerp(c.x, f.x, k); c.z = lerp(c.z, f.z, k);
    cam.yaw = c.yaw; cam.pitch = c.pitch; cam.dist = c.dist; cam.cx = c.x; cam.cz = c.z;
    cam.cy = lerp(cam.cy, (typeof H === 'function' ? H(c.x, c.z) : 0) * 0.75, k);
    if (el.bar) el.bar.style.width = (clamp(T.stopT / durOf(LIST[T.stop]), 0, 1) * 100).toFixed(1) + '%';
  }

  /* ---------------------------------------------------------------- input */
  let lastPX = null, lastPY = null;
  function onInput() {
    if (T.active) { if (!T.stage) stop('input'); } else T.idleT = 0;
  }
  function init() {
    build();
    const opt = { passive: true, capture: true };
    const nav0 = e => e.target && e.target.closest && e.target.closest('.tour-gate, .tour-nav');
    window.addEventListener('pointerdown', e => { if (nav0(e)) return; onInput(); }, opt);
    window.addEventListener('wheel', onInput, opt);
    window.addEventListener('touchstart', e => { if (nav0(e)) return; onInput(); }, opt);
    window.addEventListener('pointermove', e => {
      if (nav0(e)) return;
      if (lastPX == null) { lastPX = e.clientX; lastPY = e.clientY; return; }
      if (Math.hypot(e.clientX - lastPX, e.clientY - lastPY) > 6) { lastPX = e.clientX; lastPY = e.clientY; onInput(); }
    }, opt);
    window.addEventListener('keydown', e => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
      const tg = e.target && e.target.tagName;
      if (tg === 'INPUT' || tg === 'TEXTAREA' || (e.target && e.target.isContentEditable)) { T.idleT = 0; return; }
      if (T.active && T.stage) {                         /* stage mode: only these keys act */
        if (e.key === 'Escape') { stop('input'); return; }
        if (e.key === 't' || e.key === 'T') { stop('input'); return; }
        if (e.key === ' ') { e.preventDefault(); T.paused = !T.paused; if (T.paused && SP()) SP().speed(0); else if (SP() && LIST[T.stop] && LIST[T.stop].en === 'FAST FORWARD') SP().speed(2); return; }
        if (e.key === ']' || e.key === 'ArrowRight' || e.key === 'PageDown') { e.preventDefault(); nav(1); return; }
        if (e.key === '[' || e.key === 'ArrowLeft' || e.key === 'PageUp') { e.preventDefault(); nav(-1); return; }
        return;
      }
      if (T.active && (e.key === 'ArrowRight' || e.key === 'ArrowLeft' || e.key === 'PageDown' || e.key === 'PageUp')) { e.preventDefault(); nav(e.key === 'ArrowRight' || e.key === 'PageDown' ? 1 : -1); return; }
      if (e.key === 't' || e.key === 'T') { if (T.active) stop('input'); else { T.idleT = 0; start(e.shiftKey ? 'stage' : 'key', e.shiftKey); } return; }
      onInput();
    }, { capture: true });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();

  window.NF_TOUR = {
    cam: camStep, active: () => T.active, start, stop, touch: () => onInput(),
    kiosk: KIOSK, idle: IDLE, nav, stageActive: () => T.active && T.stage, stopSeconds: STOP_S, stops: LIST.length, story: STORY, goto,
    totalSeconds: LIST.reduce((n, a) => n + durOf(a), 0),
    state: () => ({ active: T.active, stop: T.stop, stopT: T.stopT, idleT: T.idleT, started: T.started, finished: T.finished, interrupted: T.interrupted, gate: T.gate, stage: T.stage, paused: T.paused, released: !!T.releasedAt })
  };
})();
