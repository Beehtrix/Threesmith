import { formatAsset, formatAssetList, formatOverview } from "./library/format.js";
import { getAsset, libraryOverview, loadAssetLibrary, searchAssets } from "./library/library.js";
import { capture, formatCapture } from "./check/capture.js";
import { formatModelCode, modelCode } from "./model/code.js";
import { publicDirOf } from "./scan/assets.js";
import { formatOutline, live, outline } from "./tsl/tsl.js";
import { formatLook, look } from "./check/look.js";
import { AUTO_CHECKS, formatLayout, layout, parseLayoutSpec, type LayoutRule } from "./check/layout.js";
import { formatImpact, impact } from "./impact/impact.js";
import { applyDream, apiHintFor, dream, formatApply, formatDream, markDreamed } from "./dream/dream.js";
import { recordApiMiss, recordUnexplained } from "./dream/signals.js";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Command } from "commander";
import { toAscii, useAscii } from "./ascii.js";
import { formatSearch, levenshtein, lookup, search } from "./api/lookup.js";
import { check, formatCheck, parseSteps } from "./check/check.js";
import { ci } from "./ci.js";
import { indexFor } from "./core.js";
import { formatMarkdown, formatText } from "./review/format.js";
import { formatFix, fix } from "./review/fix.js";
import { review } from "./review/review.js";
import type { Severity } from "./review/types.js";
import { doctor, formatDoctor } from "./doctor/doctor.js";
import { explain, formatExplanations } from "./explain/explain.js";
import { formatScene } from "./check/inspect.js";
import { HOOK_EVENTS, runHook, type HookEvent, type HookInput } from "./hooks/hooks.js";
import { VERSION } from "./version.js";
import { formatTriage, triage } from "./doctor/triage.js";
import { formatProjectMap, projectRootOf, scanProject } from "./scan/scan.js";
import { checkAssets, formatAssets } from "./scan/assets.js";
import { decoderWrites, decodersBroken, formatDecoders, planDecoders } from "./decoders/decoders.js";
import { formatOptimize, formatValidation, optimizeGltf, validateGltf } from "./gltf/gltf.js";
import { collect } from "./review/source.js";
import { RULES } from "./review/rules.js";
import { assertInsideReal, formatJournal, formatUndo, readJournal, undoJournal, writeFiles } from "./project/journal.js";
import { applyFeedback, formatLearned } from "./learn/feedback.js";
import { envFlag } from "./mcp/toolsets.js";
import { formatMigrateWrite, migrateWrite } from "./migrate/write.js";
import { formatMigrate } from "./migrate/format.js";
import { checkTypes, formatTypes } from "./types/types.js";
import { toSarif } from "./review/sarif.js";
import { LESSON_TOPICS } from "./lessons/types.js";
import { findLesson, lessonsForError, lessonsForRule, searchLessons, suggestLessonIds } from "./lessons/search.js";
import { formatLesson, formatLessonList } from "./lessons/format.js";
import { readLocal, recordLessonFeedback } from "./lessons/local.js";
import type { PageOptions } from "./check/page.js";
import { parsePlaySteps, type PlayStep } from "./check/steps.js";
import { clockSettings } from "./check/clock.js";
import { formatPlay, play, type PlayOptions } from "./check/play.js";
import { formatJunit, formatScenarios, loadScenarios, runScenarios, saveScenario } from "./check/scenario.js";
import { formatPerf, PERF_BUDGET_KEYS, PERF_SECONDS, perf } from "./check/perf.js";
import { DEVICE_BUDGET_KEYS, device, formatDevice, PROFILES } from "./check/device.js";
import { formatLeaks, LEAK_BUDGET_KEYS, LEAK_CYCLES, leaks } from "./check/leaks.js";
import { compare, formatCompare } from "./compare/compare.js";
import { bisect, formatBisect } from "./compare/bisect.js";
import { buildCheck, formatBuild } from "./check/build.js";
import {
  EXAMPLE_SPEC,
  SPEC_CHEAT,
  SPEC_HELP,
  archetypeLibrary,
  briefFor,
  buildModel,
  checkModelSetup,
  formatIdentify,
  formatKinds,
  formatLint,
  formatModelInfo,
  formatModelNeeds,
  formatModelReport,
  formatRecipes,
  formatSetupProblems,
  identify,
  inspectModel,
  isGlbOut,
  lintModelFile,
  modelJson,
  modelNeeds,
  recipeSpec,
  viewModel,
} from "./model/index.js";
import { formatCompact } from "./review/compact.js";
import { join, relative, resolve } from "node:path";
import { statSync } from "node:fs";
import { basename } from "node:path";
import { formatRender, renderModel, RENDER_LIMITS } from "./model/render.js";
import { safeName } from "./check/util.js";
import { compileShaders, formatShaders } from "./check/shaders.js";
import { LOAD_BUDGET_KEYS, splitBudget } from "./check/load.js";
import { formatTrace, trace } from "./check/trace.js";
import type { PerfBudget } from "./check/perf.js";

const ascii = useAscii();

/** --seed and --fixed-dt as clock options, checked like the MCP tools check them (clockSettings throws on bad values). */
function clockFrom(o: { seed?: string; fixedDt?: string }): { seed?: number; fixedDt?: number } {
  const c = { ...(o.seed !== undefined ? { seed: Number(o.seed) } : {}), ...(o.fixedDt !== undefined ? { fixedDt: Number(o.fixedDt) } : {}) };
  clockSettings(c);
  return c;
}

function out(s: string): void {
  const text = ascii ? toAscii(s) : s;
  process.stdout.write(text.endsWith("\n") ? text : text + "\n");
}

function existingPath(path: string): void {
  if (!existsSync(path)) throw new Error(`path not found: ${path}`);
}

function positiveInt(name: string, value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`${name} must be a whole number of 1 or more (got "${value}")`);
  }
  return n;
}

/** `--budget key=value,key=value` for a command whose budget has these keys; a typo is an error, not a budget that is not set. */
function budgetFrom<K extends string>(list: string | undefined, keys: readonly K[]): Partial<Record<K, number>> | undefined {
  if (!list?.trim()) return undefined;
  const budget: Partial<Record<K, number>> = {};
  for (const entry of list.split(",")) {
    if (!entry.trim()) continue;
    const eq = entry.indexOf("=");
    const key = (eq < 0 ? entry : entry.slice(0, eq)).trim();
    const value = eq < 0 ? "" : entry.slice(eq + 1).trim();
    const match = keys.find((k) => k === key);
    if (match === undefined) {
      const close = keys.find((k) => levenshtein(key.toLowerCase(), k.toLowerCase(), 2) <= 2);
      throw new Error(`--budget: unknown key "${key}" (${keys.join(", ")})${close ? `; did you mean ${close}?` : ""}`);
    }
    const n = value === "" ? NaN : Number(value);
    if (!Number.isFinite(n) || n < 0) throw new Error(`--budget: "${key}" must be a number of 0 or more (got "${value}")`);
    budget[match] = n;
  }
  return budget;
}

/** A finite number from `min` to `max` (no upper limit when `max` is left out). Blank text is refused: Number("") is 0. */
function numberBetween(name: string, value: string, min: number, max = Infinity): number {
  const n = value.trim() === "" ? NaN : Number(value);
  if (!Number.isFinite(n) || n < min || n > max) {
    const range = max === Infinity ? `of ${min} or more` : `from ${min} to ${max}`;
    throw new Error(`${name} must be a number ${range} (got "${value}")`);
  }
  return n;
}

/** A whole number from `min` to `max`. */
function wholeNumberBetween(name: string, value: string, min: number, max: number): number {
  const n = value.trim() === "" ? NaN : Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be a whole number from ${min} to ${max} (got "${value}")`);
  return n;
}

function suggestRule(name: string): string | undefined {
  const lower = name.toLowerCase();
  let best: { id: string; d: number } | undefined;
  for (const r of RULES) {
    const rLower = r.id.toLowerCase();
    const d = levenshtein(lower, rLower, 4);
    if (d <= 3 || rLower.includes(lower)) {
      const score = d <= 3 ? d : 4;
      if (!best || score < best.d || (score === best.d && r.id.length < best.id.length)) {
        best = { id: r.id, d: score };
      }
    }
  }
  return best?.id;
}

function parseRuleList(raw: string, flag: string): string[] {
  const ids = raw.split(",").map((s) => s.trim()).filter(Boolean);
  const known = new Set(RULES.map((r) => r.id));
  for (const id of ids) {
    if (!known.has(id)) {
      const hint = suggestRule(id);
      throw new Error(`unknown rule "${id}" in ${flag}${hint ? ` (did you mean ${hint}?)` : ""}`);
    }
  }
  return ids;
}

export function buildProgram(): Command {
  const program = new Command("threesmith")
    .description("Makes coding agents better at three.js: version-pinned API lookup, scored review, headless check.")
    .version(VERSION);

  program
    .command("api")
    .description("Look up a three.js class, constant or member in the installed version")
    .argument("<query>", "Mesh | WebGLRenderer.setSize | OrbitControls")
    .option("-p, --path <dir>", "project directory", ".")
    .option("--three <dir>", "path to a three package")
    .option("--inherited", "also list inherited members")
    .option("--full", "full class description")
    .option("--json", "JSON output")
    .action((query: string, o: { path: string; three?: string; inherited?: boolean; full?: boolean; json?: boolean }) => {
      const r = lookup(indexFor(o.path, o.three), query, { ...(o.inherited ? { inherited: true } : {}), ...(o.full ? { full: true } : {}) });
      const hint = r.found ? undefined : apiHintFor(projectRootOf(o.path), query);
      if (!r.found) recordApiMiss(query, r.suggestions ?? []);
      out(o.json ? JSON.stringify(r) : hint ? `${r.text}\n${hint}` : r.text);
      if (!r.found) process.exitCode = 1;
    });

  program
    .command("search")
    .description("Search the installed three.js API by name")
    .argument("<query>")
    .option("-p, --path <dir>", "project directory", ".")
    .option("--three <dir>", "path to a three package")
    .option("--members", "also search method and property names")
    .option("--limit <n>", "max results", "15")
    .option("--json", "JSON output")
    .action((query: string, o: { path: string; three?: string; members?: boolean; limit: string; json?: boolean }) => {
      const limit = positiveInt("--limit", o.limit);
      const index = indexFor(o.path, o.three);
      const hits = search(index, query, { ...(o.members ? { members: true } : {}), limit });
      out(o.json ? JSON.stringify(hits) : formatSearch(index, hits));
      if (!hits.length) process.exitCode = 1;
    });

  program
    .command("review")
    .description("Scored review of the three.js code in a directory or file")
    .argument("[path]", "directory or file", ".")
    .option("--three <dir>", "path to a three package to pin against")
    .option("--json", "JSON output")
    .option("--markdown", "markdown output")
    .option("--sarif <file>", "also write the findings as SARIF 2.1.0 (GitHub code scanning)")
    .option("--compact", "one line per finding (file:line severity [rule] message Fix: ...), the format agents read best")
    .option("--limit <n>", "max findings shown", "50")
    .option("--min-score <n>", "exit 1 when the score is lower")
    .option("--fail-on <severity>", "exit 1 on findings of this severity or worse: error | warn | info | none", "none")
    .option("--disable <rules>", "comma separated rule ids to skip")
    .action(
      (path: string, o: { three?: string; json?: boolean; markdown?: boolean; sarif?: string; compact?: boolean; limit: string; minScore?: string; failOn: string; disable?: string }) => {
        existingPath(path);
        const limit = positiveInt("--limit", o.limit);
        const disable = o.disable ? parseRuleList(o.disable, "--disable") : undefined;
        const { review: r, learned } = applyFeedback(review({ path, ...(o.three ? { three: o.three } : {}), ...(disable ? { disable } : {}) }));
        const note = formatLearned(learned);
        if (note && !o.json) process.stderr.write(note + "\n");
        if (o.sarif) {
          mkdirSync(dirname(o.sarif), { recursive: true });
          writeFileSync(o.sarif, JSON.stringify(toSarif(r), null, 1) + "\n");
        }
        out(o.json ? JSON.stringify(r, null, 2) : o.markdown ? formatMarkdown(r, { limit }) : o.compact ? formatCompact(r, { limit }) : formatText(r, { limit }));
        const rank: Record<string, number> = { error: 0, warn: 1, info: 2 };
        if (o.failOn !== "none" && r.findings.some((f) => (rank[f.severity] ?? 9) <= (rank[o.failOn] ?? -1))) process.exitCode = 1;
        if (o.minScore !== undefined && r.score !== null && r.score < Number(o.minScore)) process.exitCode = 1;
      },
    );

  program
    .command("fix")
    .description("Apply the mechanical fixes of the review (renames with the same meaning); dry run unless --write")
    .argument("[path]", "directory or file", ".")
    .option("--three <dir>", "path to a three package")
    .option("--write", "change the files")
    .option("--only <rules>", "comma separated rule ids")
    .option("--rewrites", "also apply the rewrites that change more than a name (listed by the dry run)")
    .option("--json", "JSON output")
    .action((path: string, o: { three?: string; write?: boolean; only?: string; rewrites?: boolean; json?: boolean }) => {
      existingPath(path);
      const only = o.only ? parseRuleList(o.only, "--only") : undefined;
      const r = fix({ path, ...(o.three ? { three: o.three } : {}), ...(only ? { only } : {}), ...(o.rewrites ? { rewrites: true } : {}) });
      let id = 0;
      if (o.write && r.total) {
        const folder = statSync(path).isDirectory() ? path : join(path, "..");
        const root = projectRootOf(folder);
        id = writeFiles(root, "fix", `${r.total} mechanical fix(es)`, r.files.map((f) => ({ file: relative(root, join(folder, f.file)), data: f.fixed })));
        r.written = true;
      }
      out(o.json ? JSON.stringify({ ...r, files: r.files.map(({ fixed: _f, ...rest }) => rest) }, null, 2) : formatFix(r) + (id ? `\nUndo with \`threesmith undo\` (journal #${id}).` : ""));
    });

  program
    .command("migrate")
    .description("Plan a move from one three release to another: the changes per release that apply to this code, a TO DO list with file:line, what will look different")
    .argument("[path]", "project directory or file", ".")
    .option("--from <release>", "the release the code was written for (r150), or auto: CDN URLs, package.json, @types/three, the lockfile, git history", "auto")
    .option("--to <release>", "the release to move to, or installed", "installed")
    .option("--three <dir>", "path to a three package")
    .option("--files <paths...>", "only these files (relative to the project)")
    .option("--webgpu", "also the WebGPU readiness: what stops WebGPURenderer, the steps, a TSL draft per ShaderMaterial and onBeforeCompile")
    .option("--write", "make the exact rewrites (three_fix renames and the migration's own), as one undoable step")
    .option("--full", "every place, the changes not found and the sources")
    .option("--json", "JSON output")
    .action((path: string, o: { from: string; to: string; three?: string; files?: string[]; webgpu?: boolean; write?: boolean; full?: boolean; json?: boolean }) => {
      existingPath(path);
      const w = migrateWrite({ path, from: o.from, to: o.to, ...(o.three ? { three: o.three } : {}), ...(o.files ? { files: o.files } : {}), ...(o.webgpu ? { webgpu: true } : {}) });
      const id = o.write && w.total ? writeFiles(w.plan.root, "migrate", `migrate r${w.plan.from} -> r${w.plan.to}: ${w.total} rewrite(s)`, w.files.map((f) => ({ file: f.rootFile, data: f.data }))) : 0;
      if (o.json) out(JSON.stringify({ ...w, files: w.files.map(({ data: _d, ...rest }) => rest), written: !!id, ...(id ? { journal: id } : {}) }, null, 2));
      else out(o.write ? formatMigrateWrite(w, !!id, id || undefined) : `${formatMigrate(w.plan, { detail: o.full ? "full" : "brief" })}\n\n${formatMigrateWrite(w, false)}`);
    });

  program
    .command("check")
    .description("Open a page in headless Chromium (software WebGL 2) and report problems; optional screenshot baseline")
    .argument("<target>", "folder with the page, or an http(s) URL")
    .option("--entry <file>", "HTML file inside the folder", "index.html")
    .option("--root <dir>", "folder to serve, when the page needs files above its own folder (../node_modules)")
    .option("--wait <ms>", "let the scene run this long", "2000")
    .option("--width <px>", "viewport width", "800")
    .option("--height <px>", "viewport height", "600")
    .option("--baseline <name>", "compare with (or create) .threesmith/baselines/<name>.png")
    .option("--update-baseline", "overwrite the baseline with this run")
    .option("--tolerance <ratio>", "share of changed pixels that fails the baseline", "0.005")
    .option("--webgpu", "also enable WebGPU flags (best effort)")
    .option("--inspect", "also read the live scene graph and say why objects are not visible (done anyway when the frame is blank)")
    .option("--steps <json|file>", 'steps before the screenshot, e.g. \'[{"type":"click","selector":"#start"},{"type":"drag","from":[100,100],"to":[300,120]}]\' (types: wait, click, press, drag, wheel, wait-for)')
    .option("--ignore <text...>", "console messages containing this text are ignored")
    .option("--seed <n>", "deterministic clock: seed Math.random and pause time, so waits become fixed frames and every run draws the same pixels")
    .option("--fixed-dt <ms>", "deterministic clock: ms per frame (default 16.67)")
    .option("--a11y", "also check canvas accessibility: a text alternative, motion with prefers-reduced-motion, keyboard reach (never fails the check)")
    .option("--shaders", "no page run: compile every ShaderMaterial / RawShaderMaterial string in the source (target: project folder or a file) with the installed three and map errors to file:line")
    .option("--json", "JSON output")
    .action(async (target: string, o: { entry: string; root?: string; wait: string; width: string; height: string; baseline?: string; updateBaseline?: boolean; tolerance: string; webgpu?: boolean; inspect?: boolean; steps?: string; ignore?: string[]; seed?: string; fixedDt?: string; shaders?: boolean; a11y?: boolean; json?: boolean }) => {
      if (o.shaders) {
        existingPath(target);
        const sr = await compileShaders({ path: target });
        out(o.json ? JSON.stringify(sr, null, 2) : formatShaders(sr));
        if (!sr.ok) process.exitCode = 1;
        return;
      }
      const wait = numberBetween("--wait", o.wait, 0);
      const width = positiveInt("--width", o.width);
      const height = positiveInt("--height", o.height);
      const tolerance = numberBetween("--tolerance", o.tolerance, 0, 1);
      const r = await check({
        ...(o.inspect ? { inspect: true } : {}),
        ...(o.steps ? { steps: parseSteps(o.steps.trim().startsWith("[") ? o.steps : readFileSync(o.steps, "utf8")) } : {}),
        target,
        entry: o.entry,
        ...(o.root ? { root: o.root } : {}),
        wait,
        width,
        height,
        tolerance,
        ...(o.baseline ? { baseline: o.baseline } : {}),
        ...(o.updateBaseline ? { updateBaseline: true } : {}),
        ...(o.webgpu ? { webgpu: true } : {}),
        ...(o.ignore ? { ignore: o.ignore } : {}),
        ...(o.a11y ? { a11y: true } : {}),
        ...clockFrom(o),
      });
      out(o.json ? JSON.stringify(r, null, 2) : formatCheck(r));
      if (!r.ok) process.exitCode = 1;
    });

  program
    .command("capture")
    .description("Frames of the page 1/fps apart on the deterministic clock, a contact sheet, still scenes and pops, and an .mp4 with ffmpeg")
    .argument("<target>", "folder with the page, or an http(s) URL")
    .option("--entry <file>", "HTML file inside the folder", "index.html")
    .option("--fps <n>", "frames per second", "30")
    .option("--seconds <s>", "length", "2")
    .option("--wait <ms>", "let the scene run this long first", "500")
    .option("--steps <json>", "steps first, as JSON (see play)")
    .option("--name <name>", "capture folder under .threesmith/capture", "capture")
    .option("--video", "encode an .mp4 with ffmpeg")
    .action(async (target: string, o: { entry: string; fps: string; seconds: string; wait: string; steps?: string; name: string; video?: boolean }) => {
      const seconds = Number(o.seconds);
      if (!(seconds > 0)) throw new Error(`--seconds must be a number above 0 (got "${o.seconds}")`);
      const r = await capture({ target, entry: o.entry, fps: positiveInt("--fps", o.fps), seconds, wait: Number(o.wait) || 0, name: o.name, ...(o.video ? { video: true } : {}), ...(o.steps ? { steps: parsePlaySteps(JSON.parse(o.steps)) } : {}) });
      out(formatCapture(r));
      if (!r.ok) process.exitCode = 1;
    });

  program
    .command("look")
    .description("The frame as text: brightness, background, and per object how much of the frame it shows, where, cut by the edge, hidden by what; claims judged on the same numbers")
    .argument("<target>", "folder with the page, or an http(s) URL")
    .option("--entry <file>", "HTML file inside the folder", "index.html")
    .option("--root <dir>", "folder to serve, when the page needs files above its own folder")
    .option("--wait <ms>", "let the scene run this long", "1500")
    .option("--steps <json>", "steps before measuring, as JSON (see play)")
    .option("--expect <claim...>", 'claims: "car visible >= 5%" "car centered" "car not cut" "frame not dark"')
    .option("--size <px>", "width of the measuring frame (64..320)", "160")
    .option("--seed <n>", "deterministic clock: seed for Math.random")
    .option("--annotate <file>", "also write the frame with numbered boxes and names to this .png")
    .option("--overdraw [n]", 'also count the surfaces on each pixel (additive pass): average and max layers, the share of the frame above n layers (default 4), the objects that fill the most; claims "overdraw avg <= 2.5"')
    .option("--json", "JSON output")
    .action(async (target: string, o: { entry: string; root?: string; wait: string; steps?: string; expect?: string[]; size: string; seed?: string; annotate?: string; overdraw?: string | boolean; json?: boolean }) => {
      const r = await look({
        target,
        entry: o.entry,
        ...(o.root ? { root: o.root } : {}),
        wait: positiveInt("--wait", o.wait),
        size: positiveInt("--size", o.size),
        ...(o.steps ? { steps: parsePlaySteps(JSON.parse(o.steps)) } : {}),
        ...(o.expect?.length ? { expect: o.expect } : {}),
        ...(o.seed !== undefined ? { seed: positiveInt("--seed", o.seed) } : {}),
        ...(o.annotate ? { annotate: true } : {}),
        ...(o.overdraw === undefined || o.overdraw === false ? {} : { overdraw: o.overdraw === true ? true : wholeNumberBetween("--overdraw", o.overdraw, 1, 254) }),
      });
      if (o.annotate && r.image) writeFileSync(o.annotate, r.image);
      out(o.json ? JSON.stringify({ ok: r.ok, report: r.report, verdicts: r.verdicts, claims: r.claims, ...(r.overdraw ? { overdraw: r.overdraw } : {}) }, null, 2) : formatLook(r));
      if (!r.ok) process.exitCode = 1;
    });

  program
    .command("layout")
    .description("Is the world built right: objects that float, are sunk, cut through each other, z-fight or are far off their real size, with the move that fixes each; layout claims for CI")
    .argument("<target>", "folder with the page, or an http(s) URL")
    .option("--entry <file>", "HTML file inside the folder (default index.html)")
    .option("--root <dir>", "folder to serve, when the page needs files above its own folder")
    .option("--width <px>", "viewport width")
    .option("--height <px>", "viewport height")
    .option("--wait <ms>", "let the scene run this long (default 1500)")
    .option("--steps <json|file>", "steps before reading the scene, as JSON (see play)")
    .option("--expect <claim...>", '"Crate on Table" "Lamp left of Bench" "Robot faces camera" "Car upright" "Car real size" "Tree height 4..12" "count Tree* >= 3" "car visible >= 5%"')
    .option("--spec <file>", "JSON spec: {expect, allow, checks, tolerance, wait, steps, seed, entry, root}; options given here win")
    .option("--allow <glob...>", "objects the automatic checks leave alone (Drone, Cloud*)")
    .option("--checks <list>", "automatic checks to run, comma separated: floating, sunk, intersecting, z-fighting, scale, black (default all)")
    .option("--no-auto", "only judge the claims")
    .option("--tolerance <n>", "distance that still counts as touching, in scene units (default 0.1% of the scene's size)")
    .option("--max-objects <n>", "objects to check at most, the largest first (1..200, default 60)")
    .option("--seed <n>", "deterministic clock: seed for Math.random")
    .option("--strict", "exit 1 on any finding, not only on a failed claim")
    .option("--json", "JSON output")
    .action(async (target: string, o: { entry?: string; root?: string; width?: string; height?: string; wait?: string; steps?: string; expect?: string[]; spec?: string; allow?: string[]; checks?: string; auto: boolean; tolerance?: string; maxObjects?: string; seed?: string; strict?: boolean; json?: boolean }) => {
      const spec = o.spec ? parseLayoutSpec(readFileSync(o.spec, "utf8"), o.spec) : {};
      // a root in the spec is relative to the spec file
      if (o.spec && spec.root) spec.root = resolve(dirname(o.spec), spec.root);
      const checks = o.checks?.split(",").map((c) => c.trim()).filter(Boolean);
      for (const c of checks ?? []) if (!(AUTO_CHECKS as readonly string[]).includes(c)) throw new Error(`--checks: unknown check "${c}" (${AUTO_CHECKS.join(", ")})`);
      const width = o.width ?? (spec.width !== undefined ? String(spec.width) : undefined);
      const height = o.height ?? (spec.height !== undefined ? String(spec.height) : undefined);
      const r = await layout({
        target,
        ...((o.entry ?? spec.entry) ? { entry: o.entry ?? spec.entry } : {}),
        ...((o.root ?? spec.root) ? { root: o.root ?? spec.root } : {}),
        ...(width !== undefined ? { width: positiveInt("--width", width) } : {}),
        ...(height !== undefined ? { height: positiveInt("--height", height) } : {}),
        ...(o.wait !== undefined ? { wait: numberBetween("--wait", o.wait, 0, 30000) } : spec.wait !== undefined ? { wait: spec.wait } : {}),
        ...(o.steps ? { steps: parsePlaySteps(JSON.parse(o.steps.trim().startsWith("[") || o.steps.trim().startsWith("{") ? o.steps : readFileSync(o.steps, "utf8"))) } : spec.steps ? { steps: spec.steps } : {}),
        expect: [...(spec.expect ?? []), ...(o.expect ?? [])],
        allow: [...(spec.allow ?? []), ...(o.allow ?? [])],
        ...((checks ?? spec.checks) ? { checks: (checks ?? spec.checks) as LayoutRule[] } : {}),
        ...(o.auto === false ? { auto: false } : {}),
        ...(o.tolerance !== undefined ? { tolerance: numberBetween("--tolerance", o.tolerance, 0, 1e6) } : spec.tolerance !== undefined ? { tolerance: spec.tolerance } : {}),
        maxObjects: o.maxObjects !== undefined ? wholeNumberBetween("--max-objects", o.maxObjects, 1, 200) : (spec.maxObjects ?? 60),
        ...(o.seed !== undefined ? { seed: wholeNumberBetween("--seed", o.seed, 0, 2 ** 31) } : spec.seed !== undefined ? { seed: spec.seed } : {}),
      });
      out(o.json ? JSON.stringify({ ok: r.ok, clean: r.clean, url: r.url, findings: r.findings, claims: r.claims, facts: r.facts, issues: r.issues }, null, 2) : formatLayout(r, { maxObjects: 20 }));
      if (!r.ok || (o.strict && !r.clean)) process.exitCode = 1;
    });

  program
    .command("inspect")
    .description("Open the page headless and show the live scene graph, camera, renderer stats, GPU memory growth and why objects are not visible")
    .argument("<target>", "folder with the page, or an http(s) URL")
    .option("--entry <file>", "HTML file inside the folder", "index.html")
    .option("--root <dir>", "folder to serve, when the page needs files above its own folder")
    .option("--wait <ms>", "let the scene run this long", "2000")
    .option("--leak <ms>", "sample GPU memory this many ms apart (0 = off)", "1500")
    .option("--steps <json|file>", "steps before inspecting (see check --steps)")
    .option("--nodes <n>", "max scene nodes to print", "80")
    .option("--json", "JSON output")
    .action(async (target: string, o: { entry: string; root?: string; wait: string; leak: string; steps?: string; nodes: string; json?: boolean }) => {
      const wait = numberBetween("--wait", o.wait, 0);
      const leakMs = numberBetween("--leak", o.leak, 0);
      const maxNodes = positiveInt("--nodes", o.nodes);
      const r = await check({
        target,
        entry: o.entry,
        ...(o.root ? { root: o.root } : {}),
        wait,
        inspect: true,
        leakMs,
        ...(o.steps ? { steps: parseSteps(o.steps.trim().startsWith("[") ? o.steps : readFileSync(o.steps, "utf8")) } : {}),
      });
      if (o.json) out(JSON.stringify(r, null, 2));
      else {
        const problems = r.issues.filter((i) => i.kind !== "scene");
        out([formatScene(r.scene ?? { found: false, renderer: null, camera: null, counts: { objects: 0, meshes: 0, lights: 0, nodesShown: 0 }, nodes: [], diagnoses: [] }, { maxNodes }), ...(problems.length ? ["", formatCheck({ ...r, issues: problems, scene: undefined } as typeof r)] : [])].join("\n"));
      }
      if (!r.ok) process.exitCode = 1;
    });

  program
    .command("explain")
    .description("Explain a three.js error or warning (console, build or test output): likely cause and fix. Reads stdin when no text is given")
    .argument("[message...]", "the error text")
    .option("-p, --path <dir>", "project directory, for exact names and import paths", ".")
    .option("--json", "JSON output")
    .action((words: string[], o: { path: string; json?: boolean }) => {
      const text = words.length ? words.join(" ") : readFileSync(0, "utf8");
      let index;
      try {
        index = indexFor(o.path);
      } catch {
        index = undefined;
      }
      const r = explain(text, index);
      if (!r.length) recordUnexplained(text);
      out(o.json ? JSON.stringify(r, null, 2) : formatExplanations(r));
      if (!r.length) process.exitCode = 1;
    });

  const stepsFrom = (list: string[] | undefined): PlayStep[] | undefined => {
    if (!list?.length) return undefined;
    const items = list.flatMap((s) => {
      const text = s.trim().startsWith("[") || s.trim().startsWith("{") ? s : readFileSync(s, "utf8");
      const v = JSON.parse(text) as unknown;
      return Array.isArray(v) ? v : [v];
    });
    return parsePlaySteps(items);
  };
  const pageFrom = (target: string, o: { entry?: string; root?: string; width?: string; height?: string; webgpu?: boolean }): PageOptions => ({
    target,
    ...(o.entry ? { entry: o.entry } : {}),
    ...(o.root ? { root: o.root } : {}),
    ...(o.width !== undefined ? { width: positiveInt("--width", o.width) } : {}),
    ...(o.height !== undefined ? { height: positiveInt("--height", o.height) } : {}),
    ...(o.webgpu ? { webgpu: true } : {}),
  });
  const pageOptions = (c: Command): Command =>
    c
      .option("--entry <file>", "HTML file inside the folder", "index.html")
      .option("--root <dir>", "folder to serve, when the page needs files above its own folder")
      .option("--width <px>", "viewport width")
      .option("--height <px>", "viewport height")
      .option("--webgpu", "also enable WebGPU flags (best effort)");

  pageOptions(
    program
      .command("play")
      .description("Run steps in the page headless, watch values in the live scene and judge claims; --save keeps a passing run as a scenario")
      .argument("<target>", "folder with the page, or an http(s) URL"),
  )
    .option("--step <json...>", 'steps as JSON (one step, an array, or a file), e.g. \'{"type":"press","key":"Space"}\'')
    .option("--watch <js...>", "expressions to follow, e.g. \"$('player').position.y\"")
    .option("--expect <claim...>", "claims, e.g. \"$('player').position.y > 1 @ end\", \"any: ...\", \"always: ...\"")
    .option("--wait <ms>", "ms before the first step", "1000")
    .option("--seed <n>", "deterministic clock: seed Math.random and pause time, so every run gives the same frames and values")
    .option("--fixed-dt <ms>", "deterministic clock: ms per frame (default 16.67)")
    .option("--save <name>", "keep the run as .threesmith/scenarios/<name>.json when it passes")
    .option("--overwrite", "replace a scenario with the same name")
    .option("--json", "JSON output")
    .action(async (target: string, o: { step?: string[]; watch?: string[]; expect?: string[]; wait: string; save?: string; overwrite?: boolean; json?: boolean } & Record<string, string | boolean | undefined>) => {
      const steps = stepsFrom(o.step);
      const opts: PlayOptions = { ...pageFrom(target, o as never), wait: Number(o.wait), ...(steps ? { steps } : {}), ...(o.watch ? { watch: o.watch } : {}), ...(o.expect ? { expect: o.expect } : {}), ...clockFrom(o as { seed?: string; fixedDt?: string }) };
      if (o.save) {
        const project = projectRootOf(/^https?:/.test(target) ? "." : target);
        const r = await saveScenario(project, o.save, opts, {
          write: (abs, data) => {
            writeFiles(project, "play --save", `save scenario ${o.save}`, [{ file: relative(project, abs), data }]);
          },
          ...(o.overwrite ? { overwrite: true } : {}),
        });
        out(o.json ? JSON.stringify(r, null, 2) : r.saved ? `saved ${r.file}` : `not saved: ${r.reason}\n${formatPlay(r.result)}`);
        if (!r.saved) process.exitCode = 1;
        return;
      }
      const r = await play(opts);
      out(o.json ? JSON.stringify(r, null, 2) : formatPlay(r));
      if (!r.ok) process.exitCode = 1;
    });

  program
    .command("scenario")
    .description("List or run the scenarios kept in .threesmith/scenarios (regression tests made from play runs)")
    .argument("<op>", "list | run")
    .argument("[name]", "for run: one scenario (exact or part of the name); default all")
    .option("-p, --path <dir>", "project directory", ".")
    .option("--junit <file>", "also write JUnit XML")
    .option("--json", "JSON output")
    .action(async (op: string, name: string | undefined, o: { path: string; junit?: string; json?: boolean }) => {
      const project = projectRootOf(o.path);
      if (op === "list") {
        const list = loadScenarios(project);
        out(o.json ? JSON.stringify(list, null, 2) : list.length ? list.map((s) => `${s.scenario.name} (${s.file})`).join("\n") : "No scenarios.");
        return;
      }
      if (op !== "run") throw new Error("op must be list or run");
      const rs = await runScenarios(project, { ...(name ? { name } : {}) });
      if (o.junit) {
        mkdirSync(dirname(o.junit), { recursive: true });
        writeFileSync(o.junit, formatJunit(rs));
      }
      out(o.json ? JSON.stringify(rs.map(({ run: _r, ...x }) => x), null, 2) : rs.length ? formatScenarios(rs) : "No scenarios to run.");
      if (rs.some((r) => !r.ok)) process.exitCode = 1;
    });

  pageOptions(
    program
      .command("perf")
      .description("Measure draw calls, triangles, programs, textures and frame times against a budget and the last run")
      .argument("<target>", "folder with the page, or an http(s) URL"),
  )
    .option("--step <json...>", "steps before measuring (see play)")
    .option("--seconds <n>", `how long to measure, ${PERF_SECONDS.min} to ${PERF_SECONDS.max}`, "5")
    .option("--budget <list>", "limits, e.g. frameMs=20,calls=200,triangles=500000,textures=64; load limits (they turn --load on): firstFrameMs=3000,longTaskMs=200,blockingMs=600,shaderMs=500,loadKb=8000,scriptKb=900,modelKb=4000,textureKb=3000,requests=60")
    .option("--name <name>", "name for the comparison with the last run")
    .option("--no-save", "do not keep this run")
    .option("--load", "also measure the load: time to the first non-blank frame, waits on shader compiles, long tasks, bytes per asset type")
    .option("--trace", "instead of measuring: list the draw calls of one frame (object, material, program, geometry, state changes) with instancing, merge and redundant-state hints")
    .option("--trace-offset <n>", "with --trace: first draw to list", "0")
    .option("--trace-limit <n>", "with --trace: draws to list (1 to 200)", "40")
    .option("--json", "JSON output")
    .action(async (target: string, o: { step?: string[]; seconds: string; budget?: string; name?: string; save: boolean; load?: boolean; trace?: boolean; traceOffset: string; traceLimit: string; json?: boolean } & Record<string, string | boolean | undefined>) => {
      const seconds = numberBetween("--seconds", o.seconds, PERF_SECONDS.min, PERF_SECONDS.max);
      const steps = stepsFrom(o.step);
      if (o.trace) {
        const t = await trace({ ...pageFrom(target, o as never), ...(steps ? { steps } : {}), offset: wholeNumberBetween("--trace-offset", o.traceOffset, 0, 1_000_000), limit: wholeNumberBetween("--trace-limit", o.traceLimit, 1, 200) });
        out(o.json ? JSON.stringify(t, null, 2) : formatTrace(t));
        if (!t.ok) process.exitCode = 1;
        return;
      }
      const both = splitBudget(budgetFrom(o.budget, [...PERF_BUDGET_KEYS, ...LOAD_BUDGET_KEYS]));
      const budget = Object.keys(both.rest).length ? (both.rest as PerfBudget) : undefined;
      const loadBudget = Object.keys(both.load).length ? both.load : undefined;
      const r = await perf({ ...pageFrom(target, o as never), seconds, ...(steps ? { steps } : {}), ...(budget ? { budget } : {}), ...(loadBudget ? { loadBudget } : {}), ...(o.load ? { load: true } : {}), ...(o.name ? { name: o.name } : {}), save: o.save });
      out(o.json ? JSON.stringify(r, null, 2) : formatPerf(r));
      if (!r.ok) process.exitCode = 1;
    });

  pageOptions(
    program
      .command("device")
      .description("Run the page as on a phone, tablet or low-end laptop: pixel ratio, CPU slow-down, clamped WebGL limits; textures over the limit, pixel ratio, texture memory, frame times")
      .argument("<target>", "folder with the page, or an http(s) URL"),
  )
    .option("--profile <name>", `${Object.keys(PROFILES).join(", ")}, or a .json profile`, "phone")
    .option("--seconds <n>", "how long to measure frames", "3")
    .option("--budget <list>", "limits, e.g. frameMs=40,textureMb=128")
    .option("--lose-context", "lose and restore the WebGL context, and check that the scene comes back")
    .option("--json", "JSON output")
    .action(async (target: string, o: { profile: string; seconds: string; budget?: string; loseContext?: boolean; json?: boolean } & Record<string, string | boolean | undefined>) => {
      const budget = budgetFrom(o.budget, DEVICE_BUDGET_KEYS);
      const r = await device({ ...pageFrom(target, o as never), profile: o.profile, seconds: Number(o.seconds), ...(budget ? { budget } : {}), ...(o.loseContext ? { loseContext: true } : {}) });
      out(o.json ? JSON.stringify(r, null, 2) : formatDevice(r));
      if (!r.ok) process.exitCode = 1;
    });

  pageOptions(
    program
      .command("compare")
      .description("Run the page on two three.js releases (installed and --with) and compare by meaning, each change annotated with the migration note that explains it")
      .argument("<target>", "folder with the page, or an http(s) URL"),
  )
    .option("--with <release>", "r186, 0.186.1, next, previous, latest, or a folder with a three package")
    .option("--bisect <range>", "r160..r188, or a comma list of releases or folders: the first release where the page changes, breaks, or a claim fails")
    .option("--until <what>", "with --bisect: change (default) or break (new errors, lost objects)")
    .option("--expect <claim...>", "with --bisect: claims as in play; bad = a claim fails")
    .option("--base <release>", "the release of the first run", "installed")
    .option("--wait <ms>", "ms (frames under the clock) before the capture", "1500")
    .option("--step <json...>", "steps before the capture (see play)")
    .option("--seed <n>", "seed for Math.random (default 1)")
    .option("--fixed-dt <ms>", "ms per frame (default 16.67)")
    .option("--tolerance <ratio>", "share of changed pixels that counts as a change", "0.005")
    .option("--json", "JSON output")
    .action(async (target: string, o: { with?: string; bisect?: string; until?: string; expect?: string[]; base: string; wait: string; step?: string[]; seed?: string; fixedDt?: string; tolerance: string; json?: boolean } & Record<string, string | boolean | undefined>) => {
      const steps = stepsFrom(o.step);
      const shared = {
        ...pageFrom(target, o as never),
        wait: numberBetween("--wait", o.wait, 0),
        tolerance: numberBetween("--tolerance", o.tolerance, 0, 1),
        ...(steps ? { steps } : {}),
        ...(o.seed !== undefined ? { seed: Number(o.seed) } : {}),
        ...(o.fixedDt !== undefined ? { fixedDt: Number(o.fixedDt) } : {}),
      };
      if (o.bisect) {
        if (o.until && o.until !== "change" && o.until !== "break") throw new Error(`--until must be change or break, got "${o.until}"`);
        const b = await bisect({ ...shared, range: o.bisect, ...(o.until ? { until: o.until as "change" | "break" } : {}), ...(o.expect?.length ? { expect: o.expect } : {}) });
        out(o.json ? JSON.stringify(b, null, 2) : formatBisect(b));
        if (!b.ok) process.exitCode = 1;
        return;
      }
      if (!o.with) throw new Error("compare needs --with <release> (or --bisect <range>)");
      const r = await compare({ ...shared, with: o.with, base: o.base });
      out(o.json ? JSON.stringify(r, null, 2) : formatCompare(r));
      if (!r.ok) process.exitCode = 1;
    });

  pageOptions(
    program
      .command("leaks")
      .description("Repeat a cycle of steps and report what grows per cycle (GPU resources never disposed, by type)")
      .argument("<target>", "folder with the page, or an http(s) URL"),
  )
    .requiredOption("--cycle <json...>", "the steps of one cycle (see play)")
    .option("--setup <json...>", "steps before the first cycle")
    .option("--cycles <n>", `how many cycles, ${LEAK_CYCLES.min} to ${LEAK_CYCLES.max}`, "5")
    .option("--budget <list>", "growth allowed per cycle, e.g. geometries=0,textures=0,heapKb=200")
    .option("--json", "JSON output")
    .action(async (target: string, o: { cycle: string[]; setup?: string[]; cycles: string; budget?: string; json?: boolean } & Record<string, string | boolean | undefined>) => {
      const cycles = wholeNumberBetween("--cycles", o.cycles, LEAK_CYCLES.min, LEAK_CYCLES.max);
      const setup = stepsFrom(o.setup);
      const budget = budgetFrom(o.budget, LEAK_BUDGET_KEYS);
      const r = await leaks({ ...pageFrom(target, o as never), cycle: stepsFrom(o.cycle) ?? [], ...(setup ? { setup } : {}), cycles, ...(budget ? { budget } : {}) });
      out(o.json ? JSON.stringify(r, null, 2) : formatLeaks(r));
      if (!r.ok) process.exitCode = 1;
    });

  program
    .command("build")
    .description("Run the project's build, check the output (copies of three and its bytes per addon, imports that block tree-shaking, missing assets, sub-path URLs, decoders) and open the built page headless")
    .argument("[path]", "project directory", ".")
    .option("--script <name>", "package.json script", "build")
    .option("--out <dir>", "output folder (default from the bundler config)")
    .option("--base <base>", 'deploy base, e.g. "/repo/"')
    .option("--no-build", "check the existing output without building")
    .option("--no-check", "skip the headless check of the built page")
    .option("--json", "JSON output")
    .action(async (path: string, o: { script: string; out?: string; base?: string; build: boolean; check: boolean; json?: boolean }) => {
      const r = await buildCheck({ project: projectRootOf(path), script: o.script, ...(o.out ? { outDir: o.out } : {}), ...(o.base ? { base: o.base } : {}), ...(o.build ? {} : { run: false as const }), ...(o.check ? {} : { check: false as const }) });
      out(o.json ? JSON.stringify({ ...r, check: r.check ? { ok: r.check.ok, issues: r.check.issues } : undefined }, null, 2) : formatBuild(r));
      if (!r.ok) process.exitCode = 1;
    });

  const model = program.command("model").description("3D models for three.js without Blender: code, inspect, needs, view, render, lint, identify, brief, spec, kinds, recipes, library, build");
  model
    .command("code")
    .description("Code that loads a .glb with the decoders it needs and hands back its parts, materials and animations: an ES module, or a React Three Fiber component (--r3f)")
    .argument("<file>")
    .option("-p, --path <dir>", "project directory (for the URL under public/)", ".")
    .option("--r3f", "a React Three Fiber component (like gltfjsx)")
    .option("--ts", "TypeScript")
    .option("--url <url>", "URL the page loads the model from")
    .option("--name <name>", "name of the function or component")
    .option("-o, --out <file>", "write the code to this file (undoable)")
    .action((file: string, o: { path: string; r3f?: boolean; ts?: boolean; url?: string; name?: string; out?: string }) => {
      const root = projectRootOf(o.path);
      const r = modelCode(file, { root, publicDir: publicDirOf(root), style: o.r3f ? "r3f" : "vanilla", ...(o.ts ? { typescript: true } : {}), ...(o.url ? { url: o.url } : {}), ...(o.name ? { name: o.name } : {}) });
      if (o.out) {
        writeFiles(root, "model code", `model code ${r.name}`, [{ file: relative(root, resolve(o.out)), data: r.code }]);
        out(formatModelCode(r, o.out).split("\n")[0] + `\nwritten to ${o.out}`);
      } else out(r.code.trimEnd());
    });
  model
    .command("inspect")
    .description("What is in a .glb/.gltf and which three.js loaders and decoders it needs")
    .argument("<file>")
    .option("--full", "every node, material and texture")
    .option("--json", "JSON output (without the vertex and index arrays; lists cut at --limit)")
    .option("--raw", "with --json: also every position, normal and index (megabytes)")
    .option("--limit <n>", "with --json: most nodes, primitives, materials and textures listed", "100")
    .action((file: string, o: { full?: boolean; json?: boolean; raw?: boolean; limit: string }) => {
      const info = inspectModel(file);
      out(o.json ? JSON.stringify({ ...modelJson(info, { ...(o.raw ? { raw: true } : {}), limit: positiveInt("--limit", o.limit) }), needs: modelNeeds(info) }, null, o.raw ? 0 : 1) : `${formatModelInfo(info, o.full ? "full" : "brief")}\n${formatModelNeeds(modelNeeds(info))}`);
    });
  model
    .command("needs")
    .description("The decoders a model needs, and whether the project's code sets them up")
    .argument("<file>")
    .option("-p, --path <dir>", "project directory", ".")
    .action((file: string, o: { path: string }) => {
      const needs = modelNeeds(inspectModel(file));
      const root = projectRootOf(o.path);
      const problems = checkModelSetup(needs, collect(root).files.map((f) => f.text));
      out(`${formatModelNeeds(needs)}\n${formatSetupProblems(problems)}`);
      if (problems.length) process.exitCode = 1;
    });
  model
    .command("view")
    .description("A model as text: front, side and top views, parts with sizes, parts that do not touch")
    .argument("<file>")
    .option("--only <view>", "front | side | top")
    .option("--width <n>", "characters per view")
    .action((file: string, o: { only?: string; width?: string }) => {
      let only: "front" | "side" | "top" | undefined;
      if (o.only !== undefined) {
        if (o.only !== "front" && o.only !== "side" && o.only !== "top") {
          throw new Error(`--only must be front, side or top (got "${o.only}")`);
        }
        only = o.only;
      }
      const width = o.width !== undefined ? positiveInt("--width", o.width) : undefined;
      out(viewModel(file, { ...(only ? { only } : {}), ...(width !== undefined ? { width } : {}) }));
    });
  model
    .command("lint")
    .description("Score a model for the web; --archetype also checks it is what it should be")
    .argument("<file>")
    .option("--archetype <name>", "an archetype id or a name (car, tree, helikopter)")
    .option("--max-triangles <n>")
    .option("--max-draw-calls <n>")
    .option("--full", "every finding")
    .option("--json", "JSON output")
    .action((file: string, o: { archetype?: string; maxTriangles?: string; maxDrawCalls?: string; full?: boolean; json?: boolean }) => {
      const r = lintModelFile(file, { ...(o.archetype ? { archetype: o.archetype } : {}), ...(o.maxTriangles !== undefined ? { maxTriangles: positiveInt("--max-triangles", o.maxTriangles) } : {}), ...(o.maxDrawCalls !== undefined ? { maxDrawCalls: positiveInt("--max-draw-calls", o.maxDrawCalls) } : {}) });
      out(o.json ? JSON.stringify(r, null, 2) : formatLint(r, o.full ? "full" : "brief"));
      if (r.failed) process.exitCode = 1;
    });
  model
    .command("identify")
    .description("What a thing is: parts, pivots, size, variants (English or Dutch)")
    .argument("<what...>")
    .action((what: string[]) => out(formatIdentify(identify(what.join(" ")), archetypeLibrary())));
  model
    .command("brief")
    .description("One page before you build a thing")
    .argument("<what...>")
    .action((what: string[]) => out(briefFor(what.join(" ")).text));
  model
    .command("spec")
    .description("The model spec format and an example")
    .option("--short", "cheat sheet only")
    .action((o: { short?: boolean }) => out(o.short ? SPEC_CHEAT : `${SPEC_HELP}\n\nExample:\n${JSON.stringify(EXAMPLE_SPEC, null, 1)}`));
  model
    .command("kinds")
    .description("Every ready-made kind with its parameters")
    .action(() => out(formatKinds()));
  model
    .command("recipes")
    .description("The ready-made recipes, or the full spec of one to edit")
    .argument("[kind]")
    .action((kind?: string) => out(kind ? JSON.stringify(recipeSpec(kind), null, 1) : formatRecipes()));
  model
    .command("library")
    .description("The asset library: 1000 ready-made base models (furniture, street, storage, nature, buildings, vehicles, props), each a spec with parameters that builds clean and that you can copy and change")
    .argument("[query...]", 'an asset id (furniture/dining-chair-oak-ladder) to show it, or words to search for ("oak chair", "rode bank", "pine tree"); nothing for the overview')
    .option("--category <name>", "only this category")
    .option("--family <id>", "only this family, e.g. dining-chair")
    .option("--archetype <id>", "only assets of this archetype (or below it), e.g. prop.chair")
    .option("--limit <n>", "show at most this many", "40")
    .option("--spec", "with an asset id: print its full spec (JSON), to save and edit")
    .option("--json", "JSON output")
    .action((query: string[], o: { category?: string; family?: string; archetype?: string; limit: string; spec?: boolean; json?: boolean }) => {
      const words = query.join(" ").trim();
      const asset = words ? getAsset(words) : undefined;
      if (asset) {
        out(o.spec ? JSON.stringify(asset.spec, null, 2) : o.json ? JSON.stringify(asset, null, 2) : formatAsset(asset).trimEnd());
        return;
      }
      if (o.spec) throw new Error(`--spec needs an asset id; "${words}" is not one (search with \`threesmith model library ${words || "<words>"}\`)`);
      if (!words && !o.category && !o.family && !o.archetype) {
        const overview = libraryOverview();
        out(o.json ? JSON.stringify(overview, null, 2) : formatOverview(overview, loadAssetLibrary().size).trimEnd());
        return;
      }
      const all = searchAssets({ ...(words ? { text: words } : {}), ...(o.category ? { category: o.category } : {}), ...(o.family ? { family: o.family } : {}), ...(o.archetype ? { archetype: o.archetype } : {}) });
      const shown = all.slice(0, positiveInt("--limit", o.limit));
      out(o.json ? JSON.stringify(shown.map(({ spec: _spec, ...rest }) => rest), null, 2) : formatAssetList(shown, all.length).trimEnd());
      if (!all.length) process.exitCode = 1;
    });
  model
    .command("render")
    .description("A turntable picture of a .glb/.gltf drawn by the project's three.js: N views around the model on one contact sheet, fixed lighting")
    .argument("<file>")
    .option("--views <n>", "views around the model, 1 to 16", "8")
    .option("--size <px>", "pixels per view, 64 to 512", "256")
    .option("--elevation <deg>", "camera height above the horizon, -80 to 80", "20")
    .option("--three <dir>", "the three package to draw with (default: node_modules/three above the model)")
    .option("-o, --out <file>", "where to write the .png (default: .threesmith/renders/<name>.png in the project)")
    .option("--json", "JSON output (without the picture bytes)")
    .action(async (file: string, o: { views: string; size: string; elevation: string; three?: string; out?: string; json?: boolean }) => {
      const views = numberBetween("--views", o.views, RENDER_LIMITS.views[0], RENDER_LIMITS.views[1]);
      const size = numberBetween("--size", o.size, RENDER_LIMITS.size[0], RENDER_LIMITS.size[1]);
      const elevation = numberBetween("--elevation", o.elevation, RENDER_LIMITS.elevation[0], RENDER_LIMITS.elevation[1]);
      if (!Number.isInteger(views) || !Number.isInteger(size)) throw new Error("--views and --size must be whole numbers");
      if (o.out !== undefined && !o.out.toLowerCase().endsWith(".png")) throw new Error(`--out must end in .png (got "${o.out}"); model render writes a PNG`);
      existingPath(file);
      // where the picture goes is settled before the browser starts: a link that leaves the project stops here
      const outRoot = projectRootOf(dirname(resolve(o.out ?? file)));
      const where = o.out ?? join(outRoot, ".threesmith", "renders", `${safeName(basename(file).replace(/\.gl(?:b|tf)$/i, ""))}.png`);
      assertInsideReal(outRoot, resolve(where), relative(outRoot, resolve(where)));
      const r = await renderModel(file, { views, size, elevation, ...(o.three ? { three: o.three } : {}) });
      if (r.sheet) {
        if (o.out) writeFiles(outRoot, "model render", `render ${relative(outRoot, resolve(file))}`, [{ file: relative(outRoot, resolve(o.out)), data: r.sheet }]);
        else {
          mkdirSync(dirname(where), { recursive: true });
          writeFileSync(where, r.sheet);
        }
      }
      const { sheet: _sheet, ...rest } = r;
      out(o.json ? JSON.stringify({ ...rest, ...(r.sheet ? { picture: where } : {}) }, null, 2) : formatRender(r, r.sheet ? where : undefined));
      if (!r.ok) process.exitCode = 1;
    });
  model
    .command("build")
    .description("Build a .glb from a kind or a spec file (undoable with threesmith undo)")
    .argument("[kind]", "a ready-made kind, or a library asset id (threesmith model library)")
    .requiredOption("-o, --out <file>", "the .glb to write")
    .option("--spec <file>", "a JSON model spec instead of a kind")
    .option("--param <k=v...>", "parameters, e.g. --param length=4.5 color=#c22")
    .option("--seed <n>")
    .option("--no-textures", "plain colours instead of texture maps")
    .action((kind: string | undefined, o: { out: string; spec?: string; param?: string[]; seed?: string; textures: boolean }) => {
      if (!isGlbOut(o.out)) throw new Error(`--out must end in .glb (got "${o.out}"); model build writes binary glTF`);
      const params = Object.fromEntries(
        (o.param ?? []).map((kv) => {
          const [k, ...rest] = kv.split("=");
          const v = rest.join("=");
          return [k, v !== "" && !Number.isNaN(Number(v)) ? Number(v) : v === "true" ? true : v === "false" ? false : v];
        }),
      );
      const r = buildModel({ ...(kind ? { kind } : {}), ...(o.spec ? { spec: JSON.parse(readFileSync(o.spec, "utf8")) } : {}), ...(Object.keys(params).length ? { params } : {}), ...(o.seed ? { seed: Number(o.seed) } : {}), ...(o.textures ? {} : { textures: false }) });
      const root = projectRootOf(dirname(o.out));
      writeFiles(root, "model build", `build ${r.name}`, [{ file: relative(root, o.out), data: r.glb }]);
      out(`wrote ${o.out}: ${r.summary}\n${formatModelReport(r.report, "brief")}`);
      if (r.report.categories.some((c) => c.errors > 0)) process.exitCode = 1;
    });

  program
    .command("ci")
    .description("Review (and optionally the headless check) in one receipt, for CI and pull requests")
    .argument("[path]", "project directory", ".")
    .option("--three <dir>", "path to a three package")
    .option("--min-score <n>", "fail below this score")
    .option("--fail-on <severity>", "error | warn | info | none", "error")
    .option("--check <target>", "also run the headless check on this folder or URL")
    .option("--entry <file>", "HTML file for --check", "index.html")
    .option("--root <dir>", "folder to serve for --check")
    .option("--baseline <name>", "baseline name for --check")
    .option("--update-baseline", "overwrite the baseline")
    .option("--wait <ms>", "ms to run the scene for --check", "2000")
    .option("--disable <rules>", "comma separated rule ids to skip")
    .option("--no-scenarios", "do not run the scenarios in .threesmith/scenarios")
    .option("--compare <release>", "also run the --check page on another three release (previous, r186, a folder) and say what changed")
    .option("--impact <ref>", "also say what the change touches against this git ref (e.g. origin/main)")
    .option("--junit <file>", "write the scenario results as JUnit XML")
    .option("--sarif <file>", "write the review findings as SARIF 2.1.0")
    .option("--budget <list>", "also measure the --check page and fail over a limit: frameMs, calls, triangles, textures, geometries, programs, and the load: firstFrameMs, longTaskMs, blockingMs, shaderMs, loadKb, scriptKb, modelKb, textureKb, requests (e.g. firstFrameMs=3000,loadKb=8000,calls=200)")
    .option("--summary <file>", "append the markdown receipt to this file (use $GITHUB_STEP_SUMMARY)")
    .option("--out <file>", "write the markdown receipt to this file")
    .option("--json", "JSON output")
    .action(async (path: string, o: { three?: string; minScore?: string; failOn: string; check?: string; entry: string; root?: string; baseline?: string; updateBaseline?: boolean; wait: string; disable?: string; scenarios: boolean; compare?: string; impact?: string; junit?: string; sarif?: string; summary?: string; out?: string; json?: boolean; budget?: string }) => {
      existingPath(path);
      const ciBudget = o.budget !== undefined ? splitBudget(budgetFrom(o.budget, [...PERF_BUDGET_KEYS, ...LOAD_BUDGET_KEYS])) : undefined;
      if (ciBudget && !o.check) throw new Error("--budget needs --check <target>: the page to measure");
      const disable = o.disable ? parseRuleList(o.disable, "--disable") : undefined;
      const checkOptions = o.check
        ? { target: o.check, entry: o.entry, ...(o.root ? { root: o.root } : {}), wait: numberBetween("--wait", o.wait, 0), ...(o.baseline ? { baseline: o.baseline } : {}), ...(o.updateBaseline ? { updateBaseline: true } : {}) }
        : undefined;
      const r = await ci({
        path,
        scenarios: o.scenarios,
        failOn: o.failOn as Severity | "none",
        ...(o.compare ? { compare: o.compare } : {}),
        ...(o.impact ? { impact: o.impact } : {}),
        ...(o.three ? { three: o.three } : {}),
        ...(o.minScore !== undefined ? { minScore: Number(o.minScore) } : {}),
        ...(disable ? { disable } : {}),
        ...(checkOptions ? { check: checkOptions } : {}),
        ...(ciBudget ? { budget: { ...(ciBudget.rest as PerfBudget), ...ciBudget.load } } : {}),
      });
      if (o.junit) {
        mkdirSync(dirname(o.junit), { recursive: true });
        writeFileSync(o.junit, formatJunit(r.scenarios ?? []));
      }
      if (o.sarif) {
        mkdirSync(dirname(o.sarif), { recursive: true });
        writeFileSync(o.sarif, JSON.stringify(toSarif(r.review), null, 1) + "\n");
      }
      if (o.summary) appendFileSync(o.summary, r.markdown + "\n");
      if (o.out) {
        mkdirSync(dirname(o.out), { recursive: true });
        writeFileSync(o.out, r.markdown + "\n");
      }
      out(o.json ? JSON.stringify({ ok: r.ok, reasons: r.reasons, score: r.review.score, counts: r.review.counts }, null, 2) : r.markdown);
      if (!r.ok) process.exitCode = 1;
    });

  program
    .command("doctor")
    .description("What is wrong in this project and in which order to fix it (grouped by cause, with next steps), then what Threesmith needs here (Node, three, Playwright, Chromium with WebGL)")
    .argument("[path]", "project directory (same as --path)")
    .option("-p, --path <dir>", "project directory", ".")
    .option("--three <dir>", "path to a three package")
    .option("--env", "only check the environment")
    .option("--no-env", "skip the environment check (no browser start)")
    .option("--full", "every cause and fix")
    .option("--json", "JSON output")
    .action(async (dir: string | undefined, o: { path: string; three?: string; env?: boolean; full?: boolean; json?: boolean }) => {
      if (dir) o.path = dir;
      existingPath(o.path);
      const envOnly = process.argv.includes("--env");
      const parts: string[] = [];
      let bad = false;
      let data: Record<string, unknown> = {};
      if (!envOnly) {
        const t = triage(o.path, { ...(o.three ? { three: o.three } : {}) });
        parts.push(formatTriage(t, { detail: o.full ? "full" : "brief" }));
        data = { ok: t.ok, score: t.score, counts: t.counts, groups: t.groups, next: t.next };
        if (!t.ok) bad = true;
      }
      if (o.env !== false) {
        const items = await doctor(o.path, o.three);
        parts.push(envOnly ? formatDoctor(items) : "\nEnvironment:\n" + formatDoctor(items));
        data = { ...data, environment: items };
        if (items.some((i) => !i.ok)) bad = true;
      }
      out(o.json ? JSON.stringify(data, null, 2) : parts.join("\n"));
      if (bad) process.exitCode = 1;
    });

  program
    .command("types")
    .description("Run the project's tsc --noEmit and explain the three.js type errors with the installed release (did you mean, import paths)")
    .argument("[path]", "project directory", ".")
    .option("--all", "also list type errors not about three")
    .option("--json", "JSON output")
    .action((path: string, o: { all?: boolean; json?: boolean }) => {
      const root = projectRootOf(path);
      let index;
      try {
        index = indexFor(root);
      } catch {
        index = undefined;
      }
      const r = checkTypes(root, { ...(index ? { index } : {}) });
      out(o.json ? JSON.stringify(r, null, 2) : formatTypes(r, { ...(o.all ? { all: true } : {}) }));
      if (!r.ran || r.errors.some((e) => e.three)) process.exitCode = 1;
    });

  program
    .command("lessons")
    .description("Lessons from real three.js projects: by words, an error message, a rule or a topic; --id for one in full")
    .argument("[query...]", "words")
    .option("--error <message>", "a console or build message")
    .option("--rule <id>", "a review rule id")
    .option("--topic <topic>", LESSON_TOPICS.join(" | "))
    .option("--id <id>", "one lesson in full")
    .option("--verdict <helped|wrong>", "with --id: record whether it fit")
    .option("--limit <n>", "max lessons", "10")
    .option("--json", "JSON output")
    .action((words: string[], o: { error?: string; rule?: string; topic?: string; id?: string; verdict?: string; limit: string; json?: boolean }) => {
      const verdict = o.verdict;
      if (verdict !== undefined) {
        if (!o.id) throw new Error("--verdict needs --id");
        if (verdict !== "helped" && verdict !== "wrong") throw new Error(`--verdict must be helped or wrong (got "${verdict}")`);
      }
      if (o.topic !== undefined && !(LESSON_TOPICS as readonly string[]).includes(o.topic)) {
        throw new Error(`--topic must be one of ${LESSON_TOPICS.join(", ")} (got "${o.topic}")`);
      }
      if (o.id) {
        if (verdict === "helped" || verdict === "wrong") {
          const c = recordLessonFeedback(o.id, verdict);
          out(`recorded: ${o.id} ${verdict} (helped ${c.helped}, wrong ${c.wrong})`);
          return;
        }
        const local = readLocal();
        const hit = findLesson(o.id, local);
        if (!hit) {
          process.exitCode = 1;
          const hints = suggestLessonIds(o.id, local);
          out(`no lesson ${o.id}${hints.length ? `. Did you mean ${hints.join(", ")}?` : ""}`);
          return;
        }
        out(o.json ? JSON.stringify(hit, null, 2) : formatLesson(hit));
        return;
      }
      const limit = Number(o.limit);
      const topic = o.topic as (typeof LESSON_TOPICS)[number] | undefined;
      const hits = o.error ? lessonsForError(o.error, { limit }) : o.rule ? lessonsForRule(o.rule, { limit }) : searchLessons(words.join(" "), { ...(topic ? { topic } : {}), limit });
      out(o.json ? JSON.stringify(hits, null, 2) : formatLessonList(hits, o.error ?? o.rule ?? words.join(" ")));
      if (!hits.length) process.exitCode = 1;
    });

  program
    .command("scan")
    .description("Map the project: stack and versions, pages, files using three with what they create, renderer settings, assets")
    .argument("[path]", "project directory", ".")
    .option("--full", "imports per file, every asset problem, glTF extensions")
    .option("--json", "JSON output")
    .action((path: string, o: { full?: boolean; json?: boolean }) => {
      existingPath(path);
      const m = scanProject(path);
      out(o.json ? JSON.stringify(m, null, 2) : formatProjectMap(m, o.full ? "full" : "brief"));
    });

  program
    .command("assets")
    .description("Check every asset path in the code: missing files, wrong capitals, decoder folders, glTF decoders the code never sets up, huge textures, unused files")
    .argument("[path]", "project directory", ".")
    .option("--limit <n>", "max problems shown", "50")
    .option("--json", "JSON output")
    .action((path: string, o: { limit: string; json?: boolean }) => {
      existingPath(path);
      const limit = positiveInt("--limit", o.limit);
      const root = projectRootOf(path);
      const r = checkAssets(root, collect(root).files);
      out(o.json ? JSON.stringify(r, null, 2) : formatAssets(r, { limit }));
      if (r.problems.some((p) => p.severity === "error")) process.exitCode = 1;
    });

  program
    .command("decoders")
    .description("Wire Draco, KTX2 and meshopt with the decoder files of the installed three: what each model needs, served files checked by hash, the copies and the loader setup (--write)")
    .argument("[path]", "project directory", ".")
    .option("--model <file>", "only this .glb/.gltf")
    .option("--public <dir>", "the folder served at / (default: public/ or the page's folder)")
    .option("--framework <name>", "auto, vanilla or r3f", "auto")
    .option("--three <dir>", "path to a three package")
    .option("--write", "copy the decoder files and patch the code, as one undoable step")
    .option("--json", "JSON output")
    .action((path: string, o: { model?: string; public?: string; framework: string; three?: string; write?: boolean; json?: boolean }) => {
      existingPath(path);
      if (!["auto", "vanilla", "r3f"].includes(o.framework)) throw new Error(`--framework must be auto, vanilla or r3f (got "${o.framework}")`);
      const plan = planDecoders({ path, ...(o.model ? { model: o.model } : {}), ...(o.public ? { publicDir: o.public } : {}), framework: o.framework as "auto", ...(o.three ? { three: o.three } : {}) });
      const files = decoderWrites(plan);
      const id = o.write && files.length ? writeFiles(plan.root, "decoders", `decoders: ${plan.copies.length} file(s) copied, ${plan.patches.length} file(s) patched`, files) : 0;
      if (o.json) out(JSON.stringify({ ...plan, patches: plan.patches.map(({ data: _d, ...rest }) => rest), written: !!id, ...(id ? { journal: id } : {}) }, null, 2));
      else out(formatDecoders(plan, id ? { written: true, journal: id } : {}));
      if (!id && decodersBroken(plan)) process.exitCode = 1;
    });

  program
    .command("gltf")
    .description("Validate a .glb/.gltf with the Khronos glTF-Validator, or optimise it with gltf-transform (optional packages)")
    .argument("<op>", "validate or optimize")
    .argument("<file>", ".glb or .gltf")
    .option("--draco", "optimize: Draco geometry compression")
    .option("--meshopt", "optimize: meshopt compression")
    .option("--simplify <ratio>", "optimize: keep about this share of the triangles (0-1)")
    .option("-o, --out <file>", "optimize: output file (default <name>.optimized.glb)")
    .option("--write", "optimize: save the output, as one undoable step")
    .option("--textures <format>", "optimize: re-encode textures: webp (in headless Chromium), ktx2-etc1s or ktx2-uastc (needs toktx or basisu on PATH), keep")
    .option("--texture-max <px>", "optimize: largest texture side; larger ones are scaled down")
    .option("--texture-pot", "optimize: round texture sides to a power of two")
    .option("--texture-quality <q>", "optimize: WebP/JPEG quality from 0.01 to 1 (default 0.85; 1 = lossless WebP)")
    .option("--texture-fallback", "optimize: keep a PNG or JPEG as the core source next to WebP/KTX2")
    .option("--json", "JSON output")
    .action(async (op: string, file: string, o: { draco?: boolean; meshopt?: boolean; simplify?: string; out?: string; write?: boolean; textures?: string; textureMax?: string; texturePot?: boolean; textureQuality?: string; textureFallback?: boolean; json?: boolean }) => {
      existingPath(file);
      if (op === "validate") {
        const r = await validateGltf(file);
        out(o.json ? JSON.stringify(r, null, 2) : formatValidation(r, { limit: 50 }));
        if (r.errors) process.exitCode = 1;
        return;
      }
      if (op !== "optimize") throw new Error(`gltf: the operation must be validate or optimize (got "${op}")`);
      if (o.draco && o.meshopt) throw new Error("--draco and --meshopt cannot be combined");
      const simplify = o.simplify === undefined ? undefined : Number(o.simplify);
      if (simplify !== undefined && !(simplify > 0 && simplify < 1)) throw new Error(`--simplify must be a number between 0 and 1 (got "${o.simplify}")`);
      const formats = ["keep", "webp", "ktx2-etc1s", "ktx2-uastc"] as const;
      if (o.textures !== undefined && !(formats as readonly string[]).includes(o.textures)) throw new Error(`--textures must be one of ${formats.join(", ")} (got "${o.textures}")`);
      const tex = {
        ...(o.textures ? { format: o.textures as (typeof formats)[number] } : {}),
        ...(o.textureMax !== undefined ? { maxSize: wholeNumberBetween("--texture-max", o.textureMax, 1, 16384) } : {}),
        ...(o.texturePot ? { powerOfTwo: true } : {}),
        ...(o.textureQuality !== undefined ? { quality: numberBetween("--texture-quality", o.textureQuality, 0.01, 1) } : {}),
        ...(o.textureFallback ? { fallback: true } : {}),
      };
      const r = await optimizeGltf(file, { compress: o.draco ? "draco" : o.meshopt ? "meshopt" : "none", ...(simplify !== undefined ? { simplify } : {}), ...(o.out ? { out: o.out } : {}), ...(Object.keys(tex).length ? { textures: tex } : {}) });
      const root = projectRootOf(file);
      const id = o.write ? writeFiles(root, "gltf", `optimize ${relative(root, resolve(file))} -> ${relative(root, r.out)}`, [{ file: relative(root, r.out), data: r.data }]) : 0;
      if (o.json) out(JSON.stringify({ ...r, data: undefined, written: !!id, ...(id ? { journal: id } : {}) }, null, 2));
      else out(formatOptimize(r, { root, ...(id ? { written: true, journal: id } : {}) }));
      if (r.validation?.errors) process.exitCode = 1;
    });

  program
    .command("rules")
    .description("List every review rule with its category, severity, release gating and fix")
    .argument("[query]", "words in the id or title")
    .option("--category <name>", "only this category")
    .option("--json", "JSON output")
    .action((query: string | undefined, o: { category?: string; json?: boolean }) => {
      const q = query?.toLowerCase();
      const list = RULES.filter((r) => (!o.category || r.category === o.category) && (!q || `${r.id} ${r.title}`.toLowerCase().includes(q)));
      if (o.json) out(JSON.stringify(list.map(({ check: _c, ...r }) => r), null, 2));
      else out(list.map((r) => `${r.id} (${r.category}, ${r.severity}${r.removedIn ? `, removed r${r.removedIn}` : ""}): ${r.title}\n  fix: ${r.fix}`).join("\n"));
      if (!list.length) process.exitCode = 1;
    });

  program
    .command("undo")
    .description("Undo the last Threesmith writes (fix --write and others), newest first; files changed by hand since are left alone")
    .argument("[path]", "project directory (same as --path)")
    .option("-p, --path <dir>", "project directory", ".")
    .option("--steps <n>", "how many writes to undo", "1")
    .option("--force", "also restore files changed since the write")
    .option("--list", "only show the journal")
    .action((dir: string | undefined, o: { path: string; steps: string; force?: boolean; list?: boolean }) => {
      if (dir) o.path = dir;
      const root = projectRootOf(o.path);
      if (o.list) out(formatJournal(readJournal(root)));
      else out(formatUndo(undoJournal(root, { steps: positiveInt("--steps", o.steps), ...(o.force ? { force: true } : {}) })));
    });

  program
    .command("impact")
    .description("What a change touches in the three.js scene, which pages, scenarios and baselines run it, and the checks that prove it")
    .argument("[path]", "project directory (same as --path)")
    .option("-p, --path <dir>", "project directory", ".")
    .option("--base <ref>", "git ref to compare with (default HEAD: the uncommitted work)")
    .option("--files <list>", "changed files instead of git, comma separated")
    .option("--full", "every file")
    .option("--json", "JSON output")
    .action((dir: string | undefined, o: { path: string; base?: string; files?: string; full?: boolean; json?: boolean }) => {
      if (dir) o.path = dir;
      const r = impact(projectRootOf(o.path), { ...(o.base ? { base: o.base } : {}), ...(o.files ? { files: o.files.split(",").map((f) => f.trim()).filter(Boolean) } : {}) });
      out(o.json ? JSON.stringify(r, null, 2) : formatImpact(r, o.full ? "full" : "brief"));
    });

  program
    .command("tsl")
    .description("TSL: the Fn, uniforms and node slots in the files with the TSL findings (outline), the node graph in the page (graph), or the shader three generated (shader)")
    .argument("[op]", "outline | graph | shader", "outline")
    .option("-p, --path <dir>", "project directory (outline)", ".")
    .option("--target <dir|url>", "page folder or dev server URL (graph, shader)")
    .option("--entry <file>", "HTML file inside the folder", "index.html")
    .option("--object <name>", "object or material name")
    .option("--find <text>", "shader: only the lines with this text")
    .option("--stage <stage>", "shader: vertex | fragment | both", "fragment")
    .option("--wait <ms>", "let the scene run this long", "1500")
    .option("--full", "everything (outline)")
    .action(async (op: string, o: { path: string; target?: string; entry: string; object?: string; find?: string; stage: string; wait: string; full?: boolean }) => {
      if (op === "outline") {
        const r = outline(projectRootOf(o.path));
        out(formatOutline(r, o.full ? "full" : "brief"));
        if (r.findings.some((f) => f.severity === "error")) process.exitCode = 1;
        return;
      }
      if (op !== "graph" && op !== "shader") throw new Error(`op must be outline, graph or shader (got "${op}")`);
      if (!o.target) throw new Error(`tsl ${op} needs --target (a page folder or a dev server URL)`);
      if (!["vertex", "fragment", "both"].includes(o.stage)) throw new Error(`--stage must be vertex, fragment or both (got "${o.stage}")`);
      const r = await live(op, { target: o.target, entry: o.entry, wait: positiveInt("--wait", o.wait), stage: o.stage as "vertex", ...(o.object ? { object: o.object } : {}), ...(o.find ? { find: o.find } : {}) });
      out(r.text);
      if (!r.ok) process.exitCode = 1;
    });

  program
    .command("dream")
    .description("Look back at what agents ran into on this machine and propose project hints, lessons to write, lessons to retire or merge and noisy rules; apply only what you pick")
    .argument("[path]", "project directory (same as --path)")
    .option("-p, --path <dir>", "project directory", ".")
    .option("--apply <list>", "apply proposals by number or key, comma separated (1,3 or api-hint:abc)")
    .option("--all", "also show proposals applied or set aside before")
    .option("--full", "every proposal, with its key")
    .option("--json", "JSON output")
    .action((dir: string | undefined, o: { path: string; apply?: string; all?: boolean; full?: boolean; json?: boolean }) => {
      if (dir) o.path = dir;
      const root = projectRootOf(o.path);
      if (o.apply) {
        const picks = o.apply.split(/[\s,]+/).filter(Boolean);
        const r = applyDream(root, picks);
        out(o.json ? JSON.stringify(r, null, 2) : formatApply(r));
        if (r.unknown.length) process.exitCode = 1;
        return;
      }
      const r = dream({ ...(o.all ? { all: true } : {}) });
      markDreamed();
      out(o.json ? JSON.stringify(r, null, 2) : formatDream(r, o.full ? "full" : "brief"));
    });

  program
    .command("hook")
    .description("Claude Code hook: reads the hook input on stdin, prints the hook output as JSON (used by the plugin)")
    .argument("<event>", HOOK_EVENTS.join(" | "))
    .action((event: string) => {
      if (!(HOOK_EVENTS as readonly string[]).includes(event)) {
        process.exitCode = 2;
        return;
      }
      try {
        const input = JSON.parse(readFileSync(0, "utf8") || "{}") as HookInput;
        const result = runHook(event as HookEvent, input);
        if (result) out(JSON.stringify(result));
      } catch {
        /* fail open: a hook never gets in the way */
      }
    });

  program
    .command("mcp")
    .description("Run the MCP server on stdio (for Claude Code, Codex, Cursor, ...)")
    .option("--project <dir>", "default project directory for the tools (default: THREESMITH_PROJECT or the working directory)")
    .option("--tier <tier>", "cheap: short output and step-by-step guidance (default); premium: full detail (THREESMITH_TIER)")
    .option("--tools <list>", "tool sets or tool names to offer: core, run, build, model, all, or three_check ... (THREESMITH_TOOLS)")
    .option("--read-only", "leave out tools that always write and refuse write options (THREESMITH_READ_ONLY=1)")
    .option("--lean", "offer two tools, three (runs any tool by name) and three_help, instead of the full list (THREESMITH_LEAN=1)")
    .option("--stats", "print what the tool list costs (about, in tokens), full and lean, and exit")
    .action(async (o: { project?: string; tier?: string; tools?: string; readOnly?: boolean; lean?: boolean; stats?: boolean }) => {
      const project = o.project ?? process.env["THREESMITH_PROJECT"];
      if (project && !project.startsWith("${")) process.chdir(project);
      const tier = o.tier ?? process.env["THREESMITH_TIER"] ?? "cheap";
      if (tier !== "cheap" && tier !== "premium") throw new Error(`--tier must be cheap or premium, got "${tier}"`);
      const tools = o.tools ?? process.env["THREESMITH_TOOLS"];
      const options = { tier: tier as "cheap" | "premium", ...(tools && !tools.startsWith("${") ? { tools } : {}), readOnly: o.readOnly === true || envFlag(process.env["THREESMITH_READ_ONLY"]), lean: o.lean === true || envFlag(process.env["THREESMITH_LEAN"]) };
      if (o.stats) {
        const { toolListCost } = await import("./mcp/stats.js");
        out(await toolListCost(options));
        return;
      }
      const { serveStdio } = await import("./mcp/server.js");
      await serveStdio(options);
    });

  return program;
}
