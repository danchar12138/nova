import { BufferUsage, createBuffer, createComputePipeline, createSampler, createTexture, GpuAccelStruct, rayTracingSupported, TextureUsage } from "nova";
import { describe, expect, it } from "nova/test";

const FRAME_DATA_FLOATS = 124; // nova/common.slang FrameData

const size = 256;
const depth = 16;
const slice = 5;
const cell = 0.5;
const wavelength = 16;
const amplitude = 0.55;
const eta = 1 / 1.33;
const angularFrequency = 2 * Math.PI / wavelength;

function transmission(incident: number, transmitted: number): number {
    const rs = (eta * incident - transmitted) / (eta * incident + transmitted);
    const rp = (incident - eta * transmitted) / (incident + eta * transmitted);
    return 1 - (rs * rs + rp * rp) / 2;
}

/** Integrates a continuous sinusoidal interface into a one-dimensional irradiance profile. */
function reference(): Float64Array {
    const ground = new Float64Array(size);
    const subdivisions = 64;
    for (let i = 0; i < size * subdivisions; i++) {
        const x = ((i + 0.5) / subdivisions - size / 2) * cell;
        const h = amplitude * Math.sin(angularFrequency * x);
        const slope = amplitude * angularFrequency * Math.cos(angularFrequency * x);
        const cosI = 1 / Math.hypot(slope, 1);
        const cosT = Math.sqrt(1 - eta * eta * (1 - cosI * cosI));
        const normalX = -slope * cosI;
        const refraction = eta * cosI - cosT;
        const landing = x + normalX * refraction * (depth + h) / (eta - cosI * refraction);
        const texel = landing / cell + size / 2 - 0.5;
        const left = Math.floor(texel);
        const alpha = texel - left;
        const power = transmission(cosI, cosT) / transmission(1, 1) / subdivisions;
        if (left >= 0 && left < size) ground[left]! += power * (1 - alpha);
        if (left + 1 >= 0 && left + 1 < size) ground[left + 1]! += power * alpha;
    }
    return ground;
}

describe("FFT ocean caustic transport", () => {
    it("conserves flat irradiance and reproduces the focusing of a continuous wave", async () => {
        const usage = TextureUsage.Sampled | TextureUsage.CopyDst;
        const texture = (name: string): ReturnType<typeof createTexture> => createTexture({ width: size, height: size, format: "rgba32float", usage, name });
        const disp = texture("test ocean displacement"), slope = texture("test ocean slope"), zero = texture("test ocean second cascade");
        const frame = createBuffer({ size: FRAME_DATA_FLOATS * 4, stride: FRAME_DATA_FLOATS * 4, usage: BufferUsage.Storage | BufferUsage.CopyDst });
        const flux = createBuffer({ size: size * size * 8 * 4, stride: 4, usage: BufferUsage.Storage | BufferUsage.CopySrc });
        const samp = createSampler({ filter: "linear", address: "repeat" });
        const clear = createComputePipeline({ file: "nova/ocean_caustics.slang", entry: "clearFlux" });
        const splat = createComputePipeline({ file: "nova/ocean_caustics.slang", entry: "splat" });
        try {
            const texels = new Float32Array(size * size * 4);
            zero.write(texels);
            const data = new Float32Array(FRAME_DATA_FLOATS);
            data.set([0, 1, 0, 0, 1, 1, 1, 0], 92);
            frame.write(data);
            const sample = async (wave: boolean, blocker?: { pipeline: typeof splat; tlas: GpuAccelStruct }): Promise<number[]> => {
                texels.fill(0);
                for (let y = 0; y < size; y++) {
                    for (let x = 0; x < size; x++) {
                        const phase = angularFrequency * (x + 0.5) * cell;
                        const i = (y * size + x) * 4;
                        texels[i + 1] = wave ? amplitude * Math.sin(phase) : 0;
                    }
                }
                disp.write(texels);
                texels.fill(0);
                if (wave) {
                    for (let y = 0; y < size; y++) {
                        for (let x = 0; x < size; x++)
                            texels[(y * size + x) * 4] = amplitude * angularFrequency * Math.cos(angularFrequency * (x + 0.5) * cell);
                    }
                }
                slope.write(texels);
                clear.dispatchThreads({ flux: flux.uav }, [size * size * 8]);
                (blocker?.pipeline ?? splat).dispatchThreads({ frame, disp0: disp, disp1: zero, slope0: slope, slope1: zero, samp, flux: flux.uav,
                    patch0: cell * size, patch1: cell * size, waveScale: 1, cell, ...(blocker ? { tlas: blocker.tlas, seaLevel: 0 } : {}),
                }, [size * 2, size * 2]);
                const row = new Uint32Array(await flux.read((slice * size + size / 2) * size * 4, size * 4));
                return Array.from(row, (v) => v / 32768);
            };
            const flat = (await sample(false)).slice(32, 224);
            expect(Math.max(...flat.map((v) => Math.abs(v - 1)))).toBeLessThan(0.001);
            const wave = (await sample(true)).slice(32, 224);
            const expected = reference().slice(32, 224);
            expect(Math.max(...wave)).toBeGreaterThan(1.3);
            expect(Math.min(...wave)).toBeLessThan(0.8);
            expect(Math.abs(wave.reduce((sum, v) => sum + v, 0) / wave.length - 1)).toBeLessThan(0.02);
            const rms = Math.sqrt(wave.reduce((sum, v, i) => sum + (v - expected[i]!) ** 2, 0) / wave.length);
            expect(rms).toBeLessThan(0.06);
            if (rayTracingSupported()) {
                const positions = new Float32Array([-8, 3, -8, -8, 3, 8, 8, 3, 8, 8, 3, -8]);
                const indices = new Uint32Array([0, 1, 2, 0, 2, 3]);
                const usage = BufferUsage.AccelInput | BufferUsage.CopyDst;
                const vertexBuffer = createBuffer({ size: positions.byteLength, usage });
                const indexBuffer = createBuffer({ size: indices.byteLength, usage });
                vertexBuffer.write(positions);
                indexBuffer.write(indices);
                const blas = GpuAccelStruct.blas({ vertexBuffer, vertexCount: 4, vertexStride: 12, indexBuffer, indexCount: 6 });
                const tlas = GpuAccelStruct.tlas(1);
                const pipeline = createComputePipeline({ file: "nova/ocean_caustics.slang", entry: "splat", defines: ["NOVA_OCEAN_SHADOWS"] });
                try {
                    blas.build();
                    tlas.build([{ blas, id: 0, transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0], flags: 1 }]);
                    const blocked = await sample(false, { pipeline, tlas });
                    expect(Math.max(...blocked.slice(116, 140))).toBeLessThan(0.001);
                    expect(Math.max(...blocked.slice(72, 108).map((v) => Math.abs(v - 1)))).toBeLessThan(0.001);
                    tlas.build([{ blas, id: 0, transform: [1, 0, 0, 0, 0, 1, 0, -7, 0, 0, 1, 0], flags: 1 }]);
                    const submergedBlocker = await sample(false, { pipeline, tlas });
                    expect(Math.max(...submergedBlocker.slice(116, 140))).toBeLessThan(0.001);
                    expect(Math.max(...submergedBlocker.slice(72, 108).map((v) => Math.abs(v - 1)))).toBeLessThan(0.001);
                } finally {
                    for (const resource of [pipeline, tlas, blas, indexBuffer, vertexBuffer]) resource.dispose();
                }
            }
        } finally {
            for (const resource of [disp, slope, zero, frame, flux, samp, clear, splat]) resource.dispose();
        }
    });
});
