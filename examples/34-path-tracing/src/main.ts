// Example 34: real-time path tracing (`mode=pt`). Every pixel traces paths with several bounces: the red and green wall color the white ones, the
// ceiling panel (an emissive mesh, sampled by ReSTIR DI) lights the room, the metal spheres show the room in their mirror images. While the view
// stands still the noisy frames are summed up and their average replaces the denoised image: it converges to what `mode=reference` renders (both run
// the same path code, lib/shaders/nova/ptcore.slang). `renderer.pt.bounces` sets the path length. This example pins `"denoiser": "nrd"` in nova.json
// (the default "auto" uses DLSS ray reconstruction when DLSS runs).
import { BoxGeometry, Mesh, MeshStandardMaterial, PerspectiveCamera, Renderer, Scene, SphereGeometry, onFrame } from "nova";

const renderer = new Renderer();
renderer.pt.bounces = 4;
const scene = new Scene();
const camera = new PerspectiveCamera(40, renderer.width / renderer.height, 0.1, 50);
camera.position.set(0, 2.5, 9.5);
camera.lookAt(0, 2.4, 0);

const wall = (w: number, h: number, d: number, x: number, y: number, z: number, color: number): Mesh => {
    const mesh = new Mesh(new BoxGeometry(w, h, d), new MeshStandardMaterial({ color, roughness: 0.85 }));
    mesh.position.set(x, y, z);
    scene.add(mesh);
    return mesh;
};
wall(6, 0.2, 6, 0, -0.1, 0, 0xcfcfcf);       // floor
wall(6, 0.2, 6, 0, 5.1, 0, 0xcfcfcf);        // ceiling
wall(6, 5, 0.2, 0, 2.5, -3.1, 0xcfcfcf);     // back
wall(0.2, 5, 6, -3.1, 2.5, 0, 0xc02020);     // left, red
wall(0.2, 5, 6, 3.1, 2.5, 0, 0x20a030);      // right, green

const panel = new Mesh(new BoxGeometry(2.2, 0.06, 2.2), new MeshStandardMaterial({ color: 0x000000, emissive: 0xfff0d8, emissiveIntensity: 25 }));
panel.position.set(0, 4.95, 0);
scene.add(panel);

const tall = new Mesh(new BoxGeometry(1.5, 3, 1.5), new MeshStandardMaterial({ color: 0xdddddd, roughness: 0.7 }));
tall.position.set(-1.3, 1.5, -1.2);
tall.rotation.y = 0.4;
scene.add(tall);
const chrome = new Mesh(new SphereGeometry(0.9, 64, 32), new MeshStandardMaterial({ color: 0xe8e8f0, roughness: 0.03, metalness: 1 }));
chrome.position.set(1.4, 0.9, 0.6);
scene.add(chrome);
const copper = new Mesh(new SphereGeometry(0.55, 64, 32), new MeshStandardMaterial({ color: 0xd08050, roughness: 0.3, metalness: 1 }));
copper.position.set(-0.2, 0.55, 1.8);
scene.add(copper);

onFrame(() => {
    renderer.render(scene, camera);
});
