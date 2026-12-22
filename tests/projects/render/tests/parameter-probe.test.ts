import { BufferUsage, createBuffer, createComputePipeline } from "nova";
import { native } from "nova-native";
import { writeFile } from "nova/fs";
import { expect, it } from "nova/test";

const cases = [
    { name: "binary16 and adjacent integers", values: {
        gain: 0.5, tint: [-2.5, 65504, 2 ** -24], warp: [1, 2, 3, 4], code: 49153, bias: -17,
        weights: [[1 + 2 ** -11, 1 + 3 * 2 ** -11], [0.25, -0.125]],
    }, expected: [0.5, -2.5, 65504, 2 ** -24, 1, 3, 2, 4, 49153, -17, 99, 0, 1, 1 + 2 ** -9, 0.25, -0.125] },
    { name: "padded column and row major matrices", values: {
        basis: [1, 2, 3, 4, 5, 6, 7, 8, 9], rect: [10, 11, 12, 13, 14, 15],
    }, expected: [1, 4, 7, 10, 2, 5, 8, 12, 3, 6, 9, 14, 11, 13, 15, 99] },
    { name: "nested scalar and vector arrays", values: {
        nested: { values: [16, 17, 18], uv: [[19, 20], [21, 22]] },
    }, expected: [16, 17, 18, 99, 19, 20, 21, 22] },
    { name: "array of non-square matrices", values: {
        batched: [[23, 24, 25, 26, 27, 28], [29, 30, 31, 32, 33, 34]],
    }, expected: [23, 26, 29, 32, 24, 27, 30, 33, 25, 28, 31, 34, 99, 0, 0, 0] },
    { name: "structure array with narrow matrices and float offsets", values: {
        transforms: [{ warp: [-1, -2, -3, -4], offset: [5, 6, 7] }, { warp: [8, 9, 10, 11], offset: [12, 13, 14] }],
    }, expected: [-1, -3, -2, -4, 5, 6, 7, 99, 8, 10, 9, 11, 12, 13, 14, 99] },
];
for (const [index, { name, values, expected }] of cases.entries()) it(`parameter probe > ${name}`, async () => {
    const pipeline = createComputePipeline({ file: "parameter-probe.slang", defines: [`PROBE=${index}`] });
    const output = createBuffer({ size: expected.length * 4, stride: 16, usage: BufferUsage.Storage | BufferUsage.CopySrc });
    try {
        const layout = JSON.parse(native.gpuPipelineInfo(pipeline.id).layoutJson!);
        pipeline.dispatch({ output: output.uav, tail: 99, ...values }, [1]);
        const actual = Array.from(new Float32Array(await output.read()));
        writeFile(`.nova/parameter-${index}.json`, JSON.stringify({ layout, expected, actual: actual.map((v) => Number.isFinite(v) ? v : String(v)) }));
        expect(actual).toEqual(expected);
    } finally { pipeline.dispose(); output.dispose(); }
});

it("parameter probe > rejects invalid half inputs and handles in numeric vectors before recording", () => {
    const pipeline = createComputePipeline({ file: "parameter-probe.slang", defines: ["PROBE=0"] });
    const output = createBuffer({ size: 64, stride: 16, usage: BufferUsage.Storage });
    try {
        for (const field of [{ gain: Infinity }, { gain: -65505 }, { warp: [1, NaN, 0, 1] }, { tint: output.uav }, { weights: [[1, 65505]] }]) {
            let failure = "";
            try { pipeline.dispatch({ output: output.uav, ...field }, [1]); }
            catch (error) { failure = (error as { code: string }).code; }
            expect(failure).toBe("NV-GPU-0007");
        }
    } finally { pipeline.dispose(); output.dispose(); }
});
