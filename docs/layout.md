# Layout: is the world built right?

A coding agent places objects by numbers it never sees. The page renders, the console is clean, the review gives
100/100, and still the car stands half in the road, the crate hovers over the table, the lamp post goes through the
bench, the road flickers on the grass, the tree is the size of a mouse and the robot is a black silhouette. A
screenshot hides most of this, and a model looking at one misses it. `threesmith layout` (`three_layout` over MCP)
measures the world instead, in the running page, and says what is wrong and which move fixes it.

## Run it

```sh
threesmith layout <page folder or URL> [--root <dir>] [--expect <claim...>] [--spec layout.json] [--json]
```

On [`examples/layout-mistakes`](../examples/layout-mistakes) with its spec (this is real output, run against three
r187 in headless Chromium with SwiftShader):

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
  Lamp post: 0.5 x 4.65 x 0.3; y 0; on Ground
  Bench: 1.8 x 0.95 x 0.5; y 0; on Ground
  Table: 1.6 x 0.78 x 0.9; y 0; on Ground
  Robot: 0.7 x 1.95 x 0.45; y 0; on Ground
  Drone: 0.6 x 0.3 x 0.6; y 0.5; 0.5 above Road
  Crate: 0.5 x 0.5 x 0.5; y 1.08; 0.3 above Table
  Tree: 0.05 x 0.09 x 0.05; y 0; on Ground
```

The same spec on [`examples/layout-mistakes-fixed`](../examples/layout-mistakes-fixed), where the car is raised by
half its height, the crate lowered by 0.3, the lamp moved next to the bench, the road lifted 1 cm, the tree given a
tree's size and the robot painted instead of polished, with `--strict`:

```
Threesmith layout: OK – http://127.0.0.1:5173/examples/layout-mistakes-fixed/index.html
10 object(s), scene 56.76 across, tolerance 0.057; 640 triangles read; ground: Ground
No layout problems found: nothing floats, sinks, cuts through, z-fights or is far off its real size.
Claims: 10/10 hold
...
```

Exit codes: 1 when a claim fails, the page has an error or there is no scene; with `--strict` also on any finding.
`--json` gives the findings, the claims and the measured facts per object.

## What it finds by itself

| Check | What it means | How it is measured |
| --- | --- | --- |
| `floating` | None of the object's lowest points touches what is under it, and the gap is at most twice its height (higher is in the air on purpose) | vertical rays from its lowest vertices to the surfaces of the other objects |
| `sunk` | Every lowest point is inside or under another object's upward surface; the fix says when the origin is at the centre (half its height) | a ray up from each lowest point: an up-facing surface first means it is buried, a down-facing one (a bench seat) means it is in the open |
| `intersecting` | The surfaces of two objects cross (a lamp post through a bench); an object inside a hollow one (a chair in a house) is fine | triangle against triangle in the region where their boxes overlap, with the smallest move that clears the boxes |
| `z-fighting` | Two surfaces of different meshes lie in one plane and overlap, closer than the depth buffer can tell apart at that distance | triangle planes grouped by normal and offset, overlap sampled, against four steps of the 24-bit depth buffer of the camera (perspective, orthographic or logarithmic) |
| `scale` | An object far (4x or more) from the real size of the thing its name says, or a whole scene in centimetres | the archetype library of `threesmith model identify` (car 3.4-5.3 m, tree 4-60 m, ...), only for names it knows exactly |
| `black` | A lit object with a light material colour that renders black in a frame that is not dark | the frame of `threesmith look`, measured when an object is metal without an environment map or has no normals |

Objects are named the way `look` names them: a named object counts as one (a loaded model, a group called `Car`), so
the wheels of the car are not checked against its body. Points, lines and sprites have no triangles and are not
measured. The ground is whatever has nothing under it.

`--allow Drone "Cloud*"` (`allow` in a spec) leaves objects alone that float or overlap on purpose. `--checks
floating,sunk` runs only those checks; `--no-auto` only judges the claims. `--tolerance` sets the distance that still
counts as touching (default 0.1% of the scene's size).

## Claims

Write what the scene should be; each claim passes or fails with the value measured and, when it fails, the move that
makes it hold.

| Claim | Holds when |
| --- | --- |
| `Crate on Table` | the crate's lowest points rest on the table within the tolerance |
| `Lamp above Table`, `Rug below Table` | the box of one is above (below) the other |
| `Bench left of Car`, `right of`, `in front of`, `behind` | seen from the camera |
| `Chair inside House` | its box is inside the other's |
| `Lamp near Bench [within 2]` | the gap between their boxes is at most 2 (default: the size of the larger) |
| `Cup touches Table`, `Lamp intersects Bench` | the boxes touch; the surfaces cross |
| `Robot faces camera [within 30]`, `Robot faces Car` | its +Z (the glTF and `lookAt` front) points there, within 45° by default |
| `Car upright [within 10]` | its +Y is within 10° of up |
| `Car grounded`, `Drone floats` | it rests on something; it does not |
| `Car exists`, `Boat missing` | an object or part of that name is there |
| `Robot lit` | its pixels are not dark (luma 25 or more) |
| `Car real size` | within 1.5x of the real size of a car |
| `Tree height 4..30`, `Car length ~4.5`, `Door width >= 0.8` | ranges: `a..b`, `>= x`, `<= x`, `~x` (15%), `x ±10%` |
| `count Tree* >= 3` | how many objects and parts match |
| `Car visible >= 5%`, `Car in view`, `frame not dark` | the frame claims of `threesmith look` |

`not` works on every claim (`Lamp post not intersecting Bench`, `Robot is not lit`). A name can be a part inside an
object (`Wheel`, `Top`) and a glob (`Tree*`): the claim must hold for every match.

## A spec for CI

The spec of the example ([`layout.json`](../examples/layout-mistakes/layout.json)); `root` is relative to the spec:

```json
{
  "root": "../..",
  "allow": ["Drone"],
  "expect": [
    "Car on Road",
    "Crate on Table",
    "Lamp post near Bench within 2",
    "Lamp post not intersecting Bench",
    "Robot faces camera",
    "Robot lit",
    "Tree height 4..30",
    "Car real size",
    "Bench left of Car",
    "count Wheel == 4"
  ]
}
```

Keys: `expect`, `allow`, `checks`, `tolerance`, `wait`, `steps` (as for `play`), `seed`, `entry`, `root`, `width`,
`height`, `maxObjects`. An unknown key is an error that names the right one. In CI:

```sh
threesmith layout dist --spec layout.json   # exit 1 when a claim fails
```

Over MCP: `three_layout` with `target`, `expect`, `spec` (a `.json` file inside the project), `allow`, `checks`,
`auto`, `tolerance`, `steps`, `seed`; the answer is the same text and a structured result (`status`, `findings` with
`fix`, `claims`).

## Limits

- It measures the scene as it is at that moment (after `--wait` and `--steps`): an object that moves is checked
  where it is then. Skinned meshes are read as posed, morph targets with their influences.
- An instanced mesh is one object: its instances are measured (up to 512) and support the objects on them, but a
  single floating instance among many that rest is not reported.
- Up to 300,000 triangles are read; larger meshes are sampled and the answer says which. A small contact on a
  sampled mesh can be missed.
- `black` runs only when an object is metal without an environment map, or has no normals, and needs a frame that is
  not dark. Whether a mesh without normals renders black depends on the GPU (SwiftShader shades it grey under a
  hemisphere light); it is reported only when the pixels are black.
- `left of` and the other camera words use the camera the page rendered with last.
- Post-processing is not in the `lit` and `black` numbers (the frame is rendered with `renderer.render(scene, camera)`).
