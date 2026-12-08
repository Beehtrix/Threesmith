import { round } from "./util.js";

/**
 * The load of a 3D page, measured where page-load tools cannot look: the time to the first frame that shows something
 * (a canvas that is not one flat colour), the time the page stood still waiting for shader programs, the long tasks,
 * and the bytes per kind of asset (models, textures, scripts, wasm). Budgets on these pass or fail a run.
 *
 * Bytes and counts are exact. Times come from this machine and from software WebGL: compare runs on one machine.
 */

/** Runs before the page's scripts: records long tasks, waits on the shader compiler, and the first non-blank frame. */
export const LOAD_INIT = `(() => {
  const w = window;
  if (w.__tsLoad) return;
  const L = (w.__tsLoad = { firstDraw: null, firstFrame: null, checks: 0, tasks: [], programs: 0, compileMs: 0, waits: [], pending: false });
  try { performance.setResourceTimingBufferSize(3000); } catch (e) { /* older browsers keep 250 */ }
  try {
    new PerformanceObserver((list) => { for (const e of list.getEntries()) if (L.tasks.length < 500) L.tasks.push([Math.round(e.startTime), Math.round(e.duration)]); }).observe({ type: 'longtask', buffered: true });
  } catch (e) { /* no long task timing here */ }
  let probe = null, pg = null;
  // not blank: the canvas is not one flat colour
  const check = (canvas) => {
    L.pending = false;
    if (L.firstFrame !== null || L.checks > 5000 || !canvas || !canvas.width || !canvas.height) return;
    L.checks++;
    try {
      if (!probe) { probe = document.createElement('canvas'); probe.width = 24; probe.height = 24; pg = probe.getContext('2d', { willReadFrequently: true }); }
      pg.clearRect(0, 0, 24, 24);
      pg.drawImage(canvas, 0, 0, 24, 24);
      const d = pg.getImageData(0, 0, 24, 24).data;
      for (let i = 4; i < d.length; i += 4) {
        if (Math.abs(d[i] - d[0]) + Math.abs(d[i + 1] - d[1]) + Math.abs(d[i + 2] - d[2]) + Math.abs(d[i + 3] - d[3]) > 12) { L.firstFrame = performance.now(); return; }
      }
    } catch (e) { L.checks = 1e9; }
  };
  const seen = new WeakSet();
  for (const C of [w.WebGLRenderingContext, w.WebGL2RenderingContext]) {
    if (!C) continue;
    const P = C.prototype;
    for (const name of ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced', 'drawRangeElements']) {
      const f = P[name];
      if (!f) continue;
      P[name] = function () {
        const r = f.apply(this, arguments);
        if (L.firstFrame === null && !L.pending) {
          if (L.firstDraw === null) L.firstDraw = performance.now();
          L.pending = true;
          const canvas = this.canvas;
          // after the render call that issued this draw has returned, while the drawing buffer still holds the frame
          queueMicrotask(() => check(canvas));
        }
        return r;
      };
    }
    // the calls that wait until the compiler is done with a program
    for (const name of ['getProgramParameter', 'getProgramInfoLog', 'getShaderParameter', 'getUniformLocation', 'getActiveUniform', 'getAttribLocation', 'getActiveAttrib']) {
      const f = P[name];
      if (!f) continue;
      P[name] = function (program) {
        const t = performance.now();
        const r = f.apply(this, arguments);
        const ms = performance.now() - t;
        if (name === 'getProgramParameter' && program && !seen.has(program)) { seen.add(program); L.programs++; }
        if (ms >= 1) { L.compileMs += ms; if (ms >= 16 && L.waits.length < 200) L.waits.push([Math.round(t), Math.round(ms)]); }
        return r;
      };
    }
  }
})();`;

/** In the page: what was recorded, with the navigation and resource timing entries. */
export const LOAD_EVAL = `(() => {
  const L = window.__tsLoad;
  if (!L) return null;
  const nav = performance.getEntriesByType('navigation')[0];
  const res = performance.getEntriesByType('resource').slice(0, 3000).map((e) => [e.name, e.encodedBodySize || 0, e.transferSize || 0, Math.round(e.responseEnd)]);
  return { firstDraw: L.firstDraw, firstFrame: L.firstFrame, tasks: L.tasks, programs: L.programs, compileMs: L.compileMs, waits: L.waits,
    dcl: nav ? nav.domContentLoadedEventEnd : null, load: nav ? nav.loadEventEnd : null, doc: nav ? [nav.name, nav.encodedBodySize || 0, nav.transferSize || 0, Math.round(nav.responseEnd)] : null, res };
})()`;

export type AssetType = "document" | "script" | "style" | "model" | "texture" | "wasm" | "audio" | "video" | "font" | "data" | "other";

const TYPES: [AssetType, RegExp][] = [
  ["model", /\.(?:glb|gltf|bin|drc|fbx|obj|mtl|usdz|ply|stl|vrm|3dm)$/],
  ["texture", /\.(?:png|jpe?g|webp|avif|gif|ktx2?|basis|hdr|exr|dds|svg)$/],
  ["script", /\.(?:m?js|cjs|jsx|tsx?)$/],
  ["wasm", /\.wasm$/],
  ["style", /\.css$/],
  ["audio", /\.(?:mp3|ogg|wav|m4a|aac|flac)$/],
  ["video", /\.(?:mp4|webm|mov|m4v)$/],
  ["font", /\.(?:woff2?|ttf|otf)$/],
  ["data", /\.(?:json|txt|csv|xml)$/],
  ["document", /\.html?$/],
];

/** The kind of asset a URL is, by its file extension. */
export function assetType(url: string): AssetType {
  let path = url;
  try {
    path = new URL(url).pathname;
  } catch {
    path = url.split(/[?#]/)[0] ?? url;
  }
  const lower = path.toLowerCase();
  for (const [type, re] of TYPES) if (re.test(lower)) return type;
  return "other";
}

export interface LoadRaw {
  firstDraw: number | null;
  firstFrame: number | null;
  /** Long tasks: start and duration, ms. */
  tasks: [number, number][];
  programs: number;
  compileMs: number;
  /** Waits of 16 ms or more on the shader compiler: start and duration. */
  waits: [number, number][];
  dcl: number | null;
  load: number | null;
  doc: [string, number, number, number] | null;
  /** Resources: URL, encoded body bytes, transfer bytes, response end ms. */
  res: [string, number, number, number][];
}

export interface LoadReport {
  /** ms from navigation start to the first frame that is not one flat colour; null when there was none. */
  firstFrameMs: number | null;
  /** ms to the first WebGL draw call. */
  firstDrawMs: number | null;
  domContentLoadedMs: number | null;
  loadEventMs: number | null;
  longTasks: { count: number; totalMs: number; longestMs: number; /** Time over 50 ms per task, summed. */ blockingMs: number; worst: { at: number; ms: number }[] };
  shaders: { programs: number; /** Time the page waited on the compiler. */ waitMs: number; longestMs: number; stalls: { at: number; ms: number }[] };
  bytes: {
    totalKb: number;
    requests: number;
    byType: Partial<Record<AssetType, { files: number; kb: number }>>;
    largest: { url: string; type: AssetType; kb: number }[];
    /** Requests whose size the browser does not tell (another origin without Timing-Allow-Origin). */
    unknown: number;
  };
}

export interface LoadBudget {
  /** ms to the first non-blank frame. */
  firstFrameMs?: number;
  /** The longest task, ms. */
  longTaskMs?: number;
  /** Time over 50 ms per long task, summed, ms. */
  blockingMs?: number;
  /** Time waited on shader compiles, ms. */
  shaderMs?: number;
  /** All bytes loaded, KB. */
  loadKb?: number;
  scriptKb?: number;
  modelKb?: number;
  textureKb?: number;
  requests?: number;
}

const LOAD_BUDGET_SHAPE: Record<keyof LoadBudget, true> = { firstFrameMs: true, longTaskMs: true, blockingMs: true, shaderMs: true, loadKb: true, scriptKb: true, modelKb: true, textureKb: true, requests: true };
export const LOAD_BUDGET_KEYS = Object.keys(LOAD_BUDGET_SHAPE) as (keyof LoadBudget)[];

export interface LoadBudgetResult {
  metric: keyof LoadBudget;
  limit: number;
  /** null: not reached (no non-blank frame). */
  actual: number | null;
  ok: boolean;
}

/** Splits one budget object into the frame budget and the load budget. */
export function splitBudget(budget: object | undefined): { rest: Record<string, number>; load: LoadBudget } {
  const rest: Record<string, number> = {};
  const load: LoadBudget = {};
  for (const [k, v] of Object.entries(budget ?? {}) as [string, number | undefined][]) {
    if (v === undefined) continue;
    if ((LOAD_BUDGET_KEYS as string[]).includes(k)) load[k as keyof LoadBudget] = v;
    else rest[k] = v;
  }
  return { rest, load };
}

const shortUrl = (url: string, origin: string | undefined): string => {
  if (url.startsWith("data:")) return `${url.slice(0, 30)}...`;
  const u = origin && url.startsWith(origin) ? url.slice(origin.length) : url;
  const clean = u.split(/[?#]/)[0] ?? u;
  return clean.length > 80 ? `...${clean.slice(-77)}` : clean;
};

/** Turns what the page recorded into the report. Pure: tested without a browser. */
export function summarizeLoad(raw: LoadRaw, pageUrl?: string): LoadReport {
  let origin: string | undefined;
  try {
    origin = pageUrl ? new URL(pageUrl).origin : undefined;
  } catch {
    origin = undefined;
  }
  const tasks = raw.tasks.map(([at, ms]) => ({ at, ms }));
  const byType: LoadReport["bytes"]["byType"] = {};
  const all: { url: string; type: AssetType; bytes: number }[] = [];
  let unknown = 0;
  const add = (url: string, encoded: number, transfer: number, type: AssetType) => {
    if (url.startsWith("data:") || url.startsWith("blob:")) return;
    const bytes = encoded || transfer;
    if (!bytes) unknown++;
    const t = (byType[type] ??= { files: 0, kb: 0 });
    t.files++;
    t.kb += bytes;
    all.push({ url, type, bytes });
  };
  if (raw.doc) add(raw.doc[0], raw.doc[1], raw.doc[2], "document");
  for (const [url, encoded, transfer] of raw.res) add(url, encoded, transfer, assetType(url));
  const total = all.reduce((a, x) => a + x.bytes, 0);
  for (const t of Object.values(byType)) t.kb = round(t.kb / 1024, 1);
  const waits = raw.waits.map(([at, ms]) => ({ at, ms }));
  const ms = (v: number | null): number | null => (v === null || !Number.isFinite(v) || v <= 0 ? null : Math.round(v));
  return {
    firstFrameMs: ms(raw.firstFrame),
    firstDrawMs: ms(raw.firstDraw),
    domContentLoadedMs: ms(raw.dcl),
    loadEventMs: ms(raw.load),
    longTasks: {
      count: tasks.length,
      totalMs: tasks.reduce((a, t) => a + t.ms, 0),
      longestMs: Math.max(0, ...tasks.map((t) => t.ms)),
      blockingMs: tasks.reduce((a, t) => a + Math.max(0, t.ms - 50), 0),
      worst: [...tasks].sort((a, b) => b.ms - a.ms || a.at - b.at).slice(0, 5),
    },
    shaders: { programs: raw.programs, waitMs: Math.round(raw.compileMs), longestMs: Math.max(0, ...waits.map((w) => w.ms)), stalls: [...waits].sort((a, b) => b.ms - a.ms || a.at - b.at).slice(0, 5) },
    bytes: {
      totalKb: round(total / 1024, 1),
      requests: all.length,
      byType,
      largest: [...all].sort((a, b) => b.bytes - a.bytes || (a.url < b.url ? -1 : 1)).slice(0, 5).map((x) => ({ url: shortUrl(x.url, origin), type: x.type, kb: round(x.bytes / 1024, 1) })),
      unknown,
    },
  };
}

/** Each budget with the measured value. A budget on a value that was never reached (no first frame) fails. */
export function judgeLoad(r: LoadReport, budget: LoadBudget): LoadBudgetResult[] {
  const actual: Record<keyof LoadBudget, number | null> = {
    firstFrameMs: r.firstFrameMs,
    longTaskMs: r.longTasks.longestMs,
    blockingMs: r.longTasks.blockingMs,
    shaderMs: r.shaders.waitMs,
    loadKb: r.bytes.totalKb,
    scriptKb: r.bytes.byType.script?.kb ?? 0,
    modelKb: r.bytes.byType.model?.kb ?? 0,
    textureKb: r.bytes.byType.texture?.kb ?? 0,
    requests: r.bytes.requests,
  };
  return LOAD_BUDGET_KEYS.filter((k) => budget[k] !== undefined).map((k) => ({ metric: k, limit: budget[k]!, actual: actual[k], ok: actual[k] !== null && actual[k]! <= budget[k]! }));
}

const ORDER: AssetType[] = ["model", "texture", "script", "wasm", "audio", "video", "font", "style", "data", "document", "other"];

export function formatLoad(r: LoadReport, budgets: LoadBudgetResult[] = []): string[] {
  const out: string[] = [];
  out.push(
    `load: first frame with something on it ${r.firstFrameMs === null ? "never (the canvas stayed one flat colour, or nothing drew)" : `at ${r.firstFrameMs} ms`}${r.firstDrawMs !== null ? ` (first draw call ${r.firstDrawMs} ms)` : ""}${r.domContentLoadedMs !== null ? ` · DOMContentLoaded ${r.domContentLoadedMs} ms` : ""}${r.loadEventMs !== null ? ` · load event ${r.loadEventMs} ms` : ""}`,
  );
  const s = r.shaders;
  out.push(`  shaders: ${s.programs} program(s), ${s.waitMs} ms waited on the compiler${s.stalls.length ? `; stalls: ${s.stalls.map((x) => `${x.ms} ms @${x.at}ms`).join(", ")} (warm up with renderer.compileAsync(scene, camera) behind the loading screen)` : ""}`);
  const t = r.longTasks;
  out.push(`  long tasks: ${t.count}${t.count ? `, longest ${t.longestMs} ms, ${t.blockingMs} ms over 50 ms in total; worst: ${t.worst.map((x) => `${x.ms} ms @${x.at}ms`).join(", ")}` : ""}`);
  const b = r.bytes;
  const types = ORDER.filter((k) => b.byType[k]).map((k) => `${k} ${b.byType[k]!.kb} KB (${b.byType[k]!.files})`);
  out.push(`  bytes: ${b.totalKb} KB in ${b.requests} request(s): ${types.join(", ") || "none"}${b.unknown ? `; ${b.unknown} of unknown size (another origin)` : ""}`);
  if (b.largest.length) out.push(`  largest: ${b.largest.map((x) => `${x.url} ${x.kb} KB`).join(", ")}`);
  for (const x of budgets) out.push(`${x.ok ? "ok  " : "OVER"} budget ${x.metric} ${x.actual === null ? "not reached" : x.actual} (limit ${x.limit})`);
  return out;
}
