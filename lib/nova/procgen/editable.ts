// A face owns its oriented rings and face-corner data. Vertex IDs, not positions or UVs,
// define adjacency. Triangles only index the flattened rings of a single face.
import { native } from "nova-native";
import { JointWeights, SkinBuilder } from "../scene/skin-weights";
import { controlFaces, convexParts } from "../scene/control-faces";
import { Vector3 } from "../math/vector";
import { BufferAttribute, BufferGeometry, type TypedArray } from "../scene/geometry";
import { area2, invalid, offsetLoop, outlineLoops, triangulateFace } from "./polygon";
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
    data?: number[][]; // immutable raw values per face corner, shared by walls and copied caps
    materialId: number;
    triangles: number[];
    sourceMesh: number;
    sourceFace: number;
}

/** Project rules for custom attributes (自定义通道) on {@link EditableMesh.boolean}, {@link EditableMesh.fillBoundary} and {@link EditableMesh.dissolveFaces}.
 * Return one raw tuple of the original width and storage range. Values are detached, position is in local metres.
 * Cuts supply three triangle corners and barycentric weights, or two empty lists for a missing operand channel.
 * Caps supply the two adjacent boundary samples and no weights. Return null to keep the standard interpolation
 * on existing samples, e.g. only supply a missing color on a cutting tool. */
export type MeshAttributeRules = Record<string, (sample: {
    values: readonly (readonly number[])[];
    weights: readonly number[];
    position: Vector3;
    sourceMesh?: number;
    sourceFaceId?: number;
}) => readonly number[] | null>;

/** Per-snapshot UV0 control before conversion to float32. Also applies across material groups. */
export interface MeshSnapshotOptions {
    /** Map double-precision corners before rounding (UV 重映射). Positions are detached local metres.
     * Return null to preserve the source sample. A changed UV invalidates imported tangents on its face.
     * Rebasing by integer tiles preserves ordinary repeat sampling. Other addressing modes need a matching
     * texture transform. Changing the snapshot never changes the editable surface. */
    mapUv?: (sample: {u:number; v:number; position:Vector3; vertexId:number; faceId:number; materialId:number;
        sourceMesh:number; sourceFaceId:number}) => readonly [number,number] | null;
    /** Reject zero UV area before or after rounding, and orientation changes. Mirrored charts are valid. */
    requireUvArea?: boolean;
}

/** A render snapshot with UV0 conversion measurements at creation, after mapUv. Subsequent buffer edits
 * do not update these measurements. {@link auditGeometry} checks the current float32 stream. */
export type MeshSnapshot = BufferGeometry & {
    readonly uvPrecision: {
        /** Largest absolute rounding error of any single U or V coordinate, in UV units. */
        maxError:number;
        /** Triangle counts. Already degenerate before conversion, collapsed on conversion, or reversed. */
        degenerate:number;
        collapsed:number;
        flipped:number;
        /** First affected global polygon and zero-based triangle in this snapshot. */
        first?: {faceId:number; triangle:number; issue:"degenerate"|"collapsed"|"flipped"};
    };
};

type Layout = Map<string,{offset:number; attr:BufferAttribute}>;
function storage(attr: BufferAttribute, count: number) {
    const ArrayType = attr.array.constructor as new (size:number) => TypedArray;
    return new BufferAttribute(new ArrayType(count*attr.itemSize),attr.itemSize,attr.normalized);
}

function layout(inputs: Layout[], rules?: MeshAttributeRules): Layout {
    const result: Layout = new Map();
    let offset = 0;
    for (const input of inputs) for (const [name,{attr}] of input) {
        const other = result.get(name)?.attr;
        if (other) {
            if (other.itemSize !== attr.itemSize || other.normalized !== attr.normalized || other.array.constructor !== attr.array.constructor)
                invalid(null, `incompatible ${name} layout on Boolean operands`);
        } else {
            result.set(name,{offset,attr:storage(attr,1)});
            offset += attr.itemSize;
        }
    }
    for (const [name,rule] of Object.entries(rules ?? {})) {
        if (!result.has(name) || typeof rule !== "function") invalid(null, `expected a rule for a custom attribute, got ${name}`);
    }
    return result;
}

// Caps have no interpolation domain. At a cut only corners contributing to the point matter for discrete labels.
function sampleData(output: Layout, input: Layout, rules: MeshAttributeRules | undefined, position: Vector3,
                    samples: number[][], weights: number[], id: number, operand?: number) {
    const data: number[] = [];
    for (const [name,{attr}] of output) {
        const field = input.get(name), n = attr.itemSize;
        const rule = rules && Object.hasOwn(rules,name) ? rules[name] : undefined;
        let values: readonly number[] | null = null;
        if (rule) {
            values = rule({position:position.clone(),sourceFaceId:operand === undefined ? undefined : id,sourceMesh:operand,
                values:field ? samples.map(s=>s.slice(field.offset,field.offset+n)) : [], weights:field ? [...weights] : []});
            if (values !== null && values?.length !== n) invalid(id, `interpolate.${name} must return ${n} raw components`);
        }
        if (!values && !field) invalid(id, `operand ${operand} lacks ${name}, supply interpolate.${name}`);
        const floating = attr.array instanceof Float32Array;
        for (let j = 0; j < n; j++) {
            let value = 0;
            if (values) value = values[j];
            else {
                const k = field!.offset+j;
                if (weights.length && (floating || attr.normalized)) {
                    for (let i = 0; i < samples.length; i++) value += weights[i]*samples[i][k];
                    if (!floating) value = Math.round(value);
                } else {
                    let found = false;
                    for (let i = 0; i < samples.length; i++) if (!weights.length || weights[i] !== 0) {
                        if (found && value !== samples[i][k]) invalid(id, `ambiguous ${name}, supply interpolate.${name}`);
                        value = samples[i][k]; found = true;
                    }
                }
            }
            attr.array[j] = value;
            if (!Number.isFinite(value) || !Number.isFinite(attr.array[j]) || (!floating && attr.array[j] !== value))
                invalid(id, `invalid ${name} component ${j} for ${attr.array.constructor.name}`);
            data.push(attr.array[j]);
        }
    }
    return data;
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
function transfer(face: Face, corners: Vector3[], source: Face, origin: Vector3, triangle: number,
                  output: Layout, input: Layout, rules?: MeshAttributeRules, sourceSkin?: JointWeights[], resultSkin?: JointWeights[]): void {
    face.materialId = source.materialId;
    const sign = face.normal.dot(source.normal) < 0 ? -1 : 1;
    if (source.cornerNormals) face.cornerNormals = [];
    if (output.size) face.data = [];
    const sourceIds = sourceSkin && source.rings.flat();
    face.texcoords = corners.map((point,corner) => {
        const delta = point.clone().sub(origin), x = delta.dot(source.u), y = delta.dot(source.v);
        if (!source.texcoords && !source.cornerNormals && !source.data && !sourceSkin) {
            if (face.data) face.data.push(sampleData(output,input,rules,point,[],[],face.sourceFace,face.sourceMesh));
            return [x,y];
        }
        const ia = source.triangles[triangle], ib = source.triangles[triangle+1], ic = source.triangles[triangle+2];
        const [ax,ay] = source.uv[ia], [bx,by] = source.uv[ib], [cx,cy] = source.uv[ic];
        const d = (bx-ax)*(cy-ay) - (by-ay)*(cx-ax);
        const v = ((x-ax)*(cy-ay) - (y-ay)*(cx-ax))/d, w = ((bx-ax)*(y-ay) - (by-ay)*(x-ax))/d;
        const u = 1-v-w;
        if (!Number.isFinite(u)) invalid(face.sourceFace,"undefined source triangle");
        if (sourceSkin && resultSkin) {
            const k = face.rings[0][corner];
            // The solver can place a point just outside its source triangle at roundoff scale.
            if (Math.min(u,v,w) < -1e-6) invalid(face.sourceFace,"skin sample outside source triangle");
            const row = new JointWeights().mix(sourceSkin[sourceIds![ia]],Math.max(0,u))
                .mix(sourceSkin[sourceIds![ib]],Math.max(0,v)).mix(sourceSkin[sourceIds![ic]],Math.max(0,w));
            if (resultSkin[k] && !resultSkin[k].agrees(row)) invalid(face.sourceFace,`conflicting skin weights at cut vertex ${k}, match both operands or bind after cutting`);
            resultSkin[k] ??= row;
        }
        if (face.data) face.data.push(sampleData(output,input,rules,point,
            source.data ? [source.data[ia],source.data[ib],source.data[ic]] : [], [u,v,w], face.sourceFace,face.sourceMesh));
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

function wall(vertices: Vector3[], a: number, b: number, c: number, d: number, id: number, parent?: Face, i = 0, j = 0): Face {
    const normal = vertices[b].clone().sub(vertices[a]).cross(vertices[d].clone().sub(vertices[a])).normalize();
    const face = makeFace(vertices, [[a, b, c, d]], normal, id);
    if (parent) inherit(face, parent);
    if (parent?.data) face.data = [parent.data[i],parent.data[j],parent.data[j],parent.data[i]];
    return face;
}

function inherit(face: Face, parent: Face): void {
    face.sourceMesh = parent.sourceMesh;
    face.sourceFace = parent.sourceFace;
    face.materialId = parent.materialId;
}

function walls(vertices: Vector3[], bottom: number[][], top: number[][], firstId: number): Face[] {
    const sides: Face[] = [];
    for (const [l, ring] of bottom.entries()) {
        for (const [i, a] of ring.entries()) {
            const j = (i + 1) % ring.length, b = ring[j], c = top[l][j], d = top[l][i];
            sides.push(wall(vertices, a,b,c,d, firstId + sides.length));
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
 * Editable polygon mesh in local metres (编辑网格, 局部编辑, 区域挤出). For extrude(), face 0 is the +Z cap, 1 the -Z cap, then one wall per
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
    private constructor(private vertices: Vector3[], private faces: Face[], private withTangents = false, private channels: Layout = new Map(),
                        private skin?: JointWeights[]) {}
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
     * opening with {@link EditableMesh.fillBoundary}. Rejects non-manifold connectivity.
     * Reads packed glTF bind meshes directly. Joint weights belong to topology vertices. Linked seams must agree.
     * Extrusions and insets copy weights. Use {@link BufferGeometry.setSkin} on the result to rebind.
     * Copies vertex colors (顶点颜色), uv1 and custom attributes per corner, including normalized integers. Extrusion and inset
     * copy the selected edge samples to both sides of each new wall. See {@link MeshAttributeRules} for cuts and caps.
     * Supply consistent outward winding and check self-intersection. See {@link subdivideGeometry} for linear refinement.
     * Use {@link EditableMesh.coplanarFaces} and {@link EditableMesh.extrudeRegion} for a triangulated cap.
     * @example const solid = EditableMesh.fromGeometry(tube([[0,0,0],[0,0,1]], 0.2));
     */
    static fromGeometry(geometry: BufferGeometry, options: {allowBoundary?: boolean; polygons?: boolean} = {}): EditableMesh {
        geometry.getAttribute("position"); // Expand lazy glTF streams before inspecting the layout.
        const skin = geometry.bakedSkin, weights: JointWeights[] | undefined = skin && [];
        const widths = new Map(Object.entries({position:3, normal:3, tangent:4, uv:2, vertexId:1, faceId:1, materialId:1, sourceMesh:1, sourceFaceId:1}));
        const extra: Layout = new Map();
        for (const [key, attribute] of Object.entries(geometry.attributes)) {
            if (!widths.has(key)) {
                if (attribute.count !== geometry.vertexCount || !Number.isInteger(attribute.itemSize) || attribute.itemSize < 1 ||
                    (attribute.array instanceof Float32Array && !attribute.array.every(Number.isFinite))) invalid(null, `invalid ${key} layout or values`);
                extra.set(key,{offset:0,attr:attribute});
                continue;
            }
            if (attribute.count !== geometry.vertexCount || widths.get(key) !== attribute.itemSize || attribute.normalized)
                invalid(null, `invalid ${key} layout, expected ${widths.get(key)} raw components per vertex`);
        }
        const {position, vertexId, normal, tangent, uv} = geometry.attributes, index = geometry.index;
        if (tangent && (!normal || !uv)) invalid(null,"editable tangents require normals and UVs");
        if (!position || geometry.indexCount % 3 || (index && (index.itemSize !== 1 || index.normalized))) invalid(null, "expected XYZ triangle geometry");
        const channels = layout([extra]);
        const samples = new Map<number,number[]>();
        function readData(i: number) {
            const cached = samples.get(i);
            if (cached) return cached;
            const data: number[] = [];
            for (const {attr} of extra.values()) for (let j = 0; j < attr.itemSize; j++) data.push(attr.array[i*attr.itemSize+j]);
            samples.set(i,data);
            return data;
        }
        const vertices: Vector3[] = [], faces: Face[] = [], ids = new Map<number, number>();
        const shared = (i: number) => {
            if (!Number.isInteger(i) || i < 0 || i >= position.count) invalid(null, `invalid render index ${i}`);
            const key = vertexId ? uint(vertexId.getX(i), "vertexId") : i;
            const point = new Vector3().fromBufferAttribute(position, i), id = ids.get(key);
            if (!Number.isFinite(rounded(point).lengthSq())) invalid(null, `invalid position at vertex ${i}`);
            if (id === undefined) {
                if (skin) weights!.push(new JointWeights().add(skin,i));
                ids.set(key, vertices.length);
                return vertices.push(point) - 1;
            }
            if (vertices[id].distanceToSquared(point) !== 0) invalid(null, `conflicting positions for vertexId ${key}`);
            if (skin && !weights![id].agrees(new JointWeights().add(skin,i))) invalid(null, `conflicting skin weights for vertexId ${key}`);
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
            if (channels.size) face.data = corners.map(readData);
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
        const solid = new EditableMesh(vertices, faces, !!tangent, channels, weights);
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

    /** Boolean union, subtraction or intersection of closed solid meshes (布尔并集、差集、交集). Returns a new mesh and leaves both inputs unchanged.
     * Supported operations are `union`, `subtract` (this minus other) and `intersect`. Every resulting face records its
     * source mesh and source face in `toGeometry()` attributes, with the material slot and corner UVs inherited from that operand.
     * Skinned operands need a shared palette. Barycentric weights are accumulated by joint ID.
     * Both sides must agree at cut vertices (1e-6 relative tolerance, 1e-14 absolute floor).
     * To bind after cutting, use {@link BufferGeometry.clearSkin} before import.
     * Triangle normals interpolate within the source face and reverse on cut surfaces.
     * Retains source triangle boundaries for per-corner attributes, which may add triangles. Extra float and
     * normalized channels interpolate barycentrically. Normalized integers round to storage on each cut.
     * Varying integer labels and missing operand channels require an explicit interpolate rule where used.
     * Same-name layouts must match. See {@link MeshAttributeRules}.
     * An empty result (faceCount === 0) can participate on either side of another Boolean.
     * Positions stay double precision during solving. A triangle lost or flipped when converted to
     * float32 for rendering and collision throws NV-GEOMETRY-0001 instead of silently disappearing.
     * For narrow features inspect {@link MeshSnapshot}.uvPrecision and rebase UVs with {@link MeshSnapshotOptions}.
     * @example const cut = solid.boolean(tool, "subtract", {interpolate:{color:({values})=>values.length ? null : [1,1,1]}});
     */
    boolean(other: EditableMesh, operation: "union" | "subtract" | "intersect", options: {interpolate?: MeshAttributeRules} = {}): EditableMesh {
        if (!this.isClosed || !other.isClosed) invalid(null, "Boolean operands must be closed, inspect boundaryLoops() before cutting");
        if (this.faceCount && other.faceCount && !!this.skin !== !!other.skin)
            invalid(null,"Boolean operands need a shared skin palette, use BufferGeometry.setSkin on both or clearSkin before import and bind after cutting");
        const skin: JointWeights[] | undefined = (this.faceCount ? this.skin : other.skin) && [];
        const channels = layout([this.channels,other.channels],options.interpolate);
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
            const input = face.sourceMesh ? second : first, key = result.sourceFaces![id];
            face.sourceFace = input.parents[key];
            const operand = face.sourceMesh ? other : this, source = operand.getFace(face.sourceFace);
            transfer(face,[a,b,c],source,operand.vertices[source.rings[0][0]],input.starts[key],
                channels,operand.channels,options.interpolate,operand.skin,skin);
            faces.push(face);
        }
        return new EditableMesh(vertices, faces, this.withTangents || other.withTangents,channels,skin);
    }

    /** True when all directed edges have reverse partners. Does not test global intersections. */
    get isClosed(): boolean { return !this.topology().loops.length; }

    /** Directed boundary vertex IDs (边界环), without repeated endpoints. Returns detached copies. */
    boundaryLoops(): number[][] { return this.topology().loops.map(ring => [...ring]); }

    /** Cap a simple planar opening with a new face (封孔、补面) using any one boundary vertex ID. Supply one vertex
     * per inner loop for holes. Winding follows the existing adjacent faces. Returns the new face ID.
     * Plane tolerance is in metres, default float32 roundoff. UVs use the selected first edge as the U axis.
     * Copies matching custom values from the two incident boundary edges. Resolve seams with interpolate
     * using {@link MeshAttributeRules}. No changes are committed if any channel fails.
     * @example for (const loop of sheet.boundaryLoops()) sheet.fillBoundary(loop[0]);
     */
    fillBoundary(vertex: number, options: {holes?: readonly number[]; materialId?: number; tolerance?: number; interpolate?: MeshAttributeRules} = {}): number {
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
        if (this.channels.size || options.interpolate) {
            const channels = layout([this.channels],options.interpolate);
            const offsets = new Map<Face,Map<number,number>>();
            const sample = (a:number,b:number,k:number) => {
                const f = this.faces[this.topology().neighbour(a,b)];
                if (!offsets.has(f)) offsets.set(f,new Map(f.rings.flat().map((v,i)=>[v,i])));
                return f.data![offsets.get(f)!.get(k)!];
            };
            face.data = rings.flatMap(r=>r.map((k,i)=>sampleData(channels,this.channels,options.interpolate,this.vertices[k],
                [sample(r[(i+r.length-1)%r.length],k,k),sample(k,r[(i+1)%r.length],k)],[],id)));
        }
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
        return this.splitFaces(ids,false);
    }

    /** Split selected caps with holes or concave outlines into convex control faces (凸分区, 局部重拓扑).
     * Uses existing draw diagonals, greedily removing internal control edges. No new vertices or resampling.
     * Preserves the original render triangles, corner attributes, skin, material and provenance. Triangle order
     * can change. Returns resulting face IDs in selection order. First piece keeps the original ID.
     * Use {@link subdivideGeometry} with partition:"convex" to perform this only in the first subdivision cage.
     * @example const parts = solid.partitionFaces([0,1]); */
    partitionFaces(ids: readonly number[]): number[] {
        return this.splitFaces(ids,true);
    }

    private splitFaces(ids: readonly number[], convex: boolean): number[] {
        const faces = this.faces.slice(), result: number[] = [];
        for (const id of new Set(ids)) {
            const parent = this.getFace(id), corners = parent.rings.flat();
            if (corners.length === 3) { result.push(id); continue; }
            const parts = convex ? convexParts(parent.triangles,parent.normal,(i,out)=>out.copy(this.vertices[corners[i]])) :
                Array.from({length:parent.triangles.length/3},(_,i)=>{
                    const ring = parent.triangles.slice(i*3,i*3+3);
                    return {ring,triangles:ring};
                });
            if (parts.length === 1) { result.push(id); continue; }
            for (const [i,{ring:indices,triangles}] of parts.entries()) {
                const target = i ? faces.length : id;
                const local = new Map(indices.map((k,j)=>[k,j]));
                const face = makeFace(this.vertices, [indices.map(k=>corners[k])], parent.normal, target, triangles.map(k=>local.get(k)!));
                inherit(face,parent);
                face.imported = parent.imported;
                face.texcoords = indices.map(k=>(parent.texcoords ?? parent.uv)[k]);
                if (parent.data) face.data = indices.map(k=>parent.data![k]);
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
     * Pass the returned IDs to {@link EditableMesh.bevelFace}, {@link EditableMesh.insetFace}, {@link EditableMesh.extrudeRegion} or {@link EditableMesh.setMaterial}. */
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
        positive(distance, ids[0] ?? null, "distance");
        return this.raise(ids, 0, distance, 1, tolerance);
    }

    /** Extrude one mesh face (沿法线向外挤出单个面) by positive metres along its outward normal. Returns the new wall IDs. */
    extrudeFace(id: number, distance: number): number[] {
        positive(distance, id, "distance");
        return this.raise([id], 0, distance, 1);
    }

    /** Inset a face or coplanar region (区域内缩) in its plane by positive metres, expanding holes.
     * Returns the new rim IDs. Same selection and topology constraints as {@link EditableMesh.bevelFace}. */
    insetFace(selection: number | readonly number[], width: number): number[] {
        const ids = typeof selection === "number" ? [selection] : selection;
        positive(width, ids[0] ?? null, "width");
        return this.raise(ids, width, 0, 1);
    }

    /** Raise a chamfer or rounded rim (区域倒角、圆角) on a face or coplanar selection including holes.
     * Width is the final inset and height is added along the normal, both in metres. One segment is flat.
     * Multiple segments sample a quarter ellipse from vertical to horizontal, with mitered corners.
     * Use {@link smoothNormals} with source:"corners" across seams. Returns IDs by segment then exposed
     * edge in selection order. Internal edges stay internal. Cap IDs and imported corner samples follow
     * the deformed faces. Interior vertices rise without lateral displacement. An inverted triangle or
     * collapsed boundary fails the edit. Use {@link EditableMesh.dissolveFaces} to replace unsuitable diagonals.
     * Requires clearance for the full sweep. Does not trim adjacent walls.
     * @example const rim = cut.bevelFace(cut.coplanarFaces(hit.faceId!), 0.01, 0.01, 6);
     */
    bevelFace(selection: number | readonly number[], width: number, height: number, segments = 1): number[] {
        const ids = typeof selection === "number" ? [selection] : selection, id = ids[0] ?? null;
        positive(width, id, "width");
        positive(height, id, "height");
        if (!Number.isSafeInteger(segments) || segments < 1) invalid(id, "segments must be a positive integer");
        return this.raise(ids, width, height, segments);
    }

    /** Dissolve internal edges of one coplanar region (溶解边、合并共面、布尔后重建端盖) into a new polygon
     * with holes. Returns an independent mesh. faceIds maps old faces to new IDs, vertexIds maps old vertices
     * to new IDs or -1 for removed interior vertices. The new face starts its own provenance, planar normals
     * and metric UVs. Interior seams and their samples are discarded. Mixed materials require materialId.
     * Boundary joint weights survive. Resolve conflicting custom corner values with {@link MeshAttributeRules}.
     * @example const {mesh,faceId} = cut.dissolveFaces(cut.coplanarFaces(hit.faceId!)); mesh.bevelFace(faceId,0.01,0.01,6);
     */
    dissolveFaces(ids: readonly number[], options: {materialId?: number; tolerance?: number; interpolate?: MeshAttributeRules} = {}) {
        const {selected,first,seed,boundary,moves,loops} = this.region(ids,options.tolerance);
        if (options.materialId === undefined && ids.some(id => this.faces[id].materialId !== seed.materialId))
            invalid(first,"mixed materials, specify materialId for the new face");
        const slot = uint(options.materialId ?? seed.materialId,"materialId");
        const vertices: Vector3[] = [], skin: JointWeights[] | undefined = this.skin && [];
        const vertexIds = new Int32Array(this.vertices.length).fill(-1);
        for (const [k,p] of this.vertices.entries()) {
            if (moves.has(k) && !boundary.has(k)) continue;
            vertexIds[k] = vertices.push(p)-1;
            if (skin) skin.push(this.skin![k]);
        }
        const faces: Face[] = [], faceIds = new Uint32Array(this.faces.length), faceId = this.faces.length-selected.size;
        const remap = (ring:number[]) => ring.map(i=>vertexIds[i]);
        for (const [id,old] of this.faces.entries()) {
            faceIds[id] = selected.has(id) ? faceId : faces.push({...old,rings:old.rings.map(remap)})-1;
        }
        const rings: number[][] = [];
        for (const {ring,xy} of loops()) {
            if (area2(xy) > 0) rings.unshift(ring); else rings.push(ring);
        }
        const cap = makeFace(vertices,rings.map(remap),seed.normal,faceId);
        cap.materialId = slot;
        cap.imported = seed.imported;
        if (this.channels.size || options.interpolate) {
            const channels = layout([this.channels],options.interpolate);
            cap.data = rings.flatMap(ring=>ring.map((k,i)=>{
                const a = boundary.get(ring[(i+ring.length-1)%ring.length])!, b = boundary.get(k)!;
                return sampleData(channels,this.channels,options.interpolate,this.vertices[k],
                    [a.parent.data![a.j],b.parent.data![b.i]],[],faceId);
            }));
        }
        faces.push(cap);
        const mesh = new EditableMesh(vertices,faces,this.withTangents,this.channels,skin);
        mesh.topology();
        return {mesh,faceId,faceIds,vertexIds};
    }

    private region(ids: readonly number[], tolerance?: number) {
        const selected = new Set(ids);
        if (!ids.length || selected.size !== ids.length) invalid(null, "expected distinct region faces");
        const first = ids.reduce((best,i) => span(this.getFace(i)) > span(this.getFace(best)) ? i : best);
        const seed = this.getFace(first);

        const boundary = new Map<number, {b:number; parent:Face; i:number; j:number}>(), neighbour = ids.length > 1 ? this.topology().neighbour : undefined;
        const moves = new Set<number>();
        for (const id of ids) {
            const f = this.getFace(id);
            if ((ids.length > 1 || tolerance !== undefined) && !this.inPlane(seed, f, tolerance)) invalid(id, "region faces must be coplanar");
            let offset = 0;
            for (const ring of f.rings) {
                for (const [i,a] of ring.entries()) {
                    moves.add(a);
                    const j = (i+1) % ring.length, b = ring[j];
                    if (neighbour && selected.has(neighbour(a,b))) continue;
                    if (boundary.has(a)) invalid(id, `pinched region at vertex ${a}`);
                    boundary.set(a, {b, parent:f, i:offset+i, j:offset+j});
                }
                offset += ring.length;
            }
        }
        if (!boundary.size) invalid(first, "region needs a boundary");
        // Follow the directed boundary, independent of input face order. Hole edges have opposite
        // winding, so the same left offset expands holes while shrinking the exterior.
        const loops = () => {
            const result: {ring:number[]; xy:XY[]}[] = [], remaining = new Set(boundary.keys());
            for (const a of remaining) {
                const ring: number[] = [], origin = this.vertices[a];
                let k = a;
                do {
                    if (!remaining.delete(k)) invalid(first, `broken region at vertex ${k}`);
                    ring.push(k);
                    k = boundary.get(k)!.b;
                } while (k !== a);
                const xy = ring.map((i): XY => {
                    const p = this.vertices[i].clone().sub(origin);
                    return [p.dot(seed.u),p.dot(seed.v)];
                });
                result.push({ring,xy});
            }
            return result;
        };
        return {selected,first,seed,boundary,moves,loops};
    }

    private raise(ids: readonly number[], width: number, height: number, segments: number, tolerance?: number): number[] {
        const {selected,first,seed,boundary,moves,loops} = this.region(ids,tolerance);
        const count = boundary.size, start = this.faces.length;
        if (Math.max(start, this.vertices.length) + count * segments > 0xffffffff) invalid(first, "rim exceeds uint32 topology");
        if (height) checkClearance(this.vertices, this.faces, first, height, selected);

        const offsets = new Map<number,Vector3>();
        if (width) for (const {ring,xy} of loops()) {
            const shifted = offsetLoop(xy,width,first);
            shifted.forEach(([x,y],i) => offsets.set(ring[i],seed.u.clone().multiplyScalar(x-xy[i][0]).addScaledVector(seed.v,y-xy[i][1])));
        }
        const vertices = this.vertices.slice(), faces = this.faces.slice(), moved = new Map<number,number>();
        for (const k of moves) {
            moved.set(k,k);
            if (!boundary.has(k)) vertices[k] = vertices[k].clone().addScaledVector(seed.normal,height);
        }
        for (let step = 1; step <= segments; step++) {
            const angle = Math.PI * 0.5 * step / segments;
            const sin = step === segments ? 1 : Math.sin(angle), cos = step === segments ? 0 : Math.cos(angle);
            const bottom = new Map(moved);
            for (const k of boundary.keys()) {
                const base = vertices[k].clone();
                if (width) base.addScaledVector(offsets.get(k)!,1-cos);
                const p = base.clone().addScaledVector(seed.normal,height*sin);
                if (width && height && step === segments && !(rounded(p).sub(rounded(base)).dot(seed.normal) > 0))
                    invalid(first, `height collapses at float32 precision at vertex ${k}`);
                moved.set(k,vertices.push(p)-1);
            }
            for (const [a,{b,parent,i,j}] of boundary) {
                const side = wall(vertices,bottom.get(a)!,bottom.get(b)!,moved.get(b)!,moved.get(a)!,faces.length,parent,i,j);
                if (segments > 1) {
                    const prev = step > 1 ? faces[faces.length-count] : undefined;
                    const outward = side.u.clone().cross(seed.normal).normalize();
                    const lo = prev?.cornerNormals?.[3] ?? outward;
                    const hi = step === segments ? seed.normal : outward.clone().multiplyScalar(height*cos)
                        .addScaledVector(seed.normal, width*sin).normalize();
                    side.cornerNormals = [lo,lo,hi,hi];
                    // Unroll each strip in metres. The two corners shared with the
                    // previous segment reuse its UVs exactly, including at miters.
                    const base = prev?.texcoords ?? prev?.uv;
                    if (base) {
                        const [u,v] = base[3];
                        side.texcoords = [base[3],base[2],[u+side.uv[2][0],v+side.uv[2][1]],
                            [u+side.uv[3][0],v+side.uv[3][1]]];
                    }
                }
                faces.push(side);
            }
        }
        for (const id of ids) {
            const old = faces[id], rings = old.rings.map(r => r.map(k => moved.get(k)!));
            const cap = makeFace(vertices, rings, old.normal, id, width ? undefined : old.triangles);
            inherit(cap, old);
            cap.data = old.data;
            cap.imported = old.imported;
            cap.texcoords = old.texcoords;
            cap.cornerNormals = old.cornerNormals;
            if (!width) cap.tangents = old.tangents;
            faces[id] = cap;
        }
        if (this.skin) {
            const source = [...boundary.keys()];
            for (let i = this.vertices.length; i < vertices.length; i++) this.skin[i] = this.skin[source[(i-this.vertices.length)%count]];
        }
        this.neighbours = undefined;
        this.vertices = vertices;
        this.faces = faces;
        return Array.from({length:faces.length-start},(_,i)=>start+i);
    }

    /** One independent geometry per project material slot. Use new Mesh(geometry, materials[slot]).
     * Global faceId and vertexId survive partitioning. Empty solids return an empty map. */
    toMaterialGroups(options: MeshSnapshotOptions = {}): Map<number, MeshSnapshot> {
        const groups = new Map<number, number[]>();
        for (const [i,f] of this.faces.entries()) {
            const ids = groups.get(f.materialId);
            if (ids) ids.push(i);
            else groups.set(f.materialId,[i]);
        }
        const result = new Map<number, MeshSnapshot>();
        for (const [slot, ids] of groups) result.set(slot, this.snapshot(options,ids));
        return result;
    }

    /** Render snapshot. One vertex per polygon corner. Imported normals and UVs survive edits.
     * New walls have flat normals and planar UVs (one repeat/m). materialId is the project slot, default 0.
     * Uint32 faceId and vertexId map each render corner back to the editable topology. Boolean results also carry sourceMesh and sourceFaceId.
     * Raycaster returns hit.faceId and hit.materialId. Regenerate the snapshot after editing.
     * Check uvPrecision for losses when packing UV0. Use mapUv to rebase or project before rounding.
     * Tangent-bearing meshes use double XYZ and UV0 for new tangents (40 extra temporary bytes per vertex).
     * @example const g = solid.toGeometry({mapUv:({u,v})=>[u-1,v-1], requireUvArea:true}); // repeat sampling
     */
    toGeometry(options: MeshSnapshotOptions = {}): MeshSnapshot { return this.snapshot(options); }

    private snapshot(options: MeshSnapshotOptions, ids?: number[]): MeshSnapshot {
        const {mapUv,requireUvArea = false} = options;
        if (mapUv !== undefined && typeof mapUv !== "function") invalid(null,"mapUv must be a function");
        if (typeof requireUvArea !== "boolean") invalid(null,"requireUvArea must be boolean");
        const count = ids?.length ?? this.faces.length;
        let size = 0, elements = 0, generateTangents = !!mapUv;
        for (let i = 0; i < count; i++) {
            const f = this.faces[ids ? ids[i] : i];
            size += f.uv.length;
            elements += f.triangles.length;
            if (!f.tangents) generateTangents = true;
        }
        const g = new BufferGeometry();
        const uvPrecision: MeshSnapshot["uvPrecision"] = {maxError:0,degenerate:0,collapsed:0,flipped:0};
        const precise = this.withTangents && generateTangents ? {positions:new Float64Array(size*3),uvs:new Float64Array(size*2)} : null;
        const remapped = new Set<number>();
        const channel = (key: string, components = 1) => {
            const array = components === 1 ? new Uint32Array(size) : new Float32Array(size * components);
            g.setAttribute(key, new BufferAttribute(array, components));
            return array;
        };
        const positions = channel("position",3), normals = channel("normal",3), uv = channel("uv",2);
        const materials = channel("materialId"), faceIds = channel("faceId"), vertexIds = channel("vertexId");
        const sourceMeshes = channel("sourceMesh"), sourceFaces = channel("sourceFaceId");
        const attributes = Array.from(this.channels,([name,{offset,attr}])=>{
            const dst = storage(attr,size);
            g.setAttribute(name,dst);
            return {dst,offset};
        });
        const indices = size > 65536 ? new Uint32Array(elements) : new Uint16Array(elements);
        const groups = new Uint32Array(count);
        const skin = this.skin && new SkinBuilder();
        let cursor = 0, index = 0;
        for (let i = 0; i < count; i++) {
            const id = ids ? ids[i] : i, f = this.faces[id], base = cursor;
            const original = f.texcoords ?? f.uv, mapped = mapUv ? original.slice() : original;
            for (const ring of f.rings) for (const k of ring) {
                const corner = cursor - base, t = original[corner];
                if (f.data) for (const {dst,offset} of attributes) {
                    for (let j = 0; j < dst.itemSize; j++) dst.array[cursor*dst.itemSize+j] = f.data[corner][offset+j];
                }
                if (this.skin) skin!.append(this.skin[k]);
                materials[cursor] = f.materialId;
                faceIds[cursor] = id;
                vertexIds[cursor] = k;
                sourceMeshes[cursor] = f.sourceMesh;
                sourceFaces[cursor] = f.sourceFace;
                const p = this.vertices[k], n = f.cornerNormals?.[corner] ?? f.normal;
                positions[3*cursor] = p.x; positions[3*cursor+1] = p.y; positions[3*cursor+2] = p.z;
                normals[3*cursor] = n.x; normals[3*cursor+1] = n.y; normals[3*cursor+2] = n.z;
                if (mapUv) {
                    const value = mapUv({u:t[0],v:t[1],position:p.clone(),vertexId:k,faceId:id,materialId:f.materialId,
                        sourceMesh:f.sourceMesh,sourceFaceId:f.sourceFace});
                    if (value !== null) {
                        if (value?.length !== 2 || !Number.isFinite(value[0]) || !Number.isFinite(value[1])) invalid(id,`mapUv needs a finite pair or null at corner ${corner}`);
                        if (value[0] !== t[0] || value[1] !== t[1]) remapped.add(id);
                        mapped[corner] = [value[0],value[1]];
                    }
                }
                const [u,v] = mapped[corner];
                uv[2*cursor] = u; uv[2*cursor+1] = v;
                if (!Number.isFinite(uv[2*cursor]) || !Number.isFinite(uv[2*cursor+1])) invalid(id,`UV exceeds float32 at corner ${corner}`);
                uvPrecision.maxError = Math.max(uvPrecision.maxError,Math.abs(uv[2*cursor]-u),Math.abs(uv[2*cursor+1]-v));
                if (precise) {
                    precise.positions[3*cursor] = p.x; precise.positions[3*cursor+1] = p.y; precise.positions[3*cursor+2] = p.z;
                    precise.uvs[2*cursor] = u; precise.uvs[2*cursor+1] = v;
                }
                cursor++;
            }
            groups[i] = f.triangles.length/3;
            for (let j = 0; j < f.triangles.length; j+=3) {
                const a = f.triangles[j], b = f.triangles[j+1], c = f.triangles[j+2];
                const [x,y] = mapped[a], [u,v] = mapped[b], [s,t] = mapped[c];
                const det = (u-x)*(t-y)-(v-y)*(s-x);
                const i0 = (base+a)*2, i1 = (base+b)*2, i2 = (base+c)*2;
                const stored = (uv[i1]-uv[i0])*(uv[i2+1]-uv[i0+1])-(uv[i1+1]-uv[i0+1])*(uv[i2]-uv[i0]);
                const issue = !det ? "degenerate" : !stored ? "collapsed" : Math.sign(stored) !== Math.sign(det) ? "flipped" : null;
                if (issue) {
                    uvPrecision[issue]++;
                    uvPrecision.first ??= {faceId:id,triangle:index/3,issue};
                    if (requireUvArea) invalid(id,`UV0 ${issue} at snapshot triangle ${index/3}, use mapUv before float32 conversion`);
                }
                indices[index++] = base+a; indices[index++] = base+b; indices[index++] = base+c;
            }
        }
        g.setIndex(new BufferAttribute(indices,1));
        g.polygonTriangles = groups;
        skin?.bind(g);
        if (this.withTangents) {
            const tangents = precise ? g.computeTangents(precise).attributes.tangent.array : channel("tangent",4);
            let offset = 0;
            for (let i = 0; i < count; i++) {
                const f = this.faces[ids ? ids[i] : i];
                if (f.tangents && !remapped.has(ids ? ids[i] : i)) tangents.set(f.tangents,offset);
                offset += f.uv.length*4;
            }
        }
        return Object.assign(g,{uvPrecision});
    }

    /** Physics.addBody snapshot: shared XYZ vertices (metres), same float32 triangles and order as toGeometry.
     * For fixed topology, use `{ ...mesh.toStaticMesh(), shape: "refitMesh" }` and {@link RigidBody.updateMesh}.
     * Updates use the shared vertex order here. Render geometry may split vertices at seams. */
    toStaticMesh(): { shape: "mesh"; motion: "static"; vertices: number[]; indices: number[] } {
        const { vertices, indices } = this.triangleData("snapshot");
        return { shape: "mesh", motion: "static", vertices, indices };
    }

    private triangleData(target: "solver" | "snapshot") {
        const vertices: number[] = [], indices: number[] = [], faceIds: number[] = [];
        const parents: number[] = [], starts: number[] = [];
        for (const p of this.vertices) (target === "solver" ? p : rounded(p)).toArray(vertices, vertices.length);
        for (const [id, f] of this.faces.entries()) {
            const ids = f.rings.flat();
            for (const i of f.triangles) indices.push(ids[i]);
            if (target !== "solver") continue;
            // A shared solver face permits retriangulation across its diagonals. Preserve piecewise attribute
            // domains while mapping every solver triangle back to the same public polygon ID.
            for (let i = 0; i < f.triangles.length; i += 3) {
                if (!i || f.texcoords || f.cornerNormals || f.data || this.skin) {
                    parents.push(id);
                    starts.push(i);
                }
                faceIds.push(parents.length-1);
            }
        }
        return { vertices, indices, faceIds, parents, starts };
    }
}
