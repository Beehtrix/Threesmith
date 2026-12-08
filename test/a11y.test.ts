import { cpSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { a11yFindings, type A11yCanvas } from "../src/check/a11y.js";
import { findChromium } from "../src/check/browser.js";
import { check, formatCheck } from "../src/check/check.js";
import { checkData } from "../src/mcp/structured.js";
import { project, THREE_DIR } from "./helpers.js";

const have = !!findChromium();

const canvas = (over: Partial<A11yCanvas> = {}): A11yCanvas => ({ name: "canvas[0]", width: 400, height: 300, label: null, decorative: false, focusable: false, press: [], ...over });
const base = { keyListeners: false, readsReducedMotion: false, motion: { normal: null, reduced: null } };

describe("a11y findings (pure)", () => {
  it("a canvas without a label is a warning; a labelled or decorative one is quiet", () => {
    expect(a11yFindings({ ...base, canvases: [canvas()] }).map((f) => `${f.severity} ${f.kind}`)).toEqual(["warn canvas-no-fallback"]);
    expect(a11yFindings({ ...base, canvases: [canvas({ label: "A cube" }), canvas({ decorative: true })] })).toEqual([]);
  });

  it("press listeners without focus or keys is info; a tabindex or a key listener answers it", () => {
    const c = canvas({ label: "x", press: ["click", "pointerdown"] });
    const f = a11yFindings({ ...base, canvases: [c] });
    expect(f.map((x) => `${x.severity} ${x.kind}`)).toEqual(["info canvas-pointer-no-keyboard"]);
    expect(f[0]!.message).toContain("click, pointerdown");
    expect(a11yFindings({ ...base, canvases: [{ ...c, focusable: true }] })).toEqual([]);
    expect(a11yFindings({ ...base, keyListeners: true, canvases: [c] })).toEqual([]);
  });

  it("motion is only reported when it was measured with reduced motion and still moves", () => {
    const c = canvas({ label: "x" });
    expect(a11yFindings({ ...base, canvases: [c], motion: { normal: 0.2, reduced: 0.2 } }).map((f) => f.kind)).toEqual(["motion-no-reduced-motion"]);
    expect(a11yFindings({ ...base, canvases: [c], motion: { normal: 0.2, reduced: 0 } })).toEqual([]);
    expect(a11yFindings({ ...base, canvases: [c], motion: { normal: 0.2, reduced: null } })).toEqual([]);
    expect(a11yFindings({ ...base, canvases: [c], motion: { normal: 0, reduced: null } })).toEqual([]);
  });

  it("the motion finding names the canvas that was measured, not the first one", () => {
    const mini = canvas({ name: "canvas#minimap", width: 64, height: 64, label: "map" });
    const main = canvas({ name: "canvas#scene", width: 800, height: 600, label: "scene" });
    const named = a11yFindings({ ...base, canvases: [mini, main], motion: { normal: 0.3, reduced: 0.3, canvas: "canvas#scene" } });
    expect(named.map((f) => [f.canvas, f.message.split(" ")[0]])).toEqual([["canvas#scene", "canvas#scene"]]);
    // a report without the name falls back to the biggest canvas, the one a11yProbe measures
    const biggest = a11yFindings({ ...base, canvases: [mini, main], motion: { normal: 0.3, reduced: 0.3 } });
    expect(biggest[0]!.canvas).toBe("canvas#scene");
  });
});

function page(body: string, script: string): string {
  const dir = project({
    "index.html": `<!doctype html><html><body style="margin:0">${body}<script type="importmap">{"imports":{"three":"./three/three.module.js"}}</script><script type="module">${script}</script></body></html>`,
  });
  mkdirSync(join(dir, "three"), { recursive: true });
  for (const f of ["three.module.js", "three.core.js"]) cpSync(join(THREE_DIR, "build", f), join(dir, "three", f));
  return dir;
}

const scene = (extra: string) => `
import * as THREE from 'three';
const renderer = new THREE.WebGLRenderer();
renderer.setSize(400, 300);
document.body.appendChild(renderer.domElement);
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x101820);
const camera = new THREE.PerspectiveCamera(60, 4/3, 0.1, 100);
camera.position.z = 4;
const mesh = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), new THREE.MeshNormalMaterial());
scene.add(mesh);
let spin = true;
${extra}
renderer.setAnimationLoop(() => { if (spin) { mesh.rotation.x += 0.05; mesh.rotation.y += 0.07; } renderer.render(scene, camera); });
`;

describe.skipIf(!have)("check --a11y (needs Chromium)", () => {
  it("reports a canvas with no label, clicks without keyboard reach and motion that ignores reduced motion", async () => {
    const r = await check({ target: page("", scene("renderer.domElement.addEventListener('click', () => { mesh.scale.multiplyScalar(1.1); });")), wait: 500, a11y: true });
    expect(r.ok).toBe(true);
    expect(r.a11y?.findings.map((f) => `${f.severity} ${f.kind}`).sort()).toEqual(["info canvas-pointer-no-keyboard", "info motion-no-reduced-motion", "warn canvas-no-fallback"]);
    expect(r.a11y?.readsReducedMotion).toBe(false);
    expect(r.a11y?.motion.reduced).toBeGreaterThan(0.002);
    expect(formatCheck(r)).toContain("[a11y/canvas-no-fallback]");
    expect(checkData(r, 10).a11y?.map((f) => f.rule)).toContain("a11y/motion-no-reduced-motion");
    expect(r.issues.filter((i) => i.severity === "error")).toEqual([]);
  }, 90_000);

  it("is quiet for a labelled, focusable canvas that stops for reduced motion; without a11y nothing is added", async () => {
    const good = scene(`renderer.domElement.setAttribute('role', 'img');
renderer.domElement.setAttribute('aria-label', 'A spinning cube');
renderer.domElement.tabIndex = 0;
renderer.domElement.addEventListener('click', () => { mesh.scale.multiplyScalar(1.1); });
renderer.domElement.addEventListener('keydown', (e) => { if (e.key === 'Enter') mesh.scale.multiplyScalar(1.1); });
spin = !matchMedia('(prefers-reduced-motion: reduce)').matches;`);
    const dir = page("", good);
    const r = await check({ target: dir, wait: 500, a11y: true });
    expect(r.a11y?.findings).toEqual([]);
    expect(r.a11y?.canvases[0]).toMatchObject({ label: "A spinning cube", focusable: true });
    expect(r.a11y?.readsReducedMotion).toBe(true);
    expect(r.a11y?.motion.normal).toBeGreaterThan(0.002);
    expect(r.a11y?.motion.reduced).toBe(0);
    expect((await check({ target: dir, wait: 300 })).a11y).toBeUndefined();
  }, 120_000);

  it("blames the big scene canvas for motion, not a small canvas that comes first", async () => {
    const r = await check({ target: page('<canvas id="minimap" width="64" height="64" aria-label="map"></canvas>', scene("renderer.domElement.id = 'scene';")), wait: 500, a11y: true });
    const f = r.a11y?.findings.find((x) => x.kind === "motion-no-reduced-motion");
    expect(r.a11y?.canvases.map((c) => c.name)).toEqual(["canvas#minimap", "canvas#scene"]);
    expect(r.a11y?.motion.canvas).toBe("canvas#scene");
    expect(f?.canvas).toBe("canvas#scene");
    expect(f?.message).toMatch(/^canvas#scene keeps moving/);
  }, 120_000);
});
