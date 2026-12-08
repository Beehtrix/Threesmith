import { describe, expect, it } from "vitest";
import { review } from "../src/review/review.js";
import { checkAssets } from "../src/scan/assets.js";
import { collect } from "../src/review/source.js";
import { triage } from "../src/doctor/triage.js";

// The site (docs/index.html) shows the agent-mistakes example: keep what it says about it true.
describe("examples shown on the site", () => {
  it("agent-mistakes: 3 review errors, 2 asset paths that 404, the doctor's groups", () => {
    const dir = "examples/agent-mistakes";
    const r = review({ path: dir });
    expect(r.counts.error).toBe(3);
    const a = checkAssets(dir, collect(dir).files);
    expect(a.problems.filter((p) => p.severity === "error").map((p) => p.kind).sort()).toEqual(["case", "missing"]);
    const t = triage(dir);
    expect(t.groups.map((g) => g.id)).toEqual(expect.arrayContaining(["blank", "assets", "api"]));
  });

  it("agent-mistakes-fixed: 100/100 and every asset found", () => {
    const dir = "examples/agent-mistakes-fixed";
    const r = review({ path: dir });
    expect(r.score).toBe(100);
    expect(r.findings).toEqual([]);
    expect(checkAssets(dir, collect(dir).files).problems).toEqual([]);
  });

  it("shader-mistakes: 4 review errors, the four shader rules", () => {
    const dir = "examples/shader-mistakes";
    const r = review({ path: dir });
    expect(r.counts.error).toBe(4);
    expect(r.findings.filter((f) => f.severity === "error").map((f) => f.rule).sort()).toEqual([
      "shader-builtin-redeclared",
      "shader-glsl3-legacy",
      "shader-uniform-not-object",
      "shader-version-directive",
    ]);
  });

  it("layout-mistakes and -fixed: 100/100 in the review, their mistakes are in the world (docs/layout.md, test/layout.test.ts)", () => {
    for (const dir of ["examples/layout-mistakes", "examples/layout-mistakes-fixed"]) {
      const r = review({ path: dir });
      expect(r.score, dir).toBe(100);
      expect(r.findings, dir).toEqual([]);
    }
  });

  it("shader-mistakes-fixed: 100/100 and no findings", () => {
    const dir = "examples/shader-mistakes-fixed";
    const r = review({ path: dir });
    expect(r.score).toBe(100);
    expect(r.findings).toEqual([]);
  });
});
