// Per-object motion blur from the renderer's motion vectors (shaders: nova/post_motionblur.slang).
import { GpuSampler, createComputePipeline, createSampler, type ComputePipeline, type GpuTexture } from "../../gpu";
import { PostEffect, type PostContext } from "../post";

/**
 * Motion blur (运动模糊) of moving objects and of camera motion, using the per-pixel motion vectors of the scene. The blur length is the distance a
 * pixel travelled during one frame times `shutter / frame time`: a 1/125 s shutter at 60 fps blurs by 0.48 of the per-frame motion, a
 * 1/30 s shutter at 60 fps by the full motion (the shutter fraction is limited to 1). Depth ordering keeps still objects sharp in front of
 * moving ones. Off by default; costs nothing for pixels where nothing moves.
 *
 * @effect 根据屏幕运动方向让快速移动的物体在曝光期间拖出模糊轨迹。Fast movement leaves a streak along the motion vector.
 * @example
 * ```ts
 * const renderer = new Renderer();
 * const blur = renderer.post.get<MotionBlur>("motion-blur")!;
 * blur.enabled = true;
 * renderer.physicalCamera.shutter = 1 / 60; // seconds; longer shutter, longer trails
 * blur.intensity = 1;
 * ```
 */
export class MotionBlur extends PostEffect {
    readonly name = "motion-blur";
    override enabled = false;
    /** Multiplier of the physical blur length (1 = as long as the shutter is open, 0 = none). */
    intensity = 1;
    /** Shutter time in seconds; undefined uses `renderer.physicalCamera.shutter`. */
    shutter: number | undefined = undefined;
    /** Longest blur as a fraction of the image height (0.04 = 4 percent, 43 px at 1080p); longer motion is shortened. */
    maxBlur = 0.04;
    /** Samples along the blur vector (4 to 32). */
    taps = 16;

    private tilePipeline: ComputePipeline | null = null;
    private gatherPipeline: ComputePipeline | null = null;
    private sampler: GpuSampler | null = null;

    apply(ctx: PostContext, input: GpuTexture): GpuTexture {
        const shutter = this.shutter ?? ctx.camera.shutter;
        const frameTime = ctx.deltaTime > 1e-4 ? ctx.deltaTime : 1 / 60;
        const scale = Math.min(1, Math.max(0, shutter) / frameTime) * this.intensity;
        if (scale <= 0) return input;
        this.tilePipeline ??= createComputePipeline({ file: "nova/post_motionblur.slang", entry: "tile", name: "nova motion blur tiles" });
        this.gatherPipeline ??= createComputePipeline({ file: "nova/post_motionblur.slang", entry: "gather", name: "nova motion blur" });
        this.sampler ??= createSampler({ filter: "linear", address: "clamp", name: "nova motion blur sampler" });
        const maxPixels = Math.max(2, this.maxBlur * ctx.height);
        const tile = Math.max(8, Math.ceil(maxPixels * ctx.renderWidth / ctx.width));
        const grid: [number, number] = [Math.ceil(ctx.renderWidth / tile), Math.ceil(ctx.renderHeight / tile)];
        const tiles = ctx.acquire(grid[0], grid[1]);
        const output = ctx.acquire();
        const common = {
            motion: ctx.motion, depth: ctx.linearDepth(), size: [ctx.width, ctx.height], renderSize: [ctx.renderWidth, ctx.renderHeight], tileGrid: grid,
            tile, scale, maxPixels, taps: Math.max(4, Math.min(32, Math.round(this.taps))),
        };
        this.tilePipeline.dispatch({ ...common, output: tiles.uav }, [grid[0], grid[1], 1]);
        this.gatherPipeline.dispatchThreads({ ...common, input, tiles, output: output.uav, linearClamp: this.sampler }, [ctx.width, ctx.height]);
        ctx.release(tiles);
        return output;
    }

    override dispose(): void {
        this.tilePipeline?.dispose();
        this.gatherPipeline?.dispose();
        this.sampler?.dispose();
        this.tilePipeline = this.gatherPipeline = null;
        this.sampler = null;
    }
}
