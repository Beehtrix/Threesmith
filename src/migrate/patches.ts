import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { releasesHome } from "../compare/releases.js";
import { CHUNK_HISTORY, CHUNK_RENAMES, customChunks } from "../review/parse.js";
import { describePatch, patchVerdict, shaderPatches } from "../review/patch-rules.js";
import { shaderLibText, type ShaderLibText } from "../review/shader-lib.js";
import { lineOf, lineText, type SourceFile } from "../review/source.js";

/**
 * onBeforeCompile literals across an upgrade. A patch `shader.fragmentShader.replace('<text>', ...)` only works while
 * that exact text is in the material's shader, and three rewrites its shaders between releases without a migration
 * note: the patch then silently stops doing anything. Each literal is checked against the shader text of the
 * release the code was written for and of the release it moves to, whenever those packages are on disk (the
 * installed one, and the releases three_compare fetched).
 */

export interface PatchNote {
  file: string;
  line: number;
  snippet: string;
  stage: "vertex" | "fragment";
  /** `breaks`: it matched in the old release and matches nothing in the new one. `dead`: it matches nothing in the new one (the old one is not on disk, or it never matched). */
  status: "breaks" | "dead";
  /** The release the verdict is for. */
  release: number;
  message: string;
  fix: string;
}

export interface PatchCheck {
  notes: PatchNote[];
  /** Literal patches found in the code. */
  literals: number;
  /** The releases whose shader text was read. */
  checked: number[];
  /** Releases that are not on disk, so nothing was said about them. */
  missing: number[];
}

/** The package folder of a release that is on disk: the installed one, or the newest patch in the release cache. */
export function releaseOnDisk(release: number, installed?: { release: number; root: string }, home: string = releasesHome()): string | undefined {
  if (installed && installed.release === release) return installed.root;
  let names: string[];
  try {
    names = readdirSync(home);
  } catch {
    return undefined;
  }
  const patches = names
    .map((n) => /^0\.(\d+)\.(\d+)$/.exec(n))
    .filter((m): m is RegExpExecArray => !!m && Number(m[1]) === release)
    .sort((a, b) => Number(b[2]) - Number(a[2]));
  for (const m of patches) if (existsSync(join(home, m[0], "package.json"))) return join(home, m[0]);
  return undefined;
}

const MAX_NOTES = 50;

export function checkPatches(files: SourceFile[], from: number, to: number, installed?: { release: number; root: string }, home?: string): PatchCheck {
  const patches = shaderPatches(files.filter((f) => /onBeforeCompile/.test(f.text)));
  const out: PatchCheck = { notes: [], literals: patches.length, checked: [], missing: [] };
  if (!patches.length) return out;
  const text = (release: number): ShaderLibText | undefined => {
    const dir = releaseOnDisk(release, installed, home);
    const t = dir ? shaderLibText(dir) : undefined;
    (t ? out.checked : out.missing).push(release);
    return t;
  };
  const target = text(to);
  const origin = text(from);
  if (!target) return out;
  const project = files.map((f) => f.text).join("\n");
  const own = customChunks(project);
  for (const p of patches) {
    // an `#include <x>` whose chunk the target release does not have: patchVerdict stays quiet there (in review the
    // installed release still has it, and a self-reinserting replace has the literal twice), so name it here
    const inc = /^\s*#include\s+<(\w+)>\s*$/.exec(p.literal)?.[1];
    const gone = inc !== undefined && !p.foreign && !own.has(inc) && !target.chunks.has(inc);
    const v = gone ? ({ kind: "missing" } as const) : patchVerdict(p, target, own, project);
    const d = v ? describePatch(p, v, to) : undefined;
    if (!d) continue;
    const worked = gone ? !!origin?.chunks.has(inc) : (origin ? patchVerdict(p, origin, own, project) : undefined)?.kind === "ok";
    if (gone) d.fix = chunkFix(inc, p.stage) ?? d.fix;
    const line = lineOf(p.file.text, p.at);
    out.notes.push({
      file: p.file.path,
      line,
      snippet: lineText(p.file.raw, line).trim().slice(0, 120),
      stage: p.stage,
      status: worked ? "breaks" : "dead",
      release: to,
      message: worked ? `${d.message} It matched in r${from}, so the upgrade switches this patch off without an error.` : d.message,
      fix: d.fix,
    });
    if (out.notes.length >= MAX_NOTES) break;
  }
  return out;
}

/** The fix for an include of a chunk three renamed or removed, worded like the chunk-rename migration entries. */
function chunkFix(chunk: string, stage: string): string | undefined {
  const h = CHUNK_HISTORY[chunk];
  if (!h) return undefined;
  if (h.to) return `three r${h.release} renamed \`<${chunk}>\` to \`<${h.to}>\`${h.note ? ` (${h.note})` : ""}: replace('#include <${h.to}>', ...) instead${CHUNK_RENAMES[chunk] ? "; three_fix renames it" : ""}.`;
  return `three r${h.release} removed \`<${chunk}>\`${h.note ? `: ${h.note}` : ""}. Print the shader once (console.log(shader.${stage}Shader) in onBeforeCompile) and patch a line it really has.`;
}

export function formatPatches(c: PatchCheck, cap: number): string[] {
  if (!c.literals) return [];
  const out: string[] = [];
  if (c.notes.length) {
    out.push("", `onBeforeCompile patches that match nothing (${c.notes.length}):`);
    for (const n of c.notes.slice(0, cap)) out.push(`  ${n.file}:${n.line} ${n.status === "breaks" ? "BREAKS" : "no-op"} in r${n.release}: ${n.message}\n    fix: ${n.fix}`);
    if (c.notes.length > cap) out.push(`  ... ${c.notes.length - cap} more (detail full)`);
  } else if (c.checked.length) out.push("", `onBeforeCompile: ${c.literals} literal replace() target(s) checked against the shader text of r${c.checked.join(" and r")}: all match.`);
  if (c.missing.length) {
    if (!out.length) out.push("");
    out.push(`onBeforeCompile: ${c.literals} literal replace() target(s) were not checked against r${c.missing.join(" and r")} (that release is not on disk; three_compare with it fetches it).`);
  }
  return out;
}
