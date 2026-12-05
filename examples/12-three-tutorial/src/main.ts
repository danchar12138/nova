// Example 12: a typical Three.js tutorial program, written exactly as it would be for the browser (import from "three", browser globals,
// requestAnimationFrame, OrbitControls). nova maps "three" to its own scene API; see docs/api/three-differences.md for what differs.
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x1b2330);
const camera = new THREE.PerspectiveCamera(60, window.innerWidth / window.innerHeight, 0.1, 100);
camera.position.set(3, 2.5, 5);

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.shadowMap.enabled = true;
document.body.appendChild(renderer.domElement);

const controls = new OrbitControls(camera, renderer.domElement);
controls.target.set(0, 0.8, 0);

const floor = new THREE.Mesh(new THREE.PlaneGeometry(20, 20), new THREE.MeshStandardMaterial({ color: 0x666b73, roughness: 0.9 }));
floor.rotation.x = -Math.PI / 2;
floor.receiveShadow = true;
scene.add(floor);

const knot = new THREE.Mesh(new THREE.TorusKnotGeometry(0.7, 0.24, 160, 24), new THREE.MeshStandardMaterial({ color: 0xe8a33d, metalness: 0.5, roughness: 0.3 }));
knot.position.y = 1.2;
knot.castShadow = true;
scene.add(knot);

const cube = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0x44aa88 }));
cube.position.set(-2, 0.5, 0.5);
cube.castShadow = true;
scene.add(cube);

const light = new THREE.DirectionalLight(0xffffff, 3);
light.position.set(4, 6, 3);
light.castShadow = true;
scene.add(light);
scene.add(new THREE.AmbientLight(0x8899bb, 0.4));

const clock = new THREE.Clock();
function animate() {
    requestAnimationFrame(animate);
    const t = clock.getElapsedTime();
    knot.rotation.x = t * 0.4;
    knot.rotation.y = t * 0.6;
    cube.rotation.y = t;
    controls.update();
    renderer.render(scene, camera);
}
animate();
