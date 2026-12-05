// Example 07: cascaded shadow maps. A sun with castShadow lights a field of boxes and spheres; the cascades follow the camera.
import {
    BoxGeometry, DirectionalLight, Mesh, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene, SphereGeometry, createSkyTexture,
} from "nova";

const renderer = new Renderer();
const scene = new Scene();
scene.environment = createSkyTexture({ sunDirection: [-0.5, 0.45, 0.6] });
scene.environmentIntensity = 0.6;
scene.backgroundEnvironment = true;

const camera = new PerspectiveCamera(50, renderer.width / renderer.height, 0.1, 500);
camera.position.set(0, 4, 14);
camera.lookAt(0, 1, 0);

const ground = new Mesh(new PlaneGeometry(200, 200), new MeshStandardMaterial({ color: 0x9a9a92, roughness: 0.9 }));
ground.rotation.x = -Math.PI / 2;
ground.receiveShadow = true;
scene.add(ground);

const boxGeometry = new BoxGeometry(1, 1, 1);
const sphereGeometry = new SphereGeometry(0.6, 32, 16);
let seed = 7;
const random = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
for (let i = 0; i < 120; i++) {
    const material = new MeshStandardMaterial({ color: 0xffffff, roughness: 0.4 + random() * 0.5 });
    material.color.setHSL(random(), 0.5, 0.55);
    const mesh = new Mesh(i % 3 === 0 ? sphereGeometry : boxGeometry, material);
    const h = 0.5 + random() * 2.5;
    mesh.scale.set(1, i % 3 === 0 ? 1 : h, 1);
    mesh.position.set((random() - 0.5) * 60, i % 3 === 0 ? 0.6 : h / 2, (random() - 0.5) * 60 - 8);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    scene.add(mesh);
}

const sun = new DirectionalLight(0xfff2dd, 3.2);
sun.position.set(20, 30, 25);
sun.lookAt(0, 0, 0);
sun.castShadow = true;
scene.add(sun);

(globalThis as any).renderer = renderer;
renderer.setAnimationLoop((t) => {
    camera.position.x = Math.sin(t / 4000) * 6;
    camera.lookAt(0, 1, 0);
    renderer.render(scene, camera);
});
