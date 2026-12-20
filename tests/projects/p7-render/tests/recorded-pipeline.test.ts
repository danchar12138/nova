import { BufferUsage, TextureUsage, createBuffer, createComputePipeline, createGraphicsPipeline, createTexture } from "nova";
import { expect, it } from "nova/test";

const file = "recorded-pipeline.slang";

function rejected(run: () => void): string {
    try { run(); } catch (e) { return (e as {code: string}).code; }
    return "";
}

it("recorded pipelines > dispatch survives disposal before frame submission but new dispatches fail", async () => {
    const buffer = createBuffer({ size: 16, usage: BufferUsage.Storage | BufferUsage.CopyDst | BufferUsage.CopySrc });
    try {
        buffer.write(new Uint32Array([0, 0, 0, 0]));
        for (const slot of [0, 1, 2, 3]) {
            const pipe = createComputePipeline({ file, entry: "computeMain", defines: ["PROBE_COMPUTE", `LEVEL=${slot % 2 + 1}`] });
            const record = () => pipe.dispatch({ output: buffer.uav, slot }, [1]);
            try { record(); } finally { pipe.dispose(); }
            expect(rejected(record)).toBe("NV-HANDLE-0001");
        }
        expect(Array.from(new Uint32Array(await buffer.read()))).toEqual([1, 2, 1, 2]);
    } finally { buffer.dispose(); }
});

it("recorded pipelines > draws retain the recorded variants, not a replacement in the same slot", async () => {
    const targets = [1, 2].map(() => createTexture({ width: 8, height: 8, format: "rgba8unorm", usage: TextureUsage.RenderTarget | TextureUsage.CopySrc }));
    try {
        for (const [index, target] of targets.entries()) {
            target.clear([0, 0, 1, 1]);
            const pipe = createGraphicsPipeline({ file, vertexEntry: "vsMain", pixelEntry: "psMain", colorFormats: ["rgba8unorm"], cull: "none", defines: [`LEVEL=${index + 1}`] });
            const record = () => pipe.draw(undefined, { targets: [target], vertexCount: 3 });
            try { record(); } finally { pipe.dispose(); }
            expect(rejected(record)).toBe("NV-HANDLE-0001");
        }
        const frames = await Promise.all(targets.map(t => t.read()));
        for (const [index, frame] of frames.entries()) {
            const expected = index ? [0, 255, 0, 255] : [255, 0, 0, 255];
            for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
                expect(Array.from(new Uint8Array(frame.data, y * frame.rowPitch + x * 4, 4))).toEqual(expected);
            }
        }
    } finally { for (const target of targets) target.dispose(); }
});
