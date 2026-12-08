import { identify } from "../archetype/identify.js";
import { levenshtein } from "../api/lookup.js";
import type { Issue } from "./check.js";
import { settle } from "./clock.js";
import { layoutEval } from "./layout-eval.js";
import { judge as judgeLook, lookEval, type LookObject, type LookReport } from "./look.js";
import type { PageOptions } from "./page.js";
import { openRunPage, runSteps } from "./play.js";
import { parsePlaySteps, type PlayStep } from "./steps.js";

/**
 * three_layout: is the world built right? Agents place objects by numbers they never see, and the classic results are
 * a car sunk half into the road (its origin is at its centre), a crate floating above the table, a lamp post through
 * a bench, a road plane that flickers on the ground (z-fighting), a tree a hundred times too big, a robot that renders
 * black. This reads the live scene in the page (exact world-space triangles, posed skinned meshes, every instance),
 * finds those mistakes with the move that fixes them, and judges layout claims a spec file can keep for CI:
 * "Crate on Table", "Lamp left of Bench", "Robot faces camera", "Tree height 4..12", "Car real size". Claims about the
 * frame ("car visible >= 5%") are judged by three_look's numbers, measured in the same run.
 */

export type Vec3 = [number, number, number];
export type Box6 = [number, number, number, number, number, number];

export interface LayoutUnit {
  name: string;
  type: string;
  meshes: number;
  triangles: number;
  capped: boolean;
  position: Vec3;
  /** World direction of the object's local +Z (where a model faces by glTF and Object3D.lookAt convention). */
  forward: Vec3;
  /** World direction of its local +Y. */
  up: Vec3;
  /** lit: a material that needs light; color: mean luminance of the plain colours (no map); normals: every mesh has a normal attribute. */
  material: { lit: boolean; color: number | null; metalness: number; emissive: boolean; envMap: boolean; normals?: boolean };
  /** Exact world box of its triangles: min x, y, z, max x, y, z. Missing when it has no triangles (points, lines, sprites). */
  box?: Box6;
  /** Centre in camera space: x right, y up, depth in front of the camera. */
  cam?: Vec3 | null;
  points?: number;
  /** Nothing under any of its lowest points, nothing over them, and it is the lowest such object: it is (part of) the ground. */
  ground?: boolean;
  /** Nothing under its lowest points, but it is this high above the ground: in the air or past the edge of the ground. */
  air?: number;
  /** Nothing under its lowest points, and this object lies over them: it is buried. */
  buried?: string;
  /** Under its lowest points: the closest surface (on), the smallest and largest gap; a negative gap is below the surface. */
  support?: { on: string; min: number; max: number; hits: number };
  below?: { name: string; gap: number }[];
}

export interface LayoutNode {
  name: string;
  type: string;
  /** The object it is part of. */
  of: string | null;
  box: Box6;
  cam: Vec3 | null;
  position: Vec3;
  forward: Vec3;
  up: Vec3;
}

export interface LayoutFacts {
  found: boolean;
  why?: string;
  size?: number;
  tolerance?: number;
  box?: Box6 | null;
  camera?: { type: string; position: Vec3; forward: Vec3; near: number; far: number; ortho: boolean; logDepth: boolean };
  units: LayoutUnit[];
  nodes: LayoutNode[];
  intersections: { a: string; b: string; depth: number; axis: "x" | "y" | "z"; sign: 1 | -1; at: Vec3; crossings: number; overlap: Vec3 }[];
  zfight: { a: string; b: string; meshA: string; meshB: string; normal: Vec3; offset: number; gap: number; limit: number; area: number; at: Vec3 }[];
  skipped: number;
  triangles: { read: number; total: number; capped: string[] };
  tests?: number;
}

export type LayoutRule = "floating" | "sunk" | "intersecting" | "z-fighting" | "scale" | "scene-scale" | "black" | "no-scene" | "capped";

export interface LayoutFinding {
  severity: "error" | "warn" | "info";
  rule: LayoutRule;
  /** The objects it is about. */
  objects: string[];
  message: string;
  fix?: string;
}

export interface LayoutClaim {
  text: string;
  ok: boolean;
  /** What was measured. */
  value: string;
  /** How to make a failing claim hold. */
  fix?: string;
}

export interface LayoutResult {
  ok: boolean;
  /** No failed claim and no finding at all (what --strict asks for). */
  clean: boolean;
  url: string;
  facts: LayoutFacts;
  look?: LookReport;
  findings: LayoutFinding[];
  claims: LayoutClaim[];
  issues: Issue[];
}

export interface LayoutSpec {
  expect?: string[];
  /** Object names (globs: * and ?) the automatic checks leave alone, such as clouds or a drone that flies on purpose. */
  allow?: string[];
  /** Which automatic checks run (default all). */
  checks?: LayoutRule[];
  /** Tolerance in scene units (default 0.1% of the scene's size). */
  tolerance?: number;
  wait?: number;
  steps?: PlayStep[];
  seed?: number;
  entry?: string;
  root?: string;
  width?: number;
  height?: number;
  maxObjects?: number;
}

export interface LayoutOptions extends PageOptions {
  expect?: string[];
  allow?: string[];
  /** Run the automatic checks (default true); claims are judged either way. */
  auto?: boolean;
  checks?: LayoutRule[];
  tolerance?: number;
  /** ms to let the scene run after load (default 1500). */
  wait?: number;
  steps?: PlayStep[];
  /** Objects at most (default 60). */
  maxObjects?: number;
  /** Triangles read at most (default 300000). */
  triangleCap?: number;
}

export const AUTO_CHECKS: readonly LayoutRule[] = ["floating", "sunk", "intersecting", "z-fighting", "scale", "black"];

/** The claim shapes, for help texts and the answer to an unknown claim. */
export const CLAIM_SHAPES = [
  "<A> on <B>",
  "<A> above|below <B>",
  "<A> left of|right of|in front of|behind <B> (seen from the camera)",
  "<A> inside <B>",
  "<A> near <B> [within 2]",
  "<A> touches|intersects <B>",
  "<A> faces <B>|camera [within 30]",
  "<A> upright [within 10]",
  "<A> grounded|floats",
  "<A> exists|missing",
  "<A> lit",
  "<A> real size",
  "<A> height|width|length 1.5..2 (also >= 1, <= 3, ~1.8)",
  "count <glob> >= 3",
  "and three_look's: <A> visible >= 5%, <A> in view|centered|cut|hidden, frame not dark",
];

/* ------------------------------------------------------------------------------------------------ helpers */

const fmt = (n: number, size = 10): string => {
  const step = size >= 50 ? 0.01 : size >= 2 ? 0.01 : size >= 0.2 ? 0.001 : 0.0001;
  const v = Math.round(n / step) * step;
  const digits = step >= 0.01 ? 2 : step >= 0.001 ? 3 : 4;
  return (Object.is(v, -0) ? 0 : v).toFixed(digits).replace(/\.?0+$/, "") || "0";
};
const dims = (b: Box6): Vec3 => [b[3] - b[0], b[4] - b[1], b[5] - b[2]];
const centre = (b: Box6): Vec3 => [(b[0] + b[3]) / 2, (b[1] + b[4]) / 2, (b[2] + b[5]) / 2];
const deg = (rad: number): number => Math.round((rad * 180) / Math.PI);
const angle = (a: Vec3, b: Vec3): number => {
  const la = Math.hypot(...a) || 1;
  const lb = Math.hypot(...b) || 1;
  return Math.acos(Math.max(-1, Math.min(1, (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / (la * lb))));
};

/** Wildcard match (* any run, ? one character), case-insensitive. Greedy with one backtrack point: O(n*m), no regex. */
export function globMatch(pattern: string, text: string): boolean {
  const p = pattern.toLowerCase();
  const t = text.toLowerCase();
  let i = 0;
  let j = 0;
  let star = -1;
  let mark = 0;
  while (j < t.length) {
    if (i < p.length && (p[i] === "?" || p[i] === t[j])) {
      i++;
      j++;
    } else if (i < p.length && p[i] === "*") {
      star = i++;
      mark = j;
    } else if (star >= 0) {
      i = star + 1;
      j = ++mark;
    } else return false;
  }
  while (i < p.length && p[i] === "*") i++;
  return i === p.length;
}

const isGlob = (s: string): boolean => s.includes("*") || s.includes("?");

/** A thing a claim can name: an object, or a named part inside one. */
interface Thing {
  name: string;
  box?: Box6;
  cam?: Vec3 | null;
  forward: Vec3;
  up: Vec3;
  position: Vec3;
  unit?: LayoutUnit;
}

function things(f: LayoutFacts): Thing[] {
  return [...f.units.map((u) => ({ name: u.name, ...(u.box ? { box: u.box } : {}), cam: u.cam ?? null, forward: u.forward, up: u.up, position: u.position, unit: u })), ...f.nodes.map((n) => ({ name: n.name, box: n.box, cam: n.cam, forward: n.forward, up: n.up, position: n.position }))];
}

/** Objects first, then parts; exact, then any case, then (for a glob) every match, then the first name that contains it. */
function findAll(all: Thing[], name: string, loose = true): Thing[] {
  const n = name.trim();
  if (isGlob(n)) return all.filter((t) => globMatch(n, t.name));
  const exact = all.find((t) => t.name === n) ?? all.find((t) => t.name.toLowerCase() === n.toLowerCase()) ?? (loose ? all.find((t) => wordsOf(t.name).includes(wordsOf(n))) : undefined);
  return exact ? [exact] : [];
}

/** " car body " for "CarBody_2": the words of a name, for matching whole words ("Car" is not in "Carpet"). */
function wordsOf(name: string): string {
  return ` ${name.slice(0, 200).replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).join(" ")} `;
}

function nearestNames(all: Thing[], name: string): string {
  const close = all
    .map((t) => ({ t: t.name, d: levenshtein(name.toLowerCase(), t.name.toLowerCase(), 4) }))
    .filter((x) => x.d <= 3)
    .sort((a, b) => a.d - b.d)
    .slice(0, 3)
    .map((x) => x.t);
  if (close.length) return ` (did you mean ${close.join(", ")}?)`;
  return all.length ? ` (objects: ${all.slice(0, 8).map((t) => t.name).join(", ")}${all.length > 8 ? ", ..." : ""})` : " (the scene has no objects)";
}

/* ------------------------------------------------------------------------------------------------ automatic checks */

/** Names too generic to say what real thing it is ("Box" is a crate in the library, but rarely in a scene). */
const GENERIC = new Set(["box", "cube", "block", "wall", "plane", "ground", "floor", "road", "sky", "panel", "ball", "sphere", "base", "body", "part", "piece", "mesh", "object"]);

export interface RealSize {
  thing: string;
  /** Largest dimension measured, and the real range of the largest dimension of that kind of thing. */
  measured: number;
  range: [number, number];
  /** measured / the nearest end of the range; 1 when inside. */
  factor: number;
}

/** How big a thing with this name is in the real world (the archetype library), and how far off the object is. */
export function realSize(name: string, box: Box6): RealSize | undefined {
  const words = name.slice(0, 120).replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_\-.#\d]+/g, " ").trim();
  if (!words || GENERIC.has(words.toLowerCase())) return undefined;
  const id = identify(words);
  const m = id.matches[0];
  if (id.generic || !m || (m.via !== "exact" && m.via !== "phrase") || id.best.sheet) return undefined;
  const s = id.best.scale;
  if (!s || s.confidence === "X") return undefined;
  const ranges = [s.length, s.width, s.height].filter((r): r is [number, number] => !!r && r[1] > 0);
  if (!ranges.length) return undefined;
  const range = ranges.reduce((a, b) => (b[1] > a[1] ? b : a));
  const measured = Math.max(...dims(box));
  if (!(measured > 0)) return undefined;
  const factor = measured > range[1] ? measured / range[1] : measured < range[0] ? measured / range[0] : 1;
  return { thing: id.best.name.toLowerCase(), measured, range, factor };
}

const allowed = (allow: readonly string[], ...names: string[]): boolean => names.some((n) => allow.some((p) => globMatch(p, n) || p.toLowerCase() === n.toLowerCase()));

/** The automatic layout findings, worst first. Pure: facts (and the frame numbers of three_look) in, findings out. */
export function layoutFindings(f: LayoutFacts, look?: LookReport, opts: { allow?: readonly string[]; checks?: readonly LayoutRule[] } = {}): LayoutFinding[] {
  if (!f.found || !f.units.length) return [{ severity: "error", rule: "no-scene", objects: [], message: `Nothing to check: ${f.why ?? "no scene"}. Run three_check or three_inspect first.` }];
  const allow = opts.allow ?? [];
  const on = new Set(opts.checks ?? AUTO_CHECKS);
  const size = f.size ?? 10;
  const tol = f.tolerance ?? 0.01;
  const n = (x: number) => fmt(x, size);
  const out: LayoutFinding[] = [];
  const byName = new Map(f.units.map((u) => [u.name, u]));

  for (const u of f.units) {
    if (!u.box || allowed(allow, u.name)) continue;
    const h0 = u.box[4] - u.box[1];
    if (u.buried && on.has("sunk")) {
      out.push({ severity: "warn", rule: "sunk", objects: [u.name, u.buried], message: `${u.name} is buried: it lies inside or under ${u.buried}, with nothing to stand on.`, fix: `raise ${u.name} above ${u.buried}'s surface, or remove it` });
    }
    if (u.air !== undefined && !u.buried && on.has("floating") && u.air > tol && u.air <= Math.max(2 * h0, tol * 4)) {
      out.push({ severity: "warn", rule: "floating", objects: [u.name], message: `${u.name} hangs ${n(u.air)} above the ground with nothing under it (past the edge of the ground, or no surface below).`, fix: `lower ${u.name} by ${n(u.air)} onto a surface, or add one under it` });
    }
    if (!u.support || u.ground) continue;
    const h = h0;
    const s = u.support;
    // floating: no lowest point touches; near enough to be a mistake (higher than twice its height is in the air on purpose)
    if (on.has("floating") && s.min > tol && s.min <= Math.max(2 * h, tol * 4)) {
      out.push({
        severity: "warn",
        rule: "floating",
        objects: [u.name, s.on],
        message: `${u.name} floats ${n(s.min)} above ${s.on}: none of its ${u.points ?? 0} lowest points touches it.`,
        fix: `lower ${u.name} by ${n(s.min)} (world y; ${u.name}.position.y -= ${n(s.min)} when its parent is not scaled)`,
      });
    }
    // sunk: every lowest point is under the surface below it
    if (on.has("sunk") && s.max < -tol) {
      const depth = -s.min;
      const half = Math.abs(depth - h / 2) <= Math.max(0.1 * h, tol * 2);
      out.push({
        severity: "warn",
        rule: "sunk",
        objects: [u.name, s.on],
        message: `${u.name} is sunk ${n(depth)} into ${s.on} (${Math.round((Math.min(depth, h) / (h || 1)) * 100)}% of its height of ${n(h)}).`,
        fix: half
          ? `its origin is at its centre (BoxGeometry, SphereGeometry and most primitives are centred): raise it by half its height, ${u.name}.position.y += ${n(depth)}, or move the geometry up once with geometry.translate(0, ${n(h / 2)}, 0)`
          : `raise ${u.name} by ${n(depth)} (world y)`,
      });
    }
  }

  if (on.has("intersecting")) {
    for (const x of f.intersections) {
      if (allowed(allow, x.a, x.b)) continue;
      const A = byName.get(x.a);
      const B = byName.get(x.b);
      // an object sunk into the thing it stands on is already reported as sunk
      if ((A?.support?.on === x.b && A.support.max < -tol) || (B?.support?.on === x.a && B.support.max < -tol)) continue;
      const smaller = A?.box && B?.box ? Math.min(...dims(A.box), ...dims(B.box)) : 0;
      const pen = Math.min(...x.overlap.filter((o) => o > tol), x.depth);
      const deep = smaller > 0 && pen >= 0.25 * smaller;
      const dir = x.sign > 0 ? "+" : "-";
      out.push({
        severity: "warn",
        rule: "intersecting",
        objects: [x.a, x.b],
        message: `${x.a} and ${x.b} cut through each other${deep ? " deeply" : ""}: their surfaces cross ${x.crossings >= 32 ? "32+" : x.crossings} time(s) around (${x.at.map(n).join(", ")}), overlap ${x.overlap.map(n).join(" x ")}.`,
        fix: `move ${x.a} by ${dir}${n(x.depth)} along ${x.axis} (or ${x.b} by ${x.sign > 0 ? "-" : "+"}${n(x.depth)}) to clear their boxes`,
      });
    }
  }

  if (on.has("z-fighting")) {
    for (const z of f.zfight) {
      if (allowed(allow, z.a, z.b)) continue;
      const nn = z.normal;
      const axis = Math.abs(nn[1]) > 0.99 ? `y = ${n(z.offset * Math.sign(nn[1]))}` : Math.abs(nn[0]) > 0.99 ? `x = ${n(z.offset * Math.sign(nn[0]))}` : Math.abs(nn[2]) > 0.99 ? `z = ${n(z.offset * Math.sign(nn[2]))}` : `a sloped plane through (${z.at.map(n).join(", ")})`;
      const who = (unit: string, mesh: string) => (unit === mesh || mesh === "Mesh" ? unit : `${unit} (${mesh})`);
      const lift = Math.max(z.limit * 4, size * 0.0005);
      out.push({
        severity: "warn",
        rule: "z-fighting",
        objects: [z.a, z.b],
        message: `${who(z.a, z.meshA)} and ${who(z.b, z.meshB)} lie in one plane (${axis}) over about ${n(z.area)} square units${z.gap > 0 ? `, ${Number(z.gap.toPrecision(2))} apart` : ""}: the depth buffer cannot tell them apart and they flicker.`,
        fix: `move ${z.a} ${n(lift)} off the plane (along its normal [${nn.map((c) => fmt(c, 1)).join(", ")}]), or set polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 on its material`,
      });
    }
  }

  if (on.has("scale")) {
    const sized = f.units.filter((u) => u.box && !allowed(allow, u.name)).flatMap((u) => {
      const r = realSize(u.name, u.box!);
      return r ? [{ u, r }] : [];
    });
    const off = sized.filter((x) => x.r.factor >= 4 || x.r.factor <= 0.25);
    const logs = off.map((x) => Math.log10(x.r.factor));
    const median = logs.length ? [...logs].sort((a, b) => a - b)[Math.floor(logs.length / 2)]! : 0;
    const together = off.filter((x) => Math.abs(Math.log10(x.r.factor) - median) <= 0.5 && Math.sign(Math.log10(x.r.factor)) === Math.sign(median));
    if (together.length >= 2 && together.length >= 0.6 * sized.length) {
      const factor = 10 ** median;
      const unit = factor >= 20 && factor < 500 ? " (modelled in centimetres?)" : factor >= 500 && factor < 5000 ? " (modelled in millimetres?)" : factor <= 0.05 && factor > 0.002 ? " (metres divided by 100 twice?)" : "";
      out.push({
        severity: "warn",
        rule: "scene-scale",
        objects: together.map((x) => x.u.name),
        message: `The scene is about ${fmtFactor(factor)} ${factor > 1 ? "too big" : "too small"} for the things in it${unit}: ${together.slice(0, 4).map((x) => `${x.u.name} ${n(x.r.measured)} (a ${x.r.thing} is ${x.r.range[0]}-${x.r.range[1]} m)`).join(", ")}. three.js units are metres by convention (lights, physics and camera near/far assume it).`,
        fix: `scale the content by ${fmtScale(1 / factor)} once (a parent group, or the loaded model's root), not object by object`,
      });
    } else {
      for (const { u, r } of off) {
        out.push({
          severity: "warn",
          rule: "scale",
          objects: [u.name],
          message: `${u.name} is ${n(r.measured)} units at its largest; a ${r.thing} is ${r.range[0]}-${r.range[1]} m: about ${fmtFactor(r.factor)} ${r.factor > 1 ? "too big" : "too small"}.`,
          fix: `${u.name}.scale.multiplyScalar(${fmtScale(1 / r.factor)}) (or fix the units where the model is exported)`,
        });
      }
    }
  }

  if (on.has("black") && look?.frame && look.frame.luma >= 30) {
    const shown = new Map(look.objects.map((o) => [o.name, o]));
    for (const u of f.units) {
      const o: LookObject | undefined = shown.get(u.name);
      if (!o || o.visible < 0.002 || o.luma === null || o.luma > 10 || allowed(allow, u.name)) continue;
      const m = u.material;
      if (!m.lit || m.emissive || m.color === null || m.color < 0.15) continue;
      const metal = m.metalness >= 0.9 && !m.envMap;
      const why = metal ? "it is metal (metalness 1) with no environment map to reflect, so it shows black" : m.normals === false ? "its geometry has no normals, so light cannot shade it" : "no light reaches its material, or its normals point inwards";
      out.push({
        severity: "warn",
        rule: "black",
        objects: [u.name],
        message: `${u.name} renders black (luma ${o.luma}/255) although its material colour is light (${fmt(m.color, 1)}) and the frame is not dark: ${why}.`,
        fix: metal ? `give the scene an environment (scene.environment = pmrem.fromScene(new RoomEnvironment()).texture) or lower ${u.name}'s metalness` : m.normals === false ? `call geometry.computeVertexNormals() on its geometry` : `light it (a DirectionalLight or HemisphereLight, or scene.environment)`,
      });
    }
  }

  if (f.triangles.capped.length) {
    out.push({ severity: "info", rule: "capped", objects: f.triangles.capped.slice(0, 10), message: `Read ${f.triangles.read} of ${f.triangles.total} triangles: ${f.triangles.capped.slice(0, 5).join(", ")}${f.triangles.capped.length > 5 ? " and more" : ""} were sampled (or only their first 512 instances), so a small contact may be missed.` });
  }
  const order = { error: 0, warn: 1, info: 2 } as const;
  return out.sort((a, b) => order[a.severity] - order[b.severity]);
}

function fmtFactor(f: number): string {
  const x = f >= 1 ? f : 1 / f;
  const r = x >= 10 ? Math.round(x) : Math.round(x * 10) / 10;
  return `${r}x`;
}

function fmtScale(s: number): string {
  if (s >= 10) return String(Math.round(s));
  if (s >= 1) return String(Math.round(s * 10) / 10);
  const p = 10 ** Math.floor(Math.log10(s));
  const nice = [1, 2, 2.5, 5, 10].map((k) => k * p).reduce((a, b) => (Math.abs(Math.log(b / s)) < Math.abs(Math.log(a / s)) ? b : a));
  return String(Number(nice.toPrecision(3)));
}

/* ------------------------------------------------------------------------------------------------ claims */

interface Range {
  test: (x: number) => boolean;
  text: string;
  /** The value inside the range nearest to x (for the fix). */
  nearest: (x: number) => number;
}

/** "1.5..2", ">= 1", "<= 3", "> 1", "< 3", "== 2", "~1.8" (within 15%), "1.8 ±10%" / "1.8 +-10%"; a trailing "m" is fine. */
export function parseRange(text: string): Range | undefined {
  let t = text.slice(0, 300).trim().replace(/\s+/g, " ");
  if (t.endsWith("m") || t.endsWith("M")) t = t.slice(0, -1).trimEnd();
  const num = (s: string): number => (s.trim() === "" ? NaN : Number(s.trim()));
  const dots = t.indexOf("..");
  if (dots > 0) {
    const a = num(t.slice(0, dots));
    const b = num(t.slice(dots + 2));
    if (Number.isFinite(a) && Number.isFinite(b) && a <= b) return { test: (x) => x >= a - 1e-9 && x <= b + 1e-9, text: `${a}..${b}`, nearest: (x) => Math.max(a, Math.min(b, x)) };
    return undefined;
  }
  for (const op of [">=", "<=", "==", ">", "<"] as const) {
    if (t.startsWith(op)) {
      const a = num(t.slice(op.length));
      if (!Number.isFinite(a)) return undefined;
      const test = op === ">=" ? (x: number) => x >= a : op === "<=" ? (x: number) => x <= a : op === ">" ? (x: number) => x > a : op === "<" ? (x: number) => x < a : (x: number) => Math.abs(x - a) <= Math.max(1e-6, Math.abs(a) * 0.01);
      // a strict bound is never reached: aim just past it (1%)
      const past = Math.max(1e-6, Math.abs(a) * 0.01);
      return { test, text: `${op} ${a}`, nearest: (x) => (test(x) ? x : op === ">" ? a + past : op === "<" ? a - past : a) };
    }
  }
  let pctAt = t.indexOf("±");
  let skip = 1;
  if (pctAt < 0) {
    pctAt = t.indexOf("+-");
    skip = 2;
  }
  if (t.startsWith("~") || pctAt > 0) {
    const a = num(t.startsWith("~") ? t.slice(1) : t.slice(0, pctAt));
    const p = pctAt > 0 ? num(t.slice(pctAt + skip).replace(/%$/, "")) / 100 : 0.15;
    if (!Number.isFinite(a) || !Number.isFinite(p) || p < 0) return undefined;
    const lo = a * (1 - p);
    const hi = a * (1 + p);
    return { test: (x) => x >= lo - 1e-9 && x <= hi + 1e-9, text: `${a} ±${Math.round(p * 100)}%`, nearest: (x) => Math.max(lo, Math.min(hi, x)) };
  }
  return undefined;
}

type Relation = "on" | "above" | "below" | "left of" | "right of" | "in front of" | "behind" | "inside" | "near" | "touches" | "intersects" | "faces";
const RELATIONS: [string[], Relation][] = [
  [["on", "top", "of"], "on"],
  [["in", "front", "of"], "in front of"],
  [["left", "of"], "left of"],
  [["right", "of"], "right of"],
  [["to", "the", "left", "of"], "left of"],
  [["to", "the", "right", "of"], "right of"],
  [["next", "to"], "near"],
  [["apart", "from"], "touches"],
  [["not", "touching"], "touches"],
  [["on"], "on"],
  [["above"], "above"],
  [["over"], "above"],
  [["below"], "below"],
  [["under"], "below"],
  [["beneath"], "below"],
  [["behind"], "behind"],
  [["inside"], "inside"],
  [["in"], "inside"],
  [["near"], "near"],
  [["touches"], "touches"],
  [["touching"], "touches"],
  [["intersects"], "intersects"],
  [["intersecting"], "intersects"],
  [["faces"], "faces"],
  [["facing"], "faces"],
];

type Unary = "exists" | "missing" | "upright" | "grounded" | "floats" | "lit" | "real size";
const UNARY: [string[], Unary][] = [
  [["real", "size"], "real size"],
  [["real-size"], "real size"],
  [["realistic", "size"], "real size"],
  [["exists"], "exists"],
  [["missing"], "missing"],
  [["upright"], "upright"],
  [["grounded"], "grounded"],
  [["floats"], "floats"],
  [["floating"], "floats"],
  [["lit"], "lit"],
];

const startsWith = (tokens: string[], at: number, words: string[]): boolean => words.every((w, k) => tokens[at + k]?.toLowerCase() === w);

export type ParsedClaim =
  | { kind: "relation"; a: string; b: string; rel: Relation; not: boolean; within?: number }
  | { kind: "unary"; a: string; what: Unary; not: boolean; within?: number }
  | { kind: "measure"; a: string; what: "height" | "width" | "length"; range: Range }
  | { kind: "count"; glob: string; range: Range }
  | { kind: "look" }
  | { kind: "unknown"; why: string };

/** Reads a layout claim. Token based (no regex over the text), so its cost is linear in the length of the claim. */
export function parseLayoutClaim(text: string): ParsedClaim {
  const tokens = text.slice(0, 300).trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return { kind: "unknown", why: "empty claim" };
  if (tokens[0]!.toLowerCase() === "count" && tokens.length >= 3) {
    const range = parseRange(tokens.slice(2).join(" "));
    return range ? { kind: "count", glob: tokens[1]!, range } : { kind: "unknown", why: `count needs a range, e.g. "count Tree* >= 3"` };
  }
  // within N at the end (degrees for faces and upright, scene units for near)
  let within: number | undefined;
  const wi = tokens.length >= 2 ? tokens.length - 2 : -1;
  if (wi > 0 && tokens[wi]!.toLowerCase() === "within") {
    const v = Number(tokens[wi + 1]!.replace(/(°|deg|m)$/i, ""));
    if (!Number.isFinite(v) || v < 0) return { kind: "unknown", why: `"within" needs a number of 0 or more` };
    within = v;
    tokens.splice(wi, 2);
  }
  // measures: <A> height|width|length <range>
  for (let i = 1; i < tokens.length - 1; i++) {
    const w = tokens[i]!.toLowerCase();
    if (w === "height" || w === "width" || w === "length") {
      const range = parseRange(tokens.slice(i + 1).join(" "));
      if (range) return { kind: "measure", a: tokens.slice(0, i).join(" "), what: w, range };
    }
  }
  // unary at the end: <A> [is] [not] upright
  for (const [words, what] of UNARY) {
    const at = tokens.length - words.length;
    if (at >= 1 && startsWith(tokens, at, words)) {
      let end = at;
      let not = false;
      if (end >= 2 && tokens[end - 1]!.toLowerCase() === "not") {
        not = true;
        end--;
      }
      if (end >= 2 && tokens[end - 1]!.toLowerCase() === "is") end--;
      return { kind: "unary", a: tokens.slice(0, end).join(" "), what, not, ...(within !== undefined ? { within } : {}) };
    }
  }
  // three_look's claims about the frame: "<A> [not] in view|centered|cut|hidden", "<A> visible >= 5%", "frame ...", "background ..."
  const lower = tokens.map((t) => t.toLowerCase());
  const lastWord = lower[lower.length - 1]!;
  if (["frame", "background", "overdraw"].includes(lower[0]!) || ["centered", "centred", "cut", "hidden"].includes(lastWord) || (lastWord === "view" && lower[lower.length - 2] === "in") || lower.some((t) => t === "visible" || t === "silhouette")) return { kind: "look" };
  // relations: the first relation word after the first token, the longest phrase there
  for (let i = 1; i < tokens.length - 1; i++) {
    const hit = RELATIONS.find(([words]) => startsWith(tokens, i, words) && i + words.length < tokens.length);
    if (!hit) continue;
    const [words, rel] = hit;
    let end = i;
    let not = words[0] === "apart" || words[0] === "not";
    if (end >= 2 && tokens[end - 1]!.toLowerCase() === "not") {
      not = !not;
      end--;
    }
    if (end >= 2 && tokens[end - 1]!.toLowerCase() === "is") end--;
    let b = tokens.slice(i + words.length);
    if (b[0]?.toLowerCase() === "the" && b.length > 1) b = b.slice(1);
    return { kind: "relation", a: tokens.slice(0, end).join(" "), b: b.join(" "), rel, not, ...(within !== undefined ? { within } : {}) };
  }
  return { kind: "look" };
}

const horizontal = (v: Vec3): Vec3 => [v[0], 0, v[2]];

/** Judges one parsed claim for one pair of things. Returns ok, the measured value, and the fix when it fails. */
/** unmeasured: nothing could be measured (no triangles, no camera, behind the camera), so the claim fails with or without "not". */
function relate(rel: Relation, A: Thing, B: Thing, f: LayoutFacts, within: number | undefined): { ok: boolean; value: string; fix?: string; unmeasured?: boolean } {
  const size = f.size ?? 10;
  const tol = f.tolerance ?? 0.01;
  const n = (x: number) => fmt(x, size);
  const a = A.box;
  const b = B.box;
  if (!a || !b) return { ok: false, value: `${!a ? A.name : B.name} has no triangles to measure`, unmeasured: true };
  switch (rel) {
    case "on": {
      const g = A.unit?.below?.find((x) => x.name === B.name)?.gap;
      const overlapXZ = Math.min(a[3], b[3]) - Math.max(a[0], b[0]) > 0 && Math.min(a[5], b[5]) - Math.max(a[2], b[2]) > 0;
      const gap = g ?? (overlapXZ ? a[1] - b[4] : NaN);
      if (!Number.isFinite(gap)) return { ok: false, value: `${A.name} is not over ${B.name}`, fix: `move ${A.name} over ${B.name}: to x ${n(centre(b)[0])}, z ${n(centre(b)[2])}, y ${n(b[4] + (A.position[1] - a[1]))}` };
      const ok = Math.abs(gap) <= tol;
      return { ok, value: gap > 0 ? `${n(gap)} above ${B.name}` : gap < 0 ? `${n(-gap)} into ${B.name}` : `resting on ${B.name}`, ...(ok ? {} : { fix: gap > 0 ? `lower ${A.name} by ${n(gap)}` : `raise ${A.name} by ${n(-gap)}` }) };
    }
    case "above": {
      const d = a[1] - b[4];
      return { ok: d >= -tol, value: `bottom ${n(a[1])}, ${B.name} top ${n(b[4])}`, ...(d >= -tol ? {} : { fix: `raise ${A.name} by ${n(-d)}` }) };
    }
    case "below": {
      const d = b[1] - a[4];
      return { ok: d >= -tol, value: `top ${n(a[4])}, ${B.name} bottom ${n(b[1])}`, ...(d >= -tol ? {} : { fix: `lower ${A.name} by ${n(-d)}` }) };
    }
    case "left of":
    case "right of":
    case "in front of":
    case "behind": {
      if (!A.cam || !B.cam) return { ok: false, value: "no camera to see it from", unmeasured: true };
      const fix = (by: number) => `move ${A.name} ${n(by)} further ${rel === "left of" ? "left" : rel === "right of" ? "right" : rel === "in front of" ? "towards the camera" : "away from the camera"} (camera space), or check the camera looks the way you think`;
      const sign = rel === "right of" || rel === "behind" ? 1 : -1;
      if (rel === "in front of" || rel === "behind") {
        // depth along the view direction, as the depth buffer orders them
        const d = (A.cam[2] - B.cam[2]) * sign;
        const ok = d > tol;
        return { ok, value: `${n(A.cam[2])} vs ${n(B.cam[2])} from the camera`, ...(ok ? {} : { fix: fix(-d + tol * 2) }) };
      }
      // left and right on the screen: a perspective camera divides camera-space x by the depth (NDC x = P00 * x / depth
      // + const), so an object further away sits closer to the centre; an orthographic camera keeps x as it is
      const persp = !f.camera?.ortho;
      if (persp && (A.cam[2] <= 0 || B.cam[2] <= 0)) return { ok: false, value: `${A.cam[2] <= 0 ? A.name : B.name} is behind the camera`, unmeasured: true };
      const sx = (c: Vec3) => (persp ? c[0] / c[2] : c[0]);
      // the screen gap as a sideways move of A at its own depth (in scene units, to compare with the tolerance)
      const d = (sx(A.cam) - sx(B.cam)) * sign * (persp ? A.cam[2] : 1);
      const ok = d > tol;
      const r3 = (x: number) => Number(x.toFixed(3));
      const what = persp ? `x/depth ${r3(sx(A.cam))} vs ${r3(sx(B.cam))} across the view (perspective)` : `x ${n(A.cam[0])} vs ${n(B.cam[0])} across the view`;
      return { ok, value: what, ...(ok ? {} : { fix: fix(-d + tol * 2) }) };
    }
    case "inside": {
      const out = Math.max(b[0] - a[0], b[1] - a[1], b[2] - a[2], a[3] - b[3], a[4] - b[4], a[5] - b[5]);
      return { ok: out <= tol, value: out <= 0 ? `inside ${B.name}'s box` : `sticks out ${n(out)}`, ...(out <= tol ? {} : { fix: `move ${A.name} into ${B.name} (it sticks out by ${n(out)}), or scale it down` }) };
    }
    case "near":
    case "touches": {
      const gap = Math.hypot(Math.max(0, b[0] - a[3], a[0] - b[3]), Math.max(0, b[1] - a[4], a[1] - b[4]), Math.max(0, b[2] - a[5], a[2] - b[5]));
      const limit = rel === "touches" ? tol : (within ?? Math.max(...dims(a), ...dims(b)));
      const ok = gap <= limit;
      return { ok, value: gap ? `${n(gap)} apart` : "boxes touch or overlap", ...(ok ? {} : { fix: `move ${A.name} ${n(gap - limit)} closer to ${B.name}` }) };
    }
    case "intersects": {
      const x = f.intersections.find((i) => (i.a === A.name && i.b === B.name) || (i.a === B.name && i.b === A.name));
      if (x) return { ok: true, value: `surfaces cross, overlap ${n(x.depth)} along ${x.axis}` };
      const ov = Math.min(a[3] - b[0], b[3] - a[0], a[4] - b[1], b[4] - a[1], a[5] - b[2], b[5] - a[2]);
      const units = !!A.unit && !!B.unit;
      return { ok: !units && ov > tol, value: units ? (ov > tol ? "boxes overlap, surfaces do not cross" : "apart") : ov > tol ? `boxes overlap ${n(ov)}` : "apart" };
    }
    case "faces": {
      const to: Vec3 = [B.position[0] - A.position[0], B.position[1] - A.position[1], B.position[2] - A.position[2]];
      return facing(A, to, B.name, within, size);
    }
  }
}

function facing(A: Thing, to: Vec3, target: string, within: number | undefined, size: number): { ok: boolean; value: string; fix?: string } {
  const fwd = horizontal(A.forward);
  const dir = horizontal(to);
  if (Math.hypot(...fwd) < 1e-6) return { ok: false, value: `${A.name}'s +Z points straight up or down` };
  const off = deg(angle(fwd, dir));
  const limit = within ?? 45;
  const ok = off <= limit;
  const yaw = Math.atan2(dir[0], dir[2]);
  return {
    ok,
    value: `${off}° off, measured on its +Z`,
    ...(ok ? {} : { fix: `${A.name}.lookAt(${target === "camera" ? "camera.position" : `${target}.getWorldPosition(new THREE.Vector3())`}), or turn it to rotation.y ≈ ${fmt(yaw, size >= 1 ? 1 : 1)} rad in world space (a model made facing -Z needs + Math.PI)` }),
  };
}

function unaryJudge(what: Unary, A: Thing, f: LayoutFacts, look: LookReport | undefined, within: number | undefined): { ok: boolean; value: string; fix?: string } {
  const size = f.size ?? 10;
  const tol = f.tolerance ?? 0.01;
  const n = (x: number) => fmt(x, size);
  switch (what) {
    case "exists":
    case "missing":
      return { ok: true, value: "found" };
    case "upright": {
      const off = deg(angle(A.up, [0, 1, 0]));
      const limit = within ?? 10;
      return { ok: off <= limit, value: `${off}° from upright`, ...(off <= limit ? {} : { fix: `set ${A.name}.rotation.x and .z to 0 (or the model is Z-up: rotate it -Math.PI / 2 around x once)` }) };
    }
    case "grounded":
    case "floats": {
      const u = A.unit;
      if (!u) return { ok: false, value: "a part: name the whole object" };
      if (u.buried) return { ok: false, value: `buried: inside or under ${u.buried}`, ...(what === "grounded" ? { fix: `raise ${A.name} above ${u.buried}'s surface` } : {}) };
      if (u.ground) return { ok: what === "grounded", value: "it is the ground (nothing under it)" };
      if (!u.support) return { ok: what === "floats" && u.air !== undefined, value: u.air !== undefined ? `${n(u.air)} above the ground, nothing under it` : "nothing measured under it", ...(what === "grounded" && u.air !== undefined ? { fix: `lower ${A.name} by ${n(u.air)} onto a surface, or add one under it` } : {}) };
      const g = u.support.min;
      const grounded = g <= tol && u.support.max >= -tol;
      const ok = what === "grounded" ? grounded : g > tol;
      return { ok, value: g > tol ? `${n(g)} above ${u.support.on}` : u.support.max < -tol ? `${n(-u.support.min)} into ${u.support.on}` : `on ${u.support.on}`, ...(ok || what === "floats" ? {} : { fix: g > tol ? `lower ${A.name} by ${n(g)}` : `raise ${A.name} by ${n(-u.support.min)}` }) };
    }
    case "lit": {
      const o = look?.objects.find((x) => x.name === A.name) ?? look?.objects.find((x) => x.name.toLowerCase() === A.name.toLowerCase());
      if (!o || o.luma === null) return { ok: false, value: "not visible in the frame, so its light cannot be measured" };
      const ok = o.luma >= 25;
      return { ok, value: `luma ${o.luma}/255`, ...(ok ? {} : { fix: `light ${A.name}: a light that reaches it, scene.environment, or check its normals and metalness` }) };
    }
    case "real size": {
      if (!A.box) return { ok: false, value: "no triangles to measure" };
      const r = realSize(A.name, A.box);
      if (!r) return { ok: false, value: `the name "${A.name}" does not say what real thing it is (three_model_identify knows ${"car, tree, house, chair"}, ...)` };
      const ok = r.factor <= 1.5 && r.factor >= 1 / 1.5;
      return { ok, value: `${n(r.measured)} at its largest; a ${r.thing} is ${r.range[0]}-${r.range[1]} m`, ...(ok ? {} : { fix: `${A.name}.scale.multiplyScalar(${fmtScale(1 / r.factor)})` }) };
    }
  }
}

/** Judges claims on the facts (layout) and the frame (three_look's numbers). Every failed claim says what was measured and how to fix it. */
export function judgeLayout(f: LayoutFacts, look: LookReport | undefined, claims: readonly string[]): LayoutClaim[] {
  const all = things(f);
  const size = f.size ?? 10;
  const tol = f.tolerance ?? 0.01;
  const n = (x: number) => fmt(x, size);
  return claims.map((raw): LayoutClaim => {
    const text = raw.trim().replace(/\s+/g, " ").slice(0, 300);
    if (!f.found) return { text, ok: false, value: `no scene: ${f.why ?? "nothing to measure"}` };
    const p = parseLayoutClaim(text);
    if (p.kind === "unknown") return { text, ok: false, value: `${p.why}; claims: ${CLAIM_SHAPES.join("; ")}` };
    if (p.kind === "look") {
      const c = judgeLook(look ?? { found: false, objects: [], skipped: 0 }, [text])[0]!;
      if (c.value.startsWith("unknown claim")) return { text, ok: false, value: `unknown claim; claims: ${CLAIM_SHAPES.join("; ")}` };
      if (!look) return { text, ok: false, value: "the frame was not measured" };
      return { text, ok: c.ok, value: c.value };
    }
    if (p.kind === "count") {
      const k = all.filter((t) => globMatch(p.glob, t.name)).length;
      const ok = p.range.test(k);
      // only the largest objects are read (max_objects): the count is of those
      return { text, ok, value: `${k} match${f.skipped ? ` (of the ${f.units.length} objects read; ${f.skipped} smaller ones were not)` : ""}`, ...(!ok && f.skipped ? { fix: "raise max_objects (up to 200) so every object is read" } : {}) };
    }
    const As = findAll(all, p.a);
    const LIMIT = 200;
    if (p.kind === "unary" && (p.what === "exists" || p.what === "missing")) {
      const exists = As.length > 0;
      const want = (p.what === "exists") !== p.not;
      return { text, ok: exists === want, value: exists ? `found ${As.map((t) => t.name).slice(0, 4).join(", ")}` : `no object "${p.a}"${nearestNames(all, p.a)}` };
    }
    if (!As.length) return { text, ok: false, value: `no object "${p.a}"${nearestNames(all, p.a)}` };
    let Bs: Thing[] = [];
    let toCamera = false;
    if (p.kind === "relation") {
      // "camera" is the camera unless an object is named exactly that
      Bs = findAll(all, p.b, false);
      if (!Bs.length && p.b.toLowerCase() === "camera" && f.camera) toCamera = true;
      else if (!Bs.length) Bs = findAll(all, p.b);
      if (!Bs.length && !toCamera) return { text, ok: false, value: `no object "${p.b}"${nearestNames(all, p.b)}` };
    }
    const results: { a: string; ok: boolean; value: string; fix?: string }[] = [];
    for (const A of As.slice(0, LIMIT)) {
      let r: { ok: boolean; value: string; fix?: string };
      if (p.kind === "measure") {
        if (!A.box) r = { ok: false, value: "no triangles to measure" };
        else {
          const d = dims(A.box);
          const v = p.what === "height" ? d[1] : p.what === "length" ? Math.max(d[0], d[2]) : Math.min(d[0], d[2]);
          const ok = p.range.test(v);
          const want = p.range.nearest(v);
          r = { ok, value: `${p.what} ${n(v)}`, ...(ok || !(v > 0) ? {} : { fix: `${A.name}.scale.multiplyScalar(${Number((want / v).toPrecision(3))}) for ${p.what} ${n(want)}` }) };
        }
      } else if (p.kind === "unary") r = unaryJudge(p.what, A, f, look, p.within);
      else if (toCamera) {
        if (p.rel !== "faces") return { text, ok: false, value: `"camera" works with faces; for the others name an object` };
        const c = f.camera!.position;
        r = facing(A, [c[0] - A.position[0], c[1] - A.position[1], c[2] - A.position[2]], "camera", p.within, size);
      } else {
        const others = Bs.filter((B) => B.name !== A.name);
        if (!others.length) r = { ok: false, value: `${A.name} is ${p.b}` };
        else {
          // against several objects (a glob), a relation holds when it holds against all of them; "not" when against none
          const each = others.slice(0, LIMIT).map((B) => ({ B, r: relate(p.rel, A, B, f, p.within) }));
          const bad = p.not ? each.find((x) => x.r.ok || x.r.unmeasured) : each.find((x) => !x.r.ok);
          r = bad ? { ok: false, value: `${others.length > 1 ? `${bad.B.name}: ` : ""}${bad.r.value}`, ...(!p.not && bad.r.fix ? { fix: bad.r.fix } : {}) } : { ok: true, value: each[0]!.r.value };
          if (p.not) r = bad ? { ok: false, value: r.value, ...(bad.r.unmeasured ? {} : { fix: notFix(p.rel, A.name, bad.B.name, f) }) } : { ok: true, value: each[0]!.r.value };
        }
      }
      if (p.kind === "unary" && p.not) r = r.ok ? { ok: false, value: r.value } : { ok: true, value: r.value };
      results.push({ a: A.name, ...r });
    }
    const failed = results.filter((x) => !x.ok);
    const many = results.length > 1;
    const unseen = As.length - results.length;
    if (!failed.length) return { text, ok: true, value: many ? `all ${results.length} hold${unseen > 0 ? ` (${unseen} more matches not checked)` : ""}` : results[0]!.value };
    const first = failed[0]!;
    return { text, ok: false, value: many ? `${failed.length} of ${results.length} fail${unseen > 0 ? ` (${unseen} more not checked)` : ""}; ${first.a}: ${first.value}` : first.value, ...(first.fix ? { fix: first.fix } : {}) };
  });
}

function notFix(rel: Relation, a: string, b: string, f: LayoutFacts): string {
  const n = (x: number) => fmt(x, f.size ?? 10);
  const x = f.intersections.find((i) => (i.a === a && i.b === b) || (i.a === b && i.b === a));
  if (x && (rel === "intersects" || rel === "touches")) {
    const sign = (x.a === a ? x.sign : -x.sign) > 0 ? "+" : "-";
    return `move ${a} by ${sign}${n(x.depth + (f.tolerance ?? 0))} along ${x.axis} to clear ${b}`;
  }
  if (rel === "touches" || rel === "intersects" || rel === "near") return `move ${a} away from ${b} by more than ${n(f.tolerance ?? 0)}`;
  return `move ${a} so it is not ${rel} ${b}`;
}

/* ------------------------------------------------------------------------------------------------ spec files */

export class LayoutSpecError extends Error {}

const SPEC_KEYS = ["expect", "allow", "checks", "tolerance", "wait", "steps", "seed", "entry", "root", "width", "height", "maxObjects"] as const;

/** Reads a layout spec (JSON). Unknown keys and bad values are errors that name the valid ones. */
export function parseLayoutSpec(text: string, file = "spec"): LayoutSpec {
  if (text.length > 1_000_000) throw new LayoutSpecError(`${file}: larger than 1 MB`);
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch (e) {
    throw new LayoutSpecError(`${file}: not JSON (${(e as Error).message})`);
  }
  if (Array.isArray(v)) v = { expect: v };
  if (!v || typeof v !== "object") throw new LayoutSpecError(`${file}: must be an object like {"expect": ["Crate on Table"]} or a list of claims`);
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    if (!(SPEC_KEYS as readonly string[]).includes(k)) {
      const near = SPEC_KEYS.find((s) => levenshtein(k.toLowerCase(), s.toLowerCase(), 3) <= 2);
      throw new LayoutSpecError(`${file}: unknown key "${k.slice(0, 40)}"${near ? ` (did you mean "${near}"?)` : ""}; keys: ${SPEC_KEYS.join(", ")}`);
    }
  }
  const strings = (k: string, max: number): string[] | undefined => {
    const x = o[k];
    if (x === undefined) return undefined;
    if (!Array.isArray(x) || !x.every((s) => typeof s === "string" && s.length <= 300) || x.length > max) throw new LayoutSpecError(`${file}: "${k}" must be a list of at most ${max} strings`);
    return x as string[];
  };
  const number = (k: string, min: number, max: number, whole = false): number | undefined => {
    const x = o[k];
    if (x === undefined) return undefined;
    if (typeof x !== "number" || !Number.isFinite(x) || x < min || x > max || (whole && !Number.isInteger(x))) throw new LayoutSpecError(`${file}: "${k}" must be a ${whole ? "whole " : ""}number from ${min} to ${max}`);
    return x;
  };
  const str = (k: string): string | undefined => {
    const x = o[k];
    if (x === undefined) return undefined;
    if (typeof x !== "string" || !x || x.length > 500) throw new LayoutSpecError(`${file}: "${k}" must be a path`);
    return x;
  };
  const checks = strings("checks", 20);
  for (const c of checks ?? []) if (!(AUTO_CHECKS as readonly string[]).includes(c)) throw new LayoutSpecError(`${file}: unknown check "${c}"; checks: ${AUTO_CHECKS.join(", ")}`);
  let steps: PlayStep[] | undefined;
  if (o["steps"] !== undefined) {
    try {
      steps = parsePlaySteps(o["steps"]);
    } catch (e) {
      throw new LayoutSpecError(`${file}: steps: ${(e as Error).message}`);
    }
  }
  const spec: LayoutSpec = {};
  const put = <K extends keyof LayoutSpec>(k: K, val: LayoutSpec[K] | undefined) => {
    if (val !== undefined) spec[k] = val;
  };
  put("expect", strings("expect", 200));
  put("allow", strings("allow", 100));
  put("checks", checks as LayoutRule[] | undefined);
  put("tolerance", number("tolerance", 0, 1e6));
  put("wait", number("wait", 0, 30000, true));
  put("steps", steps);
  put("seed", number("seed", 0, 2 ** 31, true));
  put("entry", str("entry"));
  put("root", str("root"));
  put("width", number("width", 16, 4096, true));
  put("height", number("height", 16, 4096, true));
  put("maxObjects", number("maxObjects", 1, 200, true));
  return spec;
}

/* ------------------------------------------------------------------------------------------------ run */

const NAME_MAX = 120;

/** Object names come from the page and can be any length: cut every one short before anything walks or prints them. */
export function boundFacts(f: LayoutFacts): LayoutFacts {
  const c = (x: string): string => (typeof x === "string" && x.length > NAME_MAX ? `${x.slice(0, NAME_MAX)}...` : x);
  for (const u of f.units ?? []) {
    u.name = c(u.name);
    if (u.support) u.support.on = c(u.support.on);
    if (u.buried) u.buried = c(u.buried);
    if (u.below) for (const b of u.below) b.name = c(b.name);
  }
  for (const n of f.nodes ?? []) {
    n.name = c(n.name);
    if (n.of) n.of = c(n.of);
  }
  for (const x of f.intersections ?? []) {
    x.a = c(x.a);
    x.b = c(x.b);
  }
  for (const z of f.zfight ?? []) {
    z.a = c(z.a);
    z.b = c(z.b);
    z.meshA = c(z.meshA);
    z.meshB = c(z.meshB);
  }
  if (f.triangles?.capped) f.triangles.capped = f.triangles.capped.map(c);
  return f;
}

/** Opens the page headless, lets it run (and the steps), reads the world and the frame, and judges both. */
export async function layout(opts: LayoutOptions): Promise<LayoutResult> {
  const o = await openRunPage(opts);
  try {
    let facts: LayoutFacts = { found: false, why: "the page did not load", units: [], nodes: [], intersections: [], zfight: [], skipped: 0, triangles: { read: 0, total: 0, capped: [] } };
    let look: LookReport | undefined;
    const maxObjects = Math.max(1, Math.min(200, opts.maxObjects ?? 60));
    if (o.loaded) {
      await settle(o.page, opts.wait ?? 1500);
      if (opts.steps?.length) await runSteps(o, opts.steps);
      await settle(o.page, 50);
      facts = boundFacts((await o.page.evaluate(layoutEval({ maxObjects, tolerance: opts.tolerance ?? 0, triangleCap: opts.triangleCap ?? 300_000 }))) as LayoutFacts);
      // the frame (three_look's numbers) only when something needs it: the black check, or a claim about light or the frame
      const lookClaims = (opts.expect ?? []).some((c) => { const p = parseLayoutClaim(c); return p.kind === "look" || (p.kind === "unary" && p.what === "lit"); });
      // the frame costs a render per object: only when an object can render black (metal without an environment, no normals)
      const suspect = facts.units.some((u) => u.material.lit && !u.material.emissive && ((u.material.metalness >= 0.9 && !u.material.envMap) || u.material.normals === false));
      const black = opts.auto !== false && (opts.checks ?? AUTO_CHECKS).includes("black") && suspect;
      if (facts.found && facts.units.length && (black || lookClaims)) look = (await o.page.evaluate(lookEval(160, Math.min(40, maxObjects)))) as LookReport;
    }
    const findings = opts.auto === false && facts.found ? [] : layoutFindings(facts, look, { ...(opts.allow ? { allow: opts.allow } : {}), ...(opts.checks ? { checks: opts.checks } : {}) });
    const claims = judgeLayout(facts, look, opts.expect ?? []);
    const errors = o.issues.filter((i) => i.severity === "error");
    const ok = facts.found && !findings.some((x) => x.severity === "error") && claims.every((c) => c.ok) && !errors.length;
    return { ok, clean: ok && !findings.some((x) => x.severity === "warn"), url: o.url, facts, ...(look ? { look } : {}), findings, claims, issues: o.issues };
  } finally {
    await o.close();
  }
}

/* ------------------------------------------------------------------------------------------------ text */

export function formatLayout(r: Pick<LayoutResult, "ok" | "clean" | "url" | "facts" | "findings" | "claims" | "issues">, opts: { maxObjects?: number; maxFindings?: number } = {}): string {
  const f = r.facts;
  const size = f.size ?? 10;
  const n = (x: number) => fmt(x, size);
  const status = !r.ok ? "FAIL" : r.clean ? "OK" : "WARN";
  const out = [`Threesmith layout: ${status} – ${r.url}`];
  if (f.found && f.units.length) {
    const ground = f.units.filter((u) => u.ground && u.box).map((u) => u.name);
    out.push(`${f.units.length} object(s)${f.skipped ? ` (+${f.skipped} smaller not checked)` : ""}, scene ${n(size)} across, tolerance ${Number((f.tolerance ?? 0).toPrecision(2))}; ${f.triangles.read} triangles read${ground.length ? `; ground: ${ground.slice(0, 3).join(", ")}${ground.length > 3 ? ", ..." : ""}` : ""}`);
  }
  const cap = opts.maxFindings ?? 20;
  for (const x of r.findings.slice(0, cap)) {
    out.push(`${x.severity === "error" ? "✖" : x.severity === "warn" ? "▲" : "·"} [${x.rule}] ${x.message}`);
    if (x.fix) out.push(`    fix: ${x.fix}`);
  }
  if (r.findings.length > cap) out.push(`  +${r.findings.length - cap} more finding(s)`);
  if (f.found && f.units.length && !r.findings.some((x) => x.severity !== "info")) out.push("No layout problems found: nothing floats, sinks, cuts through, z-fights or is far off its real size.");
  if (r.claims.length) {
    out.push(`Claims: ${r.claims.filter((c) => c.ok).length}/${r.claims.length} hold`);
    // the failed ones first, at most 100 lines of claims, each cut at 400 characters
    const clip = (x: string): string => (x.length > 400 ? `${x.slice(0, 400)}...` : x);
    const shown = [...r.claims.filter((c) => !c.ok), ...r.claims.filter((c) => c.ok)].slice(0, 100);
    for (const c of shown) {
      out.push(`  ${c.ok ? "✓" : "✗"} ${clip(c.text)} (${clip(c.value)})`);
      if (!c.ok && c.fix) out.push(`      fix: ${clip(c.fix)}`);
    }
    if (r.claims.length > shown.length) out.push(`  +${r.claims.length - shown.length} more claim(s)`);
  }
  const objs = f.units.filter((u) => u.box);
  const ocap = opts.maxObjects ?? 12;
  if (objs.length) {
    out.push("Objects (size w x h x d; bottom; resting on):");
    for (const u of objs.slice(0, ocap)) {
      const d = dims(u.box!);
      const rest = u.ground ? "ground" : u.buried ? `buried in ${u.buried}` : u.air !== undefined ? `${n(u.air)} above the ground, nothing under it` : u.support ? (u.support.min > (f.tolerance ?? 0) ? `${n(u.support.min)} above ${u.support.on}` : u.support.max < -(f.tolerance ?? 0) ? `${n(-u.support.min)} into ${u.support.on}` : `on ${u.support.on}`) : "-";
      out.push(`  ${u.name}: ${d.map(n).join(" x ")}; y ${n(u.box![1])}; ${rest}`);
    }
    if (objs.length > ocap) out.push(`  +${objs.length - ocap} more`);
  }
  const errors = r.issues.filter((i) => i.severity === "error");
  for (const e of errors.slice(0, 5)) out.push(`error [${e.kind}] ${e.message.split("\n")[0]}`);
  return out.join("\n");
}
