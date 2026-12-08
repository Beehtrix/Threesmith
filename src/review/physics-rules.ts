import { esc, loopBodies, splitTop, callArgs } from "./parse.js";
import { bindings, directlyIn, everything, importsFrom } from "./extra-util.js";
import type { SourceFile } from "./source.js";
import type { Ctx, Rule } from "./types.js";

/**
 * Rules for the two physics engines three.js projects use most: Rapier (`@dimforge/rapier3d`, `-compat`, 2D) and
 * cannon-es. They read the files that import the engine, whether or not those files import three.
 */

const RAPIER = /^@dimforge\/rapier(?:2d|3d)(?:-compat|-simd|-deterministic)?(?:-compat)?$/;
const RAPIER_COMPAT = /^@dimforge\/rapier(?:2d|3d)(?:-[\w-]+)?-compat$/;
const CANNON = /^cannon(?:-es)?$/;

function physicsFiles(ctx: Ctx): { f: SourceFile; rapier: boolean; cannon: boolean }[] {
  return ctx.files.map((f) => ({ f, rapier: importsFrom(f, RAPIER), cannon: importsFrom(f, CANNON) })).filter((x) => x.rapier || x.cannon);
}

/** A frame time that differs from frame to frame: `delta`, `dt`, `clock.getDelta()`, `timer.getDelta()`. */
const FRAME_TIME = String.raw`(?:delta|dt|deltaTime|deltaSeconds|frameTime|elapsed)\b|[\w$.]*\bgetDelta\s*\(\s*\)`;

/** Variables that hold a physics body: `new CANNON.Body(`, `world.createRigidBody(`. */
function bodyNames(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(/(?:(?:const|let|var)\s+|this\.|\b)([A-Za-z_$][\w$]*)\s*=\s*(?:new\s+(?:[\w$]+\.)?Body\s*\(|[\w$]+(?:\.[\w$]+){0,6}\.createRigidBody\s*\()/g)) out.add(m[1] as string);
  return out;
}

export const PHYSICS_RULES: Rule[] = [
  {
    id: "physics-variable-timestep",
    category: "correctness",
    severity: "warn",
    title: "Physics stepped with the frame time",
    message: "The physics world is stepped with the frame's delta time, so the simulation changes with the frame rate: objects tunnel through walls on a slow frame and results differ per machine.",
    fix: "Step with a fixed timestep and let the engine catch up: cannon-es `world.fixedStep()` or `world.step(1 / 60, delta, 3)`; Rapier: keep `world.timestep` constant and call `world.step()` in an accumulator loop (`acc += delta; while (acc >= world.timestep) { world.step(); acc -= world.timestep; }`).",
    check(ctx, report) {
      for (const { f, rapier, cannon } of physicsFiles(ctx)) {
        if (cannon) {
          for (const m of f.text.matchAll(/\.\s*step\s*\(/g)) {
            const a = callArgs(f.text, (m.index ?? 0) + m[0].length - 1);
            if (!a) continue;
            const parts = splitTop(f.text.slice(a.start, a.end));
            if (parts.length === 1 && new RegExp(String.raw`^\s*(?:${FRAME_TIME})\s*$`).test(parts[0]?.text ?? "")) {
              report(f, m.index ?? 0, { message: "`world.step(delta)` with one argument advances cannon-es by the frame time itself, so the simulation changes with the frame rate and fast bodies tunnel on a slow frame.", fix: "world.fixedStep(); (or world.step(1 / 60, delta, 3): a fixed step, the frame time, and the most sub-steps to catch up)." });
            }
          }
        }
        if (rapier) {
          for (const m of f.text.matchAll(new RegExp(String.raw`\.\s*timestep\s*=(?!=)\s*(?:Math\.min\s*\(\s*)?(?:${FRAME_TIME})`, "g"))) {
            report(f, m.index ?? 0, { message: "`world.timestep` is set to the frame time, so Rapier simulates a different step every frame: results change with the frame rate and are no longer reproducible.", fix: "Leave world.timestep at a constant (1 / 60) and step in an accumulator loop: acc += delta; while (acc >= world.timestep) { world.step(); acc -= world.timestep; }" });
          }
        }
      }
    },
  },
  {
    id: "rapier-init-not-awaited",
    category: "correctness",
    severity: "error",
    title: "RAPIER.init() is not awaited",
    message: "`RAPIER.init()` loads the WebAssembly module and returns a promise; without `await` the next line uses Rapier before it is ready and throws (\"Cannot read properties of undefined\" from the wasm bindings).",
    fix: "await RAPIER.init(); before the first RAPIER call (in an async function or with top-level await), or RAPIER.init().then(start).",
    check(ctx, report) {
      for (const f of ctx.files) {
        if (!importsFrom(f, RAPIER_COMPAT)) continue;
        const b = bindings(f, RAPIER_COMPAT);
        const names = [...b.namespaces];
        if (!names.length) continue;
        const re = new RegExp(String.raw`(?<![\w$.])(?:${names.map(esc).join("|")})\s*\.\s*init\s*\(\s*\)`, "g");
        for (const m of f.text.matchAll(re)) {
          const at = m.index ?? 0;
          const before = f.text.slice(Math.max(0, at - 30), at);
          const after = f.text.slice(at + m[0].length, at + m[0].length + 30);
          // only a bare statement: awaited, returned, stored, passed on or chained promises are fine
          const prev = before.trimEnd();
          if (prev !== "" && !/[;{})]$/.test(prev)) continue;
          if (/^\s*\.\s*(?:then|catch|finally)\b/.test(after)) continue;
          report(f, at);
        }
      }
    },
  },
  {
    id: "physics-body-in-loop",
    category: "performance",
    severity: "error",
    title: "Physics body or collider created every frame",
    message: "A rigid body, collider or physics world is created on every frame, so the world fills with thousands of bodies within seconds and each step gets slower.",
    fix: "Create bodies and colliders once at startup (or when something spawns) and move them in the loop with setTranslation / body.position.set.",
    check(ctx, report) {
      for (const { f } of physicsFiles(ctx)) {
        for (const b of loopBodies(f)) {
          const body = f.text.slice(b.start, b.end);
          for (const m of body.matchAll(/\.\s*(?:createRigidBody|createCollider)\s*\(|new\s+(?:[\w$]+\.)?(?:World|Body)\s*\(/g)) {
            const at = b.start + (m.index ?? 0);
            // inside an `if` or a callback it is a spawn, which is fine
            if (directlyIn(f.text, b.start, at)) report(f, at);
          }
        }
      }
    },
  },
  {
    id: "physics-sync-before-step",
    category: "correctness",
    severity: "warn",
    title: "Meshes copied from the bodies before the world is stepped",
    message: "The mesh is copied from its physics body before `world.step()` in the same frame, so what is drawn is always one physics step behind (visible as lag and jitter against the camera).",
    fix: "Step the world first, then copy position and quaternion from each body to its mesh, then render.",
    check(ctx, report) {
      for (const { f } of physicsFiles(ctx)) {
        const bodies = bodyNames(f.text);
        const names = [...bodies].map(esc).join("|");
        const res = [/\.\s*(?:position|quaternion)\s*\.\s*copy\s*\(\s*[^()\n]{1,80}?\.\s*(?:translation|rotation)\s*\(\s*\)/g];
        if (names) res.push(new RegExp(String.raw`\.\s*(?:position|quaternion)\s*\.\s*copy\s*\(\s*(?:this\.)?(?:${names})\s*\.\s*(?:position|quaternion)\b`, "g"));
        for (const b of loopBodies(f)) {
          const body = f.text.slice(b.start, b.end);
          const step = /\.\s*(?:step|fixedStep)\s*\(/.exec(body);
          if (!step) continue;
          let first = -1;
          for (const re of res) for (const m of body.matchAll(re)) if (first < 0 || (m.index ?? 0) < first) first = m.index ?? 0;
          if (first >= 0 && first < step.index) report(f, b.start + first);
        }
      }
    },
  },
  {
    id: "rapier-world-not-freed",
    category: "lifecycle",
    severity: "warn",
    title: "Rapier world is never freed",
    message: "The page tears the scene down but never calls `world.free()`: a Rapier world lives in WebAssembly memory, which the garbage collector does not reclaim, so every remount leaks the whole world.",
    fix: "Call world.free() where the renderer is disposed (and free an EventQueue or a debug render pipeline the same way).",
    check(ctx, report) {
      const all = everything(ctx);
      if (/\.\s*free\s*\(\s*\)/.test(all)) return;
      // only where the project shows a teardown: without one there is nothing to hook the free() to
      if (!/\.\s*dispose\s*\(\s*\)|\bcancelAnimationFrame\s*\(|setAnimationLoop\s*\(\s*null\s*\)|\bonUnmounted\s*\(|\bonBeforeUnmount\s*\(|\bonDestroy\s*\(|\bcomponentWillUnmount\b|\bdisconnectedCallback\b/.test(all)) return;
      for (const { f, rapier } of physicsFiles(ctx)) {
        if (!rapier) continue;
        const b = bindings(f, RAPIER);
        const ns = b.namespaces.map(esc);
        const world = [...b.names].filter(([, imported]) => imported === "World").map(([local]) => esc(local));
        const alt = [...ns.map((n) => String.raw`${n}\s*\.\s*World`), ...world].join("|");
        if (!alt) continue;
        for (const m of f.text.matchAll(new RegExp(String.raw`new\s+(?:${alt})\s*\(`, "g"))) report(f, m.index ?? 0);
      }
    },
  },
];
