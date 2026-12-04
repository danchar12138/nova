// GLTFLoader: loads a .gltf/.glb through the asset cooker (the model is baked once into .nova/cache and cached by
// content hash), then builds Three.js-style objects whose vertex and texture data point straight into the baked file.
import { native } from "nova-native";
import { Box3, Matrix4, Quaternion, Sphere, Vector3 } from "../math";
import { BufferAttribute, BufferGeometry } from "../scene/geometry";
import {
    DoubleSide, Material, MeshBasicMaterial, MeshPhysicalMaterial, MeshStandardMaterial,
} from "../scene/material";
import { Mesh } from "../scene/mesh";
import { Group, Object3D } from "../scene/object3d";
import { DirectionalLight, PointLight, SpotLight } from "../scene/light";
import { Texture } from "../scene/texture";
import { NovaError } from "../errors";

// ---- baked file --------------------------------------------------------------------------------------------------------

interface BakedPrimitive {
    vertexCount: number; indexCount: number; vertexOffset: number; indexOffset: number; material: number;
    min: [number, number, number]; max: [number, number, number];
}
interface BakedSlot { texture: number; texCoord: number; uv: [number, number, number, number] }
interface BakedMaterial {
    name: string; baseColor: [number, number, number, number]; metallic: number; roughness: number; emissive: [number, number, number];
    emissiveStrength: number; alphaMode: "OPAQUE" | "MASK" | "BLEND"; alphaCutoff: number; doubleSided: boolean; normalScale: number;
    occlusionStrength: number; ior: number; unlit: boolean; coatWeight: number; coatRoughness: number;
    textures: { baseColor?: BakedSlot; metalRough?: BakedSlot; normal?: BakedSlot; occlusion?: BakedSlot; emissive?: BakedSlot };
}
interface BakedTexture {
    name: string; width: number; height: number; mips: number; srgb: boolean; offset: number; size: number;
    wrapS: "repeat" | "clamp" | "mirror"; wrapT: "repeat" | "clamp" | "mirror"; magFilter: "nearest" | "linear";
}
interface BakedNode {
    name: string; parent: number; mesh: number; matrix?: number[]; translation?: number[]; rotation?: number[]; scale?: number[]; light?: number;
}
interface BakedHeader {
    version: number; source: string;
    meshes: Array<{ name: string; primitives: BakedPrimitive[] }>;
    materials: BakedMaterial[]; textures: BakedTexture[]; nodes: BakedNode[]; scenes: Array<{ nodes: number[] }>; scene: number;
    lights: Array<{ type: string; color?: number[]; intensity?: number; range?: number; spot?: { innerConeAngle?: number; outerConeAngle?: number } }>;
    report: { vertices: number; triangles: number; findings: Array<{ severity: string; code: string; where: string; message: string }>; min: number[]; max: number[] };
}

/** A geometry whose interleaved vertex data (64 bytes per vertex) and indices come straight from a baked file. */
export class BakedGeometry extends BufferGeometry {
    readonly isBakedGeometry = true;
    private materialized = false;

    constructor(readonly bakedVertices: Float32Array, readonly bakedIndices: Uint32Array, min: number[], max: number[]) {
        super();
        this.type = "BakedGeometry";
        this.boundingBox = new Box3(new Vector3(...min), new Vector3(...max));
        this.boundingSphere = new Sphere().setFromBox(this.boundingBox);
    }
    get vertexCount(): number { return this.bakedVertices.length / 16; }
    get indexCount(): number { return this.bakedIndices.length; }

    /** Splits the interleaved data into separate attributes (position, normal, uv, tangent, uv1) the first time one is requested. */
    materialize(): void {
        if (this.materialized) return;
        this.materialized = true;
        const n = this.vertexCount, v = this.bakedVertices;
        const pos = new Float32Array(n * 3), nrm = new Float32Array(n * 3), uv = new Float32Array(n * 2), tan = new Float32Array(n * 4), uv1 = new Float32Array(n * 2);
        for (let i = 0; i < n; i++) {
            const o = i * 16;
            pos.set(v.subarray(o, o + 3), i * 3);
            nrm.set(v.subarray(o + 3, o + 6), i * 3);
            uv.set(v.subarray(o + 6, o + 8), i * 2);
            tan.set(v.subarray(o + 8, o + 12), i * 4);
            uv1.set(v.subarray(o + 12, o + 14), i * 2);
        }
        this.attributes.position = new BufferAttribute(pos, 3);
        this.attributes.normal = new BufferAttribute(nrm, 3);
        this.attributes.uv = new BufferAttribute(uv, 2);
        this.attributes.tangent = new BufferAttribute(tan, 4);
        this.attributes.uv1 = new BufferAttribute(uv1, 2);
        this.index = new BufferAttribute(this.bakedIndices, 1);
    }
    getAttribute(name: string): BufferAttribute | undefined { this.materialize(); return this.attributes[name]; }
    hasAttribute(name: string): boolean { this.materialize(); return name in this.attributes; }
    computeBoundingBox(): Box3 { return this.boundingBox!; }
    computeBoundingSphere(): Sphere { return this.boundingSphere!; }
    clone(): BufferGeometry {
        const g = new BakedGeometry(this.bakedVertices, this.bakedIndices, this.boundingBox!.min.toArray(), this.boundingBox!.max.toArray());
        g.name = this.name;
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
}

function readBaked(buffer: ArrayBuffer): { header: BakedHeader; blob: ArrayBuffer; blobOffset: number } {
    const view = new DataView(buffer);
    const magic = String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3));
    if (magic !== "NBK1") throw new NovaError("NV-ASSET-0003", "not a baked asset (bad magic)");
    const jsonBytes = view.getUint32(4, true), blobOffset = view.getUint32(8, true);
    const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 12, jsonBytes))) as BakedHeader;
    if (header.version !== 1) throw new NovaError("NV-ASSET-0003", `baked asset version ${header.version} is not supported`);
    return { header, blob: buffer, blobOffset };
}

/** Loads glTF 2.0 files (`.gltf` and `.glb`). Paths are relative to the project directory. */
export class GLTFLoader {
    /** Uniform scale applied while cooking (cooked meshes are in meters; 1 keeps the file's units). */
    scale = 1;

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

    private parse(url: string): GLTF {
        const bakedPath = native.assetCook(url, this.scale);
        const { header, blob, blobOffset } = readBaked(native.fsRead(bakedPath));

        const textures = header.textures.map((t) => {
            const tex = new Texture(new Uint8Array(blob, blobOffset + t.offset, t.size), t.width, t.height, "rgba8");
            tex.name = t.name;
            tex.mipLevels = t.mips;
            tex.colorSpace = t.srgb ? "srgb" : "linear";
            tex.wrapS = t.wrapS; tex.wrapT = t.wrapT; tex.magFilter = t.magFilter;
            tex.source = url;
            tex.needsUpdate = true;
            return tex;
        });
        const withTransform = (slot: BakedSlot | undefined): Texture | null => {
            if (!slot) return null;
            const base = textures[slot.texture];
            const [sx, sy, ox, oy] = slot.uv;
            if (sx === 1 && sy === 1 && ox === 0 && oy === 0) return base;
            const t = base.clone();
            t.repeat = [sx, sy]; t.offset = [ox, oy];
            return t;
        };
        const materials: Material[] = header.materials.map((m) => {
            let mat: Material;
            if (m.unlit) {
                mat = new MeshBasicMaterial({ map: withTransform(m.textures.baseColor) });
                (mat as MeshBasicMaterial).color.setRGB(m.baseColor[0], m.baseColor[1], m.baseColor[2]);
            } else {
                const std = m.coatWeight > 0 ? new MeshPhysicalMaterial() : new MeshStandardMaterial();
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
                if (std instanceof MeshPhysicalMaterial) { std.clearcoat = m.coatWeight; std.clearcoatRoughness = m.coatRoughness; std.ior = m.ior; }
                mat = std;
            }
            mat.name = m.name;
            mat.opacity = m.baseColor[3];
            if (m.alphaMode === "BLEND") mat.transparent = true;
            if (m.alphaMode === "MASK") mat.alphaTest = m.alphaCutoff;
            if (m.doubleSided) mat.side = DoubleSide;
            return mat;
        });
        const fallback = new MeshStandardMaterial({ color: 0xcccccc, roughness: 1, metalness: 0 });

        // One geometry per primitive; every node that uses the mesh shares it (instances).
        const primitives = header.meshes.map((mesh) =>
            mesh.primitives.map((p, pi) => {
                const geometry = new BakedGeometry(
                    new Float32Array(blob, blobOffset + p.vertexOffset, p.vertexCount * 16),
                    new Uint32Array(blob, blobOffset + p.indexOffset, p.indexCount), p.min, p.max,
                );
                geometry.name = mesh.name;
                return { geometry, material: p.material >= 0 ? materials[p.material] : fallback, name: mesh.primitives.length > 1 ? `${mesh.name}_${pi}` : mesh.name };
            }),
        );

        // Hierarchy.
        const objects: Object3D[] = header.nodes.map((n) => {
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
                for (const prim of primitives[n.mesh]) {
                    const m = new Mesh(prim.geometry, prim.material);
                    m.name = prim.name;
                    o.add(m);
                }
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
        for (const f of header.report.findings) {
            console.warn(`[NV-ASSET-0004] ${header.source} [${f.code}] ${f.where}: ${f.message}`);
        }
        if (scenes.length === 0) scenes.push(new Group().add(...objects.filter((_, i) => header.nodes[i].parent < 0)));
        return { scene: scenes[header.scene] ?? scenes[0], scenes, validation: header.report.findings, userData: { source: header.source, triangles: header.report.triangles } };
    }
}

/** Quaternion helper re-exported for loaders of other formats. */
export { Quaternion };
