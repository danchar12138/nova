// nova/scene: the L3 scene API with Three.js names.
export { Object3D, Group, Scene } from "./object3d";
export { Camera, PerspectiveCamera, OrthographicCamera } from "./camera";
export { Light, DirectionalLight, PointLight, SpotLight, AmbientLight, HemisphereLight, RectAreaLight } from "./light";
export { LightCloud, type LightCloudOptions } from "./lightcloud";
export { auditGeometry, type GeometryAudit } from "./geometry-audit";
export { BufferAttribute, BufferGeometry } from "./geometry";
export { BoxGeometry, PlaneGeometry, SphereGeometry, CylinderGeometry, ConeGeometry, TorusGeometry, TorusKnotGeometry, CapsuleGeometry, CircleGeometry, RingGeometry } from "./geometries";
export {
    Material, MeshBasicMaterial, MeshStandardMaterial, MeshPhysicalMaterial, LeafMaterial, OpenPBRMaterial, SkinMaterial, HairMaterial, EyeMaterial, ClothMaterial, SlangMaterial, FrontSide, BackSide, DoubleSide,
    type SlangMaterialOptions, type RaySurfaceOptions, type Side,
} from "./material";
export { Texture, DataTexture, type ColorSpace, type WrapMode, type FilterMode, type TextureFormat } from "./texture";
export { Mesh, InstancedMesh, type GroundContact } from "./mesh";
export { WorldPartition, type WorldCell, type CellLoader, type WorldPartitionOptions, type WorldPartitionStats } from "./worldpartition";
export { WorldPages, type WorldPageBatch, type WorldPagesOptions } from "./worldpages";
export { VirtualGeometry, VirtualMesh, type VirtualMeshInfo } from "./virtualmesh";
export { VirtualTexture, VirtualTextureSet, isVirtualTexture, type VirtualTextureSource, type VirtualTextureGenerator } from "./virtualtexture";
export { mergeGeometries, smoothNormals, subdivideGeometry, type SubdivisionOptions, type SubdivisionStats } from "./refine";
export { displaceGeometry, type DisplaceOptions, type DisplaceStats, type HeightImage, type HeightFunction } from "./displace";
export { Clock } from "./clock";
export { MeshSurfaceSampler, surfaceAttribute, surfaceSkin, type SurfacePoint } from "./surface";
export { Raycaster, type Intersection } from "./raycaster";
export { Decal } from "./decal";
export { mixMaterials, layerMaterials, type MixOptions } from "./layered";
