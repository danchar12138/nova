// GPU scene: turns scene-graph objects into the bindless buffers the built-in shaders read (shaders/nova/common.slang).
// Sizes of the packed structs are asserted against the shader layout; change both together.
import {
    BufferUsage, ComputePipeline, createComputePipeline, GpuBuffer, GpuSampler, GpuTexture, TextureUsage, createBuffer, createSampler, createTexture, rayTracingSupported,
} from "../gpu";
import { time } from "../clock";
import { renderConfig } from "../app";
import type { BakedGeometry } from "../assets/gltf";
import { takeDirections, bc5Footprint, buildMipChainRgba8, buildNormalFootprint, cutoutOptions } from "../assets/mips";
import { NovaError } from "../errors";
import { packFiniteHalf } from "../math/half";
import { Matrix4, type Sphere } from "../math";
import { packedChannels, packedWidths, attributeValue, collectEdits, geometryLayoutVersion, type BufferGeometry } from "../scene/geometry";
import {
    Material, MeshBasicMaterial, MeshPhysicalMaterial, MeshStandardMaterial, LeafMaterial, OpenPBRMaterial, SlangMaterial, DoubleSide, BackSide,
} from "../scene/material";
import { Mesh, InstancedMesh } from "../scene/mesh";
import type { Texture } from "../scene/texture";
import { isVirtualTexture, type VirtualTexture } from "../scene/virtualtexture";
import { rayPrograms } from "./material-defines";
import { VirtualTextureSystem } from "./vtex";

/** @internal A structured buffer of `stride`-byte elements that grows (with headroom) to hold `bytes`. */
export function growBuffer(current: GpuBuffer | null, bytes: number, name: string, stride: number): GpuBuffer {
    if (current && !current.disposed && current.size >= bytes) return current;
    current?.dispose();
    const elements = Math.max(4, Math.ceil((bytes * 1.5) / stride));
    return createBuffer({ size: elements * stride, stride, usage: BufferUsage.Storage | BufferUsage.CopyDst, name });
}

/**
 * Size in floats of the per-frame constants (FrameData in nova/common.slang).
 *
 * @example
 * const frame = new Float32Array(FRAME_DATA_FLOATS);   // FrameData of nova/common.slang
 */
export const FRAME_DATA_FLOATS = 120;
/**
 * Size in floats of one packed instance (InstanceData in nova/common.slang).
 *
 * @example
 * const instances = new Float32Array(meshCount * INSTANCE_FLOATS);
 */
export const INSTANCE_FLOATS = 56;
/**
 * True for materials that need the forward pass because they refract the opaque scene (MeshPhysicalMaterial with transmission).
 *
 * @example
 * isRefractive(new MeshPhysicalMaterial({ transmission: 1 }));   // true: glass needs the forward pass
 * isRefractive(new MeshStandardMaterial());                      // false
 */
export function isRefractive(material: Material): boolean {
    return (material instanceof MeshPhysicalMaterial && material.transmission > 0) || (material instanceof OpenPBRMaterial && material.transmissionWeight > 0);
}

/**
 * Size in floats of one packed material (MaterialData in nova/common.slang).
 *
 * @example
 * const materials = new Float32Array(materialCount * MATERIAL_FLOATS);
 */
export const MATERIAL_FLOATS = 136;
/** @internal Word offset of MaterialData.flags, shared with sparse renderer updates. */
export const MATERIAL_FLAGS = 16;
/** @internal Same primary filtering bit as kMatSpecularAA in nova.common. */
export const MATERIAL_SPECULAR_AA = 1 << 13;
const NORMAL_FILTER_MODES = 135;
/** @internal Bit read only during coverage resolve. */
export const MATERIAL_PER_SAMPLE = 1 << 11;
/**
 * Size in floats of one packed light (LightData in nova/common.slang).
 *
 * @example
 * const lights = new Float32Array(lightCount * LIGHT_FLOATS);
 */
export const LIGHT_FLOATS = 32;
/**
 * Size in floats of one packed vertex (Vertex in nova/common.slang).
 *
 * @example
 * const vertexBytes = vertexCount * VERTEX_FLOATS * 4;
 */
export const VERTEX_FLOATS = 16;
const INVALID = 0xffffffff;

/**
 * Texture slot numbers of a material (the order of its texture table); the table has 10 slots.
 *
 * @example
 * const table = new Array<number>(10).fill(0xffffffff);
 * table[TEX_BASE_COLOR] = baseColorHeapIndex;   // the other slots: TEX_METAL_ROUGH, TEX_NORMAL, TEX_OCCLUSION, TEX_EMISSIVE, TEX_COAT, TEX_TRANSMISSION, TEX_SHEEN_COLOR ...
 */
export const TEX_BASE_COLOR = 0, TEX_METAL_ROUGH = 1, TEX_NORMAL = 2, TEX_OCCLUSION = 3, TEX_EMISSIVE = 4, TEX_COAT = 5, TEX_HEIGHT = 6, TEX_DETAIL_NORMAL = 7, TEX_TRANSMISSION = 8, TEX_SHEEN_COLOR = 9;
const TEX_SLOTS = 10;
const SHADING_MODELS: Record<string, number> = { standard: 0, skin: 1, hair: 2, eye: 3, cloth: 4 };

/** GPU copy of a BufferGeometry. */
export interface GpuGeometry {
    /** @internal Position-only acceleration stream. Regular packed shading vertices have stride 64. */
    rayPositionStride?: 12;
    vertices: GpuBuffer;
    indices: GpuBuffer;
    indexCount: number;
    vertexCount: number;
    version: number;
    /** Revision of in-place CPU position patches or changed GPU skin/morph inputs. The first CPU patch
     * enables ray structure updates. A new index stream or new GPU allocation starts a new key. */
    positionRevision?: number;
    /** Conservative local culling sphere of the current pose in this view, including signed morph ranges,
     * normalized joint blends and the geometry inflation. Excludes custom vertex shader displacement.
     * See {@link DeformedGeometry.readPose} for the actual vertex surface. */
    poseBounds?: Sphere;
    /** True when a compute pass rewrites the vertices every frame (skinned / morphed meshes): the BLAS is refitted instead of built once. */
    deformed?: boolean;
    /** Last skin update in this view. A ray pass that skipped a pose compares against its own consumed stamp. */
    skinStamp?: number;
    /** Previous object positions (float4 per vertex) for GPU deformation or tracked CPU edits.
     * Absent before the first position change and after topology changes. See {@link GpuGeometryCache.commitMotion}. */
    prevVertices?: GpuBuffer;
    /** Shared offsets, joint indices and float32 weights. See {@link BufferGeometry.setSkin}. */
    skinInputs?: GpuBuffer;
}

function vertexChannels(g: BufferGeometry) {
    return packedChannels.map(name => g.getAttribute(name));
}

function packIndices(g: BufferGeometry, ranges: Range[] = [{ start: 0, end: g.indexCount }]): Uint32Array {
    const fail = (why: string): never => { throw new NovaError("NV-GEOMETRY-0001", `${g.name || g.type}: ${why}`); };
    const n = g.vertexCount;
    const idx = g.index;
    if (idx && (idx.itemSize !== 1 || idx.normalized)) fail("expected scalar non-normalized indices");
    if (!g.indexCount || g.indexCount % 3) fail("expected complete triangles");
    if (!idx) return Uint32Array.from({ length: n }, (_, i) => i);
    const direct = ranges.length === 1 && idx.array instanceof Uint32Array;
    const out = direct ? (idx.array as Uint32Array).subarray(ranges[0]!.start, ranges[0]!.end) : new Uint32Array(itemCount(ranges));
    let cursor = 0;
    for (const { start, end } of ranges) for (let i = start; i < end; i++) {
        const v = idx.array[i];
        if (!Number.isInteger(v) || v < 0 || v >= n) fail(`index ${i} references invalid vertex ${v} of ${n}`);
        if (!direct) out[cursor++] = v;
    }
    return out;
}

// Word offsets in nova.common. Color occupies two packed half pairs.
const fieldOffsets = { position: 0, normal: 3, uv: 6, tangent: 8, uv1: 12, color: 14 };
function fieldWords(field: VertexChannel): number { return field === "color" ? 2 : packedWidths[field]; }

/** Pack one field for an in-place patch or all fields for a new interleaved buffer. */
function packVertices(g: BufferGeometry, channels: ReturnType<typeof vertexChannels>, ranges: Range[] = [{ start: 0, end: g.vertexCount }], field?: VertexChannel): Float32Array {
    const [pos, nrm, uv0, uv1, tan, col] = channels;
    const fail = (why: string): never => { throw new NovaError("NV-GEOMETRY-0001", `${g.name || g.type}: ${why}`); };
    if (!pos || pos.itemSize !== 3 || pos.normalized || !pos.count) return fail("expected non-normalized XYZ position data");
    const n = pos.count;
    for (const [name, channel, size, max] of [["normal", nrm, 3, 3], ["uv", uv0, 2, 2], ["uv1", uv1, 2, 2],
        ["tangent", tan, 3, 4], ["color", col, 3, 4]] as const) {
        if (channel && (channel.count !== n || channel.itemSize < size || channel.itemSize > max))
            fail(`expected '${name}' with ${size === max ? size : `${size} or ${max}`} components for ${n} vertices`);
    }
    const words = field ? fieldWords(field) : VERTEX_FLOATS;
    const channel = field && channels[packedChannels.indexOf(field)];
    if (channel && channel.array instanceof Float32Array && words === channel.itemSize && ranges.length === 1 && !ranges[0]!.step)
        return channel.array.subarray(ranges[0]!.start * words, ranges[0]!.end * words);
    const out = new Float32Array(itemCount(ranges) * words);
    const outBits = new Uint32Array(out.buffer);
    const colScale = col && !col.normalized ? (col.array instanceof Uint8Array ? 1 / 255 : col.array instanceof Uint16Array ? 1 / 65535 : 1) : 1;
    let cursor = 0;
    const offset = field ? fieldOffsets[field] : 0;
    for (const { start, end, step = 1 } of ranges) for (let i = start; i < end; i += step) {
        const base = cursor++ * words - offset;
        if (!field || field === "position") {
            const o = base + fieldOffsets.position;
            out[o] = pos.getX(i); out[o + 1] = pos.getY(i); out[o + 2] = pos.getZ(i);
        }
        if (nrm && (!field || field === "normal")) {
            const o = base + fieldOffsets.normal;
            out[o] = attributeValue(nrm, i * 3); out[o + 1] = attributeValue(nrm, i * 3 + 1); out[o + 2] = attributeValue(nrm, i * 3 + 2);
        }
        if (uv0 && (!field || field === "uv")) {
            const o = base + fieldOffsets.uv;
            out[o] = attributeValue(uv0, i * 2); out[o + 1] = attributeValue(uv0, i * 2 + 1);
        }
        if (tan && (!field || field === "tangent")) {
            const t = tan.itemSize, o = base + fieldOffsets.tangent;
            out[o] = attributeValue(tan, i * t); out[o + 1] = attributeValue(tan, i * t + 1); out[o + 2] = attributeValue(tan, i * t + 2);
            out[o + 3] = t === 4 ? attributeValue(tan, i * t + 3) : 1;
        }
        if (uv1 && (!field || field === "uv1")) {
            const o = base + fieldOffsets.uv1;
            out[o] = attributeValue(uv1, i * 2); out[o + 1] = attributeValue(uv1, i * 2 + 1);
        }
        if (col && (!field || field === "color")) {
            const c = col.itemSize, o = base + fieldOffsets.color;
            outBits[o] = packFiniteHalf(attributeValue(col, i * c) * colScale) | (packFiniteHalf(attributeValue(col, i * c + 1) * colScale) << 16);
            outBits[o + 1] = packFiniteHalf(attributeValue(col, i * c + 2) * colScale) | (packFiniteHalf(c === 4 ? attributeValue(col, i * c + 3) * colScale : 1) << 16);
            // Negative zero distinguishes transparent black from an absent color.
            if ((outBits[o]! | outBits[o + 1]!) === 0) outBits[o + 1] = 0x80000000;
        }
    }
    return out;
}

const directWriteLimit = 16;
type Range = { start: number; end: number; step?: number };

function itemCount(ranges: Range[]): number {
    return ranges.reduce((n, r) => n + Math.ceil((r.end - r.start) / (r.step ?? 1)), 0);
}

// Only a single span can be strided. Multiple publishes before commit need a union.
function motionUnion(batches: Range[][]): Range[] {
    if (batches.length === 1) return batches[0]!;
    const spans: Range[] = [];
    for (const batch of batches) for (const r of batch) {
        if (!r.step) spans.push(r);
        else for (let j = r.start; j < r.end; j += r.step) spans.push({ start: j, end: j+1 });
    }
    return merged(spans);
}

function merged(ranges: Range[], stride = 1, alignment = 1): Range[] {
    const result: Range[] = [];
    for (const range of ranges.sort((a, b) => a.start - b.start)) {
        const start = Math.floor(range.start * stride / alignment) * alignment;
        const end = Math.ceil(range.end * stride / alignment) * alignment;
        const last = result[result.length - 1];
        if (last && start <= last.end) last.end = Math.max(last.end, end);
        else result.push({ start, end });
    }
    return result;
}

/** Select packed GPU fields and zero-based vertex intervals. Omit ranges for all vertices.
 * @example const selection: VertexSelection = { channels: ["position", "normal"], ranges: [{ start: 4, count: 3 }] };
 */
export interface VertexSelection {
    /** Distinct position, normal, uv, uv1, tangent or color fields. Default position only. */
    channels?: readonly (typeof packedChannels[number])[];
    /** Nonempty intervals in vertex units, e.g. from {@link BufferAttribute.copyChanged}. */
    ranges?: readonly { start: number; count: number }[];
}

type VertexChannel = typeof packedChannels[number];
const unusedFields = { position: -1, normal: -1, uv: -1, uv1: -1, tangent: -1, color: -1 };

/** Compact planar float32 data from {@link GpuGeometryCache.readVertexChannels}. Each requested attribute
 * concatenates the merged ranges in ascending vertex order. All views share one independent snapshot.
 * @example const xyz = snapshot.attributes.position;
 */
export interface VertexReadback {
    attributes: Partial<Record<VertexChannel, Float32Array>>;
    ranges: { start: number; count: number }[];
    /** Number of unique selected vertices. */
    vertexCount: number;
    /** GPU to CPU payload, excluding staging alignment. */
    readbackBytes: number;
    /** CPU to GPU range table payload, zero for a contiguous selection or reuse of the last table. */
    rangeUploadBytes: number;
}

type PackedEntry = { gpu: GpuGeometry; layout: number; channels: number[]; index: number | undefined };

// Fixed operations on a geometry cache. A different edit pattern must not require a new recording.
const geometryPipelines = {
    cutout: { file: "nova/cutout.slang", name: "nova cutout positions" },
    scatter: { file: "nova/scatter.slang", name: "nova geometry patches" },
    gather: { file: "nova/position_history.slang", name: "nova position history" },
    extract: { file: "nova/vertex_channels.slang", name: "nova vertex channels" },
    touch: { file: "nova/touch.slang", name: "nova geometry SRV" },
};
type GeometryPass = keyof typeof geometryPipelines;

/** Reuse {@link BufferGeometry} in custom GPU passes, with the same packed vertex format as Renderer.
 * `import nova.common` in Slang. Bind vertices and indices as ByteAddressBuffer handles and call
 * `loadVertex(vertices, indices.Load(vertexId * 4))`. The cache owns uploaded buffers. Reacquire them
 * after edits. Release individual meshes or dispose the cache when finished.
 *
 * @example
 * const cache = new GpuGeometryCache();
 * const { vertices, indices, indexCount } = cache.getGeometry(edited.toGeometry());
 * caster.draw({ vertices, indices, clipFromWorld }, { targets: [], depth, clearDepth: 1, vertexCount: indexCount });
 * cache.dispose();
 */
export class GpuGeometryCache {
    private readonly geometries = new Map<number, PackedEntry>();
    private readonly streams = new Map<number, Map<string, { buffer: GpuBuffer; layout: number; version: number }>>();

    /** @internal Release the pose owned by this view when either owner is disposed. */
    readonly releasePose = new Map<number, () => void>();
    private readonly pendingMotion = new Map<number, Range[][]>();
    private readonly geometryPasses = new Map<GeometryPass, ComputePipeline>();

    constructor() {
        if (renderConfig.packageRecording) {
            try {
                for (const key of Object.keys(geometryPipelines) as GeometryPass[]) this.geometryPipeline(key);
            } catch (error) {
                for (const pipeline of this.geometryPasses.values()) pipeline.dispose();
                throw error;
            }
        }
    }

    private geometryPipeline(key: GeometryPass): ComputePipeline {
        let pipeline = this.geometryPasses.get(key);
        if (!pipeline) {
            pipeline = createComputePipeline({ ...geometryPipelines[key], entry: "main" });
            this.geometryPasses.set(key, pipeline);
        }
        return pipeline;
    }

    private patchScratch?: GpuBuffer;
    private tableBytes = 0;
    /** Cumulative CPU bytes uploaded for interval tables across patches, motion and readbacks. Excluded from {@link GpuGeometryCache.uploadedBytes}. */
    get rangeUploadBytes(): number { return this.tableBytes; }
    private gathered = 0;
    private channelScratch?: GpuBuffer;
    private channelRanges?: GpuBuffer;
    private lastTable?: Uint32Array;
    private vertexReadback?: ArrayBuffer;
    private xyzReadback?: ArrayBuffer;
    private indexReadback?: ArrayBuffer;
    /** Cumulative GPU position records copied into motion history. Each record occupies 16 bytes. */
    get historyVertices(): number { return this.gathered; }

    /** @internal Retire pose motion once when a frame holds the last GPU deformation. */
    holdPose(gpu: GpuGeometry): void {
        this.gatherPositions(gpu.vertices, gpu.prevVertices!, [{ start: 0, end: gpu.vertexCount }], false);
    }

    /** Read selected GPU vertex attributes (分散顶点、按通道局部回读) without indices or CPU metadata.
     * Accepts a cached geometry or project raw Storage buffer in the 64-byte nova.common layout. Reads actual
     * slots, including zeroes for absent fields, with RGBA16F expanded to float32 without a white fallback.
     * One queued snapshot, 4 bytes per selected component. The cache keeps the largest output scratch and
     * the last interval table (8 bytes per merged interval on CPU and GPU). Keep ticking until completion. See
     * {@link DeformedGeometry.readPoseChannels} for fixed-topology updates with frame stamps.
     * @example
     * const { attributes, ranges, readbackBytes } = await cache.readVertexChannels({ vertices, vertexCount },
     *     { channels: ["normal", "uv"], ranges: edits });
     */
    async readVertexChannels(gpu: Pick<GpuGeometry, "vertices" | "vertexCount">, selection: VertexSelection = {}): Promise<VertexReadback> {
        const { vertices, vertexCount } = gpu ?? {};
        if (!(vertices instanceof GpuBuffer) || vertices.disposed || vertices.stride || !(vertices.usage & BufferUsage.Storage) ||
            !Number.isSafeInteger(vertexCount) || vertexCount <= 0 || vertexCount * 64 > Math.min(vertices.size, 0x100000000))
            throw new NovaError("NV-GEOMETRY-0001", "readVertexChannels needs a live raw Storage buffer with 64 bytes per vertex and 32-bit offsets");
        if (!selection || typeof selection !== "object" || Array.isArray(selection) || Object.keys(selection).some(k => k !== "channels" && k !== "ranges"))
            throw new NovaError("NV-GEOMETRY-0001", "readVertexChannels accepts only channels and ranges");
        const { channels = ["position"], ranges = [{ start: 0, count: vertexCount }] } = selection;
        if (!Array.isArray(channels) || !channels.length || new Set(channels).size !== channels.length ||
            !Array.from(channels).every(k => packedChannels.includes(k)))
            throw new NovaError("NV-GEOMETRY-0001", `choose distinct vertex channels from ${packedChannels.join(", ")}`);
        if (!Array.isArray(ranges) || !ranges.length) throw new NovaError("NV-GEOMETRY-0001", "expected nonempty vertex ranges");
        const spans = merged(Array.from(ranges, r => {
            if (!r || !Number.isSafeInteger(r.start) || !Number.isSafeInteger(r.count) || r.start < 0 || r.count <= 0 || r.count > vertexCount - r.start)
                throw new NovaError("NV-GEOMETRY-0001", `expected nonempty { start, count } within ${vertexCount} vertices`);
            return { start: r.start, end: r.start + r.count };
        }));
        const count = itemCount(spans), fields: VertexChannel[] = [...channels];
        const offsets = { ...unusedFields };
        let size = 0;
        for (const k of fields) { offsets[k] = size; size += count * packedWidths[k] * 4; }
        if (size > 0xffffffff) throw new NovaError("NV-GEOMETRY-0001", "vertex readback exceeds 32-bit addressing. Select fewer vertices or fields");
        const before = this.tableBytes;
        const queued = this.extractChannels(vertices, spans, count, size, offsets);
        const rangeUploadBytes = this.tableBytes - before;
        const snapshot = await queued;
        const attributes: VertexReadback["attributes"] = {};
        for (const k of fields) attributes[k] = new Float32Array(snapshot, offsets[k], count * packedWidths[k]);
        return { ranges: spans.map(({start,end}) => ({start, count: end-start})), attributes, vertexCount: count,
            readbackBytes: size, rangeUploadBytes };
    }

    private rangeTable(vertices: GpuBuffer, spans: Range[]): GpuBuffer {
        if (spans.length <= 1) return vertices;
        // The same table often serves the patch, motion history and subsequent frames.
        const last = this.lastTable;
        let offset = 0;
        if (last && last.length === spans.length * 2 && spans.every((r,i) => {
            const same = last[i*2] === offset && last[i*2+1] === r.start;
            offset += r.end - r.start;
            return same;
        })) return this.channelRanges!;
        const pairs = new Uint32Array(spans.length * 2);
        offset = 0;
        for (let i = 0; i < spans.length; i++) {
            const r = spans[i]!;
            pairs[i*2] = offset; pairs[i*2+1] = r.start;
            offset += r.end - r.start;
        }
        if (!this.channelRanges || this.channelRanges.size < pairs.byteLength) {
            const next = createBuffer({ size: pairs.byteLength, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "geometry ranges" });
            this.channelRanges?.dispose(); this.channelRanges = next;
            this.lastTable = undefined;
        }
        this.channelRanges.write(pairs);
        this.lastTable = pairs;
        this.tableBytes += pairs.byteLength;
        return this.channelRanges;
    }

    private extractChannels(vertices: GpuBuffer, spans: Range[], count: number, size: number,
                            offsets: Record<VertexChannel,number>, spare?: ArrayBuffer): Promise<ArrayBuffer> {
        const extract = this.geometryPipeline("extract");
        if (!this.channelScratch || this.channelScratch.size < size) {
            const next = createBuffer({ size, usage: BufferUsage.Storage | BufferUsage.CopySrc, name: "vertex channel readback" });
            this.channelScratch?.dispose(); this.channelScratch = next;
        }
        const table = this.rangeTable(vertices, spans);
        const limit = extract.threadGroup[0] * 65535, output = this.channelScratch.uav;
        for (let base = 0; base < count; base += limit) {
            const length = Math.min(limit, count - base);
            extract.dispatchThreads({ vertices, table, output, base, length, first: spans[0]!.start, spanCount: spans.length, ...offsets }, [length]);
        }
        return spare?.byteLength === size ? this.channelScratch.readReusing(spare) : this.channelScratch.read(0, size);
    }

    /** @internal Extract current XYZ without touching previous-frame positions. */
    readPositions(gpu: GpuGeometry, first = 0, count = gpu.vertexCount - first, spare?: ArrayBuffer): Promise<ArrayBuffer> {
        if (!Number.isSafeInteger(first) || !Number.isSafeInteger(count) || first < 0 || count <= 0 || count > gpu.vertexCount - first)
            throw new NovaError("NV-GEOMETRY-0001", `expected a nonempty vertex range within ${gpu.vertexCount} vertices, got first=${first}, count=${count}`);
        return this.extractChannels(gpu.vertices, [{start:first,end:first+count}], count, count * 12,
            { ...unusedFields, position: 0 }, spare);
    }

    /** @internal Queue both GPU copies before waiting. Only private scratch may be transferred on the next read. */
    async readPoseData(gpu: GpuGeometry, positions: boolean, reuse: boolean) {
        const size = gpu.vertexCount * (positions ? 12 : VERTEX_FLOATS * 4), indexSize = gpu.indexCount * 4;
        const v = positions ? this.xyzReadback : this.vertexReadback, i = this.indexReadback;
        const vertices = positions ? this.readPositions(gpu, 0, gpu.vertexCount, reuse ? v : undefined)
            : v?.byteLength === size ? gpu.vertices.readReusing(v) : gpu.vertices.read(0,size);
        const indices = reuse && i?.byteLength === indexSize ? gpu.indices.readReusing(i) : gpu.indices.read(0,indexSize);
        const [data, topology] = await Promise.all([vertices,indices]);
        return { data, topology };
    }

    /** @internal Recycle after the consumer has copied the data, never before its continuation runs. */
    recyclePoseData(gpu: GpuGeometry, positions: boolean, vertices: ArrayBuffer, indices?: ArrayBuffer): void {
        if (gpu.vertices.disposed) return;
        if (positions) {
            if (vertices.byteLength <= 8 * 1024 * 1024) this.xyzReadback = vertices;
        } else if (vertices.byteLength <= 32 * 1024 * 1024) this.vertexReadback = vertices;
        if (indices && indices.byteLength <= 16 * 1024 * 1024) this.indexReadback = indices;
    }

    /** @internal Transform immutable triangle bounds into the current pose before BLAS build or refit. */
    projectCutout(source: GpuGeometry, output: GpuGeometry, first: number, end: number): void {
        const pipeline = this.geometryPipeline("cutout");
        const limit = pipeline.threadGroup[0]*65535, triangles = output.indexCount/3;
        for (let base = first; base < end; base += limit) {
            pipeline.dispatchThreads({ vertices:source.vertices, indices:source.indices, output:output.vertices.uav, base, end, triangles },
                [Math.min(limit,end-base)]);
        }
        this.geometryPipeline("touch").dispatch({buffer:output.vertices},[1]);
    }

    private gatherPositions(vertices: GpuBuffer, history: GpuBuffer, ranges: Range[], cpuEdit = true): void {
        const gather = this.geometryPipeline("gather");
        const touch = this.geometryPipeline("touch");
        const limit = gather.threadGroup[0] * 65535, count = itemCount(ranges);
        const table = this.rangeTable(vertices, ranges);
        for (let base = 0; base < count; base += limit) {
            const length = Math.min(limit, count - base);
            gather.dispatchThreads({ vertices, history: history.uav, table, base, length, first: ranges[0]!.start, step: ranges[0]!.step ?? 1, spanCount: ranges.length }, [length]);
            if (cpuEdit) this.gathered += length;
        }
        touch.dispatch({ buffer: history }, [1]);
    }

    /** Advance tracked CPU mesh positions after the last draw that reads the previous pose. Renderer does this automatically.
     * Repeated edits before this call share one previous pose. No work for unchanged or untracked meshes.
     * @example
     * const gpu = cache.getGeometry(mesh.geometry, true);
     * draw(gpu.vertices, gpu.prevVertices);
     * cache.commitMotion();
     */
    commitMotion(): void {
        for (const [id, ranges] of this.pendingMotion) {
            const gpu = this.geometries.get(id)!.gpu;
            this.gatherPositions(gpu.vertices, gpu.prevVertices!, motionUnion(ranges));
        }
        this.pendingMotion.clear();
    }

    /** Discard tracked CPU position history and pending edits without dropping current geometry.
     * Reacquire buffers after a reset. Borrowed GPU-deformation buffers stay with their owner.
     * @example cache.resetMotion(); // no correspondence across a cut
     */
    resetMotion(): void {
        this.pendingMotion.clear();
        for (const { gpu } of this.geometries.values()) if (gpu.prevVertices) {
            gpu.prevVertices.dispose();
            delete gpu.prevVertices;
        }
    }

    private submitted = 0;
    /** Cumulative CPU payload bytes queued by this cache's geometry writes, including raw stream padding.
     * Subtract before/after values to measure {@link BufferAttribute.markUpdated}. Excludes GPU copies and acceleration structures. */
    get uploadedBytes(): number { return this.submitted; }

    private writeGeometry(buffer: GpuBuffer, data: ArrayBufferView, offset = 0): void {
        buffer.write(data, offset);
        this.submitted += data.byteLength;
    }

    // Keep short lists on the direct copy path. Dispatch once per batch for fragmented edits.
    private writePatches(buffer: GpuBuffer, data: Float32Array | Uint32Array | Uint8Array, ranges: Range[], stride: number, fieldOffset = 0): void {
        const pitch = stride === 4 ? 4 : 64;
        if (ranges.length <= directWriteLimit && (pitch === stride || data.byteLength <= directWriteLimit * stride)) {
            let offset = data.byteOffset;
            for (const {start, end, step = 1} of ranges) {
                const bytes = pitch === stride ? (end - start) * stride : stride;
                for (let i = start; i < end; i += pitch === stride ? end - start : step) {
                    this.writeGeometry(buffer, new Uint8Array(data.buffer, offset, bytes), i * pitch + fieldOffset);
                    offset += bytes;
                }
            }
            return;
        }
        const scatter = this.geometryPipeline("scatter");
        const touch = this.geometryPipeline("touch");
        if (!this.patchScratch || this.patchScratch.size < data.byteLength) {
            const next = createBuffer({ size: data.byteLength, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: "geometry patches" });
            this.patchScratch?.dispose(); this.patchScratch = next;
        }
        const table = this.rangeTable(this.patchScratch, ranges);
        this.writeGeometry(this.patchScratch, data);
        const count = data.byteLength / stride, limit = scatter.threadGroup[0] * 65535;
        for (let base = 0; base < count; base += limit) {
            const length = Math.min(limit, count - base);
            scatter.dispatchThreads({ data: this.patchScratch, table, output: buffer.uav, base, length,
                first: ranges[0]!.start, step: ranges[0]!.step ?? 1, spanCount: ranges.length, stride, fieldOffset }, [length]);
        }
        touch.dispatch({ buffer }, [1]);
    }

    /** Triangle data: uint32 indices and 64-byte vertices (float32 XYZ, normal, UV0, tangent, UV1, half RGBA).
     * Supply complete triangles, non-normalized XYZ and one value per vertex for each included channel.
     * Normalized integer channels decode before packing. Uint8/16 colors always use [0,1].
     * NV-GEOMETRY-0001 reports invalid layouts and out-of-bounds indices on CPU meshes.
     * Other attributes stay on the CPU until requested via {@link GpuGeometryCache.getAttributeBuffer}.
     * Edits marked via {@link BufferAttribute.needsUpdate} re-upload the affected buffer only. Standard
     * vertex channels share one interleaved buffer. {@link BufferAttribute.markUpdated} rewrites only changed
     * fields in place, preserving other GPU fields even on the same vertex. Large field writes and
     * fragmented writes reuse GPU scratch up to the largest batch plus interval metadata
     * (see {@link GpuGeometryCache.rangeUploadBytes}). Reacquire after edits. Vertex count changes revalidate indices.
     * Pass trackMotion=true on edits with stable vertex identities to retain prior positions on GPU (16 bytes per
     * vertex on first position change). Call {@link GpuGeometryCache.commitMotion} after all draws. Layout or
     * index changes reset correspondence. For GPU deformation call {@link SkinnedMesh.updateSkin} on this cache
     * before drawing. Pose buffers are per cache and released with the cache or the deformed geometry. */
    getGeometry(g: BufferGeometry, trackMotion = false): GpuGeometry {
        // Geometries deformed on the GPU (SkinnedMesh) own their vertex buffer.
        const own = (g as unknown as { gpuGeometry?: (r: GpuGeometryCache) => GpuGeometry }).gpuGeometry;
        if (own) return own.call(g, this);
        const previous = this.geometries.get(g.id);
        if (previous && previous.gpu.version === g.version) return previous.gpu;
        const baked = g as BakedGeometry;
        const layout = geometryLayoutVersion(g);
        const channels = baked.isBakedGeometry ? undefined : vertexChannels(g);
        const versions = channels?.map(a => a?.version ?? -1) ?? [];
        const index = g.index?.version;
        const reusable = previous && channels && previous.layout === layout && previous.gpu.vertexCount === g.vertexCount;
        const keepVertices = reusable && versions.every((v, i) => previous.channels[i] === v);
        const keepIndices = reusable && previous.index === index;
        if (keepVertices && keepIndices) {
            previous.gpu.version = g.version;
            return previous.gpu;
        }
        // Stage and validate every changed range before modifying any GPU buffer, including mixed index/vertex edits.
        const indexRanges: Range[] = [];
        const moved = trackMotion && keepIndices && versions[0] !== previous!.channels[0];
        const fields: { field: VertexChannel; ranges: Range[] }[] = [];
        let dirty: Range[] = [];
        const patchVertices = reusable && !keepVertices && channels.every((channel, i) => {
            if (!channel || channel.version === previous.channels[i]) return true;
            const ranges: Range[] = [];
            const partial = collectEdits(channel, previous.channels[i]!, ranges, true);
            if (i === 0 && moved) dirty = partial ? ranges : [{ start: 0, end: g.vertexCount }];
            if (partial) fields.push({ field: packedChannels[i]!, ranges });
            return partial;
        });
        const patchIndices = reusable && !keepIndices && g.index && previous.index !== undefined &&
            previous.gpu.indexCount === g.indexCount && collectEdits(g.index, previous.index, indexRanges);
        const vertices = keepVertices || patchVertices ? null : channels ? packVertices(g, channels) : baked.bakedVertices;
        const indices = keepIndices || patchIndices ? null : channels ? packIndices(g) : baked.bakedIndices;
        const vertexWrites = patchVertices ? fields.map(({field, ranges}) => ({ field, ranges,
            data: packVertices(g, channels!, ranges, field) })) : [];
        const indexWrites = patchIndices ? packIndices(g, indexRanges) : null;
        const accel = rayTracingSupported() ? BufferUsage.AccelInput : 0;
        const created: GpuBuffer[] = [];
        const upload = (label: string, data: Float32Array | Uint32Array, extra = 0): GpuBuffer => {
            const buffer = createBuffer({ size: Math.max(data.byteLength, 16), usage: BufferUsage.Storage | BufferUsage.CopyDst | extra, name: `${label} ${g.type}#${g.id}` });
            created.push(buffer);
            this.writeGeometry(buffer, data);
            return buffer;
        };
        let entry: GpuGeometry;
        try {
            entry = { vertices: vertices ? upload("vertices", vertices, accel) : previous!.gpu.vertices,
                indices: indices ? upload("indices", indices, accel) : previous!.gpu.indices,
                indexCount: g.indexCount, vertexCount: g.vertexCount, version: g.version };
            if (g.bakedSkin) entry.skinInputs = reusable ? previous.gpu.skinInputs : upload("skin inputs", g.bakedSkin.words);
            if (trackMotion && keepIndices) {
                entry.prevVertices = previous!.gpu.prevVertices;
                if (moved && !entry.prevVertices) {
                    // Capture before any in-place patch. First edit establishes the unchanged vertices too.
                    const history = createBuffer({ size: g.vertexCount * 16, usage: BufferUsage.Storage | BufferUsage.CopySrc,
                        name: `position history ${g.type}#${g.id}` });
                    created.push(history);
                    this.gatherPositions(previous!.gpu.vertices, history, [{ start: 0, end: g.vertexCount }]);
                    entry.prevVertices = history;
                }
            }
            for (const { field, ranges, data } of vertexWrites)
                this.writePatches(entry.vertices, data, ranges, fieldWords(field) * 4, fieldOffsets[field] * 4);
            if (indexWrites) this.writePatches(entry.indices, indexWrites, indexRanges, 4);
            // Keep static BLASes compact. The first in-place position edit promotes the mesh
            // to an updatable BLAS. Further edits reuse its key until topology or buffers change.
            if (patchVertices && keepIndices) {
                const old = previous!.gpu, changed = versions[0] !== previous!.channels[0];
                if ((!changed || old.positionRevision !== undefined) && entry.prevVertices === old.prevVertices) {
                    entry = old;
                    entry.version = g.version;
                }
                if (changed) entry.positionRevision = (old.positionRevision ?? 0) + 1;
            }
        } catch (error) {
            for (const buffer of created) buffer.dispose();
            throw error;
        }
        if (!entry.prevVertices) this.pendingMotion.delete(g.id);
        else if (moved) {
            const pending = this.pendingMotion.get(g.id);
            if (pending) pending.push(dirty);
            else this.pendingMotion.set(g.id, [dirty]);
        }
        if (previous) this.dropPacked(previous.gpu, entry);
        this.geometries.set(g.id, { gpu: entry, layout, channels: versions, index });
        return entry;
    }

    /** Bind an attribute as a raw ByteAddressBuffer without layout conversion or packing the rest of the mesh.
     * Exact typed-array bytes in vertex order, with zero padding to a multiple of four. Read itemSize,
     * array.BYTES_PER_ELEMENT and normalized from the attribute. Custom shaders decide how to interpret it.
     * {@link BufferAttribute.markUpdated} patches only the covering four-byte words.
     * @example const weights = cache.getAttributeBuffer(geometry, "weights"); */
    getAttributeBuffer(g: BufferGeometry, name: string): GpuBuffer {
        const channel = g.getAttribute(name);
        if (!channel || channel.count !== g.vertexCount || !channel.array.byteLength)
            throw new NovaError("NV-GEOMETRY-0001", `expected '${name}' data for ${g.vertexCount} vertices`);
        let streams = this.streams.get(g.id);
        const previous = streams?.get(name);
        const layout = geometryLayoutVersion(g);
        if (previous && previous.layout === layout && previous.version === channel.version) return previous.buffer;
        const array = channel.array;
        const size = Math.ceil(array.byteLength / 4) * 4;
        const ranges: Range[] = [];
        const bytes = (start: number, end: number): Uint8Array => {
            const data = new Uint8Array(array.buffer, array.byteOffset + start, Math.min(end, array.byteLength) - start);
            if (end <= array.byteLength) return data;
            const padded = new Uint8Array(end - start);
            padded.set(data);
            return padded;
        };
        if (previous && previous.layout === layout && previous.buffer.size === size && collectEdits(channel, previous.version, ranges)) {
            const runs = merged(ranges, channel.itemSize * array.BYTES_PER_ELEMENT, 4);
            if (runs.length <= directWriteLimit) {
                for (const { start, end } of runs) this.writeGeometry(previous.buffer, bytes(start, end), start);
            } else {
                const packed = new Uint8Array(itemCount(runs));
                let offset = 0;
                for (const { start, end } of runs) {
                    packed.set(bytes(start, end), offset);
                    offset += end - start;
                }
                this.writePatches(previous.buffer, packed, runs.map(r => ({ start: r.start / 4, end: r.end / 4 })), 4);
            }
            previous.version = channel.version;
            return previous.buffer;
        }
        const buffer = createBuffer({ size, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: `${name} ${g.type}#${g.id}` });
        try { this.writeGeometry(buffer, bytes(0, size)); }
        catch (error) { buffer.dispose(); throw error; }
        previous?.buffer.dispose();
        if (!streams) this.streams.set(g.id, streams = new Map());
        streams.set(name, { buffer, layout, version: channel.version });
        return buffer;
    }

    private dropPacked(entry: GpuGeometry, keep?: GpuGeometry): void {
        if (entry.vertices !== keep?.vertices) entry.vertices.dispose();
        if (entry.indices !== keep?.indices) entry.indices.dispose();
        if (entry.prevVertices !== keep?.prevVertices) entry.prevVertices?.dispose();
        if (entry.skinInputs !== keep?.skinInputs) entry.skinInputs?.dispose();
    }
    /** Release this cache's buffers and pose for one geometry. CPU geometry and other views stay valid. */
    release(g: BufferGeometry): void {
        this.releasePose.get(g.id)?.();
        const entry = this.geometries.get(g.id);
        if (entry) this.dropPacked(entry.gpu);
        this.geometries.delete(g.id);
        this.pendingMotion.delete(g.id);
        this.streams.get(g.id)?.forEach(stream => stream.buffer.dispose());
        this.streams.delete(g.id);
    }
    dispose(): void {
        for (const release of this.releasePose.values()) release();
        for (const entry of this.geometries.values()) this.dropPacked(entry.gpu);
        for (const streams of this.streams.values()) for (const stream of streams.values()) stream.buffer.dispose();
        this.geometries.clear(); this.streams.clear(); this.pendingMotion.clear();
        this.channelScratch?.dispose(); this.channelRanges?.dispose(); this.patchScratch?.dispose();
        this.channelScratch = this.channelRanges = this.patchScratch = undefined;
        this.lastTable = undefined;
        this.vertexReadback = this.xyzReadback = this.indexReadback = undefined;
        for (const pipeline of this.geometryPasses.values()) pipeline.dispose();
        this.geometryPasses.clear();
    }
}

/** @internal */
export function worldSphere(world: Matrix4, bc: { x: number; y: number; z: number }, radius: number, sphereOut: { x: number; y: number; z: number; r: number }): void {
    // The sphere in world space: its centre through the (affine) matrix, its radius times the largest axis scale.
    const e = world.elements;
    sphereOut.x = e[0]! * bc.x + e[4]! * bc.y + e[8]! * bc.z + e[12]!;
    sphereOut.y = e[1]! * bc.x + e[5]! * bc.y + e[9]! * bc.z + e[13]!;
    sphereOut.z = e[2]! * bc.x + e[6]! * bc.y + e[10]! * bc.z + e[14]!;
    sphereOut.r = radius * Math.sqrt(Math.max(e[0]! * e[0]! + e[1]! * e[1]! + e[2]! * e[2]!, e[4]! * e[4]! + e[5]! * e[5]! + e[6]! * e[6]!, e[8]! * e[8]! + e[9]! * e[9]! + e[10]! * e[10]!));
}

/** Borrowed indexed geometry for the built-in depth shader or a project draw.
 * Each 16-byte indirect record selects a uint instance index from visible via startInstance.
 * first selects the first argument record. visibleFirst offsets the base of the vertex stream independently.
 * Keep startInstance relative to that base. GPU-generated indices must stay within the supplied tables. */
export interface DepthDraws {
    instances: GpuBuffer;
    materials: GpuBuffer;
    args: GpuBuffer;
    visible: GpuBuffer;
    count: number;
    first?: number;
    visibleFirst?: number;
}

// Two bits per normal slot. Mode 3 keeps BC5 samples intact and reads RMS from the direction view.
function normalFootprintMode(t: Texture | null | undefined): number {
    if (!t?.data || t.gpuSource || isVirtualTexture(t) || t.colorSpace !== "linear") return 0;
    if (t.format === "bc5" && t.mipLevels > 1 && t.minFilter === "linear" && t.magFilter === "linear" && t.mipFilter === "linear") return 3;
    if (t.format !== "rgba8" || !t.generateMipmaps || t.mipLevels !== 1 || Math.max(t.width, t.height) <= 1 || typeof t.mipContent !== "string") return 0;
    return t.magFilter === "linear" ? 2 : 1;
}

/**
 * Per-frame cache of GPU geometry, textures, samplers and materials.
 *
 * @example
 * const resources = new GpuSceneResources();
 * const geometry = resources.getGeometry(mesh.geometry);   // uploaded on first use, cached afterwards
 * resources.dispose();
 */
export class GpuSceneResources extends GpuGeometryCache {
    /** A virtual texture slot was packed since this flag was cleared at the start of the material table. */
    hasVirtualSlots = false;
    /** Current material buffer contains a repeated albedo eligible for stochastic resampling. */
    hasAntiTile = false;
    /** Entries with primary specular filtering requested in the uploaded table. */
    specularAAMaterials = 0;
    /** Entries binding a normal variance mip chain on the base or coat. */
    normalVarianceMaterials = 0;
    /** Unique direction and auxiliary variance payload in this table, excluding device alignment and cached unused images. */
    normalDirectionBytes = 0;
    private readonly boundDirections = new Set<number>();
    private readonly textures = new Map<number, { gpu: GpuTexture; bytes: number; lastUse: number; direction?: GpuTexture; directionBytes: number; directionUse: number; version: number }>();
    private readonly samplers = new Map<string, GpuSampler>();
    private readonly materialIndex = new Map<number, number>();
    private readonly textureViews = new Map<number, { gpu: GpuBuffer; words: Uint32Array; table: number; lastUse: number }>();

    private tableRevision = 0;
    private lastFrame = -1;
    private epoch = 0;
    private allUsed = 0;
    private readonly tableKeys = new Set<number>();
    private readonly frameKeys = new Set<number>();
    private cacheDirty = false;
    private textureUploads = 0;
    private textureReleases = 0;
    private cacheStats = Object.freeze({ images: 0, views: 0, boundBytes: 0, idleBytes: 0, directionBytes: 0, uploadedBytes: 0, releasedBytes: 0 } satisfies Record<string, number>);

    /** @internal Reset transient bindings before gathering decals. */
    beginTextureFrame(): void {
        this.frameKeys.clear();
        this.textureUploads = this.textureReleases = 0;
    }

    /** @internal Renderer only. Standalone borrowers retain images until replacement or disposal. */
    finishTextureFrame() {
        // A frame can contain any number of camera submissions. Only advance on the first
        // successful submission in a new simulation frame, even after a pause or failed render.
        if (this.lastFrame !== time.frame) {
            this.lastFrame = time.frame;
            ++this.epoch;
        }
        if (!this.cacheDirty && !this.frameKeys.size) {
            // No idle resources. Advance the entire stable table without walking it.
            this.allUsed = this.epoch;
            return this.cacheStats;
        }
        const cutoff = this.epoch - 1;
        const mayExpire = this.allUsed < cutoff;
        let boundBytes = 0, idleBytes = 0, directionBytes = 0, images = 0;
        for (const [key, entry] of this.textures) {
            const bound = this.tableKeys.has(key) || this.frameKeys.has(key);
            if (bound) entry.lastUse = this.epoch;
            else if (mayExpire && entry.lastUse < cutoff) {
                entry.gpu.dispose(); entry.direction?.dispose();
                this.textureReleases += entry.bytes + entry.directionBytes;
                this.textures.delete(key);
                continue;
            }
            ++images;
            if (bound) boundBytes += entry.bytes; else idleBytes += entry.bytes;
            if (!entry.direction) continue;
            const filtered = this.boundDirections.has(key);
            if (filtered) entry.directionUse = this.epoch;
            else if (mayExpire && entry.directionUse < cutoff) {
                entry.direction.dispose(); entry.direction = undefined;
                this.textureReleases += entry.directionBytes;
                entry.directionBytes = 0;
                continue;
            }
            ++images;
            directionBytes += entry.directionBytes;
            if (filtered) boundBytes += entry.directionBytes; else idleBytes += entry.directionBytes;
        }
        let idleViews = false;
        for (const [key, view] of this.textureViews) {
            if (view.table === this.tableRevision) view.lastUse = this.epoch;
            else if (mayExpire && view.lastUse < cutoff) {
                view.gpu.dispose(); this.textureViews.delete(key);
            } else idleViews = true;
        }
        const uploadedBytes = this.textureUploads, releasedBytes = this.textureReleases;
        this.cacheDirty = !!(idleViews || idleBytes || uploadedBytes || releasedBytes || this.frameKeys.size);
        return this.cacheStats = Object.freeze({ images, views: this.textureViews.size, boundBytes, idleBytes, directionBytes, uploadedBytes, releasedBytes });
    }

    private table: GpuBuffer | null = null;
    private records: GpuBuffer | null = null;
    private args?: GpuBuffer;
    private visible?: GpuBuffer;

    /** Replace the MaterialData table in input order, including texture dependencies and matching ray variant.
     * The returned buffer is borrowed until the next upload or dispose. Optional flags transform runs once per slot.
     * @example
     * const { materials, rayDefines } = resources.uploadMaterials([surface]);
     * const defines = [...BUILTIN_MATERIAL_DEFINES, ...rayDefines];
     */
    uploadMaterials(list: readonly Material[], flags?: (material: Material, bits: number) => number) {
        const programs = rayPrograms(list);
        const data = new Float32Array(Math.max(1, list.length) * MATERIAL_FLOATS);
        const words = new Uint32Array(data.buffer), packedFlags = new Uint32Array(list.length);
        const normalFilters = new Uint8Array(list.length);
        const coatInputs = new Float32Array(2 * list.length);
        this.specularAAMaterials = this.normalVarianceMaterials = 0;
        this.normalDirectionBytes = 0;
        this.tableKeys.clear();
        ++this.tableRevision;
        this.cacheDirty = true;
        this.boundDirections.clear();
        this.materialImages.clear();
        this.boundVersions.clear();
        this.hasVirtualSlots = this.hasAntiTile = false;
        list.forEach((m, i) => {
            this.packMaterial(m, data, words, i, m instanceof SlangMaterial && m.raySurface ? programs.tags.get(m.raySurface.entry) : 0);
            const word = i * MATERIAL_FLOATS + MATERIAL_FLAGS;
            packedFlags[i] = words[word] = flags ? flags(m, words[word]!) : words[word]!;
            if (packedFlags[i]! & MATERIAL_SPECULAR_AA) ++this.specularAAMaterials;
            coatInputs[2*i] = data[i * MATERIAL_FLOATS + 13]!;
            coatInputs[2*i+1] = data[i * MATERIAL_FLOATS + 14]!;
            normalFilters[i] = words[i * MATERIAL_FLOATS + NORMAL_FILTER_MODES]!;
            if (normalFilters[i]) ++this.normalVarianceMaterials;
        });
        this.table = growBuffer(this.table, data.byteLength, "nova materials", MATERIAL_FLOATS * 4);
        this.table.sampledTextures = [...this.materialImages];
        this.table.write(data);
        this.materialIndex.clear();
        list.forEach((m, i) => this.materialIndex.set(m.id, i));
        return { materials: this.table, count: list.length, flags: packedFlags, normalFilters, coatInputs, rayDefines: programs.defines };
    }

    /** Upload an explicit list of casters or depth surfaces. Includes every submitted instance regardless of
     * visibility and castShadow. Uses current packed geometry, no culling, deformation update or motion history.
     * Replaces the material table. Bounds are world x,y,z,r meters for fitShadowCascades. One record per instance.
     * All GPU buffers are borrowed until the next upload, geometry release or disposal.
     * @example
     * const batch = resources.uploadMeshes(casters);
     * for (const pass of passes) depth.draw(pass, batch);
     */
    uploadMeshes(meshes: readonly Mesh[]) {
        const list = [...new Set(meshes.map(m => m.material))];
        const table = this.uploadMaterials(list);
        const count = meshes.reduce((n, m) => n + (m instanceof InstancedMesh ? m.count : 1), 0);
        const capacity = Math.max(1, count), bounds = new Float32Array(count * 4);
        const data = new Float32Array(capacity * INSTANCE_FLOATS), words = new Uint32Array(data.buffer);
        const args = new Uint32Array(capacity * 4), visible = new Uint32Array(capacity);
        const local = new Matrix4(), combined = new Matrix4(), sphere = { x: 0, y: 0, z: 0, r: 0 };
        let index = 0;
        for (const mesh of meshes) {
            mesh.updateWorldMatrix(true, false);
            const geo = this.getGeometry(mesh.geometry), slot = this.materialSlot(mesh.material)!;
            const base = geo.poseBounds ?? mesh.geometry.boundingSphere ?? mesh.geometry.computeBoundingSphere();
            const instanced = mesh instanceof InstancedMesh ? mesh : null;
            for (let i = 0; i < (instanced ? instanced.count : 1); i++, index++) {
                const world = instanced ? combined.multiplyMatrices(mesh.matrixWorld, instanced.getMatrixAt(i, local)) : mesh.matrixWorld;
                worldSphere(world, base.center, base.radius, sphere);
                bounds.set([sphere.x, sphere.y, sphere.z, sphere.r], index * 4);
                packInstance(mesh, world, world.elements, sphere, geo, slot, 32 | (mesh.castShadow ? 16 : 0), data, words, index, false, instanced?.instanceKeyAt(i) ?? i);
                args.set([geo.indexCount, 1, 0, index], index * 4);
                visible[index] = index;
            }
        }
        this.records = growBuffer(this.records, data.byteLength, "nova depth instances", INSTANCE_FLOATS * 4);
        this.records.write(data);
        if (!this.args || this.args.size < args.byteLength) {
            this.args?.dispose(); this.visible?.dispose();
            this.args = createBuffer({ size: args.byteLength, stride: 16, usage: BufferUsage.Indirect | BufferUsage.CopyDst, name: "nova depth draws" });
            this.visible = createBuffer({ size: visible.byteLength, stride: 4, usage: BufferUsage.Vertex | BufferUsage.CopyDst, name: "nova depth indices" });
        }
        this.args.write(args); this.visible!.write(visible);
        return { instances: this.records, materials: table.materials, args: this.args, visible: this.visible!, count, bounds, rayDefines: table.rayDefines };
    }

    getSampler(t: Texture): GpuSampler {
        const key = `${t.wrapS}/${t.wrapT}/${t.minFilter}/${t.magFilter}/${t.mipFilter}/${t.anisotropy}`;
        let s = this.samplers.get(key);
        if (!s) {
            s = createSampler({ addressU: t.wrapS, addressV: t.wrapT, minFilter: t.minFilter, magFilter: t.magFilter, mipFilter: t.mipFilter, maxAnisotropy: t.anisotropy, name: `sampler ${key}` });
            this.samplers.set(key, s);
        }
        return s;
    }

    /** Project images referenced by the current material table. Attach them to the table buffer's sampledTextures. */
    readonly materialImages = new Set<GpuTexture>();
    private materialImage(t: Texture): GpuTexture | null {
        const image = this.uploadTexture(t, false);
        if (image && t.gpuSource) this.materialImages.add(image);
        return image;
    }

    /** Borrows a GPU image or uploads (or refreshes) a CPU Texture. Returns the GPU texture, or null when the texture has no data yet. */
    getTexture(t: Texture): GpuTexture | null { return this.uploadTexture(t, false, true); }

    private uploadTexture(t: Texture, normalVariance: boolean, frameOnly = false): GpuTexture | null {
        if (t.gpuSource) {
            t.sampledIndex(t.gpuSource);
            return t.gpuSource;
        }
        if (!t.data) return null;
        // Texture IDs are positive. Keep normal-only alpha private when other slots use this image.
        const key = normalVariance && t.format !== "bc5" ? ~t.id : t.id;
        (frameOnly ? this.frameKeys : this.tableKeys).add(key);
        const existing = this.textures.get(key);
        // Attaching statistics to an existing BC5 image must not retire its scene or project bindings.
        const shared = existing?.version === t.version ? existing.gpu : undefined;
        if (shared && (!normalVariance || existing?.direction)) return shared;
        const maxLevels = Math.floor(Math.log2(Math.max(t.width, t.height))) + 1;
        if (!Number.isInteger(t.width) || !Number.isInteger(t.height) || t.width < 1 || t.height < 1 ||
            !Number.isInteger(t.mipLevels) || t.mipLevels < 1 || t.mipLevels > maxLevels) {
            throw new NovaError("NV-ASSET-0001", `invalid texture ${t.width}x${t.height} with ${t.mipLevels} mip levels`);
        }
        const srgb = t.colorSpace === "srgb";
        const format = t.format === "bc7" ? (srgb ? "bc7srgb" : "bc7unorm") : t.format === "bc5" ? "bc5unorm" : t.format === "bc4" ? "bc4unorm"
            : t.format === "rgba16f" ? "rgba16float" : t.format === "rgba32f" ? "rgba32float" : t.format === "r8" ? "r8unorm" : srgb ? "rgba8srgb" : "rgba8unorm";
        const block = t.format === "bc7" || t.format === "bc5" || t.format === "bc4" ? 4 : 1;
        const stride = block === 4 ? (t.format === "bc4" ? 8 : 16) : t.format === "rgba16f" ? 8 : t.format === "rgba32f" ? 16 : t.format === "r8" ? 1 : 4;
        const generate = t.mipLevels === 1 && t.generateMipmaps && t.format === "rgba8" && maxLevels > 1;
        const levels = generate ? maxLevels : t.mipLevels;
        const source = new Uint8Array(t.data.buffer, t.data.byteOffset, t.data.byteLength);
        if (generate && t.mipContent === "normal" && srgb) {
            throw new NovaError("NV-ASSET-0001", `texture ${t.name || t.source || t.id}: normal mip generation requires linear colorSpace`);
        }
        const filter = t.mipContent === "normal" ? "normal" : t.colorSpace;
        const footprint = normalVariance && t.format === "rgba8" ? buildNormalFootprint(source, t.width, t.height, filter === "normal") : undefined;
        const bytes = footprint?.rgba ?? (generate ? buildMipChainRgba8(source, t.width, t.height, filter, cutoutOptions(t)) : source);
        // Validate all levels before replacing a live texture, including partial 4x4 BC blocks.
        const offsets = [0];
        let w = t.width, h = t.height, total = 0;
        for (let level = 0; level < levels; ++level) {
            total += Math.ceil(w / block) * Math.ceil(h / block) * stride;
            if (total > bytes.byteLength) throw new NovaError("NV-ASSET-0001", `truncated ${t.format} mip ${level}: need ${total} bytes, got ${bytes.byteLength}`);
            offsets.push(total);
            w = Math.max(1, w >> 1);
            h = Math.max(1, h >> 1);
        }
        const packed = normalVariance && t.format === "bc5" ? takeDirections(t) ?? bc5Footprint(source, t.width, t.height) : undefined;
        const stats = packed ?? footprint?.directions;
        const gpu = shared ?? createTexture({
            width: t.width, height: t.height, format, mipLevels: levels, usage: TextureUsage.Sampled | TextureUsage.CopyDst,
            name: t.name || t.source || `texture#${t.id}`,
        });
        let direction: GpuTexture | undefined, directionBytes = 0;
        try {
            if (!shared) for (let mip = 0; mip < levels; ++mip) gpu.write(bytes.subarray(offsets[mip], offsets[mip + 1]), { mip });
            if (stats) {
                direction = createTexture({
                    width: Math.max(1, t.width >> 1), height: Math.max(1, t.height >> 1),
                    format: packed ? "rgba8unorm" : "rg8unorm", mipLevels: levels - 1, usage: TextureUsage.Sampled | TextureUsage.CopyDst,
                    name: `normal directions #${t.id}`,
                });
                if (direction.srvIndex >= 0xffffff) throw new NovaError("NV-RENDER-0001", "normal direction view exceeds 24 bits");
                let begin = 0, width = t.width, height = t.height;
                for (let mip = 1; mip < levels; ++mip) {
                    width = Math.max(1, width >> 1); height = Math.max(1, height >> 1);
                    const end = begin + width * height * (packed ? 4 : 2);
                    direction.write(stats.subarray(begin, end), { mip: mip - 1 });
                    begin = end;
                }
                directionBytes = begin;
            }
        } catch (error) {
            direction?.dispose();
            if (!shared) gpu.dispose();
            throw error;
        }
        if (!shared) existing?.gpu.dispose();
        existing?.direction?.dispose();
        this.cacheDirty = true;
        this.textureUploads += (shared ? 0 : total) + directionBytes;
        if (existing) this.textureReleases += (shared ? 0 : existing.bytes) + existing.directionBytes;
        this.textures.set(key, { gpu, bytes: total, lastUse: this.epoch, direction, directionBytes, directionUse: this.epoch, version: t.version });
        return gpu;
    }

    // Upper 24 bits of both normal records hold a one-based direction SRV. Low byte is modes or UV channel.
    private directionWord(t: Texture): number {
        const key = t.format === "bc5" ? t.id : ~t.id;
        const entry = this.textures.get(key)!;
        if (!this.boundDirections.has(key)) {
            this.boundDirections.add(key);
            this.normalDirectionBytes += entry.directionBytes;
        }
        return (entry.direction!.srvIndex + 1) << 8;
    }

    private readonly boundVersions = new Map<Texture, number>();
    /** @internal True if any image packed into either material slot table changed independently. */
    get materialTexturesChanged(): boolean {
        for (const [image, version] of this.boundVersions) if (image.version !== version) return true;
        return false;
    }

    private trackTextureSlot(texture: Texture): void {
        this.boundVersions.set(texture, texture.version);
        if (texture.channel !== 0 && texture.channel !== 1)
            throw new NovaError("NV-RENDER-0001", `texture.channel must be 0 or 1, got ${texture.channel}`);
    }

    // One 32-byte bindless view per extra texture, shared across materials and layer uses.
    private textureView(texture: Texture, variance = false): number {
        this.trackTextureSlot(texture);
        const virt = isVirtualTexture(texture) ? VirtualTextureSystem.of(texture).slotWord(texture) : null;
        const gpu = virt === null ? (variance ? this.uploadTexture(texture, true) : this.materialImage(texture)) : null;
        if (virt !== null) this.hasVirtualSlots = true;
        const words = new Uint32Array(8), floats = new Float32Array(words.buffer);
        words[0] = virt !== null ? virt : gpu ? texture.sampledIndex(gpu) : INVALID;
        words[1] = virt !== null ? VirtualTextureSystem.of(texture as VirtualTexture).tableIndex : gpu ? this.getSampler(texture).index : 0;
        floats.set([...texture.repeat, ...texture.offset], 2); floats[6] = texture.rotation; words[7] = texture.channel | (variance ? this.directionWord(texture) : 0);
        const key = variance ? ~texture.id : texture.id;
        let entry = this.textureViews.get(key);
        if (!entry) {
            entry = { gpu: createBuffer({ size: 32, usage: BufferUsage.Storage | BufferUsage.CopyDst, name: `material view ${texture.id}` }), words: new Uint32Array(0), table: this.tableRevision, lastUse: this.epoch };
            this.textureViews.set(key, entry);
        }
        entry.table = this.tableRevision;
        if (entry.words.length !== 8 || words.some((value, index) => value !== entry!.words[index])) {
            entry.gpu.write(new Uint8Array(words.buffer)); entry.words = words;
        }
        return entry.gpu.srvIndex;
    }

    /** Packs a material into `out` at `index`. Pass the matching unitless rayPrograms tag for a project ray surface.
     * @example
     * resources.packMaterial(material, floats, words, 0, programs.tags.get(material.raySurface!.entry));
     */
    packMaterial(material: Material, out: Float32Array, outU: Uint32Array, index: number, rayProgram = 0): void {
        const projectRay = material instanceof SlangMaterial && material.raySurface;
        if (projectRay ? !Number.isInteger(rayProgram) || rayProgram < 1 || rayProgram > 0xffffff : rayProgram !== 0) {
            throw new NovaError("NV-RENDER-0001", `material ${material.id}: expected ${projectRay ? "the rayPrograms tag for " + projectRay.entry : "rayProgram 0 without raySurface"}`);
        }
        if (!(material instanceof MeshBasicMaterial || material instanceof MeshStandardMaterial ||
              material instanceof OpenPBRMaterial || material instanceof SlangMaterial)) {
            throw new NovaError("NV-RENDER-0001", `no built-in GPU encoding for ${material.type} ${material.id}; supply a supported material or a project pipeline`);
        }
        const f = index * MATERIAL_FLOATS;
        if (f < 0 || !Number.isSafeInteger(index) || f + MATERIAL_FLOATS > Math.min(out.length, outU.length))
            throw new NovaError("NV-RENDER-0001", `packMaterial index ${index} requires ${MATERIAL_FLOATS} words per material (MATERIAL_FLOATS)`);
        out.fill(0, f, f + MATERIAL_FLOATS);
        const slots = new Array<Texture | null>(TEX_SLOTS).fill(null);
        let base: [number, number, number, number] = [1, 1, 1, 1];
        let emission: [number, number, number] = [0, 0, 0];
        let roughness = 1, metalness = 0, normalScale = 1, normalScaleY = 1, occlusion = 1, coatWeight = 0, coatRoughness = 0, ior = 1.5, flags = 0, model = 0;
        // The OpenPBR layers beyond the P4 subset.
        let sheen: [number, number, number, number] = [0, 0, 0, 0], sheenRoughness = 0.3, anisotropy = 0, anisotropyAngle = 0;
        let thinFilm = 0, thinFilmIor = 1.4, thinMin = 400, thinMax = 400, specularWeight = 1;
        let specularColor: [number, number, number] = [1, 1, 1], subsurface = 0, subsurfaceColor: [number, number, number] = [1, 1, 1], subsurfaceRadius = 0.01;
        let heightScale = 0, detailScale = 1, detailTiling = 1, coatIor = 1.6;
        let modelParams: [number, number, number, number] = [0, 0, 0, 0];
        let roughMap: Texture | null = null, metalMap: Texture | null = null;
        let metalnessView = INVALID;
        let transmission = 0, thickness = 0, attenuationDistance = 0, attenuationColor: [number, number, number] = [1, 1, 1];
        let thicknessMap: Texture | null = null, specularColorMap: Texture | null = null, iridescenceThicknessMap: Texture | null = null;
        if (material instanceof MeshBasicMaterial) {
            base = [0, 0, 0, material.opacity];
            emission = [material.color.r, material.color.g, material.color.b];
            slots[TEX_BASE_COLOR] = material.map;
            flags |= 2;
        } else if (material instanceof MeshStandardMaterial) {
            base = [material.color.r, material.color.g, material.color.b, material.opacity];
            roughness = material.roughness; metalness = material.metalness;
            emission = [material.emissive.r * material.emissiveIntensity, material.emissive.g * material.emissiveIntensity, material.emissive.b * material.emissiveIntensity];
            normalScale = material.normalScale.x; normalScaleY = material.normalScale.y;
            occlusion = material.aoMap ? material.aoMapIntensity : 0;
            slots[TEX_BASE_COLOR] = material.map;
            roughMap = material.roughnessMap; metalMap = material.metalnessMap;
            slots[TEX_NORMAL] = material.normalMap;
            slots[TEX_OCCLUSION] = material.aoMap;
            slots[TEX_EMISSIVE] = material.emissiveMap;
            slots[TEX_HEIGHT] = material.heightMap;
            slots[TEX_DETAIL_NORMAL] = material.detailNormalMap;
            heightScale = material.heightMap ? material.heightScale : 0;
            detailScale = material.detailNormalScale; detailTiling = material.detailNormalTiling;
            if (material instanceof LeafMaterial) {
                model = 5;
                const { r, g, b } = material.diffuseTransmittance;
                modelParams = [r, g, b, 0];
            }
            if (material instanceof MeshPhysicalMaterial) {
                coatWeight = material.clearcoat; coatRoughness = material.clearcoatRoughness; ior = material.ior; coatIor = 1.5;
                transmission = material.transmission; thickness = material.thickness;
                attenuationDistance = Number.isFinite(material.attenuationDistance) ? material.attenuationDistance : 0;
                attenuationColor = [material.attenuationColor.r, material.attenuationColor.g, material.attenuationColor.b];
                sheen = [material.sheenColor.r, material.sheenColor.g, material.sheenColor.b, material.sheen];
                sheenRoughness = material.sheenRoughness;
                anisotropy = Math.min(1, Math.max(0, material.anisotropy)); anisotropyAngle = material.anisotropyRotation;
                thinFilm = material.iridescence; thinFilmIor = material.iridescenceIOR;
                thinMin = material.iridescenceThicknessRange[0]; thinMax = material.iridescenceThicknessRange[1];
                specularWeight = material.specularIntensity;
                specularColor = [material.specularColor.r, material.specularColor.g, material.specularColor.b];
                slots[TEX_COAT] = material.clearcoatMap;
                slots[TEX_TRANSMISSION] = material.transmissionMap;
                thicknessMap = material.thicknessMap;
                specularColorMap = material.specularColorMap;
                iridescenceThicknessMap = material.iridescenceThicknessMap;
                slots[TEX_SHEEN_COLOR] = material.sheenColorMap;
                const layers = ["clearcoatRoughnessMap", "iridescenceMap", "specularIntensityMap", "sheenRoughnessMap"] as const;
                for (const [i, key] of layers.entries()) {
                    const texture = material[key];
                    if (!texture) continue;
                    if (isVirtualTexture(texture)) throw new NovaError("NV-RENDER-0001", `material ${material.id}: ${key} requires a resident texture`);
                    outU[f + 128 + i] = this.textureView(texture) + 1;
                }
            }
        } else if (material instanceof OpenPBRMaterial) {
            base = [material.baseColor.r * material.baseWeight, material.baseColor.g * material.baseWeight, material.baseColor.b * material.baseWeight, material.geometryOpacity * material.opacity];
            roughness = material.specularRoughness; metalness = material.baseMetalness; ior = material.specularIor;
            coatWeight = material.coatWeight; coatRoughness = material.coatRoughness; coatIor = material.coatIor;
            emission = [material.emissionColor.r * material.emissionLuminance, material.emissionColor.g * material.emissionLuminance, material.emissionColor.b * material.emissionLuminance];
            normalScale = material.normalScale; normalScaleY = material.normalScale;
            occlusion = material.occlusionMap ? 1 : 0;
            slots[TEX_BASE_COLOR] = material.baseColorMap;
            if (material.specularRoughnessMap || material.baseMetalnessMap) {
                if (material.metalRoughnessMap) throw new Error("OpenPBRMaterial: choose metalRoughnessMap or separate specularRoughnessMap/baseMetalnessMap, not both");
                roughMap = material.specularRoughnessMap; metalMap = material.baseMetalnessMap;
                flags |= 1024; // kMatRedScalars
            } else roughMap = metalMap = material.metalRoughnessMap;
            slots[TEX_NORMAL] = material.normalMap;
            slots[TEX_OCCLUSION] = material.occlusionMap;
            slots[TEX_EMISSIVE] = material.emissionMap;
            slots[TEX_HEIGHT] = material.heightMap;
            slots[TEX_DETAIL_NORMAL] = material.detailNormalMap;
            heightScale = material.heightMap ? material.heightScale : 0;
            detailScale = material.detailNormalScale; detailTiling = material.detailNormalTiling;
            sheen = [material.fuzzColor.r, material.fuzzColor.g, material.fuzzColor.b, material.fuzzWeight]; sheenRoughness = material.fuzzRoughness;
            anisotropy = Math.min(1, Math.max(0, material.specularRoughnessAnisotropy)); anisotropyAngle = material.anisotropyAngle;
            thinFilm = material.thinFilmWeight; thinFilmIor = material.thinFilmIor; thinMin = thinMax = material.thinFilmThickness;
            specularWeight = material.specularWeight;
            specularColor = [material.specularColor.r, material.specularColor.g, material.specularColor.b];
            subsurface = material.subsurfaceWeight;
            subsurfaceColor = [material.subsurfaceColor.r, material.subsurfaceColor.g, material.subsurfaceColor.b];
            subsurfaceRadius = material.subsurfaceRadius;
            transmission = material.transmissionWeight; thickness = material.transmissionThickness;
            attenuationDistance = material.transmissionDepth;
            attenuationColor = [material.transmissionColor.r, material.transmissionColor.g, material.transmissionColor.b];
            model = SHADING_MODELS[material.shadingModel] ?? 0;
            modelParams = material.modelParams;
        }
        slots[TEX_METAL_ROUGH] = roughMap ?? metalMap;
        if (roughMap !== metalMap) {
            if (!roughMap) flags |= 128; // kMatMetalOnly
            else {
                flags |= 64; // kMatSeparateMetalRough: absent metalness map multiplies by one
                if (metalMap) metalnessView = this.textureView(metalMap);
            }
        }
        if (material.transparent) flags |= 1;
        if (material.vertexColors) flags |= 4;
        if ((material instanceof MeshStandardMaterial || material instanceof OpenPBRMaterial) && material.specularAA) flags |= MATERIAL_SPECULAR_AA;
        const baseFilter = flags & MATERIAL_SPECULAR_AA ? normalFootprintMode(slots[TEX_NORMAL]) : 0;
        const coatFilter = (flags & MATERIAL_SPECULAR_AA) && material instanceof MeshPhysicalMaterial ? normalFootprintMode(material.clearcoatNormalMap) : 0;
        outU[f + NORMAL_FILTER_MODES] = baseFilter | (coatFilter << 2);
        if (material.vertexAlpha) flags |= 512;   // kMatVertexAlpha
        if (material instanceof MeshPhysicalMaterial) {
            const coat = material.clearcoatNormalMap;
            if (coat?.format === "bc5" || (isVirtualTexture(coat) && (coat as VirtualTexture).pageFormat === "bc5")) flags |= 256;
        }
        if (slots[TEX_NORMAL]?.format === "bc5" || (isVirtualTexture(slots[TEX_NORMAL]) && (slots[TEX_NORMAL] as VirtualTexture).pageFormat === "bc5")) flags |= 8;   // kMatNormalRG: the shader rebuilds z of the two-channel normal map
        if (material.stochasticAlbedo && !material.transparent && material.alphaTest === 0 && model === 0 &&
            transmission === 0 && (material instanceof MeshStandardMaterial || material instanceof OpenPBRMaterial)) {
            const albedo = slots[TEX_BASE_COLOR];
            if (albedo && !isVirtualTexture(albedo) && albedo.wrapS === "repeat" && albedo.wrapT === "repeat" &&
                slots.slice(1).every((t) => t === null) && !outU.subarray(f + 128, f + 136).some(Boolean)) {
                flags |= 32;   // kMatAntiTile
                this.hasAntiTile = true;
            }
        }
        for (let slot = 0; slot < TEX_SLOTS; slot++) {
            const texture = slots[slot];
            if (!texture) continue;
            this.trackTextureSlot(texture);
            if (texture.channel === 1) flags |= 1 << (16 + slot);
        }
        out.set(base, f);
        out.set([...emission, rayProgram], f + 4);
        out[f + 8] = roughness; out[f + 9] = metalness; out[f + 10] = normalScale; out[f + 11] = occlusion;
        out[f + 12] = material.alphaTest; out[f + 13] = coatWeight; out[f + 14] = coatRoughness; out[f + 15] = ior;
        outU[f + MATERIAL_FLAGS] = flags; outU[f + 17] = model; out[f + 18] = normalScaleY; outU[f + 19] = metalnessView;
        for (let slot = 0; slot < TEX_SLOTS; slot++) {
            const tex = slots[slot];
            // A virtual texture puts its slot word (0xC0000000 | id) where the srv index goes and the heap index of the virtual texture table where the sampler goes.
            const virt = slot <= TEX_EMISSIVE && !(material.alphaTest > 0) && isVirtualTexture(tex) ? VirtualTextureSystem.of(tex).slotWord(tex) : null;
            if (virt !== null) this.hasVirtualSlots = true;
            const gpu = tex && virt === null ? (slot === TEX_NORMAL && baseFilter ?
                this.uploadTexture(tex, true) : this.materialImage(tex)) : null;
            if (slot === TEX_NORMAL && baseFilter && tex) outU[f + NORMAL_FILTER_MODES] = outU[f + NORMAL_FILTER_MODES]! | this.directionWord(tex);
            outU[f + 20 + slot] = virt !== null ? virt : tex && gpu ? tex.sampledIndex(gpu) : INVALID;
            outU[f + 30 + slot] = virt !== null ? VirtualTextureSystem.of(tex as VirtualTexture).tableIndex : tex && gpu ? this.getSampler(tex).index : 0;
            const o = f + 40 + slot * 4;
            if (tex && (gpu || virt !== null)) {
                out[o] = tex.repeat[0]; out[o + 1] = tex.repeat[1]; out[o + 2] = tex.offset[0]; out[o + 3] = tex.offset[1];
                out[f + 116 + slot] = tex.rotation;   // MaterialData.uvRot: uv' = offset + R(rotation) * (repeat * uv), the glTF KHR_texture_transform order
            } else {
                out[o] = 1; out[o + 1] = 1;
            }
        }
        // Only ten slots use uvRot. Keep the last two words for a one-based view and the glTF normal scale.
        if (material instanceof MeshPhysicalMaterial && material.clearcoatNormalMap) {
            outU[f + 126] = this.textureView(material.clearcoatNormalMap, !!coatFilter) + 1;
            out[f + 127] = material.clearcoatNormalScale;
        }
        // Independent extension views retain their own sampler, transform, UV channel and color space.
        if (thicknessMap) outU[f + 132] = this.textureView(thicknessMap) + 1;
        if (specularColorMap) outU[f + 133] = this.textureView(specularColorMap) + 1;
        if (iridescenceThicknessMap) outU[f + 134] = this.textureView(iridescenceThicknessMap) + 1;
        out[f + 80] = transmission; out[f + 81] = thickness; out[f + 82] = attenuationDistance;
        out[f + 83] = material instanceof MeshPhysicalMaterial ? material.dispersion : 0;
        out.set([...attenuationColor, 0], f + 84);
        // Reuse the reserved attenuation word, with zero denoting no view (same convention as coat normal).
        if ((material instanceof MeshPhysicalMaterial || material instanceof OpenPBRMaterial) && material.anisotropyMap)
            outU[f + 87] = this.textureView(material.anisotropyMap) + 1;
        out.set(sheen, f + 88);
        out.set([sheenRoughness, anisotropy, anisotropyAngle, thinFilm], f + 92);
        out.set([thinFilmIor, thinMin, thinMax, specularWeight], f + 96);
        out.set([...specularColor, subsurface], f + 100);
        out.set([...subsurfaceColor, subsurfaceRadius], f + 104);
        out.set([heightScale, detailScale, detailTiling, coatIor], f + 108);
        out.set(material instanceof SlangMaterial && material.raySurface ? material.raySurface.params : modelParams, f + 112);
    }

    materialSlot(material: Material): number | undefined {
        return this.materialIndex.get(material.id);
    }
    setMaterialSlot(material: Material, index: number): void { this.materialIndex.set(material.id, index); }
    clearMaterialSlots(): void { this.materialIndex.clear(); }

    override dispose(): void {
        super.dispose();
        this.table?.dispose(); this.records?.dispose(); this.args?.dispose(); this.visible?.dispose();
        this.table = this.records = null;
        this.args = this.visible = undefined;
        for (const t of this.textures.values()) { t.gpu.dispose(); t.direction?.dispose(); }
        for (const s of this.samplers.values()) s.dispose();
        for (const entry of this.textureViews.values()) entry.gpu.dispose();
        this.textureViews.clear();
        this.frameKeys.clear(); this.tableKeys.clear();
        this.normalDirectionBytes = 0;
        this.boundDirections.clear();
        this.materialImages.clear();
        this.boundVersions.clear();
        this.textures.clear(); this.samplers.clear(); this.materialIndex.clear();
    }
}

/**
 * Packs one instance into `out`/`outU` at `index`. Set useHistory=false for a new instance sharing a moving mesh.
 *
 * @example
 * const out = new Float32Array(meshCount * INSTANCE_FLOATS), outU = new Uint32Array(out.buffer);
 * packInstance(mesh, mesh.matrixWorld, previousWorld.elements, sphere, geometry, materialIndex, 0, out, outU, i);
 */
export function packInstance(
    mesh: Mesh, world: Matrix4, prevWorld: ArrayLike<number>, sphere: { x: number; y: number; z: number; r: number }, geo: GpuGeometry, materialIndex: number,
    extraFlags: number, out: Float32Array, outU: Uint32Array, index: number, useHistory = true, instanceKey = 0,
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
    const contact = mesh.groundContact;
    const channel = (v: number): number => Math.round(Math.min(1, Math.max(0, v)) * 1023);
    out[f + 35] = contact ? (contact.groundY ?? e[13]!) + (contact.offset ?? 0) : 0;
    out[f + 39] = contact && Number.isFinite(contact.depth) ? Math.max(contact.depth, 0) : 0;
    outU[f + 43] = contact ? channel(contact.color.r) | (channel(contact.color.g) << 10) | (channel(contact.color.b) << 20) : 0;
    out[f + 44] = sphere.x; out[f + 45] = sphere.y; out[f + 46] = sphere.z; out[f + 47] = sphere.r;
    outU[f + 48] = geo.vertices.srvIndex;
    outU[f + 49] = geo.indices.srvIndex;
    outU[f + 50] = materialIndex;
    outU[f + 51] = geo.indexCount;
    const material = mesh.material;
    outU[f + 52] = (material.side === DoubleSide ? 1 : 0) | (det < 0 ? 2 : 0) | (material.side === BackSide ? 4 : 0) | (mesh.receiveShadow ? 8 : 0) | (mesh.receiveLocalShadow === false ? 512 : 0) | extraFlags;
    outU[f + 53] = 0;
    outU[f + 54] = useHistory && geo.prevVertices ? geo.prevVertices.srvIndex : 0xffffffff;
    outU[f + 55] = instanceKey;
}
