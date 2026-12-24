import { native } from "nova-native";
import { createTexture, encodePng, TextureLoader, TextureUsage } from "nova";
import { writeFile } from "nova/fs";
import { describe, expect, it } from "nova/test";

describe("PNG export", () => {
    function roundTrip(bytes: Uint8Array, width: number, height: number, expected: number[]): void {
        const file = ".nova/png-export.png";
        writeFile(file, bytes);
        const loader = new TextureLoader();
        loader.compress = false;
        const decoded = loader.load(file);
        expect(decoded.width).toBe(width);
        expect(decoded.height).toBe(height);
        if (!(decoded.data instanceof Uint8Array)) throw new Error("expected uncompressed RGBA8");
        expect(Array.from(decoded.data)).toEqual(expected);
        expect(Array.from(encodePng(decoded))).toEqual(Array.from(bytes));
    }
    it("keeps padded subviews, orientation and invisible RGB through a crop", () => {
        const data = new Uint8Array([99, 1, 2, 3, 4, 5, 6, 7, 0, 88, 89, 9, 10, 11, 12, 13, 14, 15, 16]).subarray(1);
        const image = { width: 2, height: 2, rowPitch: 10, data };
        roundTrip(encodePng(image, { x: 1, y: 0, width: 1, height: 2 }), 1, 2, [5, 6, 7, 0, 13, 14, 15, 16]);
        roundTrip(encodePng(image, { x: 0, y: 1, width: 2, height: 1 }), 2, 1, [9, 10, 11, 12, 13, 14, 15, 16]);
    });
    it("exports custom GPU texture pixels without a renderer", async () => {
        const texture = createTexture({ width: 1, height: 2, format: "rgba8unorm", usage: TextureUsage.CopyDst | TextureUsage.CopySrc });
        try {
            const pixels = [1, 55, 200, 99, 128, 4, 75, 255];
            texture.write(new Uint8Array(pixels));
            roundTrip(encodePng(await texture.read()), 1, 2, pixels);
        } finally { texture.dispose(); }
    });
    it("rejects invalid input before encoding or out-of-bounds reads", () => {
        const image = { width: 2, height: 2, rowPitch: 8, data: new ArrayBuffer(16) };
        expect(() => encodePng({ ...image, format: "rgba16float" })).toThrow("rgba8unorm");
        expect(() => encodePng({ ...image, rowPitch: 7 })).toThrow("rowPitch");
        expect(() => encodePng({ ...image, width: 0 })).toThrow("dimensions");
        expect(() => encodePng({ ...image, data: new ArrayBuffer(15) })).toThrow("final pixel");
        for (const x of [-1, 0.5, 1]) expect(() => encodePng(image, { x, y: 0, width: 2, height: 1 })).toThrow("crop");
        expect(() => native.imageEncodePng(image.data, 2, 2, 9)).toThrow("last pixel");
    });
});
