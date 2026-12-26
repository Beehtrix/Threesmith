import { closeSync, fstatSync, openSync, readdirSync, readFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";

export interface SourceFile {
  /** Path relative to the reviewed root, posix separators. */
  path: string;
  raw: string;
  /** Same length as raw, comments blanked out (newlines kept) so offsets and lines match. */
  text: string;
  /** Names imported from three / three/webgpu (local -> imported). */
  named: Map<string, string>;
  /** Local names that hold the whole three namespace (usually THREE). */
  namespaces: Set<string>;
  /** Where the namespace came from: "three" or "three/webgpu". */
  namespaceFrom: Map<string, string>;
  usesThree: boolean;
  /** The file imports React Three Fiber or drei (R3F creates the renderer, loop, resize and disposal itself). */
  r3f: boolean;
  /** Offsets of the quoted strings that read as prose (see inProse). Only for script files, not HTML. */
  prose?: number[];
}

const EXT = new Set([".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".html", ".htm", ".vue", ".svelte"]);
const SKIP_DIR = new Set(["node_modules", "dist", "build", ".git", ".next", ".nuxt", "coverage", "out", ".threesmith", ".svelte-kit", "vendor"]);
const MAX_BYTES = 1_000_000;
/** The Draco and Basis decoder builds copied from three (three_decoders): vendor code, not the project's. */
const DECODER_FILE = /^(?:draco_(?:decoder|wasm_wrapper|encoder)|basis_transcoder)\.js$/;

/** A `/` after one of these starts a regular expression, not a division. */
const REGEX_AFTER = new Set(["(", ",", "=", ":", "[", "!", "&", "|", "?", "{", ";", "+", "-", "*", "%", "~", "^", ">", "\n"]);
const REGEX_AFTER_WORD = /(?:^|[^\w$.])(?:return|typeof|case|in|of|void|delete|throw|new|else|do|yield|await)$/;

/**
 * What regexEnd learned about one text, for a caller that walks it front to back: the last class that ran to the end
 * of its line without a `]`. Without it a long line of `(/[` is scanned again from every `/`: quadratic.
 */
export interface RegexScan {
  from: number;
  to: number;
}

/** A fresh RegexScan: make one per pass over a text, and pass it to every regexEnd call of that pass. */
export const regexScan = (): RegexScan => ({ from: -1, to: -1 });

/**
 * What one lexical pass learned about a text: matching delimiters (outside strings, templates, comments and regex
 * literals), which `)` ends a control condition, and which `}` ends a statement block. Built once per text and cached,
 * so a walk over thousands of `)` does not rescan the prefix every time and punctuation in a string is never syntax.
 */
interface DelimiterIndex {
  match: Int32Array;
  control: Uint8Array;
  block: Uint8Array;
}

const delimiterCache: { text: string; index: DelimiterIndex }[] = [];

/** True when the `class` keyword at `classAt` starts a class declaration rather than a class expression. */
function classOpensBlock(src: string, classAt: number): boolean {
  let at = classAt - 1;
  for (;;) {
    while (at >= 0 && /\s/.test(src[at] as string)) at--;
    if (at < 0) return true;
    const ch = src[at] as string;
    if (/[A-Za-z_$]/.test(ch)) {
      const w = /([A-Za-z_$][\w$]*)$/.exec(src.slice(Math.max(0, at - 20), at + 1))?.[1] ?? "";
      if (w === "export" || w === "default" || w === "declare" || w === "abstract") {
        at -= w.length;
        continue;
      }
      // `new class {}`, `return class {}`, `yield class {}`: a class expression, so its body is an expression
      return !/^(?:new|return|yield|await|throw|case|of|in|void|typeof|delete|instanceof)$/.test(w);
    }
    return ch === ";" || ch === "{" || ch === "}";
  }
}

/** True when the `{` at `open` starts a statement block (not an object literal or expression body). */
function braceOpensBlock(src: string, open: number, match: Int32Array): boolean {
  let k = open - 1;
  while (k >= 0 && /\s/.test(src[k] as string)) k--;
  if (k < 0) return true;
  const prev = src[k] as string;
  if (prev === ";" || prev === "{" || prev === "}") return true;
  if (prev === ")") {
    const paren = match[k] as number;
    if (paren < 0) return false;
    const before = src.slice(Math.max(0, paren - 30), paren);
    if (/(?:^|[^\w$.?#])(?:if|while|for(?:\s+await)?|with|switch|catch)\s*$/.test(before)) return true;
    // `class A extends base() {`, `new class extends mixin(Base) {`: the `)` ends a heritage call, not a signature
    const heritage = /(?<![\w$.])class\b[^{};]*\bextends\b[^{};]*$/.exec(src.slice(Math.max(0, paren - 500), paren));
    if (heritage) {
      const classAt = Math.max(0, paren - 500) + heritage.index + heritage[0].search(/\bclass\b/);
      return classOpensBlock(src, classAt);
    }
    // a function or method signature: `function f() {`, `m() {`, `constructor() {`
    const p = paren - 1;
    if (p < 0 || !/[A-Za-z_$)\]]/.test(src[p] as string)) return false;
    if (/\b(?:return|typeof|void|await|yield|delete|in|of|new)\s*$/.test(before)) return false;
    // `const n = function f() {} / 2`: a function expression body is an expression, so `/` divides it
    const head = src.slice(Math.max(0, paren - 100), paren);
    // skip comments and whitespace between the function keyword, optional `*` and optional name
    const gap = String.raw`(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*)*`;
    const fm = new RegExp(String.raw`(?<![\w$])function${gap}(?:\*${gap})?(?:[A-Za-z_$][\w$]*${gap})?$`).exec(head);
    if (fm) {
      let at = paren - fm[0].length - 1;
      let expr = false;
      for (;;) {
        while (at >= 0 && /\s/.test(src[at] as string)) at--;
        if (at < 0) break;
        const asyncAt = at - 4;
        if (asyncAt >= 0 && src.slice(asyncAt, at + 1) === "async" && !/[\w$]/.test(src[asyncAt - 1] ?? "")) {
          at = asyncAt - 1;
          continue;
        }
        const beforeFn = src[at] as string;
        expr = "=([,:?&|!+-*/%^~<>".includes(beforeFn);
        if (/[A-Za-z_$]/.test(beforeFn)) {
          const w = /([A-Za-z_$][\w$]*)$/.exec(src.slice(Math.max(0, at - 20), at + 1))?.[1];
          expr = Boolean(w && /^(?:return|yield|await|throw|case|default|typeof|void|new|in|of)$/.test(w));
        }
        break;
      }
      return !expr;
    }
    return true;
  }
  if (prev === ">") return false; // `=> {` arrow body
  const word = /([A-Za-z_$][\w$]*)$/.exec(src.slice(Math.max(0, k - 20), k + 1))?.[1];
  if (word === "class") return classOpensBlock(src, k - word.length + 1);
  if (word && /^(?:else|try|finally|do|interface|enum|namespace)$/.test(word)) return true;
  const before = src.slice(Math.max(0, k - 120), k + 1);
  const cm = /\bclass\b[^{};]*$/.exec(before);
  if (cm) return classOpensBlock(src, Math.max(0, k - 120) + cm.index);
  return /\bstatic\s*$/.test(before);
}

/** End (exclusive) of the regex literal that starts at `i`, or `i + 1` when it ends before any closer. */
function skipRegex(src: string, i: number): number {
  let inClass = false;
  let j = i + 1;
  for (; j < src.length; j++) {
    const c = src[j];
    if (c === "\n") return j;
    if (c === "\\") j++;
    else if (c === "[") inClass = true;
    else if (c === "]") inClass = false;
    else if (c === "/" && !inClass) {
      j++;
      while (j < src.length && /[a-z]/.test(src[j] as string)) j++;
      return j;
    }
  }
  return j;
}

function delimiterIndex(src: string): DelimiterIndex {
  for (const c of delimiterCache) if (c.text === src) return c.index;
  const n = src.length;
  const match = new Int32Array(n).fill(-1);
  const control = new Uint8Array(n);
  const block = new Uint8Array(n);
  interface Delim {
    open: number;
    ch: string;
    control: boolean;
    block: boolean;
    dead: boolean;
  }
  // per delimiter kind, openers in source order: an unmatched closer costs nothing, each opener is popped once
  const openers: Record<string, Delim[]> = { "(": [], "{": [], "[": [] };
  const stack: Delim[] = [];
  const push = (d: Delim): void => {
    stack.push(d);
    openers[d.ch]?.push(d);
  };
  let i = 0;
  while (i < n) {
    const c = src[i] as string;
    const top = stack[stack.length - 1];
    if (top?.ch === "`") {
      // template literal text: only escapes, the closing backtick and `${` matter
      if (c === "\\") i += 2;
      else if (c === "`") {
        stack.pop();
        i++;
      } else if (c === "$" && src[i + 1] === "{") {
        push({ open: i + 1, ch: "{", control: false, block: false, dead: false });
        i += 2;
      } else i++;
      continue;
    }
    if (c === "/") {
      const d = src[i + 1];
      if (d === "/") {
        while (i < n && src[i] !== "\n") i++;
        continue;
      }
      if (d === "*") {
        const e = src.indexOf("*/", i + 2);
        i = e === -1 ? n : e + 2;
        continue;
      }
      if (d === undefined || d === ">" || d === "\n") {
        i++;
        continue;
      }
      let k = i - 1;
      while (k >= 0 && (src[k] === " " || src[k] === "\t")) k--;
      const prev = k < 0 ? "\n" : (src[k] as string);
      let regex: boolean;
      if (prev === ")") regex = control[k] === 1;
      else if (prev === "}") regex = block[k] === 1;
      else if (REGEX_AFTER.has(prev)) regex = !(prev === ">" && src[k - 1] !== "=");
      else regex = /[a-z]/.test(prev) && REGEX_AFTER_WORD.test(src.slice(Math.max(0, k - 10), k + 1));
      i = regex ? skipRegex(src, i) : i + 1;
      continue;
    }
    if (c === "`") {
      // code: a backtick starts a template literal (template text is handled above while it is on top of the stack)
      push({ open: i, ch: "`", control: false, block: false, dead: false });
      i++;
      continue;
    }
    if (c === "\"" || c === "'") {
      i++;
      while (i < n) {
        const e = src[i];
        if (e === c || e === "\n") break;
        i += e === "\\" ? 2 : 1;
      }
      if (i < n && src[i] === c) i++;
      continue;
    }
    if (c === "(" || c === "{" || c === "[") {
      // `.with(` and `?.with(` are method calls, not the `with` statement
      let isControl = false;
      if (c === "(") {
        // a JavaScript identifier boundary, not `\b`: `$if(` is a function call, and `.with(` is a method
        isControl = /(?:^|[^\w$.?#])(?:if|while|for(?:\s+await)?|with)\s*$/.test(src.slice(Math.max(0, i - 20), i));
      }
      const isBlock = c === "{" && braceOpensBlock(src, i, match);
      push({ open: i, ch: c, control: isControl, block: isBlock, dead: false });
    } else if (c === ")" || c === "}" || c === "]") {
      const open = c === ")" ? "(" : c === "}" ? "{" : "[";
      // tolerant: pop to the nearest matching opener, so an unbalanced brace cannot corrupt later pairs
      const list = openers[open] as Delim[];
      while (list.length && (list[list.length - 1] as Delim).dead) list.pop();
      const matched = list.pop();
      if (matched) {
        while (stack.length && stack[stack.length - 1] !== matched) (stack.pop() as Delim).dead = true;
        stack.pop();
        match[matched.open] = i;
        match[i] = matched.open;
        if (matched.control) control[i] = 1;
        if (matched.block) block[i] = 1;
      }
    }
    i++;
  }
  const index: DelimiterIndex = { match, control, block };
  delimiterCache.unshift({ text: src, index });
  if (delimiterCache.length > 4) delimiterCache.pop();
  return index;
}

/** The offset of the `(` or `{` that matches the closer at `close`, or -1. */
function openerOf(src: string, close: number): number {
  return delimiterIndex(src).match[close] as number;
}

/** True when the `)` at `close` ends the condition of `if`, `while`, `for` or `with`, so the next `/` starts a regex. */
function closesControlParen(src: string, close: number): boolean {
  return delimiterIndex(src).control[close] === 1;
}

/** True when the `}` at `close` ends a statement block (not an object literal or expression), so the next `/` starts a regex. */
function closesBlockBrace(src: string, close: number): boolean {
  return delimiterIndex(src).block[close] === 1;
}

/**
 * The end (exclusive) of the regular expression literal that starts at `i`, or -1 when the `/` there is a division
 * (or the closing `/` of a tag). A literal ends on its own line; `/` inside a `[...]` class does not end it. `scan`,
 * made by regexScan() for this text, keeps a walk over the whole text linear.
 */
export function regexEnd(src: string, i: number, scan?: RegexScan): number {
  const next = src[i + 1];
  if (next === undefined || next === "/" || next === "*" || next === ">" || next === "\n") return -1;
  let k = i - 1;
  while (k >= 0 && (src[k] === " " || src[k] === "\t")) k--;
  const prev = k < 0 ? "\n" : (src[k] as string);
  if (prev === ")" && closesControlParen(src, k)) {
    // `if (x) /re/.test(y)`: a regex literal starts the statement body
  } else if (prev === "}" && closesBlockBrace(src, k)) {
    // `{ ... } /re/.test(y)`: a regex literal starts the next statement
  } else if (!REGEX_AFTER.has(prev)) {
    if (!/[a-z]/.test(prev) || !REGEX_AFTER_WORD.test(src.slice(Math.max(0, k - 10), k + 1))) return -1;
  } else if (prev === ">" && src[k - 1] !== "=") return -1; // a tag or a comparison, not `=> /re/`
  let inClass = false;
  let classAt = -1;
  let j = i + 1;
  for (; j < src.length; j++) {
    const c = src[j];
    if (c === "\n") break;
    if (c === "\\") j++;
    else if (c === "[") {
      if (!inClass) {
        // an earlier scan of this text was inside a class from before here to the end of the line, without a `]`:
        // this class cannot close either (both scans read the same escapes from here on), so do not scan again
        if (scan && j >= scan.from && j < scan.to) return -1;
        classAt = j;
      }
      inClass = true;
    } else if (c === "]") inClass = false;
    else if (c === "/" && !inClass) {
      j++;
      while (j < src.length && /[a-z]/.test(src[j] as string)) j++;
      return j;
    }
  }
  if (inClass && scan) {
    scan.from = classAt;
    scan.to = Math.min(j, src.length);
  }
  return -1;
}

/**
 * The end (exclusive) of the template literal that starts at `i`: `${...}` holds code, which may hold strings and
 * templates of its own. Without recursion, so deep nesting cannot overflow the stack.
 */
function templateEnd(src: string, i: number): number {
  const n = src.length;
  // -1: in template text; a number: the open braces of the `${...}` we are in
  const stack: number[] = [-1];
  i++;
  while (i < n && stack.length) {
    const c = src.charCodeAt(i);
    const top = stack[stack.length - 1]!;
    if (top === -1) {
      if (c === 92) i++;
      else if (c === 96) stack.pop();
      else if (c === 36 /* $ */ && src.charCodeAt(i + 1) === 123) {
        stack.push(0);
        i++;
      }
    } else if (c === 96) stack.push(-1);
    else if (c === 123 /* { */) stack[stack.length - 1] = top + 1;
    else if (c === 125 /* } */) {
      if (top === 0) stack.pop();
      else stack[stack.length - 1] = top - 1;
    } else if (c === 34 || c === 39) {
      i++;
      while (i < n && src.charCodeAt(i) !== c && src.charCodeAt(i) !== 10) i += src.charCodeAt(i) === 92 ? 2 : 1;
    }
    i++;
  }
  return Math.min(i, n);
}

interface Scanned {
  text: string;
  /** Start and end offsets (inside the quotes) of the '...' and "..." strings that hold whitespace: prose, not names or paths. */
  prose: number[];
}

/** One pass over the source: comments blanked, strings and regular expression literals kept, prose strings noted. */
function scanSource(src: string): Scanned {
  const out: string[] = [];
  const prose: number[] = [];
  let i = 0;
  let from = 0; // start of the pending run of text that is copied as it is
  const n = src.length;
  const regexes = regexScan();
  while (i < n) {
    const c = src.charCodeAt(i);
    if (c === 47 /* / */) {
      const d = src.charCodeAt(i + 1);
      if (d === 47) {
        out.push(src.slice(from, i));
        const start = i;
        while (i < n && src.charCodeAt(i) !== 10) i++;
        out.push(" ".repeat(i - start));
        from = i;
      } else if (d === 42 /* * */) {
        out.push(src.slice(from, i));
        const close = src.indexOf("*/", i + 2);
        const end = close === -1 ? n : close + 2;
        out.push(src.slice(i, end).replace(/[^\n]/g, " "));
        i = end;
        from = i;
      } else {
        const end = regexEnd(src, i, regexes);
        i = end === -1 ? i + 1 : end;
      }
    } else if (c === 96 /* ` */) {
      i = templateEnd(src, i);
    } else if (c === 34 /* " */ || c === 39 /* ' */) {
      const start = ++i;
      let space = false;
      while (i < n) {
        const e = src.charCodeAt(i);
        if (e === c || e === 10) break;
        if (e === 92 /* \ */) i++;
        else if (e === 32 || e === 9) space = true;
        i++;
      }
      if (i > n) i = n;
      if (src.charCodeAt(i) === c) {
        if (space) prose.push(start, i);
        i++;
      }
    } else i++;
  }
  out.push(src.slice(from));
  return { text: out.join(""), prose };
}

/** Blank out // and block comments, keeping string contents and line structure. */
export function stripComments(src: string): string {
  return scanSource(src).text;
}

/** Is this offset inside a quoted string that reads as prose (it holds whitespace)? `prose` comes from makeSourceFile. */
export function inProse(file: Pick<SourceFile, "prose">, offset: number): boolean {
  const p = file.prose;
  if (!p?.length) return false;
  let lo = 0;
  let hi = p.length / 2 - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (offset < p[mid * 2]!) hi = mid - 1;
    else if (offset >= p[mid * 2 + 1]!) lo = mid + 1;
    else return true;
  }
  return false;
}

export function lineOf(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

export function lineText(raw: string, line: number): string {
  return (raw.split("\n")[line - 1] ?? "").trim().slice(0, 160);
}

/**
 * For every "{" of a text the offset of the "}" that closes it (-1 when none does), counted once per text: asking
 * for one block at a time reads a file with thousands of unclosed braces to its end again and again.
 */
const braceCache: { text: string; close: Int32Array }[] = [];
function bracePairs(text: string): Int32Array {
  for (const c of braceCache) if (c.text === text) return c.close;
  const close = new Int32Array(text.length).fill(-1);
  const stack: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 123) stack.push(i);
    else if (ch === 125 && stack.length) close[stack.pop() as number] = i;
  }
  braceCache.unshift({ text, close });
  if (braceCache.length > 4) braceCache.pop();
  return close;
}

/** Return the {...} block starting at the first "{" at or after `from`, and its start offset. */
export function blockAt(text: string, from: number): { start: number; end: number } | undefined {
  const open = text.indexOf("{", from);
  if (open === -1) return undefined;
  if (text.length >= 4096) {
    const end = bracePairs(text)[open] as number;
    return end < 0 ? undefined : { start: open, end };
  }
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return { start: open, end: i };
    }
  }
  return undefined;
}

const THREE_MODULES = new Set(["three", "three/webgpu"]);

function parseImports(text: string, file: SourceFile): void {
  for (const m of text.matchAll(/import\s+(?:type\s+)?([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/g)) {
    const spec = m[2] ?? "";
    if (!THREE_MODULES.has(spec)) continue;
    file.usesThree = true;
    const clause = m[1] ?? "";
    const ns = /\*\s+as\s+([A-Za-z_$][\w$]*)/.exec(clause);
    if (ns?.[1]) {
      file.namespaces.add(ns[1]);
      file.namespaceFrom.set(ns[1], spec);
    }
    const braces = /\{([\s\S]*)\}/.exec(clause);
    if (braces) {
      for (const part of (braces[1] ?? "").split(",")) {
        const p = part.trim().replace(/^type\s+/, "");
        if (!p) continue;
        const [imported, local] = p.split(/\s+as\s+/);
        if (imported) file.named.set(local ?? imported, imported);
      }
    }
  }
  if (/(?<!['"`\w$.])THREE\.[A-Z]/.test(text) || /(?:unpkg\.com|jsdelivr\.net|cdnjs\.cloudflare\.com)[^'"\s]*three/.test(text)) {
    file.usesThree = true;
    if (!file.namespaces.size) {
      file.namespaces.add("THREE");
      file.namespaceFrom.set("THREE", "three");
    }
  }
  if (/from\s+['"]three\/(?:addons|examples)\//.test(text) || /['"]three\/addons\//.test(text)) file.usesThree = true;
  if (/from\s+['"]three\/(?:tsl|src\/)/.test(text)) file.usesThree = true;
  if (/from\s+['"]@react-three\/(?:fiber|drei)['"]/.test(text)) {
    file.r3f = true;
    file.usesThree = true;
  }
}

export function makeSourceFile(path: string, raw: string): SourceFile {
  const scanned = scanSource(raw);
  const file: SourceFile = {
    path,
    raw,
    text: scanned.text,
    ...(/\.(?:[cm]?[jt]s|[jt]sx)$/.test(path) ? { prose: scanned.prose } : {}),
    named: new Map(),
    namespaces: new Set(),
    namespaceFrom: new Map(),
    usesThree: false,
    r3f: false,
  };
  parseImports(file.text, file);
  return file;
}

export interface Collected {
  files: SourceFile[];
  packageJson?: { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
  skipped: number;
  /** Copies of three itself (a build file, an addon) found in the project: three's code, not the project's, so not reviewed. */
  vendored: string[];
}

/**
 * Is this file a copy of three's own code? A build (three.module.js, three.core.js: the licence header) or an addon
 * (OrbitControls.js and the like carry `@three_import` in their docs). Vendored copies are not the project's code.
 */
export function isVendoredThree(text: string): boolean {
  const head = text.slice(0, 400);
  if (/Copyright 2010-\d{4} Three\.js Authors/.test(head) || /^\s*\/\/ threejs\.org\/license/.test(head)) return true;
  return text.includes(" * @three_import import ");
}

/** Is `dir` inside the three package itself (someone reviews three's own addons)? */
function insideThree(dir: string): boolean {
  let d = resolve(dir);
  for (let i = 0; i < 12; i++) {
    const text = readLimited(join(d, "package.json"));
    if (text !== undefined) {
      try {
        return (JSON.parse(text) as { name?: string }).name === "three";
      } catch {
        return false;
      }
    }
    const up = dirname(d);
    if (up === d) break;
    d = up;
  }
  return false;
}

/** Read a file without a check-then-read gap: open it once, check its size on the handle, read from the handle. */
export function readLimited(path: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    if (fstatSync(fd).size > MAX_BYTES) return undefined;
    return readFileSync(fd, "utf8");
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function collect(root: string): Collected {
  const files: SourceFile[] = [];
  let skipped = 0;
  const vendored: string[] = [];
  let skipVendored = false;
  let packageJson: Collected["packageJson"];
  const parsePackage = (text: string | undefined): Collected["packageJson"] => {
    try {
      return text ? (JSON.parse(text) as Collected["packageJson"]) : undefined;
    } catch {
      return undefined;
    }
  };
  const addFile = (path: string, base: string): void => {
    const name = path.split(/[\\/]/).pop() ?? "";
    if (!EXT.has(extname(path)) || name.includes(".min.") || name.endsWith(".d.ts") || DECODER_FILE.test(name)) return;
    const text = readLimited(path);
    if (text === undefined) {
      skipped++;
      return;
    }
    const rel = relative(base, path).split("\\").join("/");
    if (skipVendored && isVendoredThree(text)) {
      vendored.push(rel);
      return;
    }
    files.push(makeSourceFile(rel, text));
  };
  const walk = (dir: string, base: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const p = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIR.has(entry.name) || entry.name.startsWith(".")) continue;
        walk(p, base);
      } else if (entry.isFile()) addFile(p, base);
    }
  };
  let base = root;
  try {
    // a folder is walked: three's own files in it are skipped (not when the folder is part of three itself)
    skipVendored = !insideThree(root);
    walk(root, root);
  } catch (e) {
    // a single file was given
    if ((e as NodeJS.ErrnoException).code !== "ENOTDIR") throw e;
    base = join(root, "..");
    skipVendored = false; // a file named on purpose is reviewed
    addFile(root, base);
  }
  packageJson = parsePackage(readLimited(join(base, "package.json")));
  return { files, ...(packageJson ? { packageJson } : {}), skipped, vendored };
}
