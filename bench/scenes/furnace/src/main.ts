// White furnace test (P10-3): a uniform sky of radiance 1 (ambient illuminance pi, background white) around white spheres that lose no energy. A sphere that conserves energy is as bright
// as the sky it sits in, so it vanishes. Rendered by the reference path tracer and by the real-time path tracer (mode=pt, accumulated): both run
// lib/shaders/nova/ptcore.slang, and the check compares the spheres with the background and the two modes with each other.
import { AmbientLight, Color, Mesh, MeshStandardMaterial, PerspectiveCamera, Renderer, Scene, SphereGeometry, onFrame } from "nova";

const renderer = new Renderer();
renderer.autoExposure = false;
renderer.surfaceDetail = false;   // uniform reflectance is the controlled input of this energy test
const scene = new Scene();
scene.background = new Color(0xffffff);
scene.add(new AmbientLight(0xffffff, Math.PI));
const camera = new PerspectiveCamera(30, renderer.width / renderer.height, 0.1, 100);
camera.position.set(0, 0, 9);
camera.lookAt(0, 0, 0);

// Left to right: rough dielectric with white diffuse, white diffuse only, rough metal with F0 = 1 (multiple scattering energy compensation), smooth metal.
const spheres: [number, MeshStandardMaterial][] = [
    [-3.3, new MeshStandardMaterial({ color: 0xffffff, roughness: 0.5, metalness: 0 })],
    [-1.1, new MeshStandardMaterial({ color: 0xffffff, roughness: 1, metalness: 0 })],
    [1.1, new MeshStandardMaterial({ color: 0xffffff, roughness: 0.4, metalness: 1 })],
    [3.3, new MeshStandardMaterial({ color: 0xffffff, roughness: 0.05, metalness: 1 })],
];
for (const [x, material] of spheres) {
    const sphere = new Mesh(new SphereGeometry(0.9, 64, 32), material);
    sphere.position.set(x, 0, 0);
    scene.add(sphere);
}
onFrame(() => renderer.render(scene, camera));
