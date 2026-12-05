// World streaming flythrough (PLAN P8-3: no frame longer than 33 ms while the camera crosses a streamed world).
//   nova bench bench/scenes/world-stream runs=1 frames=6000 windowed=1 upscaler=dlss quality=quality     (see `frame_ms.max` in the result)
//
// The world is a grid of 60 m cells that is built around the camera as it flies: every cell is a terrain tile of one million triangles, a dozen
// rocks, a few knots of one million triangles each and a couple of low poly buildings (ordinary meshes). 30 unique virtual meshes (30 M triangles)
// share the instances. The WorldPartition builds one object per frame step within a 2 ms budget and releases the cells behind the camera; the
// geometry pages stream through DirectStorage as the traversal asks for finer levels. The camera moves at 45 m/s along a wavy path.
import {
    BoxGeometry, DirectionalLight, Matrix4, Mesh, MeshStandardMaterial, PerspectiveCamera, Renderer, Scene, VirtualGeometry, VirtualMesh, WorldPartition,
    createSkyTexture, type ProceduralMeshSource,
} from "nova";

const CELL = 60;
const TERRAIN = 10, ROCKS = 10, KNOTS = 10;

const renderer = new Renderer();
const scene = new Scene();
scene.environment = createSkyTexture();
scene.backgroundEnvironment = true;
const sun = new DirectionalLight(0xfff2dd, 3.5);
sun.position.set(80, 120, 60);
scene.add(sun);

const sources: ProceduralMeshSource[] = [];
for (let i = 0; i < TERRAIN; i++) sources.push({ kind: "terrain", seed: 700 + i, triangles: 1_000_000 });
for (let i = 0; i < ROCKS; i++) sources.push({ kind: "rock", seed: 800 + i, triangles: 1_000_000 });
for (let i = 0; i < KNOTS; i++) sources.push({ kind: "knot", seed: 900 + i, triangles: 1_000_000 });
const geometry = VirtualGeometry.bake(".nova/vg/world.nvg", sources, { threads: 8 });
const materials = [
    new MeshStandardMaterial({ color: 0x6f7f48, roughness: 0.95 }),
    new MeshStandardMaterial({ color: 0x8a8378, roughness: 0.85 }),
    new MeshStandardMaterial({ color: 0xc9a24a, roughness: 0.3, metalness: 1 }),
];
const building = new BoxGeometry(1, 1, 1);
const buildingMaterial = new MeshStandardMaterial({ color: 0xb9b3a8, roughness: 0.8 });

// Deterministic pseudo random numbers per cell.
const hash = (x: number, z: number, i: number): number => {
    let h = (Math.imul(x, 374761393) + Math.imul(z, 668265263) + Math.imul(i, 2147483647)) | 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
};

const m = new Matrix4(), scaling = new Matrix4();
const world = new WorldPartition({
    cellSize: CELL,
    loadRadius: 300,
    budgetMs: 2,
    *load(cell) {
        const tile = new VirtualMesh(geometry, Math.floor(hash(cell.x, cell.z, 0) * TERRAIN), materials[0]!);
        tile.position.set(cell.centerX, 0, cell.centerZ);
        tile.scale.set(CELL / 2, 2.5, CELL / 2);
        cell.group.add(tile);
        yield;
        for (const [kind, count, base] of [["rock", 12, TERRAIN], ["knot", 6, TERRAIN + ROCKS]] as const) {
            const meshIndex = base + Math.floor(hash(cell.x, cell.z, kind === "rock" ? 1 : 2) * (kind === "rock" ? ROCKS : KNOTS));
            const mesh = new VirtualMesh(geometry, meshIndex, materials[kind === "rock" ? 1 : 2]!, count);
            for (let i = 0; i < count; i++) {
                const s = 0.5 + hash(cell.x, cell.z, 10 + i) * 1.5;
                m.makeRotationY(hash(cell.x, cell.z, 40 + i) * 6.28).multiply(scaling.makeScale(s, s, s));
                m.setPosition(cell.centerX + (hash(cell.x, cell.z, 70 + i) - 0.5) * CELL, 0.5 + s, cell.centerZ + (hash(cell.x, cell.z, 100 + i) - 0.5) * CELL);
                mesh.setMatrixAt(i, m);
            }
            cell.group.add(mesh);
            yield;
        }
        for (let i = 0; i < 2; i++) {
            const b = new Mesh(building, buildingMaterial);
            const w = 4 + hash(cell.x, cell.z, 130 + i) * 6, h = 3 + hash(cell.x, cell.z, 140 + i) * 9;
            b.scale.set(w, h, w);
            b.position.set(cell.centerX + (hash(cell.x, cell.z, 150 + i) - 0.5) * CELL, h / 2, cell.centerZ + (hash(cell.x, cell.z, 160 + i) - 0.5) * CELL);
            b.castShadow = b.receiveShadow = true;
            cell.group.add(b);
            yield;
        }
    },
});
scene.add(world);

const camera = new PerspectiveCamera(60, renderer.width / renderer.height, 0.1, 3000);
let travelled = 0, frame = 0;
renderer.setAnimationLoop(() => {
    // 45 m/s (the first 2 seconds hold still so the surroundings can stream in), a wavy path inside the world.
    const dt = Math.min(0.05, 1 / 60);
    if (frame > 120) travelled += 45 * dt;
    const x = Math.sin(travelled * 0.004) * 700, z = -travelled * 0.9;
    const y = 18 + 8 * Math.sin(travelled * 0.011);
    camera.position.set(x, y, z);
    camera.lookAt(Math.sin((travelled + 40) * 0.004) * 700, 3, -(travelled + 40) * 0.9);
    world.update(camera.position);
    renderer.render(scene, camera);
    if (frame % 600 === 0) console.log(`frame ${frame} cells ${JSON.stringify(world.stats)} vg ${JSON.stringify(renderer.virtualGeometry.stats)}`);
    frame++;
});
