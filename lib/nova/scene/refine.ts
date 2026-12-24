import { BufferAttribute, BufferGeometry, type TypedArray } from "./geometry";
import { Vector3 } from "../math/vector";
import { NovaError } from "../errors";

function invalid(message: string): never { throw new NovaError("NV-GEOMETRY-0001", message); }

function allocate(attr: BufferAttribute, count: number): BufferAttribute {
    const length = attr.itemSize * count;
    if (length > 0xffffffff) invalid("attribute exceeds array capacity");
    const Data = attr.array.constructor as new (length: number) => TypedArray;
    return new BufferAttribute(new Data(length), attr.itemSize, attr.normalized);
}

const identifiers = new Set(["vertexId", "faceId", "materialId", "sourceMesh", "sourceFaceId"]);
function validate(g: BufferGeometry): void {
    const {position, vertexId} = g.attributes, index = g.index;
    if (!position || position.itemSize !== 3 || position.normalized || g.indexCount % 3) invalid("expected XYZ triangle geometry");
    if (index && (index.itemSize !== 1 || index.normalized || !index.array.every(i => Number.isInteger(i) && i >= 0 && i < position.count)))
        invalid("invalid triangle index layout or range");
    for (const [name, a] of Object.entries(g.attributes)) {
        if (a.count !== position.count || !Number.isInteger(a.itemSize) || a.itemSize <= 0) invalid(`invalid ${name} layout`);
        if (a.array instanceof Float32Array && !a.array.every(Number.isFinite)) invalid(`non-finite ${name} value`);
        if (identifiers.has(name) && (a.itemSize !== 1 || a.normalized || !a.array.every(v => Number.isInteger(v) && v >= 0 && v <= 0xffffffff)))
            invalid(`expected unsigned ${name} values`);
    }
    if (vertexId) {
        const first = new Map<number,number>();
        for (let i = 0; i < position.count; i++) {
            const id = vertexId.getX(i), j = first.get(id);
            if (j === undefined) first.set(id,i);
            else if (position.getX(i) !== position.getX(j) || position.getY(i) !== position.getY(j) || position.getZ(i) !== position.getZ(j))
                invalid(`conflicting positions for vertexId ${id}`);
        }
    }
}

/** Concatenate triangle geometries (网格合并) without welding positions. Every input must have matching
 * channel names, widths, typed arrays and normalization. Independent vertexId and faceId spaces are compacted
 * per input by default. Set sharedIds only to reconnect partitions of the same mesh, e.g. {@link EditableMesh.toMaterialGroups}.
 * Material, source IDs and custom channels retain their raw values. See {@link subdivideGeometry} for refinement.
 * @example const joined = mergeGeometries([...solid.toMaterialGroups().values()], {sharedIds:true});
 */
export function mergeGeometries(geometries: readonly BufferGeometry[], options: {sharedIds?: boolean} = {}): BufferGeometry {
    const out = new BufferGeometry(), parts = geometries.filter(g => g.vertexCount || g.indexCount || Object.keys(g.attributes).length);
    if (!parts.length) return out;
    const layout = Object.entries(parts[0].attributes);
    let count = 0, elements = 0;
    for (const [i,g] of parts.entries()) {
        validate(g);
        for (const [name,a] of layout) {
            const b = g.getAttribute(name);
            if (!b || a.itemSize !== b.itemSize || a.normalized !== b.normalized || a.array.constructor !== b.array.constructor)
                invalid(`merge input ${i} needs a matching ${name} channel`);
        }
        for (const name of Object.keys(g.attributes)) if (!Object.hasOwn(parts[0].attributes,name)) invalid(`merge input ${i} has extra channel ${name}`);
        count += g.vertexCount;
        elements += g.indexCount;
    }
    if (count > 0xffffffff || elements > 0xffffffff) invalid("merged mesh exceeds index capacity");
    for (const [name,a] of layout) {
        const compact = !options.sharedIds && (name === "vertexId" || name === "faceId");
        const channel = compact ? new BufferAttribute(new Uint32Array(count),1) : allocate(a,count);
        let offset = 0, next = 0;
        for (const g of parts) {
            const src = g.attributes[name].array;
            if (compact) {
                const ids = new Map<number,number>();
                for (const id of src) {
                    if (!ids.has(id)) ids.set(id,next++);
                    channel.array[offset++] = ids.get(id)!;
                }
            } else {
                channel.array.set(src,offset);
                offset += src.length;
            }
        }
        out.setAttribute(name,channel);
    }
    const indices = count > 65536 ? new Uint32Array(elements) : new Uint16Array(elements);
    let base = 0, at = 0;
    for (const g of parts) {
        for (let j = 0; j < g.indexCount; j++) indices[at++] = base + (g.index ? g.index.array[j] : j);
        base += g.vertexCount;
    }
    out.setIndex(new BufferAttribute(indices,1));
    if (options.sharedIds) validate(out);
    return out;
}

/** Linear triangle refinement. Select a level count or a maximum edge length. */
export interface SubdivisionOptions {
    /** Uniform splits, each level quadruples triangle count. Default one when maxEdge is absent. */
    levels?: number;
    /** Split only edges longer than this in local metres. Mutually exclusive with levels. */
    maxEdge?: number;
    /** Complete passes only. Default 8 million triangles. Source must already fit. */
    maxTriangles?: number;
    /** Per-channel midpoint rules on raw values. Float and normalized channels default to linear interpolation.
     * Varying integer labels need a rule. Position, normal, tangent and identity channels use fixed geometry rules. */
    interpolate?: Record<string, (a: readonly number[], b: readonly number[]) => readonly number[]>;
}

/** Actual refinement before any displacement, including the exact cost of a refused pass. */
export interface SubdivisionStats {
    /** Input triangle count. */
    sourceTriangles: number;
    triangles: number;
    vertices: number;
    passes: number;
    /** Longest actual edge in local metres before displacement. */
    longestEdge: number;
    /** True only when a complete pass would exceed maxTriangles. */
    limited: boolean;
    /** Exact total triangle count required to perform the next pass, present only when limited. */
    nextTriangles?: number;
}

function length2(p: TypedArray, i: number, j: number): number {
    const x = p[3*i]-p[3*j], y = p[3*i+1]-p[3*j+1], z = p[3*i+2]-p[3*j+2];
    return x*x+y*y+z*z;
}

function key(a: number, b: number): number | string {
    if (a > b) [a,b] = [b,a];
    return b < 0x4000000 ? a*0x4000000+b : `${a}:${b}`;
}

function refined(source: BufferGeometry, edges: number[], indices: Uint16Array | Uint32Array, rules: SubdivisionOptions["interpolate"]) {
    const count = source.vertexCount, out = new BufferGeometry().setIndex(new BufferAttribute(indices,1));
    const topology = source.attributes.vertexId;
    const newIds = new Map<number | string, number>();
    const used = topology && new Set(topology.array);
    let free = 0;
    for (const [name,attr] of Object.entries(source.attributes)) {
        const n = attr.itemSize, size = count + edges.length/2;
        const dest = name === "vertexId" ? new BufferAttribute(new Uint32Array(size),1) : allocate(attr,size);
        const data = dest.array, input = attr.array, rule = rules && Object.hasOwn(rules,name) ? rules[name] : undefined;
        const discrete = identifiers.has(name) || (!(input instanceof Float32Array) && !attr.normalized);
        data.set(input);
        for (let k = 0; k < edges.length; k+=2) {
            const a = edges[k]*n, b = edges[k+1]*n, m = (count+k/2)*n;
            if (name === "vertexId") {
                const edge = key(input[a],input[b]);
                if (!newIds.has(edge)) {
                    while (used.has(free)) free++;
                    if (free > 0xffffffff) invalid("vertexId capacity exhausted");
                    newIds.set(edge,free++);
                }
                data[m] = newIds.get(edge)!;
                continue;
            }
            const values = rule?.(Array.from(input.subarray(a,a+n)), Array.from(input.subarray(b,b+n)));
            if (rule && values?.length !== n) invalid(`midpoint rule for ${name} must return ${n} components`);
            for (let j = 0; j < n; j++) {
                const x = input[a+j], y = input[b+j];
                if (!rule && x !== y && (discrete || (name === "tangent" && j === 3))) invalid(`ambiguous ${name} on edge ${edges[k]}-${edges[k+1]}`);
                const v = values ? values[j] : (x+y)*0.5;
                data[m+j] = attr.normalized && !values ? Math.round(v) : v;
                if (!Number.isFinite(data[m+j]) || (values && !(data instanceof Float32Array) && data[m+j] !== v)) invalid(`invalid ${name} midpoint`);
            }
            if (name === "normal" || name === "tangent") {
                const length = Math.hypot(data[m],data[m+1],data[m+2]);
                if (!length) invalid(`undefined ${name} midpoint on edge ${edges[k]}-${edges[k+1]}`);
                for (let j = 0; j < 3; j++) data[m+j] /= length;
            }
            if (name === "position" && (!length2(data,m/3,a/3) || !length2(data,m/3,b/3)))
                invalid(`edge ${edges[k]}-${edges[k+1]} cannot be split at float32 precision`);
        }
        out.setAttribute(name,dest);
    }
    const {normal,tangent} = out.attributes;
    if (normal && tangent) {
        const t = new Vector3(), n = new Vector3();
        for (let i = count; i < tangent.count; i++) {
            n.fromBufferAttribute(normal,i).normalize();
            t.fromBufferAttribute(tangent,i);
            t.addScaledVector(n,-t.dot(n));
            if (!(t.lengthSq() > 1e-24)) invalid(`undefined tangent plane at vertex ${i}`);
            t.normalize();
            tangent.setXYZ(i,t.x,t.y,t.z);
        }
    }
    return out;
}

/** Linear subdivision (网格细分, 自适应细分) with shared midpoints, separate UV corners and stable face labels.
 * Preserves the piecewise planar surface. No smoothing of positions. Supply vertexId to link topology across seams.
 * Inspect subdivisionStats.limited and nextTriangles before using a budget-limited result. Inputs are unchanged.
 * See {@link displaceGeometry} for relief or {@link EditableMesh.fromGeometry} for local edits.
 * @example const finer = subdivideGeometry(mesh.geometry, {maxEdge:0.05, maxTriangles:200000});
 */
export function subdivideGeometry(source: BufferGeometry, options: SubdivisionOptions = {}): BufferGeometry & { subdivisionStats: SubdivisionStats } {
    validate(source);
    const {maxEdge, levels, maxTriangles = 8000000, interpolate} = options;
    if (levels !== undefined && maxEdge !== undefined) invalid("choose levels or maxEdge, not both");
    if (levels !== undefined && (!Number.isSafeInteger(levels) || levels < 0)) invalid("levels must be a nonnegative integer");
    if (maxEdge !== undefined && (!(maxEdge > 0) || !Number.isFinite(maxEdge))) invalid("maxEdge must be finite and positive");
    const sourceTriangles = source.indexCount/3;
    if (!Number.isSafeInteger(maxTriangles) || maxTriangles < sourceTriangles || maxTriangles < 1) invalid(`maxTriangles must fit ${sourceTriangles} source triangles`);
    const {normal,tangent,position} = source.attributes;
    if (!(position.array instanceof Float32Array)) invalid("subdivision needs float32 positions");
    for (const [attr,width] of [[normal,3],[tangent,4]] as const) if (attr && (!(attr.array instanceof Float32Array) || attr.itemSize !== width || attr.normalized))
        invalid(`expected ${width}-component float32 direction channel`);
    for (const name of Object.keys(interpolate ?? {})) {
        if (!Object.hasOwn(source.attributes,name) || identifiers.has(name) || ["normal","position","tangent"].includes(name) || typeof interpolate![name] !== "function")
            invalid(`invalid midpoint rule for ${name}`);
    }
    const origin = new Vector3(), u = new Vector3(), v = new Vector3(), parent = new Vector3(), child = new Vector3();
    function orientedArea(pos: TypedArray, a: number, b: number, c: number, out: Vector3): Vector3 {
        origin.fromArray(pos,a*3);
        return out.crossVectors(u.fromArray(pos,b*3).sub(origin),v.fromArray(pos,c*3).sub(origin));
    }
    let mesh = source, passes = 0, longest = 0, nextTriangles: number | undefined;
    for (;;) {
        const p = mesh.attributes.position.array, idx = mesh.index?.array, size = mesh.indexCount;
        const tri = (i: number) => idx ? idx[i] : i;
        const split = new Map<number | string, number>();
        const edges: number[] = [];
        let total = size/3;
        longest = 0;
        const limit = maxEdge !== undefined ? maxEdge*maxEdge : passes < (levels ?? 1) ? 0 : Infinity;
        for (let t = 0; t < size; t+=3) for (let j = 0; j < 3; j++) {
            const a = tri(t+j), b = tri(t+(j+1)%3), len = length2(p,a,b);
            if (!passes && !j && !orientedArea(p,a,b,tri(t+2),parent).lengthSq()) invalid(`degenerate source triangle ${t/3}`);
            longest = Math.max(longest,len);
            if (len <= limit) continue;
            total++; // one new triangle per incident side, including boundary and seam edges
            if (total > maxTriangles) continue;
            const k = key(a,b);
            if (!split.has(k)) {
                split.set(k,mesh.vertexCount + edges.length/2);
                edges.push(Math.min(a,b),Math.max(a,b));
            }
        }
        if (total === size/3) break;
        if (total > maxTriangles) { nextTriangles = total; break; }
        if (total*3 > 0xffffffff) invalid("subdivision exceeds index capacity");
        const indices = mesh.vertexCount+edges.length/2 > 65536 ? new Uint32Array(total*3) : new Uint16Array(total*3);
        const next = refined(mesh,edges,indices,interpolate), pos = next.attributes.position.array;
        const mid = (a: number,b: number) => split.get(key(a,b)) ?? -1;
        let cursor = 0;
        const emit = (a: number,b: number,c: number) => {
            if (!(orientedArea(pos,a,b,c,child).dot(parent) > 0)) invalid(`triangle ${cursor/3} collapses or flips at float32 precision`);
            indices[cursor++] = a; indices[cursor++] = b; indices[cursor++] = c;
        };
        const two = (a: number,b: number,c: number,ab: number,bc: number) => {
            emit(ab,b,bc);
            if (length2(pos,a,bc) < length2(pos,ab,c)) { emit(a,ab,bc); emit(a,bc,c); }
            else { emit(a,ab,c); emit(ab,bc,c); }
        };
        for (let t = 0; t < size; t+=3) {
            const a = tri(t), b = tri(t+1), c = tri(t+2), ab = mid(a,b), bc = mid(b,c), ca = mid(c,a);
            orientedArea(p,a,b,c,parent);
            if (ab >= 0 && bc >= 0 && ca >= 0) { emit(a,ab,ca); emit(ab,b,bc); emit(ca,bc,c); emit(ab,bc,ca); }
            else if (ab >= 0 && bc >= 0) two(a,b,c,ab,bc);
            else if (bc >= 0 && ca >= 0) two(b,c,a,bc,ca);
            else if (ca >= 0 && ab >= 0) two(c,a,b,ca,ab);
            else if (ab >= 0) { emit(a,ab,c); emit(ab,b,c); }
            else if (bc >= 0) { emit(b,bc,a); emit(bc,c,a); }
            else if (ca >= 0) { emit(c,ca,b); emit(ca,a,b); }
            else emit(a,b,c);
        }
        mesh = next;
        passes++;
    }
    if (mesh === source) {
        mesh = new BufferGeometry();
        for (const [name,attr] of Object.entries(source.attributes)) mesh.setAttribute(name,attr.clone());
        if (source.index) mesh.setIndex(source.index.clone());
    }
    mesh.name = source.name;
    const stats = {sourceTriangles, triangles:mesh.indexCount/3, vertices:mesh.vertexCount, passes, longestEdge:Math.sqrt(longest), limited:nextTriangles !== undefined, nextTriangles};
    return Object.assign(mesh,{subdivisionStats:stats});
}
