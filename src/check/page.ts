import { recordUnexplained } from "../dream/signals.js";
import { readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import type { Browser, CDPSession, Page } from "playwright-core";
import { findChromium, loadPlaywright, WEBGL_ARGS, WEBGPU_ARGS } from "./browser.js";
import { clockInit, clockSettings, markVirtual } from "./clock.js";
import { serveStatic, type StaticServer } from "./server.js";
import { indexFor } from "../core.js";
import type { ApiIndex } from "../api/index-builder.js";
import { explain, parseShaderErrors } from "../explain/explain.js";
import { locateCode } from "../explain/locate.js";
import type { Issue } from "./check.js";
import { swapPath } from "../compare/releases.js";
import { CancelledError, currentSignal } from "../abort.js";

/** How to open a page: the options check, play, perf and leaks share. */
export interface PageOptions {
  /** Folder with the page, or an http(s) URL of a running dev server. */
  target: string;
  /** HTML file inside the folder. Default index.html. */
  entry?: string;
  /** Folder the static server serves, when the page needs files above its own folder (for example ../node_modules). Default: the target folder. */
  root?: string;
  width?: number;
  height?: number;
  /** Also try WebGPU (best effort). */
  webgpu?: boolean;
  /** Where screenshots and run state live. Default <folder>/.threesmith. */
  stateDir?: string;
  /** Console warnings and failed requests that are not a problem. Substring match. */
  ignore?: string[];
  /** Deterministic clock: seed for Math.random. Setting seed or fixedDt pauses the clock (see clock.ts). */
  seed?: number;
  /** Deterministic clock: milliseconds per frame (default 1000/60 when seed is set). */
  fixedDt?: number;
  /** Device emulation (three_device): pixel ratio, mobile viewport, touch, and CPU slow-down through CDP. */
  device?: { deviceScaleFactor?: number; isMobile?: boolean; hasTouch?: boolean; cpuThrottle?: number };
  /** More init scripts, after the ones the tool installs. */
  extraInit?: string[];
  /** Serve this three package (a folder with build/) for every three file the page loads (three_compare; see swapPath). */
  swapThree?: string;
  /** Stops the run and closes the browser when it aborts (an MCP call the client cancelled). Default: the signal of the running call. */
  signal?: AbortSignal;
  /** The whole run may take this long, in ms, before the browser is closed (default 300000, $THREESMITH_PAGE_DEADLINE_MS). */
  deadlineMs?: number;
  /** One page call (an evaluate, a screenshot) may take this long, in ms (default 30000, $THREESMITH_PAGE_TIMEOUT_MS). */
  callTimeoutMs?: number;
}

/** The page stopped answering, crashed, or ran out of time: the message says which, and what to look for. */
export class PageStuckError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PageStuckError";
  }
}

/** Problems collected from one page; a page that logs errors in a loop stops being listened to at this many. */
export const MAX_ISSUES = 200;
const MAX_MESSAGE = 600;

const envMs = (name: string, fallback: number): number => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

let live = 0;
/** Browsers opened by openPage that are not closed yet (0 when no run is going on). */
export const liveBrowsers = (): number => live;

/** "path not found" for a page folder that is not there or is a file, before anything is created for it. */
export function assertPageFolder(target: string): void {
  if (/^https?:\/\//.test(target)) return;
  let dir = false;
  try {
    dir = statSync(target).isDirectory();
  } catch {
    throw new Error(`path not found: ${target}`);
  }
  if (!dir) throw new Error(`path not found: ${target} is a file; pass the folder of the page (and the HTML file as the entry, default index.html)`);
}

/** A Chromium a tool starts for a page of its own (a shader compile, a model render, an image coder), under the limits of openPage. */
export interface GuardedBrowser {
  browser: Browser;
  /** Why the run was stopped early (crash, deadline, cancelled). */
  stopped(): Error | undefined;
  /** Puts a page under the limits: a time limit per call, a crash ends the run. */
  watch(page: Page, callTimeoutMs?: number): void;
  /** Runs `fn`; an error after a stop is the reason of the stop. The browser is closed on every way out. */
  run<T>(fn: () => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/**
 * Starts headless Chromium for a tool that serves its own page. The same rules as openPage: the call's cancellation
 * signal and a deadline close the browser, a crashed or hung page ends the run with a clear message, and the browser
 * is counted in liveBrowsers until it is closed.
 */
export async function launchGuarded(opts: { args?: string[]; signal?: AbortSignal; deadlineMs?: number; callTimeoutMs?: number; what?: string } = {}): Promise<GuardedBrowser> {
  const signal = opts.signal ?? currentSignal();
  if (signal?.aborted) throw new CancelledError();
  const pw = await loadPlaywright();
  const executablePath = findChromium();
  const browser = await pw.chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}), args: opts.args ?? [...WEBGL_ARGS] });
  live++;
  const what = opts.what ?? "The page";
  const callMs = opts.callTimeoutMs ?? envMs("THREESMITH_PAGE_TIMEOUT_MS", 30_000);
  const deadlineMs = opts.deadlineMs ?? envMs("THREESMITH_PAGE_DEADLINE_MS", 300_000);
  let stopped: Error | undefined;
  let closing: Promise<void> | undefined;
  let onAbort: (() => void) | undefined;
  const close = (): Promise<void> =>
    (closing ??= (async () => {
      clearTimeout(deadline);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([browser.close().catch(() => undefined), new Promise<void>((r) => (timer = setTimeout(r, 10_000)))]);
      if (timer) clearTimeout(timer);
      live--;
    })());
  const stop = (reason: Error): void => {
    if (stopped) return;
    stopped = reason;
    void close();
  };
  const deadline = setTimeout(() => stop(new PageStuckError(`The run took more than ${Math.round(deadlineMs / 1000)} s and was stopped; the browser is closed.`)), deadlineMs);
  deadline.unref();
  if (signal) {
    onAbort = () => stop(new CancelledError());
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  }
  const watch = (page: Page, ms: number = callMs): void => {
    page.setDefaultTimeout(ms);
    page.on("crash", () => stop(new PageStuckError(`${what} crashed (the renderer process died: usually out of memory).`)));
    const evaluate = page.evaluate.bind(page) as (...a: unknown[]) => Promise<unknown>;
    (page as unknown as { evaluate: (...a: unknown[]) => Promise<unknown> }).evaluate = async (...a: unknown[]) => {
      if (stopped) throw stopped;
      let timer: NodeJS.Timeout | undefined;
      try {
        return await Promise.race([
          evaluate(...a),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              const err = new PageStuckError(`${what} did not answer within ${Math.round(ms / 1000)} s. The browser is closed.`);
              stop(err);
              reject(err);
            }, ms);
          }),
        ]);
      } catch (e) {
        throw stopped ?? e;
      } finally {
        if (timer) clearTimeout(timer);
      }
    };
  };
  return {
    browser,
    stopped: () => stopped,
    watch,
    close,
    async run<T>(fn: () => Promise<T>): Promise<T> {
      try {
        if (stopped) throw stopped;
        const value = await fn();
        // a result gathered from a run that was stopped half-way is not a result
        if (stopped) throw stopped;
        return value;
      } catch (e) {
        throw stopped ?? e;
      } finally {
        await close();
      }
    },
  };
}

export interface OpenedPage {
  page: Page;
  browser: Browser;
  url: string;
  isUrl: boolean;
  /** The page's folder (the working directory for a URL). */
  folder: string;
  serveRoot: string;
  stateDir: string;
  /** Errors and warnings the page raised so far; keeps filling while the page runs. */
  issues: Issue[];
  /** False when the page could not be opened (a load-failed issue says why). */
  loaded: boolean;
  /** With swapThree: the paths inside the package that were served instead of the page's own three files. */
  swapped: string[];
  /** Why the run was stopped early (the page hung or crashed, the deadline passed, the call was cancelled). */
  stopped?: Error;
  /** A Chrome DevTools Protocol session on the page (garbage collection, heap size). */
  cdp(): Promise<CDPSession>;
  close(): Promise<void>;
}

/**
 * Launches headless Chromium with software WebGL, serves the folder, installs the init scripts, collects console,
 * page and request errors (with explanations and shader lines mapped to the project), and opens the page.
 */
export async function openPage(opts: PageOptions & { init?: string[] }): Promise<OpenedPage> {
  const clock = clockSettings(opts);
  assertPageFolder(opts.target);
  const signal = opts.signal ?? currentSignal();
  if (signal?.aborted) throw new CancelledError();
  const pw = await loadPlaywright();
  const isUrl = /^https?:\/\//.test(opts.target);
  const folder = isUrl ? process.cwd() : resolve(opts.target);
  const serveRoot = opts.root ? resolve(opts.root) : folder;
  let server: StaticServer | undefined;
  const entryPath = relative(serveRoot, join(folder, opts.entry ?? "index.html")).split(sep).join("/");
  const issues: Issue[] = [];
  const ignore = opts.ignore ?? [];
  const skip = (text: string) => ignore.some((i) => text.includes(i));
  const executablePath = findChromium();
  const browser = await pw.chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    args: [...WEBGL_ARGS, ...(opts.webgpu ? WEBGPU_ARGS : [])],
  });
  try {
    server = isUrl ? undefined : await serveStatic(serveRoot);
  } catch (e) {
    await browser.close();
    throw e;
  }
  const url = isUrl ? opts.target : `${server?.url}/${entryPath}`;
  const d = opts.device;
  // From here on the browser runs: whatever happens, it is closed (once), at the latest when the deadline passes.
  live++;
  let closing: Promise<void> | undefined;
  let deadline: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const closeAll = (): Promise<void> =>
    (closing ??= (async () => {
      if (deadline) clearTimeout(deadline);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      // a browser whose page is stuck may not answer close(): do not wait for it for ever
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([browser.close().catch(() => undefined), new Promise<void>((r) => (timer = setTimeout(r, 10_000)))]);
      if (timer) clearTimeout(timer);
      live--;
      await Promise.race([server?.close().catch(() => undefined), new Promise<void>((r) => setTimeout(r, 2000).unref())]);
    })());
  try {
    return await openIn();
  } catch (e) {
    await closeAll();
    throw e;
  }
  async function openIn(): Promise<OpenedPage> {
  const page = await browser.newPage({ viewport: { width: opts.width ?? 800, height: opts.height ?? 600 }, deviceScaleFactor: d?.deviceScaleFactor ?? 1, ...(d?.isMobile ? { isMobile: true } : {}), ...(d?.hasTouch ? { hasTouch: true } : {}) });
  // The clock goes first, so the frame counters of the other init scripts count its frames.
  if (clock) {
    await page.addInitScript(clockInit(clock));
    markVirtual(page, clock.fixedDt);
  }
  for (const script of [...(opts.init ?? []), ...(opts.extraInit ?? [])]) await page.addInitScript(script);
  let index: ApiIndex | undefined;
  try {
    index = isUrl ? undefined : indexFor(folder);
  } catch {
    index = undefined; // three not installed next to the page: explanations without exact names
  }
  const annotate = (issue: Issue, text: string): Issue => {
    const ex = explain(text, index);
    if (ex.length) issue.explanations = ex;
    else if (issue.severity === "error") recordUnexplained(text);
    if (text.includes("\n")) issue.detail = text.slice(0, 4000);
    if (ex.some((e) => e.id === "shader-error")) {
      issue.shader = parseShaderErrors(text).map((e) => {
        const source = !isUrl && e.code ? locateCode(serveRoot, e.code) : undefined;
        return { ...e, ...(source ? { source } : {}) };
      });
    }
    return issue;
  };
  // A page that logs or fails in a loop: collect MAX_ISSUES, say so once, and stop listening (every console message
  // of a spamming page would otherwise cross the wire and be explained).
  let capped = false;
  const add = (issue: Issue): void => {
    if (capped) return;
    if (issues.length >= MAX_ISSUES) {
      capped = true;
      for (const ev of ["console", "pageerror", "requestfailed", "response"] as const) page.removeAllListeners(ev);
      issues.push({ kind: "too-many-issues", severity: "warn", message: `The page raised more than ${MAX_ISSUES} problems; the rest are not collected. Fix the first ones: a page that logs an error every frame usually has one cause.` });
      return;
    }
    issues.push(issue);
  };
  const firstLine = (text: string): string => (text.split("\n", 1)[0] ?? "").slice(0, MAX_MESSAGE);
  page.on("pageerror", (e) => {
    const text = String(e.message ?? e).slice(0, 20_000);
    add(annotate({ kind: "page-error", severity: "error", message: firstLine(text) }, text));
  });
  page.on("console", (m) => {
    const type = m.type();
    if (type !== "error" && type !== "warning") return;
    const text = m.text().slice(0, 20_000);
    if (skip(text)) return;
    if (type === "error") {
      // failed resource loads are reported by requestfailed/response with the URL
      if (/Failed to load resource/.test(text)) return;
      add(annotate({ kind: "console-error", severity: "error", message: firstLine(text) }, text));
    } else if (/THREE\./.test(text)) {
      add(annotate({ kind: "console-warn", severity: "warn", message: firstLine(text) }, text));
    }
  });
  page.on("requestfailed", (r) => {
    if (skip(r.url())) return;
    const why = r.failure()?.errorText ?? "failed";
    const push = () => add({ kind: "request-failed", severity: "error", message: `${r.url().slice(0, MAX_MESSAGE)} (${why})` });
    // Chromium reports a fetch whose body was read through a stream reader (three's FileLoader) as ERR_ABORTED at
    // the end, although the whole response arrived: only a request without a good response failed.
    if (why !== "net::ERR_ABORTED") return void push();
    // a response of 400 or more is already reported by the "response" handler
    void r.response().then((res) => (res ? undefined : push()), push);
  });
  page.on("response", (r) => {
    if (r.status() >= 400 && !skip(r.url())) add({ kind: "request-failed", severity: "error", message: `${r.url().slice(0, MAX_MESSAGE)} -> HTTP ${r.status()}` });
  });
  let session: CDPSession | undefined;
  const opened: OpenedPage = {
    page,
    browser,
    url,
    isUrl,
    folder,
    serveRoot,
    stateDir: resolve(opts.stateDir ?? join(folder, ".threesmith")),
    issues,
    loaded: false,
    swapped: [],
    cdp: async () => (session ??= await page.context().newCDPSession(page)),
    close: closeAll,
  };
  // Stop: the reason is kept, said once as an issue, and the browser is closed, which ends every pending page call.
  const stop = (reason: Error, kind?: Issue["kind"]): void => {
    if (opened.stopped) return;
    opened.stopped = reason;
    if (kind) issues.push({ kind, severity: "error", message: reason.message });
    void closeAll();
  };
  const callMs = opts.callTimeoutMs ?? envMs("THREESMITH_PAGE_TIMEOUT_MS", 30_000);
  const deadlineMs = opts.deadlineMs ?? envMs("THREESMITH_PAGE_DEADLINE_MS", 300_000);
  page.setDefaultTimeout(callMs);
  page.on("crash", () => stop(new PageStuckError("The page crashed (the renderer process died: usually out of memory, e.g. geometries or arrays made in an endless loop)."), "page-crashed"));
  deadline = setTimeout(() => stop(new PageStuckError(`The run took more than ${Math.round(deadlineMs / 1000)} s and was stopped; the browser is closed.`), "page-hung"), deadlineMs);
  deadline.unref();
  if (signal) {
    onAbort = () => stop(new CancelledError());
    signal.addEventListener("abort", onAbort, { once: true });
    // cancelled while the browser was starting: the event is over, so act on the state
    if (signal.aborted) onAbort();
  }
  // Every evaluate gets a time limit: a page whose main thread is busy (while (true) {}) never answers one.
  const evaluate = page.evaluate.bind(page) as (...a: unknown[]) => Promise<unknown>;
  (page as unknown as { evaluate: (...a: unknown[]) => Promise<unknown> }).evaluate = async (...a: unknown[]) => {
    if (opened.stopped) throw opened.stopped;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        evaluate(...a),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const err = new PageStuckError(`The page did not answer within ${Math.round(callMs / 1000)} s: its main thread is busy (an endless loop, or one frame that never ends). The browser is closed.`);
            stop(err, "page-hung");
            reject(err);
          }, callMs);
        }),
      ]);
    } catch (e) {
      // a call that failed because the run was stopped says why it was stopped, not "Target closed"
      throw opened.stopped ?? e;
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
  if (d?.cpuThrottle && d.cpuThrottle > 1) {
    try {
      await (await opened.cdp()).send("Emulation.setCPUThrottlingRate", { rate: d.cpuThrottle });
    } catch {
      issues.push({ kind: "console-warn", severity: "warn", message: "CPU throttling is not available in this browser (no Chrome DevTools Protocol): frame times are not slowed down." });
    }
  }
  if (opts.swapThree) {
    const pkg = resolve(opts.swapThree);
    await page.route(
      (u) => swapPath(u.href) !== undefined,
      async (route) => {
        const rel = swapPath(route.request().url())!;
        let body: Buffer | undefined;
        try {
          body = readFileSync(join(pkg, ...rel.split("/")));
        } catch {
          body = undefined;
        }
        if (!opened.swapped.includes(rel)) opened.swapped.push(rel);
        if (!body) return route.fulfill({ status: 404, body: `not in this three release: ${rel}` });
        return route.fulfill({ status: 200, body, headers: { "content-type": /\.json$/.test(rel) ? "application/json" : rel.endsWith(".wasm") ? "application/wasm" : "text/javascript; charset=utf-8", "cache-control": "no-store", "access-control-allow-origin": "*" } });
      },
    );
  }
  if (opened.stopped instanceof CancelledError) throw opened.stopped;
  try {
    await page.goto(url, { waitUntil: "load", timeout: 30_000 });
    opened.loaded = true;
  } catch (e) {
    if (opened.stopped instanceof CancelledError) throw opened.stopped;
    if (!opened.stopped) issues.push({ kind: "load-failed", severity: "error", message: `Could not open ${url}: ${(e as Error).message.split("\n")[0]}` });
  }
  return opened;
  }
}
