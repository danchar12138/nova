// Traced strand hair for the rasterizer and the hybrid renderer : the resolve pass shades every hair pixel with the same first vertex as the path
// tracer (a sample of the fibre BSDF followed by a path of at least 8 bounces, nova/ptcore ptHairSample) and accumulates the result over frames itself, with the motion vectors,
// instead of handing the noisy sample to the denoiser (which smears the strand structure away). The accumulation lives in one texture of twice the render width: the
// frame's two halves swap every frame (the pass reads the other half through the motion vector).
import { GpuTexture, TextureUsage, createTexture, nativeService } from "../gpu";

/**
 * Camera-path accumulation (`renderer.hairTracing`) needs ray traced reflections and a hair, skin or eye material
 * in the raster or hybrid visibility pass. Forward surfaces and ray-only proxies do not activate it. Active paths
 * require single-point rendering and a 32 byte/render-pixel history. See `Renderer.graphicsSnapshot().tracedMaterials`.
 *
 * **Cost control.** With a budget, blocks of traced pixels alternate between requesting a new path and reprojecting their history. The stride follows the GPU time of the
 * resolve pass. Pixels with invalid history trace immediately, and moving pixels trace more often. Sparse updates can increase noise in close-ups.
 *
 * @example
 * const renderer = new Renderer();
 * renderer.hairTracing.enabled = true;        // default: strands of the rasterizer and hybrid modes are path traced and accumulated (the path tracing mode does that anyway)
 * renderer.hairTracing.skin = true;           // default off: trace the camera paths of skin and eyes
 * renderer.hairTracing.budgetMs = 4;          // target a 4 ms resolve pass (0: automatic 5 ms target; default -1: full sampling)
 * renderer.hairTracing.maxPixelFraction = 0.5; // never more than half of the traced blocks in one frame (default 1)
 */
export class HairTracing {
    /** Traced strands in raster and hybrid modes. Off: the analytic fibre shading with the environment integral (cheaper, no per-strand structure). Default on. */
    enabled = true;
    /** Trace skin and eye camera paths, including random walks in the skin. Default off. The result is accumulated over frames. */
    skin = false;
    /** Frames over which a strand pixel is averaged (1..255): a camera cut starts again, a moving camera or strand follows through its motion vector. */
    frames = 48;
    /** Target GPU time of the entire resolve pass, in milliseconds. Negative (default): no time-based limit. Zero picks a 5 ms target. Sparse tracing takes longer to converge. */
    budgetMs = -1;
    /** Maximum share of still blocks with valid history scheduled per frame (0.0625..1, default 1). 0.25 schedules one in four. */
    maxPixelFraction = 1;
    /** Minimum scheduled share, subject to maxPixelFraction (default 1 / 16). */
    minPixelFraction = 1 / 16;
    private texture: GpuTexture | null = null;
    private size = "";
    private parity = 0;
    private strideNow = 1;
    private ema = 0;
    private lastFrame = 0;
    private settle = 0;
    private poll = 0;

    /** @internal Whether resolve needs the sparse-sampling shader variant. */
    get budgeted(): boolean {
        return this.budgetMs >= 0 || this.maxPixelFraction < 1;
    }

    /** Every how many frames a block is traced now (1 = all of them each frame). Set by {@link update} from the budget. */
    get stride(): number {
        return this.strideNow;
    }

    /** Share of the traced blocks that is traced per frame now (1 / stride). */
    get pixelFraction(): number {
        return 1 / this.strideNow;
    }

    /** Moves the stride towards the budget from the GPU time of the resolve pass; call once per frame with `reset` true on a camera cut or when the tracing was just switched on. */
    update(reset: boolean): void {
        const low = Math.max(1, Math.min(16, Math.ceil(1 / Math.min(1, Math.max(1 / 16, this.maxPixelFraction)))));
        const high = Math.max(low, Math.min(16, Math.floor(1 / Math.min(1, Math.max(1 / 16, this.minPixelFraction)))));
        if (this.budgetMs < 0) {
            this.strideNow = low;
            this.ema = 0;
            this.settle = 4;
            return;
        }
        this.strideNow = Math.min(high, Math.max(low, this.strideNow));
        if (reset) {
            this.settle = 4;      // the frame that retraces everything is not what the budget is for
            this.ema = 0;
        }
        if ((this.poll++ & 1) !== 0) return;
        const timing = nativeService("gpu.timing", {});
        const frame = timing.frame as number, ms = timing.resolveMs as number;
        if (!(ms > 0) || frame === this.lastFrame) return;
        this.lastFrame = frame;
        if (this.settle > 0) { this.settle--; return; }      // frames traced at the old stride are still draining
        this.ema = this.ema === 0 ? ms : this.ema * 0.6 + ms * 0.4;
        const target = this.budgetMs > 0 ? this.budgetMs : 5;
        const ratio = this.ema / target;
        // Over budget: the stride grows with the overshoot. Under: it shrinks only as far as the time, assumed to scale with the traced share, stays below 95% of the budget.
        let next = Math.ceil(this.strideNow * (ratio > 1.05 ? Math.min(ratio, 4) : ratio / 0.95));
        next = Math.min(high, Math.max(low, next));
        if (next === this.strideNow) return;
        this.strideNow = next;
        this.settle = 4;
        this.ema = 0;
    }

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
