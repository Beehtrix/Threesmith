import { everything, hasDep, moduleScope } from "./extra-util.js";
import type { SourceFile } from "./source.js";
import type { Ctx, Rule } from "./types.js";

/**
 * Server rendering pitfalls of Next, Nuxt (TresJS) and SvelteKit (Threlte): a three.js scene only exists in the
 * browser, but these frameworks import and run every page on the server first. The rules follow the static imports
 * from the files the framework renders on the server, so a scene behind `dynamic(..., { ssr: false })`, an `import()`
 * or a `.client.vue` file is never reported.
 */

type Framework = "next" | "nuxt" | "sveltekit";

function framework(ctx: Ctx): Framework | undefined {
  if (hasDep(ctx, "next")) return "next";
  if (hasDep(ctx, "nuxt") || hasDep(ctx, "nuxt3")) return "nuxt";
  if (hasDep(ctx, "@sveltejs/kit")) return "sveltekit";
  return undefined;
}

const EXTS = ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".vue", ".svelte", "/index.ts", "/index.tsx", "/index.js", "/index.jsx", "/index.vue", "/index.svelte"];

function normalize(path: string): string {
  const out: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return out.join("/");
}

/** The project files a file imports statically (type-only imports and `import()` are not edges). */
function staticImports(f: SourceFile, byPath: Map<string, SourceFile>): SourceFile[] {
  const out: SourceFile[] = [];
  const dir = f.path.includes("/") ? f.path.slice(0, f.path.lastIndexOf("/")) : "";
  for (const m of f.text.matchAll(/(?:\bfrom\s*|\bimport\s+)['"]([^'"\n]+)['"]/g)) {
    const spec = m[1] ?? "";
    const at = m.index ?? 0;
    if (m[0].startsWith("from")) {
      const head = f.text.slice(Math.max(0, at - 600), at);
      const kw = Math.max(head.lastIndexOf("import"), head.lastIndexOf("export"));
      if (kw >= 0 && /^(?:import|export)\s+type\b/.test(head.slice(kw))) continue;
    }
    const bases: string[] = [];
    if (spec.startsWith(".")) bases.push(normalize(`${dir}/${spec}`));
    else if (/^[@~]\//.test(spec)) bases.push(normalize(spec.slice(2)), normalize(`src/${spec.slice(2)}`), normalize(`app/${spec.slice(2)}`));
    else if (spec.startsWith("$lib/")) bases.push(normalize(`src/lib/${spec.slice(5)}`));
    else continue;
    for (const base of bases) {
      const hit = EXTS.map((e) => byPath.get(base + e)).find(Boolean);
      if (hit) {
        out.push(hit);
        break;
      }
    }
  }
  return out;
}

/** Does the first statement of the file say "use client"? Read from the raw text at the first code offset. */
function useClient(f: SourceFile): boolean {
  const at = f.text.search(/\S/);
  return at >= 0 && /^(['"])use client\1/.test(f.raw.slice(at, at + 14));
}

const NEXT_APP = /(?:^|\/)app\/(?:.*\/)?(?:page|layout|template|loading|not-found|default)\.(?:tsx|jsx|ts|js)$/;
const NEXT_PAGES = /(?:^|\/)pages\/(?!api\/).*\.(?:tsx|jsx|ts|js)$/;
const NUXT_ROUTE = /(?:^|\/)(?:pages|layouts)\/.*\.vue$|(?:^|\/)app\.vue$/;
const KIT_ROUTE = /(?:^|\/)routes\/(?:.*\/)?\+(?:page|layout)(?:@[\w-]*)?\.(?:svelte|ts|js)$/;

function reach(roots: SourceFile[], byPath: Map<string, SourceFile>, stop: (f: SourceFile) => boolean): SourceFile[] {
  const seen = new Set<SourceFile>();
  const queue = [...roots];
  while (queue.length) {
    const f = queue.pop() as SourceFile;
    if (seen.has(f) || stop(f)) continue;
    seen.add(f);
    queue.push(...staticImports(f, byPath));
  }
  return [...seen];
}

/** The project switched server rendering off somewhere (`ssr: false`, `export const ssr = false`): stay quiet. */
function ssrOff(ctx: Ctx): boolean {
  return /\bssr\s*[:=]\s*false\b/.test(everything(ctx));
}

/** Files the framework imports and runs on the server. */
function serverRendered(ctx: Ctx, fw: Framework): SourceFile[] {
  const byPath = new Map(ctx.files.map((f) => [f.path, f]));
  const clientOnly = (f: SourceFile): boolean => /\.client\.[\w]+$/.test(f.path);
  const roots = ctx.files.filter((f) => (fw === "next" ? NEXT_APP.test(f.path) || NEXT_PAGES.test(f.path) : fw === "nuxt" ? NUXT_ROUTE.test(f.path) : KIT_ROUTE.test(f.path)));
  return reach(roots, byPath, clientOnly);
}

const BROWSER = /(?<![\w$.])(?:window|document|navigator|localStorage|sessionStorage)\s*(?:\.|\[)|(?<![\w$.])(?:requestAnimationFrame|matchMedia)\s*\(|\bnew\s+(?:[\w$]+\.)?(?:WebGLRenderer|WebGPURenderer)\s*\(/g;
const GUARD = /\btypeof\s+(?:window|document|navigator|globalThis)\b|\bbrowser\b|\bimport\.meta\.(?:client|browser|env\.SSR)\b|\bprocess\.(?:client|browser)\b|\bisServer\b|\bisBrowser\b/;

const HINT: Record<Framework, string> = {
  next: "Move it into useEffect (or an event handler), or load the scene only in the browser: const Scene = dynamic(() => import('./Scene'), { ssr: false }) from a client component.",
  nuxt: "Move it into onMounted, wrap the scene in <ClientOnly>, or name the component Scene.client.vue.",
  sveltekit: "Move it into onMount, guard it with `browser` from '$app/environment', or set `export const ssr = false` in +page.ts.",
};

export const SSR_RULES: Rule[] = [
  {
    id: "ssr-missing-use-client",
    category: "correctness",
    severity: "error",
    title: 'Next server component uses React Three Fiber or hooks without "use client"',
    message: 'In the Next app router a file is a server component unless it starts with "use client". This one uses client-only React (hooks or React Three Fiber), so the build fails with "You\'re importing a component that needs useState/useEffect" or "createContext only works in Client Components".',
    fix: 'Put "use client"; on the first line of the file that holds the scene (keep the page itself a server component and import the scene from it).',
    check(ctx, report) {
      if (framework(ctx) !== "next") return;
      const byPath = new Map(ctx.files.map((f) => [f.path, f]));
      const roots = ctx.files.filter((f) => NEXT_APP.test(f.path));
      for (const f of reach(roots, byPath, useClient)) {
        const m = /\bfrom\s*['"]@react-three\/(?:fiber|drei|postprocessing|rapier)['"]|(?<![\w$.])(?:React\.)?(?:useState|useEffect|useLayoutEffect|useRef|useReducer|useContext|useFrame|useThree|useLoader)\s*\(/.exec(f.text);
        if (m) report(f, m.index);
      }
    },
  },
  {
    id: "ssr-browser-global",
    category: "correctness",
    severity: "error",
    title: "window, document or a renderer used at module scope in a server-rendered file",
    message: "This runs when the module is imported, and the framework imports it on the server first, where `window`, `document` and WebGL do not exist: the page fails with \"window is not defined\" (a 500, or a failed build).",
    fix: "Run it in the browser only: inside the mount hook (useEffect, onMounted, onMount), or load the module with a dynamic import that skips the server.",
    check(ctx, report) {
      const fw = framework(ctx);
      if (!fw || ssrOff(ctx)) return;
      for (const f of serverRendered(ctx, fw)) {
        const scope = moduleScope(f);
        for (const m of scope.matchAll(BROWSER)) {
          const at = m.index ?? 0;
          const lineStart = scope.lastIndexOf("\n", at) + 1;
          const lineEnd = scope.indexOf("\n", at);
          if (GUARD.test(scope.slice(lineStart, lineEnd < 0 ? scope.length : lineEnd))) continue;
          const what = m[0].replace(/\s+/g, " ").replace(/[.([]$/, "").trim();
          report(f, at, { message: `\`${what}\` runs when this module is imported, and ${fw === "next" ? "Next" : fw === "nuxt" ? "Nuxt" : "SvelteKit"} imports it on the server first, where it does not exist: the page fails with "${/Renderer/.test(what) ? "document" : what.split(" ")[0]} is not defined".`, fix: HINT[fw] });
        }
      }
    },
  },
  {
    id: "ssr-canvas-not-client-only",
    category: "correctness",
    severity: "warn",
    title: "TresCanvas in a Nuxt page without ClientOnly",
    message: "`<TresCanvas>` creates a WebGL renderer, which cannot run on the server. In a Nuxt page without `<ClientOnly>` (and without the `@tresjs/nuxt` module, which adds it) the server render fails or the page hydrates with a mismatch.",
    fix: "Wrap it: <ClientOnly><TresCanvas>...</TresCanvas></ClientOnly>, or install @tresjs/nuxt and add it to `modules`.",
    check(ctx, report) {
      if (framework(ctx) !== "nuxt" || hasDep(ctx, "@tresjs/nuxt") || ssrOff(ctx)) return;
      for (const f of ctx.files) {
        if (!NUXT_ROUTE.test(f.path) || /<(?:ClientOnly|client-only)\b/.test(f.text)) continue;
        const m = /<(?:TresCanvas|tres-canvas)\b/.exec(f.text);
        if (m) report(f, m.index);
      }
    },
  },
];
