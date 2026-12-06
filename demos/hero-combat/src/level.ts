// The arena as plain data: the same lists build the physics bodies, the navigation mesh and (in scene.ts) the meshes, so they always agree.
// Everything is axis aligned boxes or upright cylinders; x is east, z is south, the floor top is y = 0.
import type { TriangleSoup } from "nova";

export type V3 = [number, number, number];

/** Physics layers: the hero capsule has its own so that rays for sound and camera can ignore it. */
export const LAYER_WORLD = 0;
export const LAYER_HERO = 1;
export const LAYER_STATIC = 3;
/** Rays for sound occlusion and the camera only see the fixed architecture (walls, columns), not debris and not the characters. */
export const STATIC_MASK = 1 << LAYER_STATIC;

export const ARENA_HALF = 21;

export interface Slab { min: V3; max: V3 }
export interface Column { x: number; z: number; radius: number; height: number }

/** Floor and the four perimeter walls (physics + nav + visual). */
export const SLABS: Slab[] = [
    { min: [-ARENA_HALF - 1, -1, -ARENA_HALF - 1], max: [ARENA_HALF + 1, 0, ARENA_HALF + 1] },
    { min: [-ARENA_HALF - 1, 0, -ARENA_HALF - 1], max: [ARENA_HALF + 1, 5, -ARENA_HALF] },
    { min: [-ARENA_HALF - 1, 0, ARENA_HALF], max: [ARENA_HALF + 1, 5, ARENA_HALF + 1] },
    { min: [-ARENA_HALF - 1, 0, -ARENA_HALF], max: [-ARENA_HALF, 5, ARENA_HALF] },
    { min: [ARENA_HALF, 0, -ARENA_HALF], max: [ARENA_HALF + 1, 5, ARENA_HALF] },
];

/** The colonnade along the walls: five columns on each long side, three on the short ones (corners left open). */
export const COLUMNS: Column[] = [];
for (const z of [-15, -7.5, 0, 7.5, 15]) {
    COLUMNS.push({ x: -17, z, radius: 0.6, height: 6 }, { x: 17, z, radius: 0.6, height: 6 });
}
for (const x of [-7.5, 0, 7.5]) {
    COLUMNS.push({ x, z: -17, radius: 0.6, height: 6 }, { x, z: 17, radius: 0.6, height: 6 });
}

/** Braziers (fire, light, sound) at fixed places. */
export const BRAZIERS: V3[] = [[-10, 0, -10], [10, 0, -10], [-10, 0, 10], [10, 0, 10]];

export type PropKind = "crate" | "pillar" | "wall";
export interface PropSpec {
    kind: PropKind;
    position: V3;
    /** Half extents of the box (metres). */
    half: V3;
    /** Hits of a heavy attack (or equivalent enemy hits) it takes to break. */
    toughness: number;
    pieces: number;
    seed: number;
}

const crate = (x: number, z: number, seed: number): PropSpec => ({ kind: "crate", position: [x, 0.45, z], half: [0.45, 0.45, 0.45], toughness: 1, pieces: 16, seed });
const pillar = (x: number, z: number, seed: number): PropSpec => ({ kind: "pillar", position: [x, 1.3, z], half: [0.42, 1.3, 0.42], toughness: 2, pieces: 22, seed });
const wall = (x: number, z: number, seed: number, quarter = false): PropSpec => ({
    kind: "wall", position: [x, 0.8, z], half: quarter ? [0.25, 0.8, 1.5] : [1.5, 0.8, 0.25], toughness: 2, pieces: 26, seed,
});

/** Things that can be broken. The hero starts near (0, 11) and the enemies come from the north, so these sit in between. */
export const PROPS: PropSpec[] = [
    crate(-4.5, 5.5, 1), crate(-3.6, 6.4, 2), crate(5, 4.5, 3), crate(6.2, 5.2, 4), crate(13.5, 13, 5), crate(-13.5, 12.5, 6),
    crate(0.5, -3, 7), crate(-8.5, -3.5, 8),
    pillar(-5, -1.5, 9), pillar(5.5, -2, 10), pillar(-12, 2, 11), pillar(12.5, 1.5, 12),
    wall(0, 3, 13), wall(-9, -8, 14), wall(9, -7, 15), wall(-14.5, -11, 16, true),
];

export const HERO_START: V3 = [0, 0, 12];

/** Spawn points of the enemies (index = enemy id), by kind. */
export interface EnemySpawn { kind: "grunt" | "brute" | "drone"; position: V3 }
export const ENEMY_SPAWNS: EnemySpawn[] = [
    { kind: "grunt", position: [-9, 0, -15] },
    { kind: "grunt", position: [2, 0, -17] },
    { kind: "grunt", position: [11, 0, -14] },
    { kind: "brute", position: [-14, 0, -4] },
    { kind: "brute", position: [14.5, 0, -5] },
    { kind: "drone", position: [-5, 0, -13] },
    { kind: "drone", position: [6, 0, -12] },
];

/** Waypoints the enemies patrol between until they notice the hero. */
export const PATROL: Array<[number, number]> = [[-12, -12], [0, -14], [12, -12], [13, -2], [0, -6], [-13, -2]];

/** Appends the 12 triangles of an axis aligned box (counter clockwise seen from outside). */
export function addBox(soup: TriangleSoup, min: V3, max: V3): void {
    const [x0, y0, z0] = min;
    const [x1, y1, z1] = max;
    const base = soup.vertices.length / 3;
    soup.vertices.push(x0, y0, z0, x1, y0, z0, x1, y1, z0, x0, y1, z0, x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1);
    const quads = [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [3, 7, 6, 2], [0, 4, 7, 3], [1, 2, 6, 5]];
    for (const [a, b, c, d] of quads) soup.indices.push(base + a!, base + b!, base + c!, base + a!, base + c!, base + d!);
}

/** Navigation geometry: the fixed architecture plus the props that still stand (`alive[i]`), as boxes. */
export function levelTriangles(alive: boolean[] | null = null): TriangleSoup {
    const soup: TriangleSoup = { vertices: [], indices: [] };
    for (const s of SLABS) addBox(soup, s.min, s.max);
    for (const c of COLUMNS) addBox(soup, [c.x - c.radius, 0, c.z - c.radius], [c.x + c.radius, c.height, c.z + c.radius]);
    // the brazier pedestals
    for (const b of BRAZIERS) addBox(soup, [b[0] - 0.4, 0, b[2] - 0.4], [b[0] + 0.4, 1, b[2] + 0.4]);
    PROPS.forEach((p, i) => {
        if (alive && !alive[i]) return;
        addBox(soup, [p.position[0] - p.half[0], 0, p.position[2] - p.half[2]], [p.position[0] + p.half[0], p.position[1] + p.half[1], p.position[2] + p.half[2]]);
    });
    return soup;
}
