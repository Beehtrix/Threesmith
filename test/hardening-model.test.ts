import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildModel } from "../src/build/run.js";
import { triage } from "../src/doctor/triage.js";
import { optimizeGltf, validateGltf } from "../src/gltf/gltf.js";
import { loadGltfBytes, MAX_NODE_DEPTH, modelProblem, nodeDepth } from "../src/model/gltf.js";
import { inspectModel, lintModelFile, modelJson, viewModel } from "../src/model/index.js";
import { undoJournal, writeFiles } from "../src/project/journal.js";
import { collect } from "../src/review/source.js";
import { checkAssets } from "../src/scan/assets.js";
import { project } from "./helpers.js";
import { CAN_SYMLINK, tempFolder } from "./model-helpers.js";

const BUILT = existsSync("dist/cli.js");
const cli = (args: string[], cwd?: string) => spawnSync("node", [join(process.cwd(), "dist", "cli.js"), ...args], { encoding: "utf8", ...(cwd ? { cwd } : {}), maxBuffer: 64 * 1024 * 1024 });

/** A .gltf whose nodes form one chain: node i has node i+1 as its only child. */
function chain(length: number): string {
  const nodes = Array.from({ length }, (_, i) => (i + 1 < length ? { children: [i + 1] } : {}));
  return JSON.stringify({ asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [0] }], nodes });
}

const barrel = () => buildModel({ kind: "barrel", textures: false }).glb;

/** The files of the broken-model project: a good model and every kind of damage, all loaded by the code. */
function brokenProject(): string {
  const glb = barrel();
  const cut = glb.slice(0, Math.floor(glb.length / 2));
  const lies = Uint8Array.from(glb);
  new DataView(lies.buffer).setUint32(8, 0xffffffff, true);
  const dir = project({
    "package.json": "{}",
    "src/main.js": `import * as THREE from 'three';\nimport { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';\nconst l = new GLTFLoader();\nfor (const f of ['good.glb', 'empty.glb', 'cut.glb', 'lies.glb', 'null.gltf', 'list.gltf', 'deep.gltf']) l.load('/' + f, () => {});\n`,
    "public/null.gltf": "null",
    "public/list.gltf": "[1, 2]",
    "public/deep.gltf": chain(50_000),
    "public/empty.glb": "",
    "public/unused-empty.glb": "",
  });
  writeFileSync(join(dir, "public", "good.glb"), glb);
  writeFileSync(join(dir, "public", "cut.glb"), cut);
  writeFileSync(join(dir, "public", "lies.glb"), lies);
  return dir;
}

describe("a glTF with an endless node chain", () => {
  it("nodeDepth counts without recursion, loops included", () => {
    expect(nodeDepth(JSON.parse(chain(50_000)))).toBe(50_000);
    expect(nodeDepth({ nodes: [{ children: [1] }, { children: [0] }] })).toBe(2);
    expect(nodeDepth({ nodes: [{ children: [1, 2] }, {}, { children: [3] }, {}] })).toBe(3);
    expect(nodeDepth({ nodes: "x" })).toBe(0);
    expect(nodeDepth({ nodes: [null, { children: [7, -1, "a"] }] })).toBe(1);
  });

  it("validate answers with one error instead of ending the process", async () => {
    const dir = project({ "deep.gltf": chain(50_000), "ok.gltf": chain(MAX_NODE_DEPTH) });
    const r = await validateGltf(join(dir, "deep.gltf"));
    expect(r.errors).toBe(1);
    expect(r.messages[0]!.code).toBe("THREESMITH_PRECHECK");
    expect(r.messages[0]!.message).toContain("50,000 levels deep");
    expect((await validateGltf(join(dir, "ok.gltf"))).messages.map((m) => m.code)).not.toContain("THREESMITH_PRECHECK");
  });

  it("inspect, lint, view and optimize name the depth, not the call stack", async () => {
    const file = join(project({ "deep.gltf": chain(50_000) }), "deep.gltf");
    for (const run of [() => inspectModel(file), () => lintModelFile(file), () => viewModel(file)]) expect(run).toThrow(/50,000 levels deep/);
    await expect(optimizeGltf(file)).rejects.toThrow(/50,000 levels deep/);
  });

  it("a tree as deep as allowed is walked without recursion", () => {
    const file = join(project({ "ok.gltf": chain(MAX_NODE_DEPTH) }), "ok.gltf");
    const info = inspectModel(file);
    expect(info.nodes).toHaveLength(MAX_NODE_DEPTH);
    expect(info.nodes.at(-1)!.depth).toBe(MAX_NODE_DEPTH - 1);
    // children keep their order
    const two = join(project({ "t.gltf": JSON.stringify({ asset: { version: "2.0" }, scenes: [{ nodes: [0] }], nodes: [{ name: "r", children: [1, 3] }, { name: "a", children: [2] }, { name: "a1" }, { name: "b" }] }) }), "t.gltf");
    expect(inspectModel(two).nodes.map((n) => n.path)).toEqual(["r", "r/a", "r/a/a1", "r/b"]);
  });
});

describe("gltf validate on files that are no model", () => {
  it("says what the file is", async () => {
    const dir = brokenProject();
    const first = async (name: string) => (await validateGltf(join(dir, "public", name))).messages[0]!.message;
    expect(await first("empty.glb")).toContain("empty (0 bytes)");
    expect(await first("null.gltf")).toContain("its JSON is null");
    expect(await first("list.gltf")).toContain("its JSON is a list");
    expect(await first("cut.glb")).toMatch(/header says [\d,]+ bytes, the file has [\d,]+ \(cut off/);
    expect(await first("lies.glb")).toContain("header says 4,294,967,295 bytes");
    expect((await validateGltf(join(dir, "public", "good.glb"))).errors).toBe(0);
  });

  it.skipIf(!BUILT)("the built cli never prints undefined", () => {
    const dir = brokenProject();
    for (const name of ["empty.glb", "null.gltf", "list.gltf", "cut.glb", "deep.gltf"]) {
      const r = cli(["gltf", "validate", join(dir, "public", name)]);
      expect(r.stdout + r.stderr, name).not.toContain("undefined");
      expect(r.stdout, name).toContain("1 error(s)");
      expect(r.status, name).toBe(1);
    }
  });

  it("modelProblem passes a good model", () => {
    expect(modelProblem(barrel(), "barrel.glb")).toBeUndefined();
    expect(modelProblem(new TextEncoder().encode(chain(3)), "a.gltf")).toBeUndefined();
    expect(modelProblem(new TextEncoder().encode("{}"), "a.gltf")?.message).toContain("no asset.version");
    expect(modelProblem(new Uint8Array([1, 2, 3, 4]), "a.glb")?.message).toContain("not a GLB file");
  });

  it("a .gltf that starts with a UTF-8 BOM is read like three and gltf-transform read it", async () => {
    const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const uri = `data:application/octet-stream;base64,${Buffer.from(positions.buffer).toString("base64")}`;
    const gltf = {
      asset: { version: "2.0" },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      buffers: [{ byteLength: 36, uri }],
      bufferViews: [{ buffer: 0, byteLength: 36 }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3", min: [0, 0, 0], max: [1, 1, 0] }],
    };
    const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(gltf))]);
    expect(modelProblem(bytes, "bom.gltf")).toBeUndefined();
    expect(loadGltfBytes(bytes, "bom.gltf").json.meshes).toHaveLength(1);
    const dir = project({ "package.json": "{}", "src/main.js": "import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';\nnew GLTFLoader().load('/bom.gltf', () => {});\n" });
    mkdirSync(join(dir, "public"), { recursive: true });
    writeFileSync(join(dir, "public", "bom.gltf"), bytes);
    expect(checkAssets(dir, collect(dir).files).problems.filter((p) => p.kind === "broken-model")).toEqual([]);
    const r = await optimizeGltf(join(dir, "public", "bom.gltf"), { out: join(dir, "bom.optimized.glb") });
    expect(r.data.length).toBeGreaterThan(0);
    expect(r.after.vertices).toBe(3);
  });
});

describe("assets and doctor on broken models", () => {
  it("name every model the code loads that cannot be read", () => {
    const dir = brokenProject();
    const r = checkAssets(dir, collect(dir).files);
    const broken = r.problems.filter((p) => p.kind === "broken-model");
    expect(broken.map((p) => p.file).sort()).toEqual(["public/cut.glb", "public/deep.gltf", "public/empty.glb", "public/lies.glb", "public/list.gltf", "public/null.gltf"]);
    expect(broken.every((p) => p.severity === "error")).toBe(true);
    expect(broken.find((p) => p.file === "public/empty.glb")!.message).toContain("0 bytes");
    const t = triage(dir);
    const rules = t.groups.flatMap((g) => g.items.map((i) => `${i.rule} x${i.count}`));
    expect(rules).toContain("asset-broken-model x6");
  });
});

describe("model inspect --json", () => {
  it("leaves the vertex and index arrays out unless asked, and cuts long lists", () => {
    const info = inspectModel(buildModel({ kind: "car", textures: false }).glb, "car.glb");
    const lean = JSON.stringify(modelJson(info));
    expect(lean.length).toBeLessThan(120_000);
    expect(lean).not.toContain('"positions"');
    expect(lean).not.toContain('"indices"');
    const cut = modelJson(info, { limit: 5 }) as { nodes: unknown[]; primitives: unknown[]; truncated: Record<string, number>; triangles: number };
    expect(cut.nodes).toHaveLength(5);
    expect(cut.truncated["nodes"]).toBe(info.nodes.length);
    expect(cut.triangles).toBe(info.triangles);
    const raw = modelJson(info, { raw: true }) as { primitives: { positions: number[]; indices: number[] }[]; truncated?: unknown };
    expect(Array.isArray(raw.primitives[0]!.positions)).toBe(true);
    expect(raw.primitives).toHaveLength(info.primitives.length);
    expect(raw.truncated).toBeUndefined();
  });

  it.skipIf(!BUILT)("the built cli prints a bounded answer", () => {
    const dir = project({});
    writeFileSync(join(dir, "car.glb"), buildModel({ kind: "car", textures: false }).glb);
    const lean = cli(["model", "inspect", join(dir, "car.glb"), "--json"]);
    expect(lean.status).toBe(0);
    expect(lean.stdout.length).toBeLessThan(150_000);
    expect(JSON.parse(lean.stdout).needs).toBeDefined();
    const raw = cli(["model", "inspect", join(dir, "car.glb"), "--json", "--raw"]);
    expect(raw.stdout.length).toBeGreaterThan(lean.stdout.length * 3);
  });
});

describe("model build", () => {
  const spec = (size: unknown[]) => ({ version: 1, nodes: [{ name: "a", shape: "box", material: "steel", size }] });
  it("refuses sizes that are not finite or absurd", () => {
    expect(() => buildModel({ spec: spec([1e308, 1e308, 1e308]) })).toThrow(/out of range/);
    expect(() => buildModel({ spec: spec(["1e200 * 1e200", 1, 1]) })).toThrow(/finite/);
    expect(() => buildModel({ spec: spec([2e6, 1, 1]) })).toThrow(/at most 1,000,000/);
    const ok = buildModel({ spec: spec([2, 1, 1]) });
    expect(ok.info.bounds?.size.map((v) => Math.round(v))).toEqual([2, 1, 1]);
  });
});

describe("journal and symbolic links", () => {
  it.skipIf(!CAN_SYMLINK)("refuses a write that leaves the project through a link", () => {
    const outside = tempFolder("threesmith-outside-");
    const dir = project({ "package.json": "{}", "src/a.js": "1" });
    symlinkSync(outside, join(dir, "link"), "dir");
    writeFileSync(join(outside, "real.txt"), "old");
    symlinkSync(join(outside, "real.txt"), join(dir, "src", "linked.txt"), "file");
    symlinkSync(join(outside, "not-there.txt"), join(dir, "src", "dangling.txt"), "file");
    mkdirSync(join(dir, "inside"));
    symlinkSync(join(dir, "inside"), join(dir, "alias"), "dir");
    expect(() => writeFiles(dir, "t", "t", [{ file: "link/x.txt", data: "new" }])).toThrow(/outside the project/);
    expect(() => writeFiles(dir, "t", "t", [{ file: "link/deep/er/x.txt", data: "new" }])).toThrow(/outside the project/);
    expect(() => writeFiles(dir, "t", "t", [{ file: "src/linked.txt", data: "new" }])).toThrow(/outside the project/);
    expect(() => writeFiles(dir, "t", "t", [{ file: "src/dangling.txt", data: "new" }])).toThrow(/symbolic link/);
    expect(readdirSync(outside)).toEqual(["real.txt"]);
    // a link that stays inside the project is fine, and so is a new folder
    expect(writeFiles(dir, "t", "t", [{ file: "alias/x.txt", data: "new" }, { file: "new/dir/y.txt", data: "new" }])).toBeGreaterThan(0);
    expect(existsSync(join(dir, "inside", "x.txt"))).toBe(true);
    expect(undoJournal(dir).undone.length).toBe(1);
    expect(existsSync(join(dir, "inside", "x.txt"))).toBe(false);
  });

  it.skipIf(!CAN_SYMLINK || !BUILT)("the built cli refuses model build through a link", () => {
    const outside = tempFolder("threesmith-outside-");
    const dir = project({ "package.json": "{}" });
    symlinkSync(outside, join(dir, "link"), "dir");
    const r = cli(["model", "build", "barrel", "-o", "link/x.glb"], dir);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("outside the project");
    expect(readdirSync(outside)).toEqual([]);
  });
});
