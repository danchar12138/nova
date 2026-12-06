// Example 43: a stylized village made only from code (no model, texture or sound file): noise terrain, houses extruded from outlines, a church spire
// turned on a lathe, trees and rocks modelled as signed distance fields, textures baked from procedural patterns, and placement by scatter rules.
// Everything depends on one seed; change SEED for another village.
import {
    Atmosphere, BoxGeometry, CylinderGeometry, DirectionalLight, Group, InstancedMesh, Matrix4, Mesh, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry,
    Quaternion, Renderer, Scene, Vector3, bakeTexture, extrude, lathe, lsystem, lsystemGeometry, mergeGeometries, noise, patterns, scatter, sdf, sdfToGeometry,
} from "nova";

const SEED = 11;
const renderer = new Renderer();
const scene = new Scene();
const atmosphere = new Atmosphere();
atmosphere.moonDirection = null;
atmosphere.setTimeOfDay(16.5);
renderer.atmosphere = atmosphere;
renderer.toneMappingExposure = atmosphere.suggestedExposure();
const camera = new PerspectiveCamera(45, renderer.width / renderer.height, 0.5, 1500);
camera.position.set(62, 30, 78);
camera.lookAt(0, 3, 0);
const sun = new DirectionalLight(0xfff0dc, 3.2);
sun.castShadow = true;
sun.shadow.distance = 160;
scene.add(sun);
atmosphere.sun = sun;

// ---- ground: a height field of fbm noise, flattened where the village stands
const smooth = (a: number, b: number, x: number): number => { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
const heightAt = (x: number, z: number): number => {
    const r = Math.hypot(x, z);
    const hills = noise.fbm2(x * 0.012, z * 0.012, { seed: SEED, octaves: 5 }) * 14 + noise.ridged2(x * 0.006, z * 0.006, { seed: SEED + 1, octaves: 3 }) * 8;
    return hills * smooth(42, 95, r) * (1 - smooth(130, 176, r)) + 0.25 * noise.perlin2(x * 0.08, z * 0.08, SEED) * smooth(0, 40, r);
};
const SIZE = 360;
const ground = new PlaneGeometry(SIZE, SIZE, 180, 180);
{
    const position = ground.getAttribute("position")!, p = position.array as Float32Array, uv = ground.getAttribute("uv")!.array as Float32Array;
    for (let i = 0; i < p.length / 3; i++) { p[i * 3 + 2] = heightAt(p[i * 3]!, -p[i * 3 + 1]!); uv[i * 2] *= 90; uv[i * 2 + 1] *= 90; }
    ground.computeVertexNormals();
}
const grass = new MeshStandardMaterial({ map: bakeTexture(256, 256, (u, v) => patterns.grass(u, v, { seed: SEED })), roughness: 0.95 });
const groundMesh = new Mesh(ground, grass);
groundMesh.rotation.x = -Math.PI / 2;
groundMesh.receiveShadow = true;
scene.add(groundMesh);
// beyond the height field the land continues flat to the horizon
const farGeometry = new PlaneGeometry(8000, 8000);
{
    const uv = farGeometry.getAttribute("uv")!.array as Float32Array;
    for (let i = 0; i < uv.length; i++) uv[i] *= 8000 / 4;
}
const far = new Mesh(farGeometry, grass);
far.rotation.x = -Math.PI / 2;
far.position.y = -0.05;
far.receiveShadow = true;
scene.add(far);

// ---- materials from baked procedural textures
const textured = (fn: (u: number, v: number) => [number, number, number], roughness: number): MeshStandardMaterial =>
    new MeshStandardMaterial({ map: bakeTexture(256, 256, fn), roughness });
const plaster = textured((u, v) => patterns.plaster(u, v, { seed: 2 }), 0.9);
const plasterWarm = textured((u, v) => patterns.plaster(u, v, { seed: 5, color: [0.88, 0.72, 0.5] }), 0.9);
const brick = textured((u, v) => patterns.bricks(u, v, { seed: 3 }), 0.85);
const roofRed = textured((u, v) => patterns.roofTiles(u, v, { seed: 4 }), 0.7);
const roofSlate = textured((u, v) => patterns.roofTiles(u, v, { seed: 6, color: [0.28, 0.3, 0.36] }), 0.65);
const wood = textured((u, v) => patterns.planks(u, v, { seed: 7 }), 0.8);
const stone = textured((u, v) => patterns.stone(u, v, { seed: 8 }), 0.9);
const dirt = textured((u, v) => patterns.dirt(u, v, { seed: 9 }), 1.0);
const glass = new MeshStandardMaterial({ color: 0x2b3a4a, roughness: 0.15, metalness: 0.0 });
const leaves = new MeshStandardMaterial({ color: 0x3f7d2a, roughness: 0.85 });
const bark = new MeshStandardMaterial({ color: 0x4a3524, roughness: 0.95 });

// ---- one house: walls extruded from a gabled outline, two roof slabs, door, windows and a chimney
function house(width: number, depth: number, wallHeight: number, wallMaterial: MeshStandardMaterial, roofMaterial: MeshStandardMaterial): Group {
    const g = new Group();
    const rise = width * 0.42;
    const walls = extrude([[-width / 2, 0], [width / 2, 0], [width / 2, wallHeight], [0, wallHeight + rise], [-width / 2, wallHeight]], depth);
    walls.translate(0, 0, -depth / 2);
    const wallMesh = new Mesh(walls, wallMaterial);
    wallMesh.castShadow = wallMesh.receiveShadow = true;
    g.add(wallMesh);
    const slope = Math.atan2(rise, width / 2), slab = Math.hypot(rise, width / 2) + 0.5;
    for (const side of [-1, 1]) {
        const roof = new Mesh(new BoxGeometry(slab, 0.16, depth + 0.7), roofMaterial);
        roof.position.set(side * (width / 4 - 0.1), wallHeight + rise / 2 + 0.12, 0);
        roof.rotation.z = -side * slope;
        roof.castShadow = true;
        g.add(roof);
    }
    const door = new Mesh(new BoxGeometry(0.95, 1.9, 0.12), wood);
    door.position.set(0, 0.95, depth / 2 + 0.03);
    g.add(door);
    for (const x of [-width * 0.32, width * 0.32]) {
        const window = new Mesh(new BoxGeometry(0.8, 0.9, 0.1), glass);
        window.position.set(x, wallHeight * 0.58, depth / 2 + 0.02);
        g.add(window);
        const sill = new Mesh(new BoxGeometry(1.0, 0.1, 0.14), wood);
        sill.position.set(x, wallHeight * 0.58 - 0.5, depth / 2 + 0.04);
        g.add(sill);
    }
    const chimney = new Mesh(new BoxGeometry(0.6, rise + 1.0, 0.6), brick);
    chimney.position.set(width * 0.25, wallHeight + rise * 0.5 + 0.5, -depth * 0.25);
    chimney.castShadow = true;
    g.add(chimney);
    return g;
}

// ---- placement by rules: the plaza stays free, houses face the center, trees and rocks fill the rest
const world = { houses: 0, trees: 0, rocks: 0 };
const exclude: [number, number, number][] = [[0, 0, 11]];
const spots = scatter({
    area: [-48, -48, 48, 48], spacing: 17, seed: SEED, height: heightAt, exclude,
    rules: [{ name: "house", maxSlope: 0.12, accept: (x, z) => Math.hypot(x, z) < 46 && Math.hypot(x, z) > 15, scale: [0.85, 1.25] }],
});
const wallSets = [plaster, plasterWarm, brick, plaster];
const roofSets = [roofRed, roofSlate, roofRed];
spots.forEach((s, i) => {
    const sc = s.scale;
    const h = house(5.2 * sc, 6.5 * sc, 3.0 + (i % 3) * 0.4, wallSets[i % wallSets.length]!, roofSets[i % roofSets.length]!);
    h.name = "house";
    h.position.set(s.position[0], s.position[1], s.position[2]);
    h.rotation.y = Math.atan2(-s.position[0], -s.position[2]);
    scene.add(h);
    world.houses++;
    exclude.push([s.position[0], s.position[2], 7]);
    // a dirt lane from the door to the plaza
    const d = Math.hypot(s.position[0], s.position[2]);
    const mid = (d + 11) / 2 / d, len = d - 11 - 4;
    const lane = new Mesh(new PlaneGeometry(2.2, len, 1, 1), dirt);
    lane.rotation.order = "YXZ";
    lane.rotation.y = Math.atan2(s.position[0], s.position[2]);
    lane.rotation.x = -Math.PI / 2;
    lane.position.set(s.position[0] * mid, 0.07, s.position[2] * mid);
    lane.receiveShadow = true;
    scene.add(lane);
});

// ---- plaza: a stone disc and a well turned on a lathe
const plaza = new Mesh(new CylinderGeometry(10.5, 10.5, 0.12, 48), stone);
plaza.position.y = 0.06;
plaza.receiveShadow = true;
scene.add(plaza);
const wellBody = new Mesh(lathe([[1.5, 0], [1.5, 0.9], [1.3, 0.95], [1.1, 0.9], [1.1, 0.4]], 24), stone);
wellBody.position.y = 0.12;
wellBody.castShadow = true;
scene.add(wellBody);
for (const x of [-1.2, 1.2]) {
    const post = new Mesh(new BoxGeometry(0.18, 2.2, 0.18), wood);
    post.position.set(x, 1.2, 0);
    post.castShadow = true;
    scene.add(post);
}
const wellRoof = new Mesh(new BoxGeometry(3.0, 0.15, 1.6), roofRed);
wellRoof.position.set(0, 2.4, 0);
wellRoof.castShadow = true;
scene.add(wellRoof);

// ---- church: a nave, a tower and a spire on a lathe
{
    const church = new Group();
    const nave = house(7, 14, 4.5, plaster, roofSlate);
    const tower = new Mesh(new BoxGeometry(4, 13, 4), stone);
    tower.position.set(0, 6.5, 9);
    tower.castShadow = true;
    const spire = new Mesh(lathe([[3.0, 0], [2.4, 1.2], [1.2, 5], [0.0, 9.5]], 4), roofSlate);
    spire.rotation.y = Math.PI / 4;
    spire.position.set(0, 13, 9);
    spire.castShadow = true;
    church.add(nave, tower, spire);
    church.position.set(-30, heightAt(-30, 26), 26);
    church.rotation.y = 0.35;
    scene.add(church);
    exclude.push([-30, 26, 14]);
}

// ---- trees: SDF canopies and lathe trunks, instanced; the placement rules keep them off the slopes and out of the village
const canopyShape = sdf.displace(
    sdf.smoothUnion(sdf.smoothUnion(sdf.translate(sdf.sphere(1.7), 0, 4.6, 0), sdf.translate(sdf.sphere(1.3), 1.1, 4.0, 0.4), 0.8), sdf.translate(sdf.sphere(1.2), -0.9, 3.8, -0.6), 0.8),
    (x, y, z) => noise.perlin3(x * 1.3, y * 1.3, z * 1.3, SEED) * 0.28);
const canopy = sdfToGeometry(canopyShape, { min: [-3.5, 1.5, -3.5], max: [3.5, 7, 3.5], resolution: 34 });
const trunk = lathe([[0.32, 0], [0.26, 2.2], [0.2, 4.4]], 7);
const pine = mergeGeometries([lathe([[1.9, 1.6], [0, 4.6]], 9), lathe([[1.5, 3.4], [0, 6.4]], 9), lathe([[1.1, 5.2], [0, 8.4]], 9)]);
const treeSpots = scatter({
    area: [-150, -150, 150, 150], spacing: 8, seed: SEED + 4, height: heightAt, exclude,
    rules: [
        { name: "oak", weight: 3, maxSlope: 0.35, scale: [0.8, 1.5], density: (x, z) => 0.35 + 0.65 * Math.max(0, noise.perlin2(x * 0.03, z * 0.03, SEED + 2)) },
        { name: "pine", weight: 2, minHeight: 3, maxSlope: 0.5, scale: [0.9, 1.7] },
    ],
});
const oaks = treeSpots.filter((t) => t.rule === "oak"), pines = treeSpots.filter((t) => t.rule === "pine");
const place = (mesh: InstancedMesh, list: typeof treeSpots): void => {
    const m = new Matrix4(), q = new Quaternion();
    list.forEach((t, i) => {
        q.setFromAxisAngle(new Vector3(0, 1, 0), t.yaw);
        m.compose(new Vector3(t.position[0], t.position[1] - 0.1, t.position[2]), q, new Vector3(t.scale, t.scale * (0.9 + 0.2 * ((i * 7) % 5) / 5), t.scale));
        mesh.setMatrixAt(i, m);
    });
    mesh.castShadow = true;
    scene.add(mesh);
};
place(new InstancedMesh(trunk, bark, oaks.length), oaks);
place(new InstancedMesh(canopy, leaves, oaks.length), oaks);
place(new InstancedMesh(pine, new MeshStandardMaterial({ color: 0x2a5a30, roughness: 0.9 }), pines.length), pines);
world.trees = treeSpots.length;
// one old bare tree near the church grown from an L-system
{
    const program = lsystem("A", { A: "F[&+FA][&-FA][&/FA]" }, 3);
    const bare = lsystemGeometry(program, { angle: 28, length: 1.5, radius: 0.22, taper: 0.7, shrink: 0.82, jitter: 0.35, seed: SEED, sides: 5 });
    const old = new Mesh(bare, bark);
    old.position.set(-18, heightAt(-18, 30), 30);
    old.castShadow = true;
    scene.add(old);
}

// ---- rocks: displaced SDF ellipsoids
const rockShape = sdf.displace(sdf.ellipsoid(1, 0.65, 0.85), (x, y, z) => noise.ridged3(x * 1.6, y * 1.6, z * 1.6, { seed: SEED + 5, octaves: 3 }) * 0.22 - 0.1);
const rock = sdfToGeometry(rockShape, { min: [-1.6, -1.2, -1.6], max: [1.6, 1.2, 1.6], resolution: 22 });
const rockSpots = scatter({ area: [-140, -140, 140, 140], spacing: 11, seed: SEED + 8, height: heightAt, exclude, rules: [{ name: "rock", scale: [0.5, 2.2], minSlope: 0.02, density: () => 0.7 }] });
place(new InstancedMesh(rock, stone, rockSpots.length), rockSpots);
world.rocks = rockSpots.length;

(globalThis as any).village = world;
(globalThis as any).renderer = renderer;
(globalThis as any).scene = scene;
renderer.setAnimationLoop(() => {
    renderer.render(scene, camera);
});
