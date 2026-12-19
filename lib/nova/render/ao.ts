// Screen space ambient occlusion with bent normals (GTAO, PLAN 12.10 P7). Runs between the visibility pass and the lighting pass; the
// lighting multiplies the diffuse and specular ambient terms with it. Shaders: gtao_depth, gtao, gtao_blur.
import { renderConfig } from "../app";
import {
    ComputePipeline, GpuBuffer, GpuTexture, TextureUsage, createComputePipeline, createTexture,
} from "../gpu";

/**
 * Settings of the ambient occlusion (`renderer.ao`).
 *
 * @example
 * renderer.ao.radius = 2;       // metres
 * renderer.ao.intensity = 1.2;
 * renderer.ao.enabled = true;
 */
export class AmbientOcclusion {
    /** Whether the occlusion is computed and applied. */
    enabled = true;
    /** Search radius in world space, meters. */
    radius = 1.5;
    /** Fraction of the radius over which occluders fade out (0.6: the outer 60 percent). */
    falloff = 0.6;
    /** Strength: the visibility is raised to this power (1 = physically based). */
    intensity = 1;
    /** Slice directions per pixel per frame (1 to 4). */
    slices = 2;
    /** Samples per direction side (4 to 16). */
    steps = 8;

    constructor() {
        // nova.json: "render": { "ao": { "radius": 2, "enabled": false, ... } } sets any of the settings above.
        Object.assign(this, renderConfig.extra.ao ?? {});
    }

    private depthPipeline: ComputePipeline | null = null;
    private tracePipeline: ComputePipeline | null = null;
    private blurPipeline: ComputePipeline | null = null;
    private linear: GpuTexture | null = null;
    private raw: GpuTexture | null = null;
    private blurred: GpuTexture | null = null;
    private sizeKey = "";
    private touch: ComputePipeline | null = null;

    /** Creates the textures for `size` and returns the heap index of the linear depth texture (meters along the view axis; written by {@link run}), for passes that read it bindlessly. */
    prepare(size: readonly [number, number]): number {
        this.ensure(size);
        return this.linear!.srvIndex;
    }

    /** The blurred result: x = visibility, yzw = view space bent normal. Null until the first run. */
    get texture(): GpuTexture | null {
        return this.blurred;
    }

    /**
     * Computes the occlusion of the frame that `depth` (reversed z, Sampled) holds. `focal` is the projection scale (the camera's
     * projection matrix elements [0] and [5]); only perspective cameras are supported.
     */
    run(depth: GpuTexture, frame: GpuBuffer, size: readonly [number, number], focal: readonly [number, number], frameIndex: number, occlusion = true): void {
        this.ensure(size);
        this.depthPipeline ??= createComputePipeline({ file: "nova/gtao_depth.slang", entry: "main", name: "nova gtao depth" });
        this.tracePipeline ??= createComputePipeline({ file: "nova/gtao.slang", entry: "main", name: "nova gtao" });
        this.blurPipeline ??= createComputePipeline({ file: "nova/gtao_blur.slang", entry: "main", name: "nova gtao blur" });
        const dims: [number, number] = [size[0], size[1]];
        this.depthPipeline.dispatchThreads({ frame, depth, output: this.linear!.uav, size: dims }, dims);
        if (!occlusion) {
            // Only the linear depth is wanted (contact shadows): leave it readable as a shader resource.
            this.touch ??= createComputePipeline({ file: "nova/touch.slang", entry: "main", name: "nova touch" });
            this.touch.dispatch({ buffer: this.linear }, [1]);
            return;
        }
        this.tracePipeline.dispatchThreads({
            viewDepth: this.linear, output: this.raw!.uav, size: dims, focal: [focal[0], focal[1]], radius: this.radius, falloff: this.falloff,
            slices: Math.max(1, Math.min(4, Math.round(this.slices))), steps: Math.max(2, Math.min(16, Math.round(this.steps))), frameNumber: frameIndex,
        }, dims);
        this.blurPipeline.dispatchThreads({ input: this.raw, viewDepth: this.linear, output: this.blurred!.uav, size: dims }, dims);
    }

    private ensure(size: readonly [number, number]): void {
        const key = `${size[0]}x${size[1]}`;
        if (key !== this.sizeKey) {
            this.releaseTargets();
            this.linear = createTexture({ width: size[0], height: size[1], format: "r32float", usage: TextureUsage.Storage | TextureUsage.Sampled, name: "nova ao depth" });
            this.raw = createTexture({ width: size[0], height: size[1], format: "rgba16float", usage: TextureUsage.Storage | TextureUsage.Sampled, name: "nova ao raw" });
            this.blurred = createTexture({ width: size[0], height: size[1], format: "rgba16float", usage: TextureUsage.Storage | TextureUsage.Sampled, name: "nova ao" });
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
        this.linear = this.raw = this.blurred = null;
        this.sizeKey = "";
    }
}
