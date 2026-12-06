// Benchmark B4 (PLAN section 11.1): light stress, 100,000 dynamic lights plus emissive meshes, sampled with ReSTIR DI in hybrid mode.
//   nova bench bench/scenes/b4-lights runs=3 frames=600 windowed=1 mode=hybrid upscaler=dlss quality=quality   (target: >= 60 fps at 1440p DLSS quality)
//
// A procedural night city: 14 x 14 blocks of boxes on a ground plane, 100,000 small point lights (a LightCloud: 3 m range, drifting along
// Lissajous paths all the time) between street level and 8 m, and 1,200 emissive panels (an InstancedMesh whose triangles are light sources
// too). Everything is generated from code and deterministic; a fixed camera flight tours the streets.
import {
    BoxGeometry, DirectionalLight, InstancedMesh, LightCloud, Matrix4, Mesh, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene, createSkyTexture,
} from "nova";

const LIGHTS = 100_000;
const BLOCKS = 14, PITCH = 20;
const HALF = (BLOCKS * PITCH) / 2;

const renderer = new Renderer();
const scene = new Scene();
scene.environment = createSkyTexture({ sunDirection: [0.3, 0.12, 0.5] });
scene.environmentIntensity = 0.06;
scene.backgroundEnvironment = true;

let seed = 4242;
const random = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);

const ground = new Mesh(new PlaneGeometry(HALF * 2 + 80, HALF * 2 + 80), new MeshStandardMaterial({ color: 0x55575a, roughness: 0.85 }));
ground.rotation.x = -Math.PI / 2;
ground.receiveShadow = true;
scene.add(ground);

const box = new BoxGeometry(1, 1, 1);
const towers = new InstancedMesh(box, new MeshStandardMaterial({ color: 0x8c8f94, roughness: 0.6 }), BLOCKS * BLOCKS);
const panels = new InstancedMesh(box, new MeshStandardMaterial({ color: 0x000000, emissive: 0xffb36b, emissiveIntensity: 18, roughness: 0.4 }), 1200);
const m = new Matrix4(), s = new Matrix4();
let p = 0;
for (let gx = 0; gx < BLOCKS; gx++) {
    for (let gz = 0; gz < BLOCKS; gz++) {
        const w = 9 + random() * 3, h = 8 + random() * random() * 40;
        const x = -HALF + (gx + 0.5) * PITCH, z = -HALF + (gz + 0.5) * PITCH;
        m.makeScale(w, h, w).setPosition(x, h / 2, z);
        towers.setMatrixAt(gx * BLOCKS + gz, m);
        for (let k = 0; k < 6 && p < 1200; k++, p++) {
            // A glowing panel on one of the four faces.
            const face = (random() * 4) | 0, along = (random() - 0.5) * (w - 2), up = 1.5 + random() * Math.max(1, h - 3);
            const fx = face === 0 ? w / 2 + 0.05 : face === 1 ? -w / 2 - 0.05 : along, fz = face === 2 ? w / 2 + 0.05 : face === 3 ? -w / 2 - 0.05 : along;
            const sx = face < 2 ? 0.1 : 2.4, sz = face < 2 ? 2.4 : 0.1;
            m.makeScale(sx, 1.2, sz).setPosition(x + fx, up, z + fz);
            panels.setMatrixAt(p, m);
        }
    }
}
panels.count = p;
towers.castShadow = true;
scene.add(towers, panels);

const sun = new DirectionalLight(0x9db4ff, 0.15);
sun.position.set(40, 60, 30);
scene.add(sun);

// 100,000 point lights drifting around their home positions.
const cloud = new LightCloud(LIGHTS, { range: 3, radius: 0.05 });
const home = new Float32Array(LIGHTS * 4);
const palette = [[10, 6, 3], [3, 6, 10], [8, 2, 6], [4, 9, 4], [10, 9, 7]];
for (let i = 0; i < LIGHTS; i++) {
    home[i * 4] = (random() - 0.5) * (HALF * 2 - 4);
    home[i * 4 + 1] = 0.4 + random() * 7.5;
    home[i * 4 + 2] = (random() - 0.5) * (HALF * 2 - 4);
    home[i * 4 + 3] = random() * 6.2832;
    const c = palette[(random() * palette.length) | 0]!;
    cloud.set(i, home[i * 4]!, home[i * 4 + 1]!, home[i * 4 + 2]!, c[0]! * 0.5, c[1]! * 0.5, c[2]! * 0.5);
}
scene.add(cloud);

const camera = new PerspectiveCamera(60, renderer.width / renderer.height, 0.1, 800);
let frame = 0;
renderer.setAnimationLoop(() => {
    const t = frame * 0.02;
    const pos = cloud.positions;
    for (let i = 0; i < LIGHTS; i++) {
        const ph = home[i * 4 + 3]! + t * (0.5 + (i & 7) * 0.08);
        pos[i * 4] = home[i * 4]! + Math.sin(ph) * 1.5;
        pos[i * 4 + 1] = home[i * 4 + 1]! + Math.sin(ph * 1.7) * 0.6;
        pos[i * 4 + 2] = home[i * 4 + 2]! + Math.cos(ph) * 1.5;
    }
    cloud.markDirty();
    // Back and forth along one street (between two rows of blocks), 3 to 6 m high, looking ahead and a little down.
    const a = frame * 0.004;
    const x = Math.sin(a) * (HALF - 20), ahead = Math.cos(a) >= 0 ? 1 : -1;
    camera.position.set(x, 3.5 + 1.5 * Math.sin(a * 3.1), -HALF + 7 * PITCH);
    camera.lookAt(x + ahead * 12, 2.5, -HALF + 7 * PITCH + Math.sin(a * 1.7) * 2);
    renderer.render(scene, camera);
    frame++;
});
