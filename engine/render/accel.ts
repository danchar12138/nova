// Acceleration structures of the scene for the ray traced features (reference path tracer, DDGI): one BLAS per geometry, one TLAS over
// the packed instance records of the renderer. The TLAS is refitted in place while only transforms change; deforming (skinned) meshes get a BLAS
// that is refitted every frame.
import { BufferUsage, GpuAccelStruct, rayTracingSupported } from "../gpu";
import type { GpuGeometry } from "./gpuscene";
import { INSTANCE_FLOATS } from "./gpuscene";

type BlasEntry = { geo: GpuGeometry; blas: GpuAccelStruct; positionRevision?: number; skinStamp?: number };

/** What the ray tracers need to know about the packed instances of the raster renderer (one entry per mesh; instanced meshes span `count` records). */
export interface ReferenceMesh {
    start: number;
    count: number;
    geo: GpuGeometry;
    /** False for alpha tested and transparent materials: their triangles are decided per ray (any hit). */
    opaque: boolean;
    /** Whether the mesh casts shadows (`mesh.castShadow`); shadow rays of the raster renderer skip the others. Default true. */
    caster?: boolean;
    /** False: not part of the TLAS (`mesh.traced`). Default true. */
    traced?: boolean;
    /** True: rays skip the back faces of this mesh (`mesh.rayCullBack`, a closed opaque stand-in): a ray that starts inside it, below the surface, does not hit it from behind. Default false. */
    cullBack?: boolean;
}

/** What the renderer knows about the packing of its instance records this frame (see {@link SceneAccel.update}). */
export interface PackHints {
    /** Changes whenever the layout of the records (meshes, order, materials) changed. */
    layout: number;
    /** Counts the frames that packed records: consecutive numbers mean no frame was missed. */
    frame: number;
    /** One flag per chunk of `chunk` records: set when a record of the chunk was packed this frame. */
    touched: Uint8Array;
    chunk: number;
    /** Number of records in use. */
    records: number;
}

/**
 * The BLASes and the TLAS of the scene, shared by every ray traced feature of one renderer.
 *
 * @example
 * if (SceneAccel.supported) console.log(renderer.accelStats.tlas);   // what the renderer's SceneAccel did to the TLAS last frame
 */
export class SceneAccel {
    /** Number of instance records left out because they cannot be traced. */
    skipped = 0;
    /** What the last {@link update} did: "none", "update" (TLAS refitted in place), "build" (full TLAS build); and the BLAS builds and refits of that call. */
    lastTlas: "none" | "update" | "build" = "none";
    lastBlasBuilds = 0;
    lastBlasRefits = 0;
    private tlasHandle: GpuAccelStruct | null = null;
    private readonly blas = new Map<GpuGeometry, BlasEntry>();
    private builtVersion = -1;
    private builtDynamic = -1;
    /** Layout of the last TLAS build: the BLAS of every instance in order; a refit is only possible while it stays the same. */
    private layout: number[] = [];
    private packed: { transforms: Float32Array; blas: Float64Array; ids: Uint32Array; flags: Uint32Array } | null = null;
    private transformsBuf = new Float32Array(0);
    private kOfRecord: Int32Array | null = null;
    private fastTotal = -1;
    private updatable: BlasEntry[] = [];
    private lastFrame = -1;
    private lastLayout = -1;

    private refit(entry: BlasEntry, dynamic: number): void {
        const { geo } = entry;
        const skinned = geo.deformed && (geo.skinStamp === undefined ? dynamic !== 0 : geo.skinStamp !== entry.skinStamp);
        if (!skinned && entry.positionRevision === geo.positionRevision) return;
        entry.blas.build([], true);
        entry.positionRevision = geo.positionRevision;
        entry.skinStamp = geo.skinStamp;
        this.lastBlasRefits++;
    }

    /** Column-major 4x4 of an instance record to the row-major 3x4 of the TLAS instance `k`. */
    private packTransform(store: Float32Array, record: number, out: Float32Array, k: number): void {
        const src = record * INSTANCE_FLOATS, o = k * 12;
        out[o] = store[src]!; out[o + 1] = store[src + 4]!; out[o + 2] = store[src + 8]!; out[o + 3] = store[src + 12]!;
        out[o + 4] = store[src + 1]!; out[o + 5] = store[src + 5]!; out[o + 6] = store[src + 9]!; out[o + 7] = store[src + 13]!;
        out[o + 8] = store[src + 2]!; out[o + 9] = store[src + 6]!; out[o + 10] = store[src + 10]!; out[o + 11] = store[src + 14]!;
    }

    /** Whether this GPU can trace rays (DXR 1.1 ray queries). */
    static get supported(): boolean {
        return rayTracingSupported();
    }

    /** The top level structure; valid after {@link update}. */
    get tlas(): GpuAccelStruct {
        return this.tlasHandle!;
    }

    /**
     * Brings the structures up to date: `version` changes whenever the instance transforms or the set of meshes changed; `dynamic` changes every
     * frame in which deforming meshes (skinned, morphed) were rewritten. A BLAS is built once per geometry (instances share it) and refitted in
     * place when its vertices move; the TLAS is refitted in place while only transforms change, and rebuilt when instances come or go.
     */
    update(meshes: readonly ReferenceMesh[], store: Float32Array, version: number, dynamic = 0, hints?: PackHints): void {
        this.lastTlas = "none";
        this.lastBlasBuilds = 0;
        this.lastBlasRefits = 0;
        if (version === this.builtVersion && dynamic === this.builtDynamic && this.tlasHandle) {
            if (hints) this.lastFrame = hints.frame;   // nothing was packed in this frame: the next one may still pack only what it touches
            return;
        }
        // Fast path: the layout of the records is the one of the last full pass and no frame was missed, so the gather below would find the same
        // meshes and BLASes. Deforming meshes still refit their BLAS; only the transforms of the chunks the renderer touched are packed again
        // (a few thousand of 60,000 moving instances cost what they move).
        if (hints && this.fastTotal >= 0 && this.packed !== null && this.kOfRecord !== null && this.tlasHandle && hints.layout === this.lastLayout && this.lastFrame + 1 === hints.frame) {
            this.builtVersion = version;
            this.builtDynamic = dynamic;
            this.lastFrame = hints.frame;
            for (const entry of this.updatable) this.refit(entry, dynamic);
            const transforms = this.transformsBuf, kOf = this.kOfRecord;
            const { touched, chunk, records } = hints;
            for (let c = 0, chunks = Math.ceil(records / chunk); c < chunks; c++) {
                if (!touched[c]) continue;
                for (let record = c * chunk, end = Math.min(records, record + chunk); record < end; record++) {
                    const k = kOf[record]!;
                    if (k >= 0) this.packTransform(store, record, transforms, k);
                }
            }
            this.tlasHandle.buildPacked(this.packed, true, true);
            this.lastTlas = "update";
            return;
        }
        this.builtVersion = version;
        this.builtDynamic = dynamic;
        const used = new Set<GpuGeometry>();
        const entries: Array<{ mesh: ReferenceMesh; blas: GpuAccelStruct; flags: number }> = [];
        let total = 0;
        this.skipped = 0;
        for (const mesh of meshes) {
            if (mesh.traced === false) { this.skipped += mesh.count; continue; }
            const geo = mesh.geo;
            if (!(geo.vertices.usage & BufferUsage.AccelInput) || !(geo.indices.usage & BufferUsage.AccelInput)) {
                this.skipped += mesh.count;
                continue;
            }
            let entry = this.blas.get(geo);
            if (!entry) {
                const allowUpdate = !!geo.deformed || geo.positionRevision !== undefined;
                const blas = GpuAccelStruct.blas({
                    vertexBuffer: geo.vertices, vertexCount: geo.vertexCount, vertexStride: geo.rayPositionStride ?? 64, indexBuffer: geo.indices, indexCount: geo.indexCount,
                    allowUpdate, name: allowUpdate ? "nova blas (deforming)" : "nova blas",
                });
                blas.build();
                entry = { geo, blas, positionRevision: geo.positionRevision, skinStamp: geo.skinStamp };
                this.blas.set(geo, entry);
                this.lastBlasBuilds++;
            } else if (!used.has(geo)) this.refit(entry, dynamic);
            used.add(geo);
            entries.push({ mesh, blas: entry.blas, flags: (mesh.cullBack ? 0 : 1) | (mesh.opaque ? 2 : 4) | (mesh.caster === false ? 8 : 0) });
            total += mesh.count;
        }
        for (const [geo, { blas }] of this.blas) {
            if (!used.has(geo)) { blas.dispose(); this.blas.delete(geo); }
        }
        // The instance records are packed into arrays for the TLAS. While the layout of the records is unchanged only the transforms of the
        // chunks the renderer touched this frame are packed again (a few thousand of 60,000 moving instances cost what they move); anything else repacks all.
        this.lastFrame = hints ? hints.frame : -1;
        this.lastLayout = hints ? hints.layout : -1;
        const transforms = this.transformsBuf.length === total * 12 ? this.transformsBuf : new Float32Array(total * 12);
        this.transformsBuf = transforms;
        const ids = new Uint32Array(total), flags = new Uint32Array(total), blasIds = new Float64Array(total);
        const kOfRecord = new Int32Array(Math.max(1, hints ? hints.records : 1)).fill(-1);
        let sameLayout = this.layout.length === total;
        let k = 0;
        for (const { mesh, blas, flags: f } of entries) {
            const id = blas.id;
            for (let i = 0; i < mesh.count; i++, k++) {
                const record = mesh.start + i;
                this.packTransform(store, record, transforms, k);
                blasIds[k] = id;
                ids[k] = record;
                flags[k] = f;
                if (record < kOfRecord.length) kOfRecord[record] = k;
                if (sameLayout && this.layout[k] !== id) sameLayout = false;
            }
        }
        this.kOfRecord = hints ? kOfRecord : null;
        this.fastTotal = hints ? total : -1;
        this.updatable = [...this.blas.values()].filter(e => e.geo.deformed || e.positionRevision !== undefined);
        const packed = { transforms, blas: blasIds, ids, flags };
        this.packed = packed;
        if (this.tlasHandle && sameLayout && this.lastBlasBuilds === 0 && total > 0) {
            this.tlasHandle.buildPacked(packed, true);
            this.lastTlas = "update";
            return;
        }
        if (!this.tlasHandle || this.tlasHandle.maxInstances < total) {
            this.tlasHandle?.dispose();
            this.tlasHandle = GpuAccelStruct.tlas(Math.max(1024, Math.ceil(total * 1.5)), "nova tlas", true);
        }
        this.tlasHandle.buildPacked(packed);
        this.lastTlas = "build";
        this.layout = Array.from(blasIds);
    }

    dispose(): void {
        this.tlasHandle?.dispose();
        for (const { blas } of this.blas.values()) blas.dispose();
        this.blas.clear();
        this.tlasHandle = null;
        this.builtVersion = -1;
        this.builtDynamic = -1;
        this.layout = [];
        this.packed = null;
        this.kOfRecord = null;
        this.fastTotal = -1;
        this.updatable = [];
        this.lastFrame = -1;
        this.lastLayout = -1;
    }
}
