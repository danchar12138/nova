// GLTFLoader: loads a .gltf/.glb through the asset cooker (the model is baked once into .nova/cache and cached by
// content hash), then builds Three.js-style objects whose vertex and texture data point straight into the baked file.
import { native } from "nova-native";
import { Box3, Matrix4, Quaternion, Sphere, Vector3 } from "../math";
import { BufferAttribute, BufferGeometry, unpackVertexAttributes } from "../scene/geometry";
import {
    DoubleSide, Material, MeshBasicMaterial, MeshPhysicalMaterial, MeshStandardMaterial,
} from "../scene/material";
import { Mesh } from "../scene/mesh";
import { AnimationClip, Animator, DeformedGeometry, Skeleton, Skin, SkinnedMesh, type MorphData } from "../anim";
import { Group, Object3D } from "../scene/object3d";
import { DirectionalLight, PointLight, SpotLight } from "../scene/light";
import { Texture } from "../scene/texture";
import { NovaError } from "../errors";
import { copyMaterialInto, trackAsset } from "./hot";

// ---- baked file --------------------------------------------------------------------------------------------------------

interface BakedPrimitive {
    vertexCount: number; indexCount: number; vertexOffset: number; indexOffset: number; material: number;
    min: [number, number, number]; max: [number, number, number];
    vertexColors?: boolean; skinOffset?: number; influenceCount?: number;
    skinned?: boolean; morphCount?: number; morphOffset?: number;
}
interface BakedSkin { name: string; joints: number[]; inverseBindOffset: number; skeleton: number }
interface BakedAnimation {
    name: string; duration: number;
    channels: Array<{ node: number; path: string; interpolation: string; keys: number; components: number; timesOffset: number; valuesOffset: number }>;
}
/** `uv` is scale.xy, offset.xy of KHR_texture_transform; `rotation` (radians, any angle) is present when it is not 0: uv' = offset + R(rotation) * (scale * uv). */
interface BakedSlot { texture: number; texCoord: number; uv: [number, number, number, number]; rotation?: number }
interface BakedMaterial {
    name: string; baseColor: [number, number, number, number]; metallic: number; roughness: number; emissive: [number, number, number];
    emissiveStrength: number; alphaMode: "OPAQUE" | "MASK" | "BLEND"; alphaCutoff: number; doubleSided: boolean; normalScale: number;
    occlusionStrength: number; ior: number; unlit: boolean; coatWeight: number; coatRoughness: number;
    /** Layer extensions, present only when the glTF material has them (factors only; lengths are in meters). `attenuationDistance` 0 means infinite. */
    transmission?: { factor: number };
    volume?: { thickness: number; attenuationDistance: number; attenuationColor: [number, number, number] };
    sheen?: { color: [number, number, number]; roughness: number };
    specular?: { factor: number; color: [number, number, number] };
    anisotropy?: { strength: number; rotation: number };
    iridescence?: { factor: number; ior: number; thicknessMin: number; thicknessMax: number };
    dispersion?: number;
    coatNormalScale?: number;
    textures: Partial<Record<"baseColor" | "metalRough" | "normal" | "occlusion" | "emissive" | "anisotropy" |
        "coat" | "coatNormal" | "coatRoughness" | "transmission" | "thickness" | "iridescence" | "iridescenceThickness" |
        "specular" | "specularColor" | "sheenColor" | "sheenRoughness", BakedSlot>>;
}
interface BakedTexture {
    name: string; width: number; height: number; mips: number; srgb: boolean; offset: number; size: number; format?: "rgba8" | "bc7" | "bc5" | "bc4";
    wrapS: "repeat" | "clamp" | "mirror"; wrapT: "repeat" | "clamp" | "mirror"; magFilter: "nearest" | "linear"; minFilter?: "nearest" | "linear"; mipFilter?: "nearest" | "linear";
}
interface BakedNode {
    name: string; parent: number; mesh: number; matrix?: number[]; translation?: number[]; rotation?: number[]; scale?: number[]; light?: number; skin?: number;
}
interface BakedHeader {
    version: number; source: string; externalUris?: string[];
    meshes: Array<{ name: string; primitives: BakedPrimitive[]; weights?: number[] }>;
    skins?: BakedSkin[]; animations?: BakedAnimation[];
    materials: BakedMaterial[]; textures: BakedTexture[]; nodes: BakedNode[]; scenes: Array<{ nodes: number[] }>; scene: number;
    lights: Array<{ type: string; color?: number[]; intensity?: number; range?: number; spot?: { innerConeAngle?: number; outerConeAngle?: number } }>;
    report: { vertices: number; triangles: number; findings: Array<{ severity: string; code: string; where: string; message: string }>; min: number[]; max: number[] };
}

/**
 * A geometry whose interleaved vertex data (64 bytes per vertex) and indices come straight from a baked file.
 *
 * @example
 * const gltf = await new GLTFLoader().loadAsync("models/helmet.glb");   // one BakedGeometry per primitive
 */
export class BakedGeometry extends BufferGeometry {
    readonly isBakedGeometry = true;
    private materialized = false;

    /** Linear RGBA half pairs occupy words 14 and 15 when set. Missing colors are not synthesized. */
    bakedColors = false;
    private influences?: { offsets: Uint32Array; joints: Uint32Array; weights: Float32Array; words: Uint32Array; requiredJoints: number };
    /** Read-only by convention. Vertex i uses [offsets[i], offsets[i+1]) in joints and weights.
     * glTF imports all paired JOINTS_n/WEIGHTS_n in order, omitting zeros and normalizing across sets.
     * Use {@link BakedGeometry.setSkin} to replace the data and invalidate cached poses. */
    get bakedSkin() { return this.influences; }

    /** One or more influences per vertex. Joint indices address the Skin palette, not skeleton nodes.
     * Copies the input, normalizes finite nonnegative weights per vertex and retains float32 precision. Shared CPU and GPU buffers
     * each cost 4 bytes per offset (vertex count + 1) plus 8 per influence within 32-bit GPU byte addressing.
     * @example
     * triangle.setSkin([0, 1, 3, 4], [0, 0, 300, 300], [1, 0.25, 0.75, 1]);
     */
    setSkin(offsets: ArrayLike<number>, joints: ArrayLike<number>, weights: ArrayLike<number>): this {
        const count = joints.length;
        if (!Number.isSafeInteger(count) || count < 0 || offsets.length !== this.vertexCount + 1 || weights.length !== count || offsets.length + 2*count > 0x3fffffff)
            throw new NovaError("NV-GEOMETRY-0001", "setSkin needs vertexCount + 1 offsets, matching joints and weights, and at most 32-bit GPU byte addresses");
        const words = new Uint32Array(offsets.length + 2*count);
        for (let i = 0; i < offsets.length; i++) {
            const offset = offsets[i]!;
            if (!Number.isInteger(offset) || offset < 0 || offset > count) throw new NovaError("NV-GEOMETRY-0001", `invalid skin offset ${i}`);
            words[i] = offset;
        }
        for (let i = 0; i < count; i++) {
            const joint = joints[i]!;
            if (!Number.isInteger(joint) || joint < 0 || joint >= 0xffffffff) throw new NovaError("NV-GEOMETRY-0001", `invalid skin joint ${i}`);
            words[offsets.length + i] = joint;
        }
        new Float32Array(words.buffer, (offsets.length + count)*4, count).set(weights);
        return this.bindInfluences(words, true);
    }

    /** @internal Baked blobs and project input share one validated GPU layout. */
    bindInfluences(words: Uint32Array, normalize: boolean): this {
        const start = this.vertexCount + 1, count = (words.length - start)/2;
        if (words[0] !== 0 || words[start-1] !== count || words.byteLength > 0xffffffff)
            throw new NovaError("NV-GEOMETRY-0001", "skin offsets must start at zero and end at the influence count");
        const offsets = words.subarray(0,start), joints = words.subarray(start,start+count);
        const weights = new Float32Array(words.buffer, words.byteOffset + (start+count)*4, count);
        let requiredJoints = 0;
        for (let i = 0; i < this.vertexCount; i++) {
            const begin = offsets[i]!, end = offsets[i+1]!;
            if (end <= begin || end > count) throw new NovaError("NV-GEOMETRY-0001", `invalid skin range at vertex ${i}`);
            let sum = 0;
            for (let k = begin; k < end; k++) {
                const w = weights[k]!;
                if (!(w >= 0 && Number.isFinite(w))) throw new NovaError("NV-GEOMETRY-0001", `invalid skin weight at vertex ${i}`);
                if (w) requiredJoints = Math.max(requiredJoints, joints[k]! + 1);
                sum += w;
            }
            if (!(sum > 0) || (!normalize && Math.abs(sum-1) > 1e-5)) throw new NovaError("NV-GEOMETRY-0001", `invalid total skin weight at vertex ${i}`);
            if (normalize) for (let k = begin; k < end; k++) weights[k] = weights[k]! / sum;
        }
        this.influences = { offsets, joints, weights, words, requiredJoints };
        this.version++;
        return this;
    }

    constructor(public bakedVertices: Float32Array, public bakedIndices: Uint32Array, min: number[], max: number[]) {
        super();
        this.type = "BakedGeometry";
        this.boundingBox = new Box3(new Vector3(...min), new Vector3(...max));
        this.boundingSphere = new Sphere().setFromBox(this.boundingBox);
    }
    get vertexCount(): number { return this.bakedVertices.length / 16; }
    get indexCount(): number { return this.bakedIndices.length; }

    /** Splits the interleaved data into separate attributes (position, normal, uv, uv1, optional tangent and linear RGBA color) the first time one is requested. */
    materialize(): void {
        if (this.materialized) return;
        this.materialized = true;
        Object.assign(this.attributes, unpackVertexAttributes(this.bakedVertices, this.bakedColors));
        this.index = new BufferAttribute(this.bakedIndices, 1);
    }
    /** Takes the vertex data and bounds of `other` (asset hot reload): this geometry object stays valid for every mesh that uses it, and the renderer uploads the new data. */
    replaceWith(other: BakedGeometry): void {
        this.bakedVertices = other.bakedVertices;
        this.bakedIndices = other.bakedIndices;
        this.bakedColors = other.bakedColors; this.influences = other.influences;
        this.boundingBox = other.boundingBox!.clone();
        this.boundingSphere = other.boundingSphere!.clone();
        this.attributes = {};
        this.index = null;
        this.materialized = false;
        this.version++;
    }
    getAttribute(name: string): BufferAttribute | undefined { this.materialize(); return this.attributes[name]; }
    hasAttribute(name: string): boolean { this.materialize(); return name in this.attributes; }
    computeBoundingBox(): Box3 { return this.boundingBox!; }
    computeBoundingSphere(): Sphere { return this.boundingSphere!; }
    clone(): BufferGeometry {
        const g = new BakedGeometry(this.bakedVertices, this.bakedIndices, this.boundingBox!.min.toArray(), this.boundingBox!.max.toArray());
        g.name = this.name;
        g.bakedColors = this.bakedColors; g.influences = this.influences;
        return g;
    }
}

/** What GLTFLoader returns (Three.js-compatible subset). */
export interface GLTF {
    scene: Group;
    scenes: Group[];
    /** Findings of the import validation (scale, PBR values, missing textures), also written to the log. */
    validation: BakedHeader["report"]["findings"];
    userData: Record<string, unknown>;
    /** The node hierarchy, present when the file has skins, animations or morph targets. */
    skeleton: Skeleton | null;
    /** Animation clips of the file (also reachable by name through `animator.play(name)`). */
    animations: AnimationClip[];
    /** Drives the skinned and morphed meshes of `scene`. Call `animator.update(dt)` every frame. */
    animator: Animator | null;
    /** Builds another copy of the scene with its own animator (several characters from one file). */
    instantiate(): { scene: Group; animator: Animator | null };
}

function readBaked(buffer: ArrayBuffer): { header: BakedHeader; blob: ArrayBuffer; blobOffset: number } {
    const view = new DataView(buffer);
    const magic = String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3));
    if (magic !== "NBK1") throw new NovaError("NV-ASSET-0003", "not a baked asset (bad magic)");
    const jsonBytes = view.getUint32(4, true), blobOffset = view.getUint32(8, true);
    const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 12, jsonBytes))) as BakedHeader;
    if (header.version !== 2) throw new NovaError("NV-ASSET-0003", `baked asset version ${header.version} is not supported`);
    return { header, blob: buffer, blobOffset };
}

/** Loads glTF 2.0 files (`.gltf` and `.glb`). Paths are relative to the project directory.
 * Sparse overrides apply to zero or interleaved base values before remapping. All paired JOINTS_n and
 * WEIGHTS_n sets feed {@link BakedGeometry.bakedSkin}. Invalid indices and missing pairs fail during cooking. */
export class GLTFLoader {
    /** Uniform scale applied while cooking (cooked meshes are in meters; 1 keeps the file's units). */
    scale = 1;
    /** Block-compress the textures (BC7 colour and data, BC5 normals, BC4 occlusion; images of at least 256 x 256 texels with sides that are multiples of 4). `false` keeps rgba8 with mips, for example when you blend or read `texture.data` on the CPU. nova.json `assets.compressTextures: false` turns it off for the whole project. */
    compress = true;

    async loadAsync(url: string): Promise<GLTF> {
        return this.parse(url);
    }
    load(url: string, onLoad?: (gltf: GLTF) => void, _onProgress?: unknown, onError?: (error: unknown) => void): void {
        try {
            const gltf = this.parse(url);
            onLoad?.(gltf);
        } catch (e) {
            if (onError) onError(e);
            else throw e;
        }
    }

    private parse(url: string, dependencies?: string[]): GLTF {
        const bakedPath = native.assetCook(url, this.scale, this.compress);
        const { header, blob, blobOffset } = readBaked(native.fsRead(bakedPath));

        const textures = header.textures.map((t) => {
            const tex = new Texture(new Uint8Array(blob, blobOffset + t.offset, t.size), t.width, t.height, t.format ?? "rgba8");
            tex.name = t.name;
            tex.mipLevels = t.mips;
            tex.colorSpace = t.srgb ? "srgb" : "linear";
            tex.wrapS = t.wrapS; tex.wrapT = t.wrapT; tex.magFilter = t.magFilter;
            tex.minFilter = t.minFilter ?? "linear"; tex.mipFilter = t.mipFilter ?? "linear";
            tex.generateMipmaps = false;
            tex.source = url;
            tex.needsUpdate = true;
            return tex;
        });
        const withTransform = (slot: BakedSlot | undefined): Texture | null => {
            if (!slot) return null;
            const base = textures[slot.texture];
            const [sx, sy, ox, oy] = slot.uv;
            if (sx === 1 && sy === 1 && ox === 0 && oy === 0 && !slot.rotation && slot.texCoord === 0) return base;
            const t = base.clone();
            t.repeat = [sx, sy]; t.offset = [ox, oy]; t.channel = slot.texCoord;
            if (slot.rotation) t.rotation = slot.rotation;
            return t;
        };
        const materials: Material[] = header.materials.map((m) => {
            let mat: Material;
            if (m.unlit) {
                mat = new MeshBasicMaterial({ map: withTransform(m.textures.baseColor) });
                (mat as MeshBasicMaterial).color.setRGB(m.baseColor[0], m.baseColor[1], m.baseColor[2]);
            } else {
                const layered = m.coatWeight > 0 || !!(m.transmission || m.volume || m.sheen || m.specular || m.anisotropy || m.iridescence || m.dispersion !== undefined ||
                    m.textures.coat || m.textures.coatRoughness || m.textures.coatNormal || m.textures.thickness || m.textures.iridescenceThickness || m.textures.specularColor);
                const std = layered ? new MeshPhysicalMaterial() : new MeshStandardMaterial();
                std.color.setRGB(m.baseColor[0], m.baseColor[1], m.baseColor[2]);
                std.roughness = m.roughness;
                std.metalness = m.metallic;
                std.emissive.setRGB(m.emissive[0], m.emissive[1], m.emissive[2]);
                std.emissiveIntensity = m.emissiveStrength;
                std.normalScale.set(m.normalScale, m.normalScale);
                std.aoMapIntensity = m.occlusionStrength;
                std.map = withTransform(m.textures.baseColor);
                const mr = withTransform(m.textures.metalRough);
                std.roughnessMap = mr; std.metalnessMap = mr;
                std.normalMap = withTransform(m.textures.normal);
                std.aoMap = withTransform(m.textures.occlusion);
                std.emissiveMap = withTransform(m.textures.emissive);
                if (std instanceof MeshPhysicalMaterial) {
                    std.clearcoat = m.coatWeight; std.clearcoatRoughness = m.coatRoughness; std.ior = m.ior;
                    if (m.transmission) std.transmission = m.transmission.factor;
                    if (m.dispersion !== undefined) std.dispersion = m.dispersion;
                    std.clearcoatMap = withTransform(m.textures.coat);
                    std.clearcoatNormalMap = withTransform(m.textures.coatNormal);
                    std.clearcoatNormalScale = m.coatNormalScale ?? 1;
                    std.clearcoatRoughnessMap = withTransform(m.textures.coatRoughness);
                    std.transmissionMap = withTransform(m.textures.transmission);
                    std.thicknessMap = withTransform(m.textures.thickness);
                    std.iridescenceMap = withTransform(m.textures.iridescence);
                    std.iridescenceThicknessMap = withTransform(m.textures.iridescenceThickness);
                    std.specularIntensityMap = withTransform(m.textures.specular);
                    std.specularColorMap = withTransform(m.textures.specularColor);
                    std.sheenColorMap = withTransform(m.textures.sheenColor);
                    std.sheenRoughnessMap = withTransform(m.textures.sheenRoughness);
                    std.anisotropyMap = withTransform(m.textures.anisotropy);
                    if (m.volume) {
                        std.thickness = m.volume.thickness;
                        std.attenuationDistance = m.volume.attenuationDistance > 0 ? m.volume.attenuationDistance : Infinity;
                        std.attenuationColor.setRGB(...m.volume.attenuationColor);
                    }
                    if (m.sheen) {   // glTF sheen has no weight: present means 1 (like Three.js GLTFLoader)
                        std.sheen = 1;
                        std.sheenColor.setRGB(...m.sheen.color);
                        std.sheenRoughness = m.sheen.roughness;
                    }
                    if (m.specular) {
                        std.specularIntensity = m.specular.factor;
                        std.specularColor.setRGB(...m.specular.color);
                    }
                    if (m.anisotropy) { std.anisotropy = m.anisotropy.strength; std.anisotropyRotation = m.anisotropy.rotation; }
                    if (m.iridescence) {
                        std.iridescence = m.iridescence.factor;
                        std.iridescenceIOR = m.iridescence.ior;
                        std.iridescenceThicknessRange = [m.iridescence.thicknessMin, m.iridescence.thicknessMax];
                    }
                }
                mat = std;
            }
            mat.name = m.name;
            mat.opacity = m.baseColor[3];
            if (m.alphaMode === "BLEND") mat.transparent = true;
            if (m.alphaMode === "MASK") mat.alphaTest = m.alphaCutoff;
            if (m.doubleSided) mat.side = DoubleSide;
            return mat;
        });
        const fallback = new MeshStandardMaterial({ color: 0xffffff, roughness: 1, metalness: 1 });

        // One geometry per primitive; every node that uses the mesh shares it (instances).
        const colored = new Map<Material, Material>();
        const primitives = header.meshes.map((mesh) =>
            mesh.primitives.map((p, pi) => {
                const geometry = new BakedGeometry(
                    new Float32Array(blob, blobOffset + p.vertexOffset, p.vertexCount * 16),
                    new Uint32Array(blob, blobOffset + p.indexOffset, p.indexCount), p.min, p.max,
                );
                geometry.name = mesh.name;
                let material = p.material >= 0 ? materials[p.material] : fallback;
                if (p.skinned) {
                    const offset = p.skinOffset, count = p.influenceCount;
                    if (offset === undefined || !Number.isSafeInteger(offset) || offset < 0 || offset % 4 ||
                        count === undefined || !Number.isSafeInteger(count) || count < p.vertexCount ||
                        blobOffset + offset + (p.vertexCount + 1 + 2*count)*4 > blob.byteLength)
                        throw new NovaError("NV-ASSET-0003", "invalid skin buffer range");
                    geometry.bindInfluences(new Uint32Array(blob, blobOffset + offset, p.vertexCount + 1 + 2*count), false);
                }
                if (p.vertexColors) {
                    geometry.bakedColors = true;
                    let variant = colored.get(material);
                    if (!variant) {
                        variant = material.clone(); variant.vertexColors = true;
                        // VEC3 was padded with alpha 1 at import. OPAQUE must ignore COLOR_0.a.
                        variant.vertexAlpha = material.transparent || material.alphaTest > 0;
                        colored.set(material, variant);
                    }
                    material = variant;
                }
                return { geometry, material, name: mesh.primitives.length > 1 ? `${mesh.name}_${pi}` : mesh.name };
            }),
        );

        // Skeleton, clips and skins (only when the file animates or deforms something).
        const hasMorph = header.meshes.some((m) => m.primitives.some((p) => (p.morphCount ?? 0) > 0));
        let skeleton: Skeleton | null = null;
        const clips: AnimationClip[] = [];
        const skins: Skin[] = [];
        if ((header.animations?.length ?? 0) > 0 || (header.skins?.length ?? 0) > 0 || hasMorph) {
            const rest: number[] = [];
            const tmpP = new Vector3(), tmpQ = new Quaternion(), tmpS = new Vector3();
            for (const n of header.nodes) {
                if (n.matrix) {
                    new Matrix4().fromArray(n.matrix).decompose(tmpP, tmpQ, tmpS);
                    rest.push(tmpP.x, tmpP.y, tmpP.z, tmpQ.x, tmpQ.y, tmpQ.z, tmpQ.w, tmpS.x, tmpS.y, tmpS.z);
                } else {
                    const t = n.translation ?? [0, 0, 0], r = n.rotation ?? [0, 0, 0, 1], sc = n.scale ?? [1, 1, 1];
                    rest.push(t[0], t[1], t[2], r[0], r[1], r[2], r[3], sc[0], sc[1], sc[2]);
                }
            }
            skeleton = new Skeleton(header.nodes.map((n, i) => n.name || `node${i}`), header.nodes.map((n) => n.parent), rest);
            for (const a of header.animations ?? []) {
                const channels = a.channels.map((c) => ({
                    node: c.node, path: c.path, step: c.interpolation === "step",
                    times: Array.from(new Float32Array(blob, blobOffset + c.timesOffset, c.keys)),
                    values: Array.from(new Float32Array(blob, blobOffset + c.valuesOffset, c.keys * c.components)),
                }));
                clips.push(new AnimationClip(skeleton, a.name, a.duration, channels));
            }
            for (const sk of header.skins ?? []) {
                skins.push(new Skin(skeleton, sk.joints, new Float32Array(blob.slice(blobOffset + sk.inverseBindOffset, blobOffset + sk.inverseBindOffset + sk.joints.length * 64))));
            }
        }
        const morphOf = (meshIndex: number, p: BakedPrimitive, nodeIndex: number): MorphData | null => {
            if (!p.morphCount) return null;
            return {
                deltas: new Float32Array(blob, blobOffset + p.morphOffset!, p.morphCount * p.vertexCount * 8), count: p.morphCount,
                weights: header.meshes[meshIndex].weights ?? [], node: nodeIndex,
            };
        };

        const build = (): { scene: Group; scenes: Group[]; animator: Animator | null } => {
        const animator = skeleton ? new Animator(skeleton, clips) : null;
        const skinnedMeshes: SkinnedMesh[] = [];
        // Hierarchy.
        const objects: Object3D[] = header.nodes.map((n, nodeIndex) => {
            const o = new Group();
            o.name = n.name;
            if (n.matrix) {
                new Matrix4().fromArray(n.matrix).decompose(o.position, o.quaternion, o.scale);
            } else {
                if (n.translation) o.position.fromArray(n.translation);
                if (n.rotation) o.quaternion.fromArray(n.rotation);
                if (n.scale) o.scale.fromArray(n.scale);
            }
            if (n.mesh >= 0) {
                primitives[n.mesh].forEach((prim, pi) => {
                    const bp = header.meshes[n.mesh].primitives[pi];
                    const skin = n.skin !== undefined && bp.skinned ? skins[n.skin] ?? null : null;
                    if (animator && (skin || bp.morphCount)) {
                        const g = new DeformedGeometry(prim.geometry, morphOf(n.mesh, bp, nodeIndex), skin ? 0.35 : 0.15);
                        const m = new SkinnedMesh(g, prim.material, animator, skin);
                        m.name = prim.name;
                        if (skin) skinnedMeshes.push(m); else o.add(m);   // skinned vertices are in model space: the mesh node's own transform is ignored
                        return;
                    }
                    const m = new Mesh(prim.geometry, prim.material);
                    m.name = prim.name;
                    o.add(m);
                });
            }
            if (n.light !== undefined && n.light >= 0) {
                const l = header.lights[n.light];
                const color = l.color ? ((Math.round(l.color[0] * 255) << 16) | (Math.round(l.color[1] * 255) << 8) | Math.round(l.color[2] * 255)) : 0xffffff;
                const intensity = l.intensity ?? 1;
                const light = l.type === "directional" ? new DirectionalLight(color, intensity)
                    : l.type === "spot" ? new SpotLight(color, intensity, l.range ?? 0, l.spot?.outerConeAngle ?? Math.PI / 4, 0)
                    : new PointLight(color, intensity, l.range ?? 0);
                o.add(light);
            }
            return o;
        });
        header.nodes.forEach((n, i) => {
            if (n.parent >= 0) objects[n.parent].add(objects[i]);
        });
        const scenes = header.scenes.map((s) => {
            const g = new Group();
            for (const i of s.nodes) g.add(objects[i]);
            return g;
        });
        if (scenes.length === 0) scenes.push(new Group().add(...objects.filter((_, i) => header.nodes[i].parent < 0)));
        const root = scenes[header.scene] ?? scenes[0];
        for (const m of skinnedMeshes) root.add(m);
        return { scene: root, scenes, animator };
        };

        for (const f of header.report.findings) {
            console.warn(`[NV-ASSET-0004] ${header.source} [${f.code}] ${f.where}: ${f.message}`);
        }
        const first = build();
        const result: GLTF = {
            scene: first.scene, scenes: first.scenes, validation: header.report.findings, userData: { source: header.source, triangles: header.report.triangles },
            skeleton, animations: clips, animator: first.animator, instantiate: () => { const b = build(); return { scene: b.scene, animator: b.animator }; },
        };
        const files = externalFiles(url, header.externalUris ?? []);
        if (dependencies) dependencies.push(...files);
        else {
            const scale = this.scale, compress = this.compress;
            const updateFiles = trackAsset("model", url, files, result, (gltf) => {
                const loader = new GLTFLoader();
                loader.scale = scale;
                loader.compress = compress;
                const next: string[] = [];
                reloadModel(gltf, loader.parse(url, next));
                updateFiles(next);
            });
        }
        return result;
    }
}

// The cooker already parsed the container. Resolve URI paths relative to the model, not the working directory.
function externalFiles(url: string, uris: readonly string[]): string[] {
    const path = url.replace(/\\/g, "/"), dir = path.slice(0, path.lastIndexOf("/") + 1);
    return uris.map(uri => {
        let decoded: string;
        try { decoded = decodeURIComponent(uri); } catch { decoded = uri; }
        const parts: string[] = [];
        for (const segment of (dir + decoded.replace(/\\/g, "/")).split("/")) {
            if (!segment || segment === ".") continue;
            if (segment === ".." && parts.length && parts[parts.length - 1] !== "..") parts.pop();
            else parts.push(segment);
        }
        return parts.join("/");
    });
}

const hasSkinnedMesh = (root: Object3D): boolean => {
    let found = false;
    root.traverse((o) => { if (o instanceof SkinnedMesh) found = true; });
    return found;
};
const structureOf = (root: Object3D): string => {
    const out: string[] = [];
    const walk = (o: Object3D): void => { out.push(`${o.constructor.name}:${o.name}:${o.children.length}`); o.children.forEach(walk); };
    walk(root);
    return out.join("|");
};

/**
 * Moves the content of a freshly loaded model into the model the game holds (asset hot reload). When the node tree has the same shape (names, meshes, order) the
 * existing `Mesh`, `BakedGeometry` and `Material` objects are updated in place, so references to them stay valid; otherwise (nodes added or removed, skinned
 * meshes) the children of the scene `Group` are replaced, and the `Group` itself, with its place in your scene and your changes to its transform, stays.
 * `animator`, `skeleton` and `animations` are new objects after a reload: read them again from the `GLTF` (or from `onAssetReload`).
 */
function reloadModel(old: GLTF, fresh: GLTF): void {
    const same = !hasSkinnedMesh(old.scene) && !hasSkinnedMesh(fresh.scene) && structureOf(old.scene) === structureOf(fresh.scene);
    const keepScene = same ? old.scene : null;
    if (keepScene) {
        const a: Object3D[] = [], b: Object3D[] = [];
        old.scene.traverse((o) => a.push(o));
        fresh.scene.traverse((o) => b.push(o));
        const updated = new Map<Material, Material>();
        a.forEach((o, i) => {
            const f = b[i]!;
            if (i > 0) {   // the root keeps what the game did to it; the nodes below follow the file
                o.position.copy(f.position);
                o.quaternion.copy(f.quaternion);
                o.scale.copy(f.scale);
            }
            if (o instanceof Mesh && f instanceof Mesh) {
                if (o.geometry instanceof BakedGeometry && f.geometry instanceof BakedGeometry) o.geometry.replaceWith(f.geometry);
                else o.geometry = f.geometry;
                // A shared material may split into colored and uncolored variants on reload.
                const prior = updated.get(o.material);
                if (o.material.constructor !== f.material.constructor || (prior && prior !== f.material)) o.material = f.material;
                else if (!prior) {
                    updated.set(o.material, f.material);
                    copyMaterialInto(o.material, f.material);
                }
            }
        });
    }
    fresh.scenes.forEach((s, i) => {
        const target = old.scenes[i];
        if (!target) { old.scenes.push(s); return; }
        if (target === keepScene) return;
        target.clear();
        target.add(...[...s.children]);
    });
    old.scenes.length = Math.max(fresh.scenes.length, 1);
    old.validation = fresh.validation;
    old.userData = fresh.userData;
    old.skeleton = fresh.skeleton;
    old.animations = fresh.animations;
    old.animator = fresh.animator;
    old.instantiate = fresh.instantiate;
}

/** Quaternion helper re-exported for loaders of other formats. */
export { Quaternion };
