import { describe, expect, it } from "vitest";
import { findChromium } from "../src/check/browser.js";
import { analyzeTrace, formatTrace, trace, type TraceDraw, type TraceRaw } from "../src/check/trace.js";
import { gamePage } from "./run-helpers.js";

const have = !!findChromium();

const draw = (n: number, o: Partial<TraceDraw> = {}): TraceDraw => ({ n, target: "screen", object: `o${n}`, type: "Mesh", material: "MeshBasicMaterial", program: "1 MeshBasicMaterial", mode: "triangles", count: 36, instances: 1, triangles: 12, changes: [], uniforms: 2, geometryId: 1, materialId: 1, ...o });
const raw = (draws: TraceDraw[], o: Partial<TraceRaw> = {}): TraceRaw => ({ found: true, how: "frame", draws, total: draws.length, redundant: {}, changed: {}, uniforms: 0, uploads: 0, ...o });

describe("draw trace: the numbers and the hints", () => {
  it("names what can be instanced, and leaves instanced, skinned and shadow draws out", () => {
    const draws = [1, 2, 3, 4].map((n) => draw(n, { object: `tree_${n}` }));
    draws.push(draw(5, { instances: 100, geometryId: 2, triangles: 1200 }), draw(6, { dynamic: true }), draw(7, { pass: "shadow", target: "rt2 512x512" }));
    const { summary, hints } = analyzeTrace(raw(draws));
    expect(summary).toMatchObject({ draws: 7, triangles: 12 * 6 + 1200, programs: 1, materials: 1, geometries: 2, targets: 2, programSwitches: 0 });
    expect(hints.map((h) => h.kind)).toEqual(["instance", "shadow"]);
    expect(hints[0]!.message).toBe('4 draws use the same geometry and MeshBasicMaterial (#1 tree_1, #2 tree_2, #3 tree_3, ...): one InstancedMesh draws them in 1 call (3 fewer).');
    expect(hints[1]!.message).toContain("1 of the 7 draws are shadow map passes into 1 map(s)");
    // two draws of a pair is not a pattern
    expect(analyzeTrace(raw([draw(1), draw(2)])).hints).toEqual([]);
  });

  it("names a material on many geometries, program ping-pong, redundant state and uploads", () => {
    const merge = [1, 2, 3, 4, 5].map((n) => draw(n, { geometryId: n, object: `rock_${n}`, material: 'MeshStandardMaterial "stone"' }));
    expect(analyzeTrace(raw(merge)).hints).toEqual([{ kind: "merge", message: '5 draws share MeshStandardMaterial "stone" with different geometries (#1 rock_1, #2 rock_2, #3 rock_3, ...): the ones that never move can be one geometry (BufferGeometryUtils.mergeGeometries) or a BatchedMesh, 1 call instead of 5.' }]);
    const pingpong = Array.from({ length: 8 }, (_x, i) => draw(i + 1, { geometryId: i + 1, materialId: (i % 2) + 1, program: i % 2 ? "2 B" : "1 A" }));
    const p = analyzeTrace(raw(pingpong, { redundant: { bindTexture: 5, useProgram: 2 }, changed: { useProgram: 8 }, uploads: 3, uniforms: 40 }));
    expect(p.summary).toMatchObject({ programs: 2, programSwitches: 7, redundantCalls: 7, stateChanges: 8, uploads: 3, uniforms: 40 });
    expect(p.hints.map((h) => h.kind)).toEqual(["merge", "merge", "program-switches", "redundant-state", "uploads"]);
    expect(p.hints[3]!.message).toContain("7 GL state call(s) set the value that was already set (bindTexture x5, useProgram x2)");
  });

  it("prints one line per draw, paged", () => {
    const draws = [1, 2, 3].map((n) => draw(n, { changes: n === 1 ? ["program", "texture"] : [] }));
    const { summary, hints } = analyzeTrace(raw(draws));
    const text = formatTrace({ ok: true, url: "http://x/", found: true, how: "frame", summary, hints, draws: draws.slice(0, 2), offset: 0, limit: 2, recorded: 3, redundant: {}, issues: [] });
    const lines = text.split("\n");
    expect(lines[1]).toBe("one animation frame: 3 draw(s), 36 triangles, 1 program(s), 1 material(s), 1 geometry, 1 target(s); program changed 0x, 0 state change(s), 0 redundant, 0 uniform upload(s), 0 buffer/texture upload(s)");
    expect(lines).toContain('1 [screen] Mesh "o1" · MeshBasicMaterial · prog 1 MeshBasicMaterial · 12 tris · +program +texture · 2 uniforms');
    expect(lines).toContain('2 [screen] Mesh "o2" · MeshBasicMaterial · prog 1 MeshBasicMaterial · 12 tris · no state change · 2 uniforms');
    expect(lines.at(-1)).toBe("draws 1-2 of 3: offset 2 shows the next 1.");
    expect(formatTrace({ ok: false, url: "u", found: false, why: "no renderer", summary, hints: [], draws: [], offset: 0, limit: 40, recorded: 0, redundant: {}, issues: [] })).toContain("No trace: no renderer.");
  });
});

const SCENE = `import * as THREE from 'three';
const renderer = new THREE.WebGLRenderer();
renderer.setSize(320, 240);
renderer.shadowMap.enabled = true;
document.body.appendChild(renderer.domElement);
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(60, 4 / 3, 0.1, 100);
camera.position.set(0, 2, 12);
const sun = new THREE.DirectionalLight(0xffffff, 2); sun.position.set(3, 8, 4); sun.castShadow = true; scene.add(sun);
const bark = new THREE.MeshStandardMaterial({ color: 0x885522, name: 'bark' });
const box = new THREE.BoxGeometry(1, 1, 1);
for (let i = 0; i < 6; i++) { const m = new THREE.Mesh(box, bark); m.name = 'tree_' + i; m.position.x = i * 1.5 - 4; m.castShadow = i === 0; scene.add(m); }
const stone = new THREE.MeshBasicMaterial({ color: 0x777777, name: 'stone' });
for (let i = 0; i < 5; i++) { const m = new THREE.Mesh(new THREE.SphereGeometry(0.3 + i * 0.05, 8, 6), stone); m.name = 'rock_' + i; m.position.set(i - 2, -2, 0); scene.add(m); }
const grass = new THREE.InstancedMesh(new THREE.ConeGeometry(0.1, 0.4, 4), new THREE.MeshBasicMaterial({ color: 0x33aa33 }), 50); grass.name = 'grass';
const mat = new THREE.Matrix4(); for (let i = 0; i < 50; i++) { mat.setPosition(i * 0.2 - 5, 3, 0); grass.setMatrixAt(i, mat); } scene.add(grass);
LOOP
`;

describe.skipIf(!have)("draw trace (needs Chromium)", () => {
  it("lists the draws of one frame with object, material, program, geometry and state", async () => {
    const dir = gamePage(SCENE.replace("LOOP", "renderer.setAnimationLoop(() => renderer.render(scene, camera));"));
    const r = await trace({ target: dir, wait: 500, limit: 200 });
    expect(r.ok).toBe(true);
    expect(r.how).toBe("frame");
    // 6 trees + 5 rocks + grass on screen, and the one shadow caster into the shadow map
    expect(r.summary.draws).toBe(13);
    const shadow = r.draws.filter((d) => d.pass === "shadow");
    expect(shadow).toHaveLength(1);
    expect(shadow[0]).toMatchObject({ object: "tree_0", triangles: 12 });
    expect(shadow[0]!.target).toMatch(/^rt\d+ \d+x\d+$/);
    const screen = r.draws.filter((d) => !d.pass);
    expect(screen.every((d) => d.target === "screen")).toBe(true);
    const tree = screen.find((d) => d.object === "tree_3")!;
    expect(tree).toMatchObject({ type: "Mesh", material: 'MeshStandardMaterial "bark"', mode: "triangles", count: 36, triangles: 12, instances: 1 });
    expect(tree.program).toMatch(/^\d+ MeshStandardMaterial$/);
    expect(screen.find((d) => d.object === "grass")).toMatchObject({ instances: 50, triangles: 50 * 8 });
    // the first draw of a program sets it; a later tree with the same material does not
    const trees = screen.filter((d) => d.object.startsWith("tree_"));
    expect(trees[0]!.changes).toContain("program");
    expect(trees.slice(1).every((d) => !d.changes.includes("program"))).toBe(true);
    expect(r.summary.triangles).toBe(screen.reduce((a, d) => a + d.triangles, 0) + 12);
    const kinds = r.hints.map((h) => h.kind);
    expect(kinds).toContain("instance");
    expect(kinds).toContain("merge");
    expect(kinds).toContain("shadow");
    expect(r.hints.find((h) => h.kind === "instance")!.message).toMatch(/^6 draws use the same geometry and MeshStandardMaterial "bark"/);
    expect(r.hints.find((h) => h.kind === "merge")!.message).toMatch(/^5 draws share MeshBasicMaterial "stone"/);
    // three's own state cache sets nothing twice
    expect(r.summary.redundantCalls).toBe(0);
    // paging
    const page2 = await trace({ target: dir, wait: 500, offset: 10, limit: 2 });
    expect(page2.draws.map((d) => d.n)).toEqual([11, 12]);
    expect(formatTrace(page2)).toContain("draws 11-12 of 13: offset 12 shows the next 1.");
  }, 120_000);

  it("draws a page that renders on demand once, sees raw redundant GL calls, and leaves the context as it was", async () => {
    const dir = gamePage(SCENE.replace("LOOP", `renderer.render(scene, camera);
window.gl = renderer.getContext();
window.own = () => Object.keys(window.gl).length + (Object.prototype.hasOwnProperty.call(renderer, 'renderBufferDirect') ? 0 : 100);
window.before = window.own();`));
    const r = await trace({ target: dir, wait: 400 });
    expect(r.how).toBe("render");
    expect(r.summary.draws).toBe(13);
    expect(r.ok).toBe(true);
    expect(formatTrace(r)).toContain("one renderer.render() call (the page renders on demand)");

    const raw = gamePage(SCENE.replace("LOOP", `renderer.setAnimationLoop(() => { const gl = renderer.getContext(); gl.depthFunc(gl.LEQUAL); gl.depthFunc(gl.LEQUAL); gl.depthFunc(gl.LEQUAL); renderer.render(scene, camera); });`));
    const t = await trace({ target: raw, wait: 400, limit: 1 });
    expect(t.redundant["depthFunc"]).toBeGreaterThanOrEqual(2);
    expect(t.hints.map((h) => h.kind)).toContain("redundant-state");
    expect(t.draws).toHaveLength(1);

    // the wrappers are gone afterwards
    const { openRunPage } = await import("../src/check/play.js");
    const { TRACE_ARM, TRACE_COLLECT } = await import("../src/check/trace.js");
    const o = await openRunPage({ target: dir });
    try {
      await o.page.waitForTimeout(400);
      await o.page.evaluate(TRACE_ARM);
      expect(await o.page.evaluate("window.own() > window.before")).toBe(true);
      await o.page.evaluate(TRACE_COLLECT);
      expect(await o.page.evaluate("window.own() === window.before")).toBe(true);
    } finally {
      await o.close();
    }
  }, 120_000);
});
