import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { findChromium } from "../src/check/browser.js";
import {
  boundFacts,
  formatLayout,
  globMatch,
  judgeLayout,
  layout,
  layoutFindings,
  parseLayoutClaim,
  parseLayoutSpec,
  parseRange,
  realSize,
  type Box6,
  type LayoutFacts,
  type LayoutUnit,
} from "../src/check/layout.js";
import type { LookReport } from "../src/check/look.js";
import { createServer } from "../src/mcp/server.js";
import { layoutData } from "../src/mcp/structured.js";
import { gamePage } from "./run-helpers.js";

const have = !!findChromium();

const unit = (name: string, box: Box6, extra: Partial<LayoutUnit> = {}): LayoutUnit => ({
  name,
  type: "Mesh",
  meshes: 1,
  triangles: 12,
  capped: false,
  position: [(box[0] + box[3]) / 2, box[1], (box[2] + box[5]) / 2],
  forward: [0, 0, 1],
  up: [0, 1, 0],
  material: { lit: true, color: 0.6, metalness: 0, emissive: false, envMap: false },
  box,
  cam: [(box[0] + box[3]) / 2, (box[1] + box[4]) / 2, 10 - (box[2] + box[5]) / 2],
  points: 4,
  ground: false,
  ...extra,
});

const facts = (units: LayoutUnit[], extra: Partial<LayoutFacts> = {}): LayoutFacts => ({
  found: true,
  size: 20,
  tolerance: 0.02,
  camera: { type: "PerspectiveCamera", position: [0, 5, 10], forward: [0, -0.4, -0.9], near: 0.1, far: 100, ortho: false, logDepth: false },
  units,
  nodes: [],
  intersections: [],
  zfight: [],
  skipped: 0,
  triangles: { read: 100, total: 100, capped: [] },
  ...extra,
});

const ground = unit("Ground", [-10, 0, -10, 10, 0, 10], { ground: true, position: [0, 0, 0] });
const table = unit("Table", [-1, 0, -0.5, 1, 0.78, 0.5], { support: { on: "Ground", min: 0, max: 0, hits: 4 }, below: [{ name: "Ground", gap: 0 }] });

describe("layout: the claim language", () => {
  it("reads relations, negations, within, unary claims, measures and counts", () => {
    expect(parseLayoutClaim("Crate on Table")).toMatchObject({ kind: "relation", a: "Crate", b: "Table", rel: "on", not: false });
    expect(parseLayoutClaim("Coffee table is in front of the Sofa")).toMatchObject({ kind: "relation", a: "Coffee table", b: "Sofa", rel: "in front of" });
    expect(parseLayoutClaim("Lamp post not intersecting Bench")).toMatchObject({ kind: "relation", a: "Lamp post", b: "Bench", rel: "intersects", not: true });
    expect(parseLayoutClaim("Lamp apart from Bench")).toMatchObject({ rel: "touches", not: true });
    expect(parseLayoutClaim("Lamp near Bench within 2")).toMatchObject({ rel: "near", within: 2 });
    expect(parseLayoutClaim("Robot faces camera within 20°")).toMatchObject({ rel: "faces", b: "camera", within: 20 });
    expect(parseLayoutClaim("Robot is not lit")).toMatchObject({ kind: "unary", a: "Robot", what: "lit", not: true });
    expect(parseLayoutClaim("Car real size")).toMatchObject({ kind: "unary", what: "real size" });
    expect(parseLayoutClaim("Tree height 4..12")).toMatchObject({ kind: "measure", a: "Tree", what: "height" });
    expect(parseLayoutClaim("count Tree* >= 3")).toMatchObject({ kind: "count", glob: "Tree*" });
    for (const c of ["car visible >= 5%", "car in view", "car not cut", "frame not dark", "background <= 70%"]) expect(parseLayoutClaim(c).kind, c).toBe("look");
    expect(parseLayoutClaim("Lamp near Bench within x").kind).toBe("unknown");
  });

  it("reads ranges", () => {
    expect(parseRange("1.5..2")!.test(1.7)).toBe(true);
    expect(parseRange("1.5..2")!.test(2.1)).toBe(false);
    expect(parseRange(">= 4")!.test(4)).toBe(true);
    expect(parseRange("~1.8")!.test(2)).toBe(true);
    expect(parseRange("~1.8")!.test(2.2)).toBe(false);
    expect(parseRange("1.8 ±10%")!.test(1.95)).toBe(true);
    expect(parseRange("1.8 +-10%")!.test(2.1)).toBe(false);
    expect(parseRange("2 m")!).toBeUndefined();
    expect(parseRange("3..1")).toBeUndefined();
    expect(parseRange("abc")).toBeUndefined();
    expect(parseRange("1..2 m")!.test(1.5)).toBe(true);
    const t = Date.now();
    expect(parseRange(" ".repeat(100000) + "x")).toBeUndefined();
    expect(parseLayoutClaim("a ".repeat(100) + "on b")).toMatchObject({ kind: "relation", b: "b" });
    expect(parseLayoutClaim("a ".repeat(50000) + "on b").kind).toBe("look"); // read up to 300 characters
    expect(Date.now() - t).toBeLessThan(1000);
  });

  it("matches globs case-insensitively and in linear-ish time", () => {
    expect(globMatch("Tree*", "tree_03")).toBe(true);
    expect(globMatch("*lamp*", "Street Lamp 2")).toBe(true);
    expect(globMatch("Wheel?", "Wheel1")).toBe(true);
    expect(globMatch("Wheel?", "Wheel12")).toBe(false);
    const t = Date.now();
    expect(globMatch("*a*a*a*a*a*a*a*a*b", "a".repeat(20000))).toBe(false);
    expect(Date.now() - t).toBeLessThan(2000);
  });

  it("knows the real size of named things, and leaves generic names alone", () => {
    expect(realSize("Tree", [0, 0, 0, 0.05, 0.09, 0.05])!.factor).toBeLessThan(0.05);
    expect(realSize("car_01", [0, 0, 0, 4.2, 1.5, 1.8])!.factor).toBe(1);
    expect(realSize("StreetLamp", [0, 0, 0, 0.3, 450, 0.3])).toBeDefined();
    expect(realSize("Box", [0, 0, 0, 100, 100, 100])).toBeUndefined();
    expect(realSize("Mesh", [0, 0, 0, 100, 100, 100])).toBeUndefined();
  });

  it("reads a spec file and names what is wrong in it", () => {
    expect(parseLayoutSpec('["Crate on Table"]')).toEqual({ expect: ["Crate on Table"] });
    expect(parseLayoutSpec('{"expect":["a on b"],"allow":["Drone"],"checks":["floating"],"tolerance":0.01,"steps":[{"type":"frames","n":2}]}')).toMatchObject({ allow: ["Drone"], checks: ["floating"], tolerance: 0.01 });
    expect(() => parseLayoutSpec('{"expct":[]}')).toThrow(/unknown key "expct" \(did you mean "expect"\?\)/);
    expect(() => parseLayoutSpec('{"checks":["gravity"]}')).toThrow(/unknown check "gravity"/);
    expect(() => parseLayoutSpec('{"tolerance":-1}')).toThrow(/tolerance/);
    expect(() => parseLayoutSpec("{")).toThrow(/not JSON/);
    expect(() => parseLayoutSpec('{"steps":[{"type":"fly"}]}')).toThrow(/steps/);
  });
});

describe("layout: findings from facts", () => {
  it("floating, with the gap to lower it by; high in the air is left alone", () => {
    const crate = unit("Crate", [-0.25, 1.08, -0.25, 0.25, 1.58, 0.25], { support: { on: "Table", min: 0.3, max: 0.3, hits: 4 } });
    const cloud = unit("Cloud", [0, 9, 0, 2, 10, 2], { support: { on: "Ground", min: 9, max: 9, hits: 4 } });
    const f = layoutFindings(facts([ground, table, crate, cloud]));
    expect(f.map((x) => x.rule)).toEqual(["floating"]);
    expect(f[0]!.message).toBe("Crate floats 0.3 above Table: none of its 4 lowest points touches it.");
    expect(f[0]!.fix).toContain("lower Crate by 0.3");
  });

  it("sunk, with the centred-origin hint when it is half its height", () => {
    const car = unit("Car", [-2, -0.75, -1, 2, 0.75, 1], { support: { on: "Road", min: -0.75, max: -0.72, hits: 8 } });
    const rock = unit("Rock", [3, -0.1, 3, 4, 0.9, 4], { support: { on: "Ground", min: -0.1, max: -0.08, hits: 5 } });
    const f = layoutFindings(facts([ground, car, rock]));
    expect(f.map((x) => `${x.rule} ${x.objects[0]}`)).toEqual(["sunk Car", "sunk Rock"]);
    expect(f[0]!.message).toContain("Car is sunk 0.75 into Road (50% of its height of 1.5)");
    expect(f[0]!.fix).toContain("its origin is at its centre");
    expect(f[1]!.fix).toBe("raise Rock by 0.1 (world y)");
  });

  it("intersections (not again when it is the sink), z-fighting, allow and the checks list", () => {
    const lamp = unit("Lamp", [-0.1, 0, -0.1, 0.1, 4, 0.1], { support: { on: "Ground", min: 0, max: 0, hits: 8 } });
    const bench = unit("Bench", [-0.9, 0, -0.25, 0.9, 0.9, 0.25], { support: { on: "Ground", min: 0, max: 0, hits: 4 } });
    const sunk = unit("Pot", [0.2, 0.5, 0, 0.4, 0.9, 0.2], { support: { on: "Table", min: -0.28, max: -0.25, hits: 4 } });
    const f0 = facts([ground, table, lamp, bench, sunk], {
      intersections: [
        { a: "Lamp", b: "Bench", depth: 0.2, axis: "z", sign: 1, at: [0, 0.45, 0], crossings: 40, overlap: [0.2, 0.9, 0.2] },
        { a: "Pot", b: "Table", depth: 0.28, axis: "y", sign: 1, at: [0.3, 0.7, 0.1], crossings: 6, overlap: [0.2, 0.28, 0.2] },
      ],
      zfight: [{ a: "Road", b: "Ground", meshA: "Road", meshB: "Ground", normal: [0, 1, 0], offset: 0, gap: 0, limit: 0.0007, area: 240, at: [0, 0, 0] }],
    });
    const f = layoutFindings(f0);
    expect(f.map((x) => `${x.rule} ${x.objects.join("/")}`)).toEqual(["sunk Pot/Table", "intersecting Lamp/Bench", "z-fighting Road/Ground"]);
    expect(f[1]!.fix).toBe("move Lamp by +0.2 along z (or Bench by -0.2) to clear their boxes");
    expect(f[2]!.message).toContain("lie in one plane (y = 0)");
    expect(f[2]!.fix).toContain("polygonOffset");
    expect(layoutFindings(f0, undefined, { allow: ["Lamp", "Road"] }).map((x) => x.rule)).toEqual(["sunk"]);
    expect(layoutFindings(f0, undefined, { allow: ["*"] })).toEqual([]);
    expect(layoutFindings(f0, undefined, { checks: ["z-fighting"] }).map((x) => x.rule)).toEqual(["z-fighting"]);
  });

  it("one scale finding for a scene in centimetres, one per object otherwise", () => {
    const cm = facts([ground, unit("Car", [0, 0, 0, 420, 150, 180]), unit("Tree", [10, 0, 10, 300, 900, 300]), unit("House", [0, 0, 0, 1000, 700, 800])], { size: 2000, tolerance: 2 });
    const f = layoutFindings(cm, undefined, { checks: ["scale"] });
    expect(f.map((x) => x.rule)).toEqual(["scene-scale"]);
    expect(f[0]!.message).toContain("modelled in centimetres?");
    expect(f[0]!.fix).toContain("scale the content by 0.02 once");
    const one = layoutFindings(facts([ground, unit("Car", [0, 0, 0, 4.2, 1.5, 1.8]), unit("Tree", [0, 0, 0, 0.05, 0.09, 0.05])]), undefined, { checks: ["scale"] });
    expect(one.map((x) => `${x.rule} ${x.objects[0]}`)).toEqual(["scale Tree"]);
    expect(one[0]!.message).toContain("about 44x too small");
  });

  it("black: a light lit material that renders black in a frame that is not dark", () => {
    const look: LookReport = { found: true, skipped: 0, frame: { width: 400, height: 300, luma: 90, dark: 0.1, bright: 0, background: 0.4, transparent: 0, content: null }, objects: [{ name: "Robot", visible: 0.01, silhouette: 0.01, box: null, center: [0.5, 0.5], cut: [], luma: 2, meshes: 3 }, { name: "Tyre", visible: 0.01, silhouette: 0.01, box: null, center: [0.5, 0.5], cut: [], luma: 3, meshes: 1 }] };
    const robot = unit("Robot", [0, 0, 0, 1, 2, 1], { material: { lit: true, color: 0.72, metalness: 1, emissive: false, envMap: false }, support: { on: "Ground", min: 0, max: 0, hits: 4 } });
    const tyre = unit("Tyre", [2, 0, 0, 3, 1, 1], { material: { lit: true, color: 0.01, metalness: 0, emissive: false, envMap: false }, support: { on: "Ground", min: 0, max: 0, hits: 4 } });
    const f = layoutFindings(facts([ground, robot, tyre]), look);
    expect(f.map((x) => `${x.rule} ${x.objects[0]}`)).toEqual(["black Robot"]);
    expect(f[0]!.message).toContain("metal (metalness 1) with no environment map");
    expect(layoutFindings(facts([ground, robot]), { ...look, frame: { ...look.frame!, luma: 10 } })).toEqual([]);
  });

  it("no scene, and sampled triangles, are said", () => {
    expect(layoutFindings({ ...facts([]), found: false, why: "no scene" })[0]!.rule).toBe("no-scene");
    expect(layoutFindings(facts([])).map((x) => x.rule)).toEqual(["no-scene"]);
    expect(layoutFindings(facts([ground], { triangles: { read: 10, total: 900000, capped: ["Terrain"] } }))[0]!.message).toContain("Read 10 of 900000 triangles");
  });
});

describe("layout: claims judged on facts", () => {
  const crate = unit("Crate", [-0.25, 1.08, -0.25, 0.25, 1.58, 0.25], { support: { on: "Table", min: 0.3, max: 0.3, hits: 4 }, below: [{ name: "Table", gap: 0.3 }] });
  const lamp = unit("Lamp", [-3.1, 0, -0.1, -2.9, 4, 0.1], { support: { on: "Ground", min: 0, max: 0, hits: 4 }, below: [{ name: "Ground", gap: 0 }], forward: [0, 0, -1] });
  const trees = [1, 2, 3].map((i) => unit(`Tree_0${i}`, [i * 3, 0, -5, i * 3 + 2, 5, -3], { support: { on: "Ground", min: 0, max: 0, hits: 4 } }));
  const f = facts([ground, table, crate, lamp, ...trees], { nodes: [{ name: "Top", type: "Mesh", of: "Table", box: [-1, 0.72, -0.5, 1, 0.78, 0.5], cam: [0, 0.75, 10], position: [0, 0.75, 0], forward: [0, 0, 1], up: [0, 1, 0] }] });
  const judge = (c: string) => judgeLayout(f, undefined, [c])[0]!;

  it("on, above, below, inside, near, with what was measured and the fix", () => {
    expect(judge("Table on Ground")).toMatchObject({ ok: true, value: "resting on Ground" });
    expect(judge("Crate on Table")).toMatchObject({ ok: false, value: "0.3 above Table", fix: "lower Crate by 0.3" });
    expect(judge("Crate above Top")).toMatchObject({ ok: true });
    expect(judge("Top below Crate").ok).toBe(true);
    expect(judge("Crate inside Table")).toMatchObject({ ok: false, value: "sticks out 0.8" });
    expect(judge("Lamp near Table within 1")).toMatchObject({ ok: false, value: "1.9 apart", fix: "move Lamp 0.9 closer to Table" });
    expect(judge("Lamp near Table within 2").ok).toBe(true);
    expect(judge("Lamp not near Table within 1").ok).toBe(true);
    expect(judge("Lamp near Table").ok).toBe(true); // within the size of the larger of the two by default
  });

  it("left, right, in front, behind seen from the camera; faces; upright; grounded", () => {
    expect(judge("Lamp left of Table").ok).toBe(true);
    expect(judge("Lamp right of Table")).toMatchObject({ ok: false });
    expect(judge("Tree_01 behind Table").ok).toBe(true);
    expect(judge("Table in front of Tree_01").ok).toBe(true);
    expect(judge("Table faces camera")).toMatchObject({ ok: true });
    const away = judge("Lamp faces camera");
    expect(away.ok).toBe(false);
    expect(away.value).toMatch(/^\d+° off/);
    expect(away.fix).toContain("Lamp.lookAt(camera.position)");
    expect(judge("Table upright").ok).toBe(true);
    expect(judge("Crate grounded")).toMatchObject({ ok: false, fix: "lower Crate by 0.3" });
    expect(judge("Crate floats")).toMatchObject({ ok: true, value: "0.3 above Table" });
    expect(judge("Table floats").ok).toBe(false);
    expect(judge("Crate is not grounded").ok).toBe(true);
  });

  it("left and right are judged on the screen: a perspective camera projects by depth, an orthographic one does not", () => {
    // Near: 1 right of the view axis at depth 2 (x/depth 0.5); Far: 3 right of it at depth 10 (x/depth 0.3). In camera
    // space Near has the smaller x, but through a perspective camera it is drawn further right than Far.
    const near = unit("Near", [0.5, 0, -0.5, 1.5, 1, 0.5], { cam: [1, 0.5, 2] });
    const far = unit("Far", [2.5, 0, -0.5, 3.5, 1, 0.5], { cam: [3, 0.5, 10] });
    const persp = facts([ground, near, far]);
    const pj = (c: string) => judgeLayout(persp, undefined, [c])[0]!;
    expect(pj("Near right of Far")).toMatchObject({ ok: true, value: "x/depth 0.5 vs 0.3 across the view (perspective)" });
    expect(pj("Far left of Near").ok).toBe(true);
    const wrong = pj("Near left of Far");
    expect(wrong.ok).toBe(false);
    expect(wrong.fix).toContain("move Near 0.44 further left"); // (0.5 - 0.3) * depth 2 + 2 * tolerance
    expect(pj("Near not left of Far").ok).toBe(true);
    const ortho = facts([ground, near, far], { camera: { ...persp.camera!, type: "OrthographicCamera", ortho: true } });
    const oj = (c: string) => judgeLayout(ortho, undefined, [c])[0]!;
    expect(oj("Near left of Far")).toMatchObject({ ok: true, value: "x 1 vs 3 across the view" });
    expect(oj("Near right of Far").ok).toBe(false);
    // behind the camera nothing is left or right on the screen, with or without "not"
    const back = facts([ground, near, unit("Back", [-1, 0, -1, 0, 1, 0], { cam: [-0.5, 0.5, -4] })]);
    expect(judgeLayout(back, undefined, ["Back left of Near"])[0]).toMatchObject({ ok: false, value: "Back is behind the camera" });
    expect(judgeLayout(back, undefined, ["Back not right of Near"])[0]!.ok).toBe(false);
  });

  it("a negated claim that cannot be measured fails instead of passing", () => {
    const noCam = facts([ground, unit("A", [0, 0, 0, 1, 1, 1], { cam: null }), unit("B", [2, 0, 0, 3, 1, 1], { cam: null })], { camera: undefined });
    expect(judgeLayout(noCam, undefined, ["A left of B"])[0]).toMatchObject({ ok: false, value: "no camera to see it from" });
    expect(judgeLayout(noCam, undefined, ["A not left of B"])[0]).toMatchObject({ ok: false, value: "no camera to see it from" });
    expect(judgeLayout(noCam, undefined, ["A not behind B"])[0]!.ok).toBe(false);
  });

  it("globs apply to every match; counts; measures; names that do not exist", () => {
    expect(judge("Tree_* on Ground")).toMatchObject({ ok: true, value: "all 3 hold" });
    expect(judge("count Tree* == 3").ok).toBe(true);
    expect(judge("Tree* height 4..12").ok).toBe(true);
    expect(judge("Tree_01 height 6..8")).toMatchObject({ ok: false, value: "height 5", fix: "Tree_01.scale.multiplyScalar(1.2) for height 6" });
    expect(judge("Boat exists").ok).toBe(false);
    expect(judge("Boat missing").ok).toBe(true);
    expect(judge("Tabel on Ground")).toMatchObject({ ok: false, value: 'no object "Tabel" (did you mean Table?)' });
    expect(judge("Crate dances").ok).toBe(false);
    expect(judge("Crate dances").value).toContain("<A> on <B>");
  });
});

describe("layout: review fixes", () => {
  const thing = (u: LayoutUnit[], c: string[], ex: Partial<LayoutFacts> = {}) => judgeLayout(facts(u, ex), undefined, c);

  it("grounded and floats tell the ground from objects with nothing under them, and buried ones are reported", () => {
    const air = unit("Box2", [39, 3, -1, 41, 5, 1], { air: 3, ground: false });
    const crate = unit("Crate", [-0.5, -1.7, -0.5, 0.5, -0.7, 0.5], { buried: "Ground", ground: false });
    const c = thing([ground, air, crate], ["Ground grounded", "Ground floats", "Box2 grounded", "Box2 floats", "Crate grounded", "Crate floats"]);
    expect(c.map((x) => x.ok)).toEqual([true, false, false, true, false, false]);
    expect(c[4]!.value).toContain("buried");
    const f = layoutFindings(facts([ground, air, crate]));
    expect(f.map((x) => `${x.rule} ${x.objects[0]}`).sort()).toEqual(["floating Box2", "sunk Crate"]);
    expect(f.find((x) => x.objects[0] === "Box2")!.fix).toContain("lower Box2 by 3");
  });

  it("an intersection with a flat surface is pushed out by the separating move, not the overlap length", () => {
    const f = layoutFindings(facts([ground, unit("Bench", [-0.9, 0, -0.25, 0.9, 0.9, 0.25], { support: { on: "Ground", min: 0, max: 0, hits: 4 } }), unit("Pole", [-0.05, 0, -0.05, 0.05, 4, 0.05], { support: { on: "Ground", min: 0, max: 0, hits: 4 } })], { intersections: [{ a: "Pole", b: "Bench", depth: 0.95, axis: "x", sign: 1, at: [0, 0.5, 0], crossings: 8, overlap: [0.1, 0.9, 0.1] }] }));
    expect(f[0]!.fix).toContain("move Pole by +0.95 along x");
  });

  it("strict ranges aim past the bound, and the fix passes the claim", () => {
    const r = parseRange("> 4")!;
    expect(r.test(r.nearest(2))).toBe(true);
    const l = parseRange("< 4")!;
    expect(l.test(l.nearest(6))).toBe(true);
  });

  it("names match whole words, and 'camera' is the camera unless an object is named exactly that", () => {
    const carpet = unit("Carpet", [0, 0, 0, 1, 0.02, 1], { support: { on: "Ground", min: 0, max: 0, hits: 4 } });
    expect(thing([ground, carpet], ["Car missing"])[0]!.ok).toBe(true);
    expect(thing([ground, carpet], ["Car exists"])[0]!.ok).toBe(false);
    expect(thing([ground, carpet], ["carpet exists"])[0]!.ok).toBe(true);
    const robot = unit("Robot", [0, 0, 0, 1, 2, 1], { position: [0, 1, 0], forward: [0, 0, 1], support: { on: "Ground", min: 0, max: 0, hits: 4 } });
    const sec = unit("Security Camera", [0, 2, -10, 0.5, 2.5, -9.5], { position: [0, 2, -10] });
    const f = facts([ground, robot, sec], { camera: { type: "PerspectiveCamera", position: [0, 1, 10], forward: [0, 0, -1], near: 0.1, far: 100, ortho: false, logDepth: false } });
    expect(judgeLayout(f, undefined, ["Robot faces camera"])[0]!.ok).toBe(true);
  });

  it("count says when objects were skipped; globs report how many matches were not checked", () => {
    const trees = Array.from({ length: 3 }, (_, i) => unit(`Tree${i}`, [i, 0, 0, i + 1, 4, 1], { support: { on: "Ground", min: 0, max: 0, hits: 4 } }));
    const c = thing([ground, ...trees], ["count Tree* == 70"], { skipped: 11 })[0]!;
    expect(c.ok).toBe(false);
    expect(c.value).toContain("11 smaller");
    expect(c.fix).toContain("max_objects");
  });

  it("the structured answer counts page errors, lists failed claims first and flags cut claims", () => {
    const claims = Array.from({ length: 250 }, (_, i) => ({ text: `c${i}`, ok: i !== 249, value: "v" }));
    const d = layoutData({ ok: false, clean: false, url: "u", facts: facts([ground]), findings: [], claims, issues: [{ severity: "error", kind: "page-error", message: "boom" } as never] }, 20);
    expect(d.status).toBe("FAIL");
    expect(d.errors).toBe(2);
    expect(d.claims).toHaveLength(200);
    expect(d.claims[0]!.ok).toBe(false);
    expect(d.truncated).toBe(50);
  });

  it("names from the page are cut short, and long claims and values do not flood the text", () => {
    const long = "Tree ".repeat(100_000);
    const u = unit(long, [0, 0, 0, 1, 1, 1], { support: { on: long, min: 0.5, max: 0.5, hits: 4 } });
    const f = boundFacts(facts([u], { intersections: [{ a: long, b: long, depth: 1, axis: "x", sign: 1, at: [0, 0, 0], crossings: 1, overlap: [1, 1, 1] }] }));
    expect(f.units[0]!.name.length).toBeLessThan(130);
    expect(f.intersections[0]!.a.length).toBeLessThan(130);
    const t = formatLayout({ ok: false, clean: false, url: "u", facts: f, findings: [], claims: Array.from({ length: 400 }, (_, i) => ({ text: `claim ${i}`, ok: false, value: "x".repeat(5000) })), issues: [] });
    expect(t.length).toBeLessThan(100 * 900);
    expect(t).toContain("+300 more claim(s)");
    const t0 = Date.now();
    realSize(long, [0, 0, 0, 1, 1, 1]);
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});

describe.skipIf(!have)("layout (needs Chromium)", () => {
  const repo = resolve(".");

  it("finds every mistake of examples/layout-mistakes and judges its spec", async () => {
    const spec = parseLayoutSpec(readFileSync("examples/layout-mistakes/layout.json", "utf8"));
    const r = await layout({ target: "examples/layout-mistakes", root: repo, expect: spec.expect, allow: spec.allow });
    expect(r.ok).toBe(false);
    expect(r.findings.map((x) => `${x.rule} ${x.objects.join("/")}`).sort()).toEqual(["black Robot", "floating Crate/Table", "intersecting Lamp post/Bench", "scale Tree", "sunk Car/Road", "z-fighting Road/Ground"]);
    const sunk = r.findings.find((x) => x.rule === "sunk")!;
    expect(sunk.message).toBe("Car is sunk 0.75 into Road (50% of its height of 1.5).");
    expect(r.findings.find((x) => x.rule === "floating")!.message).toContain("Crate floats 0.3 above Table");
    expect(r.claims.map((c) => `${c.ok ? "ok" : "FAIL"} ${c.text}`)).toEqual([
      "FAIL Car on Road",
      "FAIL Crate on Table",
      "ok Lamp post near Bench within 2",
      "FAIL Lamp post not intersecting Bench",
      "FAIL Robot faces camera",
      "FAIL Robot lit",
      "FAIL Tree height 4..30",
      "ok Car real size",
      "ok Bench left of Car",
      "ok count Wheel == 4",
    ]);
    // the drone hovers on purpose: allowed in the spec, reported without it
    const bare = await layout({ target: "examples/layout-mistakes", root: repo, checks: ["floating"] });
    expect(bare.findings.map((x) => x.objects[0]).sort()).toEqual(["Crate", "Drone"]);
  });

  it("finds nothing in examples/layout-mistakes-fixed, and every claim of the spec holds", async () => {
    const spec = parseLayoutSpec(readFileSync("examples/layout-mistakes-fixed/layout.json", "utf8"));
    const r = await layout({ target: "examples/layout-mistakes-fixed", root: repo, expect: spec.expect, allow: spec.allow });
    expect(r.findings).toEqual([]);
    expect(r.claims.filter((c) => !c.ok)).toEqual([]);
    expect(r.ok && r.clean).toBe(true);
    expect(formatLayout(r)).toContain("Threesmith layout: OK");
  });

  it("reads instances, posed skinned meshes and scaled parents; z-fighting follows the camera's depth precision", async () => {
    const dir = gamePage(`import * as THREE from 'three';
const renderer = new THREE.WebGLRenderer();
renderer.setSize(400, 300);
document.body.appendChild(renderer.domElement);
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x8899aa);
const camera = new THREE.PerspectiveCamera(50, 4 / 3, 0.01, 500);
camera.position.set(0, 12, 30);
camera.lookAt(0, 0, 0);
scene.add(new THREE.HemisphereLight(0xffffff, 0x444444, 2));
const m = (c) => new THREE.MeshStandardMaterial({ color: c });
const ground = new THREE.Mesh(new THREE.PlaneGeometry(60, 60), m(0x557744)); ground.name = 'Ground'; ground.rotation.x = -Math.PI / 2; scene.add(ground);
// a decal 0.5 mm above the ground, 30 m from a camera with near 0.01: inside the depth precision
const decal = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), m(0xffffff)); decal.name = 'Decal'; decal.rotation.x = -Math.PI / 2; decal.position.set(-8, 0.0005, 0); scene.add(decal);
// rocks as one InstancedMesh; a statue stands on the third rock
const rocks = new THREE.InstancedMesh(new THREE.BoxGeometry(2, 1, 2), m(0x777777), 3); rocks.name = 'Rocks';
const M = new THREE.Matrix4();
[[0, 0.5, -6], [4, 0.5, -6], [8, 0.5, -6]].forEach((p, i) => rocks.setMatrixAt(i, M.makeTranslation(p[0], p[1], p[2])));
scene.add(rocks);
const statue = new THREE.Mesh(new THREE.BoxGeometry(0.6, 2, 0.6), m(0xccbb99)); statue.name = 'Statue'; statue.position.set(8, 2, -6); scene.add(statue);
// a group scaled 2x: its child box is 2 m tall and stands on the ground
const holder = new THREE.Group(); holder.scale.setScalar(2); holder.position.set(6, 0, 4); scene.add(holder);
const tall = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), m(0x3366cc)); tall.name = 'Pillar'; tall.position.y = 0.5; holder.add(tall);
// a skinned mesh whose bone lifts it 1 m: as posed it floats 0.2 above the ground, its bind pose would be sunk
const geo = new THREE.BoxGeometry(1, 1, 1, 1, 2, 1);
const n = geo.attributes.position.count;
geo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(new Array(n * 4).fill(0), 4));
geo.setAttribute('skinWeight', new THREE.Float32BufferAttribute(new Array(n).fill([1, 0, 0, 0]).flat(), 4));
const bone = new THREE.Bone();
const skinned = new THREE.SkinnedMesh(geo, m(0xaa5533)); skinned.name = 'Puppet';
skinned.add(bone); skinned.bind(new THREE.Skeleton([bone]));
skinned.position.set(-4, -0.3, 4); bone.position.y = 1;
scene.add(skinned);
renderer.setAnimationLoop(() => renderer.render(scene, camera));
`);
    const r = await layout({ target: dir, wait: 400, expect: ["Statue on Rocks", "Pillar on Ground", "Pillar height 1.9..2.1", "Puppet floats"] });
    expect(r.claims.map((c) => [c.text, c.ok, c.value])).toEqual([
      ["Statue on Rocks", true, "resting on Rocks"],
      ["Pillar on Ground", true, "resting on Ground"],
      ["Pillar height 1.9..2.1", true, "height 2"],
      ["Puppet floats", true, "0.2 above Ground"],
    ]);
    expect(r.findings.map((x) => `${x.rule} ${x.objects.join("/")}`)).toEqual(["floating Puppet/Ground", "z-fighting Decal/Ground"]);
    // a logarithmic depth buffer has the precision: the same decal does not fight
    writeFileSync(join(dir, "main.js"), readFileSync(join(dir, "main.js"), "utf8").replace("new THREE.WebGLRenderer()", "new THREE.WebGLRenderer({ logarithmicDepthBuffer: true })"));
    const log = await layout({ target: dir, wait: 400, checks: ["z-fighting"] });
    expect(log.findings).toEqual([]);
  });

  it("reads buried and out-of-bounds objects, flat surfaces that are cut through, and the push that separates two boxes", async () => {
    const dir = gamePage(`import * as THREE from 'three';
const renderer = new THREE.WebGLRenderer();
renderer.setSize(400, 300);
document.body.appendChild(renderer.domElement);
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(50, 4 / 3, 0.1, 200);
camera.position.set(0, 12, 30);
camera.lookAt(0, 0, 0);
scene.add(new THREE.HemisphereLight(0xffffff, 0x444444, 2));
const m = (c) => new THREE.MeshStandardMaterial({ color: c, side: THREE.DoubleSide });
const add = (name, geo, x, y, z, rot) => { const o = new THREE.Mesh(geo, m(0x778899)); o.name = name; o.position.set(x, y, z); if (rot) o.rotation.x = rot; scene.add(o); return o; };
add('Ground', new THREE.PlaneGeometry(60, 60), 0, 0, 0, -Math.PI / 2);
add('Floater', new THREE.BoxGeometry(2, 2, 2), 40, 3, 0);
add('Crate', new THREE.BoxGeometry(1, 1, 1), -20, -1.2, 10);
add('Wall', new THREE.PlaneGeometry(6, 3), 10, 1.5, -10);
add('Pole', new THREE.BoxGeometry(0.2, 0.2, 4), 10, 1, -10);
add('Bench', new THREE.BoxGeometry(1.8, 0.9, 0.5), -10, 0.45, -10);
add('Post', new THREE.BoxGeometry(0.1, 4, 0.1), -10, 2, -10);
renderer.setAnimationLoop(() => renderer.render(scene, camera));
`);
    const r = await layout({ target: dir, wait: 400, expect: ["Ground grounded", "Floater grounded", "Floater floats", "Crate grounded", "Crate floats", "Pole intersects Wall", "Pole not intersecting Wall"] });
    expect(r.claims.map((c) => [c.text, c.ok])).toEqual([
      ["Ground grounded", true],
      ["Floater grounded", false],
      ["Floater floats", true],
      ["Crate grounded", false],
      ["Crate floats", false],
      ["Pole intersects Wall", true],
      ["Pole not intersecting Wall", false],
    ]);
    const by = (rule: string, a: string) => r.findings.find((x) => x.rule === rule && x.objects[0] === a);
    expect(by("sunk", "Crate")!.message).toContain("buried");
    expect(by("floating", "Floater")).toBeDefined();
    // the post stands on the ground through the bench: it cuts through it, it is not sunk into it
    expect(r.findings.some((x) => x.rule === "sunk" && x.objects[0] === "Post")).toBe(false);
    const cut = r.facts.intersections.find((x) => [x.a, x.b].includes("Post") && [x.a, x.b].includes("Bench"))!;
    expect(cut).toBeDefined();
    // the post is inside the bench's footprint: the push that clears the boxes is 0.25 + 0.05 along z, not its own 0.1 width
    expect(cut.axis).toBe("z");
    expect(cut.depth).toBeCloseTo(0.3, 2);
  });

  it.skipIf(!existsSync("dist/cli.js"))("runs from the CLI with a spec (needs npm run build)", () => {
    const cli = spawnSync("node", ["dist/cli.js", "layout", "examples/layout-mistakes", "--spec", "examples/layout-mistakes/layout.json", "--json"], { encoding: "utf8" });
    expect(cli.status).toBe(1);
    const j = JSON.parse(cli.stdout) as { ok: boolean; claims: { ok: boolean }[]; findings: { rule: string }[] };
    expect(j.ok).toBe(false);
    expect(j.claims.filter((c) => c.ok).length).toBe(4);
    expect(spawnSync("node", ["dist/cli.js", "layout", "examples/layout-mistakes-fixed", "--spec", "examples/layout-mistakes-fixed/layout.json", "--strict"], { encoding: "utf8" }).status).toBe(0);
    expect(spawnSync("node", ["dist/cli.js", "layout", "examples/demo", "--checks", "gravity"], { encoding: "utf8" }).stderr).toContain('unknown check "gravity"');
  });

  it("answers over MCP with structured output and a spec confined to the project", async () => {
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createServer({ root: repo }).connect(b);
    const c = new Client({ name: "test", version: "0" });
    await c.connect(a);
    const res = await c.callTool({ name: "three_layout", arguments: { target: "examples/layout-mistakes", spec: "examples/layout-mistakes/layout.json", checks: ["floating"] } });
    expect(res.isError).toBe(true);
    const data = res.structuredContent as { status: string; findings: { rule: string; fix?: string }[]; claims: { ok: boolean }[] };
    expect(data.status).toBe("FAIL");
    expect(data.findings.map((x) => x.rule)).toEqual(["floating"]);
    expect(data.findings[0]!.fix).toContain("lower Crate by 0.3");
    expect(data.claims).toHaveLength(10);
    // confinement is checked first: the same answer whether the file outside the project exists or not
    const real = join(mkdtempSync(join(tmpdir(), "tsl-")), "outside.json");
    writeFileSync(real, "{}");
    for (const spec of [real, "../no-such-outside.json"]) {
      const outside = await c.callTool({ name: "three_layout", arguments: { target: "examples/demo", spec } });
      expect(outside.isError).toBe(true);
      expect((outside.content as { text: string }[])[0]!.text).toContain("spec must be inside the project");
    }
    const none = await c.callTool({ name: "three_layout", arguments: { target: "examples/demo", spec: "examples/no-such.json" } });
    expect((none.content as { text: string }[])[0]!.text).toContain("spec not found");
    const bad = await c.callTool({ name: "three_layout", arguments: { target: "examples/demo", spec: "package.json" } });
    expect((bad.content as { text: string }[])[0]!.text).toContain('unknown key "name"');
    const missing = await c.callTool({ name: "three_layout", arguments: { target: "examples/no-such-page" } });
    expect((missing.content as { text: string }[])[0]!.text).toContain("path not found");
    const typo = await c.callTool({ name: "three_layout", arguments: { target: "examples/demo", expct: [] } });
    expect((typo.content as { text: string }[])[0]!.text).toContain('did you mean "expect"');
    await c.close();
  });
});
