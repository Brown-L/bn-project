# NEON FAUNA Visual & Performance Policy

## Non-negotiable visual invariants

- Keep `pixelDensity(1)` or higher. Never reduce it to gain FPS.
- Keep antialiasing enabled.
- Keep the existing camera orbit, 4-leg 2-bone IK, 6-chain FABRIK antennae, floor ripples, vent, thermal-field gradient, telemetry deck, and terminal.
- **Hero vs. background individuals.** The hero specimen (`cr`) keeps the full invariant set above. Background individuals drawn by `population.js` use the same boxy silhouette and the same six multi-segment antennae (FABRIK) as the hero; the only approved simplification is the 4-leg analytic 2-bone IK and one batched `QUADS` + one `LINES` shape per individual. Do not reduce the antennae again, and do not replace the boxes with a realistic mesh.
- Preserve the creature’s blocky box silhouette. Growth may change proportions but must not replace the boxes with a realistic animal mesh.
- Keep the vent’s heat-to-cold gradient, inorganic chemical-source rings, and microbial marker rings readable against the floor.
- Keep the current palette and fonts:
  - cyan `#19F2FF` / `#33f5f4`
  - pink `#FF2E93`
  - amber `#FFB800`
  - background `#070912`
  - Orbitron, DM Mono, Noto Sans TC
- Keep all assets local. No CDN or Google Fonts.
- Do not remove `backdrop-filter` from any panel that still needs it, and do not reintroduce it without measuring.

## Box-batching rule

Use `beginShape(QUADS)` when batching box faces.

Do **not** replace box faces with `beginShape(TRIANGLES)` just to reduce draw calls. In this project it creates a visible diagonal lighting seam on the body. If a future p5 version fixes that, verify with a fixed-camera pixel comparison before changing the rule.

## Transparency and ordering

- Preserve object draw order for normal alpha blending.
- Additive particles (`blendMode(ADD)`) are order-independent and can be grouped by color/alpha.
- Do not merge transparent meshes across different depth layers without checking overlap.
- Footprints use variable alpha and stroke width; batching them needs either instancing or per-vertex alpha/width handling. Do not approximate them casually.

## Terrain

- The terrain (`terrain.js`) is a radial height field around the vent: `NF_TERRAIN.h(x, z)` is the height (positive up) and the surface is at world `y = -h`. Everything that rests on the ground must add `H(x, z)` (feet, body, footprints, shadows, rings, crystals, mats, particles that land). Never hard-code `y = 0` for ground contact.
- The cursor ray must intersect the terrain surface, not the `y = 0` plane. After any change, re-run the ray-accuracy check (projected terrain points must map back with < 1 unit error).
- Overlays on the terrain (thermal bands, zone rings, snow, pools, grid) follow the surface and sit about 1.4 units above it; keep translucent overlays on `depthMask(false)`. The terrain mesh and props are the only opaque ground geometry.
- Retained geometry is allowed here because the terrain is static. Build `p5.Geometry` by hand (p5's `buildGeometry` bakes the camera matrix in this setup) and call `fill()` before `model()`; p5 skips retained fills while no fill is active.
- `?terrain=0` must keep reproducing the flat floor. (Last verified against the pre-terrain build: 341 of ~780k pixels differ, all from the colony renderer optimisation; hero, floor, vent and HUD are identical.)
- Terrain slope does not affect movement or energy yet; if that is added, it needs its own on/off flag and a regression run of the hero numbers.

## Colony rendering cost

- Never call `fill()` / `stroke()` per vertex in immediate mode: p5 builds a p5.Color object per call. Bucket boxes by colour and set the colour once per bucket (`flushBoxes()` in `population.js`).
- Emit only the faces and edges that can face the camera; hidden faces are occluded by opaque front faces anyway.
- Static lines (grid, arena boundary, terrace rims, prop outlines, vent-centred rings) are retained `p5.Geometry` with per-vertex stroke colours, drawn with one `model()` call. Do not rebuild them vertex by vertex each frame.
- Keep the simulation stable on slow frames: frame time is capped at 0.1 s and the simulation is substepped (≤ 0.04 s); drawing and camera use the whole frame time.

## Performance policy

- The app is capped at 30 FPS. A performance change may reduce frame time, heat, drops, or input latency without increasing displayed FPS.
- Measure draw calls before and after.
- Prefer per-object batching first. Cross-object merging is a later step.
- Avoid per-frame allocations in hot loops.
- Do not add a new library or a Three.js/regl rewrite for a small optimization.

## Visual comparison checklist

Use the same viewport and state for before/after captures.

- Body: face shading, edge lines, inner amber frame, antenna joints.
- Legs: box edges, knee cubes, footprint placement.
- Vent: rings, steam color/alpha, plume shape, green/cyan microbial rings.
- Thermal field: 9 bands and 6 rings, visible temperature falloff from the vent.
- Eruption: plume density, particle brightness, ring expansion.
- Floor: grid, ripples, shadows.
- Growth: propagule/juvenile/adult body proportions, leg attachment points, antenna length; no detached hips.
- HUD/deck: panel opacity, text, fonts, button states, ecology metrics, growth stage/time, trial conditions/results.
- Terminal: command output, input, history.

A body-face pixel comparison at a fixed `elapsed` value is a useful regression test for `obox()` and `segBox()` changes.

## Smoke-test matrix

| Area | Check |
| --- | --- |
| Loading | `http://127.0.0.1:8770/index.html` and `file://` |
| Console | no errors or warnings caused by the change |
| Terminal | `sonar`, `feed gold`, `blizzard`, `acid`, `erupt`, `reset` |
| Input | mouse tracking, click, long-press, double-click |
| Layout | resize, deck open/close, mobile width, growth HUD inside right readout |
| Ecology | dynamic energy/habitat/symbiont/vital, `DRIVE` reason, growth stage/time |
| Selection | variant choice, trial condition/result record, child traits and mutation |
| Motion | reduced-motion toggle |
| Lifecycle | tab hide/show, offline estimate label, no `loop is not defined` |
| Colony | roster, click-to-follow, Esc to return, lens keys 1/2/3, wheel zoom, ×1/×2/×4, births and deaths in the log, offline population estimate |
| Terrain | `?terrain=0` identical to the flat build; cursor ray error; planted feet on the surface; no leg over-stretch; body height smooth across ramps; draw calls vs. baseline |
