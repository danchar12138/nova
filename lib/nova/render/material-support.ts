// Observations of the built-in renderer's material encoding. No grading or automatic changes.
import { Material, MeshBasicMaterial, MeshPhysicalMaterial, MeshStandardMaterial, OpenPBRMaterial, SlangMaterial } from "../scene/material";
import { InstancedMesh, Mesh } from "../scene/mesh";
import type { Scene } from "../scene/object3d";
import { VirtualMesh } from "../scene/virtualmesh";
import type { RenderMode } from "./renderer";

/** A selected shading implementation, without a claim of completeness or physical accuracy. */
export type MaterialImplementation = "builtin" | "custom-forward" | "default-material";

/** A currently observed loss or semantic difference in the built-in renderer. */
export interface MaterialLimitation {
    /** Stable machine-readable identifier. */
    code: "custom-shader-ray-fallback" | "unrecognized-material" | "dispersion-not-rendered" |
        "clearcoat-normal-not-rendered" | "shared-metal-roughness-texture" | "scalar-normal-scale";
    /** Public properties involved in the observation. */
    properties: string[];
    /** Rendering operations affected, independent of whether this project enables them. */
    affects: "ray-hits" | "all-builtin-surfaces" | "playable-builtin-surfaces";
    /** Description of the current behavior, without an aesthetic recommendation. */
    detail: string;
}

/** A fresh, JSON-serializable observation of one material. All counts and IDs are unitless. */
export interface MaterialSupport {
    materialId: number;
    materialType: string;
    name: string;
    /** Primary-surface implementation in each mode. Other ray hits can use a different implementation. */
    primary: Record<RenderMode, MaterialImplementation>;
    /** Implementation used when a built-in ray hits this material. */
    rayHit: "builtin" | "default-material";
    limitations: MaterialLimitation[];
}

/**
 * Observe current built-in material handling without compiling shaders, invoking parameter callbacks,
 * rendering, mutating the material, or claiming that unlisted properties are fully implemented.
 * This is an extensible diagnostic, with no score, quality gate or automatic replacement.
 * @example
 * const material = new SlangMaterial({ file: "surface.slang" });
 * console.log(JSON.stringify(inspectMaterialSupport(material))); // custom forward, default material at ray hits
 */
export function inspectMaterialSupport(material: Material): MaterialSupport {
    const custom = material instanceof SlangMaterial;
    const builtin = material instanceof MeshBasicMaterial || material instanceof MeshStandardMaterial || material instanceof OpenPBRMaterial;
    const primary = custom ? "custom-forward" : builtin ? "builtin" : "default-material";
    const rayHit = builtin ? "builtin" : "default-material";
    const limitations: MaterialLimitation[] = [];
    if (custom) limitations.push({ code: "custom-shader-ray-fallback", properties: ["file", "params"], affects: "ray-hits",
        detail: "Slang entry points run in the forward pass. Built-in ray hits use the default packed material, including reference primary rays." });
    else if (!builtin) limitations.push({ code: "unrecognized-material", properties: [], affects: "all-builtin-surfaces",
        detail: "The built-in material encoder does not recognize this class. It retains base Material flags and uses default packed shading values." });
    if (material instanceof MeshPhysicalMaterial) {
        if (material.dispersion !== 0) limitations.push({ code: "dispersion-not-rendered", properties: ["dispersion"], affects: "all-builtin-surfaces",
            detail: "Dispersion is retained on the object but does not split wavelengths in the built-in renderer." });
        if (material.clearcoatNormalMap) limitations.push({ code: "clearcoat-normal-not-rendered", properties: ["clearcoatNormalMap"], affects: "all-builtin-surfaces",
            detail: "The built-in material encoder does not bind the separate clear-coat normal texture." });
    }
    if (material instanceof MeshStandardMaterial) {
        if (material.roughnessMap && material.metalnessMap && material.roughnessMap !== material.metalnessMap) {
            limitations.push({ code: "shared-metal-roughness-texture", properties: ["roughnessMap", "metalnessMap"], affects: "all-builtin-surfaces",
                detail: "The packed slot selects roughnessMap before metalnessMap and reads roughness from G and metalness from B of that selected texture." });
        }
        if (material.normalMap && material.normalScale.x !== material.normalScale.y) {
            limitations.push({ code: "scalar-normal-scale", properties: ["normalMap", "normalScale"], affects: "playable-builtin-surfaces",
                detail: "The raster, hybrid and pt variants use normalScale.x for both normal-map axes. Reference uses the independently packed X and Y values." });
        }
    }
    return { materialId: material.id, materialType: material.type, name: material.name,
        primary: { raster: primary, hybrid: primary, pt: primary, reference: rayHit }, rayHit, limitations };
}

/** Material observations grouped by visible scene objects. IDs and instance counts are unitless. */
export interface SceneMaterialSupport {
    schema: 1;
    mode: RenderMode;
    /** Scope excludes hidden subtrees, hidden materials, empty instance sets and reference ray proxies. It is not a frustum or ray-visibility query. */
    scope: "visible-scene-materials";
    materials: Array<MaterialSupport & { objects: Array<{ id: number; name: string; instances: number }> }>;
}

/**
 * Inspect visible Mesh, InstancedMesh and VirtualMesh materials in traversal order, grouped by identity.
 * Read directly from current objects, including edits not yet uploaded with needsUpdate.
 * Does not load virtual pages or alter LODs, mode, quality, geometry or material state.
 * @example
 * console.log(JSON.stringify(inspectSceneMaterials(scene, renderer.mode)));
 */
export function inspectSceneMaterials(scene: Scene, mode: RenderMode): SceneMaterialSupport {
    const entries = new Map<number, SceneMaterialSupport["materials"][number]>();
    scene.traverseVisible(object => {
        if (!(object instanceof Mesh || object instanceof VirtualMesh)) return;
        if (object instanceof Mesh && mode === "reference" && object.rayProxy) return;
        const material = object.material;
        const instances = object instanceof InstancedMesh || object instanceof VirtualMesh ? object.count : 1;
        if (!material.visible || instances <= 0) return;
        let entry = entries.get(material.id);
        if (!entry) { entry = { ...inspectMaterialSupport(material), objects: [] }; entries.set(material.id, entry); }
        entry.objects.push({ id: object.id, name: object.name, instances });
    });
    return { schema: 1, mode, scope: "visible-scene-materials", materials: Array.from(entries.values()) };
}
