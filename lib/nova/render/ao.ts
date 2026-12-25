// Screen space ambient occlusion with bent normals (GTAO). Runs between the visibility pass and the lighting pass; the
// lighting multiplies the diffuse and specular ambient terms with it. Shaders: gtao_depth, gtao, gtao_blur.
import { renderConfig } from "../app";
import type { Matrix4 } from "../math";
import { NovaError } from "../errors";
import {
    ComputePipeline, GpuBuffer, GpuTexture, TextureUsage, createComputePipeline, createTexture,
} from "../gpu";

/**
 * Ambient occlusion for {@link Renderer.ao} or a project-owned depth texture via {@link AmbientOcclusion.fromLinearDepth}.
 * The renderer selects screen-space or traced visibility. A custom dispatch is explicit, independent of enabled and intensity.
 *
 * @example
 * renderer.ao.radius = 2;       // metres
 * renderer.ao.intensity = 1.2;
 * renderer.ao.enabled = true;
 */
export class AmbientOcclusion {
    private active = true;
    /** Enables renderer scheduling. Explicit dispatches are independent. */
    get enabled(): boolean { return this.active; }
    set enabled(value: boolean) {
        if (typeof value !== "boolean") throw new NovaError("NV-RENDER-0001", "AO enabled must be boolean");
        this.active = value;
    }
    private radiusMeters = 1.5;
    /** Positive search radius in meters. Hybrid ray queries stop at this distance. */
    get radius(): number { return this.radiusMeters; }
    set radius(value: number) {
        if (!Number.isFinite(value) || !(Math.fround(value) > 0) || !Number.isFinite(Math.fround(value)))
            throw new NovaError("NV-RENDER-0001", "AO radius must be a positive float32 distance in meters");
        this.radiusMeters = value;
    }
    /** Fraction of the radius over which occluders fade out (0.6: the outer 60 percent). */
    falloff = 0.6;
    private power = 1;
    /** Nonnegative power applied to visibility during lighting, 1 leaves it unchanged. */
    get intensity(): number { return this.power; }
    set intensity(value: number) {
        if (!Number.isFinite(value) || value < 0 || !Number.isFinite(Math.fround(value)))
            throw new NovaError("NV-RENDER-0001", "AO intensity must be a finite nonnegative float32");
        this.power = value;
    }
    /** Slice directions per pixel per frame (1 to 4). */
    slices = 2;
    /** Samples per direction side (integer 2 to 16). */
    steps = 8;

    constructor() {
        // nova.json: "render": { "ao": { "radius": 2, "enabled": false, ... } } sets any of the settings above.
        const options = renderConfig.extra.ao;
        if (options === undefined) return;
        if (!options || typeof options !== "object" || Array.isArray(options))
            throw new NovaError("NV-RENDER-0001", "render.ao must be an object");
        for (const key of Object.keys(options)) {
            if (!["enabled", "radius", "intensity", "falloff", "slices", "steps"].includes(key))
                throw new NovaError("NV-RENDER-0001", `unknown render.ao setting: ${key}`);
        }
        Object.assign(this, options);
        this.validateSampling();
    }

    private depthPipeline: ComputePipeline | null = null;
    private tracePipeline: ComputePipeline | null = null;
    private blurPipeline: ComputePipeline | null = null;
    private linear: GpuTexture | null = null;
    private raw: GpuTexture | null = null;
    private blurred: GpuTexture | null = null;
    private result: GpuTexture | null = null;
    private sizeKey = "";
    private touch: ComputePipeline | null = null;

    /** Creates the textures for `size` and returns the heap index of the linear depth texture (meters along the view axis; written by {@link run}), for passes that read it bindlessly. */
    prepare(size: readonly [number, number]): number {
        this.resize(size);
        this.result = null;
        this.linear ??= this.target(size, "r32float", "depth");
        return this.linear.srvIndex;
    }

    /** Latest dispatched result, null after prepare, depth-only runs or disposal. Owned by this instance. */
    get texture(): GpuTexture | null { return this.result; }

    /** Trace a project-owned perspective depth texture without constructing Renderer or a frame buffer.
     * Sampled 2D r32float or r16float. Positive forward meters, zero for sky. Pass the perspective
     * projection matrix used to draw depth, including lens shift and jitter (clip W = -view Z, no skew),
     * or positive [P00,P11] for a centered frustum. Frame selects a 64-phase pattern. False skips the 5x5 filter.
     * Returns borrowed RGBA16F (visibility, view-space bent normal XYZ) until resize/dispose, overwritten on reuse.
     * Up to 2*slices*steps samples per pixel. Search limited to 256 pixels, skipped below 1.5 pixels.
     * No offscreen or hidden surfaces. Missing depth derivatives assume zero slope on that axis.
     * NV-RENDER-0001 rejects invalid texture, camera or sampling settings.
     * @example
     * const ao = new AmbientOcclusion();
     * const visibility = ao.fromLinearDepth(meters, camera.projectionMatrix, frame);
     * shade.dispatchThreads({ visibility }, [meters.width, meters.height]);
     * ao.dispose();
     */
    fromLinearDepth(depth: GpuTexture, projection: Matrix4 | readonly [number, number], frameIndex = 0, blur = true): GpuTexture {
        if (depth.disposed || depth.depth !== 1 || depth.arrayLayers !== 1 || !(depth.usage & TextureUsage.Sampled) ||
            (depth.format !== "r32float" && depth.format !== "r16float"))
            throw new NovaError("NV-RENDER-0001", "AO requires live Sampled 2D r32float or r16float forward depth in meters");
        if (!projection || typeof projection !== "object")
            throw new NovaError("NV-RENDER-0001", "AO requires a perspective matrix or [P00,P11]");
        const e = "elements" in projection ? projection.elements : null;
        if (e && (e[11] !== -1 || e[15] !== 0 || e[1] !== 0 || e[4] !== 0 || e[12] !== 0 || e[13] !== 0 ||
            e[3] !== 0 || e[7] !== 0 || !Number.isFinite(Math.fround(e[8]!)) || !Number.isFinite(Math.fround(e[9]!))))
            throw new NovaError("NV-RENDER-0001", "AO needs an unskewed perspective projection with finite lens shift and clip W = -view Z");
        const focal = "elements" in projection ? [projection.elements[0]!, projection.elements[5]!] : projection;
        if (focal.length !== 2 || !focal.every(v => Number.isFinite(v) && Math.fround(v) > 0 && Number.isFinite(Math.fround(v))) ||
            !Number.isSafeInteger(frameIndex) || frameIndex < 0 || typeof blur !== "boolean")
            throw new NovaError("NV-RENDER-0001", "AO requires positive perspective scales, a nonnegative frame integer and boolean blur");
        this.validateSampling();
        const size: [number, number] = [depth.width, depth.height];
        this.resize(size);
        this.result = null;
        this.raw ??= this.target(size, "rgba16float", "raw");
        this.tracePipeline ??= createComputePipeline({ file: "nova/gtao.slang", entry: "main", name: "nova gtao" });
        this.tracePipeline.dispatchThreads({ viewDepth: depth, output: this.raw.uav, size, focal: [focal[0], focal[1]],
            shift: e ? [e[8]!, e[9]!] : [0, 0],
            radius: this.radius, falloff: this.falloff, slices: this.slices, steps: this.steps, frameNumber: frameIndex % 64 }, size);
        if (!blur) { this.result = this.raw; return this.raw; }
        this.blurred ??= this.target(size, "rgba16float", "filtered");
        this.blurPipeline ??= createComputePipeline({ file: "nova/gtao_blur.slang", entry: "main", name: "nova gtao blur" });
        this.blurPipeline.dispatchThreads({ input: this.raw, viewDepth: depth, output: this.blurred.uav, size }, size);
        this.result = this.blurred;
        return this.blurred;
    }

    private validateSampling(): void {
        if (!Number.isInteger(this.slices) || this.slices < 1 || this.slices > 4 ||
            !Number.isInteger(this.steps) || this.steps < 2 || this.steps > 16)
            throw new NovaError("NV-RENDER-0001", "AO requires integer slices in [1,4] and steps in [2,16]");
        if (!Number.isFinite(this.falloff) || this.falloff < 0 || this.falloff > 1)
            throw new NovaError("NV-RENDER-0001", "AO falloff must be in [0,1]");
    }

    /**
     * Computes the occlusion of the frame that `depth` (reversed z, Sampled) holds. Match the perspective projection
     * used to write the depth buffer, as for {@link AmbientOcclusion.fromLinearDepth}.
     */
    run(depth: GpuTexture, frame: GpuBuffer, size: readonly [number, number], projection: Matrix4 | readonly [number, number], frameIndex: number, occlusion = true): void {
        if (size[0] !== depth.width || size[1] !== depth.height)
            throw new NovaError("NV-RENDER-0001", "AO size must match the depth texture");
        this.prepare(size);
        this.depthPipeline ??= createComputePipeline({ file: "nova/gtao_depth.slang", entry: "main", name: "nova gtao depth" });
        const dims: [number, number] = [size[0], size[1]];
        this.depthPipeline.dispatchThreads({ frame, depth, output: this.linear!.uav, size: dims }, dims);
        if (!occlusion) {
            // Only the linear depth is wanted (contact shadows): leave it readable as a shader resource.
            this.touch ??= createComputePipeline({ file: "nova/touch.slang", entry: "main", name: "nova touch" });
            this.touch.dispatch({ buffer: this.linear }, [1]);
            return;
        }
        this.fromLinearDepth(this.linear!, projection, frameIndex);
    }

    private target(size: readonly [number, number], format: string, role: string): GpuTexture {
        return createTexture({ width: size[0], height: size[1], format,
            usage: TextureUsage.Storage | TextureUsage.Sampled | TextureUsage.CopySrc, name: `nova ao ${role}` });
    }

    private resize(size: readonly [number, number]): void {
        const key = `${size[0]}x${size[1]}`;
        if (key !== this.sizeKey) {
            this.releaseTargets();
            this.sizeKey = key;
        }
    }

    dispose(): void {
        this.releaseTargets();
        for (const p of [this.depthPipeline, this.tracePipeline, this.blurPipeline, this.touch]) p?.dispose();
        this.depthPipeline = this.tracePipeline = this.blurPipeline = this.touch = null;
    }

    private releaseTargets(): void {
        this.linear?.dispose();
        this.raw?.dispose();
        this.blurred?.dispose();
        this.result = this.linear = this.raw = this.blurred = null;
        this.sizeKey = "";
    }
}
