// Physically based sky and aerial perspective, after Hillaire 2020, "A Scalable and Production Ready Sky and Atmosphere
// Rendering Technique": transmittance and multiple scattering LUTs (rebuilt when the settings change), a sky view LUT and an aerial perspective
// froxel volume (rebuilt every frame for the current camera and sun), Rayleigh + Mie + ozone. `renderer.atmosphere = new Atmosphere()` draws the
// sky where nothing is drawn, applies aerial perspective to the opaque scene in `renderer.effects`, and renders the sky into the environment map
// that lights the scene (re-rendered when the sun moves). Shaders: nova/atmosphere (shared code), atmo_lut, atmo_sky, atmo_aerial, atmo_apply, atmo_env.
import {
    BufferUsage, ComputePipeline, GpuBuffer, GpuSampler, GpuTexture, TextureUsage, createBuffer, createComputePipeline, createSampler, createTexture,
} from "../gpu";
import { Vector3 } from "../math";
import { NovaError } from "../errors";
import type { DirectionalLight } from "../scene/light";
import type { EnvironmentCache, EnvironmentGpu } from "./environment";
import { PostEffect, type PostContext } from "./post";

const DATA_FLOATS = 40;
const TRANSMITTANCE_SIZE: [number, number] = [256, 64];
const MULTISCATTER_SIZE = 32;
const SKYVIEW_SIZE: [number, number] = [192, 108];
const AERIAL_SIZE = 32;
const ENV_SIZE: [number, number] = [256, 128];
const DEG = Math.PI / 180;

/** @internal Shared settings as actually uploaded to the GPU, plus the reference accumulation key. */
export interface ReferenceAtmosphereInputs {
    data: GpuBuffer;
    key: string;
}

// Coefficients of the clear Earth atmosphere in 1/km at sea level (Hillaire 2020, Bruneton 2017).
const RAYLEIGH: readonly [number, number, number] = [5.802e-3, 13.558e-3, 33.1e-3];
const MIE_SCATTERING = 3.996e-3;
const MIE_ABSORPTION = 4.44e-3;
const OZONE: readonly [number, number, number] = [0.65e-3, 1.881e-3, 0.085e-3];

let nextId = 1;

/** Options of {@link Atmosphere.setTimeOfDay}. */
export interface TimeOfDayOptions {
    /** Geographic latitude in degrees (north positive). Default 45. */
    latitude?: number;
    /** Day of the year, 1 to 365 (80 = March equinox, 172 = June solstice). Default 172. */
    dayOfYear?: number;
    /** Rotation of the compass around +Y in degrees: where north points in the scene. By default north is -Z and east is +X. Default 0. */
    northAngle?: number;
}

/** What the renderer gives the atmosphere for drawing the sky. */
export type SkyInputs = {
    /** HDR scene color (rgba16float, Storage). */
    target: GpuTexture;
    /** `FrameData` buffer of the frame. */
    frame: GpuBuffer;
    /** Auto exposure state buffer. */
    exposure: GpuBuffer;
    /** Subsequent projections of the same sky and camera altitude can reuse the preceding drawSky lookup. */
    reuseSkyView?: boolean;
    /** Optional integrated volume from {@link VolumetricFog.hazeSource}. Samples the far slice on sky only. */
    skyFog?: GpuTexture;
    /** Size of the target, pixels. */
    size: readonly [number, number];
} & ({
    /** Draw into unoccupied pixels of a reversed depth image. */
    depth: GpuTexture;
    coverage?: never;
} | {
    /** Integrate uncovered projections from {@link CoverageSamples.bind} (zero first ID).
     * Supply one column-major inverse view-projection per shift as StructuredBuffer<float4x4> (stride 64).
     * Target must contain the opaque sum divided by total samples, including alpha, zero for sky. */
    coverage: { table: GpuBuffer; inverseViewProjections: GpuBuffer };
    depth?: never;
});

/**
 * Physically based atmosphere: solar scattering, sun disc, aerial perspective and sky lighting. Assign it with `renderer.atmosphere = atmosphere`.
 * Radiance is in the engine's scene units (diffuse white lit by an illuminance of E has radiance E / pi, before exposure). Lengths of the atmosphere are in kilometers, the scene is in meters.
 *
 * Project specifies solar direction and radiance. Assign with renderer.atmosphere.
 * @effect 太阳高度改变时，通过大气散射改变天空和地平线颜色。Sky and horizon colors respond to the elevation of the sun.
 * @example renderer.atmosphere = new Atmosphere();
 */
export class Atmosphere {
    /** Whether the sky, aerial perspective and sky lighting are active. */
    enabled = true;
    /** Direction toward the sun (unit vector, world space, +Y is up). Set it directly or through {@link setTimeOfDay} / {@link setSunElevation}. */
    readonly sunDirection = new Vector3(0.3, 0.8, 0.5).normalize();
    /** Illuminance of the sun above the atmosphere, scene units (lux-like; the ground receives this times the transmittance, about 80% at noon). */
    sunIntensity = 4.5;
    /** Angular diameter of the sun disc in radians (0.0093 is the real sun, 0.53 degrees). */
    sunAngularDiameter = 0.0093;
    /** Highest radiance the sun disc may show after exposure (keeps the half float image finite). */
    sunDiscLimit = 3000;
    /** A directional light that follows the sun: position, color and intensity are set every frame (see {@link applyTo}). */
    sun: DirectionalLight | null = null;
    /** Distance of the following light from its target, meters. */
    sunLightDistance = 100;
    /** External boundary radiance, linear RGB scene units. Zero by default. */
    nightSky: [number, number, number] = [0, 0, 0];

    /** Radius of the planet, kilometers. */
    planetRadius = 6360;
    /** Height of the atmosphere above the ground, kilometers. */
    atmosphereHeight = 100;
    /** Multiplier of the Rayleigh (air molecules) scattering: bluer, darker sky when larger. */
    rayleigh = 1;
    /** Multiplier of the Mie (haze) density: 1 is a clear day, 3 to 5 is hazy, 10 is smog. */
    turbidity = 1;
    /** Anisotropy of the Mie phase function (0 = isotropic, 0.8 = typical haze, forward scattering toward the sun). */
    mieAnisotropy = 0.8;
    /** Multiplier of the ozone absorption (it tints the sky at sunset). */
    ozone = 1;
    /** Scale height of the air density, kilometers. */
    rayleighScaleHeight = 8;
    /** Scale height of the haze density, kilometers. */
    mieScaleHeight = 1.2;
    /** Multiplier of the multiple scattering term (1 = physical). */
    multipleScattering = 1;
    /** Albedo of the ground (linear RGB); lights the lower hemisphere of the sky and the environment map. */
    groundAlbedo: [number, number, number] = [0.3, 0.3, 0.3];
    /** Height of the world's y = 0 plane above sea level, meters. */
    groundHeight = 0;

    /** Whether the aerial perspective (haze by distance) is applied to the opaque scene. */
    aerialPerspective = true;
    /** Exaggeration of the distances used for the aerial perspective (1 = physical: a scene of a few hundred meters shows almost none). */
    aerialScale = 1;
    /** Distance of the last aerial perspective slice, kilometers (before {@link aerialScale}); farther surfaces use the last slice. */
    aerialDistance = 64;
    /** Whether the sky lights the scene, replacing `scene.environment`. In `reference` this enables the explicit atmosphere, not an environment map. */
    lightScene = true;
    /** Sun movement in degrees that triggers a new render of the environment map (the lighting follows the sun in steps this small). */
    environmentUpdateAngle = 0.1;

    private readonly id = nextId++;
    private readonly data: GpuBuffer;
    private readonly store = new Float32Array(DATA_FLOATS);
    private readonly sampler: GpuSampler;
    private transmittance: GpuTexture | null = null;
    private multiScatter: GpuTexture | null = null;
    private skyView: GpuTexture | null = null;
    private aerialScatter: GpuTexture | null = null;
    private aerialTransmittance: GpuTexture | null = null;
    private envSource: GpuTexture | null = null;
    private pipelines = new Map<string, ComputePipeline>();
    private skyReady = false;
    private staticKey = "";
    private envKey = "";
    private readonly envSun = new Vector3(0, -1, 0);
    private aerialEffect: AerialPerspective | null = null;
    /** @internal Resolve the attached pass by identity, even when a project replaces it under the same name. */
    get aerialPass(): AerialPerspective | null { return this.aerialEffect; }
    private aerialFrame = -1;
    private disposed = false;

    constructor() {
        this.data = createBuffer({ size: DATA_FLOATS * 4, stride: DATA_FLOATS * 4, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova atmosphere" });
        this.sampler = createSampler({ filter: "linear", address: "clamp", name: "nova atmosphere sampler" });
    }

    // ---- sun position ----------------------------------------------------------------------------------------------------------

    /**
     * Puts the sun where it is at `hours` (local solar time, 12 = noon; fractions allowed) for a latitude and day of the year. The scene axes are
     * east = +X, north = -Z, up = +Y unless `northAngle` rotates them.
     *
     * @example
     * atmosphere.setTimeOfDay(18.5, { latitude: 52, dayOfYear: 172 });   // evening in a northern summer
     */
    setTimeOfDay(hours: number, options: TimeOfDayOptions = {}): this {
        const latitude = (options.latitude ?? 45) * DEG;
        const declination = 23.44 * DEG * Math.sin(2 * Math.PI * (284 + (options.dayOfYear ?? 172)) / 365);
        const hourAngle = (hours - 12) * 15 * DEG;
        const east = -Math.cos(declination) * Math.sin(hourAngle);
        const north = Math.sin(declination) * Math.cos(latitude) - Math.cos(declination) * Math.sin(latitude) * Math.cos(hourAngle);
        const up = Math.sin(latitude) * Math.sin(declination) + Math.cos(latitude) * Math.cos(declination) * Math.cos(hourAngle);
        const a = (options.northAngle ?? 0) * DEG;
        // North is -Z: rotate the (east, -north) ground vector by the compass angle around +Y.
        const x = east, z = -north;
        this.sunDirection.set(x * Math.cos(a) + z * Math.sin(a), up, -x * Math.sin(a) + z * Math.cos(a)).normalize();
        return this;
    }

    /**
     * Puts the sun at an elevation above the horizon and an azimuth measured clockwise from north (north is -Z, east is +X).
     *
     * @example
     * atmosphere.setSunElevation(5, 90);   // 5 degrees above the eastern horizon
     */
    setSunElevation(elevationDegrees: number, azimuthDegrees = 0): this {
        const e = elevationDegrees * DEG, az = azimuthDegrees * DEG;
        this.sunDirection.set(Math.sin(az) * Math.cos(e), Math.sin(e), -Math.cos(az) * Math.cos(e)).normalize();
        return this;
    }

    /** Elevation of the sun above the horizon in degrees (negative at night). */
    get sunElevation(): number {
        return Math.asin(Math.max(-1, Math.min(1, this.sunDirection.y))) / DEG;
    }

    /**
     * Illuminance the direct sunlight has at `altitude` meters above the world's y = 0 plane: the sun above the atmosphere times the
     * transmittance toward the sun (linear RGB, scene units). It turns orange at sunset and goes to zero when the sun sets.
     *
     * @example
     * const [r, g, b] = atmosphere.sunColor();   // illuminance of the sun on the ground
     */
    sunColor(altitude = 0): [number, number, number] {
        const altKm = Math.max((altitude + this.groundHeight) * 0.001, 0.0005);
        const t = this.transmittanceToTop(altKm, this.sunDirection.y);
        // The disc sets over about half a degree: fade the light out with it instead of cutting it off.
        const e = this.sunElevation, s = Math.min(1, Math.max(0, (e + 0.27) / 0.54));
        const fade = s * s * (3 - 2 * s);
        return [this.sunIntensity * t[0] * fade, this.sunIntensity * t[1] * fade, this.sunIntensity * t[2] * fade];
    }

    /**
     * Points a directional light at the sun and sets its color and intensity to the sunlight the ground receives ({@link sunColor}); the light's
     * `color` is the normalized hue and `intensity` the illuminance. Done every frame automatically for {@link sun}.
     *
     * @example
     * atmosphere.applyTo(sunLight, 100);   // the light sits 100 m from its target, toward the sun
     */
    applyTo(light: DirectionalLight, distance = this.sunLightDistance, altitude = 0): void {
        const target = light.target.getWorldPosition(new Vector3());
        const c = this.sunColor(altitude), direction = this.sunDirection;
        light.position.copy(target).addScaledVector(direction, distance);
        const m = Math.max(c[0], c[1], c[2]);
        if (m > 1e-6) light.color.setRGB(c[0] / m, c[1] / m, c[2] / m); else light.color.setRGB(1, 1, 1);
        light.intensity = m;
        light.updateMatrixWorld(true);
    }

    /** Called by the renderer at the start of each frame (moves the linked light). */
    beforeRender(): void {
        if (this.sun && this.enabled) this.applyTo(this.sun);
    }

    // CPU transmittance from altitude `altKm` along the direction with cosine `mu` to the zenith, to the top of the atmosphere (same model as the shader).
    private transmittanceToTop(altKm: number, mu: number): [number, number, number] {
        const bottom = this.planetRadius, top = bottom + this.atmosphereHeight, r = bottom + altKm;
        const sinHorizon2 = 1 - (bottom / r) * (bottom / r);
        if (mu < 0 && mu * mu > sinHorizon2) return [0, 0, 0];   // the ray runs into the planet
        const sinT = Math.sqrt(Math.max(1 - mu * mu, 0));
        const b = r * mu, c = r * r - top * top;
        const tMax = -b + Math.sqrt(Math.max(b * b - c, 0));
        const steps = 64;
        const dt = tMax / steps;
        const od = [0, 0, 0];
        for (let i = 0; i < steps; i++) {
            const t = (i + 0.5) * dt;
            const x = sinT * t, y = r + mu * t;
            const alt = Math.sqrt(x * x + y * y) - bottom;
            const dR = Math.exp(-alt / this.rayleighScaleHeight), dM = Math.exp(-alt / this.mieScaleHeight);
            const dO = Math.min(1, Math.max(0, alt < 25 ? alt / 15 - 2 / 3 : -alt / 15 + 8 / 3));
            for (let k = 0; k < 3; k++) {
                od[k] = od[k]! + (RAYLEIGH[k]! * this.rayleigh * dR + (MIE_SCATTERING + MIE_ABSORPTION) * this.turbidity * dM + OZONE[k]! * this.ozone * dO) * dt;
            }
        }
        return [Math.exp(-od[0]!), Math.exp(-od[1]!), Math.exp(-od[2]!)];
    }

    // ---- GPU --------------------------------------------------------------------------------------------------------------------

    private pipeline(file: string, entry: string): ComputePipeline {
        const key = `${file}:${entry}`;
        let p = this.pipelines.get(key);
        if (!p) {
            p = createComputePipeline({ file, entry, name: `nova ${file.replace("nova/", "").replace(".slang", "")} ${entry}` });
            this.pipelines.set(key, p);
        }
        return p;
    }

    private createTextures(): void {
        if (this.transmittance) return;
        const usage = TextureUsage.Storage | TextureUsage.Sampled;
        this.transmittance = createTexture({ width: TRANSMITTANCE_SIZE[0], height: TRANSMITTANCE_SIZE[1], format: "rgba16float", usage, name: "nova atmosphere transmittance" });
        this.multiScatter = createTexture({ width: MULTISCATTER_SIZE, height: MULTISCATTER_SIZE, format: "rgba16float", usage, name: "nova atmosphere multiscatter" });
        this.skyView = createTexture({ width: SKYVIEW_SIZE[0], height: SKYVIEW_SIZE[1], format: "rgba16float", usage, name: "nova atmosphere sky view" });
        this.aerialScatter = createTexture({ width: AERIAL_SIZE, height: AERIAL_SIZE, depth: AERIAL_SIZE, format: "rgba16float", usage, name: "nova atmosphere aerial scatter" });
        this.aerialTransmittance = createTexture({ width: AERIAL_SIZE, height: AERIAL_SIZE, depth: AERIAL_SIZE, format: "rgba16float", usage, name: "nova atmosphere aerial transmittance" });
    }

    /** Packs the settings into the GPU description. */
    private pack(): void {
        const f = this.store;
        const mie = MIE_SCATTERING * this.turbidity, mieAbs = MIE_ABSORPTION * this.turbidity;
        f.set([RAYLEIGH[0] * this.rayleigh, RAYLEIGH[1] * this.rayleigh, RAYLEIGH[2] * this.rayleigh, this.rayleighScaleHeight], 0);
        f.set([mie, mie, mie, this.mieScaleHeight], 4);
        f.set([mieAbs, mieAbs, mieAbs, this.mieAnisotropy], 8);
        f.set([OZONE[0] * this.ozone, OZONE[1] * this.ozone, OZONE[2] * this.ozone, 0], 12);
        f.set([this.groundAlbedo[0], this.groundAlbedo[1], this.groundAlbedo[2], this.multipleScattering], 16);
        f.set([this.planetRadius, this.planetRadius + this.atmosphereHeight, Math.max(this.aerialDistance, 0.01), this.groundHeight], 20);
        const s = this.sunDirection;
        f.set([s.x, s.y, s.z, Math.cos(this.sunAngularDiameter / 2)], 24);
        f.set([this.sunIntensity, this.sunIntensity, this.sunIntensity, this.sunDiscLimit], 28);
        f.set([this.nightSky[0], this.nightSky[1], this.nightSky[2], 0.001 * this.aerialScale], 32);
        f[36] = 2 * Math.sin(this.sunAngularDiameter / 4) ** 2;  // 1 - cos(radius), without cancellation for a small disc
        this.data.write(f);
        this.skyReady = false;
    }

    /** @internal Upload the same medium without allocating realtime sky or aerial LUTs. */
    packReference(): ReferenceAtmosphereInputs {
        const fail = (message: string): never => { throw new NovaError("NV-RENDER-0001", `reference atmosphere: ${message}`); };
        if (this.planetRadius <= 0 || this.atmosphereHeight <= 0 || this.rayleighScaleHeight <= 0 || this.mieScaleHeight <= 0 ||
            this.rayleigh < 0 || this.turbidity < 0 || this.ozone < 0 || this.sunIntensity < 0 ||
            this.groundAlbedo.some((v) => v < 0 || v > 1) || this.nightSky.some((v) => v < 0) ||
            Math.abs(this.mieAnisotropy) > 0.99 || this.sunAngularDiameter < 1e-4 || this.sunAngularDiameter > Math.PI ||
            Math.abs(this.sunDirection.lengthSq() - 1) > 1e-5) {
            fail("invalid radius, optical coefficients, sun direction/disc, phase anisotropy or boundary radiance");
        }
        this.pack();
        if (!this.store.every(Number.isFinite) || this.store[21]! <= this.store[20]! || !(this.store[3]! > 0 && this.store[7]! > 0)) {
            fail("parameters overflow float32 or the atmosphere has no representable height");
        }
        return { data: this.data, key: this.store.join(",") };
    }

    /** Key of the settings the transmittance and multiple scattering LUTs depend on. */
    private lutKey(): string {
        return [
            this.planetRadius, this.atmosphereHeight, this.rayleigh, this.turbidity, this.mieAnisotropy, this.ozone, this.rayleighScaleHeight,
            this.mieScaleHeight, this.multipleScattering, ...this.groundAlbedo,
        ].join(",");
    }

    /**
     * Uploads the settings, rebuilds the settings dependent LUTs when needed and returns the environment map rendered from the sky (null when
     * {@link lightScene} is off). Called by the renderer once per frame before the frame constants are built. `observerHeight` is the camera
     * height in meters.
     */
    update(cache: EnvironmentCache, observerHeight: number): EnvironmentGpu | null {
        this.aerialFrame = -1;
        this.createTextures();
        this.pack();
        const key = this.lutKey();
        let rebuilt = false;
        if (key !== this.staticKey) {
            this.pipeline("nova/atmo_lut.slang", "transmittance").dispatchThreads({
                atm: this.data, output: this.transmittance!.uav, samp: this.sampler, size: TRANSMITTANCE_SIZE,
            }, TRANSMITTANCE_SIZE);
            this.pipeline("nova/atmo_lut.slang", "multiscatter").dispatchThreads({
                atm: this.data, output: this.multiScatter!.uav, lutT: this.transmittance, samp: this.sampler, size: [MULTISCATTER_SIZE, MULTISCATTER_SIZE],
            }, [MULTISCATTER_SIZE, MULTISCATTER_SIZE]);
            this.staticKey = key;
            rebuilt = true;
        }
        if (!this.lightScene) return null;
        const bucket = Math.round(Math.max(observerHeight, 0) / 100);
        const envKey = `${key}|${this.sunIntensity}|${this.nightSky.join(",")}|${bucket}|${this.groundHeight}`;
        const entry = cache.acquireGenerated(-this.id, ENV_SIZE[0], ENV_SIZE[1]);
        const moved = Math.acos(Math.min(1, Math.max(-1, entry.source === this.envSource ? this.envSun.dot(this.sunDirection) : -1))) / DEG;
        if (entry.source !== this.envSource || envKey !== this.envKey || moved > this.environmentUpdateAngle || rebuilt) {
            this.pipeline("nova/atmo_env.slang", "main").dispatchThreads({
                atm: this.data, output: entry.source.uav, lutT: this.transmittance, lutMs: this.multiScatter, samp: this.sampler, size: ENV_SIZE,
                observerHeight: bucket * 100,
            }, ENV_SIZE);
            cache.invalidate(entry);
            this.envSource = entry.source;
            this.envKey = envKey;
            this.envSun.copy(this.sunDirection);
        }
        return entry;
    }

    /** Draws the sky into `inputs.target` where nothing was drawn (after the resolve pass, before transparent objects). */
    drawSky(inputs: SkyInputs): void {
        if (!this.enabled || !this.transmittance) return;
        const { coverage, depth, skyFog } = inputs;
        if (skyFog !== undefined && (!(skyFog instanceof GpuTexture) || skyFog.depth < 2 || skyFog.arrayLayers !== 1 || skyFog.disposed || skyFog.format !== "rgba16float" || !(skyFog.usage & TextureUsage.Sampled)))
            throw new NovaError("NV-RENDER-0001", "skyFog needs a sampled rgba16float fog volume");
        if (!!coverage === !!depth) throw new NovaError("NV-RENDER-0001", "drawSky needs exactly one of reversed depth or coverage");
        if (coverage && (!coverage.table || coverage.table.stride !== 16 || coverage.table.size > 32*16 ||
            !coverage.inverseViewProjections || coverage.inverseViewProjections.stride !== 64 || coverage.inverseViewProjections.size < coverage.table.size*4))
            throw new NovaError("NV-RENDER-0001", "drawSky needs a coverage table and one inverse view-projection per sample");
        if (!inputs.reuseSkyView || !this.skyReady) this.pipeline("nova/atmo_lut.slang", "skyview").dispatchThreads({
            atm: this.data, frame: inputs.frame, output: this.skyView!.uav, lutT: this.transmittance, lutMs: this.multiScatter, samp: this.sampler, size: SKYVIEW_SIZE,
        }, SKYVIEW_SIZE);
        this.skyReady = true;
        this.pipeline("nova/atmo_sky.slang", coverage ? "integrate" : "main").dispatchThreads({
            ...(coverage ?? { depth }), ...(skyFog ? { skyFog } : {}), fogSlices: skyFog?.depth ?? 0,
            atm: this.data, frame: inputs.frame, output: inputs.target.uav, lutT: this.transmittance, skyView: this.skyView,
            exposureState: inputs.exposure, samp: this.sampler, size: [inputs.size[0], inputs.size[1]],
        }, [inputs.size[0], inputs.size[1]]);
    }

    /** Builds the aerial perspective volume for the camera of the frame and applies it to `input`, returning the new image. */
    applyAerialPerspective(ctx: PostContext, input: GpuTexture): GpuTexture {
        this.buildAerialPerspective(ctx);
        return this.compositeAerialPerspective(ctx, input);
    }

    /** Build without applying. Use {@link Atmosphere.hazeSource} for independent surface shading
     * or {@link Atmosphere.compositeAerialPerspective} on additional projections of this view. */
    buildAerialPerspective(ctx: PostContext): void {
        if (!this.enabled || !this.aerialPerspective || !this.transmittance || !ctx.perspective) return;
        this.pipeline("nova/atmo_aerial.slang", "main").dispatchThreads({
            atm: this.data, frame: ctx.frameBuffer, scatterOut: this.aerialScatter!.uav, transOut: this.aerialTransmittance!.uav,
            lutT: this.transmittance, lutMs: this.multiScatter, samp: this.sampler, focal: [ctx.focal[0], ctx.focal[1]],
        }, [AERIAL_SIZE, AERIAL_SIZE]);
        this.aerialFrame = ctx.frame;
    }

    /** Apply an already built aerial volume to another depth projection of the same view.
     * Call {@link Atmosphere.applyAerialPerspective} first for each new view. */
    compositeAerialPerspective(ctx: PostContext, input: GpuTexture): GpuTexture {
        if (!this.enabled || !this.aerialPerspective || !this.transmittance || !ctx.perspective) return input;
        if (this.aerialFrame !== ctx.frame)
            throw new NovaError("NV-RENDER-0001", "call Atmosphere.applyAerialPerspective for this view before reusing the aerial volume");
        const output = ctx.acquire(input.width, input.height);
        this.pipeline("nova/atmo_apply.slang", "main").dispatchThreads({
            frame: ctx.frameBuffer, linearDepth: ctx.linearDepth(), input, output: output.uav, scatter: this.aerialScatter, trans: this.aerialTransmittance,
            exposureState: ctx.exposure, samp: this.sampler, focal: [ctx.focal[0], ctx.focal[1]], kmPerMeter: 0.001 * this.aerialScale,
            maxKm: Math.max(this.aerialDistance, 0.01), size: [input.width, input.height],
        }, [input.width, input.height]);
        return output;
    }

    /**
     * The aerial perspective volumes of the last frame the effect ran, for the forward pass (it applies them to blended surfaces at their own
     * depth). Null while the effect is off or has not run yet.
     */
    hazeSource(): { scatter: GpuTexture; transmittance: GpuTexture; kmPerMeter: number; maxKm: number } | null {
        if (!this.enabled || !this.aerialPerspective || this.aerialFrame < 0 || this.aerialEffect?.enabled === false || !this.aerialScatter || !this.aerialTransmittance) return null;
        return { scatter: this.aerialScatter, transmittance: this.aerialTransmittance, kmPerMeter: 0.001 * this.aerialScale, maxKm: Math.max(this.aerialDistance, 0.01) };
    }

    /** Adds (or removes, with null) the aerial perspective pass of this atmosphere to a post stack; before the effect named `before` if given. */
    attach(stack: { add(effect: PostEffect, before?: string): unknown; remove(name: string): boolean } | null, before?: string): void {
        if (this.aerialEffect) {
            this.aerialEffect = null;
        }
        if (stack) {
            this.aerialEffect = new AerialPerspective(this);
            stack.add(this.aerialEffect, before);
        }
    }

    /** Frees the GPU objects. */
    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        for (const t of [this.transmittance, this.multiScatter, this.skyView, this.aerialScatter, this.aerialTransmittance]) t?.dispose();
        this.data.dispose();
        this.sampler.dispose();
        for (const p of this.pipelines.values()) p.dispose();
        this.pipelines.clear();
    }
}

/**
 * The post effect that applies the aerial perspective of an {@link Atmosphere} (named "aerial-perspective" in `renderer.effects`).
 *
 * @example
 * renderer.atmosphere = new Atmosphere();                         // adds the effect to `renderer.effects`
 * const haze = renderer.effects.get("aerial-perspective");
 * if (haze) haze.enabled = false;
 */
export class AerialPerspective extends PostEffect {
    readonly name = "aerial-perspective";

    constructor(private readonly atmosphere: Atmosphere) {
        super();
    }

    apply(ctx: PostContext, input: GpuTexture): GpuTexture {
        return this.atmosphere.applyAerialPerspective(ctx, input);
    }

    /** Reuse the current view's volume at the new projection depth. */
    applyAdditionalSample(ctx: PostContext, input: GpuTexture): GpuTexture {
        return this.atmosphere.compositeAerialPerspective(ctx, input);
    }
}
