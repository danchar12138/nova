// The scenery of a level, built from code: a terrain mesh with a baked ground texture, trees, rocks, ruins, grass, glow mushrooms and the
// shard pedestals. Every shape comes from the procgen toolbox (noise, lathe, extrude, signed distance fields) and every texture is baked
// from patterns; there is no asset file.
import {
    BufferGeometry, BufferAttribute, DoubleSide, Group, InstancedMesh, Matrix4, Mesh, MeshStandardMaterial, PlaneGeometry, Quaternion, RingGeometry, Vector3,
    CylinderGeometry, BoxGeometry, SphereGeometry, Color, bakeTexture, extrude, lathe, mergeGeometries, noise, patterns, sdf, sdfToGeometry, Random, DataTexture,
} from "nova";
import { TERRAIN_HALF, WORLD_RADIUS, type Prop, type World } from "./world";

type RGB = [number, number, number];
const mix = (a: RGB, b: RGB, t: number): RGB => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const clamp01 = (v: number): number => Math.max(0, Math.min(1, v));
const smooth = (a: number, b: number, x: number): number => { const t = clamp01((x - a) / (b - a)); return t * t * (3 - 2 * t); };

export interface Scenery {
    group: Group;
    /** Mesh of the ground, for the shadow and the camera. */
    terrain: Mesh;
    dispose(): void;
}

/** The ground: a height field mesh over the whole island and its cliffs, with one baked albedo texture. */
function buildTerrain(world: World): Mesh {
    const SEG = 184, N = SEG + 1, size = TERRAIN_HALF * 2;
    const geometry = new PlaneGeometry(size, size, SEG, SEG);
    const pos = geometry.getAttribute("position")!.array as Float32Array;
    const heights = new Float32Array(N * N);
    for (let i = 0; i < N * N; i++) {
        const h = world.height(pos[i * 3]!, -pos[i * 3 + 1]!);
        pos[i * 3 + 2] = h;
        heights[i] = h;
    }
    geometry.computeVertexNormals();
    // vertex (i, j): plane x = -HALF + i * 1 m, plane y = HALF - j * 1 m (rows go down), world z = -y
    const heightAtGrid = (x: number, z: number): number => {
        const fx = (x + TERRAIN_HALF) / 1, fj = (TERRAIN_HALF + z) / 1;   // world z = -plane y  =>  j = (HALF - planeY) = HALF + z
        const i0 = Math.max(0, Math.min(N - 2, Math.floor(fx))), j0 = Math.max(0, Math.min(N - 2, Math.floor(fj)));
        const tx = clamp01(fx - i0), tz = clamp01(fj - j0);
        const a = heights[j0 * N + i0]!, b = heights[j0 * N + i0 + 1]!, c = heights[(j0 + 1) * N + i0]!, d = heights[(j0 + 1) * N + i0 + 1]!;
        return (a * (1 - tx) + b * tx) * (1 - tz) + (c * (1 - tx) + d * tx) * tz;
    };
    const seed = world.seed & 0xffff;
    const sites = [world.spawn, world.extraction, ...world.shards];
    const radii = [7, 9, ...world.shards.map(() => 7)];
    const grassA: RGB = [0.24, 0.40, 0.22], grassB: RGB = [0.42, 0.46, 0.22], dirt: RGB = [0.40, 0.30, 0.21], rock: RGB = [0.40, 0.40, 0.44], flag: RGB = [0.50, 0.50, 0.54], moss: RGB = [0.14, 0.30, 0.22];
    const TEX = 1024;
    const texture = bakeTexture(TEX, TEX, (u, v) => {
        const x = (u - 0.5) * size, z = (v - 0.5) * size;   // v runs down the plane image: plane y = HALF - v * size, world z = -y => z = v*size - HALF
        const wz = TERRAIN_HALF - v * size;
        void z;
        const r = Math.hypot(x, wz);
        const e = 0.7;
        const dx = (heightAtGrid(x + e, wz) - heightAtGrid(x - e, wz)) / (2 * e), dz = (heightAtGrid(x, wz + e) - heightAtGrid(x, wz - e)) / (2 * e);
        const slope = 1 - 1 / Math.hypot(dx, 1, dz);
        const patch = noise.fbm2(x * 0.045, wz * 0.045, { seed: seed + 5, octaves: 3 }) * 0.5 + 0.5;
        const fine = noise.perlin2(x * 2.4, wz * 2.4, seed + 9);
        const fine2 = noise.perlin2(x * 7.5, wz * 7.5, seed + 13);
        let c = mix(mix(grassA, grassB, smooth(0.35, 0.7, patch)), moss, smooth(0.62, 0.9, 1 - patch) * 0.6);
        c = mix(c, dirt, smooth(0.07, 0.2, slope) + 0.5 * smooth(0.72, 0.9, noise.perlin2(x * 0.09, wz * 0.09, seed + 21) * 0.5 + 0.5));
        c = mix(c, rock, smooth(0.2, 0.34, slope));
        // flagstones where the ruins stand
        for (let k = 0; k < sites.length; k++) {
            const s = sites[k]!, d = Math.hypot(x - s.x, wz - s.z), rad = radii[k]!;
            if (d > rad + 1) continue;
            const w = noise.worley2(x * 0.55, wz * 0.55, seed + k);
            const crack = smooth(0.0, 0.09, w.f2 - w.f1);
            const stone = mix(flag, [flag[0] * 0.55, flag[1] * 0.55, flag[2] * 0.58], 1 - crack);
            const t = (1 - smooth(rad * 0.45, rad, d)) * (0.55 + 0.45 * clamp01(0.5 + fine2));
            c = mix(c, stone, clamp01(t));
        }
        const shade = 1 + fine * 0.09 + fine2 * 0.06;
        // beyond the island the ground falls into the dark
        const edge = smooth(WORLD_RADIUS - 2, WORLD_RADIUS + 10, r);
        c = mix(c, [0.09, 0.1, 0.14], edge);
        return [c[0] * shade, c[1] * shade, c[2] * shade];
    }, { wrap: "clamp" });
    const material = new MeshStandardMaterial({ map: texture, roughness: 0.95, metalness: 0 });
    const mesh = new Mesh(geometry, material);
    mesh.rotation.x = -Math.PI / 2;
    mesh.receiveShadow = true;
    mesh.name = "terrain";
    return mesh;
}

function stoneMaterial(seed: number, tint?: RGB, roughness = 0.9): MeshStandardMaterial {
    return new MeshStandardMaterial({ map: bakeTexture(256, 256, (u, v) => patterns.stone(u, v, tint ? { seed, light: tint, dark: [tint[0] * 0.55, tint[1] * 0.55, tint[2] * 0.58] } : { seed })), roughness });
}

function place(mesh: InstancedMesh, list: readonly Prop[], fn: (p: Prop, m: Matrix4, q: Quaternion, s: Vector3, pos: Vector3) => void): void {
    const m = new Matrix4(), q = new Quaternion(), s = new Vector3(), pos = new Vector3();
    list.forEach((p, i) => { fn(p, m, q, s, pos); mesh.setMatrixAt(i, m); });
    mesh.instanceMatrixNeedsUpdate = true;
}
const UP = new Vector3(0, 1, 0);

/** A tuft of grass: five bent blades. */
function grassGeometry(): BufferGeometry {
    const rng = new Random(5);
    const positions: number[] = [], uvs: number[] = [], normals: number[] = [];
    for (let b = 0; b < 5; b++) {
        const a = rng.next() * Math.PI * 2, h = 0.45 + rng.next() * 0.45, w = 0.045 + rng.next() * 0.03, lean = 0.1 + rng.next() * 0.25;
        const ox = Math.cos(a) * 0.12 * rng.next(), oz = Math.sin(a) * 0.12 * rng.next();
        const dx = Math.cos(a + 1.57), dz = Math.sin(a + 1.57);
        const tip = [ox + Math.cos(a) * lean * h, h, oz + Math.sin(a) * lean * h];
        const mid = [ox + Math.cos(a) * lean * h * 0.3, h * 0.55, oz + Math.sin(a) * lean * h * 0.3];
        const tri = [
            [ox - dx * w, 0, oz - dz * w], [ox + dx * w, 0, oz + dz * w], [mid[0]! - dx * w * 0.6, mid[1]!, mid[2]! - dz * w * 0.6],
            [ox + dx * w, 0, oz + dz * w], [mid[0]! + dx * w * 0.6, mid[1]!, mid[2]! + dz * w * 0.6], [mid[0]! - dx * w * 0.6, mid[1]!, mid[2]! - dz * w * 0.6],
            [mid[0]! - dx * w * 0.6, mid[1]!, mid[2]! - dz * w * 0.6], [mid[0]! + dx * w * 0.6, mid[1]!, mid[2]! + dz * w * 0.6], tip,
        ];
        for (const p of tri) { positions.push(p[0]!, p[1]!, p[2]!); normals.push(0, 1, 0); uvs.push(0, p[1]! / h); }
    }
    const g = new BufferGeometry();
    g.setAttribute("position", new BufferAttribute(new Float32Array(positions), 3));
    g.setAttribute("normal", new BufferAttribute(new Float32Array(normals), 3));
    g.setAttribute("uv", new BufferAttribute(new Float32Array(uvs), 2));
    return g;
}

/** Everything that stands in the level and does not move. */
export function buildScenery(world: World): Scenery {
    const group = new Group();
    const disposables: { dispose(): void }[] = [];
    const add = <T extends { dispose(): void }>(o: T): T => { disposables.push(o); return o; };
    const rng = new Random(world.seed * 31 + 7);

    const terrain = buildTerrain(world);
    group.add(terrain);
    add(terrain.geometry);

    // a sea of mist far below the cliffs
    const mist = new Mesh(new PlaneGeometry(3000, 3000), new MeshStandardMaterial({ color: new Color(0.08, 0.1, 0.16), roughness: 1, emissive: new Color(0.05, 0.07, 0.12), emissiveIntensity: 0.6 }));
    mist.rotation.x = -Math.PI / 2;
    mist.position.y = -16;
    group.add(mist);

    // ---- trees
    const bark = new MeshStandardMaterial({ color: new Color(0.16, 0.11, 0.08), roughness: 0.95 });
    const pineLeaves = new MeshStandardMaterial({ color: new Color(0.07, 0.2, 0.15), roughness: 0.85 });
    const broadLeaves = new MeshStandardMaterial({ color: new Color(0.2, 0.3, 0.1), roughness: 0.8 });
    const trunkGeo = lathe([[0.36, 0], [0.26, 2.0], [0.17, 4.6]], 7);
    const pineGeo = mergeGeometries([lathe([[2.1, 1.4], [0, 4.8]], 9), lathe([[1.7, 3.0], [0, 6.6]], 9), lathe([[1.25, 4.9], [0, 8.6]], 9)]);
    const canopyShape = sdf.displace(
        sdf.smoothUnion(sdf.smoothUnion(sdf.translate(sdf.sphere(1.8), 0, 4.8, 0), sdf.translate(sdf.sphere(1.35), 1.2, 4.1, 0.5), 0.8), sdf.translate(sdf.sphere(1.25), -1.0, 3.9, -0.7), 0.8),
        (x, y, z) => noise.perlin3(x * 1.3, y * 1.3, z * 1.3, world.seed & 0xff) * 0.3);
    const broadGeo = sdfToGeometry(canopyShape, { min: [-3.8, 1.5, -3.8], max: [3.8, 7.5, 3.8], resolution: 28 });
    add(trunkGeo); add(pineGeo); add(broadGeo);
    for (const variant of [0, 1]) {
        const list = world.trees.filter((t) => t.variant === variant);
        if (list.length === 0) continue;
        const trunks = new InstancedMesh(trunkGeo, bark, list.length), leaves = new InstancedMesh(variant === 0 ? pineGeo : broadGeo, variant === 0 ? pineLeaves : broadLeaves, list.length);
        const fn = (p: Prop, m: Matrix4, q: Quaternion, s: Vector3, pos: Vector3): void => {
            q.setFromAxisAngle(UP, p.yaw);
            s.set(p.scale * 0.8, p.scale * 0.62, p.scale * 0.8);
            pos.set(p.x, p.y - 0.15, p.z);
            m.compose(pos, q, s);
        };
        place(trunks, list, fn);
        place(leaves, list, fn);
        for (const mesh of [trunks, leaves]) { mesh.castShadow = true; mesh.receiveShadow = true; group.add(mesh); }
    }

    // ---- rocks
    const rockMat = stoneMaterial(3, [0.34, 0.34, 0.37], 0.92);
    for (let variant = 0; variant < 3; variant++) {
        const list = world.rocks.filter((r) => r.variant === variant);
        if (list.length === 0) continue;
        const shape = sdf.displace(
            sdf.smoothUnion(sdf.sphere(1.0), sdf.translate(sdf.ellipsoid(0.7, 0.6, 0.8), 0.55 * (variant - 1), 0.1, 0.5), 0.35),
            (x, y, z) => noise.perlin3(x * 2.1, y * 2.1, z * 2.1, variant * 17 + 3) * 0.22 + noise.perlin3(x * 5, y * 5, z * 5, variant) * 0.05);
        const geo = add(sdfToGeometry(shape, { min: [-2.2, -1.8, -2.2], max: [2.2, 1.8, 2.2], resolution: 26 }));
        const mesh = new InstancedMesh(geo, rockMat, list.length);
        place(mesh, list, (p, m, q, s, pos) => {
            q.setFromAxisAngle(UP, p.yaw);
            s.set(0.7 * p.scale, 0.55 * p.scale, 0.7 * p.scale);
            pos.set(p.x, p.y + 0.15 * p.scale, p.z);
            m.compose(pos, q, s);
        });
        mesh.castShadow = mesh.receiveShadow = true;
        group.add(mesh);
    }

    // ---- ruins: pillars, broken walls, pedestals
    const ruinStone = stoneMaterial(8, [0.52, 0.5, 0.48], 0.85);
    const pillarGeo = lathe([[0.95, 0], [0.95, 0.25], [0.7, 0.38], [0.52, 0.55], [0.48, 3.35], [0.6, 3.5], [0.6, 3.82], [0, 3.82]], 14);
    {
        // break the top off at a slant
        const p = pillarGeo.getAttribute("position")!.array as Float32Array;
        for (let i = 0; i < p.length / 3; i++) if (p[i * 3 + 1]! > 3.8) p[i * 3 + 1] = p[i * 3 + 1]! - 0.5 * (1 + p[i * 3]! / 0.6) - 0.15 * noise.perlin2(p[i * 3]! * 4, p[i * 3 + 2]! * 4, 3);
        pillarGeo.computeVertexNormals();
    }
    add(pillarGeo);
    const pillars = new InstancedMesh(pillarGeo, ruinStone, world.pillars.length);
    place(pillars, world.pillars, (p, m, q, s, pos) => {
        q.setFromAxisAngle(UP, p.yaw);
        const gate = p.variant === 3;
        s.set(gate ? 1.5 : 1, p.scale / 3.8, gate ? 1.5 : 1);
        pos.set(p.x, p.y - 0.1, p.z);
        m.compose(pos, q, s);
    });
    pillars.castShadow = pillars.receiveShadow = true;
    group.add(pillars);

    const wallOutline: [number, number][] = [[-2.4, 0], [2.4, 0], [2.4, 1.1], [1.5, 1.45], [0.6, 0.95], [-0.4, 1.6], [-1.3, 1.2], [-2.4, 1.6]];
    const wallGeo = add(extrude(wallOutline, 0.8).translate(0, 0, -0.4));
    const walls = new InstancedMesh(wallGeo, ruinStone, Math.max(1, world.walls.length));
    walls.count = world.walls.length;
    {
        const m = new Matrix4(), q = new Quaternion(), s = new Vector3(), pos = new Vector3();
        world.walls.forEach((w, i) => {
            q.setFromAxisAngle(UP, w.yaw);
            s.set(w.length / 4.8, w.height / 1.6, 1);
            pos.set(w.x, w.y - 0.1, w.z);
            m.compose(pos, q, s);
            walls.setMatrixAt(i, m);
        });
        walls.instanceMatrixNeedsUpdate = true;
    }
    walls.castShadow = walls.receiveShadow = true;
    group.add(walls);

    // pedestals under the shards
    const pedestalGeo = add(lathe([[1.45, 0], [1.45, 0.3], [1.1, 0.42], [0.85, 0.95], [0.95, 1.05], [0.0, 1.05]], 20));
    for (const s of world.shards) {
        const ped = new Mesh(pedestalGeo, ruinStone);
        ped.position.set(s.x, s.y - 0.05, s.z);
        ped.castShadow = ped.receiveShadow = true;
        group.add(ped);
    }
    // the lintel of the gate
    {
        const g = world.extraction;
        const a = Math.atan2(world.pillars.find((p) => p.variant === 3)!.z - g.z, world.pillars.find((p) => p.variant === 3)!.x - g.x);
        // two broken stubs, one on each pillar: a complete lintel would hide the player from the camera
        const stubGeo = new BoxGeometry(3.4, 0.9, 1.3);
        add(stubGeo);
        for (const side of [-1, 1]) {
            const stub = new Mesh(stubGeo, ruinStone);
            stub.position.set(g.x + Math.cos(a) * 3.1 * side, g.y + 3.6, g.z + Math.sin(a) * 3.1 * side);
            stub.rotation.y = -a;
            stub.rotation.z = 0.05 * side;
            stub.castShadow = stub.receiveShadow = true;
            group.add(stub);
        }
    }

    // ---- small things: grass tufts and glow mushrooms
    const grassMat = new MeshStandardMaterial({ color: new Color(0.2, 0.34, 0.1), roughness: 0.85, side: DoubleSide });
    const grassGeo = add(grassGeometry());
    const tufts: Prop[] = [];
    for (let i = 0; i < 9000 && tufts.length < 4200; i++) {
        const a = rng.next() * Math.PI * 2, d = Math.sqrt(rng.next()) * (WORLD_RADIUS - 4);
        const x = Math.cos(a) * d, z = Math.sin(a) * d;
        if (world.slope(x, z) > 0.16) continue;
        if (noise.fbm2(x * 0.06, z * 0.06, { seed: world.seed & 0xff, octaves: 2 }) < -0.15) continue;
        let onStone = false;
        for (const s of [world.spawn, world.extraction, ...world.shards]) if (Math.hypot(x - s.x, z - s.z) < 5.5) onStone = true;
        if (onStone) continue;
        tufts.push({ x, y: world.height(x, z), z, yaw: rng.next() * 6.28, scale: 0.8 + rng.next() * 0.9, variant: 0 });
    }
    const grass = new InstancedMesh(grassGeo, grassMat, tufts.length);
    place(grass, tufts, (p, m, q, s, pos) => { q.setFromAxisAngle(UP, p.yaw); s.set(p.scale * 0.6, p.scale * 0.55, p.scale * 0.6); pos.set(p.x, p.y - 0.02, p.z); m.compose(pos, q, s); });
    grass.traced = false;
    group.add(grass);

    const shroomMat = new MeshStandardMaterial({ color: new Color(0.1, 0.2, 0.25), emissive: new Color(0.2, 0.9, 1.0), emissiveIntensity: 4, roughness: 0.5 });
    const shroomGeo = add(mergeGeometries([new SphereGeometry(0.13, 8, 4).scale(1, 0.55, 1).translate(0, 0.28, 0), new CylinderGeometry(0.035, 0.05, 0.28, 6).translate(0, 0.14, 0)]));
    const shrooms: Prop[] = [];
    for (const t of world.trees) {
        if (rng.next() < 0.45) {
            const a = rng.next() * 6.28, d = 0.9 + rng.next() * 1.2;
            const x = t.x + Math.cos(a) * d, z = t.z + Math.sin(a) * d;
            shrooms.push({ x, y: world.height(x, z), z, yaw: 0, scale: 0.7 + rng.next() * 0.9, variant: 0 });
        }
    }
    if (shrooms.length > 0) {
        const mesh = new InstancedMesh(shroomGeo, shroomMat, shrooms.length);
        place(mesh, shrooms, (p, m, q, s, pos) => { q.setFromAxisAngle(UP, p.yaw); s.set(p.scale, p.scale, p.scale); pos.set(p.x, p.y, p.z); m.compose(pos, q, s); });
        mesh.traced = false;
        group.add(mesh);
    }

    void RingGeometry; void DataTexture;
    return {
        group, terrain,
        dispose(): void { for (const d of disposables) d.dispose(); },
    };
}
