// Film grain (shader: nova/post_grain.slang).
import { createComputePipeline, type ComputePipeline, type GpuTexture } from "../../gpu";
import { PostEffect, type PostContext } from "../post";

/**
 * Film grain: noise that is multiplicative in stops (exposure), so it is invisible in pure black and scales with brightness, with a
 * response that peaks in the mid tones and weakens in shadows and highlights. The pattern depends only on the pixel and
 * `ctx.frame` (plus `seed`): the same frame always gets the same grain, a still camera shows moving grain. The grain size is given in
 * pixels of a 1080 line image and scales with the image height.
 *
 * @example
 * ```ts
 * const renderer = new Renderer();
 * const grain = renderer.post.get<FilmGrain>("film-grain")!;
 * grain.enabled = true;
 * grain.intensity = 0.15; // stops of noise at mid grey
 * grain.size = 1.5;       // pixels at 1080p
 * ```
 */
export class FilmGrain extends PostEffect {
    readonly name = "film-grain";
    override enabled = false;
    /** Standard deviation of the grain at mid grey, in stops (powers of two of exposure). 0.1 is subtle, 0.4 is heavy. */
    intensity = 0.12;
    /** Grain size in pixels of a 1080 line image (scaled with the image height); 1 = per pixel noise. */
    size = 1.3;
    /** 0 = monochrome grain, 1 = independent noise per color channel. */
    chroma = 0.25;
    /** Added to the frame number: another value gives another (still deterministic) sequence. */
    seed = 0;

    private pipeline: ComputePipeline | null = null;

    apply(ctx: PostContext, input: GpuTexture): GpuTexture {
        if (this.intensity <= 0) return input;
        this.pipeline ??= createComputePipeline({ file: "nova/post_grain.slang", name: "nova film grain" });
        const output = ctx.acquire();
        this.pipeline.dispatchThreads({
            input, output: output.uav, size: [ctx.width, ctx.height], intensity: this.intensity,
            grainSize: Math.max(1, this.size * ctx.height / 1080), chroma: Math.max(0, Math.min(1, this.chroma)), seed: (ctx.frame + this.seed) >>> 0,
        }, [ctx.width, ctx.height]);
        return output;
    }

    override dispose(): void {
        this.pipeline?.dispose();
        this.pipeline = null;
    }
}
