import { Color, PerspectiveCamera, Renderer, Scene, encodeExrFloat } from "nova";
import { readFile, writeFile } from "nova/fs";
import { describe, expect, it } from "nova/test";

const captures: object[] = [];
function record(name: string, width: number, height: number, pixels: Float32Array): Uint8Array {
    const encoded = encodeExrFloat({ width, height, pixels });
    const file = `.nova/exr-float/${name}.exr`;
    writeFile(file, encoded);
    captures.push({ name, file, width, height, bits: Array.from(new Uint32Array(pixels.buffer, pixels.byteOffset, pixels.length)) });
    writeFile(".nova/exr-float-captures.json", JSON.stringify(captures));
    return encoded;
}

describe("float RGB EXR", () => {
    it("encodes asymmetric rows and float32 extremes without changing input", () => {
        const bits = new Uint32Array([0x80000000, 0, 0x3f800000, 0xc0000000, 0x477fe000, 0x47800000,
            0x48000000, 1, 0x7f7fffff, 0x00800000, 0x80000001, 0xff7fffff,
            0x3eaaaaab, 0x3f000000, 0x3fc00000, 0x40400000, 0x40800000, 0x40a00000]);
        const pixels = new Float32Array(bits.buffer), before = Array.from(bits);
        const encoded = record("values", 3, 2, pixels);
        expect(Array.from(bits)).toEqual(before);
        expect(Array.from(encoded.slice(0, 8))).toEqual([0x76, 0x2f, 0x31, 1, 2, 0, 0, 0]);
        expect(Array.from(new Uint8Array(readFile(".nova/exr-float/values.exr")))).toEqual(Array.from(encoded));
    });
    it("respects the byte offset of a supplied view", () => {
        const backing = new Float32Array([999, 999, 1, 2, 3, 4, 5, 6, 999]);
        const encoded = record("subarray", 1, 2, backing.subarray(2, 8));
        expect(encoded.length).toBeGreaterThan(24);
    });
    it("rejects malformed and unrepresentable dimensions before allocation", () => {
        for (const width of [0, -1, 0.5, NaN, Infinity, 0x80000000, 0x7fffffff]) {
            expect(() => encodeExrFloat({ width, height: 1, pixels: new Float32Array() })).toThrow("NV-IO-0001");
        }
        for (const height of [0, -1, 0.5, NaN, Infinity, 0x80000000]) {
            expect(() => encodeExrFloat({ width: 1, height, pixels: new Float32Array() })).toThrow("NV-IO-0001");
        }
    });
    it("rejects mismatched storage and nonfinite RGB", () => {
        for (const pixels of [new Float32Array(2), new Float32Array(4), new Float32Array([NaN, 1, 1]),
            new Float32Array([1, Infinity, 1]), new Float32Array([1, 1, -Infinity])]) {
            expect(() => encodeExrFloat({ width: 1, height: 1, pixels })).toThrow("NV-IO-0001");
        }
        expect(() => encodeExrFloat({ width: 1, height: 1, pixels: new Uint32Array(3) as unknown as Float32Array })).toThrow("NV-IO-0001");
    });
    it("keeps writes under the public filesystem sandbox", () => {
        const encoded = encodeExrFloat({ width: 1, height: 1, pixels: new Float32Array([1, 2, 3]) });
        expect(() => writeFile("forbidden-radiance.exr", encoded)).toThrow();
        expect(() => writeFile(".nova/../../forbidden-radiance.exr", encoded)).toThrow();
    });
    it("exports real unclamped reference radiance independently of exposure", async () => {
        const renderer = new Renderer({ width: 17, height: 19, present: false });
        renderer.mode = "reference"; renderer.autoExposure = false; renderer.caustics.enabled = false;
        const scene = new Scene(), camera = new PerspectiveCamera(45, 17 / 19, 0.01, 10);
        const rgb = [131072, 65536, 32768] as const; scene.background = new Color(...rgb);
        try {
            for (const exposure of [1, 4]) {
                renderer.toneMappingExposure = exposure;
                renderer.reference.spp = 32; renderer.reference.samplesPerFrame = 8;
                renderer.reference.sampleOffset = exposure * 32;
                for (let i = 0; i < 4; i++) renderer.render(scene, camera);
                const image = await renderer.reference.readRadiance();
                for (let i = 0; i < image.pixels.length; i++) expect(image.pixels[i]).toBe(rgb[i % 3]);
                record(`reference-${exposure}`, image.width, image.height, image.pixels);
            }
        } finally { renderer.dispose(); }
    });
});
