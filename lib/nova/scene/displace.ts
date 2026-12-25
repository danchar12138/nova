// Displacement baked into geometry : subdivides a mesh where its edges are long and moves the vertices along their normals by a height
// function or a height image. The result is an ordinary BufferGeometry with real triangles; `VirtualGeometry.bakeDisplaced` turns it into clusters.
import { BufferAttribute, BufferGeometry } from "./geometry";
import { NovaError } from "../errors";
import { subdivideGeometry, type SubdivisionOptions, type SubdivisionStats } from "./refine";

/** A height field as an image: `data` holds `width * height * channels` values, 0..255 for a Uint8Array and 0..1 for anything else. */
export interface HeightImage {
    data: ArrayLike<number>;
    width: number;
    height: number;
    /** Values per texel (default 1). */
    channels?: number;
    /** Which channel is the height (default 0). */
    channel?: number;
    /** The image repeats at its edges (default true); otherwise the edge texels are extended. */
    wrap?: boolean;
}

/** Height 0..1 (or any number: the displacement is `(height - bias) * scale`) at a uv and at the position the vertex had before it moved. */
export type HeightFunction = (u: number, v: number, x: number, y: number, z: number) => number;

/** Options of {@link displaceGeometry}. */
export interface DisplaceOptions {
    /** The height field: a function of the uv and the original position, or an image sampled bilinearly at the uv. */
    height: HeightFunction | HeightImage;
    /** Distance a vertex moves for a height of 1, in the units of the geometry. */
    scale: number;
    /** The height that does not move the surface (default 0.5: half of the relief goes in, half out). */
    bias?: number;
    /** Edges longer than this are split until none is (default: a tenth of the largest side of the bounding box). Smaller values give finer relief and more triangles. */
    maxEdge?: number;
    /** Complete refinement passes within this budget (default 8 million triangles). */
    maxTriangles?: number;
    /** Raw custom channel midpoint rules as in {@link subdivideGeometry}. */
    interpolate?: SubdivisionOptions["interpolate"];
    /** Conflicting targets at the same vertexId throw by default. Choose average to take the mean
     * over rendered copies or supply a function returning one local XYZ position per conflict. */
    seams?: "reject" | "average" | ((vertexId: number, targets: readonly (readonly [number, number, number])[]) => readonly [number, number, number]);
}

/** Refinement statistics before displacement, plus the number of conflicting shared targets resolved. */
export interface DisplaceStats extends SubdivisionStats {
    /** Number of distinct vertexId conflicts resolved by the project rule. */
    resolvedSeams: number;
}

function fail(message: string): never { throw new NovaError("NV-ASSET-0001", `displaceGeometry: ${message}`); }

function sampler(image: HeightImage): (u: number, v: number) => number {
    const { width: w, height: h } = image;
    const channels = image.channels ?? 1, channel = image.channel ?? 0, wrap = image.wrap ?? true;
    if (![w,h,channels].every(v => Number.isSafeInteger(v) && v > 0) || !Number.isInteger(channel) || channel < 0 || channel >= channels)
        fail("expected positive image dimensions, channel count and a valid channel index");
    const norm = image.data instanceof Uint8Array || image.data instanceof Uint8ClampedArray ? 1 / 255 : 1;
    if (image.data.length < w * h * channels) throw new NovaError("NV-ASSET-0001", `displaceGeometry: height image of ${w} x ${h} x ${channels} needs ${w * h * channels} values, got ${image.data.length}`);
    const at = (x: number, y: number): number => {
        if (wrap) { x = ((x % w) + w) % w; y = ((y % h) + h) % h; } else { x = Math.min(w - 1, Math.max(0, x)); y = Math.min(h - 1, Math.max(0, y)); }
        return image.data[(y * w + x) * channels + channel]! * norm;
    };
    return (u, v) => {
        const fx = u * w - 0.5, fy = v * h - 0.5;
        const x0 = Math.floor(fx), y0 = Math.floor(fy);
        const tx = fx - x0, ty = fy - y0;
        return (at(x0, y0) * (1 - tx) + at(x0 + 1, y0) * tx) * (1 - ty) + (at(x0, y0 + 1) * (1 - tx) + at(x0 + 1, y0 + 1) * tx) * ty;
    };
}

// Recompute the area-weighted normals only across explicit topology with matching
// original shading. Two nearby points, or two faces at a crease, never imply a weld.
function updateNormals(mesh: BufferGeometry, shading?: BufferAttribute): void {
    const {position,vertexId} = mesh.attributes, index = mesh.index?.array;
    const group = new Uint32Array(mesh.vertexCount), keys = new Map<string,number>();
    for (let i = 0; i < group.length; i++) {
        if (!vertexId) { group[i] = i; continue; }
        const id = vertexId.getX(i);
        const key = shading ? `${id}:${shading.getX(i)}:${shading.getY(i)}:${shading.getZ(i)}` : String(id);
        if (!keys.has(key)) keys.set(key,keys.size);
        group[i] = keys.get(key)!;
    }
    const sum = new Float64Array((vertexId ? keys.size : group.length)*3);
    for (let t = 0; t < mesh.indexCount; t+=3) {
        const a = index ? index[t] : t, b = index ? index[t+1] : t+1, c = index ? index[t+2] : t+2;
        const x = position.getX(a), y = position.getY(a), z = position.getZ(a);
        const ux = position.getX(b)-x, uy = position.getY(b)-y, uz = position.getZ(b)-z;
        const vx = position.getX(c)-x, vy = position.getY(c)-y, vz = position.getZ(c)-z;
        const nx = uy*vz-uz*vy, ny = uz*vx-ux*vz, nz = ux*vy-uy*vx;
        if (!(nx || ny || nz)) fail(`collapsed triangle ${t/3}`);
        for (const i of [a,b,c]) {
            const offset = group[i]*3;
            sum[offset] += nx; sum[offset+1] += ny; sum[offset+2] += nz;
        }
    }
    const normals = new Float32Array(mesh.vertexCount*3);
    for (let i = 0; i < group.length; i++) {
        const k = group[i]*3, length = Math.hypot(sum[k],sum[k+1],sum[k+2]);
        if (!length) fail(`undefined normal at vertex ${i}`);
        for (let j = 0; j < 3; j++) normals[i*3+j] = sum[k+j]/length;
    }
    mesh.setAttribute("normal",new BufferAttribute(normals,3));
}

/** Adaptive surface displacement (置换, 高度图). Refines with {@link subdivideGeometry}, then moves vertices
 * by (height - bias) * scale along unit normals. Image heights require UVs. Function heights get zero UVs if absent.
 * Sharp normals remain split. Share vertexId across UV seams and choose a seams rule for conflicting targets.
 * Returns a new mesh. Inspect displaceStats.limited before baking with {@link VirtualGeometry.bakeMeshes}.
 * @example const g = displaceGeometry(new PlaneGeometry(4,3), {height:(u,v)=>u*v, scale:0.08, maxEdge:0.02});
 */
export function displaceGeometry(source: BufferGeometry, options: DisplaceOptions): BufferGeometry & { displaceStats: DisplaceStats } {
    const {scale,bias = 0.5,seams = "reject",height} = options;
    if (!Number.isFinite(scale) || !Number.isFinite(bias)) fail("expected finite scale and bias");
    if (typeof seams !== "function" && seams !== "reject" && seams !== "average") fail("unknown seams rule");
    const uv = source.getAttribute("uv");
    if (uv && (uv.itemSize !== 2 || uv.normalized)) fail("expected raw two-component UVs");
    if (typeof height !== "function" && !uv) fail("an image height needs a uv attribute");
    if (source.attributes.tangent && !uv) fail("updating tangents needs a uv attribute");
    const sample = typeof height === "function" ? height : sampler(height);
    let maxEdge = options.maxEdge;
    if (maxEdge === undefined) {
        const p = source.getAttribute("position");
        if (!p || p.itemSize !== 3) fail("expected XYZ positions");
        let extent = 0;
        for (let j = 0; j < 3; j++) {
            let lo = Infinity, hi = -Infinity;
            for (let k = j; k < p.array.length; k+=3) { lo = Math.min(lo,p.array[k]); hi = Math.max(hi,p.array[k]); }
            extent = Math.max(extent,hi-lo);
        }
        maxEdge = extent/10;
    }
    const result = subdivideGeometry(source,{maxEdge,maxTriangles:options.maxTriangles,interpolate:options.interpolate});
    if (!result.attributes.normal) updateNormals(result);
    const {position,normal,uv:tex,vertexId} = result.attributes;
    const targets = new Float32Array(result.vertexCount*3), first = new Map<number,number>();
    const conflicts = new Map<number,number[]>();
    for (let i = 0; i < position.count; i++) {
        const x = position.getX(i), y = position.getY(i), z = position.getZ(i);
        const amount = (sample(tex?.getX(i) ?? 0,tex?.getY(i) ?? 0,x,y,z)-bias)*scale;
        const length = Math.hypot(normal.getX(i),normal.getY(i),normal.getZ(i));
        if (!length || !Number.isFinite(amount)) fail(`invalid height or normal at vertex ${i}`);
        for (let j = i*3; j < i*3+3; j++) {
            targets[j] = position.array[j]+normal.array[j]/length*amount;
            if (!Number.isFinite(targets[j])) fail(`position exceeds float32 at vertex ${i}`);
        }
        if (!vertexId) continue;
        const id = vertexId.getX(i), other = first.get(id);
        if (other === undefined) first.set(id,i);
        else if (targets[3*i] !== targets[3*other] || targets[3*i+1] !== targets[3*other+1] || targets[3*i+2] !== targets[3*other+2]) {
            if (seams === "reject") fail(`conflicting displacement on vertexId ${id}, supply a seams rule`);
            if (!conflicts.has(id)) conflicts.set(id,[]);
        }
    }
    if (conflicts.size) {
        for (let i = 0; i < position.count; i++) conflicts.get(vertexId.getX(i))?.push(i);
        for (const [id,indices] of conflicts) {
            const points = indices.map(i => [targets[i*3],targets[i*3+1],targets[i*3+2]] as const);
            const point = typeof seams === "function" ? seams(id,points)
                : [0,1,2].map(j => points.reduce((s,p) => s+p[j],0)/points.length);
            if (point?.length !== 3 || !point.every(v => Number.isFinite(Math.fround(v)))) fail(`invalid seam target for vertexId ${id}`);
            for (const i of indices) targets.set(point,3*i);
        }
    }
    if (targets.some((v,i) => v !== position.array[i])) {
        result.setAttribute("position",new BufferAttribute(targets,3));
        updateNormals(result,normal);
        if (result.attributes.tangent) result.computeTangents();
    }
    return Object.assign(result,{displaceStats:{...result.subdivisionStats,resolvedSeams:conflicts.size}});
}
