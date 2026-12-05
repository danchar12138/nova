// Video memory pressure (PLAN P8-6): the B3 scene with a 6 GB budget (nova.json render.vramBudget) that other video memory users squeeze in mid flight.
//   nova bench bench/scenes/vram-pressure runs=1 frames=1500 windowed=1 upscaler=dlss quality=quality
//
// Before the first frame the script takes 3.2 GB of unrelated buffers (what textures and other systems would hold), and at frames 900, 1100 and
// 1300 another 400 MB each. The use of video memory then exceeds the budget: the renderer gives back page pool memory first (the streamed geometry
// falls back to coarser levels while pages stream in again) and lowers the render resolution only if that is not enough. The use must end below
// the budget and the frame times stay near the display interval (a single 1 GB+ squeeze at once costs a 0.4 s hitch: the OS has to evict to make room).
import { BufferUsage, DirectionalLight, Matrix4, MeshStandardMaterial, PerspectiveCamera, Renderer, Scene, VirtualGeometry, VirtualMesh, createBuffer, createSkyTexture, type ProceduralMeshSource } from "nova";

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
const geometry = VirtualGeometry.bake("../b3-geometry/.nova/vg/b3.nvg", sources, { threads: 8 });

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
console.log(`vram-pressure: ${geometry.meshCount} meshes, ${(geometry.triangles / 1e6).toFixed(0)} M unique triangles, ${instances} instances, ${(instances * TRIANGLES / 1e9).toFixed(2)} G instanced triangles`);

const sun = new DirectionalLight(0xfff2dd, 3.5);
sun.position.set(80, 120, 60);
scene.add(sun);

const camera = new PerspectiveCamera(60, renderer.width / renderer.height, 0.1, 2000);
const ballast: unknown[] = [];
const grab = (n: number): void => { for (let i = 0; i < n; i++) ballast.push(createBuffer({ size: 400 * 1024 * 1024, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: `ballast ${ballast.length}` })); };
grab(8);   // 3.2 GB taken before the first frame: the page pool is sized for what is left
let frame = 0, last = performance.now();
renderer.setAnimationLoop(() => {
    const now = performance.now();
    if (frame > 30 && now - last > 20) console.log(`HITCH frame ${frame}: ${(now - last).toFixed(1)} ms between frames`);
    last = now;
    if (frame === 900 || frame === 1100 || frame === 1300) grab(1);   // 400 MB more at a time in mid flight
    // A loop over the field: radius 150 m, height between 6 and 25 m, looking along the path and slightly down.
    const t = frame * 0.0035;
    const r = 150 + 60 * Math.sin(t * 0.7);
    const y = 15 + 9.5 * Math.sin(t * 1.3);
    camera.position.set(Math.cos(t) * r, y, Math.sin(t) * r);
    camera.lookAt(Math.cos(t + 0.25) * (r - 20), 2, Math.sin(t + 0.25) * (r - 20));
    renderer.render(scene, camera);
    if (frame % 120 === 0) console.log(`frame ${frame} scale ${renderer.renderScale.toFixed(2)} vram ${JSON.stringify(renderer.videoMemory)}`, JSON.stringify(renderer.virtualGeometry.stats));
    frame++;
});
