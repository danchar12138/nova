// Hierarchical screen space reflections, the fallback of the ray traced reflections: a Hi-Z pyramid of the depth buffer
// (shader hiz.slang) and a copy of the previous frame's image, both read by the resolve pass (nova/ssr.slang).
import { renderConfig } from "../app";
import { BufferUsage, ComputePipeline, GpuBuffer, GpuSampler, GpuTexture, TextureUsage, createBuffer, createComputePipeline, createTexture } from "../gpu";

const MAX_LEVELS = 8;
// The header is refreshed for every projection. The capture pass owns the following float32.
const HEADER_WORDS = MAX_LEVELS + 4;

/**
 * Settings of the screen space reflections (`renderer.ssr`).
 *
 * @example
 * renderer.ssr.maxDistance = 30;   // metres
 * renderer.ssr.enabled = true;
 */
export class ScreenSpaceReflections {
    /** Used when the ray traced reflections are off or the GPU cannot trace rays. */
    enabled = true;
    /** Ray length in meters. */
    maxDistance = 60;
    /** Steps of the hierarchical march per pixel (8 to 128). */
    maxSteps = 48;

    private levels: GpuTexture[] = [];
    private color: GpuTexture | null = null;
    private table: GpuBuffer | null = null;
    private hiz: ComputePipeline | null = null;
    private copy: ComputePipeline | null = null;
    private touch: ComputePipeline | null = null;
    private key = "";
    private haveColor = false;
    private levelCount = 0;
    private bound = false;
    /** Whether the most recent build supplied a previous image. */
    get historyBound(): boolean { return this.bound; }

    /** Discard previous reflections on cuts or gaps without reallocating the pyramid. */
    reset(): void { this.haveColor = false; }

    constructor() {
        // nova.json: "render": { "ssr": { "maxDistance": 100, "enabled": false, ... } } sets any of the settings above.
        Object.assign(this, renderConfig.extra.ssr ?? {});
    }

    /** Shader resource index of the table the resolve pass reads, 0xffffffff when no pyramid has been built. */
    get tableIndex(): number {
        return this.table && this.levelCount > 0 ? this.table.srvIndex : 0xffffffff;
    }

    private ensure(width: number, height: number): void {
        const key = `${width}x${height}`;
        if (key === this.key) return;
        this.release();
        this.levelCount = Math.max(1, Math.min(MAX_LEVELS, Math.floor(Math.log2(Math.min(width, height))) - 2));
        for (let i = 1; i < this.levelCount; i++) {
            this.levels.push(createTexture({
                width: Math.max(1, (width + (1 << i) - 1) >> i), height: Math.max(1, (height + (1 << i) - 1) >> i), format: "r32float",
                usage: TextureUsage.Storage | TextureUsage.Sampled, name: `nova hiz ${i}`,
            }));
        }
        this.color = createTexture({ width, height, format: "rgba16float", usage: TextureUsage.Storage | TextureUsage.Sampled, name: "nova ssr previous color" });
        this.table ??= createBuffer({ size: 64, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova ssr table" });
        this.haveColor = this.bound = false;
        this.key = key;
    }

    /** Builds the Hi-Z pyramid of `depth` (reverse z, Sampled) and publishes the table. Call after the visibility pass. */
    build(depth: GpuTexture, size: readonly [number, number]): void {
        this.ensure(size[0], size[1]);
        this.hiz ??= createComputePipeline({ file: "nova/hiz.slang", entry: "main", name: "nova hiz" });
        this.touch ??= createComputePipeline({ file: "nova/touch.slang", entry: "main", name: "nova touch" });
        let src: GpuTexture = depth;
        for (const level of this.levels) {
            this.hiz.dispatchThreads({ source: src, output: level.uav, srcSize: [src.width, src.height], size: [level.width, level.height] }, [level.width, level.height]);
            src = level;
        }
        for (const level of this.levels) this.touch.dispatch({ buffer: level }, [1]);
        const table = new Uint32Array(HEADER_WORDS).fill(0xffffffff);
        table[0] = depth.srvIndex;
        this.levels.forEach((l, i) => { table[i + 1] = l.srvIndex; });
        table[MAX_LEVELS] = this.levelCount;
        this.bound = this.haveColor;
        table[MAX_LEVELS + 1] = this.haveColor ? this.color!.srvIndex : 0xffffffff;
        table[MAX_LEVELS + 2] = Math.max(8, Math.min(128, Math.round(this.maxSteps)));
        new Float32Array(table.buffer)[MAX_LEVELS + 3] = this.maxDistance;
        this.table!.write(table);
        this.touch.dispatch({ buffer: this.table }, [1]);
    }

    /** Capture rgba16float after the forward pass. Supply the frame and metering state used to expose it,
     * before updating the meter. Omit exposure for unexposed linear radiance. */
    capture(scene: GpuTexture, sampler: GpuSampler, exposure?: { frame: GpuBuffer; state: GpuBuffer }): void {
        if (!this.color) return;
        this.copy ??= createComputePipeline({ file: "nova/refract_chain.slang", entry: "main", name: "nova ssr copy" });
        this.touch ??= createComputePipeline({ file: "nova/touch.slang", entry: "main", name: "nova touch" });
        const size = [this.color.width, this.color.height] as const;
        this.copy.dispatchThreads({ source: scene, output: this.color.uav, linearClamp: sampler, size, copy: 1,
            ...(exposure ? { frame: exposure.frame, exposureState: exposure.state, metadata: this.table!.uav, exposureOffset: HEADER_WORDS * 4 } : {}),
        }, size);
        if (!exposure) this.table!.write(new Float32Array([1]), HEADER_WORDS * 4);
        this.touch.dispatch({ buffer: this.color }, [1]);
        this.haveColor = true;
    }

    private release(): void {
        for (const l of this.levels) l.dispose();
        this.levels = [];
        this.color?.dispose();
        this.color = null;
        this.haveColor = this.bound = false;
        this.key = "";
        this.levelCount = 0;
    }

    dispose(): void {
        this.release();
        this.hiz?.dispose(); this.copy?.dispose(); this.touch?.dispose();
        this.hiz = this.copy = this.touch = null;
        this.table?.dispose();
        this.table = null;
    }
}
