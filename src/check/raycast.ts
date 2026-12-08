import type { Page } from "playwright-core";
import { round } from "./util.js";

/**
 * Raycast cost, measured while `play` runs. three has no hook for picking, so the page side wraps `raycast()` on
 * the prototype of every mesh, line, points and sprite class as objects are added to a scene (and again when
 * something replaces it later, as three-mesh-bvh's `acceleratedRaycast` does), and `intersectObject(s)` on the
 * Raycaster it first sees. Each test is timed with the real clock, also when the page runs on the deterministic
 * one. What comes back: how many casts ran, what they cost per frame, and the objects that cost the most with their
 * triangle count and whether their geometry has a BVH (`geometry.boundsTree`).
 */

export const RAYCAST_INIT = `(() => {
  const w = window;
  if (w.__tsRay) return;
  const now = (w.__tsReal && w.__tsReal.now) || performance.now.bind(performance);
  const ray = (w.__tsRay = { casts: 0, tests: 0, ms: 0, objects: new Map(), frames: new Map(), depth: 0, castMs: 0, maxCast: 0 });
  const WRAPPED = Symbol('threesmith.raycast');
  const frame = () => (w.__tsRun ? w.__tsRun.frame : 0);
  const tris = (o) => {
    const g = o.geometry;
    if (!g || !g.attributes) return 0;
    const n = g.index ? g.index.count : g.attributes.position ? g.attributes.position.count : 0;
    return Math.floor(n / 3) * (o.isInstancedMesh ? o.count || 1 : 1);
  };
  const patchCaster = (rc) => {
    let p = Object.getPrototypeOf(rc);
    while (p && !Object.prototype.hasOwnProperty.call(p, 'intersectObjects')) p = Object.getPrototypeOf(p);
    if (!p || p[WRAPPED]) return;
    p[WRAPPED] = true;
    for (const name of ['intersectObject', 'intersectObjects']) {
      const orig = p[name];
      if (typeof orig !== 'function') continue;
      p[name] = function () {
        if (ray.depth) return orig.apply(this, arguments);
        ray.depth++;
        const t = now();
        try { return orig.apply(this, arguments); }
        finally {
          ray.depth--;
          const dt = now() - t;
          ray.casts++; ray.castMs += dt; if (dt > ray.maxCast) ray.maxCast = dt;
          const f = frame(); const e = ray.frames.get(f) || { casts: 0, ms: 0 };
          e.casts++; e.ms += dt;
          if (ray.frames.size < 5000 || ray.frames.has(f)) ray.frames.set(f, e);
        }
      };
    }
    // the cast that is running now was not wrapped yet
    ray.casts++;
  };
  const wrap = (orig) => {
    const f = function (raycaster, intersects) {
      if (raycaster && !ray.casterSeen) { ray.casterSeen = true; try { patchCaster(raycaster); } catch {} }
      const t = now();
      try { return orig.apply(this, arguments); }
      finally {
        const dt = now() - t;
        ray.tests++; ray.ms += dt;
        let e = ray.objects.get(this.uuid);
        if (!e && ray.objects.size < 2000) { e = { name: String(this.name || ''), type: String(this.type || ''), tests: 0, ms: 0, max: 0, triangles: 0, bvh: false }; ray.objects.set(this.uuid, e); }
        if (e) { e.tests++; e.ms += dt; if (dt > e.max) e.max = dt; e.triangles = tris(this); e.bvh = !!(this.geometry && this.geometry.boundsTree); }
      }
    };
    f[WRAPPED] = true;
    return f;
  };
  const patchObject = (o) => {
    if (!o || !(o.isMesh || o.isLine || o.isPoints || o.isSprite)) return;
    if (Object.prototype.hasOwnProperty.call(o, 'raycast')) {
      if (typeof o.raycast === 'function' && !o.raycast[WRAPPED]) o.raycast = wrap(o.raycast);
      return;
    }
    let p = Object.getPrototypeOf(o);
    while (p && !Object.prototype.hasOwnProperty.call(p, 'raycast')) p = Object.getPrototypeOf(p);
    if (p && typeof p.raycast === 'function' && !p.raycast[WRAPPED]) p.raycast = wrap(p.raycast);
  };
  let patchedAdd = false;
  const patchAdd = (scene) => {
    if (patchedAdd) return;
    let p = Object.getPrototypeOf(scene);
    while (p && !Object.prototype.hasOwnProperty.call(p, 'add')) p = Object.getPrototypeOf(p);
    if (!p) return;
    patchedAdd = true;
    const add = p.add;
    p.add = function (child) {
      try {
        for (let i = 0; i < arguments.length; i++) { const c = arguments[i]; if (c && c.isObject3D) { patchObject(c); if (c.children && c.children.length) c.traverse(patchObject); } }
      } catch {}
      return add.apply(this, arguments);
    };
  };
  ray.sweep = () => { try { const api = w.__threesmith; if (api) for (const s of api.scenes()) s.traverse(patchObject); } catch {} };
  if (typeof w.__THREE_DEVTOOLS__ === 'undefined') w.__THREE_DEVTOOLS__ = new EventTarget();
  w.__THREE_DEVTOOLS__.addEventListener('observe', (e) => { const o = e.detail; if (o && o.isScene) patchAdd(o); });
})();`;

export interface RaycastObject {
  name: string;
  type: string;
  /** raycast() calls on this object. */
  tests: number;
  /** Total and slowest test, ms. */
  ms: number;
  maxMs: number;
  triangles: number;
  /** The geometry has a three-mesh-bvh bounds tree. */
  bvh: boolean;
}

export interface RaycastReport {
  /** intersectObject(s) calls. */
  casts: number;
  /** Object-level raycast() calls inside them. */
  tests: number;
  /** Time in all casts, ms (the object tests when the Raycaster could not be wrapped). */
  ms: number;
  /** The slowest single cast, ms. */
  maxCastMs: number;
  /** The frame that spent the most on raycasts. */
  worstFrame?: { frame: number; casts: number; ms: number };
  /** The costliest objects, slowest first (at most 5). */
  objects: RaycastObject[];
  /** What to do about it, when the numbers say something. */
  advice: string[];
}

interface Raw {
  casts: number;
  tests: number;
  ms: number;
  castMs: number;
  maxCast: number;
  frames: [number, { casts: number; ms: number }][];
  objects: { name: string; type: string; tests: number; ms: number; max: number; triangles: number; bvh: boolean }[];
}

const READ = `(() => {
  const r = window.__tsRay;
  if (!r) return null;
  return { casts: r.casts, tests: r.tests, ms: r.ms, castMs: r.castMs, maxCast: r.maxCast, frames: Array.from(r.frames.entries()).sort((a, b) => b[1].ms - a[1].ms).slice(0, 1), objects: Array.from(r.objects.values()).sort((a, b) => b.ms - a.ms).slice(0, 5) };
})()`;

/** A test this slow on a mesh without a BVH is worth a BVH (ms). */
export const SLOW_TEST_MS = 1;
/** More than this per frame on picking shows as stutter (ms): a quarter of a 60 Hz frame. */
export const FRAME_BUDGET_MS = 4;

/** The report from the raw counters. Pure, so it is tested without a browser. */
export function raycastReport(raw: Raw): RaycastReport | undefined {
  if (!raw.tests && !raw.casts) return undefined;
  const objects: RaycastObject[] = raw.objects.map((o) => ({ name: o.name, type: o.type, tests: o.tests, ms: round(o.ms, 2), maxMs: round(o.max, 2), triangles: o.triangles, bvh: o.bvh }));
  const worst = raw.frames[0];
  const advice: string[] = [];
  const label = (o: RaycastObject) => (o.name ? `"${o.name}"` : o.type || "object");
  for (const o of objects) {
    if (!o.bvh && o.type !== "Sprite" && o.triangles >= 5000 && o.maxMs >= SLOW_TEST_MS) {
      advice.push(`${label(o)} has ${o.triangles} triangles and no BVH: a test takes up to ${o.maxMs} ms because three checks every triangle. Add three-mesh-bvh (geometry.computeBoundsTree(); mesh.raycast = acceleratedRaycast; raycaster.firstHitOnly = true).`);
      break;
    }
  }
  if (worst && worst[1].ms >= FRAME_BUDGET_MS) {
    advice.push(`Frame ${worst[0]} spent ${round(worst[1].ms, 1)} ms on ${worst[1].casts} raycast(s)${worst[1].casts > 1 ? ": cast once per frame in the loop instead of in every pointer event" : ""}; test fewer objects (a list of pickable meshes, layers) or use a BVH.`);
  }
  return {
    casts: raw.casts,
    tests: raw.tests,
    ms: round(raw.castMs > 0 ? raw.castMs : raw.ms, 2),
    maxCastMs: round(raw.maxCast, 2),
    ...(worst ? { worstFrame: { frame: worst[0], casts: worst[1].casts, ms: round(worst[1].ms, 2) } } : {}),
    objects,
    advice,
  };
}

/** Wraps the objects that were in a scene before the hook saw them (a model added to a group first). */
export async function sweepRaycast(page: Page): Promise<void> {
  await page.evaluate(`window.__tsRay && window.__tsRay.sweep()`);
}

export async function readRaycast(page: Page): Promise<RaycastReport | undefined> {
  const raw = (await page.evaluate(READ)) as Raw | null;
  return raw ? raycastReport(raw) : undefined;
}

export function formatRaycast(r: RaycastReport): string[] {
  const out = [`raycasts: ${r.casts} cast(s), ${r.tests} object test(s), ${r.ms} ms in all, slowest cast ${r.maxCastMs} ms${r.worstFrame ? ` · worst frame f${r.worstFrame.frame}: ${r.worstFrame.casts} cast(s), ${r.worstFrame.ms} ms` : ""}`];
  for (const o of r.objects.slice(0, 3)) out.push(`  ${o.type}${o.name ? ` "${o.name}"` : ""}: ${o.tests} test(s), ${o.ms} ms, slowest ${o.maxMs} ms, ${o.triangles} triangles${o.bvh ? ", BVH" : ""}`);
  for (const a of r.advice) out.push(`  ▲ ${a}`);
  return out;
}
