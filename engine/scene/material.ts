// Materials. MeshStandardMaterial / MeshPhysicalMaterial keep the Three.js parameter names and map onto the OpenPBR subset
// the renderer implements; OpenPBRMaterial exposes the OpenPBR names directly; SlangMaterial runs your Slang code.
import { NovaError } from "../errors";
import { Color, Vector2 } from "../math";
import type { ParamValues } from "../gpu";
import type { Texture } from "./texture";

let nextMaterialId = 1;
// Every material that is still alive (weakly): asset hot reload finds the materials that use a reloaded texture and bumps their version.
let liveRefs: WeakRef<Material>[] = [];
let livePruneAt = 256;

/**
 * Face culling sides (Three.js values): 0 draws the front faces, 1 the back faces, 2 both.
 *
 * @example
 * const leaf = new MeshStandardMaterial({ color: 0x4a8a3a, side: DoubleSide });   // BackSide draws the back faces only
 * leaf.side = FrontSide;
 */
export const FrontSide = 0, BackSide = 1, DoubleSide = 2;
/** A face side: {@link FrontSide} (0), {@link BackSide} (1) or {@link DoubleSide} (2). */
export type Side = 0 | 1 | 2;

/** Constructor parameters: any public property of the material class. */
export type MaterialParameters<T> = { [K in keyof T]?: T[K] extends (...a: never[]) => unknown ? never : T[K] extends Color ? Color | number | string : T[K] };

/** The shading models of the engine (MaterialData.model): `standard` is OpenPBR; the others add what a body part needs. */
export type ShadingModel = "standard" | "skin" | "hair" | "eye" | "cloth";

/** Base class of materials. */
export class Material {
    readonly isMaterial = true;
    readonly id = nextMaterialId++;
    name = "";
    type = "Material";
    /** Which faces are drawn: FrontSide (0), BackSide (1) or DoubleSide (2). */
    side: Side = FrontSide;
    /** Alpha blending (半透明材质). Transparent objects draw back to front after opaque objects. */
    transparent = false;
    /** Alpha multiplier (needs `transparent = true` to blend).
     *
     * @effect 开启透明混合后，降低不透明度能让背后的景物更清晰地透出来。With transparency enabled, lowering opacity reveals more of the scene behind the surface.
     */
    opacity = 1;
    /** Pixels with alpha below this are discarded (0 = off). For distant cutouts at opacity 1,
     * set `texture.mipContent = {alphaTest: material.alphaTest}` before RGBA8 upload or BC7 compression.
     *
     * @effect 提高裁切阈值后，贴图中较透明的部分会消失，露出后面的景物。Raising the cutoff removes more of the translucent parts of the texture, exposing the scene behind them.
     */
    alphaTest = 0;
    /**
     * Multiply the color by the geometry's `color` attribute (Three.js `vertexColors`): the base color of lit materials, the color of unlit ones.
     * The attribute holds linear rgb (3 or 4 items per vertex, a Float32Array; alpha is controlled independently by `vertexAlpha`; a Uint8Array with `normalized` is read as 0..1).
     * Works in every render mode (raster, hybrid, path tracing, reference) and in the forward pass. Imported COLOR_0, including skinned and morphed meshes, and virtual meshes with a color stream are supported. Missing colors read as white.
     * Set it in the constructor, or set `needsUpdate = true` after changing it.
     *
     * @example
     * const geometry = new PlaneGeometry(2, 2);
     * const colors = new Float32Array(geometry.vertexCount * 3).fill(1);
     * colors.set([1, 0, 0], 0);   // first vertex red
     * geometry.setAttribute("color", new BufferAttribute(colors, 3));
     * const mesh = new Mesh(geometry, new MeshStandardMaterial({ vertexColors: true }));
     */
    vertexColors = false;
    /** Multiply coverage by the interpolated color attribute alpha (unitless 0..1) for alpha tests and blending.
     * Independent of vertexColors. Missing alpha is 1. Set needsUpdate after changing this switch.
     * @example
     * const material = new MeshStandardMaterial({ vertexAlpha: true, alphaTest: 0.5 });
     */
    vertexAlpha = false;
    /** Explicit stochastic sampling of the project's repeating albedo (opaque standard/OpenPBR, no other maps, no VT).
     * Off by default. After changing it, set `needsUpdate = true`.
     */
    stochasticAlbedo = false;
    visible = true;
    /** Incremented by setting `needsUpdate = true`; the renderer re-reads the parameters when it changes. */
    version = 1;
    userData: Record<string, unknown> = {};

    set needsUpdate(v: boolean) { if (v) this.version++; }

    constructor() {
        liveRefs.push(new WeakRef(this));
        if (liveRefs.length >= livePruneAt) {
            liveRefs = liveRefs.filter((r) => r.deref() !== undefined);
            livePruneAt = Math.max(256, liveRefs.length * 2);
        }
    }

    /** Sets several properties at once (used by constructors). Unknown names throw, so typos are caught. */
    setValues(values: Record<string, unknown> | undefined): void {
        if (!values) return;
        for (const [key, value] of Object.entries(values)) {
            if (value === undefined) continue;
            if (!(key in this)) throw new Error(`${this.type}: unknown parameter '${key}'`);
            const current = (this as unknown as Record<string, unknown>)[key];
            if (current instanceof Color) current.set(value as number | string | Color);
            else (this as unknown as Record<string, unknown>)[key] = value;
        }
        this.version++;
    }
    /** Required constructor inputs for cloning; optional material properties are copied below. */
    protected cloneArguments(): unknown[] { return []; }
    clone(): this {
        const m = new (this.constructor as new (...args: unknown[]) => this)(...this.cloneArguments());
        for (const [k, v] of Object.entries(this)) {
            if (k === "id") continue;
            const target = m as unknown as Record<string, unknown>;
            if (v instanceof Color || v instanceof Vector2) (target[k] as Color | Vector2).copy(v as never);
            else target[k] = k === "modelParams" && Array.isArray(v) ? v.slice() : v;
        }
        return m;
    }
    dispose(): void { this.version++; }
}

/**
 * Engine internal: the materials that are alive right now (asset hot reload uses it to find the users of a texture).
 *
 * @example
 * const users = liveMaterials().filter((m) => (m as MeshStandardMaterial).map === texture);
 */
export function liveMaterials(): Material[] {
    const out: Material[] = [];
    for (const r of liveRefs) {
        const m = r.deref();
        if (m) out.push(m);
    }
    return out;
}

/** Unlit color (and optional texture). Useful for debug visuals; ignores lights.
 *
 * @effect 场景灯光变暗或熄灭时，物体表面的颜色和图案仍保持原有亮度。The surface color and pattern keep their brightness when scene lights dim or go out.
 */
export class MeshBasicMaterial extends Material {
    readonly isMeshBasicMaterial = true;
    color = new Color(0xffffff);
    map: Texture | null = null;
    constructor(parameters?: MaterialParameters<MeshBasicMaterial>) {
        super();
        this.type = "MeshBasicMaterial";
        this.setValues(parameters as Record<string, unknown>);
    }
}

/** Metallic-roughness PBR material (Three.js names). Maps onto OpenPBR base + specular + emission.
 * @effect 调整金属度和粗糙度，使镜面反射变成磨砂质感。Vary metalness and roughness for polished or matte surfaces.
 */
export class MeshStandardMaterial extends Material {
    readonly isMeshStandardMaterial = true;
    color = new Color(0xffffff);
    /** Surface roughness (表面粗糙度), multiplied by the green channel of {@link MeshStandardMaterial.roughnessMap}.
     *
     * @effect 表面越粗糙，反光越分散，高光边缘越柔和。A rougher surface spreads reflections out and softens the edges of highlights.
     */
    roughness = 1;
    /** Filter primary raster highlights (base and coat) using curvature and approximate normal variance by default.
     * Automatic linear RGBA8 normal mips use private RMS alpha and an RG8 direction sample from mip 1 for direct highlights. See {@link buildNormalFootprint}.
     * For aliasing of geometry visible inside a mirror, see {@link Renderer.reflectionSamples}.
     * Trilinear BC5 normals keep their compressed mips. Direction and RMS from decoded level zero use a separate
     * half-size RGBA8 chain (about 1.33 bytes per source pixel). Minification is estimated from the minor UV axis.
     * {@link GraphicsSnapshot.normalDirectionBytes} counts bound auxiliary bytes, excluding cached unused images.
     * Other inputs get curvature only. Ray hits keep authored values. Set false for raw shading, then mark needsUpdate.
     * Check {@link Renderer.sceneSnapshot} or {@link ctl.scene.render} per mesh and {@link GraphicsSnapshot.normalVarianceMaterials} totals.
     * @effect 减少视角移动时曲面和法线贴图引起的高光闪烁，稳定金属表面与清漆层的反光。Reduce specular shimmer and aliasing from normal maps and curved surfaces as the camera moves, including clear coat highlights. */
    specularAA = true;
    metalness = 0;
    map: Texture | null = null;
    /** Green-channel multiplier of roughness. Its sampler and UV transform are independent of metalnessMap. */
    roughnessMap: Texture | null = null;
    /** Blue-channel multiplier of metalness. A missing map multiplies by one. Sharing one texture with roughnessMap supports glTF G/B packing. */
    metalnessMap: Texture | null = null;
    normalMap: Texture | null = null;
    /** Unitless tangent-space normal-map X/Y factors. Built-in modes preserve both axes, including zero and negative values, for ordinary surface shading. Leaf transport uses geometric normals.
     * @example
     * const material = new MeshStandardMaterial();
     * material.normalScale.set(1, -1); material.needsUpdate = true;
     */
    normalScale = new Vector2(1, 1);
    /** Baked ambient-occlusion approximation for playable modes. Reference traces geometric visibility and ignores this factor. */
    aoMap: Texture | null = null;
    aoMapIntensity = 1;
    /** Emitted radiance: `emissive` color times `emissiveIntensity`, in nit (cd/m^2).
     *
     * @effect 设定发光颜色后，即使没有灯光照到，表面也能显出这种颜色。A surface with an emissive color shows that color even where no light reaches it.
     */
    emissive = new Color(0x000000);
    emissiveIntensity = 1;
    emissiveMap: Texture | null = null;
    /** Height map for parallax occlusion mapping (r = height, 1 = the top); `heightScale` is the depth in uv units (0.05 is a deep relief). */
    heightMap: Texture | null = null;
    heightScale = 0.04;
    /** Tiled normal map added on top of `normalMap` (fine detail such as skin pores); `detailNormalTiling` repeats it over the uv range. */
    detailNormalMap: Texture | null = null;
    detailNormalScale = 1;
    detailNormalTiling = 8;
    constructor(parameters?: MaterialParameters<MeshStandardMaterial>) {
        super();
        this.type = "MeshStandardMaterial";
        this.setValues(parameters as Record<string, unknown>);
    }
}

/**
 * A two-sided diffuse sheet for leaves. In `reference`, `color` is diffuse reflectance and
 * `diffuseTransmittance` is diffuse transmission. Both are linear RGB fractions. Playable opaque paths share the direct sun and punctual-light law;
 * area lights and indirect lighting remain approximations. Model the leaf with a single layer of triangles.
 *
 * @effect 叶片有透光颜色时，从背面照来的光会让朝向镜头的一面也透出颜色。With colored transmission, light behind a leaf gives its camera-facing side a tinted glow.
 * @example
 * const leaf = new LeafMaterial({
 *     color: new Color(0.08, 0.24, 0.04),
 *     diffuseTransmittance: new Color(0.04, 0.22, 0.03),
 * });
 * renderer.mode = "reference";
 * scene.add(new Mesh(new PlaneGeometry(0.08, 0.04), leaf));
 */
export class LeafMaterial extends MeshStandardMaterial {
    /** Linear RGB fraction transmitted to the opposite hemisphere. Each channel is limited by 1 minus diffuse reflectance. */
    diffuseTransmittance = new Color(0, 0, 0);

    constructor(parameters?: MaterialParameters<LeafMaterial>) {
        super();
        this.type = "LeafMaterial";
        this.side = DoubleSide;
        this.setValues(parameters as Record<string, unknown>);
    }
}

/** MeshStandardMaterial plus the extended layers (clear coat, sheen, transmission, iridescence, anisotropy); all of them are rendered (OpenPBR coat, fuzz, transmission, thin film, anisotropy).
 *
 * @effect 给粗糙的漆面加上光滑的清漆层后，柔和的反光上会叠出清晰的高光。A smooth clear coat over rough paint adds sharp highlights over the softer reflections underneath.
 */
export class MeshPhysicalMaterial extends MeshStandardMaterial {
    readonly isMeshPhysicalMaterial = true;
    /** Clear dielectric layer over the base. Opaque scene reflections follow {@link Renderer.rayTracedReflections}.
     * @effect 清漆层按自己的法线和粗糙度反射周围物体，粗糙底漆上也能看到清晰倒影。Reflect nearby objects in a smooth clear coat over rough paint.
     */
    clearcoat = 0;
    clearcoatRoughness = 0;
    /** Linear red channel multiplies clearcoat. Independent placement and sampling for each layer input. */
    clearcoatMap: Texture | null = null;
    /** Resident texture. Linear green channel multiplies clearcoatRoughness. Assign the same texture to both properties for RG. */
    clearcoatRoughnessMap: Texture | null = null;
    /** Linear tangent-space normal of the clear coat, independent of the base map. Null follows the base shading normal.
     * @example
     * const paint = new MeshPhysicalMaterial({ clearcoat: 1, clearcoatNormalMap: new DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1) });
     */
    clearcoatNormalMap: Texture | null = null;
    /** Unitless scale of the coat normal's tangent-space X and Y components (glTF default 1).
     * @example
     * const paint = new MeshPhysicalMaterial({ clearcoat: 1, clearcoatNormalScale: 0.5 });
     */
    clearcoatNormalScale = 1;
    ior = 1.5;
    specularIntensity = 1;
    specularColor = new Color(0xffffff);
    sheen = 0;
    sheenRoughness = 1;
    sheenColor = new Color(0x000000);
    transmission = 0;
    thickness = 0;
    /** Reference distance in world metres for attenuationColor. Infinity disables absorption. */
    attenuationDistance = Infinity;
    /** Linear RGB transmittance in [0, 1] after attenuationDistance metres. A zero channel fully absorbs over positive lengths.
     * @example
     * const glass = new MeshPhysicalMaterial({ transmission: 1, attenuationColor: new Color(1e-6, 0.5, 0), attenuationDistance: 1 });
     */
    attenuationColor = new Color(0xffffff);
    iridescence = 0;
    iridescenceIOR = 1.3;
    iridescenceThicknessRange: [number, number] = [100, 400];
    anisotropy = 0;
    anisotropyRotation = 0;
    /** Linear glTF anisotropy texture. R/G encode the tangent-space direction from [0, 1] to [-1, 1], B multiplies `anisotropy`.
     * @example
     * const brushedMetal = new MeshPhysicalMaterial({ anisotropy: 0.8, anisotropyMap: directionTexture });
     */
    anisotropyMap: Texture | null = null;
    /**
     * Unitless glTF dispersion (20 / Abbe number). Positive values on transmissive glass with ior > 1
     * enable three RGB paths per camera sample in reference. Zero disables dispersion. Playable modes use one IOR.
     * @example
     * const glass = new MeshPhysicalMaterial({ transmission: 1, roughness: 0, ior: 1.52, dispersion: 20 / 60 });
     */
    dispersion = 0;
    /** RGB multiplies sheenColor. Use sRGB decoding for glTF color data. */
    sheenColorMap: Texture | null = null;
    /** Resident texture. Alpha multiplies sheenRoughness. */
    sheenRoughnessMap: Texture | null = null;
    /** Linear red channel multiplies transmission. */
    transmissionMap: Texture | null = null;
    /** Linear green channel multiplies the volume thickness factor. */
    thicknessMap: Texture | null = null;
    /** Resident texture. Linear red channel multiplies iridescence. */
    iridescenceMap: Texture | null = null;
    /** Resident texture. Linear green channel maps iridescenceThicknessRange. */
    iridescenceThicknessMap: Texture | null = null;
    /** Resident sRGB texture. RGB multiplies the dielectric specular color. */
    specularColorMap: Texture | null = null;
    /** Resident texture. Alpha multiplies specularIntensity. */
    specularIntensityMap: Texture | null = null;
    constructor(parameters?: MaterialParameters<MeshPhysicalMaterial>) {
        super();
        this.type = "MeshPhysicalMaterial";
        this.setValues(parameters as Record<string, unknown>);
    }
}

/**
 * OpenPBR (names follow the OpenPBR 1.1 specification, camelCased): base (diffuse + metal), specular with anisotropy, coat, fuzz, thin film,
 * subsurface, transmission and emission, with mode-specific transport. Subsurface and transmission are paths in the path tracing
 * modes; the rasterizer approximates them. Not implemented: dispersion, thin walled geometry, coat darkening.
 */
export class OpenPBRMaterial extends Material {
    readonly isOpenPBRMaterial = true;
    baseWeight = 1;
    baseColor = new Color(0.8, 0.8, 0.8);
    baseColorMap: Texture | null = null;
    baseMetalness = 0;
    specularWeight = 1;
    specularColor = new Color(1, 1, 1);
    specularRoughness = 0.3;
    /** Filter primary raster highlights (base and coat) using curvature and approximate normal variance by default.
     * Automatic linear RGBA8 normal mips use private RMS alpha and an RG8 direction sample from mip 1 for direct highlights. See {@link buildNormalFootprint}.
     * For aliasing of geometry visible inside a mirror, see {@link Renderer.reflectionSamples}.
     * Trilinear BC5 normals keep their compressed mips. Direction and RMS from decoded level zero use a separate
     * half-size RGBA8 chain (about 1.33 bytes per source pixel). Minification is estimated from the minor UV axis.
     * {@link GraphicsSnapshot.normalDirectionBytes} counts bound auxiliary bytes, excluding cached unused images.
     * Other inputs get curvature only. Ray hits keep authored values. Set false for raw shading, then mark needsUpdate.
     * Check {@link Renderer.sceneSnapshot} or {@link ctl.scene.render} per mesh and {@link GraphicsSnapshot.normalVarianceMaterials} totals.
     * @effect 减少视角移动时曲面和法线贴图引起的高光闪烁，稳定金属表面与清漆层的反光。Reduce specular shimmer and aliasing from normal maps and curved surfaces as the camera moves, including clear coat highlights. */
    specularAA = true;
    specularIor = 1.5;
    /** 0..1: stretches the highlight along `anisotropyAngle` (OpenPBR specular_roughness_anisotropy). */
    specularRoughnessAnisotropy = 0;
    /** Linear texture with glTF anisotropy direction in R/G and strength in B. Values are unitless. */
    anisotropyMap: Texture | null = null;
    /** Direction of the stretch, radians in the uv plane (0 = along the u axis / the tangent). */
    anisotropyAngle = 0;
    /** Linear red-channel roughness multiplier. Independent UV and sampler; incompatible with metalRoughnessMap. */
    specularRoughnessMap: Texture | null = null;
    /** Linear red-channel metalness multiplier. Independent UV and sampler; incompatible with metalRoughnessMap. */
    baseMetalnessMap: Texture | null = null;
    /** Packed linear G roughness / B metalness. Do not combine with separate red-channel maps. */
    metalRoughnessMap: Texture | null = null;
    normalMap: Texture | null = null;
    normalScale = 1;
    /** Baked ambient-occlusion approximation for playable modes. Reference traces geometric visibility and ignores this factor. */
    occlusionMap: Texture | null = null;
    /** Height map (r = height) for parallax occlusion mapping, `heightScale` deep in uv units. */
    heightMap: Texture | null = null;
    heightScale = 0.04;
    /** Tiled detail normal map blended onto the normal map (UDN), repeated `detailNormalTiling` times over the uv range. */
    detailNormalMap: Texture | null = null;
    detailNormalScale = 1;
    detailNormalTiling = 8;
    /** OpenPBR coat with independent roughness and IOR. See {@link Renderer.rayTracedReflections}. */
    coatWeight = 0;
    coatRoughness = 0;
    coatIor = 1.6;
    /** Fuzz: the sheen of cloth and velvet (OpenPBR fuzz_*). */
    fuzzWeight = 0;
    fuzzColor = new Color(1, 1, 1);
    fuzzRoughness = 0.5;
    /** Thin film interference (soap bubbles, oil, beetle shells): thickness in nm. */
    thinFilmWeight = 0;
    thinFilmThickness = 400;
    thinFilmIor = 1.4;
    /** Subsurface scattering: `subsurfaceColor` is the albedo of the medium, `subsurfaceRadius` the mean free path in metres. */
    subsurfaceWeight = 0;
    subsurfaceColor = new Color(0.8, 0.8, 0.8);
    subsurfaceRadius = 0.01;
    /** Transmission through a closed object: `transmissionColor` is the color the light takes on after `transmissionDepth` metres of travel. */
    transmissionWeight = 0;
    transmissionColor = new Color(1, 1, 1);
    transmissionDepth = 0;
    /** Depth of the object in metres for the rasterizer's screen space refraction (the exit point of the refracted ray and the absorption path); the path tracers trace the real object. */
    transmissionThickness = 0.3;
    /** Emitted luminance in nit (cd/m^2) = `emissionLuminance` * `emissionColor`. */
    emissionColor = new Color(1, 1, 1);
    emissionLuminance = 0;
    emissionMap: Texture | null = null;
    /** Multiplies opacity for alpha tests and transparent blending. */
    geometryOpacity = 1;
    /** Shading model: `standard`, `skin`, `hair`, `eye` or `cloth` (the characters' models; see SkinMaterial, HairMaterial, EyeMaterial, ClothMaterial). */
    shadingModel: ShadingModel = "standard";
    /** Parameters of the shading model: hair: [cuticle tilt (rad), azimuthal width]; eye: [iris depth (uv), iris radius (uv), cornea ior]. */
    modelParams: [number, number, number, number] = [0, 0, 0, 0];
    constructor(parameters?: MaterialParameters<OpenPBRMaterial>) {
        super();
        this.type = "OpenPBRMaterial";
        this.setValues(parameters as Record<string, unknown>);
    }
}

/**
 * Subsurface transport with project-supplied reflectance and scattering color.
 * @example const m = new SkinMaterial({ baseColor, subsurfaceColor, subsurfaceRadius });
 */
export class SkinMaterial extends OpenPBRMaterial {
    readonly isSkinMaterial = true;
    protected override cloneArguments(): unknown[] { return [{ baseColor: this.baseColor, subsurfaceColor: this.subsurfaceColor }]; }
    constructor(parameters: MaterialParameters<SkinMaterial> & { baseColor: Color; subsurfaceColor: Color }) {
        if (parameters?.baseColor == null || parameters.subsurfaceColor == null) throw new Error("SkinMaterial requires baseColor and subsurfaceColor");
        super({ subsurfaceWeight: 1, specularIor: 1.4, ...parameters });
        this.type = "SkinMaterial";
        this.shadingModel = "skin";
    }
}

/**
 * Hair fibre (shading model hair): Marschner style R, TT and TRT lobes. `baseColor` is the hair color (absorption), `specularRoughness` the width of
 * the highlights, `cuticleTilt` the tilt of the scales in radians (shifts the highlights along the strand). Use it on project strands.
 *
 * @example
 * const hair = new HairMaterial({ baseColor, specularRoughness: 0.35, cuticleTilt: 0.07 });
 */
export class HairMaterial extends OpenPBRMaterial {
    readonly isHairMaterial = true;
    protected override cloneArguments(): unknown[] { return [{ baseColor: this.baseColor }]; }
    constructor(parameters: MaterialParameters<HairMaterial> & { baseColor: Color; cuticleTilt?: number }) {
        if (parameters?.baseColor == null) throw new Error("HairMaterial requires baseColor");
        const { cuticleTilt, ...rest } = parameters as Record<string, unknown> & { cuticleTilt?: number };
        super({ specularIor: 1.55 });
        this.type = "HairMaterial";
        this.shadingModel = "hair";
        this.side = DoubleSide;
        this.modelParams = [cuticleTilt ?? 0.05, 0.3, 0, 0];
        this.setValues(rest);
    }
}

/**
 * Refractive cornea shading on planar UVs. Project provides the texture, iris depth and radius in UV units.
 * @example const m = new EyeMaterial({ baseColorMap, irisDepth, irisRadius });
 */
export class EyeMaterial extends OpenPBRMaterial {
    readonly isEyeMaterial = true;
    protected override cloneArguments(): unknown[] { return [{ baseColorMap: this.baseColorMap, irisDepth: this.modelParams[0], irisRadius: this.modelParams[1] }]; }
    constructor(parameters: MaterialParameters<EyeMaterial> & { baseColorMap: Texture; irisDepth: number; irisRadius: number }) {
        if (!parameters?.baseColorMap || !Number.isFinite(parameters.irisDepth) || !Number.isFinite(parameters.irisRadius) || parameters.irisRadius <= 0) {
            throw new Error("EyeMaterial requires baseColorMap, irisDepth and positive irisRadius");
        }
        const { irisDepth, irisRadius, ...rest } = parameters;
        super({ baseColor: new Color(1, 1, 1), specularRoughness: 0.2, specularIor: 1.336, coatWeight: 1, coatRoughness: 0.02, coatIor: 1.376 });
        this.type = "EyeMaterial";
        this.shadingModel = "eye";
        this.modelParams = [irisDepth, irisRadius, 1.376, 0];
        this.setValues(rest);
    }
}

/** Cloth: a fuzz layer (velvet, cotton, wool) on a rough dielectric base. Without `fuzzColor`, the layer takes the base tint at construction. */
export class ClothMaterial extends OpenPBRMaterial {
    readonly isClothMaterial = true;
    constructor(parameters?: MaterialParameters<ClothMaterial>) {
        super({ specularRoughness: 0.85, specularWeight: 0.3, fuzzWeight: 1, fuzzRoughness: 0.55 });
        this.type = "ClothMaterial";
        this.shadingModel = "cloth";
        this.setValues(parameters as Record<string, unknown>);
        if (parameters?.fuzzColor === undefined) {
            this.fuzzColor.copy(this.baseColor);
        }
    }
}

/** An explicit opaque ray-hit program. Unitless identifiers; parameter units are project-defined.
 * @example
 * const surface: RaySurfaceOptions = { module: "probeEmission", entry: "probeEmit", params: [1, 2, 4, 1] };
 * const material = new SlangMaterial({ file: "graphics-variant.slang", raySurface: surface });
 */
export interface RaySurfaceOptions {
    /** Slang module in shaders/, dotted path without extension. */
    readonly module: string;
    /** Unique exported `void name(inout RaySurface hit)` from that module. */
    readonly entry: string;
    /** Four finite float32 inputs, zero by default. */
    readonly params?: readonly [number, number, number, number];
}

function bindRaySurface({ module, entry, params = [0, 0, 0, 0] }: RaySurfaceOptions): Required<RaySurfaceOptions> {
    const identifier = (s: string) => typeof s === "string" && /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(s);
    if (typeof module !== "string" || !module.split(".").every(identifier) || !identifier(entry))
        throw new NovaError("NV-RENDER-0001", "raySurface requires a dotted Slang module and a function identifier");
    if (!Array.isArray(params) || params.length !== 4 || ![...params].every(v => Number.isFinite(v) && Number.isFinite(Math.fround(v))))
        throw new NovaError("NV-RENDER-0001", "raySurface.params requires four finite float32 values");
    return Object.freeze({ module, entry, params: Object.freeze([...params] as [number, number, number, number]) });
}

/** Parameters of the shader entry points of a SlangMaterial. */
export interface SlangMaterialOptions {
    /** Relative to shaders/. Supply vsMain and psMain. Import nova.forward for VsOut and forwardVertex. */
    file: string;
    /** Auto accepts RGBA or ForwardOutput. Use shader for arbitrary stage interfaces writing both targets directly. */
    motion?: "auto" | "shader";
    /** Omit for forward only (no ray hits). Required for reference rendering or explicitly traced meshes. */
    raySurface?: RaySurfaceOptions;
    /** Parameter values for the shader's `MaterialParams` block (up to 64 bytes), re-read every frame when a function. */
    params?: ParamValues | (() => ParamValues);
    /** Project NAME or NAME=value macros. Auto reserves NOVA_FORWARD_SOURCE and treats shader(stage) annotations as inline functions. */
    defines?: readonly string[];
    /** Maximum forward vertex displacement in world metres. Default 0 uses geometry bounds, null bypasses camera culling. */
    maxDisplacement?: number | null;
    depthWrite?: boolean;
    transparent?: boolean;
    side?: Side;
    name?: string;
}

/**
 * A material written in Slang, drawn in the forward pass with your pixel shader.
 * In one draw psMain(VsOut v[, bool front : SV_IsFrontFace]) returns linear float4 RGBA or ForwardOutput.
 * For RGBA the engine derives UV motion (运动矢量) from forwardVertex, with transparent weight smoothstep(.4,.6,alpha).
 * For vertex displacement also update v.prevClip (previous unjittered clip position). For custom motion return
 * ForwardOutput with color and float4(previousUv - currentUv, 0, weight). forwardPixel returns both for IMaterial.
 * Supply raySurface to derive opaque BSDF inputs at ray hits (including reference primary rays).
 * Without it, Mesh.traced defaults to false. Reference, rayOnly and explicit traced=true require raySurface.
 */
export class SlangMaterial extends Material {
    readonly isSlangMaterial = true;
    #maxDisplacement: number | null = 0;
    /** Extra camera culling radius in world metres across all instances, read each frame. Use null when
     * the vertex shader has no known bound. Does not deform CPU triangles, shadow casters or ray geometry.
     * Read the visible depth-writing surface with {@link Renderer.inspectDepth}.
     * @example material.maxDisplacement = amplitude * largestWorldScale; */
    get maxDisplacement(): number | null { return this.#maxDisplacement; }
    set maxDisplacement(value: number | null) {
        if (value !== null && (!Number.isFinite(value) || value < 0))
            throw new NovaError("NV-RENDER-0001", "SlangMaterial.maxDisplacement needs nonnegative finite world metres or null to bypass camera culling");
        this.#maxDisplacement = value;
    }
    /** Default auto uses nova/forward/entry.slang. With shader the project supplies any vertex/pixel interface
     * and writes SV_Target0 (color) and SV_Target1 (UV motion, alpha weights transparent motion) directly.
     * @example new SlangMaterial({ file: "surface.slang", motion: "shader" }); */
    readonly motion: "auto" | "shader";
    /** Write depth in the opaque forward pass. Transparent surfaces never write depth. */
    depthWrite = true;
    file: string;
    params: ParamValues | (() => ParamValues);
    /** Immutable compile-time macros for the forward draw. Unitless.
     * @example
     * const material = new SlangMaterial({ file: "graphics-variant.slang", defines: ["LEVEL=2"] });
     */
    readonly defines: readonly string[];
    #rayBinding?: Required<RaySurfaceOptions>;
    /** Frozen project program and float4 inputs. Units defined by the module.
     * @example
     * console.log(material.raySurface?.entry);
     */
    get raySurface(): Required<RaySurfaceOptions> | undefined { return this.#rayBinding; }
    /** Replace four project-defined ray parameters and invalidate accumulation, without recompiling the module.
     * @example
     * material.setRayParams([2, 1, 4, 0.5]);
     */
    setRayParams(params: readonly [number, number, number, number]): void {
        if (!this.#rayBinding) throw new NovaError("NV-RENDER-0001", "setRayParams requires a raySurface");
        this.#rayBinding = bindRaySurface({ ...this.#rayBinding, params });
        this.needsUpdate = true;
    }
    protected override cloneArguments(): unknown[] { return [this]; }
    constructor(options: SlangMaterialOptions) {
        super();
        this.type = "SlangMaterial";
        if (options.maxDisplacement !== undefined) this.maxDisplacement = options.maxDisplacement;
        if (options.raySurface !== undefined) this.#rayBinding = bindRaySurface(options.raySurface);
        this.file = options.file;
        this.motion = options.motion ?? "auto";
        if (this.motion !== "auto" && this.motion !== "shader") throw new NovaError("NV-RENDER-0001", "SlangMaterial.motion requires auto or shader");
        if (this.motion === "auto" && (!this.file || /["\r\n\0]/.test(this.file) || options.defines?.some(d => /^(NOVA_FORWARD_SOURCE|shader)(=|$)/.test(d))))
            throw new NovaError("NV-RENDER-0001", "SlangMaterial needs a shader path without quotes or line breaks and reserves NOVA_FORWARD_SOURCE and shader");
        this.params = options.params ?? {};
        this.defines = Object.freeze([...(options.defines ?? [])]);
        this.depthWrite = options.depthWrite ?? true;
        this.transparent = options.transparent ?? false;
        this.side = options.side ?? FrontSide;
        this.name = options.name ?? options.file;
    }
}
