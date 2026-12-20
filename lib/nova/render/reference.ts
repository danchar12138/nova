import { BUILTIN_MATERIAL_DEFINES } from "./material-defines";
// The reference path tracer driver (PLAN 4.9, P7): builds the acceleration structures of the scene and accumulates samples with
// lib/shaders/nova/pathtrace.slang. Public API of nova: `renderer.mode = "reference"` selects it, `renderer.reference` configures it.
import { holdExit, renderConfig } from "../app";
import {
    BufferUsage, ComputePipeline, GpuBuffer, GpuSampler, GpuTexture, TextureUsage, createBuffer, createComputePipeline, createTexture, nativeService, rayTracingSupported,
} from "../gpu";
import type { MeshPhysicalMaterial } from "../scene/material";
import type { SceneAccel } from "./accel";
import { MAX_FOG_VOLUMES, type VolumetricFog } from "./fog";
import { FOG_VOLUME_FLOATS, packFogVolume } from "./fogpack";
import { NovaError } from "../errors";
import { packReferenceCameraMotion, type ReferenceCameraMotion, type ReferenceCameraExposure } from "./camera-motion";
import type { ReferenceAtmosphereInputs } from "./atmosphere";
import type { ReferenceEnvironmentInputs } from "./environment";

/** Scene-linear RGB radiance before exposure, tone mapping or binary16 display conversion.
 * Values use the scene's radiometric convention. Independent physical calibration remains a separate validation task.
 */
export interface ReferenceRadiance {
    /** Visibility is obtained from geometry and traced light paths. Baked material AO does not multiply this estimate. */
    visibility: "geometry";
    /** Normal-map scaling uses independently packed X and Y values. Unitless. */
    normalMapping: "independent-xy";
    /** Pixel dimensions. */
    width: number;
    height: number;
    /** Completed samples per pixel in this capture. */
    samples: number;
    /** First Monte Carlo sample index used by the captured estimate. */
    sampleOffset: number;
    /** Scattering limit used for the captured estimate. */
    maxBounces: number;
    /** Exposure-relative sample luminance clamp used for the estimate. A value of 0 disables it. */
    maxRadiance: number;
    /** Row-major, interleaved, scene-linear RGB values, with no alpha or row padding. */
    pixels: Float32Array;
    /** Applied camera trajectory settings, or null for the static or legacy camera. */
    cameraMotion: ReferenceCameraExposure | null;
}

function referenceOptions(): Record<string, unknown> {
    const options = renderConfig.extra.reference;
    if (options === undefined) return {};
    if (options === null || typeof options !== "object" || Array.isArray(options)) {
        throw new NovaError("NV-RENDER-0001", "render.reference must be an object");
    }
    return options as Record<string, unknown>;
}

/** GPU resources the path tracer reads (all owned by the renderer). */
export interface ReferenceInputs {
    frame: GpuBuffer;
    instances: GpuBuffer;
    materials: GpuBuffer;
    lights: GpuBuffer;
    env: GpuBuffer;
    dfg: GpuTexture;
    linearClamp: GpuSampler;
    /** Projection of `frame`. Defaults to perspective. Orthographic rays start on the reverse-Z near plane. */
    projection?: "perspective" | "orthographic";
    atmosphere?: ReferenceAtmosphereInputs;
    environment?: ReferenceEnvironmentInputs;
}

/** @internal Shared fog bindings for the offline camera and photon passes. */
export interface ReferenceFogInputs {
    data: GpuBuffer;
    key: string;
    height: boolean;
    scatters: boolean;
}

/**
 * Settings and state of the reference path tracer (`renderer.reference`).
 *
 * @example
 * renderer.mode = "reference";
 * renderer.reference.spp = 256;           // collect 256 samples per pixel
 * renderer.reference.maxBounces = 6;
 */
export class ReferenceTracer {
    /** Target samples per pixel (the engine's `spp=` option; 0 = accumulate for as long as the camera and scene stand still). */
    spp = renderConfig.spp;
    /** Index of the first sample (nova.json `render.sampleOffset`): another offset gives an independent estimate of the same image (convergence checks). */
    sampleOffset = (renderConfig.extra.sampleOffset as number | undefined) ?? 0;
    /** Samples per pixel added per frame; 0 adapts it to the GPU time (about 12 ms per frame interactively, 150 ms when `spp` is set). */
    samplesPerFrame = renderConfig.spf;
    /** Longest path: number of bounces after the camera ray. */
    maxBounces = (referenceOptions().maxBounces as number | undefined) ?? 8;
    /** Optional biased firefly suppression. A sample's post-exposure luminance is clamped to this value.
     * The default 0 disables it. `nova.json` may explicitly set `render.reference.maxRadiance`.
     * More samples cannot remove this clamp's bias. 1.0 corresponds to diffuse white after exposure.
     */
    maxRadiance = (referenceOptions().maxRadiance as number | undefined) ?? 0;
    /**
     * The absorbing dielectric enclosing the camera. Use the same material as the closed boundary;
     * `attenuationDistance` is in metres. Set to null when the camera is outside. A single medium is supported.
     * Direct-light segments inside this medium receive the same absorption. It displaces atmospheric air on these segments.
     * Connections across a refractive boundary still need specular paths or photons, and nested media remain unsupported.
     *
     * @example
     * const waterMaterial = new MeshPhysicalMaterial({ transmission: 1, attenuationColor: new Color(0.25, 0.65, 0.8), attenuationDistance: 1 });
     * renderer.reference.cameraMedium = waterMaterial;
     */
    cameraMedium: MeshPhysicalMaterial | null = null;
    /**
     * Share height fog and local boxes/ellipsoids with the game. Extinction (1/m) and linear RGB scattering
     * add where they overlap. The reference integrates real path lengths, independent of the realtime fog
     * grid, its near/far bounds, coverSky and lightExtinction toggles.
     *
     * @example
     * renderer.fog.enabled = true;
     * renderer.fog.density = 0.02;      // extinction at the base height, in 1/m
     * renderer.fog.heightFalloff = 0.1; // in 1/m above the base; below it density stays constant
     * renderer.fog.add(new FogVolume({ edge: 0, density: 0.15, size: [4, 2, 8] }));
     * renderer.reference.fog = renderer.fog;
     * // Solar caustics in scattering fog use camera paths; point and spot caustics in scattering fog are unsupported.
     */
    fog: VolumetricFog | null = null;
    /** Optional thin-lens camera basis, aperture radius, focus distance from the camera position, and centered shutter translation (lengths in metres). */
    cinemaLens: { right: [number, number, number, number]; up: [number, number, number, number]; travel: [number, number, number, number] } | null = null;
    /** Optional per-ray perspective camera trajectory, uniformly sampled over its shutter interval.
     * Lengths use world metres, time uses project seconds, and FOV uses degrees. Scene contents remain fixed. The initial cameraMedium must remain valid for the complete trajectory.
     * It overrides the static camera rays and legacy cinemaLens.travel. Thin-lens aperture and focus remain explicit.
     * @example
     * renderer.reference.cameraMotion = {
     *   shutterOpen: 0, shutterClose: 1, aspect: camera.aspect,
     *   keys: [
     *     { seconds: 0, position: [-1, 1, 4], target: [0, 1, 0], up: [0, 1, 0], fov: 45 },
     *     { seconds: 1, position: [1, 1, 4], target: [0, 1, 0], up: [0, 1, 0], fov: 40 },
     *   ],
     * };
     */
    cameraMotion: ReferenceCameraMotion | null = null;
    /** Samples per pixel accumulated for the current view. */
    samples = 0;

    private readonly pipelines = new Map<string, ComputePipeline>();
    private accum: GpuTexture | null = null;
    private accumSize = "";
    private lastKey = Number.NaN;
    private captureRevision = 0;
    private lastLens = "";
    private lastIntegrator = "";
    // Fog header, height profile, height albedo, then five float4 rows per local volume.
    private readonly fogData = new Float32Array(12 + MAX_FOG_VOLUMES * FOG_VOLUME_FLOATS);
    // Two scalar rows, three lens rows, then one row for the camera medium.
    private readonly dispatchData = new Float32Array(24);
    private readonly dispatchUints = new Uint32Array(this.dispatchData.buffer);
    private dispatchBuffer: GpuBuffer | null = null;
    private fogBuffer: GpuBuffer | null = null;
    private uploadedFog = "";
    private cameraMotionBuffer: GpuBuffer | null = null;
    private cameraMotionCapacity = 0;
    private uploadedMotion = "";
    private renderedCameraMotion: ReferenceCameraExposure | null = null;
    private spf = 1;
    private lastTimingFrame = 0;
    private gpuEma = 0;

    /** True once the `spp` budget is reached (never true while `spp` is 0). Not a test of variance or model accuracy. */
    get converged(): boolean {
        return this.spp > 0 && this.samples >= this.spp;
    }

    /** Read the accumulated scene-linear RGB mean directly from the float32 accumulator.
     * It excludes exposure, tone mapping and display encoding. It supports values above binary16's range.
     * Wait for this promise before rendering or disposing the tracer again. Concurrent changes reject the capture.
     * Accumulated sums still have float32 range and precision limits. No samples, nonfinite output or a changed
     * accumulator, or samples sanitized by the shader, rejects with NV-RENDER-0001. `maxRadiance` records any explicitly requested biased clamp.
     * @example
     * renderer.render(scene, camera);
     * const image = await renderer.reference.readRadiance();
     * console.log(image.width, image.height, image.samples, image.pixels[0]);
     */
    async readRadiance(): Promise<ReferenceRadiance> {
        const accumulation = this.accum, samples = this.samples, revision = this.captureRevision;
        if (!accumulation || samples <= 0) throw new NovaError("NV-RENDER-0001", "reference radiance needs completed samples");
        const settings = { sampleOffset: this.dispatchUints[4]!, maxBounces: this.dispatchUints[5]!, maxRadiance: this.dispatchData[6]!,
            cameraMotion: this.renderedCameraMotion ? { ...this.renderedCameraMotion } : null };
        const image = await accumulation.read();
        if (revision !== this.captureRevision || accumulation !== this.accum || samples !== this.samples) {
            throw new NovaError("NV-RENDER-0001", "reference accumulator changed during radiance readback. Await the capture before rendering again");
        }
        if (image.format !== "RGBA32_FLOAT") throw new NovaError("NV-RENDER-0001", "reference radiance needs a float32 accumulator");
        const view = new DataView(image.data), pixels = new Float32Array(image.width * image.height * 3);
        for (let y = 0; y < image.height; y++) for (let x = 0; x < image.width; x++) {
            const invalid = view.getFloat32(y * image.rowPitch + x * 16 + 12, true);
            if (!Number.isFinite(invalid) || invalid !== 0) {
                throw new NovaError("NV-RENDER-0001", "reference radiance contains samples with nonfinite path results and cannot be used as valid measurement evidence");
            }
        }
        for (let y = 0; y < image.height; y++) for (let x = 0; x < image.width; x++) for (let channel = 0; channel < 3; channel++) {
            const value = view.getFloat32(y * image.rowPitch + x * 16 + channel * 4, true) / samples;
            if (!Number.isFinite(value)) throw new NovaError("NV-RENDER-0001", "reference radiance contains a nonfinite accumulated value");
            pixels[(y * image.width + x) * 3 + channel] = value;
        }
        return { width: image.width, height: image.height, samples, visibility: "geometry", normalMapping: "independent-xy", ...settings, pixels };
    }

    private validateSettings(): void {
        const uint = (value: number) => Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
        if (![this.spp, this.sampleOffset, this.samplesPerFrame].every(uint) ||
            !uint(this.maxBounces) || this.maxBounces > Math.floor(0xfffffffe / 3) ||
            typeof this.maxRadiance !== "number" || !Number.isFinite(Math.fround(this.maxRadiance)) || this.maxRadiance < 0) {
            throw new NovaError("NV-RENDER-0001", "reference requires uint32 sample settings, non-negative finite float32 maxRadiance and a bounce limit whose three free steps cannot overflow uint32");
        }
        if (this.spp > 0 && this.sampleOffset + this.spp > 0x100000000) {
            throw new NovaError("NV-RENDER-0001", "reference sampleOffset + spp exceeds the uint32 sample sequence");
        }
    }

    /** Whether this GPU can run the tracer (DXR 1.1 ray queries). */
    static get supported(): boolean {
        return rayTracingSupported();
    }

    private packReferenceFog(): { packed: Float32Array; height: boolean; scatters: boolean } | null {
        const fog = this.fog;
        if (!fog?.enabled) return null;
        const volumes = fog.fogVolumes.filter((volume) => volume.enabled && volume.density !== 0);
        if (volumes.length === 0 && fog.density === 0) return null;
        const finite = (value: number) => Number.isFinite(Math.fround(value));
        if (![fog.anisotropy, fog.sunScale, fog.ambientScale].every(finite) ||
            Math.abs(Math.fround(fog.anisotropy)) >= 1 || fog.sunScale < 0 || fog.ambientScale < 0) {
            throw new NovaError("NV-RENDER-0001", "reference fog requires anisotropy in (-1, 1) and finite non-negative sun/ambient scales");
        }
        this.fogData.set([volumes.length, fog.anisotropy, fog.sunScale, fog.ambientScale]);
        if (fog.density !== 0) {
            if (![fog.density, fog.heightFalloff, fog.baseHeight, ...fog.albedo].every(finite) ||
                fog.density < 0 || fog.heightFalloff < 0 || fog.albedo.some((value) => value < 0 || value > 1)) {
                throw new NovaError("NV-RENDER-0001", "reference height fog requires a finite base height, non-negative extinction/falloff and albedo in 0..1");
            }
            this.fogData.set([fog.density, fog.heightFalloff, fog.baseHeight, 0, ...fog.albedo, 0], 4);
        } else {
            this.fogData.fill(0, 4, 12);
        }
        for (const [index, volume] of volumes.entries()) {
            if ((volume.shape !== "box" && volume.shape !== "ellipsoid") || volume.density < 0 || volume.edge < 0 || volume.edge > 1 ||
                ![...volume.position, ...volume.size, ...volume.color, volume.rotationY, volume.density, volume.edge].every(finite) ||
                volume.size.some((length) => length <= 0) || volume.color.some((value) => value < 0 || value > 1)) {
                throw new NovaError("NV-RENDER-0001", `reference fog volume ${index} requires a finite box or ellipsoid, positive size, non-negative density and albedo/edge in 0..1`);
            }
            packFogVolume(volume, this.fogData, 12 + FOG_VOLUME_FLOATS * index);
        }
        const packed = this.fogData.subarray(0, 12 + FOG_VOLUME_FLOATS * volumes.length);
        if (!packed.every(Number.isFinite)) throw new NovaError("NV-RENDER-0001", "reference fog transform overflows float32");
        const height = this.fogData[4]! > 0;
        const scatters = (height && fog.albedo.some((channel) => channel > 0)) ||
            volumes.some((volume) => volume.color.some((channel) => channel > 0));
        return { packed, height, scatters };
    }

    /** @internal Packs the same extinction parameters for camera and photon rays. */
    prepareFog(): ReferenceFogInputs | null {
        const fog = this.packReferenceFog();
        if (!fog) return null;
        const key = fog.packed.join(",");
        this.fogBuffer ??= createBuffer({ size: this.fogData.byteLength, stride: 16,
            usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova reference fog" });
        if (this.uploadedFog !== key) {
            this.uploadedFog = key;
            this.fogBuffer.write(fog.packed);
        }
        return { data: this.fogBuffer, key, height: fog.height, scatters: fog.scatters };
    }

    /**
     * Adds samples for this frame. `key` identifies everything that changes the image (camera, lights, scene): a different key restarts the
     * accumulation. `accel` is the up to date acceleration structure of the scene.
     */
    render(accel: SceneAccel, key: number, inputs: ReferenceInputs, output: GpuTexture, size: [number, number], frameIndex: number, detailDefines: string[] = []): void {
        this.validateSettings();
        if (!ReferenceTracer.supported) {
            throw new NovaError("NV-RENDER-0001", "renderer.mode = \"reference\" needs a GPU with DXR 1.1 ray queries; this one has none (use mode=raster)");
        }
        const motion = this.cameraMotion ? packReferenceCameraMotion(this.cameraMotion) : null;
        if (motion && inputs.projection === "orthographic") throw new NovaError("NV-RENDER-0001", "reference cameraMotion currently requires a perspective projection");
        if (motion) {
            if (!this.cameraMotionBuffer || this.cameraMotionCapacity < motion.data.byteLength) {
                this.cameraMotionBuffer?.dispose();
                this.cameraMotionCapacity = motion.data.byteLength;
                this.cameraMotionBuffer = createBuffer({ size: this.cameraMotionCapacity, stride: 16,
                    usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova reference camera motion" });
                this.uploadedMotion = "";
            }
            if (this.uploadedMotion !== motion.key) {
                this.cameraMotionBuffer.write(motion.data);
                this.uploadedMotion = motion.key;
            }
        }
        const lens = this.cinemaLens;
        const medium = this.cameraMedium;
        const defines = Array.from(new Set([...BUILTIN_MATERIAL_DEFINES, ...detailDefines, "NOVA_REFERENCE_RADIANCE_AUDIT", "NOVA_REFERENCE_MEDIUM_LIGHTS", "NOVA_REFERENCE_GEOMETRIC_VISIBILITY", "NOVA_REFERENCE_FINITE_LIGHTS"]));
        if (inputs.projection === "orthographic") defines.push("NOVA_REFERENCE_ORTHOGRAPHIC");
        if (inputs.atmosphere) defines.push("NOVA_REFERENCE_ATMOSPHERE");
        if (inputs.environment) defines.push("NOVA_REFERENCE_ENVIRONMENT");
        const fog = this.prepareFog();
        if (fog) {
            defines.push("NOVA_REFERENCE_FOG");
            if (fog.height) defines.push("NOVA_REFERENCE_HEIGHT_FOG");
        }
        if (lens) defines.push("NOVA_CINEMA_CAMERA");
        if (motion) defines.push("NOVA_REFERENCE_CAMERA_MOTION");
        if (medium) defines.push("NOVA_REFERENCE_CAMERA_MEDIUM");
        const attenuation = medium ? [medium.attenuationColor.r, medium.attenuationColor.g, medium.attenuationColor.b,
            Number.isFinite(medium.attenuationDistance) ? medium.attenuationDistance : 0] : [];
        const variant = defines.join("+");
        let pipeline = this.pipelines.get(variant);
        if (!pipeline) {
            pipeline = createComputePipeline({ file: "nova/pathtrace.slang", entry: "main", name: "nova path tracer",
                defines });
            this.pipelines.set(variant, pipeline);
        }
        const sizeKey = `${size[0]}x${size[1]}`;
        if (!this.accum || this.accumSize !== sizeKey) {
            this.accum?.dispose();
            this.accum = createTexture({ width: size[0], height: size[1], format: "rgba32float", usage: TextureUsage.Storage, name: "nova reference accumulation" });
            this.accumSize = sizeKey;
            this.lastKey = Number.NaN;
        }
        const lensKey = lens ? [lens.right, lens.up, lens.travel].join("/") : "";
        const integrator = `${variant}/${this.sampleOffset}/${this.maxBounces}/${this.maxRadiance}/${attenuation.join(",")}/${fog?.key ?? ""}/${inputs.atmosphere?.key ?? ""}/${inputs.environment?.key ?? ""}/${motion?.key ?? ""}/${motion?.exposure.shutterOpen ?? ""}/${motion?.exposure.shutterClose ?? ""}`;
        if (key !== this.lastKey || lensKey !== this.lastLens || integrator !== this.lastIntegrator) {
            this.lastKey = key;
            this.lastLens = lensKey;
            this.lastIntegrator = integrator;
            this.samples = 0;
            this.captureRevision++;
        }
        if (this.spp > 0 && this.samples >= this.spp) {
            holdExit(false);
            return;
        }
        let n = this.samplesPerFrame > 0 ? this.samplesPerFrame : this.adaptiveSamples(frameIndex);
        if (this.spp > 0) n = Math.min(n, this.spp - this.samples);
        n = Math.max(1, n);
        if (this.samples + n > 0xffffffff || this.sampleOffset + this.samples + n > 0x100000000) {
            throw new NovaError("NV-RENDER-0001", "reference accumulation would wrap the uint32 sample sequence");
        }
        this.dispatchBuffer ??= createBuffer({ size: this.dispatchData.byteLength, stride: this.dispatchData.byteLength,
            usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova reference dispatch" });
        this.dispatchUints.set([size[0], size[1], this.samples, n, this.sampleOffset, this.maxBounces]);
        this.dispatchData[6] = this.maxRadiance;
        if (lens) this.dispatchData.set([...lens.right, ...lens.up, ...lens.travel], 8);
        if (medium) this.dispatchData.set(attenuation, 20);
        this.dispatchBuffer.write(this.dispatchData);
        this.renderedCameraMotion = motion?.exposure ?? null;
        pipeline.dispatchThreads({
            frame: inputs.frame, instances: inputs.instances, materials: inputs.materials, lights: inputs.lights, env: inputs.env, dfg: inputs.dfg,
            linearClamp: inputs.linearClamp, accum: this.accum.uav, output: output.uav, tlas: accel.tlas, dispatchData: this.dispatchBuffer,
            ...(fog ? { fogData: fog.data } : {}),
            ...(motion ? { cameraMotion: this.cameraMotionBuffer! } : {}),
            ...(inputs.atmosphere ? { atmosphereData: inputs.atmosphere.data } : {}),
            ...(inputs.environment ? { referenceEnvironment: inputs.environment.source, environmentCdf: inputs.environment.cdf } : {}),
        }, [size[0], size[1]]);
        this.samples += n;
        this.captureRevision++;
        if (this.spp > 0) holdExit(true);
    }

    private adaptiveSamples(frameIndex: number): number {
        const budget = this.spp > 0 ? 150 : 12;
        if (frameIndex % 2 === 0) {
            const t = nativeService("gpu.timing", {});
            const frame = t.frame as number, ms = t.gpuMs as number;
            if (ms > 0 && frame !== this.lastTimingFrame) {
                this.lastTimingFrame = frame;
                this.gpuEma = this.gpuEma === 0 ? ms : this.gpuEma * 0.5 + ms * 0.5;
                const ratio = Math.min(2, Math.max(0.5, budget / this.gpuEma));
                this.spf = Math.min(4096, Math.max(1, Math.round(this.spf * ratio)));
            }
        }
        return this.spf;
    }

    dispose(): void {
        this.captureRevision++;
        this.samples = 0;
        this.lastKey = Number.NaN;
        this.spf = 1;
        this.lastTimingFrame = this.gpuEma = 0;
        for (const pipeline of this.pipelines.values()) pipeline.dispose();
        this.pipelines.clear();
        this.accum?.dispose();
        this.accum = null;
        this.dispatchBuffer?.dispose();
        this.dispatchBuffer = null;
        this.fogBuffer?.dispose();
        this.fogBuffer = null;
        this.uploadedFog = "";
        this.cameraMotionBuffer?.dispose();
        this.cameraMotionBuffer = null;
        this.uploadedMotion = "";
        this.renderedCameraMotion = null;
        holdExit(false);
    }
}
