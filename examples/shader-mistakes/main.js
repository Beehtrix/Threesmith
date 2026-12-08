// A gradient sphere with the shader mistakes coding agents make most in three.js. Threesmith's site shows what it says about it.
import * as THREE from 'three';

const renderer = new THREE.WebGLRenderer( { antialias: true } );
renderer.setPixelRatio( Math.min( window.devicePixelRatio, 2 ) );
renderer.setSize( window.innerWidth, window.innerHeight );
document.body.appendChild( renderer.domElement );

const scene = new THREE.Scene();
scene.background = new THREE.Color( 0x101820 );

const camera = new THREE.PerspectiveCamera( 50, window.innerWidth / window.innerHeight, 0.1, 100 );
camera.position.set( 0, 0.6, 3.2 );

const material = new THREE.ShaderMaterial( {
	glslVersion: THREE.GLSL3,
	// The time uniform is a bare number, not an object with a value.
	uniforms: { uTime: 0 },
	// Three already declares projectionMatrix for a ShaderMaterial.
	vertexShader: `
		uniform mat4 projectionMatrix;
		varying vec2 vUv;
		void main() {
			vUv = uv;
			gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );
		}`,
	// Three already puts a #version line in front of the shader, and GLSL 3 has no gl_FragColor.
	fragmentShader: `
		#version 300 es
		varying vec2 vUv;
		uniform float uTime;
		void main() {
			float band = sin( vUv.y * 18.0 + uTime * 2.0 );
			vec3 colour = mix( vec3( 0.1, 0.2, 0.5 ), vec3( 0.95, 0.6, 0.25 ), band * 0.5 + 0.5 );
			gl_FragColor = vec4( colour, 1.0 );
		}`,
} );

const sphere = new THREE.Mesh( new THREE.SphereGeometry( 1, 64, 32 ), material );
scene.add( sphere );

window.addEventListener( 'resize', () => {
	camera.aspect = window.innerWidth / window.innerHeight;
	camera.updateProjectionMatrix();
	renderer.setSize( window.innerWidth, window.innerHeight );
} );

renderer.setAnimationLoop( ( time ) => {
	sphere.rotation.y = time * 0.0004;
	material.uniforms.uTime = time / 1000;
	renderer.render( scene, camera );
} );
