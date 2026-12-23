/* NEON FAUNA / perf
 * Small frame-time readout for finding out where a slow machine loses time. Press P (or open with ?perf=1).
 *   FPS   frames per second over the last second (the sketch is capped at 30)
 *   JS    milliseconds the sketch's draw() spends on the CPU per frame (simulation + building the frame)
 *   GAP   the rest of the frame interval: waiting for the GPU / browser compositing. If FPS is low and JS is small,
 *         the GPU (or the display) is the limit, not the code.
 *   SIM   simulated seconds per real second. 1.00 = creatures move at true speed; below 1 means slow motion.
 * It measures only; it does not change anything in the sketch.
 */
(() => {
  'use strict';
  const qs = (() => { try { return new URLSearchParams(window.location.search); } catch (_) { return new URLSearchParams(''); } })();
  let on = qs.get('perf') === '1', el = null, t0 = 0, drawMs = 0, frames = 0, lastE = null, lastT = 0, started = 0;

  function build() {
    const st = document.getElementById('stage'); if (!st) return;
    el = document.createElement('div'); el.className = 'perf-hud'; el.hidden = !on; el.setAttribute('aria-hidden', 'true');
    st.appendChild(el);
  }
  function show(v) { on = v; if (el) el.hidden = !on; }
  function report(now) {
    if (!el || !on) return;
    const dt = (now - lastT) / 1000; if (dt < 0.5) return;
    const fps = frames / dt, js = frames ? drawMs / frames : 0, gap = fps ? Math.max(0, 1000 / fps - js) : 0;
    let sim = 1;
    if (typeof elapsed !== 'undefined') { if (lastE != null) sim = (elapsed - lastE) / dt; lastE = elapsed; }
    el.textContent = `FPS ${fps.toFixed(0)} · JS ${js.toFixed(1)}ms · GAP ${gap.toFixed(1)}ms · SIM ×${sim.toFixed(2)}`;
    el.dataset.mode = fps < 12 ? 'bad' : fps < 24 ? 'warn' : 'ok';
    frames = 0; drawMs = 0; lastT = now;
  }
  function init() {
    build();
    lastT = performance.now();
    if (window.p5 && p5.prototype.registerMethod) {
      p5.prototype.registerMethod('pre', () => { t0 = performance.now(); });
      p5.prototype.registerMethod('post', () => { const n = performance.now(); drawMs += n - t0; frames++; report(n); });
    }
    window.addEventListener('keydown', e => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
      const tg = e.target && e.target.tagName;
      if (tg === 'INPUT' || tg === 'TEXTAREA' || (e.target && e.target.isContentEditable)) return;
      if (e.key === 'p' || e.key === 'P') show(!on);
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
  window.NF_PERF = { show, get on() { return on; } };
})();
