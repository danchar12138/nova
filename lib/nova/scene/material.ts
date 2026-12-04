// Materials. MeshStandardMaterial / MeshPhysicalMaterial keep the Three.js parameter names and map onto the OpenPBR subset
// the renderer implements (PLAN 4.6.4); OpenPBRMaterial exposes the OpenPBR names directly; SlangMaterial runs your Slang code.
import { Color, Vector2 } from "../math";
import type { ParamValues } from "../gpu";
import type { Texture } from "./texture";

let nextMaterialId = 1;

export const FrontSide = 0, BackSide = 1, DoubleSide = 2;
export type Side = 0 | 1 | 2;

/** Constructor parameters: any public property of the material class. */
export type MaterialParameters<T> = { [K in keyof T]?: T[K] extends (...a: never[]) => unknown ? never : T[K] extends Color ? Color | number | string : T[K] };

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
    visible = true;
    depthTest = true;
    depthWrite = true;
    /** Incremented by setting `needsUpdate = true`; the renderer re-reads the parameters when it changes. */
    version = 1;
    userData: Record<string, unknown> = {};

    set needsUpdate(v: boolean) { if (v) this.version++; }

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
        const m = new (this.constructor as new () => this)();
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
    /** glTF packing: roughness in G, metalness in B when `roughnessMap` and `metalnessMap` are the same texture. */
    roughnessMap: Texture | null = null;
    metalnessMap: Texture | null = null;
    normalMap: Texture | null = null;
    normalScale = new Vector2(1, 1);
    aoMap: Texture | null = null;
    aoMapIntensity = 1;
    /** Emitted radiance: `emissive` color times `emissiveIntensity`, in nit (cd/m^2) scaled by 1 (so 1.0 is a 1 nit-scaled unit, see docs). */
    emissive = new Color(0x000000);
    emissiveIntensity = 1;
    emissiveMap: Texture | null = null;
    alphaMap: Texture | null = null;
    envMapIntensity = 1;
    flatShading = false;
    constructor(parameters?: MaterialParameters<MeshStandardMaterial>) {
        super();
        this.type = "MeshStandardMaterial";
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

/** MeshStandardMaterial plus the extended layers (clear coat, sheen, transmission, iridescence, anisotropy). P4 renders clear coat; the rest are stored and used from P11. */
export class MeshPhysicalMaterial extends MeshStandardMaterial {
    readonly isMeshPhysicalMaterial = true;
    clearcoat = 0;
    clearcoatRoughness = 0;
    clearcoatMap: Texture | null = null;
    clearcoatRoughnessMap: Texture | null = null;
    clearcoatNormalMap: Texture | null = null;
    ior = 1.5;
    specularIntensity = 1;
    specularColor = new Color(0xffffff);
    sheen = 0;
    sheenRoughness = 1;
    sheenColor = new Color(0x000000);
    transmission = 0;
    thickness = 0;
    attenuationDistance = Infinity;
    attenuationColor = new Color(0xffffff);
    iridescence = 0;
    iridescenceIOR = 1.3;
    iridescenceThicknessRange: [number, number] = [100, 400];
    anisotropy = 0;
    anisotropyRotation = 0;
    constructor(parameters?: MaterialParameters<MeshPhysicalMaterial>) {
        super();
        this.type = "MeshPhysicalMaterial";
        this.setValues(parameters as Record<string, unknown>);
    }
}

/** The OpenPBR subset (names follow the OpenPBR 1.1 specification, camelCased). */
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
    /** glTF-style metallic-roughness texture: roughness in G, metalness in B. */
    metalRoughnessMap: Texture | null = null;
    normalMap: Texture | null = null;
    normalScale = 1;
    occlusionMap: Texture | null = null;
    coatWeight = 0;
    coatColor = new Color(1, 1, 1);
    coatRoughness = 0;
    coatIor = 1.6;
    /** Emitted luminance in nit (cd/m^2) = `emissionLuminance` * `emissionColor`. */
    emissionColor = new Color(1, 1, 1);
    emissionLuminance = 0;
    emissionMap: Texture | null = null;
    geometryOpacity = 1;
    constructor(parameters?: MaterialParameters<OpenPBRMaterial>) {
        super();
        this.type = "OpenPBRMaterial";
        this.setValues(parameters as Record<string, unknown>);
    }
}

/** Parameters of the shader entry points of a SlangMaterial. */
export interface SlangMaterialOptions {
    /** Path of the Slang file (relative to the project's shaders/ directory). It must define the entry points listed in docs/architecture/render.md. */
    file: string;
    /** Parameter values for the shader's `MaterialParams` block (up to 64 bytes), re-read every frame when a function. */
    params?: ParamValues | (() => ParamValues);
    transparent?: boolean;
    side?: Side;
    name?: string;
}

/** A material written in Slang; drawn in the forward pass with your pixel shader. */
export class SlangMaterial extends Material {
    readonly isSlangMaterial = true;
    file: string;
    params: ParamValues | (() => ParamValues);
    constructor(options: SlangMaterialOptions) {
        super();
        this.type = "SlangMaterial";
        this.file = options.file;
        this.params = options.params ?? {};
        this.transparent = options.transparent ?? false;
        this.side = options.side ?? FrontSide;
        this.name = options.name ?? options.file;
    }
}
