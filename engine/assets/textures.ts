// Image loaders: TextureLoader (PNG, JPG, TGA, BMP) and HDRLoader (Radiance .hdr environment maps).
import { native } from "nova-native";
import { Texture } from "../scene/texture";
import { cutoutLevels, cutoutOptions } from "./mips";
import { NovaError } from "../errors";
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
 * Loads an 8-bit image file as a Texture (加载纹理, sRGB by default, like Three.js `colorSpace = SRGBColorSpace` for color maps).
 * Images of at least 256 x 256 texels whose sides are multiples of 4 are cooked to BC7 (a quarter of the memory, the mips included;
 * cached under `.nova/cache` by content hash); set `compress = false` to keep RGBA8 (for example to pass the result directly to {@link encodePng}).
 *
 * @effect 把载入的图片用作物体的颜色贴图后，图片上的图案会出现在物体表面。Using the loaded image as a color map puts its pattern on the surface of the object.
 * @example
 * const loader = new TextureLoader();
 * const albedo = loader.load("textures/brick.png");     // BC7 sRGB when the image is large enough
 * loader.compress = "bc5";                              // a tangent-space normal map: two channels, z rebuilt in the shader
 * const normal = loader.load("textures/brick_normal.png");
 */
export class TextureLoader {
    /** Interpret images as sRGB (default) or linear. A BC5 normal request always selects linear XYZ,
     * including RGBA8 fallback for dimensions not divisible by four. */
    srgb = true;
    /** Block compression: `true` by policy (default), `false` never, `"bc7"` / `"bc5"` (normal maps, material `normalMap` only) / `"bc4"` (one channel, red) to force a format. */
    compress: CompressOption = true;

    load(url: string, onLoad?: (t: Texture) => void): Texture {
        const compress = this.compress, srgb = compress === "bc5" ? false : this.srgb;
        const t = new Texture(null, 1, 1, "rgba8");
        fillTexture(t, url, srgb, compress);
        t.name = url;
        t.source = url;
        t.colorSpace = srgb ? "srgb" : "linear";
        if (compress === "bc5") t.mipContent = "normal";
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
    /** `"auto"` (default): BC7 (BC5 for normal mips) when the texture is at least 256 x 256 texels with sides that are multiples of 4, otherwise unchanged; or force `"bc7"`, `"bc5"` (normal map) or `"bc4"` (red channel). */
    format?: "auto" | "bc7" | "bc5" | "bc4";
}

/**
 * Block-compresses an rgba8 texture you made yourself (`DataTexture`, `bakeTexture`, a canvas readback) in place: the texture gets its
 * whole mip chain as BC7 (colour: sRGB when `colorSpace` is "srgb"), BC5 or BC4, a quarter of the memory of rgba8 with mips.
 * Encoding runs on the CPU, multithreaded (a 1024 x 1024 image takes about 50 ms; not cached), so do it once at load time.
 * Set `texture.mipContent = {alphaTest: material.alphaTest}` before compression for cutout coverage.
 * Requires BC7 or auto. Compression can perturb the fitted alpha, especially near the cutoff.
 * Linear `mipContent = "normal"` selects BC5 under auto (XY only, positive Z reconstructed); force BC7 to store XYZ.
 * BC5 marks the texture as normal even when alignment requires RGBA8. Normal mips cannot use sRGB or BC4.
 * Compression rebuilds the mip chain from level zero; ineligible sizes keep their source bytes.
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
    const normal = texture.mipContent === "normal" || format === "bc5";
    if (normal && (srgb || format === "bc4")) {
        throw new NovaError("NV-ASSET-0001", "normal mip compression requires linear colorSpace and auto, bc5 or bc7 format");
    }
    const use = normal ? "normal" : format === "bc4" ? "mask" : srgb ? "color" : "data";
    const { width, height, data } = texture;
    const required = width * height * 4;
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || required > data.byteLength) {
        throw new NovaError("NV-ASSET-0001", `compressTexture: ${width}x${height} needs positive integer dimensions and ${required} RGBA8 bytes, got ${data.byteLength}`);
    }
    const bytes = new Uint8Array(data.buffer, data.byteOffset, required);
    const cutout = cutoutOptions(texture);
    const cooked = cutout
        ? cutoutLevels(bytes, width, height, srgb, format, cutout)
        : native.imageCompress(bytes, width, height, use, srgb, format);
    if (normal) texture.mipContent = "normal";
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
 * @effect 把载入的全景图用于环境照明时，图中的亮区会从对应方向照亮物体。When the loaded panorama lights the scene, its bright regions illuminate objects from the corresponding directions.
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
