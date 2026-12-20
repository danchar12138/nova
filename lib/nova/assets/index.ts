// nova/assets: loaders. Paths are relative to the project directory.
export { GLTFLoader, BakedGeometry, type GLTF } from "./gltf";
export { buildMipChainRgba8 } from "./mips";
export { TextureLoader, HDRLoader, RGBELoader, compressTexture, type CompressOption, type CompressTextureOptions } from "./textures";
export { reloadAsset, onAssetReload, type AssetReloadEvent, type AssetKind } from "./hot";
export { MaterialXLoader, type MaterialXDocument } from "./materialx";
export { residentMaterial } from "./virtualtextures";
