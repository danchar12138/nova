import { NovaError } from "../errors";
import { SlangMaterial, type Material } from "../scene/material";

/** Compile-time material features for public pipelines that consume GpuSceneResources records. Unitless identifiers.
 * @example
 * const pipeline = createComputePipeline({ file: "material.slang", entry: "main", defines: [...BUILTIN_MATERIAL_DEFINES] });
 */
export const BUILTIN_MATERIAL_DEFINES: readonly string[] = Object.freeze(["NOVA_NORMAL_SCALE_XY", "NOVA_INDEPENDENT_METALNESS_MAP", "NOVA_COAT_NORMAL", "NOVA_MATERIAL_UV1", "NOVA_UNLIT_COLOR_MAP", "NOVA_VG_MATERIAL_STREAMS", "NOVA_VERTEX_ALPHA", "NOVA_MATERIAL_ANISOTROPY_TEXTURE"]);

/** Assemble the scene's ray variant without compiling it. Tags are unitless, one-based and independent of draw order.
 * Use the same set for packing and shading. Numeric parameter changes do not change the variant.
 * @example
 * const programs = rayPrograms([material]);
 * const defines = [...BUILTIN_MATERIAL_DEFINES, ...programs.defines];
 * const tag = material.raySurface ? programs.tags.get(material.raySurface.entry) : 0;
 */
export function rayPrograms(materials: readonly Material[]): { defines: readonly string[]; tags: ReadonlyMap<string, number> } {
    const modules = new Map<string, string>();
    for (const material of materials) {
        if (!(material instanceof SlangMaterial) || !material.raySurface) continue;
        const { module, entry } = material.raySurface;
        if (modules.has(entry) && modules.get(entry) !== module)
            throw new NovaError("NV-RENDER-0001", `raySurface entry ${entry} belongs to multiple modules`);
        modules.set(entry, module);
    }
    const entries = [...modules.keys()].sort();
    const tags = new Map(entries.map((name, index) => [name, index + 1]));
    if (!tags.size) return { defines: Object.freeze([]), tags };
    const imports = [...new Set(modules.values())].sort().map(name => `import ${name};`);
    const calls = entries.map(name => `if (program == ${tags.get(name)}u) ${name}(projectHit);`);
    return { defines: Object.freeze([`NOVA_RAY_MODULES=${imports.join(" ")}`, `NOVA_RAY_CALLS=${calls.join(" else ")}`]), tags };
}
