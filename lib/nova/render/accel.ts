// Acceleration structures of the scene for the ray traced features (reference path tracer, DDGI): one BLAS per geometry, one TLAS over
// the packed instance records of the renderer. The TLAS is refitted in place while only transforms change; deforming (skinned) meshes get a BLAS
// that is refitted every frame.
import { BufferUsage, GpuAccelStruct, rayTracingSupported } from "../gpu";
import type { GpuGeometry } from "./gpuscene";
import { INSTANCE_FLOATS } from "./gpuscene";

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
    private readonly blas = new Map<GpuGeometry, GpuAccelStruct>();
    private builtVersion = -1;
    private builtDynamic = -1;
    /** Layout of the last TLAS build: the BLAS of every instance in order; a refit is only possible while it stays the same. */
    private layout: GpuAccelStruct[] = [];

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
    update(meshes: readonly ReferenceMesh[], store: Float32Array, version: number, dynamic = 0): void {
        this.lastTlas = "none";
        this.lastBlasBuilds = 0;
        this.lastBlasRefits = 0;
        if (version === this.builtVersion && dynamic === this.builtDynamic && this.tlasHandle) return;
        const sceneChanged = version !== this.builtVersion;
        this.builtVersion = version;
        this.builtDynamic = dynamic;
        const used = new Set<GpuGeometry>();
        const instances: Array<{ blas: GpuAccelStruct; transform: Float32Array; id: number; flags: number }> = [];
        this.skipped = 0;
        for (const mesh of meshes) {
            if (mesh.traced === false) { this.skipped += mesh.count; continue; }
            const geo = mesh.geo;
            if (!(geo.vertices.usage & BufferUsage.AccelInput) || !(geo.indices.usage & BufferUsage.AccelInput)) {
                this.skipped += mesh.count;
                continue;
            }
            let blas = this.blas.get(geo);
            if (!blas) {
                blas = GpuAccelStruct.blas({
                    vertexBuffer: geo.vertices, vertexCount: geo.vertexCount, vertexStride: 64, indexBuffer: geo.indices, indexCount: geo.indexCount,
                    allowUpdate: !!geo.deformed, name: geo.deformed ? "nova blas (deforming)" : "nova blas",
                });
                blas.build();
                this.blas.set(geo, blas);
                this.lastBlasBuilds++;
            } else if (geo.deformed && dynamic !== 0 && (geo.skinStamp === undefined || geo.skinStamp === dynamic)) {
                blas.build([], true);   // the skinning pass moved the vertices: refit
                this.lastBlasRefits++;
            }
            used.add(geo);
            const flags = 1 | (mesh.opaque ? 2 : 4) | (mesh.caster === false ? 8 : 0);
            for (let i = 0; i < mesh.count; i++) {
                const record = mesh.start + i;
                instances.push({ blas, transform: store.subarray(record * INSTANCE_FLOATS, record * INSTANCE_FLOATS + 16), id: record, flags });
            }
        }
        for (const [geo, blas] of this.blas) {
            if (!used.has(geo)) { blas.dispose(); this.blas.delete(geo); }
        }
        const sameLayout = this.layout.length === instances.length && instances.every((inst, i) => inst.blas === this.layout[i]);
        if (this.tlasHandle && sameLayout && this.lastBlasBuilds === 0 && instances.length > 0) {
            this.tlasHandle.build(instances, true);
            this.lastTlas = "update";
            void sceneChanged;
            return;
        }
        if (!this.tlasHandle || this.tlasHandle.maxInstances < instances.length) {
            this.tlasHandle?.dispose();
            this.tlasHandle = GpuAccelStruct.tlas(Math.max(1024, Math.ceil(instances.length * 1.5)), "nova tlas", true);
        }
        this.tlasHandle.build(instances);
        this.lastTlas = "build";
        this.layout = instances.map((inst) => inst.blas);
    }

    dispose(): void {
        this.tlasHandle?.dispose();
        for (const b of this.blas.values()) b.dispose();
        this.blas.clear();
        this.tlasHandle = null;
        this.builtVersion = -1;
        this.builtDynamic = -1;
        this.layout = [];
    }
}
