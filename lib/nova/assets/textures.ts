// Image loaders: TextureLoader (PNG, JPG, TGA, BMP) and HDRLoader (Radiance .hdr environment maps).
import { native } from "nova-native";
import { Texture } from "../scene/texture";
import { touchMaterialsUsing, trackAsset } from "./hot";

/** Block compression request of a loader: true = by policy (BC7 for images of at least 256 x 256 texels with sides that are multiples of 4), false = never, or a format to force. */
export type CompressOption = boolean | "bc7" | "bc5" | "bc4";

// Fills `t` from the image file `url`: the cooked block-compressed mip chain when the policy (or the forced format) compresses it, otherwise the decoded pixels.
function fillTexture(t: Texture, url: string, srgb: boolean, compress: CompressOption): void {
    if (compress !== false && !/\.hdr$/i.test(url)) {
        const format = compress === true ? "auto" : compress;
        const use = compress === "bc5" ? "normal" : compress === "bc4" ? "mask" : srgb ? "color" : "data";
        const cooked = native.imageCook(url, use, srgb, format);
        if (cooked.format !== "rgba8" && cooked.data && cooked.width && cooked.height) {
            t.data = new Uint8Array(cooked.data);
            t.width = cooked.width;
            t.height = cooked.height;
            t.format = cooked.format as "bc7" | "bc5" | "bc4";
            t.mipLevels = cooked.levels ?? 1;
            t.needsUpdate = true;
            return;
        }
    }
    const image = native.imageDecode(url);
    if (!image.width || !image.height) throw new Error(`could not decode ${url}`);
    t.data = image.hdr ? new Float32Array(image.data!) : new Uint8Array(image.data!);
    t.width = image.width;
    t.height = image.height;
    t.format = image.hdr ? "rgba32f" : "rgba8";
    t.mipLevels = 1;
    t.needsUpdate = true;
}

// Decodes `url` again into an existing texture (hot reload): the Texture object stays, its pixels and size change and the renderer uploads it again.
function reloadTexture(t: Texture, url: string, srgb: boolean, compress: CompressOption): void {
    fillTexture(t, url, srgb, compress);
    touchMaterialsUsing(t);
}

/**
 * Loads an 8-bit image file as a Texture (sRGB by default, like Three.js `colorSpace = SRGBColorSpace` for color maps).
 * Images of at least 256 x 256 texels whose sides are multiples of 4 are cooked to BC7 (a quarter of the memory, the mips included;
 * cached under `.nova/cache` by content hash); set `compress = false` to keep RGBA8 (for example when you read `texture.data`).
 *
 * @example
 * const loader = new TextureLoader();
 * const albedo = loader.load("textures/brick.png");     // BC7 sRGB when the image is large enough
 * loader.srgb = false;                                  // data textures are linear
 * loader.compress = "bc5";                              // a tangent-space normal map: two channels, z rebuilt in the shader
 * const normal = loader.load("textures/brick_normal.png");
 */
export class TextureLoader {
    /** Interpret loaded images as sRGB color data (true) or linear data such as normal maps (false). */
    srgb = true;
    /** Block compression: `true` by policy (default), `false` never, `"bc7"` / `"bc5"` (normal maps, material `normalMap` only) / `"bc4"` (one channel, red) to force a format. */
    compress: CompressOption = true;

    load(url: string, onLoad?: (t: Texture) => void): Texture {
        const srgb = this.srgb, compress = this.compress;
        const t = new Texture(null, 1, 1, "rgba8");
        fillTexture(t, url, srgb, compress);
        t.name = url;
        t.source = url;
        t.colorSpace = srgb ? "srgb" : "linear";
        t.needsUpdate = true;
        trackAsset("texture", url, [], t, (tex) => reloadTexture(tex, url, srgb, compress));
        onLoad?.(t);
        return t;
    }
    async loadAsync(url: string): Promise<Texture> {
        return this.load(url);
    }
}

/** Options of {@link compressTexture}. */
export interface CompressTextureOptions {
    /** `"auto"` (default): BC7 when the texture is at least 256 x 256 texels with sides that are multiples of 4, otherwise unchanged; or force `"bc7"`, `"bc5"` (normal map) or `"bc4"` (red channel). */
    format?: "auto" | "bc7" | "bc5" | "bc4";
}

/**
 * Block-compresses an rgba8 texture you made yourself (`DataTexture`, `bakeTexture`, a canvas readback) in place: the texture gets its
 * whole mip chain as BC7 (colour: sRGB when `colorSpace` is "srgb"), BC5 or BC4, a quarter of the memory of rgba8 with mips.
 * Encoding runs on the CPU, multithreaded (a 1024 x 1024 image takes about 50 ms; not cached), so do it once at load time. Textures that do not qualify (size, format) are returned unchanged.
 *
 * @example
 * const tex = new DataTexture(pixels, 1024, 1024);   // rgba8, tightly packed rows
 * tex.colorSpace = "srgb";
 * compressTexture(tex);                              // now tex.format === "bc7"
 * material.map = tex;
 * @returns the same texture
 */
export function compressTexture(texture: Texture, options: CompressTextureOptions = {}): Texture {
    if (texture.format !== "rgba8" || !texture.data) return texture;
    const format = options.format ?? "auto";
    const srgb = texture.colorSpace === "srgb";
    const use = format === "bc5" ? "normal" : format === "bc4" ? "mask" : srgb ? "color" : "data";
    const bytes = new Uint8Array(texture.data.buffer, texture.data.byteOffset, texture.width * texture.height * 4);
    const cooked = native.imageCompress(bytes, texture.width, texture.height, use, srgb, format);
    if (cooked.format === "rgba8" || !cooked.data) return texture;
    texture.data = new Uint8Array(cooked.data);
    texture.format = cooked.format as "bc7" | "bc5" | "bc4";
    texture.mipLevels = cooked.levels ?? 1;
    texture.needsUpdate = true;
    return texture;
}

/**
 * Loads a Radiance `.hdr` image as an equirectangular environment map (RGBA32F, linear).
 *
 * @example
 * scene.environment = new HDRLoader().load("env/studio.hdr");
 */
export class HDRLoader {
    load(url: string, onLoad?: (t: Texture) => void): Texture {
        const image = native.imageDecode(url);
        if (!image.width || !image.height) throw new Error(`could not decode ${url}`);
        if (!image.hdr) throw new Error(`HDRLoader: '${url}' is not an HDR image`);
        const t = new Texture(new Float32Array(image.data!), image.width, image.height, "rgba32f");
        t.name = url;
        t.source = url;
        t.colorSpace = "linear";
        t.mapping = "equirectangular";
        t.generateMipmaps = false;
        t.needsUpdate = true;
        trackAsset("texture", url, [], t, (tex) => reloadTexture(tex, url, false, false));
        onLoad?.(t);
        return t;
    }
    async loadAsync(url: string): Promise<Texture> {
        return this.load(url);
    }
}

/**
 * Three.js name of {@link HDRLoader}.
 *
 * @example
 * scene.environment = new RGBELoader().load("env/studio.hdr");   // the same as HDRLoader
 */
export const RGBELoader = HDRLoader;
