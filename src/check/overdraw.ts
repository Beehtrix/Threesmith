/**
 * Overdraw of the frame: how many surfaces lie on each pixel. One extra pass with the scene's own renderer draws every
 * mesh and line with an additive material and the depth test off (each surface adds 1 to the pixel), and the pixels
 * are read back at full size. That is the depth complexity: what the GPU shades when the draw order does not save it
 * (transparent surfaces always, opaque ones when they are drawn back to front). Per object the same pass with only
 * that object gives its fill: how many screens of pixels it covers, all layers counted.
 */

export interface OverdrawObject {
  name: string;
  /** Pixels it fills over all its layers, in screens (1 = every pixel once). */
  fill: number;
  /** Share of the screen it covers at all, 0..1. */
  covers: number;
  /** Most layers of its own on one pixel. */
  max: number;
  meshes: number;
}

export interface OverdrawReport {
  found: boolean;
  why?: string;
  width: number;
  height: number;
  /** Mean layers per pixel of the whole frame. */
  avg: number;
  /** Mean layers per pixel where something is drawn. */
  avgCovered: number;
  /** Most layers on one pixel (255 means 255 or more). */
  max: number;
  /** Share of the frame with nothing drawn, 0..1. */
  empty: number;
  /** The N of `over`. */
  n: number;
  /** Share of the frame with more than N layers, 0..1. */
  over: number;
  /** Share of the frame with at least 2, 4 and 8 layers. */
  atLeast: { 2: number; 4: number; 8: number };
  /** The objects that fill the most pixels, the worst first. */
  objects: OverdrawObject[];
  /** Objects not measured one by one (over the limit). */
  skipped: number;
  /** Drawn things the pass leaves out. */
  uncounted: { points: number; sprites: number; batched: number };
}

export const EMPTY_OVERDRAW: OverdrawReport = { found: false, width: 0, height: 0, avg: 0, avgCovered: 0, max: 0, empty: 1, n: 4, over: 0, atLeast: { 2: 0, 4: 0, 8: 0 }, objects: [], skipped: 0, uncounted: { points: 0, sprites: 0, batched: 0 } };

/** In the page: the additive pass. Plain JS, no three import: the counting material is built from the page's own Material class. */
export function overdrawEval(n: number, maxObjects: number): string {
  return `(() => {
  const out = ${JSON.stringify({ ...EMPTY_OVERDRAW, n })};
  const ts = window.__tsScene;
  if (!ts) { out.why = 'no three.js scene was announced on this page'; return out; }
  const first = (list) => { for (const r of list) { const o = r.deref(); if (o) return o; } return null; };
  const last = ts.last;
  const scene = (last && last.scene) || first(ts.scenes);
  const renderer = (last && last.renderer) || first(ts.renderers);
  let camera = last && last.camera;
  if (scene && !camera) scene.traverse((o) => { if (!camera && o.isCamera) camera = o; });
  if (!scene || !renderer || !camera) { out.why = !scene ? 'no scene' : !renderer ? 'no renderer' : 'no camera'; return out; }
  if (!renderer.isWebGLRenderer || typeof renderer.getContext !== 'function') { out.why = 'overdraw is measured with WebGLRenderer only (this page uses ' + ((renderer.constructor && renderer.constructor.name) || 'another renderer') + ')'; return out; }
  const gl = renderer.getContext();
  const shown = (o) => { let x = o; while (x) { if (!x.visible) return false; x = x.parent; } return true; };
  const pathOf = (o) => { const p = []; let x = o; while (x && x !== scene) { p.unshift(x.name || x.type); x = x.parent; } return p.join(' > '); };
  const drawables = [];
  const left = [];
  scene.traverse((o) => {
    if (!shown(o)) return;
    if (o.isPoints) { out.uncounted.points++; left.push(o); }
    else if (o.isSprite) { out.uncounted.sprites++; left.push(o); }
    else if (o.isBatchedMesh) { out.uncounted.batched++; left.push(o); }
    else if ((o.isMesh || o.isLine) && o.material) drawables.push(o);
  });
  out.found = true;
  const W = gl.drawingBufferWidth, H = gl.drawingBufferHeight, N = W * H;
  out.width = W; out.height = H;
  if (!drawables.length || !N) return out;
  // the page's own Material class: the topmost class with setValues
  const sample = Array.isArray(drawables[0].material) ? drawables[0].material[0] : drawables[0].material;
  let Base = sample.constructor;
  for (;;) { const P = Object.getPrototypeOf(Base); if (P && P.prototype && typeof P.prototype.setValues === 'function') Base = P; else break; }
  const vertexShader = '#include <common>\\n#include <morphtarget_pars_vertex>\\n#include <skinning_pars_vertex>\\nvoid main() {\\n#include <begin_vertex>\\n#include <morphtarget_vertex>\\n#include <skinbase_vertex>\\n#include <skinning_vertex>\\n#include <project_vertex>\\n}';
  const fragmentShader = 'void main() { gl_FragColor = vec4(1.2 / 255.0, 0.0, 0.0, 1.0); }';
  const make = (side) => {
    const m = new Base();
    Object.assign(m, { isShaderMaterial: true, type: 'ShaderMaterial', name: 'threesmith-overdraw', defines: {}, uniforms: {}, uniformsGroups: [], vertexShader, fragmentShader,
      linewidth: 1, wireframe: false, wireframeLinewidth: 1, fog: false, lights: false, clipping: false, forceSinglePass: true,
      extensions: { clipCullDistance: false, multiDraw: false }, defaultAttributeValues: { color: [1, 1, 1], uv: [0, 0], uv1: [0, 0] }, index0AttributeName: undefined, uniformsNeedUpdate: false, glslVersion: null,
      blending: 2, transparent: true, depthTest: false, depthWrite: false, side, toneMapped: false });
    return m;
  };
  const mats = [make(0), make(1), make(2)];
  // the others are hidden with an invisible material, not Object3D.visible: three skips the subtree of an invisible
  // object, so a mesh nested under another drawable would never be drawn on its own
  const none = make(0); none.visible = false; mats.push(none);
  const sideOf = (m) => { const list = Array.isArray(m) ? m : [m]; let s = -1; for (const x of list) { const v = x && typeof x.side === 'number' ? x.side : 0; s = s < 0 ? v : s === v ? s : 2; } return s < 0 ? 0 : s; };
  // whole objects, as in three_look: the first named ancestor that does not hold everything
  const counts = new Map();
  for (const d of drawables) { let x = d; while (x && x !== scene) { counts.set(x, (counts.get(x) || 0) + 1); x = x.parent; } }
  const limit = Math.max(1, drawables.length - 1);
  const units = new Map();
  for (const o of drawables) {
    const chain = []; let x = o; while (x && x !== scene) { chain.unshift(x); x = x.parent; }
    let u = chain.find((c) => c.name && counts.get(c) <= limit);
    if (!u) { u = o; for (let i = chain.length - 1; i >= 0; i--) if (chain[i].name) { u = chain[i]; break; } }
    if (!units.has(u.uuid)) units.set(u.uuid, { name: u.name || pathOf(u), meshes: [] });
    units.get(u.uuid).meshes.push(o);
  }
  const saved = { materials: new Map(drawables.map((d) => [d, d.material])), visible: new Map([...drawables, ...left].map((d) => [d, d.visible])),
    background: scene.background, override: scene.overrideMaterial, target: renderer.getRenderTarget(), autoClear: renderer.autoClear, alpha: renderer.getClearAlpha(),
    shadow: renderer.shadowMap ? renderer.shadowMap.autoUpdate : undefined, color: null };
  renderer.getClearColor({ copy(c) { saved.color = c.clone(); return this; } });
  const buf = new Uint8Array(N * 4);
  const pass = () => { renderer.render(scene, camera); gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, buf); };
  const r3 = (v) => Math.round(v * 1000) / 1000;
  try {
    for (const d of drawables) d.material = mats[sideOf(saved.materials.get(d))];
    for (const o of left) o.visible = false;
    scene.background = null; scene.overrideMaterial = null;
    renderer.setRenderTarget(null); renderer.autoClear = true; renderer.setClearColor(0x000000, 1);
    if (renderer.shadowMap) renderer.shadowMap.autoUpdate = false;
    pass();
    let sum = 0, covered = 0, max = 0, over = 0, a2 = 0, a4 = 0, a8 = 0;
    for (let i = 0; i < N * 4; i += 4) { const v = buf[i]; if (!v) continue; covered++; sum += v; if (v > max) max = v; if (v > ${n}) over++; if (v >= 2) { a2++; if (v >= 4) { a4++; if (v >= 8) a8++; } } }
    out.avg = r3(sum / N); out.avgCovered = covered ? r3(sum / covered) : 0; out.max = max; out.empty = r3(1 - covered / N); out.over = r3(over / N);
    out.atLeast = { 2: r3(a2 / N), 4: r3(a4 / N), 8: r3(a8 / N) };
    const radius = (m) => { const geo = m.geometry; if (!geo) return 1; if (!geo.boundingSphere && geo.computeBoundingSphere) geo.computeBoundingSphere(); const e = m.matrixWorld.elements; const s = Math.max(Math.hypot(e[0], e[1], e[2]), Math.hypot(e[4], e[5], e[6]), Math.hypot(e[8], e[9], e[10])); return ((geo.boundingSphere && geo.boundingSphere.radius) || 0) * s; };
    let list = [...units.values()];
    list.forEach((u) => { u.size = Math.max(...u.meshes.map(radius)); });
    list.sort((a, b) => b.size - a.size || (a.name < b.name ? -1 : 1));
    out.skipped = Math.max(0, list.length - ${maxObjects});
    list = list.slice(0, ${maxObjects});
    const seen = new Map();
    for (const u of list) { const k = seen.get(u.name) || 0; seen.set(u.name, k + 1); if (k) u.name = u.name + ' #' + (k + 1); }
    if (list.length > 1 || out.skipped) {
      for (const u of list) {
        for (const d of drawables) d.material = none;
        for (const m of u.meshes) m.material = mats[sideOf(saved.materials.get(m))];
        pass();
        let s = 0, c = 0, mx = 0;
        for (let i = 0; i < N * 4; i += 4) { const v = buf[i]; if (v) { c++; s += v; if (v > mx) mx = v; } }
        if (c) out.objects.push({ name: u.name, fill: r3(s / N), covers: r3(c / N), max: mx, meshes: u.meshes.length });
      }
    } else if (list.length && covered) out.objects.push({ name: list[0].name, fill: r3(sum / N), covers: r3(covered / N), max, meshes: list[0].meshes.length });
    out.objects.sort((a, b) => b.fill - a.fill || (a.name < b.name ? -1 : 1));
  } finally {
    for (const [d, m] of saved.materials) d.material = m;
    for (const [d, v] of saved.visible) d.visible = v;
    scene.background = saved.background; scene.overrideMaterial = saved.override;
    renderer.setRenderTarget(saved.target); renderer.autoClear = saved.autoClear;
    if (saved.color) renderer.setClearColor(saved.color, saved.alpha);
    if (renderer.shadowMap && saved.shadow !== undefined) renderer.shadowMap.autoUpdate = saved.shadow;
    for (const m of mats) m.dispose();
    try { renderer.render(scene, camera); } catch (e) { /* the app renders the next frame anyway */ }
  }
  return out;
})()`;
}

const pct = (v: number): string => `${v >= 0.1 ? Math.round(v * 100) : Math.round(v * 1000) / 10}%`;

export interface OverdrawVerdict {
  severity: "warn" | "info";
  kind: string;
  message: string;
}

/** What to tell about the numbers. A warning does not fail the look. */
export function overdrawVerdicts(r: OverdrawReport): OverdrawVerdict[] {
  if (!r.found) return [{ severity: "info", kind: "overdraw", message: `Overdraw not measured: ${r.why ?? "no scene"}.` }];
  const out: OverdrawVerdict[] = [];
  const worst = r.objects[0];
  if (r.avg > 3) {
    out.push({
      severity: "warn",
      kind: "overdraw",
      message: `On average ${r.avg} surfaces lie on every pixel (${pct(r.over)} of the frame has more than ${r.n}): fill rate is what a phone GPU runs out of first.${worst ? ` ${worst.name} alone fills ${worst.fill} screen(s).` : ""} Fewer stacked transparent layers and particles, smaller quads, opaque materials where the alpha is not needed (they are drawn front to back and the depth test skips what is hidden).`,
    });
  }
  if (r.max >= 255) out.push({ severity: "info", kind: "overdraw-max", message: "At least one pixel has 255 or more layers (the counter is full there)." });
  const left = r.uncounted;
  if (left.points || left.sprites || left.batched) out.push({ severity: "info", kind: "overdraw-uncounted", message: `Not in the numbers: ${[left.points ? `${left.points} Points` : "", left.sprites ? `${left.sprites} Sprite(s)` : "", left.batched ? `${left.batched} BatchedMesh` : ""].filter(Boolean).join(", ")}.` });
  return out;
}

/** "overdraw avg <= 2.5", "overdraw max <= 12", "overdraw over <= 20%" (the share above N). */
export function judgeOverdraw(r: OverdrawReport | undefined, text: string): { text: string; ok: boolean; value: string } {
  const t = text.trim();
  const m = /^overdraw\s+(avg|max|over)\s*(>=|<=|>|<|==)\s*([\d.]+)\s*(%?)$/i.exec(t);
  if (!m) return { text: t, ok: false, value: 'unknown claim; use "overdraw avg <= 2.5", "overdraw max <= 12" or "overdraw over <= 20%"' };
  if (!r?.found) return { text: t, ok: false, value: `not measured: ${r?.why ?? "no scene"}` };
  const what = m[1]!.toLowerCase();
  const limit = Number(m[3]);
  if (what === "over" && !m[4]) return { text: t, ok: false, value: 'the share needs a %: "overdraw over <= 20%"' };
  const actual = what === "avg" ? r.avg : what === "max" ? r.max : r.over * 100;
  const op = m[2]!;
  const ok = op === ">=" ? actual >= limit : op === ">" ? actual > limit : op === "<=" ? actual <= limit : op === "<" ? actual < limit : Math.abs(actual - limit) < 1e-9;
  return { text: t, ok, value: what === "over" ? `${pct(r.over)} of the frame above ${r.n} layers` : what === "avg" ? `avg ${r.avg} layers` : `max ${r.max} layers` };
}

export function formatOverdraw(r: OverdrawReport, opts: { maxObjects?: number } = {}): string[] {
  if (!r.found) return [`Overdraw: not measured (${r.why ?? "no scene"}).`];
  const cap = opts.maxObjects ?? 5;
  const out = [`Overdraw ${r.width}x${r.height}: ${r.avg} layers per pixel on average (${r.avgCovered} where something is drawn), max ${r.max}${r.max >= 255 ? "+" : ""}; ${pct(r.over)} of the frame above ${r.n} layers (>=2: ${pct(r.atLeast[2])}, >=4: ${pct(r.atLeast[4])}, >=8: ${pct(r.atLeast[8])}), ${pct(r.empty)} empty.`];
  if (r.objects.length) {
    out.push("Most pixels filled (screens, all layers; share of the frame covered; most layers on one pixel):");
    for (const o of r.objects.slice(0, cap)) out.push(`  ${o.name}: ${o.fill} screens, covers ${pct(o.covers)}, max ${o.max}${o.meshes > 1 ? ` (${o.meshes} meshes)` : ""}`);
    if (r.objects.length > cap) out.push(`  +${r.objects.length - cap} more`);
  }
  if (r.skipped) out.push(`  ${r.skipped} smaller object(s) were not measured one by one.`);
  out.push("Layers are counted with the depth test off (depth complexity): transparent surfaces cost all of them, opaque ones as many as the draw order lets through.");
  return out;
}
