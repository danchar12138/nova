// Image loaders: TextureLoader (PNG, JPG, TGA, BMP) and HDRLoader (Radiance .hdr environment maps).
import { requestAsset } from "./pending";
import { native, type AssetResult } from "nova-native";
import { Texture } from "../scene/texture";
import { prepareDirections, cutoutLevels, cutoutOptions } from "./mips";
import { NovaError } from "../errors";
import { touchMaterialsUsing, trackAsset } from "./hot";

/** Block compression request of a loader: true = by policy (BC7 for images of at least 256 x 256 texels with sides that are multiples of 4), false = never, or a format to force. */
export type CompressOption = boolean | "bc7" | "bc5" | "bc4";

type ImageRequest = "hdr" | { srgb: boolean; compress: CompressOption };

function imageOptions(url: string, request: ImageRequest) {
    const srgb = request !== "hdr" && request.srgb;
    const compress = request !== "hdr" && request.compress && !/\.hdr$/i.test(url);
    const format = request !== "hdr" && typeof request.compress === "string" ? request.compress : "auto";
    return {srgb, compress, format};
}

function readImage(url: string, request: ImageRequest): AssetResult {
    const {srgb, compress, format} = imageOptions(url, request);
    if (compress) {
        const use = format === "bc5" ? "normal" : format === "bc4" ? "mask" : srgb ? "color" : "data";
        const cooked = native.imageCook(url, use, srgb, format);
        if (cooked.format !== "rgba8") return cooked;
    }
    const image = native.imageDecode(url);
    return {...image, format: image.hdr ? "rgba32f" : "rgba8"};
}

function fillTexture(t: Texture, url: string, request: ImageRequest, image = readImage(url, request)): void {
    if (!image.width || !image.height || !image.data) throw new Error(`could not decode ${url}`);
    const hdr = image.format === "rgba32f";
    if (request === "hdr" && !hdr) throw new NovaError("NV-ASSET-0001", `HDRLoader: '${url}' is not an HDR image`);
    t.data = hdr ? new Float32Array(image.data) : new Uint8Array(image.data);
    t.width = image.width;
    t.height = image.height;
    t.format = image.format as Texture["format"];
    t.mipLevels = image.levels ?? 1;
    t.needsUpdate = true;
}

async function backgroundTexture(url: string, request: ImageRequest): Promise<Texture> {
    const {srgb, compress, format} = imageOptions(url, request);
    const image = await requestAsset(url, compress ? "image" : "decode", 1, compress, srgb, format);
    const t = loadTexture(url, request, undefined, image);
    if (image.directions?.byteLength) prepareDirections(t, new Uint8Array(image.directions));
    return t;
}

// Capture the file contract at load time. Validate a replacement before touching the live texture.
function loadTexture(url: string, request: ImageRequest, onLoad?: (t: Texture) => void, image?: AssetResult): Texture {
    const t = new Texture();
    fillTexture(t, url, request, image);
    t.name = t.source = url;
    t.colorSpace = request !== "hdr" && request.srgb ? "srgb" : "linear";
    if (request === "hdr") {
        t.mapping = "equirectangular";
        t.generateMipmaps = false;
    } else if (request.compress === "bc5") t.mipContent = "normal";
    trackAsset("texture", url, [], t, tex => {
        fillTexture(tex, url, request);
        touchMaterialsUsing(tex);
    });
    onLoad?.(t);
    return t;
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

    private options() {
        return {srgb: this.compress === "bc5" ? false : this.srgb, compress: this.compress};
    }
    load(url: string, onLoad?: (t: Texture) => void): Texture {
        return loadTexture(url, this.options(), onLoad);
    }
    /** Read, decode, compress and prepare BC5 normal statistics off the game thread. Upload on first use.
     * Resolves during frame processing in request order. Deterministic frames wait for one queued asset per frame.
     * @effect 运行中后台加载贴图，避免读取和压缩阻塞游戏主线程。Stream texture files while the scene keeps rendering.
     */
    loadAsync(url: string): Promise<Texture> {
        return backgroundTexture(url, this.options());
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
 * Loads a Radiance RGBE (`.hdr`) panorama as a linear RGBA32F equirectangular environment map.
 * Rejects non-HDR images on initial load and hot reload. A failed replacement leaves the last pixels intact.
 *
 * @effect 把载入的全景图用于环境照明时，图中的亮区会从对应方向照亮物体。When the loaded panorama lights the scene, its bright regions illuminate objects from the corresponding directions.
 * @example
 * scene.environment = new HDRLoader().load("env/studio.hdr");
 */
export class HDRLoader {
    load(url: string, onLoad?: (t: Texture) => void): Texture {
        return loadTexture(url, "hdr", onLoad);
    }
    /** Decode HDR off the game thread. Resolves in request order as frames advance. Deterministic frames wait for the next result. */
    loadAsync(url: string): Promise<Texture> {
        return backgroundTexture(url, "hdr");
    }
}
