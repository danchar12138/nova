import { TextureUsage, type GpuTexture, createTexture } from "../gpu";

/** @internal Renderer-owned attachments. Project-owned textures never enter this set. */
export class RenderTargetSet {
    visibility!: GpuTexture;
    depth!: GpuTexture;
    hdr!: GpuTexture;
    motion!: GpuTexture;
    canvas!: GpuTexture;
    canvasHdr: GpuTexture | null = null;
    hudless: GpuTexture | null = null;
    hudlessHdr: GpuTexture | null = null;
    taaTextures: GpuTexture[] = [];

    createTargets(outputWidth: number, outputHeight: number, renderWidth: number, renderHeight: number, hdrOutput: boolean): void {
        this.createRenderTargets(renderWidth, renderHeight);
        this.taaTextures = this.historyPair(outputWidth, outputHeight);
        this.canvas = createTexture({ width: outputWidth, height: outputHeight, format: "rgba8unorm", usage: TextureUsage.Storage | TextureUsage.Sampled, name: "nova canvas" });
        this.canvasHdr = hdrOutput ? createTexture({ width: outputWidth, height: outputHeight, format: "rgba16float", usage: TextureUsage.Storage | TextureUsage.Sampled, name: "nova canvas hdr" }) : null;
    }

    createRenderTargets(renderWidth: number, renderHeight: number): void {
        this.visibility = this.createVisibility(renderWidth, renderHeight);
        this.depth = this.createDepth(renderWidth, renderHeight);
        this.hdr = this.createHdr(renderWidth, renderHeight);
        this.motion = this.createMotion(renderWidth, renderHeight);
    }

    createVisibility(width: number, height: number, format = "rg32uint"): GpuTexture {
        return createTexture({ width, height, format, usage: TextureUsage.RenderTarget | TextureUsage.Sampled, name: "nova visibility" });
    }

    createDepth(width: number, height: number): GpuTexture {
        return createTexture({ width, height, format: "depth32float", usage: TextureUsage.DepthStencil | TextureUsage.Sampled, name: "nova depth" });
    }

    createHdr(width: number, height: number): GpuTexture {
        return createTexture({ width, height, format: "rgba16float", usage: TextureUsage.Storage | TextureUsage.Sampled | TextureUsage.RenderTarget, name: "nova hdr" });
    }

    createMotion(width: number, height: number): GpuTexture {
        return createTexture({ width, height, format: "rg16float", usage: TextureUsage.Storage | TextureUsage.Sampled | TextureUsage.RenderTarget, name: "nova motion" });
    }

    historyPair(width: number, height: number): GpuTexture[] {
        return [0, 1].map(i => createTexture({ width, height, format: "rgba16float", usage: TextureUsage.Storage | TextureUsage.Sampled, name: `nova taa ${i}` }));
    }

    disposeRenderTargets(): void {
        this.visibility.dispose();
        this.depth.dispose();
        this.hdr.dispose();
        this.motion.dispose();
    }

    disposeOutput(): void {
        this.canvas.dispose();
        this.canvasHdr?.dispose();
        this.hudless?.dispose();
        this.hudlessHdr?.dispose();
        for (const texture of this.taaTextures) texture.dispose();
        this.canvasHdr = null;
        this.hudless = null;
        this.hudlessHdr = null;
        this.taaTextures = [];
    }

    dispose(): void {
        this.disposeRenderTargets();
        this.disposeOutput();
    }
}