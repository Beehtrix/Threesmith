import { unitsJs } from "./look.js";

/**
 * The in-page half of three_layout: reads the world-space triangles of every object (skinned and morphed meshes as
 * posed, instanced meshes per instance) and returns facts, not verdicts: per object its exact box, the surfaces under
 * its base (vertical rays from its lowest points), the other objects whose surfaces cut through it (triangle against
 * triangle in the region where the boxes overlap), and pairs of surfaces that lie in one plane and overlap (z-fighting,
 * with the depth precision of the camera at that distance). Plain JS, no three import; layout.ts judges the facts.
 */

export interface LayoutEvalOptions {
  /** Objects at most (as three_look counts them). */
  maxObjects: number;
  /** Tolerance in scene units; 0 = 0.1% of the scene's size. */
  tolerance: number;
  /** Triangles read at most, over all objects. */
  triangleCap: number;
}

export function layoutEval(o: LayoutEvalOptions): string {
  const max = Math.max(1, Math.min(200, Math.round(o.maxObjects)));
  const tolerance = Number.isFinite(o.tolerance) && o.tolerance > 0 ? o.tolerance : 0;
  const cap = Math.max(1000, Math.min(2_000_000, Math.round(o.triangleCap)));
  return `(() => {
  const ts = window.__tsScene;
  const out = { found: false, units: [], nodes: [], intersections: [], zfight: [], skipped: 0, triangles: { read: 0, total: 0, capped: [] } };
  if (!ts) { out.why = 'no three.js scene was announced on this page'; return out; }
  const first = (list) => { for (const r of list) { const o = r.deref(); if (o) return o; } return null; };
  const last = ts.last;
  const scene = (last && last.scene) || first(ts.scenes);
  const renderer = (last && last.renderer) || first(ts.renderers);
  let camera = last && last.camera;
  if (scene && !camera) scene.traverse((o) => { if (!camera && o.isCamera) camera = o; });
  if (!scene) { out.why = 'no scene'; return out; }
  scene.updateMatrixWorld(true);
  if (camera) camera.updateMatrixWorld(true);
${unitsJs(max)}
  out.skipped = skippedUnits;
  if (!list.length) { out.found = true; out.why = 'the scene draws nothing'; return out; }
  out.found = true;
  const V3 = scene.position.constructor;
  const M4 = scene.matrixWorld.constructor;
  const v = new V3(), w = new V3();
  const r = (x) => Math.round(x * 10000) / 10000;
  const CAP = ${cap};
  const MESH_CAP = Math.max(2000, Math.floor(CAP / 4));
  // world triangles of all units, contiguous per mesh and per unit
  const T = [];          // 9 numbers per triangle
  const owner = [];      // unit index per triangle
  const meshOf = [];     // mesh index per triangle
  const meshes = [];     // { m, unit, start, end, box }
  const unitInfo = [];
  const sideOf = (m) => { const mat = Array.isArray(m.material) ? m.material[0] : m.material; return mat ? mat.side : 0; };
  const matsOf = (m) => (Array.isArray(m.material) ? m.material : m.material ? [m.material] : []);
  for (let ui = 0; ui < list.length; ui++) {
    const u = list[ui];
    const info = { start: T.length / 9, end: 0, box: [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity], capped: false, meshIdx: [] };
    for (const m of u.meshes) {
      if (!m.isMesh || !m.geometry || !m.geometry.attributes || !m.geometry.attributes.position) continue;
      const g = m.geometry, pos = g.attributes.position, idx = g.index;
      const count = idx ? idx.count : pos.count;
      const s0 = Math.max(0, g.drawRange ? g.drawRange.start : 0);
      const s1 = Math.min(count, g.drawRange && Number.isFinite(g.drawRange.count) ? s0 + g.drawRange.count : count);
      const nTri = Math.max(0, Math.floor((s1 - s0) / 3));
      const instances = m.isInstancedMesh ? Math.max(0, Math.min(m.count, 512)) : 1;
      out.triangles.total += nTri * (m.isInstancedMesh ? m.count : 1);
      const budget = Math.max(0, Math.min(MESH_CAP, CAP - out.triangles.read));
      const want = nTri * instances;
      if (!want || !budget) { if (want) info.capped = true; continue; }
      const stride = Math.max(1, Math.ceil(want / budget));
      if (stride > 1 || instances < (m.isInstancedMesh ? m.count : 1)) info.capped = true;
      const posed = !!(m.isSkinnedMesh || (g.morphAttributes && g.morphAttributes.position && m.morphTargetInfluences && m.morphTargetInfluences.some((x) => x)));
      const im = new M4();
      const mi = meshes.length;
      const mesh = { m, unit: ui, start: T.length / 9, end: 0, box: [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity] };
      // every vertex to world space once per instance
      const world = new Float32Array(pos.count * 3);
      let k = 0;
      for (let inst = 0; inst < instances; inst++) {
        if (m.isInstancedMesh) { m.getMatrixAt(inst, im); im.premultiply(m.matrixWorld); } else im.copy(m.matrixWorld);
        for (let i = 0; i < pos.count; i++) {
          if (posed && m.getVertexPosition) m.getVertexPosition(i, v); else v.fromBufferAttribute(pos, i);
          v.applyMatrix4(im);
          world[i * 3] = v.x; world[i * 3 + 1] = v.y; world[i * 3 + 2] = v.z;
        }
        for (let t = 0; t < nTri; t++, k++) {
          if (k % stride) continue;
          for (let c = 0; c < 3; c++) {
            const at = s0 + t * 3 + c;
            const vi = idx ? idx.getX(at) : at;
            const x = world[vi * 3], y = world[vi * 3 + 1], z = world[vi * 3 + 2];
            if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) { T.push(0, 0, 0); continue; }
            T.push(x, y, z);
            const b = mesh.box;
            if (x < b[0]) b[0] = x; if (y < b[1]) b[1] = y; if (z < b[2]) b[2] = z; if (x > b[3]) b[3] = x; if (y > b[4]) b[4] = y; if (z > b[5]) b[5] = z;
          }
          owner.push(ui); meshOf.push(mi);
          out.triangles.read++;
        }
      }
      mesh.end = T.length / 9;
      if (mesh.end > mesh.start) {
        meshes.push(mesh); info.meshIdx.push(mi);
        const b = info.box, mb = mesh.box;
        for (let a = 0; a < 3; a++) { b[a] = Math.min(b[a], mb[a]); b[a + 3] = Math.max(b[a + 3], mb[a + 3]); }
      }
    }
    info.end = T.length / 9;
    unitInfo.push(info);
  }
  // scene size and tolerance
  const sb = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (const i of unitInfo) if (i.end > i.start) for (let a = 0; a < 3; a++) { sb[a] = Math.min(sb[a], i.box[a]); sb[a + 3] = Math.max(sb[a + 3], i.box[a + 3]); }
  const diag = Number.isFinite(sb[0]) ? Math.hypot(sb[3] - sb[0], sb[4] - sb[1], sb[5] - sb[2]) : 0;
  const tol = ${tolerance} > 0 ? ${tolerance} : Math.max(1e-4, diag * 0.001);
  out.size = r(diag); out.tolerance = r(tol); out.box = Number.isFinite(sb[0]) ? sb.map(r) : null;
  // camera: where it is, which way it looks, depth precision
  const camInv = camera ? camera.matrixWorldInverse : null;
  const toCam = (p) => { if (!camInv) return null; v.set(p[0], p[1], p[2]).applyMatrix4(camInv); return [r(v.x), r(v.y), r(-v.z)]; };
  if (camera) {
    const e = camera.matrixWorld.elements;
    out.camera = { type: camera.type, position: [r(e[12]), r(e[13]), r(e[14])], forward: [r(-e[8]), r(-e[9]), r(-e[10])], near: camera.near, far: camera.far, ortho: !!camera.isOrthographicCamera,
      logDepth: !!(renderer && renderer.capabilities && renderer.capabilities.logarithmicDepthBuffer) };
  }
  const center = (b) => [(b[0] + b[3]) / 2, (b[1] + b[4]) / 2, (b[2] + b[5]) / 2];
  const dirOf = (node, axis) => { const e = node.matrixWorld.elements; const o = axis * 4; const l = Math.hypot(e[o], e[o + 1], e[o + 2]) || 1; return [r(e[o] / l), r(e[o + 1] / l), r(e[o + 2] / l)]; };
  const posOf = (node) => { const e = node.matrixWorld.elements; return [r(e[12]), r(e[13]), r(e[14])]; };
  // vertical rays: an XZ grid over the scene
  const G = 64;
  const gx0 = sb[0], gz0 = sb[2];
  const gw = Math.max((sb[3] - sb[0]) / G, 1e-9), gd = Math.max((sb[5] - sb[2]) / G, 1e-9);
  const grid = new Array(G * G);
  const cellX = (x) => Math.max(0, Math.min(G - 1, Math.floor((x - gx0) / gw)));
  const cellZ = (z) => Math.max(0, Math.min(G - 1, Math.floor((z - gz0) / gd)));
  const nT = T.length / 9;
  for (let t = 0; t < nT; t++) {
    const o = t * 9;
    const ax = T[o], az = T[o + 2], bx = T[o + 3], bz = T[o + 5], cx = T[o + 6], cz = T[o + 8];
    const area2 = (bx - ax) * (cz - az) - (cx - ax) * (bz - az);
    if (Math.abs(area2) < 1e-12) continue; // a vertical triangle: a vertical ray cannot hit it
    const x0 = cellX(Math.min(ax, bx, cx)), x1 = cellX(Math.max(ax, bx, cx)), z0 = cellZ(Math.min(az, bz, cz)), z1 = cellZ(Math.max(az, bz, cz));
    for (let i = x0; i <= x1; i++) for (let j = z0; j <= z1; j++) { const c = i * G + j; (grid[c] || (grid[c] = [])).push(t); }
  }
  // a vertical ray at (x, z) from y0 through the triangles of the other objects. dir -1: the highest surface at or below
  // y0; dir +1: the lowest surface above y0 (up to yMax), with whether that surface faces up (then y0 is inside or under
  // the other object: sunk) or down (y0 is in the open under an overhang, such as a bench seat)
  const footprint = (u) => { const b = unitInfo[u].box; return (b[3] - b[0]) * (b[5] - b[2]); };
  const ray = (x, z, y0, self, dir, yMax) => {
    const cell = grid[cellX(x) * G + cellZ(z)];
    let best = dir < 0 ? -Infinity : Infinity, who = -1, up = false;
    if (!cell) return null;
    for (const t of cell) {
      const u = owner[t];
      if (u === self) continue;
      const o = t * 9;
      const ax = T[o], ay = T[o + 1], az = T[o + 2], bx = T[o + 3], by = T[o + 4], bz = T[o + 5], cx = T[o + 6], cy = T[o + 7], cz = T[o + 8];
      const det = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz);
      if (Math.abs(det) < 1e-14) continue;
      const l1 = ((bz - cz) * (x - cx) + (cx - bx) * (z - cz)) / det;
      const l2 = ((cz - az) * (x - cx) + (ax - cx) * (z - cz)) / det;
      const l3 = 1 - l1 - l2;
      const e = -1e-7;
      if (l1 < e || l2 < e || l3 < e) continue;
      const y = l1 * ay + l2 * by + l3 * cy;
      // upward, a surface level with y0 counts too: a bottom face there is the object's own footing, and a point on it is
      // not inside the object above
      const inRange = dir < 0 ? y <= y0 + tol * 0.01 : y > y0 - tol * 0.5 && y <= yMax;
      const candUp = ((bz - az) * (cx - ax) - (bx - ax) * (cz - az)) > 0;
      const same = who >= 0 && Math.abs(y - best) <= tol * 0.01;
      // the nearer surface; on a tie (a road on the ground) the object with the smaller footprint; going up, a down-facing
      // surface wins a tie (the ground under a bench's bottom face does not make a pole through the bench sunk)
      const tie = same && (footprint(u) < footprint(who) || (dir > 0 && !candUp && up));
      if (inRange && (tie || (dir < 0 ? y > best + tol * 0.01 : y < best - tol * 0.01) || who < 0)) {
        best = y; who = u;
        up = candUp;
      }
    }
    return who < 0 ? null : { y: best, unit: who, up };
  };
  // per object: its lowest points, and what is under each of them
  const unitsOut = [];
  for (let ui = 0; ui < list.length; ui++) {
    const u = list[ui], info = unitInfo[ui];
    const box = info.box;
    const has = info.end > info.start;
    const node = u.node;
    const mats = u.meshes.flatMap(matsOf);
    const lum = (c) => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
    const colored = mats.filter((m) => m.color && m.color.isColor && !m.map);
    const lit = mats.some((m) => !(m.isMeshBasicMaterial || m.isLineBasicMaterial || m.isPointsMaterial || m.isSpriteMaterial || m.isShaderMaterial || m.isRawShaderMaterial || m.isMeshNormalMaterial));
    const entry = { name: u.name, type: node.type, meshes: u.meshes.length, triangles: has ? info.end - info.start : 0, capped: info.capped,
      position: posOf(node), forward: dirOf(node, 2), up: dirOf(node, 1),
      material: { lit, color: colored.length ? r(colored.reduce((n, m) => n + lum(m.color), 0) / colored.length) : null, metalness: mats.reduce((n, m) => Math.max(n, typeof m.metalness === 'number' ? m.metalness : 0), 0),
        emissive: mats.some((m) => m.emissive && m.emissive.isColor && lum(m.emissive) * (m.emissiveIntensity ?? 1) > 0.05), envMap: mats.some((m) => !!m.envMap) || !!scene.environment,
        normals: u.meshes.every((m) => !m.geometry || !m.geometry.attributes || !!m.geometry.attributes.normal || !m.geometry.attributes.position) } };
    if (!has) { unitsOut.push(entry); continue; }
    entry.box = box.map(r);
    entry.cam = toCam(center(box));
    const h = box[4] - box[1];
    // lowest points: vertices within 2% of the height (or the tolerance) of the bottom
    const band = Math.max(h * 0.02, tol * 0.5);
    const pts = [];
    const seen = new Set();
    for (let t = info.start; t < info.end; t++) for (let c = 0; c < 3; c++) {
      const o = t * 9 + c * 3;
      if (T[o + 1] > box[1] + band) continue;
      const key = Math.round(T[o] / tol) + ',' + Math.round(T[o + 2] / tol);
      if (seen.has(key)) continue;
      seen.add(key); pts.push([T[o], T[o + 1], T[o + 2]]);
    }
    let pick = pts;
    if (pts.length > 24) {
      const ext = [0, 0, 0, 0];
      pts.forEach((p, i) => { if (p[0] < pts[ext[0]][0]) ext[0] = i; if (p[0] > pts[ext[1]][0]) ext[1] = i; if (p[2] < pts[ext[2]][2]) ext[2] = i; if (p[2] > pts[ext[3]][2]) ext[3] = i; });
      const chosen = new Set(ext);
      for (let i = 0; chosen.size < 24 && i < 20; i++) chosen.add(Math.floor((i + 0.5) * pts.length / 20));
      pick = [...chosen].map((i) => pts[i]);
    }
    let dMin = Infinity, dMax = -Infinity, hits = 0, bestAbs = Infinity, on = -1, coverAt = -1;
    const below = new Map();
    for (const p of pick) {
      // inside or under another object's up-facing surface: sunk by the distance to it; else the gap to the surface below
      const over = ray(p[0], p[2], p[1], ui, 1, p[1] + h);
      const under = over && over.up ? null : ray(p[0], p[2], p[1], ui, -1, 0);
      const hit = over && over.up ? over : under;
      if (!hit) continue;
      hits++;
      const d = p[1] - hit.y;
      dMin = Math.min(dMin, d); dMax = Math.max(dMax, d);
      if (Math.abs(d) < bestAbs) { bestAbs = Math.abs(d); on = hit.unit; }
      const prev = below.get(hit.unit);
      if (!prev) below.set(hit.unit, [d, d]); else { prev[0] = Math.min(prev[0], d); prev[1] = Math.max(prev[1], d); }
    }
    entry.points = pick.length;
    // nothing under it: the ground, unless something solid lies over its base (buried) or it is not the lowest (in the air)
    entry.ground = false;
    if (!hits) {
      entry.bare = true;
      for (const p of pick) { const cover = ray(p[0], p[2], p[1], ui, 1, Infinity); if (cover && cover.up) { coverAt = cover.unit; break; } }
      if (coverAt >= 0) entry.buried = list[coverAt].name;
    }
    if (hits) {
      entry.support = { on: list[on].name, min: r(dMin), max: r(dMax), hits };
      // per object under it: the gap (lowest point above its surface), or how deep (every point under its surface, negative)
      const gapOf = (m) => (m[1] < 0 ? m[0] : Math.max(0, m[0]));
      entry.below = [...below].sort((a, b) => Math.abs(gapOf(a[1])) - Math.abs(gapOf(b[1]))).slice(0, 4).map(([k, m]) => ({ name: list[k].name, gap: r(gapOf(m)) }));
    }
    unitsOut.push(entry);
  }
  // the ground is the lowest of the objects with nothing under them and nothing over them; the others with nothing under
  // them are in the air (or past the edge of the ground), by how much higher than the ground
  let groundY = Infinity;
  for (const e of unitsOut) if (e.bare && !e.buried && e.box) groundY = Math.min(groundY, e.box[1]);
  for (const e of unitsOut) {
    if (!e.bare || e.buried) continue;
    if (e.box[1] <= groundY + tol * 5) e.ground = true;
    else e.air = r(e.box[1] - groundY);
  }
  out.units = unitsOut;
  // named parts inside objects (and the objects themselves), for claims about a part
  const meshByObj = new Map(meshes.map((m) => [m.m, m]));
  const named = [];
  scene.traverse((n) => { if (n !== scene && n.name && named.length < 300) named.push(n); });
  const unitNodes = new Set(list.map((u) => u.node));
  for (const n of named) {
    if (unitNodes.has(n)) continue;
    const b = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    n.traverse((x) => { const m = meshByObj.get(x); if (m) for (let a = 0; a < 3; a++) { b[a] = Math.min(b[a], m.box[a]); b[a + 3] = Math.max(b[a + 3], m.box[a + 3]); } });
    if (!Number.isFinite(b[0])) continue;
    let p = n.parent, unit = null;
    while (p && !unit) { if (unitNodes.has(p)) unit = list.find((u) => u.node === p).name; p = p.parent; }
    out.nodes.push({ name: n.name, type: n.type, of: unit, box: b.map(r), cam: toCam(center(b)), position: posOf(n), forward: dirOf(n, 2), up: dirOf(n, 1) });
    if (out.nodes.length >= 200) break;
  }
  // surfaces that cut through each other: pairs of objects (not the ground) whose boxes overlap by more than the tolerance
  const segTri = (p, q, o, hitOut) => {
    // Moller-Trumbore with the segment p->q against triangle T[o..o+8]
    const ax = T[o], ay = T[o + 1], az = T[o + 2];
    const e1x = T[o + 3] - ax, e1y = T[o + 4] - ay, e1z = T[o + 5] - az, e2x = T[o + 6] - ax, e2y = T[o + 7] - ay, e2z = T[o + 8] - az;
    const dx = q[0] - p[0], dy = q[1] - p[1], dz = q[2] - p[2];
    const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x;
    const det = e1x * px + e1y * py + e1z * pz;
    if (Math.abs(det) < 1e-14) return false;
    const inv = 1 / det;
    const sx = p[0] - ax, sy = p[1] - ay, sz = p[2] - az;
    const uu = (sx * px + sy * py + sz * pz) * inv;
    if (uu < 0 || uu > 1) return false;
    const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x;
    const vv = (dx * qx + dy * qy + dz * qz) * inv;
    if (vv < 0 || uu + vv > 1) return false;
    const t = (e2x * qx + e2y * qy + e2z * qz) * inv;
    if (t < 1e-6 || t > 1 - 1e-6) return false;
    hitOut[0] = p[0] + dx * t; hitOut[1] = p[1] + dy * t; hitOut[2] = p[2] + dz * t;
    return true;
  };
  const tri = (t) => { const o = t * 9; return [[T[o], T[o + 1], T[o + 2]], [T[o + 3], T[o + 4], T[o + 5]], [T[o + 6], T[o + 7], T[o + 8]]]; };
  const crosses = (a, b, hit) => { const A = tri(a), B = tri(b); for (let i = 0; i < 3; i++) { if (segTri(A[i], A[(i + 1) % 3], b * 9, hit)) return true; if (segTri(B[i], B[(i + 1) % 3], a * 9, hit)) return true; } return false; };
  const triIn = (t, R) => { const o = t * 9; for (let a = 0; a < 3; a++) { const lo = Math.min(T[o + a], T[o + 3 + a], T[o + 6 + a]), hi = Math.max(T[o + a], T[o + 3 + a], T[o + 6 + a]); if (hi < R[a] || lo > R[a + 3]) return false; } return true; };
  let tests = 0;
  const TEST_CAP = 4000000;
  for (let i = 0; i < list.length && tests < TEST_CAP; i++) {
    const A = unitsOut[i]; if (!A.box || A.ground) continue;
    for (let j = i + 1; j < list.length && tests < TEST_CAP; j++) {
      const B = unitsOut[j]; if (!B.box || B.ground) continue;
      const a = unitInfo[i].box, b = unitInfo[j].box;
      const R = [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.max(a[2], b[2]), Math.min(a[3], b[3]), Math.min(a[4], b[4]), Math.min(a[5], b[5])];
      const ov = [R[3] - R[0], R[4] - R[1], R[5] - R[2]];
      // the boxes overlap by more than the tolerance on every axis, or (a plane, a pane, a sign) on all but one axis along
      // which one of them is itself flat
      const thinAx = [0, 1, 2].filter((k) => ov[k] <= tol);
      if (thinAx.length > 1) continue;
      if (thinAx.length === 1) {
        // the flat one must be spanned by the other (a pole through a wall); resting on it or sunk into it by less than the tolerance is not a cut
        const k = thinAx[0];
        const fa = a[k + 3] - a[k] <= tol, fb = b[k + 3] - b[k] <= tol;
        if (!fa && !fb) continue;
        const F = fa ? a : b, O = fa ? b : a;
        if (!(O[k] < F[k] - tol && O[k + 3] > F[k + 3] + tol)) continue;
      }
      const ta = [], tb = [];
      for (let t = unitInfo[i].start; t < unitInfo[i].end; t++) if (triIn(t, R)) ta.push(t);
      for (let t = unitInfo[j].start; t < unitInfo[j].end; t++) if (triIn(t, R)) tb.push(t);
      if (!ta.length || !tb.length) continue;
      const thin = (arr, n) => (arr.length <= n ? arr : arr.filter((_, k) => k % Math.ceil(arr.length / n) === 0));
      const sa = thin(ta, 6000), sbb = thin(tb, 6000);
      // a 3D grid over the overlap for B's triangles
      const N = 12;
      const cs = [Math.max(ov[0] / N, 1e-9), Math.max(ov[1] / N, 1e-9), Math.max(ov[2] / N, 1e-9)];
      const cl = (x, a2) => Math.max(0, Math.min(N - 1, Math.floor((x - R[a2]) / cs[a2])));
      const cells = new Map();
      const range = (t) => { const o = t * 9; const lo = [], hi = []; for (let a2 = 0; a2 < 3; a2++) { lo.push(cl(Math.min(T[o + a2], T[o + 3 + a2], T[o + 6 + a2]), a2)); hi.push(cl(Math.max(T[o + a2], T[o + 3 + a2], T[o + 6 + a2]), a2)); } return [lo, hi]; };
      for (const t of sbb) { const [lo, hi] = range(t); for (let x = lo[0]; x <= hi[0]; x++) for (let y = lo[1]; y <= hi[1]; y++) for (let z = lo[2]; z <= hi[2]; z++) { const k = (x * N + y) * N + z; let c = cells.get(k); if (!c) cells.set(k, (c = [])); c.push(t); } }
      let found = 0; const at = [0, 0, 0]; const hit = [0, 0, 0];
      const stamp = new Map();
      for (const t of sa) {
        if (found >= 32 || tests >= TEST_CAP) break;
        const [lo, hi] = range(t);
        for (let x = lo[0]; x <= hi[0] && found < 32; x++) for (let y = lo[1]; y <= hi[1] && found < 32; y++) for (let z = lo[2]; z <= hi[2] && found < 32; z++) {
          const c = cells.get((x * N + y) * N + z); if (!c) continue;
          for (const s of c) { if (stamp.get(s) === t) continue; stamp.set(s, t); tests++; if (crosses(t, s, hit)) { found++; at[0] += hit[0]; at[1] += hit[1]; at[2] += hit[2]; } }
        }
      }
      if (!found) continue;
      // the smallest push of A that separates the boxes (along an axis they overlap on by more than the tolerance)
      let axis = -1, push = Infinity, sign = 1;
      for (let k = 0; k < 3; k++) {
        if (ov[k] <= tol) continue;
        const up = b[k + 3] - a[k], down = a[k + 3] - b[k];
        const m = Math.min(up, down);
        if (m < push) { push = m; axis = k; sign = up <= down ? 1 : -1; }
      }
      if (axis < 0) continue;
      out.intersections.push({ a: A.name, b: B.name, depth: r(push), axis: 'xyz'[axis], sign, at: at.map((x) => r(x / found)), crossings: found, overlap: ov.map(r) });
      if (out.intersections.length >= 60) break;
    }
    if (out.intersections.length >= 60) break;
  }
  out.tests = tests;
  // z-fighting: two meshes with surfaces in one plane that overlap
  const patches = new Map();
  const qn = (x) => Math.round(x * 200);
  const base = Math.max(diag * 1e-6, 1e-7);
  for (let t = 0; t < nT; t++) {
    const o = t * 9;
    const ux = T[o + 3] - T[o], uy = T[o + 4] - T[o + 1], uz = T[o + 5] - T[o + 2], vx = T[o + 6] - T[o], vy = T[o + 7] - T[o + 1], vz = T[o + 8] - T[o + 2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz);
    if (len < 1e-12) continue;
    nx /= len; ny /= len; nz /= len;
    const d = nx * T[o] + ny * T[o + 1] + nz * T[o + 2];
    const mi = meshOf[t];
    const key = mi + '|' + qn(nx) + ',' + qn(ny) + ',' + qn(nz) + '|' + Math.round(d / (base * 10));
    let p = patches.get(key);
    if (!p) patches.set(key, (p = { mesh: mi, n: [nx, ny, nz], nk: qn(nx) + ',' + qn(ny) + ',' + qn(nz), d: 0, area: 0, tris: [] }));
    p.d += d * len; p.area += len / 2; if (p.tris.length < 1500) p.tris.push(t);
  }
  const byNormal = new Map();
  const flatOk = (mi) => { const m = meshes[mi].m; const mats = matsOf(m); return mats.length && mats.every((x) => x.visible !== false && x.depthTest !== false && !x.polygonOffset && x.colorWrite !== false); };
  for (const p of patches.values()) {
    p.d /= p.area * 2;
    if (p.area < base * base || !flatOk(p.mesh)) continue;
    const add = (nk, flipped) => { let l = byNormal.get(nk); if (!l) byNormal.set(nk, (l = [])); l.push({ p, flipped }); };
    add(p.nk, false);
    if (sideOf(meshes[p.mesh].m) === 2) add(qn(-p.n[0]) + ',' + qn(-p.n[1]) + ',' + qn(-p.n[2]), true);
  }
  const basis = (n) => { const ref = Math.abs(n[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0]; let ux = ref[1] * n[2] - ref[2] * n[1], uy = ref[2] * n[0] - ref[0] * n[2], uz = ref[0] * n[1] - ref[1] * n[0]; const l = Math.hypot(ux, uy, uz) || 1; ux /= l; uy /= l; uz /= l; return [[ux, uy, uz], [n[1] * uz - n[2] * uy, n[2] * ux - n[0] * uz, n[0] * uy - n[1] * ux]]; };
  const proj = (t, B) => { const o = t * 9; const P = []; for (let c = 0; c < 3; c++) { const x = T[o + c * 3], y = T[o + c * 3 + 1], z = T[o + c * 3 + 2]; P.push([x * B[0][0] + y * B[0][1] + z * B[0][2], x * B[1][0] + y * B[1][1] + z * B[1][2]]); } return P; };
  const inTri = (q, P) => { const [a, b, c] = P; const det = (b[1] - c[1]) * (a[0] - c[0]) + (c[0] - b[0]) * (a[1] - c[1]); if (Math.abs(det) < 1e-18) return false; const l1 = ((b[1] - c[1]) * (q[0] - c[0]) + (c[0] - b[0]) * (q[1] - c[1])) / det; const l2 = ((c[1] - a[1]) * (q[0] - c[0]) + (a[0] - c[0]) * (q[1] - c[1])) / det; return l1 > 1e-6 && l2 > 1e-6 && 1 - l1 - l2 > 1e-6; };
  const camPos = out.camera ? out.camera.position : null;
  const precision = (pt) => {
    // four steps of a 24-bit depth buffer at that distance: z^2 / (near * 2^24) for a perspective camera, linear for an
    // orthographic one, about z * log2(far + 1) / 2^24 with a logarithmic depth buffer
    if (!out.camera) return 0;
    if (out.camera.ortho) return 4 * (out.camera.far - out.camera.near) / 16777216;
    const z = Math.hypot(pt[0] - camPos[0], pt[1] - camPos[1], pt[2] - camPos[2]);
    if (out.camera.logDepth) return 4 * z * Math.log2(out.camera.far + 1) / 16777216;
    return 4 * z * z / (Math.max(out.camera.near, 1e-6) * 16777216);
  };
  const pairSeen = new Set();
  for (const group of byNormal.values()) {
    if (group.length < 2) continue;
    group.sort((x, y) => (x.flipped ? -x.p.d : x.p.d) - (y.flipped ? -y.p.d : y.p.d));
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const P = group[i], Q = group[j];
        const dp = P.flipped ? -P.p.d : P.p.d, dq = Q.flipped ? -Q.p.d : Q.p.d;
        const gap = Math.abs(dq - dp);
        if (gap > Math.max(base * 500, diag * 0.002)) break;
        if (P.p.mesh === Q.p.mesh || (P.flipped && Q.flipped)) continue;
        const pairKey = Math.min(P.p.mesh, Q.p.mesh) + ':' + Math.max(P.p.mesh, Q.p.mesh);
        if (pairSeen.has(pairKey)) continue;
        const small = P.p.area <= Q.p.area ? P.p : Q.p, big = small === P.p ? Q.p : P.p;
        const B = basis(big.n);
        const bigTris = big.tris.map((t) => proj(t, B));
        const step = Math.max(1, Math.ceil(small.tris.length / 48));
        let inside = 0, samples = 0; const c3 = [0, 0, 0];
        for (let k = 0; k < small.tris.length; k += step) {
          const t = small.tris[k]; const S = proj(t, B); samples++;
          const q = [(S[0][0] + S[1][0] + S[2][0]) / 3, (S[0][1] + S[1][1] + S[2][1]) / 3];
          if (bigTris.some((bt) => inTri(q, bt))) { inside++; const o = t * 9; c3[0] += (T[o] + T[o + 3] + T[o + 6]) / 3; c3[1] += (T[o + 1] + T[o + 4] + T[o + 7]) / 3; c3[2] += (T[o + 2] + T[o + 5] + T[o + 8]) / 3; }
        }
        if (!inside) continue;
        const at = c3.map((x) => x / inside);
        const limit = Math.max(base, precision(at));
        if (gap > limit) continue;
        pairSeen.add(pairKey);
        const ma = meshes[small.mesh], mb = meshes[big.mesh];
        out.zfight.push({ a: list[ma.unit].name, b: list[mb.unit].name, meshA: ma.m.name || ma.m.type, meshB: mb.m.name || mb.m.type, normal: small.n.map(r), offset: r(small.d), gap: r(gap), limit: r(limit), area: r(small.area * inside / samples), at: at.map(r) });
        if (out.zfight.length >= 40) break;
      }
      if (out.zfight.length >= 40) break;
    }
  }
  out.triangles.capped = unitsOut.filter((u) => u.capped).map((u) => u.name);
  return out;
})()`;
}
