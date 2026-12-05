// Example 14: the built-in materials side by side: Basic (unlit), Lambert, Phong, Standard, Physical with clear coat, an emissive material
// and a transparent one, all under a sky environment.
import {
    Color, DoubleSide, Mesh, MeshBasicMaterial, MeshLambertMaterial, MeshPhongMaterial, MeshPhysicalMaterial, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry,
    Renderer, Scene, SphereGeometry, createSkyTexture,
} from "nova";

const renderer = new Renderer();
const scene = new Scene();
scene.environment = createSkyTexture();
scene.backgroundEnvironment = true;
const camera = new PerspectiveCamera(32, renderer.width / renderer.height, 0.1, 100);
camera.position.set(0, 1.2, 17);
camera.lookAt(0, 0, 0);

const ground = new Mesh(new PlaneGeometry(60, 60), new MeshStandardMaterial({ color: 0x555a60, roughness: 0.95 }));
ground.rotation.x = -Math.PI / 2;
ground.position.y = -1;
scene.add(ground);

const sphere = new SphereGeometry(0.9, 64, 32);
const materials = [
    new MeshBasicMaterial({ color: 0xe0a040 }),
    new MeshLambertMaterial({ color: 0xe0a040 }),
    new MeshPhongMaterial({ color: 0xe0a040, shininess: 90 }),
    new MeshStandardMaterial({ color: 0xe0a040, roughness: 0.35 }),
    new MeshStandardMaterial({ color: 0xb8c4d0, metalness: 1, roughness: 0.15 }),
    new MeshPhysicalMaterial({ color: 0x8a1c1c, metalness: 0.4, roughness: 0.45, clearcoat: 1, clearcoatRoughness: 0.04 }),
    new MeshStandardMaterial({ color: 0x111111, emissive: new Color(0x33ff99), emissiveIntensity: 4 }),
    new MeshStandardMaterial({ color: 0x66bbff, transparent: true, opacity: 0.45, roughness: 0.1, side: DoubleSide }),
];
materials.forEach((material, i) => {
    const m = new Mesh(sphere, material);
    m.position.set((i - 3.5) * 2.1, 0, 0);
    scene.add(m);
});
renderer.setAnimationLoop(() => renderer.render(scene, camera));
