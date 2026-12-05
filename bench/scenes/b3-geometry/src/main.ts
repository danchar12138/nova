// Benchmark B3 (PLAN section 11.1): procedural geometry stress, >= 1e9 instanced triangles of which >= 1e8 are unique.
//   nova bench bench/scenes/b3-geometry runs=3 frames=900 windowed=1 upscaler=dlss quality=quality   (target: >= 60 fps at 1440p DLSS quality)
//
// 100 procedural meshes of one million triangles each (40 terrain tiles, 35 rocks, 25 torus knots: 1e8 unique triangles) are baked once into a
// virtualized geometry container (about 3.5 GB under .nova/, a few minutes with all cores the first time) and instanced 1,100 times (400 terrain
// tiles of a 600 m field, 400 rocks, 300 knots: 1.1e9 triangles in the scene). A fixed flythrough (a function of the frame number) tours the
// field at 6 to 25 m height: the cluster traversal picks the pixel accurate level of every instance and the pages stream in and out of the pool.
import { DirectionalLight, Matrix4, MeshStandardMaterial, PerspectiveCamera, Renderer, renderConfig, Scene, VirtualGeometry, VirtualMesh, createSkyTexture, type ProceduralMeshSource } from "nova";

const TERRAIN = 40, ROCKS = 35, KNOTS = 25;
const TRIANGLES = 1_000_000;
const TILES = 20, TILE = 30;   // 20 x 20 tiles of 30 m

const renderer = new Renderer();
const scene = new Scene();
scene.environment = createSkyTexture();
scene.backgroundEnvironment = true;

const sources: ProceduralMeshSource[] = [];
for (let i = 0; i < TERRAIN; i++) sources.push({ kind: "terrain", seed: 100 + i, triangles: TRIANGLES });
for (let i = 0; i < ROCKS; i++) sources.push({ kind: "rock", seed: 200 + i, triangles: TRIANGLES });
for (let i = 0; i < KNOTS; i++) sources.push({ kind: "knot", seed: 300 + i, triangles: TRIANGLES });
const geometry = VirtualGeometry.bake(".nova/vg/b3.nvg", sources, { threads: 8 });

let seed = 7;
const random = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);

// Instance matrices per mesh.
const matrices: Matrix4[][] = sources.map(() => []);
const m = new Matrix4(), scaling = new Matrix4();
const half = (TILES * TILE) / 2;
for (let z = 0; z < TILES; z++) {
    for (let x = 0; x < TILES; x++) {
        m.makeScale(TILE / 2, 2.5, TILE / 2).setPosition(-half + (x + 0.5) * TILE, 0, -half + (z + 0.5) * TILE);
        matrices[(x * 7 + z * 13) % TERRAIN]!.push(m.clone());
    }
}
for (let i = 0; i < 400; i++) {
    const s = 0.6 + random() * 1.6;
    m.makeRotationY(random() * 6.28).multiply(scaling.makeScale(s, s, s)).setPosition((random() - 0.5) * 560, 0.4 + s, (random() - 0.5) * 560);
    matrices[TERRAIN + (i % ROCKS)]!.push(m.clone());
}
for (let i = 0; i < 300; i++) {
    const s = 0.5 + random() * 1.2;
    m.makeRotationY(random() * 6.28).multiply(scaling.makeScale(s, s, s)).setPosition((random() - 0.5) * 560, 1 + s, (random() - 0.5) * 560);
    matrices[TERRAIN + ROCKS + (i % KNOTS)]!.push(m.clone());
}
const materials = [
    new MeshStandardMaterial({ color: 0x6f7f48, roughness: 0.95 }),
    new MeshStandardMaterial({ color: 0x8a8378, roughness: 0.85 }),
    new MeshStandardMaterial({ color: 0xc9a24a, roughness: 0.3, metalness: 1 }),
];
let instances = 0;
sources.forEach((source, index) => {
    const list = matrices[index]!;
    if (list.length === 0) return;
    const mesh = new VirtualMesh(geometry, index, materials[source.kind === "terrain" ? 0 : source.kind === "rock" ? 1 : 2]!, list.length);
    list.forEach((matrix, i) => mesh.setMatrixAt(i, matrix));
    scene.add(mesh);
    instances += list.length;
});
console.log(`B3: ${geometry.meshCount} meshes, ${(geometry.triangles / 1e6).toFixed(0)} M unique triangles, ${instances} instances, ${(instances * TRIANGLES / 1e9).toFixed(2)} G instanced triangles`);

const sun = new DirectionalLight(0xfff2dd, 3.5);
sun.position.set(80, 120, 60);
scene.add(sun);

// `view=lod` (acceptance P8-2): a slow flight with every requested page loaded a few frames later, so adjacent frames differ by little more than the
// level-of-detail changes.
const lodRun = renderConfig.view === "lod";
if (lodRun) renderer.virtualGeometry.settings.blocking = true;
const speed = lodRun ? 0.04 : 1;

const camera = new PerspectiveCamera(60, renderer.width / renderer.height, 0.1, 2000);
let frame = 0;
renderer.setAnimationLoop(() => {
    // A loop over the field: radius 150 m, height between 6 and 25 m, looking along the path and slightly down.
    const t = frame * 0.0035 * speed;
    const r = 150 + 60 * Math.sin(t * 0.7);
    const y = 15 + 9.5 * Math.sin(t * 1.3);
    camera.position.set(Math.cos(t) * r, y, Math.sin(t) * r);
    camera.lookAt(Math.cos(t + 0.25) * (r - 20), 2, Math.sin(t + 0.25) * (r - 20));
    renderer.render(scene, camera);
    if (frame % 120 === 0) console.log(`frame ${frame}`, JSON.stringify(renderer.virtualGeometry.stats));
    frame++;
});
