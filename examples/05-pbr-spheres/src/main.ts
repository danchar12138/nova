// Example 05: a grid of spheres with metalness 0..1 (columns) and roughness 0.05..1 (rows), lit by a sun and a point light.
// Uses the Three.js-style scene API: Scene, PerspectiveCamera, Mesh, MeshStandardMaterial, lights and Renderer.
import {
    AmbientLight, Color, DirectionalLight, Mesh, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, PointLight, Renderer, Scene, SphereGeometry, createSkyTexture,
} from "nova";

const renderer = new Renderer();
const scene = new Scene();
scene.environment = createSkyTexture();
scene.backgroundEnvironment = true;

const camera = new PerspectiveCamera(35, renderer.width / renderer.height, 0.1, 100);
camera.position.set(0, 0, 14);

const geometry = new SphereGeometry(0.45, 48, 24);
const columns = 7, rows = 5;
for (let r = 0; r < rows; r++) {
    for (let c = 0; c < columns; c++) {
        const material = new MeshStandardMaterial({ color: 0xd9a066, metalness: c / (columns - 1), roughness: Math.max(0.05, r / (rows - 1)) });
        const sphere = new Mesh(geometry, material);
        sphere.position.set((c - (columns - 1) / 2) * 1.15, ((rows - 1) / 2 - r) * 1.15, 0);
        scene.add(sphere);
    }
}

const sun = new DirectionalLight(0xffffff, 3);
sun.position.set(-4, 6, 8);
sun.lookAt(0, 0, 0);
scene.add(sun);
const lamp = new PointLight(0x88aaff, 40);
lamp.position.set(5, -2, 4);
scene.add(lamp);


(globalThis as any).renderer = renderer;
renderer.setAnimationLoop(() => renderer.render(scene, camera));
