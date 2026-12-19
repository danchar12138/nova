// Clustered light culling for the raster and hybrid lighting (shaders: nova/lightcull, nova/lightgrid, read by nova/lighting).
// The view is cut into screen tiles of 32 pixels times 32 exponential depth slices; a compute pass lists, for every cluster, the lights whose range
// reaches it, and the lighting loops of the resolve and forward passes visit only those lights instead of every light of the scene.
import { BufferUsage, ComputePipeline, GpuBuffer, createBuffer, createComputePipeline } from "../gpu";

const TILE = 32;
const SLICES = 32;
const HEADER_WORDS = 16;
/** @internal Most lights the culling pass handles (its group shared bit mask); more lights fall back to the plain loop. */
export const MAX_CULLED_LIGHTS = 16384;

/** How the lighting loops find the local lights of a pixel. */
export type LightCullingMode = "auto" | "clustered" | "off";

/**
 * The clustered light lists of one renderer: the buffer the culling pass fills and the lighting shaders read (EnvData.lightGrid).
 *
 * @example
 * const grid = new LightGrid();
 * const index = grid.reserve([1920, 1080], 1500);   // goes into EnvData.lightGrid
 * // later in the frame, once the frame constants and the light buffer are uploaded:
 * // grid.build(frameBuffer, lightBuffer, 1500, [1920, 1080], projection.elements, 0.1, 1000);
 */
export class LightGrid {
    private buffer: GpuBuffer | null = null;
    private words = 0;
    private capacity = 0;
    private pipelines: { reset: ComputePipeline; cull: ComputePipeline; touch: ComputePipeline } | null = null;

    /** Light list entries the buffer can hold (a cluster whose list does not fit is lit with every light, which stays correct but slower). */
    get listCapacity(): number { return this.capacity; }

    /**
     * Makes room for the grid of a view and returns the shader resource index of the buffer (for EnvData.lightGrid; call before the frame's
     * environment data is uploaded, {@link build} fills it later in the frame).
     */
    reserve(size: readonly [number, number], lightCount: number): number {
        const tilesX = Math.ceil(size[0] / TILE), tilesY = Math.ceil(size[1] / TILE);
        const clusters = tilesX * tilesY * SLICES;
        // Room for the lists: about 24 lights per cluster on average, at least 256 k entries (a 1 MB floor), at most 8 M (32 MB).
        const capacity = Math.min(1 << 23, Math.max(1 << 18, clusters * 24, lightCount * 64));
        const words = HEADER_WORDS + clusters * 2 + capacity;
        if (!this.buffer || this.words < words) {
            this.buffer?.dispose();
            this.words = Math.ceil(words * 1.25);
            this.buffer = createBuffer({ size: this.words * 4, stride: 4, usage: BufferUsage.Storage, name: "nova light grid" });
        }
        this.capacity = Math.min(capacity, this.words - HEADER_WORDS - clusters * 2);
        return this.buffer.srvIndex;
    }

    /**
     * Bins the lights into the cluster grid of this frame (after {@link reserve} with the same size). `projection` is the (jittered) projection
     * matrix as column-major elements; `near`/`far` are the camera planes in meters.
     */
    build(frame: GpuBuffer, lights: GpuBuffer, lightCount: number, size: readonly [number, number], projection: ArrayLike<number>, near: number, far: number): void {
        const [width, height] = size;
        const tilesX = Math.ceil(width / TILE), tilesY = Math.ceil(height / TILE);
        this.pipelines ??= {
            reset: createComputePipeline({ file: "nova/lightcull.slang", entry: "reset", name: "nova lightcull reset" }),
            cull: createComputePipeline({ file: "nova/lightcull.slang", entry: "cull", name: "nova lightcull" }),
            touch: createComputePipeline({ file: "nova/touch.slang", entry: "main", name: "nova touch" }),
        };
        const zNear = Math.max(near, 1e-3);
        const zFar = Math.max(zNear * 64, Math.min(far, 250));
        const params = {
            frame, lights, grid: this.buffer!.uav, lightCount, tilesX, tilesY, tileSize: TILE, width, height, listCapacity: this.capacity,
            zNear, sliceScale: SLICES / Math.log(zFar / zNear), p00: projection[0]!, p02: projection[8]!, p11: projection[5]!, p12: projection[9]!,
        };
        this.pipelines.reset.dispatch(params, [1]);
        this.pipelines.cull.dispatch(params, [tilesX * tilesY]);
        // The lighting passes read the grid bindlessly: make the GPU layer transition it to a shader resource.
        this.pipelines.touch.dispatch({ buffer: this.buffer! }, [1]);
    }

    dispose(): void {
        if (this.pipelines) for (const pipeline of Object.values(this.pipelines)) pipeline.dispose();
        this.pipelines = null;
        this.buffer?.dispose();
        this.buffer = null;
        this.words = 0;
    }
}
