import { lstatSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { findThree } from "../api/install.js";
import type { ThreeInstall } from "../api/types.js";
import { throwIfCancelled } from "../abort.js";
import { locateCode } from "../explain/locate.js";
import { collect, lineOf, readLimited } from "../review/source.js";
import { customChunks, shaderMaterials, type GlslCode, type ShaderMaterialUse } from "../review/parse.js";
import { launchGuarded } from "./page.js";

/** A name as a literal inside a regular expression. */
const escapeRegExp = (s: string): string => s.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");

/**
 * Compiles the GLSL of every ShaderMaterial and RawShaderMaterial found in the source, without running the app: the
 * strings are read statically (a literal, a constant, a script tag, a .glsl/.vert/.frag file imported as text), then
 * handed to the INSTALLED three in headless Chromium (WebGL 2), which adds its own prefix and resolves its shader
 * chunks exactly as it would in the page. Compile and link errors come back with the file and line the user wrote.
 */

export interface ShaderProblem {
  stage: "vertex" | "fragment" | "link" | "setup";
  message: string;
  /** The failing line of the compiled shader. */
  code?: string;
  /** Where that line is in the project, file:line. */
  at?: string;
}

export interface ShaderUnit {
  /** `new ShaderMaterial(` in the source, file:line. */
  at: string;
  kind: "ShaderMaterial" | "RawShaderMaterial";
  status: "ok" | "error" | "skipped";
  /** Why it was not compiled. */
  why?: string;
  problems: ShaderProblem[];
}

export interface ShaderCompileResult {
  ok: boolean;
  root: string;
  /** Version of the three the shaders were compiled with (the one most materials use, in a monorepo). */
  three: string;
  /** A monorepo with more than one three: the version each package's materials were compiled with. */
  installs?: { dir: string; version: string; units: number }[];
  units: ShaderUnit[];
  compiled: number;
  failed: number;
  skipped: number;
  /** Materials over the limit, not compiled. */
  truncated: number;
  /** The WebGL renderer string of the browser that compiled. */
  gpu?: string;
}

export interface ShaderCompileOptions {
  /** Project folder, or a file in it. */
  path: string;
  /** Path to a three package, when it is not in node_modules above the project. */
  three?: string;
  /** Materials to compile at most (default 60, the first in file order). */
  limit?: number;
  /** Overall time limit in ms (default 60000). */
  timeoutMs?: number;
}

const GLSL_EXT = new Set([".glsl", ".vert", ".frag", ".vs", ".fs"]);

interface Stage {
  /** The GLSL as the JS string evaluates to. */
  code: string;
  /** File of the code, relative to the root. */
  file: string;
  /** Line in the file of each line of `code`. */
  lines: number[];
}

/** The value of a JS string literal body: the common escapes and line continuations. */
export function unescapeJs(raw: string): string {
  if (!raw.includes("\\")) return raw;
  return raw.replace(/\\(\r?\n|u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/g, (_m, e: string) => {
    if (e === "n") return "\n";
    if (e === "t") return "\t";
    if (e === "r") return "\r";
    if (e === "0") return "\0";
    if (e.startsWith("\n") || e.startsWith("\r")) return "";
    if (e.startsWith("u{")) return String.fromCodePoint(parseInt(e.slice(2, -1), 16));
    if ((e.startsWith("u") || e.startsWith("x")) && e.length > 1) return String.fromCharCode(parseInt(e.slice(1), 16));
    return e;
  });
}

/** The stage as three will get it, with the file line of each of its lines. */
function stageOf(g: GlslCode): Stage {
  const first = lineOf(g.file.text, g.start);
  // a script tag or a file holds plain text; a literal holds escapes
  const literal = /["'`]/.test(g.file.text[g.start - 1] ?? "");
  const raw = g.file.raw.slice(g.start, g.start + g.code.length);
  const lines: number[] = [];
  const out: string[] = [];
  raw.split("\n").forEach((rawLine, i) => {
    const value = literal ? unescapeJs(rawLine) : rawLine;
    // "a\nb" in one source line is two shader lines on that file line
    for (const piece of value.split("\n")) {
      out.push(piece);
      lines.push(first + i);
    }
  });
  return { code: out.join("\n"), file: g.file.path, lines };
}

/** `vertexShader: name` where name is a default import of a shader file (`import name from './a.vert?raw'`). */
function importedShader(root: string, use: ShaderMaterialUse, key: string): Stage | undefined {
  const m = new RegExp(String.raw`(?<![\w$.])${key}\s*(?::\s*([A-Za-z_$][\w$]*)\s*)?(?=[,}])`).exec(use.options);
  if (!m) return undefined;
  const name = m[1] ?? key;
  const imp = new RegExp(String.raw`\bimport\s+${escapeRegExp(name)}\s+from\s*["'](\.{1,2}/[\w./@ -]+?)(?:\?[\w=&-]*)?["']`).exec(use.file.text);
  if (!imp?.[1] || !GLSL_EXT.has(extname(imp[1]).toLowerCase())) return undefined;
  const rel = posix.normalize(posix.join(posix.dirname(use.file.path), imp[1]));
  if (rel.startsWith("..") || isAbsolute(rel)) return undefined;
  // as collect() reads the project: a link on the way (file or folder) is skipped, so nothing outside is read
  let at = root;
  for (const part of rel.split("/")) {
    at = join(at, part);
    try {
      if (lstatSync(at).isSymbolicLink()) return undefined;
    } catch {
      return undefined;
    }
  }
  if (!statSync(at).isFile()) return undefined;
  const text = readLimited(at);
  if (text === undefined) return undefined;
  const code = text.replace(/\r\n/g, "\n");
  return { code, file: rel, lines: code.split("\n").map((_l, i) => i + 1) };
}

/** `defines: { A: 1, B: true, C: 'x' }` with plain values; anything else is left out. */
export function literalDefines(options: string): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  const m = /(?<![\w$.])defines\s*:\s*\{([^{}]*)\}/.exec(options);
  if (!m) return out;
  for (const part of (m[1] ?? "").split(",")) {
    const kv = /^\s*["']?([A-Za-z_]\w*)["']?\s*:\s*(?:(-?\d+(?:\.\d+)?)|(true|false)|["']([^"']*)["'])\s*$/.exec(part);
    if (!kv) continue;
    out[kv[1]!] = kv[2] !== undefined ? Number(kv[2]) : kv[3] !== undefined ? kv[3] === "true" : (kv[4] ?? "");
  }
  return out;
}

interface Job {
  raw: boolean;
  glsl3: boolean;
  vertex?: string;
  fragment?: string;
  defines: Record<string, string | number | boolean>;
}

interface PageAnswer {
  errors: { stage: "vertex" | "fragment" | "link"; log: string; source?: string }[];
  thrown?: string;
  console: string[];
}

/** Runs in the page: compiles each job with the page's THREE and returns the compiler's own words. */
const COMPILE = `async (jobs) => {
  const THREE = await import('/three/three.module.js');
  const canvas = document.createElement('canvas'); canvas.width = 16; canvas.height = 16;
  const renderer = new THREE.WebGLRenderer({ canvas });
  const gl = renderer.getContext();
  const dbg = gl.getExtension('WEBGL_debug_renderer_info');
  const gpu = dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)) : '';
  const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 10); camera.position.z = 2;
  const geometry = new THREE.PlaneGeometry(1, 1);
  const out = [];
  const error = console.error, warn = console.warn;
  for (const job of jobs) {
    const answer = { errors: [], console: [] };
    console.error = (...a) => { answer.console.push(a.map(String).join(' ')); };
    console.warn = () => {};
    renderer.debug.checkShaderErrors = true;
    renderer.debug.onShaderError = (g, program, vs, fs) => {
      const add = (stage, shader) => {
        if (g.getShaderParameter(shader, g.COMPILE_STATUS)) return false;
        answer.errors.push({ stage, log: String(g.getShaderInfoLog(shader) || '').slice(0, 4000), source: String(g.getShaderSource(shader) || '') });
        return true;
      };
      const v = add('vertex', vs), f = add('fragment', fs);
      if (!v && !f) answer.errors.push({ stage: 'link', log: String(g.getProgramInfoLog(program) || '').slice(0, 4000) });
    };
    const scene = new THREE.Scene();
    let material;
    try {
      const Material = job.raw ? THREE.RawShaderMaterial : THREE.ShaderMaterial;
      material = new Material({ defines: job.defines, ...(job.vertex !== undefined ? { vertexShader: job.vertex } : {}), ...(job.fragment !== undefined ? { fragmentShader: job.fragment } : {}), ...(job.glsl3 ? { glslVersion: THREE.GLSL3 } : {}) });
      scene.add(new THREE.Mesh(geometry, material));
      renderer.render(scene, camera);
    } catch (e) {
      answer.thrown = String((e && e.message) || e).slice(0, 600);
    }
    if (material) material.dispose();
    out.push(answer);
  }
  console.error = error; console.warn = warn;
  renderer.dispose();
  return { gpu, answers: out };
}`;

/** "ERROR: 0:12: 'x' : undeclared identifier" lines of a compiler log. */
function logErrors(log: string): { line: number; message: string }[] {
  const out: { line: number; message: string }[] = [];
  for (const l of log.split("\n")) {
    const m = /^ERROR: \d+:(\d+): (.*)$/.exec(l.trim());
    if (m) out.push({ line: Number(m[1]), message: (m[2] ?? "").trim() });
  }
  return out;
}

/** The file line of a compiled line: the same text in the user's stage (the n-th one when it repeats). */
function mapLine(stage: Stage | undefined, compiled: string[], line: number): string | undefined {
  if (!stage) return undefined;
  const text = (compiled[line - 1] ?? "").trim();
  if (!text) return undefined;
  const mine = stage.code.split("\n").map((l) => l.trim());
  const hits = mine.map((l, i) => (l === text ? i : -1)).filter((i) => i >= 0);
  if (!hits.length) return undefined;
  // three puts its prefix in front and expands #include lines, so count the same text before this line from the end
  let after = 0;
  for (let i = line; i < compiled.length; i++) if ((compiled[i] ?? "").trim() === text) after++;
  const pick = hits[Math.max(0, hits.length - 1 - after)] ?? hits[0]!;
  return `${stage.file}:${stage.lines[pick] ?? stage.lines[0] ?? 1}`;
}

export async function compileShaders(opts: ShaderCompileOptions): Promise<ShaderCompileResult> {
  const given = resolve(opts.path);
  let isDir = false;
  try {
    isDir = statSync(given).isDirectory();
  } catch {
    throw new Error(`path not found: ${opts.path}`);
  }
  const root = isDir ? given : dirname(given);
  const fallback = findThree(root, opts.three);
  // each file is compiled with the nearest installed three (a monorepo has one per package), as the review reads it
  const byDir = new Map<string, ThreeInstall | undefined>();
  const byRoot = new Map<string, ThreeInstall>();
  if (fallback) byRoot.set(fallback.root, fallback);
  const installOf = (file: string): ThreeInstall | undefined => {
    if (opts.three) return fallback;
    const dir = dirname(file);
    if (!byDir.has(dir)) {
      const found = dir.startsWith("..") ? fallback : (findThree(join(root, dir)) ?? fallback);
      const one = found ? (byRoot.get(found.root) ?? found) : undefined;
      if (one) byRoot.set(one.root, one);
      byDir.set(dir, one);
    }
    return byDir.get(dir);
  };
  const all = collect(root).files;
  const scope = isDir ? all : all.filter((f) => f.path === relative(root, given).split("\\").join("/"));
  // file order on disk differs per system: the answer must not
  const uses = shaderMaterials(all, scope).sort((a, b) => (a.file.path < b.file.path ? -1 : a.file.path > b.file.path ? 1 : a.at - b.at));
  const limit = Math.max(1, Math.min(200, Math.round(opts.limit ?? 60)));
  const own = customChunks(all.map((f) => f.text).join("\n"));
  if (!fallback && !uses.some((u) => installOf(u.file.path))) throw new Error(`three is not installed above ${root} (node_modules/three): the shaders are compiled with the installed three's chunks. Run npm install, or pass three.`);

  const units: ShaderUnit[] = [];
  type Unit = { unit: ShaderUnit; job: Job; vertex?: Stage; fragment?: Stage };
  const groups = new Map<ThreeInstall, Unit[]>();
  for (const use of uses.slice(0, limit)) {
    const three = installOf(use.file.path);
    const unit: ShaderUnit = { at: `${use.file.path}:${lineOf(use.file.text, use.at)}`, kind: use.raw ? "RawShaderMaterial" : "ShaderMaterial", status: "ok", problems: [] };
    units.push(unit);
    const stages: { vertex?: Stage; fragment?: Stage } = {};
    let why: string | undefined;
    for (const [key, slot] of [["vertexShader", "vertex"], ["fragmentShader", "fragment"]] as const) {
      const g = use[slot];
      if (g) {
        if (g.dynamic) why = `${key} has \${...} pieces: its text is only known when the app runs`;
        else stages[slot] = stageOf(g);
        continue;
      }
      const given = new RegExp(String.raw`(?<![\w$.])${key}\s*(?=[:,}])`).test(use.options);
      if (!given) continue; // three's default for this stage
      const imported = importedShader(root, use, key);
      if (imported) stages[slot] = imported;
      else why = `${key} is not a string in the source (a literal, a constant, a script tag or an imported .glsl/.vert/.frag file)`;
    }
    if (!why && !stages.vertex && !stages.fragment) why = "no vertexShader or fragmentShader in the options";
    if (!why && use.raw && (!stages.vertex || !stages.fragment)) why = "a RawShaderMaterial needs both shaders";
    if (!why && !three) why = "three is not installed above this file (node_modules/three)";
    if (why || !three) {
      unit.status = "skipped";
      unit.why = why ?? "not compiled";
      continue;
    }
    const jobs = groups.get(three) ?? [];
    groups.set(three, jobs);
    jobs.push({ unit, job: { raw: use.raw, glsl3: use.glsl3, defines: literalDefines(use.options), ...(stages.vertex ? { vertex: stages.vertex.code } : {}), ...(stages.fragment ? { fragment: stages.fragment.code } : {}) }, ...stages });
  }

  let gpu: string | undefined;
  if (groups.size) {
    const timeout = Math.max(5000, opts.timeoutMs ?? 60_000);
    // the limits of every page run: the call's cancellation and a deadline close the browser, a crash ends the run
    const guarded = await launchGuarded({ what: "The shader compile page", callTimeoutMs: timeout + 2000 });
    const browser = guarded.browser;
    await guarded.run(async () => {
     for (const [three, jobs] of groups) {
      throwIfCancelled();
      const page = await browser.newPage({ viewport: { width: 64, height: 64 } });
      guarded.watch(page);
      page.setDefaultTimeout(timeout);
      const build = join(three.root, "build");
      // a page of its own: only the installed three's build files are served, nothing of the project runs
      await page.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === "/") return route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>threesmith shaders</title>" });
        const m = /^\/three\/([\w.-]+\.js)$/.exec(url.pathname);
        if (!m) return route.fulfill({ status: 404, body: "not served" });
        try {
          return await route.fulfill({ status: 200, contentType: "text/javascript; charset=utf-8", body: readFileSync(join(build, m[1]!)) });
        } catch {
          return route.fulfill({ status: 404, body: "not in this three build" });
        }
      });
      await page.goto("http://threesmith.invalid/", { waitUntil: "load", timeout });
      const run = page.evaluate(`(${COMPILE})(${JSON.stringify(jobs.map((j) => j.job))})`) as Promise<{ gpu: string; answers: PageAnswer[] }>;
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<never>((_ok, fail) => {
        timer = setTimeout(() => fail(new Error(`the shaders did not compile within ${Math.round(timeout / 1000)} s`)), timeout);
      });
      let answer: { gpu: string; answers: PageAnswer[] };
      try {
        answer = await Promise.race([run, late]);
      } finally {
        clearTimeout(timer);
      }
      if (answer.gpu) gpu = answer.gpu;
      answer.answers.forEach((a, i) => {
        const j = jobs[i]!;
        const problems = j.unit.problems;
        for (const e of a.errors) {
          if (e.stage === "link") {
            problems.push({ stage: "link", message: e.log.trim().split("\n")[0] || "the program did not link" });
            continue;
          }
          const compiled = (e.source ?? "").split("\n");
          const stage = e.stage === "vertex" ? j.vertex : j.fragment;
          const errs = logErrors(e.log);
          if (!errs.length) problems.push({ stage: e.stage, message: e.log.trim().split("\n")[0] || "did not compile" });
          for (const err of errs.slice(0, 8)) {
            const code = (compiled[err.line - 1] ?? "").trim();
            const at = mapLine(stage, compiled, err.line) ?? (code ? locateCode(root, code) : undefined);
            problems.push({ stage: e.stage, message: err.message, ...(code ? { code: code.slice(0, 200) } : {}), ...(at ? { at } : {}) });
          }
          if (errs.length > 8) problems.push({ stage: e.stage, message: `+${errs.length - 8} more error(s) in this shader` });
        }
        if (a.thrown && !problems.length) {
          const inc = /Can not resolve #include <([\w-]+)>/.exec(a.thrown);
          if (inc && own.has(inc[1]!)) {
            j.unit.status = "skipped";
            j.unit.why = `#include <${inc[1]}> is a chunk the project registers at run time (ShaderChunk.${inc[1]} = ...)`;
            return;
          }
          const stage = [j.vertex, j.fragment].find((s) => inc && s?.code.includes(`<${inc[1]}>`));
          const idx = stage && inc ? stage.code.split("\n").findIndex((l) => l.includes(`<${inc[1]}>`)) : -1;
          problems.push({ stage: "setup", message: a.thrown, ...(stage && idx >= 0 ? { at: `${stage.file}:${stage.lines[idx]}`, code: stage.code.split("\n")[idx]!.trim() } : {}) });
        }
        if (!problems.length && a.console.some((c) => /Shader Error|THREE\.WebGLProgram/.test(c))) problems.push({ stage: "link", message: a.console.find((c) => /Shader Error|THREE\.WebGLProgram/.test(c))!.split("\n")[0]!.slice(0, 300) });
        if (problems.length) j.unit.status = "error";
      });
      await page.close().catch(() => undefined);
     }
    });
  }
  const failed = units.filter((u) => u.status === "error").length;
  const skipped = units.filter((u) => u.status === "skipped").length;
  const used = [...groups.entries()].sort((a, b) => b[1].length - a[1].length);
  const main = used[0]?.[0] ?? fallback ?? [...byRoot.values()][0];
  const installs = used.map(([i, list]) => ({ dir: relative(root, dirname(dirname(i.root))).split("\\").join("/") || ".", version: i.version, units: list.length })).sort((a, b) => (a.dir < b.dir ? -1 : 1));
  return { ok: failed === 0, root, three: main?.version ?? "?", ...(installs.length > 1 ? { installs } : {}), units, compiled: units.length - skipped, failed, skipped, truncated: Math.max(0, uses.length - limit), ...(gpu ? { gpu } : {}) };
}

export function formatShaders(r: ShaderCompileResult, opts: { limit?: number } = {}): string {
  const cap = opts.limit ?? 30;
  const out = [`Threesmith shaders: ${r.ok ? "PASS" : "FAIL"} – ${r.units.length} ShaderMaterial(s) in the source, ${r.compiled} compiled with three ${r.three} (WebGL 2), ${r.failed} failed, ${r.skipped} skipped`];
  if (r.installs?.length) out.push(`three per package: ${r.installs.slice(0, 8).map((i) => `${i.dir} ${i.version} (${i.units})`).join(", ")}${r.installs.length > 8 ? `, +${r.installs.length - 8} more` : ""}; each material is compiled with its own package's three`);
  if (!r.units.length) out.push("No `new ShaderMaterial({...})` or `new RawShaderMaterial({...})` with an inline options object was found.");
  let shown = 0;
  const order = [...r.units].sort((a, b) => Number(b.status === "error") - Number(a.status === "error"));
  for (const u of order) {
    if (u.status === "ok") continue;
    if (shown++ >= cap) continue;
    if (u.status === "skipped") {
      out.push(`· ${u.at} ${u.kind} skipped: ${u.why}`);
      continue;
    }
    out.push(`✖ ${u.at} ${u.kind}`);
    for (const p of u.problems) out.push(`    ${p.at ?? "(three's own code)"} ${p.stage}: ${p.message}${p.code ? `\n      ${p.code}` : ""}`);
  }
  if (shown > cap) out.push(`+${shown - cap} more`);
  const okCount = r.units.filter((u) => u.status === "ok").length;
  if (okCount) out.push(`✓ ${okCount} compile and link: ${r.units.filter((u) => u.status === "ok").slice(0, 8).map((u) => u.at).join(", ")}${okCount > 8 ? `, +${okCount - 8} more` : ""}`);
  if (r.truncated) out.push(`${r.truncated} more material(s) were not compiled (limit).`);
  if (r.units.length) out.push("Compiled with three's prefix and chunks and the defines written as literals; uniforms need no values to compile. Shaders patched in onBeforeCompile and node materials are not covered: run three_check for those.");
  return out.join("\n");
}

/** The result in the shape of three_check's structured output: one finding per compiler error, with file and line. */
export function shaderData(r: ShaderCompileResult, cap: number) {
  const findings: { file?: string; line?: number; severity: "error" | "info"; rule: string; message: string }[] = [];
  for (const u of r.units) {
    const [unitFile, unitLine] = splitAt(u.at);
    for (const p of u.problems) {
      const [file, line] = splitAt(p.at ?? u.at);
      findings.push({ file, line, severity: "error", rule: `shader-${p.stage}`, message: `${p.message}${p.code ? ` | ${p.code}` : ""}` });
    }
    if (u.status === "skipped") findings.push({ file: unitFile, line: unitLine, severity: "info", rule: "shader-skipped", message: u.why ?? "not compiled" });
  }
  const errors = findings.filter((f) => f.severity === "error").length;
  return {
    ok: r.ok,
    errors,
    warnings: 0,
    findings: findings.slice(0, cap),
    truncated: Math.max(0, findings.length - cap),
    url: "about:blank",
    frames: 0,
    threeRevision: /^0\.(\d+)/.exec(r.three)?.[1] ?? null,
    contexts: ["webgl2"],
    backend: "webgl2" as const,
    adapter: r.gpu ?? null,
  };
}

function splitAt(at: string): [string, number] {
  const i = at.lastIndexOf(":");
  return i < 0 ? [at, 1] : [at.slice(0, i), Number(at.slice(i + 1)) || 1];
}
