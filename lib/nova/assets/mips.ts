import { native } from "nova-native";
import { NovaError } from "../errors";

/**
 * Builds a tightly packed RGBA8 chain including the original level. Dimensions use texels.
 * Each level halves each axis (round down, minimum 1). The source view is not modified.
 * "srgb" averages RGB in linear light, alpha stays linear. "normal" filters tangent-space
 * XYZ vectors and normalizes them. Only normal filtering makes generated levels opaque.
 * For automatic normal mips on upload use `texture.mipContent = "normal"`. No block compression.
 *
 * @example
 * const bytes = buildMipChainRgba8(new Uint8Array([0, 0, 0, 255, 255, 255, 255, 255]), 2, 1, "srgb");
 * const texture = new DataTexture(bytes, 2, 1);
 * texture.colorSpace = "srgb"; texture.mipLevels = 2;
 */
export function buildMipChainRgba8(source: Uint8Array, width: number, height: number, filter: "linear" | "srgb" | "normal"): Uint8Array {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width * height * 4 > source.byteLength) {
        throw new NovaError("NV-ASSET-0001", "buildMipChainRgba8 needs positive integer dimensions and a complete RGBA8 level");
    }
    return new Uint8Array(native.imageMipChain(source, width, height, filter));
}
