// GPU scene: turns scene-graph objects into the bindless buffers the built-in shaders read (lib/shaders/nova/common.slang).
// Sizes of the packed structs are asserted against the shader layout; change both together.
import {
    BufferUsage, GpuBuffer, GpuSampler, GpuTexture, TextureUsage, createBuffer, createSampler, createTexture, rayTracingSupported,
} from "../gpu";
import { Matrix4 } from "../math";
import type { BufferGeometry } from "../scene/geometry";
import {
    Material, MeshBasicMaterial, MeshPhysicalMaterial, MeshStandardMaterial, OpenPBRMaterial, DoubleSide, BackSide,
} from "../scene/material";
import type { Mesh } from "../scene/mesh";
import type { Texture } from "../scene/texture";

export const FRAME_DATA_FLOATS = 120;
export const INSTANCE_FLOATS = 56;
/** True for materials that need the forward pass because they refract the opaque scene (MeshPhysicalMaterial with transmission). */
export function isRefractive(material: Material): boolean {
    return material instanceof MeshPhysicalMaterial && material.transmission > 0;
}

export const MATERIAL_FLOATS = 64;
export const LIGHT_FLOATS = 32;
export const VERTEX_FLOATS = 16;
const INVALID = 0xffffffff;

export const TEX_BASE_COLOR = 0, TEX_METAL_ROUGH = 1, TEX_NORMAL = 2, TEX_OCCLUSION = 3, TEX_EMISSIVE = 4, TEX_COAT = 5;

/** GPU copy of a BufferGeometry. */
export interface GpuGeometry {
    vertices: GpuBuffer;
    indices: GpuBuffer;
    indexCount: number;
    vertexCount: number;
    version: number;
    /** True when a compute pass rewrites the vertices every frame (skinned / morphed meshes): the BLAS is refitted instead of built once. */
    deformed?: boolean;
}

/** Builds the 64-byte-per-vertex layout of common.slang and a uint32 index list. */
function packGeometry(g: BufferGeometry): { vertices: Float32Array; indices: Uint32Array } {
    const pos = g.getAttribute("position");
    if (!pos) throw new Error(`geometry '${g.name || g.type}' has no position attribute`);
    const n = pos.count;
    const nrm = g.getAttribute("normal"), uv0 = g.getAttribute("uv"), uv1 = g.getAttribute("uv1"), tan = g.getAttribute("tangent");
    const out = new Float32Array(n * VERTEX_FLOATS);
    for (let i = 0; i < n; i++) {
        const o = i * VERTEX_FLOATS;
        out[o] = pos.getX(i); out[o + 1] = pos.getY(i); out[o + 2] = pos.getZ(i);
        if (nrm) { out[o + 3] = nrm.getX(i); out[o + 4] = nrm.getY(i); out[o + 5] = nrm.getZ(i); }
        if (uv0) { out[o + 6] = uv0.array[i * 2]; out[o + 7] = uv0.array[i * 2 + 1]; }
        if (tan) {
            const t = tan.itemSize;
            out[o + 8] = tan.array[i * t]; out[o + 9] = tan.array[i * t + 1]; out[o + 10] = tan.array[i * t + 2];
            out[o + 11] = t === 4 ? tan.array[i * t + 3] : 1;
        }
        if (uv1) { out[o + 12] = uv1.array[i * 2]; out[o + 13] = uv1.array[i * 2 + 1]; }
    }
    let indices: Uint32Array;
    if (g.index) indices = g.index.array instanceof Uint32Array ? g.index.array : Uint32Array.from(g.index.array);
    else indices = Uint32Array.from({ length: n - (n % 3) }, (_, i) => i);
    return { vertices: out, indices };
}

/** Per-frame cache of GPU geometry, textures, samplers and materials. */
export class GpuSceneResources {
    private readonly geometries = new Map<number, GpuGeometry>();
    private readonly textures = new Map<number, { gpu: GpuTexture; version: number }>();
    private readonly samplers = new Map<string, GpuSampler>();
    private readonly materialIndex = new Map<number, number>();

    getGeometry(g: BufferGeometry): GpuGeometry {
        // Geometries deformed on the GPU (SkinnedMesh) own their vertex buffer.
        const own = (g as unknown as { gpuGeometry?: (r: GpuSceneResources) => GpuGeometry }).gpuGeometry;
        if (own) return own.call(g, this);
        let entry = this.geometries.get(g.id);
        if (entry && entry.version === g.version) return entry;
        const baked = g as unknown as { isBakedGeometry?: boolean; bakedVertices: Float32Array; bakedIndices: Uint32Array };
        const packed = baked.isBakedGeometry ? { vertices: baked.bakedVertices, indices: baked.bakedIndices } : packGeometry(g);
        entry?.vertices.dispose();
        entry?.indices.dispose();
        const accel = rayTracingSupported() ? BufferUsage.AccelInput : 0;
        const vertices = createBuffer({ size: Math.max(packed.vertices.byteLength, 16), usage: BufferUsage.Storage | BufferUsage.CopyDst | accel, name: `vertices ${g.type}#${g.id}` });
        const indices = createBuffer({ size: Math.max(packed.indices.byteLength, 16), usage: BufferUsage.Storage | BufferUsage.CopyDst | accel, name: `indices ${g.type}#${g.id}` });
        vertices.write(packed.vertices);
        indices.write(packed.indices);
        entry = { vertices, indices, indexCount: packed.indices.length, vertexCount: packed.vertices.length / VERTEX_FLOATS, version: g.version };
        this.geometries.set(g.id, entry);
        return entry;
    }

    getSampler(t: Texture): GpuSampler {
        const address = t.wrapS === "clamp" ? "clamp" : t.wrapS === "mirror" ? "mirror" : "repeat";
        const filter = t.magFilter === "nearest" ? "nearest" : "linear";
        const key = `${address}/${filter}/${t.anisotropy}`;
        let s = this.samplers.get(key);
        if (!s) {
            s = createSampler({ filter, address, maxAnisotropy: t.anisotropy, name: `sampler ${key}` });
            this.samplers.set(key, s);
        }
        return s;
    }

    /** Uploads (or refreshes) a Texture. Returns the GPU texture, or null when the texture has no data yet. */
    getTexture(t: Texture): GpuTexture | null {
        if (!t.data) return null;
        const existing = this.textures.get(t.id);
        if (existing && existing.version === t.version) return existing.gpu;
        existing?.gpu.dispose();
        const format = t.format === "rgba16f" ? "rgba16float" : t.format === "rgba32f" ? "rgba32float" : t.format === "r8" ? "r8unorm" : t.colorSpace === "srgb" ? "rgba8srgb" : "rgba8unorm";
        const bytesPerTexel = t.format === "rgba16f" ? 8 : t.format === "rgba32f" ? 16 : t.format === "r8" ? 1 : 4;
        const levels = t.mipLevels > 1 ? t.mipLevels : t.generateMipmaps && t.format === "rgba8" ? Math.floor(Math.log2(Math.max(t.width, t.height))) + 1 : 1;
        const gpu = createTexture({
            width: t.width, height: t.height, format, mipLevels: levels, usage: TextureUsage.Sampled | TextureUsage.CopyDst,
            name: t.name || t.source || `texture#${t.id}`,
        });
        let bytes = new Uint8Array(t.data.buffer, t.data.byteOffset, t.data.byteLength);
        if (t.mipLevels > 1) {
            let offset = 0, w = t.width, h = t.height;
            for (let level = 0; level < levels; level++) {
                const size = w * h * bytesPerTexel;
                gpu.write(bytes.subarray(offset, offset + size), { mip: level });
                offset += size;
                w = Math.max(1, w >> 1);
                h = Math.max(1, h >> 1);
            }
        } else {
            gpu.write(bytes, { mip: 0 });
            if (levels > 1) {
                let w = t.width, h = t.height;
                let src = bytes;
                for (let level = 1; level < levels; level++) {
                    const nw = Math.max(1, w >> 1), nh = Math.max(1, h >> 1);
                    const dst = new Uint8Array(nw * nh * 4);
                    for (let y = 0; y < nh; y++) {
                        for (let x = 0; x < nw; x++) {
                            const x0 = Math.min(w - 1, x * 2), x1 = Math.min(w - 1, x * 2 + 1), y0 = Math.min(h - 1, y * 2), y1 = Math.min(h - 1, y * 2 + 1);
                            for (let c = 0; c < 4; c++) {
                                dst[(y * nw + x) * 4 + c] = (src[(y0 * w + x0) * 4 + c] + src[(y0 * w + x1) * 4 + c] + src[(y1 * w + x0) * 4 + c] + src[(y1 * w + x1) * 4 + c] + 2) >> 2;
                            }
                        }
                    }
                    gpu.write(dst, { mip: level });
                    src = dst; w = nw; h = nh;
                }
            }
        }
        this.textures.set(t.id, { gpu, version: t.version });
        return gpu;
    }

    /** Packs a Material into `out` at `index`; returns false for materials the visibility pass does not handle. */
    packMaterial(material: Material, out: Float32Array, outU: Uint32Array, index: number): void {
        const f = index * MATERIAL_FLOATS;
        out.fill(0, f, f + MATERIAL_FLOATS);
        const slots = new Array<Texture | null>(6).fill(null);
        let base: [number, number, number, number] = [1, 1, 1, 1];
        let emission: [number, number, number] = [0, 0, 0];
        let roughness = 1, metalness = 0, normalScale = 1, occlusion = 1, coatWeight = 0, coatRoughness = 0, ior = 1.5, flags = 0;
        if (material instanceof MeshBasicMaterial) {
            base = [0, 0, 0, material.opacity];
            emission = [material.color.r, material.color.g, material.color.b];
            slots[TEX_BASE_COLOR] = material.map;
            flags |= 2;
        } else if (material instanceof MeshStandardMaterial) {
            base = [material.color.r, material.color.g, material.color.b, material.opacity];
            roughness = material.roughness; metalness = material.metalness;
            emission = [material.emissive.r * material.emissiveIntensity, material.emissive.g * material.emissiveIntensity, material.emissive.b * material.emissiveIntensity];
            normalScale = material.normalScale.x;
            occlusion = material.aoMap ? material.aoMapIntensity : 0;
            slots[TEX_BASE_COLOR] = material.map;
            slots[TEX_METAL_ROUGH] = material.roughnessMap ?? material.metalnessMap;
            slots[TEX_NORMAL] = material.normalMap;
            slots[TEX_OCCLUSION] = material.aoMap;
            slots[TEX_EMISSIVE] = material.emissiveMap;
            if (material instanceof MeshPhysicalMaterial) {
                coatWeight = material.clearcoat; coatRoughness = material.clearcoatRoughness; ior = material.ior;
                out[f + 56] = material.transmission; out[f + 57] = material.thickness;
                out[f + 58] = Number.isFinite(material.attenuationDistance) ? material.attenuationDistance : 0;
                out.set([material.attenuationColor.r, material.attenuationColor.g, material.attenuationColor.b, 0], f + 60);
            }
        } else if (material instanceof OpenPBRMaterial) {
            base = [material.baseColor.r * material.baseWeight, material.baseColor.g * material.baseWeight, material.baseColor.b * material.baseWeight, material.geometryOpacity];
            roughness = material.specularRoughness; metalness = material.baseMetalness; ior = material.specularIor;
            coatWeight = material.coatWeight; coatRoughness = material.coatRoughness;
            emission = [material.emissionColor.r * material.emissionLuminance, material.emissionColor.g * material.emissionLuminance, material.emissionColor.b * material.emissionLuminance];
            normalScale = material.normalScale;
            occlusion = material.occlusionMap ? 1 : 0;
            slots[TEX_BASE_COLOR] = material.baseColorMap;
            slots[TEX_METAL_ROUGH] = material.metalRoughnessMap;
            slots[TEX_NORMAL] = material.normalMap;
            slots[TEX_OCCLUSION] = material.occlusionMap;
            slots[TEX_EMISSIVE] = material.emissionMap;
        }
        if (material.transparent) flags |= 1;
        out.set(base, f);
        out.set([...emission, 0], f + 4);
        out[f + 8] = roughness; out[f + 9] = metalness; out[f + 10] = normalScale; out[f + 11] = occlusion;
        out[f + 12] = material.alphaTest; out[f + 13] = coatWeight; out[f + 14] = coatRoughness; out[f + 15] = ior;
        outU[f + 16] = flags;
        for (let slot = 0; slot < 6; slot++) {
            const tex = slots[slot];
            const gpu = tex ? this.getTexture(tex) : null;
            outU[f + 20 + slot] = gpu ? gpu.srvIndex : INVALID;
            outU[f + 26 + slot] = tex && gpu ? this.getSampler(tex).index : 0;
            const o = f + 32 + slot * 4;
            if (tex && gpu) {
                const c = Math.cos(tex.rotation), s = Math.sin(tex.rotation);
                // Rotation is not representable in the scale+offset transform; only axis-aligned UV transforms are supported in P4.
                void c; void s;
                out[o] = tex.repeat[0]; out[o + 1] = tex.repeat[1]; out[o + 2] = tex.offset[0]; out[o + 3] = tex.offset[1];
            } else {
                out[o] = 1; out[o + 1] = 1;
            }
        }
    }

    materialSlot(material: Material): number | undefined {
        return this.materialIndex.get(material.id);
    }
    setMaterialSlot(material: Material, index: number): void { this.materialIndex.set(material.id, index); }
    clearMaterialSlots(): void { this.materialIndex.clear(); }

    dispose(): void {
        for (const g of this.geometries.values()) { g.vertices.dispose(); g.indices.dispose(); }
        for (const t of this.textures.values()) t.gpu.dispose();
        for (const s of this.samplers.values()) s.dispose();
        this.geometries.clear(); this.textures.clear(); this.samplers.clear(); this.materialIndex.clear();
    }
}

/** Packs per-instance data for one mesh into `out`/`outU` at `index`. Called for every instance of every frame: plain loops, no allocation. */
export function packInstance(
    mesh: Mesh, world: Matrix4, prevWorld: ArrayLike<number>, sphere: { x: number; y: number; z: number; r: number }, geo: GpuGeometry, materialIndex: number,
    extraFlags: number, out: Float32Array, outU: Uint32Array, index: number,
): void {
    const f = index * INSTANCE_FLOATS;
    const e = world.elements;
    for (let i = 0; i < 16; i++) { out[f + i] = e[i]!; out[f + 16 + i] = prevWorld[i]!; }
    // Normal matrix: the inverse transpose of the upper-left 3x3 (stored as its inverse's rows, which is the same thing).
    const n11 = e[0]!, n21 = e[1]!, n31 = e[2]!, n12 = e[4]!, n22 = e[5]!, n32 = e[6]!, n13 = e[8]!, n23 = e[9]!, n33 = e[10]!;
    const t11 = n33 * n22 - n32 * n23, t12 = n32 * n13 - n33 * n12, t13 = n23 * n12 - n22 * n13;
    const det = n11 * t11 + n21 * t12 + n31 * t13;   // the world matrix of a scene object is affine: its sign is the one of the 4x4 determinant
    if (det === 0) {
        out[f + 32] = out[f + 33] = out[f + 34] = out[f + 36] = out[f + 37] = out[f + 38] = out[f + 40] = out[f + 41] = out[f + 42] = 0;
    } else {
        const d = 1 / det;
        out[f + 32] = t11 * d; out[f + 33] = (n31 * n23 - n33 * n21) * d; out[f + 34] = (n32 * n21 - n31 * n22) * d;
        out[f + 36] = t12 * d; out[f + 37] = (n33 * n11 - n31 * n13) * d; out[f + 38] = (n31 * n12 - n32 * n11) * d;
        out[f + 40] = t13 * d; out[f + 41] = (n21 * n13 - n23 * n11) * d; out[f + 42] = (n22 * n11 - n21 * n12) * d;
    }
    out[f + 35] = 0; out[f + 39] = 0; out[f + 43] = 0;
    out[f + 44] = sphere.x; out[f + 45] = sphere.y; out[f + 46] = sphere.z; out[f + 47] = sphere.r;
    outU[f + 48] = geo.vertices.srvIndex;
    outU[f + 49] = geo.indices.srvIndex;
    outU[f + 50] = materialIndex;
    outU[f + 51] = geo.indexCount;
    const material = mesh.material;
    outU[f + 52] = (material.side === DoubleSide ? 1 : 0) | (det < 0 ? 2 : 0) | (material.side === BackSide ? 4 : 0) | (mesh.receiveShadow ? 8 : 0) | extraFlags;
    outU[f + 53] = 0; outU[f + 54] = 0; outU[f + 55] = 0;
}
