// Haze for blended surfaces. The aerial perspective and the volumetric fog are post effects driven by the depth buffer, and blended (transparent,
// refractive) objects write no depth, so they would be hazed at the distance of whatever lies behind them. When a frame has blended objects and
// fog or aerial perspective is on, the renderer runs the fog part of `renderer.effects` on the opaque scene first, publishes the volumes through
// the table of this class (EnvData.haze) and lets the forward shader (nova/forward) apply them at the depth of each blended surface.
import { BufferUsage, ComputePipeline, GpuBuffer, GpuTexture, createBuffer, createComputePipeline } from "../gpu";
import type { Atmosphere } from "./atmosphere";
import type { VolumetricFog } from "./fog";

const NONE = 0xffffffff;

/**
 * The table of shader resources the forward pass reads to apply fog and aerial perspective (layout: nova/forward.slang `applyHaze`).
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
