// Minimal render graph: an ordered list of compute, raster and present passes recorded per frame.
// Barriers come from the resources each pass binds; passes run in declaration order.
//
//   const graph = new RenderGraph();
//   graph.compute("fill", pipeline, { out: texture.uav }, { threads: [w, h] });
//   graph.present(texture);
//   onFrame(() => graph.execute());

import { nativeService, ComputePipeline, GraphicsPipeline, GpuTexture, present, type DrawOptions, type ParamValues } from "./gpu";
import { registerGraph } from "./debug";
import { NovaError } from "./errors";
import { native } from "nova-native";

interface ComputePass {
    kind: "compute";
    name: string;
    pipeline: ComputePipeline;
    params: ParamValues | (() => ParamValues);
    size: { groups?: readonly [number, number?, number?]; threads?: readonly [number, number?, number?] };
}

interface RasterPass {
    kind: "raster";
    name: string;
    pipeline: GraphicsPipeline;
    params: ParamValues | (() => ParamValues);
    draw: DrawOptions | (() => DrawOptions);
}

interface PresentPass {
    kind: "present";
    name: string;
    texture: GpuTexture | (() => GpuTexture);
    lastTexture?: string;
}

interface CustomPass {
    kind: "custom";
    name: string;
    run: () => void;
}

type Pass = ComputePass | RasterPass | PresentPass | CustomPass;

/** An ordered list of compute, raster and present passes that is recorded every frame with execute(). */
export class RenderGraph {
    private readonly passes: Pass[] = [];
    private readonly timingId = nativeService("gpu.timing.allocate", {}).id as string;

    constructor() {
        registerGraph(this);
    }

    /**
     * Graph metadata for `ctl graph.get`. Dimensionless timing identities are opaque and process-unique across hot reloads.
     * Names remain display labels. GPU durations measure intervals between markers, including repeated executions.
     * They do not measure inclusive callback duration when a custom pass executes another graph.
     * @example
     * const graph = new RenderGraph().custom("upload", () => buffer.write(data));
     * console.log(graph.describe()); // Timing keys are metadata, never authored names or artistic defaults.
     */
    describe(): unknown {
        return {
            timing_id: this.timingId,
            passes: this.passes.map((p, index) => ({
                timing_key: `${this.timingId}/${index}`,
                name: p.name,
                kind: p.kind,
                ...(p.kind === "present" ? { texture: typeof p.texture === "function" ? p.lastTexture ?? null : p.texture.name } : p.kind === "custom" ? {} : { pipeline: p.pipeline.name }),
            })),
        };
    }

    /**
     * Adds a compute pass. `params` may be a function so values (time, camera) are evaluated each frame.
     * Give exactly one of `groups` (thread groups) or `threads` (threads to cover; rounded up to whole groups).
     */
    compute(
        name: string,
        pipeline: ComputePipeline,
        params: ParamValues | (() => ParamValues),
        size: ComputePass["size"],
    ): this {
        if ((size.groups === undefined) === (size.threads === undefined)) {
            throw new NovaError("NV-GPU-0007", `compute pass '${name}': give exactly one of 'groups' or 'threads'`);
        }
        this.passes.push({ kind: "compute", name, pipeline, params, size });
        return this;
    }

    /** Adds a raster pass (vertex or mesh path, depending on the pipeline) drawing into `draw.targets`. */
    raster(name: string, pipeline: GraphicsPipeline, params: ParamValues | (() => ParamValues), draw: DrawOptions | (() => DrawOptions)): this {
        this.passes.push({ kind: "raster", name, pipeline, params, draw });
        return this;
    }

    /** Adds a pass that runs `run` in order; use it for code that records its own GPU work (for example DebugDraw.render). */
    custom(name: string, run: () => void): this {
        this.passes.push({ kind: "custom", name, run });
        return this;
    }

    /** Record a blit to the matching SDR/HDR target. A function resolves the current texture once per execution,
     * e.g. graph.present(() => renderer.outputTexture) survives resize. describe() never calls the function.
     * For supersampled SDR use a custom pass calling {@link AreaDownsample.presentSrgb} instead of this blit. */
    present(texture: GpuTexture | (() => GpuTexture), name = "present"): this {
        this.passes.push({ kind: "present", name, texture });
        return this;
    }

    /** Names of the passes in execution order. */
    get passNames(): readonly string[] {
        return this.passes.map((p) => p.name);
    }

    /** Record the whole graph or a zero-based half-open range [from, until). Use passNames for indices.
     * Excluded passes never resolve lazy inputs. Dependencies across a cut belong to the caller.
     * @example graph.execute({until: 2}); replacement(); graph.execute({from: 3});
     */
    execute({ from = 0, until = this.passes.length }: { from?: number; until?: number } = {}): void {
        if (!Number.isInteger(from) || !Number.isInteger(until) || from < 0 || from > until || until > this.passes.length) {
            throw new NovaError("NV-GPU-0007", `graph range requires 0 <= from <= until <= ${this.passes.length}, got ${from}..${until}`);
        }
        for (let index = from; index < until; ++index) {
            const pass = this.passes[index]!;
            native.gpuPassBeginTagged(pass.name, `${this.timingId}/${index}`);
            switch (pass.kind) {
                case "compute": {
                    const params = typeof pass.params === "function" ? pass.params() : pass.params;
                    if (pass.size.threads) pass.pipeline.dispatchThreads(params, pass.size.threads);
                    else pass.pipeline.dispatch(params, pass.size.groups!);
                    break;
                }
                case "raster": {
                    const params = typeof pass.params === "function" ? pass.params() : pass.params;
                    pass.pipeline.draw(params, typeof pass.draw === "function" ? pass.draw() : pass.draw);
                    break;
                }
                case "present": {
                    const texture = typeof pass.texture === "function" ? pass.texture() : pass.texture;
                    present(texture);
                    pass.lastTexture = texture.name;
                    break;
                }
                case "custom":
                    pass.run();
                    break;
            }
        }
    }
}
