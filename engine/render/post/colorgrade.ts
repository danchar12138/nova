// Color grading before tone mapping (shader: nova/post_colorgrade.slang; LUT and OpenColorIO subset: grading.ts).
import { readText } from "../../fs";
import {
    GpuSampler, GpuTexture, TextureUsage, createComputePipeline, createSampler, createTexture, type ComputePipeline,
} from "../../gpu";
import { PostEffect, type PostContext } from "../post";
import { bakeColorChain, parseCube, parseOcio, type ColorOp } from "./grading";

/**
 * Color grading of the linear HDR image before tone mapping: `exposure` (stops), `contrast` about mid grey 0.18, `saturation`, then a
 * lookup table. The table is a chain of transforms (a `.cube` LUT, or the transforms of a small OpenColorIO config) baked into one 3D
 * LUT of `lutSize`^3 entries that is sampled with trilinear filtering.
 *
 * LUTs are evaluated on a log shaper: the linear value is encoded as `(log2(x / 0.18) + 10) / 16.5`, so the table's 0..1 input covers
 * -10 .. +6.5 stops around mid grey, and its 0..1 output is decoded with the inverse. An identity `.cube` therefore changes nothing and a
 * LUT written for log footage grades the HDR image the way it grades log footage. Radiance above +6.5 stops (about 16) keeps its extra
 * brightness (the result is scaled by the excess).
 *
 * Supported OpenColorIO subset (see {@link parseOcio}): only the `.cube` FileTransform, MatrixTransform, ExponentTransform, CDLTransform
 * and ExposureContrastTransform (linear style), read from a minimal config; no color space graph, looks, displays, log transforms or
 * inverse directions. Unsupported entries are skipped and listed in {@link warnings}.
 *
 * @effect 调整整幅画面的明暗和色彩强度，降低饱和度会使画面接近灰色。Reduce saturation to drain color from the whole picture, or adjust exposure and contrast.
 * @example
 * ```ts
 * const renderer = new Renderer();
 * const grade = renderer.post.get<ColorGrade>("color-grade")!;
 * grade.enabled = true;
 * grade.loadCube("grade/teal-orange.cube"); // path relative to the project
 * grade.saturation = 1.1;
 * grade.exposure = 0.3; // stops
 * ```
 */
export class ColorGrade extends PostEffect {
    readonly name = "color-grade";
    override enabled = false;
    /** Exposure change before grading, in stops (EV). */
    exposure = 0;
    /** Contrast about mid grey (0.18): 1 = unchanged, above 1 steeper. Scales all channels by the luminance so hue is kept. */
    contrast = 1;
    /** Saturation: 0 = grey, 1 = unchanged, above 1 more saturated. */
    saturation = 1;
    /** Weight of the LUT (0 = bypassed, 1 = fully applied). */
    lutIntensity = 1;
    /** Entries per axis of the baked 3D LUT (17 to 65); 0 = automatic (33, or the size of the largest .cube loaded). Changing it rebakes. */
    lutSize = 0;
    /** Problems found while loading (skipped OpenColorIO transforms, files that could not be read). Cleared by every load. */
    readonly warnings: string[] = [];

    private ops: ColorOp[] = [];
    private dirty = false;
    private lutTexture: GpuTexture | null = null;
    private bakedSize = 0;
    private pipeline: ComputePipeline | null = null;
    private sampler: GpuSampler | null = null;

    /** True when a LUT chain is loaded. */
    get hasLut(): boolean {
        return this.ops.length > 0;
    }

    /** Loads a `.cube` file (1D or 3D) as the LUT. `path` is relative to the project directory. Throws NV-ASSET-0001 for a malformed file. */
    loadCube(path: string): void {
        this.warnings.length = 0;
        this.setChain([{ type: "lut", lut: parseCube(readText(path), path) }]);
    }

    /** Loads the transform chain of a minimal `.ocio` config (subset, see the class description). Problems go to {@link warnings}. */
    loadOcio(path: string): void {
        this.warnings.length = 0;
        const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
        const chain = parseOcio(readText(path), readText, slash >= 0 ? path.slice(0, slash) : "");
        this.warnings.push(...chain.warnings);
        this.setChain(chain.ops);
    }

    /** Uses an explicit chain of operations (see {@link ColorOp}) as the LUT. */
    setChain(ops: readonly ColorOp[]): void {
        this.ops = [...ops];
        this.dirty = true;
    }

    /** Removes the LUT; exposure, contrast and saturation stay. */
    clearLut(): void {
        this.setChain([]);
    }

    private bake(): void {
        let size = this.lutSize;
        if (!(size >= 2)) {
            size = 33;
            for (const op of this.ops) if (op.type === "lut" && op.lut.dimension === 3) size = Math.max(size, op.lut.size);
        }
        size = Math.max(17, Math.min(65, Math.round(size)));
        if (!this.lutTexture || this.bakedSize !== size) {
            this.lutTexture?.dispose();
            this.lutTexture = createTexture({
                width: size * size, height: size, format: "rgba16float", usage: TextureUsage.Sampled | TextureUsage.CopyDst, name: "nova color grade lut",
            });
            this.bakedSize = size;
        }
        this.lutTexture.write(bakeColorChain(this.ops, size));
        this.dirty = false;
    }

    apply(ctx: PostContext, input: GpuTexture): GpuTexture {
        const lutOn = this.ops.length > 0 && this.lutIntensity > 0;
        if (!lutOn && this.exposure === 0 && this.contrast === 1 && this.saturation === 1) return input;
        if (lutOn && (this.dirty || !this.lutTexture)) this.bake();
        this.pipeline ??= createComputePipeline({ file: "nova/post_colorgrade.slang", name: "nova color grade" });
        this.sampler ??= createSampler({ filter: "linear", address: "clamp", name: "nova color grade sampler" });
        const output = ctx.acquire();
        this.pipeline.dispatchThreads({
            input, lut: this.lutTexture ?? input, output: output.uav, linearClamp: this.sampler, size: [ctx.width, ctx.height], lutSize: this.bakedSize,
            lutIntensity: this.lutIntensity, exposure: 2 ** this.exposure, contrast: this.contrast, saturation: this.saturation, hasLut: lutOn ? 1 : 0,
        }, [ctx.width, ctx.height]);
        return output;
    }

    override dispose(): void {
        this.lutTexture?.dispose();
        this.pipeline?.dispose();
        this.sampler?.dispose();
        this.lutTexture = null;
        this.pipeline = null;
        this.sampler = null;
        this.bakedSize = 0;
        this.dirty = this.ops.length > 0;
    }
}
