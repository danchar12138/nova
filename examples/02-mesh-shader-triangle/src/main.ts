// Example 02: a mesh shader draws a spinning triangle into an offscreen texture, which the engine presents.
import { RenderGraph, TextureUsage, createGraphicsPipeline, createTexture, onFrame, time } from "nova";

const triangle = createGraphicsPipeline({
    file: "triangle.slang",
    meshEntry: "meshMain",
    pixelEntry: "pixelMain",
    colorFormats: ["rgba8unorm"],
    cull: "none",
});
const target = createTexture({
    width: 1280,
    height: 720,
    format: "rgba8unorm",
    usage: TextureUsage.RenderTarget | TextureUsage.Sampled,
    name: "triangle target",
});

const graph = new RenderGraph()
    .raster("triangle", triangle, () => ({ time: time.elapsed, aspect: target.width / target.height }), {
        targets: [target],
        groups: [1, 1, 1],
        clearColor: [0.05, 0.05, 0.08, 1],
    })
    .present(target);

onFrame(() => graph.execute());
