// Environment and effects (P12): particles, clouds, weather, ocean, terrain, vegetation, volumes, destruction.
export { ParticleSystem, type ParticleOptions } from "./particles";
export { RibbonTrails, RibbonTrail, type TrailOptions } from "./trails";
export { VolumetricClouds } from "./clouds";
export { Weather, WEATHER_PRESETS, type WeatherState, type WeatherName, type WeatherOptions } from "./weather";
export { Ocean } from "./ocean";
export { Terrain, TerrainHeight, terrainColor, type TerrainOptions } from "./terrain";
export { WorldMaps, type WorldMapField } from "./worldmaps";
export { createWorldWater } from "./worldwater";
export { settleWorldDebris, type DebrisRock, type SettledRock } from "./worlddebris";
export { GPUForest, type GPUForestOptions, type GPUForestStats } from "./gpuforest";
export { Vegetation, WindField, createSpecies, type VegetationOptions, type VegetationSpecies, type VegetationPart, type VegetationGround, type VegetationPlant } from "./vegetation";
export { GasSimulation, type GasEmitter, type GasOptions } from "./gas";
export { Destructible, voronoiFracture, type DestructibleOptions, type FracturePiece } from "./destruction";
