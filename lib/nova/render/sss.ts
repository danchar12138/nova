// Separable screen space subsurface scattering of the skin shading model (ADR 0029, Q4): the rasterizer and the hybrid renderer blur the diffuse irradiance of
// skin pixels with the diffusion profile of the material (sss.slang); the path tracers do not need it, they walk through the volume.
import { ComputePipeline, GpuTexture, TextureUsage, createComputePipeline, createTexture } from "../gpu";

/** Weights of the unblurred irradiance and of the four Gaussian levels of the profile (sums to 1; fit of the Christensen-Burley diffusion profile, see sss.slang).
 *
 * @example
 * const total = SSS_WEIGHTS.reduce((a, b) => a + b, 0);   // 1
 */
export const SSS_WEIGHTS: readonly number[] = [0.021, 0.158, 0.168, 0.342, 0.305];

/**
 * The textures and passes of the screen space subsurface scattering: `ensure` allocates the two targets the resolve pass writes the skin pixels into, `run` blurs
 * them level by level and adds the result to the image (rasterizer) or to the diffuse signal of the denoiser (hybrid).
 *
 * @example
 * const sss = new SubsurfaceScattering();
 * const [irradiance, albedo] = sss.ensure(1920, 1080);   // the resolve pass writes the skin pixels into these
 * sss.dispose();
 */
export class SubsurfaceScattering {
    /** Turns the effect off (the skin is shaded with the wrap approximation of the BSDF instead). */
    enabled = true;
    /**
     * Scale of the width of the diffusion profile (1 = the profile of the material's mean free path and albedo). Measured against the 16384 spp reference of
     * q-skin: FLIP of the face view is flat between 0.5 and 2 (0.105 / 0.104 / 0.107), worse at 4 (0.117).
     */
    scale = 1;
    private size = "";
    private sss0: GpuTexture | null = null;   // irradiance to scatter (rgb) and view distance (a)
    private sss1: GpuTexture | null = null;   // albedo (rgb) and mean free path (a)
    private tmp: GpuTexture | null = null;
    private cur: GpuTexture | null = null;
    private acc: GpuTexture | null = null;
    private dummy: [GpuTexture, GpuTexture] | null = null;
    private pipelines: Record<string, ComputePipeline> = {};

    private pipeline(entry: string): ComputePipeline {
        return this.pipelines[entry] ??= createComputePipeline({ file: "nova/sss.slang", entry, name: `nova sss ${entry}` });
    }

    /** The two targets for a render size (allocated on first use and on a size change); the resolve pass writes the skin pixels into them. */
    ensure(width: number, height: number): [GpuTexture, GpuTexture] {
        const key = `${width}x${height}`;
        if (key !== this.size) {
            this.release();
            const make = (name: string): GpuTexture => createTexture({ width, height, format: "rgba16float", usage: TextureUsage.Sampled | TextureUsage.Storage, name: `nova sss ${name}` });
            this.sss0 = make("irradiance");
            this.sss1 = make("albedo");
            this.tmp = make("tmp");
            this.cur = make("level");
            this.acc = make("sum");
            this.size = key;
        }
        return [this.sss0!, this.sss1!];
    }

    /** One pixel stand-ins for the resolve pass's parameters while the effect is off (nothing is written to them). */
    get placeholders(): [GpuTexture, GpuTexture] {
        this.dummy ??= [0, 1].map((i) => createTexture({ width: 1, height: 1, format: "rgba16float", usage: TextureUsage.Sampled | TextureUsage.Storage, name: `nova sss dummy ${i}` })) as [GpuTexture, GpuTexture];
        return this.dummy;
    }

    /** Clears the targets (call right before the resolve pass). */
    clear(width: number, height: number): void {
        const [u, t] = this.placeholders;
        this.pipeline("clear").dispatchThreads({
            src: t, params: t, dst: u.uav, acc: this.sss0!.uav, output: this.sss1!.uav, size: [width, height],
            mode: 0, level: 1, direction: 0, focal: 1, scale: 1, weight0: 0, weight1: 0, weight2: 0, weight3: 0, weight4: 0,
        }, [width, height]);
    }

    /**
     * Blurs the scattered irradiance and adds it: `target` is the HDR image (`hybrid` false: albedo * scattered light is added) or the denoiser's diffuse signal
     * (`hybrid` true: the scattered light is added in YCoCg). `focal` is the projection scale in pixels (projection[1][1] * height / 2).
     */
    run(target: GpuTexture, width: number, height: number, focal: number, hybrid: boolean): void {
        const w = SSS_WEIGHTS;
        const [u, t] = this.placeholders;
        const base = { size: [width, height] as [number, number], mode: hybrid ? 1 : 0, focal, scale: this.scale, weight0: w[0]!, weight1: w[1]!, weight2: w[2]!, weight3: w[3]!, weight4: w[4]! };
        const grid: [number, number] = [width, height];
        this.pipeline("start").dispatchThreads({ ...base, src: this.sss0, params: this.sss1, dst: u.uav, acc: this.acc!.uav, output: u.uav, level: 1, direction: 0 }, grid);
        for (let level = 1; level <= 4; level++) {
            const input = level === 1 ? this.sss0! : this.cur!;
            this.pipeline("blur").dispatchThreads({ ...base, src: input, params: this.sss1, dst: this.tmp!.uav, acc: this.acc!.uav, output: u.uav, level, direction: 0 }, grid);
            this.pipeline("blur").dispatchThreads({ ...base, src: this.tmp, params: this.sss1, dst: this.cur!.uav, acc: this.acc!.uav, output: u.uav, level, direction: 1 }, grid);
        }
        this.pipeline("merge").dispatchThreads({ ...base, src: t, params: this.sss1, dst: u.uav, acc: this.acc!.uav, output: target.uav, level: 1, direction: 0 }, grid);
    }

    private release(): void {
        for (const t of [this.sss0, this.sss1, this.tmp, this.cur, this.acc]) t?.dispose();
        this.sss0 = this.sss1 = this.tmp = this.cur = this.acc = null;
        this.size = "";
    }

    dispose(): void {
        this.release();
        this.dummy?.forEach((t) => t.dispose());
        this.dummy = null;
        for (const p of Object.values(this.pipelines)) p.dispose();
        this.pipelines = {};
    }
}
