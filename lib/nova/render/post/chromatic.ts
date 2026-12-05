// Lateral chromatic aberration (shader: nova/post_chromatic.slang).
import { GpuSampler, createComputePipeline, createSampler, type ComputePipeline, type GpuTexture } from "../../gpu";
import { PostEffect, type PostContext } from "../post";

/**
 * Lateral chromatic aberration of a simple lens: red and blue are magnified differently, so colored fringes appear that grow toward the
 * image edges. The strength is given in pixels of a 1080 line image and scales with the real height, so the look is the same at every
 * resolution.
 *
 * @example
 * ```ts
 * const renderer = new Renderer();
 * const ca = renderer.post.get<ChromaticAberration>("chromatic-aberration")!;
 * ca.enabled = true;
 * ca.strength = 3; // pixels of fringe at the left and right image edge, at 1080p
 * ```
 */
export class ChromaticAberration extends PostEffect {
    readonly name = "chromatic-aberration";
    override enabled = false;
    /** Fringe width at the left and right image edge, pixels of a 1080 line image (scaled with the image height). */
    strength = 2;
    /** Samples across the spectrum (3 to 16); more gives smoother fringes for strong shifts. */
    taps = 7;

    private pipeline: ComputePipeline | null = null;
    private sampler: GpuSampler | null = null;

    apply(ctx: PostContext, input: GpuTexture): GpuTexture {
        if (this.strength === 0) return input;
        this.pipeline ??= createComputePipeline({ file: "nova/post_chromatic.slang", name: "nova chromatic aberration" });
        this.sampler ??= createSampler({ filter: "linear", address: "clamp", name: "nova chromatic sampler" });
        const output = ctx.acquire();
        this.pipeline.dispatchThreads({
            input, output: output.uav, linearClamp: this.sampler, size: [ctx.width, ctx.height], strength: this.strength * ctx.height / 1080,
            taps: Math.max(3, Math.min(16, Math.round(this.taps))),
        }, [ctx.width, ctx.height]);
        return output;
    }

    override dispose(): void {
        this.pipeline?.dispose();
        this.sampler?.dispose();
        this.pipeline = null;
        this.sampler = null;
    }
}
