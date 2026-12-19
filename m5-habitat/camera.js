/* NEON FAUNA / camera
 *
 * Audience interaction through the webcam (ml5.js handPose, MediaPipe hands model). It is an ADAPTER: hand
 * gestures are turned into the same mouse events the sketch already understands, so the simulation, ecology
 * and rhythm systems are not touched and the real mouse keeps working.
 *
 *   hand (palm centre)   -> cursor          (mousemove, smoothed every frame)
 *   pinch (thumb+index)  -> click           (mousedown / mouseup: tap = ground signal, hold 0.6 s = crystal)
 *   two quick pinches    -> double click    (crystal)
 *   fast wave            -> defence         (cursor speed near the specimen already raises the threat value)
 *   several hands        -> observer pressure (each extra hand near the specimen adds 0.4 threat/s; the sketch's own decay is 0.5/s, so two hands barely build up, three or more make it defend)
 *   hand close to lens   -> camera zoom     (palm size -> cam.distT, smoothed; ?camzoom=0 turns it off)
 *   any hand             -> the idle tour hands control back
 *
 * Everything is local: ml5.js and the MediaPipe model files are in vendor/ and load only when the camera is switched
 * on (nothing is downloaded at start-up, no CDN). Video frames are processed in the page only; nothing is recorded or
 * sent anywhere. A visible indicator and a small mirrored preview with the detected hand skeleton are shown while on.
 *
 * Switch on: the CAMERA button, key C, or ?cam=1 (starts at the first click). ?camfps=<n> sets detections per second.
 */
(() => {
  'use strict';

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const qs = (() => { try { return new URLSearchParams(window.location.search); } catch (_) { return new URLSearchParams(''); } })();
  const num = (k, d) => { const v = parseFloat(qs.get(k)); return Number.isFinite(v) && v > 0 ? v : d; };
  const DET_FPS = clamp(num('camfps', 10), 2, 24);
  const ZOOM = qs.get('camzoom') !== '0';
const MODEL = qs.get('cammodel') === 'full' ? 'full' : 'lite';   /* full = more accurate, slower */
  const ML5_SRC = 'vendor/ml5.min.js';
  const SOLUTION = 'vendor/mediapipe/hands';
  const LOST_S = 0.7;            /* hand counts as gone after this long without a detection */
  const PINCH_ON = 0.32, PINCH_OFF = 0.5;
  const $ = id => document.getElementById(id);

  const C = {
    on: false, loading: false, err: '', stream: null, video: null, model: null, timer: 0, raf: 0, lastRaf: 0,
    hands: [], seenAt: -99, primary: null, ptr: { x: .5, y: .5, tx: .5, ty: .5 }, span: 0.15,
    pinch: { down: false, since: 0, x: 0, y: 0, upT: -99, cnt: 0 }, detMs: 0, dets: 0, previewT: 0,
    savedDist: null, wasVisible: false, fails: 0, lastFail: '', events: { move: 0, down: 0, up: 0, dbl: 0 }
  };
  const el = {};
  const now = () => performance.now() / 1000;

  /* ------------------------------------------------------------------ UI */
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
  }
  function setStatus(txt, mode) {
    if (el.status) el.status.textContent = txt;
    if (el.panel) el.panel.dataset.mode = mode || '';
  }
  function statusLine() {
    if (C.err) return setStatus(C.err, 'err');
    if (C.loading) return setStatus('LOADING MODEL…', 'load');
    if (!C.on) return;
    const n = C.hands.length, v = visible();
    setStatus(v ? `CAMERA ON · ${n} 隻手${C.pinch.down ? ' · 捏合' : ''}` : 'CAMERA ON · 沒有偵測到手', v ? 'on' : 'idle');
    if (el.hint) el.hint.textContent = v ? `本機運算 · 不錄影、不上傳` : (C.dets < 2 ? '模型暖機中，請稍候…' : `偵測中（${C.dets} 次）· 手掌完整入鏡、朝向鏡頭、約 30–60 公分、光線充足`);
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
      if (typeof logTerminal === 'function') logTerminal('CAMERA // 攝影機需要用本機伺服器開啟：VS Code 的 Live Server，或執行專案資料夾裡的 start-server.bat，再開 http://localhost:8000 。直接雙擊 index.html（file://）無法載入手部模型；若一定要雙擊，需用 --allow-file-access-from-files 啟動 Chrome，並在網址加 ?camfile=1。', 'warn');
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
    C.loading = false; C.on = true; C.hands = []; C.seenAt = -99;
    statusLine();
    if (typeof logTerminal === 'function') logTerminal('CAMERA // 攝影機互動開啟（本機運算，不錄影）：手＝游標、捏合＝點擊、捏住＝投放結晶、揮手＝防禦。', 'sys');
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
    releasePointer();
    restoreZoom();
    C.on = false; C.loading = false; C.hands = [];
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
  /* turn raw landmarks into what the adapter needs; also used by tests with synthetic hands */
  function summarize(h, vw, vh) {
    const k = h.keypoints; if (!k || k.length < 21) return null;
    const palm = [0, 5, 9, 13, 17].reduce((s, i) => ({ x: s.x + k[i].x / 5, y: s.y + k[i].y / 5 }), { x: 0, y: 0 });
    const scale = dist(k[0], k[9]) || 1;
    return {
      nx: 1 - palm.x / vw, ny: palm.y / vh,                 /* mirrored: a raised right hand moves the cursor to the right */
      span: scale / vh, pinch: dist(k[4], k[8]) / scale, kp: k, conf: h.confidence == null ? 1 : h.confidence
    };
  }
  function ingest(hands, vw, vh) {
    const list = [];
    for (const h of hands || []) { const s = summarize(h, vw, vh); if (s && s.conf > 0.35) list.push(s); }
    C.hands = list;
    if (list.length) {
      C.seenAt = now();
      /* the primary hand is the one nearest the lens (biggest), sticky so that two similar hands do not swap every frame */
      let best = list[0];
      for (const s of list) if (s.span > best.span * 1.25) best = s;
      if (C.primary) { const prev = list.reduce((a, s) => (Math.hypot(s.nx - C.ptr.tx, s.ny - C.ptr.ty) < Math.hypot(a.nx - C.ptr.tx, a.ny - C.ptr.ty) ? s : a), list[0]); if (prev.span > best.span * 0.75) best = prev; }
      C.primary = best;
      C.ptr.tx = best.nx; C.ptr.ty = best.ny; C.span = lerp(C.span, best.span, 0.4);
      pinchStep(best.pinch);
      if (window.NF_TOUR && window.NF_TOUR.touch) window.NF_TOUR.touch();
    }
    drawPreview(vw, vh);
    statusLine();
  }

  /* ------------------------------------------------------- gestures -> events */
  function canvasEl() { return document.querySelector('canvas.p5Canvas') || document.getElementById('defaultCanvas0'); }
  function screenPos() {
    const cv = canvasEl(); if (!cv) return null;
    const r = cv.getBoundingClientRect();
    /* the middle 80% of the camera picture reaches the whole stage, so the edges are easy to reach */
    return { x: r.left + clamp((C.ptr.x - 0.1) / 0.8, 0, 1) * r.width, y: r.top + clamp((C.ptr.y - 0.1) / 0.8, 0, 1) * r.height, cv };
  }
  function fire(type, p, extra) {
    if (!p) return;
    const ev = new MouseEvent(type, Object.assign({ bubbles: true, cancelable: true, clientX: p.x, clientY: p.y, screenX: p.x, screenY: p.y, button: 0, buttons: (type === 'mousedown' || (type === 'mousemove' && C.pinch.down)) ? 1 : 0, view: window }, extra || {}));
    p.cv.dispatchEvent(ev);
  }
  /* pinch state with hysteresis; two consecutive detections agree before the state flips (no flicker from one bad frame) */
  function pinchStep(ratio) {
    const P = C.pinch, want = P.down ? ratio < PINCH_OFF : ratio < PINCH_ON;
    if (want === P.down) { P.cnt = 0; return; }
    if (++P.cnt < 2) return;
    P.cnt = 0;
    const p = screenPos();
    if (!P.down) {
      P.down = true; P.since = now(); fire('mousedown', p); C.events.down++;
    } else {
      P.down = false; fire('mouseup', p); C.events.up++;
      const t = now();
      if (t - P.since < 0.5) {                                     /* a quick pinch is a tap; two taps in a row are a double click */
        if (t - P.upT < 0.9) { fire('dblclick', p); C.events.dbl++; P.upT = -99; } else P.upT = t;
      }
    }
  }
  function releasePointer() { if (C.pinch.down) { C.pinch.down = false; fire('mouseup', screenPos()); C.events.up++; } C.pinch.cnt = 0; }

  function visible() { return C.on && now() - C.seenAt < LOST_S; }

  /* every frame: smooth the cursor, move it, add crowd pressure and zoom */
  function frame() {
    if (!C.on) return;
    const t = now(), dt = Math.min(0.1, t - C.lastRaf); C.lastRaf = t;
    if (visible()) {
      const k = 1 - Math.exp(-dt * 14);
      C.ptr.x += (C.ptr.tx - C.ptr.x) * k; C.ptr.y += (C.ptr.ty - C.ptr.y) * k;
      const p = screenPos(); if (p) { fire('mousemove', p); C.events.move++; }
      C.wasVisible = true;
      try { crowd(dt); zoom(dt); } catch (_) { /* the adapter never breaks the sketch */ }
    } else if (C.wasVisible) {
      C.wasVisible = false; releasePointer();
    }
    if (!visible() && C.savedDist != null && t - C.seenAt > 3) restoreZoom();
    C.raf = requestAnimationFrame(frame);
  }

  /* more hands near the specimen = more observer pressure (the sketch's own threat value) */
  function crowd(dt) {
    if (typeof threat === 'undefined' || typeof cr === 'undefined' || typeof mouse === 'undefined') return;
    const extra = Math.min(3, C.hands.length - 1);
    if (extra <= 0 || typeof uiHover !== 'undefined' && uiHover) return;
    const d = Math.hypot(mouse.hit.x - cr.x, mouse.hit.z - cr.z);
    if (d < CFG.personal + 140) threat += dt * 0.4 * extra;
  }
  /* a hand close to the lens pulls the view closer, a far hand lets it back out */
  function zoom(dt) {
    if (!ZOOM || typeof cam === 'undefined' || C.pinch.down) return;
    if (C.savedDist == null) C.savedDist = cam.distT;
    const target = lerp(960, 520, clamp((C.span - 0.10) / 0.20, 0, 1));
    cam.distT = clamp(cam.distT + (target - cam.distT) * (1 - Math.exp(-dt * 1.2)), 360, 1100);
  }
  function restoreZoom() { if (C.savedDist != null && typeof cam !== 'undefined') cam.distT = C.savedDist; C.savedDist = null; }

  /* ---------------------------------------------------------------- preview */
  const BONES = [[0, 1], [1, 2], [2, 3], [3, 4], [0, 5], [5, 6], [6, 7], [7, 8], [5, 9], [9, 10], [10, 11], [11, 12], [9, 13], [13, 14], [14, 15], [15, 16], [13, 17], [17, 18], [18, 19], [19, 20], [0, 17]];
  function drawPreview(vw, vh) {
    const cv = el.cv; if (!cv || !el.panel || el.panel.hidden) return;
    const t = performance.now(); if (t - C.previewT < 80) return; C.previewT = t;
    const g = cv.getContext('2d'), W = cv.width, H = cv.height;
    g.clearRect(0, 0, W, H);
    if (C.video && C.video.readyState >= 2) { g.save(); g.translate(W, 0); g.scale(-1, 1); g.globalAlpha = 0.5; g.drawImage(C.video, 0, 0, W, H); g.restore(); }
    for (const s of C.hands) {
      const prim = s === C.primary, col = prim ? (C.pinch.down ? '#ffb800' : '#ff2e93') : '#19f2ff';
      g.strokeStyle = col; g.fillStyle = col; g.lineWidth = prim ? 1.6 : 1;
      g.beginPath();
      for (const [a, b] of BONES) { g.moveTo(W - s.kp[a].x / vw * W, s.kp[a].y / vh * H); g.lineTo(W - s.kp[b].x / vw * W, s.kp[b].y / vh * H); }
      g.stroke();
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
    document.addEventListener('visibilitychange', () => { if (document.hidden) releasePointer(); });
    if (qs.get('cam') === '1') {
      const go = () => { window.removeEventListener('pointerdown', go, true); start(); };
      window.addEventListener('pointerdown', go, true);          /* the first click is the user gesture the browser wants */
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();

  window.NF_CAMERA = {
    start, stop, toggle,
    get on() { return C.on; },
    state: () => ({ on: C.on, loading: C.loading, err: C.err, hands: C.hands.length, visible: visible(), pinch: C.pinch.down, span: C.span, detMs: Math.round(C.detMs), detections: C.dets, events: { ...C.events }, savedDist: C.savedDist }),
    /* tests: feed landmark data as if it came from the model (video size 640x480) */
    _feed: (hands, vw = 640, vh = 480) => ingest(hands, vw, vh),
    _mute: v => { C.mute = !!v; },
    _model: () => C.model,
    _summarize: summarize
  };
})();
