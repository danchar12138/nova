import { AreaDownsample, TextureUsage, createTexture } from "nova";
import { expect, it } from "nova/test";

it("exact graphics > area reduction matches fractional pixel coverage including edge texels", async () => {
    const pass = new AreaDownsample();
    try {
        for (const [w, h, dw, dh] of [[9, 9, 3, 3], [15, 12, 10, 8], [17, 11, 7, 5], [7, 9, 7, 9], [16, 8, 1, 8]] as const) {
            const src = createTexture({ width: w, height: h, format: "rgba8unorm", usage: TextureUsage.Sampled | TextureUsage.CopyDst });
            const dst = createTexture({ width: dw, height: dh, format: "rgba8unorm", usage: TextureUsage.Storage | TextureUsage.CopySrc });
            try {
                const input = new Uint8Array(w * h * 4);
                for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
                    input.set([(x % 3 === 1 ? 255 : 0), ((x + y) % 2) * 255, (x === w - 1 || y === h - 1) ? 255 : 0, (x * 37 + y * 19) % 256], 4 * (y * w + x));
                }
                src.write(input);
                pass.dispatch(src, dst);
                const read = await dst.read(), bytes = new Uint8Array(read.data);
                let maxError = 0;
                // Independent CPU integral: visit every input cell, including cells outside this footprint.
                for (let y = 0; y < dh; y++) for (let x = 0; x < dw; x++) for (let c = 0; c < 4; c++) {
                    let sum = 0;
                    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
                        const dx = Math.max(0, Math.min(i + 1, (x + 1) * w / dw) - Math.max(i, x * w / dw));
                        const dy = Math.max(0, Math.min(j + 1, (y + 1) * h / dh) - Math.max(j, y * h / dh));
                        sum += input[4 * (j * w + i) + c]! * dx * dy;
                    }
                    maxError = Math.max(maxError, Math.abs(bytes[y * read.rowPitch + x * 4 + c]! - sum * dw * dh / (w * h)));
                }
                if (maxError >= 0.51) throw new Error(`area ${w}x${h} to ${dw}x${dh}: maximum channel error ${maxError}`);
                expect(maxError).toBeLessThan(0.51);
            } finally { src.dispose(); dst.dispose(); }
        }
    } finally { pass.dispose(); }
});

it("exact graphics > area reduction rejects aliasing, enlargement and excessive per-pixel work", () => {
    const pass = new AreaDownsample();
    const texture = (width: number) => createTexture({ width, height: 1, format: "rgba8unorm", usage: TextureUsage.Sampled | TextureUsage.Storage });
    const a = texture(17), b = texture(1);
    try {
        expect(() => pass.dispatch(a, a)).toThrow("NV-GPU-0007");
        expect(() => pass.dispatch(a, b)).toThrow("NV-GPU-0007");
        expect(() => pass.dispatch(b, a)).toThrow("NV-GPU-0007");
        pass.dispose();
        expect(a.disposed).toBe(false);
        expect(b.disposed).toBe(false);
    } finally { pass.dispose(); a.dispose(); b.dispose(); }
});

it("exact graphics > area reduction keeps signed and high dynamic range float values", async () => {
    const pass = new AreaDownsample();
    const src = createTexture({ width: 2, height: 1, format: "rgba32float", usage: TextureUsage.Sampled | TextureUsage.CopyDst });
    const dst = createTexture({ width: 1, height: 1, format: "rgba32float", usage: TextureUsage.Storage | TextureUsage.CopySrc });
    try {
        src.write(new Uint8Array(new Float32Array([2, -4, 0, 1, 6, 0, 0.25, 0]).buffer));
        pass.dispatch(src, dst);
        const values = new Float32Array((await dst.read()).data);
        expect(values[0]!).toBe(4);
        expect(values[1]!).toBe(-2);
        expect(values[2]!).toBe(0.125);
        expect(values[3]!).toBe(0.5);
    } finally { src.dispose(); dst.dispose(); pass.dispose(); }
});

it("exact graphics > area color transfer and alpha are opt-in and do not leak between dispatches", async () => {
    const pass = new AreaDownsample();
    const src = createTexture({ width: 2, height: 2, format: "rgba8unorm", usage: TextureUsage.Sampled | TextureUsage.CopyDst });
    const dst = createTexture({ width: 1, height: 1, format: "rgba8unorm", usage: TextureUsage.Storage | TextureUsage.CopySrc });
    try {
        // Opaque black + white over invisible red. Invisible RGB must not tint straight-alpha output.
        src.write(new Uint8Array([0, 0, 0, 255, 255, 255, 255, 255, 255, 0, 0, 0, 255, 0, 0, 0]));
        const verify = async (expected: number[]) => {
            const pixel = new Uint8Array((await dst.read()).data);
            for (let c = 0; c < 4; c++) expect(Math.abs(pixel[c]! - expected[c]!)).toBeLessThan(0.51);
        };
        pass.dispatch(src, dst, { colorSpace: "srgb", alpha: "straight" });
        await verify([188, 188, 188, 127.5]);
        pass.dispatch(src, dst, { alpha: "straight" });
        await verify([127.5, 127.5, 127.5, 127.5]);
        pass.dispatch(src, dst, { colorSpace: "srgb" });
        await verify([225, 137, 137, 127.5]);
        pass.dispatch(src, dst);
        await verify([191, 64, 64, 127.5]);
        src.write(new Uint8Array([255, 0, 255, 0, 255, 255, 255, 0, 30, 64, 95, 0, 255, 0, 0, 0]));
        pass.dispatch(src, dst, { colorSpace: "srgb", alpha: "straight" });
        await verify([0, 0, 0, 0]);
        expect(() => pass.dispatch(src, dst, { colorSpace: "bad" as "srgb" })).toThrow("NV-GPU-0007");
        expect(() => pass.dispatch(src, dst, { alpha: "bad" as "straight" })).toThrow("NV-GPU-0007");
    } finally { src.dispose(); dst.dispose(); pass.dispose(); }
});

it("exact graphics > area color transfer tracks moving 3:2 footprints against a linear-light reference", async () => {
    const pass = new AreaDownsample();
    const src = createTexture({ width: 96, height: 54, format: "rgba8unorm", usage: TextureUsage.Sampled | TextureUsage.CopyDst });
    const dst = createTexture({ width: 64, height: 36, format: "rgba8unorm", usage: TextureUsage.Storage | TextureUsage.CopySrc });
    const decode = (v: number) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    const encode = (v: number) => v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055;
    const input = new Uint8Array(96 * 54 * 4);
    try {
        for (let frame = 0; frame < 6; frame++) {
            for (let y = 0; y < 54; y++) for (let x = 0; x < 96; x++) {
                const i = 4 * (y * 96 + x), phase = x + frame;
                input[i] = phase % 3 === 1 ? 255 : 0;
                input[i + 1] = (phase + y) % 2 === 0 ? 255 : 0;
                input[i + 2] = (phase * 37 + y * 13) % 256;
                input[i + 3] = (phase + 2 * y) % 4 * 85;
            }
            src.write(input);
            pass.dispatch(src, dst, { colorSpace: "srgb", alpha: "straight" });
            const shot = await dst.read(), data = new Uint8Array(shot.data);
            let maxError = 0;
            // Integrate on a half-source-texel lattice, independently of shader overlap arithmetic.
            for (let y = 0; y < 36; y++) for (let x = 0; x < 64; x++) {
                const sum = [0, 0, 0];
                let alpha = 0;
                for (let v = 0; v < 3; v++) for (let u = 0; u < 3; u++) {
                    const i = 4 * (96 * Math.floor((3 * y + v) / 2) + Math.floor((3 * x + u) / 2));
                    const a = input[i + 3]!;
                    alpha += a;
                    for (let c = 0; c < 3; c++) sum[c] = sum[c]! + a * decode(input[i + c]! / 255);
                }
                const offset = y * shot.rowPitch + 4 * x;
                for (let c = 0; c < 3; c++) {
                    const expected = alpha ? 255 * encode(sum[c]! / alpha) : 0;
                    maxError = Math.max(maxError, Math.abs(data[offset + c]! - expected));
                }
                maxError = Math.max(maxError, Math.abs(data[offset + 3]! - alpha / 9));
            }
            expect(maxError).toBeLessThan(0.51);
        }
    } finally { src.dispose(); dst.dispose(); pass.dispose(); }
});
