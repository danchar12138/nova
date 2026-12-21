// Materials. MeshStandardMaterial / MeshPhysicalMaterial keep the Three.js parameter names and map onto the OpenPBR subset
// the renderer implements (PLAN 4.6.4); OpenPBRMaterial exposes the OpenPBR names directly; SlangMaterial runs your Slang code.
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
    /** Draw with alpha blending, sorted back to front after the opaque objects. */
    transparent = false;
    /** Alpha multiplier (needs `transparent = true` to blend). */
    opacity = 1;
    /** Pixels with alpha below this are discarded (0 = off). */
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
    /** Allow procedural variation only when the renderer opts in. Set false to exclude this material. After changing it, set `needsUpdate = true`. */
    surfaceDetail = true;
    visible = true;
    depthTest = true;
    depthWrite = true;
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
    clone(): this {
        const m = this instanceof SlangMaterial ? new (this.constructor as new (options: SlangMaterialOptions) => this)(this)
            : new (this.constructor as new () => this)();
        for (const [k, v] of Object.entries(this)) {
            if (k === "id") continue;
            const target = m as unknown as Record<string, unknown>;
            if (v instanceof Color || v instanceof Vector2) (target[k] as Color | Vector2).copy(v as never);
            else target[k] = v;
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

/** Unlit color (and optional texture). Useful for debug visuals; ignores lights. */
export class MeshBasicMaterial extends Material {
    readonly isMeshBasicMaterial = true;
    color = new Color(0xffffff);
    map: Texture | null = null;
    alphaMap: Texture | null = null;
    constructor(parameters?: MaterialParameters<MeshBasicMaterial>) {
        super();
        this.type = "MeshBasicMaterial";
        this.setValues(parameters as Record<string, unknown>);
    }
}

/** Metallic-roughness PBR material (Three.js names). Maps onto OpenPBR base + specular + emission. */
export class MeshStandardMaterial extends Material {
    readonly isMeshStandardMaterial = true;
    color = new Color(0xffffff);
    roughness = 1;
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
    /** Emitted radiance: `emissive` color times `emissiveIntensity`, in nit (cd/m^2) scaled by 1 (so 1.0 is a 1 nit-scaled unit, see docs). */
    emissive = new Color(0x000000);
    emissiveIntensity = 1;
    emissiveMap: Texture | null = null;
    alphaMap: Texture | null = null;
    envMapIntensity = 1;
    flatShading = false;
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

/** Diffuse-only material (Three.js `MeshLambertMaterial`): a rough dielectric of the PBR model. */
export class MeshLambertMaterial extends MeshStandardMaterial {
    readonly isMeshLambertMaterial = true;
    constructor(parameters?: MaterialParameters<MeshLambertMaterial>) {
        super({ roughness: 1, metalness: 0 });
        this.type = "MeshLambertMaterial";
        this.setValues(parameters as Record<string, unknown>);
    }
}

/**
 * Blinn-Phong style material (Three.js `MeshPhongMaterial`) mapped onto the PBR model: `shininess` (default 30) sets the roughness
 * (roughness = sqrt(2 / (shininess + 2))); `specular` is ignored. Look: close, not identical, see docs/api/three-differences.md.
 */
export class MeshPhongMaterial extends MeshStandardMaterial {
    readonly isMeshPhongMaterial = true;
    specular = new Color(0x111111);
    private shininessValue = 30;
    constructor(parameters?: MaterialParameters<MeshPhongMaterial>) {
        super({ metalness: 0 });
        this.type = "MeshPhongMaterial";
        this.roughness = Math.sqrt(2 / (this.shininessValue + 2));
        this.setValues(parameters as Record<string, unknown>);
    }
    get shininess(): number { return this.shininessValue; }
    set shininess(v: number) { this.shininessValue = v; this.roughness = Math.sqrt(2 / (v + 2)); }
}

/** MeshStandardMaterial plus the extended layers (clear coat, sheen, transmission, iridescence, anisotropy); all of them are rendered (OpenPBR coat, fuzz, transmission, thin film, anisotropy). */
export class MeshPhysicalMaterial extends MeshStandardMaterial {
    readonly isMeshPhysicalMaterial = true;
    clearcoat = 0;
    clearcoatRoughness = 0;
    /** Clear coat texture: r multiplies `clearcoat`, g multiplies `clearcoatRoughness` (glTF packing: set both maps to the same texture, or either one). */
    clearcoatMap: Texture | null = null;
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
    /** Sheen texture: rgb multiplies `sheenColor`, a multiplies `sheenRoughness` (glTF `sheenColorTexture` + `sheenRoughnessTexture`). */
    sheenMap: Texture | null = null;
    /** Layer texture: r multiplies `transmission`, b multiplies `iridescence`, a multiplies `specularIntensity` (glTF transmission, iridescence and specular textures packed into one). */
    layerMap: Texture | null = null;
    constructor(parameters?: MaterialParameters<MeshPhysicalMaterial>) {
        super();
        this.type = "MeshPhysicalMaterial";
        this.setValues(parameters as Record<string, unknown>);
    }
}

/**
 * OpenPBR (names follow the OpenPBR 1.1 specification, camelCased): base (diffuse + metal), specular with anisotropy, coat, fuzz, thin film,
 * subsurface, transmission and emission, rendered identically by the four render modes (subsurface and transmission are paths in the path tracing
 * modes; the rasterizer approximates them, see docs/architecture/render.md). Not implemented: dispersion, thin walled geometry, coat darkening.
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
    specularIor = 1.5;
    /** 0..1: stretches the highlight along `anisotropyAngle` (OpenPBR specular_roughness_anisotropy). */
    specularRoughnessAnisotropy = 0;
    /** Linear texture with glTF anisotropy direction in R/G and strength in B. Values are unitless. */
    anisotropyMap: Texture | null = null;
    /** Direction of the stretch, radians in the uv plane (0 = along the u axis / the tangent). */
    anisotropyAngle = 0;
    /** glTF-style metallic-roughness texture: roughness in G, metalness in B. */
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
    coatWeight = 0;
    coatColor = new Color(1, 1, 1);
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
 * Human skin: subsurface scattering (red scatters farthest), a glossier oily coat, and optional pore-sized detail normals.
 *
 * @example
 * const skin = new SkinMaterial({ color: 0xb98165 });
 */
export class SkinMaterial extends OpenPBRMaterial {
    readonly isSkinMaterial = true;
    /** Alias for `baseColor` (linear RGB components; hex and CSS strings are sRGB). After mutating it, set `needsUpdate = true`. */
    get color(): Color { return this.baseColor; }
    constructor(parameters?: MaterialParameters<SkinMaterial>) {
        const { color, ...openPbr } = parameters ?? {};
        super({
            baseColor: openPbr.baseColor ?? color ?? new Color(0.78, 0.55, 0.45), specularRoughness: 0.45, specularIor: 1.4,
            subsurfaceWeight: 0.8, subsurfaceColor: new Color(0.9, 0.45, 0.3), subsurfaceRadius: 0.004,
            coatWeight: 0.35, coatRoughness: 0.25, coatIor: 1.4,
        });
        this.type = "SkinMaterial";
        this.shadingModel = "skin";
        this.setValues(openPbr);
    }
}

/**
 * Hair fibre (shading model hair): Marschner style R, TT and TRT lobes. `baseColor` is the hair color (absorption), `specularRoughness` the width of
 * the highlights, `cuticleTilt` the tilt of the scales in radians (shifts the highlights along the strand). Use it on HairStrands.
 *
 * @example
 * const hair = new HairMaterial({ baseColor: new Color(0x3a2418), specularRoughness: 0.35, cuticleTilt: 0.07 });
 */
export class HairMaterial extends OpenPBRMaterial {
    readonly isHairMaterial = true;
    constructor(parameters?: MaterialParameters<HairMaterial> & { cuticleTilt?: number }) {
        const { cuticleTilt, ...rest } = (parameters ?? {}) as Record<string, unknown> & { cuticleTilt?: number };
        super({ baseColor: new Color(0.32, 0.18, 0.1), specularRoughness: 0.35, specularIor: 1.55 });
        this.type = "HairMaterial";
        this.shadingModel = "hair";
        this.side = DoubleSide;
        this.modelParams = [cuticleTilt ?? 0.05, 0.3, 0, 0];
        this.setValues(rest);
    }
}

/**
 * Eye (shading model eye) for the mesh of `createEyeball`: planar uv with the iris at the center of the texture. The iris is seen refracted through the cornea
 * (parallax by `irisDepth`, refracted at a cornea curved more than the eyeball, index 1.376), the light the cornea focuses lands on the iris as a caustic
 * (a bright crescent opposite the light, in every render mode: the path tracers evaluate the same function), a smooth cornea coat and a wet, glossy sclera
 * (`specularRoughness` 0.2) reflect the surroundings. Add {@link createTearMeniscus} for the wet edge along the lids.
 *
 * @example
 * const eye = new Mesh(createEyeballGeometry(0.0125), new EyeMaterial({ baseColorMap: createIrisTexture(0x4a7a9a), irisDepth: 0.06 }));
 */
export class EyeMaterial extends OpenPBRMaterial {
    readonly isEyeMaterial = true;
    constructor(parameters?: MaterialParameters<EyeMaterial> & { irisDepth?: number; irisRadius?: number }) {
        const { irisDepth, irisRadius, ...rest } = (parameters ?? {}) as Record<string, unknown> & { irisDepth?: number; irisRadius?: number };
        super({ baseColor: new Color(1, 1, 1), specularRoughness: 0.2, specularIor: 1.336, coatWeight: 1, coatRoughness: 0.02, coatIor: 1.376 });
        this.type = "EyeMaterial";
        this.shadingModel = "eye";
        this.modelParams = [irisDepth ?? 0.06, irisRadius ?? 0.22, 1.376, 0];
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
    /** Path of the Slang file (relative to the project's shaders/ directory). It must define the entry points listed in docs/architecture/render.md. */
    file: string;
    /** Optional project function at committed ray hits; separate from the forward pixel shader. */
    raySurface?: RaySurfaceOptions;
    /** Parameter values for the shader's `MaterialParams` block (up to 64 bytes), re-read every frame when a function. */
    params?: ParamValues | (() => ParamValues);
    /** Unitless NAME or NAME=value macros for the project forward variants. No engine material macros are injected. */
    defines?: readonly string[];
    transparent?: boolean;
    side?: Side;
    name?: string;
}

/**
 * A material written in Slang, drawn in the forward pass with your pixel shader.
 * Supply raySurface to derive opaque BSDF inputs at ray hits (including reference primary rays).
 * Without it the default packed surface is used. The forward shader never becomes a ray BSDF implicitly.
 */
export class SlangMaterial extends Material {
    readonly isSlangMaterial = true;
    file: string;
    params: ParamValues | (() => ParamValues);
    /** Immutable compile-time macros for both color and motion passes. Unitless.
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
    constructor(options: SlangMaterialOptions) {
        super();
        this.type = "SlangMaterial";
        if (options.raySurface !== undefined) this.#rayBinding = bindRaySurface(options.raySurface);
        this.file = options.file;
        this.params = options.params ?? {};
        this.defines = Object.freeze([...(options.defines ?? [])]);
        this.transparent = options.transparent ?? false;
        this.side = options.side ?? FrontSide;
        this.name = options.name ?? options.file;
    }
}
