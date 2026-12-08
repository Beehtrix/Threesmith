import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CancelledError, withSignal } from "../src/abort.js";
import { findChromium } from "../src/check/browser.js";
import { blankStrings, formatImportCost, importCost, MAX_NAMESPACE_ISSUES } from "../src/check/bundle-cost.js";
import { check } from "../src/check/check.js";
import { look } from "../src/check/look.js";
import { formatOverdraw, type OverdrawReport } from "../src/check/overdraw.js";
import { launchGuarded, liveBrowsers, MAX_ISSUES, PageStuckError } from "../src/check/page.js";
import { perf } from "../src/check/perf.js";
import { play } from "../src/check/play.js";
import { compileShaders, formatShaders } from "../src/check/shaders.js";
import { trace } from "../src/check/trace.js";
import { chromiumCoder, formatTextureReport, type TextureReport } from "../src/gltf/textures.js";
import { createServer, TRACE_LIMIT, type ServerOptions } from "../src/mcp/server.js";
import { checkData } from "../src/mcp/structured.js";
import { buildModel } from "../src/model/index.js";
import { renderModel } from "../src/model/render.js";
import { buildProgram } from "../src/program.js";
import { maskStrings } from "../src/review/extra-util.js";
import { review } from "../src/review/review.js";
import { RULES } from "../src/review/rules.js";
import { encodePng } from "../src/check/png.js";
import { ids, project, reviewFiles, THREE_DIR } from "./helpers.js";
import { CAN_SYMLINK } from "./model-helpers.js";
import { fakeRelease } from "./run-helpers.js";
import { EXTRA_CASES } from "./rules.extra.cases.js";

/**
 * The hardening rules (strict arguments, page limits, names and folders, masking, vendored three, caps) held against
 * the features that were written next to them: the framework rules, check --a11y and --shaders, model render, the
 * texture pipeline, the import cost, perf --load and --trace, look --overdraw and the raycast timing of play.
 */

const have = !!findChromium();
const EXTRA = new Set(EXTRA_CASES.map((c) => c.id));

async function client(options: ServerOptions = {}): Promise<Client> {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer(options).connect(b);
  const c = new Client({ name: "test", version: "0" });
  await c.connect(a);
  return c;
}
const textOf = (r: unknown): string => (r as { content: { type: string; text?: string }[] }).content.find((c) => c.type === "text")?.text ?? "";
const isError = (r: unknown): boolean => (r as { isError?: boolean }).isError === true;
const missingFolder = (): string => join(mkdtempSync(join(tmpdir(), "ts-missing-")), "nope");
const html = (script: string) => project({ "index.html": `<!doctype html><html><body><canvas id="c" width="300" height="200"></canvas><script>${script}</script></body></html>` });
/** Links the installed three into `dir`: only in tests that skip without CAN_SYMLINK (Windows without link rights). */
const withThree = (dir: string): string => {
  mkdirSync(join(dir, "node_modules"), { recursive: true });
  symlinkSync(THREE_DIR, join(dir, "node_modules", "three"), "dir");
  return dir;
};
const barrel = (dir: string): string => {
  const file = join(dir, "barrel.glb");
  writeFileSync(file, buildModel({ kind: "barrel", textures: false }).glb);
  return file;
};

describe("strict MCP arguments know the new options", () => {
  // one call per new argument that the schema must accept (it fails later, on a folder that is not there, or runs
  // without a browser), and one misspelling that must be refused with the right name
  it("accepts every new argument and refuses its misspelling", async () => {
    const dir = project({ "package.json": "{}", "main.js": "import * as THREE from 'three';\nexport const r = new THREE.WebGLRenderer();\n" });
    barrel(dir);
    const missing = missingFolder();
    const c = await client({ root: dir, tier: "premium" });
    const valid: [string, Record<string, unknown>, RegExp][] = [
      ["three_check", { target: missing, a11y: true }, /path not found/],
      ["three_check", { target: missing, shaders: true }, /path not found/],
      ["three_perf", { target: missing, load: true, budget: { firstFrameMs: 3000, longTaskMs: 200, blockingMs: 600, shaderMs: 500, loadKb: 8000, scriptKb: 900, modelKb: 4000, textureKb: 3000, requests: 60, calls: 200 } }, /path not found/],
      ["three_perf", { target: missing, trace: true, trace_offset: 40, trace_limit: 200 }, /path not found/],
      ["three_look", { target: missing, overdraw: true }, /path not found/],
      ["three_look", { target: missing, overdraw: 8, expect: ["overdraw avg <= 2.5"] }, /path not found/],
      ["three_play", { target: missing }, /path not found/],
      ["three_model_view", { file: "barrel.glb", render: true, views: 4, size: 128, elevation: 10 }, /Threesmith model render: |model render failed: /],
      ["three_gltf", { op: "optimize", file: "barrel.glb", textures: "keep", texture_max: 256, texture_pot: true, texture_quality: 0.8, texture_fallback: true }, /optimi|install/i],
      ["three_build", { build: false, check: false }, /./],
      ["three_model_spec", { kind: "car", spec: true, page: 1 }, /page 1 of/],
      ["three_model_inspect", { file: "barrel.glb" }, /barrel/],
    ];
    for (const [name, args, answer] of valid) {
      const t = textOf(await c.callTool({ name, arguments: args }));
      expect(t, `${name} ${JSON.stringify(args)}`).not.toMatch(/unknown argument|Invalid arguments|Input validation/i);
      expect(t, `${name} ${JSON.stringify(args)}`).toMatch(answer);
    }
    const wrong: [string, Record<string, unknown>, string][] = [
      ["three_check", { target: missing, a11Y: true }, "a11y"],
      ["three_check", { target: missing, shader: true }, "shaders"],
      ["three_perf", { target: missing, loads: true }, "load"],
      ["three_perf", { target: missing, trace: true, trace_limt: 10 }, "trace_limit"],
      ["three_perf", { target: missing, trace: true, traceOffset: 10 }, "trace_offset"],
      ["three_look", { target: missing, overdaw: true }, "overdraw"],
      ["three_model_view", { file: "barrel.glb", rendr: true }, "render"],
      ["three_model_view", { file: "barrel.glb", render: true, view: 4 }, "views"],
      ["three_gltf", { op: "optimize", file: "barrel.glb", texture: "webp" }, "textures"],
      ["three_gltf", { op: "optimize", file: "barrel.glb", textureMax: 256 }, "texture_max"],
      ["three_gltf", { op: "optimize", file: "barrel.glb", texture_fallbak: true }, "texture_fallback"],
      ["three_model_spec", { kind: "car", spec: true, pages: 2 }, "page"],
    ];
    for (const [name, args, right] of wrong) {
      const r = await c.callTool({ name, arguments: args });
      expect(isError(r), `${name} ${JSON.stringify(args)}`).toBe(true);
      expect(textOf(r), `${name} ${JSON.stringify(args)}`).toContain(`(did you mean "${right}"?)`);
    }
    // values out of range are refused by the schema too
    for (const [name, args] of [
      ["three_perf", { target: missing, trace: true, trace_limit: 201 }],
      ["three_model_view", { file: "barrel.glb", render: true, views: 99 }],
      ["three_gltf", { op: "optimize", file: "barrel.glb", textures: "avif" }],
      ["three_look", { target: missing, overdraw: 0 }],
    ] as const) {
      expect(isError(await c.callTool({ name, arguments: args })), `${name} ${JSON.stringify(args)}`).toBe(true);
    }
    expect(existsSync(missing)).toBe(false);
    expect(existsSync(join(dir, ".threesmith", "renders"))).toBe(false);
  });

  it("a budget key that is not known is refused instead of a limit that is never checked", async () => {
    const missing = missingFolder();
    const c = await client();
    for (const [name, args] of [
      ["three_perf", { target: missing, budget: { firstFrameMS: 3000 } }],
      ["three_perf", { target: missing, budget: { frameMs: 20, loadKB: 1 } }],
      ["three_device", { target: missing, budget: { frameMS: 20 } }],
      ["three_leaks", { target: missing, cycle: [], budget: { geometry: 0 } }],
    ] as const) {
      const r = await c.callTool({ name, arguments: args });
      expect(isError(r), name).toBe(true);
      expect(textOf(r), name).not.toContain("path not found");
      expect(textOf(r), name).toMatch(/firstFrameMS|loadKB|frameMS|geometry/);
    }
  });

  it("the lean server refuses and accepts the same", async () => {
    const missing = missingFolder();
    const c = await client({ lean: true });
    const ok = textOf(await c.callTool({ name: "three", arguments: { tool: "check", args: { target: missing, a11y: true } } }));
    expect(ok).toContain("path not found");
    const bad = await c.callTool({ name: "three", arguments: { tool: "perf", args: { target: missing, trase: true } } });
    expect(isError(bad)).toBe(true);
    expect(textOf(bad)).toMatch(/trase/);
    expect(textOf(bad)).not.toContain("path not found");
    const help = textOf(await c.callTool({ name: "three_help", arguments: { tool: "perf" } }));
    for (const arg of ["load", "trace", "trace_offset", "trace_limit", "budget"]) expect(help, arg).toContain(`  ${arg}?`);
  });

  it("every description still fits with all three sides merged", async () => {
    for (const options of [{}, { tier: "premium" as const }]) {
      const { tools } = await (await client(options)).listTools();
      for (const t of tools) expect((t.description ?? "").length, t.name).toBeLessThanOrEqual(1024);
    }
  });
});

describe("folders, names and links for the new commands", () => {
  const cli = (...args: string[]) => buildProgram().parseAsync(["node", "threesmith", ...args]);

  it("a folder or file that is not there is refused and nothing is created", async () => {
    const missing = missingFolder();
    for (const args of [
      ["check", missing, "--shaders"],
      ["check", missing, "--a11y"],
      ["perf", missing, "--load"],
      ["perf", missing, "--trace"],
      ["perf", missing, "--budget", "firstFrameMs=3000"],
      ["look", missing, "--overdraw"],
      ["look", missing, "--overdraw", "8"],
      ["play", missing],
      ["model", "render", join(missing, "x.glb")],
      ["gltf", "optimize", join(missing, "x.glb"), "--textures", "webp", "--write"],
      ["ci", missing, "--check", missing, "--budget", "loadKb=1"],
    ]) {
      await expect(cli(...args), args.join(" ")).rejects.toThrow(/path not found/);
    }
    expect(existsSync(missing)).toBe(false);
    await expect(compileShaders({ path: missing })).rejects.toThrow(/^path not found: /);
    await expect(renderModel(join(missing, "x.glb"))).rejects.toThrow(/no such file/);
    await expect(trace({ target: missing })).rejects.toThrow(/^path not found: /);
    await expect(look({ target: missing, overdraw: true })).rejects.toThrow(/^path not found: /);
    await expect(perf({ target: missing, load: true })).rejects.toThrow(/^path not found: /);
    await expect(check({ target: missing, a11y: true })).rejects.toThrow(/^path not found: /);
    expect(existsSync(missing)).toBe(false);
  });

  it("bad values of the new flags stop before a browser starts", async () => {
    const dir = html("");
    await expect(cli("perf", dir, "--trace", "--trace-limit", "500")).rejects.toThrow(/--trace-limit/);
    await expect(cli("perf", dir, "--budget", "firstFrameMS=1")).rejects.toThrow(/unknown key "firstFrameMS".*did you mean firstFrameMs/);
    await expect(cli("look", dir, "--overdraw", "0")).rejects.toThrow(/--overdraw/);
    await expect(cli("ci", dir, "--budget", "loadKb=1")).rejects.toThrow(/--budget needs --check/);
    await expect(cli("model", "render", barrel(dir), "--views", "99")).rejects.toThrow(/--views/);
    await expect(cli("model", "render", barrel(dir), "--out", "x.jpg")).rejects.toThrow(/--out must end in \.png/);
    expect(existsSync(join(dir, ".threesmith"))).toBe(false);
    expect(liveBrowsers()).toBe(0);
  });

  it.skipIf(!CAN_SYMLINK)("the texture pipeline does not write through a link that leaves the project", async () => {
    const dir = project({ "package.json": "{}" });
    const outside = mkdtempSync(join(tmpdir(), "ts-outside-"));
    const file = barrel(dir);
    symlinkSync(outside, join(dir, "link"), "dir");
    await expect(cli("gltf", "optimize", file, "--texture-max", "64", "--write", "--out", join(dir, "link", "small.glb"))).rejects.toThrow(/symbolic link/);
    const c = await client({ root: dir });
    const r = await c.callTool({ name: "three_gltf", arguments: { op: "optimize", file: "barrel.glb", texture_max: 64, texture_pot: true, out: "link/small.glb", write: true } });
    expect(isError(r)).toBe(true);
    expect(textOf(r)).toMatch(/symbolic link/);
    expect(readdirSync(outside)).toEqual([]);
  });

  it.skipIf(!CAN_SYMLINK)("model render does not write through a link, and says so before it draws", async () => {
    const outside = mkdtempSync(join(tmpdir(), "ts-outside-"));
    // --out inside a linked folder
    const a = project({ "package.json": "{}" });
    symlinkSync(outside, join(a, "link"), "dir");
    await expect(cli("model", "render", barrel(a), "--out", join(a, "link", "x.png"))).rejects.toThrow(/symbolic link/);
    // the default place, with .threesmith itself linked away
    const b = project({ "package.json": "{}" });
    symlinkSync(outside, join(b, ".threesmith"), "dir");
    await expect(cli("model", "render", barrel(b))).rejects.toThrow(/symbolic link/);
    // the picture itself a link to a file outside
    const d = project({ "package.json": "{}" });
    mkdirSync(join(d, ".threesmith", "renders"), { recursive: true });
    writeFileSync(join(outside, "victim.png"), "keep");
    symlinkSync(join(outside, "victim.png"), join(d, ".threesmith", "renders", "barrel.png"), "file");
    await expect(cli("model", "render", barrel(d))).rejects.toThrow(/symbolic link/);
    expect(readdirSync(outside)).toEqual(["victim.png"]);
    expect(readFileSync(join(outside, "victim.png"), "utf8")).toBe("keep");
    expect(liveBrowsers()).toBe(0);
  });
});

describe("the page limits hold for the probes that start their own Chromium", () => {
  afterEach(() => {
    delete process.env.THREESMITH_PAGE_DEADLINE_MS;
  });
  const SHADER = "import * as THREE from 'three';\nexport const m = new THREE.ShaderMaterial({ vertexShader: 'void main() { gl_Position = vec4( position, 1.0 ); }', fragmentShader: 'void main() { gl_FragColor = vec4( 1.0 ); }' });\n";
  const png = () => new Uint8Array(encodePng({ width: 8, height: 8, data: new Uint8Array(8 * 8 * 4).fill(200) }));
  const aborted = (): AbortSignal => {
    const c = new AbortController();
    c.abort();
    return c.signal;
  };

  it.skipIf(!CAN_SYMLINK)("a cancelled call starts no browser", async () => {
    const dir = withThree(project({ "a.js": SHADER }));
    await expect(withSignal(aborted(), () => compileShaders({ path: dir }))).rejects.toBeInstanceOf(CancelledError);
    await expect(withSignal(aborted(), () => renderModel(barrel(dir)))).rejects.toBeInstanceOf(CancelledError);
    const coder = chromiumCoder();
    await expect(withSignal(aborted(), () => coder.convert({ data: png(), mime: "image/png", width: 4, height: 4, out: "image/webp", quality: 0.8 }))).rejects.toBeInstanceOf(CancelledError);
    await coder.close();
    await expect(withSignal(aborted(), () => launchGuarded())).rejects.toBeInstanceOf(CancelledError);
    expect(liveBrowsers()).toBe(0);
  });

  it.skipIf(!have || !CAN_SYMLINK)("a call cancelled while it runs closes its browser", async () => {
    const dir = withThree(project({ "a.js": SHADER }));
    const runs: (() => Promise<unknown>)[] = [() => compileShaders({ path: dir }), () => renderModel(barrel(dir), { views: 16, size: 256 }), () => chromiumCoder().convert({ data: png(), mime: "image/png", width: 4, height: 4, out: "image/webp", quality: 0.8 })];
    for (const run of runs) {
      const c = new AbortController();
      const pending = withSignal(c.signal, run);
      // the browser is starting or up: the cancellation must reach it either way
      setTimeout(() => c.abort(), 150);
      await expect(pending).rejects.toBeInstanceOf(CancelledError);
      expect(liveBrowsers()).toBe(0);
    }
  }, 60_000);

  it.skipIf(!have || !CAN_SYMLINK)("the deadline ends the shader compile, the model render and the texture coder", async () => {
    const dir = withThree(project({ "a.js": SHADER }));
    process.env.THREESMITH_PAGE_DEADLINE_MS = "1";
    await expect(compileShaders({ path: dir })).rejects.toThrow(/took more than .* and was stopped/);
    await expect(renderModel(barrel(dir))).rejects.toBeInstanceOf(PageStuckError);
    const coder = chromiumCoder();
    await expect(coder.convert({ data: png(), mime: "image/png", width: 4, height: 4, out: "image/webp", quality: 0.8 })).rejects.toBeInstanceOf(PageStuckError);
    await coder.close();
    expect(liveBrowsers()).toBe(0);
    delete process.env.THREESMITH_PAGE_DEADLINE_MS;
    // and without the limit the same calls work, and leave no browser behind
    const ok = await compileShaders({ path: dir });
    expect(ok).toMatchObject({ ok: true, compiled: 1, failed: 0 });
    const again = chromiumCoder();
    expect("data" in (await again.convert({ data: png(), mime: "image/png", width: 4, height: 4, out: "image/webp", quality: 0.8 }))).toBe(true);
    await again.close();
    expect(liveBrowsers()).toBe(0);
  }, 90_000);

  it.skipIf(!have)("a guarded page that never answers is stopped by the call limit", async () => {
    const g = await launchGuarded({ callTimeoutMs: 1500, what: "The test page" });
    await expect(
      g.run(async () => {
        const page = await g.browser.newPage();
        g.watch(page);
        return page.evaluate("(() => { for (;;) {} })()");
      }),
    ).rejects.toThrow(/The test page did not answer within/);
    expect(g.stopped()).toBeInstanceOf(PageStuckError);
    expect(liveBrowsers()).toBe(0);
  }, 30_000);
});

describe.skipIf(!have)("the page limits hold for the probes on the project's page", () => {
  // draws, then stops answering: every probe that reads the page after that must end, with the browser closed
  const HANGS = "const x = document.getElementById('c').getContext('2d'); x.fillRect(0, 0, 50, 50); setTimeout(() => { for (;;) {} }, 400);";
  const limits = { callTimeoutMs: 2500, deadlineMs: 60_000 };
  const hung = (r: unknown): boolean => r instanceof PageStuckError || ((r as { issues?: { kind: string }[] }).issues ?? []).some((i) => i.kind === "page-hung");

  it("load budget, draw trace, overdraw and raycast timing end on a page that hangs", async () => {
    const dir = html(HANGS);
    const runs: [string, () => Promise<unknown>][] = [
      ["perf --load", () => perf({ target: dir, load: true, loadBudget: { firstFrameMs: 5000 }, seconds: 1, save: false, ...limits })],
      ["perf --trace", () => trace({ target: dir, ...limits })],
      ["look --overdraw", () => look({ target: dir, overdraw: true, wait: 800, ...limits })],
      ["play", () => play({ target: dir, steps: [{ type: "wait", ms: 800 }], screenshot: false, ...limits })],
    ];
    for (const [name, run] of runs) {
      const r = await run().catch((e: unknown) => e);
      expect(hung(r), `${name}: ${r instanceof Error ? r.message : JSON.stringify(r).slice(0, 300)}`).toBe(true);
      expect(liveBrowsers(), name).toBe(0);
    }
    expect(existsSync(join(dir, ".threesmith", "perf"))).toBe(false);
  }, 120_000);

  it("check --a11y keeps the page-hung finding when the page hangs in the reduced-motion load", async () => {
    // moves by itself, so the probe loads it again with reduced motion; that load stops answering
    const dir = html(
      "const x = document.getElementById('c').getContext('2d'); let t = 0; const still = matchMedia('(prefers-reduced-motion: reduce)').matches;" +
        "(function f() { t += 7; x.fillStyle = 'rgb(' + (t % 255) + ',80,80)'; x.fillRect(0, 0, 300, 200); requestAnimationFrame(f); })();" +
        "if (still) setTimeout(() => { for (;;) {} }, 300);",
    );
    const r = await check({ target: dir, a11y: true, wait: 600, ...limits });
    expect(r.ok).toBe(false);
    expect(r.issues.map((i) => i.kind)).toContain("page-hung");
    expect(liveBrowsers()).toBe(0);
  }, 120_000);

  it("check --a11y on a page that is fine reports and closes", async () => {
    const dir = html("const x = document.getElementById('c').getContext('2d'); x.fillRect(0, 0, 50, 50);");
    const r = await check({ target: dir, a11y: true, wait: 300 });
    expect(r.a11y?.findings.map((f) => f.kind)).toContain("canvas-no-fallback");
    expect(r.issues.map((i) => i.kind)).not.toContain("page-hung");
    expect(liveBrowsers()).toBe(0);
  }, 60_000);

  it("a page that floods the console is cut off under the load probe too", async () => {
    const dir = html("const x = document.getElementById('c').getContext('2d'); x.fillRect(0, 0, 50, 50); for (let i = 0; i < 3000; i++) console.error('bad ' + i);");
    const r = await perf({ target: dir, load: true, seconds: 1, save: false });
    // what the page raised is cut at the cap; the probe's own findings (no frame ran) come after it
    const fromPage = r.issues.filter((i) => i.kind === "console-error");
    expect(fromPage).toHaveLength(MAX_ISSUES);
    expect(r.issues.filter((i) => i.kind === "too-many-issues")).toHaveLength(1);
    expect(r.issues.length).toBeLessThanOrEqual(MAX_ISSUES + 3);
    expect(r.load).toBeDefined();
    expect(liveBrowsers()).toBe(0);
  }, 60_000);
});

describe("masking and vendored three for the framework rules and the import cost", () => {
  it("all 21 framework rules are marked as matching code", () => {
    expect(EXTRA.size).toBe(21);
    for (const id of EXTRA) expect(RULES.find((r) => r.id === id)?.inCode, id).toBe(true);
    // Unrelated review rules may be added without changing the framework contract.
    expect(new Set(RULES.map((r) => r.id)).size).toBe(RULES.length);
  });

  it("a sentence that names the APIs is text", () => {
    const prose = [
      "import * as THREE from 'three';",
      "import RAPIER from '@dimforge/rapier3d-compat';",
      "import { EffectComposer, EffectPass } from 'postprocessing';",
      "const renderer = new THREE.WebGLRenderer();",
      "export function help() {",
      "  requestAnimationFrame(help);",
      '  console.log("call world.step(delta) once and world.timestep = dt after RAPIER.init() and new RAPIER.World() here");',
      '  console.log("in the loop: new RAPIER.RigidBodyDesc() or new EffectPass(camera, new BloomEffect()) or mesh.clone() are slow");',
      "  console.log('renderer.toneMapping = THREE.ACESFilmicToneMapping; and controls.autoRotate = true; are set elsewhere');",
      "  console.log('renderer.domElement.addEventListener(\"click\", pick) and window.addEventListener(\"pointermove\", cast) need care');",
      "  console.log('do not write m.onBeforeCompile = (shader) => { shader.fragmentShader = shader.fragmentShader.replace(\"no such text\", \"\"); } here');",
      "  renderer.render(scene, camera);",
      "}",
      "",
    ].join("\n");
    const r = reviewFiles({ "package.json": JSON.stringify({ dependencies: { three: "*", postprocessing: "*", "@dimforge/rapier3d-compat": "*" } }), "a.js": prose });
    expect(ids(r).filter((id) => EXTRA.has(id))).toEqual([]);
  });

  it("a quote or a backtick in a regular expression hides no code from them", () => {
    expect(maskStrings('a = s.replace(/"/g, x); if (on) { useFrame(cb); } b = "text here";')).toBe('a = s.replace(/ /g, x); if (on) { useFrame(cb); } b = "         ";');
    expect(maskStrings("a = s.replace(/`/g, x); useFrame(cb); c = `t ${1}`;")).toBe("a = s.replace(/ /g, x); useFrame(cb); c = `      `;");
    expect(maskStrings("const half = a / b; const q = 'it'; const r = c / d;")).toBe("const half = a / b; const q = '  '; const r = c / d;");
    expect(blankStrings('a = s.replace(/"/g, x); pass(THREE); b = "THREE";')).toBe('a = s.replace(/ /g, x); pass(THREE); b = "     ";');
    const R3F = "import { Canvas, useFrame } from '@react-three/fiber';\n";
    const body = (first: string) => `${R3F}export function Spin({ on, name }) {\n  ${first}\n  if (on) { useFrame(() => {}); }\n  return <mesh name={name} />;\n}\n`;
    const plain = reviewFiles({ "a.jsx": body("const clean = name;") });
    expect(ids(plain)).toContain("r3f-conditional-hook");
    // one line: without regular expressions read as such, the quote would open a string that swallows the hook
    const sameLine = reviewFiles({ "a.jsx": `${R3F}export function Spin({ on, name }) {\n  const clean = name.replace(/"/g, ''); if (on) { useFrame(() => {}); }\n  return <mesh name={clean} />;\n}\n` });
    expect(ids(sameLine)).toContain("r3f-conditional-hook");
    const tick = reviewFiles({ "a.jsx": body("const clean = name.replace(/`/g, '');") });
    expect(ids(tick)).toContain("r3f-conditional-hook");
  });

  it("vendored three is skipped by the framework rules and by the import cost", () => {
    const orbit = readFileSync(join(THREE_DIR, "examples", "jsm", "controls", "OrbitControls.js"), "utf8");
    const build = readFileSync(join(THREE_DIR, "build", "three.module.js"), "utf8");
    const pass = readFileSync(join(THREE_DIR, "examples", "jsm", "postprocessing", "EffectComposer.js"), "utf8");
    const app = "import * as THREE from 'three';\nimport { OrbitControls } from './libs/OrbitControls.js';\nconst renderer = new THREE.WebGLRenderer();\nrenderer.setAnimationLoop(() => {});\nexport const c = new OrbitControls(new THREE.PerspectiveCamera(), renderer.domElement);\n";
    const dir = project({ "package.json": "{}", "js/main.js": app, "libs/OrbitControls.js": orbit, "libs/three.module.js": build, "libs/EffectComposer.js": pass });
    const r = review({ path: dir, three: THREE_DIR });
    expect(r.vendored?.sort()).toEqual(["libs/EffectComposer.js", "libs/OrbitControls.js", "libs/three.module.js"]);
    expect(r.findings.filter((f) => f.file.startsWith("libs/"))).toEqual([]);
    expect(ids(r).filter((id) => EXTRA.has(id))).toEqual([]);
    const cost = importCost(dir, { three: THREE_DIR });
    // only the project's own import of 'three': the copies import three and each other, and are not counted
    expect(cost.entries).toEqual([{ spec: "three", at: "js/main.js:1", files: 1 }]);
    expect(cost.addons).toEqual([]);
    expect(cost.namespaces.map((n) => n.at)).toEqual(["js/main.js:1"]);
  });

  it("the import cost reads imports in code, not in strings, and survives a quote in a regular expression", () => {
    const dir = project({
      "a.js": "import * as THREE from 'three';\nexport const hint = \"write: import { OrbitControls } from 'three/addons/controls/OrbitControls.js' and import * as T from 'three/webgpu'\";\nexport const tpl = `import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'`;\nexport const m = new THREE.Mesh();\n",
      "b.js": "import * as THREE from 'three';\nconst clean = (s) => s.replace(/\"/g, ''); register(THREE);\nexport const m = new THREE.Mesh();\n",
    });
    const cost = importCost(dir, { three: THREE_DIR });
    expect(cost.addons).toEqual([]);
    expect(cost.entries.map((e) => e.spec)).toEqual(["three"]);
    expect(cost.issues.map((i) => i.kind)).toEqual(["three-namespace-escapes"]);
    expect(cost.issues[0]!.at).toBe("b.js:2");
    expect(cost.namespaces).toEqual([
      { at: "a.js:1", name: "THREE", escapes: 0 },
      { at: "b.js:1", name: "THREE", escapes: 1 },
    ]);
  });
});

describe("three per package for the shader patch rule and the shader compile", () => {
  const PATCH = "import * as THREE from 'three';\nconst m = new THREE.MeshBasicMaterial();\nm.onBeforeCompile = (shader) => {\n  shader.fragmentShader = shader.fragmentShader.replace('gl_FragColor = vec4( outgoingLight, diffuseColor.a );', 'gl_FragColor = vec4( 1.0 );');\n};\nexport const s = new THREE.ShaderMaterial({ vertexShader: 'void main() { gl_Position = vec4( position, 1.0 ); }', fragmentShader: 'void main() { gl_FragColor = vec4( 1.0 ); }' });\n";

  /** packages/new on the installed three; packages/old on another release (`inline`: its basic shader holds the line itself, as before the chunk). */
  function monorepo(inline = false): string {
    const dir = project({ "package.json": "{}", "packages/new/package.json": "{}", "packages/new/src/a.js": PATCH, "packages/old/package.json": "{}", "packages/old/src/a.js": PATCH });
    withThree(join(dir, "packages", "new"));
    const old = fakeRelease("150");
    // the chunk table the rule checks its reading against
    mkdirSync(join(old, "src", "renderers", "shaders"), { recursive: true });
    cpSync(join(THREE_DIR, "src", "renderers", "shaders", "ShaderChunk.js"), join(old, "src", "renderers", "shaders", "ShaderChunk.js"));
    if (inline) {
      const build = join(old, "build", "three.module.js");
      const text = readFileSync(build, "utf8");
      expect(text).toContain("#include <opaque_fragment>");
      writeFileSync(build, text.replace(/#include <opaque_fragment>/g, "gl_FragColor = vec4( outgoingLight, diffuseColor.a );"));
    }
    mkdirSync(join(dir, "packages", "old", "node_modules"), { recursive: true });
    symlinkSync(old, join(dir, "packages", "old", "node_modules", "three"), "dir");
    return dir;
  }
  const patchHits = (dir: string): string[] =>
    review({ path: dir })
      .findings.filter((f) => f.rule === "shader-patch-literal-missing")
      .map((f) => f.file);

  it.skipIf(!CAN_SYMLINK)("shader-patch-literal-missing reads the shader text of each package's own three", () => {
    // both releases keep the line in a chunk: the patch is dead in both packages
    expect(patchHits(monorepo())).toEqual(["packages/new/src/a.js", "packages/old/src/a.js"]);
    // the old release has the line in the shader itself: the patch works there, and only the new package is told
    const dir = monorepo(true);
    expect(review({ path: dir }).installs?.map((i) => i.dir)).toEqual(["packages/new", "packages/old"]);
    expect(patchHits(dir)).toEqual(["packages/new/src/a.js"]);
  });

  it.skipIf(!have || !CAN_SYMLINK)("check --shaders compiles each material with its own package's three", async () => {
    const dir = monorepo();
    const r = await compileShaders({ path: dir });
    expect(r).toMatchObject({ ok: true, compiled: 2, failed: 0, skipped: 0 });
    expect(r.installs?.map((i) => `${i.dir} ${i.version} ${i.units}`)).toEqual([`packages/new ${JSON.parse(readFileSync(join(THREE_DIR, "package.json"), "utf8")).version} 1`, "packages/old 0.150.0 1"]);
    expect(formatShaders(r)).toContain("three per package: packages/new");
    expect(liveBrowsers()).toBe(0);
    // one package alone reads as before
    const one = await compileShaders({ path: join(dir, "packages", "old") });
    expect(one.three).toBe("0.150.0");
    expect(one.installs).toBeUndefined();
  }, 90_000);

  it("no three anywhere is still one clear error", async () => {
    const dir = project({ "package.json": "{}", "a/x.js": PATCH });
    await expect(compileShaders({ path: dir, three: join(dir, "nope") })).rejects.toThrow(/three is not installed/);
  });
});

describe("answers of the new features are capped", () => {
  it("the texture table", () => {
    const side = { mime: "image/png", width: 512, height: 512, bytes: 100_000, gpuBytes: 1_400_000 };
    const report: TextureReport = {
      rows: Array.from({ length: 400 }, (_, i) => ({ name: `texture-${i}`, slots: ["baseColorTexture", "emissiveTexture", "normalTexture", "occlusionTexture"], before: side, after: side, action: "kept", changed: false })),
      bytesBefore: 1,
      bytesAfter: 1,
      gpuBefore: 1,
      gpuAfter: 1,
      skipped: Array.from({ length: 300 }, (_, i) => `texture-${i}: no encoder`),
      notes: [],
      fallbacks: [],
    };
    const lines = formatTextureReport(report);
    expect(lines.length).toBeLessThanOrEqual(24);
    expect(lines.join("\n").length).toBeLessThan(4000);
    expect(lines.join("\n")).toContain("+388 more");
    expect(lines.at(-1)).toBe("skipped: +292 more");
  });

  it("the import cost of a project with hundreds of files", () => {
    const files: Record<string, string> = { "package.json": "{}" };
    for (let i = 0; i < 300; i++) files[`src/f${String(i).padStart(3, "0")}.js`] = `import * as THREE from 'three';\nimport { X${i} } from 'three/src/deep/X${i}.js';\nregister(THREE);\n`;
    const cost = importCost(project(files), { three: THREE_DIR });
    const escapes = cost.issues.filter((i) => i.kind === "three-namespace-escapes");
    expect(escapes).toHaveLength(MAX_NAMESPACE_ISSUES + 1);
    expect(escapes.at(-1)!.message).toContain(`+${300 - MAX_NAMESPACE_ISSUES} more file(s)`);
    const text = formatImportCost(cost).join("\n");
    expect(text.length).toBeLessThan(3000);
    expect(text).toContain("+293 more");
  });

  it("overdraw and a11y", () => {
    const objects = Array.from({ length: 80 }, (_, i) => ({ name: `object-${i}`, fill: 1, covers: 0.5, max: 3, meshes: 1 }));
    const report = { found: true, width: 160, height: 120, avg: 2, avgCovered: 3, max: 9, empty: 0.1, n: 4, over: 0.2, atLeast: { 2: 0.5, 4: 0.2, 8: 0.1 }, objects, skipped: 12 } as unknown as OverdrawReport;
    expect(formatOverdraw(report).length).toBeLessThanOrEqual(10);
    const finding = { kind: "canvas-no-fallback" as const, severity: "warn" as const, canvas: "canvas[0]", message: "m", fix: "f" };
    const data = checkData(
      {
        ok: true,
        url: "u",
        issues: [],
        stats: { frames: 1, canvases: 20, threeRevision: null, contexts: [] },
        a11y: { canvases: [], keyListeners: false, readsReducedMotion: false, motion: { normal: null, reduced: null }, findings: Array.from({ length: 41 }, () => finding) },
      } as never,
      10,
    ) as { a11y?: unknown[] };
    expect(data.a11y).toHaveLength(10);
  });

  it.skipIf(!have || !CAN_SYMLINK)("a draw trace is paged, through the MCP tool too", async () => {
    const dir = withThree(
      project({
        "index.html": `<!doctype html><html><body><script type="importmap">{"imports":{"three":"./node_modules/three/build/three.module.js"}}</script><script type="module">
import * as THREE from 'three';
const renderer = new THREE.WebGLRenderer(); renderer.setSize(300, 200); document.body.appendChild(renderer.domElement);
const scene = new THREE.Scene(); const camera = new THREE.PerspectiveCamera(60, 1.5, 0.1, 100); camera.position.z = 30;
for (let i = 0; i < 120; i++) { const m = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial({ color: i })); m.name = 'box-' + i; m.position.x = (i % 12) - 6; m.position.y = Math.floor(i / 12) - 5; scene.add(m); }
renderer.setAnimationLoop(() => renderer.render(scene, camera));
</script></body></html>`,
      }),
    );
    const t = await trace({ target: dir, limit: 10, offset: 100 });
    expect(t.recorded).toBe(120);
    expect(t.draws).toHaveLength(10);
    const c = await client({ root: dir });
    const text = textOf(await c.callTool({ name: "three_perf", arguments: { target: ".", trace: true, trace_limit: 5, trace_offset: 20 } }));
    expect(text).toMatch(/draws 21-25 of 120: offset 25 shows the next 5/);
    expect(text.length).toBeLessThan(6000);
    // without trace_limit each tier lists what the schema text says
    for (const tier of ["cheap", "premium"] as const) {
      const p = await client({ root: dir, tier });
      expect(textOf(await p.callTool({ name: "three_perf", arguments: { target: ".", trace: true } })), tier).toContain(`draws 1-${TRACE_LIMIT[tier]} of 120`);
    }
    expect(liveBrowsers()).toBe(0);
  }, 120_000);
});
