// Example 03: hot reload. Edit this file or shaders/wave.slang while the example runs.
//  - TypeScript edits replace the running script within a second; `import.meta.hot.data` survives.
//  - Shader edits recompile in place; a compile error keeps the old shader and is logged with file and line.
import { RenderGraph, TextureUsage, createComputePipeline, createTexture, onFrame, time } from "nova";

/** Color multiplied into the wave (RGB, 0..1). Change it and save. */
const TINT: [number, number, number] = [1.0, 0.4, 0.1];

const hot = import.meta.hot;
const reloads = ((hot?.data.reloads as number | undefined) ?? 0) + 1;
if (hot) hot.data.reloads = reloads;
console.info(`hot-reload example: script loaded (version ${reloads})`);

const wave = createComputePipeline({ file: "wave.slang" });
const canvas = createTexture({
    width: 1280,
    height: 720,
    usage: TextureUsage.Storage | TextureUsage.Sampled,
    name: "canvas",
});

const graph = new RenderGraph()
    .compute("wave", wave, () => ({ output: canvas.uav, size: [canvas.width, canvas.height], time: time.elapsed, tint: TINT }), {
        threads: [canvas.width, canvas.height],
    })
    .present(canvas);

onFrame(() => graph.execute());
