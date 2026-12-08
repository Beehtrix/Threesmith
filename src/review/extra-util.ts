import { closeOf, loopBodies, stringEnd } from "./parse.js";
import { regexEnd, regexScan, type SourceFile } from "./source.js";
import type { Ctx } from "./types.js";

/**
 * Helpers shared by the framework rule files (React Three Fiber, physics, postprocessing, server rendering,
 * accessibility, raycasting). All of them keep offsets, so a match in a masked text is an offset in the file.
 */

export interface Range {
  start: number;
  end: number;
}

/** `text` with the contents of every string and regular expression literal blanked (quotes and newlines kept, same length). */
export function maskStrings(text: string): string {
  const out = text.split("");
  const regexes = regexScan();
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "/") {
      // a regular expression literal is not code either, and a quote inside one (/"/g) opens no string
      const end = regexEnd(text, i, regexes);
      if (end < 0) continue;
      const close = text.lastIndexOf("/", end - 1);
      for (let j = i + 1; j < close; j++) out[j] = " ";
      i = end - 1;
      continue;
    }
    if (c !== '"' && c !== "'" && c !== "`") continue;
    const end = Math.min(stringEnd(text, i), text.length);
    for (let j = i + 1; j < end; j++) if (out[j] !== "\n") out[j] = " ";
    i = end;
  }
  return out.join("");
}

/** True when the file imports from a module whose specifier matches `spec` (static, dynamic or require). */
export function importsFrom(f: SourceFile, spec: RegExp): boolean {
  for (const m of f.text.matchAll(/(?:\bfrom|\bimport|\brequire\s*\()\s*['"]([^'"\n]+)['"]/g)) if (spec.test(m[1] ?? "")) return true;
  return false;
}

/** Local names a file binds to a module: the namespace or default name, and the named imports (local -> imported). */
export function bindings(f: SourceFile, spec: RegExp): { names: Map<string, string>; namespaces: string[] } {
  const names = new Map<string, string>();
  const namespaces: string[] = [];
  for (const m of f.text.matchAll(/\bimport\b/g)) {
    // the clause up to the module string, read without a backtracking pattern
    const rest = f.text.slice((m.index ?? 0) + 6, (m.index ?? 0) + 2006);
    const head = /^[^'"();]*/.exec(rest)?.[0] ?? "";
    const quote = rest[head.length];
    if (quote !== "'" && quote !== '"') continue;
    const clause = head.trimEnd();
    if (!clause.endsWith("from") || /^\s*type\b/.test(clause)) continue;
    const close = rest.indexOf(quote, head.length + 1);
    if (close < 0 || !spec.test(rest.slice(head.length + 1, close))) continue;
    const body = clause.slice(0, -4);
    const star = /\*\s*as\s+([\w$]+)/.exec(body);
    if (star?.[1]) namespaces.push(star[1]);
    const def = /^\s*([\w$]+)\s*(?:,|$)/.exec(body);
    if (def?.[1]) namespaces.push(def[1]);
    const open = body.indexOf("{");
    const end = body.indexOf("}", open + 1);
    if (open < 0 || end < 0) continue;
    for (const part of body.slice(open + 1, end).split(",")) {
      const p = part.trim().replace(/^type\s+/, "");
      if (!p) continue;
      const [imported, local] = p.split(/\s+as\s+/);
      if (imported) names.set((local ?? imported).trim(), imported.trim());
    }
  }
  return { names, namespaces };
}

/** Bodies of the callbacks passed straight to `useFrame(...)`. */
export function useFrameBodies(f: SourceFile): Range[] {
  return loopBodies(f).filter((b) => /\buseFrame\s*\(\s*(?:async\s*)?(?:function\s*\w*\s*\([^)]*\)|\([^)]*\)\s*=>|[\w$]+\s*=>)\s*$/.test(f.text.slice(Math.max(0, b.start - 200), b.start)));
}

/** Is `at` directly in the block that opens at `open` (not in a nested `{}` such as an `if` or a callback)? */
export function directlyIn(text: string, open: number, at: number): boolean {
  let depth = 0;
  for (let i = open + 1; i < at; i++) {
    const c = text[i];
    if (c === '"' || c === "'" || c === "`") {
      i = stringEnd(text, i);
      continue;
    }
    if (c === "{") depth++;
    else if (c === "}") depth--;
  }
  return depth === 0;
}

/** The body `{...}` of the function whose `(` parameters start at or after `from` (an arrow or a function). */
export function functionBodyAfter(text: string, from: number): Range | undefined {
  const m = /^\s*(?:async\s*)?(?:function\b[^(]{0,80})?(?:\(|([\w$]+)\s*=>)/.exec(text.slice(from, from + 200));
  if (!m) return undefined;
  let i = from + m[0].length;
  if (!m[1]) {
    const close = closeOf(text, i - 1);
    if (close < 0) return undefined;
    i = close + 1;
  }
  const open = /^\s*(?::[^={]{0,80})?(?:=>\s*)?\{/.exec(text.slice(i, i + 120));
  if (!open) return undefined;
  const start = i + open[0].length - 1;
  const end = closeOf(text, start);
  return end < 0 ? undefined : { start, end };
}

/**
 * The code a module runs when it is imported: `text` with strings blanked and with every function, class and
 * statement block blanked (object and array literals stay, they are evaluated). For `.vue`, `.svelte` and `.html`
 * only what is inside `<script>` is kept.
 */
export function moduleScope(f: SourceFile): string {
  const text = maskStrings(f.text);
  const out = text.split("");
  const blank = (a: number, b: number): void => {
    for (let i = Math.max(0, a); i < b && i < out.length; i++) if (out[i] !== "\n") out[i] = " ";
  };
  if (/\.(?:vue|svelte|html?)$/.test(f.path)) {
    let last = 0;
    for (const m of text.matchAll(/<script\b[^>]*>/gi)) {
      const from = (m.index ?? 0) + m[0].length;
      const lower = text.toLowerCase();
      const to = lower.indexOf("</script", from);
      blank(last, from);
      last = to < 0 ? text.length : to;
    }
    blank(last, text.length);
  }
  for (let i = 0; i < text.length; i++) {
    if (out[i] === "{") {
      let j = i - 1;
      while (j >= 0 && /\s/.test(text[j] as string)) j--;
      const prev = text[j] ?? "";
      // an object literal follows = ( , : [ ? or `return`; everything else opens a block that runs later or not at all
      // (arrow bodies are blanked by the branch below before their brace is reached)
      if (prev && "=(,:[?".includes(prev)) continue;
      const close = closeOf(text, i);
      if (close < 0) break;
      blank(i + 1, close);
      i = close;
    } else if (out[i] === "=" && text[i + 1] === ">") {
      let j = i + 2;
      while (j < text.length && /[ \t]/.test(text[j] as string)) j++;
      if (text[j] === "{") {
        const close = closeOf(text, j);
        if (close < 0) break;
        blank(j + 1, close);
        i = close;
        continue;
      }
      // an expression body: up to the end of the statement
      let depth = 0;
      let k = j;
      for (; k < text.length; k++) {
        const c = text[k];
        if (c === "(" || c === "[" || c === "{") depth++;
        else if (c === ")" || c === "]" || c === "}") {
          if (depth === 0) break;
          depth--;
        } else if ((c === ";" || c === "\n" || c === ",") && depth === 0) break;
      }
      blank(j, k);
      i = k - 1;
    }
  }
  return out.join("");
}

/** All text of the project (every file read), for "does the project ever do X" checks that reach past three files. */
export function everything(ctx: Ctx): string {
  return ctx.files.map((f) => f.text).join("\n");
}

/** A dependency (or dev dependency) of the project's package.json. */
export function hasDep(ctx: Ctx, name: string | RegExp): boolean {
  const deps = { ...(ctx.packageJson?.dependencies ?? {}), ...(ctx.packageJson?.devDependencies ?? {}) };
  return Object.keys(deps).some((d) => (typeof name === "string" ? d === name : name.test(d)));
}

/** The end of the JSX opening tag that starts at `at` (`<Name ...>`), braces and strings skipped; -1 when not found. */
export function tagEnd(text: string, at: number): number {
  for (let i = at + 1; i < text.length && i < at + 4000; i++) {
    const c = text[i];
    if (c === '"' || c === "'" || c === "`") {
      i = stringEnd(text, i);
      continue;
    }
    if (c === "{") {
      const close = closeOf(text, i);
      if (close < 0) return -1;
      i = close;
      continue;
    }
    if (c === ">") return i;
    if (c === "<") return -1;
  }
  return -1;
}
