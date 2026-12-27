// Energy conserving bloom: dual filter pyramid (shaders: nova/post_bloom.slang).
import { GpuSampler, createComputePipeline, createSampler, type ComputePipeline, type GpuTexture } from "../../gpu";
import { PostEffect, type PostContext } from "../post";

/**
 * Physically motivated bloom: a fraction `intensity` of the light of every pixel is scattered over the neighbourhood (lens and eye
 * glare), the rest stays. The scattering is a pyramid of up to `levels` 13-tap downsamples (each half the size of the one before) and
 * 3x3 tent upsamples that mix each level with the blurrier one by `radius`; every step is a convex combination, so the total light of
 * the image is unchanged and nothing needs a brightness threshold: bright pixels glow because they carry more light to spread.
 * The image-space size of the glow follows the image size, so it looks the same at every resolution.
 *
 * @effect 明亮区域向周围扩散，形成柔和的发光边缘。Bright highlights spread a halo into adjacent pixels.
 * @example
 * ```ts
 * const renderer = new Renderer();
 * const bloom = renderer.post.get<Bloom>("bloom")!;
 * bloom.enabled = true;
 * bloom.intensity = 0.08; // 8 percent of the light is scattered
 * bloom.radius = 0.7;     // wide glow
 * ```
 */
export class Bloom extends PostEffect {
    readonly name = "bloom";
    override enabled = false;
    /** Fraction of the light that is scattered (0 to 1). Typical values are 0.02 to 0.1. */
    intensity = 0.05;
    /** Spread of the glow (0 to 1): the weight each level gives to the next blurrier one; 0.5 is tight, 0.8 reaches across the screen. */
    radius = 0.65;
    /** Number of pyramid levels (1 to 8); the smallest level never goes below 2 pixels. */
    levels = 6;
    /** Bloom threshold (泛光，亮度阈值). Pixels below this radiance do not bloom. 1.0 is diffuse white at exposure 1. 0 = no threshold (the energy conserving default). */
    threshold = 0;

    private downPipeline: ComputePipeline | null = null;
    private upPipeline: ComputePipeline | null = null;
    private compositePipeline: ComputePipeline | null = null;
    private sampler: GpuSampler | null = null;

    apply(ctx: PostContext, input: GpuTexture): GpuTexture {
        if (this.intensity <= 0) return input;
        this.downPipeline ??= createComputePipeline({ file: "nova/post_bloom.slang", entry: "down", name: "nova bloom down" });
        this.upPipeline ??= createComputePipeline({ file: "nova/post_bloom.slang", entry: "up", name: "nova bloom up" });
        this.compositePipeline ??= createComputePipeline({ file: "nova/post_bloom.slang", entry: "composite", name: "nova bloom composite" });
        this.sampler ??= createSampler({ filter: "linear", address: "clamp", name: "nova bloom sampler" });
        // Level sizes: half, quarter, ... of the image.
        const sizes: Array<[number, number]> = [];
        let w = ctx.width, h = ctx.height;
        const levels = Math.max(1, Math.min(8, Math.round(this.levels)));
        for (let i = 0; i < levels; i++) {
            w = Math.max(1, Math.ceil(w / 2));
            h = Math.max(1, Math.ceil(h / 2));
            sizes.push([w, h]);
            if (w <= 2 || h <= 2) break;
        }
        const down = sizes.map(([lw, lh]) => ctx.acquire(lw, lh));
        let source = input;
        for (let i = 0; i < down.length; i++) {
            this.downPipeline.dispatchThreads({
                input: source, output: down[i]!.uav, linearClamp: this.sampler, size: sizes[i], texel: [1 / source.width, 1 / source.height],
                threshold: this.threshold, firstLevel: i === 0 ? 1 : 0,
            }, sizes[i]!);
            source = down[i]!;
        }
        // Upsample from the smallest level: level[i] = lerp(down[i], tent(level[i + 1]), radius).
        const scatter = Math.max(0, Math.min(1, this.radius));
        const up: GpuTexture[] = [];
        let blurrier = down[down.length - 1]!;
        for (let i = down.length - 2; i >= 0; i--) {
            const level = ctx.acquire(sizes[i]![0], sizes[i]![1]);
            this.upPipeline.dispatchThreads({
                input: blurrier, other: down[i], output: level.uav, linearClamp: this.sampler, size: sizes[i], texel: [1 / blurrier.width, 1 / blurrier.height], scatter,
            }, sizes[i]!);
            up.push(level);
            blurrier = level;
        }
        const output = ctx.acquire();
        this.compositePipeline.dispatchThreads({
            input: blurrier, other: input, output: output.uav, linearClamp: this.sampler, size: [ctx.width, ctx.height],
            texel: [1 / blurrier.width, 1 / blurrier.height], intensity: Math.min(1, this.intensity),
        }, [ctx.width, ctx.height]);
        for (const t of down) ctx.release(t);
        for (const t of up) ctx.release(t);
        return output;
    }

    override dispose(): void {
        this.downPipeline?.dispose();
        this.upPipeline?.dispose();
        this.compositePipeline?.dispose();
        this.sampler?.dispose();
        this.downPipeline = this.upPipeline = this.compositePipeline = null;
        this.sampler = null;
    }
}
