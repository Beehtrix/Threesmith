import { closeOf } from "./parse.js";
import { maskStrings, useFrameBodies } from "./extra-util.js";
import type { Range } from "./extra-util.js";
import type { SourceFile } from "./source.js";
import type { Rule } from "./types.js";

/**
 * React Three Fiber rules next to the three in scene-rules.ts (`r3f-set-state-in-frame`, `r3f-render-without-priority`,
 * `r3f-new-in-render`; `alloc-in-loop` already reports `new THREE.Vector3()` inside useFrame). They cover what
 * `@react-three/eslint-plugin` checks (`no-clone-in-loop`) and what it does not: a demand frame loop nothing
 * invalidates, and hooks React must see in the same order on every render.
 */

/** Component bodies: a capitalised function, or a `use...` hook, in a file that uses R3F. */
function hookScopes(f: SourceFile, text: string): Range[] {
  const out: Range[] = [];
  const res = [
    /function\s+(?:[A-Z]|use[A-Z])[\w$]*\s*\([^)]{0,400}\)\s*(?::[^{;]{0,120})?\{/g,
    /(?:const|let)\s+(?:[A-Z]|use[A-Z])[\w$]*\s*(?::[^=]{0,120})?=\s*(?:(?:React\.)?(?:memo|forwardRef)\s*\(\s*)?(?:function\s*[\w$]*\s*\([^)]{0,400}\)|\([^)]{0,400}\)\s*(?::[^=]{0,120})?=>|[\w$]+\s*=>)\s*\{/g,
  ];
  for (const re of res) {
    for (const m of text.matchAll(re)) {
      const open = (m.index ?? 0) + m[0].length - 1;
      const close = closeOf(text, open);
      if (close > open) out.push({ start: open, end: close });
    }
  }
  return out;
}

/** What opens the block at `open`: a condition or loop, a nested function, or something else (try, a plain block). */
function blockKind(text: string, open: number): "branch" | "function" | "other" {
  let j = open - 1;
  while (j >= 0 && /\s/.test(text[j] as string)) j--;
  const before = text.slice(Math.max(0, j - 400), j + 1);
  if (/(?:=>|\belse|\bdo)$/.test(before)) return before.endsWith("=>") ? "function" : "branch";
  if (text[j] !== ")") return /\b(?:try|finally)$/.test(before) ? "other" : "function";
  // find the "(" that this ")" closes, then the word in front of it
  let depth = 0;
  let k = j;
  for (; k >= 0; k--) {
    const c = text[k];
    if (c === ")") depth++;
    else if (c === "(") {
      depth--;
      if (depth === 0) break;
    }
  }
  const head = /([\w$]+)\s*$/.exec(text.slice(Math.max(0, k - 40), k))?.[1] ?? "";
  if (/^(?:if|for|while|switch)$/.test(head)) return "branch";
  if (head === "catch") return "other";
  return "function";
}

export const R3F_RULES: Rule[] = [
  {
    id: "r3f-clone-in-frame",
    category: "performance",
    severity: "warn",
    title: ".clone() inside useFrame",
    message: "`.clone()` inside useFrame allocates a new object on every frame, so the garbage collector runs in the middle of the animation and frames stutter.",
    fix: "Keep one scratch object outside the component (const tmp = new THREE.Vector3()) and use tmp.copy(source) in useFrame.",
    check(ctx, report) {
      for (const f of ctx.three) {
        if (!f.r3f) continue;
        for (const b of useFrameBodies(f)) for (const m of f.text.slice(b.start, b.end).matchAll(/\.\s*clone\s*\(\s*\)/g)) report(f, b.start + (m.index ?? 0));
      }
    },
  },
  {
    id: "r3f-demand-no-invalidate",
    category: "correctness",
    severity: "warn",
    title: 'frameloop="demand" with useFrame animation and no invalidate()',
    message: 'With frameloop="demand" R3F only renders when props change or invalidate() is called, so the animation in useFrame stops after the first frames.',
    fix: "Call invalidate() (from useThree, or the first argument of useFrame: state.invalidate()) whenever something moves, or drop frameloop=\"demand\" for a scene that animates all the time.",
    check(ctx, report) {
      if (/\binvalidate\b/.test(ctx.all)) return;
      if (!ctx.three.some((f) => f.r3f && useFrameBodies(f).length)) return;
      for (const f of ctx.three) {
        if (!f.r3f) continue;
        for (const m of f.text.matchAll(/<Canvas\b[^<>]{0,600}?\bframeloop\s*=\s*(?:\{\s*)?["']demand["']/g)) report(f, (m.index ?? 0) + m[0].search(/\bframeloop/));
      }
    },
  },
  {
    id: "r3f-conditional-hook",
    category: "correctness",
    severity: "error",
    title: "Hook called conditionally",
    message: "A hook (useLoader, useGLTF, useFrame, ...) is called inside a condition, a loop or after an early return, so React sees a different hook order between renders and throws \"Rendered more hooks than during the previous render\".",
    fix: "Call the hook at the top of the component on every render; put the condition inside it, or move the conditional part into its own component.",
    check(ctx, report) {
      for (const f of ctx.three) {
        if (!f.r3f) continue;
        const text = maskStrings(f.text);
        for (const scope of hookScopes(f, text)) {
          // the blocks that enclose each position, innermost last
          const stack: { open: number; kind: "branch" | "function" | "other" }[] = [];
          let returned = -1;
          for (let i = scope.start + 1; i < scope.end; i++) {
            const c = text[i];
            if (c === "{") stack.push({ open: i, kind: blockKind(text, i) });
            else if (c === "}") stack.pop();
            else if (c === "r" && text.startsWith("return", i) && !/[\w$.]/.test(text[i - 1] ?? "") && !/[\w$]/.test(text[i + 6] ?? "")) {
              // an early return: `if (...) return` at the top of the component, or inside an if block there
              if (stack.some((s) => s.kind === "function")) continue;
              const inIf = stack.length ? stack.every((s) => s.kind === "branch") : /\bif\s*\((?:[^()]|\([^()]*\))*\)\s*$/.test(text.slice(Math.max(0, i - 200), i));
              if (inIf && returned < 0) returned = i;
            } else if (c === "u" && /^use[A-Z][\w$]*\s*\(/.test(text.slice(i, i + 60)) && !/[\w$.]/.test(text[i - 1] ?? "")) {
              if (stack.some((s) => s.kind === "function")) continue;
              const name = /^use[A-Z][\w$]*/.exec(text.slice(i, i + 60))?.[0] ?? "hook";
              if (stack.some((s) => s.kind === "branch")) {
                report(f, i, { message: `\`${name}\` is called inside a condition or loop, so React sees a different hook order between renders and throws "Rendered more hooks than during the previous render".` });
              } else if (/(?:\?|&&|\|\||\?\?)\s*$/.test(text.slice(Math.max(0, i - 40), i))) {
                report(f, i, { message: `\`${name}\` is called in a conditional expression, so it does not run on every render and React's hook order breaks.` });
              } else if (returned >= 0 && !stack.length) {
                report(f, i, { message: `\`${name}\` is called after an early return, so it is skipped on some renders and React throws "Rendered fewer hooks than expected".` });
              }
            }
          }
        }
      }
    },
  },
];
