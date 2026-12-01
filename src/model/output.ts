import { basename } from "node:path";

/**
 * `model build` always writes binary glTF, so its output name must say so: a base name and a lowercase `.glb`.
 * Case-sensitive on purpose, like the MCP check it came from: `Car.GLB` is refused, although the asset scanner
 * (`gltfExtensionInfo` in src/scan/assets.ts) lowercases the path and would read it as binary.
 */
export function isGlbName(file: string): boolean {
  const name = basename(file);
  return name.length > ".glb".length && name.endsWith(".glb");
}
