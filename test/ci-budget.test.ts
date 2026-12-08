import { describe, expect, it, vi } from "vitest";
import { project } from "./helpers.js";

// the page check passes; perf measured frames but could not read the load (LOAD_EVAL gave null), as after a navigation
vi.mock("../src/check/check.js", async (orig) => ({
  ...((await orig()) as object),
  check: async () => ({ ok: true, stats: { canvases: 1, contexts: ["webgl2"], backend: "webgl", frames: 10, threeRevision: "180" }, issues: [] }),
}));
vi.mock("../src/check/perf.js", async (orig) => ({
  ...((await orig()) as object),
  perf: async (o: { loadBudget?: object }) => ({
    ok: !Object.keys(o.loadBudget ?? {}).length,
    verdict: Object.keys(o.loadBudget ?? {}).length ? "over budget" : "ok",
    frames: 120,
    frame: { p50: 16, p95: 17, p99: 18, max: 20, mean: 16 },
    script: { p50: 1, p95: 1, p99: 1, max: 1, mean: 1 },
    calls: { avg: 5, max: 5 },
    triangles: { avg: 10, max: 10 },
    programs: 2,
    geometries: 2,
    textures: 0,
    budgets: [{ metric: "calls", limit: 50, actual: 5, ok: true }],
    slowest: [],
    regressed: false,
    url: "x",
    name: "x",
    seconds: 3,
    file: "",
    saved: false,
    issues: [],
    note: "",
  }),
}));

const { ci } = await import("../src/ci.js");

describe("ci budget when the load could not be read", () => {
  it("fails and says the load limits were not judged, instead of passing", async () => {
    const dir = project({ "main.js": "export const a = 1;\n" });
    const r = await ci({ path: dir, failOn: "none", check: { target: dir }, budget: { firstFrameMs: 3000, calls: 50 }, scenarios: false });
    expect(r.ok).toBe(false);
    expect(r.reasons).toEqual(["budget: the load could not be read from the page, so the load limits (firstFrameMs) were not judged"]);
    expect(r.markdown).toContain("load limits not judged");
    // frame limits alone need no load
    const frames = await ci({ path: dir, failOn: "none", check: { target: dir }, budget: { calls: 50 }, scenarios: false });
    expect(frames.reasons).toEqual([]);
    expect(frames.ok).toBe(true);
  });
});
