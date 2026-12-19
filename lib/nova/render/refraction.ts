// Screen space refraction (PLAN 12.10 P7): before the refractive materials are drawn, the opaque scene color is copied into a chain of
// progressively blurred levels. A refractive material (MeshPhysicalMaterial.transmission > 0) looks up the chain at the refracted
// position, picking the level by its roughness (nova/forward.slang). Objects behind it that are themselves transparent are not seen.
import { BufferUsage, ComputePipeline, GpuBuffer, GpuSampler, GpuTexture, TextureUsage, createBuffer, createComputePipeline, createTexture } from "../gpu";

/**
 * Number of blur levels (level 0 is the sharp copy).
 *
 * @example
 * const blurriest = REFRACTION_LEVELS - 1;   // level 0 is the sharp copy
 */
export const REFRACTION_LEVELS = 6;

/**
 * The chain of progressively blurred copies of the opaque scene color that refractive materials sample; `ensure` allocates it and `capture` fills it each frame.
 *
 * @example
 * const source = new RefractionSource();
 * source.ensure(1920, 1080);                      // allocates the chain for the render size
 * source.capture(sceneColor, linearClampSampler);
 */
export class RefractionSource {
    private levels: GpuTexture[] = [];
    private indices: GpuBuffer | null = null;
    private pipeline: ComputePipeline | null = null;
    private touch: ComputePipeline | null = null;
    private key = "";

    /** Allocates the chain for a render size; returns the shader resource index of the level table (read by nova/forward.slang). */
    ensure(width: number, height: number): number {
        const key = `${width}x${height}`;
        if (key !== this.key) {
            this.release();
            const table = new Uint32Array(8).fill(0xffffffff);
            for (let i = 0; i < REFRACTION_LEVELS; i++) {
                const t = createTexture({
                    width: Math.max(1, width >> i), height: Math.max(1, height >> i), format: "rgba16float",
                    usage: TextureUsage.Storage | TextureUsage.Sampled, name: `nova refraction ${i}`,
                });
                this.levels.push(t);
                table[i] = t.srvIndex;
            }
            this.indices = createBuffer({ size: 32, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova refraction levels" });
            this.indices.write(table);
            this.key = key;
        }
        return this.indices!.srvIndex;
    }

    /** Copies `scene` (rgba16float, sampled) into the chain and leaves every level readable by the draws that follow. */
    capture(scene: GpuTexture, linearClamp: GpuSampler): void {
        this.pipeline ??= createComputePipeline({ file: "nova/refract_chain.slang", entry: "main", name: "nova refraction chain" });
        this.touch ??= createComputePipeline({ file: "nova/touch.slang", entry: "main", name: "nova touch" });
        for (let i = 0; i < this.levels.length; i++) {
            const out = this.levels[i]!;
            this.pipeline.dispatchThreads({
                source: i === 0 ? scene : this.levels[i - 1]!, output: out.uav, linearClamp, size: [out.width, out.height], copy: i === 0 ? 1 : 0,
            }, [out.width, out.height]);
        }
        for (const l of this.levels) this.touch.dispatch({ buffer: l }, [1]);
    }

    private release(): void {
        for (const l of this.levels) l.dispose();
        this.levels = [];
        this.indices?.dispose();
        this.indices = null;
        this.key = "";
    }

    dispose(): void {
        this.release();
        this.pipeline?.dispose(); this.touch?.dispose();
        this.pipeline = this.touch = null;
    }
}
