import { cpSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { findChromium } from "../src/check/browser.js";
import { formatLook, look } from "../src/check/look.js";
import { EMPTY_OVERDRAW, formatOverdraw, judgeOverdraw, overdrawVerdicts, type OverdrawReport } from "../src/check/overdraw.js";
import { project, THREE_DIR } from "./helpers.js";

const have = !!findChromium();

function page(script: string): string {
  const dir = project({
    "index.html": `<!doctype html><html><body style="margin:0"><script type="importmap">{"imports":{"three":"./three/three.module.js"}}</script><script type="module" src="./main.js"></script></body></html>`,
    "main.js": script,
  });
  mkdirSync(join(dir, "three"), { recursive: true });
  cpSync(join(THREE_DIR, "build", "three.module.js"), join(dir, "three", "three.module.js"));
  cpSync(join(THREE_DIR, "build", "three.core.js"), join(dir, "three", "three.core.js"));
  return dir;
}

const scene = (body: string) => `import * as THREE from 'three';
const renderer = new THREE.WebGLRenderer();
renderer.setSize(200, 100);
renderer.setClearColor(0x336699, 1);
document.body.appendChild(renderer.domElement);
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(60, 2, 0.1, 100);
camera.position.set(0, 0, 5);
const add = (name, geometry, material, z = 0) => { const m = new THREE.Mesh(geometry, material); m.name = name; m.position.z = z; scene.add(m); return m; };
${body}
window.scene = scene; window.renderer = renderer;
renderer.setAnimationLoop(() => renderer.render(scene, camera));
`;

const report = (o: Partial<OverdrawReport>): OverdrawReport => ({ ...EMPTY_OVERDRAW, found: true, width: 200, height: 100, ...o });

describe("overdraw: claims, verdicts and text", () => {
  it("judges claims on the numbers and explains unknown ones", () => {
    const r = report({ avg: 2.4, max: 9, over: 0.15, n: 4 });
    expect(judgeOverdraw(r, "overdraw avg <= 2.5")).toMatchObject({ ok: true, value: "avg 2.4 layers" });
    expect(judgeOverdraw(r, "Overdraw max < 9").ok).toBe(false);
    expect(judgeOverdraw(r, "overdraw over <= 20%")).toMatchObject({ ok: true, value: "15% of the frame above 4 layers" });
    expect(judgeOverdraw(r, "overdraw over <= 20").value).toContain("needs a %");
    expect(judgeOverdraw(r, "overdraw low").value).toContain("unknown claim");
    expect(judgeOverdraw({ ...EMPTY_OVERDRAW, why: "no renderer" }, "overdraw avg <= 2").value).toBe("not measured: no renderer");
    expect(judgeOverdraw(undefined, "overdraw avg <= 2").ok).toBe(false);
  });

  it("warns above three layers on average, and prints capped lines", () => {
    expect(overdrawVerdicts(report({ avg: 2 }))).toEqual([]);
    const v = overdrawVerdicts(report({ avg: 5.5, over: 0.6, max: 255, objects: [{ name: "smoke", fill: 4.2, covers: 0.5, max: 30, meshes: 40 }], uncounted: { points: 2, sprites: 0, batched: 0 } }));
    expect(v.map((x) => [x.severity, x.kind])).toEqual([["warn", "overdraw"], ["info", "overdraw-max"], ["info", "overdraw-uncounted"]]);
    expect(v[0]!.message).toContain("smoke alone fills 4.2 screen(s)");
    const objects = Array.from({ length: 9 }, (_x, i) => ({ name: `o${i}`, fill: 9 - i, covers: 0.5, max: 2, meshes: 1 }));
    const lines = formatOverdraw(report({ avg: 5.5, avgCovered: 6, max: 255, over: 0.6, atLeast: { 2: 0.9, 4: 0.7, 8: 0.2 }, empty: 0.1, objects, skipped: 3 }));
    expect(lines[0]).toBe("Overdraw 200x100: 5.5 layers per pixel on average (6 where something is drawn), max 255+; 60% of the frame above 4 layers (>=2: 90%, >=4: 70%, >=8: 20%), 10% empty.");
    expect(lines.filter((l) => /^ {2}o\d/.test(l))).toHaveLength(5);
    expect(lines).toContain("  +4 more");
    expect(formatOverdraw({ ...EMPTY_OVERDRAW, why: "no scene" })).toEqual(["Overdraw: not measured (no scene)."]);
  });
});

describe.skipIf(!have)("overdraw (needs Chromium)", () => {
  it("counts the layers on every pixel exactly, and leaves the scene as it was", async () => {
    const dir = page(
      scene(`const big = () => new THREE.PlaneGeometry(100, 100);
add('glass1', big(), new THREE.MeshBasicMaterial({ color: 0xff0000, transparent: true, opacity: 0.3 }), -1);
add('glass2', big(), new THREE.MeshBasicMaterial({ color: 0x00ff00, transparent: true, opacity: 0.3 }), -2);
add('wall', big(), new THREE.MeshBasicMaterial({ color: 0x0000ff }), -3);
add('ball', new THREE.SphereGeometry(1, 32, 16), new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide }), 0);`),
    );
    const r = await look({ target: dir, wait: 500, overdraw: 2, expect: ["overdraw avg <= 3.5", "overdraw max == 5", "overdraw over >= 99%", "ball in view", "overdraw avg <= 1"] });
    const od = r.overdraw!;
    expect(od).toMatchObject({ found: true, width: 200, height: 100, max: 5, empty: 0, over: 1, n: 2, skipped: 0 });
    // three planes on every pixel, plus both sides of the ball where it is
    expect(od.avg).toBeGreaterThan(3);
    expect(od.avg).toBeLessThan(3.5);
    expect(od.atLeast).toMatchObject({ 2: 1, 4: od.atLeast[8] === 0 ? od.atLeast[4] : -1, 8: 0 });
    expect(od.atLeast[4]).toBeCloseTo((od.avg - 3) / 2, 2);
    const by = Object.fromEntries(od.objects.map((o) => [o.name, o]));
    expect(by["wall"]).toMatchObject({ fill: 1, covers: 1, max: 1 });
    expect(by["glass1"]).toMatchObject({ fill: 1, covers: 1, max: 1 });
    expect(by["ball"]!.max).toBe(2);
    expect(by["ball"]!.fill).toBeCloseTo(by["ball"]!.covers * 2, 2);
    expect(r.claims.map((c) => c.ok)).toEqual([true, true, true, true, false]);
    expect(r.ok).toBe(false);
    expect(r.verdicts.map((v) => v.kind)).toContain("overdraw");
    const text = formatLook(r);
    expect(text).toMatch(/Overdraw 200x100: 3\.\d+ layers per pixel on average/);
    expect(text).toContain("✗ overdraw avg <= 1 (avg");
    // without the option or a claim there is no extra pass
    const plain = await look({ target: dir, wait: 300 });
    expect(plain.overdraw).toBeUndefined();
    expect(formatLook(plain)).not.toContain("Overdraw");
  }, 90_000);

  it("puts materials, visibility, background and clear colour back", async () => {
    const { openRunPage } = await import("../src/check/play.js");
    const { overdrawEval } = await import("../src/check/overdraw.js");
    const dir = page(
      scene(`scene.background = new THREE.Color(0x102030);
const m = add('box', new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial({ color: 0xffaa00 }));
const hidden = add('hidden', new THREE.BoxGeometry(9, 9, 9), new THREE.MeshBasicMaterial());
hidden.visible = false;
const sprite = new THREE.Sprite(new THREE.SpriteMaterial()); sprite.name = 'sprite'; scene.add(sprite);`),
    );
    const o = await openRunPage({ target: dir });
    try {
      await o.page.waitForTimeout(500);
      const state = `import('./three/three.module.js').then((THREE) => { const $ = (n) => window.scene.getObjectByName(n); return JSON.stringify([$('box').material.type, $('box').material.color.getHex(), $('box').visible, $('hidden').visible, $('sprite').visible, window.scene.background.getHex(), window.renderer.getClearAlpha(), window.renderer.autoClear, window.renderer.getClearColor(new THREE.Color()).getHex()]); })`;
      const before = (await o.page.evaluate(state)) as string;
      expect(before).toBe(JSON.stringify(["MeshBasicMaterial", 0xffaa00, true, false, true, 0x102030, 1, true, 0x336699]));
      const od = (await o.page.evaluate(overdrawEval(4, 40))) as OverdrawReport;
      expect(od).toMatchObject({ found: true, max: 1, uncounted: { points: 0, sprites: 1, batched: 0 } });
      expect(od.objects.map((x) => x.name)).toEqual(["box"]);
      expect(await o.page.evaluate(state)).toBe(before);
    } finally {
      await o.close();
    }
  }, 90_000);

  it("measures meshes nested under another drawable on their own", async () => {
    const { openRunPage } = await import("../src/check/play.js");
    const { overdrawEval } = await import("../src/check/overdraw.js");
    const dir = page(
      scene(`add('ground', new THREE.PlaneGeometry(100, 100), new THREE.MeshBasicMaterial(), -3);
const body = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.5, 0.5), new THREE.MeshBasicMaterial());
scene.add(body);
for (let i = 0; i < 4; i++) { const w = new THREE.Mesh(new THREE.SphereGeometry(0.2, 8, 8), new THREE.MeshBasicMaterial()); w.name = 'wheel'; w.position.set(i - 1.5, -1, 0); body.add(w); }`),
    );
    const o = await openRunPage({ target: dir });
    try {
      await o.page.waitForTimeout(500);
      const od = (await o.page.evaluate(overdrawEval(4, 40))) as OverdrawReport;
      expect(od.skipped).toBe(0);
      const names = od.objects.map((x) => x.name).sort();
      expect(names).toEqual(["Mesh", "ground", "wheel", "wheel #2", "wheel #3", "wheel #4"]);
      for (const x of od.objects.filter((x) => x.name.startsWith("wheel"))) expect(x.fill).toBeGreaterThan(0);
      expect(await o.page.evaluate("window.scene.children.every((c) => c.visible && c.material.type === 'MeshBasicMaterial')")).toBe(true);
    } finally {
      await o.close();
    }
  }, 90_000);
});
