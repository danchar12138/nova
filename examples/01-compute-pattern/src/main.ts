// Example 01: a compute shader paints a pattern into a texture every frame and the engine shows it in the window.
import { RenderGraph, TextureUsage, createComputePipeline, createTexture, onFrame, time } from "nova";

const pattern = createComputePipeline({ file: "pattern.slang" });
const canvas = createTexture({
    width: 1280,
    height: 720,
    format: "rgba8unorm",
    usage: TextureUsage.Storage | TextureUsage.Sampled,
    name: "canvas",
});

const graph = new RenderGraph()
    .compute("pattern", pattern, () => ({ output: canvas.uav, size: [canvas.width, canvas.height], time: time.elapsed }), {
        threads: [canvas.width, canvas.height],
    })
    .present(canvas);

onFrame(() => graph.execute());
