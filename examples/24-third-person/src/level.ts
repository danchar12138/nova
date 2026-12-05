// The level as plain boxes: the same list builds the physics bodies, the navigation mesh and (in main.ts) the meshes.
import type { TriangleSoup } from "nova";

export type Box = { min: [number, number, number]; max: [number, number, number]; color: number };

/** A 40 x 40 m arena with a low wall around it and four pillars. */
export const BOXES: Box[] = [
    { min: [-20, -1, -20], max: [20, 0, 20], color: 0x6f8a6f },        // floor
    { min: [-20, 0, -20.5], max: [20, 2, -20], color: 0x8a7a66 },      // walls
    { min: [-20, 0, 20], max: [20, 2, 20.5], color: 0x8a7a66 },
    { min: [-20.5, 0, -20], max: [-20, 2, 20], color: 0x8a7a66 },
    { min: [20, 0, -20], max: [20.5, 2, 20], color: 0x8a7a66 },
    { min: [-8, 0, -8], max: [-6, 3, -6], color: 0x9a8a76 },           // pillars
    { min: [6, 0, -8], max: [8, 3, -6], color: 0x9a8a76 },
    { min: [-8, 0, 6], max: [-6, 3, 8], color: 0x9a8a76 },
    { min: [6, 0, 6], max: [8, 3, 8], color: 0x9a8a76 },
];

/** Appends the 12 triangles of an axis-aligned box (counter-clockwise seen from outside). */
export function addBox(soup: TriangleSoup, min: [number, number, number], max: [number, number, number]): void {
    const [x0, y0, z0] = min;
    const [x1, y1, z1] = max;
    const base = soup.vertices.length / 3;
    soup.vertices.push(x0, y0, z0, x1, y0, z0, x1, y1, z0, x0, y1, z0, x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1);
    const quads = [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [3, 7, 6, 2], [0, 4, 7, 3], [1, 2, 6, 5]];
    for (const [a, b, c, d] of quads) soup.indices.push(base + a!, base + b!, base + c!, base + a!, base + c!, base + d!);
}

export function levelTriangles(): TriangleSoup {
    const soup: TriangleSoup = { vertices: [], indices: [] };
    for (const b of BOXES) addBox(soup, b.min, b.max);
    return soup;
}
