import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { breathe, CancelledError, throwIfCancelled, withSignal } from "../src/abort.js";
import { findChromium } from "../src/check/browser.js";
import { liveBrowsers } from "../src/check/page.js";
import { createServer, keepServing, strictInput, type ServerOptions } from "../src/mcp/server.js";
import { z } from "zod";
import { CAN_SYMLINK, tempFolder } from "./model-helpers.js";
import { project } from "./helpers.js";

const have = !!findChromium();

async function client(options: ServerOptions = {}): Promise<Client> {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer(options).connect(b);
  const c = new Client({ name: "test", version: "0" });
  await c.connect(a);
  return c;
}
const textOf = (r: unknown): string => (r as { content: { type: string; text?: string }[] }).content.find((c) => c.type === "text")?.text ?? "";
const isError = (r: unknown): boolean => (r as { isError?: boolean }).isError === true;

describe("tool list", () => {
  it("every description fits in 1024 characters and no tool entry is huge", async () => {
    for (const options of [{}, { tier: "premium" as const }, { lean: true }]) {
      const { tools } = await (await client(options)).listTools();
      expect(tools.length).toBeGreaterThan(0);
      for (const t of tools) {
        // the lean `three` tool carries the catalogue of all tools: its own budget
        const lean = options.lean === true && t.name === "three";
        expect((t.description ?? "").length, `${t.name} description`).toBeLessThanOrEqual(lean ? 6000 : 1024);
        expect(JSON.stringify(t).length, `${t.name} entry`).toBeLessThanOrEqual(lean ? 8000 : 6000);
      }
    }
  });

  it("every input schema is strict", async () => {
    const { tools } = await (await client()).listTools();
    for (const t of tools) expect((t.inputSchema as { additionalProperties?: unknown }).additionalProperties, t.name).toBe(false);
  });
});

describe("unknown arguments", () => {
  it("are refused with the nearest valid name", async () => {
    const c = await client();
    const r = await c.callTool({ name: "three_review", arguments: { detial: "full" } });
    expect(isError(r)).toBe(true);
    expect(textOf(r)).toContain('unknown argument "detial" (did you mean "detail"?)');
    expect(textOf(r)).toContain("Arguments of three_review: path,");
    const far = await c.callTool({ name: "three_version", arguments: { zzzzzz: 1 } });
    expect(textOf(far)).toContain('unknown argument "zzzzzz". Arguments of three_version: path, three.');
  });

  it("strictInput keeps the usual messages for wrong values", () => {
    const schema = strictInput("t", { limit: z.number().int().min(1), name: z.string().optional() });
    expect(schema.safeParse({ limit: 2 }).success).toBe(true);
    const wrong = schema.safeParse({ limit: "x" });
    expect(wrong.success).toBe(false);
    expect(JSON.stringify(wrong.error?.issues)).not.toContain("unknown argument");
    expect(schema.safeParse({ limit: 1, Name: "a" }).error?.issues[0]?.message).toContain('did you mean "name"');
  });
});

describe("answers are capped", () => {
  it("three_model_spec stays small and pages a whole spec", async () => {
    const c = await client({ tier: "premium" });
    const all = textOf(await c.callTool({ name: "three_model_spec", arguments: {} }));
    expect(all.length).toBeLessThan(20_000);
    expect(all).toMatch(/Kinds \(\d+;/);
    const car = textOf(await c.callTool({ name: "three_model_spec", arguments: { kind: "car" } }));
    expect(car.length).toBeLessThan(4000);
    expect(car).toContain("length = ");
    expect(car).toContain("spec: true");
    const pages: string[] = [];
    let total = 1;
    for (let n = 1; n <= total; n++) {
      const t = textOf(await c.callTool({ name: "three_model_spec", arguments: { kind: "car", spec: true, page: n } }));
      expect(t.length).toBeLessThanOrEqual(40_200);
      const head = /^spec of car: [\d,]+ characters of JSON, page (\d+) of (\d+)[^\n]*\n/.exec(t);
      expect(head, `page ${n}`).not.toBeNull();
      total = Number(head![2]);
      pages.push(t.slice(head![0].length));
    }
    expect(total).toBeGreaterThan(1);
    const spec = JSON.parse(pages.join("")) as { version: number; nodes: unknown[] };
    expect(spec.version).toBe(1);
    expect(isError(await c.callTool({ name: "three_model_spec", arguments: { kind: "car", spec: true, page: total + 1 } }))).toBe(true);
    const house = textOf(await c.callTool({ name: "three_model_spec", arguments: { kind: "house" } }));
    expect(house).toContain("A generator without a spec");
    expect(isError(await c.callTool({ name: "three_model_spec", arguments: { kind: "no-such-kind" } }))).toBe(true);
  });

  it("no tool answers more than 60 KB of text on a small project", async () => {
    const dir = project({ "package.json": "{}", "main.js": "import * as THREE from 'three';\nconst r = new THREE.WebGLRenderer();\n" });
    const c = await client({ tier: "premium", root: dir });
    for (const [name, args] of [
      ["three_doctor", {}],
      ["three_scan", { detail: "full" }],
      ["three_review", { detail: "full" }],
      ["three_rules", {}],
      ["three_model_library", {}],
      ["three_model_spec", {}],
      ["three_model_spec", { short: true }],
      ["three_lessons", {}],
      ["three_assets", {}],
    ] as const) {
      const r = await c.callTool({ name, arguments: args });
      expect(textOf(r).length, name).toBeLessThan(60_000);
    }
  });
});

describe("cancellation and staying alive", () => {
  it("withSignal carries the signal to the code that runs inside, and breathe stops a cancelled loop", async () => {
    const ac = new AbortController();
    await withSignal(ac.signal, async () => {
      throwIfCancelled();
      await breathe(0);
      ac.abort();
      expect(() => throwIfCancelled()).toThrow(CancelledError);
      await expect(breathe(0)).rejects.toThrow(/cancelled/);
    });
    expect(() => throwIfCancelled()).not.toThrow();
  });

  it("a ping is answered while a review of many files runs", async () => {
    const files: Record<string, string> = { "package.json": "{}" };
    for (let i = 0; i < 400; i++) files[`src/f${i}.js`] = `import * as THREE from 'three';\nexport const m${i} = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial());\nfunction animate() { requestAnimationFrame(animate); m${i}.rotation.y += 0.01; }\n`.repeat(4);
    const c = await client({ root: project(files) });
    let done = false;
    const review = c.callTool({ name: "three_review", arguments: {} }).then((r) => {
      done = true;
      return r;
    });
    await c.ping();
    expect(done).toBe(false); // the ping came back while the review was still going
    expect(textOf(await review)).toMatch(/^review \d+\/100/);
  }, 60_000);

  it.skipIf(!have)("a cancelled three_check closes its browser", async () => {
    const dir = project({ "index.html": "<!doctype html><canvas></canvas>" });
    const c = await client({ root: dir });
    const ac = new AbortController();
    const call = c.callTool({ name: "three_check", arguments: { target: ".", wait: 25_000 } }, undefined, { signal: ac.signal });
    const t0 = Date.now();
    while (liveBrowsers() === 0 && Date.now() - t0 < 20_000) await new Promise((r) => setTimeout(r, 50));
    expect(liveBrowsers()).toBe(1);
    ac.abort();
    await expect(call).rejects.toThrow();
    const t1 = Date.now();
    while (liveBrowsers() > 0 && Date.now() - t1 < 12_000) await new Promise((r) => setTimeout(r, 50));
    expect(liveBrowsers()).toBe(0);
    expect(Date.now() - t1).toBeLessThan(12_000);
    await c.ping();
  }, 60_000);

  it("keepServing turns a stray exception into a line on stderr", () => {
    const written: string[] = [];
    const fake = Object.assign(new EventEmitter(), { stderr: { write: (s: string) => written.push(s) } });
    keepServing(fake as unknown as NodeJS.Process);
    fake.emit("uncaughtException", new RangeError("Maximum call stack size exceeded"));
    fake.emit("unhandledRejection", undefined);
    expect(written).toHaveLength(2);
    expect(written[0]).toContain("the server keeps running");
    expect(written[0]).toContain("Maximum call stack size exceeded");
  });
});

describe("page tools on a path that is not there", () => {
  it("answer path not found and create nothing", async () => {
    const dir = tempFolder("threesmith-mcp-");
    const c = await client({ root: dir });
    for (const [name, args] of [
      ["three_check", { target: "nope" }],
      ["three_perf", { target: "nope" }],
      ["three_inspect", { target: "nope" }],
      ["three_look", { target: "nope" }],
      ["three_play", { target: "nope", steps: [] }],
      ["three_capture", { target: "nope" }],
    ] as const) {
      const r = await c.callTool({ name, arguments: args });
      expect(isError(r), name).toBe(true);
      expect(textOf(r), name).toContain("path not found");
    }
    expect(readdirSync(dir)).toEqual([]);
  });

  it("three_capture refuses a name that is a folder above", async () => {
    const dir = project({ "index.html": "<canvas></canvas>", ".threesmith/baselines/keep.png": "x" });
    const c = await client({ root: dir });
    for (const name of ["..", ".", "../x"]) {
      const r = await c.callTool({ name: "three_capture", arguments: { target: ".", name } });
      expect(isError(r), name).toBe(true);
      expect(textOf(r)).toContain("capture name");
    }
    const b = await c.callTool({ name: "three_check", arguments: { target: ".", baseline: "../../../../x" } });
    expect(textOf(b)).toContain("baseline name");
    expect(existsSync(join(dir, ".threesmith", "baselines", "keep.png"))).toBe(true);
  });
});

describe("writes through a symbolic link", () => {
  it.skipIf(!CAN_SYMLINK)("three_model_build refuses an out that leaves the project", async () => {
    const outside = tempFolder("threesmith-outside-");
    const dir = project({ "package.json": "{}" });
    symlinkSync(outside, join(dir, "link"), "dir");
    mkdirSync(join(dir, "public"));
    writeFileSync(join(outside, "real.glb"), "old");
    symlinkSync(join(outside, "real.glb"), join(dir, "public", "linked.glb"), "file");
    const c = await client({ root: dir });
    for (const out of ["link/x.glb", "public/linked.glb"]) {
      const r = await c.callTool({ name: "three_model_build", arguments: { kind: "barrel", textures: false, out } });
      expect(isError(r), out).toBe(true);
      expect(textOf(r), out).toContain("outside the project");
    }
    expect(readdirSync(outside)).toEqual(["real.glb"]);
    const ok = await c.callTool({ name: "three_model_build", arguments: { kind: "barrel", textures: false, out: "public/barrel.glb" } });
    expect(isError(ok)).toBe(false);
  });
});
