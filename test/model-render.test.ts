import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/mcp/server.js";
import { readJournal } from "../src/project/journal.js";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { findChromium } from "../src/check/browser.js";
import { decodePng, encodePng, type Image } from "../src/check/png.js";
import { buildModel } from "../src/model/index.js";
import { cappedSheet, fileBelow, formatRender, renderModel, turntable } from "../src/model/render.js";
import { project, THREE_DIR } from "./helpers.js";

const have = !!findChromium();

function model(kind = "barrel"): string {
  const dir = project({ "package.json": "{}" });
  const file = join(dir, `${kind}.glb`);
  writeFileSync(file, buildModel({ kind, textures: false }).glb);
  return file;
}

describe("model render (pure parts)", () => {
  it("spreads the views evenly from the front and names the sides as the model's own", () => {
    expect(turntable(4).map((v) => v.label)).toEqual(["0° front", "90° left side", "180° back", "270° right side"]);
    expect(turntable(3).map((v) => v.azimuth)).toEqual([0, 120, 240]);
    expect(turntable(1)).toHaveLength(1);
  });

  it("serves only files below the folder", () => {
    const dir = project({ "a/model.bin": "x", "secret.txt": "s" });
    expect(fileBelow(join(dir, "a"), "model.bin")?.toString()).toBe("x");
    expect(fileBelow(join(dir, "a"), "../secret.txt")).toBeUndefined();
    expect(fileBelow(join(dir, "a"), "%2e%2e/secret.txt")).toBeUndefined();
    expect(fileBelow(join(dir, "a"), "..%2Fsecret.txt")).toBeUndefined();
    expect(fileBelow(join(dir, "a"), "missing.bin")).toBeUndefined();
    expect(fileBelow(join(dir, "a"), "%E0%A4%A")).toBeUndefined();
    let linked = true;
    try {
      symlinkSync(join(dir, "secret.txt"), join(dir, "a", "link.txt"));
    } catch {
      linked = false; // no permission to make links (Windows)
    }
    if (linked) expect(fileBelow(join(dir, "a"), "link.txt")).toBeUndefined();
  });

  it("makes the sheet smaller until it fits the byte cap", () => {
    const noise = (n: number): Image => {
      const data = new Uint8Array(n * n * 4);
      let s = 7;
      for (let i = 0; i < data.length; i++) {
        s = (s * 1103515245 + 12345) & 0x7fffffff;
        data[i] = i % 4 === 3 ? 255 : s & 255;
      }
      return { width: n, height: n, data };
    };
    const images = [noise(128), noise(128), noise(128), noise(128)];
    const full = cappedSheet(images, 128, 10_000_000);
    expect(full.cell).toBe(128);
    const capped = cappedSheet(images, 128, Math.floor(full.png.length / 3));
    expect(capped.cell).toBeLessThan(128);
    expect(capped.png.length).toBeLessThanOrEqual(Math.floor(full.png.length / 3));
    expect(decodePng(capped.png).width).toBe(capped.image.width);
    expect(encodePng(capped.image).length).toBe(capped.png.length);
  });

  it("refuses options out of range and files that are not models before a browser starts", async () => {
    const file = model();
    await expect(renderModel(file, { views: 0, three: THREE_DIR })).rejects.toThrow("views must be a number from 1 to 16");
    await expect(renderModel(file, { size: 4000, three: THREE_DIR })).rejects.toThrow("size must be a number from 64 to 512");
    await expect(renderModel(file.replace(".glb", ".obj"), { three: THREE_DIR })).rejects.toThrow("reads .glb and .gltf");
    await expect(renderModel(join(file, "..", "none.glb"), { three: THREE_DIR })).rejects.toThrow("no such file");
  });
});

describe.skipIf(!have)("model render (needs Chromium)", () => {
  it("draws N views on one sheet, the same picture every time, with the model's numbers", async () => {
    const file = model();
    const a = await renderModel(file, { views: 6, size: 96, three: THREE_DIR });
    expect(a.problems).toEqual([]);
    expect(a.ok).toBe(true);
    expect(a.views).toHaveLength(6);
    expect([a.width, a.height]).toEqual([4 * 96 + 3 * 2, 2 * 96 + 2]);
    expect(a.triangles).toBeGreaterThan(10);
    expect(a.drawCalls).toBeGreaterThan(0);
    expect(a.size.every((n) => n > 0)).toBe(true);
    const img = decodePng(a.sheet!);
    // the model is in the first cell: not one flat colour
    const colours = new Set<number>();
    for (let y = 0; y < 96; y += 4) for (let x = 0; x < 96; x += 4) colours.add((img.data[(y * img.width + x) * 4]! << 16) | (img.data[(y * img.width + x) * 4 + 1]! << 8) | img.data[(y * img.width + x) * 4 + 2]!);
    expect(colours.size).toBeGreaterThan(8);
    const b = await renderModel(file, { views: 6, size: 96, three: THREE_DIR });
    expect(b.sheet!.equals(a.sheet!)).toBe(true);
    const text = formatRender(a, "out.png");
    expect(text).toContain("6 view(s) on a 390x194 sheet");
    expect(text).toContain("1 0° front");
    expect(text).toContain("picture: out.png");
  }, 180_000);

  it("reports a model that does not load instead of a picture", async () => {
    const dir = project({ "package.json": "{}", "broken.gltf": JSON.stringify({ asset: { version: "2.0" }, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }], meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }], accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3" }], bufferViews: [{ buffer: 0, byteLength: 36 }], buffers: [{ uri: "../outside.bin", byteLength: 36 }] }) });
    mkdirSync(join(dir, "sub"));
    const r = await renderModel(join(dir, "broken.gltf"), { views: 1, size: 64, three: THREE_DIR });
    expect(r.ok).toBe(false);
    expect(r.sheet).toBeUndefined();
    expect(r.problems.join("\n")).toMatch(/did not load|not found/);
    expect(formatRender(r)).toContain("FAILED");
  }, 120_000);
});

describe.skipIf(!have)("model render over MCP and the CLI (needs Chromium)", () => {
  it("three_model_view with render returns the text view, the render summary and one PNG", async () => {
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createServer().connect(b);
    const c = new Client({ name: "test", version: "0" });
    await c.connect(a);
    const file = model();
    const dir = join(file, "..");
    const r = (await c.callTool({ name: "three_model_view", arguments: { file: "barrel.glb", path: dir, render: true, views: 4, size: 64 } })) as { content: { type: string; text?: string; data?: string; mimeType?: string }[]; isError?: boolean };
    expect(r.isError).toBeFalsy();
    expect(r.content[0]!.text).toContain("FRONT");
    expect(r.content[0]!.text).toContain("4 view(s) on a 262x64 sheet");
    const image = r.content.find((x) => x.type === "image")!;
    expect(image.mimeType).toBe("image/png");
    expect(decodePng(Buffer.from(image.data!, "base64")).width).toBe(262);
    const plain = (await c.callTool({ name: "three_model_view", arguments: { file: "barrel.glb", path: dir } })) as { content: { type: string }[] };
    expect(plain.content.map((x) => x.type)).toEqual(["text"]);
    const bad = (await c.callTool({ name: "three_model_view", arguments: { file: "barrel.glb", path: dir, render: true, views: 99 } })) as { isError?: boolean };
    expect(bad.isError).toBe(true);
  }, 120_000);

  it.skipIf(!existsSync("dist/cli.js"))("the CLI writes the sheet, through the journal with --out, and prints JSON without the bytes", () => {
    const file = model();
    const dir = join(file, "..");
    const r = spawnSync("node", ["dist/cli.js", "model", "render", file, "--three", THREE_DIR, "--views", "2", "--size", "64", "--json"]);
    expect(r.status).toBe(0);
    const json = JSON.parse(r.stdout.toString()) as { ok: boolean; picture: string; sheet?: unknown; views: unknown[]; width: number };
    expect(json).toMatchObject({ ok: true, width: 130 });
    expect(json.sheet).toBeUndefined();
    expect(json.picture.replace(/\\/g, "/")).toContain(".threesmith/renders/barrel.png");
    expect(decodePng(readFileSync(json.picture)).height).toBe(64);
    const out = join(dir, "docs", "barrel-turntable.png");
    const w = spawnSync("node", ["dist/cli.js", "model", "render", file, "--three", THREE_DIR, "--views", "1", "--size", "64", "-o", out]);
    expect(w.status).toBe(0);
    expect(existsSync(out)).toBe(true);
    expect(readJournal(dir).some((e) => e.tool === "model render")).toBe(true);
    const bad = spawnSync("node", ["dist/cli.js", "model", "render", file, "-o", join(dir, "x.jpg")]);
    expect(bad.status).toBe(2);
    expect(bad.stderr.toString()).toContain("--out must end in .png");
    const range = spawnSync("node", ["dist/cli.js", "model", "render", file, "--size", "9000"]);
    expect(range.status).toBe(2);
    expect(range.stderr.toString()).toContain("--size must be a number from 64 to 512");
  }, 180_000);
});
