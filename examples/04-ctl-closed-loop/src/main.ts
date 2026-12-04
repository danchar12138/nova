// Example 04: the AI closed loop. A square the game exposes to ctl: move it with `nova ctl eval`, watch it with
// `nova ctl screenshot`, read and tune it with `param.*`, `scene.*` and `state.hash`.
//
//   nova run examples/04-ctl-closed-loop            (in one terminal)
//   nova ctl --project examples/04-ctl-closed-loop eval code="square.x = 900"
//   nova ctl --project examples/04-ctl-closed-loop screenshot
import {
    DebugDraw, RenderGraph, TextureUsage, createComputePipeline, createTexture, debugScene, input, onFixedUpdate, onFrame,
    param, registerState,
} from "nova";

const square = { x: 200, y: 360 };
// Objects on globalThis can be reached from `ctl eval`.
(globalThis as unknown as { square: typeof square }).square = square;

const speed = param("square.speed", 240, { min: 0, max: 2000, description: "pixels per second when moved with the arrow keys" });
const half = param("square.half", 60, { min: 4, max: 300, description: "half the side length in pixels" });
debugScene.register({ name: "square", type: "Rect", tags: ["demo"], state: () => ({ x: square.x, y: square.y, half: half.value }) });
registerState("square", () => ({ x: square.x, y: square.y }));

const pipeline = createComputePipeline({ file: "square.slang" });
const canvas = createTexture({
    width: 1280,
    height: 720,
    format: "rgba8unorm",
    usage: TextureUsage.Storage | TextureUsage.Sampled,
    name: "canvas",
});
const debug = new DebugDraw();

const graph = new RenderGraph()
    .compute("square", pipeline, () => ({ output: canvas.uav, size: [canvas.width, canvas.height], pos: [square.x, square.y], half: half.value }), {
        threads: [canvas.width, canvas.height],
    })
    .custom("debug lines", () => debug.render(canvas))
    .present(canvas);

onFixedUpdate((dt) => {
    if (input.isDown("Left")) square.x -= speed.value * dt;
    if (input.isDown("Right")) square.x += speed.value * dt;
    if (input.isDown("Up")) square.y -= speed.value * dt;
    if (input.isDown("Down")) square.y += speed.value * dt;
});

onFrame(() => {
    // Crosshair through the square's centre, drawn with the debug line API (rendered by the "debug lines" pass).
    debug.line([square.x - 90, square.y], [square.x + 90, square.y], [0, 1, 0.4, 1]);
    debug.line([square.x, square.y - 90], [square.x, square.y + 90], [0, 1, 0.4, 1]);
    graph.execute();
});
