import { callArgs, splitTop } from "./parse.js";
import { everything, functionBodyAfter, tagEnd } from "./extra-util.js";
import type { Rule } from "./types.js";

/**
 * Canvas accessibility (what axe's and Lighthouse's canvas checks look for, read from the source) and the cost of
 * picking. A canvas is a black box to a screen reader and to the keyboard unless the page says what it shows and
 * makes it reachable, so these are `info` and `warn`: they never fail a build by themselves. The page-side twin,
 * which measures the running page, is `check --a11y`.
 */

const LABELLED = /\baria-label(?:ledby)?\b|\baria-hidden\b|\brole\s*=|\btitle\s*=|\bfallback\s*=|\{\s*\.\.\./;

/** Pointer events that act on a click or a press (hover and drag-to-orbit are not actions a keyboard user misses). */
const PRESS = "click|dblclick|pointerdown|pointerup|mousedown|mouseup|touchstart|touchend";

export const INTERACTION_RULES: Rule[] = [
  {
    id: "canvas-no-fallback",
    category: "correctness",
    severity: "info",
    title: "Canvas without a label or fallback content",
    message: "This canvas has no text alternative: a screen reader announces nothing for it, and a browser without WebGL shows an empty box.",
    fix: 'Say what it shows: <canvas role="img" aria-label="Rotating 3D model of the product">Your browser cannot show this 3D view.</canvas> (R3F: <Canvas role="img" aria-label="..." fallback={<p>...</p>}>; aria-hidden="true" for decoration).',
    check(ctx, report) {
      for (const f of ctx.files) {
        if (!f.usesThree && !/\.html?$/.test(f.path)) continue;
        for (const m of f.text.matchAll(/<canvas\b/g)) {
          const at = m.index ?? 0;
          const end = tagEnd(f.text, at);
          if (end < 0) continue;
          const attrs = f.text.slice(at, end + 1);
          if (LABELLED.test(attrs)) continue;
          // fallback content between the tags counts
          if (!attrs.endsWith("/>") && !/^\s*<\/canvas\s*>/.test(f.text.slice(end + 1, end + 200))) continue;
          report(f, at);
        }
        if (!f.r3f) continue;
        for (const m of f.text.matchAll(/<Canvas\b/g)) {
          const at = m.index ?? 0;
          const end = tagEnd(f.text, at);
          if (end < 0 || LABELLED.test(f.text.slice(at, end + 1))) continue;
          report(f, at, { message: "This <Canvas> has no text alternative: a screen reader announces nothing for the scene, and a browser without WebGL shows an empty box." });
        }
      }
    },
  },
  {
    id: "motion-no-reduced-motion",
    category: "correctness",
    severity: "info",
    title: "Automatic motion that ignores prefers-reduced-motion",
    message: "The scene moves by itself all the time (auto-rotation), and the project never reads `prefers-reduced-motion`, so people who asked their system for less motion still get it (WCAG 2.2.2, 2.3.3).",
    fix: "const still = matchMedia('(prefers-reduced-motion: reduce)').matches; controls.autoRotate = !still; (and listen for its 'change' event).",
    check(ctx, report) {
      if (/prefers-reduced-motion|\buseReducedMotion\b|\breducedMotion\b|\bprefersReducedMotion\b/i.test(ctx.files.map((f) => f.raw).join("\n"))) return;
      for (const f of ctx.three) {
        for (const m of f.text.matchAll(/\.\s*autoRotate\s*=(?!=)\s*true\b|<(?:OrbitControls|CameraControls|TrackballControls|MapControls|PresentationControls)\b[^<>]{0,400}?\bautoRotate\b(?!\s*=\s*\{\s*false\s*\})/g)) {
          report(f, (m.index ?? 0) + m[0].search(/autoRotate/));
        }
      }
    },
  },
  {
    id: "canvas-pointer-no-keyboard",
    category: "correctness",
    severity: "info",
    title: "Canvas acts on clicks but cannot be reached with the keyboard",
    message: "The canvas handles clicks or presses, but the project gives it no `tabindex` and listens for no key: someone who cannot use a pointer cannot focus the canvas or trigger what the click does (WCAG 2.1.1).",
    fix: "renderer.domElement.tabIndex = 0; and handle 'keydown' (Enter/Space for the action, arrows to move the selection), or offer the same actions as real buttons next to the canvas.",
    check(ctx, report) {
      const all = everything(ctx);
      if (/\btabindex\b|\btabIndex\b|['"]key(?:down|up|press)['"]|\bonKey(?:Down|Up|Press)\b|\bon:key(?:down|up)\b|@key(?:down|up)\b|\bKeyboardControls\b|\buseKeyboardControls\b/.test(all)) return;
      const re = new RegExp(String.raw`(?:\.\s*domElement|\bcanvas)\s*\.\s*addEventListener\s*\(\s*['"](?:${PRESS})['"]`, "g");
      for (const f of ctx.three) for (const m of f.text.matchAll(re)) report(f, m.index ?? 0);
    },
  },
  {
    id: "raycast-pointermove-no-bvh",
    category: "performance",
    severity: "warn",
    title: "Raycast against loaded models on every pointer move, without a BVH",
    message: "This raycast runs on every pointermove event (often several per frame) and three tests every triangle of every mesh it is given. Against loaded models that is milliseconds per event, so the page stutters while the pointer moves.",
    fix: "Add three-mesh-bvh (geometry.computeBoundsTree(); mesh.raycast = acceleratedRaycast; raycaster.firstHitOnly = true; drei: <Bvh firstHitOnly>), or only store the pointer in the handler and raycast once per frame in the loop.",
    check(ctx, report) {
      const all = everything(ctx);
      if (/three-mesh-bvh|\bcomputeBoundsTree\b|\bacceleratedRaycast\b|\bMeshBVH\b|<Bvh\b|\bfirstHitOnly\b/.test(all)) return;
      // "large meshes": the project loads models, whose triangle counts the code does not bound
      if (!/\b(?:GLTFLoader|FBXLoader|OBJLoader|PLYLoader|STLLoader|ColladaLoader|useGLTF|useFBX)\b/.test(ctx.all)) return;
      for (const f of ctx.three) {
        for (const m of f.text.matchAll(/\.\s*addEventListener\s*\(\s*['"](?:pointermove|mousemove|touchmove)['"]\s*,/g)) {
          const from = (m.index ?? 0) + m[0].length;
          let body = functionBodyAfter(f.text, from);
          if (!body) {
            // a named handler: function onMove(...) { ... } in the same file
            const args = callArgs(f.text, f.text.indexOf("(", (m.index ?? 0) + 1));
            const name = args ? /^\s*([\w$]+)\s*$/.exec(splitTop(f.text.slice(args.start, args.end))[1]?.text ?? "")?.[1] : undefined;
            const decl = name ? new RegExp(String.raw`(?:function\s+${name}\s*|(?:const|let|var)\s+${name}\s*=\s*)`).exec(f.text) : null;
            if (decl) body = functionBodyAfter(f.text, decl[0].startsWith("function") ? decl.index : decl.index + decl[0].length);
          }
          if (!body) continue;
          const code = f.text.slice(body.start, body.end);
          // throttled by hand: a frame request, a timer or a timestamp check in the handler
          if (/\brequestAnimationFrame\s*\(|\bsetTimeout\s*\(|\bperformance\.now\s*\(|\bDate\.now\s*\(|\bthrottle\b|\bdebounce\b/.test(code)) continue;
          const hit = /\.\s*intersectObjects?\s*\(/.exec(code);
          if (hit) report(f, body.start + hit.index);
        }
      }
    },
  },
];
