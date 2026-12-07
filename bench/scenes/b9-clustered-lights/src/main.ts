// Benchmark B9: many local lights in raster mode (light culling, ADR 0021). A night plaza of pillars and boxes lit by `render.lights` point
// lights (default 1500, 4 m range, a few spot lights) scattered at street level; fixed camera, everything deterministic.
//   nova bench bench/scenes/b9-clustered-lights runs=1 frames=300
//   nova ctl set render.lightCulling=off          (the plain loop over every light, for the before/after comparison)
// The GPU time of the lighting is in the `resolve` pass; the binning is the `lightcull` pass.
import {
    BoxGeometry, Color, CylinderGeometry, Mesh, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, PointLight, Renderer, Scene, SpotLight, renderConfig, onFrame,
} from "nova";

const COUNT = (renderConfig.extra.lights as number | undefined) ?? 1500;
const HALF = 40;

const renderer = new Renderer();
const scene = new Scene();
scene.background = new Color(0x04050a);
const camera = new PerspectiveCamera(60, renderer.width / renderer.height, 0.1, 300);
camera.position.set(0, 9, 34);
camera.lookAt(0, 1, 0);

let seed = 99;
const random = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);

const floor = new Mesh(new PlaneGeometry(HALF * 2 + 40, HALF * 2 + 40), new MeshStandardMaterial({ color: 0x8a8a8a, roughness: 0.55 }));
floor.rotation.x = -Math.PI / 2;
scene.add(floor);
const pillar = new CylinderGeometry(0.4, 0.4, 4, 16);
const box = new BoxGeometry(1, 1, 1);
const stone = new MeshStandardMaterial({ color: 0xd0d0d0, roughness: 0.4 });
const metal = new MeshStandardMaterial({ color: 0xb0b8c0, roughness: 0.25, metalness: 0.8 });
for (let i = 0; i < 160; i++) {
    const tall = random() < 0.5;
    const m = new Mesh(tall ? pillar : box, tall ? stone : metal);
    m.position.set((random() * 2 - 1) * HALF, tall ? 2 : 0.5 + random(), (random() * 2 - 1) * HALF);
    if (!tall) m.scale.set(1 + random() * 3, 1 + random() * 2, 1 + random() * 3);
    scene.add(m);
}
for (let i = 0; i < COUNT; i++) {
    const light = new PointLight(new Color().setHSL(random(), 0.8, 0.6), 18 + random() * 20, 4);
    light.position.set((random() * 2 - 1) * HALF, 0.6 + random() * 3, (random() * 2 - 1) * HALF);
    scene.add(light);
}
for (let i = 0; i < Math.min(8, COUNT); i++) {
    const spot = new SpotLight(0xffffff, 300, 14, Math.PI / 6, 0.4);
    spot.position.set((random() * 2 - 1) * 25, 7, (random() * 2 - 1) * 25);
    spot.target.position.set(spot.position.x + random() * 4 - 2, 0, spot.position.z + random() * 4 - 2);
    scene.add(spot);
}

onFrame(() => renderer.render(scene, camera));
