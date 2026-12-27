// Energy conserving bloom: dual filter pyramid (shaders: nova/post_bloom.slang).
import { GpuSampler, TextureUsage, createComputePipeline, createSampler, type ComputePipeline, type GpuTexture } from "../../gpu";
import { renderConfig } from "../../app";
import { NovaError } from "../../errors";
import { PostEffect, PostResources, type PostContext } from "../post";

/**
 * Physically motivated bloom: a fraction `intensity` of the light of every pixel is scattered over the neighbourhood (lens and eye
 * glare), the rest stays. The scattering is a pyramid of up to `levels` 13-tap downsamples (each half the size of the one before) and
 * 3x3 tent upsamples that mix each level with the blurrier one by `radius`; every step is a convex combination, so the total light of
 * the image is unchanged and nothing needs a brightness threshold: bright pixels glow because they carry more light to spread.
 * The image-space size of the glow follows the image size, so it looks the same at every resolution.
 *
 * Custom HDR inputs can use dispatch directly or pyramid for per-level access before a custom composite.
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
    /** Rounded and clamped to 1..8. apply and dispatch stop once either dimension reaches two pixels. */
    levels = 6;
    /** Bloom threshold (泛光，亮度阈值). Pixels below this radiance do not bloom. 1.0 is diffuse white at exposure 1. 0 = no threshold (the energy conserving default). */
    threshold = 0;

    private downPipeline: ComputePipeline | null = null;
    private upPipeline: ComputePipeline | null = null;
    private compositePipeline: ComputePipeline | null = null;
    private sampler: GpuSampler | null = null;

    private scratch?: PostResources;
    private size = "";
    private borrowed: GpuTexture[] = [];

    private begin(input: GpuTexture): PostResources {
        if (input.disposed || input.depth !== 1 || input.arrayLayers !== 1 || !(input.usage & TextureUsage.Sampled) ||
            (input.format !== "rgba16float" && input.format !== "rgba32float") || this.scratch?.owns(input))
            throw new NovaError("NV-RENDER-0001", "Bloom needs independent sampled 2D linear HDR input");
        const key = `${input.width}x${input.height}`;
        if (key !== this.size) { this.scratch?.dispose(); this.scratch = new PostResources(); this.size = key; }
        else for (const t of this.borrowed) this.scratch!.release(t);
        this.borrowed = [];
        return this.scratch!;
    }

    /** Borrow the same 13-tap linear HDR pyramid used by apply. Custom compositors always get the
     * requested level count even in narrow windows. Each step halves both axes, rounded up to at least 1.
     * Valid until this Bloom's next pyramid, dispatch or dispose. Independent of enabled and intensity.
     * @example const glow = bloom.pyramid(hdr); // threshold is in input radiance units
     */
    pyramid(input: GpuTexture): readonly GpuTexture[] {
        const pool = this.begin(input);
        const {down} = this.reduce(input,(w,h) => pool.acquire(w,h),true);
        this.borrowed = down;
        return down;
    }

    /** Apply directly to sampled linear RGBA16F/32F without a Renderer. Returns input at zero intensity,
     * otherwise borrowed RGBA16F until next dispatch, pyramid or dispose. enabled only affects PostStack.
     * @example const luminous = bloom.dispatch(hdr); // before tone mapping
     */
    dispatch(input: GpuTexture): GpuTexture {
        const pool = this.begin(input);
        const {width,height} = input;
        const output = this.apply({ width,height, acquire:(w=width,h=height) => pool.acquire(w,h), release:t => pool.release(t) },input);
        if (output !== input) this.borrowed = [output];
        return output;
    }

    private prepareDown(): void {
        this.downPipeline ??= createComputePipeline({ file: "nova/post_bloom.slang", entry: "down", name: "nova bloom down" });
        this.sampler ??= createSampler({ filter: "linear", address: "clamp", name: "nova bloom sampler" });
    }

    private reduce(input: GpuTexture, acquire: (width:number,height:number) => GpuTexture, fixedCount = false) {
        if (!Number.isFinite(this.levels) || !Number.isFinite(this.threshold)) throw new NovaError("NV-RENDER-0001", "Bloom needs finite levels and threshold");
        this.prepareDown();
        // Level sizes: half, quarter, ... of the image.
        const sizes: Array<[number, number]> = [];
        let w = input.width, h = input.height;
        const levels = Math.max(1, Math.min(8, Math.round(this.levels)));
        for (let i = 0; i < levels; i++) {
            w = Math.max(1, Math.ceil(w / 2));
            h = Math.max(1, Math.ceil(h / 2));
            sizes.push([w, h]);
            if (!fixedCount && (w <= 2 || h <= 2)) break;
        }
        const down = sizes.map(([lw, lh]) => acquire(lw, lh));
        let source = input;
        for (let i = 0; i < down.length; i++) {
            this.downPipeline!.dispatchThreads({
                input: source, output: down[i]!.uav, linearClamp: this.sampler!, size: sizes[i], texel: [1 / source.width, 1 / source.height],
                threshold: this.threshold, firstLevel: i === 0 ? 1 : 0,
            }, sizes[i]!);
            source = down[i]!;
        }
        return {down,sizes};
    }

    apply(ctx: Pick<PostContext,"width" | "height" | "acquire" | "release">, input: GpuTexture): GpuTexture {
        if (!Number.isFinite(this.intensity) || !Number.isFinite(this.radius))
            throw new NovaError("NV-RENDER-0001", "Bloom needs finite intensity and radius");
        if (this.intensity <= 0 && !renderConfig.packageRecording) return input;
        this.upPipeline ??= createComputePipeline({ file: "nova/post_bloom.slang", entry: "up", name: "nova bloom up" });
        this.compositePipeline ??= createComputePipeline({ file: "nova/post_bloom.slang", entry: "composite", name: "nova bloom composite" });
        if (this.intensity <= 0) { this.prepareDown(); return input; }
        const {down,sizes} = this.reduce(input,(w,h) => ctx.acquire(w,h));
        // Upsample from the smallest level: level[i] = lerp(down[i], tent(level[i + 1]), radius).
        const scatter = Math.max(0, Math.min(1, this.radius));
        const up: GpuTexture[] = [];
        let blurrier = down[down.length - 1]!;
        for (let i = down.length - 2; i >= 0; i--) {
            const level = ctx.acquire(sizes[i]![0], sizes[i]![1]);
            this.upPipeline.dispatchThreads({
                input: blurrier, other: down[i], output: level.uav, linearClamp: this.sampler!, size: sizes[i], texel: [1 / blurrier.width, 1 / blurrier.height], scatter,
            }, sizes[i]!);
            up.push(level);
            blurrier = level;
        }
        const output = ctx.acquire();
        this.compositePipeline.dispatchThreads({
            input: blurrier, other: input, output: output.uav, linearClamp: this.sampler!, size: [ctx.width, ctx.height],
            texel: [1 / blurrier.width, 1 / blurrier.height], intensity: Math.min(1, this.intensity),
        }, [ctx.width, ctx.height]);
        for (const t of down) ctx.release(t);
        for (const t of up) ctx.release(t);
        return output;
    }

    override dispose(): void {
        this.scratch?.dispose(); this.scratch = undefined; this.size = ""; this.borrowed = [];
        this.downPipeline?.dispose();
        this.upPipeline?.dispose();
        this.compositePipeline?.dispose();
        this.sampler?.dispose();
        this.downPipeline = this.upPipeline = this.compositePipeline = null;
        this.sampler = null;
    }
}
