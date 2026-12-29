import { frameProjection, packLights, packView, projectFrame } from "./frame";
import { CutoutCache } from "./cutout";
import { collectVisible } from "./prepared-scene";
import { controlsOwner, publishFrame, registerControls, releaseControls, withdrawFrame } from "./observation";
import { DynamicResolution, VideoMemoryMonitor } from "./budgets";
import { applyRenderSettings } from "./settings";
import { raySampleLimitRule, reflectionSampleRule, settingError } from "./setting-rules";
import { BUILTIN_MATERIAL_DEFINES } from "./material-defines";
// The built-in raster renderer: visibility buffer -> material resolve -> HDR -> tone mapping -> present.
// Everything here is public API of nova: the passes are ordinary RenderGraph passes and the shaders live in shaders/nova.
import {
    AreaDownsample, BufferUsage, ComputePipeline, GpuBuffer, GpuSampler, GpuTexture, GraphicsPipeline, TextureUsage, createBuffer, createComputePipeline,
    createGraphicsPipeline, createSampler, createTexture, nativePass, nativeService,
    UiComposite,
} from "../gpu";
import { RenderGraph } from "../graph";
import { Frustum, Matrix4, Vector2, Vector3, Vector4 } from "../math";
import { NovaError } from "../errors";
import type { PoseChannels, SkinnedMesh } from "../anim";
import type { Camera } from "../scene/camera";
import { DirectionalLight } from "../scene/light";
import { LeafMaterial, Material, MeshBasicMaterial, MeshPhysicalMaterial, MeshStandardMaterial, OpenPBRMaterial, SlangMaterial } from "../scene/material";
import { geometryLayoutVersion, type BufferGeometry } from "../scene/geometry";
import { auditGeometry, geometrySource, type GeometryAudit } from "../scene/geometry-audit";
import { InstanceOrder } from "../scene/instance-order";
import { InstancedMesh, Mesh } from "../scene/mesh";
import { Scene } from "../scene/object3d";
import { display, onDisplayResize, onFrame, renderConfig, time } from "../app";
import { ENV_DATA_BYTES, EnvironmentCache, type ReferenceEnvironmentInputs } from "./environment";
import { RadianceCache } from "./radiance_cache";
import { Caustics, type CausticLight } from "./caustics";
import { RestirGi } from "./restirgi";
import { SubsurfaceScattering } from "./sss";
import { HairTracing } from "./hairtrace";
import { VirtualGeometrySystem } from "./vgeo";
import { HybridTargets } from "./hybrid";
import { PtAccumulator, PtSettings } from "./pt";
import { RestirDI, type EmissiveMaterial, type RestirSettings } from "./restir";
import { DepthRaster, DirectionalShadowMaps, fitSun, type ShadowCascade, type ShadowPass } from "./shadows";
import { ReferenceTracer } from "./reference";
import { inspectMaterialSupport, inspectSceneMaterials, type SceneMaterialSupport } from "./material-support";
import { SceneAccel, type ReferenceMesh } from "./accel";
import { GlobalIllumination } from "./ddgi";
import { DecalSystem } from "./decals";
import { RefractionSource } from "./refraction";
import { ScreenSpaceReflections } from "./ssr";
import { AmbientOcclusion } from "./ao";
import { Atmosphere, type ReferenceAtmosphereInputs } from "./atmosphere";
import { VolumetricFog } from "./fog";
import { PostResources, PostStack, type PhysicalCameraSettings, type PostContext, type PostEffect } from "./post";
import { RenderTargetSet } from "./targets";
import { TemporalHistoryState } from "./temporal-history";
import { ForwardHaze } from "./haze";
import { LightGrid, MAX_CULLED_LIGHTS, type LightCullingMode } from "./lights";
import { installDefaultPostEffects } from "./post/index";
import { SpatialResolve, CoverageSamples, checkShifts, type ProjectionShifts } from "./spatial";
import { checkTemporalBlend, checkTemporalJitter, DEFAULT_TEMPORAL_BLEND, TemporalResolve } from "./temporal";
import { checkMetering, HistogramExposure } from "./exposure";
import { VirtualTextureSystem } from "./vtex";
import { bindParams, type ParamBinding } from "../debug";
import { PerspectiveCamera } from "../scene/camera";
import {
    growBuffer, worldSphere, FRAME_DATA_FLOATS, type GpuGeometry, type VertexSelection, GpuSceneResources, INSTANCE_FLOATS, LIGHT_FLOATS, MATERIAL_FLAGS, MATERIAL_FLOATS, MATERIAL_PER_SAMPLE, MATERIAL_SPECULAR_AA, isRefractive, packInstance,
} from "./gpuscene";

/** Pass through exposed scene colour (SDR clamps to [0,1]). */
export const NoToneMapping = 0;
/** Linear mapping, equivalent to NoToneMapping. */
export const LinearToneMapping = 1;
/** Per-channel Reinhard curve, x / (1 + x). */
export const ReinhardToneMapping = 2;
/** Optimized filmic curve with a 0.004 linear toe. */
export const CineonToneMapping = 3;
/** ACES Hill fit. */
export const ACESFilmicToneMapping = 4;
/** AgX output transform. */
export const AgXToneMapping = 6;
/** Khronos PBR Neutral. */
export const NeutralToneMapping = 7;
/** ACES 2 style JMh transform (default); HDR extends the shoulder toward display peak. */
export const ACES2ToneMapping = 8;
function checkedNits(name: string, value: unknown, min: number, max: number): number {
    if (typeof value !== "number" || !(value >= min && value <= max)) {
        throw new NovaError("NV-RENDER-0001", `${name} must be ${min}..${max} nits`);
    }
    return value;
}
// Keep the shader codes in sync with nova/tonemap.slang. No unknown value maps to a default.
const TONES = [
    ["none", NoToneMapping, 0], ["linear", LinearToneMapping, 0], ["aces", ACESFilmicToneMapping, 1],
    ["agx", AgXToneMapping, 2], ["neutral", NeutralToneMapping, 3], ["aces2", ACES2ToneMapping, 4],
    ["reinhard", ReinhardToneMapping, 5], ["cineon", CineonToneMapping, 6],
] as const;
/** Supported constants for Renderer.toneMapping. */
export type ToneMapping = typeof TONES[number][1];
function tone(value: unknown) {
    const name = typeof value === "string" ? value.toLowerCase() : value;
    const op = TONES.find(([k, id]) => name === k || name === id);
    if (!op) throw new NovaError("NV-RENDER-0001", `toneMapping: expected ${TONES.map(t => t[0]).join(", ")}, got ${String(value)}`);
    return op;
}

/** Instance flag (render-side only): casts a shadow but is not in the ray tracing structure (`Mesh.traced = false`); the shadow maps of the ray traced sun only draw these. */
const INSTANCE_UNTRACED_CASTER = 128;
/** Instance flag (render-side only): casts a shadow, is not traced, but a ray proxy stands in for it in the ray traced sun (`Mesh.shadowFromProxy`): the supplement leaves it out. */
const INSTANCE_PROXIED_CASTER = 256;

// Camera surface features. Trace bits are also the flags consumed by nova/resolve.slang.
const COVERAGE_HAZE = 0x40000000;
// MaterialData.flags 16..25 hold UV channels. Bit 12 enables count minus one in 26..31.
// Keep these view-local fields in the same sparse update as MATERIAL_PER_SAMPLE.
const MATERIAL_REFLECTION_OVERRIDE = 1 << 12;
const MATERIAL_VIEW_MASK = MATERIAL_PER_SAMPLE | MATERIAL_REFLECTION_OVERRIDE | (63 << 26);
const TRACE_HAIR = 512, TRACE_SKIN_EYE = 4096, SCREEN_SSS = 256, CAMERA_GLASS = 1, CAMERA_MIRROR = 2, CAMERA_MIRROR_LAYER = 4;
function cameraFeatures(m: Material, paths: number): number {
    let mask = isRefractive(m) ? CAMERA_GLASS : 0;
    if (m instanceof MeshStandardMaterial && m.metalness > .95 && (m.roughness <= .04 || m.roughnessMap)) mask |= CAMERA_MIRROR;
    if (m instanceof OpenPBRMaterial && m.baseMetalness > .95 && (m.specularRoughness <= .04 || m.specularRoughnessMap || m.metalRoughnessMap)) mask |= CAMERA_MIRROR;
    if (m instanceof OpenPBRMaterial) {
        if (m.shadingModel === "hair") mask |= TRACE_HAIR;
        if (m.shadingModel === "eye" || m.shadingModel === "skin") mask |= TRACE_SKIN_EYE;
        if (m.shadingModel === "skin" && m.subsurfaceWeight > 0) mask |= SCREEN_SSS;
    }
    if ((mask & CAMERA_MIRROR) && paths > 1) mask |= CAMERA_MIRROR_LAYER;
    return mask;
}

const NEUTRAL_EXPOSURE = new Float32Array([1, 1, 1, 1]);
const DEBUG_VIEWS = ["", "normal", "albedo", "material", "position", "uv", "instance", "triangle", "geometric-normal", "gi", "gi-coverage", "ao", "emission", "depth", "motion", "decals", "roughness", "metalness", "occlusion", "opacity"];
const LOOK_DATA_VIEWS = ["look-depth-ao", "look-instance", "look-material"];

/** The upscaler that turns the render-resolution frame into the output image: DLSS (NVIDIA RTX), FSR (any GPU), the engine's own TAA, or none. */
export type Upscaler = "dlss" | "fsr" | "taa" | "off";
/** Quality preset of the upscaler: `dlaa` renders at the output resolution; the others render at a fraction of it (see {@link Renderer.renderScale}). */
export type UpscalerQuality = "dlaa" | "quality" | "balanced" | "performance" | "ultra";

/** Fraction of the output resolution each FSR quality preset renders at (FSR 3.1 ratios); DLSS reports its own through the driver. */
const FSR_SCALE: Record<UpscalerQuality, number> = { dlaa: 1, quality: 1 / 1.5, balanced: 1 / 1.7, performance: 1 / 2, ultra: 1 / 3 };

const rendererKeys = { width: true, height: true, followDisplay: true, quality: true, upscaler: true, present: true, controls: true } satisfies Record<keyof RendererOptions, true>;

function checkOutputSize(width: number, height: number): void {
    if (![width, height].every(v => Number.isInteger(v) && v >= 1 && v <= 16384)) {
        throw new NovaError("NV-RENDER-0001", `Renderer needs integer output dimensions in 1..16384 pixels, got ${width} x ${height}`);
    }
}

/** Constructor options of {@link Renderer}. */
export interface RendererOptions {
    /**
     * Upscaler to use. The engine decides what is available at startup (`upscaler=` / nova.json "render", see {@link renderConfig});
     * use that backend or explicitly choose "taa" or "off". Unavailable requests throw NV-UPSCALE-0003.
     */
    upscaler?: Upscaler;
    /** Quality preset when an upscaler runs. Default: `renderConfig.quality`. */
    quality?: UpscalerQuality;
    /** Follow display pixels before frame input. Defaults on for presenting renderers without explicit dimensions.
     * Explicit resize() takes over. Set false to keep the initial size. Cannot combine true with width or height. */
    followDisplay?: boolean;
    /** Initial output size in pixels (integers in 1..16384). Supplying either dimension gives the project control. */
    width?: number;
    height?: number;
    /**
     * Show the finished image in the window (default true). Pass false to add your own passes after the renderer: render the scene, run a
     * RenderGraph that reads `outputTexture`, `hdrOutputTexture` or `sceneColor` and present its result yourself.
     */
    present?: boolean;
    /** First participating renderer exposes live render.* parameters to ctl. Set false to own the namespace or skip registration. */
    controls?: boolean;
}

/**
 * Raster visibility ("raster"), raster with ray tracing ("hybrid" or "pt"), or the accumulating camera path tracer
 * ("reference"). All but raster require DXR 1.1. The reference estimates scene-linear radiance under the implemented
 * model, not a guarantee of physical accuracy. `mode=` on the command line selects the startup mode.
 */
export type RenderMode = "raster" | "hybrid" | "pt" | "reference";

// Called only after the graph has recorded all passes. An idle table can retain its targets for one frame.
function shadowSnapshot(table: DirectionalShadowMaps, passes: readonly ShadowPass[], supplement = false) {
    const depthBytes = table.ownedDepthBytes;
    if (!depthBytes) return null;
    const cascades = passes.map(p => Object.freeze({
        rotationRadians: p.rotation ?? null, size: p.size, farMeters: Math.fround(p.far), blendStartMeters: Math.fround(p.blendStart),
        texelMeters: Math.fround(p.texelWorld), depthRangeMeters: Math.fround(p.depthRange),
    }));
    return Object.freeze({ role: !passes.length ? "idle" : supplement ? "untraced" : "full",
        depthBytes, receiverSettings: table.receiverSettings, cascades: Object.freeze(cascades) } as const);
}

interface CoverageLayers {
    color: GpuTexture[];
    depth: GpuTexture[];
    motion: GpuTexture[];
    table: GpuBuffer;
}

/** Per-frame statistics, like Three.js `renderer.info.render`. */
export interface RendererInfo {
    frame: number;
    /** Logical instance draws before culling (实例数量), counted once across spatial samples. For recorded draw commands see ctl perf.get display.output.last.draws. */
    drawCalls: number;
    triangles: number;
    instances: number;
    culled: number;
    lights: number;
    materials: number;
}

/** Fields submitted by {@link Renderer.graphicsSnapshot}, derived from the same per-render measurements. */
export interface GraphicsSnapshot extends ReturnType<Renderer["collectGraphics"]> {}

/** Number of instance records uploaded together when part of the instance array changed. */
const INSTANCE_CHUNK = 32;
/** Top bit of the forward draw's instance index: the draw is a blended one that applies fog and aerial perspective itself (nova/forward `kHazeFlag`). */
const HAZE_FLAG = 0x80000000;

/** Submitted opaque visibility result from {@link Renderer.inspectPixel}. A slot may change on a refill.
 * Match (objectId, instanceKey) across frames. Triangle is local to the geometry or virtual cluster. */
export interface PixelInspection {
    frame: number;
    kind: "empty" | "mesh" | "virtual";
    objectId?: number;
    materialId?: number;
    geometryId?: number;
    instance?: number;
    instanceKey?: number;
    triangle?: number;
    start?: number;
    count?: number;
    /** Virtual mesh index in the container, independent of draw order. */
    meshIndex?: number;
    cluster?: number;
    /** Raw virtual visibility word, specific to this frame. */
    tag?: number;
}

/** Where a mesh's instances live in the packed instance array and what was true about it when they were packed. */
interface MeshSlot {
    start: number;
    count: number;
    /** `mesh.worldVersion` at the last packing; a different value means the transform changed. */
    version: number;
    /** True while the last packing still described a movement (the next frame must pack it again with prev = current). */
    moving: boolean;
    geo: GpuGeometry;
    rayGeo: GpuGeometry | null;
    forward: boolean;
    /** The mesh's material needs no per-ray alpha decision (not transparent, no alpha test). */
    opaque: boolean;
    /** `mesh.castShadow` when packed. */
    caster: boolean;
    traced: boolean;
    /** `mesh.rayCullBack` when packed. */
    cullBack: boolean;
    materialIndex: number;
    flags: number;
    sphereCenter: { x: number; y: number; z: number };
    sphereRadius: number;
    /** Actual draw identity and last world matrix. Mesh.geometry may have been replaced since the last draw. */
    meshId: number;
    geometryId: number;
    materialId: number;
    /** Source geometry stream revision observed by this slot. Stream edits keep the layout revision stable. */
    geometryVersion: number;
    positionRevision?: number;
    /** Layout revision at the last full pack. */
    geometryLayout: number;
    instances?: { version: number; world: Float32Array; moving: number[]; order?: InstanceOrder };
    prev: number[];
    parentIdentity: boolean;
}

/** Draws a Scene as seen by a Camera into an image that is presented in the window. */
export class Renderer {
    private outputWidth: number;
    private outputHeight: number;
    private internalWidth!: number;
    private internalHeight!: number;
    /** Output width in pixels. Change both dimensions with resize(width, height). */
    get width(): number { return this.outputWidth; }
    /** Output height in pixels. Change both dimensions with resize(width, height). */
    get height(): number { return this.outputHeight; }
    /** Actual scene width in pixels after scaling, rounding and minimum-size clamping. */
    get renderWidth(): number { return this.internalWidth; }
    /** Actual scene height in pixels after scaling, rounding and minimum-size clamping. */
    get renderHeight(): number { return this.internalHeight; }
    private scale = 1;
    private scaleOverride: number | undefined;
    private upscalerName: Upscaler = "taa";
    private qualityName: UpscalerQuality = "quality";
    private toneOp = tone(ACES2ToneMapping);
    /** Output transform. Set a {@link ToneMapping} constant or a tonemap name (see the linked config choices).
     * Reads return the numeric constant. {@link Renderer.graphicsSnapshot} reports the name. */
    get toneMapping(): ToneMapping { return this.toneOp[1]; }
    set toneMapping(value: ToneMapping | typeof TONES[number][0]) { this.toneOp = tone(value); }
    /** Multiplier applied to scene radiance before tone mapping (Three.js `toneMappingExposure`). */
    toneMappingExposure = 1;
    /** Anti-aliasing (抗锯齿、远景细线、几何覆盖). "taa" uses history, "none" disables it. Supply shifts in render
     * pixels (+right,+down, each axis in [-0.5,0.5]) to average linear RGBA before effects and UI.
     * For single-point TAA use {jitter: "halton"} or pass your own [x,y] each frame (自定义时域采样).
     * To isolate projection shimmer keep history and compare jitter [0,0] against {@link TemporalResolve.jitter}.
     * With unchanged packed inputs, point TAA can ignore apparent layer motion from projection jitter.
     * See {@link GraphicsSnapshot.taaStableInputs}. Independent layers keep their motion checks.
     * Check {@link GraphicsSnapshot.jitterXPx}, {@link GraphicsSnapshot.jitterYPx} and {@link GraphicsSnapshot.taaHistoryBound}.
     * Optional temporalBlend sets the current weight at rest (default 0.1). Lower weights can reduce static
     * shimmer but delay changes and dim sparse details. See {@link TemporalResolve}. Custom TAA needs the built-in
     * resolve, without reference mode, look data, vendor upscaling or frame generation.
     * See {@link Renderer.taaDepthRejection} for moving silhouettes. Hybrid NRD accepts {coverage}.
     * With temporalBlend, fixed hybrid coverage can retain noisy edges at rest. Check taaStableInputs.
     * Coverage keeps denoising history without temporalBlend. The last projection owns motion, denoising and GI reservoirs. Other surfaces use their own noisy light samples.
     * Fog uses each surface depth after shading. Light clouds and emissive meshes use ReSTIR DI on the guide and independent candidate and shadow rays on other surfaces.
     * See {@link GraphicsSnapshot.hybridCoverageGuide}, {@link GraphicsSnapshot.coverageLightSampling} and {@link GraphicsSnapshot.spatialScratchBytes}.
     * A nonempty array shades every sample, with virtual texture feedback from the first projection.
     * {coverage: shifts} rasterizes 1..32 projections, shading each distinct opaque (instance, triangle) once
     * per pixel at its covered sample centroid. Screen AO, light culling and feedback use the last projection.
     * Add perSample: [material, ...] for fine textures, cutouts or highlights (逐样本着色、纹理闪烁).
     * These opaque surfaces shade once per covered projection, including under transparent edges. Selection
     * belongs to this view, can change every frame and does not modify materials. Forward draws already run
     * per projection. Reprojection roundoff can select an adjacent texel at nearest-filter boundaries.
     * In raster use the shifts array for per-sample AO, light culling or screen subsurface scattering.
     * To accumulate a pixel average across frames (空间采样与时域抗锯齿组合), add temporalBlend to coverage or
     * use {samples: shifts, temporalBlend} for full shading. This is the current frame weight at rest [0,1].
     * One extra temporal pass at native size, no automatic jitter. Vary shifts yourself if needed. A single
     * motion vector can blur moving edges. {@link TemporalResolve} checks the reprojected neighbourhood to
     * limit trails. Compare with spatial alone for slow motion and fine detail. Use resetTemporal() on cuts.
     * Coverage adds 4 bytes/pixel per extra projection if instance and triangle IDs fit together in 32 bits,
     * otherwise 8. Forward draws add 12 more for color and depth. Enabled sampleEffects require those 12
     * plus 4 for motion, even without forward draws. The last projection retains both full IDs.
     * See graphicsSnapshot() for spatialVisibilityInstanceBits,
     * spatialScratchBytes and spatialIdleBytes (layers retained for one frame after leaving the view).
     * Without forward draws or sampleEffects, sky uses per-projection visibility and inverse matrices directly.
     * Spatial averages enlarge bilinearly with or without temporal accumulation.
     * Both paths share shadows, GI and animation. Last projection supplies depth, picking and motion (opaque
     * centroid if shared). For depth or motion dependent effects before averaging see {@link sampleEffects}.
     * Incompatible with vendor upscaling, frame generation, look data, virtual geometry,
     * accumulated hair/skin or reference fog before transparency. For transparent surfaces, volumetric fog
     * and aerial perspective (体积雾、透明物体) share one volume per view and composite per projection.
     * Earlier effects must support {@link PostEffect.applyAdditionalSample}. See {@link CoverageSamples}.
     * @effect 用历史帧累积静止轮廓的覆盖和光照，降低边缘噪声。Accumulate subpixel coverage and lighting across frames to stabilize stationary edges.
     * @effect 混合光追下对远景细线和遮挡轮廓多点采样。Use shared geometry coverage for thin silhouettes with hybrid ray tracing.
     * @example renderer.antialiasing = { jitter: [dx, dy], temporalBlend: weight };
     * @example renderer.mode = "hybrid"; renderer.antialiasing = {coverage: SpatialResolve.rotated4(), temporalBlend: 0.25};
     * @example renderer.mode = "raster"; renderer.antialiasing = {coverage: SpatialResolve.rotated4(), perSample: [mesh.material]};
     * @example renderer.mode = "raster"; renderer.antialiasing = {samples: SpatialResolve.rotated4(), temporalBlend: 0.6};
     */
    antialiasing: "taa" | "none" | { jitter: "halton" | readonly [number, number]; temporalBlend?: number }
        | ProjectionShifts | { coverage: ProjectionShifts; perSample?: readonly Material[]; temporalBlend?: number }
        | { samples: ProjectionShifts; temporalBlend: number } = "taa";
    /** Reduce temporal ghosting during disocclusion behind moving occluders (遮挡解除、运动拖影、残影) in point TAA.
     * Rotates one extra depth32float attachment (4 bytes/render pixel) without an extra pass.
     * At native resolution jittered point samples also estimate sloped silhouette coverage
     * from nearby depth steps. Thin, intersecting or textured edges may be ambiguous.
     * Depth comparisons can increase shimmer on foliage, angled surfaces or rapid
     * camera motion. The default is enabled for point TAA so moving occluders do not
     * smear old coverage into the current frame. Does not apply to spatial averages, vendor upscalers or reference tracing.
     * Compare `render.taaDepthRejection` on/off along the same camera path after history warms up.
     * Read {@link ctl.graphics.get} or {@link Renderer.graphicsSnapshot} for {@link GraphicsSnapshot.taaDepthRequested},
     * {@link GraphicsSnapshot.taaDepthBound} and {@link GraphicsSnapshot.taaDepthBytes}. Binding alone does not
     * prove pixel rejection. See {@link TemporalInputs.depthHistory} for custom resolves.
     * @effect 重建运动中倾斜轮廓的像素覆盖，在前景移开时拒绝遮挡残影。Recover slanted silhouette coverage and reject stale history as moving foreground edges reveal the background.
     * @example renderer.taaDepthRejection = true;
     */
    taaDepthRejection = true;
    /** Track moving reflections independently of the receiving surface.
     * @effect 减少镜面反射中移动物体的拖影，允许关闭倒影重投影。Track moving reflections on polished metals to reduce ghosting.
     * Native point TAA with ray traced reflections automatically projects the first opaque hit
     * across both mirror planes. Flat metal only (metalness > .95, roughness <= .04, no separate coat).
     * History comparison includes nearby receiver edges in the clipping footprint when reflected hits move together.
     * Layered effects and subpixel edges can still shimmer. Disable to compare or supply custom motion
     * to {@link TemporalResolve}. Inspect {@link Renderer.mirrorMotion} after rendering (4 bytes/render pixel).
     * Multisampled raster or hybrid mirrors also expose {@link Renderer.mirrorLayer} (8 additional bytes/render pixel).
     * @example renderer.taaMirrorMotion = false;
     */
    taaMirrorMotion = true;
    /**
     * Adapts the exposure to the scene brightness (off by default, like Three.js). When on, `toneMappingExposure` becomes an
     * exposure compensation and the scene's average luminance is moved toward mid grey over about 1 / `autoExposureSpeed` seconds.
     * Reference tracing keeps fixed exposure. Look data skips metering. See {@link readExposure} after render.
     */
    autoExposure = false;
    private groundContactSeen = false;
    autoExposureSpeed = 2;
    /** Positive float32 limits of the automatic exposure multiplier, min <= max. */
    autoExposureRange: [number, number] = [1 / 64, 64];
    /**
     * Derives the exposure from `physicalCamera` (aperture N, shutter t in seconds, ISO S) instead of a fixed multiplier of 1:
     * `EV100 = log2(N^2 / t * 100 / S)` and the multiplier is `2^(13 - EV100)` (13 is the reference EV: the default camera, f/8 at 1/125 s
     * and ISO 100, gives EV100 = 12.97 and a multiplier of 1.0; every stop less light, such as closing the aperture by one stop, halves it).
     * It is combined with `toneMappingExposure` (product) and with `autoExposure` (as compensation). Off by default.
     */
    physicalExposure = false;
    /** The fixed exposure multiplier of the frame: `toneMappingExposure`, times the physical camera factor when `physicalExposure` is on. */
    get exposureScale(): number {
        if (!this.physicalExposure) return this.toneMappingExposure;
        const cam = this.physicalCamera;
        const ev100 = Math.log2((cam.aperture * cam.aperture) / Math.max(cam.shutter, 1e-6) * 100 / Math.max(cam.iso, 1e-3));
        return this.toneMappingExposure * 2 ** (13 - ev100);
    }
    /**
     * Debug view: "" (final image), "normal", "albedo", "material" (roughness, metalness, occlusion), "position",
     * "uv", "instance", "triangle", "geometric-normal", "gi" (probe light), "gi-coverage", "ao" (raw screen or ray visibility before intensity, white if absent),
     * "emission", "depth", "motion", "decals", "clay" (18% linear opaque albedo),
     * "roughness", "metalness", "occlusion" (material occlusion), "opacity" (base color alpha). The first renderer also exposes it as the
     * parameter `render.debug` (`nova ctl set render.debug=normal`; `off` clears it).
     */
    debugView = (renderConfig.extra.debugView as string | undefined) ?? "";
    private readonly lookData = LOOK_DATA_VIEWS.indexOf(String(renderConfig.extra.debugView)) + 1;
    /** Camera frustum test for GPU visibility instances and CPU forward draws. Does not control shadow views or virtual cluster traversal. */
    frustumCulling = true;
    readonly info: RendererInfo = { frame: 0, drawCalls: 0, triangles: 0, instances: 0, culled: 0, lights: 0, materials: 0 };

    private modeName: RenderMode = "raster";
    /** Hybrid and path tracing mode share the visibility buffer + ray traced lighting + denoiser pipeline. */
    /** Transmissive materials refract the opaque scene in the forward pass (screen space); in the modes with ray tracing the resolve pass path traces the camera ray through them instead. */
    private needsForward(material: Material): boolean {
        return material instanceof SlangMaterial || material.transparent || this.refractsInForward(material);
    }
    private refractsInForward(material: Material): boolean { return isRefractive(material) && !(this.hybridLike && SceneAccel.supported); }
    private get hybridLike(): boolean { return this.modeName === "hybrid" || this.modeName === "pt"; }
    /** Settings of the real-time path tracer (`mode=pt`): bounces per path and the static accumulation. */
    readonly pt = new PtSettings();
    private readonly ptAccum = new PtAccumulator();
    /** World-space radiance cache for hybrid and PT. Check {@link GraphicsSnapshot.radianceCache} via {@link ctl.graphics.get}.
     * @effect 以世界空间体素复用间接光，关闭缓存后由射线求解。Reuse indirect lighting across world-space voxels or disable the radiance cache.
     * @effect 缩小间接光缓存的体素可减少相邻表面漏光，但会降低命中率。Smaller voxels reduce indirect light leaking between surfaces at the cost of cache misses.
     * @example renderer.radianceCache.cellSize = 0.1; // meters
     */
    readonly radianceCache = new RadianceCache();
    /** The photon map of caustics : automatic, only for scenes that have a caster. */
    readonly caustics = new Caustics();
    private causticWanted = false;
    private causticEmitters = false;
    private causticKey = "";
    private causticIdle = 0;
    /** Reuse indirect bounce samples in PT. Hybrid also needs {@link RestirGi.hybrid} and {@link Renderer.rayTracedGi}.
     * Inspect {@link GraphicsSnapshot.restirGi} via {@link ctl.graphics.get} for skipped passes and history. */
    readonly restirGi = new RestirGi();
    /**
     * Screen space subsurface scattering of skin materials : the diffuse irradiance of `SkinMaterial` pixels is blurred with the
     * profile of the material (separable Gaussian sum, per colour channel); the path tracers walk through the volume instead. `enabled` (default true), `scale` of the profile width.
     *
     * @example
     * renderer.subsurface.enabled = true;
     * renderer.subsurface.scale = 1;   // 1 = the mean free path of the material
     */
    readonly subsurface = new SubsurfaceScattering();
    /**
     * Strand hair of the rasterizer and the hybrid renderer : every hair pixel is shaded with a path traced fibre sample (the first vertex of the path tracer, at least 8 bounces)
     * and accumulated over frames with the motion vectors, outside the denoiser. `enabled` (default true; needs ray tracing hardware and a scene with a `HairMaterial`), `frames` of the average.
     *
     * @example
     * renderer.hairTracing.enabled = true;
     * renderer.hairTracing.frames = 48;
     */
    readonly hairTracing = new HairTracing();
    // Shader feature bits for this dispatch. The previous successful dispatch owns accumulated samples.
    private traceModels = 0;
    private accumulatedModels = 0;
    private hairTraceReset = false;
    private hairTraceHalf = 0;
    private transmissionActive = false;
    private hasLeaves = false;
    private hasReferenceDispersion = false;
    private hasHair = false;
    private hasEye = false;
    private hasGlass = false;
    private mirrorTable: GpuBuffer | null = null;
    private mirrorLayerGuide: GpuTexture | null = null;
    /** Borrowed pixel-centered incoming radiance and ray count before material response, fog and transparency.
     * @effect 查看光栅或混合模式下镜面倒影的积分结果与逐像素射线预算。Inspect supersampled mirror radiance and ray counts before temporal filtering.
     * RGBA16F, 8 bytes/render pixel. Null without eligible multisampled raster or hybrid mirrors and {@link Renderer.mirrorMotion}.
     * Alpha zero outside valid footprints. Borrow until next render or resize. See {@link TemporalInputs.mirrorLayer}.
     * @example const radiance = await renderer.mirrorLayer?.readFloats();
     */
    get mirrorLayer(): GpuTexture | null { return this.mirrorLayerGuide; }
    private releaseMirrorLayer(): void {
        this.mirrorTable?.dispose(); this.mirrorTable = null;
        this.mirrorLayer?.dispose(); this.mirrorLayerGuide = null;
    }
    private mirrorGuide: GpuTexture | null = null;
    /** Read reflected motion relative to the visible receiver in UV units (previous minus current).
     * @effect 读取镜面倒影相对接收面的运动矢量纹理。Inspect mirror motion separately from surface velocity in native point TAA.
     * Borrow until the next render or resize. RG16F, 4 bytes/render pixel when active, null otherwise.
     * Zero for unsupported hits including blended layers. See {@link TemporalInputs.mirrorMotion}.
     * See {@link Renderer.taaMirrorMotion} to compare with receiver-only reprojection.
     * @example const guide = renderer.mirrorMotion;
     */
    get mirrorMotion(): GpuTexture | null { return this.mirrorGuide; }
    private hasLocalLights = false;
    private sssFocal = 1;
    private sssTargets: [GpuTexture, GpuTexture] | null = null;
    private sssOn = false;
    private rcStill = 0;
    private cacheGrid = "";
    private rcKey = Number.NaN;
    private refTracer: ReferenceTracer | null = null;
    /** Includes shading-only edits, which reset accumulation without changing ray acceleration. */
    private sceneChanges = 0;
    private accelChanges = 0;
    /** Counts the frames that packed the instance records, and the changes of the layout of the records (what the TLAS packing needs to know). */
    private prepareCount = 0;
    private accelPreparedFrame = -1;
    private layoutChanges = 0;
    private referenceKey = 0;
    private stableInputs = false;
    private trackedFrame = -2;
    private trackedAo = -1;
    private trackedCoverage: [number, number][] | null = null;
    private stableHistory = false;
    private stableTiles?: [number, number];
    private readonly lightHistory = new Float32Array(64);
    private settling = false;
    private pathState = new Uint32Array(0);
    private referenceAtmosphere: ReferenceAtmosphereInputs | null = null;
    private referenceEnvironment: ReferenceEnvironmentInputs | null = null;
    private readonly accel = new SceneAccel();
    private giState: GlobalIllumination | null = null;
    private camPos: [number, number, number] = [0, 0, 0];
    private aoState: AmbientOcclusion | null = null;
    /** Per-projection HDR effects (逐采样后处理) after forward draws, before spatial averaging, effects and TAA.
     * Use instead of post for depth-dependent edges. Same PostEffect API, render resolution. Runs once per
     * projection, once without spatial sampling. No reference tracing or look data. Do not advance frame
     * histories per projection. See {@link PostContext.sample} for the shift and index.
     * Full samples reuse targets. Shared coverage retains color, depth and motion (16 bytes/pixel per
     * additional projection, including any existing forward layers). Opaque shading and motion still share
     * a centroid unless selected for per-sample shading. See graphicsSnapshot().sampleEffectPasses.
     * @example renderer.sampleEffects.add(effect);
     */
    readonly sampleEffects = new PostStack();
    private sampleEffectsActive = false;
    private sampleEffectPasses = 0;
    private depthRevision = 0;
    /** Once on the HDR scene at render resolution after spatial averaging, before TAA and upscaling.
     * Fog and aerial perspective run before blending and spatial averaging. Shared coverage evaluates them
     * at the shaded surface centroid, or per projection for selected materials. See {@link GraphicsSnapshot.hazeInResolve}.
     * Custom effects earlier in this stack can implement {@link PostEffect.applyAdditionalSample} to participate
     * with depth and motion (16 bytes/pixel per extra shared layer). Without it, or with reference fog, the
     * prefix stays after averaging on opaque scenes and cannot run before multisampled transparency. See {@link sampleEffects}. */
    readonly effects = new PostStack();
    /** Once on the anti-aliased HDR image at output resolution before tone mapping. Spatial depth and motion
     * belong to the last projection. For aligned color and depth on each projection use {@link sampleEffects}. */
    readonly post = new PostStack();
    /** Lens and sensor numbers: exposure (when `physicalExposure` is on), depth of field and motion blur follow from them. */
    readonly physicalCamera: PhysicalCameraSettings = { focalLength: 35, aperture: 8, shutter: 1 / 125, iso: 100, focusDistance: 10, sensorWidth: 36 };
    private readonly postResources = new PostResources();
    private postResult: GpuTexture | null = null;
    private aoActive = false;
    private aoIntegrated = false;
    private reflectionsActive = false;
    /** Sun shadows come from rays in the resolve pass instead of the shadow maps (set in prepare, needs ray tracing hardware). */
    private rtSun = false;
    // Resolve can use only untraced casters while forward receivers and map-shaded fog still need all casters.
    private readonly shadowRaster = new DepthRaster();
    private readonly shadows = new DirectionalShadowMaps();
    private shadowPasses: readonly ShadowPass[] = [];
    private fullSunMaps?: DirectionalShadowMaps;
    private fullPasses: readonly ShadowPass[] = [];
    private get receiverMaps(): DirectionalShadowMaps { return this.fullPasses.length ? this.fullSunMaps! : this.shadows; }
    private contactShadows = false;
    private sunRayActive = false;
    private sigmaSun = false;
    private reflectionGuide = false;
    private traceActive = false;
    /** The fog traces rays this frame (sun and local light visibility, per-pixel fog diagnostic): the acceleration structure is kept up to date for it. */
    private fogRayActive = false;
    private fogSunRt = false;
    private localShadowCasters = false;
    /**
     * Ray traced specular reflections (光追反射) of opaque surfaces, including {@link MeshPhysicalMaterial.clearcoat}.
     * @effect 反射光线可命中屏幕外或相机背后的场景几何体。Reflect traced geometry outside the screen or behind the camera.
     * Requires ray tracing hardware and geometry in the acceleration structure. Compare {@link Renderer.ssr}
     * for screen-space hits and {@link Renderer.taaMirrorMotion} for reconstruction of moving reflections.
     * Raster fades each layer to environment lighting from roughness 0.5 to 0.65. Hybrid traces rough layers too.
     * Equal normal and roughness share paths. Distinct base and coat can each spend {@link Renderer.reflectionSamples}.
     * Hybrid and realtime PT use one specular reconstruction guide, chosen by integrated reflectance.
     * Hybrid NRD varies rough directions across pixels and frames. Nearby hits on similar receivers guide
     * reconstruction. Inspect {@link GraphicsSnapshot.reflectionDistanceReconstruction} for the submitted pass.
     * NRD leaves mirror radiance unfiltered when all traced layers use fixed directions and consume no random draws.
     * Partially covered surfaces guide reconstruction even when the ray passes through. Visibility remains stochastic.
     * Without traced reflections the coat uses ambient and environment lighting. SSR covers the base only.
     * Inspect submitted layer inputs via {@link Renderer.sceneSnapshot}. PT always traces reflections.
     */
    rayTracedReflections = (renderConfig.extra.rtReflections as boolean | undefined) ?? true;
    /**
     * Segments a traced reflection ray follows through smooth surfaces (hybrid, raster with ray traced reflections): 0 is the old single hit shaded from
     * the radiance cache only, 1 adds the specular fallback at that hit, each further one lets a hit on a surface smoother than roughness 0.5 reflect on (mirror on mirror, a rough metal
     * floor in a chrome ball). Rougher hits and the last segment's hit fall back to the radiance cache, glass hits are followed through their interfaces (refraction, Fresnel). Costs
     * nothing where no smooth surface is seen in a reflection. Default 8 ; mode `pt` uses `pt.bounces`.
     *
     * @example
     * renderer.reflectionBounces = 6;   // a hall of mirrors
     */
    reflectionBounces = (renderConfig.extra.reflectionBounces as number | undefined) ?? 8;
    private sampleLimit = 0;
    /** Optional realtime ray sample luminance limit (光追亮度上限、反射亮点、萤火虫噪点), in scene-linear
     * cd/m² before exposure. Zero (default) keeps HDR highlights. A positive normal float32 rescales RGB
     * together above this luminance, biasing energy even on perfect mirrors. Prefer more samples where feasible.
     * Affects traced reflections, diffuse GI, realtime path samples and radiance-cache updates. Does not limit
     * final pixels, remove storage or denoiser limits or affect {@link ReferenceTracer.maxRadiance}.
     * Previously cached lighting may persist. See {@link GraphicsSnapshot.raySampleLimit}.
     * @example renderer.raySampleLimit = 0;
     */
    get raySampleLimit(): number { return this.sampleLimit; }
    set raySampleLimit(value: number) {
        const error = settingError(raySampleLimitRule, value);
        if (error) throw new NovaError("NV-RENDER-0001", `render.raySampleLimit ${error}. See nova api nova.json.render.raySampleLimit`);
        if (this.sampleLimit !== value) {
            this.hybridReset = true;
            this.history.invalidate("ray-sample-limit");
        }
        this.sampleLimit = value;
    }
    private reflectionCount = 1;
    /** Raster and hybrid specular reflection samples (光追反射采样) per distinct eligible opaque lobe at a shading point, integer 1..64, default 1.
     * Smooth mirrors (roughness <= 0.04) distribute extra rays across the local receiver plane to resolve
     * subpixel reflections (镜面细线、倒影锯齿). The shading normal and material stay fixed at the center.
     * Native point TAA with {@link Renderer.taaMirrorMotion} centers multisampled flat metal reflections
     * on the render pixel. {@link Renderer.mirrorLayer} costs an additional 8 bytes/render pixel when active.
     * Use {@link SpatialResolve.rotated4} when the receiver silhouette or its material also needs separate samples.
     * Rougher lobes share one shifted Hammersley set across full spatial samples and perSample projections
     * (空间采样、反射降噪). Shared coverage shades a centroid once. Cost scales with count, spatial shading and
     * {@link Renderer.reflectionBounces}. Hybrid traces rough surfaces too, so global increases can be costly.
     * PT, hair paths and screen-space reflections are unaffected.
     * Override per material with {@link Renderer.reflectionSamplesByMaterial}, then scale extra paths with
     * {@link Renderer.reflectionSampleMask}. See {@link GraphicsSnapshot.reflectionSamples}
     * for the submitted default budget. No per-pixel hit guarantee.
     * @effect 在光栅或混合模式中增加反射射线，减少镜面倒影中细线的闪烁和锯齿。Supersample ray-traced reflections to reduce aliasing and flicker of thin lines in smooth mirrors.
     * @example renderer.reflectionSamples = 4;
     */
    get reflectionSamples(): number { return this.reflectionCount; }
    set reflectionSamples(count: number) {
        const error = settingError(reflectionSampleRule, count);
        if (error) throw new NovaError("NV-RENDER-0001", `render.reflectionSamples ${error}. See nova api nova.json.render.reflectionSamples`);
        this.reflectionCount = count;
    }
    /** Per-view raster and hybrid reflection budgets (按材质分配反射采样、湿面降噪). Each entry replaces
     * {@link Renderer.reflectionSamples} with 1..64 paths per distinct eligible base or coat lobe at each shading point.
     * Changes apply on render without editing materials. Delete an entry to use the view default again.
     * No savings are guaranteed when one material dominates or neighboring pixels have different budgets.
     * The largest budget in a GPU wave can dominate. See {@link GraphicsSnapshot.reflectionSampleOverrides}.
     * @effect 按材质分配反射光线数量，控制金属和清漆表面的噪声与成本。Set the reflection ray count per material without changing the sampling budget for other surfaces.
     * @example
     * renderer.reflectionSamplesByMaterial.set(mesh.material, 4);
     * renderer.render(scene, camera);
     * renderer.reflectionSamplesByMaterial.delete(mesh.material);
     */
    readonly reflectionSamplesByMaterial = new Map<Material, number>();
    /** Screen-space raster and hybrid reflection sampling mask (局部光追反射采样、重点区域降噪). Borrowed sampled 2D r8unorm,
     * any resolution, nearest mip-0 texel at each render pixel center from top left. A byte w selects
     * 1 + round(w / 255 * (budget - 1)) paths after {@link Renderer.reflectionSamplesByMaterial} or the view default.
     * Black keeps one path, white keeps the full budget. The mask scales sample count only.
     * Update before render, set null to remove. Coherent regions can save time, scattered pixels may not.
     * History can retain earlier samples. See {@link GraphicsSnapshot.reflectionSampleMask} for actual binding.
     * @example
     * const mask = createTexture({width:2,height:1,format:"r8unorm",usage:TextureUsage.Sampled|TextureUsage.CopyDst});
     * mask.write(new Uint8Array([255,0])); // full budget on the left
     * renderer.reflectionSamples = 4;
     * renderer.reflectionSampleMask = mask;
     * renderer.render(scene, camera);
     * renderer.reflectionSampleMask = null;
     * mask.dispose();
     */
    reflectionSampleMask: GpuTexture | null = null;
    private reflectionMaskRequest: GpuTexture | null = null;
    private readonly reflectionRequests = new Map<number, number>();
    private readonly reflectionBindings = new Map<number, number>();

    private viewFlags(materialId: number, flags: number): number {
        const samples = this.reflectionBindings.get(materialId);
        return ((flags & ~MATERIAL_VIEW_MASK) | (this.sampleMaterialIds.has(materialId) ? MATERIAL_PER_SAMPLE : 0) |
            (samples === undefined ? 0 : MATERIAL_REFLECTION_OVERRIDE | ((samples - 1) << 26))) >>> 0;
    }
    /**
     * The sun's shadows are traced with one ray per opaque shading point toward the solar disc (soft penumbrae from the sun's angular size, no shadow map,
     * no distance cutoff) for opaque receivers. Meshes with `castShadow = false` do not block it. Forward draws use
     * full cascades independently. Off: cascaded shadow maps with PCSS.
     * Also enables opaque primary shadows for point, spot and rectangular lights with `castShadow`.
     * Full and perSample spatial projections vary their shadow rays (软阴影采样). Shared centroids shade once.
     * Off: those lights illuminate without testing blockers. Does not disable secondary or reference visibility.
     */
    rayTracedShadows = (renderConfig.extra.rtShadows as boolean | undefined) ?? true;
    /** Last hybrid SIGMA input before reconstruction, null when inactive. Borrow until next render or resize.
     * R16F metres, half the nearest accepted caster distance times tan(solar angular radius), capped at 32768.
     * 65504 means sky or no guide, zero includes back-facing receivers. Excludes cascaded map occluders.
     * Hybrid automatically stabilizes broad penumbrae after SIGMA using depth-gated 5x5 and 9x9 visibility means.
     * The nearest projected blocker limits the footprint. Overlapping depths also use a 9x9 visibility residual.
     * The original guide remains unfiltered here. Inspect sceneColor for the resulting light.
     * @example
     * const radii = await renderer.sunPenumbra?.readFloats();
     * @effect 读取太阳阴影降噪前的半影半径，检查最近遮挡距离如何影响软阴影过渡。Inspect the sun shadow penumbra radius from the nearest occluder before SIGMA reconstruction.
     */
    get sunPenumbra(): GpuTexture | null { return this.sigmaSun ? this.hybridTargets?.sunPenumbra ?? null : null; }
    /**
     * How the lighting finds the local lights (point, spot, rectangle) of a pixel in the raster and hybrid modes: "clustered" bins the lights
     * into a screen tile by depth slice grid (compute pass `lightcull`) and every pixel visits only the lights that reach its cluster, which
     * gives the same image as the loop over all lights; "off" loops over every light; "auto" (default) clusters when the scene has at least
     * `lightCullingMinLights` lights (small scenes pay nothing). Orthographic cameras and more than 16384 lights use the plain loop.
     *
     * @example
     * renderer.lightCulling = "clustered";   // force the grid (tests); "off" for the plain loop
     */
    lightCulling: LightCullingMode = ((renderConfig.extra.lightCulling as LightCullingMode | undefined) ?? "auto");
    /** Light count from which `lightCulling = "auto"` clusters the lights. */
    lightCullingMinLights = 16;
    private readonly lightGrid = new LightGrid();
    private lightGridActive = false;
    private lightGridLights = 0;
    private lightGridProjection = new Float32Array(16);
    private lightGridNear = 0.1;
    private lightGridFar = 1000;
    private fogProjection: [number, number, number, number] = [0, 0, 0, 0];
    private readonly depthProjection = new Matrix4();
    private projFocal: [number, number] = [1, 1];
    private perspective = true;
    private sceneY: [number, number] | null = null;
    private sceneYStamp = -1;
    private readonly cutouts = new CutoutCache();
    private refMeshes: ReferenceMesh[] = [];
    private refMeshesStamp = -1;
    private lightsStamp = 0;

    private readonly resources = new GpuSceneResources();
    private packedInstances = 0;
    private vertexMotion = true;
    /** Track CPU position edits for motion vectors on stable topology. Allocates 16 GPU bytes per vertex
     * on first deformation. Disable between renders to release CPU mesh histories. Object transforms and
     * GPU skinning remain independent. See {@link Renderer.graphicsSnapshot} for records written per render. */
    get trackVertexMotion(): boolean { return this.vertexMotion; }
    set trackVertexMotion(value: boolean) {
        if (typeof value !== "boolean") throw new NovaError("NV-RENDER-0001", "trackVertexMotion must be boolean");
        if (value === this.vertexMotion) return;
        this.vertexMotion = value;
        if (!value) this.resources.resetMotion();
        this.instanceSignature = "";
    }
    private readonly decalSystem = new DecalSystem();
    private readonly refraction = new RefractionSource();
    /** Screen space reflections (屏幕反射) when ray traced reflections are off or unavailable. Reprojects
     * the hit triangle including tracked vertex motion. No previous radiance on cuts or newly visible surfaces.
     * See {@link ScreenSpaceReflections.source} for current-frame shading and the extra pass cost. */
    readonly ssr = new ScreenSpaceReflections();
    private ssrActive = false;
    private ssrRoute = "inactive";
    private currentSsr = false;
    private ssrPasses = 0;
    private refractive = false;
    private decalIndex = 0xffffffff;
    private readonly graph: RenderGraph;
    private visibilityPipeline!: GraphicsPipeline;
    private packedVisibilityPipeline?: GraphicsPipeline;
    private visibilityBits: number | null = null;
    private pixelsReady = false;
    private depthProbe?: ComputePipeline;
    private depthResult?: GpuBuffer;
    private inspectPipeline?: ComputePipeline;
    private inspectResult?: GpuBuffer;
    /** The resolve pass per mode (a kernel pays the registers of its largest path, so each mode compiles only what it can run): "raster", "hybrid" (no multi bounce paths) or "pt", with the hair, eye and skin models, the virtual texture sampling, the local light shadow rays, the caustic map, virtual geometry, decals, screen space reflections and glass only when the scene has them. */
    private readonly resolvePipelines = new Map<string, ComputePipeline>();
    private resolveDefines: readonly string[] | null = null;
    private resolveCreateMs: number | null = null;
    private resolvePrepared: Readonly<{defines: readonly string[]; createMs: number}> | null = null;
    private tonemapPipeline!: ComputePipeline;
    private dfgPipeline!: ComputePipeline;
    private readonly exposureHistogram = new HistogramExposure();
    private exposureState!: GpuBuffer;
    private exposureReset = true;
    private autoExposureRequested = false;
    private readonly meteringRange: [number, number] = [1, 1];
    private meteringSpeed = 0;
    private readonly targets = new RenderTargetSet();
    private get visibility(): GpuTexture { return this.targets.visibility; }
    private set visibility(value: GpuTexture) { this.targets.visibility = value; }
    private get depth(): GpuTexture { return this.targets.depth; }
    private get hdr(): GpuTexture { return this.targets.hdr; }
    private set hdr(value: GpuTexture) { this.targets.hdr = value; }
    private get motion(): GpuTexture { return this.targets.motion; }
    private set motion(value: GpuTexture) { this.targets.motion = value; }
    private get canvas(): GpuTexture { return this.targets.canvas; }
    private set canvas(value: GpuTexture) { this.targets.canvas = value; }
    private get canvasHdr(): GpuTexture | null { return this.targets.canvasHdr; }
    private set canvasHdr(value: GpuTexture | null) { this.targets.canvasHdr = value; }
    private get hudless(): GpuTexture | null { return this.targets.hudless; }
    private set hudless(value: GpuTexture | null) { this.targets.hudless = value; }
    private get hudlessHdr(): GpuTexture | null { return this.targets.hudlessHdr; }
    private set hudlessHdr(value: GpuTexture | null) { this.targets.hudlessHdr = value; }
    private uiLayer: GpuTexture | null = null;
    private readonly uiFrameHooks = new Set<() => void>();
    private uiPipeline: UiComposite | null = null;
    /** SDR scene composition: blend encoded sRGB bytes (default), or decode both inputs and blend in linear light.
     * Attached UI documents follow this for overlaps unless overridden via UI.blendSpace or HDR is active.
     * HDR scene composition always uses linear light. Example: `renderer.uiBlendSpace = "linear"`. */
    uiBlendSpace: "encoded" | "linear" = "encoded";
    private temporalResolve?: TemporalResolve;
    private areaReduction?: AreaDownsample;
    private readonly history = new TemporalHistoryState(this.targets);
    private depthRequested = false;
    private readonly previousSamples: PostEffect[] = [];
    private readonly previousEffects: PostEffect[] = [];
    private temporalEffectsChanged = false;
    private previousFogSky = false;
    private temporalWeight?: number;
    private pointShift?: [number, number];
    private readonly spatial = new SpatialResolve();
    private readonly coverage = new CoverageSamples();
    private readonly extraVisibility: GpuTexture[] = [];
    private layers?: CoverageLayers;
    private idleLayers?: CoverageLayers;
    private skyMatrices?: GpuBuffer;
    private visibilityTable?: GpuBuffer;
    private integrateSky = false;
    private shareShading = false;
    private readonly sampleRequests = new Set<Material>();
    private readonly sampleMaterialIds = new Set<number>();
    private materialFlags = new Uint32Array(0);
    private normalFilters = new Uint8Array(0);
    private coatInputs = new Float32Array(0);
    private shifts: [number, number][] | null = null;
    private readonly sampleProjection = new Matrix4();
    private readonly sampleView = new Matrix4();
    private jitter: [number, number] = [0, 0];
    private prevJitter: [number, number] = [0, 0];
    /** Hdr output: true when the engine runs the HDR path (`hdr=on`, or an HDR10 display with `hdr=auto`). */
    readonly hdrOutput: boolean;
    /**
     * Diffuse white in nits (20..1000) for HDR output (ITU-R BT.2408 recommends 203): where a scene luminance of 1.0 and the UI's white land. `nova.json` `"render": { "paperWhiteNits": 250 }`,
     * `nova ctl set render.paperWhiteNits=250`. Takes effect on the next frame; exposure is not touched (the same exposure gives the same picture relative to paper white).
     *
     * @example
     * renderer.paperWhiteNits = 300;   // a bright room: raise the paper white, keep the highlight headroom (peakNits / paperWhiteNits) in mind
     */
    get paperWhiteNits(): number { return this.paperWhite; }
    set paperWhiteNits(value: number) { this.paperWhite = checkedNits("paperWhiteNits", value, 20, 1000); }
    private paperWhite = 203;
    /**
     * Peak brightness in nits (80..10000) that HDR highlights roll off toward. Default: the display's reported peak when it is in HDR10 mode,
     * else 1000. `nova.json` `"render": { "peakNits": 1500 }` (or `"auto"`), `nova ctl set render.peakNits=1500`. Values at or below `paperWhiteNits` leave no headroom (the SDR curve).
     *
     * @example
     * renderer.peakNits = 1500;   // an HDR display that reaches 1500 nits in a small highlight
     */
    get peakNits(): number { return this.peak; }
    set peakNits(value: number | "auto") { this.peak = value === "auto" ? this.displayPeak : checkedNits("peakNits", value, 80, 10000); }
    private get displayPeak(): number {
        return renderConfig.displayPeakNits >= 400 && renderConfig.displayPeakNits <= 10000 ? renderConfig.displayPeakNits : 1000;
    }
    private peak = this.displayPeak;
    /** HDR output encoding of the run: "scrgb" (default with `hdr=on`) or "pq" (`hdr=pq`, HDR10 code values of Rec.2020, 16-bit PNG screenshots). */
    readonly hdrFormat: "scrgb" | "pq" = renderConfig.hdrFormat;
    private dfg!: GpuTexture;
    private linearClamp!: GpuSampler;
    private frameBuffer: GpuBuffer | null = null;
    private instanceBuffer: GpuBuffer | null = null;
    private materialBuffer: GpuBuffer | null = null;
    private lightBuffer: GpuBuffer | null = null;
    private readonly forwardPipelines = new Map<string, GraphicsPipeline>();
    /** Prefix applied before blending or spatial averaging. */
    private hazePrefix: Set<PostEffect> | null = null;
    private hazePasses = 0;
    private hazeMotion = false;
    private surfaceHaze = false;
    private haze: ForwardHaze | null = null;
    private forwardList: Array<{ params?: Record<string, unknown>; index: number; indexCount: number; material: Material; distance: number }> = [];
    private instanceCount = 0;
    private instanceSignature = "";
    private instStore = new Float32Array(INSTANCE_FLOATS * 64);
    private instStoreU = new Uint32Array(this.instStore.buffer);
    private slots: MeshSlot[] = [];
    private touchedChunks = new Uint8Array(0);
    private cachedCasters = new Float32Array(0);
    /** Position in `cachedCasters` (in records of 4 floats) of every instance record that casts shadows, -1 for the others. */
    private casterPos = new Int32Array(0);
    /** Instances that cast shadows but are not traced (see `INSTANCE_UNTRACED_CASTER`). */
    private untracedCasters = 0;
    private cachedTriangles = 0;
    private forwardCache: Array<{ index: number; indexCount: number; material: Material; center: Vector3; radius: number }> = [];
    private cullPipeline!: ComputePipeline;
    private cullResetPipeline!: ComputePipeline;
    private cullArgs: GpuBuffer | null = null;
    private cullVisible: GpuBuffer | null = null;
    private cullCounters: GpuBuffer | null = null;
    private cullPlaneBuffer: GpuBuffer | null = null;
    private cullPlanes = new Float32Array(24);
    private get cullViews(): number { return this.cullPlanes.length / 24; }
    /** Virtualized geometry (`VirtualMesh`): settings and statistics. */
    readonly virtualGeometry = new VirtualGeometrySystem();
    /** Virtual textures : the page pool shared by every renderer, its settings and statistics. */
    readonly virtualTextures = VirtualTextureSystem.shared;
    /** Runtime generated virtual textures from project page callbacks: the same system with its own pool of RGBA8 pages. */
    readonly generatedVirtualTextures = VirtualTextureSystem.generated;
    private envBuffer: GpuBuffer | null = null;
    private readonly envData = new Float32Array(ENV_DATA_BYTES / 4);
    private environments!: EnvironmentCache;
    private dfgBuilt = false;
    private frameIndex = 0;
    private prevViewProj = new Matrix4();
    private hybridTargets: HybridTargets | null = null;
    private hybridReset = true;
    private nrdReset: boolean | null = null;
    private hybridViewInv = new Float32Array(16);
    private denoiserName: "auto" | "rr" | "nrd" = "auto";
    /**
     * Hybrid/pt denoiser policy. "auto" always means NRD. Explicit "rr" needs an active DLSS backend and RR support;
     * otherwise assignment throws NV-RENDER-0004 without changing the previous selection.
     * NRD keeps separate GPU history per view, released with the output textures on resize or disposal.
     * Demodulated scene radiance above 65000 bypasses filtering for the excess. Exposure follows denoising.
     * @example
     * renderer.denoiser = "nrd";
     */
    get denoiser(): "auto" | "rr" | "nrd" { return this.denoiserName; }
    set denoiser(value: "auto" | "rr" | "nrd") {
        if (value !== "auto" && value !== "rr" && value !== "nrd") throw new NovaError("NV-RENDER-0004", "expected auto, rr or nrd");
        if (value === "rr" && (this.upscalerName !== "dlss" || !renderConfig.rayReconstruction)) {
            throw new NovaError("NV-RENDER-0004", "denoiser=rr requires active DLSS with ray reconstruction support");
        }
        if (this.denoiserName === value) return;
        this.denoiserName = value;
        this.hybridReset = true;
        this.history.invalidate("denoiser");
    }
    private get rayReconstruction(): boolean { return this.hybridLike && this.denoiserName === "rr"; }
    private rtaoActive = false;
    private rtGiActive = false;
    private giRequested = false;
    private reuseRoute: "disabled" | "outside-mode" | "hybrid-disabled" | "empty" | "gi-disabled" | "no-ray-input" | "ready" = "disabled";
    private cacheRoute: "disabled" | "outside-mode" | "empty" | "no-rays" | "ready" = "disabled";
    private cacheRan = false;
    /** Hybrid mode: one ray traced diffuse bounce per pixel and frame (denoised) instead of the probe grid alone. Default on.
     * PT forces this bounce. Compare {@link GraphicsSnapshot.rayTracedGiRequested} with {@link GraphicsSnapshot.rayTracedGi}. */
    rayTracedGi = (renderConfig.extra.rtGi as boolean | undefined) ?? true;
    private deformationFrame = 0;
    private readonly restirDI = new RestirDI();
    private hybridView = new Float32Array(16);
    private hybridViewPrev = new Float32Array(16);
    private hybridProj = new Float32Array(16);
    private hybridProjPrev = new Float32Array(16);
    private hasPrev = false;
    private animationLoop: ((timeMs: number) => void) | null = null;
    private stopLoop: (() => void) | null = null;

    // Per-frame state shared between passes.
    private frameFloats = new Float32Array(FRAME_DATA_FLOATS);
    private frameUints = new Uint32Array(this.frameFloats.buffer);
    private materialSignature = "";
    private rayDefines: readonly string[] = [];
    private resolveParams: Record<string, unknown> | null = null;

    constructor(options: RendererOptions = {}) {
        if (!options || typeof options !== "object" || Array.isArray(options)) throw new NovaError("NV-RENDER-0001", "Expected a RendererOptions object");
        for (const key of Object.keys(options)) {
            if (!Object.hasOwn(rendererKeys, key)) throw new NovaError("NV-RENDER-0001", `Unknown Renderer option '${key}'; expected ${Object.keys(rendererKeys).join(", ")}`);
        }
        if (options.present !== undefined && typeof options.present !== "boolean") throw new NovaError("NV-RENDER-0001", "Renderer.present must be boolean");
        if (options.followDisplay !== undefined && typeof options.followDisplay !== "boolean") throw new NovaError("NV-RENDER-0001", "Renderer.followDisplay must be boolean");
        const explicitSize = options.width !== undefined || options.height !== undefined;
        if (options.followDisplay && explicitSize) throw new NovaError("NV-RENDER-0001", "Renderer.followDisplay needs both width and height omitted");
        if (options.controls !== undefined && typeof options.controls !== "boolean") throw new NovaError("NV-RENDER-0001", "Renderer.controls must be boolean");
        if (renderConfig.mode === "reference") {
            if (ReferenceTracer.supported) this.modeName = "reference";
            else throw new NovaError("NV-RENDER-0006", "mode=reference needs a GPU with DXR 1.1 ray queries; rendering will not fall back to raster mode (run `nova doctor`)");
        } else if (renderConfig.mode === "hybrid" || renderConfig.mode === "pt") {
            if (SceneAccel.supported) this.modeName = renderConfig.mode;
            else throw new NovaError("NV-RENDER-0006", `mode=${renderConfig.mode} needs a GPU with DXR 1.1 ray queries; rendering will not fall back to raster mode (run nova doctor)`);
        }
        this.outputWidth = options.width === undefined ? display.width : options.width;
        this.outputHeight = options.height === undefined ? display.height : options.height;
        checkOutputSize(this.width, this.height);
        this.hdrOutput = display.hdr;
        const requested = options.upscaler === undefined ? renderConfig.upscaler : options.upscaler;
        if (requested !== renderConfig.upscaler && requested !== "taa" && requested !== "off") {
            throw new NovaError("NV-UPSCALE-0003", `upscaler=${requested} was not initialized at startup (active: ${renderConfig.upscaler})`);
        }
        this.upscalerName = requested;
        applyRenderSettings("ssr", this.ssr);
        this.ssr.validate();
        applyRenderSettings("", this, "reflectionSamples", "raySampleLimit", "toneMapping", "vramBudget", "paperWhiteNits", "peakNits", "denoiser");
        if (this.upscalerName === "off") this.antialiasing = "none";
        this.qualityName = options.quality === undefined ? renderConfig.quality : options.quality;
        this.scale = this.computeScale();
        if (requested === "dlss" && this.qualityName !== renderConfig.quality) this.setDlssQuality(this.qualityName);
        this.updateRenderSize();
        this.createPipelines();
        this.createTargets();
        this.environments = new EnvironmentCache();
        this.shadows.update([]);
        this.shadowRaster.prepare(false);
        this.envBuffer = createBuffer({ size: ENV_DATA_BYTES, stride: ENV_DATA_BYTES, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova env" });
        this.graph = new RenderGraph()
            .custom("vtstream", () => { for (const system of VirtualTextureSystem.all) system.update(); })
            .custom("cull", () => this.runCull())
            .custom("shadows", () => this.runShadows())
            .custom("gi", () => this.runGi())
            .custom("visibility", () => this.drawVisibilitySamples())
            .custom("vtfeedback", () => this.runVtFeedback())
            .custom("ao", () => this.runAo())
            .custom("restir", () => this.runRestir())
            .custom("lightcull", () => this.runLightCull())
            .custom("caustics", () => this.runCaustics())
            .custom("rcache", () => this.runRcache())
            .custom("resolve", () => this.runResolve())
            .custom("restirgi", () => this.runRestirGi())
            .custom("sss", () => this.runSss())
            .custom("ptaccum", () => this.runPtAccumulate())
            .custom("hybrid", () => this.runHybrid())
            .custom("ptshow", () => this.runPtShow())
            .custom("sky", () => {
                if (this.layers && this.hybridLike) this.nextSample(this.shifts![0]!);
                this.runSky();
            })
            .custom("forward", () => { if (!this.lookData) this.drawForward(); })
            .custom("spatial", () => this.finishSamples())
            .custom("reference", () => this.runReference())
            .custom("effects", () => this.runEffects())
            .custom(this.upscalerName === "dlss" || this.upscalerName === "fsr" ? "upscale" : "taa", () => this.runTaa())
            .custom("exposure", () => this.runExposure())
            .custom("post", () => this.runPost())
            .custom("tonemap", () => this.runTonemap())
            .custom("ui", () => this.runUi());
        installDefaultPostEffects(this);
        this.presenting = options.present !== false;
        if (this.presenting) {
            this.graph.present(() => this.canvas);
            if (this.canvasHdr) this.graph.present(() => this.canvasHdr!);
        }
        if (options.controls !== false && !controlsOwner()) {
            try { this.stopParams = bindParams(this.paramBindings()); }
            catch (error) { this.dispose(); throw error; }
            registerControls(this);
        }
        if (options.followDisplay ?? (this.presenting && !explicitSize)) {
            this.stopResize = onDisplayResize((w, h) => {
                checkOutputSize(w, h);
                this.resizeTargets(w, h);
            });
        }
    }

    private stopResize: (() => void) | null = null;
    private stopParams: (() => void) | null = null;

    /** The settings `nova ctl param.set` can change (names `render.*`); reading never creates lazily built subsystems. */
    private paramBindings(): ParamBinding[] {
        const extra = renderConfig.extra as Record<string, { enabled?: boolean } | undefined>;
        const flag = (name: string, get: () => boolean, set: (v: boolean) => void, description: string): ParamBinding => ({ name, get, set, options: { description } });
        const bindings: ParamBinding[] = [
            { name: "render.mode", get: () => this.mode, set: (v: string) => { this.mode = v as RenderMode; },
                options: { description: "raster | hybrid | pt | reference (hybrid, pt and reference need DXR 1.1)" } },
            { name: "render.debug", get: () => this.debugView || "off", set: (v: string) => {
                const view = v === "off" || v === "none" ? "" : v;
                if (view !== "" && !DEBUG_VIEWS.includes(view) && view !== "clay") throw new NovaError("NV-CTL-0001", `render.debug: unknown view '${v}'. Views: off, clay, ${DEBUG_VIEWS.filter(Boolean).join(", ")}`);
                this.debugView = view;
            }, options: { description: `debug view: off, clay, ${DEBUG_VIEWS.filter(Boolean).join(", ")}` } },
            { name: "render.denoiser", get: () => this.denoiser, set: (v: string) => {
                if (v !== "auto" && v !== "rr" && v !== "nrd") throw new NovaError("NV-CTL-0001", `render.denoiser: expected auto, rr or nrd, got '${v}'`);
                this.denoiser = v;
            }, options: { description: "hybrid/pt denoiser: auto | rr | nrd" } },
            { name: "render.scale", get: () => this.renderScale, set: (v: number) => { this.renderScale = v; }, options: { min: 0.25, max: this.maxSceneScale, step: 0.05, description: "scene scale per axis. Above 1 uses linear HDR area reduction before post and UI" } },
            { name: "render.toneMapping", get: () => this.toneOp[0], set: (v: string) => { this.toneOp = tone(v); },
                options: { description: `tone mapping: ${TONES.map(t => t[0]).join(" | ")}` } },
            { name: "render.paperWhiteNits", get: () => this.paperWhiteNits, set: (v: number) => { this.paperWhiteNits = v; }, options: { min: 20, max: 1000, step: 1, description: "HDR output: luminance of diffuse white and the UI in nits (203 = BT.2408)" } },
            { name: "render.peakNits", get: () => this.peakNits, set: (v: number) => { this.peakNits = v; }, options: { min: 80, max: 10000, step: 10, description: "HDR output: peak luminance in nits the highlights roll off toward" } },
            { name: "render.exposure", get: () => this.toneMappingExposure, set: (v: number) => { this.toneMappingExposure = v; }, options: { min: 0, max: 64, step: 0.1, description: "exposure multiplier before tone mapping" } },
            { name: "render.raySampleLimit", get: () => this.raySampleLimit, set: (v: number) => { this.raySampleLimit = v; },
                options: { min: raySampleLimitRule.min, description: "biased realtime ray luminance limit before exposure (cd/m²), 0 disables" } },
            { name: "render.reflectionSamples", get: () => this.reflectionSamples, set: (v: number) => { this.reflectionSamples = v; },
                options: { min: reflectionSampleRule.min, max: reflectionSampleRule.max, step: 1, description: "raster and hybrid reflection paths per eligible opaque lobe" } },
            { name: "render.reflectionBounces", get: () => this.reflectionBounces, set: (v: number) => { this.reflectionBounces = Math.round(v); }, options: { min: 0, max: 16, step: 1, description: "segments of a traced reflection ray through smooth surfaces (mirror on mirror depth)" } },
            { name: "render.pt.bounces", get: () => this.pt.bounces, set: (v: number) => { this.pt.bounces = Math.round(v); }, options: { min: 1, max: 16, step: 1, description: "path tracer bounces after the first surface" } },
            { name: "render.lightCulling", get: () => this.lightCulling, set: (v: string) => {
                if (v !== "auto" && v !== "clustered" && v !== "off") throw new NovaError("NV-CTL-0001", `render.lightCulling: expected auto, clustered or off, got '${v}'`);
                this.lightCulling = v;
            }, options: { description: "local light lookup: auto | clustered | off (plain loop over every light)" } },
            flag("render.autoExposure", () => this.autoExposure, (v) => { this.autoExposure = v; }, "automatic exposure"),
            flag("render.gi", () => this.giState?.enabled ?? GlobalIllumination.initialEnabled(), (v) => { this.gi.enabled = v; }, "DDGI probe global illumination"),
            flag("render.ao", () => this.aoState?.enabled ?? extra["ao"]?.enabled ?? true, (v) => { this.ao.enabled = v; }, "ambient occlusion (screen or ray, integrated with cached hybrid GI)"),
            flag("render.ssr", () => this.ssr.enabled, (v) => { this.ssr.enabled = v; }, "screen space reflections (fallback)"),
            flag("render.fog", () => this.fogState?.enabled ?? false, (v) => { this.fog.enabled = v; }, "volumetric fog"),
            flag("render.rtShadows", () => this.rayTracedShadows, (v) => { this.rayTracedShadows = v; }, "ray traced sun and local shadows"),
            flag("render.rtReflections", () => this.rayTracedReflections, (v) => { this.rayTracedReflections = v; }, "ray traced reflections"),
            flag("render.rtGi", () => this.rayTracedGi, (v) => { this.rayTracedGi = v; }, "ray traced diffuse bounce (hybrid mode)"),
            flag("render.hairtrace", () => this.hairTracing.enabled, (v) => { this.hairTracing.enabled = v; }, "traced, accumulated strand hair in raster and hybrid modes"),
            flag("render.sss", () => this.subsurface.enabled, (v) => { this.subsurface.enabled = v; }, "screen space subsurface scattering of skin (raster and hybrid)"),
            flag("render.restirGi", () => this.restirGi.enabled, (v) => { this.restirGi.enabled = v; }, "ReSTIR GI: spatiotemporal reuse of the indirect bounce (path tracing; hybrid too with restirGi.hybrid)"),
            flag("render.caustics", () => this.caustics.enabled, (v) => { this.caustics.enabled = v; }, "caustic photon map (mirrors, metal, glass and water focusing light onto diffuse surfaces)"),
            flag("render.radianceCache", () => this.radianceCache.enabled, (v) => { this.radianceCache.enabled = v; }, "path tracer radiance cache (paths end in a world-space cache instead of being cut off)"),
            flag("render.pt.accumulate", () => this.pt.accumulate, (v) => { this.pt.accumulate = v; }, "path tracer static accumulation"),
            flag("render.frustumCulling", () => this.frustumCulling, (v) => { this.frustumCulling = v; }, "camera frustum culling for visibility and forward draws"),
            flag("render.taaMirrorMotion", () => this.taaMirrorMotion, (v) => { this.taaMirrorMotion = v; }, "reproject moving mirror reflections, 4 bytes/pixel plus 8 for multisampled raster or hybrid mirrors"),
            flag("render.taaDepthRejection", () => this.taaDepthRejection, (v) => { this.taaDepthRejection = v; }, "point TAA disocclusion test, 4 extra bytes per render pixel"),
            flag("render.taa", () => this.antialiasing === "taa" || (typeof this.antialiasing === "object" && "jitter" in this.antialiasing), (v) => { this.antialiasing = v ? "taa" : "none"; }, "standalone TAA, setting replaces spatial sampling. See Renderer.antialiasing to combine them"),
        ];
        for (const effect of this.post.effects) {
            const name = effect.name;
            bindings.push(flag(`render.post.${name}`, () => this.post.get(name)?.enabled ?? false, (v) => {
                const effect = this.post.get(name);
                if (!effect) throw new NovaError("NV-CTL-0001", `Post effect '${name}' is no longer registered`);
                effect.enabled = v;
            }, `post effect ${name}`));
        }
        return bindings;
    }

    /** Directional sun shadows in playable modes. Does not control local lights or reference tracing. */
    sunShadows = true;

    /** Replace directional map fitting once per render when maps are needed. Null uses {@link fitShadowCascades}.
     * Read the live camera and light without editing them. Casters is a private copy of world x,y,z,radius
     * spheres in meters (16 bytes per caster).
     * Return one or more contiguous {@link ShadowCascade} records. Their sizes, planes and projections drive
     * both map sets. The light still supplies receiver settings. Each view including the camera uses one
     * indirect record per instance (at most 65535 × 64 records total). Use sunShadows to disable shadows.
     * @example
     * renderer.shadowCascades = (camera, sun, bounds) => fitShadowCascades(camera, sun, select(bounds));
     * // Or skip fitting entirely with renderer.shadowCascades = () => projections
     */
    shadowCascades: ((camera: PerspectiveCamera, sun: DirectionalLight, casters: Float32Array) => readonly ShadowCascade[]) | null = null;

    /** Resizes the output in pixels (integers in 1..16384), retaining an explicit renderScale. Takes over display sizing even at the current size. */
    resize(width: number, height: number): void {
        checkOutputSize(width, height);
        this.resizeTargets(width, height);
        this.stopResize?.();
        this.stopResize = null;
    }

    private resizeTargets(width: number, height: number): void {
        if (width === this.width && height === this.height) return;
        const scale = this.modeName === "reference" ? 1 : this.scaleOverride ?? this.computeScale(this.qualityName, width, height);
        this.checkSceneSize(width, height, scale);
        this.outputWidth = width;
        this.outputHeight = height;
        this.disposeRenderTargets();
        this.targets.disposeOutput();
        this.scale = scale;
        this.updateRenderSize();
        this.createTargets();
    }

    private get maxSceneScale(): number { return this.upscalerName === "taa" || this.upscalerName === "off" ? 2 : 1; }

    /**
     * Scene scale per axis, 0.25..2. Reference requires 1. Below 1 reconstructs at output size.
     * Above 1 uses spatial supersampling (SSAA, 超采样、首帧抗锯齿、远景细线) with upscaler off or taa.
     * Scene pixels and main buffer costs scale quadratically (2 means 4x). Each dimension is limited to 16384.
     * Optional TAA runs at scene size first, with two extra rgba16float histories. Linear HDR area reduction
     * precedes output-size post, tone mapping and UI. See {@link AreaDownsample} for custom graphs.
     * Resize retains the request. Quality clears it. Dynamic resolution targets at most 1 while active.
     * @effect 提高内部渲染分辨率，为混合光追或光栅画面的几何边缘增加空间采样。Increase internal resolution in hybrid or raster mode to smooth silhouettes without resizing the output.
     * @example renderer.antialiasing = "none"; renderer.renderScale = 2; // spatial only, no temporal history
     */
    get renderScale(): number { return this.scale; }
    set renderScale(value: number) {
        if (!Number.isFinite(value) || value < 0.25 || value > this.maxSceneScale || (this.modeName === "reference" && value !== 1)) {
            throw new NovaError("NV-UPSCALE-0003", "renderScale must be 0.25..2, exactly 1 in reference mode, and values above 1 need upscaler=off or taa");
        }
        this.applyScale(value);
        this.scaleOverride = value;
    }

    private applyScale(value: number, dynamic = false): void {
        if (value === this.scale) return;
        this.checkSceneSize(this.width,this.height,value);
        this.scale = value;
        this.disposeRenderTargets();
        this.updateRenderSize();
        this.targets.createRenderTargets(this.renderWidth, this.renderHeight);
        // Dynamic resolution retains output-sized color and any pending reset, never render-sized depth.
        if (!dynamic) this.history.invalidate("render-size");
    }

    /**
     * Explicit project performance target for opt-in dynamic resolution, measured in GPU milliseconds. 0 (the default) restores the explicit renderScale or the backend scale.
     * A positive budget allows GPU timing to change {@link renderScale}, so use it only when the project deliberately accepts that tradeoff.
     * Values must be finite and non-negative.
     *
     * @example
     * renderer.frameBudget = 1000 / 60;   // Explicitly trade internal resolution for a 16.7 ms GPU target.
     */
    get frameBudget(): number { return this.resolution.frameBudget; }
    set frameBudget(milliseconds: number) {
        if (milliseconds === 0 && this.frameBudget > 0 && this.modeName !== "reference") {
            this.applyScale(this.scaleOverride ?? this.computeScale());
        }
        this.resolution.frameBudget = milliseconds;
    }

    /** Lowest render scale dynamic resolution may choose (finite fraction 0.25 to 1). Default 0.5. Invalid values throw NV-UPSCALE-0003. */
    get minRenderScale(): number { return this.resolution.minRenderScale; }
    set minRenderScale(value: number) { this.resolution.minRenderScale = value; }

    private readonly resolution = new DynamicResolution();
    private readonly memory = new VideoMemoryMonitor();
    /** Video memory usage and budget (MB). `degraded` is a legacy name for budget pressure, not a resolution change. */
    readonly videoMemory = this.memory.videoMemory;

    /**
     * Video memory budget in MB; 0 (the default) = 80% of what the OS currently lets the process use. This informs initial automatic
     * virtual geometry pool sizing. Subsequent pressure is reported and does not shrink the pool or change render scale.
     */
    get vramBudget(): number { return this.memory.vramBudget; }
    set vramBudget(megabytes: number) { this.memory.vramBudget = megabytes; }

    // Hold the previous set through one visibility gap when the projection count is unchanged.
    // Reuse only allocations. Visibility and shading always overwrite every active attachment.
    private prepareLayers(count: number, needed: boolean): void {
        const previous = this.layers ?? this.idleLayers;
        const retain = count > 0 && !needed && this.layers?.color.length === count;
        const motions = needed && (this.sampleEffectsActive || this.hazeMotion) ? count : 0;
        if (previous) while (previous.motion.length > motions) previous.motion.pop()!.dispose();
        this.idleLayers = retain ? previous : undefined;
        this.layers = undefined;
        if (retain) return;
        if (!needed || !count) {
            if (previous) {
                for (const t of previous.color) t.dispose();
                for (const t of previous.depth) t.dispose();
                previous.table.dispose();
            }
            return;
        }
        this.layers = previous ?? { color: [], depth: [], motion: [], table: createBuffer({ size: 64*4, stride: 4,
            usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova coverage outputs" }) };
        const { color, depth, motion } = this.layers;
        while (motion.length < motions) motion.push(this.createMotion());
        while (color.length > count) color.pop()!.dispose();
        while (depth.length > count) depth.pop()!.dispose();
        while (color.length < count) color.push(this.createHdr());
        while (depth.length < count) depth.push(this.createDepth());
    }

    private releaseCoverage(): void {
        this.prepareLayers(0, false);
        this.integrateSky = false;
        for (const texture of this.extraVisibility) texture.dispose();
        this.extraVisibility.length = 0;
        this.skyMatrices?.dispose(); this.skyMatrices = undefined;
        this.visibilityTable = undefined;
        this.coverage.dispose();
    }

    private beginSamples(): void {
        const aa = this.antialiasing;
        this.sampleEffectPasses = 0;
        this.sampleEffectsActive = this.sampleEffects.effects.some(e => e.enabled);
        if (this.sampleEffectsActive && (this.modeName === "reference" || this.lookData))
            throw new NovaError("NV-RENDER-0001", "sampleEffects needs raster, hybrid or pt without look data");
        const mask = this.reflectionSampleMask;
        if (mask !== null && (!(mask instanceof GpuTexture) || mask.disposed || mask.format !== "r8unorm" ||
            mask.depth !== 1 || mask.arrayLayers !== 1 || !(mask.usage & TextureUsage.Sampled) || mask.srvIndex >= 0xffffff))
            throw new NovaError("NV-RENDER-0001", "reflectionSampleMask needs a live sampled 2D r8unorm texture or null");
        this.reflectionMaskRequest = mask;
        this.reflectionRequests.clear();
        for (const [material, count] of this.reflectionSamplesByMaterial) {
            if (!(material instanceof Material)) throw new NovaError("NV-RENDER-0001", "reflectionSamplesByMaterial key must be a Material");
            const error = settingError(reflectionSampleRule, count);
            if (error) throw new NovaError("NV-RENDER-0001", `reflectionSamplesByMaterial material ${material.id} ${error}`);
            this.reflectionRequests.set(material.id, count);
        }
        this.sampleRequests.clear();
        const point = !!aa && typeof aa === "object" && "jitter" in aa;
        const grouped = !!aa && typeof aa === "object" && "coverage" in aa;
        const full = !!aa && typeof aa === "object" && "samples" in aa;
        if (point || grouped || full) {
            for (const key of Object.keys(aa)) {
                if (key !== "temporalBlend" && (point ? key !== "jitter" : grouped ? key !== "coverage" && key !== "perSample" : key !== "samples"))
                    throw new NovaError("NV-RENDER-0001", `unknown antialiasing.${key}, use {jitter, temporalBlend?}, {coverage, perSample?, temporalBlend?} or {samples, temporalBlend}`);
            }
            if (full || aa.temporalBlend !== undefined) checkTemporalBlend(aa.temporalBlend);
        }
        if (aa === "taa" || aa === "none" || point) {
            if (point && (this.modeName === "reference" || this.lookData || this.upscalerName === "dlss" || this.upscalerName === "fsr" || renderConfig.frameGeneration > 1))
                throw new NovaError("NV-RENDER-0001", "antialiasing.jitter needs built-in TAA without reference mode, look data, DLSS, FSR or frame generation");
            const shift = point ? aa.jitter : "halton";
            if (shift !== "halton") checkTemporalJitter(shift);
            if (this.shifts) this.spatial.dispose();
            if (this.shareShading) this.releaseCoverage();
            this.shareShading = false;
            this.temporalWeight = aa === "none" ? undefined : (point ? aa.temporalBlend : undefined) ?? DEFAULT_TEMPORAL_BLEND;
            this.pointShift = shift === "halton" ? undefined : [shift[0], shift[1]];
            this.shifts = null;
            return;
        }
        if (grouped && aa.perSample !== undefined) {
            if (!Array.isArray(aa.perSample)) throw new NovaError("NV-RENDER-0001", "antialiasing.perSample needs an array of materials");
            for (const [i, m] of aa.perSample.entries()) {
                if (!(m instanceof Material)) throw new NovaError("NV-RENDER-0001", `antialiasing.perSample[${i}] needs a Material`);
                this.sampleRequests.add(m);
            }
        }
        const shifts = grouped ? aa.coverage : full ? aa.samples : aa as ProjectionShifts;
        checkShifts(shifts, grouped);
        if ((this.modeName !== "raster" && !(grouped && this.modeName === "hybrid" && !this.rayReconstruction)) || this.lookData || this.upscalerName === "dlss" || this.upscalerName === "fsr" || renderConfig.frameGeneration > 1) {
            throw new NovaError("NV-RENDER-0001", "spatial samples need raster or hybrid NRD with {coverage}, without look data, DLSS, FSR or frame generation");
        }
        if (!grouped && this.shareShading) this.releaseCoverage();
        if ((shifts.length === 1 || (grouped && !this.shareShading)) && this.spatial.count) this.spatial.dispose();
        this.pointShift = undefined;
        this.temporalWeight = grouped || full ? aa.temporalBlend : undefined;
        if (grouped && renderConfig.packageRecording) this.spatial.prepareCombine();
        this.shareShading = grouped;
        this.shifts = shifts.map(([x,y]) => [x,y]);
    }

    /**
     * Observe visible scene materials and known built-in encoding losses using the selected render mode.
     * This reads current CPU objects, without rendering, modifying quality or asserting completeness.
     * @example
     * console.log(JSON.stringify(renderer.inspectMaterials(scene)));
     */
    inspectMaterials(scene: Scene): SceneMaterialSupport { return inspectSceneMaterials(scene, this.modeName); }


    private lastGraphics: GraphicsSnapshot | null = null;
    private lastDrawables: Mesh[] = [];

    /** Frozen snapshot of the last submitted graph, not GPU completion. Null before first render, after failure or disposal.
     * See {@link GraphicsSnapshot} for actual paths, sizes in pixels, timings in ms and logical storage.
     * 阴影闪烁或缺失时，先核对 {@link GraphicsSnapshot.shadowMaps} 与 {@link GraphicsSnapshot.rayTracedShadows}。
     * See {@link GraphicsSnapshot.materialTextureCache} for owned image payload.
     * @effect 检查本帧实际执行的抗锯齿路径、时域重建的历史绑定与降噪重置。Inspect the active antialiasing path, temporal history and denoiser resets for the submitted frame.
     * @effect 查看光照缓存和间接光复用的实际提交状态及未执行原因。Check whether the radiance cache and indirect lighting reuse ran and which settings prevented submission.
     * @effect Inspect materialTextureCache for texture uploads and idle bytes after unloading a scene. 查看换区后贴图绑定、闲置和释放量。
     * @example console.log(renderer.graphicsSnapshot()?.shadowMaps);
     */
    graphicsSnapshot(): GraphicsSnapshot | null { return this.lastGraphics; }

    /** Scene exposure (实际曝光倍率) of the latest successful render, captured when called. Fixed includes
     * physical exposure. The automatic factor starts at 1, nextAutomatic is the histogram result for the
     * next continuous frame. Reads 16 GPU bytes only when metering ran. Diagnostic colors, UI and custom
     * passes may bypass these multipliers. See {@link graphicsSnapshot} for requested and active metering.
     * @example const { frame, multiplier } = await renderer.readExposure();
     */
    async readExposure(): Promise<{ frame: number; fixed: number; automatic: number; multiplier: number; nextAutomatic: number }> {
        const shot = this.lastGraphics;
        if (!shot || this.disposed) throw new NovaError("NV-RENDER-0001", "readExposure needs a completed render on a live Renderer");
        const fixed = shot.exposureScale;
        const state = shot.autoExposure ? new Float32Array(await this.exposureState.read()) : NEUTRAL_EXPOSURE;
        const automatic = state[3]!;
        return { frame: shot.frame, fixed, automatic, multiplier: fixed * automatic, nextAutomatic: state[0]! };
    }

    /** Unit directions of increasing base-map U and V in output pixels (+x right, +y down) at the
     * centroid of a rigid source triangle (zero-based). Uses the last unjittered camera and current
     * object/texture transforms, before wrapping. Null for missing, unsupported or degenerate inputs.
     * Does not test visibility, shader deformation or image content. Call after render, before moving objects.
     * @example const axes = renderer.imageAxes(panel); console.log(axes?.u.x, axes?.v.y, axes?.mirrored);
     */
    imageAxes(mesh: Mesh, triangle = 0): { u: Vector2; v: Vector2; mirrored: boolean } | null {
        const mat = mesh.material, g = mesh.geometry;
        const map = mat instanceof MeshBasicMaterial || mat instanceof MeshStandardMaterial ? mat.map : null;
        if (!this.lastGraphics || this.disposed || !map || mesh instanceof InstancedMesh || "isSkinnedMesh" in mesh ||
            !Number.isSafeInteger(triangle) || triangle < 0 || triangle * 3 + 2 >= g.indexCount) return null;
        const data = geometrySource(g), pos = data.position, uv = map.channel === 0 ? data.uv : data.uv1;
        if (!pos || !uv || (map.channel !== 0 && map.channel !== 1)) return null;
        mesh.updateWorldMatrix(true, false);
        const mvp = new Matrix4().multiplyMatrices(this.prevViewProj, mesh.matrixWorld);
        const index = (i: number) => data.indices?.[triangle * 3 + i] ?? triangle * 3 + i;
        const a = index(0), b = index(1), c = index(2);
        const clip = (i: number) => {
            const j = pos.offset + pos.stride * i;
            return new Vector4(pos.array[j], pos.array[j + 1], pos.array[j + 2], 1).applyMatrix4(mvp);
        };
        const p = clip(a), q = clip(b), r = clip(c);
        const center = p.clone().add(q).add(r).multiplyScalar(1 / 3);
        if (!(center.w > 0 && center.z >= 0 && center.z <= center.w)) return null;
        // Differentiate the perspective divide at the centroid. Common positive factors cancel on normalization.
        const screen = (t: Vector4) => new Vector2((t.x * center.w - center.x * t.w) * Number(this.lastGraphics!.width),
            (center.y * t.w - t.y * center.w) * Number(this.lastGraphics!.height));
        const ab = screen(q.sub(p)), ac = screen(r.sub(p));
        const cos = Math.cos(map.rotation), sin = Math.sin(map.rotation);
        const delta = (i: number) => {
            const j = uv.offset + uv.stride * i, start = uv.offset + uv.stride * a;
            const x = (uv.array[j] - uv.array[start]) * map.repeat[0], y = (uv.array[j + 1] - uv.array[start + 1]) * map.repeat[1];
            return new Vector2(cos * x - sin * y, sin * x + cos * y);
        };
        const d = delta(b), e = delta(c), det = d.x * e.y - e.x * d.y;
        if (!det || !Number.isFinite(det)) return null;
        const u = ab.clone().multiplyScalar(e.y).sub(ac.clone().multiplyScalar(d.y)).multiplyScalar(Math.sign(det)).normalize();
        const v = ac.multiplyScalar(d.x).sub(ab.multiplyScalar(e.x)).multiplyScalar(Math.sign(det)).normalize();
        const area = u.x * v.y - u.y * v.x;
        return Number.isFinite(area) && Math.abs(area) > 1e-8 ? { u, v, mirrored: area < 0 } : null;
    }

    /** Inspect current objects of the last packed mesh list. `imageAxes` samples triangle zero only.
     * Active virtual raster draws appear separately under `virtualGeometry` with the same offset and limit.
     * Compare requested vertex cutouts with protected, waiting or feedback traversal and pool pressure.
     * `rayCutout` identifies packed meshes using tightened acceleration inputs. See {@link Mesh.trimRayCutouts}.
     * `submitted` reads the last GPU table by material ID. Compare `specularAA` and base/coat variance
     * bindings with current material properties. Binding alone does not prove visibility or pixel contribution.
     * Positive `coat` inputs show weight and roughness before texture modulation and filtering.
     * Ray hits use authored roughness. Live via {@link ctl.scene.render}.
     * Attributes list materialized arrays. Optional `audit` scans source triangles once per geometry on this page.
     * @example console.log(renderer.sceneSnapshot(0, 20));
     */
    sceneSnapshot(offset = 0, limit = 100, audit = false): Record<string, unknown> {
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
            throw new NovaError("NV-RENDER-0001", "expected nonnegative offset and limit 1..500");
        }
        if (typeof audit !== "boolean") throw new NovaError("NV-RENDER-0001", "expected boolean audit");
        const reports = new Map<number, GeometryAudit>();
        return { frame: this.info.frame, total: this.lastDrawables.length, offset,
            ...(this.virtualGeometry.active ? {virtualGeometry: this.virtualGeometry.residencySnapshot(offset,limit)} : {}),
            meshes: this.lastDrawables.slice(offset, offset + limit).map((mesh, i) => {
            const slot = this.slots[offset + i]!, mat = mesh.material;
            const flags = this.materialFlags[slot.materialIndex]!, modes = this.normalFilters[slot.materialIndex]!;
            const submitted = {
                materialId: slot.materialId,
                ...(this.coatInputs[2 * slot.materialIndex]! > 0 ? {coat: {
                    weight: this.coatInputs[2 * slot.materialIndex], roughness: this.coatInputs[2 * slot.materialIndex + 1],
                }} : {}),
                primary: this.lastGraphics?.reference ? "reference" : slot.forward ? "forward" : (slot.flags & 32) ? "visibility" : "none",
                specularAA: !!(flags & MATERIAL_SPECULAR_AA), normalVariance: !!(modes & 3), coatNormalVariance: !!(modes & 12),
                perSample: !!(flags & MATERIAL_PER_SAMPLE),
            };
            if (audit && !reports.has(mesh.geometry.id)) reports.set(mesh.geometry.id, auditGeometry(mesh.geometry));
            return { ...(audit ? { audit: reports.get(mesh.geometry.id) } : {}),
                id: mesh.id, name: mesh.name, geometry: mesh.geometry.id, attributes: Object.keys(mesh.geometry.attributes), imageAxes: this.imageAxes(mesh),
                submitted, material: inspectMaterialSupport(mat), textures: Object.keys(mat).filter(key => /^(map|.*Map)$/.test(key) && !!Reflect.get(mat, key)),
                transparent: mat.transparent, alphaTest: mat.alphaTest, castShadow: slot.caster, rayOnly: mesh.rayOnly,
                rayCutout: !!slot.rayGeo, rayEligible: this.lastGraphics?.reference === true || slot.traced, instanceStart: slot.start, instances: slot.count };
        }) };
    }

    private async readSubmittedPose<T extends { frame: number }>(mesh: SkinnedMesh, read: () => Promise<T>) {
        const slot = this.slots[this.lastDrawables.indexOf(mesh)];
        if (this.disposed || !this.lastGraphics || !slot || slot.meshId !== mesh.id || !slot.geo.deformed ||
            slot.geometryId !== mesh.deformedGeometry.id || slot.geometryVersion !== mesh.deformedGeometry.version)
            throw new NovaError("NV-RENDER-0001", "pose readback needs the skinned mesh submitted by the last successful render");
        const frame = this.frameIndex, matrixWorld = new Matrix4().fromArray(this.instStore, slot.start * INSTANCE_FLOATS);
        const snapshot = await read();
        if (snapshot.frame !== frame) throw new NovaError("NV-RENDER-0001", "pose frame does not match the submitted draw");
        return { ...snapshot, matrixWorld };
    }

    /** Read only local XYZ for a contiguous range of the last submitted skinned draw. Zero-based first vertex,
     * positive count, defaults to the remaining vertices. Returns float32 triples in GPU vertex order plus the
     * draw's matrixWorld, frame and skinFrame. readbackBytes reports 12 bytes per vertex, no index copy. Keep ticking.
     * Excludes project shader displacement. See {@link Renderer.readPose} for topology and
     * {@link DeformedGeometry.readPosePositions} for custom views.
     * @example
     * const { positions, matrixWorld } = await renderer.readPosePositions(mesh, first, count);
     * const point = new Vector3().fromArray(positions).applyMatrix4(matrixWorld);
     */
    async readPosePositions(mesh: SkinnedMesh, first = 0, count?: number) {
        return this.readSubmittedPose(mesh, () => mesh.deformedGeometry.readPosePositions(this.resources, first, count));
    }

    /** Read selected local vertex fields from this view's last skinned draw (局部姿态回读), including held frames.
     * Returns compact float32 attributes, merged ranges, readbackBytes, rangeUploadBytes, matrixWorld, frame and skinFrame.
     * Pass a previous snapshot as target to patch only those fields. Keep vertex order fixed. No index copy or
     * project shader displacement. See {@link DeformedGeometry.readPoseChannels} and {@link VertexSelection}.
     * @example
     * const { geometry } = await renderer.readPose(mesh);
     * // After a later render with known edits:
     * const { matrixWorld } = await renderer.readPoseChannels(mesh, { channels: ["position", "normal"], ranges: edits }, geometry);
     */
    async readPoseChannels(mesh: SkinnedMesh, selection: VertexSelection = {}, target?: BufferGeometry) {
        return this.readSubmittedPose(mesh, () => mesh.deformedGeometry.readPoseChannels(this.resources, selection, target));
    }

    /** Read the last submitted {@link SkinnedMesh} pose for this view, including a held frame. The world
     * matrix comes from that draw. By default returns an independent editable local-space snapshot, suitable for
     * {@link Raycaster}, {@link MeshSurfaceSampler} or {@link EditableMesh.toStaticMesh}. Pass "positions" for
     * collision without shading data. Use {@link Renderer.readPoseChannels} for sparse updates without topology.
     * For streaming pass a dedicated new BufferGeometry() as target. Overwrites its contents on completion.
     * Await before reuse. readbackBytes reports vertex and index transfers. See {@link DeformedGeometry.readPose} for costs, retained channels and custom views.
     * No implicit readback or displacement by project shaders. NV-RENDER-0001 rejects absent or stale draws.
     * @example
     * const { geometry, matrixWorld } = await renderer.readPose(mesh);
     * const surface = new MeshSurfaceSampler(geometry, { transform: matrixWorld });
     * // On a later frame, reuse geometry when the previous pose is no longer needed.
     * await renderer.readPose(mesh, "all", geometry);
     */
    async readPose(mesh: SkinnedMesh, channels: PoseChannels = "all", target?: BufferGeometry): Promise<{ frame: number; skinFrame: number; geometry: BufferGeometry; matrixWorld: Matrix4; readbackBytes: number }> {
        return this.readSubmittedPose(mesh, () => mesh.deformedGeometry.readPose(this.resources, channels, target));
    }

    private requireRenderPixel(query: string, x: number, y: number): void {
        if (this.disposed || !this.pixelsReady || !this.lastGraphics || this.lastGraphics.reference || this.modeName !== this.lastGraphics.mode ||
            this.renderWidth !== this.lastGraphics.renderWidth || this.renderHeight !== this.lastGraphics.renderHeight) {
            throw new NovaError("NV-RENDER-0001", `${query} needs a current raster, hybrid or pt frame`);
        }
        if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y) || x < 0 || y < 0 || x >= this.renderWidth || y >= this.renderHeight) {
            throw new RangeError("pixel outside render resolution");
        }
    }

    /** Read final raster depth at a top-left integer render pixel, including depth-writing forward shaders.
     * Returns reverse-Z (0 = clear) and world metres at the last spatial sample, using its jittered projection.
     * Transparent layers, UI and post do not write this depth. The point can belong to a different surface
     * than {@link Renderer.inspectPixel}. Call after render and keep ticking. One dispatch and 4 bytes read back.
     * @example const { frame, point } = await renderer.inspectDepth(x, y); */
    async inspectDepth(x: number, y: number): Promise<{ frame: number; depth: number; point: Vector3 | null }> {
        this.requireRenderPixel("inspectDepth", x, y);
        const frame = this.frameIndex, width = this.renderWidth, height = this.renderHeight;
        const inverse = new Matrix4().fromArray(this.frameFloats, 48);
        this.depthProbe ??= createComputePipeline({file:"nova/inspect_depth.slang",entry:"main",name:"nova inspect depth"});
        this.depthResult ??= createBuffer({size:4,usage:BufferUsage.Storage | BufferUsage.CopySrc,name:"pixel depth"});
        this.depthProbe.dispatch({depth:this.depth,pixel:[x,y],result:this.depthResult.uav},[1]);
        const depth = new Float32Array(await this.depthResult.read())[0]!;
        const point = depth === 0 ? null : new Vector3((2*x+1)/width-1, 1-(2*y+1)/height, depth).applyMatrix4(inverse);
        return { frame, depth, point };
    }

    /** Read one opaque visibility winner at integer render pixels (origin top left). One compute dispatch and 20 bytes of GPU readback.
     * Excludes forward overlays, UI and post. Use {@link Renderer.inspectDepth} for final raster depth. Mesh and virtual hits include objectId, submitted slot (instance) and
     * instanceKey from {@link InstancedMesh.setInstanceKeys}. Virtual hits include cluster and cluster-local triangle.
     * Call after render and keep ticking.
     * @example renderer.inspectPixel(0, 0).then(console.log);
     */
    async inspectPixel(x: number, y: number): Promise<PixelInspection> {
        const frame = this.frameIndex;
        this.requireRenderPixel("inspectPixel", x, y);
        // Range layout and draw IDs stay immutable until the arrays are replaced. No per-query scene copy.
        const ranges = this.slots, virtualRanges = this.virtualGeometry.instanceRanges;
        this.inspectPipeline ??= createComputePipeline({file:"nova/inspect_pixel.slang",entry:"main",name:"nova inspect pixel"});
        this.inspectResult ??= createBuffer({size:20,usage:BufferUsage.Storage | BufferUsage.CopySrc,name:"pixel identity"});
        this.inspectPipeline.dispatch({visibility:this.visibility,instances:this.instanceBuffer!,pixel:[x,y],
            tableIndex:this.virtualGeometry.tableIndex,result:this.inspectResult.uav},[1]);
        const [tag,triangle,index,instanceKey,cluster] = new Uint32Array(await this.inspectResult.read());
        if (!tag) return { frame, kind: "empty" };
        const virtual = !!(tag & 0x80000000);
        const list = virtual ? virtualRanges : ranges;
        let lo = 0, hi = list.length;
        while (lo < hi) {
            const mid = (lo+hi) >>> 1;
            if (list[mid].start <= index) lo = mid+1;
            else hi = mid;
        }
        const range = list[lo-1];
        if (!range || index >= range.start + range.count) throw new NovaError("NV-RENDER-0001", "visibility index not present in submitted instances");
        const hit = { frame, triangle, instance: index - range.start, instanceKey, start: range.start, count: range.count, materialId: range.materialId };
        return "meshIndex" in range ? { kind:"virtual", tag, cluster, objectId:range.objectId, meshIndex:range.meshIndex, ...hit } :
            { kind:"mesh", objectId:range.meshId, geometryId:range.geometryId, ...hit };
    }

    private get supportsReflectionBudget(): boolean {
        return (this.modeName === "raster" || this.modeName === "hybrid") && !this.lookData;
    }

    private get budgetedReflections(): boolean {
        return this.supportsReflectionBudget && this.reflectionsActive && this.hasGeometry;
    }

    private collectGraphics(geometryUploadBytes: number, positionHistoryVertices: number, geometryRangeUploadBytes: number) {
        const reference = this.modeName === "reference";
        const vendor = this.upscalerName === "dlss" || this.upscalerName === "fsr";
        const budgetedReflections = this.budgetedReflections;
        const reflectionBudget = new Uint32Array(this.envData.buffer)[23]!;
        const mask = this.reflectionMaskRequest;
        const ao = reference ? null : this.rtaoActive ? "ray" : this.aoActive ? "screen" : null;
        return {
            ...this.info,
            /** Current CPU instance records, excluding history-only resets. See {@link Renderer.accelStats} for ray builds. */
            packedInstances: this.packedInstances,
            /** Geometry cache CPU payload queued this render, excluding instances, materials, GPU deformation and acceleration structures. See {@link BufferAttribute.markUpdated}. */
            geometryUploadBytes,
            /** Additional logical acceleration input bytes shared across matching {@link Mesh.trimRayCutouts} instances. */
            rayCutoutBytes: this.cutouts.bytes,
            /** New cutout input bytes uploaded this frame, separate from geometryUploadBytes. */
            rayCutoutUploadBytes: this.cutouts.uploads,
            /** Triangles projected on the GPU this frame for initial builds or changed poses. Shared instances count once. */
            rayCutoutUpdatedTriangles: this.cutouts.triangles,
            /** Interval metadata for geometry and motion, additional to geometryUploadBytes. */
            geometryRangeUploadBytes,
            // Counts of material table entries, including culled/ray-only entries. No claim of pixel coverage.
            specularAAMaterials: this.resources.specularAAMaterials,
            normalVarianceMaterials: this.resources.normalVarianceMaterials,
            /** Unique bound normal statistics (bytes). RG8 for automatic RGBA8 mips, RGBA8 for trilinear BC5, both from mip 1. */
            normalDirectionBytes: this.resources.normalDirectionBytes,
            /** Renderer-owned material and decal image payload. Cached across all views in the current and previous rendered simulation frames.
             * directionBytes is included in boundBytes + idleBytes. Uploads and releases cover this submission.
             * Excludes view buffers, borrowed/virtual images, alignment and deferred device destruction. */
            materialTextureCache: this.resources.finishTextureFrame(),
            /** GPU positions written for CPU mesh motion, including initialization. */
            positionHistoryVertices,
            trackVertexMotion: this.trackVertexMotion,
            /** Requested switch. Compare with {@link GraphicsSnapshot.ao}. */
            aoRequested: this.ao.enabled,
            /** Separate visibility path submitted. A submission need not affect every pixel or the final image. */
            ao,
            /** Hybrid GI already accounts for occlusion through the radiance cache. No separate AO pass is needed. */
            aoIntegrated: this.aoIntegrated,
            /** Actual float32 input to the separate visibility pass. */
            aoRadiusMeters: ao ? Math.fround(this.ao.radius) : null,
            /** Requested budget in MB. Zero selects automatic sizing. See {@link Renderer.vramBudget}. */
            vramBudgetMB: this.vramBudget,
            /** Last successful device reading, refreshed every sixteen frames or after a budget change. */
            videoMemory: this.memory.snapshot(this.frameIndex - 1),
            toneMapping: this.toneOp[0], requestedMode: renderConfig.mode, mode: this.modeName, packageModes: renderConfig.packageModes,
            upscaler: reference || this.lookData ? "off" : vendor ? this.upscalerName : this.temporal ? "taa" : this.upscaling ? "spatial" : "off",
            /** Linear HDR area reduction or null. See {@link Renderer.renderScale}. */
            downsample: this.reducing ? "area" : null,
            denoiser: this.hybridLike ? (this.rayReconstruction ? "rr" : "nrd") : null,
            /** Sky projections integrated from visibility without color layers, null otherwise. */
            spatialSkySamples: this.integrateSky ? this.shifts!.length : null,
            /** Projections processed by the enabled sampleEffects stack, including single-point draws. */
            sampleEffectPasses: this.sampleEffectPasses,
            /** Projections receiving haze before averaging, including shared surface evaluation. */
            hazePasses: this.hazePasses,
            /** Coverage applies the volumes in surface shading instead of separate per-projection passes. */
            hazeInResolve: this.surfaceHaze && this.hazePasses > 0,
            /** Number of composited layers. */
            spatialLayers: this.layers ? this.layers.color.length + 1 : 0,
            /** Extra color and depth held for one render after forward draws disappear at the same sample count. */
            spatialIdleBytes: this.renderWidth * this.renderHeight * 12 * (this.idleLayers?.color.length ?? 0),
            /** Low bits in packed r32uint extra visibility, 0 for rg32uint, null without extra visibility. See {@link CoverageSamples.packedBits}. */
            spatialVisibilityInstanceBits: this.extraVisibility.length ? this.visibilityBits ?? 0 : null,
            /** Extra active images beyond one sample (visibility, depth, motion, HDR layers and sum), excluding effect scratch, descriptors and driver padding. */
            spatialScratchBytes: this.renderWidth * this.renderHeight * ((this.visibilityBits ? 4 : 8) * this.extraVisibility.length +
                12 * (this.layers?.color.length ?? 0) + 4 * (this.layers?.motion.length ?? 0) + (this.spatial.count ? 16 : 0)),
            /** Full passes (sample), shared coverage (centroid), coverage with overrides (selective) or null. */
            spatialShading: !this.shifts ? null : !this.shareShading ? "sample" : this.sampleMaterialIds.size ? "selective" : "centroid",
            /** Reset flag sent to NRD, null when skipped. Coverage keeps lighting history even without color TAA. */
            nrdReset: this.nrdReset,
            /** Hybrid coverage denoises only the group containing the last projection. Other surfaces retain independent noisy lighting. */
            hybridCoverageGuide: this.shareShading && this.hybridLike && this.hasGeometry ? this.shifts!.length - 1 : null,
            /** Selected material IDs in coverage mode. Compare {@link GraphicsSnapshot.spatialPerSampleBound}. */
            spatialPerSampleRequested: this.shareShading ? Object.freeze(Array.from(this.sampleRequests, m => m.id)) : null,
            /** Matching visibility materials before GPU culling in coverage mode. Does not count visible pixels. */
            spatialPerSampleBound: this.shareShading ? Object.freeze([...this.sampleMaterialIds]) : null,
            /** Single-point TAA current weight at rest. Weight 1 skips history and seeds the next frame. Null outside this path. */
            pointTemporalBlend: !vendor && this.temporal && !this.shifts ? this.temporalWeight : null,
            /** Integrated TAA current weight at rest. Weight 1 skips history and seeds the next frame. Null outside this path. */
            spatialTemporalBlend: this.shifts ? this.temporalWeight ?? null : null,
            spatialSamples: this.shifts?.length ?? null,
            /** Projection shifts in render pixels, in submission order. Last supplies depth and inspection. Motion uses its surface, at its centroid if shared. */
            spatialShiftsPx: this.shifts && Object.freeze(this.shifts.map(pair => Object.freeze(pair))),
            /** Horizontal projection shift in render pixels, positive right. */
            jitterXPx: this.jitter[0],
            /** Vertical projection shift in render pixels, positive down. */
            jitterYPx: this.jitter[1],
            /** Whether {@link TemporalResolve} received a previous frame, null for other paths. Pixels may reject history. */
            taaHistoryBound: this.history.bound,
            /** Packed inputs are unchanged and history is bound. Check taaStableTiles for local lighting still settling. */
            taaStableInputs: this.stableHistory,
            /** Two uint32 masks for local reuse (8 by 8, top-left first), null without a local transition. */
            taaStableTiles: this.stableTiles ?? null,
            /** Previous depth supplied to point TAA for disocclusion detection. */
            taaDepthBound: this.history.depthBound,
            /** Requested setting even when the active path cannot consume previous depth. */
            taaDepthRequested: this.depthRequested,
            /** Extra depth payload in bytes, excluding resource alignment and driver metadata. */
            taaDepthBytes: this.history.depthBytes,
            /** The ordered pre-resolve effect instances changed. This rejects the old color history for this frame. */
            temporalEffectsChanged: reference || this.lookData ? null : this.temporalEffectsChanged,
            /** Fixed exposure ratio applied to bound TAA history, null when unused. */
            taaHistoryScale: this.history.scale,
            /** GPU metering also adjusts bound history by current / previous automatic multiplier. */
            taaAutoExposure: this.history.autoExposureBound,
            autoExposureRequested: this.autoExposureRequested,
            /** Histogram metering used for this frame. See {@link Renderer.readExposure} for actual factors. */
            autoExposure: !!this.frameFloats[106],
            debugView: this.debugView, exposureScale: this.frameFloats[107]!,
            hdr: this.canvasHdr ? Object.freeze({ format: this.hdrFormat, paperWhiteNits: this.paperWhiteNits, peakNits: this.peakNits }) : null,
            quality: this.qualityName, renderScale: this.scale, requestedScale: this.scaleOverride ?? null, frameBudgetMs: this.frameBudget,
            width: this.width, height: this.height, renderWidth: this.renderWidth, renderHeight: this.renderHeight,
            /** Actual resolve pipeline switches, null in reference mode. */
            resolveDefines: this.resolveDefines,
            /** CPU pipeline creation this render including cache access. Null on renderer reuse or no resolve. */
            resolveCreateMs: this.resolveCreateMs,
            /** Extra package pipeline only, without hair, eye, skin accumulation or screen scattering. CPU cost is separate from resolveCreateMs. Record other combinations explicitly. See {@link renderConfig}. */
            resolvePrepared: this.resolvePrepared,
            /** Enabled camera-path accumulation for hair and skin/eyes. Does not count visible pixels, path tracing samples or secondary ray hits. See {@link HairTracing}. */
            tracedMaterials: Object.freeze([...(this.traceModels & TRACE_HAIR ? ["hair"] : []), ...(this.traceModels & TRACE_SKIN_EYE ? ["skin/eye"] : [])]),
            rayTracingSupported: SceneAccel.supported, reference,
            /** Sun ray path, null in reference mode. Maps can supplement rays for untraced casters. See {@link GraphicsSnapshot.shadowMaps}. */
            rayTracedShadows: reference ? null : this.sunRayActive,
            /** Dedicated solar reconstruction for eligible hybrid receivers. Excludes traced hair and screen SSS. Null for raw rays, maps, debug and external reconstruction. */
            sunShadowReconstruction: this.sigmaSun ? "sigma" : null,
            /** Submitted hybrid rough reflection guide. The 5x5 pass changes tracking distances only, never radiance or ray count. */
            reflectionDistanceReconstruction: this.reflectionGuide ? "nearest5x5" : null,
            /** Uploaded half-angle of the directional light, in radians. Null without a sun. See {@link DirectionalLight.angularSize}. */
            sunAngularRadius: this.frameFloats[99] ? this.frameFloats[95]! : null,
            /** Directional depth sets retained for the full scene, untraced casters or one idle render. Logical depthBytes exclude driver padding.
             * Cascades report draws before GPU culling, size in texels, depth range and blend start through far distance in meters.
             * 阴影精度取决于投影范围。遮挡物投影窄于 texelMeters 时可能漏失。See {@link DirectionalLight.shadow}.
             * receiverSettings gives {@link DirectionalShadowMaps.receiverSettings} as uploaded, not which taps actually ran.
             * rotationRadians is null for custom projections without an angle. Does not count surviving casters or sampled pixels. */
            shadowMaps: Object.freeze([shadowSnapshot(this.shadows, this.shadowPasses, this.rtSun),
                this.fullSunMaps && shadowSnapshot(this.fullSunMaps, this.fullPasses)].filter(m => m != null)),
            /** Hybrid/pt camera transmission path, null in reference mode. */
            rayTracedTransmission: reference ? null : this.transmissionActive,
            /** Project budget, independent of the active rendering path. */
            reflectionSamplesRequested: this.reflectionSamples,
            taaMirrorMotion: this.taaMirrorMotion,
            mirrorMotion: this.mirrorGuide !== null,
            mirrorLayerBytes: this.mirrorLayer ? this.renderWidth * this.renderHeight * 8 : 0,
            mirrorMotionBytes: this.mirrorGuide ? this.renderWidth * this.renderHeight * 4 : 0,
            /** Requested scene-linear cap per realtime ray sample. Zero disables it. */
            raySampleLimitRequested: this.raySampleLimit,
            /** Float32 submitted to realtime shaders, null in reference mode. Does not prove any ray exceeded it. */
            raySampleLimit: reference ? null : this.frameFloats[105]!,
            /** Default raster or hybrid paths per distinct eligible opaque reflection lobe, null when inapplicable. */
            reflectionSamples: budgetedReflections ? reflectionBudget & 255 : null,
            /** {@link Renderer.reflectionSampleMask} resource ID and mip-0 dimensions. Bound reports a submitted
             * descriptor, not sampled values, surviving pixels or paths actually traced. */
            reflectionSampleMask: mask && Object.freeze({texture: String(mask.id), width: mask.width, height: mask.height,
                bound: budgetedReflections && (reflectionBudget >>> 8) === mask.srvIndex + 1}),
            /** {@link Renderer.reflectionSamplesByMaterial} by Material.id. Bound is the submitted budget before culling,
             * null outside active raster or hybrid reflections or for absent, forward, unlit or ray-only inputs.
             * A binding cannot prove a pixel passed roughness, visibility or shader tests. */
            reflectionSampleOverrides: Object.freeze(Array.from(this.reflectionRequests, ([materialId, requested]) =>
                Object.freeze({ materialId, requested, bound: budgetedReflections ? this.reflectionBindings.get(materialId) ?? null : null }))),
            rayTracedReflections: reference ? null : this.reflectionsActive, rayTracedGi: reference ? null : this.rtGiActive,
            /** Project switch before PT forces a bounce or the active path excludes it. */
            rayTracedGiRequested: this.giRequested,
            /** Indirect bounce reuse. Route explains eligibility. Submitted means commands recorded, not pixel contribution.
             * History is null without submission, false for current-only input, true for previous reservoir enabled. */
            restirGi: Object.freeze({ route: this.reuseRoute, submitted: this.restirGi.ran, history: this.restirGi.historyBound }),
            /** Cache update eligibility and actual dispatch, independent of per-ray hits. */
            radianceCache: Object.freeze({ route: this.cacheRoute, submitted: this.cacheRan }),
            /** Direct lighting reuse only. For indirect bounce reuse see {@link GraphicsSnapshot.restirGi}. */
            restir: !reference && this.restirDI.ran,
            /** 发光网格提交三角形数，含实例。Area samples submitted to the light grid, before visibility and candidate selection. */
            restirEmissiveTriangles: !reference && this.restirDI.ran ? this.restirDI.emissiveTriangles : 0,
            /** 本帧发光三角形缓冲上传字节数。Queued emitter record bytes, independent of visibility and GPU execution. */
            restirEmissiveUploadBytes: this.restirDI.emitterUploadBytes,
            /** NRD received an estimate of irradiance change at previous receivers before visibility.
             * Same light layout, 1–64 changed cloud points and valid history. One R8 texel per render pixel,
             * allocated on demand. Does not measure rejected weight or shadow motion. */
            nrdLightConfidence: this.nrdReset === false && !!this.restirDI.confidence,
            /** Independent direct light sampling is bound for non-guide surfaces. Does not count actual edge hits. */
            coverageLightSampling: !reference && this.restirDI.ran && this.shareShading && this.shifts!.length > 1,
            ssr: !reference && this.ssrActive,
            /** Previous exposed image bound for screen-space reflection queries. Zero exposure and missed rays yield no hit. */
            ssrHistoryBound: this.ssrActive && !this.currentSsr && this.ssr.historyBound,
            /** Requested source. A disabled or inapplicable feature submits no source pass. */
            ssrRequestedSource: this.ssr.source,
            /** Actual bound source, null on disabled or missing capture. Does not imply a successful ray hit. */
            ssrSource: this.ssrActive && this.ssr.historyBound ? (this.currentSsr ? "current" : "previous") : null,
            /** Additional opaque shading dispatches submitted to obtain current-frame screen reflections. */
            ssrSourcePasses: this.ssrPasses,
            /** SSR scheduling decision and upper bounds per shaded surface, not measured hits or isolated GPU time. */
            ssrRoute: reference ? "reference" : this.ssrRoute,
            ssrRayBudget: this.ssrActive ? this.ssr.samples : 0,
            ssrStepsPerRay: this.ssrActive ? this.ssr.maxSteps : 0,
            volumetricFog: reference || this.lookData ? null : !!this.fogState?.enabled,
            /** Current grid contribution on valid reprojection. 1 disables reuse, null outside real-time fog. */
            fogCurrentWeight: !reference && !this.lookData && this.fogState?.enabled && !this.fogState.reference
                ? this.fogState.currentWeight : null,
            rayTracedFog: reference || this.lookData ? null : this.fogRayActive,
            fogSunRays: reference || this.lookData ? null : this.fogRayActive && this.fogSunRt && !!(this.fogState?.reference || this.fogState?.rayTracedSun),
            fogLocalRays: reference || this.lookData ? null : this.fogRayActive && !!this.fogState?.localShadows,
        } as const;
    }

    private publishGraphics(geometryUploadBytes: number, positionHistoryVertices: number, geometryRangeUploadBytes: number): void {
        this.lastGraphics = Object.freeze(this.collectGraphics(geometryUploadBytes, positionHistoryVertices, geometryRangeUploadBytes));
        this.pixelsReady = !this.lastGraphics.reference;
        if (this.presenting) publishFrame(this, this.lastGraphics);
    }

    /**
     * See {@link RenderMode}. The reference renders at output resolution without upscaling or temporal anti-aliasing.
     * Leaving it discards the accumulated samples and GPU resources, not the settings on {@link reference}.
     *
     * @example
     * renderer.mode = "reference";
     * renderer.reference.spp = 1024;   // collect 1024 samples per pixel, then hold the image
     */
    get mode(): RenderMode { return this.modeName; }
    set mode(value: RenderMode) {
        if (renderConfig.packageModes.length && !renderConfig.packageModes.includes(value)) {
            throw new NovaError("NV-RENDER-0001", `mode=${value} was not shipped; check graphics.modes`);
        }
        if (value === this.modeName) return;
        if ((value === "hybrid" || value === "pt") && !SceneAccel.supported) {
            throw new NovaError("NV-RENDER-0006", `renderer.mode = "${value}" needs a GPU with DXR 1.1 ray queries; this one has none (run nova doctor)`);
        }
        if (value === "reference" && !ReferenceTracer.supported) {
            throw new NovaError("NV-RENDER-0006", "renderer.mode = \"reference\" needs a GPU with DXR 1.1 ray queries; this one has none (run `nova doctor`)");
        }
        if (value !== "raster" && value !== "hybrid" && value !== "pt" && value !== "reference") {
            throw new NovaError("NV-RENDER-0001", `unknown renderer mode: ${value}`);
        }
        const scale = value === "reference" ? 1 : this.scaleOverride ?? this.computeScale(this.qualityName, this.width, this.height, value);
        this.checkSceneSize(this.width,this.height,scale);
        if (this.modeName === "reference") this.refTracer?.dispose();
        this.modeName = value;
        if (value !== "hybrid" && value !== "pt") { this.hybridTargets?.dispose(); this.hybridTargets = null; }
        if (value !== "pt") this.ptAccum.dispose();
        if (this.pathState.length && value !== "pt" && value !== "reference") this.pathState = new Uint32Array(0);
        if (value !== "pt" && value !== "hybrid") { this.radianceCache.dispose(); this.restirGi.dispose(); }
        this.hybridReset = true;
        this.ssr.reset();
        this.applyScale(scale);
        this.history.invalidate("mode");
    }

    /**
     * Dynamic diffuse global illumination: a camera following grid of ray traced light probes that gives diffuse indirect light and sky
     * visibility to every surface. On by default where the GPU has DXR 1.1; `renderer.gi.enabled = false` turns it off.
     */
    get gi(): GlobalIllumination {
        return this.giState ??= new GlobalIllumination();
    }

    /** Persistent settings and current sample progress of the reference path tracer. Only reference mode accumulates samples. */
    get reference(): ReferenceTracer {
        return this.refTracer ??= new ReferenceTracer();
    }

    /** The upscaler that runs for this renderer. */
    get upscaler(): Upscaler { return this.upscalerName; }

    /** Assigning a quality preset clears manual renderScale and asks the active backend for its scale. */
    get quality(): UpscalerQuality { return this.qualityName; }
    set quality(value: UpscalerQuality) {
        if (value === this.qualityName && this.scaleOverride === undefined) return;
        const scale = this.computeScale(value);
        if (this.upscalerName === "dlss") this.setDlssQuality(value);
        this.qualityName = value;
        this.scaleOverride = undefined;
        this.applyScale(scale);
    }

    private setDlssQuality(quality: UpscalerQuality): void {
        const reply = nativeService("upscaler", { op: "set", quality });
        if (reply.quality !== quality) throw new NovaError("NV-UPSCALE-0003", String(reply.message ?? "DLSS quality was not applied"));
        (renderConfig as { quality: UpscalerQuality }).quality = quality;
    }

    /**
     * Requested display frames per rendered frame: integer 1 (off) to 4. Invalid or unavailable requests throw
     * NV-UPSCALE-0003. A hardware limit discovered after presentation fails the run instead of lowering the multiplier.
     * @example
     * renderer.frameGeneration = 1;
     */
    get frameGeneration(): number { return renderConfig.frameGeneration; }
    set frameGeneration(frames: number) {
        const reply = nativeService("upscaler", { op: "set", frameGeneration: frames });
        if (reply.error || reply.frameGeneration !== frames) {
            throw new NovaError("NV-UPSCALE-0003", String(reply.message ?? "frame generation was not applied"));
        }
        Object.assign(renderConfig, { frameGeneration: frames, reflex: reply.reflex });
    }

    /**
     * User interface layer composed over the finished image: an `rgba8unorm` texture of the output size ({@link width} x {@link height}) with
     * `Sampled` usage, sRGB encoded, straight (non-premultiplied) alpha. Draw the interface into it every frame before {@link render}.
     * After resizing, supply an output-sized layer or set null before rendering. A mismatch raises NV-UI-0001 rather than
     * implicitly cropping, stretching or passing an invalid extent to frame generation. The project owns the texture.
     * With a layer the scene is tone mapped into its own "HUD-less" image first, which frame generation interpolates separately from the
     * interface, so text stays sharp and does not ghost while the camera moves. Set `null` to remove the layer.
     */
    get ui(): GpuTexture | null { return this.uiLayer; }
    set ui(texture: GpuTexture | null) {
        this.uiLayer = texture;
        if (texture && !this.uiPipeline) this.uiPipeline = new UiComposite();
    }

    /** @internal Registers a UI layer owner. The owner is framed automatically immediately before render(). */
    attachUiFrame(callback: () => void): () => void {
        this.uiFrameHooks.add(callback);
        return () => void this.uiFrameHooks.delete(callback);
    }

    private frameAttachedUi(): void {
        for (const callback of [...this.uiFrameHooks]) callback();
        const layer = this.uiLayer;
        if (layer && (layer.width !== this.width || layer.height !== this.height)) {
            throw new NovaError("NV-UI-0001", `renderer.ui is ${layer.width}x${layer.height}; expected ${this.width}x${this.height}. Resize or replace the layer before render(), or set renderer.ui = null.`);
        }
    }

    /** The tone mapped scene without the user interface (the image frame generation interpolates); null without a {@link ui} layer. */
    get hudlessTexture(): GpuTexture | null { return this.uiLayer ? this.hudlessTarget(false) : null; }

    /** Borrowed HDR image before UI (same encoding as hdrOutputTexture); null without HDR or a UI layer. */
    get hdrHudlessTexture(): GpuTexture | null { return this.canvasHdr && this.uiLayer ? this.hudlessTarget(true) : null; }

    private hudlessTarget(hdr: boolean): GpuTexture {
        if (hdr) return this.hudlessHdr ??= createTexture({ width: this.width, height: this.height, format: "rgba16float", usage: TextureUsage.Storage | TextureUsage.Sampled, name: "nova hudless hdr" });
        return this.hudless ??= createTexture({ width: this.width, height: this.height, format: "rgba8unorm", usage: TextureUsage.Storage | TextureUsage.Sampled, name: "nova hudless" });
    }

    /** Render scale the current upscaler and quality ask for at the current output size. */
    private computeScale(quality = this.qualityName, width = this.width, height = this.height, mode = this.modeName): number {
        if (typeof quality !== "string" || !Object.prototype.hasOwnProperty.call(FSR_SCALE, quality)) throw new NovaError("NV-UPSCALE-0003", `unknown quality: ${quality}`);
        if (mode === "reference" || this.upscalerName === "off" || this.upscalerName === "taa" || quality === "dlaa") return 1;
        if (this.upscalerName === "fsr") return FSR_SCALE[quality];
        const reply = nativeService("upscaler", { op: "optimal", quality, width, height });
        const w = reply.width as number, h = reply.height as number;
        if (!(w >= width / 4 && h >= height / 4 && w <= width && h <= height)) {
            throw new NovaError("NV-UPSCALE-0003", String(reply.message ?? "invalid DLSS render size"));
        }
        return w / width;
    }

    /** True when the temporal pass produces an image larger than the one that was rendered. */
    get upscaling(): boolean { return this.renderWidth < this.width || this.renderHeight < this.height; }
    private get reducing(): boolean { return this.renderWidth > this.width || this.renderHeight > this.height; }

    private checkSceneSize(width: number, height: number, scale: number): void {
        if (Math.round(Math.max(width,height)*scale) > 16384) {
            throw new NovaError("NV-RENDER-0001", `renderScale ${scale} at ${width}x${height} exceeds the 16384 pixel scene limit`);
        }
    }

    private updateRenderSize(): void {
        this.internalWidth = Math.max(Math.min(16,this.width), Math.round(this.width*this.scale));
        this.internalHeight = Math.max(Math.min(16,this.height), Math.round(this.height*this.scale));
    }

    private disposeRenderTargets(): void {
        // Recreating the same dimensions does not restore the submitted attachments.
        this.pixelsReady = false;
        this.releaseCoverage();
        this.history.releaseRenderSize();
        this.mirrorGuide?.dispose(); this.mirrorGuide = null;
        this.releaseMirrorLayer();
        this.targets.disposeRenderTargets();
    }

    private disposed = false;
    private presenting = true;

    /** Runs `callback(timeMs)` every frame (Three.js `setAnimationLoop`); pass null to stop. */
    setAnimationLoop(callback: ((timeMs: number) => void) | null): void {
        this.stopLoop?.();
        this.stopLoop = null;
        this.animationLoop = callback;
        if (callback) this.stopLoop = onFrame(() => this.animationLoop?.(time.elapsed * 1000));
    }

    /** Borrowed SDR output including UI (sRGB rgba8). Reacquire after resize. For supersampled output
     * see {@link Renderer.renderScale} or use {@link AreaDownsample.presentSrgb} for a custom final blit. */
    get outputTexture(): GpuTexture { return this.canvas; }

    /** Borrowed HDR output including UI, or null if disabled. rgba16float encoded as hdrFormat (scRGB or PQ).
     * Reacquire after resize. With present:false, present both SDR and HDR when capturing SDR and displaying HDR. */
    get hdrOutputTexture(): GpuTexture | null { return this.canvasHdr; }

    /** Render scene and camera. Set present:false at construction to control subsequent processing and presentation.
     * With {@link Renderer.trackVertexMotion}, CPU edits on consecutive rasterized draws with stable topology use prior positions.
     * {@link GpuGeometryCache.commitMotion} is automatic here. Each render advances this renderer's history. */
    render(scene: Scene, camera: Camera): void {
        if (this.disposed) return;   // a requestAnimationFrame loop may outlive the renderer; like Three.js after dispose, nothing happens
        this.lastGraphics = null;
        this.nrdReset = null;
        this.lastDrawables.length = 0;
        if (this.presenting) withdrawFrame(this);
        this.restirGi.beginFrame();
        this.cacheRan = false;
        this.ssr.validate();
        this.ssrPasses = this.hazePasses = 0;
        this.autoExposureRequested = this.autoExposure;
        if (this.metering) {
            checkMetering(this.autoExposureRange, this.autoExposureSpeed);
            this.meteringRange[0] = this.autoExposureRange[0];
            this.meteringRange[1] = this.autoExposureRange[1];
            this.meteringSpeed = this.autoExposureSpeed;
        }
        this.resolveDefines = this.resolveCreateMs = this.resolvePrepared = null;
        this.depthRevision++;
        if (typeof this.taaMirrorMotion !== "boolean") throw new NovaError("NV-RENDER-0001", "taaMirrorMotion expects a boolean");
        if (typeof this.taaDepthRejection !== "boolean") throw new NovaError("NV-RENDER-0001", "taaDepthRejection expects a boolean");
        this.depthRequested = this.taaDepthRejection;
        this.beginSamples();
        this.frameAttachedUi();
        if (this.modeName !== "reference" && this.upscalerName === "dlss" && this.qualityName !== renderConfig.quality) {
            throw new NovaError("NV-UPSCALE-0003", "DLSS quality is shared; synchronize renderers before rendering");
        }
        // Reallocate before recording commands. Reference always uses native resolution.
        if (this.modeName !== "reference") {
            const next = this.resolution.request(this.frameIndex, this.scale);
            if (next !== undefined) {
                this.applyScale(next, true);
                this.resolution.reset();
            }
        }
        if (this.lookData && (this.modeName !== "raster" || this.upscaling || this.reducing || this.hdrOutput)) {
            throw new NovaError("NV-RENDER-0001", "look data needs SDR raster at output resolution");
        }
        const uploaded = this.resources.uploadedBytes, tables = this.resources.rangeUploadBytes;
        this.atmosphereState?.beforeRender();
        const history = this.resources.historyVertices;
        this.resources.beginTextureFrame();
        const drawables = this.prepare(scene, camera);
        // Observe the inputs before a one-shot effect can disable itself during apply().
        const sampleChange = this.changedStack(this.sampleEffects, this.previousSamples);
        const fogSky = !!this.fogState?.enabled && this.fogState.coverSky;
        this.temporalEffectsChanged = this.changedStack(this.effects, this.previousEffects) || sampleChange || fogSky !== this.previousFogSky;
        this.previousFogSky = fogSky;
        this.graph.execute();
        this.accumulatedModels = this.traceModels;
        this.resources.commitMotion();
        this.frameIndex++;
        this.info.frame = this.frameIndex;
        this.lastDrawables = drawables;
        this.publishGraphics(this.resources.uploadedBytes - uploaded, this.resources.historyVertices - history,
            this.resources.rangeUploadBytes - tables);
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.stopResize?.();
        this.stopResize = null;
        this.stopParams?.();
        this.stopParams = null;
        this.lastGraphics = null;
        this.lastDrawables = [];
        this.reflectionSamplesByMaterial.clear();
        this.reflectionSampleMask = this.reflectionMaskRequest = null;
        this.previousSamples.length = this.previousEffects.length = 0;
        withdrawFrame(this);
        releaseControls(this);
        this.setAnimationLoop(null);
        for (const b of [this.frameBuffer, this.instanceBuffer, this.lightBuffer, this.envBuffer, this.exposureState, this.cullArgs, this.cullVisible, this.cullCounters, this.cullPlaneBuffer]) b?.dispose();
        this.depthProbe?.dispose(); this.depthResult?.dispose();
        this.inspectPipeline?.dispose(); this.inspectResult?.dispose();
        this.refTracer?.dispose();
        this.releaseCoverage();
        this.spatial.dispose();
        if (this.modeName === "pt") this.ptAccum.dispose();
        this.hybridTargets?.dispose();
        this.restirDI.dispose();
        this.virtualGeometry.dispose();
        this.giState?.dispose();
        this.sampleEffects.dispose();
        this.effects.dispose();
        this.post.dispose();
        this.exposureHistogram.dispose();
        this.postResources.dispose();
        this.aoState?.dispose();
        this.atmosphereState?.dispose();
        this.accel.dispose();
        this.environments.dispose();
        // These are renderer-owned variants, not project resources or the process-wide VT systems.
        for (const pipeline of this.forwardPipelines.values()) pipeline.dispose();
        this.forwardPipelines.clear();
        for (const pipeline of this.resolvePipelines.values()) pipeline.dispose();
        this.resolvePipelines.clear();
        for (const pipeline of [this.visibilityPipeline, this.packedVisibilityPipeline, this.tonemapPipeline, this.dfgPipeline,
            this.cullPipeline, this.cullResetPipeline, this.uiPipeline]) pipeline?.dispose();
        this.haze?.dispose();
        this.lightGrid.dispose();
        this.shadowRaster.dispose();
        this.shadows.dispose();
        this.fullSunMaps?.dispose();
        this.shadowReset?.dispose();
        this.history.releaseRenderSize();
        this.mirrorGuide?.dispose(); this.mirrorGuide = null;
        this.releaseMirrorLayer();
        this.targets.dispose();
        this.dfg.dispose();
        this.temporalResolve?.dispose();
        this.areaReduction?.dispose();
        this.linearClamp.dispose();
        this.decalSystem.dispose();
        this.refraction.dispose();
        this.ssr.dispose();
        this.radianceCache.dispose();
        this.caustics.dispose();
        this.restirGi.dispose();
        this.subsurface.dispose();
        this.hairTracing.dispose();
        this.cutouts.begin(); this.cutouts.sweep();
        this.resources.dispose();
    }

    // ---- setup ----------------------------------------------------------------------------------------------------

    private createVisibilityPipeline(packed: boolean): GraphicsPipeline {
        const defines = [...BUILTIN_MATERIAL_DEFINES];
        if (packed) defines.push("NOVA_PACKED_VISIBILITY");
        return createGraphicsPipeline({
            file: "nova/visibility.slang", vertexEntry: "vsMain", pixelEntry: "psMain", colorFormats: [packed ? "r32uint" : "rg32uint"], depthFormat: "depth32float",
            cull: "none", depthTest: true, depthWrite: true, depthCompare: "greater", instanceInput: true, name: packed ? "nova packed visibility" : "nova visibility", defines,
        });
    }

    private createPipelines(): void {
        this.visibilityPipeline = this.createVisibilityPipeline(false);
        this.resolvePipelines.clear();
        this.tonemapPipeline = createComputePipeline({ file: "nova/tonemap.slang", entry: "main", name: "nova tonemap",
            ...(this.lookData ? { defines: ["NOVA_LOOK_DATA"] } : {}) });
        this.dfgPipeline = createComputePipeline({ file: "nova/dfg.slang", entry: "main", name: "nova dfg" });
        this.cullPipeline = createComputePipeline({ file: "nova/cull.slang", entry: "cull", name: "nova cull" });
        this.cullResetPipeline = createComputePipeline({ file: "nova/cull.slang", entry: "reset", name: "nova cull reset" });
        this.exposureState = createBuffer({ size: 16, stride: 16, usage: BufferUsage.Storage | BufferUsage.CopyDst | BufferUsage.CopySrc, name: "nova exposure state" });
        this.exposureState.write(NEUTRAL_EXPOSURE);
        if (renderConfig.packageRecording && !this.lookData) {
            this.exposureHistogram.prepare();
            this.postResources.prepareLinearDepth();
            this.temporalResolve = new TemporalResolve();
        }
        this.linearClamp = createSampler({ filter: "linear", address: "clamp", name: "nova linear clamp" });
        this.dfg = createTexture({ width: 64, height: 64, format: "rgba16float", usage: TextureUsage.Sampled | TextureUsage.Storage, name: "nova dfg" });
    }

    private createTargets(): void {
        this.targets.createTargets(this.width, this.height, this.renderWidth, this.renderHeight, this.hdrOutput);
        this.history.invalidate("output-size");
    }

    private createVisibility(format = "rg32uint"): GpuTexture {
        return this.targets.createVisibility(this.renderWidth, this.renderHeight, format);
    }

    private createDepth(): GpuTexture {
        return this.targets.createDepth(this.renderWidth, this.renderHeight);
    }

    private createHdr(): GpuTexture {
        return this.targets.createHdr(this.renderWidth, this.renderHeight);
    }

    private createMotion(): GpuTexture {
        return this.targets.createMotion(this.renderWidth, this.renderHeight);
    }

    // ---- per frame ------------------------------------------------------------------------------------------------

    private prepare(scene: Scene, camera: Camera): Mesh[] {
        scene.updateMatrixWorld();
        if (!camera.parent) camera.updateMatrixWorld();
        else camera.updateWorldMatrix(true, false);
        this.sssFocal = camera.projectionMatrix.elements[5]! * this.renderHeight * 0.5;

        const reference = this.modeName === "reference";
        const geometryBudget = this.memory.sample(this.frameIndex);
        if (geometryBudget !== undefined) this.virtualGeometry.budgetMB = geometryBudget;
        const { meshes, lights, decals, lightClouds, virtualMeshes } = collectVisible(scene, reference);

        const sunLight = lights.find((l): l is DirectionalLight => l instanceof DirectionalLight) ?? null;
        const shadowsOn = this.sunShadows && !!sunLight && sunLight.castShadow && camera instanceof PerspectiveCamera;
        // A cluster pixel stores one opaque winner. Forward and shadow draws need indexed geometry.
        // Roles are frame-local: never mutate the full source's rayOnly flag shared by renderers.
        const virtualRoles = virtualMeshes.length && !reference ? new Map<Mesh, "forward" | "shadow">() : null;
        let hasShadowSource = false;
        const proxyRays = this.hybridLike && SceneAccel.supported;
        if (virtualMeshes.length) {
            const cp = camera.matrixWorld.elements;
            const needsShadowMap = !proxyRays || !this.rayTracedShadows ||
                (this.fogState?.enabled && !this.fogState.rayTracedSun && !this.fogState.reference) ||
                meshes.some(m => m.material.visible && !m.rayOnly && this.needsForward(m.material)) ||
                virtualMeshes.some(vm => this.needsForward(vm.material));
            let pages = 0;
            for (const vm of virtualMeshes) {
                const forward = !reference && this.needsForward(vm.material);
                const caster = !reference && !forward && shadowsOn && vm.castShadow && needsShadowMap;
                const missing = (role: string) => new NovaError("NV-RENDER-0003", `${this.modeName} needs a ${role} source for virtual mesh ${vm.meshIndex} in ${vm.geometry.path}. Use the container returned by bakeMeshes or bake instead of a raster-only NVG1 file.`);
                if (reference || forward || caster) {
                    const full = vm.referenceMesh();
                    if (!full) throw missing(reference ? "ray" : forward ? "forward" : "shadow");
                    meshes.push(full);
                    if (forward) virtualRoles!.set(full, "forward");
                    if (caster) { virtualRoles!.set(full, "shadow"); hasShadowSource = true; }
                    if (reference || forward) continue;
                }
                virtualMeshes[pages++] = vm;
                if (proxyRays) {
                    const rays = vm.rayProxies(cp[12]!, cp[13]!, cp[14]!);
                    if (!rays.length) throw missing("ray");
                    for (const ray of rays) meshes.push(ray);
                }
            }
            virtualMeshes.length = pages;
        }
        const viewProj = new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
        const frustum = new Frustum().setFromProjectionMatrix(viewProj);
        this.refractive = false;
        if (this.shifts && virtualMeshes.length) throw new NovaError("NV-RENDER-0001", "spatial samples cannot repeat virtual geometry occlusion history");
        this.decalIndex = this.modeName !== "reference" ? this.decalSystem.update(decals, viewProj, this.renderWidth, this.renderHeight, this.resources) : 0xffffffff;

        // Skinned and morphed meshes are deformed by a compute pass before anything reads their vertices.
        let deformedNow = false;
        for (const mesh of meshes) {
            const skinned = mesh as unknown as { isSkinnedMesh?: boolean; updateSkin?: (r: GpuSceneResources, frame: number) => boolean };
            if (skinned.isSkinnedMesh && mesh.material.visible && skinned.updateSkin!(this.resources, this.frameIndex + 1)) deformedNow = true;
        }

        if (deformedNow) this.deformationFrame = this.frameIndex + 1;
        // Every visible mesh becomes one or more instances in the GPU scene; culling happens on the GPU (nova/cull.slang).
        const drawables: Mesh[] = [];
        // Transmission can switch between forward and visibility without changing the material or mesh.
        const drawsForward = (mesh: Mesh) => mesh.rayOnly ? virtualRoles?.get(mesh) === "forward" : this.needsForward(mesh.material);
        let primary = 0;
        this.groundContactSeen = false;
        let contactSignature = "";
        let total = 0;
        // Stable mesh order and layout let stream edits share the incremental transform path.
        // Verify draw identities directly, even when the layout hash happens to match.
        this.cutouts.begin();
        const rayInputs = new Map<Mesh,GpuGeometry>();
        let untrackedGeometry = false;
        let sameGeometryLayout = true;
        let layoutHash = (shadowsOn ? 17 : 13) + (reference ? 1000 : 0);
        for (const mesh of meshes) {
            const material = mesh.material;
            const instanced = mesh instanceof InstancedMesh ? mesh : null;
            if (!material.visible || mesh.geometry.vertexCount === 0 || instanced?.count === 0) continue;
            // The indexed source of a forward VirtualMesh is marked rayOnly for other consumers.
            const rayOnly = mesh.rayOnly && virtualRoles?.get(mesh) !== "forward";
            if (material instanceof SlangMaterial && !material.raySurface && (reference || mesh.traced || rayOnly)) {
                const path = reference ? "reference" : rayOnly ? "rayOnly" : "traced=true";
                throw new NovaError("NV-RENDER-0001", `${path} requires SlangMaterial.raySurface for ${material.file} (mesh ${mesh.id}); forward shaders cannot shade ray hits`);
            }
            const forward = drawsForward(mesh);
            if (forward && this.refractsInForward(material)) this.refractive = true;
            if (!reference && !mesh.rayOnly && !forward) {
                primary |= cameraFeatures(material, this.reflectionRequests.get(material.id) ?? this.reflectionSamples);
            }
            const g = mesh.geometry, slot = this.slots[drawables.length];
            untrackedGeometry ||= "gpuGeometry" in g || "isBakedGeometry" in g;
            const rayGeo = proxyRays && !virtualRoles?.has(mesh) ? this.cutouts.get(mesh) : null;
            if (rayGeo) rayInputs.set(mesh, rayGeo);
            if (!slot || slot.rayGeo !== rayGeo || slot.forward !== forward || slot.meshId !== mesh.id || slot.geometryId !== g.id || slot.count !== (instanced?.count ?? 1) ||
                (slot.geometryVersion !== g.version && (slot.geometryLayout !== geometryLayoutVersion(g) ||
                    slot.geo.vertexCount !== g.vertexCount || slot.geo.indexCount !== g.indexCount ||
                    "gpuGeometry" in g || "isBakedGeometry" in g))) sameGeometryLayout = false;
            drawables.push(mesh);
            total += instanced ? instanced.count : 1;
            layoutHash = (Math.imul(layoutHash, 31) + mesh.id) | 0;
            layoutHash = (Math.imul(layoutHash, 31) + material.id * 7 + material.version) | 0;
            const role = virtualRoles?.get(mesh);
            layoutHash = (Math.imul(layoutHash, 33) ^ ((mesh.castShadow ? 1 : 0) | (mesh.receiveShadow ? 2 : 0) | (mesh.rayOnly ? 4 : 0) | (mesh.traced ? 0 : 8) | (mesh.shadowFromProxy ? 16 : 0) | (mesh.rayCullBack ? 32 : 0) | (mesh.receiveLocalShadow ? 0 : 64) | (role === "forward" ? 128 : role === "shadow" ? 256 : 0))) | 0;
            const contact = mesh.groundContact;
            if (contact && contact.depth > 0 && (!instanced || instanced.count > 0)) {
                this.groundContactSeen = true;
                const color = contact.color;
                contactSignature += `${mesh.id}:${contact.depth},${contact.groundY},${contact.offset},${color.r},${color.g},${color.b};`;
            }
            if (instanced) layoutHash = (Math.imul(layoutHash, 33) ^ instanced.count) | 0;
        }
        this.cutouts.sweep();
        const layoutSignature = `${layoutHash}:${total}:${drawables.length}:${contactSignature}`;
        let incremental = sameGeometryLayout && layoutSignature === this.instanceSignature && !!this.instanceBuffer;

        // Materials.
        const materials: Material[] = [];
        const slotOfMaterial = new Map<number, number>();
        const hadOverrides = this.sampleMaterialIds.size > 0 || this.reflectionBindings.size > 0;
        this.sampleMaterialIds.clear();
        this.reflectionBindings.clear();
        const localReflections = this.reflectionRequests.size && this.supportsReflectionBudget && this.rayTracedReflections && SceneAccel.supported;
        const bindReflections = (m: Material) => {
            const samples = this.reflectionRequests.get(m.id);
            if (samples !== undefined && !(m instanceof MeshBasicMaterial)) this.reflectionBindings.set(m.id, samples);
        };
        let signature = "materials:";
        for (const mesh of drawables) {
            const m = mesh.material;
            if ((localReflections || this.sampleRequests.size) && !mesh.rayOnly && !drawsForward(mesh)) {
                if (this.sampleRequests.has(m)) this.sampleMaterialIds.add(m.id);
                if (localReflections) bindReflections(m);
            }
            if (!slotOfMaterial.has(m.id)) { slotOfMaterial.set(m.id, materials.length); materials.push(m); signature += `${m.id}.${m.version},`; }
        }
        for (const vm of virtualMeshes) {
            const m = vm.material;
            if (localReflections) bindReflections(m);
            primary |= cameraFeatures(m, this.reflectionRequests.get(m.id) ?? this.reflectionSamples);
            if (!slotOfMaterial.has(m.id)) { slotOfMaterial.set(m.id, materials.length); materials.push(m); signature += `${m.id}.${m.version},`; }
        }
        this.hasReferenceDispersion = reference && materials.some((m) => m instanceof MeshPhysicalMaterial && m.transmission > 0 && m.dispersion > 0 && m.ior > 1);
        for (const m of materials) {
            if ((m instanceof MeshStandardMaterial || m instanceof OpenPBRMaterial) && m.normalMap)
                signature += `normal:${m.normalMap.id}.${m.normalMap.version},`;
            if (m instanceof MeshPhysicalMaterial && m.clearcoatNormalMap)
                signature += `coat:${m.clearcoatNormalMap.id}.${m.clearcoatNormalMap.version},`;
            if (m.alphaTest > 0 && (m instanceof MeshStandardMaterial || m instanceof MeshBasicMaterial) && m.map)
                signature += `cutout:${m.map.id}.${m.map.version}.${m.map.channel}.${m.map.rotation}.${m.map.offset}.${m.map.repeat},`;
        }
        if (signature !== this.materialSignature || !this.materialBuffer || this.resources.materialTexturesChanged) {
            // Derive features at the same revision as the GPU table, including ray-only materials.
            this.hasLeaves = this.hasGlass = this.hasHair = this.hasEye = false;
            for (const m of materials) {
                if (m instanceof LeafMaterial) this.hasLeaves = true;
                if (isRefractive(m)) this.hasGlass = true;
                if (!(m instanceof OpenPBRMaterial)) continue;
                if (m.shadingModel === "hair") this.hasHair = true;
                if (m.shadingModel === "eye") this.hasEye = true;
            }
            this.materialSignature = "";
            const table = this.resources.uploadMaterials(materials, (m, flags) => this.viewFlags(m.id, flags));
            if (table.rayDefines.length || this.rayDefines.length) {
                this.giState?.reset(); this.radianceCache.reset(); this.caustics.reset();
            }
            this.rayDefines = table.rayDefines;
            this.sceneChanges++;
            this.accelChanges++;
            this.layoutChanges++;
            this.materialBuffer = table.materials;
            this.materialFlags = table.flags;
            this.normalFilters = table.normalFilters;
            this.coatInputs = table.coatInputs;
            this.materialSignature = signature;
        } else if (hadOverrides || this.sampleMaterialIds.size || this.reflectionBindings.size) {
            // View-local changes need only a flags word. No material repack, instance edits or acceleration rebuild.
            this.materialSignature = "";
            for (let i = 0; i < materials.length; i++) {
                const flags = this.materialFlags[i]!;
                const next = this.viewFlags(materials[i]!.id, flags);
                if (next === flags) continue;
                this.materialFlags[i] = next;
                this.materialBuffer.write(this.materialFlags.subarray(i, i+1), (i * MATERIAL_FLOATS + MATERIAL_FLAGS) * 4);
            }
            this.materialSignature = signature;
        }

        for (const image of this.materialBuffer.sampledTextures) {
            if (image.disposed) throw new NovaError("NV-HANDLE-0001", `Disposed material image '${image.name}'; replace the map and set material.needsUpdate`);
        }

        // Instances.
        const needFloats = Math.max(1, total) * INSTANCE_FLOATS;
        if (this.instStore.length < needFloats) {
            this.instStore = new Float32Array(Math.ceil(needFloats * 1.25));
            this.instStoreU = new Uint32Array(this.instStore.buffer);
            incremental = false;
        }
        const store = this.instStore, storeU = this.instStoreU;
        const camPosition = new Vector3().setFromMatrixPosition(camera.matrixWorld);
        this.camPos = [camPosition.x, camPosition.y, camPosition.z];
        const sphereOut = { x: 0, y: 0, z: 0, r: 0 };
        const scratchLocal = new Matrix4(), scratchWorld = new Matrix4(), identity = new Matrix4();
        let triangles = 0;

        this.packedInstances = 0;
        // Packs instance `i` of the mesh of `slot` into the record it owns.
        const packOne = (mesh: Mesh, slot: MeshSlot, i: number, previousSlot = i, previousWorld = slot.instances?.world): void => {
            const useHistory = previousSlot >= 0;
            this.packedInstances++;
            const instanced = mesh instanceof InstancedMesh ? mesh : null;
            let world = mesh.matrixWorld;
            if (instanced) {
                scratchLocal.fromArray(instanced.instanceMatrix, i * 16);
                world = slot.parentIdentity ? scratchLocal : scratchWorld.multiplyMatrices(mesh.matrixWorld, scratchLocal);
            }
            const e = world.elements;
            worldSphere(world, slot.sphereCenter, slot.sphereRadius, sphereOut);
            const poses = slot.instances;
            if (poses) {
                const start = i * 16;
                let moved = false;
                for (let k = 0; k < 16; k++) {
                    const current = Math.fround(e[k]!);
                    const previous = useHistory ? previousWorld![previousSlot * 16 + k]! : current;
                    slot.prev[k] = previous;
                    poses.world[start + k] = current;
                    if (current !== previous) moved = true;
                }
                if (moved) poses.moving.push(i);
            }
            packInstance(mesh, world, slot.prev, sphereOut, slot.geo, slot.materialIndex, slot.flags, store, storeU, slot.start + i, useHistory || !!slot.geo.deformed, poses?.order?.keys[i] ?? i);
            if (slot.rayGeo) storeU[(slot.start+i)*INSTANCE_FLOATS+53] = slot.rayGeo.vertices.srvIndex + 1;
        };
        // Match against this view's last draw. A permutation cannot read and overwrite the same matrix array.
        const packBatch = (mesh: InstancedMesh, slot: MeshSlot, old?: MeshSlot): void => {
            const previous = old?.instances, order = mesh.instanceOrder, count = slot.count;
            const retain = previous && previous.order === order && previous.world.length >= count*16;
            const world = retain ? previous.world : new Float32Array(count*16);
            slot.instances = { version: mesh.instanceVersion, world, moving: [], order };
            for (let i = 0; i < count; i++) {
                const prior = previous ? InstanceOrder.previous(previous.order,old!.count,order,i) : -1;
                packOne(mesh,slot,i,prior,previous?.world);
            }
        };
        const chunkCount = Math.ceil(total / INSTANCE_CHUNK) + 1;
        if (this.touchedChunks.length < chunkCount) this.touchedChunks = new Uint8Array(chunkCount + 16);
        const touchedChunks = this.touchedChunks;
        touchedChunks.fill(0);
        this.prepareCount++;
        const touchChunks = (start: number, count: number): void => {
            for (let c = (start / INSTANCE_CHUNK) | 0, last = ((start + count - 1) / INSTANCE_CHUNK) | 0; c <= last; c++) touchedChunks[c] = 1;
        };
        let casterChange = false, forwardChange = false;

        // A failed upload may have already changed part of the CPU store. Retry from a full pack.
        this.instanceSignature = "";
        if (!incremental) {
            // The layout changed: pack everything.
            const continuous = new Set<number>(), prior = new Map<number, MeshSlot>();
            for (const slot of this.slots) {
                continuous.add(slot.geometryId);
                prior.set(slot.meshId, slot);
            }
            this.slots = [];
            let n = 0, maxInstance = 0, maxTriangle = 0;
            for (const mesh of drawables) {
                const geo = this.resources.getGeometry(mesh.geometry, this.trackVertexMotion && !reference && continuous.has(mesh.geometry.id));
                const old = prior.get(mesh.id);
                const seen = old && old.geometryId === mesh.geometry.id;
                const role = virtualRoles?.get(mesh);
                const forward = drawsForward(mesh);
                const shadowOnly = role === "shadow";
                // In hybrid/pt the existing ray LOD already represents the caster. Do not duplicate it in the TLAS.
                const traced = mesh.traced && !(shadowOnly && proxyRays);
                const main = !mesh.rayOnly && !forward;
                const casts = shadowsOn && mesh.castShadow && (main || forward || shadowOnly);
                const supplement = shadowOnly || mesh.shadowFromProxy ? INSTANCE_PROXIED_CASTER : INSTANCE_UNTRACED_CASTER;
                const casterFlags = casts ? 16 | (traced ? 0 : supplement) : 0;
                const baseSphere = geo.poseBounds ?? mesh.geometry.boundingSphere ?? mesh.geometry.computeBoundingSphere();
                const instanced = mesh instanceof InstancedMesh ? mesh : null;
                const count = instanced ? instanced.count : 1;
                const prev = seen ? old.prev : mesh.matrixWorld.elements.slice();
                const moving = !!seen && !instanced && mesh.worldVersion !== old.version;
                const slot: MeshSlot = {
                    meshId: mesh.id, materialId: mesh.material.id, geometryId: mesh.geometry.id, geometryVersion: mesh.geometry.version, positionRevision: geo.positionRevision, geometryLayout: geometryLayoutVersion(mesh.geometry),
                    start: n, count, version: mesh.worldVersion, moving, geo, rayGeo: rayInputs.get(mesh) ?? null, forward, opaque: !forward && !mesh.material.transparent && !(mesh.material.alphaTest > 0), caster: mesh.castShadow, traced, cullBack: mesh.rayCullBack, materialIndex: slotOfMaterial.get(mesh.material.id)!,
                    flags: (main ? 32 : 0) | casterFlags, sphereCenter: baseSphere.center, sphereRadius: baseSphere.radius, prev,
                    parentIdentity: !!instanced && mesh.matrixWorld.equals(identity),
                };
                this.slots.push(slot);
                if (instanced) {
                    packBatch(instanced,slot,seen ? old : undefined);
                    instanced.clearUpdates();
                } else {
                    packOne(mesh,slot,0,seen ? 0 : -1);
                    const me = mesh.matrixWorld.elements;
                    for (let k = 0; k < 16; k++) prev[k] = me[k]!;
                }
                if (main || forward) triangles += (geo.indexCount / 3) * count;
                n += count;
                // Visible draws use the original slot, including any holes for forward and culled objects.
                // Both slot counts and geometry index counts participate in layout invalidation.
                if (main) {
                    maxInstance = n;
                    maxTriangle = Math.max(maxTriangle, Math.floor(geo.indexCount / 3) - 1);
                }
            }
            this.visibilityBits = CoverageSamples.packedBits(maxInstance, maxTriangle);
            this.instanceCount = n;
            this.instanceBuffer = growBuffer(this.instanceBuffer, n * INSTANCE_FLOATS * 4, "nova instances", INSTANCE_FLOATS * 4);
            this.instanceBuffer.write(store.subarray(0, n * INSTANCE_FLOATS));
            this.cachedTriangles = triangles;
            this.sceneChanges++;
            this.accelChanges++;
            this.layoutChanges++;
            casterChange = forwardChange = true;
        } else {
            for (let d = 0; d < drawables.length; d++) {
                const mesh = drawables[d]!, slot = this.slots[d]!;
                let packed = false;
                // A shared GPU entry may already carry the new revision from another slot. Check
                // the source against this slot and merge repacking with any pending transform edit.
                const edited = slot.geometryVersion !== mesh.geometry.version || slot.positionRevision !== slot.geo.positionRevision;
                let repack = false;
                if (edited) {
                    const geo = slot.geometryVersion === mesh.geometry.version ? slot.geo :
                        this.resources.getGeometry(mesh.geometry, this.trackVertexMotion && !reference);
                    if (geo !== slot.geo || geo.positionRevision !== slot.positionRevision) {
                        if (geo !== slot.geo) this.layoutChanges++;
                        slot.positionRevision = geo.positionRevision;
                        const sphere = geo.poseBounds ?? mesh.geometry.boundingSphere ?? mesh.geometry.computeBoundingSphere();
                        slot.sphereCenter = sphere.center;
                        slot.sphereRadius = sphere.radius;
                        slot.geo = geo;
                        repack = true;
                    }
                    slot.geometryVersion = mesh.geometry.version;
                }
                if (mesh instanceof InstancedMesh) {
                    const poses = slot.instances!;
                    // Retire previous motion even when no new edit arrives. This does not change ray transforms.
                    for (const i of poses.moving) {
                        const record = slot.start + i, base = record * INSTANCE_FLOATS;
                        store.copyWithin(base + 16, base, base + 16);
                        touchedChunks[(record / INSTANCE_CHUNK) | 0] = 1;
                    }
                    poses.moving.length = 0;
                    const parentMoved = mesh.worldVersion !== slot.version;
                    if (parentMoved) {
                        slot.parentIdentity = mesh.matrixWorld.equals(identity);
                        slot.version = mesh.worldVersion;
                    }
                    const reordered = mesh.instanceOrder !== poses.order;
                    const updated = parentMoved || repack || reordered ? null : mesh.changesSince(poses.version);
                    if (!updated) {
                        if (reordered) packBatch(mesh,slot,slot);
                        else for (let i = 0; i < slot.count; i++) packOne(mesh, slot, i);
                        packed = true;
                        touchChunks(slot.start, slot.count);
                    } else {
                        for (const i of updated) {
                            if (i >= slot.count) continue;
                            packOne(mesh, slot, i);
                            touchedChunks[((slot.start + i) / INSTANCE_CHUNK) | 0] = 1;
                            packed = true;
                        }
                    }
                    slot.instances!.version = mesh.instanceVersion;
                    mesh.clearUpdates();
                } else {
                    const changed = mesh.worldVersion !== slot.version;
                    if (repack || changed) {
                        packOne(mesh, slot, 0);
                        const me = mesh.matrixWorld.elements, prev = slot.prev;
                        for (let k = 0; k < 16; k++) prev[k] = me[k]!;
                        slot.moving = changed;
                        slot.version = mesh.worldVersion;
                        touchedChunks[(slot.start / INSTANCE_CHUNK) | 0] = 1;
                        packed = true;
                    } else if (slot.moving) {
                        // Clearing previous transforms changes motion only. Keep static ray samples.
                        const base = slot.start * INSTANCE_FLOATS;
                        store.copyWithin(base + 16, base, base + 16);
                        touchedChunks[(slot.start / INSTANCE_CHUNK) | 0] = 1;
                        slot.moving = false;
                    }
                }
                if (packed || edited) this.sceneChanges++;
                if (packed) {
                    this.accelChanges++;
                    if (slot.forward) forwardChange = true;
                }
            }
            // Upload the runs of chunks that changed.
            const chunks = Math.ceil(this.instanceCount / INSTANCE_CHUNK);
            for (let c = 0; c < chunks;) {
                if (!touchedChunks[c]) { c++; continue; }
                let end = c;
                while (end < chunks && touchedChunks[end]) end++;
                const from = c * INSTANCE_CHUNK, to = Math.min(end * INSTANCE_CHUNK, this.instanceCount);
                this.instanceBuffer!.write(store.subarray(from * INSTANCE_FLOATS, to * INSTANCE_FLOATS), from * INSTANCE_FLOATS * 4);
                c = end;
            }
        }
        if (casterChange) {
            let count = 0;
            for (const slot of this.slots) if (slot.flags & 16) count += slot.count;
            const list = new Float32Array(count * 4);
            const positions = new Int32Array(Math.max(1, this.instanceCount)).fill(-1);
            let o = 0;
            for (const slot of this.slots) {
                if (!(slot.flags & 16)) continue;
                for (let i = 0; i < slot.count; i++, o += 4) {
                    const f = (slot.start + i) * INSTANCE_FLOATS + 44;
                    list[o] = store[f]!; list[o + 1] = store[f + 1]!; list[o + 2] = store[f + 2]!; list[o + 3] = store[f + 3]!;
                    positions[slot.start + i] = o;
                }
            }
            this.cachedCasters = list;
            this.casterPos = positions;
            this.untracedCasters = 0;
            for (const slot of this.slots) if (slot.flags & INSTANCE_UNTRACED_CASTER) this.untracedCasters += slot.count;
        } else if (incremental) {
            // Same layout: the casters keep their places in the list, the ones whose record was packed again get their sphere updated.
            const list = this.cachedCasters, positions = this.casterPos;
            for (let c = 0, chunks = Math.ceil(this.instanceCount / INSTANCE_CHUNK); c < chunks; c++) {
                if (!touchedChunks[c]) continue;
                for (let record = c * INSTANCE_CHUNK, end = Math.min(this.instanceCount, record + INSTANCE_CHUNK); record < end; record++) {
                    const o = positions[record]!;
                    if (o < 0) continue;
                    const f = record * INSTANCE_FLOATS + 44;
                    list[o] = store[f]!; list[o + 1] = store[f + 1]!; list[o + 2] = store[f + 2]!; list[o + 3] = store[f + 3]!;
                }
            }
        }
        if (forwardChange) {
            this.forwardCache = [];
            for (let d = 0; d < drawables.length; d++) {
                const slot = this.slots[d]!;
                if (!slot.forward) continue;
                for (let i = 0; i < slot.count; i++) {
                    const f = (slot.start + i) * INSTANCE_FLOATS + 44;
                    this.forwardCache.push({ index: slot.start + i, indexCount: slot.geo.indexCount, material: drawables[d]!.material, center: new Vector3(store[f], store[f + 1], store[f + 2]), radius: store[f + 3]! });
                }
            }
        }
        this.instanceSignature = layoutSignature;
        triangles = this.cachedTriangles;
        this.forwardList = [];
        for (const e of this.forwardCache) {
            if (!e.material.visible) continue;
            const extra = e.material instanceof SlangMaterial ? e.material.maxDisplacement : 0;
            if (!this.frustumCulling || extra === null || frustum.intersectsSphere({ center: e.center, radius: e.radius + extra } as never)) {
                this.forwardList.push({ index: e.index, indexCount: e.indexCount, material: e.material, distance: e.center.distanceToSquared(camPosition) });
            }
        }

        // The explicit atmosphere supplies its own extraterrestrial solar emitter. Do not also pack its
        // realtime DirectionalLight (already attenuated for an observer on the ground).
        const atmo = this.atmosphereState?.enabled ? this.atmosphereState : null;
        this.referenceAtmosphere = this.modeName === "reference" && atmo?.lightScene ? atmo.packReference() : null;
        const atmosphereSun = this.referenceAtmosphere ? atmo?.sun : null;

        // Lights.
        const lighting = packLights(lights, time.elapsed, atmosphereSun);
        const { sun, sunDirection, lightFloats, lightCount, shadowCasters } = lighting;
        // The primary local-light shadow pass follows the requested setting, even if another
        // feature keeps the TLAS active. Retain light flags for independent fog and path visibility.
        const localRays = this.rayTracedShadows && shadowCasters && !reference;
        const sunRays = shadowsOn && this.rayTracedShadows && SceneAccel.supported && !reference;
        if (localRays !== this.localShadowCasters || sunRays !== this.rtSun) this.history.invalidate("shadows");
        this.localShadowCasters = localRays;
        const lightGeometry = hasShadowSource && proxyRays ? drawables.filter(mesh => virtualRoles!.get(mesh) !== "shadow") : drawables;
        this.causticWanted = this.prepareCaustics(lightGeometry, lighting);
        this.hasLocalLights = lightCount > 0;
        if (this.hybridLike) {
            this.restirDI.update(lightClouds, lightGeometry.filter((m) => {
                const mat = m.material as unknown as EmissiveMaterial;
                const e = mat.emissive;
                return !!e && mat.emissiveIntensity > 0 && e.r + e.g + e.b > 0;
            }), viewProj, this.renderWidth, this.renderHeight);
        } else {
            this.restirDI.update([], []);
        }
        this.lightBuffer = growBuffer(this.lightBuffer, lightFloats.byteLength, "nova lights", LIGHT_FLOATS * 4);
        this.lightBuffer.write(lightFloats);

        this.rtSun = sunRays;
        // Ray queries also work with a parallel camera, which has no perspective shadow cascades.
        this.fogSunRt = this.sunShadows && !!sunLight?.castShadow && this.rayTracedShadows && !reference;
        // Fit once. The two sets differ only in which casters reach their indirect lists.
        const maps = shadowsOn && !reference && this.instanceCount > 0 && (!this.rtSun || this.untracedCasters > 0);
        const mapFog = this.fogState?.enabled && !this.fogState.rayTracedSun && !this.fogState.reference;
        const full = this.rtSun && this.instanceCount > 0 && (this.forwardList.length > 0 || !!mapFog);
        let fits: readonly ShadowCascade[] = [];
        if (maps || full) {
            const view = camera as PerspectiveCamera;
            if (this.shadowCascades !== null && typeof this.shadowCascades !== "function")
                throw new NovaError("NV-RENDER-0001", "Renderer.shadowCascades expects a function or null");
            fits = this.shadowCascades === null ? fitSun(view, sunDirection!, sun!.shadow, this.cachedCasters)
                : this.shadowCascades(view, sun!, this.cachedCasters.slice());
            if (!Array.isArray(fits) || !fits.length)
                throw new NovaError("NV-RENDER-0001", "Renderer.shadowCascades must return a nonempty array of ShadowCascade records");
        }
        const views = 1 + fits.length;
        if (!reference && this.instanceCount * views > 65535 * 64)
            throw new NovaError("NV-RENDER-0001", `cull reset exceeds 65535 groups of 64 records for ${this.instanceCount} instances × ${views} views`);
        this.shadowPasses = this.shadows.update(maps ? fits : [], maps ? sun!.shadow : undefined);
        if (full) this.fullSunMaps ??= new DirectionalShadowMaps();
        this.fullPasses = this.fullSunMaps?.update(full ? fits : [], full ? sun!.shadow : undefined) ?? [];
        this.contactShadows = (full || (maps && !this.rtSun)) && sun!.shadow.contactLength > 0;

        // View zero is the camera. Subsequent views use the actual fitted planes, including custom splits.
        if (this.cullPlanes.length !== views * 24) this.cullPlanes = new Float32Array(views * 24);
        const planes = this.cullPlanes;
        frustum.planes.forEach((pl, i) => { planes.set([pl.normal.x, pl.normal.y, pl.normal.z, pl.constant], i * 4); });
        fits.forEach((fit, i) => planes.set(fit.planes, (1 + i) * 24));
        if (this.instanceCount && !reference) this.ensureCullBuffers();
        this.virtualGeometry.update(virtualMeshes, (m) => slotOfMaterial.get(m.id)!, planes, this.frameIndex, viewProj.elements, this.hasPrev ? this.prevViewProj.elements : viewProj.elements);

        // Frame constants.
        const f = this.frameFloats, u = this.frameUints;
        if (this.hybridLike) {
            const wasView = this.hybridViewPrev, wasProj = this.hybridProjPrev;
            this.hybridViewPrev = this.hasPrev ? this.hybridView : Float32Array.from(camera.matrixWorldInverse.elements);
            this.hybridProjPrev = this.hasPrev ? this.hybridProj : Float32Array.from(camera.projectionMatrix.elements);
            this.hybridView = wasView; this.hybridProj = wasProj;
            this.hybridView.set(camera.matrixWorldInverse.elements);
            this.hybridViewInv.set(camera.matrixWorld.elements);
            this.hybridProj.set(camera.projectionMatrix.elements);
        }
        // The GPU projection carries the sub-pixel jitter; culling, shadows and the previous-frame matrix stay unjittered.
        this.prevJitter = this.jitter;
        this.jitter = this.shifts?.[0] ?? this.pointShift ?? (this.temporal ? TemporalResolve.jitter(this.frameIndex, Math.max(1, this.width / this.renderWidth)) : [0, 0]);
        if (this.shifts) {
            this.sampleProjection.copy(camera.projectionMatrix);
            this.sampleView.copy(camera.matrixWorldInverse);
        }
        const proj = this.depthProjection.copy(camera.projectionMatrix);
        const view = frameProjection(proj);
        this.projFocal = view.focal;
        this.perspective = view.perspective;
        this.fogProjection = view.projection;
        this.projectSample(camera.matrixWorldInverse);
        const cam = packView(f, camera, lighting, this.hasPrev ? this.prevViewProj : viewProj, this.renderWidth, this.renderHeight,
            this.jitter, this.prevJitter, Math.min(1, this.renderWidth / this.width));
        const metering = this.metering;
        if (metering && this.exposureReset) this.exposureState.write(NEUTRAL_EXPOSURE);
        f.set([scene.environmentIntensity, this.modeName === "reference" ? 0 : this.raySampleLimit, metering ? 1 : 0, this.exposureScale], 104);
        const env = this.referenceAtmosphere ? null
            : (this.modeName !== "reference" && atmo ? atmo.update(this.environments, cam.y) : null)
                ?? (scene.environment ? this.environments.acquire(scene.environment) : null);
        this.referenceEnvironment = this.modeName === "reference" && !this.referenceAtmosphere && scene.environment
            ? this.environments.referenceSampling(scene.environment) : null;
        EnvironmentCache.pack(env, this.environments.sampler, scene.environmentIntensity, scene.environmentRotation, this.envData, new Uint32Array(this.envData.buffer));
        new Uint32Array(this.envData.buffer)[14] = this.gi.dataIndex;
        const contactOn = this.contactShadows && this.perspective;
        new Uint32Array(this.envData.buffer)[15] = contactOn ? this.ao.prepare([this.renderWidth, this.renderHeight]) : 0xffffffff;
        new Uint32Array(this.envData.buffer)[16] = this.decalIndex;
        new Uint32Array(this.envData.buffer)[19] = this.virtualGeometry.tableIndex;
        this.envData[21] = this.ao.radius;  // EnvData.aoRadius is float, unlike the adjacent descriptor indices.
        new Uint32Array(this.envData.buffer)[22] = Math.max(1, Math.floor(this.pt.bounces));
        new Uint32Array(this.envData.buffer)[26] = this.hybridLike ? this.radianceCache.tableIndex : 0xffffffff;
        new Uint32Array(this.envData.buffer)[30] = this.causticWanted ? this.caustics.tableIndex : 0xffffffff;
        new Uint32Array(this.envData.buffer)[27] = Math.max(0, Math.min(16, Math.floor(this.reflectionBounces)));
        this.prepareRayPasses(primary);
        if (this.taaMirrorMotion && (primary & CAMERA_MIRROR) && this.reflectionsActive && !(this.modeName === "pt" && this.pt.accumulate) && this.temporal && !this.shifts && !this.debugView &&
            this.upscalerName !== "fsr" && this.upscalerName !== "dlss" && this.temporalWeight !== 1) {
            this.mirrorGuide ??= createTexture({width:this.renderWidth,height:this.renderHeight,format:"rg16float",
                usage:TextureUsage.Sampled | TextureUsage.Storage,name:"nova mirror motion"});
        } else {
            this.mirrorGuide?.dispose(); this.mirrorGuide = null;
        }
        if (this.mirrorGuide && this.budgetedReflections && (primary & CAMERA_MIRROR_LAYER)) {
            if (!this.mirrorTable) {
                this.mirrorLayerGuide ??= createTexture({width:this.renderWidth,height:this.renderHeight,format:"rgba16float",
                    usage:TextureUsage.Sampled | TextureUsage.Storage,name:"nova mirror layer"});
                this.mirrorTable = createBuffer({size:8,stride:4,usage:BufferUsage.Storage | BufferUsage.CopyDst,name:"nova mirror outputs"});
                this.mirrorTable.writeTextureIndices([this.mirrorGuide, this.mirrorLayerGuide],"storage");
            }
        } else this.releaseMirrorLayer();
        this.reflectionGuide = this.modeName === "hybrid" && this.hasGeometry && this.reflectionsActive && !this.rayReconstruction && !this.debugView && !this.lookData;
        this.sigmaSun = this.modeName === "hybrid" && this.hasGeometry && this.sunRayActive && !this.rayReconstruction && f[95]! > 0 && !this.debugView && !this.lookData;
        new Uint32Array(this.envData.buffer)[20] = this.hybridLike && this.hasGeometry ? (this.hybridTargets ??= new HybridTargets()).ensure(
            this.renderWidth, this.renderHeight, this.sigmaSun ? f.subarray(92, 95) : null) : 0xffffffff;
        // EnvData.reflectionSamples carries the count and an optional SRV index plus one.
        const mask = this.budgetedReflections ? this.reflectionMaskRequest : null;
        new Uint32Array(this.envData.buffer)[23] = this.reflectionSamples | (mask ? (mask.srvIndex + 1) << 8 : 0);
        if ((this.envBuffer!.sampledTextures[0] ?? null) !== mask) this.envBuffer!.sampledTextures = mask ? [mask] : [];
        new Uint32Array(this.envData.buffer)[18] = this.ssrActive ? this.ssr.reserve() : 0xffffffff;
        if (this.shareShading && this.sssOn)
            throw new NovaError("NV-RENDER-0001", "coverage cannot share screen subsurface scattering. Use single-point TAA or the shifts array in raster mode");
        this.sssTargets = this.sssOn ? this.subsurface.ensure(this.renderWidth, this.renderHeight) : null;
        new Uint32Array(this.envData.buffer)[28] = this.sssTargets ? this.sssTargets[0].uavIndex : 0xffffffff;
        new Uint32Array(this.envData.buffer)[29] = this.sssTargets ? this.sssTargets[1].uavIndex : 0xffffffff;
        if (this.shifts && this.traceModels) throw new NovaError("NV-RENDER-0001", "spatial samples cannot repeat accumulated hair or skin tracing. Disable the active hairTracing.enabled or hairTracing.skin path, or use single-point TAA");
        if (this.traceModels) {
            const h = this.hairTracing.ensure(this.renderWidth, this.renderHeight);
            this.hairTraceReset = h.fresh || this.history.reset || this.accumulatedModels !== this.traceModels;
            this.accumulatedModels = 0; // a failed dispatch cannot become a history source
            this.hairTracing.update(this.hairTraceReset);
            this.hairTraceHalf = this.hairTracing.flip();
            new Uint32Array(this.envData.buffer)[31] = h.texture.uavIndex;
        } else {
            this.hairTracing.dispose();
            new Uint32Array(this.envData.buffer)[31] = 0xffffffff;
        }
        new Uint32Array(this.envData.buffer)[17] = this.refractive ? this.refraction.ensure(this.renderWidth, this.renderHeight) : 0xffffffff;
        // Clustered light culling (raster and hybrid lighting): the grid is filled by the `lightcull` pass before resolve.
        this.lightGridActive = this.lightCulling !== "off" && this.perspective && this.modeName !== "reference" && lightCount <= MAX_CULLED_LIGHTS
            && lightCount >= (this.lightCulling === "clustered" ? 1 : Math.max(1, this.lightCullingMinLights)) && (this.instanceCount > 0 || this.forwardList.length > 0 || this.virtualGeometry.active);
        if (this.lightGridActive) {
            this.lightGridLights = lightCount;
            this.lightGridProjection.set(proj.elements);
            this.lightGridNear = (camera as PerspectiveCamera).near ?? 0.1;
            this.lightGridFar = (camera as PerspectiveCamera).far ?? 1000;
        }
        new Uint32Array(this.envData.buffer)[25] = this.lightGridActive ? this.lightGrid.reserve([this.renderWidth, this.renderHeight], lightCount) : 0xffffffff;
        this.hazePrefix = this.hazeEffects();
        this.hazeMotion = false;
        this.surfaceHaze = false;
        if (this.shifts && this.shifts.length > 1 && this.hazePrefix) {
            for (const effect of this.hazePrefix) {
                if (!effect.enabled) continue;
                if (effect === this.fogState && this.fogState.reference)
                    throw new NovaError("NV-RENDER-0001", "reference fog cannot accumulate multiple spatial projections before transparency");
                if (!effect.applyAdditionalSample)
                    throw new NovaError("NV-RENDER-0001", `effect '${effect.name}' before transparency needs PostEffect.applyAdditionalSample or placement after fog and aerial perspective`);
                if (effect !== this.fogState && effect !== this.atmosphereState?.aerialPass) this.hazeMotion = true;
            }
            // A depth-writing forward shader can replace the surface. Let it finish before applying haze.
            this.surfaceHaze = this.shareShading && !this.hazeMotion &&
                this.forwardList.every(({material}) => material.transparent || this.refractsInForward(material));
        }
        new Uint32Array(this.envData.buffer)[24] = this.hazePrefix ? (this.haze ??= new ForwardHaze()).tableIndex : 0xffffffff;
        this.envBuffer!.write(this.envData);
        const bg = scene.background;
        f.set(env && scene.backgroundEnvironment ? [0, 0, 0, 2] : bg ? [bg.r, bg.g, bg.b, 1] : [0, 0, 0, 0], 108);
        u[112] = lightCount;
        u[113] = this.frameIndex;
        u[114] = this.lookData || Math.max(0, DEBUG_VIEWS.indexOf(this.debugView));
        if (this.shifts && this.shifts.length > 1) {
            // Subtract the variance already covered by the projection centers. Repeated shifts
            // give no extra spatial coverage. Never assume better than a uniform grid.
            let x = 0, y = 0, r2 = 0;
            for (const [dx, dy] of this.shifts) { x += dx; y += dy; r2 += dx * dx + dy * dy; }
            const n = this.shifts.length;
            const spread = Math.max(0, r2 / n - (x * x + y * y) / (n * n));
            // A square pixel has total central second moment 2/12.
            u[114] |= Math.round(65535 * Math.min(1 - 1 / n, 6 * spread)) << 8;
        }
        f[115] = time.elapsed;
        this.frameBuffer = growBuffer(this.frameBuffer, f.byteLength, "nova frame", FRAME_DATA_FLOATS * 4);
        this.frameBuffer.write(f);
        if (this.upscalerName === "dlss" || this.upscalerName === "fsr" || renderConfig.frameGeneration > 1) this.packUpscalerConstants(camera, viewProj, cam);
        this.prevViewProj.copy(viewProj);
        this.hasPrev = true;
        // Voxel addresses change meaning with the grid. Invalidate the consumers as well
        // as the world-space samples, even when the resource descriptors stay unchanged.
        const cache = this.radianceCache;
        const grid = this.rcActive ? `${cache.cellSize}/${cache.lodDistance}/${cache.capacity}/${cache.vertices}` : "";
        if (grid !== this.cacheGrid) {
            this.cacheGrid = grid;
            cache.reset();
            this.history.invalidate("radiance-cache");
            this.referenceKey++;
            this.trackedFrame = -2;
        }
        // Use the same packed-state comparison as path accumulation. User shaders, streamed
        // geometry and independent layers can animate without revising those inputs.
        const trackTemporal = this.temporal && !this.pointShift && this.temporalWeight !== 1 &&
            (!this.shifts || (this.shareShading && this.modeName === "hybrid" && !this.sampleMaterialIds.size && !this.hazeMotion)) &&
            !this.forwardList.length && !this.virtualGeometry.active &&
            !this.sampleEffectsActive && !this.rayDefines.length && !this.reflectionMaskRequest && !decals.length &&
            !this.atmosphereState?.enabled && !this.fogState?.fogVolumes.length && !this.traceModels && !this.reflectionBindings.size &&
            !this.resources.hasVirtualSlots && !untrackedGeometry && !deformedNow &&
            this.upscalerName !== "dlss" && this.upscalerName !== "fsr";
        this.stableInputs = false;
        this.stableTiles = undefined;
        if (trackTemporal || reference || this.modeName === "pt" || (this.fogState?.enabled && this.fogState.reference)) {
            const revision = this.referenceKey;
            this.trackPathState(lightFloats, lightCount, camera.projectionMatrix.elements);
            const ao = this.ao.enabled ? this.ao.intensity : -1;
            // A changed coverage pattern can move the silhouette without changing the camera or variance.
            // Shifts are copied at frame entry, so in-place edits to a project array are visible here.
            const previous = this.trackedCoverage;
            const samePattern = this.shifts ? previous?.length === this.shifts.length &&
                this.shifts.every(([x,y],i) => x === previous[i]![0] && y === previous[i]![1]) : !previous;
            this.trackedCoverage = this.shifts;
            const continuous = trackTemporal && samePattern && this.trackedFrame === this.frameIndex - 1 && ao === this.trackedAo;
            this.stableInputs = continuous && revision === this.referenceKey;
            if (!continuous) this.stableTiles = undefined;
            this.trackedAo = ao;
            this.trackedFrame = trackTemporal ? this.frameIndex : -2;
        }

        this.info.drawCalls = this.instanceCount;
        this.info.triangles = triangles;
        this.info.instances = this.instanceCount;
        this.info.culled = 0;
        this.info.lights = lightCount + (sun ? 1 : 0);
        this.info.materials = materials.length;
        return drawables;
    }

    // Keep the actual packed inputs rather than a 32-bit digest. Repeated changes to the sign bit of a camera
    // coordinate (view, projected view, inverse, position) could cancel, leaving a converged image at the old view.
    private trackPathState(lightFloats: Float32Array, lightCount: number, unjittered: number[]): void {
        const playable = this.modeName !== "reference";
        const lights = new Uint32Array(lightFloats.buffer, lightFloats.byteOffset, lightCount * LIGHT_FLOATS);
        const env = new Uint32Array(this.envData.buffer, this.envData.byteOffset, this.envData.length);
        const capacity = FRAME_DATA_FLOATS + lights.length + env.length + 4;
        let changed = this.pathState.length !== capacity;
        if (changed) this.pathState = new Uint32Array(capacity);
        // A borrowed image may be written by a project pass without changing its descriptor or material version.
        changed ||= this.resources.materialImages.size > 0;
        const previous = this.pathState;
        let cursor = 0;
        const compare = (word: number): void => {
            if (previous[cursor] !== word) { changed = true; previous[cursor] = word; }
            cursor++;
        };
        compare(!playable ? 0 : this.modeName === "pt" ? 1 : this.modeName === "hybrid" ? 2 : 3);
        compare(this.causticWanted ? this.caustics.settingsRevision : 0);
        compare(this.sceneChanges);
        // A local mask describes exactly one transition, never an interrupted sequence.
        const lightsBefore = previous[cursor]!;
        const lightsNow = this.restirDI.active ? this.restirDI.inputRevision >>> 0 : 0;
        const local = lightsBefore !== 0 && lightsNow === ((lightsBefore + 1) >>> 0) ? this.restirDI.changedTiles : undefined;
        previous[cursor++] = lightsNow;
        for (let i = 0; i < FRAME_DATA_FLOATS; i++) {
            if (i === 113 || i === 115 || (i >= 64 && i < 80)) continue; // time, frame index, previous projection
            if (playable && ((i >= 16 && i < 64) || (i >= 88 && i < 92))) continue; // jitter and the matrices that carry it
            compare(this.frameUints[i]!);
        }
        if (playable) {
            // The unjittered view is already in frame words 0..15.
            const matrix = this.hybridLike ? this.hybridProj : Float32Array.from(unjittered);
            const projection = new Uint32Array(matrix.buffer, matrix.byteOffset, 16);
            for (let i = 0; i < projection.length; i++) compare(projection[i]!);
            compare((this.localShadowCasters ? 1 : 0) | (this.rtSun ? 2 : 0));
            compare(this.pt.bounces);
        }
        for (let i = 0; i < lights.length; i++) compare(lights[i]!);
        for (let i = 0; i < env.length; i++) compare(env[i]!);
        if (!changed && local) this.stableTiles = [~local[0] >>> 0, ~local[1] >>> 0];
        if (changed || lightsBefore !== lightsNow) this.referenceKey++;
    }

    // The denoiser continues changing after the last light edit. Keep normal rejection
    // until the original TAA sample has less than 1/255 of its initial weight.
    private trackLightHistory(reuse: boolean): void {
        if (!reuse || (!this.stableInputs && !this.stableTiles)) {
            this.stableTiles = undefined;
            if (this.settling) this.lightHistory.fill(0);
            this.settling = false;
            return;
        }
        if (!this.settling && !this.stableTiles) return;
        const stable: [number, number] = [0, 0];
        const retention = 1 - (this.temporalWeight ?? DEFAULT_TEMPORAL_BLEND);
        this.settling = false;
        for (let i = 0; i < 64; i++) {
            const word = i < 32 ? 0 : 1, bit = 1 << (i & 31);
            const residual = this.stableTiles && !(this.stableTiles[word] & bit) ? 1 : this.lightHistory[i]!;
            this.lightHistory[i] = residual * retention;
            if (residual < 1/255) stable[word] = (stable[word] | bit) >>> 0;
            else this.settling = true;
        }
        this.stableTiles = this.settling || !this.stableInputs ? stable : undefined;
    }

    /** Grow in records across all views. Dispatch and draw only the packed active ranges. */
    private ensureCullBuffers(): void {
        const views = this.cullViews, records = views * this.instanceCount;
        if (!this.cullArgs || this.cullArgs.disposed || this.cullArgs.size < records * 16 || !this.cullVisible || this.cullVisible.disposed) {
            const capacity = Math.max(1024, Math.ceil(records * 1.5));
            this.cullArgs?.dispose(); this.cullVisible?.dispose();
            this.cullArgs = createBuffer({ size: capacity * 16, stride: 16, usage: BufferUsage.Storage | BufferUsage.Indirect, name: "nova cull args" });
            this.cullVisible = createBuffer({ size: capacity * 4, stride: 4, usage: BufferUsage.Storage | BufferUsage.Vertex, name: "nova cull visible" });
        }
        this.cullCounters = growBuffer(this.cullCounters, views * 4, "nova cull counters", 4);
        this.cullPlaneBuffer = growBuffer(this.cullPlaneBuffer, this.cullPlanes.byteLength, "nova cull planes", 16);
        this.cullPlaneBuffer.write(this.cullPlanes);
    }

    /** Something is drawn into the visibility buffer: scene meshes or virtual meshes. */
    private get hasGeometry(): boolean { return this.instanceCount > 0 || this.virtualGeometry.active; }

    private runCull(shadowOnly = false): void {
        if (this.instanceCount === 0 || this.modeName === "reference") return;
        const count = this.instanceCount, views = this.cullViews;
        const common = {
            instances: this.instanceBuffer, planes: this.cullPlaneBuffer, args: this.cullArgs!.uav, visible: this.cullVisible!.uav, counters: this.cullCounters!.uav,
            instanceCount: count, capacity: count, viewCount: views,
        };
        // The second cull reuses the shadow records, preserving view zero for visibility.
        if (shadowOnly) this.shadowReset ??= createComputePipeline({ file: "nova/cull.slang", entry: "reset",
            defines: ["NOVA_RESET_SHADOW_VIEWS"], name: "nova reset shadow views" });
        const reset = shadowOnly ? this.shadowReset! : this.cullResetPipeline;
        reset.dispatchThreads({ ...common, view: 0, flagMask: 0, frustumTest: 0 }, [count * (shadowOnly ? views - 1 : views)]);
        if (!shadowOnly) this.cullPipeline.dispatchThreads({ ...common, view: 0, flagMask: 32, frustumTest: this.frustumCulling ? 1 : 0 }, [count]);
        const flagMask = shadowOnly || (this.rtSun && !this.fullPasses.length) ? INSTANCE_UNTRACED_CASTER : 16;
        for (let view = 1; view < views; view++) this.cullPipeline.dispatchThreads({ ...common, view, flagMask, frustumTest: 1 }, [count]);
    }

    private runShadows(): void {
        if (this.cullViews === 1) return;
        const draw = (passes: readonly ShadowPass[]): void => {
            for (let i = 0; i < passes.length; i++) {
                const first = (1 + i) * this.instanceCount;
                this.shadowRaster.draw(passes[i]!, { instances: this.instanceBuffer!, materials: this.materialBuffer!,
                    args: this.cullArgs!, visible: this.cullVisible!, count: this.instanceCount, first, visibleFirst: first });
            }
        };
        draw(this.fullPasses);
        if (this.fullPasses.length && this.shadowPasses.length) this.runCull(true);
        draw(this.shadowPasses);
    }
    private shadowReset: ComputePipeline | null = null;

    /** Virtual textures: marks the pages the visible pixels need (nova/vt_feedback), before the resolve pass samples them. */
    private runVtFeedback(): void {
        if (this.modeName === "reference" || !this.hasGeometry) return;
        for (const system of VirtualTextureSystem.all) {
            if (!system.active) continue;
            system.feedback({ frame: this.frameBuffer!, instances: this.instanceBuffer!, materials: this.materialBuffer!, visibility: this.visibility, env: this.envBuffer! }, [this.renderWidth, this.renderHeight], this.frameIndex);
        }
    }

    private drawVisibilitySamples(): void {
        const pointDepth = this.depthRequested && this.temporal && !this.shifts && this.upscalerName !== "dlss" && this.upscalerName !== "fsr";
        this.history.rotateDepth(pointDepth && this.pixelsReady && !this.temporalEffectsChanged, this.temporalWeight,
            this.depthProjection.elements, this.prevJitter);
        this.pixelsReady = false;
        if (this.shareShading) {
            const shifts = this.shifts!, extra = this.extraVisibility;
            this.prepareLayers(shifts.length - 1, this.forwardList.length > 0 || this.sampleEffectsActive || this.hazeMotion);
            this.integrateSky = !this.layers && shifts.length > 1 && !!this.atmosphereState?.enabled;
            const sky = this.integrateSky ? new Float32Array(shifts.length * 16) : null;
            const format = this.visibilityBits ? "r32uint" : "rg32uint";
            while (extra.length && (extra.length >= shifts.length || extra[0]!.format !== format)) extra.pop()!.dispose();
            for (let i = 0; i < shifts.length - 1; i++) {
                const target = extra[i] ??= this.createVisibility(format);
                const depth = this.layers?.depth[i] ?? this.depth;
                sky?.set(this.frameFloats.subarray(48,64), i*16);
                this.runVisibility(target, depth);
                this.nextSample(shifts[i+1]!);
            }
            if (sky) {
                sky.set(this.frameFloats.subarray(48,64), (shifts.length-1)*16);
                this.skyMatrices ??= createBuffer({size: 32*64, stride: 64, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "nova sky inverse matrices"});
                this.skyMatrices.write(sky);
            }
        }
        this.runVisibility();
    }

    private runVisibility(target = this.visibility, depth = this.depth): void {
        if (this.modeName === "reference") return;
        const virtual = this.virtualGeometry.active;
        if (this.instanceCount === 0) {
            target.clear([0, 0, 0, 0]);
            depth.clear([0, 0, 0, 0], 0);
        } else {
            const packed = target.format === "r32uint";
            const pipeline = packed ? (this.packedVisibilityPipeline ??= this.createVisibilityPipeline(true)) : this.visibilityPipeline;
            pipeline.draw({ frame: this.frameBuffer, instances: this.instanceBuffer, materials: this.materialBuffer,
                ...(packed ? { instanceBits: this.visibilityBits } : {}) }, {
                targets: [target], depth, clearColor: [0, 0, 0, 0], clearDepth: 0,
                instanceBuffer: this.cullVisible!, indirect: { buffer: this.cullArgs!, count: this.instanceCount },
            });
        }
        if (virtual) this.virtualGeometry.run(this.frameBuffer!, this.visibility, this.depth, this.materialBuffer!);
    }

    private ensureDfg(): void {
        if (this.dfgBuilt) return;
        this.dfgPipeline.dispatchThreads({ output: this.dfg.uav, size: 64 }, [64, 64]);
        this.dfgBuilt = true;
    }

    /** What the last ray update executed. Tightened cutouts support refitting immediately. For other static meshes the first local position patch builds an updatable BLAS.
     * Further position patches refit it while GPU buffers and indices stay stable. Shading-only
     * patches keep both structures. See {@link BufferAttribute.markUpdated} and {@link Renderer.graphicsSnapshot}. */
    get accelStats(): { tlas: "none" | "update" | "build"; blasBuilds: number; blasRefits: number; skipped: number } {
        return { tlas: this.accel.lastTlas, blasBuilds: this.accel.lastBlasBuilds, blasRefits: this.accel.lastBlasRefits, skipped: this.accel.skipped };
    }

    private updateAccel(): void {
        const reference = this.modeName === "reference";   // the reference traces everything (untraced foliage included)
        if (this.cutouts.bytes) {
            for (const slot of this.slots) if (slot.rayGeo) this.cutouts.update(this.resources,slot.geo,slot.rayGeo);
        }
        if (this.refMeshesStamp !== this.accelChanges) {
            this.refMeshes = this.slots.map((slot) => ({ start: slot.start, count: slot.count, geo: slot.rayGeo ?? slot.geo, opaque: slot.opaque, caster: slot.caster, traced: reference || slot.traced, cullBack: slot.cullBack }));
            this.refMeshesStamp = this.accelChanges;
        }
        // Deforming meshes (skinned, morphed) rewrite their vertices every frame: the BLASes of those are refitted.
        this.accel.update(this.refMeshes, this.instStore, this.accelChanges, this.deformationFrame,
            { layout: this.layoutChanges, frame: this.prepareCount, touched: this.touchedChunks, chunk: INSTANCE_CHUNK, records: this.instanceCount });
        this.accelPreparedFrame = this.prepareCount;
    }

    /** Ambient visibility of opaque surfaces. Use {@link AmbientOcclusion.fromLinearDepth} for custom passes. */
    get ao(): AmbientOcclusion {
        return this.aoState ??= new AmbientOcclusion();
    }

    private atmosphereState: Atmosphere | null = null;
    private fogState: VolumetricFog | null = null;

    /**
     * Physical sky: when set, the sky is drawn where nothing is drawn, the opaque scene gets aerial perspective (in `effects`), and the
     * environment map that lights the scene is rendered from the sky (it replaces `scene.environment`). Set null to remove it.
     *
     * @example
     * renderer.atmosphere = new Atmosphere();
     */
    get atmosphere(): Atmosphere | null { return this.atmosphereState; }
    set atmosphere(value: Atmosphere | null) {
        if (value === this.atmosphereState) return;
        this.effects.remove("aerial-perspective");
        this.atmosphereState = value;
        value?.attach(this.effects, "fog");
    }

    /** Volumetric fog and light shafts fade distant objects (体积雾, off until `renderer.fog.enabled = true`); runs in `effects` after the aerial perspective. */
    get fog(): VolumetricFog {
        if (!this.fogState) {
            this.fogState = this.effects.add(new VolumetricFog());
        }
        return this.fogState;
    }

    private runSky(i = 0): void {
        if (this.lookData) return;
        const atmosphere = this.atmosphereState;
        if (!atmosphere?.enabled || this.modeName === "reference") return;
        atmosphere.drawSky({ target: this.layers?.color[i] ?? this.hdr, frame: this.frameBuffer!, exposure: this.exposureState,
            size: [this.renderWidth, this.renderHeight], reuseSkyView: i > 0,
            ...(this.surfaceHaze && this.fogState?.coverSky && this.hazePrefix?.has(this.fogState)
                ? { skyFog: this.fogState.hazeSource()?.volume } : {}),
            ...(this.integrateSky ? { coverage: { table: this.visibilityTable!, inverseViewProjections: this.skyMatrices! } }
                : { depth: this.layers?.depth[i] ?? this.depth }) });
    }

    private runAo(): void {
        this.aoActive = false;
        this.aoIntegrated = this.modeName === "hybrid" && this.rtGiActive && this.rcActive;
        if (this.ssrActive && !this.currentSsr) this.ssr.build(this.depth);
        if (this.modeName === "reference" || !this.hasGeometry || !this.perspective) return;
        const contact = this.contactShadows;
        const screenAo = this.ao.enabled && !this.rtaoActive && !this.aoIntegrated;
        if (!screenAo && !contact) return;
        // Contact shadows still consume linear depth even when GI or ray AO provides visibility.
        this.ao.run(this.depth, this.frameBuffer!, [this.renderWidth, this.renderHeight], this.depthProjection, this.frameIndex, screenAo);
        this.aoActive = screenAo;
    }

    // Resolve feature selection must precede history allocation and spatial validation on the very first draw.
    private prepareRayPasses(primary: number): void {
        const screen = !this.lookData && (this.modeName === "raster" || this.modeName === "hybrid");
        this.sssOn = screen && this.subsurface.enabled && !!(primary & SCREEN_SSS);
        const rt = SceneAccel.supported && this.instanceCount > 0 && this.modeName !== "reference";
        this.reflectionsActive = (this.rayTracedReflections || this.modeName === "pt") && rt;
        this.sunRayActive = this.rtSun && rt;
        this.giRequested = this.rayTracedGi;
        this.rtGiActive = this.hybridLike && (this.giRequested || this.modeName === "pt") && rt;
        this.rtaoActive = this.hybridLike && this.ao.enabled && rt && !this.rtGiActive;
        this.transmissionActive = rt && this.hybridLike && !!(primary & CAMERA_GLASS);
        this.traceActive = this.reflectionsActive || this.sunRayActive || this.rtaoActive || this.rtGiActive || this.transmissionActive
            || (rt && (this.localShadowCasters || (this.hybridLike && this.restirDI.active)));
        this.reuseRoute = !this.restirGi.enabled ? "disabled" : !this.hybridLike ? "outside-mode" :
            this.modeName === "hybrid" && !this.restirGi.hybrid ? "hybrid-disabled" : !this.hasGeometry ? "empty" :
            this.modeName === "hybrid" && !this.giRequested ? "gi-disabled" : !this.rtGiActive ? "no-ray-input" : "ready";
        this.cacheRoute = !this.radianceCache.enabled ? "disabled" : !this.hybridLike ? "outside-mode" :
            !this.hasGeometry ? "empty" : !this.traceActive ? "no-rays" : "ready";
        this.ssrRoute = !screen ? "outside-screen-path" : this.debugView ? "debug" : !this.ssr.enabled ? "disabled" :
            this.reflectionsActive ? "ray-traced" : !this.perspective ? "orthographic" : !this.hasGeometry ? "empty" : "screen";
        const ssr = this.ssrRoute === "screen";
        const current = ssr && this.ssr.source === "current";
        if (current && this.modeName !== "raster")
            throw new NovaError("NV-RENDER-0001", "ssr.source=current requires raster when screen reflections are active");
        if (ssr !== this.ssrActive || current !== this.currentSsr) {
            this.hybridReset = true;
            this.history.invalidate("ssr");
            this.ssr.reset();
        }
        this.currentSsr = current;
        this.ssrActive = ssr;
        this.traceModels = screen && this.reflectionsActive
            ? primary & ((this.hairTracing.enabled ? TRACE_HAIR : 0) | (this.hairTracing.skin ? TRACE_SKIN_EYE : 0)) : 0;
    }

    /** Probe update of the global illumination (before the lighting pass). */
    private runGi(): void {
        if (this.modeName === "reference") return;
        const gi = this.gi;
        const on = gi.enabled && SceneAccel.supported && this.instanceCount > 0;
        // Keep requested fog visibility active across empty frames. SceneAccel also handles an empty TLAS.
        this.fogRayActive = !!this.fogState?.wantsRays;
        if (on || this.traceActive || this.fogRayActive) {
            this.ensureDfg();
            this.environments.build();
            this.updateAccel();
            if (this.sceneYStamp !== this.sceneChanges && (this.sceneY === null || (this.frameIndex & 15) === 0)) {
                // Vertical extent of the scene from the instance bounding spheres (float 44..47 of every record).
                let lo = Infinity, hi = -Infinity;
                for (let i = 0; i < this.instanceCount; i++) {
                    const o = i * INSTANCE_FLOATS + 44;
                    const y = this.instStore[o + 1]!, r = this.instStore[o + 3]!;
                    if (r > 250) continue;   // ground planes and skyboxes would stretch the extent
                    lo = Math.min(lo, y - r); hi = Math.max(hi, y + r);
                }
                this.sceneY = lo <= hi ? [lo, hi] : null;
                this.sceneYStamp = this.sceneChanges;
            }
        }
        gi.traced = this.rtGiActive;
        gi.update(on ? this.accel : null, this.camPos, this.frameIndex, {
            frame: this.frameBuffer!, instances: this.instanceBuffer!, materials: this.materialBuffer!, lights: this.lightBuffer!, env: this.envBuffer!,
            dfg: this.dfg, linearClamp: this.linearClamp,
        }, this.sceneY, this.rayDefines);
    }

    /** Reference mode: adds samples to the path traced image (which is written to `hdr`, ready for tone mapping). */
    private runReference(): void {
        if (this.modeName !== "reference") return;
        this.ensureDfg();
        this.environments.build();
        this.updateAccel();
        const defines = this.detailDefines();
        if (this.hasReferenceDispersion) defines.push("NOVA_REFERENCE_DISPERSION");
        if (this.hasGlass) defines.push("NOVA_REFERENCE_REFRACTIVE_MEDIA");
        this.reference.render(this.accel, this.referenceKey, {
            frame: this.frameBuffer!, instances: this.instanceBuffer!, materials: this.materialBuffer!, lights: this.lightBuffer!, env: this.envBuffer!,
            dfg: this.dfg, linearClamp: this.linearClamp,
            projection: this.perspective ? "perspective" : "orthographic",
            ...(this.referenceAtmosphere ? { atmosphere: this.referenceAtmosphere } : {}),
            ...(this.referenceEnvironment ? { environment: this.referenceEnvironment } : {}),
        }, this.hdr, [this.renderWidth, this.renderHeight], this.frameIndex, defines);
    }

    // Reuse the same receiver history for sampling and denoising, even when integrated
    // coverage does not request a separate temporal color resolve.
    private get resetHybridLighting(): boolean {
        return this.hybridReset || (this.shareShading ? this.history.resetLighting : this.history.reset);
    }

    /** Hybrid mode: ReSTIR DI over the light cloud and the emissive meshes (before the resolve pass reads the result). */
    private runRestir(): void {
        if (!this.hybridLike || !this.hasGeometry || !this.traceActive || !this.restirDI.active) { this.restirDI.ran = false; this.restirDI.reset(); return; }
        if (this.resetHybridLighting) this.restirDI.reset();
        this.restirDI.run({
            nrd: !this.rayReconstruction && !this.ptShowing,
            frame: this.frameBuffer!, instances: this.instanceBuffer!, materials: this.materialBuffer!, lights: this.lightBuffer!, env: this.envBuffer!,
            visibility: this.visibility, dfg: this.dfg, linearClamp: this.linearClamp, tlas: this.accel.tlas,
        }, [this.renderWidth, this.renderHeight], this.camPos as [number, number, number]);
    }

    /** ReSTIR DI (hybrid mode): candidate budget per receiver, light grid and emissive meshes.
     * @effect 多光源与自发光网格照亮场景，轮廓处按可见表面独立采样并检查遮挡。Light clouds and emissive meshes illuminate separate surfaces at silhouette edges.
     * Check {@link GraphicsSnapshot.restir}, {@link GraphicsSnapshot.coverageLightSampling} and
     * {@link GraphicsSnapshot.nrdLightConfidence} for local lighting response after LightCloud.markDirty(). */
    get restir(): RestirSettings { return this.restirDI.settings; }

    /** Bins the local lights into the cluster grid the resolve and forward lighting read (see {@link lightCulling}). */
    private runLightCull(): void {
        if (!this.lightGridActive) return;
        this.lightGrid.build(this.frameBuffer!, this.lightBuffer!, this.lightGridLights, [this.renderWidth, this.renderHeight], this.lightGridProjection, this.lightGridNear, this.lightGridFar);
    }

    /** Finds the casters and builds the photon emitters of this frame; true when the caustic map has something to do (the shaders then find it through EnvData.caustic). */
    private prepareCaustics(drawables: Mesh[], lighting: ReturnType<typeof packLights>): boolean {
        const { lightFloats, lightCount, sun, sunDirection: d } = lighting;
        const c = this.caustics;
        const reference = this.modeName === "reference";
        const rt = SceneAccel.supported && (this.modeName !== "raster" || this.rayTracedReflections || this.rayTracedShadows);
        if (!c.enabled || !rt || this.instanceCount === 0 || !this.perspectiveOrReference(reference)) {
            if (++this.causticIdle === 121) c.dispose();
            c.idle();
            this.causticEmitters = false;
            return false;
        }
        const lightUints = new Uint32Array(lightFloats.buffer, lightFloats.byteOffset, lightFloats.length);
        const scene = (): import("./caustics").CausticScene => {
            const lights: CausticLight[] = [];
            for (let i = 0; i < lightCount; i++) {
                const o = i * LIGHT_FLOATS, type = lightUints[o + 7]!;
                if (type > 1) continue;
                lights.push({
                    index: i, position: [lightFloats[o]!, lightFloats[o + 1]!, lightFloats[o + 2]!], color: [lightFloats[o + 4]!, lightFloats[o + 5]!, lightFloats[o + 6]!], range: lightFloats[o + 3]!,
                    spot: type === 1, direction: [lightFloats[o + 8]!, lightFloats[o + 9]!, lightFloats[o + 10]!], cosOuter: lightFloats[o + 11]!, cosInner: lightFloats[o + 12]!,
                });
            }
            const air = this.referenceAtmosphere ? this.atmosphereState : null;
            return {
                sun: sun && d ? { toSun: [-d.x, -d.y, -d.z], color: [sun.color.r * sun.intensity, sun.color.g * sun.intensity, sun.color.b * sun.intensity],
                    ...(reference ? { angularRadius: Math.max(sun.angularSize / 2, 1e-4) } : {}) } : null,
                ...(air ? { atmosphereSun: { toSun: [air.sunDirection.x, air.sunDirection.y, air.sunDirection.z],
                    color: [air.sunIntensity, air.sunIntensity, air.sunIntensity], atmosphereRadius: air.sunAngularDiameter / 2 } } : {}),
                lights, spheres: { store: this.instStore, stride: INSTANCE_FLOATS, offset: 44, count: this.instanceCount },
            };
        };
        const solarStamp = (): string => {
            // Only evaluated with casters. Include the sun spectrum and unquantized direction, not only intensity.
            const solar = sun && d ? [d.x, d.y, d.z, sun.intensity, sun.color.r, sun.color.g, sun.color.b, reference ? sun.angularSize : 0].join(",") : "";
            return `${solar}/${this.referenceAtmosphere?.key ?? ""}`;
        };
        this.causticEmitters = c.update(drawables, this.sceneChanges, scene, solarStamp, lightUints.subarray(0, lightCount * LIGHT_FLOATS), reference);
        if (this.causticEmitters) this.causticIdle = 0;
        else if (++this.causticIdle === 121) c.dispose();
        return this.causticEmitters;
    }

    private perspectiveOrReference(reference: boolean): boolean { return reference || this.hasGeometry; }

    /** Caustic map: photons from the lights through the mirrors, metals and glass of the scene, merged with the history, before the passes that read it. */
    private runCaustics(): void {
        if (!this.causticWanted) return;
        const reference = this.modeName === "reference";
        const live = this.causticEmitters && (reference || this.traceActive || this.modeName === "pt");
        this.caustics.prepare(live, reference);
        if (!live) return;
        this.ensureDfg();
        this.environments.build();
        const fog = reference ? this.reference.prepareFog() : null;
        if (reference) {
            if (fog?.scatters && this.caustics.hasLocalEmitters) {
                throw new NovaError("NV-RENDER-0001", "reference scattering fog cannot receive caustics from point or spot lights");
            }
            this.updateAccel();
            const key = `${this.referenceKey}/${fog?.key ?? ""}/${this.referenceAtmosphere?.key ?? ""}`;
            if (key !== this.causticKey) { this.causticKey = key; this.caustics.reset(); }
        }
        this.caustics.run({
            frame: this.frameBuffer, instances: this.instanceBuffer, materials: this.materialBuffer, lights: this.lightBuffer, env: this.envBuffer,
            dfg: this.dfg, linearClamp: this.linearClamp, tlas: this.accel.tlas,
        }, this.frameIndex, fog, this.referenceAtmosphere?.data, this.rayDefines);
    }

    /** Whether the radiance cache feeds the path tracer this frame. */
    private get rcActive(): boolean { return this.cacheRoute === "ready"; }

    /** Radiance cache: update paths from the camera and the merge with the history, before the resolve pass reads it. */
    private runRcache(): void {
        if (!this.hybridLike || !this.hasGeometry || !this.traceActive) return;
        this.radianceCache.prepare(this.rcActive);
        if (!this.rcActive) return;
        this.ensureDfg();
        this.environments.build();
        if (this.referenceKey !== this.rcKey) { this.rcKey = this.referenceKey; this.rcStill = 0; } else this.rcStill++;
        this.radianceCache.run({
            frame: this.frameBuffer, instances: this.instanceBuffer, materials: this.materialBuffer, lights: this.lightBuffer, env: this.envBuffer,
            dfg: this.dfg, linearClamp: this.linearClamp, tlas: this.accel.tlas,
        }, [this.renderWidth, this.renderHeight], this.frameIndex, this.rayDefines);
        this.cacheRan = true;
    }

    private detailDefines(): string[] {
        const features: string[] = [...BUILTIN_MATERIAL_DEFINES, ...this.rayDefines];
        if (this.hasLeaves) features.push("NOVA_REFERENCE_LEAVES");
        if (this.resources.hasAntiTile) features.push("NOVA_ANTITILE");
        if (this.groundContactSeen) features.push("NOVA_GROUND_CONTACT");
        return features;
    }

    private resolvePipelineFor(mode: string, plain = false): ComputePipeline {
        // Compile only paths reachable by this dispatch. Hardware support alone does not schedule rays.
        const rays = this.traceActive;
        const clay = this.debugView === "clay";
        const defines = rays ? ["NOVA_RT"] : [];
        if (mode === "raster") defines.push("NOVA_RASTER");
        else if (mode === "hybrid") defines.push("NOVA_NO_PT");
        if (plain || !this.hasHair) defines.push("NOVA_NO_HAIR");
        if (plain || !this.hasEye) defines.push("NOVA_NO_EYE");
        if (!this.resources.hasVirtualSlots) defines.push("NOVA_NO_VT");
        if (!this.causticWanted) defines.push("NOVA_NO_CAUSTIC");
        if (!this.hasLocalLights) defines.push("NOVA_NO_LOCAL_LIGHTS");
        defines.push(...this.detailDefines());
        const trace = plain ? 0 : this.traceModels;
        if (trace & TRACE_HAIR) defines.push("NOVA_HAIR_TRACE");
        if (trace & TRACE_SKIN_EYE) defines.push("NOVA_SKIN_TRACE");
        if (trace) defines.push("NOVA_TRACE_ACCUM");
        if (trace && this.hairTracing.budgeted) defines.push("NOVA_TRACE_BUDGET");
        if (plain || !this.sssOn) defines.push("NOVA_NO_SKIN");
        if (!this.localShadowCasters) defines.push("NOVA_NO_LOCAL_SHADOW");
        if (!this.virtualGeometry.active) defines.push("NOVA_NO_VG");
        if (this.decalIndex === 0xffffffff) defines.push("NOVA_NO_DECAL");
        if (!this.ssrActive) defines.push("NOVA_NO_SSR");
        if (rays && !this.reflectionsActive) defines.push("NOVA_NO_RT_REFLECTIONS");
        if (!this.hasGlass || !rays) defines.push("NOVA_NO_GLASS");
        if (rays && mode === "hybrid" && !this.rtGiActive) defines.push("NOVA_NO_RT_GI");
        // Diffuse GI also follows specular chains even with camera reflections disabled.
        if ((!this.reflectionsActive && !this.rtGiActive) || Math.floor(this.reflectionBounces) > 0) defines.push("NOVA_NO_CHAIN_OFF");
        if (clay) defines.push("NOVA_CLAY");
        if (this.shareShading) defines.push("NOVA_COVERAGE");
        if (this.mirrorTable) defines.push("NOVA_MIRROR_LAYER");
        if (this.mirrorGuide) defines.push("NOVA_MIRROR_MOTION");
        if (this.lookData) defines.push("NOVA_LOOK_DATA");
        if (!plain) this.resolveDefines = Object.freeze(defines);
        const key = JSON.stringify(defines);
        let pipeline = this.resolvePipelines.get(key);
        if (!pipeline) {
            // Record one exact variant for removing surface models. Never spend GPU time running the larger
            // program on plain surfaces, or manufacture combinations of unrelated lights, modes or layouts.
            if (!plain && renderConfig.packageRecording && (this.hasHair || this.hasEye || this.sssOn || trace))
                this.resolvePipelineFor(mode, true);
            const begin = performance.now();
            pipeline = createComputePipeline({ file: "nova/resolve.slang", entry: "main", name: `nova resolve (${mode}${rays ? "+rt" : ""})`, defines });
            const createMs = performance.now() - begin;
            if (plain) this.resolvePrepared = Object.freeze({ defines: Object.freeze(defines), createMs });
            else this.resolveCreateMs = createMs;
            this.resolvePipelines.set(key, pipeline);
        }
        return pipeline;
    }

    private runResolve(projectionIndex = 0): void {
        if (this.modeName === "reference") return;
        this.ensureDfg();
        this.environments.build();
        if (this.modeName === "pt" && this.hasGeometry && this.pt.accumulate) this.ptAccum.begin(this.referenceKey, this.hdr, this.pt);
        if (this.hybridLike && this.hasGeometry) {
            this.hybridTargets?.publishLights(this.restirDI.ran ? this.restirDI.outputs : null);
            this.hybridTargets?.publishGi(this.restirGiActive ? this.restirGi.prepare(this.renderWidth, this.renderHeight) : null);
            this.hybridTargets?.touch(this.reflectionGuide);
        }
        const sss = this.sssOn;
        if (sss) this.subsurface.clear(this.renderWidth, this.renderHeight);
        const layerChannels = !this.layers ? 0 : this.layers.motion.length ? 2 : 1;
        if (this.layers) this.layers.table.writeTextureIndices([...this.layers.color, this.hdr, ...this.layers.motion], "storage");
        this.visibilityTable = this.shareShading ? this.coverage.bind([...this.extraVisibility, this.visibility], this.shifts!, this.visibilityBits) : undefined;
        const pipeline = this.resolvePipelineFor(this.modeName);
        const size = [this.renderWidth, this.renderHeight] as const;
        const params = {
            frame: this.frameBuffer, instances: this.instanceBuffer, materials: this.materialBuffer, lights: this.lightBuffer,
            ...(this.visibilityTable ? { coverage: this.visibilityTable } : { visibility: this.visibility }),
            output: this.layers?.table ?? this.hdr.uav,
            motion: this.motion.uav, dfg: this.dfg, linearClamp: this.linearClamp, env: this.envBuffer, exposureState: this.exposureState, shadow: this.shadows.dataBuffer,
            ao: this.aoActive ? this.ao.texture : this.dfg, flags: (layerChannels << 28) | (this.integrateSky ? 16384 : 0) | (this.sampleMaterialIds.size ? 8192 : 0) | (this.aoActive ? 1 : 0) | (this.reflectionsActive ? 2 : 0) | (this.traceActive && this.localShadowCasters ? 4 : 0) | (this.sunRayActive ? 8 : 0) | (this.ssrActive ? 16 : 0) | (this.currentSsr ? 32768 : 0) | (this.rtaoActive ? 32 : 0) | (this.rtGiActive ? 64 : 0) | (this.modeName === "pt" ? 128 : 0) | (sss ? SCREEN_SSS : 0) | (this.traceModels ? this.traceModels | (this.hairTraceHalf ? 1024 : 0) | (this.hairTraceReset ? 2048 : 0) | (Math.max(1, Math.min(255, Math.round(this.hairTracing.frames))) << 16) | ((this.hairTracing.stride - 1) << 24) : 0), aoPower: this.ao.intensity,
            ...(this.traceActive ? { tlas: this.accel.tlas } : {}),
            ...(this.mirrorGuide ? { mirrorMotion: this.mirrorTable ?? this.mirrorGuide.uav } : { projection: [projectionIndex, this.shifts?.length ?? 1] }),
        };
        if (this.currentSsr) {
            // No reflection lookup, no projection advance, no history feedback into the source.
            pipeline.dispatchThreads({ ...params, flags: params.flags & ~16 }, size);
            this.ssrPasses++;
            if (sss) { this.runSss(); this.subsurface.clear(this.renderWidth, this.renderHeight); }
            this.ssr.capture(this.hdr, { exposure: { frame: this.frameBuffer!, state: this.exposureState } });
            this.ssr.build(this.depth);
        }
        if (this.surfaceHaze) {
            const ctx = this.postContext(this.renderWidth, this.renderHeight);
            if (this.perspective && this.atmosphereState?.aerialPass?.enabled && this.hazePrefix!.has(this.atmosphereState.aerialPass))
                this.atmosphereState.buildAerialPerspective(ctx);
            if (this.fogState?.enabled && this.hazePrefix!.has(this.fogState)) {
                this.bindFog();
                this.fogState.buildVolume(ctx);
            }
            this.publishHaze();
            params.flags |= COVERAGE_HAZE;
            this.hazePasses = this.shifts!.length;
        }
        pipeline.dispatchThreads(params, size);
        if (this.layers && !this.hybridLike) this.nextSample(this.shifts![0]!);
    }

    /** Blurs the irradiance of the skin pixels and adds it to the image (raster) or to the diffuse signal the denoiser takes (hybrid). */
    private runSss(): void {
        if (!this.sssOn) return;
        const hybrid = this.modeName === "hybrid";
        const target = hybrid ? this.hybridTargets!.giTargets.diffuseSignal : this.hdr;
        this.subsurface.run(target, this.renderWidth, this.renderHeight, this.sssFocal, hybrid);
    }

    /** Whether ReSTIR GI reuses the indirect bounce this frame (the resolve pass then writes its initial samples). */
    private get restirGiActive(): boolean {
        return this.reuseRoute === "ready" && !!this.hybridTargets;
    }

    /** Hybrid and path tracing modes: temporal and spatial reuse of the indirect bounce, correcting the lighting the resolve pass wrote. */
    private runRestirGi(): void {
        if (!this.restirGiActive || !this.hybridTargets) return;
        this.restirGi.run({
            frame: this.frameBuffer, instances: this.instanceBuffer, materials: this.materialBuffer, lights: this.lightBuffer, env: this.envBuffer,
            linearClamp: this.linearClamp, tlas: this.accel.tlas,
        }, { ...this.hybridTargets.giTargets, exposureState: this.exposureState, motion: this.motion, output: this.hdr, signalOnly: this.shareShading }, [this.renderWidth, this.renderHeight], this.history.resetLighting || this.hybridReset);
    }

    /** Path tracing mode: the view stood still long enough that the average of the accumulated frames is what is shown. */
    private get ptShowing(): boolean {
        return this.modeName === "pt" && this.pt.accumulate && this.hasGeometry && this.ptAccum.frames >= Math.max(1, this.pt.accumulateAfter);
    }

    /** Path tracing mode: frames in the running sum of the static accumulation (0 after the view changed; read it with `ctl eval "__novaRenderer.ptSamples"`). */
    get ptSamples(): number { return this.ptAccum.frames; }

    /** Path tracing mode: adds the raw noisy frame the resolve pass wrote to the running sum (while the view stands still). */
    private runPtAccumulate(): void {
        if (this.modeName !== "pt" || !this.pt.accumulate || !this.hasGeometry) return;
        if (this.rcActive && this.ptAccum.frames === 0 && this.rcStill < this.radianceCache.warmup) return;   // the cache is still filling in: do not sum its dark frames
        this.ptAccum.add(this.hdr, this.frameFloats[106] ? this.exposureState : undefined);
    }

    /** Path tracing mode: shows the average once enough frames are in the sum. */
    private runPtShow(): void {
        if (!this.ptShowing) return;
        this.ptAccum.show(this.hdr, this.frameFloats[106] ? this.exposureState : undefined);
    }

    /** Hybrid mode: denoises the diffuse and specular signals of the resolve pass and puts the recombined, clean lighting into `hdr`. */
    private runHybrid(): void {
        if (!this.hybridLike || !this.hasGeometry || !this.hybridTargets) { this.hybridReset = true; return; }
        if (this.ptShowing) { this.hybridReset = true; return; }   // the average of the accumulated frames needs no denoiser
        if (this.rayReconstruction) { this.hybridReset = false; return; }   // the upscale pass denoises
        const w = this.renderWidth, h = this.renderHeight;
        this.nrdReset = this.resetHybridLighting;
        this.hybridTargets.denoise(this.motion, {
            worldToView: this.hybridView, worldToViewPrev: this.hybridViewPrev, viewToClip: this.hybridProj, viewToClipPrev: this.hybridProjPrev,
            jitter: this.jitter, jitterPrev: this.prevJitter, frameIndex: this.frameIndex, reset: this.nrdReset, frameMs: Math.max(1, time.delta * 1000),
        }, w, h, this.nrdReset ? undefined : this.restirDI.confidence);
        this.hybridTargets.combine(this.hdr, w, h, { frame: this.frameBuffer!, state: this.exposureState },
            this.shareShading ? {table: this.layers?.table, count: this.shifts!.length, linearClamp: this.linearClamp,
                haze: this.surfaceHaze ? this.haze!.tableIndex : undefined} : undefined);
        this.hybridReset = false;
    }

    private forwardPipeline(material: Material, motion: boolean): GraphicsPipeline {
        const slang = material instanceof SlangMaterial;
        const file = slang ? material.file : "nova/forward_standard.slang";
        const adapt = slang && material.motion === "auto";
        const blend = material.transparent || this.refractsInForward(material) ? "alpha" : "none";
        const depthWrite = slang ? material.depthWrite && !material.transparent : false;
        const defines = slang ? material.defines : BUILTIN_MATERIAL_DEFINES;
        const key = JSON.stringify([file, adapt, blend, depthWrite, motion, defines]);
        let p = this.forwardPipelines.get(key);
        if (!p) {
            p = createGraphicsPipeline({
                file: adapt ? "nova/forward/entry.slang" : file, vertexEntry: "vsMain", pixelEntry: adapt ? "novaForwardPixel" : "psMain",
                colorFormats: motion ? ["rgba16float", "rg16float"] : ["rgba16float"], depthFormat: "depth32float", cull: "none",
                defines: adapt ? [...defines, `NOVA_FORWARD_SOURCE="${file.replaceAll("\\", "/")}"`] : [...defines],
                blend, depthTest: true, depthWrite, depthCompare: "greaterequal", name: `forward ${file}`,
            });
            this.forwardPipelines.set(key, p);
        }
        return p;
    }

    private projectSample(view: Matrix4): void {
        const proj = this.depthProjection, f = this.frameFloats;
        projectFrame(f, proj, view, this.jitter, this.renderWidth, this.renderHeight);
    }

    private nextSample(shift: [number, number]): void {
        this.jitter = shift;
        this.depthProjection.copy(this.sampleProjection);
        this.projectSample(this.sampleView);
        if (this.lightGridActive) this.lightGridProjection.set(this.depthProjection.elements);
        this.frameFloats.set(this.jitter, 88);
        this.frameBuffer!.write(this.frameFloats);
    }

    private finishProjection(i: number, sum: boolean): void {
        const input = this.layers?.color[i] ?? this.hdr;
        let result = input;
        if (this.sampleEffectsActive) {
            this.depthRevision++;
            const ctx = this.postContext(this.renderWidth, this.renderHeight, i);
            result = this.sampleEffects.run(ctx, input);
            this.sampleEffectPasses++;
        }
        try {
            if (sum) this.spatial.add(result);
            else if (result !== input) this.postResources.copy(result, input);
        } finally {
            if (result !== input) this.postResources.release(result);
        }
    }

    private finishSamples(): void {
        if (this.lookData) return;
        if (this.shifts && (!this.shareShading || this.layers) && this.shifts.length > 1) {
            if (!this.shareShading) this.spatial.reset();
            this.finishProjection(0, !this.shareShading);
            for (let i = 1; i < this.shifts.length; i++) {
                this.nextSample(this.shifts[i]!);
                if (!this.shareShading) {
                    this.runVisibility();
                    this.runAo();
                    this.runLightCull();
                    this.runResolve(i);
                    this.runSss();
                }
                this.runSky(i);
                this.drawForward(i);
                this.finishProjection(i, !this.shareShading);
            }
            if (this.layers) this.spatial.combine([...this.layers.color, this.hdr], this.hdr);
            else this.spatial.resolve(this.hdr);
        } else if (this.sampleEffectsActive) this.finishProjection(0, false);
        if (this.ssrActive && !this.currentSsr) this.ssr.capture(this.hdr, {
            exposure: { frame: this.frameBuffer!, state: this.exposureState }, depth: this.depth, shifts: this.shifts ?? [this.jitter],
        });
    }

    private drawForward(i = 0): void {
        const depth = this.layers?.depth[i] ?? this.depth, target = this.layers?.color[i] ?? this.hdr;
        if (this.modeName === "reference") return;
        if (!this.forwardList.length) {
            if (this.hazePrefix && !this.surfaceHaze) this.runHaze(i, target);
            return;
        }
        // Opaque SlangMaterial objects first (any order, depth write), then transparent ones far to near.
        const blended = (m: Material): boolean => m.transparent || this.refractsInForward(m);
        const list = this.forwardList.slice().sort((a, b) => Number(blended(a.material)) - Number(blended(b.material)) || (blended(a.material) ? b.distance - a.distance : a.distance - b.distance));
        let captured = false, hazed = this.surfaceHaze;
        const motion = depth === this.depth ? this.motion : this.layers?.motion[i];
        const targets = motion ? [target, motion] : [target];
        const engine = {
            frame: this.frameBuffer, instances: this.instanceBuffer, materials: this.materialBuffer, lights: this.lightBuffer, env: this.envBuffer,
            shadow: this.receiverMaps.dataBuffer, dfg: this.dfg, linearClamp: this.linearClamp, exposureState: this.exposureState,
        };
        for (const item of list) {
            const m = item.material;
            let hazeBit = 0;
            if (this.hazePrefix && blended(m)) {
                // The opaque scene is complete: fog and haze it, then the blended surfaces apply their own at their own depth (haze.ts).
                if (!hazed) { this.runHaze(i, target); hazed = true; }
                hazeBit = HAZE_FLAG;
            }
            if (!captured && this.refractsInForward(m)) {
                // Everything drawn so far (the opaque scene) is what the refractive objects see through themselves.
                this.refraction.capture(target, this.linearClamp);
                captured = true;
            }
            const params: Record<string, unknown> = { engine: { ...engine, instanceIndex: (item.index | hazeBit) >>> 0 } };
            if (m instanceof SlangMaterial) {
                const mp = item.params ??= typeof m.params === "function" ? m.params() : m.params;
                if (Object.keys(mp).length > 0) params.material = mp;
            }
            this.forwardPipeline(m, !!motion).draw(params, { targets, depth, vertexCount: item.indexCount });
        }
        if (this.hazePrefix && !hazed) this.runHaze(i, target);
    }

    /** Camera constants of this frame in the layout of the native "streamline.frame" pass (see native/app/include/nova/app/upscaling.h). */
    private readonly upscalerValues = new Array<number>(120).fill(0);

    private packUpscalerConstants(camera: Camera, viewProj: Matrix4, position: Vector3): void {
        const v = this.upscalerValues;
        const e = camera.matrixWorld.elements;
        const pc = camera as PerspectiveCamera;
        v[1] = this.renderWidth; v[2] = this.renderHeight; v[3] = this.width; v[4] = this.height;
        v[5] = this.jitter[0]; v[6] = this.jitter[1];
        v[7] = 1;   // radiance reaching the upscaler is already exposed
        v[8] = pc.near ?? 0.1; v[9] = pc.far ?? 1000; v[10] = ((pc.fov ?? 60) * Math.PI) / 180; v[11] = this.width / this.height;
        v[12] = position.x; v[13] = position.y; v[14] = position.z;
        v[15] = e[4]; v[16] = e[5]; v[17] = e[6];       // up
        v[18] = e[0]; v[19] = e[1]; v[20] = e[2];       // right
        v[21] = -e[8]; v[22] = -e[9]; v[23] = -e[10];   // forward (the camera looks down -Z)
        const prev = this.hasPrev ? this.prevViewProj : viewProj;
        const inv = new Matrix4().copy(viewProj).invert();
        const prevInv = new Matrix4().copy(prev).invert();
        const clipToPrev = new Matrix4().multiplyMatrices(prev, inv);
        const prevToClip = new Matrix4().multiplyMatrices(viewProj, prevInv);
        const clipToView = new Matrix4().copy(camera.projectionMatrix).invert();
        for (let i = 0; i < 16; i++) {
            v[24 + i] = camera.projectionMatrix.elements[i];
            v[40 + i] = clipToView.elements[i];
            v[56 + i] = clipToPrev.elements[i];
            v[72 + i] = prevToClip.elements[i];
        }
    }

    private runUpscale(): void {
        const out = this.history.output;
        const [hudless, ui, uiFlag] = this.uiTags();
        const rr = this.rayReconstruction && this.hasGeometry && !!this.hybridTargets;
        this.upscalerValues[0] = 1 | (this.history.reset || !this.hasPrev ? 2 : 0) | uiFlag | (rr ? 8 : 0);
        const guides = rr ? this.hybridTargets!.guides : [];
        if (rr) { this.upscalerValues.splice(88, 16, ...this.hybridView); this.upscalerValues.splice(104, 16, ...this.hybridViewInv); }
        nativePass(this.upscalerName === "fsr" ? "fsr.frame" : "streamline.frame", [this.hdr, this.depth, this.motion, out, hudless, ui, ...guides], this.upscalerValues);
        this.history.advance();
    }

    // Identity and order matter even when two effects have the same name. Never include output-only post.
    private changedStack(stack: PostStack, previous: PostEffect[]): boolean {
        let n = 0, changed = false;
        const sky = this.atmosphereState;
        for (const effect of stack.effects) {
            if (!effect.enabled || (sky && effect === sky.aerialPass && !(this.perspective && sky.enabled && sky.aerialPerspective))) continue;
            if (previous[n] !== effect) changed = true;
            previous[n++] = effect;
        }
        if (previous.length !== n) changed = true;
        previous.length = n;
        return changed;
    }

    private runTaa(): void {
        this.history.beginResolve();
        this.stableHistory = false;
        if (this.lookData || this.modeName === "reference") return;
        if (this.temporalEffectsChanged) this.history.invalidate("effects");
        if (this.upscalerName === "dlss" || this.upscalerName === "fsr") {
            this.runUpscale();
            return;
        }
        // Frame generation needs the camera constants and the depth / motion tags even when the engine's own TAA does the upscaling.
        if (renderConfig.frameGeneration > 1) {
            const [hudless, ui, uiFlag] = this.uiTags();
            this.upscalerValues[0] = uiFlag;
            nativePass("streamline.frame", [this.hdr, this.depth, this.motion, null, hudless, ui], this.upscalerValues);
        }
        if (!this.needsResolve) {
            this.history.skipResolve();
            return;
        }
        const out = this.history.output;
        let resolved = this.hdr;
        const source = this.temporal ? (this.shifts ? "integrated" : "point") : null;
        if (source || this.upscaling) {
            const fixed = this.frameFloats[107]!, auto = !!this.frameFloats[106];
            const { output, history, scale } = this.history.select(source, this.temporalWeight, fixed, auto, this.debugView, this.reducing);
            resolved = output;
            const reuse = !!history && this.previousEffects.every(effect =>
                effect === this.fogState && (this.fogState.currentWeight ?? 1) < 1);
            this.stableHistory = reuse && this.stableInputs;
            this.trackLightHistory(reuse);
            (this.temporalResolve ??= new TemporalResolve()).dispatch({
                current: this.hdr, history, depth: this.depth, motion: this.motion, mirrorMotion: this.mirrorGuide ?? undefined, mirrorLayer: this.mirrorLayer ?? undefined, output: resolved,
                depthHistory: history ? this.history.depthHistory : undefined,
                stableInputs: this.stableTiles ?? this.stableHistory, historyScale: scale ?? 1, exposureState: history && auto ? this.exposureState : undefined,
                jitter: this.shifts ? "integrated" : this.jitter, blend: this.temporalWeight,
            });
            this.history.recordResolve(scale, fixed, auto, this.debugView);
        } else this.history.releaseLarge();
        if (this.reducing) (this.areaReduction ??= new AreaDownsample()).dispatch(resolved,out);
        this.history.advance(source);
    }

    private get temporal(): boolean { return !this.lookData && this.temporalWeight !== undefined && this.modeName !== "reference"; }
    private get needsResolve(): boolean { return this.modeName !== "reference" && (this.temporal || this.upscaling || this.reducing); }

    /** Discard temporal color, screen reflection and fog histories on cuts or discontinuous parameter edits.
     * Changes to the active sampleEffects or effects sequence already invalidate temporal color automatically.
     * Exposure, project-owned histories and the simulation clock are unaffected.
     */
    resetTemporal(): void { this.history.invalidate("cut"); this.ssr.reset(); this.fogState?.reset(); }

    /** Scene color after exposure, resolve, forward and anti-aliasing, before tone mapping. Linear Rec.709, rgba16float
     * (1.0 = diffuse white under exposure 1). See {@link GpuTexture.readFloats} and {@link encodeExrFloat}. */
    get sceneColor(): GpuTexture {
        return this.needsResolve ? this.history.lastOutput : this.hdr;
    }

    private get metering(): boolean { return this.autoExposureRequested && !this.lookData && this.modeName !== "reference"; }

    private runExposure(): void {
        if (!this.frameFloats[106]) {
            this.exposureReset = true;
            return;
        }
        // Histogram metering (40th to 90th percentile). The key includes the compensation, so `toneMappingExposure` (and the physical camera
        // when `physicalExposure` is on) shifts the exposure the auto exposure settles at.
        this.exposureHistogram.run({
            hdr: this.hdr, state: this.exposureState!, size: [this.renderWidth, this.renderHeight], deltaTime: Math.min(time.delta, 0.25), key: 0.18 * this.frameFloats[107]!,
            range: this.meteringRange, speed: this.meteringSpeed, reset: this.exposureReset,
        });
        this.exposureReset = false;
    }

    private runUi(): void {
        if (this.lookData) return;
        if (!this.uiLayer || !this.uiPipeline) return;
        if (this.uiBlendSpace !== "encoded" && this.uiBlendSpace !== "linear") {
            throw new NovaError("NV-UI-0001", "renderer.uiBlendSpace must be encoded or linear");
        }
        this.uiPipeline.dispatch(this.hudlessTarget(false), this.uiLayer, this.canvas, {
            mode: this.uiBlendSpace === "linear" ? "sdr-linear" : "sdr",
        });
        if (this.canvasHdr) {
            this.uiPipeline.dispatch(this.hudlessTarget(true), this.uiLayer, this.canvasHdr, {
                mode: this.hdrFormat === "pq" ? "pq" : "scrgb", paperWhiteNits: this.paperWhiteNits,
            });
        }
    }

    /** Hudless and UI textures for the frame generation tags (the ones that are presented), and the matching flag bit. */
    private uiTags(): [GpuTexture | null, GpuTexture | null, number] {
        if (!this.uiLayer) return [null, null, 0];
        return [this.hudlessTarget(this.canvasHdr !== null), this.uiLayer, 4];
    }

    private postContext(width: number, height: number, index?: number): PostContext {
        const res = this.postResources;
        const depth = index === undefined ? this.depth : this.layers?.depth[index] ?? this.depth;
        const motion = index === undefined ? this.motion : this.layers?.motion[index] ?? this.motion;
        const revision = this.depthRevision;
        const frame = this.frameIndex;
        const self = this;
        return {
            width, height, renderWidth: this.renderWidth, renderHeight: this.renderHeight, frame, time: time.elapsed, deltaTime: time.delta,
            frameBuffer: this.frameBuffer!, env: this.envBuffer!, depth, motion, exposure: this.exposureState,
            depthHistory: this.history.depthHistory,
            mirrorMotion: this.mirrorGuide ?? undefined,
            mirrorLayer: this.mirrorLayer ?? undefined,
            sample: index === undefined ? undefined : { index, count: this.shifts?.length ?? 1, shiftPx: [this.jitter[0], this.jitter[1]] },
            focal: this.projFocal, perspective: this.perspective, camera: this.physicalCamera,
            acquire: (w = width, h = height) => res.acquire(w, h),
            release: (t) => res.release(t),
            linearDepth: () => res.linearDepth(revision, depth, self.frameBuffer!),
            rayScene: () => {
                if (!SceneAccel.supported || self.instanceCount === 0 || self.modeName === "reference") return null;
                if (self.accelPreparedFrame !== self.prepareCount) self.updateAccel();
                return { rayDefines: self.rayDefines, tlas: self.accel.tlas, instances: self.instanceBuffer!, materials: self.materialBuffer!, dfg: self.dfg, linearClamp: self.linearClamp,
                    shadow: self.shadows.dataBuffer, rayTracedSun: self.sunRayActive, pathTraced: self.modeName === "pt" };
            },
        };
    }

    /** Hands the fog the scene buffers and, when it traces rays, the acceleration structure. */
    private bindFog(): void {
        this.fogState?.bind({
            shadow: (this.fogState.rayTracedSun ? this.shadows : this.receiverMaps).dataBuffer, lights: this.lightBuffer!, env: this.envBuffer!, instances: this.instanceBuffer!, materials: this.materialBuffer!,
            linearClamp: this.linearClamp, tlas: this.fogRayActive ? this.accel.tlas : null, rtSun: this.fogSunRt, viewRevision: this.referenceKey,
            projection: this.fogProjection,
        });
    }

    private runEffects(): void {
        if (this.lookData) return;
        // An empty visibility pass has cleared depth to sky. Media and project effects still see that frame.
        if (this.modeName === "reference" || !this.effects.effects.some((e) => e.enabled)) return;
        this.bindFog();
        const early = this.hazePrefix;   // already applied to individual surfaces or projections
        this.hazePrefix = null;
        const result = this.effects.run(this.postContext(this.renderWidth, this.renderHeight), this.hdr, early ? (e) => !early.has(e) : undefined);
        if (result !== this.hdr) {
            this.postResources.copy(result, this.hdr);
            this.postResources.release(result);
        }
    }

    // Average attenuated radiance, never apply one projection's depth to a mix of unrelated surfaces.
    // Preserve post-only custom stacks and the per-pixel reference diagnostic on opaque scenes.
    private hazeEffects(): Set<PostEffect> | null {
        if (this.modeName === "reference" || this.lookData) return null;
        const blended = this.forwardList.some(({material}) => material.transparent || this.refractsInForward(material));
        if (!blended && (!this.shifts || this.shifts.length < 2)) return null;
        const sky = this.atmosphereState, air = sky?.aerialPass;
        const list = this.effects.effects.filter(e => e.enabled &&
            (e !== air || (this.perspective && sky?.enabled && sky.aerialPerspective)));
        const last = Math.max(this.fogState ? list.indexOf(this.fogState) : -1, air ? list.indexOf(air) : -1);
        if (last < 0) return null;
        const prefix = list.slice(0, last + 1);
        if (!blended && prefix.some(e => !e.applyAdditionalSample || (e === this.fogState && this.fogState.reference))) return null;
        return new Set(prefix);
    }

    /** Runs the fog part of the effect stack on the opaque scene and hands its volumes to the forward shader (before the first blended draw). */
    private runHaze(index: number, target: GpuTexture): void {
        const prefix = this.hazePrefix!;
        if (!index) this.bindFog();
        this.depthRevision++;
        const ctx = this.postContext(this.renderWidth, this.renderHeight, this.shifts ? index : undefined);
        const result = this.effects.run(ctx, target, (e) => prefix.has(e));
        if (result !== target) {
            this.postResources.copy(result, target);
            this.postResources.release(result);
        }
        this.hazePasses++;
        if (!index) this.publishHaze();
    }

    private publishHaze(): void {
        const fog = this.fogState && this.hazePrefix!.has(this.fogState) ? this.fogState : null;
        const air = this.perspective && this.atmosphereState?.aerialPass && this.hazePrefix!.has(this.atmosphereState.aerialPass)
            ? this.atmosphereState : null;
        this.haze!.update(fog, air, this.projFocal);
    }

    private runPost(): void {
        if (this.lookData) return;
        this.postResult = null;
        if (!this.post.effects.some((e) => e.enabled)) return;
        const input = this.sceneColor;
        const result = this.post.run(this.postContext(input.width, input.height), input);
        this.postResult = result === input ? null : result;
    }

    private runTonemap(): void {
        const mode = this.toneOp[2];
        const source = this.postResult ?? this.sceneColor;
        this.tonemapPipeline.dispatchThreads({
            input: source, output: (this.uiLayer && !this.lookData ? this.hudlessTarget(false) : this.canvas).uav, size: [this.width, this.height], mode, outputMode: 0, paperWhiteNits: 203, peakNits: 203, frame: this.modeName === "reference" ? 0 : this.frameIndex,
        }, [this.width, this.height]);
        if (this.canvasHdr) {
            // scRGB (linear Rec.709, 1.0 = 80 nits) for the HDR display path and the EXR screenshot, or HDR10 PQ code values of Rec.2020 (hdr=pq).
            this.tonemapPipeline.dispatchThreads({
                input: source, output: (this.uiLayer ? this.hudlessTarget(true) : this.canvasHdr).uav, size: [this.width, this.height], mode, outputMode: this.hdrFormat === "pq" ? 2 : 1, paperWhiteNits: this.paperWhiteNits, peakNits: this.peakNits, frame: this.modeName === "reference" ? 0 : this.frameIndex,
            }, [this.width, this.height]);
        }
        if (this.postResult) {
            this.postResources.release(this.postResult);
            this.postResult = null;
        }
    }
}
