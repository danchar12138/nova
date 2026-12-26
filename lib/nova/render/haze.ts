// Share one volume table between coverage resolve and blended surfaces. Both need the depth of the actual surface.
import { BufferUsage, ComputePipeline, GpuBuffer, GpuTexture, createBuffer, createComputePipeline } from "../gpu";
import type { Atmosphere } from "./atmosphere";
import type { VolumetricFog } from "./fog";

const NONE = 0xffffffff;

/**
 * The table of shader resources coverage resolve and forward draws read to apply fog and aerial perspective (layout: nova/haze.slang `hazeRadiance`).
 *
 * @example
 * const haze = new ForwardHaze();
 * const index = haze.tableIndex;                     // goes into EnvData.haze
 * haze.update(renderer.fog, renderer.atmosphere, [1.2, 2.1]);
 */
export class ForwardHaze {
    private table: GpuBuffer | null = null;
    private touch: ComputePipeline | null = null;
    private readonly words = new Uint32Array(12);
    private readonly floats = new Float32Array(this.words.buffer);

    /** Shader resource index of the table. */
    get tableIndex(): number {
        this.table ??= createBuffer({ size: 48, stride: 4, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova haze table" });
        return this.table.srvIndex;
    }

    /**
     * Writes the volumes of this frame (call after the fog and aerial perspective ran). Parts that are off are marked invalid; the focal scale
     * is the camera projection's (elements [0] and [5]).
     */
    update(fog: VolumetricFog | null, atmosphere: Atmosphere | null, focal: readonly [number, number]): void {
        void this.tableIndex;
        const w = this.words, f = this.floats;
        w.fill(NONE);
        w[3] = fog?.coverSky ? 1 : 0;
        f[7] = 0;
        const touched: GpuTexture[] = [];
        const fogSource = fog?.hazeSource();
        if (fogSource) {
            w[0] = fogSource.volume.srvIndex;
            f[4] = fogSource.near; f[5] = fogSource.far; f[6] = fogSource.slices;
            touched.push(fogSource.volume);
        }
        const air = atmosphere?.hazeSource();
        if (air) {
            w[1] = air.scatter.srvIndex; w[2] = air.transmittance.srvIndex;
            f[8] = air.kmPerMeter; f[9] = air.maxKm; f[10] = focal[0]; f[11] = focal[1];
            touched.push(air.scatter, air.transmittance);
        }
        this.table!.write(w);
        // The draws that follow read these bindlessly: make the GPU layer transition them to shader resources (same trick as the refraction chain).
        this.touch ??= createComputePipeline({ file: "nova/touch.slang", entry: "main", name: "nova touch" });
        this.touch.dispatch({ buffer: this.table! }, [1]);
        for (const t of touched) this.touch.dispatch({ buffer: t }, [1]);
    }

    dispose(): void {
        this.touch?.dispose(); this.touch = null;
        this.table?.dispose();
        this.table = null;
    }
}
