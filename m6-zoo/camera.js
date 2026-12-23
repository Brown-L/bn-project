/* NEON FAUNA / camera
 *
 * Audience interaction through the webcam (ml5.js handPose, MediaPipe hands model). It is an ADAPTER: the main hand
 * is turned into the same mouse events the sketch already understands, other hands call the sketch's own functions,
 * so the simulation, ecology and rhythm systems are not touched and the real mouse keeps working.
 *
 *   main hand (biggest = nearest)  palm centre -> cursor (smoothed); pinch tap = ground signal, pinch hold 0.6 s = crystal,
 *                                  two quick pinches = double click; fast wave near the specimen = defence
 *   every other hand               its own coloured ring on the ground; pinch tap = ground signal, hold = crystal
 *   gesture menu                   while a hand is visible a row of big buttons appears at the bottom of the stage
 *                                  (feed GOLD / EMERALD / AZURE, SONAR, ERUPT, WINTER, LENS, RELEASE, RHYTHM);
 *                                  hold the cursor on one for 0.9 s (a ring fills) or pinch on it
 *   fist (closed hand) + move      grab and orbit the camera; the view eases back after the hands leave
 *   two open hands apart / closer  zoom
 *   open hand swipes right / left  next lens / follow the next individual
 *   hand close to the lens         zoom (palm size); several hands near the specimen = more observer pressure
 *   any hand                       the idle tour hands control back
 *
 * Everything is local: ml5.js and the MediaPipe model files are in vendor/ and load only when the camera is switched
 * on (no CDN). Video is processed in the page only; nothing is recorded or sent anywhere. While on, a visible
 * indicator and a small mirrored preview with the detected hand skeletons are shown.
 *
 * Switch on: CAMERA button, key C, or ?cam=1 (first click). ?camfps=<n> detections per second, ?cammodel=full for the
 * more accurate model, ?camzoom=0 turns the palm-size zoom off, ?camfile=1 allows file:// (needs a Chrome flag).
 */
(() => {
  'use strict';

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const qs = (() => { try { return new URLSearchParams(window.location.search); } catch (_) { return new URLSearchParams(''); } })();
  const num = (k, d) => { const v = parseFloat(qs.get(k)); return Number.isFinite(v) && v > 0 ? v : d; };
  const DET_FPS = clamp(num('camfps', 10), 2, 24);
  const ZOOM = qs.get('camzoom') !== '0';
  const MODEL = qs.get('cammodel') === 'full' ? 'full' : 'lite';
  const ML5_SRC = 'vendor/ml5.min.js';
  const SOLUTION = 'vendor/mediapipe/hands';
  const LOST_S = 0.7;                       /* a hand is gone after this long without a detection */
  const PINCH_ON = 0.32, PINCH_OFF = 0.5;   /* thumb-index tip distance / palm length */
  const FIST_ON = 1.02, FIST_OFF = 1.3;      /* mean (fingertip-wrist distance / knuckle-wrist distance); measured on photos: fist 0.90, pointing hand 1.17, open hand about 1.9 */
  const DWELL_S = 0.9;
  const COLORS = [[255, 46, 147], [25, 242, 255], [255, 184, 0], [120, 255, 170]];
  const $ = id => document.getElementById(id);
  const now = () => performance.now() / 1000;

  const C = {
    on: false, loading: false, err: '', stream: null, video: null, model: null, timer: 0, raf: 0, lastRaf: 0,
    mute: false, hands: [], tracks: [], nextId: 1, primaryId: 0, seenAt: -99, span: 0.15,
    detMs: 0, dets: 0, previewT: 0, savedDist: null, wasVisible: false, fails: 0, lastFail: '',
    events: { move: 0, down: 0, up: 0, dbl: 0, menu: 0, swipe: 0, orbit: 0 },
    off: { yaw: 0, pitch: 0, ay: 0, ap: 0 }, twoZoom: false,
    menu: { hover: null, dwell: 0, armed: true, over: false, cool: 0, kind: 0 },
    follow: 0, swipeCool: 0
  };
  const el = {};

  /* ------------------------------------------------------------------ UI */
  const MENU = [
    { id: 'gold', t: 'GOLD', s: '餵食', c: '255,184,0', go: () => cmd('feed gold') },
    { id: 'emerald', t: 'EMERALD', s: '餵食', c: '70,255,168', go: () => cmd('feed emerald') },
    { id: 'azure', t: 'AZURE', s: '餵食', c: '84,196,255', go: () => cmd('feed azure') },
    { id: 'sonar', t: 'SONAR', s: '聲納', c: '25,242,255', go: () => cmd('sonar') },
    { id: 'erupt', t: 'ERUPT', s: '噴發', c: '255,90,60', go: () => cmd('erupt') },
    { id: 'winter', t: 'WINTER', s: '冬季', c: '160,210,255', go: toggleWinter, sub: () => (window.NF_ECO && window.NF_ECO.state.winterLock != null ? '鎖定 100%' : '自動') },
    { id: 'lens', t: 'LENS', s: '鏡片', c: '255,255,255', go: cycleLens, sub: () => ['一般', '熱像', '化學'][typeof lens !== 'undefined' ? lens : 0] },
    { id: 'release', t: 'RELEASE', s: '放生', c: '255,46,147', go: releaseNext, sub: () => ['長足', '寬甲', '密觸角'][C.menu.kind % 3] },
    { id: 'rhythm', t: 'RHYTHM', s: '節奏', c: '51,245,244', go: () => { const b = $('rhyMode'); if (b) b.click(); } }
  ];
  function cmd(c) { try { if (typeof runCommand === 'function') runCommand(c); } catch (_) { /* optional */ } }
  function toggleWinter() { const E = window.NF_ECO; if (!E) return; const S = E.state; E.setWinterLock(S.winterLock == null ? 1 : null); toast(S.winterLock == null ? 'WINTER // 自動季節循環' : 'WINTER // 鎖定 100%'); }
  function cycleLens() { if (typeof setLens === 'function') { setLens(((typeof lens !== 'undefined' ? lens : 0) + 1) % 3); toast('LENS // ' + ['一般', '熱像', '化學'][lens]); } }
  function releaseNext() { const P = window.NF_POP; if (!P || !P.release) return; const k = ['legs', 'hull', 'antennae'][C.menu.kind % 3]; if (P.release(k)) { C.menu.kind++; toast('RELEASE // 放生一隻新個體'); } else toast('RELEASE // 族群已滿（上限 ' + P.cap + '）'); }

  function build() {
    const st = $('stage'); if (!st) return;
    const w = document.createElement('div');
    w.className = 'cam-wrap';
    w.innerHTML = '<button type="button" id="camBtn" class="lens-btn cam-btn" aria-pressed="false">◉ CAMERA (C)</button>' +
      '<div id="camPanel" class="cam-panel" hidden><div class="cam-head"><i class="cam-dot"></i><span id="camStatus">CAMERA</span></div>' +
      '<canvas id="camPreview" width="148" height="111" aria-label="攝影機預覽（鏡像）與偵測到的手"></canvas>' +
      '<small id="camHint">本機運算 · 不錄影、不上傳</small></div>';
    st.appendChild(w);
    el.wrap = w; el.btn = $('camBtn'); el.panel = $('camPanel'); el.status = $('camStatus'); el.hint = $('camHint'); el.cv = $('camPreview');
    el.btn.addEventListener('click', e => { e.stopPropagation(); toggle(); });

    const m = document.createElement('div');
    m.className = 'cam-menu'; m.hidden = true; m.setAttribute('aria-label', '手勢選單：把游標停在按鈕上約 1 秒，或在按鈕上捏合');
    m.innerHTML = MENU.map(it => `<button type="button" class="cam-mi" data-id="${it.id}" style="--c:${it.c}"><b>${it.t}</b><small data-s>${it.s}</small></button>`).join('');
    st.appendChild(m);
    el.menu = m; el.items = [...m.querySelectorAll('.cam-mi')];
    el.items.forEach(b => b.addEventListener('click', e => { e.stopPropagation(); activate(MENU.find(x => x.id === b.dataset.id), b); }));
    const t = document.createElement('div'); t.className = 'cam-toast'; t.hidden = true; st.appendChild(t); el.toast = t;
  }
  let toastT = 0;
  function toast(msg) { if (!el.toast) return; el.toast.textContent = msg; el.toast.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => { el.toast.hidden = true; }, 1600); }

  function setStatus(txt, mode) {
    if (el.status) el.status.textContent = txt;
    if (el.panel) el.panel.dataset.mode = mode || '';
  }
  function statusLine() {
    if (C.err) return setStatus(C.err, 'err');
    if (C.loading) return setStatus('LOADING MODEL…', 'load');
    if (!C.on) return;
    const n = alive().length, v = visible(), p = primary();
    const tag = p && p.fist ? ' · 握拳' : p && p.pinch ? ' · 捏合' : '';
    setStatus(v ? `CAMERA ON · ${n} 隻手${tag}` : 'CAMERA ON · 沒有偵測到手', v ? 'on' : 'idle');
    if (el.hint) el.hint.textContent = v ? '本機運算 · 不錄影、不上傳' : (C.dets < 2 ? '模型暖機中，請稍候…' : `偵測中（${C.dets} 次）· 手掌完整入鏡、朝向鏡頭、約 30–60 公分、光線充足`);
  }

  /* ------------------------------------------------------------ start / stop */
  function loadScript(src) {
    return new Promise((res, rej) => {
      if (window.ml5) return res();
      const s = document.createElement('script'); s.src = src; s.async = true;
      s.onload = () => res(); s.onerror = () => rej(new Error('無法載入 ' + src));
      document.head.appendChild(s);
    });
  }
  async function start() {
    if (C.on || C.loading) return;
    if (location.protocol === 'file:' && qs.get('camfile') !== '1') {
      /* browsers do not let a page opened from a file read the model files (wasm / tflite): detection would fail silently */
      C.err = '請用 http://localhost 開啟（file:// 無法載入模型）';
      if (el.panel) el.panel.hidden = false;
      statusLine();
      if (typeof logTerminal === 'function') logTerminal('CAMERA // 攝影機需要用本機伺服器開啟：VS Code 的 Live Server，或執行專案資料夾裡的 start-server.bat，再開 http://localhost:8000 。直接雙擊 index.html（file://）無法載入手部模型；若一定要雙擊，請執行 start-chrome.bat。', 'warn');
      return;
    }
    C.err = ''; C.loading = true;
    if (el.panel) el.panel.hidden = false;
    el.btn && (el.btn.setAttribute('aria-pressed', 'true'), el.btn.classList.add('is-active'));
    statusLine();
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('此瀏覽器或網址不支援攝影機（需要 https 或 localhost）');
      await loadScript(ML5_SRC);
      const stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: 'user' }, audio: false });
      C.stream = stream;
      const v = document.createElement('video');
      v.muted = true; v.playsInline = true; v.setAttribute('playsinline', ''); v.srcObject = stream;
      v.style.cssText = 'position:fixed;left:-9999px;top:0;width:2px;height:2px;opacity:0;pointer-events:none';
      document.body.appendChild(v);
      await v.play();
      C.video = v;
      C.model = await new Promise((res, rej) => {
        try {
          const m = window.ml5.handPose({ runtime: 'mediapipe', solutionPath: SOLUTION, modelType: MODEL, maxHands: 4, flipped: false }, () => res(m));
        } catch (e) { rej(e); }
      });
    } catch (e) {
      C.loading = false; C.err = errText(e); cleanup(); statusLine();
      if (el.btn) { el.btn.setAttribute('aria-pressed', 'false'); el.btn.classList.remove('is-active'); }
      return;
    }
    C.loading = false; C.on = true; C.hands = []; C.tracks = []; C.seenAt = -99;
    statusLine();
    if (typeof logTerminal === 'function') logTerminal('CAMERA // 攝影機互動開啟（本機運算，不錄影）：手＝游標、捏合＝點擊、停在底部按鈕上＝選單、握拳移動＝轉視角、雙手拉開＝縮放、揮手＝切換。', 'sys');
    detectLoop();
    C.lastRaf = now(); C.raf = requestAnimationFrame(frame);
  }
  function errText(e) {
    const n = e && e.name, m = (e && e.message) || String(e);
    if (n === 'NotAllowedError') return '攝影機被拒絕';
    if (n === 'NotFoundError') return '找不到攝影機';
    return 'ERROR // ' + m.slice(0, 60);
  }
  function cleanup() {
    clearTimeout(C.timer); cancelAnimationFrame(C.raf);
    if (C.stream) { for (const t of C.stream.getTracks()) { try { t.stop(); } catch (_) { /* ignore */ } } }
    if (C.video) { try { C.video.pause(); C.video.srcObject = null; C.video.remove(); } catch (_) { /* ignore */ } }
    C.stream = null; C.video = null; C.model = null;
  }
  function stop() {
    if (!C.on && !C.loading) return;
    for (const t of C.tracks) if (t.pinch && t.id === C.primaryId) { t.pinch = false; fire('mouseup', screenPos(t)); }
    restoreZoom();
    C.off.yaw = C.off.pitch = 0;
    C.on = false; C.loading = false; C.hands = []; C.tracks = [];
    showMenu(false);
    cleanup();
    if (el.panel) el.panel.hidden = true;
    if (el.btn) { el.btn.setAttribute('aria-pressed', 'false'); el.btn.classList.remove('is-active'); }
    if (typeof logTerminal === 'function') logTerminal('CAMERA // 攝影機互動已關閉，鏡頭已釋放。', 'sys');
  }
  function toggle() { if (C.on || C.loading) stop(); else start(); }

  /* -------------------------------------------------------------- detection */
  async function detectLoop() {
    if (!C.on) return;
    const t0 = performance.now();
    if (C.mute) { C.timer = setTimeout(detectLoop, 200); return; }       /* tests feed their own landmarks */
    if (!document.hidden && C.video && C.video.readyState >= 2 && C.video.videoWidth) {
      try {
        const res = await C.model.detect(C.video);
        if (!C.on) return;
        ingest(res, C.video.videoWidth, C.video.videoHeight);
        C.fails = 0; if (C.err && C.err.startsWith('偵測失敗')) { C.err = ''; statusLine(); }
      } catch (e) {
        /* a failed frame is skipped and the loop keeps going, but a run of failures is shown to the user */
        C.lastFail = (e && e.message) || String(e);
        if (++C.fails >= 3) { C.err = '偵測失敗：' + C.lastFail.slice(0, 48); statusLine(); }
      }
    }
    C.detMs = performance.now() - t0; C.dets++;
    /* target rate, but never spend more than ~60% of the time inside the detector (slow machines get fewer detections) */
    const wait = Math.max(1000 / DET_FPS - C.detMs, C.detMs * 0.7, 8);
    C.timer = setTimeout(detectLoop, wait);
  }

  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  /* raw landmarks -> what the adapter needs; also used by tests with synthetic hands */
  function summarize(h, vw, vh) {
    const k = h.keypoints; if (!k || k.length < 21) return null;
    const palm = [0, 5, 9, 13, 17].reduce((s, i) => ({ x: s.x + k[i].x / 5, y: s.y + k[i].y / 5 }), { x: 0, y: 0 });
    const scale = dist(k[0], k[9]) || 1;
    let curl = 0; for (const [t, m] of [[8, 5], [12, 9], [16, 13], [20, 17]]) curl += dist(k[t], k[0]) / (dist(k[m], k[0]) || 1);
    return {
      nx: 1 - palm.x / vw, ny: palm.y / vh,                 /* mirrored: a raised right hand moves the cursor to the right */
      span: scale / vh, pinch: dist(k[4], k[8]) / scale, curl: curl / 4, kp: k, conf: h.confidence == null ? 1 : h.confidence
    };
  }

  /* ---------------------------------------------------------- hand tracking */
  const alive = () => C.tracks.filter(t => t.live);
  const primary = () => C.tracks.find(t => t.id === C.primaryId && t.live) || null;
  function visible() { return C.on && now() - C.seenAt < LOST_S; }
  function ingest(hands, vw, vh) {
    const list = [];
    for (const h of hands || []) { const s = summarize(h, vw, vh); if (s && s.conf > 0.35) list.push(s); }
    C.hands = list;
    const t = now();
    /* match this frame's hands to the known hands by nearest position, so every hand keeps its own id and colour */
    const used = new Set();
    for (const tr of C.tracks) {
      let best = -1, bd = 0.3;
      list.forEach((s, i) => { if (used.has(i)) return; const d = Math.hypot(s.nx - tr.tx, s.ny - tr.ty); if (d < bd) { bd = d; best = i; } });
      if (best >= 0) { used.add(best); tr.s = list[best]; tr.seen = t; tr.live = true; } else tr.s = null;
    }
    list.forEach((s, i) => { if (!used.has(i)) C.tracks.push(newTrack(s, t)); });
    if (list.length) {
      C.seenAt = t;
      /* main hand: the biggest (nearest) one; it keeps the role unless another is clearly bigger */
      const live = C.tracks.filter(x => x.s);
      let best = live.reduce((a, b) => (b.s.span > a.s.span ? b : a), live[0]);
      const cur = live.find(x => x.id === C.primaryId);
      if (cur && cur.s.span > best.s.span * 0.75) best = cur;
      if (best.id !== C.primaryId) {
        const old = C.tracks.find(x => x.id === C.primaryId);
        if (old && old.pinch) { old.pinch = false; fire('mouseup', screenPos(old)); }
        C.primaryId = best.id; best.hist = [];
      }
      for (const tr of C.tracks) if (tr.s) handStep(tr, tr.id === C.primaryId, t);
      if (window.NF_TOUR && window.NF_TOUR.touch) window.NF_TOUR.touch();
    }
    drawPreview(vw, vh);
    statusLine();
  }
  function newTrack(s, t) {
    const id = C.nextId++;
    return { id, color: COLORS[(id - 1) % COLORS.length], x: s.nx, y: s.ny, tx: s.nx, ty: s.ny, span: s.span, s, seen: t, live: true,
      pinch: false, pinchCnt: 0, since: 0, upT: -99, crystal: false, fist: false, fistCnt: 0, hist: [], menuClick: false, gx: 0, gz: 0 };
  }
  function handStep(tr, isMain, t) {
    const s = tr.s;
    tr.tx = s.nx; tr.ty = s.ny; tr.span = lerp(tr.span, s.span, 0.4);
    if (isMain) C.span = tr.span;
    /* fist first: a closed hand is never a pinch */
    const wantFist = tr.fist ? s.curl < FIST_OFF : s.curl < FIST_ON;
    if (wantFist !== tr.fist) { if (++tr.fistCnt >= 2) { tr.fist = wantFist; tr.fistCnt = 0; if (tr.fist && tr.pinch) { tr.pinch = false; if (isMain) fire('mouseup', screenPos(tr)); } } } else tr.fistCnt = 0;
    if (!tr.fist) pinchStep(tr, s.pinch, isMain, t);
    if (isMain) swipeStep(tr, t);
  }

  /* ------------------------------------------------------- gestures -> events */
  function canvasEl() { return document.querySelector('canvas.p5Canvas') || document.getElementById('defaultCanvas0'); }
  /* a hand's position on the stage in client pixels: the middle 80% of the camera picture covers the whole stage */
  function screenPos(tr) {
    const cv = canvasEl(); if (!cv) return null;
    const r = cv.getBoundingClientRect(), p = tr || primary() || { x: .5, y: .5 };
    return { x: r.left + clamp((p.x - 0.1) / 0.8, 0, 1) * r.width, y: r.top + clamp((p.y - 0.1) / 0.8, 0, 1) * r.height, cv, r };
  }
  function fire(type, p, extra) {
    if (!p) return;
    const pr = primary(), down = pr && pr.pinch;
    const ev = new MouseEvent(type, Object.assign({ bubbles: true, cancelable: true, clientX: p.x, clientY: p.y, screenX: p.x, screenY: p.y, button: 0, buttons: (type === 'mousedown' || (type === 'mousemove' && down)) ? 1 : 0, view: window }, extra || {}));
    p.cv.dispatchEvent(ev);
  }
  /* screen pixel -> point on the terrain (same maths as the sketch's mouse ray) */
  function groundAt(px, py) {
    if (typeof cam === 'undefined' || !cam.fwd || typeof width === 'undefined') return null;
    const r = (a, b) => ({ x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x });
    const f = cam.fwd, right = r(f, { x: 0, y: 1, z: 0 }), rl = Math.hypot(right.x, right.y, right.z) || 1; right.x /= rl; right.y /= rl; right.z /= rl;
    const down = r(right, f), tn = Math.tan(cam.fov / 2), nx = (px / width) * 2 - 1, ny = (py / height) * 2 - 1;
    let d = { x: f.x + right.x * nx * tn * (width / height) + down.x * ny * tn, y: f.y + right.y * nx * tn * (width / height) + down.y * ny * tn, z: f.z + right.z * nx * tn * (width / height) + down.z * ny * tn };
    const dl = Math.hypot(d.x, d.y, d.z) || 1; d = { x: d.x / dl, y: d.y / dl, z: d.z / dl };
    let x, z;
    if (d.y > 0.03) { let h = 0; for (let it = 0; it < 5; it++) { const t = (-h - cam.eye.y) / d.y; x = cam.eye.x + d.x * t; z = cam.eye.z + d.z * t; h = typeof H === 'function' ? H(x, z) : 0; } }
    else { const h = Math.hypot(d.x, d.z) || 1; x = cam.eye.x + d.x / h * 1500; z = cam.eye.z + d.z / h * 1500; }
    const rr = Math.hypot(x, z), lim = CFG.arena + 40; if (rr > lim) { x *= lim / rr; z *= lim / rr; }
    return { x, z };
  }

  /* pinch with hysteresis; two consecutive detections must agree before the state flips (one bad frame never clicks) */
  function pinchStep(tr, ratio, isMain, t) {
    const want = tr.pinch ? ratio < PINCH_OFF : ratio < PINCH_ON;
    if (want === tr.pinch) { tr.pinchCnt = 0; return; }
    if (++tr.pinchCnt < 2) return;
    tr.pinchCnt = 0;
    const p = screenPos(tr);
    if (!tr.pinch) {
      tr.pinch = true; tr.since = t; tr.crystal = false;
      if (isMain) {
        if (C.menu.over) { tr.menuClick = true; const it = MENU.find(x => x.id === C.menu.hover); if (it) activate(it, el.items.find(b => b.dataset.id === it.id)); }
        else { tr.menuClick = false; fire('mousedown', p); C.events.down++; }
      }
    } else {
      tr.pinch = false;
      if (isMain) {
        if (tr.menuClick) { tr.menuClick = false; return; }
        fire('mouseup', p); C.events.up++;
        if (t - tr.since < 0.5) {                                   /* a quick pinch is a tap; two taps in a row are a double click */
          if (t - tr.upT < 0.9) { fire('dblclick', p); C.events.dbl++; tr.upT = -99; } else tr.upT = t;
        }
      } else if (t - tr.since < 0.5 && !tr.crystal) {                /* other hands: tap = ground signal at their own ring */
        const g = groundAt(p.x - p.r.left, p.y - p.r.top);
        if (g && typeof startleAt === 'function') { startleAt(g); C.events.up++; }
      }
    }
  }

  /* open-hand swipe: right = next lens, left = follow the next individual */
  function swipeStep(tr, t) {
    if (tr.fist || tr.pinch || C.menu.over) { tr.hist = []; return; }
    tr.hist.push({ t, x: tr.tx }); while (tr.hist.length && t - tr.hist[0].t > 0.6) tr.hist.shift();
    if (t < C.swipeCool || tr.hist.length < 3) return;
    const h = tr.hist, dx = h[h.length - 1].x - h[0].x, dt = h[h.length - 1].t - h[0].t, sgn = Math.sign(dx);
    let mono = true; for (let i = 1; i < h.length; i++) if (Math.sign(h[i].x - h[i - 1].x) === -sgn) mono = false;
    if (mono && Math.abs(dx) > 0.25 && dt > 0 && Math.abs(dx) / dt > 0.8) {
      C.swipeCool = t + 1.1; tr.hist = []; C.events.swipe++;
      if (window.NF_TOUR && window.NF_TOUR.stageActive && window.NF_TOUR.stageActive()) window.NF_TOUR.nav(dx < 0 ? 1 : -1);   /* stage mode: swipe left = next act */
      else if (dx > 0) cycleLens(); else followNext();
    }
  }
  function followNext() {
    const P = window.NF_POP; if (!P || !P.agents) return;
    const list = [null, ...P.agents];                              /* null = the specimen itself */
    C.follow = (C.follow + 1) % list.length;
    const a = list[C.follow];
    if (!a) { if (P.deselect) P.deselect(); toast('FOLLOW // 主角'); return; }
    if (P.trySelect) P.trySelect({ x: a.x, z: a.z });
    toast('FOLLOW // ' + a.id);
  }

  /* ---------------------------------------------------------------- menu */
  let menuShown = false;
  function showMenu(on) {
    if (!el.menu || menuShown === on) return;
    menuShown = on; el.menu.hidden = !on; document.body.classList.toggle('cam-menu-on', on);
    if (!on) { C.menu.hover = null; C.menu.over = false; C.menu.dwell = 0; el.items.forEach(b => { b.classList.remove('hot'); b.style.setProperty('--p', 0); }); }
  }
  function activate(it, btn) {
    if (!it || C.menu.cool > now()) return;
    C.menu.cool = now() + 0.6; C.menu.armed = false; C.menu.dwell = 0; C.events.menu++;
    try { it.go(); } catch (_) { /* a failed action never breaks the sketch */ }
    if (btn) { btn.classList.add('fired'); setTimeout(() => btn.classList.remove('fired'), 450); }
    refreshMenu();
  }
  function refreshMenu() { el.items.forEach(b => { const it = MENU.find(x => x.id === b.dataset.id); if (it && it.sub) b.querySelector('[data-s]').textContent = it.s + ' · ' + it.sub(); }); }
  function menuStep(dt) {
    const pr = primary();
    if (!visible() || !pr) { showMenu(false); return; }
    showMenu(true);
    const p = screenPos(pr);
    let hit = null;
    if (p && !pr.fist) for (const b of el.items) { const r = b.getBoundingClientRect(); if (p.x >= r.left && p.x <= r.right && p.y >= r.top - 6 && p.y <= r.bottom + 6) { hit = b; break; } }
    const id = hit ? hit.dataset.id : null;
    C.menu.over = !!hit;
    if (id !== C.menu.hover) { C.menu.hover = id; C.menu.dwell = 0; C.menu.armed = true; el.items.forEach(b => { b.classList.toggle('hot', b === hit); if (b !== hit) b.style.setProperty('--p', 0); }); }
    if (hit && C.menu.armed && !pr.pinch) {
      C.menu.dwell += dt; hit.style.setProperty('--p', clamp(C.menu.dwell / DWELL_S, 0, 1).toFixed(3));
      if (C.menu.dwell >= DWELL_S) activate(MENU.find(x => x.id === id), hit);
    } else if (hit && !C.menu.armed) hit.style.setProperty('--p', 1);
  }

  /* every frame: smooth the hands, move the cursor, run the menu, orbit, zoom and crowd pressure */
  function frame() {
    if (!C.on) return;
    const t = now(), dt = Math.min(0.1, t - C.lastRaf); C.lastRaf = t;
    for (const tr of C.tracks) tr.live = t - tr.seen < LOST_S;
    C.tracks = C.tracks.filter(tr => tr.live || t - tr.seen < 3);
    if (visible()) {
      const k = 1 - Math.exp(-dt * 14), pr = primary();
      for (const tr of C.tracks) if (tr.live) { const ox = tr.x, oy = tr.y; tr.x += (tr.tx - tr.x) * k; tr.y += (tr.ty - tr.y) * k; tr.dx = tr.x - ox; tr.dy = tr.y - oy; }
      try {
        menuStep(dt);
        if (pr) {
          if (pr.fist) orbit(pr);
          else if (!C.menu.over) { const p = screenPos(pr); if (p) { fire('mousemove', p); C.events.move++; } }
        }
        for (const tr of C.tracks) if (tr.live && tr.id !== C.primaryId && tr.pinch && !tr.crystal && t - tr.since > 0.6) {   /* other hands: hold = crystal */
          const p = screenPos(tr), g = p && groundAt(p.x - p.r.left, p.y - p.r.top);
          if (g && typeof plantCrystal === 'function') { plantCrystal(g); tr.crystal = true; C.events.down++; }
        }
        crowd(dt); zoom(dt);
      } catch (_) { /* the adapter never breaks the sketch */ }
      C.wasVisible = true;
    } else {
      if (C.wasVisible) { C.wasVisible = false; for (const tr of C.tracks) if (tr.pinch && tr.id === C.primaryId) { tr.pinch = false; fire('mouseup', screenPos(tr)); } showMenu(false); }
      if (t - C.seenAt > 5 && (Math.abs(C.off.yaw) > 1e-3 || Math.abs(C.off.pitch) > 1e-3)) { const e = Math.exp(-dt * 1.5); C.off.yaw *= e; C.off.pitch *= e; }
      if (C.savedDist != null && t - C.seenAt > 3) restoreZoom();
    }
    C.raf = requestAnimationFrame(frame);
  }

  /* closed hand = grab the world: moving it turns the camera (the cursor stays where it was) */
  function orbit(pr) {
    if (!pr.dx && !pr.dy) return;
    C.off.yaw = clamp(C.off.yaw - pr.dx * 2.6, -1.8, 1.8);       /* moving the hand right drags the world right */
    C.off.pitch = clamp(C.off.pitch + pr.dy * 1.2, -0.35, 0.6);
    C.events.orbit++;
  }
  function camPre(cam) {
    const o = C.off; o.ay = o.yaw; cam.yaw += o.yaw;
    const np = clamp(cam.pitch + o.pitch, 0.12, 1.25); o.ap = np - cam.pitch; cam.pitch = np;
  }
  function camPost(cam) { cam.yaw -= C.off.ay; cam.pitch -= C.off.ap; C.off.ay = 0; C.off.ap = 0; }

  /* more hands near the specimen = more observer pressure (the sketch's own threat value) */
  function crowd(dt) {
    if (typeof threat === 'undefined' || typeof cr === 'undefined' || typeof mouse === 'undefined') return;
    const extra = Math.min(3, alive().length - 1);
    if (extra <= 0 || (typeof uiHover !== 'undefined' && uiHover)) return;
    const d = Math.hypot(mouse.hit.x - cr.x, mouse.hit.z - cr.z);
    if (d < CFG.personal + 140) threat += dt * 0.4 * extra;
  }
  /* two open hands: their distance sets the zoom; otherwise one hand close to the lens pulls the view closer */
  function zoom(dt) {
    if (!ZOOM || typeof cam === 'undefined') return;
    const pr = primary(); if (!pr || pr.pinch || pr.fist) return;
    const open = alive().filter(t => !t.fist && !t.pinch && t.span > 0.07).sort((a, b) => b.span - a.span);
    let target, rate = 1.2;
    if (open.length >= 2) {
      const a = open[0], b = open[1], spread = Math.hypot((a.x - b.x) * 4 / 3, a.y - b.y);
      target = lerp(1000, 420, clamp((spread - 0.25) / 0.9, 0, 1)); rate = 2.2; C.twoZoom = true;
    } else { C.twoZoom = false; target = lerp(960, 520, clamp((C.span - 0.10) / 0.20, 0, 1)); }
    if (C.savedDist == null) C.savedDist = cam.distT;
    cam.distT = clamp(cam.distT + (target - cam.distT) * (1 - Math.exp(-dt * rate)), 360, 1100);
  }
  function restoreZoom() { if (C.savedDist != null && typeof cam !== 'undefined') cam.distT = C.savedDist; C.savedDist = null; C.twoZoom = false; }

  /* rings on the ground for the other hands (the main hand already has the sketch's own reticle) */
  function drawHands() {
    if (!C.on || typeof cam === 'undefined' || typeof ring !== 'function') return;
    const t = now();
    for (const tr of C.tracks) {
      if (!tr.live || tr.id === C.primaryId) continue;
      const p = screenPos(tr); if (!p) continue;
      const g = groundAt(p.x - p.r.left, p.y - p.r.top); if (!g) continue;
      tr.gx = g.x; tr.gz = g.z;
      const c = tr.pinch ? [255, 184, 0] : tr.color, pulse = 1 + 0.12 * Math.sin(t * 6 + tr.id);
      push(); noFill();
      stroke(c[0], c[1], c[2], 230); strokeWeight(2.2); ring(g.x, g.z, 24 * pulse, 4, 28);
      stroke(c[0], c[1], c[2], 110); strokeWeight(1.2); ring(g.x, g.z, 46 * pulse, 4, 28);
      if (tr.pinch && !tr.crystal) { stroke(255, 255, 255, 200); ring(g.x, g.z, 24 + 30 * clamp((t - tr.since) / 0.6, 0, 1), 4, 28); }
      pop();
    }
  }

  /* ---------------------------------------------------------------- preview */
  const BONES = [[0, 1], [1, 2], [2, 3], [3, 4], [0, 5], [5, 6], [6, 7], [7, 8], [5, 9], [9, 10], [10, 11], [11, 12], [9, 13], [13, 14], [14, 15], [15, 16], [13, 17], [17, 18], [18, 19], [19, 20], [0, 17]];
  function drawPreview(vw, vh) {
    const cv = el.cv; if (!cv || !el.panel || el.panel.hidden) return;
    const t = performance.now(); if (t - C.previewT < 80) return; C.previewT = t;
    const g = cv.getContext('2d'), W = cv.width, H = cv.height;
    g.clearRect(0, 0, W, H);
    if (C.video && C.video.readyState >= 2) { g.save(); g.translate(W, 0); g.scale(-1, 1); g.globalAlpha = 0.5; g.drawImage(C.video, 0, 0, W, H); g.restore(); }
    for (const tr of C.tracks) {
      const s = tr.s; if (!s) continue;
      const c = tr.pinch ? [255, 184, 0] : tr.color, col = `rgb(${c[0]},${c[1]},${c[2]})`;
      g.strokeStyle = col; g.fillStyle = col; g.lineWidth = tr.id === C.primaryId ? 1.8 : 1;
      g.beginPath();
      for (const [a, b] of BONES) { g.moveTo(W - s.kp[a].x / vw * W, s.kp[a].y / vh * H); g.lineTo(W - s.kp[b].x / vw * W, s.kp[b].y / vh * H); }
      g.stroke();
      if (tr.fist) { g.fillRect(W - s.kp[9].x / vw * W - 3, s.kp[9].y / vh * H - 3, 6, 6); }
    }
  }

  /* ------------------------------------------------------------------ init */
  function init() {
    build();
    window.addEventListener('keydown', e => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
      const tg = e.target && e.target.tagName;
      if (tg === 'INPUT' || tg === 'TEXTAREA' || (e.target && e.target.isContentEditable)) return;
      if (e.key === 'c' || e.key === 'C') toggle();
    });
    document.addEventListener('visibilitychange', () => { if (document.hidden) for (const tr of C.tracks) if (tr.pinch && tr.id === C.primaryId) { tr.pinch = false; fire('mouseup', screenPos(tr)); } });
    if (qs.get('cam') === '1') {
      const go = () => { window.removeEventListener('pointerdown', go, true); start(); };
      window.addEventListener('pointerdown', go, true);          /* the first click is the user gesture the browser wants */
    }
    refreshMenu();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();

  window.NF_CAMERA = {
    start, stop, toggle, camPre, camPost, drawHands,
    get on() { return C.on; },
    state: () => ({
      on: C.on, loading: C.loading, err: C.err, hands: alive().length, visible: visible(), pinch: !!(primary() && primary().pinch), fist: !!(primary() && primary().fist),
      span: C.span, detMs: Math.round(C.detMs), detections: C.dets, events: { ...C.events }, savedDist: C.savedDist, off: { yaw: C.off.yaw, pitch: C.off.pitch },
      menu: { hover: C.menu.hover, over: C.menu.over, dwell: C.menu.dwell, shown: menuShown }, twoZoom: C.twoZoom, primaryId: C.primaryId,
      tracks: alive().map(t => ({ id: t.id, pinch: t.pinch, fist: t.fist, x: t.x, y: t.y, gx: t.gx, gz: t.gz }))
    }),
    /* tests: feed landmark data as if it came from the model (video size 640x480) */
    _feed: (hands, vw = 640, vh = 480) => ingest(hands, vw, vh),
    _mute: v => { C.mute = !!v; },
    _model: () => C.model,
    _summarize: summarize,
    _groundAt: groundAt
  };
})();
