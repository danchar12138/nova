// A face owns its oriented rings and face-corner data. Vertex IDs, not positions or UVs,
// define adjacency. Triangles only index the flattened rings of a single face.
import { native } from "nova-native";
import { Vector3 } from "../math/vector";
import { BufferAttribute, BufferGeometry } from "../scene/geometry";
import { area2, invalid, offsetLoop, triangulateFace } from "./polygon";
import type { XY } from "./polygon";

type Outline = readonly XY[];
interface Face {
    rings: number[][];
    normal: Vector3;
    u: Vector3;
    v: Vector3;
    uv: XY[];
    triangles: number[];
    sourceMesh: number;
    sourceFace: number;
}

function positive(value: number, face: number | null, name: string): void {
    if (!Number.isFinite(value) || value <= 0) invalid(face, `${name} must be positive and finite (metres)`);
}

function rounded(p: Vector3): Vector3 {
    return new Vector3(Math.fround(p.x), Math.fround(p.y), Math.fround(p.z));
}

function makeFace(vertices: Vector3[], rings: number[][], normal: Vector3, id: number): Face {
    const origin = vertices[rings[0][0]];
    const u = vertices[rings[0][1]].clone().sub(origin).normalize(), v = normal.clone().cross(u);
    const uv: XY[] = [];
    const local = rings.map(ring => ring.map(i => {
        const delta = vertices[i].clone().sub(origin);
        const x = delta.dot(u), y = delta.dot(v);
        if (!Number.isFinite(Math.fround(x)) || !Number.isFinite(Math.fround(y))) invalid(id, `invalid UV at vertex ${i}`);
        return uv.push([x, y]) - 1;
    }));
    const triangles = triangulateFace(uv, local, id);
    // Both consumers use float positions. Reject a lost feature before committing the edit.
    const points = rings.flat().map(i => rounded(vertices[i]));
    for (let i = 0; i < triangles.length; i += 3) {
        const a = points[triangles[i]], b = points[triangles[i + 1]], c = points[triangles[i + 2]];
        const area = b.clone().sub(a).cross(c.clone().sub(a)).dot(normal);
        if (!(area > 0 && Number.isFinite(area))) invalid(id, `triangle ${i / 3} collapses or flips at float32 precision`);
    }
    return { rings, normal, u, v, uv, triangles, sourceMesh: 0, sourceFace: id };
}

function walls(vertices: Vector3[], bottom: number[][], top: number[][], firstId: number): Face[] {
    const sides: Face[] = [];
    for (const [l, ring] of bottom.entries()) {
        for (const [i, a] of ring.entries()) {
            const j = (i + 1) % ring.length, b = ring[j], c = top[l][j], d = top[l][i];
            const normal = vertices[b].clone().sub(vertices[a]).cross(vertices[d].clone().sub(vertices[a])).normalize();
            sides.push(makeFace(vertices, [[a, b, c, d]], normal, firstId + sides.length));
        }
    }
    return sides;
}

// Clip a triangle against a half-space in the selected face's local frame. Keep contacts:
// extruding exactly up to another surface would leave coincident faces, not a union.
function clip(poly: Vector3[], distance: (p: Vector3) => number): Vector3[] {
    const result: Vector3[] = [];
    for (let i = 0; i < poly.length; i++) {
        const a = poly[i], b = poly[(i + 1) % poly.length], da = distance(a), db = distance(b);
        if (da >= 0) result.push(a);
        if ((da >= 0) !== (db >= 0)) result.push(a.clone().lerp(b, da / (da - db)));
    }
    return result;
}

// Require free space for the full straight sweep, even for a narrower chamfer. Clip against
// each cap triangle rather than a convex hull so space inside holes stays available.
function checkClearance(vertices: Vector3[], faces: Face[], id: number, height: number): void {
    const f = faces[id], origin = vertices[f.rings[0][0]];
    const points = vertices.map(p => {
        const d = p.clone().sub(origin);
        return new Vector3(d.dot(f.u), d.dot(f.v), d.dot(f.normal));
    });
    const scale = f.uv.reduce((s, [x, y]) => Math.max(s, Math.abs(x), Math.abs(y)), height);
    const eps = scale * 1e-12;
    if (points.every(p => p.z <= eps)) return;
    for (const [other, face] of faces.entries()) {
        if (other === id) continue;
        const corners = face.rings.flat().map(i => points[i]);
        if (corners.every(p => p.z <= eps) || corners.every(p => p.z > height + eps)) continue;
        for (let i = 0; i < face.triangles.length; i += 3) {
            const tri = face.triangles.slice(i, i + 3).map(k => corners[k]);
            const slab = clip(clip(tri, p => p.z), p => height + eps - p.z);
            if (slab.every(p => p.z <= eps)) continue;
            for (let j = 0; j < f.triangles.length; j += 3) {
                let poly = slab;
                for (let k = 0; k < 3 && poly.length; k++) {
                    const [x, y] = f.uv[f.triangles[j + k]], [u, v] = f.uv[f.triangles[j + (k + 1) % 3]];
                    poly = clip(poly, p => (u - x) * (p.y - y) - (v - y) * (p.x - x));
                }
                if (poly.some(p => p.z > eps)) invalid(id, `sweep obstructed by face ${other}`);
            }
        }
    }
}

/**
 * Editable polygon solid in local metres. Face 0 is the +Z cap, 1 the -Z cap, then one wall per
 * edge (outer first, then holes). Edits keep the selected face ID and append new walls, in ring
 * order. Snapshots are independent. Invalid operations throw NV-GEOMETRY-0001 without mutation.
 *
 * @example
 * import { EditableMesh, Physics } from "nova";
 * const panel = EditableMesh.extrude([[-2,-1],[2,-1],[2,1],[-2,1]], 0.3, {
 *     holes: [[[-0.5,-0.5],[0.5,-0.5],[0.5,0.5],[-0.5,0.5]]],
 * });
 * panel.bevelFace(0, 0.06, 0.04);
 * panel.insetFace(0, 0.03);
 * panel.extrudeFace(0, 0.02);
 * const geometry = panel.toGeometry();
 * const source = geometry.getAttribute("faceId")!.getX(geometry.index!.array[0]); // polygon of triangle 0
 * const cutter = EditableMesh.extrude([[-0.3,-0.3],[0.3,-0.3],[0.3,0.3],[-0.3,0.3]], 0.5);
 * const cut = panel.boolean(cutter, "subtract");
 * const world = new Physics({ autoStep: false });
 * world.addBody(cut.toStaticMesh());
 * world.dispose();
 */
export class EditableMesh {
    private constructor(private vertices: Vector3[], private faces: Face[]) {}

    /** Sweep a simple XY boundary and disjoint, strictly interior through-holes along +Z (metres).
     * Rings omit the repeated endpoint. Either winding is accepted and normalized around vertex 0. */
    static extrude(outline: Outline, depth: number, options: { holes?: readonly Outline[] } = {}): EditableMesh {
        positive(depth, null, "depth");
        const vertices: Vector3[] = [];
        const bottom = [outline, ...(options.holes ?? [])].map((ring, l) => {
            if (ring.length < 3) invalid(0, `loop ${l} needs at least three corners`);
            const ids = ring.map(([x, y], i) => {
                if (!Number.isFinite(x) || !Number.isFinite(y)) invalid(0, `non-finite corner ${i} of loop ${l}`);
                return vertices.push(new Vector3(x, y, 0)) - 1;
            });
            return (area2(ring) > 0) === (l === 0) ? ids : [ids[0], ...ids.slice(1).reverse()];
        });
        const top = bottom.map(ring => ring.map(i => vertices.push(new Vector3(vertices[i].x, vertices[i].y, depth)) - 1));
        const front = makeFace(vertices, top, new Vector3(0, 0, 1), 0);
        const back = makeFace(vertices, bottom.map(ring => [...ring].reverse()), new Vector3(0, 0, -1), 1);
        return new EditableMesh(vertices, [front, back, ...walls(vertices, bottom, top, 2)]);
    }

    /** Combine this closed solid with another using a robust manifold Boolean. Returns a new mesh and leaves both inputs unchanged.
     * Supported operations are `union`, `subtract` (this minus other) and `intersect`. Every resulting face records its
     * source mesh and source face in `toGeometry()` attributes, so a project can reapply its own material assignments.
     * An empty result (faceCount === 0) can participate on either side of another Boolean.
     * Positions stay double precision during solving. A triangle lost or flipped when converted to
     * float32 for rendering and collision throws NV-GEOMETRY-0001 instead of silently disappearing. */
    boolean(other: EditableMesh, operation: "union" | "subtract" | "intersect"): EditableMesh {
        const first = this.triangleData("solver"), second = other.triangleData("solver");
        const result = native.geometryBoolean(first.vertices, first.indices, first.faceIds,
            second.vertices, second.indices, second.faceIds, operation);
        const vertices: Vector3[] = [];
        for (let i = 0; i < result.positions!.length; i += 3)
            vertices.push(new Vector3(result.positions![i], result.positions![i + 1], result.positions![i + 2]));
        const faces: Face[] = [];
        for (let i = 0; i < result.indices!.length; i += 3) {
            const ids = result.indices!.slice(i, i + 3), a = vertices[ids[0]], b = vertices[ids[1]], c = vertices[ids[2]];
            const normal = b.clone().sub(a).cross(c.clone().sub(a)).normalize();
            const id = faces.length, face = makeFace(vertices, [ids], normal, id);
            face.sourceMesh = result.sourceMeshes![id];
            face.sourceFace = result.sourceFaces![id];
            faces.push(face);
        }
        return new EditableMesh(vertices, faces);
    }

    /** Number of shared vertices; IDs are zero-based and append-only. */
    get vertexCount(): number { return this.vertices.length; }
    /** Number of polygon faces, including hole walls. */
    get faceCount(): number { return this.faces.length; }

    /** Copy of a vertex position in local metres. */
    vertex(id: number): Vector3 {
        if (!Number.isInteger(id) || !this.vertices[id]) invalid(null, `unknown vertex ${id}`);
        return this.vertices[id].clone();
    }

    private getFace(id: number): Face {
        if (!Number.isInteger(id) || !this.faces[id]) invalid(id, "unknown face");
        return this.faces[id];
    }

    /** Snapshot: unit outward normal and vertex ID rings (outer, then holes). Each consecutive
     * pair, including last to first, is a directed edge; its neighbour has the reverse pair. */
    face(id: number): { normal: Vector3; rings: number[][] } {
        const f = this.getFace(id);
        return { normal: f.normal.clone(), rings: f.rings.map(ring => [...ring]) };
    }

    /** Advance a face along its outward normal by positive metres. Returns the new wall IDs. */
    extrudeFace(id: number, distance: number): number[] {
        positive(distance, id, "distance");
        return this.raise(id, 0, distance);
    }

    /** Inset a face in its plane by positive metres, expanding holes. Returns the new rim IDs. */
    insetFace(id: number, width: number): number[] {
        positive(width, id, "width");
        return this.raise(id, width, 0);
    }

    /** Add a raised chamfer, inset by width and advanced by height (both positive metres).
     * Returns the sloping face IDs. Requires clearance for the full straight sweep,
     * and does not trim the original adjacent walls. */
    bevelFace(id: number, width: number, height: number): number[] {
        positive(width, id, "width");
        positive(height, id, "height");
        return this.raise(id, width, height);
    }

    private raise(id: number, width: number, height: number): number[] {
        const f = this.getFace(id), vertices = this.vertices.slice();
        if (height) checkClearance(this.vertices, this.faces, id, height);
        let start = 0;
        const top = f.rings.map(ring => {
            const xy = f.uv.slice(start, start + ring.length);
            start += ring.length;
            const shifted = width ? offsetLoop(xy, width, id) : xy;
            return ring.map((index, i) => {
                const p = vertices[index].clone().addScaledVector(f.normal, height);
                p.addScaledVector(f.u, shifted[i][0] - xy[i][0]).addScaledVector(f.v, shifted[i][1] - xy[i][1]);
                return vertices.push(p) - 1;
            });
        });
        const cap = makeFace(vertices, top, f.normal, id);
        const first = this.faces.length, sides = walls(vertices, f.rings, top, first);
        this.vertices = vertices;
        this.faces[id] = cap;
        for (const side of sides) this.faces.push(side);
        return sides.map((_, i) => first + i);
    }

    /** Render snapshot. One vertex per polygon corner, flat normals, planar UVs (one repeat/m).
     * Uint32 faceId and vertexId map each render corner back to the editable topology. Boolean results also carry sourceMesh and sourceFaceId.
     * For a Raycaster hit, read faceId at hit.face.a. Regenerate the snapshot after editing. */
    toGeometry(): BufferGeometry {
        const positions: number[] = [], normals: number[] = [], uv: number[] = [], indices: number[] = [];
        const faceIds: number[] = [], vertexIds: number[] = [], sourceMeshes: number[] = [], sourceFaces: number[] = [];
        for (const [id, f] of this.faces.entries()) {
            const base = positions.length / 3;
            for (const i of f.rings.flat()) {
                faceIds.push(id);
                vertexIds.push(i);
                sourceMeshes.push(f.sourceMesh);
                sourceFaces.push(f.sourceFace);
                this.vertices[i].toArray(positions, positions.length);
                f.normal.toArray(normals, normals.length);
            }
            for (const [u, v] of f.uv) uv.push(u, v);
            for (const i of f.triangles) indices.push(base + i);
        }
        const g = new BufferGeometry();
        g.setAttribute("position", new BufferAttribute(new Float32Array(positions), 3));
        g.setAttribute("normal", new BufferAttribute(new Float32Array(normals), 3));
        g.setAttribute("uv", new BufferAttribute(new Float32Array(uv), 2));
        g.setAttribute("faceId", new BufferAttribute(new Uint32Array(faceIds), 1));
        g.setAttribute("vertexId", new BufferAttribute(new Uint32Array(vertexIds), 1));
        g.setAttribute("sourceMesh", new BufferAttribute(new Uint32Array(sourceMeshes), 1));
        g.setAttribute("sourceFaceId", new BufferAttribute(new Uint32Array(sourceFaces), 1));
        g.setIndex(indices);
        return g;
    }

    /** Physics.addBody snapshot: shared XYZ vertices (metres), same float32 triangles and order as toGeometry. */
    toStaticMesh(): { shape: "mesh"; motion: "static"; vertices: number[]; indices: number[] } {
        const { vertices, indices } = this.triangleData("snapshot");
        return { shape: "mesh", motion: "static", vertices, indices };
    }

    private triangleData(target: "solver" | "snapshot") {
        const vertices: number[] = [], indices: number[] = [], faceIds: number[] = [];
        for (const p of this.vertices) (target === "solver" ? p : rounded(p)).toArray(vertices, vertices.length);
        for (const [id, f] of this.faces.entries()) {
            const ids = f.rings.flat();
            for (const i of f.triangles) indices.push(ids[i]);
            if (target === "solver") for (let i = 0; i < f.triangles.length; i += 3) faceIds.push(id);
        }
        return { vertices, indices, faceIds };
    }
}
