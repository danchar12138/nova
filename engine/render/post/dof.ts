// Depth of field with a bokeh gather (shaders: nova/post_dof.slang).
import { createComputePipeline, type ComputePipeline, type GpuTexture } from "../../gpu";
import { PostEffect, type PostContext } from "../post";

/**
 * Depth of field (景深) from the physical camera (`renderer.physicalCamera`): the circle of confusion of a point at distance S2 is
 * `c = f^2 / (N (S1 - f)) * |S2 - S1| / S2` on the sensor (f focal length, N aperture f-number, S1 focus distance), converted to pixels
 * with the sensor width. Points in front of the focus plane blur over what is behind them (near field, with a soft edge); points behind
 * it blur without bleeding over sharp objects in front (far field). The sky is at infinity. The aperture can be round or a polygon of
 * `blades` blades.
 *
 * The sensor width is taken from the camera's field of view by default (`useCameraFov`), so the blur matches what the projection shows;
 * set it to false to use `renderer.physicalCamera.sensorWidth` with the camera's own focal length instead.
 *
 * @effect 保留焦平面附近的清晰细节，使远处背景和近处前景虚化。Keep the subject in focus while blurring the foreground and background.
 * @example
 * ```ts
 * const renderer = new Renderer();
 * const dof = renderer.post.get<DepthOfField>("depth-of-field")!;
 * dof.enabled = true;
 * Object.assign(renderer.physicalCamera, { focalLength: 85, aperture: 1.8, focusDistance: 4 }); // mm, f-number, meters
 * dof.blades = 7;
 * ```
 */
export class DepthOfField extends PostEffect {
    readonly name = "depth-of-field";
    override enabled = false;
    /** Derive the sensor width from the camera's field of view (true) or use `physicalCamera.sensorWidth` (false). */
    useCameraFov = true;
    /** Largest blur radius as a fraction of the image height (0.02 = 2 percent, 22 px at 1080p). */
    maxBlur = 0.02;
    /** Upper limit of gather samples per pixel (8 to 96); fewer samples are used where the blur is small. */
    taps = 32;
    /** Number of aperture blades (3 to 12); 0 = round aperture. */
    blades = 0;
    /** Rotation of the polygonal aperture, degrees. */
    bladeRotation = 0;

    private preparePipeline: ComputePipeline | null = null;
    private tilePipeline: ComputePipeline | null = null;
    private gatherPipeline: ComputePipeline | null = null;

    apply(ctx: PostContext, input: GpuTexture): GpuTexture {
        const cam = ctx.camera;
        const f = Math.max(1e-3, cam.focalLength * 1e-3);           // meters
        const focus = Math.max(cam.focusDistance, f * 1.01);        // meters
        const sensor = this.useCameraFov && ctx.perspective ? (2 * f) / Math.max(ctx.focal[0], 1e-3) : cam.sensorWidth * 1e-3; // meters
        // Radius in pixels of the circle of confusion of a point at infinity: half of f^2 / (N (S1 - f)), in sensor widths times the width.
        const cocScale = 0.5 * (f * f) / (Math.max(cam.aperture, 0.1) * (focus - f)) * (ctx.width / sensor);
        const maxRadius = Math.max(1, this.maxBlur * ctx.height);
        this.preparePipeline ??= createComputePipeline({ file: "nova/post_dof.slang", entry: "prepare", name: "nova dof prepare" });
        this.tilePipeline ??= createComputePipeline({ file: "nova/post_dof.slang", entry: "tile", name: "nova dof tiles" });
        this.gatherPipeline ??= createComputePipeline({ file: "nova/post_dof.slang", entry: "gather", name: "nova dof gather" });
        const tile = Math.max(8, Math.ceil(maxRadius));
        const grid: [number, number] = [Math.ceil(ctx.width / tile), Math.ceil(ctx.height / tile)];
        const prepared = ctx.acquire();
        const tiles = ctx.acquire(grid[0], grid[1]);
        const output = ctx.acquire();
        const common = {
            size: [ctx.width, ctx.height], renderSize: [ctx.renderWidth, ctx.renderHeight], tileGrid: grid, tile, cocScale, focusDistance: focus, maxRadius,
            taps: Math.max(8, Math.min(96, Math.round(this.taps))), blades: this.blades >= 3 ? Math.min(12, Math.round(this.blades)) : 0,
            bladeRotation: (this.bladeRotation * Math.PI) / 180,
        };
        this.preparePipeline.dispatchThreads({ ...common, input, depth: ctx.linearDepth(), output: prepared.uav }, [ctx.width, ctx.height]);
        this.tilePipeline.dispatch({ ...common, input: prepared, output: tiles.uav }, [grid[0], grid[1], 1]);
        this.gatherPipeline.dispatchThreads({ ...common, input: prepared, tiles, output: output.uav }, [ctx.width, ctx.height]);
        ctx.release(prepared);
        ctx.release(tiles);
        return output;
    }

    override dispose(): void {
        this.preparePipeline?.dispose();
        this.tilePipeline?.dispose();
        this.gatherPipeline?.dispose();
        this.preparePipeline = this.tilePipeline = this.gatherPipeline = null;
    }
}
