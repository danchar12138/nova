import type { GpuTexture } from "../gpu";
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

type MipContent = "channels" | "normal" | Readonly<{ alphaTest: number }>;

/** A 2D texture (纹理) with sampling settings. Create one from raw data, or load one with `TextureLoader` / `GLTFLoader`. */
export class Texture {
    private borrowed: GpuTexture | null = null;
    /** Borrow a live, sampled 2D image for scene material maps. No CPU copy, generated mips or ownership transfer.
     * The default uses the GPU format. For sRGB data in rgba8unorm create the image with srgbView:true and select "srgb".
     * Borrowed maps are treated as dynamic: they reset static path accumulation every frame. Use CPU data for static maps.
     * Draw the producer first. Rebind a replacement with material.needsUpdate=true; in-place updates need no rebind.
     * @example
     * material.map = Texture.fromGpu(panel.texture, "srgb");
     * material.needsUpdate = true;
     */
    static fromGpu(image: GpuTexture, colorSpace?: ColorSpace): Texture {
        const formats: Record<string, TextureFormat> = { rgba8unorm: "rgba8", rgba8srgb: "rgba8", rgba16float: "rgba16f",
            rgba32float: "rgba32f", r8unorm: "r8", bc7unorm: "bc7", bc7srgb: "bc7", bc5unorm: "bc5", bc4unorm: "bc4" };
        const format = formats[image.format];
        if (!format || image.depth !== 1 || image.arrayLayers !== 1 || image.srvIndex === 0xffffffff)
            throw new NovaError("NV-ASSET-0001", `Texture.fromGpu requires a sampled 2D material image; got ${image.format} '${image.name}'`);
        const t = new Texture(null, image.width, image.height, format);
        t.borrowed = image;
        t.colorSpace = colorSpace ?? (image.format.endsWith("srgb") ? "srgb" : "linear");
        t.generateMipmaps = false;
        t.mipLevels = image.mipLevels;
        t.name = image.name;
        t.sampledIndex(image);
        return t;
    }
    /** Live project image or null for CPU textures. */
    get gpuSource(): GpuTexture | null { return this.borrowed; }
    /** @internal Select the actual sampled descriptor for a material. */
    sampledIndex(image: GpuTexture): number {
        if (!this.borrowed) return image.srvIndex;
        if (image.disposed) throw new NovaError("NV-HANDLE-0001", `Disposed material image '${image.name}'; replace the map and set material.needsUpdate`);
        if (this.data || this.generateMipmaps || this.mipLevels !== image.mipLevels || this.width !== image.width || this.height !== image.height)
            throw new NovaError("NV-ASSET-0001", `Borrowed '${image.name}' takes its data, dimensions and mip chain from the GPU image`);
        if (this.colorSpace === "srgb" && image.srgbIndex !== null) return image.srgbIndex;
        if (this.colorSpace !== (image.format.endsWith("srgb") ? "srgb" : "linear"))
            throw new NovaError("NV-ASSET-0001", `No ${this.colorSpace} view of ${image.format} '${image.name}'; use srgbView:true for sRGB on rgba8unorm`);
        return image.srvIndex;
    }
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
    /** Magnification filter (纹理放大), "nearest" keeps pixel art sharp when zooming in. */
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
    private generatedContent: MipContent = "channels";
    /** Filter for automatically generated RGBA8 mips. "channels" averages each channel independently
     * (sRGB RGB in linear light, alpha always linear). "normal" renormalizes XYZ, requires linear
     * colorSpace and writes opaque alpha in generated levels. Changing this invalidates the upload,
     * not the source data. Disabled generation and supplied chains bypass the filter.
     * For distant foliage and thin cutouts (远景草叶、细线透明裁剪覆盖率), set `{alphaTest}` on
     * a single RGBA8 level before upload or compressTexture. For files set loader.compress=false first.
     * Use the material cutoff in (0,1] for opaque unit opacity. Only generated alpha is adjusted.
     * Targets mip 0 UV area at each integer level using minFilter and wrapS/T. Mark needsUpdate after
     * sampler changes. Tiny levels, trilinear/anisotropic sampling, BC7 and varying opacity can drift.
     * @example
     * texture.mipContent = {alphaTest: material.alphaTest};
     * @example
     * const texture = new DataTexture(pixels, width, height);
     * texture.mipContent = "normal";
     */
    get mipContent(): MipContent { return this.generatedContent; }
    set mipContent(value: MipContent) {
        if (value === "channels" || value === "normal") {
            if (this.generatedContent === value) return;
            this.generatedContent = value;
        } else {
            const cutoff = value?.alphaTest;
            if (!Number.isFinite(cutoff) || Math.fround(cutoff) <= 0 || cutoff > 1)
                throw new NovaError("NV-ASSET-0001", "mipContent expects channels, normal or {alphaTest} in (0, 1]");
            if (typeof this.generatedContent === "object" && this.generatedContent.alphaTest === cutoff) return;
            if (this.borrowed || this.format !== "rgba8" || this.mipLevels !== 1 || !this.generateMipmaps)
                throw new NovaError("NV-ASSET-0001", "cutout mips need one RGBA8 source level and generateMipmaps=true. Set loader.compress=false before load, then use compressTexture if needed");
            this.generatedContent = Object.freeze({ alphaTest: cutoff });
        }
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
        t.borrowed = this.borrowed;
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
