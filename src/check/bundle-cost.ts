import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import { findThree } from "../api/install.js";
import { collect, lineOf, regexEnd, regexScan, type SourceFile } from "../review/source.js";
import { round } from "./util.js";

/** A name as a literal inside a regular expression. */
const escapeRegExp = (s: string): string => s.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");

/**
 * What three costs in the bundle, read from the source (no build needed) and, when the build wrote source maps, from
 * the output: which addons are imported and how big each is, a three namespace that escapes (which makes a bundler
 * keep every export), 'three' and 'three/webgpu' imported side by side, and more than one three installed.
 */

export type CostIssueKind = "three-namespace-escapes" | "three-webgl-and-webgpu" | "three-installed-twice";

export interface CostIssue {
  kind: CostIssueKind;
  severity: "warn";
  message: string;
  at?: string;
  fix: string;
}

export interface AddonCost {
  /** Path under three/addons, e.g. controls/OrbitControls.js. */
  name: string;
  /** First import, file:line. */
  at: string;
  /** Source bytes of the addon with the addon files it imports itself (before minification, without the core). */
  sourceKb: number;
  files: number;
  /** How many project files import it. */
  importers: number;
}

export interface ImportCost {
  /** Entry points of three the source imports, each with its first import. */
  entries: { spec: string; at: string; files: number }[];
  addons: AddonCost[];
  /** `import * as X from 'three'`: where, and whether X is only used as X.member (which tree-shakes). */
  namespaces: { at: string; name: string; escapes: number }[];
  /** three packages in node_modules besides the top one. */
  installs: { path: string; version: string }[];
  issues: CostIssue[];
}

const MAX_FILE = 4_000_000;
/** Files reported one by one for a namespace that escapes; the rest are counted. */
export const MAX_NAMESPACE_ISSUES = 5;

/** Blanks the contents of string and template literals (same length, newlines kept), so names inside text do not count. */
export function blankStrings(text: string): string {
  const out = text.split("");
  let i = 0;
  const n = text.length;
  const regexes = regexScan();
  while (i < n) {
    const q = text[i];
    if (q === '"' || q === "'" || q === "`") {
      let j = i + 1;
      while (j < n && text[j] !== q) {
        if (text[j] === "\\") {
          out[j] = " ";
          j++;
        }
        if (j < n && text[j] !== "\n") out[j] = " ";
        // a plain string ends at the line end
        if (q !== "`" && text[j] === "\n") break;
        j++;
      }
      i = j + 1;
    } else if (q === "/") {
      // a regular expression literal: a quote inside one (/"/g) opens no string
      const end = regexEnd(text, i, regexes);
      if (end < 0) i++;
      else {
        const close = text.lastIndexOf("/", end - 1);
        for (let j = i + 1; j < close; j++) out[j] = " ";
        i = end;
      }
    } else i++;
  }
  return out.join("");
}

interface ThreeImport {
  spec: string;
  index: number;
}

/** Static and dynamic imports of three and its sub-paths, with the offset of the specifier. */
function threeImports(text: string): ThreeImport[] {
  const out: ThreeImport[] = [];
  for (const m of text.matchAll(/(?:\bfrom|\bimport)\s*\(?\s*["'](three(?:\/[\w./@-]+)?)["']/g)) out.push({ spec: m[1]!, index: m.index ?? 0 });
  return out;
}

const addonOf = (spec: string): string | undefined => {
  const m = /^three\/(?:addons|examples\/jsm)\/(.+)$/.exec(spec);
  return m ? (/\.[cm]?js$/.test(m[1]!) ? m[1]! : `${m[1]}.js`) : undefined;
};

/** Source bytes of an addon file and the addon files it imports itself (relative imports, each counted once). */
function addonSize(jsm: string, name: string): { bytes: number; files: number } {
  const seen = new Set<string>();
  let bytes = 0;
  const visit = (rel: string) => {
    if (seen.has(rel) || seen.size > 400) return;
    const full = join(jsm, ...rel.split("/"));
    let text: string;
    let fd: number | undefined;
    try {
      // one handle for the size check and the read, so the file cannot change in between
      fd = openSync(full, "r");
      if (fstatSync(fd).size > MAX_FILE) return;
      text = readFileSync(fd, "utf8");
    } catch {
      return;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    seen.add(rel);
    bytes += Buffer.byteLength(text);
    for (const m of text.matchAll(/\bfrom\s*["'](\.{1,2}\/[\w./@-]+)["']/g)) {
      const next = posix.normalize(posix.join(posix.dirname(rel), m[1]!));
      if (!next.startsWith("..")) visit(next);
    }
  };
  visit(name);
  return { bytes, files: seen.size };
}

/** three packages nested under other packages: each one is a second copy a bundler may pick up. */
function nestedInstalls(project: string, top: string | undefined): { path: string; version: string }[] {
  const out: { path: string; version: string }[] = [];
  const nm = join(project, "node_modules");
  const look = (pkgDir: string) => {
    const p = join(pkgDir, "node_modules", "three", "package.json");
    if (!existsSync(p)) return;
    try {
      const j = JSON.parse(readFileSync(p, "utf8")) as { name?: string; version?: string };
      if (j.name === "three" && j.version && resolve(dirname(p)) !== top) out.push({ path: relative(project, dirname(p)).split(sep).join("/"), version: j.version });
    } catch {
      // not a readable package
    }
  };
  let names: string[];
  try {
    names = readdirSync(nm);
  } catch {
    return out;
  }
  for (const name of names.slice(0, 5000)) {
    if (name.startsWith(".") || name === "three") continue;
    if (name.startsWith("@")) {
      let scoped: string[] = [];
      try {
        scoped = readdirSync(join(nm, name));
      } catch {
        scoped = [];
      }
      for (const s of scoped.slice(0, 500)) look(join(nm, name, s));
    } else look(join(nm, name));
    if (out.length >= 10) break;
  }
  return out;
}

const kbOf = (file: string): number => {
  try {
    return round(statSync(file).size / 1024, 0);
  } catch {
    return 0;
  }
};

/** Reads the project's source for what three costs in a bundle. Pure reading: nothing is built or written. */
export function importCost(projectDir: string, opts: { three?: string; files?: SourceFile[] } = {}): ImportCost {
  const project = resolve(projectDir);
  const files = opts.files ?? collect(project).files;
  const three = findThree(project, opts.three);
  const jsm = three ? join(three.root, "examples", "jsm") : undefined;
  const entries = new Map<string, { at: string; files: Set<string> }>();
  const addons = new Map<string, { at: string; importers: Set<string> }>();
  const namespaces: ImportCost["namespaces"] = [];
  const issues: CostIssue[] = [];

  for (const f of files) {
    // an import written inside a string (generated code, a message) is text: its keyword is blanked in `code`
    const found = threeImports(f.text);
    if (!found.length) continue;
    const code = blankStrings(f.text);
    const imports = found.filter((im) => code[im.index] === f.text[im.index]);
    if (!imports.length) continue;
    for (const im of imports) {
      const at = `${f.path}:${lineOf(f.text, im.index)}`;
      const addon = addonOf(im.spec);
      if (addon) {
        const a = addons.get(addon) ?? { at, importers: new Set<string>() };
        a.importers.add(f.path);
        addons.set(addon, a);
      } else {
        const e = entries.get(im.spec) ?? { at, files: new Set<string>() };
        e.files.add(f.path);
        entries.set(im.spec, e);
      }
    }
    // a namespace import, and every use of the name that is not `NAME.member`
    for (const m of f.text.matchAll(/\bimport\s*\*\s*as\s+([A-Za-z_$][\w$]*)\s+from\s*["'](three(?:\/webgpu)?)["']/g)) {
      const name = m[1]!;
      if (code[m.index ?? 0] !== "i") continue;
      const importEnd = (m.index ?? 0) + m[0].length;
      let escapes = 0;
      let first = -1;
      let how = "";
      const re = new RegExp(String.raw`(?<![\w$.])${escapeRegExp(name)}(?![\w$])`, "g");
      for (const u of code.matchAll(re)) {
        const i = u.index ?? 0;
        if (i < importEnd && i >= (m.index ?? 0)) continue;
        const rest = code.slice(i + name.length, i + name.length + 40);
        if (/^\s*\??\.\s*[A-Za-z_$]/.test(rest)) continue; // THREE.Mesh: static, tree-shakes
        // `{ THREE: 1 }` and `THREE:` as an object key or a label is not a use of the import
        if (/^\s*:(?!:)/.test(rest) && /[{,]\s*$/.test(code.slice(Math.max(0, i - 20), i))) continue;
        escapes++;
        if (first < 0) {
          first = i;
          how = /^\s*\[/.test(rest) ? `${name}[...] (a computed member)` : `${name} as a value`;
        }
      }
      namespaces.push({ at: `${f.path}:${lineOf(f.text, m.index ?? 0)}`, name, escapes });
      if (escapes) {
        issues.push({
          kind: "three-namespace-escapes",
          severity: "warn",
          at: `${f.path}:${lineOf(f.text, first)}`,
          message: `${how} is used ${escapes} time(s) with \`import * as ${name} from '${m[2]}'\`: a bundler must then keep every export of three, so nothing is tree-shaken${three ? ` (${kbOf(join(three.root, "build", "three.core.js")) + kbOf(join(three.root, "build", m[2] === "three" ? "three.module.js" : "three.webgpu.js"))} KB of source)` : ""}. \`${name}.Mesh\` alone is fine: static members are dropped when unused.`,
          fix: `Use static members only (${name}.Mesh, not ${name}[name] or passing ${name} around), or named imports: import { Mesh, Scene } from '${m[2]}'. Hand a library only the classes it needs.`,
        });
      }
    }
  }

  const webgl = entries.get("three");
  const webgpu = entries.get("three/webgpu");
  if (webgl && webgpu) {
    issues.push({
      kind: "three-webgl-and-webgpu",
      severity: "warn",
      at: webgl.at,
      message: `'three' (${webgl.at}, ${webgl.files.size} file(s)) and 'three/webgpu' (${webgpu.at}, ${webgpu.files.size} file(s)) are both imported: they are two builds over one core, so the bundle can carry WebGLRenderer with its shader library${three ? ` (three.module.js, ${kbOf(join(three.root, "build", "three.module.js"))} KB of source)` : ""} next to WebGPURenderer${three ? ` (three.webgpu.js, ${kbOf(join(three.root, "build", "three.webgpu.js"))} KB)` : ""}.`,
      fix: "Import everything from one entry: 'three/webgpu' exports the core classes too (Mesh, Scene, Vector3, ...) and WebGPURenderer falls back to WebGL 2 by itself. Keep 'three' only in a project that ships WebGLRenderer.",
    });
  }

  const installs = nestedInstalls(project, three ? resolve(three.root) : undefined);
  if (installs.length) {
    issues.push({
      kind: "three-installed-twice",
      severity: "warn",
      at: `${installs[0]!.path}/package.json`,
      message: `${installs.length} more three package(s) are installed next to ${three ? `three ${three.version}` : "the project's own"}: ${installs.slice(0, 5).map((i) => `${i.path} (${i.version})`).join(", ")}${installs.length > 5 ? `, +${installs.length - 5} more` : ""}. A package that imports its own copy puts three in the bundle twice, and instanceof fails between the copies.`,
      fix: `Add "overrides": { "three": "$three" } to package.json (pnpm: "pnpm.overrides", yarn: "resolutions"), reinstall, and set resolve.dedupe: ['three'] in the vite config. \`npm ls three\` shows who asks for which version.`,
    });
  }

  // one line per file is enough for the first few; a project with hundreds of such files gets one line for the rest
  const escaping = issues.filter((i) => i.kind === "three-namespace-escapes");
  if (escaping.length > MAX_NAMESPACE_ISSUES) {
    const rest = escaping.slice(MAX_NAMESPACE_ISSUES);
    const dropped = new Set<CostIssue>(rest);
    const kept = issues.filter((i) => !dropped.has(i));
    issues.length = 0;
    issues.push(...kept, { kind: "three-namespace-escapes", severity: "warn", at: rest[0]!.at, message: `+${rest.length} more file(s) use the three namespace as a value (first ${rest[0]!.at}); the same fix applies.`, fix: escaping[0]!.fix });
  }

  const list: AddonCost[] = [...addons.entries()].map(([name, a]) => {
    const size = jsm ? addonSize(jsm, name) : { bytes: 0, files: 0 };
    return { name, at: a.at, sourceKb: round(size.bytes / 1024, 1), files: size.files, importers: a.importers.size };
  });
  list.sort((a, b) => b.sourceKb - a.sourceKb || (a.name < b.name ? -1 : 1));
  return {
    entries: [...entries.entries()].map(([spec, e]) => ({ spec, at: e.at, files: e.files.size })).sort((a, b) => (a.spec < b.spec ? -1 : 1)),
    addons: list,
    namespaces,
    installs,
    issues,
  };
}

/** One part of three in the built output, measured from the source maps. */
export interface BundledPart {
  name: string;
  kb: number;
}

/** Groups bytes per source (from the source maps) into the parts of three: the core, each build, each addon. */
export function threeParts(perSource: Map<string, number>): BundledPart[] {
  const parts = new Map<string, number>();
  for (const [source, n] of perSource) {
    const i = source.lastIndexOf("node_modules/three/");
    if (i < 0) continue;
    const rel = source.slice(i + "node_modules/three/".length);
    const name = rel.startsWith("examples/jsm/") ? `addons/${rel.slice("examples/jsm/".length)}` : rel.startsWith("build/") ? rel.slice("build/".length) : rel.startsWith("src/") ? "src (three's source files)" : rel;
    parts.set(name, (parts.get(name) ?? 0) + n);
  }
  return [...parts.entries()].map(([name, bytes]) => ({ name, kb: round(bytes / 1024, 1) })).sort((a, b) => b.kb - a.kb || (a.name < b.name ? -1 : 1));
}

/** The lines formatBuild adds: entry points, addons with their size, namespace imports. Capped. */
export function formatImportCost(c: ImportCost, parts: BundledPart[] = [], cap = 8): string[] {
  const out: string[] = [];
  if (parts.length) out.push(`three in the bundle (minified bytes, from the source maps): ${parts.slice(0, cap).map((p) => `${p.name} ${p.kb} KB`).join(", ")}${parts.length > cap ? `, +${parts.length - cap} more` : ""}`);
  if (c.entries.length) out.push(`three imports: ${c.entries.slice(0, cap).map((e) => `'${e.spec}' in ${e.files} file(s) (first ${e.at})`).join(", ")}${c.entries.length > cap ? `, +${c.entries.length - cap} more` : ""}`);
  if (c.addons.length) {
    out.push(`addons imported (source bytes with their own addon imports, before minification): ${c.addons.slice(0, cap).map((a) => `${a.name} ${a.sourceKb} KB${a.files > 1 ? ` in ${a.files} files` : ""} (${a.at})`).join(", ")}${c.addons.length > cap ? `, +${c.addons.length - cap} more` : ""}`);
    if (!parts.length) out.push("  build with source maps (vite: build.sourcemap: true) to get the minified bytes per addon.");
  }
  const clean = c.namespaces.filter((n) => !n.escapes).length;
  if (clean) out.push(`${clean} \`import * as THREE\` file(s) use only static members: those tree-shake.`);
  return out;
}
