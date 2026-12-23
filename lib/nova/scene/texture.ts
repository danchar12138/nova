import { NovaError } from "../errors";
// CPU-side texture descriptions. The Renderer creates the GPU texture (with mips) the first time a texture is used and
// re-uploads it when `needsUpdate` is set.

let nextTextureId = 1;

/** How texture coordinates outside 0..1 are handled. */
export type WrapMode = "repeat" | "clamp" | "mirror";
/** How texels are interpolated when a texture is sampled. */
export type FilterMode = "nearest" | "linear";
/** How the texel values are interpreted: "srgb" textures are decoded to linear on sampling (baseColor, emissive). */
export type ColorSpace = "srgb" | "linear";
/**
 * Texel layout of the data. "bc7", "bc5" and "bc4" are block-compressed (4x4 blocks of 16, 16 and 8 bytes): `data` then holds the
 * encoded mip chain, `mipLevels` says how many levels it has, and the renderer uploads it as is (a quarter to a half of the memory of
 * rgba8 and the same sampling). "bc7" is colour or data (`colorSpace` picks the sRGB variant), "bc5" is a tangent-space normal map
 * (x and y only; the shader rebuilds z; for material `normalMap` and `clearcoatNormalMap`), "bc4" one channel (red). Make them with
 * `compressTexture`, `TextureLoader` (`compress`) or `GLTFLoader` (on by default).
 */
export type TextureFormat = "rgba8" | "rgba16f" | "rgba32f" | "r8" | "bc7" | "bc5" | "bc4";

/** A 2D image with sampling settings. Create one from raw data, or load one with `TextureLoader` / `GLTFLoader`. */
export class Texture {
    readonly isTexture = true;
    readonly id = nextTextureId++;
    name = "";
    /** Texels; the data array holds mip 0 (and optionally the full chain, see `mipLevels`). */
    width: number;
    height: number;
    format: TextureFormat;
    /** Tightly packed rows, mip 0 first. */
    data: ArrayBufferView | null;
    /** Number of mip levels already present in `data`; 1 allows `generateMipmaps` to build the remaining levels for RGBA8 only. */
    mipLevels = 1;
    colorSpace: ColorSpace = "linear";
    wrapS: WrapMode = "repeat";
    wrapT: WrapMode = "repeat";
    magFilter: FilterMode = "linear";
    minFilter: FilterMode = "linear";
    /** Filter between mip levels. Spatial filtering uses minFilter and magFilter.
     * @example
     * const texture = new DataTexture(new Uint8Array(16), 2, 2);
     * texture.wrapS = "repeat"; texture.wrapT = "clamp"; texture.mipFilter = "nearest";
     */
    mipFilter: FilterMode = "linear";
    /** Build missing RGBA8 levels on upload. Explicit chains (mipLevels > 1) are never regenerated. */
    generateMipmaps = true;
    private generatedContent: "channels" | "normal" = "channels";
    /** Filter for automatically generated RGBA8 mips. "channels" averages each channel independently
     * (sRGB RGB in linear light, alpha always linear). "normal" renormalizes XYZ, requires linear
     * colorSpace and writes opaque alpha in generated levels. Changing this invalidates the upload,
     * not the source data. Disabled generation and supplied chains bypass the filter.
     * @example
     * const texture = new DataTexture(pixels, width, height);
     * texture.mipContent = "normal";
     */
    get mipContent(): "channels" | "normal" { return this.generatedContent; }
    set mipContent(value: "channels" | "normal") {
        if (value !== "channels" && value !== "normal") throw new NovaError("NV-ASSET-0001", `invalid texture mipContent: ${value}`);
        if (this.generatedContent === value) return;
        this.generatedContent = value;
        this.needsUpdate = true;
    }
    /** Unitless anisotropy cap, 1..16. Only all-linear min/mag/mip filtering uses multiple taps. */
    anisotropy = 16;
    /** Equirectangular environment maps: the HDR image is used as a spherical panorama. */
    mapping: "uv" | "equirectangular" = "uv";
    /** Incremented by setting `needsUpdate = true`; the renderer re-uploads when it changes. */
    version = 0;
    /** UV transform (glTF KHR_texture_transform): offset, rotation (radians), scale. */
    offset: [number, number] = [0, 0];
    rotation = 0;
    repeat: [number, number] = [1, 1];
    /** Which geometry UV set to read, 0 for "uv" or 1 for "uv1". Unitless, validated when packing a material.
     * Use the compile-time NOVA_MATERIAL_UV1 feature in project pipelines via BUILTIN_MATERIAL_DEFINES.
     * After changing a material's texture configuration at runtime, mark the material.needsUpdate.
     * @example
     * texture.channel = 1;
     * material.aoMap = texture;
     * material.needsUpdate = true;
     */
    channel = 0;
    /** Path of the source file when loaded from disk. */
    source = "";

    constructor(data: ArrayBufferView | null = null, width = 1, height = 1, format: TextureFormat = "rgba8") {
        this.data = data;
        this.width = width;
        this.height = height;
        this.format = format;
    }
    set needsUpdate(value: boolean) {
        if (value) this.version++;
    }
    clone(): Texture {
        const t = new Texture(this.data, this.width, this.height, this.format);
        t.name = this.name; t.mipLevels = this.mipLevels; t.colorSpace = this.colorSpace;
        t.wrapS = this.wrapS; t.wrapT = this.wrapT; t.magFilter = this.magFilter; t.minFilter = this.minFilter; t.mipFilter = this.mipFilter;
        t.generatedContent = this.generatedContent;
        t.generateMipmaps = this.generateMipmaps; t.anisotropy = this.anisotropy; t.mapping = this.mapping;
        t.offset = [...this.offset]; t.rotation = this.rotation; t.repeat = [...this.repeat]; t.channel = this.channel; t.source = this.source;
        return t;
    }
}

/** A texture made from raw texel data: `new DataTexture(new Uint8Array(w * h * 4), w, h)`. */
export class DataTexture extends Texture {
    readonly isDataTexture = true;
    constructor(data: ArrayBufferView, width: number, height: number, format: TextureFormat = "rgba8") {
        super(data, width, height, format);
        this.needsUpdate = true;
    }
}
