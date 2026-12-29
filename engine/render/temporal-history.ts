import type { GpuTexture } from "../gpu";
import type { RenderTargetSet } from "./targets";
import type { TemporalInputs } from "./temporal";

type Source = "point" | "integrated" | null;
type ResetReason = "output-size" | "render-size" | "mode" | "cut" | "effects" | "no-resolve"
    | "radiance-cache" | "ray-sample-limit" | "denoiser" | "ssr" | "shadows";

/** @internal Per-view history. The target set owns output color and current depth; only the spare depth
 * and supersampled color pair belong here. No references to the renderer, scene or effects. */
export class TemporalHistoryState {
    private index = 0;
    private source: Source = null;
    private resetReason: ResetReason | null = "output-size";
    private large?: GpuTexture[];
    private exposure = 0;
    private auto = false;
    private debug = "";
    private readonly mapping = [0, 0, 0, 0];
    depthHistory: TemporalInputs["depthHistory"];
    depthBound = false;
    bound: boolean | null = null;
    scale: number | null = null;

    constructor(private readonly targets: RenderTargetSet) {}

    get output(): GpuTexture { return this.targets.taaTextures[this.index]; }
    get lastOutput(): GpuTexture { return this.targets.taaTextures[1 - this.index]; }
    get reset(): boolean { return this.resetReason !== null; }
    // Coverage denoising and light reservoirs are independent of the final color resolve. A cut or mode
    // change still invalidates them even with anti-aliasing disabled.
    get resetLighting(): boolean { return this.reset && this.resetReason !== "no-resolve"; }
    get autoExposureBound(): boolean { return this.bound === true && this.auto; }
    get depthBytes(): number {
        const depth = this.depthHistory?.depth;
        return depth ? depth.width * depth.height * 4 : 0;
    }

    invalidate(reason: ResetReason): void {
        this.resetReason = reason;
    }

    // A skipped resolve invalidates color history. Keep the reset marker so the next
    // frame cannot reuse an unwritten color buffer.
    skipResolve(): void {
        this.resetReason = "no-resolve";
        this.source = null;
    }

    private canReuse(source: Source, blend: number | undefined): boolean {
        return source !== null && source === this.source && blend !== 1 && !this.reset;
    }

    // Rotate before visibility, without a copy. A projection change rejects depth independently of color.
    rotateDepth(eligible: boolean, blend: number | undefined, e: readonly number[], jitter: readonly [number, number]): void {
        this.depthBound = false;
        const m = this.mapping;
        if (eligible && this.canReuse("point", blend) && m[0] === e[10] && m[1] === e[11] && m[2] === e[14] && m[3] === e[15]) {
            const depth = this.targets.depth;
            const next = this.depthHistory?.depth ?? this.targets.createDepth(depth.width, depth.height);
            this.depthHistory = Object.freeze({ depth, jitter: Object.freeze([...jitter] as const) });
            this.targets.depth = next;
        } else this.releaseDepth();
        m[0] = e[10]; m[1] = e[11]; m[2] = e[14]; m[3] = e[15];
    }

    beginResolve(): void {
        this.bound = null;
        this.scale = null;
    }

    select(source: Source, blend: number | undefined, fixed: number, auto: boolean, debug: string, reducing: boolean) {
        const { hdr, taaTextures } = this.targets;
        const pair = reducing ? (this.large ??= this.targets.historyPair(hdr.width, hdr.height)) : taaTextures;
        const ratio = Math.fround(fixed / this.exposure);
        const compatible = this.auto === auto && this.debug === debug && fixed > 0 && ratio > 0 && Number.isFinite(ratio)
            && ((debug !== "gi-coverage" && debug !== "ao") || (!auto && ratio === 1));
        const history = this.canReuse(source, blend) && compatible ? pair[1 - this.index] : undefined;
        return { output: pair[this.index], history, scale: history ? ratio : null };
    }

    recordResolve(scale: number | null, fixed: number, auto: boolean, debug: string): void {
        this.bound = scale !== null;
        this.depthBound = this.bound && !!this.depthHistory;
        this.scale = scale;
        this.exposure = fixed;
        this.auto = auto;
        this.debug = debug;
    }

    // Publish only after the output write, including any area reduction or vendor upscale.
    advance(source: Source = this.source): void {
        this.source = source;
        this.resetReason = null;
        this.index = 1 - this.index;
    }

    private releaseDepth(): void {
        this.depthHistory?.depth.dispose();
        this.depthHistory = undefined;
    }

    releaseLarge(): void {
        if (!this.large) return;
        for (const texture of this.large) texture.dispose();
        this.large = undefined;
        this.source = null;
    }

    releaseRenderSize(): void {
        this.releaseLarge();
        this.releaseDepth();
    }
}
