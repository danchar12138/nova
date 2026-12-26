import { AmbientOcclusion, createTexture, encodePng, fs, Matrix4, TextureUsage, type GpuTexture } from "nova";
import { expect, it } from "nova/test";

async function readVisibility(texture: GpuTexture, expectedNormalX?: number): Promise<number[]> {
    const { data, width, height, rowPitch } = await texture.read();
    const bits = new Uint16Array(data), result: number[] = [];
    function half(offset: number): number {
        const v = bits[offset]!, e = (v >>> 10) & 31;
        if (e === 31) throw new Error(`nonfinite AO output at ${offset}`);
        return (v & 32768 ? -1 : 1) * ((v & 1023) + (e ? 1024 : 0)) * 2 ** (Math.max(e, 1) - 25);
    }
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const i = y * rowPitch / 2 + x * 4;
        const v = half(i), nx = half(i + 1), ny = half(i + 2), nz = half(i + 3);
        if (v < 0 || v > 1 || Math.abs(Math.hypot(nx, ny, nz) - 1) > 0.002)
            throw new Error(`invalid visibility or bent normal at ${x},${y}`);
        if (expectedNormalX !== undefined && (Math.abs(nx - expectedNormalX) > 0.002 || Math.abs(ny) > 0.002 || nz < 0))
            throw new Error(`unexpected normal at ${x},${y}: ${nx},${ny},${nz}`);
        result.push(v);
    }
    return result;
}

const usage = TextureUsage.Sampled | TextureUsage.CopyDst;

it("ambient depth > sky, isolated samples, thin lines and tilted planes stay open across phases", async () => {
    const width = 97, height = 63, depth = createTexture({ width, height, format: "r32float", usage });
    const ao = new AmbientOcclusion(), data = new Float32Array(width * height);
    try {
        ao.enabled = false;
        for (const mode of ["sky", "point", "line", "flat", "slope"]) {
            const slope = mode === "slope" ? 0.25 : 0;
            for (let i = 0; i < data.length; i++) {
                const x = i % width;
                const drawn = mode === "point" ? i === (data.length >> 1) : mode === "line" ? x === 48 : mode !== "sky";
                data[i] = drawn ? 2 / (1 + slope * ((x + 0.5) * 2 / width - 1)) : 0;
            }
            depth.write(data);
            for (const frame of [0, 1, 63]) {
                const result = ao.fromLinearDepth(depth, [1, 1.5], frame, frame === 1);
                const v = await readVisibility(result, -slope / Math.hypot(1, slope));
                expect(Math.min(...v)).toBeGreaterThan(0.999);
                expect(ao.texture === result).toBe(true);
            }
        }
    } finally { ao.dispose(); depth.dispose(); }
});

it("ambient depth > a depth step occludes only within reach and preserves the borrowed input", async () => {
    const width = 128, height = 96, depth = createTexture({ width, height, format: "r16float", usage });
    const ao = new AmbientOcclusion(), focal = [0.75, 1] as const;
    try {
        ao.prepare([width, height]);
        expect(ao.texture).toBe(null);
        depth.write(Uint16Array.from({ length: width * height }, (_, i) => i % width < 64 ? 0x4000 : 0x3e00));
        ao.radius = 0.25;
        expect(Math.min(...await readVisibility(ao.fromLinearDepth(depth, focal)))).toBeGreaterThan(0.999);
        ao.radius = 1.5;
        const raw = await readVisibility(ao.fromLinearDepth(depth, focal, 0, false));
        const next = await readVisibility(ao.fromLinearDepth(depth, focal, 1, false));
        expect(next.some((v,i) => v !== raw[i])).toBe(true);
        expect(await readVisibility(ao.fromLinearDepth(depth, focal, 64, false))).toEqual(raw);
        const filtered = ao.fromLinearDepth(depth, focal), smooth = await readVisibility(filtered);
        for (const values of [raw, smooth]) {
            const band = (x: number) => values.filter((_,i) => i % width === x).reduce((a,b) => a+b) / height;
            expect(band(63)).toBeLessThan(0.9);
            expect(band(64)).toBeGreaterThan(0.99);
            expect(band(0)).toBeGreaterThan(0.999);
        }
        const data = new Uint8Array(width * height * 4);
        smooth.forEach((v,i) => { data.fill(Math.round(v * 255), i * 4, i * 4 + 3); data[i * 4 + 3] = 255; });
        fs.writeFile(".nova/ambient-step.png", encodePng({ width, height, data }));
        ao.prepare([32, 16]);
        expect(filtered.disposed).toBe(true);
        expect(ao.texture).toBe(null);
        ao.dispose();
        expect(depth.disposed).toBe(false);
    } finally { ao.dispose(); depth.dispose(); }
});

it("ambient depth > rejects ambiguous inputs before dispatch", () => {
    const ao = new AmbientOcclusion(), depth = createTexture({ width: 2, height: 2, format: "r32float", usage });
    try {
        expect(() => { ao.radius = 1e-60; }).toThrow("radius");
        expect(() => { ao.intensity = -1; }).toThrow("intensity");
        expect(() => ao.fromLinearDepth(depth, new Matrix4())).toThrow("perspective");
        const invalid = new Matrix4().makePerspectiveInfiniteReverseZ(1,1,0.1);
        invalid.elements[8] = Infinity;
        expect(() => ao.fromLinearDepth(depth, invalid)).toThrow("shift");
        expect(() => ao.fromLinearDepth(depth, [1, 0])).toThrow("perspective");
        expect(() => ao.fromLinearDepth(depth, [1, 1], -1)).toThrow("frame");
        ao.slices = 5;
        expect(() => ao.fromLinearDepth(depth, [1, 1])).toThrow("slices");
        ao.slices = 2; ao.steps = 3.5;
        expect(() => ao.fromLinearDepth(depth, [1, 1])).toThrow("steps");
        ao.steps = 8; ao.falloff = NaN;
        expect(() => ao.fromLinearDepth(depth, [1, 1])).toThrow("falloff");
        depth.dispose();
        expect(() => ao.fromLinearDepth(depth, [1, 1])).toThrow("Sampled");
        expect(ao.texture).toBe(null);
    } finally { ao.dispose(); if (!depth.disposed) depth.dispose(); }
});

it("ambient depth > shifted project depth reconstructs the same view normal", async () => {
    const width = 81, height = 49, depth = createTexture({ width, height, format: "r32float", usage });
    const ao = new AmbientOcclusion(), projection = new Matrix4().makePerspectiveInfiniteReverseZ(1, width / height, 0.1);
    const slope = 0.35, e = projection.elements;
    try {
        for (const shift of [-0.6, 0, 0.4]) {
            e[8] = shift;
            depth.write(Float32Array.from({ length: width*height }, (_, i) => {
                const x = ((i % width + 0.5) * 2 / width - 1 + shift) / e[0]!;
                return 2 / (1 + slope * x);
            }));
            const values = await readVisibility(ao.fromLinearDepth(depth, projection), -slope / Math.hypot(1,slope));
            expect(Math.min(...values)).toBeGreaterThan(0.999);
        }
    } finally { ao.dispose(); depth.dispose(); }
});
