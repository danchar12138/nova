// Checks that the CPU noise (noise.ts) and the GPU noise (lib/shaders/nova/noise.slang) agree: both are evaluated at the same points and the largest
// difference per function is returned. Call it from a running scene (the readback arrives a couple of frames later).
//
//   compareNoise({ seed: 9 }).then((r) => console.log(r.maxError.perlin));

import { BufferUsage, createBuffer, createComputePipeline } from "../gpu";
import { fbm3, perlin3, ridged3, value3, worley3 } from "./noise";

/** Result of {@link compareNoise}: the largest absolute CPU-GPU difference per function and the largest value seen (to judge the scale). */
export interface NoiseComparison {
    points: number;
    maxError: { value: number; perlin: number; fbm: number; ridged: number; worleyF1: number; worleyF2: number };
    maxAbs: number;
}

/** Evaluates the noise functions on the GPU at `count` pseudo random points (coordinates in -64..64) and compares with the CPU results. */
export async function compareNoise(options: { count?: number; seed?: number } = {}): Promise<NoiseComparison> {
    const count = options.count ?? 4096, seed = options.seed ?? 1;
    const pts = new Float32Array(count * 4);
    let s = 12345;
    const rnd = (): number => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
    for (let i = 0; i < count; i++) { pts[i * 4] = (rnd() - 0.5) * 128; pts[i * 4 + 1] = (rnd() - 0.5) * 128; pts[i * 4 + 2] = (rnd() - 0.5) * 128; }
    const input = createBuffer({ size: count * 16, stride: 16, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "noise check points" });
    const output = createBuffer({ size: count * 32, stride: 16, usage: BufferUsage.Storage | BufferUsage.CopySrc, name: "noise check results" });
    input.write(pts);
    const pipeline = createComputePipeline({ file: "nova/noise_check.slang", name: "nova noise check" });
    pipeline.dispatchThreads({ points: input, results: output.uav, count, seed }, [count]);
    const gpu = new Float32Array(await output.read());
    const err = { value: 0, perlin: 0, fbm: 0, ridged: 0, worleyF1: 0, worleyF2: 0 };
    let maxAbs = 0;
    for (let i = 0; i < count; i++) {
        const x = pts[i * 4]!, y = pts[i * 4 + 1]!, z = pts[i * 4 + 2]!;
        const w = worley3(x, y, z, seed);
        const cpu = [value3(x, y, z, seed), perlin3(x, y, z, seed), fbm3(x, y, z, { seed }), ridged3(x, y, z, { seed }), w.f1, w.f2];
        const g = [gpu[i * 8]!, gpu[i * 8 + 1]!, gpu[i * 8 + 2]!, gpu[i * 8 + 3]!, gpu[i * 8 + 4]!, gpu[i * 8 + 5]!];
        const keys = ["value", "perlin", "fbm", "ridged", "worleyF1", "worleyF2"] as const;
        for (let k = 0; k < 6; k++) {
            err[keys[k]!] = Math.max(err[keys[k]!], Math.abs(cpu[k]! - g[k]!));
            maxAbs = Math.max(maxAbs, Math.abs(cpu[k]!));
        }
    }
    input.dispose();
    output.dispose();
    pipeline.dispose();
    return { points: count, maxError: err, maxAbs };
}
