import { describe, expect, it } from "vitest";
import { R3F_RULES } from "../src/review/r3f-rules.js";
import { PHYSICS_RULES } from "../src/review/physics-rules.js";
import { POSTPROCESSING_RULES } from "../src/review/postprocessing-rules.js";
import { SSR_RULES } from "../src/review/ssr-rules.js";
import { INTERACTION_RULES } from "../src/review/interaction-rules.js";
import { PATCH_RULES } from "../src/review/patch-rules.js";
import { RULES } from "../src/review/rules.js";
import { ids, reviewFiles } from "./helpers.js";
import { EXTRA_CASES } from "./rules.extra.cases.js";

const MINE = [...R3F_RULES, ...PHYSICS_RULES, ...POSTPROCESSING_RULES, ...SSR_RULES, ...INTERACTION_RULES, ...PATCH_RULES];

describe("framework rules: each fires and has a quiet twin", () => {
  for (const c of EXTRA_CASES) {
    it(c.id, () => {
      expect(ids(reviewFiles(c.fire)), "fires").toContain(c.id);
      expect(ids(reviewFiles(c.quiet)), "stays quiet").not.toContain(c.id);
    });
  }

  it("every framework rule has a case, is registered, and has the texts a finding needs", () => {
    const cased = new Set(EXTRA_CASES.map((c) => c.id));
    const registered = new Set(RULES.map((r) => r.id));
    for (const r of MINE) {
      expect(cased, r.id).toContain(r.id);
      expect(registered, r.id).toContain(r.id);
      expect(r.id).toMatch(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/);
      expect(r.message.length, r.id).toBeGreaterThan(40);
      expect(r.fix.length, r.id).toBeGreaterThan(20);
    }
    // Check the framework contract itself, not the size of the unrelated rule catalog.
    expect(registered.size).toBe(RULES.length);
    expect(cased.size).toBe(EXTRA_CASES.length);
    expect(cased).toEqual(new Set(MINE.map((r) => r.id)));
  });

  it("accessibility rules never score as errors", () => {
    for (const id of ["canvas-no-fallback", "motion-no-reduced-motion", "canvas-pointer-no-keyboard"]) expect(RULES.find((r) => r.id === id)?.severity).toBe("info");
  });
});

describe("framework rules: details", () => {
  it("r3f-conditional-hook names the hook and the three shapes", () => {
    const c = EXTRA_CASES.find((x) => x.id === "r3f-conditional-hook")!;
    const found = reviewFiles(c.fire).findings.filter((f) => f.rule === "r3f-conditional-hook");
    expect(found.map((f) => `${f.file}:${f.line}`)).toEqual(["a.jsx:6", "b.jsx:7", "c.jsx:5"]);
    expect(found[0]!.message).toContain("after an early return");
    expect(found[1]!.message).toContain("inside a condition");
    expect(found[2]!.message).toContain("conditional expression");
  });

  it("ssr-browser-global reports each module-scope use with the framework's own fix", () => {
    const c = EXTRA_CASES.find((x) => x.id === "ssr-browser-global")!;
    const found = reviewFiles(c.fire).findings.filter((f) => f.rule === "ssr-browser-global");
    expect(found.map((f) => `${f.file}:${f.line}`)).toEqual(["src/lib/scene.js:2", "src/lib/scene.js:3"]);
    expect(found[0]!.message).toContain("document is not defined");
    expect(found[1]!.message).toContain("window is not defined");
    expect(found[0]!.fix).toContain("onMount");
  });

  it("ssr-browser-global is quiet without a server-rendering framework and with ssr switched off", () => {
    const c = EXTRA_CASES.find((x) => x.id === "ssr-browser-global")!;
    const { "package.json": _pkg, ...plain } = c.fire;
    expect(ids(reviewFiles(plain))).not.toContain("ssr-browser-global");
    expect(ids(reviewFiles({ ...c.fire, "src/routes/+layout.js": "export const ssr = false;\n" }))).not.toContain("ssr-browser-global");
  });

  it("ssr-missing-use-client points at the file that needs the directive, not the page", () => {
    const c = EXTRA_CASES.find((x) => x.id === "ssr-missing-use-client")!;
    const found = reviewFiles(c.fire).findings.filter((f) => f.rule === "ssr-missing-use-client");
    expect(found.map((f) => `${f.file}:${f.line}`)).toEqual(["app/Scene.tsx:1"]);
  });

  it("shader-patch-literal-missing names the chunk and gives the include to replace", () => {
    const c = EXTRA_CASES.find((x) => x.id === "shader-patch-literal-missing")!;
    const found = reviewFiles(c.fire).findings.filter((f) => f.rule === "shader-patch-literal-missing");
    expect(found.map((f) => `${f.file}:${f.line}`)).toEqual(["a.js:4", "b.js:4"]);
    expect(found[0]!.message).toContain("chunk `opaque_fragment`");
    expect(found[0]!.fix).toContain("replace('#include <opaque_fragment>', THREE.ShaderChunk.opaque_fragment.replace(");
    expect(found[1]!.message).toContain("MeshBasicMaterial's fragment shader does not include `<roughnessmap_fragment>`");
  });

  it("shader-patch-literal-missing: an unknown material is only reported for text of a chunk", () => {
    const head = "import * as THREE from 'three';\nexport function patch(material) {\n  material.onBeforeCompile = (shader) => {\n";
    const tail = "  };\n}\n";
    const hits = (line: string) => reviewFiles({ "a.js": head + line + tail }).findings.filter((f) => f.rule === "shader-patch-literal-missing").length;
    expect(hits("    shader.vertexShader = shader.vertexShader.replace('vec3 transformed = vec3( position );', 'vec3 transformed = position * 2.0;');\n")).toBe(1);
    expect(hits("    shader.vertexShader = shader.vertexShader.replace('#include <begin_vertex>', 'vec3 transformed = position * 2.0;');\n")).toBe(0);
    expect(hits("    shader.vertexShader = shader.vertexShader.replace('some text of my own', 'x');\n")).toBe(0);
  });

  it("postprocessing-effect-per-pass names the effects it would merge", () => {
    const c = EXTRA_CASES.find((x) => x.id === "postprocessing-effect-per-pass")!;
    const found = reviewFiles(c.fire).findings.filter((f) => f.rule === "postprocessing-effect-per-pass");
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toContain("Bloom, Vignette");
  });

  it("postprocessing-tone-mapping is info when a ToneMappingEffect is there too", () => {
    const PP = "import * as THREE from 'three';\nimport { EffectComposer, EffectPass, ToneMappingEffect } from 'postprocessing';\n";
    const r = reviewFiles({ "a.js": `${PP}renderer.toneMapping = THREE.ACESFilmicToneMapping;\nconst composer = new EffectComposer(renderer);\ncomposer.addPass(new EffectPass(camera, new ToneMappingEffect()));\n` });
    expect(r.findings.find((f) => f.rule === "postprocessing-tone-mapping")?.severity).toBe("info");
  });
});
