// Level generation: everything about a level comes from one integer seed (same seed, same level). The result is plain data:
// a height field, circular obstacles for the rules (collision, bolts), the shard sites and the extraction gate, and
// placement lists for the scenery (trees, rocks, ruins). Nothing here touches the GPU, so tests and `nova sim` use it too.
import { Random, noise, poissonDisk } from "nova";

/** Radius (m) of the playable island. The terrain mesh reaches further and falls away into the dark. */
export const WORLD_RADIUS = 62;
/** Half size (m) of the terrain mesh. */
export const TERRAIN_HALF = 92;
export const SHARD_COUNT = 10;

export type ObstacleKind = "pillar" | "rock" | "tree" | "wall" | "pedestal" | "gate";

/** A circle on the ground that blocks walking; `tall` ones also stop bolts. */
export interface Obstacle { x: number; z: number; r: number; tall: boolean; kind: ObstacleKind }

export interface Site { x: number; z: number; y: number }

export interface Prop { x: number; y: number; z: number; yaw: number; scale: number; variant: number }

export interface WallPiece { x: number; y: number; z: number; yaw: number; length: number; height: number }

export interface World {
    seed: number;
    /** Ground height in metres at (x, z). */
    height(x: number, z: number): number;
    /** Slope 0 (flat) .. 1 (vertical). */
    slope(x: number, z: number): number;
    obstacles: Obstacle[];
    shards: Site[];
    spawn: Site;
    extraction: Site;
    trees: Prop[];
    rocks: Prop[];
    pillars: Prop[];
    walls: WallPiece[];
    /** Walks the obstacles that may touch a circle at (x, z) with radius r. */
    near(x: number, z: number, r: number, visit: (o: Obstacle) => void): void;
    /** Short text that changes whenever the level changes (tests compare it). */
    signature(): string;
}

const CELL = 8;
const smooth = (a: number, b: number, x: number): number => {
    const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
    return t * t * (3 - 2 * t);
};

/** Mixes the seed so that neighbouring seeds give unrelated levels. */
function mixSeed(seed: number, salt: number): number {
    let h = (Math.imul(seed | 0, 0x9e3779b1) ^ Math.imul(salt, 0x85ebca6b)) >>> 0;
    h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d) >>> 0;
    return (h ^ (h >>> 12)) >>> 0;
}

export function generateWorld(seed: number): World {
    const rng = new Random(mixSeed(seed, 1));
    const nseed = mixSeed(seed, 2) & 0xffff;

    // ---- the raw landscape
    const raw = (x: number, z: number): number => {
        const r = Math.hypot(x, z);
        const hills = noise.fbm2(x * 0.016, z * 0.016, { seed: nseed, octaves: 4 }) * 3.4 + (noise.ridged2(x * 0.04, z * 0.04, { seed: nseed + 7, octaves: 3 }) - 0.45) * 1.4;
        const rim = smooth(WORLD_RADIUS - 22, WORLD_RADIUS - 4, r) * (3.2 + 2.2 * noise.perlin2(x * 0.05, z * 0.05, nseed + 3));
        const cliff = smooth(WORLD_RADIUS - 1, WORLD_RADIUS + 14, r) * -26;
        return hills * (1 - 0.5 * smooth(WORLD_RADIUS - 20, WORLD_RADIUS - 6, r)) + rim + cliff;
    };

    // ---- sites: the start on one side, the extraction gate on the other, the shards in between
    const a0 = rng.next() * Math.PI * 2;
    const sx = Math.cos(a0) * 44, sz = Math.sin(a0) * 44;
    const ex = -Math.cos(a0) * 44, ez = -Math.sin(a0) * 44;
    const candidates: [number, number][] = [];
    for (const spacing of [26, 22, 19, 16]) {
        candidates.length = 0;
        for (const [px, pz] of poissonDisk(112, 112, spacing, mixSeed(seed, 3))) {
            const x = px - 56, z = pz - 56;
            const r = Math.hypot(x, z);
            if (r > 48 || Math.hypot(x - sx, z - sz) < 16 || Math.hypot(x - ex, z - ez) < 16) continue;
            candidates.push([x, z]);
        }
        if (candidates.length >= SHARD_COUNT) break;
    }
    // shuffle (deterministic) and keep SHARD_COUNT
    for (let i = candidates.length - 1; i > 0; i--) {
        const j = rng.int(0, i);
        [candidates[i], candidates[j]] = [candidates[j]!, candidates[i]!];
    }
    const chosen = candidates.slice(0, SHARD_COUNT);
    // if the level is small (should not happen) fill up with points on a ring so a level always has SHARD_COUNT shards
    for (let i = chosen.length; i < SHARD_COUNT; i++) {
        const a = a0 + ((i + 1) / (SHARD_COUNT + 1)) * Math.PI * 2;
        chosen.push([Math.cos(a) * 30, Math.sin(a) * 30]);
    }

    const plates: { x: number; z: number; h: number; r: number }[] = [];
    const plate = (x: number, z: number, r: number): Site => {
        const h = raw(x, z);
        plates.push({ x, z, h, r });
        return { x, z, y: h };
    };
    const spawn = plate(sx, sz, 7);
    const extraction = plate(ex, ez, 9);
    const shards = chosen.map(([x, z]) => plate(x, z, 7));

    const height = (x: number, z: number): number => {
        let h = raw(x, z);
        for (const p of plates) {
            const d = Math.hypot(x - p.x, z - p.z);
            if (d < p.r + 9) h += (p.h - h) * (1 - smooth(p.r, p.r + 9, d));
        }
        return h;
    };
    const slope = (x: number, z: number): number => {
        const e = 0.6;
        const dx = (height(x + e, z) - height(x - e, z)) / (2 * e), dz = (height(x, z + e) - height(x, z - e)) / (2 * e);
        return 1 - 1 / Math.hypot(dx, 1, dz);
    };

    // ---- obstacles and scenery
    const obstacles: Obstacle[] = [];
    const pillars: Prop[] = [];
    const walls: WallPiece[] = [];
    const rocks: Prop[] = [];
    const trees: Prop[] = [];

    const addWall = (x: number, z: number, yaw: number, length: number, h: number): void => {
        walls.push({ x, y: height(x, z), z, yaw, length, height: h });
        // a wall is a chain of circles along its length
        const n = Math.max(1, Math.round(length / 1.3));
        for (let i = 0; i < n; i++) {
            const t = ((i + 0.5) / n - 0.5) * length;
            obstacles.push({ x: x + Math.cos(yaw) * t, z: z - Math.sin(yaw) * t, r: 0.75, tall: true, kind: "wall" });
        }
    };

    for (const s of shards) {
        // a broken ring of pillars with two gaps, two wall pieces and a pedestal in the middle
        const count = 8, gapA = rng.int(0, count - 1), gapB = (gapA + 4) % count, base = rng.next() * Math.PI * 2;
        for (let i = 0; i < count; i++) {
            const a = base + (i / count) * Math.PI * 2;
            const px = s.x + Math.cos(a) * 6.2, pz = s.z + Math.sin(a) * 6.2;
            if (i === gapA || i === gapB) continue;
            if (i === (gapA + 2) % count || i === (gapB + 2) % count) {
                addWall(px, pz, a + Math.PI / 2, 4.6, 2.2 + rng.next() * 1.2);
                continue;
            }
            const h = 2.4 + rng.next() * 3.4;
            pillars.push({ x: px, y: height(px, pz), z: pz, yaw: rng.next() * 6.28, scale: h, variant: rng.int(0, 2) });
            obstacles.push({ x: px, z: pz, r: 0.8, tall: true, kind: "pillar" });
        }
        obstacles.push({ x: s.x, z: s.z, r: 1.1, tall: true, kind: "pedestal" });
    }
    // the gate the player must reach: two big pillars and the pedestal ring
    for (const side of [-1, 1]) {
        const gx = extraction.x + Math.cos(a0 + Math.PI / 2) * 4.6 * side, gz = extraction.z + Math.sin(a0 + Math.PI / 2) * 4.6 * side;
        pillars.push({ x: gx, y: height(gx, gz), z: gz, yaw: 0, scale: 3.8, variant: 3 });
        obstacles.push({ x: gx, z: gz, r: 1.0, tall: true, kind: "gate" });
    }
    // a small ruin at the start so the first view is not empty
    for (let i = 0; i < 3; i++) {
        const a = a0 + Math.PI + (i - 1) * 0.55;
        const px = spawn.x + Math.cos(a) * 7.5, pz = spawn.z + Math.sin(a) * 7.5;
        pillars.push({ x: px, y: height(px, pz), z: pz, yaw: i, scale: 2.6 + i * 0.8, variant: i % 3 });
        obstacles.push({ x: px, z: pz, r: 0.8, tall: true, kind: "pillar" });
    }

    const exclude: [number, number, number][] = [[spawn.x, spawn.z, 8], [extraction.x, extraction.z, 11], ...shards.map((s): [number, number, number] => [s.x, s.z, 9.5])];
    const spots = scatter2(height, slope, exclude, mixSeed(seed, 4), nseed);
    for (const p of spots) {
        if (p.rule === "rock") {
            rocks.push({ x: p.x, y: p.y, z: p.z, yaw: p.yaw, scale: p.scale, variant: p.variant });
            const r = 0.55 * p.scale * 1.3;
            obstacles.push({ x: p.x, z: p.z, r, tall: r > 1.15, kind: "rock" });
        } else {
            trees.push({ x: p.x, y: p.y, z: p.z, yaw: p.yaw, scale: p.scale, variant: p.variant });
            obstacles.push({ x: p.x, z: p.z, r: 0.42 * p.scale, tall: true, kind: "tree" });
        }
    }

    // ---- spatial hash of the obstacles
    const grid = new Map<number, Obstacle[]>();
    const key = (cx: number, cz: number): number => (cx + 64) * 256 + (cz + 64);
    for (const o of obstacles) {
        const c0x = Math.floor((o.x - o.r) / CELL), c1x = Math.floor((o.x + o.r) / CELL);
        const c0z = Math.floor((o.z - o.r) / CELL), c1z = Math.floor((o.z + o.r) / CELL);
        for (let cx = c0x; cx <= c1x; cx++) for (let cz = c0z; cz <= c1z; cz++) {
            const k = key(cx, cz);
            const list = grid.get(k);
            if (list) list.push(o); else grid.set(k, [o]);
        }
    }
    const near = (x: number, z: number, r: number, visit: (o: Obstacle) => void): void => {
        const c0x = Math.floor((x - r) / CELL), c1x = Math.floor((x + r) / CELL);
        const c0z = Math.floor((z - r) / CELL), c1z = Math.floor((z + r) / CELL);
        for (let cx = c0x; cx <= c1x; cx++) for (let cz = c0z; cz <= c1z; cz++) {
            const list = grid.get(key(cx, cz));
            if (list) for (const o of list) visit(o);
        }
    };

    const signature = (): string => {
        let h = 2166136261;
        const add = (v: number): void => { h = Math.imul(h ^ Math.round(v * 100), 16777619) >>> 0; };
        for (const s of shards) { add(s.x); add(s.z); }
        add(spawn.x); add(extraction.x);
        for (const o of obstacles) { add(o.x); add(o.z); add(o.r); }
        for (let i = 0; i < 20; i++) add(height(i * 5 - 50, i * 3 - 30));
        return `${obstacles.length}:${h.toString(16)}`;
    };

    return { seed, height, slope, obstacles, shards, spawn, extraction, trees, rocks, pillars, walls, near, signature };
}

interface Spot { rule: "tree" | "rock"; x: number; y: number; z: number; yaw: number; scale: number; variant: number }

/** Trees in groves and rocks, placed with Poisson disk sampling and rules on the height field. */
function scatter2(
    height: (x: number, z: number) => number, slope: (x: number, z: number) => number, exclude: readonly [number, number, number][], seed: number, nseed: number,
): Spot[] {
    const rng = new Random(seed ^ 0x5bd1e995);
    const out: Spot[] = [];
    for (const [px, pz] of poissonDisk(2 * (WORLD_RADIUS - 3), 2 * (WORLD_RADIUS - 3), 5.2, seed)) {
        const x = px - (WORLD_RADIUS - 3), z = pz - (WORLD_RADIUS - 3);
        const r = Math.hypot(x, z);
        if (r > WORLD_RADIUS - 3) continue;
        let blocked = false;
        for (const [cx, cz, cr] of exclude) if (Math.hypot(x - cx, z - cz) < cr) { blocked = true; break; }
        if (blocked) continue;
        const sl = slope(x, z);
        if (sl > 0.12) continue;
        const grove = noise.fbm2(x * 0.035, z * 0.035, { seed: nseed + 11, octaves: 3 }) * 0.5 + 0.5;
        const roll = rng.next();
        const y = height(x, z);
        if (roll < 0.15 + 0.5 * grove * grove && rng.next() < 0.75) {
            out.push({ rule: "tree", x, y, z, yaw: rng.next() * 6.28, scale: 0.8 + rng.next() * 0.9, variant: rng.int(0, 1) });
        } else if (rng.next() < 0.28) {
            out.push({ rule: "rock", x, y, z, yaw: rng.next() * 6.28, scale: 0.7 + rng.next() * 1.5, variant: rng.int(0, 2) });
        }
    }
    return out;
}
