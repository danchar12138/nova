// Vignette (shader: nova/post_vignette.slang).
import { createComputePipeline, type ComputePipeline, type GpuTexture } from "../../gpu";
import { PostEffect, type PostContext } from "../post";

/**
 * Darkening toward the image corners. `natural` follows the cos^4 law of real lenses (light falls off with the fourth power of the cosine
 * of the angle to the optical axis, so wide lenses vignette more); `smooth` is an artistic smoothstep falloff. Natural vignetting needs
 * a perspective camera and falls back to smooth for orthographic ones.
 *
 * @effect 让画面从中心向边缘逐渐变暗。Darken the edges of the screen while retaining brightness near the center.
 * @example
 * ```ts
 * const renderer = new Renderer();
 * const vignette = renderer.post.get<Vignette>("vignette")!;
 * vignette.enabled = true;
 * vignette.style = "smooth";
 * vignette.intensity = 0.5; // half of the light is lost in the corners
 * vignette.radius = 0.5;    // falloff starts halfway to the corner
 * ```
 */
export class Vignette extends PostEffect {
    readonly name = "vignette";
    override enabled = false;
    /** "natural": cos^4 law of the lens; "smooth": smoothstep falloff. */
    style: "natural" | "smooth" = "natural";
    /** Strength 0 to 1: how much of the natural falloff is applied, or the fraction of light lost in the corner for "smooth". */
    intensity = 0.6;
    /** "smooth" only: distance from the center where the falloff starts, 0 (center) to 1 (corner). */
    radius = 0.45;
    /** "smooth" only: width of the falloff in the same units (corner = 1). */
    softness = 0.6;

    private pipeline: ComputePipeline | null = null;

    apply(ctx: PostContext, input: GpuTexture): GpuTexture {
        if (this.intensity <= 0) return input;
        this.pipeline ??= createComputePipeline({ file: "nova/post_vignette.slang", name: "nova vignette" });
        const output = ctx.acquire();
        const natural = this.style === "natural" && ctx.perspective;
        this.pipeline.dispatchThreads({
            input, output: output.uav, size: [ctx.width, ctx.height], focal: [ctx.focal[0], ctx.focal[1]], mode: natural ? 0 : 1,
            intensity: Math.min(1, this.intensity), radius: this.radius, softness: this.softness,
        }, [ctx.width, ctx.height]);
        return output;
    }

    override dispose(): void {
        this.pipeline?.dispose();
        this.pipeline = null;
    }
}
