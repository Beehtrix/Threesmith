import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ci } from "../src/ci.js";
import { findChromium } from "../src/check/browser.js";
import { assetType, formatLoad, judgeLoad, splitBudget, summarizeLoad, type LoadRaw } from "../src/check/load.js";
import { formatPerf, perf } from "../src/check/perf.js";
import { createServer } from "../src/mcp/server.js";
import { buildProgram } from "../src/program.js";
import { THREE_DIR } from "./helpers.js";
import { gamePage } from "./run-helpers.js";

const have = !!findChromium();

const RAW: LoadRaw = {
  firstDraw: 410.4,
  firstFrame: 432.6,
  tasks: [[100, 60], [300, 250], [900, 51]],
  programs: 3,
  compileMs: 130.4,
  waits: [[400, 90], [800, 40]],
  dcl: 80.2,
  load: 120.7,
  doc: ["http://127.0.0.1:5000/index.html", 2048, 2300, 10],
  res: [
    ["http://127.0.0.1:5000/assets/app.js?v=3", 512000, 512300, 50],
    ["http://127.0.0.1:5000/models/robot.GLB", 3 * 1048576, 0, 300],
    ["http://127.0.0.1:5000/models/robot.bin", 1024, 0, 300],
    ["http://127.0.0.1:5000/tex/a.ktx2", 204800, 0, 310],
    ["http://127.0.0.1:5000/tex/b.jpg#x", 102400, 0, 310],
    ["http://127.0.0.1:5000/draco/draco_decoder.wasm", 0, 190000, 200],
    ["https://cdn.example.com/font.woff2", 0, 0, 90],
    ["data:image/png;base64,AAAA", 0, 0, 1],
    ["http://127.0.0.1:5000/api/level", 300, 0, 20],
  ],
};

describe("load: types, report and budgets", () => {
  it("sorts URLs into asset types by extension", () => {
    expect(["a.glb", "/x/scene.gltf", "b.bin", "c.KTX2", "d.hdr", "http://h/e.mjs?x=1.png", "f.wasm", "g.css", "h.mp3", "i.woff2", "j.json", "/", "k.html", "l"].map(assetType)).toEqual([
      "model", "model", "model", "texture", "texture", "script", "wasm", "style", "audio", "font", "data", "other", "document", "other",
    ]);
  });

  it("sums bytes per type, the long tasks and the compile waits", () => {
    const r = summarizeLoad(RAW, "http://127.0.0.1:5000/index.html");
    expect(r).toMatchObject({ firstFrameMs: 433, firstDrawMs: 410, domContentLoadedMs: 80, loadEventMs: 121 });
    expect(r.longTasks).toEqual({ count: 3, totalMs: 361, longestMs: 250, blockingMs: 211, worst: [{ at: 300, ms: 250 }, { at: 100, ms: 60 }, { at: 900, ms: 51 }] });
    expect(r.shaders).toEqual({ programs: 3, waitMs: 130, longestMs: 90, stalls: [{ at: 400, ms: 90 }, { at: 800, ms: 40 }] });
    expect(r.bytes.byType).toEqual({
      document: { files: 1, kb: 2 },
      script: { files: 1, kb: 500 },
      model: { files: 2, kb: 3073 },
      texture: { files: 2, kb: 300 },
      wasm: { files: 1, kb: 185.5 },
      font: { files: 1, kb: 0 },
      other: { files: 1, kb: 0.3 },
    });
    expect(r.bytes).toMatchObject({ requests: 9, unknown: 1, totalKb: 4060.8 });
    expect(r.bytes.largest[0]).toEqual({ url: "/models/robot.GLB", type: "model", kb: 3072 });
    expect(r.bytes.largest[1]!.url).toBe("/assets/app.js");
    const text = formatLoad(r).join("\n");
    expect(text).toContain("load: first frame with something on it at 433 ms (first draw call 410 ms) · DOMContentLoaded 80 ms · load event 121 ms");
    expect(text).toContain("shaders: 3 program(s), 130 ms waited on the compiler; stalls: 90 ms @400ms, 40 ms @800ms");
    expect(text).toContain("long tasks: 3, longest 250 ms, 211 ms over 50 ms in total");
    expect(text).toContain("bytes: 4060.8 KB in 9 request(s): model 3073 KB (2), texture 300 KB (2), script 500 KB (1), wasm 185.5 KB (1), font 0 KB (1), document 2 KB (1), other 0.3 KB (1); 1 of unknown size (another origin)");
  });

  it("judges budgets, fails a first frame that never came, and splits a mixed budget", () => {
    const r = summarizeLoad(RAW);
    expect(judgeLoad(r, { firstFrameMs: 500, longTaskMs: 200, modelKb: 4000, requests: 9 })).toEqual([
      { metric: "firstFrameMs", limit: 500, actual: 433, ok: true },
      { metric: "longTaskMs", limit: 200, actual: 250, ok: false },
      { metric: "modelKb", limit: 4000, actual: 3073, ok: true },
      { metric: "requests", limit: 9, actual: 9, ok: true },
    ]);
    const never = summarizeLoad({ ...RAW, firstFrame: null, firstDraw: null });
    const j = judgeLoad(never, { firstFrameMs: 99999 });
    expect(j).toEqual([{ metric: "firstFrameMs", limit: 99999, actual: null, ok: false }]);
    expect(formatLoad(never, j).join("\n")).toContain("OVER budget firstFrameMs not reached (limit 99999)");
    expect(formatLoad(never).join("\n")).toContain("first frame with something on it never");
    expect(judgeLoad(r, {})).toEqual([]);
    expect(splitBudget({ calls: 200, firstFrameMs: 3000, loadKb: 5000, frameMs: undefined })).toEqual({ rest: { calls: 200 }, load: { firstFrameMs: 3000, loadKb: 5000 } });
    expect(splitBudget(undefined)).toEqual({ rest: {}, load: {} });
  });
});

const SLOW_START = `import * as THREE from 'three';
const renderer = new THREE.WebGLRenderer();
renderer.setSize(320, 240);
renderer.setClearColor(0x8090a0);
document.body.appendChild(renderer.domElement);
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(60, 4 / 3, 0.1, 100);
camera.position.z = 4;
// a loading screen: flat colour frames for 400 ms, then a busy task, then the scene
renderer.setAnimationLoop(() => renderer.render(scene, camera));
const model = await fetch('./models/robot.glb').then((r) => r.arrayBuffer());
await fetch('./tex/wood.png').then((r) => r.arrayBuffer());
await new Promise((ok) => setTimeout(ok, 400));
const end = performance.now() + 130; while (performance.now() < end) { /* parse */ }
const m = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshNormalMaterial()); m.name = 'box';
scene.add(m);
window.modelBytes = model.byteLength;
`;

describe.skipIf(!have)("load (needs Chromium)", () => {
  const dir = gamePage(SLOW_START, { "models/robot.glb": "g".repeat(300 * 1024), "tex/wood.png": "p".repeat(50 * 1024), "package.json": "{}" });

  it("measures the first non-blank frame, long tasks, compile waits and bytes per type, and judges budgets", async () => {
    const r = await perf({ target: dir, wait: 1200, seconds: 0.5, save: false, load: true, loadBudget: { firstFrameMs: 60_000, modelKb: 299, textureKb: 50, requests: 20 } });
    const l = r.load!;
    // not before the 400 ms the page waits, and after the first draw of the empty scene
    expect(l.firstFrameMs!).toBeGreaterThanOrEqual(400);
    expect(l.firstDrawMs === null || l.firstDrawMs <= l.firstFrameMs!).toBe(true);
    expect(l.longTasks.count).toBeGreaterThanOrEqual(1);
    expect(l.longTasks.longestMs).toBeGreaterThanOrEqual(100);
    expect(l.shaders.programs).toBeGreaterThanOrEqual(1);
    expect(l.bytes.byType.model).toEqual({ files: 1, kb: 300 });
    expect(l.bytes.byType.texture).toEqual({ files: 1, kb: 50 });
    expect(l.bytes.byType.script!.files).toBe(3);
    expect(l.bytes.byType.script!.kb).toBeGreaterThan(1000);
    expect(l.bytes.requests).toBeGreaterThanOrEqual(6);
    expect(l.bytes.largest.map((x) => x.url)).toContain("/models/robot.glb");
    expect(r.loadBudgets!.map((b) => [b.metric, b.ok])).toEqual([["firstFrameMs", true], ["modelKb", false], ["textureKb", true], ["requests", true]]);
    expect(r.ok).toBe(false);
    expect(r.verdict).toBe("over budget");
    const text = formatPerf(r);
    expect(text).toMatch(/load: first frame with something on it at \d+ ms/);
    expect(text).toContain("OVER budget modelKb 300 (limit 299)");
    // without load nothing is added
    const plain = await perf({ target: dir, wait: 1200, seconds: 0.5, save: false });
    expect(plain.load).toBeUndefined();
    expect(formatPerf(plain)).not.toContain("load:");
  }, 120_000);

  it("says never for a page that stays one flat colour, and fails its first-frame budget", async () => {
    const flat = gamePage(`import * as THREE from 'three';
const renderer = new THREE.WebGLRenderer();
renderer.setSize(200, 100);
renderer.setClearColor(0x224466);
document.body.appendChild(renderer.domElement);
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera();
renderer.setAnimationLoop(() => renderer.render(scene, camera));`);
    const r = await perf({ target: flat, wait: 300, seconds: 0.5, save: false, loadBudget: { firstFrameMs: 5000 } });
    expect(r.load!.firstFrameMs).toBeNull();
    expect(r.loadBudgets).toEqual([{ metric: "firstFrameMs", limit: 5000, actual: null, ok: false }]);
    expect(r.ok).toBe(false);
  }, 120_000);

  it("passes or fails the ci receipt on the budget", async () => {
    const good = await ci({ path: dir, three: THREE_DIR, failOn: "none", scenarios: false, check: { target: dir, wait: 1200 }, budget: { firstFrameMs: 60_000, loadKb: 100_000, calls: 50 }, budgetSeconds: 0.5 });
    expect(good.reasons).toEqual([]);
    expect(good.markdown).toContain("### Budget");
    expect(good.markdown).toMatch(/- ✔ `firstFrameMs` \d+ \(limit 60000\)/);
    expect(good.markdown).toContain("- ✔ `calls` 1 (limit 50)");
    const bad = await ci({ path: dir, three: THREE_DIR, failOn: "none", scenarios: false, check: { target: dir, wait: 1200 }, budget: { modelKb: 100, firstFrameMs: 1 }, budgetSeconds: 0.5 });
    expect(bad.ok).toBe(false);
    expect(bad.reasons.join(" ")).toMatch(/over budget: firstFrameMs \d+ \(limit 1\), modelKb 300 \(limit 100\)/);
    const none = await ci({ path: dir, three: THREE_DIR, failOn: "none", scenarios: false, budget: { calls: 1 } });
    expect(none.reasons).toContain("budget needs check (the page to measure)");
  }, 180_000);

  it("is reachable over MCP (three_perf load, trace) and the CLI (perf --load, --budget, --trace; ci --budget)", async () => {
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createServer({ root: dir }).connect(b);
    const c = new Client({ name: "test", version: "0" });
    await c.connect(a);
    const textOf = (r: unknown): string => (r as { content: { text?: string }[] }).content[0]?.text ?? "";
    const p = await c.callTool({ name: "three_perf", arguments: { target: ".", wait: 1200, seconds: 0.5, save: false, budget: { modelKb: 1, calls: 100 } } });
    expect(p.isError).toBe(true);
    expect(textOf(p)).toContain("OVER budget modelKb 300 (limit 1)");
    expect(textOf(p)).toContain("ok   budget calls 1 (limit 100)");
    const t = await c.callTool({ name: "three_perf", arguments: { target: ".", wait: 1200, trace: true, trace_limit: 5 } });
    expect(t.isError).toBeFalsy();
    expect(textOf(t)).toMatch(/one animation frame: 1 draw\(s\), 12 triangles/);
    expect(textOf(t)).toContain('1 [screen] Mesh "box" · MeshNormalMaterial · prog');
    const o = await c.callTool({ name: "three_look", arguments: { target: ".", wait: 1200, overdraw: true, expect: ["overdraw max <= 1"] } });
    expect(o.isError).toBeFalsy();
    expect(textOf(o)).toMatch(/Overdraw 320x240: 0\.\d+ layers per pixel on average \(1 where something is drawn\), max 1;/);
    await c.close();

    const cli = async (...args: string[]): Promise<{ text: string; code: number | string | undefined }> => {
      let printed = "";
      const spy = vi.spyOn(process.stdout, "write").mockImplementation((x) => ((printed += String(x)), true));
      process.exitCode = undefined;
      try {
        await buildProgram().parseAsync(["node", "threesmith", ...args]);
      } finally {
        spy.mockRestore();
      }
      const code = process.exitCode;
      process.exitCode = undefined;
      return { text: printed, code };
    };
    const tr = await cli("perf", dir, "--trace", "--json");
    expect(JSON.parse(tr.text)).toMatchObject({ ok: true, how: "frame", summary: { draws: 1, triangles: 12 } });
    const pf = await cli("perf", dir, "--seconds", "0.5", "--no-save", "--budget", "textureKb=1,calls=100", "--json");
    const json = JSON.parse(pf.text) as { ok: boolean; loadBudgets: unknown[]; budgets: unknown[] };
    expect(pf.code).toBe(1);
    expect(json.loadBudgets).toEqual([{ metric: "textureKb", limit: 1, actual: 50, ok: false }]);
    expect(json.budgets).toEqual([{ metric: "calls", limit: 100, actual: 1, ok: true }]);
    const ld = await cli("perf", dir, "--seconds", "0.5", "--no-save", "--load");
    expect(ld.text).toContain("bytes: ");
    const lk = await cli("look", dir, "--wait", "1200", "--overdraw", "2", "--json");
    expect(JSON.parse(lk.text).overdraw).toMatchObject({ found: true, n: 2, max: 1 });
    await expect(cli("ci", dir, "--budget", "calls=1")).rejects.toThrow("--budget needs --check");
    await expect(cli("perf", dir, "--budget", "firstFrameMz=1")).rejects.toThrow(/firstFrameMs/);
    writeFileSync(join(dir, "note.txt"), "x");
  }, 240_000);
});
