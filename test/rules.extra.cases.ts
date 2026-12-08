/**
 * Cases for the framework rules: React Three Fiber, physics (Rapier, cannon-es), pmndrs postprocessing, server
 * rendering (Next, Nuxt, SvelteKit), canvas accessibility, pointer-move raycasts and onBeforeCompile literals.
 * Each rule has files where it must fire and close variants where it must stay quiet.
 */
import type { RuleCase } from "./rules.cases.js";

const T = "import * as THREE from 'three';\n";
const R3F = "import { Canvas, useFrame, useThree, useLoader } from '@react-three/fiber';\nimport * as THREE from 'three';\nimport { useState, useMemo, useRef } from 'react';\n";
const RAPIER = "import RAPIER from '@dimforge/rapier3d-compat';\n";
const CANNON = "import * as CANNON from 'cannon-es';\n";
const PP = "import { EffectComposer, EffectPass, RenderPass, BloomEffect, VignetteEffect, ToneMappingEffect, FXAAEffect } from 'postprocessing';\n";
const pkg = (deps: Record<string, string>): string => JSON.stringify({ dependencies: { three: "^0.187.0", ...deps } });
const SCENE = `${T}export function start(el) {\n  const renderer = new THREE.WebGLRenderer();\n  el.appendChild(renderer.domElement);\n}\n`;
const MAT = `${T}const m = new THREE.MeshStandardMaterial();\n`;

export const EXTRA_CASES: RuleCase[] = [
  // ---- React Three Fiber ----
  {
    id: "r3f-clone-in-frame",
    fire: { "a.jsx": `${R3F}function Box({ target }) {\n  const ref = useRef();\n  useFrame(() => {\n    ref.current.position.lerp(target.clone().multiplyScalar(2), 0.1);\n  });\n  return <mesh ref={ref} />;\n}\n` },
    quiet: { "a.jsx": `${R3F}const tmp = new THREE.Vector3();\nfunction Box({ target, model }) {\n  const ref = useRef();\n  const copy = useMemo(() => model.clone(), [model]);\n  useFrame(() => {\n    ref.current.position.lerp(tmp.copy(target).multiplyScalar(2), 0.1);\n  });\n  return <primitive ref={ref} object={copy} />;\n}\n` },
  },
  {
    id: "r3f-demand-no-invalidate",
    fire: { "a.jsx": `${R3F}function Spin() {\n  const ref = useRef();\n  useFrame((s, delta) => { ref.current.rotation.y += delta; });\n  return <mesh ref={ref} />;\n}\nexport default function App() {\n  return <Canvas frameloop="demand"><Spin /></Canvas>;\n}\n` },
    quiet: {
      "a.jsx": `${R3F}function Spin() {\n  const ref = useRef();\n  useFrame((state, delta) => { ref.current.rotation.y += delta; state.invalidate(); });\n  return <mesh ref={ref} />;\n}\nexport default function App() {\n  return <Canvas frameloop="demand"><Spin /></Canvas>;\n}\n`,
      "b.jsx": `${R3F}export function Still() {\n  return <Canvas frameloop="demand"><mesh /></Canvas>;\n}\n`,
    },
  },
  {
    id: "r3f-conditional-hook",
    fire: {
      "a.jsx": `${R3F}function Model({ url }) {\n  if (!url) return null;\n  const tex = useLoader(THREE.TextureLoader, url);\n  return <mesh><meshBasicMaterial map={tex} /></mesh>;\n}\n`,
      "b.jsx": `${R3F}function Spin({ on }) {\n  const ref = useRef();\n  if (on) {\n    useFrame((s, d) => { ref.current.rotation.y += d; });\n  }\n  return <mesh ref={ref} />;\n}\n`,
      "c.jsx": `${R3F}function Tex({ url }) {\n  const tex = url ? useLoader(THREE.TextureLoader, url) : null;\n  return <mesh><meshBasicMaterial map={tex} /></mesh>;\n}\n`,
    },
    quiet: {
      "a.jsx": `${R3F}function Model({ url, on }) {\n  const ref = useRef();\n  const tex = useLoader(THREE.TextureLoader, url);\n  const { size } = useThree();\n  useFrame((s, d) => { if (on) ref.current.rotation.y += d; });\n  const label = on ? 'spinning' : 'still';\n  if (!tex) return null;\n  const items = [1, 2].map((i) => { if (i > size.width) return null; return i; });\n  return <mesh ref={ref} name={label}><meshBasicMaterial map={tex} /></mesh>;\n}\nfunction helper(flag) {\n  if (flag) return 1;\n  return 2;\n}\n`,
    },
  },
  // ---- physics ----
  {
    id: "physics-variable-timestep",
    fire: {
      "a.js": `${T}${CANNON}const world = new CANNON.World();\nconst clock = new THREE.Clock();\nfunction animate() {\n  const delta = clock.getDelta();\n  world.step(delta);\n}\n`,
      "b.js": `${T}${RAPIER}let world;\nfunction animate(dt) {\n  world.timestep = dt;\n  world.step();\n}\n`,
    },
    quiet: {
      "a.js": `${T}${CANNON}const world = new CANNON.World();\nconst clock = new THREE.Clock();\nfunction animate() {\n  const delta = clock.getDelta();\n  world.step(1 / 60, delta, 3);\n  world.fixedStep();\n}\n`,
      "b.js": `${T}${RAPIER}let world;\nfunction setup() { world.timestep = 1 / 60; }\nfunction animate(dt) {\n  world.step();\n}\n`,
      "c.js": `${T}const sim = { step(dt) {} };\nfunction animate(delta) { sim.step(delta); }\n`,
    },
  },
  {
    id: "rapier-init-not-awaited",
    fire: { "a.js": `${T}${RAPIER}function start() {\n  RAPIER.init();\n  const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });\n}\n` },
    quiet: {
      "a.js": `${T}${RAPIER}async function start() {\n  await RAPIER.init();\n  const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });\n}\n`,
      "b.js": `${T}${RAPIER}RAPIER.init().then(() => {\n  const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });\n});\nconst ready = RAPIER.init();\n`,
      "c.js": `${T}import RAPIER from '@dimforge/rapier3d';\nconst app = { init() {} };\napp.init();\n`,
    },
  },
  {
    id: "physics-body-in-loop",
    fire: { "a.js": `${T}${RAPIER}let world;\nfunction animate() {\n  const body = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic());\n  world.step();\n}\n` },
    quiet: { "a.js": `${T}${RAPIER}let world, body;\nfunction setup() { body = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic()); }\nfunction animate() {\n  if (input.fire) {\n    world.createRigidBody(RAPIER.RigidBodyDesc.dynamic());\n  }\n  world.step();\n}\n` },
  },
  {
    id: "physics-sync-before-step",
    fire: {
      "a.js": `${T}${CANNON}const world = new CANNON.World();\nconst body = new CANNON.Body({ mass: 1 });\nconst mesh = new THREE.Mesh();\nfunction animate() {\n  mesh.position.copy(body.position);\n  mesh.quaternion.copy(body.quaternion);\n  world.fixedStep();\n}\n`,
      "b.js": `${T}${RAPIER}let world, rigid;\nconst mesh = new THREE.Mesh();\nfunction animate() {\n  mesh.position.copy(rigid.translation());\n  world.step();\n}\n`,
    },
    quiet: {
      "a.js": `${T}${CANNON}const world = new CANNON.World();\nconst body = new CANNON.Body({ mass: 1 });\nconst mesh = new THREE.Mesh();\nconst camera = new THREE.PerspectiveCamera();\nconst target = new THREE.Object3D();\nfunction animate() {\n  camera.position.copy(target.position);\n  world.fixedStep();\n  mesh.position.copy(body.position);\n  mesh.quaternion.copy(body.quaternion);\n}\n`,
    },
  },
  {
    id: "rapier-world-not-freed",
    fire: { "a.js": `${T}${RAPIER}const renderer = new THREE.WebGLRenderer();\nconst world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });\nexport function destroy() {\n  renderer.setAnimationLoop(null);\n  renderer.dispose();\n}\n` },
    quiet: {
      "a.js": `${T}${RAPIER}const renderer = new THREE.WebGLRenderer();\nconst world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });\nexport function destroy() {\n  renderer.setAnimationLoop(null);\n  renderer.dispose();\n  world.free();\n}\n`,
    },
  },
  // ---- pmndrs postprocessing ----
  {
    id: "postprocessing-mixed-composers",
    fire: { "a.js": `${T}${PP}import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';\nconst composer = new EffectComposer(renderer);\ncomposer.addPass(new UnrealBloomPass());\n` },
    quiet: {
      "a.js": `${T}${PP}const composer = new EffectComposer(renderer);\ncomposer.addPass(new RenderPass(scene, camera));\ncomposer.addPass(new EffectPass(camera, new BloomEffect()));\n`,
      "b.js": `${T}import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';\nimport { OutputPass } from 'three/addons/postprocessing/OutputPass.js';\nconst c = new EffectComposer(renderer);\nc.addPass(new OutputPass());\n`,
    },
  },
  {
    id: "postprocessing-effect-per-pass",
    fire: { "a.js": `${T}${PP}const composer = new EffectComposer(renderer);\nconst bloom = new BloomEffect();\ncomposer.addPass(new RenderPass(scene, camera));\ncomposer.addPass(new EffectPass(camera, bloom));\ncomposer.addPass(new EffectPass(camera, new VignetteEffect()));\n` },
    quiet: {
      "a.js": `${T}${PP}const composer = new EffectComposer(renderer);\ncomposer.addPass(new RenderPass(scene, camera));\ncomposer.addPass(new EffectPass(camera, new BloomEffect(), new VignetteEffect()));\n`,
      "b.js": `${T}${PP}const composer = new EffectComposer(renderer);\ncomposer.addPass(new EffectPass(camera, new BloomEffect()));\ncomposer.addPass(new EffectPass(camera, new FXAAEffect()));\n`,
    },
  },
  {
    id: "postprocessing-tone-mapping",
    fire: { "a.js": `${T}${PP}const renderer = new THREE.WebGLRenderer();\nrenderer.toneMapping = THREE.ACESFilmicToneMapping;\nconst composer = new EffectComposer(renderer);\ncomposer.addPass(new RenderPass(scene, camera));\ncomposer.addPass(new EffectPass(camera, new BloomEffect()));\n` },
    quiet: {
      "a.js": `${T}${PP}const renderer = new THREE.WebGLRenderer();\nrenderer.toneMapping = THREE.NoToneMapping;\nconst composer = new EffectComposer(renderer);\ncomposer.addPass(new RenderPass(scene, camera));\ncomposer.addPass(new EffectPass(camera, new BloomEffect(), new ToneMappingEffect()));\n`,
      "b.js": `${T}const r2 = new THREE.WebGLRenderer();\nif (r2.toneMapping === THREE.ACESFilmicToneMapping) console.log('aces');\n`,
    },
  },
  {
    id: "postprocessing-msaa-webgl1",
    fire: { "a.js": `${T}${PP}const canvas = document.createElement('canvas');\nconst context = canvas.getContext('webgl');\nconst renderer = new THREE.WebGLRenderer({ canvas, context });\nconst composer = new EffectComposer(renderer, { multisampling: 4 });\n` },
    quiet: { "a.js": `${T}${PP}const canvas = document.createElement('canvas');\nconst context = canvas.getContext('webgl2');\nconst renderer = new THREE.WebGLRenderer({ canvas, context });\nconst composer = new EffectComposer(renderer, { multisampling: 4 });\n` },
  },
  {
    id: "postprocessing-pass-in-loop",
    fire: { "a.js": `${T}${PP}const composer = new EffectComposer(renderer);\nfunction animate() {\n  composer.addPass(new EffectPass(camera, new BloomEffect()));\n  composer.render();\n}\n` },
    quiet: { "a.js": `${T}${PP}const composer = new EffectComposer(renderer);\ncomposer.addPass(new EffectPass(camera, new BloomEffect()));\nlet added = false;\nfunction animate() {\n  if (!added) {\n    composer.addPass(new EffectPass(camera, new VignetteEffect()));\n    added = true;\n  }\n  composer.render();\n}\n` },
  },
  // ---- server rendering ----
  {
    id: "ssr-missing-use-client",
    fire: {
      "package.json": pkg({ next: "^15.0.0", "@react-three/fiber": "^9.0.0" }),
      "app/page.tsx": `import Scene from './Scene';\nexport default function Page() {\n  return <Scene />;\n}\n`,
      "app/Scene.tsx": `import { Canvas } from '@react-three/fiber';\nexport default function Scene() {\n  return <Canvas role="img" aria-label="Scene"><mesh /></Canvas>;\n}\n`,
    },
    quiet: {
      "package.json": pkg({ next: "^15.0.0", "@react-three/fiber": "^9.0.0" }),
      "app/page.tsx": `import Scene from './Scene';\nimport type { Props } from './Other';\nexport default function Page() {\n  return <Scene />;\n}\n`,
      "app/Scene.tsx": `// the scene\n'use client';\nimport { Canvas } from '@react-three/fiber';\nexport default function Scene() {\n  return <Canvas role="img" aria-label="Scene"><mesh /></Canvas>;\n}\n`,
      "app/Other.tsx": `import { Canvas } from '@react-three/fiber';\nexport type Props = {};\nexport function Unused() {\n  return <Canvas role="img" aria-label="Scene" />;\n}\n`,
    },
  },
  {
    id: "ssr-browser-global",
    fire: {
      "package.json": pkg({ "@sveltejs/kit": "^2.0.0", svelte: "^5.0.0" }),
      "src/routes/+page.svelte": `<script>\n  import { start } from '$lib/scene.js';\n  import { onMount } from 'svelte';\n  let el;\n  onMount(() => start(el));\n</script>\n<div bind:this={el}></div>\n`,
      "src/lib/scene.js": `${T}const renderer = new THREE.WebGLRenderer();\nconst width = window.innerWidth;\nexport function start(el) {\n  el.appendChild(renderer.domElement);\n}\n`,
    },
    quiet: {
      "package.json": pkg({ "@sveltejs/kit": "^2.0.0", svelte: "^5.0.0" }),
      "src/routes/+page.svelte": `<script>\n  import { start } from '$lib/scene.js';\n  import { onMount } from 'svelte';\n  let el;\n  onMount(async () => {\n    const heavy = await import('$lib/heavy.js');\n    start(el, window.innerWidth);\n  });\n</script>\n<div bind:this={el}>{typeof window}</div>\n`,
      "src/lib/scene.js": `${T}const isBrowser = typeof window !== 'undefined';\nconst dpr = typeof window !== 'undefined' ? window.devicePixelRatio : 1;\nconst getWidth = () => window.innerWidth;\nconst config = { label: 'window.innerWidth' };\nexport function start(el) {\n  const renderer = new THREE.WebGLRenderer();\n  el.appendChild(renderer.domElement);\n  window.addEventListener('resize', () => renderer.setSize(getWidth(), 1));\n}\nif (typeof document !== 'undefined') {\n  document.title = 'scene';\n}\n`,
      "src/lib/heavy.js": `${T}export const renderer = new THREE.WebGLRenderer();\ndocument.body.appendChild(renderer.domElement);\n`,
    },
  },
  {
    id: "ssr-canvas-not-client-only",
    fire: {
      "package.json": pkg({ nuxt: "^3.13.0", "@tresjs/core": "^4.0.0" }),
      "pages/index.vue": `<script setup>\nimport { TresCanvas } from '@tresjs/core';\nimport * as THREE from 'three';\nconst color = new THREE.Color('teal');\n</script>\n<template>\n  <TresCanvas><TresMesh /></TresCanvas>\n</template>\n`,
    },
    quiet: {
      "package.json": pkg({ nuxt: "^3.13.0", "@tresjs/core": "^4.0.0" }),
      "pages/index.vue": `<script setup>\nimport { TresCanvas } from '@tresjs/core';\nimport * as THREE from 'three';\nconst color = new THREE.Color('teal');\n</script>\n<template>\n  <ClientOnly><TresCanvas><TresMesh /></TresCanvas></ClientOnly>\n</template>\n`,
      "components/Scene.vue": `<script setup>\nimport { TresCanvas } from '@tresjs/core';\n</script>\n<template>\n  <TresCanvas />\n</template>\n`,
    },
  },
  // ---- accessibility and picking ----
  {
    id: "canvas-no-fallback",
    fire: {
      "index.html": `<!doctype html>\n<html><body>\n<canvas id="c"></canvas>\n<script type="importmap">{ "imports": { "three": "./three.module.js" } }</script>\n<script type="module" src="./main.js"></script>\n</body></html>\n`,
      "main.js": `${T}const renderer = new THREE.WebGLRenderer({ canvas: document.getElementById('c') });\n`,
      "a.jsx": `${R3F}export default function App() {\n  return <Canvas camera={{ fov: 40 }} onCreated={() => {}}><mesh /></Canvas>;\n}\n`,
    },
    quiet: {
      "index.html": `<!doctype html>\n<html><body>\n<canvas id="c" role="img" aria-label="A rotating cube"></canvas>\n<canvas id="d">Your browser cannot show this 3D view.</canvas>\n<script type="module" src="./main.js"></script>\n</body></html>\n`,
      "main.js": `${T}const renderer = new THREE.WebGLRenderer({ canvas: document.getElementById('c') });\n`,
      "a.jsx": `${R3F}export default function App(props) {\n  return <><Canvas role="img" aria-label="Product"><mesh /></Canvas><Canvas {...props} /><Canvas fallback={<p>No WebGL</p>} /></>;\n}\n`,
    },
  },
  {
    id: "motion-no-reduced-motion",
    fire: { "a.js": `${T}import { OrbitControls } from 'three/addons/controls/OrbitControls.js';\nconst controls = new OrbitControls(camera, renderer.domElement);\ncontrols.autoRotate = true;\n` },
    quiet: {
      "a.js": `${T}import { OrbitControls } from 'three/addons/controls/OrbitControls.js';\nconst controls = new OrbitControls(camera, renderer.domElement);\ncontrols.autoRotate = !matchMedia('(prefers-reduced-motion: reduce)').matches;\n`,
      "b.js": `${T}import { OrbitControls } from 'three/addons/controls/OrbitControls.js';\nconst c2 = new OrbitControls(camera, renderer.domElement);\nc2.autoRotate = false;\nc2.autoRotateSpeed = 2;\n`,
    },
  },
  {
    id: "canvas-pointer-no-keyboard",
    fire: { "a.js": `${T}const renderer = new THREE.WebGLRenderer();\nrenderer.domElement.addEventListener('click', (e) => select(e));\n` },
    quiet: {
      "a.js": `${T}const renderer = new THREE.WebGLRenderer();\nrenderer.domElement.tabIndex = 0;\nrenderer.domElement.addEventListener('click', (e) => select(e));\nrenderer.domElement.addEventListener('keydown', (e) => { if (e.key === 'Enter') select(e); });\n`,
    },
  },
  {
    id: "raycast-pointermove-no-bvh",
    fire: {
      "a.js": `${T}import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';\nconst raycaster = new THREE.Raycaster();\nconst pointer = new THREE.Vector2();\nnew GLTFLoader().load('city.glb', (gltf) => scene.add(gltf.scene));\nwindow.addEventListener('pointermove', (event) => {\n  pointer.set(event.clientX, event.clientY);\n  raycaster.setFromCamera(pointer, camera);\n  const hits = raycaster.intersectObjects(scene.children, true);\n});\n`,
      "b.js": `${T}const rc = new THREE.Raycaster();\nfunction onMove(event) {\n  const hits = rc.intersectObject(model, true);\n}\ncanvas.addEventListener('mousemove', onMove);\n`,
    },
    quiet: {
      "a.js": `${T}import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';\nconst raycaster = new THREE.Raycaster();\nconst pointer = new THREE.Vector2();\nnew GLTFLoader().load('city.glb', (gltf) => scene.add(gltf.scene));\nwindow.addEventListener('pointermove', (event) => {\n  pointer.set(event.clientX, event.clientY);\n});\nwindow.addEventListener('click', () => {\n  raycaster.setFromCamera(pointer, camera);\n  const hits = raycaster.intersectObjects(scene.children, true);\n});\nfunction animate() {\n  raycaster.setFromCamera(pointer, camera);\n  raycaster.intersectObjects(scene.children, true);\n}\n`,
    },
  },
  // ---- onBeforeCompile ----
  {
    id: "shader-patch-literal-missing",
    fire: {
      "a.js": `${MAT}m.onBeforeCompile = (shader) => {\n  shader.fragmentShader = shader.fragmentShader.replace('gl_FragColor = vec4( outgoingLight, diffuseColor.a );', 'gl_FragColor = vec4( 1.0 );');\n};\n`,
      "b.js": `${T}const basic = new THREE.MeshBasicMaterial();\nbasic.onBeforeCompile = (shader) => {\n  shader.fragmentShader = shader.fragmentShader.replace('#include <roughnessmap_fragment>', 'float roughnessFactor = 1.0;');\n};\n`,
    },
    quiet: {
      "a.js": `${MAT}m.onBeforeCompile = (shader) => {\n  shader.uniforms.uTime = { value: 0 };\n  shader.fragmentShader = 'uniform float uTime;\\n' + shader.fragmentShader;\n  shader.fragmentShader = shader.fragmentShader\n    .replace('#include <opaque_fragment>', '#include <opaque_fragment>\\n// marker-line\\n')\n    .replace('// marker-line', 'gl_FragColor.rgb *= uTime;')\n    .replace('vec4 diffuseColor = vec4( diffuse, opacity );', 'vec4 diffuseColor = vec4( diffuse * uTime, opacity );')\n    .replace(/void main\\(\\) \\{/, 'void main() {');\n  shader.vertexShader = shader.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\\ntransformed.y += 1.0;');\n};\n`,
      "b.js": `${T}const own = new THREE.ShaderMaterial({ fragmentShader: 'void main() { gl_FragColor = vec4( outgoingLight, diffuseColor.a ); }' });\nown.onBeforeCompile = (shader) => {\n  shader.fragmentShader = shader.fragmentShader.replace('vec4( outgoingLight', 'vec4( vec3( 1.0 )');\n};\n`,
      "c.js": `${T}const inl = new THREE.MeshStandardMaterial();\ninl.onBeforeCompile = (shader) => {\n  shader.fragmentShader = shader.fragmentShader.replace('#include <tonemapping_fragment>', THREE.ShaderChunk.tonemapping_fragment);\n  shader.fragmentShader = shader.fragmentShader.replace('gl_FragColor.rgb = toneMapping( gl_FragColor.rgb );', '');\n};\n`,
    },
  },
];
