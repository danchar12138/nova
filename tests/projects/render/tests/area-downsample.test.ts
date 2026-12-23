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
