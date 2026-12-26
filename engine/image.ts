import { native } from "nova-native";
import type { TextureReadback } from "./gpu";
import type { Texture } from "./scene/texture";
import { NovaError } from "./errors";

/** A row-major, tightly packed float32 RGB image. Dimensions count pixels.
 * Pixel values retain the caller's units and color space. No display transform is inferred.
 */
export interface FloatRgbImage {
    width: number;
    height: number;
    pixels: Float32Array;
}

/** Encode finite RGB values as an uncompressed, single-part scanline OpenEXR with FLOAT channels.
 * Each value retains its float32 bits, including negative values, signed zero and values beyond binary16.
 * No exposure, tone mapping, clamping, color conversion, alpha or inferred chromaticities are added.
 * The result is held in memory along with the input. Invalid dimensions, nonfinite values, unsupported
 * scanline sizes and allocation failures throw NV-IO-0001. No file is written by this function.
 *
 * @example
 * const image = await renderer.reference.readRadiance();
 * writeFile(".nova/radiance.exr", encodeExrFloat(image)); // writeFile from nova/fs
 */
export function encodeExrFloat(image: FloatRgbImage): Uint8Array {
    const fail = (message: string): never => { throw new NovaError("NV-IO-0001", "float RGB EXR " + message); };
    if (!image || !Number.isInteger(image.width) || !Number.isInteger(image.height) ||
        image.width <= 0 || image.height <= 0 || image.width > 0x7fffffff || image.height > 0x7fffffff) {
        return fail("needs positive signed-32-bit pixel dimensions");
    }
    const { width, height, pixels } = image;
    const rowBytes = width * 12;
    const values = width * height * 3;
    if (rowBytes > 0x7fffffff || !Number.isSafeInteger(values)) return fail("dimensions exceed the scanline or integer range");
    if (!(pixels instanceof Float32Array) || pixels.length !== values) return fail("needs exactly width * height * 3 float32 RGB values");
    if (!pixels.every(Number.isFinite)) return fail("cannot encode nonfinite pixel values");

    const header: number[] = [];
    const u32 = (value: number): void => { for (let i = 0; i < 4; i++) header.push((value >>> (i * 8)) & 255); };
    const string = (value: string): void => { for (let i = 0; i < value.length; i++) header.push(value.charCodeAt(i)); header.push(0); };
    const attribute = (name: string, type: string, size: number): void => { string(name); string(type); u32(size); };
    u32(20000630); u32(2);
    attribute("channels", "chlist", 55);
    for (const channel of ["B", "G", "R"]) {
        string(channel); u32(2); // FLOAT
        u32(0); u32(1); u32(1); // pLinear/reserved, sampling
    }
    header.push(0);
    attribute("compression", "compression", 1); header.push(0);
    for (const name of ["dataWindow", "displayWindow"]) {
        attribute(name, "box2i", 16); u32(0); u32(0); u32(width - 1); u32(height - 1);
    }
    attribute("lineOrder", "lineOrder", 1); header.push(0);
    attribute("pixelAspectRatio", "float", 4); u32(0x3f800000);
    attribute("screenWindowCenter", "v2f", 8); u32(0); u32(0);
    attribute("screenWindowWidth", "float", 4); u32(0x3f800000);
    header.push(0);

    const firstBlock = header.length + height * 8;
    const blockBytes = rowBytes + 8;
    const length = firstBlock + height * blockBytes;
    if (!Number.isSafeInteger(length)) return fail("file size exceeds exact integer addressing");
    let result: Uint8Array;
    try { result = new Uint8Array(length); } catch { return fail("allocation failed for " + length + " bytes"); }
    result.set(header);
    const output = new DataView(result.buffer);
    const input = new Uint32Array(pixels.buffer, pixels.byteOffset, pixels.length);
    for (let y = 0; y < height; y++) {
        const offset = firstBlock + y * blockBytes;
        output.setBigUint64(header.length + y * 8, BigInt(offset), true);
        output.setInt32(offset, y, true); output.setInt32(offset + 4, rowBytes, true);
        for (let channel = 0; channel < 3; channel++) for (let x = 0; x < width; x++) {
            output.setUint32(offset + 8 + (channel * width + x) * 4, input[(y * width + x) * 3 + 2 - channel]!, true);
        }
    }
    return result;
}

const rgba8Formats = ["rgba8", "rgba8unorm", "rgba8srgb", "RGBA8_UNORM", "SRGBA8_UNORM"] as const;

/** Top-down RGBA8 rows. The distance between row starts defaults to width * 4 bytes. */
export interface Rgba8Image {
    width: number;
    height: number;
    data: Uint8Array | ArrayBuffer;
    rowPitch?: number;
    format?: typeof rgba8Formats[number];
}

/** Encode RGBA8 rows, an uncompressed {@link Texture} base level or a {@link GpuTexture.read} result into a lossless PNG in memory.
 * Optional crop coordinates and dimensions are integer pixels from the top left. The encoder
 * preserves channel values and alpha without flipping, unpremultiplying or converting color.
 * NV-IO-0001 rejects other formats, missing pixels, invalid bounds or a filtered stream of 1 GiB or more.
 * For float radiance use {@link encodeExrFloat} or explicitly map to RGBA8 before encoding.
 *
 * @example
 * const pixels = await texture.read();
 * writeFile("saves/crop.png", encodePng(pixels, { x: 8, y: 4, width: 80, height: 60 })); // nova/fs
 */
export function encodePng(image: Rgba8Image | TextureReadback | Texture,
                          crop?: { x: number; y: number; width: number; height: number }): Uint8Array {
    const fail = (reason: string): never => { throw new NovaError("NV-IO-0001", "encodePng " + reason); };
    if (!image || (image.format !== undefined && !rgba8Formats.some(format => format === image.format)) ||
        !(image.data instanceof Uint8Array || image.data instanceof ArrayBuffer)) {
        return fail(`requires RGBA8 bytes (rgba8unorm or rgba8srgb), got ${image?.format ?? "invalid data"}. Use TextureLoader.compress = false or map explicitly`);
    }
    const { data, width, height } = image;
    const rowPitch = "rowPitch" in image && image.rowPitch !== undefined ? image.rowPitch : width * 4;
    if (![width, height, rowPitch].every(n => Number.isInteger(n) && n > 0 && n <= 0x7fffffff) ||
        rowPitch < width * 4 || (height - 1) * rowPitch + width * 4 > data.byteLength) {
        return fail("needs valid dimensions, rowPitch in bytes and RGBA8 data through the final pixel");
    }
    const { x, y, width: w, height: h } = crop ?? { x: 0, y: 0, width, height };
    if (![x, y, w, h].every(Number.isInteger) || x < 0 || y < 0 || w <= 0 || h <= 0 || x + w > width || y + h > height) {
        return fail("crop must be an integer rectangle inside the image");
    }
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    return new Uint8Array(native.imageEncodePng(bytes.subarray(y * rowPitch + x * 4), w, h, rowPitch));
}
