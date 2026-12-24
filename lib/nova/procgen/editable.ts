// A face owns its oriented rings and face-corner data. Vertex IDs, not positions or UVs,
// define adjacency. Triangles only index the flattened rings of a single face.
import { native } from "nova-native";
import { controlFaces } from "../scene/control-faces";
import { Vector3 } from "../math/vector";
import { BufferAttribute, BufferGeometry } from "../scene/geometry";
import { invalid, offsetLoop, outlineLoops, triangulateFace } from "./polygon";
import type { XY } from "./polygon";

type Outline = readonly XY[];
interface Face {
    rings: number[][];
    normal: Vector3;
    u: Vector3;
    v: Vector3;
    uv: XY[]; // face-local metric plane used for editing, independent of texture coordinates
    imported?: boolean;
    texcoords?: XY[];
    cornerNormals?: Vector3[];
    tangents?: number[];
    materialId: number;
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

function makeFace(vertices: Vector3[], rings: number[][], normal: Vector3, id: number, original?: number[]): Face {
    const origin = vertices[rings[0][0]];
    const u = vertices[rings[0][1]].clone().sub(origin).normalize(), v = normal.clone().cross(u);
    const uv: XY[] = [];
    const local = rings.map(ring => ring.map(i => {
        const delta = vertices[i].clone().sub(origin);
        const x = delta.dot(u), y = delta.dot(v);
        if (!Number.isFinite(Math.fround(x)) || !Number.isFinite(Math.fround(y))) invalid(id, `invalid UV at vertex ${i}`);
        return uv.push([x, y]) - 1;
    }));
    // Keep the input winding and corner order on triangles. The orientation check below
    // also covers zero-area triangles without a second triangulation.
    const triangles = original ?? (uv.length === 3 ? [0,1,2] : triangulateFace(uv, local, id));
    // Both consumers use float positions. Reject a lost feature before committing the edit.
    const points = rings.flat().map(i => rounded(vertices[i]));
    for (let i = 0; i < triangles.length; i += 3) {
        const a = points[triangles[i]], b = points[triangles[i + 1]], c = points[triangles[i + 2]];
        const area = b.clone().sub(a).cross(c.clone().sub(a)).dot(normal);
        if (!(area > 0 && Number.isFinite(area))) invalid(id, `triangle ${i / 3} collapses or flips at float32 precision`);
    }
    return { rings, normal, u, v, uv, triangles, materialId: 0, sourceMesh: 0, sourceFace: id };
}

// Twice area divided by the longest edge gives the minimum altitude, a measure of
// how much rounding a position can rotate a triangle's normal.
function span(face: Face): number {
    if (face.uv.length !== 3) return Infinity;
    const [, [b], [x,y]] = face.uv;
    return b * y / Math.max(b, Math.hypot(x,y), Math.hypot(x-b,y));
}

function uint(value: number, field: string): number {
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) invalid(null, `invalid ${field} ${value}, expected uint32`);
    return value;
}

// Around a vertex require a single cycle (interior) or single chain (boundary).
function adjacency(faces: Face[], vertexCount: number) {
    const numeric = Number.isSafeInteger(vertexCount * vertexCount);
    const key = (a: number, b: number) => numeric ? a * vertexCount + b : `${a}:${b}`;
    const edges = new Map<string | number, { face: number; previous: number }>();
    const first = new Uint32Array(vertexCount), degree = new Uint32Array(vertexCount);
    for (const [face, f] of faces.entries()) for (const ring of f.rings) {
        for (const [i, a] of ring.entries()) {
            const b = ring[(i+1) % ring.length], k = key(a,b);
            if (edges.has(k)) invalid(face, `duplicate directed edge ${a}-${b}`);
            edges.set(k, {face, previous:ring[(i + ring.length - 1) % ring.length]});
            first[a] = b;
            degree[a]++;
        }
    }
    const boundary = new Map<number,number>();
    for (const f of faces) for (const ring of f.rings) for (const [i,a] of ring.entries()) {
        const b = ring[(i+1) % ring.length];
        if (edges.has(key(b,a))) continue;
        if (boundary.has(a)) invalid(null, `non-manifold boundary at vertex ${a}`);
        boundary.set(a,b);
    }
    for (let a = 0; a < vertexCount; a++) {
        if (!degree[a]) continue;
        const start = boundary.get(a) ?? first[a];
        let b = start, count = 0;
        while (count < degree[a]) {
            const side = edges.get(key(a,b));
            if (!side) break;
            b = side.previous;
            count++;
            if (b === start) break;
        }
        if (count !== degree[a] || (boundary.has(a) ? edges.has(key(a,b)) : b !== start)) invalid(null, `non-manifold vertex ${a}`);
    }
    const loops: number[][] = [];
    for (const start of boundary.keys()) {
        const loop: number[] = [];
        let a = start;
        do {
            const b = boundary.get(a);
            if (b === undefined) invalid(null, `broken boundary at vertex ${a}`);
            boundary.delete(a);
            loop.push(a);
            a = b;
        } while (a !== start);
        loops.push(loop);
    }
    return { loops, neighbour: (a: number, b: number) => edges.get(key(b,a))?.face ?? -1 };
}

// Imported attributes live on triangle corners. Interpolate in the source plane, never
// across a UV seam. Procedural polygon faces have an affine metric projection instead.
function transfer(face: Face, corners: Vector3[], source: Face, origin: Vector3): void {
    face.materialId = source.materialId;
    const sign = face.normal.dot(source.normal) < 0 ? -1 : 1;
    if (source.cornerNormals) face.cornerNormals = [];
    face.texcoords = corners.map(point => {
        const delta = point.clone().sub(origin), x = delta.dot(source.u), y = delta.dot(source.v);
        if (!source.texcoords && !source.cornerNormals) return [x,y];
        // A polygon may have a non-affine UV layout, holes or per-corner shading. Use the original
        // triangle containing this point, choosing the closest barycentric fit at rounded cut edges.
        let best = -Infinity, ia = 0, ib = 0, ic = 0, u = 0, v = 0, w = 0;
        for (let k = 0; k < source.triangles.length; k+=3) {
            const a = source.triangles[k], b = source.triangles[k+1], c = source.triangles[k+2];
            const [ax,ay] = source.uv[a], [bx,by] = source.uv[b], [cx,cy] = source.uv[c];
            const d = (bx-ax)*(cy-ay) - (by-ay)*(cx-ax);
            const t = ((x-ax)*(cy-ay) - (y-ay)*(cx-ax))/d, r = ((bx-ax)*(y-ay) - (by-ay)*(x-ax))/d;
            const score = Math.min(1-t-r,t,r);
            if (score > best) { best = score; ia = a; ib = b; ic = c; u = 1-t-r; v = t; w = r; }
            if (best >= 0) break;
        }
        if (!Number.isFinite(best)) invalid(face.sourceFace,"undefined source triangle");
        if (source.cornerNormals) {
            const a = source.cornerNormals[ia], b = source.cornerNormals[ib], c = source.cornerNormals[ic];
            const normal = a.clone().multiplyScalar(u).addScaledVector(b,v).addScaledVector(c,w);
            if (!(normal.lengthSq() > 0)) invalid(face.sourceFace, "undefined interpolated normal");
            face.cornerNormals!.push(normal.normalize().multiplyScalar(sign));
        }
        if (!source.texcoords) return [x,y];
        const p = source.texcoords[ia], q = source.texcoords[ib], r = source.texcoords[ic];
        return [u*p[0]+v*q[0]+w*r[0], u*p[1]+v*q[1]+w*r[1]];
    });
}

function wall(vertices: Vector3[], a: number, b: number, c: number, d: number, id: number, parent?: Face): Face {
    const normal = vertices[b].clone().sub(vertices[a]).cross(vertices[d].clone().sub(vertices[a])).normalize();
    const face = makeFace(vertices, [[a, b, c, d]], normal, id);
    if (parent) inherit(face, parent);
    return face;
}

function inherit(face: Face, parent: Face): void {
    face.sourceMesh = parent.sourceMesh;
    face.sourceFace = parent.sourceFace;
    face.materialId = parent.materialId;
}

function walls(vertices: Vector3[], bottom: number[][], top: number[][], firstId: number, parent?: Face): Face[] {
    const sides: Face[] = [];
    for (const [l, ring] of bottom.entries()) {
        for (const [i, a] of ring.entries()) {
            const j = (i + 1) % ring.length, b = ring[j], c = top[l][j], d = top[l][i];
            sides.push(wall(vertices, a,b,c,d, firstId + sides.length, parent));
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
function checkClearance(vertices: Vector3[], faces: Face[], id: number, height: number, selected?: Set<number>): void {
    const f = faces[id], origin = vertices[f.rings[0][0]];
    const points = vertices.map(p => {
        const d = p.clone().sub(origin);
        return new Vector3(d.dot(f.u), d.dot(f.v), d.dot(f.normal));
    });
    // Roundoff between triangles of a common imported plane must not turn their own
    // boundary into an obstacle. Project only the actual shared IDs, never nearby walls.
    if (selected) for (const k of selected) for (const ring of faces[k].rings) for (const i of ring) points[i].z = 0;
    const scale = f.uv.reduce((s, [x, y]) => Math.max(s, Math.abs(x), Math.abs(y)), height);
    const eps = scale * 1e-12;
    if (points.every(p => p.z <= eps)) return;
    const triangles: Vector3[] = [];
    for (const index of selected ?? [id]) {
        const face = faces[index], ids = face.rings.flat();
        for (const k of face.triangles) triangles.push(points[ids[k]]);
    }
    for (const [other, face] of faces.entries()) {
        if (other === id || selected?.has(other)) continue;
        const corners = face.rings.flat().map(i => points[i]);
        if (corners.every(p => p.z <= eps) || corners.every(p => p.z > height + eps)) continue;
        for (let i = 0; i < face.triangles.length; i += 3) {
            const tri = face.triangles.slice(i, i + 3).map(k => corners[k]);
            const slab = clip(clip(tri, p => p.z), p => height + eps - p.z);
            if (slab.every(p => p.z <= eps)) continue;
            for (let j = 0; j < triangles.length; j += 3) {
                let poly = slab;
                for (let k = 0; k < 3 && poly.length; k++) {
                    const {x,y} = triangles[j+k], {x:u,y:v} = triangles[j+(k+1)%3];
                    poly = clip(poly, p => (u - x) * (p.y - y) - (v - y) * (p.x - x));
                }
                if (poly.some(p => p.z > eps)) invalid(id, `sweep obstructed by face ${other}`);
            }
        }
    }
}

/**
 * Editable polygon mesh in local metres (局部编辑, 区域挤出). For extrude(), face 0 is the +Z cap, 1 the -Z cap, then one wall per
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
    private constructor(private vertices: Vector3[], private faces: Face[], private withTangents = false) {}
    private neighbours?: ReturnType<typeof adjacency>;

    private topology() {
        return this.neighbours ??= adjacency(this.faces, this.vertices.length);
    }

    /** Import triangle geometry (扫掠, 放样, 网格编辑). One face per triangle by default. Set polygons:true
     * to recover planar faces and holes from {@link BufferGeometry.polygonTriangles}, in group order.
     * Ungrouped triangles remain independent. Nonplanar groups require triangle editing. Preserve the original
     * diagonals for piecewise UVs and Boolean cuts. Use {@link subdivideGeometry} for nonplanar control cages.
     * Shares topology by vertexId or index, never by position. Split seams need explicit vertexId, supplied by
     * sweep, tube, loft, lathe and extrude. IDs are compacted. UVs, normals, material and source IDs are copied.
     * Imported tangents are copied. New or reshaped faces and Boolean cuts rebuild tangents from UVs.
     * Set allowBoundary for open sheets (开放曲面). Inspect {@link EditableMesh.boundaryLoops} or close a planar
     * opening with {@link EditableMesh.fillBoundary}. Rejects unsupported channels and non-manifold connectivity.
     * Supply consistent outward winding and check self-intersection. See {@link subdivideGeometry} for linear refinement.
     * Use {@link EditableMesh.coplanarFaces} and {@link EditableMesh.extrudeRegion} for a triangulated cap.
     * @example const solid = EditableMesh.fromGeometry(tube([[0,0,0],[0,0,1]], 0.2));
     */
    static fromGeometry(geometry: BufferGeometry, options: {allowBoundary?: boolean; polygons?: boolean} = {}): EditableMesh {
        const widths = new Map(Object.entries({position:3, normal:3, tangent:4, uv:2, vertexId:1, faceId:1, materialId:1, sourceMesh:1, sourceFaceId:1}));
        for (const [key, attribute] of Object.entries(geometry.attributes)) {
            if (!widths.has(key)) invalid(null, `unsupported attribute ${key}, remove explicitly before import`);
            if (attribute.count !== geometry.vertexCount || widths.get(key) !== attribute.itemSize || attribute.normalized)
                invalid(null, `invalid ${key} layout, expected ${widths.get(key)} raw components per vertex`);
        }
        const {position, vertexId, normal, tangent, uv} = geometry.attributes, index = geometry.index;
        if (tangent && (!normal || !uv)) invalid(null,"editable tangents require normals and UVs");
        if (!position || geometry.indexCount % 3 || (index && (index.itemSize !== 1 || index.normalized))) invalid(null, "expected XYZ triangle geometry");
        const vertices: Vector3[] = [], faces: Face[] = [], ids = new Map<number, number>();
        const shared = (i: number) => {
            if (!Number.isInteger(i) || i < 0 || i >= position.count) invalid(null, `invalid render index ${i}`);
            const key = vertexId ? uint(vertexId.getX(i), "vertexId") : i;
            const point = new Vector3().fromBufferAttribute(position, i), id = ids.get(key);
            if (!Number.isFinite(rounded(point).lengthSq())) invalid(null, `invalid position at vertex ${i}`);
            if (id === undefined) {
                ids.set(key, vertices.length);
                return vertices.push(point) - 1;
            }
            if (vertices[id].distanceToSquared(point) !== 0) invalid(null, `conflicting positions for vertexId ${key}`);
            return id;
        };
        if (index && !index.array.every(i => Number.isInteger(i) && i >= 0 && i < position.count)) invalid(null,"invalid render index");
        for (const {rings,normal:axis,start,end} of controlFaces(geometry,!!options.polygons)) {
            const corners = rings.flat(), topology = rings.map(ring => ring.map(shared)), id = faces.length;
            let triangles: number[] | undefined;
            if (end-start > 3) {
                const origin = vertices[topology[0][0]];
                const local = new Map(corners.map((v,i)=>[v,i]));
                const projected = (p: Vector3) => Math.abs(p.x*axis.x)+Math.abs(p.y*axis.y)+Math.abs(p.z*axis.z);
                for (const ring of topology) for (const k of ring) {
                    const delta = vertices[k].clone().sub(origin);
                    const eps = (projected(vertices[k])+projected(origin)+delta.length()) * 2**-23;
                    if (Math.abs(delta.dot(axis)) > eps) invalid(id, "non-planar polygon, import triangles or use subdivideGeometry");
                }
                triangles = [];
                for (let j = start; j < end; j++) triangles.push(local.get(index ? index.array[j] : j)!);
            }
            const face = makeFace(vertices, topology, axis, id, triangles);
            const scalar = (key: string, fallback: number) => {
                const attr = geometry.getAttribute(key);
                if (!attr) return fallback;
                const value = uint(attr.getX(corners[0]), key);
                if (corners.some(k => attr.getX(k) !== value)) invalid(id, `inconsistent ${key} within face`);
                return value;
            };
            face.imported = true;
            face.materialId = scalar("materialId", 0);
            face.sourceMesh = scalar("sourceMesh", 0);
            face.sourceFace = scalar("sourceFaceId", scalar("faceId", id));
            if (normal) face.cornerNormals = corners.map(k => {
                const n = new Vector3().fromBufferAttribute(normal, k), len = rounded(n).lengthSq();
                if (!Number.isFinite(len) || !len) invalid(id, `invalid normal at vertex ${k}`);
                return n;
            });
            if (tangent) {
                face.tangents = [];
                for (const k of corners) {
                    const x = tangent.getX(k), y = tangent.getY(k), z = tangent.getZ(k), w = tangent.array[k*4+3];
                    const length = Math.fround(Math.hypot(x,y,z));
                    if (!length || !Number.isFinite(length) || Math.abs(w) !== 1) invalid(id,`invalid tangent at vertex ${k}`);
                    face.tangents.push(x,y,z,w);
                }
            }
            if (uv) face.texcoords = corners.map(k => {
                const x = uv.getX(k), y = uv.getY(k);
                if (!Number.isFinite(Math.fround(x)) || !Number.isFinite(Math.fround(y))) invalid(id, `invalid UV at vertex ${k}`);
                return [x,y];
            });
            faces.push(face);
        }
        const solid = new EditableMesh(vertices, faces, !!tangent);
        const [loop] = solid.topology().loops;
        if (loop && !options.allowBoundary) invalid(null, `open edge ${loop[0]}-${loop[1]}, supply vertexId for split seams or set allowBoundary for a sheet`);
        return solid;
    }

    /** Sweep a simple XY boundary and disjoint, strictly interior through-holes along +Z (metres).
     * Rings omit the repeated endpoint. Either winding is accepted and normalized around vertex 0. */
    static extrude(outline: Outline, depth: number, options: { holes?: readonly Outline[] } = {}): EditableMesh {
        positive(depth, null, "depth");
        const rings = [outline, ...(options.holes ?? [])];
        const bottom = outlineLoops(rings);
        const vertices = rings.flat().map(([x, y]) => new Vector3(x, y, 0));
        const top = bottom.map(ring => ring.map(i => vertices.push(new Vector3(vertices[i].x, vertices[i].y, depth)) - 1));
        const front = makeFace(vertices, top, new Vector3(0, 0, 1), 0);
        const back = makeFace(vertices, bottom.map(ring => [...ring].reverse()), new Vector3(0, 0, -1), 1);
        return new EditableMesh(vertices, [front, back, ...walls(vertices, bottom, top, 2)]);
    }

    /** Combine this closed solid with another using a robust manifold Boolean. Returns a new mesh and leaves both inputs unchanged.
     * Supported operations are `union`, `subtract` (this minus other) and `intersect`. Every resulting face records its
     * source mesh and source face in `toGeometry()` attributes, with the material slot and corner UVs inherited from that operand.
     * Triangle normals interpolate within the source face and reverse on cut surfaces.
     * An empty result (faceCount === 0) can participate on either side of another Boolean.
     * Positions stay double precision during solving. A triangle lost or flipped when converted to
     * float32 for rendering and collision throws NV-GEOMETRY-0001 instead of silently disappearing. */
    boolean(other: EditableMesh, operation: "union" | "subtract" | "intersect"): EditableMesh {
        if (!this.isClosed || !other.isClosed) invalid(null, "Boolean operands must be closed, inspect boundaryLoops() before cutting");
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
            const operand = face.sourceMesh ? other : this, source = operand.getFace(face.sourceFace);
            transfer(face, [a,b,c], source, operand.vertices[source.rings[0][0]]);
            faces.push(face);
        }
        return new EditableMesh(vertices, faces, this.withTangents || other.withTangents);
    }

    /** True when all directed edges have reverse partners. Does not test global intersections. */
    get isClosed(): boolean { return !this.topology().loops.length; }

    /** Directed boundary vertex IDs (边界环), without repeated endpoints. Returns detached copies. */
    boundaryLoops(): number[][] { return this.topology().loops.map(ring => [...ring]); }

    /** Fill a simple planar boundary (封孔, 补面) selected by any one of its vertex IDs. Supply one vertex
     * per inner loop for holes. Winding follows the existing adjacent faces. Returns the new face ID.
     * Plane tolerance is in metres, default float32 roundoff. UVs use the selected first edge as the U axis.
     * @example for (const loop of sheet.boundaryLoops()) sheet.fillBoundary(loop[0]);
     */
    fillBoundary(vertex: number, options: {holes?: readonly number[]; materialId?: number; tolerance?: number} = {}): number {
        const loops = this.topology().loops, id = this.faces.length, used = new Set<number[]>();
        const rings = [vertex,...(options.holes ?? [])].map(k => {
            const loop = loops.find(r => r.includes(k));
            if (!loop || used.has(loop)) invalid(null, `expected a distinct boundary at vertex ${k}`);
            used.add(loop);
            const i = loop.indexOf(k);
            return [k,...loop.slice(0,i).reverse(),...loop.slice(i+1).reverse()];
        });
        const origin = this.vertices[vertex], normal = new Vector3(), outer = rings[0];
        for (let i = 2; i < outer.length; i++) {
            const a = this.vertices[outer[i-1]].clone().sub(origin), b = this.vertices[outer[i]].clone().sub(origin);
            normal.add(a.cross(b));
        }
        if (!normal.lengthSq()) invalid(id,"boundary has no oriented area");
        normal.normalize();
        if (options.tolerance !== undefined && (!Number.isFinite(options.tolerance) || options.tolerance < 0)) invalid(id,"invalid plane tolerance");
        for (const ring of rings) for (const k of ring) {
            const p = this.vertices[k], delta = p.clone().sub(origin);
            const tolerance = options.tolerance ?? (p.length()+origin.length())*2**-23;
            if (Math.abs(delta.dot(normal)) > tolerance + 64*Number.EPSILON*delta.length()) invalid(id,`non-planar boundary at vertex ${k}`);
        }
        for (const ring of rings) for (const [i,k] of ring.entries()) {
            const adjacent = this.topology().neighbour(k,ring[(i+1)%ring.length]);
            if (this.faces[adjacent].normal.dot(normal) <= -1 + 64*Number.EPSILON)
                invalid(id,`cap would overlap adjacent face ${adjacent}`);
        }
        const face = makeFace(this.vertices,rings,normal,id);
        face.materialId = uint(options.materialId ?? 0,"materialId");
        this.faces.push(face);
        this.neighbours = undefined;
        return id;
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

    /** Snapshot of normal, oriented vertex loops, project material and face provenance.
     * The reverse of each edge belongs to the neighbour. sourceMesh/sourceFaceId refer to the most
     * recent Boolean operands or original face. New walls inherit the edited face's provenance. */
    face(id: number): { normal: Vector3; rings: number[][]; materialId: number; sourceMesh: number; sourceFaceId: number } {
        const f = this.getFace(id);
        return { normal: f.normal.clone(), rings: f.rings.map(ring => [...ring]),
            materialId:f.materialId, sourceMesh:f.sourceMesh, sourceFaceId:f.sourceFace };
    }

    /** Assign a project-owned uint32 material slot (材质分组) to faces. See {@link EditableMesh.toMaterialGroups} for drawing. */
    setMaterial(ids: readonly number[], materialId: number): this {
        uint(materialId, "materialId");
        const faces = ids.map(id => this.getFace(id));
        for (const face of faces) face.materialId = materialId;
        return this;
    }

    /** Split selected polygons into their existing render triangles (局部三角化). Useful for caps with holes
     * before {@link subdivideGeometry}. The diagonals become editable edges. Preserves corner data, material
     * and provenance. Returns all selected triangle IDs in input order. First triangle keeps its face ID. */
    triangulateFaces(ids: readonly number[]): number[] {
        const faces = this.faces.slice(), result: number[] = [];
        for (const id of new Set(ids)) {
            const parent = this.getFace(id), corners = parent.rings.flat();
            if (corners.length === 3) { result.push(id); continue; }
            for (let i = 0; i < parent.triangles.length; i+=3) {
                const indices = parent.triangles.slice(i,i+3), target = i ? faces.length : id;
                const face = makeFace(this.vertices, [indices.map(k=>corners[k])], parent.normal, target);
                inherit(face,parent);
                face.imported = parent.imported;
                face.texcoords = indices.map(k=>(parent.texcoords ?? parent.uv)[k]);
                if (parent.cornerNormals) face.cornerNormals = indices.map(k=>parent.cornerNormals![k]);
                if (parent.tangents) face.tangents = indices.flatMap(k=>parent.tangents!.slice(k*4,k*4+4));
                faces[target] = face;
                result.push(target);
            }
        }
        this.neighbours = adjacency(faces,this.vertices.length);
        this.faces = faces;
        return result;
    }

    /** Edge-connected coplanar selection (共面选区) from a picked faceId. Tolerance in metres.
     * Defaults to float32 coordinate precision for imported surfaces, otherwise arithmetic roundoff.
     * Use 0 for strict comparison. Faces must agree in orientation within 0.01 radians.
     * Pass the returned IDs to {@link EditableMesh.extrudeRegion} or {@link EditableMesh.setMaterial}. */
    coplanarFaces(id: number, tolerance?: number): number[] {
        const seed = this.getFace(id), neighbour = this.topology().neighbour;
        // A picked sliver can have a noisy normal. Walk to a wider adjacent reference
        // that contains the seed, then flood from the pick against this fixed plane.
        let reference = id;
        const flood = (refine: boolean) => {
            const queue = [id], seen = new Set(queue);
            for (const current of queue) for (const ring of this.faces[current].rings) {
                for (const [i,a] of ring.entries()) {
                    const other = neighbour(a,ring[(i+1) % ring.length]);
                    if (other < 0 || seen.has(other)) continue;
                    seen.add(other);
                    const f = this.faces[other], plane = this.faces[reference];
                    if (refine && span(f) > span(plane) && this.inPlane(f,seed,tolerance) && this.inPlane(f,this.faces[current],tolerance)) {
                        reference = other;
                    } else if (!this.inPlane(plane,f,tolerance)) continue;
                    queue.push(other);
                }
            }
            return queue;
        };
        const initial = flood(true);
        return reference === id ? initial : flood(false);
    }

    private inPlane(seed: Face, candidate: Face, tolerance?: number): boolean {
        if (tolerance !== undefined && (!Number.isFinite(tolerance) || tolerance < 0)) invalid(null, "expected nonnegative plane tolerance in metres");
        if (candidate.normal.dot(seed.normal) < Math.cos(0.01)) return false;
        const origin = this.vertices[seed.rings[0][0]];
        const roundoff = (p: Vector3) => Math.abs(p.x*seed.normal.x) + Math.abs(p.y*seed.normal.y) + Math.abs(p.z*seed.normal.z);
        return candidate.rings.every(ring => ring.every(i => {
            const p = this.vertices[i], delta = p.clone().sub(origin);
            const eps = tolerance ?? (seed.imported ? (roundoff(p) + roundoff(origin)) * 2**-23 : 0);
            return Math.abs(delta.dot(seed.normal)) <= eps + 64 * Number.EPSILON * delta.length();
        }));
    }

    /** Extrude a coplanar selection by positive metres along its most stable face normal (区域挤出).
     * Shared interior edges stay internal. New walls inherit boundary material and provenance, with metric UVs.
     * Keeps selected face IDs, UVs and corner normals. Returns wall IDs. Plane tolerance as in coplanarFaces.
     * Use {@link EditableMesh.setMaterial} for surface slots and {@link EditableMesh.toStaticMesh} for collision.
     * @example const ids = solid.coplanarFaces(hit.faceId!); solid.extrudeRegion(ids, 0.02);
     */
    extrudeRegion(ids: readonly number[], distance: number, tolerance?: number): number[] {
        const selected = new Set(ids);
        if (!ids.length || selected.size !== ids.length) invalid(null, "expected distinct region faces");
        const first = ids.reduce((best,i) => span(this.getFace(i)) > span(this.getFace(best)) ? i : best);
        const seed = this.getFace(first);
        positive(distance, first, "distance");
        const boundary = new Map<number, {b:number; parent:Face}>(), neighbour = this.topology().neighbour;
        const moves = new Set<number>();
        for (const id of ids) {
            const f = this.getFace(id);
            if (!this.inPlane(seed, f, tolerance)) invalid(id, "region faces must be coplanar");
            for (const ring of f.rings) for (const [i,a] of ring.entries()) {
                moves.add(a);
                const b = ring[(i+1) % ring.length];
                if (selected.has(neighbour(a,b))) continue;
                if (boundary.has(a)) invalid(id, `pinched region at vertex ${a}`);
                boundary.set(a, {b, parent:f});
            }
        }
        if (!boundary.size) invalid(first, "region needs a boundary");
        checkClearance(this.vertices, this.faces, first, distance, selected);
        const vertices = this.vertices.slice(), moved = new Map<number, number>();
        for (const a of moves) {
            const k = boundary.has(a) ? vertices.length : a;
            vertices[k] = vertices[a].clone().addScaledVector(seed.normal, distance);
            moved.set(a,k);
        }
        const faces = this.faces.slice(), sides: number[] = [];
        for (const id of ids) {
            const old = faces[id], rings = old.rings.map(r => r.map(k => moved.get(k)!));
            const cap = makeFace(vertices, rings, old.normal, id, old.triangles);
            inherit(cap, old);
            cap.imported = old.imported;
            cap.texcoords = old.texcoords;
            cap.cornerNormals = old.cornerNormals;
            cap.tangents = old.tangents;
            faces[id] = cap;
        }
        for (const [a, {b,parent}] of boundary) {
            sides.push(faces.length);
            faces.push(wall(vertices, a,b,moved.get(b)!,moved.get(a)!,faces.length,parent));
        }
        this.neighbours = undefined;
        this.vertices = vertices;
        this.faces = faces;
        return sides;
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
        const cap = makeFace(vertices, top, f.normal, id, width ? undefined : f.triangles);
        inherit(cap, f);
        cap.imported = f.imported;
        cap.texcoords = f.texcoords;
        cap.cornerNormals = f.cornerNormals;
        if (!width) cap.tangents = f.tangents;
        const first = this.faces.length, sides = walls(vertices, f.rings, top, first, f);
        this.neighbours = undefined;
        this.vertices = vertices;
        this.faces[id] = cap;
        for (const side of sides) this.faces.push(side);
        return sides.map((_, i) => first + i);
    }

    /** One independent geometry per project material slot. Use new Mesh(geometry, materials[slot]).
     * Global faceId and vertexId survive partitioning. Empty solids return an empty map. */
    toMaterialGroups(): Map<number, BufferGeometry> {
        const groups = new Map<number, number[]>();
        for (const [i,f] of this.faces.entries()) {
            const ids = groups.get(f.materialId);
            if (ids) ids.push(i);
            else groups.set(f.materialId,[i]);
        }
        const result = new Map<number, BufferGeometry>();
        for (const [slot, ids] of groups) result.set(slot, this.snapshot(ids));
        return result;
    }

    /** Render snapshot. One vertex per polygon corner. Imported normals and UVs survive edits.
     * New walls have flat normals and planar UVs (one repeat/m). materialId is the project slot, default 0.
     * Uint32 faceId and vertexId map each render corner back to the editable topology. Boolean results also carry sourceMesh and sourceFaceId.
     * Raycaster returns hit.faceId and hit.materialId. Regenerate the snapshot after editing. */
    toGeometry(): BufferGeometry { return this.snapshot(); }

    private snapshot(ids?: number[]): BufferGeometry {
        const count = ids?.length ?? this.faces.length;
        let size = 0, elements = 0;
        for (let i = 0; i < count; i++) {
            const f = this.faces[ids ? ids[i] : i];
            size += f.uv.length;
            elements += f.triangles.length;
        }
        const g = new BufferGeometry();
        const channel = (key: string, components = 1) => {
            const array = components === 1 ? new Uint32Array(size) : new Float32Array(size * components);
            g.setAttribute(key, new BufferAttribute(array, components));
            return array;
        };
        const positions = channel("position",3), normals = channel("normal",3), uv = channel("uv",2);
        const materials = channel("materialId"), faceIds = channel("faceId"), vertexIds = channel("vertexId");
        const sourceMeshes = channel("sourceMesh"), sourceFaces = channel("sourceFaceId");
        const indices = size > 65536 ? new Uint32Array(elements) : new Uint16Array(elements);
        const groups = new Uint32Array(count);
        let cursor = 0, index = 0;
        for (let i = 0; i < count; i++) {
            const id = ids ? ids[i] : i, f = this.faces[id], base = cursor;
            for (const ring of f.rings) for (const k of ring) {
                const corner = cursor - base, t = (f.texcoords ?? f.uv)[corner];
                materials[cursor] = f.materialId;
                faceIds[cursor] = id;
                vertexIds[cursor] = k;
                sourceMeshes[cursor] = f.sourceMesh;
                sourceFaces[cursor] = f.sourceFace;
                const p = this.vertices[k], n = f.cornerNormals?.[corner] ?? f.normal;
                positions[3*cursor] = p.x; positions[3*cursor+1] = p.y; positions[3*cursor+2] = p.z;
                normals[3*cursor] = n.x; normals[3*cursor+1] = n.y; normals[3*cursor+2] = n.z;
                uv[2*cursor] = t[0]; uv[2*cursor+1] = t[1];
                cursor++;
            }
            groups[i] = f.triangles.length/3;
            for (const j of f.triangles) indices[index++] = base + j;
        }
        g.setIndex(new BufferAttribute(indices,1));
        g.polygonTriangles = groups;
        if (this.withTangents) {
            const tangents = g.computeTangents().attributes.tangent.array;
            let offset = 0;
            for (let i = 0; i < count; i++) {
                const f = this.faces[ids ? ids[i] : i];
                if (f.tangents) tangents.set(f.tangents,offset);
                offset += f.uv.length*4;
            }
        }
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
