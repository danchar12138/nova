// Example 44: the procedural toolbox on one table. From left to right: a mug modelled as a signed distance field (a cylinder minus a smaller one, a torus
// handle, smooth blends), a vase turned on a lathe, a gabled shed extruded from an outline, a tree grown by an L-system, a rock from displaced noise, and a
// sphere whose material is baked from procedural patterns. At startup the noise is also evaluated on the GPU and compared with the CPU (the result is logged
// and written to .nova/noise-check.json): the CPU and GPU noise agree to float rounding, so a texture baked here and a shader run there match.
import {
    Atmosphere, BoxGeometry, DirectionalLight, Mesh, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene, SphereGeometry, bakeTexture,
    compareNoise, extrude, fs, lathe, lsystem, lsystemGeometry, noise, patterns, sdf, sdfToGeometry,
} from "nova";

const renderer = new Renderer();
const scene = new Scene();
const atmosphere = new Atmosphere();
atmosphere.moonDirection = null;
atmosphere.setTimeOfDay(14);
renderer.atmosphere = atmosphere;
renderer.toneMappingExposure = atmosphere.suggestedExposure();
const camera = new PerspectiveCamera(40, renderer.width / renderer.height, 0.1, 200);
camera.position.set(0.6, 4.6, 15.5);
camera.lookAt(0, 1.3, 0);
const sun = new DirectionalLight(0xfff2e0, 3.2);
sun.position.set(6, 10, 8);
sun.castShadow = true;
sun.shadow.distance = 40;
scene.add(sun);
atmosphere.sun = sun;

const table = new Mesh(new PlaneGeometry(30, 12), new MeshStandardMaterial({ map: bakeTexture(256, 256, (u, v) => patterns.planks(u, v, { seed: 3 })), roughness: 0.8 }));
table.rotation.x = -Math.PI / 2;
table.receiveShadow = true;
scene.add(table);
const add = (mesh: Mesh, x: number, y = 0, z = 0): Mesh => { mesh.position.set(x, y, z); mesh.castShadow = true; scene.add(mesh); return mesh; };

// mug: SDF (a body with a hollow, a torus handle blended in smoothly)
const body = sdf.subtract(sdf.cylinder(0.8, 0.95), sdf.translate(sdf.cylinder(0.68, 0.95), 0, 0.15, 0));
const handle = sdf.translate(sdf.rotateX(sdf.torus(0.5, 0.12), Math.PI / 2), 0.95, 0, 0);
const mug = sdfToGeometry(sdf.smoothUnion(body, handle, 0.08), { min: [-1.2, -1.1, -1.2], max: [1.8, 1.1, 1.2], resolution: 56 });
add(new Mesh(mug, new MeshStandardMaterial({ color: 0xd9d4c8, roughness: 0.25 })), -7, 1.05);

// vase: a lathe profile
const vase = lathe([[0.01, 0], [0.7, 0.05], [0.95, 0.6], [0.75, 1.3], [0.35, 1.7], [0.45, 2.1], [0.55, 2.35]], 40);
add(new Mesh(vase, new MeshStandardMaterial({ color: 0x2f5d8a, roughness: 0.2 })), -3.6);

// shed: a gabled outline extruded along z
const shed = extrude([[-1.3, 0], [1.3, 0], [1.3, 1.6], [0, 2.5], [-1.3, 1.6]], 2.6);
shed.translate(0, 0, -1.3);
add(new Mesh(shed, new MeshStandardMaterial({ map: bakeTexture(256, 256, (u, v) => patterns.planks(u, v, { seed: 1, light: [0.6, 0.45, 0.3] })), roughness: 0.85 })), -0.2);

// tree: an L-system of branches
const tree = lsystemGeometry(lsystem("A", { A: "F[&+FA][&-FA][&/FA]" }, 3), { angle: 30, length: 0.7, radius: 0.1, taper: 0.7, shrink: 0.82, jitter: 0.3, seed: 5, sides: 5 });
add(new Mesh(tree, new MeshStandardMaterial({ color: 0x5a4030, roughness: 0.95 })), 3.0);

// rock: a displaced ellipsoid
const rock = sdfToGeometry(sdf.displace(sdf.ellipsoid(1.1, 0.8, 0.95), (x, y, z) => noise.ridged3(x * 1.7, y * 1.7, z * 1.7, { seed: 4, octaves: 3 }) * 0.25 - 0.12),
    { min: [-1.8, -1.4, -1.6], max: [1.8, 1.4, 1.6], resolution: 40 });
add(new Mesh(rock, new MeshStandardMaterial({ map: bakeTexture(256, 256, (u, v) => patterns.stone(u, v, { seed: 6 })), roughness: 0.9 })), 5.6, 0.85);

// brick ball: a texture baked from a procedural pattern
add(new Mesh(new SphereGeometry(0.95, 48, 24), new MeshStandardMaterial({ map: bakeTexture(256, 256, (u, v) => patterns.bricks(u, v, { seed: 2 })), roughness: 0.8 })), 8.2, 0.95);
add(new Mesh(new BoxGeometry(0.01, 0.01, 0.01), new MeshStandardMaterial()), 0, -10);

// CPU against GPU noise
const check = compareNoise({ count: 4096, seed: 9 });
void check.then((r) => {
    console.log(`noise CPU/GPU max error ${r.maxAbs.toExponential(2)}`);
    fs.writeFile(".nova/noise-check.json", JSON.stringify(r));
    (globalThis as any).noiseCheck = r;
});

(globalThis as any).renderer = renderer;
renderer.setAnimationLoop(() => {
    renderer.render(scene, camera);
});
