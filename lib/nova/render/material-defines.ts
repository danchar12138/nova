/** Compile-time material features for public pipelines that consume GpuSceneResources records. Unitless identifiers.
 * @example
 * const pipeline = createComputePipeline({ file: "material.slang", entry: "main", defines: [...BUILTIN_MATERIAL_DEFINES] });
 */
export const BUILTIN_MATERIAL_DEFINES: readonly string[] = Object.freeze(["NOVA_NORMAL_SCALE_XY", "NOVA_INDEPENDENT_METALNESS_MAP"]);
