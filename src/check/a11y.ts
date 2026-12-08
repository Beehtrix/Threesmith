import type { Page } from "playwright-core";
import { settle } from "./clock.js";
import { diff } from "./diff.js";
import { decodePng } from "./png.js";
import { round } from "./util.js";

/**
 * Canvas accessibility, measured on the running page (`check --a11y`): what axe and Lighthouse cannot see inside a
 * WebGL canvas. Three questions, each answered from the page itself: does every canvas have a text alternative; does
 * the scene keep moving when the system asks for reduced motion (the page is loaded again with
 * `prefers-reduced-motion: reduce` and two frames are compared); and can a canvas that acts on presses be reached
 * and used with the keyboard. Findings are `warn` and `info`: they never fail the check.
 */

export type A11yKind = "canvas-no-fallback" | "motion-no-reduced-motion" | "canvas-pointer-no-keyboard";

export interface A11yFinding {
  kind: A11yKind;
  severity: "warn" | "info";
  /** Which canvas: `canvas#id`, `canvas.class` or `canvas[n]`. */
  canvas: string;
  message: string;
  fix: string;
}

export interface A11yCanvas {
  name: string;
  width: number;
  height: number;
  /** The text alternative found: aria-label, aria-labelledby, title, fallback content or a labelled ancestor. */
  label: string | null;
  /** Hidden from assistive technology on purpose (aria-hidden, role=presentation/none). */
  decorative: boolean;
  /** In the tab order (tabindex >= 0 on the canvas or it sits inside a focusable element). */
  focusable: boolean;
  /** Press events (click, pointerdown, ...) the canvas or an element around it listens to. */
  press: string[];
}

export interface A11yReport {
  canvases: A11yCanvas[];
  /** A key listener exists anywhere on the page. */
  keyListeners: boolean;
  /** The page read `prefers-reduced-motion` (matchMedia, or a CSS media rule). */
  readsReducedMotion: boolean;
  /** Share of canvas pixels that changed between two frames, normally and with reduced motion emulated; null when not measured. `canvas` names the canvas that was measured (the biggest). */
  motion: { normal: number | null; reduced: number | null; canvas?: string | null };
  findings: A11yFinding[];
}

/** Init script: records listeners per target and every matchMedia query, before the page's own code runs. */
export const A11Y_INIT = `(() => {
  const w = window;
  if (w.__tsA11y) return;
  const rec = (w.__tsA11y = { listeners: [], keys: false, media: [] });
  const add = EventTarget.prototype.addEventListener;
  EventTarget.prototype.addEventListener = function (type, ...rest) {
    try {
      const t = String(type);
      if (/^key(down|up|press)$/.test(t)) rec.keys = true;
      else if (/^(click|dblclick|pointerdown|pointerup|mousedown|mouseup|touchstart|touchend)$/.test(t) && this instanceof Element && rec.listeners.length < 2000) rec.listeners.push({ target: new WeakRef(this), type: t });
    } catch {}
    return add.call(this, type, ...rest);
  };
  const mm = w.matchMedia && w.matchMedia.bind(w);
  if (mm) w.matchMedia = (q) => { try { if (rec.media.length < 200) rec.media.push(String(q)); } catch {} return mm(q); };
})();`;

interface Raw {
  canvases: (A11yCanvas & { index: number })[];
  keys: boolean;
  media: boolean;
}

const READ = `(() => {
  const rec = window.__tsA11y || { listeners: [], keys: false, media: [] };
  const text = (s) => (s || "").replace(/\\s+/g, " ").trim().slice(0, 120);
  const all = Array.from(document.querySelectorAll("canvas"));
  const canvases = [];
  all.forEach((c, index) => {
    const r = c.getBoundingClientRect();
    if (r.width < 32 || r.height < 32) return;
    const style = getComputedStyle(c);
    if (style.display === "none" || style.visibility === "hidden") return;
    let label = text(c.getAttribute("aria-label")) || text(c.getAttribute("title"));
    const by = c.getAttribute("aria-labelledby");
    if (!label && by) label = text(by.split(/\\s+/).map((id) => (document.getElementById(id) || {}).textContent || "").join(" "));
    if (!label) label = text(c.textContent);
    let decorative = false;
    for (let el = c; el && el !== document.documentElement; el = el.parentElement) {
      const role = el.getAttribute("role");
      if (el.getAttribute("aria-hidden") === "true" || role === "presentation" || role === "none") decorative = true;
      if (!label && el !== c && (role === "img" || role === "application" || role === "figure" || el.tagName === "FIGURE")) {
        const lb = el.getAttribute("aria-labelledby");
        label = text(el.getAttribute("aria-label")) || (lb ? text(lb.split(/\\s+/).map((id) => (document.getElementById(id) || {}).textContent || "").join(" ")) : "") || text((el.querySelector("figcaption") || {}).textContent);
      }
    }
    let focusable = false;
    for (let el = c; el && el !== document.body && el !== document.documentElement; el = el.parentElement) if (el.tabIndex >= 0) focusable = true;
    const press = new Set();
    for (const l of rec.listeners) {
      const t = l.target.deref();
      if (t && t !== document.body && t !== document.documentElement && (t === c || t.contains(c))) press.add(l.type);
    }
    const name = "canvas" + (c.id ? "#" + c.id : typeof c.className === "string" && c.className.trim() ? "." + c.className.trim().split(/\\s+/)[0] : "[" + index + "]");
    canvases.push({ index, name: name.slice(0, 60), width: Math.round(r.width), height: Math.round(r.height), label: label || null, decorative, focusable, press: Array.from(press).sort() });
  });
  let media = rec.media.some((q) => /prefers-reduced-motion/.test(q));
  if (!media) {
    try {
      for (const sheet of Array.from(document.styleSheets)) {
        let rules;
        try { rules = sheet.cssRules; } catch { continue; }
        for (const rule of Array.from(rules || [])) if (rule.media && /prefers-reduced-motion/.test(rule.media.mediaText)) media = true;
      }
    } catch {}
  }
  return { canvases: canvases.slice(0, 20), keys: !!rec.keys, media };
})()`;

/** Share of pixels of the canvas that change between two frames `gap` ms apart; null when it cannot be pictured. */
async function motionOf(page: Page, index: number, gap: number): Promise<number | null> {
  try {
    const loc = page.locator("canvas").nth(index);
    const a = decodePng(await loc.screenshot({ type: "png", timeout: 5000 }));
    await settle(page, gap);
    const b = decodePng(await loc.screenshot({ type: "png", timeout: 5000 }));
    const d = diff(a, b, { threshold: 16 });
    return d.sizeMismatch ? null : round(d.ratio, 4);
  } catch {
    return null;
  }
}

/** A canvas counts as moving when more than this share of its pixels changes between two frames. */
export const MOVING = 0.002;

/** The findings for what was read and measured. Pure, so it is tested without a browser. */
export function a11yFindings(r: Omit<A11yReport, "findings">): A11yFinding[] {
  const out: A11yFinding[] = [];
  for (const c of r.canvases) {
    if (!c.label && !c.decorative) {
      out.push({
        kind: "canvas-no-fallback",
        severity: "warn",
        canvas: c.name,
        message: `${c.name} (${c.width}x${c.height}) has no text alternative: no aria-label, aria-labelledby, title or fallback content, so a screen reader announces nothing for it.`,
        fix: 'renderer.domElement.setAttribute("role", "img"); renderer.domElement.setAttribute("aria-label", "<what the scene shows>"); (aria-hidden="true" when it is decoration).',
      });
    }
    if (c.press.length && !c.focusable && !r.keyListeners && !c.decorative) {
      out.push({
        kind: "canvas-pointer-no-keyboard",
        severity: "info",
        canvas: c.name,
        message: `${c.name} listens for ${c.press.join(", ")} but is not in the tab order (no tabindex) and the page has no key listener, so it cannot be reached or used with the keyboard.`,
        fix: "renderer.domElement.tabIndex = 0; and handle 'keydown' for the same actions (OrbitControls: controls.listenToKeyEvents(window)), or offer them as buttons next to the canvas.",
      });
    }
  }
  const { normal, reduced } = r.motion;
  if (normal !== null && reduced !== null && normal > MOVING && reduced > MOVING) {
    // the canvas that was measured: the biggest one, as a11yProbe picks it
    const first = r.motion.canvas ?? [...r.canvases].sort((a, b) => b.width * b.height - a.width * a.height)[0]?.name ?? "canvas";
    out.push({
      kind: "motion-no-reduced-motion",
      severity: "info",
      canvas: first,
      message: `${first} keeps moving by itself with prefers-reduced-motion: reduce (${round(reduced * 100, 1)}% of its pixels change between two frames, ${round(normal * 100, 1)}% without it)${r.readsReducedMotion ? "" : "; the page never reads that setting"}.`,
      fix: "const still = matchMedia('(prefers-reduced-motion: reduce)').matches; then stop auto-rotation and idle animation (or render one frame on demand) when it is true.",
    });
  }
  return out;
}

/**
 * Reads the canvases and measures motion. Loads the page a second time with reduced motion emulated when the scene
 * moves by itself, so call it last: the page is left in that state.
 */
export async function a11yProbe(page: Page, wait: number): Promise<A11yReport> {
  const raw = (await page.evaluate(READ)) as Raw;
  const biggest = [...raw.canvases].sort((a, b) => b.width * b.height - a.width * a.height)[0];
  const motion: A11yReport["motion"] = { normal: null, reduced: null, canvas: biggest?.name ?? null };
  let media = raw.media;
  if (biggest) {
    motion.normal = await motionOf(page, biggest.index, 400);
    if (motion.normal !== null && motion.normal > MOVING) {
      try {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await page.reload({ waitUntil: "load", timeout: 30_000 });
        await settle(page, wait);
        motion.reduced = await motionOf(page, biggest.index, 400);
        media = media || ((await page.evaluate(READ)) as Raw).media;
      } catch {
        motion.reduced = null;
      }
    }
  }
  const report = { canvases: raw.canvases.map(({ index: _i, ...c }) => c), keyListeners: raw.keys, readsReducedMotion: media, motion };
  return { ...report, findings: a11yFindings(report) };
}

export function formatA11y(r: A11yReport): string[] {
  const out = [`accessibility: ${r.canvases.length} canvas(es), ${r.findings.length} finding(s)${r.motion.normal !== null ? ` · motion ${round(r.motion.normal * 100, 1)}%${r.motion.reduced !== null ? `, with reduced motion ${round(r.motion.reduced * 100, 1)}%` : ""}` : ""}`];
  for (const f of r.findings) out.push(`${f.severity === "warn" ? "▲" : "·"} [a11y/${f.kind}] ${f.message}\n    fix: ${f.fix}`);
  return out;
}
