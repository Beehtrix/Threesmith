import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { migratePlan } from "../src/migrate/migrate.js";
import { formatCompact } from "../src/review/compact.js";
import { formatText } from "../src/review/format.js";
import { closeOf, stringEnd } from "../src/review/parse.js";
import { review, reviewAsync } from "../src/review/review.js";
import { collect, isVendoredThree, makeSourceFile, stripComments } from "../src/review/source.js";
import { ids, project, reviewFiles, THREE_DIR } from "./helpers.js";

const T = "import * as THREE from 'three';\n";
const APP = `${T}const renderer = new THREE.WebGLRenderer({ canvas: document.querySelector('#c') });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
const scene = new THREE.Scene(); const camera = new THREE.PerspectiveCamera(60, 2, 0.1, 50);
addEventListener('resize', () => { camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix(); renderer.setSize(innerWidth, innerHeight); });
renderer.setAnimationLoop(() => renderer.render(scene, camera));
const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial()); scene.add(mesh);
`;

/** A package folder that looks like three at `version` (enough for findThree; no API index is built from it). */
function fakeThree(dir: string, version: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "three", version }));
}

describe("vendored three is not the project's code", () => {
  const build = readFileSync(join(THREE_DIR, "build", "three.module.js"), "utf8");
  const orbit = readFileSync(join(THREE_DIR, "examples", "jsm", "controls", "OrbitControls.js"), "utf8");

  it("knows a build and an addon, and leaves project code alone", () => {
    expect(isVendoredThree(build)).toBe(true);
    expect(isVendoredThree(orbit)).toBe(true);
    expect(isVendoredThree(APP)).toBe(false);
  });

  it("skips copies in libs/ and says so", () => {
    const dir = project({ "js/main.js": APP, "libs/three.module.js": build, "libs/OrbitControls.js": orbit });
    const r = review({ path: dir, three: THREE_DIR });
    expect(r.vendored?.sort()).toEqual(["libs/OrbitControls.js", "libs/three.module.js"]);
    expect(r.threeFiles).toBe(1);
    expect(r.findings).toEqual([]);
    expect(r.score).toBe(100);
    expect(formatText(r)).toContain("skipped 2 vendored three file(s)");
    expect(formatCompact(r)).toContain("skipped 2 vendored three file(s)");
  });

  it("still reviews a vendored file that is named on purpose, and three's own folders", () => {
    const dir = project({ "libs/OrbitControls.js": orbit });
    expect(collect(join(dir, "libs", "OrbitControls.js")).files).toHaveLength(1);
    expect(collect(join(THREE_DIR, "examples", "jsm", "controls")).vendored).toEqual([]);
  });
});

describe("a monorepo with several three releases", () => {
  it("checks each package against its own three", () => {
    const old = `${T}const r = new THREE.WebGLRenderer(); r.outputEncoding = THREE.sRGBEncoding;\n`;
    const dir = project({ "package.json": "{}", "packages/old/src/a.js": old, "packages/new/src/a.js": old });
    cpSync(THREE_DIR, join(dir, "node_modules", "three"), { recursive: true, filter: (src) => !/[\\/]three[\\/](?:examples[\\/](?:jsm[\\/]libs|fonts|screenshots)|docs)/.test(src) });
    fakeThree(join(dir, "packages", "old", "node_modules", "three"), "0.150.0");
    const r = review({ path: dir });
    expect(r.installs?.map((i) => `${i.dir} r${i.release} ${i.threeFiles}`)).toEqual([". r187 1", "packages/old r150 1"].map((x) => x.replace("r187", `r${r.three!.release}`)));
    // outputEncoding was replaced in r152: an error where three is newer, nothing yet in the r150 package
    const enc = r.findings.filter((f) => f.rule === "output-encoding").map((f) => f.file);
    expect(enc).toEqual(["packages/new/src/a.js"]);
    expect(formatText(r)).toContain("three per package:");
  });

  it("a project with one three reads as before", () => {
    const r = reviewFiles({ "a.js": APP });
    expect(r.installs).toBeUndefined();
    expect(r.vendored).toBeUndefined();
  });
});

describe("comments, strings and regular expressions", () => {
  it("a quote or backtick in a regular expression does not hide the rest of the line", () => {
    const r = reviewFiles({ "a.js": `${APP}const re = /"/g; const url = "http://x"; const g2 = new THREE.Geometry(); // after\n` });
    expect(ids(r)).toContain("geometry-class");
    const s = stripComments("const re = /`/; /* THREE.Geometry */ const s = 1; // x\n");
    expect(s).not.toContain("THREE.Geometry");
    expect(s).toContain("const s = 1;");
    expect(s).not.toContain("// x");
  });

  it("keeps // inside a regular expression and a division is not one", () => {
    expect(stripComments("const u = s.replace(/https?:\\/\\//, ''); // c")).toBe("const u = s.replace(/https?:\\/\\//, '');     ");
    expect(stripComments("const a = b / c; // d / e\nconst f = g / h;")).toBe("const a = b / c;         \nconst f = g / h;");
    expect(stripComments("x = <b>a</b>; // c")).toBe("x = <b>a</b>;     ");
  });

  it("keeps the length and the lines of the text", () => {
    const src = "a /* x\ny */ b // c\n`t ${ `in ${1}` } // not a comment`; /re[/]\"/.test(s); 'q' // z";
    const out = stripComments(src);
    expect(out.length).toBe(src.length);
    expect(out.split("\n").length).toBe(src.split("\n").length);
    expect(out).toContain("// not a comment");
    expect(out.endsWith("    ")).toBe(true);
  });

  it("nested templates are read without recursion", () => {
    const deep = "`${".repeat(50_000);
    expect(stripComments(deep).length).toBe(deep.length);
    expect(stringEnd(deep, 0)).toBe(deep.length);
  });

  it("an API name in a quoted sentence is text, in code it is a finding", () => {
    const quiet = reviewFiles({ "a.js": `${APP}console.log("use new THREE.Geometry() no more"); const help = "renderer.outputEncoding = THREE.sRGBEncoding";\n` });
    expect(ids(quiet)).toEqual([]);
    const fire = reviewFiles({ "a.js": `${APP}const g = new THREE.Geometry(); import('three/examples/js/controls/OrbitControls.js');\n` });
    expect(ids(fire)).toEqual(expect.arrayContaining(["geometry-class", "examples-js"]));
  });

  it("geometry.vertices on the file's own data object is not three's Geometry", () => {
    const quiet = reviewFiles({ "a.js": `${APP}const geometry = { vertices: [1, 2, 3], faces: [] };\nconsole.log(geometry.vertices.length);\n` });
    expect(ids(quiet)).not.toContain("geometry-vertices");
    const fire = reviewFiles({ "a.js": `${APP}const geometry = new THREE.BoxGeometry();\nconsole.log(geometry.vertices.length);\n` });
    expect(ids(fire)).toContain("geometry-vertices");
  });
});

describe("rules", () => {
  it("rotation-degrees is quiet when the degrees are converted on the spot", () => {
    const quiet = reviewFiles({
      "a.js": `${APP}mesh.rotation.y = 90 * Math.PI / 180;\nmesh.rotation.y = 180 * (Math.PI / 180);\nmesh.rotation.z = 45 * DEG2RAD;\nmesh.rotation.x = 360 / 8;\nmesh.rotation.set(0, 90 * Math.PI / 180, 0);\nmesh.rotateX(90 * DEG);\n`,
    });
    expect(ids(quiet)).not.toContain("rotation-degrees");
    const fire = reviewFiles({ "a.js": `${APP}mesh.rotation.y = 90;\nmesh.rotation.set(0, 180, 0);\nmesh.rotateX(-90);\n` });
    expect(fire.findings.filter((f) => f.rule === "rotation-degrees")).toHaveLength(3);
  });

  it("no-resize-handling sees a ResizeObserver in a file that does not import three", () => {
    const app = APP.replace(/addEventListener\('resize'[^\n]*\n/, "");
    expect(ids(reviewFiles({ "main.js": app }))).toContain("no-resize-handling");
    const r = reviewFiles({ "main.js": app, "fit.js": "export function fit(el, cb) { new ResizeObserver(() => cb(el.clientWidth, el.clientHeight)).observe(el); }\n" });
    expect(ids(r)).not.toContain("no-resize-handling");
  });

  it("no-dispose sees a dispose helper in a file that does not import three", () => {
    const app = `${APP}scene.remove(mesh);\n`;
    expect(ids(reviewFiles({ "main.js": app }))).toContain("no-dispose");
    expect(ids(reviewFiles({ "main.js": app, "free.js": "export const free = (o) => { o.geometry.dispose(); o.material.dispose(); };\n" }))).not.toContain("no-dispose");
  });
});

describe("time", () => {
  it("closeOf answers the same with and without its memory", () => {
    const text = `${"x".repeat(3000)}f({ a: [1, (2)], b: "}" , c: \`\${ {d: 1} }\` }) ] ({ [`;
    const open = text.indexOf("(");
    expect(closeOf(text, open)).toBe(text.indexOf(") ]"));
    expect(closeOf(text, open + 1)).toBe(text.indexOf(") ]") - 1);
    expect(closeOf(text, open)).toBe(text.indexOf(") ]"));
    expect(closeOf(text, text.lastIndexOf("("))).toBe(-1);
    expect(closeOf(text, text.lastIndexOf("{"))).toBe(-1);
    expect(closeOf(text, text.indexOf("[1"))).toBe(text.indexOf("]"));
  });

  it("200 KB of repeated shader-like text is reviewed in seconds, not minutes", () => {
    const cases = ["uniforms:{", "uniforms:{a:{value:1},", "const m=new THREE.ShaderMaterial({uniforms:{uTime:{value:0}},vertexShader:vs,fragmentShader:fs});", "`${", "((((", "{{{{", "useFrame(()=>{", "function animate(){"];
    for (const tok of cases) {
      const t0 = Date.now();
      const r = reviewFiles({ "a.js": T + tok.repeat(Math.ceil(200_000 / tok.length)) + "\n" });
      expect(r.threeFiles).toBe(1);
      expect(Date.now() - t0, tok).toBeLessThan(8000);
    }
  }, 60_000);

  it("a migration plan over many files does not read the whole project once per file", () => {
    const files: Record<string, string> = { "package.json": "{}" };
    const body = (i: number) =>
      `import { Scene, PerspectiveCamera, WebGLRenderer, Mesh, BoxGeometry, MeshStandardMaterial, Vector3 } from 'three';\nexport class App${i} {\n${Array.from({ length: 24 }, (_, k) => `  step${k}(v: Vector3) { this.mesh.position.copy(v).multiplyScalar(${k}); this.renderer.render(this.scene, this.camera); }`).join("\n")}\n  scene = new Scene(); camera = new PerspectiveCamera(45, 1, 0.1, 100); renderer = new WebGLRenderer(); mesh = new Mesh(new BoxGeometry(), new MeshStandardMaterial());\n}\n`;
    for (let i = 0; i < 1000; i++) files[`src/m${i % 10}/App${i}.ts`] = body(i);
    const dir = project(files);
    const t0 = Date.now();
    const plan = migratePlan({ path: dir, from: "r150", three: THREE_DIR });
    expect(plan.filesScanned).toBe(1000);
    expect(Date.now() - t0).toBeLessThan(12_000);
  }, 60_000);

  it("reviewAsync gives the same result and pauses between rules", async () => {
    const dir = project({ "a.js": `${APP}mesh.rotation.y = 90;\n` });
    let pauses = 0;
    const a = await reviewAsync({ path: dir, three: THREE_DIR }, async () => void pauses++);
    expect(a).toEqual(review({ path: dir, three: THREE_DIR }));
    expect(pauses).toBeGreaterThan(20);
  });
});

describe("makeSourceFile", () => {
  it("notes prose strings only for script files", () => {
    expect(makeSourceFile("a.js", 'f("a b"); g("ab");').prose).toEqual([3, 6]);
    expect(makeSourceFile("a.html", '<p class="a b">').prose).toBeUndefined();
  });
});
