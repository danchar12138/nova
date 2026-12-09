// Traced strand hair for the rasterizer and the hybrid renderer (ADR 0029, round 4): the resolve pass shades every hair pixel with the same first vertex as the path
// tracer (a sample of the fibre BSDF followed by a path of at least 8 bounces, nova/ptcore ptHairSample) and accumulates the result over frames itself, with the motion vectors,
// instead of handing the noisy sample to the denoiser (which smears the strand structure away). The accumulation lives in one texture of twice the render width: the
// frame's two halves swap every frame (the pass reads the other half through the motion vector).
import { GpuTexture, TextureUsage, createTexture } from "../gpu";

/**
 * Settings and the accumulation texture of the traced hair of the rasterizer and the hybrid renderer (`renderer.hairTracing`). Used only by scenes with hair materials; without
 * hair the resolve pass is compiled without it and nothing is allocated.
 *
 * @example
 * const renderer = new Renderer();
 * renderer.hairTracing.enabled = true;    // default: strands of the rasterizer and hybrid modes are path traced and accumulated (the path tracing mode does that anyway)
 * renderer.hairTracing.frames = 48;       // accumulate over up to 48 frames (more: smoother and slower to follow a change of the light)
 */
export class HairTracing {
    /** Traced strands in raster and hybrid modes. Off: the analytic fibre shading with the environment integral (cheaper, no per-strand structure). */
    enabled = true;
    /** Traced skin: the camera path of the path tracer with the random walk through the skin replaces the screen space blur (accumulated like the hair; costs most of the skin's pixels a path each frame). */
    skin = false;
    /** Frames over which a strand pixel is averaged (1..255): a camera cut starts again, a moving camera or strand follows through its motion vector. */
    frames = 48;
    private texture: GpuTexture | null = null;
    private size = "";
    private parity = 0;

    /** The accumulation texture for a render size (two halves side by side), allocated on first use and on a size change; true when it is new (history invalid). */
    ensure(width: number, height: number): { texture: GpuTexture; fresh: boolean } {
        const key = `${width}x${height}`;
        let fresh = false;
        if (key !== this.size || !this.texture) {
            this.texture?.dispose();
            this.texture = createTexture({ width: width * 2, height, format: "rgba32float", usage: TextureUsage.Sampled | TextureUsage.Storage, name: "nova hair accumulation" });
            this.size = key;
            fresh = true;
        }
        return { texture: this.texture, fresh };
    }

    /** Swaps the halves (call once per frame the resolve pass ran); returns the half the frame writes (0 or 1). */
    flip(): number {
        this.parity ^= 1;
        return this.parity;
    }

    dispose(): void {
        this.texture?.dispose();
        this.texture = null;
        this.size = "";
    }
}
