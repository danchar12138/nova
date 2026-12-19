import { BufferUsage, createBuffer, createComputePipeline } from "nova";
import { writeFile } from "nova/fs";
import { expect, it } from "nova/test";

it("shared absorption > handles zero length, infinite extinction and low transmittance without an energy floor", async () => {
    const materials = [
        { color: [0, 1e-6, 1], depth: 1 }, { color: [0.25, 0.5, 0.75], depth: 2 },
        { color: [1e-30, 1e-20, 1e-10], depth: 1 }, { color: [0, 0, 0], depth: 0 },
    ];
    const cases = materials.flatMap((material) => [0, 0.5, 1, 2, Infinity].map((distance) => ({ ...material, distance })));
    const data = new Float32Array(cases.length * 8);
    for (const [index, row] of cases.entries()) data.set([...row.color, row.depth, row.distance, 0, 0, 0], index * 8);
    const inputs = createBuffer({ size: data.byteLength, stride: 16, usage: BufferUsage.Storage | BufferUsage.CopyDst });
    const output = createBuffer({ size: data.byteLength, stride: 16, usage: BufferUsage.Storage | BufferUsage.CopySrc });
    const pipeline = createComputePipeline({ file: "absorption-probe.slang", entry: "main" });
    const observations: object[] = [], failures: number[] = [];
    try {
        inputs.write(data); pipeline.dispatchThreads({ inputs, output: output.uav }, [cases.length]);
        const bytes = await output.read(), values = new Float32Array(bytes), bits = new Uint32Array(bytes);
        for (const [index, row] of cases.entries()) {
            const color = row.color.map(Math.fround);
            const expected = color.map((value) => row.depth === 0 || row.distance === 0 || value === 1 ? 1 :
                !Number.isFinite(row.distance) || value === 0 ? 0 : value ** (row.distance / row.depth));
            const actual = Array.from(values.subarray(index * 8 + 4, index * 8 + 7));
            for (let channel = 0; channel < 3; channel++) {
                const wanted = expected[channel]!, got = actual[channel]!;
                if (!Number.isFinite(got) || Math.abs(got - wanted) > Math.max(2e-5 * wanted, 1e-37)) failures.push(index);
                const coefficient = values[index * 8 + channel]!;
                if (row.depth === 0 || color[channel] === 1) expect(coefficient).toBe(0);
                else if (color[channel] === 0) expect(bits[index * 8 + channel]).toBe(0x7f800000);
                else expect(Math.abs(coefficient + Math.log(color[channel]!) / row.depth)).toBeLessThan(2e-5 * Math.max(1, coefficient));
            }
            observations.push({ color, attenuationDistanceMetres: row.depth,
                pathMetres: Number.isFinite(row.distance) ? row.distance : null, expected, pixels: actual,
                coefficientBits: Array.from(bits.subarray(index * 8, index * 8 + 3)) });
        }
        writeFile(".nova/absorption-probe.json", JSON.stringify({ version: 1, cases: observations }));
        expect(failures).toEqual([]);
    } finally { pipeline.dispose(); inputs.dispose(); output.dispose(); }
});
