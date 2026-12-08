import { settle } from "./clock.js";
import type { Issue } from "./check.js";
import type { PageOptions } from "./page.js";
import { openRunPage, runSteps } from "./play.js";
import { waitFrames, type PlayStep } from "./steps.js";
import { formatIssues } from "./util.js";

/**
 * The draw calls of one frame, in order: which three object each one draws, with which material and program, how much
 * geometry, into which target, and which GL state changed in front of it. The WebGL calls of one animation frame are
 * recorded on the context (draws, state setters, uniform uploads), and three's renderBufferDirect says which object a
 * draw belongs to, so the shadow passes and every render() of the frame are in it. The text is compact, capped and
 * paged; the hints name what can be instanced or merged, and state that was set to the value it already had.
 */

export interface TraceDraw {
  /** Index in the frame, from 1. */
  n: number;
  /** "screen", or "rt3 1024x1024" for a render target. */
  target: string;
  /** "shadow" for a draw of a shadow map pass. */
  pass?: string;
  object: string;
  type: string;
  material: string;
  /** three's program: id and shader type. */
  program: string;
  mode: string;
  /** Vertices (or indices) drawn, per instance. */
  count: number;
  instances: number;
  triangles: number;
  /** GL state set to a new value since the draw before. */
  changes: string[];
  /** Uniform uploads since the draw before. */
  uniforms: number;
  /** Ids to group by; not printed. */
  geometryId: number;
  materialId: number;
  /** Skinned or morphed: cannot be merged or instanced as is. */
  dynamic?: boolean;
}

export interface TraceRaw {
  found: boolean;
  why?: string;
  /** How the frame was taken: "frame" (one animation frame of the app) or "render" (one renderer.render call). */
  how?: "frame" | "render";
  draws: TraceDraw[];
  /** Draws in the frame; more than draws.length when the recorder's cap was hit. */
  total: number;
  /** State calls that set the value already set, by GL function. */
  redundant: Record<string, number>;
  /** State calls that changed something, by GL function. */
  changed: Record<string, number>;
  uniforms: number;
  /** Buffer and texture uploads in the frame. */
  uploads: number;
}

export interface TraceHint {
  kind: "instance" | "merge" | "program-switches" | "redundant-state" | "uploads" | "shadow";
  message: string;
}

export interface TraceSummary {
  draws: number;
  triangles: number;
  programs: number;
  materials: number;
  geometries: number;
  targets: number;
  programSwitches: number;
  stateChanges: number;
  redundantCalls: number;
  uniforms: number;
  uploads: number;
}

export interface TraceResult {
  ok: boolean;
  url: string;
  found: boolean;
  why?: string;
  how?: "frame" | "render";
  summary: TraceSummary;
  hints: TraceHint[];
  /** The page of draws asked for. */
  draws: TraceDraw[];
  offset: number;
  limit: number;
  /** Draws recorded (the recorder keeps at most RECORD_CAP). */
  recorded: number;
  redundant: Record<string, number>;
  issues: Issue[];
}

export interface TraceOptions extends PageOptions {
  /** ms to let the scene start (default 1000). */
  wait?: number;
  steps?: PlayStep[];
  /** First draw to list, from 0 (default 0). */
  offset?: number;
  /** Draws to list (default 40, at most 200). */
  limit?: number;
}

export const RECORD_CAP = 4000;

/** In the page: starts recording at the next animation frame and stops at the one after. */
export const TRACE_ARM = `(() => {
  const api = window.__threesmith, run = window.__tsRun;
  const renderer = api && api.renderer;
  const T = (window.__tsTrace = { found: false, on: false, done: false, how: null, draws: [], total: 0, redundant: {}, changed: {}, uniforms: 0, uploads: 0, restore: () => {} });
  if (!renderer) { T.why = 'no three.js renderer was announced on this page'; T.done = true; return false; }
  if (!renderer.isWebGLRenderer || typeof renderer.getContext !== 'function') { T.why = 'the draw trace reads WebGL calls: this page draws with ' + ((renderer.constructor && renderer.constructor.name) || 'another renderer'); T.done = true; return false; }
  const gl = renderer.getContext();
  T.found = true;
  const ids = new WeakMap(); let nextId = 1;
  const idOf = (o) => { if (o === null || o === undefined) return 0; let i = ids.get(o); if (!i) { i = nextId++; ids.set(o, i); } return i; };
  const key = (a) => { let s = ''; for (let i = 0; i < a.length; i++) { const v = a[i]; s += (v !== null && typeof v === 'object' ? '#' + idOf(v) : String(v)) + ','; } return s; };
  const state = new Map();
  let pending = new Set(), uniforms = 0, cur = null, fb = 0, unit = 0, view = '';
  const wrapped = [];
  const wrap = (name, fn) => { const orig = gl[name]; if (typeof orig !== 'function') return; const own = Object.prototype.hasOwnProperty.call(gl, name); gl[name] = fn(orig); wrapped.push([name, own, orig]); };
  const setter = (name, label, slot) => wrap(name, (orig) => function () {
    if (T.on) {
      if (name === 'activeTexture') unit = arguments[0];
      const k = slot ? slot(arguments) : name;
      const v = key(arguments);
      if (state.get(k) === v) T.redundant[name] = (T.redundant[name] || 0) + 1;
      else { state.set(k, v); T.changed[name] = (T.changed[name] || 0) + 1; pending.add(label); }
      if (name === 'bindFramebuffer') fb = idOf(arguments[1]);
      if (name === 'viewport') view = arguments[2] + 'x' + arguments[3];
    }
    return orig.apply(this, arguments);
  });
  setter('useProgram', 'program');
  setter('bindFramebuffer', 'target', (a) => 'fb' + a[0]);
  setter('bindVertexArray', 'vao');
  setter('enable', 'enable', (a) => 'cap' + a[0]);
  setter('disable', 'enable', (a) => 'cap' + a[0]);
  setter('blendFunc', 'blend'); setter('blendFuncSeparate', 'blend'); setter('blendEquation', 'blend'); setter('blendEquationSeparate', 'blend'); setter('blendColor', 'blend');
  setter('depthFunc', 'depth'); setter('depthMask', 'depth');
  setter('cullFace', 'cull'); setter('frontFace', 'cull');
  setter('colorMask', 'colorMask'); setter('viewport', 'viewport'); setter('scissor', 'scissor');
  setter('stencilFunc', 'stencil'); setter('stencilOp', 'stencil'); setter('stencilMask', 'stencil');
  setter('polygonOffset', 'polygonOffset'); setter('lineWidth', 'lineWidth');
  setter('activeTexture', 'textureUnit');
  setter('bindTexture', 'texture', (a) => 'tex' + unit + ':' + a[0]);
  // enable and disable share a slot per capability, so the value must say which one it was
  for (const [name, on] of [['enable', '1'], ['disable', '0']]) {
    const w = wrapped.find((x) => x[0] === name); if (!w) continue;
    const orig = w[2];
    gl[name] = function (cap) {
      if (T.on) { const k = 'cap' + cap; if (state.get(k) === on) T.redundant[name] = (T.redundant[name] || 0) + 1; else { state.set(k, on); T.changed[name] = (T.changed[name] || 0) + 1; pending.add('enable'); } }
      return orig.apply(this, arguments);
    };
  }
  const proto = Object.getPrototypeOf(gl);
  for (const name of Object.getOwnPropertyNames(proto)) {
    if (/^uniform(?:[1234][fiu]|Matrix)/.test(name)) wrap(name, (orig) => function () { if (T.on) { uniforms++; T.uniforms++; } return orig.apply(this, arguments); });
    else if (/^(?:bufferData|bufferSubData|texImage2D|texSubImage2D|texImage3D|texSubImage3D|compressedTexImage2D|compressedTexSubImage2D)$/.test(name)) wrap(name, (orig) => function () { if (T.on) T.uploads++; return orig.apply(this, arguments); });
  }
  const MODES = ['points', 'lines', 'line loop', 'line strip', 'triangles', 'triangle strip', 'triangle fan'];
  const tris = (mode, count) => mode === 4 ? Math.floor(count / 3) : (mode === 5 || mode === 6) ? Math.max(0, count - 2) : 0;
  const nameOf = (o) => { if (!o) return ''; if (o.name) return o.name; const p = []; let x = o; while (x && x.parent) { p.unshift(x.name || x.type); x = x.parent; } return p.slice(-3).join(' > ') || o.type || ''; };
  const draw = (mode, count, instances) => {
    T.total++;
    if (T.draws.length < ${RECORD_CAP}) {
      const o = cur && cur.object, m = cur && cur.material, g = cur && cur.geometry;
      let prog = '';
      try { const p = m && renderer.properties.get(m).currentProgram; if (p) prog = p.id + ' ' + (p.type || p.name); } catch (e) { prog = ''; }
      T.draws.push({ n: T.total, target: fb ? 'rt' + fb + (view ? ' ' + view : '') : 'screen', ...(cur && cur.shadow ? { pass: 'shadow' } : {}),
        object: nameOf(o), type: o ? o.type : '(not a three draw)', material: m ? (m.type + (m.name ? ' "' + m.name + '"' : '')) : '', program: prog,
        mode: MODES[mode] || String(mode), count, instances, triangles: tris(mode, count) * instances, changes: [...pending].sort(), uniforms,
        geometryId: g ? g.id : 0, materialId: m ? m.id : 0, ...(o && (o.isSkinnedMesh || (g && g.morphAttributes && Object.keys(g.morphAttributes).length)) ? { dynamic: true } : {}) });
    }
    pending = new Set(); uniforms = 0;
  };
  wrap('drawArrays', (orig) => function (mode, first, count) { if (T.on) draw(mode, count, 1); return orig.apply(this, arguments); });
  wrap('drawElements', (orig) => function (mode, count) { if (T.on) draw(mode, count, 1); return orig.apply(this, arguments); });
  wrap('drawRangeElements', (orig) => function (mode, s, e, count) { if (T.on) draw(mode, count, 1); return orig.apply(this, arguments); });
  wrap('drawArraysInstanced', (orig) => function (mode, first, count, n) { if (T.on) draw(mode, count, n); return orig.apply(this, arguments); });
  wrap('drawElementsInstanced', (orig) => function (mode, count, type, offset, n) { if (T.on) draw(mode, count, n); return orig.apply(this, arguments); });
  const rbd = renderer.renderBufferDirect;
  const ownRbd = Object.prototype.hasOwnProperty.call(renderer, 'renderBufferDirect');
  if (typeof rbd === 'function') renderer.renderBufferDirect = function (camera, scene, geometry, material, object) {
    const before = cur;
    cur = { object, material, geometry, shadow: scene === null };
    try { return rbd.apply(this, arguments); } finally { cur = before; }
  };
  T.restore = () => {
    for (const [name, own, orig] of wrapped) { if (own) gl[name] = orig; else delete gl[name]; }
    if (typeof rbd === 'function') { if (ownRbd) renderer.renderBufferDirect = rbd; else delete renderer.renderBufferDirect; }
  };
  const prev = run.tick;
  let armed = false;
  run.tick = () => {
    if (prev) prev();
    if (!armed) { armed = true; T.on = true; T.how = 'frame'; }
    else { T.on = false; T.done = true; run.tick = prev; }
  };
  T.unhook = () => { if (!T.done) { T.on = false; run.tick = prev; } };
  return true;
})()`;

/** In the page: stops, falls back to one explicit render when no frame ran, restores the context and returns the record. */
export const TRACE_COLLECT = `(() => {
  const T = window.__tsTrace;
  if (!T) return { found: false, why: 'the trace was not started', draws: [], total: 0, redundant: {}, changed: {}, uniforms: 0, uploads: 0 };
  if (T.found) {
    T.unhook();
    if (!T.total) {
      // nothing drew in an animation frame: the page renders on demand, so draw the last scene once
      const api = window.__threesmith;
      const r = api.renderer, s = api.scene, c = api.camera;
      if (r && s && c) { T.on = true; T.how = 'render'; try { r.render(s, c); } catch (e) { T.why = String((e && e.message) || e); } T.on = false; }
    }
    T.restore();
  }
  const out = { found: T.found, why: T.why, how: T.how || undefined, draws: T.draws, total: T.total, redundant: T.redundant, changed: T.changed, uniforms: T.uniforms, uploads: T.uploads };
  delete window.__tsTrace;
  return out;
})()`;

const sum = (o: Record<string, number>): number => Object.values(o).reduce((a, b) => a + b, 0);

/** The numbers and the hints of a recorded frame. Pure: tested without a browser. */
export function analyzeTrace(raw: TraceRaw): { summary: TraceSummary; hints: TraceHint[] } {
  const d = raw.draws;
  const programs = new Set(d.map((x) => x.program).filter(Boolean));
  let switches = 0;
  let last = "";
  for (const x of d) {
    if (x.program && x.program !== last) {
      if (last) switches++;
      last = x.program;
    }
  }
  const summary: TraceSummary = {
    draws: raw.total,
    triangles: d.reduce((a, x) => a + x.triangles, 0),
    programs: programs.size,
    materials: new Set(d.map((x) => x.materialId).filter(Boolean)).size,
    geometries: new Set(d.map((x) => x.geometryId).filter(Boolean)).size,
    targets: new Set(d.map((x) => x.target)).size,
    programSwitches: switches,
    stateChanges: sum(raw.changed),
    redundantCalls: sum(raw.redundant),
    uniforms: raw.uniforms,
    uploads: raw.uploads,
  };
  const hints: TraceHint[] = [];
  const lit = d.filter((x) => !x.pass && x.geometryId && x.materialId);
  // the same geometry with the same material, drawn again and again
  const pairs = new Map<string, TraceDraw[]>();
  for (const x of lit) {
    if (x.instances > 1 || x.dynamic) continue;
    const k = `${x.target}|${x.geometryId}|${x.materialId}`;
    pairs.set(k, [...(pairs.get(k) ?? []), x]);
  }
  const instanced = new Set<TraceDraw>();
  const repeats = [...pairs.values()].filter((g) => new Set(g.map((x) => x.object)).size >= 3 || g.length >= 5).sort((a, b) => b.length - a.length || a[0]!.n - b[0]!.n);
  for (const g of repeats.slice(0, 4)) {
    for (const x of g) instanced.add(x);
    hints.push({ kind: "instance", message: `${g.length} draws use the same geometry and ${g[0]!.material} (${g.slice(0, 3).map((x) => `#${x.n} ${x.object}`).join(", ")}${g.length > 3 ? ", ..." : ""}): one InstancedMesh draws them in 1 call (${g.length - 1} fewer).` });
  }
  for (const g of repeats.slice(4)) for (const x of g) instanced.add(x);
  if (repeats.length > 4) hints.push({ kind: "instance", message: `+${repeats.length - 4} more geometry + material pair(s) drawn 3 times or more.` });
  // one material on many different geometries
  const byMaterial = new Map<string, TraceDraw[]>();
  for (const x of lit) {
    if (x.instances > 1 || x.dynamic || instanced.has(x)) continue;
    const k = `${x.target}|${x.materialId}`;
    byMaterial.set(k, [...(byMaterial.get(k) ?? []), x]);
  }
  const merges = [...byMaterial.values()].filter((g) => new Set(g.map((x) => x.geometryId)).size >= 4).sort((a, b) => b.length - a.length || a[0]!.n - b[0]!.n);
  for (const g of merges.slice(0, 3)) {
    hints.push({ kind: "merge", message: `${g.length} draws share ${g[0]!.material} with different geometries (${g.slice(0, 3).map((x) => `#${x.n} ${x.object}`).join(", ")}${g.length > 3 ? ", ..." : ""}): the ones that never move can be one geometry (BufferGeometryUtils.mergeGeometries) or a BatchedMesh, 1 call instead of ${g.length}.` });
  }
  if (programs.size > 1 && switches > (programs.size - 1) * 2 && switches >= 6) {
    hints.push({ kind: "program-switches", message: `The program changed ${switches} times for ${programs.size} programs: draws with the same material are not next to each other (transparent objects are sorted by depth; opaque ones only when renderOrder or sortObjects is changed). Fewer distinct materials, or the same renderOrder for objects that share one.` });
  }
  if (summary.redundantCalls > 0) {
    const top = Object.entries(raw.redundant).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 4).map(([k, v]) => `${k} x${v}`);
    hints.push({ kind: "redundant-state", message: `${summary.redundantCalls} GL state call(s) set the value that was already set (${top.join(", ")}): code beside three's state cache (raw gl calls, renderer.resetState() every frame, a library that draws on the same context).` });
  }
  if (raw.uploads > 0) hints.push({ kind: "uploads", message: `${raw.uploads} buffer or texture upload(s) in this frame: fine on a first frame or for a dynamic attribute; every frame it means needsUpdate is set on data that does not change.` });
  const shadow = d.filter((x) => x.pass === "shadow");
  if (shadow.length) hints.push({ kind: "shadow", message: `${shadow.length} of the ${raw.total} draws are shadow map passes into ${new Set(shadow.map((x) => x.target)).size} map(s): castShadow only on what needs it, and shadowMap.autoUpdate = false for a scene that stands still.` });
  return { summary, hints };
}

export async function trace(opts: TraceOptions): Promise<TraceResult> {
  const offset = Math.max(0, Math.round(opts.offset ?? 0));
  const limit = Math.max(1, Math.min(200, Math.round(opts.limit ?? 40)));
  const o = await openRunPage(opts);
  let raw: TraceRaw = { found: false, why: "the page did not load", draws: [], total: 0, redundant: {}, changed: {}, uniforms: 0, uploads: 0 };
  try {
    if (o.loaded) {
      await settle(o.page, opts.wait ?? 1000);
      const steps = await runSteps(o, opts.steps ?? []);
      if (steps.every((s) => s.ok)) {
        const armed = (await o.page.evaluate(TRACE_ARM)) as boolean;
        if (armed) {
          // two frame starts: the first turns the recorder on, the second off
          for (let i = 0; i < 3; i++) {
            await waitFrames(o.page, 2).catch(() => undefined);
            if (await o.page.evaluate("!!(window.__tsTrace && window.__tsTrace.done)")) break;
          }
        }
        raw = (await o.page.evaluate(TRACE_COLLECT)) as TraceRaw;
      } else raw.why = "a step failed";
    }
  } finally {
    await o.close();
  }
  const { summary, hints } = analyzeTrace(raw);
  const errors = o.issues.filter((i) => i.severity === "error");
  return {
    ok: raw.found && raw.total > 0 && !errors.length,
    url: o.url,
    found: raw.found,
    ...(raw.why ? { why: raw.why } : {}),
    ...(raw.how ? { how: raw.how } : {}),
    summary,
    hints,
    draws: raw.draws.slice(offset, offset + limit),
    offset,
    limit,
    recorded: raw.draws.length,
    redundant: raw.redundant,
    issues: o.issues,
  };
}

export function formatTrace(r: TraceResult): string {
  const s = r.summary;
  const out = [`Threesmith draw trace: ${r.ok ? "OK" : "FAIL"} – ${r.url}`];
  if (!r.found) {
    out.push(`No trace: ${r.why ?? "no renderer"}.`);
    out.push(...formatIssues(r.issues));
    return out.join("\n");
  }
  out.push(
    `one ${r.how === "render" ? "renderer.render() call (the page renders on demand)" : "animation frame"}: ${s.draws} draw(s), ${s.triangles} triangles, ${s.programs} program(s), ${s.materials} material(s), ${s.geometries} geometr${s.geometries === 1 ? "y" : "ies"}, ${s.targets} target(s); program changed ${s.programSwitches}x, ${s.stateChanges} state change(s), ${s.redundantCalls} redundant, ${s.uniforms} uniform upload(s), ${s.uploads} buffer/texture upload(s)`,
  );
  if (!s.draws) out.push(`Nothing was drawn${r.why ? `: ${r.why}` : " in the frame: the scene is empty, or nothing called render()"}.`);
  for (const h of r.hints) out.push(`▲ [${h.kind}] ${h.message}`);
  if (r.draws.length) out.push("#  [target] object · material · program · geometry · state set before the draw");
  for (const d of r.draws) {
    const geo = d.mode === "triangles" ? `${d.triangles} tris` : `${d.count} ${d.mode === "points" ? "points" : `vertices (${d.mode})`}`;
    out.push(
      `${d.n} [${d.target}${d.pass ? ` ${d.pass}` : ""}] ${d.type}${d.object && d.object !== d.type ? ` "${d.object}"` : ""} · ${d.material || "-"} · ${d.program ? `prog ${d.program}` : "-"} · ${geo}${d.instances > 1 ? ` x${d.instances} instances` : ""} · ${d.changes.length ? d.changes.map((c) => `+${c}`).join(" ") : "no state change"}${d.uniforms ? ` · ${d.uniforms} uniforms` : ""}`,
    );
  }
  const end = r.offset + r.draws.length;
  if (end < r.recorded) out.push(`draws ${r.offset + 1}-${end} of ${s.draws}: offset ${end} shows the next ${Math.min(r.limit, r.recorded - end)}.`);
  else if (r.offset >= r.recorded && r.recorded) out.push(`offset ${r.offset} is past the last draw (${r.recorded} recorded).`);
  if (s.draws > r.recorded) out.push(`Only the first ${r.recorded} draws were recorded; the totals count all ${s.draws}.`);
  out.push(...formatIssues(r.issues));
  return out.join("\n");
}
