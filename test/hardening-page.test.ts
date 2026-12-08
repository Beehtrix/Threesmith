import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { findChromium } from "../src/check/browser.js";
import { capture, captureName } from "../src/check/capture.js";
import { check } from "../src/check/check.js";
import { look } from "../src/check/look.js";
import { MAX_ISSUES } from "../src/check/page.js";
import { perf } from "../src/check/perf.js";
import { play } from "../src/check/play.js";
import { assertFileName, assertNoLinks, insideDir } from "../src/project/names.js";
import { project } from "./helpers.js";
import { CAN_SYMLINK } from "./model-helpers.js";

const have = !!findChromium();
const html = (script: string) => project({ "index.html": `<!doctype html><html><body><canvas></canvas><script>${script}</script></body></html>` });

describe("names that become files under .threesmith", () => {
  it("refuses folders, paths and characters no file name may hold", () => {
    for (const bad of [".", "..", "...", "", " ", "a/b", "..\\x", "../../../../x", "a:b", "x\u0000y", "name.", " lead"]) expect(() => assertFileName(bad, "the name"), JSON.stringify(bad)).toThrow();
    for (const good of ["home", "home-page_2", "v1.2", "a b"]) expect(assertFileName(good, "the name")).toBe(good);
  });

  it("insideDir refuses the folder itself and anything above it", () => {
    const base = join(tmpdir(), "ts-names");
    expect(insideDir(base, "x", "a.png")).toBe(join(base, "a.png"));
    for (const bad of [".", "..", "../x", "a/../.."]) expect(() => insideDir(base, "x", bad), bad).toThrow(/would leave/);
  });

  it("a capture name is one folder inside capture/", () => {
    expect(captureName(undefined)).toBe("capture");
    expect(captureName("intro shot")).toBe("intro-shot");
    for (const bad of ["..", ".", "../x", "a/b", "---"]) expect(() => captureName(bad), bad).toThrow();
  });
});

/** A project whose .threesmith/<folder> is a link to a folder outside it, which holds files of its own. */
function linkedState(folder: string): { dir: string; keep: string } {
  const victim = project({ "capture/keep.txt": "mine", "home.png": "mine" });
  const dir = project({ "index.html": `<!doctype html><html><body><canvas width="64" height="64"></canvas><script>const g = document.querySelector('canvas').getContext('2d'); let i = 0; (function f() { g.fillStyle = 'hsl(' + (i++ % 360) + ',80%,50%)'; g.fillRect(0, 0, 64, 64); requestAnimationFrame(f); })();</script></body></html>` });
  mkdirSync(join(dir, ".threesmith"), { recursive: true });
  symlinkSync(victim, join(dir, ".threesmith", folder), "dir");
  return { dir, keep: victim };
}

describe.skipIf(!CAN_SYMLINK)("links in the state folder", () => {
  it("assertNoLinks refuses a linked state folder or a linked folder below it, and passes plain or missing ones", () => {
    const { dir } = linkedState("capture");
    const state = join(dir, ".threesmith");
    expect(() => assertNoLinks(state, join(state, "capture", "capture"), "the capture folder")).toThrow(/symbolic link/);
    expect(() => assertNoLinks(state, join(state, "baselines", "home.png"), "the baseline")).not.toThrow();
    const outer = project({ "real/x.txt": "x" });
    symlinkSync(join(outer, "real"), join(outer, "state"), "dir");
    expect(() => assertNoLinks(join(outer, "state"), join(outer, "state", "capture"), "the capture folder")).toThrow(/symbolic link/);
    expect(() => assertNoLinks(state, join(dir, "elsewhere"), "x")).toThrow(/would leave/);
  });
});

describe.skipIf(!have || !CAN_SYMLINK)("page commands never delete or write through a link in .threesmith", () => {
  it("capture refuses a linked capture folder and leaves what it points at alone", async () => {
    const { dir, keep } = linkedState("capture");
    await expect(capture({ target: dir, seconds: 0.1, fps: 10, wait: 100 })).rejects.toThrow(/symbolic link/);
    expect(readFileSync(join(keep, "capture", "keep.txt"), "utf8")).toBe("mine");
  }, 60_000);

  it("a baseline is not written through a linked baselines folder", async () => {
    const { dir, keep } = linkedState("baselines");
    await expect(check({ target: dir, wait: 100, baseline: "home", updateBaseline: true })).rejects.toThrow(/symbolic link/);
    expect(readFileSync(join(keep, "home.png"), "utf8")).toBe("mine");
  }, 60_000);
});

describe("page commands", () => {
  it("answer path not found for a folder that is not there, and create nothing", async () => {
    const missing = join(mkdtempSync(join(tmpdir(), "ts-missing-")), "nope");
    for (const run of [() => check({ target: missing }), () => perf({ target: missing }), () => look({ target: missing }), () => play({ target: missing }), () => capture({ target: missing })]) {
      await expect(run()).rejects.toThrow(/^path not found: /);
    }
    expect(existsSync(missing)).toBe(false);
  });

  it("answer path not found for a file instead of ENOTDIR", async () => {
    const dir = html("");
    await expect(check({ target: join(dir, "index.html") })).rejects.toThrow(/path not found: .*is a file; pass the folder/);
    expect(existsSync(join(dir, ".threesmith"))).toBe(false);
  });

  it("refuse a baseline or capture name that is a path before the browser starts", async () => {
    const dir = html("");
    await expect(check({ target: dir, baseline: "../../../../x" })).rejects.toThrow(/baseline name/);
    await expect(check({ target: dir, baseline: ".." })).rejects.toThrow(/baseline name/);
    mkdirSync(join(dir, ".threesmith", "baselines"), { recursive: true });
    writeFileSync(join(dir, ".threesmith", "baselines", "keep.png"), "x");
    await expect(capture({ target: dir, name: ".." })).rejects.toThrow(/capture name/);
    await expect(capture({ target: dir, name: "." })).rejects.toThrow(/capture name/);
    expect(existsSync(join(dir, ".threesmith", "baselines", "keep.png"))).toBe(true);
  });
});

describe.skipIf(!have)("a page that misbehaves", () => {
  it("an endless loop ends the check with page-hung instead of hanging", async () => {
    const dir = html("setTimeout(() => { while (true) {} }, 200)");
    const t0 = Date.now();
    const r = await check({ target: dir, wait: 600, callTimeoutMs: 2500 });
    expect(Date.now() - t0).toBeLessThan(40_000);
    expect(r.ok).toBe(false);
    expect(r.issues.map((i) => i.kind)).toContain("page-hung");
  }, 60_000);

  it("the deadline stops a run that takes too long", async () => {
    const dir = html("");
    const r = await check({ target: dir, wait: 20_000, deadlineMs: 1500 });
    expect(r.ok).toBe(false);
    expect(r.issues.find((i) => i.kind === "page-hung")?.message).toMatch(/took more than/);
  }, 30_000);

  it("a page that logs errors in a loop gives a capped list", async () => {
    const dir = html('setInterval(() => { for (let i = 0; i < 2000; i++) console.error("spam " + "x".repeat(500) + i) }, 10)');
    const r = await check({ target: dir, wait: 800, callTimeoutMs: 6000 });
    expect(r.issues.length).toBeLessThanOrEqual(MAX_ISSUES + 8);
    expect(r.issues.map((i) => i.kind)).toContain("too-many-issues");
    expect(Math.max(...r.issues.map((i) => i.message.length))).toBeLessThanOrEqual(700);
  }, 60_000);

  it("a cancelled call closes the browser and rejects", async () => {
    const dir = html("");
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 700);
    const t0 = Date.now();
    await expect(check({ target: dir, wait: 20_000, signal: ac.signal })).rejects.toThrow(/cancelled/);
    expect(Date.now() - t0).toBeLessThan(15_000);
  }, 30_000);
});
