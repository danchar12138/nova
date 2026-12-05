// The level of example 20 as raw triangles: a 40 x 40 m floor and a 3 m high wall across the middle with a 2 m door.
import type { TriangleSoup } from "nova";

/** Appends the 12 triangles of an axis-aligned box (counter-clockwise seen from outside). */
export function addBox(soup: TriangleSoup, min: [number, number, number], max: [number, number, number]): void {
    const [x0, y0, z0] = min;
    const [x1, y1, z1] = max;
    const base = soup.vertices.length / 3;
    soup.vertices.push(x0, y0, z0, x1, y0, z0, x1, y1, z0, x0, y1, z0, x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1);
    const quads = [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [3, 7, 6, 2], [0, 4, 7, 3], [1, 2, 6, 5]];
    for (const [a, b, c, d] of quads) soup.indices.push(base + a!, base + b!, base + c!, base + a!, base + c!, base + d!);
}

/** The level; `doorOpen` leaves a gap in the wall at x = -1..1. */
export function level(doorOpen: boolean): TriangleSoup {
    const soup: TriangleSoup = { vertices: [], indices: [] };
    addBox(soup, [-20, -1, -20], [20, 0, 20]);
    if (doorOpen) {
        addBox(soup, [-20, 0, -0.5], [-1, 3, 0.5]);
        addBox(soup, [1, 0, -0.5], [20, 3, 0.5]);
    } else {
        addBox(soup, [-20, 0, -0.5], [20, 3, 0.5]);
    }
    return soup;
}
