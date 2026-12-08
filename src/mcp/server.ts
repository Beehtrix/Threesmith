import { closeSync, existsSync, fstatSync, openSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { breathe, withSignal } from "../abort.js";
import { levenshtein } from "../api/lookup.js";
import { formatSearch, lookup, search } from "../api/lookup.js";
import { check, formatCheck, parseSteps } from "../check/check.js";
import { formatScene } from "../check/inspect.js";
import { explain, formatExplanations } from "../explain/explain.js";
import { indexFor } from "../core.js";
import { fix, formatFix } from "../review/fix.js";
import { review, reviewAsync } from "../review/review.js";
import { formatCompact, formatFinding } from "../review/compact.js";
import { formatDelta, reviewDelta } from "../review/delta.js";
import { RULES } from "../review/rules.js";
import { formatMigrateWrite, migrateWrite } from "../migrate/write.js";
import { formatMigrate } from "../migrate/format.js";
import { formatRender, renderModel, RENDER_LIMITS } from "../model/render.js";
import { applyFeedback, formatLearned, recordFeedback } from "../learn/feedback.js";
import { formatTriage, triage } from "../doctor/triage.js";
import { formatProjectMap, projectRootOf, scanProject } from "../scan/scan.js";
import { checkAssets, formatAssets } from "../scan/assets.js";
import { decoderWrites, decodersBroken, formatDecoders, planDecoders } from "../decoders/decoders.js";
import { formatOptimize, formatValidation, optimizeGltf, validateGltf } from "../gltf/gltf.js";
import { collect } from "../review/source.js";
import { formatJournal, formatUndo, readJournal, undoJournal, writeFiles } from "../project/journal.js";
import { checkTypes, formatTypes } from "../types/types.js";
import { formatErrors, listSessions, pageOp, startSession, stopSession, type PageOp } from "../session/session.js";
import { LESSON_TOPICS } from "../lessons/types.js";
import { findLesson, lessonsForError, lessonsForRule, searchLessons, suggestLessonIds, type LessonHit } from "../lessons/search.js";
import { formatLesson, formatLessonList } from "../lessons/format.js";
import { addLocalLesson, readLocal, recordLessonFeedback, type LessonInput } from "../lessons/local.js";
import { lessonHintsForMessages, lessonHintsForRules } from "../lessons/hints.js";
import type { PageOptions } from "../check/page.js";
import { parsePlaySteps } from "../check/steps.js";
import { formatPlay, play, type PlayOptions } from "../check/play.js";
import { formatScenarios, loadScenarios, runScenarios, saveScenario } from "../check/scenario.js";
import { formatPerf, perf, type PerfBudget } from "../check/perf.js";
import { device, formatDevice, PROFILES as DEVICE_PROFILES } from "../check/device.js";
import { formatLeaks, leaks, type LeakBudget } from "../check/leaks.js";
import { compare, formatCompare } from "../compare/compare.js";
import { bisect, formatBisect } from "../compare/bisect.js";
import { buildCheck, formatBuild } from "../check/build.js";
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
  kindNames,
  formatLint,
  formatModelInfo,
  formatModelNeeds,
  formatModelReport,
  formatSetupProblems,
  identify,
  inspectModel,
  isGlbOut,
  lintModelFile,
  modelNeeds,
  recipeSpec,
  viewModel,
} from "../model/index.js";
import { VERSION } from "../version.js";
import { formatAsset, formatAssetList, formatOverview } from "../library/format.js";
import { getAsset, libraryOverview, loadAssetLibrary, searchAssets } from "../library/library.js";
import { capture, formatCapture } from "../check/capture.js";
import { formatModelCode, modelCode } from "../model/code.js";
import { publicDirOf } from "../scan/assets.js";
import { fileAnimations, formatFileAnimations, formatMixers, formatSweep, mixers, playClip, sweep } from "../check/animation.js";
import { clearTweaks, formatSave, formatSet, formatTweaks, planSave, projectOf, tuneReset, tuneSet, tweaksOf } from "../tune/tune.js";
import { formatOutline, live, outline } from "../tsl/tsl.js";
import { formatLook, look } from "../check/look.js";
import { AUTO_CHECKS, CLAIM_SHAPES, formatLayout, layout, LayoutSpecError, parseLayoutSpec, type LayoutRule, type LayoutSpec } from "../check/layout.js";
import { formatImpact, impact } from "../impact/impact.js";
import { applyDream, apiHintFor, dream, formatApply, formatDream, markDreamed } from "../dream/dream.js";
import { recordApiMiss, recordUnexplained } from "../dream/signals.js";
import { renderInstructions, type Tier } from "./instructions.js";
import { CheckOutput, DoctorOutput, LayoutOutput, ReviewOutput, checkData, doctorData, layoutData, reviewData } from "./structured.js";
import { ALL_TOOLS, WRITE_ONLY_TOOLS, enabledTools, readOnlyRefusal } from "./toolsets.js";
import { LEAN_NOTE, catalogue, checkArgs, findTool, help, unknownTool, type LeanTool } from "./lean.js";
import { doctorPrompt, fillSkill, loadSkills } from "./prompts.js";
import { compileShaders, formatShaders, shaderData } from "../check/shaders.js";
import { splitBudget } from "../check/load.js";
import { formatTrace, trace } from "../check/trace.js";

export type { Tier } from "./instructions.js";

export interface ServerOptions {
  /** Folder the tools work in when no path is given (default: the working directory). */
  root?: string;
  /** cheap: short output and step-by-step guidance (default). premium: full detail. */
  tier?: Tier;
  /** Tool sets and tool names to offer (see TOOLSETS; default all). */
  tools?: string | readonly string[];
  /** Leave out the tools that always write, and refuse the write options of the others. */
  readOnly?: boolean;
  /**
   * Offer two tools instead of all of them: `three` runs any tool by name and `three_help` gives a tool's parameters.
   * The tools and their results are the same; the tool list the client pays for on every turn is a fraction.
   */
  lean?: boolean;
}

interface Profile {
  detail: "brief" | "full";
  findings: number;
  infos: boolean;
}

const PROFILES: Record<Tier, Profile> = {
  cheap: { detail: "brief", findings: 15, infos: false },
  premium: { detail: "full", findings: 200, infos: true },
};

type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
const text = (t: string, isError = false) => ({ content: [{ type: "text" as const, text: t }], ...(isError ? { isError: true } : {}) });
const failure = (t: string) => text(t, true);
const result = <T extends { ok: boolean }>(t: string, data: T, error = !data.ok, extra: Content[] = []) => ({
  content: [{ type: "text" as const, text: t } as Content, ...extra],
  structuredContent: data as T & Record<string, unknown>,
  ...(error ? { isError: true } : {}),
});

async function guard<T>(fn: () => T | Promise<T>): Promise<T | ReturnType<typeof failure>> {
  try {
    return await fn();
  } catch (e) {
    return failure((e as Error).message);
  }
}

/** The input of a tool as a strict object: an unknown argument fails with the nearest valid name and the whole list. */
export function strictInput(tool: string, shape: Record<string, z.ZodType>): z.ZodType {
  const names = Object.keys(shape);
  return z.strictObject(shape, {
    error: (issue) => {
      if (issue.code !== "unrecognized_keys") return undefined;
      const said = (issue as { keys?: string[] }).keys ?? [];
      const parts = said.map((key) => {
        const lower = key.toLowerCase().replace(/[-\s]/g, "_");
        const near = names
          .map((n) => ({ n, d: n.toLowerCase() === lower ? 0 : levenshtein(lower, n.toLowerCase(), 3) }))
          .filter((x) => x.d <= Math.max(1, Math.min(3, Math.floor(x.n.length / 2))))
          .sort((x, y) => x.d - y.d)[0];
        return `unknown argument "${key.slice(0, 60)}"${near ? ` (did you mean "${near.n}"?)` : ""}`;
      });
      return `${tool}: ${parts.join("; ")}. Arguments of ${tool}: ${names.join(", ") || "none"}.`;
    },
  });
}

/** Draws three_perf's trace lists when trace_limit is not given, per tier (the schema text says the same). */
export const TRACE_LIMIT: Record<Tier, number> = { cheap: 25, premium: 60 };

/** Characters of spec JSON per answer of three_model_spec. */
const SPEC_PAGE = 40_000;

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITES = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

export function createServer(options: ServerOptions = {}): McpServer {
  const tier: Tier = options.tier ?? "cheap";
  if (!Object.hasOwn(PROFILES, tier)) throw new Error(`tier must be cheap or premium, got "${tier}"`);
  const profile = PROFILES[tier];
  const base = resolve(options.root ?? process.cwd());
  const where = (p?: string): string => (!p ? base : isAbsolute(p) ? p : resolve(base, p));

  const enabled = enabledTools(options.tools);
  if (options.readOnly) for (const n of WRITE_ONLY_TOOLS) enabled.delete(n);
  const server = new McpServer({ name: "threesmith", title: "Threesmith", version: VERSION }, { instructions: `${options.lean ? `${LEAN_NOTE}\n` : ""}${renderInstructions(tier, enabled, options.readOnly === true)}` });

  // Registers a tool only when its set is enabled; a read-only server refuses the options that write.
  const register = server.registerTool.bind(server);
  // Lean mode keeps the tools here instead of in the tool list; `three` runs them.
  const leanTools = new Map<string, LeanTool>();
  const tool = ((name: string, config: never, cb: (args: Record<string, unknown>, extra: unknown) => unknown) => {
    if (!ALL_TOOLS.includes(name)) throw new Error(`${name} is in no tool set (src/mcp/toolsets.ts)`);
    if (!enabled.has(name)) return undefined;
    const run = async (args: Record<string, unknown>, extra: unknown) => {
      const why = options.readOnly ? readOnlyRefusal(name, args ?? {}) : undefined;
      if (why) return failure(why);
      // A turn for the event loop first (a ping or a cancellation that is waiting gets through), then the tool runs
      // with the request's signal: the page runners close their browser and the long loops stop when it aborts.
      const signal = (extra as { signal?: AbortSignal } | undefined)?.signal;
      await new Promise<void>((r) => setImmediate(r));
      if (signal?.aborted) return failure("cancelled by the client");
      return withSignal(signal, () => cb(args, extra));
    };
    const c = config as { title?: string; description?: string; inputSchema?: Record<string, z.ZodType> };
    if (options.lean) {
      leanTools.set(name, { name, title: c.title ?? name, description: c.description ?? "", shape: c.inputSchema ?? {}, run: run as never });
      return undefined;
    }
    // Strict: an argument the tool does not have is an error that names the nearest one, never silently dropped.
    const strict = { ...(config as object), inputSchema: strictInput(name, c.inputSchema ?? {}) };
    return register(name, strict as never, run as never);
  }) as typeof server.registerTool;

  const pathParam = z.string().optional().describe("Project folder, or a file or folder in it (default: the project).");
  const threeParam = z.string().optional().describe("three package folder, when not in node_modules.");
  const seedParam = z.number().int().min(0).max(2 ** 31).optional().describe("deterministic clock: seed for Math.random; time moves one fixed frame at a time, so runs repeat exactly");
  const dtParam = z.number().min(1).max(1000).optional().describe("deterministic clock: ms per frame (default 16.67); waits become frames");
  const clockOpts = (a: { seed?: number | undefined; fixed_dt?: number | undefined }) => ({ ...(a.seed !== undefined ? { seed: a.seed } : {}), ...(a.fixed_dt !== undefined ? { fixedDt: a.fixed_dt } : {}) });
  const detailParam = z.enum(["brief", "full"]).optional().describe(`brief (capped, short) or full (everything); default ${profile.detail}`);

  tool(
    "three_doctor",
    {
      title: "What is wrong, and in which order to fix it",
      description:
        "Start here in a three.js project you do not know, or when something is broken and you do not know where to begin. From the files alone (no browser): versions and imports, why the scene shows nothing, assets that will not load, removed APIs for the installed release, colour, performance and cleanup — grouped by cause, most urgent first, each with its fix and whether three_fix does it, then numbered next steps. For the page itself use three_check afterwards. Read-only.",
      inputSchema: { path: pathParam, three: threeParam, detail: detailParam },
      outputSchema: DoctorOutput,
      annotations: READ,
    },
    async ({ path, three, detail }) =>
      guard(() => {
        const t = triage(where(path), { ...(three ? { three } : {}) });
        return result(formatTriage(t, { detail: detail ?? profile.detail, hints: (rules) => lessonHintsForRules(rules).slice(0, 1) }), doctorData(t, profile.findings), false);
      }),
  );

  tool(
    "three_scan",
    {
      title: "Map the three.js project",
      description:
        "Map a three.js project from its files in one call: bundler and framework (Vite, Next, React Three Fiber, plain import map), installed three release vs package.json and @types/three, the libraries around it, pages and how they load three, every file that uses three with what it creates (renderer, cameras, lights, controls, loaders, composer) and where its animation loop is, renderer settings (tone mapping, colour space, shadows, pixel ratio) and the assets the code loads with problems. Call it once before your first edit. `detail` full adds imports per file, every asset problem and the glTF extensions of each model. Read-only.",
      inputSchema: { path: pathParam, detail: detailParam },
      annotations: READ,
    },
    async ({ path, detail }) => guard(() => text(formatProjectMap(scanProject(where(path)), detail ?? profile.detail))),
  );

  tool(
    "three_api",
    {
      title: "three.js API lookup",
      description:
        "Exact API of a three.js class, constant or member, read from the three version installed in the project (not from memory): constructor, properties, methods, deprecations and the right import path ('three' or 'three/addons/...'). Use it before writing or changing three.js code you are not sure about. Query: `Mesh`, `WebGLRenderer.setPixelRatio`, `OrbitControls`. Unknown names get did-you-mean suggestions. Read-only.",
      inputSchema: { query: z.string().describe("Class, Class.member or constant, e.g. WebGLRenderer.setSize"), inherited: z.boolean().optional().describe("also list inherited members"), full: z.boolean().optional().describe("full class description"), path: pathParam, three: threeParam },
      annotations: READ,
    },
    async ({ query, inherited, full, path, three }) =>
      guard(() => {
        const r = lookup(indexFor(where(path), three), query, { ...(inherited ? { inherited } : {}), ...(full || tier === "premium" ? { full: full ?? false } : {}) });
        if (r.found) return text(r.text);
        recordApiMiss(query, r.suggestions ?? []);
        const hint = apiHintFor(projectRootOf(where(path)), query);
        return text(hint ? `${r.text}\n${hint}` : r.text, true);
      }),
  );

  tool(
    "three_search",
    {
      title: "Search the three.js API",
      description: "Find three.js classes, constants or members by (part of a) name in the installed version, when you do not know the exact name; then call three_api on the best match. `members` also searches method and property names. Read-only.",
      inputSchema: { query: z.string(), members: z.boolean().optional(), limit: z.number().int().min(1).max(50).optional(), path: pathParam, three: threeParam },
      annotations: READ,
    },
    async ({ query, members, limit, path, three }) =>
      guard(() => {
        const index = indexFor(where(path), three);
        return text(formatSearch(index, search(index, query, { ...(members ? { members } : {}), limit: limit ?? (tier === "cheap" ? 10 : 25) })));
      }),
  );

  tool(
    "three_review",
    {
      title: "Review three.js code",
      description:
        "Scored static review (0-100) of the three.js code, pinned to the installed release: removed or renamed APIs, symbols that do not exist, code that renders nothing (no lights, shadows off, renderer not attached, never rendered), per-frame allocations, resize and dispose, colour management. One line per finding, `file:line severity [rule] message Fix: ...`, and the same as JSON. `code` + `file` reviews code before you save it. `only_new: true` in a fix loop: new findings in full, the ones you saw as a short line, and how many are fixed. `files` lists only findings in those files. Run it after every change and fix the errors first. It writes only its memory for only_new (.threesmith/review-last.json).",
      inputSchema: {
        path: pathParam,
        target: z.string().optional().describe("same as path (older name)"),
        code: z.string().optional().describe("unsaved source to review in place of `file` on disk"),
        file: z.string().optional().describe("path (relative to path) that `code` belongs to; required with code"),
        files: z.array(z.string()).optional().describe("only show findings in these files (relative paths)"),
        only_new: z.boolean().optional().describe("show only what changed since the last review (saves tokens in a fix loop)"),
        limit: z.number().int().min(1).max(200).optional(),
        disable: z.array(z.string()).optional().describe("rule ids to skip"),
        three: threeParam,
        detail: detailParam,
      },
      outputSchema: ReviewOutput,
      annotations: WRITES,
    },
    async ({ path, target: older, code, file, files, only_new, limit, disable, three, detail }) =>
      guard(async () => {
        if (code !== undefined && !file) return failure("Pass `file` (the path the code belongs to) together with `code`.");
        const target = where(path ?? older);
        const isDir = statSync(target).isDirectory();
        const root = isDir ? target : projectRootOf(target);
        const rel = (p: string) => relative(root, resolve(root, p)).split(sep).join("/");
        const focus = [...(files ?? []).map(rel), ...(file ? [rel(file)] : []), ...(!isDir ? [rel(target)] : [])];
        const raw = await reviewAsync({ path: root, ...(three ? { three } : {}), ...(disable ? { disable } : {}), ...(code !== undefined && file ? { overrides: { [rel(file)]: code } } : {}) }, breathe);
        const { review: r, learned } = applyFeedback(raw);
        const full = (detail ?? profile.detail) === "full";
        const cap = limit ?? profile.findings;
        let body: string;
        if (only_new) {
          const d = reviewDelta(root, r, { remember: code === undefined });
          const keep = (f: (typeof r.findings)[number]) => (!focus.length || focus.includes(f.file)) && (full || profile.infos || f.severity !== "info");
          body = [formatCompact(r, { headerOnly: true }), formatDelta({ ...d, fresh: d.fresh.filter(keep), open: d.open.filter(keep) }, { cap })].join("\n");
        } else {
          if (code === undefined) reviewDelta(root, r);
          body = formatCompact(r, { limit: cap, noInfos: !(full || profile.infos), focus });
        }
        const hints = lessonHintsForRules([...new Set(r.findings.filter((f) => f.severity !== "info").map((f) => f.rule))]);
        if (hints.length) body += `\n${hints.join("\n")}`;
        const note = formatLearned(learned);
        const shown = focus.length ? { ...r, findings: r.findings.filter((f) => focus.includes(f.file)) } : r;
        return result(note ? `${body}\n${note}` : body, reviewData(shown, cap, full || tier === "premium"), false);
      }),
  );

  tool(
    "three_types",
    {
      title: "Type-check a TypeScript three.js project",
      description:
        "Run the project's own TypeScript (`tsc --noEmit`) and return the type errors about three.js, each with the answer from the installed release: the member that does exist (did you mean), where a name is really exported from ('three' or 'three/addons/...'), removed paths, and a note when @types/three is a different release than three. `all: true` lists the other type errors too. Needs typescript and a tsconfig.json in the project; for JavaScript use three_review. Read-only (tsc runs with --noEmit).",
      inputSchema: { path: pathParam, all: z.boolean().optional(), limit: z.number().int().min(1).max(200).optional(), three: threeParam },
      annotations: READ,
    },
    async ({ path, all, limit, three }) =>
      guard(() => {
        const root = projectRootOf(where(path));
        let index;
        try {
          index = indexFor(root, three);
        } catch {
          index = undefined;
        }
        const note = scanProject(root).notes.find((n) => n.includes("@types/three"));
        const r = checkTypes(root, { ...(index ? { index } : {}) });
        return text(formatTypes(r, { ...(all ? { all } : {}), limit: limit ?? profile.findings * 2, ...(note ? { typesNote: note } : {}) }), r.ran && r.errors.some((e) => e.three));
      }),
  );

  tool(
    "three_fix",
    {
      title: "Apply mechanical three.js fixes",
      description:
        "Apply the review fixes that need no decision: renames with exactly the same meaning (BoxBufferGeometry -> BoxGeometry, THREE.Math -> MathUtils, applyMatrix -> applyMatrix4, three/examples/jsm -> three/addons, outputEncoding/encoding -> colorSpace, merged geometry utils) and a capped pixel ratio. Shows what it would change unless write is true; a write is one undoable step (three_undo). Run three_review afterwards; the rest needs a decision.",
      inputSchema: { path: pathParam, target: z.string().optional().describe("same as path (older name)"), write: z.boolean().optional(), only: z.array(z.string()).optional().describe("rule ids to fix"), rewrites: z.boolean().optional().describe("also apply the rewrites that change more than a name (render argument order, color.set(), the missing .js, TransformControls.getHelper()); the dry run lists them"), three: threeParam },
      annotations: WRITES,
    },
    async ({ path, target: older, write, only, rewrites, three }) =>
      guard(() => {
        const target = where(path ?? older);
        const r = fix({ path: target, ...(three ? { three } : {}), ...(only ? { only } : {}), ...(rewrites ? { rewrites } : {}) });
        if (!write || !r.total) return text(formatFix(r));
        const folder = statSync(target).isDirectory() ? target : join(target, "..");
        const root = projectRootOf(folder);
        const id = writeFiles(
          root,
          "three_fix",
          `${r.total} mechanical fix(es)`,
          r.files.map((f) => ({ file: relative(root, join(folder, f.file)), data: f.fixed })),
        );
        return text(`${formatFix({ ...r, written: true })}\nUndo with three_undo (journal #${id}).`);
      }),
  );

  tool(
    "three_migrate",
    {
      title: "Plan a three.js release upgrade",
      description:
        "Moving code from an older three release (r1xx) to the installed one, or to a given release: the breaking changes per release that apply to THIS code (renames, removed APIs, changed behaviour, changed look), each with file:line, a TO DO list for the hand work with the replacement checked against the installed API, the places three_fix renames, and what will look different (colour management, physical lights, PBR and AO changes). `from` auto reads CDN URLs, package.json, @types/three, the lockfile and git history. Data from the three.js migration guide, a source link per change. Read-only.",
      inputSchema: {
        path: pathParam,
        from: z.string().optional().describe("release the code was written for, e.g. r150 (default auto)"),
        to: z.string().optional().describe("release to move to, e.g. r188 (default: the installed one)"),
        files: z.array(z.string()).optional().describe("only these files, relative to the project"),
        webgpu: z.boolean().optional().describe("also the WebGPU readiness: blockers (GLSL materials, onBeforeCompile, EffectComposer, WebGL-only code), the steps, a score, and a TSL draft module per ShaderMaterial / onBeforeCompile"),
        write: z.boolean().optional().describe("make the exact rewrites (the three_fix renames and the migration's own) as one undoable step; default false shows the plan and what it would rewrite"),
        detail: detailParam,
        three: threeParam,
      },
      annotations: WRITES,
    },
    async ({ path, from, to, files, webgpu, write, detail, three }) =>
      guard(() => {
        const w = migrateWrite({ path: where(path), ...(from ? { from } : {}), ...(to ? { to } : {}), ...(files ? { files } : {}), ...(three ? { three } : {}), ...(webgpu ? { webgpu: true } : {}) });
        if (!write) return text(`${formatMigrate(w.plan, { detail: detail ?? profile.detail })}\n\n${formatMigrateWrite(w, false)}`);
        const id = w.total ? writeFiles(w.plan.root, "three_migrate", `migrate r${w.plan.from} -> r${w.plan.to}: ${w.total} rewrite(s)`, w.files.map((f) => ({ file: f.rootFile, data: f.data }))) : 0;
        return text(formatMigrateWrite(w, !!id, id || undefined));
      }),
  );

  tool(
    "three_rules",
    {
      title: "List the review rules",
      description: "Every three_review rule with its category, severity, release gating and fix. `query` filters by words in the id or title, `category` by category. Use it to understand a rule id or to pick ids for `disable`. Read-only.",
      inputSchema: { query: z.string().optional(), category: z.string().optional(), detail: detailParam },
      annotations: READ,
    },
    async ({ query, category, detail }) =>
      guard(() => {
        const q = query?.toLowerCase();
        const list = RULES.filter((r) => (!category || r.category === category) && (!q || `${r.id} ${r.title}`.toLowerCase().includes(q)));
        const full = (detail ?? profile.detail) === "full" || list.length <= 8;
        const out = [`${list.length} rule(s)${category ? ` in ${category}` : ""}:`];
        for (const r of list) {
          const gate = [r.introducedIn ? `from r${r.introducedIn}` : "", r.deprecatedIn ? `deprecated r${r.deprecatedIn}` : "", r.removedIn ? `removed r${r.removedIn}` : ""].filter(Boolean).join(", ");
          out.push(`${r.id} (${r.category}, ${r.severity}${gate ? `, ${gate}` : ""}): ${r.title}${full ? `. Fix: ${r.fix}` : ""}`);
        }
        return text(out.join("\n"), list.length === 0);
      }),
  );

  tool(
    "three_feedback",
    {
      title: "Mark a review finding as wrong or right",
      description:
        "Tell Threesmith that a review finding is a false alarm you verified (verdict wrong): it is hidden from later reviews on this machine, and a rule that is often wrong here gets a note. verdict right undoes that and counts the rule as useful. Stores only hashes and counters, never code, names or paths ($THREESMITH_HOME; THREESMITH_LEARN=0 turns learning off).",
      inputSchema: {
        file: z.string().describe("file of the finding (relative to path)"),
        line: z.number().int().min(1),
        rule: z.string().optional().describe("rule id; default: the finding on that line"),
        verdict: z.enum(["wrong", "right"]),
        path: pathParam,
      },
      annotations: WRITES,
    },
    async ({ file, line, rule, verdict, path }) =>
      guard(() => {
        const root = projectRootOf(where(path));
        const rel = relative(root, resolve(root, file)).split(sep).join("/");
        const r = review({ path: root });
        const hit = r.findings.find((f) => f.file === rel && f.line === line && (!rule || f.rule === rule));
        if (!hit) return failure(`No finding${rule ? ` [${rule}]` : ""} at ${rel}:${line} in the current review. Run three_review and pass the file and line it printed.`);
        const c = recordFeedback(hit, verdict);
        return text(`${verdict === "wrong" ? "Hidden from now on" : "Counted as right"}: ${formatFinding(hit, false)}\nrule ${c.rule}: marked wrong ${c.wrong}x, right ${c.right}x on this machine.`);
      }),
  );

  tool(
    "three_impact",
    {
      title: "What this change touches, and how to prove it",
      description:
        "Before you call a change done: the changed files (against git HEAD, another ref with `base`, or a `files` list), what each change touches in a three.js scene (the whole picture: colour space, tone mapping, pixel ratio, shadows, environment; lights, camera, materials, shaders, assets, the loop, disposal, input, post-processing, the three version, the build), the files that run the changed code through the import graph, the pages that end up running it, the kept scenarios and baselines that cover those pages, and the numbered checks that prove the change. `run: true` also reviews the changed files and runs the affected scenarios. Read-only.",
      inputSchema: {
        path: pathParam,
        base: z.string().optional().describe("git ref to compare with (default HEAD: the uncommitted work, new files included)"),
        files: z.array(z.string()).optional().describe("changed files (relative to the project) instead of git"),
        run: z.boolean().optional().describe("also review the changed files and run the affected scenarios"),
        detail: detailParam,
      },
      annotations: { ...READ, openWorldHint: true },
    },
    async ({ path, base, files, run, detail }) =>
      guard(async () => {
        const root = projectRootOf(where(path));
        const r = impact(root, { ...(base ? { base } : {}), ...(files ? { files } : {}) });
        const parts = [formatImpact(r, detail ?? profile.detail)];
        let failed = false;
        if (run && r.changed.length) {
          const code = r.changed.filter((c) => c.status !== "deleted").map((c) => c.file);
          const rv = review({ path: root });
          const mine = rv.findings.filter((f) => code.includes(f.file));
          failed ||= mine.some((f) => f.severity === "error");
          parts.push("", `Review of the changed files: ${mine.length ? "" : "no findings."}`, ...mine.slice(0, profile.findings).map((f) => formatFinding(f, tier === "premium")));
          for (const name of r.scenarios.slice(0, 10)) {
            const rs = await runScenarios(root, { name });
            failed ||= rs.some((x) => !x.ok);
            parts.push("", formatScenarios(rs, { brief: tier === "cheap" }));
          }
        }
        return text(parts.join("\n"), failed);
      }),
  );

  tool(
    "three_tsl",
    {
      title: "TSL: the node code in the files, the graph and the generated shader in the page",
      description:
        "Work on TSL (three.js shading language, node materials, WebGPURenderer). op outline (default, from the files): every Fn with its layout or inline, the uniforms, the node slots each material sets (colorNode, positionNode, ...), compute kernels, which renderer the project uses, and the review's TSL findings (JavaScript operators or if/?: on nodes, assign() outside Fn, wrong import paths, renamed TSL names, node materials under WebGLRenderer). op graph (in the page): the node graph each material really has, slot by slot, as an indented tree with ops, methods, names, uniform values and types. op shader (in the page): the WGSL or GLSL WebGPURenderer generated for an object, with `find` to jump to a uniform or variable name. Use outline before you edit TSL, graph when a node material looks wrong, shader when you need the generated code.",
      inputSchema: {
        op: z.enum(["outline", "graph", "shader"]).optional(),
        path: pathParam,
        target: z.string().optional().describe("page folder (with index.html) or dev server URL, for graph and shader"),
        entry: z.string().optional(),
        root: z.string().optional(),
        webgpu: z.boolean().optional().describe("try a real WebGPU adapter (default: WebGPURenderer's WebGL 2 fallback, which also builds TSL)"),
        wait: z.number().int().min(0).max(30000).optional(),
        object: z.string().optional().describe("object or material name (graph, shader)"),
        find: z.string().optional().describe("shader: only the lines with this text, 2 lines around"),
        stage: z.enum(["vertex", "fragment", "both"]).optional().describe("shader: default fragment"),
        depth: z.number().int().min(1).max(12).optional().describe("graph: depth (default 6)"),
        max_lines: z.number().int().min(10).max(600).optional(),
        detail: detailParam,
      },
      annotations: { ...READ, openWorldHint: true },
    },
    async (a) =>
      guard(async () => {
        const op = a.op ?? "outline";
        if (op === "outline") {
          const o = outline(projectRootOf(where(a.path)));
          return text(formatOutline(o, a.detail ?? profile.detail), o.findings.some((f) => f.severity === "error"));
        }
        if (!a.target) return failure(`op ${op} needs target (a folder with index.html or a dev server URL).`);
        const r = await live(op, {
          target: /^https?:/.test(a.target) ? a.target : where(a.target),
          ...(a.entry ? { entry: a.entry } : {}),
          ...(a.root ? { root: where(a.root) } : {}),
          ...(a.webgpu ? { webgpu: true } : {}),
          ...(a.wait !== undefined ? { wait: a.wait } : {}),
          ...(a.object ? { object: a.object } : {}),
          ...(a.find ? { find: a.find } : {}),
          ...(a.stage ? { stage: a.stage } : {}),
          ...(a.depth ? { depth: a.depth } : {}),
          ...(a.max_lines ? { maxLines: a.max_lines } : {}),
        });
        return text(r.text, !r.ok);
      }),
  );

  tool(
    "three_dream",
    {
      title: "Learn from past sessions on this machine",
      description:
        "Look back at what agents ran into here and get numbered proposals, each with its evidence: API names agents keep guessing (a project hint that the session start and three_api show), messages nothing explained (a draft lesson to finish with three_lesson_add), local lessons that misled or say the same thing (retire, merge), review rules that are often false alarms here, and tools whose writes keep being undone. No model, no network; only counters on this machine. Show the list to the user and pass `apply` with the numbers they approve: hints go through the journal (three_undo), lesson removals change the local lessons file.",
      inputSchema: {
        path: pathParam,
        apply: z.array(z.union([z.number().int().min(1), z.string()])).optional().describe("proposal numbers of the last list, or their keys, to apply"),
        all: z.boolean().optional().describe("also show proposals applied or set aside before"),
        detail: detailParam,
      },
      annotations: WRITES,
    },
    async ({ path, apply, all, detail }) =>
      guard(() => {
        const root = projectRootOf(where(path));
        if (apply?.length) {
          const r = applyDream(root, apply);
          return text(formatApply(r), r.unknown.length > 0 && !r.applied.length);
        }
        const r = dream({ ...(all ? { all } : {}) });
        markDreamed();
        return text(formatDream(r, detail ?? profile.detail));
      }),
  );

  tool(
    "three_undo",
    {
      title: "Undo Threesmith writes",
      description: "Undo the last Threesmith writes in the project (three_fix and other writes), newest first: files are put back as they were, new files removed. A file changed by hand since the write is left alone unless force is true. `list: true` only shows the journal.",
      inputSchema: { path: pathParam, steps: z.number().int().min(1).max(40).optional(), force: z.boolean().optional(), list: z.boolean().optional() },
      annotations: { ...WRITES, destructiveHint: true },
    },
    async ({ path, steps, force, list }) =>
      guard(() => {
        const root = projectRootOf(where(path));
        if (list) return text(formatJournal(readJournal(root)));
        return text(formatUndo(undoJournal(root, { ...(steps ? { steps } : {}), ...(force ? { force } : {}) })));
      }),
  );

  tool(
    "three_assets",
    {
      title: "Check the assets the code loads",
      description:
        "Resolve every model, texture, HDR/EXR, KTX2, sound, font and video path in the code like the dev server and a static host do (public/ served at /, the page's folder, the source file's folder, loader.setPath): missing files (a 404 that GLTFLoader reports as \"Unexpected token '<'\"), paths that only work on a case-insensitive disk (macOS/Windows) and break on Linux hosts, Draco/KTX2 decoder folders that are not there, glTF files using Draco, meshopt or KTX2 when the code never sets that decoder up, textures above 4096, big uncompressed models, and large asset files nothing refers to. Read-only.",
      inputSchema: { path: pathParam, limit: z.number().int().min(1).max(200).optional() },
      annotations: READ,
    },
    async ({ path, limit }) =>
      guard(() => {
        const root = projectRootOf(where(path));
        const r = checkAssets(root, collect(root).files);
        return text(formatAssets(r, { limit: limit ?? (tier === "cheap" ? 20 : 100) }), r.problems.some((p) => p.severity === "error"));
      }),
  );

  tool(
    "three_decoders",
    {
      title: "Wire up Draco, KTX2 and meshopt decoders",
      description:
        "What this project needs to load Draco, KTX2 (Basis) and meshopt glTF files, wired with the decoder files of the INSTALLED three (examples/jsm/libs), so they match the loaders: which models need which decoder (extensionsUsed/Required), how the code points each loader at its files (three's folder, a local folder, a CDN), whether the served files hash-match the installed three, and a CDN transcoder of another three release. write: true copies the files into the served folder (public/ with a bundler, else next to the page), adds the missing setup after `new GLTFLoader()` (setDRACOLoader / setKTX2Loader with detectSupport / setMeshoptDecoder, imports in the file's own style; drei: useGLTF.setDecoderPath) and pins CDN paths, as one undoable step. Default: a dry run.",
      inputSchema: {
        path: pathParam,
        model: z.string().optional().describe("only this .glb/.gltf (default: every model in the project)"),
        public_dir: z.string().optional().describe("the folder served at / (default: public/ when there is one or a bundler, else the page's folder)"),
        framework: z.enum(["auto", "vanilla", "r3f"]).optional().describe("vanilla GLTFLoader or React Three Fiber (drei useGLTF); default auto"),
        write: z.boolean().optional().describe("copy the files and patch the code as one undoable step; default false shows what it would do"),
        three: threeParam,
      },
      annotations: WRITES,
    },
    async ({ path, model, public_dir, framework, write, three }) =>
      guard(() => {
        const plan = planDecoders({ path: where(path), ...(model ? { model } : {}), ...(public_dir ? { publicDir: public_dir } : {}), ...(framework ? { framework } : {}), ...(three ? { three } : {}) });
        const files = decoderWrites(plan);
        if (!write || !files.length) return text(formatDecoders(plan), decodersBroken(plan) && !write);
        const id = writeFiles(plan.root, "three_decoders", `decoders: ${plan.copies.length} file(s) copied, ${plan.patches.length} file(s) patched`, files);
        return text(formatDecoders(plan, { written: true, journal: id }));
      }),
  );

  tool(
    "three_gltf",
    {
      title: "Validate or optimise a glTF model",
      description:
        "op validate: the Khronos glTF-Validator report of a .glb/.gltf (errors, warnings, the JSON pointer of each). op optimize: gltf-transform dedup, prune and weld, with optional Draco or meshopt compression and meshoptimizer simplification; reports the measured size and triangles before and after and validates the output. Textures: `texture_max` and `texture_pot` resize, `textures: webp` re-encodes in headless Chromium (no image library), `ktx2-etc1s`/`ktx2-uastc` with a toktx or basisu binary on PATH (reported as skipped without one), EXT_texture_webp / KHR_texture_basisu written (`texture_fallback` keeps a PNG/JPEG source); per texture the file bytes and estimated GPU memory before and after. A dry run unless write: true, which saves the new file (default <name>.optimized.glb; the input stays) as one undoable step. gltf-validator and @gltf-transform/* (with draco3dgltf, meshoptimizer) are optional packages: when one is missing the answer says what to install.",
      inputSchema: {
        op: z.enum(["validate", "optimize"]),
        file: z.string().describe(".glb or .gltf, relative to path"),
        compress: z.enum(["none", "draco", "meshopt"]).optional().describe("optimize: geometry compression (default none)"),
        simplify: z.number().gt(0).lt(1).optional().describe("optimize: keep about this share of the triangles, e.g. 0.5"),
        out: z.string().optional().describe("optimize: output file, relative to path (default <name>.optimized.glb)"),
        write: z.boolean().optional().describe("optimize: save the output; default false only reports"),
        path: pathParam,
        textures: z.enum(["keep", "webp", "ktx2-etc1s", "ktx2-uastc"]).optional().describe("optimize: re-encode the textures (default keep). webp needs Chromium (playwright-core); ktx2 needs toktx or basisu on PATH"),
        texture_max: z.number().int().min(1).max(16384).optional().describe("optimize: largest texture side in pixels; larger ones are scaled down"),
        texture_pot: z.boolean().optional().describe("optimize: round texture sides to a power of two"),
        texture_quality: z.number().min(0.01).max(1).optional().describe("optimize: WebP/JPEG quality (default 0.85; 1 = lossless WebP)"),
        texture_fallback: z.boolean().optional().describe("optimize: keep a PNG or JPEG as the core source next to WebP/KTX2, for loaders without the extension (larger file)"),
      },
      annotations: WRITES,
    },
    async ({ op, file, compress, simplify, out, write, path, textures, texture_max, texture_pot, texture_quality, texture_fallback }) =>
      guard(async () => {
        const base = where(path);
        const root = projectRootOf(base);
        const full = resolve(statSync(base).isDirectory() ? base : dirname(base), file);
        if (op === "validate") {
          const r = await validateGltf(full);
          return text(formatValidation({ ...r, file: relative(root, full) || file }, { limit: tier === "cheap" ? 15 : 60 }), r.errors > 0);
        }
        const tex = { ...(textures ? { format: textures } : {}), ...(texture_max ? { maxSize: texture_max } : {}), ...(texture_pot ? { powerOfTwo: true } : {}), ...(texture_quality !== undefined ? { quality: texture_quality } : {}), ...(texture_fallback ? { fallback: true } : {}) };
        const r = await optimizeGltf(full, { ...(compress ? { compress } : {}), ...(simplify !== undefined ? { simplify } : {}), ...(out ? { out: resolve(root, out) } : {}), ...(Object.keys(tex).length ? { textures: tex } : {}) });
        if (!write) return text(formatOptimize(r, { root }));
        const id = writeFiles(root, "three_gltf", `optimize ${relative(root, full)} -> ${relative(root, r.out)}`, [{ file: relative(root, r.out), data: r.data }]);
        return text(formatOptimize(r, { root, written: true, journal: id }));
      }),
  );

  const stepSchema = z
    .array(
      z.union([
        z.object({ type: z.literal("wait"), ms: z.number().int().min(0).max(30000) }),
        z.object({ type: z.literal("click"), selector: z.string().optional(), x: z.number().optional(), y: z.number().optional() }),
        z.object({ type: z.literal("press"), key: z.string() }),
        z.object({ type: z.literal("drag"), from: z.tuple([z.number(), z.number()]), to: z.tuple([z.number(), z.number()]) }),
        z.object({ type: z.literal("wheel"), deltaY: z.number() }),
        z.object({ type: z.literal("wait-for"), selector: z.string(), timeout: z.number().int().optional() }),
      ]),
    )
    .optional()
    .describe("Interactions before the screenshot: click (selector or x,y), press (key), drag, wheel, wait, wait-for.");
  const targetParam = z.string().describe("Folder with the page (index.html), or the http(s) URL of a running dev server.");

  tool(
    "three_check",
    {
      title: "Run a three.js page headless",
      description:
        "Open the page in headless Chromium (software WebGL 2) and report what a user would see go wrong: console and page errors (each with its likely cause and fix; shader errors point at your file and line), failed requests, no canvas or WebGL context, lost context, blank frames, the three revision, and a screenshot. `baseline` compares with an approved screenshot (created on first run) and reports the changed share with a diff image. `steps` interact first. When the frame is blank it also inspects the scene. Run it before you call a change done. `shaders: true` runs no page: it compiles every ShaderMaterial and RawShaderMaterial string found in the source (target: the project folder or one file) with the installed three's prefix and chunks, and maps each compile or link error to your file:line.",
      inputSchema: {
        target: targetParam,
        entry: z.string().optional().describe("HTML file in the folder (default index.html)"),
        root: z.string().optional().describe("Folder to serve when the page needs files above its own folder (for example ../node_modules)."),
        wait: z.number().int().min(0).max(30000).optional().describe("Milliseconds to let the scene run (default 2000)."),
        width: z.number().int().optional(),
        height: z.number().int().optional(),
        baseline: z.string().optional().describe("Baseline name; created on first run."),
        update_baseline: z.boolean().optional(),
        tolerance: z.number().min(0).max(1).optional(),
        webgpu: z.boolean().optional(),
        inspect: z.boolean().optional().describe("Also read the live scene graph and say why objects are not visible (done anyway when the frame is blank)."),
        steps: stepSchema,
        ignore: z.array(z.string()).optional().describe("console messages containing this text are ignored"),
        screenshot: z.boolean().optional().describe("return the screenshot image (default true)"),
        seed: seedParam,
        fixed_dt: dtParam,
        a11y: z.boolean().optional().describe("Also check canvas accessibility: text alternative, motion under prefers-reduced-motion, keyboard reach. Never fails the check."),
        shaders: z.boolean().optional().describe("compile the ShaderMaterial strings in the source instead of opening the page (target: project folder or a source file)"),
      },
      outputSchema: CheckOutput,
      annotations: { ...WRITES, openWorldHint: true },
    },
    async (a) =>
      guard(async () => {
        if (a.shaders) {
          if (/^https?:/.test(a.target)) return failure("shaders: true reads the source files: pass the project folder (or a file) as target, not a URL.");
          const sr = await compileShaders({ path: where(a.target) });
          return result(formatShaders(sr, { limit: tier === "cheap" ? 12 : 40 }), shaderData(sr, profile.findings));
        }
        const r = await check({
          target: /^https?:/.test(a.target) ? a.target : where(a.target),
          ...(a.entry ? { entry: a.entry } : {}),
          ...(a.root ? { root: where(a.root) } : {}),
          ...(a.wait !== undefined ? { wait: a.wait } : {}),
          ...(a.width ? { width: a.width } : {}),
          ...(a.height ? { height: a.height } : {}),
          ...(a.baseline ? { baseline: a.baseline } : {}),
          ...(a.update_baseline ? { updateBaseline: true } : {}),
          ...(a.tolerance !== undefined ? { tolerance: a.tolerance } : {}),
          ...(a.webgpu ? { webgpu: true } : {}),
          ...(a.inspect ? { inspect: true } : {}),
          ...(a.steps ? { steps: parseSteps(JSON.stringify(a.steps)) } : {}),
          ...(a.ignore ? { ignore: a.ignore } : {}),
          ...(a.a11y ? { a11y: true } : {}),
          ...clockOpts(a),
        });
        const extra: Content[] = [];
        if (r.screenshot && a.screenshot !== false) extra.push({ type: "image", data: readFileSync(r.screenshot).toString("base64"), mimeType: "image/png" });
        const hints = lessonHintsForMessages(r.issues.filter((i) => i.severity === "error").map((i) => i.detail ?? i.message));
        return result(hints.length ? `${formatCheck(r)}\n${hints.join("\n")}` : formatCheck(r), checkData(r, profile.findings), !r.ok, extra);
      }),
  );

  tool(
    "three_inspect",
    {
      title: "Inspect the live three.js scene",
      description:
        "Open the page headless and read the running scene through three's devtools hook: the scene graph (types, names, positions, geometry, materials, lights), the camera, renderer stats (draw calls, triangles, geometries, textures) and whether GPU memory keeps growing. Diagnoses why objects are not visible: no lights, camera inside or pointed away, behind the camera, beyond far, zero scale, NaN positions, invisible materials, wrong layers, stretched aspect, shadows switched off. Use it when a scene is black, empty or wrong, before guessing.",
      inputSchema: {
        target: targetParam,
        entry: z.string().optional(),
        root: z.string().optional(),
        wait: z.number().int().min(0).max(30000).optional(),
        leak_ms: z.number().int().min(0).max(30000).optional().describe("Sample GPU memory this many ms apart (default 1500, 0 = off)."),
        max_nodes: z.number().int().min(1).max(400).optional(),
        steps: stepSchema,
      },
      annotations: { ...WRITES, openWorldHint: true },
    },
    async (a) =>
      guard(async () => {
        const r = await check({
          target: /^https?:/.test(a.target) ? a.target : where(a.target),
          inspect: true,
          ...(a.entry ? { entry: a.entry } : {}),
          ...(a.root ? { root: where(a.root) } : {}),
          ...(a.wait !== undefined ? { wait: a.wait } : {}),
          ...(a.leak_ms !== undefined ? { leakMs: a.leak_ms } : {}),
          ...(a.steps ? { steps: parseSteps(JSON.stringify(a.steps)) } : {}),
        });
        const problems = r.issues.filter((i) => i.kind !== "scene");
        const parts = [r.scene ? formatScene(r.scene, { maxNodes: a.max_nodes ?? (tier === "cheap" ? 40 : 120) }) : "No scene report."];
        if (problems.length) parts.push("", formatCheck({ ...r, issues: problems, scene: undefined } as typeof r));
        const content: Content[] = [{ type: "text", text: parts.join("\n") }];
        if (r.screenshot) content.push({ type: "image", data: readFileSync(r.screenshot).toString("base64"), mimeType: "image/png" });
        return { content };
      }),
  );

  const playStep = z
    .array(z.record(z.string(), z.unknown()))
    .optional()
    .describe(
      'Steps in order: {"type":"click","selector":"#start"} or {x,y}, {"type":"press","key":"Space"}, {"type":"hold","key":"ArrowRight","ms":300}, {"type":"drag","from":[x,y],"to":[x,y]}, {"type":"wheel","deltaY":200}, {"type":"wait","ms":500}, {"type":"wait-for","selector":"canvas"}, {"type":"frames","n":10}, {"type":"eval","js":"app.start()"}, {"type":"until","js":"$(\'ball\').position.y < 0","timeout":5000}.',
    );
  const pageOpts = (a: { target: string; entry?: string | undefined; root?: string | undefined; width?: number | undefined; height?: number | undefined; webgpu?: boolean | undefined; ignore?: string[] | undefined }): PageOptions => ({
    target: /^https?:/.test(a.target) ? a.target : where(a.target),
    ...(a.entry ? { entry: a.entry } : {}),
    ...(a.root ? { root: where(a.root) } : {}),
    ...(a.width ? { width: a.width } : {}),
    ...(a.height ? { height: a.height } : {}),
    ...(a.webgpu ? { webgpu: true } : {}),
    ...(a.ignore ? { ignore: a.ignore } : {}),
  });
  const pageParams = {
    target: targetParam,
    entry: z.string().optional(),
    root: z.string().optional().describe("folder to serve when the page needs files above its own folder"),
    width: z.number().int().optional(),
    height: z.number().int().optional(),
    webgpu: z.boolean().optional(),
    ignore: z.array(z.string()).optional(),
  };
  /** Writes through the journal, so three_undo can take it back. */
  const journalWriter = (tool: string, summary: string) => (absPath: string, data: string) => {
    const root = projectRootOf(dirname(absPath));
    writeFiles(root, tool, summary, [{ file: relative(root, absPath), data }]);
  };
  const claimParam = z
    .array(z.union([z.string(), z.object({ js: z.string(), at: z.union([z.enum(["end", "any", "always"]), z.number()]).optional() })]))
    .optional()
    .describe('Claims about the scene: "$(\'player\').position.y > 1 @ end", "any: $(\'door\').rotation.y > 1", "always: info.render.calls < 200", "x @ step 2", or {js, at}.');

  tool(
    "three_play",
    {
      title: "Run steps and watch the scene",
      description:
        "Prove that a change does what it should. Open the page headless, run steps (click, press, hold, drag, wheel, wait, frames, eval, until) and read `watch` expressions in the live scene after every frame and step, with `scene`, `camera`, `renderer`, `info` (renderer.info), `$('name')` and `$$('Type')` in scope (window globals such as `app` work too). `expect` claims are judged at the end, at any moment or at every frame, each pass or fail with its value, time, frame and step. Watched values come back only where they changed. Also page and console errors with explanations, and a screenshot. When it passes, keep it with three_scenario op save.",
      inputSchema: {
        ...pageParams,
        wait: z.number().int().min(0).max(30000).optional().describe("ms to let the scene run before the first step (default 1000)"),
        steps: playStep,
        watch: z.array(z.string()).optional().describe("JS expressions to follow, e.g. $('player').position, info.render.calls"),
        expect: claimParam,
        sample_ms: z.number().int().min(16).max(5000).optional(),
        screenshot: z.boolean().optional(),
        seed: seedParam,
        fixed_dt: dtParam,
      },
      annotations: { ...WRITES, openWorldHint: true },
    },
    async (a) =>
      guard(async () => {
        const r = await play({
          ...pageOpts(a),
          ...(a.wait !== undefined ? { wait: a.wait } : {}),
          ...(a.steps ? { steps: parsePlaySteps(a.steps) } : {}),
          ...(a.watch ? { watch: a.watch } : {}),
          ...(a.expect ? { expect: a.expect } : {}),
          ...(a.sample_ms ? { sampleMs: a.sample_ms } : {}),
          ...clockOpts(a),
        });
        const content: Content[] = [{ type: "text", text: formatPlay(r) }];
        if (r.screenshot && a.screenshot !== false && tier === "premium") content.push({ type: "image", data: readFileSync(r.screenshot).toString("base64"), mimeType: "image/png" });
        return { content, ...(r.ok ? {} : { isError: true }) };
      }),
  );

  tool(
    "three_scenario",
    {
      title: "Keep and run regression scenarios",
      description:
        "Regression tests made from three_play runs, kept in the project as .threesmith/scenarios/<name>.json (commit them; threesmith ci runs them and writes JUnit). op save runs the play once more with the same arguments and keeps it only when it passes (undoable with three_undo); op list shows the kept ones; op run runs one (name) or all, with every failing claim, its value and frame.",
      inputSchema: {
        op: z.enum(["save", "list", "run"]),
        name: z.string().optional().describe("scenario name (letters, digits, - and _); for run: exact or part of the name"),
        path: pathParam,
        overwrite: z.boolean().optional(),
        target: targetParam.optional(),
        entry: z.string().optional(),
        root: z.string().optional(),
        width: z.number().int().optional(),
        height: z.number().int().optional(),
        wait: z.number().int().min(0).max(30000).optional(),
        steps: playStep,
        watch: z.array(z.string()).optional(),
        expect: claimParam,
        seed: seedParam,
        fixed_dt: dtParam,
      },
      annotations: { ...WRITES, openWorldHint: true },
    },
    async (a) =>
      guard(async () => {
        const project = projectRootOf(where(a.path ?? (a.target && !/^https?:/.test(a.target) ? a.target : undefined)));
        if (a.op === "list") {
          const list = loadScenarios(project);
          return text(list.length ? list.map((s) => `${s.scenario.name} (${s.file}): ${s.scenario.steps.length} step(s), ${s.scenario.expect.length} claim(s)`).join("\n") : "No scenarios yet. Save a passing three_play run with op save.");
        }
        if (a.op === "run") {
          const rs = await runScenarios(project, { ...(a.name ? { name: a.name } : {}) });
          return text(rs.length ? formatScenarios(rs, { brief: tier === "cheap" }) : "No scenarios to run.", rs.some((r) => !r.ok));
        }
        if (!a.name || !a.target) return failure("op save needs name and target (and the steps, watch and expect of the play run).");
        if (!a.expect?.length) return failure("op save needs at least one expect claim: a scenario without claims proves nothing.");
        const opts: PlayOptions = {
          ...pageOpts({ ...a, target: a.target }),
          ...(a.wait !== undefined ? { wait: a.wait } : {}),
          ...(a.steps ? { steps: parsePlaySteps(a.steps) } : {}),
          ...(a.watch ? { watch: a.watch } : {}),
          expect: a.expect,
          ...clockOpts(a),
        };
        const r = await saveScenario(project, a.name, opts, { write: journalWriter("three_scenario", `save scenario ${a.name}`), ...(a.overwrite ? { overwrite: true } : {}) });
        return text(r.saved ? `saved ${r.file}: it passed (${r.result.claims.length} claim(s)). threesmith ci runs it.` : `not saved: ${r.reason}\n${formatPlay(r.result)}`, !r.saved);
      }),
  );

  tool(
    "three_look",
    {
      title: "The frame as text: what is in view, how big, cut, hidden, too dark",
      description:
        "See the picture without looking at it (and check what you see, as numbers). Open the page headless, let it run (after optional steps) and measure the frame with the scene's own renderer, by rendering with and without each object: mean luma and the share of near-black and near-white pixels, how much is background, and per object (named objects, or the meshes in them) the share of the frame it really shows, where it is (top left .. centre .. bottom right), whether the frame edge cuts it, how much of it is hidden and by which object. Verdicts name what is wrong (nothing visible, too dark, blown out, tiny, mostly hidden). `expect` claims are judged on the same numbers: \"car visible >= 5%\", \"car in view\", \"car centered\", \"car not cut\", \"car not hidden\", \"frame not dark\", \"frame not bright\", \"background <= 70%\". Use it after a change to the camera, lights, materials or layout, and for agents that cannot see pictures.",
      inputSchema: {
        ...pageParams,
        wait: z.number().int().min(0).max(30000).optional(),
        steps: playStep,
        expect: z.array(z.string()).optional().describe('claims: "car visible >= 5%", "car centered", "car not cut", "car not hidden", "frame not dark"'),
        size: z.number().int().min(64).max(320).optional().describe("width of the measuring frame in pixels (default 160)"),
        max_objects: z.number().int().min(1).max(80).optional().describe("objects to measure at most (default 40, the largest first)"),
        annotate: z.boolean().optional().describe("also return the frame with a numbered box and the name of each visible object (the same numbers as the text)"),
        overdraw: z.union([z.boolean(), z.number().int().min(1).max(254)]).optional().describe('also count the surfaces on each pixel with an additive pass: layers per pixel (average, max), the share of the frame above N layers (true: N = 4, or give N) and the objects that fill the most pixels; claims "overdraw avg <= 2.5", "overdraw max <= 12", "overdraw over <= 20%"'),
        seed: seedParam,
        fixed_dt: dtParam,
      },
      annotations: { ...READ, idempotentHint: false, openWorldHint: true },
    },
    async (a) =>
      guard(async () => {
        const r = await look({
          ...pageOpts(a),
          ...clockOpts(a),
          ...(a.wait !== undefined ? { wait: a.wait } : {}),
          ...(a.steps ? { steps: parsePlaySteps(a.steps) } : {}),
          ...(a.expect ? { expect: a.expect } : {}),
          ...(a.size ? { size: a.size } : {}),
          ...(a.max_objects ? { maxObjects: a.max_objects } : {}),
          ...(a.annotate ? { annotate: true } : {}),
          ...(a.overdraw !== undefined && a.overdraw !== false ? { overdraw: a.overdraw } : {}),
        });
        const t = formatLook(r, { maxObjects: tier === "cheap" ? 12 : 40 });
        return { content: [{ type: "text" as const, text: t }, ...(r.image ? [{ type: "image" as const, data: r.image.toString("base64"), mimeType: "image/png" }] : [])], ...(r.ok ? {} : { isError: true }) };
      }),
  );

  tool(
    "three_layout",
    {
      title: "Is the world built right: floating, sunk, cutting through, z-fighting, wrong size; layout claims",
      description:
        "After you place, move or scale objects. Opens the page headless, reads every object's world-space triangles and finds: objects that float above or are sunk into what is under them, surfaces that cut through each other, surfaces in one plane that z-fight, a size far from the real thing its name says (\"Tree\" 0.09 tall), and metal or unlit objects that render black. Each finding names the objects and the move that fixes it. `expect` claims pass or fail with what was measured and a fix: \"Crate on Table\", \"Lamp above|below|left of|right of|in front of|behind|inside|near|touches Bench\", \"Robot faces camera\", \"Car upright\", \"Car grounded\", \"Car real size\", \"Tree height 4..12\", \"count Tree* >= 3\", plus three_look's \"car visible >= 5%\". `spec`: a JSON file with expect, allow, checks, tolerance and steps, for CI. Read-only.",
      inputSchema: {
        ...pageParams,
        wait: z.number().int().min(0).max(30000).optional(),
        steps: playStep,
        expect: z.array(z.string().max(300)).max(200).optional().describe(`claims: ${CLAIM_SHAPES.slice(0, 6).join("; ")}; ... (glob names like Tree* apply to every match)`),
        spec: z.string().optional().describe("JSON spec file (relative to the project): {expect, allow, checks, tolerance, wait, steps, seed, entry, root}; arguments given here win"),
        allow: z.array(z.string().max(200)).max(100).optional().describe("object names or globs the automatic checks leave alone (a drone that flies, clouds)"),
        checks: z.array(z.enum(AUTO_CHECKS as unknown as [LayoutRule, ...LayoutRule[]])).optional().describe(`automatic checks to run (default all): ${AUTO_CHECKS.join(", ")}`),
        auto: z.boolean().optional().describe("false: judge only the claims (default true)"),
        tolerance: z.number().min(0).max(1e6).optional().describe("distance in scene units that still counts as touching (0 or left out: 0.1% of the scene's size)"),
        max_objects: z.number().int().min(1).max(200).optional().describe("objects to check at most (default 60, the largest first)"),
        limit: z.number().int().min(1).max(200).optional().describe("findings in the answer at most (default 20 cheap, 60 premium)"),
        seed: seedParam,
        fixed_dt: dtParam,
      },
      outputSchema: LayoutOutput,
      annotations: { ...READ, idempotentHint: false, openWorldHint: true },
    },
    async (a) =>
      guard(async () => {
        let spec: LayoutSpec = {};
        if (a.spec) {
          // a spec is a .json file inside the project (also after following links)
          const file = where(a.spec);
          if (!/\.json$/i.test(file)) return failure(`spec must be a .json file: ${a.spec}`);
          // confinement first, so the answer does not say whether a file outside the project exists
          const outside = (root: string, x: string): boolean => {
            const inside = relative(root, x);
            return inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside);
          };
          if (outside(base, resolve(file))) return failure(`spec must be inside the project (${base}): ${a.spec}`);
          let real: string;
          try {
            real = realpathSync(file);
          } catch {
            return failure(`spec not found: ${a.spec}`);
          }
          if (outside(realpathSync(base), real)) return failure(`spec must be inside the project (${base}): ${a.spec}`);
          // open once and look at the open file, not the path
          let text: string;
          const fd = openSync(real, "r");
          try {
            const st = fstatSync(fd);
            if (!st.isFile()) return failure(`spec not found: ${a.spec}`);
            if (st.size > 1_000_000) return failure(`spec is larger than 1 MB: ${a.spec}`);
            text = readFileSync(fd, "utf8");
          } finally {
            closeSync(fd);
          }
          try {
            spec = parseLayoutSpec(text, a.spec);
            if (spec.root) spec.root = resolve(dirname(file), spec.root);
          } catch (e) {
            if (e instanceof LayoutSpecError) return failure(e.message);
            throw e;
          }
        }
        // 0 is the default (0.1% of the scene's size), also when it is the argument and the spec has a value
        const tolerance = a.tolerance || spec.tolerance;
        const r = await layout({
          ...pageOpts({ ...a, entry: a.entry ?? spec.entry, root: a.root ?? spec.root, width: a.width ?? spec.width, height: a.height ?? spec.height }),
          ...clockOpts({ seed: a.seed ?? spec.seed, fixed_dt: a.fixed_dt }),
          ...(a.wait !== undefined ? { wait: a.wait } : spec.wait !== undefined ? { wait: spec.wait } : {}),
          ...(a.steps ? { steps: parsePlaySteps(a.steps) } : spec.steps ? { steps: spec.steps } : {}),
          expect: [...(spec.expect ?? []), ...(a.expect ?? [])],
          allow: [...(spec.allow ?? []), ...(a.allow ?? [])],
          ...(a.checks ?? spec.checks ? { checks: a.checks ?? spec.checks } : {}),
          ...(a.auto === false ? { auto: false } : {}),
          ...(tolerance ? { tolerance } : {}),
          ...(a.max_objects ?? spec.maxObjects ? { maxObjects: a.max_objects ?? spec.maxObjects } : {}),
        });
        const cap = a.limit ?? (tier === "cheap" ? 20 : 60);
        return result(formatLayout(r, { maxObjects: tier === "cheap" ? 12 : 40, maxFindings: cap }), layoutData(r, cap));
      }),
  );

  tool(
    "three_capture",
    {
      title: "Frames of the page, 1/fps apart, with a contact sheet and a video",
      description:
        "Record the page as frames exactly 1/fps apart on the deterministic clock (time and Math.random are virtual, so a slow software renderer still gives smooth, repeatable frames), after optional steps. Returns a contact sheet of the motion in one picture, the change from frame to frame (a scene that does not move, a frame that pops: a model that appears, a camera cut, a reset), the frames as PNG in .threesmith/capture/<name>/, and an .mp4 when ffmpeg is installed (video: true), else the ffmpeg command. Use it to check an animation, a camera move or a transition, and to make a clip for a trailer or a README.",
      inputSchema: {
        ...pageParams,
        fps: z.number().int().min(1).max(60).optional().describe("frames per second (default 30)"),
        seconds: z.number().min(0.1).max(20).optional().describe("length (default 2)"),
        wait: z.number().int().min(0).max(30000).optional(),
        steps: playStep,
        name: z.string().optional().describe("capture folder name (default capture)"),
        video: z.boolean().optional().describe("encode an .mp4 with ffmpeg when it is installed"),
        sheet: z.number().int().min(1).max(24).optional().describe("pictures on the contact sheet (default 12)"),
        seed: seedParam,
      },
      annotations: { ...WRITES, openWorldHint: true },
    },
    async (a) =>
      guard(async () => {
        const r = await capture({
          ...pageOpts(a),
          ...(a.fps ? { fps: a.fps } : {}),
          ...(a.seconds ? { seconds: a.seconds } : {}),
          ...(a.wait !== undefined ? { wait: a.wait } : {}),
          ...(a.steps ? { steps: parsePlaySteps(a.steps) } : {}),
          ...(a.name ? { name: a.name } : {}),
          ...(a.video ? { video: true } : {}),
          ...(a.sheet ? { sheet: a.sheet } : {}),
          ...(a.seed !== undefined ? { seed: a.seed } : {}),
        });
        return { content: [{ type: "text" as const, text: formatCapture(r) }, ...(r.sheet ? [{ type: "image" as const, data: r.sheet.toString("base64"), mimeType: "image/png" }] : [])], ...(r.ok ? {} : { isError: true }) };
      }),
  );

  tool(
    "three_perf",
    {
      title: "Measure frames, draw calls and GPU resources",
      description:
        "Measure a page for some seconds (after optional steps): draw calls and triangles per frame, shader programs, geometries and textures (exact, the same on every GPU), JS heap, and frame-time percentiles with the slowest frames and their cause (shader compile, GPU upload, draw calls, JS). Checks `budget` and compares with the last run of the same name (kept in .threesmith/perf/). Frame times come from software rendering: use them before/after on the same machine, not as real fps. Measure before and after every performance change. `load: true` adds the load (first non-blank frame, shader compile waits, long tasks, bytes per asset type); `trace: true` lists the draw calls of one frame instead.",
      inputSchema: {
        ...pageParams,
        wait: z.number().int().min(0).max(30000).optional(),
        steps: playStep,
        seconds: z.number().min(0.5).max(60).optional().describe("how long to measure (default 5)"),
        budget: z
          .strictObject({
            frameMs: z.number().optional(), calls: z.number().optional(), triangles: z.number().optional(), textures: z.number().optional(), geometries: z.number().optional(), programs: z.number().optional(),
            firstFrameMs: z.number().optional(), longTaskMs: z.number().optional(), blockingMs: z.number().optional(), shaderMs: z.number().optional(), loadKb: z.number().optional(), scriptKb: z.number().optional(), modelKb: z.number().optional(), textureKb: z.number().optional(), requests: z.number().optional(),
          })
          .optional()
          .describe("limits: frameMs (p95), calls and triangles (max per frame), textures, geometries, programs; load limits (they turn load on): firstFrameMs, longTaskMs (longest), blockingMs (over 50 ms per task, summed), shaderMs (waited on compiles), loadKb, scriptKb, modelKb, textureKb, requests"),
        name: z.string().optional().describe("name of the measurement for the comparison (default: the entry file)"),
        save: z.boolean().optional().describe("keep this run for the next comparison (default true)"),
        load: z.boolean().optional().describe("also measure the load: ms to the first non-blank frame, waits on shader compiles, long tasks, bytes per asset type (model, texture, script, wasm)"),
        trace: z.boolean().optional().describe("instead of measuring: the draw calls of one frame in order (three object, material, program, triangles, target, GL state set before it), with hints: same geometry + material (instance), one material on many geometries (merge), program ping-pong, redundant state calls"),
        trace_offset: z.number().int().min(0).optional().describe("trace: first draw to list (default 0)"),
        trace_limit: z.number().int().min(1).max(200).optional().describe(`trace: draws to list (default ${TRACE_LIMIT.cheap} on the cheap tier, ${TRACE_LIMIT.premium} on premium)`),
      },
      annotations: { ...WRITES, openWorldHint: true },
    },
    async (a) =>
      guard(async () => {
        if (a.trace) {
          const t = await trace({ ...pageOpts(a), ...(a.wait !== undefined ? { wait: a.wait } : {}), ...(a.steps ? { steps: parsePlaySteps(a.steps) } : {}), ...(a.trace_offset !== undefined ? { offset: a.trace_offset } : {}), limit: a.trace_limit ?? TRACE_LIMIT[tier] });
          return text(formatTrace(t), !t.ok);
        }
        const both = splitBudget(a.budget);
        const r = await perf({
          ...pageOpts(a),
          ...(a.wait !== undefined ? { wait: a.wait } : {}),
          ...(a.steps ? { steps: parsePlaySteps(a.steps) } : {}),
          ...(a.seconds ? { seconds: a.seconds } : {}),
          ...(Object.keys(both.rest).length ? { budget: both.rest as PerfBudget } : {}),
          ...(Object.keys(both.load).length ? { loadBudget: both.load } : {}),
          ...(a.load ? { load: true } : {}),
          ...(a.name ? { name: a.name } : {}),
          ...(a.save === false || options.readOnly ? { save: false } : {}),
        });
        return text(formatPerf(r), !r.ok);
      }),
  );

  tool(
    "three_device",
    {
      title: "Run the page as on a phone or a low-end device",
      description: `Open the page as on a device profile (${Object.keys(DEVICE_PROFILES).join(", ")}, or a .json file with your own): its viewport, pixel ratio, touch and a CPU slow-down, with the WebGL limits clamped to the profile (MAX_TEXTURE_SIZE, renderbuffer, viewport). Reports textures uploaded over the limit (black on such a device), textures three had to resize, texture memory against the profile budget, an uncapped pixel ratio (setPixelRatio(devicePixelRatio) at DPR 3), a page without a viewport meta, and frame and script times under the slow-down. lose_context loses and restores the WebGL context and checks the scene comes back. Profiles are presets to test against, not real devices; frame times come from software rendering: compare runs on one machine. Read-only.`,
      inputSchema: {
        target: targetParam,
        entry: z.string().optional(),
        root: z.string().optional().describe("folder to serve when the page needs files above its own folder"),
        ignore: z.array(z.string()).optional(),
        profile: z.string().optional().describe(`${Object.keys(DEVICE_PROFILES).join(", ")} (default phone), or a .json profile (fields: width, height, deviceScaleFactor, isMobile, hasTouch, cpuThrottle, maxTextureSize, maxRenderbufferSize, textureMb, maxPixelRatio, extends)`),
        wait: z.number().int().min(0).max(30000).optional(),
        seconds: z.number().min(0.5).max(60).optional().describe("how long to measure frames (default 3)"),
        budget: z.strictObject({ frameMs: z.number().optional(), textureMb: z.number().optional() }).optional().describe("frameMs (p95 under the slow-down), textureMb (default: the profile's)"),
        lose_context: z.boolean().optional().describe("lose the WebGL context (as a phone does after backgrounding), restore it, and check the scene comes back: draws again, not blank, the same picture for a still scene"),
      },
      annotations: { ...READ, openWorldHint: true },
    },
    async (a) =>
      guard(async () => {
        const r = await device({
          ...pageOpts(a),
          ...(a.profile ? { profile: /\.json$/i.test(a.profile) ? where(a.profile) : a.profile } : {}),
          ...(a.wait !== undefined ? { wait: a.wait } : {}),
          ...(a.seconds ? { seconds: a.seconds } : {}),
          ...(a.budget ? { budget: a.budget } : {}),
          ...(a.lose_context ? { loseContext: true } : {}),
        });
        return text(formatDevice(r), !r.ok);
      }),
  );

  tool(
    "three_compare",
    {
      title: "Run the page on two three.js releases and compare",
      description:
        "Run the same page headless on two three.js releases (the installed one and `with`: r186, 0.186.1, next, previous, latest, or a folder with a three package; fetched once from npm into $THREESMITH_HOME/three, node_modules is not changed) with the deterministic clock, and compare by meaning: new and gone console errors and warnings, objects lost, hidden or resized, renderer.info, and the pixels with the luminance per object on screen. Each change carries the migration entry that explains it; one that no entry explains is flagged as a probable regression. `bisect` (\"r160..r188\", or a comma list of releases or folders) halves over the releases to the first one where the page changes (until: break counts only new errors and lost objects; `expect` claims as in three_play: the first release where a claim fails). Needs a page that loads three through an import map, node_modules/three, a CDN three@x URL or a copied build file, not a bundle.",
      inputSchema: {
        ...pageParams,
        with: z.string().optional().describe("the release to compare with: r186, 0.186.1, next, previous, latest, or a folder with a three package (needed without bisect)"),
        bisect: z.string().optional().describe("a range, r160..r188, or a comma list of releases or folders: the first release where the page changes, breaks, or a claim fails"),
        until: z.enum(["change", "break"]).optional().describe("with bisect: what counts as bad without expect (default change)"),
        expect: z.array(z.string()).optional().describe("with bisect: claims as in three_play (\"window.x === 1 @ end\"); bad = a claim fails"),
        base: z.string().optional().describe("the release of the first run (default installed)"),
        wait: z.number().int().min(0).max(30000).optional().describe("ms (frames under the clock) before the capture, default 1500"),
        steps: playStep,
        seed: seedParam,
        fixed_dt: dtParam,
        tolerance: z.number().min(0).max(1).optional().describe("share of changed pixels that counts as a change (default 0.005)"),
      },
      annotations: { ...WRITES, openWorldHint: true },
    },
    async (a) =>
      guard(async () => {
        const spec = (s: string) => (/[\\/]/.test(s) ? where(s) : s);
        const shared = {
          ...pageOpts(a),
          ...(a.wait !== undefined ? { wait: a.wait } : {}),
          ...(a.steps ? { steps: parsePlaySteps(a.steps) } : {}),
          ...(a.seed !== undefined ? { seed: a.seed } : {}),
          ...(a.fixed_dt !== undefined ? { fixedDt: a.fixed_dt } : {}),
          ...(a.tolerance !== undefined ? { tolerance: a.tolerance } : {}),
        };
        if (a.bisect) {
          const b = await bisect({ ...shared, range: a.bisect.split(",").map((x) => (x.includes("..") ? x : spec(x.trim()))).join(","), ...(a.until ? { until: a.until } : {}), ...(a.expect?.length ? { expect: a.expect } : {}) });
          return text(formatBisect(b), !b.ok);
        }
        if (!a.with) throw new Error("three_compare needs `with` (the release to compare with), or `bisect` (a range)");
        const r = await compare({
          ...pageOpts(a),
          with: spec(a.with),
          ...(a.base ? { base: spec(a.base) } : {}),
          ...(a.wait !== undefined ? { wait: a.wait } : {}),
          ...(a.steps ? { steps: parsePlaySteps(a.steps) } : {}),
          ...(a.seed !== undefined ? { seed: a.seed } : {}),
          ...(a.fixed_dt !== undefined ? { fixedDt: a.fixed_dt } : {}),
          ...(a.tolerance !== undefined ? { tolerance: a.tolerance } : {}),
        });
        return text(formatCompare(r), !r.ok);
      }),
  );

  tool(
    "three_leaks",
    {
      title: "Find what grows per cycle",
      description:
        "Repeat a `cycle` of steps (open and close a level, add and remove objects: e.g. {\"type\":\"eval\",\"js\":\"app.load(); app.unload()\"}) several times with garbage collection after each, and report what grows per cycle: GPU geometries, textures and programs, scene objects, scenes still alive, JS heap, and the resources that reached the GPU and were never disposed, by type (SphereGeometry, MeshStandardMaterial, Texture robot.png). Fails over the budget (default: no growth). Run it again after the fix to show 0 per cycle.",
      inputSchema: {
        ...pageParams,
        wait: z.number().int().min(0).max(30000).optional(),
        setup: playStep,
        cycle: z.array(z.record(z.string(), z.unknown())).min(1).describe("the steps of one cycle (same step types as three_play)"),
        cycles: z.number().int().min(2).max(50).optional().describe("default 5"),
        warmup_cycles: z.number().int().min(0).max(10).optional().describe("cycles not counted (default 1)"),
        budget: z
          .strictObject({ geometries: z.number().optional(), textures: z.number().optional(), programs: z.number().optional(), objects: z.number().optional(), scenes: z.number().optional(), undisposed: z.number().optional(), heapKb: z.number().optional() })
          .optional()
          .describe("growth allowed per cycle"),
      },
      annotations: { ...WRITES, openWorldHint: true },
    },
    async (a) =>
      guard(async () => {
        const r = await leaks({
          ...pageOpts(a),
          cycle: parsePlaySteps(a.cycle),
          ...(a.setup ? { setup: parsePlaySteps(a.setup) } : {}),
          ...(a.wait !== undefined ? { wait: a.wait } : {}),
          ...(a.cycles ? { cycles: a.cycles } : {}),
          ...(a.warmup_cycles !== undefined ? { warmupCycles: a.warmup_cycles } : {}),
          ...(a.budget ? { budget: a.budget as LeakBudget } : {}),
        });
        return text(formatLeaks(r), !r.ok);
      }),
  );

  tool(
    "three_build",
    {
      title: "Build and check what will be deployed",
      description:
        "Run the project's own build script (npm/pnpm/yarn/bun run build; this runs the project's code), then check the output folder: how many copies of three are bundled and its size (per addon, with source maps), what the source imports from three with file:line (an `import * as THREE` that escapes and blocks tree-shaking, 'three' next to 'three/webgpu', a second three install), assets the bundle or a .gltf refers to that are missing or differ in case, root-absolute URLs that break under a sub-path host such as GitHub Pages (with the base to set), Draco/KTX2 decoder files, then open the built page headless (served under its base). `build: false` checks the output that is already there. Use it before you call a page ready to deploy.",
      inputSchema: {
        path: pathParam,
        script: z.string().optional().describe("package.json script (default build)"),
        out_dir: z.string().optional().describe("output folder (default from the bundler config, else dist, build or out)"),
        base: z.string().optional().describe('deploy base, e.g. "/repo/" for GitHub Pages (default from the config)'),
        build: z.boolean().optional().describe("false: do not build, check the existing output"),
        check: z.boolean().optional().describe("false: skip the headless check of the built page"),
        timeout_s: z.number().int().min(10).max(1800).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (a) =>
      guard(async () => {
        const r = await buildCheck({
          project: projectRootOf(where(a.path)),
          ...(a.script ? { script: a.script } : {}),
          ...(a.out_dir ? { outDir: a.out_dir } : {}),
          ...(a.base ? { base: a.base } : {}),
          ...(a.build === false ? { run: false as const } : {}),
          ...(a.check === false ? { check: false as const } : {}),
          ...(a.timeout_s ? { timeoutMs: a.timeout_s * 1000 } : {}),
        });
        return text(formatBuild(r), !r.ok);
      }),
  );

  const fileParam = z.string().describe(".glb or .gltf file (relative to the project)");

  tool(
    "three_model_brief",
    {
      title: "One page before you build a model",
      description:
        "Start here before you make a 3D model for a three.js scene: what the thing is (English or Dutch, typos and descriptions work), the nearest ready-made kind to start from, its parts and real size, the rules and usual mistakes, the order of tools and a spec cheat sheet. glTF and three.js agree: +Y up, metres, the model's front is +Z. Read-only.",
      inputSchema: { what: z.string().describe("the thing, e.g. 'fire truck', 'oak tree', 'zeilboot'") },
      annotations: READ,
    },
    async ({ what }) => guard(() => text(briefFor(what).text)),
  );

  tool(
    "three_model_identify",
    {
      title: "What a thing is",
      description:
        "What a thing is, for building or checking a model of it: the family, the parts that must exist and how they move (pivots of wheels, doors, rotors), a typical size with its source, variants, and the usual mistakes. English or Dutch names and descriptions work. Read-only.",
      inputSchema: { what: z.string() },
      annotations: READ,
    },
    async ({ what }) => guard(() => text(formatIdentify(identify(what), archetypeLibrary()))),
  );

  tool(
    "three_model_spec",
    {
      title: "The model spec format and the ready-made kinds",
      description:
        "The JSON model spec that three_model_build reads (a tree of named parts: box, cylinder, ellipsoid, lathe, loft, extrude, roof, tube, with expressions, mirror, repeat, bevels and textured materials), an example, and the names of the ready-made kinds. `kind` gives one kind's parameters; with `spec: true` its whole spec as JSON to edit, in pages. Read-only.",
      inputSchema: {
        kind: z.string().optional().describe("a kind: its parameters; with spec: true its whole spec as JSON"),
        short: z.boolean().optional().describe("cheat sheet only"),
        spec: z.boolean().optional().describe("with kind: the whole spec as JSON, in pages (a spec is 5 to 200 KB)"),
        page: z.number().int().min(1).max(100).optional().describe("with spec: which page (default 1)"),
      },
      annotations: READ,
    },
    async ({ kind, short, spec, page }) =>
      guard(() => {
        if (kind && spec) {
          const json = JSON.stringify(recipeSpec(kind));
          const pages = Math.max(1, Math.ceil(json.length / SPEC_PAGE));
          const n = page ?? 1;
          if (n > pages) return failure(`the spec of ${kind} has ${pages} page(s)`);
          const head = pages > 1 ? `spec of ${kind}: ${json.length.toLocaleString("en-US")} characters of JSON, page ${n} of ${pages}${n < pages ? ` (page: ${n + 1} continues; join the pages before parsing)` : " (the last)"}\n` : "";
          return text(`${head}${json.slice((n - 1) * SPEC_PAGE, n * SPEC_PAGE)}`);
        }
        if (kind) {
          const params = formatKinds(kind).trimEnd();
          let size = "";
          try {
            size = `\nIts spec is ${Math.ceil(JSON.stringify(recipeSpec(kind)).length / 1024)} KB of JSON: spec: true returns it (in pages) when you want to edit it; to build it, three_model_build {kind, params} is enough.`;
          } catch (e) {
            if (!params) throw e; // not a kind at all: the error lists the known ones
            size = "\nA generator without a spec: build it with three_model_build {kind, params}.";
          }
          return text(`${params || kind}${size}`);
        }
        const names = kindNames();
        const kindsLine = `Kinds (${names.length}; three_model_spec {kind} gives the parameters of one):\n${names.join(", ")}`;
        return text(short || tier === "cheap" ? `${SPEC_CHEAT}\n\n${kindsLine}` : `${SPEC_HELP}\n\nExample:\n${JSON.stringify(EXAMPLE_SPEC, null, 1)}\n\n${kindsLine}`);
      }),
  );

  tool(
    "three_model_build",
    {
      title: "Build a .glb from a kind or a spec",
      description:
        "Make a clean .glb without Blender: a ready-made `kind` (car, tree, house, boat, aircraft, terrain, ... see three_model_spec) or one of the 1000 library assets by id (furniture/dining-chair-oak-ladder, see three_model_library) with `params`, or your own `spec`. Deterministic (the same request gives the same bytes), a node per part with UVs and normals, unique node names as GLTFLoader shows them. Writes `out` in the project (undoable with three_undo) and returns the size, triangles and the lint. Look at it with three_model_view afterwards.",
      inputSchema: {
        kind: z.string().optional(),
        spec: z.unknown().optional().describe("a full model spec (JSON object)"),
        params: z.record(z.string(), z.unknown()).optional(),
        seed: z.number().int().optional(),
        textures: z.boolean().optional().describe("false: plain colours instead of texture maps (smaller)"),
        out: z.string().describe("where to write the .glb, e.g. public/models/car.glb"),
        path: pathParam,
      },
      annotations: WRITES,
    },
    async (a) =>
      guard(() => {
        const r = buildModel({
          ...(a.kind ? { kind: a.kind } : {}),
          ...(a.spec !== undefined ? { spec: typeof a.spec === "string" ? JSON.parse(a.spec) : a.spec } : {}),
          ...(a.params ? { params: a.params } : {}),
          ...(a.seed !== undefined ? { seed: a.seed } : {}),
          ...(a.textures === false ? { textures: false } : {}),
        });
        const root = projectRootOf(where(a.path));
        const file = relative(root, resolve(root, a.out));
        if (!isGlbOut(file)) return failure("out must end in .glb");
        const id = writeFiles(root, "three_model_build", `build ${r.name}`, [{ file, data: r.glb }]);
        return text(`wrote ${file} (journal #${id}): ${r.summary}\n${formatModelReport(r.report, tier === "premium" ? "full" : "brief")}\nLoad it: (await new GLTFLoader().loadAsync('${file.replace(/^public\//, "/")}')).scene`, r.report.categories.some((c) => c.errors > 0));
      }),
  );

  tool(
    "three_model_view",
    {
      title: "See a model as text",
      description:
        "Draw a .glb as text for agents that cannot see pictures: front, side and top views made of letters (one letter per part), a table of the parts with sizes, and the parts that do not touch the rest (a wheel without an axle, a roof above its house). Use it after every build to check shape, proportions and that everything is attached. `render: true` adds a turntable picture drawn by the project's three.js: `views` around the model on one contact sheet, fixed lighting, size-capped. Read-only.",
      inputSchema: {
        file: fileParam,
        only: z.enum(["front", "side", "top"]).optional(),
        width: z.number().int().min(20).max(160).optional(),
        path: pathParam,
        render: z.boolean().optional().describe("Also return a turntable picture (needs Chromium and three installed in the project)."),
        views: z.number().int().min(RENDER_LIMITS.views[0]).max(RENDER_LIMITS.views[1]).optional().describe("With render: views around the model (default 8)."),
        size: z.number().int().min(RENDER_LIMITS.size[0]).max(RENDER_LIMITS.size[1]).optional().describe("With render: pixels per view (default 200)."),
        elevation: z.number().min(RENDER_LIMITS.elevation[0]).max(RENDER_LIMITS.elevation[1]).optional().describe("With render: camera height above the horizon in degrees (default 20)."),
      },
      annotations: READ,
    },
    async ({ file, only, width, path, render, views, size, elevation }) =>
      guard(async () => {
        const model = resolve(projectRootOf(where(path)), file);
        const view = viewModel(model, { ...(only ? { only } : {}), ...(width ? { width } : {}) });
        if (!render) return text(view);
        let r: Awaited<ReturnType<typeof renderModel>>;
        try {
          r = await renderModel(model, { size: size ?? 200, ...(views ? { views } : {}), ...(elevation !== undefined ? { elevation } : {}), maxBytes: 1_000_000 });
        } catch (e) {
          return text(`${view}\n\nmodel render failed: ${(e as Error).message}`, true);
        }
        const content: Content[] = [{ type: "text", text: `${view}\n\n${formatRender(r)}` }];
        if (r.sheet) content.push({ type: "image", data: r.sheet.toString("base64"), mimeType: "image/png" });
        return { content, ...(r.ok ? {} : { isError: true }) };
      }),
  );

  tool(
    "three_model_lint",
    {
      title: "Score a model for three.js",
      description:
        "Score a .glb or .gltf for the web: geometry (normals, winding, degenerate triangles), materials, performance (triangles, draw calls, texture memory against web budgets), loading (extensions three.js does not support, decoders needed), size and origin; with `archetype` (an id or a name such as 'car' or 'helikopter') also whether it is what it should be: parts, pivots, wheel axes, size, direction. Read-only.",
      inputSchema: {
        file: fileParam,
        archetype: z.string().optional(),
        max_triangles: z.number().int().optional(),
        max_draw_calls: z.number().int().optional(),
        detail: detailParam,
        path: pathParam,
      },
      annotations: READ,
    },
    async (a) =>
      guard(() => {
        const r = lintModelFile(resolve(projectRootOf(where(a.path)), a.file), {
          ...(a.archetype ? { archetype: a.archetype } : {}),
          ...(a.max_triangles ? { maxTriangles: a.max_triangles } : {}),
          ...(a.max_draw_calls ? { maxDrawCalls: a.max_draw_calls } : {}),
        });
        return text(formatLint(r, a.detail ?? profile.detail), r.failed);
      }),
  );

  tool(
    "three_model_inspect",
    {
      title: "What is in a model, and how three.js loads it",
      description:
        "What is in a .glb or .gltf without loading it in a browser: nodes, meshes, triangles, materials, textures with sizes, animations, skins, size in metres, glTF extensions, a draw-call estimate, and which loaders and decoders three.js needs for it (DRACOLoader, MeshoptDecoder, KTX2Loader) with the code to set them up. It also checks the project's code sets those decoders up. Read-only.",
      inputSchema: { file: fileParam, detail: detailParam, path: pathParam },
      annotations: READ,
    },
    async ({ file, detail, path }) =>
      guard(() => {
        const root = projectRootOf(where(path));
        const info = inspectModel(resolve(root, file));
        const problems = checkModelSetup(modelNeeds(info), collect(root).files.filter((f) => f.usesThree || /GLTFLoader|useGLTF/.test(f.text)).map((f) => f.text));
        return text(`${formatModelInfo(info, detail ?? profile.detail)}\n${formatModelNeeds(modelNeeds(info))}${problems.length ? `\n${formatSetupProblems(problems)}` : ""}`, problems.length > 0);
      }),
  );

  tool(
    "three_model_library",
    {
      title: "Asset library: a thousand ready-made base models",
      description:
        "Search the asset library: 1000 ready-made base recipes (furniture, street furniture, storage and industrial props, nature, buildings, vehicles, props), each a model spec with parameters that builds a clean, lint-checked .glb. With nothing: an overview per category and family. With `query` (English or Dutch words, e.g. 'oak chair', 'rode bank', 'pine tree') and/or filters: matching assets, one line each. With `id` (e.g. furniture/dining-chair-oak-ladder): what it is, its parameters, materials and parts; with `spec: true` the full spec JSON to copy, change and pass to three_model_build as `spec`. Build one as is with three_model_build `kind: <id>` and `params`. Start here before writing a spec from scratch. Read-only.",
      inputSchema: {
        query: z.string().optional().describe("words to search for, English or Dutch"),
        id: z.string().optional().describe("an asset id to show, e.g. furniture/dining-chair-oak-ladder"),
        category: z.string().optional().describe("only this category: furniture, street, storage, nature, buildings, vehicles or props"),
        family: z.string().optional().describe("only this family, e.g. dining-chair"),
        archetype: z.string().optional().describe("only assets of this archetype or below it, e.g. prop.chair"),
        limit: z.number().int().min(1).max(200).optional().describe("at most this many results (default 30)"),
        spec: z.boolean().optional().describe("with `id`: return the full spec JSON"),
      },
      annotations: READ,
    },
    async ({ query, id, category, family, archetype, limit, spec }) =>
      guard(() => {
        if (id !== undefined) {
          const asset = getAsset(id);
          if (!asset) return failure(`no library asset "${id}"; search with \`query\` (ids look like furniture/dining-chair-oak-ladder)`);
          return text(spec ? `${JSON.stringify(asset.spec, null, 2)}\n` : formatAsset(asset));
        }
        if (spec) return failure("`spec: true` needs an `id`");
        if (!query && !category && !family && !archetype) return text(formatOverview(libraryOverview(), loadAssetLibrary().size));
        const all = searchAssets({ ...(query ? { text: query } : {}), ...(category ? { category } : {}), ...(family ? { family } : {}), ...(archetype ? { archetype } : {}) });
        return text(formatAssetList(all.slice(0, limit ?? 30), all.length));
      }),
  );

  tool(
    "three_model_code",
    {
      title: "Code that loads a model, with its parts, materials and animations",
      description:
        "Write the code that loads a .glb/.gltf the right way for the installed three: style vanilla (default) gives an ES module (typescript: true for .ts with the part and clip names as types) that sets up the decoders the file needs (Draco, meshopt, KTX2), loads it and returns its parts by their name in the file, its materials, one action per animation, and dispose(); style r3f gives a React Three Fiber component like gltfjsx: the node tree as JSX (name, geometry, material, position, quaternion, scale per node) when the file allows it, else one <primitive> of a SkeletonUtils clone (skinned, morph targets, several primitives per mesh), with useAnimations and useGLTF.preload. The URL is worked out from the file's place under public/. The code is reviewed before it is shown. `out` + write: true saves it (undoable).",
      inputSchema: {
        file: fileParam,
        style: z.enum(["vanilla", "r3f"]).optional(),
        typescript: z.boolean().optional(),
        url: z.string().optional().describe("URL the page loads the model from (default: from its place under public/)"),
        name: z.string().optional().describe("name of the function or component"),
        out: z.string().optional().describe("file to write (relative to the project), with write: true"),
        write: z.boolean().optional(),
        path: pathParam,
      },
      annotations: WRITES,
    },
    async (a) =>
      guard(() => {
        const root = projectRootOf(where(a.path));
        const r = modelCode(resolve(root, a.file), { root, publicDir: publicDirOf(root), ...(a.style ? { style: a.style } : {}), ...(a.typescript ? { typescript: true } : {}), ...(a.url ? { url: a.url } : {}), ...(a.name ? { name: a.name } : {}) });
        const target = a.out ?? join(dirname(a.file).replace(/(^|[\\/])public$/, "$1src"), r.file);
        const rv = review({ path: root, overrides: { [relative(root, resolve(root, target)).split(sep).join("/")]: r.code } });
        const mine = rv.findings.filter((f) => f.file === relative(root, resolve(root, target)).split(sep).join("/") && f.severity === "error");
        let written: string | undefined;
        if (a.write) {
          writeFiles(root, "three_model_code", `model code ${r.name}`, [{ file: relative(root, resolve(root, target)), data: r.code }]);
          written = relative(root, resolve(root, target));
        }
        const note = mine.length ? `\nReview errors in the generated code (report them): ${mine.map((f) => `[${f.rule}] ${f.message}`).join("; ")}` : "\nThe review finds no errors in this code.";
        return text(`${formatModelCode(r, written)}${note}${a.write ? "" : `\nTo save it: out "${target}" and write: true.`}`);
      }),
  );

  tool(
    "three_session",
    {
      title: "Keep a three.js page running between calls",
      description:
        "Start a headless page that stays open between tool calls (op start), or attach to your own running Chrome with cdp (its real GPU and state; every live tool then works on it), so a scene that takes long to load or a state that is hard to reach is loaded once; three_page then looks at it and drives it. op status lists the open pages, op stop closes one. It stops by itself after 10 minutes without calls. Several pages can run side by side under different names (default main).",
      inputSchema: {
        op: z.enum(["start", "stop", "status"]),
        name: z.string().optional().describe("name of the page (default main)"),
        target: targetParam.optional(),
        entry: z.string().optional(),
        root: z.string().optional().describe("folder to serve when the page needs files above its own folder"),
        width: z.number().int().optional(),
        height: z.number().int().optional(),
        wait: z.number().int().min(0).max(30000).optional().describe("ms to let the scene run after load (default 1500)"),
        webgpu: z.boolean().optional(),
        cdp: z.string().optional().describe("attach to your own running Chrome instead (real GPU, extensions, sign-ins): its DevTools endpoint, e.g. http://127.0.0.1:9222 (start Chrome with --remote-debugging-port=9222 and a separate --user-data-dir)"),
        match: z.string().optional().describe("with cdp: part of the URL of the tab to attach to (default: target); that tab is reloaded once to install the hooks"),
        project: z.string().optional().describe("project folder of a page served by a dev server or attached (for three_tune op save)"),
      },
      annotations: { ...WRITES, openWorldHint: true },
    },
    async (a) =>
      guard(async () => {
        const name = a.name ?? "main";
        if (a.op === "status") {
          const list = listSessions();
          return text(list.length ? list.map((s) => `${s.name}: ${s.url} (${s.minutes} min${s.attached ? ", attached to your browser" : ""})`).join("\n") : "No live pages. Start one with op start.");
        }
        if (a.op === "stop") return text((await stopSession(name)) ? `stopped ${name}` : `no live page named ${name}`);
        if (!a.target && !(a.cdp && a.match)) return failure("op start needs target (a folder with index.html or a dev server URL), or cdp with match.");
        const r = await startSession(
          {
            target: a.cdp ? (a.target ?? "") : /^https?:/.test(a.target!) ? a.target! : where(a.target!),
            ...(a.entry ? { entry: a.entry } : {}),
            ...(a.root ? { root: where(a.root) } : {}),
            ...(a.width ? { width: a.width } : {}),
            ...(a.height ? { height: a.height } : {}),
            ...(a.wait !== undefined ? { wait: a.wait } : {}),
            ...(a.webgpu ? { webgpu: true } : {}),
            ...(a.cdp ? { cdp: a.cdp } : {}),
            ...(a.match ? { match: a.match } : {}),
            ...(a.project ? { project: where(a.project) } : {}),
          },
          name,
        );
        const lines = [
          `${r.attached ? `attached ${r.name} to your browser${r.reloaded ? " (the tab was reloaded once to install the hooks)" : " (a new tab)"}` : r.replaced ? `restarted ${r.name}` : `started ${r.name}`}: ${r.url}, three ${r.threeRevision ? `r${r.threeRevision}` : "not seen"}, ${r.canvases} canvas, ${r.frames} render call(s), ${r.objects} object(s) in the scene`,
          "Next: three_page op eval (js with scene, camera, renderer, $('name')), op steps, op frames, op until, op screenshot, op inspect.",
        ];
        const errors = formatErrors(r.errors);
        if (errors) lines.push(errors);
        return text(lines.join("\n"), r.errors.some((e) => e.kind !== "console-warn"));
      }),
  );

  tool(
    "three_page",
    {
      title: "Look at and drive the live page",
      description:
        "Work with the page three_session started, without reloading it. op eval runs JS in the page and returns the value as compact JSON (vectors as [x,y,z], colours as hex, objects as type/name/position); in scope: `scene`, `camera`, `renderer` (the last ones rendered), `$('name')` (getObjectByName), `$$('Type')` and `THREE` when global; one expression is returned, statements need `return`. op steps runs interactions; frames waits n animation frames; until waits for a JS expression to be true; screenshot returns the picture; inspect reads the scene graph and why objects are not visible; look measures the frame as text (as three_look); textures lists every texture with slot, size, colour space, GPU memory and mistakes; diff compares the scene with the last diff; reload loads edited files (state starts over); errors lists the errors so far. Every answer ends with the new console and page errors.",
      inputSchema: {
        op: z.enum(["eval", "steps", "frames", "until", "screenshot", "inspect", "look", "textures", "diff", "reload", "errors"]),
        name: z.string().optional(),
        js: z.string().optional().describe("for eval and until, e.g. $('player').position or scene.children.length"),
        steps: stepSchema,
        n: z.number().int().min(1).max(600).optional().describe("frames to wait"),
        timeout: z.number().int().min(0).max(60000).optional().describe("ms for until (default 5000)"),
        max_nodes: z.number().int().min(1).max(400).optional(),
        expect: z.array(z.string()).optional().describe("for look: claims about the frame, as in three_look"),
        annotate: z.boolean().optional().describe("for look: also return the frame with numbered boxes and names"),
      },
      annotations: { ...WRITES, openWorldHint: true },
    },
    async (a) =>
      guard(async () => {
        let op: PageOp;
        if (a.op === "eval" || a.op === "until") {
          if (!a.js) return failure(`op ${a.op} needs js.`);
          op = a.op === "eval" ? { op: "eval", js: a.js } : { op: "until", js: a.js, ...(a.timeout !== undefined ? { timeout: a.timeout } : {}) };
        } else if (a.op === "steps") {
          if (!a.steps?.length) return failure("op steps needs steps.");
          op = { op: "steps", steps: parseSteps(JSON.stringify(a.steps)) };
        } else if (a.op === "frames") op = { op: "frames", n: a.n ?? 1 };
        else if (a.op === "inspect") op = { op: "inspect", ...(a.max_nodes ? { maxNodes: a.max_nodes } : {}) };
        else if (a.op === "textures" || a.op === "diff") op = { op: a.op };
        else if (a.op === "look") op = { op: "look", ...(a.expect ? { expect: a.expect } : {}), ...(a.annotate ? { annotate: true } : {}) };
        else op = { op: a.op };
        const r = await pageOp(op, a.name ?? "main");
        const errors = formatErrors(r.errors);
        const content: Content[] = [{ type: "text", text: errors ? `${r.text}\n${errors}` : r.text }];
        if (r.image) content.push({ type: "image", data: r.image.toString("base64"), mimeType: "image/png" });
        return { content, ...(r.ok ? {} : { isError: true }) };
      }),
  );

  tool(
    "three_tune",
    {
      title: "Tune values in the live page, then write them into the code",
      description:
        "Change values in the page three_session keeps running and see the result at once, without a reload, then keep them in the code. op set: object (a name from .name, or camera, renderer, scene, fog), prop (intensity, color, position, rotation, scale, fov, toneMappingExposure, material.roughness, material.color, ...), value (a number, true/false, a colour '#ff8800' or 0xff8800, or [x, y, z]); the camera's projection and the material are updated for you. op list shows the tweaks, op reset puts the old values back. op save finds where each value is set in the source (an assignment, a set() call, a constructor argument such as DirectionalLight(color, intensity) or PerspectiveCamera(fov, ...), a material option) and shows the change (dry run); write: true writes it as one undoable step, and a value the code never sets gets one new line after the object is made. Then three_page op reload and three_look.",
      inputSchema: {
        op: z.enum(["set", "list", "save", "reset"]),
        name: z.string().optional().describe("live page name (default main)"),
        object: z.string().optional().describe("object name, or camera, renderer, scene, fog"),
        prop: z.string().optional().describe("property path: intensity, color, position, position.y, material.roughness, fov, toneMappingExposure"),
        value: z.union([z.number(), z.boolean(), z.string(), z.array(z.number())]).optional(),
        path: z.string().optional().describe("project folder for save (default: the folder the live page runs from)"),
        write: z.boolean().optional().describe("save: write the changes (default: dry run)"),
      },
      annotations: { ...WRITES, openWorldHint: true },
    },
    async (a) =>
      guard(async () => {
        const name = a.name ?? "main";
        if (a.op === "list") return text(formatTweaks(tweaksOf(name)));
        if (a.op === "reset") return text(`put back ${await tuneReset(name)} value(s)`);
        if (a.op === "set") {
          if (!a.object || !a.prop || a.value === undefined) return failure("op set needs object, prop and value.");
          const r = await tuneSet(name, a.object, a.prop, a.value);
          return text(formatSet(r));
        }
        const root = projectRootOf(where(projectOf(name, a.path)));
        const plan = planSave(root, tweaksOf(name));
        if (!a.write) return text(formatSave(plan, undefined), plan.missing.length > 0 && !plan.edits.length);
        const id = plan.files.length ? writeFiles(root, "three_tune", `tune: ${plan.edits.length} value(s)`, plan.files) : 0;
        if (id) clearTweaks(name);
        return text(formatSave(plan, id), plan.missing.length > 0);
      }),
  );

  tool(
    "three_animation",
    {
      title: "Animation: clips in a file, mixers in the live page, play and sweep a clip",
      description:
        "Work on animation. op clips with file: every clip in a .glb with its length, the properties and nodes it moves, channels without a node, skins, bones and morph targets. On the page three_session keeps running: op mixers lists every AnimationMixer with its actions (running, weight, speed, time, loop), checks that its clock moves, and names what is wrong (no clip played, mixer.update never called or with delta 0, weight or speed 0, tracks that drive no node, a skinned model in its bind pose); op play plays a clip (fade, loop, speed) or stops all (no clip); op pose puts the model at time `at` and pauses there; op sweep steps through a clip and reports the model's lowest point and the world position of `nodes` per step, so feet that sink into the ground or float are found (ground: the floor height, default 0).",
      inputSchema: {
        op: z.enum(["clips", "mixers", "play", "pose", "sweep"]),
        file: z.string().optional().describe("op clips: the .glb/.gltf (relative to path)"),
        path: pathParam,
        name: z.string().optional().describe("live page name (default main)"),
        clip: z.string().optional().describe("clip name (play, pose, sweep); play without clip stops all"),
        fade: z.number().min(0).max(10).optional().describe("play: seconds to cross-fade from the running clip"),
        loop: z.enum(["repeat", "once", "pingpong"]).optional(),
        speed: z.number().min(-10).max(10).optional(),
        at: z.number().min(0).optional().describe("pose: seconds into the clip"),
        steps: z.number().int().min(2).max(60).optional().describe("sweep: samples over the clip (default 12)"),
        nodes: z.array(z.string()).optional().describe("pose, sweep: nodes to report the world position of (e.g. foot bones)"),
        ground: z.number().optional().describe("sweep: floor height (default 0)"),
      },
      annotations: { ...WRITES, openWorldHint: true },
    },
    async (a) =>
      guard(async () => {
        const name = a.name ?? "main";
        if (a.op === "clips") {
          if (!a.file) return failure("op clips needs file (a .glb or .gltf).");
          return text(formatFileAnimations(fileAnimations(resolve(projectRootOf(where(a.path)), a.file))));
        }
        if (a.op === "mixers") {
          const r = await mixers(name);
          return text(formatMixers(r), r.problems.length > 0);
        }
        if (a.op === "play") return text(await playClip(name, a.clip ?? null, { ...(a.fade !== undefined ? { fade: a.fade } : {}), ...(a.loop ? { loop: a.loop } : {}), ...(a.speed !== undefined ? { speed: a.speed } : {}) }));
        if (!a.clip) return failure(`op ${a.op} needs clip.`);
        if (a.op === "pose" && a.at === undefined) return failure("op pose needs at (seconds into the clip).");
        const s = await sweep(name, a.clip, { ...(a.op === "pose" ? { at: a.at! } : a.steps ? { steps: a.steps } : {}), ...(a.nodes ? { nodes: a.nodes } : {}), ...(a.ground !== undefined ? { ground: a.ground } : {}) });
        return text(formatSweep(s), s.problems.length > 0);
      }),
  );

  tool(
    "three_lessons",
    {
      title: "Lessons from real three.js projects",
      description:
        "Lessons from real three.js and react-three-fiber projects: symptom, cause, fix and how to test it. Pass `error` with a console or build message to get the lessons that explain it; `rule` with a review rule id for why it matters; `query` with words ('textures washed out', 'shadow cut off', 'model invisible'); `topic` to list one topic; `id` for one lesson in full. With `id` and `verdict` (helped or wrong) it records whether the lesson fit, which ranks lessons on this machine. Lessons you kept with three_lesson_add are included.",
      inputSchema: {
        query: z.string().optional(),
        error: z.string().optional().describe("a message as it was printed"),
        rule: z.string().optional().describe("a review rule id"),
        id: z.string().optional(),
        topic: z.enum(LESSON_TOPICS).optional(),
        verdict: z.enum(["helped", "wrong"]).optional().describe("with id: did the lesson fit?"),
        limit: z.number().int().min(1).max(50).optional(),
      },
      annotations: WRITES,
    },
    async ({ query, error, rule, id, topic, verdict, limit }) =>
      guard(() => {
        const max = limit ?? (tier === "cheap" ? 5 : 12);
        if (id) {
          if (verdict) {
            const c = recordLessonFeedback(id, verdict);
            return text(`recorded: ${id} ${verdict} (helped ${c.helped}, wrong ${c.wrong} on this machine)`);
          }
          const local = readLocal();
          const hit = findLesson(id, local);
          if (hit) return text(formatLesson(hit));
          const hints = suggestLessonIds(id, local);
          return failure(hints.length ? `no lesson ${id}. Did you mean ${hints.join(", ")}?` : `no lesson ${id}; three_lessons with query lists them.`);
        }
        let hits: LessonHit[];
        if (error) hits = lessonsForError(error, { limit: max });
        else if (rule) hits = lessonsForRule(rule, { limit: max });
        else if (query || topic) hits = searchLessons(query ?? "", { ...(topic ? { topic } : {}), limit: max });
        else return failure("Pass query, error, rule, topic or id.");
        // the best match in full, the rest as a list: one call is usually enough
        if (hits.length && (error || tier === "premium")) {
          const [first, ...rest] = hits;
          return text([formatLesson(first!), ...(rest.length ? ["", formatLessonList(rest)] : [])].join("\n"));
        }
        return text(formatLessonList(hits, error ?? rule ?? query ?? topic ?? ""), hits.length === 0);
      }),
  );

  tool(
    "three_lesson_add",
    {
      title: "Keep a lesson learned here",
      description:
        "Keep a lesson you learned while fixing a three.js problem, so it comes back the next time the same message or question shows up (in three_lessons, three_explain, three_check and the review). Write it in general words: title (the lesson in one line) and fix are required; symptom, cause, test, topic, tags, rules, and `error` with the exact console or build message. Names, paths, e-mail addresses, links and code are taken out before it is stored, and the file never leaves this machine ($THREESMITH_HOME). The same title updates the lesson.",
      inputSchema: {
        title: z.string(),
        fix: z.string(),
        symptom: z.string().optional(),
        cause: z.string().optional(),
        test: z.string().optional(),
        topic: z.enum(LESSON_TOPICS).optional(),
        tags: z.array(z.string()).optional(),
        rules: z.array(z.string()).optional(),
        error: z.string().optional(),
        path: pathParam,
      },
      annotations: WRITES,
    },
    async (a) =>
      guard(() => {
        let knownNames: string[] | undefined;
        try {
          knownNames = [...indexFor(where(a.path)).exports.keys()];
        } catch {
          knownNames = undefined;
        }
        const { path: _p, ...input } = a;
        const r = addLocalLesson(input as LessonInput, { ...(knownNames ? { knownNames } : {}) });
        const scrubbed = Object.entries(r.replaced).map(([k, n]) => `${n} ${k}`).join(", ");
        return text(`${r.updated ? "updated" : "kept"} ${r.lesson.id}${scrubbed ? ` (scrubbed: ${scrubbed})` : ""}\n${formatLesson({ lesson: r.lesson, local: true, helped: 0, wrong: 0 })}`);
      }),
  );

  tool(
    "three_explain",
    {
      title: "Explain a three.js error",
      description:
        "Likely cause and fix of a three.js error or warning from the console, a build, a test run or a bug report: missing exports and wrong import paths (with the right path for the installed version), classes that no longer exist, two copies of three, objects used before a model loaded, 404 HTML instead of a model, Draco/KTX2 decoders, NaN geometry, lost contexts, shader compile errors, CORS, file://, WebGPU init. Paste the message as it was printed. Read-only.",
      inputSchema: { message: z.string(), path: pathParam, three: threeParam },
      annotations: READ,
    },
    async ({ message, path, three }) =>
      guard(() => {
        let index;
        try {
          index = indexFor(where(path), three);
        } catch {
          index = undefined;
        }
        const r = explain(message, index);
        const hints = lessonHintsForMessages([message]);
        if (!r.length && !hints.length) recordUnexplained(message);
        const body = r.length || !hints.length ? formatExplanations(r) : "No known pattern for this message.";
        return text(hints.length ? `${body}\n${hints.join("\n")}` : body);
      }),
  );

  tool(
    "three_version",
    {
      title: "Installed three.js version",
      description: "Which three.js release the project has installed (such as r187), and where. Read-only.",
      inputSchema: { path: pathParam, three: threeParam },
      annotations: READ,
    },
    async ({ path, three }) =>
      guard(() => {
        const i = indexFor(where(path), three).install;
        return text(`three r${i.release} (${i.version}) at ${i.root}`);
      }),
  );

  if (options.lean) {
    register(
      "three",
      {
        title: "Run a Threesmith tool",
        description: `Run one of Threesmith's three.js tools by name: {"tool": "review", "args": {"only_new": true}}. The tools, by set, as name (what it is for):\n${catalogue(leanTools)}\nRead a tool's parameters first with three_help {"tool": name}; a call with a wrong or unknown argument answers with the parameters. Results are the tool's own.`,
        inputSchema: strictInput("three", {
          tool: z.string().describe("the tool to run, e.g. review, check, api, doctor (with or without three_)"),
          args: z.union([z.record(z.string(), z.unknown()), z.string()]).optional().describe("the tool's arguments as an object (a JSON string also works), as three_help lists them"),
        }),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      },
      (async ({ tool: name, args }: { tool: string; args?: Record<string, unknown> | string }, extra: unknown) => {
        const found = findTool(leanTools, name);
        if (!found) return failure(unknownTool(leanTools, name));
        const checked = checkArgs(found, args);
        if (!checked.ok) return failure(checked.message);
        return found.run(checked.args, extra);
      }) as never,
    );
    register(
      "three_help",
      {
        title: "Threesmith tools and their parameters",
        description:
          'What a Threesmith tool does and takes. {"tool": "review"}: its description and parameters, to read before the first call. {"query": "black screen"}: the tools that match the words, the best one in full. No arguments: every tool, by set. Read-only.',
        inputSchema: strictInput("three_help", {
          tool: z.string().optional().describe("a tool name, e.g. review or three_review"),
          query: z.string().optional().describe("words for what you want to do"),
        }),
        annotations: READ,
      },
      (async (input: { tool?: string; query?: string }) => {
        const answer = help(leanTools, input);
        return answer.ok ? text(answer.text) : failure(answer.text);
      }) as never,
    );
  }

  // Prompts and resources: the plugin's skills for clients without the plugin (see prompts.ts).
  if (enabled.has("three_doctor")) {
    server.registerPrompt(
      "threesmith-doctor",
      {
        title: "Threesmith: what is wrong, fixed in order",
        description: "Start with three_doctor, then fix the three.js problems in the order it gives, with a review after every change.",
        argsSchema: { path: z.string().optional().describe("project folder or file (default: the project)"), symptom: z.string().optional().describe("what the user sees, e.g. a black screen") },
      },
      ({ path, symptom }) => ({ messages: [{ role: "user", content: { type: "text", text: doctorPrompt(path, symptom) } }] }),
    );
  }
  for (const skill of loadSkills()) {
    server.registerResource(
      `skill-${skill.name}`,
      `threesmith://skills/${skill.name}`,
      { title: `Threesmith skill: ${skill.name}`, description: skill.description, mimeType: "text/markdown" },
      async (uri) => ({ contents: [{ uri: uri.href, mimeType: "text/markdown", text: skill.body }] }),
    );
    if (skill.name === "threesmith") continue; // the general guide: a resource, not a task
    server.registerPrompt(
      `threesmith-${skill.name}`,
      {
        title: `Threesmith: ${skill.name}`,
        description: skill.description,
        argsSchema: { arguments: z.string().optional().describe(skill.hint ?? "what to work on (optional)") },
      },
      ({ arguments: words }) => ({ messages: [{ role: "user", content: { type: "text", text: fillSkill(skill, words) } }] }),
    );
  }

  return server;
}

/**
 * One tool's mistake must not take the server down with it: an exception thrown outside a call's promise (a library
 * that throws from a timer, a rejected promise nobody awaits) is written to stderr and the server keeps answering.
 */
export function keepServing(proc: NodeJS.Process = process): void {
  const say = (kind: string) => (e: unknown) => {
    const message = e instanceof Error ? (e.stack ?? e.message) : String(e);
    try {
      proc.stderr.write(`threesmith mcp: ${kind} outside a tool call; the server keeps running\n${message.split("\n").slice(0, 6).join("\n")}\n`);
    } catch {
      /* stderr is gone: nothing to tell */
    }
  };
  proc.on("uncaughtException", say("an exception"));
  proc.on("unhandledRejection", say("a rejected promise"));
}

export async function serveStdio(options: ServerOptions = {}): Promise<void> {
  keepServing();
  await createServer(options).connect(new StdioServerTransport());
}
