import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { blankness, diff } from "./diff.js";
import { decodePng, encodePng } from "./png.js";
import type { Explanation } from "../explain/explain.js";
import { PageStuckError, openPage } from "./page.js";
import { assertFileName, assertNoLinks, insideDir } from "../project/names.js";
import { runStep } from "./steps.js";
import { settle } from "./clock.js";
import { formatIssues } from "./util.js";
import { A11Y_INIT, a11yProbe, formatA11y, type A11yReport } from "./a11y.js";
import { INSPECT_EVAL, INSPECT_INIT, MEMORY_EVAL, formatScene, type SceneReport } from "./inspect.js";

export interface CheckOptions {
  /** Folder with the page, or an http(s) URL of a running dev server. */
  target: string;
  /** HTML file inside the folder. Default index.html. */
  entry?: string;
  /** Folder the static server serves, when the page needs files above its own folder (for example ../node_modules). Default: the target folder. */
  root?: string;
  width?: number;
  height?: number;
  /** Milliseconds to let the scene run before the screenshot. Default 2000. */
  wait?: number;
  /** Also try WebGPU (best effort). */
  webgpu?: boolean;
  /** Baseline name; compares to .threesmith/baselines/<name>.png. */
  baseline?: string;
  updateBaseline?: boolean;
  /** Share of changed pixels that fails the baseline. Default 0.005. */
  tolerance?: number;
  /** Per-channel threshold for "changed". Default 16. */
  threshold?: number;
  /** Where baselines and diffs live. Default <folder>/.threesmith. */
  stateDir?: string;
  /** Steps to run (click, press, drag, wheel, wait) after the scene has started and before the screenshot. */
  steps?: Step[];
  /** Read the live scene graph and diagnose why objects are not visible. Done anyway when the frame is blank. */
  inspect?: boolean;
  /** Sample GPU memory twice this many ms apart to catch leaks (0 = off). Default 1500 with inspect, else 0. */
  leakMs?: number;
  /** Console warnings that are not a problem. Substring match. */
  ignore?: string[];
  /** Deterministic clock: seed for Math.random; pauses the clock so waits become frames (see clock.ts). */
  seed?: number;
  /** Deterministic clock: milliseconds per frame (default 1000/60). */
  fixedDt?: number;
  /** Stops the run when it aborts (see PageOptions). */
  signal?: AbortSignal;
  /** Time limits of the run and of one page call, in ms (see PageOptions). */
  deadlineMs?: number;
  callTimeoutMs?: number;
  /** Also check canvas accessibility on the page (label, reduced motion, keyboard); findings never fail the check. */
  a11y?: boolean;
}

/** Things to do on the page before the screenshot, in order. */
export type Step =
  | { type: "wait"; ms: number }
  | { type: "click"; selector?: string; x?: number; y?: number }
  | { type: "press"; key: string }
  | { type: "drag"; from: [number, number]; to: [number, number] }
  | { type: "wheel"; deltaY: number }
  | { type: "wait-for"; selector: string; timeout?: number };

export function parseSteps(input: string): Step[] {
  const data = JSON.parse(input) as unknown;
  if (!Array.isArray(data)) throw new Error("steps must be a JSON array");
  const types = new Set(["wait", "click", "press", "drag", "wheel", "wait-for"]);
  for (const s of data) {
    if (!s || typeof s !== "object" || !types.has((s as { type?: string }).type ?? "")) {
      throw new Error(`unknown step ${JSON.stringify(s)}; types: ${[...types].join(", ")}`);
    }
  }
  return data as Step[];
}

export type IssueKind =
  | "page-error"
  | "console-error"
  | "console-warn"
  | "request-failed"
  | "no-canvas"
  | "no-webgl"
  | "context-lost"
  | "blank"
  | "no-frames"
  | "video"
  | "baseline-diff"
  | "baseline-size"
  | "baseline-missing"
  | "step-failed"
  | "scene"
  | "leak"
  | "load-failed"
  | "webgpu-fallback"
  | "page-hung"
  | "page-crashed"
  | "too-many-issues";

export interface Issue {
  kind: IssueKind;
  severity: "error" | "warn";
  message: string;
  /** Full text of a console message (shader errors span many lines). */
  detail?: string;
  /** Known causes and fixes for this message. */
  explanations?: Explanation[];
  /** For shader errors: where the failing line is in the project. */
  shader?: { stage: string; line: number; message: string; code?: string; source?: string }[];
}

export interface CheckResult {
  ok: boolean;
  url: string;
  issues: Issue[];
  stats: {
    canvases: number;
    contexts: string[];
    frames: number;
    threeRevision: string | null;
    dominantColor: number;
    webgpuAdapter: boolean | null;
    /** The backend the page actually drew with (see Backend). */
    backend: Backend;
    /** The GPU behind it: the WebGL renderer string or the WebGPU adapter (vendor, architecture), or null. */
    adapter: string | null;
  };
  screenshot?: string;
  scene?: SceneReport;
  baseline?: { name: string; status: "created" | "updated" | "match" | "diff" | "size" | "missing"; ratio?: number; diffImage?: string };
  /** With a11y: the canvases, the motion measured and the accessibility findings (warn and info only). */
  a11y?: A11yReport;
}

/**
 * The backend the page drew with: `webgpu`, `webgl2`, `webgl` (WebGL 1), `webgpu-fallback-webgl2` (the page asked for
 * a WebGPU adapter, got none or did not use it, and drew with WebGL 2, as WebGPURenderer does silently), `2d`, or `none`.
 */
export type Backend = "webgpu" | "webgl2" | "webgl" | "webgpu-fallback-webgl2" | "2d" | "none";

/** What the page did with the GPU, as INIT records it. */
export interface GpuUse {
  contexts: string[];
  /** The page called navigator.gpu.requestAdapter(). */
  requested: boolean;
  /** The adapter it got: "vendor architecture" (with "fallback adapter" when it is one), "" when unnamed, null when none. */
  gpuAdapter: string | null;
  /** The WebGL renderer string of the first WebGL context (unmasked when the browser allows it). */
  glRenderer: string | null;
}

/** Names the backend from what the page did. Pure, so it can be tested without a browser. */
export function backendOf(use: GpuUse): { backend: Backend; adapter: string | null } {
  const has = (t: string) => use.contexts.includes(t);
  const gl = use.glRenderer ? use.glRenderer.slice(0, 120) : null;
  if (has("webgpu")) return { backend: "webgpu", adapter: use.gpuAdapter || (use.gpuAdapter === "" ? "unnamed adapter" : null) };
  if (has("webgl2")) return { backend: use.requested ? "webgpu-fallback-webgl2" : "webgl2", adapter: gl };
  if (has("webgl") || has("experimental-webgl")) return { backend: "webgl", adapter: gl };
  if (has("2d")) return { backend: "2d", adapter: null };
  return { backend: "none", adapter: null };
}

/** Counts contexts, lost contexts and animation frames, and records which GPU API the page used. Runs before any page script. */
export const INIT = `(() => {
  const w = window;
  w.__ts = { contexts: [], lost: 0, frames: 0, gpu: { requested: false, adapter: null }, glRenderer: null };
  const orig = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
    const ctx = orig.call(this, type, ...rest);
    if (ctx) {
      w.__ts.contexts.push(String(type));
      if (String(type).startsWith('webgl') || String(type) === 'experimental-webgl') {
        this.addEventListener('webglcontextlost', () => { w.__ts.lost++; });
        if (w.__ts.glRenderer === null) {
          try {
            const ext = ctx.getExtension('WEBGL_debug_renderer_info');
            w.__ts.glRenderer = String(ctx.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : ctx.RENDERER));
          } catch { w.__ts.glRenderer = ''; }
        }
      }
    }
    return ctx;
  };
  const gpu = navigator.gpu;
  if (gpu && typeof gpu.requestAdapter === 'function') {
    const request = gpu.requestAdapter.bind(gpu);
    w.__ts.requestAdapter = request;
    gpu.requestAdapter = async (...args) => {
      w.__ts.gpu.requested = true;
      const a = await request(...args);
      if (a) {
        const i = a.info || {};
        w.__ts.gpu.adapter = [i.vendor, i.architecture, i.description].filter(Boolean).join(' ') + (i.isFallbackAdapter ? ' (fallback adapter)' : '');
      }
      return a;
    };
  }
  const raf = w.requestAnimationFrame.bind(w);
  w.requestAnimationFrame = (cb) => raf((t) => { w.__ts.frames++; cb(t); });
})();`;

export async function check(opts: CheckOptions): Promise<CheckResult> {
  if (opts.baseline !== undefined) assertFileName(opts.baseline, "the baseline name");
  const opened = await openPage({ ...opts, init: [INIT, INSPECT_INIT, ...(opts.a11y ? [A11Y_INIT] : [])] });
  const { page, url, issues } = opened;
  const stateDir = opened.stateDir;
  const result: CheckResult = {
    ok: false,
    url,
    issues,
    stats: { canvases: 0, contexts: [], frames: 0, threeRevision: null, dominantColor: 0, webgpuAdapter: null, backend: "none", adapter: null },
  };
  try {
    if (!opened.loaded) return result;
    await settle(page, opts.wait ?? 2000);
    for (const [i, step] of (opts.steps ?? []).entries()) {
      try {
        await runStep(page, step);
      } catch (e) {
        issues.push({ kind: "step-failed", severity: "error", message: `step ${i + 1} (${step.type}) failed: ${(e as Error).message.split("\n")[0]}` });
        break;
      }
      await settle(page, 100); // let the next frame draw
    }
    const stats = await page.evaluate(`(async () => {
      const w = window;
      let adapter = null;
      const request = w.__ts.requestAdapter || (navigator.gpu && navigator.gpu.requestAdapter.bind(navigator.gpu));
      if (request) {
        try { adapter = !!(await request()); } catch { adapter = false; }
      }
      return {
        canvases: document.querySelectorAll("canvas").length,
        contexts: w.__ts.contexts,
        lost: w.__ts.lost,
        frames: w.__ts.frames,
        revision: w.__THREE__ ?? null,
        adapter,
        requested: w.__ts.gpu.requested,
        gpuAdapter: w.__ts.gpu.adapter,
        glRenderer: w.__ts.glRenderer,
      };
    })()`) as { canvases: number; contexts: string[]; lost: number; frames: number; revision: string | null; adapter: boolean | null; requested: boolean; gpuAdapter: string | null; glRenderer: string | null };
    result.stats.canvases = stats.canvases;
    result.stats.contexts = stats.contexts;
    result.stats.frames = stats.frames;
    result.stats.threeRevision = stats.revision;
    result.stats.webgpuAdapter = opts.webgpu ? stats.adapter : null;
    const used = backendOf({ contexts: stats.contexts, requested: stats.requested, gpuAdapter: stats.gpuAdapter, glRenderer: stats.glRenderer });
    result.stats.backend = used.backend;
    result.stats.adapter = used.adapter;
    if (used.backend === "webgpu-fallback-webgl2") {
      const why = stats.gpuAdapter === null ? (opts.webgpu ? "no WebGPU adapter in this browser (on Linux it needs libvulkan and a Vulkan or SwiftShader driver; see threesmith doctor)" : "WebGPU is off in this run (pass webgpu: true / --webgpu to try it)") : "it got an adapter but drew with WebGL 2 (forceWebGL, or the WebGPU init failed)";
      issues.push({ kind: "webgpu-fallback", severity: "warn", message: `The page asked for WebGPU but drew with WebGL 2: ${why}. This run did not test the WebGPU backend.` });
    }

    const usesGpu = stats.contexts.some((c) => c.startsWith("webgl") || c === "webgpu");
    if (!stats.canvases) issues.push({ kind: "no-canvas", severity: "error", message: "The page has no <canvas>; the scene never attached its renderer." });
    else if (!usesGpu) issues.push({ kind: "no-webgl", severity: "error", message: "A canvas exists but no WebGL/WebGPU context was created on it." });
    if (stats.lost) issues.push({ kind: "context-lost", severity: "error", message: `The WebGL context was lost ${stats.lost} time(s).` });
    if (stats.canvases && stats.frames === 0 && !issues.some((i) => i.kind === "page-error")) {
      issues.push({ kind: "no-frames", severity: "warn", message: "No requestAnimationFrame callback ran. Fine for a static scene rendered once (or with setAnimationLoop on WebXR); otherwise the loop never started." });
    }

    const shot = await page.screenshot({ type: "png" });
    mkdirSync(stateDir, { recursive: true });
    const shotPath = join(stateDir, "last.png");
    writeFileSync(shotPath, shot);
    result.screenshot = shotPath;
    const img = decodePng(shot);
    // judge blankness on the largest canvas only: the page around it is usually one flat color
    let canvasImg = img;
    if (stats.canvases) {
      const sizes = (await page.evaluate(
        `Array.from(document.querySelectorAll("canvas")).map((c) => { const r = c.getBoundingClientRect(); return r.width * r.height; })`,
      )) as number[];
      const biggest = sizes.indexOf(Math.max(...sizes));
      try {
        canvasImg = decodePng(await page.locator("canvas").nth(biggest).screenshot({ type: "png", timeout: 5000 }));
      } catch {
        canvasImg = img;
      }
    }
    const bl = blankness(canvasImg);
    result.stats.dominantColor = Number(bl.dominant.toFixed(4));
    if (stats.canvases && bl.blank) {
      issues.push({ kind: "blank", severity: "error", message: `The screenshot is ${(bl.dominant * 100).toFixed(1)}% one color: nothing visible was drawn (no lights, camera inside the object, or nothing added to the scene?).` });
    }

    const blank = issues.some((i) => i.kind === "blank");
    if ((opts.inspect || blank) && stats.canvases) {
      const leakMs = opts.leakMs ?? (opts.inspect ? 1500 : 0);
      const before = leakMs > 0 ? ((await page.evaluate(MEMORY_EVAL)) as { geometries: number; textures: number } | null) : null;
      if (before) await page.waitForTimeout(leakMs);
      const after = before ? ((await page.evaluate(MEMORY_EVAL)) as { geometries: number; textures: number } | null) : null;
      const scene = (await page.evaluate(INSPECT_EVAL)) as SceneReport;
      if (before && after) scene.memory = { before, after, ms: leakMs };
      result.scene = scene;
      for (const d of scene.diagnoses.filter((x) => x.severity === "error")) {
        issues.push({ kind: "scene", severity: blank ? "error" : "warn", message: `${d.object ? d.object + ": " : ""}${d.message} Fix: ${d.fix}` });
      }
      if (before && after) {
        const g = after.geometries - before.geometries;
        const t = after.textures - before.textures;
        if (g >= 3 || t >= 3) {
          issues.push({
            kind: "leak",
            severity: "warn",
            message: `GPU memory keeps growing while the scene runs: +${g} geometries, +${t} textures in ${leakMs} ms. Something creates geometries/materials/textures every frame or replaces objects without dispose().`,
          });
        }
      }
    }

    if (opts.baseline) {
      const file = insideDir(join(stateDir, "baselines"), "the baseline", `${opts.baseline}.png`);
      assertNoLinks(stateDir, file, "the baseline");
      const baseline: NonNullable<CheckResult["baseline"]> = { name: opts.baseline, status: "match" };
      result.baseline = baseline;
      let existing: Buffer | undefined;
      try {
        existing = readFileSync(file);
      } catch {
        existing = undefined; // no baseline yet
      }
      if (!existing || opts.updateBaseline) {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, shot);
        baseline.status = existing ? "updated" : "created";
      } else {
        const expected = decodePng(existing);
        const d = diff(expected, img, { threshold: opts.threshold ?? 16 });
        baseline.ratio = Number(d.ratio.toFixed(5));
        if (d.sizeMismatch) {
          baseline.status = "size";
          issues.push({ kind: "baseline-size", severity: "error", message: `Screenshot is ${img.width}x${img.height}, baseline is ${expected.width}x${expected.height}.` });
        } else if (d.ratio > (opts.tolerance ?? 0.005)) {
          baseline.status = "diff";
          const diffPath = insideDir(join(stateDir, "diff"), "the baseline diff", `${opts.baseline}.png`);
          assertNoLinks(stateDir, diffPath, "the baseline diff");
          mkdirSync(dirname(diffPath), { recursive: true });
          if (d.image) writeFileSync(diffPath, encodePng(d.image));
          baseline.diffImage = diffPath;
          const box = d.box ? ` in a ${d.box.width}x${d.box.height} area at ${d.box.x},${d.box.y}` : "";
          issues.push({ kind: "baseline-diff", severity: "error", message: `${(d.ratio * 100).toFixed(2)}% of pixels changed${box} (limit ${((opts.tolerance ?? 0.005) * 100).toFixed(2)}%).` });
        }
      }
    }
    if (opts.a11y && stats.canvases) {
      // last: it loads the page again with reduced motion, and what that load logs is not this run's
      const seen = issues.length;
      try {
        result.a11y = await a11yProbe(page, opts.wait ?? 2000);
        // the probe measures what it can and says nothing about a page that stopped answering after the second
        // load: one more call, so a hang there ends as page-hung like anywhere else
        if (!opened.stopped) await page.evaluate("1");
      } finally {
        // a run that was stopped during the probe (hung, crashed, out of time) keeps that finding
        const stop = issues.slice(seen).filter((i) => i.kind === "page-hung" || i.kind === "page-crashed");
        issues.length = seen;
        issues.push(...stop);
      }
      if (opened.stopped) throw opened.stopped;
    }
  } catch (e) {
    // a page that hung or crashed is a failed check with that issue (already in the list), not a broken tool
    if (opened.stopped && !(opened.stopped instanceof PageStuckError)) throw opened.stopped;
    if (!opened.stopped) {
      // a page too busy to give a screenshot or answer a step in time is the same finding
      if ((e as Error)?.name !== "TimeoutError") throw e;
      issues.push({ kind: "page-hung", severity: "error", message: `The page was too busy to answer in time (${(e as Error).message.split("\n")[0]}): its main thread is blocked, or it does far too much work per frame.` });
    }
  } finally {
    await opened.close();
  }
  result.ok = !issues.some((i) => i.severity === "error");
  return result;
}

/** The backend in words, for the text output. */
export function formatBackend(b: Backend): string {
  return b === "webgpu-fallback-webgl2" ? "WebGL 2 (WebGPU fallback)" : b === "webgpu" ? "WebGPU" : b === "webgl2" ? "WebGL 2" : b === "webgl" ? "WebGL 1" : b;
}

export function formatCheck(r: CheckResult): string {
  const out = [`Threesmith check: ${r.ok ? "PASS" : "FAIL"} – ${r.url}`];
  const s = r.stats;
  out.push(`canvases ${s.canvases} · contexts ${s.contexts.join(",") || "none"} · frames ${s.frames} · three ${s.threeRevision ? "r" + s.threeRevision : "?"}`);
  out.push(`backend ${formatBackend(s.backend)}${s.adapter ? ` · adapter ${s.adapter}` : ""}`);
  out.push(...formatIssues(r.issues));
  if (r.scene) out.push("", formatScene(r.scene, { maxNodes: 40 }));
  if (r.a11y) out.push(...formatA11y(r.a11y));
  if (r.baseline) out.push(`baseline ${r.baseline.name}: ${r.baseline.status}${r.baseline.ratio !== undefined ? ` (${(r.baseline.ratio * 100).toFixed(2)}% changed)` : ""}${r.baseline.diffImage ? ` – diff: ${r.baseline.diffImage}` : ""}`);
  if (r.screenshot) out.push(`screenshot: ${r.screenshot}`);
  return out.join("\n");
}
