import { BufferUsage, GpuBuffer, createBuffer } from "../gpu";
import { NovaError } from "../errors";
import type { FogVolume, VolumetricFog } from "./fog";

/** @internal Realtime and reference transport share a nonnegative extinction profile. */
export function checkHeightFog(fog: VolumetricFog): void {
    if (![fog.density, fog.heightFalloff, fog.baseHeight, ...fog.albedo].every(v => Number.isFinite(Math.fround(v))) ||
        fog.density < 0 || fog.heightFalloff < 0 || fog.albedo.length !== 3 || fog.albedo.some(v => v < 0 || v > 1))
        throw new NovaError("NV-RENDER-0001", "height fog requires a finite base height, non-negative extinction/falloff and RGB albedo in 0..1");
}

/** Size of one shared fog record in float32 elements.
 * @example const row = new Float32Array(FOG_VOLUME_FLOATS);
 */
export const FOG_VOLUME_FLOATS = 20;

/** Pack a volume at float offset o for the froxel grid and offline integrator. Rows map world metres to the unit box/ellipsoid.
 * @example packFogVolume(volume, new Float32Array(FOG_VOLUME_FLOATS), 0);
 */
export function packFogVolume(v: FogVolume, s: Float32Array, o: number): void {
    const c = Math.cos(v.rotationY), sn = Math.sin(v.rotationY);
    const hx = Math.max(v.size[0] / 2, 1e-3), hy = Math.max(v.size[1] / 2, 1e-3), hz = Math.max(v.size[2] / 2, 1e-3);
    const [px, py, pz] = v.position;
    // local = R^T (p - center) / half extent, with R the rotation around +Y.
    s.set([c / hx, 0, -sn / hx, -(c * px - sn * pz) / hx], o);
    s.set([0, 1 / hy, 0, -py / hy], o + 4);
    s.set([sn / hz, 0, c / hz, -(sn * px + c * pz) / hz], o + 8);
    s.set([v.color[0], v.color[1], v.color[2], v.density], o + 12);
    s.set([v.shape === "ellipsoid" ? 1 : 0, Math.min(1, Math.max(0, v.edge)), 0, 0], o + 16);
}

// Keep the snapshot out of the public object. A different grid, even at the same resolution, invalidates accumulated light.
interface GridData { id: number; samples: Float32Array }
const grids = new WeakMap<FogDensityGrid, GridData>();
let nextGridId = 1;
const maxRows = 2 ** 24; // exact float32 indices into the float4 buffer

/** Immutable, cell-centered relative extinction in [0,1], X fastest then Y then Z. Trilinear with clamped borders.
 * Samples are copied. Share the same grid across volumes; assign a new grid for a new snapshot.
 * @example
 * const grid = new FogDensityGrid([width, height, depth], normalizedDensity);
 * volume.grid = grid; // local extinction in 1/m = volume.density * sampled value * edge profile
 */
export class FogDensityGrid {
    readonly resolution: readonly [number, number, number];

    constructor(resolution: readonly [number, number, number], values: Float32Array) {
        const [x, y, z] = resolution;
        if (resolution.length !== 3 || ![x, y, z].every(n => Number.isSafeInteger(n) && n > 0 && n <= maxRows) ||
            !(values instanceof Float32Array) || values.length !== x * y * z || values.length > 4 * maxRows) {
            throw new NovaError("NV-RENDER-0001", "FogDensityGrid requires three positive integer dimensions and matching float32 cells");
        }
        const samples = new Float32Array(4 + Math.ceil(values.length / 4) * 4);
        samples.set([x, y, z]);
        samples.set(values, 4);
        for (let i = 4; i < samples.length; i++) {
            if (!(samples[i]! >= 0 && samples[i]! <= 1)) throw new NovaError("NV-RENDER-0001", `FogDensityGrid cell ${i - 4} must be in [0, 1]`);
        }
        this.resolution = Object.freeze([x, y, z] as const);
        grids.set(this, { id: nextGridId++, samples });
    }
}

// The fixed-size table and optional grid payloads share a single SRV and hence normal GPU lifetime/barrier tracking.
// Upload only changed records when a volume moves. Repack the tail only when the set/order of immutable grids changes.
/** @internal Shared CPU-to-GPU volume packing for the renderer. */
export class FogStorage {
    private data: GpuBuffer | null = null;
    private payloadKey = "";
    private recordKey = "";

    upload(table: Float32Array, volumes: readonly FogVolume[], header: 0 | 12) {
        let rows = table.length / 4;
        const offsets = new Map<GridData, number>();
        for (const [index, volume] of volumes.entries()) {
            if (volume.grid === null) continue;
            const grid = grids.get(volume.grid);
            if (!grid) throw new NovaError("NV-RENDER-0001", `fog volume ${index} needs a FogDensityGrid or null`);
            if (!offsets.has(grid)) {
                offsets.set(grid, rows);
                rows += grid.samples.length / 4;
                if (rows > maxRows) throw new NovaError("NV-RENDER-0001", "packed fog grids exceed 2^24 float4 records; reduce the active set explicitly");
            }
            table[header + index * FOG_VOLUME_FLOATS + 18] = offsets.get(grid)!;
        }
        const gridded = offsets.size > 0;
        const records = table.subarray(0, header + volumes.length * FOG_VOLUME_FLOATS);
        const recordKey = records.join(","), payloadKey = Array.from(offsets.keys(), g => g.id).join(",");
        if (!this.data || this.payloadKey !== payloadKey) {
            const next = createBuffer({ size: rows * 16, stride: 16,
                usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova fog volumes" });
            try {
                for (const [grid, offset] of offsets) next.write(grid.samples, offset * 16);
                if (records.length) next.write(records);
            } catch (error) { next.dispose(); throw error; }
            this.data?.dispose();
            this.data = next;
            this.payloadKey = payloadKey;
        } else if (records.length && this.recordKey !== recordKey) {
            this.data.write(records);
        }
        this.recordKey = recordKey;
        return { data: this.data, key: `${recordKey}/${payloadKey}`, gridded };
    }

    dispose(): void {
        this.data?.dispose();
        this.data = null;
    }
}
