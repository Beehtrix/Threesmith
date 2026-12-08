import { cpSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { findChromium } from "../src/check/browser.js";
import { formatPlay, play } from "../src/check/play.js";
import { formatRaycast, raycastReport } from "../src/check/raycast.js";
import { project, THREE_DIR } from "./helpers.js";

const have = !!findChromium();

const obj = (over: Record<string, unknown> = {}) => ({ name: "city", type: "Mesh", tests: 10, ms: 80, max: 9.4, triangles: 250000, bvh: false, ...over });

describe("raycast report (pure)", () => {
  it("is absent when nothing was cast", () => {
    expect(raycastReport({ casts: 0, tests: 0, ms: 0, castMs: 0, maxCast: 0, frames: [], objects: [] })).toBeUndefined();
  });

  it("advises a BVH for a slow test on a large mesh without one, and names the worst frame", () => {
    const r = raycastReport({ casts: 12, tests: 10, ms: 80, castMs: 82.123, maxCast: 9.5, frames: [[7, { casts: 3, ms: 27.2 }]], objects: [obj()] })!;
    expect(r).toMatchObject({ casts: 12, tests: 10, ms: 82.12, maxCastMs: 9.5, worstFrame: { frame: 7, casts: 3, ms: 27.2 } });
    expect(r.advice).toHaveLength(2);
    expect(r.advice[0]).toContain('"city" has 250000 triangles and no BVH');
    expect(r.advice[1]).toContain("Frame 7 spent 27.2 ms on 3 raycast(s)");
    expect(formatRaycast(r).join("\n")).toContain('Mesh "city": 10 test(s), 80 ms, slowest 9.4 ms, 250000 triangles');
  });

  it("gives no advice for a mesh with a BVH, a small mesh or fast tests", () => {
    for (const o of [obj({ bvh: true }), obj({ triangles: 12 }), obj({ max: 0.2 })]) {
      const r = raycastReport({ casts: 1, tests: 1, ms: 0.2, castMs: 0.3, maxCast: 0.3, frames: [[1, { casts: 1, ms: 0.3 }]], objects: [o] })!;
      expect(r.advice).toEqual([]);
    }
  });
});

function page(script: string): string {
  const dir = project({
    "index.html": `<!doctype html><html><body style="margin:0"><script type="importmap">{"imports":{"three":"./three/three.module.js"}}</script><script type="module">${script}</script></body></html>`,
  });
  mkdirSync(join(dir, "three"), { recursive: true });
  for (const f of ["three.module.js", "three.core.js"]) cpSync(join(THREE_DIR, "build", f), join(dir, "three", f));
  return dir;
}

const picking = `
import * as THREE from 'three';
const renderer = new THREE.WebGLRenderer();
renderer.setSize(400, 300);
document.body.appendChild(renderer.domElement);
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(60, 4/3, 0.1, 100);
camera.position.z = 4;
const group = new THREE.Group();
const big = new THREE.Mesh(new THREE.SphereGeometry(1.5, 160, 160), new THREE.MeshNormalMaterial());
big.name = 'planet';
group.add(big);
scene.add(group);
const small = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.2, 0.2), new THREE.MeshNormalMaterial());
small.name = 'crate';
small.position.x = 3;
scene.add(small);
const raycaster = new THREE.Raycaster();
const pointer = new THREE.Vector2();
window.hits = 0;
renderer.domElement.addEventListener('pointermove', (e) => {
  pointer.set((e.clientX / 400) * 2 - 1, -(e.clientY / 300) * 2 + 1);
  raycaster.setFromCamera(pointer, camera);
  window.hits += raycaster.intersectObjects(scene.children, true).length;
});
renderer.setAnimationLoop(() => renderer.render(scene, camera));
`;

describe.skipIf(!have)("play times raycasts (needs Chromium)", () => {
  it("counts the casts of a pointermove handler and names the costliest object with its triangles", async () => {
    const r = await play({ target: page(picking), wait: 300, steps: [{ type: "drag", from: [150, 150], to: [250, 160] }], expect: ["window.hits > 0"], screenshot: false });
    expect(r.ok).toBe(true);
    const rc = r.raycasts!;
    expect(rc.casts).toBeGreaterThan(0);
    expect(rc.tests).toBeGreaterThanOrEqual(rc.casts);
    expect(rc.ms).toBeGreaterThan(0);
    expect(rc.objects[0]).toMatchObject({ name: "planet", type: "Mesh", triangles: 160 * 160 * 2 - 160 * 2, bvh: false });
    expect(rc.objects.map((o) => o.name)).toContain("crate");
    expect(formatPlay(r)).toMatch(/raycasts: \d+ cast\(s\)/);
  }, 90_000);

  it("works on the deterministic clock and says nothing for a page that never casts", async () => {
    const r = await play({ target: page(picking), wait: 300, seed: 1, steps: [{ type: "eval", js: "document.querySelector('canvas').dispatchEvent(new PointerEvent('pointermove', { clientX: 200, clientY: 150 }))" }], screenshot: false });
    expect(r.raycasts?.casts).toBe(1);
    expect(r.raycasts?.ms).toBeGreaterThan(0);
    const quiet = await play({ target: page(picking.replace("renderer.domElement.addEventListener('pointermove'", "renderer.domElement.addEventListener('never'")), wait: 200, steps: [{ type: "frames", n: 2 }], screenshot: false });
    expect(quiet.raycasts).toBeUndefined();
    expect(formatPlay(quiet)).not.toContain("raycasts:");
  }, 120_000);
});
