import { BufferUsage, RenderGraph, createBuffer, nativeService } from "nova";
import { expect, it, waitFrames } from "nova/test";

it("pass timer capacity > executes GPU commands after pool exhaustion and recovers timing", async () => {
    const buffer = createBuffer({ size: 4, usage: BufferUsage.CopySrc | BufferUsage.CopyDst, name: "timer overflow sentinel" });
    const graph = new RenderGraph();
    // Exceed one slot even if the other two are idle. The marker limit must not truncate commands.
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

it("pass timer capacity > all three slots retain complete timing at 256 markers", async () => {
    const graph = new RenderGraph();
    // The frame renderer adds the clear and final copy. The last graph marker must contribute.
    for (let i = 0; i < 253; i++) graph.custom(`time ${i}`, () => {});
    graph.custom("resolve", () => {});
    await waitFrames(1);
    const measured = new Set<number>();
    for (let i = 0; i < 21; i++) {
        graph.execute();
        await waitFrames(1);
        if (i < 9) continue;
        const timing = nativeService("gpu.timing", {});
        expect(timing.resolveMs as number).toBeGreaterThanOrEqual(0);
        expect(timing.gpuMs as number).toBeGreaterThanOrEqual(0);
        measured.add(timing.frame as number);
    }
    expect(measured.size).toBeGreaterThanOrEqual(3);
});
