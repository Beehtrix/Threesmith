# CLI cookbook

One real example and its output for each command, in the order of `threesmith --help`.
Run from the repository root, after `npm ci && npm run build`; `node dist/cli.js` is
the same as `threesmith`.

Three projects are used, so every reader can repeat each command:

- `examples/agent-mistakes` — a small project full of typical mistakes. The commands
  that diagnose a project run on it, so you see real findings.
- `examples/demo` — a small working scene. The commands that measure a running page
  run on it, so you see real numbers.
- `examples/layout-mistakes` — a street corner whose code is fine and whose world is not
  (`layout` runs on it; `examples/layout-mistakes-fixed` is the same scene fixed).

The outputs below are real, run against three r187. Long outputs are cut to the first
10 to 15 lines, marked with `...`. Ports (`127.0.0.1:5173`) and frame timings change
from run to run, and absolute paths inside the repository are shown as `.`.
The commands that open a page need Chromium once
(`npx playwright-core install chromium`; `threesmith doctor --env` shows what is
missing). Frame times come from SwiftShader, WebGL rasterized on the CPU in headless
mode: compare them before and after on the same machine, not with a real GPU.
Several commands exit 1 when they find problems — the output is the point.

## api

Look up a three.js class, constant or member in the installed version — the signature,
what it does, and the parameters, read from `node_modules/three`.

```sh
threesmith api WebGLRenderer.setSize
```

```
# WebGLRenderer.setSize (three r187 (0.187.0))

`setSize( width, height, updateStyle? )`

Resizes the output canvas to (width, height) with device pixel ratio taken
into account, and also sets the viewport to fit that size, starting in (0,
0). Setting `updateStyle` to false prevents any style changes to the output canvas.
- `width`: number – The width in logical pixels.
- `height`: number – The height in logical pixels.
- `updateStyle`: boolean (optional) – Whether to update the `style` attribute of the canvas or not.
```

Worth knowing: `--full` prints the full class description, `--json` prints JSON.

## search

Search the installed three.js API by name when you are not sure what something is called.

```sh
threesmith search box --limit 3
```

```
# Matches in three r187

- `Box3` (class, `three`) – Represents an axis-aligned bounding box (AABB) in 3D space.
- `Box2` (class, `three`) – Represents an axis-aligned bounding box (AABB) in 2D space.
- `BoxHelper` (class, `three`) – Helper object to graphically show the world-axis-aligned bounding box around an object.
```

Worth knowing: `--members` also searches method and property names, `--limit <n>`
caps the results (default 15).

## review

A scored review of the three.js code in a directory or file: each finding with the rule,
the fix, and a score per category.

```sh
threesmith review examples/agent-mistakes --compact
```

```
review 73/100 (C), three r187: 2 three.js file(s), 3 error(s), 8 warning(s), 3 note(s)
correctness 54 · api 81 · performance 85 · lifecycle 93 · color 75
main.js:7 error [output-encoding] `outputEncoding` was replaced by `outputColorSpace`. Fix: renderer.outputColorSpace = THREE.SRGBColorSpace (the default since r152, so usually delete the line).
main.js:18 error [buffer-geometry-alias] `BoxBufferGeometry` and friends were renamed; the plain name is the BufferGeometry now. Fix: Drop the 'Buffer': BoxBufferGeometry -> BoxGeometry, PlaneBufferGeometry -> PlaneGeometry, ...
main.js:27 error [add-gltf-result] GLTFLoader hands over an object holding scene, animations and cameras, not an Object3D: scene.add(gltf) logs "object not an instance of THREE.Object3D" and the model never shows. Fix: scene.add( gltf.scene );
main.js:6 warn [no-resize-handling] A renderer and camera exist but nothing reacts to a resize (no resize listener or ResizeObserver). Fix: On resize: camera.aspect = w / h; camera.updateProjectionMatrix(); renderer.setSize(w, h);
main.js:8 warn [pixel-ratio-uncapped] `setPixelRatio(devicePixelRatio)` renders up to 9-16x the pixels on high-density screens. Fix: renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
main.js:15 warn [controls-no-element] Controls created without a DOM element listen to nothing (since r175 they need one), so mouse and touch do nothing. Fix: new OrbitControls( camera, renderer.domElement ), or call controls.connect( element ) later.
main.js:16 warn [controls-damping-no-update] `enableDamping` only works when controls.update() runs every frame. Fix: Call controls.update() inside the animation loop.
main.js:19 warn [rotation-degrees] Rotations are in radians; 45 here is about 7 turns, not 45 degrees. Fix: Use radians: THREE.MathUtils.degToRad( 45 ) (Math.PI / 4).
main.js:23 warn [texture-colorspace-missing] Textures loaded with TextureLoader are used as color maps but `colorSpace` is never set, so colors look washed out or too dark. Fix: texture.colorSpace = THREE.SRGBColorSpace; (not for normal/roughness/metalness data maps).
main.js:29 warn [clip-action-unused] clipAction() only creates the action; nothing plays until .play() is called on it. Fix: mixer.clipAction( clip ).play();
...
```

Worth knowing: `--compact` prints one line per finding; `--fail-on <severity>` exits 1
on findings of that severity or worse.

## fix

Apply the mechanical fixes of the review — renames with the same meaning. A dry run
unless `--write`, so this shows what would change first.

```sh
threesmith fix examples/agent-mistakes
```

```
Would fix 5 place(s) in 2 file(s) (add --write to apply):
  index.html: 1 (addons-path)
  main.js: 4 (addons-path, buffer-geometry-alias, output-encoding, pixel-ratio-uncapped)
Run `threesmith review` again; the rest needs a decision.
```

Worth knowing: `--write` applies the fixes, as one undoable step (`threesmith undo`
takes it back); `--only <rules>` limits it to comma separated rule ids.

## migrate

Plan a move from one three release to another: the changes per release that apply to
this code, a TO DO list, and what will look different. Without `--from` it stops and
asks, because it could not tell which release the code was written for.

```sh
threesmith migrate examples/agent-mistakes --from r150
```

```
Threesmith migrate: r150 -> r187 (installed r187)
4 change(s) in 2 release(s) apply to this code (rename 1, appearance 3). 0 place(s) need hand work, 1 write: true rewrites (three_fix renames included).

Plan:
  r152 rename     [output-color-space] outputEncoding is outputColorSpace: 1 place(s), first main.js:7 (write)
  r152 appearance [color-management-on] Colour management is on by default: 2 place(s), first main.js:18
  r181 appearance [pbr-indirect-specular] PBR indirect specular light is computed differently: 3 place(s), first main.js:4
  r181 appearance [rough-pbr-brighter] Rough PBR materials (roughness > 0.5) are brighter: 3 place(s), first main.js:4

Will look different:
  r152 [color-management-on] Colour management is on by default. 1 hex colour(s) in the code are sRGB and converted to linear now. 1 texture load(s) (load main.js:22) and 0 colorSpace assignment(s): give colour maps texture.colorSpace = SRGBColorSpace. Hex and CSS colours are sRGB and converted now, and colour textures need colorSpace = SRGBColorSpace: colours that were tuned by eye may look different.
...
```

Worth knowing: `--to <release>` moves to a release other than the installed one;
`--write` makes the exact rewrites (undoable).

## check

Open a page in headless Chromium (software WebGL 2) and report problems: page errors,
a blank frame, a scene that never renders. This is the command the site runs on the
mistakes project. It exits 1 because the page fails.

```sh
threesmith check examples/agent-mistakes --root . --wait 1500
```

```
Threesmith check: FAIL – http://127.0.0.1:5173/examples/agent-mistakes/index.html
canvases 1 · contexts webgl2 · frames 0 · three r187
backend WebGL 2 · adapter ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)
✖ [page-error] THREE.BoxBufferGeometry is not a constructor
    why: The class was removed or renamed (Geometry, Face3, *BufferGeometry), or it is an addon used as THREE.X without importing it.
    fix: Use the current name and import addons explicitly. three_api tells whether it exists and where.
    `BoxBufferGeometry` does not exist in three r187. Did you mean `BufferGeometry`?
✖ [blank] The screenshot is 100.0% one color: nothing visible was drawn (no lights, camera inside the object, or nothing added to the scene?).
✖ [scene] The renderer exists but render() was never called. Fix: Call renderer.render(scene, camera) every frame, for example in renderer.setAnimationLoop(...).
✖ [scene] No camera was found for the scene. Fix: Create a PerspectiveCamera and pass it to renderer.render(scene, camera).
✖ [scene] The rendered scene has no meshes, points, lines or sprites. Fix: Add your objects with scene.add(object) (for loaded models: scene.add(gltf.scene) inside the load callback).
...
```

`--root .` serves the repository root, because the page imports three from
`/node_modules/...` — without it the import is a 404. Worth knowing: `--baseline <name>`
compares with (or creates) a screenshot baseline, `--wait <ms>` lets the scene run
longer first.

A page that never answers ends the check instead of hanging it: an endless loop is
reported as `[page-hung]` after 30 s, a renderer that ran out of memory as
`[page-crashed]`, and a page that logs errors in a loop is cut off at 200 problems.
A folder that does not exist is `path not found` (exit code 2); nothing is created.

`--a11y` also checks canvas accessibility on the running page: a text alternative, a
scene that keeps moving under `prefers-reduced-motion: reduce`, and a canvas that acts
on presses but cannot be reached with the keyboard. These are warnings and infos; they
never fail the check. The demo canvas has no label:

```sh
threesmith check examples/demo --root . --a11y
```

```
Threesmith check: PASS – http://127.0.0.1:5173/examples/demo/index.html
canvases 1 · contexts webgl2 · frames 103 · three r187
backend WebGL 2 · adapter ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)
accessibility: 1 canvas(es), 1 finding(s) · motion 0%
▲ [a11y/canvas-no-fallback] canvas[0] (800x600) has no text alternative: no aria-label, aria-labelledby, title or fallback content, so a screen reader announces nothing for it.
    fix: renderer.domElement.setAttribute("role", "img"); renderer.domElement.setAttribute("aria-label", "<what the scene shows>"); (aria-hidden="true" when it is decoration).
screenshot: ./examples/demo/.threesmith/last.png
```

`--shaders` runs no page: it compiles every `ShaderMaterial` and `RawShaderMaterial`
whose shaders are literal strings with the installed three's chunks, and maps each
GLSL error to the file and line of the source. On the shader example:

```sh
threesmith check examples/shader-mistakes --shaders
```

```
Threesmith shaders: FAIL – 1 ShaderMaterial(s) in the source, 1 compiled with three 0.187.0 (WebGL 2), 1 failed, 0 skipped
✖ main.js:15 ShaderMaterial
    main.js:21 vertex: 'projectionMatrix' : redefinition
      uniform mat4 projectionMatrix;
    main.js:29 fragment: 'version' : #version directive must occur before anything else, except for comments and white space
      #version 300 es
    main.js:35 fragment: 'gl_FragColor' : undeclared identifier
      gl_FragColor = vec4( colour, 1.0 );
...
```

Template strings with `${}`, shaders built at run time, `onBeforeCompile` and node
materials are listed as skipped.

## capture

Frames of the page, 1/fps apart on the deterministic clock, with a contact sheet —
and the ffmpeg line for an .mp4. The demo scene does not move, so every frame is the
same; add steps for a page that animates. `capture` has no `--root` option, so the
target here is the repository root and `--entry` points at the page.

```sh
threesmith capture . --entry examples/demo/index.html --seconds 1
```

```
30 frame(s) at 30 fps (800x600, deterministic clock) in .threesmith/capture/capture
motion: 0% of the pixels change per frame on average, 0% at most
▲ Nothing moves: every frame is the same. The loop does not animate, or the animation waits for input (add steps).
contact sheet: .threesmith/capture/capture/sheet.png
video: ffmpeg -y -framerate 30 -i .threesmith/capture/capture/frame-%04d.png -pix_fmt yuv420p -preset veryfast .threesmith/capture/capture/capture.mp4
```

Worth knowing: `--video` encodes the .mp4 with ffmpeg; `--steps <json>` runs steps
first (see `play`).

## look

The frame as text: brightness, background, and per object how much of the frame it
shows, where it is, whether the edge cuts it, and what hides it.

```sh
threesmith look examples/demo --root .
```

```
Frame 800x600: mean luma 74/255, 0% near black, 0% near white, background 41%.
Content: from 0%,33% to 100%,100% of the frame, weight at the bottom.
Objects (share of the frame it really shows; place; cut by the edge; hidden):
  1. Mesh: 53% at the bottom, cut right/left/bottom, 10% hidden by Mesh #2, luma 110
  2. Mesh #2: 6.2% at the centre, luma 114
· [cut] Mesh, the largest object, is cut by the right and left and bottom edge of the frame.
Measured with renderer.render(scene, camera) at a small size: post-processing passes are not in the numbers.
```

On a page with no camera (like `examples/agent-mistakes`) there is nothing to measure:
`✖ [no-scene] Nothing to measure: no camera. Run three_check or three_inspect first.`
Worth knowing: `--expect <claim...>` judges claims on the same numbers, for example
`"car visible >= 5%"`; `--annotate <file>` also writes the frame with numbered boxes.

`--overdraw [n]` adds one additive pass that counts the surfaces on each pixel (depth
complexity: the depth test is off), with the objects that fill the most:

```sh
threesmith look examples/demo --root . --overdraw
```

```
...
Overdraw 800x600: 0.648 layers per pixel on average (1.099 where something is drawn), max 2; 0% of the frame above 4 layers (>=2: 5.8%, >=4: 0%, >=8: 0%), 41% empty.
Most pixels filled (screens, all layers; share of the frame covered; most layers on one pixel):
  Mesh: 0.586 screens, covers 59%, max 1
  Mesh #2: 0.062 screens, covers 6.2%, max 1
...
```

Claims work on it too: `"overdraw avg <= 2.5"`, `"overdraw max <= 12"`,
`"overdraw over <= 20%"`.

## layout

Is the world built right, not only drawn? Reads every triangle of the live scene and
names what floats above or is sunk into what it stands on, what cuts through another
object, which surfaces z-fight and what is far off its real size, each with the move
that fixes it; the claims of a spec file pass or fail. `examples/layout-mistakes` is a
street corner that renders without an error and scores 100/100 in the review:

```sh
threesmith layout examples/layout-mistakes --spec examples/layout-mistakes/layout.json
```

```
Threesmith layout: FAIL – http://127.0.0.1:5173/examples/layout-mistakes/index.html
10 object(s), scene 56.83 across, tolerance 0.057; 640 triangles read; ground: Ground
▲ [sunk] Car is sunk 0.75 into Road (50% of its height of 1.5).
    fix: its origin is at its centre (BoxGeometry, SphereGeometry and most primitives are centred): raise it by half its height, Car.position.y += 0.75, or move the geometry up once with geometry.translate(0, 0.75, 0)
▲ [floating] Crate floats 0.3 above Table: none of its 4 lowest points touches it.
    fix: lower Crate by 0.3 (world y; Crate.position.y -= 0.3 when its parent is not scaled)
▲ [intersecting] Lamp post and Bench cut through each other deeply: their surfaces cross 32+ time(s) around (-5.97, 0.45, 2.08), overlap 0.5 x 0.95 x 0.3.
    fix: move Lamp post by +0.3 along z (or Bench by -0.3) to clear their boxes
▲ [z-fighting] Road and Ground lie in one plane (y = 0) over about 240 square units: the depth buffer cannot tell them apart and they flicker.
    fix: move Road 0.03 off the plane (along its normal [0, 1, 0]), or set polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 on its material
▲ [scale] Tree is 0.09 units at its largest; a tree is 4-60 m: about 44x too small.
    fix: Tree.scale.multiplyScalar(44) (or fix the units where the model is exported)
▲ [black] Robot renders black (luma 1/255) although its material colour is light (0.723) and the frame is not dark: it is metal (metalness 1) with no environment map to reflect, so it shows black.
    fix: give the scene an environment (scene.environment = pmrem.fromScene(new RoomEnvironment()).texture) or lower Robot's metalness
Claims: 4/10 hold
  ✗ Car on Road (0.75 into Road)
      fix: raise Car by 0.75
  ✗ Crate on Table (0.3 above Table)
      fix: lower Crate by 0.3
  ✓ Lamp post near Bench within 2 (boxes touch or overlap)
  ✗ Lamp post not intersecting Bench (surfaces cross, overlap 0.3 along z)
      fix: move Lamp post by +0.36 along z to clear Bench
  ✗ Robot faces camera (165° off, measured on its +Z)
      fix: Robot.lookAt(camera.position), or turn it to rotation.y ≈ -0.266 rad in world space (a model made facing -Z needs + Math.PI)
  ✗ Robot lit (luma 1/255)
      fix: light Robot: a light that reaches it, scene.environment, or check its normals and metalness
  ✗ Tree height 4..30 (height 0.09)
      fix: Tree.scale.multiplyScalar(44.4) for height 4
  ✓ Car real size (4.2 at its largest; a car is 3.4-5.3 m)
  ✓ Bench left of Car (x -6 vs 0 across the view)
  ✓ count Wheel == 4 (4 match)
Objects (size w x h x d; bottom; resting on):
  Ground: 40 x 0 x 40; y 0; ground
  Road: 6 x 0 x 40; y 0; on Ground
  Car: 4.2 x 1.5 x 1.9; y -0.75; 0.75 into Road
  ...
```

Exit code 1: six claims of the spec failed. On `examples/layout-mistakes-fixed` the same
spec gives `Threesmith layout: OK`, no findings and 10/10 claims.
Worth knowing: `--expect <claim...>` adds claims (`"Crate on Table"`, `"Lamp left of
Bench"`, `"Robot faces camera"`, `"Car upright"`, `"Car real size"`, `"Tree height 4..12"`,
`"count Tree* >= 3"`, and `look`'s `"car visible >= 5%"`); `--allow <glob...>` leaves
objects alone that float on purpose; `--checks floating,sunk` picks the automatic checks;
`--strict` exits 1 on any finding. The guide: [layout.md](layout.md).

## inspect

Open the page headless and show the live scene graph, camera, renderer stats, GPU memory
growth — and why objects are not visible. On the mistakes project there is nothing to see.

```sh
threesmith inspect examples/agent-mistakes --root .
```

```
Why it may not look right:
✖ [never-rendered] The renderer exists but render() was never called.
    fix: Call renderer.render(scene, camera) every frame, for example in renderer.setAnimationLoop(...).
✖ [no-camera] No camera was found for the scene.
    fix: Create a PerspectiveCamera and pass it to renderer.render(scene, camera).
✖ [empty-scene] The rendered scene has no meshes, points, lines or sprites.
    fix: Add your objects with scene.add(object) (for loaded models: scene.add(gltf.scene) inside the load callback).

WebGLRenderer: canvas 800x600 @1, 0 draw calls, 0 triangles, 0 geometries, 0 textures, 0 shader programs
GPU memory over 1500 ms: geometries 0 -> 0, textures 0 -> 0

Scene graph (1 objects, 0 meshes, 0 lights):
Scene
...
```

Worth knowing: `--nodes <n>` caps the scene nodes printed (default 80);
`--steps <json>` runs steps before inspecting.

## explain

Explain a three.js error or warning — console, build or test output — with the likely
cause and the fix. It reads stdin when no text is given.

```sh
threesmith explain "THREE.GLTFLoader: No DRACOLoader instance provided."
```

```
A compressed model without its decoder [decoder-path]
  cause: The model uses Draco, KTX2 or Meshopt compression, and the loader has no decoder configured.
  fix: new DRACOLoader().setDecoderPath('/draco/'), gltfLoader.setDRACOLoader(...); for KTX2: ktx2Loader.setTranscoderPath(...).detectSupport(renderer). Copy the decoder files from three/examples/jsm/libs/.
```

Worth knowing: `-p <dir>` pins the answer to that project, for exact names and
import paths.

## play

Run steps in the page headless, watch values in the live scene and judge claims. Here
one step waits 30 frames on the deterministic clock; the run passes.

```sh
threesmith play examples/demo --root . --wait 1500 --step '[{"type":"frames","n":30}]'
```

```
Threesmith play: PASS – http://127.0.0.1:5173/examples/demo/index.html
1 step in 3816 ms, 27 frames · three r187 · last frame 3 draw calls, 26 triangles
steps:
    1 frames 30  @82ms f0
screenshot: examples/demo/.threesmith/play.png
```

Worth knowing: `--expect <claim...>` judges claims, for example
`"$('player').position.y > 1 @ end"`; `--save` keeps a passing run as a scenario
for `threesmith scenario`. A page that raycasts also gets the raycast timing: how many
casts ran, what they cost, the frame that spent the most on them, and the costliest
objects with their triangle count and whether the geometry has a three-mesh-bvh bounds
tree. The demo never casts, so nothing is printed.

## scenario

List or run the scenarios kept in `.threesmith/scenarios` — regression tests made from
play runs. This project has none yet.

```sh
threesmith scenario list -p examples/agent-mistakes
```

```
No scenarios.
```

Worth knowing: `scenario run` runs them (one scenario by name, or all);
`--junit <file>` also writes JUnit XML.

## perf

Measure draw calls, triangles, programs, textures and frame times against a budget and
the last run. The demo is a still scene on SwiftShader, so frame times are large and
the run still passes — read them before and after a change, on the same machine.

```sh
threesmith perf examples/demo --root . --seconds 2
```

```
Threesmith perf: OK – http://127.0.0.1:5173/examples/demo/index.html (index, 13 frames in 2s)
frame ms   p50 113.7  p95 391.6  p99 391.6  max 391.6   (9 fps median)
script ms  p50 0.8  p95 3.7  p99 3.7   max 3.7   (JS inside requestAnimationFrame)
draw calls avg 3 max 3 · triangles avg 26 max 26 · programs 2 · geometries 2 · textures 3 · JS heap 4.1 MB
slowest frames:
  frame 0 @392ms: 391.6 ms (script 1.1 ms, 3 calls): outside the frame callbacks: rasterizing (fill rate, shadows, post-processing), garbage collection or timers
  frame 8 @1591ms: 294.9 ms (script 0.6 ms, 3 calls): outside the frame callbacks: rasterizing (fill rate, shadows, post-processing), garbage collection or timers
  frame 5 @1182ms: 293.3 ms (script 0.8 ms, 3 calls): outside the frame callbacks: rasterizing (fill rate, shadows, post-processing), garbage collection or timers
  frame 1 @589ms: 197 ms (script 1 ms, 3 calls): outside the frame callbacks: rasterizing (fill rate, shadows, post-processing), garbage collection or timers
  frame 12 @1993ms: 183.8 ms (script 0.6 ms, 3 calls): outside the frame callbacks: rasterizing (fill rate, shadows, post-processing), garbage collection or timers
cost per object (2 drawn, the most triangles first):
  Mesh: 12 triangles, 1 call(s)
  Mesh: 2 triangles, 1 call(s)
...
```

Worth knowing: `--budget <list>` sets limits, for example `frameMs=40,textures=64`;
the first run becomes the baseline for the next. A key it does not know stops with
exit code 2 and the list of valid keys.

`--load` also measures the load of the page: the first frame with something on it,
time waiting on shader compiles, long tasks, and bytes and requests per asset type.
The budget keys `firstFrameMs`, `longTaskMs`, `blockingMs`, `shaderMs`, `loadKb`,
`scriptKb`, `modelKb`, `textureKb` and `requests` turn it on:

```sh
threesmith perf examples/demo --root . --seconds 2 --load
```

```
...
load: first frame with something on it at 259 ms (first draw call 115 ms) · DOMContentLoaded 95 ms · load event 96 ms
  shaders: 2 program(s), 16 ms waited on the compiler
  long tasks: 1, longest 168 ms, 118 ms over 50 ms in total; worst: 168 ms @96ms
  bytes: 2085.5 KB in 5 request(s): script 2085.1 KB (3), document 0.4 KB (1), other 0 KB (1)
  largest: /node_modules/three/build/three.core.js 1440.2 KB, /node_modules/three/build/three.module.js 643.5 KB, /examples/demo/main.js 1.4 KB, /examples/demo/index.html 0.4 KB, /favicon.ico 0 KB
```

`--trace` measures nothing over time; it lists the draw calls of one frame, with the
state changed before each one and hints on what to merge or instance
(`--trace-offset` and `--trace-limit` page through a long list):

```sh
threesmith perf examples/demo --root . --trace
```

```
Threesmith draw trace: OK – http://127.0.0.1:5173/examples/demo/index.html
one animation frame: 3 draw(s), 26 triangles, 2 program(s), 3 material(s), 2 geometries, 2 target(s); program changed 1x, 13 state change(s), 0 redundant, 14 uniform upload(s), 0 buffer/texture upload(s)
▲ [shadow] 1 of the 3 draws are shadow map passes into 1 map(s): castShadow only on what needs it, and shadowMap.autoUpdate = false for a scene that stands still.
#  [target] object · material · program · geometry · state set before the draw
1 [rt1 512x512 shadow] Mesh · MeshDepthMaterial · prog 0 MeshDepthMaterial · 12 tris · +cull +program +scissor +target +vao +viewport
2 [screen] Mesh · MeshStandardMaterial · prog 1 MeshStandardMaterial · 12 tris · +cull +program +scissor +target +vao +viewport · 7 uniforms
3 [screen] Mesh · MeshStandardMaterial · prog 1 MeshStandardMaterial · 2 tris · +vao · 7 uniforms
```

## device

Run the page as on a phone, tablet or low-end laptop: pixel ratio, CPU slow-down,
clamped WebGL limits. The default profile is a mid-range phone.

```sh
threesmith device examples/demo --root . --seconds 1
```

```
Threesmith device: OK on phone (a mid-range phone: 390x844 CSS pixels at DPR 3, touch, CPU 4x slower, textures up to 4096) – http://127.0.0.1:5173/examples/demo/index.html
canvas 980x2121 CSS at pixel ratio 1 = 980x2121 pixels
frames 2: frame ms p50 23.5 p95 689.1 max 689.1, script ms p95 5.7 (CPU 4x slower) · draw calls 3 · triangles 26
textures: 10 upload(s), about 2 MB (budget 256 MB), limit 4096
warn [device-viewport-meta] The page lays out 980 CSS pixels wide on a 390-wide phone: without <meta name="viewport"> mobile browsers zoom out a desktop layout, so the canvas and every touch target are drawn small and more pixels are rendered. Fix: <meta name="viewport" content="width=device-width, initial-scale=1"> in the page head.
note: the profile is a preset to test against, not a real device. Frame times come from SwiftShader (WebGL rasterized on the CPU, headless): compare them before/after on the same machine, not with a real GPU. Draw calls, triangles, programs, geometries and textures are exact.
```

Worth knowing: `--profile <name>` picks `phone`, `tablet`, `low-end-laptop` or a
`.json` profile; `--lose-context` also loses and restores the WebGL context.

## compare

Run the page on two three.js releases (installed and `--with`) and compare by meaning —
picture, scene, renderer info and console — each change annotated with the migration
note that explains it. The mistakes page looks the same on r187 and r186.

```sh
threesmith compare examples/agent-mistakes --root . --with previous --wait 1500
```

```
Threesmith compare: OK r187 (0.187.0, installed) → r186 (0.186.1, cache): no difference – http://127.0.0.1:5173/examples/agent-mistakes/index.html
  r187 (0.187.0, installed): page says r187; 1 objects; calls 0, triangles 0, programs 0, textures 0; 1 error(s), 0 warning(s); luminance 22.9
  r186 (0.186.1, cache): page says r186; 1 objects; calls 0, triangles 0, programs 0, textures 0; 1 error(s), 0 warning(s); luminance 22.9
Same picture, scene, renderer.info and console on both releases.
screenshots: examples/agent-mistakes/.threesmith/compare/r187-0.187.0.png | examples/agent-mistakes/.threesmith/compare/r186-0.186.1.png
note: Both runs use the deterministic clock (seed, fixed_dt) and SwiftShader; renderer.info counts are exact. A change no migration entry explains is a probable regression, or a change the migration data does not cover yet.
```

The other release is fetched once with `npm pack` and cached; this run says `cache`
because an earlier run had already fetched it — on a first run it says `npm` instead.
Worth knowing: `--bisect <range>` halves over a range of
releases to the first that changes or breaks the page.

## leaks

Repeat a cycle of steps and report what grows per cycle — GPU resources never disposed,
by type. The cycle here waits 30 frames; after two cycles nothing grows.

```sh
threesmith leaks examples/demo --root . --cycles 2 --cycle '[{"type":"frames","n":30}]'
```

```
Threesmith leaks: OK – http://127.0.0.1:5173/examples/demo/index.html (2 of 2 cycles, counted from cycle 1, after garbage collection)
per cycle: geometries 0 (2 -> 2), textures 0 (3 -> 3), programs 0 (2 -> 2)
           scene objects 0 (5 -> 5), scenes alive 0 (1 -> 1), never disposed 0 (8 -> 8), JS heap KB +29 GROWING (3160 -> 3189)
```

Worth knowing: `--budget <list>` sets the growth allowed per cycle; `--setup <json>`
runs steps before the first cycle.

## build

Run the project's build, check the output (copies of three, missing assets, sub-path
URLs, decoders) and open the built page headless. This project has no build script,
so that is what it reports.

```sh
threesmith build examples/agent-mistakes
```

```
Threesmith build: FAIL – ./examples/agent-mistakes (unknown)
✖ [no-build-script] package.json has no "build" script.
    fix: Add one, e.g. "build": "vite build", or pass the script name.
```

Worth knowing: `--script <name>` picks another package.json script;
`--no-check` skips the headless check of the built page. On a project that builds,
the report also says what three costs to import: source bytes per `three/addons/...`
import, an `import * as THREE` whose namespace escapes (so the bundler keeps all of
three), `three` next to `three/webgpu`, and a second installed copy of three, each with
file:line and the fix. With a source map, the bundled bytes of three are split into
core, addons and the WebGPU build.

## model

3D models for three.js without Blender, as twelve subcommands. The file-taking ones
below all use the same car, built first with `model build`.

### model build

Build a `.glb` from a kind or a spec file. The build is undoable with
`threesmith undo`.

```sh
threesmith model build car -o /tmp/car.glb
```

```
wrote /tmp/car.glb: built car.glb: 995 KB, 14,302 triangles, 139 nodes, 2.22 x 1.46 x 4.43 m (x y z), lint 100/100 (checked as vehicle.wheeled.car)
Model lint: car.glb (14,302 triangles, 139 nodes)
overall: 100/100
  geometry      99  1 infos
  materials    100  no findings
  performance  100  no findings
  rig          100  no findings
  loading      100  no findings
  archetype    100  no findings

findings (1):
  +1 more (infos and the rest: use --detail full)
```

Worth knowing: `--param <k=v...>` changes parameters, for example
`--param length=4.5 color=#c22`; `--spec <file>` builds from a JSON spec instead.

### model view

A model as text: front, side and top views, parts with sizes, parts that do not touch.

```sh
threesmith model view /tmp/car.glb
```

```
/tmp/car.glb: 14,302 triangles, 139 nodes, size 2.22 x 1.46 x 4.43 m (x y z), lowest point y = -0.00

Scale: 1 character = 0.092 m wide and 0.18 m tall, the same in every view.
In three.js a camera looks down -z by default: placed at +z, it sees the model's front; +y is up.

FRONT (from +z, the model's front; its left is on the right)
    GDDDDDDDDDDDDDDF
   DGDDDDDDDDDDDDDDFF
lllGDDDDDDDDDDDDDDDDFkkkk
 lABBAABBAABBBBAABAABAk
  XAAXAAYYYYYYYYAAAAAA
  AAAAAAYYYYYYYYAAAAAA
...
```

### model render

A turntable picture of a `.glb`/`.gltf`, drawn by the project's own three.js: views
around the model on one contact sheet, with fixed lighting. Needs Chromium and three
installed next to the model (or `--three node_modules/three`).

```sh
threesmith model render /tmp/car.glb --three node_modules/three
```

```
Threesmith model render: OK – car.glb with three 0.187.0
8 view(s) on a 1030x514 sheet (256 px each, 168 kB), left to right, top to bottom, 4 per row:
  1 0° front · 2 45° front-left · 3 90° left side · 4 135° back-left · 5 180° back · 6 225° back-right · 7 270° right side · 8 315° front-right
model 2.225 x 1.46 x 4.431 (x y z) · 14302 triangles · 116 draw calls
picture: /tmp/.threesmith/renders/car.png
```

Options: `--views <n>` (1 to 16), `--size <px>` per view (64 to 512), `--elevation <deg>`,
`-o <file>.png` (written through the journal), `--json`.

### model inspect

What is in a `.glb`/`.gltf` and which three.js loaders and decoders it needs.

```sh
threesmith model inspect /tmp/car.glb
```

```
model: /tmp/car.glb (1.0 MB, Threesmith)
  14,302 triangles, 139 nodes, 14 materials, 0 textures, 0 animations
  size: 2.225 m wide (x), 1.460 m high (y), 4.430 m long (z)
  lowest point y = -0.000, x from -1.112 to 1.112, z from -2.209 to 2.221
  three.js: about 116 draw calls (one per mesh and material), 0 skins, 0 cameras
  loads with: a plain GLTFLoader (no decoders)

nodes:
  Car
    Body [mesh Body, 806 tris]
    Hood
      Panel [mesh Panel, 220 tris]
    Trunk
...
```

Worth knowing: `--json` prints the same as JSON, without the vertex and index arrays
and with long lists cut at `--limit` (default 100; `truncated` gives the totals);
`--raw` adds every position, normal and index.

### model needs

The decoders a model needs, and whether the project's code sets them up. This one
needs none.

```sh
threesmith model needs /tmp/car.glb
```

```
/tmp/car.glb: uses no extensions
  A plain GLTFLoader reads it: no decoders to set up.

loader code:
  import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

  const gltfLoader = new GLTFLoader();
  const gltf = await gltfLoader.loadAsync('/car.glb');
  scene.add(gltf.scene);

model setup: every model's loader needs are set up in the source.
```

### model code

Code that loads a `.glb` with the decoders it needs and hands back its parts,
materials and animations: an ES module, or a React Three Fiber component with `--r3f`.

```sh
threesmith model code /tmp/car.glb
```

```
// car.glb: 14302 triangles, 14 material(s), 0 animation(s). Made by threesmith model code.
import { AnimationMixer } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

export const URL = "./car.glb";
export const PARTS = ["Car","Body","Hood","Panel","Trunk","Panel_1","Glass","Roof","PillarA_L","PillarA_R","PillarB_L","PillarB_R","PillarC_L","PillarC_R","BeltTrim_L","BeltTrim_R","Door_L","Skin","Handle","Door_R","Skin_1","Handle_1","DoorRear_L","Skin_2","Handle_2","DoorRear_R","Skin_3","Handle_3","Wheels","Wheel_FL","Tyre","Rim","Disc","Spoke1","Spoke2","Spoke3","Spoke4","Spoke5","Hub","Cap","Wheel_FR","Tyre_1","Rim_1","Disc_1","Spoke1_1","Spoke2_1","Spoke3_1","Spoke4_1","Spoke5_1","Hub_1","Cap_1","Wheel_RL","Tyre_2","Rim_2","Disc_2","Spoke1_2","Spoke2_2","Spoke3_2","Spoke4_2","Spoke5_2","Hub_2","Cap_2","Wheel_RR","Tyre_3","Rim_3","Disc_3","Spoke1_3","Spoke2_3","Spoke3_3","Spoke4_3","Spoke5_3","Hub_3","Cap_3","WellFront_L","WellFront_R","WellRear_L","WellRear_R","Headlight_L","Lens","Strip","Projector1","Projector2","Headlight_R","Lens_1","Strip_1","Projector1_1","Projector2_1","Grille","Frame","Slat1","Slat2","Slat3","Slat4","Slat5","Surround","Intake","Foglight_L","Foglight_R","PlateFront","Taillight_L","Lens_2","Reverse","Taillight_R","Lens_3","Reverse_1","TailStrip","PlateRear","Diffuser","Exhaust_L","Exhaust_R","Mirror_L","Arm","Housing","Face","Signal","Mirror_R","Arm_1","Housing_1","Face_1","Signal_1","Wiper_L","Wiper_R","Antenna","Interior","Tub","Dash","Seat_L","Back","Headrest","Seat_R","Back_1","Headrest_1","Bench","RearHeadrest_L","RearHeadrest_R","SteeringWheel","Ring","Spokes","Boss"];
export const CLIPS = [];

/**
 * Loads car.glb and returns its root, its parts by their name in the file, its materials by name, and one
 * action per animation (call mixer.update(delta) every frame). dispose() frees its GPU memory.
 */
export async function loadCar(onProgress) {
  const gltfLoader = new GLTFLoader();
  const gltf = await gltfLoader.loadAsync(URL, onProgress);
...
```

### model lint

Score a model for the web; `--archetype` also checks it is what it should be.

```sh
threesmith model lint /tmp/car.glb
```

```
Model lint: /tmp/car.glb (14,302 triangles, 139 nodes)
overall: 100/100
  geometry      99  1 infos
  materials    100  no findings
  performance  100  no findings
  rig          100  no findings
  loading      100  no findings

findings (1):
  +1 more (infos and the rest: use --detail full)
```

### model identify

What a thing is: parts, pivots, size, variants (English or Dutch).

```sh
threesmith model identify /tmp/car.glb
```

```
identify: "/tmp/car.glb"

car (vehicle.wheeled.car): A passenger car.
  is a: thing > vehicle > vehicle.wheeled > vehicle.wheeled.car
  typical size in metres: length 3.4-5.3, width 1.6-2, height 1.3-1.9  [class C: general knowledge: typical production range, not a standard for passenger cars (city car to large SUV); wheel diameter about 0.55-0.80 m]

parts:
  needs  Body (body).
  needs  Wheel x4 (wheel; spin about x; pivot at the hub). Front wheels also steer about y.
  needs  Glass (glazing). Windscreen and windows, as a separate transparent material.
  maybe  Door x2-5 (door; hinge about y; pivot at the hinge). Hinged at the front edge, about a vertical axis.
  maybe  Hood x1 (panel; hinge about x; pivot at the hinge).
...
```

### model brief

One page before you build a thing: where to start, which parts it needs, how to change it.

```sh
threesmith model brief /tmp/car.glb
```

```
brief: "/tmp/car.glb"  ->  car (vehicle.wheeled.car)
  A passenger car.
  size in metres: length 3.4-5.3, width 1.6-2, height 1.3-1.9 (class C: general knowledge: typical production range, not a standard for passenger cars (city car to large SUV); wheel diameter about 0.55-0.80 m)

1. START FROM
  A ready-made kind exists for this archetype. Check it is what you want; change its parameters or edit its spec:
  - car: A four-door saloon: a body lofted from its side silhouette with real wheel arches and rounded shoulders, a glass greenhouse with roof and pillars over a visible interior, four doors, hood and trunk lid on their hinges, alloy wheels with the pivot at the hub, light clusters, grille and mirrors.
      threesmith model build car -o car.glb   (length=4.4, width=1.8, wheelRadius=0.33, tyreWidth=0.22)
  To change the shape itself: threesmith model recipes car > my.spec.json, edit it, then threesmith model build --spec my.spec.json -o m.glb
  Library: 30 ready-made base recipes of this thing, e.g. vehicles/car-coupe-black, vehicles/car-coupe-orange, vehicles/car-coupe-silver
      threesmith model library --archetype vehicle.wheeled.car   (search: model library "<words>"; copy one: model library <id> --spec > my.spec.json)
...
```

### model spec

The model spec format and an example. A spec is JSON that describes a model as a tree
of named parts; `model build --spec` builds from it.

```sh
threesmith model spec
```

```
A model spec is JSON that describes a model as a tree of named parts.

  { "version": 1, "archetype": "vehicle.wheeled.car",
    "params":    [ { "name": "width", "type": "number", "default": 1.8, "min": 1, "max": 3 } ],
    "materials": { "my_paint": { "color": [0.1, 0.2, 0.6], "metallic": 0.3, "roughness": 0.4 } },
    "nodes":     [ <node>, ... ] }

"archetype" (optional) says what the model is; `model build` then checks it against what `model identify` told you about that thing.

A node has a "name" and any of these (every node becomes an Object3D with the same name: gltf.scene.getObjectByName("Wheel_FL")):
  shape      box | cylinder | ellipsoid | lathe | loft | extrude | roof | tube   (no shape = an empty pivot or group)
  material   a preset (see below) or one from "materials"; children inherit it. "paint_{scheme}" picks the material by an
             enum param (scheme = "red" gives paint_red), so one node can wear every colour option
...
```

### model kinds

Every ready-made kind with its parameters. The list is long (110 kinds); the first two:

```sh
threesmith model kinds
```

```
house: A house or small building: walls, roof, windows, a door and an optional chimney.
  width = 8 (min 3, max 40)  Width in metres (x).
  depth = 10 (min 3, max 40)  Depth in metres (z). The front, with the door, faces +z (the glTF front, which GLTFLoader keeps).
  floors = 2 (min 1, max 12)  Number of floors.
  floorHeight = 2.8 (min 2.2, max 5)  Height of one floor in metres.
  roof = gable (flat|gable|hip)  Roof shape.
  roofRise = 2.5 (min 0.5, max 10)  Height of the ridge above the eaves (gable and hip).
  overhang = 0.4 (min 0, max 2)  How far the roof sticks out past the walls.
  windowsPerFloor = 3 (min 0, max 12)  Windows per floor on the front and back.
  windowsPerSide = 2 (min 0, max 12)  Windows per floor on the two side walls.
  chimney = true  Add a chimney (gable and hip roofs only).
  seed = 1 (min 0, max 1000000)  Picks the wall and door colours; the same seed gives the same house.
terrain: A heightmap terrain tile: a grid of ground heights from seeded noise (plains, hills, mountains or an island), with smooth normals, an optional lake and an optional river. Tiles with the same seed, tileSize and resolution continue each other exactly, so a world can be cut into tiles.
...
```

### model recipes

The ready-made recipes, or the full spec of one to edit (`model recipes car`).

```sh
threesmith model recipes
```

```
airliner  (aircraft.fixed-wing.airliner, 3 parameters)
  A twin-engine passenger jet: a round fuselage with a curved nose and upswept tail cone, cockpit glazing and a row of cabin windows, doors, swept tapered wings with dihedral, winglets, ailerons and flap track fairings, turbofans with a fan and exhaust cone under the wings on pylons, a fin with rudder, a tailplane with elevators, a belly fairing, nav lights and landing gear with twin wheels.
airship  (aircraft.lighter-than-air.airship, 7 parameters)
  An airship moored on the ground, 75 m long and 15 m across by default (a Zeppelin NT is 75 m): a streamlined envelope with a blunt nose, a long tapering tail, a mooring cone and four X-tail fins with hinged ruddervators. Style 0 is a classic silver zeppelin with a streamlined control car (window bands, windscreen, landing wheel) and engine cars on struts with pusher propellers; style 1 is steampunk: a canvas envelope with brass bands and a wooden boat gondola on ropes with a cabin, portholes, a funnel, brass rails and outrigger engines with wooden propellers. Nose +Z, resting on y = 0.
ambulance  (vehicle.wheeled.ambulance, 9 parameters)
  A modern European box ambulance: a van cab with a sloping bonnet, raked windscreen, glazed doors, mirrors, wheel arch trims and an interior with seats, dash and steering wheel; behind it a wider and taller patient compartment with a peak over the cab carrying a light bar, blue corner beacons and side flashers, battenburg checks or a red stripe, frosted windows, side lockers, a sliding side door, rear doors hinged at the outer edges, tall rear light clusters, a rear step and grab rails; underneath a ladder chassis, axles, fuel tank and exhaust, on steel van wheels, twin at the rear.
apartment  (building.apartment, 3 parameters)
  A block of flats: a long brick block on a dark plinth with a flat roof behind a parapet with aluminium coping, framed windows with sills on every floor front and back, balconies with glass balustrades on the +Z front, a glazed stair core in the middle of the front with the entrance, a canopy and steps at its foot, gable windows, and a stair housing, plant and solar panels on the roof.
arcade-cabinet  (machine.arcade-cabinet, 9 parameters)
  A classic upright arcade cabinet (a Midway Pac-Man is 1.73 x 0.64 x 0.86 m): plywood side panels with the stepped profile, side art and chrome T-molding, a lit marquee, a tilted monitor behind a black bezel with a maze game on screen and a speaker grille, a control panel with one or two joysticks (pivot at the base), fire and start buttons, and a coin door hinged on its left edge with coin mechanisms, reject buttons and a return cup; a service door and vents at the back. Three colour schemes. Faces +Z, stands on y = 0.
...
```

### model library

The asset library: 1000 ready-made base models, each a spec with parameters that builds
clean and that you can copy and change.

```sh
threesmith model library car
```

```
vehicles/car-coupe-black  Black coupe  (length, width, height, wheelRadius)
vehicles/car-coupe-orange  Orange coupe  (length, width, height, wheelRadius)
vehicles/car-coupe-silver  Silver coupe  (length, width, height, wheelRadius)
vehicles/car-estate-green  Green estate  (length, width, height, wheelRadius)
vehicles/car-estate-grey  Grey estate  (length, width, height, wheelRadius)
vehicles/car-estate-white  White estate  (length, width, height, wheelRadius)
vehicles/car-hatchback-red  Red hatchback  (length, width, height, wheelRadius)
vehicles/car-hatchback-sky-blue  Sky blue hatchback  (length, width, height, wheelRadius)
vehicles/car-hatchback-white  White hatchback  (length, width, height, wheelRadius)
vehicles/car-hatchback-yellow  Yellow hatchback  (length, width, height, wheelRadius)
vehicles/car-mpv-blue  Blue MPV  (length, width, height, wheelRadius)
vehicles/car-mpv-grey  Grey MPV  (length, width, height, wheelRadius)
...
```

Worth knowing: `model library <id> --spec` prints the spec of one model, so you can
copy it and change it; `model library --archetype <archetype>` lists one kind of thing.

## ci

Review (and optionally the headless check) in one receipt, for CI and pull requests.
This one fails on the review alone.

```sh
threesmith ci examples/agent-mistakes
```

```
## Threesmith receipt: ❌ fail

- review has errors

### Threesmith review: 73/100 (C)

Checked against three r187. 2 three.js files · 3 errors · 8 warnings · 3 notes.

| Category | Score |
| --- | ---: |
| correctness | 54 |
| api | 81 |
| performance | 85 |
| lifecycle | 93 |
| color | 75 |

| | Where | Rule | Fix |
| --- | --- | --- | --- |
| ✖ | `main.js:7` | `output-encoding` | renderer.outputColorSpace = THREE.SRGBColorSpace (the default since r152, so usually delete the line). |
...
```

Worth knowing: `--check <target>` also runs the headless check on a folder or URL;
`--min-score <n>` fails below that score; `--budget <list>` measures the `--check`
page and fails over a limit (`--budget firstFrameMs=3000,calls=200`), with a Budget
section in the receipt. The GitHub Action posts this receipt on pull requests (input
`budget` for the limits).

## doctor

What is wrong in this project and in which order to fix it — grouped by cause, with
next steps — then what Threesmith needs here (Node, three, Playwright, Chromium with
WebGL). The mistakes project has five errors and eight warnings.

```sh
threesmith doctor examples/agent-mistakes
```

```
Threesmith doctor: 5 error(s), 8 warning(s), review 73/100 (C), three r187, none (import map / CDN)

1. ✖ Why the scene shows nothing (or nothing right) (1): nothing else can be judged while the picture is black or empty
   [add-gltf-result] main.js:27
     GLTFLoader hands over an object holding scene, animations and cameras, not an Object3D: scene.add(gltf) logs "object not an instance of THREE.Object3D" and the model never shows. Fix: scene.add( gltf.scene );

2. ✖ Assets that will not load (2): a missing or mis-cased file is a 404, which the loader reports as a parse error far from the cause
   [asset-missing] main.js:22
     "/textures/crate.jpg" is not in the project (looked in public/textures/crate.jpg, textures/crate.jpg). The server answers with an HTML page, which the loader then fails to parse ("Unexpected token '<'"). Fix: Add the file under public/ (served at /), or fix the path.
   [asset-case] main.js:26
     "/models/Robot.glb" only matches public/models/robot.glb with different capitals: it loads on macOS and Windows and is a 404 on Linux servers and most hosts. Fix: Write the path exactly as the file is named (/models/robot.glb), or rename the file.
...
```

Worth knowing: `--env` only checks the environment (Node, three, Chromium);
`--no-env` skips it. Start with the doctor when you do not know a project.

## types

Run the project's `tsc --noEmit` and explain the three.js type errors with the
installed release — did you mean, import paths. This project is JavaScript, so there
is nothing to check.

```sh
threesmith types examples/agent-mistakes
```

```
Type check did not run: no tsconfig.json in the project (this is for TypeScript projects; three_review works for both).
```

Worth knowing: `--all` also lists type errors not about three.

## lessons

Lessons from real three.js projects: by words, an error message, a rule or a topic.
`--id` shows one in full.

```sh
threesmith lessons dispose
```

```
memory/dispose: Removing an object from the scene does not free GPU memory
  fix: When an object is gone for good, call dispose() on its geometry, its materials, every texture map of those materials (material.dispose() leaves them) and any render target.
memory/unmount-renderer: Tear down the renderer when a view goes away
  fix: On unmount: renderer.setAnimationLoop(null), controls.dispose(), remove your listeners, dispose the scene contents, renderer.dispose(), and remove the canvas.
models/shared-material: Meshes share materials, so changing one changes them all
  fix: Clone the material before changing it on one mesh (mesh.material = mesh.material.clone()), and dispose the clone when done.
performance/attribute-needs-update: Edited BufferAttributes need needsUpdate, and they cannot grow
  fix: Set needsUpdate after each edit. Allocate the largest size up front and show part of it with geometry.setDrawRange, or dispose the geometry and create a new one. Recompute bounding volumes when the shape changes.
rendering/context-lost: Every new renderer takes a WebGL context, and the browser drops the oldest
  fix: Keep one renderer for the page. When a view unmounts, call renderer.setAnimationLoop(null), renderer.dispose() and renderer.forceContextLoss(). Handle webglcontextlost with event.preventDefault() if the page should recover.

three_lessons id=<id> shows one in full; id=<id> verdict=helped (or wrong) records whether it fit, which ranks them.
```

Worth knowing: `--rule <id>` finds lessons for one review rule;
`--topic <topic>` filters by topic (rendering, color, lighting, shadows, loading, ...).

## scan

Map the project: stack and versions, pages, files using three with what they create,
renderer settings, assets.

```sh
threesmith scan examples/agent-mistakes
```

```
agent-mistakes at ./examples/agent-mistakes
three: r187 (0.187.0) installed
stack: none (import map / CDN), JavaScript
page index.html: ./main.js, import map
renderer: setPixelRatio=window.devicePixelRatio; setSize=window.innerWidth, window.innerHeight
files using three (2):
  main.js (38 lines): WebGLRenderer Scene PerspectiveCamera OrbitControls GLTFLoader TextureLoader AnimationMixer; loop at 33; 2 asset ref(s)
  index.html (15 lines)
assets: 2 referenced, 1 on disk, public/ served at /, 2 problem(s)
  error main.js:22 [asset-missing] "/textures/crate.jpg" is not in the project (looked in public/textures/crate.jpg, textures/crate.jpg). The server answers with an HTML page, which the loader then fails to parse ("Unexpected token '<'").
  error main.js:26 [asset-case] "/models/Robot.glb" only matches public/models/robot.glb with different capitals: it loads on macOS and Windows and is a 404 on Linux servers and most hosts.
note: 2 asset problem(s): see assets below (three_assets for all).
```

Worth knowing: `--full` adds imports per file, every asset problem and glTF extensions.

## assets

Check every asset path in the code: missing files, wrong capitals, decoder folders, glTF
decoders the code never sets up, huge textures, unused files.

```sh
threesmith assets examples/agent-mistakes
```

```
Assets: 2 reference(s) in code (0 found, 1 missing, 1 wrong case, 0 remote, 0 built at runtime); 1 asset file(s) on disk; public/ is served at /.
error main.js:22 [asset-missing] "/textures/crate.jpg" is not in the project (looked in public/textures/crate.jpg, textures/crate.jpg). The server answers with an HTML page, which the loader then fails to parse ("Unexpected token '<'"). Fix: Add the file under public/ (served at /), or fix the path.
error main.js:26 [asset-case] "/models/Robot.glb" only matches public/models/robot.glb with different capitals: it loads on macOS and Windows and is a 404 on Linux servers and most hosts. Fix: Write the path exactly as the file is named (/models/robot.glb), or rename the file.
```

Worth knowing: `--limit <n>` caps the problems shown (default 50).

## decoders

Wire Draco, KTX2 and meshopt with the decoder files of the installed three: what each
model needs, served files checked by hash, the copies and the loader setup. Nothing
here needs a decoder.

```sh
threesmith decoders examples/agent-mistakes
```

```
Decoders: three 0.187.0, vanilla GLTFLoader, bundler none; served folder public/ at /.
No model or code needs Draco, KTX2 or meshopt decoders.
```

Worth knowing: `--write` copies the decoder files and patches the code, as one
undoable step; `--model <file>` checks only one `.glb`/`.gltf`.

## gltf

Validate a `.glb`/`.gltf` with the Khronos glTF-Validator, or optimise it with
gltf-transform (optional packages). The built car validates with no errors and no
warnings — the 200 info lines are mostly unused tangents and texture coordinates.

```sh
threesmith gltf validate /tmp/car.glb
```

```
/tmp/car.glb: 0 error(s), 0 warning(s), 200 info, 0 hint(s) (glTF-Validator 2.0.0-dev.3.10).
info [UNUSED_MESH_TANGENT] Tangents are not used because the material has no normal texture. at /meshes/0/primitives/0/attributes/TANGENT
info [UNUSED_OBJECT] This object may be unused. at /meshes/0/primitives/0/attributes/TEXCOORD_0
info [UNUSED_MESH_TANGENT] Tangents are not used because the material has no normal texture. at /meshes/1/primitives/0/attributes/TANGENT
info [UNUSED_OBJECT] This object may be unused. at /meshes/1/primitives/0/attributes/TEXCOORD_0
...
```

Worth knowing: `gltf optimize` takes `--draco`, `--meshopt` and `--simplify <ratio>`,
and writes `<name>.optimized.glb` unless `-o` says otherwise; `--write` saves it as one
undoable step.

Textures: `--textures webp|ktx2-etc1s|ktx2-uastc` re-encodes them, `--texture-max <px>`
scales larger ones down, `--texture-pot` rounds sides to a power of two,
`--texture-quality <q>` sets the WebP/JPEG quality and `--texture-fallback` keeps the
original image next to the new one. WebP is encoded in headless Chromium; KTX2 needs
`toktx` or `basisu` on the PATH, and the run says so when it skips it. Every run lists
the file bytes and estimated GPU memory per texture, before and after:

```sh
threesmith gltf optimize model.glb --textures webp --texture-max 1024
```

## rules

List every review rule with its category, severity, release gating and fix. Here the
rules about shadows.

```sh
threesmith rules shadow
```

```
shadows-not-enabled (correctness, error): Shadows are requested but the renderer has shadows off
  fix: renderer.shadowMap.enabled = true; and set light.castShadow = true on at least one light.
shadow-map-huge (performance, warn): Shadow map larger than 4096
  fix: Use 2048 or 4096 and tighten the light's shadow camera bounds instead.
cast-shadow-no-receiver (correctness, warn): Shadows are cast but nothing receives them
  fix: Set receiveShadow = true on the ground and other meshes that should show shadows.
pcf-soft-shadow (api, info): PCFSoftShadowMap is deprecated
  fix: renderer.shadowMap.type = THREE.PCFShadowMap;
```

Worth knowing: `--category <name>` lists only one category; with no query it lists
all 128 rules.

## undo

Undo the last Threesmith writes (`fix --write` and others), newest first. Files changed
by hand since are left alone. Nothing has been written here, so there is nothing to undo.

```sh
threesmith undo examples/agent-mistakes
```

```
Nothing to undo.
```

Worth knowing: `--list` only shows the journal; `--steps <n>` undoes that many writes.

## impact

What a change touches in the three.js scene, which pages, scenarios and baselines run
it, and the checks that prove it. Here the "change" is `main.js` itself, given with
`--files` instead of git.

```sh
threesmith impact -p examples/agent-mistakes --files main.js
```

```
1 changed file(s) against the files given:
  M main.js: picture, materials, camera, assets, loop
Touches:
  the whole picture (colour space, tone mapping, pixel ratio, shadows, environment, fog): main.js
  camera and controls: main.js
  materials: main.js
  models, textures and loaders: main.js
  the animation loop and timing: main.js
Pages: index.html
Note: A renderer or scene-wide setting changed: every page and every baseline can look different, not only the files you touched.
Next:
  1. three_review with files: ["main.js"] and only_new: true
  2. three_assets (paths, capitals, decoders)
  3. three_check target "."
  4. three_inspect when something is not visible after the change
...
```

Worth knowing: with no `--files` it compares against git (default HEAD: the
uncommitted work); `--base <ref>` compares against another ref.

## tsl

TSL: the `Fn`, uniforms and node slots in the files (`outline`), the node graph in the
page (`graph`), or the shader three generated (`shader`). This project has no TSL.

```sh
threesmith tsl outline -p examples/agent-mistakes
```

```
No TSL in this project (nothing imports from 'three/tsl' or sets a *Node slot).
```

Worth knowing: `tsl graph` and `tsl shader` take `--target <dir|url>` for the page;
`--full` prints everything in `outline`.

## dream

Look back at what agents ran into on this machine and propose project hints, lessons to
write, lessons to retire or merge and noisy rules. Nothing has been recorded on this
machine yet, so there is nothing to propose. It only applies what you pick.

```sh
threesmith dream examples/agent-mistakes
```

```
Nothing to propose. Nothing recorded on this machine yet: Threesmith counts API names that were not there, messages nothing explained, undone writes and feedback while agents work.
```

Worth knowing: `--apply <list>` applies proposals by number or key, comma separated.

## hook

`hook` is for agents, not for people: it reads a Claude Code hook input on stdin and
prints the hook output as JSON. See the install table in the
[README](../README.md#install-in-your-agent).

## mcp

`mcp` runs the MCP server on stdio, for Claude Code, Codex, Cursor and the rest. See
the install table in the [README](../README.md#install-in-your-agent).
