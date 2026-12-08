import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/mcp/server.js";
import { buildProgram } from "../src/program.js";
import { findChromium } from "../src/check/browser.js";
import { compileShaders, formatShaders, literalDefines, unescapeJs } from "../src/check/shaders.js";
import { project, THREE_DIR } from "./helpers.js";
import { CAN_SYMLINK } from "./model-helpers.js";

const have = !!findChromium();

function withThree(files: Record<string, string>): string {
  const dir = project(files);
  mkdirSync(join(dir, "node_modules"), { recursive: true });
  symlinkSync(THREE_DIR, join(dir, "node_modules", "three"), "dir");
  return dir;
}

describe("shader compile: the static part", () => {
  it("reads escapes and plain defines", () => {
    expect(unescapeJs("a\\nb\\t\\\\c\\'d\\u0041\\x42")).toBe("a\nb\t\\c'dAB");
    expect(literalDefines("{ defines: { STEPS: 8, 'USE_FOO': true, MODE: 'fast', BAD: x + 1 }, uniforms: {} }")).toEqual({ STEPS: 8, USE_FOO: true, MODE: "fast" });
    expect(literalDefines("{ uniforms: {} }")).toEqual({});
  });

  it.skipIf(!CAN_SYMLINK)("answers without a browser when there is nothing to compile, and says why a material is skipped", async () => {
    const dir = withThree({
      "a.js": `import * as THREE from 'three';\nconst m = new THREE.ShaderMaterial({ vertexShader: build(), fragmentShader: \`void main() { gl_FragColor = vec4(\${r}); }\` });\nconst n = new THREE.ShaderMaterial(opts);\n`,
    });
    const r = await compileShaders({ path: dir });
    expect(r).toMatchObject({ ok: true, compiled: 0, failed: 0, skipped: 1 });
    expect(r.units[0]).toMatchObject({ at: "a.js:2", status: "skipped" });
    expect(r.units[0]!.why).toMatch(/vertexShader is not a string in the source|has \$\{\.\.\.\} pieces/);
    expect(formatShaders(r)).toContain("· a.js:2 ShaderMaterial skipped:");
    const none = await compileShaders({ path: withThree({ "b.js": "export const x = 1;" }) });
    expect(formatShaders(none)).toContain("No `new ShaderMaterial({...})`");
    await expect(compileShaders({ path: project({ "c.js": "x" }), three: join(project({}), "nope") })).rejects.toThrow(/three is not installed/);
  });

  it.skipIf(!CAN_SYMLINK)("skips a shader import that is a link, or goes through a linked folder, as collect() does", async () => {
    const outside = project({ "netrc": "machine example.com login x password SECRET_TOKEN_123\n", "shaders/b.frag": "machine example.com password SECRET_TOKEN_456\n" });
    const dir = withThree({
      "src/a.js": "import * as THREE from 'three';\nimport frag from './x.frag';\nimport other from './linked/b.frag';\nexport const a = new THREE.ShaderMaterial({ fragmentShader: frag });\nexport const b = new THREE.ShaderMaterial({ fragmentShader: other });\n",
    });
    symlinkSync(join(outside, "netrc"), join(dir, "src", "x.frag"), "file");
    symlinkSync(join(outside, "shaders"), join(dir, "src", "linked"), "dir");
    const r = await compileShaders({ path: dir });
    expect(r).toMatchObject({ ok: true, compiled: 0, failed: 0, skipped: 2 });
    const all = `${formatShaders(r)}${JSON.stringify(r)}`;
    expect(all).not.toContain("SECRET_TOKEN");
    // the same import as a plain file inside the project is read
    writeFileSync(join(dir, "src", "plain.frag"), "void main() { gl_FragColor = vec4(1.0); }\n");
    writeFileSync(join(dir, "src", "c.js"), "import * as THREE from 'three';\nimport frag from './plain.frag';\nexport const c = new THREE.ShaderMaterial({ fragmentShader: frag });\n");
    if (have) expect((await compileShaders({ path: join(dir, "src", "c.js") })).compiled).toBe(1);
  }, 60_000);
});

describe.skipIf(!have)("shader compile: with the installed three in headless Chromium", () => {
  it.skipIf(!CAN_SYMLINK)("maps compile errors to the file and line, through three's prefix and chunks", async () => {
    const dir = withThree({
      "src/good.js": `import * as THREE from 'three';
const vertexShader = \`
varying vec2 vUv;
void main() {
  vUv = uv;
  #include <begin_vertex>
  #include <project_vertex>
}\`;
export const good = new THREE.ShaderMaterial({
  defines: { STEPS: 4 },
  vertexShader,
  fragmentShader: \`
    varying vec2 vUv;
    uniform sampler2D map;
    void main() {
      vec3 c = texture2D(map, vUv).rgb;
      for (int i = 0; i < STEPS; i++) c *= 0.9;
      gl_FragColor = vec4(c, 1.0);
      #include <colorspace_fragment>
    }\`,
});
`,
      "src/bad.js": `import { ShaderMaterial, RawShaderMaterial, GLSL3 } from 'three';
import frag from './glow.frag?raw';
export const a = new ShaderMaterial({
  fragmentShader: \`
    void main() {
      float x = 1.0;
      gl_FragColor = vec4(x, missing, 0.0, 1.0);
    }\`,
});
export const b = new ShaderMaterial({ vertexShader: 'void main() {\\n  gl_Position = vec4(position, 1.0)\\n}', fragmentShader: frag });
export const c = new RawShaderMaterial({
  glslVersion: GLSL3,
  vertexShader: \`in vec3 position; void main() { gl_Position = vec4(position, 1.0); }\`,
  fragmentShader: \`precision highp float; out vec4 o; void main() { o = vec4(1.0); }\`,
});
export const d = new ShaderMaterial({ fragmentShader: \`
  #include <no_such_chunk>
  void main() { gl_FragColor = vec4(1.0); }\` });
`,
      "src/glow.frag": `uniform float power;\nvoid main() {\n  gl_FragColor = vec4(vec3(powr), 1.0);\n}\n`,
    });
    const r = await compileShaders({ path: dir });
    expect(r.three).toBe("0.187.0");
    const by = (at: string) => r.units.find((u) => u.at === at)!;
    expect(by("src/good.js:9")).toMatchObject({ status: "ok", problems: [] });
    expect(by("src/bad.js:11")).toMatchObject({ kind: "RawShaderMaterial", status: "ok" });
    const a = by("src/bad.js:3");
    expect(a.status).toBe("error");
    expect(a.problems[0]).toMatchObject({ stage: "fragment", at: "src/bad.js:7", code: "gl_FragColor = vec4(x, missing, 0.0, 1.0);" });
    expect(a.problems[0]!.message).toMatch(/'missing' : undeclared identifier/);
    const b = by("src/bad.js:10");
    expect(b.problems.map((p) => p.stage).sort()).toEqual(["fragment", "vertex"]);
    // the vertex error is in a one-line string: every shader line is on file line 10
    expect(b.problems.find((p) => p.stage === "vertex")!.at).toBe("src/bad.js:10");
    expect(b.problems.find((p) => p.stage === "fragment")).toMatchObject({ at: "src/glow.frag:3" });
    const d = by("src/bad.js:16");
    expect(d.status).toBe("error");
    expect(d.problems[0]).toMatchObject({ stage: "setup", at: "src/bad.js:17" });
    expect(d.problems[0]!.message).toContain("#include <no_such_chunk>");
    expect(r).toMatchObject({ ok: false, compiled: 5, failed: 3, skipped: 0, truncated: 0 });
    const text = formatShaders(r);
    expect(text.split("\n")[0]).toBe("Threesmith shaders: FAIL – 5 ShaderMaterial(s) in the source, 5 compiled with three 0.187.0 (WebGL 2), 3 failed, 0 skipped");
    expect(text).toContain("✖ src/bad.js:3 ShaderMaterial\n    src/bad.js:7 fragment: 'missing' : undeclared identifier");
    expect(text).toContain("✓ 2 compile and link: src/bad.js:11, src/good.js:9");
  });

  it.skipIf(!CAN_SYMLINK)("compiles one file, honours the limit and reports a link error", async () => {
    const dir = withThree({
      "one.js": `import * as THREE from 'three';
new THREE.ShaderMaterial({
  vertexShader: \`varying vec3 vColor; void main() { vColor = vec3(1.0); gl_Position = vec4(position, 1.0); }\`,
  fragmentShader: \`varying vec4 vColor; void main() { gl_FragColor = vColor; }\`,
});
new THREE.ShaderMaterial({ fragmentShader: \`void main() { gl_FragColor = vec4(1.0); }\` });
`,
      "two.js": `import * as THREE from 'three';\nnew THREE.ShaderMaterial({ fragmentShader: 'void main() { nope; }' });\n`,
    });
    const r = await compileShaders({ path: join(dir, "one.js"), limit: 1 });
    expect(r.units).toHaveLength(1);
    expect(r.truncated).toBe(1);
    expect(r.units[0]!.status).toBe("error");
    expect(r.units[0]!.problems[0]!.stage).toBe("link");
    expect(formatShaders(r)).toContain("1 more material(s) were not compiled (limit).");
  });

  it.skipIf(!CAN_SYMLINK)("is reachable over MCP (three_check shaders: true) and the CLI (check --shaders)", async () => {
    const dir = withThree({ "m.js": `import * as THREE from 'three';\nexport const m = new THREE.ShaderMaterial({ fragmentShader: \`void main() {\n  gl_FragColor = vec4(oops);\n}\` });\n` });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createServer({ root: dir }).connect(b);
    const c = new Client({ name: "test", version: "0" });
    await c.connect(a);
    const r = (await c.callTool({ name: "three_check", arguments: { target: ".", shaders: true } })) as unknown as { isError?: boolean; content: { text?: string }[]; structuredContent: { ok: boolean; errors: number; findings: { file: string; line: number; rule: string; message: string }[] } };
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toContain("✖ m.js:2 ShaderMaterial\n    m.js:3 fragment: 'oops' : undeclared identifier");
    expect(r.structuredContent).toMatchObject({ ok: false, errors: 1, backend: "webgl2", threeRevision: "187" });
    expect(r.structuredContent.findings[0]).toMatchObject({ file: "m.js", line: 3, rule: "shader-fragment" });
    const url = await c.callTool({ name: "three_check", arguments: { target: "http://localhost:1/", shaders: true } });
    expect(url.isError).toBe(true);
    await c.close();

    let printed = "";
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((t) => ((printed += String(t)), true));
    const code = process.exitCode;
    try {
      await buildProgram().parseAsync(["node", "threesmith", "check", dir, "--shaders", "--json"]);
    } finally {
      spy.mockRestore();
    }
    expect(process.exitCode).toBe(1);
    process.exitCode = code;
    const json = JSON.parse(printed) as { ok: boolean; failed: number; units: { at: string; problems: { at: string }[] }[] };
    expect(json).toMatchObject({ ok: false, failed: 1 });
    expect(json.units[0]!.problems[0]!.at).toBe("m.js:3");
  });
});
