import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { callArgs, esc, loopBodies, splitTop } from "./parse.js";
import { bindings, directlyIn, everything, importsFrom } from "./extra-util.js";
import type { SourceFile } from "./source.js";
import type { Ctx, Rule } from "./types.js";

/**
 * Rules for pmndrs `postprocessing` (the vanilla library; `@react-three/postprocessing` merges effects and sets the
 * renderer's tone mapping itself). three's own EffectComposer has its rules in scene-rules.ts.
 */

const PMNDRS = /^postprocessing$/;
const THREE_POST = /^three\/(?:addons|examples\/jsm)\/postprocessing\//;

function pmndrsFiles(ctx: Ctx): SourceFile[] {
  return ctx.files.filter((f) => importsFrom(f, PMNDRS));
}

/**
 * Effects that one EffectPass can always take together: none of them is a convolution (an EffectPass takes at most
 * one convolution effect, so those are left alone).
 */
const MERGEABLE = new Set(["BloomEffect", "SelectiveBloomEffect", "BrightnessContrastEffect", "HueSaturationEffect", "VignetteEffect", "NoiseEffect", "ToneMappingEffect", "SepiaEffect", "ColorAverageEffect", "DotScreenEffect", "ScanlineEffect", "LUT3DEffect", "LUT1DEffect", "ColorDepthEffect", "GridEffect", "GammaCorrectionEffect"]);

/** The effect class of an EffectPass argument: `new BloomEffect(...)` inline, or a variable assigned one. */
function effectClass(text: string, arg: string): string | undefined {
  const inline = /^\s*new\s+(?:[\w$]+\.)?([\w$]+Effect)\s*\(/.exec(arg);
  if (inline) return inline[1];
  const name = /^\s*([\w$]+)\s*$/.exec(arg)?.[1];
  if (!name) return undefined;
  const decls = [...text.matchAll(new RegExp(String.raw`(?<![\w$.])${esc(name)}\s*=\s*new\s+(?:[\w$]+\.)?([\w$]+Effect)\s*\(`, "g"))];
  return decls.length === 1 ? decls[0]?.[1] : undefined;
}

const screenOnly = new Map<string, boolean>();

/** Does the installed three apply tone mapping only when it draws to the canvas? Read from its WebGLPrograms.js. */
function toneMapsOnlyToScreen(root: string): boolean {
  let known = screenOnly.get(root);
  if (known === undefined) {
    const p = join(root, "src", "renderers", "webgl", "WebGLPrograms.js");
    const src = existsSync(p) ? readFileSync(p, "utf8") : "";
    const at = src.indexOf("toneMapping = renderer.toneMapping");
    known = at > 0 && src.slice(Math.max(0, at - 300), at).includes("currentRenderTarget === null");
    screenOnly.set(root, known);
  }
  return known;
}

export const POSTPROCESSING_RULES: Rule[] = [
  {
    id: "postprocessing-mixed-composers",
    category: "correctness",
    severity: "error",
    title: "three's passes mixed with pmndrs postprocessing",
    message: "This file imports from pmndrs `postprocessing` and from three's `postprocessing` addons. Their composers and passes are different classes with different render() signatures, so a pass of one in the composer of the other draws nothing or throws.",
    fix: "Use one library: with pmndrs, replace the three pass by its effect (UnrealBloomPass -> BloomEffect, OutputPass -> not needed, SMAAPass -> SMAAEffect) inside an EffectPass.",
    check(ctx, report) {
      for (const f of pmndrsFiles(ctx)) {
        const m = /(?:\bfrom|\bimport)\s*['"]three\/(?:addons|examples\/jsm)\/postprocessing\/[^'"\n]+['"]/.exec(f.text);
        if (m && importsFrom(f, THREE_POST)) report(f, m.index);
      }
    },
  },
  {
    id: "postprocessing-effect-per-pass",
    category: "performance",
    severity: "warn",
    title: "One EffectPass per effect",
    message: "Each EffectPass is a full-screen draw. These passes hold one effect each, and pmndrs postprocessing compiles all effects of one EffectPass into a single shader, so they can be one pass.",
    fix: "Merge them: composer.addPass(new EffectPass(camera, bloom, vignette, toneMapping));",
    check(ctx, report) {
      for (const f of pmndrsFiles(ctx)) {
        const b = bindings(f, PMNDRS);
        const pass = [...b.names].filter(([, imported]) => imported === "EffectPass").map(([local]) => esc(local));
        const alt = [...pass, ...b.namespaces.map((n) => String.raw`${esc(n)}\s*\.\s*EffectPass`)].join("|");
        if (!alt) continue;
        const single: { at: number; cls: string }[] = [];
        let other = false;
        for (const m of f.text.matchAll(new RegExp(String.raw`new\s+(?:${alt})\s*\(`, "g"))) {
          const a = callArgs(f.text, (m.index ?? 0) + m[0].length - 1);
          if (!a) continue;
          const parts = splitTop(f.text.slice(a.start, a.end));
          const cls = parts.length === 2 ? effectClass(f.text, parts[1]?.text ?? "") : undefined;
          if (cls && MERGEABLE.has(cls)) single.push({ at: m.index ?? 0, cls });
          else other = true;
        }
        // only when every pass of the file is understood: an unknown one may sit between them for a reason
        if (other || single.length < 2) continue;
        const names = single.map((s) => s.cls.replace(/Effect$/, "")).join(", ");
        for (const s of single.slice(1)) report(f, s.at, { message: `${single.length} EffectPasses hold one effect each (${names}): that is ${single.length} full-screen draws where one EffectPass compiles them into a single shader.` });
      }
    },
  },
  {
    id: "postprocessing-tone-mapping",
    category: "color",
    severity: "warn",
    title: "renderer.toneMapping set next to the pmndrs composer",
    message: "three applies `renderer.toneMapping` only when it draws straight to the canvas. Through the pmndrs EffectComposer the scene is drawn into a buffer, so this setting does nothing and the image is not tone mapped.",
    fix: "Leave renderer.toneMapping at NoToneMapping and add the effect as the last one: new EffectPass(camera, ..., new ToneMappingEffect({ mode: ToneMappingMode.ACES_FILMIC })).",
    check(ctx, report) {
      const files = pmndrsFiles(ctx).filter((f) => /new\s+(?:[\w$]+\.)?EffectComposer\s*\(/.test(f.text));
      if (!files.length || !ctx.install || !toneMapsOnlyToScreen(ctx.install.root)) return;
      const hasEffect = /\bToneMappingEffect\b/.test(everything(ctx));
      for (const f of ctx.files) {
        for (const m of f.text.matchAll(/\.\s*toneMapping\s*=(?!=)\s*(?:[\w$]+\.)?(?!NoToneMapping\b)([A-Za-z]+ToneMapping)\b/g)) {
          report(f, m.index ?? 0, hasEffect ? { severity: "info", message: `The project tone-maps with ToneMappingEffect, and also sets renderer.toneMapping = ${m[1]}: three only applies that when drawing straight to the canvas, so through the composer it is ignored and the look is set in two places.`, fix: "Delete the renderer.toneMapping line (NoToneMapping is the default); ToneMappingEffect is the one that counts." } : undefined);
        }
      }
    },
  },
  {
    id: "postprocessing-msaa-webgl1",
    category: "correctness",
    severity: "warn",
    title: "Composer multisampling on a WebGL 1 context",
    message: "`multisampling` needs multisampled render buffers, which only WebGL 2 has. This project creates a WebGL 1 context, so the composer silently renders without antialiasing.",
    fix: "Use a WebGL 2 context (three's WebGLRenderer default), or keep WebGL 1 and add an SMAAEffect instead of multisampling.",
    check(ctx, report) {
      const all = everything(ctx);
      if (!/\bWebGL1Renderer\b|getContext\s*\(\s*['"](?:webgl|experimental-webgl)['"]/.test(all)) return;
      for (const f of pmndrsFiles(ctx)) {
        for (const m of f.text.matchAll(/new\s+(?:[\w$]+\.)?EffectComposer\s*\(/g)) {
          const a = callArgs(f.text, (m.index ?? 0) + m[0].length - 1);
          if (!a) continue;
          const ms = /\bmultisampling\s*:\s*([1-9]\d*)\b/.exec(f.text.slice(a.start, a.end));
          if (ms) report(f, a.start + ms.index);
        }
      }
    },
  },
  {
    id: "postprocessing-pass-in-loop",
    category: "performance",
    severity: "error",
    title: "Pass or effect added every frame",
    message: "A pass or effect is created or added on every frame: the composer's pass list grows without end, each new effect compiles a shader, and the frame time climbs until the tab dies.",
    fix: "Build the composer, its passes and effects once at startup; in the loop only call composer.render(delta) and change effect properties.",
    check(ctx, report) {
      for (const f of ctx.files) {
        const pm = importsFrom(f, PMNDRS);
        if (!pm && !importsFrom(f, THREE_POST)) continue;
        const re = pm ? /\.\s*addPass\s*\(|new\s+(?:[\w$]+\.)?(?:EffectPass|EffectComposer|RenderPass|[\w$]+Effect)\s*\(/g : /\.\s*addPass\s*\(|new\s+(?:[\w$]+\.)?(?:EffectComposer|[\w$]+Pass)\s*\(/g;
        for (const b of loopBodies(f)) {
          for (const m of f.text.slice(b.start, b.end).matchAll(re)) {
            const at = b.start + (m.index ?? 0);
            if (directlyIn(f.text, b.start, at)) report(f, at);
          }
        }
      }
    },
  },
];
