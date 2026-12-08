import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The GLSL of a three release as `onBeforeCompile` sees it: the top-level vertex and fragment text of each built-in
 * material (`src/renderers/shaders/ShaderLib/*.glsl.js`, `#include` lines not yet resolved) and the text of every
 * chunk (`ShaderChunk/*.glsl.js`). Read from the package on disk, so it is exact for the installed release and for
 * any other release `three_migrate` or `three_compare` fetched.
 */

export interface ShaderLibText {
  /** ShaderLib file name (meshphysical, meshbasic, points, ...) -> its two stages. */
  lib: Map<string, { vertex: string; fragment: string }>;
  /** Chunk name -> GLSL. */
  chunks: Map<string, string>;
}

/** Material class -> ShaderLib file, as in WebGLPrograms.js `shaderIDs` and ShaderLib.js. */
export const MATERIAL_LIB: Record<string, string> = {
  MeshDepthMaterial: "depth",
  MeshDistanceMaterial: "distance",
  MeshNormalMaterial: "meshnormal",
  MeshBasicMaterial: "meshbasic",
  MeshLambertMaterial: "meshlambert",
  MeshPhongMaterial: "meshphong",
  MeshToonMaterial: "meshtoon",
  MeshStandardMaterial: "meshphysical",
  MeshPhysicalMaterial: "meshphysical",
  MeshMatcapMaterial: "meshmatcap",
  LineBasicMaterial: "meshbasic",
  LineDashedMaterial: "linedashed",
  PointsMaterial: "points",
  ShadowMaterial: "shadow",
  SpriteMaterial: "sprite",
};

const cache = new Map<string, ShaderLibText | undefined>();

/** The contents of the template literal that follows `marker` in `src`. */
function templateAfter(src: string, marker: string): string | undefined {
  const at = src.indexOf(marker);
  if (at < 0) return undefined;
  const open = src.indexOf("`", at);
  const close = open < 0 ? -1 : src.indexOf("`", open + 1);
  return close < 0 ? undefined : src.slice(open + 1, close);
}

/**
 * From the build (`build/three.module.js`): the text the page really gets (the build strips comments and blank lines
 * from the GLSL, so it is what `replace()` has to match). Every chunk is a string constant, and `ShaderChunk` maps
 * the names to them; the material shaders are the `<name>_vert` / `<name>_frag` entries.
 */
function fromBuild(root: string): ShaderLibText | undefined {
  const p = join(root, "build", "three.module.js");
  if (!existsSync(p)) return undefined;
  const src = readFileSync(p, "utf8");
  const start = src.indexOf("const ShaderChunk = {");
  const end = start < 0 ? -1 : src.indexOf("};", start);
  if (end < 0) return undefined;
  const consts = new Map<string, string>();
  for (const m of src.matchAll(/^(?:var|const|let) ([\w$]+) = ("(?:[^"\\\n]|\\.)*");$/gm)) {
    try {
      consts.set(m[1] as string, JSON.parse(m[2] as string) as string);
    } catch {
      // not a plain string constant
    }
  }
  const lib = new Map<string, { vertex: string; fragment: string }>();
  const chunks = new Map<string, string>();
  for (const m of src.slice(start, end).matchAll(/^\s*([\w$]+): ([\w$]+),?$/gm)) {
    const text = consts.get(m[2] as string);
    if (text === undefined) continue;
    const stage = /^(\w+)_(vert|frag)$/.exec(m[1] as string);
    if (!stage) {
      chunks.set(m[1] as string, text);
      continue;
    }
    const entry = lib.get(stage[1] as string) ?? { vertex: "", fragment: "" };
    entry[stage[2] === "vert" ? "vertex" : "fragment"] = text;
    lib.set(stage[1] as string, entry);
  }
  return lib.size >= 10 && chunks.size >= 50 ? { lib, chunks } : undefined;
}

/** From the source files, for a package without a build. */
function fromSource(root: string): ShaderLibText | undefined {
  const base = join(root, "src", "renderers", "shaders");
  const libDir = join(base, "ShaderLib");
  const chunkDir = join(base, "ShaderChunk");
  if (!existsSync(libDir) || !existsSync(chunkDir)) return undefined;
  const lib = new Map<string, { vertex: string; fragment: string }>();
  for (const name of readdirSync(libDir)) {
    if (!name.endsWith(".glsl.js")) continue;
    const src = readFileSync(join(libDir, name), "utf8");
    const vertex = templateAfter(src, "export const vertex");
    const fragment = templateAfter(src, "export const fragment");
    if (vertex !== undefined && fragment !== undefined) lib.set(name.slice(0, -8), { vertex, fragment });
  }
  const chunks = new Map<string, string>();
  for (const name of readdirSync(chunkDir)) {
    if (!name.endsWith(".glsl.js")) continue;
    const text = templateAfter(readFileSync(join(chunkDir, name), "utf8"), "export default");
    if (text !== undefined) chunks.set(name.slice(0, -8), text);
  }
  return lib.size >= 10 && chunks.size >= 50 ? { lib, chunks } : undefined;
}

export function shaderLibText(root: string): ShaderLibText | undefined {
  if (cache.has(root)) return cache.get(root);
  const out = fromBuild(root) ?? fromSource(root);
  cache.set(root, out);
  return out;
}

export type PatchVerdict =
  | { kind: "ok" }
  /** The literal is text of a chunk, which is still an `#include` line when onBeforeCompile runs. */
  | { kind: "in-chunk"; chunk: string; included: boolean }
  /** The literal is nowhere in this release's shader for that material. */
  | { kind: "missing"; closest?: string };

/**
 * What `shader.<stage>Shader.replace(literal, ...)` matches in a release. `material` is a ShaderLib file name, or
 * undefined when the material is not known (then only "it is text of a chunk" can be said for certain).
 */
export function patchTarget(text: ShaderLibText, stage: "vertex" | "fragment", literal: string, material?: string): PatchVerdict {
  const tops = material ? [(text.lib.get(material) ?? (material === "distance" ? text.lib.get("distanceRGBA") : undefined))?.[stage]].filter((t): t is string => t !== undefined) : [...text.lib.values()].map((l) => l[stage]);
  if (material && !tops.length) return { kind: "ok" };
  if (tops.some((t) => t.includes(literal))) return { kind: "ok" };
  for (const [chunk, glsl] of text.chunks) {
    if (glsl.includes(literal)) return { kind: "in-chunk", chunk, included: tops.some((t) => t.includes(`#include <${chunk}>`)) };
  }
  if (!material) return { kind: "ok" };
  return { kind: "missing" };
}
