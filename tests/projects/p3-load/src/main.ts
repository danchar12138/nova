// Test fixture for the P3 performance checks: two heavy compute passes into one texture, then present.
import { RenderGraph, TextureUsage, createComputePipeline, createTexture, onFrame, time } from "nova";

const heavy = createComputePipeline({ file: "load.slang" });
const canvas = createTexture({ width: 1280, height: 720, format: "rgba8unorm", usage: TextureUsage.Storage | TextureUsage.Sampled, name: "canvas" });
const params = () => ({ output: canvas.uav, size: [canvas.width, canvas.height], time: time.elapsed, iterations: 600 });
const graph = new RenderGraph()
    .compute("heavy A", heavy, params, { threads: [canvas.width, canvas.height] })
    .compute("heavy B", heavy, params, { threads: [canvas.width, canvas.height] })
    .present(canvas);
onFrame(() => graph.execute());
