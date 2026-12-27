import { ComputePipeline, createComputePipeline, createSampler, createTexture, GpuSampler, GpuTexture, TextureUsage } from "../gpu";
import { NovaError } from "../errors";
import type { PostContext } from "./post";
import { FRAME_DATA_FLOATS } from "./gpuscene";

/** Logarithmic axial slices from near to far in meters. RGBA16F or RGBA32F 3D texture, at least two slices.
 * Before integration RGB is radiance per meter and A extinction per meter. After integration RGB is
 * accumulated radiance and A transmittance at each slice's far boundary. Both are before exposure. */
export interface FogGrid {
    volume: GpuTexture;
    near: number;
    far: number;
}

/** Projection of a froxel grid. Shift in NDC, parallel depth span and parallel near plane in meters.
 * Omit projection only for centered perspective. Supplied by RenderFrame.update. */
export interface FogProjection {
    focal: readonly [number, number];
    perspective: boolean;
    projection?: readonly [number, number, number, number];
}

/** @internal */
export function checkFogRange(near: number, far: number, view?: FogProjection): void {
    const n = Math.fround(near), f = Math.fround(far);
    if (!(n > 0 && f > n && Number.isFinite(Math.fround(f / n))))
        throw new NovaError("NV-RENDER-0001", "fog requires 0 < near < far and finite float32 depth range");
    if (view && (typeof view.perspective !== "boolean" || view.focal.length !== 2 ||
        !view.focal.every(v => Math.fround(v) > 0 && Number.isFinite(Math.fround(v))) ||
        (view.projection && (view.projection.length !== 4 || !view.projection.every(v => Number.isFinite(Math.fround(v))))) ||
        (!view.perspective && !(view.projection && view.projection[2] > 0))))
        throw new NovaError("NV-RENDER-0001", "fog requires positive focal scales and valid projection including parallel span and near plane");
}

function rgba(t: GpuTexture, usage: number): boolean {
    return !t.disposed && t.arrayLayers === 1 && (t.usage & usage) === usage && (t.format === "rgba16float" || t.format === "rgba32float");
}

function checkGrid(grid: FogGrid, view?: FogProjection): void {
    checkFogRange(grid.near, grid.far, view);
    const t = grid.volume;
    if (!rgba(t, TextureUsage.Sampled) || t.depth < 2 || Math.max(t.width, t.height, t.depth) > 2048)
        throw new NovaError("NV-RENDER-0001", "fog requires a live sampled rgba16float or rgba32float 3D grid with 2..2048 slices");
}

/** Independent fog integration and compositing. No lighting, history or post stack required.
 * Without a grid, import nova.mediumintegral in Slang. For height fog (高度雾、雾中物体断层) use
 * heightFogSegment(radiance, float3(density,falloff,baseHeight), eye.y, unitRay.y, metres).
 * Use the same profile for every surface and sky ray. Feed composeMedium(segment,float4(linearRGB,0))
 * before exposure. For constant extinction and independent emission use mediumSegment instead.
 * @effect 在项目自绘底图上按深度合成雾，可以独立修改散射光或透射率。Composite fog over a custom image using depth and editable scattering and transmittance.
 * @example
 * const passes = new FogPasses();
 * const integrated = passes.integrate({ volume, near: 0.1, far: 80 }, view);
 * passes.composite(integrated, meters, color, output, 1, false);
 * passes.dispose();
 */
export class FogPasses {
    private readonly pipelines = new Map<string, ComputePipeline>();
    private sampler?: GpuSampler;
    private target?: GpuTexture;

    private pipeline(name: "fog_integrate" | "fog_apply", define?: string): ComputePipeline {
        const key = define ? `${name}+${define}` : name;
        let p = this.pipelines.get(key);
        if (!p) {
            p = createComputePipeline({ file: `nova/${name}.slang`, entry: "main", name: `nova ${key}`, defines: define ? [define] : [] });
            this.pipelines.set(key, p);
        }
        return p;
    }

    /** One front-to-back scan per grid column. Supply a distinct storage and sampled 3D texture or
     * borrow an internal rgba16float result overwritten on reuse and released on resize or dispose. */
    integrate(medium: FogGrid, view: FogProjection, output?: GpuTexture): FogGrid {
        checkGrid(medium, view);
        const { near, far, volume } = medium, { width, height, depth } = volume;
        const usage = TextureUsage.Storage | TextureUsage.Sampled;
        if (!output) {
            if (!this.target || this.target.disposed || this.target.width !== width || this.target.height !== height || this.target.depth !== depth) {
                this.target?.dispose();
                this.target = createTexture({ width, height, depth, format: "rgba16float", usage, name: "nova fog integrated" });
            }
            output = this.target;
        }
        if (output === volume || !rgba(output, usage) || output.width !== width || output.height !== height || output.depth !== depth)
            throw new NovaError("NV-RENDER-0001", "fog integration needs a distinct matching sampled storage grid");
        this.pipeline("fog_integrate", view.perspective ? undefined : "NOVA_FOG_ORTHOGRAPHIC").dispatchThreads({
            interval: [near, far], focal: [...view.focal], projection: [...(view.projection ?? [0, 0, 0, 0])], grid: [width, height, depth],
            volume, output: output.uav,
        }, [width, height]);
        return { volume: output, near, far };
    }

    /** One dispatch. Positive axial meters (r16float/r32float), zero for sky. Linear HDR input and distinct
     * storage output, same pixel size. Exposure scales only inscattering. No history update. */
    composite(grid: FogGrid, linearDepth: GpuTexture, input: GpuTexture, output: GpuTexture,
        exposure: number | Pick<PostContext, "frameBuffer" | "exposure"> = 1, coverSky = true): GpuTexture {
        checkGrid(grid);
        const { width, height } = input;
        if (!rgba(input, TextureUsage.Sampled) || !rgba(output, TextureUsage.Storage) || output === input ||
            linearDepth.disposed || !(linearDepth.usage & TextureUsage.Sampled) || !["r32float", "r16float"].includes(linearDepth.format) ||
            [input, output, linearDepth].some(t => t.depth !== 1 || t.arrayLayers !== 1 || t.width !== width || t.height !== height) ||
            typeof coverSky !== "boolean" || (typeof exposure === "number" ? exposure < 0 || !Number.isFinite(Math.fround(exposure)) :
                exposure.frameBuffer.disposed || exposure.frameBuffer.stride !== FRAME_DATA_FLOATS * 4 || exposure.exposure.disposed || exposure.exposure.stride !== 16))
            throw new NovaError("NV-RENDER-0001", "fog composite requires matching 2D linear depth and distinct floating RGBA images, valid exposure and boolean coverSky");
        this.sampler ??= createSampler({ filter: "linear", address: "clamp", name: "nova fog composite" });
        this.pipeline("fog_apply", typeof exposure === "number" ? "NOVA_FOG_FIXED_EXPOSURE" : undefined).dispatchThreads({
            ...(typeof exposure === "number" ? { exposure } : { frame: exposure.frameBuffer, exposureState: exposure.exposure }),
            grid: [grid.near, grid.far, grid.volume.depth, coverSky ? 1 : 0], linearDepth, input, output: output.uav,
            integrated: grid.volume, samp: this.sampler, size: [width, height],
        }, [width, height]);
        return output;
    }

    dispose(): void {
        for (const p of this.pipelines.values()) p.dispose();
        this.pipelines.clear();
        this.target?.dispose(); this.sampler?.dispose();
        this.target = this.sampler = undefined;
    }
}
