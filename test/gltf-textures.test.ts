import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { NodeIO } from "@gltf-transform/core";
import { describe, expect, it, vi } from "vitest";
import { findChromium } from "../src/check/browser.js";
import { check } from "../src/check/check.js";
import { decodePng, encodePng } from "../src/check/png.js";
import { formatOptimize, optimizeGltf } from "../src/gltf/gltf.js";
import { addFallbackImages, chromiumCoder, findKtxTool, formatTextureReport, gpuBytes, ktxArgs, targetSize, type ImageCoder, type KtxRunner } from "../src/gltf/textures.js";
import { createServer } from "../src/mcp/server.js";
import { buildProgram } from "../src/program.js";
import { boxDocument, importMapProject, rawKtx2 } from "./gltf-helpers.js";
import { project } from "./helpers.js";

const have = !!findChromium();

/** A picture with smooth colour and some detail, so every codec has something to do. */
function png(width: number, height: number, alpha = false): Uint8Array {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      data[o] = Math.round((x / width) * 255);
      data[o + 1] = Math.round((y / height) * 255);
      data[o + 2] = (x * 7 + y * 13) % 256;
      data[o + 3] = alpha && x < width / 2 ? 0 : 255;
    }
  }
  return new Uint8Array(encodePng({ width, height, data }));
}

/** The box with a base colour map (512x256), a normal map (100x60, not a power of two) and a small emissive map. */
async function texturedGlb(): Promise<Uint8Array> {
  const doc = boxDocument();
  const mat = doc.getRoot().listMaterials()[0]!;
  mat.setBaseColorTexture(doc.createTexture("color").setImage(png(512, 256) as Uint8Array<ArrayBuffer>).setMimeType("image/png"));
  mat.setNormalTexture(doc.createTexture("normal").setImage(png(100, 60) as Uint8Array<ArrayBuffer>).setMimeType("image/png"));
  mat.setEmissiveTexture(doc.createTexture("glow").setImage(png(8, 8) as Uint8Array<ArrayBuffer>).setMimeType("image/png"));
  return new NodeIO().writeBinary(doc);
}

async function modelDir(): Promise<{ dir: string; file: string }> {
  const dir = project({ "package.json": "{}" });
  mkdirSync(join(dir, "models"), { recursive: true });
  const file = join(dir, "models", "box.glb");
  writeFileSync(file, await texturedGlb());
  return { dir, file };
}

const jsonOf = (glb: Uint8Array) => JSON.parse(Buffer.from(glb).subarray(20, 20 + Buffer.from(glb).readUInt32LE(12)).toString("utf8")) as { extensionsUsed?: string[]; extensionsRequired?: string[]; images: { mimeType: string }[]; textures: { source?: number; extensions?: Record<string, { source: number }> }[] };

/** Stands in for the browser: "encodes" to a fixed number of bytes with a valid PNG header of the asked size. */
const fakeCoder = (bytes: number): ImageCoder & { jobs: { width: number; height: number; out: string }[] } => {
  const jobs: { width: number; height: number; out: string }[] = [];
  return {
    jobs,
    async convert(job) {
      jobs.push({ width: job.width, height: job.height, out: job.out });
      const data = new Uint8Array(Math.max(bytes, 200));
      data.set(png(job.width, job.height).subarray(0, 200));
      return { data: job.out === "image/png" ? png(job.width, job.height) : data, hasAlpha: false };
    },
    async close() {},
  };
};

describe("texture pipeline: sizes, tools and the report (no browser)", () => {
  it("works out the target size", () => {
    expect(targetSize(4096, 2048, { maxSize: 1024 })).toEqual([1024, 512]);
    expect(targetSize(1000, 600, {})).toEqual([1000, 600]);
    expect(targetSize(1000, 600, { powerOfTwo: true })).toEqual([1024, 512]);
    expect(targetSize(1500, 1500, { powerOfTwo: true, maxSize: 1024 })).toEqual([1024, 1024]);
    expect(targetSize(100, 60, { multipleOf4: true })).toEqual([100, 60]);
    expect(targetSize(101, 2, { multipleOf4: true })).toEqual([100, 4]);
    expect(targetSize(3, 3, { maxSize: 1 })).toEqual([1, 1]);
  });

  it("estimates GPU memory: RGBA8 for PNG, JPEG and WebP alike, block compressed for KTX2", () => {
    expect(gpuBytes(1024, 1024, "image/png")).toBe(5592405);
    expect(gpuBytes(1024, 1024, "image/webp")).toBe(gpuBytes(1024, 1024, "image/jpeg"));
    expect(gpuBytes(1024, 1024, "image/ktx2", "uastc")).toBe(1398101);
    expect(gpuBytes(1024, 1024, "image/ktx2", "etc1s", false)).toBe(699051);
    expect(gpuBytes(1024, 1024, "image/ktx2", "etc1s", true)).toBe(1398101);
  });

  it("finds toktx or basisu on PATH only, and builds arguments without a shell", () => {
    const bin = project({ "a/readme.txt": "x", "b/basisu": "#!/bin/sh\n", "b/basisu.exe": "", "c/toktx": "#!/bin/sh\n", "c/toktx.exe": "" });
    const sep = process.platform === "win32" ? ";" : ":";
    expect(findKtxTool({ PATH: [join(bin, "a")].join(sep) })).toBeUndefined();
    expect(findKtxTool({ PATH: [join(bin, "a"), join(bin, "b")].join(sep) })?.name).toBe("basisu");
    expect(findKtxTool({ PATH: [join(bin, "b"), join(bin, "c")].join(sep) })).toMatchObject({ name: "toktx" });
    expect(findKtxTool({})).toBeUndefined();
    expect(ktxArgs("toktx", { input: "in file.png", output: "o.ktx2", uastc: false, srgb: true })).toEqual(["--t2", "--genmipmap", "--encode", "etc1s", "--assign_oetf", "srgb", "o.ktx2", "in file.png"]);
    expect(ktxArgs("toktx", { input: "i.png", output: "o.ktx2", uastc: true, srgb: false })).toEqual(["--t2", "--genmipmap", "--encode", "uastc", "--zcmp", "18", "--assign_oetf", "linear", "--assign_primaries", "none", "o.ktx2", "i.png"]);
    expect(ktxArgs("basisu", { input: "i.png", output: "o.ktx2", uastc: true, srgb: false })).toEqual(["-ktx2", "-uastc", "-linear", "-mipmap", "-output_file", "o.ktx2", "i.png"]);
  });

  it("only measures the textures when nothing is asked, and leaves the input file alone", async () => {
    const { file } = await modelDir();
    const before = readFileSync(file);
    const r = await optimizeGltf(file);
    expect(r.textures!.rows.map((x) => [x.name, x.before.width, x.before.height, x.changed])).toEqual([["color", 512, 256, false], ["normal", 100, 60, false], ["glow", 8, 8, false]]);
    expect(r.textures!.rows[0]!.slots).toEqual(["baseColorTexture"]);
    expect(r.textures!.gpuBefore).toBe(gpuBytes(512, 256, "image/png") + gpuBytes(100, 60, "image/png") + gpuBytes(8, 8, "image/png"));
    expect(r.notes.join(" ")).toContain("Textures are kept as they are: textures (webp, ktx2-etc1s, ktx2-uastc), texture_max and texture_pot");
    expect(formatOptimize(r)).toMatch(/textures: 3, file [\d.]+ KB -> [\d.]+ KB, GPU memory \(estimate, with mipmaps\) 714\.3 KB -> 714\.3 KB; 0 changed/);
    expect(readFileSync(file).equals(before)).toBe(true);
    expect(existsSync(file.replace(".glb", ".optimized.glb"))).toBe(false);
  });

  it("reports KTX2 as skipped without a tool, and still resizes", async () => {
    const { file } = await modelDir();
    const coder = fakeCoder(100);
    const r = await optimizeGltf(file, { textures: { format: "ktx2-etc1s", maxSize: 128, ktxTool: null, coder } });
    expect(r.textures!.skipped[0]).toContain("KTX2 (ktx2-etc1s) was skipped: neither toktx (KTX-Software) nor basisu is on PATH");
    expect(r.textures!.skipped[0]).toContain("the resize below was still done");
    expect(r.textures!.rows[0]).toMatchObject({ changed: true, action: "resized 512x256 -> 128x64", after: { mime: "image/png", width: 128, height: 64 } });
    expect(r.textures!.rows[1]).toMatchObject({ changed: false, action: "kept: already within the size" });
    expect(r.after.extensions).not.toContain("KHR_texture_basisu");
    expect(r.validation?.errors).toBe(0);
    expect(formatOptimize(r)).toContain("skipped: KTX2 (ktx2-etc1s) was skipped");
  });

  it("encodes KTX2 through the tool it is given: sRGB only for colour maps, sizes in fours, a valid KHR_texture_basisu file", async () => {
    const { file } = await modelDir();
    const calls: { tool: string; uastc: boolean; srgb: boolean; input: string }[] = [];
    const ktxRun: KtxRunner = async (tool, o) => {
      calls.push({ tool: tool.name, uastc: o.uastc, srgb: o.srgb, input: o.input });
      expect(decodePng(readFileSync(o.input)).width % 4).toBe(0);
      writeFileSync(o.output, rawKtx2());
    };
    const r = await optimizeGltf(file, { textures: { format: "ktx2-uastc", ktxTool: { name: "toktx", path: "toktx" }, ktxRun, coder: fakeCoder(100) } });
    expect(calls.map((c) => [c.uastc, c.srgb])).toEqual([[true, true], [true, false], [true, true]]);
    expect(r.textures!.rows.every((x) => x.changed && x.after.mime === "image/ktx2")).toBe(true);
    expect(r.textures!.rows[0]!.action).toBe("KTX2 UASTC (toktx, sRGB)");
    expect(r.textures!.rows[1]!.action).toBe("KTX2 UASTC (toktx, linear)");
    const j = jsonOf(r.data);
    expect(j.extensionsRequired).toContain("KHR_texture_basisu");
    expect(j.textures.every((t) => t.source === undefined && t.extensions!["KHR_texture_basisu"]!.source >= 0)).toBe(true);
    expect(r.validation?.errors).toBe(0);
    expect(r.notes.join(" ")).toContain("KHR_texture_basisu (required): the page needs a KTX2Loader");
    // a tool that fails keeps the texture and says why
    const failing = await optimizeGltf(file, { textures: { format: "ktx2-etc1s", ktxTool: { name: "basisu", path: "basisu" }, ktxRun: async () => Promise.reject(new Error("basisu failed: bad input")), coder: fakeCoder(100) } });
    expect(failing.textures!.rows.map((x) => x.action)).toEqual(["kept: basisu failed: bad input", "kept: basisu failed: bad input", "kept: basisu failed: bad input"]);
    expect(failing.after.extensions).not.toContain("KHR_texture_basisu");
  });

  it("keeps a texture whose re-encode is not smaller", async () => {
    const { file } = await modelDir();
    const r = await optimizeGltf(file, { textures: { format: "webp", coder: fakeCoder(10_000_000) } });
    expect(r.textures!.rows.every((x) => !x.changed && /^kept: webp would be 10000000 bytes, not smaller than the png$/.test(x.action))).toBe(true);
    expect(r.after.extensions).not.toContain("EXT_texture_webp");
  });

  it("adds fallback images to a .glb and makes the extension optional", async () => {
    const { file } = await modelDir();
    const r = await optimizeGltf(file, { textures: { format: "webp", fallback: true, maxSize: 64, coder: fakeCoder(120) } });
    const j = jsonOf(r.data);
    expect(j.extensionsUsed).toContain("EXT_texture_webp");
    expect(j.extensionsRequired ?? []).not.toContain("EXT_texture_webp");
    expect(j.images).toHaveLength(6);
    for (const t of j.textures) {
      expect(j.images[t.extensions!["EXT_texture_webp"]!.source]!.mimeType).toBe("image/webp");
      expect(j.images[t.source!]!.mimeType).toBe("image/png");
    }
    expect(r.textures!.rows[0]!.action).toBe("resized 512x256 -> 64x32, WebP q85, png fallback kept");
    expect(r.textures!.fallbacks).toEqual([]);
    expect(addFallbackImages(r.data, []).added).toBe(0);
    expect(() => addFallbackImages(new Uint8Array(30), [{ match: new Uint8Array(1), data: new Uint8Array(1), mime: "image/png" }])).toThrow("not a .glb");
  });

  it("prints one capped line per texture", () => {
    const side = { mime: "image/png", width: 2048, height: 2048, bytes: 3_000_000, gpuBytes: gpuBytes(2048, 2048, "image/png") };
    const rows = Array.from({ length: 14 }, (_x, i) => ({ name: `t${i}`, slots: ["baseColorTexture"], before: side, after: i === 0 ? { mime: "image/webp", width: 1024, height: 1024, bytes: 200_000, gpuBytes: gpuBytes(1024, 1024, "image/webp") } : side, action: i === 0 ? "resized 2048x2048 -> 1024x1024, WebP q85" : "kept", changed: i === 0 }));
    const lines = formatTextureReport({ rows, bytesBefore: 42_000_000, bytesAfter: 39_200_000, gpuBefore: 1, gpuAfter: 1, skipped: ["x"], notes: [], fallbacks: [] });
    expect(lines[1]).toBe("  t0 [baseColorTexture]: png 2048x2048 2.86 MB, GPU 21.33 MB -> webp 1024x1024 195.3 KB, GPU 5.33 MB (resized 2048x2048 -> 1024x1024, WebP q85)");
    expect(lines).toHaveLength(1 + 12 + 1 + 1);
    expect(lines.at(-2)).toBe("  +2 more");
    expect(lines.at(-1)).toBe("skipped: x");
    expect(formatTextureReport({ rows: [], bytesBefore: 0, bytesAfter: 0, gpuBefore: 0, gpuAfter: 0, skipped: [], notes: [], fallbacks: [] })).toEqual(["textures: none in this model."]);
  });
});

describe.skipIf(!have)("texture pipeline in headless Chromium", () => {
  it("resizes and encodes WebP, writes a valid EXT_texture_webp file that three loads, and reports bytes and GPU memory", async () => {
    const { file } = await modelDir();
    const input = readFileSync(file);
    const r = await optimizeGltf(file, { textures: { format: "webp", maxSize: 128, powerOfTwo: true } });
    const rows = Object.fromEntries(r.textures!.rows.map((x) => [x.name, x]));
    expect(rows["color"]).toMatchObject({ changed: true, before: { mime: "image/png", width: 512, height: 256 }, after: { mime: "image/webp", width: 128, height: 64 }, action: "resized 512x256 -> 128x64, WebP q85" });
    expect(rows["normal"]!.after).toMatchObject({ mime: "image/webp", width: 128, height: 64 });
    expect(rows["glow"]).toMatchObject({ changed: false });
    expect(rows["color"]!.after.bytes).toBeLessThan(rows["color"]!.before.bytes);
    // the bytes are a real WebP of that size
    const doc = await new NodeIO().registerExtensions((await import("@gltf-transform/extensions")).ALL_EXTENSIONS).readBinary(r.data);
    const color = doc.getRoot().listTextures().find((t) => t.getName() === "color")!;
    expect(Buffer.from(color.getImage()!).subarray(8, 12).toString()).toBe("WEBP");
    expect(color.getSize()).toEqual([128, 64]);
    expect(r.textures!.gpuAfter).toBeLessThan(r.textures!.gpuBefore);
    expect(rows["color"]!.after.gpuBytes).toBe(gpuBytes(128, 64, "image/webp"));
    const j = jsonOf(r.data);
    expect(j.extensionsRequired).toEqual(["EXT_texture_webp"]);
    expect(r.validation).toMatchObject({ errors: 0 });
    const text = formatOptimize(r);
    expect(text).toMatch(/color \[baseColorTexture\]: png 512x256 [\d.]+ KB, GPU 682\.7 KB -> webp 128x64 [\d.]+ KB, GPU 42\.7 KB/);
    expect(text).toContain("EXT_texture_webp (required)");
    expect(text).toContain("write: true (--write) saves it; the input stays as it is.");
    expect(readFileSync(file).equals(input)).toBe(true);

    // with a fallback the validator still passes and the core source is a PNG of the same size
    const fb = await optimizeGltf(file, { textures: { format: "webp", maxSize: 128, fallback: true } });
    expect(fb.validation).toMatchObject({ errors: 0 });
    const fj = jsonOf(fb.data);
    expect(fj.extensionsRequired).toBeUndefined();
    const t0 = fj.textures.find((t) => t.extensions?.["EXT_texture_webp"])!;
    expect(fj.images[t0.source!]!.mimeType).toBe("image/png");
    expect(fb.after.bytes).toBeGreaterThan(r.after.bytes);

    // three loads the WebP file and draws it
    const site = await importMapProject(`import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
const renderer = new THREE.WebGLRenderer();
renderer.setSize(320, 240);
document.body.appendChild(renderer.domElement);
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x203040);
scene.add(new THREE.AmbientLight(0xffffff, 3));
const camera = new THREE.PerspectiveCamera(50, 4 / 3, 0.1, 100);
camera.position.set(1.5, 1.5, 2);
camera.lookAt(0, 0, 0);
const gltf = await new GLTFLoader().loadAsync('./models/out.glb');
scene.add(gltf.scene);
let map = null; gltf.scene.traverse((o) => { if (o.isMesh) map = o.material.map; });
window.mapSize = map && map.image ? [map.image.width, map.image.height] : null;
renderer.setAnimationLoop(() => renderer.render(scene, camera));
`);
    writeFileSync(join(site, "models", "out.glb"), r.data);
    const c = await check({ target: site, wait: 1500 });
    expect(c.issues.filter((i) => i.severity === "error")).toEqual([]);
    expect(c.ok).toBe(true);
  }, 180_000);

  it("keeps straight alpha: the colour under a transparent pixel survives a resize-free re-encode", async () => {
    const coder = chromiumCoder();
    try {
      const src = png(8, 8, true);
      const out = await coder.convert({ data: src, mime: "image/png", width: 8, height: 8, out: "image/png", quality: 1 });
      if ("error" in out) throw new Error(out.error);
      expect(out.hasAlpha).toBe(true);
      const a = decodePng(src);
      const b = decodePng(out.data);
      expect([b.width, b.height]).toEqual([8, 8]);
      expect(Buffer.from(b.data).equals(Buffer.from(a.data))).toBe(true);
      const half = await coder.convert({ data: png(64, 32), mime: "image/png", width: 32, height: 16, out: "image/png", quality: 1 });
      if ("error" in half) throw new Error(half.error);
      const h = decodePng(half.data);
      expect([h.width, h.height, half.hasAlpha]).toEqual([32, 16, false]);
      // the top left stays the top left: red grows to the right, green downwards
      const at = (x: number, y: number): [number, number] => [h.data[(y * 32 + x) * 4]!, h.data[(y * 32 + x) * 4 + 1]!];
      expect(at(30, 1)[0]).toBeGreaterThan(at(1, 1)[0] + 150);
      expect(at(1, 14)[1]).toBeGreaterThan(at(1, 1)[1] + 150);
      const bad = await coder.convert({ data: new Uint8Array([1, 2, 3]), mime: "image/png", width: 4, height: 4, out: "image/webp", quality: 0.8 });
      expect(bad).toEqual({ error: "the image could not be decoded (image/png)" });
    } finally {
      await coder.close();
    }
  }, 120_000);

  it("is reachable over MCP and the CLI, a dry run unless write is set", async () => {
    const { dir, file } = await modelDir();
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createServer({ root: dir }).connect(b);
    const c = new Client({ name: "test", version: "0" });
    await c.connect(a);
    const textOf = (r: unknown): string => (r as { content: { text?: string }[] }).content[0]?.text ?? "";
    const dry = await c.callTool({ name: "three_gltf", arguments: { op: "optimize", file: "models/box.glb", textures: "webp", texture_max: 64, texture_pot: true, texture_quality: 0.7 } });
    expect(dry.isError).toBeFalsy();
    expect(textOf(dry)).toMatch(/textures: 3, file .* 3 changed|textures: 3, file .* 2 changed/);
    expect(textOf(dry)).toContain("WebP q70");
    expect(existsSync(join(dir, "models", "box.optimized.glb"))).toBe(false);
    const wrote = await c.callTool({ name: "three_gltf", arguments: { op: "optimize", file: "models/box.glb", texture_max: 64, write: true } });
    expect(textOf(wrote)).toContain("Written (journal");
    expect(textOf(wrote)).toContain("color [baseColorTexture]: png 512x256");
    expect(existsSync(join(dir, "models", "box.optimized.glb"))).toBe(true);
    const ktx = await c.callTool({ name: "three_gltf", arguments: { op: "optimize", file: "models/box.glb", textures: "ktx2-etc1s" } });
    // on a machine with toktx or basisu this encodes; without, it says so
    expect(textOf(ktx)).toMatch(/skipped: KTX2 \(ktx2-etc1s\) was skipped|KTX2 ETC1S/);
    await c.close();

    let printed = "";
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((x) => ((printed += String(x)), true));
    try {
      await buildProgram().parseAsync(["node", "threesmith", "gltf", "optimize", file, "--textures", "webp", "--texture-max", "32", "--json"]);
    } finally {
      spy.mockRestore();
    }
    const json = JSON.parse(printed) as { textures: { rows: { after: { width: number; mime: string } }[]; fallbacks: unknown[] }; written: boolean };
    expect(json.written).toBe(false);
    expect(json.textures.rows[0]!.after).toMatchObject({ width: 32, mime: "image/webp" });
    await expect(buildProgram().parseAsync(["node", "threesmith", "gltf", "optimize", file, "--textures", "avif"])).rejects.toThrow("--textures must be one of keep, webp, ktx2-etc1s, ktx2-uastc");
  }, 180_000);
});
