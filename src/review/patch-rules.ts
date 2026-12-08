import { closeOf, customChunks, esc, shaderChunks, splitTop } from "./parse.js";
import { functionBodyAfter } from "./extra-util.js";
import { MATERIAL_LIB, patchTarget, shaderLibText } from "./shader-lib.js";
import type { PatchVerdict, ShaderLibText } from "./shader-lib.js";
import type { SourceFile } from "./source.js";
import type { Rule } from "./types.js";

/**
 * `onBeforeCompile` patches by literal: `shader.fragmentShader.replace('<text>', ...)`. `String.replace` with a text
 * that is not there returns the string unchanged, so a wrong target is a patch that silently does nothing. When
 * onBeforeCompile runs, the shader is the material's top-level text with its `#include <chunk>` lines still in it, so
 * a line that lives inside a chunk (`gl_FragColor = vec4( outgoingLight, diffuseColor.a );` is in `opaque_fragment`)
 * is never found. Each literal is checked against the shader text of the installed three build.
 */

export interface ShaderPatch {
  file: SourceFile;
  /** Offset of the literal (its opening quote). */
  at: number;
  stage: "vertex" | "fragment";
  literal: string;
  /** Material class the patch is for, when the code shows it (`const m = new THREE.MeshStandardMaterial()`). */
  materialClass?: string;
  /** ShaderLib name of that class; undefined when the material is unknown. */
  material?: string;
  /** The material is known to be something whose shader three does not own (ShaderMaterial, an unknown class). */
  foreign: boolean;
}

/** The value of a plain string literal at `i` (no `${}`, only simple escapes); undefined otherwise. */
function literalValue(text: string, i: number): { value: string; end: number } | undefined {
  const q = text[i];
  if (q !== "'" && q !== '"' && q !== "`") return undefined;
  let out = "";
  for (let j = i + 1; j < text.length; j++) {
    const c = text[j] as string;
    if (c === q) return { value: out, end: j };
    if (c === "\n" && q !== "`") return undefined;
    if (q === "`" && c === "$" && text[j + 1] === "{") return undefined;
    if (c === "\\") {
      const n = text[++j];
      if (n === "n") out += "\n";
      else if (n === "t") out += "\t";
      else if (n === "\\" || n === "'" || n === '"' || n === "`") out += n;
      else if (n === "\n") continue;
      else return undefined;
      continue;
    }
    out += c;
  }
  return undefined;
}

/** The material class a patch belongs to: the receiver of the `onBeforeCompile =` whose callback holds `at`. */
function materialAt(f: SourceFile, at: number): { cls?: string; known: boolean } {
  for (const m of f.text.matchAll(/\.\s*onBeforeCompile\s*=(?!=)/g)) {
    const from = (m.index ?? 0) + m[0].length;
    const body = functionBodyAfter(f.text, from);
    if (!body || at < body.start || at > body.end) continue;
    const recv = /[\w$.]+$/.exec(f.text.slice(Math.max(0, (m.index ?? 0) - 200), m.index ?? 0).trimEnd())?.[0] ?? "";
    if (recv === "this") {
      const before = f.text.slice(0, m.index ?? 0);
      const cls = [...before.matchAll(/class\s+[\w$]+\s+extends\s+(?:[\w$]+\.)?([\w$]+)/g)].pop()?.[1];
      return cls ? { cls, known: true } : { known: false };
    }
    if (!/^[\w$]+$/.test(recv)) return { known: false };
    const classes = new Set([...f.text.matchAll(new RegExp(String.raw`(?<![\w$.])${esc(recv)}\s*(?::\s*[\w$.]+\s*)?=\s*new\s+(?:[\w$]+\.)?([\w$]+)\s*\(`, "g"))].map((x) => x[1] as string));
    return classes.size === 1 ? { cls: [...classes][0] as string, known: true } : { known: false };
  }
  return { known: false };
}

/** Every `x.vertexShader.replace('literal', ...)` / `x.fragmentShader.replace(...)` (chained replaces included). */
export function shaderPatches(files: SourceFile[]): ShaderPatch[] {
  const out: ShaderPatch[] = [];
  for (const f of files) {
    if (!/onBeforeCompile/.test(f.text)) continue;
    for (const m of f.text.matchAll(/[\w$]+\s*\.\s*(vertexShader|fragmentShader)\s*\.\s*replace(?:All)?\s*\(/g)) {
      const stage = m[1] === "vertexShader" ? "vertex" : "fragment";
      let open = (m.index ?? 0) + m[0].length - 1;
      for (let guard = 0; guard < 40; guard++) {
        const close = closeOf(f.text, open);
        if (close < 0) break;
        const first = splitTop(f.text.slice(open + 1, close))[0];
        if (first) {
          const at = open + 1 + first.at + (first.text.length - first.text.trimStart().length);
          const lit = literalValue(f.text, at);
          if (lit && lit.end === open + 1 + first.at + first.text.trimEnd().length - 1 && lit.value.trim()) {
            const mat = materialAt(f, at);
            const material = mat.cls ? MATERIAL_LIB[mat.cls] : undefined;
            out.push({ file: f, at, stage, literal: lit.value, ...(mat.cls ? { materialClass: mat.cls } : {}), ...(material ? { material } : {}), foreign: mat.known && !material });
          }
        }
        const next = /^\s*\.\s*replace(?:All)?\s*\(/.exec(f.text.slice(close + 1, close + 60));
        if (!next) break;
        open = close + next[0].length;
      }
    }
  }
  return out;
}

/** The verdict for a patch in a release, or undefined when nothing certain can be said (so: stay quiet). */
export function patchVerdict(p: ShaderPatch, text: ShaderLibText, own: Set<string> = new Set(), project = p.file.text): PatchVerdict | undefined {
  if (p.foreign) return undefined;
  // text the file itself puts into the shader (an earlier replace, a prepended header) is a fair target
  const raw = p.file.text.slice(p.at + 1, p.at + 1 + Math.max(1, p.literal.length));
  if (p.file.text.split(raw).length > 2) return undefined;
  const include = /^\s*#include\s+<(\w+)>\s*$/.exec(p.literal);
  if (include && (own.has(include[1] as string) || !text.chunks.has(include[1] as string))) return undefined; // shader-patch-target-missing names it
  const v = patchTarget(text, p.stage, p.literal, p.material);
  if (v.kind === "in-chunk" && own.has(v.chunk)) return undefined;
  // the code inlines that chunk itself first (replace('#include <x>', ShaderChunk.x)), so its text is there by then
  if (v.kind === "in-chunk" && new RegExp(String.raw`ShaderChunk\s*(?:\.\s*|\[\s*['"])${esc(v.chunk)}\b`).test(project)) return undefined;
  return v;
}

const short = (s: string): string => {
  const one = s.trim().replace(/\s+/g, " ");
  return one.length > 70 ? `${one.slice(0, 67)}...` : one;
};

/** One sentence for a verdict that is not ok. */
export function describePatch(p: ShaderPatch, v: PatchVerdict, release: number): { message: string; fix: string } | undefined {
  const who = p.materialClass && p.material ? `${p.materialClass}'s ${p.stage} shader` : `the ${p.stage} shader of three's materials`;
  if (v.kind === "in-chunk") {
    return {
      message: `\`${short(p.literal)}\` is text of the chunk \`${v.chunk}\` in three r${release}. When onBeforeCompile runs the shader still holds the line \`#include <${v.chunk}>\`, not the chunk's text, so this replace() matches nothing and the patch silently does nothing.`,
      fix: `Replace the include line and patch the chunk's text there: shader.${p.stage}Shader = shader.${p.stage}Shader.replace('#include <${v.chunk}>', THREE.ShaderChunk.${v.chunk}.replace(<your literal>, <your code>));`,
    };
  }
  if (v.kind === "missing") {
    const inc = /^\s*#include\s+<(\w+)>\s*$/.exec(p.literal);
    return {
      message: inc ? `${who} does not include \`<${inc[1]}>\` in three r${release}, so this replace() matches nothing and the patch silently does nothing.` : `\`${short(p.literal)}\` is not in ${who} in three r${release} (nor in any chunk), so this replace() matches nothing and the patch silently does nothing.`,
      fix: `Print the shader once (console.log(shader.${p.stage}Shader) in onBeforeCompile) and replace a line it really has, usually an #include line; replace() needs the exact text, spaces included.`,
    };
  }
  return undefined;
}

export const PATCH_RULES: Rule[] = [
  {
    id: "shader-patch-literal-missing",
    category: "correctness",
    severity: "error",
    title: "onBeforeCompile replaces text the shader does not have",
    message: "This replace() targets text that is not in the shader when onBeforeCompile runs, so the patch silently does nothing.",
    fix: "Replace an #include line the material's shader really has, and patch the chunk's text through THREE.ShaderChunk.",
    check(ctx, report) {
      if (!ctx.install) return;
      const text = shaderLibText(ctx.install.root);
      // the build and the chunk table must agree, or the tables were not read right
      if (!text || !shaderChunks(ctx.install.root)) return;
      const project = ctx.files.map((f) => f.text).join("\n");
      const own = customChunks(project);
      for (const p of shaderPatches(ctx.files.filter((f) => f.usesThree || /onBeforeCompile/.test(f.text)))) {
        const v = patchVerdict(p, text, own, project);
        const d = v ? describePatch(p, v, ctx.install.release) : undefined;
        if (d) report(p.file, p.at, d);
      }
    },
  },
];
