import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { assignedName, buildExports, callArgs, closeOf, esc, legacy, loopBodies, splitTop, usesOf, whole } from "./parse.js";
import { regexEnd, regexScan, stripComments, type RegexScan, type SourceFile } from "./source.js";
import type { Ctx, Report, Rule } from "./types.js";

/**
 * Rules for loaders, modules, controls, animation, buffers, cameras, shadows, post-processing, React Three Fiber and
 * the deprecations of recent releases. Each comes from a mistake that renders nothing, the wrong thing or slowly, and
 * each version claim was checked against the three source of that release or the migration guide.
 */

const newRe = (cls: string): RegExp => new RegExp(String.raw`new\s+(?:[\w$]+\.)?(?:${cls})\s*\(`, "g");

/** First `new Cls(` in the project, with the variable it is assigned to. */
function created(ctx: Ctx, cls: string): { f: SourceFile; at: number; name?: string }[] {
  const out: { f: SourceFile; at: number; name?: string }[] = [];
  for (const f of ctx.three) {
    for (const m of f.text.matchAll(newRe(cls))) {
      const name = assignedName(f.text, m.index ?? 0);
      out.push({ f, at: m.index ?? 0, ...(name ? { name } : {}) });
    }
  }
  return out;
}

/**
 * `text` with the contents of every string and template literal blanked (newlines kept), so offsets and lines match.
 * Code inside a template's `${ ... }` is kept, because it runs, and strings inside it are blanked too:
 * `${"mesh.getWorldPosition()"}` calls nothing.
 */
function maskStrings(text: string): string {
  type Frame = { template: boolean; braces: number };
  const stack: Frame[] = [{ template: false, braces: 0 }];
  const regexes = regexScan();
  const out: string[] = [];
  const blank = (c: string): string => (c === "\n" ? c : " ");
  let i = 0;
  while (i < text.length) {
    const c = text[i] as string;
    const top = stack[stack.length - 1] as Frame;
    if (top.template) {
      if (c === "\\") {
        out.push(blank(c));
        if (i + 1 < text.length) out.push(blank(text[i + 1] as string));
        i += 2;
      } else if (c === "`") {
        out.push(c);
        stack.pop();
        i++;
      } else if (c === "$" && text[i + 1] === "{") {
        out.push("$", "{");
        stack.push({ template: false, braces: 0 });
        i += 2;
      } else {
        out.push(blank(c));
        i++;
      }
      continue;
    }
    if (c === "/") {
      if (text[i + 1] === "/") {
        const start = i;
        while (i < text.length && text[i] !== "\n") i++;
        for (let j = start; j < i; j++) out.push(" ");
        continue;
      }
      if (text[i + 1] === "*") {
        const start = i;
        const close = text.indexOf("*/", i + 2);
        const end = close < 0 ? text.length : close + 2;
        for (let j = start; j < end; j++) out.push(blank(text[j] as string));
        i = end;
        continue;
      }
      // a regular expression literal is not code either: a quote or a backtick inside one opens no string or
      // template, and a call spelled inside one is not a call
      const end = regexEnd(text, i, regexes);
      if (end > 0) {
        for (let j = i; j < end; j++) out.push(blank(text[j] as string));
        i = end;
        continue;
      }
    }
    if (c === "'" || c === '"') {
      out.push(c);
      i++;
      while (i < text.length) {
        const d = text[i] as string;
        if (d === "\\") {
          out.push(" ");
          if (i + 1 < text.length) out.push(blank(text[i + 1] as string));
          i += 2;
        } else if (d === c) {
          out.push(c);
          i++;
          break;
        } else if (d === "\n") break;
        else {
          out.push(" ");
          i++;
        }
      }
      continue;
    }
    if (c === "`") {
      out.push(c);
      stack.push({ template: true, braces: 0 });
      i++;
      continue;
    }
    if (c === "{") top.braces++;
    else if (c === "}") {
      if (top.braces === 0 && stack.length > 1) {
        out.push("}");
        stack.pop();
        i++;
        continue;
      }
      top.braces--;
    }
    out.push(c);
    i++;
  }
  return out.join("");
}

/** Blank everything outside `<script>` tags in HTML, keeping offsets and newlines. */
function scriptOnly(text: string): string {
  const out = text.split("");
  const blank = (a: number, b: number): void => {
    for (let i = Math.max(0, a); i < b && i < out.length; i++) if (out[i] !== "\n") out[i] = " ";
  };
  const lower = text.toLowerCase();
  // `<!-- ... -->` comments hold no executable code, even when they spell a `<script>` tag
  const inComment = new Uint8Array(text.length);
  for (const m of text.matchAll(/<!--[\s\S]*?-->/g)) {
    const from = m.index ?? 0;
    const to = Math.min(text.length, from + m[0].length);
    for (let i = from; i < to; i++) inComment[i] = 1;
  }
  let last = 0;
  for (const m of text.matchAll(/<script\b[^>]*>/gi)) {
    const open = m.index ?? 0;
    if (inComment[open]) continue;
    const from = open + m[0].length;
    const to = lower.indexOf("</script", from);
    blank(last, from);
    last = to < 0 ? text.length : to;
  }
  blank(last, text.length);
  return out.join("");
}

/** Index after the `>` matching the `<` at `at` in a type argument list, or -1. */
function skipAngleGroup(text: string, at: number): number {
  let depth = 0;
  for (let i = at; i < text.length; i++) {
    const c = text[i] as string;
    if (c === '"' || c === "'" || c === "`") {
      const quote = c;
      i++;
      while (i < text.length && text[i] !== quote) {
        if (text[i] === "\\") i++;
        else if (quote !== "`" && text[i] === "\n") return -1;
        i++;
      }
      if (i >= text.length) return -1;
      continue;
    }
    if (c === "(" || c === "[" || c === "{") {
      const close = closeOf(text, i);
      if (close < 0) return -1;
      i = close;
      continue;
    }
    if (c === "<") depth++;
    else if (c === ">" && text[i - 1] !== "=") {
      depth--;
      if (depth === 0) return i + 1;
    } else if (c === ";" || c === "\n") return -1;
  }
  return -1;
}

/** End (exclusive) of the template literal starting at `start` (the backtick), or -1 when it never closes. */
function templateLiteralEnd(text: string, start: number, limit: number, scan?: RegexScan): number {
  const stack: ("t" | number)[] = ["t"];
  let i = start + 1;
  while (i < limit && stack.length) {
    const top = stack[stack.length - 1] as "t" | number;
    const c = text[i] as string;
    if (top === "t") {
      if (c === "\\") i += 2;
      else if (c === "`") {
        stack.pop();
        i++;
      } else if (c === "$" && text[i + 1] === "{") {
        stack.push(1);
        i += 2;
      } else i++;
      continue;
    }
    if (c === '"' || c === "'") {
      const quote = c;
      i++;
      while (i < limit) {
        if (text[i] === "\\") i += 2;
        else if (text[i] === quote) {
          i++;
          break;
        } else if (text[i] === "\n") break;
        else i++;
      }
      continue;
    }
    if (c === "`") {
      stack.push("t");
      i++;
      continue;
    }
    if (c === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      i = nl < 0 || nl > limit ? limit : nl;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      if (close < 0 || close + 2 > limit) return -1;
      i = close + 2;
      continue;
    }
    if (c === "/") {
      const end = regexEnd(text, i, scan);
      if (end > i) {
        i = end;
        continue;
      }
    }
    if (c === "{") stack[stack.length - 1] = top + 1;
    else if (c === "}") {
      if (top === 1) stack.pop();
      else stack[stack.length - 1] = top - 1;
    }
    i++;
  }
  return stack.length ? -1 : i;
}

/** Parse the head of a JSX tag at `start`: index after the name and type arguments, or -1 when it is not a tag. */
function tagHeadEnd(text: string, start: number): { i: number; done: boolean } | -1 {
  let i = start + 1;
  if (text[i] === "/") i++;
  if (text[i] === ">") return { i: i + 1, done: true };
  if (!/[A-Za-z_$]/.test(text[i] ?? "")) return -1;
  i++;
  while (i < text.length && /[\w$.:-]/.test(text[i] as string)) i++;
  // a TSX generic component (`<Panel<THREE.Mesh>>`) carries type arguments before its attributes
  if (text[i] === "<") {
    const end = skipAngleGroup(text, i);
    if (end < 0) return -1;
    i = end;
  }
  return { i, done: false };
}

const tagEndCache: { text: string; ends: Map<number, number> }[] = [];

function cachedTagEnd(text: string, start: number): number | undefined {
  for (const c of tagEndCache) if (c.text === text) return c.ends.get(start);
  return undefined;
}

function storeTagEnd(text: string, start: number, end: number): void {
  let entry = tagEndCache.find((c) => c.text === text);
  if (!entry) {
    entry = { text, ends: new Map() };
    tagEndCache.unshift(entry);
    if (tagEndCache.length > 4) tagEndCache.pop();
  }
  entry.ends.set(start, end);
}

/**
 * End of a JSX tag starting at `start` (the `<`), or -1 when it is not a tag. Nested JSX tags inside `{...}`
 * attribute expressions are parsed on an explicit stack in the same pass, so each nested endpoint is recorded
 * once for later attribute scans instead of being reparsed from every level.
 */
function jsxTagEnd(text: string, start: number, scan?: RegexScan): number {
  const cached = cachedTagEnd(text, start);
  if (cached !== undefined) return cached;
  const head = tagHeadEnd(text, start);
  if (head === -1) {
    storeTagEnd(text, start, -1);
    return -1;
  }
  if (head.done) {
    storeTagEnd(text, start, head.i);
    return head.i;
  }
  type TagFrame = { start: number; braces: number };
  const stack: TagFrame[] = [{ start, braces: 0 }];
  let i = head.i;
  // a nested candidate that turns out not to be a tag is skipped like an ordinary `<` in the parent expression
  const failed = (): boolean => {
    if (stack.length === 1) return true;
    const frame = stack.pop() as TagFrame;
    i = frame.start + 1;
    return false;
  };
  while (i < text.length) {
    const top = stack[stack.length - 1] as TagFrame;
    const c = text[i] as string;
    if (top.braces === 0) {
      if (c === '"' || c === "'") {
        // a quoted attribute value may hold `>` (or `<`) that is not the end of the tag
        const quote = c;
        i++;
        // JSX attribute strings may span lines and treat backslashes literally; a newline does not end them
        while (i < text.length && text[i] !== quote) i++;
        if (i >= text.length) {
          if (failed()) break;
          continue;
        }
        i++;
        continue;
      }
      if (c === "{") {
        top.braces = 1;
        i++;
        continue;
      }
      if (c === "}") {
        if (failed()) break;
        continue;
      }
      if (c === ">") {
        i++;
        stack.pop();
        storeTagEnd(text, top.start, i);
        if (stack.length === 0) return i;
        continue;
      }
      if (c === "<" || c === ";") {
        if (failed()) break;
        continue;
      }
      i++;
      continue;
    }
    // braces > 0: JavaScript expression inside `{...}`
    if (c === "`") {
      // a template literal inside `{...}` may hold nested templates in its `${...}` expressions
      const end = templateLiteralEnd(text, i, text.length, scan);
      if (end < 0) {
        if (failed()) break;
        continue;
      }
      i = end;
      continue;
    }
    if (c === '"' || c === "'") {
      // JavaScript literals inside `{...}` attribute expressions must not
      // open an attribute string or close the brace depth.
      const quote = c;
      i++;
      while (i < text.length) {
        if (text[i] === "\\") i += 2;
        else if (text[i] === quote) {
          i++;
          break;
        } else if (text[i] === "\n") {
          break;
        } else {
          i++;
        }
      }
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      // a JavaScript comment inside `{...}` is not a regex start, even though its closing `/` looks like one
      const end = text.indexOf("*/", i + 2);
      if (end < 0) {
        if (failed()) break;
        continue;
      }
      i = end + 2;
      continue;
    }
    if (c === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      i = nl < 0 ? text.length : nl;
      continue;
    }
    if (c === "/") {
      // a regular expression inside `{...}` may hold `}` or `>`; skip the whole literal
      const end = regexEnd(text, i, scan);
      if (end > i) {
        i = end;
        continue;
      }
    }
    if (c === "{") {
      top.braces++;
      i++;
      continue;
    }
    if (c === "}") {
      top.braces--;
      i++;
      continue;
    }
    if (c === "<") {
      // nested JSX tag inside a `{...}` attribute expression: record its endpoint in this same pass
      const nested = tagHeadEnd(text, i);
      if (nested !== -1) {
        if (nested.done) {
          storeTagEnd(text, i, nested.i);
          i = nested.i;
          continue;
        }
        stack.push({ start: i, braces: 0 });
        i = nested.i;
        continue;
      }
    }
    i++;
  }
  storeTagEnd(text, start, -1);
  return -1;
}

interface JsxTag {
  start: number;
  end: number;
  kind: "open" | "close" | "self";
  name: string;
}

/** Parse the JSX tag starting at `start` (the `<`), or undefined when it is not a tag. */
function jsxTagAtStart(text: string, start: number, scan?: RegexScan): JsxTag | undefined {
  const end = jsxTagEnd(text, start, scan);
  if (end <= 0) return undefined;
  let inner = text.slice(start + 1, end - 1).trim();
  const closing = inner.startsWith("/");
  if (closing) inner = inner.slice(1).trimStart();
  const self = !closing && /\/$/.test(inner);
  if (self) inner = inner.slice(0, -1).trimEnd();
  const name = /^[A-Za-z_$][\w$.:-]*/.exec(inner)?.[0] ?? "";
  return { start, end, kind: closing ? "close" : self ? "self" : "open", name };
}

const tagRangeCache: { text: string; tags: JsxTag[] }[] = [];

/** Every JSX tag range in `text`, in source order, built once and cached by text. */
function tagRangesOf(text: string, scan?: RegexScan): JsxTag[] {
  for (const c of tagRangeCache) if (c.text === text) return c.tags;
  const tags: JsxTag[] = [];
  let pos = 0;
  while (pos < text.length) {
    const lt = text.indexOf("<", pos);
    if (lt < 0) break;
    const tag = jsxTagAtStart(text, lt, scan);
    if (tag) {
      tags.push(tag);
      pos = tag.end;
    } else pos = lt + 1;
  }
  tagRangeCache.unshift({ text, tags });
  if (tagRangeCache.length > 4) tagRangeCache.pop();
  return tags;
}

/** The tag whose range contains `at`, if any: a binary search over the cached tag ranges. */
function tagContaining(text: string, at: number, scan?: RegexScan): JsxTag | undefined {
  const tags = tagRangesOf(text, scan);
  let lo = 0;
  let hi = tags.length - 1;
  let k = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if ((tags[mid] as JsxTag).start <= at) {
      k = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  const tag = k >= 0 ? (tags[k] as JsxTag) : undefined;
  return tag && at < tag.end ? tag : undefined;
}

/** True when `<...>` at `start` is a TypeScript type-argument or type-parameter list, not JSX. */
function isTypeArgumentList(text: string, start: number, tag: JsxTag): boolean {
  if (tag.name === "") return false;
  const previous = start > 0 ? (text[start - 1] as string) : "";
  // `useRef<THREE.Mesh>(`, `Foo<T>`: a type-argument list directly follows an identifier.
  if (tag.kind === "open" && /[\w$]/.test(previous)) return true;
  // `<T,>` and similar lists are not valid tag names.
  if (!/^[A-Za-z_$][\w$.:-]*$/.test(tag.name)) return true;
  if (tag.kind !== "open") return false;
  const inner = text.slice(start + 1, tag.end - 1).trim();
  // `<T extends X>` or `<T = X>` is a type-parameter list.
  if (/^[A-Za-z_$][\w$]*\s*(?:,|extends\b|=)/.test(inner)) return true;
  // `<T>(x: T) => x` has no closing `</T>` and a parameter list follows it.
  if (inner === tag.name) {
    let k = tag.end;
    while (k < text.length && /\s/.test(text[k] as string)) k++;
    const next = text[k];
    if ((next === "(" || next === "{") && text.indexOf(`</${tag.name}`, tag.end) < 0) return true;
  }
  return false;
}

/** True when `<...>` at `start` begins a JSX element in expression position, not a relational comparison. */
function jsxStartContext(text: string, start: number): boolean {
  let k = start - 1;
  for (;;) {
    while (k >= 0 && (text[k] === " " || text[k] === "\t" || text[k] === "\r")) k--;
    if (k > 0 && text[k] === "/" && text[k - 1] === "*") {
      const open = text.lastIndexOf("/*", k - 2);
      if (open < 0) break;
      k = open - 1;
      continue;
    }
    break;
  }
  if (k < 0) return true;
  const c = text[k] as string;
  if (c === "\n" || "{};,:=(!?&|~+-*[".includes(c)) return true;
  if (c === ">" && text[k - 1] === "=") return true; // `=> <div/>`
  if (/[A-Za-z_$]/.test(c)) {
    const word = /([A-Za-z_$][\w$]*)$/.exec(text.slice(Math.max(0, k - 20), k + 1))?.[1];
    return Boolean(word && /^(?:return|default|case|yield|await|else|do|throw|new|typeof|void|in|of)$/.test(word));
  }
  return false;
}

/** Blank JSX text nodes while keeping `{...}` expression containers executable, in one linear pass. */
function maskJsxText(text: string): string {
  const out = text.split("");
  const regexes = regexScan();
  const blank = (pos: number): void => {
    if (out[pos] !== "\n") out[pos] = " ";
  };
  const skipString = (at: number, limit: number): number => {
    const quote = text[at] as string;
    let i = at + 1;
    while (i < limit) {
      const c = text[i] as string;
      if (c === "\\") i += 2;
      else if (c === quote) return i + 1;
      else if (c === "\n") return i;
      else i++;
    }
    return i;
  };
  type ScanStep =
    | { kind: "js"; start: number; limit: number; stopAtBrace: boolean }
    | { kind: "template"; start: number; limit: number }
    | { kind: "attrs"; tag: JsxTag };
  type ScanGen = Generator<ScanStep, number, number>;
  function* scanTagAttrs(tag: JsxTag): ScanGen {
    // blank the tag and attribute syntax (names, `=`, quotes and their values) so a prop like `box={box}`
    // is not read as a lexical assignment; keep `{...}` expression containers executable
    let j = tag.start;
    const stop = tag.end;
    while (j < stop) {
      const c = text[j] as string;
      if (c === '"' || c === "'") {
        // JSX attribute strings may span lines; blank quotes and content so the later JavaScript string mask
        // cannot read a closing attribute quote as a new opener
        const quote = c;
        let k = j + 1;
        while (k < stop && text[k] !== quote) k++;
        const last = Math.min(k, stop - 1);
        for (let p = j; p <= last; p++) blank(p);
        j = k < stop ? k + 1 : stop;
        continue;
      }
      if (c === "{") {
        const next = yield { kind: "js", start: j + 1, limit: stop, stopAtBrace: true };
        j = next > j ? next : j + 1;
        continue;
      }
      blank(j);
      j++;
    }
    return j;
  }
  function* scanJs(start: number, limit: number, stopAtBrace: boolean): ScanGen {
    let i = start;
    let depth = stopAtBrace ? 1 : 0;
    const openNames = new Map<string, number>();
    let open = 0;
    let textMode = false;
    while (i < limit) {
      const c = text[i] as string;
      if (textMode) {
        if (c === "{") {
          i = yield { kind: "js", start: i + 1, limit, stopAtBrace: true };
          continue;
        }
        if (c === "<") {
          const tag = jsxTagAtStart(text, i, regexes);
          // already inside JSX text: a `<` starts a tag, never a JavaScript type-argument list
          if (tag) {
            yield { kind: "attrs", tag };
            if (tag.kind === "open") {
              openNames.set(tag.name, (openNames.get(tag.name) ?? 0) + 1);
              open++;
            } else if (tag.kind === "close") {
              const count = openNames.get(tag.name) ?? 0;
              if (count > 0) {
                openNames.set(tag.name, count - 1);
                open--;
              }
              if (open === 0) textMode = false;
            }
            i = tag.end;
            continue;
          }
          blank(i);
          i++;
          continue;
        }
        blank(i);
        i++;
        continue;
      }
      if (c === "/" && text[i + 1] === "/") {
        while (i < limit && text[i] !== "\n") i++;
        continue;
      }
      if (c === "/" && text[i + 1] === "*") {
        const close = text.indexOf("*/", i + 2);
        i = close < 0 || close + 2 > limit ? limit : close + 2;
        continue;
      }
      if (c === "'" || c === '"') {
        i = skipString(i, limit);
        continue;
      }
      if (c === "`") {
        i = yield { kind: "template", start: i, limit };
        continue;
      }
      if (c === "/") {
        const end = regexEnd(text, i, regexes);
        if (end > i && end <= limit) {
          i = end;
          continue;
        }
      }
      if (stopAtBrace) {
        if (c === "{") depth++;
        else if (c === "}") {
          depth--;
          if (depth === 0) return i + 1;
        }
      }
      if (c === "<") {
        const tag = jsxTagAtStart(text, i, regexes);
        if (tag && jsxStartContext(text, i) && !isTypeArgumentList(text, i, tag)) {
          if (tag.kind === "self") {
            yield { kind: "attrs", tag };
            i = tag.end;
            continue;
          }
          if (tag.kind === "open") {
            yield { kind: "attrs", tag };
            openNames.set(tag.name, (openNames.get(tag.name) ?? 0) + 1);
            open++;
            textMode = true;
            i = tag.end;
            continue;
          }
        }
      }
      i++;
    }
    return i;
  }
  // template interpolation expressions run JavaScript (and JSX), so scan them with the JSX-aware scanner;
  // template text stays as is and is blanked later by `maskStrings`
  function* scanTemplate(at: number, limit: number): ScanGen {
    let i = at + 1;
    while (i < limit) {
      const c = text[i] as string;
      if (c === "\\") i += 2;
      else if (c === "`") return i + 1;
      else if (c === "$" && text[i + 1] === "{") {
        const next = yield { kind: "js", start: i + 2, limit, stopAtBrace: true };
        i = next > i + 2 ? next : i + 2;
      } else i++;
    }
    return i;
  }
  // an explicit generator stack keeps deeply nested interpolations off the call stack
  const make = (step: ScanStep): ScanGen =>
    step.kind === "js"
      ? scanJs(step.start, step.limit, step.stopAtBrace)
      : step.kind === "template"
        ? scanTemplate(step.start, step.limit)
        : scanTagAttrs(step.tag);
  const stack: ScanGen[] = [];
  let cur = make({ kind: "js", start: 0, limit: text.length, stopAtBrace: false });
  let sent = 0;
  for (;;) {
    const r = cur.next(sent);
    if (r.done) {
      if (stack.length === 0) break;
      cur = stack.pop() as ScanGen;
      sent = r.value;
    } else {
      stack.push(cur);
      cur = make(r.value);
      sent = 0;
    }
  }
  return out.join("");
}

/** Blank markup text outside `<script>` in Vue and Svelte files, keeping `{ ... }` template expressions executable. */
function maskComponent(text: string, vue: boolean): string {
  const out = text.split("");
  const lower = text.toLowerCase();
  // `<!-- ... -->` comments hold no executable code, even when they spell an interpolation or a directive
  const inComment = new Uint8Array(text.length);
  for (const m of text.matchAll(/<!--[\s\S]*?-->/g)) {
    const from = m.index ?? 0;
    const to = Math.min(text.length, from + m[0].length);
    for (let i = from; i < to; i++) inComment[i] = 1;
  }
  const scan = regexScan();
  // script bodies are JavaScript, not markup: a directive spelling inside one is text, not an attribute
  const scripts: { open: number; from: number; to: number }[] = [];
  const inScript = new Uint8Array(text.length);
  for (const m of text.matchAll(/<script\b[^>]*>/gi)) {
    const open = m.index ?? 0;
    const from = open + m[0].length;
    const to = lower.indexOf("</script", from);
    const end = to < 0 ? text.length : to;
    scripts.push({ open, from, to: end });
    for (let i = from; i < end; i++) inScript[i] = 1;
    if (to < 0) break;
  }
  // markup tag ranges: Vue `{{ ... }}` interpolations are evaluated only in template text, not in static attributes
  const inTag = new Uint8Array(text.length);
  // `v-pre` disables compilation for its element and descendants: interpolations and directives there are literal
  const inVPre = new Uint8Array(text.length);
  if (vue) {
    const tags = tagRangesOf(text, scan);
    for (const tag of tags) {
      for (let i = tag.start; i < tag.end; i++) inTag[i] = 1;
    }
    const closeEnds = new Map<number, number>();
    const stacks = new Map<string, number[]>();
    for (const tag of tags) {
      if (tag.name === "") continue;
      if (tag.kind === "open") {
        const stack = stacks.get(tag.name) ?? [];
        stack.push(tag.start);
        stacks.set(tag.name, stack);
      } else if (tag.kind === "close") {
        const start = stacks.get(tag.name)?.pop();
        if (start !== undefined) closeEnds.set(start, tag.end);
      }
    }
    const diff = new Int32Array(text.length + 1);
    for (const tag of tags) {
      if (tag.name === "" || (tag.kind !== "open" && tag.kind !== "self")) continue;
      if (!/(?:^|\s)v-pre(?=\s|=|\/|>|$)/.test(text.slice(tag.start, tag.end))) continue;
      const end = tag.kind === "self" ? tag.end : (closeEnds.get(tag.start) ?? text.length);
      diff[tag.start] = (diff[tag.start] as number) + 1;
      diff[end] = (diff[end] as number) - 1;
    }
    let depth = 0;
    for (let i = 0; i < text.length; i++) {
      depth += diff[i] as number;
      if (depth > 0) inVPre[i] = 1;
    }
  }
  // Vue bindings and directives (`:title="..."`, `v-if="..."`, `@click="..."`) hold executable JavaScript
  // in a quoted attribute value. Keep the value text (its quotes get blanked) so maskStrings does not
  // erase it as a JavaScript string.
  const keep = new Uint8Array(text.length);
  // true only for an offset inside an actual opening or self-closing tag, not rendered text that spells a directive
  const inOpeningTag = (at: number, end: number): boolean => {
    if (inComment[at] || inScript[at] || inVPre[at]) return false;
    const host = tagContaining(text, at, scan);
    return (
      !!host &&
      host.name !== "" &&
      (host.kind === "open" || host.kind === "self") &&
      at >= host.start &&
      end <= host.end
    );
  };
  for (const m of text.matchAll(/(?:^|\s)(?:v-[\w-]+(?::(?:[\w.-]+|\[[^\]]+\]))?|[:@#](?:[\w.-]+|\[[^\]]+\]))(?:\.[\w-]+)*\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    const val = m[1] ?? m[2] ?? "";
    if (!val) continue;
    const matchStart = m.index ?? 0;
    const attrAt = matchStart + (m[0].length - m[0].trimStart().length);
    if (!inOpeningTag(attrAt, matchStart + m[0].length)) continue;
    const start = (m.index ?? 0) + m[0].length - val.length - 1;
    for (let i = start; i < start + val.length; i++) if (!inComment[i]) keep[i] = 1;
  }
  if (vue) {
    // Vue evaluates only `{{ ... }}` interpolations and directive values in a template, not single braces
    for (const m of text.matchAll(/\{\{([\s\S]*?)\}\}/g)) {
      if (inVPre[m.index ?? 0]) continue;
      const from = (m.index ?? 0) + 2;
      const to = (m.index ?? 0) + m[0].length - 2;
      for (let i = from; i < to && i < keep.length; i++) if (!inComment[i] && !inTag[i] && !inVPre[i]) keep[i] = 1;
    }
  }
  const blank = (a: number, b: number): void => {
    let braces = 0;
    for (let i = Math.max(0, a); i < b && i < out.length; i++) {
      const ch = out[i] as string;
      if (inComment[i]) {
        if (ch !== "\n") out[i] = " ";
        continue;
      }
      if (keep[i]) continue;
      if (vue) {
        if (ch !== "\n") out[i] = " ";
        continue;
      }
      if (braces === 0 && ch === "{" && text[i + 1] === "/") {
        // Svelte closing block marker (`{/if}`, `{/each}`): a delimiter, not JavaScript; its `/` must not
        // open a regex literal that swallows the markup after it
        const close = text.indexOf("}", i + 2);
        const end = close < 0 || close >= b ? b : close + 1;
        for (let k = i; k < end; k++) if (out[k] !== "\n") out[k] = " ";
        i = end - 1;
        continue;
      }
      if (braces > 0 && ch !== "{" && ch !== "}") {
        // inside a Svelte expression: skip JavaScript strings, templates, comments and regex literals
        // so a literal `{` or `}` neither hides nor invents executable code
        if (ch === '"' || ch === "'" || ch === "`") {
          let j = i + 1;
          while (j < b && j < text.length) {
            const q = text[j] as string;
            if (q === "\\") {
              j += 2;
              continue;
            }
            if (ch === "`" ? q === "`" : q === ch || q === "\n") break;
            j++;
          }
          i = j;
          continue;
        }
        if (ch === "/" && text[i + 1] === "/") {
          while (i + 1 < b && i + 1 < text.length && text[i + 1] !== "\n") i++;
          continue;
        }
        if (ch === "/" && text[i + 1] === "*") {
          const close = text.indexOf("*/", i + 2);
          i = close < 0 || close + 2 > b ? b : close + 1;
          continue;
        }
        if (ch === "/") {
          const end = regexEnd(text, i, scan);
          if (end > i && end <= b) {
            i = end - 1;
            continue;
          }
        }
      }
      if (ch === "{") {
        braces++;
        continue;
      }
      if (ch === "}") {
        if (braces > 0) braces--;
        continue;
      }
      if (braces === 0 && ch !== "\n") out[i] = " ";
    }
  };
  let last = 0;
  for (const s of scripts) {
    blank(last, s.open);
    blank(s.open, s.from);
    last = s.to;
  }
  blank(last, text.length);
  // start from raw source: markup text (a URL's `//`, a JSX-looking `/*`) must not be read as a JS comment;
  // comments inside the script blocks themselves are blanked here, on their own
  for (const s of scripts) {
    const cleaned = stripComments(text.slice(s.from, s.to));
    for (let k = 0; k < cleaned.length; k++) {
      if (cleaned[k] !== text[s.from + k] && out[s.from + k] !== "\n") out[s.from + k] = " ";
    }
  }
  return out.join("");
}

/** Masked code with non-executable markup text removed for HTML, JSX/TSX, Vue and Svelte files. */
function executableCode(path: string, text: string): string {
  if (/\.html?$/i.test(path)) return maskStrings(stripComments(scriptOnly(text)));
  if (/\.[jt]sx$/i.test(path)) return maskStrings(maskJsxText(text));
  if (/\.(?:vue|svelte)$/i.test(path)) return maskStrings(maskComponent(text, /\.vue$/i.test(path)));
  return maskStrings(text);
}

interface Block {
  start: number;
  end: number;
}

/** Every `{ ... }` block in masked code, in one pass over it. */
function blocksOf(code: string): Block[] {
  const out: Block[] = [];
  const stack: number[] = [];
  for (let i = 0; i < code.length; i++) {
    const c = code[i] as string;
    if (c === "{") stack.push(i);
    else if (c === "}") {
      const start = stack.pop();
      if (start !== undefined) out.push({ start, end: i });
    }
  }
  return out;
}

const blockStartCache = new WeakMap<Block[], Map<number, Block>>();

/** The block that opens at `start`, in constant time. */
function blockAtStart(blocks: Block[], start: number): Block | undefined {
  let map = blockStartCache.get(blocks);
  if (!map) {
    map = new Map();
    for (const b of blocks) map.set(b.start, b);
    blockStartCache.set(blocks, map);
  }
  return map.get(start);
}

interface Interval<V> {
  start: number;
  end: number;
  value: V;
}

interface IntervalIndex<V> {
  /** The innermost interval that contains `at` (strict, or inclusive of its ends). */
  at(at: number, inclusive?: boolean): V | undefined;
  /** Every interval that contains `at`, innermost first. */
  chain(at: number, inclusive?: boolean): V[];
}

/** The declared identifiers of a JS binding pattern (`{ box: item, rest }`, `[a, b = 1]`, `(x, y)`), with offsets. */
function bindingIdentifiers(pattern: string): { name: string; at: number }[] {
  const out: { name: string; at: number }[] = [];
  const n = pattern.length;
  let i = 0;
  const ws = (): void => {
    while (i < n && /\s/.test(pattern[i] as string)) i++;
  };
  const ident = (): { name: string; at: number } | undefined => {
    const m = /^[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*/u.exec(pattern.slice(i));
    if (!m) return undefined;
    const id = { name: m[0], at: i };
    i += m[0].length;
    return id;
  };
  const skipString = (): void => {
    const q = pattern[i];
    i++;
    while (i < n && pattern[i] !== q) i += pattern[i] === "\\" ? 2 : 1;
    if (i < n) i++;
  };
  const skipRegex = (): void => {
    let j = i + 1;
    let inClass = false;
    while (j < n) {
      const c = pattern[j] as string;
      if (c === "\n") break;
      if (c === "\\") j++;
      else if (c === "[") inClass = true;
      else if (c === "]") inClass = false;
      else if (c === "/" && !inClass) {
        j++;
        while (j < n && /[a-z]/i.test(pattern[j] as string)) j++;
        i = j;
        return;
      }
      j++;
    }
    i = j;
  };
  // skip a default value or computed key up to a stop character at the current nesting depth
  const skipExpr = (): void => {
    let depth = 0;
    while (i < n) {
      const c = pattern[i] as string;
      if (c === "'" || c === '"' || c === "`") {
        skipString();
        continue;
      }
      if (c === "/") {
        const d = pattern[i + 1];
        if (d === "/") {
          while (i < n && pattern[i] !== "\n") i++;
          continue;
        }
        if (d === "*") {
          const e = pattern.indexOf("*/", i + 2);
          i = e < 0 ? n : e + 2;
          continue;
        }
        // a regex literal in a default value can hold a comma or a brace: skip it whole
        let k = i - 1;
        while (k >= 0 && /\s/.test(pattern[k] as string)) k--;
        const prev = k < 0 ? "=" : (pattern[k] as string);
        if ("=(,:[!&|?{};+-*%^~<>".includes(prev)) {
          skipRegex();
          continue;
        }
      }
      if (c === "(" || c === "[" || c === "{") depth++;
      else if (c === ")" || c === "]" || c === "}") {
        if (depth === 0) return;
        depth--;
      } else if (depth === 0 && (c === "," || c === ";")) return;
      i++;
    }
  };
  const patternAt = (depth = 0): void => {
    // bound recursion so a hostile or unfinished pattern (`[[[[...`) cannot exhaust the stack
    if (depth > 64) {
      i = n;
      return;
    }
    ws();
    const c = pattern[i];
    if (c === "{") {
      i++;
      ws();
      while (i < n && pattern[i] !== "}") {
        const before = i;
        ws();
        if (pattern.startsWith("...", i)) {
          i += 3;
          ws();
          const id = ident();
          if (id) out.push(id);
        } else {
          let key: { name: string; at: number } | undefined;
          if (pattern[i] === "[") {
            i++;
            skipExpr();
            if (pattern[i] === "]") i++;
          } else if (pattern[i] === "'" || pattern[i] === '"' || pattern[i] === "`") skipString();
          else if (/[0-9]/.test(pattern[i] ?? "")) {
            while (i < n && /[\w.]/.test(pattern[i] as string)) i++;
          } else key = ident();
          ws();
          if (pattern[i] === ":") {
            i++;
            patternAt(depth + 1);
          } else if (key) out.push(key);
          ws();
          if (pattern[i] === "=") {
            i++;
            skipExpr();
          }
        }
        ws();
        if (pattern[i] === ",") i++;
        ws();
        // odd characters must not stall the loop: the parser advances even on syntax it does not know
        if (i <= before) i = before + 1;
      }
      if (pattern[i] === "}") i++;
    } else if (c === "[" || c === "(") {
      const close = c === "[" ? "]" : ")";
      i++;
      ws();
      while (i < n && pattern[i] !== close) {
        const before = i;
        patternAt(depth + 1);
        ws();
        if (pattern[i] === "=") {
          i++;
          skipExpr();
        }
        ws();
        if (pattern[i] === ",") i++;
        ws();
        if (i <= before) i = before + 1;
      }
      if (pattern[i] === close) i++;
    } else if (pattern.startsWith("...", i)) {
      i += 3;
      patternAt(depth + 1);
    } else {
      const id = ident();
      if (id) out.push(id);
      ws();
      if (pattern[i] === "=") {
        i++;
        skipExpr();
      }
    }
  };
  ws();
  patternAt();
  ws();
  // a top-level comma-separated list: Vue `v-for="(item, index) in items"`, Svelte `{#each items as item, i}`
  while (i < n && pattern[i] === ",") {
    i++;
    ws();
    patternAt();
    ws();
  }
  return out;
}

/** Index non-crossing intervals once, so a scope query costs O(log n) instead of a scan over every block. */
function buildIntervalIndex<V>(items: Interval<V>[]): IntervalIndex<V> {
  const arr = items.slice().sort((a, b) => a.start - b.start || b.end - a.end);
  const parent = new Int32Array(arr.length).fill(-1);
  const stack: number[] = [];
  for (let i = 0; i < arr.length; i++) {
    const it = arr[i] as Interval<V>;
    while (stack.length) {
      const top = arr[stack[stack.length - 1] as number] as Interval<V>;
      if (top.end > it.start && top.end >= it.end) break;
      stack.pop();
    }
    if (stack.length) parent[i] = stack[stack.length - 1] as number;
    stack.push(i);
  }
  const locate = (p: number, inclusive: boolean): number => {
    let lo = 0;
    let hi = arr.length - 1;
    let idx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const it = arr[mid] as Interval<V>;
      if (inclusive ? it.start <= p : it.start < p) {
        idx = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return idx;
  };
  const holds = (it: Interval<V>, p: number, inclusive: boolean): boolean =>
    (inclusive ? it.start <= p && it.end >= p : it.start < p && it.end > p);
  return {
    at(p, inclusive = false) {
      for (let cur = locate(p, inclusive); cur >= 0; cur = parent[cur] as number) {
        const it = arr[cur] as Interval<V>;
        if (holds(it, p, inclusive)) return it.value;
      }
      return undefined;
    },
    chain(p, inclusive = false) {
      const out: V[] = [];
      for (let cur = locate(p, inclusive); cur >= 0; cur = parent[cur] as number) {
        const it = arr[cur] as Interval<V>;
        if (holds(it, p, inclusive)) out.push(it.value);
      }
      return out;
    },
  };
}

/** End offset of a statement that is not an unbraced control statement. */
function simpleStatementEnd(code: string, blocks: Block[], i: number): number {
  if (code[i] === "{") {
    const block = blockAtStart(blocks, i);
    if (block) return block.end + 1;
  }
  for (let k = i; k < code.length; k++) {
    const c = code[k] as string;
    if (c === "(" || c === "[" || c === "{") {
      const close = closeOf(code, k);
      if (close < 0) return code.length;
      k = close;
      continue;
    }
    if (c === ")" || c === "]" || c === "}") return k;
    if (c === ";") return k + 1;
    if (c === "\n" && !expressionContinuesLine(code, k)) return k;
  }
  return code.length;
}

/** End offset of a `switch` or `try` statement at `at`, or undefined when `at` starts neither. */
function compoundStatementEnd(code: string, at: number): number | undefined {
  if (/^switch\b/.test(code.slice(at, at + 7))) {
    const j = skipSpace(code, at + 6);
    if (code[j] !== "(") return undefined;
    const close = closeOf(code, j);
    if (close < 0) return code.length;
    const open = skipSpace(code, close + 1);
    if (code[open] !== "{") return undefined;
    const end = closeOf(code, open);
    return end < 0 ? code.length : end + 1;
  }
  if (!/^try\b/.test(code.slice(at, at + 4))) return undefined;
  let pos = skipSpace(code, at + 3);
  if (code[pos] !== "{") return undefined;
  let blockEnd = closeOf(code, pos);
  if (blockEnd < 0) return code.length;
  pos = blockEnd + 1;
  for (;;) {
    const k = skipSpace(code, pos);
    if (/^catch\b/.test(code.slice(k, k + 6))) {
      let j = skipSpace(code, k + 5);
      if (code[j] === "(") {
        const close = closeOf(code, j);
        if (close < 0) return code.length;
        j = skipSpace(code, close + 1);
      }
      if (code[j] !== "{") return pos;
      const end = closeOf(code, j);
      if (end < 0) return code.length;
      pos = end + 1;
      continue;
    }
    if (/^finally\b/.test(code.slice(k, k + 8))) {
      const j = skipSpace(code, k + 7);
      if (code[j] !== "{") return pos;
      const end = closeOf(code, j);
      return end < 0 ? code.length : end + 1;
    }
    return pos;
  }
}

/** End offset (exclusive) of the statement that starts at `at`. */
function statementEnd(code: string, blocks: Block[], at: number, cache?: Map<number, number>): number {
  // an explicit stack of pending `if` bodies: deeply nested unbraced `if (true) if (true) ...` stays iterative
  const ifEnds: number[] = [];
  const visited: number[] = [];
  const remember = (end: number): number => {
    if (cache) for (const v of visited) cache.set(v, end);
    visited.length = 0;
    return end;
  };
  let pos = at;
  for (;;) {
    let i = pos;
    while (i < code.length && /\s/.test(code[i] as string)) i++;
    let end: number;
    const cached = cache?.get(i);
    if (cached !== undefined) end = cached;
    else {
      const chainIndex = visited.length;
      visited.push(i);
      if (i >= code.length) end = i;
      else {
        const control = /^(if|for|while|with)\b/.exec(code.slice(i, i + 10));
        if (control) {
          let j = i + control[0].length;
          while (j < code.length && /\s/.test(code[j] as string)) j++;
          if (code.startsWith("await", j) && !/[\w$]/.test(code[j + 5] ?? "")) {
            j = skipSpace(code, j + 5);
          }
          if (code[j] === "(") {
            const close = closeOf(code, j);
            if (close < 0) end = code.length;
            else {
              if (control[1] === "if") ifEnds.push(chainIndex);
              pos = close + 1;
              continue;
            }
          } else if (j > i) {
            pos = j;
            continue;
          } else {
            end = simpleStatementEnd(code, blocks, i);
          }
        } else {
          const compound = compoundStatementEnd(code, i);
          const label = compound === undefined ? /^[A-Za-z_$][\w$]*\s*:(?!:)/.exec(code.slice(i, i + 80)) : null;
          if (compound !== undefined) end = compound;
          else if (label) {
            pos = i + label[0].length;
            continue;
          } else end = simpleStatementEnd(code, blocks, i);
        }
      }
    }
    // an `if` body just ended here: an `else` branch extends the same statement and its containers,
    // but not the `if` body statements that ended before it
    let continued = false;
    while (ifEnds.length) {
      const owner = ifEnds.pop() as number;
      let k = end;
      while (k < code.length && /\s/.test(code[k] as string)) k++;
      if (code.startsWith("else", k) && !/[\w$]/.test(code[k + 4] ?? "")) {
        if (cache) for (let idx = owner + 1; idx < visited.length; idx++) cache.set(visited[idx] as number, end);
        visited.length = owner + 1;
        pos = k + 4;
        continued = true;
        break;
      }
    }
    if (continued) continue;
    return remember(end);
  }
}

/** The innermost block that contains `at`: where a `const`/`let` binding lives. */
function scopeAt(code: string, blocks: Block[], at: number): Block {
  let best: Block | undefined;
  for (const b of blocks) {
    if (at <= b.start || at >= b.end) continue;
    if (!best || b.end - b.start < best.end - best.start) best = b;
  }
  return best ?? { start: 0, end: code.length };
}

interface ForHeader {
  open: number;
  close: number;
  scope: Block;
}

/** Every `for (...)` header and the scope of its loop, built in one pass: a `let`/`const` there lives for the loop only. */
function forHeadersOf(code: string, blocks: Block[]): ForHeader[] {
  const out: ForHeader[] = [];
  // nested unbraced loops share statement endpoints, so one walk answers all of them
  const endCache = new Map<number, number>();
  for (const m of code.matchAll(/\bfor\s*(?:await\s*)?\(/g)) {
    const open = (m.index ?? 0) + m[0].length - 1;
    const close = closeOf(code, open);
    if (close < 0) continue;
    let bodyStart = close + 1;
    while (bodyStart < code.length && /\s/.test(code[bodyStart] as string)) bodyStart++;
    let scope: Block | undefined;
    if (code[bodyStart] === "{") {
      const body = blockAtStart(blocks, bodyStart);
      if (body) scope = { start: open, end: body.end };
    }
    if (!scope) scope = { start: open, end: statementEnd(code, blocks, bodyStart, endCache) };
    out.push({ open, close, scope });
  }
  return out;
}

/** True when the block at `start` is a named or anonymous class body. */
function isClassBlock(code: string, start: number): boolean {
  return /(?:^|[^\w$.])class\b[^{};]*$/.test(code.slice(Math.max(0, start - 200), start));
}

/** The class body around `at`, if there is one: a `this.` property outlives the constructor's block. */
function classScope(code: string, blocks: Block[], at: number): Block | undefined {
  let best: Block | undefined;
  for (const b of blocks) {
    if (at <= b.start || at >= b.end) continue;
    if (!isClassBlock(code, b.start)) continue;
    if (!best || b.end - b.start < best.end - best.start) best = b;
  }
  return best;
}

interface ParamRange {
  open: number;
  close: number;
  scope: Block;
  body: Block;
}

interface ParamIndex {
  ranges: ParamRange[];
  ordinary: Map<number, Block>;
  /** Offset of a parameter name -> start of its default initializer. */
  defaults: Map<number, number>;
  /** TypeScript constructor parameter properties: `constructor(public box = ...) {}` assigns `this.box`. */
  ctorProps: { name: string; at: number; rhsAt: number }[];
  /** Non-arrow function bodies, with whether they are a constructor or a static method body. */
  bodies: Map<number, { ctor: boolean; stat: boolean }>;
  /** Block starts that open a function scope (function bodies and block-bodied arrows). */
  scopes: Set<number>;
}

/** True when an expression can continue after the line break at `nl` (no automatic semicolon here). */
function expressionContinuesLine(code: string, nl: number): boolean {
  let p = nl - 1;
  while (p >= 0 && /[ \t\r]/.test(code[p] as string)) p--;
  let n = nl + 1;
  while (n < code.length && /[ \t\r\n]/.test(code[n] as string)) n++;
  if (n >= code.length) return false;
  const prev = p >= 0 ? (code[p] as string) : "";
  if (/[+\-*/%&|^!~=<>?:,.(\[{]/.test(prev)) return true;
  const next = code[n] as string;
  return ".([+*/%&|^<>=?:-".includes(next);
}

/** Expression-arrow bodies of one masked source, computed once from right to left so nested arrows stay linear. */
const arrowEndCache = new Map<string, Map<number, Block>>();

function arrowBodyEnds(code: string, blocks: Block[]): Map<number, Block> {
  const cached = arrowEndCache.get(code);
  if (cached) return cached;
  if (arrowEndCache.size >= 4) arrowEndCache.clear();
  const ends = new Map<number, Block>();
  const starts: number[] = [];
  for (const m of code.matchAll(/=>/g)) {
    let j = (m.index ?? 0) + 2;
    while (j < code.length && /\s/.test(code[j] as string)) j++;
    if (j < code.length && code[j] === "{") continue;
    starts.push(j);
  }
  for (let s = starts.length - 1; s >= 0; s--) {
    const start = starts[s] as number;
    if (ends.has(start)) continue;
    let depth = 0;
    let ternaries = 0;
    let end = code.length;
    for (let i = start; i < code.length; i++) {
      // an inner arrow body already measured ends where this body ends too: jump over it
      if (depth === 0) {
        const known = ends.get(i);
        if (known !== undefined && known.end > i) {
          i = known.end - 1;
          continue;
        }
      }
      const c = code[i];
      if (c === "\n" && depth === 0 && !expressionContinuesLine(code, i)) {
        end = i;
        break;
      }
      if (c === "(" || c === "[" || c === "{") depth++;
      else if (c === ")" || c === "]" || c === "}") {
        if (depth === 0) {
          end = i;
          break;
        }
        depth--;
      } else if ((c === ";" || c === ",") && depth === 0) {
        end = i;
        break;
      } else if (depth === 0 && c === "?") {
        // `?.` and `??` are not conditional operators
        if (code[i + 1] !== "." && code[i + 1] !== "?" && code[i - 1] !== "?") ternaries++;
      } else if (depth === 0 && c === ":") {
        // the `:` of an enclosing conditional ends the arrow body here
        if (ternaries > 0) ternaries--;
        else {
          end = i;
          break;
        }
      }
    }
    ends.set(start, { start, end });
  }
  arrowEndCache.set(code, ends);
  return ends;
}

/** The scope of an arrow's body that starts at `bodyStart`: its block or its expression. */
function arrowBodyScope(code: string, blocks: Block[], bodyStart: number): Block {
  if (code[bodyStart] === "{") return blockAtStart(blocks, bodyStart) ?? { start: bodyStart, end: bodyStart };
  const ends = arrowBodyEnds(code, blocks);
  const known = ends.get(bodyStart);
  if (known) return known;
  // an arrow spelled without `=>` directly before the start (not produced by the scan): measure it alone
  let depth = 0;
  let end = code.length;
  for (let i = bodyStart; i < code.length; i++) {
    const c = code[i];
    if (c === "\n" && depth === 0 && !expressionContinuesLine(code, i)) {
      end = i;
      break;
    }
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") {
      if (depth === 0) {
        end = i;
        break;
      }
      depth--;
    } else if ((c === ";" || c === ",") && depth === 0) {
      end = i;
      break;
    }
  }
  return { start: bodyStart, end };
}

function skipSpace(code: string, j: number): number {
  while (j < code.length && /\s/.test(code[j] as string)) j++;
  return j;
}

interface VarDeclarator {
  name: string;
  at: number;
  rhsAt: number;
  isVar: boolean;
  hasInit: boolean;
}

/** Every simple identifier declarator, initialized or not, including comma-separated ones. */
function initializedDeclarators(code: string): VarDeclarator[] {
  const out: VarDeclarator[] = [];
  for (const m of code.matchAll(/(?<![\w$.])(const|let|var)\s+/g)) {
    const isVar = m[1] === "var";
    let j = (m.index ?? 0) + m[0].length;
    while (j < code.length) {
      j = skipSpace(code, j);
      if (j >= code.length) break;
      let name: string | undefined;
      let nameAt = j;
      if (code[j] === "{" || code[j] === "[") {
        const close = closeOf(code, j);
        if (close < 0) break;
        j = close + 1;
      } else {
        const id = /^[A-Za-z_$][\w$]*/.exec(code.slice(j));
        if (!id) break;
        name = id[0];
        nameAt = j;
        j += name.length;
      }
      let angle = 0;
      let eq = -1;
      for (; j < code.length; j++) {
        const c = code[j] as string;
        if (c === "(" || c === "[" || c === "{") {
          const close = closeOf(code, j);
          if (close < 0) break;
          j = close;
          continue;
        }
        if (c === ")" || c === "]" || c === "}") break;
        if (c === "<") angle++;
        else if (c === ">" && code[j - 1] !== "=") {
          if (angle > 0) angle--;
        } else if (angle === 0 && c === "=" && code[j + 1] !== "=" && code[j - 1] !== "=" && code[j - 1] !== ">" && code[j - 1] !== "!" && code[j - 1] !== "<") {
          eq = j;
          break;
        } else if (angle === 0 && (c === ";" || c === "," || (c === "\n" && !expressionContinuesLine(code, j)))) break;
      }
      if (eq < 0) {
        if (name) out.push({ name, at: nameAt, rhsAt: nameAt + name.length, isVar, hasInit: false });
        if (code[j] === ",") {
          j++;
          continue;
        }
        break;
      }
      if (name) out.push({ name, at: nameAt, rhsAt: eq + 1, isVar, hasInit: true });
      let comma = false;
      for (j = eq + 1; j < code.length; j++) {
        const c = code[j] as string;
        if (c === "(" || c === "[" || c === "{") {
          const close = closeOf(code, j);
          if (close < 0) break;
          j = close;
          continue;
        }
        if (c === ")" || c === "]" || c === "}" || c === ";") break;
        if (c === ",") {
          comma = true;
          j++;
          break;
        }
        if (c === "\n" && !expressionContinuesLine(code, j)) break;
      }
      if (comma) continue;
      break;
    }
  }
  return out;
}

interface DestructuredDecl {
  name: string;
  at: number;
  declAt: number;
  isVar: boolean;
  patternStart: number;
  patternEnd: number;
}

/** Every identifier bound by a destructuring `const`/`let`/`var` declarator, including after commas. */
function destructuredDecls(code: string): DestructuredDecl[] {
  const out: DestructuredDecl[] = [];
  for (const m of code.matchAll(/(?<![\w$.])(const|let|var)\s+/g)) {
    const declAt = m.index ?? 0;
    const isVar = m[1] === "var";
    let j = declAt + m[0].length;
    while (j < code.length) {
      j = skipSpace(code, j);
      if (j >= code.length) break;
      let patternStart = -1;
      let patternEnd = -1;
      if (code[j] === "{" || code[j] === "[") {
        const close = closeOf(code, j);
        if (close < 0) break;
        patternStart = j;
        patternEnd = close + 1;
        j = close + 1;
      } else {
        const id = /^[A-Za-z_$][\w$]*/.exec(code.slice(j));
        if (!id) break;
        j += id[0].length;
      }
      let angle = 0;
      let eq = -1;
      for (; j < code.length; j++) {
        const c = code[j] as string;
        if (c === "(" || c === "[" || c === "{") {
          const close = closeOf(code, j);
          if (close < 0) break;
          j = close;
          continue;
        }
        if (c === ")" || c === "]" || c === "}") break;
        if (c === "<") angle++;
        else if (c === ">" && code[j - 1] !== "=") {
          if (angle > 0) angle--;
        } else if (
          angle === 0 &&
          c === "=" &&
          code[j + 1] !== "=" &&
          code[j - 1] !== "=" &&
          code[j - 1] !== ">" &&
          code[j - 1] !== "!" &&
          code[j - 1] !== "<"
        ) {
          eq = j;
          break;
        } else if (angle === 0 && (c === ";" || c === "," || (c === "\n" && !expressionContinuesLine(code, j)))) break;
      }
      if (patternStart >= 0 && patternStart < patternEnd) {
        const found = new Map<number, Block>();
        registerBindingPattern(code, patternStart, patternEnd, { start: 0, end: code.length }, found);
        for (const at of found.keys()) {
          const name = /^[\w$]+/.exec(code.slice(at))?.[0];
          if (name) out.push({ name, at, declAt, isVar, patternStart, patternEnd });
        }
      }
      if (eq < 0) {
        if (code[j] === ",") {
          j++;
          continue;
        }
        break;
      }
      let comma = false;
      for (j = eq + 1; j < code.length; j++) {
        const c = code[j] as string;
        if (c === "(" || c === "[" || c === "{") {
          const close = closeOf(code, j);
          if (close < 0) break;
          j = close;
          continue;
        }
        if (c === ")" || c === "]" || c === "}" || c === ";") break;
        if (c === ",") {
          comma = true;
          j++;
          break;
        }
        if (c === "\n" && !expressionContinuesLine(code, j)) break;
      }
      if (comma) continue;
      break;
    }
  }
  return out;
}

/** Remove the TypeScript type parameter list that ends `text` (for example `unused<T>` -> `unused`). */
function withoutTypeParameters(text: string): string {
  if (!text.endsWith(">")) return text;
  let depth = 0;
  for (let i = text.length - 1; i >= 0; i--) {
    const c = text.charAt(i);
    if (c === ">" && text.charAt(i - 1) !== "=") depth++;
    else if (c === "<") {
      depth--;
      if (depth === 0) return text.slice(0, i);
    }
  }
  return text;
}

/** True when `(` at `open` starts a function/method parameter list, not a call or control statement. */
function isFunctionSignatureOpen(code: string, open: number): boolean {
  const before = withoutTypeParameters(code.slice(Math.max(0, open - 180), open));
  if (/\bfunction\s*\*?\s*(?:[\w$]+\s*)?$/.test(before)) return true;
  const m = /(?:^|[{};,\n])\s*(?:(?:public|private|protected|static|async|get|set|readonly|override|abstract|declare|accessor)\s+)*(?:\*\s*)?#?[\w$]+\s*$/.exec(before);
  if (m) {
    const name = /#?([\w$]+)\s*$/.exec(m[0])?.[1] ?? "";
    if (name && !/^(?:if|for|while|switch|catch|with)$/.test(name)) return true;
  }
  return /(?:^|[{};,\n])\s*(?:(?:public|private|protected|static|async|get|set|readonly|override|abstract|declare|accessor)\s+)*(?:\*\s*)?(?:\[[^\[\]\n]+\]|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')\s*$/.test(before);
}

/** Index after a balanced group used in a TypeScript type annotation. */
function skipTypeGroup(code: string, j: number): number {
  const c = code[j] as string;
  if (c === "(" || c === "[" || c === "{") {
    const close = closeOf(code, j);
    return close < 0 ? -1 : close + 1;
  }
  if (c === "<") {
    let depth = 0;
    for (let i = j; i < code.length; i++) {
      const d = code[i] as string;
      if (d === "(" || d === "[" || d === "{") {
        const end = closeOf(code, i);
        if (end < 0) return -1;
        i = end;
      } else if (d === "<") depth++;
      else if (d === ">" && code[i - 1] !== "=") {
        depth--;
        if (depth === 0) return i + 1;
      }
    }
    return -1;
  }
  return j;
}

/** The body after a parameter list, allowing a return-type annotation before `=>` or `{`. */
function bodyAfterParen(code: string, open: number, close: number): { arrow: boolean; start: number } | undefined {
  let j = skipSpace(code, close + 1);
  if (code.startsWith("=>", j)) {
    j = skipSpace(code, j + 2);
    return { arrow: true, start: j };
  }
  if (code[j] === "{") return isFunctionSignatureOpen(code, open) ? { arrow: false, start: j } : undefined;
  if (code[j] !== ":") return undefined;
  j++;
  while (j < code.length && j < close + 600) {
    j = skipSpace(code, j);
    if (j >= code.length) return undefined;
    if (code.startsWith("=>", j)) {
      let p = j - 1;
      while (p >= 0 && /\s/.test(code[p] as string)) p--;
      if (code[p] === ")") {
        j += 2;
        continue;
      }
      j = skipSpace(code, j + 2);
      return { arrow: true, start: j };
    }
    const c = code[j] as string;
    if (c === ";") return undefined;
    if (c === "}" || c === ")" || c === "]") return undefined;
    if (c === "{") {
      const cclose = closeOf(code, j);
      if (cclose < 0) return undefined;
      const k = skipSpace(code, cclose + 1);
      const next = code[k];
      if (next === "{" || code.startsWith("=>", k) || (next !== undefined && "|&[]?".includes(next))) {
        j = cclose + 1;
        continue;
      }
      return isFunctionSignatureOpen(code, open) ? { arrow: false, start: j } : undefined;
    }
    if (c === "(" || c === "[" || c === "<") {
      const end = skipTypeGroup(code, j);
      if (end < 0) return undefined;
      j = end;
      continue;
    }
    j++;
  }
  return undefined;
}

/** Map each identifier bound by a destructuring parameter pattern to the owning function scope. */
function registerBindingPattern(
  code: string,
  start: number,
  end: number,
  scope: Block,
  ordinary: Map<number, Block>,
  member?: (name: string, at: number) => void,
  defaults?: Map<number, number>,
  patternDepth = 0,
): void {
  // bound recursion so an unfinished nested destructuring pattern (`[[[[...`) cannot exhaust the stack
  if (patternDepth > 64) return;
  let s = start;
  let e = end;
  const trim = (): void => {
    while (s < e && /\s/.test(code[s] as string)) s++;
    while (e > s && /\s/.test(code[e - 1] as string)) e--;
  };
  trim();
  if (s >= e) return;
  if (code.startsWith("...", s)) {
    registerBindingPattern(code, s + 3, e, scope, ordinary, member, defaults, patternDepth + 1);
    return;
  }
  let depth = 0;
  let defaultAt = -1;
  for (let i = s; i < e; i++) {
    const c = code[i] as string;
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    else if (c === "=" && depth === 0 && code[i + 1] !== ">") {
      defaultAt = i;
      e = i;
      break;
    }
  }
  trim();
  if (s >= e) return;
  const open = code[s] as string;
  if (open === "{" || open === "[") {
    const close = closeOf(code, s);
    if (close < 0 || close > end) return;
    let depth2 = 0;
    let segStart = s + 1;
    for (let i = s + 1; i <= close; i++) {
      const c = code[i] as string;
      if (c === "(" || c === "[" || c === "{") depth2++;
      else if (c === ")" || c === "]" || c === "}") depth2--;
      if (i === close || (c === "," && depth2 === 0)) {
        let a = segStart;
        let b = i;
        if (open === "[") registerBindingPattern(code, a, b, scope, ordinary, member, defaults, patternDepth + 1);
        else {
          while (a < b && /\s/.test(code[a] as string)) a++;
          while (b > a && /\s/.test(code[b - 1] as string)) b--;
          if (a < b) {
            if (code.startsWith("...", a)) registerBindingPattern(code, a + 3, b, scope, ordinary, member, defaults, patternDepth + 1);
            else {
              let d = 0;
              let colon = -1;
              for (let k = a; k < b; k++) {
                const ck = code[k] as string;
                if (ck === "(" || ck === "[" || ck === "{") d++;
                else if (ck === ")" || ck === "]" || ck === "}") d--;
                else if (ck === ":" && d === 0) {
                  colon = k;
                  break;
                }
              }
              if (colon >= 0) registerBindingPattern(code, colon + 1, b, scope, ordinary, member, defaults, patternDepth + 1);
              else registerBindingPattern(code, a, b, scope, ordinary, member, defaults, patternDepth + 1);
            }
          }
        }
        segStart = i + 1;
      }
    }
    return;
  }
  if (/^[\w$]+/.test(code.slice(s, e))) {
    if (member) {
      const mm = /^this\s*\.\s*([A-Za-z_$][\w$]*)/.exec(code.slice(s, e));
      if (mm && mm[1]) member(mm[1], s);
    }
    ordinary.set(s, scope);
    // `{ box = new THREE.Box3() }`: the default initializer belongs to the destructured parameter too
    if (defaultAt >= 0 && defaults) defaults.set(s, defaultAt + 1);
  }
}

/** Parameter lists and ordinary parameters of one masked source, built in one pass. */
function buildParamIndex(code: string, blocks: Block[]): ParamIndex {
  const ranges: ParamRange[] = [];
  const ordinary = new Map<number, Block>();
  const defaults = new Map<number, number>();
  const ctorProps: { name: string; at: number; rhsAt: number }[] = [];
  const bodies = new Map<number, { ctor: boolean; stat: boolean }>();
  const scopes = new Set<number>();
  for (const m of code.matchAll(/\(/g)) {
    const open = m.index ?? 0;
    const before = code.slice(Math.max(0, open - 20), open);
    if (/\b(?:if|while|for(?:\s+await)?|switch|catch|with)\s*$/.test(before)) continue;
    const close = closeOf(code, open);
    if (close < 0) continue;
    const body = bodyAfterParen(code, open, close);
    if (!body) continue;
    const bodyScope = body.arrow ? arrowBodyScope(code, blocks, body.start) : blockAtStart(blocks, body.start);
    if (!bodyScope) continue;
    // a parameter shadows the outer name from the signature on, so later default initializers see it too
    const scope = { start: open, end: bodyScope.end };
    const isCtor = /\bconstructor\s*$/.test(code.slice(Math.max(0, open - 30), open));
    ranges.push({ open, close, scope, body: bodyScope });
    if (blockAtStart(blocks, bodyScope.start) === bodyScope) {
      scopes.add(bodyScope.start);
      if (!body.arrow) {
        bodies.set(bodyScope.start, {
          ctor: /\bconstructor\s*$/.test(code.slice(Math.max(0, open - 20), open)),
          stat: isStaticMethodAtOpen(code, open),
        });
      }
    }
    let depth = 0;
    let segStart = open + 1;
    for (let i = open + 1; i <= close; i++) {
      const c = code[i];
      if (i < close && (c === "(" || c === "[" || c === "{")) {
        // a nested group (a nested function, object or array in a default value) holds no top-level
        // parameter comma: jump over it so overlapping nested signatures stay linear
        const nestedEnd = closeOf(code, i);
        if (nestedEnd > i && nestedEnd <= close) {
          i = nestedEnd;
          continue;
        }
        depth++;
        continue;
      }
      if (i < close && (c === ")" || c === "]" || c === "}")) {
        depth--;
        continue;
      }
      if (i === close || (c === "," && depth === 0)) {
        let p = segStart;
        while (p < i && /\s/.test(code[p] as string)) p++;
        if (p < i) {
          if (code.startsWith("...", p)) {
            p += 3;
            while (p < i && /\s/.test(code[p] as string)) p++;
          }
          if (code[p] === "{" || code[p] === "[") {
            const patClose = closeOf(code, p);
            if (patClose >= 0 && patClose < i) registerBindingPattern(code, p, patClose + 1, scope, ordinary, undefined, defaults);
            else registerBindingPattern(code, p, i, scope, ordinary, undefined, defaults);
          } else {
            const pm = /^((?:(?:public|private|protected|readonly|override)\s+)+)?(?:\.\.\.)?([\w$]+)/.exec(
              code.slice(p, Math.min(i, p + 240)),
            );
            if (pm) {
              const name = pm[2]!;
              const at = p + pm[0].length - name.length;
              ordinary.set(at, scope);
              // a default initializer (`box = ...`, or `box: THREE.Box3 = new THREE.Box3()`) belongs to the parameter
              let defAt: number | undefined;
              let angle = 0;
              for (let k = p + pm[0].length; k < i; k++) {
                const ck = code[k] as string;
                if (ck === "(" || ck === "{" || ck === "[") {
                  const close = closeOf(code, k);
                  if (close < 0 || close >= i) break;
                  k = close;
                  continue;
                }
                if (ck === "<") angle++;
                else if (ck === ">" && code[k - 1] !== "=") {
                  if (angle > 0) angle--;
                } else if (
                  angle === 0 &&
                  ck === "=" &&
                  code[k + 1] !== ">" &&
                  code[k + 1] !== "=" &&
                  code[k - 1] !== "=" &&
                  code[k - 1] !== "!" &&
                  code[k - 1] !== "<" &&
                  code[k - 1] !== ">"
                ) {
                  defaults.set(at, k + 1);
                  defAt = k + 1;
                  break;
                }
              }
              // `constructor(public box = ...)` also writes `this.box` when the constructor runs
              if (isCtor && pm[1]) ctorProps.push({ name, at: bodyScope.start + 1, rhsAt: defAt ?? at + name.length });
            }
          }
        }
        segStart = i + 1;
      }
    }
  }
  for (const m of code.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*=>/g)) {
    const identAt = m.index ?? 0;
    let j = identAt + m[0].length;
    while (j < code.length && /\s/.test(code[j] as string)) j++;
    ordinary.set(identAt, arrowBodyScope(code, blocks, j));
  }
  return { ranges, ordinary, defaults, ctorProps, bodies, scopes };
}

/** The function-body scope of a parameter list that contains `at`, if one does. */
function parameterScopeAt(index: ParamIndex, at: number): Block | undefined {
  const direct = index.ordinary.get(at);
  if (direct) return direct;
  let best: ParamRange | undefined;
  for (const r of index.ranges) {
    if (at <= r.open || at >= r.close) continue;
    if (!best || r.close - r.open < best.close - best.open) best = r;
  }
  return best?.scope;
}

/** True when the block at `start` is a function body, including an arrow body (which scopes `var`). */
function isFunctionScopeBlock(code: string, start: number): boolean {
  if (/=>\s*$/.test(code.slice(Math.max(0, start - 12), start))) return true;
  return isFunctionBody(code, start);
}

/** The nearest function body around `at`, or the file: where a `var` binding lives. */
function varScope(code: string, blocks: Block[], at: number): Block {
  const containing = blocks
    .filter((b) => at > b.start && at < b.end && (isFunctionScopeBlock(code, b.start) || isStaticBlock(code, b.start)))
    .sort((a, b) => a.end - a.start - (b.end - b.start));
  return containing[0] ?? { start: 0, end: code.length };
}

/** The `(` matching the `)` that ends just before `start` (allowing a return type annotation), or -1. */
function parenBefore(code: string, start: number): number {
  let i = start - 1;
  while (i >= 0 && /\s/.test(code.charAt(i))) i--;
  if (code.charAt(i) !== ")") {
    let k = i;
    while (k >= 0 && code.charAt(k) !== ")" && k > i - 200) {
      const c = code.charAt(k);
      if (!/[A-Za-z0-9_$.\s:<>\[\]|&?,'"(){}]/.test(c)) return -1;
      k--;
    }
    if (k < 0 || code.charAt(k) !== ")" || !/^\s*:/.test(code.slice(k + 1, i + 1))) return -1;
    i = k;
  }
  let depth = 0;
  for (; i >= 0; i--) {
    if (code.charAt(i) === ")") depth++;
    else if (code.charAt(i) === "(") {
      depth--;
      if (depth === 0) return isFunctionSignatureOpen(code, i) ? i : -1;
    }
  }
  return -1;
}

function isFunctionBody(code: string, start: number): boolean {
  const open = parenBefore(code, start);
  if (open < 0) return false;
  // `if (...) {`, `for await (...) {` and friends open a block, which does not rebind `this`
  return !/\b(?:if|for\s+await|for|while|switch|catch|with)\s*$/.test(code.slice(Math.max(0, open - 20), open));
}

/** True when the block at `start` is a constructor body: assignments there run at initialization. */
function isConstructorBody(code: string, start: number): boolean {
  const open = parenBefore(code, start);
  return open >= 0 && /\bconstructor\s*$/.test(code.slice(Math.max(0, open - 20), open));
}

/** True when a `{` at `start` opens a class `static { ... }` block. */
function isStaticBlock(code: string, start: number): boolean {
  return /\bstatic\s*$/.test(code.slice(Math.max(0, start - 20), start));
}

/** True when the parameter list at `open` belongs to a `static` method: its `this` is the constructor. */
function isStaticMethodAtOpen(code: string, open: number): boolean {
  const key = String.raw`(?:\[[^\[\]\n]+\]|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|#?[\w$]+)`;
  return new RegExp(String.raw`\bstatic\s+(?:(?:async|get|set|override|public|private|protected)\s+)*${key}\s*$`).test(code.slice(Math.max(0, open - 120), open));
}

/** True when the method body at `start` is `static`: its `this` is the constructor, not the instance. */
function isStaticMethodBody(code: string, start: number): boolean {
  const open = parenBefore(code, start);
  if (open < 0) return false;
  return isStaticMethodAtOpen(code, open);
}

/** True when `at` is inside an instance field initializer, which runs before the constructor body. */
function inInstanceInitializer(code: string, blocks: Block[], at: number, arrowScopes: Block[] = []): boolean {
  const cls = classScope(code, blocks, at);
  if (!cls) return false;
  if (arrowScopes.some((b) => at >= b.start && at <= b.end && b.start > cls.start && b.end <= cls.end)) return false;
  const inner = scopeAt(code, blocks, at);
  if (inner.start !== cls.start || inner.end !== cls.end) {
    // An eager brace inside a field initializer (an object literal or call arguments) keeps the initializer
    // phase; only a nested function or method body defers the read to when that function runs.
    const deferred = blocks.some(
      (b) => at > b.start && at < b.end && b.start > cls.start && b.end <= cls.end && isFunctionScopeBlock(code, b.start),
    );
    if (deferred) return false;
  }
  return !inStaticInitialization(code, blocks, at);
}

/** True when `at` is inside a static field initializer or `static { ... }` block of a class. */
function inStaticInitialization(code: string, blocks: Block[], at: number): boolean {
  for (const b of blocks) {
    if (at > b.start && at < b.end && isStaticBlock(code, b.start)) return true;
  }
  const cls = classScope(code, blocks, at);
  if (!cls) return false;
  let depth = 0;
  let memberStart = cls.start + 1;
  for (let i = cls.start + 1; i < at; i++) {
    const c = code[i];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") {
      depth--;
      if (c === "}" && depth === 0) memberStart = i + 1;
    } else if (depth === 0 && (c === ";" || (c === "\n" && !expressionContinuesLine(code, i)))) memberStart = i + 1;
  }
  return /^\s*(?:(?:public|private|protected|readonly|declare|override|abstract|accessor)\s+)*static\b/.test(code.slice(memberStart, at));
}

/** True when a `this.` at `at` still refers to the instance: not inside an object's own method. */
function thisIsInstance(code: string, blocks: Block[], at: number): boolean {
  const enclosing = blocks.filter((b) => at > b.start && at < b.end).sort((a, b) => a.end - a.start - (b.end - b.start));
  for (const b of enclosing) {
    // a `{` after `)` opens a function or method body, which rebinds `this`; `=>` and control blocks do not
    if (!isFunctionBody(code, b.start)) continue;
    if (isStaticMethodBody(code, b.start)) return false;
    if (inStaticInitialization(code, blocks, at)) return false;
    const parent = blocks.filter((p) => p.start < b.start && p.end > b.end).sort((a, b) => a.end - a.start - (b.end - b.start))[0];
    return Boolean(parent && isClassBlock(code, parent.start));
  }
  if (inStaticInitialization(code, blocks, at)) return false;
  return true;
}

/** A variable (or `this.` property) assigned from `new Box3(...)`, and whether that assignment is a Box3. */
interface BoxBinding {
  name: string;
  /** Offset of the declaration or assignment. */
  at: number;
  /** Offset where the binding takes effect for reads; an assignment starts after its right-hand side is evaluated. */
  applyAt?: number;
  /** Enclosing block, so a same-named variable in another scope is a different binding. */
  start: number;
  end: number;
  box: boolean;
  self: boolean;
  /** A `this.` binding that outlives source order: a field initializer or a constructor write. */
  field: boolean;
  /** Initialization phase for a `this.` field: fields run before the constructor body. */
  init?: "field" | "constructor";
  /** Enclosing function body, so a deferred write does not override an outer-scope call. */
  fn?: Block;
  /** A Vue v-for or Svelte each alias: visible throughout its template scope, not only after its declaration. */
  template?: boolean;
}

const BOX_RETURNING = new Set([
  "set", "setFromPoints", "setFromBufferAttribute", "setFromCenterAndSize", "setFromObject",
  "clone", "copy", "makeEmpty", "intersect", "union", "applyMatrix4", "translate",
  "expandByPoint", "expandByVector", "expandByScalar", "expandByObject",
]);

/** True when the initializer at `rhsAt` is a `new Box3(...)`, or keeps that Box3 through Box3-returning methods. */
function isBox3Initializer(code: string, rhsAt: number): boolean {
  let i = rhsAt;
  let grouping = 0;
  for (;;) {
    while (i < code.length && /\s/.test(code[i] as string)) i++;
    if (code[i] === "(") {
      grouping++;
      i++;
      continue;
    }
    break;
  }
  const m = /^new\s+(?:[\w$]+\.)?Box3\s*\(/.exec(code.slice(i));
  if (!m) return false;
  const close = closeOf(code, i + m[0].length - 1);
  if (close < 0) return false;
  i = close + 1;
  for (;;) {
    let j = i;
    let newlines = false;
    while (j < code.length && /[ \t\r\n]/.test(code[j] as string)) {
      if (code[j] === "\n") newlines = true;
      j++;
    }
    const c = code[j];
    if (c === "!" && code[j + 1] !== "=") {
      i = j + 1;
      continue;
    }
    if (c === "." || (c === "?" && code[j + 1] === ".")) {
      const next = /^(?:\?\.|\.)\s*([A-Za-z_$][\w$]*)\s*(?:\?\.)?\s*\(/.exec(code.slice(j));
      if (!next) return false;
      if (!BOX_RETURNING.has(next[1] as string)) return false;
      const close2 = closeOf(code, j + next[0].length - 1);
      if (close2 < 0) return false;
      i = close2 + 1;
      continue;
    }
    // a line break ends the initializer unless a chain continues it
    if (newlines) return true;
    break;
  }
  for (;;) {
    let j = i;
    let newlines = false;
    while (j < code.length && /[ \t\r\n]/.test(code[j] as string)) {
      if (code[j] === "\n") newlines = true;
      j++;
    }
    const c = code[j];
    if (c === ")" && grouping > 0) {
      grouping--;
      i = j + 1;
      continue;
    }
    // a comma while grouping is open starts a sequence expression: the value is the last operand, not this Box3
    if (c === "," && grouping > 0) return false;
    if (c === "!" && code[j + 1] !== "=") {
      i = j + 1;
      continue;
    }
    if (c === "." || (c === "?" && code[j + 1] === ".")) {
      const next = /^(?:\?\.|\.)\s*([A-Za-z_$][\w$]*)\s*(?:\?\.)?\s*\(/.exec(code.slice(j));
      if (!next) return false;
      if (!BOX_RETURNING.has(next[1] as string)) return false;
      const close2 = closeOf(code, j + next[0].length - 1);
      if (close2 < 0) return false;
      i = close2 + 1;
      continue;
    }
    const cast = code.startsWith("satisfies", j) ? "satisfies" : code.startsWith("as", j) ? "as" : "";
    if (cast && !/[\w$]/.test(code[j + cast.length] ?? "")) {
      let k = j + cast.length;
      let depth = 0;
      for (; k < code.length; k++) {
        const ck = code[k] as string;
        if (ck === "<" || ck === "(" || ck === "[" || ck === "{") depth++;
        else if (ck === ">" || ck === ")" || ck === "]" || ck === "}") {
          if (depth === 0) break;
          depth--;
        } else if (depth === 0 && (ck === ";" || ck === "," || ck === "\n")) break;
        else if (depth === 0 && ck === "=" && code[k + 1] === ">") break;
      }
      i = k;
      continue;
    }
    if (newlines) return true;
    return (
      c === undefined ||
      c === ";" ||
      c === "," ||
      c === ")" ||
      c === "]" ||
      c === "}" ||
      code.startsWith("//", j) ||
      code.startsWith("/*", j)
    );
  }
}

/** WebGPURenderer re-uploads DynamicDrawUsage buffers every frame without needsUpdate (renderers/common/Attributes.js). */
function webgpuDynamic(ctx: Ctx): boolean {
  return /\bWebGPURenderer\b/.test(ctx.all) && !/\bWebGLRenderer\b/.test(ctx.all) && /\bDynamicDrawUsage\b/.test(ctx.all);
}

/** Uses of `name` or `this.name` as a whole identifier. */
function refs(text: string, name: string): { at: number; after: string }[] {
  return [...text.matchAll(new RegExp(String.raw`(?<![\w$.])(?:this\.)?${esc(name)}(?![\w$])`, "g"))].map((m) => ({
    at: m.index ?? 0,
    after: text.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 40),
  }));
}

const CONTROLS = "OrbitControls|MapControls|TrackballControls|ArcballControls|FlyControls|FirstPersonControls|TransformControls|PointerLockControls";
const BUNDLERS = /^(?:vite|webpack|parcel|rollup|esbuild|snowpack|wmr|astro|next|nuxt|@sveltejs\/kit|@vitejs\/[\w-]+|@web\/dev-server|react-scripts|@angular\/cli|gatsby|vue-cli-service|@vue\/cli-service|turbopack|rspack|@rspack\/cli|bun)$/;

/** Deprecations of recent releases, from the `@deprecated` warnings in the installed source. */
const DEPRECATED: { re: RegExp; since: number; what: (m: RegExpExecArray) => string; use: (m: RegExpExecArray) => string }[] = [
  {
    re: /\.(render|compute|clear|clearColor|clearDepth|clearStencil|hasFeature|initTexture)Async\s*\(/,
    since: 181,
    what: (m) => `\`${m[1]}Async()\``,
    use: (m) => `await renderer.init() once, then call ${m[1]}() (setAnimationLoop waits for init by itself).`,
  },
  { re: /\.detectSupportAsync\s*\(/, since: 181, what: () => "`KTX2Loader.detectSupportAsync()`", use: () => "await renderer.init(), then ktx2Loader.detectSupport(renderer)." },
  { re: /\.(fromScene|fromEquirectangular|fromCubemap)Async\s*\(/, since: 181, what: (m) => `\`PMREMGenerator.${m[1]}Async()\``, use: (m) => `await renderer.init(), then ${m[1]}().` },
  { re: /\.getColorBufferType\s*\(/, since: 182, what: () => "`getColorBufferType()`", use: () => "getOutputBufferType()." },
  { re: /\.setDecoderConfig\s*\(/, since: 185, what: () => "`DRACOLoader.setDecoderConfig()` (removed in r194)", use: () => "Drop it: DRACOLoader will always use the WASM decoder." },
  { re: /\bSVGLoader\.createShapes\s*\(/, since: 185, what: () => "`SVGLoader.createShapes()`", use: () => "shapePath.toShapes() for each path of the SVG data." },
  { re: /\blineColorNode\b/, since: 185, what: () => "`Line2NodeMaterial.lineColorNode`", use: () => "colorNode." },
  { re: /\biridescenceThicknessRange\b/, since: 187, what: () => "`iridescenceThicknessRange`", use: () => "iridescenceThicknessMinimum and iridescenceThicknessMaximum." },
  { re: /\.library\.addLight\s*\(/, since: 187, what: () => "`renderer.library.addLight()`", use: () => "CustomLight.registerNode( CustomLightNode )." },
];

const TSL_RENAMED: Record<string, { to: string; since: number }> = {
  directionToColor: { to: "packNormalToRGB", since: 185 },
  colorToDirection: { to: "unpackRGBToNormal", since: 185 },
  directionToFaceDirection: { to: "negateOnBackSide", since: 185 },
  PI2: { to: "TWO_PI", since: 181 },
};

/** Names a file imports from 'three/tsl' (local -> imported). */
export function tslImports(f: SourceFile): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of f.text.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"]three\/tsl['"]/g)) {
    for (const part of (m[1] ?? "").split(",")) {
      const [imported, local] = part.trim().split(/\s+as\s+/);
      if (imported) out.set((local ?? imported).trim(), imported.trim());
    }
  }
  return out;
}

/** Function components (capitalized, returning JSX): their body ranges. */
function componentBodies(f: SourceFile): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  const res = [
    /function\s+[A-Z][\w$]*\s*\([^)]{0,400}\)\s*(?::[^{;]{0,120})?\{/g,
    /(?:const|let)\s+[A-Z][\w$]*\s*(?::[^=]{0,120})?=\s*(?:(?:React\.)?(?:memo|forwardRef)\s*\(\s*)?(?:function\s*[\w$]*\s*\([^)]{0,400}\)|\([^)]{0,400}\)\s*(?::[^=]{0,120})?=>|[\w$]+\s*=>)\s*\{/g,
  ];
  for (const re of res) {
    for (const m of f.text.matchAll(re)) {
      const open = (m.index ?? 0) + m[0].length - 1;
      const close = closeOf(f.text, open);
      if (close < 0) continue;
      if (/\breturn\s*\(?\s*<[\w>]/.test(f.text.slice(open, close))) out.push({ start: open, end: close });
    }
  }
  return out;
}

/** Blank everything in a component body that does not run on every render: hook arguments and nested functions. */
function renderOnly(body: string): string {
  const mask = body.split("");
  const blank = (a: number, b: number) => {
    for (let i = a; i < b && i < mask.length; i++) if (mask[i] !== "\n") mask[i] = " ";
  };
  for (const m of body.matchAll(/\buse[A-Z][\w$]*\s*\(/g)) {
    const open = (m.index ?? 0) + m[0].length - 1;
    const close = closeOf(body, open);
    if (close > 0) blank(open, close);
  }
  for (const m of body.matchAll(/=>\s*|\bfunction\b[^{(]*\([^)]*\)\s*/g)) {
    const i = (m.index ?? 0) + m[0].length;
    if (body[i] === "{") {
      const close = closeOf(body, i);
      if (close > 0) blank(i, close);
    } else if (m[0].startsWith("=>")) {
      // expression body: up to the next , ) } ; at this depth
      let depth = 0;
      let j = i;
      for (; j < body.length; j++) {
        const c = body[j];
        if (c === "(" || c === "[" || c === "{") depth++;
        else if (c === ")" || c === "]" || c === "}") {
          if (depth === 0) break;
          depth--;
        } else if ((c === "," || c === ";") && depth === 0) break;
      }
      blank(i, j);
    }
  }
  return mask.join("");
}

function deprecationRule(ctx: Ctx, report: Report): void {
  for (const f of ctx.three) {
    for (const d of DEPRECATED) {
      if (ctx.release < d.since) continue;
      for (const m of f.text.matchAll(new RegExp(d.re.source, "g"))) {
        const mm = m as RegExpExecArray;
        report(f, m.index ?? 0, { message: `${d.what(mm)} is deprecated since r${d.since}.`, fix: `Use ${d.use(mm)}` });
      }
    }
    // THREE.Source / an imported Source only, not any class called Source
    if (ctx.release >= 186) {
      const nsNames = [...f.namespaces].map(esc).join("|") || "THREE";
      const re = f.named.get("Source") === "Source" ? /new\s+Source\s*\(/g : new RegExp(String.raw`new\s+(?:${nsNames})\.Source\s*\(`, "g");
      for (const m of f.text.matchAll(re)) report(f, m.index ?? 0, { message: "`Source` was renamed `TextureSource` in r186.", fix: "Use new THREE.TextureSource( data )." });
    }
  }
}

export const SCENE_RULES: Rule[] = [
  // ---- modules and imports ----
  {
    id: "tsl-import-path",
    category: "correctness",
    severity: "error",
    title: "TSL imported from the wrong module",
    message: "This name is not exported by the module it is imported from.",
    fix: "Import TSL functions from 'three/tsl' and WebGPU classes from 'three/webgpu'.",
    check(ctx, report) {
      const b = ctx.install && buildExports(ctx.install.root);
      if (!b || !ctx.install) return;
      for (const f of ctx.three) {
        for (const m of f.text.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"](three|three\/webgpu|three\/tsl)['"]/g)) {
          const mod = m[2] as "three" | "three/webgpu" | "three/tsl";
          const own = mod === "three" ? b.three : mod === "three/webgpu" ? b.webgpu : b.tsl;
          const listStart = (m.index ?? 0) + m[0].indexOf("{");
          for (const part of splitTop(m[1] ?? "")) {
            const name = part.text.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0]?.trim() ?? "";
            if (!name || own.has(name) || /^type\s/.test(part.text.trim())) continue;
            let where: string | undefined;
            if (mod !== "three/tsl") {
              if (!b.tsl.has(name)) continue; // unknown-symbol explains the rest
              where = "three/tsl";
            } else where = b.webgpu.has(name) ? "three/webgpu" : b.three.has(name) ? "three" : undefined;
            report(f, listStart + 1 + part.at + part.text.search(/\S/), {
              message: `\`${name}\` is not exported by '${mod}' in three r${ctx.install.release}${where ? `; it lives in '${where}'` : ""}, so the import fails ("does not provide an export named").`,
              fix: where ? `import { ${name} } from '${where}';` : "Look the name up with `threesmith api`.",
            });
          }
        }
      }
    },
  },
  {
    id: "three-src-import",
    category: "correctness",
    severity: "error",
    title: "Importing from three/src next to three",
    message: "'three/src/...' is a second copy of three next to 'three' (build/three.module.js), so instanceof / isX checks between the two fail and three warns about multiple instances.",
    fix: "Import everything from 'three' (or 'three/webgpu', 'three/tsl', 'three/addons/...').",
    check(ctx, report) {
      if (!/from\s+['"]three(?:\/webgpu|\/tsl|\/addons\/[^'"]*|\/examples\/jsm\/[^'"]*)?['"]/.test(ctx.all)) return;
      for (const f of ctx.three) for (const m of f.text.matchAll(/from\s+['"]three\/src\//g)) report(f, m.index ?? 0);
    },
  },
  {
    id: "importmap-missing",
    category: "correctness",
    severity: "error",
    title: "Bare 'three' import in a page without an import map",
    message: "The page imports 'three' by its bare name but has no import map and the project has no bundler, so the browser fails with \"Failed to resolve module specifier\".",
    fix: 'Add <script type="importmap">{ "imports": { "three": "<url>/build/three.module.js", "three/addons/": "<url>/examples/jsm/" } }</script> before the module script, or use a bundler such as Vite.',
    check(ctx, report) {
      const deps = { ...ctx.packageJson?.dependencies, ...ctx.packageJson?.devDependencies };
      if (Object.keys(deps).some((d) => BUNDLERS.test(d))) return;
      if (ctx.files.some((f) => /(?:^|\/)(?:vite|webpack|rollup|esbuild|parcel|astro|next|nuxt|svelte)\.config\.\w+$/.test(f.path))) return;
      const bare = /(?:\bfrom\s*|\bimport\s*\(?\s*)['"]three(?:\/[^'"]*)?['"]/;
      for (const f of ctx.files) {
        if (!/\.html?$/.test(f.path) || /type\s*=\s*["']importmap["']/.test(f.raw)) continue;
        for (const m of f.raw.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\b[^>]*>/gi)) {
          const attrs = m[1] ?? "";
          if (!/type\s*=\s*["']module["']/.test(attrs)) continue;
          let hit = bare.test(m[2] ?? "");
          const src = /\bsrc\s*=\s*["']([^"']+)["']/.exec(attrs)?.[1];
          if (!hit && src && !/^(?:https?:)?\/\//.test(src)) {
            const want = join(dirname(f.path), src.replace(/^\//, "")).split("\\").join("/");
            const target = ctx.files.find((x) => x.path === want);
            hit = !!target && bare.test(target.text);
          }
          if (hit) report(f, m.index ?? 0);
        }
      }
    },
  },
  {
    id: "addon-path-extension",
    category: "correctness",
    severity: "warn",
    title: "Addon import without .js",
    message: "The addon path has no `.js`; browsers with an import map and Node ESM do not add extensions, so the import fails there (some bundlers hide it).",
    fix: "Write the full file name, e.g. 'three/addons/controls/OrbitControls.js'.",
    check(ctx, report) {
      if (!ctx.install) return;
      const root = ctx.install.root;
      for (const f of ctx.three) {
        for (const m of f.text.matchAll(/(?:from\s*|import\s*\(\s*)['"]three\/(?:addons|examples\/jsm)\/([^'"]+)['"]/g)) {
          const rel = m[1] ?? "";
          if (!/\.\w+$/.test(rel) && existsSync(join(root, "examples", "jsm", rel + ".js"))) report(f, m.index ?? 0, { fix: `Use '${m[0].includes("examples/jsm") ? "three/examples/jsm" : "three/addons"}/${rel}.js'.` });
        }
      }
    },
  },
  {
    id: "rgbe-loader-deprecated",
    category: "api",
    severity: "info",
    title: "RGBELoader is now HDRLoader",
    message: "`RGBELoader` was renamed `HDRLoader` in r180; the old name is a deprecated subclass that only warns.",
    fix: "import { HDRLoader } from 'three/addons/loaders/HDRLoader.js'; and use new HDRLoader() (same API).",
    deprecatedIn: 180,
    introducedIn: 180,
    check(ctx, report) {
      for (const f of ctx.three) {
        const m = /\bimport\b[^;]*\bRGBELoader\b|new\s+(?:[\w$]+\.)?RGBELoader\b/.exec(f.text);
        if (m) report(f, m.index);
      }
    },
  },
  {
    id: "deprecated-loader",
    category: "api",
    severity: "warn",
    title: "Loader that three is phasing out",
    message: "This loader is deprecated.",
    fix: "Convert the files to glTF.",
    introducedIn: 179,
    check(ctx, report) {
      const table: Record<string, { since: number; message: string; fix: string }> = {
        USDZLoader: { since: 179, message: "`USDZLoader` is deprecated since r179.", fix: "Use USDLoader from 'three/addons/loaders/USDLoader.js'." },
        VTKLoader: { since: 184, message: "`VTKLoader` is deprecated since r184 and will be removed in r194.", fix: "Export the VTK files to glTF and load them with GLTFLoader." },
        LWOLoader: { since: 185, message: "`LWOLoader` is deprecated since r185 and will be removed in r195.", fix: "Export the LWO files to glTF and load them with GLTFLoader." },
      };
      for (const f of ctx.three) {
        for (const m of f.text.matchAll(/from\s+['"]three\/(?:addons|examples\/jsm)\/loaders\/(USDZLoader|VTKLoader|LWOLoader)\.js['"]/g)) {
          const t = table[m[1] ?? ""];
          if (t && ctx.release >= t.since) report(f, m.index ?? 0, { message: t.message, fix: t.fix });
        }
      }
    },
  },

  // ---- loaders ----
  {
    id: "ktx2-no-detect-support",
    category: "correctness",
    severity: "error",
    title: "KTX2Loader without detectSupport(renderer)",
    message: "KTX2Loader throws \"Missing initialization with `.detectSupport( renderer )`\" on the first .ktx2 texture.",
    fix: "ktx2Loader.detectSupport( renderer ) once the renderer exists (after await renderer.init() for WebGPURenderer).",
    check(ctx, report) {
      if (/\.detectSupport(?:Async)?\s*\(/.test(whole(ctx))) return;
      const c = created(ctx, "KTX2Loader")[0];
      if (c) report(c.f, c.at);
    },
  },
  {
    id: "decoder-not-attached",
    category: "correctness",
    severity: "error",
    title: "Draco / KTX2 / Meshopt decoder never handed to GLTFLoader",
    message: "The decoder is created but never given to the GLTFLoader, so compressed models fail.",
    fix: "gltfLoader.setDRACOLoader( dracoLoader ) / setKTX2Loader( ktx2Loader ) / setMeshoptDecoder( MeshoptDecoder ).",
    check(ctx, report) {
      if (!/\bGLTFLoader\b/.test(ctx.all)) return;
      const cases: [string, RegExp, string, string][] = [
        ["DRACOLoader", /setDRACOLoader\s*\(/, "No DRACOLoader instance provided", "gltfLoader.setDRACOLoader( dracoLoader );"],
        ["KTX2Loader", /setKTX2Loader\s*\(/, "setKTX2Loader must be called before loading KTX2 textures", "gltfLoader.setKTX2Loader( ktx2Loader );"],
      ];
      for (const [cls, attached, error, fix] of cases) {
        if (attached.test(ctx.all)) continue;
        for (const c of created(ctx, cls)) {
          // used on its own (dracoLoader.load / ktx2Loader.load) is fine
          if (!c.name || refs(ctx.all, c.name).some((r) => /^\s*\.\s*(?:load|loadAsync|parse|decodeDracoFile|decodeGeometry)\s*\(/.test(r.after))) continue;
          report(c.f, c.at, { message: `The ${cls} is never passed to the GLTFLoader, so a compressed model throws "${error}".`, fix });
        }
      }
      if (/setMeshoptDecoder\s*\(/.test(whole(ctx))) return;
      for (const f of ctx.three) {
        const m = /import\s*\{[^}]*\bMeshoptDecoder\b[^}]*\}\s*from/.exec(f.text);
        if (m) report(f, m.index, { message: "MeshoptDecoder is imported but never set, so meshopt models throw \"setMeshoptDecoder must be called before loading compressed files\".", fix: "gltfLoader.setMeshoptDecoder( MeshoptDecoder );" });
      }
    },
  },
  {
    id: "decoder-setter-assigned",
    category: "correctness",
    severity: "error",
    title: "setDRACOLoader / setKTX2Loader / setMeshoptDecoder assigned instead of called",
    message: "`loader.setKTX2Loader = ktx2` replaces the method on that loader instead of calling it, so the GLTFLoader never gets the decoder and compressed models still fail.",
    fix: "Call it: gltfLoader.setKTX2Loader( ktx2Loader ) (three_decoders write: true rewrites it).",
    check(ctx, report) {
      for (const f of ctx.three) {
        for (const m of f.text.matchAll(/\.(setDRACOLoader|setKTX2Loader|setMeshoptDecoder)\s*=(?![=>])/g)) {
          report(f, m.index ?? 0, { message: `\`.${m[1]} = ...\` replaces the method instead of calling it, so the GLTFLoader never gets the decoder and compressed models still fail.`, fix: `Call it: .${m[1]}( ... ) (three_decoders write: true rewrites it).` });
        }
      }
    },
  },
  {
    id: "ktx2-transcoder-version",
    category: "correctness",
    severity: "warn",
    title: "KTX2 transcoder from a CDN of another three release",
    message: "KTX2Loader's worker code calls into basis_transcoder.js, which changes between three releases: a transcoder from another release can fail to load or transcode.",
    fix: "Use the transcoder of the installed three: copy node_modules/three/examples/jsm/libs/basis/ (three_decoders write: true does it), or pin the CDN path to the same version.",
    check(ctx, report) {
      const installed = ctx.install?.version;
      if (!installed) return;
      for (const f of ctx.three) {
        for (const m of f.text.matchAll(/\.setTranscoderPath\s*\(\s*(['"`])(?:https?:)?\/\/(?:cdn\.jsdelivr\.net\/npm|unpkg\.com|esm\.sh)\/three(?:@([^/'"`]+))?\//g)) {
          const found = m[2];
          if (found === installed) continue;
          report(f, m.index ?? 0, {
            message: found && /^\d+\.\d+\.\d+$/.test(found)
              ? `The KTX2 transcoder comes from three@${found}, but three ${installed} is installed: KTX2Loader's worker and basis_transcoder.js must be from the same release.`
              : `The KTX2 transcoder comes from an unpinned three (${found ? `@${found}` : "no version"}) on a CDN: it moves to new releases on its own while the installed three ${installed} stays, so they stop matching.`,
          });
        }
      }
    },
  },
  {
    id: "no-context-loss-handler",
    category: "lifecycle",
    severity: "info",
    title: "Renders on demand and never draws again after a lost WebGL context",
    message: "The page draws only when something changes (no animation loop) and never listens for webglcontextrestored. Phones lose the WebGL context of a page in the background; three restores its own state, but nothing draws again, so the canvas stays blank until the next input.",
    fix: "renderer.domElement.addEventListener( 'webglcontextrestored', () => render() ); (three_device lose_context: true tests it)",
    check(ctx, report) {
      if (ctx.three.some((f) => f.r3f)) return;
      const re = /new\s+(?:[\w$]+\.)?WebGLRenderer\s*\(/;
      const f = ctx.three.find((x) => re.test(x.text));
      if (!f || !/\.render\s*\(/.test(ctx.all)) return;
      if (/\bsetAnimationLoop\s*\(|\brequestAnimationFrame\s*\(|webglcontext(?:restored|lost)/.test(whole(ctx))) return;
      report(f, f.text.search(re));
    },
  },
  {
    id: "file-loader-no-return",
    category: "api",
    severity: "error",
    title: "FileLoader.load() returns nothing",
    message: "Since r184 FileLoader.load() and ImageBitmapLoader.load() return undefined; the result only arrives in onLoad.",
    fix: "Use the onLoad callback, or const data = await loader.loadAsync( url ).",
    introducedIn: 184,
    removedIn: 184,
    check(ctx, report) {
      for (const f of ctx.three) {
        for (const m of f.text.matchAll(/=\s*new\s+(?:[\w$]+\.)?(?:FileLoader|ImageBitmapLoader)\s*\([^)]*\)\s*\.\s*load\s*\(/g)) report(f, m.index ?? 0);
        // a name that only ever holds a FileLoader in this file
        const names = created({ ...ctx, three: [f] }, "FileLoader|ImageBitmapLoader").flatMap((c) => (c.name ? [c.name] : []));
        for (const n of new Set(names)) {
          if (new RegExp(String.raw`\b${esc(n)}\s*=\s*(?!new\s+(?:[\w$]+\.)?(?:FileLoader|ImageBitmapLoader)\b)\S`).test(f.text)) continue;
          for (const m of f.text.matchAll(new RegExp(String.raw`=\s*(?:this\.)?${esc(n)}\s*\.\s*load\s*\(`, "g"))) report(f, m.index ?? 0);
        }
      }
    },
  },

  // ---- controls ----
  {
    id: "transform-controls-add",
    category: "correctness",
    severity: "error",
    title: "TransformControls added to the scene",
    message: "Since r169 TransformControls is not an Object3D: scene.add(controls) logs \"object not an instance of THREE.Object3D\" and no gizmo shows.",
    fix: "scene.add( controls.getHelper() );",
    introducedIn: 169,
    check(ctx, report) {
      for (const c of created(ctx, "TransformControls")) {
        if (!c.name) continue;
        const f = c.f;
        for (const m of f.text.matchAll(new RegExp(String.raw`\.add\s*\((?:[^()]*,)?\s*(?:this\.)?${esc(c.name)}\s*[,)]`, "g"))) report(f, m.index ?? 0, { fix: `scene.add( ${c.name}.getHelper() );` });
      }
    },
  },
  {
    id: "controls-document",
    category: "correctness",
    severity: "error",
    title: "Controls given `document` as their element",
    message: "Controls need an element: with `document` they set document.style.touchAction and throw \"Cannot set properties of undefined (setting 'touchAction')\".",
    fix: "Pass the canvas: new OrbitControls( camera, renderer.domElement ).",
    check(ctx, report) {
      for (const f of ctx.three) for (const m of f.text.matchAll(new RegExp(String.raw`new\s+(?:[\w$]+\.)?(?:${CONTROLS})\s*\(\s*[\w$.]+\s*,\s*document\s*\)`, "g"))) report(f, m.index ?? 0);
    },
  },
  {
    id: "controls-no-element",
    category: "correctness",
    severity: "warn",
    title: "Controls without a DOM element",
    message: "Controls created without a DOM element listen to nothing (since r175 they need one), so mouse and touch do nothing.",
    fix: "new OrbitControls( camera, renderer.domElement ), or call controls.connect( element ) later.",
    check(ctx, report) {
      if (/\.connect\s*\(\s*[\w$.]+\s*\)/.test(ctx.all)) return;
      for (const f of ctx.three) for (const m of f.text.matchAll(new RegExp(String.raw`new\s+(?:[\w$]+\.)?(?:${CONTROLS})\s*\(\s*[\w$.]+\s*\)`, "g"))) report(f, m.index ?? 0);
    },
  },

  // ---- animation ----
  {
    id: "mixer-never-updated",
    category: "correctness",
    severity: "error",
    title: "AnimationMixer is never updated",
    message: "An AnimationMixer only animates when mixer.update(delta) runs every frame; this one is never updated, so the model stays in its bind pose.",
    fix: "In the animation loop: mixer.update( timer.getDelta() ); (or clock.getDelta()).",
    check(ctx, report) {
      for (const c of created(ctx, "AnimationMixer")) {
        if (!c.name) continue;
        const uses = refs(ctx.all, c.name).filter((r) => !/^\s*(?::[^=]+)?=(?!=)/.test(r.after));
        if (uses.some((r) => /^\s*\??\.\s*update\s*\(/.test(r.after))) continue;
        // handed on (pushed to an array, returned, passed to a function): someone else may update it
        if (uses.some((r) => !/^\s*\??\.\s*(?:clipAction|existingAction|addEventListener|stopAllAction|timeScale|setTime|time\b|uncacheRoot|uncacheClip|uncacheAction)/.test(r.after))) continue;
        if (/export\s/.test(c.f.text.slice(Math.max(0, c.at - 60), c.at))) continue;
        report(c.f, c.at);
      }
    },
  },
  {
    id: "clip-action-unused",
    category: "correctness",
    severity: "warn",
    title: "clipAction() without play()",
    message: "clipAction() only creates the action; nothing plays until .play() is called on it.",
    fix: "mixer.clipAction( clip ).play();",
    check(ctx, report) {
      for (const f of ctx.three) {
        for (const m of f.text.matchAll(/\.clipAction\s*\(/g)) {
          const open = (m.index ?? 0) + m[0].length - 1;
          const close = closeOf(f.text, open);
          if (close < 0 || /^\s*\??\./.test(f.text.slice(close + 1, close + 20))) continue;
          const before = f.text.slice(Math.max(0, (m.index ?? 0) - 200), m.index ?? 0).replace(/[\w$.[\]]*$/, "");
          const assign = /(?:(?:const|let|var)\s+)?([\w$]+)\s*=\s*$/.exec(before);
          if (assign?.[1] && !/[=!<>]=\s*$|=>\s*$/.test(before)) {
            if (refs(f.text, assign[1]).length <= 1) report(f, m.index ?? 0);
          } else if (/(?:^|[;{}])\s*$/.test(before) && !/\b(?:return|await|yield)\s*$/.test(before)) report(f, m.index ?? 0);
        }
      }
    },
  },

  // ---- buffers ----
  {
    id: "instanced-no-needs-update",
    category: "correctness",
    severity: "error",
    title: "Instances changed every frame without needsUpdate",
    message: "setMatrixAt()/setColorAt() only change the CPU copy; after the first frame the GPU sees nothing until instanceMatrix.needsUpdate (instanceColor.needsUpdate) is set.",
    fix: "After the loop over instances: mesh.instanceMatrix.needsUpdate = true; (and mesh.instanceColor.needsUpdate = true).",
    check(ctx, report) {
      if (!/InstancedMesh|<instancedMesh\b/.test(ctx.all) || /BatchedMesh/.test(ctx.all) || webgpuDynamic(ctx)) return;
      const matrixOk = /instanceMatrix\s*\.\s*needsUpdate\s*=\s*true/.test(ctx.all);
      const colorOk = /instanceColor\s*\.\s*needsUpdate\s*=\s*true/.test(ctx.all);
      for (const f of ctx.three) {
        for (const b of loopBodies(f)) {
          const body = f.text.slice(b.start, b.end);
          const m = !matrixOk ? /\.setMatrixAt\s*\(/.exec(body) : null;
          if (m) report(f, b.start + m.index);
          const c = !colorOk ? /\.setColorAt\s*\(/.exec(body) : null;
          if (c) report(f, b.start + c.index, { message: "setColorAt() only changes the CPU copy; after the first frame the GPU sees nothing until instanceColor.needsUpdate is set.", fix: "mesh.instanceColor.needsUpdate = true; after the loop." });
        }
      }
    },
  },
  {
    id: "attribute-no-needs-update",
    category: "correctness",
    severity: "error",
    title: "Vertex data changed every frame without needsUpdate",
    message: "The attribute is written in the frame loop but never flagged, so the GPU keeps the old vertices.",
    fix: "After writing: geometry.attributes.position.needsUpdate = true; (and computeVertexNormals() / computeBoundingSphere() if they depend on it).",
    check(ctx, report) {
      if (webgpuDynamic(ctx)) return;
      const write = /\.set(?:XY|XYZ|XYZW)\s*\(|\.(?:attributes\s*\.\s*[\w$]+|getAttribute\s*\([^)]*\))\s*\.\s*(?:array\s*\[[^\]]+\]\s*=(?!=)|set[XYZW]\s*\(|set\s*\()/;
      for (const f of ctx.three) {
        if (/needsUpdate\s*=\s*true|\.version\s*\+\+|\+\+\s*[\w$.]+\.version\b/.test(f.text)) continue;
        for (const b of loopBodies(f)) {
          const m = write.exec(f.text.slice(b.start, b.end));
          if (m) report(f, b.start + m.index);
        }
      }
    },
  },
  {
    id: "buffer-attribute-plain-array",
    category: "correctness",
    severity: "error",
    title: "BufferAttribute given a plain array throws at load",
    message: "`THREE.BufferAttribute` needs a typed array and throws on a plain array, so the page dies at load.",
    fix: "Use new THREE.Float32BufferAttribute( [ ... ], 3 ) (it accepts a plain array) or new THREE.BufferAttribute( new Float32Array( [ ... ] ), 3 ).",
    check(ctx, report) {
      // Literal arrays only for now: a plain variable declared as `const name = [...]`
      // is the second step (see #39) and stays quiet here rather than guessed at.
      for (const cls of ["BufferAttribute", "InstancedBufferAttribute"]) {
        for (const c of created(ctx, cls)) {
          const args = callArgs(c.f.text, c.at + c.f.text.slice(c.at).indexOf("("));
          if (!args) continue;
          const first = splitTop(c.f.text.slice(args.start, args.end))[0]?.text.trim() ?? "";
          if (first.startsWith("[")) report(c.f, c.at);
        }
      }
    },
  },
  legacy("update-range-removed", "updateRange was replaced by addUpdateRange()", /\.updateRange\b/, "`BufferAttribute.updateRange` was deprecated in r159 and removed in r169.", "attribute.clearUpdateRanges(); attribute.addUpdateRange( start, count ); attribute.needsUpdate = true;", { deprecatedIn: 159, removedIn: 169, introducedIn: 159 }),

  // ---- camera and depth ----
  {
    id: "camera-aspect-fixed",
    category: "correctness",
    severity: "warn",
    title: "Camera aspect never matches the canvas",
    message: "The camera keeps a fixed aspect (1 when left out) and it is never set from the canvas size, so the picture is stretched.",
    fix: "new THREE.PerspectiveCamera( 60, width / height, 0.1, 100 ), and on resize: camera.aspect = width / height; camera.updateProjectionMatrix();",
    check(ctx, report) {
      if (ctx.three.some((f) => f.r3f)) return;
      for (const c of created(ctx, "PerspectiveCamera")) {
        if (!c.name) continue;
        const a = callArgs(c.f.text, c.at + c.f.text.slice(c.at).indexOf("("));
        const args = a ? splitTop(c.f.text.slice(a.start, a.end)).map((p) => p.text.trim()) : [];
        const aspect = args[1];
        if (aspect !== undefined && !/^\d*\.?\d+$/.test(aspect)) continue;
        const n = esc(c.name);
        if (new RegExp(String.raw`\b${n}\s*\.\s*aspect\s*=(?!=)`).test(ctx.all)) continue;
        if (!new RegExp(String.raw`\.render\s*\(\s*[\w$.]+\s*,\s*(?:this\.)?${n}\s*\)|RenderPass\s*\(\s*[\w$.]+\s*,\s*(?:this\.)?${n}\s*\)`).test(c.f.text)) continue;
        // views, scissor rects, render targets and XR cameras have their own aspect
        if (/setRenderTarget\s*\(|setScissor\s*\(|setViewport\s*\(|\.xr\b/.test(c.f.text)) continue;
        const size = /setSize\s*\(\s*(\d+)\s*,\s*(\d+)/.exec(ctx.all);
        if (size && Math.abs(Number(size[1]) / Number(size[2]) - Number(aspect ?? 1)) < 0.01) continue;
        report(c.f, c.at);
      }
    },
  },
  {
    id: "raycast-mouse-window",
    category: "correctness",
    severity: "warn",
    title: "Pointer coordinates from the window, canvas sized from a container",
    message: "The pointer is normalized by the window size while the canvas is sized from its container, so raycasts pick the wrong objects.",
    fix: "const r = renderer.domElement.getBoundingClientRect(); pointer.x = ( ( e.clientX - r.left ) / r.width ) * 2 - 1; pointer.y = - ( ( e.clientY - r.top ) / r.height ) * 2 + 1;",
    check(ctx, report) {
      if (!/setSize\s*\([^)]*\b(?:clientWidth|offsetWidth|getBoundingClientRect|contentRect)\b/.test(ctx.all) || /setSize\s*\(\s*(?:window\.)?innerWidth\b/.test(ctx.all)) return;
      for (const f of ctx.three) for (const m of f.text.matchAll(/\bclient[XY]\s*\/\s*(?:window\.)?inner(?:Width|Height)\b/g)) report(f, m.index ?? 0);
    },
  },

  // ---- shadows, textures, loops ----
  {
    id: "cast-shadow-no-receiver",
    category: "correctness",
    severity: "warn",
    title: "Shadows are cast but nothing receives them",
    message: "Objects cast shadows but no object has receiveShadow, so the shadow map is rendered and never shown.",
    fix: "Set receiveShadow = true on the ground and other meshes that should show shadows.",
    check(ctx, report) {
      if (/receiveShadow/.test(whole(ctx))) return;
      if (!/shadowMap\s*\.\s*enabled\s*=\s*true|shadowMap\s*:\s*\{[^}]*enabled\s*:\s*true|<Canvas\b[^>]*\bshadows\b/.test(ctx.all)) return;
      // a mesh the project itself makes cast (a light casting onto objects an addon builds says nothing)
      for (const f of ctx.three) {
        for (const m of f.text.matchAll(/([\w$]+)\s*\.castShadow\s*=\s*true/g)) {
          if (/light|sun|lamp|spot/i.test(m[1] ?? "")) continue;
          report(f, m.index ?? 0);
          return;
        }
      }
    },
  },
  {
    id: "light-target-not-in-scene",
    category: "correctness",
    severity: "warn",
    title: "Light target is moved but never added to the scene",
    message: "three.js only updates a light target's world matrix when the target is in the scene graph, so moving light.target.position leaves the light pointing at the origin.",
    fix: "scene.add( light.target ); (or add both at once: scene.add( light, light.target ))",
    check(ctx, report) {
      for (const light of created(ctx, "DirectionalLight|SpotLight")) {
        if (!light.name) continue;
        const n = esc(light.name);
        const text = light.f.text;
        // the target is aimed somewhere: light.target.position.set(...), .x = ..., .copy(...)
        const aimed = new RegExp(String.raw`\b${n}\s*\.\s*target\s*\.\s*position\s*(?:\.\s*(?:set|copy|add|sub|setFromMatrixPosition)\s*\(|\s*\.\s*[xyz]\s*[-+*/]?=(?!=))`, "g");
        const at = aimed.exec(text);
        if (!at) continue;
        // handed a target the file already has (player, an object in the scene): that is the author's call
        if (new RegExp(String.raw`\b${n}\s*\.\s*target\s*=(?!=)\s*(?!new\b)`).test(text)) continue;
        // the target is added to the scene, alone or next to the light
        if (new RegExp(String.raw`\.\s*add\s*\([^)]{0,200}\b${n}\s*\.\s*target\b`).test(text)) continue;
        report(light.f, at.index ?? 0);
      }
    },
  },
  {
    id: "gltf-texture-flipy",
    category: "correctness",
    severity: "warn",
    title: "Texture put on a glTF material without flipY = false",
    message: "glTF UVs expect textures with flipY = false, but TextureLoader flips them, so this texture shows upside down on the model.",
    fix: "texture.flipY = false; (and texture.colorSpace = THREE.SRGBColorSpace for color maps) before assigning it.",
    check(ctx, report) {
      if (!/\bGLTFLoader\b/.test(ctx.all) || !/\bTextureLoader\b/.test(ctx.all) || /\bflipY\b/.test(ctx.all)) return;
      for (const f of ctx.three) {
        // textures this file loads with TextureLoader
        const loaders = created({ ...ctx, three: [f] }, "TextureLoader").flatMap((c) => (c.name ? [esc(c.name)] : []));
        const recv = [...loaders, String.raw`new\s+(?:[\w$]+\.)?TextureLoader\s*\([^)]*\)`].join("|");
        const textures = new Set([...f.text.matchAll(new RegExp(String.raw`(?:const|let|var)\s+([\w$]+)\s*=\s*(?:await\s+)?(?:${recv})\s*\.\s*load(?:Async)?\s*\(`, "g"))].map((m) => m[1] as string));
        if (!textures.size) continue;
        for (const m of f.text.matchAll(/\.traverse\s*\(/g)) {
          const open = (m.index ?? 0) + m[0].length - 1;
          const close = closeOf(f.text, open);
          if (close < 0) continue;
          const body = f.text.slice(open, close);
          for (const a of body.matchAll(/\.material\s*\.\s*(?:map|emissiveMap|normalMap|roughnessMap|metalnessMap|aoMap|alphaMap)\s*=(?!=)\s*([\w$]+)\s*[;\n)}]/g)) {
            if (textures.has(a[1] ?? "")) report(f, open + (a.index ?? 0));
          }
        }
      }
    },
  },
  {
    id: "double-animation-loop",
    category: "correctness",
    severity: "error",
    title: "The same loop runs on setAnimationLoop and requestAnimationFrame",
    message: "This function is driven by setAnimationLoop and also schedules itself with requestAnimationFrame, so it runs twice per frame (double speed, double cost).",
    fix: "Remove the requestAnimationFrame call; setAnimationLoop already calls the function every frame.",
    check(ctx, report) {
      for (const f of ctx.three) {
        const names = [...f.text.matchAll(/setAnimationLoop\s*\(\s*(?:this\.)?([\w$]+)\s*\)/g)].map((m) => m[1] as string).filter((n) => n !== "null");
        for (const n of new Set(names)) for (const m of f.text.matchAll(new RegExp(String.raw`requestAnimationFrame\s*\(\s*(?:this\.)?${esc(n)}\s*\)`, "g"))) report(f, m.index ?? 0);
      }
    },
  },
  {
    id: "stencil-not-enabled",
    category: "correctness",
    severity: "error",
    title: "Stencil used but the renderer has no stencil buffer",
    message: "The renderer's `stencil` option is false by default since r163, so stencilWrite / stencilFunc do nothing.",
    fix: "new THREE.WebGLRenderer( { stencil: true } ) (R3F: <Canvas gl={{ stencil: true }}>), or stencilBuffer: true on the render target.",
    introducedIn: 163,
    check(ctx, report) {
      if (/\bstencil\s*:\s*true|stencilBuffer\s*:\s*true/.test(whole(ctx))) return;
      for (const f of ctx.three) {
        const m = /\bstencilWrite\s*[:=]\s*\{?\s*true/.exec(f.text);
        if (m) {
          report(f, m.index);
          return;
        }
      }
    },
  },

  // ---- color ----
  {
    id: "composer-no-output-pass",
    category: "color",
    severity: "warn",
    title: "EffectComposer without OutputPass",
    message: "Since r155 tone mapping and the sRGB conversion only happen when rendering to the screen, so an EffectComposer without OutputPass shows dark, linear colors.",
    fix: "composer.addPass( new OutputPass() ); as the last pass (import { OutputPass } from 'three/addons/postprocessing/OutputPass.js').",
    introducedIn: 155,
    check(ctx, report) {
      if (/\bOutputPass\b|GammaCorrectionShader/.test(whole(ctx))) return;
      // three's own EffectComposer only (pmndrs' postprocessing handles color space itself)
      for (const c of created(ctx, "EffectComposer")) if (/from\s+['"]three\/(?:addons|examples\/jsm)\/postprocessing\/EffectComposer\.js['"]/.test(c.f.text)) report(c.f, c.at);
    },
  },
  {
    id: "composer-double-gamma",
    category: "color",
    severity: "warn",
    title: "OutputPass and GammaCorrectionShader together",
    message: "OutputPass already converts to sRGB, so a GammaCorrectionShader pass as well applies the gamma twice and washes the image out.",
    fix: "Remove the ShaderPass( GammaCorrectionShader ); keep OutputPass as the last pass.",
    check(ctx, report) {
      for (const f of ctx.three) if (/new\s+(?:[\w$]+\.)?OutputPass\s*\(/.test(f.text)) for (const m of f.text.matchAll(/new\s+(?:[\w$]+\.)?ShaderPass\s*\(\s*(?:[\w$]+\.)?GammaCorrectionShader\b/g)) report(f, m.index ?? 0);
    },
  },
  {
    id: "env-map-intensity-ignored",
    category: "color",
    severity: "warn",
    title: "envMapIntensity does not scale scene.environment",
    message: "Since r163 `envMapIntensity` only scales a material's own envMap; with scene.environment it is replaced by scene.environmentIntensity.",
    fix: "Set scene.environmentIntensity (or give the material its own envMap).",
    introducedIn: 163,
    check(ctx, report) {
      if (!/\.environment\s*=(?!=)/.test(ctx.all) || /environmentIntensity|\benvMap\s*[:=](?!=)/.test(ctx.all)) return;
      for (const f of ctx.three) {
        const m = /\benvMapIntensity\s*[:=](?!=)(?!\s*1(?:\.0*)?\b)/.exec(f.text);
        if (m) {
          report(f, m.index);
          return;
        }
      }
    },
  },

  // ---- everyday mistakes ----
  {
    id: "add-gltf-result",
    category: "correctness",
    severity: "error",
    title: "The glTF result added instead of gltf.scene",
    message: "GLTFLoader hands over an object holding scene, animations and cameras, not an Object3D: scene.add(gltf) logs \"object not an instance of THREE.Object3D\" and the model never shows.",
    fix: "scene.add( gltf.scene );",
    check(ctx, report) {
      for (const f of ctx.three) {
        if (!/\bGLTFLoader\b/.test(f.text)) continue;
        const loaders = new Set(created({ ...ctx, three: [f] }, "GLTFLoader").flatMap((c) => (c.name ? [c.name] : [])));
        const recv = [...loaders].map(esc).concat(String.raw`new\s+(?:[\w$]+\.)?GLTFLoader\s*\([^)]*\)`).join("|");
        const results = new Set<string>();
        for (const m of f.text.matchAll(new RegExp(String.raw`(?:const|let|var)\s+([\w$]+)\s*=\s*await\s+(?:this\.)?(?:${recv})\s*\.\s*(?:loadAsync|parseAsync)\s*\(`, "g"))) results.add(m[1] as string);
        for (const m of f.text.matchAll(new RegExp(String.raw`(?:${recv})\s*\.\s*(?:load|parse)\s*\(`, "g"))) {
          const open = (m.index ?? 0) + m[0].length - 1;
          const close = closeOf(f.text, open);
          if (close < 0) continue;
          const cb = splitTop(f.text.slice(open + 1, close))[1]?.text ?? "";
          const p = /^\s*(?:async\s*)?(?:\(\s*([\w$]+)\s*\)|([\w$]+))\s*=>|^\s*function\s*[\w$]*\s*\(\s*([\w$]+)/.exec(cb);
          const name = p?.[1] ?? p?.[2] ?? p?.[3];
          if (name) results.add(name);
        }
        for (const n of results) for (const m of f.text.matchAll(new RegExp(String.raw`\.add\s*\(\s*${esc(n)}\s*\)`, "g"))) report(f, m.index ?? 0, { fix: `scene.add( ${n}.scene );` });
      }
    },
  },
  {
    id: "render-args-swapped",
    category: "correctness",
    severity: "error",
    title: "render(camera, scene)",
    message: "render() takes the scene first and the camera second; swapped, nothing is drawn.",
    fix: "renderer.render( scene, camera );",
    check(ctx, report) {
      for (const f of ctx.three) {
        for (const m of f.text.matchAll(/\.render\s*\(\s*((?:this\.)?\w*[cC]amera\w*)\s*,\s*((?:this\.)?\w*[sS]cene\w*)\s*\)/g)) {
          if (/[sS]cene/.test(m[1] ?? "")) continue;
          report(f, m.index ?? 0, { fix: `renderer.render( ${m[2]}, ${m[1]} );` });
        }
      }
    },
  },
  {
    id: "missing-target-arg",
    category: "correctness",
    severity: "error",
    title: "getWorldPosition() and friends called without a target",
    message: "This method writes into the vector you pass and returns it; called without one it throws a TypeError.",
    fix: "Create the vector once and pass it: const _p = new THREE.Vector3(); mesh.getWorldPosition( _p ); (not every frame, see alloc-in-loop).",
    check(ctx, report) {
      const noArgs = String.raw`\s*(?:\?\.)?\s*\(\s*\)`;
      const fixFor = (method: string, recv: string, cls: string, v: string): string =>
        `Create the ${cls} once and pass it: const ${v} = new THREE.${cls}(); ${recv}.${method}( ${v} ); (not every frame, see alloc-in-loop).`;
      for (const f of ctx.three) {
        // same offsets as f.text: string contents blanked so a call written inside a string is not reported,
        // code inside a template's ${ ... } kept, because that code runs, and HTML/JSX markup text blanked
        const code = executableCode(f.path, /\.[jt]sx$/i.test(f.path) || /\.(?:vue|svelte|html?)$/i.test(f.path) ? f.raw : f.text);
        // a Box3 variable counts only in the file that creates it, and only when the constructor is real code
        const boxNames = new Set<string>();
        for (const m of code.matchAll(newRe("Box3"))) {
          const name = assignedName(code, m.index ?? 0);
          if (name) boxNames.add(name);
        }
        // each name is only a Box3 where its own binding says so: a Box3 in one function must not make an
        // unrelated same-named variable in another scope a Box3
        const blocks = blocksOf(code);
        const params = buildParamIndex(code, blocks);
        // function-body metadata comes from that one signature pass, so scope filters never rescan a signature
        const fnBodyAt = (start: number): boolean => params.bodies.has(start);
        const fnScopeAt = (start: number): boolean =>
          params.scopes.has(start) || /=>\s*$/.test(code.slice(Math.max(0, start - 12), start));
        const ctorBodyAt = (start: number): boolean => params.bodies.get(start)?.ctor === true;
        const staticBodyAt = (start: number): boolean => params.bodies.get(start)?.stat === true;
        const arrowScopes: Block[] = [];
        for (const m of code.matchAll(/=>/g)) {
          let j = (m.index ?? 0) + 2;
          while (j < code.length && /\s/.test(code[j] as string)) j++;
          if (code[j] === "{") continue;
          arrowScopes.push(arrowBodyScope(code, blocks, j));
        }
        const destructuredDeclSites = destructuredDecls(code);
        const destructuredLocals: { name: string; at: number; declAt: number; isVar: boolean }[] = destructuredDeclSites.map((d) => ({
          name: d.name,
          at: d.at,
          declAt: d.declAt,
          isVar: d.isVar,
        }));
        const destructuredRanges = destructuredDeclSites
          .map((d) => ({ start: d.patternStart, end: d.patternEnd }))
          .sort((a, b) => a.start - b.start);
        const destructuredAssigns: { name: string; at: number; rhsAt: number }[] = [];
        const destructuredMemberAssigns: { name: string; at: number }[] = [];
        let declRange = 0;
        for (let i = 0; i < code.length; i++) {
          const ch = code[i];
          if (ch !== "{" && ch !== "[") continue;
          while (declRange < destructuredRanges.length && (destructuredRanges[declRange] as { end: number }).end <= i) declRange++;
          if (declRange < destructuredRanges.length && (destructuredRanges[declRange] as { start: number }).start <= i) continue;
          const before = code.slice(Math.max(0, i - 20), i);
          if (/\b(?:const|let|var)\s+$/.test(before)) continue;
          if (ch === "[") {
            let p = i - 1;
            while (p >= 0 && /\s/.test(code[p] as string)) p--;
            if (p >= 0 && /[\w$)\]}?]/.test(code[p] as string)) continue;
          }
          const close = closeOf(code, i);
          if (close < 0) continue;
          let j = skipSpace(code, close + 1);
          if (code[j] !== "=" || code[j + 1] === "=" || code[j + 1] === ">") continue;
          const found = new Map<number, Block>();
          registerBindingPattern(code, i, close + 1, { start: 0, end: code.length }, found, (memberName, memberAt) => {
            destructuredMemberAssigns.push({ name: memberName, at: memberAt });
          });
          for (const at of found.keys()) {
            const name = /^[\w$]+/.exec(code.slice(at))?.[0];
            if (name) destructuredAssigns.push({ name, at, rhsAt: j + 1 });
          }
        }
        const catchBindings: { name: string; at: number; scope: Block }[] = [];
        for (const m of code.matchAll(/\bcatch\s*\(/g)) {
          const open = (m.index ?? 0) + m[0].length - 1;
          const close = closeOf(code, open);
          if (close < 0) continue;
          const bodyStart = skipSpace(code, close + 1);
          const scope = blockAtStart(blocks, bodyStart);
          if (!scope) continue;
          const found = new Map<number, Block>();
          const patternStart = skipSpace(code, open + 1);
          if (code[patternStart] === "{" || code[patternStart] === "[") {
            const patternClose = closeOf(code, patternStart);
            if (patternClose > 0) registerBindingPattern(code, patternStart, patternClose + 1, scope, found);
          } else {
            const param = /^[\w$]+/.exec(code.slice(patternStart))?.[0];
            if (param) found.set(patternStart, scope);
          }
          for (const at of found.keys()) {
            const name = /^[\w$]+/.exec(code.slice(at))?.[0];
            if (name) catchBindings.push({ name, at, scope });
          }
        }
        const rootBlock: Block = { start: 0, end: code.length };
        const blockIdx = buildIntervalIndex(blocks.map((b) => ({ start: b.start, end: b.end, value: b })));
        const classIdx = buildIntervalIndex(
          blocks.filter((b) => isClassBlock(code, b.start)).map((b) => ({ start: b.start, end: b.end, value: b })),
        );
        const staticIdx = buildIntervalIndex(
          blocks.filter((b) => isStaticBlock(code, b.start)).map((b) => ({ start: b.start, end: b.end, value: b })),
        );
        const funcBlockIdx = buildIntervalIndex(
          blocks.filter((b) => fnScopeAt(b.start)).map((b) => ({ start: b.start, end: b.end, value: b })),
        );
        const varIdx = buildIntervalIndex(
          blocks
            .filter((b) => fnScopeAt(b.start) || isStaticBlock(code, b.start))
            .map((b) => ({ start: b.start, end: b.end, value: b })),
        );
        const arrowIdx = buildIntervalIndex(arrowScopes.map((b) => ({ start: b.start, end: b.end, value: b })));
        const fnIdx = buildIntervalIndex([
          ...blocks.filter((b) => isFunctionScopeBlock(code, b.start)).map((b) => ({ start: b.start, end: b.end, value: b })),
          ...arrowScopes.map((b) => ({ start: b.start, end: b.end, value: b })),
        ]);
        const paramIdx = buildIntervalIndex(params.ranges.map((r) => ({ start: r.open, end: r.close, value: r.scope })));
        const paramBodyIdx = buildIntervalIndex(params.ranges.map((r) => ({ start: r.open, end: r.close, value: r.body })));
        const forHeaders = forHeadersOf(code, blocks);
        const loopIdx = buildIntervalIndex(forHeaders.map((h) => ({ start: h.open, end: h.close, value: h.scope })));

        const scopeAtI = (at: number): Block => blockIdx.at(at) ?? rootBlock;
        const classAt = (at: number): Block | undefined => classIdx.at(at);
        const paramAt = (at: number): Block | undefined => params.ordinary.get(at) ?? paramIdx.at(at);
        // parameter defaults run in the function's context when it is called, not at declaration time
        const paramBodyAt = (at: number): Block | undefined => paramBodyIdx.at(at);
        const functionScopeAt = (at: number): Block | undefined => paramBodyAt(at) ?? fnIdx.at(at, true);
        const fnContains = (fn: Block, at: number): boolean => {
          if (at >= fn.start && at <= fn.end) return true;
          const pb = paramBodyAt(at);
          return pb !== undefined && pb.start === fn.start && pb.end === fn.end;
        };
        const varScopeI = (at: number): Block => varIdx.at(at) ?? rootBlock;
        const loopScopeAt = (at: number): Block | undefined => loopIdx.at(at);
        const inActiveConstructor = (at: number): boolean => {
          const fn = functionScopeAt(at);
          return fn !== undefined && ctorBodyAt(fn.start);
        };
        // Each class member's start offset and whether it is `static`, indexed once so a write does not rescan
        // the class body from its opening brace.
        const classMemberStatic = new Map<Block, { start: number; isStatic: boolean }[]>();
        for (const cls of blocks) {
          if (!isClassBlock(code, cls.start)) continue;
          const bounds: number[] = [cls.start + 1];
          let depth = 0;
          for (let i = cls.start + 1; i < cls.end; i++) {
            const c = code[i];
            if (c === "(" || c === "[" || c === "{") depth++;
            else if (c === ")" || c === "]" || c === "}") {
              depth--;
              if (c === "}" && depth === 0) bounds.push(i + 1);
            } else if (depth === 0 && (c === ";" || (c === "\n" && !expressionContinuesLine(code, i)))) bounds.push(i + 1);
          }
          const segs: { start: number; isStatic: boolean }[] = [];
          for (let i = 0; i < bounds.length; i++) {
            const start = bounds[i] as number;
            const end = i + 1 < bounds.length ? (bounds[i + 1] as number) : cls.end;
            segs.push({
              start,
              isStatic: /^\s*(?:(?:public|private|protected|readonly|declare|override|abstract|accessor)\s+)*static\b/.test(
                code.slice(start, end),
              ),
            });
          }
          classMemberStatic.set(cls, segs);
        }
        const inStaticInit = (at: number): boolean => {
          if (staticIdx.at(at)) return true;
          const cls = classAt(at);
          if (!cls) return false;
          const segs = classMemberStatic.get(cls);
          if (!segs) return false;
          let lo = 0;
          let hi = segs.length - 1;
          let k = -1;
          while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if ((segs[mid] as { start: number }).start <= at) {
              k = mid;
              lo = mid + 1;
            } else hi = mid - 1;
          }
          return k >= 0 && (segs[k] as { isStatic: boolean }).isStatic;
        };
        const thisIsInstanceI = (at: number): boolean => {
          // A parameter default runs inside its own function: a nested ordinary function rebinds `this`
          // before its parameter list, so inspect that function body, not only the enclosing method body.
          const pb = paramBodyAt(at);
          const chain = pb && fnBodyAt(pb.start) ? blockIdx.chain(pb.start, true) : blockIdx.chain(at);
          for (let i = 0; i < chain.length; i++) {
            const b = chain[i] as Block;
            if (!fnBodyAt(b.start)) continue;
            if (staticBodyAt(b.start)) return false;
            if (inStaticInit(at)) return false;
            const parent = chain[i + 1];
            return Boolean(parent && isClassBlock(code, parent.start));
          }
          if (inStaticInit(at)) return false;
          return true;
        };
        const inInstanceInitializerI = (at: number): boolean => {
          const cls = classAt(at);
          if (!cls) return false;
          if (paramBodyAt(at)) return false;
          const arrow = arrowIdx.at(at, true);
          if (arrow && arrow.start > cls.start && arrow.end <= cls.end) return false;
          const inner = scopeAtI(at);
          if (inner.start !== cls.start || inner.end !== cls.end) {
            const fb = funcBlockIdx.at(at);
            if (fb && fb.start > cls.start && fb.end <= cls.end) return false;
          }
          return !inStaticInit(at);
        };
        type Site = { at: number; rhsAt: number; isVar: boolean; hasInit?: boolean };
        type AssignSite = { at: number; rhsAt: number; op: string };
        const paramSites = new Map<string, { at: number; rhsAt: number }[]>();
        for (const at of [...params.ordinary.keys()].sort((a, b) => a - b)) {
          const name = /^[\w$]+/.exec(code.slice(at))?.[0];
          if (!name || !boxNames.has(name)) continue;
          // the parameter index already parsed the name; a rest parameter (`...box`, `{ ...box }`) follows `...`
          if (/[\w$]/.test(code[at + name.length] ?? "")) continue;
          const list = paramSites.get(name) ?? [];
          list.push({ at, rhsAt: params.defaults.get(at) ?? at + name.length });
          paramSites.set(name, list);
        }
        const destructuredByName = new Map<string, typeof destructuredLocals>();
        for (const d of destructuredLocals) {
          const list = destructuredByName.get(d.name) ?? [];
          list.push(d);
          destructuredByName.set(d.name, list);
        }
        const declSites: { name: string; at: number; rhsAt: number; isVar: boolean; hasInit: boolean }[] = initializedDeclarators(code).filter((d) => boxNames.has(d.name));
        for (const m of code.matchAll(/\bfor\s*(?:await\s*)?\(\s*(const|let|var)\s+([A-Za-z_$][\w$]*)\s+(?:of|in)\b/g)) {
          const kind = m[1] as string;
          const name = m[2] as string;
          if (!boxNames.has(name)) continue;
          const at = (m.index ?? 0) + m[0].indexOf(kind);
          const nameAt = (m.index ?? 0) + m[0].indexOf(name);
          declSites.push({ name, at, rhsAt: nameAt + name.length, isVar: kind === "var", hasInit: true });
        }
        declSites.sort((a, b) => a.at - b.at);
        const declsByName = new Map<string, Site[]>();
        for (const d of declSites) {
          const list = declsByName.get(d.name) ?? [];
          list.push({ at: d.at, rhsAt: d.rhsAt, isVar: d.isVar, hasInit: d.hasInit });
          declsByName.set(d.name, list);
        }
        // End of the right-hand expression of an assignment: the replacement binding becomes visible only here,
        // so reads inside `box = box.getSize()` still see the earlier binding.
        const assignmentEndCache = new Int32Array(code.length + 1);
        const assignmentEnd = (from: number): number => {
          const cached = assignmentEndCache[from] as number;
          if (cached !== 0) return cached;
          const visited: number[] = [];
          let i = from;
          let depth = 0;
          while (i < code.length) {
            const c = code[i] as string;
            if (depth === 0) visited.push(i);
            if (c === "'" || c === '"' || c === "`") {
              i++;
              while (i < code.length && code[i] !== c) {
                if (code[i] === "\\") i++;
                i++;
              }
              if (i < code.length) i++;
              continue;
            }
            if (c === "(" || c === "[" || c === "{") depth++;
            else if (c === ")" || c === "]" || c === "}") {
              if (depth === 0) break;
              depth--;
            } else if (depth === 0 && (c === ";" || c === "," || (c === "\n" && !expressionContinuesLine(code, i)))) break;
            i++;
          }
          // every depth-0 position on this expression shares the same terminator
          for (const v of visited) assignmentEndCache[v] = i;
          return i;
        };
        const assignsByName = new Map<string, AssignSite[]>();
        for (const m of code.matchAll(/(?<![#\w$.])([A-Za-z_$][\w$]*)\s*(&&=|\|\|=|\?\?=|=)(?![=>])/g)) {
          const name = m[1] as string;
          if (!boxNames.has(name)) continue;
          const list = assignsByName.get(name) ?? [];
          list.push({ at: m.index ?? 0, rhsAt: (m.index ?? 0) + m[0].length, op: m[2] as string });
          assignsByName.set(name, list);
        }
        for (const m of code.matchAll(/\bfor\s*(?:await\s*)?\(\s*([A-Za-z_$][\w$]*)\s+(?:of|in)\b/g)) {
          const name = m[1] as string;
          if (!boxNames.has(name)) continue;
          const nameAt = (m.index ?? 0) + m[0].lastIndexOf(name);
          const list = assignsByName.get(name) ?? [];
          list.push({ at: nameAt, rhsAt: nameAt + name.length, op: "=" });
          assignsByName.set(name, list);
        }
        const destructuredAssignsByName = new Map<string, { at: number; rhsAt: number }[]>();
        for (const a of destructuredAssigns) {
          if (!boxNames.has(a.name)) continue;
          const list = destructuredAssignsByName.get(a.name) ?? [];
          list.push({ at: a.at, rhsAt: a.rhsAt });
          destructuredAssignsByName.set(a.name, list);
        }
        const catchByName = new Map<string, { at: number; scope: Block }[]>();
        for (const c of catchBindings) {
          if (!boxNames.has(c.name)) continue;
          const list = catchByName.get(c.name) ?? [];
          list.push({ at: c.at, scope: c.scope });
          catchByName.set(c.name, list);
        }
        // sorted by start offset: blocks come inner-first, and firstBlockAfter needs ascending order
        const fnBodyBlocks = blocks.filter((b) => fnScopeAt(b.start)).sort((a, b) => a.start - b.start);
        const classBodyBlocks = blocks.filter((b) => isClassBlock(code, b.start)).sort((a, b) => a.start - b.start);
        const firstBlockAfter = (list: Block[], pos: number): Block | undefined => {
          let lo = 0;
          let hi = list.length - 1;
          let ans: Block | undefined;
          while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if ((list[mid] as Block).start > pos) {
              ans = list[mid];
              hi = mid - 1;
            } else lo = mid + 1;
          }
          return ans;
        };
        const shadowSitesByName = new Map<string, { at: number; hoisted: boolean; scope: Block }[]>();
        const addShadowSite = (name: string, at: number, hoisted: boolean, scope: Block = scopeAtI(at)): void => {
          if (!boxNames.has(name)) return;
          const list = shadowSitesByName.get(name) ?? [];
          list.push({ at, hoisted, scope });
          shadowSitesByName.set(name, list);
        };
        for (const m of code.matchAll(/\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/g)) {
          const idx = m.index ?? 0;
          const name = m[1] as string;
          const declaration = /(?:^|[;{}\n])\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?$/.test(code.slice(Math.max(0, idx - 80), idx));
          if (declaration) {
            addShadowSite(name, idx, true);
            continue;
          }
          // a named function expression binds its name over its parameter list and body only
          const open = idx + m[0].length - 1;
          const close = closeOf(code, open);
          if (close < 0 || !boxNames.has(name)) continue;
          const body = firstBlockAfter(fnBodyBlocks, close);
          if (body) addShadowSite(name, idx, true, { start: open, end: body.end });
        }
        for (const m of code.matchAll(/\bclass\s+([A-Za-z_$][\w$]*)(?=\s*(?:\{|extends\b))/g)) {
          const idx = m.index ?? 0;
          const name = m[1] as string;
          const declaration = /(?:^|[;{}\n])\s*(?:export\s+(?:default\s+)?)?(?:abstract\s+)?$/.test(code.slice(Math.max(0, idx - 80), idx));
          if (declaration) {
            addShadowSite(name, idx, false);
            continue;
          }
          // a named class expression binds its name inside its own class body only
          if (!boxNames.has(name)) continue;
          const scope = firstBlockAfter(classBodyBlocks, idx);
          if (scope) addShadowSite(name, idx, false, scope);
        }
        const thisAssignsByName = new Map<string, AssignSite[]>();
        for (const m of code.matchAll(/\bthis\.([A-Za-z_$][\w$]*)\s*(&&=|\|\|=|\?\?=|=)(?![=>])/g)) {
          const name = m[1] as string;
          if (!boxNames.has(name)) continue;
          const list = thisAssignsByName.get(name) ?? [];
          list.push({ at: m.index ?? 0, rhsAt: (m.index ?? 0) + m[0].length, op: m[2] as string });
          thisAssignsByName.set(name, list);
        }
        for (const a of destructuredMemberAssigns) {
          if (!boxNames.has(a.name)) continue;
          const list = thisAssignsByName.get(a.name) ?? [];
          list.push({ at: a.at, rhsAt: a.at + a.name.length, op: "destructuring" });
          thisAssignsByName.set(a.name, list);
        }
        // Bracket depth before each position, so direct class-member checks are constant time instead of
        // rescanning the class prefix for every field.
        const depthBefore = new Int32Array(code.length + 1);
        for (let i = 0; i < code.length; i++) {
          const c = code[i];
          depthBefore[i + 1] =
            (depthBefore[i] as number) + (c === "(" || c === "[" || c === "{" ? 1 : c === ")" || c === "]" || c === "}" ? -1 : 0);
        }
        // A type-annotated class field (`box: THREE.Box3 = new THREE.Box3()`) is an instance field too:
        // only accept members directly in a class body, not typed parameters or typed local variables.
        const directClassPrefix = (at: number, cls: Block, allowStatic: boolean): boolean => {
          const base = depthBefore[cls.start + 1] as number;
          if (depthBefore[at] !== base) return false;
          let j = at - 1;
          while (j > cls.start) {
            const c = code[j];
            if ((c === ";" || c === "\n" || c === "{") && depthBefore[j] === base) break;
            if (c === "}" && depthBefore[j] === base + 1) break;
            j--;
          }
          const since = code.slice(j + 1, at);
          return allowStatic
            ? /^\s*(?:(?:public|private|protected|static|readonly|declare|override|abstract|accessor)\s+)*$/.test(since)
            : /^\s*(?:(?:public|private|protected|readonly|declare|override|abstract|accessor)\s+)*$/.test(since);
        };
        const isDirectClassMember = (at: number, cls: Block): boolean => directClassPrefix(at, cls, false);
        const isDirectClassFieldDeclaration = (at: number, cls: Block): boolean => directClassPrefix(at, cls, true);
        for (const m of code.matchAll(/(?<![#\w$.])([A-Za-z_$][\w$]*)\s*\??:\s*[\w$.<>\[\]|&,\s]+?(&&=|\|\|=|\?\?=|=)(?![=>])/g)) {
          const name = m[1] as string;
          if (!boxNames.has(name)) continue;
          const at = m.index ?? 0;
          const cls = classAt(at);
          if (!cls || !isDirectClassMember(at, cls)) continue;
          const list = thisAssignsByName.get(name) ?? [];
          list.push({ at, rhsAt: at + m[0].length, op: m[2] as string });
          thisAssignsByName.set(name, list);
        }
        for (const p of params.ctorProps) {
          if (!boxNames.has(p.name)) continue;
          const list = thisAssignsByName.get(p.name) ?? [];
          list.push({ at: p.at, rhsAt: p.rhsAt, op: "=" });
          thisAssignsByName.set(p.name, list);
        }
        const callsByName = new Map<string, { index: number; self: boolean; method: string; at: number }[]>();
        for (const m of code.matchAll(/(?<![\w$.#])(this\.)?([A-Za-z_$][\w$]*)\s*(?:\?\.|\.)\s*(getSize|getCenter)\s*(?:\?\.)?\s*\(\s*\)/g)) {
          const name = m[2] as string;
          if (!boxNames.has(name)) continue;
          const method = m[3] as string;
          const list = callsByName.get(name) ?? [];
          list.push({ index: m.index ?? 0, self: Boolean(m[1]), method, at: (m.index ?? 0) + m[0].lastIndexOf(method) });
          callsByName.set(name, list);
        }
        const bindingsByName = new Map<string, BoxBinding[]>();
        // prior writes indexed by scope and function for `??=`/`||=`, so a long history is not rescanned
        type LogicalGroup = { end: number; fn?: Block; entries: BoxBinding[] };
        const logicalIndexByKey = new Map<string, { active: LogicalGroup[]; byKey: Map<string, LogicalGroup> }>();
        const logicalWhen = (b: BoxBinding): number => b.applyAt ?? b.at;
        const indexLogicalBinding = (key: string, b: BoxBinding): void => {
          if (b.field) return;
          let idx = logicalIndexByKey.get(key);
          if (!idx) {
            idx = { active: [], byKey: new Map() };
            logicalIndexByKey.set(key, idx);
          }
          const fn = b.fn;
          const gk = `${b.start}|${b.end}|${fn ? fn.start : -1}|${fn ? fn.end : -1}`;
          let g = idx.byKey.get(gk);
          if (!g) {
            g = { end: fn ? Math.min(b.end, fn.end) : b.end, entries: [] };
            if (fn) g.fn = fn;
            idx.byKey.set(gk, g);
            idx.active.push(g);
          }
          const arr = g.entries;
          const w = logicalWhen(b);
          if (arr.length === 0 || w >= logicalWhen(arr[arr.length - 1] as BoxBinding)) arr.push(b);
          else {
            let lo = 0;
            let hi = arr.length;
            while (lo < hi) {
              const mid = (lo + hi) >> 1;
              if (logicalWhen(arr[mid] as BoxBinding) <= w) lo = mid + 1;
              else hi = mid;
            }
            arr.splice(lo, 0, b);
          }
        };
        const priorLogicalBox = (key: string, at: number, callFn: Block | undefined): boolean => {
          const idx = logicalIndexByKey.get(key);
          if (!idx) return false;
          if (idx.active.some((g) => g.end < at)) idx.active = idx.active.filter((g) => g.end >= at);
          let best: BoxBinding | undefined;
          for (const g of idx.active) {
            const sameContext =
              g.fn === undefined
                ? callFn === undefined
                : callFn !== undefined && g.fn.start === callFn.start && g.fn.end === callFn.end;
            const arr = g.entries;
            let cand: BoxBinding | undefined;
            if (sameContext) {
              let lo = 0;
              let hi = arr.length - 1;
              let k = -1;
              while (lo <= hi) {
                const mid = (lo + hi) >> 1;
                if (logicalWhen(arr[mid] as BoxBinding) <= at) {
                  k = mid;
                  lo = mid + 1;
                } else hi = mid - 1;
              }
              if (k >= 0) cand = arr[k] as BoxBinding;
            } else cand = arr[arr.length - 1] as BoxBinding;
            if (!cand) continue;
            if (!best) {
              best = cand;
              continue;
            }
            const spanCand = cand.end - cand.start;
            const spanBest = best.end - best.start;
            if (spanCand < spanBest) best = cand;
            else if (spanCand === spanBest && logicalWhen(cand) > logicalWhen(best)) best = cand;
          }
          return best?.box === true;
        };
        const bindingOffsets = new Map<string, Set<number>>();
        // scope keys (start|end) already seen for a name, so a same-scope redeclaration is found in O(1)
        const bindingScopes = new Map<string, Set<string>>();
        const markScope = (name: string, start: number, end: number): void => {
          let scopes = bindingScopes.get(name);
          if (!scopes) {
            scopes = new Set();
            bindingScopes.set(name, scopes);
          }
          scopes.add(`${start}|${end}`);
        };
        const activeByName = new Map<string, BoxBinding[]>();
        const seenBinding = (key: string, at: number): boolean => {
          let seen = bindingOffsets.get(key);
          if (!seen) {
            seen = new Set();
            bindingOffsets.set(key, seen);
          }
          if (seen.has(at)) return true;
          seen.add(at);
          return false;
        };
        // the innermost earlier lexical binding whose scope contains `at`, from a stack kept in source order
        const activeBinding = (name: string, at: number): BoxBinding | undefined => {
          const stack = activeByName.get(name);
          if (!stack) return undefined;
          while (stack.length && (stack[stack.length - 1] as BoxBinding).end <= at) stack.pop();
          const top = stack[stack.length - 1];
          if (!top || top.field || at <= top.start || at >= top.end) return undefined;
          return top;
        };
        const addBinding = (
          name: string,
          at: number,
          self: boolean,
          rhsAt: number,
          declaration = false,
          isVar = false,
          fixedScope?: Block,
          op = "=",
          hasInit = true,
          applyAt?: number,
        ): void => {
          const key = (self ? "this." : "") + name;
          if (seenBinding(key, at)) return;
          const list = bindingsByName.get(key) ?? [];
          // only the assignment's own value decides: in semicolon-free source a later `new Box3()` in the next
          // statement must not turn this binding into one. `??=` and `||=` on a known Box3 never run: a Box3
          // is non-null and truthy, so they keep the earlier Box3 provenance. A known Box3 is truthy too, so a
          // `&&=` runs its right-hand side and keeps Box3 provenance only when that right-hand side is a Box3.
          let keepsBox = false;
          if (op === "??=" || op === "||=" || op === "&&=") {
            let priorBox = false;
            if (self) {
              const own = bindingsByName.get(key) ?? [];
              for (let i = own.length - 1; i >= 0; i--) {
                const b = own[i] as BoxBinding;
                if (
                  b.at < at &&
                  b.start <= at &&
                  at <= b.end &&
                  !(b.fn && !fnContains(b.fn, at))
                ) {
                  priorBox = b.box;
                  break;
                }
              }
            } else {
              // same execution-context filter as the read resolver, answered from the scope index
              priorBox = priorLogicalBox(key, at, functionScopeAt(at));
            }
            keepsBox = op === "&&=" ? priorBox && isBox3Initializer(code, rhsAt) : priorBox;
          }
          const isBox = (op === "=" && hasInit && isBox3Initializer(code, rhsAt)) || keepsBox;
          // a `box = null` default belongs to its function: it shadows an outer Box3 there, but must not
          // overwrite the outer binding
          const paramScope = self ? undefined : paramAt(at);
          const cls = classAt(at);
          const inner = scopeAtI(at);
          const loopScope = declaration && !isVar ? loopScopeAt(at) : undefined;
          const fnScope = functionScopeAt(at);
          // an expression-bodied arrow class field has the class block as its innermost brace:
          // writes inside it run only when the arrow is called, not during field initialization
          const deferredInClassBody =
            cls !== undefined &&
            fnScope !== undefined &&
            fnScope.start > cls.start &&
            fnScope.end <= cls.end;
          const inClassBody =
            cls !== undefined && inner.start === cls.start && inner.end === cls.end && !deferredInClassBody;
          let scope: { start: number; end: number };
          let field = false;
          let init: "field" | "constructor" | undefined;
          if (paramScope) {
            scope = paramScope;
          } else if (self) {
            // a nested object's own method rebinds `this`; its write does not update the enclosing class field
            if (!thisIsInstanceI(at)) return;
            scope = cls ?? { start: 0, end: code.length };
            // only a field initializer or constructor write outlives source order; a method write is deferred
            const ctor = inActiveConstructor(at);
            field = inClassBody || ctor;
            init = ctor ? "constructor" : inClassBody ? "field" : undefined;
          } else if (inClassBody && cls !== undefined && isDirectClassFieldDeclaration(at, cls)) {
            // a class-body field is reached as `this.box`, never as a lexical name
            const isStatic = /\bstatic\s+(?:[\w$]+\s+)*$/.test(code.slice(Math.max(0, at - 60), at));
            if (!isStatic) {
              const fieldKey = `this.${name}`;
              if (!seenBinding(fieldKey, at)) {
                const own = bindingsByName.get(fieldKey) ?? [];
                own.push({ name, at, start: cls.start, end: cls.end, box: isBox, self: true, field: true, init: "field" });
                bindingsByName.set(fieldKey, own);
              }
            }
            return;
          } else if (declaration) {
            scope = isVar ? varScopeI(at) : (loopScope ?? inner);
          } else {
            // an assignment updates the declaration it targets, even from a nested block; otherwise a
            // write inside `if (true) { box = ... }` would leave the outer binding in force afterwards
            const target = activeBinding(name, at);
            scope = target ?? inner;
          }
          if (fixedScope) scope = fixedScope;
          const fn = field ? undefined : functionScopeAt(at);
          const binding: BoxBinding = {
            name,
            at,
            ...(applyAt !== undefined && applyAt > at ? { applyAt } : {}),
            start: scope.start,
            end: scope.end,
            box: isBox,
            self,
            field,
            ...(init ? { init } : {}),
            ...(fn ? { fn } : {}),
          };
          if (!self) {
            const stack = activeByName.get(name) ?? [];
            while (stack.length && (stack[stack.length - 1] as BoxBinding).end <= at) stack.pop();
            stack.push(binding);
            activeByName.set(name, stack);
          }
          list.push(binding);
          bindingsByName.set(key, list);
          markScope(key, binding.start, binding.end);
          if (!self) indexLogicalBinding(key, binding);
        };
        const addShadow = (name: string, at: number, hoisted: boolean, scope: Block): void => {
          if (seenBinding(name, at)) return;
          const fn = functionScopeAt(at);
          const binding: BoxBinding = {
            name,
            at: hoisted ? scope.start : at,
            start: scope.start,
            end: scope.end,
            box: false,
            self: false,
            field: false,
            ...(fn ? { fn } : {}),
          };
          const stack = activeByName.get(name) ?? [];
          while (stack.length && (stack[stack.length - 1] as BoxBinding).end <= at) stack.pop();
          stack.push(binding);
          activeByName.set(name, stack);
          const list = bindingsByName.get(name) ?? [];
          list.push(binding);
          bindingsByName.set(name, list);
          markScope(name, binding.start, binding.end);
          indexLogicalBinding(name, binding);
        };
        // which function bodies own a parameter of each name, indexed once so a `var` redeclaration
        // does not scan every same-named parameter in the file
        // innermost catch binding of this name whose body contains `at`, so a `var` initializer inside the
        // catch assigns the catch parameter instead of overwriting the function-scoped variable
        const catchScopeAt = (name: string, at: number): Block | undefined => {
          let best: Block | undefined;
          for (const c of catchByName.get(name) ?? []) {
            if (at > c.scope.start && at < c.scope.end && (!best || c.scope.end - c.scope.start < best.end - best.start)) {
              best = c.scope;
            }
          }
          return best;
        };
        const paramOwnerKeys = new Map<string, Set<string>>();
        for (const [name, sites] of paramSites) {
          const keys = new Set<string>();
          for (const site of sites) {
            const pb = paramBodyAt(site.at);
            if (pb) keys.add(`${pb.start}|${pb.end}`);
          }
          paramOwnerKeys.set(name, keys);
        }
        for (const n of boxNames) {
          const ops: { at: number; run: () => void }[] = [];
          for (const site of paramSites.get(n) ?? []) ops.push({ at: site.at, run: () => addBinding(n, site.at, false, site.rhsAt, true) });
          for (const d of destructuredByName.get(n) ?? [])
            ops.push({
              at: d.declAt,
              run: () => addBinding(n, d.declAt, false, d.at + n.length, true, d.isVar, d.isVar ? catchScopeAt(n, d.declAt) : undefined),
            });
          for (const d of declsByName.get(n) ?? []) {
            let catchScope: Block | undefined;
            if (d.isVar) {
              // a `var` binding is hoisted to the start of its owning function or script scope: it shadows an
              // outer binding of the same name from there on, separately from any initializer at the declaration.
              // A `var` that redeclares a parameter does not reset the parameter value, so keep that binding.
              const vs = varScopeI(d.at);
              const hasParam = paramOwnerKeys.get(n)?.has(`${vs.start}|${vs.end}`) ?? false;
              if (!hasParam) ops.push({ at: d.at, run: () => addShadow(n, vs.start, true, vs) });
              if (d.hasInit === false) continue;
              // `catch (box) { var box = ... }`: the var binding hoists, but the initializer assigns the catch parameter
              catchScope = catchScopeAt(n, d.at);
            }
            ops.push({
              at: d.at,
              run: () => addBinding(n, d.at, false, d.rhsAt, true, d.isVar, catchScope, "=", d.hasInit ?? true),
            });
          }
          for (const c of catchByName.get(n) ?? []) ops.push({ at: c.at, run: () => addBinding(n, c.at, false, c.at + n.length, true, false, c.scope) });
          for (const a of assignsByName.get(n) ?? [])
            ops.push({
              at: a.at,
              run: () => addBinding(n, a.at, false, a.rhsAt, false, false, undefined, a.op, true, assignmentEnd(a.rhsAt)),
            });
          for (const a of destructuredAssignsByName.get(n) ?? [])
            ops.push({
              at: a.at,
              run: () => addBinding(n, a.at, false, a.at + n.length, false, false, undefined, "=", true, assignmentEnd(a.rhsAt)),
            });
          for (const a of thisAssignsByName.get(n) ?? [])
            ops.push({
              at: a.at,
              run: () => addBinding(n, a.at, true, a.rhsAt, false, false, undefined, a.op, true, assignmentEnd(a.rhsAt)),
            });
          for (const d of shadowSitesByName.get(n) ?? []) ops.push({ at: d.at, run: () => addShadow(n, d.at, d.hoisted, d.scope) });
          ops.sort((x, y) => x.at - y.at);
          for (const op of ops) op.run();
        }
        // Vue v-for and Svelte {#each} aliases shadow a same-named binding from the component script,
        // but only inside the element or each block they belong to
        const templateAliases: { name: string; at: number; start: number; end: number }[] = [];
        const addAliasNames = (pattern: string, base: number, start: number, end: number): void => {
          for (const id of bindingIdentifiers(pattern)) {
            if (boxNames.has(id.name)) templateAliases.push({ name: id.name, at: base + id.at, start, end });
          }
        };
        let vueElementEnds: Map<number, number> | undefined;
        let vueElementContentEnds: Map<number, number> | undefined;
        const vueElementRange = (at: number): { start: number; end: number } => {
          const tag = tagContaining(f.text, at);
          if (!tag) return { start: 0, end: code.length };
          if (tag.kind !== "open" || tag.name === "") return { start: tag.start, end: tag.end };
          if (!vueElementEnds) {
            // Pair every opening tag with its matching closing tag in one pass, so nested component slots
            // do not each rescan their descendants.
            vueElementEnds = new Map();
            vueElementContentEnds = new Map();
            const stacks = new Map<string, number[]>();
            const tags = tagRangesOf(f.text);
            for (const t of tags) {
              if (t.name === "") continue;
              if (t.kind === "open") {
                const stack = stacks.get(t.name) ?? [];
                stack.push(t.start);
                stacks.set(t.name, stack);
              } else if (t.kind === "close") {
                const start = stacks.get(t.name)?.pop();
                if (start !== undefined) {
                  vueElementEnds.set(start, t.end);
                  vueElementContentEnds.set(start, t.start);
                }
              }
            }
          }
          return { start: tag.start, end: vueElementEnds.get(tag.start) ?? code.length };
        };
        // matching Svelte block and branch endpoints, indexed once per file so every alias lookup is O(1)
        let svelteBlockEnds: Map<number, number> | undefined;
        const svelteEachEnd = (markerStart: number): number => {
          // the each-item alias is in scope only in the repeated branch, so the scope ends at a top-level
          // `{:else}` (and before the closing `{/each}`)
          if (!svelteBlockEnds) {
            svelteBlockEnds = new Map();
            const open: number[] = [];
            const marker = /\{[#/:][^}]*\}/g;
            let m: RegExpExecArray | null;
            while ((m = marker.exec(f.text))) {
              const tag = m[0];
              if (tag.startsWith("{#")) open.push(m.index);
              else if (tag.startsWith("{/")) {
                const start = open.pop();
                if (start !== undefined && !svelteBlockEnds.has(start)) svelteBlockEnds.set(start, m.index + tag.length);
              } else if (tag.startsWith("{:") && open.length) {
                const start = open[open.length - 1] as number;
                if (!svelteBlockEnds.has(start)) svelteBlockEnds.set(start, m.index);
              }
            }
          }
          return svelteBlockEnds.get(markerStart) ?? code.length;
        };
        if (/\.vue$/i.test(f.path)) {
          for (const m of f.text.matchAll(/\bv-for\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
            const val = m[1] ?? m[2] ?? "";
            if (!val) continue;
            const matchStart = m.index ?? 0;
            // only a real opening-tag attribute: skip template comments and text that spell `v-for=`
            const host = tagContaining(f.text, matchStart);
            if (
              !host ||
              host.name === "" ||
              (host.kind !== "open" && host.kind !== "self") ||
              matchStart < host.start ||
              matchStart + m[0].length > host.end
            )
              continue;
            const valStart = matchStart + m[0].length - val.length - 1;
            const alias = val.split(/\s+(?:in|of)\s+/)[0] ?? val;
            const range = vueElementRange(valStart);
            // the `in` source expression is evaluated before the alias exists; every other part of the
            // element, including attributes written before `v-for`, is in the alias scope
            const sep = /\s+(?:in|of)\s+/.exec(val);
            if (sep) {
              const srcStart = Math.min(range.end, valStart + (sep.index ?? 0) + sep[0].length);
              const srcEnd = Math.min(range.end, valStart + val.length);
              if (srcStart > range.start) addAliasNames(alias, valStart, range.start, srcStart);
              if (srcEnd < range.end) addAliasNames(alias, valStart, srcEnd, range.end);
            } else addAliasNames(alias, valStart, range.start, range.end);
          }
          for (const m of f.text.matchAll(/(?:\bv-slot(?::[\w.-]+)?|(?<![\w-])#[\w.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
            const val = m[1] ?? m[2] ?? "";
            if (!val) continue;
            const matchStart = m.index ?? 0;
            const host = tagContaining(f.text, matchStart);
            if (
              !host ||
              host.name === "" ||
              (host.kind !== "open" && host.kind !== "self") ||
              matchStart < host.start ||
              matchStart + m[0].length > host.end
            )
              continue;
            const valStart = matchStart + m[0].length - val.length - 1;
            const range = vueElementRange(valStart);
            // slot props exist only inside the slot function, not while evaluating the component's own
            // attributes, so the alias scope is the element content between its opening and closing tags
            const contentEnd = vueElementContentEnds?.get(host.start) ?? range.end;
            const contentStart = host.end;
            if (contentStart < contentEnd) addAliasNames(val, valStart, contentStart, contentEnd);
          }
        } else if (/\.svelte$/i.test(f.path)) {
          for (const m of f.text.matchAll(/\{#each\b[\s\S]*?\bas\s+([^}]*)\}/g)) {
            const alias = m[1] ?? "";
            if (!alias) continue;
            const base = (m.index ?? 0) + m[0].length - alias.length - 1;
            // the collection expression before `as` runs before the alias exists; the alias covers
            // the key expression and the repeated block that follow it
            addAliasNames(alias, base, base, svelteEachEnd(m.index ?? 0));
          }
        }
        const seenAliases = new Set<string>();
        for (const alias of templateAliases) {
          const aliasKey = `${alias.name}|${alias.at}|${alias.start}|${alias.end}`;
          if (seenAliases.has(aliasKey)) continue;
          seenAliases.add(aliasKey);
          const list = bindingsByName.get(alias.name) ?? [];
          list.push({
            name: alias.name,
            at: alias.at,
            start: alias.start,
            end: alias.end,
            box: false,
            self: false,
            field: false,
            template: true,
          });
          bindingsByName.set(alias.name, list);
          markScope(alias.name, alias.start, alias.end);
        }
        type BoxGroup = {
          start: number;
          end: number;
          field: boolean;
          init?: "field" | "constructor";
          fn?: Block;
          template?: boolean;
          entries: BoxBinding[];
        };
        const classRangeKeys = new Set(
          blocks.filter((b) => isClassBlock(code, b.start)).map((b) => `${b.start}|${b.end}`),
        );
        const boxResolvers = new Map<
          string,
          (
            at: number,
            initializerRead: boolean,
            constructorRead: boolean,
            callFn: Block | undefined,
            self: boolean,
            ownerClass: Block | undefined,
          ) => BoxBinding | undefined
        >();
        // Group writes by scope, function and phase once, with their offsets sorted, so a read finds its binding
        // with a binary search inside each containing group instead of scanning the whole write history.
        const resolverFor = (list: BoxBinding[]) => {
          const groupMap = new Map<string, BoxGroup>();
          for (const b of list) {
            const gk = `${b.start}|${b.end}|${b.fn ? b.fn.start : -1}|${b.fn ? b.fn.end : -1}|${b.field ? 1 : 0}|${b.init ?? "-"}|${b.template ? 1 : 0}`;
            let g = groupMap.get(gk);
            if (!g) {
              g = { start: b.start, end: b.end, field: b.field, entries: [] };
              if (b.init) g.init = b.init;
              if (b.fn) g.fn = b.fn;
              if (b.template) g.template = true;
              groupMap.set(gk, g);
            }
            g.entries.push(b);
          }
          const groups = [...groupMap.values()];
          const when = (b: BoxBinding): number => b.applyAt ?? b.at;
          for (const g of groups) g.entries.sort((x, y) => when(x) - when(y));
          const index =
            groups.length > 1
              ? buildIntervalIndex(groups.map((g) => ({ start: g.start, end: g.end, value: g })))
              : undefined;
          const rank = (x: BoxBinding): number => (x.init === "constructor" ? 2 : x.init === "field" ? 1 : 3);
          return (
            at: number,
            initializerRead: boolean,
            constructorRead: boolean,
            callFn: Block | undefined,
            self: boolean,
            ownerClass: Block | undefined,
          ): BoxBinding | undefined => {
            const containing = index ? index.chain(at, true) : groups.filter((g) => g.start <= at && at <= g.end);
            let best: BoxBinding | undefined;
            for (const g of containing) {
              // `this.` belongs to one class instance only: a nested class must not borrow the enclosing class's fields
              if (self) {
                if (ownerClass) {
                  if (g.start !== ownerClass.start || g.end !== ownerClass.end) continue;
                } else if (classRangeKeys.has(`${g.start}|${g.end}`)) continue;
              }
              // a write inside a function or method body only applies where that function runs; it must not
              // override an enclosing-scope call merely because its source offset is earlier
              if (!g.field && g.fn && !fnContains(g.fn, at)) continue;
              // a field initializer read runs before the constructor body, so a later constructor write does not apply
              if (initializerRead && g.init === "constructor") continue;
              // source order only decides when the write and read run in the same execution context; a captured
              // variable can be reassigned after a function is declared but before the function runs
              const sameContext =
                g.fn === undefined
                  ? callFn === undefined
                  : callFn !== undefined && g.fn.start === callFn.start && g.fn.end === callFn.end;
              // phase and source-order limits only keep writes at or before the read
              let limitAt = Infinity;
              if (!g.field && sameContext && !g.template) limitAt = at;
              if (initializerRead && g.init === "field") limitAt = Math.min(limitAt, at);
              if (constructorRead && g.init === "constructor") limitAt = Math.min(limitAt, at);
              let lo = 0;
              let hi = g.entries.length - 1;
              let k = -1;
              while (lo <= hi) {
                const mid = (lo + hi) >> 1;
                if (when(g.entries[mid] as BoxBinding) <= limitAt) {
                  k = mid;
                  lo = mid + 1;
                } else hi = mid - 1;
              }
              if (k < 0) continue;
              const cand = g.entries[k] as BoxBinding;
              if (best === undefined) {
                best = cand;
                continue;
              }
              const spanCand = cand.end - cand.start;
              const spanBest = best.end - best.start;
              if (spanCand < spanBest) best = cand;
              else if (spanCand === spanBest) {
                // fields initialize before the constructor body, and a method-local write runs after both regardless of textual order
                const candRank = rank(cand);
                const bestRank = rank(best);
                if (candRank !== bestRank ? candRank > bestRank : when(cand) > when(best)) best = cand;
              }
            }
            return best;
          };
        };
        const resolveBox = (name: string, at: number, self: boolean): BoxBinding | undefined => {
          const key = (self ? "this." : "") + name;
          const list = bindingsByName.get(key);
          if (!list) return undefined;
          let resolve = boxResolvers.get(key);
          if (!resolve) {
            resolve = resolverFor(list);
            boxResolvers.set(key, resolve);
          }
          return resolve(
            at,
            inInstanceInitializerI(at),
            inActiveConstructor(at),
            functionScopeAt(at),
            self,
            self ? classAt(at) : undefined,
          );
        };
        // Object3D methods: these names are specific to three
        for (const m of code.matchAll(new RegExp(String.raw`\.\s*(getWorldPosition|getWorldQuaternion|getWorldScale|getWorldDirection)${noArgs}`, "g"))) {
          const method = m[1] as string;
          const recv = /([\w$]+)\s*\??\s*$/.exec(code.slice(Math.max(0, (m.index ?? 0) - 60), m.index ?? 0))?.[1] ?? "mesh";
          const quat = method === "getWorldQuaternion";
          report(f, m.index ?? 0, { fix: fixFor(method, recv, quat ? "Quaternion" : "Vector3", quat ? "_q" : "_v") });
        }
        // Box3 getSize / getCenter are common names, so only on a receiver known to be a Box3
        const box = (method: string, recv: string, at: number): void => report(f, at, { fix: fixFor(method, recv, "Vector3", method === "getSize" ? "_size" : "_center") });
        for (const n of boxNames) {
          for (const c of callsByName.get(n) ?? []) {
            // a nested object's own method rebinds `this`, so a class field only applies where `this` is the instance
            if (c.self && !thisIsInstanceI(c.index)) continue;
            if (resolveBox(n, c.index, c.self)?.box) box(c.method, n, c.at);
          }
        }
        // Box3 methods that return the same (or a new) Box3, so a fluent chain keeps a Box3 receiver.
        const chainNext = /\s*(?:\?\.|\.)\s*([\w$]+)\s*(?:\?\.)?\s*\(/y;
        const followBoxChain = (from: number, recv: string, isBox: () => boolean): void => {
          let at = from;
          while (at >= 0) {
            chainNext.lastIndex = at + 1;
            const next = chainNext.exec(code);
            if (!next) break;
            const open = at + 1 + next[0].length - 1;
            const close = closeOf(code, open);
            if (close < 0) break;
            const method = next[1] as string;
            if ((method === "getSize" || method === "getCenter") && !code.slice(open + 1, close).trim()) {
              // resolve the receiver only when the chain ends in a targetless call, so unrelated method calls
              // do not rescan a long write history; report at the method name, not the `)` of the call before it
              if (isBox()) box(method, recv, at + 1 + next[0].indexOf(method));
              break;
            }
            if (!BOX_RETURNING.has(method)) break;
            at = close;
          }
        };
        // new Box3( ... ).setFromObject( x ).getSize()
        for (const m of code.matchAll(newRe("Box3"))) {
          const close = closeOf(code, (m.index ?? 0) + m[0].length - 1);
          if (close >= 0) followBoxChain(close, "box", () => true);
        }
        // box.setFromObject( x ).getSize() on a tracked Box3 variable
        for (const m of code.matchAll(/(?<![\w$.#])(this\.)?([A-Za-z_$][\w$]*)\s*(?:\?\.|\.)\s*([A-Za-z_$][\w$]*)\s*(?:\?\.)?\s*\(/g)) {
          const name = m[2] as string;
          if (!boxNames.has(name)) continue;
          const method = m[3] as string;
          if (method === "getSize" || method === "getCenter") continue;
          const self = Boolean(m[1]);
          const at = m.index ?? 0;
          if (self && !thisIsInstanceI(at)) continue;
          const close = closeOf(code, at + m[0].length - 1);
          if (close >= 0) followBoxChain(close, name, () => resolveBox(name, at, self)?.box === true);
        }
      }
    },
  },
  {
    id: "color-assign-number",
    category: "correctness",
    severity: "error",
    title: "Color property replaced by a number or string",
    message: "`material.color` is a THREE.Color; assigning a number or string replaces it, so the shader gets no valid color.",
    fix: "material.color.set( 0xff0000 ); (set() takes hex numbers, CSS strings and other Colors).",
    check(ctx, report) {
      const re = /\b(?:[\w$]*[mM]aterial[\w$]*|mat|[\w$]*[lL]ight[\w$]*)(?:\s*\[[^\]]+\])?\s*\.\s*(color|emissive|specular|sheenColor|specularColor|attenuationColor|groundColor)\s*=(?!=)\s*(0x[\da-fA-F]+\b|'[^'\n]*'|"[^"\n]*")/g;
      for (const f of ctx.three) for (const m of f.text.matchAll(re)) report(f, m.index ?? 0, { fix: `.${m[1]}.set( ${m[2]} );` });
    },
  },
  {
    id: "readonly-transform-assign",
    category: "correctness",
    severity: "error",
    title: "Read-only transform property replaced",
    message: "`position`, `rotation`, `quaternion` and `scale` are read-only properties on every THREE.Object3D; assigning a new object throws in a module and is ignored in a classic script, so the transform stays at its default.",
    fix: "Write into the existing object: mesh.position.set( x, y, z ) or .copy( v ); mesh.rotation.set( x, y, z ); mesh.scale.setScalar( 2 ) or .set( x, y, z ); mesh.quaternion.copy( q ).",
    check(ctx, report) {
      const OBJECT3D = "Object3D|Mesh|Group|Scene|Points|Line|LineSegments|LineLoop|Sprite|InstancedMesh|SkinnedMesh|Bone|LOD|PerspectiveCamera|OrthographicCamera|ArrayCamera|CubeCamera|DirectionalLight|SpotLight|PointLight|AmbientLight|HemisphereLight|RectAreaLight|LightProbe";
      const made = created(ctx, OBJECT3D);
      const fixes: Record<string, string> = {
        position: "position.set( x, y, z ); or .position.copy( v );",
        rotation: "rotation.set( x, y, z );",
        quaternion: "quaternion.copy( q );",
        scale: "scale.setScalar( 2 ); or .scale.set( x, y, z );",
      };
      for (const f of ctx.three) {
        const names = new Set<string>();
        for (const c of made) if (c.f === f && c.name) names.add(c.name);
        for (const name of names) {
          const re = new RegExp(String.raw`(?<![\w$.])${esc(name)}\s*\.\s*(position|rotation|quaternion|scale)\s*=(?!=)`, "g");
          for (const m of f.text.matchAll(re)) report(f, m.index ?? 0, { fix: `${name}.${fixes[m[1] ?? "position"]}` });
        }
      }
    },
  },
  {
    id: "rotation-degrees",
    category: "correctness",
    severity: "warn",
    title: "Rotation in degrees",
    message: "Rotations are in radians; 90 here is about 14 turns, not a quarter turn.",
    fix: "Use radians: Math.PI / 2 for 90°, or THREE.MathUtils.degToRad( 90 ).",
    check(ctx, report) {
      const deg = String.raw`-?(?:45|90|180|270|360)(?![\d.])`;
      for (const f of ctx.three) {
        for (const m of f.text.matchAll(new RegExp(String.raw`\.rotation\s*\.\s*[xyz]\s*[-+]?=(?!=)\s*(${deg})|\.rotation\s*\.\s*set\s*\(\s*(?:[^,()]+,\s*){0,2}(${deg})\s*[,)]|\.rotate[XYZ]\s*\(\s*(${deg})\s*\)`, "g"))) {
          // 90 * Math.PI / 180, 180 * (Math.PI / 180), 45 * DEG2RAD: degrees turned into radians right there
          const rest = f.text.slice((m.index ?? 0) + m[0].length - (m[2] !== undefined || m[3] !== undefined ? 1 : 0), (m.index ?? 0) + m[0].length + 4);
          if (/^\s*[*/]/.test(rest)) continue;
          const d = Math.abs(Number(m[1] ?? m[2] ?? m[3]));
          report(f, m.index ?? 0, { message: `Rotations are in radians; ${d} here is about ${(d / (2 * Math.PI)).toFixed(0)} turns, not ${d} degrees.`, fix: `Use radians: THREE.MathUtils.degToRad( ${d} ) (${{ 45: "Math.PI / 4", 90: "Math.PI / 2", 180: "Math.PI", 270: "Math.PI * 1.5", 360: "Math.PI * 2" }[d]}).` });
        }
      }
    },
  },
  {
    id: "clock-elapsed-and-delta",
    category: "correctness",
    severity: "error",
    title: "getElapsedTime() and getDelta() on the same Clock",
    message: "Clock.getElapsedTime() calls getDelta() itself, so a getDelta() after it returns almost 0 and motion driven by it stops.",
    fix: "Call getDelta() once per frame and add it up for the elapsed time, or use THREE.Timer (timer.update(); timer.getDelta(); timer.getElapsed()).",
    check(ctx, report) {
      for (const c of created(ctx, "Clock")) {
        if (!c.name) continue;
        const n = esc(c.name);
        const f = c.f;
        if (!new RegExp(String.raw`(?<![\w$.])(?:this\.)?${n}\s*\.\s*getDelta\s*\(`).test(f.text)) continue;
        for (const m of f.text.matchAll(new RegExp(String.raw`(?<![\w$.])(?:this\.)?${n}\s*\.\s*getElapsedTime\s*\(`, "g"))) report(f, m.index ?? 0);
      }
    },
  },
  {
    id: "linewidth-ignored",
    category: "correctness",
    severity: "warn",
    title: "linewidth above 1 on a basic line material",
    message: "WebGL and WebGPU always draw line primitives one pixel wide, so this linewidth is ignored.",
    fix: "For thick lines use Line2 with LineMaterial ({ linewidth }) from 'three/addons/lines/', or a mesh such as TubeGeometry.",
    check(ctx, report) {
      for (const f of ctx.three) {
        if (/\bSVGRenderer\b/.test(f.text)) continue; // SVGRenderer draws linewidth
        for (const m of f.text.matchAll(/new\s+(?:[\w$]+\.)?(?:LineBasicMaterial|LineDashedMaterial)\s*\(\s*\{/g)) {
          const open = (m.index ?? 0) + m[0].length - 1;
          const close = closeOf(f.text, open);
          const w = close > 0 ? /\blinewidth\s*:\s*(\d*\.?\d+)/.exec(f.text.slice(open, close)) : null;
          if (w && Number(w[1]) > 1) report(f, open + w.index);
        }
      }
    },
  },

  // ---- renamed options and deprecations ----
  {
    id: "text-geometry-height",
    category: "api",
    severity: "warn",
    title: "TextGeometry `height` is now `depth`",
    message: "TextGeometry's `height` was renamed `depth` in r163 and is ignored since r173, so the text gets the default depth of 50.",
    fix: "Rename the option to depth.",
    deprecatedIn: 163,
    removedIn: 173,
    introducedIn: 163,
    check(ctx, report) {
      for (const f of ctx.three) {
        for (const m of f.text.matchAll(newRe("TextGeometry"))) {
          const a = callArgs(f.text, (m.index ?? 0) + m[0].length - 1);
          if (!a) continue;
          const opts = splitTop(f.text.slice(a.start, a.end))[1];
          if (!opts || !/^\s*\{/.test(opts.text) || /\bdepth\s*:/.test(opts.text)) continue;
          const h = /\bheight\s*:/.exec(opts.text);
          if (h) report(f, a.start + opts.at + h.index);
        }
      }
    },
  },
  legacy("reverse-depth-buffer-option", "reverseDepthBuffer was renamed reversedDepthBuffer", /\breverseDepthBuffer\s*:/, "The renderer option `reverseDepthBuffer` was renamed `reversedDepthBuffer` in r179; the old name is ignored.", "new THREE.WebGLRenderer( { reversedDepthBuffer: true } )", { removedIn: 179, introducedIn: 179 }),
  legacy("color-buffer-type-option", "colorBufferType was renamed outputBufferType", /\bcolorBufferType\s*:/, "The WebGPURenderer option `colorBufferType` was renamed `outputBufferType` in r182; the old name is ignored.", "new WebGPURenderer( { outputBufferType: THREE.HalfFloatType } )", { removedIn: 182, introducedIn: 182 }),
  legacy("pcf-soft-shadow", "PCFSoftShadowMap is deprecated", /\bPCFSoftShadowMap\b/, "`PCFSoftShadowMap` is deprecated since r182: WebGLRenderer uses PCFShadowMap instead (now soft too), and WebGPURenderer removed it in r186.", "renderer.shadowMap.type = THREE.PCFShadowMap;", { severity: "info", deprecatedIn: 182, introducedIn: 182 }),
  {
    id: "post-processing-renamed",
    category: "api",
    severity: "info",
    title: "PostProcessing is now RenderPipeline",
    message: "`PostProcessing` was renamed `RenderPipeline` in r183; the old name is a deprecated subclass that only warns.",
    fix: "Use new RenderPipeline( renderer ) (same API), imported from 'three/webgpu'.",
    deprecatedIn: 183,
    introducedIn: 183,
    check(ctx, report) {
      for (const f of ctx.three) {
        if (!/['"]three\/webgpu['"]/.test(f.text)) continue;
        for (const m of f.text.matchAll(newRe("PostProcessing"))) report(f, m.index ?? 0);
      }
    },
  },
  {
    id: "deprecated-api",
    category: "api",
    severity: "info",
    title: "API deprecated in a recent release",
    message: "This API is deprecated.",
    fix: "Use its replacement.",
    introducedIn: 181,
    check: deprecationRule,
  },
  {
    id: "tsl-renamed",
    category: "api",
    severity: "info",
    title: "Renamed TSL function",
    message: "This TSL function was renamed.",
    fix: "Use the new name.",
    introducedIn: 181,
    check(ctx, report) {
      for (const f of ctx.three) {
        const imported = tslImports(f);
        for (const [local, name] of imported) {
          const r = TSL_RENAMED[name];
          if (!r || local !== name || ctx.release < r.since) continue;
          for (const at of usesOf(f.text, name)) report(f, at, { message: `TSL \`${name}\` was renamed \`${r.to}\` in r${r.since}; the old name is a deprecated alias.`, fix: `Use ${r.to} (imported from 'three/tsl').` });
        }
      }
    },
  },

  // ---- lifecycle ----
  {
    id: "dispose-without-super",
    category: "lifecycle",
    severity: "warn",
    title: "dispose() override that skips the parent's cleanup",
    message: "This class overrides dispose() without super.dispose(), so the parent's own cleanup never runs and its GPU resources leak.",
    fix: "Call super.dispose(); inside your dispose().",
    check(ctx, report) {
      // the three classes whose dispose() frees something of their own (checked in the installed source)
      const frees: Record<string, string> = {
        InstancedMesh: "instanceMatrix, instanceColor and the morph texture",
        BatchedMesh: "its geometry and data textures",
        DirectionalLight: "the shadow map",
        PointLight: "the shadow map",
        SpotLight: "the shadow map",
      };
      for (const f of ctx.three) {
        const nsNames = [...f.namespaces].map(esc).join("|") || "THREE";
        const re = new RegExp(String.raw`class\s+[\w$]+\s+extends\s+(?:(?:${nsNames})\.)?(${Object.keys(frees).join("|")})\b[^{]*\{`, "g");
        for (const m of f.text.matchAll(re)) {
          const base = m[1] ?? "";
          if (!m[0].includes(".") && f.named.get(base) !== base) continue; // a class of that name that is not three's
          const open = (m.index ?? 0) + m[0].length - 1;
          const close = closeOf(f.text, open);
          if (close < 0) continue;
          const body = f.text.slice(open, close);
          const d = /(?:^|[;}\s])dispose\s*\(\s*\)\s*\{/.exec(body);
          if (!d) continue;
          const dOpen = open + d.index + d[0].length - 1;
          const dClose = closeOf(f.text, dOpen);
          if (dClose > 0 && !/super\s*\.\s*dispose\s*\(/.test(f.text.slice(dOpen, dClose))) {
            report(f, open + d.index + d[0].search(/dispose/), { message: `This ${base} subclass overrides dispose() without super.dispose(), so ${frees[base]} of ${base} are never freed.` });
          }
        }
      }
    },
  },

  // ---- React Three Fiber ----
  {
    id: "r3f-set-state-in-frame",
    category: "performance",
    severity: "warn",
    title: "React state set inside useFrame",
    message: "Calling a useState setter in useFrame re-renders the component up to 60 times a second; R3F's docs say never setState there.",
    fix: "Mutate the object through a ref (ref.current.position.x += delta) and keep React state for discrete changes.",
    check(ctx, report) {
      for (const f of ctx.three) {
        if (!f.r3f) continue;
        const setters = [...f.text.matchAll(/\[\s*[\w$]+\s*,\s*(set[\w$]+)\s*\]\s*=\s*(?:React\.)?useState\b/g)].map((m) => m[1] as string);
        if (!setters.length) continue;
        const re = new RegExp(String.raw`(?<![\w$.])(?:${setters.map(esc).join("|")})\s*\(`, "g");
        for (const b of loopBodies(f)) {
          if (!/\buseFrame\s*\(/.test(f.text.slice(Math.max(0, b.start - 120), b.start))) continue;
          for (const m of f.text.slice(b.start, b.end).matchAll(re)) report(f, b.start + (m.index ?? 0));
        }
      }
    },
  },
  {
    id: "r3f-render-without-priority",
    category: "performance",
    severity: "error",
    title: "Rendering inside useFrame without a render priority",
    message: "R3F keeps rendering by itself unless useFrame gets a render priority, so this render() draws every frame twice.",
    fix: "Pass a priority to take over the loop: useFrame(({ gl, scene, camera }) => { gl.render(scene, camera) }, 1).",
    check(ctx, report) {
      for (const f of ctx.three) {
        if (!f.r3f) continue;
        for (const m of f.text.matchAll(/\buseFrame\s*\(/g)) {
          const open = (m.index ?? 0) + m[0].length - 1;
          const close = closeOf(f.text, open);
          if (close < 0) continue;
          const parts = splitTop(f.text.slice(open + 1, close));
          if (parts.length !== 1) continue;
          const r = /\b(?:gl|renderer|composer)\s*\.\s*render\s*\(/.exec(parts[0]?.text ?? "");
          if (r) report(f, open + 1 + (parts[0]?.at ?? 0) + r.index);
        }
      }
    },
  },
  {
    id: "r3f-new-in-render",
    category: "performance",
    severity: "warn",
    title: "Geometry or material created on every render",
    message: "A geometry, material or texture is created in the component body, so every re-render makes a new one and the old one leaks until R3F disposes it.",
    fix: "Wrap it: const geometry = useMemo(() => new THREE.BoxGeometry(), []); (or use the JSX element <boxGeometry />).",
    check(ctx, report) {
      const heavy = new RegExp(String.raw`new\s+(?:[\w$]+\.)?(?:\w+Geometry|\w+Material|TextureLoader|CanvasTexture|DataTexture|WebGLRenderTarget|RenderTarget)\s*\(`, "g");
      for (const f of ctx.three) {
        if (!f.r3f) continue;
        for (const b of componentBodies(f)) {
          const body = renderOnly(f.text.slice(b.start + 1, b.end));
          for (const m of body.matchAll(heavy)) report(f, b.start + 1 + (m.index ?? 0));
        }
      }
    },
  },
];
