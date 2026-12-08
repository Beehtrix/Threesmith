import * as THREE from 'three';

// The street corner of examples/layout-mistakes with every layout mistake fixed: the car rests on the road,
// the crate on the table, the lamp post stands next to the bench, the road is lifted off the grass, the tree
// has a tree's size and the robot is lit and faces the camera. `threesmith layout` finds nothing here.

const renderer = new THREE.WebGLRenderer( { antialias: false } );
renderer.setPixelRatio( 1 );
renderer.setSize( window.innerWidth, window.innerHeight );
document.body.appendChild( renderer.domElement );

const scene = new THREE.Scene();
scene.background = new THREE.Color( 0x9ec4e8 );

const camera = new THREE.PerspectiveCamera( 50, window.innerWidth / window.innerHeight, 0.1, 200 );
camera.position.set( 0, 7, 16 );
camera.lookAt( 0, 0.5, 0 );

const sun = new THREE.DirectionalLight( 0xffffff, 2.5 );
sun.position.set( 5, 10, 7 );
scene.add( sun, new THREE.HemisphereLight( 0xddeeff, 0x445533, 1.2 ) );

const mat = ( color, extra = {} ) => new THREE.MeshStandardMaterial( { color, roughness: 0.8, ...extra } );
const box = ( name, w, h, d, material, x, y, z ) => {
	const m = new THREE.Mesh( new THREE.BoxGeometry( w, h, d ), material );
	m.name = name;
	m.position.set( x, y, z );
	return m;
};

// ground and road
const ground = new THREE.Mesh( new THREE.PlaneGeometry( 40, 40 ), mat( 0x6a8f4e ) );
ground.name = 'Ground';
ground.rotation.x = - Math.PI / 2;
scene.add( ground );

const road = new THREE.Mesh( new THREE.PlaneGeometry( 6, 40 ), mat( 0x3a3a40 ) );
road.name = 'Road';
road.rotation.x = - Math.PI / 2;
road.position.y = 0.01; // lifted off the ground plane
scene.add( road );

// a car built around its centre, then placed at y = 0
const car = new THREE.Group();
car.name = 'Car';
car.add( box( 'Body', 4.2, 0.7, 1.8, mat( 0xc0392b, { roughness: 0.4 } ), 0, - 0.05, 0 ) );
car.add( box( 'Cabin', 2.2, 0.45, 1.6, mat( 0x2c3e50, { roughness: 0.2 } ), - 0.2, 0.525, 0 ) );
for ( const [ x, z ] of [ [ 1.35, 0.8 ], [ 1.35, - 0.8 ], [ - 1.35, 0.8 ], [ - 1.35, - 0.8 ] ] ) {
	const wheel = new THREE.Mesh( new THREE.CylinderGeometry( 0.35, 0.35, 0.3, 20 ), mat( 0x111111 ) );
	wheel.name = 'Wheel';
	wheel.rotation.x = Math.PI / 2;
	wheel.position.set( x, - 0.4, z );
	car.add( wheel );
}
car.position.set( 0, 0.76, 1 ); // its origin is its centre: half its height up, onto the road
scene.add( car );

// a table with a crate on it
const table = new THREE.Group();
table.name = 'Table';
table.add( box( 'Top', 1.6, 0.06, 0.9, mat( 0x8b5a2b ), 0, 0.75, 0 ) );
for ( const [ x, z ] of [ [ 0.7, 0.35 ], [ 0.7, - 0.35 ], [ - 0.7, 0.35 ], [ - 0.7, - 0.35 ] ] ) table.add( box( 'Leg', 0.08, 0.72, 0.08, mat( 0x5b3a1b ), x, 0.36, z ) );
table.position.set( 6, 0, 2 );
scene.add( table );

const crate = box( 'Crate', 0.5, 0.5, 0.5, mat( 0xb08850 ), 6, 1.03, 2 ); // the table top is at 0.78
scene.add( crate );

// a bench and a lamp post placed at the same spot
const bench = new THREE.Group();
bench.name = 'Bench';
bench.add( box( 'Seat', 1.8, 0.08, 0.5, mat( 0x7a5230 ), 0, 0.45, 0 ) );
bench.add( box( 'Back', 1.8, 0.4, 0.06, mat( 0x7a5230 ), 0, 0.75, - 0.22 ) );
for ( const x of [ - 0.8, 0.8 ] ) bench.add( box( 'Leg', 0.08, 0.41, 0.45, mat( 0x333333 ), x, 0.205, 0 ) );
bench.position.set( - 6, 0, 2 );
scene.add( bench );

const lamp = new THREE.Group();
lamp.name = 'Lamp post';
const pole = new THREE.Mesh( new THREE.CylinderGeometry( 0.08, 0.1, 4.5, 12 ), mat( 0x2b2b2b ) );
pole.position.y = 2.25;
lamp.add( pole, box( 'Head', 0.5, 0.2, 0.3, mat( 0xffeeaa, { emissive: 0xffeeaa, emissiveIntensity: 0.6 } ), 0, 4.55, 0 ) );
lamp.position.set( - 7.6, 0, 2.1 ); // next to the bench
scene.add( lamp );

// a tree of a real tree's size
const tree = new THREE.Group();
tree.name = 'Tree';
const trunk = new THREE.Mesh( new THREE.CylinderGeometry( 0.15, 0.2, 1.5, 8 ), mat( 0x6b4423 ) );
trunk.position.y = 0.75;
const crown = new THREE.Mesh( new THREE.ConeGeometry( 1.25, 3, 10 ), mat( 0x2f6b2f ) );
crown.position.y = 3;
tree.add( trunk, crown );
tree.position.set( 9, 0, - 4 );
scene.add( tree );

// a robot of painted metal, facing the camera
const metal = mat( 0xdddddd, { metalness: 0.2, roughness: 0.5 } );
const robot = new THREE.Group();
robot.name = 'Robot';
robot.add( box( 'Torso', 0.7, 0.9, 0.45, metal, 0, 1.05, 0 ) );
robot.add( box( 'Head', 0.4, 0.4, 0.4, metal, 0, 1.75, 0 ) );
for ( const x of [ - 0.2, 0.2 ] ) robot.add( box( 'Leg', 0.2, 0.6, 0.2, metal, x, 0.3, 0 ) );
robot.position.set( 3, 0, 5 );
scene.add( robot );

// a drone that hovers on purpose (the spec allows it)
const drone = box( 'Drone', 0.6, 0.3, 0.6, mat( 0x444444 ), - 3, 0.65, 5 );
scene.add( drone );

window.addEventListener( 'resize', () => {
	camera.aspect = window.innerWidth / window.innerHeight;
	camera.updateProjectionMatrix();
	renderer.setSize( window.innerWidth, window.innerHeight );
} );

renderer.setAnimationLoop( () => renderer.render( scene, camera ) );
