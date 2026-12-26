import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { formatMarkdown, formatText } from "../src/review/format.js";
import { gradeOf, penaltyOf, review, score } from "../src/review/review.js";
import { stripComments } from "../src/review/source.js";
import { ids, project, reviewFiles, THREE_DIR } from "./helpers.js";
import { CASES } from "./rules.cases.js";
import { RULES } from "../src/review/rules.js";

const modern = readFileSync("test/fixtures/modern.js", "utf8");
const legacy = readFileSync("test/fixtures/legacy.js", "utf8");

describe("review", () => {
  it("passes modern code cleanly", () => {
    const r = reviewFiles({ "main.js": modern });
    expect(r.findings.map((f) => `${f.rule}:${f.line}`)).toEqual([]);
    expect(r.score).toBe(100);
    expect(r.grade).toBe("A+");
  });

  it("catches outdated and broken code", () => {
    const r = reviewFiles({ "main.js": legacy });
    const got = new Set(ids(r));
    for (const id of [
      "output-encoding",
      "texture-encoding",
      "buffer-geometry-alias",
      "geometry-class",
      "three-math",
      "camera-near-zero",
      "shadows-not-enabled",
      "pixel-ratio-uncapped",
      "alloc-in-loop",
      "create-heavy-in-loop",
      "traverse-in-loop",
      "apply-matrix",
      "addons-path",
      "unknown-symbol",
      "no-resize-handling",
      "animation-loop",
    ]) {
      expect(got, `missing ${id}`).toContain(id);
    }
    expect(r.score!).toBeLessThan(60);
    expect(r.counts.error).toBeGreaterThan(3);
  });

  it("reports renderer.outputEncoding = sRGBEncoding once, not also as a texture encoding", () => {
    const r = reviewFiles({ "a.js": "import * as THREE from 'three';\nrenderer.outputEncoding = THREE.sRGBEncoding;\ntex.encoding = THREE.sRGBEncoding;\n" });
    expect(r.findings.filter((f) => f.line === 2).map((f) => f.rule)).toEqual(["output-encoding"]);
    expect(r.findings.filter((f) => f.line === 3).map((f) => f.rule)).toEqual(["texture-encoding"]);
  });

  it("explains unknown symbols with a suggestion and the right import path", () => {
    const r = reviewFiles({ "main.js": legacy });
    const msgs = r.findings.filter((f) => f.rule === "unknown-symbol").map((f) => f.message + (f.fix ?? ""));
    expect(msgs.join("\n")).toContain("WebGLRenderer");
    expect(msgs.join("\n")).toContain("three/addons/controls/OrbitControls.js");
    expect(msgs.join("\n")).toContain("three/webgpu");
  });

  it("knows a typo'd addon path does not exist", () => {
    const r = reviewFiles({ "a.js": "import * as THREE from 'three';\nimport { X } from 'three/addons/controls/NoSuchControls.js';\nnew THREE.Scene();\n" });
    expect(ids(r)).toContain("unknown-symbol");
  });

  it("gates rules by the pinned version", () => {
    const src = "import * as THREE from 'three';\nconst r = new THREE.WebGLRenderer();\nr.outputEncoding = THREE.sRGBEncoding;\n";
    const pinned = reviewFiles({ "a.js": src });
    expect(pinned.findings.find((f) => f.rule === "output-encoding")?.severity).toBe("error");
  });

  it("ignores comments", () => {
    const r = reviewFiles({ "a.js": "import * as THREE from 'three';\n// renderer.outputEncoding = THREE.sRGBEncoding\n/* new THREE.Geometry() */\nnew THREE.Scene();\n" });
    expect(ids(r)).not.toContain("output-encoding");
    expect(ids(r)).not.toContain("geometry-class");
  });

  it("flags code in html script tags and unpinned CDN", () => {
    const html = `<script type="importmap">{"imports":{"three":"https://unpkg.com/three/build/three.module.js"}}</script>\n<script type="module">import * as THREE from 'three'; const s = new THREE.Scene();</script>`;
    expect(ids(reviewFiles({ "index.html": html }))).toContain("cdn-unpinned");
  });

  it("does not run on projects without three", () => {
    const r = reviewFiles({ "a.js": "console.log(1)" });
    expect(r.score).toBeNull();
    expect(formatText(r)).toContain("No three.js code");
  });

  it("disables rules", () => {
    const r = reviewFiles({ "main.js": legacy }, { disable: ["apply-matrix"] });
    expect(ids(r)).not.toContain("apply-matrix");
  });

  it("flags mismatched @types/three", () => {
    const r = reviewFiles({ "package.json": JSON.stringify({ dependencies: { three: "^0.187.0", "@types/three": "^0.170.0" } }), "a.js": modern });
    expect(ids(r)).toContain("types-mismatch");
  });

  it("reports degrees passed to rotateX/Y/Z on objects and geometries", () => {
    const T = "import * as THREE from 'three';\n";
    const lines = [
      "plane.rotateX(-90);",
      "cube.rotateY(180);",
      "plane.geometry.rotateZ(-270);",
      "mesh.rotateX( 45 );",
    ];
    const r = reviewFiles({ "a.js": `${T}${lines.join("\n")}\n` });
    const hits = r.findings.filter((f) => f.rule === "rotation-degrees");
    expect(hits.map((f) => f.line)).toEqual([2, 3, 4, 5]);
    for (let i = 0; i < lines.length; i++) {
      const d = [90, 180, 270, 45][i]!;
      expect(hits[i]!.message).toContain(`${d} here`);
      expect(hits[i]!.fix).toContain(`THREE.MathUtils.degToRad( ${d} )`);
    }
  });

  it("keeps rotate methods quiet when the argument is radians, an expression or a near miss", () => {
    const T = "import * as THREE from 'three';\n";
    const quiet = [
      "mesh.rotateX(Math.PI / 2);",
      "mesh.rotateX(-Math.PI / 2);",
      "mesh.rotateY(0.5);",
      "mesh.rotateY(delta * 2);",
      "mesh.rotateZ(angle);",
      "mesh.rotateX(90.5);",
      "mesh.rotateX(0.90);",
      "mesh.rotateY(1800);",
      "mesh.rotateX(THREE.MathUtils.degToRad(90));",
    ].join("\n");
    expect(ids(reviewFiles({ "a.js": `${T}${quiet}\n` }))).not.toContain("rotation-degrees");
  });

  it("formats text and markdown", () => {
    const r = reviewFiles({ "main.js": legacy });
    expect(formatText(r)).toContain("/100");
    expect(formatMarkdown(r)).toContain("### Threesmith review");
  });
});

describe("rules: each fires and has a quiet twin", () => {
  for (const c of CASES) {
    it(c.id, () => {
      expect(ids(reviewFiles(c.fire)), "fires").toContain(c.id);
      expect(ids(reviewFiles(c.quiet)), "stays quiet").not.toContain(c.id);
    });
  }
  it("every case names a real rule, ids are unique", () => {
    const known = new Set(RULES.map((r) => r.id));
    expect(known.size).toBe(RULES.length);
    for (const c of CASES) expect(known, c.id).toContain(c.id);
  });
});

describe("missing-target-arg: strings and chained calls", () => {
  const head = "import * as THREE from 'three';\nconst mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());\n";
  const hits = (body: string) => reviewFiles({ "main.js": head + body }).findings.filter((f) => f.rule === "missing-target-arg");

  it("ignores a call written inside a string in a template interpolation", () => {
    expect(hits('const label = `at ${"mesh.getWorldPosition()"}`;\nconsole.log(label);\n')).toEqual([]);
  });

  it("masks comments inside template interpolation code", () => {
    expect(hits("const text = `${1 /* mesh.getWorldPosition() */}`;\nconsole.log(text);\n")).toEqual([]);
  });

  it("registers unparenthesized arrow parameters as bindings", () => {
    expect(hits("const box = new THREE.Box3();\nconst read = box => box.getSize();\nread({ getSize: () => 1 });\n")).toEqual([]);
  });

  it("recognises return annotations when locating function scopes", () => {
    const findings = reviewFiles({
      "main.ts": "import * as THREE from 'three';\nconst box = { getSize: () => 1 };\nfunction unused(): void { var box = new THREE.Box3(); }\nbox.getSize();\n",
    }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(findings).toEqual([]);
  });

  it("recognises generic parameter lists when locating function and method scopes", () => {
    for (const src of [
      "import * as THREE from 'three';\nconst box = { getSize: () => 1 };\nfunction unused<T>() { var box = new THREE.Box3(); }\nbox.getSize();\n",
      "import * as THREE from 'three';\nconst box = { getSize: () => 1 };\nclass C { unused<T>() { var box = new THREE.Box3(); } }\nbox.getSize();\n",
    ]) {
      const findings = reviewFiles({ "main.ts": src }).findings.filter((f) => f.rule === "missing-target-arg");
      expect(findings).toEqual([]);
    }
  });

  it("skips inline object return types before selecting the body", () => {
    const src = "import * as THREE from 'three';\nconst box = new THREE.Box3();\nfunction read(box: { getSize(): number }): { value: number } { return { value: box.getSize() }; }\nread({ getSize: () => 1 });\n";
    const findings = reviewFiles({ "main.ts": src }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(findings).toEqual([]);
  });

  it("registers destructured parameters as shadowing bindings", () => {
    const body = "const box = new THREE.Box3();\nfunction read({box}) { return box.getSize(); }\nread({box: {getSize: () => 1}});\n";
    expect(hits(body)).toEqual([]);
  });

  it("registers destructured local declarations as shadowing bindings", () => {
    const body = "const box = new THREE.Box3();\nfunction read(value) { const { box } = value; return box.getSize(); }\nread({ box: { getSize: () => 1 } });\n";
    expect(hits(body)).toEqual([]);
  });

  it("ends expression-arrow scopes at automatic semicolon boundaries", () => {
    const body = "const box = new THREE.Box3()\nconst read = box => box.getSize()\nbox.getSize()\n";
    expect(hits(body).map((f) => f.line)).toEqual([5]);
  });

  it("does not treat a ternary call as a function signature", () => {
    const body = "const box = new THREE.Box3();\nconst result = false ? Object(box) : { size: box.getSize() };\n";
    expect(hits(body).map((f) => f.line)).toEqual([4]);
  });

  it("excludes static initialization from instance binding lookup", () => {
    const body = "class B { box = new THREE.Box3(); static box = { getSize: () => 1 }; static value = this.box.getSize(); }\n";
    expect(hits(body)).toEqual([]);
    expect(hits("class B { box = new THREE.Box3(); static { const x = this.box.getSize(); } }\n")).toEqual([]);
  });

  it("ignores a Box3 constructor example inside a string", () => {
    expect(hits('const example = "const box = new THREE.Box3()";\nconst box = { getSize() { return 1; } };\nbox.getSize();\nconsole.log(example);\n')).toEqual([]);
  });

  it("recognises a Box3 whose constructor is on the next line", () => {
    expect(hits("const box =\n  new THREE.Box3();\nbox.getSize();\n").map((f) => f.line)).toEqual([5]);
  });

  it("follows a Box3 class field into a method", () => {
    const cls = "class Bounds {\n  box = new THREE.Box3();\n  size() {\n    return this.box.getSize();\n  }\n}\n";
    expect(hits(cls).map((f) => f.line)).toEqual([6]);
  });

  it("does not follow a class field into a nested object's own method", () => {
    const body = "class Bounds {\n  box = new THREE.Box3();\n  read() {\n    const panel = { box: { getSize: () => 1 }, read() { return this.box.getSize(); } };\n    return panel.read();\n  }\n}\n";
    expect(hits(body)).toEqual([]);
  });

  it("treats a for await block as control flow, not a new function", () => {
    const body = "class Bounds {\n  box = new THREE.Box3();\n  async run(items) {\n    for await (const item of items) {\n      return this.box.getSize();\n    }\n  }\n}\n";
    expect(hits(body).map((f) => f.line)).toEqual([7]);
  });

  it("lets a constructor assignment declare the field regardless of order", () => {
    const body = "class Bounds {\n  read() { return this.box.getSize(); }\n  constructor() { this.box = new THREE.Box3(); }\n}\nnew Bounds().read();\n";
    expect(hits(body).map((f) => f.line)).toEqual([4]);
  });

  it("does not let a later method write claim the field for every call", () => {
    const body = "class Bounds {\n  box = { getSize: () => 1 };\n  read() { return this.box.getSize(); }\n  reset() { this.box = new THREE.Box3(); }\n}\nnew Bounds().read();\n";
    expect(hits(body)).toEqual([]);
  });

  it("lets a parameter shadow an outer Box3", () => {
    const body = "const box = new THREE.Box3();\nfunction read(box = { getSize: () => 1 }) { return box.getSize(); }\nread();\n";
    expect(hits(body)).toEqual([]);
  });

  it("lets an ordinary parameter shadow an outer Box3", () => {
    const body = "const box = new THREE.Box3();\nfunction read(box) { return box.getSize(); }\nread({ getSize: () => 1 });\n";
    expect(hits(body)).toEqual([]);
  });

  it("includes later default-parameter initializers in an earlier parameter's scope", () => {
    const body =
      "const box = new THREE.Box3();\n" +
      "function read(box = { getSize: () => 1 }, size = box.getSize()) { return size; }\n" +
      "read();\n";
    expect(hits(body)).toEqual([]);
  });

  it("keeps a static class field from shadowing an outer lexical binding", () => {
    const body = "const box = { getSize: () => 1 };\nclass B { static box = new THREE.Box3(); }\nbox.getSize();\n";
    expect(hits(body)).toEqual([]);
  });

  it("ends an expression arrow scope at an enclosing ternary colon", () => {
    const body = "const box = new THREE.Box3();\nconst result = false ? box => box.getSize() : box.getSize();\n";
    expect(hits(body).map((f) => f.line)).toEqual([4]);
  });

  it("skips constructor parameter-property modifiers when registering parameters", () => {
    const body = "const box = new THREE.Box3();\nclass B { constructor(private box: { getSize(): number }) { box.getSize(); } }\n";
    expect(hits(body)).toEqual([]);
  });

  it("keeps JSX expressions with comparison operators executable", () => {
    const findings = reviewFiles({
      "main.tsx": head + "const p = <p>{0 > 1 ? <b/> : mesh.getWorldPosition().x}</p>;\n",
    }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(findings.length).toBe(1);
  });

  it("reviews deeply nested expression arrows without rescanning each suffix", () => {
    const body = "const f = " + "()=>".repeat(16000) + "0;\n";
    const started = performance.now();
    expect(hits(body)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it("resolves assignments inside class field initializers against lexical bindings", () => {
    const body =
      "let box = new THREE.Box3();\n" +
      "class B { size = (box = { getSize: () => 1 }, box.getSize()); }\n" +
      "new B();\n";
    expect(hits(body)).toEqual([]);
  });

  it("does not let a nested object method write update a class field", () => {
    const body =
      "class Bounds {\n" +
      "  box = { getSize: () => 1 };\n" +
      "  read() {\n" +
      "    const panel = { reset() { this.box = new THREE.Box3(); } };\n" +
      "    panel.reset();\n" +
      "    return this.box.getSize();\n" +
      "  }\n" +
      "}\n";
    expect(hits(body)).toEqual([]);
  });

  it("keeps a var declaration visible outside its block", () => {
    const body = "if (true) { var box = new THREE.Box3(); }\nbox.getSize();\n";
    expect(hits(body).map((f) => f.line)).toEqual([4]);
  });

  it("does not let a class field shadow an outer lexical variable", () => {
    const body = "const box = { getSize: () => 1 };\nclass Bounds { box = new THREE.Box3(); read() { return box.getSize(); } }\nnew Bounds().read();\n";
    expect(hits(body)).toEqual([]);
  });

  it("does not let a nested function's Box3 change an outer receiver", () => {
    const body = "const box = { getSize: () => 1 };\nfunction make() { const box = new THREE.Box3(); }\nbox.getSize();\n";
    expect(hits(body)).toEqual([]);
  });

  it("applies a nested-block write to the outer binding", () => {
    const body = "let box = new THREE.Box3();\nif (true) { box = { getSize: () => 1 }; }\nbox.getSize();\n";
    expect(hits(body)).toEqual([]);
  });

  it("does not treat a static method's this as an instance", () => {
    const body = "class Bounds {\n  box = new THREE.Box3();\n  static box = { getSize: () => 1 };\n  static read() { return this.box.getSize(); }\n}\n";
    expect(hits(body)).toEqual([]);
  });

  it("keeps a class field used inside an if block in a method", () => {
    const body = "class Bounds {\n  box = new THREE.Box3();\n  size(flag) {\n    if (flag) {\n      return this.box.getSize();\n    }\n  }\n}\n";
    expect(hits(body).map((f) => f.line)).toEqual([7]);
  });

  it("does not let a default parameter unset a Box3 binding", () => {
    const body = "const box = new THREE.Box3();\nfunction identity(box = null) {\n  return box;\n}\nbox.getSize();\n";
    expect(hits(body).map((f) => f.line)).toEqual([7]);
  });

  it("finds a class field declared below the method that reads it", () => {
    const body = "class Bounds {\n  size() {\n    return this.box.getSize();\n  }\n  box = new THREE.Box3();\n}\nnew Bounds().size();\n";
    expect(hits(body).map((f) => f.line)).toEqual([5]);
  });

  it("keeps same-named Box3 bindings in separate scopes apart", () => {
    const body = "function bounds() {\n  const box = new THREE.Box3();\n  return box;\n}\nconst box = { getSize: () => 1 };\nbox.getSize();\n";
    expect(hits(body)).toEqual([]);
  });

  it("does not let an arrow parameter unset a Box3 binding", () => {
    const body = "const box = new THREE.Box3();\nconst identity = box => box;\nbox.getSize();\n";
    expect(hits(body).map((f) => f.line)).toEqual([5]);
  });

  it("keeps a deferred function write from overriding an enclosing-scope call", () => {
    const body = "let box = { getSize: () => 1 };\nfunction reset() { box = new THREE.Box3(); }\nbox.getSize();\n";
    expect(hits(body)).toEqual([]);
    expect(hits("let box = { getSize: () => 1 };\nfunction reset() { box = new THREE.Box3(); box.getSize(); }\n").map((f) => f.line)).toEqual([4]);
  });

  it("keeps an expression-arrow write from overriding an enclosing-scope call", () => {
    const body = "let box = { getSize: () => 1 };\nconst reset = () => box = new THREE.Box3();\nbox.getSize();\n";
    expect(hits(body)).toEqual([]);
  });

  it("lets a method-local write override a field initializer", () => {
    const body = "class B {\n  box = new THREE.Box3();\n  read() { this.box = { getSize: () => 1 }; return this.box.getSize(); }\n}\nnew B().read();\n";
    expect(hits(body)).toEqual([]);
    const inverse = "class B {\n  box = { getSize: () => 1 };\n  read() { this.box = new THREE.Box3(); return this.box.getSize(); }\n}\nnew B().read();\n";
    expect(hits(inverse).map((f) => f.line)).toEqual([5]);
  });

  it("scopes a for-header let binding to its loop", () => {
    const body = "const box = { getSize: () => 1 };\nfor (let box = new THREE.Box3(); false;) {}\nbox.getSize();\n";
    expect(hits(body)).toEqual([]);
    expect(hits("for (let box = new THREE.Box3(); false;) {\n  box.getSize();\n}\n").map((f) => f.line)).toEqual([4]);
    expect(hits("for (var box = new THREE.Box3(); false;) {}\nbox.getSize();\n").map((f) => f.line)).toEqual([4]);
  });

  it("registers for-of iteration bindings in the loop scope", () => {
    const body = "const box = new THREE.Box3();\nconst panels = [{ getSize() { return 1; } }];\nfor (const box of panels) {\n  box.getSize();\n}\n";
    expect(hits(body)).toEqual([]);
    const after = "const box = new THREE.Box3();\nconst panels = [{ getSize() { return 1; } }];\nfor (const box of panels) {\n  box.getSize();\n}\nbox.getSize();\n";
    expect(hits(after).map((f) => f.line)).toEqual([8]);
  });

  it("lets a constructor write win over a field initializer regardless of textual order", () => {
    const body = "class B {\n  constructor() { this.box = { getSize: () => 1 }; }\n  box = new THREE.Box3();\n  read() { return this.box.getSize(); }\n}\nnew B().read();\n";
    expect(hits(body)).toEqual([]);
    expect(hits("class B {\n  constructor() { this.box = new THREE.Box3(); }\n  box = { getSize: () => 1 };\n  read() { return this.box.getSize(); }\n}\nnew B().read();\n").map((f) => f.line)).toEqual([6]);
  });

  it("keeps constructor writes out of earlier field-initializer reads", () => {
    const body = "class B {\n  box = { getSize: () => 1 };\n  size = this.box.getSize();\n  constructor() { this.box = new THREE.Box3(); }\n}\nnew B();\n";
    expect(hits(body)).toEqual([]);
    const inverse = "class B {\n  box = new THREE.Box3();\n  size = this.box.getSize();\n  constructor() { this.box = { getSize: () => 1 }; }\n}\nnew B();\n";
    expect(hits(inverse).map((f) => f.line)).toEqual([5]);
  });

  it("keeps a later constructor write out of an earlier constructor read", () => {
    const body =
      "class B {\n" +
      "  box = { getSize: () => 1 };\n" +
      "  constructor() { this.size = this.box.getSize(); this.box = new THREE.Box3(); }\n" +
      "}\nnew B();\n";
    expect(hits(body)).toEqual([]);
    const after = "class B {\n  box = { getSize: () => 1 };\n  constructor() { this.box = new THREE.Box3(); this.size = this.box.getSize(); }\n}\nnew B();\n";
    expect(hits(after).map((f) => f.line)).toEqual([5]);
  });

  it("ignores calls in HTML markup text but still checks script code", () => {
    const html =
      `<script type="module">\n` +
      "import * as THREE from 'three';\n" +
      "const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());\n" +
      "mesh.getWorldPosition();\n" +
      "</script>\n" +
      "<p>mesh.getWorldPosition()</p>\n" +
      "<pre>const box = new THREE.Box3(); box.getSize()</pre>\n";
    const findings = reviewFiles({ "index.html": html }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(findings.map((f) => f.line)).toEqual([4]);
  });

  it("ignores calls in JSX text and checks JSX expression containers", () => {
    const source =
      "import * as THREE from 'three';\n" +
      "const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());\n" +
      "export function App() {\n" +
      "  const box = new THREE.Box3();\n" +
      "  return <p>mesh.getWorldPosition() {box.getSize()}</p>;\n" +
      "}\n";
    const findings = reviewFiles({ "App.jsx": source }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(findings.map((f) => f.line)).toEqual([5]);
  });

  it("keeps writes inside expression-arrow class fields deferred", () => {
    const body =
      "class B {\n" +
      "  box = { getSize: () => 1 };\n" +
      "  reset = () => this.box = new THREE.Box3();\n" +
      "  read() { return this.box.getSize(); }\n" +
      "}\n" +
      "new B().read();\n";
    expect(hits(body)).toEqual([]);
  });

  it("lets a later top-level reassignment apply to a captured function read", () => {
    const body =
      "let box = new THREE.Box3();\n" +
      "function read() { return box.getSize(); }\n" +
      "box = { getSize: () => 1 };\n" +
      "read();\n";
    expect(hits(body)).toEqual([]);
  });

  it("resolves box fields on anonymous class expressions", () => {
    for (const body of [
      "const B = class { box = new THREE.Box3(); read() { return this.box.getSize(); } };\nnew B().read();\n",
      "export default class { box = new THREE.Box3(); read() { return this.box.getSize(); } }\n",
    ]) {
      expect(hits(body).map((f) => f.line)).toEqual([3]);
    }
  });

  it("does not mask an arrow call before a self-closing JSX element", () => {
    const source =
      "import * as THREE from 'three';\n" +
      "const box = new THREE.Box3();\n" +
      "const read = () => box.getSize();\n" +
      "const ui = <div/>;\n" +
      "read();\n";
    const findings = reviewFiles({ "App.jsx": source }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(findings.map((f) => f.line)).toEqual([3]);
  });

  it("keeps constructor classification for writes inside nested control blocks", () => {
    const body =
      "class B {\n" +
      "  box = new THREE.Box3();\n" +
      "  constructor() {\n" +
      "    if (true) {\n" +
      "      this.box = { getSize: () => 1 };\n" +
      "    }\n" +
      "  }\n" +
      "  read() {\n" +
      "    return this.box.getSize();\n" +
      "  }\n" +
      "}\n" +
      "new B().read();\n";
    expect(hits(body)).toEqual([]);
  });

  it("treats expression-arrow class field reads as deferred", () => {
    const body =
      "class B { box = new THREE.Box3(); read = () => this.box.getSize(); constructor() { this.box = { getSize: () => 1 }; } }\n" +
      "new B().read();\n";
    expect(hits(body)).toEqual([]);
  });

  it("records destructuring assignment writes", () => {
    for (const body of [
      "let box = new THREE.Box3();\n({ box } = { box: { getSize: () => 1 } });\nbox.getSize();\n",
      "let box = new THREE.Box3();\n[box] = [{ getSize: () => 1 }];\nbox.getSize();\n",
    ]) {
      expect(hits(body)).toEqual([]);
    }
  });

  it("registers catch clause bindings as shadowing", () => {
    for (const body of [
      "const box = new THREE.Box3();\ntry { throw { getSize: () => 1 }; } catch (box) { box.getSize(); }\n",
      "const box = new THREE.Box3();\ntry { throw { box: { getSize: () => 1 } }; } catch ({ box }) { box.getSize(); }\n",
    ]) {
      expect(hits(body)).toEqual([]);
    }
  });

  it("registers every comma-separated declarator in its declaration scope", () => {
    expect(hits("const box = { getSize: () => 1 };\n{ const x = 0, box = new THREE.Box3(); }\nbox.getSize();\n")).toEqual([]);
    expect(
      hits("const box = { getSize: () => 1 };\n{ const x = 0, box = new THREE.Box3(); box.getSize(); }\n").map((f) => f.line),
    ).toEqual([4]);
  });

  it("stops constructor classification at expression-arrow scopes", () => {
    const quiet =
      "class B {\n" +
      "  box = { getSize: () => 1 };\n" +
      "  constructor() { this.reset = () => this.box = new THREE.Box3(); }\n" +
      "  read() { return this.box.getSize(); }\n" +
      "}\n" +
      "new B().read();\n";
    expect(hits(quiet)).toEqual([]);
    const loud =
      "class B {\n" +
      "  box = new THREE.Box3();\n" +
      "  constructor() { this.reset = () => this.box = { getSize: () => 1 }; }\n" +
      "  read() { return this.box.getSize(); }\n" +
      "}\n" +
      "new B().read();\n";
    expect(hits(loud).map((f) => f.line)).toEqual([6]);
  });

  it("keeps template interpolation calls when the template contains JSX-like markup", () => {
    const source =
      "import * as THREE from 'three';\n" +
      "const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());\n" +
      "const label = `<p>${mesh.getWorldPosition().x}</p>`;\n";
    const findings = reviewFiles({ "App.jsx": source }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(findings.map((f) => f.line)).toEqual([3]);
  });

  it("invalidates Box3 bindings on logical-assignment writes", () => {
    for (const body of [
      "let box = new THREE.Box3();\nbox &&= { getSize: () => 1 };\nbox.getSize();\n",
      "class B { box = new THREE.Box3(); constructor() { this.box &&= { getSize: () => 1 }; } read() { return this.box.getSize(); } }\nnew B().read();\n",
    ]) {
      expect(hits(body)).toEqual([]);
    }
  });

  it("recognizes computed and quoted method bodies as function scopes", () => {
    for (const body of [
      "const box = { getSize: () => 1 };\nconst obj = { [Symbol.iterator]() { var box = new THREE.Box3(); } };\nbox.getSize();\n",
      'const box = { getSize: () => 1 };\nconst obj = { "read"() { var box = new THREE.Box3(); } };\nbox.getSize();\n',
    ]) {
      expect(hits(body)).toEqual([]);
    }
  });

  it("masks JSX text before interpreting quotes as JavaScript strings", () => {
    const source =
      "import * as THREE from 'three';\n" +
      "const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());\n" +
      "const ui = <p>Player's position: {mesh.getWorldPosition().x}</p>;\n";
    const findings = reviewFiles({ "App.jsx": source }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(findings.map((f) => f.line)).toEqual([3]);
  });

  it("masks HTML text before interpreting quotes as JavaScript strings", () => {
    const html =
      "Text with it's apostrophe<p>still text</p>\n" +
      '<script type="module">\n' +
      "import * as THREE from 'three';\n" +
      "const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());\n" +
      "mesh.getWorldPosition();\n" +
      "</script>\n";
    const findings = reviewFiles({ "index.html": html }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(findings.map((f) => f.line)).toEqual([5]);
  });

  it("honors ASI when ending static-field initialization contexts", () => {
    const body = "class B {\n  static n = 1\n  box = new THREE.Box3()\n  size = this.box.getSize()\n}\n";
    expect(hits(body).map((f) => f.line)).toEqual([6]);
  });

  it("reports the chained call on its own line, so disable-line covers it", () => {
    const chain = "const size = new THREE.Box3()\n  .setFromObject(mesh)\n  .getSize();\n";
    expect(hits(chain).map((f) => f.line)).toEqual([5]);
    expect(hits("const size = new THREE.Box3()\n  .setFromObject(mesh)\n  .getSize(); // threesmith-disable-line\n")).toEqual([]);
  });

  it("registers catch bindings before resolving their assignments", () => {
    const body =
      "let box = { getSize: () => 1 };\n" +
      "try { throw null; } catch (box) { box = new THREE.Box3(); }\n" +
      "box.getSize();\n";
    expect(hits(body)).toEqual([]);
  });

  it("masks later same-line JSX text siblings after an apostrophe", () => {
    const source =
      "import * as THREE from 'three';\n" +
      "const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());\n" +
      "const ui = <><p>Player's position</p><p>mesh.getWorldPosition()</p></>;\n";
    const findings = reviewFiles({ "App.jsx": source }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(findings).toEqual([]);
  });

  it("does not promote receivers from skipped logical assignments", () => {
    for (const body of [
      "let box = new THREE.Box3();\nbox = { getSize: () => 1 };\nbox ||= new THREE.Box3();\nbox.getSize();\n",
      "let box = new THREE.Box3();\nbox = { getSize: () => 1 };\nbox ??= new THREE.Box3();\nbox.getSize();\n",
    ]) {
      expect(hits(body)).toEqual([]);
    }
  });

  it("preserves source order between eager field-initializer writes", () => {
    const body =
      "class B { box = { getSize: () => 1 }; size = this.box.getSize(); reset = this.box = new THREE.Box3(); }\n" +
      "new B();\n";
    expect(hits(body)).toEqual([]);
  });

  it("recognizes computed and quoted static method keys", () => {
    for (const body of [
      'class B { box = new THREE.Box3(); static box = { getSize: () => 1 }; static ["read"]() { return this.box.getSize(); } }\nB.read();\n',
      "class B { box = new THREE.Box3(); static box = { getSize: () => 1 }; static 'read'() { return this.box.getSize(); } }\nB.read();\n",
    ]) {
      expect(hits(body)).toEqual([]);
    }
  });

  it("gives static blocks their own var-declaration scope", () => {
    expect(hits("const box = { getSize: () => 1 };\nclass B { static { var box = new THREE.Box3(); } }\nbox.getSize();\n")).toEqual([]);
    expect(hits("let box = new THREE.Box3();\nclass B { static { box = { getSize: () => 1 }; } }\nbox.getSize();\n")).toEqual([]);
  });

  it("records writes from assignment-form iteration headers", () => {
    expect(hits("let box = new THREE.Box3();\nfor (box of [{ getSize: () => 1 }]) { box.getSize(); }\n")).toEqual([]);
  });

  it("ignores Vue and Svelte template text but keeps template expressions executable", () => {
    const vue =
      "<script setup>\n" +
      "import * as THREE from 'three';\n" +
      "const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());\n" +
      "</script>\n" +
      "<template>\n" +
      "  <p>mesh.getWorldPosition()</p>\n" +
      "  <p>{{ mesh.getWorldPosition().x }}</p>\n" +
      "</template>\n";
    const vueFindings = reviewFiles({ "App.vue": vue }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(vueFindings.map((f) => f.line)).toEqual([7]);
    const svelte =
      "<script>\n" +
      "import * as THREE from 'three';\n" +
      "const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());\n" +
      "</script>\n" +
      "<p>mesh.getWorldPosition()</p>\n" +
      "<p>{mesh.getWorldPosition().x}</p>\n";
    const svelteFindings = reviewFiles({ "App.svelte": svelte }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(svelteFindings.map((f) => f.line)).toEqual([6]);
  });

  it("skips quoted JSX attributes when locating tag ends", () => {
    const source =
      "import * as THREE from 'three';\n" +
      "const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());\n" +
      "export function App() {\n" +
      '  return <p title="a > b">mesh.getWorldPosition()</p>;\n' +
      "}\n";
    const findings = reviewFiles({ "App.jsx": source }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(findings).toEqual([]);
  });

  it("ignores literal braces in JSX expression containers when tracking depth", () => {
    const source =
      "import * as THREE from 'three';\n" +
      "const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());\n" +
      "export function App() {\n" +
      '  return <p>{"}"}{mesh.getWorldPosition().x}</p>;\n' +
      "}\n";
    const findings = reviewFiles({ "App.jsx": source }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(findings.map((f) => f.line)).toEqual([4]);
  });

  it("skips literals inside JSX attribute expression containers", () => {
    const source =
      "import * as THREE from 'three';\n" +
      "const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());\n" +
      "export function App() {\n" +
      "  return <p title={'}'}>mesh.getWorldPosition()</p>;\n" +
      "}\n";
    const findings = reviewFiles({ "App.jsx": source }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(findings).toEqual([]);
  });

  it("masks many separate JSX roots without rescanning open ranges", () => {
    const roots = "<p>hi</p>".repeat(12000);
    const source =
      "import * as THREE from 'three';\n" +
      "const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());\n" +
      "export function App() {\n" +
      "  return [" + roots + "];\n" +
      "}\n";
    const started = performance.now();
    const findings = reviewFiles({ "App.jsx": source }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(findings).toEqual([]);
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it("keeps private class fields out of lexical assignment resolution", () => {
    const body = "const box = { getSize: () => 1 };\nclass B { #box = new THREE.Box3(); }\nbox.getSize();\n";
    expect(hits(body)).toEqual([]);
  });

  it("treats function-valued static class fields as static", () => {
    const body =
      "class B {\n" +
      "  box = new THREE.Box3();\n" +
      "  static box = { getSize: () => 1 };\n" +
      "  static read = function () { return this.box.getSize(); };\n" +
      "}\n" +
      "B.read();\n";
    expect(hits(body)).toEqual([]);
  });

  it("recognizes optional chaining in targetless-call matches", () => {
    expect(hits("const box = new THREE.Box3();\nbox?.getSize();\n").map((f) => f.line)).toEqual([4]);
    expect(hits("const box = new THREE.Box3();\nbox.getSize?.();\n").map((f) => f.line)).toEqual([4]);
    expect(hits("mesh.getWorldPosition?.();\n").map((f) => f.line)).toEqual([3]);
    expect(hits("mesh?.getWorldPosition();\n").map((f) => f.line)).toEqual([3]);
  });

  it("keeps JavaScript between completed JSX roots executable", () => {
    const source =
      "import * as THREE from 'three';\n" +
      "const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());\n" +
      "const a = <div/>; mesh.getWorldPosition(); const b = <span/>;\n";
    const findings = reviewFiles({ "App.jsx": source }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(findings.map((f) => f.line)).toEqual([3]);
  });

  it("still masks text after a self-closing child inside an open JSX element", () => {
    const source =
      "import * as THREE from 'three';\n" +
      "const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());\n" +
      "const ui = <p><br/> mesh.getWorldPosition()</p>;\n";
    const findings = reviewFiles({ "App.jsx": source }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(findings).toEqual([]);
  });

  it("indexes uninitialized bindings before associating writes", () => {
    expect(hits("const box = { getSize: () => 1 };\n{ let box; box = new THREE.Box3(); }\nbox.getSize();\n")).toEqual([]);
    expect(
      hits("const box = { getSize: () => 1 };\n{ let box; box = new THREE.Box3(); box.getSize(); }\n").map((f) => f.line),
    ).toEqual([4]);
  });

  it("keeps the field-initializer phase through object-literal braces", () => {
    const body =
      "class B { box = { getSize: () => 1 }; data = { size: this.box.getSize() }; constructor() { this.box = new THREE.Box3(); } }\n" +
      "new B().data.size;\n";
    expect(hits(body)).toEqual([]);
  });

  it("keeps JSX expression containers executable across nested elements", () => {
    const source =
      "import * as THREE from 'three';\n" +
      "const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());\n" +
      "export function App() {\n" +
      "  return <p>{false ? <b/> : mesh.getWorldPosition().x}</p>;\n" +
      "}\n";
    const findings = reviewFiles({ "App.jsx": source }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(findings.map((f) => f.line)).toEqual([4]);
  });

  it("masks JSX text inside a nested element within an expression container", () => {
    const source =
      "import * as THREE from 'three';\n" +
      "export function App() {\n" +
      "  return <p>{true && <b>mesh.getWorldPosition()</b>}</p>;\n" +
      "}\n";
    const findings = reviewFiles({ "App.jsx": source }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(findings).toEqual([]);
  });

  it("distinguishes TypeScript type arguments and parameters from JSX tags", () => {
    const tsx =
      "import * as THREE from 'three';\n" +
      "export function App() {\n" +
      "  const ref = useRef<THREE.Mesh>(new THREE.Mesh());\n" +
      "  ref.current.getWorldPosition();\n" +
      "  return <div/>;\n" +
      "}\n";
    const tsxFindings = reviewFiles({ "App.tsx": tsx }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(tsxFindings.map((f) => f.line)).toEqual([4]);
    const generic =
      "import * as THREE from 'three';\n" +
      "const read = <T>(value: T) => value;\n" +
      "const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());\n" +
      "mesh.getWorldPosition();\n" +
      "const ui = <div>{read(mesh)}</div>;\n" +
      "read(ui);\n";
    const genericFindings = reviewFiles({ "App.tsx": generic }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(genericFindings.map((f) => f.line)).toEqual([4]);
  });

  it("follows fluent Box3 calls on tracked variables", () => {
    const body = "const box = new THREE.Box3();\nbox.setFromObject(mesh).getSize();\n";
    expect(hits(body).map((f) => f.line)).toEqual([4]);
    expect(hits("const box = new THREE.Box3();\nbox.setFromObject(mesh).getSize(new THREE.Vector3());\n")).toEqual([]);
  });

  it("keeps Vue directive values executable", () => {
    const vue =
      "<script setup>\n" +
      "import * as THREE from 'three';\n" +
      "const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());\n" +
      "</script>\n" +
      "<template>\n" +
      '  <p :title="mesh.getWorldPosition().x"/>\n' +
      "  <p>mesh.getWorldPosition()</p>\n" +
      "</template>\n";
    const findings = reviewFiles({ "App.vue": vue }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(findings.map((f) => f.line)).toEqual([6]);
  });

  it("registers type-annotated class-field initializers", () => {
    const source =
      "import * as THREE from 'three';\n" +
      "class B { box: THREE.Box3 = new THREE.Box3(); read() { return this.box.getSize(); } }\n" +
      "new B().read();\n";
    const findings = reviewFiles({ "main.ts": source }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(findings.map((f) => f.line)).toEqual([2]);
  });

  it("discovers a Box3 binding through grouping parentheses", () => {
    const body = "const box = (new THREE.Box3());\nbox.getSize();\n";
    expect(hits(body).map((f) => f.line)).toEqual([4]);
  });

  it("masks JSX text inside element-valued attributes", () => {
    const source =
      "import * as THREE from 'three';\n" +
      "const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());\n" +
      "export function App() {\n" +
      "  return <div children={<span>mesh.getWorldPosition()</span>} />;\n" +
      "}\n";
    const findings = reviewFiles({ "App.jsx": source }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(findings).toEqual([]);
  });

  it("lets Vue v-for and Svelte each aliases shadow a script Box3", () => {
    const head = "import * as THREE from 'three';\nconst box = new THREE.Box3();\nconst panels = [{ getSize: () => 1 }];\n";
    const vue = "<script setup>\n" + head + "</script>\n<template>\n  <p v-for=\"box in panels\">{{ box.getSize() }}</p>\n</template>\n";
    expect(reviewFiles({ "App.vue": vue }).findings.filter((f) => f.rule === "missing-target-arg")).toEqual([]);
    const svelte = "<script>\n" + head + "</script>\n{#each panels as box}\n  <p>{box.getSize()}</p>\n{/each}\n";
    expect(reviewFiles({ "App.svelte": svelte }).findings.filter((f) => f.rule === "missing-target-arg")).toEqual([]);
  });

  it("ends Vue v-for and Svelte each alias scopes with their template block", () => {
    const head = "import * as THREE from 'three';\nconst box = new THREE.Box3();\nconst panels = [{ getSize: () => 1 }];\n";
    const vue =
      "<script setup>\n" + head + "</script>\n<template>\n" +
      '  <p v-for="box in panels">{{ box.getSize() }}</p>\n' +
      "  <p>{{ box.getSize() }}</p>\n" +
      "</template>\n";
    expect(reviewFiles({ "App.vue": vue }).findings.filter((f) => f.rule === "missing-target-arg").map((f) => f.line)).toEqual([8]);
    const svelte =
      "<script>\n" + head + "</script>\n" +
      "{#each panels as box}\n" +
      "  <p>{box.getSize()}</p>\n" +
      "{/each}\n" +
      "<p>{box.getSize()}</p>\n";
    expect(reviewFiles({ "App.svelte": svelte }).findings.filter((f) => f.rule === "missing-target-arg").map((f) => f.line)).toEqual([9]);
  });

  it("masks deeply nested JSX attribute containers without rescanning them", () => {
    const depth = 400;
    const source =
      "import * as THREE from 'three';\n" +
      "const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());\n" +
      "export function App() {\n" +
      "  return " + "<div children={".repeat(depth) + "<p>mesh.getWorldPosition()</p>" + "} />".repeat(depth) + ";\n" +
      "}\n";
    const started = performance.now();
    const findings = reviewFiles({ "App.jsx": source }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(findings).toEqual([]);
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it("pairs many nested JSX tags in linear time", () => {
    const depth = 32000;
    const source =
      "import * as THREE from 'three';\n" +
      "const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());\n" +
      "export function App() {\n" +
      "  return " + "<p>".repeat(depth) + "mesh.getWorldPosition()" + "</p>".repeat(depth) + ";\n" +
      "}\n";
    const started = performance.now();
    const findings = reviewFiles({ "App.jsx": source }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(findings).toEqual([]);
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it("does not resolve private members against outer Box3 bindings", () => {
    const body =
      "const box = new THREE.Box3();\n" +
      "class B { #box = { getSize: () => 1 }; read() { return this.#box.getSize(); } }\n" +
      "new B().read();\n";
    expect(hits(body)).toEqual([]);
  });

  it("recognizes TSX generic components with explicit type arguments", () => {
    const source =
      "import * as THREE from 'three';\n" +
      "const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());\n" +
      "export function App() {\n" +
      "  return <Panel<THREE.Mesh>>mesh.getWorldPosition()</Panel>;\n" +
      "}\n";
    const findings = reviewFiles({ "App.tsx": source }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(findings).toEqual([]);
  });

  it("indexes block-bodied arrow scopes without rescanning blocks", () => {
    const body = "const f = " + "()=>{};".repeat(96000) + "\n";
    const started = performance.now();
    expect(hits(body)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it("ends unbraced loop scopes when the body statement ends", () => {
    const body =
      "const box = new THREE.Box3();\n" +
      "for (const box of [{ getSize: () => 1 }]) if (true) { box.getSize(); }\n" +
      "box.getSize();\n";
    expect(hits(body).map((f) => f.line)).toEqual([5]);
  });

  it("keeps literal braces in Vue attributes non-executable", () => {
    const vue =
      "<script setup>\n" +
      "import * as THREE from 'three';\n" +
      "const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());\n" +
      "</script>\n" +
      "<template>\n" +
      '  <p title="{mesh.getWorldPosition()}"/>\n' +
      "  <p>{{ mesh.getWorldPosition().x }}</p>\n" +
      "</template>\n";
    const findings = reviewFiles({ "App.vue": vue }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(findings.map((f) => f.line)).toEqual([7]);
  });

  it("indexes Box3 assignment targets without rescanning write history", () => {
    const body = "let box;\n" + "box = new THREE.Box3();\n".repeat(16000);
    const started = performance.now();
    expect(hits(body)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it("keeps JavaScript after JSX text with an apostrophe executable", () => {
    const source =
      "import * as THREE from 'three';\n" +
      "const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());\n" +
      "const ui = <p>Player's position</p>;\n" +
      "mesh.getWorldPosition();\n";
    const findings = reviewFiles({ "App.jsx": source }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(findings.map((f) => f.line)).toEqual([4]);
  });

  it("registers destructuring declarators after a preceding declarator", () => {
    const body =
      "const box = new THREE.Box3();\n" +
      "{ const n = 0, { box } = { box: { getSize: () => 1 } }; }\n" +
      "box.getSize();\n";
    expect(hits(body).map((f) => f.line)).toEqual([5]);
  });

  it("invalidates class fields written through destructuring assignment", () => {
    const body =
      "class B {\n" +
      "  box = new THREE.Box3();\n" +
      "  reset() {\n" +
      "    ({ box: this.box } = { box: { getSize: () => 1 } });\n" +
      "    return this.box.getSize();\n" +
      "  }\n" +
      "}\n";
    expect(hits(body)).toEqual([]);
  });

  it("keeps Box3 defaults on type-annotated parameters", () => {
    const source =
      "import * as THREE from 'three';\n" +
      "function read(box: THREE.Box3 = new THREE.Box3()) { return box.getSize(); }\n" +
      "read();\n";
    const findings = reviewFiles({ "main.ts": source }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(findings.map((f) => f.line)).toEqual([2]);
  });

  it("does not grant Box3 provenance when the initializer result is not a Box3", () => {
    const body =
      "const box = new THREE.Box3().isEmpty() ? { getSize: () => 1 } : { getSize: () => 2 };\n" +
      "box.getSize();\n";
    expect(hits(body)).toEqual([]);
    expect(hits("const box = new THREE.Box3().setFromObject(mesh);\nbox.getSize();\n").map((f) => f.line)).toEqual([4]);
  });
  it("lets function and class declarations shadow an outer Box3", () => {
    expect(
      hits(
        "const box = new THREE.Box3();\n" +
          "function read() { class box { static getSize() { return 1; } } return box.getSize(); }\n" +
          "read();\n",
      ),
    ).toEqual([]);
    expect(
      hits(
        "const box = new THREE.Box3();\n" +
          "function read() { function box() { return 1; } return box.getSize(); }\n" +
          "read();\n",
      ),
    ).toEqual([]);
  });

  it("keeps Box3 defaults from destructured parameter patterns", () => {
    const body = "function read({ box = new THREE.Box3() } = {}) { return box.getSize(); }\nread();\n";
    expect(hits(body).map((f) => f.line)).toEqual([3]);
    const called = "function read({ box = new THREE.Box3() } = {}) { return box.getSize(); }\nread({});\n";
    expect(hits(called).map((f) => f.line)).toEqual([3]);
  });

  it("skips regular-expression literals inside JSX attribute expressions", () => {
    const source = head + "const ui = <p title={/}/.source}>mesh.getWorldPosition()</p>;\n";
    const findings = reviewFiles({ "App.jsx": source }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(findings).toEqual([]);
  });

  it("keeps code after JSX text that holds a URL executable", () => {
    const source = head + "const ui = <p>https://example.com</p>;\nmesh.getWorldPosition();\n";
    const findings = reviewFiles({ "App.jsx": source }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(findings.map((f) => f.line)).toEqual([4]);
  });

  it("indexes containing scopes for many sibling Box3 bindings", () => {
    let body = "";
    for (let i = 0; i < 16000; i++) body += `function f${i}() { const box = new THREE.Box3(); }\n`;
    const started = performance.now();
    expect(hits(body)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it("does not treat type-argument lists as JSX tags inside JSX text", () => {
    const source = head + "const ui = <div>hello<div>world</div>mesh.getWorldPosition()</div>;\n";
    const findings = reviewFiles({ "App.jsx": source }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(findings).toEqual([]);
  });

  it("preserves Box3 provenance across skipped nullish and logical fallback assignments", () => {
    for (const op of ["??=", "||="]) {
      const body = `let box = new THREE.Box3();\nbox ${op} new THREE.Box3();\nbox.getSize();\n`;
      expect(hits(body).map((f) => f.line)).toEqual([5]);
    }
    const field =
      "class B { box = new THREE.Box3(); constructor() { this.box ??= new THREE.Box3(); } read() { return this.box.getSize(); } }\n" +
      "new B().read();\n";
    expect(hits(field).map((f) => f.line)).toEqual([3]);
  });

  it("ends the Vue v-for opener search and ignores template comments", () => {
    const script = "import * as THREE from 'three';\nconst box = new THREE.Box3();\nconst panels = [];\n";
    const vue =
      "<script setup>\n" + script + "</script>\n<template>\n" +
      '  <!-- v-for="box in panels" -->\n' +
      "  <p>{{ box.getSize() }}</p>\n" +
      "</template>\n";
    const findings = reviewFiles({ "App.vue": vue }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(findings.map((f) => f.line)).toEqual([8]);
  });

  it("does not rescan the write history for unrelated method calls", () => {
    let body = "let box = new THREE.Box3();\n";
    const line = "box = new THREE.Box3(); box.makeEmpty();\n";
    for (let i = 0; i < 24000; i++) body += line;
    const started = performance.now();
    expect(hits(body)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it("indexes direct class members for many Box3 fields", () => {
    let fields = "";
    for (let i = 0; i < 12000; i++) fields += `  b${i} = new THREE.Box3();\n`;
    const started = performance.now();
    expect(hits(`class B {\n${fields}}\n`)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it("reuses regex-scan state while masking JSX", () => {
    const source = "import * as THREE from 'three';\n" + "(/[".repeat(32000);
    const started = performance.now();
    expect(reviewFiles({ "App.jsx": source }).findings.filter((f) => f.rule === "missing-target-arg")).toEqual([]);
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it("preserves Box3 provenance across initializer-free var redeclarations", () => {
    expect(hits("var box = new THREE.Box3();\nvar box;\nbox.getSize();\n").map((f) => f.line)).toEqual([5]);
    expect(hits("var box = new THREE.Box3();\n{ var box; }\nbox.getSize();\n").map((f) => f.line)).toEqual([5]);
  });

  it("keeps code active after multiline quoted JSX attributes", () => {
    const source = head + 'const ui = <p title="first\nsecond">hi</p>; mesh.getWorldPosition();\n';
    const findings = reviewFiles({ "App.jsx": source }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(findings.map((f) => f.line)).toEqual([4]);
  });

  it("masks JSX text inside template interpolation expressions", () => {
    const source =
      "import * as THREE from 'three';\n" +
      "const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());\n" +
      "const ui = `${<p>mesh.getWorldPosition()</p>}`;\n";
    expect(reviewFiles({ "App.jsx": source }).findings.filter((f) => f.rule === "missing-target-arg")).toEqual([]);
    const live = "import * as THREE from 'three';\nconst mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());\nconst ui = `${<p>{mesh.getWorldPosition()}</p>}`;\n";
    const findings = reviewFiles({ "App.jsx": live }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(findings.map((f) => f.line)).toEqual([3]);
  });

  it("does not read JSX prop names as lexical assignments", () => {
    const source =
      "import * as THREE from 'three';\n" +
      "const box = new THREE.Box3();\n" +
      "const ui = <Panel box={box} />;\n" +
      "box.getSize();\n";
    const findings = reviewFiles({ "App.jsx": source }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(findings.map((f) => f.line)).toEqual([4]);
  });

  it("shadows an outer Box3 with a fresh initializer-free var binding", () => {
    expect(hits("const box = new THREE.Box3();\nfunction read() { var box; return box?.getSize(); }\nread();\n")).toEqual([]);
  });

  it("keeps the earlier Box3 binding for reads inside an assignment right-hand side", () => {
    expect(hits("let box = new THREE.Box3();\nbox = box.getSize();\n").map((f) => f.line)).toEqual([4]);
    expect(hits("let box = new THREE.Box3();\nbox = box.getSize();\nbox.getSize();\n").map((f) => f.line)).toEqual([4]);
  });

  it("indexes static member contexts for many constructor writes", () => {
    let writes = "";
    for (let i = 0; i < 8000; i++) writes += "  this.box = new THREE.Box3();\n";
    const started = performance.now();
    expect(hits(`class B {\n  constructor() {\n${writes}  }\n}\n`)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it("keeps rest parameters as local array shadows", () => {
    expect(hits("const box = new THREE.Box3();\nfunction read(...box) { return box.getSize?.(); }\nread();\n")).toEqual([]);
  });

  it("ignores interpolations and directives inside HTML comments", () => {
    const script =
      "import * as THREE from 'three';\n" +
      "const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());\n";
    const vue =
      "<script setup>\n" + script + "</script>\n<template>\n" +
      "  <!-- {{ mesh.getWorldPosition() }} -->\n" +
      "  <p>ok</p>\n" +
      "</template>\n";
    expect(reviewFiles({ "App.vue": vue }).findings.filter((f) => f.rule === "missing-target-arg")).toEqual([]);
    const svelte = "<script>\n" + script + "</script>\n<!-- {mesh.getWorldPosition()} -->\n<p>ok</p>\n";
    expect(reviewFiles({ "App.svelte": svelte }).findings.filter((f) => f.rule === "missing-target-arg")).toEqual([]);
  });

  it("ignores regex literals after control conditions and blocks", () => {
    expect(hits("if (true) /mesh.getWorldPosition()/.test('x');\n")).toEqual([]);
    expect(hits("{ const x = 1; } /mesh.getWorldPosition()/.test('x');\n")).toEqual([]);
  });

  it("scopes names of function and class expressions to their own bodies", () => {
    const cls =
      "const box = new THREE.Box3();\n" +
      "const B = class box { static getSize() { return 1; } static read() { return box.getSize(); } };\n" +
      "B.read();\n";
    expect(hits(cls)).toEqual([]);
    const fn = "const box = new THREE.Box3();\nconst f = function box() { return box.getSize?.(); };\nf();\n";
    expect(hits(fn)).toEqual([]);
  });

  it("indexes named-expression body scopes for many function expressions", () => {
    let body = "const box = new THREE.Box3();\n";
    for (let i = 0; i < 4000; i++) body += `const f${i} = function box() {};\n`;
    const started = performance.now();
    expect(hits(body)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it("keeps comments after a divided function expression masked", () => {
    const source =
      "import * as THREE from 'three';\n" +
      "const n = function f() {} / 2 /* renderer.outputEncoding = THREE.sRGBEncoding; */;\n";
    expect(reviewFiles({ "a.js": source }).findings.filter((f) => f.rule === "output-encoding")).toEqual([]);
  });

  it("rejects relational expressions before JSX text mode", () => {
    const source = head + "if (arr[0]<threshold && ready>0) {}\nmesh.getWorldPosition();\n";
    const findings = reviewFiles({ "App.jsx": source }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(findings.map((f) => f.line)).toEqual([4]);
  });

  it("tracks constructor parameter properties as instance fields", () => {
    const source =
      "import * as THREE from 'three';\n" +
      "class C { constructor(public box = new THREE.Box3()) {} read() { return this.box.getSize(); } }\n" +
      "new C().read();\n";
    const findings = reviewFiles({ "main.ts": source }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(findings.map((f) => f.line)).toEqual([2]);
  });

  it("shadows a script Box3 with Vue slot props", () => {
    const head = "import * as THREE from 'three';\nconst box = new THREE.Box3();\n";
    const vue =
      "<script setup>\n" + head + "</script>\n<template>\n" +
      '  <Child v-slot="{ box }">{{ box.getSize() }}</Child>\n' +
      "  <p>{{ box.getSize() }}</p>\n" +
      "</template>\n";
    const findings = reviewFiles({ "App.vue": vue }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(findings.map((f) => f.line)).toEqual([7]);
  });

  it("treats backslashes literally in quoted JSX attributes", () => {
    const source = head + "const ui = <p title='C:\\'>hi</p>; mesh.getWorldPosition();\n";
    const findings = reviewFiles({ "App.jsx": source }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(findings.map((f) => f.line)).toEqual([3]);
  });

  it("indexes delimiter matches without reading literal punctuation as syntax", () => {
    let body = "";
    for (let i = 0; i < 16000; i++) body += 'count(")") / 2;\n';
    const started = performance.now();
    expect(hits(body)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(3000);
    const source =
      "import * as THREE from 'three';\n" +
      'const n = count("if(") / 2 /* renderer.outputEncoding = THREE.sRGBEncoding; */;\n';
    expect(reviewFiles({ "a.js": source }).findings.filter((f) => f.rule === "output-encoding")).toEqual([]);
  });

  it("scopes a named expression to its own body when nested classes come first", () => {
    const source =
      "import * as THREE from 'three';\n" +
      "const box = new THREE.Box3();\n" +
      "const B = class box { static C = class {}; static getSize() { return 1; } static read() { return box.getSize(); } };\n" +
      "B.read();\n";
    expect(reviewFiles({ "main.ts": source }).findings.filter((f) => f.rule === "missing-target-arg")).toEqual([]);
  });

  it("keeps this-field provenance inside its own class", () => {
    const source =
      "import * as THREE from 'three';\n" +
      "class Outer { box = new THREE.Box3(); read() { return new class { read() { return this.box?.getSize(); } }().read(); } }\n" +
      "new Outer().read();\n";
    expect(reviewFiles({ "main.ts": source }).findings.filter((f) => f.rule === "missing-target-arg")).toEqual([]);
  });

  it("extracts only declared names from Vue and Svelte alias patterns", () => {
    const script = "import * as THREE from 'three';\nconst box = new THREE.Box3();\n";
    const vue =
      "<script setup>\n" + script + "</script>\n<template>\n" +
      '  <Child v-slot="{ box: item }">{{ box.getSize() }}</Child>\n' +
      "</template>\n";
    expect(reviewFiles({ "App.vue": vue }).findings.filter((f) => f.rule === "missing-target-arg").map((f) => f.line)).toEqual([6]);
    const vueFor =
      "<script setup>\n" + script + "</script>\n<template>\n" +
      '  <p v-for="{ box: item } in rows">{{ box.getSize() }}</p>\n' +
      "</template>\n";
    expect(reviewFiles({ "App.vue": vueFor }).findings.filter((f) => f.rule === "missing-target-arg").map((f) => f.line)).toEqual([6]);
    const svelte =
      "<script>\n" + script + "</script>\n" +
      "{#each rows as { box: item }}\n" +
      "  <p>{box.getSize()}</p>\n" +
      "{/each}\n";
    expect(reviewFiles({ "App.svelte": svelte }).findings.filter((f) => f.rule === "missing-target-arg").map((f) => f.line)).toEqual([6]);
    const svelteAlias =
      "<script>\n" + script + "</script>\n" +
      "{#each rows as box}\n" +
      "  <p>{box.getSize()}</p>\n" +
      "{/each}\n";
    expect(reviewFiles({ "App.svelte": svelteAlias }).findings.filter((f) => f.rule === "missing-target-arg")).toEqual([]);
  });

  it("finishes on unicode alias patterns and regex defaults", () => {
    const script = "import * as THREE from 'three';\nconst mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());\n";
    const vue =
      "<script setup>\n" + script + "</script>\n<template>\n" +
      '  <Child v-slot="{ café }">{{ mesh.getWorldPosition() }}</Child>\n' +
      '  <Child v-slot="{ foo = /,/.source }">{{ mesh.getWorldPosition() }}</Child>\n' +
      "</template>\n";
    const started = performance.now();
    const findings = reviewFiles({ "App.vue": vue }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(performance.now() - started).toBeLessThan(3000);
    expect(findings.map((f) => f.line)).toEqual([6, 7]);
  });

  it("does not read a .with() member call as a with statement", () => {
    const source =
      "import * as THREE from 'three';\n" +
      "const n = [0].with(0, 2) / 2 /* renderer.outputEncoding = THREE.sRGBEncoding; */;\n";
    expect(reviewFiles({ "a.js": source }).findings.filter((f) => f.rule === "output-encoding")).toEqual([]);
  });

  it("keeps interpolations visible when markup text holds a URL", () => {
    const script = "import * as THREE from 'three';\nconst mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());\n";
    const vue =
      "<script setup>\n" + script + "</script>\n<template>\n" +
      "  <p>https://example.test {{ mesh.getWorldPosition() }}</p>\n" +
      "</template>\n";
    expect(reviewFiles({ "App.vue": vue }).findings.filter((f) => f.rule === "missing-target-arg").map((f) => f.line)).toEqual([6]);
    const svelte = "<script>\n" + script + "</script>\n<p>https://example.test {mesh.getWorldPosition()}</p>\n";
    expect(reviewFiles({ "App.svelte": svelte }).findings.filter((f) => f.rule === "missing-target-arg").map((f) => f.line)).toEqual([5]);
    const commented =
      "<script setup>\n" + script + "// mesh.getWorldPosition()\n</script>\n<template><p>ok</p></template>\n";
    expect(reviewFiles({ "App.vue": commented }).findings.filter((f) => f.rule === "missing-target-arg")).toEqual([]);
  });

  it("indexes catch bodies so many try/catch statements stay fast", () => {
    const source = "import * as THREE from 'three';\n" + "try { work(); } catch (error) {}\n".repeat(16000);
    const started = performance.now();
    const findings = reviewFiles({ "main.js": source }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(findings).toEqual([]);
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it("stays stack-safe on deeply nested template interpolations", () => {
    const source = "import * as THREE from 'three';\n" + "`${".repeat(4000);
    expect(() => reviewFiles({ "view.jsx": source })).not.toThrow();
    expect(reviewFiles({ "view.jsx": source }).findings.filter((f) => f.rule === "missing-target-arg")).toEqual([]);
  });

  it("skips a JavaScript comment between the assignment and a JSX start", () => {
    const source =
      "import * as THREE from 'three';\n" +
      "const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());\n" +
      "const ui = /* label */ <p>mesh.getWorldPosition()</p>;\n";
    expect(reviewFiles({ "ui.jsx": source }).findings.filter((f) => f.rule === "missing-target-arg")).toEqual([]);
    const relation = "import * as THREE from 'three';\nconst a = 1, b = 2;\nconst ok = a /* c */ < b;\n";
    expect(reviewFiles({ "rel.jsx": relation }).findings.filter((f) => f.rule === "missing-target-arg")).toEqual([]);
  });

  it("recovers from many unmatched delimiters in linear time", () => {
    const source = "import * as THREE from 'three';\n" + "[".repeat(60000) + ")".repeat(60000) + " / 2;";
    const started = performance.now();
    const stripped = stripComments(source);
    expect(stripped).toHaveLength(source.length);
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it("indexes var bindings by scope so sibling shadow declarations stay fast", () => {
    const run = (count: number): number => {
      const source =
        "import * as THREE from 'three';\nconst box = new THREE.Box3();\n" + "function fN() { var box; }\n".repeat(count);
      const started = performance.now();
      const findings = reviewFiles({ "main.js": source }).findings.filter((f) => f.rule === "missing-target-arg");
      expect(findings).toEqual([]);
      return performance.now() - started;
    };
    run(3600);
    const small = run(3600);
    const large = run(36000);
    // linear growth: ten times the input stays well under fifteen times the small run (a quadratic scan is ~100x)
    expect(large).toBeLessThan(Math.max(1500, small * 15));
  });

  it("keeps a class expression body an expression before a division slash", () => {
    const source =
      "import * as THREE from 'three';\n" +
      "const n = new class { valueOf() { return 2; } } / 2 /* renderer.outputEncoding = THREE.sRGBEncoding; */;\n";
    expect(reviewFiles({ "a.js": source }).findings.filter((f) => f.rule === "output-encoding")).toEqual([]);
  });

  it("shadows a script Box3 with a shorthand Vue slot binding", () => {
    const script = "import * as THREE from 'three';\nconst box = new THREE.Box3();\n";
    const vue =
      "<script setup>\n" + script + "</script>\n<template>\n" +
      '  <Child #default="{ box }">{{ box.getSize() }}</Child>\n' +
      "</template>\n";
    expect(reviewFiles({ "App.vue": vue }).findings.filter((f) => f.rule === "missing-target-arg")).toEqual([]);
  });

  it("skips literal braces inside Svelte template expressions", () => {
    const script = "import * as THREE from 'three';\nconst mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());\n";
    const callInString = "<script>\n" + script + "</script>\n<p>{\"}\" + mesh.getWorldPosition()}</p>\n";
    expect(reviewFiles({ "App.svelte": callInString }).findings.filter((f) => f.rule === "missing-target-arg").map((f) => f.line)).toEqual([5]);
    const textAfterBrace = "<script>\n" + script + "</script>\n<p>{\"{\"} mesh.getWorldPosition()</p>\n";
    expect(reviewFiles({ "App.svelte": textAfterBrace }).findings.filter((f) => f.rule === "missing-target-arg")).toEqual([]);
  });

  it("classifies slashes inside template interpolations", () => {
    const source =
      "import * as THREE from 'three';\n" +
      "const value = `${(() => { if (true) /mesh.getWorldPosition()/.test('x'); return ''; })()}`;\n";
    expect(reviewFiles({ "main.js": source }).findings.filter((f) => f.rule === "missing-target-arg")).toEqual([]);
  });

  it("bounds template binding pattern parsing for deep unfinished brackets", () => {
    const script = "import * as THREE from 'three';\n";
    const vue =
      "<script setup>\n" + script + "</script>\n<template>\n" +
      '  <Child v-slot="' + "[".repeat(8000) + '" />\n' +
      "</template>\n";
    expect(() => reviewFiles({ "App.vue": vue })).not.toThrow();
  });

  it("extracts Svelte template expressions in linear time", () => {
    const script = "import * as THREE from 'three';\n";
    const svelte = "<script>\n" + script + "</script>\n" + "{" + "(/[".repeat(32000);
    const started = performance.now();
    reviewFiles({ "App.svelte": svelte });
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it("blanks Svelte closing block markers before scanning regex literals", () => {
    const script = "import * as THREE from 'three';\nconst mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());\n";
    const ifBlock = "<script>\n" + script + "</script>\n{#if true}ok{/if}<p>{mesh.getWorldPosition()}</p>\n";
    expect(reviewFiles({ "App.svelte": ifBlock }).findings.filter((f) => f.rule === "missing-target-arg").map((f) => f.line)).toEqual([5]);
    const eachBlock = "<script>\n" + script + "</script>\n{#each [1] as n}ok{/each}<p>{mesh.getWorldPosition()}</p>\n";
    expect(reviewFiles({ "App.svelte": eachBlock }).findings.filter((f) => f.rule === "missing-target-arg").map((f) => f.line)).toEqual([5]);
  });

  it("keeps directive extraction to real opening-tag attributes", () => {
    const script = "import * as THREE from 'three';\nconst mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());\n";
    const vue =
      "<script setup>\n" + script + "</script>\n<template>\n" +
      '  <p>Use v-if="mesh.getWorldPosition()"</p>\n' +
      "</template>\n";
    expect(reviewFiles({ "App.vue": vue }).findings.filter((f) => f.rule === "missing-target-arg")).toEqual([]);
  });

  it("bounds JavaScript parameter destructuring patterns", () => {
    const source =
      "import * as THREE from 'three';\n" +
      "function read(" + "[".repeat(8000) + "box" + "]".repeat(8000) + ") {}\n";
    const result = review({ path: project({}), overrides: { "main.js": source }, three: THREE_DIR });
    expect(result.findings.filter((f) => f.rule === "missing-target-arg")).toEqual([]);
  });

  it("deduplicates many template aliases without scanning binding history", () => {
    const script = "import * as THREE from 'three';\nconst box = new THREE.Box3();\n";
    const vue =
      "<script setup>\n" + script + "</script>\n<template>\n" +
      '<C #default="{box}">{ ok }</C>\n'.repeat(32000) +
      "</template>\n";
    const started = performance.now();
    const findings = reviewFiles({ "App.vue": vue }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(findings).toEqual([]);
    // 32,000 aliases: CI runners take about 3.2 s; keep a wide margin while still
    // catching a regression that scans binding history for every alias.
    expect(performance.now() - started).toBeLessThan(10000);
  });

  it("hoists an initializer-free var shadow over an earlier optional read", () => {
    const source =
      "import * as THREE from 'three';\n" +
      "const box = new THREE.Box3();\n" +
      "function read() { return box?.getSize(); var box; }\n" +
      "read();\n";
    expect(reviewFiles({ "main.js": source }).findings.filter((f) => f.rule === "missing-target-arg")).toEqual([]);
  });

  it("keeps an assignment right-hand side active across a line break", () => {
    const source = "import * as THREE from 'three';\nconst box = new THREE.Box3();\nbox =\nbox.getSize();\n";
    expect(reviewFiles({ "main.js": source }).findings.filter((f) => f.rule === "missing-target-arg").map((f) => f.line)).toEqual([4]);
  });

  it("keeps Vue template interpolations out of static attributes", () => {
    const script = "import * as THREE from 'three';\nconst mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());\n";
    const vue =
      "<script setup>\n" + script + "</script>\n<template>\n" +
      '  <p title="{{ mesh.getWorldPosition() }}">ok</p>\n' +
      "  <p>{{ mesh.getWorldPosition() }}</p>\n" +
      "</template>\n";
    expect(reviewFiles({ "App.vue": vue }).findings.filter((f) => f.rule === "missing-target-arg").map((f) => f.line)).toEqual([7]);
  });

  it("bounds recursion when scanning unbraced control statements", () => {
    const source = "import * as THREE from 'three';\n" + "for (;;) " + "if (true) ".repeat(8000);
    expect(() => review({ path: project({}), overrides: { "main.js": source }, three: THREE_DIR })).not.toThrow();
  });

  it("ignores deferred writes when a logical assignment keeps the earlier value", () => {
    const plain =
      "import * as THREE from 'three';\n" +
      "let box = { getSize: () => 1 };\n" +
      "function reset() { box = new THREE.Box3(); }\n" +
      "box ??= new THREE.Box3();\n" +
      "box.getSize();\n";
    expect(reviewFiles({ "main.js": plain }).findings.filter((f) => f.rule === "missing-target-arg")).toEqual([]);
    const real =
      "import * as THREE from 'three';\n" +
      "let box = new THREE.Box3();\n" +
      "function reset() { box = { getSize: () => 1 }; }\n" +
      "box ??= new THREE.Box3();\n" +
      "box.getSize();\n";
    expect(reviewFiles({ "main.js": real }).findings.filter((f) => f.rule === "missing-target-arg").map((f) => f.line)).toEqual([5]);
  });

  it("skips comments inside JSX attribute expressions", () => {
    const source =
      "import * as THREE from 'three';\n" +
      "const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());\n" +
      "const ui = <p title={/* hint */ 1}>mesh.getWorldPosition()</p>;\n";
    expect(reviewFiles({ "ui.jsx": source }).findings.filter((f) => f.rule === "missing-target-arg")).toEqual([]);
  });

  it("locates Vue directives in a tag whose earlier attribute holds a less-than sign", () => {
    const script =
      "import * as THREE from 'three';\n" +
      "const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());\n" +
      "const x = 2;\n";
    const vue =
      "<script setup>\n" + script + "</script>\n<template>\n" +
      '  <p v-if="x < 3" :title="mesh.getWorldPosition()">ok</p>\n' +
      "</template>\n";
    expect(reviewFiles({ "App.vue": vue }).findings.filter((f) => f.rule === "missing-target-arg").map((f) => f.line)).toEqual([7]);
  });

  it("indexes prior logical-assignment values by scope and execution context", () => {
    let body = "let box = new THREE.Box3();\n";
    for (let i = 0; i < 32000; i++) body += "box ??= null;\n";
    const started = performance.now();
    expect(hits(body)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it("indexes containing Vue tags for many directives in one tag", () => {
    let attrs = "";
    for (let i = 0; i < 16000; i++) attrs += ` :p${i}="1"`;
    const vue =
      "<script setup>\n" + head + "const x = 2;\n" + "</script>\n<template>\n" +
      `  <div${attrs}>ok</div>\n` +
      "</template>\n";
    const started = performance.now();
    expect(reviewFiles({ "App.vue": vue }).findings.filter((f) => f.rule === "missing-target-arg")).toEqual([]);
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it("does not treat rendered text after a nested template in a JSX attribute as code", () => {
    const rendered =
      head + "const ui = <p title={`${`}`}`}>mesh.getWorldPosition()</p>;\n";
    expect(reviewFiles({ "ui.jsx": rendered }).findings.filter((f) => f.rule === "missing-target-arg")).toEqual([]);
    const live = head + "const ui = <p title={`${`${mesh.getWorldPosition()}`}`}>x</p>;\n";
    expect(reviewFiles({ "ui.jsx": live }).findings.filter((f) => f.rule === "missing-target-arg").map((f) => f.line)).toEqual([3]);
  });

  it("ends Svelte each-alias scopes before the else branch", () => {
    const script = "import * as THREE from 'three';\nconst box = new THREE.Box3();\nconst items = [];\n";
    const svelte =
      "<script>\n" + script + "</script>\n" + "{#each items as box}{box.getSize()}{:else}{box.getSize()}{/each}\n";
    const findings = reviewFiles({ "App.svelte": svelte }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(findings.map((f) => f.line)).toEqual([6]);
    const nested =
      "<script>\n" + script + "</script>\n" +
      "{#each items as box}{#if x}{box.getSize()}{:else}{box.getSize()}{/if}{/each}\n";
    expect(reviewFiles({ "App.svelte": nested }).findings.filter((f) => f.rule === "missing-target-arg")).toEqual([]);
  });

  it("uses JavaScript identifier boundaries for control keywords", () => {
    const source =
      "import * as THREE from 'three';\n" +
      "function $if() { return 4; }\n" +
      "const n = $if() / 2 /* renderer.outputEncoding = THREE.sRGBEncoding; */;\n";
    const findings = reviewFiles({ "main.js": source }).findings.filter((f) => f.rule === "output-encoding");
    expect(findings).toEqual([]);
  });

  it("reuses statement endpoints for nested unbraced loops", () => {
    const source = "import * as THREE from 'three';\n" + "for (;;) ".repeat(8000);
    const started = performance.now();
    expect(reviewFiles({ "main.js": source }).findings.filter((f) => f.rule === "missing-target-arg")).toEqual([]);
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it("computes assignment endpoints once for long chained assignments", () => {
    const source =
      "import * as THREE from 'three';\nlet box = new THREE.Box3();\n" + "box = ".repeat(16000) + "box;\n";
    const started = performance.now();
    expect(reviewFiles({ "main.js": source }).findings.filter((f) => f.rule === "missing-target-arg")).toEqual([]);
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it("skips comments when identifying function-expression bodies", () => {
    const source =
      "import * as THREE from 'three';\n" +
      "const n = new function /* scalar */ Value() { this.valueOf = () => 4; } / 2 /* renderer.outputEncoding = THREE.sRGBEncoding; */;\n";
    expect(reviewFiles({ "main.js": source }).findings.filter((f) => f.rule === "output-encoding")).toEqual([]);
  });

  it("follows Box3 chains after closing grouping parentheses", () => {
    expect(hits("const box = (new THREE.Box3()).makeEmpty();\nbox.getSize();\n").map((f) => f.line)).toEqual([4]);
  });

  it("preserves a parameter value across an initializer-free var redeclaration", () => {
    expect(hits("function read(box = new THREE.Box3()) { var box; return box.getSize(); }\nread();\n").map((f) => f.line)).toEqual([3]);
  });

  it("treats this in a nested function parameter default as function-owned", () => {
    const source =
      "import * as THREE from 'three';\n" +
      "class B { box = new THREE.Box3(); read() { function f(v = this.box.getSize()) { return v; } return f.call({ box: { getSize: () => 1 } }); } }\n" +
      "new B().read();\n";
    expect(reviewFiles({ "main.ts": source }).findings.filter((f) => f.rule === "missing-target-arg")).toEqual([]);
  });

  it("keeps the v-for source expression outside the alias scope", () => {
    const script = "import * as THREE from 'three';\nconst box = new THREE.Box3();\n";
    const vue =
      "<script setup>\n" + script + "</script>\n<template>\n" +
      '  <p v-for="box in [box.getSize()]">{{ box.getSize() }}</p>\n' +
      "</template>\n";
    expect(reviewFiles({ "App.vue": vue }).findings.filter((f) => f.rule === "missing-target-arg").map((f) => f.line)).toEqual([6]);
  });

  it("caches Vue element ends for many nested slot aliases", () => {
    const script = "import * as THREE from 'three';\nconst box = new THREE.Box3();\n";
    const vue =
      "<script setup>\n" + script + "</script>\n<template>\n" +
      '<C #default="{box}">'.repeat(8000) + "{ ok }" + "</C>".repeat(8000) +
      "\n</template>\n";
    const started = performance.now();
    const findings = reviewFiles({ "App.vue": vue }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(findings).toEqual([]);
    expect(performance.now() - started).toBeLessThan(5000);
  });

  it("treats method and constructor parameter defaults as deferred reads", () => {
    const method =
      "import * as THREE from 'three';\n" +
      "class B { size(v = this.box.getSize()) {} box = new THREE.Box3(); }\n" +
      "new B().size();\n";
    expect(reviewFiles({ "main.js": method }).findings.filter((f) => f.rule === "missing-target-arg").map((f) => f.line)).toEqual([2]);
    const ctor =
      "import * as THREE from 'three';\n" +
      "class B { constructor(v = this.box.getSize()) {} box = new THREE.Box3(); }\n" +
      "new B();\n";
    expect(reviewFiles({ "main.js": ctor }).findings.filter((f) => f.rule === "missing-target-arg").map((f) => f.line)).toEqual([2]);
  });

  it("caches nested JSX tag endpoints across attribute expressions", () => {
    const depth = 12000;
    const source =
      "import * as THREE from 'three';\n" +
      "const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());\n" +
      "export function App() {\n" +
      "  return " + "<C x={".repeat(depth) + "<C/>" + "}/>".repeat(depth) + ";\n" +
      "}\n";
    const started = performance.now();
    const findings = reviewFiles({ "App.jsx": source }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(findings).toEqual([]);
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it("applies Vue v-for aliases to attributes written before the directive", () => {
    const script = "import * as THREE from 'three';\nconst box = new THREE.Box3();\nconst items = [{ getSize: () => 1 }];\n";
    const vue =
      "<script setup>\n" + script + "</script>\n<template>\n" +
      '  <p :title="box.getSize()" v-for="box in items" />\n' +
      "</template>\n";
    expect(reviewFiles({ "App.vue": vue }).findings.filter((f) => f.rule === "missing-target-arg")).toEqual([]);
  });

  it("ignores script tags inside HTML comments", () => {
    const source =
      "<!doctype html>\n" +
      "<!-- <script>mesh.getWorldPosition()</script> -->\n" +
      '<script type="module">\n' +
      "import * as THREE from 'three';\n" +
      "const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());\n" +
      "mesh.getWorldPosition();\n" +
      "</script>\n";
    expect(reviewFiles({ "index.html": source }).findings.filter((f) => f.rule === "missing-target-arg").map((f) => f.line)).toEqual([6]);
  });

  it("does not track a Box3 discarded by a grouped sequence initializer", () => {
    const body = "const box = (new THREE.Box3(), { getSize: () => 1 });\nbox.getSize();\n";
    expect(hits(body)).toEqual([]);
  });

  it("keeps the Svelte each collection expression outside the alias scope", () => {
    const script = "import * as THREE from 'three';\nconst box = new THREE.Box3();\nconst items = [];\n";
    const svelte =
      "<script>\n" + script + "</script>\n" + "{#each [box.getSize()] as box}{box.getSize()}{/each}\n";
    const findings = reviewFiles({ "App.svelte": svelte }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(findings.map((f) => f.line)).toEqual([6]);
    const key =
      "<script>\n" + script + "</script>\n" + "{#each items as box (box.getSize())}{box.getSize()}{/each}\n";
    expect(reviewFiles({ "App.svelte": key }).findings.filter((f) => f.rule === "missing-target-arg")).toEqual([]);
  });

  it("ends unbraced loop scopes at compound statement bodies", () => {
    const loopHead = "import * as THREE from 'three';\nconst box = new THREE.Box3();\n";
    const loopHits = (body: string) =>
      reviewFiles({ "main.js": loopHead + body }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(loopHits("for (const box of []) switch (0) {} box.getSize();\n").map((f) => f.line)).toEqual([3]);
    expect(loopHits("for (const box of []) try {} catch {} box.getSize();\n").map((f) => f.line)).toEqual([3]);
    expect(loopHits("for (const box of []) label: {} box.getSize();\n").map((f) => f.line)).toEqual([3]);
  });

  it("indexes parameter ownership before checking var redeclarations", () => {
    let body = "const box = new THREE.Box3();\n";
    for (let i = 0; i < 16000; i++) body += `function f${i}(box) { var box; }\n`;
    const started = performance.now();
    expect(hits(body)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it("keeps a class heritage call from hiding division after a class expression", () => {
    const source =
      "import * as THREE from 'three';\n" +
      "function base() { return Object; }\n" +
      "const n = new class extends base() { valueOf() { return 4; } } / 2 /* renderer.outputEncoding = THREE.sRGBEncoding; */;\n";
    expect(reviewFiles({ "main.js": source }).findings.filter((f) => f.rule === "output-encoding")).toEqual([]);
  });

  it("uses the async modifier token width when classifying function expressions", () => {
    const source =
      "import * as THREE from 'three';\n" +
      "const n = async function f() {} / 2 /* renderer.outputEncoding = THREE.sRGBEncoding; */;\n";
    expect(reviewFiles({ "main.js": source }).findings.filter((f) => f.rule === "output-encoding")).toEqual([]);
  });

  it("scopes a named function expression over its parameter defaults", () => {
    expect(hits("const box = new THREE.Box3();\nconst read = function box(v = box.getSize?.()) { return v; };\nread();\n")).toEqual([]);
    expect(
      hits("const box = new THREE.Box3();\nconst read = function other(v = box.getSize?.()) { return v; };\nread();\n").map(
        (f) => f.line,
      ),
    ).toEqual([4]);
  });

  it("defers destructuring assignment writes until the right-hand side finishes", () => {
    expect(hits("let box = new THREE.Box3();\n({ box } = { box: box.getSize() });\n").map((f) => f.line)).toEqual([4]);
    expect(hits("let box = new THREE.Box3();\n[box] = [box.getSize()];\n").map((f) => f.line)).toEqual([4]);
  });

  it("indexes Svelte each-block ends before registering aliases", () => {
    const script = "import * as THREE from 'three';\nconst box = new THREE.Box3();\nconst items = [];\n";
    const depth = 8000;
    const svelte =
      "<script>\n" + script + "</script>\n" + "{#each items as box}".repeat(depth) + "{/each}".repeat(depth) + "\n";
    const started = performance.now();
    const findings = reviewFiles({ "App.svelte": svelte }).findings.filter((f) => f.rule === "missing-target-arg");
    expect(findings).toEqual([]);
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it("reuses parsed signatures when classifying nested function bodies", () => {
    const source =
      "import * as THREE from 'three';\n" + "function f(x = ".repeat(8000) + "0" + ") {}".repeat(8000) + "\n";
    const started = performance.now();
    expect(reviewFiles({ "main.js": source }).findings.filter((f) => f.rule === "missing-target-arg")).toEqual([]);
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it("keeps v-pre content out of executable Vue ranges", () => {
    const script = "import * as THREE from 'three';\nconst box = new THREE.Box3();\n";
    const vue =
      "<script setup>\n" + script + "</script>\n<template>\n" +
      "<p v-pre>{{ box.getSize() }}</p>\n" +
      '<p v-pre><span :title="box.getSize()">{{ box.getSize() }}</span></p>\n' +
      "</template>\n";
    expect(reviewFiles({ "App.vue": vue }).findings.filter((f) => f.rule === "missing-target-arg")).toEqual([]);
  });

  it("resolves catch-var initializers against the catch binding", () => {
    expect(
      hits("var box = { getSize: () => 1 };\ntry { throw null; } catch (box) { var box = new THREE.Box3(); }\nbox.getSize();\n"),
    ).toEqual([]);
  });

  it("preserves Box3 provenance for Box3-valued &&= assignments", () => {
    expect(hits("let box = new THREE.Box3();\nbox &&= new THREE.Box3();\nbox.getSize();\n").map((f) => f.line)).toEqual([5]);
    expect(hits("let box = new THREE.Box3();\nbox &&= null;\nbox.getSize();\n")).toEqual([]);
  });

  it("keeps slot-prop aliases out of component attribute scopes", () => {
    const script = "import * as THREE from 'three';\nconst box = new THREE.Box3();\n";
    const vue =
      "<script setup>\n" + script + "</script>\n<template>\n" +
      '<Child :title="box.getSize()" v-slot="{ box }">{{ box.getSize() }}</Child>\n' +
      "</template>\n";
    expect(reviewFiles({ "App.vue": vue }).findings.filter((f) => f.rule === "missing-target-arg").map((f) => f.line)).toEqual([6]);
    const template =
      "<script setup>\n" + script + "</script>\n<template>\n" +
      '<Child><template #default="{ box }"><span :title="box.getSize()">{{ box.getSize() }}</span></template></Child>\n' +
      "</template>\n";
    expect(reviewFiles({ "App.vue": template }).findings.filter((f) => f.rule === "missing-target-arg")).toEqual([]);
  });

});

describe("shader-uniform-assign right-hand sides", () => {
  const head = "import * as THREE from 'three';\nconst clock = new THREE.Clock();\nconst mouse = { x: 0, y: 0 };\nconst shared = { value: 0 };\nconst m = new THREE.ShaderMaterial({ uniforms: { uTime: { value: 0 }, uMouse: { value: new THREE.Vector2() }, uColor: { value: new THREE.Color(0xff0000) }, uTex: new THREE.Uniform(null), uPlain: { value: 1 } } });\n";
  const hits = (body: string) => reviewFiles({ "main.js": head + body }).findings.filter((f) => f.rule === "shader-uniform-assign");

  it("reports a variable, a member read, a hex number and an object that is not a uniform", () => {
    const found = hits("function tick(t) {\n  m.uniforms.uTime = t;\n  m.uniforms.uTime = clock.elapsedTime;\n  m.uniforms.uMouse = mouse;\n  m.uniforms.uColor = 0xff0000;\n  m.uniforms['uTime'] = t * 0.001;\n}\n");
    expect(found.map((f) => f.line)).toEqual([7, 8, 9, 10, 11]);
    expect(found[1]?.fix).toBe("material.uniforms.uTime.value = clock.elapsedTime;");
  });

  it("stays quiet for uniform objects, undeclared names and correct writes", () => {
    const body = [
      "const copy = shared;",
      "function tick(t, other) {",
      "  m.uniforms.uTime = { value: t };",
      "  m.uniforms.uTime = new THREE.Uniform(t);",
      "  m.uniforms.uTime = shared;",
      "  m.uniforms.uTime = copy;",
      "  m.uniforms.uTime = other.uniforms.uTime;",
      "  m.uniforms.uTex = other.uTex;",
      "  m.uniforms.uTime = THREE.UniformsUtils.clone(base);",
      "  m.uniforms.uTime.value = t;",
      "  m.uniforms.uUnknown = t;",
      "}",
    ].join("\n");
    expect(hits(body)).toEqual([]);
  });
});

describe("scoring", () => {
  it("is monotonic and bounded", () => {
    expect(penaltyOf("error", 1)).toBeLessThan(penaltyOf("error", 3));
    expect(penaltyOf("error", 50)).toBe(penaltyOf("error", 5));
    expect(score([]).total).toBe(100);
    expect(gradeOf(100)).toBe("A+");
    expect(gradeOf(40)).toBe("F");
  });
  it("strips comments but keeps offsets", () => {
    const s = "a // x\nb /* y\nz */ c";
    expect(stripComments(s)).toHaveLength(s.length);
    expect(stripComments(s)).not.toContain("x");
  });
});

describe("no false alarms on three's own addons", () => {
  it("finds no unknown symbols across examples/jsm", async () => {
    const { review } = await import("../src/review/review.js");
    const r = review({ path: "node_modules/three/examples/jsm" });
    expect(r.threeFiles).toBeGreaterThan(100);
    expect(r.findings.filter((f) => f.rule === "unknown-symbol")).toEqual([]);
  });
});

describe("html scripts", () => {
  it("reads a module script whose end tag has other capitals or a space", () => {
    const r = reviewFiles({ "index.html": `<script type="module">import * as THREE from 'three';</SCRIPT >` });
    expect(ids(r)).toContain("importmap-missing");
  });
});
