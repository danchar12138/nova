// Example 15: emissive spheres of radiance 0.05 .. 50 (each step is 2x) under the default ACES tone mapping. Shows how highlights roll off
// instead of clipping. With `hdr=on` on an HDR display the values above diffuse white keep their brightness (see docs/architecture/render.md).
import { Color, Mesh, MeshStandardMaterial, PerspectiveCamera, Renderer, Scene, SphereGeometry } from "nova";

const renderer = new Renderer();
const scene = new Scene();
scene.background = new Color(0x202226);
const camera = new PerspectiveCamera(30, renderer.width / renderer.height, 0.1, 100);
camera.position.set(0, 0, 18);

const sphere = new SphereGeometry(0.6, 48, 24);
const steps = 11;
for (let i = 0; i < steps; i++) {
    const radiance = 0.05 * 2 ** i;
    const material = new MeshStandardMaterial({ color: 0x000000, emissive: new Color(1, 0.85, 0.6), emissiveIntensity: radiance });
    const m = new Mesh(sphere, material);
    m.position.set((i - (steps - 1) / 2) * 1.35, 0, 0);
    scene.add(m);
}
renderer.setAnimationLoop(() => renderer.render(scene, camera));
