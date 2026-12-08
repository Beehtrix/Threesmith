import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { findThree } from "../api/install.js";
import { WEBGL_ARGS } from "../check/browser.js";
import { launchGuarded } from "../check/page.js";
import { contactSheet } from "../check/capture.js";
import { decodePng, encodePng, type Image } from "../check/png.js";
import { jsonText } from "./gltf.js";

/**
 * `model render`: a turntable picture of a .glb or .gltf, drawn by three.js itself. N views around the model on one
 * contact sheet (the same sheet `capture` makes), with fixed lighting (three's RoomEnvironment and one key light
 * placed from the model's bounds), so the same model and the same three release give the same picture. It is the
 * picture next to `model view`, which is the same model as text.
 *
 * The page lives on an origin that does not exist: every request is answered here, from three in the project's
 * node_modules (`/three/...`) or from the model's own folder (`/model/...`), and nothing else is reachable.
 */

export interface RenderOptions {
  /** One page call (loading the model, drawing a view) may take this long, in ms (default 120000). */
  callTimeoutMs?: number;
  /** Views around the model, 1 to 16 (default 8). */
  views?: number;
  /** Pixels per view, 64 to 512 (default 256). */
  size?: number;
  /** Camera height above the horizon in degrees, -80 to 80 (default 20). */
  elevation?: number;
  /** The three package to render with (default: node_modules/three above the model). */
  three?: string;
  /** The sheet is made smaller until its PNG is at most this many bytes (default 1.5 MB). */
  maxBytes?: number;
}

export interface RenderView {
  /** Degrees around the up axis: at 0 the camera is at +z and sees the front, at 90 it is at +x and sees the model's own left side. */
  azimuth: number;
  label: string;
}

export interface RenderResult {
  ok: boolean;
  file: string;
  /** The contact sheet as PNG. Absent when the model did not load. */
  sheet?: Buffer;
  width: number;
  height: number;
  /** Pixels per view on the sheet (smaller than asked when the size cap made it so). */
  cell: number;
  views: RenderView[];
  three: string;
  triangles: number;
  drawCalls: number;
  /** Bounding box size of the model in its own units (x, y, z). */
  size: [number, number, number];
  /** Errors and warnings the page logged while loading and drawing. */
  problems: string[];
}

export const RENDER_LIMITS = { views: [1, 16], size: [64, 512], elevation: [-80, 80] } as const;

const ORIGIN = "http://threesmith-render.invalid";
const TYPES: Record<string, string> = { ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".json": "application/json", ".wasm": "application/wasm", ".glb": "model/gltf-binary", ".gltf": "model/gltf+json", ".bin": "application/octet-stream", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".ktx2": "image/ktx2", ".html": "text/html; charset=utf-8" };

/** A file below `root` for a URL path, or undefined when the path leaves the folder or is no file. */
export function fileBelow(root: string, urlPath: string): Buffer | undefined {
  let rel: string;
  try {
    rel = decodeURIComponent(urlPath);
  } catch {
    return undefined;
  }
  if (rel.includes("\0")) return undefined;
  const base = resolve(root);
  const target = resolve(base, `.${sep}${rel.split("/").join(sep)}`);
  if (target !== base && !target.startsWith(base + sep)) return undefined;
  try {
    // a link that points out of the folder is not followed
    const real = realpathSync(target);
    const realBase = realpathSync(base);
    if (real !== realBase && !real.startsWith(realBase + sep)) return undefined;
    return readFileSync(real);
  } catch {
    return undefined;
  }
}

function label(azimuth: number): string {
  const a = ((azimuth % 360) + 360) % 360;
  const names: [number, string][] = [[0, "front"], [45, "front-left"], [90, "left side"], [135, "back-left"], [180, "back"], [225, "back-right"], [270, "right side"], [315, "front-right"]];
  const hit = names.find(([deg]) => Math.abs(deg - a) < 0.5);
  return hit ? `${Math.round(a)}° ${hit[1]}` : `${Math.round(a)}°`;
}

/** The views for a count: evenly around, starting at the front. */
export function turntable(count: number): RenderView[] {
  return Array.from({ length: count }, (_, i) => {
    const azimuth = Math.round(((i * 360) / count) * 100) / 100;
    return { azimuth, label: label(azimuth) };
  });
}

const clampInt = (name: string, v: number | undefined, def: number, [lo, hi]: readonly [number, number]): number => {
  if (v === undefined) return def;
  if (!Number.isFinite(v) || v < lo || v > hi) throw new Error(`${name} must be a number from ${lo} to ${hi} (got ${v})`);
  return name === "elevation" ? v : Math.round(v);
};

/** The page: numbers only are put into it; the model's name reaches it as an argument of `show`. */
function pageHtml(size: number, hasRoom: boolean): string {
  return `<!doctype html><html><body style="margin:0;background:#20242b">
<script type="importmap">{"imports":{"three":"/three/build/three.module.js","three/addons/":"/three/examples/jsm/"}}</script>
<script type="module">
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
${hasRoom ? "import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';" : ""}
const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
renderer.setPixelRatio(1);
renderer.setSize(${size}, ${size});
renderer.toneMapping = THREE.ACESFilmicToneMapping;
document.body.appendChild(renderer.domElement);
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x20242b);
${hasRoom ? "scene.environment = new THREE.PMREMGenerator(renderer).fromScene(new RoomEnvironment(), 0.04).texture;" : "scene.add(new THREE.HemisphereLight(0xffffff, 0x444444, 2.5));"}
const key = new THREE.DirectionalLight(0xffffff, 2);
scene.add(key, key.target);
const camera = new THREE.PerspectiveCamera(35, 1, 0.01, 1000);
let center = new THREE.Vector3(), radius = 1;
window.load = async (url, needs) => {
  const loader = new GLTFLoader();
  if (needs.draco) {
    const { DRACOLoader } = await import('three/addons/loaders/DRACOLoader.js');
    loader.setDRACOLoader(new DRACOLoader().setDecoderPath('/three/examples/jsm/libs/draco/gltf/'));
  }
  if (needs.ktx2) {
    const { KTX2Loader } = await import('three/addons/loaders/KTX2Loader.js');
    loader.setKTX2Loader(new KTX2Loader().setTranscoderPath('/three/examples/jsm/libs/basis/').detectSupport(renderer));
  }
  if (needs.meshopt) {
    const { MeshoptDecoder } = await import('three/addons/libs/meshopt_decoder.module.js');
    loader.setMeshoptDecoder(MeshoptDecoder);
  }
  const gltf = await loader.loadAsync(url);
  scene.add(gltf.scene);
  gltf.scene.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(gltf.scene);
  if (box.isEmpty()) throw new Error('the model has no geometry to draw');
  const size = box.getSize(new THREE.Vector3());
  center = box.getCenter(new THREE.Vector3());
  radius = Math.max(box.getBoundingSphere(new THREE.Sphere()).radius, 1e-6);
  if (renderer.compileAsync) await renderer.compileAsync(scene, camera);
  return [size.x, size.y, size.z];
};
window.view = async (azimuth, elevation) => {
  const a = THREE.MathUtils.degToRad(azimuth), e = THREE.MathUtils.degToRad(elevation);
  const dist = (radius * 1.08) / Math.sin(THREE.MathUtils.degToRad(camera.fov / 2));
  const dir = new THREE.Vector3(Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e));
  camera.position.copy(center).addScaledVector(dir, dist);
  camera.near = Math.max(dist - radius * 1.5, radius / 1000); camera.far = dist + radius * 1.5;
  camera.updateProjectionMatrix();
  camera.lookAt(center);
  // the key light keeps its place relative to the camera, so every view is lit the same way
  key.position.copy(camera.position).add(new THREE.Vector3().crossVectors(dir, camera.up).multiplyScalar(-radius)).add(new THREE.Vector3(0, radius * 1.5, 0));
  key.target.position.copy(center); key.target.updateMatrixWorld();
  renderer.render(scene, camera);
  await new Promise((done) => requestAnimationFrame(() => done()));
  renderer.render(scene, camera);
  return [renderer.info.render.triangles, renderer.info.render.calls];
};
window.ready = true;
</script></body></html>`;
}

/** Which decoders a model needs, from the extensions it uses (read from the JSON chunk; no parsing of the buffers). */
function decodersOf(file: string): { draco: boolean; ktx2: boolean; meshopt: boolean } {
  const buf = readFileSync(file);
  let json = "";
  if (buf.length >= 20 && buf.readUInt32LE(0) === 0x46546c67) json = jsonText(buf.subarray(20, 20 + buf.readUInt32LE(12)));
  else json = jsonText(buf);
  let used: string[] = [];
  try {
    const parsed = JSON.parse(json) as { extensionsUsed?: unknown };
    if (Array.isArray(parsed.extensionsUsed)) used = parsed.extensionsUsed.filter((x): x is string => typeof x === "string");
  } catch {
    throw new Error(`${basename(file)} is not a glTF model (no readable JSON)`);
  }
  return { draco: used.includes("KHR_draco_mesh_compression"), ktx2: used.includes("KHR_texture_basisu"), meshopt: used.includes("EXT_meshopt_compression") || used.includes("KHR_meshopt_compression") };
}

/** The sheet for the pictures, made smaller (half the cell each time) until the PNG fits `maxBytes`. */
export function cappedSheet(images: Image[], cell: number, maxBytes: number): { png: Buffer; image: Image; cell: number } {
  let size = cell;
  for (;;) {
    const image = contactSheet(images, size);
    const png = encodePng(image);
    if (png.length <= maxBytes || size <= 32) return { png, image, cell: size };
    size = Math.max(32, Math.floor(size / 2));
  }
}

export async function renderModel(file: string, opts: RenderOptions = {}): Promise<RenderResult> {
  const path = resolve(file);
  const ext = extname(path).toLowerCase();
  if (ext !== ".glb" && ext !== ".gltf") throw new Error(`model render reads .glb and .gltf files (got "${basename(path)}")`);
  if (!existsSync(path)) throw new Error(`no such file: ${file}`);
  const count = clampInt("views", opts.views, 8, RENDER_LIMITS.views);
  const size = clampInt("size", opts.size, 256, RENDER_LIMITS.size);
  const elevation = clampInt("elevation", opts.elevation, 20, RENDER_LIMITS.elevation);
  const maxBytes = opts.maxBytes ?? 1_500_000;
  const install = findThree(dirname(path), opts.three) ?? findThree(process.cwd());
  if (!install) throw new Error("three is not installed next to the model (model render draws with the project's own three): run `npm install three`, or pass the package folder (--three node_modules/three).");
  if (!existsSync(join(install.root, "examples", "jsm", "loaders", "GLTFLoader.js"))) throw new Error(`three ${install.version} in ${install.root} has no examples/jsm/loaders/GLTFLoader.js, so it cannot load the model.`);
  const needs = decodersOf(path);
  const hasRoom = existsSync(join(install.root, "examples", "jsm", "environments", "RoomEnvironment.js"));
  const views = turntable(count);
  const result: RenderResult = { ok: false, file: path, width: 0, height: 0, cell: size, views, three: install.version, triangles: 0, drawCalls: 0, size: [0, 0, 0], problems: [] };
  const modelDir = dirname(path);
  const html = pageHtml(size, hasRoom);

  // the limits of every page run: the call's cancellation and a deadline close the browser, a crash or a model that
  // never finishes loading ends the run with a message
  const guarded = await launchGuarded({ args: WEBGL_ARGS, what: "The model render page", callTimeoutMs: opts.callTimeoutMs ?? 120_000 });
  const browser = guarded.browser;
  return guarded.run(async () => {
    const page = await browser.newPage({ viewport: { width: size, height: size }, deviceScaleFactor: 1 });
    guarded.watch(page);
    const note = (m: string) => {
      const line = m.split("\n")[0]?.slice(0, 300) ?? "";
      if (line && result.problems.length < 20 && !result.problems.includes(line)) result.problems.push(line);
    };
    page.on("pageerror", (e) => note(String(e.message ?? e)));
    page.on("console", (m) => {
      if (m.type() === "error" && !/Failed to load resource/.test(m.text())) note(m.text());
    });
    await page.route("**/*", async (route) => {
      let url: URL;
      try {
        url = new URL(route.request().url());
      } catch {
        return route.abort();
      }
      if (url.origin !== ORIGIN) return route.abort();
      const p = url.pathname;
      if (p === "/" || p === "/index.html") return route.fulfill({ status: 200, contentType: TYPES[".html"]!, body: html });
      const body = p.startsWith("/three/") ? fileBelow(install.root, p.slice(7)) : p.startsWith("/model/") ? fileBelow(modelDir, p.slice(7)) : undefined;
      if (!body) {
        if (p !== "/favicon.ico") note(`not found: ${p}`);
        return route.fulfill({ status: 404, body: "not found" });
      }
      return route.fulfill({ status: 200, body, headers: { "content-type": TYPES[extname(p).toLowerCase()] ?? "application/octet-stream", "cache-control": "no-store" } });
    });
    await page.goto(`${ORIGIN}/index.html`, { waitUntil: "load", timeout: 30_000 });
    try {
      await page.waitForFunction("window.ready === true", null, { timeout: 60_000 });
    } catch {
      note("the render page did not start (three did not load)");
      return result;
    }
    const url = `/model/${encodeURIComponent(basename(path))}`;
    try {
      result.size = ((await page.evaluate(([u, n]) => (globalThis as unknown as { load(u: string, n: unknown): Promise<number[]> }).load(u as string, n), [url, needs] as const)) as number[]).map((n) => Math.round(n * 1000) / 1000) as [number, number, number];
    } catch (e) {
      note(`the model did not load: ${(e as Error).message.split("\n")[0]}`);
      return result;
    }
    const images: Image[] = [];
    for (const v of views) {
      const [tris, calls] = (await page.evaluate(([a, e]) => (globalThis as unknown as { view(a: number, e: number): Promise<number[]> }).view(a as number, e as number), [v.azimuth, elevation] as const)) as [number, number];
      result.triangles = tris;
      result.drawCalls = calls;
      images.push(decodePng(await page.locator("canvas").screenshot({ type: "png", timeout: 10_000 })));
    }
    const sheet = cappedSheet(images, size, maxBytes);
    result.sheet = sheet.png;
    result.width = sheet.image.width;
    result.height = sheet.image.height;
    result.cell = sheet.cell;
    result.ok = true;
    return result;
  });
}

export function formatRender(r: RenderResult, where?: string): string {
  const out = [`Threesmith model render: ${r.ok ? "OK" : "FAILED"} – ${basename(r.file)} with three ${r.three}`];
  if (r.ok) {
    out.push(`${r.views.length} view(s) on a ${r.width}x${r.height} sheet (${r.cell} px each, ${Math.round((r.sheet?.length ?? 0) / 1024)} kB), left to right, top to bottom, 4 per row:`);
    out.push(`  ${r.views.map((v, i) => `${i + 1} ${v.label}`).join(" · ")}`);
    out.push(`model ${r.size.join(" x ")} (x y z) · ${r.triangles} triangles · ${r.drawCalls} draw calls`);
  }
  for (const p of r.problems) out.push(`▲ ${p}`);
  if (where) out.push(`picture: ${where}`);
  return out.join("\n");
}
