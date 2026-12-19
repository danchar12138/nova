// Image-based lighting: turns an equirectangular HDR Texture into the prefiltered radiance levels and the irradiance map that
// shaders/nova/envlight.slang samples. Built once per texture (on the GPU, by shaders/nova/env.slang) and cached by texture id.
import {
    BufferUsage, ComputePipeline, GpuBuffer, GpuSampler, GpuTexture, TextureUsage, createBuffer, createComputePipeline, createSampler, createTexture,
} from "../gpu";
import { Texture } from "../scene/texture";

/**
 * Number of roughness levels; level i holds roughness i / (LEVELS - 1).
 *
 * @example
 * const roughness = level / (ENV_LEVELS - 1);   // roughness of prefiltered level `level`
 */
export const ENV_LEVELS = 8;
/**
 * Bytes of one EnvData element (shaders/nova/envlight.slang).
 *
 * @example
 * const data = new Float32Array(ENV_DATA_BYTES / 4);   // one EnvData element
 */
export const ENV_DATA_BYTES = 128;
const LEVEL_WIDTHS = [512, 256, 128, 128, 64, 64, 64, 64];
const IRRADIANCE_WIDTH = 64;

/** An environment ready for shading. */
export interface EnvironmentGpu {
    source: GpuTexture;
    levels: GpuTexture[];
    irradiance: GpuTexture;
    version: number;
    built: boolean;
    sourceWidth: number;
    sourceHeight: number;
    referenceCdf?: GpuBuffer;
    referenceCdfSize?: [number, number];
}

/** Resources for unbiased, high-resolution environment sampling in the offline reference integrator. */
export interface ReferenceEnvironmentInputs {
    source: GpuTexture;
    cdf: GpuBuffer;
    width: number;
    height: number;
    key: string;
}

const REFERENCE_ENV_MAX_WIDTH = 2048;
const REFERENCE_ENV_MAX_HEIGHT = 1024;

/** Converts texel data of any supported format to linear float rgba with a full box-filtered mip chain. */
function buildFloatMips(t: Texture): Float32Array[] {
    if (!t.data) throw new Error("environment texture has no data");
    let base: Float32Array;
    if (t.format === "rgba32f") {
        base = new Float32Array(t.data.buffer, t.data.byteOffset, t.width * t.height * 4);
    } else if (t.format === "rgba8") {
        const src = new Uint8Array(t.data.buffer, t.data.byteOffset, t.width * t.height * 4);
        base = new Float32Array(src.length);
        const decode = t.colorSpace === "srgb";
        for (let i = 0; i < src.length; i++) {
            const v = src[i] / 255;
            base[i] = i % 4 === 3 ? v : decode ? (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)) : v;
        }
    } else {
        throw new Error(`environment textures must be rgba32f or rgba8, got ${t.format}`);
    }
    const mips = [base];
    let w = t.width, h = t.height;
    while (w > 1 || h > 1) {
        const nw = Math.max(1, w >> 1), nh = Math.max(1, h >> 1);
        const src = mips[mips.length - 1];
        const dst = new Float32Array(nw * nh * 4);
        for (let y = 0; y < nh; y++) {
            const y0 = Math.min(h - 1, y * 2), y1 = Math.min(h - 1, y * 2 + 1);
            for (let x = 0; x < nw; x++) {
                const x0 = Math.min(w - 1, x * 2), x1 = Math.min(w - 1, x * 2 + 1);
                for (let c = 0; c < 4; c++) {
                    dst[(y * nw + x) * 4 + c] = (src[(y0 * w + x0) * 4 + c] + src[(y0 * w + x1) * 4 + c] + src[(y1 * w + x0) * 4 + c] + src[(y1 * w + x1) * 4 + c]) * 0.25;
                }
            }
        }
        mips.push(dst);
        w = nw; h = nh;
    }
    return mips;
}

/**
 * Owns the environment GPU resources of a Renderer.
 *
 * @example
 * const cache = new EnvironmentCache();
 * const env = cache.acquire(skyTexture);   // queues the prefilter of a new environment map
 * cache.build();                           // runs the queued passes
 */
export class EnvironmentCache {
    private readonly entries = new Map<number, EnvironmentGpu>();
    private readonly prefilter: ComputePipeline;
    private readonly irradiancePipeline: ComputePipeline;
    readonly sampler: GpuSampler;

    constructor() {
        this.prefilter = createComputePipeline({ file: "nova/env.slang", entry: "prefilter", name: "nova env prefilter" });
        this.irradiancePipeline = createComputePipeline({ file: "nova/env.slang", entry: "irradiance", name: "nova env irradiance" });
        this.sampler = createSampler({ filter: "linear", address: "repeat", name: "nova env sampler" });
    }

    /** The GPU resources for `texture` (created on first use, rebuilt when `texture.version` changes). Call `build` before shading. */
    acquire(texture: Texture): EnvironmentGpu | null {
        if (!texture.data) return null;
        let e = this.entries.get(texture.id);
        if (e && e.version === texture.version) return e;
        if (e) this.free(e);
        const mips = buildFloatMips(texture);
        const source = createTexture({
            width: texture.width, height: texture.height, format: "rgba32float", mipLevels: mips.length,
            usage: TextureUsage.Sampled | TextureUsage.CopyDst, name: `env source ${texture.name || texture.id}`,
        });
        mips.forEach((m, level) => {
            source.write(new Uint8Array(m.buffer, m.byteOffset, m.byteLength), { mip: level });
        });
        const make = (width: number, name: string): GpuTexture => createTexture({
            width, height: Math.max(1, width >> 1), format: "rgba16float", usage: TextureUsage.Sampled | TextureUsage.Storage, name,
        });
        e = {
            source, levels: LEVEL_WIDTHS.map((width, i) => make(width, `env level ${i}`)), irradiance: make(IRRADIANCE_WIDTH, "env irradiance"),
            version: texture.version, built: false, sourceWidth: texture.width, sourceHeight: texture.height,
        };
        this.entries.set(texture.id, e);
        return e;
    }

    /** Builds a compact solid-angle CDF on demand; ordinary raster/hybrid environments pay no sampling-table cost. */
    referenceSampling(texture: Texture): ReferenceEnvironmentInputs | null {
        const env = this.entries.get(texture.id);
        if (!env || env.version !== texture.version || !texture.data) return null;
        if (!env.referenceCdf) {
            if (texture.format !== "rgba32f" && texture.format !== "rgba8") return null;
            let pixels: Float32Array;
            if (texture.format === "rgba32f") {
                pixels = new Float32Array(texture.data.buffer, texture.data.byteOffset, texture.width * texture.height * 4);
            } else {
                const bytes = new Uint8Array(texture.data.buffer, texture.data.byteOffset, texture.width * texture.height * 4);
                pixels = new Float32Array(bytes.length);
                const decode = texture.colorSpace === "srgb";
                for (let i = 0; i < bytes.length; i++) {
                    const v = bytes[i]! / 255;
                    pixels[i] = i % 4 === 3 ? v : decode ? (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4) : v;
                }
            }
            const scale = Math.max(1, texture.width / REFERENCE_ENV_MAX_WIDTH, texture.height / REFERENCE_ENV_MAX_HEIGHT);
            const width = Math.max(1, Math.ceil(texture.width / scale));
            const height = Math.max(1, Math.ceil(texture.height / scale));
            const weights = new Float64Array(width * height);
            const pixelLuminance = (x: number, y: number): number => {
                const sx = (x % texture.width + texture.width) % texture.width;
                const sy = (y % texture.height + texture.height) % texture.height;
                const i = (sy * texture.width + sx) * 4;
                const lum = 0.2126 * pixels[i]! + 0.7152 * pixels[i + 1]! + 0.0722 * pixels[i + 2]!;
                return Number.isFinite(lum) ? lum : 0;
            };
            const sampleLuminance = (u: number, v: number): number => {
                const px = u * texture.width - 0.5, py = v * texture.height - 0.5;
                const x0 = Math.floor(px), y0 = Math.floor(py), tx = px - x0, ty = py - y0;
                const a = pixelLuminance(x0, y0) * (1 - tx) + pixelLuminance(x0 + 1, y0) * tx;
                const b = pixelLuminance(x0, y0 + 1) * (1 - tx) + pixelLuminance(x0 + 1, y0 + 1) * tx;
                const lum = a * (1 - ty) + b * ty;
                return Number.isFinite(lum) ? Math.max(0, lum) : 0;
            };
            for (let y = 0; y < height; y++) {
                const theta0 = Math.PI * y / height, theta1 = Math.PI * (y + 1) / height;
                const cellArea = (2 * Math.PI / width) * (Math.cos(theta0) - Math.cos(theta1));
                for (let x = 0; x < width; x++) {
                    let averageLuminance = 0;
                    for (let sy = 0; sy < 2; sy++) for (let sx = 0; sx < 2; sx++) {
                        averageLuminance += sampleLuminance((x + (sx + 0.5) / 2) / width, (y + (sy + 0.5) / 2) / height) * 0.25;
                    }
                    weights[y * width + x] = averageLuminance * cellArea;
                }
            }
            let total = weights.reduce((sum, value) => sum + value, 0);
            if (!(total > 0)) {
                for (let y = 0; y < height; y++) {
                    const theta0 = Math.PI * y / height, theta1 = Math.PI * (y + 1) / height;
                    const cellArea = (2 * Math.PI / width) * (Math.cos(theta0) - Math.cos(theta1));
                    for (let x = 0; x < width; x++) weights[y * width + x] = cellArea;
                }
                total = weights.reduce((sum, value) => sum + value, 0);
            }
            const floats = new Float32Array((height + 1) + height * (width + 1));
            let rowSum = 0;
            for (let y = 0; y < height; y++) {
                let rowWeight = 0;
                for (let x = 0; x < width; x++) rowWeight += weights[y * width + x]!;
                const rowStart = y === 0 ? 0 : floats[y]!;
                const rowP = rowWeight / total;
                let columnSum = 0;
                const columnOffset = height + 1 + y * (width + 1);
                for (let x = 0; x < width; x++) {
                    const p = rowWeight > 0 ? weights[y * width + x]! / rowWeight : 1 / width;
                    floats[columnOffset + x] = columnSum;
                    columnSum += p;
                }
                floats[columnOffset + width] = 1;
                rowSum += rowP;
                floats[y + 1] = y + 1 === height ? 1 : rowSum;
                if (rowP === 0 && rowStart > floats[y + 1]!) throw new Error("invalid environment CDF");
            }
            const cdf = createBuffer({ size: floats.byteLength, stride: 4, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: `reference environment CDF ${texture.name || texture.id}` });
            cdf.write(floats);
            env.referenceCdf = cdf;
            env.referenceCdfSize = [width, height];
        }
        return {
            source: env.source, cdf: env.referenceCdf, width: env.referenceCdfSize![0], height: env.referenceCdfSize![1],
            key: `${texture.id}/${texture.version}/${env.referenceCdfSize!.join("x")}`,
        };
    }

    /**
     * An environment whose equirectangular source is rendered by the GPU (the atmosphere's sky) instead of coming from a `Texture`. `key` names
     * it (use a negative number: texture ids are positive). The returned `source` (rgba16float, Storage and Sampled, one mip level) is for the
     * caller to fill with a compute pass; call {@link invalidate} after every change so the next `build` prefilters it again.
     */
    acquireGenerated(key: number, width: number, height: number): EnvironmentGpu {
        let e = this.entries.get(key);
        if (e && e.sourceWidth === width && e.sourceHeight === height) return e;
        if (e) this.free(e);
        const make = (w: number, name: string): GpuTexture => createTexture({
            width: w, height: Math.max(1, w >> 1), format: "rgba16float", usage: TextureUsage.Sampled | TextureUsage.Storage, name,
        });
        e = {
            source: createTexture({ width, height, format: "rgba16float", usage: TextureUsage.Sampled | TextureUsage.Storage, name: `env generated ${key}` }),
            levels: LEVEL_WIDTHS.map((w, i) => make(w, `env level ${i}`)), irradiance: make(IRRADIANCE_WIDTH, "env irradiance"),
            version: 0, built: false, sourceWidth: width, sourceHeight: height,
        };
        this.entries.set(key, e);
        return e;
    }

    /** Marks an environment as changed: the next `build` prefilters it again. */
    invalidate(e: EnvironmentGpu): void {
        e.built = false;
    }

    /** Runs the prefilter passes for every environment that was acquired but not built yet. */
    build(): void {
        for (const e of this.entries.values()) {
            if (e.built) continue;
            e.levels.forEach((level, i) => {
                this.prefilter.dispatchThreads({
                    source: e.source, samp: this.sampler, output: level.uav, outputSize: [level.width, level.height],
                    sourceSize: [e.sourceWidth, e.sourceHeight], roughness: i / (ENV_LEVELS - 1), sampleCount: i === 0 ? 1 : 96,
                }, [level.width, level.height]);
            });
            this.irradiancePipeline.dispatchThreads({
                source: e.source, samp: this.sampler, output: e.irradiance.uav, outputSize: [e.irradiance.width, e.irradiance.height],
                sourceSize: [e.sourceWidth, e.sourceHeight], roughness: 1, sampleCount: 256,
            }, [e.irradiance.width, e.irradiance.height]);
            e.built = true;
        }
    }

    /** Writes the EnvData element for `e` (or the empty one) into `out` (16 uint32 / float32 slots). */
    static pack(e: EnvironmentGpu | null, sampler: GpuSampler, intensity: number, rotation: number, out: Float32Array, outU: Uint32Array): void {
        out.fill(0);
        if (!e) return;
        e.levels.forEach((l, i) => { outU[i] = l.srvIndex; });
        outU[8] = e.irradiance.srvIndex;
        outU[9] = ENV_LEVELS;
        outU[10] = sampler.index;
        outU[11] = 1;
        out[12] = intensity;
        out[13] = rotation;
    }

    private free(e: EnvironmentGpu): void {
        e.source.dispose();
        e.referenceCdf?.dispose();
        e.irradiance.dispose();
        e.levels.forEach((l) => l.dispose());
    }

    dispose(): void {
        for (const e of this.entries.values()) this.free(e);
        this.entries.clear();
        this.prefilter.dispose();
        this.irradiancePipeline.dispose();
        this.sampler.dispose();
    }
}

/** Options of {@link createSkyTexture}. */
export interface SkyOptions {
    /** Direction toward the sun (need not be normalized). Default: afternoon sun. */
    sunDirection?: [number, number, number];
    /** Radiance of the sun disc glow, default 20. */
    sunIntensity?: number;
    zenith?: [number, number, number];
    horizon?: [number, number, number];
    ground?: [number, number, number];
    width?: number;
}

/**
 * A procedural equirectangular sky (rgba32f): a gradient from horizon to zenith, a ground color below the horizon and a sun glow.
 * Use it as `scene.environment` so scenes have image-based lighting without downloading an HDR image.
 */
export function createSkyTexture(options: SkyOptions = {}): Texture {
    const width = options.width ?? 256, height = width / 2;
    const sun = options.sunDirection ?? [0.5, 0.6, 0.4];
    const sl = Math.hypot(sun[0], sun[1], sun[2]);
    const sd = [sun[0] / sl, sun[1] / sl, sun[2] / sl];
    const zenith = options.zenith ?? [0.12, 0.28, 0.65];
    const horizon = options.horizon ?? [0.65, 0.75, 0.9];
    const ground = options.ground ?? [0.2, 0.19, 0.18];
    const sunIntensity = options.sunIntensity ?? 20;
    const data = new Float32Array(width * height * 4);
    for (let y = 0; y < height; y++) {
        const theta = ((y + 0.5) / height) * Math.PI;
        for (let x = 0; x < width; x++) {
            const phi = ((x + 0.5) / width - 0.5) * 2 * Math.PI;
            const dx = Math.sin(phi) * Math.sin(theta), dy = Math.cos(theta), dz = -Math.cos(phi) * Math.sin(theta);
            const o = (y * width + x) * 4;
            const t = Math.pow(Math.max(dy, 0), 0.5);
            const g = Math.min(1, Math.max(0, -dy * 4));
            const cosSun = dx * sd[0] + dy * sd[1] + dz * sd[2];
            const glow = sunIntensity * (Math.pow(Math.max(cosSun, 0), 400) + 0.03 * Math.pow(Math.max(cosSun, 0), 12));
            for (let c = 0; c < 3; c++) {
                const sky = horizon[c] + (zenith[c] - horizon[c]) * t;
                data[o + c] = sky * (1 - g) + ground[c] * g + (dy > 0 ? glow * (c === 2 ? 0.8 : 1) : 0);
            }
            data[o + 3] = 1;
        }
    }
    const texture = new Texture(data, width, height, "rgba32f");
    texture.mapping = "equirectangular";
    texture.name = "procedural sky";
    texture.generateMipmaps = false;
    texture.needsUpdate = true;
    return texture;
}
