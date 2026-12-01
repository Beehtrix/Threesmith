/** `model build` always writes binary glTF, so its output name must say so. Case-sensitive, like the `.glb` check in `gltfExtensions`. */
export function isGlbName(file: string): boolean {
  return file.endsWith(".glb");
}
