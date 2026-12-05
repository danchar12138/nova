// Acceleration structures of the scene for the ray traced features (reference path tracer, DDGI): one BLAS per geometry, one TLAS over
// the packed instance records of the renderer. Rebuilt (the TLAS only; BLASes are static) whenever the renderer's scene version moves.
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
}

/** The BLASes and the TLAS of the scene, shared by every ray traced feature of one renderer. */
export class SceneAccel {
    /** Number of instance records left out because they cannot be traced (GPU deformed meshes). */
    skipped = 0;
    private tlasHandle: GpuAccelStruct | null = null;
    private readonly blas = new Map<GpuGeometry, GpuAccelStruct>();
    private builtVersion = -1;

    /** Whether this GPU can trace rays (DXR 1.1 ray queries). */
    static get supported(): boolean {
        return rayTracingSupported();
    }

    /** The top level structure; valid after {@link update}. */
    get tlas(): GpuAccelStruct {
        return this.tlasHandle!;
    }

    /** Brings the structures up to date: `version` changes whenever the instance transforms or the set of meshes changed. */
    update(meshes: readonly ReferenceMesh[], store: Float32Array, version: number): void {
        if (version === this.builtVersion && this.tlasHandle) return;
        this.builtVersion = version;
        const used = new Set<GpuGeometry>();
        const instances: Array<{ blas: GpuAccelStruct; transform: Float32Array; id: number; flags: number }> = [];
        this.skipped = 0;
        for (const mesh of meshes) {
            const geo = mesh.geo;
            if (!(geo.vertices.usage & BufferUsage.AccelInput) || !(geo.indices.usage & BufferUsage.AccelInput)) {
                this.skipped += mesh.count;
                continue;
            }
            let blas = this.blas.get(geo);
            if (!blas) {
                blas = GpuAccelStruct.blas({
                    vertexBuffer: geo.vertices, vertexCount: geo.vertexCount, vertexStride: 64, indexBuffer: geo.indices, indexCount: geo.indexCount,
                    name: "nova blas",
                });
                blas.build();
                this.blas.set(geo, blas);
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
        if (!this.tlasHandle || this.tlasHandle.maxInstances < instances.length) {
            this.tlasHandle?.dispose();
            this.tlasHandle = GpuAccelStruct.tlas(Math.max(1024, Math.ceil(instances.length * 1.5)), "nova tlas");
        }
        this.tlasHandle.build(instances);
    }

    dispose(): void {
        this.tlasHandle?.dispose();
        for (const b of this.blas.values()) b.dispose();
        this.blas.clear();
        this.tlasHandle = null;
        this.builtVersion = -1;
    }
}
