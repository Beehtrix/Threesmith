import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { blankStrings } from "../src/check/bundle-cost.js";
import { maskStrings } from "../src/review/extra-util.js";
import { review } from "../src/review/review.js";
import { makeSourceFile, regexEnd, regexScan } from "../src/review/source.js";
import { project } from "./helpers.js";

/** Milliseconds `run` takes. */
const time = (run: () => unknown): number => {
  const t = performance.now();
  run();
  return performance.now() - t;
};

// Quadratic scans took minutes on these inputs (a 120 KB line of `(/[` took 16 s); linear ones take well under a second.
const LIMIT = 4000;

describe("source scans stay linear on hostile one-line files", () => {
  it("regexEnd still reads normal literals and classes", () => {
    expect(regexEnd("a=/[/]x/g;", 2)).toBe(9);
    expect(regexEnd("a=(/[/]x/g);", 3, regexScan())).toBe(10);
    expect(regexEnd("a = b / c;", 6)).toBe(-1);
    // a class that never closes: no literal, and a later class on that line is answered from the scan
    const text = "x=(/[a(/[b\ny=(/[c]/g)";
    const scan = regexScan();
    expect(regexEnd(text, 3, scan)).toBe(-1);
    expect(scan).toEqual({ from: 4, to: 10 });
    expect(regexEnd(text, 7, scan)).toBe(-1);
    expect(regexEnd(text, 14, scan)).toBe(20);
  });

  it("an unclosed regex class repeated over 900 KB", () => {
    const src = `x=${"(/[".repeat(300_000)}`;
    expect(time(() => makeSourceFile("a.js", src))).toBeLessThan(LIMIT);
    expect(time(() => maskStrings(src))).toBeLessThan(LIMIT);
    expect(time(() => blankStrings(src))).toBeLessThan(LIMIT);
  });

  it("R3F component scopes over unclosed parameter lists", () => {
    for (const [name, unit] of [
      ["A.jsx", "function A("],
      ["B.jsx", "const A = ("],
      ["C.js", "function animate("],
    ] as const) {
      const dir = project({ "package.json": "{}", [name]: `import { Canvas, useFrame } from '@react-three/fiber';\nimport * as THREE from 'three';\n${unit.repeat(Math.floor(800_000 / unit.length))}` });
      expect(time(() => review({ path: dir })), name).toBeLessThan(LIMIT);
    }
  });

  it("the bounded patterns still find a component with destructured props", () => {
    const dir = project({ "package.json": "{}" });
    writeFileSync(
      join(dir, "Box.jsx"),
      "import { useFrame } from '@react-three/fiber';\nimport { useState } from 'react';\nexport const Box = memo(function Box({ a, b }) {\n  if (a) { const [x] = useState(0); }\n  return <mesh />;\n});\n",
    );
    expect(review({ path: dir }).findings.map((f) => f.rule)).toContain("r3f-conditional-hook");
  });
});
