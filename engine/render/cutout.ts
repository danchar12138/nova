import { BufferUsage, createBuffer } from "../gpu";
import { attributeValue, collectEdits, geometryLayoutVersion, type BufferAttribute, type BufferGeometry } from "../scene/geometry";
import { MeshBasicMaterial, MeshStandardMaterial } from "../scene/material";
import type { Mesh } from "../scene/mesh";
import type { Texture } from "../scene/texture";
import { isVirtualTexture } from "../scene/virtualtexture";
import type { BakedGeometry } from "../assets/gltf";
import type { DeformedGeometry } from "../anim";
import type { GpuGeometry, GpuGeometryCache } from "./gpuscene";

// Only the built-in level-zero alpha test in rtscene is eligible. Keep all nonzero
// texels (regardless of cutoff or vertex modulation) and a bilinear safety margin.
type Bounds = [number, number, number, number];
function support(t: Texture): Bounds | null {
    const { width: w, height: h, data } = t;
    if (!data || !Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1 || data.byteLength < w*h*4) return null;
    const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    let x0 = w, y0 = h, x1 = -1, y1 = -1;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        if (!bytes[(y*w+x)*4+3]) continue;
        x0 = Math.min(x0,x); y0 = Math.min(y0,y); x1 = Math.max(x1,x); y1 = Math.max(y1,y);
    }
    if (x1 < 0) return null;
    // A repeated edge can contribute at the opposite side of the tile.
    if (x0 === 0 || x1 === w-1) { x0 = 0; x1 = w-1; }
    if (y0 === 0 || y1 === h-1) { y0 = 0; y1 = h-1; }
    const b: Bounds = [Math.max(0,x0-2)/w,Math.max(0,y0-2)/h,Math.min(w,x1+3)/w,Math.min(h,y1+3)/h];
    return (b[2]-b[0])*(b[3]-b[1]) < .95 ? b : null;
}

// Each barycentric coordinate is affine in UV. Its minimum on the support box
// bounds every possible accepted hit from below. Subtracting the three minima
// leaves a similar triangle, preserving primitive order, winding and source data.
function compact(g: BufferGeometry, t: Texture, box: Bounds): GpuGeometry | null {
    const packed = "isBakedGeometry" in g ? g as BakedGeometry : null;
    const uv = g.attributes[t.channel ? "uv1" : "uv"];
    const n = g.indexCount, count = g.vertexCount;
    if ((!packed && (!uv || uv.itemSize !== 2 || uv.count !== count)) || n % 3 || !n) return null;
    const indices = packed?.bakedIndices ?? g.index?.array, bounds = new Float32Array(n);
    const offset = t.channel ? 12 : 6;
    const u = [0,0,0], v = [0,0,0], lower = [0,0,0];
    const c = Math.cos(t.rotation), s = Math.sin(t.rotation);
    let saved = 0;
    for (let i = 0; i < n; i += 3) {
        let inside = true;
        for (let j = 0; j < 3; j++) {
            const id = indices ? indices[i+j]! : i+j;
            if (!Number.isInteger(id) || id < 0 || id >= count) return null;
            const x = (packed ? packed.bakedVertices[id*16+offset]! : attributeValue(uv!,id*2))*t.repeat[0];
            const y = (packed ? packed.bakedVertices[id*16+offset+1]! : attributeValue(uv!,id*2+1))*t.repeat[1];
            const a = u[j] = c*x-s*y+t.offset[0], b = v[j] = s*x+c*y+t.offset[1];
            inside &&= a >= 0 && b >= 0 && a <= 1 && b <= 1;
        }
        const det = (u[1]!-u[0]!)*(v[2]!-v[0]!)-(u[2]!-u[0]!)*(v[1]!-v[0]!);
        let scale = 1;
        lower.fill(0);
        if (inside && Math.abs(det) > 1e-6) {
            for (let j = 0; j < 3; j++) {
                const a = (j+1)%3, b = (j+2)%3;
                const dx = (v[a]!-v[b]!)/det, dy = (u[b]!-u[a]!)/det;
                const min = dx*(box[dx >= 0 ? 0 : 2]-u[a]!) + dy*(box[dy >= 0 ? 1 : 3]-v[a]!);
                lower[j] = Math.max(0,min-1e-5);
                scale -= lower[j]!;
            }
            // No intersection or too small to reconstruct stably. Keep original geometry.
            if (scale < .01) { lower.fill(0); scale = 1; }
        }
        saved += 1-scale*scale;
        bounds.set(lower,i);
    }
    if (saved < n/3*.1) return null;
    const usage = BufferUsage.AccelInput | BufferUsage.Storage | BufferUsage.CopyDst;
    const vb = createBuffer({size:n*16, usage, name:"cutout positions and barycentric bounds"});
    try {
        vb.write(bounds,n*12);
        const ib = createBuffer({size:n*4, usage, name:"cutout indices"});
        try {
            const sequential = new Uint32Array(n);
            for (let i = 0; i < n; i++) sequential[i] = i;
            ib.write(sequential);
            return {vertices:vb,indices:ib,indexCount:n,vertexCount:n,version:g.version,rayPositionStride:12,positionRevision:0};
        } catch (e) { ib.dispose(); throw e; }
    } catch (e) { vb.dispose(); throw e; }
}

// A conservative triangle interval for each 64-vertex block costs eight bytes.
// Only build it on the first sparse edit. Arbitrary index order remains valid.
class PositionEdits {
    private intervals?: Uint32Array;
    private version = -1;
    constructor(private readonly positions: BufferAttribute, private readonly indices?: BufferAttribute) {}
    range(count: number): [number,number] {
        const edits: {start:number; end:number}[] = [];
        const previous = this.version;
        this.version = this.positions.version;
        if (previous < 0 || !collectEdits(this.positions,previous,edits,true) || !edits.length) return [0,count];
        const start = edits[0]!.start, end = edits.at(-1)!.end;
        if (!this.indices) return [Math.floor(start/3),Math.ceil(end/3)];
        if (end-start >= this.positions.count/2) return [0,count];
        if (!this.intervals) {
            const spans = new Uint32Array(Math.ceil(this.positions.count/64)*2);
            for (let i = 0; i < spans.length; i += 2) spans[i] = count;
            for (let i = 0; i < count*3; i++) {
                const k = (this.indices.array[i]! >>> 6)*2, tri = Math.floor(i/3);
                if (spans[k] === count) spans[k] = tri;
                spans[k+1] = tri+1;
            }
            this.intervals = spans;
        }
        let first = count, last = 0;
        for (let i = start >>> 6; i <= ((end-1) >>> 6); i++) {
            first = Math.min(first,this.intervals[2*i]!);
            last = Math.max(last,this.intervals[2*i+1]!);
        }
        return [first,last];
    }
}

/** @internal Per-view acceleration inputs. The visible and reference mesh stay untouched. */
export class CutoutCache {
    private bounds = new WeakMap<Texture,{version:number; box:Bounds|null}>();
    private entries = new Map<string,{geo:GpuGeometry|null; live:boolean}>();
    private edits = new WeakMap<GpuGeometry,PositionEdits>();
    private poses = new WeakMap<GpuGeometry,{vertices:GpuGeometry["vertices"]; revision:number|undefined}>();
    triangles = 0;
    bytes = 0;
    uploads = 0;
    begin(): void {
        this.uploads = this.triangles = 0;
        for (const entry of this.entries.values()) entry.live = false;
    }
    get(mesh: Mesh): GpuGeometry | null {
        const m = mesh.material, shape = mesh.geometry;
        const g = "isDeformedGeometry" in shape ? (shape as DeformedGeometry).source : shape;
        if (!(m.alphaTest > 0) || !mesh.trimRayCutouts || !mesh.traced || mesh.rayProxy || m.transparent || m.stochasticAlbedo ||
            !(m instanceof MeshStandardMaterial || m instanceof MeshBasicMaterial) || "gpuGeometry" in g) return null;
        const t = m.map;
        if (!t || isVirtualTexture(t) || t.format !== "rgba8" || !t.data || t.gpuSource || Math.abs(t.rotation) > 7 ||
            Math.max(Math.abs(t.repeat[0]),Math.abs(t.repeat[1]),Math.abs(t.offset[0]),Math.abs(t.offset[1])) > 8) return null;
        let bounds = this.bounds.get(t);
        if (bounds?.version !== t.version) {
            bounds = {version:t.version,box:support(t)};
            this.bounds.set(t,bounds);
        }
        if (!bounds.box) return null;
        // UV bounds survive pose and position edits. Separate posed objects may
        // use the same bind mesh but must never share their output positions.
        const uv = g.attributes[t.channel ? "uv1" : "uv"];
        const source = "isBakedGeometry" in g ? `${shape.id}/${g.version}` : `${shape.id}/${geometryLayoutVersion(g)}/${g.index?.version}/${uv?.version}`;
        const key = `${source}/${t.id}/${t.version}/${t.channel}/${t.rotation}/${t.repeat}/${t.offset}`;
        let entry = this.entries.get(key);
        if (!entry) {
            const geo = compact(g,t,bounds.box);
            entry = {geo,live:true};
            this.entries.set(key,entry);
            if (geo) {
                this.bytes += geo.indexCount*20;
                this.uploads += geo.indexCount*8;
                if (shape === g && !("isBakedGeometry" in g))
                    this.edits.set(geo,new PositionEdits(g.attributes.position!,g.index ?? undefined));
            }
        }
        entry.live = true;
        return entry.geo;
    }
    // Consume the current packed positions only when a ray pass actually runs.
    // Shared instances and held animation poses need no additional dispatch.
    update(cache: GpuGeometryCache, source: GpuGeometry, output: GpuGeometry): void {
        const pose = this.poses.get(output);
        if (pose?.vertices === source.vertices && pose.revision === source.positionRevision) return;
        const [first,end] = this.edits.get(output)?.range(output.indexCount/3) ?? [0,output.indexCount/3];
        if (first < end) {
            cache.projectCutout(source,output,first,end);
            output.positionRevision = (output.positionRevision ?? 0)+1;
            this.triangles += end-first;
        }
        this.poses.set(output,{vertices:source.vertices,revision:source.positionRevision});
    }
    sweep(): void {
        for (const [key,entry] of this.entries) if (!entry.live) {
            if (entry.geo) {
                entry.geo.vertices.dispose(); entry.geo.indices.dispose();
                this.bytes -= entry.geo.indexCount*20;
            }
            this.entries.delete(key);
        }
    }
}
