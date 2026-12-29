import { native } from "nova-native";
import { NovaError } from "../errors";
import type { Texture } from "../scene/texture";

type Cutout = { alphaTest: number } & Partial<Pick<Texture, "minFilter" | "wrapS" | "wrapT">>;

/** @internal Keep automatic upload and compression on the same sampling contract. */
export function cutoutOptions(texture: Texture): Cutout | undefined {
    const { mipContent, minFilter, wrapS, wrapT } = texture;
    if (typeof mipContent !== "object") return undefined;
    if (texture.format !== "rgba8" || texture.mipLevels !== 1 || !texture.generateMipmaps)
        throw new NovaError("NV-ASSET-0001", "cutout generation requires a single RGBA8 level and generateMipmaps=true");
    return { alphaTest: mipContent.alphaTest, minFilter, wrapS, wrapT };
}

/** @internal Shared by generated RGBA8 levels and BC7 compression. */
export function cutoutLevels(source: Uint8Array, width: number, height: number, srgb: boolean, format: string, options: Cutout) {
    const { alphaTest, minFilter = "linear", wrapS = "repeat", wrapT = "repeat" } = options;
    if (!Number.isFinite(alphaTest) || Math.fround(alphaTest) <= 0 || alphaTest > 1 ||
        !["nearest", "linear"].includes(minFilter) || ![wrapS, wrapT].every(w => ["repeat", "clamp", "mirror"].includes(w)))
        throw new NovaError("NV-ASSET-0001", "cutout mips need alphaTest in (0,1], nearest/linear minFilter and repeat/clamp/mirror wrapS/T");
    return native.imageCutout(source, width, height, srgb, format, alphaTest, minFilter === "linear", wrapS === "repeat", wrapT === "repeat");
}

/**
 * Builds a tightly packed RGBA8 chain including the original level. Dimensions use texels.
 * Each level halves each axis (round down, minimum 1). The source view is not modified.
 * "srgb" averages RGB in linear light, alpha stays linear. "normal" filters tangent-space
 * XYZ vectors and normalizes them. Only normal filtering makes generated levels opaque.
 * For custom specular filtering, "normal-rms" and "linear-rms" keep their respective RGB rules
 * and replace alpha with RMS tangent XY deviation (unit scale, 0 at mip zero, clamped to 1).
 * Built-in materials derive this from raw input automatically. Do not use RMS as opacity.
 * Optional `{alphaTest, minFilter?, wrapS?, wrapT?}` targets mip 0 cutout area at integer levels
 * (threshold in (0,1], default linear/repeat). Adjusts generated alpha only, subject to quantization.
 * For automatic normal mips on upload use `texture.mipContent = "normal"`. No block compression.
 *
 * @example
 * const bytes = buildMipChainRgba8(new Uint8Array([0, 0, 0, 255, 255, 255, 255, 255]), 2, 1, "srgb");
 * const texture = new DataTexture(bytes, 2, 1);
 * texture.colorSpace = "srgb"; texture.mipLevels = 2;
 */
export function buildMipChainRgba8(source: Uint8Array, width: number, height: number, filter: "linear" | "srgb" | "normal" | "linear-rms" | "normal-rms", cutout?: Cutout): Uint8Array {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width * height * 4 > source.byteLength) {
        throw new NovaError("NV-ASSET-0001", "buildMipChainRgba8 needs positive integer dimensions and a complete RGBA8 level");
    }
    if (cutout !== undefined) {
        if (!cutout || (filter !== "linear" && filter !== "srgb")) throw new NovaError("NV-ASSET-0001", "cutout mips require linear or srgb color and {alphaTest}");
        return new Uint8Array(cutoutLevels(source, width, height, filter === "srgb", "rgba8", cutout).data!);
    }
    return new Uint8Array(native.imageMipChain(source, width, height, filter));
}

/** Tangent normal mip statistics for custom highlights. `rgba` matches the RMS mip chain,
 * `directions` contains tightly packed RG8 levels starting at mip 1 (empty for 1x1).
 * Decode (byte-128)/127 as (varX-varY, 2*covXY) divided by total variance. Neutral is (128,128).
 * `normalize` renormalizes each RGB mip, as in the normal filter. Source bytes stay untouched.
 * @effect 从切线空间法线贴图逐级计算起伏强度和方向协方差，供自定义着色器重建高光。Compute tangent normal mip covariance and RMS variation for directional highlights in custom shaders.
 * @example
 * const {rgba,directions} = buildNormalFootprint(new Uint8Array([96,128,251,255,160,128,251,255]),2,1);
 */
export function buildNormalFootprint(source: Uint8Array, width: number, height: number, normalize = true) {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width * height * 4 > source.byteLength)
        throw new NovaError("NV-ASSET-0001", "buildNormalFootprint needs positive integer dimensions and a complete RGBA8 level");
    const bytes = new Uint8Array(native.imageMipChain(source, width, height, normalize ? "normal-tensor" : "linear-tensor"));
    const boundary = width * height * 4 + (bytes.length - width * height * 4) / 3 * 2;
    return { rgba: bytes.subarray(0,boundary), directions: bytes.subarray(boundary) };
}

/** @internal BC5 has no free alpha. Return direction RG and RMS B starting at mip one. */
export function bc5Footprint(source: Uint8Array, width: number, height: number): Uint8Array {
    return new Uint8Array(native.imageMipChain(source, width, height, "bc5-tensor"));
}

// Consume the CPU copy after upload. Reject results invalidated by edits or hot replacement.
const prepared = new WeakMap<Texture, { version: number; data: WeakRef<NonNullable<Texture["data"]>>; width: number; height: number; bytes: Uint8Array }>();

/** @internal Retain only until the first normal binding or source collection. */
export function prepareDirections(t: Texture, bytes: Uint8Array): void {
    if (t.data) prepared.set(t, {version:t.version, data:new WeakRef(t.data), width:t.width, height:t.height, bytes});
}

/** @internal */
export function takeDirections(t: Texture): Uint8Array | undefined {
    const entry = prepared.get(t);
    if (!entry) return;
    prepared.delete(t);
    if (entry.version === t.version && entry.data.deref() === t.data && entry.width === t.width && entry.height === t.height) return entry.bytes;
}
