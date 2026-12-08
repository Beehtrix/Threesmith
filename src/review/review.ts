import { statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import type { ThreeInstall } from "../api/types.js";
import { buildIndex } from "../api/index-builder.js";
import { findThree } from "../api/install.js";
import { collect, inProse, lineOf, lineText, makeSourceFile, readLimited, type SourceFile } from "./source.js";
import { RULES } from "./rules.js";
import type { Category, Ctx, Finding, Rule, Severity } from "./types.js";

export interface ReviewOptions {
  /** Directory or single file to review. */
  path: string;
  /** Package dir of three to pin against (default: node_modules/three above path). */
  three?: string;
  /** Rule ids to skip. */
  disable?: string[];
  /** Unsaved code to review in place of (or next to) the files on disk: path relative to the root -> source. */
  overrides?: Record<string, string>;
}

export interface CategoryScore {
  category: Category;
  score: number;
  weight: number;
  findings: number;
}

export interface ReviewResult {
  path: string;
  three: { version: string; release: number } | null;
  filesScanned: number;
  threeFiles: number;
  score: number | null;
  grade: string | null;
  categories: CategoryScore[];
  findings: Finding[];
  counts: Record<Severity, number>;
  /** A monorepo with more than one three: the release each package's files were checked against (`dir` relative to the path). */
  installs?: { dir: string; version: string; release: number; threeFiles: number }[];
  /** Copies of three's own files in the project (a build, an addon): not reviewed. */
  vendored?: string[];
}

export const CATEGORY_WEIGHTS: Record<Category, number> = {
  correctness: 35,
  api: 25,
  performance: 15,
  lifecycle: 15,
  color: 10,
};

const PENALTY: Record<Severity, number> = { error: 18, warn: 7, info: 1 };

export function gradeOf(score: number): string {
  return score >= 95 ? "A+" : score >= 90 ? "A" : score >= 80 ? "B" : score >= 70 ? "C" : score >= 55 ? "D" : "F";
}

function severityFor(rule: Rule, release: number): Severity {
  if (rule.removedIn !== undefined && release >= rule.removedIn) return "error";
  return rule.severity;
}

/** Penalty of a rule grows with repeats, but a rule that fires 20 times is not 20 times worse. */
export function penaltyOf(severity: Severity, count: number): number {
  return PENALTY[severity] * (1 + 0.5 * (Math.min(count, 5) - 1));
}

export function score(findings: Finding[]): { total: number; categories: CategoryScore[] } {
  const cats = (Object.keys(CATEGORY_WEIGHTS) as Category[]).map((category) => {
    const mine = findings.filter((f) => f.category === category);
    const byRule = new Map<string, Finding[]>();
    for (const f of mine) {
      const list = byRule.get(f.rule);
      if (list) list.push(f);
      else byRule.set(f.rule, [f]);
    }
    let penalty = 0;
    for (const list of byRule.values()) penalty += penaltyOf(list[0]?.severity ?? "info", list.length);
    return { category, score: Math.max(0, Math.round(100 - penalty)), weight: CATEGORY_WEIGHTS[category], findings: mine.length };
  });
  const totalWeight = cats.reduce((a, c) => a + c.weight, 0);
  const total = Math.round(cats.reduce((a, c) => a + c.score * c.weight, 0) / totalWeight);
  return { total, categories: cats };
}

/** Does an inline comment switch this finding off? `threesmith-disable-next-line [rule, ...]`, `-disable-line`, `-disable-file`. */
export function isDisabled(f: Finding, lines: string[]): boolean {
  const covers = (text: string | undefined, kind: string): boolean => {
    if (!text) return false;
    const m = new RegExp(`threesmith-disable-${kind}\\b([^\\n*]*)`).exec(text);
    if (!m) return false;
    const ids = (m[1] ?? "").replace(/\*\/.*$/, "").split(/[\s,]+/).filter((x) => /^[a-z][a-z0-9-]+$/.test(x));
    return ids.length === 0 || ids.includes(f.rule);
  };
  return covers(lines[f.line - 2], "next-line") || covers(lines[f.line - 1], "line") || lines.some((l) => covers(l, "file"));
}

/** The three installed for each file: the nearest node_modules/three at or above its folder (a monorepo has several). */
function installsOf(root: string, isDir: boolean, files: SourceFile[], override: string | undefined): Map<ThreeInstall | undefined, SourceFile[]> {
  const base = isDir ? root : dirname(root);
  const byDir = new Map<string, ThreeInstall | undefined>();
  const byRoot = new Map<string, ThreeInstall>();
  const groups = new Map<ThreeInstall | undefined, SourceFile[]>();
  const fallback = findThree(base, override);
  if (fallback) byRoot.set(fallback.root, fallback);
  for (const f of files) {
    const dir = dirname(f.path);
    let install = byDir.get(dir);
    if (!byDir.has(dir)) {
      const found = override || dir.startsWith("..") ? fallback : findThree(join(base, dir));
      // one object per package folder, so files of the same package share a group
      install = found ? (byRoot.get(found.root) ?? found) : undefined;
      if (install) byRoot.set(install.root, install);
      byDir.set(dir, install);
    }
    const list = groups.get(install);
    if (list) list.push(f);
    else groups.set(install, [f]);
  }
  if (!groups.size) groups.set(fallback, []);
  return groups;
}

function packageJsonAt(install: ThreeInstall): Ctx["packageJson"] {
  try {
    const text = readLimited(join(install.root, "..", "..", "package.json"));
    return text ? (JSON.parse(text) as Ctx["packageJson"]) : undefined;
  } catch {
    return undefined;
  }
}

export function review(opts: ReviewOptions): ReviewResult {
  const steps = reviewSteps(opts);
  for (;;) {
    const s = steps.next();
    if (s.done) return s.value;
  }
}

/** The same review, giving the event loop a turn between rules: a server stays able to answer a ping or a cancellation. */
export async function reviewAsync(opts: ReviewOptions, pause: () => Promise<void>): Promise<ReviewResult> {
  const steps = reviewSteps(opts);
  for (;;) {
    const s = steps.next();
    if (s.done) return s.value;
    await pause();
  }
}

function* reviewSteps(opts: ReviewOptions): Generator<undefined, ReviewResult> {
  const root = opts.path;
  const isDir = statSync(root).isDirectory();
  const collected = collect(root);
  yield;
  for (const [path, code] of Object.entries(opts.overrides ?? {})) {
    const rel = path.replace(/\\/g, "/").replace(/^\.\//, "");
    const i = collected.files.findIndex((f) => f.path === rel);
    const file = makeSourceFile(rel, code);
    if (i >= 0) collected.files[i] = file;
    else collected.files.push(file);
  }
  const groups = installsOf(root, isDir, collected.files, opts.three);
  const rootInstall = findThree(isDir ? root : root + "/..", opts.three);
  const several = [...groups.keys()].filter((k) => k !== undefined).length > 1;
  const findings: Finding[] = [];
  const disabled = new Set(opts.disable ?? []);
  let threeFiles = 0;
  const installs: NonNullable<ReviewResult["installs"]> = [];
  for (const [install, files] of groups) {
    const three = files.filter((f) => f.usesThree);
    threeFiles += three.length;
    if (!three.length) continue;
    if (install) installs.push({ dir: relative(isDir ? root : dirname(root), dirname(dirname(install.root))).split("\\").join("/") || ".", version: install.version, release: install.release, threeFiles: three.length });
    const index = install ? buildIndex(install) : undefined;
    const packageJson = several && install && install.root !== rootInstall?.root ? packageJsonAt(install) : collected.packageJson;
    const ctx: Ctx = {
      files,
      three,
      ...(install ? { install } : {}),
      ...(index ? { index } : {}),
      release: install?.release ?? Number.POSITIVE_INFINITY,
      ...(packageJson ? { packageJson } : {}),
      all: three.map((f) => f.text).join("\n"),
    };
    yield;
    for (const rule of RULES) {
      if (disabled.has(rule.id)) continue;
      if (rule.introducedIn !== undefined && ctx.release < rule.introducedIn) continue;
      const seen = new Set<string>();
      rule.check(ctx, (file, offset, extra) => {
        // an API name inside a quoted sentence ("use new THREE.Geometry() no more") is text, not a call
        if ((rule.inCode || rule.category === "api") && !rule.id.startsWith("shader-") && inProse(file, offset)) return;
        const line = lineOf(file.text, offset);
        const key = `${file.path}:${line}`;
        if (seen.has(key)) return;
        seen.add(key);
        findings.push({
          rule: rule.id,
          category: rule.category,
          severity: extra?.severity ?? severityFor(rule, ctx.release),
          file: file.path,
          line,
          message: extra?.message ?? rule.message,
          fix: extra?.fix ?? rule.fix,
          snippet: lineText(file.raw, line),
        });
      });
      yield;
    }
  }
  // the release in the summary: the one most three files are checked against
  const main = several ? [...groups.entries()].filter(([k]) => k).sort((a, b) => b[1].filter((f) => f.usesThree).length - a[1].filter((f) => f.usesThree).length)[0]?.[0] : ([...groups.keys()].find((k) => k) ?? rootInstall);
  const install = main ?? rootInstall;
  const raw = new Map(collected.files.map((f) => [f.path, f.raw.split("\n")]));
  const kept = findings.filter((f) => !isDisabled(f, raw.get(f.file) ?? []));
  findings.length = 0;
  findings.push(...kept);
  const order: Record<Severity, number> = { error: 0, warn: 1, info: 2 };
  findings.sort((a, b) => order[a.severity] - order[b.severity] || a.file.localeCompare(b.file) || a.line - b.line);
  const counts: Record<Severity, number> = { error: 0, warn: 0, info: 0 };
  for (const f of findings) counts[f.severity]++;
  const s = threeFiles ? score(findings) : undefined;
  return {
    path: root,
    three: install ? { version: install.version, release: install.release } : null,
    filesScanned: collected.files.length,
    threeFiles,
    score: s ? s.total : null,
    grade: s ? gradeOf(s.total) : null,
    categories: s ? s.categories : [],
    findings,
    counts,
    ...(several && installs.length > 1 ? { installs: installs.sort((a, b) => a.dir.localeCompare(b.dir)) } : {}),
    ...(collected.vendored.length ? { vendored: collected.vendored } : {}),
  };
}

/** What the review left out or split, one line each: vendored copies of three, and the release per package of a monorepo. */
export function reviewNotes(r: Pick<ReviewResult, "installs" | "vendored">): string[] {
  const out: string[] = [];
  if (r.installs?.length) out.push(`three per package: ${r.installs.slice(0, 8).map((i) => `${i.dir} r${i.release} (${i.threeFiles} file${i.threeFiles === 1 ? "" : "s"})`).join(", ")}${r.installs.length > 8 ? `, +${r.installs.length - 8} more` : ""}; each file is checked against its own.`);
  if (r.vendored?.length) out.push(`skipped ${r.vendored.length} vendored three file(s), three's own code: ${r.vendored.slice(0, 5).join(", ")}${r.vendored.length > 5 ? `, +${r.vendored.length - 5} more` : ""}`);
  return out;
}
