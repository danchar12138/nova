// Screen space lens flare: ghosts and halo from a quarter resolution bright extract (shaders: nova/post_lensflare.slang).
import { GpuSampler, createComputePipeline, createSampler, type ComputePipeline, type GpuTexture } from "../../gpu";
import { PostEffect, type PostContext } from "../post";

/**
 * Lens flare in image space: the radiance above `threshold` is extracted at quarter resolution, then copies of it ("ghosts", the
 * reflections between lens elements) are placed along the line through the image center with a slight color dispersion, and a ring
 * ("halo") is added; the result is added to the image. Everything is measured in image fractions, so it looks the same at every
 * resolution. It is an additive artifact, not energy conserving; keep `intensity` low.
 *
 * @example
 * ```ts
 * const renderer = new Renderer();
 * const flare = renderer.post.get<LensFlare>("lens-flare")!;
 * flare.enabled = true;
 * flare.threshold = 4;   // only radiance above 4 times diffuse white flares
 * flare.intensity = 0.1;
 * ```
 */
export class LensFlare extends PostEffect {
    readonly name = "lens-flare";
    override enabled = false;
    /** Scale of the added flare (0 = none). */
    intensity = 0.12;
    /** Radiance (1.0 = diffuse white under exposure 1) below which a pixel does not produce flare. */
    threshold = 1.5;
    /** Number of ghosts (0 to 8). */
    ghosts = 5;
    /** Distance between ghosts as a fraction of the distance from the pixel to the image center (0 to 1). */
    dispersal = 0.35;
    /** Radius of the halo ring as a fraction of the image height (0 to 1); 0 disables the halo. */
    haloWidth = 0.4;
    /** Strength of the halo relative to the ghosts. */
    haloIntensity = 0.5;
    /** Color separation of the ghosts as a fraction of the image width (0 = none). */
    chromaticAberration = 0.005;
    /** Linear RGB color the last ghost fades to (white = no tint). */
    tint: [number, number, number] = [0.55, 0.7, 1];

    private extractPipeline: ComputePipeline | null = null;
    private flarePipeline: ComputePipeline | null = null;
    private compositePipeline: ComputePipeline | null = null;
    private sampler: GpuSampler | null = null;

    apply(ctx: PostContext, input: GpuTexture): GpuTexture {
        if (this.intensity <= 0) return input;
        this.extractPipeline ??= createComputePipeline({ file: "nova/post_lensflare.slang", entry: "extract", name: "nova flare extract" });
        this.flarePipeline ??= createComputePipeline({ file: "nova/post_lensflare.slang", entry: "flare", name: "nova flare" });
        this.compositePipeline ??= createComputePipeline({ file: "nova/post_lensflare.slang", entry: "composite", name: "nova flare composite" });
        this.sampler ??= createSampler({ filter: "linear", address: "clamp", name: "nova flare sampler" });
        const qw = Math.max(1, Math.ceil(ctx.width / 4)), qh = Math.max(1, Math.ceil(ctx.height / 4));
        const bright = ctx.acquire(qw, qh);
        const flare = ctx.acquire(qw, qh);
        const output = ctx.acquire();
        const common = { linearClamp: this.sampler, size: [qw, qh], texel: [1 / ctx.width, 1 / ctx.height] };
        this.extractPipeline.dispatchThreads({ ...common, input, output: bright.uav, threshold: this.threshold }, [qw, qh]);
        this.flarePipeline.dispatchThreads({
            ...common, input: bright, output: flare.uav, texel: [1 / qw, 1 / qh], dispersal: this.dispersal, haloWidth: this.haloWidth,
            chromatic: this.chromaticAberration, ghosts: Math.max(0, Math.min(8, Math.round(this.ghosts))), tint: this.tint, haloIntensity: this.haloIntensity,
        }, [qw, qh]);
        this.compositePipeline.dispatchThreads({
            linearClamp: this.sampler, input: flare, other: input, output: output.uav, size: [ctx.width, ctx.height], intensity: this.intensity,
        }, [ctx.width, ctx.height]);
        ctx.release(bright);
        ctx.release(flare);
        return output;
    }

    override dispose(): void {
        this.extractPipeline?.dispose();
        this.flarePipeline?.dispose();
        this.compositePipeline?.dispose();
        this.sampler?.dispose();
        this.extractPipeline = this.flarePipeline = this.compositePipeline = null;
        this.sampler = null;
    }
}
