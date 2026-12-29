// nova/render: the built-in raster renderer.
export {
    Renderer, type RendererOptions, type RendererInfo, type GraphicsSnapshot, type PixelInspection, type ToneMapping, type RenderMode,
    NoToneMapping, LinearToneMapping, ReinhardToneMapping, CineonToneMapping, ACESFilmicToneMapping, AgXToneMapping, NeutralToneMapping, ACES2ToneMapping,
} from "./renderer";
export { pqEncode, pqDecode, rec709ToRec2020, rec2020ToRec709, neutralCurve, hdrToneCurve, HDR_KNEE, type ToneMode, type Rgb } from "./hdr";
export { ReferenceTracer } from "./reference";
export { CinemaSequence, type CinemaKey } from "./cinema";
export type { ReferenceInputs } from "./reference";
export { SceneAccel } from "./accel";
export type { ReferenceMesh } from "./accel";
export { GlobalIllumination } from "./ddgi";
export type { DdgiInputs } from "./ddgi";
export type { RestirSettings } from "./restir";
export type { RestirGi } from "./restirgi";
export type { RadianceCache } from "./radiance_cache";
export { RenderFrame, type RenderFrameOptions } from "./frame";
export { LinearDepth } from "./depth";
export { FogPasses, type FogGrid, type FogProjection } from "./fog-passes";
export { GpuSceneResources, type DepthDraws, GpuGeometryCache, type GpuGeometry, type VertexSelection, type VertexReadback } from "./gpuscene";
export { DepthRaster, fitShadowCascades, DirectionalShadowMaps, type ShadowCascade, type ShadowMapOptions, type ShadowPass } from "./shadows";
export { ScreenSpaceReflections, type ReflectionCapture } from "./ssr";
export { AmbientOcclusion } from "./ao";
export { PostEffect, PostStack } from "./post";
export type { PhysicalCameraSettings, PostContext } from "./post";
export {
    MotionBlur, DepthOfField, Bloom, LensFlare, ChromaticAberration, Vignette, FilmGrain, ColorGrade, installDefaultPostEffects,
    parseCube, parseOcio, applyColorChain, shaperEncode, shaperDecode,
} from "./post/index";
export type { ColorOp, CubeLut, OcioChain } from "./post/index";
export { RenderSurface } from "./surface";
export { SpatialResolve, CoverageSamples, type ProjectionShifts } from "./spatial";
export { TemporalResolve, type TemporalInputs } from "./temporal";
export { HistogramExposure } from "./exposure";
export type { ExposureUpdate } from "./exposure";
export { IesProfile, parseIes } from "./ies";
export { LightGrid, MAX_CULLED_LIGHTS, type LightCullingMode } from "./lights";
export { Atmosphere, AerialPerspective, type TimeOfDayOptions, type SkyInputs } from "./atmosphere";
export { FogDensityGrid } from "./fogpack";
export { VolumetricFog, FogVolume, MAX_FOG_VOLUMES, type FogVolumeOptions, type FogInputs, type FogView } from "./fog";
export { VirtualGeometrySettings, VirtualGeometrySystem, type VirtualGeometryStats } from "./vgeo";
export { VirtualTextureSystem, VirtualTextureSettings, type VirtualTextureStats } from "./vtex";
export { Caustics, isCausticCaster, CAUSTIC_MAX_ROUGHNESS, type CausticStats, type CausticBox, type CausticLight, type CausticScene } from "./caustics";

export { inspectMaterialSupport, inspectSceneMaterials, type MaterialImplementation, type MaterialLimitation, type MaterialSupport, type SceneMaterialSupport } from "./material-support";
export { BUILTIN_MATERIAL_DEFINES, rayPrograms } from "./material-defines";
