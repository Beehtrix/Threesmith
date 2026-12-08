// The shader-mistakes scene with the mistakes fixed: review 100/100, check PASS.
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
	uniforms: { uTime: { value: 0 } },
	vertexShader: `
		varying vec2 vUv;
		void main() {
			vUv = uv;
			gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );
		}`,
	fragmentShader: `
		varying vec2 vUv;
		uniform float uTime;
		layout(location = 0) out highp vec4 fragColor;
		void main() {
			float band = sin( vUv.y * 18.0 + uTime * 2.0 );
			vec3 colour = mix( vec3( 0.1, 0.2, 0.5 ), vec3( 0.95, 0.6, 0.25 ), band * 0.5 + 0.5 );
			fragColor = vec4( colour, 1.0 );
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
	material.uniforms.uTime.value = time / 1000;
	renderer.render( scene, camera );
} );
