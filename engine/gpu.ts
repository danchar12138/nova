// L1 GPU API: typed wrappers over the native GPU layer. Resources are bindless: a shader reaches a
// texture, buffer or sampler through a `DescriptorHandle<T>` field of its parameter block, and `dispatch` / `draw` pack
// plain JS values into that block using the layout the Slang compiler reported.
//
// Every wrapper has dispose(). Using an object after dispose() throws NV-HANDLE-0001 and names where it was created;
// dropping one without dispose() is reported as NV-LEAK-0001 when it is garbage collected.

import { native, type ReadbackResult, type TextureDesc as NativeTextureDesc } from "nova-native";
import { display } from "./display";
import { NovaError, callerLocation } from "./errors";
import { packFiniteHalf, halfTable } from "./math/half";

import {
    BufferUsage, DefaultGpuTextureFormat, GpuFormatRoles, MaxGpuParamBytes, TextureUsage,
    type GpuAddress, type GpuBlend, type GpuColorFormat, type GpuCull, type GpuDepthCompare,
    type GpuDepthFormat, type GpuFilter, type GpuTextureFormat, type ParamValues,
} from "./bindings/generated/gpu-contract";

export * from "./bindings/generated/gpu-contract";

// ---- shared base: lifetime tracking -------------------------------------------------------------------------------

interface LeakRecord {
    kind: string;
    name: string;
    created: string;
    id: number;
    disposed: boolean;
}

const leakRegistry = new FinalizationRegistry<LeakRecord>((record) => {
    if (record.disposed) return;
    native.reportLeak(record.kind, record.name, record.created);
    try {
        native.gpuDestroy(record.id);
    } catch {
        // the object may already be gone because the engine shut down or reloaded; nothing left to do
    }
});

/**
 * Anything backed by a native GPU object.
 *
 * @example
 * const buffer = createBuffer({ size: 256, usage: BufferUsage.Storage, name: "counts" });   // every GPU resource is a GpuObject
 * console.log(buffer.name, buffer.createdAt);
 * buffer.dispose();
 */
export abstract class GpuObject {
    /** Debug name shown in logs and captures. */
    readonly name: string;
    /** Opaque native id. Stale ids are rejected by the engine. */
    readonly id: number;
    /** `file:line:col` of the call that created this object. */
    readonly createdAt: string;
    private readonly record: LeakRecord;

    protected constructor(kind: string, id: number, name: string) {
        this.id = id;
        this.name = name;
        this.createdAt = callerLocation();
        this.record = { kind, name, created: this.createdAt, id, disposed: false };
        leakRegistry.register(this, this.record, this.record);
    }

    /** True after dispose(). */
    get disposed(): boolean {
        return this.record.disposed;
    }

    /** Prevents new uses immediately; already recorded draws, dispatches and transfers keep their resources
     * until the GPU finishes the frame. Calling dispose twice is an error. */
    dispose(): void {
        this.alive("dispose");
        this.record.disposed = true;
        leakRegistry.unregister(this.record);
        native.gpuDestroy(this.id);
    }

    /** Keeps this object alive across script hot reloads (otherwise it is released after the reload). */
    persist(on = true): this {
        this.alive("persist");
        native.gpuSetPersistent(this.id, on);
        return this;
    }

    protected alive(what: string): void {
        if (this.record.disposed) {
            throw new NovaError(
                "NV-HANDLE-0001",
                `${this.record.kind} '${this.name}' was used after dispose() (${what}). It was created at ${this.createdAt}.`,
            );
        }
    }
}

// ---- resources ----------------------------------------------------------------------------------------------------

/**
 * Shader-visible view selection: pass `texture.uav` for a `RWTexture2D<...>` field, plain `texture` for `Texture2D<...>`.
 *
 * @example
 * const hud = createTexture({ width: 512, height: 512, format: "rgba8unorm", usage: TextureUsage.Storage | TextureUsage.Sampled });
 * pipeline.dispatchThreads({ output: hud.uav, size: [512, 512] }, [512, 512]);   // `hud.uav` is a UavRef: the shader writes it
 */
export class UavRef {
    constructor(readonly resource: GpuBuffer | GpuTexture) {}
}

/** Creation parameters of a {@link GpuBuffer}. */
export interface BufferDesc {
    /** Size in bytes. */
    size: number;
    /** BufferUsage bits. */
    usage: number;
    /** Bytes per element for `StructuredBuffer<T>`; omit for a raw `ByteAddressBuffer`. */
    stride?: number;
    name?: string;
}

/**
 * A GPU buffer. Storage buffers are reachable from shaders through bindless handles. Call dispose() when done.
 *
 * @example
 * const counts = createBuffer({ size: 4 * 256, usage: BufferUsage.Storage | BufferUsage.CopyDst | BufferUsage.CopySrc, stride: 4, name: "counts" });
 * counts.write(new Uint32Array(256));
 */
export class GpuBuffer extends GpuObject {
    /** Additional textures read through indices in this buffer. Borrowed; replace the list when rewriting the table.
     * Binding this buffer as an SRV records those dependencies for barriers and frame tracing. */
    sampledTextures: readonly GpuTexture[] = [];
    /** Borrowed textures written indirectly (间接写入) via uavIndex entries. When binding this table as an SRV,
     * declares storage dependencies for barriers, alias checks and frame tracing. Update alongside the indices.
     * For a plain index array use {@link GpuBuffer.writeTextureIndices}. */
    storageTextures: readonly GpuTexture[] = [];
    /** Structured element size in bytes, zero for a raw buffer. */
    readonly stride: number;
    readonly size: number;
    readonly usage: number;
    /** Heap index of the read-only view. */
    readonly srvIndex: number;
    /** Heap index of the read-write view (storage buffers). */
    readonly uavIndex: number;

    constructor(desc: BufferDesc) {
        const info = native.gpuCreateBuffer({ ...desc, name: desc.name ?? "buffer" });
        super("GpuBuffer", info.id!, desc.name ?? "buffer");
        this.size = desc.size;
        this.stride = desc.stride ?? 0;
        this.usage = desc.usage;
        this.srvIndex = info.srvIndex!;
        this.uavIndex = info.uavIndex!;
    }

    /** Selects the read-write view for a shader parameter. */
    get uav(): UavRef {
        return new UavRef(this);
    }

    /** Queues an upload in recording order. `offset` and the data byte length must fit this buffer. Empty uploads do nothing. */
    write(data: ArrayBufferView | ArrayBuffer, offset = 0): void {
        this.alive("write");
        native.gpuWriteBuffer(this.id, offset, data);
    }

    /** Write a dense array of 32-bit bindless texture indices (纹理索引表), replacing both dependency lists.
     * Requires Storage and CopyDst. Bind as a read-only StructuredBuffer<uint> (stride 4) or raw ByteAddressBuffer.
     * Use the submitted count in the shader,
     * older trailing bytes are untouched. The shader must use matching texture types and access modes.
     * @example table.writeTextureIndices([a,b], "storage"); // RWTexture2D handles, table itself is read-only
     */
    writeTextureIndices(textures: readonly GpuTexture[], access: "sampled" | "storage"): void {
        this.alive("writeTextureIndices");
        if (!(this.usage & BufferUsage.Storage) || !(this.usage & BufferUsage.CopyDst) || (this.stride !== 4 && this.stride !== 0))
            throw new NovaError("NV-GPU-0007", "writeTextureIndices needs a Storage | CopyDst buffer with stride 4 or raw views");
        if (!Array.isArray(textures) || textures.length * 4 > this.size || (access !== "sampled" && access !== "storage"))
            throw new NovaError("NV-GPU-0007", `writeTextureIndices requires at most ${Math.floor(this.size / 4)} sampled or storage textures`);
        const list = [...textures], write = access === "storage";
        const indices = Uint32Array.from(list, (t, i) => {
            if (!(t instanceof GpuTexture) || t.disposed || !(t.usage & (write ? TextureUsage.Storage : TextureUsage.Sampled)))
                throw new NovaError("NV-GPU-0007", `writeTextureIndices[${i}] requires a live ${access} texture`);
            return write ? t.uavIndex : t.srvIndex;
        });
        if (indices.length) this.write(indices);
        this.sampledTextures = write ? [] : list;
        this.storageTextures = write ? list : [];
    }

    /** Copies `size` bytes at this command into an independent CPU snapshot after GPU completion.
     * The byte range must fit this buffer and be nonempty. Invalid ranges throw before submission.
     * Copies once from mapped GPU staging into private ArrayBuffer storage. Use {@link GpuBuffer.readReusing}
     * to transfer a previous snapshot. Tune idle staging with {@link setReadbackCacheLimit}. */
    read(offset = 0, size = this.size - offset): Promise<ArrayBuffer> {
        this.alive("read");
        return waitReadback(native.gpuReadBuffer(this.id, offset, size)).then((r) => r.data!);
    }

    /** Reuse CPU storage for repeated GPU reads (复用回读内存). Reads storage.byteLength bytes at byte offset.
     * Transfers ownership immediately, detaching storage and ALL its views. Use the returned ArrayBuffer next time.
     * Requires a nonempty fixed transferable ArrayBuffer. Invalid ranges throw before transfer. A GPU failure rejects
     * after transfer and loses the storage. Use {@link GpuBuffer.read} to keep previous snapshots.
     * @example
     * let storage = new ArrayBuffer(4096);
     * storage = await buffer.readReusing(storage, offset);
     * const current = new Float32Array(storage);
     */
    readReusing(storage: ArrayBuffer, offset = 0): Promise<ArrayBuffer> {
        this.alive("readReusing");
        return waitReadback(native.gpuReadBufferReusing(this.id, offset, storage)).then(r => r.data!);
    }
}

/** Creation parameters of a {@link GpuTexture}. See {@link GpuTextureFormat} for all accepted format names. */
export interface TextureDesc extends NativeTextureDesc {
    /** Texels. */
    width: number;
    /** Texels. */
    height: number;
}

/** A GPU texture (GPU 纹理, 2D, array or 3D). Use {@link GpuTexture.read} for raw bytes or
 * {@link GpuTexture.readFloats} for float channels. Call dispose() when done. */
export class GpuTexture extends GpuObject {
    /** Depth in texels, one for 2D textures. */
    readonly depth: number;
    /** Number of layers, one for non-array textures. */
    readonly arrayLayers: number;
    readonly width: number;
    readonly height: number;
    readonly format: GpuTextureFormat;
    readonly mipLevels: number;
    /** Requested TextureUsage flags. */
    readonly usage: number;
    /** Additional sRGB-decoding sampled view, null unless requested via srgbView. */
    readonly srgbIndex: number | null;
    /** Heap index of the sampled view. */
    readonly srvIndex: number;
    /** Heap index of the storage view (only when created with TextureUsage.Storage). */
    readonly uavIndex: number;

    constructor(desc: TextureDesc) {
        const info = native.gpuCreateTexture({ ...desc, name: desc.name ?? "texture" });
        super("GpuTexture", info.id!, desc.name ?? "texture");
        this.width = desc.width;
        this.height = desc.height;
        this.depth = desc.depth ?? 1;
        this.arrayLayers = desc.arrayLayers ?? 1;
        this.format = desc.format ?? DefaultGpuTextureFormat;
        this.mipLevels = desc.mipLevels ?? 1;
        this.usage = desc.usage ?? TextureUsage.Sampled;
        this.srgbIndex = desc.srgbView ? info.srgbIndex! : null;
        this.srvIndex = info.srvIndex!;
        this.uavIndex = info.uavIndex!;
    }

    /** Selects the storage view for a shader parameter. */
    get uav(): UavRef {
        return new UavRef(this);
    }

    /** Queues one mip of one array layer, or all depth slices of a 3D mip. rowPitch is in
     * bytes (0 is tightly packed). Volume slices follow rowPitch * mipHeight bytes apart.
     * Invalid dimensions, layers, row pitch or truncated data throw before queuing.
     */
    write(data: ArrayBufferView | ArrayBuffer, options: { mip?: number; layer?: number; rowPitch?: number } = {}): void {
        this.alive("write");
        native.gpuWriteTexture(this.id, options.mip ?? 0, options.layer ?? 0, options.rowPitch ?? 0, data);
    }

    /**
     * Clears a color texture to the given color (components 0..1), or a depth texture to `depth` (1 = far for normal Z,
     * 0 = far for the reverse-Z buffers of the built-in renderer), in recording order.
     */
    clear(color: readonly [number, number, number, number] = [0, 0, 0, 1], depth = 1): void {
        this.alive("clear");
        native.gpuClearTexture(this.id, color[0], color[1], color[2], color[3], depth);
    }

    /** Read raw bytes (纹理数据读回) at mip 0, first layer and slice (about two frames later). For packed floating-point
     * pixels use {@link GpuTexture.readFloats}. Pass RGBA8 results to {@link encodePng} for export or cropping. */
    read(): Promise<TextureReadback> {
        this.alive("read");
        return waitReadback(native.gpuReadTexture(this.id)).then((r) => ({
            width: r.width!,
            height: r.height!,
            rowPitch: r.rowPitch!,
            format: r.format!,
            data: r.data!,
        }));
    }

    /** Read HDR pixels, motion or depth (浮点纹理回读、运动向量) as tightly packed float32, row-major from top left.
     * Accepts 2D R/RG/RGBA 16float or 32float and depth32float at mip 0. Keeps all channels and original
     * units, including signed zero and nonfinite values. "rgb" explicitly drops alpha from RGBA for {@link encodeExrFloat}.
     * No tone mapping or depth linearization. One asynchronous {@link GpuTexture.read} plus up to four CPU bytes
     * per returned component. Half conversion shares a lazy 256 KiB lookup table with mesh colors. Keep ticking.
     * Returns the texture's source format, dimensions, channel count and independent pixels.
     * @example
     * const rgb = await renderer.sceneColor.readFloats("rgb");
     * const exr = encodeExrFloat(rgb);
     */
    async readFloats(selection: "all" | "rgb" = "all"): Promise<{ width: number; height: number; format: GpuTextureFormat; channels: number; pixels: Float32Array }> {
        this.alive("readFloats");
        const match = /^(r|rg|rgba)(16|32)float$/.exec(this.format);
        if ((!match && this.format !== "depth32float") || this.depth !== 1 || this.arrayLayers !== 1)
            throw new NovaError("NV-GPU-0007", `readFloats needs 2D r/rg/rgba 16float or 32float, or depth32float. Got ${this.format}. See GpuTexture.read for raw bytes`);
        const source = match?.[1]?.length ?? 1, half = match?.[2] === "16";
        if (selection !== "all" && !(selection === "rgb" && source === 4))
            throw new NovaError("NV-GPU-0007", "readFloats expects all, or rgb for an RGBA texture");
        const { data, width, height, rowPitch } = await this.read();
        const channels = selection === "rgb" ? 3 : source, stride = rowPitch / (half ? 2 : 4);
        const format = this.format;
        if (!half && channels === source && stride === width * source)
            return { width, height, format, channels, pixels: new Float32Array(data) };
        const pixels = new Float32Array(width * height * channels);
        if (half) {
            const table = halfTable(), words = new Uint16Array(data);
            let out = 0;
            for (let y = 0; y < height; y++) {
                const end = y * stride + width * source;
                if (source === channels) {
                    for (let i = y * stride; i < end; i++) pixels[out++] = table[words[i]!]!;
                } else {
                    for (let i = y * stride; i < end; i += 4) {
                        pixels[out++] = table[words[i]!]!; pixels[out++] = table[words[i+1]!]!; pixels[out++] = table[words[i+2]!]!;
                    }
                }
            }
        } else {
            const values = new Float32Array(data);
            for (let y = 0; y < height; y++) {
                if (source === channels) pixels.set(values.subarray(y*stride, y*stride + width*source), y*width*channels);
                else for (let x = 0; x < width; x++) {
                    const i = y*stride + 4*x, j = (y*width + x)*3;
                    pixels[j] = values[i]!; pixels[j+1] = values[i+1]!; pixels[j+2] = values[i+2]!;
                }
            }
        }
        return { width, height, format, channels, pixels };
    }
}

/** The result of {@link GpuTexture.read}: raw texels with their layout. {@link encodePng} accepts RGBA8 directly. */
export interface TextureReadback {
    width: number;
    height: number;
    /** Bytes between rows, including zero padding. BC formats use ceil(height / 4) rows of 4x4 blocks. */
    rowPitch: number;
    /** Native format name, e.g. RGBA8_UNORM for rgba8unorm. */
    format: string;
    data: ArrayBuffer;
}

/** Creation parameters of a {@link GpuSampler}. */
export interface SamplerDesc {
    filter?: GpuFilter;
    address?: GpuAddress;
    /** Texel minification filter. Omitted uses filter (whose default is linear). */
    minFilter?: GpuFilter;
    /** Texel magnification filter. Omitted uses filter. */
    magFilter?: GpuFilter;
    /** Filter between mip levels. Omitted uses filter. */
    mipFilter?: GpuFilter;
    /** U address mode. Omitted uses address (whose default is clamp). */
    addressU?: GpuAddress;
    /** V address mode. Omitted uses address. */
    addressV?: GpuAddress;
    /** W address mode for volume textures. Omitted uses address. */
    addressW?: GpuAddress;
    /** Unitless tap cap, 1..16, used only when min/mag/mip are all linear. */
    maxAnisotropy?: number;
    name?: string;
}

/**
 * A texture sampler, bindless like textures. Call dispose() when done.
 *
 * @example
 * const sampler = new GpuSampler({ filter: "linear", addressU: "repeat", addressV: "clamp", minFilter: "nearest" });
 * pipeline.dispatchThreads({ samp: sampler, size: [w, h] }, [w, h]);   // samplers are passed like any shader parameter
 */
export class GpuSampler extends GpuObject {
    /** Index in the sampler heap. */
    readonly index: number;

    constructor(desc: SamplerDesc = {}) {
        const info = native.gpuCreateSampler({ ...desc, name: desc.name ?? "sampler" });
        super("GpuSampler", info.id!, desc.name ?? "sampler");
        this.index = info.srvIndex!;
    }
}

// ---- readbacks ----------------------------------------------------------------------------------------------------

const pendingReadbacks = new Map<number, { resolve: (r: ReadbackResult) => void; reject: (e: Error) => void }>();

function waitReadback(ticket: number): Promise<ReadbackResult> {
    return new Promise((resolve, reject) => pendingReadbacks.set(ticket, { resolve, reject }));
}

/**
 * Called once per frame by nova/app: delivers finished readbacks.
 *
 * @example
 * const pending = counts.read();   // resolves once the copy is finished
 * pollReadbacks();                 // nova/app calls this every frame; it hands finished readbacks to their promises
 */
export function pollReadbacks(): void {
    if (pendingReadbacks.size === 0) return;
    for (const result of native.gpuPollReadbacks()) {
        const waiter = pendingReadbacks.get(result.ticket!);
        if (!waiter) continue;
        pendingReadbacks.delete(result.ticket!);
        if (result.failed) waiter.reject(new NovaError("NV-GPU-0007", "the GPU readback failed (see the log)"));
        else waiter.resolve(result);
    }
}

// ---- parameter blocks ---------------------------------------------------------------------------------------------

interface LayoutNode {
    kind: "struct" | "array" | "vector" | "matrix" | "scalar" | "handle";
    size: number;
    offset?: number;
    name?: string;
    scalar?: string;
    count?: number;
    stride?: number;
    rows?: number;
    cols?: number;
    columnMajor?: boolean;
    element?: LayoutNode;
    fields?: LayoutNode[];
}

interface PackContext {
    reads: Set<number>;
    writes: Set<number>;
}

function isBindable(value: unknown): value is GpuBuffer | GpuTexture | GpuSampler | UavRef | GpuAccelStruct {
    return value instanceof GpuBuffer || value instanceof GpuTexture || value instanceof GpuSampler || value instanceof UavRef || value instanceof GpuAccelStruct;
}

function writeScalar(view: DataView, offset: number, scalar: string | undefined, value: number, path: string): void {
    switch (scalar) {
        case "float": view.setFloat32(offset, value, true); break;
        case "int": view.setInt32(offset, value, true); break;
        case "uint": view.setUint32(offset, value >>> 0, true); break;
        case "bool": view.setUint32(offset, value ? 1 : 0, true); break;
        case "half":
            if (!Number.isFinite(value) || Math.abs(value) > 65504) {
                throw new NovaError("NV-GPU-0007", `parameter '${path}' needs finite half values in [-65504, 65504]`);
            }
            view.setUint16(offset, packFiniteHalf(value), true);
            break;
        case "int16":
        case "uint16":
            view.setUint16(offset, value & 0xffff, true);
            break;
        default:
            throw new NovaError("NV-GPU-0007", `parameter scalar type '${scalar}' is not supported in a parameter block`);
    }
}

function scalarSize(scalar: string | undefined): number {
    return scalar === "half" || scalar === "int16" || scalar === "uint16" ? 2 : 4;
}

function numbersOf(value: unknown, path: string): ArrayLike<number> {
    if (Array.isArray(value) || ArrayBuffer.isView(value)) return value as ArrayLike<number>;
    throw new NovaError("NV-GPU-0007", `parameter '${path}' must be an array of numbers, got ${describe(value)}`);
}

function describe(value: unknown): string {
    if (value === undefined) return "undefined";
    if (value === null) return "null";
    if (Array.isArray(value)) return "an array";
    return typeof value === "object" ? `an object (${(value as object).constructor?.name ?? "Object"})` : `a ${typeof value}`;
}

function packHandle(view: DataView, offset: number, value: unknown, path: string, ctx: PackContext): void {
    if (!isBindable(value)) {
        throw new NovaError(
            "NV-GPU-0007",
            `parameter '${path}' is a resource handle: pass a GpuTexture, GpuBuffer or GpuSampler (use \`.uav\` for read-write views), got ${describe(value)}`,
        );
    }
    let index: number;
    if (value instanceof GpuSampler) {
        index = value.index;
    } else if (value instanceof UavRef) {
        value.resource["alive"]("bind as UAV");
        index = value.resource.uavIndex;
        if (index === 0xffffffff) {
            throw new NovaError("NV-GPU-0007", `parameter '${path}': '${value.resource.name}' has no read-write view; create it with the Storage usage bit`);
        }
        ctx.writes.add(value.resource.id);
    } else if (value instanceof GpuAccelStruct) {
        value["alive"]("bind as acceleration structure");
        index = value.srvIndex;
        if (index === 0xffffffff) throw new NovaError("NV-GPU-0007", `parameter '${path}': a BLAS cannot be bound to a shader, bind the TLAS`);
        ctx.reads.add(value.id);
    } else {
        value["alive"]("bind as SRV");
        index = value.srvIndex;
        if (index === 0xffffffff) {
            throw new NovaError("NV-GPU-0007", `parameter '${path}': '${value.name}' has no read-only view`);
        }
        ctx.reads.add(value.id);
        if (value instanceof GpuBuffer) for (const texture of value.sampledTextures) {
            texture["alive"](`sample through ${path}`);
            if (texture.srvIndex === 0xffffffff) throw new NovaError("NV-GPU-0007", `texture '${texture.name}' in '${path}' requires Sampled usage`);
            ctx.reads.add(texture.id);
        }
        if (value instanceof GpuBuffer) for (const texture of value.storageTextures) {
            texture["alive"](`write through ${path}`);
            if (texture.uavIndex === 0xffffffff) throw new NovaError("NV-GPU-0007", `texture '${texture.name}' in '${path}' requires Storage usage`);
            ctx.writes.add(texture.id);
        }
    }
    view.setUint32(offset, index, true);
    view.setUint32(offset + 4, 0, true);
}

function packNode(view: DataView, base: number, node: LayoutNode, value: unknown, path: string, ctx: PackContext): void {
    switch (node.kind) {
        case "struct": {
            if (typeof value !== "object" || value === null || Array.isArray(value)) {
                throw new NovaError("NV-GPU-0007", `parameter '${path}' must be an object, got ${describe(value)}`);
            }
            const fields = node.fields ?? [];
            const known = new Set(fields.map((f) => f.name));
            for (const key of Object.keys(value)) {
                if (!known.has(key)) {
                    throw new NovaError(
                        "NV-GPU-0007",
                        `parameter '${path ? path + "." : ""}${key}' does not exist in the shader. Fields: ${fields.map((f) => f.name).join(", ") || "(none)"}`,
                    );
                }
            }
            for (const field of fields) {
                const fieldPath = path ? `${path}.${field.name}` : field.name!;
                const fieldValue = (value as Record<string, unknown>)[field.name!];
                // Omitted fields stay zero. Handles lower to a plain uint2, so a missing resource cannot be told from a
                // missing vector here; the shader then reads heap slot 0.
                if (fieldValue === undefined) continue;
                packNode(view, base + (field.offset ?? 0), field, fieldValue, fieldPath, ctx);
            }
            return;
        }
        case "scalar":
            if (typeof value === "boolean") value = value ? 1 : 0;
            if (typeof value !== "number") throw new NovaError("NV-GPU-0007", `parameter '${path}' must be a number, got ${describe(value)}`);
            writeScalar(view, base, node.scalar, value, path);
            return;
        case "vector": {
            // A uint2 doubles as the lowering of DescriptorHandle<T>, so a resource is accepted wherever a uint2 is.
            if (isBindable(value)) {
                if (node.scalar !== "uint" || node.count !== 2) {
                    throw new NovaError("NV-GPU-0007", `parameter '${path}' is not a uint2 resource handle`);
                }
                packHandle(view, base, value, path, ctx);
                return;
            }
            const values = numbersOf(value, path);
            if (values.length !== node.count) {
                throw new NovaError("NV-GPU-0007", `parameter '${path}' needs ${node.count} numbers, got ${values.length}`);
            }
            const step = scalarSize(node.scalar);
            for (let i = 0; i < values.length; i++) writeScalar(view, base + i * step, node.scalar, values[i], path);
            return;
        }
        case "matrix": {
            // JS matrices are flat column-major (like Three.js); the shader layout decides the in-memory order.
            const values = numbersOf(value, path);
            const rows = node.rows!, cols = node.cols!;
            if (values.length !== rows * cols) {
                throw new NovaError("NV-GPU-0007", `parameter '${path}' needs ${rows * cols} numbers (column-major), got ${values.length}`);
            }
            const step = scalarSize(node.scalar);
            for (let c = 0; c < cols; c++) {
                for (let r = 0; r < rows; r++) {
                    const v = values[c * rows + r];
                    const major = node.columnMajor === false ? r : c, minor = node.columnMajor === false ? c : r;
                    writeScalar(view, base + major * node.stride! + minor * step, node.scalar, v, path);
                }
            }
            return;
        }
        case "array": {
            if (!Array.isArray(value) && !ArrayBuffer.isView(value)) {
                throw new NovaError("NV-GPU-0007", `parameter '${path}' must be an array, got ${describe(value)}`);
            }
            const items = value as ArrayLike<unknown>;
            if (items.length > node.count!) {
                throw new NovaError("NV-GPU-0007", `parameter '${path}' has ${items.length} elements, the shader array holds ${node.count}`);
            }
            for (let i = 0; i < items.length; i++) {
                packNode(view, base + i * node.stride!, node.element!, items[i], `${path}[${i}]`, ctx);
            }
            return;
        }
        case "handle":
            packHandle(view, base, value, path, ctx);
            return;
    }
}

interface Packed {
    bytes: Uint8Array;
    reads: number[];
    writes: number[];
}

function packParams(layout: LayoutNode, values: ParamValues | undefined): Packed {
    if (!Number.isSafeInteger(layout.size) || layout.size < 0)
        throw new NovaError("NV-GPU-0007", `Invalid reflected b0 size ${layout.size} for '${layout.name}'`);
    const size = Math.ceil(layout.size / 4) * 4;
    if (size > MaxGpuParamBytes) {
        throw new NovaError("NV-GPU-0007", `b0 '${layout.name}' needs ${size} bytes, limit ${MaxGpuParamBytes} bytes. ` +
            "Move large fields to a GpuBuffer and pass a DescriptorHandle<StructuredBuffer<T>>. See MaxGpuParamBytes.");
    }
    const buffer = new ArrayBuffer(size);
    const ctx: PackContext = { reads: new Set(), writes: new Set() };
    if (values !== undefined) packNode(new DataView(buffer), 0, layout, values, "", ctx);
    for (const id of ctx.writes) if (ctx.reads.has(id))
        throw new NovaError("NV-GPU-0007", `Resource ${id} is both sampled and writable in one pass; use separate images or a single storage view`);
    return { bytes: new Uint8Array(buffer), reads: [...ctx.reads], writes: [...ctx.writes] };
}

// ---- ray tracing --------------------------------------------------------------------------------------------------

/**
 * True when the GPU supports DXR 1.1 (acceleration structures and inline ray queries from compute shaders).
 *
 * @example
 * renderer.mode = rayTracingSupported() ? "hybrid" : "raster";
 */
export function rayTracingSupported(): boolean {
    return native.gpuRayTracingSupported();
}

/** Creation parameters of a bottom level {@link GpuAccelStruct}: one triangle mesh. */
export interface BlasDesc {
    /** Vertices: `float3` position first in every `vertexStride` bytes. Created with `BufferUsage.AccelInput`. */
    vertexBuffer: GpuBuffer;
    vertexCount: number;
    vertexStride: number;
    vertexOffset?: number;
    /** `uint32` indices (`BufferUsage.AccelInput`). */
    indexBuffer: GpuBuffer;
    indexCount: number;
    indexOffset?: number;
    /** False when ray queries must see alpha tested triangles as candidates (`CANDIDATE_NON_OPAQUE_TRIANGLE`). Default true. */
    opaque?: boolean;
    /** Allows {@link GpuAccelStruct.build} with `update = true` (a refit in place, for vertices that move). Slightly slower to trace. */
    allowUpdate?: boolean;
    name?: string;
}

/** One instance of a BLAS in a top level structure. */
export interface TlasInstance {
    blas: GpuAccelStruct;
    /** 3x4 object to world matrix, row-major (12 numbers) or a column-major 4x4 (16 numbers, like `Matrix4.elements`). */
    transform: ArrayLike<number>;
    /** Returned by `RayQuery.CommittedInstanceID()`; at most 24 bits. */
    id: number;
    /** Bit 0: no triangle culling, bit 1: force opaque, bit 2: force non-opaque. */
    flags?: number;
}

/**
 * A ray tracing acceleration structure: a BLAS holds a triangle mesh, a TLAS holds instances of BLASes. Shaders trace rays with
 * `RayQuery` against a TLAS passed as a parameter (`DescriptorHandle<RaytracingAccelerationStructure>`).
 *
 * @example
 * const blas = GpuAccelStruct.blas({ vertexBuffer, vertexCount, vertexStride: 64, indexBuffer, indexCount });
 * const tlas = GpuAccelStruct.tlas(1024);
 * blas.build();
 * tlas.build([{ blas, transform: matrix.elements, id: 0 }]);
 */
export class GpuAccelStruct extends GpuObject {
    /** Heap index of a TLAS (0xffffffff for a BLAS). */
    readonly srvIndex: number;
    readonly top: boolean;
    /** Largest number of instances a TLAS can hold. */
    readonly maxInstances: number;

    private constructor(desc: Record<string, unknown>, top: boolean, maxInstances: number) {
        const info = native.gpuCreateAccelStruct(desc as never);
        super("GpuAccelStruct", info.id!, (desc.name as string) ?? "accel struct");
        this.srvIndex = info.srvIndex!;
        this.top = top;
        this.maxInstances = maxInstances;
    }

    /** Creates a BLAS; call {@link build} before it is used. */
    static blas(desc: BlasDesc): GpuAccelStruct {
        return new GpuAccelStruct({
            kind: "blas", vertexBuffer: desc.vertexBuffer.id, vertexOffset: desc.vertexOffset ?? 0, vertexCount: desc.vertexCount,
            vertexStride: desc.vertexStride, indexBuffer: desc.indexBuffer.id, indexOffset: desc.indexOffset ?? 0, indexCount: desc.indexCount,
            opaque: desc.opaque ?? true, allowUpdate: desc.allowUpdate ?? false, name: desc.name ?? "blas",
        }, false, 0);
    }

    /** Creates a TLAS with room for `maxInstances` instances. */
    static tlas(maxInstances: number, name = "tlas", allowUpdate = false): GpuAccelStruct {
        return new GpuAccelStruct({ kind: "tlas", maxInstances, allowUpdate, name }, true, maxInstances);
    }

    /**
     * Records the build of a BLAS, or the rebuild of a TLAS from `instances` (executed in recording order, before later dispatches).
     * `update` refits the structure built before in place (created with `allowUpdate`): a BLAS after its vertices moved, a TLAS after
     * instance transforms changed (same instances in the same order).
     */
    build(instances: readonly TlasInstance[] = [], update = false): void {
        this.alive("build");
        if (!this.top) {
            native.gpuBuildAccelStruct(this.id, { tlas: 0, transforms: [], blas: [], ids: [], flags: [], update } as never);
            return;
        }
        if (instances.length > this.maxInstances) {
            throw new NovaError("NV-GPU-0007", `TLAS '${this.name}' holds ${this.maxInstances} instances, ${instances.length} were given`);
        }
        const n = instances.length;
        const transforms = new Float32Array(n * 12);
        const blas = new Array<number>(n), ids = new Uint32Array(n), flags = new Uint32Array(n);
        for (let i = 0; i < n; i++) {
            const inst = instances[i]!, t = inst.transform;
            inst.blas["alive"]("instance of a TLAS");
            const o = i * 12;
            if (t.length === 16) {   // column-major 4x4: element (row r, column c) is t[c * 4 + r]
                for (let r = 0; r < 3; r++) for (let c = 0; c < 4; c++) transforms[o + r * 4 + c] = t[c * 4 + r]!;
            } else {
                for (let k = 0; k < 12; k++) transforms[o + k] = t[k]!;
            }
            blas[i] = inst.blas.id;
            ids[i] = inst.id;
            flags[i] = inst.flags ?? 0;
        }
        this.buildPacked({ transforms, blas, ids, flags }, update);
    }

    /**
     * Like {@link build} for a TLAS, from instances already packed into arrays (no per-instance objects: the way to feed tens of thousands of
     * instances every frame). `transforms` holds 12 numbers per instance (row-major 3x4), `blas` the `id` of each instance's BLAS.
     * `sameInstances` (with `update`): the instances are the ones of the last full call, only `transforms` is read and the other arrays are not sent.
     *
     * @example
     * tlas.buildPacked({ transforms, blas, ids, flags });                  // full build
     * tlas.buildPacked({ transforms, blas, ids, flags }, true, true);      // later frames: the objects moved, nothing else changed
     */
    buildPacked(packed: { transforms: Float32Array; blas: ArrayLike<number>; ids: Uint32Array; flags: Uint32Array }, update = false, sameInstances = false): void {
        this.alive("build");
        if (!this.top) throw new NovaError("NV-GPU-0007", `'${this.name}' is a BLAS: buildPacked is for a TLAS`);
        if (packed.ids.length > this.maxInstances) {
            throw new NovaError("NV-GPU-0007", `TLAS '${this.name}' holds ${this.maxInstances} instances, ${packed.ids.length} were given`);
        }
        if (sameInstances && update) {
            // only the transforms travel: the engine keeps the BLAS ids, instance ids and flags of the last full build
            native.gpuBuildAccelStruct(this.id, { tlas: this.id, transforms: packed.transforms, blas: [], ids: new Uint32Array(0), flags: new Uint32Array(0), update } as never);
            return;
        }
        native.gpuBuildAccelStruct(this.id, { tlas: this.id, transforms: packed.transforms, blas: packed.blas, ids: packed.ids, flags: packed.flags, update } as never);
    }
}

// ---- pipelines ----------------------------------------------------------------------------------------------------

/** Creation parameters of a {@link ComputePipeline}. See {@link MaxGpuParamBytes} for the reflected b0 limit and buffer alternative. */
export interface ComputePipelineDesc {
    /** Slang entry and module imports search project `shaders/` before engine `shaders/`.
     * 替换着色器模块时，只需在项目放置同路径文件。For `import nova.shadowdata` use `shaders/nova/shadowdata.slang`.
     * This affects every importing pipeline, including built-in passes. Preserve their bindings and data layout.
     * Adding, editing or removing overrides triggers hot reload. Check {@link shaderSources} and re-record packages. */
    file: string;
    /** Entry point name; defaults to "main". */
    entry?: string;
    name?: string;
    /** Preprocessor macros of the shader, "NAME" or "NAME=value" (variants of one shader file). */
    defines?: string[];
}

/** 着色器来源、模块覆盖与热重载。Inspect installed GPU pipelines, by requested file or installed source (including imports).
 * `sources` starts with the actual entry, followed by compiler dependencies. `shaders/` belongs to the
 * project, `engine:shaders/` to the engine. Packaged bytecode omits source paths and reports null.
 * A failed reload leaves the previous version and files active. This reports installed code, not draws.
 * `ctl perf.get sources=true` links the last blit to recorded writers by frame, command index and pipeline version.
 * `commands` counts the current packet before that blit. Earlier writers can have zero commands. The trace follows
 * direct texture bindings, not pixel coverage. Expired or unobserved inputs are marked `expired` or `unresolved`.
 * See {@link ComputePipelineDesc.file} for import precedence.
 * @example console.log(shaderSources("nova/resolve.slang").map(p => p.sources));
 */
export function shaderSources(file?: string): {
    id: number; name: string; file: string; defines: string[]; version: number;
    origin: "compiled" | "cache" | "engine-cache" | "prebuilt" | "package"; sources: string[] | null;
}[] {
    const rows = nativeService("gpu.shaders", {}).pipelines as ReturnType<typeof shaderSources>;
    if (file === undefined) return rows;
    const path = file.replaceAll("\\", "/");
    return rows.filter(row => row.file === file || row.sources?.some(s => s === path || s === `shaders/${path}` || s === `engine:shaders/${path}`));
}

/** Tracks a pipeline's parameter layout, which a shader hot reload may change. */
class PipelineLayout {
    private version: number;
    private layout: LayoutNode;
    threadGroup: readonly [number, number, number];

    constructor(private readonly id: number, info: { layoutJson?: string; threadGroup?: number[] }) {
        this.version = native.gpuPipelineVersion(id);
        this.layout = JSON.parse(info.layoutJson ?? "{}") as LayoutNode;
        const tg = info.threadGroup ?? [1, 1, 1];
        this.threadGroup = [tg[0] ?? 1, tg[1] ?? 1, tg[2] ?? 1];
    }

    /** The current layout; re-reads it when the shader was hot reloaded since the last call. */
    current(): LayoutNode {
        const version = native.gpuPipelineVersion(this.id);
        if (version !== this.version) {
            const info = native.gpuPipelineInfo(this.id);
            this.version = version;
            this.layout = JSON.parse(info.layoutJson ?? "{}") as LayoutNode;
            const tg = info.threadGroup ?? [1, 1, 1];
            this.threadGroup = [tg[0] ?? 1, tg[1] ?? 1, tg[2] ?? 1];
        }
        return this.layout;
    }
}

/** A compiled Slang compute shader. Its shader file is watched: edits recompile it in place (hot reload).
 * Creation and reload reject reflected b0 layouts above {@link MaxGpuParamBytes}.
 * @example const kernel: ComputePipeline = createComputePipeline({ file: "input.slang", entry: "main" });
 */
export class ComputePipeline extends GpuObject {
    private readonly tracked: PipelineLayout;

    /** Threads per group declared by `[numthreads(x, y, z)]` (updated by shader hot reloads). */
    get threadGroup(): readonly [number, number, number] {
        this.alive("threadGroup");
        this.tracked.current();
        return this.tracked.threadGroup;
    }

    /** Validates the reflected b0 layout against {@link MaxGpuParamBytes} before installation. */
    constructor(desc: ComputePipelineDesc) {
        const info = native.gpuCreateComputePipeline({ ...desc, name: desc.name ?? desc.file });
        super("ComputePipeline", info.id!, desc.name ?? desc.file);
        this.tracked = new PipelineLayout(info.id!, info);
    }

    /**
     * Records a dispatch of `groups` thread groups. `params` fills b0 by field name. See {@link MaxGpuParamBytes} for the byte limit and buffer alternative.
     * Resources passed through `.uav` count as written, all other resources as read (for barriers).
     */
    dispatch(params: ParamValues | undefined, groups: readonly [number, number?, number?]): void {
        this.recordDispatch(params, groups, false);
    }

    private recordDispatch(params: ParamValues | undefined, counts: readonly [number, number?, number?], threads: boolean): void {
        this.alive("dispatch");
        const packed = packParams(this.tracked.current(), params);
        // The layout and thread dimensions must come from the same pipeline version, even on the first dispatch after a reload.
        const [x, y = 1, z = 1] = counts;
        const [gx, gy, gz] = this.tracked.threadGroup;
        native.gpuDispatch(this.id, packed.bytes, threads ? Math.ceil(x / gx) : x, threads ? Math.ceil(y / gy) : y,
            threads ? Math.ceil(z / gz) : z, packed.reads, packed.writes);
    }

    /**
     * Records a dispatch whose group counts are three uint32 values (x, y, z) read from `buffer` at byte `offset` when the GPU gets here; the
     * buffer needs the Indirect usage and is typically written by an earlier compute pass. See {@link MaxGpuParamBytes} for the separate b0 budget.
     */
    dispatchIndirect(params: ParamValues | undefined, buffer: GpuBuffer, offset = 0): void {
        this.alive("dispatchIndirect");
        buffer["alive"]("dispatchIndirect buffer");
        const packed = packParams(this.tracked.current(), params);
        native.gpuDispatchIndirect(this.id, packed.bytes, buffer.id, offset, packed.reads, packed.writes);
    }

    /** Like dispatch, but takes the number of threads (texels) to cover and rounds the group count up. The same {@link MaxGpuParamBytes} applies. */
    dispatchThreads(params: ParamValues | undefined, threads: readonly [number, number?, number?]): void {
        this.recordDispatch(params, threads, true);
    }
}

/** Creation parameters of a {@link GraphicsPipeline}. See {@link MaxGpuParamBytes} for the reflected b0 limit and buffer alternative. */
export interface GraphicsPipelineDesc {
    /** Same Slang entry and import precedence as {@link ComputePipelineDesc.file}. */
    file: string;
    /** Vertex path: `draw({ vertexCount })`. Exclusive with meshEntry. */
    vertexEntry?: string;
    /** Mesh path: `draw({ groups })`. Exclusive with vertexEntry. */
    meshEntry?: string;
    amplificationEntry?: string;
    pixelEntry: string;
    /** {@link GpuColorFormat} per render target. Use [] for depth-only rendering. */
    colorFormats?: GpuColorFormat[];
    /** {@link GpuDepthFormat} matching the depth target. Omit when no depth target is bound. */
    depthFormat?: GpuDepthFormat;
    cull?: GpuCull;
    blend?: GpuBlend;
    depthTest?: boolean;
    depthWrite?: boolean;
    depthCompare?: GpuDepthCompare;
    /** Vertex path: adds a per-instance input `uint instance : INSTANCE` that reads `DrawOptions.instanceBuffer` (use with `indirect` draws). */
    instanceInput?: boolean;
    name?: string;
    /** Unitless Slang macros (NAME or NAME=value), shared by all stages of this pipeline variant.
     * @example
     * const p = createGraphicsPipeline({ file: "graphics-variant.slang", vertexEntry: "vsMain", pixelEntry: "psMain", defines: ["LEVEL=2"] });
     */
    defines?: string[];
}

/** Where and how a {@link GraphicsPipeline.draw} call renders. */
export interface DrawOptions {
    /** Render targets; must match the pipeline's colorFormats. */
    targets: readonly GpuTexture[];
    depth?: GpuTexture;
    /** Vertex path. */
    vertexCount?: number;
    instanceCount?: number;
    /** Mesh path: thread groups to launch. */
    groups?: readonly [number, number?, number?];
    /** (Mesh path with `indirect`: `count` dispatches from 12-byte {x, y, z} records.) */
    /** Per-instance uint32 values for pipelines created with `instanceInput` (a Vertex buffer); draw k reads element `startInstance` of its record. */
    instanceBuffer?: GpuBuffer;
    /** Byte offset into `instanceBuffer`. */
    instanceBufferOffset?: number;
    /** Executes `count` draws from 16-byte records {vertexCount, instanceCount, startVertex, startInstance} (mesh path: 12-byte {x, y, z} group counts) in an Indirect buffer (written by a compute shader). */
    indirect?: { buffer: GpuBuffer; count: number; offset?: number };
    /** Clear the targets to this color before drawing. */
    clearColor?: readonly [number, number, number, number];
    /** Clear the depth target to this value (1 = far) before drawing. */
    clearDepth?: number;
}

/**
 * A compiled Slang raster pipeline: vertex + pixel, or mesh (+ amplification) + pixel. Hot reloads like {@link ComputePipeline}.
 * Creation and reload reject reflected b0 layouts above {@link MaxGpuParamBytes}.
 *
 * @example
 * const triangle = new GraphicsPipeline({ file: "triangle.slang", meshEntry: "meshMain", pixelEntry: "pixelMain", colorFormats: ["rgba8unorm"], cull: "none" });
 * // draw it from a render graph: new RenderGraph().raster("triangle", triangle, () => ({ time: time.elapsed }), { ... })
 */
export class GraphicsPipeline<const F extends GpuTextureFormat = GpuColorFormat> extends GpuObject {
    private readonly tracked: PipelineLayout;

    /** Checks live texture formats against {@link GpuColorFormat} and validates the shader against {@link MaxGpuParamBytes}. */
    constructor(desc: Omit<GraphicsPipelineDesc, "colorFormats"> & {
        colorFormats?: (F & (GpuTextureFormat extends F ? unknown : GpuColorFormat))[];
    }) {
        const colorFormats: GpuTextureFormat[] | undefined = desc.colorFormats;
        if (colorFormats && !colorFormats.every((f): f is GpuColorFormat => GpuFormatRoles[f] === "Color")) {
            throw new NovaError("NV-GPU-0007", `GraphicsPipelineDesc.colorFormats [${colorFormats}] must use GpuColorFormat. Use depthFormat for a depth attachment.`);
        }
        const info = native.gpuCreateGraphicsPipeline({ ...desc, colorFormats, name: desc.name ?? desc.file });
        super("GraphicsPipeline", info.id!, desc.name ?? desc.file);
        this.tracked = new PipelineLayout(info.id!, info);
    }

    /** Record a draw with reflected b0 values. See {@link MaxGpuParamBytes} for the byte limit and buffer alternative. */
    draw(params: ParamValues | undefined, options: DrawOptions): void {
        this.alive("draw");
        const packed = packParams(this.tracked.current(), params);
        for (const target of options.targets) {
            target["alive"]("draw target");
            if (packed.reads.includes(target.id)) throw new NovaError("NV-GPU-0007", `Cannot sample draw target '${target.name}' in the same pass`);
        }
        if (options.depth) {
            options.depth["alive"]("draw depth target");
            if (packed.reads.includes(options.depth.id) || packed.writes.includes(options.depth.id))
                throw new NovaError("NV-GPU-0007", `Cannot bind depth target '${options.depth.name}' as a shader resource in the same draw`);
        }
        const groups = options.groups ?? [1, 1, 1];
        native.gpuDraw(
            {
                pipeline: this.id,
                colorTargets: options.targets.map((t) => t.id),
                depthTarget: options.depth?.id ?? 0,
                vertexCount: options.vertexCount ?? 0,
                instanceCount: options.instanceCount ?? 1,
                groupsX: groups[0],
                groupsY: groups[1] ?? 1,
                groupsZ: groups[2] ?? 1,
                instanceBuffer: options.instanceBuffer?.id ?? 0,
                instanceBufferOffset: options.instanceBufferOffset ?? 0,
                indirectBuffer: options.indirect?.buffer.id ?? 0,
                indirectOffset: options.indirect?.offset ?? 0,
                indirectCount: options.indirect?.count ?? 0,
                clearColor: options.clearColor !== undefined,
                clearValue: options.clearColor ? [...options.clearColor] : [],
                clearDepth: options.clearDepth !== undefined,
                depthValue: options.clearDepth ?? 1,
                reads: packed.reads,
                writes: packed.writes,
            },
            packed.bytes,
        );
    }
}

// ---- commands -----------------------------------------------------------------------------------------------------

/**
 * Copies bytes between buffers in recording order. Both byte ranges must fit. Zero bytes is a no-op.
 *
 * @example
 * copyBuffer(staging, storage, 256);   // the first 256 bytes of `staging` to the start of `storage`
 */
export function copyBuffer(src: GpuBuffer, dst: GpuBuffer, size: number, srcOffset = 0, dstOffset = 0): void {
    src["alive"]("copyBuffer source");
    dst["alive"]("copyBuffer destination");
    native.gpuCopyBuffer(src.id, dst.id, srcOffset, dstOffset, size);
}

/**
 * Copies every mip, array layer and volume slice in recording order. Each mip of each layer costs one GPU copy.
 * Both textures must be distinct and match in format, dimensions, layer count and mip count. Mismatches throw before recording.
 *
 * @example
 * copyTexture(current, history);   // same size and format; runs in recording order
 */
export function copyTexture(src: GpuTexture, dst: GpuTexture): void {
    src["alive"]("copyTexture source");
    dst["alive"]("copyTexture destination");
    native.gpuCopyTexture(src.id, dst.id);
}

/**
 * Draws a sampled texture over the whole target with linear filtering. Different aspect ratios stretch. See {@link RenderSurface} for display-sized targets, AA and fit.
 * Minification can blend mip levels. Initialize the whole chain. The trace estimates blit levels from the scale.
 * For linear-light area reduction of supersampled sRGB frames see {@link AreaDownsample.presentSrgb}.
 * This blit adds no temporal AA or vendor upscaling. Apply any reconstruction before present(). Last blit per
 * target wins; rgba16float requires the HDR target. Check display.present for actual source and target sizes.
 * @see RenderSurface For display-sized targets, AA and aspect fitting before presentation.
 */
export function present(texture: GpuTexture): void {
    texture["alive"]("present");
    native.gpuPresent(texture.id);
}

// ---- convenience factories ----------------------------------------------------------------------------------------

/** Creates a {@link GpuBuffer}. Shorthand for `new GpuBuffer(desc)`. */
export const createBuffer = (desc: BufferDesc): GpuBuffer => new GpuBuffer(desc);
/** Narrow a dynamic format name to an exact {@link GpuTextureFormat} before creating a texture. */
export function isGpuTextureFormat(value: unknown): value is GpuTextureFormat {
    return typeof value === "string" && Object.hasOwn(GpuFormatRoles, value);
}

/** Creates a {@link GpuTexture}. Dynamic strings are checked against {@link GpuTextureFormat} before allocation. */
export function createTexture<const F extends string>(desc: Omit<TextureDesc, "format"> & {
    format?: F & (string extends F ? unknown : never);
}): GpuTexture;
export function createTexture(desc: TextureDesc): GpuTexture;
export function createTexture(desc: Omit<TextureDesc, "format"> & { format?: string }): GpuTexture {
    const { format } = desc;
    if (format !== undefined && !isGpuTextureFormat(format)) {
        const entries = Object.entries(GpuFormatRoles);
        const depth = entries.filter(([, role]) => role === "Depth").map(([name]) => name);
        const other = entries.filter(([, role]) => role !== "Depth").map(([name]) => name);
        throw new NovaError("NV-GPU-0007", `TextureDesc.format '${format}' is invalid. ` +
            `Depth formats (${depth.join(", ")}) use TextureUsage.DepthStencil for depth targets. Other formats include ${other.join(", ")}.`);
    }
    return new GpuTexture({ ...desc, format });
}
/**
 * Creates a {@link GpuSampler}. Shorthand for `new GpuSampler(desc)`.
 *
 * @example
 * const sampler = createSampler({ filter: "nearest", address: "clamp" });
 */
export const createSampler = (desc?: SamplerDesc): GpuSampler => new GpuSampler(desc);
/** Compiles a Slang compute shader. See {@link MaxGpuParamBytes} for the b0 limit and buffer alternative. */
export const createComputePipeline = (desc: ComputePipelineDesc): ComputePipeline => new ComputePipeline(desc);
/** Compiles a Slang raster pipeline. See {@link MaxGpuParamBytes} for the b0 limit and buffer alternative. */
export const createGraphicsPipeline = (desc: GraphicsPipelineDesc): GraphicsPipeline => new GraphicsPipeline(desc);

// ---- native extensions ----------------------------------------------------------------------------------------------

/**
 * Runs a native pass registered by the engine (for example "streamline.frame", which feeds DLSS and frame generation) at this
 * point of the frame. `textures` are handed over as GPU textures; `values` is handler specific (units are the handler's).
 * `display.output.native` counts requests, skipped calls (missing_handler/missing_texture) and actual calls
 * (handled = returned_ok + failed + unknown) per handler in successful render packets. A callback returning OK
 * does not confirm GPU completion or screen output. Missing handlers also increment `gpu_command_errors`.
 *
 * @example
 * nativePass("streamline.frame", [hdr, depth, motion, output, null, null], values);   // `values`: the numbers that handler expects
 */
export function nativePass(name: string, textures: Array<GpuTexture | null>, values: number[]): void {
    const ids = textures.map((t) => {
        if (!t) return 0;
        t["alive"](`nativePass ${name}`);
        return t.id;
    });
    native.gpuNative({ name, textures: ids, values });
}

/**
 * Calls a synchronous native service (for example "upscaler") with a JSON-compatible request and returns its reply.
 * `upscaler` accepts `op: "info"`, or `op: "set"` with quality, frameGeneration (1..4 frames per rendered frame),
 * and/or reflex (boolean). Invalid requests return `{error, message}` without applying any field. Use renderer setters
 * to synchronize renderer state. `op: "optimal"` queries DLSS dimensions in pixels; it never substitutes native size.
 * `gpu.resources` reports counts for the device (显存增长、帧缓冲缓存、资源释放). `cachedFramebuffers` counts render-target sets, excluding
 * display blits. `pendingRetirements` counts resources held until their last recorded GPU work completes.
 * `idleReadbackBuffers` and `idleReadbackBytes` count idle staging buffers and their logical bytes, excluding textures,
 * in-flight copies and CPU snapshots. See {@link setReadbackCacheLimit} and `readbackCacheLimitBuffers`. Oldest entries
 * expire after `readbackIdleFrames` completed frames. `readbackAllocations` and `readbackReuses` are device lifetime totals.
 * `readbackBytes` counts completed CPU snapshot bytes including row padding, `directReadbackBytes` the subset
 * written directly into caller-allocated storage (including script ArrayBuffers). Both accumulate over device lifetime.
 * Counts can lag dispose() by several frames. For process memory in MB see {@link videoMemory}.
 * `gpu.timing.allocate` returns `{ id: string }`, an opaque dimensionless identity unique for this process, including hot reloads.
 * `gpu.timing` (逐帧耗时、排查卡顿) returns `frame`, `gpuMs` and the name-aggregated `resolveMs`, in milliseconds. Unavailable durations are -1.
 * Use `ctl graph.get` for per-graph attribution and marker invocation counts.
 * @example
 * const timing = nativeService("gpu.timing", {});
 * console.log(timing.frame, timing.gpuMs); // Completed measurement, never an FPS or quality policy.
 */
export function nativeService(name: string, request: Record<string, unknown>): Record<string, unknown> {
    return JSON.parse(native.gpuService(name, JSON.stringify(request))) as Record<string, unknown>;
}

/** Set the device-wide idle staging budget for {@link GpuBuffer.read} and {@link GpuBuffer.readReusing}
 * (GPU 回读缓存预算). Nonnegative safe integer bytes. Returns the previous limit. Zero drains the cache and disables
 * retention. Shrinking evicts oldest idle buffers immediately. Growing reserves nothing. Persists across script reloads
 * on the same device. Excludes texture reads, in-flight copies and returned snapshots.
 * For concurrent views, add the byte lengths read together. Only exact buffer sizes are reused. Check
 * `readbackAllocations`, `readbackReuses`, `readbackCacheLimitBytes`, `readbackCacheLimitBuffers` and
 * `readbackIdleFrames` via {@link nativeService} with `gpu.resources`.
 * @example
 * const previous = setReadbackCacheLimit(64 * 1024 * 1024);
 * try { await Promise.all(buffers.map(b => b.read())); }
 * finally { setReadbackCacheLimit(previous); }
 */
export function setReadbackCacheLimit(bytes: number): number {
    return native.gpuSetReadbackCacheLimit(bytes);
}

/** Video memory of the primary adapter as the OS reports it: what this process uses, what it may use (the budget) and the adapter's total, in MB. */
export function videoMemory(): { usageMB: number; budgetMB: number; totalMB: number } {
    const info = native.gpuVideoMemory();
    return { usageMB: info.usageMB!, budgetMB: info.budgetMB!, totalMB: info.totalMB! };
}

/**
 * Area downsampling of 2D RGBA data (mip zero). dispatch() writes your target. presentSrgb() targets the SDR display.
 * Call before presenting a smaller target. Weights are exact texel overlap; arithmetic is float32 in the supplied
 * numeric space by default. For sRGB-encoded RGBA8 images, colorSpace: "srgb" decodes RGB before averaging
 * and encodes the result. For straight alpha, alpha: "straight" weights RGB by coverage and returns straight RGB
 * (zero for zero coverage). Use independent channels for data or already premultiplied linear color.
 * At most 16x reduction per axis per call (up to 17 x 17 source loads per output pixel); use intermediate targets
 * for larger ratios. Reuse the pass across frames; the caller owns both textures and disposes the pass.
 * @example
 * ```ts
 * const reduce = new AreaDownsample();
 * reduce.dispatch(sceneColor, smallerTarget); // Sampled source, Storage target; add Sampled to present it
 * reduce.dispatch(ui.texture, smallUi, { colorSpace: "srgb", alpha: "straight" });
 * reduce.dispose();
 * ```
 */
export class AreaDownsample {
    private readonly pipeline = createComputePipeline({ file: "nova/area_downsample.slang", entry: "main", name: "nova area downsample" });

    private target?: GpuTexture;

    /** Present opaque sRGB RGBA8 to the current SDR frame (超采样缩小, 远景抗锯齿). Averages in linear light.
     * One compute pass and one reusable display-sized RGBA8 target for reduction, only a blit at 1:1.
     * Both axes must shrink by 1..16x. Different aspect ratios stretch. See {@link RenderSurface} for display-sized targets, AA and fit. HDR presentation remains separate.
     * Use dispatch() for explicit targets, different color spaces or alpha handling. Dispose this pass when done.
     * @example
     * const filter = new AreaDownsample(); // renderer created with present:false
     * onFrame(() => { renderer.render(scene, camera); filter.presentSrgb(renderer.outputTexture); });
     */
    presentSrgb(source: GpuTexture): void {
        const { width, height } = display;
        if (this.pipeline.disposed || source.disposed || source.format !== "rgba8unorm" ||
            source.depth !== 1 || source.arrayLayers !== 1 || !(source.usage & TextureUsage.Sampled)) {
            throw new NovaError("NV-GPU-0007", "AreaDownsample.presentSrgb requires a live pass and sampled 2D rgba8unorm source");
        }
        this.checkSize(source, width, height);
        if (this.target && (this.target.width !== width || this.target.height !== height)) {
            this.target.dispose();
            this.target = undefined;
        }
        if (width === source.width && height === source.height) return present(source);
        this.target ??= createTexture({ width, height, format: "rgba8unorm", name: "nova area sRGB",
            usage: TextureUsage.Storage | TextureUsage.Sampled });
        this.dispatch(source, this.target, { colorSpace: "srgb" });
        present(this.target);
    }

    private checkSize(source: GpuTexture, width: number, height: number): void {
        if (width > source.width || height > source.height || source.width > width * 16 || source.height > height * 16) {
            throw new NovaError("NV-GPU-0007", `AreaDownsample: ${source.width}x${source.height} to ${width}x${height} needs 1..16x reduction per axis`);
        }
    }

    /** Average the full source into a different, caller-owned texture. Both axes must be equal or smaller. */
    dispatch(source: GpuTexture, output: GpuTexture, options: {
        /** Numeric averaging (default), or linear-light filtering between two sRGB-encoded rgba8unorm textures. */
        colorSpace?: "numeric" | "srgb";
        /** Independent channels (default), or coverage-weighted straight alpha with alpha in [0, 1]. */
        alpha?: "independent" | "straight";
    } = {}): void {
        const { colorSpace = "numeric", alpha = "independent" } = options;
        if (colorSpace !== "numeric" && colorSpace !== "srgb") {
            throw new NovaError("NV-GPU-0007", "AreaDownsample: colorSpace must be numeric or srgb");
        }
        if (alpha !== "independent" && alpha !== "straight") {
            throw new NovaError("NV-GPU-0007", "AreaDownsample: alpha must be independent or straight");
        }
        if (colorSpace === "srgb" && (source.format !== "rgba8unorm" || output.format !== "rgba8unorm")) {
            throw new NovaError("NV-GPU-0007", "AreaDownsample: srgb needs rgba8unorm source and output; use numeric for linear HDR");
        }
        if (source === output || source.disposed || output.disposed || this.pipeline.disposed) {
            throw new NovaError("NV-GPU-0007", "AreaDownsample requires a live pass and two distinct live textures");
        }
        const { width, height } = output;
        this.checkSize(source, width, height);
        for (const texture of [source, output]) {
            if (texture.depth !== 1 || texture.arrayLayers !== 1) {
                throw new NovaError("NV-GPU-0007", "AreaDownsample requires non-array 2D textures");
            }
            if (texture.format !== "rgba8unorm" && texture.format !== "rgba16float" && texture.format !== "rgba32float") {
                throw new NovaError("NV-GPU-0007", `AreaDownsample: expected rgba8unorm, rgba16float or rgba32float, got ${texture.format}`);
            }
        }
        this.pipeline.dispatchThreads({
            source, output: output.uav, sourceSize: [source.width, source.height], outputSize: [width, height],
            srgb: colorSpace === "srgb" ? 1 : 0, straight: alpha === "straight" ? 1 : 0,
            unpackBytes: source.format === "rgba8unorm" ? 1 : 0, packBytes: output.format === "rgba8unorm" ? 1 : 0,
        }, [width, height]);
    }

    /** Release the pipeline and internal presentation target. Caller textures remain yours. */
    dispose(): void {
        this.target?.dispose();
        this.target = undefined;
        if (!this.pipeline.disposed) this.pipeline.dispose();
    }
}

/**
 * Composite an sRGB-encoded, straight-alpha rgba8unorm layer over an opaque scene without a Renderer.
 * One compute dispatch, mip zero, no scaling, scheduling, allocation of targets or presentation. Both inputs need
 * Sampled usage. Supply a distinct Storage target matching the scene format and dimensions; all textures remain yours.
 * @example
 * ```ts
 * const blend = new UiComposite();
 * blend.dispatch(sceneColor, overlay, result, { mode: "sdr-linear" });
 * blend.dispose();
 * ```
 */
export class UiComposite {
    private readonly pipeline = createComputePipeline({ file: "nova/uicomposite.slang", entry: "main", name: "nova ui composite" });

    /** Output alpha is one. SDR modes take sRGB bytes; scRGB and PQ blend in linear light at the supplied paper white. */
    dispatch(scene: GpuTexture, layer: GpuTexture, output: GpuTexture, options: {
        /** sdr: blend encoded bytes (Renderer default); sdr-linear: decode before blending. Both require rgba8unorm.
         * scrgb: linear Rec.709, 1 = 80 nits; pq: PQ Rec.2020. Both use rgba16float. */
        mode?: "sdr" | "sdr-linear" | "scrgb" | "pq";
        /** HDR layer white in nits, default 203. */
        paperWhiteNits?: number;
    } = {}): void {
        const { mode = "sdr", paperWhiteNits = 203 } = options;
        const outputMode = mode === "sdr" ? 0 : mode === "scrgb" ? 1 : mode === "pq" ? 2 : mode === "sdr-linear" ? 3 : -1;
        if (outputMode < 0 || !Number.isFinite(paperWhiteNits) || paperWhiteNits <= 0) {
            throw new NovaError("NV-GPU-0007", "UiComposite needs mode sdr, sdr-linear, scrgb or pq and positive finite paperWhiteNits");
        }
        if (this.pipeline.disposed || scene.disposed || layer.disposed || output.disposed || output === scene || output === layer) {
            throw new NovaError("NV-GPU-0007", "UiComposite requires a live pass, live inputs and a separate live output");
        }
        const format = mode === "scrgb" || mode === "pq" ? "rgba16float" : "rgba8unorm";
        if (scene.format !== format || output.format !== format || layer.format !== "rgba8unorm") {
            throw new NovaError("NV-GPU-0007", `UiComposite ${mode} requires ${format} scene/output and rgba8unorm layer; got ${scene.format}/${output.format} and ${layer.format}`);
        }
        const { width, height } = output;
        for (const texture of [scene, layer, output]) {
            if (texture.depth !== 1 || texture.arrayLayers !== 1 || texture.width !== width || texture.height !== height) {
                throw new NovaError("NV-GPU-0007", `UiComposite requires non-array 2D textures of ${width}x${height}; got ${texture.name} ${texture.width}x${texture.height}`);
            }
        }
        this.pipeline.dispatchThreads({ scene, ui: layer, output: output.uav, size: [width, height], outputMode, paperWhiteNits }, [width, height]);
    }

    /** Release the pass without disposing any supplied texture. */
    dispose(): void { if (!this.pipeline.disposed) this.pipeline.dispose(); }
}
