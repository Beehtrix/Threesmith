import { lstatSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * Names a caller gives for a file Threesmith keeps under `.threesmith` (a baseline, a capture, a perf run): the name
 * becomes one path segment, so it may not be `.` or `..`, hold a separator, or otherwise leave its folder.
 */

/** Characters no file name may hold on Windows, plus the separators and control characters. */
const BAD = /[\\/:*?"<>|\u0000-\u001f]/;

/** Throws unless `name` is one plain file name segment. `what` names the option in the message. */
export function assertFileName(name: string, what: string): string {
  const shown = JSON.stringify(name.length > 60 ? `${name.slice(0, 60)}...` : name);
  if (typeof name !== "string" || name.trim() === "") throw new Error(`${what} must not be empty`);
  if (name === "." || name === ".." || /^\.+$/.test(name.trim())) throw new Error(`${what} ${shown} is not a name: "." and ".." are folders. Use letters, digits, "-", "_" or ".".`);
  if (BAD.test(name)) throw new Error(`${what} ${shown} must be a plain name without "/" or "\\" (no path, no ":*?<>|" and no quotes): it becomes a file name under .threesmith.`);
  if (name.length > 120) throw new Error(`${what} is too long (${name.length} characters, at most 120)`);
  if (name !== name.trim() || name.endsWith(".")) throw new Error(`${what} ${shown} must not start or end with a space or end with a dot`);
  return name;
}

/** `resolve(dir, ...parts)`, refused unless the result is strictly inside `dir`. */
export function insideDir(dir: string, what: string, ...parts: string[]): string {
  const base = resolve(dir);
  const full = resolve(base, ...parts);
  const rel = relative(base, full);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || rel.startsWith("../") || resolve(base, rel) !== full) throw new Error(`${what} would leave ${base}; nothing was written.`);
  return full;
}

/**
 * Throws when `base` or anything on the way from it to `full` that exists is a symbolic link (or a junction). The
 * state folder is inside the project, so a cloned repository decides what is there: a linked `.threesmith/capture`
 * would make a recursive delete or a write land outside the project. `full` must lie inside `base`.
 */
export function assertNoLinks(base: string, full: string, what: string): void {
  const root = resolve(base);
  const target = resolve(full);
  const rel = relative(root, target);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error(`${what} would leave ${root}; nothing was written.`);
  let at = root;
  for (const part of ["", ...(rel ? rel.split(sep) : [])]) {
    if (part) at = join(at, part);
    let link: boolean;
    try {
      link = lstatSync(at).isSymbolicLink();
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return; // the rest is created by Threesmith itself
      throw e;
    }
    if (link) throw new Error(`${what}: ${at} is a symbolic link, and Threesmith does not delete or write through links in its state folder. Remove the link; nothing was changed.`);
  }
}
