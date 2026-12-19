import { BufferUsage, RenderGraph, createBuffer, nativeService } from "nova";
import { expect, it, waitFrames } from "nova/test";

it("pass timer capacity > executes GPU commands after pool exhaustion and recovers timing", async () => {
    const buffer = createBuffer({ size: 4, usage: BufferUsage.CopySrc | BufferUsage.CopyDst, name: "timer overflow sentinel" });
    const graph = new RenderGraph();
    // Exceed the complete device pool even if all other frame slots are empty.
    for (let i = 0; i < 400; i++) graph.custom(`timer stress ${i}`, () => {});
    graph.custom("sentinel after overflow", () => buffer.write(new Uint32Array([0x19770127])));
    try {
        graph.execute();
        expect(new Uint32Array(await buffer.read())[0]).toBe(0x19770127);
        await waitFrames(12);
        const timing = nativeService("gpu.timing", {});
        expect(timing.frame as number).toBeGreaterThan(0);
        expect(timing.gpuMs as number).toBeGreaterThanOrEqual(0);
    } finally { buffer.dispose(); }
});
