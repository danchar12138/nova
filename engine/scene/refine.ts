import { JointWeights, SkinBuilder } from "./skin-weights";
import { BufferAttribute, BufferGeometry, type TypedArray } from "./geometry";
import { controlFaces, convexParts } from "./control-faces";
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
    g.getAttribute("position"); // Materialize packed glTF streams only on CPU editing paths.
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
            else if (g.bakedSkin && !new JointWeights().add(g.bakedSkin,i).agrees(new JointWeights().add(g.bakedSkin,j)))
                invalid(`conflicting skin weights for vertexId ${id}`);
        }
    }
}

/** Concatenate triangle geometries (网格合并) without welding positions. Every input must have matching
 * channel names, widths, typed arrays and normalization. Independent vertexId and faceId spaces are compacted
 * per input by default. Set sharedIds only to reconnect partitions of the same mesh, e.g. {@link EditableMesh.toMaterialGroups}.
 * All skinned inputs must use the same joint palette. Mixing skinned and unskinned inputs fails.
 * Material, source IDs and custom channels retain their raw values. See {@link subdivideGeometry} for refinement.
 * @example const joined = mergeGeometries([...solid.toMaterialGroups().values()], {sharedIds:true});
 */
export function mergeGeometries(geometries: readonly BufferGeometry[], options: {sharedIds?: boolean} = {}): BufferGeometry {
    const out = new BufferGeometry(), parts = geometries.filter(g => g.vertexCount || g.indexCount || Object.keys(g.attributes).length);
    if (!parts.length) return out;
    for (const g of parts) validate(g);
    const skin = parts[0].bakedSkin && new SkinBuilder();
    const layout = Object.entries(parts[0].attributes);
    let count = 0, elements = 0;
    for (const [i,g] of parts.entries()) {
        if (!!g.bakedSkin !== !!skin) invalid(`merge input ${i} has incompatible skin, use BufferGeometry.setSkin with a shared palette`);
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
        if (skin) for (let i = 0; i < g.vertexCount; i++) skin.copy(g.bakedSkin!,i);
        base += g.vertexCount;
    }
    out.setIndex(new BufferAttribute(indices,1));
    if (parts.some(g => g.polygonTriangles)) {
        const counts = new Uint32Array(parts.reduce((n,g)=>n+(g.polygonTriangles?.length ?? g.indexCount/3),0));
        let face = 0;
        for (const g of parts) {
            if (g.polygonTriangles) {
                if (g.polygonTriangles.some(n=>!n) || g.polygonTriangles.reduce((a,b)=>a+b,0)*3 !== g.indexCount)
                    invalid("invalid polygonTriangles in merge input");
                counts.set(g.polygonTriangles,face);
                face += g.polygonTriangles.length;
            } else { counts.fill(1,face,face+g.indexCount/3); face += g.indexCount/3; }
        }
        out.polygonTriangles = counts;
    }
    skin?.bind(out);
    if (options.sharedIds) validate(out);
    return out;
}

/** Triangle refinement for {@link subdivideGeometry}. */
export interface SubdivisionOptions {
    /** Default linear preserves planes. Loop uses triangles. Catmull-Clark uses polygonTriangles, or triangles if absent. */
    scheme?: "linear" | "loop" | "catmull-clark";
    /** Catmull-Clark only. Split holes and concavities into convex groups on existing diagonals before the
     * first pass. Uses the original face plane for turn tests. No change to the input or later quad groups. */
    partition?: "convex";
    /** Smooth schemes only. Per-level position blend from linear (0) to full smoothing (1, default). Reduce for narrow faces near pinned corners. */
    strength?: number;
    /** Optional local fold prevention (防翻面) for Loop and Catmull-Clark. Fraction in (0,1] of each
     * linear child's signed area projected onto the parent plane. Tests both diagonals of each quad.
     * Halves smoothing locally across linked vertex IDs, including skin. Requires positive linear areas.
     * Uses linear placement after 24 reductions, errors if still unresolved after 32 rounds.
     * Extra position storage and validation passes. Omit for exact requested smoothing or an error. */
    minAreaRatio?: number;
    /** Smooth schemes only. Sharp edge endpoints use vertexId, or vertex indices if absent. Boundaries are always sharp.
     * Two sharp edges smooth along a crease, three or more pin the corner. An isolated end smooths normally. */
    creases?: readonly (readonly [number, number])[];
    /** Smooth schemes only. Also mark interior edges whose original face normals differ by at least this angle in radians (0, pi]. */
    creaseAngle?: number;
    /** Uniform splits. Catmull-Clark emits two triangles per control corner, others quadruple triangle count. Default one when maxEdge is absent. */
    levels?: number;
    /** Split only edges longer than this in local metres. Mutually exclusive with levels. */
    maxEdge?: number;
    /** Complete passes only. Default 8 million triangles. Source must already fit. */
    maxTriangles?: number;
    /** Per-channel midpoint rules on raw values. Float and normalized channels default to linear interpolation.
     * Varying integer labels need a rule. Position, normal, tangent and identity channels use fixed geometry rules. */
    interpolate?: Record<string, (a: readonly number[], b: readonly number[]) => readonly number[]>;
    /** Catmull-Clark face point rules, using all raw corner values in boundary order. Defaults match interpolate. */
    faceInterpolate?: Record<string, (corners: readonly (readonly number[])[]) => readonly number[]>;
}

/** Actual refinement before any displacement, including the exact cost of a refused pass. */
export interface SubdivisionStats {
    scheme: "linear" | "loop" | "catmull-clark";
    /** Explicit and angle-selected interior creases after completed levels, reusable with the returned mesh. */
    creases: readonly (readonly [number, number])[];
    /** With minAreaRatio, one record per completed level. Counts distinct topology vertices whose movement
     * was reduced. minimumStrength is the smallest applied fraction of full smoothing on that level. */
    smoothing?: readonly {reducedVertices:number; minimumStrength:number}[];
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

function refined(source: BufferGeometry, edges: number[], indices: Uint16Array | Uint32Array, rules: SubdivisionOptions["interpolate"],
                 smooth: boolean, faces: number[][] = [], faceRules?: SubdivisionOptions["faceInterpolate"]) {
    const count = source.vertexCount, out = new BufferGeometry().setIndex(new BufferAttribute(indices,1));
    const topology = source.attributes.vertexId;
    const newIds = new Map<number | string, number>();
    const used = topology && new Set(topology.array);
    let free = 0;
    function allocateId(): number {
        while (used.has(free)) free++;
        if (free > 0xffffffff) invalid("vertexId capacity exhausted");
        return free++;
    }
    for (const [name,attr] of Object.entries(source.attributes)) {
        if (smooth && (name === "normal" || name === "tangent")) continue;
        const n = attr.itemSize, size = count + edges.length/2 + faces.length;
        const dest = name === "vertexId" ? new BufferAttribute(new Uint32Array(size),1) : allocate(attr,size);
        const data = dest.array, input = attr.array, rule = rules && Object.hasOwn(rules,name) ? rules[name] : undefined;
        const discrete = identifiers.has(name) || (!(input instanceof Float32Array) && !attr.normalized);
        data.set(input);
        for (let k = 0; k < edges.length; k+=2) {
            const a = edges[k]*n, b = edges[k+1]*n, m = (count+k/2)*n;
            if (name === "vertexId") {
                const edge = key(input[a],input[b]);
                if (!newIds.has(edge)) {
                    newIds.set(edge,allocateId());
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
        const faceRule = faceRules && Object.hasOwn(faceRules,name) ? faceRules[name] : undefined;
        for (let f = 0; f < faces.length; f++) {
            const corners = faces[f], offset = (count+edges.length/2+f)*n;
            if (name === "vertexId") { data[offset] = allocateId(); continue; }
            const values = faceRule?.(corners.map(i=>Array.from(input.subarray(i*n,i*n+n))));
            if (faceRule && values?.length !== n) invalid(`face rule for ${name} must return ${n} components`);
            for (let j = 0; j < n; j++) {
                let sum = 0;
                for (const i of corners) {
                    if (!faceRule && discrete && input[i*n+j] !== input[corners[0]*n+j]) invalid(`ambiguous ${name} at face ${f}, supply faceInterpolate`);
                    sum += input[i*n+j];
                }
                const value = values ? values[j] : sum/corners.length;
                data[offset+j] = attr.normalized && !values ? Math.round(value) : value;
                if (!Number.isFinite(data[offset+j]) || (values && !(data instanceof Float32Array) && data[offset+j] !== value))
                    invalid(`invalid ${name} face point`);
            }
        }
        out.setAttribute(name,dest);
    }
    if (!smooth && source.bakedSkin) {
        const skin = source.bakedSkin, rows = new SkinBuilder();
        for (let i = 0; i < count; i++) rows.copy(skin,i);
        for (let k = 0; k < edges.length; k+=2)
            rows.append(new JointWeights().add(skin,edges[k],0.5).add(skin,edges[k+1],0.5));
        rows.bind(out);
    }
    if (smooth && !topology) {
        const ids = new Uint32Array(count + edges.length/2 + faces.length);
        for (let i = 0; i < ids.length; i++) ids[i] = i;
        out.setAttribute("vertexId",new BufferAttribute(ids,1));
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

type Creases = NonNullable<SubdivisionOptions["creases"]>;
const after = (i: number) => i%3 === 2 ? i-2 : i+1;
const before = (i: number) => i%3 === 0 ? i+2 : i-1;

// A fan is a connected set of triangle corners at a topology vertex. Never infer connectivity from coordinates.
function fans(size: number) {
    const parent = new Uint32Array(size);
    for (let i = 0; i < size; i++) parent[i] = i;
    function root(i: number): number {
        while (i !== parent[i]) { parent[i] = parent[parent[i]]; i = parent[i]; }
        return i;
    }
    return {root, join(a: number,b: number) { parent[root(a)] = root(b); }};
}

// One pair of directed sides per interior edge. The same fan and crease checks serve both stencils.
function smoothStep(g: BufferGeometry, creases: Creases, angle: number | undefined, strength: number,
                    out?: BufferGeometry, edges: number[] = [], cage?: Cage): Creases {
    const index = cage?.corners ?? g.index?.array, p = g.attributes.position.array, ids = g.attributes.vertexId?.array;
    const id = (i: number) => ids ? ids[i] : i, vertex = (i: number) => index ? index[i] : i;
    const at = (i: number) => id(vertex(i)), size = index?.length ?? g.indexCount;
    const next = (i: number) => cage ? cage.next[i] : after(i);
    const sides = new Map<number|string,number>(), mate = new Int32Array(size).fill(-1), fan = fans(size);
    const first = new Map<number,number>();
    for (let i = 0; i < size; i++) {
        const a = at(i), b = at(next(i)), k = key(a,b), j = sides.get(k);
        if (!first.has(a)) first.set(a,i);
        if (j === undefined) { sides.set(k,i); continue; }
        if (mate[j] >= 0 || at(j) === a || (!cage && at(before(j)) === at(before(i)))) invalid(`non-manifold or inconsistent edge ${a}-${b}`);
        mate[i] = j; mate[j] = i;
        fan.join(i,next(j)); fan.join(j,next(i));
    }
    for (let i = 0; i < size; i++) if (fan.root(i) !== fan.root(first.get(at(i))!)) invalid(`disconnected fan at vertex ${at(i)}`);
    const sharp = new Set<number|string>();
    for (const pair of creases) {
        if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(x => Number.isInteger(x) && x >= 0 && x <= 0xffffffff))
            invalid("expected crease pairs of unsigned vertex IDs");
        const k = key(pair[0],pair[1]);
        if (!sides.has(k)) invalid(`missing crease edge ${pair[0]}-${pair[1]}`);
        sharp.add(k);
    }
    const hard = new Uint32Array(size);
    // Skin and XYZ share the same stencil, including crease pins, smooth edge opposites and face points.
    const skin = g.bakedSkin;
    const jointSum = skin && out ? new Map<number,JointWeights>() : undefined;
    function add(a: number,b: number, crease: boolean) {
        const i = first.get(a)!;
        if (!crease && hard[i] >= 2) return;
        const j = 3*vertex(first.get(b)!);
        for (let d = 0; d < 3; d++) sum[3*i+d] += p[j+d];
        if (jointSum && skin) {
            if (!jointSum.has(i)) jointSum.set(i,new JointWeights());
            jointSum.get(i)!.add(skin,j/3);
        }
        count[i]++;
    }
    const u = new Vector3(), v = new Vector3(), w = new Vector3(), n = new Vector3(), m = new Vector3();
    function normal(i: number, target: Vector3) {
        if (cage) return target.copy(cage.normals[cage.owner[i]]);
        w.fromArray(p,3*vertex(i));
        return target.crossVectors(u.fromArray(p,3*vertex(next(i))).sub(w),v.fromArray(p,3*vertex(before(i))).sub(w)).normalize();
    }
    const result: [number,number][] = [];
    for (const [k,i] of sides) {
        const j = mate[i], a = at(i), b = at(next(i));
        if (j >= 0 && angle !== undefined) {
            normal(i,n); normal(j,m);
            if (Math.atan2(w.crossVectors(n,m).length(),n.dot(m)) >= angle) sharp.add(k);
        }
        if (j < 0) sharp.delete(k); // boundaries are implicit
        if (sharp.has(k) && !out) result.push([a,b]);
        if (j < 0 || sharp.has(k)) { hard[first.get(a)!]++; hard[first.get(b)!]++; }
    }
    if (!out) return result;
    const sum = new Float64Array(size*3), count = new Uint32Array(size);
    for (const [k,i] of sides) {
        const a = at(i), b = at(next(i)), crease = mate[i] < 0 || sharp.has(k);
        add(a,b,crease); add(b,a,crease);
    }
    const dest = out.attributes.position.array, newIds = out.attributes.vertexId.array;
    const centers = g.vertexCount + edges.length/2;
    const rows = skin && new SkinBuilder();
    const faceWeights = skin && cage?.rings.map(ring => {
        const row = new JointWeights();
        for (const r of ring) row.add(skin,r,1/ring.length);
        return row;
    });
    // Catmull-Clark: (F + 2R + (n-3)P)/n = (sum(face points) + sum(neighbours))/n² + (1-2/n)P.
    if (cage) for (let j = 0; j < size; j++) {
        const i = first.get(at(j))!;
        if (hard[i] >= 2) continue;
        const center = centers + cage.owner[j];
        if (faceWeights) jointSum!.get(i)!.mix(faceWeights[cage.owner[j]],1);
        for (let d = 0; d < 3; d++) sum[3*i+d] += dest[3*center+d];
    }
    for (let r = 0; r < g.vertexCount; r++) {
        const i = first.get(id(r));
        if (i === undefined || hard[i] >= 3) {
            if (skin) rows!.copy(skin,r);
            continue;
        }
        const degree = count[i];
        const polygon = cage && hard[i] < 2;
        const beta = strength * (hard[i] === 2 ? 1/8 : polygon ? 1/(degree*degree) :
            (5/8 - (3/8 + Math.cos(2*Math.PI/degree)/4)**2)/degree);
        const own = 1 - (polygon ? 2 : 1)*degree*beta;
        if (skin) rows!.append(new JointWeights().add(skin,r,own).mix(jointSum!.get(i)!,beta));
        for (let d = 0; d < 3; d++) dest[3*r+d] = own*p[3*r+d] + beta*sum[3*i+d];
    }
    const seen = new Set<number>();
    for (let e = 0; e < edges.length; e+=2) {
        const a = edges[e], b = edges[e+1], k = key(id(a),id(b)), i = sides.get(k)!, j = mate[i];
        if (skin && (j < 0 || sharp.has(k))) rows!.append(new JointWeights().add(skin,a,0.5).add(skin,b,0.5));
        if (j < 0) continue;
        const r = g.vertexCount + e/2;
        if (sharp.has(k)) {
            const mid = newIds[r];
            if (!seen.has(mid)) { result.push([id(a),mid],[mid,id(b)]); seen.add(mid); }
        } else if (cage) {
            const c = centers + cage.owner[i], d = centers + cage.owner[j];
            if (skin) rows!.append(new JointWeights().add(skin,a,(2-strength)/4).add(skin,b,(2-strength)/4)
                .mix(faceWeights![c-centers],strength/4).mix(faceWeights![d-centers],strength/4));
            for (let t = 0; t < 3; t++) dest[3*r+t] = ((2-strength)*(p[3*a+t]+p[3*b+t]) + strength*(dest[3*c+t]+dest[3*d+t]))/4;
        } else {
            const c = vertex(before(i)), d = vertex(before(j));
            if (skin) rows!.append(new JointWeights().add(skin,a,(4-strength)/8).add(skin,b,(4-strength)/8)
                .add(skin,c,strength/8).add(skin,d,strength/8));
            for (let t = 0; t < 3; t++) dest[3*r+t] = ((4-strength)*(p[3*a+t]+p[3*b+t]) + strength*(p[3*c+t]+p[3*d+t]))/8;
        }
    }
    if (faceWeights) for (const row of faceWeights) rows!.append(row);
    rows?.bind(out);
    return result;
}

interface Cage {
    corners: Uint32Array;
    owner: Uint32Array;
    next: Uint32Array;
    rings: number[][];
    normals: Vector3[];
}

function polygonCage(mesh: BufferGeometry, partition: boolean): Cage {
    const rings: number[][] = [], normals: Vector3[] = [];
    const idx = mesh.index?.array, ids = mesh.attributes.vertexId, pos = mesh.attributes.position;
    let count = 0, face = 0;
    for (const control of controlFaces(mesh)) {
        const {normal,start,end} = control;
        let pieces = control.rings;
        if (ids) {
            const all = pieces.length === 1 ? pieces[0] : pieces.flat();
            if (new Set(all.map(i=>ids.getX(i))).size !== all.length) invalid(`repeated vertexId in polygon ${face}`);
        }
        if (partition && end-start > 3) {
            const triangles = Array.from({length:end-start},(_,i)=>idx ? idx[start+i] : start+i);
            const parts = convexParts(triangles,normal,(i,out)=>out.fromBufferAttribute(pos,i));
            if (parts.length > 1) pieces = parts.map(part=>part.ring);
        } else if (pieces.length !== 1) invalid(`Catmull-Clark polygon ${face} contains holes. Use partition:"convex" or EditableMesh.partitionFaces`);
        for (const ring of pieces) { rings.push(ring); normals.push(normal); count += ring.length; }
        face++;
    }
    const cage: Cage = {corners:new Uint32Array(count),owner:new Uint32Array(count),next:new Uint32Array(count),rings,normals};
    let offset = 0;
    for (const [f,ring] of rings.entries()) {
        cage.corners.set(ring,offset);
        for (let j = 0; j < ring.length; j++) {
            cage.owner[offset+j] = f;
            cage.next[offset+j] = offset+(j+1)%ring.length;
        }
        offset += ring.length;
    }
    return cage;
}

// Compare to the linear child on this pass. Testing the other diagonal also keeps a reflex quad from
// becoming the next pass's control face. Collect an entire round before changing any shared positions.
function limitSmoothing(source: BufferGeometry, out: BufferGeometry, edges: number[], cage: Cage | undefined,
                        linear: Float32Array, ratio: number, strength: number, level: number) {
    const idx = out.index!.array, pos = out.attributes.position.array, ids = out.attributes.vertexId.array;
    const origin = new Vector3(), u = new Vector3(), v = new Vector3(), cross = new Vector3(), normal = new Vector3();
    const area = (p: TypedArray, i: number, j: number, k: number) => {
        origin.fromArray(p,i*3);
        return cross.crossVectors(u.fromArray(p,j*3).sub(origin),v.fromArray(p,k*3).sub(origin));
    };
    const src = source.index?.array, read = (i: number) => src ? src[i] : i;
    const reduced = new Map<number,number>(), dirty = new Set<number>();
    let goal: TypedArray | undefined, minimum = 1;
    function check(i: number, j: number, k: number, parent: number) {
        const a = idx[i], b = idx[j], c = idx[k];
        const reference = area(linear,a,b,c).dot(normal);
        if (!(reference > 0)) invalid(`level ${level}, parent ${parent} has a nonpositive linear child area. Check precision, partition concave faces or repair the input`);
        if (area(pos,a,b,c).dot(normal) >= ratio*reference) return;
        for (const r of [a,b,c]) {
            const t = r*3;
            if (pos[t] !== linear[t] || pos[t+1] !== linear[t+1] || pos[t+2] !== linear[t+2]) dirty.add(ids[r]);
        }
    }
    for (let round = 0; ; round++) {
        dirty.clear();
        if (cage) {
            for (let j = 0; j < idx.length; j += 6) {
                const f = cage.owner[j/6]; normal.copy(cage.normals[f]);
                check(j,j+1,j+2,f); check(j,j+2,j+5,f);
                check(j+1,j+2,j+5,f); check(j+1,j+5,j,f);
            }
        } else {
            for (let j = 0; j < idx.length; j += 12) {
                const t = j/4;
                normal.copy(area(source.attributes.position.array,read(t),read(t+1),read(t+2)));
                for (let i = j; i < j+12; i+=3) check(i,i+1,i+2,j/12);
            }
        }
        if (!dirty.size) break;
        if (round >= 32) invalid(`level ${level} cannot meet minAreaRatio within 32 rounds. Reduce strength or repair narrow faces`);
        goal ??= pos.slice();
        for (const id of dirty) {
            const previous = reduced.get(id) ?? 1;
            const factor = previous <= 2**-23 ? 0 : previous * 0.5;
            reduced.set(id,factor); minimum = Math.min(minimum,factor);
        }
        for (let i = 0; i < ids.length; i++) if (dirty.has(ids[i])) {
            const factor = reduced.get(ids[i])!;
            for (let k = 3*i; k < 3*i+3; k++) pos[k] = linear[k] + (goal[k]-linear[k])*factor;
        }
    }
    const skin = source.bakedSkin, smoothed = out.bakedSkin;
    if (skin && smoothed && reduced.size) {
        const rows = new SkinBuilder();
        for (let i = 0; i < ids.length; i++) {
            const factor = reduced.get(ids[i]);
            if (factor === undefined) { rows.copy(smoothed,i); continue; }
            const row = new JointWeights().add(smoothed,i,factor);
            if (i < source.vertexCount) row.add(skin,i,1-factor);
            else {
                const e = (i-source.vertexCount)*2;
                row.add(skin,edges[e],(1-factor)/2).add(skin,edges[e+1],(1-factor)/2);
            }
            rows.append(row);
        }
        rows.bind(out);
    }
    return {reducedVertices:reduced.size,minimumStrength:strength*minimum};
}

// Join normals across UV and label seams. Only split a render vertex if it actually spans different shading fans.
function shadeSurface(g: BufferGeometry, creases: Creases, quad: boolean, authored = false): void {
    const idx = g.index!.array, ids = g.attributes.vertexId.array, p = g.attributes.position.array;
    const sharp = new Set(creases.map(([a,b]) => key(a,b))), ends = new Set(creases.flat());
    const fan = fans(idx.length), first = new Map<number,number>(), paired = new Map<number|string,number>();
    for (let i = 0; i < idx.length; i++) {
        const a = ids[idx[i]], b = ids[idx[after(i)]], j = first.get(a);
        if (j === undefined) first.set(a,i);
        else if (!ends.has(a)) fan.join(i,j);
        if (!ends.has(a) && !ends.has(b)) continue;
        const k = key(a,b);
        if (sharp.has(k)) continue;
        const other = paired.get(k);
        if (other === undefined) paired.set(k,i);
        else { fan.join(i,after(other)); fan.join(other,after(i)); paired.delete(k); }
    }
    const sum = new Float64Array(idx.length*3);
    const a = new Vector3(), u = new Vector3(), v = new Vector3(), normal = new Vector3(), cross = new Vector3();
    // Each child quad is emitted as (A,B,C), (A,C,D). Weight its four corners once, independent of the draw diagonal.
    const order = quad ? [0,1,2,5] : [0,1,2];
    for (let base = 0; base < idx.length; base += quad ? 6 : 3) {
        const corner = (j: number) => base+order[j%order.length];
        u.fromArray(p,3*idx[corner(2)]).sub(a.fromArray(p,3*idx[base]));
        v.fromArray(p,3*idx[quad ? corner(3) : base]).sub(a.fromArray(p,3*idx[corner(1)]));
        normal.crossVectors(u,v).normalize();
        for (let j = 0; j < order.length; j++) {
            const i = corner(j), k = 3*fan.root(i);
            if (authored) {
                normal.fromBufferAttribute(g.attributes.normal,idx[i]).normalize();
                if (!normal.lengthSq()) invalid(`undefined input normal at vertex ${idx[i]}`);
            }
            a.fromArray(p,3*idx[i]);
            u.fromArray(p,3*idx[corner(j+1)]).sub(a); v.fromArray(p,3*idx[corner(j+order.length-1)]).sub(a);
            const weight = Math.atan2(cross.crossVectors(u,v).length(),u.dot(v));
            sum[k] += normal.x*weight; sum[k+1] += normal.y*weight; sum[k+2] += normal.z*weight;
        }
    }
    const count = g.vertexCount, group = new Int32Array(count).fill(-1), copies: number[] = [], extra = new Map<number|string,number>();
    let remap = idx;
    for (let i = 0; i < idx.length; i++) {
        const r = idx[i], root = fan.root(i);
        if (group[r] === -1) group[r] = root;
        if (group[r] === root) continue;
        const k = key(r,count+root);
        if (!extra.has(k)) { extra.set(k,count+copies.length); copies.push(r); }
        if (!(remap instanceof Uint32Array)) {
            if (count+copies.length > 65536) remap = new Uint32Array(remap);
            else if (!(remap instanceof Uint16Array)) remap = new Uint16Array(remap);
        }
        remap[i] = extra.get(k)!;
    }
    if (copies.length) {
        const skin = g.bakedSkin;
        for (const [name,attr] of Object.entries(g.attributes)) {
            const dst = allocate(attr,count+copies.length), n = attr.itemSize;
            dst.array.set(attr.array);
            for (let i = 0; i < copies.length; i++) dst.array.set(attr.array.subarray(copies[i]*n,(copies[i]+1)*n),(count+i)*n);
            g.setAttribute(name,dst);
        }
        if (skin) {
            const rows = new SkinBuilder();
            for (let i = 0; i < count; i++) rows.copy(skin,i);
            for (const i of copies) rows.copy(skin,i);
            rows.bind(g);
        }
        const groups = g.polygonTriangles;
        g.setIndex(new BufferAttribute(remap,1));
        g.polygonTriangles = groups;
    }
    const normals = new BufferAttribute(new Float32Array(g.vertexCount*3),3);
    for (let i = 0; i < remap.length; i++) {
        const r = remap[i];
        normal.fromArray(sum,3*fan.root(i)).normalize();
        if (!normal.lengthSq()) invalid(`undefined surface normal at vertex ${r}`);
        normals.setXYZ(r,normal.x,normal.y,normal.z);
    }
    for (let i = 0; i < count; i++) if (group[i] === -1) {
        const corner = first.get(ids[i]);
        if (corner !== undefined) normals.setXYZ(i,normals.getX(remap[corner]),normals.getY(remap[corner]),normals.getZ(remap[corner]));
    }
    g.setAttribute("normal",normals);
}

/** Rebuild angle-weighted normals across UV and material seams (平滑法线、保留硬边) without moving vertices.
 * Returns a new mesh. Adjacent triangles share topology by vertexId or index, never by coordinates.
 * By default use triangle normals. Set source:"corners" to average existing normals instead, preserving
 * analytic profiles such as {@link EditableMesh.bevelFace}. Crease angles always use geometry.
 * To round the silhouette itself use {@link EditableMesh.bevelEdges} before smoothing.
 * Split render vertices at explicit crease pairs and angles >= creaseAngle radians. Requires a manifold
 * triangle fan per vertex. Rebuilds tangents if present. Keeps triangle order and polygon groups.
 * @example const shaded = smoothNormals(solid.toGeometry(), {creaseAngle:Math.PI/4});
 */
export function smoothNormals(source: BufferGeometry, options: Pick<SubdivisionOptions,"creases"|"creaseAngle"> & {
    source?: "triangles" | "corners";
} = {}): BufferGeometry {
    const mode = options.source ?? "triangles";
    if (mode !== "triangles" && mode !== "corners") invalid("expected triangles or corners as normal source");
    if (mode === "corners" && !source.getAttribute("normal")) invalid("corner smoothing requires input normals");
    // The zero-step Loop path already validates the fan, resolves sharp edges and copies all channels.
    const {creaseAngle, creases} = options;
    const {mesh, stats} = refine(source, {scheme:"loop", levels:0, creaseAngle, creases,
        maxTriangles:Math.max(1,source.indexCount/3)});
    if (!mesh.index || !mesh.attributes.vertexId) {
        const seq = (n: number) => new BufferAttribute(Uint32Array.from({length:n}, (_,i) => i), 1);
        if (!mesh.index) {
            const groups = mesh.polygonTriangles;
            mesh.setIndex(seq(mesh.vertexCount));
            mesh.polygonTriangles = groups;
        }
        if (!mesh.attributes.vertexId) mesh.setAttribute("vertexId",seq(mesh.vertexCount));
    }
    // Input polygons can have holes or arbitrary triangulations. Do not assume a quad diagonal.
    shadeSurface(mesh, stats.creases, false, mode === "corners");
    if (mesh.attributes.tangent) mesh.computeTangents();
    return mesh;
}

/** Triangle subdivision (网格细分, 自适应细分, 平滑细分, 折痕). Linear by default. Choose scheme:"loop" for
 * triangle cages or scheme:"catmull-clark" for polygon subdivision (多边形细分). The latter follows
 * {@link BufferGeometry.polygonTriangles}, keeps quad groups across levels and requires simple faces without holes.
 * Set partition:"convex" for holes and concave caps (凸分区), or use {@link EditableMesh.partitionFaces}
 * to choose specific faces. Retained diagonals become control edges and affect smoothing.
 * Smooth schemes use uniform levels, angle-weighted normals and rebuilt tangents (if present, requires UV).
 * Link UV or material seams by vertexId. UVs and custom data stay face-local. Use creases or creaseAngle for hard edges.
 * Skin weights (蒙皮细分) follow the position stencil by palette ID, including face points and creases.
 * No influence pruning. Linked vertexIds need consistent weights. Morph targets are separate from the bind mesh.
 * Loop depends on triangle diagonals and may shrink or skew the shape. Each level rejects flipped or collapsed
 * children. Global intersections and the limit surface are not evaluated.
 * Inspect subdivisionStats.limited and nextTriangles before using a budget-limited result. Inputs are unchanged.
 * See {@link displaceGeometry} for relief or {@link EditableMesh.fromGeometry} for local edits.
 * @example const rounded = subdivideGeometry(new BoxGeometry(), {scheme:"catmull-clark", levels:3});
 * @example const cut = subdivideGeometry(panel, {scheme:"catmull-clark", partition:"convex", minAreaRatio:0.1});
 * @example const smooth = subdivideGeometry(g, {scheme:"loop", levels:2, creaseAngle:Math.PI/3});
 * @example const finer = subdivideGeometry(mesh.geometry, {maxEdge:0.05, maxTriangles:200000});
 */
export function subdivideGeometry(source: BufferGeometry, options: SubdivisionOptions = {}): BufferGeometry & { subdivisionStats: SubdivisionStats } {
    const {mesh, stats} = refine(source, options);
    return Object.assign(mesh,{subdivisionStats:stats});
}

function refine(source: BufferGeometry, options: SubdivisionOptions) {
    validate(source);
    const {maxEdge, levels, maxTriangles = 8000000, interpolate} = options;
    const {scheme = "linear", creaseAngle, strength = 1} = options;
    const polygons = scheme === "catmull-clark", smooth = scheme === "loop" || polygons;
    if (options.partition !== undefined && (!polygons || options.partition !== "convex")) invalid('partition requires scheme:"catmull-clark" and value "convex"');
    if (!smooth && scheme !== "linear") invalid("unknown subdivision scheme");
    if (!smooth && (options.creases !== undefined || creaseAngle !== undefined || options.strength !== undefined))
        invalid("creases, creaseAngle and strength require loop or catmull-clark");
    if (!Number.isFinite(strength) || strength < 0 || strength > 1) invalid("strength must be in [0,1]");
    if (smooth && maxEdge !== undefined) invalid(`${scheme} needs uniform levels, remove maxEdge`);
    if (creaseAngle !== undefined && !(creaseAngle > 0 && creaseAngle <= Math.PI && Number.isFinite(creaseAngle)))
        invalid("creaseAngle must be in (0, pi] radians");
    const ratio = options.minAreaRatio;
    if (ratio !== undefined && (!smooth || !Number.isFinite(ratio) || ratio <= 0 || ratio > 1))
        invalid("minAreaRatio needs loop or catmull-clark and a fraction in (0,1]");
    const smoothing: {reducedVertices:number;minimumStrength:number}[] = [];
    let creases = options.creases ?? [];
    if (levels !== undefined && maxEdge !== undefined) invalid("choose levels or maxEdge, not both");
    if (levels !== undefined && (!Number.isSafeInteger(levels) || levels < 0)) invalid("levels must be a nonnegative integer");
    if (maxEdge !== undefined && (!(maxEdge > 0) || !Number.isFinite(maxEdge))) invalid("maxEdge must be finite and positive");
    const sourceTriangles = source.indexCount/3;
    if (!Number.isSafeInteger(maxTriangles) || maxTriangles < sourceTriangles || maxTriangles < 1) invalid(`maxTriangles must fit ${sourceTriangles} source triangles`);
    const {normal,tangent,position} = source.attributes;
    const uv = source.attributes.uv;
    if (smooth && tangent && (!uv || uv.itemSize !== 2 || uv.normalized)) invalid(`${scheme} tangents need raw two-component UVs`);
    if (!(position.array instanceof Float32Array)) invalid("subdivision needs float32 positions");
    for (const [attr,width] of [[normal,3],[tangent,4]] as const) if (attr && (!(attr.array instanceof Float32Array) || attr.itemSize !== width || attr.normalized))
        invalid(`expected ${width}-component float32 direction channel`);
    if (!polygons && options.faceInterpolate) invalid("faceInterpolate needs catmull-clark");
    for (const rules of [interpolate,options.faceInterpolate]) for (const name of Object.keys(rules ?? {})) {
        if (!Object.hasOwn(source.attributes,name) || identifiers.has(name) || ["normal","position","tangent"].includes(name) || typeof rules![name] !== "function")
            invalid(`invalid interpolation rule for ${name}`);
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
        const cage = polygons && (!passes || passes < (levels ?? 1)) ? polygonCage(mesh,!passes && options.partition === "convex") : undefined;
        let total = size/3;
        longest = 0;
        const limit = maxEdge !== undefined ? maxEdge*maxEdge : passes < (levels ?? 1) ? 0 : Infinity;
        for (let t = 0; t < size; t+=3) for (let j = 0; j < 3; j++) {
            const a = tri(t+j), b = tri(t+(j+1)%3), len = length2(p,a,b);
            if (!passes && !j && !orientedArea(p,a,b,tri(t+2),parent).lengthSq()) invalid(`degenerate source triangle ${t/3}`);
            longest = Math.max(longest,len);
            if (polygons || len <= limit) continue;
            total++; // one new triangle per incident side, including boundary and seam edges
            if (total > maxTriangles) continue;
            const k = key(a,b);
            if (!split.has(k)) {
                split.set(k,mesh.vertexCount + edges.length/2);
                edges.push(Math.min(a,b),Math.max(a,b));
            }
        }
        if (cage && passes < (levels ?? 1)) {
            total = 2*cage.corners.length;
            if (total <= maxTriangles) for (let i = 0; i < cage.corners.length; i++) {
                const a = cage.corners[i], b = cage.corners[cage.next[i]], k = key(a,b);
                if (!split.has(k)) {
                    split.set(k,mesh.vertexCount + edges.length/2);
                    edges.push(Math.min(a,b),Math.max(a,b));
                }
            }
        }
        if (smooth && !passes && (total === size/3 || total > maxTriangles))
            creases = smoothStep(mesh,creases,creaseAngle,strength,undefined,[],cage);
        if (total === size/3) break;
        if (total > maxTriangles) { nextTriangles = total; break; }
        if (total*3 > 0xffffffff) invalid("subdivision exceeds index capacity");
        const indices = mesh.vertexCount+edges.length/2+(cage?.rings.length ?? 0) > 65536 ? new Uint32Array(total*3) : new Uint16Array(total*3);
        const next = refined(mesh,edges,indices,interpolate,smooth,cage?.rings,options.faceInterpolate), pos = next.attributes.position.array;
        const linear = ratio === undefined ? undefined : (pos as Float32Array).slice();
        if (smooth) creases = smoothStep(mesh,creases,passes ? undefined : creaseAngle,strength,next,edges,cage);
        const mid = (a: number,b: number) => split.get(key(a,b)) ?? -1;
        let cursor = 0, parentFace = 0;
        const emit = (a: number,b: number,c: number) => {
            if (!linear && !(orientedArea(pos,a,b,c,child).dot(parent) > 0)) {
                if (smooth) invalid(`${scheme} level ${passes+1}, parent ${parentFace}, child ${cursor/3} collapses or flips. Check creases, partition concave faces or use minAreaRatio to limit smoothing`);
                invalid(`triangle ${cursor/3} collapses or flips at float32 precision`);
            }
            indices[cursor++] = a; indices[cursor++] = b; indices[cursor++] = c;
        };
        const two = (a: number,b: number,c: number,ab: number,bc: number) => {
            emit(ab,b,bc);
            if (length2(pos,a,bc) < length2(pos,ab,c)) { emit(a,ab,bc); emit(a,bc,c); }
            else { emit(a,ab,c); emit(ab,bc,c); }
        };
        if (cage) {
            next.polygonTriangles = new Uint32Array(total/2).fill(2);
            for (const [f,ring] of cage.rings.entries()) {
                parentFace = f;
                parent.copy(cage.normals[f]);
                const center = mesh.vertexCount + edges.length/2 + f;
                for (let j = 0; j < ring.length; j++) {
                    const a = ring[j], b = ring[(j+1)%ring.length], d = ring[(j+ring.length-1)%ring.length];
                    emit(a,mid(a,b),center); emit(a,center,mid(a,d));
                }
            }
        } else for (let t = 0; t < size; t+=3) {
            parentFace = t/3;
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
        if (linear) smoothing.push(limitSmoothing(mesh,next,edges,cage,linear,ratio!,strength,passes+1));
        mesh = next;
        passes++;
    }
    if (mesh === source) {
        mesh = new BufferGeometry();
        for (const [name,attr] of Object.entries(source.attributes)) mesh.setAttribute(name,attr.clone());
        if (source.index) mesh.setIndex(source.index.clone());
        mesh.polygonTriangles = source.polygonTriangles?.slice();
        if (source.bakedSkin) mesh.bindInfluences(source.bakedSkin.words.slice(),false);
    }
    if (smooth && passes) {
        shadeSurface(mesh,creases,polygons);
        if (tangent) mesh.computeTangents();
    }
    mesh.name = source.name;
    const stats: SubdivisionStats = {scheme, creases, sourceTriangles, triangles:mesh.indexCount/3, vertices:mesh.vertexCount, passes, longestEdge:Math.sqrt(longest), limited:nextTriangles !== undefined, nextTriangles};
    if (ratio !== undefined) stats.smoothing = smoothing;
    return {mesh, stats};
}
