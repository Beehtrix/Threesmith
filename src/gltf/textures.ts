import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { launchGuarded, type GuardedBrowser } from "../check/page.js";
import { throwIfCancelled } from "../abort.js";

/**
 * The texture half of `three_gltf optimize`: resize (a largest side, power of two), re-encode as WebP in the headless
 * Chromium the project already uses for its page checks (no image library to install), or as KTX2 with a `toktx` or
 * `basisu` binary when one is on PATH (never a shell: arguments only), and a report per texture of the file bytes and
 * the estimated GPU memory before and after. Works on the gltf-transform document; nothing is written here.
 */

export type TextureFormat = "keep" | "webp" | "ktx2-etc1s" | "ktx2-uastc";

export interface ImageJob {
  data: Uint8Array;
  mime: string;
  /** Size of the output. */
  width: number;
  height: number;
  out: "image/webp" | "image/png" | "image/jpeg";
  /** 0..1; 1 is lossless for WebP. */
  quality: number;
}

export type ImageResult = { data: Uint8Array; hasAlpha: boolean } | { error: string };

/** Decodes, resizes and encodes images. The default one is headless Chromium; tests pass their own. */
export interface ImageCoder {
  convert(job: ImageJob): Promise<ImageResult>;
  close(): Promise<void>;
}

export interface KtxTool {
  name: "toktx" | "basisu";
  path: string;
}

/** Encodes a PNG file as KTX2. The default runs the tool; tests pass their own. */
export type KtxRunner = (tool: KtxTool, o: { input: string; output: string; uastc: boolean; srgb: boolean }) => Promise<void>;

export interface TextureOptions {
  /** Default keep (only resize, in the format it has). */
  format?: TextureFormat;
  /** Largest side in pixels; larger textures are scaled down. */
  maxSize?: number;
  /** Round each side to the nearest power of two. */
  powerOfTwo?: boolean;
  /** 0..1 for WebP and JPEG (default 0.85); 1 writes lossless WebP. */
  quality?: number;
  /** Keep a PNG or JPEG in the file as the core source next to the WebP or KTX2 one, for loaders without the extension. */
  fallback?: boolean;
  /** Replaces the Chromium coder (tests). */
  coder?: ImageCoder;
  /** Replaces the PATH lookup (tests); null: no tool. */
  ktxTool?: KtxTool | null;
  /** Replaces the tool run (tests). */
  ktxRun?: KtxRunner;
}

export interface TextureSide {
  mime: string;
  width: number;
  height: number;
  /** Bytes in the file. */
  bytes: number;
  /** Estimated GPU memory with mipmaps. */
  gpuBytes: number;
}

export interface TextureRow {
  name: string;
  /** Material slots it is used in. */
  slots: string[];
  before: TextureSide;
  after: TextureSide;
  /** What was done, or why nothing. */
  action: string;
  changed: boolean;
}

export interface TextureReport {
  rows: TextureRow[];
  bytesBefore: number;
  bytesAfter: number;
  gpuBefore: number;
  gpuAfter: number;
  /** Things that were asked for and not done, with the reason. */
  skipped: string[];
  notes: string[];
  /** Fallback images to put into the written file: the encoded bytes they stand in for. */
  fallbacks: { match: Uint8Array; data: Uint8Array; mime: string }[];
}

/**
 * GPU memory of a texture, with a full mipmap chain. PNG, JPEG and WebP are all decoded to RGBA8 on upload (4 bytes
 * a pixel, whatever the file size); KTX2 stays compressed on the GPU: 1 byte a pixel for UASTC (ASTC 4x4, BC7) and
 * for ETC1S with alpha, half a byte for ETC1S without. An estimate: the target format depends on the device.
 */
export function gpuBytes(width: number, height: number, mime: string, kind?: "etc1s" | "uastc", alpha = true): number {
  const perPixel = mime === "image/ktx2" ? (kind === "etc1s" && !alpha ? 0.5 : 1) : 4;
  return Math.round(((width * height * perPixel * 4) / 3));
}

const pot = (n: number): number => {
  const lower = 2 ** Math.floor(Math.log2(Math.max(1, n)));
  return n - lower < lower * 2 - n ? lower : lower * 2;
};

/** The size a texture gets: scaled into maxSize keeping its shape, each side to a power of two or a multiple of 4. */
export function targetSize(width: number, height: number, o: { maxSize?: number; powerOfTwo?: boolean; multipleOf4?: boolean }): [number, number] {
  let w = width;
  let h = height;
  const max = o.maxSize && o.maxSize > 0 ? Math.floor(o.maxSize) : undefined;
  if (max && Math.max(w, h) > max) {
    const s = max / Math.max(w, h);
    w = Math.max(1, Math.round(w * s));
    h = Math.max(1, Math.round(h * s));
  }
  if (o.powerOfTwo) {
    w = pot(w);
    h = pot(h);
    while (max && Math.max(w, h) > max && Math.max(w, h) > 1) {
      w = Math.max(1, w >> 1);
      h = Math.max(1, h >> 1);
    }
  }
  if (o.multipleOf4) {
    w = Math.max(4, Math.round(w / 4) * 4);
    h = Math.max(4, Math.round(h / 4) * 4);
  }
  return [w, h];
}

/** toktx or basisu on PATH (toktx first), or undefined. Only the PATH folders are looked at; nothing is run. */
export function findKtxTool(env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): KtxTool | undefined {
  const dirs = (env["PATH"] ?? env["Path"] ?? "").split(platform === "win32" ? ";" : delimiter).filter(Boolean);
  const exts = platform === "win32" ? [".exe", ".cmd", ""] : [""];
  for (const name of ["toktx", "basisu"] as const) {
    for (const dir of dirs) {
      for (const ext of exts) {
        const p = join(dir, `${name}${ext}`);
        if (existsSync(p)) return { name, path: p };
      }
    }
  }
  return undefined;
}

/** The arguments of the KTX2 encode, for either tool. */
export function ktxArgs(tool: KtxTool["name"], o: { input: string; output: string; uastc: boolean; srgb: boolean }): string[] {
  if (tool === "toktx") {
    return ["--t2", "--genmipmap", "--encode", o.uastc ? "uastc" : "etc1s", ...(o.uastc ? ["--zcmp", "18"] : []), "--assign_oetf", o.srgb ? "srgb" : "linear", ...(o.srgb ? [] : ["--assign_primaries", "none"]), o.output, o.input];
  }
  return ["-ktx2", ...(o.uastc ? ["-uastc"] : []), ...(o.srgb ? [] : ["-linear"]), "-mipmap", "-output_file", o.output, o.input];
}

const runKtx: KtxRunner = (tool, o) =>
  new Promise((ok, fail) => {
    execFile(tool.path, ktxArgs(tool.name, o), { timeout: 300_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, _stdout, stderr) => {
      if (err) fail(new Error(`${tool.name} failed: ${(String(stderr).trim().split("\n").pop() || err.message).slice(0, 300)}`));
      else ok();
    });
  });

/** Runs in the page: decode without premultiplying, draw at the new size on a WebGL canvas that keeps straight alpha, encode. */
const CONVERT = `async (job) => {
  const blob = await (await fetch('data:' + job.mime + ';base64,' + job.b64)).blob();
  let bmp;
  try { bmp = await createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' }); }
  catch (e) { return { error: 'the image could not be decoded (' + job.mime + ')' }; }
  const canvas = document.createElement('canvas');
  canvas.width = job.width; canvas.height = job.height;
  const gl = canvas.getContext('webgl2', { premultipliedAlpha: false, alpha: true, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: true });
  if (!gl) return { error: 'no WebGL 2 context' };
  const max = gl.getParameter(gl.MAX_TEXTURE_SIZE);
  if (Math.max(bmp.width, bmp.height, job.width, job.height) > max) return { error: 'larger than ' + max + ' pixels, the limit of this browser' };
  const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s; };
  const prog = gl.createProgram();
  gl.attachShader(prog, sh(gl.VERTEX_SHADER, '#version 300 es\\nout vec2 uv; void main() { vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2)); uv = vec2(p.x, 1.0 - p.y); gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0); }'));
  gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, '#version 300 es\\nprecision highp float; uniform sampler2D t; in vec2 uv; out vec4 o; void main() { o = texture(t, uv); }'));
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return { error: 'the resize shader did not link' };
  gl.useProgram(prog);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bmp);
  const same = bmp.width === job.width && bmp.height === job.height;
  if (!same) gl.generateMipmap(gl.TEXTURE_2D);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, same ? gl.NEAREST : gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, same ? gl.NEAREST : gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.viewport(0, 0, job.width, job.height);
  gl.disable(gl.BLEND);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  const px = new Uint8Array(job.width * job.height * 4);
  gl.readPixels(0, 0, job.width, job.height, gl.RGBA, gl.UNSIGNED_BYTE, px);
  let hasAlpha = false;
  for (let i = 3; i < px.length; i += 4) if (px[i] < 255) { hasAlpha = true; break; }
  const out = await new Promise((ok) => canvas.toBlob(ok, job.out, job.quality));
  if (!out || out.type !== job.out) return { error: 'this browser cannot encode ' + job.out };
  const url = await new Promise((ok, fail) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = () => fail(r.error); r.readAsDataURL(out); });
  const ext = gl.getExtension('WEBGL_lose_context'); if (ext) ext.loseContext();
  return { b64: String(url).slice(String(url).indexOf(',') + 1), hasAlpha };
}`;

/** The coder in headless Chromium. The browser starts on the first image. */
export function chromiumCoder(): ImageCoder {
  let guarded: GuardedBrowser | undefined;
  let page: import("playwright-core").Page | undefined;
  const open = async () => {
    if (page) return page;
    // the limits of every page run: the call's cancellation and a deadline close the browser, a crash ends the run
    guarded = await launchGuarded({ what: "The texture coder page", callTimeoutMs: 120_000 });
    try {
      const p = await guarded.browser.newPage({ viewport: { width: 64, height: 64 } });
      guarded.watch(p);
      await p.route("**/*", (route) => (new URL(route.request().url()).pathname === "/" ? route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>threesmith textures</title>" }) : route.fulfill({ status: 404, body: "" })));
      await p.goto("http://threesmith.invalid/", { waitUntil: "load" });
      page = p;
    } catch (e) {
      const why = guarded.stopped() ?? e;
      await guarded.close();
      guarded = undefined;
      throw why;
    }
    return page;
  };
  return {
    async convert(job) {
      const p = await open();
      let r: { b64?: string; hasAlpha?: boolean; error?: string };
      try {
        r = (await p.evaluate(`(${CONVERT})(${JSON.stringify({ b64: Buffer.from(job.data).toString("base64"), mime: job.mime, width: job.width, height: job.height, out: job.out, quality: job.quality })})`)) as typeof r;
      } catch (e) {
        // a stopped run (cancelled, crashed, out of time) ends the whole pipeline; one image the page cannot code does not
        if (guarded?.stopped()) throw guarded.stopped();
        throw e;
      }
      if (r.error || !r.b64) return { error: r.error ?? "no output" };
      return { data: new Uint8Array(Buffer.from(r.b64, "base64")), hasAlpha: !!r.hasAlpha };
    },
    async close() {
      await guarded?.close();
      guarded = undefined;
      page = undefined;
    },
  };
}

type Doc = import("@gltf-transform/core").Document;
type Texture = import("@gltf-transform/core").Texture;
type Extensions = typeof import("@gltf-transform/extensions");
type Functions = typeof import("@gltf-transform/functions");

const SHORT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpeg", "image/webp": "webp", "image/ktx2": "ktx2", "image/avif": "avif" };
export const mimeName = (mime: string): string => SHORT[mime] ?? mime.replace(/^image\//, "");

/** Every texture with its size, file bytes and estimated GPU memory, without changing anything. */
export function measureTextures(doc: Doc, fn: Functions): TextureRow[] {
  return doc.getRoot().listTextures().map((t, i) => {
    const side = sideOf(t);
    return { name: nameOf(t, i), slots: fn.listTextureSlots(t), before: side, after: side, action: "kept", changed: false };
  });
}

const nameOf = (t: Texture, i: number): string => (t.getName() || t.getURI().split("/").pop() || `texture ${i}`).slice(0, 60);

function sideOf(t: Texture, kind?: "etc1s" | "uastc", alpha = true): TextureSide {
  const size = t.getSize();
  const [w, h] = size ?? [0, 0];
  const mime = t.getMimeType();
  return { mime, width: w, height: h, bytes: t.getImage()?.byteLength ?? 0, gpuBytes: gpuBytes(w, h, mime, kind, alpha) };
}

/** Resizes and re-encodes the textures of a document in place and reports each one. */
export async function processTextures(doc: Doc, ext: Extensions, fn: Functions, opts: TextureOptions): Promise<TextureReport> {
  const format = opts.format ?? "keep";
  const quality = Math.min(1, Math.max(0.01, opts.quality ?? 0.85));
  const wantKtx = format === "ktx2-etc1s" || format === "ktx2-uastc";
  const report: TextureReport = { rows: [], bytesBefore: 0, bytesAfter: 0, gpuBefore: 0, gpuAfter: 0, skipped: [], notes: [], fallbacks: [] };
  const textures = doc.getRoot().listTextures();
  const tool = wantKtx ? (opts.ktxTool === undefined ? findKtxTool() : (opts.ktxTool ?? undefined)) : undefined;
  if (wantKtx && !tool) {
    report.skipped.push(`KTX2 (${format}) was skipped: neither toktx (KTX-Software) nor basisu is on PATH. Install one and run again${opts.maxSize || opts.powerOfTwo ? "; the resize below was still done" : ""}, or use textures: webp, which needs no tool.`);
  }
  const ktx = wantKtx && tool ? tool : undefined;
  const coder = opts.coder ?? chromiumCoder();
  let tmp: string | undefined;
  let usedWebp = false;
  let usedKtx = false;
  let alphaNote = false;
  try {
    for (const [i, t] of textures.entries()) {
      throwIfCancelled();
      const before = sideOf(t);
      const row: TextureRow = { name: nameOf(t, i), slots: fn.listTextureSlots(t), before, after: before, action: "kept", changed: false };
      report.rows.push(row);
      const image = t.getImage();
      if (!image || !before.width || !before.height) {
        row.action = "kept: the image could not be read";
        continue;
      }
      if (!["image/png", "image/jpeg", "image/webp"].includes(before.mime)) {
        row.action = `kept: ${mimeName(before.mime)} is not re-encoded`;
        continue;
      }
      const [w, h] = targetSize(before.width, before.height, { ...(opts.maxSize ? { maxSize: opts.maxSize } : {}), ...(opts.powerOfTwo ? { powerOfTwo: true } : {}), ...(ktx ? { multipleOf4: true } : {}) });
      const resized = w !== before.width || h !== before.height;
      const srgb = fn.getTextureColorSpace(t) === "srgb";
      const keepMime = before.mime as ImageJob["out"];
      const outMime: ImageJob["out"] = ktx ? "image/png" : format === "webp" ? "image/webp" : keepMime;
      if (!resized && !ktx && outMime === before.mime) {
        row.action = format === "webp" ? "kept: already WebP" : "kept: already within the size";
        continue;
      }
      const coded = await coder.convert({ data: image, mime: before.mime, width: w, height: h, out: outMime, quality });
      if ("error" in coded) {
        row.action = `kept: ${coded.error}`;
        continue;
      }
      let data = coded.data;
      let mime: string = outMime;
      let kind: "etc1s" | "uastc" | undefined;
      const did: string[] = [];
      if (resized) did.push(`resized ${before.width}x${before.height} -> ${w}x${h}`);
      if (ktx) {
        tmp ??= mkdtempSync(join(tmpdir(), "threesmith-ktx-"));
        const input = join(tmp, `t${i}.png`);
        const output = join(tmp, `t${i}.ktx2`);
        writeFileSync(input, data);
        try {
          await (opts.ktxRun ?? runKtx)(ktx, { input, output, uastc: format === "ktx2-uastc", srgb });
          data = new Uint8Array(readFileSync(output));
          mime = "image/ktx2";
          kind = format === "ktx2-uastc" ? "uastc" : "etc1s";
          did.push(`KTX2 ${kind === "uastc" ? "UASTC" : "ETC1S"} (${ktx.name}, ${srgb ? "sRGB" : "linear"})`);
        } catch (e) {
          row.action = `kept: ${(e as Error).message}`;
          continue;
        }
      } else if (outMime !== before.mime) did.push(`WebP${quality >= 1 ? " lossless" : ` q${Math.round(quality * 100)}`}`);
      // a re-encode that is not smaller and changes no size is not worth a second generation of loss
      if (!resized && mime !== "image/ktx2" && data.byteLength >= before.bytes) {
        row.action = `kept: ${mimeName(mime)} would be ${data.byteLength} bytes, not smaller than the ${mimeName(before.mime)}`;
        continue;
      }
      if (coded.hasAlpha && mime !== "image/ktx2" && mime !== "image/png" && quality < 1) alphaNote = true;
      if (opts.fallback && (mime === "image/webp" || mime === "image/ktx2")) {
        // the core source a loader without the extension reads: the same picture, same size, as PNG or JPEG
        const fbMime: ImageJob["out"] = before.mime === "image/jpeg" ? "image/jpeg" : "image/png";
        let fb: Uint8Array | undefined = !resized && before.mime === fbMime ? image : undefined;
        if (!fb) {
          const f = await coder.convert({ data: image, mime: before.mime, width: w, height: h, out: fbMime, quality });
          if (!("error" in f)) fb = f.data;
        }
        if (fb) {
          report.fallbacks.push({ match: data, data: fb, mime: fbMime });
          did.push(`${mimeName(fbMime)} fallback kept`);
        }
      }
      t.setImage(data as Uint8Array<ArrayBuffer>).setMimeType(mime);
      const uri = t.getURI();
      if (uri) t.setURI(uri.replace(/\.[a-z0-9]+$/i, `.${mime === "image/ktx2" ? "ktx2" : mimeName(mime) === "jpeg" ? "jpg" : mimeName(mime)}`));
      if (mime === "image/webp") usedWebp = true;
      if (mime === "image/ktx2") usedKtx = true;
      row.after = { mime, width: w, height: h, bytes: data.byteLength, gpuBytes: gpuBytes(w, h, mime, kind, coded.hasAlpha) };
      row.action = did.join(", ");
      row.changed = true;
    }
  } finally {
    if (!opts.coder) await coder.close();
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  }
  if (usedWebp) doc.createExtension(ext.EXTTextureWebP).setRequired(true);
  if (usedKtx) doc.createExtension(ext.KHRTextureBasisu).setRequired(true);
  for (const r of report.rows) {
    report.bytesBefore += r.before.bytes;
    report.bytesAfter += r.after.bytes;
    report.gpuBefore += r.before.gpuBytes;
    report.gpuAfter += r.after.gpuBytes;
  }
  const fallback = report.fallbacks.length > 0;
  if (usedWebp) report.notes.push(`WebP textures are written with EXT_texture_webp${fallback ? " (used, not required: the PNG or JPEG stays as the core source for loaders without it)" : " (required)"}: three's GLTFLoader reads it without setup. WebP makes the download smaller, not the GPU memory: only a smaller size or KTX2 does that.`);
  if (usedKtx) report.notes.push(`KTX2 textures are written with KHR_texture_basisu${fallback ? " (used, not required: the PNG or JPEG stays as the core source)" : " (required)"}: the page needs a KTX2Loader with the Basis transcoder; three_decoders (write: true) sets it up.`);
  if (alphaNote) report.notes.push("A texture with an alpha channel was encoded as lossy WebP: check cut-out edges, or use texture_quality: 1 (lossless).");
  return report;
}

/** The JSON and BIN chunk of a .glb. */
function readGlb(glb: Uint8Array): { json: Record<string, unknown>; bin: Uint8Array } {
  const view = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  if (glb.byteLength < 20 || view.getUint32(0, true) !== 0x46546c67) throw new Error("not a .glb");
  const jsonLength = view.getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + jsonLength))) as Record<string, unknown>;
  const binStart = 20 + jsonLength;
  let bin: Uint8Array = new Uint8Array(0);
  if (binStart + 8 <= glb.byteLength && view.getUint32(binStart + 4, true) === 0x004e4942) bin = glb.subarray(binStart + 8, binStart + 8 + view.getUint32(binStart, true));
  return { json, bin };
}

function writeGlb(json: Record<string, unknown>, bin: Uint8Array): Uint8Array {
  let text = new TextEncoder().encode(JSON.stringify(json));
  const jsonPad = (4 - (text.byteLength % 4)) % 4;
  if (jsonPad) {
    const padded = new Uint8Array(text.byteLength + jsonPad).fill(0x20);
    padded.set(text);
    text = padded;
  }
  const binPad = (4 - (bin.byteLength % 4)) % 4;
  const total = 12 + 8 + text.byteLength + 8 + bin.byteLength + binPad;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, total, true);
  view.setUint32(12, text.byteLength, true);
  view.setUint32(16, 0x4e4f534a, true);
  out.set(text, 20);
  const b = 20 + text.byteLength;
  view.setUint32(b, bin.byteLength + binPad, true);
  view.setUint32(b + 4, 0x004e4942, true);
  out.set(bin, b + 8);
  return out;
}

const same = (a: Uint8Array, b: Uint8Array): boolean => a.byteLength === b.byteLength && Buffer.compare(Buffer.from(a.buffer, a.byteOffset, a.byteLength), Buffer.from(b.buffer, b.byteOffset, b.byteLength)) === 0;

/**
 * Adds the fallback images to a written .glb: each texture whose WebP or KTX2 image has a fallback gets it as its core
 * `source` (the extension keeps the compressed one), and the texture extensions go from required to only used, as
 * the EXT_texture_webp and KHR_texture_basisu specifications ask for a file with fallbacks.
 */
export function addFallbackImages(glb: Uint8Array, fallbacks: TextureReport["fallbacks"]): { data: Uint8Array; added: number } {
  if (!fallbacks.length) return { data: glb, added: 0 };
  const { json, bin } = readGlb(glb);
  type Image = { bufferView?: number; mimeType?: string; name?: string };
  type View = { buffer: number; byteOffset?: number; byteLength: number };
  type Tex = { source?: number; extensions?: Record<string, { source?: number }> };
  const images = (json["images"] ?? []) as Image[];
  const views = (json["bufferViews"] ?? []) as View[];
  const textures = (json["textures"] ?? []) as Tex[];
  const buffers = (json["buffers"] ?? []) as { byteLength: number }[];
  if (!buffers.length) return { data: glb, added: 0 };
  const parts: Uint8Array[] = [bin];
  let length = bin.byteLength;
  let added = 0;
  const covered = new Set<string>();
  const made = new Map<number, number>();
  for (const tex of textures) {
    for (const extName of ["EXT_texture_webp", "KHR_texture_basisu"]) {
      const src = tex.extensions?.[extName]?.source;
      if (src === undefined || tex.source !== undefined) continue;
      const view = views[images[src]?.bufferView ?? -1];
      if (!view || view.buffer !== 0) continue;
      const bytes = bin.subarray(view.byteOffset ?? 0, (view.byteOffset ?? 0) + view.byteLength);
      const fb = fallbacks.find((f) => same(f.match, bytes));
      if (!fb) continue;
      let index = made.get(src);
      if (index === undefined) {
        const pad = (4 - (length % 4)) % 4;
        if (pad) parts.push(new Uint8Array(pad));
        length += pad;
        views.push({ buffer: 0, byteOffset: length, byteLength: fb.data.byteLength });
        parts.push(fb.data);
        length += fb.data.byteLength;
        images.push({ bufferView: views.length - 1, mimeType: fb.mime, ...(images[src]?.name ? { name: `${images[src]!.name} (fallback)` } : {}) });
        index = images.length - 1;
        made.set(src, index);
        added++;
      }
      tex.source = index;
      covered.add(extName);
    }
  }
  if (!added) return { data: glb, added: 0 };
  // an extension stays required while a texture has no fallback for it
  for (const extName of covered) {
    const all = textures.every((t) => t.extensions?.[extName]?.source === undefined || t.source !== undefined);
    if (all && Array.isArray(json["extensionsRequired"])) {
      const req = (json["extensionsRequired"] as string[]).filter((e) => e !== extName);
      if (req.length) json["extensionsRequired"] = req;
      else delete json["extensionsRequired"];
    }
  }
  json["images"] = images;
  json["bufferViews"] = views;
  buffers[0]!.byteLength = length;
  const merged = new Uint8Array(length);
  let o = 0;
  for (const p of parts) {
    merged.set(p, o);
    o += p.byteLength;
  }
  return { data: writeGlb(json, merged), added };
}

const size = (n: number): string => (n >= 1048576 ? `${(n / 1048576).toFixed(2)} MB` : `${(n / 1024).toFixed(1)} KB`);

/** The report as lines: the totals, then one line per texture (capped), then what was skipped. */
export function formatTextureReport(r: TextureReport, cap = 12): string[] {
  if (!r.rows.length) return ["textures: none in this model."];
  const out = [`textures: ${r.rows.length}, file ${size(r.bytesBefore)} -> ${size(r.bytesAfter)}, GPU memory (estimate, with mipmaps) ${size(r.gpuBefore)} -> ${size(r.gpuAfter)}; ${r.rows.filter((x) => x.changed).length} changed`];
  const rows = [...r.rows].sort((a, b) => Number(b.changed) - Number(a.changed) || b.before.gpuBytes - a.before.gpuBytes);
  for (const x of rows.slice(0, cap)) {
    const b = x.before;
    const a = x.after;
    const slots = x.slots.length ? ` [${x.slots.slice(0, 3).join(", ")}${x.slots.length > 3 ? ", ..." : ""}]` : "";
    out.push(
      x.changed
        ? `  ${x.name}${slots}: ${mimeName(b.mime)} ${b.width}x${b.height} ${size(b.bytes)}, GPU ${size(b.gpuBytes)} -> ${mimeName(a.mime)} ${a.width}x${a.height} ${size(a.bytes)}, GPU ${size(a.gpuBytes)} (${x.action})`
        : `  ${x.name}${slots}: ${mimeName(b.mime)} ${b.width}x${b.height} ${size(b.bytes)}, GPU ${size(b.gpuBytes)} (${x.action})`,
    );
  }
  if (rows.length > cap) out.push(`  +${rows.length - cap} more`);
  for (const s of r.skipped.slice(0, 8)) out.push(`skipped: ${s}`);
  if (r.skipped.length > 8) out.push(`skipped: +${r.skipped.length - 8} more`);
  return out;
}
