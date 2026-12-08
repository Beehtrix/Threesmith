---
name: layout
description: Build or fix the layout of a three.js scene so the world is right, not only rendered - objects resting on what they stand on, nothing floating, sunk into the floor, cutting through another object or flickering (z-fighting), sizes as in the real world, objects facing the right way - and keep it true with layout claims a spec file runs in CI. Use after placing, moving, scaling or loading objects, for "it looks off", "the car is in the ground", "things float", "it flickers", "wrong scale", "make a street/room/level". Also in Dutch: "zweeft", "zakt door de vloer", "staat door elkaar", "flikkert", "verkeerde schaal".
argument-hint: "[the page, and what the scene should be, optional]"
---

# Is the world built right?

You place objects by numbers you never see. A screenshot hides most layout mistakes, and the review cannot see them:
the code is fine, the world is not. Measure the world instead.

1. **Write down the intent** for $ARGUMENTS as layout claims, before or while you build: `"Crate on Table"`,
   `"Lamp post near Bench within 2"`, `"Lamp post not intersecting Bench"`, `"Car on Road"`, `"Robot faces camera"`,
   `"Car upright"`, `"Car real size"`, `"Tree* height 4..20"`, `"count Tree* >= 5"`, `"Bench left of Car"` (left,
   right, in front of and behind are as seen from the camera). Frame claims of `three_look` work too:
   `"Car visible >= 5%"`, `"frame not dark"`. Name your objects (`mesh.name = 'Crate'`): claims and findings use names.
2. **Run `three_layout`** on the page with `expect`. Read the findings first: `floating`, `sunk` (often an origin at
   the centre: the fix says so), `intersecting`, `z-fighting`, `scale` / `scene-scale` (a model in centimetres),
   `black` (metal without an environment). Each finding and each failed claim gives the measured value and the move
   that fixes it.
3. **Fix in the code**, one finding at a time, with the numbers from the answer (do not guess new ones). For a light,
   colour or camera value, `three_tune` changes it live and saves it where the code sets it.
4. **Things that float or overlap on purpose** (a drone, clouds, a decal with polygonOffset): put their names in
   `allow` instead of moving them.
5. **Run `three_layout` again** until there is no finding and every claim holds. Then keep it: a JSON spec next to the
   page (`{"expect": [...], "allow": [...], "root": "..."}`) that `threesmith layout <page> --spec layout.json` runs in
   CI (exit 1 on a failed claim; `--strict` also on a finding).
6. **Report** the findings before and after, and the claims that now hold.
