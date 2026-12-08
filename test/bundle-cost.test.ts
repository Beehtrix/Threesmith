import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { rolldown } from "rolldown";
import { buildCheck, formatBuild } from "../src/check/build.js";
import { blankStrings, formatImportCost, importCost, threeParts } from "../src/check/bundle-cost.js";
import { project, THREE_DIR } from "./helpers.js";
import { CAN_SYMLINK } from "./model-helpers.js";

function withThree(files: Record<string, string>): string {
  const dir = project(files);
  mkdirSync(join(dir, "node_modules"), { recursive: true });
  symlinkSync(THREE_DIR, join(dir, "node_modules", "three"), "dir");
  return dir;
}

describe("import cost of three, from the source", () => {
  it.skipIf(!CAN_SYMLINK)("lists the addons with their size and where they are imported", () => {
    const dir = withThree({
      "src/main.js": `import { Scene } from 'three';\nimport { OrbitControls } from 'three/addons/controls/OrbitControls.js';\nimport { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';\n// import { X } from 'three/addons/nope.js';\n`,
      "src/other.js": `import { OrbitControls } from 'three/addons/controls/OrbitControls.js';\nconst { EffectComposer } = await import('three/addons/postprocessing/EffectComposer.js');\n`,
    });
    const c = importCost(dir);
    expect(c.issues).toEqual([]);
    expect(c.entries).toEqual([{ spec: "three", at: "src/main.js:1", files: 1 }]);
    const orbit = c.addons.find((a) => a.name === "controls/OrbitControls.js")!;
    expect(orbit).toMatchObject({ at: "src/main.js:2", importers: 2, files: 1 });
    expect(orbit.sourceKb).toBeGreaterThan(20);
    const gltf = c.addons.find((a) => a.name === "loaders/GLTFLoader.js")!;
    // GLTFLoader imports BufferGeometryUtils (and more): its cost counts them
    expect(gltf.files).toBeGreaterThan(1);
    expect(c.addons.map((a) => a.name)).toContain("postprocessing/EffectComposer.js");
    expect(c.addons.map((a) => a.name).join(" ")).not.toContain("nope");
    // the largest first
    expect(c.addons.map((a) => a.sourceKb)).toEqual([...c.addons.map((a) => a.sourceKb)].sort((a, b) => b - a));
    expect(formatImportCost(c).join("\n")).toMatch(/addons imported .*loaders\/GLTFLoader\.js [\d.]+ KB in \d+ files \(src\/main\.js:3\)/);
  });

  it.skipIf(!CAN_SYMLINK)("flags a namespace that escapes, with file:line, and stays quiet for static members", () => {
    const dir = withThree({
      "src/ok.js": `import * as THREE from 'three';\nconst m = new THREE.Mesh();\nconsole.log('THREE is loaded', "THREE");\nconst o = { THREE: 1 };\nconst t = \`THREE \${1}\`;\n`,
      "src/bad.js": `import * as THREE from 'three';\nconst m = new THREE.Mesh();\nwindow.THREE = THREE;\nconst K = THREE[name];\n`,
    });
    const c = importCost(dir);
    const esc = c.issues.filter((i) => i.kind === "three-namespace-escapes");
    expect(esc).toHaveLength(1);
    expect(esc[0]!.at).toBe("src/bad.js:3");
    expect(esc[0]!.message).toMatch(/THREE as a value is used 2 time\(s\).*nothing is tree-shaken \(\d+ KB of source\)/);
    expect(esc[0]!.fix).toContain("named imports");
    expect(c.namespaces).toEqual(expect.arrayContaining([{ at: "src/ok.js:1", name: "THREE", escapes: 0 }, { at: "src/bad.js:1", name: "THREE", escapes: 2 }]));
    expect(formatImportCost(c).join("\n")).toContain("1 `import * as THREE` file(s) use only static members");
  });

  it.skipIf(!CAN_SYMLINK)("is right about tree-shaking: the escaping namespace bundles more (measured with rolldown)", async () => {
    const dir = withThree({
      "a.js": `import * as THREE from 'three';\nconsole.log(new THREE.Vector3(1, 2, 3).length());\n`,
      "b.js": `import * as THREE from 'three';\nglobalThis.T = THREE;\nconsole.log(new THREE.Vector3(1, 2, 3).length());\n`,
    });
    const size = async (entry: string) => {
      const b = await rolldown({ input: join(dir, entry), logLevel: "silent" });
      const { output } = await b.generate({ format: "esm" });
      await b.close();
      return output.reduce((n, o) => n + ("code" in o ? o.code.length : 0), 0);
    };
    const [a, b] = [await size("a.js"), await size("b.js")];
    expect(b).toBeGreaterThan(a * 3);
    const c = importCost(dir);
    expect(c.issues.map((i) => i.at)).toEqual(["b.js:2"]);
  });

  it.skipIf(!CAN_SYMLINK)("flags 'three' next to 'three/webgpu', and a second three install", () => {
    const dir = withThree({
      "src/a.js": `import { Mesh } from 'three';\n`,
      "src/b.js": `\nimport { WebGPURenderer } from 'three/webgpu';\nimport { color } from 'three/tsl';\n`,
      "node_modules/some-lib/node_modules/three/package.json": JSON.stringify({ name: "three", version: "0.150.0" }),
      "node_modules/@scope/pkg/node_modules/three/package.json": JSON.stringify({ name: "three", version: "0.160.1" }),
    });
    const c = importCost(dir);
    const both = c.issues.find((i) => i.kind === "three-webgl-and-webgpu")!;
    expect(both.at).toBe("src/a.js:1");
    expect(both.message).toContain("'three/webgpu' (src/b.js:2, 1 file(s))");
    expect(both.fix).toContain("'three/webgpu' exports the core classes too");
    const twice = c.issues.find((i) => i.kind === "three-installed-twice")!;
    expect(twice.message).toContain("node_modules/some-lib/node_modules/three (0.150.0)");
    expect(twice.message).toContain("node_modules/@scope/pkg/node_modules/three (0.160.1)");
    expect(twice.fix).toContain("overrides");
    expect(c.entries.map((e) => e.spec)).toEqual(["three", "three/tsl", "three/webgpu"]);
    // only one entry: quiet
    writeFileSync(join(dir, "src", "a.js"), "import { Mesh } from 'three/webgpu';\n");
    expect(importCost(dir).issues.map((i) => i.kind)).toEqual(["three-installed-twice"]);
  });

  it("blanks string contents without moving offsets", () => {
    const s = "a 'THREE' b \"x\\\"THREE\" c `T\nHREE` d";
    const b = blankStrings(s);
    expect(b).toHaveLength(s.length);
    expect(b).not.toContain("THREE");
    expect(b.split("\n")).toHaveLength(2);
    expect(b.startsWith("a '")).toBe(true);
  });

  it("groups source-map bytes into the parts of three", () => {
    const parts = threeParts(
      new Map([
        ["../node_modules/three/build/three.core.js", 400_000],
        ["../node_modules/three/build/three.module.js", 300_000],
        ["../node_modules/three/examples/jsm/controls/OrbitControls.js", 12_000],
        ["../src/main.js", 999],
      ]),
    );
    expect(parts).toEqual([
      { name: "three.core.js", kb: 390.6 },
      { name: "three.module.js", kb: 293 },
      { name: "addons/controls/OrbitControls.js", kb: 11.7 },
    ]);
  });

  it.skipIf(!CAN_SYMLINK)("is part of the build check: findings and the bytes per addon from the source map", async () => {
    const code = "aaaaaaaaaa;bbbbbbbbbbbbbbbbbbbb;";
    // two segments: columns 0 and 11, sources 0 and 1
    const map = { version: 3, sources: ["../node_modules/three/build/three.core.js", "../node_modules/three/examples/jsm/controls/OrbitControls.js"], mappings: "AAAA,WCAA" };
    const dir = withThree({
      "package.json": JSON.stringify({ scripts: { build: "vite build" } }),
      "src/main.js": `import * as THREE from 'three';\nimport { OrbitControls } from 'three/addons/controls/OrbitControls.js';\nexport { THREE };\n`,
      "dist/index.html": `<script type="module" src="./app.js"></script>`,
      "dist/app.js": `${code}/* Multiple instances of Three.js being imported */`,
      "dist/app.js.map": JSON.stringify(map),
    });
    const r = await buildCheck({ project: dir, run: false, check: false });
    expect(r.ok).toBe(true); // warnings do not fail the build check
    expect(r.three.parts?.map((p) => p.name)).toEqual(["addons/controls/OrbitControls.js", "three.core.js"]);
    expect(r.issues.map((i) => `${i.kind} ${i.at}`)).toEqual(["three-namespace-escapes src/main.js:3"]);
    const text = formatBuild(r);
    expect(text).toContain("three in the bundle (minified bytes, from the source maps): addons/controls/OrbitControls.js");
    expect(text).toMatch(/▲ \[three-namespace-escapes\] src\/main\.js:3 /);
    expect(text).toContain("addons imported");
  });
});
